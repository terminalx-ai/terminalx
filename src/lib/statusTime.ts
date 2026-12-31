import { useEffect, useState, useSyncExternalStore } from "react";
import { recentTime } from "@/lib/time";

const MINUTE = 60_000;

export function formatResetCountdown(resetsAt: number | null, now: number, fallback: string): string {
  if (resetsAt == null) return fallback;
  const remaining = resetsAt - now;
  if (remaining <= 0) return "now";
  if (remaining < MINUTE) return "<1m";
  const minutes = Math.floor(remaining / MINUTE);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

export function nextCountdownDelay(resets: Array<number | null>, now: number): number | null {
  let next: number | null = null;
  for (const reset of resets) {
    if (reset == null || reset <= now) continue;
    const remaining = reset - now;
    const delay = remaining < MINUTE ? remaining + 1 : (remaining % MINUTE || MINUTE) + 1;
    next = next == null ? delay : Math.min(next, delay);
  }
  return next;
}

/** One timer for every countdown in the bar, scheduled to the next label boundary. */
export function useCountdownNow(resets: Array<number | null>): number {
  const [now, setNow] = useState(Date.now);
  const key = resets.join(",");
  useEffect(() => {
    const update = () => setNow(Date.now());
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  useEffect(() => {
    const current = Date.now();
    const delay = nextCountdownDelay(resets, current);
    if (delay == null) return;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
    // A primitive key avoids a new array retriggering the effect on every tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, now]);
  return Math.max(now, Date.now());
}

const minuteListeners = new Set<() => void>();
let minuteTimer: number | null = null;
const minutePassed = () => { for (const listener of [...minuteListeners]) listener(); };

/**
 * One clock for every age on screen: `listener` is called each minute, and when the window is looked at again, since a
 * hidden window's timers are held back. It runs only while something listens.
 */
function subscribeMinute(listener: () => void): () => void {
  minuteListeners.add(listener);
  if (minuteTimer === null) {
    minuteTimer = window.setInterval(minutePassed, MINUTE);
    window.addEventListener("focus", minutePassed);
    document.addEventListener("visibilitychange", minutePassed);
  }
  return () => {
    minuteListeners.delete(listener);
    if (minuteListeners.size || minuteTimer === null) return;
    window.clearInterval(minuteTimer);
    window.removeEventListener("focus", minutePassed);
    document.removeEventListener("visibilitychange", minutePassed);
    minuteTimer = null;
  };
}

/** `recentTime(iso)`, kept up to date. The label itself is what is compared, so only an age that reads differently is drawn again. */
export function useRecentTime(iso: string): string {
  const label = () => recentTime(iso);
  return useSyncExternalStore(subscribeMinute, label, label);
}

const today = () => new Date().toDateString();

/** For what says a time of today without its day: drawn again when the day is over, however long the window stands open. */
export function useToday(): string {
  return useSyncExternalStore(subscribeMinute, today, today);
}

const minute = () => Math.floor(Date.now() / MINUTE);

/** For what says an age ("5m ago") on a page that can stand open: drawn again each minute. */
export function useMinute(): number {
  return useSyncExternalStore(subscribeMinute, minute, minute);
}
