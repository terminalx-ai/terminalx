/**
 * One Live Activity for every session, on iOS.
 *
 * The controller (`live-activities.ts`) thinks in sessions: it starts, updates and ends one activity for each, by the
 * privacy level and the mutes. This stands between it and the native module and shows them all as a single island and
 * a single Lock Screen card, led by what needs the person most. Nothing it is not given can appear in it, so what the
 * privacy level took out stays out.
 */
import type { AgentLiveActivityPayload, AgentTurnStatus, LiveActivityDismissalPolicy, TxLiveActivitiesNativeModule } from "../../modules/tx-live-activities";

/** Non-serialized symbol carrying the computer's hostId from `live-activities.ts` so entries from different computers never collide. */
export const LIVE_ACTIVITY_HOST_KEY = Symbol.for("terminalx.liveActivityHostId");

export interface GroupRow {
  sessionId: string;
  title: string;
  status: AgentTurnStatus;
  sinceMs: number;
}

/** What the widget is sent: the leading session's own payload, and how it stands among the others. */
export interface GroupPayload extends AgentLiveActivityPayload {
  waiting: number;
  working: number;
  /** When the leading session began to work or to wait. The system counts on from it without another update. */
  sinceMs: number;
  /** After this, with no newer update, the widget says that it has not heard. */
  staleAtMs: number;
  rows: GroupRow[];
}

interface Entry { payload: AgentLiveActivityPayload; sinceMs: number; key?: string }

function entryKey(given: Record<string, unknown>): string {
  const sessionId = String(given.sessionId ?? "");
  const tagged = (given as Record<PropertyKey, unknown>)[LIVE_ACTIVITY_HOST_KEY];
  const hostId = typeof tagged === "string" && tagged.length > 0
    ? tagged
    : typeof given.hostId === "string" && given.hostId.length > 0
      ? given.hostId
      : null;
  return hostId ? `${hostId}\0${sessionId}` : sessionId;
}

/** Strips internal host-scoping fields before handing payloads to native ActivityKit. */
function cleanPayload(given: Record<string, unknown>): AgentLiveActivityPayload {
  const { hostId: _ignored, ...rest } = given;
  delete (rest as Record<PropertyKey, unknown>)[LIVE_ACTIVITY_HOST_KEY];
  return rest as unknown as AgentLiveActivityPayload;
}

/** The widget has room for three under the line beside the camera. */
const MOST_ROWS = 3;
/** Without an update for this long, what is shown may be wrong, and says so. */
export const STALE_AFTER_MS = 15 * 60_000;
/** While the app runs the computer is asked again before that time is up. Only its answer makes the activity newer. */
const RENEW_AFTER_MS = 10 * 60_000;
/** Timers stand still in the background, so on return this one notices soon that a renewal is due. */
const LOOK_EVERY_MS = 60_000;

const RANK: Record<AgentTurnStatus, number> = { waiting_for_approval: 0, waiting_for_input: 0, failed: 1, starting: 2, running: 2, completed: 3, stale: 4 };
const waits = (status: AgentTurnStatus) => RANK[status] === 0;
const works = (status: AgentTurnStatus) => RANK[status] === 2;

/** The one payload for these sessions, or null with none. */
export function groupPayload(entries: readonly Entry[], now: number): GroupPayload | null {
  // The oldest first among equals: it has waited the longest.
  const order = [...entries].sort((a, b) =>
    RANK[a.payload.status] - RANK[b.payload.status]
    || a.sinceMs - b.sinceMs
    || a.payload.sessionId.localeCompare(b.payload.sessionId)
    || (a.key ?? "").localeCompare(b.key ?? ""));
  const lead = order[0];
  if (!lead) return null;
  // Without names a list says no more than its numbers do.
  const named = order.every(({ payload }) => payload.privacyMode !== "nothing");
  // As old as the oldest thing on it: a computer that answers does not speak for one that does not.
  const heardAt = Math.min(...order.map(({ payload }) => payload.updatedAtMs ?? now));
  return {
    ...cleanPayload(lead.payload as unknown as Record<string, unknown>),
    // Fixed for the life of the activity, and seen on the Lock Screen: it never names a computer.
    hostName: "TerminalX",
    waiting: order.filter(({ payload }) => waits(payload.status)).length,
    working: order.filter(({ payload }) => works(payload.status)).length,
    sinceMs: lead.sinceMs,
    updatedAtMs: heardAt,
    staleAtMs: heardAt + STALE_AFTER_MS,
    rows: named && order.length > 1
      ? order.slice(0, MOST_ROWS).map(({ payload, sinceMs }) => ({ sessionId: payload.sessionId, title: payload.sessionTitle ?? payload.title, status: payload.status, sinceMs }))
      : [],
  };
}

/**
 * `native`, as if each session had an activity of its own. `ask` asks the computer for its sessions; when that brings
 * an answer the controller passes it on, and when it brings none the activity is left to say that it is not updated.
 */
export function groupLiveActivities(native: TxLiveActivitiesNativeModule, ask: () => void = () => undefined, now: () => number = Date.now): TxLiveActivitiesNativeModule {
  const entries = new Map<string, Entry>();
  let shown: string | null = null;
  let sentAt = 0;
  let cleared = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const payload = () => groupPayload([...entries.values()], now()) as unknown as Record<string, unknown> | null;
  const forget = () => {
    shown = null;
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const watch = () => {
    timer ??= setInterval(() => {
      if (now() - sentAt >= RENEW_AFTER_MS) ask();
    }, LOOK_EVERY_MS);
  };
  const put = (key: string, next: AgentLiveActivityPayload) => {
    const before = entries.get(key);
    const same = before !== undefined && RANK[before.payload.status] === RANK[next.status];
    entries.set(key, { key, payload: next, sinceMs: same ? before.sinceMs : now() });
  };
  /** False when the person has dismissed the activity: the controller then starts it again, as for any other. */
  const update = async (): Promise<boolean> => {
    const next = payload();
    if (!shown || !next) return false;
    sentAt = now();
    if (await native.updateActivity(shown, next)) return true;
    forget();
    return false;
  };

  return {
    // Named one by one: a native module's functions are not its own properties, so a spread would lose them.
    areActivitiesEnabled: () => native.areActivitiesEnabled(),
    canPostPromotedNotifications: () => native.canPostPromotedNotifications?.() ?? false,
    setActiveSessionOnScreen: (sessionId) => native.setActiveSessionOnScreen?.(sessionId),
    async startActivity(given) {
      const key = entryKey(given);
      const next = cleanPayload(given);
      if (!cleared) {
        // What an earlier run of the app left on the Lock Screen: nobody updates it any more.
        cleared = true;
        await native.endAllActivities().catch(() => 0);
      }
      put(key, next);
      if (shown && await update()) return key;
      const first = payload();
      sentAt = now();
      shown = first && await native.startActivity(first);
      if (!shown) {
        entries.delete(key);
        return null;
      }
      watch();
      return key;
    },
    async updateActivity(activityId, given) {
      if (!entries.has(activityId)) return false;
      put(activityId, cleanPayload(given));
      return update();
    },
    async confirmActivity(activityId, heardAtMs) {
      const entry = entries.get(activityId);
      if (!entry) return;
      entry.payload = { ...entry.payload, updatedAtMs: Math.max(entry.payload.updatedAtMs ?? 0, heardAtMs) };
      // The answer is worth an update only when the shown one is about to run out.
      if (now() - sentAt >= RENEW_AFTER_MS) await update();
    },
    async endActivity(activityId: string, policy: LiveActivityDismissalPolicy) {
      if (!entries.delete(activityId)) return false;
      if (entries.size) return update();
      const last = shown;
      forget();
      return last ? native.endActivity(last, policy) : false;
    },
    async endAllActivities() {
      entries.clear();
      forget();
      return native.endAllActivities();
    },
  };
}
