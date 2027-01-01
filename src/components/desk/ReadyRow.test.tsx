import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { PullRequest } from "@/lib/api";
import type { ReadyThing } from "@/lib/desk";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const { ReadyRow } = await import("./ReadyRow");

const HEAD = "def56789aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const pr = (extra: Partial<PullRequest> = {}): PullRequest => ({
  number: 7, title: "Coupons", url: "https://github.com/acme/shop/pull/7", state: "OPEN", isDraft: false, base: "main", head: "coupons", headSha: HEAD, additions: 8, deletions: 1, mergeable: "MERGEABLE", mergeState: "CLEAN",
  reviewDecision: null, checks: [{ name: "test", state: "success" }], requiredChecks: ["test"], body: "", author: "octo", ...extra,
} as PullRequest);
const session = { id: "s", title: "Coupon codes", projectPath: "/shop", cwd: "/shop/wt", branch: "coupons", worktreeName: "coupons", worktreeRemoved: false, archived: false, created: "", modified: "",
  tabs: [{ id: "t", harness: "claude", status: "completed", model: "", permissionMode: "default", created: "", modified: "" }],
  rowStatus: { tabs: [{ status: "completed" }], branch: "coupons", branchStatus: { branch: "coupons", checked: true, headMatches: true, pr: { number: 7, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false } } } };
const thing = (change: object = {}) => ({ id: "s", at: Date.now(), view: null, session: { ...session, ...change } }) as unknown as ReadyThing;
const context = { now: Date.now(), botName: () => null, projectName: () => "shop", machineOf: () => null, placeName: () => "Cloud", summaryOf: () => ({ sessionId: "s", tabId: "t", lastPrompt: null, lastReply: "It all works.", waitingOn: null, updatedAt: "" }) };
let pull = pr();
let stack: unknown = null;
let runs: unknown[] = [];
const merges = () => mocks.invoke.mock.calls.filter(([command]) => command === "pr_merge").map(([, args]) => args);
const show = async (entry = thing()) => { await act(async () => { render(<TooltipProvider><ul><ReadyRow thing={entry} context={context} /></ul></TooltipProvider>); }); };

beforeEach(() => {
  pull = pr(); stack = null; runs = [];
  mocks.invoke.mockReset().mockImplementation(async (name: string) => {
    switch (name) {
      case "pr_list": return [pull];
      case "pr_associations": return [{ url: pull.url, number: 7, head: "coupons", scope: { kind: "local", cwd: "/shop/wt" } }];
      case "pr_stack": if (stack instanceof Error) throw stack; return stack;
      case "verify_pr_list_runs": return runs;
      default: return null;
    }
  });
});
afterEach(cleanup);

it("asks before it merges, and merges the commit it showed", async () => {
  await show();
  fireEvent.click(await screen.findByRole("button", { name: "Merge Coupon codes" }));
  const dialog = within(await screen.findByTestId("merge-dialog"));
  expect(merges()).toEqual([]);
  await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Squash and merge" })); });
  await screen.findByText("Merged #7");
  expect(merges()).toEqual([expect.objectContaining({ method: "squash", headSha: HEAD })]);
});

it("offers no merge where the pull request's own gate would refuse one", async () => {
  for (const [change, said] of [[{ mergeable: "CONFLICTING" }, "Has conflicts"], [{ reviewDecision: "REVIEW_REQUIRED" }, "Blocked"], [{ checks: [{ name: "test", state: "failure" }] }, "1 check failed"], [{ isDraft: true }, "Draft"]] as [Partial<PullRequest>, string][]) {
    pull = pr(change);
    await show();
    expect(await screen.findByText(said)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Merge/ })).toBeNull();
    cleanup();
  }
});

it("leaves a stack and a merge queue to the place that shows them", async () => {
  stack = { rootBase: "main", currentNumber: 7, nextOpenNumber: 6, source: "github", stackUrl: null, items: [{ number: 6, state: "OPEN" }, { number: 7, state: "OPEN" }] };
  await show();
  expect(await screen.findByText("Part of a stack")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Merge/ })).toBeNull();
  cleanup();
  stack = null;
  pull = pr({ mergeQueueEnabled: true });
  await show();
  expect(await screen.findByText("Merges through a queue")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Merge/ })).toBeNull();
});

it("offers no merge while it cannot be read whether others build on it", async () => {
  stack = new Error("rate limited");
  await show();
  expect(await screen.findByText("Whether it is part of a stack could not be read")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Merge/ })).toBeNull();
});

it("words what the agent says as the agent's, and what is not proved as not proved", async () => {
  await show();
  expect(await screen.findByText("Claude says: It all works.")).toBeTruthy();
  expect(screen.getByText("Not proved yet")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Prove it: Coupon codes" })).toBeTruthy();
});

it("offers to prove again after a proof of an older commit, and not after one of the newest", async () => {
  const run = (headSha: string) => ({ runId: "v", repoSlug: "acme/shop", prNumber: 7, branch: "coupons", headSha, targetRuntime: "localHost", state: "passed", createdAt: "2026-12-30T10:00:00Z", updatedAt: "", totalSteps: 2, passedSteps: 2, failedSteps: 0 });
  runs = [run("abc1234")];
  await show();
  expect(await screen.findByText(/Proof is out of date/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Prove again: Coupon codes" })).toBeTruthy();
  cleanup();
  runs = [run(HEAD)];
  await show();
  expect(await screen.findByText(/^Proved at def5678/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Prove/ })).toBeNull();
});

it("says what it knows and offers no merge while GitHub cannot be read", async () => {
  mocks.invoke.mockImplementation(async (name: string) => { if (name.startsWith("pr_")) throw "no network"; return name === "verify_pr_list_runs" ? [] : null; });
  await show();
  await waitFor(() => expect(screen.getByText(/GitHub could not be read just now/)).toBeTruthy());
  expect(screen.getByText("Checks passed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Merge/ })).toBeNull();
});

it("asks GitHub nothing for a chat on another computer", async () => {
  await show(thing({ kind: "machine", machineId: "m", machineName: "build-01", connected: true }));
  expect(mocks.invoke.mock.calls.filter(([command]) => String(command).startsWith("pr_"))).toEqual([]);
  expect(screen.getByText("Checks passed")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Review Coupon codes" })).toBeTruthy();
});

it("sets finished work aside until tomorrow, and not what wants the person now", async () => {
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Set Coupon codes aside until tomorrow" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("set_session_set_aside", expect.objectContaining({ sessionId: "s", aside: true, until: expect.any(String) })));
  cleanup();
  const failing = { ...session.rowStatus, branchStatus: { ...session.rowStatus.branchStatus, pr: { ...session.rowStatus.branchStatus.pr, checks: "FAILURE" } } };
  await show(thing({ rowStatus: failing }));
  expect(screen.queryByRole("button", { name: /aside until/ })).toBeNull();
});

/** Presses Merge on the row and says yes in the dialog. */
const mergeIt = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Merge Coupon codes" }));
  const yes = within(await screen.findByTestId("merge-dialog")).getByRole("button", { name: "Squash and merge" });
  await waitFor(() => expect(yes.getAttribute("aria-disabled")).toBeNull());
  await act(async () => { fireEvent.click(yes); });
};

it("says that it is merged when GitHub merged it though the answer was lost, and that it is not while GitHub says so", async () => {
  const usual = mocks.invoke.getMockImplementation()!;
  let lands = false;
  mocks.invoke.mockImplementation(async (name: string, args: unknown) => {
    if (name !== "pr_merge") return usual(name, args);
    if (lands) pull = pr({ state: "MERGED" });
    throw "The connection was closed";
  });
  await show();
  await mergeIt();
  expect((await screen.findByRole("alert")).textContent).toContain("Not merged: The connection was closed");
  // Read again, and still open: the failure stands.
  await act(async () => {});
  expect(screen.getByRole("alert")).toBeTruthy();
  lands = true;
  await mergeIt();
  expect(await screen.findByText("Merged #7")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(merges()).toHaveLength(2);
});

it("says first that the last turn failed, beside what the work holds", async () => {
  await show(thing({ tabs: [{ ...session.tabs[0], turnFailed: true }], rowStatus: { ...session.rowStatus, tabs: [{ status: "completed", activity: "turn_failed" }] } }));
  await screen.findByRole("button", { name: "Merge Coupon codes" });
  const facts = [...screen.getByTestId("desk-facts").children].map((fact) => fact.textContent);
  expect(facts[0]).toBe("Last turn failed");
  expect(facts.length).toBeGreaterThan(1);
});
