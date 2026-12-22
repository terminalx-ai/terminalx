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
const activeRangeRefCounts: Record<QuotaPaceRange, number> = {
  "6h": 0,
  "24h": 0,
  "7d": 0,
};

let eventListenPromise: Promise<UnlistenFn | null> | null = null;
let eventUnlisten: UnlistenFn | null = null;

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function setRangeState(range: QuotaPaceRange, patch: Partial<QuotaPaceState>) {
  stateByRange[range] = { ...stateByRange[range], ...patch };
  emitChange();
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

function ensureEventListener() {
  if (eventListenPromise) return;
  eventListenPromise = listen<unknown>("quota_pace_updated", (event) => {
    if (isFullSnapshot(event.payload)) {
      setRangeState(event.payload.range, {
        snapshot: event.payload,
        loading: false,
        error: null,
      });
      return;
    }
    const ranges: QuotaPaceRange[] = ["6h", "24h", "7d"];
    for (const range of ranges) {
      if (activeRangeRefCounts[range] > 0) {
        void refreshQuotaPace(range);
      }
    }
  })
    .then((unlisten) => {
      eventUnlisten = unlisten;
      return unlisten;
    })
    .catch(() => null);
}

export function refreshQuotaPace(
  range: QuotaPaceRange = DEFAULT_RANGE,
): Promise<QuotaPaceSnapshot | null> {
  const existing = inFlight[range];
  if (existing) return existing;

  setRangeState(range, { loading: true, error: null });
  const request = (async () => {
    try {
      const snapshot = await invoke<QuotaPaceSnapshot>("quota_pace_get", { range });
      setRangeState(range, { snapshot, loading: false, error: null });
      return snapshot;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setRangeState(range, {
        loading: false,
        error: message || "Failed to load quota pace report.",
      });
      return null;
    } finally {
      delete inFlight[range];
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
  if (eventUnlisten) {
    eventUnlisten();
    eventUnlisten = null;
  }
  eventListenPromise = null;
  listeners.clear();
}
