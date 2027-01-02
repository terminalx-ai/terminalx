import { useEffect, useMemo, useRef, useState } from "react";
import { api, type SessionSummary } from "@/lib/api";
import { sessionStatus, type SessionEntry } from "@/types/session";

/**
 * The card snippets, fetched once and kept.
 *
 * The store holds no transcript, so what a session last said comes from the
 * backend reading log tails. That is a file read per session, so it is cached
 * and only redone when the session itself moved: the key carries the session's
 * modified stamp *and* its folded status, because a tab going from working to
 * waiting changes what the card must say while the frontend patches status
 * without touching `modified`.
 *
 * The cache is module state on purpose: leaving and re-entering the dashboard
 * then draws the cards it had, and only asks about what changed meanwhile.
 */

/** Slow enough to cost nothing, quick enough that a card is never stale for long. */
const REFRESH_MS = 30_000;

export const MAX_SUMMARIES_CACHE = 200;
export const MAX_SUMMARIES_CACHE_CEILING = 4_000;
const cache = new Map<string, { key: string; summary: SessionSummary }>();

export function summaryCacheCapacity(wantedCount: number): number {
  return Math.min(MAX_SUMMARIES_CACHE_CEILING, Math.max(MAX_SUMMARIES_CACHE, wantedCount));
}

function cacheTouch(sessionId: string, entry: { key: string; summary: SessionSummary }) {
  if (cache.has(sessionId)) cache.delete(sessionId);
  cache.set(sessionId, entry);
}

function pruneCache(cap: number, keepIds: ReadonlySet<string>) {
  if (cache.size <= cap) return;
  for (const id of cache.keys()) {
    if (cache.size <= cap) return;
    if (!keepIds.has(id)) cache.delete(id);
  }
  for (const id of cache.keys()) {
    if (cache.size <= cap) return;
    cache.delete(id);
  }
}

/** Merge fetched summaries into the module cache in O(N), keeping actively wanted rows ahead of older entries. */
export function mergeSummaryResults(wanted: readonly SessionEntry[], stale: readonly SessionEntry[], list: readonly SessionSummary[]): void {
  const cap = summaryCacheCapacity(wanted.length);
  const keepIds = new Set<string>();
  for (const s of wanted) {
    keepIds.add(s.id);
    if (keepIds.size >= cap) break;
  }
  const keys = new Map<string, string>();
  for (const s of stale) keys.set(s.id, cacheKey(s));
  const returned = new Set<string>();
  for (const summary of list) {
    returned.add(summary.sessionId);
    cacheTouch(summary.sessionId, { key: keys.get(summary.sessionId) ?? "", summary });
  }
  // A session whose tab has never been written answers with nothing;
  // remember that too, or it is asked about on every render.
  for (const s of stale) {
    if (!returned.has(s.id)) {
      cacheTouch(s.id, { key: keys.get(s.id) ?? cacheKey(s), summary: empty(s) });
    }
  }
  pruneCache(cap, keepIds);
}

export function clearSummariesCache(): void {
  cache.clear();
}

export function cacheKey(s: SessionEntry): string {
  return `${s.modified}:${sessionStatus(s)}`;
}

function empty(s: SessionEntry): SessionSummary {
  return { sessionId: s.id, tabId: s.activeTab ?? "", lastPrompt: null, lastReply: null, waitingOn: null, updatedAt: s.modified };
}

export interface Summaries {
  get: (sessionId: string) => SessionSummary | undefined;
  /** True only while the first fetch is in flight, so cards can hold skeletons. */
  loading: boolean;
}

export function useSessionSummaries(sessions: SessionEntry[], enabled: boolean): Summaries {
  const [version, setVersion] = useState(0);
  const [fetching, setFetching] = useState(false);
  const [tick, setTick] = useState(0);
  // Cap the active window at the cache ceiling so even huge inputs preserve top rows without eviction thrash.
  const active = sessions.length > MAX_SUMMARIES_CACHE_CEILING ? sessions.slice(0, MAX_SUMMARIES_CACHE_CEILING) : sessions;
  // The effect reads the sessions through a ref so its dependency can be the
  // signature string rather than an array that is new on every render.
  const latest = useRef(active);
  latest.current = active;
  const lastTick = useRef(tick);
  const signature = active.map((s) => `${s.id}@${cacheKey(s)}`).join("|");

  useEffect(() => {
    if (!enabled) return;
    const wanted = latest.current;
    // A timer tick refreshes everything; a store change only what moved.
    const refreshAll = tick !== lastTick.current;
    lastTick.current = tick;
    const stale = refreshAll ? wanted : wanted.filter((s) => cache.get(s.id)?.key !== cacheKey(s));
    if (!stale.length) return;
    let live = true;
    setFetching(true);
    void api
      .sessionSummaries(stale.map((s) => s.id))
      .then((list) => {
        if (!live) return;
        mergeSummaryResults(wanted, stale, list);
        setVersion((v) => v + 1);
      })
      .catch(() => {
        /* outside a webview, or the index moved under us; cards degrade to titles */
      })
      .finally(() => {
        if (live) setFetching(false);
      });
    return () => {
      live = false;
    };
  }, [signature, enabled, tick]);

  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => {
      // Nothing changes while the window is hidden, so nothing needs re-reading.
      if (typeof document === "undefined" || document.visibilityState === "visible") setTick((t) => t + 1);
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [enabled]);

  return useMemo(() => {
    const known = active.some((s) => cache.has(s.id));
    return {
      get: (sessionId: string) => cache.get(sessionId)?.summary,
      loading: fetching && !known,
    };
    // `signature` stands in for the sessions and `version` says the cache moved,
    // so neither the array's identity nor the cache needs watching directly.
  }, [signature, version, fetching]);
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
