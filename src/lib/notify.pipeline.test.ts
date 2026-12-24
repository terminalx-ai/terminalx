import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";

/** Autopilot's notices: a run that stops, and a pull request ready for a person to merge. */
const mocks = vi.hoisted(() => ({ list: vi.fn(), listeners: new Map<string, (event: { payload: unknown }) => void>(), badge: vi.fn(async (_count?: number) => undefined) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async (command: string) => (command === "issue_pipelines_list" ? mocks.list() : [])), convertFileSrc: (path: string) => path, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => { mocks.listeners.set(event, handler); return () => undefined; }) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: mocks.badge }) }));

const C1 = "1".repeat(40);
const C2 = "2".repeat(40);
const pipeline = (state: IssuePipeline["state"], patch: Partial<IssuePipeline> = {}): IssuePipeline => ({
  id: "p1", projectPath: "/orchard-api", issue: { provider: "github", id: "389", identifier: "#389", title: "Add the workspace roles table", url: "https://github.com/orchard/api/issues/389" },
  branch: "workspace-roles", author: { sessionId: "author", tabId: "t1" }, autoMerge: false, stopped: false, stage: "merge", state, note: `Note for ${state}.`,
  round: 1, maxRounds: 3, reviewCommit: C1, securityAreas: [], events: [], created: "2026-12-01T10:00:00Z", modified: "2026-12-01T10:00:00Z", ...patch,
});

async function boot(listed: IssuePipeline[]) {
  vi.resetModules();
  mocks.listeners.clear();
  mocks.list.mockResolvedValue(listed);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const notify = await import("./notify");
  const issues = await import("./issuePipeline");
  const { renderHook, act } = await import("@testing-library/react");
  const { setPrefs } = await import("./prefs");
  setPrefs({ sounds: false });
  const shown = renderHook(() => notify.useNotices());
  await issues.bootIssuePipelines();
  const say = (value: IssuePipeline) => act(() => issues.upsertPipeline(value));
  const titles = () => shown.result.current.map((notice) => notice.title);
  return { notify, issues, say, titles, setPrefs, shown };
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("a pull request ready to merge", () => {
  it("is announced when a run gets there, not when it already was at launch", async () => {
    const { say, titles, shown } = await boot([pipeline("readyToMerge")]);
    expect(titles()).toEqual([]);
    say(pipeline("readyToMerge", { note: "The same, said again." }));
    // GitHub works the merge out again after its base moved: the same commit is not news.
    say(pipeline("waiting"));
    say(pipeline("readyToMerge"));
    expect(titles()).toEqual([]);
    say(pipeline("working", { stage: "review", reviewCommit: C2 }));
    say(pipeline("readyToMerge", { reviewCommit: C2 }));
    expect(titles()).toEqual(["#389 is ready to merge"]);
    expect(shown.result.current[0]).toMatchObject({ sessionId: "author", tabId: "t1", kind: "waiting", body: "Note for readyToMerge." });
  });

  it("has its own switch, on by default, which leaves a stop's notice alone", async () => {
    const { say, titles, setPrefs } = await boot([pipeline("working")]);
    expect((await import("./prefs")).getPrefs().readyToMergeNotifications).toBe(true);
    setPrefs({ readyToMergeNotifications: false });
    say(pipeline("readyToMerge"));
    expect(titles()).toEqual([]);
    say(pipeline("needsYou", { reason: { kind: "checksFailed" } }));
    expect(titles()).toEqual(["#389 needs you"]);
  });

  it("is said again once something stopped the run in between", async () => {
    const { say, titles } = await boot([pipeline("working")]);
    say(pipeline("readyToMerge"));
    say(pipeline("needsYou", { reason: { kind: "checksFailed" } }));
    say(pipeline("readyToMerge"));
    expect(titles()).toEqual(["#389 is ready to merge"]);
  });

  it("says nothing of a merge, a stop by a person, or a closed pull request", async () => {
    const { say, titles } = await boot([pipeline("working")]);
    say(pipeline("merged"));
    say(pipeline("stopped"));
    say(pipeline("needsYou", { reason: { kind: "pullRequestClosed" } }));
    expect(titles()).toEqual([]);
  });
});

it("counts a session on the dock badge while its run waits for a person", async () => {
  const { notify, say } = await boot([pipeline("working")]);
  const { upsertSession } = await import("./sessions");
  upsertSession({ id: "author", projectPath: "/orchard-api", cwd: "/orchard-api", worktreeRemoved: false, title: "Add the workspace roles table", created: "x", modified: "x", archived: false, pinned: false, activeTab: "t1",
    tabs: [{ id: "t1", harness: "claude", model: "", permissionMode: "auto", status: "idle", created: "x", modified: "x" }] });
  notify.startNotifications();
  expect(mocks.badge).toHaveBeenLastCalledWith(undefined);
  say(pipeline("readyToMerge"));
  expect(mocks.badge).toHaveBeenLastCalledWith(1);
  say(pipeline("merged"));
  expect(mocks.badge).toHaveBeenLastCalledWith(undefined);
});

describe("an Autopilot run on a paired machine", () => {
  const there = (state: IssuePipeline["state"], patch: Partial<IssuePipeline> = {}) => pipeline(state, { projectPath: "machine:m1:P1", author: { sessionId: "machine:m1:P1:author", tabId: "t1" }, ...patch });

  it("says that it was merged, once, and where", async () => {
    const { notify, shown } = await boot([]);
    const { act } = await import("@testing-library/react");
    act(() => {
      notify.noteMachinePipeline(there("merged"), there("waiting"), "build-box");
      notify.noteMachinePipeline(there("merged"), there("merged"), "build-box");
    });
    expect(shown.result.current).toHaveLength(1);
    expect(shown.result.current[0]).toMatchObject({ kind: "done", title: "#389 was merged", body: "Add the workspace roles table (build-box)", sessionId: "machine:m1:P1:author" });
  });

  it("says that it needs somebody, and nothing while it goes on", async () => {
    const { notify, titles, shown } = await boot([]);
    const { act } = await import("@testing-library/react");
    act(() => notify.noteMachinePipeline(there("waiting"), there("working"), "build-box"));
    expect(titles()).toEqual([]);
    act(() => notify.noteMachinePipeline(there("needsYou"), there("waiting"), "build-box"));
    expect(titles()).toEqual(["#389 needs you"]);
    expect(shown.result.current[0]!.body).toBe("Note for needsYou. (build-box)");
  });
});
