import {
  deliveryOn,
  followedSessions,
  isExtraKindEnabled,
  isNotificationKind,
  isPhase3NotificationKind,
  sessionOverride,
  type NotificationKind,
  type NotificationSettings,
  type Phase3NotificationKind,
  type QuietHours,
} from "./model";

/** A notification as the Mac sends it (#990 wire contract); `kind` and the rest are absent from older Macs. */
export interface HostNotification {
  seq: number;
  epoch: string;
  title: string;
  body: string;
  sessionId?: string;
  tabId?: string;
  /** A known kind, or another string from a newer Mac (shown, as an unknown kind). */
  kind?: string;
  sessionTitle?: string;
  question?: { requestId: string; options: { label: string }[] };
  approval?: { requestId: string };
  /** A bot's question on one of its items (`bot_question`, PRO-479): `sessionId`/`tabId` are then its home chat. */
  botQuestion?: BotQuestionNotice;
  /** Swarm board mention / stall needing user input (`swarm_needs_you`, PRO-639). */
  swarm?: SwarmNotice;
  /** Orchestrator run waiting at a plan approval gate (`run_approval_gate`, PRO-639). */
  run?: RunApprovalNotice;
  /** Local or organization automation run failure (`automation_failed`, PRO-640). */
  automation?: AutomationFailedNotice;
}

export interface SwarmNotice {
  swarmId?: string;
  member?: string;
  seq?: number;
}

export interface RunApprovalNotice {
  runId: string;
  pieceId?: string;
}

export interface AutomationFailedNotice {
  automationId: string;
  runId?: string;
  scope?: "local" | "organization";
}

/** What a `bot_question` notice carries to open its question or answer it (`bots.answer`). */
export interface BotQuestionNotice {
  botId: string;
  number: number;
  /** The question's id (`bots.answer`'s `question`). */
  question: string;
  answers: string[];
  recommended?: number;
}

/** A bot's question (PRO-479): sent and shown under the "questions" choice, and never held to a session's scope. */
export const BOT_QUESTION = "bot_question";
/** A swarm member/monitor explicitly asking for user input (PRO-639). */
export const SWARM_NEEDS_YOU = "swarm_needs_you";
/** An orchestrator run waiting at its plan approval gate (PRO-639). */
export const RUN_APPROVAL_GATE = "run_approval_gate";
/** A scheduled or event-driven automation run failed (PRO-640). */
export const AUTOMATION_FAILED = "automation_failed";

export interface SubscribeFilterCapabilities {
  bots?: boolean;
  swarmOrchestration?: boolean;
  automations?: boolean;
}

/** What `notifications.subscribe` and `notifications.missedSince` take as `filter` from a Mac with `notificationFilters`. */
export interface SubscribeFilter {
  /** The kinds switched on, and `bot_question` with questions. A Mac ignores a kind it does not know. */
  kinds: string[];
  sessions: { scope: "all" } | { scope: "only"; ids: string[] };
  overrides: Record<string, "needsMe" | "everything" | "mute">;
}

/** What to show for a notification the phone lets through. */
export interface NotificationPresentation {
  title: string;
  body: string;
  /**
   * The machine's name, only when the lock screen shows everything. iOS heads
   * each notification with the app's name already, so 22.07's
   * "TerminalX · Studio MacBook" reads as that heading and this line.
   */
  subtitle?: string;
  /** iOS groups by this: one stack per session (per Mac when none is named), as 22.07 draws them, not one for the app. */
  thread: string;
  sound: boolean;
  /** Read when the notification is tapped or answered: `_layout.tsx` opens `sessionId`/`tabId`. */
  data: {
    hostId: string;
    sessionId: string;
    tabId: string;
    kind: string;
    /** Details are hidden: no answer buttons (#990, lock screen "Nothing"). */
    detailsHidden: boolean;
    requestId?: string;
    options?: { label: string }[];
    /** A bot's question: which bot and item, and its answers for the notification's buttons. */
    botId?: string;
    number?: number;
    question?: string;
    answers?: string[];
    recommended?: number;
    /** Safe routing identifiers for Phase 3 swarm/run/automation notifications (no sensitive body text). */
    swarmId?: string;
    runId?: string;
    pieceId?: string;
    automationId?: string;
    automationScope?: "local" | "organization";
    /** Deep-link route path for Phase 3 notifications (`/swarm/...`, `/run/...`, `/automations/...`). */
    route?: string;
  };
}

/** Resolves the in-app deep-link route for Phase 3 notification payloads, or `null` for standard session notices. */
export function notificationRoute(data: Pick<NotificationPresentation["data"], "kind" | "sessionId" | "swarmId" | "runId" | "automationId">): string | null {
  if (data.kind === SWARM_NEEDS_YOU) {
    const target = data.sessionId || data.swarmId;
    return target ? `/swarm/${encodeURIComponent(target)}` : null;
  }
  if (data.kind === RUN_APPROVAL_GATE) {
    return data.runId ? `/run/${encodeURIComponent(data.runId)}` : null;
  }
  if (data.kind === AUTOMATION_FAILED) {
    return data.automationId ? `/automations/${encodeURIComponent(data.automationId)}` : "/automations";
  }
  return null;
}

/**
 * Each Mac's subscribe filter: what the phone asks it to send. Quiet hours and the lock screen stay on the phone.
 * `capabilities`: boolean (`botQuestions`, legacy) or capability flags from `sync.capabilities`
 * (`bots`, `swarmOrchestration`, `automations`) so older Macs only receive kinds they advertise.
 */
export function subscribeFilter(
  settings: NotificationSettings,
  hostId: string,
  capabilities: boolean | SubscribeFilterCapabilities = false,
): SubscribeFilter {
  const caps: SubscribeFilterCapabilities =
    typeof capabilities === "boolean" ? { bots: capabilities } : capabilities;
  const kinds: string[] = (Object.keys(settings.kinds) as NotificationKind[]).filter((kind) => settings.kinds[kind]);
  if (caps.bots && settings.kinds.question) kinds.push(BOT_QUESTION);
  if (caps.swarmOrchestration) {
    if (isExtraKindEnabled(settings, SWARM_NEEDS_YOU)) kinds.push(SWARM_NEEDS_YOU);
    if (isExtraKindEnabled(settings, RUN_APPROVAL_GATE)) kinds.push(RUN_APPROVAL_GATE);
  }
  if (caps.automations && isExtraKindEnabled(settings, AUTOMATION_FAILED)) {
    kinds.push(AUTOMATION_FAILED);
  }
  const overrides: SubscribeFilter["overrides"] = { ...(settings.perSession[hostId] ?? {}) };
  return {
    kinds,
    sessions: settings.sessions === "all" ? { scope: "all" } : { scope: "only", ids: followedSessions(settings, hostId) },
    overrides,
  };
}

export function inQuietHours(quiet: QuietHours, now: Date): boolean {
  if (!quiet.on || quiet.start === quiet.end) return false;
  const minute = now.getHours() * 60 + now.getMinutes();
  return quiet.start < quiet.end ? minute >= quiet.start && minute < quiet.end : minute >= quiet.start || minute < quiet.end;
}

const needsMe = (kind: string | undefined) =>
  kind === "question" ||
  kind === "approval" ||
  kind === BOT_QUESTION ||
  kind === SWARM_NEEDS_YOU ||
  kind === RUN_APPROVAL_GATE;

/**
 * Whether the phone shows a notification. Applied to every notification,
 * because a Mac too old for `notificationFilters` sends everything.
 *
 * A notification without a kind (an older Mac) skips the kind switches; the
 * master switch, the machine, mute, the session scope and quiet hours still
 * apply. An unknown kind (a newer Mac) is shown as if switched on.
 */
export function shouldShow(settings: NotificationSettings, hostId: string, event: HostNotification, now: Date): boolean {
  if (!deliveryOn(settings, hostId)) return false;
  const override = event.sessionId ? sessionOverride(settings, hostId, event.sessionId) : "default";
  if (override === "mute") return false;
  if (override === "needsMe" && event.kind !== undefined && !needsMe(event.kind)) return false;
  if (override === "default") {
    // A bot's question, swarm stall, run approval gate, or automation failure is not limited to sessions started on this phone.
    if (event.kind === BOT_QUESTION) {
      if (!settings.kinds.question) return false;
    } else if (isPhase3NotificationKind(event.kind)) {
      if (!isExtraKindEnabled(settings, event.kind)) return false;
    } else {
      if (settings.sessions === "mine" && event.sessionId && !followedSessions(settings, hostId).includes(event.sessionId)) return false;
      if (isNotificationKind(event.kind) && !settings.kinds[event.kind]) return false;
    }
  }
  if (inQuietHours(settings.quietHours, now) && !(settings.quietHours.stillNotifyNeedsMe && needsMe(event.kind))) return false;
  return true;
}

const GENERIC: Record<NotificationKind, { title: string; body: string }> = {
  question: { title: "An agent needs your answer", body: "Open TerminalX to see the question." },
  approval: { title: "An agent needs approval", body: "Open TerminalX to see the request." },
  finished: { title: "An agent finished", body: "Open TerminalX to see the result." },
  failed: { title: "An agent stopped on an error", body: "Open TerminalX to see what happened." },
  usage_limit: { title: "An agent reached a usage limit", body: "Open TerminalX to see when it can go on." },
  pr_checks_failed: { title: "A pull request's checks failed", body: "Open TerminalX to see the checks." },
  pr_merged: { title: "A pull request was merged", body: "Open TerminalX to see it." },
};
const GENERIC_OTHER = { title: "TerminalX", body: "Open TerminalX to see what happened." };

const GENERIC_BOT = { title: "A bot needs your answer", body: "Open TerminalX to see the question." };
const GENERIC_PHASE3: Record<Phase3NotificationKind, { title: string; body: string }> = {
  swarm_needs_you: { title: "A team needs your input", body: "Open TerminalX to see the team." },
  run_approval_gate: { title: "A run needs approval", body: "Open TerminalX to review the plan." },
  automation_failed: { title: "An automation failed", body: "Open TerminalX to see the run log." },
};

export function genericText(kind: string | undefined): { title: string; body: string } {
  if (kind === BOT_QUESTION) return GENERIC_BOT;
  if (isPhase3NotificationKind(kind)) return GENERIC_PHASE3[kind];
  return isNotificationKind(kind) ? GENERIC[kind] : GENERIC_OTHER;
}

/** The notification's text at the chosen lock-screen level. */
export function present(settings: NotificationSettings, hostId: string, machineName: string, event: HostNotification): NotificationPresentation {
  const show = settings.lockScreen.show;
  const generic = genericText(event.kind);
  const bot = event.botQuestion;
  const answerIds: Partial<NotificationPresentation["data"]> = event.question
    ? { requestId: event.question.requestId }
    : event.approval
      ? { requestId: event.approval.requestId }
      : bot
        ? { question: bot.question }
        : {};
  const answerDetails: Partial<NotificationPresentation["data"]> = event.question
    ? { options: event.question.options }
    : bot
      ? { answers: bot.answers, ...(bot.recommended !== undefined ? { recommended: bot.recommended } : {}) }
      : {};
  const routing: Partial<NotificationPresentation["data"]> = {
    ...(event.swarm?.swarmId ? { swarmId: event.swarm.swarmId } : {}),
    ...(event.run?.runId ? { runId: event.run.runId } : {}),
    ...(event.run?.pieceId ? { pieceId: event.run.pieceId } : {}),
    ...(event.automation?.automationId ? { automationId: event.automation.automationId } : {}),
    ...(event.automation?.scope ? { automationScope: event.automation.scope } : {}),
    ...(event.automation?.runId && !event.run?.runId ? { runId: event.automation.runId } : {}),
  };
  const baseData: NotificationPresentation["data"] = {
    hostId,
    sessionId: event.sessionId ?? "",
    tabId: event.tabId ?? "",
    kind: event.kind ?? "",
    detailsHidden: show !== "everything",
    // Which bot and item is no detail: a tap opens the question in the app, which shows it there.
    ...(bot ? { botId: bot.botId, number: bot.number } : {}),
    // Opaque request/question ids carry no content, and are needed to dismiss answered notices under stricter lock-screen modes.
    ...answerIds,
    ...routing,
    // Only attach sensitive question/option/bot answer payloads when "everything" is explicitly chosen (S-58).
    ...(show === "everything" ? answerDetails : {}),
  };
  const route = notificationRoute(baseData);
  const data: NotificationPresentation["data"] = route ? { ...baseData, route } : baseData;
  const sound = settings.lockScreen.sound;
  const thread = bot
    ? `${hostId}:bot:${bot.botId}`
    : event.kind === SWARM_NEEDS_YOU
      ? `${hostId}:swarm:${event.swarm?.swarmId ?? event.sessionId ?? "default"}`
      : event.kind === RUN_APPROVAL_GATE
        ? `${hostId}:run:${event.run?.runId ?? event.sessionId ?? "default"}`
        : event.kind === AUTOMATION_FAILED
          ? `${hostId}:automation:${event.automation?.automationId ?? event.sessionId ?? "default"}`
          : event.sessionId
            ? `${hostId}:${event.sessionId}`
            : hostId;
  if (show === "everything") return { title: event.title, body: event.body, subtitle: machineName, thread, sound, data };
  if (show === "sessionName") return { title: event.title, body: generic.body, thread, sound, data };
  return { title: generic.title, body: generic.body, thread, sound, data };
}
