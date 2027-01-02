/**
 * Runtime controller and Lock-Screen privacy redaction engine for iOS Live
 * Activities (Dynamic Island + Lock Screen) and Android 16 Promoted Ongoing
 * Live Updates (PRO-628, Superdesign 28.01-28.04).
 *
 * Gracefully degrades to a safe no-op when `TxLiveActivities` is not linked
 * (Expo Go, Vitest, web) or OS Live Activities are disabled.
 */
import { tabTurnFailed } from "@terminalx/portable/goesOn";
import { sessionStatus } from "@terminalx/portable/sessionStatus";
import {
  accentColorForStatus,
  endAgentLiveActivity,
  endAllAgentLiveActivities,
  getTxLiveActivitiesModule,
  isLiveActivitiesEnabled,
  shortChipForStatus,
  startAgentLiveActivity,
  syncActiveSessionOnScreen,
  updateAgentLiveActivity,
  type AgentLiveActivityPayload,
  type AgentTurnStatus,
  type LiveActivityDismissalPolicy,
  type TxLiveActivitiesNativeModule,
} from "../../modules/tx-live-activities";
import { rowFacts } from "../data/goes-on";
import { needWords, sessionNeed, sessionWorks } from "../data/desk";
import type { SessionSummary } from "../data/host-api";
import { chatRows } from "../data/session-list";
import { AUTOMATION_FAILED, BOT_QUESTION, RUN_APPROVAL_GATE, SWARM_NEEDS_YOU, type HostNotification } from "./filter";
import {
  followedSessions,
  machineOn,
  sessionOverride,
  type LockScreenShow,
  type NotificationSettings,
} from "./model";
import { groupLiveActivities, LIVE_ACTIVITY_HOST_KEY } from "./live-activity-group";
import { loadNotificationSettings } from "./store";

/** Composite key scoping live activity state and cached notification details to a specific computer. */
const activityKey = (hostId: string | undefined, sessionId: string) => `${hostId ?? ""}\0${sessionId}`;

/** Attaches the host identifier on a non-JSON-serialized symbol so the iOS grouper scopes entries without leaking it to ActivityKit. */
function withHostTag(payload: AgentLiveActivityPayload, hostId: string | undefined): AgentLiveActivityPayload {
  if (!hostId) return payload;
  return { ...payload, [LIVE_ACTIVITY_HOST_KEY]: hostId } as AgentLiveActivityPayload;
}

/** Canonical turn lifecycle states for Live Activities & Android 16 Live Updates. */
export type LiveActivityTurnState = "working" | "needs_approval" | "needs_answer" | "needs_look" | "done" | "error";

/** Active screen target used to suppress and auto-clear Live Activities for the viewed session. */
export interface ActiveLiveActivityTarget {
  hostId?: string | null;
  sessionId: string | null;
  tabId?: string | null;
  threadId?: string | null;
}

/** Input describing one session turn before Lock-Screen privacy redaction is applied. */
export interface LiveActivitySessionInput {
  sessionId: string;
  hostId?: string;
  hostName?: string | null;
  projectName?: string | null;
  sessionTitle?: string | null;
  state: LiveActivityTurnState;
  /** Specific status/command/question detail; strictly stripped outside LockScreenShow="everything". */
  detail?: string | null;
  /** Optional 0..1 progress value; only emitted for working/done when not strictly redacted. */
  progress?: number | null;
  updatedAtMs?: number;
}

export interface LiveActivitiesControllerOptions {
  /** Optional native module override for tests; defaults to dynamic `getTxLiveActivitiesModule()`. */
  nativeModule?: TxLiveActivitiesNativeModule | null;
  /** Where the native module comes from when none is given; defaults to `getTxLiveActivitiesModule`. */
  resolveNative?: () => TxLiveActivitiesNativeModule | null;
  /** Optional settings loader override for tests; defaults to `loadNotificationSettings`. */
  loadSettings?: () => Promise<NotificationSettings>;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export interface LiveActivitiesController {
  isEnabled(): boolean;
  getActiveActivityId(sessionId: string, hostId?: string): string | null;
  getActiveCount(): number;
  syncSession(input: LiveActivitySessionInput, settingsOverride?: NotificationSettings): Promise<void>;
  syncSessions(params: {
    hostId: string;
    hostName: string;
    sessions: readonly SessionSummary[];
    /** When the computer itself last said that this is how things are. A saved list is no news, however late it is shown. */
    heardAtMs?: number;
    settings?: NotificationSettings;
  }): Promise<void>;
  syncFromNotification(
    hostId: string,
    hostName: string,
    event: HostNotification,
    settingsOverride?: NotificationSettings,
  ): Promise<void>;
  /** A request of this session was answered: what the notice said of it is not shown for the next one. */
  forgetRequest(hostId: string | undefined, sessionId: string): Promise<void>;
  setActiveTarget(target: ActiveLiveActivityTarget | null): Promise<void>;
  syncSettings(settings: NotificationSettings): Promise<void>;
  clearHost(hostId: string): Promise<void>;
  clearAll(): Promise<void>;
  resetForTests(): void;
}

interface ActiveActivityRecord {
  activityId: string;
  sessionId: string;
  hostId?: string;
  input: LiveActivitySessionInput;
  payload: AgentLiveActivityPayload;
}

interface CachedNotificationDetail {
  state: LiveActivityTurnState;
  detail: string;
  sessionTitle?: string;
}

const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const MAX_TITLE_LENGTH = 80;
const MAX_DETAIL_LENGTH = 140;
const MAX_HOST_LENGTH = 64;
const REDACTED_HOST_LABEL = "TerminalX";

function cleanText(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").replace(UNPRINTABLE, "").trim();
  if (!cleaned) return null;
  const chars = [...cleaned];
  if (chars.length <= maxLength) return cleaned;
  return `${chars.slice(0, Math.max(1, maxLength - 1)).join("").trimEnd()}…`;
}

function normalizeProgress(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(1, value));
}

/** Maps a canonical live activity state to the native `AgentTurnStatus` contract. */
export function toAgentTurnStatus(state: LiveActivityTurnState): AgentTurnStatus {
  switch (state) {
    case "working":
      return "running";
    case "needs_approval":
      return "waiting_for_approval";
    case "needs_answer":
    // It stopped and waits, with nothing to choose from: the installed widget says "Needs you" for both.
    case "needs_look":
      return "waiting_for_input";
    case "done":
      return "completed";
    case "error":
      return "failed";
  }
}

const NEED_STATES = { allow: "needs_approval", plan: "needs_approval", answer: "needs_answer", stopped: "needs_look" } as const;

/**
 * Maps a `SessionSummary` snapshot into the canonical live activity model, or `null` when idle. What needs the person
 * is the desk's rule (`sessionNeed`), so the island and "Needs you" count the same sessions.
 */
export function mapSessionSummaryToLiveState(summary: SessionSummary): LiveActivityTurnState | null {
  if (summary.archived) return null;
  const need = sessionNeed(summary);
  if (need) return NEED_STATES[need];
  if (sessionWorks(summary)) return "working";
  if (summary.rowStatus) {
    const resolved = sessionStatus(rowFacts(summary));
    switch (resolved.id) {
      case "working":
      case "going_on":
      case "setting_up":
      case "stopping":
      case "background":
        return "working";
      case "setup_failed":
      case "turn_failed":
        return "error";
      default:
        break;
    }
  }
  const tabs = summary.tabs ?? [];
  if (tabs.some((tab) => tabTurnFailed(tab))) return "error";
  if (tabs.some((tab) => tab.status === "completed")) return "done";
  return null;
}

/** Maps an incoming `HostNotification` event to a live activity turn state, or `null` if unrelated. */
export function mapNotificationEventToLiveState(event: HostNotification): LiveActivityTurnState | null {
  if (event.kind === "approval" || event.kind === RUN_APPROVAL_GATE || event.approval) return "needs_approval";
  if (
    event.kind === "question" ||
    event.kind === BOT_QUESTION ||
    event.kind === SWARM_NEEDS_YOU ||
    event.question ||
    event.botQuestion
  ) {
    return "needs_answer";
  }
  if (event.kind === "failed" || event.kind === AUTOMATION_FAILED) return "error";
  if (event.kind === "finished") return "done";
  return null;
}

function defaultDetailForEverything(state: LiveActivityTurnState): string {
  switch (state) {
    case "working":
      return "Agent is working…";
    case "needs_approval":
      return "Approval required to continue.";
    case "needs_answer":
      return "Agent is waiting for your answer.";
    case "needs_look":
      return "It stopped and waits for you.";
    case "done":
      return "Turn complete.";
    case "error":
      return "Turn failed.";
  }
}

function genericDetailForSessionName(state: LiveActivityTurnState): string {
  switch (state) {
    case "working":
      return "Agent is working.";
    case "needs_approval":
      return "Open TerminalX to inspect and respond.";
    case "needs_answer":
      return "Open TerminalX to view the question.";
    case "needs_look":
      return "Open TerminalX to see why it stopped.";
    case "done":
      return "Open TerminalX to see the result.";
    case "error":
      return "Open TerminalX to inspect the error.";
  }
}

/**
 * Builds the native `AgentLiveActivityPayload` with strict Lock-Screen privacy
 * redaction matching `Settings -> Notifications -> Lock screen -> Show` (28.04).
 *
 * - `"everything"`: full session title, host/project label, specific detail, inline actions allowed.
 * - `"sessionName"`: session title + generic status only (zero prompt, tool, file, host, or project detail).
 * - `"nothing"`: fully redacted generic label (zero session title, host, project, detail, or actions).
 */
export function buildLiveActivityPayload(
  input: LiveActivitySessionInput,
  lockScreenShow: LockScreenShow,
  nowMs: number = Date.now(),
): AgentLiveActivityPayload {
  const status = toAgentTurnStatus(input.state);
  const updatedAtMs = input.updatedAtMs ?? nowMs;
  const shortChip = input.state === "needs_look" && lockScreenShow !== "nothing" ? "Needs you" : shortChipForStatus(status, lockScreenShow);
  const accentColorHex = accentColorForStatus(status, lockScreenShow);

  if (lockScreenShow === "nothing") {
    const title =
      input.state === "working"
        ? "TerminalX agent active"
        : input.state === "done"
          ? "Agent activity updated"
          : "An agent needs attention";
    return {
      sessionId: input.sessionId,
      hostName: REDACTED_HOST_LABEL,
      status,
      title,
      detail: "Unlock your phone to view session activity.",
      shortChip,
      progress: null,
      updatedAtMs,
      privacyMode: "nothing",
      redacted: true,
      allowInlineActions: false,
      accentColorHex,
    };
  }

  const sessionTitle = cleanText(input.sessionTitle, MAX_TITLE_LENGTH);

  if (lockScreenShow === "sessionName") {
    let title: string;
    switch (input.state) {
      case "working":
        title = sessionTitle ?? "Agent session";
        break;
      case "needs_approval":
        title = sessionTitle ? `${sessionTitle} needs approval` : "An agent needs approval";
        break;
      case "needs_answer":
        title = sessionTitle ? `${sessionTitle} needs your answer` : "An agent needs your answer";
        break;
      case "needs_look":
        title = sessionTitle ? `${sessionTitle} needs you` : "An agent needs you";
        break;
      case "done":
        title = sessionTitle ? `${sessionTitle} finished` : "An agent finished";
        break;
      case "error":
        title = sessionTitle ? `${sessionTitle} failed` : "An agent failed";
        break;
    }
    return {
      sessionId: input.sessionId,
      hostName: REDACTED_HOST_LABEL,
      status,
      title,
      detail: genericDetailForSessionName(input.state),
      shortChip,
      ...(sessionTitle ? { sessionTitle } : {}),
      progress: null,
      updatedAtMs,
      privacyMode: "sessionName",
      redacted: true,
      allowInlineActions: false,
      accentColorHex,
    };
  }

  // lockScreenShow === "everything"
  const cleanHost = cleanText(input.hostName, MAX_HOST_LENGTH);
  const cleanProject = cleanText(input.projectName, MAX_HOST_LENGTH);
  const combinedHostLabel =
    cleanHost && cleanProject && cleanHost.toLowerCase() !== cleanProject.toLowerCase()
      ? cleanText(`${cleanHost} · ${cleanProject}`, MAX_HOST_LENGTH) ?? cleanHost
      : cleanHost ?? cleanProject ?? REDACTED_HOST_LABEL;
  const specificDetail = cleanText(input.detail, MAX_DETAIL_LENGTH) ?? defaultDetailForEverything(input.state);

  let title: string;
  switch (input.state) {
    case "working":
      title = sessionTitle ?? "Agent working";
      break;
    case "needs_approval":
      title = sessionTitle ? `${sessionTitle} · Needs approval` : "Needs approval";
      break;
    case "needs_answer":
      title = sessionTitle ? `${sessionTitle} · Needs your answer` : "Needs your answer";
      break;
    case "needs_look":
      title = sessionTitle ? `${sessionTitle} · Needs you` : "Needs you";
      break;
    case "done":
      title = sessionTitle ? `${sessionTitle} · Turn finished` : "Turn finished";
      break;
    case "error":
      title = sessionTitle ? `${sessionTitle} · Turn failed` : "Turn failed";
      break;
  }

  const progress =
    input.state === "working"
      ? normalizeProgress(input.progress)
      : input.state === "done"
        ? 1
        : null;

  return {
    sessionId: input.sessionId,
    hostName: combinedHostLabel,
    ...(cleanProject ? { projectName: cleanProject } : {}),
    ...(sessionTitle ? { sessionTitle } : {}),
    status,
    title,
    detail: specificDetail,
    shortChip,
    progress,
    updatedAtMs,
    privacyMode: "everything",
    redacted: false,
    allowInlineActions: input.state === "needs_approval" || input.state === "needs_answer",
    accentColorHex,
  };
}

function isViewingSession(
  target: ActiveLiveActivityTarget | null,
  hostId: string | undefined,
  sessionId: string,
): boolean {
  if (!target?.sessionId || target.sessionId !== sessionId) return false;
  if (target.hostId && hostId && target.hostId !== hostId) return false;
  return true;
}

function payloadDisplayEquals(left: AgentLiveActivityPayload, right: AgentLiveActivityPayload): boolean {
  return (
    left.hostName === right.hostName &&
    left.status === right.status &&
    left.title === right.title &&
    left.detail === right.detail &&
    left.shortChip === right.shortChip &&
    left.progress === right.progress &&
    left.privacyMode === right.privacyMode &&
    left.redacted === right.redacted &&
    left.allowInlineActions === right.allowInlineActions &&
    left.accentColorHex === right.accentColorHex &&
    left.projectName === right.projectName
  );
}

function extractSummaryDetail(summary: SessionSummary, state: LiveActivityTurnState): string | null {
  // The desk's own words for why it stopped.
  if (state === "needs_look") {
    const row = chatRows([summary])[0];
    return row ? needWords(summary, row.status.words) : null;
  }
  if (summary.rowStatus) {
    const resolved = sessionStatus(rowFacts(summary));
    if (resolved.detail && resolved.detail !== resolved.label) {
      return resolved.detail;
    }
  }
  if ((state === "done" || state === "error") && summary.lastReply) return summary.lastReply;
  if (summary.lastPrompt) return summary.lastPrompt;
  if (summary.lastReply) return summary.lastReply;
  return null;
}

function isSessionAllowed(
  settings: NotificationSettings,
  hostId: string | undefined,
  sessionId: string,
): boolean {
  if (!settings.allow) return false;
  if (!hostId) return true;
  if (!machineOn(settings, hostId)) return false;
  const override = sessionOverride(settings, hostId, sessionId);
  if (override === "mute") return false;
  if (override === "default" && settings.sessions === "mine") {
    return followedSessions(settings, hostId).includes(sessionId);
  }
  return true;
}

export function createLiveActivitiesController(
  options: LiveActivitiesControllerOptions = {},
): LiveActivitiesController {
  const resolveNative = (): TxLiveActivitiesNativeModule | null =>
    options.nativeModule !== undefined ? options.nativeModule : (options.resolveNative ?? getTxLiveActivitiesModule)();
  const readSettings = options.loadSettings ?? loadNotificationSettings;
  const now = options.now ?? Date.now;

  const active = new Map<string, ActiveActivityRecord>();
  const notificationDetails = new Map<string, CachedNotificationDetail>();
  let activeTarget: ActiveLiveActivityTarget | null = null;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = (action: () => Promise<void>): Promise<void> => {
    const next = queue.catch(() => undefined).then(action);
    queue = next.catch(() => undefined);
    return next;
  };

  const resolveSettings = async (override?: NotificationSettings): Promise<NotificationSettings> => {
    if (override) return override;
    return readSettings();
  };

  const endRecord = async (
    record: ActiveActivityRecord,
    policy: LiveActivityDismissalPolicy,
    mod: TxLiveActivitiesNativeModule | null,
  ): Promise<void> => {
    active.delete(activityKey(record.hostId, record.sessionId));
    if (!mod) return;
    try {
      await endAgentLiveActivity(record.activityId, policy, mod);
    } catch {
      // Never propagate native dismissal errors into app state.
    }
  };

  const endAllInternal = async (): Promise<void> => {
    active.clear();
    notificationDetails.clear();
    const mod = resolveNative();
    if (!mod) return;
    try {
      await endAllAgentLiveActivities(mod);
    } catch {
      // Never propagate native cleanup errors.
    }
  };

  const clearHostInternal = async (hostId: string): Promise<void> => {
    const mod = resolveNative();
    const prefix = `${hostId}\0`;
    for (const key of [...notificationDetails.keys()]) {
      if (key.startsWith(prefix)) notificationDetails.delete(key);
    }
    const matching = [...active.values()].filter((record) => record.hostId === hostId);
    for (const record of matching) {
      await endRecord(record, "immediate", mod);
    }
  };

  const syncSessionInternal = async (
    input: LiveActivitySessionInput,
    settings: NotificationSettings,
  ): Promise<void> => {
    const mod = resolveNative();
    if (!isLiveActivitiesEnabled(mod)) {
      if (!settings.allow) {
        active.clear();
        notificationDetails.clear();
      }
      return;
    }

    if (!settings.allow) {
      await endAllInternal();
      return;
    }

    const key = activityKey(input.hostId, input.sessionId);
    const existing = active.get(key);

    if (!isSessionAllowed(settings, input.hostId, input.sessionId)) {
      notificationDetails.delete(key);
      if (existing) await endRecord(existing, "immediate", mod);
      return;
    }

    if (isViewingSession(activeTarget, input.hostId, input.sessionId)) {
      notificationDetails.delete(key);
      if (existing) await endRecord(existing, "immediate", mod);
      return;
    }

    const payload = buildLiveActivityPayload(input, settings.lockScreen.show, now());
    const taggedPayload = withHostTag(payload, input.hostId);

    if (input.state === "done" || input.state === "error") {
      notificationDetails.delete(key);
      if (!existing) return;
      const hostChanged = existing.payload.hostName !== payload.hostName;
      if (!hostChanged) {
        try {
          await updateAgentLiveActivity(existing.activityId, taggedPayload, mod);
        } catch {
          // Proceed directly to ending the activity.
        }
      }
      await endRecord(existing, hostChanged ? "immediate" : "default", mod);
      return;
    }

    // Active turn states: working, needs_approval, needs_answer
    if (!existing) {
      try {
        const activityId = await startAgentLiveActivity(taggedPayload, mod);
        if (activityId) {
          active.set(key, {
            activityId,
            sessionId: input.sessionId,
            hostId: input.hostId,
            input,
            payload,
          });
        }
      } catch {
        // Safe no-op on native ActivityKit/NotificationManager rejection.
      }
      return;
    }

    // Immutable iOS ActivityAttributes hold `hostName`. If privacy tightened (or host changed),
    // end the old activity immediately and start a fresh one so no stale host label lingers.
    if (existing.payload.hostName !== payload.hostName) {
      await endRecord(existing, "immediate", mod);
      try {
        const activityId = await startAgentLiveActivity(taggedPayload, mod);
        if (activityId) {
          active.set(key, {
            activityId,
            sessionId: input.sessionId,
            hostId: input.hostId,
            input,
            payload,
          });
        }
      } catch {
        // Safe no-op.
      }
      return;
    }

    if (payloadDisplayEquals(existing.payload, payload)) {
      existing.input = input;
      if (input.updatedAtMs !== undefined) await mod?.confirmActivity?.(existing.activityId, input.updatedAtMs).catch(() => undefined);
      return;
    }

    try {
      const updated = await updateAgentLiveActivity(existing.activityId, taggedPayload, mod);
      if (updated) {
        existing.input = input;
        existing.payload = payload;
        return;
      }
      // Activity was dismissed by the OS: remove stale entry and start a fresh one.
      active.delete(key);
      const activityId = await startAgentLiveActivity(taggedPayload, mod);
      if (activityId) {
        active.set(key, {
          activityId,
          sessionId: input.sessionId,
          hostId: input.hostId,
          input,
          payload,
        });
      }
    } catch {
      // Safe no-op.
    }
  };

  return {
    isEnabled(): boolean {
      return isLiveActivitiesEnabled(resolveNative());
    },

    getActiveActivityId(sessionId: string, hostId?: string): string | null {
      if (hostId !== undefined) return active.get(activityKey(hostId, sessionId))?.activityId ?? null;
      const unscoped = active.get(activityKey(undefined, sessionId));
      if (unscoped) return unscoped.activityId;
      for (const record of active.values()) {
        if (record.sessionId === sessionId) return record.activityId;
      }
      return null;
    },

    getActiveCount(): number {
      return active.size;
    },

    syncSession(input: LiveActivitySessionInput, settingsOverride?: NotificationSettings): Promise<void> {
      return enqueue(async () => {
        const settings = await resolveSettings(settingsOverride);
        await syncSessionInternal(input, settings);
      });
    },

    syncSessions(params): Promise<void> {
      return enqueue(async () => {
        const settings = await resolveSettings(params.settings);
        const mod = resolveNative();
        if (!isLiveActivitiesEnabled(mod)) {
          if (!settings.allow) {
            active.clear();
            notificationDetails.clear();
          }
          return;
        }
        if (!settings.allow) {
          await endAllInternal();
          return;
        }
        if (!machineOn(settings, params.hostId)) {
          await clearHostInternal(params.hostId);
          return;
        }

        const seenIds = new Set<string>();
        for (const summary of params.sessions) {
          seenIds.add(summary.id);
          const key = activityKey(params.hostId, summary.id);
          const state = mapSessionSummaryToLiveState(summary);
          if (state === null) {
            notificationDetails.delete(key);
            const existing = active.get(key);
            if (existing) {
              await endRecord(existing, "immediate", mod);
            }
            continue;
          }

          const cached = notificationDetails.get(key);
          const detail =
            cached && cached.state === state
              ? cached.detail
              : extractSummaryDetail(summary, state);
          if (cached && cached.state !== state) {
            notificationDetails.delete(key);
          }

          const sessionTitle =
            summary.branch || summary.title || cached?.sessionTitle || null;
          await syncSessionInternal(
            {
              sessionId: summary.id,
              hostId: params.hostId,
              hostName: params.hostName,
              projectName: summary.kind === "quick" ? null : summary.project,
              sessionTitle,
              state,
              detail,
              ...(params.heardAtMs !== undefined ? { updatedAtMs: params.heardAtMs } : {}),
            },
            settings,
          );
        }

        // End activities for sessions on this host that disappeared from the list.
        for (const record of [...active.values()]) {
          if (record.hostId === params.hostId && !seenIds.has(record.sessionId)) {
            notificationDetails.delete(activityKey(record.hostId, record.sessionId));
            await endRecord(record, "immediate", mod);
          }
        }
      });
    },

    syncFromNotification(
      hostId: string,
      hostName: string,
      event: HostNotification,
      settingsOverride?: NotificationSettings,
    ): Promise<void> {
      return enqueue(async () => {
        const state = mapNotificationEventToLiveState(event);
        if (!state || !event.sessionId) return;
        const settings = await resolveSettings(settingsOverride);
        const sessionTitle = event.sessionTitle || event.title || null;
        const key = activityKey(hostId, event.sessionId);
        if (state === "done" || state === "error") {
          notificationDetails.delete(key);
        } else {
          notificationDetails.set(key, {
            state,
            detail: event.body,
            ...(sessionTitle ? { sessionTitle } : {}),
          });
        }
        await syncSessionInternal(
          {
            sessionId: event.sessionId,
            hostId,
            hostName,
            sessionTitle,
            state,
            detail: event.body,
          },
          settings,
        );
      });
    },

    forgetRequest(hostId: string | undefined, sessionId: string): Promise<void> {
      return enqueue(async () => { notificationDetails.delete(activityKey(hostId, sessionId)); });
    },

    setActiveTarget(target: ActiveLiveActivityTarget | null): Promise<void> {
      activeTarget = target;
      const mod = resolveNative();
      try {
        syncActiveSessionOnScreen(target?.sessionId ?? null, mod);
      } catch {
        // Safe no-op.
      }
      return enqueue(async () => {
        if (!target?.sessionId) return;
        const native = resolveNative();
        for (const record of [...active.values()]) {
          if (isViewingSession(target, record.hostId, record.sessionId)) {
            notificationDetails.delete(activityKey(record.hostId, record.sessionId));
            await endRecord(record, "immediate", native);
          }
        }
      });
    },

    syncSettings(settings: NotificationSettings): Promise<void> {
      return enqueue(async () => {
        const mod = resolveNative();
        if (!isLiveActivitiesEnabled(mod)) {
          if (!settings.allow) {
            active.clear();
            notificationDetails.clear();
          }
          return;
        }
        if (!settings.allow) {
          await endAllInternal();
          return;
        }
        for (const record of [...active.values()]) {
          await syncSessionInternal(record.input, settings);
        }
      });
    },

    clearHost(hostId: string): Promise<void> {
      return enqueue(async () => {
        await clearHostInternal(hostId);
      });
    },

    clearAll(): Promise<void> {
      const mod = resolveNative();
      try {
        syncActiveSessionOnScreen(null, mod);
      } catch {
        // Safe no-op.
      }
      return enqueue(async () => {
        await endAllInternal();
      });
    },

    resetForTests(): void {
      active.clear();
      notificationDetails.clear();
      activeTarget = null;
      queue = Promise.resolve();
    },
  };
}

/** Shared app-wide Live Activities runtime controller. */
let askComputer: (() => void) | undefined;
/** How to ask the connected computer for its sessions again, before what the activity shows runs out. */
export function setLiveActivityRefresher(ask: (() => void) | undefined): void {
  askComputer = ask;
}

let grouped: TxLiveActivitiesNativeModule | null | undefined;
/**
 * iOS shows one activity for all sessions, where the installed app can draw it: its JavaScript may be newer than it is.
 * Android keeps a notification for each session, as its shade groups them itself.
 */
function sharedNative(): TxLiveActivitiesNativeModule | null {
  if (grouped === undefined) {
    const native = getTxLiveActivitiesModule();
    grouped = native?.showsAllSessions?.() ? groupLiveActivities(native, () => askComputer?.()) : native;
  }
  return grouped;
}

export const liveActivitiesController = createLiveActivitiesController({ resolveNative: sharedNative });

export const syncLiveActivitiesFromSessions: LiveActivitiesController["syncSessions"] = (params) =>
  liveActivitiesController.syncSessions(params);

export const syncLiveActivityFromNotification: LiveActivitiesController["syncFromNotification"] = (
  hostId,
  hostName,
  event,
  settingsOverride,
) => liveActivitiesController.syncFromNotification(hostId, hostName, event, settingsOverride);

export const forgetLiveActivityRequest: LiveActivitiesController["forgetRequest"] = (hostId, sessionId) =>
  liveActivitiesController.forgetRequest(hostId, sessionId);

export const syncLiveActivityActiveTarget: LiveActivitiesController["setActiveTarget"] = (target) =>
  liveActivitiesController.setActiveTarget(target);

export const syncLiveActivitiesForSettings: LiveActivitiesController["syncSettings"] = (settings) =>
  liveActivitiesController.syncSettings(settings);

export const clearHostLiveActivities: LiveActivitiesController["clearHost"] = (hostId) =>
  liveActivitiesController.clearHost(hostId);

export const clearAllLiveActivities: LiveActivitiesController["clearAll"] = () =>
  liveActivitiesController.clearAll();
