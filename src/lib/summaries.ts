import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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

const MAX_SUMMARIES_CACHE = 200;
const rowListeners = new Set<() => void>();
const cache = new Map<string, { key: string; summary: SessionSummary }>();

function cacheSet(sessionId: string, entry: { key: string; summary: SessionSummary }) {
  if (cache.has(sessionId)) cache.delete(sessionId);
  cache.set(sessionId, entry);
  while (cache.size > MAX_SUMMARIES_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  for (const listener of rowListeners) listener();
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
  // The effect reads the sessions through a ref so its dependency can be the
  // signature string rather than an array that is new on every render.
  const latest = useRef(sessions);
  latest.current = sessions;
  const lastTick = useRef(tick);
  const signature = sessions.map((s) => `${s.id}@${cacheKey(s)}`).join("|");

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
        const keys = new Map(stale.map((s) => [s.id, cacheKey(s)]));
        for (const summary of list) {
          cacheSet(summary.sessionId, { key: keys.get(summary.sessionId) ?? "", summary });
        }
        // A session whose tab has never been written answers with nothing;
        // remember that too, or it is asked about on every render.
        for (const s of stale) {
          if (!list.some((x) => x.sessionId === s.id)) cacheSet(s.id, { key: cacheKey(s), summary: empty(s) });
        }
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
    const known = sessions.some((s) => cache.has(s.id));
    return {
      get: (sessionId: string) => cache.get(sessionId)?.summary,
      loading: fetching && !known,
    };
    // `signature` stands in for the sessions and `version` says the cache moved,
    // so neither the array's identity nor the cache needs watching directly.
  }, [signature, version, fetching]);
}

/**
 * One sidebar row's summary, from the same cache. Unlike a page of cards, a row
 * has no timer: the sidebar is always open, and each read opens the end of a
 * log per tab. It asks once when it comes into view while it wants the text,
 * and again only when its session moved (`cacheKey`). What several rows ask for
 * goes out in one call, one call at a time, and a session that keeps moving is
 * read again at most every `ROW_AGAIN_MS`.
 */
const ROW_BATCH_MS = 200;
const ROW_AGAIN_MS = 5_000;
const rowWants = new Map<string, SessionEntry>();
const rowReadAt = new Map<string, number>();
let rowTimer: ReturnType<typeof setTimeout> | undefined;
let rowReading = false;

function scheduleRows() {
  // Counted anew: a session waiting for its turn to be read again must not hold up one that has just come into view.
  clearTimeout(rowTimer);
  rowTimer = undefined;
  if (rowReading || !rowWants.size) return;
  const now = Date.now();
  const due = Math.min(...[...rowWants.keys()].map((id) => (rowReadAt.get(id) ?? 0) + ROW_AGAIN_MS));
  rowTimer = setTimeout(() => void readRows(), Math.max(ROW_BATCH_MS, due - now));
}

async function readRows() {
  rowTimer = undefined;
  const now = Date.now();
  for (const [id, at] of rowReadAt) if (now - at >= ROW_AGAIN_MS) rowReadAt.delete(id);
  // What was read by a page of cards meanwhile needs no second read.
  for (const [id, session] of rowWants) if (cache.get(id)?.key === cacheKey(session)) rowWants.delete(id);
  const batch = [...rowWants.values()].filter((session) => !rowReadAt.has(session.id));
  if (!batch.length) return scheduleRows();
  rowReading = true;
  for (const session of batch) {
    rowWants.delete(session.id);
    rowReadAt.set(session.id, now);
  }
  try {
    const list = await api.sessionSummaries(batch.map((session) => session.id));
    for (const session of batch) cacheSet(session.id, { key: cacheKey(session), summary: list.find((summary) => summary.sessionId === session.id) ?? empty(session) });
  } catch {
    // Without an answer a row falls back to its branch. The empty key makes the next reader ask again.
    for (const session of batch) if (!cache.has(session.id)) cacheSet(session.id, { key: "", summary: empty(session) });
  } finally {
    rowReading = false;
    scheduleRows();
  }
}

const subscribeRows = (listener: () => void) => {
  rowListeners.add(listener);
  return () => void rowListeners.delete(listener);
};

/** Undefined until it was read; `wanted` is false for a row out of view or with nothing to tell. */
export function useRowSummary(session: SessionEntry, wanted: boolean): SessionSummary | undefined {
  const latest = useRef(session);
  latest.current = session;
  const key = wanted ? cacheKey(session) : null;
  useEffect(() => {
    if (key === null) return;
    const { id } = latest.current;
    if (cache.get(id)?.key === key) return;
    rowWants.set(id, latest.current);
    scheduleRows();
    return () => void rowWants.delete(id);
  }, [session.id, key]);
  return useSyncExternalStore(subscribeRows, () => (wanted ? cache.get(session.id)?.summary : undefined));
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
