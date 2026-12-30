import { tabEndUnread } from "@terminalx/portable/goesOn";
import { useEffect, useRef } from "react";
import type { TabEntry } from "@/types/session";

/** Reminders clear on entry; a reminder set during this visit waits for the next one. */
export function useTabRead(active: boolean, key: string, tab: Pick<TabEntry, "id" | "status" | "markedUnread" | "turnFailed" | "goesOnAt">, markRead: (tabId: string) => Promise<void>) {
  const lastViewed = useRef<{ identity: string; ended: boolean } | null>(null);
  const read = useRef(markRead);
  read.current = markRead;
  // A failed turn ended too, though its warning keeps the tab waiting.
  const ended = tabEndUnread(tab);
  useEffect(() => {
    const identity = `${key}/${tab.id}`;
    const entered = active && lastViewed.current?.identity !== identity;
    const completed = ended && !lastViewed.current?.ended;
    lastViewed.current = active ? { identity, ended } : null;
    if (active && (entered ? tab.markedUnread || ended : completed && !tab.markedUnread)) {
      void read.current(tab.id).catch(() => {});
    }
  }, [active, ended, tab.markedUnread, key, tab.id]);
}
