import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { needsPerson, type PipelineFacts } from "@terminalx/portable/pipelineSummary";
import { agent, errorMessage, invoke } from "@/lib/api";
import { openCloudSession, useCloudDashboard, type CloudDashboardSession } from "@/lib/cloudDashboard";
import { useIssuePipelines } from "@/lib/issuePipeline";
import { refreshLocalSections, useLocalSections, type LocalSection } from "@/lib/localSections";
import { openMachineSession, useMachineDashboard, type MachineDashboardSession } from "@/lib/machineDashboard";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import {
  archiveSessions,
  conversationTitle,
  getSessionStore,
  selectSession,
  upsertSession,
  useSessionStore,
} from "@/lib/sessions";
import {
  createPortfolioManagerThread,
  PORTFOLIO_MANAGER_STARTER_PROMPT,
} from "@/lib/workstreams";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { SessionEntry } from "@/types/session";
import { isCloudKey, isLocalKey, machineKeyKind } from "@/types/target";

// ---- Shared Workstream, Report, Changelog & Quota Pace Contracts ------------

export type WorkstreamState = "active" | "paused" | "completed" | "queued";

export interface WorkstreamMeta {
  priority?: number | null;
  previousPriority?: number | null;
  priorityBasis?: string | null;
  priorityUpdatedAt?: string | null;
  managerSessionIds: string[];
  state: WorkstreamState;
  compactSidebar: boolean;
  quotaShareTarget?: number | null;
}

export interface WorkstreamSection extends LocalSection {
  workstream?: WorkstreamMeta | null;
}

export type WorkstreamMilestoneStatus = "not_started" | "in_progress" | "done" | "blocked";

export interface WorkstreamMilestone {
  id: string;
  title: string;
  status: WorkstreamMilestoneStatus;
  estHoursLeft?: number | null;
  basis?: string | null;
  updatedAt: string;
}

export interface WorkstreamReport {
  sectionId: string;
  goal: string;
  finishLine: string;
  cadenceNote?: string | null;
  milestones: WorkstreamMilestone[];
  updatedAt: string;
  updatedBySessionId?: string | null;
  updatedByLabel?: string | null;
}

export interface WorkstreamReportsState {
  portfolioManagerSessionId?: string | null;
  reports: Record<string, WorkstreamReport>;
}

export type ChangelogKind =
  | "priority_change"
  | "quota_rebalance"
  | "milestone_done"
  | "report_updated"
  | "sidebar_edit"
  | "decision";

export interface ChangelogEntry {
  id: string;
  ts: string;
  sectionId?: string | null;
  kind: ChangelogKind;
  summary: string;
  detail?: string | null;
  actorSessionId?: string | null;
  actorLabel?: string | null;
  revertEditId?: string | null;
}

export interface ChangelogFilter {
  sectionId?: string | null;
  kind?: ChangelogKind | null;
  limit?: number;
  before?: string | null;
}

export type QuotaPaceRange = "6h" | "24h" | "7d";

export interface QuotaSparkPoint {
  ts: string;
  xBudget: number | null;
  burnPctPerHr: number;
}

export interface QuotaWindowPace {
  agent: string;
  providerLabel?: string;
  accountId: string;
  accountLabel?: string;
  windowKey: string;
  windowLabel?: string;
  usedPercent: number;
  leftPct: number;
  resetsAt?: string | null;
  hoursToReset?: number | null;
  budgetPctPerHr: number | null;
  burnPctPerHr: number;
  xBudget: number | null;
  emptyInHours?: number | null;
  emptyBeforeReset: boolean;
  status: "ok" | "headroom" | "over" | "exhausted" | "unknown";
  sparkline: QuotaSparkPoint[];
}

export interface WorkstreamAttributionRow {
  id: string;
  sectionId?: string | null;
  label: string;
  priority?: number | null;
  agent: string;
  providerLabel?: string;
  accountId?: string | null;
  modelEffort?: string | null;
  lastHourPctPerHr: number;
  avgPctPerHr: number;
  xProviderBudget: number | null;
  pctOfBurn: number;
  costUsdEstimate?: number | null;
  hourlyBars: number[];
}

export interface QuotaPaceSnapshot {
  generatedAt: string;
  range: QuotaPaceRange;
  reservePct: number;
  windows: QuotaWindowPace[];
  attribution: WorkstreamAttributionRow[];
  overBudgetCount: number;
}

export { PORTFOLIO_MANAGER_STARTER_PROMPT };

// ---- Lightweight Reactive Store Caches --------------------------------------

interface ReportsStoreState {
  data: WorkstreamReportsState;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  updatedAt: string | null;
}

const EMPTY_REPORTS: WorkstreamReportsState = { portfolioManagerSessionId: null, reports: {} };

type ReportsRefreshOutcome =
  | { ok: true; data: WorkstreamReportsState }
  | { ok: false; cause: unknown };

let reportsStore: ReportsStoreState = {
  data: EMPTY_REPORTS,
  loaded: false,
  loading: false,
  error: null,
  updatedAt: null,
};
let reportsRequestSeq = 0;
let activeReportsOutcome: Promise<ReportsRefreshOutcome> | null = null;
let latestReportsOutcome: ReportsRefreshOutcome | null = null;
let managerActionTail: Promise<void> = Promise.resolve();
const reportsListeners = new Set<() => void>();
let reportsListening = false;

function emitReports() {
  for (const l of reportsListeners) l();
}

function setReportsStore(patch: Partial<ReportsStoreState>) {
  reportsStore = { ...reportsStore, ...patch };
  emitReports();
}

/** Serialize Portfolio Manager lookup, creation, and prompt delivery so overlapping requests never race. */
export function runPortfolioManagerAction<T>(fn: () => Promise<T>): Promise<T> {
  const next = managerActionTail.then(fn, fn);
  managerActionTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function resetPortfolioStoresForTests() {
  reportsRequestSeq += 1;
  activeReportsOutcome = null;
  latestReportsOutcome = null;
  managerActionTail = Promise.resolve();
  reportsStore = { data: EMPTY_REPORTS, loaded: false, loading: false, error: null, updatedAt: null };
  emitReports();
  teardownQuotaSubscriptions();
  quotaPaceCache.clear();
  quotaRequestSeq.clear();
  for (const l of quotaListeners) l();
}

export async function refreshPortfolioReports(options?: {
  throwOnError?: boolean;
}): Promise<WorkstreamReportsState> {
  const seq = ++reportsRequestSeq;
  setReportsStore({ loading: true, error: null });
  let selfPromise: Promise<ReportsRefreshOutcome> | null = null;
  const outcomePromise = (async (): Promise<ReportsRefreshOutcome> => {
    try {
      const raw = await invoke<WorkstreamReportsState | null>("workstreams_reports_get");
      const data: WorkstreamReportsState = raw && typeof raw === "object"
        ? {
            portfolioManagerSessionId: raw.portfolioManagerSessionId ?? null,
            reports: raw.reports ?? {},
          }
        : EMPTY_REPORTS;
      if (seq === reportsRequestSeq) {
        const outcome: ReportsRefreshOutcome = { ok: true, data };
        latestReportsOutcome = outcome;
        setReportsStore({ data, loaded: true, loading: false, error: null, updatedAt: new Date().toISOString() });
        return outcome;
      }
      const next = activeReportsOutcome;
      return next && next !== selfPromise
        ? await next
        : (latestReportsOutcome ?? { ok: true, data: reportsStore.data });
    } catch (cause) {
      if (seq === reportsRequestSeq) {
        const outcome: ReportsRefreshOutcome = { ok: false, cause };
        latestReportsOutcome = outcome;
        setReportsStore({ loaded: true, loading: false, error: errorMessage(cause) });
        return outcome;
      }
      const next = activeReportsOutcome;
      return next && next !== selfPromise
        ? await next
        : (latestReportsOutcome ?? { ok: false, cause });
    } finally {
      if (seq === reportsRequestSeq) {
        activeReportsOutcome = null;
      }
    }
  })();
  selfPromise = outcomePromise;
  activeReportsOutcome = outcomePromise;
  const finalOutcome = await outcomePromise;
  if (!finalOutcome.ok) {
    if (options?.throwOnError) {
      throw finalOutcome.cause;
    }
    return reportsStore.data;
  }
  return finalOutcome.data;
}

function ensureReportsListener() {
  if (reportsListening) return;
  reportsListening = true;
  void listen("workstreams_changed", () => {
    void refreshPortfolioReports();
  }).catch(() => {});
}

function subscribeReports(listener: () => void) {
  reportsListeners.add(listener);
  return () => {
    reportsListeners.delete(listener);
  };
}

function getReportsSnapshot() {
  return reportsStore;
}

export function usePortfolioReports() {
  const snapshot = useSyncExternalStore(
    subscribeReports,
    getReportsSnapshot,
    getReportsSnapshot,
  );
  useEffect(() => {
    ensureReportsListener();
    if (!reportsStore.loaded && !reportsStore.loading) {
      void refreshPortfolioReports();
    }
  }, []);
  return {
    state: snapshot.data,
    loaded: snapshot.loaded,
    loading: snapshot.loading,
    error: snapshot.error,
    updatedAt: snapshot.updatedAt,
    refresh: refreshPortfolioReports,
  };
}

// ---- Quota Pace Reactive Cache ----------------------------------------------

interface QuotaRangeState {
  snapshot: QuotaPaceSnapshot | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

const DEFAULT_QUOTA_STATE: QuotaRangeState = { snapshot: null, loaded: false, loading: false, error: null };
const quotaPaceCache = new Map<QuotaPaceRange, QuotaRangeState>();
const quotaRequestSeq = new Map<QuotaPaceRange, number>();
const quotaInFlight = new Map<QuotaPaceRange, Promise<QuotaPaceSnapshot | null>>();
const quotaEventRefreshTimers = new Map<QuotaPaceRange, ReturnType<typeof setTimeout>>();
const quotaPendingEventRefresh = new Set<QuotaPaceRange>();
const quotaListeners = new Set<() => void>();
let quotaActiveSubscribers = 0;
let quotaListenerGeneration = 0;
let quotaUnlisteners: (() => void)[] = [];
let quotaResetTimer: ReturnType<typeof setTimeout> | null = null;
const MAX_QUOTA_RESET_TIMER_MS = 6 * 3_600_000;
const QUOTA_EVENT_DEBOUNCE_MS = 250;

function clearScheduledPortfolioQuotaRefresh(range: QuotaPaceRange) {
  const timer = quotaEventRefreshTimers.get(range);
  if (timer !== undefined) {
    clearTimeout(timer);
    quotaEventRefreshTimers.delete(range);
  }
  quotaPendingEventRefresh.delete(range);
}

function emitQuota() {
  for (const l of quotaListeners) l();
}

export function pruneExpiredPortfolioQuotaSnapshot(
  snapshot: QuotaPaceSnapshot | null,
  nowMs = Date.now(),
): QuotaPaceSnapshot | null {
  if (!snapshot || snapshot.windows.length === 0) return snapshot;
  const activeWindows = snapshot.windows.filter((w) => {
    if (!w.resetsAt) return true;
    const ms = Date.parse(w.resetsAt);
    return !Number.isFinite(ms) || ms > nowMs;
  });
  if (activeWindows.length === snapshot.windows.length) return snapshot;
  const overBudgetCount = activeWindows.filter((w) => w.status === "over" || w.status === "exhausted").length;
  return {
    ...snapshot,
    windows: activeWindows,
    overBudgetCount,
  };
}

function scheduleQuotaResetRefresh() {
  if (quotaResetTimer !== null) {
    clearTimeout(quotaResetTimer);
    quotaResetTimer = null;
  }
  if (quotaActiveSubscribers <= 0) return;
  const nowMs = Date.now();
  let earliestMs: number | null = null;
  for (const entry of quotaPaceCache.values()) {
    const snap = entry.snapshot;
    if (!snap) continue;
    for (const w of snap.windows) {
      if (!w.resetsAt) continue;
      const ms = Date.parse(w.resetsAt);
      if (Number.isFinite(ms) && ms > nowMs && (earliestMs === null || ms < earliestMs)) {
        earliestMs = ms;
      }
    }
  }
  if (earliestMs === null) return;
  const delayMs = Math.min(Math.max(1_000, earliestMs - nowMs + 500), MAX_QUOTA_RESET_TIMER_MS);
  quotaResetTimer = setTimeout(() => {
    quotaResetTimer = null;
    const tickNow = Date.now();
    let changed = false;
    for (const [range, entry] of quotaPaceCache.entries()) {
      const pruned = pruneExpiredPortfolioQuotaSnapshot(entry.snapshot, tickNow);
      if (pruned !== entry.snapshot) {
        quotaPaceCache.set(range, { ...entry, snapshot: pruned });
        changed = true;
      }
      void refreshPortfolioQuotaPace(range);
    }
    if (changed) emitQuota();
    scheduleQuotaResetRefresh();
  }, delayMs);
}

function getQuotaRangeState(range: QuotaPaceRange): QuotaRangeState {
  return quotaPaceCache.get(range) ?? DEFAULT_QUOTA_STATE;
}

function setQuotaRangeState(range: QuotaPaceRange, patch: Partial<QuotaRangeState>) {
  const prev = getQuotaRangeState(range);
  const nextSnapshot =
    patch.snapshot !== undefined ? pruneExpiredPortfolioQuotaSnapshot(patch.snapshot) : prev.snapshot;
  quotaPaceCache.set(range, { ...prev, ...patch, snapshot: nextSnapshot });
  emitQuota();
  if (patch.snapshot !== undefined) {
    scheduleQuotaResetRefresh();
  }
}

/** Test helper to seed cached quota pace without invoking Tauri. */
export function seedPortfolioQuotaPaceForTests(range: QuotaPaceRange, snapshot: QuotaPaceSnapshot | null) {
  setQuotaRangeState(range, { snapshot, loaded: true, loading: false, error: null });
}

function toIsoTimestamp(value: unknown): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function normalizeWindowStatus(raw: unknown): QuotaWindowPace["status"] {
  if (raw === "exhausted" || raw === "over" || raw === "headroom" || raw === "ok" || raw === "unknown") {
    return raw;
  }
  if (raw === "on_pace") return "ok";
  if (raw === "idle") return "unknown";
  return "unknown";
}

function normalizeQuotaPaceSnapshot(raw: unknown): QuotaPaceSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawWindows = Array.isArray(obj.windows) ? obj.windows : [];
  const rawAttribution = Array.isArray(obj.attribution) ? obj.attribution : [];

  const windows: QuotaWindowPace[] = rawWindows.map((item) => {
    const w = (item ?? {}) as Record<string, unknown>;
    const rawSpark = Array.isArray(w.sparkline) ? w.sparkline : [];
    const sparkline: QuotaSparkPoint[] = rawSpark.map((pt) => {
      const p = (pt ?? {}) as Record<string, unknown>;
      return {
        ts: toIsoTimestamp(p.ts),
        xBudget: typeof p.xBudget === "number" && Number.isFinite(p.xBudget) ? p.xBudget : null,
        burnPctPerHr: typeof p.burnPctPerHr === "number" && Number.isFinite(p.burnPctPerHr) ? p.burnPctPerHr : 0,
      };
    });
    return {
      agent: String(w.agent ?? ""),
      providerLabel: typeof w.providerLabel === "string" ? w.providerLabel : undefined,
      accountId: String(w.accountId ?? "local"),
      accountLabel: typeof w.accountLabel === "string" ? w.accountLabel : undefined,
      windowKey: String(w.windowKey ?? ""),
      windowLabel: typeof w.windowLabel === "string" ? w.windowLabel : undefined,
      usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : 0,
      leftPct: typeof w.leftPct === "number" ? w.leftPct : 0,
      resetsAt: w.resetsAt == null ? null : toIsoTimestamp(w.resetsAt),
      hoursToReset: typeof w.hoursToReset === "number" ? w.hoursToReset : null,
      budgetPctPerHr: typeof w.budgetPctPerHr === "number" && Number.isFinite(w.budgetPctPerHr) ? w.budgetPctPerHr : null,
      burnPctPerHr: typeof w.burnPctPerHr === "number" ? w.burnPctPerHr : 0,
      xBudget: typeof w.xBudget === "number" && Number.isFinite(w.xBudget) ? w.xBudget : null,
      emptyInHours: typeof w.emptyInHours === "number" ? w.emptyInHours : null,
      emptyBeforeReset: Boolean(w.emptyBeforeReset),
      status: normalizeWindowStatus(w.status),
      sparkline,
    };
  });

  const attribution: WorkstreamAttributionRow[] = rawAttribution.map((item, idx) => {
    const a = (item ?? {}) as Record<string, unknown>;
    const avg =
      typeof a.avgPctPerHr === "number"
        ? a.avgPctPerHr
        : typeof a.sixHourAvgPctPerHr === "number"
          ? a.sixHourAvgPctPerHr
          : 0;
    const cost =
      typeof a.costUsdEstimate === "number"
        ? a.costUsdEstimate
        : typeof a.estimatedCostUsd === "number"
          ? a.estimatedCostUsd
          : null;
    return {
      id: String(a.id ?? `attr-${idx}`),
      sectionId: typeof a.sectionId === "string" ? a.sectionId : null,
      label: String(a.label ?? "Other"),
      priority: typeof a.priority === "number" ? a.priority : null,
      agent: String(a.agent ?? ""),
      providerLabel: typeof a.providerLabel === "string" ? a.providerLabel : undefined,
      accountId: typeof a.accountId === "string" ? a.accountId : null,
      modelEffort: typeof a.modelEffort === "string" ? a.modelEffort : null,
      lastHourPctPerHr: typeof a.lastHourPctPerHr === "number" ? a.lastHourPctPerHr : 0,
      avgPctPerHr: avg,
      xProviderBudget: typeof a.xProviderBudget === "number" ? a.xProviderBudget : null,
      pctOfBurn: typeof a.pctOfBurn === "number" ? a.pctOfBurn : 0,
      costUsdEstimate: cost,
      hourlyBars: Array.isArray(a.hourlyBars)
        ? a.hourlyBars.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0))
        : [],
    };
  });

  const range: QuotaPaceRange =
    obj.range === "24h" || obj.range === "7d" ? obj.range : "6h";
  return {
    generatedAt: toIsoTimestamp(obj.generatedAt),
    range,
    reservePct: typeof obj.reservePct === "number" ? obj.reservePct : 5,
    windows,
    attribution,
    overBudgetCount: typeof obj.overBudgetCount === "number" ? obj.overBudgetCount : 0,
  };
}

export async function refreshPortfolioQuotaPace(range: QuotaPaceRange = "6h"): Promise<QuotaPaceSnapshot | null> {
  clearScheduledPortfolioQuotaRefresh(range);
  const gen = quotaListenerGeneration;
  const seq = (quotaRequestSeq.get(range) ?? 0) + 1;
  quotaRequestSeq.set(range, seq);
  setQuotaRangeState(range, { loading: true, error: null });
  let selfRequest: Promise<QuotaPaceSnapshot | null> | null = null;
  const request = (async () => {
    try {
      const raw = await invoke<unknown>("quota_pace_get", { range });
      if (gen !== quotaListenerGeneration || quotaRequestSeq.get(range) !== seq) {
        return getQuotaRangeState(range).snapshot;
      }
      const snapshot = normalizeQuotaPaceSnapshot(raw);
      setQuotaRangeState(range, { snapshot, loaded: true, loading: false, error: null });
      return snapshot;
    } catch (cause) {
      if (gen !== quotaListenerGeneration || quotaRequestSeq.get(range) !== seq) {
        return getQuotaRangeState(range).snapshot;
      }
      setQuotaRangeState(range, { loaded: true, loading: false, error: errorMessage(cause) });
      return null;
    } finally {
      if (quotaRequestSeq.get(range) === seq) {
        if (quotaInFlight.get(range) === selfRequest) {
          quotaInFlight.delete(range);
        }
        if (
          quotaPendingEventRefresh.delete(range) &&
          quotaActiveSubscribers > 0 &&
          gen === quotaListenerGeneration
        ) {
          void refreshPortfolioQuotaPace(range);
        }
      }
    }
  })();
  selfRequest = request;
  quotaInFlight.set(range, request);
  return request;
}

function teardownQuotaSubscriptions() {
  quotaActiveSubscribers = 0;
  quotaListenerGeneration += 1;
  for (const unsub of quotaUnlisteners) {
    try {
      unsub();
    } catch {
      // ignore
    }
  }
  quotaUnlisteners = [];
  if (quotaResetTimer !== null) {
    clearTimeout(quotaResetTimer);
    quotaResetTimer = null;
  }
  for (const timer of quotaEventRefreshTimers.values()) {
    clearTimeout(timer);
  }
  quotaEventRefreshTimers.clear();
  quotaPendingEventRefresh.clear();
  quotaInFlight.clear();
  // Drop cached quota state on disable/unmount so re-enabling Portfolio always fetches fresh data.
  // Never reset `quotaRequestSeq` (monotonic) so pre-teardown responses cannot match new requests.
  quotaPaceCache.clear();
}

function acquireQuotaSubscription(): () => void {
  quotaActiveSubscribers += 1;
  if (quotaActiveSubscribers === 1) {
    const gen = ++quotaListenerGeneration;
    const scheduleRefreshAllCached = () => {
      if (quotaActiveSubscribers <= 0 || gen !== quotaListenerGeneration) return;
      for (const range of quotaPaceCache.keys()) {
        const existingTimer = quotaEventRefreshTimers.get(range);
        if (existingTimer !== undefined) {
          clearTimeout(existingTimer);
        }
        const timer = setTimeout(() => {
          quotaEventRefreshTimers.delete(range);
          if (quotaActiveSubscribers <= 0 || gen !== quotaListenerGeneration) return;
          if (quotaInFlight.has(range)) {
            // Avoid overlapping backend scans while guaranteeing one trailing fresh read.
            quotaPendingEventRefresh.add(range);
            return;
          }
          void refreshPortfolioQuotaPace(range);
        }, QUOTA_EVENT_DEBOUNCE_MS);
        quotaEventRefreshTimers.set(range, timer);
      }
    };
    for (const evt of ["quota_pace_updated", "status_usage"]) {
      void listen(evt, scheduleRefreshAllCached)
        .then((unsub) => {
          if (quotaActiveSubscribers > 0 && gen === quotaListenerGeneration) {
            quotaUnlisteners.push(unsub);
          } else {
            unsub();
          }
        })
        .catch(() => {});
    }
    scheduleQuotaResetRefresh();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    quotaActiveSubscribers = Math.max(0, quotaActiveSubscribers - 1);
    if (quotaActiveSubscribers === 0) {
      teardownQuotaSubscriptions();
    }
  };
}

function subscribeQuota(listener: () => void) {
  quotaListeners.add(listener);
  return () => {
    quotaListeners.delete(listener);
  };
}

function subscribeNoop(_listener: () => void) {
  return () => {};
}

export function usePortfolioQuotaPace(range: QuotaPaceRange = "6h") {
  const state = useSyncExternalStore(
    subscribeQuota,
    () => getQuotaRangeState(range),
    () => getQuotaRangeState(range),
  );
  useEffect(() => {
    const release = acquireQuotaSubscription();
    if (!getQuotaRangeState(range).loaded && !getQuotaRangeState(range).loading) {
      void refreshPortfolioQuotaPace(range);
    }
    return release;
  }, [range]);
  const refresh = useCallback(() => refreshPortfolioQuotaPace(range), [range]);
  const snapshot = useMemo(() => pruneExpiredPortfolioQuotaSnapshot(state.snapshot), [state.snapshot]);
  return {
    snapshot,
    loaded: state.loaded,
    loading: state.loading,
    error: state.error,
    refresh,
  };
}

// ---- Changelog Hook ---------------------------------------------------------

export function usePortfolioChangelog(filter?: ChangelogFilter) {
  const [entries, setEntries] = useState<ChangelogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const sectionId = filter?.sectionId ?? null;
  const kind = filter?.kind ?? null;
  const limit = filter?.limit ?? 100;
  const before = filter?.before ?? null;
  const activeFilterRef = useRef({ sectionId, kind, limit, before });
  activeFilterRef.current = { sectionId, kind, limit, before };

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    const current = activeFilterRef.current;
    setLoading(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = { limit: current.limit };
      if (current.sectionId) payload.sectionId = current.sectionId;
      if (current.kind) payload.kind = current.kind;
      if (current.before) payload.before = current.before;
      const res = await invoke<ChangelogEntry[] | { entries?: ChangelogEntry[] } | null>(
        "workstreams_changelog_list",
        { query: payload },
      );
      if (seq !== seqRef.current) return;
      const list = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : [];
      setEntries(list);
    } catch (cause) {
      if (seq !== seqRef.current) return;
      setError(errorMessage(cause));
    } finally {
      if (seq === seqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, sectionId, kind, limit, before]);

  useEffect(() => {
    let active = true;
    const unsubs: (() => void)[] = [];
    for (const evt of ["workstreams_changed", "sections_changed"]) {
      void listen(evt, () => {
        if (active) void refresh();
      })
        .then((unsub) => {
          if (active) unsubs.push(unsub);
          else unsub();
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      for (const unsub of unsubs) unsub();
    };
  }, [refresh]);

  return { entries, loading, error, refresh };
}

// ---- Mutation Adapters ------------------------------------------------------

export async function publishWorkstreamReport(input: {
  sectionId: string;
  goal: string;
  finishLine: string;
  cadenceNote?: string | null;
  milestones: WorkstreamMilestone[];
}): Promise<WorkstreamReport | null> {
  const result = await invoke<WorkstreamReport | null>("workstreams_report_publish", { input });
  void refreshPortfolioReports();
  return result ?? null;
}

export async function setPortfolioManagerSession(sessionId: string | null): Promise<void> {
  await invoke("workstreams_portfolio_manager_set", { sessionId });
  await refreshPortfolioReports();
}

export async function revertSidebarEdit(editId: string): Promise<void> {
  await invoke("edit_local_section", { edit: { kind: "revert", editId } });
  await refreshLocalSections().catch(() => {});
}

export async function reorderWorkstreamSection(sectionId: string, by: -1 | 1): Promise<void> {
  await invoke("edit_local_section", { edit: { kind: "reorder", id: sectionId, by } });
  await refreshLocalSections().catch(() => {});
}

export async function updateWorkstreamPriority(sectionId: string, priority: number, basis?: string | null): Promise<void> {
  await invoke("edit_local_section", {
    edit: { kind: "setPriority", id: sectionId, priority, basis: basis ?? null },
  });
  await refreshLocalSections().catch(() => {});
}

export async function updateWorkstreamManagers(sectionId: string, managerSessionIds: string[]): Promise<void> {
  await invoke("edit_local_section", {
    edit: { kind: "setManagers", id: sectionId, managerSessionIds },
  });
  await refreshLocalSections().catch(() => {});
}

export async function addWorkstreamManager(sectionId: string, sessionId: string): Promise<void> {
  await invoke("edit_local_section", {
    edit: { kind: "addManager", id: sectionId, sessionId },
  });
  await refreshLocalSections().catch(() => {});
}

export async function removeWorkstreamManager(sectionId: string, sessionId: string): Promise<void> {
  await invoke("edit_local_section", {
    edit: { kind: "removeManager", id: sectionId, sessionId },
  });
  await refreshLocalSections().catch(() => {});
}

export async function updateWorkstreamState(sectionId: string, state: WorkstreamState): Promise<void> {
  await invoke("edit_local_section", {
    edit: { kind: "setState", id: sectionId, state },
  });
  await refreshLocalSections().catch(() => {});
}

export async function createWorkstreamSection(name: string, emoji: string | null = null): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) return;
  await invoke("edit_local_section", {
    edit: { kind: "create", name: trimmed, emoji },
  });
  await refreshLocalSections().catch(() => {});
}

export async function createPortfolioManagerSession(initialPrompt?: string): Promise<string> {
  const trimmed = initialPrompt?.trim();
  const prompt = trimmed
    ? `${PORTFOLIO_MANAGER_STARTER_PROMPT}\n\n## Immediate Request\n${trimmed}`
    : PORTFOLIO_MANAGER_STARTER_PROMPT;
  const session = await createPortfolioManagerThread(undefined, { prompt });
  upsertSession(session);
  await refreshPortfolioReports().catch(() => {});
  selectSession(session.id);
  return session.id;
}

export async function sendPromptToPortfolioManager(
  sessionId: string,
  prompt: string,
  localSessions: readonly SessionEntry[],
): Promise<void> {
  const trimmed = prompt.trim();
  if (!trimmed) {
    openPortfolioThread(sessionId);
    return;
  }
  const resolveLiveSession = (fallback: readonly SessionEntry[]) => {
    const current = typeof getSessionStore === "function" ? getSessionStore().sessions : fallback;
    return current.find((s) => s.id === sessionId) ?? fallback.find((s) => s.id === sessionId);
  };
  const session = resolveLiveSession(localSessions);
  if (!session || session.archived) {
    throw new Error("Portfolio Manager session is archived or unavailable.");
  }
  const tabId = session.activeTab || session.tabs[0]?.id;
  if (!tabId) {
    throw new Error("Portfolio Manager session has no active tab to receive the request.");
  }
  try {
    await agent.ensureStarted(sessionId, tabId);
  } catch {
    // Headless or already-started harnesses still accept agent.send directly.
  }
  // Revalidate both the experimental.portfolio gate, active Portfolio Manager
  // identity, and live non-archived session state after tab startup so a
  // concurrent replacement or archive never delivers to a stale/archived thread.
  const latest = await refreshPortfolioReports({ throwOnError: true });
  if (latest.portfolioManagerSessionId !== sessionId) {
    throw new Error("Portfolio Manager changed before the request could be delivered. Please retry.");
  }
  const postStartSession = resolveLiveSession(localSessions);
  if (!postStartSession || postStartSession.archived) {
    throw new Error("Portfolio Manager session was archived before the request could be delivered.");
  }
  await agent.sendToPortfolioManager(sessionId, tabId, trimmed);
  openPortfolioThread(sessionId);
}

export function openPortfolioThread(sessionId: string): void {
  if (isLocalKey(sessionId)) {
    selectSession(sessionId);
    return;
  }
  if (machineKeyKind(sessionId) === "session") {
    openMachineSession(sessionId);
    return;
  }
  if (isCloudKey(sessionId)) {
    openCloudSession(sessionId);
  }
}

export async function archiveFinishedWorkstreamThreads(sessionIds: readonly string[]): Promise<void> {
  const localIds = sessionIds.filter(isLocalKey);
  if (localIds.length === 0) return;
  await archiveSessions(localIds, true);
}

// ---- Unified Session Aggregation & Pure Selectors ---------------------------

export type UnifiedSessionStatus = "running" | "needs_attention" | "idle" | "done";

export interface ProviderModelShare {
  provider: string;
  model: string;
  label: string;
  color: string;
  pct: number;
  weight: number;
}

export interface UnifiedPortfolioSession {
  id: string;
  title: string;
  hostKind: "local" | "machine" | "cloud";
  hostId: string;
  hostLabel: string;
  projectName: string;
  status: UnifiedSessionStatus;
  needsAttention: boolean;
  archived: boolean;
  canceled?: boolean;
  modified: string;
  created: string;
  lastMessageAt: string | null;
  estimatedHoursTotal: number;
  estimatedHoursToday: number;
  providers: { provider: string; model: string; weight: number }[];
}

export interface HostFilterOption {
  id: string;
  label: string;
  hostKind: "all" | "local" | "machine" | "cloud";
  count: number;
}

export interface ResolvedManagerThread {
  sessionId: string;
  title: string;
  hostLabel: string;
  running: boolean;
  needsAttention: boolean;
}

export interface WorkstreamRowViewModel {
  section: WorkstreamSection;
  id: string;
  name: string;
  rank: number;
  previousPriority: number | null;
  priorityDelta: "up" | "down" | null;
  priorityBasis: string | null;
  priorityUpdatedAt: string | null;
  quotaShareTarget: number | null;
  configuredState: WorkstreamState;
  effectiveState: "running" | "paused" | "idle" | "completed" | "queued";
  runningCount: number;
  openCount: number;
  idleCount: number;
  archivedCount: number;
  needsAttentionCount: number;
  localRunningCount: number;
  remoteRunningCount: number;
  hostBreakdown: string;
  goal: string;
  finishLine: string;
  cadenceNote: string | null;
  milestones: WorkstreamMilestone[];
  doneMilestones: number;
  totalMilestones: number;
  estHoursLeft: number | null;
  unsizedMilestones: number;
  reportUpdatedAt: string | null;
  reportUpdatedByLabel: string | null;
  managers: ResolvedManagerThread[];
  shippedByDay: number[];
  shippedThisWeek: number;
  agentHoursTotal: number;
  agentHoursToday: number;
  providerMix: ProviderModelShare[];
  threads: UnifiedPortfolioSession[];
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export function asWorkstreamSection(section: LocalSection): WorkstreamSection {
  return section as WorkstreamSection;
}

function pipelineNeedsPerson(pipelinesBySession: ReadonlyMap<string, PipelineFacts>, sessionId: string): boolean {
  const pipeline = pipelinesBySession.get(sessionId);
  return pipeline ? needsPerson(pipeline) : false;
}

function estimateLocalSessionHours(session: SessionEntry, nowMs: number): { total: number; today: number } {
  const createdMs = Date.parse(session.created) || nowMs;
  const modifiedMs = Date.parse(session.lastMessageAt ?? session.modified) || createdMs;
  const activeSpanHours = Math.max(0, Math.min(240, (modifiedMs - createdMs) / MS_PER_HOUR));
  // Estimate active work time from tab count + token usage when available, falling back to a conservative span fraction.
  let tokenWeightHours = 0;
  for (const tab of session.tabs) {
    if (tab.usage?.models?.length) {
      for (const m of tab.usage.models) {
        const tokens = (m.inputTokens || 0) + (m.outputTokens || 0) * 4;
        tokenWeightHours += tokens / 120_000;
      }
    }
  }
  const total = tokenWeightHours > 0 ? Math.max(0.1, tokenWeightHours) : Math.max(0, Math.min(activeSpanHours * 0.25, 16));
  const todayCutoff = nowMs - MS_PER_DAY;
  const today = modifiedMs >= todayCutoff ? Math.min(total, Math.max(0.1, total * 0.45)) : 0;
  return { total, today };
}

function normalizeModelLabel(harness: string, model?: string | null): { provider: string; model: string; label: string } {
  const h = (harness || "agent").toLowerCase();
  const m = (model || "").toLowerCase();
  let provider = harness || "Agent";
  if (h.includes("claude")) provider = "Claude";
  else if (h.includes("codex") || h.includes("openai")) provider = "Codex";
  else if (h.includes("gemini") || h.includes("agy") || h.includes("antigravity")) provider = "Gemini";

  let shortModel = "";
  if (m.includes("opus")) shortModel = "Opus";
  else if (m.includes("sonnet")) shortModel = "Sonnet";
  else if (m.includes("haiku")) shortModel = "Haiku";
  else if (m.includes("neon")) shortModel = "Neon";
  else if (m.includes("carbon")) shortModel = "Carbon";
  else if (m.includes("pro")) shortModel = "Pro";
  else if (m.includes("flash")) shortModel = "Flash";
  else if (m.includes("gpt-5") || m.includes("o3") || m.includes("o4")) shortModel = m.split("/").pop() ?? "Codex";
  else if (model?.trim()) shortModel = model.trim().split(/[/:\s-]/).slice(0, 2).join(" ");
  else shortModel = provider;

  return { provider, model: shortModel, label: shortModel };
}

const PROVIDER_PALETTE = [
  "#f09c42", // warm amber
  "#4da3ff", // sky blue
  "#a98bf7", // violet
  "#50c4a8", // teal
  "#58c07a", // green
  "#e9b949", // gold
];

function colorForModelLabel(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes("opus")) return "#a98bf7";
  if (lower.includes("sonnet")) return "#f09c42";
  if (lower.includes("neon") || lower.includes("codex") || lower.includes("gpt")) return "#4da3ff";
  if (lower.includes("gemini") || lower.includes("flash") || lower.includes("pro")) return "#50c4a8";
  let hash = 0;
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) | 0;
  return PROVIDER_PALETTE[Math.abs(hash) % PROVIDER_PALETTE.length];
}

export function buildUnifiedPortfolioSessions(input: {
  localSessions: readonly SessionEntry[];
  machineSessions: readonly MachineDashboardSession[];
  cloudSessions: readonly CloudDashboardSession[];
  pipelines: readonly IssuePipeline[];
  localFacts?: Record<string, SessionEntry["rowStatus"]>;
  nowMs?: number;
}): UnifiedPortfolioSession[] {
  const nowMs = input.nowMs ?? Date.now();
  const pipelinesBySession = new Map<string, PipelineFacts>();
  for (const pipeline of input.pipelines) {
    if (!pipelinesBySession.has(pipeline.author.sessionId)) {
      pipelinesBySession.set(pipeline.author.sessionId, pipeline);
    }
  }

  const out: UnifiedPortfolioSession[] = [];

  for (const session of input.localSessions) {
    const rowStatus = input.localFacts?.[session.id] ?? session.rowStatus;
    const statusTabs = rowStatus?.tabs ?? [];
    const hasWaitingTab =
      session.tabs.some((tab) => tab.status === "waiting") ||
      statusTabs.some(
        (tab) =>
          tab.status === "waiting" ||
          tab.activity === "needs_permission" ||
          tab.activity === "needs_answer" ||
          tab.activity === "review_plan" ||
          tab.activity === "setup_failed",
      );
    const hasWorkingTab =
      session.tabs.some((tab) => tab.status === "in_progress") ||
      statusTabs.some((tab) => tab.status === "in_progress");
    const needs = hasWaitingTab || pipelineNeedsPerson(pipelinesBySession, session.id);
    const canceled = session.manualStatus === "canceled";
    const status: UnifiedSessionStatus = needs
      ? "needs_attention"
      : hasWorkingTab
        ? "running"
        : canceled
          ? "idle"
          : session.archived ||
              session.manualStatus === "done" ||
              (session.tabs.length > 0 && session.tabs.every((tab) => tab.status === "completed"))
            ? "done"
            : "idle";
    const hours = estimateLocalSessionHours(session, nowMs);
    const providers = session.tabs.map((tab) => {
      const norm = normalizeModelLabel(tab.harness, tab.model);
      return { provider: norm.provider, model: norm.label, weight: 1 };
    });
    const projectName = session.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? "Chats";
    out.push({
      id: session.id,
      title: conversationTitle(session) || session.title || "Untitled session",
      hostKind: "local",
      hostId: "local",
      hostLabel: "Local",
      projectName,
      status,
      needsAttention: needs,
      archived: session.archived,
      canceled,
      modified: session.modified,
      created: session.created,
      lastMessageAt: session.lastMessageAt ?? null,
      estimatedHoursTotal: hours.total,
      estimatedHoursToday: hours.today,
      providers,
    });
  }

  for (const session of input.machineSessions) {
    const hasWaitingTab = session.tabs.some((tab) => tab.status === "waiting" || tab.pendingApprovals > 0);
    const hasWorkingTab = session.tabs.some((tab) => tab.status === "in_progress");
    const needs = hasWaitingTab || pipelineNeedsPerson(pipelinesBySession, session.id);
    const canceled = session.manualStatus === "canceled";
    const status: UnifiedSessionStatus = needs
      ? "needs_attention"
      : hasWorkingTab
        ? "running"
        : canceled
          ? "idle"
          : session.archived ||
              session.manualStatus === "done" ||
              (session.tabs.length > 0 && session.tabs.every((tab) => tab.status === "completed"))
            ? "done"
            : "idle";
    const providers = session.tabs.map((tab) => {
      const norm = normalizeModelLabel(tab.harness, null);
      return { provider: norm.provider, model: norm.label, weight: 1 };
    });
    out.push({
      id: session.id,
      title: session.title || session.projectName,
      hostKind: "machine",
      hostId: `machine:${session.machineId}`,
      hostLabel: session.machineName,
      projectName: session.projectName,
      status,
      needsAttention: needs,
      archived: session.archived,
      canceled,
      modified: session.modified,
      created: session.created,
      lastMessageAt: session.lastMessageAt ?? null,
      estimatedHoursTotal: hasWorkingTab ? 1 : 0.25,
      estimatedHoursToday: Date.parse(session.modified) >= nowMs - MS_PER_DAY ? 0.5 : 0,
      providers,
    });
  }

  for (const session of input.cloudSessions) {
    const hasWaitingTab = session.tabs.some((tab) => tab.status === "waiting" || tab.failure);
    const hasWorkingTab = session.tabs.some((tab) => tab.status === "in_progress");
    const needs = hasWaitingTab || pipelineNeedsPerson(pipelinesBySession, session.id);
    const canceled = session.manualStatus === "canceled";
    const status: UnifiedSessionStatus = needs
      ? "needs_attention"
      : hasWorkingTab
        ? "running"
        : canceled
          ? "idle"
          : session.archived ||
              session.manualStatus === "done" ||
              (session.tabs.length > 0 && session.tabs.every((tab) => tab.status === "completed"))
            ? "done"
            : "idle";
    const providers = session.tabs.map((tab) => {
      const norm = normalizeModelLabel(tab.harness, null);
      return { provider: norm.provider, model: norm.label, weight: 1 };
    });
    out.push({
      id: session.id,
      title: session.title || session.workspaceName,
      hostKind: "cloud",
      hostId: `cloud:${session.orgId}`,
      hostLabel: session.orgName,
      projectName: session.projectName,
      status,
      needsAttention: needs,
      archived: session.archived,
      canceled,
      modified: session.modified,
      created: session.created,
      lastMessageAt: session.lastMessageAt ?? null,
      estimatedHoursTotal: hasWorkingTab ? 1 : 0.25,
      estimatedHoursToday: Date.parse(session.modified) >= nowMs - MS_PER_DAY ? 0.5 : 0,
      providers,
    });
  }

  return out;
}

export function collectHostFilterOptions(sessions: readonly UnifiedPortfolioSession[]): HostFilterOption[] {
  const hosts = new Map<string, HostFilterOption>();
  hosts.set("local", { id: "local", label: "Local", hostKind: "local", count: 0 });
  for (const session of sessions) {
    if (session.archived) continue;
    const existing = hosts.get(session.hostId);
    if (existing) {
      existing.count += 1;
    } else {
      hosts.set(session.hostId, {
        id: session.hostId,
        label: session.hostLabel,
        hostKind: session.hostKind,
        count: 1,
      });
    }
  }
  const hostList = [...hosts.values()];
  const totalHosts = hostList.length;
  return [
    { id: "all", label: `All hosts (${totalHosts})`, hostKind: "all", count: sessions.filter((s) => !s.archived).length },
    ...hostList,
  ];
}

export function selectWorkstreamRows(input: {
  sections: readonly LocalSection[];
  reportsState: WorkstreamReportsState;
  sessions: readonly UnifiedPortfolioSession[];
  hostFilter?: string;
  nowMs?: number;
}): WorkstreamRowViewModel[] {
  const nowMs = input.nowMs ?? Date.now();
  const hostFilter = input.hostFilter ?? "all";
  const allById = new Map(input.sessions.map((s) => [s.id, s]));
  const filteredSessions = hostFilter === "all"
    ? input.sessions
    : input.sessions.filter((s) => s.hostId === hostFilter);
  const filteredById = new Map(filteredSessions.map((s) => [s.id, s]));

  const workstreamSections = input.sections.map(asWorkstreamSection);
  const sorted = [...workstreamSections].sort((a, b) => {
    const pa = a.workstream?.priority ?? Number.MAX_SAFE_INTEGER;
    const pb = b.workstream?.priority ?? Number.MAX_SAFE_INTEGER;
    if (pa !== pb) return pa - pb;
    return input.sections.indexOf(a) - input.sections.indexOf(b);
  });

  return sorted.map((section, index) => {
    const meta = section.workstream ?? null;
    const report = input.reportsState.reports[section.id] ?? null;
    const rank = meta?.priority ?? index + 1;
    const previousPriority = meta?.previousPriority ?? null;
    const priorityDelta: "up" | "down" | null =
      previousPriority != null && previousPriority !== rank
        ? rank < previousPriority
          ? "up"
          : "down"
        : null;

    const threads: UnifiedPortfolioSession[] = [];
    for (const sid of section.sessions) {
      const found = filteredById.get(sid);
      if (found) threads.push(found);
    }

    const openThreads = threads.filter((t) => !t.archived);
    const archivedThreads = threads.filter((t) => t.archived);
    const runningThreads = openThreads.filter((t) => t.status === "running");
    const needsAttentionCount = openThreads.filter((t) => t.needsAttention).length;
    const idleCount = openThreads.filter((t) => t.status === "idle" || t.status === "done").length;

    const localRunningCount = runningThreads.filter((t) => t.hostKind === "local").length;
    const remoteRunningCount = runningThreads.length - localRunningCount;
    const hostParts: string[] = [];
    if (localRunningCount > 0) hostParts.push(`${localRunningCount} local`);
    const remoteByHost = new Map<string, number>();
    for (const t of runningThreads) {
      if (t.hostKind !== "local") remoteByHost.set(t.hostLabel, (remoteByHost.get(t.hostLabel) ?? 0) + 1);
    }
    for (const [label, count] of remoteByHost) hostParts.push(`${count} ${label}`);
    const hostBreakdown = hostParts.join(" · ");

    const configuredState: WorkstreamState = meta?.state ?? "active";
    const effectiveState: WorkstreamRowViewModel["effectiveState"] =
      configuredState === "paused"
        ? "paused"
        : configuredState === "completed"
          ? "completed"
          : runningThreads.length > 0
            ? "running"
            : configuredState === "queued"
              ? "queued"
              : "idle";

    const milestones = report?.milestones ?? [];
    const doneMilestones = milestones.filter((m) => m.status === "done").length;
    const totalMilestones = milestones.length;
    let estHoursSum = 0;
    let hasEst = false;
    let unsizedMilestones = 0;
    for (const m of milestones) {
      if (m.status === "done") continue;
      if (typeof m.estHoursLeft === "number" && Number.isFinite(m.estHoursLeft)) {
        estHoursSum += m.estHoursLeft;
        hasEst = true;
      } else {
        unsizedMilestones += 1;
      }
    }

    const managers: ResolvedManagerThread[] = (meta?.managerSessionIds ?? []).map((sid) => {
      const found = allById.get(sid);
      return {
        sessionId: sid,
        title: found?.title ?? "Manager thread",
        hostLabel: found?.hostLabel ?? "Local",
        running: found?.status === "running",
        needsAttention: found?.needsAttention ?? false,
      };
    });

    // 7-day shipped sparkline (oldest day index 0 -> today index 6)
    const shippedByDay = [0, 0, 0, 0, 0, 0, 0];
    const startOfTodayMs = nowMs - (nowMs % MS_PER_DAY);
    const addShippedStamp = (iso?: string | null) => {
      if (!iso) return;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return;
      const daysAgo = Math.floor((startOfTodayMs + MS_PER_DAY - 1 - ms) / MS_PER_DAY);
      if (daysAgo >= 0 && daysAgo < 7) {
        shippedByDay[6 - daysAgo] += 1;
      }
    };
    for (const m of milestones) {
      if (m.status === "done") addShippedStamp(m.updatedAt);
    }
    for (const t of threads) {
      if (!t.canceled && (t.archived || t.status === "done")) addShippedStamp(t.lastMessageAt ?? t.modified);
    }
    const shippedThisWeek = shippedByDay.reduce((acc, n) => acc + n, 0);

    let agentHoursTotal = 0;
    let agentHoursToday = 0;
    const providerWeights = new Map<string, { provider: string; model: string; weight: number }>();
    for (const t of threads) {
      agentHoursTotal += t.estimatedHoursTotal;
      agentHoursToday += t.estimatedHoursToday;
      for (const p of t.providers) {
        const key = `${p.provider}:${p.model}`;
        const prev = providerWeights.get(key);
        if (prev) prev.weight += p.weight;
        else providerWeights.set(key, { ...p });
      }
    }
    const totalWeight = [...providerWeights.values()].reduce((acc, v) => acc + v.weight, 0);
    const providerMix: ProviderModelShare[] = totalWeight > 0
      ? [...providerWeights.values()]
          .sort((a, b) => b.weight - a.weight)
          .slice(0, 4)
          .map((item) => ({
            provider: item.provider,
            model: item.model,
            label: item.model,
            color: colorForModelLabel(item.model),
            pct: Math.round((item.weight / totalWeight) * 100),
            weight: item.weight,
          }))
      : [];

    return {
      section,
      id: section.id,
      name: section.name,
      rank,
      previousPriority,
      priorityDelta,
      priorityBasis: meta?.priorityBasis ?? null,
      priorityUpdatedAt: meta?.priorityUpdatedAt ?? null,
      quotaShareTarget: meta?.quotaShareTarget ?? null,
      configuredState,
      effectiveState,
      runningCount: runningThreads.length,
      openCount: openThreads.length,
      idleCount,
      archivedCount: archivedThreads.length,
      needsAttentionCount,
      localRunningCount,
      remoteRunningCount,
      hostBreakdown,
      goal: report?.goal ?? "",
      finishLine: report?.finishLine ?? "",
      cadenceNote: report?.cadenceNote ?? null,
      milestones,
      doneMilestones,
      totalMilestones,
      estHoursLeft: hasEst ? estHoursSum : null,
      unsizedMilestones,
      reportUpdatedAt: report?.updatedAt ?? null,
      reportUpdatedByLabel: report?.updatedByLabel ?? null,
      managers,
      shippedByDay,
      shippedThisWeek,
      agentHoursTotal,
      agentHoursToday,
      providerMix,
      threads,
    };
  });
}

/** Combined hook for Portfolio views: reads local, paired-machine, and cloud sessions with needsPerson attention state. */
export function useUnifiedPortfolioSessions(): UnifiedPortfolioSession[] {
  const store = useSessionStore();
  const localFacts = useSessionRowFacts(store.sessions);
  const machineSessions = useMachineDashboard(true);
  const cloudSessions = useCloudDashboard(true);
  const pipelines = useIssuePipelines();
  return useMemo(
    () =>
      buildUnifiedPortfolioSessions({
        localSessions: store.sessions,
        machineSessions,
        cloudSessions,
        pipelines,
        localFacts,
      }),
    [store.sessions, machineSessions, cloudSessions, pipelines, localFacts],
  );
}

/**
 * Lightweight nav indicator for ProjectRail's Portfolio destination row:
 * shows peak over-budget pace (e.g. `4.1×`) when quota pace is over budget,
 * or active workstream running count when running threads exist.
 */
export function usePortfolioNavIndicator(enabled = true): {
  pillText: string | null;
  tone: "error" | "add" | "warning" | null;
  statusLabel: string | null;
} {
  const { sections } = useLocalSections();
  const store = useSessionStore();
  const machineSessions = useMachineDashboard();
  const cloudSessions = useCloudDashboard();
  const quotaState = useSyncExternalStore(
    enabled ? subscribeQuota : subscribeNoop,
    () => (enabled ? getQuotaRangeState("6h") : DEFAULT_QUOTA_STATE),
    () => DEFAULT_QUOTA_STATE,
  );
  useEffect(() => {
    if (!enabled) return;
    const release = acquireQuotaSubscription();
    if (!getQuotaRangeState("6h").loaded && !getQuotaRangeState("6h").loading) {
      void refreshPortfolioQuotaPace("6h");
    }
    return release;
  }, [enabled]);

  return useMemo(() => {
    if (!enabled) {
      return { pillText: null, tone: null, statusLabel: null };
    }
    const snapshot = pruneExpiredPortfolioQuotaSnapshot(quotaState.snapshot);
    if (snapshot && snapshot.windows.length > 0) {
      const hasExhausted = snapshot.windows.some((w) => w.status === "exhausted");
      let peak = 0;
      let hasOverWithoutRatio = false;
      for (const w of snapshot.windows) {
        if (typeof w.xBudget === "number" && w.xBudget > peak) peak = w.xBudget;
        if (w.status === "over" && w.xBudget == null) hasOverWithoutRatio = true;
      }
      if (hasExhausted) {
        return {
          pillText: "0%",
          tone: "error",
          statusLabel: "Quota exhausted",
        };
      }
      if (peak > 1.0) {
        return {
          pillText: `${peak.toFixed(1)}×`,
          tone: "error",
          statusLabel: `Over budget (${peak.toFixed(1)}×)`,
        };
      }
      if (hasOverWithoutRatio || snapshot.overBudgetCount > 0) {
        return {
          pillText: "Over",
          tone: "error",
          statusLabel: "Over reserve budget",
        };
      }
    }

    const workstreamSessionIds = new Set<string>();
    for (const sec of sections) {
      const ws = asWorkstreamSection(sec);
      if (ws.workstream) {
        for (const sid of sec.sessions) workstreamSessionIds.add(sid);
      }
    }
    if (workstreamSessionIds.size === 0) {
      return { pillText: null, tone: null, statusLabel: null };
    }

    let running = 0;
    for (const s of store.sessions) {
      if (!s.archived && workstreamSessionIds.has(s.id) && s.tabs.some((t) => t.status === "in_progress")) {
        running += 1;
      }
    }
    for (const s of machineSessions) {
      if (!s.archived && workstreamSessionIds.has(s.id) && s.tabs.some((t) => t.status === "in_progress")) {
        running += 1;
      }
    }
    for (const s of cloudSessions) {
      if (!s.archived && workstreamSessionIds.has(s.id) && s.tabs.some((t) => t.status === "in_progress")) {
        running += 1;
      }
    }

    if (running > 0) {
      return {
        pillText: String(running),
        tone: "add",
        statusLabel: running === 1 ? "1 running" : `${running} running`,
      };
    }
    return { pillText: null, tone: null, statusLabel: null };
  }, [enabled, quotaState.snapshot, sections, store.sessions, machineSessions, cloudSessions]);
}

// ---- Formatting Helpers -----------------------------------------------------

export function formatRelativeTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "never";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "just now";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} d ago`;
}

export function formatDurationHours(hours?: number | null): string {
  if (hours == null || !Number.isFinite(hours)) return "–";
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `~${mins} m`;
  }
  if (hours < 24) {
    const whole = Math.floor(hours);
    const mins = Math.round((hours - whole) * 60);
    return mins >= 10 ? `~${whole} h ${mins} m` : `~${Math.round(hours)} h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = Math.round(hours % 24);
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatResetsIn(hours?: number | null): string {
  if (hours == null || !Number.isFinite(hours)) return "–";
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (hours < 24) return `${Math.round(hours)}h`;
  const days = Math.floor(hours / 24);
  const rem = Math.round(hours % 24);
  return rem > 0 ? `${days}d ${rem}h` : `${days}d`;
}

export function formatAgentHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return "0 h";
  if (hours < 1) return `${hours.toFixed(1)} h`;
  return `${Math.round(hours)} h`;
}

export function formatDayHeading(iso: string, nowMs = Date.now()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Recent";
  const now = new Date(nowMs);
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const yesterday = new Date(nowMs - MS_PER_DAY);
  const isYesterday =
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate();
  const shortDate = date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  if (sameDay) return `Today · ${shortDate}`;
  if (isYesterday) return `Yesterday · ${shortDate}`;
  return shortDate;
}
