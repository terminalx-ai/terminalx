import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prs: vi.fn(async (): Promise<{ rows: object[]; error: string | null }> => ({ rows: [], error: null })), stack: vi.fn(async () => null), runs: vi.fn(async (): Promise<object[]> => []) }));
vi.mock("@/lib/sessionPrs", async (real) => ({ ...(await real<typeof import("@/lib/sessionPrs")>()), sessionPrs: mocks.prs }));
vi.mock("@/lib/gitSource", () => ({ localGitSource: () => ({ errorMessage: String, prStack: mocks.stack }) }));
vi.mock("@/lib/verifyPr", async (real) => ({ ...(await real<typeof import("@/lib/verifyPr")>()), verifyPr: { listRuns: mocks.runs, status: vi.fn(async () => null) } }));

const { useInSight, useReadyWork } = await import("./useReadyWork");
const session = { id: "s", cwd: "/shop/wt", branch: "coupons" };
const pass = (seconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });

beforeEach(() => { vi.useFakeTimers(); for (const mock of [mocks.prs, mocks.stack, mocks.runs]) mock.mockReset(); mocks.prs.mockResolvedValue({ rows: [], error: null }); mocks.runs.mockResolvedValue([]); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("asks nothing for a row out of sight, and on its return only when what it knew is old", async () => {
  const { rerender } = renderHook(({ seen }) => useReadyWork(session, { seen }), { initialProps: { seen: false } });
  await pass(300);
  expect(mocks.prs).not.toHaveBeenCalled();
  rerender({ seen: true });
  await pass(1);
  expect(mocks.prs).toHaveBeenCalledTimes(1);
  rerender({ seen: false });
  await pass(20);
  rerender({ seen: true });
  await pass(1);
  expect(mocks.prs).toHaveBeenCalledTimes(1);
  await pass(60);
  expect(mocks.prs).toHaveBeenCalledTimes(2);
  rerender({ seen: false });
  await pass(300);
  expect(mocks.prs).toHaveBeenCalledTimes(2);
  rerender({ seen: true });
  await pass(1);
  expect(mocks.prs).toHaveBeenCalledTimes(3);
});

it("asks about a row far down the list once in five minutes, and at once when something was done there", async () => {
  const { result } = renderHook(() => useReadyWork(session, { further: true }));
  await pass(290);
  expect(mocks.prs).toHaveBeenCalledTimes(1);
  await pass(15);
  expect(mocks.prs).toHaveBeenCalledTimes(2);
  await act(async () => { result.current.again(); });
  expect(mocks.prs).toHaveBeenCalledTimes(3);
});

it("follows a proof on this computer closely without asking GitHub any more often for it, nor for the stack of the same commit", async () => {
  const pr = { number: 7, state: "OPEN", head: "coupons", headSha: "abc", url: "https://github.com/acme/shop/pull/7", checks: [] };
  mocks.prs.mockResolvedValue({ rows: [{ current: true, pr }], error: null });
  mocks.runs.mockResolvedValue([{ runId: "r", state: "running", createdAt: "2026-12-20T00:00:00Z", headSha: "abc" }]);
  const { result } = renderHook(() => useReadyWork(session));
  await pass(1);
  expect(result.current.proof.state).toBe("running");
  await pass(182);
  expect(mocks.runs.mock.calls.length).toBeGreaterThan(15);
  expect(mocks.prs.mock.calls.length).toBeLessThanOrEqual(4);
  expect(mocks.stack).toHaveBeenCalledTimes(1);
});

it("is in sight only while the page says so", () => {
  let tell: (entries: { isIntersecting: boolean }[]) => void = () => {};
  vi.stubGlobal("IntersectionObserver", class { constructor(done: typeof tell) { tell = done; } observe() {} disconnect() {} });
  const row = document.createElement("li");
  const { result } = renderHook(() => useInSight(row));
  expect(result.current).toBe(false);
  act(() => tell([{ isIntersecting: true }]));
  expect(result.current).toBe(true);
  act(() => tell([{ isIntersecting: false }]));
  expect(result.current).toBe(false);
});

/** The window goes out of sight, or comes back. */
const look = (state: "hidden" | "visible") => act(async () => { vi.spyOn(document, "visibilityState", "get").mockReturnValue(state); document.dispatchEvent(new Event("visibilitychange")); });

it("reads at once when the window is seen again, and takes nothing from before for new until then", async () => {
  const { result } = renderHook(() => useReadyWork(session, { further: true }));
  await pass(1);
  expect(result.current.fresh).toBe(true);
  await look("hidden");
  await pass(120);
  expect(mocks.prs).toHaveBeenCalledTimes(1);
  let arrive = () => {};
  mocks.prs.mockImplementationOnce(() => new Promise((resolve) => { arrive = () => resolve({ rows: [], error: null }); }));
  await look("visible");
  expect(mocks.prs).toHaveBeenCalledTimes(2);
  expect(result.current.fresh).toBe(false);
  await act(async () => arrive());
  expect(result.current.fresh).toBe(true);
  vi.restoreAllMocks();
});

it("reads again before somebody may say yes to a merge, and keeps that as new as the panel does", async () => {
  const { result, rerender } = renderHook(({ asking }) => useReadyWork(session, { further: true, asking }), { initialProps: { asking: false } });
  await pass(100);
  expect(result.current.current()).toBe(false);
  let arrive = () => {};
  mocks.prs.mockImplementationOnce(() => new Promise((resolve) => { arrive = () => resolve({ rows: [], error: null }); }));
  await act(async () => rerender({ asking: true }));
  expect(mocks.prs).toHaveBeenCalledTimes(2);
  expect(result.current.fresh).toBe(false);
  await act(async () => arrive());
  expect([result.current.fresh, result.current.current()]).toEqual([true, true]);
  await pass(31);
  expect(mocks.prs).toHaveBeenCalledTimes(3);
});

it("checks the stack before merging even if the pull request alone was just refreshed", async () => {
  const pr = { number: 7, state: "OPEN", head: "coupons", headSha: "abc", url: "https://github.com/acme/shop/pull/7", checks: [] };
  mocks.prs.mockResolvedValue({ rows: [{ current: true, pr }], error: null });
  const { result, rerender } = renderHook(({ asking }) => useReadyWork(session, { asking }), { initialProps: { asking: false } });
  await pass(1);
  await pass(60);
  expect(mocks.stack).toHaveBeenCalledTimes(1);
  expect(result.current.current()).toBe(false);
  rerender({ asking: true });
  await pass(1);
  expect(mocks.stack).toHaveBeenCalledTimes(2);
  expect(result.current.current()).toBe(true);
});

it("does not mark an older snapshot current when a background refresh is cancelled before committing", async () => {
  const pr = { number: 7, state: "OPEN", head: "coupons", headSha: "abc", url: "https://github.com/acme/shop/pull/7", checks: [] };
  mocks.prs.mockResolvedValue({ rows: [{ current: true, pr }], error: null });
  const { result, rerender } = renderHook(({ asking }) => useReadyWork(session, { asking }), { initialProps: { asking: false } });
  await pass(1);
  expect(result.current.stacked).toBe(false);
  // Second poll returns a stacked PR, but pauses while fetching proof runs.
  mocks.stack.mockResolvedValue({ items: [{ state: "OPEN" }, { state: "OPEN" }] } as never);
  let resolveRuns: (rows: object[]) => void = () => {};
  mocks.runs.mockImplementationOnce(() => new Promise((resolve) => { resolveRuns = resolve; }));
  await pass(60);
  // User opens the merge dialog before the background read commits.
  await act(async () => { rerender({ asking: true }); });
  await act(async () => { resolveRuns([]); });
  await pass(1);
  expect(result.current.stacked).toBe(true);
  expect(result.current.current()).toBe(true);
});

it("rechecks the stack when the pull request base changes without a new commit, and marks a lower-merged stack needing rebase as stacked", async () => {
  let base = "main";
  const pr = () => ({ number: 7, state: "OPEN", base, head: "coupons", headSha: "abc", url: "https://github.com/acme/shop/pull/7", checks: [] });
  mocks.prs.mockImplementation(async () => ({ rows: [{ current: true, pr: pr() }], error: null }));
  mocks.stack.mockResolvedValueOnce(null);
  const { result } = renderHook(() => useReadyWork(session));
  await pass(1);
  expect(result.current.stacked).toBe(false);
  expect(mocks.stack).toHaveBeenCalledTimes(1);

  base = "feat-lower";
  mocks.stack.mockResolvedValueOnce({
    items: [
      { number: 6, state: "MERGED", isCurrent: false, needsRebase: false },
      { number: 7, state: "OPEN", isCurrent: true, needsRebase: true },
    ],
  } as never);
  await pass(60);
  expect(mocks.stack).toHaveBeenCalledTimes(2);
  expect(result.current.stacked).toBe(true);
});

it("keeps refreshing while the merge dialog is open even after the row scrolls out of sight", async () => {
  const pr = { number: 7, state: "OPEN", base: "main", head: "coupons", headSha: "abc", url: "https://github.com/acme/shop/pull/7", checks: [] };
  mocks.prs.mockResolvedValue({ rows: [{ current: true, pr }], error: null });
  const { rerender } = renderHook(({ seen, asking }) => useReadyWork(session, { seen, asking }), { initialProps: { seen: true, asking: true } });
  await pass(1);
  expect(mocks.prs).toHaveBeenCalledTimes(1);
  rerender({ seen: false, asking: true });
  await pass(31);
  expect(mocks.prs).toHaveBeenCalledTimes(2);
});

it("canonicalizes merged pull request URLs and advances readSeq even when another association fails", async () => {
  mocks.prs.mockResolvedValue({
    rows: [
      { current: false, pr: { number: 7, state: "MERGED", url: "https://github.com/Acme/Shop/pull/7/", checks: [] } },
      { current: false, error: "Other repository unavailable" },
    ],
    error: null,
  });
  const { result } = renderHook(() => useReadyWork(session));
  await pass(1);
  expect(result.current.merged).toEqual(["https://github.com/acme/shop/pull/7"]);
  expect(result.current.readSeq).toBeGreaterThan(0);
});

it("does not advance readSeq when sessionPrs returns a branch-read error", async () => {
  mocks.prs.mockResolvedValueOnce({ rows: [{ current: true, pr: { number: 7, state: "OPEN", url: "https://github.com/acme/shop/pull/7", base: "main", headSha: "abc", checks: [] } }], error: null });
  const { result } = renderHook(() => useReadyWork(session));
  await pass(1);
  const seqAfterSuccess = result.current.readSeq;
  expect(seqAfterSuccess).toBeGreaterThan(0);

  mocks.prs.mockResolvedValueOnce({ rows: [], error: "GitHub unreachable" });
  act(() => { result.current.again(); });
  await pass(1);
  expect(result.current.readSeq).toBe(seqAfterSuccess);
  expect(result.current.fresh).toBe(false);
});
