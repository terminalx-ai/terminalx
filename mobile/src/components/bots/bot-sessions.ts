import { useEffect, useRef, useState } from "react";
import type { Bot, BotChat, BotTeamLine, NeedsYouEntry } from "@mobile/data/bots";
import { tabAsks } from "@mobile/data/goes-on";
import type { HostApi, SessionSummary } from "@mobile/data/host-api";
import { sessionStatus } from "@terminalx/portable/sessionStatus";

export type BotSessionOrigin =
  | "home"
  | "slack"
  | "telegram"
  | "github"
  | "linear"
  | "duty"
  | "chat";

export type BotSessionState = "needsYou" | "running" | "unread" | "failed" | "idle";

export interface BotSessionRowItem {
  key: string;
  botId: string;
  sessionId: string | null;
  tabId: string | null;
  title: string;
  origin: BotSessionOrigin;
  originLabel: string;
  status: BotSessionState;
  modified: string;
  home: boolean;
  duty: boolean;
  unread: boolean;
  /** True when synthesized from overview/team state before `bots.home` chats are loaded. */
  synthetic?: boolean;
  questionPreview?: string;
}

export interface BotSessionStatusGroups {
  needsAttention: BotSessionRowItem[];
  running: BotSessionRowItem[];
  unread: BotSessionRowItem[];
  idle: BotSessionRowItem[];
}

/** Derives the app origin badge for a bot session from its metadata or title. */
export function deriveSessionOrigin(
  chat: Pick<BotChat, "home" | "duty" | "title">,
): BotSessionOrigin {
  if (chat.home) return "home";
  const title = chat.title ?? "";
  if (/\bslack\b|^#[a-z0-9_-]+/i.test(title)) return "slack";
  if (/\btelegram\b|\bt\.me\b/i.test(title)) return "telegram";
  if (/\bgithub\b|\bpr\s*#\d+/i.test(title)) return "github";
  if (/\blinear\b|\b[A-Z]{2,5}-\d+\b/.test(title)) return "linear";
  if (chat.duty) return "duty";
  return "chat";
}

/** Human-readable compact origin label shown on indented session rows. */
export function sessionOriginLabel(origin: BotSessionOrigin): string {
  switch (origin) {
    case "home":
      return "Home";
    case "slack":
      return "Slack";
    case "telegram":
      return "Telegram";
    case "github":
      return "GitHub";
    case "linear":
      return "Linear";
    case "duty":
      return "Duty";
    case "chat":
      return "Chat";
  }
}

const STATUS_RANK: Record<BotSessionState, number> = {
  needsYou: 0,
  failed: 1,
  running: 2,
  unread: 3,
  idle: 4,
};

function summaryState(summary: SessionSummary | undefined): {
  running: boolean;
  unread: boolean;
  failed: boolean;
} {
  if (!summary) return { running: false, unread: false, failed: false };
  const running = summary.tabs.some((tab) => tabAsks(tab) === "working");
  const unread = summary.tabs.some((tab) => Boolean(tab.markedUnread));
  // The shared rule, as on every other row: a turn that ended in an error, until it is read or the next one starts.
  const failed = !!summary.rowStatus && sessionStatus(summary.rowStatus).id === "turn_failed";
  return { running, unread, failed };
}

/** What an agent asks in one of the bot's sessions: a question, or whether it may do something. */
type SessionAsk = Exclude<NeedsYouEntry, { kind: "item" }>;
const askPreview = (entry: SessionAsk): string | undefined => (entry.kind === "permission" ? entry.what : entry.questions[0]?.question);

/**
 * Combines a bot's `BotChat[]` (from `bots.home`), cross-bot `NeedsYouEntry[]`,
 * `BotTeamLine`, and live `SessionSummary[]` into normalized, sorted session rows.
 */
export function buildBotSessions({
  bot,
  chats,
  needsYouEntries,
  needsYouCount,
  teamLine,
  appSessions,
}: {
  bot: Bot;
  chats: readonly BotChat[];
  needsYouEntries: readonly NeedsYouEntry[];
  needsYouCount: number;
  teamLine: BotTeamLine | undefined;
  appSessions: readonly SessionSummary[];
}): BotSessionRowItem[] {
  const sessionsById = new Map(appSessions.map((s) => [s.id, s]));
  const botEntries = needsYouEntries.filter((e) => e.botId === bot.id);
  const askingBySession = new Map<string, SessionAsk>();
  let hasItemQuestion = false;
  let firstItemQuestionText: string | undefined;
  let firstItemQuestionAt = "";

  for (const entry of botEntries) {
    if (entry.kind !== "item") {
      askingBySession.set(entry.sessionId, entry);
    } else {
      hasItemQuestion = true;
      if (!firstItemQuestionText) {
        firstItemQuestionText = entry.item.question?.text ?? entry.item.title;
        firstItemQuestionAt = entry.at;
      }
    }
  }

  const rows: BotSessionRowItem[] = [];
  const seenSessionIds = new Set<string>();

  for (const chat of chats) {
    seenSessionIds.add(chat.sessionId);
    const live = summaryState(sessionsById.get(chat.sessionId));
    const agentQ = askingBySession.get(chat.sessionId);
    const needsHere = Boolean(agentQ) || (chat.home && (hasItemQuestion || needsYouCount > 0));
    const origin = deriveSessionOrigin(chat);
    const status: BotSessionState = needsHere
      ? "needsYou"
      : live.failed
        ? "failed"
        : chat.running || live.running
          ? "running"
          : live.unread
            ? "unread"
            : "idle";

    rows.push({
      key: `${bot.id}:${chat.sessionId}`,
      botId: bot.id,
      sessionId: chat.sessionId,
      tabId: chat.tabId,
      title: chat.home ? "Home chat" : chat.title,
      origin,
      originLabel: sessionOriginLabel(origin),
      status,
      modified: chat.modified || agentQ?.at || "",
      home: chat.home,
      duty: chat.duty,
      unread: live.unread,
      questionPreview: (agentQ && askPreview(agentQ)) ?? (chat.home ? firstItemQuestionText : undefined),
    });
  }

  // Surface any session that asks something and wasn't yet returned in `chats`.
  for (const entry of botEntries) {
    if (entry.kind === "item" || seenSessionIds.has(entry.sessionId)) continue;
    seenSessionIds.add(entry.sessionId);
    const origin = deriveSessionOrigin({ home: false, duty: false, title: entry.sessionTitle });
    rows.push({
      key: `${bot.id}:${entry.sessionId}`,
      botId: bot.id,
      sessionId: entry.sessionId,
      tabId: entry.tabId,
      title: entry.sessionTitle || "Session",
      origin,
      originLabel: sessionOriginLabel(origin),
      status: "needsYou",
      modified: entry.at,
      home: false,
      duty: false,
      unread: false,
      questionPreview: askPreview(entry),
    });
  }

  // Fallback synthetic Home session so expandable Bot rows & `By status` work cleanly
  // before `bots.home` resolves or when `bots.home` is absent on older hosts/mocks.
  if (rows.length === 0) {
    const status: BotSessionState =
      !bot.paused && (hasItemQuestion || needsYouCount > 0)
        ? "needsYou"
        : !bot.paused && Boolean(teamLine?.working)
          ? "running"
          : "idle";
    rows.push({
      key: `${bot.id}:home`,
      botId: bot.id,
      sessionId: null,
      tabId: null,
      title: !bot.paused && teamLine?.working ? teamLine.working : "Home chat",
      origin: "home",
      originLabel: "Home",
      status,
      modified:
        firstItemQuestionAt ||
        teamLine?.workingSince ||
        bot.paused?.at ||
        bot.modified ||
        "",
      home: true,
      duty: false,
      unread: false,
      synthetic: true,
      questionPreview: firstItemQuestionText,
    });
  }

  rows.sort((a, b) => {
    const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rank !== 0) return rank;
    if (a.home !== b.home) return a.home ? -1 : 1;
    return b.modified.localeCompare(a.modified);
  });

  return rows;
}

export interface BotListedRows {
  /** What has a row under the bot: its chats, and whatever of its asks for the person. */
  rows: BotSessionRowItem[];
  /** Its duties' runs that ended and ask for nothing: one line that opens. */
  quietRuns: BotSessionRowItem[];
  /** How many sessions it started in projects: they are in the session list, under their project. */
  started: number;
}

/**
 * What the Bots tab lists of a bot's sessions, as the desktop's sidebar does. The computer answers with all that work
 * for the bot; those it started in a project are in the session list like any other, so here they are only counted. An
 * older computer does not say what kind a session is, and then all stay listed.
 */
export function listedBotRows(sessions: readonly BotSessionRowItem[], appSessions: readonly SessionSummary[]): BotListedRows {
  const inProject = new Set(appSessions.filter((session) => session.kind === "project").map((session) => session.id));
  const rows: BotSessionRowItem[] = [];
  const quietRuns: BotSessionRowItem[] = [];
  let started = 0;
  for (const session of sessions) {
    if (session.sessionId && inProject.has(session.sessionId) && session.status !== "needsYou") started += 1;
    else if (session.duty && (session.status === "idle" || session.status === "unread")) quietRuns.push(session);
    else rows.push(session);
  }
  return { rows, quietRuns, started };
}

/** Groups sessions across all bots into desktop's 4 live status buckets for `By status` mode. */
export function groupBotSessionsByStatus(
  sessions: readonly BotSessionRowItem[],
): BotSessionStatusGroups {
  const needsAttention: BotSessionRowItem[] = [];
  const running: BotSessionRowItem[] = [];
  const unread: BotSessionRowItem[] = [];
  const idle: BotSessionRowItem[] = [];

  for (const session of sessions) {
    if (session.status === "needsYou" || session.status === "failed") {
      needsAttention.push(session);
    } else if (session.status === "running") {
      running.push(session);
    } else if (session.status === "unread") {
      unread.push(session);
    } else {
      idle.push(session);
    }
  }

  return { needsAttention, running, unread, idle };
}

/**
 * Lazily reads each bot's active `chats` via `api.botHome(botId)` so the Bots tab
 * can show concurrent indented sessions (Home, Slack, Telegram, GitHub, Linear, Duty).
 * Gracefully no-ops when `api.botHome` is unavailable or returns an error.
 */
export function useBotsSessionsByBot(
  api: HostApi | null | undefined,
  bots: readonly Bot[],
  enabled: boolean,
  epoch: number,
): Record<string, BotChat[]> {
  const [chatsByBot, setChatsByBot] = useState<Record<string, BotChat[]>>({});
  const botIdsKey = bots.map((b) => b.id).join(",");
  const genRef = useRef(0);

  useEffect(() => {
    const gen = ++genRef.current;
    if (!enabled || !api || typeof api.botHome !== "function" || !botIdsKey) {
      return;
    }
    const ids = botIdsKey.split(",").filter(Boolean);
    void Promise.all(
      ids.map(async (id) => {
        try {
          const home = await api.botHome(id);
          return [id, home.chats] as const;
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (gen !== genRef.current) return;
      const next: Record<string, BotChat[]> = {};
      let any = false;
      for (const entry of results) {
        if (entry) {
          next[entry[0]] = entry[1];
          any = true;
        }
      }
      if (any) {
        setChatsByBot((prev) => ({ ...prev, ...next }));
      }
    });
  }, [api, botIdsKey, enabled, epoch]);

  return chatsByBot;
}
