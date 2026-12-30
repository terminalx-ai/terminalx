import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { CheckAuthority, PrCheck } from "@/lib/api";
import { answerConfirm, pendingConfirm } from "@/lib/confirm";
import { getEditors } from "@/lib/editors";
import { PRIVACY_MESSAGE } from "@/lib/dataPrivacy";
import type { IssuePipeline, IssuePipelineSettings } from "@/types/issuePipeline";
import type { Project } from "@/types/session";
import noteCases from "../../../packages/portable/src/pipelineStopNoteCases.json";

const { invoke, openUrl, selectSession, sessionStore } = vi.hoisted(() => ({
  invoke: vi.fn(),
  openUrl: vi.fn(),
  selectSession: vi.fn(),
  sessionStore: { projects: [] as Project[], sessions: [] as { id: string; cwd?: string }[] },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("@/lib/notify", () => ({ notePipelineState: vi.fn() }));
vi.mock("@/lib/sessions", () => ({ selectSession, useSessionStore: () => sessionStore }));

const { IssuePipelinePanel } = await import("./IssuePipelinePanel");

const C1 = "1111111111111111111111111111111111111111";
const MERGE_SWITCH = "Merge when green";

function pipeline(patch: Partial<IssuePipeline> = {}): IssuePipeline {
  return {
    id: "p1", projectPath: "/repo",
    issue: { provider: "github", id: "433", identifier: "#433", title: "Open a pull request", url: "https://github.com/acme/widgets/issues/433" },
    branch: "raccoon/433-open-a-pull-request",
    author: { sessionId: "author", tabId: "t1" }, reviewer: { sessionId: "reviewer", tabId: "t1" },
    autoMerge: false, stopped: false, stage: "merge", state: "readyToMerge",
    reason: { kind: "autoMergeOff" }, note: "Reviewed, checks passed. Automatic merge is off for this issue.",
    pr: { number: 7, url: "https://github.com/acme/widgets/pull/7", base: "main" },
    round: 1, maxRounds: 3, reviewCommit: C1,
    verdict: { commit: C1, decision: "merge", securityPass: "notNeeded", findings: [], round: 1, at: "2026-10-12T10:05:00.000Z" },
    securityAreas: [], merged: null,
    events: [
      { at: "2026-10-12T10:00:00.000Z", stage: "work", kind: "started", message: "Session started on #433 Open a pull request.", sessionId: "author" },
      { at: "2026-10-12T10:02:00.000Z", stage: "pullRequest", kind: "pullRequest", message: "Opened pull request #7. Merging it closes #433.", url: "https://github.com/acme/widgets/pull/7" },
      { at: "2026-10-12T10:05:00.000Z", stage: "review", kind: "verdict", message: "Review 1 of 3 of 1111111111: merge, no findings.", commit: C1, sessionId: "gone" },
    ],
    created: "2026-10-12T10:00:00.000Z", modified: "2026-10-12T10:05:00.000Z",
    ...patch,
  };
}

const settings = (patch: Partial<IssuePipelineSettings>): IssuePipelineSettings => ({
  enabled: true, autoMerge: false, requirePerson: false, maxRounds: 3, mergeMethod: "merge",
  protected: { migrations: true, deploy: true, security: true, paths: [] }, ignoredChecks: [],
  ...patch,
});

/** The calls a reader's own click made: the look the panel takes on opening is not one. */
const acts = () => invoke.mock.calls.filter(([command, args]) => command !== "issue_pipeline_act" || (args as { action: string }).action !== "refresh");

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (_command: string, args: { id: string }) => pipeline({ id: args.id }));
  openUrl.mockReset();
  selectSession.mockReset();
  sessionStore.projects = [{ path: "/repo", name: "Widgets" }];
  sessionStore.sessions = [{ id: "author" }, { id: "reviewer" }];
});

afterEach(cleanup);

describe("an issue's pipeline on its page", () => {
  it("delivers restart, disables actions while pending, and permits retry after an error", async () => {
    let reject!: (error: Error) => void;
    invoke.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    render(<IssuePipelinePanel pipeline={pipeline({ stage: "resolve", state: "needsYou", reason: { kind: "resolverFailed" } })} />);
    const restart = screen.getByRole("button", { name: "Restart resolver" });
    fireEvent.click(restart);
    expect(acts()).toEqual([["issue_pipeline_act", { id: "p1", action: "restartResolve" }]]);
    expect(restart.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Stop" }).hasAttribute("disabled")).toBe(true);
    await act(async () => reject(new Error("Resolver could not start")));
    expect(await screen.findByText("Resolver could not start")).toBeTruthy();
    expect(restart.hasAttribute("disabled")).toBe(false);
    fireEvent.click(restart);
    await waitFor(() => expect(acts()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByText("Resolver could not start")).toBeNull());
  });
  it("says where it stands, with the stages, the pull request and both sessions", () => {
    render(<IssuePipelinePanel pipeline={pipeline()} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getByText("Ready to merge")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toBe("Reviewed, checks passed. Automatic merge is off for this issue.");
    const stages = within(panel.getByRole("list", { name: "Stages" })).getAllByRole("listitem").map((item) => item.textContent);
    // The stage that was passed over keeps its dot: nothing was done there.
    expect(stages).toEqual(["Work", "Pull request#7", "ReviewNo findings at 1111111", "·AddressNothing to address", "MergeReady"]);

    fireEvent.click(panel.getByRole("button", { name: /Pull request #7/ }));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/acme/widgets/pull/7");
    fireEvent.click(panel.getByRole("button", { name: "Author session" }));
    fireEvent.click(panel.getByRole("button", { name: "Reviewer session" }));
    expect(selectSession.mock.calls).toEqual([["author"], ["reviewer"]]);
  });

  it("turns the issue's switch on and off through the app", async () => {
    render(<IssuePipelinePanel pipeline={pipeline()} />);
    const toggle = screen.getByRole("switch", { name: MERGE_SWITCH });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_set_auto_merge", { id: "p1", value: true }]]));
    cleanup();
    invoke.mockClear();
    render(<IssuePipelinePanel pipeline={pipeline({ autoMerge: true, stage: "review", state: "working" })} />);
    fireEvent.click(screen.getByRole("switch", { name: MERGE_SWITCH }));
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_set_auto_merge", { id: "p1", value: false }]]));
  });

  it("holds the switch off in a project that has a person do the merge", () => {
    sessionStore.projects = [{ path: "/repo", name: "Widgets", issuePipeline: settings({ requirePerson: true }) }];
    render(<IssuePipelinePanel pipeline={pipeline({ reason: { kind: "personRequired" } })} />);
    expect(screen.getByRole("switch", { name: MERGE_SWITCH }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("This project has a person do the merge, whatever this is set to.")).toBeTruthy();
    // The person it waits for can still merge here.
    expect(screen.getByRole("button", { name: "Merge" })).toBeTruthy();
  });

  it("merges by hand only from Ready to merge", async () => {
    render(<IssuePipelinePanel pipeline={pipeline()} />);
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_act", { id: "p1", action: "merge" }]]));
    cleanup();
    for (const patch of [
      { state: "needsYou" as const, reason: { kind: "checksFailed", names: ["test"] }, note: "A check failed on the reviewed commit: test." },
      { state: "waiting" as const, reason: null, note: "Waiting for checks on 1111111111: build." },
      { stage: "review" as const, state: "working" as const, reason: null },
    ]) {
      render(<IssuePipelinePanel pipeline={pipeline(patch)} />);
      expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
      cleanup();
    }
  });

  it("lists the open findings worst first, with where they are, and offers the way forward", async () => {
    const stuck = pipeline({
      stage: "review", state: "needsYou", round: 3,
      reason: { kind: "roundLimit", rounds: 3, count: 1, worst: "high" },
      note: "Still not clean after 3 reviews: 1 finding of medium severity or higher remains (worst: high).",
      verdict: {
        commit: C1, decision: "changes", securityPass: "flagged", round: 3, at: "2026-10-12T10:05:00.000Z",
        findings: [
          { severity: "low", title: "Name could be clearer", security: false },
          { severity: "high", title: "Token is logged", detail: "The bearer token reaches the log.", file: "src/auth.rs", line: 42, security: true },
        ],
      },
    });
    render(<IssuePipelinePanel pipeline={stuck} />);
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText(/2 open findings · review 3 of/)).toBeTruthy();
    const findings = screen.getAllByRole("listitem").filter((item) => /Token is logged|Name could be clearer/.test(item.textContent ?? ""));
    expect(findings.map((item) => item.textContent)).toEqual(["high · securityToken is loggedsrc/auth.rs:42The bearer token reaches the log.", "lowName could be clearer"]);
    fireEvent.click(screen.getByRole("button", { name: "Review once more" }));
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_act", { id: "p1", action: "review" }]]));
  });

  it("says the final review passed when the branch moved after it, and offers one more review of the new head (#947)", async () => {
    const moved = pipeline({
      stage: "merge", state: "needsYou", round: 3, reviewCommit: C1,
      reason: { kind: "movedAfterFinalReview", reviewed: C1, head: "2222222222222222222222222222222222222222", rounds: 3, why: "2222222222 is a commit of its own, not a merge of the base branch" },
      note: "The branch moved to 2222222222 after the final review (3 of 3) approved 1111111111, and that review does not carry to the new head: 2222222222 is a commit of its own, not a merge of the base branch. Allow one more review of the new head.",
      verdict: { commit: C1, decision: "merge", securityPass: "notNeeded", findings: [], checks: "passed", round: 3, at: "2026-10-12T10:05:00.000Z" },
    });
    render(<IssuePipelinePanel pipeline={moved} />);
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText(/after the final review \(3 of 3\) approved 1111111111, and that review does not carry/)).toBeTruthy();
    expect(screen.queryByText(/still asks for changes/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Merge" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review the new head once more" }));
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_act", { id: "p1", action: "review" }]]));
  });

  it("says when the review was by reading only, and nothing for a verdict that did not say", () => {
    const reading = pipeline({ verdict: { commit: C1, decision: "merge", securityPass: "notNeeded", findings: [], checks: "notRun", checksNote: "the build waits on a file lock", round: 1, at: "2026-10-12T10:05:00.000Z" } });
    render(<IssuePipelinePanel pipeline={reading} />);
    expect(screen.getByTestId("pipeline-review-checks").textContent).toBe("Reviewed by reading only, tests not run: the build waits on a file lock.");
    cleanup();
    render(<IssuePipelinePanel pipeline={pipeline()} />);
    expect(screen.queryByTestId("pipeline-review-checks")).toBeNull();
  });

  it("keeps the record behind a toggle, with its links to the pull request and the sessions that still exist", () => {
    render(<IssuePipelinePanel pipeline={pipeline()} />);
    expect(screen.queryByRole("list", { name: "Record" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Record · 3 entries/ }));
    const record = within(screen.getByRole("list", { name: "Record" }));
    expect(record.getAllByRole("listitem")).toHaveLength(3);
    expect(record.getByText("Opened pull request #7. Merging it closes #433.")).toBeTruthy();
    fireEvent.click(record.getByRole("button", { name: "Open on the web" }));
    expect(openUrl).toHaveBeenCalledWith("https://github.com/acme/widgets/pull/7");
    // The verdict names a session that was since deleted: no link to nowhere.
    expect(record.getAllByRole("button", { name: "Open the session" })).toHaveLength(1);
    fireEvent.click(record.getByRole("button", { name: "Open the session" }));
    expect(selectSession).toHaveBeenCalledWith("author");
  });

  it("has nothing left to offer once merged", () => {
    render(<IssuePipelinePanel pipeline={pipeline({ state: "merged", reason: null, note: "TerminalX merged pull request #7 at 1111111111 into main.", merged: { commit: C1, at: "2026-10-12T10:06:00.000Z", by: "pipeline" } })} />);
    expect(screen.getByText("Merged")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getAllByRole("button").map((button) => button.textContent?.trim())).toEqual(["Pull request #7", "Author session", "Reviewer session", "Record · 3 entries"]);
    // And nothing to look at again.
    expect(invoke).not.toHaveBeenCalled();
  });

  it("says why an action did not work", async () => {
    invoke.mockImplementation(async (command: string, args: { action?: string }) => {
      if (command === "issue_pipeline_act" && args.action === "merge") throw "GitHub is not reachable.";
      return pipeline();
    });
    render(<IssuePipelinePanel pipeline={pipeline()} />);
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    expect(await screen.findByText("GitHub is not reachable.")).toBeTruthy();
    // And the buttons come back.
    expect(screen.getByRole("button", { name: "Merge" }).hasAttribute("disabled")).toBe(false);
  });

  it("looks at the pull request when the issue is opened, once, and only while there is one to watch", async () => {
    const view = render(<IssuePipelinePanel pipeline={pipeline()} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_act", { id: "p1", action: "refresh" }));
    view.rerender(<IssuePipelinePanel pipeline={pipeline({ note: "Changed." })} />);
    expect(invoke).toHaveBeenCalledTimes(1);
    cleanup();
    invoke.mockClear();
    render(<IssuePipelinePanel pipeline={pipeline({ stage: "work", state: "working", pr: null, verdict: null, round: 0 })} />);
    render(<IssuePipelinePanel pipeline={pipeline({ state: "stopped", stopped: true })} />);
    expect(invoke).not.toHaveBeenCalled();
  });
});

const NOW = Date.parse("2026-11-11T10:23:30.000Z");
const RUN = (job: number) => `https://github.com/acme/widgets/actions/runs/90/job/${job}`;
const check = (name: string, state: string, patch: Partial<PrCheck> = {}): PrCheck => ({ name, state, url: RUN(name.length), ...patch });
const waiting = (checks: PrCheck[], required: string[], patch: Partial<IssuePipeline> = {}) => pipeline({
  state: "waiting", reason: null, note: `Waiting for checks on 1111111111: ${required.join(" and ")}.`,
  waitingSince: "2026-11-11T10:00:00.000Z",
  checks: { commit: C1, checks, required, since: "2026-11-11T10:00:00.000Z", limitMinutes: 60 },
  ...patch,
});
const rows = (list: string) => within(screen.getByRole("list", { name: list })).getAllByRole("listitem").map((item) => item.textContent);

describe("the checks a merge waits on (#881)", () => {

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(NOW);
    sessionStore.sessions = [{ id: "author", cwd: "/repo/.worktrees/433" }, { id: "reviewer" }];
  });
  afterEach(() => vi.useRealTimers());

  it("reads a queued check as queued and a running one as running, with its time and its run", () => {
    render(<IssuePipelinePanel pipeline={waiting([
      check("check", "in_progress", { startedAt: "2026-11-11T10:00:00Z", summary: "macOS · tests, clippy, Swift", actions: { runId: 90, jobId: 5 } }),
      check("desktop-platforms", "queued", { startedAt: null }),
    ], ["check", "desktop-platforms"])} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getByText("Waiting for checks")).toBeTruthy();
    expect(panel.getByTestId("pipeline-checks-count").textContent).toBe("· 0 of 2 passed");
    expect(rows("Required")).toEqual(["checkmacOS · tests, clippy, SwiftRunning23 min", "desktop-platformsQueued"]);
    expect(panel.getByTestId("pipeline-checks-clock").textContent).toBe("Waiting 23 min · asks you at 60 min");
    expect(panel.getByRole("list", { name: "Stages" }).textContent).toContain("Mergewaiting for checks");
    // The list says it: the sentence is not said again.
    expect(panel.queryByText(/Waiting for checks on/)).toBeNull();
    fireEvent.click(panel.getByRole("button", { name: "Open the run: check" }));
    expect(openUrl).toHaveBeenCalledWith(RUN(5));
    // The clocks move with the time, without a read of GitHub.
    invoke.mockClear();
    act(() => { vi.advanceTimersByTime(4 * 60_000); });
    expect(panel.getByTestId("pipeline-checks-clock").textContent).toBe("Waiting 27 min · asks you at 60 min");
    expect(rows("Required")[0]).toContain("27 min");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("counts only required checks, folding the optional ones away", () => {
    render(<IssuePipelinePanel pipeline={waiting([
      check("check", "in_progress", { startedAt: "2026-11-11T10:00:00Z" }),
      check("headless-serve", "success", { startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:04:10Z" }),
      check("desktop-platforms", "success", { startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:09:00Z", summary: "instabox-medium" }),
      check("lint", "failure", { startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:01:00Z" }),
      check("docs", "success"),
    ], ["check", "desktop-platforms", "headless-serve"])} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    // A failing optional check changes neither the headline nor the count.
    expect(panel.getByText("Waiting for checks")).toBeTruthy();
    expect(panel.getByTestId("pipeline-checks-count").textContent).toBe("· 2 of 3 passed");
    expect(rows("Required")).toEqual(["checkRunning23 min", "headless-servePassed4 min", "desktop-platformsinstabox-mediumPassed9 min"]);
    expect(panel.queryByRole("list", { name: "Optional" })).toBeNull();
    const fold = panel.getByRole("button", { name: /Optional/ });
    expect(fold.textContent).toBe("Optional1 of 2 failed");
    fireEvent.click(fold);
    expect(rows("Optional")).toEqual(["lintFailed1 min", "docsPassed"]);
  });

  it("says what to do beside a failed check whose message waits at the author's terminal", () => {
    const { checkNote, card } = noteCases.held[0]!;
    render(<IssuePipelinePanel pipeline={waiting([check("e2e", "failure")], ["e2e"], { state: "needsYou", reason: { kind: "checksFailed", names: ["e2e"] }, note: checkNote, waitingSince: null })} />);
    expect(screen.getByTestId("pipeline-check-failed").textContent).toBe(`e2e failed on 1111111. Nothing is merged. ${card}`);
  });

  it("names and links a failed required check, and offers to send it to the author, run it again, or open it", async () => {
    const failed = waiting([
      check("check", "failure", { startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:41:00Z", summary: "cargo test · exit 101", actions: { runId: 90, jobId: 5 } }),
      check("headless-serve", "success", { startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:04:00Z" }),
      check("desktop-platforms", "success", { startedAt: "2026-11-11T10:00:00Z", completedAt: "2026-11-11T10:09:00Z" }),
    ], ["check", "desktop-platforms", "headless-serve"], {
      state: "needsYou", reason: { kind: "checksFailed", names: ["check"] }, note: "A check failed on the reviewed commit: check.", waitingSince: null,
    });
    failed.checks!.until = "2026-11-11T10:41:00.000Z";
    invoke.mockImplementation(async (command: string) => {
      if (command === "pr_check_authority") return { owner: "native", epoch: 0 };
      if (command === "pr_check_fix_attachment") return { path: "/tmp/logs/check.log", truncated: false };
      if (command === "send_message") return { queued: false, events: [] };
      if (command === "pr_check_rerun") return undefined;
      return failed;
    });
    render(<IssuePipelinePanel pipeline={failed} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getByText("A required check failed")).toBeTruthy();
    expect(panel.getByTestId("pipeline-checks-count").textContent).toBe("· 2 of 3 passed");
    expect(panel.getByTestId("pipeline-check-failed").textContent).toBe("check failed on 1111111. Nothing is merged. The failure goes back to the author session, or you can run the check again.");
    expect(panel.getByTestId("pipeline-checks-clock").textContent).toBe("Waited 41 min");
    expect(rows("Required")[0]).toBe("checkcargo test · exit 101Failed41 min");
    expect(panel.getByRole("list", { name: "Stages" }).textContent).toContain("Mergea required check failed");

    fireEvent.click(panel.getByRole("button", { name: "Open the run" }));
    expect(openUrl).toHaveBeenCalledWith(RUN(5));

    fireEvent.click(panel.getByRole("button", { name: "Send the failure to the author" }));
    await waitFor(() => expect(panel.getByText("Sent the failure to the author session.")).toBeTruthy());
    expect(invoke).toHaveBeenCalledWith("pr_check_fix_attachment", { sessionId: "author", tabId: "t1", prUrl: "https://github.com/acme/widgets/pull/7", authority: { owner: "native", epoch: 0 } });
    const sent = invoke.mock.calls.find(([command]) => command === "send_message")![1] as { sessionId: string; tabId: string; text: string };
    expect([sent.sessionId, sent.tabId]).toEqual(["author", "t1"]);
    expect(sent.text).toContain("/tmp/logs/check.log");

    fireEvent.click(panel.getByRole("button", { name: "Re-run check" }));
    await waitFor(() => expect(panel.getByText(/Re-run requested for 1 Actions run\./)).toBeTruthy());
    expect(invoke).toHaveBeenCalledWith("pr_check_rerun", { cwd: "/repo/.worktrees/433", prUrl: "https://github.com/acme/widgets/pull/7", checkUrl: RUN(5), failed: true, authority: { owner: "native", epoch: 0 } });
  });

  it("keeps one privacy authority for a rerun batch across a delayed completed reply", async () => {
    const urls = [RUN(5), "https://github.com/acme/widgets/actions/runs/91/job/6"];
    const failed = waiting([
      check("check", "failure", { url: urls[0], actions: { runId: 90, jobId: 5 } }),
      check("lint", "failure", { url: urls[1], actions: { runId: 91, jobId: 6 } }),
    ], ["check", "lint"], { state: "needsYou", reason: { kind: "checksFailed", names: ["check", "lint"] } });
    let epoch = 0;
    let release!: () => void;
    const writes: string[] = [];
    invoke.mockImplementation(async (command: string, args: { authority?: CheckAuthority; checkUrl?: string }) => {
      if (command === "pr_check_authority") return { owner: "native", epoch };
      if (command === "pr_check_rerun") {
        if (args.authority?.owner !== "native" || args.authority.epoch !== epoch) throw new Error(PRIVACY_MESSAGE);
        writes.push(args.checkUrl!);
        if (writes.length === 1) await new Promise<void>((resolve) => { release = resolve; });
        return undefined;
      }
      return failed;
    });
    render(<IssuePipelinePanel pipeline={failed} />);
    const rerun = screen.getByRole("button", { name: "Re-run check" });
    expect(rerun.hasAttribute("disabled")).toBe(false);
    await act(async () => { fireEvent.click(rerun); });
    await waitFor(() => expect(release).toBeTypeOf("function"));
    expect(writes).toEqual([urls[0]]);
    // The first mutation completed; only its reply is held across an off/on cycle.
    epoch++;
    await act(async () => { release(); });
    expect(await screen.findByText(PRIVACY_MESSAGE)).toBeTruthy();
    expect(writes).toEqual([urls[0]]);
    expect(invoke.mock.calls.filter(([command]) => command === "pr_check_authority")).toHaveLength(1);
    expect(invoke.mock.calls.filter(([command]) => command === "pr_check_rerun").map(([, args]) => args.authority)).toEqual([
      { owner: "native", epoch: 0 }, { owner: "native", epoch: 0 },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Re-run check" }));
    await screen.findByText(/Re-run requested for 2 Actions runs\./);
    expect(writes).toEqual([urls[0], ...urls]);
    expect(invoke.mock.calls.filter(([command]) => command === "pr_check_rerun").slice(-2).map(([, args]) => args.authority)).toEqual([
      { owner: "native", epoch: 1 }, { owner: "native", epoch: 1 },
    ]);
  });

  it.each([
    ["other CI", [check("ci/legacy", "failure", { url: "https://ci.example.com/3", summary: "3 of 210 tests failed" })], "Send the author session what the failed checks report: name, text and link", false],
    ["both", [check("check", "failure", { url: RUN(5), actions: { runId: 90, jobId: 5 } }), check("ci/legacy", "failure", { summary: "3 of 210 tests failed" })], "Send the author session the failed check logs, and the name, text and link of the checks without one", true],
  ])("sends a failure of %s to the author, and says what is sent", async (_, checks, title, logs) => {
    const names = checks.map(({ name }) => name);
    // An optional check's failure is not what the merge stopped on, and is not sent.
    const failed = waiting([...checks, check("optional", "failure", { summary: "not needed" })], names, { state: "needsYou", reason: { kind: "checksFailed", names } });
    invoke.mockImplementation(async (command: string) => command === "pr_check_authority" ? { owner: "native", epoch: 0 } : command === "pr_check_fix_attachment" ? { path: "/tmp/logs/check.log", truncated: false } : command === "send_message" ? { events: [], queued: false } : failed);
    render(<IssuePipelinePanel pipeline={failed} />);
    const send = screen.getByRole("button", { name: "Send the failure to the author" }) as HTMLButtonElement;
    expect([send.disabled, send.title]).toEqual([false, title]);
    expect((screen.getByRole("button", { name: "Re-run check" }) as HTMLButtonElement).disabled).toBe(!logs);
    fireEvent.click(send);
    expect(await screen.findByText("Sent the failure to the author session.")).toBeTruthy();
    const messages = invoke.mock.calls.filter(([command]) => command === "send_message");
    expect(messages).toHaveLength(1);
    const { text } = messages[0][1] as { text: string };
    expect(text).toContain("check: ci/legacy\n  text: 3 of 210 tests failed\n");
    expect(text.includes("/tmp/logs/check.log")).toBe(logs);
    expect(text).not.toContain("optional");
  });

  it("offers only the run where the author session is not here", () => {
    sessionStore.sessions = [];
    const failed = waiting([check("ci/legacy", "failure", { url: "https://ci.example.com/3" })], ["ci/legacy"], { state: "needsYou", reason: { kind: "checksFailed", names: ["ci/legacy"] } });
    render(<IssuePipelinePanel pipeline={failed} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect((panel.getByRole("button", { name: "Send the failure to the author" }) as HTMLButtonElement).disabled).toBe(true);
    expect((panel.getByRole("button", { name: "Re-run check" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(panel.getByRole("button", { name: "Open the run" }));
    expect(openUrl).toHaveBeenCalledWith("https://ci.example.com/3");
  });

  it("says the note, not an empty failure, when what failed is a workflow behind passing checks", () => {
    render(<IssuePipelinePanel pipeline={waiting([check("check", "success")], ["check"], {
      state: "needsYou", reason: { kind: "checksFailed", names: ["CI (check_suites #9)"] }, note: "A check failed on the reviewed commit: CI (check_suites #9).",
    })} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getByText("Needs you")).toBeTruthy();
    expect(panel.getByText("A check failed on the reviewed commit: CI (check_suites #9).")).toBeTruthy();
    expect(panel.queryByTestId("pipeline-check-failed")).toBeNull();
    expect(panel.queryByTestId("pipeline-checks")).toBeNull();
  });

  it("keeps the sentence beside the list once the wait ran out", () => {
    const stalled = waiting([check("check", "queued")], ["check"], {
      state: "needsYou", reason: { kind: "checksStalled", names: ["check"], minutes: 60 }, note: "Checks have not finished after 60 minutes: check.",
    });
    stalled.checks!.until = "2026-11-11T11:00:00.000Z";
    render(<IssuePipelinePanel pipeline={stalled} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getByText("Needs you")).toBeTruthy();
    expect(panel.getByTestId("pipeline-checks-clock").textContent).toBe("Waited 60 min");
    expect(panel.getByText("Checks have not finished after 60 minutes: check.")).toBeTruthy();
  });

  it("says today's sentence when the checks could not be read", () => {
    render(<IssuePipelinePanel pipeline={waiting([], [], { checks: null, note: "Waiting for checks on 1111111111: check." })} />);
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getByText("Waiting for checks")).toBeTruthy();
    expect(panel.getByRole("status").textContent).toBe("Waiting for checks on 1111111111: check.");
    expect(panel.queryByTestId("pipeline-checks")).toBeNull();
    expect(panel.queryByTestId("pipeline-checks-count")).toBeNull();
  });
});

describe("a run in Trial", () => {
  const decision = { commit: C1, at: "2026-10-12T10:06:00.000Z", would: "merge" };

  it("says what Autopilot would have done, refuses automatic merge, and is left by a person", async () => {
    render(<IssuePipelinePanel pipeline={pipeline({ trial: { decisions: [decision] } })} />);
    expect(screen.getByTestId("pipeline-trial").textContent).toBe("Trial: would have merged 1111111111.");
    expect(screen.getByText("This run is in Trial. Leave Trial first.")).toBeTruthy();
    const merge = screen.getByRole("switch", { name: MERGE_SWITCH });
    expect([merge.hasAttribute("disabled"), merge.getAttribute("aria-checked")]).toEqual([true, "false"]);
    // The person's own Merge stays.
    expect(screen.getByRole("button", { name: "Merge" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Leave Trial" }));
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_act", { id: "p1", action: "leaveTrial" }]]));
  });

  it("gives the switch back once left, and tells what became of it when the pull request ended", () => {
    const left = { decisions: [decision], leftAt: "2026-10-12T10:07:00.000Z" };
    const view = render(<IssuePipelinePanel pipeline={pipeline({ trial: left })} />);
    expect(screen.queryByTestId("pipeline-trial")).toBeNull();
    expect(screen.queryByRole("button", { name: "Leave Trial" })).toBeNull();
    expect(screen.getByRole("switch", { name: MERGE_SWITCH }).hasAttribute("disabled")).toBe(false);
    view.rerender(<IssuePipelinePanel pipeline={pipeline({ state: "merged", trial: { ...left, decisions: [{ ...decision, outcome: "merged" }] } })} />);
    expect(screen.getByTestId("pipeline-trial").textContent).toBe("Trial: would have merged 1111111111. It was merged as it was.");
  });

  it("keeps the refusal where the leaving time cannot be read", () => {
    render(<IssuePipelinePanel pipeline={pipeline({ trial: { decisions: [], leftAt: "soon" } })} />);
    expect(screen.getByRole("switch", { name: MERGE_SWITCH }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("pipeline-trial").textContent).toContain("This run is in Trial.");
  });

  it("does not list the checks again at Ready to merge, where the count has said them", () => {
    render(<IssuePipelinePanel pipeline={pipeline({ checks: { commit: C1, checks: [{ name: "build", state: "success" }], required: ["build"], limitMinutes: 60 } })} />);
    expect(screen.queryByTestId("pipeline-checks-count")).toBeNull();
  });
});

describe("fixing failed checks", () => {
  beforeEach(() => { sessionStore.sessions = [{ id: "author", cwd: "/repo/.worktrees/433" }]; });
  const C9 = "9c04be1".padEnd(40, "0");
  const CHANGED = [".github/actions/a.yml", ".github/workflows/ci.yml"].map((path) => ({ path, status: "M", additions: 3, deletions: 1 }));
  const failing = [check("build", "success"), check("e2e", "failure", { url: RUN(5), actions: { runId: 90, jobId: 5 } })];
  const base = { round: 2, maxRounds: 3, commit: C1, checks: ["e2e"], history: [{ round: 1, commit: C1, checks: ["e2e"], pushed: C9, outcome: "failed", summary: "Keep focus when the month changes" }] };
  const run = (ciFix: object, patch: Partial<IssuePipeline> = {}) => waiting(failing, ["build", "e2e"], { fixChecks: true, ciFix: { ...base, ...ciFix }, ...patch });
  const stopped = (stop: object, ciFix: object = {}) => run({ stop: { kind: "limit", text: "Still failing after 3 CI fixes: e2e.", at: "2026-12-22T10:00:00Z", ...stop }, ...ciFix }, { state: "needsYou", reason: { kind: "checksFailed", names: ["e2e"] }, note: "Still failing after 3 CI fixes: e2e." });
  const buttons = () => screen.getAllByRole("button").map((button) => button.textContent).filter((text) => /fix|push|Re-run|Send|Review the/i.test(text ?? ""));

  it("shows a fix at work, the rounds before it, and how to stop it", async () => {
    invoke.mockImplementation(async (_command: string, args: object) => ({ ...run({}), ...args }));
    render(<IssuePipelinePanel pipeline={run({ phase: "fixing" }, { state: "working", answered: { kind: "checksFailed" }, note: "CI fix 2 of 3: the author session is fixing e2e on 1111111." })} />);
    expect(screen.getByText("Fixing CI · 2 of 3")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Stages" }).textContent).toContain("Mergefixing CI, round 2 of 3");
    expect(screen.getByTestId("pipeline-ci-fixes").textContent).toBe("CI fixes2 of 3 used1Keep focus when the month changesStill failing2For e2eIn progress");
    // The author has it: nothing to send, to allow or to run again, but the list of checks stays.
    expect(rows("Required")).toHaveLength(2);
    expect(buttons()).toEqual(["Stop fixing CI"]);
    fireEvent.click(screen.getByRole("button", { name: "Stop fixing CI" }));
    expect(await screen.findByText("Fixing CI is stopped.")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("issue_pipeline_act", { id: "p1", action: "stopCiFix" });
  });

  // What the engine sends, by phase: a round is counted when it is sent, and the old stop stays beside `allowed`.
  it.each([
    ["rerun", "running checks again", {}],
    ["reading", "fixing CI", {}],
    ["authorBusy", "waiting for the author", {}],
    ["authorBusy", "waiting for the author", { allowed: true, stop: { kind: "limit", text: "Still failing.", at: "2026-12-22T10:00:00Z", actions: ["allowCiFix"] } }],
  ])("can be stopped and says what it does before a fix is sent: %s", (phase, detail, ciFix) => {
    render(<IssuePipelinePanel pipeline={run({ round: 1, phase, ...ciFix }, { note: "What the engine is doing about the checks." })} />);
    expect(screen.getByRole("list", { name: "Stages" }).textContent).toMatch(new RegExp(`Merge${detail}$`));
    expect(screen.getByText("What the engine is doing about the checks.")).toBeTruthy();
    expect(buttons()).toEqual(["Stop fixing CI"]);
  });

  it("stops only the next fix once one is pushed, and offers that no more with the switch off", async () => {
    const reviewing = (fixChecks: boolean) => run({ phase: "waiting" }, { stage: "review", state: "working", fixChecks });
    invoke.mockImplementation(async () => reviewing(false));
    const view = render(<IssuePipelinePanel pipeline={reviewing(true)} />);
    expect(screen.getByRole("list", { name: "Stages" }).textContent).toContain("ReviewCI fix 2");
    fireEvent.click(screen.getByRole("button", { name: "Stop fixing CI" }));
    expect(await screen.findByText("No further CI fix is started. The one already pushed goes on.")).toBeTruthy();
    view.rerender(<IssuePipelinePanel pipeline={reviewing(false)} />);
    expect(buttons()).toEqual([]);
  });

  it("calls a fix in progress while the author works on a person's answer", () => {
    render(<IssuePipelinePanel pipeline={run({ history: [{ round: 2, commit: C1, checks: ["e2e"] }] }, { state: "working", answered: { kind: "checksFailed" }, note: "Answered; waiting for the author session to report." })} />);
    expect(screen.getByTestId("pipeline-ci-fixes").textContent).toBe("CI fixes2 of 3 used2For e2eIn progress");
  });

  it.each([
    ["one more fix first", { actions: ["allowCiFix"] }, {}, ["Allow one more fix", "Re-run check"]],
    ["a push of one commit, then a fix", { kind: "stopped", commit: C9, actions: ["pushCiFix", "allowCiFix"] }, {}, ["Push and review 9c04be1", "Allow one more fix", "Review the change", "Re-run check"]],
    ["running it again before a fix where the code may not be at fault", { kind: "unreadable", actions: ["allowCiFix"] }, {}, ["Re-run check", "Allow one more fix"]],
    ["no action it does not know, and no push without a commit", { kind: "somethingNewer", actions: ["somethingNewer", "pushCiFix", "approveCiFix"] }, {}, ["Re-run check"]],
    ["nothing to press twice once one more is allowed", { actions: ["allowCiFix"] }, { allowed: true }, ["Re-run check"]],
  ])("offers what the engine lists for a stop: %s", (_, stop, ciFix, expected) => {
    render(<IssuePipelinePanel pipeline={stopped(stop, ciFix)} />);
    expect(screen.getByTestId("pipeline-check-failed").textContent).toBe(`Still failing after 3 CI fixes: e2e. Nothing is merged.${"allowed" in ciFix ? " One more fix starts as soon as the author session is free." : ""}`);
    // Never the uncounted way to the author beside them.
    expect(buttons()).toEqual(expected);
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("says why a push was refused beside its button, once", async () => {
    const refusal = "An agent is at work in the author's checkout.";
    invoke.mockImplementation(async (command: string, args: { action?: string }) => { if (args?.action === "pushCiFix") throw refusal; return command === "changes_between" ? CHANGED : stopped({}); });
    render(<IssuePipelinePanel pipeline={stopped({ kind: "failed", commit: C9, actions: ["pushCiFix"] })} />);
    fireEvent.click(screen.getByRole("button", { name: "Push and review 9c04be1" }));
    const alert = await screen.findByText(refusal);
    expect(alert.parentElement!.contains(screen.getByTestId("pipeline-check-failed"))).toBe(true);
  });

  it("asks before it pushes past the guard, and pushes exactly the commit it names", async () => {
    const guarded = stopped({ kind: "protected", text: "CI fix 2 changes deploy configuration (.github/workflows/ci.yml), which this project leaves to a person. Commit 9c04be1 was not pushed.", commit: C9, actions: ["approveCiFix"] });
    const pushed = { ...guarded, stage: "review" as const, state: "working" as const, ciFix: { ...guarded.ciFix!, stop: undefined, phase: "waiting" } };
    invoke.mockImplementation(async (command: string, args?: { action?: string }) => command === "changes_between" ? CHANGED : args?.action === "approveCiFix" ? pushed : guarded);
    render(<IssuePipelinePanel pipeline={guarded} />);
    const approve = screen.getByRole("button", { name: "Approve and push 9c04be1" });
    const acts = () => invoke.mock.calls.filter(([command, args]) => command === "issue_pipeline_act" && (args as { action: string }).action !== "refresh").map(([, args]) => args);
    // Looking comes first; nobody has to push to see it.
    await waitFor(() => expect(approve).toHaveProperty("disabled", false));
    expect(buttons()).toEqual(["Review the change", "Approve and push 9c04be1", "Re-run check"]);
    fireEvent.click(approve);
    await waitFor(() => expect(pendingConfirm()?.request.title).toBe("Push commit 9c04be1?"));
    expect(pendingConfirm()!.request.body).toContain("Workflow changes run on GitHub as soon as they are pushed.");
    await act(async () => answerConfirm(pendingConfirm()!.id, "cancel"));
    fireEvent.click(approve);
    await waitFor(() => expect(pendingConfirm()).toBeTruthy());
    await act(async () => answerConfirm(pendingConfirm()!.id, "alternative"));
    expect(acts()).toEqual([]);
    // Everything since the commit that failed, as the guard read it, on the file the guard named.
    expect(getEditors().editors.at(-1)).toMatchObject({ sessionId: "author", root: "/repo/.worktrees/433", rel: ".github/workflows/ci.yml", kind: "diff", diff: { stack: true, scope: "turn", range: { base: C1, head: C9 }, turnLabel: "Not pushed 9c04be1" } });
    fireEvent.click(approve);
    await waitFor(() => expect(pendingConfirm()).toBeTruthy());
    await act(async () => answerConfirm(pendingConfirm()!.id, "action"));
    await waitFor(() => expect(acts()).toEqual([{ id: "p1", action: "approveCiFix", commit: C9 }]));
    expect(await screen.findByText("Commit 9c04be1 was pushed and is being reviewed.")).toBeTruthy();
  });

  it.each([
    ["cannot be read", async () => { throw new Error("bad object 9c04be1"); }, "bad object 9c04be1"],
    ["holds nothing", async () => [], "it holds no changes."],
  ])("lets nobody approve a commit whose change %s", async (_, read, why) => {
    const guarded = stopped({ kind: "protected", text: "CI fix 2 changes deploy configuration.", commit: C9, actions: ["approveCiFix"] });
    invoke.mockImplementation(async (command: string) => command === "changes_between" ? read() : guarded);
    render(<IssuePipelinePanel pipeline={guarded} />);
    expect((await screen.findByTestId("pipeline-change-unread")).textContent).toBe(`What commit 9c04be1 changes cannot be shown: ${why} It cannot be approved unseen.`);
    for (const name of ["Review the change", "Approve and push 9c04be1"]) expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
  });

  it("keeps the manual way while fixing is off, and turns fixing on for this run", async () => {
    const off = waiting(failing, ["build", "e2e"], { state: "needsYou", reason: { kind: "checksFailed", names: ["e2e"] } });
    invoke.mockImplementation(async () => ({ ...off, fixChecks: true }));
    // An engine that cannot fix checks sends no such setting: "absent" is not "off", and nothing is offered.
    const { unmount } = render(<IssuePipelinePanel pipeline={off} />);
    expect(screen.queryByRole("switch", { name: "Fix failed checks" })).toBeNull();
    expect(buttons()).toEqual(["Send the failure to the author", "Re-run check"]);
    unmount();
    sessionStore.projects = [{ path: "/repo", name: "Widgets", issuePipeline: settings({ fixChecks: { enabled: false, maxRounds: 3, rerunFirst: true } }) }];
    render(<IssuePipelinePanel pipeline={off} />);
    expect(buttons()).toEqual(["Send the failure to the author", "Re-run check"]);
    expect(screen.queryByTestId("pipeline-ci-fixes")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Fix failed checks" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_set_fix_checks", { id: "p1", value: true }));
  });

  it("offers none of its actions for a run that carries no record of a fix, whatever state it is in", () => {
    for (const state of ["working", "waiting", "readyToMerge", "needsYou", "stopped", "merged"] as const) {
      const { unmount } = render(<IssuePipelinePanel pipeline={waiting(failing, ["build", "e2e"], { state, reason: { kind: "checksFailed", names: ["e2e"] } })} />);
      expect(buttons().filter((text) => /one more fix|Approve and push|Push and review|Stop fixing/.test(text ?? ""))).toEqual([]);
      unmount();
    }
  });

  it("falls back to project maxRounds when ciFix.maxRounds is 0 and omits pushed notice on push failure", async () => {
    sessionStore.projects = [{ path: "/repo", name: "Widgets", issuePipeline: settings({ fixChecks: { enabled: true, maxRounds: 4, rerunFirst: true } }) }];
    const stillStopped = stopped({ kind: "failed", text: "CI fix 1 could not be pushed: remote rejected. Commit 9c04be1 was not pushed.", commit: C9, actions: ["pushCiFix"] });
    const zeroLimit = { ...stillStopped, ciFix: { ...stillStopped.ciFix!, maxRounds: 0 } };
    invoke.mockImplementation(async (command: string) => command === "changes_between" ? CHANGED : stillStopped);
    render(<IssuePipelinePanel pipeline={zeroLimit} />);
    expect(screen.getByText("Up to 4 fixes for this pull request. Each uses the author's and the reviewer's agent.")).toBeTruthy();
    expect(screen.getByTestId("pipeline-ci-fixes").textContent).toContain("2 of 4 used");
    fireEvent.click(screen.getByRole("button", { name: "Push and review 9c04be1" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_act", { id: "p1", action: "pushCiFix", commit: C9 }));
    expect(screen.queryByText(/was pushed and is being reviewed/)).toBeNull();
  });
});

describe("bug reproduction gate (#42) and feature plan approval (#43)", () => {
  it("renders the calm bug reproduction status block with quiet rail and folded failing test", () => {
    render(
      <IssuePipelinePanel
        pipeline={pipeline({
          issueKind: "bug",
          stage: "work",
          state: "working",
          reason: null,
          pr: null,
          verdict: null,
          round: 0,
          note: "Reproduced the bug. Now changing the code.",
          reproduction: {
            reproLocation: "src/tabs.test.ts:42",
            reproSummary: "Opening an empty tab throws TypeError.",
            reproOutput: "TypeError: Cannot read properties of undefined",
          },
        })}
      />,
    );
    const panel = within(screen.getByTestId("issue-pipeline"));
    expect(panel.getAllByText("Fixing").length).toBeGreaterThanOrEqual(2);
    expect(panel.getByText("Reproduced the bug. Now changing the code.")).toBeTruthy();
    fireEvent.click(panel.getByRole("button", { name: "Open session" }));
    expect(selectSession).toHaveBeenCalledWith("author");

    const stages = within(panel.getByRole("list", { name: "Stages" })).getAllByRole("listitem").map((item) => item.textContent?.replace(/\s+/g, " ").trim());
    expect(stages).toEqual(["✓ Reproduced", "Fixing", "Pull request", "Review", "Merge"]);

    const toggle = panel.getByRole("button", { name: /See the failing test/ });
    expect(toggle.textContent).toContain("src/tabs.test.ts:42");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.getByText("Opening an empty tab throws TypeError.")).toBeTruthy();
    expect(panel.getByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
  });

  it("renders the feature plan approval amber block and wires approve and request-changes actions", async () => {
    render(
      <IssuePipelinePanel
        pipeline={pipeline({
          issueKind: "feature",
          stage: "plan",
          state: "needsYou",
          reason: { kind: "planApproval" },
          pr: null,
          verdict: null,
          round: 0,
          note: "No branch has been started yet.",
          plan: {
            planSteps: ["Add triage toggle to project settings", "Pause feature runs until approved"],
            planFiles: ["src/lib/issuePipeline.ts", "src/components/issues/IssuePipelinePanel.tsx"],
            planNote: "Wire format stays additive.",
          },
        })}
      />,
    );
    const block = screen.getByTestId("pipeline-plan-approval");
    expect(block.className).toContain("tx-needs-you");
    const panel = within(block);
    expect(panel.getByText("Plan needs you")).toBeTruthy();
    expect(panel.getByText("No branch has been started yet.")).toBeTruthy();
    const stages = within(panel.getByRole("list", { name: "Stages" })).getAllByRole("listitem").map((item) => item.textContent?.replace(/\s+/g, " ").trim());
    expect(stages).toEqual(["Plan", "Work", "Pull request", "Review", "Merge"]);
    expect(panel.getByText("Add triage toggle to project settings")).toBeTruthy();
    expect(panel.getByText("Pause feature runs until approved")).toBeTruthy();
    expect(panel.getByText("src/lib/issuePipeline.ts")).toBeTruthy();

    fireEvent.click(panel.getByRole("button", { name: "Approve plan" }));
    await waitFor(() => expect(acts()).toEqual([["issue_pipeline_act", { id: "p1", action: "approvePlan" }]]));

    invoke.mockClear();
    fireEvent.click(panel.getByRole("button", { name: "Ask for changes" }));
    const box = panel.getByLabelText("What should change in the plan?");
    fireEvent.change(box, { target: { value: "Include a migration test." } });
    fireEvent.click(panel.getByRole("button", { name: "Send feedback" }));
    await waitFor(() =>
      expect(acts()).toEqual([
        ["issue_pipeline_act", { id: "p1", action: "requestPlanChanges", feedback: "Include a migration test." }],
      ]),
    );
  });
});
