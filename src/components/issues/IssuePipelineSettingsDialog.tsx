import { useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Segmented, SettingRow, Switch } from "@/components/ui/controls";
import { OnyxSelect, type OnyxSelectGroup } from "@/components/ui/select";
import { errorMessage } from "@/lib/api";
import { cloudPipelineSettings, pipelineSettings, switchChoiceOf, switchDefaultOf, type SwitchDefault } from "@/lib/issuePipeline";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { EFFORT_LABEL, useModels } from "@/lib/models";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { updateProject } from "@/lib/sessions";
import type { IssuePipelineSettings } from "@/types/issuePipeline";
import type { Project } from "@/types/session";
import type { CloudProject } from "@/types/target";

const ROUNDS = ["1", "2", "3", "4", "5"] as const;

const SWITCH_DEFAULTS: { value: SwitchDefault; label: string; title: string }[] = [
  { value: "issues", label: "From issues", title: "On for a session started from a GitHub or Linear issue, off for any other" },
  { value: "all", label: "All sessions", title: "On for every new session on a worktree branch" },
  { value: "off", label: "Off", title: "Off for every new session, including those started from an issue" },
];

/**
 * Which new sessions a launch switch starts on in. Left alone it is "From
 * issues" and nothing is stored; "All sessions" and "Off" are the project's
 * own choice, which every launch then starts at (#700).
 */
function SwitchDefaultControl({ choice, onChange, disabled, "aria-label": ariaLabel }: { choice: boolean | undefined; onChange: (choice: boolean | undefined) => void; disabled: boolean; "aria-label": string }) {
  return <Segmented<SwitchDefault> aria-label={ariaLabel} disabled={disabled} value={switchDefaultOf(choice)} onChange={(value) => onChange(switchChoiceOf(value))} options={SWITCH_DEFAULTS} />;
}

const REVIEWER_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const LOCAL_CMD_INPUT = "h-8 min-w-0 rounded-lg border border-hairline bg-well px-2.5 text-xs text-foreground outline-none transition-colors hover:border-hairline-strong focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20 disabled:opacity-60";

/**
 * The model and effort a project's reviewer runs on. Left alone the
 * reviewer copies the author's, as it always did; a review reads a diff, so
 * a project may put it on a smaller model than the one that wrote the change.
 */
function ReviewerChoice({ settings, disabled, save }: { settings: IssuePipelineSettings; disabled: boolean; save: (patch: Partial<IssuePipelineSettings>) => void }) {
  const claude = useModels("claude");
  const codex = useModels("codex");
  const chosen = [...claude, ...codex].find((model) => model.id === settings.reviewerModel);
  // The efforts the chosen model has; any of them while the author's model decides.
  const efforts = settings.reviewerModel ? chosen?.efforts ?? REVIEWER_EFFORTS : REVIEWER_EFFORTS;
  const modelGroups: OnyxSelectGroup[] = [
    {
      options: [
        { value: "", label: "The author's model" },
        ...(settings.reviewerModel && !chosen ? [{ value: settings.reviewerModel, label: settings.reviewerModel }] : []),
      ],
    },
    ...(claude.length > 0 ? [{ label: "Claude Code", options: claude.map((model) => ({ value: model.id, label: model.label })) }] : []),
    ...(codex.length > 0 ? [{ label: "Codex", options: codex.map((model) => ({ value: model.id, label: model.label })) }] : []),
  ];
  const effortOptions = [
    { value: "", label: settings.reviewerModel ? "Default effort" : "The author's effort" },
    ...(settings.reviewerEffort && !efforts.includes(settings.reviewerEffort)
      ? [{ value: settings.reviewerEffort, label: EFFORT_LABEL[settings.reviewerEffort] ?? settings.reviewerEffort }]
      : []),
    ...efforts.map((effort) => ({ value: effort, label: EFFORT_LABEL[effort] ?? effort })),
  ];
  return (
    <span className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
      <OnyxSelect
        aria-label="Reviewer model"
        variant="pill"
        align="end"
        className="h-7 rounded-lg px-2.5 text-xs"
        disabled={disabled}
        value={settings.reviewerModel ?? ""}
        groups={modelGroups}
        onValueChange={(value) => {
          const next = [...claude, ...codex].find((model) => model.id === value);
          // An effort the new model does not have goes back to that model's default.
          save({
            reviewerModel: value || null,
            reviewerEffort: settings.reviewerEffort && (!next || next.efforts.includes(settings.reviewerEffort)) ? settings.reviewerEffort : null,
          });
        }}
        data-testid="reviewer-model-select"
      />
      <OnyxSelect
        aria-label="Reviewer effort"
        variant="pill"
        align="end"
        className="h-7 rounded-lg px-2.5 text-xs"
        disabled={disabled}
        value={settings.reviewerEffort ?? ""}
        options={effortOptions}
        onValueChange={(value) => save({ reviewerEffort: value || null })}
        data-testid="reviewer-effort-select"
      />
    </span>
  );
}

/** One pattern or name per line; commas work too, since a check name has none. */
function lines(text: string, alsoCommas: boolean): string[] {
  return text
    .split(alsoCommas ? /[\n,]/ : /\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * How one project carries a session started from an issue on to a pull
 * request, a review and a merge. Each change is saved as it is made, like
 * the rest of the project menu.
 */
export function IssuePipelineSettingsDialog({ project, open, onOpenChange }: { project: Project; open: boolean; onOpenChange: (open: boolean) => void }) {
  const reviewerChoice = useExperimentalSettings()?.orchestratorRuns ?? false;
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

  const save = async (patch: Partial<IssuePipelineSettings>): Promise<boolean> => {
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
      await updateProject(project.path, { issuePipeline: next });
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
      <DialogContent width="max-w-[36rem]" className="rounded-[24px] border border-hairline-strong bg-popover shadow-elevated">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">Issue pipeline · {project.name}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            What happens after a session started from an issue reports its work done: a pull request, a review by a second session, and a merge.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col divide-y divide-hairline">
          <SettingRow
            label="Open a pull request and review it"
            description="Off leaves a session started from an issue as it was: the agent writes code and nothing follows."
            control={<Switch aria-label="Open a pull request and review it" checked={settings.enabled} onCheckedChange={(enabled) => void save({ enabled })} />}
          />
          <SettingRow disabled={off} label="Resolve conflicts automatically by default" description="Wait for idle conversations, merge the base, run checks and review the new head. Which new sessions start with it on."
            control={<SwitchDefaultControl aria-label="Resolve conflicts automatically by default" disabled={off} choice={settings.resolveConflicts} onChange={(resolveConflicts) => void save({ resolveConflicts })} />} />
          <SettingRow disabled={off} label="Conflict resolution limit" description="Stop for a person after this many attempts per pull request."
            control={<Segmented aria-label="Conflict resolution limit" disabled={off} value={String(settings.maxResolutions ?? 3)} options={ROUNDS.map((value) => ({ value, label: value }))} onChange={(value) => void save({ maxResolutions: Number(value) })} />} />
          <SettingRow
            disabled={off}
            label="Merge automatically by default"
            description="Which new sessions start with “Merge when green” on. Each keeps its own switch."
            control={<SwitchDefaultControl aria-label="Merge automatically by default" disabled={off || settings.requirePerson} choice={settings.requirePerson ? false : settings.autoMerge} onChange={(autoMerge) => void save({ autoMerge })} />}
          />
          <SettingRow disabled={off} label="Local check command" description="TerminalX runs this command on the final reviewed head, with a 30-minute timeout. Leave empty to use hosted checks."
            control={<input aria-label="Local check command" disabled={off} className={LOCAL_CMD_INPUT} value={localCommand} onChange={(event) => setLocalCommand(event.target.value)} onBlur={() => void saveLists()} />} />
          <SettingRow disabled={off || !hasLocalCommand} label="Use local checks instead of optional hosted checks" description="Required GitHub checks and repository rules still apply. Requires a local check command."
            control={<Switch aria-label="Use local checks instead of optional hosted checks" disabled={off || !hasLocalCommand} checked={settings.localChecksOnly ?? false} onCheckedChange={(localChecksOnly) => void save({ localChecksOnly, ...(localCommand.trim() !== (settings.localCheckCommand ?? "") ? { localCheckCommand: localCommand.trim() || null } : {}) })} />} />
          <SettingRow
            disabled={off}
            label="A person does the merge"
            description="For a repository that deploys from its default branch. Every issue stops at Ready to merge, whatever its switch says."
            control={<Switch aria-label="A person does the merge" disabled={off} checked={settings.requirePerson} onCheckedChange={(requirePerson) => save({ requirePerson })} />}
          />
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
          {/* Part of the orchestrator work: shown with its switch in Settings → Experimental. */}
          {reviewerChoice && (
            <SettingRow
              disabled={off}
              label="Reviewer runs on"
              description="The model and effort of the Reviewer tab. Left alone it copies the author's. A model of another agent than the author's is not used: the author's stands."
              control={<ReviewerChoice settings={settings} disabled={off} save={save} />}
            />
          )}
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

          <div className="py-2">
            <div className="text-xs font-medium">Always left for a person</div>
            <p className="text-xs leading-relaxed text-muted-foreground">A pull request that touches any of these is reviewed and checked like the rest, and then waits at Ready to merge.</p>
            <div className="mt-1 flex flex-col">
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
                  control={<Switch aria-label={label} size="sm" disabled={off} checked={settings.protected[key]} onCheckedChange={(value) => save({ protected: { ...settings.protected, [key]: value } })} />}
                />
              ))}
            </div>
            <label className="mt-1 flex flex-col gap-1 text-xs">
              <span className="text-muted-foreground">Paths of your own, one per line, written as in a .gitignore</span>
              <textarea
                aria-label="Protected paths"
                rows={3}
                disabled={off}
                value={paths}
                spellCheck={false}
                placeholder={"saas/src/billing/\n*.plist"}
                onChange={(event) => setPaths(event.target.value)}
                onBlur={saveLists}
                className="resize-y rounded-md bg-well px-2 py-1.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
              />
            </label>
          </div>

          <label className="flex flex-col gap-1 py-2 text-xs">
            <span className="text-xs font-medium">Checks that never hold a merge</span>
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
              className="resize-y rounded-md bg-well px-2 py-1.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
            />
          </label>
          <p className="text-xs text-muted-foreground">
            GitHub and Linear issue updates run without additional approval. Only deleting an issue requires explicit human approval.
          </p>
        </div>

        {error && <div className="mt-2 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>}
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
          <DialogTitle className="text-sm font-semibold">Issue pipeline · {project.fullName}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            A session started from an issue in this project's cloud workspaces is carried on to a pull request and a review by a second session there, and stops at Ready to merge. You merge it from the issue page, with your own GitHub sign-in. These settings are kept on this computer and go to the workspace with each issue session started from here.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col divide-y divide-hairline">
          <SettingRow
            label="Open a pull request and review it"
            description="Off leaves a session started from an issue as it was: the agent writes code and nothing follows."
            control={<Switch aria-label="Open a pull request and review it" checked={settings.enabled} onCheckedChange={(enabled) => save({ enabled })} />}
          />
          <SettingRow disabled={off} label="Resolve conflicts automatically by default" description="A resolver waits for idle conversations and reviews each changed head. Cloud merges still require a person. Which new sessions start with it on."
            control={<SwitchDefaultControl aria-label="Resolve conflicts automatically by default" disabled={off} choice={settings.resolveConflicts} onChange={(resolveConflicts) => save({ resolveConflicts })} />} />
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
          <label className="flex flex-col gap-1 py-2 text-xs">
            <span className="text-xs font-medium">Checks that never hold a merge</span>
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
              className="resize-y rounded-md bg-well px-2 py-1.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
            />
          </label>
        </div>
      </DialogContent>
    </Dialog>
  );
}
