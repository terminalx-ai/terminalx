import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { androidChannel } from "./android-channels";
import { dismissAnsweredNotice, dismissDeliveredNotificationsForSession, wasDismissed } from "./dismissal";
import { onAnswered, wasAnswered } from "../data/answered";
import { prepareCategory } from "../notification-actions";
import { readHosts } from "../store/hosts";
import { hostDisplayName, FALLBACK_HOST_LABEL } from "../store/host-name";
import type { HostConnection } from "../transport/connection";
import { present, shouldShow, subscribeFilter, type HostNotification, type SubscribeFilter } from "./filter";
import { getLiveNotificationHosts, setLiveNotificationHosts } from "./live-hosts";
import { deliveryOn } from "./model";
import {
  hostIdsOverlap,
  readNativeNotificationData,
  readNotificationHostIds,
  readNotificationString,
  readNotificationTabId,
} from "./native-data";
import { notificationPermission, requestNotificationPermission, type PermissionState } from "./permissions";
import { bindConnectionHost, connectionHost, loadNotificationSettings, onNotificationSettingsChanged, setMachineNotifications, updateNotificationSettings } from "./store";
import {
  syncLiveActivitiesForSettings,
  syncLiveActivityActiveTarget,
  syncLiveActivityFromNotification,
} from "./live-activities";
import { getPushEncryptionDeviceId } from "./cloud-push";
import { getOrCreatePushPublicKey, syncPushLockScreenShow } from "../../modules/tx-push-crypto";

// For as long as the app runs: a request that was answered anywhere in it keeps no notice, and no buttons, on the screen.
onAnswered((request) => { void dismissAnsweredNotice(request).catch(() => undefined); });

/** The session/thread currently open on screen, used for exact foreground push suppression. */
export interface ActiveNotificationTarget {
  hostId?: string | null;
  relayHostId?: string | null;
  sessionId: string | null;
  tabId?: string | null;
  threadId?: string | null;
}

const SUPPRESS_FOREGROUND: Notifications.NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

let activeNotificationTarget: ActiveNotificationTarget | null = null;

export { getLiveNotificationHosts, setLiveNotificationHosts };

/**
 * Updates which session/thread is currently focused on screen.
 * When a session becomes active, any already-delivered OS notifications for
 * that exact session are also dismissed from the notification tray.
 */
export function setActiveNotificationTarget(target: ActiveNotificationTarget | null): void {
  activeNotificationTarget = target;
  void syncLiveActivityActiveTarget(target);
  if (target?.sessionId || target?.threadId) {
    void dismissDeliveredNotificationsForSession({
      hostId: target.hostId ?? undefined,
      relayHostId: target.relayHostId ?? undefined,
      sessionId: target.sessionId ?? undefined,
      tabId: target.tabId ?? undefined,
      threadId: target.threadId ?? undefined,
    });
  }
}

export function getActiveNotificationTarget(): ActiveNotificationTarget | null {
  return activeNotificationTarget;
}

function isRemotePushNotification(request: { trigger?: unknown }): boolean {
  const trigger = request.trigger;
  return Boolean(trigger && typeof trigger === "object" && "type" in trigger && (trigger as { type?: unknown }).type === "push");
}

/**
 * Computes foreground notification behavior for an incoming notification.
 *
 * - Remote APNs/FCM pushes for a host that ALREADY has a live foreground
 *   WebSocket notification stream are suppressed so the user only sees the
 *   rich E2EE local notification (never duplicate banners).
 * - Remote pushes from OTHER machines (not currently connected over WebSocket)
 *   still show immediately in the foreground.
 * - Notifications for OTHER sessions/threads are NOT suppressed when the app is
 *   foregrounded — only notifications targeting the exact active session/thread
 *   currently on screen are suppressed.
 */
export function foregroundNotificationBehavior(
  notification: Notifications.Notification,
  activeTarget: ActiveNotificationTarget | null,
  liveHosts: ReadonlySet<string> = getLiveNotificationHosts(),
): Notifications.NotificationBehavior {
  const data = readNativeNotificationData(notification.request);
  const content = notification.request.content as { threadIdentifier?: unknown };
  const threadIdentifier = typeof content.threadIdentifier === "string" && content.threadIdentifier.length > 0
    ? content.threadIdentifier
    : null;
  const silent = data?.silent === true;
  const notifHostIds = readNotificationHostIds(data);

  // Deduplicate metadata-only remote APNs/FCM pushes while this host's live E2EE
  // notification stream is actively delivering in the foreground.
  if (
    isRemotePushNotification(notification.request) &&
    liveHosts.size > 0 &&
    notifHostIds.some((id) => liveHosts.has(id))
  ) {
    return SUPPRESS_FOREGROUND;
  }

  if (activeTarget) {
    const notifSessionId = readNotificationString(data, "sessionId");
    const notifTabId = readNotificationTabId(data);

    // Exact threadId match (when both specify a thread identifier).
    if (activeTarget.threadId && threadIdentifier && activeTarget.threadId === threadIdentifier) {
      return SUPPRESS_FOREGROUND;
    }

    // Exact active session match: require sessionId to match, plus hostId/tabId whenever both sides specify them.
    if (activeTarget.sessionId && notifSessionId && activeTarget.sessionId === notifSessionId) {
      const hostMatches = hostIdsOverlap([activeTarget.hostId, activeTarget.relayHostId], notifHostIds);
      const tabMatches = !activeTarget.tabId || !notifTabId || activeTarget.tabId === notifTabId;
      if (hostMatches && tabMatches) {
        return SUPPRESS_FOREGROUND;
      }
    }
  }

  return {
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: !silent,
    shouldSetBadge: false,
  };
}

/** One Mac's live notification stream on this phone. */
interface Delivery {
  connection: HostConnection;
  /** Set while subscribed. */
  unsubscribe?: () => void;
  /** The filter subscribed with; null when the Mac takes none (older Mac: empty params). */
  filterKey?: string | null;
  /** True once `notifications.setPreferences({ enabled: false })` was sent for this connection. */
  disabledSynced?: boolean;
}

const notificationQueues = new Map<string, Promise<void>>();
const deliveries = new Map<string, Delivery>();
const reconcileQueues = new Map<string, Promise<boolean>>();
const watchedConnections = new WeakSet<HostConnection>();

Notifications.setNotificationHandler({
  handleNotification: async (notification) =>
    foregroundNotificationBehavior(notification, activeNotificationTarget),
});

// A change of choices reaches every connected Mac: it subscribes, resubscribes with the new filter, or stops.
onNotificationSettingsChanged((settings) => {
  void syncLiveActivitiesForSettings(settings);
  for (const hostId of deliveries.keys()) void reconcile(hostId);
});

/**
 * On connecting to a Mac: subscribe and catch up when its notifications are
 * on and iOS allows them. Resolves whether it subscribed.
 */
export async function restoreLocalNotifications(connection: HostConnection, hostId: string): Promise<boolean> {
  attach(connection, hostId);
  return reconcile(hostId, true);
}

/** The pre-#990 per-Mac switch turned on: asks iOS, then turns on notifications and this Mac. */
export async function enableLocalNotifications(connection: HostConnection, hostId: string): Promise<boolean> {
  if ((await requestNotificationPermission()) !== "granted") return false;
  attach(connection, hostId);
  await updateNotificationSettings((settings) => ({ ...settings, allow: true, machines: { ...settings.machines, [hostId]: true } }));
  return reconcile(hostId, true);
}

/** The pre-#990 per-Mac switch turned off: this Mac's notifications stop. */
export async function disableLocalNotifications(hostId: string): Promise<void> {
  stop(hostId);
  await setMachineNotifications(hostId, false);
}

/** Whether this Mac's notifications reach the phone (master switch and machine on). */
export async function localNotificationsEnabled(hostId: string): Promise<boolean> {
  return deliveryOn(await loadNotificationSettings(), hostId);
}

/**
 * The master switch. Turning it on asks iOS when it has not been asked; the
 * choice is kept either way, and the screen shows the iOS state it returns.
 */
export async function setNotificationsAllowed(on: boolean): Promise<PermissionState> {
  const permission = on ? await requestNotificationPermission() : await notificationPermission();
  await updateNotificationSettings((settings) => ({ ...settings, allow: on }));
  return permission;
}

/**
 * Check iOS again and subscribe or stop to match, for every connected Mac.
 * For when the app returns to the foreground: the person may have turned
 * notifications on or off in iOS Settings meanwhile. Resolves the iOS state.
 */
export async function refreshLocalNotifications(): Promise<PermissionState> {
  await Promise.all([...deliveries.keys()].map((hostId) => reconcile(hostId)));
  return notificationPermission();
}

export async function handleNotificationEvent(hostId: string, value: unknown): Promise<void> {
  const event = parseNotification(value);
  if (!event) return;
  const settings = await loadNotificationSettings();
  if (!deliveryOn(settings, hostId)) return;
  await serialized(hostId, async () => {
    const watermark = await readWatermark(hostId);
    if (watermark?.epoch === event.epoch && event.seq <= watermark.lastSeenSeq) return;
    if (event.sessionId && await wasDismissed({ hostId, notificationId: event.sessionId, epoch: event.epoch, seq: event.seq })) {
      if (event.kind === "finished" || event.kind === "failed") {
        void syncLiveActivityFromNotification(hostId, FALLBACK_HOST_LABEL, event, settings);
      }
      await writeWatermark(hostId, event);
      return;
    }
    await deliver(hostId, event);
    await writeWatermark(hostId, event);
  });
}

/**
 * `connection` now reaches `hostId`. One connection reaches one Mac at a time
 * (the app reuses it when the person switches Mac), so the entry of any other
 * Mac on the same connection is removed, not only unsubscribed: kept, a later
 * settings change or foreground refresh would subscribe that connection again
 * under the old host id, and the new Mac's notifications would be shown with
 * the old Mac's settings, watermark and name.
 */
function attach(connection: HostConnection, hostId: string): void {
  bindConnectionHost(connection, hostId);
  for (const [other, delivery] of [...deliveries]) {
    if (other !== hostId && delivery.connection === connection) {
      delivery.unsubscribe?.();
      deliveries.delete(other);
    }
  }
  const existing = deliveries.get(hostId);
  if (existing?.connection === connection) return;
  // The same Mac over a new connection: the old stream belongs to the old one.
  existing?.unsubscribe?.();
  deliveries.set(hostId, { connection });
  watchCapabilities(connection);
}

/**
 * Subscribe, resubscribe or stop, as the settings and iOS now say. Runs one
 * at a time per Mac and reads the settings when it runs, so a slower earlier
 * run cannot subscribe with choices a later change replaced.
 */
function reconcile(hostId: string, catchUp = false): Promise<boolean> {
  const previous = reconcileQueues.get(hostId) ?? Promise.resolve(false);
  // Never rejects: callers fire it and forget (a settings change, a capability change).
  const next = previous.catch(() => false).then(() => reconcileNow(hostId, catchUp)).catch(() => false);
  reconcileQueues.set(hostId, next);
  void next.finally(() => { if (reconcileQueues.get(hostId) === next) reconcileQueues.delete(hostId); });
  return next;
}

/** Re-reconciles all active Mac notification subscriptions (e.g. after cloud push device id becomes known). */
export function reconcileAllLocalNotifications(): void {
  for (const hostId of deliveries.keys()) {
    void reconcile(hostId, false);
  }
}

async function reconcileNow(hostId: string, catchUp: boolean): Promise<boolean> {
  const delivery = deliveries.get(hostId);
  if (!delivery) return false;
  // Still this Mac's entry, on a connection that still reaches it.
  const current = () => deliveries.get(hostId) === delivery && connectionHost(delivery.connection) === hostId;
  const settings = await loadNotificationSettings();
  void syncPushLockScreenShow(settings.lockScreen.show);
  if (!deliveryOn(settings, hostId) || (await notificationPermission()) !== "granted") {
    if (current()) {
      stop(hostId);
      if (!delivery.disabledSynced) {
        const offered = await offeredFeatures(delivery.connection);
        let pushEncryption: { relayDeviceId: string; publicKey: string } | null = null;
        if (offered.pushEncryption === 1) {
          const relayDeviceId = getPushEncryptionDeviceId();
          if (relayDeviceId) {
            const publicKey = await getOrCreatePushPublicKey();
            if (publicKey) pushEncryption = { relayDeviceId, publicKey };
          }
        }
        if (!current()) return false;
        const result = await delivery.connection
          .request("notifications.setPreferences", {
            enabled: false,
            ...(pushEncryption ? { pushEncryption } : {}),
          })
          .catch(() => null);
        if (current() && result?.ok) {
          delivery.disabledSynced = true;
        }
      }
    }
    return false;
  }
  delivery.disabledSynced = false;
  const offered = await offeredFeatures(delivery.connection);
  const filter = offered.notificationFilters === 1
    ? subscribeFilter(await loadNotificationSettings(), hostId, {
        bots: offered.bots === 1,
        swarmOrchestration: offered.swarmOrchestration === 1,
        automations: offered.automations === 1,
      })
    : null;
  let pushEncryption: { relayDeviceId: string; publicKey: string } | null = null;
  if (offered.pushEncryption === 1) {
    const relayDeviceId = getPushEncryptionDeviceId();
    if (relayDeviceId) {
      const publicKey = await getOrCreatePushPublicKey();
      if (publicKey) {
        pushEncryption = { relayDeviceId, publicKey };
      }
    }
  }
  if (!current()) return false;
  const filterKey = JSON.stringify({ filter, pushEncryption });
  if (delivery.unsubscribe && delivery.filterKey === filterKey && !catchUp) return true;
  if (catchUp || !delivery.unsubscribe) await catchUpMissed(hostId, delivery.connection, filter, current);
  if (!current()) return false;
  delivery.unsubscribe?.();
  const subscribeParams: Record<string, unknown> = {};
  if (filter) subscribeParams.filter = filter;
  if (pushEncryption) subscribeParams.pushEncryption = pushEncryption;
  delivery.unsubscribe = delivery.connection.subscribe("notifications.subscribe", subscribeParams, (value) => {
    const event = value && typeof value === "object" && "event" in value ? (value as { event?: unknown }).event : value;
    void handleNotificationEvent(hostId, event);
  });
  delivery.filterKey = filterKey;
  return true;
}

/** This Mac's stream stops; its entry stays, so turning it back on subscribes again. */
function stop(hostId: string): void {
  const delivery = deliveries.get(hostId);
  delivery?.unsubscribe?.();
  if (delivery) { delete delivery.unsubscribe; delete delivery.filterKey; }
}

async function catchUpMissed(hostId: string, connection: HostConnection, filter: SubscribeFilter | null, current: () => boolean): Promise<void> {
  await serialized(hostId, async () => {
    const watermark = await readWatermark(hostId);
    let missed: Awaited<ReturnType<typeof connection.request<unknown>>>;
    try {
      missed = await connection.request<unknown>("notifications.missedSince", { ...(watermark ?? { lastSeenSeq: 0, epoch: null }), ...(filter ? { filter } : {}) });
    } catch {
      // Disconnected: the stream is still registered below, and the next connection catches up from this watermark.
      return;
    }
    // Answered by another Mac when the connection moved meanwhile: not this Mac's events.
    if (!missed.ok || !current()) return;
    for (const event of notificationList(missed.value)) {
      const latest = await readWatermark(hostId);
      if (latest?.epoch === event.epoch && event.seq <= latest.lastSeenSeq) continue;
      if (event.sessionId && await wasDismissed({ hostId, notificationId: event.sessionId, epoch: event.epoch, seq: event.seq })) {
        if (event.kind === "finished" || event.kind === "failed") {
          const settings = await loadNotificationSettings();
          void syncLiveActivityFromNotification(hostId, FALLBACK_HOST_LABEL, event, settings);
        }
        await writeWatermark(hostId, event);
        continue;
      }
      await deliver(hostId, event);
      await writeWatermark(hostId, event);
    }
  });
}

/**
 * What the Mac offers that the subscription depends on: whether it reads a subscribe filter
 * (`notificationFilters`) and whether it sends its bots' questions (`bots`, PRO-479).
 */
async function offeredFeatures(
  connection: HostConnection,
): Promise<{
  notificationFilters?: unknown;
  pushEncryption?: unknown;
  bots?: unknown;
  swarmOrchestration?: unknown;
  automations?: unknown;
}> {
  try {
    const result = await connection.request<Record<string, unknown>>("sync.capabilities");
    return result.ok && result.value && typeof result.value === "object" ? result.value : {};
  } catch {
    return {};
  }
}

/** When the Mac's runtime changes (#730), or its Bots setting (PRO-479), what it offers may too: subscribe again with or without a filter. */
function watchCapabilities(connection: HostConnection): void {
  if (watchedConnections.has(connection)) return;
  watchedConnections.add(connection);
  connection.onEvent((event) => {
    if (event.method !== "sync.capabilitiesChanged") return;
    for (const [hostId, delivery] of deliveries) {
      if (delivery.connection !== connection || !delivery.unsubscribe) continue;
      delete delivery.filterKey;
      void reconcile(hostId);
    }
  });
}

/** Show the notification when the phone's choices let it through. A notification held back still counts as seen. */
async function deliver(hostId: string, event: HostNotification): Promise<void> {
  // Answered on this phone while its notice was on the way: there is nothing left to tell, here or in the Live Activity.
  const requestId = event.approval?.requestId ?? event.question?.requestId;
  const bot = event.botQuestion;
  const settled = () =>
    (requestId && event.sessionId && event.tabId && wasAnswered({ hostId, sessionId: event.sessionId, tabId: event.tabId, requestId }))
    || (bot && wasAnswered({ hostId, sessionId: "", tabId: bot.botId, requestId: JSON.stringify([bot.number, bot.question]) }));
  if (settled()) return;
  const settings = await loadNotificationSettings();
  if (!shouldShow(settings, hostId, event, new Date())) {
    if (event.kind === "finished" || event.kind === "failed") {
      void syncLiveActivityFromNotification(hostId, FALLBACK_HOST_LABEL, event, settings);
    }
    return;
  }
  const hostLabel = await machineName(hostId);
  if (settled()) return;
  void syncLiveActivityFromNotification(hostId, hostLabel, event, settings);
  const shown = present(settings, hostId, hostLabel, event);
  // A question's options, or Allow and Deny, when the lock screen shows everything.
  const categoryIdentifier = await prepareCategory(shown);
  const trigger = Platform.OS === "android" ? { channelId: await androidChannel(shown.sound) } : null;
  if (settled()) return;
  const id = await Notifications.scheduleNotificationAsync({
    content: {
      ...(categoryIdentifier ? { categoryIdentifier } : {}),
      title: shown.title,
      body: shown.body,
      ...(shown.subtitle ? { subtitle: shown.subtitle } : {}),
      threadIdentifier: shown.thread,
      sound: shown.sound ? "default" : false,
      data: { ...shown.data, silent: !shown.sound },
    },
    // Android sounds by channel, not by notification: the channel says whether this one makes a sound.
    trigger,
  });
  if (settled()) await Notifications.dismissNotificationAsync(id).catch(() => undefined);
}

async function machineName(hostId: string): Promise<string> {
  try {
    const host = (await readHosts()).find((item) => item.id === hostId);
    return host ? hostDisplayName(host) : FALLBACK_HOST_LABEL;
  } catch {
    return FALLBACK_HOST_LABEL;
  }
}

function notificationList(value: unknown): HostNotification[] {
  const events = (value as { events?: unknown } | null)?.events;
  return Array.isArray(events) ? events.map(parseNotification).filter((event): event is HostNotification => event !== null).sort((left, right) => left.seq - right.seq) : [];
}

export function parseNotification(value: unknown): HostNotification | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (!Number.isSafeInteger(record.seq) || typeof record.epoch !== "string" || typeof record.title !== "string" || typeof record.body !== "string") return null;
  const question = parseQuestion(record.question);
  const approval = record.approval && typeof record.approval === "object" && typeof (record.approval as { requestId?: unknown }).requestId === "string" ? { requestId: (record.approval as { requestId: string }).requestId } : null;
  const botQuestion = parseBotQuestion(record.botQuestion);
  const swarm = parseSwarmNotice(record.swarm);
  const run = parseRunApprovalNotice(record.run);
  const automation = parseAutomationFailedNotice(record.automation);
  return {
    seq: record.seq as number,
    epoch: record.epoch,
    title: record.title,
    body: record.body,
    ...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
    ...(typeof record.tabId === "string" ? { tabId: record.tabId } : {}),
    ...(typeof record.kind === "string" && record.kind ? { kind: record.kind } : {}),
    ...(typeof record.sessionTitle === "string" ? { sessionTitle: record.sessionTitle } : {}),
    ...(question ? { question } : {}),
    ...(approval ? { approval } : {}),
    ...(botQuestion ? { botQuestion } : {}),
    ...(swarm ? { swarm } : {}),
    ...(run ? { run } : {}),
    ...(automation ? { automation } : {}),
  };
}

function parseSwarmNotice(value: unknown): HostNotification["swarm"] | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const out: NonNullable<HostNotification["swarm"]> = {
    ...(typeof record.swarmId === "string" && record.swarmId ? { swarmId: record.swarmId } : {}),
    ...(typeof record.member === "string" && record.member ? { member: record.member } : {}),
    ...(Number.isSafeInteger(record.seq) ? { seq: record.seq as number } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

function parseRunApprovalNotice(value: unknown): HostNotification["run"] | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.runId !== "string" || !record.runId) return null;
  return {
    runId: record.runId,
    ...(typeof record.pieceId === "string" && record.pieceId ? { pieceId: record.pieceId } : {}),
  };
}

function parseAutomationFailedNotice(value: unknown): HostNotification["automation"] | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.automationId !== "string" || !record.automationId) return null;
  return {
    automationId: record.automationId,
    ...(typeof record.runId === "string" && record.runId ? { runId: record.runId } : {}),
    ...(record.scope === "local" || record.scope === "organization" ? { scope: record.scope } : {}),
  };
}

function parseBotQuestion(value: unknown): HostNotification["botQuestion"] | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.botId !== "string" || !record.botId || !Number.isSafeInteger(record.number) || typeof record.question !== "string") return null;
  const answers = Array.isArray(record.answers) ? record.answers.filter((answer): answer is string => typeof answer === "string") : [];
  const recommended = Number.isSafeInteger(record.recommended) && (record.recommended as number) >= 0 && (record.recommended as number) < answers.length ? record.recommended as number : undefined;
  return { botId: record.botId, number: record.number as number, question: record.question, answers, ...(recommended !== undefined ? { recommended } : {}) };
}

function parseQuestion(value: unknown): HostNotification["question"] | null {
  if (!value || typeof value !== "object") return null;
  const record = value as { requestId?: unknown; options?: unknown };
  if (typeof record.requestId !== "string") return null;
  const options = Array.isArray(record.options) ? record.options.filter((option): option is { label: string } => !!option && typeof option === "object" && typeof (option as { label?: unknown }).label === "string").map((option) => ({ label: option.label })) : [];
  return { requestId: record.requestId, options };
}

async function readWatermark(hostId: string): Promise<{ lastSeenSeq: number; epoch: string } | null> {
  try {
    const raw = await AsyncStorage.getItem(`terminalx:notifications:${hostId}`);
    const value = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    return value && Number.isSafeInteger(value.lastSeenSeq) && typeof value.epoch === "string" ? { lastSeenSeq: value.lastSeenSeq as number, epoch: value.epoch } : null;
  } catch {
    return null;
  }
}

const writeWatermark = (hostId: string, event: HostNotification) => AsyncStorage.setItem(`terminalx:notifications:${hostId}`, JSON.stringify({ lastSeenSeq: event.seq, epoch: event.epoch }));

async function serialized(hostId: string, action: () => Promise<void>): Promise<void> {
  const previous = notificationQueues.get(hostId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(action);
  notificationQueues.set(hostId, next);
  try {
    await next;
  } finally {
    if (notificationQueues.get(hostId) === next) notificationQueues.delete(hostId);
  }
}
