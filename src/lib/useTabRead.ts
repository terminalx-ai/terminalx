import { tabEndUnread } from "@terminalx/portable/goesOn";
import { useEffect, useRef } from "react";
import type { TabEntry } from "@/types/session";

const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const;

interface RetryState {
  identity: string;
  attempt: number;
  inFlight: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  unlisten: (() => void) | null;
}

/** Reminders clear on entry; a reminder set during this visit waits for the next one. */
export function useTabRead(active: boolean, key: string, tab: Pick<TabEntry, "id" | "status" | "markedUnread" | "turnFailed" | "goesOnAt">, markRead: (tabId: string) => Promise<void>) {
  const lastViewed = useRef<{ identity: string; ended: boolean; markedUnread: boolean } | null>(null);
  const read = useRef(markRead);
  read.current = markRead;
  // A failed turn ended too, though its warning keeps the tab waiting.
  const ended = tabEndUnread(tab);
  const retry = useRef<RetryState | null>(null);
  const stateRef = useRef({
    active,
    identity: `${key}/${tab.id}`,
    tabId: tab.id,
    ended,
    markedUnread: Boolean(tab.markedUnread),
  });
  stateRef.current = {
    active,
    identity: `${key}/${tab.id}`,
    tabId: tab.id,
    ended,
    markedUnread: Boolean(tab.markedUnread),
  };

  const clearRetry = () => {
    const current = retry.current;
    if (!current) return;
    if (current.timer !== null) clearTimeout(current.timer);
    current.unlisten?.();
    retry.current = null;
  };

  useEffect(() => () => {
    clearRetry();
    lastViewed.current = null;
  }, []);

  useEffect(() => {
    const identity = `${key}/${tab.id}`;
    const markedUnread = Boolean(tab.markedUnread);
    const needsRead = markedUnread || ended;
    const manuallyMarkedUnread =
      active && lastViewed.current?.identity === identity && markedUnread && !lastViewed.current.markedUnread;

    if (!active || !needsRead || manuallyMarkedUnread || (retry.current && retry.current.identity !== identity)) {
      clearRetry();
    }

    const entered = active && lastViewed.current?.identity !== identity;
    const completed = ended && !lastViewed.current?.ended;
    lastViewed.current = active ? { identity, ended, markedUnread } : null;

    if (!active || !(entered ? markedUnread || ended : completed && !markedUnread)) return;

    const run = (attempt: number) => {
      const live = stateRef.current;
      if (!live.active || live.identity !== identity || (!live.markedUnread && !live.ended)) {
        clearRetry();
        return;
      }
      if (retry.current?.identity === identity && retry.current.inFlight) return;
      if (retry.current && retry.current.identity !== identity) clearRetry();
      if (retry.current?.timer !== null && retry.current?.timer !== undefined) {
        clearTimeout(retry.current.timer);
        retry.current.timer = null;
      }
      const entry: RetryState = retry.current ?? { identity, attempt, inFlight: false, timer: null, unlisten: null };
      entry.attempt = attempt;
      entry.inFlight = true;
      retry.current = entry;

      void read.current(live.tabId).then(
        () => {
          if (retry.current === entry) clearRetry();
        },
        () => {
          if (retry.current !== entry) return;
          entry.inFlight = false;
          const latest = stateRef.current;
          if (!latest.active || latest.identity !== identity || (!latest.markedUnread && !latest.ended)) {
            clearRetry();
            return;
          }
          const delay = RETRY_DELAYS_MS[entry.attempt];
          if (delay !== undefined) {
            entry.timer = setTimeout(() => {
              if (retry.current !== entry) return;
              entry.timer = null;
              run(entry.attempt + 1);
            }, delay);
          }
          if (!entry.unlisten && typeof window !== "undefined") {
            const onResume = () => {
              if (retry.current !== entry) return;
              if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
              run(entry.attempt + 1);
            };
            window.addEventListener("focus", onResume);
            window.addEventListener("online", onResume);
            document.addEventListener("visibilitychange", onResume);
            entry.unlisten = () => {
              window.removeEventListener("focus", onResume);
              window.removeEventListener("online", onResume);
              document.removeEventListener("visibilitychange", onResume);
            };
          }
        },
      );
    };

    run(0);
  }, [active, ended, tab.markedUnread, key, tab.id]);
}
