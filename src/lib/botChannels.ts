/**
 * A bot's GitHub and Linear channels view (PRO-480), shared by its Channels settings and inspector:
 * read when first shown, every 60 seconds while something shows it, and on demand via `refreshBotChannels`.
 * A runtime that does not know the call answers with an error, and the view is then `null`.
 */
import { useEffect, useSyncExternalStore } from "react";
import { botsApi } from "@/lib/api";
import type { BotChannelsView } from "@/types/botChannels";

type Entry = { view: BotChannelsView | null; watchers: number; timer: ReturnType<typeof setInterval> | null; reading: Promise<void> | null };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function notify() {
  for (const listener of [...listeners]) listener();
}

function entry(id: string): Entry {
  let found = entries.get(id);
  if (!found) {
    found = { view: null, watchers: 0, timer: null, reading: null };
    entries.set(id, found);
  }
  return found;
}

/** Read `id`'s GitHub/Linear channels view again now. */
export function refreshBotChannels(id: string): Promise<void> {
  const held = entry(id);
  if (held.reading) return held.reading;
  held.reading = Promise.resolve()
    .then(() => botsApi.channels(id))
    .then((view) => { held.view = view; }, () => { held.view = null; })
    .finally(() => {
      held.reading = null;
      notify();
    });
  return held.reading;
}

/** Live GitHub/Linear channels view for `botId`, polled every 60s while mounted. */
export function useBotChannels(botId: string | null): BotChannelsView | null {
  const view = useSyncExternalStore(
    __subscribe_listeners,
    () => (botId ? entries.get(botId)?.view ?? null : null),
    () => (botId ? entries.get(botId)?.view ?? null : null),
  );
  useEffect(() => {
    if (!botId) return;
    const held = entry(botId);
    held.watchers += 1;
    if (held.watchers === 1) {
      void refreshBotChannels(botId);
      held.timer = globalThis.setInterval(() => void refreshBotChannels(botId), 60_000);
    }
    return () => {
      held.watchers -= 1;
      if (held.watchers === 0 && held.timer !== null) {
        globalThis.clearInterval(held.timer);
        held.timer = null;
      }
    };
  }, [botId]);
  return view;
}

/** For tests: forget every view and stop timers. */
export function resetBotChannelsForTests() {
  for (const held of entries.values()) if (held.timer !== null) globalThis.clearInterval(held.timer);
  entries.clear();
  listeners.clear();
}
