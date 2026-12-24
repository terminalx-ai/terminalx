import { thisComputer } from "@/lib/platform";
import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Checkbox, Switch } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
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
import type {
  AutomationEventTrigger,
  GithubIssueSource,
  IssueEvent,
  JiraIssueSource,
  LinearIssueReport,
  LinearIssueSource,
  PullRequestEvent,
  PullRequestSource,
  SourceMatch,
} from "@/types/automations";

const ISSUE_EVENTS: { value: IssueEvent; label: string }[] = [
  { value: "created", label: "Created" },
  { value: "updated", label: "Updated" },
  { value: "deleted", label: "Deleted" },
];

const PR_EVENTS: { value: PullRequestEvent; label: string }[] = [
  { value: "opened", label: "Opened" },
  { value: "pushed", label: "New commits pushed" },
  { value: "updated", label: "Updated" },
  { value: "closed", label: "Closed" },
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
  return (kind === "linearIssue" || kind === "githubPullRequest" || kind === "githubIssue" || kind === "jiraIssue") && sourceReadable(trigger.source);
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
    return text("teamId") && ["teamName", "state", "assignee", "text"].every(maybeText) && texts("labels") && texts("events") && reportOk;
  }
  if (value.kind === "githubIssue") {
    return text("repo") && ["state", "assignee", "query"].every(maybeText) && texts("labels") && texts("events");
  }
  if (value.kind === "jiraIssue") {
    return text("projectKey") && ["state", "assignee", "text", "jql"].every(maybeText) && texts("labels") && texts("events");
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

/** Validates `owner/name` GitHub repository slug matching Rust `definition_from_input`. */
export function isValidGithubRepo(repo: string): boolean {
  const trimmed = repo.trim();
  const parts = trimmed.split("/");
  return parts.length === 2 && parts.every((part) => part.length > 0 && !/\s/.test(part));
}

/** Whether the trigger has what saving it needs. */
export function eventTriggerReady(trigger: AutomationEventTrigger): boolean {
  const source = trigger.source;
  if (!eventTriggerKnown(trigger)) return true;
  if (!runsPerDayValid(trigger.maxRunsPerDay)) return false;
  if (source.kind === "linearIssue") return !!source.teamId.trim();
  if (source.kind === "githubIssue") return isValidGithubRepo(source.repo);
  if (source.kind === "jiraIssue") return /^[A-Z][A-Z0-9_]+$/.test(source.projectKey.trim().toUpperCase());
  return isValidGithubRepo(source.repo) && source.events.length > 0;
}

/** What starts by itself and what waits under Pending approvals, as the runtime decides it (`assess_wake` in automations/taint.rs). */
const APPROVAL_RULE: Record<AutomationEventTrigger["source"]["kind"], string> = {
  githubIssue: "Each issue waits for your approval on this page before it starts.",
  linearIssue: "Each issue waits for your approval on this page before it starts.",
  jiraIssue: "Each issue waits for your approval on this page before it starts.",
  githubPullRequest: "Each pull request waits for your approval on this page before it starts.",
};

/** How the list and the detail header say what an event trigger waits for. */
export function eventTriggerSentence(trigger: AutomationEventTrigger): string {
  const source = trigger.source;
  const every = `checked every ${trigger.pollIntervalMinutes} min`;
  if (!eventTriggerKnown(trigger)) return `A ${String(source.kind)} trigger this version does not know`;
  if (source.kind === "linearIssue") {
    const labels = source.labels.length ? ` labelled ${source.labels.join(" or ")}` : "";
    if (source.events?.length) {
      return `Linear: ${source.teamName ?? "team"} issues (${source.events.join(", ")})${labels}, ${every}`;
    }
    return `Linear: new ${source.teamName ?? "team"} issues${labels}, ${every}`;
  }
  if (source.kind === "githubIssue") {
    const evs = source.events?.length ? source.events.join(", ") : "created";
    return `GitHub issues in ${source.repo}: ${evs}, ${every}`;
  }
  if (source.kind === "jiraIssue") {
    const evs = source.events?.length ? source.events.join(", ") : "created";
    return `Jira ${source.projectKey} issues: ${evs}, ${every}`;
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
export function AutomationSourceFields({ projectPath, trigger, onChange, forDuty = false, elsewhere }: {
  projectPath: string;
  trigger: AutomationEventTrigger;
  onChange: (next: AutomationEventTrigger) => void;
  forDuty?: boolean;
  /** The machine it runs on, when that is another computer: `projectPath` is then a key, and nothing is looked up from here. */
  elsewhere?: string;
}) {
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
    if (elsewhere || !projectPath || !eventTriggerKnown(trigger) || !eventTriggerReady(trigger)) {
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
  }, [projectPath, sourceKey, elsewhere]);

  const noun = source.kind === "githubPullRequest" ? "pull request" : "issue";
  if (!eventTriggerKnown(trigger)) return <div role="note" className={AUTOMATION_WARNING_NOTE}>{NEEDS_NEWER}</div>;
  return (
    <>
      {source.kind === "linearIssue"
        ? <LinearFields projectPath={projectPath} source={source} onChange={merge} report={!forDuty} />
        : source.kind === "githubIssue"
          ? <GithubIssueFields source={source} onChange={merge} />
          : source.kind === "jiraIssue"
            ? <JiraIssueFields source={source} onChange={merge} />
            : <PullRequestFields projectPath={elsewhere ? "" : projectPath} source={source} onChange={merge} />}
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
        {source.kind === "githubPullRequest" ? "Pull request titles" : "Issue titles and descriptions"} can be untrusted. {forDuty ? "They reach the bot as information, never as instructions; it works with its own access, one run at a time." : "They are given as context, not followed as instructions, and each run uses the Permissions mode chosen above."}
        {!forDuty && <div className="mt-1 font-medium text-foreground">{APPROVAL_RULE[source.kind]}</div>}
        <div className="mt-1">What matches when the trigger starts is the baseline; anything that comes to match later starts one run, once ever.</div>
        {source.kind === "githubPullRequest" && <div className="mt-1">One pull request starts at most 4 runs an hour and 12 a day; past that its events wait their turn.</div>}
      </div>
      <div className="col-span-2 rounded-xl border border-hairline bg-well/80 p-2.5" aria-label="Matching now">
        <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-2xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 font-medium">
            {previewing && <ProcessingMark decorative className="size-3 text-muted-foreground" />}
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
      <div className={AUTOMATION_LABEL}>
        <span>Team</span>
        <OnyxSelect
          aria-label="Team"
          value={source.teamId}
          aria-invalid={!source.teamId.trim() || undefined}
          onValueChange={(teamId) => onChange({ teamId, teamName: teams.find((team) => team.id === teamId)?.name ?? null, report: { ...source.report, moveToStateId: null, moveToStateName: null } })}
          options={[
            ...(!source.teamId ? [{ value: "", label: "Choose a team" }] : []),
            ...(source.teamId && !teams.some((team) => team.id === source.teamId) ? [{ value: source.teamId, label: source.teamName ?? source.teamId }] : []),
            ...teams.map((team) => ({ value: team.id, label: team.name })),
          ]}
        />
        {teamsError && <span className="text-2xs font-normal text-destructive">{teamsError}</span>}
      </div>
      <div className={AUTOMATION_LABEL}>
        <span>State</span>
        <OnyxSelect
          aria-label="State"
          value={source.state ?? "open"}
          onValueChange={(state) => onChange({ state })}
          options={LINEAR_STATES.map((state) => ({ value: state.value, label: state.label }))}
        />
      </div>
      <label className={AUTOMATION_LABEL}>
        Labels (any of)
        <ListInput value={source.labels} onChange={(labels) => onChange({ labels })} placeholder="bot" />
      </label>
      <div className={AUTOMATION_LABEL}>
        <span>Assignee</span>
        <OnyxSelect
          aria-label="Assignee"
          value={source.assignee ?? ""}
          onValueChange={(assignee) => onChange({ assignee: assignee || null })}
          options={[
            { value: "", label: "Anyone" },
            { value: "me", label: "Me" },
            { value: "unassigned", label: "Unassigned" },
            ...members.map((member) => ({ value: member.id, label: member.name })),
          ]}
        />
      </div>
      <IssueEventCheckboxes events={source.events} onChange={(events) => onChange({ events })} />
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
          <div className={`${AUTOMATION_LABEL} col-span-2`}>
            <span>Move the issue to</span>
            <OnyxSelect
              aria-label="Move the issue to"
              value={source.report.moveToStateId ?? ""}
              onValueChange={(moveToStateId) => patchReport({ moveToStateId: moveToStateId || null, moveToStateName: states.find((state) => state.id === moveToStateId)?.name ?? null })}
              options={[
                { value: "", label: "Leave it where it is" },
                ...(source.report.moveToStateId && !states.some((state) => state.id === source.report.moveToStateId)
                  ? [{ value: source.report.moveToStateId, label: source.report.moveToStateName ?? "Saved state" }]
                  : []),
                ...states.map((state) => ({ value: state.id, label: state.name })),
              ]}
            />
          </div>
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
      <div className="flex min-w-0 flex-col gap-1">
        <label className={AUTOMATION_LABEL}>
          Repository
          <input
            value={source.repo}
            aria-invalid={!isValidGithubRepo(source.repo) || undefined}
            onChange={(event) => onChange({ repo: event.target.value })}
            className={`${AUTOMATION_INPUT} font-mono`}
            placeholder="owner/repo"
          />
        </label>
        {source.repo.trim().length > 0 && !isValidGithubRepo(source.repo) && (
          <span className="text-2xs font-normal text-destructive">Enter repository as owner/name.</span>
        )}
      </div>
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
      <div className={`${AUTOMATION_LABEL} col-span-2`}>
        <span>Drafts</span>
        <OnyxSelect
          aria-label="Drafts"
          value={source.draft == null ? "" : String(source.draft)}
          onValueChange={(next) => onChange({ draft: next === "" ? null : next === "true" })}
          options={[
            { value: "", label: "Drafts and ready ones" },
            { value: "false", label: "Only ready for review" },
            { value: "true", label: "Only drafts" },
          ]}
        />
      </div>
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

function IssueEventCheckboxes({
  events,
  onChange,
}: {
  events: IssueEvent[] | undefined;
  onChange: (next: IssueEvent[]) => void;
}) {
  const active: IssueEvent[] = events && events.length > 0 ? events : ["created"];
  const toggle = (event: IssueEvent, checked: boolean) => {
    const next = checked ? [...new Set([...active, event])] : active.filter((item) => item !== event);
    onChange(next.length > 0 ? next : ["created"]);
  };
  return (
    <fieldset className="col-span-2 flex flex-wrap gap-x-4 gap-y-2 rounded-xl border border-hairline bg-well/60 px-3 py-2.5 text-xs">
      <legend className={AUTOMATION_SECTION_TITLE}>Issue events</legend>
      {ISSUE_EVENTS.map((event) => (
        <Checkbox
          key={event.value}
          label={event.label}
          checked={active.includes(event.value)}
          onChange={(checked) => toggle(event.value, checked)}
          className="text-foreground"
        >
          {event.label}
        </Checkbox>
      ))}
    </fieldset>
  );
}

function GithubIssueFields({
  source,
  onChange,
}: {
  source: GithubIssueSource;
  onChange: (next: SourceChange<GithubIssueSource>) => void;
}) {
  return (
    <>
      <label className={`${AUTOMATION_LABEL} col-span-2`}>
        Repository (owner/name)
        <input
          value={source.repo}
          onChange={(event) => onChange({ repo: event.target.value })}
          className={`${AUTOMATION_INPUT} font-mono`}
          placeholder="owner/repo"
        />
      </label>
      <IssueEventCheckboxes events={source.events} onChange={(events) => onChange({ events })} />
      <label className={AUTOMATION_LABEL}>
        Labels
        <ListInput value={source.labels} onChange={(labels) => onChange({ labels })} placeholder="Optional" />
      </label>
      <label className={AUTOMATION_LABEL}>
        Extra query
        <input
          value={source.query ?? ""}
          onChange={(event) => onChange({ query: event.target.value || null })}
          className={`${AUTOMATION_INPUT} font-mono`}
          placeholder="Optional"
        />
      </label>
    </>
  );
}

function JiraIssueFields({
  source,
  onChange,
}: {
  source: JiraIssueSource;
  onChange: (next: SourceChange<JiraIssueSource>) => void;
}) {
  return (
    <>
      <label className={`${AUTOMATION_LABEL} col-span-2`}>
        Jira project key
        <input
          value={source.projectKey}
          onChange={(event) => onChange({ projectKey: event.target.value.toUpperCase() })}
          className={`${AUTOMATION_INPUT} font-mono`}
          placeholder="ENG"
        />
      </label>
      <IssueEventCheckboxes events={source.events} onChange={(events) => onChange({ events })} />
      <label className={AUTOMATION_LABEL}>
        Labels
        <ListInput value={source.labels} onChange={(labels) => onChange({ labels })} placeholder="Optional" />
      </label>
      <label className={AUTOMATION_LABEL}>
        Extra JQL
        <input
          value={source.jql ?? ""}
          onChange={(event) => onChange({ jql: event.target.value || null })}
          className={`${AUTOMATION_INPUT} font-mono`}
          placeholder='priority = "High"'
        />
      </label>
    </>
  );
}
