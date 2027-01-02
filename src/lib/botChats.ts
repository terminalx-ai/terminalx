import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import { useEffect, useMemo, useRef, useState } from "react";
import { botsApi } from "@/lib/api";
import type { Automation } from "@/types/automations";
import type { Bot } from "@/types/bots";
import type { SessionEntry } from "@/types/session";

/**
 * A bot's chats (PRO-468). Each is an ordinary quick chat that runs in the
 * bot's home folder and names its bot (`session.bot`). They are listed under
 * their bot, not in the project lists. The sessions its chats started
 * (`botStarted`) are listed where any session is, in their project, with a
 * mark that names the bot.
 */

/** Where a chat that a mention started came from (PRO-480): "GitHub · acme/app#12", or nothing for any other chat. */
export function chatSource(chat: Pick<SessionEntry, "botChannel">): string | null {
  const source = chat.botChannel;
  if (!source || typeof source.label !== "string") return null;
  const names: Record<string, string> = { github: "GitHub", linear: "Linear", slack: "Slack", telegram: "Telegram" };
  const service = names[source.kind] ?? source.kind;
  return `${service} · ${source.label}`;
}

/** The bot `session` is a chat of, by id. */
export function botOf(session: Pick<SessionEntry, "bot">): string | null {
  return session.bot && typeof session.bot.id === "string" ? session.bot.id : null;
}

/** The name of the bot `session` is a chat of. Every bot has a "Home chat": beside other sessions the title alone does not say whose it is. */
export function botNameOf(session: Pick<SessionEntry, "bot">, bots: readonly Pick<Bot, "id" | "name">[]): string | null {
  const id = botOf(session);
  return (id && bots.find((bot) => bot.id === id)?.name) || null;
}

/** The bot `session` works for, by id: the bot it is a chat of, or whose chat started it, however far back. */
export function actingBotOf(session: Pick<SessionEntry, "bot" | "botStarted">): string | null {
  return botOf(session) ?? (session.botStarted && typeof session.botStarted.id === "string" ? session.botStarted.id : null);
}

/**
 * Whether the sidebar lists `session` under its bot: a chat of a listed bot, one of its duties' runs among them. A
 * session a bot started is not: it is in its project like any other. Only while Bots is on and the bot is listed, so
 * a chat whose bot is gone, or cannot be read, stays where it can still be found.
 */
export function listedUnderBot(session: Pick<SessionEntry, "bot">, bots: readonly Pick<Bot, "id">[]): boolean {
  const id = botOf(session);
  return !!id && bots.some((bot) => bot.id === id);
}

/** The sessions of the listed bots, read from the store in one pass. */
export interface BotSessionSplit {
  /** What is listed under each bot: its live chats, and the workers of the runs those chats lead. */
  own: ReadonlyMap<string, SessionEntry[]>;
  /** Every live session that works for each bot, wherever it is listed. */
  acting: ReadonlyMap<string, SessionEntry[]>;
  /** The ids listed under a bot, which the other lists leave out. */
  under: ReadonlySet<string>;
}

const splits = new WeakMap<readonly SessionEntry[], { bots: string; split: BotSessionSplit }>();

/**
 * Split `sessions` between the listed bots and the other lists. A run's worker goes where its lead is, so one led
 * from a bot's chat stays under that chat. An archived chat is under no bot: it is in the Archived list, as any
 * archived session is. The answer is kept for as long as the store's list is, since every list of the sidebar asks.
 */
export function splitBotSessions(sessions: readonly SessionEntry[], bots: readonly Pick<Bot, "id">[]): BotSessionSplit {
  const key = bots.map((bot) => bot.id).join("\0");
  const known = splits.get(sessions);
  if (known?.bots === key) return known.split;
  const listed = new Set(bots.map((bot) => bot.id));
  const own = new Map<string, SessionEntry[]>();
  const acting = new Map<string, SessionEntry[]>();
  const under = new Set<string>();
  if (listed.size) {
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const holder = (session: SessionEntry): string | null => {
      const seen = new Set<string>();
      let at: SessionEntry | undefined = session;
      // Up through the workers to the chat that leads them; a loop in the records leads nowhere.
      while (at && !seen.has(at.id)) {
        const bot = botOf(at);
        if (bot) return listed.has(bot) ? bot : null;
        if (!at.runWorker || !at.parent?.sessionId) return null;
        seen.add(at.id);
        at = byId.get(at.parent.sessionId);
      }
      return null;
    };
    const add = (to: Map<string, SessionEntry[]>, bot: string, session: SessionEntry) => {
      const list = to.get(bot);
      if (list) list.push(session);
      else to.set(bot, [session]);
    };
    for (const session of sessions) {
      if (session.archived) continue;
      const works = actingBotOf(session);
      if (works && listed.has(works)) add(acting, works, session);
      const bot = holder(session);
      if (!bot) continue;
      add(own, bot, session);
      under.add(session.id);
    }
  }
  const split = { own, acting, under };
  splits.set(sessions, { bots: key, split });
  return split;
}

/**
 * The bot view the main window shows, if it shows one: a selected chat of a listed bot opens in its bot's view,
 * wherever it was selected from, and `openBot` opens a bot's view on its home chat. Nothing while Bots is off.
 */
export function botViewFor(
  botsOn: boolean,
  bots: readonly Pick<Bot, "id">[],
  selected: SessionEntry | null,
  view: { view: string; selectedBotId: string | null },
): { botId: string; chatId: string | null } | null {
  if (!botsOn) return null;
  if (selected) {
    const id = botOf(selected);
    // A chat opens in its bot's view; a session the bot started opens as itself, from wherever it was selected.
    return id && listedUnderBot(selected, bots) ? { botId: id, chatId: selected.id } : null;
  }
  return view.view === "bot" && view.selectedBotId ? { botId: view.selectedBotId, chatId: null } : null;
}

/**
 * Where the window goes when the bot chat it showed is closed (PRO-521). Archiving or deleting the selected session
 * lands on Welcome, as for any session; a chat closed from its bot's Chat tab leaves the reader on that bot instead,
 * which opens on its home chat. `shown` is the chat the window showed, while it was not archived. The bot's id, or
 * null to stay where the store went: the chat is still open (the reader left it), another session or view was chosen
 * since, or the bot is not listed any more.
 */
export function botAfterChatClosed(
  shown: { botId: string; chatId: string } | null,
  bots: readonly Pick<Bot, "id">[],
  store: { view: string; selectedSessionId: string | null; sessions: readonly Pick<SessionEntry, "id" | "archived">[] },
): string | null {
  if (!shown || store.selectedSessionId || store.view !== "welcome") return null;
  if (store.sessions.some((session) => session.id === shown.chatId && !session.archived)) return null;
  return bots.some((bot) => bot.id === shown.botId) ? shown.botId : null;
}

export interface BotChats {
  /** The home chat first (the newest made, if there are two), then the others, last written in first. */
  chats: SessionEntry[];
  /** Sessions that work for this bot without being its chats (started by a chat, or by what one started), newest first. */
  startedBy: SessionEntry[];
  /** The runs of its duties (PRO-471), newest first: its sessions too, listed apart from the chats. */
  dutyRuns: SessionEntry[];
}

/** Whether `session` is a run of one of its bot's duties. */
export function isDutyRun(session: Pick<SessionEntry, "botDuty">): boolean {
  return !!session.botDuty && typeof session.botDuty.id === "string";
}

const newest = (a: SessionEntry, b: SessionEntry) => (b.modified || b.created).localeCompare(a.modified || a.created);
/** The home chat the app answers with is the newest made (`bots::chat::home_chat`), so the list goes by that too. */
const newestMade = (a: SessionEntry, b: SessionEntry) => b.created.localeCompare(a.created);

export function botChats(sessions: readonly SessionEntry[], botId: string): BotChats {
  const own = sessions.filter((session) => botOf(session) === botId && !session.archived);
  const ids = new Set(own.map((session) => session.id));
  const home = own.filter((session) => session.bot?.home).sort(newestMade);
  const others = own.filter((session) => !session.bot?.home && !isDutyRun(session)).sort(newest);
  const dutyRuns = own.filter((session) => !session.bot?.home && isDutyRun(session)).sort(newest);
  // Marked by the app as working for the bot (`botStarted`), or, from before the mark, started by one of its chats.
  const startedBy = sessions
    .filter((session) => !session.archived && !ids.has(session.id) && (actingBotOf(session) === botId || (!!session.parent && ids.has(session.parent.sessionId))))
    .sort(newest);
  return { chats: [...home, ...others], startedBy, dutyRuns };
}

/** What a bot is doing now, read from its sessions (PRO-515). */
export interface BotDoing {
  /** `working`: a session of its is in a turn, or goes on with one by itself. `waiting`: none is, and one waits on the person. */
  state: "working" | "waiting";
  /** The session it is on, by its title: a duty's run first, then a chat. Absent when only its runs' workers are at work. */
  what: string | null;
  /** Its runs' workers in that state. */
  workers: number;
}

type DoingSession = Pick<SessionEntry, "bot" | "botStarted" | "botDuty" | "runWorker" | "archived" | "title" | "tabs">;

/**
 * What bot `botId` is doing, from the sessions as the app already keeps them: its chats (the home chat, a hand-off's,
 * a run's lead), its duties' runs and the sessions those started, a run's workers among them. A tab `in_progress` is
 * a turn; one `waiting` is a turn stopped on the person. Nothing here is kept: it is read again whenever the sessions
 * change, so the line follows a turn as it starts and ends. `null` when nothing of the bot's is in a turn.
 */
export function botDoing(sessions: readonly DoingSession[], botId: string): BotDoing | null {
  const own = sessions.filter((session) => !session.archived && actingBotOf(session) === botId);
  for (const state of ["working", "waiting"] as const) {
    const busy = own.filter((session) => session.tabs.some((tab) => (state === "working" ? tab.status === "in_progress" || goesOnByItself(tab) : tabNeedsPerson(tab))));
    if (!busy.length) continue;
    const workers = busy.filter((session) => session.runWorker === true);
    const others = busy.filter((session) => session.runWorker !== true);
    const on = others.find(isDutyRun) ?? others[0] ?? null;
    return { state, what: on ? on.title.trim() || null : null, workers: workers.length };
  }
  return null;
}

/** A bot's doing in a line: "Working · Home chat · 2 workers", "Working · 1 worker", "Waiting for you · Review #12". */
export function doingLine(doing: BotDoing): string {
  const workers = doing.workers === 0 ? null : doing.workers === 1 ? "1 agent" : `${doing.workers} agents`;
  return [doing.state === "working" ? "Working" : "Waiting for you", doing.what, workers].filter(Boolean).join(" · ");
}

/** The bot's home chat, made again by the app when it is missing. */
export function openHomeChat(botId: string): Promise<SessionEntry> {
  return botsApi.homeChat(botId);
}

/** A new chat with the bot, working in `org` ("personal" or an organisation it works in; PRO-483), or its first place. */
export function startBotChat(botId: string, org?: string): Promise<SessionEntry> {
  return botsApi.newChat(botId, org);
}

/** A place a bot works in, as its chats name it. */
export interface BotPlace {
  /** "personal" or an organisation's id, as `worksIn` has it. */
  key: string;
  name: string;
}

/**
 * The places `bot` works in, in its `worksIn` order, named by the organisations the owner is in (PRO-483). An
 * organisation the account does not list (left, or not read yet) is named by its id.
 */
export function botPlaces(bot: Pick<Bot, "worksIn">, orgs: readonly { id: string; name: string }[]): BotPlace[] {
  return bot.worksIn.map((key) => ({ key, name: key === "personal" ? "Personal" : (orgs.find((org) => org.id === key)?.name ?? key) }));
}

/**
 * The place a chat of `bot` works in, by its key: the one it recorded, or the bot's first place for a chat that
 * records none (made by an earlier build, or a duty's run). Null for a place the bot no longer works in.
 */
export function chatPlace(chat: Pick<SessionEntry, "bot" | "botStarted">, bot: Pick<Bot, "worksIn">): string | null {
  const recorded = chat.bot ? chat.bot.org : chat.botStarted?.org;
  const key = typeof recorded === "string" ? recorded : (bot.worksIn[0] ?? "personal");
  return bot.worksIn.includes(key) || (key === "personal" && bot.worksIn.length === 0) ? key : null;
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** What the bot's sessions spent today, at Stats' prices (`bots::spent_today`); a dash until it is read. */
export function spentTodayLabel(spent: number | null): string {
  return `${spent === null ? "—" : usd.format(spent)} today`;
}

export function botSpentToday(botId: string): Promise<{ usd: number; day: string }> {
  return botsApi.spentToday(botId);
}

/**
 * A key that moves whenever any of `sessions` records new usage, for reading the day's spend again then. The
 * usage on an entry is its whole conversation's, so it only tells when to read, never what today cost.
 */
export function usageKey(sessions: readonly SessionEntry[]): string {
  let total = 0;
  for (const session of sessions) {
    for (const tab of session.tabs) {
      for (const model of tab.usage?.models ?? []) total += model.costUsd ?? 0;
    }
  }
  return total.toFixed(6);
}

/** Source app/category of a bot session, for sidebar micro-icons and filtering. */
export type BotSessionSource = "home" | "slack" | "telegram" | "github" | "linear" | "duty" | "handoff" | "chat";

const HANDOFF_TITLE = /^(?:hand-?off from |from your item hand-?off:)/i;

/**
 * Derives the source app of a bot session cleanly from `session.bot`, `session.botDuty`,
 * channel/handoff metadata, or title/place so the sidebar can render app micro-icons.
 */
export function botSessionSource(session: SessionEntry): BotSessionSource {
  const extra = session as SessionEntry & { botPlaceHome?: boolean; botHandoff?: unknown };
  if (session.bot?.home || extra.botPlaceHome === true) return "home";
  const channel = session.botChannel?.kind?.toLowerCase();
  if (channel === "slack" || channel === "telegram" || channel === "github" || channel === "linear") {
    return channel;
  }
  if (isDutyRun(session)) return "duty";
  if (extra.botHandoff || HANDOFF_TITLE.test(session.title?.trim() ?? "")) return "handoff";
  return "chat";
}

/**
 * Latest ISO timestamp across a bot's active chats (`modified || created`) and duties (`lastRunAt`),
 * never falling back to config-only `bot.modified`.
 */
export function botLastActive(
  sessions: readonly SessionEntry[],
  duties: readonly Automation[],
  botId: string,
): string | null {
  let latestIso: string | null = null;
  let latestMs = -Infinity;
  const consider = (iso: string | null | undefined) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    if (ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  };
  for (const session of sessions) {
    if (session.archived || actingBotOf(session) !== botId) continue;
    consider(session.modified || session.created);
  }
  for (const duty of duties) {
    if (duty.bot?.id !== botId) continue;
    consider(duty.lastRunAt);
  }
  return latestIso;
}

/** Per-bot usage key across every session acting for that bot (`actingBotOf`), ignoring non-bot sessions. */
function botSpendKeys(botIds: readonly string[], sessions: readonly SessionEntry[]): Record<string, string> {
  const totals = new Map<string, number>();
  for (const id of botIds) totals.set(id, 0);
  for (const session of sessions) {
    const owner = actingBotOf(session);
    if (!owner || !totals.has(owner)) continue;
    let total = totals.get(owner)!;
    for (const tab of session.tabs) {
      for (const model of tab.usage?.models ?? []) total += model.costUsd ?? 0;
    }
    totals.set(owner, total);
  }
  const keys: Record<string, string> = {};
  for (const id of botIds) keys[id] = (totals.get(id) ?? 0).toFixed(6);
  return keys;
}

/**
 * Fetches live `botsApi.spentToday(bot.id)` per bot keyed by each bot's own sessions' usage and
 * the local day, so non-bot turns never trigger fleet spend IPCs and single-bot turns only refresh
 * that bot.
 */
export function useFleetSpend(
  bots: readonly Bot[],
  sessions: readonly SessionEntry[],
): { total: number | null; byBot: Record<string, number | null> } {
  const [byBotMap, setByBotMap] = useState<Record<string, number | null>>({});
  const botIdsKey = useMemo(() => bots.map((bot) => bot.id).join("\0"), [bots]);
  const spendKeysSignature = useMemo(() => {
    const ids = botIdsKey ? botIdsKey.split("\0") : [];
    if (ids.length === 0) return "";
    const keys = botSpendKeys(ids, sessions);
    return ids.map((id) => `${id}\t${keys[id]}`).join("\0");
  }, [botIdsKey, sessions]);
  const [day, setDay] = useState(() => new Date().toDateString());
  const fetchedRef = useRef<{ day: string; keys: Record<string, string> }>({ day: "", keys: {} });

  useEffect(() => {
    const timer = globalThis.setInterval(() => setDay(new Date().toDateString()), 60_000);
    return () => globalThis.clearInterval(timer);
  }, []);

  useEffect(() => {
    const ids = botIdsKey ? botIdsKey.split("\0") : [];
    if (ids.length === 0) {
      fetchedRef.current = { day: "", keys: {} };
      return;
    }
    const currentKeys: Record<string, string> = {};
    for (const entry of spendKeysSignature.split("\0")) {
      const sep = entry.indexOf("\t");
      if (sep > 0) currentKeys[entry.slice(0, sep)] = entry.slice(sep + 1);
    }
    const sameDay = fetchedRef.current.day === day;
    if (sameDay) {
      const listed = new Set(ids);
      for (const key of Object.keys(fetchedRef.current.keys)) {
        if (!listed.has(key)) delete fetchedRef.current.keys[key];
      }
    }
    const prevKeys = sameDay ? fetchedRef.current.keys : {};
    const staleIds = ids.filter((id) => !Object.prototype.hasOwnProperty.call(prevKeys, id) || prevKeys[id] !== currentKeys[id]);
    if (staleIds.length === 0) return;
    let live = true;
    void Promise.all(
      staleIds.map((id) =>
        Promise.resolve()
          .then(() => botsApi.spentToday(id))
          .then(
            (value) => [id, typeof value?.usd === "number" && Number.isFinite(value.usd) ? value.usd : null] as const,
            () => [id, null] as const,
          ),
      ),
    ).then((pairs) => {
      if (!live) return;
      const nextFetched: Record<string, string> = {};
      if (fetchedRef.current.day === day) {
        for (const id of ids) {
          if (Object.prototype.hasOwnProperty.call(fetchedRef.current.keys, id)) {
            nextFetched[id] = fetchedRef.current.keys[id]!;
          }
        }
      }
      for (const [id] of pairs) nextFetched[id] = currentKeys[id] ?? "";
      fetchedRef.current = { day, keys: nextFetched };
      setByBotMap((prev) => {
        const next: Record<string, number | null> = {};
        for (const id of ids) {
          if (sameDay && Object.prototype.hasOwnProperty.call(prev, id)) {
            next[id] = prev[id]!;
          }
        }
        for (const [id, usd] of pairs) next[id] = usd;
        const prevKeysList = Object.keys(prev);
        const nextKeysList = Object.keys(next);
        if (
          prevKeysList.length === nextKeysList.length &&
          nextKeysList.every((id) => Object.prototype.hasOwnProperty.call(prev, id) && prev[id] === next[id])
        ) {
          return prev;
        }
        return next;
      });
    });
    return () => {
      live = false;
    };
  }, [botIdsKey, spendKeysSignature, day]);

  return useMemo(() => {
    const ids = botIdsKey ? botIdsKey.split("\0") : [];
    if (ids.length === 0) return { total: 0, byBot: {} };
    const byBot: Record<string, number | null> = {};
    let sum = 0;
    let anyKnown = false;
    for (const id of ids) {
      const value = Object.prototype.hasOwnProperty.call(byBotMap, id) ? byBotMap[id]! : null;
      byBot[id] = value;
      if (value !== null) {
        sum += value;
        anyKnown = true;
      }
    }
    return { total: anyKnown ? sum : null, byBot };
  }, [botIdsKey, byBotMap]);
}

function sessionUrgency(session: SessionEntry): number {
  if (session.tabs.some((tab) => tabNeedsPerson(tab))) return 0;
  if (session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab))) return 1;
  if (session.bot?.home) return 2;
  return 3;
}

/**
 * Returns all active (non-archived) sessions belonging to `botId` (home chat, manual/org chats,
 * channel/handoff chats, started sessions, and duty runs) sorted by urgency then recency.
 */
export function allBotSessions(sessions: readonly SessionEntry[], botId: string): SessionEntry[] {
  const { chats, startedBy, dutyRuns } = botChats(sessions, botId);
  return [...chats, ...startedBy, ...dutyRuns].sort((a, b) => {
    const urgencyDiff = sessionUrgency(a) - sessionUrgency(b);
    if (urgencyDiff !== 0) return urgencyDiff;
    return newest(a, b);
  });
}
