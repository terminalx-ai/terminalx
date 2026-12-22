import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { FIRST_RUN_PERMISSION_MODE } from "@terminalx/portable/agentSettings";
import { agent, api, errorMessage, invoke } from "@/lib/api";
import { getPrefs } from "@/lib/prefs";
import { getSessionStore } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";

export type WorkstreamMilestoneStatus =
  | "not_started"
  | "in_progress"
  | "done"
  | "blocked";

export interface WorkstreamMilestone {
  id: string;
  title: string;
  status: WorkstreamMilestoneStatus;
  estHoursLeft?: number | null;
  basis?: string | null;
  updatedAt: string;
}

export interface WorkstreamMilestoneInput {
  id?: string;
  title: string;
  status: WorkstreamMilestoneStatus;
  estHoursLeft?: number | null;
  basis?: string | null;
  updatedAt?: string;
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
  portfolioManagerSessionId: string | null;
  reports: Record<string, WorkstreamReport>;
}

export interface PublishWorkstreamReportInput {
  sectionId: string;
  goal: string;
  finishLine: string;
  cadenceNote?: string | null;
  milestones: WorkstreamMilestoneInput[];
  updatedBySessionId?: string | null;
  updatedByLabel?: string | null;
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

export interface ChangelogPage {
  entries: ChangelogEntry[];
  hasMore: boolean;
  nextBefore?: string | null;
}

export interface AppendWorkstreamChangelogInput {
  sectionId?: string | null;
  kind: ChangelogKind;
  summary: string;
  detail?: string | null;
  actorSessionId?: string | null;
  actorLabel?: string | null;
  revertEditId?: string | null;
}

export interface WorkstreamReportsSnapshot extends WorkstreamReportsState {
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

export interface WorkstreamChangelogSnapshot {
  entries: ChangelogEntry[];
  hasMore: boolean;
  nextBefore: string | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

export interface PortfolioManagerSkill {
  id: "portfolio-manager";
  name: string;
  description: string;
  prompt: string;
}

export interface CreatePortfolioManagerOptions {
  harness?: string;
  model?: string;
  permissionMode?: string | null;
  prompt?: string;
}

export const WORKSTREAMS_CHANGED_EVENT = "workstreams_changed";

/**
 * Built-in opt-in starter playbook for a Portfolio Manager thread.
 * Teaches the agent how to inspect workstreams, quota pace, reports, and
 * changelog, curate standing priorities, publish crisp milestones, and log
 * decisions while strictly respecting user permissions.
 */
export const PORTFOLIO_MANAGER_STARTER_PROMPT = [
  "You are the Portfolio Manager for this TerminalX workspace.",
  "",
  "## Operating Loop",
  "1. Inspect the current portfolio before making recommendations or changes:",
  "   - Call `sections_list` to review active workstreams, their priority order, and assigned manager threads.",
  "   - Call `quota_pace_get` to inspect burn rate, remaining headroom, and weekly quota pacing across providers.",
  "   - Call `workstream_report_get` to read existing goals, finish lines, cadence notes, and milestone estimates.",
  "   - Call `workstream_changelog_list` and `sessions_list` to understand recent decisions and live thread activity.",
  "2. Curate standing priorities:",
  "   - Keep the top workstreams clear, ranked, and grounded in concrete finish lines.",
  "   - Highlight quota pressure or stalled workstreams and recommend balanced staffing before burn spikes.",
  "3. Publish crisp, evidence-backed workstream reports:",
  "   - Use `workstream_report_publish` to keep each workstream's goal, finish line, and milestones up to date.",
  "   - Give every active milestone a realistic `estHoursLeft` and concise `basis` (PR, commit, worker, or blocker).",
  "   - Mark milestones `done` only when verified; newly completed milestones are automatically logged.",
  "4. Maintain a transparent audit trail:",
  "   - Use `workstream_changelog_append` with `priority_change`, `quota_rebalance`, or `decision` whenever you rebalance capacity, reprioritize, or record a portfolio decision.",
  "",
  "## Permission & Safety Boundaries",
  "- Never modify user settings, escalate permissions, or bypass approval gates.",
  "- Respect the tab's permission mode: if write tools are unavailable or refused, present a concise plan and wait for the user.",
  "- Never delete user work; prefer reversible sidebar organization and ask the user before pausing active workstreams, archiving running threads, or changing top standing priorities.",
  "",
  "Start by reading `sections_list`, `quota_pace_get`, `workstream_report_get`, and recent `workstream_changelog_list`, then give me a concise portfolio briefing and ask what you should prioritize first.",
].join("\n");

export const PORTFOLIO_MANAGER_SKILL: PortfolioManagerSkill = {
  id: "portfolio-manager",
  name: "Portfolio Manager",
  description:
    "Inspect workstream sections, quota pace, reports, and changelog; curate standing priorities, publish crisp milestones, and log decisions.",
  prompt: PORTFOLIO_MANAGER_STARTER_PROMPT,
};

type WorkstreamReportsOutcome =
  | { ok: true; data: WorkstreamReportsState }
  | { ok: false; cause: unknown };

let reportsState: WorkstreamReportsSnapshot = {
  portfolioManagerSessionId: null,
  reports: {},
  loaded: false,
  loading: false,
  error: null,
};
let reportsRequestSeq = 0;
let activeReportsOutcome: Promise<WorkstreamReportsOutcome> | null = null;
let latestReportsOutcome: WorkstreamReportsOutcome | null = null;

const reportsListeners = new Set<() => void>();
const subscribeReports = (listener: () => void) => {
  reportsListeners.add(listener);
  return () => {
    reportsListeners.delete(listener);
  };
};

function setReportsState(patch: Partial<WorkstreamReportsSnapshot>) {
  reportsState = { ...reportsState, ...patch };
  for (const listener of reportsListeners) listener();
}

export function getWorkstreamReports(): WorkstreamReportsSnapshot {
  return reportsState;
}

const EMPTY_CHANGELOG_SNAPSHOT: WorkstreamChangelogSnapshot = {
  entries: [],
  hasMore: false,
  nextBefore: null,
  loaded: false,
  loading: false,
  error: null,
};

interface ChangelogBucket {
  filter: ChangelogFilter;
  snapshot: WorkstreamChangelogSnapshot;
  listeners: Set<() => void>;
}

const changelogBuckets = new Map<string, ChangelogBucket>();

function normalizeFilter(filter?: ChangelogFilter): ChangelogFilter {
  const sectionId = filter?.sectionId?.trim() || null;
  const kind = filter?.kind ?? null;
  const limit = filter?.limit;
  const before = filter?.before?.trim() || null;
  return {
    ...(sectionId ? { sectionId } : {}),
    ...(kind ? { kind } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(before ? { before } : {}),
  };
}

function filterKey(filter?: ChangelogFilter): string {
  const n = normalizeFilter(filter);
  return JSON.stringify([n.sectionId ?? null, n.kind ?? null, n.limit ?? null, n.before ?? null]);
}

function getOrCreateBucket(filter?: ChangelogFilter): ChangelogBucket {
  const normalized = normalizeFilter(filter);
  const key = filterKey(normalized);
  let bucket = changelogBuckets.get(key);
  if (!bucket) {
    bucket = {
      filter: normalized,
      snapshot: { ...EMPTY_CHANGELOG_SNAPSHOT },
      listeners: new Set(),
    };
    changelogBuckets.set(key, bucket);
  }
  return bucket;
}

function updateBucket(bucket: ChangelogBucket, patch: Partial<WorkstreamChangelogSnapshot>) {
  bucket.snapshot = { ...bucket.snapshot, ...patch };
  for (const listener of bucket.listeners) listener();
}

function toQueryArg(filter?: ChangelogFilter): Record<string, unknown> | null {
  const normalized = normalizeFilter(filter);
  const query: Record<string, unknown> = {};
  if (normalized.sectionId) query.sectionId = normalized.sectionId;
  if (normalized.kind) query.kind = normalized.kind;
  if (normalized.limit !== undefined) query.limit = normalized.limit;
  if (normalized.before) query.before = normalized.before;
  return Object.keys(query).length > 0 ? query : null;
}

export async function refreshWorkstreamReports(): Promise<WorkstreamReportsState> {
  const seq = ++reportsRequestSeq;
  setReportsState({ loading: true });
  let selfPromise: Promise<WorkstreamReportsOutcome> | null = null;
  const outcomePromise = (async (): Promise<WorkstreamReportsOutcome> => {
    try {
      const saved = await invoke<WorkstreamReportsState>("workstreams_reports_get");
      const next: WorkstreamReportsState = {
        portfolioManagerSessionId: saved?.portfolioManagerSessionId ?? null,
        reports: saved?.reports ?? {},
      };
      if (seq === reportsRequestSeq) {
        const outcome: WorkstreamReportsOutcome = { ok: true, data: next };
        latestReportsOutcome = outcome;
        setReportsState({ ...next, loaded: true, loading: false, error: null });
        return outcome;
      }
      const newer = activeReportsOutcome;
      return newer && newer !== selfPromise
        ? await newer
        : (latestReportsOutcome ?? {
            ok: true,
            data: {
              portfolioManagerSessionId: reportsState.portfolioManagerSessionId,
              reports: reportsState.reports,
            },
          });
    } catch (cause) {
      if (seq === reportsRequestSeq) {
        const outcome: WorkstreamReportsOutcome = { ok: false, cause };
        latestReportsOutcome = outcome;
        setReportsState({ loading: false, error: errorMessage(cause) });
        return outcome;
      }
      const newer = activeReportsOutcome;
      return newer && newer !== selfPromise
        ? await newer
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
    throw finalOutcome.cause;
  }
  return finalOutcome.data;
}

export async function refreshWorkstreamChangelog(
  filter?: ChangelogFilter,
): Promise<ChangelogPage> {
  const bucket = getOrCreateBucket(filter);
  updateBucket(bucket, { loading: true });
  try {
    const page = await invoke<ChangelogPage>("workstreams_changelog_list", {
      query: toQueryArg(bucket.filter),
    });
    const normalizedPage: ChangelogPage = {
      entries: page?.entries ?? [],
      hasMore: Boolean(page?.hasMore),
      nextBefore: page?.nextBefore ?? null,
    };
    updateBucket(bucket, {
      entries: normalizedPage.entries,
      hasMore: normalizedPage.hasMore,
      nextBefore: normalizedPage.nextBefore ?? null,
      loaded: true,
      loading: false,
      error: null,
    });
    return normalizedPage;
  } catch (cause) {
    updateBucket(bucket, { loading: false, error: errorMessage(cause) });
    throw cause;
  }
}

async function loadMoreWorkstreamChangelog(filter?: ChangelogFilter): Promise<ChangelogPage | null> {
  const bucket = getOrCreateBucket(filter);
  const cursor = bucket.snapshot.nextBefore;
  if (!bucket.snapshot.hasMore || !cursor || bucket.snapshot.loading) {
    return null;
  }
  updateBucket(bucket, { loading: true });
  try {
    const page = await invoke<ChangelogPage>("workstreams_changelog_list", {
      query: toQueryArg({ ...bucket.filter, before: cursor }),
    });
    const seen = new Set(bucket.snapshot.entries.map((entry) => entry.id));
    const merged = [
      ...bucket.snapshot.entries,
      ...(page?.entries ?? []).filter((entry) => !seen.has(entry.id)),
    ];
    const normalizedPage: ChangelogPage = {
      entries: page?.entries ?? [],
      hasMore: Boolean(page?.hasMore),
      nextBefore: page?.nextBefore ?? null,
    };
    updateBucket(bucket, {
      entries: merged,
      hasMore: normalizedPage.hasMore,
      nextBefore: normalizedPage.nextBefore ?? null,
      loaded: true,
      loading: false,
      error: null,
    });
    return normalizedPage;
  } catch (cause) {
    updateBucket(bucket, { loading: false, error: errorMessage(cause) });
    throw cause;
  }
}

function refreshActiveChangelogs() {
  for (const bucket of changelogBuckets.values()) {
    if (bucket.listeners.size > 0 || bucket.snapshot.loaded) {
      void refreshWorkstreamChangelog(bucket.filter).catch(() => {});
    }
  }
}

let booting: Promise<void> | undefined;

export function bootWorkstreamsStore(): Promise<void> {
  return (booting ??= (async () => {
    try {
      await listen(WORKSTREAMS_CHANGED_EVENT, () => {
        void refreshWorkstreamReports().catch(() => {});
        refreshActiveChangelogs();
      });
      await listen("local_runtime_reattached", () => {
        void refreshWorkstreamReports().catch(() => {});
        refreshActiveChangelogs();
      });
    } catch {
      // Outside a Tauri webview there is no event stream; direct reads still work.
    }
    try {
      await refreshWorkstreamReports();
    } catch {
      // Error is stored on reportsState for callers to render.
    }
  })());
}

export function useWorkstreamReports(): WorkstreamReportsSnapshot {
  useEffect(() => {
    void bootWorkstreamsStore();
  }, []);
  return useSyncExternalStore(subscribeReports, getWorkstreamReports, getWorkstreamReports);
}

export function useWorkstreamChangelog(filter?: ChangelogFilter) {
  const sectionId = filter?.sectionId ?? null;
  const kind = filter?.kind ?? null;
  const limit = filter?.limit;
  const before = filter?.before ?? null;

  const stableFilter = useMemo<ChangelogFilter>(
    () => normalizeFilter({ sectionId, kind, limit, before }),
    [sectionId, kind, limit, before],
  );
  const key = useMemo(() => filterKey(stableFilter), [stableFilter]);

  const subscribe = useCallback(
    (listener: () => void) => {
      const bucket = getOrCreateBucket(stableFilter);
      bucket.listeners.add(listener);
      return () => {
        bucket.listeners.delete(listener);
      };
    },
    [key, stableFilter],
  );

  const getSnapshot = useCallback(() => {
    return changelogBuckets.get(key)?.snapshot ?? EMPTY_CHANGELOG_SNAPSHOT;
  }, [key]);

  useEffect(() => {
    void bootWorkstreamsStore();
    void refreshWorkstreamChangelog(stableFilter).catch(() => {});
  }, [key, stableFilter]);

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const refresh = useCallback(
    () => refreshWorkstreamChangelog(stableFilter),
    [stableFilter],
  );
  const loadMore = useCallback(
    () => loadMoreWorkstreamChangelog(stableFilter),
    [stableFilter],
  );

  return {
    ...snapshot,
    refresh,
    loadMore,
  };
}

export async function publishWorkstreamReport(
  input: PublishWorkstreamReportInput,
): Promise<WorkstreamReport> {
  const seq = ++reportsRequestSeq;
  let savedReport!: WorkstreamReport;
  const outcomePromise = (async (): Promise<WorkstreamReportsOutcome> => {
    try {
      const saved = await invoke<WorkstreamReport>("workstreams_report_publish", { input });
      savedReport = saved;
      const nextData: WorkstreamReportsState = {
        portfolioManagerSessionId: reportsState.portfolioManagerSessionId,
        reports: {
          ...reportsState.reports,
          [saved.sectionId]: saved,
        },
      };
      if (seq === reportsRequestSeq) {
        const outcome: WorkstreamReportsOutcome = { ok: true, data: nextData };
        latestReportsOutcome = outcome;
        setReportsState({
          reports: nextData.reports,
          loaded: true,
          loading: false,
          error: null,
        });
        return outcome;
      }
      void refreshWorkstreamReports().catch(() => {});
      return { ok: true, data: nextData };
    } catch (cause) {
      if (seq === reportsRequestSeq) {
        const outcome: WorkstreamReportsOutcome = { ok: false, cause };
        latestReportsOutcome = outcome;
        setReportsState({ loading: false, error: errorMessage(cause) });
        return outcome;
      }
      return { ok: false, cause };
    } finally {
      if (seq === reportsRequestSeq) {
        activeReportsOutcome = null;
      }
    }
  })();
  activeReportsOutcome = outcomePromise;
  const outcome = await outcomePromise;
  if (!outcome.ok) {
    throw outcome.cause;
  }
  refreshActiveChangelogs();
  return savedReport;
}

export async function appendWorkstreamChangelog(
  input: AppendWorkstreamChangelogInput,
): Promise<ChangelogEntry> {
  const entry = await invoke<ChangelogEntry>("workstreams_changelog_append", { input });
  refreshActiveChangelogs();
  return entry;
}

export async function setPortfolioManager(
  sessionId: string | null,
  options?: { onlyIfNoLiveManager?: boolean },
): Promise<WorkstreamReportsState> {
  const seq = ++reportsRequestSeq;
  const outcomePromise = (async (): Promise<WorkstreamReportsOutcome> => {
    try {
      const payload = options?.onlyIfNoLiveManager
        ? { sessionId, onlyIfNoLiveManager: true }
        : { sessionId };
      const saved = await invoke<WorkstreamReportsState>("workstreams_portfolio_manager_set", payload);
      const next: WorkstreamReportsState = {
        portfolioManagerSessionId: saved?.portfolioManagerSessionId ?? null,
        reports: saved?.reports ?? reportsState.reports,
      };
      if (seq === reportsRequestSeq) {
        const outcome: WorkstreamReportsOutcome = { ok: true, data: next };
        latestReportsOutcome = outcome;
        setReportsState({ ...next, loaded: true, loading: false, error: null });
        return outcome;
      }
      void refreshWorkstreamReports().catch(() => {});
      return { ok: true, data: next };
    } catch (cause) {
      if (seq === reportsRequestSeq) {
        const outcome: WorkstreamReportsOutcome = { ok: false, cause };
        latestReportsOutcome = outcome;
        setReportsState({ loading: false, error: errorMessage(cause) });
        return outcome;
      }
      return { ok: false, cause };
    } finally {
      if (seq === reportsRequestSeq) {
        activeReportsOutcome = null;
      }
    }
  })();
  activeReportsOutcome = outcomePromise;
  const outcome = await outcomePromise;
  if (!outcome.ok) {
    throw outcome.cause;
  }
  return outcome.data;
}

async function resolveDefaultHarness(explicit?: string): Promise<string> {
  if (explicit && explicit.trim()) return explicit.trim();
  try {
    const harnesses = await api.listHarnesses();
    const available = harnesses.find((h) => h.available);
    if (available?.id) return available.id;
    if (harnesses[0]?.id) return harnesses[0].id;
  } catch {
    // Fall back to default agent harness if harness listing is unavailable.
  }
  return "claude";
}

/**
 * Create a new Portfolio Manager thread initialized with the opt-in starter
 * playbook and designate it as `portfolioManagerSessionId`.
 */
export async function createPortfolioManagerThread(
  projectPath?: string,
  options?: CreatePortfolioManagerOptions,
): Promise<SessionEntry> {
  const harness = await resolveDefaultHarness(options?.harness);
  const explicitMode =
    typeof options?.permissionMode === "string" && options.permissionMode.trim()
      ? options.permissionMode.trim()
      : null;
  const permissionMode = explicitMode ?? (getPrefs().lastMode || FIRST_RUN_PERMISSION_MODE);
  const tab = {
    harness,
    ...(options?.model ? { model: options.model } : {}),
    permissionMode,
  };
  const trimmedProject = projectPath?.trim();
  const session = trimmedProject
    ? await api.createSession({
        projectPath: trimmedProject,
        cwd: trimmedProject,
        title: "Portfolio Manager",
        useWorktree: false,
        onMain: true,
        tab,
      })
    : await api.createQuickChat({
        title: "Portfolio Manager",
        tab,
      });

  await setPortfolioManager(session.id, { onlyIfNoLiveManager: true });

  const firstTab = session.tabs[0];
  const prompt = options?.prompt ?? PORTFOLIO_MANAGER_STARTER_PROMPT;
  if (firstTab) {
    try {
      await agent.ensureStarted(session.id, firstTab.id);
    } catch {
      // Headless or already-started harnesses still accept agent.send directly.
    }
    const latest = await refreshWorkstreamReports();
    if (latest.portfolioManagerSessionId !== session.id) {
      throw new Error("Portfolio Manager changed before the briefing could be delivered.");
    }
    const liveSession =
      typeof getSessionStore === "function"
        ? getSessionStore().sessions.find((s) => s.id === session.id)
        : undefined;
    if (liveSession?.archived) {
      throw new Error("Portfolio Manager session was archived before the briefing could be delivered.");
    }
    if (typeof agent.sendToPortfolioManager === "function") {
      await agent.sendToPortfolioManager(session.id, firstTab.id, prompt);
    } else {
      await agent.send(session.id, firstTab.id, prompt);
    }
  }

  return session;
}

/** Reset module store state between unit tests. */
export function resetWorkstreamsStoreForTests() {
  booting = undefined;
  reportsRequestSeq += 1;
  activeReportsOutcome = null;
  latestReportsOutcome = null;
  reportsState = {
    portfolioManagerSessionId: null,
    reports: {},
    loaded: false,
    loading: false,
    error: null,
  };
  reportsListeners.clear();
  changelogBuckets.clear();
}
