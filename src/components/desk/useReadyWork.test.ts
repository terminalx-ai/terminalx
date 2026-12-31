import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ prs: vi.fn(async () => ({ rows: [], error: null })) }));
vi.mock("@/lib/sessionPrs", () => ({ sessionPrs: mocks.prs }));
vi.mock("@/lib/gitSource", () => ({ localGitSource: () => ({ errorMessage: String }) }));

const { useInSight, useReadyWork } = await import("./useReadyWork");
const session = { id: "s", cwd: "/shop/wt", branch: "coupons" };
const pass = (seconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(seconds * 1000); });

beforeEach(() => { vi.useFakeTimers(); mocks.prs.mockClear(); });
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
