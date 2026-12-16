import { useEffect, useSyncExternalStore } from "react";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { openBot, openBots, openWelcome, useSessionStore } from "@/lib/sessions";

/**
 * Which Bots screen the main slot shows while the view is `bots` (PRO-467): the team (23.02, or 23.11 with no bots)
 * or Hire a bot (23.03) with a role picked, or one bot's Role and memory (23.06). Kept apart from the session store so the view union stays one value.
 * `focus` asks the team page to take the keyboard focus when it shows (after a hire, whose page is gone).
 */
export type BotsPage = { page: "team"; focus?: boolean } | { page: "hire"; roleId: string | null } | { page: "settings"; botId: string } | { page: "roleMemory"; botId: string } | { page: "duties" } | { page: "handoffs"; number?: number };

/** Contextual Right Inspector tabs on `BotView` (Orca 4-tab layout + legacy aliases). */
export type BotInspectorTab = "home" | "connectors" | "chats" | "files" | "work" | "duties" | "setup";

export interface BotInspectorRequest {
  botId: string;
  tab: BotInspectorTab;
  subSection?: string;
  /** Monotonic sequence so repeated requests for the same tab still trigger the inspector. */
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
 * Open a bot's `BotView` directly with its contextual Right Inspector on `tab` (and optional `subSection`).
 */
export function openBotInspector(botId: string, tab: BotInspectorTab, subSection?: string) {
  inspectorSeq += 1;
  inspectorRequest = subSection !== undefined ? { botId, tab, subSection, seq: inspectorSeq } : { botId, tab, seq: inspectorSeq };
  notifyInspector();
  openBot(botId);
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

/** Open the Orca-style New bot modal over the current screen without switching pages. */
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

/** Hire a bot, with `roleId` picked (the first role when left out). */
export function showHireBot(roleId: string | null = null) {
  set({ page: "hire", roleId });
  openBots();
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
 * The switch went off (Settings → Experimental → Bots) while the Bots page was open, or behind the new-session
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
