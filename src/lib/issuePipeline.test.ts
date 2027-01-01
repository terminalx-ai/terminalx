import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";
// A pipeline exactly as the Rust side writes it; a Rust test holds it to that.
import stored from "../../src-tauri/src/fixtures/issue_pipeline.json?raw";
import storedChecks from "../../src-tauri/src/fixtures/issue_pipeline_checks.json?raw";
import noteCases from "../../packages/portable/src/pipelineStopNoteCases.json";

const { list, start, setAutoMerge, act, notePipelineState, listeners } = vi.hoisted(() => ({
  list: vi.fn(),
  start: vi.fn(),
  setAutoMerge: vi.fn(),
  act: vi.fn(),
  notePipelineState: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));
vi.mock("@/lib/api", () => ({ issuePipelines: { list, start, setAutoMerge, act } }));
const { notePipelinesWaiting } = vi.hoisted(() => ({ notePipelinesWaiting: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notePipelineState, notePipelinesWaiting }));
const paired = vi.hoisted(() => ({ pipelines: [] as unknown[], listeners: new Set<() => void>() }));
vi.mock("@/lib/machineAutomations", () => ({
  getMachinePipelines: () => paired.pipelines,
  subscribeMachinePipelines: (listener: () => void) => {
    paired.listeners.add(listener);
    return () => paired.listeners.delete(listener);
  },
}));

const C1 = "1111111111111111111111111111111111111111";

function pipeline(patch: Partial<IssuePipeline> = {}): IssuePipeline {
  return {
    id: "p1",
    projectPath: "/repo",
    issue: { provider: "github", id: "433", identifier: "#433", title: "Open a pull request", url: "https://github.com/acme/widgets/issues/433" },
    branch: "raccoon/433-open-a-pull-request",
    author: { sessionId: "author", tabId: "t1" },
    reviewer: null,
    autoMerge: false,
    stopped: false,
    stage: "work",
    state: "working",
    reason: null,
    note: "The author session is working on the issue.",
    pr: null,
    round: 0,
    maxRounds: 3,
    reviewCommit: null,
    verdict: null,
    securityAreas: [],
    merged: null,
    events: [],
    created: "2026-10-12T10:00:00.000Z",
    modified: "2026-10-12T10:00:00.000Z",
    ...patch,
  };
}

const pr = { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "main" };
const verdict = (findings: number) => ({
  commit: C1,
  decision: findings ? ("changes" as const) : ("merge" as const),
  securityPass: "notNeeded" as const,
  findings: Array.from({ length: findings }, (_, index) => ({ severity: "high" as const, title: `Finding ${index + 1}`, security: false })),
  round: 1,
  at: "2026-10-12T10:05:00.000Z",
});

async function load() {
  return import("./issuePipeline");
}

beforeEach(() => {
  paired.pipelines = [];
  paired.listeners.clear();
  vi.resetModules();
  listeners.clear();
  for (const mock of [list, start, setAutoMerge, act, notePipelineState]) mock.mockReset();
});

describe("where a pipeline stands", () => {
  it("counts a run that only waits for a first commit as nothing going on", async () => {
    const { pipelineHeadline, sessionPipelines } = await load();
    const waiting = pipeline({ standby: true });
    expect(pipelineHeadline(waiting)).toEqual({ label: "On", tone: "faint" });
    expect(sessionPipelines([waiting]).size).toBe(0);
    expect(sessionPipelines([pipeline()]).size).toBe(1);
  });

  it("names the two states the issue page promises, and what it is doing otherwise", async () => {
    const { pipelineHeadline } = await load();
    expect(pipelineHeadline(pipeline({ state: "readyToMerge", stage: "merge" }))).toEqual({ label: "Ready to merge", tone: "add" });
    expect(pipelineHeadline(pipeline({ state: "needsYou", stage: "review" }))).toEqual({ label: "Needs you", tone: "warning" });
    expect(pipelineHeadline(pipeline({ state: "merged", stage: "merge" }))).toEqual({ label: "Merged", tone: "merged" });
    expect(pipelineHeadline(pipeline({ state: "stopped" }))).toEqual({ label: "Stopped", tone: "faint" });
    expect(pipelineHeadline(pipeline()).label).toBe("Working");
    expect(pipelineHeadline(pipeline({ stage: "review" })).label).toBe("In review");
    expect(pipelineHeadline(pipeline({ stage: "address" })).label).toBe("Addressing findings");
    expect(pipelineHeadline(pipeline({ stage: "merge", state: "waiting", note: "Waiting for checks on 1111111111: build." })).label).toBe("Waiting for checks");
    expect(pipelineHeadline(pipeline({ stage: "merge", state: "waiting", note: "Giving checks a moment to be reported on 1111111111." })).label).toBe("Waiting for checks");
    expect(pipelineHeadline(pipeline({ stage: "merge", state: "waiting", note: "GitHub accepted the merge and has not completed it yet." })).label).toBe("Waiting for GitHub");
    expect(pipelineHeadline(pipeline({ stage: "merge", state: "waiting", note: "Waiting for GitHub to work out whether the branch merges." })).label).toBe("Waiting for GitHub");
  });

  it("says Working once a person answered the author, at whatever stage it was stopped (#725)", async () => {
    const { pipelineHeadline } = await load();
    const note = "Answered; waiting for the author session to report.";
    for (const [stage, kind] of [["work", "authorNotDone"], ["pullRequest", "uncommittedChanges"], ["address", "noChangesMade"], ["merge", "conflicts"]] as const) {
      expect(pipelineHeadline(pipeline({ stage, state: "working", note, answered: { kind } })), stage).toEqual({ label: "Working", tone: "info" });
    }
    // Not answered, the stage's own work is what it is doing.
    expect(pipelineHeadline(pipeline({ stage: "merge", state: "working", note: "Checking the pull request." })).label).toBe("Checking");
  });

  it("lays the five stages out with the one in hand marked", async () => {
    const { pipelineSteps } = await load();
    const statuses = (value: IssuePipeline) => pipelineSteps(value).map((step) => step.status);
    expect(pipelineSteps(pipeline()).map((step) => step.label)).toEqual(["Work", "Pull request", "Review", "Address", "Merge"]);
    expect(statuses(pipeline())).toEqual(["current", "pending", "pending", "pending", "pending"]);

    const reviewing = pipeline({ stage: "review", pr, round: 1 });
    expect(statuses(reviewing)).toEqual(["done", "done", "current", "pending", "pending"]);
    expect(pipelineSteps(reviewing).map((step) => step.detail)).toEqual([null, "#7", "Round 1 of 3", null, null]);

    // The second review: the fixes it follows are behind it.
    expect(statuses(pipeline({ stage: "review", pr, round: 2 }))).toEqual(["done", "done", "current", "done", "pending"]);
    expect(statuses(pipeline({ stage: "address", pr, round: 1, verdict: verdict(2) }))).toEqual(["done", "done", "done", "current", "pending"]);

    // Clean at the first review: nothing was sent back.
    const ready = pipeline({ stage: "merge", state: "readyToMerge", pr, round: 1, verdict: verdict(0) });
    expect(statuses(ready)).toEqual(["done", "done", "done", "skipped", "done"]);
    expect(pipelineSteps(ready).map((step) => step.detail)).toEqual([null, "#7", "No findings at 1111111", "Nothing to address", "Ready"]);

    const merged = pipeline({ stage: "merge", state: "merged", pr, round: 2, verdict: verdict(0), merged: { commit: C1, at: "", by: "pipeline" } });
    expect(statuses(merged)).toEqual(["done", "done", "done", "done", "done"]);
    expect(pipelineSteps(merged)[4].detail).toBe("1111111 into main");

    expect(statuses(pipeline({ stage: "review", state: "needsYou", pr, round: 3, verdict: verdict(1) }))).toEqual(["done", "done", "attention", "done", "pending"]);
    expect(pipelineSteps(pipeline({ stage: "review", state: "needsYou", pr, round: 3, verdict: verdict(1) }))[2].detail).toBe("1 finding at 1111111");
    expect(statuses(pipeline({ stage: "pullRequest", state: "stopped" }))).toEqual(["done", "stopped", "pending", "pending", "pending"]);
  });

  it("offers a merge by hand only where the pipeline says the change is ready", async () => {
    const { pipelineActions } = await load();
    const offered = (value: IssuePipeline) => {
      const { primary, secondary } = pipelineActions(value);
      return [primary?.action ?? null, ...secondary.map((button) => button.action)];
    };
    expect(offered(pipeline({ stage: "merge", state: "readyToMerge" }))).toEqual(["merge", "refresh", "stop"]);
    for (const value of [
      pipeline(),
      pipeline({ stage: "review" }),
      pipeline({ stage: "merge", state: "waiting" }),
      pipeline({ stage: "merge", state: "needsYou", reason: { kind: "checksFailed", names: ["test"] } }),
      pipeline({ stage: "merge", state: "needsYou", reason: { kind: "headMoved", reviewed: C1, head: "2222222" } }),
      pipeline({ stage: "review", state: "needsYou", reason: { kind: "roundLimit" } }),
      pipeline({ state: "stopped" }),
      pipeline({ stage: "merge", state: "merged" }),
    ]) {
      expect(offered(value)).not.toContain("merge");
    }
    expect(offered(pipeline({ stage: "merge", state: "merged" }))).toEqual([null]);
    expect(offered(pipeline({ state: "stopped" }))).toEqual(["resume"]);
  });

  it("words the way forward by the stage that is stuck", async () => {
    const { pipelineActions } = await load();
    const forward = (value: IssuePipeline) => pipelineActions(value).primary;
    expect(forward(pipeline({ state: "needsYou" }))).toEqual({ action: "advance", label: "Open pull request" });
    expect(forward(pipeline({ stage: "pullRequest", state: "needsYou" }))).toEqual({ action: "advance", label: "Try again" });
    expect(forward(pipeline({ stage: "review", state: "needsYou", reason: { kind: "noVerdict" } }))).toEqual({ action: "advance", label: "Review again" });
    expect(forward(pipeline({ stage: "review", state: "needsYou", reason: { kind: "roundLimit" } }))).toEqual({ action: "review", label: "Review once more" });
    // At the merge stage too: an advance there only looks again and stops on the limit again.
    expect(forward(pipeline({ stage: "merge", state: "needsYou", reason: { kind: "roundLimit" } }))).toEqual({ action: "review", label: "Review once more" });
    // The final review passed and the branch moved with commits of their own (#947): one more review.
    const moved = pipelineActions(pipeline({ stage: "merge", state: "needsYou", reason: { kind: "movedAfterFinalReview", reviewed: C1, head: "2222222", rounds: 3 } }));
    expect(moved.primary).toEqual({ action: "review", label: "Review the new head once more" });
    expect(moved.secondary.map((button) => button.action)).toEqual(["refresh", "stop"]);
    expect(forward(pipeline({ stage: "address", state: "needsYou" }))).toEqual({ action: "advance", label: "Review the changes" });
    expect(forward(pipeline({ stage: "merge", state: "needsYou", reason: { kind: "checksFailed" } }))).toEqual({ action: "advance", label: "Check again" });
    // A head nobody reviewed is fixed by a review, not by looking again.
    expect(forward(pipeline({ stage: "merge", state: "needsYou", reason: { kind: "headMoved" } }))).toEqual({ action: "review", label: "Review the new commit" });
    // Nor are checks the reviewer saw fail on the commit it passed.
    expect(forward(pipeline({ stage: "merge", state: "needsYou", reason: { kind: "reviewChecksFailed", note: null } }))).toEqual({ action: "review", label: "Review again" });
    // Read and not run, in a project with no CI: the person it waits for merges it.
    expect(forward(pipeline({ stage: "merge", state: "readyToMerge", reason: { kind: "reviewChecksNotRun" } }))).toEqual({ action: "merge", label: "Merge" });
    // A session that is done and has not said so can be taken at its word by the reader.
    expect(pipelineActions(pipeline()).secondary[0]).toEqual({ action: "advance", label: "Open pull request now" });
    expect(pipelineActions(pipeline({ stage: "address" })).secondary[0]).toEqual({ action: "advance", label: "Review the changes now" });
    expect(pipelineActions(pipeline({ stage: "review" })).secondary.map((button) => button.action)).toEqual(["stop"]);
  });

  it("offers restart while resolving, including after failure or stop, but never after merge", async () => {
    const { pipelineActions } = await load();
    for (const state of ["working", "needsYou", "stopped"] as const) {
      expect(pipelineActions(pipeline({ stage: "resolve", state })).primary).toEqual({ action: "restartResolve", label: "Restart resolver" });
    }
    expect(pipelineActions(pipeline({ stage: "resolve", state: "merged" })).primary).toBeNull();
    expect(pipelineActions(pipeline({ stage: "review", state: "needsYou" })).primary?.action).not.toBe("restartResolve");
  });

  it("keeps advance and hides unsupported restart for cloud resolutions", async () => {
    const { pipelineActions } = await load();
    const local = pipelineActions(pipeline({ stage: "resolve", state: "needsYou" }));
    expect(local.secondary.map((button) => button.action)).toContain("advance");
    for (const state of ["working", "needsYou", "stopped"] as const) {
      const actions = pipelineActions(pipeline({ stage: "resolve", state, cloud: true }));
      expect([actions.primary, ...actions.secondary].filter(Boolean).map((button) => button?.action)).not.toContain("restartResolve");
      if (state === "needsYou") expect(actions.primary?.action).toBe("advance");
    }
  });

  it("says what the reviewer's own checks came to, as the pull request does", async () => {
    const { reviewChecksLine } = await load();
    const verdict = { commit: C1, decision: "merge" as const, securityPass: "notNeeded" as const, findings: [], round: 1, at: "2026-10-12T10:05:00.000Z" };
    expect(reviewChecksLine({ ...verdict, checks: "notRun", checksNote: "the build waits on a file lock." })).toBe("Reviewed by reading only, tests not run: the build waits on a file lock.");
    expect(reviewChecksLine({ ...verdict, checks: "failed", checksNote: "  " })).toBe("The reviewer's checks failed.");
    expect(reviewChecksLine({ ...verdict, checks: "passed", checksNote: "cargo test" })).toBe("The reviewer's checks passed: cargo test.");
    expect(reviewChecksLine({ ...verdict, checks: "passed", checksNote: "cargo test\n\n  ran   ok" })).toBe("The reviewer's checks passed: cargo test ran ok.");
    expect([...reviewChecksLine({ ...verdict, checks: "passed", checksNote: "x".repeat(500) })!].length).toBe("The reviewer's checks passed: ".length + 200 + "….".length);
    // A verdict stored before reviews said, or none at all, says nothing.
    expect(reviewChecksLine(verdict)).toBeNull();
    expect(reviewChecksLine(null)).toBeNull();
  });

  it("finds an issue's newest pipeline and a session's part in one", async () => {
    const { pipelineForIssue, pipelineForSession } = await load();
    const first = pipeline({ id: "old", created: "2026-10-01T00:00:00.000Z" });
    const second = pipeline({ id: "new", created: "2026-10-12T00:00:00.000Z", author: { sessionId: "author-2", tabId: "t1" }, reviewer: { sessionId: "reviewer", tabId: "t1" } });
    const elsewhere = pipeline({ id: "other-project", projectPath: "/other", created: "2026-10-13T00:00:00.000Z" });
    const all = [first, second, elsewhere];
    expect(pipelineForIssue(all, "/repo", first.issue!.url)?.id).toBe("new");
    expect(pipelineForIssue(all, "/repo", "https://github.com/acme/widgets/issues/1")).toBeNull();
    expect(pipelineForSession(all, "reviewer")).toEqual({ pipeline: second, role: "reviewer" });
    expect(pipelineForSession(all, "author-2")?.role).toBe("author");
    expect(pipelineForSession(all, "someone-else")).toBeNull();
  });

  it("names the issues a tracker's list no longer holds, once each and newest first", async () => {
    const { unlistedPipelines } = await load();
    const on = (number: number, patch: Partial<IssuePipeline> = {}) => {
      const issue = { provider: "github", id: String(number), identifier: `#${number}`, title: `Issue ${number}`, url: `https://github.com/acme/widgets/issues/${number}` };
      return pipeline({ id: `p${number}`, issue, created: `2026-10-${String(number).padStart(2, "0")}T00:00:00.000Z`, ...patch });
    };
    const again = on(3, { id: "p3-again", created: "2026-10-20T00:00:00.000Z" });
    const all = [on(1), on(2), on(3), again, on(4, { projectPath: "/other" }), on(5, { issue: { ...on(5).issue!, provider: "linear" } })];
    const ids = (found: IssuePipeline[]) => found.map((value) => value.id);
    // Issue 2 is still listed; 4 is another project's; 5 is on the other tracker.
    expect(ids(unlistedPipelines(all, "/repo", "github", [on(2).issue!.url]))).toEqual(["p3-again", "p1"]);
    expect(ids(unlistedPipelines(all, "/repo", "linear", []))).toEqual(["p5"]);
    expect(ids(unlistedPipelines(all, "/repo", "github", [], 1))).toEqual(["p3-again"]);
    // Asking does not reorder what the window holds.
    expect(ids(all)).toEqual(["p1", "p2", "p3", "p3-again", "p4", "p5"]);
  });

  it("fills a project's settings in with the defaults, which make no choice for the launch switches", async () => {
    const { DEFAULT_PIPELINE_SETTINGS, pipelineSettings } = await load();
    expect(DEFAULT_PIPELINE_SETTINGS).toMatchObject({ enabled: true, requirePerson: false, maxRounds: 3, mergeMethod: "merge" });
    expect(DEFAULT_PIPELINE_SETTINGS).not.toHaveProperty("autoMerge");
    expect(DEFAULT_PIPELINE_SETTINGS).not.toHaveProperty("resolveConflicts");
    expect(DEFAULT_PIPELINE_SETTINGS.protected).toEqual({ migrations: true, deploy: true, security: true, paths: [] });
    expect(pipelineSettings(null)).toBe(DEFAULT_PIPELINE_SETTINGS);
    expect(pipelineSettings({ issuePipeline: null })).toBe(DEFAULT_PIPELINE_SETTINGS);
    const chosen = pipelineSettings({ issuePipeline: { ...DEFAULT_PIPELINE_SETTINGS, autoMerge: true, protected: { ...DEFAULT_PIPELINE_SETTINGS.protected, deploy: false } } });
    expect(chosen.autoMerge).toBe(true);
    expect(chosen.protected).toEqual({ migrations: true, deploy: false, security: true, paths: [] });
  });

  // #700: an issue's session starts with both switches on unless the project turned them off.
  it("starts a session from an issue with both switches on, any other with both off, unless the project chose", async () => {
    const { DEFAULT_PIPELINE_SETTINGS: unset, pipelineLaunchDefaults } = await load();
    expect(pipelineLaunchDefaults(unset, true)).toEqual({ autoMerge: true, resolveConflicts: true });
    expect(pipelineLaunchDefaults(unset, false)).toEqual({ autoMerge: false, resolveConflicts: false });
    const off = { ...unset, autoMerge: false, resolveConflicts: false };
    expect(pipelineLaunchDefaults(off, true)).toEqual({ autoMerge: false, resolveConflicts: false });
    const on = { ...unset, autoMerge: true, resolveConflicts: true };
    expect(pipelineLaunchDefaults(on, false)).toEqual({ autoMerge: true, resolveConflicts: true });
    // Never set to merge where a person does the merge.
    expect(pipelineLaunchDefaults({ ...on, requirePerson: true }, true)).toEqual({ autoMerge: false, resolveConflicts: true });
  });

  it("fixes failed checks unless the project turned that off, and says so only to an engine that can", async () => {
    const { DEFAULT_PIPELINE_SETTINGS: unset, canFixChecks, fixChecksOf, pipelineLaunchDefaults } = await load();
    // Nothing chosen: on, three fixes, one more try of the same commit first.
    expect(fixChecksOf(unset)).toEqual({ enabled: true, maxRounds: 3, rerunFirst: true });
    expect(fixChecksOf({ fixChecks: undefined })).toEqual({ enabled: true, maxRounds: 3, rerunFirst: true });
    // The project's own word stands, off included.
    const off = { enabled: false, maxRounds: 3, rerunFirst: true };
    expect(fixChecksOf({ fixChecks: off })).toEqual(off);
    expect(fixChecksOf({ fixChecks: { enabled: true, maxRounds: 5, rerunFirst: false } })).toEqual({ enabled: true, maxRounds: 5, rerunFirst: false });
    // An engine that cannot fix checks sends no `fixChecks`, and is never told to.
    expect(canFixChecks(unset)).toBe(false);
    expect(pipelineLaunchDefaults(unset, true)).toEqual({ autoMerge: true, resolveConflicts: true });
    // One that can sends the project's choice with its settings, chosen or not.
    const on = { ...unset, fixChecks: { enabled: true, maxRounds: 3, rerunFirst: true } };
    expect(pipelineLaunchDefaults(on, true)).toEqual({ autoMerge: true, resolveConflicts: true, fixChecks: true });
    expect(pipelineLaunchDefaults(on, false)).toEqual({ autoMerge: false, resolveConflicts: false, fixChecks: true });
    expect(pipelineLaunchDefaults({ ...on, trial: true }, true)).toEqual({ autoMerge: false, resolveConflicts: true, trial: true, fixChecks: true });
    expect(pipelineLaunchDefaults({ ...unset, fixChecks: off }, true)).toEqual({ autoMerge: true, resolveConflicts: true });
  });

  it("offers each switch's choice as which sessions start with it on, and stores none for issues", async () => {
    const { switchChoiceOf, switchDefaultOf } = await load();
    expect([undefined, true, false].map(switchDefaultOf)).toEqual(["issues", "all", "off"]);
    expect((["issues", "all", "off"] as const).map(switchChoiceOf)).toEqual([undefined, true, false]);
  });
});

describe("a pipeline as the app stores it", () => {
  const fixture = JSON.parse(stored) as IssuePipeline;

  it("is read by the page without translation", async () => {
    const { pipelineHeadline, pipelineSteps, pipelineActions, pipelineForIssue, pipelineForSession, reviewChecksLine } = await load();
    expect(pipelineHeadline(fixture)).toEqual({ label: "Needs you", tone: "warning" });
    expect(reviewChecksLine(fixture.verdict)).toBe("The reviewer's checks passed.");
    expect(pipelineSteps(fixture).map((step) => [step.stage, step.status, step.detail])).toEqual([
      ["work", "done", null],
      ["pullRequest", "done", "#7"],
      ["review", "attention", "3 findings at 3333333"],
      ["address", "done", null],
      ["merge", "pending", null],
    ]);
    expect(pipelineActions(fixture).primary).toEqual({ action: "review", label: "Review once more" });
    expect(pipelineForIssue([fixture], "/repo", "https://github.com/acme/widgets/issues/433")).toBe(fixture);
    expect(pipelineForSession([fixture], "reviewer-1")?.role).toBe("reviewer");
    expect(fixture.verdict?.findings.map((finding) => [finding.severity, finding.security, finding.file ?? null, finding.line ?? null])).toEqual([
      ["high", true, "src/auth.rs", 42],
      ["medium", false, "src/lib/format.ts", null],
      ["nit", false, null, null],
    ]);
    expect(fixture.verdict?.securityPass).toBe("flagged");
    expect(fixture.reason?.kind).toBe("roundLimit");
    expect(fixture.events.map((event) => [event.kind, event.stage, event.sessionId ?? null, event.url ?? null, event.commit?.slice(0, 7) ?? null])).toEqual([
      ["started", "work", "author", null, null],
      ["autoMerge", "work", null, null, null],
      ["pullRequest", "pullRequest", null, "https://github.com/acme/widgets/pull/7", null],
      ["verdict", "review", "reviewer-1", null, "3333333"],
      ["needsYou", "review", null, null, null],
    ]);
  });

  it("has no field the page's type has not been told about", () => {
    // Every key the app writes is either one `IssuePipeline` declares, or one
    // only the app's own state machine uses. A new one belongs in a list here.
    const declared: (keyof IssuePipeline)[] = [
      "id", "projectPath", "issue", "branch", "author", "reviewer", "autoMerge", "stopped", "stage", "state", "reason", "note", "pr",
      "round", "maxRounds", "reviewCommit", "verdict", "securityAreas", "merged", "events", "created", "modified",
      "resolveConflicts", "resolutions", "checkingLocally", "localCheck", "failedLocalChecks", "reviewPendingSince", "releasing", "answered",
      "mergeCheck",
    ];
    const engineOnly = ["summary", "reminded", "reviewRequestedAt", "findingsSentRound", "waitingSince", "mergeRequested", "mergeRefused"];
    expect(Object.keys(fixture).filter((key) => !(declared as string[]).includes(key) && !engineOnly.includes(key))).toEqual([]);
    expect(Object.keys(fixture.verdict!).sort()).toEqual(["at", "checks", "commit", "decision", "findings", "round", "securityPass"]);
    expect(Object.keys(fixture.pr!).sort()).toEqual(["base", "number", "url"]);
    expect(Object.keys(fixture.author).sort()).toEqual(["sessionId", "tabId"]);
  });
});

describe("what the window knows of the pipelines", () => {
  it("keeps what it heard while the list was on its way", async () => {
    const { bootIssuePipelines, getIssuePipelines } = await load();
    let answer: (value: IssuePipeline[]) => void = () => {};
    list.mockReturnValue(new Promise<IssuePipeline[]>((resolve) => (answer = resolve)));
    const booting = bootIssuePipelines();
    await vi.waitFor(() => expect(listeners.has("issue_pipeline")).toBe(true));
    // An announcement lands before the list does, and is newer than it.
    listeners.get("issue_pipeline")!({ payload: pipeline({ id: "p1", stage: "review" }) });
    answer([pipeline({ id: "p1", stage: "work" }), pipeline({ id: "p2" })]);
    await booting;
    expect(getIssuePipelines().map((value) => [value.id, value.stage])).toEqual([["p2", "work"], ["p1", "review"]]);
    // Booting twice subscribes once.
    await bootIssuePipelines();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("shows an answered author's pipeline working the moment it is announced, and stopped again when its turn says so (#725)", async () => {
    const { bootIssuePipelines, getIssuePipelines, pipelineHeadline } = await load();
    list.mockResolvedValue([pipeline({ state: "needsYou", reason: { kind: "authorNotDone", detail: "Which table holds the plans?" } })]);
    await bootIssuePipelines();
    const headline = () => pipelineHeadline(getIssuePipelines()[0]).label;
    expect(headline()).toBe("Needs you");
    // As the engine announces it when a person answers: no list, no refresh.
    listeners.get("issue_pipeline")!({ payload: pipeline({ state: "working", note: "Answered; waiting for the author session to report.", answered: { kind: "authorNotDone", detail: "Which table holds the plans?" } }) });
    expect(headline()).toBe("Working");
    expect(list).toHaveBeenCalledTimes(1);
    // The turn ends not done: Needs you again, and that is news.
    const again = pipeline({ state: "needsYou", reason: { kind: "authorNotDone", detail: "No owner column." } });
    listeners.get("issue_pipeline")!({ payload: again });
    expect(headline()).toBe("Needs you");
    expect(notePipelineState).toHaveBeenLastCalledWith(again, expect.objectContaining({ id: again.id }));
  });

  it("raises a notice when a pipeline comes to rest, not on every line of its record", async () => {
    const { upsertPipeline, getIssuePipelines } = await load();
    // First heard of: not news, wherever it stands.
    upsertPipeline(pipeline({ state: "needsYou" }));
    expect(notePipelineState).not.toHaveBeenCalled();
    upsertPipeline(pipeline({ state: "needsYou", note: "Another line." }));
    expect(notePipelineState).not.toHaveBeenCalled();
    const ready = pipeline({ stage: "merge", state: "readyToMerge" });
    upsertPipeline(ready);
    expect(notePipelineState).toHaveBeenCalledExactlyOnceWith(ready, expect.objectContaining({ id: ready.id }));
    expect(getIssuePipelines()).toEqual([ready]);
  });

  it("starts, switches and acts through the app and keeps the answer", async () => {
    const { startPipeline, setPipelineAutoMerge, actOnPipeline, getIssuePipelines } = await load();
    start.mockResolvedValue({ pipeline: pipeline({ autoMerge: true }), authorBrief: "End every reply with a status block." });
    const started = await startPipeline("author", "t1", true);
    expect(start).toHaveBeenCalledWith("author", "t1", true, {});
    expect(started.authorBrief).toBe("End every reply with a status block.");
    expect(getIssuePipelines()[0].autoMerge).toBe(true);

    setAutoMerge.mockResolvedValue(pipeline({ autoMerge: false }));
    await setPipelineAutoMerge("p1", false);
    expect(setAutoMerge).toHaveBeenCalledWith("p1", false);
    expect(getIssuePipelines()[0].autoMerge).toBe(false);

    act.mockResolvedValue(pipeline({ state: "stopped", stopped: true }));
    await actOnPipeline("p1", "stop");
    expect(act).toHaveBeenCalledWith("p1", "stop");
    expect(getIssuePipelines()).toHaveLength(1);
    expect(getIssuePipelines()[0].state).toBe("stopped");
  });
});

describe("after a gap in the live connection", () => {
  it("takes the listed state over what it knew, keeps what was announced meanwhile, and tells of a pipeline that came to rest", async () => {
    const store = await load();
    list.mockResolvedValueOnce([pipeline(), pipeline({ id: "p2" }), pipeline({ id: "gone" })]);
    await store.bootIssuePipelines();
    expect(store.getIssuePipelines().map((value) => value.id)).toEqual(["p1", "p2", "gone"]);
    let listed!: (pipelines: IssuePipeline[]) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (listed = resolve)));
    listeners.get("local_runtime_reattached")!({ payload: { generation: 2 } });
    // Announced while the list is on its way: newer than the list.
    listeners.get("issue_pipeline")!({ payload: pipeline({ id: "p2", state: "waiting", note: "announced" }) });
    listeners.get("issue_pipeline")!({ payload: pipeline({ id: "p3", note: "started meanwhile" }) });
    notePipelineState.mockClear();
    listed([pipeline({ state: "readyToMerge", note: "finished during the gap" }), pipeline({ id: "p2", note: "listed before the announcement" })]);
    await vi.waitFor(() => expect(store.getIssuePipelines().map((value) => value.id)).toEqual(["p1", "p2", "p3"]));
    const [p1, p2, p3] = store.getIssuePipelines();
    expect(p1).toMatchObject({ state: "readyToMerge", note: "finished during the gap" });
    expect(p2.note).toBe("announced");
    expect(p3.note).toBe("started meanwhile");
    expect(notePipelineState).toHaveBeenCalledOnce();
    expect(notePipelineState).toHaveBeenCalledWith(expect.objectContaining({ id: "p1", state: "readyToMerge" }), expect.objectContaining({ id: "p1" }));
  });
});

describe("the checks a merge waits on, as the app stores them (#881)", () => {
  const fixture = JSON.parse(storedChecks) as IssuePipeline;
  const at = (iso: string) => Date.parse(iso);

  it("lists the required checks apart from the optional ones, counted as the gate counts them", async () => {
    const { pipelineChecksView, pipelineHeadline, pipelineSteps, requiredChecksLine } = await load();
    const view = pipelineChecksView(fixture, at("2026-11-11T10:23:40.000Z"))!;
    expect(view.outcome).toBe("waiting");
    expect(view.required.map((check) => [check.name, check.state])).toEqual([["check", "in_progress"], ["headless-serve", "success"], ["desktop-platforms", "expected"]]);
    expect(view.optional.map((check) => check.name)).toEqual(["lint"]);
    expect(requiredChecksLine(view)).toBe("1 of 3 passed");
    expect([view.waitedMinutes, view.limitMinutes]).toEqual([23, 60]);
    expect(pipelineHeadline(fixture)).toEqual({ label: "Waiting for checks", tone: "info" });
    expect(pipelineSteps(fixture).at(-1)).toMatchObject({ stage: "merge", status: "current", detail: "waiting for checks" });
    // The clock reads what the stall stop reads: whole minutes since the wait began.
    expect(pipelineChecksView(fixture, at("2026-11-11T10:59:59.000Z"))!.waitedMinutes).toBe(59);
    expect(pipelineChecksView(fixture, at("2026-11-11T11:00:00.000Z"))!.waitedMinutes).toBe(60);
  });

  it("names a failed required check by the run that failed it, and keeps the wait it ended", async () => {
    const { pipelineChecksView, pipelineSteps } = await load();
    const failed: IssuePipeline = {
      ...fixture, state: "needsYou", reason: { kind: "checksFailed", names: ["check"] }, waitingSince: null,
      checks: { ...fixture.checks!, until: "2026-11-11T10:41:00.000Z", checks: [...fixture.checks!.checks, { name: "check", state: "failure", url: "https://github.com/acme/widgets/actions/runs/92/job/9" }] },
    };
    const view = pipelineChecksView(failed, at("2026-11-11T12:00:00.000Z"))!;
    expect(view.outcome).toBe("failed");
    expect(view.counts.failed).toEqual(["check"]);
    expect(view.failing.map((check) => check.url)).toEqual(["https://github.com/acme/widgets/actions/runs/92/job/9"]);
    expect(view.waitedMinutes).toBe(41);
    expect(pipelineSteps(failed).at(-1)).toMatchObject({ status: "attention", detail: "a required check failed" });
  });

  it("has no list where the merge is not waiting on checks or the checks were not read", async () => {
    const { pipelineChecksView } = await load();
    expect(pipelineChecksView({ ...fixture, checks: null })).toBeNull();
    expect(pipelineChecksView({ ...fixture, state: "readyToMerge", reason: { kind: "autoMergeOff" } })).toBeNull();
    expect(pipelineChecksView({ ...fixture, state: "needsYou", reason: { kind: "conflicts" } })).toBeNull();
    // A failed workflow or check suite behind checks that all passed: the note names it, not the list.
    const passed = fixture.checks!.checks.map((check) => ({ ...check, state: "success" }));
    expect(pipelineChecksView({ ...fixture, state: "needsYou", reason: { kind: "checksFailed", names: ["CI (check_suites #9)"] }, checks: { ...fixture.checks!, checks: passed } })).toBeNull();
  });
});

describe("what a check's state and time are said as", () => {
  it("says queued, running, passed, failed, cancelled and skipped", async () => {
    const { checkStateLabel } = await import("./checks");
    expect(["queued", "expected", "waiting", "in_progress", "pending", "success", "failure", "timed_out", "cancelled", "skipped", "neutral"].map(checkStateLabel))
      .toEqual(["Queued", "Queued", "Queued", "Running", "Running", "Passed", "Failed", "Failed", "Cancelled", "Skipped", "Skipped"]);
  });

  it("times a running check from its start and a finished one by how long it ran", async () => {
    const { checkMinutes, minutesLabel } = await import("./checks");
    const now = Date.parse("2026-11-11T10:23:30Z");
    expect(checkMinutes({ name: "a", state: "in_progress", startedAt: "2026-11-11T10:00:00Z" }, now)).toBe(23);
    expect(checkMinutes({ name: "a", state: "success", startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:04:59Z" }, now)).toBe(4);
    expect(checkMinutes({ name: "a", state: "queued" }, now)).toBeNull();
    expect([minutesLabel(0), minutesLabel(41)]).toEqual(["<1 min", "41 min"]);
  });

  it("counts a check run more than once by its worst run, and a required one not reported as waiting", async () => {
    const { requiredCheckCounts } = await import("./checks");
    const counts = requiredCheckCounts([
      { name: "build", state: "success" }, { name: "build", state: "failure" },
      { name: "test", state: "success" }, { name: "docs", state: "skipped" }, { name: "lint", state: "failure" },
    ], ["build", "test", "docs", "e2e"]);
    expect(counts).toEqual({ total: 4, passed: 2, failed: ["build"], waiting: 1 });
  });
});

describe("what a helper is doing (PRO-331)", () => {
  it("says which review round runs, what the resolver does, and what the pipeline waits for", async () => {
    const { helperActivity } = await import("./issuePipeline");
    expect(helperActivity([pipeline({ state: "working", stage: "review", round: 2, maxRounds: 3 })], "author")).toBe("Review 2 of 3 running");
    expect(helperActivity([pipeline({ state: "working", stage: "resolve", pr: { number: 1, url: "u", base: "main" } })], "author")).toBe("Resolving conflicts with main");
    expect(helperActivity([pipeline({ state: "waiting", stage: "merge", note: "Waiting for checks to pass." })], "author")).toBe("Waiting for checks");
  });

  it("says nothing while the author works, or once the pipeline stopped or ended, or for another session", async () => {
    const { helperActivity } = await import("./issuePipeline");
    expect(helperActivity([pipeline({ state: "working", stage: "address" })], "author")).toBeNull();
    expect(helperActivity([pipeline({ state: "needsYou", stage: "review" })], "author")).toBeNull();
    expect(helperActivity([pipeline({ state: "working", stage: "review", answered: { kind: "x" } })], "author")).toBeNull();
    expect(helperActivity([pipeline({ state: "working", stage: "review" })], "someone-else")).toBeNull();
  });
});

describe("legacy reviewer sessions (PRO-331)", () => {
  it("folds a separate reviewer session of the author's worktree, and no other", async () => {
    const { legacyReviewerSessions } = await import("./issuePipeline");
    const sessions = [{ id: "author", cwd: "/wt/a" }, { id: "rev", cwd: "/wt/a/" }, { id: "elsewhere", cwd: "/wt/b" }];
    expect([...legacyReviewerSessions([pipeline({ reviewer: { sessionId: "rev", tabId: "t" } })], sessions)]).toEqual([["rev", "author"]]);
    expect(legacyReviewerSessions([pipeline({ reviewer: { sessionId: "elsewhere", tabId: "t" } })], sessions).size).toBe(0);
    expect(legacyReviewerSessions([pipeline({ reviewer: { sessionId: "author", tabId: "t2" } })], sessions).size).toBe(0);
    expect(legacyReviewerSessions([pipeline({ reviewer: { sessionId: "gone", tabId: "t" } })], sessions).size).toBe(0);
  });
});

describe("a pipeline on its session's card", () => {
  const check = (name: string, state: string) => ({ name, state, url: null, workflow: null });
  const checks = (...states: string[]) => ({ commit: C1, checks: states.map((state, index) => check(`c${index}`, state)) as never, required: states.map((_, index) => `c${index}`), limitMinutes: 60 });
  const marks = (value: { stages: { mark: string }[] }) => value.stages.map(({ mark }) => mark).join(" ");

  it("says what is left for the person at Ready to merge, with the checks counted beside it", async () => {
    const { pipelineSummary } = await load();
    const summary = pipelineSummary(pipeline({ stage: "merge", state: "readyToMerge", pr, reason: { kind: "protectedCategory" }, checks: checks("success", "success"), note: "Reviewed, checks passed. A person merges this one: it changes database migrations (db/7.sql)." }));
    expect(summary).toMatchObject({ group: "needs", headline: { label: "Ready to merge", tone: "add" }, note: "A person merges this one: it changes database migrations (db/7.sql).", pr: { number: 7, state: "open" }, checks: { passed: 2, total: 2, failed: false }, issue: { identifier: "#433" } });
    expect(marks(summary)).toBe("done done done done ready");
    // The runtime does not always hold the checks there: then none are counted.
    expect(pipelineSummary(pipeline({ stage: "merge", state: "readyToMerge", pr })).checks).toBeNull();
  });

  it("names a failed required check, and any other stop as Needs you, at the stage it stopped", async () => {
    const { pipelineSummary } = await load();
    const failed = pipelineSummary(pipeline({ stage: "merge", state: "needsYou", pr, reason: { kind: "checksFailed", names: ["c1"] }, checks: checks("success", "failure"), note: "A check failed on the reviewed commit: c1." }));
    expect(failed).toMatchObject({ group: "needs", headline: { label: "A required check failed", tone: "failed" }, note: "A check failed on the reviewed commit: c1.", checks: { passed: 1, total: 2, failed: true } });
    expect(marks(failed)).toBe("done done done done failed");
    const asked = pipelineSummary(pipeline({ stage: "work", state: "needsYou", reason: { kind: "authorNotDone", detail: "Which deliveries?" }, note: "The author session has not reported the work done. Which deliveries?" }));
    expect(asked).toMatchObject({ note: "Which deliveries?", group: "needs", headline: { label: "Needs you", tone: "warning" }, pr: null, checks: null });
    expect(marks(asked)).toBe("attention pending pending pending pending");
  });

  it("shows a closed pull request as an ending, not a request", async () => {
    const { pipelineSummary } = await load();
    const closed = pipelineSummary(pipeline({ stage: "merge", state: "needsYou", pr, reason: { kind: "pullRequestClosed" }, note: "The pull request was closed without merging." }));
    expect(closed).toMatchObject({ group: null, headline: { label: "Pull request closed", tone: "faint" }, pr: { state: "closed" }, note: "The pull request was closed without merging." });
    expect(marks(closed)).toBe("done done done done stopped");
  });

  it("keeps five parts while conflicts are resolved, and fills them all once merged", async () => {
    const { pipelineSummary } = await load();
    const resolving = pipelineSummary(pipeline({ stage: "resolve", state: "working", pr }));
    expect(resolving).toMatchObject({ group: "working", headline: { label: "Resolving conflicts", tone: "info" } });
    expect(marks(resolving)).toBe("done done done done current");
    const merged = pipelineSummary(pipeline({ stage: "merge", state: "merged", pr, checks: checks("success") }));
    expect(merged).toMatchObject({ group: null, headline: { label: "Merged", tone: "merged" }, pr: { state: "merged" }, checks: null });
    expect(marks(merged)).toBe("done done done done done");
  });

  it("goes to the author's session only, the newest of several", async () => {
    const { sessionPipelines, withPipelines } = await load();
    const list = [pipeline({ state: "readyToMerge", stage: "merge", reviewer: { sessionId: "reviewer", tabId: "r" } }), pipeline({ id: "p2", state: "merged", stage: "merge", created: "2026-10-13T10:00:00.000Z" })];
    const byId = sessionPipelines(list);
    expect([...byId.keys()]).toEqual(["author"]);
    expect(byId.get("author")?.headline.label).toBe("Merged");
    expect(sessionPipelines(list)).toBe(byId);
    const sessions = [{ id: "author" }, { id: "reviewer" }];
    const given = withPipelines(sessions, byId);
    expect(given[0].pipeline?.headline.label).toBe("Merged");
    expect(given[1]).toBe(sessions[1]);
  });

  it("tells the dock badge which sessions wait, once the list is read and as it changes", async () => {
    list.mockResolvedValue([pipeline({ stage: "merge", state: "readyToMerge" })]);
    const { bootIssuePipelines } = await load();
    await bootIssuePipelines();
    expect([...notePipelinesWaiting.mock.lastCall![0]]).toEqual(["author"]);
    listeners.get("issue_pipeline")!({ payload: pipeline({ stage: "merge", state: "merged" }) });
    expect([...notePipelinesWaiting.mock.lastCall![0]]).toEqual([]);
  });

  it("counts a paired machine's runs for its sessions, and keeps them out of this computer's own list", async () => {
    list.mockResolvedValue([pipeline()]);
    const { bootIssuePipelines, getIssuePipelines, getSessionPipelines } = await load();
    await bootIssuePipelines();
    const there = "machine:box:P1:s7";
    paired.pipelines = [pipeline({ id: "there", stage: "merge", state: "readyToMerge", author: { sessionId: there, tabId: "t7" } })];
    for (const listener of [...paired.listeners]) listener();
    expect(getSessionPipelines().get(there)?.headline.label).toBe("Ready to merge");
    expect(getSessionPipelines().get("author")?.headline.label).toBe("Working");
    expect(getSessionPipelines()).toBe(getSessionPipelines());
    expect([...notePipelinesWaiting.mock.lastCall![0]]).toEqual([there]);
    // The issue page acts on what this list holds, with this computer's own commands.
    expect(getIssuePipelines().map(({ id }) => id)).toEqual(["p1"]);
  });
});

describe("a pipeline on its session's sidebar row", () => {
  const at = async (change: Partial<IssuePipeline>, agents: "waiting" | "in_progress" | "idle" = "idle") => {
    const { pipelineRowStatus, pipelineSummary } = await load();
    const status = pipelineRowStatus(pipelineSummary(pipeline({ pr: { number: 9, url: "https://github.com/acme/api/pull/9", base: "main" }, ...change } as Partial<IssuePipeline>)), agents);
    return status && [status.id, status.label, status.pr];
  };

  it("has the mark of its headline, and the pull request only while it asks for something", async () => {
    expect(await at({ state: "readyToMerge", stage: "merge" })).toEqual(["ready_to_merge", "Ready to merge", 9]);
    expect(await at({ state: "needsYou", stage: "review" })).toEqual(["needs_attention", "Needs you", 9]);
    expect(await at({ state: "working", stage: "review" })).toEqual(["working", "In review", null]);
    expect(await at({ state: "merged", stage: "merge" })).toEqual(["merged", "Merged", null]);
  });

  it("leaves the row to its session when an agent waits, works on after a stop or end, or the run was stopped", async () => {
    expect(await at({ state: "readyToMerge", stage: "merge" }, "waiting")).toBeNull();
    expect(await at({ state: "needsYou", stage: "work" }, "in_progress")).toBeNull();
    expect(await at({ state: "readyToMerge", stage: "merge" }, "in_progress")).toBeNull();
    expect(await at({ state: "working", stage: "review" }, "in_progress")).toEqual(["working", "In review", null]);
    expect(await at({ state: "merged", stage: "merge" }, "in_progress")).toBeNull();
    expect(await at({ state: "stopped", stage: "review" })).toBeNull();
    const { pipelineRowStatus } = await load();
    expect(pipelineRowStatus(undefined, "idle")).toBeNull();
  });
});

describe("a stop that asks something of a person", () => {
  const stop = (reason: IssuePipeline["reason"], note: string, stage: IssuePipeline["stage"] = "merge") => pipeline({ stage, state: "needsYou", reason, note });

  it("takes the checks' names out of the note as the engine wrote them in, full stops and all", async () => {
    const { checksFailedDetail, pipelineSummary } = await load();
    for (const { names, lead } of noteCases.checksFailed) {
      const said = (note: string) => stop({ kind: "checksFailed", names }, note);
      expect(checksFailedDetail(said(lead)), lead).toBeNull();
      expect(pipelineSummary(said(lead)).note).toBe(lead);
      expect(checksFailedDetail(said(`${lead} Something to do. Now.`)), lead).toBe("Something to do. Now.");
      expect(pipelineSummary(said(`${lead} Something to do. Now.`)).note).toBe("Something to do. Now.");
    }
    // A sentence it does not know is shown whole, and a run that is not stopped has none.
    expect(checksFailedDetail(stop({ kind: "checksFailed", names: ["e2e"] }, "Still failing after 3 fixes: e2e."))).toBe("Still failing after 3 fixes: e2e.");
    expect(checksFailedDetail(pipeline({ stage: "merge", state: "working", reason: { kind: "checksFailed", names: ["e2e"] }, note: "At work." }))).toBeNull();
  });

  it("says first what to do where a message waits at a terminal, for the author and the reviewer", async () => {
    const { checksFailedDetail, pipelineSummary } = await load();
    for (const { note, checkNote, card } of noteCases.held) {
      const failed = stop({ kind: "checksFailed", names: ["e2e"] }, checkNote);
      expect(pipelineSummary(failed).note).toBe(card);
      expect(checksFailedDetail(failed)).toBe(card);
      expect(pipelineSummary(stop({ kind: "sessionStopped", role: "author", detail: "" }, note, "work")).note).toBe(card);
      expect(pipelineSummary(stop({ kind: "sessionStopped", role: "reviewer", detail: "" }, note, "review")).note).toBe(card.replace("author's", "reviewer's"));
    }
  });

  it("names the fix that was left behind before it says that the branch moved", async () => {
    const { pipelineSummary } = await load();
    const { reviewed, head, note, card } = noteCases.moved;
    expect(pipelineSummary(stop({ kind: "headMoved", reviewed, head }, note)).note).toBe(card);
    const plain = "The branch moved to 3333333333 after the review of 1111111111. The new commit has not been reviewed.";
    expect(pipelineSummary(stop({ kind: "headMoved", reviewed, head }, plain)).note).toBe(plain);
  });
});

describe("Trial", () => {
  const C2 = "2222222222222222222222222222222222222222";
  const at = (minute: number) => `2026-10-12T10:${String(minute).padStart(2, "0")}:00Z`;
  const merge = (minute: number, outcome?: string) => ({ commit: C1, at: at(minute), would: "merge", ...(outcome ? { outcome } : {}) });
  const wait = (minute: number, outcome?: string) => ({ commit: C2, at: at(minute), would: "wait", reason: { kind: "protectedCategory", text: "It changes database migrations." }, ...(outcome ? { outcome } : {}) });
  const run = (id: string, decisions: { commit: string; at: string; would: string }[], patch: Partial<IssuePipeline> = {}) => pipeline({ id, stage: "merge", state: "readyToMerge", note: "Reviewed, checks passed. This run is in Trial.", trial: { decisions }, ...patch });

  it("says on the card what Auto would have done, by the newest decision it understands", async () => {
    const { pipelineSummary } = await load();
    expect(pipelineSummary(run("a", [merge(5), wait(2)])).note).toBe("Trial: would have merged 1111111111.");
    expect(pipelineSummary(run("a", [merge(5), wait(9)])).note).toBe("Trial: would have waited for you. It changes database migrations.");
    expect(pipelineSummary(run("a", [merge(5), { ...merge(9), would: "somethingNewer" }])).note).toBe("Trial: would have merged 1111111111.");
    // Nothing decided yet, or left: the run's own words.
    expect(pipelineSummary(run("a", [])).note).toBe("This run is in Trial.");
    expect(pipelineSummary(run("a", [merge(5)], { note: "Automatic merge is off.", trial: { decisions: [merge(5)], leftAt: at(8) } })).note).toBe("Automatic merge is off.");
  });

  it.each([
    ["Reviewed, checks passed. A person merges this one: it changes database migrations (db/1.sql).", " A person merges this one: it changes database migrations (db/1.sql)."],
    ["1 finding of medium severity or higher is open (worst: high).", " 1 finding of medium severity or higher is open (worst: high)."],
    ["GitHub refused the merge: base branch policy (HTTP 405)", " GitHub refused the merge: base branch policy (HTTP 405)."],
    ["The author session has not reported the work done. Which database?", " The author session has not reported the work done. Which database?"],
    [" ", ""],
  ])("says why it would have waited as a sentence of its own (%s)", async (text, said) => {
    const { trialLine } = await load();
    expect(trialLine(run("a", [{ ...wait(1), reason: { kind: "any", text } } as ReturnType<typeof wait>]))).toBe(`Trial: would have waited for you.${said}`);
  });

  it("counts each run once by its last decision, one that left Trial too, and nothing it cannot read", async () => {
    const { trialSummary } = await load();
    expect(trialSummary([run("a", []), run("b", [merge(1)], { projectPath: "/other" })], "/repo")).toBe("No run has got as far as a merge yet.");
    expect(trialSummary([run("a", [merge(1)])], "/repo")).toBe("1 run so far: it would have merged 1.");
    expect(trialSummary([run("a", [wait(1), merge(2, "merged")]), run("b", [merge(1, "mergedAfterChanges")]), run("c", [merge(3, "closed")], { trial: { decisions: [merge(3, "closed")], leftAt: at(9) } }), run("d", [merge(4)]), run("e", [wait(2, "merged")]), run("f", [])], "/repo"))
      .toBe("5 runs so far: it would have merged 4 and waited for you on 1. Of the 4 it would have merged: 1 merged unchanged, 1 merged after more changes, 1 closed.");
  });

  it("counts a run that went on after its merge by the pull request it last decided on", async () => {
    const { trialSummary, trialOutcome } = await load();
    const earlier = [{ pr: { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "main" }, merged: { commit: "1".repeat(40), at: at(3), by: "person" as const }, rounds: 1, trialDecisions: [merge(2, "merged")] }];
    expect(trialSummary([run("a", [], { earlier })], "/repo")).toBe("1 run so far: it would have merged 1. Of the 1 it would have merged: 1 merged unchanged.");
    expect(trialSummary([run("a", [wait(5)], { earlier })], "/repo")).toBe("1 run so far: it would have waited for you on 1.");
    // What became of the first pull request is not said of the next one.
    expect(trialOutcome(run("a", [], { earlier }))).toBeNull();
  });

  it("shows the pull request a run went on with, and not the one it merged before", async () => {
    const { pipelineSteps, pipelineSummary } = await load();
    const next = pipeline({ stage: "review", state: "working", round: 1, pr: { number: 8, url: "https://github.com/acme/widgets/pull/8", base: "main" }, merged: null, earlier: [{ pr: { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "main" }, merged: { commit: "1".repeat(40), at: "2026-12-29T10:00:00Z", by: "pipeline" }, rounds: 2 }] });
    expect(pipelineSummary(next).pr).toEqual({ number: 8, url: "https://github.com/acme/widgets/pull/8", state: "open" });
    const steps = pipelineSteps(next);
    expect(steps.find(({ stage }) => stage === "pullRequest")?.detail).toBe("#8");
    expect(steps.find(({ stage }) => stage === "merge")).toMatchObject({ status: "pending", detail: null });
  });

  it("reads a project's mode, and starts sessions in Trial with automatic merge off", async () => {
    const { pipelineLaunchDefaults, pipelineMode, pipelineSettings } = await load();
    const settings = (patch: object) => pipelineSettings({ issuePipeline: { ...pipelineSettings(null), ...patch } });
    expect([{}, { autoMerge: true }, { autoMerge: false }, { trial: true, autoMerge: false }, { trial: true, autoMerge: true }].map((patch) => pipelineMode(settings(patch)))).toEqual(["auto", "auto", "off", "trial", "trial"]);
    const starts = (patch: object) => [true, false].map((fromIssue) => pipelineLaunchDefaults(settings({ trial: true, autoMerge: true, ...patch }), fromIssue)).map(({ autoMerge, trial }) => [autoMerge, trial]);
    expect(starts({})).toEqual([[false, true], [false, false]]);
    expect(starts({ trialSessions: "all" })).toEqual([[false, true], [false, true]]);
    expect(starts({ trialSessions: "off" })).toEqual([[false, false], [false, false]]);
    expect(starts({ trialSessions: "somethingNewer" })).toEqual([[false, true], [false, false]]);
    expect(pipelineLaunchDefaults(settings({}), true)).toEqual({ autoMerge: true, resolveConflicts: true });
  });
});

describe("checkoutReservation", () => {
  it("identifies conflict-resolution and local-check reservations across tabs in the same checkout", async () => {
    const { checkoutReservation } = await load();
    const sessions = [
      { id: "author", cwd: "/repo/.raccoon/worktrees/feature" },
      { id: "sibling", cwd: "/repo/.raccoon/worktrees/feature/" },
      { id: "elsewhere", cwd: "/repo/.raccoon/worktrees/other" },
    ];
    const resolving = pipeline({
      id: "p-res",
      stage: "resolve",
      state: "working",
      standby: true,
      author: { sessionId: "author", tabId: "t1" },
      resolver: { sessionId: "author", tabId: "t2" },
      resolution: { head: C1, base: "main", baseCommit: "0000000000000000000000000000000000000000" },
    });
    expect(checkoutReservation([resolving], sessions, sessions[0], "t1")).toMatchObject({ kind: "conflict", resolver: { sessionId: "author", tabId: "t2" } });
    expect(checkoutReservation([resolving], sessions, sessions[0], "t3")).toMatchObject({ kind: "conflict" });
    expect(checkoutReservation([resolving], sessions, sessions[0], "t2")).toBeNull();
    expect(checkoutReservation([resolving], sessions, sessions[1], "t1")).toMatchObject({ kind: "conflict" });
    expect(checkoutReservation([resolving], sessions, sessions[2], "t1")).toBeNull();

    const checking = pipeline({ id: "p-chk", checkingLocally: true, author: { sessionId: "author", tabId: "t1" } });
    expect(checkoutReservation([checking], sessions, sessions[0], "t1")).toMatchObject({ kind: "checks" });
    expect(checkoutReservation([checking], sessions, sessions[2], "t1")).toBeNull();
  });
});

describe("intake triage helpers", () => {
  it("classifies issues by labels first, then title", async () => {
    const { classifyIssueKind } = await load();
    expect(classifyIssueKind({ title: "Any title", labels: [{ name: "Bug" }] })).toBe("bug");
    expect(classifyIssueKind({ title: "Any title", labels: [{ name: "enhancement" }] })).toBe("feature");
    expect(classifyIssueKind({ title: "Any title", labels: [{ name: "question" }] })).toBe("question");
    expect(classifyIssueKind({ title: "fix: crash on close", labels: [] })).toBe("bug");
    expect(classifyIssueKind({ title: "feat: add triage", labels: [] })).toBe("feature");
    expect(classifyIssueKind({ title: "How does worktree sync work?", labels: [] })).toBe("question");
    expect(classifyIssueKind({ title: "Update docs", labels: [] })).toBeNull();
  });

  it("derives quiet bug-repro and feature-plan stages, headlines, and actions", async () => {
    const { pipelineActions, pipelineHeadline, pipelineSteps } = await load();
    const bugFixing = pipeline({
      issueKind: "bug",
      stage: "work",
      state: "working",
      reproduction: { reproLocation: "src/a.test.ts:10", reproSummary: "Fails.", reproOutput: "ERR" },
    });
    expect(pipelineHeadline(bugFixing)).toEqual({ label: "Fixing", tone: "info" });
    expect(pipelineSteps(bugFixing).map((step) => [step.label, step.status])).toEqual([
      ["Reproduced", "done"],
      ["Fixing", "current"],
      ["Pull request", "pending"],
      ["Review", "pending"],
      ["Merge", "pending"],
    ]);

    const planPaused = pipeline({
      issueKind: "feature",
      stage: "plan",
      state: "needsYou",
      reason: { kind: "planApproval" },
      plan: { planSteps: ["Step 1"], planFiles: ["src/a.ts"] },
    });
    expect(pipelineHeadline(planPaused)).toEqual({ label: "Plan needs you", tone: "warning" });
    expect(pipelineSteps(planPaused).map((step) => [step.label, step.status])).toEqual([
      ["Plan", "attention"],
      ["Work", "pending"],
      ["Pull request", "pending"],
      ["Review", "pending"],
      ["Merge", "pending"],
    ]);
    expect(pipelineActions(planPaused)).toEqual({
      primary: { action: "approvePlan", label: "Approve plan" },
      secondary: [{ action: "requestPlanChanges", label: "Ask for changes" }, { action: "stop", label: "Stop" }],
    });

    const answered = pipeline({ issueKind: "question", stage: "work", state: "answered", answerSummary: "Done." });
    expect(pipelineHeadline(answered)).toEqual({ label: "Answered", tone: "faint" });
    expect(pipelineActions(answered)).toEqual({ primary: null, secondary: [] });
  });
});
