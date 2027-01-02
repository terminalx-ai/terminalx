import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetQuotaPaceForTests,
  pruneExpiredQuotaSnapshot,
  refreshQuotaPace,
  useQuotaPace,
  type QuotaPaceRange,
  type QuotaPaceSnapshot,
} from "./quotaPace";

const invokeMock = vi.fn();
const listenCallbacks = new Map<string, (event: { payload: unknown }) => void>();
const unlistenMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((eventName: string, cb: (event: { payload: unknown }) => void) => {
    listenCallbacks.set(eventName, cb);
    return Promise.resolve(unlistenMock);
  }),
}));

function makeSnapshot(range: QuotaPaceRange, overrides: Partial<QuotaPaceSnapshot> = {}): QuotaPaceSnapshot {
  const now = Date.now();
  return {
    generatedAt: now,
    range,
    reservePct: 5,
    overBudgetCount: 1,
    windows: [
      {
        agent: "claude",
        providerLabel: "Claude Code",
        accountId: "local",
        accountLabel: "Personal",
        windowKey: "seven_day",
        windowLabel: "7d",
        usedPercent: 11,
        leftPct: 89,
        resetsAt: now + 156 * 3_600_000,
        hoursToReset: 156,
        burnPctPerHr: 2.27,
        budgetPctPerHr: 0.54,
        xBudget: 4.2,
        emptyInHours: 39.2,
        emptyBeforeReset: true,
        status: "over",
        updatedAt: now,
        sampleCount: 18,
        sparkline: [
          { ts: now - 1_800_000, xBudget: 1.0, burnPctPerHr: 0.54 },
          { ts: now, xBudget: 4.2, burnPctPerHr: 2.27 },
        ],
      },
    ],
    attribution: [
      {
        id: "section::ws-1::claude::local",
        sectionId: "ws-1",
        sectionIndex: 1,
        label: "Schema v3",
        isUnassigned: false,
        projectPath: "/code/app",
        agent: "claude",
        providerLabel: "Claude Code",
        accountId: "local",
        accountLabel: "Personal",
        modelEffort: "Sonnet · M",
        lastHourPctPerHr: 2.27,
        sixHourAvgPctPerHr: 0.76,
        rangeBurnPct: 4.56,
        xProviderBudget: 4.2,
        pctOfBurn: 100,
        estimatedCostUsd: 3.15,
        totalTokens: 250_000,
        hourlyBars: [0, 0, 0, 0.5, 1.79, 2.27],
      },
    ],
    ...overrides,
  };
}

describe("quotaPace hook & client", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    listenCallbacks.clear();
    unlistenMock.mockReset();
    __resetQuotaPaceForTests();
  });

  afterEach(() => {
    cleanup();
    __resetQuotaPaceForTests();
  });

  it("fetches quota_pace_get for the requested range and caches per range", async () => {
    const snap6h = makeSnapshot("6h");
    const snap24h = makeSnapshot("24h", { overBudgetCount: 2 });
    invokeMock.mockImplementation((cmd: string, args?: { range?: QuotaPaceRange }) => {
      if (cmd === "quota_pace_get") {
        return Promise.resolve(args?.range === "24h" ? snap24h : snap6h);
      }
      return Promise.reject(new Error(`Unexpected command ${cmd}`));
    });

    const { result, rerender } = renderHook(({ range }) => useQuotaPace(range), {
      initialProps: { range: "6h" as QuotaPaceRange },
    });

    await waitFor(() => {
      expect(result.current.snapshot).toEqual(snap6h);
    });
    expect(invokeMock).toHaveBeenCalledWith("quota_pace_get", { range: "6h" });
    expect(result.current.error).toBeNull();

    rerender({ range: "24h" });
    await waitFor(() => {
      expect(result.current.snapshot).toEqual(snap24h);
    });
    expect(invokeMock).toHaveBeenCalledWith("quota_pace_get", { range: "24h" });
  });

  it("refreshes active range when quota_pace_updated notification fires", async () => {
    const first = makeSnapshot("6h", { overBudgetCount: 1 });
    const updated = makeSnapshot("6h", { overBudgetCount: 2, generatedAt: 1_788_000_300_000 });
    invokeMock.mockResolvedValueOnce(first).mockResolvedValueOnce(updated);

    const { result } = renderHook(() => useQuotaPace("6h"));
    await waitFor(() => {
      expect(result.current.snapshot?.overBudgetCount).toBe(1);
    });

    const listener = listenCallbacks.get("quota_pace_updated");
    expect(listener).toBeDefined();

    await act(async () => {
      listener?.({ payload: { revision: 2 } });
    });

    await waitFor(() => {
      expect(result.current.snapshot?.overBudgetCount).toBe(2);
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("accepts a full QuotaPaceSnapshot payload directly from quota_pace_updated", async () => {
    const first = makeSnapshot("7d", { overBudgetCount: 0 });
    const pushed = makeSnapshot("7d", { overBudgetCount: 3, generatedAt: 1_788_000_600_000 });
    invokeMock.mockResolvedValueOnce(first);

    const { result } = renderHook(() => useQuotaPace("7d"));
    await waitFor(() => {
      expect(result.current.snapshot?.overBudgetCount).toBe(0);
    });

    const listener = listenCallbacks.get("quota_pace_updated");
    await act(async () => {
      listener?.({ payload: pushed });
    });

    expect(result.current.snapshot).toEqual(pushed);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent refreshQuotaPace calls and surfaces errors cleanly", async () => {
    let resolveCall!: (val: QuotaPaceSnapshot) => void;
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<QuotaPaceSnapshot>((resolve) => {
          resolveCall = resolve;
        }),
    );

    const p1 = refreshQuotaPace("6h");
    const p2 = refreshQuotaPace("6h");
    expect(invokeMock).toHaveBeenCalledTimes(1);

    const snap = makeSnapshot("6h");
    resolveCall(snap);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(snap);
    expect(r2).toEqual(snap);

    invokeMock.mockRejectedValueOnce(new Error("runtime offline"));
    const failed = await refreshQuotaPace("24h");
    expect(failed).toBeNull();
  });

  it("prunes expired windows and refreshes on status_usage events", async () => {
    const now = Date.now();
    const expired = makeSnapshot("6h", {
      overBudgetCount: 1,
      windows: [
        {
          ...makeSnapshot("6h").windows[0]!,
          resetsAt: now - 60_000,
          status: "exhausted",
        },
      ],
    });
    const pruned = pruneExpiredQuotaSnapshot(expired, now);
    expect(pruned?.windows).toEqual([]);
    expect(pruned?.overBudgetCount).toBe(0);

    const first = makeSnapshot("6h", { overBudgetCount: 1 });
    const updated = makeSnapshot("6h", { overBudgetCount: 0, windows: [] });
    invokeMock.mockResolvedValueOnce(first).mockResolvedValueOnce(updated);

    const { result } = renderHook(() => useQuotaPace("6h"));
    await waitFor(() => {
      expect(result.current.snapshot?.overBudgetCount).toBe(1);
    });

    const usageListener = listenCallbacks.get("status_usage");
    expect(usageListener).toBeDefined();
    await act(async () => {
      usageListener?.({ payload: {} });
    });
    await waitFor(() => {
      expect(result.current.snapshot?.overBudgetCount).toBe(0);
    });
  });

  it("coalesces a 6-event status_usage and quota_pace_updated burst into one trailing refresh while keeping explicit refresh immediate", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeSnapshot("6h", { overBudgetCount: 1 });
      const afterBurst = makeSnapshot("6h", { overBudgetCount: 2 });
      const afterManual = makeSnapshot("6h", { overBudgetCount: 3 });
      invokeMock
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(afterBurst)
        .mockResolvedValueOnce(afterManual);

      const { result } = renderHook(() => useQuotaPace("6h"));
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.snapshot?.overBudgetCount).toBe(1);
      expect(invokeMock).toHaveBeenCalledTimes(1);

      const usageListener = listenCallbacks.get("status_usage");
      const paceListener = listenCallbacks.get("quota_pace_updated");
      expect(usageListener).toBeDefined();
      expect(paceListener).toBeDefined();

      // Simulate one backend refresh_usage burst: 3x (status_usage + quota_pace_updated).
      act(() => {
        usageListener?.({ payload: {} });
        paceListener?.({ payload: { revision: 1 } });
        vi.advanceTimersByTime(40);
        usageListener?.({ payload: {} });
        paceListener?.({ payload: { revision: 2 } });
        vi.advanceTimersByTime(40);
        usageListener?.({ payload: {} });
        paceListener?.({ payload: { revision: 3 } });
      });

      // Still debouncing before 250ms after the final event.
      expect(invokeMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
      });
      expect(invokeMock).toHaveBeenCalledTimes(2);
      expect(result.current.snapshot?.overBudgetCount).toBe(2);

      // A burst followed immediately by an explicit user refresh runs right away and cancels the pending debounce.
      act(() => {
        usageListener?.({ payload: {} });
        paceListener?.({ payload: { revision: 4 } });
      });
      expect(invokeMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        await result.current.refresh();
      });
      expect(invokeMock).toHaveBeenCalledTimes(3);
      expect(result.current.snapshot?.overBudgetCount).toBe(3);

      // Advancing past the old debounce window must not fire a redundant refresh.
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(invokeMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers one trailing refresh instead of overlapping when events arrive during an in-flight request", async () => {
    vi.useFakeTimers();
    try {
      const initial = makeSnapshot("6h", { overBudgetCount: 1 });
      let resolveInFlight!: (val: QuotaPaceSnapshot) => void;
      const inFlightPromise = new Promise<QuotaPaceSnapshot>((resolve) => {
        resolveInFlight = resolve;
      });
      const trailing = makeSnapshot("6h", { overBudgetCount: 4 });
      invokeMock
        .mockResolvedValueOnce(initial)
        .mockImplementationOnce(() => inFlightPromise)
        .mockResolvedValueOnce(trailing);

      const { result } = renderHook(() => useQuotaPace("6h"));
      await act(async () => {
        await Promise.resolve();
      });
      expect(invokeMock).toHaveBeenCalledTimes(1);

      // Start an explicit refresh that stays in flight while a burst arrives and its debounce fires.
      let manualPromise!: Promise<QuotaPaceSnapshot | null>;
      act(() => {
        manualPromise = result.current.refresh();
      });
      expect(invokeMock).toHaveBeenCalledTimes(2);

      const usageListener = listenCallbacks.get("status_usage");
      const paceListener = listenCallbacks.get("quota_pace_updated");
      act(() => {
        usageListener?.({ payload: {} });
        paceListener?.({ payload: { revision: 5 } });
        vi.advanceTimersByTime(300);
      });
      // Must NOT spawn an overlapping backend scan while request #2 is still in flight.
      expect(invokeMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolveInFlight(makeSnapshot("6h", { overBudgetCount: 2 }));
        await manualPromise;
        await Promise.resolve();
      });
      // One trailing fresh read fires automatically after the in-flight scan finishes.
      expect(invokeMock).toHaveBeenCalledTimes(3);
      expect(result.current.snapshot?.overBudgetCount).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
