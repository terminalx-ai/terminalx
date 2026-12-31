import { useEffect, useSyncExternalStore } from "react";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { botOf } from "@/lib/botChats";
import { getSessionStore, openBot, openBots, openWelcome, selectSession, useSessionStore } from "@/lib/sessions";

/**
 * Which Bots screen the main slot shows while the view is `bots` (PRO-467): the team (23.02, or 23.11 with no bots),
 * the duties of every bot, the hand-offs between them, the team brief, or one bot's settings or role and memory (23.06). Kept apart from the session store so the view union stays one value.
 * `focus` asks the team page to take the keyboard focus when it shows (after a hire, whose page is gone).
 */
export type BotsPage = { page: "team"; focus?: boolean } | { page: "settings"; botId: string } | { page: "roleMemory"; botId: string } | { page: "duties" } | { page: "brief" } | { page: "handoffs"; number?: number } | { page: "fixes" };

/** The pages of the right panel's Bot tab (four, and the names older callers use for them). */
export type BotInspectorTab = "home" | "connectors" | "chats" | "files" | "work" | "duties" | "setup";

export interface BotInspectorRequest {
  botId: string;
  tab: BotInspectorTab;
  subSection?: string;
  /** Monotonic sequence so asking for the same page again shows it again. */
  seq: number;
}

let current: BotsPage = { page: "team" };
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

let inspectorRequest: BotInspectorRequest | null = null;
let inspectorSeq = 0;
const inspectorListeners = new Set<() => void>();
const __subscribe_inspector = (listener: () => void) => { inspectorListeners.add(listener); return () => { inspectorListeners.delete(listener); }; };

function notifyInspector() {
  for (const listener of [...inspectorListeners]) listener();
}

/**
 * Open a bot with the right panel's Bot tab on `tab` (and optional `subSection`): beside the chat of the bot that is
 * open already, else beside its home chat.
 */
export function openBotInspector(botId: string, tab: BotInspectorTab, subSection?: string) {
  inspectorSeq += 1;
  inspectorRequest = subSection !== undefined ? { botId, tab, subSection, seq: inspectorSeq } : { botId, tab, seq: inspectorSeq };
  notifyInspector();
  const { sessions, selectedSessionId } = getSessionStore();
  const shown = selectedSessionId ? sessions.find((session) => session.id === selectedSessionId) : undefined;
  if (shown && botOf(shown) === botId) selectSession(shown.id);
  else openBot(botId);
}

/** Subscribe to the latest contextual inspector navigation request. */
export function useBotInspectorRequest(): BotInspectorRequest | null {
  return useSyncExternalStore(
    __subscribe_inspector,
    () => inspectorRequest,
    () => inspectorRequest,
  );
}

export function getBotInspectorRequest(): BotInspectorRequest | null {
  return inspectorRequest;
}

/** Clear the pending inspector request once `BotView` has handled it. */
export function clearBotInspectorRequest(seq?: number) {
  if (!inspectorRequest) return;
  if (seq !== undefined && inspectorRequest.seq !== seq) return;
  inspectorRequest = null;
  notifyInspector();
}

function set(next: BotsPage) {
  current = next;
  for (const listener of [...listeners]) listener();
}

export function useBotsPage(): BotsPage {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => current,
    () => current,
  );
}

export function getBotsPage(): BotsPage {
  return current;
}

/** The team page: the table, or the first-bot page while there are none. `focus` moves the keyboard focus to it. */
export function showBotsTeam(focus = false) {
  set(focus ? { page: "team", focus: true } : { page: "team" });
  openBots();
}

let newBotModal: { open: boolean; roleId: string | null } = { open: false, roleId: null };
const modalListeners = new Set<() => void>();
let globalModalHostMounted = false;
const __subscribe_modal = (listener: () => void) => { modalListeners.add(listener); return () => { modalListeners.delete(listener); }; };

function notifyModal() {
  for (const listener of [...modalListeners]) listener();
}

export function setGlobalNewBotModalHost(mounted: boolean) {
  globalModalHostMounted = mounted;
}

export function hasGlobalNewBotModalHost(): boolean {
  return globalModalHostMounted;
}

/** Open the New bot modal over the current screen without switching pages. */
export function openNewBotModal(roleId: string | null = null) {
  newBotModal = { open: true, roleId };
  notifyModal();
}

export function closeNewBotModal() {
  if (!newBotModal.open) return;
  newBotModal = { open: false, roleId: null };
  notifyModal();
}

export function getNewBotModal(): { open: boolean; roleId: string | null } {
  return newBotModal;
}

export function useNewBotModal(): { open: boolean; roleId: string | null } {
  return useSyncExternalStore(__subscribe_modal, () => newBotModal, () => newBotModal);
}

/** A bot's settings (23.07, PRO-478), by its id. */
export function showBotSettings(botId: string) {
  set({ page: "settings", botId });
  openBots();
}

/** A bot's Role and memory (PRO-470, 23.06), by the bot's id. */
export function showBotRoleMemory(botId: string) {
  set({ page: "roleMemory", botId });
  openBots();
}

/** Every bot's duties, as the week's calendar or a list (PRO-473, 23.13). */
export function showBotsDuties() {
  set({ page: "duties" });
  openBots();
}

/** What every bot reads at the start of each conversation. */
export function showTeamBrief() {
  set({ page: "brief" });
  openBots();
}

/** Recurring friction and suggested fixes logged by bots. */
export function showBotsFixes() {
  set({ page: "fixes" });
  openBots();
}

/**
 * The Hand-offs page (PRO-540, 23.16): every chain of hand-offs between bots, one thread at a time. With `number` it
 * opens the thread that holds that hand-off, at that step. Each call is a new request, so asking for the same number
 * twice opens it twice.
 */
export function showBotsHandoffs(number?: number) {
  set(number === undefined ? { page: "handoffs" } : { page: "handoffs", number });
  openBots();
}

/** The team page took the focus it was asked to. */
export function focusTaken() {
  if (current.page === "team" && current.focus) current = { page: "team" };
}

/**
 * The switch went off (Settings → Bots) while the Bots page was open, or behind the new-session
 * dialog: leave it for the resting screen. Nothing happens before the switches are read.
 */
export function useLeaveBotsWhenOff() {
  const switches = useExperimentalSettings();
  const store = useSessionStore();
  const off = !!switches && switches.bots !== true;
  useEffect(() => {
    // A bot's own view too (PRO-468).
    if (off && (store.view === "bots" || store.view === "bot")) openWelcome();
  }, [off, store.view]);
}

/** For tests. */
export function resetBotsPageForTests() {
  current = { page: "team" };
  listeners.clear();
  inspectorRequest = null;
  inspectorSeq = 0;
  inspectorListeners.clear();
  newBotModal = { open: false, roleId: null };
  globalModalHostMounted = false;
  modalListeners.clear();
}
