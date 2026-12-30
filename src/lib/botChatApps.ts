/**
 * A bot's Slack and Telegram view (PRO-481), shared by its Channels settings and its home chat's "Also sends to":
 * read when first shown, every 30 seconds while something shows it, and at once after a change. A runtime that does
 * not know the call answers with an error, and the view is then `null`: why is kept beside it (`useChatAppsError`).
 */
import { useEffect, useSyncExternalStore } from "react";
import { botsApi, errorMessage } from "@/lib/api";
import type { BotChatAppsView } from "@/types/botChatApps";

type Entry = { view: BotChatAppsView | null; error: string | null; watchers: number; timer: number | null; reading: Promise<void> | null };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

function notify() {
  for (const listener of [...listeners]) listener();
}

function entry(id: string): Entry {
  let found = entries.get(id);
  if (!found) {
    found = { view: null, error: null, watchers: 0, timer: null, reading: null };
    entries.set(id, found);
  }
  return found;
}

/** Read `id`'s view again now. */
export function refreshChatApps(id: string): Promise<void> {
  const held = entry(id);
  if (held.reading) return held.reading;
  held.reading = Promise.resolve()
    .then(() => botsApi.chatApps(id))
    .then((view) => { held.view = view; held.error = null; }, (cause) => { held.view = null; held.error = errorMessage(cause); })
    .finally(() => {
      held.reading = null;
      notify();
    });
  return held.reading;
}

/** Take a view a change answered with, as the newest. */
export function setChatApps(id: string, view: BotChatAppsView) {
  const held = entry(id);
  held.view = view;
  held.error = null;
  notify();
}

function isChatAppsView(value: unknown): value is BotChatAppsView {
  return !!value && typeof value === "object" && Array.isArray((value as BotChatAppsView).services);
}

/** Connect a chat app service with the owner's tokens and refresh the store's view. */
export async function connectChatApp(id: string, service: string, tokens: Record<string, string>): Promise<BotChatAppsView | null> {
  await botsApi.chatAppConnect(id, service, tokens);
  try {
    const view = await botsApi.chatApps(id);
    setChatApps(id, view);
    return view;
  } catch {
    await refreshChatApps(id);
    return entries.get(id)?.view ?? null;
  }
}

/** Disconnect a chat app service and update the store's view. */
export async function disconnectChatApp(id: string, service: string): Promise<BotChatAppsView | null> {
  const answer = await botsApi.chatAppDisconnect(id, service);
  if (isChatAppsView(answer)) {
    setChatApps(id, answer);
    return answer;
  }
  await refreshChatApps(id);
  return entries.get(id)?.view ?? null;
}

/** Generate a one-time link code for `service` and update the store's view. */
export async function linkChatApp(id: string, service: string): Promise<BotChatAppsView> {
  const view = await botsApi.chatAppLink(id, service);
  setChatApps(id, view);
  return view;
}

/** Unlink a chat on `service` and update the store's view. */
export async function unlinkChatApp(id: string, service: string, chat: string): Promise<BotChatAppsView> {
  const view = await botsApi.chatAppUnlink(id, service, chat);
  setChatApps(id, view);
  return view;
}

/** Update which chat apps a bot's home chat also sends to and update the store's view. */
export async function setChatAppAlsoSends(id: string, services: string[]): Promise<BotChatAppsView> {
  const view = await botsApi.chatAppAlsoSends(id, services);
  setChatApps(id, view);
  return view;
}

/** Update a bot's Slack thread status and lifecycle reaction toggles and update the store's view. */
export async function setSlackOptions(
  id: string,
  options: { showStatusInThread?: boolean; reactOnLifecycle?: boolean },
): Promise<BotChatAppsView> {
  const view = await botsApi.chatAppSlackOptions(id, options);
  setChatApps(id, view);
  return view;
}

export function useChatApps(id: string | null): BotChatAppsView | null {
  const view = useSyncExternalStore(
    __subscribe_listeners,
    () => (id ? entries.get(id)?.view ?? null : null),
  );
  useEffect(() => {
    if (!id) return;
    const held = entry(id);
    held.watchers += 1;
    if (held.watchers === 1) {
      void refreshChatApps(id);
      held.timer = window.setInterval(() => void refreshChatApps(id), 30_000);
    }
    return () => {
      held.watchers -= 1;
      if (held.watchers === 0 && held.timer !== null) {
        window.clearInterval(held.timer);
        held.timer = null;
      }
    };
  }, [id]);
  return view;
}

/** Why `id`'s chat apps could not be read, if the last read failed. Something else shown must watch them (`useChatApps`). */
export function useChatAppsError(id: string): string | null {
  return useSyncExternalStore(__subscribe_listeners, () => entries.get(id)?.error ?? null);
}

export const CHAT_APP_NAME: Record<string, string> = { slack: "Slack", telegram: "Telegram" };

export function chatAppName(service: string): string {
  return CHAT_APP_NAME[service] ?? service;
}

/** For tests: forget every view. */
export function resetChatAppsForTests() {
  for (const held of entries.values()) if (held.timer !== null) window.clearInterval(held.timer);
  entries.clear();
  listeners.clear();
}
