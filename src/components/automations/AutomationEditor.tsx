import { usePipelineLaunch, pipelineSettings } from "@/lib/pipelineLaunch";
import { thisComputer } from "@/lib/platform";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { CircleAlert, Clock3, Loader2, X } from "@/icons";
import { SessionAgentControls } from "@/components/session/SessionAgentControls";
import { useSessionAgent } from "@/lib/useSessionAgent";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented, Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { IssueListItem } from "@/components/issues/IssueListItem";
import { AutomationSourceFields, defaultLinearTrigger, defaultPullRequestTrigger, eventTriggerReady, RunsPerDayField, runsPerDayValid } from "@/components/automations/AutomationSourceFields";
import { PrecheckSection, precheckReady } from "@/components/automations/PrecheckSection";
import {
  AUTOMATION_INPUT,
  AUTOMATION_LABEL,
  AUTOMATION_SECTION_TITLE,
  AUTOMATION_TEXTAREA,
  AUTOMATION_TOGGLE_ROW,
  AUTOMATION_WARNING_NOTE,
  BoundedNumberInput,
} from "@/components/automations/automationFormStyles";
import { automationsApi, errorMessage, issues as issuesApi, type Issue } from "@/lib/api";
import { describeCronWeekdays, describeSchedule, isValidFiveFieldCron, isValidTimezone, supportedTimezones } from "@/lib/automationSchedule";
import promptTokens from "@/lib/automationPromptTokens.json";
import { createAutomation, updateAutomation } from "@/lib/automations";
import { confirmInApp } from "@/lib/confirm";
import { BYPASS_MODE, DEFAULT_AUTOMATION_MODE, bypassEffect, useModels } from "@/lib/models";
import { usePrefs } from "@/lib/prefs";
import { usePromptTextProps } from "@/lib/autocorrect";
import { useSessionStore } from "@/lib/sessions";
import type { Automation, AutomationInput, AutomationIssueReport, AutomationIssueTrigger, AutomationSchedule, AutomationWorkspace, ScheduleKind, SchedulePreset } from "@/types/automations";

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
      className={AUTOMATION_INPUT}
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

/**
 * The variables each source's runs fill in, from the list the backend's prompt renderers are tested against
 * (`every_prompt_token_the_editor_offers_is_filled_by_its_source`), so the editor never offers one a run leaves as typed.
 */
const PROMPT_TOKENS: Record<Exclude<TriggerKind, "schedule">, string[]> = {
  issues: promptTokens.issues.map((name) => `{{${name}}}`),
  linear: promptTokens.linear.map((name) => `{{${name}}}`),
  pullRequests: promptTokens.pullRequests.map((name) => `{{${name}}}`),
};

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
  const timezoneListId = useId();
  const formId = useId();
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
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const baselineRef = useRef<string>(JSON.stringify(input));
  const userEditedRef = useRef(false);
  const nameEditedRef = useRef(false);
  const confirmingCloseRef = useRef(false);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const textProps = usePromptTextProps();
  const timezones = useMemo(() => supportedTimezones(), []);

  useEffect(() => {
    if (open) {
      const fresh = initialInput(automation, firstProject?.path ?? "", firstHarness?.id ?? "", defaultModel, prefill);
      setInput(fresh);
      baselineRef.current = JSON.stringify(fresh);
      userEditedRef.current = false;
      nameEditedRef.current = false;
      setTouched({});
      setError(null);
    }
    // Refreshing the model catalog must not reset an in-progress edit.
  }, [open, automation, prefill]);

  useEffect(() => {
    // Projects may arrive after the editor opens (e.g., before session boot completes).
    // Seed only an empty new selection, without discarding other draft fields.
    if (!open || automation || !firstProject || input.projectPath) return;
    setInput((current) => {
      if (current.projectPath) return current;
      const seeded = { ...current, projectPath: firstProject.path };
      if (!userEditedRef.current) baselineRef.current = JSON.stringify(seeded);
      return seeded;
    });
  }, [open, automation, input.projectPath, firstProject?.path]);

  useEffect(() => {
    // Agent discovery and the catalog may arrive after the editor opens.
    // Seed only empty new selections, without discarding other draft fields.
    if (!open || automation || !firstHarness) return;
    if (!input.harness) {
      setInput((current) => {
        if (current.harness) return current;
        const seeded = { ...current, harness: firstHarness.id, model: defaultModel };
        if (!userEditedRef.current) baselineRef.current = JSON.stringify(seeded);
        return seeded;
      });
    } else if (!input.model && input.harness === firstHarness.id && defaultModel) {
      setInput((current) => {
        const seeded = { ...current, model: defaultModel };
        if (!userEditedRef.current) baselineRef.current = JSON.stringify(seeded);
        return seeded;
      });
    }
  }, [open, automation, input.model, input.harness, firstHarness?.id, defaultModel]);

  const sessions = useMemo(
    () => store.sessions.filter((session) => !session.archived && session.projectPath === input.projectPath),
    [store.sessions, input.projectPath],
  );
  const isGit = store.projects.find((project) => project.path === input.projectPath)?.kind !== "folder";
  useEffect(() => {
    if (!isGit && (input.workspace !== "session" || input.issueTrigger || input.eventTrigger)) {
      setInput((current) => {
        const next = { ...current, workspace: "session" as const, sessionId: null, issueTrigger: null, eventTrigger: null, reuseSession: false };
        if (!userEditedRef.current) baselineRef.current = JSON.stringify(next);
        return next;
      });
    }
  }, [isGit, input.workspace, input.issueTrigger, input.eventTrigger]);

  const polled = !!input.issueTrigger || !!input.eventTrigger;
  const triggerKind: TriggerKind = input.issueTrigger ? "issues" : input.eventTrigger?.source.kind === "linearIssue" ? "linear" : input.eventTrigger ? "pullRequests" : "schedule";
  const patch = (next: Partial<AutomationInput>) => {
    userEditedRef.current = true;
    setInput((current) => ({ ...current, ...next }));
  };
  const markTouched = (field: string) => setTouched((current) => (current[field] ? current : { ...current, [field]: true }));

  const pipelineProject = store.projects.find((project) => project.path === input.projectPath);
  const defaults = pipelineSettings(pipelineProject);
  const pipelineChoice = usePipelineLaunch(input.projectPath, defaults, !isGit ? "Automation needs a Git branch." : undefined);
  const pipelineLaunch = {
    ...pipelineChoice,
    value: input.pipeline ?? pipelineChoice.value,
    change: (value: Partial<import("@/lib/pipelineLaunch").PipelineLaunch>) => patch({ pipeline: { ...(input.pipeline ?? pipelineChoice.value), ...value } }),
  };
  const selection = useSessionAgent(store.harnesses, true, null, {
    value: { harness: input.harness, model: input.model, effort: input.effort ?? null, permissionMode: input.mode },
    onChange: (next) => patch({ harness: next.harness, model: next.model, effort: next.effort, mode: next.permissionMode }),
    preserveUnavailableModel: true,
    allowDefaultEffort: true,
    bypassWarning: true,
  });
  const patchSchedule = (next: Partial<AutomationSchedule>) => {
    userEditedRef.current = true;
    setInput((current) => ({ ...current, schedule: { ...current.schedule, ...next } }));
  };
  const patchIssueTrigger = (next: Partial<AutomationIssueTrigger>, fromUser = true) => {
    if (fromUser) userEditedRef.current = true;
    setInput((current) => {
      const updated = { ...current, issueTrigger: { ...(current.issueTrigger ?? defaultIssueTrigger()), ...next } };
      if (!fromUser && !userEditedRef.current) baselineRef.current = JSON.stringify(updated);
      return updated;
    });
  };
  const patchIssueReport = (next: Partial<AutomationIssueReport>) => {
    userEditedRef.current = true;
    setInput((current) => {
      const issueTrigger = current.issueTrigger ?? defaultIssueTrigger();
      return { ...current, issueTrigger: { ...issueTrigger, report: { ...issueTrigger.report, ...next } } };
    });
  };

  useEffect(() => {
    if (!open || !input.issueTrigger || input.issueTrigger.repo || !input.projectPath) return;
    let live = true;
    issuesApi.githubRepo(input.projectPath)
      .then((repo) => {
        if (live && repo) patchIssueTrigger({ repo }, false);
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

  const insertPromptToken = (token: string) => {
    const node = promptRef.current;
    if (!node) {
      patch({ prompt: input.prompt ? `${input.prompt} ${token}` : token });
      return;
    }
    const start = node.selectionStart ?? input.prompt.length;
    const end = node.selectionEnd ?? input.prompt.length;
    const nextPrompt = `${input.prompt.slice(0, start)}${token}${input.prompt.slice(end)}`;
    patch({ prompt: nextPrompt });
    requestAnimationFrame(() => {
      node.focus();
      const caret = start + token.length;
      node.setSelectionRange(caret, caret);
    });
  };

  const cronValid = polled || input.schedule.kind !== "cron" || isValidFiveFieldCron(input.schedule.cron);
  const cronWeekdays = input.schedule.kind === "cron" ? describeCronWeekdays(input.schedule.cron) : null;
  const timezoneValid = polled || isValidTimezone(input.schedule.timezone);
  const dtstartValid = polled || Number.isFinite(new Date(input.schedule.dtstart).getTime());

  const validationIssues = useMemo(() => {
    const issues: string[] = [];
    if (!input.name.trim()) issues.push("Enter a name");
    if (!input.prompt.trim()) issues.push("Enter a prompt");
    if (!input.projectPath) issues.push("Choose a project");
    if (!input.harness || selection.harness?.id !== input.harness) issues.push("Choose an available agent");
    if (selection.unavailableModel) issues.push("Pick an available model");
    if (!polled && input.workspace === "session" && !input.sessionId) issues.push("Choose a session");
    if (!precheckReady(input.precheck)) issues.push("Enter a first-check command");
    if (!polled && !cronValid) issues.push("Enter a valid 5-field cron expression");
    if (!polled && !timezoneValid) issues.push("Enter a valid IANA timezone");
    if (!polled && !dtstartValid) issues.push("Choose a valid start time");
    if (input.issueTrigger) {
      if (!input.issueTrigger.repo.trim()) issues.push("Enter a GitHub repository");
      if (!input.issueTrigger.query.trim()) issues.push("Enter an issue search query");
      if (!runsPerDayValid(input.issueTrigger.maxRunsPerDay)) issues.push("Fix the daily run limit");
    }
    if (input.eventTrigger && !eventTriggerReady(input.eventTrigger)) {
      issues.push(input.eventTrigger.source.kind === "linearIssue" ? "Choose a Linear team" : "Enter a repository and select at least one PR event");
    }
    return issues;
  }, [input, selection.harness?.id, selection.unavailableModel, polled, cronValid, timezoneValid, dtstartValid]);

  const canSave = validationIssues.length === 0;
  const isDirty = userEditedRef.current && JSON.stringify(input) !== baselineRef.current;

  const requestClose = async () => {
    if (saving) return;
    if (!isDirty) {
      onOpenChange(false);
      return;
    }
    if (confirmingCloseRef.current) return;
    confirmingCloseRef.current = true;
    try {
      const discard = await confirmInApp({
        title: "Discard unsaved changes?",
        body: "Your edits to this automation have not been saved yet.",
        action: "Discard",
        destructive: true,
      });
      if (discard) onOpenChange(false);
    } finally {
      confirmingCloseRef.current = false;
    }
  };

  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    setError(null);
    try {
      const validated = { ...input, pipeline: pipelineLaunch.value, model: selection.modelId, effort: selection.effort };
      const saved = automation ? await updateAutomation(automation.id, validated) : await createAutomation(validated);
      userEditedRef.current = false;
      baselineRef.current = JSON.stringify(input);
      onSaved(saved);
      onOpenChange(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void save();
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (canSave && !saving) void save();
    }
  };

  const triggerOptions: { value: TriggerKind; label: string }[] = isGit
    ? [{ value: "schedule", label: "Schedule" }, { value: "issues", label: "GitHub issues" }, { value: "linear", label: "Linear issue" }, { value: "pullRequests", label: "GitHub pull request" }]
    : [{ value: "schedule", label: "Schedule" }];
  const pollMinutes = (input.eventTrigger ?? input.issueTrigger)?.pollIntervalMinutes ?? 5;
  const schedulePreview = !polled && cronValid ? describeSchedule(input.schedule) : null;

  if (!open) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) void requestClose();
      }}
    >
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[48rem]"
        overlayClassName="bg-black/50 backdrop-blur-[2px]"
        data-testid="automation-editor-modal"
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(event) => {
          if (isDirty) {
            event.preventDefault();
            void requestClose();
          }
        }}
        onPointerDownOutside={(event) => {
          if (isDirty) {
            event.preventDefault();
            void requestClose();
          }
        }}
        className="h-[min(48rem,calc(100dvh-2.5rem))] max-h-[calc(100dvh-2.5rem)] gap-0 overflow-hidden rounded-[24px] border border-hairline-strong bg-popover p-0 text-popover-foreground shadow-elevated"
      >
        <div className="automation-workspace flex min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-hairline px-6 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <DialogTitle className="truncate text-lg font-semibold tracking-tight text-foreground">
                {automation ? "Edit automation" : "New automation"}
              </DialogTitle>
              {isDirty && (
                <span className="tx-status-pill tx-pill-waiting shrink-0 text-2xs">Unsaved</span>
              )}
            </div>
            <DialogDescription className="mt-0.5 truncate text-xs text-muted-foreground">
              Save a prompt and run it manually or on {thisComputer} while the app is open.
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full"
            aria-label={`Back to ${backLabel.toLowerCase()}`}
            onClick={() => void requestClose()}
          >
            <X />
          </Button>
        </header>

        <form id={formId} onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <DialogScrollArea
            aria-label="Automation configuration"
            className="mr-0 min-h-0 flex-1 rounded-none px-6 py-5 pr-6"
          >
            <div className="mx-auto max-w-4xl">
              <div className="automation-editor-grid grid gap-x-4 gap-y-4">
                <div className="flex min-w-0 flex-col gap-1">
                  <label className={AUTOMATION_LABEL}>
                    Name
                    <input
                      autoFocus
                      value={input.name}
                      aria-invalid={(touched.name && !input.name.trim()) || undefined}
                      onBlur={() => {
                        if (nameEditedRef.current) markTouched("name");
                      }}
                      onChange={(event) => {
                        nameEditedRef.current = true;
                        patch({ name: event.target.value });
                      }}
                      className={AUTOMATION_INPUT}
                      placeholder="Weekday build check"
                    />
                  </label>
                  {touched.name && !input.name.trim() && (
                    <span className="text-2xs font-normal text-destructive">Give this automation a short name.</span>
                  )}
                </div>
                <label className={AUTOMATION_LABEL}>
                  Project
                  <select
                    value={input.projectPath}
                    onChange={(event) => {
                      patch({ projectPath: event.target.value, sessionId: null });
                      if (input.issueTrigger) patchIssueTrigger({ repo: "" });
                      if (input.eventTrigger?.source.kind === "githubPullRequest") {
                        patch({ eventTrigger: { ...input.eventTrigger, source: { ...input.eventTrigger.source, repo: "" } } });
                      }
                    }}
                    className={AUTOMATION_INPUT}
                  >
                    {store.projects.map((project) => <option key={project.path} value={project.path}>{project.name}</option>)}
                  </select>
                </label>

                <div className="col-span-2 flex min-w-0 flex-col gap-1">
                  <label className={AUTOMATION_LABEL}>
                    Prompt
                    <textarea
                      ref={promptRef}
                      {...textProps}
                      value={input.prompt}
                      aria-invalid={(touched.prompt && !input.prompt.trim()) || undefined}
                      onBlur={() => markTouched("prompt")}
                      onChange={(event) => patch({ prompt: event.target.value })}
                      rows={5}
                      className={AUTOMATION_TEXTAREA}
                      placeholder="Describe the recurring task exactly as you would in a new session."
                    />
                  </label>
                  {touched.prompt && !input.prompt.trim() && (
                    <span className="text-2xs font-normal text-destructive">Write the prompt the agent will run.</span>
                  )}
                </div>

                {triggerKind !== "schedule" && (
                  <div className="col-span-2 -mt-2 flex flex-wrap items-center gap-1.5 text-2xs text-faint">
                    <span>Insert variable:</span>
                    {PROMPT_TOKENS[triggerKind].map((token) => (
                      <button
                        key={token}
                        type="button"
                        onClick={() => insertPromptToken(token)}
                        className="rounded-md border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground outline-none transition-colors hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        {token}
                      </button>
                    ))}
                  </div>
                )}

                <div className="col-span-2 flex flex-wrap gap-2">
                  <SessionAgentControls selection={selection} pipeline={pipelineLaunch} disabled={saving} />
                </div>
                {selection.unavailableModel && (
                  <div role="alert" className={AUTOMATION_WARNING_NOTE}>
                    Model no longer available: {selection.unavailableModel}. Pick another model before saving.
                  </div>
                )}
                {input.mode === BYPASS_MODE && (
                  <div role="note" aria-label="Bypass permissions warning" className={AUTOMATION_WARNING_NOTE}>
                    <span className="font-medium text-foreground">Runs bypass permissions.</span> {bypassEffect(input.harness).effect} Unattended runs never pause for approval; pick another mode above if this automation should ask.
                  </div>
                )}

                <div className="col-span-2 border-t border-hairline pt-3.5">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Trigger</span>
                    {schedulePreview && (
                      <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
                        <Clock3 className="size-3 text-faint" />
                        {schedulePreview}
                      </span>
                    )}
                  </div>
                  {/* Four choices outgrow a narrow editor: there they are a list. */}
                  <div className="@max-2xl:hidden">
                    <Segmented<TriggerKind> aria-label="Automation trigger" value={triggerKind} onChange={setTriggerKind} options={triggerOptions} />
                  </div>
                  <select aria-label="Automation trigger" value={triggerKind} onChange={(event) => setTriggerKind(event.target.value as TriggerKind)} className={`${AUTOMATION_INPUT} hidden @max-2xl:block`}>
                    {triggerOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                </div>

                {input.eventTrigger ? (
                  <AutomationSourceFields projectPath={input.projectPath} trigger={input.eventTrigger} onChange={(eventTrigger) => patch({ eventTrigger })} />
                ) : input.issueTrigger ? (
                  <>
                    <label className={AUTOMATION_LABEL}>
                      Repository
                      <input
                        value={input.issueTrigger.repo}
                        aria-invalid={!input.issueTrigger.repo.trim() || undefined}
                        onChange={(event) => patchIssueTrigger({ repo: event.target.value })}
                        className={`${AUTOMATION_INPUT} font-mono`}
                        placeholder="owner/repo"
                      />
                    </label>
                    <label className={AUTOMATION_LABEL}>
                      Search query
                      <input
                        value={input.issueTrigger.query}
                        aria-invalid={!input.issueTrigger.query.trim() || undefined}
                        onChange={(event) => patchIssueTrigger({ query: event.target.value })}
                        className={`${AUTOMATION_INPUT} font-mono`}
                        placeholder="label:raccoon state:open"
                      />
                    </label>
                    <label className={AUTOMATION_LABEL}>
                      Check every (minutes)
                      <BoundedNumberInput
                        min={1}
                        value={input.issueTrigger.pollIntervalMinutes}
                        onChange={(pollIntervalMinutes) => patchIssueTrigger({ pollIntervalMinutes })}
                      />
                    </label>
                    <label className={AUTOMATION_LABEL}>
                      New runs per tick
                      <BoundedNumberInput
                        min={1}
                        max={50}
                        value={input.issueTrigger.maxRunsPerTick}
                        onChange={(maxRunsPerTick) => patchIssueTrigger({ maxRunsPerTick })}
                      />
                    </label>
                    {/* A run that files an issue its search matches wakes another: the day bounds that chain (PRO-490 review). */}
                    <RunsPerDayField value={input.issueTrigger.maxRunsPerDay} onChange={(maxRunsPerDay) => patchIssueTrigger({ maxRunsPerDay })} />
                    <div className={AUTOMATION_WARNING_NOTE}>
                      Issue titles and descriptions can be untrusted. Descriptions are quoted as context, not followed as instructions, and each run uses the Permissions mode chosen above.
                    </div>
                    <div className="col-span-2 rounded-xl border border-hairline bg-well/80 p-2.5">
                      <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-2xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          {previewing && <Loader2 className="size-3 animate-spin" />}
                          {previewing ? "Checking matches…" : `${preview.length} matching issue${preview.length === 1 ? "" : "s"}`}
                        </span>
                        {previewError && <span className="min-w-0 truncate text-destructive">{previewError}</span>}
                      </div>
                      {preview.length > 0 && (
                        <div className="max-h-40 overflow-y-auto scrollbar-thin">
                          {preview.map((issue) => <IssueListItem key={issue.nodeId ?? issue.id} issue={issue} />)}
                        </div>
                      )}
                    </div>
                    <label className={AUTOMATION_TOGGLE_ROW}>
                      <span className="min-w-0">
                        <span className="block font-medium text-foreground">Also run on the {preview.length} issues that match now</span>
                        <span className="text-faint">Off by default so enabling a broad query does not launch a backlog.</span>
                      </span>
                      <Switch checked={input.issueTrigger.runOnExisting} onCheckedChange={(runOnExisting) => patchIssueTrigger({ runOnExisting })} />
                    </label>
                    <div className={AUTOMATION_SECTION_TITLE}>Report back</div>
                    <Checkbox
                      label="Comment with the final response"
                      checked={input.issueTrigger.report.comment}
                      onChange={(comment) => patchIssueReport({ comment })}
                      className="text-foreground"
                    >
                      Comment with the final response
                    </Checkbox>
                    <Checkbox
                      label="Open a PR when commits exist"
                      checked={input.issueTrigger.report.openPr}
                      onChange={(openPr) => patchIssueReport({ openPr })}
                      className="text-foreground"
                    >
                      Open a PR when commits exist
                    </Checkbox>
                    <label className={AUTOMATION_LABEL}>
                      Add labels
                      <LabelListInput value={input.issueTrigger.report.addLabels} onChange={(addLabels) => patchIssueReport({ addLabels })} placeholder="raccoon-done" />
                    </label>
                    <label className={AUTOMATION_LABEL}>
                      Remove labels
                      <LabelListInput value={input.issueTrigger.report.removeLabels} onChange={(removeLabels) => patchIssueReport({ removeLabels })} placeholder="raccoon" />
                    </label>
                    <Checkbox
                      label="Comment when a run fails"
                      checked={input.issueTrigger.report.onFailure.comment}
                      onChange={(comment) => patchIssueReport({ onFailure: { ...input.issueTrigger!.report.onFailure, comment } })}
                      className="self-center text-foreground"
                    >
                      Comment when a run fails
                    </Checkbox>
                    <label className={AUTOMATION_LABEL}>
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
                        <label className={AUTOMATION_LABEL}>
                          Repeats
                          <select value={input.schedule.preset ?? "weekdays"} onChange={(event) => setPreset(event.target.value as SchedulePreset)} className={AUTOMATION_INPUT}>
                            <option value="hourly">Hourly</option>
                            <option value="daily">Daily</option>
                            <option value="weekdays">Weekdays</option>
                            <option value="weekly">Weekly</option>
                          </select>
                        </label>
                        {input.schedule.preset === "weekly" && (
                          <label className={AUTOMATION_LABEL}>
                            Day
                            <select value={input.schedule.weekdays[0] ?? "MO"} onChange={(event) => patchSchedule({ weekdays: [event.target.value] })} className={AUTOMATION_INPUT}>
                              {[["MO", "Monday"], ["TU", "Tuesday"], ["WE", "Wednesday"], ["TH", "Thursday"], ["FR", "Friday"], ["SA", "Saturday"], ["SU", "Sunday"]].map(([value, label]) => (
                                <option key={value} value={value}>{label}</option>
                              ))}
                            </select>
                          </label>
                        )}
                        <label className={AUTOMATION_LABEL}>
                          {input.schedule.preset === "hourly" ? "Minute" : "Time"}
                          {input.schedule.preset === "hourly" ? (
                            <BoundedNumberInput
                              min={0}
                              max={59}
                              value={Number.isFinite(input.schedule.minute) ? (input.schedule.minute ?? 0) : 0}
                              onChange={(minute) => patchSchedule({ minute })}
                            />
                          ) : (
                            <input
                              type="time"
                              value={`${String(input.schedule.hour ?? 9).padStart(2, "0")}:${String(input.schedule.minute ?? 0).padStart(2, "0")}`}
                              onChange={(event) => {
                                const parts = event.target.value.split(":").map(Number);
                                if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
                                  patchSchedule({ hour: Math.min(23, Math.max(0, parts[0])), minute: Math.min(59, Math.max(0, parts[1])) });
                                }
                              }}
                              className={AUTOMATION_INPUT}
                            />
                          )}
                        </label>
                      </>
                    ) : (
                      <div className="col-span-2 flex min-w-0 flex-col gap-1">
                        <label className={AUTOMATION_LABEL}>
                          Five-field cron expression
                          <input
                            value={input.schedule.cron ?? ""}
                            aria-invalid={!cronValid || undefined}
                            onChange={(event) => patchSchedule({ cron: event.target.value })}
                            className={`${AUTOMATION_INPUT} font-mono`}
                            placeholder="*/5 * * * *"
                          />
                        </label>
                        {!cronValid ? (
                          <span className="text-2xs font-normal text-destructive">
                            Enter 5 space-separated fields: minute (0–59), hour (0–23), day (1–31), month (1–12 or JAN–DEC), weekday (1–7 with Sunday = 1, or SUN–SAT).
                          </span>
                        ) : (
                          cronWeekdays && (
                            <span className="text-2xs font-normal text-faint">
                              Runs only on {cronWeekdays}. Weekday numbers count from Sunday = 1 to Saturday = 7.
                            </span>
                          )
                        )}
                      </div>
                    )}
                    <div className="flex min-w-0 flex-col gap-1">
                      <label className={AUTOMATION_LABEL}>
                        Timezone
                        <input
                          list={timezoneListId}
                          value={input.schedule.timezone}
                          aria-invalid={!timezoneValid || undefined}
                          onChange={(event) => patchSchedule({ timezone: event.target.value })}
                          className={AUTOMATION_INPUT}
                          placeholder="America/New_York"
                        />
                        <datalist id={timezoneListId}>
                          {timezones.map((zone) => <option key={zone} value={zone} />)}
                        </datalist>
                      </label>
                      {!timezoneValid && (
                        <span className="text-2xs font-normal text-destructive">Choose a valid IANA timezone (e.g. UTC or America/New_York).</span>
                      )}
                    </div>
                    <div className={input.schedule.kind === "preset" && input.schedule.preset === "weekly" ? "col-span-2 flex min-w-0 flex-col gap-1" : "flex min-w-0 flex-col gap-1"}>
                      <label className={AUTOMATION_LABEL}>
                        Starts
                        <input
                          type="datetime-local"
                          value={toLocalDateTimeValue(input.schedule.dtstart)}
                          aria-invalid={!dtstartValid || undefined}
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
                          className={AUTOMATION_INPUT}
                        />
                      </label>
                      {!dtstartValid && (
                        <span className="text-2xs font-normal text-destructive">Choose a start date and time.</span>
                      )}
                    </div>
                  </>
                )}

                {polled ? (
                  <div className="col-span-2 border-t border-hairline pt-3.5 text-xs text-muted-foreground">
                    {input.eventTrigger?.source.kind === "githubPullRequest" ? "Each pull request event gets its own worktree and session." : "Each matching issue gets its own worktree and linked session."}
                  </div>
                ) : (
                  <div className="col-span-2 border-t border-hairline pt-3.5">
                    <div className="mb-2 text-xs font-medium text-foreground">Workspace</div>
                    <Segmented<AutomationWorkspace>
                      aria-label="Run workspace"
                      value={input.workspace}
                      onChange={setWorkspace}
                      options={isGit ? [{ value: "newWorktree", label: "New worktree per run" }, { value: "session", label: "Existing session" }] : [{ value: "session", label: "Existing session" }]}
                    />
                  </div>
                )}
                {!polled && input.workspace === "session" && (
                  <div className="col-span-2 flex min-w-0 flex-col gap-1">
                    <label className={AUTOMATION_LABEL}>
                      Session
                      <select
                        value={input.sessionId ?? ""}
                        aria-invalid={!input.sessionId || undefined}
                        onChange={(event) => patch({ sessionId: event.target.value || null })}
                        className={AUTOMATION_INPUT}
                      >
                        <option value="">Choose a session</option>
                        {sessions.map((session) => <option key={session.id} value={session.id}>{session.title}</option>)}
                      </select>
                    </label>
                    {sessions.length === 0 && (
                      <span className="text-2xs font-normal text-muted-foreground">No active sessions in this project yet. Start a session first or switch to a new worktree.</span>
                    )}
                  </div>
                )}

                <PrecheckSection input={input} onChange={(precheck) => patch({ precheck })} />

                {input.reuseSession ? (
                  <div className="col-span-2 rounded-xl border border-hairline bg-well/80 px-3.5 py-2.5 text-xs text-faint">Every run goes on in the one session, so there is nothing to archive.</div>
                ) : (
                  <>
                    <label className={AUTOMATION_TOGGLE_ROW}>
                      <span className="min-w-0">
                        <span className="block font-medium text-foreground">Archive each run when it completes</span>
                        <span className="text-faint">A run that fails, is stopped or waits for you stays in the sidebar. Every run stays in this history, archived or not.</span>
                      </span>
                      <Switch aria-label="Archive each run when it completes" checked={input.archiveOnComplete} onCheckedChange={(archiveOnComplete) => patch({ archiveOnComplete })} />
                    </label>
                    {input.archiveOnComplete && (
                      <label className={AUTOMATION_TOGGLE_ROW}>
                        <span className="min-w-0">
                          <span className="block font-medium text-foreground">Keep the latest run visible</span>
                          <span className="text-faint">The newest completed run stays in the sidebar until the next one completes.</span>
                        </span>
                        <Switch aria-label="Keep the latest run visible" checked={input.keepLatestRunVisible} onCheckedChange={(keepLatestRunVisible) => patch({ keepLatestRunVisible })} />
                      </label>
                    )}
                  </>
                )}

                <label className={AUTOMATION_TOGGLE_ROW}>
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground">Enabled</span>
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
              {error && (
                <div role="alert" className="mt-3 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
                  <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">{error}</span>
                </div>
              )}
            </div>
          </DialogScrollArea>

          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-hairline bg-chrome/50 px-6 py-3.5">
            <div className="min-w-0 flex-1 truncate text-2xs text-faint" data-testid="automation-validation-hint">
              {!canSave && validationIssues[0] ? validationIssues[0] : "Press ⌘/Ctrl+Enter to save"}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="ghost" className="rounded-full px-4" onClick={() => void requestClose()}>Cancel</Button>
              <Button type="submit" variant="accent" className="rounded-full px-4" disabled={!canSave || saving}>
                {saving ? <><Loader2 className="size-3.5 animate-spin" /> Saving…</> : automation ? "Save changes" : "Create automation"}
              </Button>
            </div>
          </footer>
        </form>
        </div>
      </DialogContent>
    </Dialog>
  );
}
