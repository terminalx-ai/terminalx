/**
 * Cross-device notification dismissal ledger and OS notification tray clearing.
 *
 * MIT License — Ported and adapted for TerminalX Mobile from Orca
 * (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see
 * THIRD-PARTY-NOTICES.md) cross-device push dismissal ledger patterns, with
 * AsyncStorage persistence and Expo Notifications tray reconciliation.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import {
  hostIdsOverlap,
  readNativeNotificationData,
  readNotificationHostIds,
  readNotificationString,
  readNotificationTabId,
} from "./native-data";

const DISMISSAL_STORAGE_KEY = "terminalx:notifications:dismissals:v1";
/** Retain dismissal fences for 24 hours so delayed push retries stay suppressed. */
export const DISMISSAL_TTL_MS = 24 * 60 * 60 * 1000;

export interface NotificationDismissalIdentity {
  hostId: string;
  notificationId: string;
  epoch: string;
  seq: number;
}

export interface CrossDeviceAcknowledgement {
  hostId?: string | null;
  relayHostId?: string | null;
  sessionId?: string | null;
  tabId?: string | null;
  threadId?: string | null;
  notificationId?: string | null;
  epoch?: string | null;
  seq?: number | null;
  /** Optional identities for batch catch-up dismissal recording. */
  identities?: readonly NotificationDismissalIdentity[];
}

interface StoredDismissalEntry {
  identity: NotificationDismissalIdentity;
  expiresAtMs: number;
}

let memoryLedger: StoredDismissalEntry[] | null = null;

function dismissalKey(identity: NotificationDismissalIdentity): string {
  return `${identity.hostId}\u0000${identity.notificationId}\u0000${identity.epoch}`;
}

function isValidIdentity(value: unknown): value is NotificationDismissalIdentity {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.hostId === "string" &&
    record.hostId.length > 0 &&
    record.hostId.length <= 512 &&
    typeof record.notificationId === "string" &&
    record.notificationId.length > 0 &&
    record.notificationId.length <= 2048 &&
    typeof record.epoch === "string" &&
    record.epoch.length > 0 &&
    record.epoch.length <= 128 &&
    typeof record.seq === "number" &&
    Number.isSafeInteger(record.seq) &&
    record.seq >= 0
  );
}

async function readLedger(nowMs: number): Promise<StoredDismissalEntry[]> {
  if (memoryLedger !== null) {
    memoryLedger = memoryLedger.filter((entry) => entry.expiresAtMs > nowMs);
    return memoryLedger;
  }
  try {
    const raw = await AsyncStorage.getItem(DISMISSAL_STORAGE_KEY);
    if (!raw) {
      memoryLedger = [];
      return memoryLedger;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      memoryLedger = [];
      return memoryLedger;
    }
    memoryLedger = parsed.filter(
      (entry): entry is StoredDismissalEntry =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as StoredDismissalEntry).expiresAtMs === "number" &&
        (entry as StoredDismissalEntry).expiresAtMs > nowMs &&
        isValidIdentity((entry as StoredDismissalEntry).identity),
    );
    return memoryLedger;
  } catch {
    memoryLedger = [];
    return memoryLedger;
  }
}

async function writeLedger(entries: StoredDismissalEntry[]): Promise<void> {
  memoryLedger = entries;
  try {
    await AsyncStorage.setItem(DISMISSAL_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Keep the in-memory fence even if storage is temporarily unavailable.
  }
}

/** Clears the cached in-memory ledger (useful in tests or sign-out). */
export function resetDismissalLedgerCache(): void {
  memoryLedger = null;
}

/**
 * Records one or more cross-device notification dismissals with a 24h TTL.
 * Preserves the highest monotonic `seq` fence per `(hostId, notificationId, epoch)`.
 */
export async function rememberDismissals(
  identities: readonly NotificationDismissalIdentity[],
  nowMs = Date.now(),
): Promise<void> {
  const valid = identities.filter(isValidIdentity);
  if (valid.length === 0) return;

  const existing = await readLedger(nowMs);
  const newestByKey = new Map<string, NotificationDismissalIdentity>();
  const insertionOrder: string[] = [];

  for (const identity of valid) {
    const key = dismissalKey(identity);
    const current = newestByKey.get(key);
    if (!current) {
      insertionOrder.push(key);
      newestByKey.set(key, identity);
    } else if (current.seq <= identity.seq) {
      newestByKey.set(key, identity);
    }
  }

  const kept: StoredDismissalEntry[] = [];
  for (const entry of existing) {
    const key = dismissalKey(entry.identity);
    const incoming = newestByKey.get(key);
    if (!incoming) {
      kept.push(entry);
      continue;
    }
    if (entry.identity.seq > incoming.seq) {
      newestByKey.set(key, entry.identity);
    }
  }

  const next: StoredDismissalEntry[] = [
    ...kept,
    ...insertionOrder.map((key) => ({
      identity: newestByKey.get(key)!,
      expiresAtMs: nowMs + DISMISSAL_TTL_MS,
    })),
  ];

  await writeLedger(next);
}

/**
 * Returns true if the given notification identity is covered by an active
 * cross-device dismissal fence (`dismissed.seq >= identity.seq`).
 */
export async function wasDismissed(
  identity: NotificationDismissalIdentity,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!isValidIdentity(identity)) return false;
  const key = dismissalKey(identity);
  const entries = await readLedger(nowMs);
  return entries.some(
    (entry) => dismissalKey(entry.identity) === key && entry.identity.seq >= identity.seq,
  );
}

/**
 * Returns true when a delivered OS notification matches the acknowledged
 * session/thread target.
 */
export function notificationMatchesAcknowledgement(
  notification: Notifications.Notification,
  ack: Pick<CrossDeviceAcknowledgement, "hostId" | "relayHostId" | "sessionId" | "tabId" | "threadId" | "notificationId">,
): boolean {
  const data = readNativeNotificationData(notification.request);
  const content = notification.request.content as { threadIdentifier?: unknown };
  const threadIdentifier = typeof content.threadIdentifier === "string" ? content.threadIdentifier : null;

  if (ack.notificationId && notification.request.identifier === ack.notificationId) {
    return true;
  }

  if (ack.threadId && threadIdentifier && threadIdentifier === ack.threadId) {
    return true;
  }

  const notifSessionId = readNotificationString(data, "sessionId");
  const notifHostIds = readNotificationHostIds(data);
  const notifTabId = readNotificationTabId(data);

  if (!ack.sessionId) return false;

  // Match either explicit payload sessionId or standard `<hostId>:<sessionId>` threadIdentifier.
  const sessionMatches =
    notifSessionId === ack.sessionId ||
    (threadIdentifier !== null &&
      (threadIdentifier === ack.sessionId || threadIdentifier.endsWith(`:${ack.sessionId}`)));
  if (!sessionMatches) return false;

  if (!hostIdsOverlap([ack.hostId, ack.relayHostId], notifHostIds)) return false;
  if (ack.tabId && notifTabId && notifTabId !== ack.tabId) return false;

  return true;
}

/**
 * Dismisses delivered OS notifications from the notification tray that belong
 * to an acknowledged session/thread. Returns the identifiers that were cleared.
 */
export async function dismissDeliveredNotificationsForSession(
  ack: Pick<CrossDeviceAcknowledgement, "hostId" | "relayHostId" | "sessionId" | "tabId" | "threadId" | "notificationId">,
): Promise<string[]> {
  if (
    typeof Notifications.getPresentedNotificationsAsync !== "function" ||
    typeof Notifications.dismissNotificationAsync !== "function"
  ) {
    return [];
  }

  let presented: Notifications.Notification[];
  try {
    presented = await Notifications.getPresentedNotificationsAsync();
  } catch {
    return [];
  }

  const matching = presented.filter((notification) =>
    notificationMatchesAcknowledgement(notification, ack),
  );
  const dismissed: string[] = [];

  for (const notification of matching) {
    const identifier = notification.request.identifier;
    try {
      await Notifications.dismissNotificationAsync(identifier);
      dismissed.push(identifier);
    } catch {
      // Best-effort OS tray cleanup.
    }
  }

  return dismissed;
}

/** Takes the notice of a request that was answered on this phone off the screen, with its buttons. Others of its session stay. */
export async function dismissAnsweredNotice({ hostId, sessionId, tabId, requestId }: import("../data/answered").AnsweredRequest): Promise<void> {
  if (typeof Notifications.getPresentedNotificationsAsync !== "function" || typeof Notifications.dismissNotificationAsync !== "function") return;
  const presented = await Notifications.getPresentedNotificationsAsync().catch(() => []);
  for (const { request } of presented) {
    const data = readNativeNotificationData(request);
    if (!hostId || !hostIdsOverlap([hostId], readNotificationHostIds(data))) continue;
    if (sessionId === "") {
      // Bot question answers are keyed by `{ sessionId: "", tabId: botId, requestId: JSON.stringify([number, question]) }`.
      const botId = readNotificationString(data, "botId");
      const question = readNotificationString(data, "question");
      const number = data?.number;
      if (botId !== tabId || question === null || !Number.isSafeInteger(number) || JSON.stringify([number, question]) !== requestId) continue;
    } else {
      if (readNotificationTabId(data) !== tabId) continue;
      if (readNotificationString(data, "sessionId") !== sessionId || readNotificationString(data, "requestId") !== requestId) continue;
    }
    await Notifications.dismissNotificationAsync(request.identifier).catch(() => undefined);
  }
}

/**
 * Handles a cross-device acknowledgement (triggered when a session/thread is
 * read or answered on desktop or another mobile device):
 * 1. Persists any `(hostId, notificationId/sessionId, epoch, seq)` dismissal fences.
 * 2. Clears matching delivered notifications from the OS notification tray.
 */
export async function handleCrossDeviceAcknowledgement(
  ack: CrossDeviceAcknowledgement,
  nowMs = Date.now(),
): Promise<{ dismissedIds: string[]; recordedCount: number }> {
  const identities: NotificationDismissalIdentity[] = [];
  if (ack.identities?.length) {
    identities.push(...ack.identities);
  }
  if (
    ack.hostId &&
    ack.epoch &&
    typeof ack.seq === "number" &&
    Number.isSafeInteger(ack.seq) &&
    ack.seq >= 0
  ) {
    const notificationId = ack.notificationId || ack.sessionId;
    if (notificationId) {
      identities.push({
        hostId: ack.hostId,
        notificationId,
        epoch: ack.epoch,
        seq: ack.seq,
      });
    }
  }

  if (identities.length > 0) {
    await rememberDismissals(identities, nowMs);
  }

  const dismissedIds = await dismissDeliveredNotificationsForSession(ack);
  return { dismissedIds, recordedCount: identities.length };
}
