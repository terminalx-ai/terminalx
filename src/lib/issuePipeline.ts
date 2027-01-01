import { inTrial, pipelineGroup, pipelineHeadline, pipelineListHeadline, type PipelineHeadline, type PipelineSummary, type PipelineTone, type StageMark } from "@terminalx/portable/pipelineSummary";
import { SESSION_STATUSES, type StatusDescription } from "@terminalx/portable/sessionStatus";
import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { issuePipelines as pipelinesApi, type PrCheck } from "@/lib/api";
import { checkBucket, requiredCheckCounts } from "@/lib/checks";
import { actOnCloudPipeline, getCloudPipelines, mergeCloudPipeline, subscribeCloudPipelines } from "@/lib/cloudPipelines";
import { getMachinePipelines, subscribeMachinePipelines } from "@/lib/machineAutomations";
import { notePipelinesWaiting, notePipelineState } from "@/lib/notify";
import { getPrefs } from "@/lib/prefs";
import type { CiFixAction, CiFixRound, CiFixStop, IssueKind, IssuePipeline, IssuePipelineSettings, PipelineAction, PipelineStage, PipelineTrialDecision, PipelineVerdict, StartedIssuePipeline } from "@/types/issuePipeline";

/**
 * Issue pipelines as the Rust side reports them. The pipeline itself runs
 * there: it moves when a session's turn ends or a check finishes, whether or
 * not a window is showing it. This is only what the window knows of it.
 * A cloud workspace's pipelines run in its runtime (`@/lib/cloudPipelines`),
 * and are listed here beside this computer's, under their cloud project.
 */
interface State {
  loaded: boolean;
  /** The last list could not be read: what is here may leave out a pipeline that waits. */
  failed: boolean;
  pipelines: IssuePipeline[];
}

let state: State = { loaded: false, failed: false, pipelines: [] };
const listeners = new Set<() => void>();

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

/** When each pipeline was last announced, so a list can tell what is newer than it. */
const announcedAt = new Map<string, number>();
let announcements = 0;

export function upsertPipeline(pipeline: IssuePipeline) {
  announcedAt.set(pipeline.id, ++announcements);
  const previous = state.pipelines.find((value) => value.id === pipeline.id);
  set({ pipelines: previous ? state.pipelines.map((value) => (value.id === pipeline.id ? pipeline : value)) : [...state.pipelines, pipeline] });
  // A pipeline first heard of at rest is not news; one that came to rest is.
  if (previous && previous.state !== pipeline.state) notePipelineState(pipeline, previous);
}

let booted = false;
export async function bootIssuePipelines() {
  if (booted) return;
  booted = true;
  const since = announcements;
  const countWaiting = () => notePipelinesWaiting(new Set([...getSessionPipelines()].flatMap(([id, { group }]) => (group === "needs" ? [id] : []))));
  subscribeSessionPipelines(countWaiting);
  countWaiting();
  try {
    await listen<IssuePipeline>("issue_pipeline", (event) => upsertPipeline(event.payload));
    // Pipelines that moved while the live connection was down were not announced.
    await listen("local_runtime_reattached", () => void listPipelines(announcements));
  } catch {
    /* outside a webview */
  }
  await listPipelines(since);
}

/** List them all again. What was announced after `since` is newer than the list. */
async function listPipelines(since: number) {
  try {
    const listed = await pipelinesApi.list();
    const newer = (id: string) => (announcedAt.get(id) ?? 0) > since;
    const before = state.pipelines;
    const fresh = listed.filter((value) => !newer(value.id));
    set({ pipelines: [...fresh, ...before.filter((value) => newer(value.id))], loaded: true, failed: false });
    // One that came to rest during a gap in the live connection is still news.
    for (const pipeline of fresh) {
      const previous = before.find((value) => value.id === pipeline.id);
      if (previous && previous.state !== pipeline.state) notePipelineState(pipeline, previous);
    }
  } catch {
    set({ loaded: true, failed: true });
  }
}

/** How the last list of this computer's pipelines went: a reader that says "nothing waits" has to know that it looked. */
export function usePipelinesRead(): "asking" | "read" | "failed" {
  const read = () => (state.failed ? "failed" : state.loaded ? "read" : "asking");
  return useSyncExternalStore(subscribeIssuePipelines, read, read);
}

/** List them again, after a list that could not be read. */
export function readPipelinesAgain() {
  void listPipelines(announcements);
}

let combined: { local: IssuePipeline[]; cloud: IssuePipeline[]; all: IssuePipeline[] } | null = null;

/** This computer's pipelines, then the cloud workspaces'. The same array until either changes. */
function allPipelines(): IssuePipeline[] {
  const cloud = getCloudPipelines();
  if (combined?.local !== state.pipelines || combined.cloud !== cloud) {
    combined = { local: state.pipelines, cloud, all: cloud.length ? [...state.pipelines, ...cloud] : state.pipelines };
  }
  return combined.all;
}

export function subscribeIssuePipelines(listener: () => void) {
  listeners.add(listener);
  const stopCloud = subscribeCloudPipelines(listener);
  return () => {
    listeners.delete(listener);
    stopCloud();
  };
}

export function useIssuePipelines(): IssuePipeline[] {
  return useSyncExternalStore(subscribeIssuePipelines, allPipelines, allPipelines);
}

export function getIssuePipelines(): IssuePipeline[] {
  return allPipelines();
}

/** The run of a session whose tab is about to get a message, and what the tab still has to be told of it. */
export async function standByPipeline(sessionId: string, tabId: string, options: Parameters<typeof pipelinesApi.standBy>[2] = {}): Promise<StartedIssuePipeline> {
  const started = await pipelinesApi.standBy(sessionId, tabId, options);
  upsertPipeline(started.pipeline);
  return started;
}

/** Start the pipeline for a session that was just created from an issue. */
export async function startPipeline(sessionId: string, tabId: string, autoMerge: boolean | null, options: Parameters<typeof pipelinesApi.start>[3] = {}): Promise<StartedIssuePipeline> {
  const started = await pipelinesApi.start(sessionId, tabId, autoMerge, options);
  upsertPipeline(started.pipeline);
  return started;
}

export async function continuePipeline(sessionId: string, tabId: string, options: { autoMerge: boolean; resolveConflicts: boolean; trial?: boolean; fixChecks?: boolean }): Promise<StartedIssuePipeline | null> {
  const started = await pipelinesApi.continue(sessionId, tabId, options);
  if (started) upsertPipeline(started.pipeline);
  return started;
}

export async function setPipelineResolveConflicts(id: string, value: boolean): Promise<IssuePipeline> {
  const pipeline = await pipelinesApi.setResolveConflicts(id, value);
  upsertPipeline(pipeline);
  return pipeline;
}

export async function setPipelineAutoMerge(id: string, value: boolean): Promise<IssuePipeline> {
  const pipeline = await pipelinesApi.setAutoMerge(id, value);
  upsertPipeline(pipeline);
  return pipeline;
}

export async function setPipelineFixChecks(id: string, value: boolean): Promise<IssuePipeline> {
  const pipeline = await pipelinesApi.setFixChecks(id, value);
  upsertPipeline(pipeline);
  return pipeline;
}

export async function actOnPipeline(id: string, action: PipelineAction | CiFixAction, commit?: string, feedback?: string): Promise<IssuePipeline> {
  const pipeline = await pipelinesApi.act(id, action, ...(feedback !== undefined ? [commit, feedback] : commit !== undefined ? [commit] : []));
  upsertPipeline(pipeline);
  return pipeline;
}

/**
 * What a button on the issue page does, wherever the pipeline runs: on this
 * computer, or in its cloud workspace's runtime. A cloud workspace's merge is
 * made here, with the reader's own `gh`; when nothing is merged, the reason
 * is the error.
 */
export async function actOnAnyPipeline(pipeline: IssuePipeline, action: PipelineAction, feedback?: string): Promise<void> {
  if (!pipeline.place) {
    await actOnPipeline(pipeline.id, action, undefined, feedback);
    return;
  }
  if (action !== "merge") return feedback === undefined ? actOnCloudPipeline(pipeline, action) : actOnCloudPipeline(pipeline, action, feedback);
  const refused = await mergeCloudPipeline(pipeline, cloudPipelineSettings(pipeline.place.projectKey));
  if (refused) throw new Error(refused);
}

/** Classify an issue from its labels first, then its title. Twin of `infer_issue_kind` in `src-tauri/src/issue_pipeline/mod.rs`. */
export function classifyIssueKind(issue: { title: string; labels?: { name: string }[] }): IssueKind | null {
  for (const label of issue.labels ?? []) {
    const normalized = label.name.trim().toLowerCase();
    if (["bug", "defect", "regression", "crash", "fix"].includes(normalized)) return "bug";
    if (["feature", "enhancement", "feat", "proposal", "rfc"].includes(normalized)) return "feature";
    if (["question", "support", "help", "help wanted", "q&a"].includes(normalized)) return "question";
  }
  const lowered = issue.title.trim().toLowerCase();
  if (lowered.startsWith("bug:") || lowered.startsWith("[bug]") || lowered.startsWith("fix:")) return "bug";
  if (lowered.startsWith("feat:") || lowered.startsWith("feature:") || lowered.startsWith("[feature]")) return "feature";
  if (lowered.endsWith("?") || lowered.startsWith("question:") || lowered.startsWith("[question]")) return "question";
  return null;
}

/** Map a pipeline headline tone to the design system's `StateWord` tone. */
export function pipelineStateWordTone(tone: PipelineTone): "neutral" | "working" | "attention" | "done" | "failed" {
  switch (tone) {
    case "add":
      return "done";
    case "warning":
      return "attention";
    case "info":
      return "working";
    case "failed":
      return "failed";
    case "merged":
    case "faint":
    default:
      return "neutral";
  }
}

// ---- reading a pipeline

const newest = (a: IssuePipeline, b: IssuePipeline) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0);

/** The pipeline of an issue in a project: the newest, when it was worked on more than once. */
export function pipelineForIssue(pipelines: IssuePipeline[], projectPath: string, issueUrl: string): IssuePipeline | null {
  return pipelines.filter((value) => value.projectPath === projectPath && value.issue?.url === issueUrl).sort(newest)[0] ?? null;
}

/**
 * A project's pipelines on issues the tracker's list does not hold, one per
 * issue, newest first. A merge closes its issue, and a closed issue leaves a
 * list of open ones, while its page is where the record of that merge is read.
 */
export function unlistedPipelines(pipelines: IssuePipeline[], projectPath: string, provider: NonNullable<IssuePipeline["issue"]>["provider"], listedUrls: Iterable<string>, limit = 20): IssuePipeline[] {
  const seen = new Set(listedUrls);
  const found: IssuePipeline[] = [];
  for (const value of pipelines.filter((value) => value.projectPath === projectPath && value.issue?.provider === provider).sort(newest)) {
    if (!value.issue || seen.has(value.issue.url)) continue;
    seen.add(value.issue.url);
    found.push(value);
  }
  return found.slice(0, limit);
}

/** The pipeline a session takes part in, and as what. */
export function pipelineForSession(pipelines: IssuePipeline[], sessionId: string): { pipeline: IssuePipeline; role: "author" | "reviewer" } | null {
  const found = pipelines.filter((value) => value.author.sessionId === sessionId || value.reviewer?.sessionId === sessionId).sort(newest)[0];
  return found ? { pipeline: found, role: found.author.sessionId === sessionId ? "author" : "reviewer" } : null;
}

export interface CheckoutReservation {
  kind: "conflict" | "checks";
  pipeline: IssuePipeline;
  resolver: IssuePipeline["resolver"];
}

/**
 * Whether another pipeline task (conflict resolution or local checks) currently
 * reserves `session`'s checkout, blocking new turns in `tabId` (or any non-resolver
 * tab when `tabId` is omitted). Checks all pipelines regardless of `standby` so
 * legacy reservations from older runtimes still surface to the user.
 */
export function checkoutReservation(
  pipelines: readonly IssuePipeline[],
  sessions: readonly { id: string; cwd: string }[],
  session: { id: string; cwd?: string | null },
  tabId?: string,
): CheckoutReservation | null {
  const canon = (path: string) => path.replace(/\/+$/, "");
  const targetCwd = session.cwd ? canon(session.cwd) : null;
  for (const pipeline of pipelines) {
    const checking = !!pipeline.checkingLocally;
    const resolving = !!pipeline.resolution || (pipeline.stage === "resolve" && pipeline.state === "working" && !pipeline.stopped);
    if (!checking && !resolving) continue;
    const sameSession = pipeline.author.sessionId === session.id;
    const ownerCwd = !sameSession && targetCwd
      ? sessions.find((candidate) => candidate.id === pipeline.author.sessionId)?.cwd
      : null;
    if (!sameSession && (!ownerCwd || canon(ownerCwd) !== targetCwd)) continue;
    if (checking) return { kind: "checks", pipeline, resolver: null };
    if (tabId && pipeline.resolver?.sessionId === session.id && pipeline.resolver.tabId === tabId) continue;
    return { kind: "conflict", pipeline, resolver: pipeline.resolver ?? null };
  }
  return null;
}

/**
 * What a pipeline's helper is doing for an author's session, in a short
 * phrase for the row's second line; null when no helper is at work (the
 * author's own work, a stop, a merge) and the row says its place again.
 * Only the author's session carries it: the helper's tab is inside it.
 */
export function helperActivity(pipelines: IssuePipeline[], sessionId: string): string | null {
  const pipeline = pipelines.filter((value) => value.author.sessionId === sessionId && (value.state === "working" || value.state === "waiting")).sort(newest)[0];
  if (!pipeline) return null;
  if (pipeline.state === "waiting") return pipelineHeadline(pipeline).label;
  if (pipeline.answered) return null;
  if (pipeline.stage === "review") return `Review ${Math.max(pipeline.round, 1)} of ${pipeline.maxRounds} running`;
  if (pipeline.stage === "resolve") return `Resolving conflicts with ${pipeline.pr?.base || "main"}`;
  return null;
}

/**
 * The sessions a pipeline's reviewer was opened as before reviewers became
 * tabs of the author's session, each with the author's session it belongs to
 * (matched by worktree). One list of chats folds them under the author.
 */
export function legacyReviewerSessions(pipelines: IssuePipeline[], sessions: readonly { id: string; cwd: string }[]): Map<string, string> {
  const folded = new Map<string, string>();
  const canon = (path: string) => path.replace(/\/+$/, "");
  for (const pipeline of pipelines) {
    const reviewer = pipeline.reviewer?.sessionId;
    if (!reviewer || reviewer === pipeline.author.sessionId) continue;
    const reviewing = sessions.find((session) => session.id === reviewer);
    const author = sessions.find((session) => session.id === pipeline.author.sessionId);
    if (reviewing && author && canon(reviewing.cwd) === canon(author.cwd)) folded.set(reviewer, author.id);
  }
  return folded;
}

export { inTrial, pipelineHeadline, type PipelineTone };

export const PIPELINE_STAGES: { stage: PipelineStage; label: string }[] = [
  { stage: "work", label: "Work" },
  { stage: "pullRequest", label: "Pull request" },
  { stage: "review", label: "Review" },
  { stage: "address", label: "Address" },
  { stage: "merge", label: "Merge" },
];

export type StepStatus = "done" | "current" | "attention" | "stopped" | "pending" | "skipped";

export interface PipelineStep {
  stage: PipelineStage;
  label: string;
  status: StepStatus;
  /** What there is to say beside the stage's name. */
  detail: string | null;
}

/**
 * The five stages with where each stands. Review and Address alternate, so
 * "done" for Address means the last review asked for nothing more, and a
 * pipeline that went straight from its first review to the merge skipped it.
 */
export function pipelineSteps(pipeline: IssuePipeline): PipelineStep[] {
  const bugRepro = pipeline.stage === "reproduce" || pipeline.reproduction != null;
  const featurePlan = !bugRepro && (pipeline.stage === "plan" || pipeline.plan != null);
  const base: { stage: PipelineStage; label: string }[] = bugRepro
    ? [
        { stage: "reproduce", label: pipeline.stage === "reproduce" ? "Reproduce" : "Reproduced" },
        { stage: "work", label: "Fixing" },
        { stage: "pullRequest", label: "Pull request" },
        { stage: "review", label: "Review" },
        { stage: "merge", label: "Merge" },
      ]
    : featurePlan
      ? [
          { stage: "plan", label: "Plan" },
          { stage: "work", label: "Work" },
          { stage: "pullRequest", label: "Pull request" },
          { stage: "review", label: "Review" },
          { stage: "merge", label: "Merge" },
        ]
      : PIPELINE_STAGES;
  const stages = pipeline.stage === "resolve" || pipeline.resolutions ? [...base.slice(0, -1), { stage: "resolve" as const, label: "Resolve" }, base[base.length - 1]] : base;
  const currentStage = (bugRepro || featurePlan) && pipeline.stage === "address" ? "review" : pipeline.stage;
  const at = stages.findIndex((value) => value.stage === currentStage);
  const here: StepStatus = pipeline.state === "needsYou" ? "attention" : pipeline.state === "stopped" ? "stopped" : pipeline.state === "merged" || pipeline.state === "readyToMerge" || pipeline.state === "answered" ? "done" : "current";
  return stages.map(({ stage, label }, index) => {
    let status: StepStatus = index < at ? "done" : index === at ? here : "pending";
    if (stage === "resolve" && pipeline.stage !== "resolve") status = pipeline.resolutions ? "done" : index < at ? "skipped" : "pending";
    // Past the reviews without ever sending findings back.
    if (stage === "address" && index < at && pipeline.round <= 1 && !pipeline.mendedRound) status = "skipped";
    // In a later review, the round of fixes before it is behind us.
    if (stage === "address" && pipeline.stage === "review" && pipeline.round > 1) status = "done";
    return { stage, label, status, detail: bugRepro || featurePlan ? null : stepDetail(pipeline, stage, status) };
  });
}

/** The author is on small findings of a review that passed. */
function mending(pipeline: IssuePipeline): boolean {
  return pipeline.stage === "address" && !!pipeline.mendedRound && pipeline.mendedRound === pipeline.verdict?.round;
}

function stepDetail(pipeline: IssuePipeline, stage: PipelineStage, status: StepStatus): string | null {
  if (status === "pending") return null;
  const short = (commit: string) => commit.slice(0, 7);
  switch (stage) {
    case "pullRequest":
      return pipeline.pr ? `#${pipeline.pr.number}` : null;
    case "review":
      if (pipeline.round === 0) return null;
      // The reviewer reads a pushed CI fix outside the review rounds.
      if (status === "current" && ciFixing(pipeline)?.phase === "waiting") return `CI fix ${pipeline.ciFix!.round}`;
      if (status === "current") return `Round ${pipeline.round} of ${pipeline.maxRounds}`;
      return pipeline.verdict ? `${pipeline.verdict.findings.length === 0 ? "No findings" : countOf(pipeline.verdict.findings.length, "finding")} at ${short(pipeline.verdict.commit)}` : `Round ${pipeline.round} of ${pipeline.maxRounds}`;
    case "address":
      if (status === "skipped") return "Nothing to address";
      return mending(pipeline) ? "Small findings, none holds the merge" : null;
    case "merge": {
      if (pipeline.merged) return `${short(pipeline.merged.commit)} into ${pipeline.pr?.base ?? "the base branch"}`;
      if (pipeline.state === "readyToMerge") return "Ready";
      const fixing = ciFixing(pipeline);
      if (fixing?.phase === "fixing") return `fixing CI, round ${fixing.round} of ${fixing.maxRounds}`;
      // A round is counted when it is sent: until then the number is the last one's.
      if (fixing?.phase === "reading") return "fixing CI";
      if (fixing?.phase === "rerun") return "running checks again";
      if (fixing?.phase === "authorBusy") return "waiting for the author";
      const checks = pipelineChecksView(pipeline);
      if (checks?.outcome === "waiting") return "waiting for checks";
      if (checks?.outcome === "failed") return checks.counts.failed.length === 1 ? "a required check failed" : "required checks failed";
      if (checks?.outcome === "stalled") return "checks ran out of time";
      return null;
    }
    default:
      return null;
  }
}

export interface PipelineChecksView {
  /** Waiting on them, stopped on a failed one, stopped because they never finished, or with the author to fix a failed one. */
  outcome: "waiting" | "failed" | "stalled" | "fixing";
  commit: string;
  /** The checks the merge waits on, in GitHub's order, then the optional ones. */
  required: PrCheck[];
  optional: PrCheck[];
  counts: ReturnType<typeof requiredCheckCounts>;
  /** The required checks that failed, each the run that failed it. */
  failing: PrCheck[];
  /** How long the wait has lasted or lasted, in whole minutes; null when it never began. */
  waitedMinutes: number | null;
  limitMinutes: number;
}

/**
 * The checks the merge stage is waiting on or stopped on, for the issue page
 * to list (#881). Null where there is no such list: then the note says what
 * it can, as it did before checks were carried.
 */
export function pipelineChecksView(pipeline: IssuePipeline, now = Date.now()): PipelineChecksView | null {
  const carried = pipeline.checks;
  if (!carried || pipeline.stage !== "merge") return null;
  const kind = pipeline.reason?.kind;
  const outcome = pipeline.state === "waiting" ? "waiting" : pipeline.state === "needsYou" && kind === "checksFailed" ? "failed" : pipeline.state === "needsYou" && kind === "checksStalled" ? "stalled" : pipeline.state === "working" && ciFixing(pipeline)?.phase === "fixing" ? "fixing" : null;
  if (!outcome) return null;
  const required = new Set(carried.required);
  const since = carried.since ? Date.parse(carried.since) : NaN;
  const until = carried.until ? Date.parse(carried.until) : now;
  const counts = requiredCheckCounts(carried.checks, carried.required);
  // A stop on a failure the list cannot name (a workflow or check suite) is said by the note.
  if (outcome === "failed" && counts.failed.length === 0) return null;
  return {
    outcome,
    commit: carried.commit,
    required: carried.checks.filter((check) => required.has(check.name)),
    optional: carried.checks.filter((check) => !required.has(check.name)),
    counts,
    failing: counts.failed.map((name) => carried.checks.find((check) => check.name === name && checkBucket(check.state) === "failed")!),
    waitedMinutes: Number.isNaN(since) || Number.isNaN(until) ? null : Math.max(0, Math.floor((until - since) / 60_000)),
    limitMinutes: carried.limitMinutes,
  };
}

/** "2 of 3 passed": where the required checks stand, beside the headline. */
export function requiredChecksLine(view: PipelineChecksView): string {
  return `${view.counts.passed} of ${view.counts.total} passed`;
}

/** The headline while the merge stopped on a failed required check: what the check list adds to the pipeline's own. */
export function checksHeadline(view: PipelineChecksView | null): PipelineHeadline | undefined {
  if (view?.outcome !== "failed") return undefined;
  return { label: view.counts.failed.length === 1 ? "A required check failed" : "Required checks failed", tone: "failed" };
}

/** How the engine says that a message waits at a terminal, and that a fix was left behind by a branch someone else moved. */
const HELD = /(?:^|\. )(Its terminal.+), so the message for it was held, not sent\. Answer or clear that in the terminal, then press Send now on the held message\.$/;
const LEFT_BEHIND = /^(The branch moved to \S+ after the review of \S+)\. .*The author's fix (\S+) is only in this session's checkout and was not pushed\.$/;

/** Those two as a person needs them, what to do first: a card cuts a sentence after two lines. */
function actionFirst(pipeline: IssuePipeline): string | null {
  if (pipeline.state !== "needsYou" || !pipeline.note) return null;
  const held = HELD.exec(pipeline.note);
  if (held) return `Answer or clear the ${pipeline.reason?.role === "reviewer" ? "reviewer" : "author"}'s terminal, then press Send now on the held message. ${held[1]}.`;
  const left = pipeline.reason?.kind === "headMoved" ? LEFT_BEHIND.exec(pipeline.note) : null;
  return left && `Bring the author's fix ${left[2]} onto the branch: it is only in this session's checkout. ${left[1]}.`;
}

/** The sentence the engine begins the note of failed checks with (`StopReason::describe`), built from the same names: one may hold a full stop. */
function checksFailedLead(names: readonly string[]): string {
  const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ` and ${names.length - 4} more` : "");
  return `${names.length === 1 ? "A check" : "Checks"} failed on the reviewed commit: ${shown}.`;
}

/**
 * What a stop on failed checks says beyond which checks they are, as when the
 * author's terminal holds the message about them and a person has to answer
 * there. Null when it says no more than that.
 */
export function checksFailedDetail(pipeline: IssuePipeline): string | null {
  const { reason, note } = pipeline;
  if (pipeline.state !== "needsYou" || reason?.kind !== "checksFailed" || !note) return null;
  const names = Array.isArray(reason.names) ? reason.names.filter((name): name is string => typeof name === "string") : [];
  const lead = checksFailedLead(names);
  return actionFirst(pipeline) ?? ((note.startsWith(lead) ? note.slice(lead.length) : note).trim() || null);
}

// ---- fixing failed checks

/**
 * Whether this app can fix failed checks at all: only an engine that can
 * sends `fixChecks` with a project's settings, chosen or not. Absent is "it
 * cannot", never "off", and nothing then offers or sends it. Ask with the
 * settings as they came, before `fixChecksOf` fills them in.
 */
export function canFixChecks(settings: Pick<IssuePipelineSettings, "fixChecks"> | null | undefined): boolean {
  return settings?.fixChecks != null;
}

/** The same for what becomes of small findings: an engine that has the choice always sends `smallFindings`. */
export function canChooseSmallFindings(settings: Pick<IssuePipelineSettings, "smallFindings"> | null | undefined): boolean {
  return settings?.smallFindings != null;
}

/** A project's choice for failed checks, with the defaults for whatever it has not set: on, three fixes, one run again first. Off only where the project says so. */
export function fixChecksOf(settings: Pick<IssuePipelineSettings, "fixChecks">): NonNullable<IssuePipelineSettings["fixChecks"]> {
  return { enabled: true, maxRounds: 3, rerunFirst: true, ...settings.fixChecks };
}

/** The CI fix a run is at work on now; null when it is not, whatever its record holds. The old stop stays beside `allowed` until the fix a person allowed is sent. */
export function ciFixing(pipeline: IssuePipeline) {
  return pipeline.ciFix?.phase && (!pipeline.ciFix.stop || pipeline.ciFix.allowed) && (pipeline.state === "waiting" || pipeline.state === "working") ? pipeline.ciFix : null;
}

/** Why CI fixing stopped, while the run waits for a person on that. */
export function ciFixStop(pipeline: IssuePipeline): CiFixStop | null {
  return pipeline.state === "needsYou" && pipeline.reason?.kind === "checksFailed" ? pipeline.ciFix?.stop ?? null : null;
}

export interface CiFixButton {
  action: CiFixAction;
  label: string;
  title: string;
  /** The commit it pushes. */
  commit?: string;
}

/**
 * The buttons of a stop, as the engine lists them. One this build does not
 * know is left out, and so is a push that names no commit.
 */
export function ciFixButtons(stop: CiFixStop): CiFixButton[] {
  const commit = stop.commit || undefined;
  return (stop.actions ?? []).flatMap((action): CiFixButton[] => {
    if (action === "allowCiFix") return [{ action, label: "Allow one more fix", title: "Sends the failure to the author session once more. Turns Fix failed checks on for this run." }];
    if (action === "approveCiFix" && commit) return [{ action, commit, label: `Approve and push ${commit.slice(0, 7)}`, title: "Pushes exactly this commit, although this project leaves such a change to a person. It is then reviewed." }];
    if (action === "pushCiFix" && commit) return [{ action, commit, label: `Push and review ${commit.slice(0, 7)}`, title: "Pushes the author's commit. It is reviewed before anything is merged." }];
    return [];
  });
}

/** What came of a fix, in a word or two. */
export function ciFixOutcome({ outcome, pushed }: CiFixRound): string | null {
  if (outcome === "passed") return "Passed";
  if (outcome === "failed") return "Still failing";
  if (outcome === "notPushed") return "Not pushed";
  return pushed ? "Pushed" : null;
}

// ---- Trial

/** Why a run's automatic merge cannot be turned on, as the app refuses it. */
export const TRIAL_RUN_HELD = "This run is in Trial. Leave Trial first.";

/** What Auto would last have done with a run in Trial; null while nothing it understands is recorded. */
function trialDecision(pipeline: IssuePipeline): PipelineTrialDecision | null {
  return lastDecision(pipeline.trial?.decisions);
}

function lastDecision(decisions: readonly PipelineTrialDecision[] | undefined): PipelineTrialDecision | null {
  const known = (decisions ?? []).filter(({ would }) => would === "merge" || would === "wait");
  return known.reduce<PipelineTrialDecision | null>((last, value) => (!last || Date.parse(value.at) >= Date.parse(last.at) ? value : last), null);
}

/** Said by the chip and the checks beside it, so a card's sentence and Trial's start at what is left for the reader. */
const PASSED_LEAD = "Reviewed, checks passed. ";

/** "Trial: would have merged 651103df09.", or why it would have waited; null for a run with no such record. */
export function trialLine(pipeline: IssuePipeline): string | null {
  const decision = trialDecision(pipeline);
  if (!decision) return null;
  if (decision.would === "merge") return `Trial: would have merged ${decision.commit.slice(0, 10)}.`;
  // The engine's own sentence: its lead is said beside it already, and one that ends in GitHub's or a command's words may have no full stop.
  const text = decision.reason?.text.trim() ?? "";
  const why = text.startsWith(PASSED_LEAD) ? text.slice(PASSED_LEAD.length) : text;
  return `Trial: would have waited for you.${why && ` ${why}${/[.!?…]$/.test(why) ? "" : "."}`}`;
}

const TRIAL_OUTCOME: Record<string, string> = {
  merged: "It was merged as it was.",
  mergedAfterChanges: "It was merged after more changes.",
  closed: "The pull request was closed without merging.",
};

/** What people did after what Trial said, once the pull request ended. */
export function trialOutcome(pipeline: IssuePipeline): string | null {
  return TRIAL_OUTCOME[trialDecision(pipeline)?.outcome ?? ""] ?? null;
}

/**
 * A project's Trial so far, in a sentence: each run once, by its last
 * decision. It counts what is on record and says no more than that; how good
 * the decisions were is the reader's to judge.
 */
export function trialSummary(pipelines: readonly IssuePipeline[], projectPath: string): string {
  const last = pipelines.filter((value) => value.projectPath === projectPath).flatMap((value) =>
    // One that went on with another pull request counts by its last one that has a decision.
    trialDecision(value) ?? lastDecision(value.earlier?.flatMap((earlier) => earlier.trialDecisions ?? [])) ?? []);
  if (!last.length) return "No run has got as far as a merge yet.";
  const merge = last.filter(({ would }) => would === "merge");
  const ended = (outcome: string) => merge.filter((value) => value.outcome === outcome).length;
  const waited = last.length - merge.length;
  const did = [merge.length ? `merged ${merge.length}` : "", waited ? `waited for you on ${waited}` : ""].filter(Boolean).join(" and ");
  const unchanged = ended("merged"), changed = ended("mergedAfterChanges"), closed = ended("closed");
  const after = [unchanged ? `${unchanged} merged unchanged` : "", changed ? `${changed} merged after more changes` : "", closed ? `${closed} closed` : ""].filter(Boolean).join(", ");
  return `${countOf(last.length, "run")} so far: it would have ${did}.${after ? ` Of the ${merge.length} it would have merged: ${after}.` : ""}`;
}

// ---- a pipeline on its session's card and in lists of sessions

/** The one sentence a card has room for. What the author said comes at the end of its stop's note, where two lines would cut it off, so it stands alone. */
function cardNote(pipeline: IssuePipeline): string | null {
  const { reason, note } = pipeline;
  const trial = pipeline.state === "readyToMerge" && inTrial(pipeline) ? trialLine(pipeline) : null;
  if (trial) return trial;
  const said = reason?.kind === "authorNotDone" && typeof reason.detail === "string" ? reason.detail.trim() : "";
  if (said) return said;
  const first = actionFirst(pipeline) ?? checksFailedDetail(pipeline);
  if (first) return first;
  return (note?.startsWith(PASSED_LEAD) ? note.slice(PASSED_LEAD.length) : note) || null;
}

/** The pipeline as its author's session shows it on the Overview. */
export function pipelineSummary(pipeline: IssuePipeline): PipelineSummary {
  const failed = checksHeadline(pipelineChecksView(pipeline));
  const group = pipelineGroup(pipeline);
  const closed = pipeline.state === "needsYou" && group === null;
  // Conflicts are resolved on the way to the merge; pre-work triage gates sit in the first part.
  const mappedStage = pipeline.stage === "resolve" ? "merge" : pipeline.stage === "reproduce" || pipeline.stage === "plan" ? "work" : pipeline.stage;
  const at = PIPELINE_STAGES.findIndex(({ stage }) => stage === mappedStage);
  const here: StageMark = failed ? "failed" : pipeline.state === "merged" ? "done" : pipeline.state === "readyToMerge" ? "ready"
    : group === "needs" ? "attention" : group === "working" ? "current" : "stopped";
  const counts = pipeline.checks && pipeline.state !== "merged" ? requiredCheckCounts(pipeline.checks.checks, pipeline.checks.required) : null;
  return {
    group,
    headline: failed ?? pipelineListHeadline(pipeline),
    note: cardNote(pipeline),
    issue: pipeline.issue ? { identifier: pipeline.issue.identifier, title: pipeline.issue.title, url: pipeline.issue.url } : null,
    pr: pipeline.pr ? { number: pipeline.pr.number, url: pipeline.pr.url, state: pipeline.state === "merged" ? "merged" : closed ? "closed" : "open" } : null,
    checks: counts?.total ? { passed: counts.passed, total: counts.total, failed: counts.failed.length > 0 } : null,
    stages: PIPELINE_STAGES.map(({ label }, index) => ({ label, mark: index < at ? "done" : index === at ? here : "pending" })),
    readAt: pipeline.place?.readAt ?? null,
  };
}

const summarized = new WeakMap<readonly IssuePipeline[], ReadonlyMap<string, PipelineSummary>>();

/**
 * Each author's session id with its pipeline, the newest when it had several.
 * Only the author's session carries one: a reviewer's or a session that
 * shares the branch does not move with it. The same map for the same list.
 */
export function sessionPipelines(pipelines: readonly IssuePipeline[]): ReadonlyMap<string, PipelineSummary> {
  const known = summarized.get(pipelines);
  if (known) return known;
  const map = new Map<string, PipelineSummary>();
  for (const pipeline of [...pipelines].sort(newest)) {
    // Nothing is carried yet: the session is as one without a run.
    if (pipeline.standby) continue;
    if (!map.has(pipeline.author.sessionId)) map.set(pipeline.author.sessionId, pipelineSummary(pipeline));
  }
  summarized.set(pipelines, map);
  return map;
}

/** Give each session its pipeline before it is sorted or counted. A session without one is passed on as it is. */
export function withPipelines<T extends { id: string }>(sessions: readonly T[], pipelines: ReadonlyMap<string, PipelineSummary>): (T & { pipeline?: PipelineSummary })[] {
  return sessions.map((session) => {
    const pipeline = pipelines.get(session.id);
    return pipeline ? { ...session, pipeline } : session;
  });
}

/** The sidebar's own mark for each tone. A run that stopped, or whose pull request was closed, leaves the row its session's. */
const ROW_STATUS: Partial<Record<PipelineTone, string>> = { add: "ready_to_merge", warning: "needs_attention", info: "working", merged: "merged", failed: "checks_failing" };

/**
 * A sidebar row's status by its session's run, for a session whose computer
 * tells nothing of the pull request; null where the session's own status is
 * the news. As on a card, an agent that waits comes before its run. So does
 * one actively working when the run is over or paused on Needs you.
 */
export function pipelineRowStatus(pipeline: PipelineSummary | null | undefined, agents: "waiting" | "in_progress" | "completed" | "idle"): StatusDescription | null {
  if (!pipeline || agents === "waiting" || (agents === "in_progress" && pipeline.group !== "working")) return null;
  const mark = SESSION_STATUSES.find(({ id }) => id === ROW_STATUS[pipeline.headline.tone]);
  if (!mark) return null;
  const { label } = pipeline.headline;
  // As the other rows do: at work or merged, a row ends in its time, not in the pull request.
  const pr = mark.id === "working" || mark.id === "merged" ? null : pipeline.pr?.number ?? null;
  return { ...mark, label, detail: label, tooltip: pipeline.note ? `${label}: ${pipeline.note}` : `${label}.`, pr };
}

let everywhere: { here: readonly IssuePipeline[]; machines: readonly IssuePipeline[]; all: readonly IssuePipeline[] } | null = null;

/**
 * Where the run of each session stands, on this computer, in the cloud and on
 * paired machines. A machine's runs are only shown here: `useIssuePipelines`
 * leaves them out, since what acts on that list acts on this computer. The
 * same map until one of them changes.
 */
export function getSessionPipelines(): ReadonlyMap<string, PipelineSummary> {
  const here = getIssuePipelines();
  const machines = getMachinePipelines();
  if (everywhere?.here !== here || everywhere.machines !== machines) {
    everywhere = { here, machines, all: machines.length ? [...here, ...machines] : here };
  }
  return sessionPipelines(everywhere.all);
}

function subscribeSessionPipelines(listener: () => void) {
  const stopHere = subscribeIssuePipelines(listener);
  const stopMachines = subscribeMachinePipelines(listener);
  return () => {
    stopHere();
    stopMachines();
  };
}

export function useSessionPipelines(): ReadonlyMap<string, PipelineSummary> {
  return useSyncExternalStore(subscribeSessionPipelines, getSessionPipelines, getSessionPipelines);
}

/**
 * What the reviewer's own checks came to, as the record and the pull request
 * say it. Nothing for a verdict stored before reviews said.
 */
export function reviewChecksLine(verdict: PipelineVerdict | null | undefined): string | null {
  if (!verdict?.checks) return null;
  // As `Verdict::checks_line` keeps it: one line, and not too long a one.
  const words = (verdict.checksNote ?? "").split(/\s+/).filter(Boolean).join(" ");
  const chars = [...words];
  const note = (chars.length > 200 ? `${chars.slice(0, 200).join("").trimEnd()}…` : words).replace(/\.+$/, "");
  const text = verdict.checks === "passed" ? "The reviewer's checks passed" : verdict.checks === "failed" ? "The reviewer's checks failed" : "Reviewed by reading only, tests not run";
  return note ? `${text}: ${note}.` : `${text}.`;
}

export function countOf(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export interface PipelineActionButton {
  action: PipelineAction;
  label: string;
}

/**
 * What the issue page offers for a pipeline: at most one thing that moves it
 * forward, and the lesser ones beside it. Merging by hand is only offered
 * where the pipeline itself says the change is ready.
 */
export function pipelineActions(pipeline: IssuePipeline): { primary: PipelineActionButton | null; secondary: PipelineActionButton[] } {
  const stop: PipelineActionButton = { action: "stop", label: "Stop" };
  const restart: PipelineActionButton = { action: "restartResolve", label: "Restart resolver" };
  if (!pipeline.place && !pipeline.cloud && pipeline.stage === "resolve" && (pipeline.state === "working" || pipeline.state === "needsYou" || pipeline.state === "stopped")) {
    return { primary: restart, secondary: pipeline.state === "stopped" ? [{ action: "resume", label: "Resume" }] : [{ action: "advance", label: ADVANCE.resolve }, stop] };
  }
  switch (pipeline.state) {
    case "merged":
    case "answered":
      return { primary: null, secondary: [] };
    case "stopped":
      return { primary: { action: "resume", label: "Resume" }, secondary: [] };
    case "readyToMerge":
      return { primary: { action: "merge", label: "Merge" }, secondary: [{ action: "refresh", label: "Check again" }, stop] };
    case "waiting":
      return { primary: null, secondary: [{ action: "refresh", label: "Check again" }, stop] };
    case "working":
      // The author may be done and not have said so, or have said so while the pipeline was stopped.
      if (pipeline.stage === "work") return { primary: null, secondary: [{ action: "advance", label: "Open pull request now" }, stop] };
      if (mending(pipeline)) return { primary: null, secondary: [{ action: "advance", label: "Go on with what is there" }, stop] };
      if (pipeline.stage === "address") return { primary: null, secondary: [{ action: "advance", label: "Review the changes now" }, stop] };
      return { primary: null, secondary: [stop] };
    case "needsYou": {
      const kind = pipeline.reason?.kind;
      if (kind === "planApproval") {
        return { primary: { action: "approvePlan", label: "Approve plan" }, secondary: [{ action: "requestPlanChanges", label: "Ask for changes" }, stop] };
      }
      // A head nobody reviewed, or a review that never produced a verdict: the fix is a review.
      if (pipeline.stage === "merge" && (kind === "headMoved" || kind === "noVerdict")) {
        return { primary: { action: "review", label: "Review the new commit" }, secondary: [{ action: "refresh", label: "Check again" }, stop] };
      }
      // Findings left open at the round limit: one more round is the reader's to grant.
      // A review, not an advance: at the merge stage an advance only looks again and stops again.
      if (kind === "roundLimit") return { primary: { action: "review", label: "Review once more" }, secondary: [stop] };
      // The final review passed and the branch then moved with commits of its own (#947).
      if (kind === "movedAfterFinalReview") return { primary: { action: "review", label: "Review the new head once more" }, secondary: [{ action: "refresh", label: "Check again" }, stop] };
      // The reviewer's own checks failed on the commit it passed: another look is the way on.
      if (kind === "reviewChecksFailed") return { primary: { action: "review", label: "Review again" }, secondary: [{ action: "refresh", label: "Check again" }, stop] };
      return { primary: { action: "advance", label: ADVANCE[pipeline.stage] }, secondary: [stop] };
    }
  }
}

const ADVANCE: Record<PipelineStage, string> = {
  reproduce: "Skip to fix",
  plan: "Approve plan",
  work: "Open pull request",
  pullRequest: "Try again",
  review: "Review again",
  address: "Review the changes",
  resolve: "Inspect resolution",
  merge: "Check again",
};

// `autoMerge` and `resolveConflicts` are absent: no choice made (`pipelineLaunchDefaults`).
export const DEFAULT_PIPELINE_SETTINGS: IssuePipelineSettings = {
  enabled: true,
  maxResolutions: 3,
  requirePerson: false,
  maxRounds: 3,
  mergeMethod: "merge",
  protected: { migrations: true, deploy: true, security: true, paths: [] },
  ignoredChecks: [],
};

/** A project's pipeline settings, with the defaults for whatever it has not set. */
export function pipelineSettings(project: { issuePipeline?: IssuePipelineSettings | null } | null | undefined): IssuePipelineSettings {
  const stored = project?.issuePipeline;
  return stored ? { ...DEFAULT_PIPELINE_SETTINGS, ...stored, protected: { ...DEFAULT_PIPELINE_SETTINGS.protected, ...stored.protected } } : DEFAULT_PIPELINE_SETTINGS;
}

/**
 * What a new session's "Merge when green" and "Resolve conflicts
 * automatically" start at before anyone touches them: the project's choice,
 * else on for a session a person starts or that starts from an issue (#700),
 * and off for one an agent, a link or an automation starts (`attended` false).
 * Never set to merge where a person does the merge, or in Trial, where
 * `trial` says whether the session starts in it. As the app's
 * `auto_merge_at_start` and `resolve_conflicts_at_start` decide it.
 */
export function pipelineLaunchDefaults(settings: IssuePipelineSettings, attended: boolean): { autoMerge: boolean; resolveConflicts: boolean; trial?: boolean; fixChecks?: boolean } {
  // Said only to an engine that can fix checks, and where the project did not turn it off.
  const fixing = canFixChecks(settings) && fixChecksOf(settings).enabled ? { fixChecks: true } : {};
  if (settings.trial) {
    const which = trialSessionsOf(settings);
    return { autoMerge: false, resolveConflicts: settings.resolveConflicts ?? attended, trial: which === "all" || (which === "issues" && attended), ...fixing };
  }
  return { autoMerge: !settings.requirePerson && (settings.autoMerge ?? attended), resolveConflicts: settings.resolveConflicts ?? attended, ...fixing };
}

/** Which new sessions a project's switch starts on in, as its settings offer the choice. */
export type SwitchDefault = "issues" | "all" | "off";

export function switchDefaultOf(choice: boolean | null | undefined): SwitchDefault {
  return choice == null ? "issues" : choice ? "all" : "off";
}

/** What a project does with a run that is ready to merge: leave it, record what Auto would do, or merge it. */
export type PipelineMode = "off" | "trial" | "auto";

export function pipelineMode(settings: IssuePipelineSettings): PipelineMode {
  return settings.trial ? "trial" : settings.autoMerge === false ? "off" : "auto";
}

/** Which new sessions start in Trial; a value this build does not know reads as the default. */
export function trialSessionsOf(settings: IssuePipelineSettings): SwitchDefault {
  return settings.trialSessions === "all" || settings.trialSessions === "off" ? settings.trialSessions : "issues";
}

/**
 * What is saved to put a project in a mode. Trial stores automatic merge off
 * with it and keeps which sessions Auto started on; Off is not for a project
 * in Trial, which a person leaves (`leaveProjectTrial`).
 */
export function pipelineModePatch(settings: IssuePipelineSettings, mode: PipelineMode): Partial<IssuePipelineSettings> {
  if (mode === "trial") return { trial: true, autoMerge: false, trialSessions: settings.autoMerge === false ? trialSessionsOf(settings) : switchDefaultOf(settings.autoMerge) };
  return { autoMerge: mode === "off" ? false : undefined };
}

/** As stored: nothing for "issues", which leaves it to where the session started. */
export function switchChoiceOf(value: SwitchDefault): boolean | undefined {
  return value === "issues" ? undefined : value === "all";
}

/**
 * A cloud project's pipeline settings (`cloud:<orgId>:<identity>`). They are
 * kept on this computer and given to the workspace with each issue session
 * started from here, where its runtime reads them at each decision. A cloud
 * workspace never merges by itself, so the switches that decide that do not apply.
 */
export function cloudPipelineSettings(projectKey: string, prefs = getPrefs()): IssuePipelineSettings {
  return { ...pipelineSettings({ issuePipeline: prefs.cloudIssuePipelines[projectKey] }), autoMerge: false, requirePerson: false };
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
