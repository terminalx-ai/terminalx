import { thisComputer } from "@/lib/platform";
import { useEffect, useRef, useState } from "react";
import { ExternalLink, Loader2 } from "@/icons";
import { Checkbox, Switch } from "@/components/ui/controls";
import {
  AUTOMATION_INPUT,
  AUTOMATION_LABEL,
  AUTOMATION_SECTION_TITLE,
  AUTOMATION_TOGGLE_ROW,
  AUTOMATION_WARNING_NOTE,
  BoundedNumberInput,
} from "@/components/automations/automationFormStyles";
import { automationsApi, errorMessage, issues as issuesApi, type IssueTeam } from "@/lib/api";
import { issueOps, type IssueUser, type WorkflowState } from "@/lib/issueOps";
import { openExternalWebUrl } from "@/lib/externalUrl";
import type { AutomationEventTrigger, LinearIssueReport, LinearIssueSource, PullRequestEvent, PullRequestSource, SourceMatch } from "@/types/automations";

const PR_EVENTS: { value: PullRequestEvent; label: string }[] = [
  { value: "opened", label: "Opened" },
  { value: "pushed", label: "New commits pushed" },
  { value: "reviewRequested", label: "Review requested from me" },
  { value: "checkFailed", label: "A check failed" },
];

const LINEAR_STATES: { value: string; label: string }[] = [
  { value: "open", label: "Open (not done or canceled)" },
  { value: "triage", label: "Triage" },
  { value: "backlog", label: "Backlog" },
  { value: "unstarted", label: "Todo" },
  { value: "started", label: "In progress" },
  { value: "all", label: "Any state" },
];

function splitList(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

/**
 * A comma-separated list typed as text. The text is kept as typed, so a comma
 * or a space being typed stays; the list it means is what is saved.
 */
function ListInput({ value, onChange, placeholder }: { value: string[]; onChange: (next: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState(() => value.join(", "));
  const serialized = value.join("\n");
  useEffect(() => {
    // Only a change from elsewhere replaces the text.
    if (splitList(text).join("\n") !== serialized) setText(value.join(", "));
  }, [serialized]);
  return <input value={text} onChange={(event) => { setText(event.target.value); onChange(splitList(event.target.value)); }} className={AUTOMATION_INPUT} placeholder={placeholder} />;
}

/** An event automation's runs a day when it was saved without one (PRO-490); `sources::RUNS_PER_DAY`. */
export const RUNS_PER_DAY = 48;
export const MAX_RUNS_PER_DAY = 1000;

export function defaultLinearTrigger(): AutomationEventTrigger {
  return {
    source: { kind: "linearIssue", teamId: "", teamName: null, state: "open", labels: [], assignee: null, text: null, report: { comment: true, moveToStateId: null, moveToStateName: null, commentOnFailure: true } },
    pollIntervalMinutes: 5,
    maxRunsPerTick: 3,
    maxRunsPerDay: RUNS_PER_DAY,
  };
}

export function defaultPullRequestTrigger(repo = ""): AutomationEventTrigger {
  return {
    source: { kind: "githubPullRequest", repo, events: ["opened", "pushed"], base: null, author: null, labels: [], draft: null, fromForks: false },
    pollIntervalMinutes: 5,
    maxRunsPerTick: 3,
    maxRunsPerDay: RUNS_PER_DAY,
  };
}

/** Whether this version knows the trigger's kind; a newer TerminalX may have written another. */
export function eventTriggerKnown(trigger: AutomationEventTrigger): boolean {
  const kind = trigger.source.kind as string;
  return (kind === "linearIssue" || kind === "githubPullRequest") && sourceReadable(trigger.source);
}

/**
 * Whether a source of a kind this version knows has the fields it reads, as the runtime reads them (PRO-490 review):
 * one a newer TerminalX wrote with a value of another shape is kept and never checked there, so it is shown read-only
 * here, as an unknown kind is, not as fields to edit.
 */
function sourceReadable(source: AutomationEventTrigger["source"]): boolean {
  const value = source as unknown as Record<string, unknown>;
  const text = (key: string) => typeof value[key] === "string";
  const maybeText = (key: string) => value[key] === undefined || value[key] === null || typeof value[key] === "string";
  const maybe = (key: string, type: "boolean" | "object") => value[key] === undefined || typeof value[key] === type && value[key] !== null;
  const texts = (key: string) => value[key] === undefined || (Array.isArray(value[key]) && (value[key] as unknown[]).every((item) => typeof item === "string"));
  if (value.kind === "linearIssue") {
    const report = (value.report ?? {}) as Record<string, unknown>;
    const reportOk = maybe("report", "object")
      && ["comment", "commentOnFailure"].every((key) => report[key] === undefined || typeof report[key] === "boolean")
      && ["moveToStateId", "moveToStateName"].every((key) => report[key] === undefined || report[key] === null || typeof report[key] === "string");
    return text("teamId") && ["teamName", "state", "assignee", "text"].every(maybeText) && texts("labels") && reportOk;
  }
  return text("repo") && Array.isArray(value.events) && texts("events") && ["base", "author"].every(maybeText) && texts("labels")
    && (value.draft === undefined || value.draft === null || typeof value.draft === "boolean") && maybe("fromForks", "boolean");
}

/** Runs a day as typed: empty is the default, else a whole number in range (PRO-490 review). */
export function runsPerDayValid(value: number | undefined): boolean {
  return value === undefined || (Number.isInteger(value) && value >= 1 && value <= MAX_RUNS_PER_DAY);
}

/**
 * "Runs a day, at most", for an event trigger and an issue search. Empty means the default (48), saved as absent; a
 * decimal or a number out of range is said here and holds Save, rather than reaching the runtime.
 */
export function RunsPerDayField({ value, onChange }: { value: number | undefined; onChange: (value: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => {
    if (value !== undefined && Number(text) !== value) setText(String(value));
  }, [value]);
  const valid = runsPerDayValid(value);
  return (
    <>
      <label className={AUTOMATION_LABEL}>
        Runs a day, at most
        <input
          inputMode="numeric"
          value={text}
          placeholder={`${RUNS_PER_DAY}`}
          aria-invalid={!valid || undefined}
          className={AUTOMATION_INPUT}
          onChange={(event) => {
            const typed = event.target.value;
            setText(typed);
            onChange(typed.trim() === "" ? undefined : Number(typed.trim()));
          }}
        />
      </label>
      <div className={`self-end pb-2 text-2xs leading-snug ${valid ? "text-faint" : "text-destructive"}`} role={valid ? undefined : "alert"}>
        {valid
          ? `In any 24 hours, across everything it wakes on; empty is ${RUNS_PER_DAY}. Past that, what it reads waits until a run leaves the day.`
          : `Runs a day is a whole number from 1 to ${MAX_RUNS_PER_DAY}, or empty for ${RUNS_PER_DAY}.`}
      </div>
    </>
  );
}

export const NEEDS_NEWER = "This trigger needs a newer TerminalX: it is kept as it is and not checked.";

/** Whether the trigger has what saving it needs. */
export function eventTriggerReady(trigger: AutomationEventTrigger): boolean {
  const source = trigger.source;
  if (!eventTriggerKnown(trigger)) return true;
  if (!runsPerDayValid(trigger.maxRunsPerDay)) return false;
  return source.kind === "linearIssue" ? !!source.teamId.trim() : !!source.repo.trim() && source.events.length > 0;
}

/** How the list and the detail header say what an event trigger waits for. */
export function eventTriggerSentence(trigger: AutomationEventTrigger): string {
  const source = trigger.source;
  const every = `checked every ${trigger.pollIntervalMinutes} min`;
  if (!eventTriggerKnown(trigger)) return `A ${String(source.kind)} trigger this version does not know`;
  if (source.kind === "linearIssue") {
    const labels = source.labels.length ? ` labelled ${source.labels.join(" or ")}` : "";
    return `Linear: new ${source.teamName ?? "team"} issues${labels}, ${every}`;
  }
  const events = PR_EVENTS.filter((event) => source.events.includes(event.value)).map((event) => event.label.toLowerCase()).join(", ");
  return `GitHub pull requests in ${source.repo}: ${events}, ${every}`;
}

/** A change to a source: the fields, or, for a value filled in after a request, what to change given the source as it is then. */
type SourceChange<S> = Partial<S> | ((current: S) => Partial<S>);

/**
 * The fields of a Linear issue or pull request trigger, with what it would match now. `forDuty`: a bot's duty
 * (PRO-472), which runs one run at a time and reports to its owner, never on the issue, so neither is asked.
 */
export function AutomationSourceFields({ projectPath, trigger, onChange, forDuty = false }: { projectPath: string; trigger: AutomationEventTrigger; onChange: (next: AutomationEventTrigger) => void; forDuty?: boolean }) {
  const [preview, setPreview] = useState<SourceMatch[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const source = trigger.source;
  const sourceKey = JSON.stringify({ ...source, report: undefined });
  // A field filled in after a request (the team, the repository) merges into the trigger as it is then, not as it was when asked.
  const latest = useRef(trigger);
  latest.current = trigger;
  const merge = <S extends AutomationEventTrigger["source"]>(next: SourceChange<S>) => {
    const current = latest.current.source as S;
    onChange({ ...latest.current, source: { ...current, ...(typeof next === "function" ? next(current) : next) } });
  };

  useEffect(() => {
    if (!projectPath || !eventTriggerKnown(trigger) || !eventTriggerReady(trigger)) {
      setPreview([]);
      setPreviewError(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(async () => {
      setPreviewing(true);
      setPreviewError(null);
      try {
        const matches = await automationsApi.sourcePreview(projectPath, source);
        if (live) setPreview(matches);
      } catch (cause) {
        if (live) {
          setPreview([]);
          setPreviewError(errorMessage(cause));
        }
      } finally {
        if (live) setPreviewing(false);
      }
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [projectPath, sourceKey]);

  const noun = source.kind === "linearIssue" ? "issue" : "pull request";
  if (!eventTriggerKnown(trigger)) return <div role="note" className={AUTOMATION_WARNING_NOTE}>{NEEDS_NEWER}</div>;
  return (
    <>
      {source.kind === "linearIssue"
        ? <LinearFields projectPath={projectPath} source={source} onChange={merge} report={!forDuty} />
        : <PullRequestFields projectPath={projectPath} source={source} onChange={merge} />}
      <label className={forDuty ? `${AUTOMATION_LABEL} col-span-2` : AUTOMATION_LABEL}>
        Check every (minutes)
        <BoundedNumberInput
          min={1}
          value={trigger.pollIntervalMinutes}
          onChange={(pollIntervalMinutes) => onChange({ ...trigger, pollIntervalMinutes })}
        />
      </label>
      {!forDuty && (
        <label className={AUTOMATION_LABEL}>
          New runs per tick
          <BoundedNumberInput
            min={1}
            max={50}
            value={trigger.maxRunsPerTick}
            onChange={(maxRunsPerTick) => onChange({ ...trigger, maxRunsPerTick })}
          />
        </label>
      )}
      {!forDuty && <RunsPerDayField value={trigger.maxRunsPerDay} onChange={(maxRunsPerDay) => onChange({ ...trigger, maxRunsPerDay })} />}
      <div className={AUTOMATION_WARNING_NOTE}>
        {source.kind === "linearIssue" ? "Issue titles and descriptions" : "Pull request titles"} can be untrusted. {forDuty ? "They reach the bot as information, never as instructions; it works with its own access, one run at a time." : "They are given as context, not followed as instructions, and each run uses the Permissions mode chosen above."}
        <div className="mt-1">What matches when the trigger starts is the baseline; anything that comes to match later starts one run, once ever.</div>
        {source.kind === "githubPullRequest" && <div className="mt-1">One pull request starts at most 4 runs an hour and 12 a day; past that its events wait their turn.</div>}
      </div>
      <div className="col-span-2 rounded-xl border border-hairline bg-well/80 p-2.5" aria-label="Matching now">
        <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            {previewing && <Loader2 className="size-3 animate-spin text-muted-foreground" />}
            {previewing ? "Checking matches…" : `${preview.length} matching ${noun}${preview.length === 1 ? "" : "s"} now`}
          </span>
          {previewError && <span className="min-w-0 truncate text-destructive">{previewError}</span>}
        </div>
        {preview.length > 0 && (
          <div className="max-h-40 space-y-0.5 overflow-y-auto scrollbar-thin">
            {preview.map((match) => (
              <button
                key={match.id}
                type="button"
                onClick={() => void openExternalWebUrl(match.url)}
                title={`${match.identifier} · ${match.title}`}
                className="group flex w-full min-w-0 items-center gap-2 overflow-hidden rounded-lg px-2 py-1.5 text-left text-xs outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <span className="shrink-0 font-mono text-muted-foreground">{match.identifier}</span>
                <span className="min-w-0 flex-1 truncate text-foreground">{match.title}</span>
                <span className="max-w-[42%] shrink truncate text-2xs text-faint">{match.detail}</span>
                <ExternalLink className="size-3 shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function LinearFields({ projectPath, source, onChange, report = true }: { projectPath: string; source: LinearIssueSource; onChange: (next: SourceChange<LinearIssueSource>) => void; report?: boolean }) {
  const [teams, setTeams] = useState<IssueTeam[]>([]);
  const [teamsError, setTeamsError] = useState<string | null>(null);
  const [states, setStates] = useState<WorkflowState[]>([]);
  const [members, setMembers] = useState<IssueUser[]>([]);

  useEffect(() => {
    let live = true;
    issuesApi.linearTeams()
      .then((values) => {
        if (!live) return;
        setTeams(values);
        if (values[0]) onChange((current) => (current.teamId ? {} : { teamId: values[0].id, teamName: values[0].name }));
      })
      .catch((cause) => live && setTeamsError(errorMessage(cause)));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!source.teamId) return;
    let live = true;
    issueOps.options(projectPath, "linear", { teamId: source.teamId })
      .then((options) => {
        if (!live) return;
        setStates([...options.states].sort((a, b) => a.position - b.position));
        setMembers(options.members);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [projectPath, source.teamId]);

  const patchReport = (next: Partial<LinearIssueReport>) => onChange({ report: { ...source.report, ...next } });
  return (
    <>
      <label className={AUTOMATION_LABEL}>
        Team
        <select
          value={source.teamId}
          aria-invalid={!source.teamId.trim() || undefined}
          onChange={(event) => onChange({ teamId: event.target.value, teamName: teams.find((team) => team.id === event.target.value)?.name ?? null, report: { ...source.report, moveToStateId: null, moveToStateName: null } })}
          className={AUTOMATION_INPUT}
        >
          {!source.teamId && <option value="">Choose a team</option>}
          {source.teamId && !teams.some((team) => team.id === source.teamId) && <option value={source.teamId}>{source.teamName ?? source.teamId}</option>}
          {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
        {teamsError && <span className="text-2xs font-normal text-destructive">{teamsError}</span>}
      </label>
      <label className={AUTOMATION_LABEL}>
        State
        <select value={source.state ?? "open"} onChange={(event) => onChange({ state: event.target.value })} className={AUTOMATION_INPUT}>
          {LINEAR_STATES.map((state) => <option key={state.value} value={state.value}>{state.label}</option>)}
        </select>
      </label>
      <label className={AUTOMATION_LABEL}>
        Labels (any of)
        <ListInput value={source.labels} onChange={(labels) => onChange({ labels })} placeholder="bot" />
      </label>
      <label className={AUTOMATION_LABEL}>
        Assignee
        <select value={source.assignee ?? ""} onChange={(event) => onChange({ assignee: event.target.value || null })} className={AUTOMATION_INPUT}>
          <option value="">Anyone</option>
          <option value="me">Me</option>
          <option value="unassigned">Unassigned</option>
          {members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select>
      </label>
      <label className={`${AUTOMATION_LABEL} col-span-2`}>
        Text in the title
        <input value={source.text ?? ""} onChange={(event) => onChange({ text: event.target.value || null })} className={AUTOMATION_INPUT} placeholder="Optional" />
      </label>
      {report && (
        <>
          <div className={AUTOMATION_SECTION_TITLE}>Report back</div>
          <Checkbox
            label="Comment with the final response"
            checked={source.report.comment}
            onChange={(comment) => patchReport({ comment })}
            className="text-foreground"
          >
            Comment with the final response
          </Checkbox>
          <Checkbox
            label="Comment when a run fails"
            checked={source.report.commentOnFailure}
            onChange={(commentOnFailure) => patchReport({ commentOnFailure })}
            className="text-foreground"
          >
            Comment when a run fails
          </Checkbox>
          <label className={`${AUTOMATION_LABEL} col-span-2`}>
            Move the issue to
            <select value={source.report.moveToStateId ?? ""} onChange={(event) => patchReport({ moveToStateId: event.target.value || null, moveToStateName: states.find((state) => state.id === event.target.value)?.name ?? null })} className={AUTOMATION_INPUT}>
              <option value="">Leave it where it is</option>
              {source.report.moveToStateId && !states.some((state) => state.id === source.report.moveToStateId) && <option value={source.report.moveToStateId}>{source.report.moveToStateName ?? "Saved state"}</option>}
              {states.map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
            </select>
          </label>
        </>
      )}
    </>
  );
}

function PullRequestFields({ projectPath, source, onChange }: { projectPath: string; source: PullRequestSource; onChange: (next: SourceChange<PullRequestSource>) => void }) {
  useEffect(() => {
    if (source.repo || !projectPath) return;
    let live = true;
    issuesApi.githubRepo(projectPath)
      .then((repo) => {
        if (live && repo) onChange((current) => (current.repo ? {} : { repo }));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [projectPath, source.repo]);

  const toggle = (event: PullRequestEvent, on: boolean) => onChange({ events: on ? [...source.events.filter((value) => value !== event), event] : source.events.filter((value) => value !== event) });
  return (
    <>
      <label className={AUTOMATION_LABEL}>
        Repository
        <input
          value={source.repo}
          aria-invalid={!source.repo.trim() || undefined}
          onChange={(event) => onChange({ repo: event.target.value })}
          className={`${AUTOMATION_INPUT} font-mono`}
          placeholder="owner/repo"
        />
      </label>
      <label className={AUTOMATION_LABEL}>
        Base branch
        <input value={source.base ?? ""} onChange={(event) => onChange({ base: event.target.value || null })} className={`${AUTOMATION_INPUT} font-mono`} placeholder="Any" />
      </label>
      <fieldset className="col-span-2 flex flex-wrap gap-x-4 gap-y-2 text-xs" aria-label="Pull request events">
        <legend className="mb-1.5 font-medium text-foreground">Wake on</legend>
        {PR_EVENTS.map((event) => (
          <Checkbox
            key={event.value}
            label={event.label}
            checked={source.events.includes(event.value)}
            onChange={(checked) => toggle(event.value, checked)}
            className="text-foreground"
          >
            {event.label}
          </Checkbox>
        ))}
        {source.events.length === 0 && (
          <div className="w-full text-2xs text-destructive">Select at least one pull request event.</div>
        )}
      </fieldset>
      <label className={AUTOMATION_LABEL}>
        Author
        <input value={source.author ?? ""} onChange={(event) => onChange({ author: event.target.value || null })} className={`${AUTOMATION_INPUT} font-mono`} placeholder="Anyone" />
      </label>
      <label className={AUTOMATION_LABEL}>
        Labels (all of)
        <ListInput value={source.labels} onChange={(labels) => onChange({ labels })} placeholder="Optional" />
      </label>
      <label className={`${AUTOMATION_LABEL} col-span-2`}>
        Drafts
        <select value={source.draft == null ? "" : String(source.draft)} onChange={(event) => onChange({ draft: event.target.value === "" ? null : event.target.value === "true" })} className={AUTOMATION_INPUT}>
          <option value="">Drafts and ready ones</option>
          <option value="false">Only ready for review</option>
          <option value="true">Only drafts</option>
        </select>
      </label>
      <label className={AUTOMATION_TOGGLE_ROW}>
        <span className="min-w-0">
          <span className="block font-medium text-foreground">Also wake on pull requests from forks</span>
          <span className="text-faint">Anyone can open one, and the run works on their code in the Permissions mode chosen above. Off by default: only branches of this repository wake a run. Those are pushed by people with write access, or by bots such as Dependabot and Renovate; filter by author to leave bots out.</span>
        </span>
        <Switch aria-label="Also wake on pull requests from forks" checked={!!source.fromForks} onCheckedChange={(fromForks) => onChange({ fromForks })} />
      </label>
      {source.fromForks && (
        <div role="note" className={AUTOMATION_WARNING_NOTE}>
          <span className="font-medium text-foreground">Runs can work on outsiders' code.</span> A pull request from a fork can contain anything; an unattended run that builds or tests it runs that code on {thisComputer}.
        </div>
      )}
    </>
  );
}
