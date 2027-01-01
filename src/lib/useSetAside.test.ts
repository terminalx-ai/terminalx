import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GOES_ON_GRACE_MS, GOES_ON_KNOWN_MS } from "@terminalx/portable/goesOn";
import type { SessionEntry, TabEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ back: vi.fn(async (_id: string) => {}), facts: {} as Record<string, unknown>, pipelines: new Map() }));
vi.mock("@/lib/sessions", () => ({ bringSessionBack: mocks.back }));
vi.mock("@/lib/issuePipeline", () => ({ useSessionPipelines: () => mocks.pipelines }));
vi.mock("@/lib/sessionRowStatus", () => ({ useRowStatesUnreadable: () => false, useSessionRowFacts: () => mocks.facts }));

const { useSetAside } = await import("./useSetAside");

const NOW = Date.parse("2026-12-30T12:00:00Z");
const chat = (tab: Partial<TabEntry>): SessionEntry[] => [{
  id: "s", title: "Sort orders", archived: false, setAside: { until: null, at: "2026-12-30T10:00:00Z" },
  tabs: [{ id: "t", harness: "claude", status: "in_progress", modified: "2026-12-30T09:00:00Z", ...tab }],
} as unknown as SessionEntry];
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = () => renderHook(({ sessions }) => useSetAside(sessions), { initialProps: { sessions: chat({}) } });

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); mocks.back.mockClear(); mocks.facts = {}; });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("keeps the mark of a chat that says a moment after it was cut off that it goes on by itself, until that time has run out", async () => {
  const { result, rerender } = show();
  expect([...result.current]).toEqual(["s"]);
  rerender({ sessions: chat({ status: "waiting" }) });
  await pass(GOES_ON_KNOWN_MS - 500);
  const goesOnAt = Date.now() + 10_000;
  rerender({ sessions: chat({ status: "waiting", goesOnAt }) });
  await pass(10_000);
  expect([...result.current]).toEqual(["s"]);
  expect(mocks.back).not.toHaveBeenCalled();
  // It did not go on: nothing more is said of it, and it waits for the person.
  await pass(GOES_ON_GRACE_MS);
  await pass(GOES_ON_KNOWN_MS);
  expect([...result.current]).toEqual([]);
  expect(mocks.back.mock.calls).toEqual([["s"]]);
});

it("brings a chat back a moment later when it waits and never says why, and takes its mark off once", async () => {
  const { result, rerender } = show();
  rerender({ sessions: chat({ status: "waiting" }) });
  rerender({ sessions: chat({ status: "waiting" }) });
  expect([...result.current]).toEqual(["s"]);
  await pass(GOES_ON_KNOWN_MS);
  expect([...result.current]).toEqual([]);
  expect(mocks.back.mock.calls).toEqual([["s"]]);
  // Cut off again later: the same moment is given to it again.
  rerender({ sessions: chat({}) });
  rerender({ sessions: chat({ status: "waiting" }) });
  expect([...result.current]).toEqual(["s"]);
});

it.each([
  ["asks something", { status: "waiting" }, { tabs: [{ status: "waiting", activity: "needs_answer" }] }],
  ["failed, with its warning", { status: "waiting", turnFailed: true }, undefined],
  ["failed, with none", { status: "completed", turnFailed: true }, undefined],
] as const)("brings a chat back at once that %s", async (_what, tab, facts) => {
  const { result, rerender } = show();
  if (facts) mocks.facts = { s: facts };
  rerender({ sessions: chat(tab) });
  await pass(0);
  expect([...result.current]).toEqual([]);
  expect(mocks.back.mock.calls).toEqual([["s"]]);
});

it("keeps what a chat started with it, and brings both back when that one waits for good", async () => {
  const two = (tab: Partial<TabEntry>) => [...chat({}), { ...chat(tab)[0]!, id: "child", setAside: null, parent: { sessionId: "s" } } as unknown as SessionEntry];
  const { result, rerender } = show();
  rerender({ sessions: two({ status: "waiting" }) });
  expect([...result.current].sort()).toEqual(["child", "s"]);
  await pass(GOES_ON_KNOWN_MS);
  expect([...result.current]).toEqual([]);
});

it("asks for nothing once the list is gone", async () => {
  const { rerender, unmount } = show();
  rerender({ sessions: chat({ status: "waiting" }) });
  unmount();
  await pass(60_000);
  expect(mocks.back).not.toHaveBeenCalled();
});
