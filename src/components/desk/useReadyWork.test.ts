import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prs: vi.fn(async (): Promise<{ rows: object[]; error: null }> => ({ rows: [], error: null })), stack: vi.fn(async () => null), runs: vi.fn(async (): Promise<object[]> => []) }));
vi.mock("@/lib/sessionPrs", () => ({ sessionPrs: mocks.prs }));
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
