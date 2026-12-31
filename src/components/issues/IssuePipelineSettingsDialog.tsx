import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ChevronDown, ChevronRight } from "@/icons";
import { Segmented, SettingRow, Switch } from "@/components/ui/controls";
import { AgentModelField } from "@/components/models/AgentModelField";
import { errorMessage } from "@/lib/api";
import { automationInput } from "@/lib/automationInput";
import { updateAutomation, useAutomationStore } from "@/lib/automations";
import { canChooseSmallFindings, canFixChecks, cloudPipelineSettings, fixChecksOf, pipelineMode, pipelineModePatch, pipelineSettings, switchChoiceOf, switchDefaultOf, trialSessionsOf, trialSummary, useIssuePipelines, type PipelineMode, type SwitchDefault } from "@/lib/issuePipeline";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useModels } from "@/lib/models";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { leaveMachineTrial, saveMachineAutopilot, useMachineAutomations } from "@/lib/machineAutomations";
import { useMachineConnections } from "@/lib/machineConnections";
import { leaveProjectTrial, updateProject } from "@/lib/sessions";
import type { Automation } from "@/types/automations";
import type { IssuePipelineSettings, SmallFindings } from "@/types/issuePipeline";
import type { Project } from "@/types/session";
import { isMachineKey, parseMachineKey, type CloudProject } from "@/types/target";

const ROUNDS = ["1", "2", "3", "4", "5"] as const;

const SWITCH_DEFAULTS: { value: SwitchDefault; label: string; title: string }[] = [
  { value: "issues", label: "My sessions", title: "On for every session you start on a branch, and for one started from a GitHub or Linear issue. Off for one an agent, a link or an automation starts" },
  { value: "all", label: "All sessions", title: "On for every new session on a branch, whoever starts it" },
  { value: "off", label: "Off", title: "Off for every new session, including those started from an issue" },
];

/**
 * Which new sessions a launch switch starts on in. Left alone it is "My
 * sessions" and nothing is stored; "All sessions" and "Off" are the project's
 * own choice, which every launch then starts at (#700).
 */
function SwitchDefaultControl({ choice, onChange, disabled, "aria-label": ariaLabel }: { choice: boolean | undefined; onChange: (choice: boolean | undefined) => void; disabled: boolean; "aria-label": string }) {
  return <Segmented<SwitchDefault> aria-label={ariaLabel} disabled={disabled} value={switchDefaultOf(choice)} onChange={(value) => onChange(switchChoiceOf(value))} options={SWITCH_DEFAULTS} />;
}

const REVIEWER_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const LOCAL_CMD_INPUT = "h-8 min-w-0 tx-field rounded-[10px] px-2.5 text-body text-foreground outline-none disabled:opacity-60";

const REVIEWER_AGENTS = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
];

/**
 * The model and effort a project's reviewer runs on. Left alone the
 * reviewer copies the author's, as it always did; a review reads a diff, so
 * a project may put it on a smaller model than the one that wrote the change.
 * Chosen in the shared picker (P8); the pipeline stores no Fast for its
 * reviewer, so none is offered.
 */
function ReviewerChoice({ settings, disabled, save }: { settings: IssuePipelineSettings; disabled: boolean; save: (patch: Partial<IssuePipelineSettings>) => void }) {
  const models = useModels().filter((model) => model.harness === "claude" || model.harness === "codex");
  const chosen = models.find((model) => model.id === settings.reviewerModel);
  // The agent is the chosen model's; with the author's model it is the one last looked at.
  const [looked, setLooked] = useState("claude");
  const agent = chosen?.harness ?? looked;
  // The efforts the chosen model has; any of them while the author's model decides.
  const efforts = settings.reviewerModel ? chosen?.efforts ?? REVIEWER_EFFORTS : REVIEWER_EFFORTS;
  return (
    <span className="flex min-w-0 justify-end">
      <AgentModelField
        testIdPrefix="reviewer-model"
        label="Reviewer model"
        className="h-7 w-auto max-w-full rounded-lg px-2.5"
        disabled={disabled}
        value={{ agent, model: settings.reviewerModel ?? "", effort: settings.reviewerEffort ?? "" }}
        onChange={(next, changed) => {
          if (changed === "agent") setLooked(next.agent);
          save({ reviewerModel: next.model || null, reviewerEffort: next.effort || null });
        }}
        agents={REVIEWER_AGENTS}
        models={models}
        efforts={efforts}
        defaultModelLabel="The author's model"
        defaultEffortLabel={settings.reviewerModel ? "Default effort" : "The author's effort"}
      />
    </span>
  );
}

const MODE_LABEL = "When a run is ready to merge";
const MODE_WORDS: Record<PipelineMode, string> = {
  off: "It stops at Ready to merge, for you to merge.",
  trial: "Trial records what Auto would have done, then stops at Ready to merge. A project you add starts in Trial, also one you removed and added again.",
  auto: "It merges once reviewed, with its checks passed.",
};
const SMALL_FINDINGS: { value: SmallFindings; label: string; words: string }[] = [
  { value: "mend", label: "Fix first", words: "The author fixes them once before the merge, and the fix is reviewed. What a ticket's run leaves open goes into a follow-up ticket." },
  { value: "ticket", label: "Open a ticket", words: "The pull request is merged as it is, and they go into a follow-up ticket." },
  { value: "leave", label: "Leave them", words: "They stay in the review on the pull request, and nothing follows." },
];
const TRIAL_PROJECT_HELD = "This project is in Trial. Leave Trial first.";

/** A titled group of the dialog's rows. */
function Section({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="mt-5">
      <h3 className="text-body font-medium text-muted-foreground">{title}</h3>
      {description && <p className="text-support leading-relaxed text-muted-foreground">{description}</p>}
      <div className="flex flex-col">{children}</div>
    </section>
  );
}

/** What the folded options hold that is not as a new project has it, so nothing set there goes unseen; else what they are. */
function moreSummary(settings: IssuePipelineSettings): string {
  const fixing = fixChecksOf(settings);
  const count = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : null);
  const set = [
    settings.mergeMethod !== "merge" ? (settings.mergeMethod === "squash" ? "Squash" : "Rebase") : null,
    settings.maxRounds !== 3 ? count(settings.maxRounds, "review round", "review rounds") : null,
    settings.reviewerModel || settings.reviewerEffort ? "own reviewer" : null,
    fixing.maxRounds !== 3 ? count(fixing.maxRounds, "CI fix", "CI fixes") : null,
    fixing.rerunFirst ? null : "no re-run first",
    (settings.maxResolutions ?? 3) !== 3 ? count(settings.maxResolutions ?? 3, "conflict attempt", "conflict attempts") : null,
    count(settings.ignoredChecks.length, "ignored check", "ignored checks"),
    count(settings.protected.paths.length, "protected path", "protected paths"),
  ].filter(Boolean);
  return set.join(" · ") || "Merge method, rounds, limits, ignored checks, protected paths";
}

/** One pattern or name per line; commas work too, since a check name has none. */
function lines(text: string, alsoCommas: boolean): string[] {
  return text
    .split(alsoCommas ? /[\n,]/ : /\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * An automation keeps the switches it was saved with, so one saved during the
 * project's Trial goes on starting its runs in it. Whoever leaves Trial here
 * may never open it, and would wait for merges that do not come. It is said,
 * and switched over by their click alone.
 */
function StillInTrial({ automations }: { automations: Automation[] }) {
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const one = automations.length === 1;
  const switchOver = async () => {
    setSwitching(true);
    setError(null);
    try {
      for (const automation of automations) {
        await updateAutomation(automation.id, { ...automationInput(automation), pipeline: { ...automation.pipeline, resolveConflicts: !!automation.pipeline?.resolveConflicts, autoMerge: true, trial: false } }, automation.machine?.revision);
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSwitching(false);
    }
  };
  return (
    <div className="py-2.5">
      <div data-testid="automations-in-trial" className="flex items-center justify-between gap-4 py-2.5">
        <div className="min-w-0">
          <div className="text-body font-medium">{one ? "1 automation still starts its runs in Trial" : `${automations.length} automations still start their runs in Trial`}</div>
          <p className="break-words text-support leading-relaxed text-muted-foreground">{automations.map((automation) => automation.name).join(", ")}. Switched to Auto, new runs merge once reviewed, with their checks passed.</p>
          {error && <p role="alert" className="text-body leading-relaxed text-destructive">{error}</p>}
        </div>
        <Button size="sm" variant="secondary" className="shrink-0" disabled={switching} onClick={() => void switchOver()}>{one ? "Switch it to Auto" : "Switch them to Auto"}</Button>
      </div>
    </div>
  );
}

async function store(projectPath: string, settings: IssuePipelineSettings): Promise<void> {
  await (isMachineKey(projectPath) ? saveMachineAutopilot(projectPath, settings) : updateProject(projectPath, { issuePipeline: settings }));
}

/**
 * How one project carries a session started from an issue on to a pull
 * request, a review and a merge. Each change is saved as it is made, like
 * the rest of the project menu. A project under a `machine:` key is another
 * computer's: it is read, saved and taken out of Trial there.
 */
export function IssuePipelineSettingsDialog({ project, open, onOpenChange }: { project: Pick<Project, "path" | "name" | "issuePipeline">; open: boolean; onOpenChange: (open: boolean) => void }) {
  const machineId = parseMachineKey(project.path)?.machineId;
  const machineName = useMachineConnections().machines.find((machine) => machine.machineId === machineId)?.name ?? "the machine";
  const machine = useMachineAutomations().machines[machineId ?? ""];
  // The models listed here are this computer's.
  const reviewerChoice = (useExperimentalSettings()?.orchestratorRuns ?? false) && !machineId;
  const stored = pipelineSettings(project);
  // What was last asked for, until the project says the same. Two changes
  // made before the first is saved build on each other rather than on what
  // the project still held, so neither undoes the other.
  const intent = useRef<IssuePipelineSettings | null>(null);
  const [draft, setDraft] = useState<IssuePipelineSettings | null>(null);
  const settings = draft ?? stored;
  const [paths, setPaths] = useState(settings.protected.paths.join("\n"));
  const [ignored, setIgnored] = useState(settings.ignoredChecks.join("\n"));
  const [localCommand, setLocalCommand] = useState(settings.localCheckCommand ?? "");
  const [error, setError] = useState<string | null>(null);

  // The text boxes follow the project when the dialog is opened for it, not while someone types.
  useEffect(() => {
    if (!open) return;
    const current = pipelineSettings(project);
    setPaths(current.protected.paths.join("\n"));
    setIgnored(current.ignoredChecks.join("\n"));
    setLocalCommand(current.localCheckCommand ?? "");
    setError(null);
  }, [open, project.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // The saves not answered yet, for leaving Trial to wait on.
  const saves = useRef(new Set<Promise<boolean>>());
  const save = (patch: Partial<IssuePipelineSettings>): Promise<boolean> => {
    const sent = send(patch);
    saves.current.add(sent);
    void sent.finally(() => saves.current.delete(sent));
    return sent;
  };
  const send = async (patch: Partial<IssuePipelineSettings>): Promise<boolean> => {
    const next = { ...(intent.current ?? stored), ...patch };
    intent.current = next;
    setDraft(next);
    setError(null);
    const settled = () => {
      if (intent.current !== next) return;
      intent.current = null;
      setDraft(null);
    };
    try {
      await store(project.path, next);
      settled();
      return true;
    } catch (cause) {
      settled();
      setError(errorMessage(cause));
      return false;
    }
  };
  // The two lists are saved when their box loses focus, and when the dialog
  // closes with the cursor still in one: Escape must not drop what was typed.
  const saveLists = async (): Promise<boolean> => {
    const current = intent.current ?? stored;
    const nextPaths = lines(paths, false);
    const nextIgnored = lines(ignored, true);
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);
    if (same(nextPaths, current.protected.paths) && same(nextIgnored, current.ignoredChecks) && localCommand.trim() === (current.localCheckCommand ?? "")) return true;
    return save({ protected: { ...current.protected, paths: nextPaths }, ignoredChecks: nextIgnored, ...(localCommand.trim() !== (current.localCheckCommand ?? "") ? { localCheckCommand: localCommand.trim() || null } : {}) });
  };
  const off = !settings.enabled;
  const mode = pipelineMode(settings);
  const fixChecks = fixChecksOf(settings);
  const localPipelines = useIssuePipelines();
  const pipelines = machineId ? machine?.pipelines ?? [] : localPipelines;
  const localAutomations = useAutomationStore().automations;
  // A bot's duty is changed on its bot's own page.
  const stillInTrial = (machineId ? machine?.automations ?? [] : localAutomations).filter((automation) => automation.projectPath === project.path && automation.pipeline?.trial && !automation.bot);
  const [leaving, setLeaving] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  // Its own command, not a save: a save without Trial is what an older app sends, and must not end it.
  const leaveTrial = async (toAuto = false) => {
    setLeaving(true);
    try {
      // A change still being saved could put the project back in Trial after it left, and the click that leaves a text
      // box saves it first. One that could not be saved is said, and the project stays as it is.
      while (saves.current.size) if (!(await Promise.all(saves.current)).every(Boolean)) return;
      setError(null);
      const left = pipelineSettings(isMachineKey(project.path) ? { issuePipeline: await leaveMachineTrial(project.path) } : await leaveProjectTrial(project.path));
      // Built on what the project holds after it left: the settings shown here are still Trial's.
      // Trial kept which sessions Auto starts on; "Off" there is no Auto at all, so that one starts at the default.
      if (toAuto) await store(project.path, { ...left, ...pipelineModePatch(left, "auto"), ...(trialSessionsOf(left) === "all" ? { autoMerge: true } : {}) });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLeaving(false);
    }
  };
  const chooseMode = (next: PipelineMode) => {
    if (next === mode) return;
    // Off is where leaving Trial lands.
    if (mode === "trial") {
      if (next === "off") void leaveTrial();
      return;
    }
    void save(pipelineModePatch(settings, next));
  };
  const hasLocalCommand = localCommand.trim().length > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          onOpenChange(true);
          return;
        }
        void saveLists().then((ok) => {
          if (ok) onOpenChange(false);
        });
      }}
    >
      <DialogContent width="max-w-[40rem]" className="rounded-[24px] border border-hairline-strong bg-popover shadow-elevated">
        <DialogHeader>
          <DialogTitle className="text-body font-semibold">Autopilot · {project.name}{machineId && ` on ${machineName}`}</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">
            What happens after a session reports its work done: a pull request, a review by a second session, and a merge.{machineId && ` All of it on ${machineName}, where these settings are kept.`}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col">
          <SettingRow
            label="Open a pull request and review it"
            description="Off leaves a session started from an issue as it was: the agent writes code and nothing follows."
            control={<Switch aria-label="Open a pull request and review it" checked={settings.enabled} onCheckedChange={(enabled) => void save({ enabled })} />}
          />

          <Section title="Intake triage">
            <SettingRow
              disabled={off}
              label="Reproduce bugs first"
              description="Require a failing test or verified reproduction before editing production code."
              control={<Switch aria-label="Reproduce bugs first" disabled={off} checked={settings.reproduceBugsFirst ?? false} onCheckedChange={(reproduceBugsFirst) => void save({ reproduceBugsFirst })} />}
            />
            <SettingRow
              disabled={off}
              label="Approve feature plans"
              description="Pause feature issues for your approval on a short plan before branching or editing code."
              control={<Switch aria-label="Approve feature plans" disabled={off} checked={settings.approveFeaturePlans ?? false} onCheckedChange={(approveFeaturePlans) => void save({ approveFeaturePlans })} />}
            />
            <SettingRow
              disabled={off}
              label="Answer questions without a branch"
              description="Reply to question issues directly without starting a branch or pull request."
              control={<Switch aria-label="Answer questions without a branch" disabled={off} checked={settings.answerQuestionsWithoutBranch ?? false} onCheckedChange={(answerQuestionsWithoutBranch) => void save({ answerQuestionsWithoutBranch })} />}
            />
          </Section>

          <Section title="Merging">
            <SettingRow
              disabled={off || settings.requirePerson}
              label={MODE_LABEL}
              description={settings.requirePerson ? "“A person does the merge” is on below, so every run stops at Ready to merge." : MODE_WORDS[mode]}
              control={<Segmented<PipelineMode> aria-label={MODE_LABEL} disabled={off || settings.requirePerson || leaving} value={mode} onChange={chooseMode}
                options={[
                  { value: "off", label: "Off" },
                  { value: "trial", label: "Trial" },
                  { value: "auto", label: "Auto", disabled: mode === "trial", title: mode === "trial" ? TRIAL_PROJECT_HELD : undefined },
                ]} />}
            />
            {mode === "trial" && (
              <div className="py-2.5">
                <div data-testid="project-trial" className="flex items-center justify-between gap-4 py-2.5">
                  <div className="min-w-0">
                    <div className="text-body font-medium">This project is in Trial</div>
                    <p className="text-support leading-relaxed text-muted-foreground">{trialSummary(pipelines, project.path)} Switch to Auto to let new runs merge by themselves. Runs already in Trial stay in it until you leave it on each.</p>
                  </div>
                  <div className="flex shrink-0 flex-col items-stretch gap-1.5">
                    <Button size="sm" variant="secondary" disabled={off || settings.requirePerson || leaving} onClick={() => void leaveTrial(true)}>Switch to Auto</Button>
                    <Button size="sm" variant="outline" disabled={leaving} onClick={() => void leaveTrial()}>Leave Trial</Button>
                  </div>
                </div>
              </div>
            )}
            {mode !== "trial" && !off && !settings.requirePerson && stillInTrial.length > 0 && <StillInTrial automations={stillInTrial} />}
            <SettingRow
              disabled={off || settings.requirePerson || mode === "off"}
              label="Which new sessions start with it"
              description="Each session keeps its own switch."
              control={<Segmented<SwitchDefault> aria-label="Which new sessions start with it" disabled={off || settings.requirePerson || mode === "off"}
                value={mode === "trial" ? trialSessionsOf(settings) : switchDefaultOf(settings.autoMerge)}
                onChange={(value) => void save(mode === "trial" ? { trialSessions: value } : { autoMerge: switchChoiceOf(value) })} options={SWITCH_DEFAULTS} />}
            />
            <SettingRow
              disabled={off}
              label="A person does the merge"
              description="For a repository that deploys from its default branch. Overrides the mode above."
              control={<Switch aria-label="A person does the merge" disabled={off} checked={settings.requirePerson} onCheckedChange={(requirePerson) => save({ requirePerson })} />}
            />
          </Section>

          <Section title="Before the merge">
          {canChooseSmallFindings(project.issuePipeline) && (
            <SettingRow disabled={off} label="Small findings" description={`The review found something too small to hold the merge. ${SMALL_FINDINGS.find((choice) => choice.value === (settings.smallFindings ?? "mend"))?.words ?? ""}${(settings.smallFindings ?? "mend") === "mend" && settings.maxRounds < 3 ? " It needs 3 review rounds: with fewer they are not fixed first." : ""}`}
              control={<Segmented<SmallFindings> aria-label="Small findings" disabled={off} value={settings.smallFindings ?? "mend"} onChange={(smallFindings) => void save({ smallFindings })} options={SMALL_FINDINGS.map(({ value, label }) => ({ value, label }))} />} />
          )}
          <SettingRow disabled={off} label="Local check command" description="TerminalX runs this command on the final reviewed head, with a 30-minute timeout. Leave empty to use hosted checks."
            control={<input aria-label="Local check command" disabled={off} className={LOCAL_CMD_INPUT} value={localCommand} onChange={(event) => setLocalCommand(event.target.value)} onBlur={() => void saveLists()} />} />
          <SettingRow disabled={off || !hasLocalCommand} label="Use local checks instead of optional hosted checks" description="They run as they are in the change itself. Required GitHub checks and repository rules still apply. Requires a local check command."
            control={<Switch aria-label="Use local checks instead of optional hosted checks" disabled={off || !hasLocalCommand} checked={settings.localChecksOnly ?? false} onCheckedChange={(localChecksOnly) => void save({ localChecksOnly, ...(localCommand.trim() !== (settings.localCheckCommand ?? "") ? { localCheckCommand: localCommand.trim() || null } : {}) })} />} />
          </Section>

          <Section title="Always left for a person" description="A pull request that touches any of these is reviewed and checked, then waits at Ready to merge.">
            <div className="flex flex-col">
              {(
                [
                  ["migrations", "Database migrations", "Migration directories, .sql files, schema files."],
                  ["deploy", "Deploy configuration", "CI workflows, Dockerfiles, infrastructure and hosting config."],
                  ["security", "What the security pass flags", "Any finding the reviewer raises in its security pass, whatever its severity."],
                ] as const
              ).map(([key, label, description]) => (
                <SettingRow
                  key={key}
                  disabled={off}
                  label={label}
                  description={description}
                  control={<Switch aria-label={label} disabled={off} checked={settings.protected[key]} onCheckedChange={(value) => save({ protected: { ...settings.protected, [key]: value } })} />}
                />
              ))}
            </div>
          </Section>

          <Section title="Fixing by itself">
            {canFixChecks(project.issuePipeline) && <>
              <SettingRow disabled={off} label="Fix failed checks" description="Sends a failed check to the author session, up to the number set under More options. Every fix is reviewed again before a merge. Each uses the author's and the reviewer's agent. For new sessions: one already running keeps its own switch."
                control={<Switch aria-label="Fix failed checks" disabled={off} checked={fixChecks.enabled} onCheckedChange={(enabled) => void save({ fixChecks: { ...fixChecks, enabled } })} />} />
            </>}
            <SettingRow disabled={off} label="Resolve conflicts automatically" description="Waits for idle conversations, merges the base, runs checks and reviews the new head. Which new sessions start with it on."
              control={<SwitchDefaultControl aria-label="Resolve conflicts automatically" disabled={off} choice={settings.resolveConflicts} onChange={(resolveConflicts) => void save({ resolveConflicts })} />} />
          </Section>

          <details open={moreOpen} onToggle={(event) => setMoreOpen(event.currentTarget.open)} data-testid="autopilot-more-options" className="tx-quiet mt-5 rounded-xl px-3.5 py-2.5">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-body font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
              <span className="inline-flex shrink-0 items-center gap-1.5">
                {moreOpen ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
                More options
              </span>
              <span className="truncate font-normal">{moreSummary(settings)}</span>
            </summary>
            <div className="flex flex-col">
          <SettingRow
            disabled={off}
            label="Merge method"
            description="How TerminalX merges. The repository must allow it; branch protection is never bypassed."
            control={
              <Segmented<IssuePipelineSettings["mergeMethod"]>
                aria-label="Merge method"
                disabled={off}
                value={settings.mergeMethod}
                onChange={(mergeMethod) => save({ mergeMethod })}
                options={[
                  { value: "merge", label: "Merge commit" },
                  { value: "squash", label: "Squash" },
                  { value: "rebase", label: "Rebase" },
                ]}
              />
            }
          />
          <SettingRow
            disabled={off}
            label="Review rounds"
            description="Then open findings are left to you."
            control={
              <Segmented
                aria-label="Review rounds"
                disabled={off}
                value={ROUNDS.includes(String(settings.maxRounds) as (typeof ROUNDS)[number]) ? String(settings.maxRounds) : "3"}
                onChange={(rounds) => save({ maxRounds: Number(rounds) })}
                options={ROUNDS.map((value) => ({ value, label: value }))}
              />
            }
          />
          {/* Part of the orchestrator work: shown with its switch in Settings → Experimental. */}
          {reviewerChoice && (
            <SettingRow
              disabled={off}
              label="Reviewer runs on"
              description="The model and effort of the Reviewer tab. Left alone it copies the author's. A model of another agent than the author's is not used: the author's stands."
              control={<ReviewerChoice settings={settings} disabled={off} save={save} />}
            />
          )}
            {canFixChecks(project.issuePipeline) && <>
              <SettingRow disabled={off || !fixChecks.enabled} label="CI fix rounds" description="Per pull request. Then the run stops and asks you."
                control={<Segmented aria-label="CI fix rounds" disabled={off || !fixChecks.enabled} value={String(fixChecks.maxRounds)} options={ROUNDS.map((value) => ({ value, label: value }))} onChange={(value) => void save({ fixChecks: { ...fixChecks, maxRounds: Number(value) } })} />} />
              <SettingRow disabled={off || !fixChecks.enabled} label="Run a failed check again first" description="Once per commit, on GitHub Actions. If it then passes, no fix is made."
                control={<Switch aria-label="Run a failed check again first" disabled={off || !fixChecks.enabled} checked={fixChecks.rerunFirst} onCheckedChange={(rerunFirst) => void save({ fixChecks: { ...fixChecks, rerunFirst } })} />} />
            </>}
            <SettingRow disabled={off} label="Conflict resolution limit" description="Attempts per pull request, then the run stops and asks you."
              control={<Segmented aria-label="Conflict resolution limit" disabled={off} value={String(settings.maxResolutions ?? 3)} options={ROUNDS.map((value) => ({ value, label: value }))} onChange={(value) => void save({ maxResolutions: Number(value) })} />} />
          <label className="flex flex-col gap-1 py-2 text-body">
            <span className="text-body font-medium">Checks that never hold a merge</span>
            <span className="leading-relaxed text-muted-foreground">
              A part of the check’s name, one per line: for a job with no runner, say. Only for checks branch protection does not require; a required check always has to pass.
            </span>
            <textarea
              aria-label="Checks that never hold a merge"
              rows={2}
              disabled={off}
              value={ignored}
              spellCheck={false}
              placeholder="windows-latest"
              onChange={(event) => setIgnored(event.target.value)}
              onBlur={saveLists}
              className="resize-y rounded-md bg-well px-2 py-1.5 font-mono text-code outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
            />
          </label>
            <label className="flex flex-col gap-1 py-2 text-body">
              <span className="text-body font-medium">Paths always left for a person</span>
              <span className="leading-relaxed text-muted-foreground">One per line, written as in a .gitignore. Added to the kinds of change above.</span>
              <textarea
                aria-label="Protected paths"
                rows={3}
                disabled={off}
                value={paths}
                spellCheck={false}
                placeholder={"saas/src/billing/\n*.plist"}
                onChange={(event) => setPaths(event.target.value)}
                onBlur={saveLists}
                className="resize-y rounded-md bg-well px-2 py-1.5 font-mono text-code outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
              />
            </label>
            </div>
          </details>

          <p className="mt-4 text-support text-muted-foreground">
            GitHub and Linear issue updates run without additional approval. Only deleting an issue requires explicit human approval.
          </p>
        </div>

        {error && <div className="mt-2 rounded-md bg-destructive/10 px-3 py-2 text-body text-destructive">{error}</div>}
      </DialogContent>
    </Dialog>
  );
}

/**
 * A cloud project's issue pipeline (#433). Its workspaces carry an issue
 * session to a pull request and a review, and stop at Ready to merge: a cloud
 * workspace never merges by itself, so there is no switch for that and no
 * category to keep for a person. What is set here is kept on this computer,
 * and taken to the workspace with each issue session started from here.
 */
export function CloudIssuePipelineSettingsDialog({ project, open, onOpenChange }: { project: CloudProject; open: boolean; onOpenChange: (open: boolean) => void }) {
  const prefs = usePrefs();
  const settings = cloudPipelineSettings(project.key, prefs);
  const [ignored, setIgnored] = useState(settings.ignoredChecks.join("\n"));
  const [localCommand, setLocalCommand] = useState(settings.localCheckCommand ?? "");
  useEffect(() => {
    if (open) {
      const current = cloudPipelineSettings(project.key);
      setIgnored(current.ignoredChecks.join("\n"));
      setLocalCommand(current.localCheckCommand ?? "");
    }
  }, [open, project.key]);
  const save = (patch: Partial<IssuePipelineSettings>) => {
    const current = getPrefs().cloudIssuePipelines;
    setPrefs({ cloudIssuePipelines: { ...current, [project.key]: { ...cloudPipelineSettings(project.key), ...patch } } });
  };
  const saveIgnored = () => {
    const next = lines(ignored, true);
    const current = cloudPipelineSettings(project.key).ignoredChecks;
    if (next.length !== current.length || next.some((value, index) => value !== current[index]) || localCommand.trim() !== (settings.localCheckCommand ?? "")) save({ ignoredChecks: next, localCheckCommand: localCommand.trim() || null });
  };
  const off = !settings.enabled;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) saveIgnored();
        onOpenChange(next);
      }}
    >
      <DialogContent width="max-w-[36rem]" className="rounded-[24px] border border-hairline-strong bg-popover shadow-elevated">
        <DialogHeader>
          <DialogTitle className="text-body font-semibold">Autopilot · {project.fullName}</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">
            A session started from an issue in this project's cloud VMs is carried on to a pull request and a review by a second session there, and stops at Ready to merge. You merge it from the issue page, with your own GitHub sign-in. These settings are kept on this computer and go to the workspace with each issue session started from here.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col divide-y divide-hairline">
          <SettingRow
            label="Open a pull request and review it"
            description="Off leaves a session started from an issue as it was: the agent writes code and nothing follows."
            control={<Switch aria-label="Open a pull request and review it" checked={settings.enabled} onCheckedChange={(enabled) => save({ enabled })} />}
          />
          <SettingRow disabled={off} label="Resolve conflicts automatically" description="A resolver waits for idle conversations and reviews each changed head. Cloud merges still require a person. Which new sessions start with it on."
            control={<SwitchDefaultControl aria-label="Resolve conflicts automatically" disabled={off} choice={settings.resolveConflicts} onChange={(resolveConflicts) => save({ resolveConflicts })} />} />
          <SettingRow disabled={off} label="Conflict resolution limit" description="Stop for a person after this many attempts."
            control={<Segmented aria-label="Conflict resolution limit" disabled={off} value={String(settings.maxResolutions ?? 3)} options={ROUNDS.map((value) => ({ value, label: value }))} onChange={(value) => save({ maxResolutions: Number(value) })} />} />
          <SettingRow disabled={off} label="Local check command" description="The runtime runs this command on the final reviewed head with a 30-minute timeout."
            control={<input aria-label="Local check command" disabled={off} className={LOCAL_CMD_INPUT} value={localCommand} onChange={(event) => setLocalCommand(event.target.value)} onBlur={saveIgnored} />} />
          <SettingRow disabled={off || !localCommand.trim()} label="Use local checks instead of optional hosted checks" description="Required hosted checks and repository rules still apply."
            control={<Switch aria-label="Use local checks instead of optional hosted checks" disabled={off || !localCommand.trim()} checked={settings.localChecksOnly ?? false} onCheckedChange={(localChecksOnly) => save({ localChecksOnly, ...(localCommand.trim() !== (settings.localCheckCommand ?? "") ? { localCheckCommand: localCommand.trim() || null } : {}) })} />} />
          <SettingRow
            disabled={off}
            label="Review rounds"
            description="How many reviews a pull request gets before the open findings are left to you."
            control={
              <Segmented
                aria-label="Review rounds"
                disabled={off}
                value={ROUNDS.includes(String(settings.maxRounds) as (typeof ROUNDS)[number]) ? String(settings.maxRounds) : "3"}
                onChange={(rounds) => save({ maxRounds: Number(rounds) })}
                options={ROUNDS.map((value) => ({ value, label: value }))}
              />
            }
          />
          <SettingRow
            disabled={off}
            label="Merge method"
            description="How Merge on the issue page merges. The repository must allow it; branch protection is never bypassed."
            control={
              <Segmented<IssuePipelineSettings["mergeMethod"]>
                aria-label="Merge method"
                disabled={off}
                value={settings.mergeMethod}
                onChange={(mergeMethod) => save({ mergeMethod })}
                options={[
                  { value: "merge", label: "Merge commit" },
                  { value: "squash", label: "Squash" },
                  { value: "rebase", label: "Rebase" },
                ]}
              />
            }
          />
          <label className="flex flex-col gap-1 py-2 text-body">
            <span className="text-body font-medium">Checks that never hold a merge</span>
            <span className="leading-relaxed text-muted-foreground">
              A part of the check’s name, one per line. Only for checks branch protection does not require; a required check always has to pass.
            </span>
            <textarea
              aria-label="Checks that never hold a merge"
              rows={2}
              disabled={off}
              value={ignored}
              spellCheck={false}
              placeholder="windows-latest"
              onChange={(event) => setIgnored(event.target.value)}
              onBlur={saveIgnored}
              className="resize-y rounded-md bg-well px-2 py-1.5 font-mono text-code outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
            />
          </label>
        </div>
      </DialogContent>
    </Dialog>
  );
}
