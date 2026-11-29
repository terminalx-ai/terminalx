import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { getPrefs } from "@/lib/prefs";
import { getSessions, selectSession, subscribeSessions } from "@/lib/sessions";
import { isTabMuted } from "@/lib/tabLayouts";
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
import { isMac } from "./shortcuts";
import { completionSoundNotes, resolveCompletionSound, type CompletionSoundId, type ToneNote } from "@/lib/completionSounds";
import { bootDesktopNotifications, desktopNotificationsEnabled } from "@/lib/desktopNotifications";
import { clearNotificationsOff, notificationsOffHidden, showNotificationsOff } from "@/components/ui/NotificationsOffCard";

/**
 * Attention, graded by where the reader is. A turn finishing or an agent
 * asking for a decision is: a desktop banner when another app has focus, an
 * in-app notice when the app is focused but a different session is showing,
 * and only the tone when the session is already on screen. The dock badge
 * counts sessions that want the reader back.
 *
 * The app has several windows and one reader. Every window hears every status
 * change, so each decides for itself and they must not both speak: the window
 * that has the focus raises the tone and the notice; when none has it, the
 * main window alone sends the banner and keeps the dock badge. A banner about
 * the session the floating window shows brings that window back when the
 * reader returns to the app.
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
  /** Drawn with an Open button under its text (21.09's "Mac mini needs you"), not as one clickable card. */
  action?: "open";
}

let notices: Notice[] = [];
const NO_NOTICES: Notice[] = [];
const expiryTimers = new Map<string, number>();
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function emit() {
  // A replacement no longer owns a timer, even when it arrived during a decision.
  for (const [id, timer] of expiryTimers) {
    if (notices.some(n => n.id === id)) continue;
    window.clearTimeout(timer);
    expiryTimers.delete(id);
  }
  for (const l of listeners) l();
}

function expireNotice(id: string) {
  if (noticesDeferred()) return;
  window.clearTimeout(expiryTimers.get(id));
  expiryTimers.set(id, window.setTimeout(() => dismissNotice(id), 8000));
}

subscribeNoticeDeferral(() => {
  for (const timer of expiryTimers.values()) window.clearTimeout(timer);
  expiryTimers.clear();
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

export function dismissNotice(id: string) {
  notices = notices.filter((n) => n.id !== id);
  emit();
}

export function openNotice(n: Notice) {
  // A cloud session opens on the tab that asked, and only looks: nothing wakes its workspace.
  if (isCloudKey(n.sessionId)) openCloudSession(n.sessionId, n.tabId);
  // A session on a paired machine opens in its machine's view (PRO-346).
  else if (isMachineKey(n.sessionId)) openMachineSession(n.sessionId);
  else selectSession(n.sessionId);
  if (n.opens === "share") openSessionShare(n.sessionId);
  dismissNotice(n.id);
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
  recheckNotifications();
  const wasAway = !looking() && !presenceElsewhere()?.focused;
  focused = true;
  publishPresence();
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
    if (event.key?.startsWith(PRESENCE_PREFIX) && event.key !== presenceKey(appWindow()) && event.storageArea === localStorage && presenceElsewhere()?.focused) raised = null;
  });
}

/** Whether a banner is this window's to send: nobody is looking, desktop notifications are enabled, and this is the main window. */
function sendsBanner(): boolean {
  return desktopNotificationsEnabled() && !looking() && !presenceElsewhere()?.focused && appWindow() === "main";
}

// ---- sounds, synthesised so there is nothing to ship

let audio: { ctx: AudioContext; pending: number } | null = null;

function closeAudio(current: NonNullable<typeof audio>) {
  if (audio !== current) return;
  // Detach immediately: a chime arriving while close() settles needs a new context.
  audio = null;
  void current.ctx.close().catch(() => {});
}
function tone(notes: ToneNote[], gain = 0.06) {
  let current: typeof audio = null;
  try {
    current = audio ??= { ctx: new AudioContext(), pending: 0 };
    const { ctx } = current;
    const playing = current;
    if (ctx.state === "suspended") void ctx.resume().catch(() => closeAudio(playing));
    const t0 = ctx.currentTime;
    for (const n of notes) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = n.type ?? "sine";
      o.frequency.value = n.f;
      const peak = n.gain ?? gain;
      g.gain.setValueAtTime(0, t0 + n.at);
      g.gain.linearRampToValueAtTime(peak, t0 + n.at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + n.at + n.len);
      o.connect(g).connect(ctx.destination);
      // Count all scheduled notes, including overlapping chimes and their tails.
      playing.pending++;
      o.onended = () => {
        o.disconnect();
        g.disconnect();
        if (--playing.pending === 0) closeAudio(playing);
      };
      o.start(t0 + n.at);
      o.stop(t0 + n.at + n.len + 0.05);
    }
  } catch {
    if (current) closeAudio(current);
    /* no audio device */
  }
}

/** Play a specific bundled completion sound through WebAudio (used by Settings → General → Test and at turn end). */
export function playCompletionSound(id: CompletionSoundId) {
  const recipe = completionSoundNotes(id);
  if (!recipe) return;
  tone(recipe.notes, recipe.gain);
}

export function playSound(kind: AttentionKind) {
  const prefs = getPrefs();
  if (!prefs.sounds) return;
  if (kind === "done") {
    playCompletionSound(resolveCompletionSound(prefs));
  } else if (kind === "waiting") {
    tone([{ f: 880, at: 0, len: 0.16 }, { f: 880, at: 0.22, len: 0.24 }]);
  } else {
    tone([{ f: 440, at: 0, len: 0.3 }, { f: 349.2, at: 0.2, len: 0.4 }]);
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
let blocked = false;
async function notificationsBlocked(): Promise<boolean> {
  try {
    blocked = (await invoke<string>("notification_permission")) === "denied";
  } catch {
    blocked = false;
  }
  return blocked;
}

/** A session needs the reader: if macOS blocks the banner, the card says so and names it. Main window, macOS only. */
function noteNeedsReader(sessionId: string, sessionTitle: string) {
  if (!desktopNotificationsEnabled() || !isMac || appWindow() !== "main" || notificationsOffHidden()) return;
  void notificationsBlocked().then((off) => {
    if (off && !notificationsOffHidden()) showNotificationsOff({ sessionId, sessionTitle });
  });
}

/** Back in the app, perhaps from System Settings: allowed now, the card goes. */
function recheckNotifications() {
  if (!blocked || appWindow() !== "main") return;
  void notificationsBlocked().then((off) => {
    if (!off) clearNotificationsOff();
  });
}

function summarise(_session: SessionEntry, tab: TabEntry, kind: AttentionKind): { title: string; body: string } {
  const agent = getSessions().harnesses.find((h) => h.id === tab.harness)?.name ?? "Agent";
  const status = kind === "waiting" ? `${agent} needs attention` : kind === "failed" ? `${agent} hit a problem` : `${agent} finished`;
  const title = `TerminalX — ${status}`;
  return { title, body: kind === "waiting" ? "Open the session to review its recovery actions or pending request." : "Open the session to review the conversation." };
}

/** Called for every tab status change; decides what, if anything, to raise. */
export function noteStatusChange(session: SessionEntry, tab: TabEntry, prev: TabStatus, next: TabStatus) {
  let kind: AttentionKind | null = null;
  if (next === "waiting" && prev !== "waiting") kind = "waiting";
  else if (next === "completed" && prev === "in_progress") kind = "done";
  if (!kind) return;
  // Helpers report through their parent, not directly to the reader. This also
  // covers retry workers and verifier tabs, without waiting for run metadata.
  if (session.parent) return;
  // A duty's run tells its owner through its report (PRO-471): "nothing new" tells nobody, quiet hours hold the rest.
  if (session.botDuty && kind === "done") return;
  // A tab the reader muted raises nothing: no banner, no notice, no tone. Its row and the dock badge still show its state.
  if (isTabMuted(session, tab.id, getSessions().chatsPath)) return;
  const { title, body } = summarise(session, tab, kind);
  if (kind === "waiting") noteNeedsReader(session.id, session.title);
  const onScreen = looking() && getSessions().selectedSessionId === session.id;
  if (!looking()) {
    // The other window has the reader, or this is not the window that sends banners.
    if (!sendsBanner()) return;
    raised = { sessionId: session.id, tabId: tab.id };
    void canNotify().then((ok) => ok && sendNotification({ title, body }));
    return;
  }
  playSound(kind);
  if (onScreen) return;
  const id = `${session.id}:${tab.id}:${Date.now()}`;
  notices = [...notices.filter((n) => !(n.sessionId === session.id && n.tabId === tab.id)), { id, sessionId: session.id, tabId: tab.id, kind, title, body, at: Date.now() }];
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
    void canNotify().then((ok) => ok && sendNotification({ title, body }));
    return;
  }
  const kind: NoticeKind = notice.outcome === "switched" ? "done" : "waiting";
  const id = `account-switch:${session.id}:${notice.tabId}:${Date.now()}`;
  notices = [...notices.filter((n) => !(n.sessionId === session.id && n.tabId === notice.tabId)), { id, sessionId: session.id, tabId: notice.tabId, kind, title, body, at: Date.now() }];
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
    void canNotify().then((ok) => ok && sendNotification({ title, body }));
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
  const title = `${name} failed`;
  const body = run.error ?? `Run ${run.runNumber} did not finish.`;
  if (!focused) {
    if (sendsBanner()) void canNotify().then((ok) => ok && sendNotification({ title, body }));
    return;
  }
  playSound("failed");
  if (!run.sessionId || !run.tabId || getSessions().selectedSessionId === run.sessionId) return;
  const id = `${run.sessionId}:${run.tabId}:${Date.now()}`;
  notices = [...notices.filter((notice) => !(notice.sessionId === run.sessionId && notice.tabId === run.tabId)), {
    id,
    sessionId: run.sessionId,
    tabId: run.tabId,
    kind: "failed",
    title,
    body,
    at: Date.now(),
  }];
  emit();
  expireNotice(id);
}

/**
 * An issue pipeline came to rest: it wants the reader, is ready for them, or
 * merged. The same focus-aware path as a session's own attention, pointing at
 * the session that is working on the issue.
 */
export function notePipelineState(pipeline: IssuePipeline) {
  const kind: NoticeKind | null = pipeline.state === "needsYou" ? "waiting" : null;
  if (!kind) return;
  const what = pipeline.state === "needsYou" ? "needs you" : pipeline.state === "merged" ? "merged" : "is ready to merge";
  const title = `${(pipeline.issue?.identifier ?? pipeline.branch)} ${what}`;
  const body = pipeline.note ?? (pipeline.issue?.title ?? pipeline.branch);
  const { sessionId, tabId } = pipeline.author;
  if (!looking()) {
    if (!sendsBanner()) return;
    raised = { sessionId, tabId };
    void canNotify().then((ok) => ok && sendNotification({ title, body }));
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
    if (sendsBanner()) void canNotify().then((ok) => ok && sendNotification({ title, body }));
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
  const agent = agentLabel(tab.harness);
  const title = `TerminalX — ${kind === "waiting" ? `${agent} needs attention` : kind === "failed" ? `${agent} hit a problem` : `${agent} finished`}`;
  const where = `${session.title} · ${session.orgName} cloud`;
  const body = kind === "waiting" ? `${where}. Open the session to review its pending request.` : kind === "failed" ? `${where}. Open the session to review its recovery actions.` : `${where}. Open the session to review the conversation.`;
  if (kind === "waiting") noteNeedsReader(session.key, session.title);
  if (!focused) {
    if (sendsBanner()) void canNotify().then((ok) => ok && sendNotification({ title, body }));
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
  for (const event of observeCloud(getCloudDashboard())) raiseCloudAttention(event);
}

// ---- sessions on paired machines (PRO-346)

let observeMachines: ReturnType<typeof createMachineAttentionTracker> | null = null;

/** Raise a machine session's wait or finish: the same focus-aware path as a local tab's. */
export function raiseMachineAttention({ kind, session, tab }: MachineAttention) {
  const agent = agentLabel(tab.harness);
  const title = `TerminalX — ${kind === "waiting" ? `${agent} needs attention` : `${agent} finished`}`;
  const where = `${session.title} · ${session.machineName}`;
  const body = kind === "waiting" ? `${where}. Open the session to review its pending request.` : `${where}. Open the session to review the conversation.`;
  if (kind === "waiting") noteNeedsReader(session.key, session.title);
  if (!looking()) {
    if (!sendsBanner()) return;
    raised = { sessionId: session.key, tabId: tab.tabId };
    void canNotify().then((ok) => ok && sendNotification({ title, body }));
    return;
  }
  playSound(kind);
  if (getSessions().selectedSessionId === session.key) return;
  const id = `${session.key}:${tab.tabId}:${Date.now()}`;
  // In the app, a wait names the machine (21.09): "Mac mini needs you", with Open.
  const notice: Notice =
    kind === "waiting"
      ? { id, sessionId: session.key, tabId: tab.tabId, kind, title: `${session.machineName} needs you`, body: machineWaitText(session.title, tab.pendingApprovals), at: Date.now(), action: "open" }
      : { id, sessionId: session.key, tabId: tab.tabId, kind, harness: tab.harness, title, body, at: Date.now() };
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
  for (const event of observeMachines(getMachineDashboard())) raiseMachineAttention(event);
}

/** Sessions that want the reader back: waiting, or finished and unread. */
const wantsReader = (s: DashboardSession) => !s.archived && s.tabs.length > 0 && (sessionColumn(s) === "needs" || isUnread(s));

// ---- dock badge

let lastBadge = -1;
function refreshBadge() {
  // One badge for the app, kept by the main window: two windows counting
  // would only race each other to write the same number.
  if (appWindow() !== "main") return;
  const local = getSessions().sessions.filter((s) => !s.archived && ["waiting", "completed"].includes(sessionStatus(s))).length;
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
  });
  subscribeFloating(publishPresence);
  // Each window hears each switch and decides for itself, as for a status change.
  void bootDesktopNotifications().catch(() => {});
  void Promise.resolve().then(() => listen<AccountSwitchNotice>("account_switch", ({ payload }) => noteAccountSwitch(payload))).catch(() => {});
  void Promise.resolve().then(() => listen<DutyReportEvent>("bot_duty_report", ({ payload }) => noteDutyReport(payload))).catch(() => {});
  // Cloud and machine sessions and the badge are the main window's: the floating window shows none of them.
  if (appWindow() !== "main") return;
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
