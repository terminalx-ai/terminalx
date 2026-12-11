/**
 * PRO-643: Non-UI data hooks and pure helpers for:
 * - Usage statistics + calendar heatmap matrix builder (`stats.usage`)
 * - Rate-limit quota windows (`status.quotas`)
 * - Host process resources monitor & Driver tracked-process kill (`status.resources`, `status.killProcess`)
 * - Preview URLs / Forwarded Ports list (`ports.list`)
 * - Read-only Remote Visual Snapshots (`visual.snapshot`)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DeviceScope,
  ForwardedPortInfo,
  HostApi,
  QuotaWindowInfo,
  RpcMutationResult,
  StatsDailyBucket,
  StatsUsageResult,
  StatusKillProcessResult,
  StatusQuotasResult,
  StatusResourcesResult,
  VisualSnapshotParams,
  VisualSnapshotResult,
  VisualSnapshotSource,
} from "./host-api";

export const STATS_RESOURCES_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to view usage statistics, rate-limit quotas, and host resources.";
export const PREVIEWS_SNAPSHOTS_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to view forwarded ports and remote visual snapshots.";
export const KILL_PROCESS_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot stop host processes.";

export type HeatmapIntensity = 0 | 1 | 2 | 3 | 4;

export interface UsageHeatmapCell {
  /** ISO date `YYYY-MM-DD`. */
  day: string;
  /** 0 = Sunday .. 6 = Saturday. */
  weekday: number;
  totalTokens: number;
  claudeTokens: number;
  codexTokens: number;
  intensity: HeatmapIntensity;
  /** True when the cell falls inside the requested date window. */
  inRange: boolean;
}

export interface UsageHeatmapMatrix {
  /** Column-major weeks (`weeks[weekIdx][weekday 0..6]`). */
  weeks: UsageHeatmapCell[][];
  maxDailyTokens: number;
  totalTokens: number;
  activeDays: number;
  currentStreakDays: number;
  rangeStart: string;
  rangeEnd: string;
}

function parseIsoDayUtc(day: string): Date | null {
  const match = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const date = Number(match[3]);
  const d = new Date(Date.UTC(year, month, date));
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatIsoDayUtc(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDaysUtc(date: Date, delta: number): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + delta);
  return next;
}

function intensityForTokens(tokens: number, maxTokens: number): HeatmapIntensity {
  if (tokens <= 0 || maxTokens <= 0) return 0;
  const ratio = tokens / maxTokens;
  if (ratio >= 0.75) return 4;
  if (ratio >= 0.5) return 3;
  if (ratio >= 0.25) return 2;
  return 1;
}

/**
 * Builds a deterministic 7-row (Sun..Sat) × N-week calendar heatmap matrix from
 * `stats.usage` daily buckets with quartile intensity levels `0..4` and streak counts.
 */
export function buildUsageHeatmap(
  daily: readonly StatsDailyBucket[],
  options: { rangeEnd?: string; weeks?: number } = {},
): UsageHeatmapMatrix {
  const weekCount = Math.max(1, Math.min(52, Math.floor(options.weeks ?? 12)));
  const byDay = new Map<string, StatsDailyBucket>();
  let maxDailyTokens = 0;
  let totalTokens = 0;
  let latestBucketDay: string | null = null;

  for (const bucket of daily) {
    byDay.set(bucket.day, bucket);
    if (bucket.totalTokens > maxDailyTokens) maxDailyTokens = bucket.totalTokens;
    totalTokens += bucket.totalTokens;
    if (!latestBucketDay || bucket.day > latestBucketDay) latestBucketDay = bucket.day;
  }

  const anchorDate =
    (options.rangeEnd ? parseIsoDayUtc(options.rangeEnd) : null) ??
    (latestBucketDay ? parseIsoDayUtc(latestBucketDay) : null) ??
    parseIsoDayUtc(formatIsoDayUtc(new Date()))!;

  // Align the final column to end on Saturday of anchorDate's week.
  const endOfGrid = addDaysUtc(anchorDate, 6 - anchorDate.getUTCDay());
  const startOfGrid = addDaysUtc(endOfGrid, -(weekCount * 7 - 1));

  const weeks: UsageHeatmapCell[][] = [];
  let activeDays = 0;
  for (let w = 0; w < weekCount; w += 1) {
    const column: UsageHeatmapCell[] = [];
    for (let dow = 0; dow < 7; dow += 1) {
      const date = addDaysUtc(startOfGrid, w * 7 + dow);
      const dayStr = formatIsoDayUtc(date);
      const inRange = date.getTime() <= anchorDate.getTime();
      const bucket = inRange ? byDay.get(dayStr) : undefined;
      const tokens = bucket?.totalTokens ?? 0;
      if (inRange && tokens > 0) activeDays += 1;
      column.push({
        day: dayStr,
        weekday: dow,
        totalTokens: tokens,
        claudeTokens: bucket?.claudeTokens ?? 0,
        codexTokens: bucket?.codexTokens ?? 0,
        intensity: inRange ? intensityForTokens(tokens, maxDailyTokens) : 0,
        inRange,
      });
    }
    weeks.push(column);
  }

  // Current streak ending at anchorDate (or anchorDate - 1 if today has 0 so far).
  let currentStreakDays = 0;
  let cursor = anchorDate;
  if ((byDay.get(formatIsoDayUtc(cursor))?.totalTokens ?? 0) === 0) {
    cursor = addDaysUtc(cursor, -1);
  }
  for (let i = 0; i < weekCount * 7; i += 1) {
    const key = formatIsoDayUtc(cursor);
    if ((byDay.get(key)?.totalTokens ?? 0) > 0) {
      currentStreakDays += 1;
      cursor = addDaysUtc(cursor, -1);
    } else {
      break;
    }
  }

  return {
    weeks,
    maxDailyTokens,
    totalTokens,
    activeDays,
    currentStreakDays,
    rangeStart: formatIsoDayUtc(startOfGrid),
    rangeEnd: formatIsoDayUtc(anchorDate),
  };
}

export interface QuotaPressureSummary {
  status: "ok" | "near_limit" | "limited";
  peakUsedPercent: number;
  peakWindow: QuotaWindowInfo | null;
  nextResetInMs: number | null;
}

/** Summarizes quota utilization pressure across all reported rate-limit windows. */
export function summarizeQuotaPressure(
  windows: readonly QuotaWindowInfo[],
  nowMs: number = Date.now(),
): QuotaPressureSummary {
  if (windows.length === 0) {
    return { status: "ok", peakUsedPercent: 0, peakWindow: null, nextResetInMs: null };
  }
  let peakWindow = windows[0]!;
  for (const w of windows) {
    if (w.usedPercent > peakWindow.usedPercent) peakWindow = w;
  }
  const peakUsedPercent = Math.max(0, Math.min(100, peakWindow.usedPercent));
  const status: QuotaPressureSummary["status"] =
    peakUsedPercent >= 98 ? "limited" : peakUsedPercent >= 80 ? "near_limit" : "ok";
  const nextResetInMs =
    typeof peakWindow.resetsAt === "number" ? Math.max(0, peakWindow.resetsAt - nowMs) : null;
  return { status, peakUsedPercent, peakWindow, nextResetInMs };
}

/** Allowlists only `http:` and `https:` preview URLs for one-tap browser open. */
export function isOpenablePreviewUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Builds a safe `data:` URI for a bounded `visual.snapshot` response, or null when unavailable/truncated. */
export function buildVisualSnapshotDataUri(snapshot: VisualSnapshotResult | null): string | null {
  if (!snapshot || !snapshot.available || snapshot.truncated) return null;
  if (!snapshot.dataBase64) return null;
  if (snapshot.mimeType !== "image/jpeg" && snapshot.mimeType !== "image/png") return null;
  return `data:${snapshot.mimeType};base64,${snapshot.dataBase64}`;
}

// ---------------------------------------------------------------------------
// 1. Stats, Quotas & Host Resources Hook (`statsResources: 1`)
// ---------------------------------------------------------------------------

export type StatsResourcesApi = Pick<
  HostApi,
  "hasStatsResources" | "deviceScope" | "statsUsage" | "statusQuotas" | "statusResources" | "statusKillProcess"
>;

export interface UseStatsResourcesOptions {
  api: StatsResourcesApi | null;
  days?: number;
  heatmapWeeks?: number;
  autoLoad?: boolean;
}

export function useStatsResources(options: UseStatsResourcesOptions) {
  const { api, days = 84, heatmapWeeks = 12, autoLoad = true } = options;

  const [supported, setSupported] = useState<boolean | null>(null);
  const [scope, setScope] = useState<DeviceScope | null>(null);
  const [loading, setLoading] = useState(false);
  const [killingProcessId, setKillingProcessId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [usage, setUsage] = useState<StatsUsageResult | null>(null);
  const [quotas, setQuotas] = useState<StatusQuotasResult | null>(null);
  const [resources, setResources] = useState<StatusResourcesResult | null>(null);

  const genRef = useRef(0);
  const canDrive = scope === "driver";

  const refresh = useCallback(
    async (forceRefresh = false) => {
      const gen = ++genRef.current;
      if (!api) {
        setSupported(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [has, deviceScope] = await Promise.all([api.hasStatsResources(), api.deviceScope()]);
        if (gen !== genRef.current) return;
        setSupported(has);
        setScope(deviceScope);
        if (!has) {
          setUsage(null);
          setQuotas(null);
          setResources(null);
          setLoading(false);
          return;
        }
        const [usageRes, quotasRes, resourcesRes] = await Promise.all([
          api.statsUsage({ days, ...(forceRefresh ? { refresh: true } : {}) }),
          api.statusQuotas({ ...(forceRefresh ? { refresh: true } : {}) }),
          api.statusResources(),
        ]);
        if (gen !== genRef.current) return;
        setUsage(usageRes);
        setQuotas(quotasRes);
        setResources(resourcesRes);
      } catch (cause) {
        if (gen === genRef.current) {
          setError(cause instanceof Error ? cause.message : "Could not load host stats and resources.");
        }
      } finally {
        if (gen === genRef.current) setLoading(false);
      }
    },
    [api, days],
  );

  useEffect(() => {
    if (autoLoad) void refresh();
  }, [autoLoad, refresh]);

  const refreshResources = useCallback(async () => {
    if (!api) return null;
    try {
      const next = await api.statusResources();
      setResources(next);
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not refresh host resources.");
      return null;
    }
  }, [api]);

  const killProcess = useCallback(
    async (processId: string, confirmed?: boolean): Promise<RpcMutationResult<StatusKillProcessResult>> => {
      if (!api || !canDrive) {
        return { ok: false, message: KILL_PROCESS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setKillingProcessId(processId);
      setError(null);
      try {
        const res = await api.statusKillProcess({
          processId,
          ...(confirmed !== undefined ? { confirmed } : {}),
        });
        if (!res.ok) {
          setError(res.message);
          return res;
        }
        if (res.value.killed) {
          setResources((prev) =>
            prev
              ? { ...prev, processes: prev.processes.filter((p) => p.processId !== processId) }
              : prev,
          );
        }
        return res;
      } finally {
        setKillingProcessId(null);
      }
    },
    [api, canDrive],
  );

  const heatmap = useMemo<UsageHeatmapMatrix | null>(() => {
    if (!usage) return null;
    return buildUsageHeatmap(usage.daily, { rangeEnd: usage.rangeEnd, weeks: heatmapWeeks });
  }, [usage, heatmapWeeks]);

  const quotaPressure = useMemo(
    () => summarizeQuotaPressure(quotas?.windows ?? []),
    [quotas?.windows],
  );

  const orphanedProcesses = useMemo(
    () => (resources?.processes ?? []).filter((p) => p.orphaned),
    [resources?.processes],
  );

  return {
    supported,
    unavailableMessage: supported === false ? STATS_RESOURCES_UNAVAILABLE_MESSAGE : null,
    canDrive,
    loading,
    killingProcessId,
    error,
    usage,
    heatmap,
    quotas,
    quotaPressure,
    resources,
    orphanedProcesses,
    refresh,
    refreshResources,
    killProcess,
  };
}

// ---------------------------------------------------------------------------
// 2. Preview URLs / Forwarded Ports & Visual Snapshots Hook (`previewsSnapshots: 1`)
// ---------------------------------------------------------------------------

export type PreviewsSnapshotsApi = Pick<
  HostApi,
  "hasPreviewsSnapshots" | "portsList" | "visualSnapshot"
>;

export interface UsePreviewsSnapshotsOptions {
  api: PreviewsSnapshotsApi | null;
  sessionId?: string | null;
  defaultSource?: "auto" | VisualSnapshotSource;
  maxWidth?: number;
  autoLoad?: boolean;
}

export function usePreviewsSnapshots(options: UsePreviewsSnapshotsOptions) {
  const { api, sessionId = null, defaultSource = "auto", maxWidth = 1024, autoLoad = true } = options;

  const [supported, setSupported] = useState<boolean | null>(null);
  const [loadingPorts, setLoadingPorts] = useState(false);
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [ports, setPorts] = useState<ForwardedPortInfo[]>([]);
  const [selectedSource, setSelectedSource] = useState<"auto" | VisualSnapshotSource>(defaultSource);
  const [selectedTargetId, setSelectedTargetId] = useState<string | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<VisualSnapshotResult | null>(null);

  const portsGen = useRef(0);
  const snapGen = useRef(0);

  const refreshPorts = useCallback(async () => {
    const gen = ++portsGen.current;
    if (!api) {
      setSupported(false);
      setPorts([]);
      return [];
    }
    setLoadingPorts(true);
    setError(null);
    try {
      const has = await api.hasPreviewsSnapshots();
      if (gen !== portsGen.current) return [];
      setSupported(has);
      if (!has) {
        setPorts([]);
        return [];
      }
      const res = await api.portsList(sessionId ? { sessionId } : {});
      if (gen !== portsGen.current) return [];
      setPorts(res.ports);
      return res.ports;
    } catch (cause) {
      if (gen === portsGen.current) {
        setError(cause instanceof Error ? cause.message : "Could not load forwarded ports.");
      }
      return [];
    } finally {
      if (gen === portsGen.current) setLoadingPorts(false);
    }
  }, [api, sessionId]);

  const refreshSnapshot = useCallback(
    async (overrides: VisualSnapshotParams = {}) => {
      const gen = ++snapGen.current;
      if (!api) {
        setSupported(false);
        setSnapshot(null);
        return null;
      }
      setLoadingSnapshot(true);
      setError(null);
      try {
        const has = await api.hasPreviewsSnapshots();
        if (gen !== snapGen.current) return null;
        setSupported(has);
        if (!has) {
          setSnapshot(null);
          return null;
        }
        const source = overrides.source ?? selectedSource;
        const targetId = overrides.targetId !== undefined ? overrides.targetId : selectedTargetId;
        const next = await api.visualSnapshot({
          source,
          ...(targetId ? { targetId } : {}),
          ...(sessionId ? { sessionId } : {}),
          maxWidth: overrides.maxWidth ?? maxWidth,
        });
        if (gen !== snapGen.current) return null;
        setSnapshot(next);
        return next;
      } catch (cause) {
        if (gen === snapGen.current) {
          setError(cause instanceof Error ? cause.message : "Could not capture remote visual snapshot.");
        }
        return null;
      } finally {
        if (gen === snapGen.current) setLoadingSnapshot(false);
      }
    },
    [api, sessionId, selectedSource, selectedTargetId, maxWidth],
  );

  const refresh = useCallback(async () => {
    await Promise.all([refreshPorts(), refreshSnapshot()]);
  }, [refreshPorts, refreshSnapshot]);

  useEffect(() => {
    if (autoLoad) void refresh();
  }, [autoLoad, refresh]);

  const selectSource = useCallback(
    async (source: "auto" | VisualSnapshotSource, targetId?: string) => {
      setSelectedSource(source);
      setSelectedTargetId(targetId);
      return refreshSnapshot({ source, targetId });
    },
    [refreshSnapshot],
  );

  const snapshotDataUri = useMemo(() => buildVisualSnapshotDataUri(snapshot), [snapshot]);

  return {
    supported,
    unavailableMessage: supported === false ? PREVIEWS_SNAPSHOTS_UNAVAILABLE_MESSAGE : null,
    loadingPorts,
    loadingSnapshot,
    loading: loadingPorts || loadingSnapshot,
    error,
    ports,
    selectedSource,
    selectedTargetId,
    snapshot,
    snapshotDataUri,
    availableTargets: snapshot?.availableTargets ?? [],
    refresh,
    refreshPorts,
    refreshSnapshot,
    selectSource,
  };
}
