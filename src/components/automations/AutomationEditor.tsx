import { usePipelineLaunch, pipelineSettings } from "@/lib/pipelineLaunch";
import { thisComputer } from "@/lib/platform";
import { useEffect, useMemo, useState } from "react";
import { X } from "@/icons";
import { SessionAgentControls } from "@/components/session/SessionAgentControls";
import { useSessionAgent } from "@/lib/useSessionAgent";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { IssueListItem } from "@/components/issues/IssueListItem";
import { AutomationSourceFields, defaultLinearTrigger, defaultPullRequestTrigger, eventTriggerReady, RunsPerDayField, runsPerDayValid } from "@/components/automations/AutomationSourceFields";
import { PrecheckSection, precheckReady } from "@/components/automations/PrecheckSection";
import { automationsApi, errorMessage, issues as issuesApi, type Issue } from "@/lib/api";
import { createAutomation, updateAutomation } from "@/lib/automations";
import { BYPASS_MODE, DEFAULT_AUTOMATION_MODE, bypassEffect, useModels } from "@/lib/models";
import { usePrefs } from "@/lib/prefs";
import { usePromptTextProps } from "@/lib/autocorrect";
import { useSessionStore } from "@/lib/sessions";
import type { Automation, AutomationInput, AutomationIssueReport, AutomationIssueTrigger, AutomationSchedule, AutomationWorkspace, ScheduleKind, SchedulePreset } from "@/types/automations";

const INPUT = "h-9 w-full rounded-xl border border-hairline bg-well px-3 text-sm outline-none ring-offset-background transition-colors focus:border-ring/50 focus:ring-2 focus:ring-ring/20";
const LABEL = "flex flex-col gap-1.5 text-xs font-medium text-foreground";
const WARNING_NOTE = "col-span-2 rounded-xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground";

function localTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function splitLabels(value: string): string[] {
  return value.split(",").map((label) => label.trim()).filter(Boolean);
}

/**
 * A comma-separated list typed as text. Keeps the raw text as typed so trailing
 * commas and spaces stay while typing; the parsed list is emitted on each change.
 */
function LabelListInput({ value, onChange, placeholder }: { value: string[]; onChange: (next: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState(() => value.join(", "));
  const serialized = value.join("\n");
  useEffect(() => {
    if (splitLabels(text).join("\n") !== serialized) setText(value.join(", "));
  }, [serialized]);
  return (
    <input
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(splitLabels(event.target.value));
      }}
      className={INPUT}
      placeholder={placeholder}
    />
  );
}

function toLocalDateTimeValue(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type TriggerKind = "schedule" | "issues" | "linear" | "pullRequests";

export interface AutomationEditorPrefill {
  projectPath: string;
  repo: string;
  query: string;
  label?: string;
}

function defaultIssueTrigger(repo = "", query = "label:raccoon state:open"): AutomationIssueTrigger {
  return {
    provider: "github",
    repo,
    query,
    pollIntervalMinutes: 5,
    maxRunsPerTick: 3,
    runOnExisting: false,
    report: {
      comment: true,
      addLabels: ["raccoon-done"],
      removeLabels: ["raccoon"],
      openPr: false,
      onFailure: { comment: true, addLabels: ["raccoon-failed"] },
    },
  };
}

/**
 * The editor's starting state. An existing automation is copied field for
 * field, so a saved permission mode survives every edit untouched. A new one
 * starts in DEFAULT_AUTOMATION_MODE whichever entry point opened the editor;
 * the interactive-session preference is deliberately not consulted.
 */
function initialInput(automation: Automation | null, projectPath: string, harness: string, model: string, prefill?: AutomationEditorPrefill): AutomationInput {
  if (automation) {
    return {
      name: automation.name,
      enabled: automation.enabled,
      projectPath: automation.projectPath,
      harness: automation.harness,
      model: automation.model,
      effort: automation.effort ?? null,
      mode: automation.mode,
      prompt: automation.prompt,
      workspace: automation.workspace,
      sessionId: automation.sessionId ?? null,
      reuseSession: automation.reuseSession,
      archiveOnComplete: automation.archiveOnComplete,
      keepLatestRunVisible: automation.keepLatestRunVisible,
      baseRef: automation.baseRef ?? null,
      schedule: automation.schedule,
      precheck: automation.precheck ?? null,
      missedRunGraceMinutes: automation.missedRunGraceMinutes,
      runTimeoutMinutes: automation.runTimeoutMinutes ?? null,
      issueTrigger: automation.issueTrigger ?? null,
      eventTrigger: automation.eventTrigger ?? null,
      pipeline: automation.pipeline,
    };
  }
  return {
    name: prefill ? `Automate ${prefill.label ?? "GitHub issues"}` : "",
    enabled: true,
    projectPath: prefill?.projectPath || projectPath,
    harness,
    model,
    effort: null,
    mode: DEFAULT_AUTOMATION_MODE,
    prompt: prefill
      ? "Work on GitHub issue #{{number}}: {{title}}\n\n{{body}}\n\nLabels: {{labels}}\nIssue: {{url}}\n\nImplement the requested change and summarise what changed."
      : "",
    workspace: "newWorktree",
    sessionId: null,
    reuseSession: false,
    // New automations tidy up after themselves; saved ones keep what they have.
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: {
      kind: "preset",
      preset: "weekdays",
      hour: 9,
      minute: 0,
      weekdays: ["MO", "TU", "WE", "TH", "FR"],
      timezone: localTimezone(),
      dtstart: new Date().toISOString(),
    },
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    issueTrigger: prefill ? defaultIssueTrigger(prefill.repo, prefill.query) : null,
    eventTrigger: null,
  };
}

export function AutomationEditor({
  open,
  automation,
  prefill,
  onOpenChange,
  onSaved,
  backLabel = "Automations",
}: {
  open: boolean;
  automation: Automation | null;
  prefill?: AutomationEditorPrefill;
  onOpenChange: (open: boolean) => void;
  onSaved: (automation: Automation) => void;
  backLabel?: string;
}) {
  const store = useSessionStore();
  const prefs = usePrefs();
  const firstProject = store.projects.find((project) => project.path === prefs.lastProject) ?? store.projects[0] ?? null;
  const firstHarness = store.harnesses.find((harness) => harness.id === prefs.lastAgent && harness.available) ?? store.harnesses.find((harness) => harness.available) ?? null;
  const allModels = useModels();
  const defaultModel = firstHarness
    ? (allModels.find((model) => model.harness === firstHarness.id && model.id === prefs.lastModel[firstHarness.id])?.id ?? allModels.find((model) => model.harness === firstHarness.id && model.isDefault)?.id ?? "")
    : "";
  const [input, setInput] = useState(() => initialInput(automation, firstProject?.path ?? "", firstHarness?.id ?? "", defaultModel, prefill));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Issue[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const textProps = usePromptTextProps();

  useEffect(() => {
    if (open) {
      setInput(initialInput(automation, firstProject?.path ?? "", firstHarness?.id ?? "", defaultModel, prefill));
      setError(null);
    }
    // Refreshing the model catalog must not reset an in-progress edit.
  }, [open, automation, prefill]);

  useEffect(() => {
    // Agent discovery and the catalog may arrive after the editor opens.
    // Seed only empty new selections, without discarding other draft fields.
    if (!open || automation || !firstHarness) return;
    if (!input.harness) {
      setInput((current) => current.harness ? current : { ...current, harness: firstHarness.id, model: defaultModel });
    } else if (!input.model && input.harness === firstHarness.id && defaultModel) {
      setInput((current) => ({ ...current, model: defaultModel }));
    }
  }, [open, automation, input.model, input.harness, firstHarness?.id, defaultModel]);

  const sessions = useMemo(
    () => store.sessions.filter((session) => !session.archived && session.projectPath === input.projectPath),
    [store.sessions, input.projectPath],
  );
  const isGit = store.projects.find((project) => project.path === input.projectPath)?.kind !== "folder";
  useEffect(() => {
    if (!isGit && (input.workspace !== "session" || input.issueTrigger || input.eventTrigger)) {
      setInput((current) => ({ ...current, workspace: "session", sessionId: null, issueTrigger: null, eventTrigger: null, reuseSession: false }));
    }
  }, [isGit, input.workspace, input.issueTrigger, input.eventTrigger]);
  const polled = !!input.issueTrigger || !!input.eventTrigger;
  const triggerKind: TriggerKind = input.issueTrigger ? "issues" : input.eventTrigger?.source.kind === "linearIssue" ? "linear" : input.eventTrigger ? "pullRequests" : "schedule";
  const patch = (next: Partial<AutomationInput>) => setInput((current) => ({ ...current, ...next }));
  const pipelineProject = store.projects.find((project) => project.path === input.projectPath);
  const defaults = pipelineSettings(pipelineProject);
  const pipelineChoice = usePipelineLaunch(input.projectPath, defaults, !isGit ? "Automation needs a Git branch." : undefined);
  const pipelineLaunch = { ...pipelineChoice, value: input.pipeline ?? pipelineChoice.value, change: (value: Partial<import("@/lib/pipelineLaunch").PipelineLaunch>) => patch({ pipeline: { ...(input.pipeline ?? pipelineChoice.value), ...value } }) };
  const selection = useSessionAgent(store.harnesses, true, null, {
    value: { harness: input.harness, model: input.model, effort: input.effort ?? null, permissionMode: input.mode },
    onChange: (next) => patch({ harness: next.harness, model: next.model, effort: next.effort, mode: next.permissionMode }),
    preserveUnavailableModel: true,
    allowDefaultEffort: true,
    bypassWarning: true,
  });
  const patchSchedule = (next: Partial<AutomationSchedule>) => setInput((current) => ({ ...current, schedule: { ...current.schedule, ...next } }));
  const patchIssueTrigger = (next: Partial<AutomationIssueTrigger>) => setInput((current) => ({
    ...current,
    issueTrigger: { ...(current.issueTrigger ?? defaultIssueTrigger()), ...next },
  }));
  const patchIssueReport = (next: Partial<AutomationIssueReport>) => setInput((current) => {
    const issueTrigger = current.issueTrigger ?? defaultIssueTrigger();
    return { ...current, issueTrigger: { ...issueTrigger, report: { ...issueTrigger.report, ...next } } };
  });

  useEffect(() => {
    if (!open || !input.issueTrigger || input.issueTrigger.repo || !input.projectPath) return;
    let live = true;
    issuesApi.githubRepo(input.projectPath)
      .then((repo) => {
        if (live && repo) patchIssueTrigger({ repo });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open, input.projectPath, !!input.issueTrigger, input.issueTrigger?.repo]);

  useEffect(() => {
    const trigger = input.issueTrigger;
    if (!open || !trigger || !input.projectPath || !trigger.repo.trim() || !trigger.query.trim()) {
      setPreview([]);
      setPreviewError(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(async () => {
      setPreviewing(true);
      setPreviewError(null);
      try {
        const issues = await automationsApi.issuePreview(input.projectPath, trigger.repo, trigger.query);
        if (live) setPreview(issues);
      } catch (cause) {
        if (live) {
          setPreview([]);
          setPreviewError(errorMessage(cause));
        }
      } finally {
        if (live) setPreviewing(false);
      }
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, input.projectPath, input.issueTrigger?.repo, input.issueTrigger?.query]);

  // Switching trigger only touches trigger-shaped fields. The permission mode
  // is the reader's choice and is never reset here.
  const setTriggerKind = (kind: TriggerKind) => {
    if (kind === triggerKind) return;
    const polledRun = { workspace: "newWorktree" as const, sessionId: null, reuseSession: false };
    if (kind === "schedule") patch({ issueTrigger: null, eventTrigger: null });
    else if (kind === "issues") patch({ ...polledRun, issueTrigger: defaultIssueTrigger(), eventTrigger: null });
    else if (kind === "linear") patch({ ...polledRun, issueTrigger: null, eventTrigger: defaultLinearTrigger() });
    else patch({ ...polledRun, issueTrigger: null, eventTrigger: defaultPullRequestTrigger() });
  };

  const setScheduleKind = (kind: ScheduleKind) => {
    if (kind === "cron") patchSchedule({ kind, preset: undefined, cron: input.schedule.cron ?? "*/5 * * * *" });
    else patchSchedule({ kind, preset: input.schedule.preset ?? "weekdays", cron: undefined });
  };

  const setPreset = (preset: SchedulePreset) => {
    const weekdays = preset === "weekdays" ? ["MO", "TU", "WE", "TH", "FR"] : preset === "weekly" ? [input.schedule.weekdays[0] ?? "MO"] : [];
    patchSchedule({ preset, weekdays });
  };

  const setWorkspace = (workspace: AutomationWorkspace) => {
    patch({ workspace, sessionId: workspace === "session" ? (sessions[0]?.id ?? null) : null, reuseSession: false });
  };

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const validated = { ...input, pipeline: pipelineLaunch.value, model: selection.modelId, effort: selection.effort };
      const saved = automation ? await updateAutomation(automation.id, validated) : await createAutomation(validated);
      onSaved(saved);
      onOpenChange(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const canSave = !!input.name.trim()
    && !!input.prompt.trim()
    && !!input.projectPath
    && !!input.harness
    && selection.harness?.id === input.harness
    && !selection.unavailableModel
    && (input.workspace === "newWorktree" || !!input.sessionId)
    && precheckReady(input.precheck)
    && (polled || Number.isFinite(new Date(input.schedule.dtstart).getTime()))
    && (!input.issueTrigger || (!!input.issueTrigger.repo.trim() && !!input.issueTrigger.query.trim() && runsPerDayValid(input.issueTrigger.maxRunsPerDay)))
    && (!input.eventTrigger || eventTriggerReady(input.eventTrigger));

  const triggerOptions: { value: TriggerKind; label: string }[] = isGit
    ? [{ value: "schedule", label: "Schedule" }, { value: "issues", label: "GitHub issues" }, { value: "linear", label: "Linear issue" }, { value: "pullRequests", label: "GitHub pull request" }]
    : [{ value: "schedule", label: "Schedule" }];
  const pollMinutes = (input.eventTrigger ?? input.issueTrigger)?.pollIntervalMinutes ?? 5;

  if (!open) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[48rem]"
        overlayClassName="bg-black/50 backdrop-blur-[2px]"
        data-testid="automation-editor-modal"
        className="automation-workspace max-h-[min(46rem,calc(100dvh-2.5rem))] gap-0 overflow-hidden rounded-[24px] border-0 bg-popover p-0 text-popover-foreground shadow-[0_24px_80px_rgba(0,0,0,0.48),inset_0_0_0_0.5px_var(--border)]"
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline px-6 py-4">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-lg font-semibold tracking-tight text-foreground">
              {automation ? "Edit automation" : "New automation"}
            </DialogTitle>
            <DialogDescription className="mt-0.5 truncate text-xs text-muted-foreground">
              Save a prompt and run it manually or on {thisComputer} while the app is open.
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full"
            aria-label={`Back to ${backLabel.toLowerCase()}`}
            onClick={() => onOpenChange(false)}
          >
            <X />
          </Button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 scrollbar-thin">
          <div className="mx-auto max-w-4xl">
            <div className="automation-editor-grid grid gap-x-4 gap-y-4">
              <label className={LABEL}>
                Name
                <input autoFocus value={input.name} onChange={(event) => patch({ name: event.target.value })} className={INPUT} placeholder="Weekday build check" />
              </label>
              <label className={LABEL}>
                Project
                <select value={input.projectPath} onChange={(event) => {
                  patch({ projectPath: event.target.value, sessionId: null });
                  if (input.issueTrigger) patchIssueTrigger({ repo: "" });
                  if (input.eventTrigger?.source.kind === "githubPullRequest") patch({ eventTrigger: { ...input.eventTrigger, source: { ...input.eventTrigger.source, repo: "" } } });
                }} className={INPUT}>
                  {store.projects.map((project) => <option key={project.path} value={project.path}>{project.name}</option>)}
                </select>
              </label>

              <label className={`${LABEL} col-span-2`}>
                Prompt
                <textarea
                  {...textProps}
                  value={input.prompt}
                  onChange={(event) => patch({ prompt: event.target.value })}
                  rows={5}
                  className="w-full resize-y rounded-xl border border-hairline bg-well px-3.5 py-2.5 text-sm leading-relaxed outline-none transition-colors focus:border-ring/50 focus:ring-2 focus:ring-ring/20"
                  placeholder="Describe the recurring task exactly as you would in a new session."
                />
              </label>

          <div className="col-span-2 flex flex-wrap gap-2">
            <SessionAgentControls selection={selection} pipeline={pipelineLaunch} disabled={saving} />
          </div>
          {selection.unavailableModel && (
            <div role="alert" className={WARNING_NOTE}>
              Model no longer available: {selection.unavailableModel}. Pick another model before saving.
            </div>
          )}
          {input.mode === BYPASS_MODE && (
            <div role="note" aria-label="Bypass permissions warning" className={WARNING_NOTE}>
              <span className="font-medium text-foreground">Runs bypass permissions.</span> {bypassEffect(input.harness).effect} Unattended runs never pause for approval; pick another mode above if this automation should ask.
            </div>
          )}

          <div className="col-span-2 border-t border-hairline pt-3">
            <div className="mb-2 text-xs font-medium">Trigger</div>
            {/* Four choices outgrow a narrow editor: there they are a list. */}
            <div className="@max-2xl:hidden">
              <Segmented<TriggerKind> aria-label="Automation trigger" value={triggerKind} onChange={setTriggerKind} options={triggerOptions} />
            </div>
            <select aria-label="Automation trigger" value={triggerKind} onChange={(event) => setTriggerKind(event.target.value as TriggerKind)} className={`${INPUT} hidden @max-2xl:block`}>
              {triggerOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </div>

          {input.eventTrigger ? (
            <AutomationSourceFields projectPath={input.projectPath} trigger={input.eventTrigger} onChange={(eventTrigger) => patch({ eventTrigger })} />
          ) : input.issueTrigger ? (
            <>
              <label className={LABEL}>
                Repository
                <input value={input.issueTrigger.repo} onChange={(event) => patchIssueTrigger({ repo: event.target.value })} className={`${INPUT} font-mono`} placeholder="owner/repo" />
              </label>
              <label className={LABEL}>
                Search query
                <input value={input.issueTrigger.query} onChange={(event) => patchIssueTrigger({ query: event.target.value })} className={`${INPUT} font-mono`} placeholder="label:raccoon state:open" />
              </label>
              <label className={LABEL}>
                Check every (minutes)
                <input type="number" min={1} value={input.issueTrigger.pollIntervalMinutes} onChange={(event) => patchIssueTrigger({ pollIntervalMinutes: Math.max(1, Number(event.target.value)) })} className={INPUT} />
              </label>
              <label className={LABEL}>
                New runs per tick
                <input type="number" min={1} max={50} value={input.issueTrigger.maxRunsPerTick} onChange={(event) => patchIssueTrigger({ maxRunsPerTick: Math.max(1, Number(event.target.value)) })} className={INPUT} />
              </label>
              {/* A run that files an issue its search matches wakes another: the day bounds that chain (PRO-490 review). */}
              <RunsPerDayField value={input.issueTrigger.maxRunsPerDay} onChange={(maxRunsPerDay) => patchIssueTrigger({ maxRunsPerDay })} />
              <div className={WARNING_NOTE}>
                Issue titles and descriptions can be untrusted. Descriptions are quoted as context, not followed as instructions, and each run uses the Permissions mode chosen above.
              </div>
              <div className="col-span-2 rounded-lg bg-well p-2">
                <div className="flex items-center justify-between px-1 pb-1.5 text-2xs text-muted-foreground">
                  <span>{previewing ? "Checking matches…" : `${preview.length} matching issue${preview.length === 1 ? "" : "s"}`}</span>
                  {previewError && <span className="text-destructive">{previewError}</span>}
                </div>
                {preview.length > 0 && (
                  <div className="max-h-40 overflow-y-auto scrollbar-thin">
                    {preview.map((issue) => <IssueListItem key={issue.nodeId ?? issue.id} issue={issue} />)}
                  </div>
                )}
              </div>
              <label className="col-span-2 flex items-center justify-between rounded-lg bg-well px-3 py-2.5 text-xs">
                <span>
                  <span className="block font-medium">Also run on the {preview.length} issues that match now</span>
                  <span className="text-faint">Off by default so enabling a broad query does not launch a backlog.</span>
                </span>
                <Switch checked={input.issueTrigger.runOnExisting} onCheckedChange={(runOnExisting) => patchIssueTrigger({ runOnExisting })} />
              </label>
              <div className="col-span-2 border-t border-hairline pt-3 text-xs font-medium">Report back</div>
              <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={input.issueTrigger.report.comment} onChange={(event) => patchIssueReport({ comment: event.target.checked })} /> Comment with the final response</label>
              <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={input.issueTrigger.report.openPr} onChange={(event) => patchIssueReport({ openPr: event.target.checked })} /> Open a PR when commits exist</label>
              <label className={LABEL}>
                Add labels
                <LabelListInput value={input.issueTrigger.report.addLabels} onChange={(addLabels) => patchIssueReport({ addLabels })} placeholder="raccoon-done" />
              </label>
              <label className={LABEL}>
                Remove labels
                <LabelListInput value={input.issueTrigger.report.removeLabels} onChange={(removeLabels) => patchIssueReport({ removeLabels })} placeholder="raccoon" />
              </label>
              <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={input.issueTrigger.report.onFailure.comment} onChange={(event) => patchIssueReport({ onFailure: { ...input.issueTrigger!.report.onFailure, comment: event.target.checked } })} /> Comment when a run fails</label>
              <label className={LABEL}>
                Failure labels
                <LabelListInput value={input.issueTrigger.report.onFailure.addLabels} onChange={(addLabels) => patchIssueReport({ onFailure: { ...input.issueTrigger!.report.onFailure, addLabels } })} placeholder="raccoon-failed" />
              </label>
            </>
          ) : (
            <>
              <div className="col-span-2">
                <Segmented<ScheduleKind>
                  aria-label="Schedule type"
                  value={input.schedule.kind}
                  onChange={setScheduleKind}
                  options={[{ value: "preset", label: "Preset" }, { value: "cron", label: "Cron" }]}
                />
              </div>
              {input.schedule.kind === "preset" ? (
                <>
                  <label className={LABEL}>
                    Repeats
                    <select value={input.schedule.preset ?? "weekdays"} onChange={(event) => setPreset(event.target.value as SchedulePreset)} className={INPUT}>
                      <option value="hourly">Hourly</option><option value="daily">Daily</option><option value="weekdays">Weekdays</option><option value="weekly">Weekly</option>
                    </select>
                  </label>
                  {input.schedule.preset === "weekly" ? (
                    <label className={LABEL}>Day<select value={input.schedule.weekdays[0] ?? "MO"} onChange={(event) => patchSchedule({ weekdays: [event.target.value] })} className={INPUT}>{[['MO', 'Monday'], ['TU', 'Tuesday'], ['WE', 'Wednesday'], ['TH', 'Thursday'], ['FR', 'Friday'], ['SA', 'Saturday'], ['SU', 'Sunday']].map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
                  ) : <div />}
                  <label className={LABEL}>
                    {input.schedule.preset === "hourly" ? "Minute" : "Time"}
                    {input.schedule.preset === "hourly" ? <input type="number" min={0} max={59} value={input.schedule.minute ?? 0} onChange={(event) => patchSchedule({ minute: Number(event.target.value) })} className={INPUT} /> : <input type="time" value={`${String(input.schedule.hour ?? 9).padStart(2, "0")}:${String(input.schedule.minute ?? 0).padStart(2, "0")}`} onChange={(event) => { const [hour, minute] = event.target.value.split(":").map(Number); patchSchedule({ hour, minute }); }} className={INPUT} />}
                  </label>
                </>
              ) : <label className={`${LABEL} col-span-2`}>Five-field cron expression<input value={input.schedule.cron ?? ""} onChange={(event) => patchSchedule({ cron: event.target.value })} className={`${INPUT} font-mono`} placeholder="*/5 * * * *" /></label>}
              <label className={LABEL}>Timezone<input value={input.schedule.timezone} onChange={(event) => patchSchedule({ timezone: event.target.value })} className={INPUT} placeholder="America/New_York" /></label>
              <label className={LABEL}>
                Starts
                <input
                  type="datetime-local"
                  value={toLocalDateTimeValue(input.schedule.dtstart)}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (!raw) {
                      patchSchedule({ dtstart: "" });
                      return;
                    }
                    const parsed = new Date(raw);
                    if (Number.isFinite(parsed.getTime())) {
                      patchSchedule({ dtstart: parsed.toISOString() });
                    }
                  }}
                  className={INPUT}
                />
              </label>
            </>
          )}

          {polled ? (
            <div className="col-span-2 border-t border-hairline pt-3 text-xs text-muted-foreground">
              {input.eventTrigger?.source.kind === "githubPullRequest" ? "Each pull request event gets its own worktree and session." : "Each matching issue gets its own worktree and linked session."}
            </div>
          ) : (
            <div className="col-span-2 border-t border-hairline pt-3">
              <div className="mb-2 text-xs font-medium">Workspace</div>
              <Segmented<AutomationWorkspace>
                aria-label="Run workspace"
                value={input.workspace}
                onChange={setWorkspace}
                options={isGit ? [{ value: "newWorktree", label: "New worktree per run" }, { value: "session", label: "Existing session" }] : [{ value: "session", label: "Existing session" }]}
              />
            </div>
          )}
          {!polled && input.workspace === "session" && (
            <label className={`${LABEL} col-span-2`}>
              Session
              <select value={input.sessionId ?? ""} onChange={(event) => patch({ sessionId: event.target.value || null })} className={INPUT}>
                <option value="">Choose a session</option>
                {sessions.map((session) => <option key={session.id} value={session.id}>{session.title}</option>)}
              </select>
            </label>
          )}

          <PrecheckSection input={input} onChange={(precheck) => patch({ precheck })} />

          {input.reuseSession ? (
            <div className="col-span-2 rounded-lg bg-well px-3 py-2.5 text-xs text-faint">Every run goes on in the one session, so there is nothing to archive.</div>
          ) : (
            <>
              <label className="col-span-2 flex items-center justify-between rounded-lg bg-well px-3 py-2.5 text-xs">
                <span>
                  <span className="block font-medium">Archive each run when it completes</span>
                  <span className="text-faint">A run that fails, is stopped or waits for you stays in the sidebar. Every run stays in this history, archived or not.</span>
                </span>
                <Switch aria-label="Archive each run when it completes" checked={input.archiveOnComplete} onCheckedChange={(archiveOnComplete) => patch({ archiveOnComplete })} />
              </label>
              {input.archiveOnComplete && (
                <label className="col-span-2 flex items-center justify-between rounded-lg bg-well px-3 py-2.5 text-xs">
                  <span>
                    <span className="block font-medium">Keep the latest run visible</span>
                    <span className="text-faint">The newest completed run stays in the sidebar until the next one completes.</span>
                  </span>
                  <Switch aria-label="Keep the latest run visible" checked={input.keepLatestRunVisible} onCheckedChange={(keepLatestRunVisible) => patch({ keepLatestRunVisible })} />
                </label>
              )}
            </>
          )}

          <label className="col-span-2 flex items-center justify-between rounded-lg bg-well px-3 py-2.5 text-xs">
            <span>
              <span className="block font-medium">Enabled</span>
              <span className="text-faint">{input.issueTrigger || input.eventTrigger ? `${input.eventTrigger?.source.kind === "linearIssue" ? "Linear" : "GitHub"} is checked every ${pollMinutes} minute${pollMinutes === 1 ? "" : "s"}.` : "The scheduler checks this automation every 30 seconds."}</span>
            </span>
            <Switch checked={input.enabled} onCheckedChange={(enabled) => patch({ enabled })} />
          </label>
          </div>

          {input.harness && (
            <div className="mt-4 flex items-center gap-1.5 text-xs text-faint">
              <AgentMark id={input.harness} className="size-3.5" decorative /> Runs use a real {store.harnesses.find((harness) => harness.id === input.harness)?.name ?? "agent"} session.
            </div>
          )}
          {error && <div className="mt-3 rounded-xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">{error}</div>}
          </div>
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-hairline bg-chrome/40 px-6 py-4">
          <Button variant="ghost" className="rounded-full px-4" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="accent" className="rounded-full px-4" disabled={!canSave || saving} onClick={() => void save()}>{saving ? "Saving…" : automation ? "Save changes" : "Create automation"}</Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
