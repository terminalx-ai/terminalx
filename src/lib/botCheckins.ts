/**
 * Shared client store and plain-word formatters for bounded bot check-ins.
 * Watched per bot id, refreshed on `bot_checkins_changed` events and on a
 * quiet 30-second interval while visible.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { botsApi } from "@/lib/api";
import type { BotCheckin } from "@/types/botCheckins";

const EMPTY: BotCheckin[] = [];

type Entry = {
  checkins: BotCheckin[];
  watchers: number;
  timer: number | null;
  reading: Promise<void> | null;
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let eventUnsub: (() => void) | null = null;
let eventListening = false;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function notify() {
  for (const listener of [...listeners]) listener();
}

function entry(botId: string): Entry {
  let held = entries.get(botId);
  if (!held) {
    held = { checkins: EMPTY, watchers: 0, timer: null, reading: null };
    entries.set(botId, held);
  }
  return held;
}

function ensureEventListener() {
  if (eventListening) return;
  eventListening = true;
  Promise.resolve()
    .then(() =>
      listen<{ botId?: string }>("bot_checkins_changed", (event) => {
        const botId = event.payload?.botId;
        if (botId && entries.has(botId)) {
          void refreshBotCheckins(botId);
        } else {
          for (const [id, held] of entries) {
            if (held.watchers > 0) void refreshBotCheckins(id);
          }
        }
      }),
    )
    .then(
      (unsub) => {
        eventUnsub = unsub;
      },
      () => {
        eventListening = false;
      },
    );
}

/** Refresh pending check-ins for `botId`. */
export function refreshBotCheckins(botId: string): Promise<void> {
  const held = entry(botId);
  if (held.reading) return held.reading;
  held.reading = Promise.resolve()
    .then(() => botsApi.checkinsList({ id: botId, includeClosed: false }))
    .then(
      (response) => {
        held.checkins = Array.isArray(response?.checkins)
          ? response.checkins.filter((c) => c.state === "pending")
          : EMPTY;
      },
      () => {
        // Keep previous check-ins on transient errors so the chat line does not flicker.
      },
    )
    .finally(() => {
      held.reading = null;
      notify();
    });
  return held.reading;
}

function applyUpdated(botId: string, updated: BotCheckin) {
  const held = entry(botId);
  if (updated.state === "pending" && updated.remaining > 0) {
    const exists = held.checkins.some((c) => c.id === updated.id);
    held.checkins = exists
      ? held.checkins.map((c) => (c.id === updated.id ? updated : c))
      : [...held.checkins, updated];
  } else {
    held.checkins = held.checkins.filter((c) => c.id !== updated.id);
  }
  notify();
}

/** Trigger a pending check-in immediately and update the store. */
export async function runCheckinNow(botId: string, checkinId: string): Promise<BotCheckin> {
  const { checkin } = await botsApi.checkinRunNow(checkinId);
  if (checkin) applyUpdated(botId, checkin);
  return checkin;
}

/** Cancel a pending check-in and remove it from the active store. */
export async function cancelBotCheckin(botId: string, checkinId: string): Promise<BotCheckin> {
  const { checkin } = await botsApi.checkinCancel(checkinId);
  if (checkin) applyUpdated(botId, checkin);
  return checkin;
}

/** Pending check-ins for `botId`. */
export function useBotCheckins(botId: string | null): BotCheckin[] {
  const checkins = useSyncExternalStore(
    subscribe,
    () => (botId ? entries.get(botId)?.checkins ?? EMPTY : EMPTY),
  );
  useEffect(() => {
    if (!botId) return;
    ensureEventListener();
    const held = entry(botId);
    held.watchers += 1;
    if (held.watchers === 1) {
      void refreshBotCheckins(botId);
      held.timer = window.setInterval(() => void refreshBotCheckins(botId), 30_000);
    }
    return () => {
      held.watchers -= 1;
      if (held.watchers === 0 && held.timer !== null) {
        window.clearInterval(held.timer);
        held.timer = null;
      }
    };
  }, [botId]);
  return checkins;
}

/** Pending check-ins scoped to a single bot chat session. */
export function useSessionCheckins(botId: string | null, sessionId: string | null): BotCheckin[] {
  const all = useBotCheckins(botId);
  return useMemo(() => {
    if (!sessionId) return EMPTY;
    const filtered = all.filter((c) => c.sessionId === sessionId && c.state === "pending");
    return filtered.length > 0 ? filtered : EMPTY;
  }, [all, sessionId]);
}

/** Format a future RFC3339 timestamp as a short relative countdown such as `"in 3 min"`. */
export function formatCheckinIn(nextAt: string, nowMs: number = Date.now()): string {
  const target = Date.parse(nextAt);
  if (!Number.isFinite(target)) return "soon";
  const diffSec = Math.floor((target - nowMs) / 1000);
  if (diffSec <= 0) return "soon";
  if (diffSec < 60) return "in <1 min";
  if (diffSec < 3600) {
    const mins = Math.max(1, Math.round(diffSec / 60));
    return `in ${mins} min`;
  }
  if (diffSec < 86_400) {
    const hrs = Math.max(1, Math.round(diffSec / 3600));
    return `in ${hrs} hr`;
  }
  const days = Math.max(1, Math.round(diffSec / 86_400));
  return `in ${days} d`;
}

/** Quiet single-line copy under a bot's message: `"Checks again in 3 min · up to 2 more times"`. */
export function formatCheckinLine(
  checkin: Pick<BotCheckin, "nextAt" | "remaining">,
  nowMs: number = Date.now(),
): string {
  const when = formatCheckinIn(checkin.nextAt, nowMs);
  const lead = when === "soon" ? "Checks again soon" : `Checks again ${when}`;
  const times = checkin.remaining === 1 ? "up to 1 more time" : `up to ${checkin.remaining} more times`;
  return `${lead} · ${times}`;
}

/** Concise remaining count for Right Panel rows (`"2 left"`). */
export function formatRemainingCount(remaining: number): string {
  return `${remaining} left`;
}

/** Reset cached check-ins and timers between tests. */
export function resetBotCheckinsForTests() {
  for (const held of entries.values()) {
    if (held.timer !== null) window.clearInterval(held.timer);
  }
  entries.clear();
  listeners.clear();
  if (eventUnsub) {
    eventUnsub();
    eventUnsub = null;
  }
  eventListening = false;
}
