import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { formatResetCountdown } from "@/lib/statusTime";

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
}

export function isAutoResumePending(entry: AutoResumeEntry | null | undefined): boolean {
  return entry?.status === "armed" || entry?.status === "snoozed";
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
 * Live auto-resume timer state and controls for a `(sessionId, tabId)` pair.
 */
export function useSessionAutoResume(
  sessionId: string | null | undefined,
  tabId: string | null | undefined,
  enabled = true,
) {
  const [entry, setEntry] = useState<AutoResumeEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const genRef = useRef(0);
  const latestUpdatedAtRef = useRef(0);

  useEffect(() => {
    const gen = genRef.current + 1;
    genRef.current = gen;
    latestUpdatedAtRef.current = 0;

    if (!enabled || !sessionId || !tabId) {
      setEntry(null);
      return;
    }
    let active = true;
    let unlisten: UnlistenFn | null = null;
    let sawLiveEvent = false;

    // Subscribe BEFORE fetching initial state so a delayed initial fetch can never
    // overwrite a newer live backend event.
    void subscribeSessionAutoResume((ev) => {
      if (!active || genRef.current !== gen) return;
      if (ev.entry.sessionId !== sessionId || ev.entry.tabId !== tabId) return;
      sawLiveEvent = true;
      latestUpdatedAtRef.current = Math.max(latestUpdatedAtRef.current, ev.entry.updatedAtMs);
      if (ev.action === "cleared") {
        setEntry(null);
      } else {
        setEntry(ev.entry);
      }
    })
      .then((fn) => {
        if (!active) {
          fn();
          return;
        }
        unlisten = fn;
        return getSessionAutoResume(sessionId, tabId)
          .then((current) => {
            if (!active || genRef.current !== gen || sawLiveEvent) return;
            if (current && current.updatedAtMs < latestUpdatedAtRef.current) return;
            if (current) latestUpdatedAtRef.current = current.updatedAtMs;
            setEntry(current ?? null);
          })
          .catch(() => {
            // Non-Tauri test environments or detached runtimes safely stay null.
          });
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
    };
  }, [enabled, sessionId, tabId]);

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
