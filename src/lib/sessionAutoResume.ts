import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { GOES_ON_GRACE_MS, goesOnSoon } from "@terminalx/portable/goesOn";
import { limitTime } from "@terminalx/portable/heldQueue";
import { formatResetCountdown } from "@/lib/statusTime";
import type { RecoveryKind } from "@/types/events";

/** Exact prompt dispatched once a rate-limit reset window passes. */
export const AUTO_RESUME_PROMPT = "Continue where you left off.";
/** Backend event emitted whenever an auto-resume timer changes state. */
export const SESSION_AUTO_RESUME_EVENT = "session_auto_resume_changed";
/** Maximum allowed wait duration before auto-resume fires (24 hours). */
export const MAX_AUTO_RESUME_WAIT_MS = 24 * 60 * 60 * 1000;
/** Default user snooze increment (15 minutes). */
export const DEFAULT_AUTO_RESUME_SNOOZE_MS = 15 * 60 * 1000;
/** Maximum automatic resumes per turn/window. */
export const MAX_AUTO_RESUME_ATTEMPTS = 3;
/** How long after a reset a chat on a cloud VM is sent on from here: its own runtime, where it does so, is first. */
const REMOTE_RESET_BUFFER_MS = 30_000;
/** Two resets this close are the same one. */
const SAME_RESET_MS = 60_000;
/** A timer this late was held up by a computer that slept. */
const LATE_MS = 5_000;
/** The longest a browser's timer can wait; a longer one would fire at once. */
const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;
/** Since when this window can have seen a limit. */
const WINDOW_OPENED_AT = Date.now();

export type AutoResumeStatus =
  | "armed"
  | "snoozed"
  | "dispatching"
  | "dispatched"
  | "cancelled"
  | "exhausted"
  | "failed";

export interface AutoResumeEntry {
  sessionId: string;
  tabId: string;
  dispatchId: string;
  status: AutoResumeStatus;
  resetsAtMs: number;
  resumeAtMs: number;
  armedAtMs: number;
  updatedAtMs: number;
  window?: string | null;
  capped: boolean;
  attemptsUsed: number;
  maxAttempts: number;
  snoozeCount: number;
  isSwarmWorker: boolean;
  swarmId?: string | null;
  workerName?: string | null;
  cancelReason?: string | null;
  lastError?: string | null;
  /** Set for a turn that was cut off (`session_recovery/cut_off.rs`), and not for one that met a limit. */
  cutOff?: { cause: "disconnected" | "restarted"; unfinished?: string[] } | null;
}

export interface AutoResumeEvent {
  action: string;
  entry: AutoResumeEntry;
}

/** UI control surface shared between `RecoveryBanner` and `TurnBlock` `FailureCard`. */
export interface AutoResumeControls {
  entry: AutoResumeEntry;
  busy?: boolean;
  onCancel?: () => void | Promise<void>;
  onSnooze?: (snoozeMs?: number) => void | Promise<void>;
  onSwitchAccount?: () => void;
  switchAccountLabel?: string;
  /** Messages that go out after the chat has gone on. */
  queued?: number;
}

export function isAutoResumePending(entry: AutoResumeEntry | null | undefined): boolean {
  return entry?.status === "armed" || entry?.status === "snoozed";
}

/**
 * Which card shows a tab's timer, if any: the one rule for both, so that a message nobody wrote is always announced,
 * and once. `warning` is `RecoveryBanner`, `notice` is `CutOffTurnNotice`. It goes by what the runtime can leave:
 * - a usage limit's timer belongs to the limit's warning;
 * - a restart ends a turn with no warning (an orderly end) or with a lost connection's (a kill): the notice says it;
 * - a lost connection's belongs to its warning, or to the notice when that is gone and the timer still stands.
 * Under any other warning a timer is one left from before, and says nothing of this.
 */
export function timerCard(entry: AutoResumeEntry | null | undefined, recovery: RecoveryKind | null): "warning" | "notice" | null {
  if (!entry) return null;
  if (!entry.cutOff) return recovery === "usage_limit" ? "warning" : null;
  if (recovery && recovery !== "disconnected") return null;
  const stands = isAutoResumePending(entry) || entry.status === "dispatching";
  if (entry.cutOff.cause === "disconnected") return recovery ? "warning" : stands ? "notice" : null;
  // Restarted once more before it went on, or stopped with all others: only the person says whether it still should.
  // So it is after their no, as long as the restart's warning stands.
  const asks = entry.cancelReason === "restart_requires_confirmation" || entry.cancelReason === "all_stopped" || (entry.cancelReason === "user_cancelled" && recovery === "disconnected");
  return stands || entry.status === "exhausted" || asks ? "notice" : null;
}

/** Whether a time to go on by itself still holds; drawn again once it has run out. */
export function useGoesOnSoon(goesOnAt: number | null | undefined): boolean {
  const [, ranOut] = useState(0);
  const soon = goesOnSoon(goesOnAt);
  useEffect(() => {
    if (!soon || goesOnAt == null) return;
    const timer = setTimeout(() => ranOut((count) => count + 1), Math.min(Math.max(0, goesOnAt + GOES_ON_GRACE_MS - Date.now()), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [soon, goesOnAt]);
  return soon;
}

export function remainingAutoResumeBudget(entry: AutoResumeEntry): number {
  return Math.max(0, entry.maxAttempts - entry.attemptsUsed);
}

/**
 * Format the live countdown remaining until `resumeAtMs`.
 * Returns `"now"` once reached, or a compact human span such as `"14m 20s"` / `"2h 15m"`.
 */
export function formatAutoResumeCountdown(resumeAtMs: number, nowMs: number): string {
  const remainingMs = resumeAtMs - nowMs;
  if (remainingMs <= 0) return "now";
  if (remainingMs < 60_000) {
    return `${Math.max(1, Math.ceil(remainingMs / 1000))}s`;
  }
  if (remainingMs < 3_600_000) {
    const mins = Math.floor(remainingMs / 60_000);
    const secs = Math.floor((remainingMs % 60_000) / 1000);
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  return formatResetCountdown(resumeAtMs, nowMs, "") || "soon";
}

/** "2:10 AM", with its day when that is a day or more off: the time alone could be read as the next one. The queue says it the same way (`limitWaitText`). */
export function resumeClock(atMs: number, nowMs = Date.now()): string {
  return limitTime(atMs, nowMs);
}

/**
 * When the chat goes on by itself: at a time after a limit, in some seconds after a connection that was lost.
 * `resetSaid`: the reset the card names above. The time is left out only when it is that one, and not after a snooze.
 */
export function autoResumeText({ entry, queued = 0 }: Pick<AutoResumeControls, "entry" | "queued">, nowMs: number, resetSaid: number | null = null): string {
  if (entry.status === "dispatching") return "Going on now…";
  if (entry.status === "exhausted") return `It tried ${entry.attemptsUsed} ${entry.attemptsUsed === 1 ? "time" : "times"} and does not go on by itself any more`;
  if (entry.cutOff) return `Goes on in ${formatAutoResumeCountdown(entry.resumeAtMs, nowMs)}`;
  const then = queued > 0 ? `, then your ${queued === 1 ? "message follows" : `${queued} messages follow`}` : "";
  // The runtime waits two seconds more than the limit.
  const atReset = resetSaid !== null && entry.status === "armed" && !entry.capped && Math.abs(entry.resumeAtMs - resetSaid) < 60_000;
  return `${atReset ? "Goes on by itself" : `Goes on at ${resumeClock(entry.resumeAtMs, nowMs)}`}${then}`;
}

/**
 * Parse a structured reset timestamp (`resetsAt`, `resetAt`, `retry-after`) from
 * rate-limit error text or detail. Returns epoch milliseconds, or `null`.
 */
export function parseRateLimitResetMs(
  text: string,
  detail?: string,
  nowMs: number = Date.now(),
): number | null {
  const combined = detail ? `${text}\n${detail}` : text;

  const isoMatch = combined.match(
    /(?:"?(?:resets?[_-]?at)"?\s*[:=]\s*"?)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i,
  );
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > 1_577_836_800_000) return parsed;
  }

  const numMatch = combined.match(/(?:"?(?:resets?[_-]?at)"?\s*[:=]\s*"?)(\d{9,16})\b/i);
  if (numMatch) {
    const raw = Number(numMatch[1]);
    if (Number.isFinite(raw) && raw > 0) {
      const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
      if (ms > 1_577_836_800_000) return ms;
    }
  }

  const retryMsMatch = combined.match(/(?:"?retry[_-]?after[_-]?ms"?\s*[:=]\s*"?)(\d{1,10})\b/i);
  if (retryMsMatch) {
    const delta = Number(retryMsMatch[1]);
    if (Number.isFinite(delta) && delta > 0) {
      return nowMs + Math.min(delta, MAX_AUTO_RESUME_WAIT_MS);
    }
  }

  const retrySecMatch = combined.match(
    /(?:"?retry[_-]?after"?\s*[:=]\s*"?)(\d{1,7})(?:\s*(?:s|sec|secs|seconds))?\b/i,
  );
  if (retrySecMatch) {
    const secs = Number(retrySecMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return nowMs + Math.min(secs * 1000, MAX_AUTO_RESUME_WAIT_MS);
    }
  }

  return null;
}

export async function armSessionAutoResume(params: {
  sessionId: string;
  tabId: string;
  resetsAtMs: number;
  window?: string | null;
  isSwarmWorker?: boolean;
  swarmId?: string | null;
  workerName?: string | null;
}): Promise<AutoResumeEntry> {
  return invoke<AutoResumeEntry>("session_auto_resume_arm", {
    sessionId: params.sessionId,
    tabId: params.tabId,
    resetsAtMs: params.resetsAtMs,
    window: params.window ?? null,
    isSwarmWorker: params.isSwarmWorker ?? false,
    swarmId: params.swarmId ?? null,
    workerName: params.workerName ?? null,
  });
}

export async function cancelSessionAutoResume(
  sessionId: string,
  tabId: string,
  reason = "user_cancelled",
): Promise<AutoResumeEntry | null> {
  return invoke<AutoResumeEntry | null>("session_auto_resume_cancel", {
    sessionId,
    tabId,
    reason,
  });
}

export async function snoozeSessionAutoResume(
  sessionId: string,
  tabId: string,
  snoozeMs: number = DEFAULT_AUTO_RESUME_SNOOZE_MS,
): Promise<AutoResumeEntry | null> {
  return invoke<AutoResumeEntry | null>("session_auto_resume_snooze", {
    sessionId,
    tabId,
    snoozeMs,
  });
}

export async function getSessionAutoResume(
  sessionId: string,
  tabId: string,
): Promise<AutoResumeEntry | null> {
  return invoke<AutoResumeEntry | null>("session_auto_resume_get", {
    sessionId,
    tabId,
  });
}

export async function listSessionAutoResumes(): Promise<AutoResumeEntry[]> {
  return invoke<AutoResumeEntry[]>("session_auto_resume_list");
}

export async function subscribeSessionAutoResume(
  handler: (event: AutoResumeEvent) => void,
): Promise<UnlistenFn> {
  return listen<AutoResumeEvent>(SESSION_AUTO_RESUME_EVENT, (ev) => {
    if (ev.payload?.entry) {
      handler(ev.payload);
    }
  });
}

/**
 * Live auto-resume timer state and controls for a `(sessionId, tabId)` pair. An event sent while the runtime was away
 * never arrives, so the timer is read again when it is back, and whenever the tab's `goesOnAt` changes.
 */
export function useSessionAutoResume(
  sessionId: string | null | undefined,
  tabId: string | null | undefined,
  enabled = true,
  goesOnAt: number | null = null,
) {
  const [entry, setEntry] = useState<AutoResumeEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const genRef = useRef(0);
  const latestUpdatedAtRef = useRef(0);
  const readRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const gen = genRef.current + 1;
    genRef.current = gen;
    latestUpdatedAtRef.current = 0;

    if (!enabled || !sessionId || !tabId) {
      setEntry(null);
      return;
    }
    let active = true;
    const unlisten: UnlistenFn[] = [];
    let liveEvents = 0;
    const keep = (fn: UnlistenFn) => { if (active) unlisten.push(fn); else fn(); };
    const read = () => {
      const before = liveEvents;
      void getSessionAutoResume(sessionId, tabId)
        .then((current) => {
          // What came live during the read is newer than what it found.
          if (!active || liveEvents !== before) return;
          if (current && current.updatedAtMs < latestUpdatedAtRef.current) return;
          if (current) latestUpdatedAtRef.current = current.updatedAtMs;
          setEntry(current ?? null);
        })
        .catch(() => {
          // Outside the app, or while the runtime is away, what is known stays.
        });
    };

    // Subscribe BEFORE fetching initial state so a delayed initial fetch can never
    // overwrite a newer live backend event.
    void subscribeSessionAutoResume((ev) => {
      if (!active || genRef.current !== gen) return;
      if (ev.entry.sessionId !== sessionId || ev.entry.tabId !== tabId) return;
      liveEvents += 1;
      latestUpdatedAtRef.current = Math.max(latestUpdatedAtRef.current, ev.entry.updatedAtMs);
      if (ev.action === "cleared") {
        setEntry(null);
      } else {
        setEntry(ev.entry);
      }
    })
      .then((fn) => {
        keep(fn);
        if (!active) return;
        readRef.current = read;
        read();
      })
      .catch(() => {});
    void listen("local_runtime_reattached", read).then(keep).catch(() => {});

    return () => {
      active = false;
      readRef.current = null;
      for (const stop of unlisten) stop();
    };
  }, [enabled, sessionId, tabId]);

  useEffect(() => { readRef.current?.(); }, [goesOnAt]);

  const cancel = useCallback(async () => {
    if (!sessionId || !tabId) return;
    const gen = genRef.current;
    setBusy(true);
    try {
      const updated = await cancelSessionAutoResume(sessionId, tabId);
      if (genRef.current !== gen) return;
      if (updated && updated.updatedAtMs >= latestUpdatedAtRef.current) {
        latestUpdatedAtRef.current = updated.updatedAtMs;
        setEntry(updated);
      } else if (!updated) {
        setEntry(null);
      }
    } finally {
      if (genRef.current === gen) setBusy(false);
    }
  }, [sessionId, tabId]);

  const snooze = useCallback(
    async (snoozeMs: number = DEFAULT_AUTO_RESUME_SNOOZE_MS) => {
      if (!sessionId || !tabId) return;
      const gen = genRef.current;
      setBusy(true);
      try {
        const updated = await snoozeSessionAutoResume(sessionId, tabId, snoozeMs);
        if (genRef.current !== gen) return;
        if (updated && updated.updatedAtMs >= latestUpdatedAtRef.current) {
          latestUpdatedAtRef.current = updated.updatedAtMs;
          setEntry(updated);
        } else if (!updated) {
          setEntry(null);
        }
      } finally {
        if (genRef.current === gen) setBusy(false);
      }
    },
    [sessionId, tabId],
  );

  return { entry, busy, cancel, snooze };
}

// ---- client-side remote auto-resume store (D5: cloud VM auto-resume only, NEVER account-switch) ----

interface RemoteAutoResumeRecord {
  entry: AutoResumeEntry;
  timer: ReturnType<typeof setTimeout> | null;
  onFire: (prompt: string) => Promise<void> | void;
  canFire?: () => boolean;
  /** The turn that was refused, and when the limit resets, where that was told. */
  turn?: string;
  resetKnownMs?: number | null;
  /** It was late once already, and waited for the chat's news. */
  waitedForNews?: boolean;
}

const remoteAutoResumes = new Map<string, RemoteAutoResumeRecord>();
const remoteAutoResumeListeners = new Set<() => void>();

function remoteKey(sessionId: string, tabId: string): string {
  return `${sessionId}::${tabId}`;
}

function notifyRemoteAutoResume() {
  for (const listener of [...remoteAutoResumeListeners]) listener();
}

function clearRemoteTimer(rec: RemoteAutoResumeRecord) {
  if (rec.timer) {
    clearTimeout(rec.timer);
    rec.timer = null;
  }
}

function scheduleRemoteTimer(key: string, rec: RemoteAutoResumeRecord, nowMs = Date.now()) {
  clearRemoteTimer(rec);
  const delay = Math.min(Math.max(0, rec.entry.resumeAtMs - nowMs), LONGEST_TIMEOUT_MS);
  rec.timer = setTimeout(() => {
    rec.timer = null;
    const latest = remoteAutoResumes.get(key);
    if (!latest || latest !== rec) return;
    if (!isAutoResumePending(rec.entry)) return;
    const late = Date.now() - rec.entry.resumeAtMs;
    if (late < 0) return scheduleRemoteTimer(key, rec);
    // The computer slept over the time: what the chat did meanwhile is not here yet.
    if (late > LATE_MS && !rec.waitedForNews) {
      rec.waitedForNews = true;
      rec.timer = setTimeout(() => scheduleRemoteTimer(key, rec), REMOTE_RESET_BUFFER_MS);
      return;
    }
    if (rec.canFire && !rec.canFire()) {
      rec.entry = {
        ...rec.entry,
        status: "cancelled",
        cancelReason: "not_applicable",
        updatedAtMs: Date.now(),
      };
      notifyRemoteAutoResume();
      return;
    }
    const dispatchTime = Date.now();
    rec.entry = { ...rec.entry, status: "dispatching", updatedAtMs: dispatchTime };
    notifyRemoteAutoResume();
    void Promise.resolve(rec.onFire(AUTO_RESUME_PROMPT)).then(
      () => {
        if (remoteAutoResumes.get(key) !== rec) return;
        rec.entry = {
          ...rec.entry,
          status: "dispatched",
          attemptsUsed: rec.entry.attemptsUsed + 1,
          lastError: null,
          updatedAtMs: Date.now(),
        };
        notifyRemoteAutoResume();
      },
      (error: unknown) => {
        if (remoteAutoResumes.get(key) !== rec) return;
        rec.entry = {
          ...rec.entry,
          status: "failed",
          lastError: error instanceof Error ? error.message : String(error),
          updatedAtMs: Date.now(),
        };
        notifyRemoteAutoResume();
      },
    );
  }, delay);
}

/**
 * Arm a client-side auto-resume timer for a cloud/remote tab after a usage-limit error (D5).
 * Security invariant: never switches accounts on cloud workspaces; only sends `AUTO_RESUME_PROMPT`.
 */
export function armRemoteSessionAutoResume(params: {
  sessionId: string;
  tabId: string;
  resetsAtMs: number;
  window?: string | null;
  onFire: (prompt: string) => Promise<void> | void;
  canFire?: () => boolean;
  nowMs?: number;
  /** Wait for the time given, however far it is. */
  uncapped?: boolean;
}): AutoResumeEntry {
  const key = remoteKey(params.sessionId, params.tabId);
  const now = params.nowMs ?? Date.now();
  const prev = remoteAutoResumes.get(key);
  if (prev) clearRemoteTimer(prev);
  const attemptsUsed = prev?.entry.attemptsUsed ?? 0;
  const maxAttempts = MAX_AUTO_RESUME_ATTEMPTS;
  const maxResumeAt = params.uncapped ? Infinity : now + MAX_AUTO_RESUME_WAIT_MS;
  const capped = params.resetsAtMs > maxResumeAt;
  const resumeAtMs = Math.min(Math.max(params.resetsAtMs, now), maxResumeAt);
  const exhausted = attemptsUsed >= maxAttempts;

  const entry: AutoResumeEntry = {
    sessionId: params.sessionId,
    tabId: params.tabId,
    dispatchId: `remote-${params.sessionId}-${params.tabId}-${now}`,
    status: exhausted ? "exhausted" : "armed",
    resetsAtMs: params.resetsAtMs,
    resumeAtMs,
    armedAtMs: now,
    updatedAtMs: now,
    window: params.window ?? null,
    capped,
    attemptsUsed,
    maxAttempts,
    snoozeCount: 0,
    isSwarmWorker: false,
    cancelReason: null,
    lastError: null,
  };
  const rec: RemoteAutoResumeRecord = {
    entry,
    timer: null,
    onFire: params.onFire,
    canFire: params.canFire,
  };
  remoteAutoResumes.set(key, rec);
  if (!exhausted) scheduleRemoteTimer(key, rec, now);
  notifyRemoteAutoResume();
  return entry;
}

export function cancelRemoteSessionAutoResume(
  sessionId: string,
  tabId: string,
  reason = "user_cancelled",
): AutoResumeEntry | null {
  const key = remoteKey(sessionId, tabId);
  const rec = remoteAutoResumes.get(key);
  if (!rec) return null;
  clearRemoteTimer(rec);
  rec.entry = {
    ...rec.entry,
    status: "cancelled",
    cancelReason: reason,
    updatedAtMs: Date.now(),
  };
  notifyRemoteAutoResume();
  return rec.entry;
}

export function snoozeRemoteSessionAutoResume(
  sessionId: string,
  tabId: string,
  snoozeMs: number = DEFAULT_AUTO_RESUME_SNOOZE_MS,
  nowMs: number = Date.now(),
): AutoResumeEntry | null {
  const key = remoteKey(sessionId, tabId);
  const rec = remoteAutoResumes.get(key);
  if (!rec || !isAutoResumePending(rec.entry)) return null;
  // Never before the time it waits for.
  const maxResumeAt = Math.max(rec.entry.armedAtMs + MAX_AUTO_RESUME_WAIT_MS, rec.entry.resumeAtMs + snoozeMs);
  const nextResumeAt = Math.min(Math.max(rec.entry.resumeAtMs, nowMs) + snoozeMs, maxResumeAt);
  rec.entry = {
    ...rec.entry,
    status: "snoozed",
    resumeAtMs: nextResumeAt,
    capped: rec.entry.capped || nextResumeAt >= maxResumeAt,
    snoozeCount: rec.entry.snoozeCount + 1,
    updatedAtMs: nowMs,
  };
  scheduleRemoteTimer(key, rec, nowMs);
  notifyRemoteAutoResume();
  return rec.entry;
}

/**
 * A chat on a cloud VM stands at its usage limit: go on by itself once the limit has reset. Told again and again while
 * it stands there, so what is decided for a limit holds: its timer, the time it was put off to, and "Not now".
 */
export function followRemoteUsageLimit(params: {
  sessionId: string;
  tabId: string;
  /** The turn that was refused. */
  turn: string;
  hitAtMs: number;
  /** Null where the provider did not say. */
  resetsAtMs: number | null;
  window?: string | null;
  onFire: (prompt: string) => Promise<void> | void;
  canFire?: () => boolean;
}): void {
  const { sessionId, tabId, turn, hitAtMs } = params;
  const resetsAtMs = params.resetsAtMs !== null && Number.isFinite(params.resetsAtMs) ? params.resetsAtMs : null;
  const now = Date.now();
  const prev = remoteAutoResumes.get(remoteKey(sessionId, tabId));
  if (prev) {
    const known = prev.resetKnownMs ?? null;
    const sameReset = known === null || resetsAtMs === null ? known === resetsAtMs : Math.abs(known - resetsAtMs) < SAME_RESET_MS;
    if (prev.turn === turn && (sameReset || prev.entry.status !== "armed")) return;
    if (prev.entry.cancelReason === "user_cancelled" && sameReset) return;
  }
  // Not known: one try after a while, and only for a limit that was met while this window was open.
  const tried = (prev?.entry.attemptsUsed ?? 0) > 0;
  const at = resetsAtMs !== null ? resetsAtMs + REMOTE_RESET_BUFFER_MS
    : !tried && hitAtMs >= WINDOW_OPENED_AT ? hitAtMs + DEFAULT_AUTO_RESUME_SNOOZE_MS : 0;
  // Reset already: the card offers to go on, and the person decides.
  if ((resetsAtMs ?? at) <= now) {
    if (prev && isAutoResumePending(prev.entry)) cancelRemoteSessionAutoResume(sessionId, tabId, "not_applicable");
    return;
  }
  armRemoteSessionAutoResume({ ...params, resetsAtMs: at, nowMs: now, uncapped: true });
  const rec = remoteAutoResumes.get(remoteKey(sessionId, tabId))!;
  rec.turn = turn;
  rec.resetKnownMs = resetsAtMs;
}

/** The chat goes on well, or is gone: its timer ends, and its tries count anew. */
export function endRemoteSessionAutoResume(sessionId: string, tabId: string): void {
  const key = remoteKey(sessionId, tabId);
  const rec = remoteAutoResumes.get(key);
  if (!rec) return;
  clearRemoteTimer(rec);
  remoteAutoResumes.delete(key);
  notifyRemoteAutoResume();
}

/** A tab was closed: nothing is sent into it any more. */
export function endRemoteAutoResumesOfTab(tabId: string): void {
  for (const { entry } of [...remoteAutoResumes.values()]) if (entry.tabId === tabId) endRemoteSessionAutoResume(entry.sessionId, tabId);
}

export function getRemoteSessionAutoResume(
  sessionId: string,
  tabId: string,
): AutoResumeEntry | null {
  return remoteAutoResumes.get(remoteKey(sessionId, tabId))?.entry ?? null;
}

export function resetRemoteSessionAutoResumes(): void {
  for (const rec of remoteAutoResumes.values()) clearRemoteTimer(rec);
  remoteAutoResumes.clear();
  notifyRemoteAutoResume();
}

/**
 * Live client-side auto-resume state and controls for a cloud/remote `(sessionId, tabId)` pair (D5).
 * Returns the same `{ entry, busy, cancel, snooze }` shape as `useSessionAutoResume`, plus `follow` and `end`.
 */
export function useRemoteSessionAutoResume(
  sessionId: string | null | undefined,
  tabId: string | null | undefined,
  enabled = true,
  options?: {
    onFire?: (prompt: string) => Promise<void> | void;
    canFire?: () => boolean;
  },
) {
  const [entry, setEntry] = useState<AutoResumeEntry | null>(() =>
    enabled && sessionId && tabId ? getRemoteSessionAutoResume(sessionId, tabId) : null,
  );
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (!enabled || !sessionId || !tabId) {
      setEntry(null);
      return;
    }
    const fire = (prompt: string) => optionsRef.current?.onFire?.(prompt);
    const may = () => optionsRef.current?.canFire?.() ?? true;
    const sync = () => {
      const rec = remoteAutoResumes.get(remoteKey(sessionId, tabId));
      // A view that was closed and opened again answers for the timer from now on.
      if (rec && optionsRef.current?.onFire) {
        rec.onFire = fire;
        rec.canFire = may;
      }
      setEntry(rec?.entry ?? null);
    };
    sync();
    remoteAutoResumeListeners.add(sync);
    return () => {
      remoteAutoResumeListeners.delete(sync);
    };
  }, [enabled, sessionId, tabId]);

  const follow = useCallback(
    (limit: { turn: string; hitAtMs: number; resetsAtMs: number | null; window?: string | null }) => {
      if (!enabled || !sessionId || !tabId || !optionsRef.current?.onFire) return;
      followRemoteUsageLimit({
        sessionId,
        tabId,
        ...limit,
        onFire: (prompt) => optionsRef.current?.onFire?.(prompt),
        canFire: () => optionsRef.current?.canFire?.() ?? true,
      });
    },
    [enabled, sessionId, tabId],
  );

  const end = useCallback(() => {
    if (enabled && sessionId && tabId) endRemoteSessionAutoResume(sessionId, tabId);
  }, [enabled, sessionId, tabId]);

  const cancel = useCallback(async () => {
    if (!sessionId || !tabId) return;
    cancelRemoteSessionAutoResume(sessionId, tabId);
  }, [sessionId, tabId]);

  const snooze = useCallback(
    async (snoozeMs: number = DEFAULT_AUTO_RESUME_SNOOZE_MS) => {
      if (!sessionId || !tabId) return;
      snoozeRemoteSessionAutoResume(sessionId, tabId, snoozeMs);
    },
    [sessionId, tabId],
  );

  return { entry, busy: entry?.status === "dispatching", follow, end, cancel, snooze };
}
