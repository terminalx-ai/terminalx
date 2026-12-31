// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { Automation } from "@/types/automations";
import type { Bot } from "@/types/bots";
import type { SessionEntry } from "@/types/session";

const spentTodayMock = vi.fn();
vi.mock("@/lib/api", () => ({ botsApi: { homeChat: vi.fn(), newChat: vi.fn(), spentToday: spentTodayMock } }));

const {
  actingBotOf,
  allBotSessions,
  botAfterChatClosed,
  botChats,
  botLastActive,
  botOf,
  botPlaces,
  botSessionSource,
  botViewFor,
  chatPlace,
  chatSource,
  listedUnderBot,
  spentTodayLabel,
  usageKey,
  useFleetSpend,
} = await import("./botChats");

const session = (id: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id, kind: "quick", projectPath: `/scratch/${id}`, cwd: "/bots/b1", title: id, created: "2026-11-20T09:00:00Z", modified: "2026-11-20T09:00:00Z",
  archived: false, pinned: false, tabs: [], activeTab: null, ...extra,
} as SessionEntry);

describe("a bot's chats (PRO-468)", () => {
  it("are the sessions that name the bot, the home chat first, and the sessions they started", () => {
    const home = session("home", { bot: { id: "b1", home: true }, modified: "2026-11-20T08:00:00Z" });
    const older = session("older", { bot: { id: "b1" }, modified: "2026-11-20T09:00:00Z" });
    const newer = session("newer", { bot: { id: "b1" }, modified: "2026-11-20T10:00:00Z" });
    const archived = session("archived", { bot: { id: "b1" }, archived: true });
    const other = session("other", { bot: { id: "b2", home: true } });
    const started = session("started", { kind: undefined, projectPath: "/repo", parent: { sessionId: "newer" } });
    const unrelated = session("unrelated", { kind: undefined, projectPath: "/repo", parent: { sessionId: "elsewhere" } });
    const { chats, startedBy } = botChats([older, archived, other, started, home, newer, unrelated], "b1");
    expect(chats.map((chat) => chat.id)).toEqual(["home", "newer", "older"]);
    expect(startedBy.map((chat) => chat.id)).toEqual(["started"]);
    expect(botOf(home)).toBe("b1");
    expect(botOf(started)).toBeNull();
  });

  it("leave the sidebar only for a bot that is listed", () => {
    const chat = session("home", { bot: { id: "b1", home: true } });
    expect(listedUnderBot(chat, [{ id: "b1" }])).toBe(true);
    expect(listedUnderBot(chat, [{ id: "b2" }])).toBe(false);
    expect(listedUnderBot(chat, [])).toBe(false);
    expect(listedUnderBot(session("plain"), [{ id: "b1" }])).toBe(false);
  });

  it("open in their bot's view while Bots is on", () => {
    const chat = session("home", { bot: { id: "b1", home: true } });
    const view = { view: "welcome", selectedBotId: null };
    expect(botViewFor(true, [{ id: "b1" }], chat, view)).toEqual({ botId: "b1", chatId: "home" });
    expect(botViewFor(false, [{ id: "b1" }], chat, view)).toBeNull();
    expect(botViewFor(true, [], chat, view)).toBeNull();
    expect(botViewFor(true, [{ id: "b1" }], session("plain"), { view: "bot", selectedBotId: "b1" })).toBeNull();
    expect(botViewFor(true, [{ id: "b1" }], null, { view: "bot", selectedBotId: "b1" })).toEqual({ botId: "b1", chatId: null });
    expect(botViewFor(false, [{ id: "b1" }], null, { view: "bot", selectedBotId: "b1" })).toBeNull();
  });

  it("leave the reader on their bot when the open chat is archived or deleted, and nowhere else (PRO-521)", () => {
    const shown = { botId: "b1", chatId: "chat" };
    const home = { id: "home", archived: false };
    const gone = { view: "welcome", selectedSessionId: null, sessions: [home] };
    expect(botAfterChatClosed(shown, [{ id: "b1" }], gone)).toBe("b1");
    expect(botAfterChatClosed(shown, [{ id: "b1" }], { ...gone, sessions: [home, { id: "chat", archived: true }] })).toBe("b1");
    // The chat is still open: the reader went to Welcome themselves.
    expect(botAfterChatClosed(shown, [{ id: "b1" }], { ...gone, sessions: [home, { id: "chat", archived: false }] })).toBeNull();
    // Another session or view was chosen since, no bot chat was open, or its bot is gone.
    expect(botAfterChatClosed(shown, [{ id: "b1" }], { ...gone, selectedSessionId: "home" })).toBeNull();
    expect(botAfterChatClosed(shown, [{ id: "b1" }], { ...gone, view: "agents" })).toBeNull();
    expect(botAfterChatClosed(null, [{ id: "b1" }], gone)).toBeNull();
    expect(botAfterChatClosed(shown, [{ id: "b2" }], gone)).toBeNull();
  });

  it("show what the bot spent today, read again whenever its sessions record usage", () => {
    expect(spentTodayLabel(null)).toBe("— today");
    expect(spentTodayLabel(0)).toBe("$0.00 today");
    expect(spentTodayLabel(11.2)).toBe("$11.20 today");
    const usage = (costUsd: number | null) => ({ models: [{ model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd }], updated: "" });
    const tab = (id: string, value?: ReturnType<typeof usage>) => ({ id, harness: "claude", model: "", permissionMode: "plan", status: "idle", created: "", modified: "", usage: value });
    const before = [session("a", { tabs: [tab("t1", usage(1.5)), tab("t2")] as never })];
    const after = [session("a", { tabs: [tab("t1", usage(1.75)), tab("t2")] as never })];
    expect(usageKey(before)).not.toBe(usageKey(after));
    expect(usageKey(before)).toBe(usageKey([...before]));
  });

  it("name every session that works for the bot, however far from its chat, and leave those it started to the project lists", () => {
    const chat = session("chat", { bot: { id: "b1" } });
    const child = session("child", { kind: undefined, projectPath: "/repo", parent: { sessionId: "chat" }, botStarted: { id: "b1" } });
    const grandchild = session("grandchild", { kind: undefined, projectPath: "/repo", parent: { sessionId: "child" }, botStarted: { id: "b1" }, modified: "2026-11-20T10:00:00Z" });
    const other = session("other", { kind: undefined, projectPath: "/repo", botStarted: { id: "b2" } });
    expect(botChats([chat, child, grandchild, other], "b1").startedBy.map((entry) => entry.id)).toEqual(["grandchild", "child"]);
    expect(actingBotOf(grandchild)).toBe("b1");
    // It works for the bot, and is listed in its project.
    expect(listedUnderBot(grandchild, [{ id: "b1" }])).toBe(false);
    // A session the bot started opens as itself, not in the bot's view.
    expect(botViewFor(true, [{ id: "b1" }], grandchild, { view: "welcome", selectedBotId: null })).toBeNull();
  });

  it("put the newest made home chat first, as the app answers", () => {
    const older = session("older", { bot: { id: "b1", home: true }, created: "2026-11-01T00:00:00Z", modified: "2026-11-20T12:00:00Z" });
    const newer = session("newer", { bot: { id: "b1", home: true }, created: "2026-11-10T00:00:00Z", modified: "2026-11-10T00:00:00Z" });
    expect(botChats([older, newer], "b1").chats.map((chat) => chat.id)).toEqual(["newer", "older"]);
  });
});

describe("a bot's duty runs (PRO-471)", () => {
  it("are its sessions too, listed apart from its chats, newest first", () => {
    const home = session("home", { bot: { id: "b1", home: true } });
    const chat = session("chat", { bot: { id: "b1" } });
    const early = session("early", { bot: { id: "b1" }, botDuty: { id: "d1" }, modified: "2026-11-20T08:00:00Z" });
    const late = session("late", { bot: { id: "b1" }, botDuty: { id: "d2" }, modified: "2026-11-20T11:00:00Z" });
    const elsewhere = session("elsewhere", { bot: { id: "b2" }, botDuty: { id: "d3" } });
    const { chats, dutyRuns } = botChats([early, home, chat, late, elsewhere], "b1");
    expect(chats.map((entry) => entry.id)).toEqual(["home", "chat"]);
    expect(dutyRuns.map((entry) => entry.id)).toEqual(["late", "early"]);
    // Still the bot's: the sidebar leaves them to its view.
    expect(listedUnderBot(late, [{ id: "b1" }])).toBe(true);
  });
});

describe("a chat a mention started (PRO-480)", () => {
  it("says where it came from, and nothing for any other chat", () => {
    expect(chatSource(session("a", { botChannel: { kind: "github", label: "acme/app#7", url: "u" } }))).toBe("GitHub · acme/app#7");
    expect(chatSource(session("b", { botChannel: { kind: "linear", label: "PRO-9", url: "u" } }))).toBe("Linear · PRO-9");
    expect(chatSource(session("c", { botChannel: { kind: "slack", label: "#eng", url: "" } }))).toBe("Slack · #eng");
    expect(chatSource(session("d", { botChannel: { kind: "telegram", label: "Kestrel team", url: "" } }))).toBe("Telegram · Kestrel team");
    expect(chatSource(session("x", { botChannel: { kind: "jira", label: "OPS-4", url: "u" } }))).toBe("jira · OPS-4");
    expect(chatSource(session("d"))).toBeNull();
    expect(chatSource(session("e", { botChannel: { kind: "github" } as never }))).toBeNull();
  });
});

describe("the place a bot's chat works in (PRO-483)", () => {
  const bot = { worksIn: ["acme", "personal"] };
  it("names each place by its organisation, and one the account does not list by its id", () => {
    expect(botPlaces({ worksIn: ["acme", "personal", "gone"] }, [{ id: "acme", name: "Acme" }])).toEqual([
      { key: "acme", name: "Acme" },
      { key: "personal", name: "Personal" },
      { key: "gone", name: "gone" },
    ]);
  });

  it("is the place a chat recorded, or that of the chat that started it, else the bot's first", () => {
    expect(chatPlace(session("a", { bot: { id: "b1", org: "personal" } }), bot)).toBe("personal");
    expect(chatPlace(session("b", { botStarted: { id: "b1", org: "personal" } }), bot)).toBe("personal");
    expect(chatPlace(session("c", { bot: { id: "b1" } }), bot)).toBe("acme");
    // A place the bot no longer works in is none: the chat keeps only what goes with the bot.
    expect(chatPlace(session("d", { bot: { id: "b1", org: "kestrel" } }), bot)).toBeNull();
  });
});

describe("multi-session & fleet helpers", () => {
  const tab = (status: "idle" | "in_progress" | "completed" | "waiting", costUsd?: number) => ({
    id: `t-${status}`,
    harness: "claude",
    model: "",
    permissionMode: "plan",
    status,
    created: "",
    modified: "",
    usage: costUsd !== undefined ? { models: [{ model: "m", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd }], updated: "" } : undefined,
  });

  it("derives botSessionSource from bot, channel, duty, and handoff metadata/title", () => {
    expect(botSessionSource(session("h", { bot: { id: "b1", home: true } }))).toBe("home");
    expect(botSessionSource(session("s", { bot: { id: "b1" }, botChannel: { kind: "slack", label: "#eng", url: "" } }))).toBe("slack");
    expect(botSessionSource(session("t", { bot: { id: "b1" }, botChannel: { kind: "telegram", label: "Ops", url: "" } }))).toBe("telegram");
    expect(botSessionSource(session("g", { bot: { id: "b1" }, botChannel: { kind: "github", label: "org/repo#1", url: "" } }))).toBe("github");
    expect(botSessionSource(session("l", { bot: { id: "b1" }, botChannel: { kind: "linear", label: "PRO-1", url: "" } }))).toBe("linear");
    expect(botSessionSource(session("d", { bot: { id: "b1" }, botDuty: { id: "d1" } }))).toBe("duty");
    expect(botSessionSource(session("ho1", { bot: { id: "b1" }, title: "Hand-off from Atlas: Audit keys" }))).toBe("handoff");
    expect(botSessionSource(session("ho2", { bot: { id: "b1" }, title: "From your item hand-off: Rotate keys" }))).toBe("handoff");
    expect(botSessionSource(session("c", { bot: { id: "b1" }, title: "Chat with Sentry" }))).toBe("chat");
  });

  it("computes botLastActive across active sessions and duties, ignoring other bots and archived sessions", () => {
    const s1 = session("s1", { bot: { id: "b1" }, created: "2026-11-20T08:00:00Z", modified: "2026-11-20T09:00:00Z" });
    const s2 = session("s2", { botStarted: { id: "b1" }, created: "2026-11-20T10:00:00Z", modified: "" });
    const archived = session("arch", { bot: { id: "b1" }, archived: true, modified: "2026-11-20T23:00:00Z" });
    const other = session("other", { bot: { id: "b2" }, modified: "2026-11-20T22:00:00Z" });
    const d1 = { id: "d1", bot: { id: "b1", reportsTo: "terminalx" }, lastRunAt: "2026-11-20T12:30:00Z" } as Automation;
    const d2 = { id: "d2", bot: { id: "b2", reportsTo: "terminalx" }, lastRunAt: "2026-11-20T19:00:00Z" } as Automation;

    expect(botLastActive([s1, s2, archived, other], [d1, d2], "b1")).toBe("2026-11-20T12:30:00Z");
    expect(botLastActive([s1, s2, archived, other], [], "b1")).toBe("2026-11-20T10:00:00Z");
    expect(botLastActive([archived, other], [d2], "b1")).toBeNull();
  });

  it("sorts allBotSessions by urgency (waiting -> in_progress -> home -> others) then recency", () => {
    const idleOld = session("idle-old", { bot: { id: "b1" }, modified: "2026-11-20T08:00:00Z", tabs: [tab("idle")] as never });
    const idleNew = session("idle-new", { bot: { id: "b1" }, modified: "2026-11-20T11:00:00Z", tabs: [tab("idle")] as never });
    const home = session("home", { bot: { id: "b1", home: true }, modified: "2026-11-20T07:00:00Z", tabs: [tab("idle")] as never });
    const workingDuty = session("duty-work", { bot: { id: "b1" }, botDuty: { id: "d1" }, modified: "2026-11-20T09:00:00Z", tabs: [tab("in_progress")] as never });
    const waitingSlack = session("slack-wait", { bot: { id: "b1" }, botChannel: { kind: "slack", label: "#ops", url: "" }, modified: "2026-11-20T06:00:00Z", tabs: [tab("waiting")] as never });
    const started = session("started", { botStarted: { id: "b1" }, modified: "2026-11-20T12:00:00Z", tabs: [tab("idle")] as never });
    const archived = session("archived", { bot: { id: "b1" }, archived: true, modified: "2026-11-20T15:00:00Z", tabs: [tab("waiting")] as never });

    const ordered = allBotSessions([idleOld, started, archived, home, workingDuty, idleNew, waitingSlack], "b1");
    expect(ordered.map((entry) => entry.id)).toEqual(["slack-wait", "duty-work", "home", "started", "idle-new", "idle-old"]);
  });

  it("fetches live fleet spend per bot and refreshes when usageKey changes", async () => {
    spentTodayMock.mockReset();
    spentTodayMock.mockImplementation(async (id: string) => ({ usd: id === "b1" ? 1.25 : 2.5, day: "2026-11-20" }));
    const bots = [{ id: "b1" }, { id: "b2" }] as Bot[];
    const initialSessions = [session("s1", { bot: { id: "b1" }, tabs: [tab("idle", 1.25)] as never })];

    const { result, rerender } = renderHook(({ sessions }) => useFleetSpend(bots, sessions), {
      initialProps: { sessions: initialSessions },
    });

    await waitFor(() => expect(result.current.total).toBeCloseTo(3.75));
    expect(result.current.byBot).toEqual({ b1: 1.25, b2: 2.5 });

    spentTodayMock.mockImplementation(async (id: string) => ({ usd: id === "b1" ? 2.0 : 2.5, day: "2026-11-20" }));
    const nextSessions = [session("s1", { bot: { id: "b1" }, tabs: [tab("idle", 2.0)] as never })];
    rerender({ sessions: nextSessions });

    await waitFor(() => expect(result.current.total).toBeCloseTo(4.5));
    expect(result.current.byBot).toEqual({ b1: 2.0, b2: 2.5 });
  });

  it("ignores non-bot session usage updates and only re-fetches bots whose sessions changed", async () => {
    spentTodayMock.mockReset();
    spentTodayMock.mockImplementation(async (id: string) => ({ usd: id === "b1" ? 1.0 : 2.0, day: "2026-11-20" }));
    const bots = [{ id: "b1" }, { id: "b2" }] as Bot[];
    const b1Chat = session("s-b1", { bot: { id: "b1" }, tabs: [tab("idle", 1.0)] as never });
    const b2Child = session("s-b2", { botStarted: { id: "b2" }, tabs: [tab("idle", 2.0)] as never });
    const plain = session("s-plain", { tabs: [tab("idle", 0.5)] as never });

    const { result, rerender } = renderHook(({ sessions }) => useFleetSpend(bots, sessions), {
      initialProps: { sessions: [b1Chat, b2Child, plain] },
    });

    await waitFor(() => expect(result.current.total).toBeCloseTo(3.0));
    expect(spentTodayMock).toHaveBeenCalledTimes(2);
    spentTodayMock.mockClear();

    // A non-bot session finishes a turn and records new cost: zero bot spend IPCs should fire.
    const plainAfter = session("s-plain", { tabs: [tab("idle", 9.75)] as never });
    rerender({ sessions: [b1Chat, b2Child, plainAfter] });
    await Promise.resolve();
    expect(spentTodayMock).not.toHaveBeenCalled();

    // A session started by b2 updates cost: only b2 should be re-fetched, not b1.
    spentTodayMock.mockImplementation(async (id: string) => ({ usd: id === "b2" ? 3.5 : 1.0, day: "2026-11-20" }));
    const b2ChildAfter = session("s-b2", { botStarted: { id: "b2" }, tabs: [tab("idle", 3.5)] as never });
    rerender({ sessions: [b1Chat, b2ChildAfter, plainAfter] });

    await waitFor(() => expect(result.current.total).toBeCloseTo(4.5));
    expect(spentTodayMock).toHaveBeenCalledTimes(1);
    expect(spentTodayMock).toHaveBeenCalledWith("b2");
    expect(result.current.byBot).toEqual({ b1: 1.0, b2: 3.5 });
  });
});
