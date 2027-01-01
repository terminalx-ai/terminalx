import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getPrefs } from "@/lib/prefs";
import { getSessions, openAutomation, selectSession, subscribeSessions } from "@/lib/sessions";
import { isTabMuted } from "@/lib/tabLayouts";
import { needsPerson } from "@terminalx/portable/pipelineSummary";
import { isUnread, sessionColumn, type DashboardSession } from "@/lib/dashboard";
import { createCloudAttentionTracker, getCloudDashboard, openCloudSession, subscribeCloudDashboard, type CloudAttention } from "@/lib/cloudDashboard";
import { createMachineAttentionTracker, getMachineDashboard, openMachineSession, subscribeMachineDashboard, type MachineAttention } from "@/lib/machineDashboard";
import { isCloudKey, isMachineKey } from "@/types/target";
import { appWindow, type AppWindow } from "@/lib/appWindow";
import { getFloating, showFloatingWindow, subscribeFloating } from "@/lib/floating";
import { bootLocalSharing, onJoinRequest, openSessionShare, shownShareDialog, type JoinRequest } from "@/lib/localSharing";
import { sessionStatus, type SessionEntry, type TabEntry, type TabStatus } from "@/types/session";
import type { AutomationRun } from "@/types/automations";
import type { DutyReportEvent } from "@/types/botDuties";
import type { IssuePipeline } from "@/types/issuePipeline";
import { noticesDeferred, subscribeNoticeDeferral } from "./noticeDeferral";
import { PausableTimerMap } from "./toastHover";
import { isMac } from "./shortcuts";
import { completionSoundNotes, resolveCompletionSound, type CompletionSoundId } from "@/lib/completionSounds";
import { bootDesktopNotifications, desktopNotificationsEnabled } from "@/lib/desktopNotifications";
import { bootMobilePushNotifications } from "@/lib/mobilePushNotifications";
import { clearNotificationsOff, notificationsOffHidden, showNotificationsOff } from "@/components/ui/NotificationsOffCard";
import {
  DISMISSAL_STORAGE_KEY,
  emitCrossDeviceDismissal,
  parseCrossDeviceDismissal,
  systemWakeGrace,
  type AttentionFocusTarget,
} from "@/lib/attentionPolicy";
import { noLongerWaits, onceKnown, unlessItGoesOn } from "@/lib/goesOnQuietly";
import { playCoalescedTone, type CoalescedChimeOptions } from "@/lib/notificationAudio";
import { islandTakes, startIsland } from "@/lib/islandLive";
import { flashNotificationTarget } from "@/lib/paneFlash";
import { getTerminalState, selectSessionTab, setActiveTerminal, setSelectedAgent } from "@/lib/terminal";

/**
 * Attention, graded by where the reader is. An agent asking for a decision or
 * hitting a problem raises a desktop banner when another app has focus, an
 * in-app notice when the app is focused on another session, and only the tone
 * when the session is already on screen. A turn completing never raises a
 * desktop banner or bottom-right toast: the sidebar unread dot and dock badge
 * mark completion, stale notices clear, and the completion chime plays once.
 * The dock badge counts sessions that want the reader back.
 *
 * The app has several windows and one reader. Every window hears every status
 * change, so each decides for itself and they must not both speak: the window
 * that has the focus raises the tone and the notice; when none has it, the
 * main window alone sends the banner (or completion chime) and keeps the dock
 * badge. A banner about the session the floating window shows brings that
 * window back when the reader returns to the app.
 */
export type NoticeKind = "started" | "done" | "waiting" | "failed";
type AttentionKind = Exclude<NoticeKind, "started">;

export interface Notice {
  id: string;
  sessionId: string;
  tabId: string;
  kind: NoticeKind;
  /** The agent, for a session the local store does not hold (a cloud or machine one). */
  harness?: string;
  title: string;
  body: string;
  at: number;
  /** Opened, it also opens this on the session: Share, for someone waiting to be admitted. */
  opens?: "share";
  /** It is about this automation's run that has no session (`sessionId` is empty): opened, it shows the automation. */
  automationId?: string;
  /** A chat on this computer waits for an answer: the notice says what it asks, and may take the answer. */
  asks?: true;
  /** Shows an open request, so it does not go by itself. */
  stays?: true;
  /** Drawn with an Open button under its text (21.09's "Mac mini needs you"), not as one clickable card. */
  action?: "open";
}

let notices: Notice[] = [];
const NO_NOTICES: Notice[] = [];
const expiryTimers = new PausableTimerMap<string>();
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function emit() {
  // A replacement no longer owns a timer, even when it arrived during a decision.
  for (const id of [...expiryTimers.keys()]) {
    if (notices.some(n => n.id === id)) continue;
    expiryTimers.clear(id);
  }
  for (const l of listeners) l();
}

function expireNotice(id: string) {
  if (noticesDeferred() || notices.some((n) => n.id === id && n.stays)) return;
  expiryTimers.schedule(id, 8000, () => dismissNotice(id));
}

subscribeNoticeDeferral(() => {
  expiryTimers.clearAll();
  // Give retained notices a full reading interval after the last decision closes.
  if (!noticesDeferred()) for (const notice of notices) expireNotice(notice.id);
  emit();
});

const visibleNotices = () => noticesDeferred() ? NO_NOTICES : notices;

export function useNotices(): Notice[] {
  return useSyncExternalStore(
    __subscribe_listeners,
    visibleNotices,
    visibleNotices,
  );
}

/** The notice shows a request that is open: it stays until that is answered or the reader closes it. */
export function holdNotice(id: string) {
  expiryTimers.clear(id);
  if (!notices.some((n) => n.id === id && !n.stays)) return;
  notices = notices.map((n) => (n.id === id ? { ...n, stays: true } : n));
  emit();
}

/** Nothing is open in it any more: it goes by itself again, after its usual time. */
export function releaseNotice(id: string) {
  if (!notices.some((n) => n.id === id && n.stays)) return;
  notices = notices.map(({ stays, ...n }) => (n.id === id || !stays ? n : { ...n, stays }));
  emit();
  expireNotice(id);
}

export function dismissNotice(id: string) {
  notices = notices.filter((n) => n.id !== id);
  emit();
}

function dismissSessionNotices(sessionId: string, tabId?: string | null) {
  const next = notices.filter(
    (n) => !(n.sessionId === sessionId && (!tabId || !n.tabId || n.tabId === tabId)),
  );
  if (next.length === notices.length) return;
  notices = next;
  emit();
}

function navigateToSessionTarget(sessionId: string, tabId?: string | null, paneId?: string | null) {
  // A cloud session opens on the tab that asked, and only looks: nothing wakes its workspace.
  if (isCloudKey(sessionId)) openCloudSession(sessionId, tabId ?? undefined);
  // A session on a paired machine opens in its machine's view, on the tab that asked (PRO-346).
  else if (isMachineKey(sessionId)) openMachineSession(sessionId, tabId ?? undefined);
  else {
    selectSession(sessionId);
    if (paneId) {
      selectSessionTab(sessionId, { kind: "terminal", id: paneId });
      setActiveTerminal(sessionId, paneId);
    } else if (tabId) {
      selectSessionTab(sessionId, { kind: "agent", id: tabId });
    }
  }
}

/**
 * Handle clicking a native OS notification (PRO-607): switch directly to
 * `(sessionId, tabId, paneId)`, briefly flash the target pane, and broadcast
 * cross-device dismissal so stale alerts clear on sibling devices.
 */
export function focusFromNotification(target: AttentionFocusTarget) {
  if (!target.sessionId) return;
  navigateToSessionTarget(target.sessionId, target.tabId, target.paneId);
  dismissSessionNotices(target.sessionId, target.tabId);
  flashNotificationTarget(target);
  emitCrossDeviceDismissal({
    sessionId: target.sessionId,
    tabId: target.tabId ?? null,
    paneId: target.paneId ?? null,
    sourceDevice: "desktop",
  });
}

export function openNotice(n: Notice) {
  if (n.automationId) {
    openAutomation(n.automationId);
    dismissNotice(n.id);
    return;
  }
  navigateToSessionTarget(n.sessionId, n.tabId || null, null);
  if (n.opens === "share") openSessionShare(n.sessionId);
  dismissNotice(n.id);
  flashNotificationTarget({ sessionId: n.sessionId, tabId: n.tabId || null });
  emitCrossDeviceDismissal({
    sessionId: n.sessionId,
    tabId: n.tabId || null,
    sourceDevice: "desktop",
  });
}

/** An issue started here: acknowledge it without moving the reader or raising a desktop banner. */
export function noteSessionStarted(sessionId: string, tabId: string, harness: string, body: string) {
  const at = Date.now();
  const id = `started:${sessionId}:${tabId}:${at}`;
  notices = [...notices.filter((n) => !(n.sessionId === sessionId && n.tabId === tabId)), {
    id, sessionId, tabId, kind: "started", harness, title: "Session started", body, at,
  }];
  emit();
  expireNotice(id);
}

// ---- focus tracking

let focused = typeof document !== "undefined" ? document.hasFocus() : true;

/**
 * Where the reader is, across windows. Each window writes whether it has the
 * focus and which session it shows; the other reads it. Local storage is the
 * one thing both pages share without a round trip, and it is how the
 * preferences already cross between them.
 */
interface Presence {
  focused: boolean;
  sessionId: string | null;
}
const PRESENCE_PREFIX = "raccoon.presence.";
const presenceKey = (win: AppWindow) => `${PRESENCE_PREFIX}${win}`;

/** This window has the reader: the focus, and (for the floating one) it is on screen. A hidden floating window shows nothing to anyone, whatever its page thinks. */
function looking(): boolean {
  return focused && (appWindow() !== "floating" || getFloating().visible);
}

function publishPresence() {
  try {
    const presence: Presence = { focused: looking(), sessionId: getSessions().selectedSessionId };
    localStorage.setItem(presenceKey(appWindow()), JSON.stringify(presence));
  } catch {
    /* storage unavailable: each window then speaks for itself, as one window always did */
  }
}

function readPresence(key: string): Presence | null {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as Partial<Presence>) : null;
    return parsed ? { focused: parsed.focused === true, sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null } : null;
  } catch {
    return null;
  }
}

function presenceElsewhere(): Presence | null {
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(PRESENCE_PREFIX) || key === presenceKey(appWindow())) continue;
      const presence = readPresence(key);
      if (presence?.focused) return presence;
    }
  } catch {
    /* storage unavailable */
  }
  return null;
}

/**
 * A banner went out while nobody was looking. When the reader comes back to
 * the app it is for this: the floating window, if that is where the session
 * is shown, is brought up on it.
 */
let raised: { sessionId: string; tabId: string } | null = null;

function onReturn() {
  systemWakeGrace.observeTick();
  recheckNotifications();
  const wasAway = !looking() && !presenceElsewhere()?.focused;
  focused = true;
  publishPresence();
  try {
    const currentSessionId = getSessions().selectedSessionId;
    if (currentSessionId) {
      emitCrossDeviceDismissal({ sessionId: currentSessionId, sourceDevice: "desktop" });
    }
  } catch {
    /* sessions store unavailable */
  }
  const target = raised;
  raised = null;
  if (!wasAway || !target || appWindow() !== "main") return;
  // The reader came back to the main window and it already shows the session
  // (they sent it here with "Open in main window"): there is nothing to bring up.
  if (getSessions().selectedSessionId === target.sessionId) return;
  // Only a session the floating window has in this run of the app: what it
  // says about itself now, not what it showed some other day. The main
  // window's own sessions are where the reader left them, and are not
  // navigated for them.
  if (readPresence(presenceKey("floating"))?.sessionId === target.sessionId) void showFloatingWindow(target.sessionId, target.tabId).catch(() => {});
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    try { localStorage.removeItem(presenceKey(appWindow())); } catch { /* storage unavailable */ }
  });
  window.addEventListener("focus", onReturn);
  window.addEventListener("blur", () => {
    focused = false;
    publishPresence();
  });
  // The reader came back through the other window: what was raised has been answered there.
  window.addEventListener("storage", (event) => {
    if (event.key === DISMISSAL_STORAGE_KEY && event.storageArea === localStorage) {
      const dismissal = parseCrossDeviceDismissal(event.newValue);
      if (dismissal) dismissSessionNotices(dismissal.sessionId, dismissal.tabId);
      return;
    }
    if (event.key?.startsWith(PRESENCE_PREFIX) && event.key !== presenceKey(appWindow()) && event.storageArea === localStorage && presenceElsewhere()?.focused) raised = null;
  });
}

/** Whether a banner is this window's to send: nobody is looking, desktop notifications are enabled, and this is the main window. */
function sendsBanner(): boolean {
  return desktopNotificationsEnabled() && !looking() && !presenceElsewhere()?.focused && appWindow() === "main";
}

// ---- sounds, synthesised and coalesced per slot so rapid bursts never clip

function soundVolumeScale(): number {
  const raw = getPrefs().soundVolume;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 1;
  return Math.max(0, Math.min(100, raw)) / 100;
}

/** Play a specific bundled completion sound through WebAudio (used by Settings → Notifications → Test and at turn end). */
export function playCompletionSound(id: CompletionSoundId, options?: CoalescedChimeOptions): boolean {
  const recipe = completionSoundNotes(id);
  const scale = soundVolumeScale();
  if (!recipe || scale <= 0) return false;
  return playCoalescedTone("done", recipe.notes, recipe.gain * scale, options);
}

/**
 * Play the attention chime for `kind`. Returns `true` when audio is playing (so an
 * accompanying OS notification can pass `silent: true` to avoid double-dinging).
 */
export function playSound(kind: AttentionKind, options?: CoalescedChimeOptions): boolean {
  const prefs = getPrefs();
  if (!prefs.sounds) return false;
  const scale = soundVolumeScale();
  if (scale <= 0) return false;
  if (kind === "done") {
    return playCompletionSound(resolveCompletionSound(prefs), options);
  } else if (kind === "waiting") {
    return playCoalescedTone("waiting", [{ f: 880, at: 0, len: 0.16 }, { f: 880, at: 0.22, len: 0.24 }], 0.06 * scale, options);
  } else {
    return playCoalescedTone("failed", [{ f: 440, at: 0, len: 0.3 }, { f: 349.2, at: 0.2, len: 0.4 }], 0.06 * scale, options);
  }
}

// ---- desktop banners

let permission: boolean | null = null;
async function canNotify(): Promise<boolean> {
  if (permission != null) return permission;
  try {
    permission = await isPermissionGranted();
    if (!permission) permission = (await requestPermission()) === "granted";
  } catch {
    permission = false;
  }
  return permission;
}

interface DesktopBannerOptions {
  title: string;
  subtitle?: string;
  body: string;
  target?: AttentionFocusTarget;
  kind?: AttentionKind;
  /** The tone has been played already. */
  silent?: boolean;
}

/**
 * Dispatch a click-to-focus native OS notification via Rust (`show_native_notification`),
 * passing `silent: true` when our coalesced Web Audio chime plays to prevent double-dinging.
 * Falls back cleanly to `tauri-plugin-notification` in bare dev binaries or unsupported platforms.
 */
async function dispatchDesktopBanner({ title, subtitle, body, target, kind, silent }: DesktopBannerOptions): Promise<void> {
  if (systemWakeGrace.isSuppressed()) return;
  let chimePlayed = false;
  try {
    const delivered = await invoke<boolean>("show_native_notification", {
      request: {
        title,
        subtitle: subtitle ?? null,
        body,
        silent: silent || (kind ? getPrefs().sounds : false),
        target: target
          ? {
              sessionId: target.sessionId,
              tabId: target.tabId ?? null,
              paneId: target.paneId ?? null,
            }
          : null,
      },
    });
    if (delivered === true) {
      if (kind && getPrefs().sounds) chimePlayed = playSound(kind);
      void chimePlayed;
      return;
    }
  } catch {
    /* fall back to tauri-plugin-notification */
  }
  if (await canNotify()) {
    sendNotification({ title, body });
  }
}

/** Organization inbox events use generic copy because banners can appear on the lock screen. */
export async function notifyOrganizationEvent(kind: "share-added" | "reassigned", authorized: () => boolean): Promise<void> {
  if (!isMac || !sendsBanner() || !authorized()) return;
  if (!await canNotify() || !sendsBanner() || !authorized()) return;
  try {
    sendNotification({
      title: kind === "share-added" ? "Workspace shared with you" : "Workspace reassigned to you",
      body: "Open TerminalX to view the workspace.",
    });
  } catch { /* A best-effort banner never affects inbox delivery. */ }
}

/**
 * A teammate mentioned you (PRO-141, design 17.06): who, and in which
 * workspace. Never the message: a banner can show on the lock screen, so its
 * text stays in the app (the in-app notification quotes it). Off with the
 * Mention notifications setting.
 */
export async function notifyMention(actorName: string, workspaceName: string, authorized: () => boolean): Promise<void> {
  if (!isMac || !getPrefs().mentionNotifications || !sendsBanner() || !authorized()) return;
  if (!await canNotify() || !sendsBanner() || !authorized()) return;
  const first = actorName.trim().split(/\s+/)[0] || "A teammate";
  try {
    sendNotification({ title: `${first} mentioned you`, body: workspaceName });
  } catch { /* A best-effort banner never affects inbox delivery. */ }
}

// ---- notifications turned off in macOS (PRO-327)

/**
 * macOS can have banners and the dock badge off for the app, and then a
 * session that needs the reader waits unseen. The notification plugin cannot
 * tell: on desktop it always answers "granted". The app's own command reads
 * the system setting; until it answers "denied" nothing is said.
 */
let missing: "denied" | "ask" | null = null;
async function notificationsMissing(): Promise<"denied" | "ask" | null> {
  try {
    const answer = await invoke<string>("notification_permission");
    missing = answer === "denied" || answer === "ask" ? answer : null;
  } catch {
    missing = null;
  }
  return missing;
}

/**
 * A session needs the reader: if macOS blocks the banner, the card says so and names it. If macOS has not been asked
 * yet, it asks now, for the first banner, and the card says why. Main window, macOS only.
 */
function noteNeedsReader(sessionId: string, sessionTitle: string) {
  if (!desktopNotificationsEnabled() || !isMac || appWindow() !== "main" || notificationsOffHidden()) return;
  void notificationsMissing().then((why) => {
    if (why && !notificationsOffHidden()) showNotificationsOff({ sessionId, sessionTitle, ...(why === "ask" ? { asking: true } : {}) });
  });
}

/** Back in the app, perhaps from System Settings: allowed now, the card goes. */
function recheckNotifications() {
  if (!missing || appWindow() !== "main") return;
  const before = missing;
  void notificationsMissing().then((why) => {
    // Asked and refused is an answer too: the card does not go on about it.
    if (!why || (before === "ask" && why === "denied")) clearNotificationsOff();
  });
}

function summarise(_session: SessionEntry, tab: TabEntry, kind: AttentionKind): { title: string; body: string } {
  const agent = getSessions().harnesses.find((h) => h.id === tab.harness)?.name ?? "Agent";
  const status = kind === "waiting" ? `${agent} needs attention` : kind === "failed" ? `${agent} hit a problem` : `${agent} finished`;
  const title = `TerminalX — ${status}`;
  return { title, body: kind === "waiting" ? "Open the session to review its recovery actions or pending request." : "Open the session to review the conversation." };
}

/**
 * Turn completion never raises an OS desktop banner or bottom-right toast:
 * the sidebar unread dot and dock badge mark it, stale notices clear, and the
 * completion chime plays once (from the focused window, or the banner-sending
 * window when unfocused).
 */
function noteCompleted(sessionId: string, tabId: string) {
  dismissSessionNotices(sessionId, tabId);
  if (!looking() && !sendsBanner()) return;
  if (systemWakeGrace.isSuppressed()) return;
  playSound("done");
}

/**
 * Called for every tab status change; decides what, if anything, to raise.
 * `asks`: it waits for an answer the agent asked for. Otherwise its turn may
 * have been cut off, and the chat may go on without anybody.
 */
export function noteStatusChange(session: SessionEntry, tab: TabEntry, prev: TabStatus, next: TabStatus, asks = true) {
  if (next !== "waiting") noLongerWaits(session.id, tab.id);
  let kind: AttentionKind | null = null;
  if (next === "waiting" && prev !== "waiting") kind = "waiting";
  else if (next === "completed" && prev === "in_progress") kind = tab.turnFailed ? "failed" : "done";
  if (!kind) return;
  // Helpers report through their parent, not directly to the reader. This also
  // covers retry workers and verifier tabs, without waiting for run metadata.
  if (session.parent) return;
  // A duty's run tells its owner through its report (PRO-471): "nothing new" tells nobody, quiet hours hold the rest.
  if (session.botDuty && kind !== "waiting") return;
  // A tab the reader muted raises nothing: no banner, no notice, no tone. Its row and the dock badge still show its state.
  if (isTabMuted(session, tab.id, getSessions().chatsPath)) return;
  if (kind === "done") {
    noteCompleted(session.id, tab.id);
    return;
  }
  if (asks || tab.turnFailed) {
    noLongerWaits(session.id, tab.id);
    raiseAttention(session, tab, tab.turnFailed ? "failed" : kind);
  } else unlessItGoesOn(session.id, tab.id, () => {
    // By now the tab may say that its turn failed, which is another thing than waiting for an answer.
    const now = getSessions().sessions.find((one) => one.id === session.id)?.tabs.find((one) => one.id === tab.id) ?? tab;
    raiseAttention(session, now, now.turnFailed ? "failed" : "waiting");
  });
}

function raiseAttention(session: SessionEntry, tab: TabEntry, kind: AttentionKind) {
  const { title, body } = summarise(session, tab, kind);
  if (kind === "waiting") noteNeedsReader(session.id, session.title);
  const onScreen = looking() && getSessions().selectedSessionId === session.id;
  if (!looking()) {
    // The other window has the reader, or this is not the window that sends banners.
    if (!sendsBanner()) return;
    raised = { sessionId: session.id, tabId: tab.id };
    const banner = { title, subtitle: session.title, body, target: { sessionId: session.id, tabId: tab.id, paneId: tab.pane ?? null } };
    // The island opens with the request itself, and a banner beside it would only say it again. Where no card can open
    // it sends the banner after all.
    if (kind === "waiting" && islandTakes(session.id, tab.id, () => void dispatchDesktopBanner({ ...banner, silent: true }))) {
      if (!systemWakeGrace.isSuppressed()) playSound(kind);
      return;
    }
    void dispatchDesktopBanner({ ...banner, kind });
    return;
  }
  if (systemWakeGrace.isSuppressed()) return;
  playSound(kind);
  if (onScreen) return;
  const id = `${session.id}:${tab.id}:${Date.now()}`;
  notices = [...notices.filter((n) => !(n.sessionId === session.id && n.tabId === tab.id)), { id, sessionId: session.id, tabId: tab.id, kind, title, body, at: Date.now(), asks: true }];
  emit();
  expireNotice(id);
}

/** What the runtime says when automatic account switching (#981) moved a tab, or found no account with room. */
export interface AccountSwitchNotice {
  sessionId: string;
  tabId: string;
  agent: string;
  outcome: "switched" | "started" | "noneAvailable" | "failed";
  /** The line the tab's conversation shows. */
  text: string;
  /** The setting asks for a notification of this. */
  notify: boolean;
}

/**
 * One notification per automatic switch, and one when no account has room,
 * for a tab that is not in view; none when the setting is off for it or the
 * tab is muted. The conversation line says it in the tab itself.
 */
export function noteAccountSwitch(notice: AccountSwitchNotice) {
  if (!notice.notify || (notice.outcome !== "switched" && notice.outcome !== "noneAvailable")) return;
  const session = getSessions().sessions.find((candidate) => candidate.id === notice.sessionId);
  if (!session || session.parent) return;
  if (isTabMuted(session, notice.tabId, getSessions().chatsPath)) return;
  const onScreen = looking() && getSessions().selectedSessionId === session.id;
  if (onScreen) return;
  const title = notice.outcome === "switched" ? `${session.title?.trim() || "A session"} switched accounts` : `${session.title?.trim() || "A session"} is out of usage`;
  const body = notice.text;
  if (!looking()) {
    if (!sendsBanner()) return;
    raised = { sessionId: session.id, tabId: notice.tabId };
    void dispatchDesktopBanner({
      title,
      body,
      target: { sessionId: session.id, tabId: notice.tabId },
    });
    return;
  }
  const kind: NoticeKind = notice.outcome === "switched" ? "done" : "waiting";
  const id = `account-switch:${session.id}:${notice.tabId}:${Date.now()}`;
  notices = [...notices.filter((n) => !(n.sessionId === session.id && n.tabId === notice.tabId)), { id, sessionId: session.id, tabId: notice.tabId, kind, title, body, at: Date.now() }];
  emit();
  expireNotice(id);
}

/** What the runtime emits when automatic cross-agent failover moves a session to another agent. */
export interface AgentFailoverNotice {
  sessionId: string;
  fromTabId: string;
  toTabId?: string | null;
  fromHarness: string;
  toHarness?: string | null;
  toModel?: string | null;
  outcome: "switched" | "noneAvailable" | "failed";
  text: string;
  notify: boolean;
}

/**
 * Seamlessly move an open session's active tab to the newly created failover tab
 * when the reader was viewing the exhausted tab, and notify when out of view.
 */
export function noteAgentFailover(notice: AgentFailoverNotice) {
  if (notice.outcome === "switched" && notice.toTabId) {
    const current = getTerminalState().selected[notice.sessionId];
    if (!current || (current.kind === "agent" && current.id === notice.fromTabId)) {
      setSelectedAgent(notice.sessionId, notice.toTabId);
    }
  }
  if (!notice.notify || (notice.outcome !== "switched" && notice.outcome !== "noneAvailable")) return;
  const session = getSessions().sessions.find((candidate) => candidate.id === notice.sessionId);
  if (!session || session.parent) return;
  const targetTabId = notice.toTabId ?? notice.fromTabId;
  if (isTabMuted(session, targetTabId, getSessions().chatsPath)) return;
  const onScreen = looking() && getSessions().selectedSessionId === session.id;
  if (onScreen) return;
  const title = notice.outcome === "switched"
    ? `${session.title?.trim() || "A session"} switched agents`
    : `${session.title?.trim() || "A session"} hit its usage limit`;
  const body = notice.text;
  if (!looking()) {
    if (!sendsBanner()) return;
    raised = { sessionId: session.id, tabId: targetTabId };
    void dispatchDesktopBanner({
      title,
      body,
      target: { sessionId: session.id, tabId: targetTabId },
    });
    return;
  }
  const kind: NoticeKind = notice.outcome === "switched" ? "done" : "waiting";
  const id = `agent-failover:${session.id}:${targetTabId}:${Date.now()}`;
  notices = [...notices.filter((n) => !(n.sessionId === session.id && n.tabId === targetTabId)), { id, sessionId: session.id, tabId: targetTabId, kind, title, body, at: Date.now() }];
  emit();
  expireNotice(id);
}

/**
 * A bot's duty reported something to its owner (PRO-471). The app sends this only when the owner is to be told:
 * not for "nothing new", not in quiet hours unless urgent, and not when the report went to the bot's lead. A failed run
 * comes here too, outside quiet hours (PRO-492): the automation store raises no failure notice of its own for a duty.
 */
export function noteDutyReport(report: DutyReportEvent) {
  const title = `${report.botName}: ${report.dutyName}${report.failed ? " failed" : report.urgent ? " (urgent)" : ""}`;
  const body = report.text.length > 240 ? `${report.text.slice(0, 239)}…` : report.text;
  if (!looking()) {
    if (!sendsBanner()) return;
    if (report.sessionId && report.tabId) raised = { sessionId: report.sessionId, tabId: report.tabId };
    void dispatchDesktopBanner({
      title,
      body,
      kind: report.failed ? "failed" : report.urgent ? "waiting" : "done",
      target: report.sessionId ? { sessionId: report.sessionId, tabId: report.tabId ?? null } : undefined,
    });
    return;
  }
  playSound(report.failed ? "failed" : report.urgent ? "waiting" : "done");
  if (!report.sessionId || !report.tabId || getSessions().selectedSessionId === report.sessionId) return;
  const id = `duty:${report.runId}:${Date.now()}`;
  notices = [...notices.filter((notice) => !(notice.sessionId === report.sessionId && notice.tabId === report.tabId)), {
    id, sessionId: report.sessionId, tabId: report.tabId, kind: report.failed ? "failed" : report.urgent ? "waiting" : "done", title, body, at: Date.now(),
  }];
  emit();
  expireNotice(id);
}

/** Automation failures use the same focus-aware path as agent attention. */
export function noteAutomationFailure(name: string, run: AutomationRun) {
  const title = run.status === "timedOut" ? `${name} ran out of time` : run.status === "skippedUnavailable" ? `${name} did not run` : `${name} failed`;
  noteRun(run, "failed", title, run.error ?? `Run ${run.runNumber} did not finish.`);
}

/** A run waits behind a paused queue. The app pauses one too, after a Stop for example, and then nobody knows that it waits. */
export function noteAutomationWaits(name: string, run: AutomationRun) {
  const title = getSessions().sessions.find((session) => session.id === run.sessionId)?.title;
  noteRun(run, "waiting", `${name} is waiting`, `The message queue of ${title ? `“${title}”` : "its session"} is paused. Resume it there and the run goes on.`);
}

function noteRun(run: AutomationRun, kind: "failed" | "waiting", title: string, body: string) {
  if (!focused) {
    if (sendsBanner()) {
      void dispatchDesktopBanner({
        title,
        body,
        kind,
        target: run.sessionId ? { sessionId: run.sessionId, tabId: run.tabId ?? null } : undefined,
      });
    }
    return;
  }
  playSound(kind);
  if (!run.sessionId || !run.tabId) {
    if (!run.automationId || (getSessions().view === "automations" && getSessions().selectedAutomationId === run.automationId)) return;
    const id = `automation:${run.automationId}:${Date.now()}`;
    notices = [...notices.filter((notice) => notice.automationId !== run.automationId), {
      id, sessionId: "", tabId: "", automationId: run.automationId, kind, title, body, at: Date.now(),
    }];
    emit();
    expireNotice(id);
    return;
  }
  if (getSessions().selectedSessionId === run.sessionId) return;
  const id = `${run.sessionId}:${run.tabId}:${Date.now()}`;
  notices = [...notices.filter((notice) => !(notice.sessionId === run.sessionId && notice.tabId === run.tabId)), {
    id,
    sessionId: run.sessionId,
    tabId: run.tabId,
    kind,
    title,
    body,
    at: Date.now(),
  }];
  emit();
  expireNotice(id);
}

/**
 * An automation on a paired machine failed. `run` is missing for one that
 * failed while this computer was away: what is known then is that it did.
 */
export function noteMachineAutomationFailure(name: string, run: AutomationRun | null, machineName: string, automationId = "") {
  noteAutomationFailure(`${name} on ${machineName}`, run ?? ({ runNumber: 0, automationId, error: `Its last run on ${machineName} did not finish. Open Automations to see why.` } as AutomationRun));
}

/**
 * An Autopilot run on a paired machine came to rest: it waits for a person,
 * or its pull request was merged. Nobody sits in front of that machine, so a
 * merge is news here, unlike one on this computer.
 */
export function noteMachinePipeline(pipeline: IssuePipeline, previous: IssuePipeline | undefined, machineName: string) {
  const subject = pipeline.issue?.title ?? pipeline.branch;
  if (pipeline.state !== "merged") {
    notePipelineState({ ...pipeline, note: `${pipeline.note ?? subject} (${machineName})` }, previous);
    return;
  }
  if (previous?.state === "merged") return;
  readySeen.delete(pipeline.id);
  raisePipelineNotice(pipeline, "done", `${pipeline.issue?.identifier ?? pipeline.branch} was merged`, `${subject} (${machineName})`);
}

/** Ready to merge as last said, or as first seen: pipeline id → what a person would merge. */
const readySeen = new Map<string, string>();
const readyFor = (pipeline: IssuePipeline) => pipeline.verdict?.commit ?? pipeline.reviewCommit ?? "";
/** Last `needsYou` note already seen before an answered turn moved the pipeline to `working`. */
const needsYouNoteSeen = new Map<string, string>();

function sameStopValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameStopValue(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameStopValue(left[key], right[key]));
}

/**
 * When a person asks a follow-up question in a session whose pipeline is already
 * stopped on `needsYou`, the engine temporarily marks it `working` with
 * `answered` holding the prior stop and puts the exact same stop and note back
 * if the turn settles nothing. If the note changed (for example `message_held`
 * adding a terminal action note), it is new news and still notifies.
 */
function restoredSameStop(pipeline: IssuePipeline, previous?: IssuePipeline): boolean {
  if (pipeline.state !== "needsYou" || previous?.state !== "working") return false;
  if (!previous.answered || !pipeline.reason) return false;
  if (!sameStopValue(previous.answered, pipeline.reason)) return false;
  const nextNote = (pipeline.note ?? "").trim();
  const seenNote = needsYouNoteSeen.get(pipeline.id);
  if (seenNote !== undefined) return seenNote === nextNote;
  const priorNeedsYou = pipeline.events?.filter((event) => event.kind === "needsYou") ?? [];
  if (priorNeedsYou.length >= 2) {
    return priorNeedsYou[priorNeedsYou.length - 2].message.trim() === nextNote;
  }
  return false;
}

/**
 * An issue pipeline's state changed from `previous`, and it now waits for a
 * person: something stopped it, or its pull request is ready for them to
 * merge. The same focus-aware path as a session's own attention, pointing at
 * the session that is working on the issue. GitHub works out again whether a
 * branch merges each time its base moves, so the same commit can become ready
 * many times: it is said once.
 */
export function notePipelineState(pipeline: IssuePipeline, previous?: IssuePipeline) {
  if (previous?.state === "readyToMerge") readySeen.set(previous.id, readyFor(previous));
  if (previous?.state === "needsYou") needsYouNoteSeen.set(previous.id, (previous.note ?? "").trim());
  if (!needsPerson(pipeline)) {
    if (!pipeline.answered) needsYouNoteSeen.delete(pipeline.id);
    return;
  }
  if (restoredSameStop(pipeline, previous)) return;
  if (pipeline.state === "needsYou") needsYouNoteSeen.set(pipeline.id, (pipeline.note ?? "").trim());
  else needsYouNoteSeen.delete(pipeline.id);
  const ready = pipeline.state === "readyToMerge";
  // Stopped since: ready again is news again, whatever the commit.
  if (!ready) readySeen.delete(pipeline.id);
  if (ready) {
    if (readySeen.get(pipeline.id) === readyFor(pipeline)) return;
    readySeen.set(pipeline.id, readyFor(pipeline));
    if (!getPrefs().readyToMergeNotifications) return;
  }
  raisePipelineNotice(pipeline, "waiting", `${(pipeline.issue?.identifier ?? pipeline.branch)} ${ready ? "is ready to merge" : "needs you"}`, pipeline.note ?? (pipeline.issue?.title ?? pipeline.branch));
}

function raisePipelineNotice(pipeline: IssuePipeline, kind: AttentionKind, title: string, body: string) {
  const { sessionId, tabId } = pipeline.author;
  if (!looking()) {
    if (!sendsBanner()) return;
    raised = { sessionId, tabId };
    void dispatchDesktopBanner({
      title,
      body,
      kind,
      target: { sessionId, tabId },
    });
    return;
  }
  playSound(kind);
  const id = `pipeline:${pipeline.id}:${Date.now()}`;
  notices = [...notices.filter((notice) => !notice.id.startsWith(`pipeline:${pipeline.id}:`) && !(notice.kind === "started" && notice.sessionId === sessionId && notice.tabId === tabId)), { id, sessionId, tabId, kind, title, body, at: Date.now() }];
  emit();
  expireNotice(id);
}

/**
 * Someone asked to join a shared session. Every new link approves each person
 * (PRO-162), so they wait until the host admits them, and the host may have
 * closed Share long ago. The same focus-aware path as an agent's request:
 * a banner when nobody is looking, else the tone and a notice that opens
 * Share on the session. Only the tone while that Share already lists them.
 */
export function noteShareRequest({ sessionId, person }: JoinRequest) {
  const who = person.displayName || person.email || "Someone";
  const session = getSessions().sessions.find((candidate) => candidate.id === sessionId);
  const title = `${who} asked to join`;
  const body = `${session?.title ? `${session.title}. ` : ""}Open Share to admit or decline them.`;
  if (!looking()) {
    if (sendsBanner()) {
      void dispatchDesktopBanner({
        title,
        body,
        kind: "waiting",
        target: { sessionId },
      });
    }
    return;
  }
  playSound("waiting");
  if (shownShareDialog() === sessionId) return;
  const key = `share:${sessionId}:${person.userId}:`;
  const id = `${key}${Date.now()}`;
  notices = [...notices.filter((notice) => !notice.id.startsWith(key)), { id, sessionId, tabId: "", kind: "waiting", opens: "share", title, body, at: Date.now() }];
  emit();
  expireNotice(id);
}

// ---- cloud sessions (PRO-23 CS-19)

let observeCloud: ReturnType<typeof createCloudAttentionTracker> | null = null;

function agentLabel(harness: string): string {
  return getSessions().harnesses.find((h) => h.id === harness)?.name ?? (harness === "claude" ? "Claude" : harness === "codex" ? "Codex" : harness || "Agent");
}

/** Raise a cloud session's wait or finish: the same focus-aware path as a local tab's. */
export function raiseCloudAttention({ kind, session, tab }: CloudAttention) {
  if (kind === "done") {
    noteCompleted(session.key, tab.tabId);
    return;
  }
  const agent = agentLabel(tab.harness);
  const title = `TerminalX — ${kind === "waiting" ? `${agent} needs attention` : `${agent} hit a problem`}`;
  const where = `${session.title} · ${session.orgName} cloud`;
  const body = kind === "waiting" ? `${where}. Open the session to review its pending request.` : `${where}. Open the session to review its recovery actions.`;
  if (kind === "waiting") noteNeedsReader(session.key, session.title);
  if (!focused) {
    if (sendsBanner()) {
      void dispatchDesktopBanner({
        title,
        body,
        kind,
        target: { sessionId: session.key, tabId: tab.tabId },
      });
    }
    return;
  }
  playSound(kind);
  if (getSessions().selectedSessionId === session.key) return;
  const id = `${session.key}:${tab.tabId}:${Date.now()}`;
  notices = [...notices.filter((n) => !(n.sessionId === session.key && n.tabId === tab.tabId)), { id, sessionId: session.key, tabId: tab.tabId, kind, harness: tab.harness, title, body, at: Date.now() }];
  emit();
  expireNotice(id);
}

function onCloudSessions() {
  // Attention and badge counts deliberately use ALL live organizations, never the sidebar visibility projection.
  observeCloud ??= createCloudAttentionTracker();
  for (const event of observeCloud(getCloudDashboard())) {
    const { kind, session, tab } = event;
    // A request is one, whatever else is known. Any other wait may be that of a chat about to go on by itself.
    if (kind !== "waiting" || tab.requestIds.length || tab.from !== "live") {
      raiseCloudAttention(event);
      continue;
    }
    onceKnown(`${session.key}/${tab.tabId}`, () => {
      const now = getCloudDashboard().find((other) => other.key === session.key)?.tabs.find((other) => other.tabId === tab.tabId);
      if (now?.turnFailed) raiseCloudAttention({ ...event, kind: "failed" });
      // Rather one call too many than none: also for a chat that is not known here any more.
      else if (!now || now.status === "waiting") raiseCloudAttention(event);
    });
  }
}

// ---- sessions on paired machines (PRO-346)

let observeMachines: ReturnType<typeof createMachineAttentionTracker> | null = null;

/** Raise a machine session's wait or finish: the same focus-aware path as a local tab's. */
export function raiseMachineAttention({ kind, session, tab }: MachineAttention) {
  if (kind === "done") {
    noteCompleted(session.key, tab.tabId);
    return;
  }
  const agent = agentLabel(tab.harness);
  const failed = kind === "failed";
  const title = `TerminalX — ${agent} ${failed ? "hit a problem" : "needs attention"}`;
  const where = `${session.title} · ${session.machineName}`;
  const body = `${where}. Open the session to review ${failed ? "the conversation" : "its pending request"}.`;
  if (kind === "waiting") noteNeedsReader(session.key, session.title);
  if (!looking()) {
    if (!sendsBanner()) return;
    raised = { sessionId: session.key, tabId: tab.tabId };
    void dispatchDesktopBanner({
      title,
      body,
      kind,
      target: { sessionId: session.key, tabId: tab.tabId },
    });
    return;
  }
  playSound(kind);
  if (getSessions().selectedSessionId === session.key) return;
  const id = `${session.key}:${tab.tabId}:${Date.now()}`;
  // In the app, a wait names the machine (21.09): "Mac mini needs you", with Open.
  const notice: Notice = {
    id,
    sessionId: session.key,
    tabId: tab.tabId,
    kind,
    title: failed ? `${agent} hit a problem on ${session.machineName}` : `${session.machineName} needs you`,
    body: failed ? `Open ${session.title} to review the conversation.` : machineWaitText(session.title, tab.pendingApprovals),
    at: Date.now(),
    action: "open",
  };
  notices = [...notices.filter((n) => !(n.sessionId === session.key && n.tabId === tab.tabId)), notice];
  emit();
  expireNotice(id);
}

/** "Bisect the flaky relay e2e is waiting for an approval." (21.09). */
export function machineWaitText(sessionTitle: string, pendingApprovals: number): string {
  return `${sessionTitle} is waiting for ${pendingApprovals > 0 ? "an approval" : "you"}.`;
}

function onMachineSessions() {
  observeMachines ??= createMachineAttentionTracker();
  // Off, the list is empty: the tracker forgets every tab, and turning it on again starts from what is known then.
  for (const event of observeMachines(getMachineDashboard())) {
    // An approval is asked of the person. Any other wait may be a turn that was cut off, and goes on by itself.
    if (event.kind === "waiting" && !event.tab.pendingApprovals) holdMachineWait(event);
    else raiseMachineAttention(event);
  }
}

/** Say of a chat that waits what is known of it a moment later: that it waits, that it failed, or nothing, as it goes on by itself. */
function holdMachineWait({ session: { key }, tab: { tabId } }: MachineAttention) {
  onceKnown(`${key}/${tabId}`, () => {
    const session = getMachineDashboard().find((one) => one.key === key);
    const tab = session?.tabs.find((one) => one.tabId === tabId);
    if (!session || !tab) return;
    if (tab.status === "waiting") raiseMachineAttention({ kind: "waiting", session, tab });
    else if (tab.turnFailed) raiseMachineAttention({ kind: "failed", session, tab });
  });
}

/** Sessions that want the reader back: waiting, or finished and unread. */
const wantsReader = (s: DashboardSession) => !s.archived && s.tabs.length > 0 && (sessionColumn(s) === "needs" || waitingPipelines.has(s.id) || isUnread(s));

// ---- dock badge

/** Sessions whose Autopilot pipeline waits for a person, by id. */
let waitingPipelines: ReadonlySet<string> = new Set();

/** The pipelines changed: the badge counts the sessions of those that wait for a person. */
export function notePipelinesWaiting(sessionIds: ReadonlySet<string>) {
  if (sessionIds.size === waitingPipelines.size && [...sessionIds].every((id) => waitingPipelines.has(id))) return;
  waitingPipelines = sessionIds;
  if (started) refreshBadge();
}

let lastBadge = -1;
function refreshBadge() {
  // One badge for the app, kept by the main window: two windows counting
  // would only race each other to write the same number.
  if (appWindow() !== "main") return;
  const local = getSessions().sessions.filter((s) => !s.archived && (["waiting", "completed"].includes(sessionStatus(s)) || (s.tabs.length > 0 && waitingPipelines.has(s.id)))).length;
  // Cloud sessions that want the reader back: waiting, or finished and unread.
  const cloud = getCloudDashboard().filter(wantsReader).length;
  // Sessions on paired machines count the same way; none while no machine is paired.
  const machines = getMachineDashboard().filter(wantsReader).length;
  const n = local + cloud + machines;
  if (n === lastBadge) return;
  lastBadge = n;
  try {
    getCurrentWindow()
      .setBadgeCount(n > 0 ? n : undefined)
      .catch(() => {});
  } catch {
    /* not inside a webview */
  }
}

let started = false;
export function startNotifications() {
  if (started) return;
  started = true;
  // The session on screen is part of where the reader is.
  let shown = getSessions().selectedSessionId;
  publishPresence();
  subscribeSessions(() => {
    const now = getSessions().selectedSessionId;
    if (now === shown) return;
    shown = now;
    publishPresence();
    if (now && looking()) {
      dismissSessionNotices(now);
      emitCrossDeviceDismissal({ sessionId: now, sourceDevice: "desktop" });
    }
  });
  subscribeFloating(publishPresence);
  // Each window hears each switch and decides for itself, as for a status change.
  void bootDesktopNotifications().catch(() => {});
  void bootMobilePushNotifications().catch(() => {});
  void Promise.resolve().then(() => listen<AccountSwitchNotice>("account_switch", ({ payload }) => noteAccountSwitch(payload))).catch(() => {});
  void Promise.resolve().then(() => listen<AgentFailoverNotice>("agent_failover", ({ payload }) => noteAgentFailover(payload))).catch(() => {});
  void Promise.resolve().then(() => listen<DutyReportEvent>("bot_duty_report", ({ payload }) => noteDutyReport(payload))).catch(() => {});
  // Cloud and machine sessions and the badge are the main window's: the floating window shows none of them.
  if (appWindow() !== "main") return;
  void Promise.resolve().then(() => listen<AttentionFocusTarget>("notification_clicked", ({ payload }) => focusFromNotification(payload))).catch(() => {});
  // Secondary windows are made by this run. Discard presence from a previous
  // run before any can be created.
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PRESENCE_PREFIX) && key !== presenceKey("main")) localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable */
  }
  subscribeSessions(refreshBadge);
  startIsland(() => !looking() && !presenceElsewhere()?.focused);
  // Join requests for any shared session, heard whichever session is on screen.
  // Only the main window listens, so one window speaks for each request.
  onJoinRequest(noteShareRequest);
  void bootLocalSharing().catch(() => {});
  subscribeCloudDashboard(() => {
    onCloudSessions();
    refreshBadge();
  });
  onCloudSessions();
  subscribeMachineDashboard(() => {
    onMachineSessions();
    refreshBadge();
  });
  onMachineSessions();
  refreshBadge();
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
