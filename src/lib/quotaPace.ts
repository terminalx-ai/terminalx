import { useCallback, useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type QuotaPaceRange = "6h" | "24h" | "7d";

export type QuotaPaceStatus = "exhausted" | "over" | "on_pace" | "headroom" | "idle";

export interface QuotaSparkPoint {
  ts: number;
  xBudget: number | null;
  burnPctPerHr: number;
}

export interface QuotaWindowPace {
  agent: string;
  providerLabel: string;
  accountId: string;
  accountLabel: string;
  windowKey: string;
  windowLabel: string;
  usedPercent: number;
  leftPct: number;
  resetsAt: number | null;
  hoursToReset: number | null;
  burnPctPerHr: number;
  budgetPctPerHr: number | null;
  xBudget: number | null;
  emptyInHours: number | null;
  emptyBeforeReset: boolean;
  status: QuotaPaceStatus;
  updatedAt: number;
  sampleCount: number;
  sparkline: QuotaSparkPoint[];
}

export interface WorkstreamAttributionRow {
  id: string;
  sectionId: string | null;
  sectionIndex: number | null;
  label: string;
  isUnassigned: boolean;
  projectPath: string | null;
  agent: string;
  providerLabel: string;
  accountId: string;
  accountLabel: string;
  modelEffort: string;
  lastHourPctPerHr: number;
  sixHourAvgPctPerHr: number;
  rangeBurnPct: number;
  xProviderBudget: number | null;
  pctOfBurn: number;
  estimatedCostUsd: number | null;
  totalTokens: number;
  hourlyBars: number[];
}

export interface QuotaPaceSnapshot {
  generatedAt: number;
  range: QuotaPaceRange;
  reservePct: number;
  windows: QuotaWindowPace[];
  attribution: WorkstreamAttributionRow[];
  overBudgetCount: number;
}

export interface QuotaPaceState {
  snapshot: QuotaPaceSnapshot | null;
  loading: boolean;
  error: string | null;
}

export interface UseQuotaPaceResult extends QuotaPaceState {
  refresh: () => Promise<QuotaPaceSnapshot | null>;
}

const DEFAULT_RANGE: QuotaPaceRange = "6h";

function emptyState(): QuotaPaceState {
  return { snapshot: null, loading: false, error: null };
}

const stateByRange: Record<QuotaPaceRange, QuotaPaceState> = {
  "6h": emptyState(),
  "24h": emptyState(),
  "7d": emptyState(),
};

const listeners = new Set<() => void>();
const inFlight: Partial<Record<QuotaPaceRange, Promise<QuotaPaceSnapshot | null>>> = {};
const requestSeq: Record<QuotaPaceRange, number> = {
  "6h": 0,
  "24h": 0,
  "7d": 0,
};
const activeRangeRefCounts: Record<QuotaPaceRange, number> = {
  "6h": 0,
  "24h": 0,
  "7d": 0,
};
const eventRefreshTimers: Partial<Record<QuotaPaceRange, ReturnType<typeof setTimeout>>> = {};
const pendingEventRefresh: Partial<Record<QuotaPaceRange, boolean>> = {};

let eventListenPromise: Promise<UnlistenFn | null> | null = null;
let eventUnlisten: UnlistenFn | null = null;
let usageUnlisten: UnlistenFn | null = null;
let resetTimer: ReturnType<typeof setTimeout> | null = null;

const MAX_RESET_TIMER_MS = 6 * 3_600_000;
const EVENT_REFRESH_DEBOUNCE_MS = 250;

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

export function pruneExpiredQuotaSnapshot(
  snapshot: QuotaPaceSnapshot | null,
  nowMs = Date.now(),
): QuotaPaceSnapshot | null {
  if (!snapshot || snapshot.windows.length === 0) return snapshot;
  const active = snapshot.windows.filter((w) => w.resetsAt == null || w.resetsAt > nowMs);
  if (active.length === snapshot.windows.length) return snapshot;
  const overBudgetCount = active.filter((w) => w.status === "over" || w.status === "exhausted").length;
  return { ...snapshot, windows: active, overBudgetCount };
}

function scheduleNextResetRefresh() {
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  const nowMs = Date.now();
  let earliest: number | null = null;
  const ranges: QuotaPaceRange[] = ["6h", "24h", "7d"];
  for (const range of ranges) {
    const snap = stateByRange[range].snapshot;
    if (!snap) continue;
    for (const w of snap.windows) {
      if (typeof w.resetsAt === "number" && w.resetsAt > nowMs) {
        if (earliest === null || w.resetsAt < earliest) earliest = w.resetsAt;
      }
    }
  }
  if (earliest === null) return;
  const delay = Math.min(Math.max(1_000, earliest - nowMs + 500), MAX_RESET_TIMER_MS);
  resetTimer = setTimeout(() => {
    resetTimer = null;
    const tickNow = Date.now();
    let changed = false;
    for (const range of ranges) {
      const current = stateByRange[range].snapshot;
      const pruned = pruneExpiredQuotaSnapshot(current, tickNow);
      if (pruned !== current) {
        stateByRange[range] = { ...stateByRange[range], snapshot: pruned };
        changed = true;
      }
      if (activeRangeRefCounts[range] > 0) {
        void refreshQuotaPace(range);
      }
    }
    if (changed) emitChange();
    scheduleNextResetRefresh();
  }, delay);
}

function setRangeState(range: QuotaPaceRange, patch: Partial<QuotaPaceState>) {
  const nextSnapshot =
    patch.snapshot !== undefined ? pruneExpiredQuotaSnapshot(patch.snapshot) : stateByRange[range].snapshot;
  stateByRange[range] = { ...stateByRange[range], ...patch, snapshot: nextSnapshot };
  emitChange();
  if (patch.snapshot !== undefined) {
    scheduleNextResetRefresh();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function isFullSnapshot(payload: unknown): payload is QuotaPaceSnapshot {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<QuotaPaceSnapshot>;
  return (
    typeof candidate.generatedAt === "number" &&
    (candidate.range === "6h" || candidate.range === "24h" || candidate.range === "7d") &&
    Array.isArray(candidate.windows) &&
    Array.isArray(candidate.attribution) &&
    typeof candidate.overBudgetCount === "number"
  );
}

function clearScheduledRefresh(range: QuotaPaceRange) {
  const timer = eventRefreshTimers[range];
  if (timer !== undefined) {
    clearTimeout(timer);
    delete eventRefreshTimers[range];
  }
  delete pendingEventRefresh[range];
}

function scheduleActiveRangesRefresh() {
  const ranges: QuotaPaceRange[] = ["6h", "24h", "7d"];
  for (const range of ranges) {
    if (activeRangeRefCounts[range] <= 0) continue;
    const existingTimer = eventRefreshTimers[range];
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    eventRefreshTimers[range] = setTimeout(() => {
      delete eventRefreshTimers[range];
      if (activeRangeRefCounts[range] <= 0) return;
      if (inFlight[range]) {
        // Avoid overlapping force=true storms; guarantee one final fresh read once the in-flight scan settles.
        pendingEventRefresh[range] = true;
        return;
      }
      void refreshQuotaPace(range);
    }, EVENT_REFRESH_DEBOUNCE_MS);
  }
}

function ensureEventListener() {
  if (eventListenPromise) return;
  eventListenPromise = listen<unknown>("quota_pace_updated", (event) => {
    if (isFullSnapshot(event.payload)) {
      clearScheduledRefresh(event.payload.range);
      requestSeq[event.payload.range] += 1;
      delete inFlight[event.payload.range];
      setRangeState(event.payload.range, {
        snapshot: event.payload,
        loading: false,
        error: null,
      });
      return;
    }
    scheduleActiveRangesRefresh();
  })
    .then((unlisten) => {
      eventUnlisten = unlisten;
      return unlisten;
    })
    .catch(() => null);
  void listen<unknown>("status_usage", () => {
    scheduleActiveRangesRefresh();
  })
    .then((unlisten) => {
      usageUnlisten = unlisten;
    })
    .catch(() => {});
}

export function refreshQuotaPace(
  range: QuotaPaceRange = DEFAULT_RANGE,
  force = false,
): Promise<QuotaPaceSnapshot | null> {
  const existing = inFlight[range];
  if (existing && !force) return existing;

  clearScheduledRefresh(range);
  const seq = requestSeq[range] + 1;
  requestSeq[range] = seq;
  setRangeState(range, { loading: true, error: null });
  const request = (async () => {
    try {
      const snapshot = await invoke<QuotaPaceSnapshot>("quota_pace_get", { range });
      if (requestSeq[range] !== seq) {
        return stateByRange[range].snapshot;
      }
      setRangeState(range, { snapshot, loading: false, error: null });
      return snapshot;
    } catch (err) {
      if (requestSeq[range] !== seq) {
        return stateByRange[range].snapshot;
      }
      const message = err instanceof Error ? err.message : String(err);
      setRangeState(range, {
        loading: false,
        error: message || "Failed to load quota pace report.",
      });
      return null;
    } finally {
      if (requestSeq[range] === seq) {
        delete inFlight[range];
        if (pendingEventRefresh[range]) {
          delete pendingEventRefresh[range];
          if (activeRangeRefCounts[range] > 0) {
            void refreshQuotaPace(range);
          }
        }
      }
    }
  })();

  inFlight[range] = request;
  return request;
}

export function useQuotaPace(range: QuotaPaceRange = DEFAULT_RANGE): UseQuotaPaceResult {
  const state = useSyncExternalStore(
    subscribe,
    () => stateByRange[range],
    () => stateByRange[range],
  );

  useEffect(() => {
    activeRangeRefCounts[range] += 1;
    ensureEventListener();
    if (!stateByRange[range].snapshot && !inFlight[range]) {
      void refreshQuotaPace(range);
    }
    return () => {
      activeRangeRefCounts[range] = Math.max(0, activeRangeRefCounts[range] - 1);
      if (activeRangeRefCounts[range] === 0) {
        clearScheduledRefresh(range);
      }
    };
  }, [range]);

  const refresh = useCallback(() => refreshQuotaPace(range), [range]);

  return {
    snapshot: state.snapshot,
    loading: state.loading,
    error: state.error,
    refresh,
  };
}

/** Test-only reset helper to keep Vitest runs completely isolated. */
export function __resetQuotaPaceForTests() {
  stateByRange["6h"] = emptyState();
  stateByRange["24h"] = emptyState();
  stateByRange["7d"] = emptyState();
  activeRangeRefCounts["6h"] = 0;
  activeRangeRefCounts["24h"] = 0;
  activeRangeRefCounts["7d"] = 0;
  delete inFlight["6h"];
  delete inFlight["24h"];
  delete inFlight["7d"];
  requestSeq["6h"] = 0;
  requestSeq["24h"] = 0;
  requestSeq["7d"] = 0;
  clearScheduledRefresh("6h");
  clearScheduledRefresh("24h");
  clearScheduledRefresh("7d");
  if (eventUnlisten) {
    eventUnlisten();
    eventUnlisten = null;
  }
  if (usageUnlisten) {
    usageUnlisten();
    usageUnlisten = null;
  }
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  eventListenPromise = null;
  listeners.clear();
}
