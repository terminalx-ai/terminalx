import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry, TabStatus } from "@/types/session";

const f = vi.hoisted(() => ({
  invoke: vi.fn(),
  heard: new Map<string, (event: { payload: unknown }) => void>(),
  respond: vi.fn<(...args: unknown[]) => Promise<void>>(),
  questions: vi.fn<(...args: unknown[]) => Promise<void>>(),
  sessions: { sessions: [] as unknown[], projects: [] as unknown[], chatsPath: null },
  changed: new Set<() => void>(),
  logs: new Map<string, { events: unknown[]; tell: Set<() => void> }>(),
  openTarget: vi.fn(),
  openThing: vi.fn(),
  dnd: false,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: f.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { f.heard.set(name, handler); return () => {}; } }));
vi.mock("@/lib/platform", async (original) => ({ ...(await original<object>()), isMac: true }));
vi.mock("@/lib/appWindow", () => ({ appWindow: () => "main", inAppWindow: () => true }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<object>()), agent: { respondPermission: f.respond, answerQuestions: f.questions } }));
vi.mock("@/lib/sessions", () => ({
  getSessions: () => f.sessions, subscribeSessions: (listener: () => void) => { f.changed.add(listener); return () => f.changed.delete(listener); },
  conversationTitle: (session: SessionEntry) => session.title, openTarget: f.openTarget, openAgents: vi.fn(), openNewSession: vi.fn(),
}));
vi.mock("@/lib/deskOpen", () => ({ openThing: f.openThing }));
vi.mock("@/lib/tabLayouts", () => ({ isTabMuted: () => false }));
vi.mock("@/lib/agentEvents", () => {
  const log = (session: string, tab: string) => f.logs.get(`${session}/${tab}`) ?? { events: [], tell: new Set<() => void>() };
  // As `agentEvents` does: an answer the runtime refuses as too late is no error.
  const late = /that request is no longer open/;
  return {
    getTabLog: log, loadTab: async () => {},
    subscribeTabLog: (session: string, tab: string, tell: () => void) => { const entry = log(session, tab); f.logs.set(`${session}/${tab}`, entry); entry.tell.add(tell); return () => entry.tell.delete(tell); },
    respondPermissionOnce: async (_s: string, _t: string, _r: string, send: () => Promise<void>) => {
      try { await send(); return "sent"; } catch (error) { if (late.test(String(error))) return "already_answered"; throw error; }
    },
  };
});

const event = (seq: number, payload: object) => ({ id: `e${seq}`, sessionId: "s", tabId: "t", harness: "codex", seq, ts: "2026-12-31T09:41:00Z", payload }) as unknown as AgentEvent;
const asks = (requestId: string, command: string, seq = 1, more: object = {}) => event(seq, {
  type: "permission_requested", requestId, toolUseId: requestId, toolName: "Bash", input: { command },
  options: [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "no", label: "Deny", kind: "deny" }], ...more,
});
const answered = (requestId: string, seq = 1) => event(seq, { type: "permission_decided", requestId, optionId: "yes", label: "Allow", by: "terminal" });

const realAdd = window.addEventListener.bind(window);
const added: [string, EventListenerOrEventListenerObject][] = [];
let away = true;
let takes: typeof import("./islandLive").islandTakes;
const status = (to: TabStatus, second?: TabStatus, more: object = {}) => {
  const tabs = [{ id: "t", harness: "codex", status: to, ...more }, ...(second ? [{ id: "u", harness: "codex", status: second }] : [])];
  f.sessions.sessions = [{ id: "s", title: "Fix cart", projectPath: "/work/storefront", cwd: "/work/storefront", archived: false, activeTab: "t", tabs }];
  for (const tell of f.changed) tell();
};
const log = (...events: AgentEvent[]) => logOf("t", ...events);
const logOf = (tab: string, ...events: AgentEvent[]) => {
  const entry = f.logs.get(`s/${tab}`) ?? { events: [], tell: new Set<() => void>() };
  entry.events = events;
  f.logs.set(`s/${tab}`, entry);
  for (const tell of entry.tell) tell();
};
const settle = () => vi.advanceTimersByTimeAsync(150);
const views = () => f.invoke.mock.calls.filter(([command]) => command === "island_show").map(([, args]) => (args as { view: { mark?: string; card?: { id: string; title?: string; command?: string; sending?: string; detail?: string; word?: string; buttons?: { id: string }[] } } }).view);
const press = (card: string | null, action: string) => f.heard.get("island_action")!({ payload: { card, action } });

beforeEach(async () => {
  // jsdom draws nothing; the marks are drawn by the real window.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.useFakeTimers();
  // Each test loads the module again: the one before it must not go on listening.
  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => { added.push([type, listener]); realAdd(type, listener); }) as typeof window.addEventListener;
  vi.resetModules();
  vi.clearAllMocks();
  f.changed.clear();
  f.logs.clear();
  f.sessions.sessions = [];
  f.dnd = false;
  away = true;
  f.respond.mockResolvedValue(undefined);
  f.invoke.mockImplementation(async (command: string) => (command === "island_show" ? true : command === "notification_os_status" ? { doNotDisturb: f.dnd } : undefined));
  f.questions.mockResolvedValue(undefined);
  const { startIsland, islandTakes } = await import("./islandLive");
  takes = islandTakes;
  startIsland(() => away);
});
afterEach(() => {
  for (const [type, listener] of added.splice(0)) window.removeEventListener(type, listener);
  window.addEventListener = realAdd;
  vi.useRealTimers();
});

describe("the island in step with the app", () => {
  it("is told nothing while nothing runs", async () => {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.invoke).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("opens one card for a request, and not before it knows what is asked", async () => {
    status("waiting");
    await settle();
    expect(views().every((view) => !view.card)).toBe(true);
    log(asks("r1", "ls"));
    await settle();
    expect(views().filter((view) => view.card)).toHaveLength(1);
    expect(views().at(-1)?.card?.command).toBe("ls");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(new Set(views().flatMap((view) => view.card?.id ?? [])).size).toBe(1);
  });

  it("opens no card for a chat that says a moment after it was cut off that it goes on by itself", async () => {
    status("in_progress");
    await settle();
    status("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    status("waiting", undefined, { goesOnAt: Date.now() + 10_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(views().every((view) => !view.card)).toBe(true);
    expect(views().at(-1)).toMatchObject({ mark: "working" });
  });

  it("does not say that a turn is done that failed", async () => {
    status("in_progress");
    await settle();
    status("completed", undefined, { turnFailed: true });
    await settle();
    expect(views().every((view) => !view.card)).toBe(true);
    status("in_progress");
    await settle();
    status("completed");
    await settle();
    expect(views().at(-1)?.card?.word).toBe("Done");
  });

  it("answers the request that was shown, once, and stays busy until the session goes on", async () => {
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const card = views().at(-1)!.card!.id;
    press(card, "allow");
    press(card, "allow");
    press(card, "deny");
    await settle();
    expect(f.respond.mock.calls).toEqual([["s", "t", "r1", "yes"]]);
    expect(views().at(-1)?.card?.sending).toBe("allow");
    status("in_progress");
    await settle();
    expect(views().at(-1)).toMatchObject({ mark: "working" });
    expect(views().at(-1)?.card).toBeUndefined();
  });

  it("is busy with an answer that was given in the window, and sends no second one", async () => {
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const { sendAnswer, askChoices, openWaits } = await import("@/components/dashboard/askInPlace");
    const { ask } = openWaits([asks("r1", "ls")], "s", "t", "/work/storefront")[0];
    void sendAnswer(ask!, askChoices(ask!.ask)![0]);
    await settle();
    expect(views().at(-1)?.card?.sending).toBe("deny");
    press(views().at(-1)!.card!.id, "allow");
    await settle();
    expect(f.respond.mock.calls).toEqual([["s", "t", "r1", "no"]]);
  });

  it("counts and lists what Home counts, a run's plan and other computers among it, and opens those where they are", async () => {
    const { publishDesk, getDesk } = await import("./deskState");
    status("waiting");
    const here = f.sessions.sessions[0] as SessionEntry;
    const far = {
      id: "machine:m:p:x",
      kind: "machine",
      title: "Bisect",
      projectName: "relay",
      machineName: "dev-server",
      connected: true,
      tabs: [{ id: "x", tabId: "x", harness: "claude", status: "waiting", waitingOn: "Bash" }],
    };
    const helper = { ...here, id: "h", title: "Helper", parent: { sessionId: "s" } };
    f.sessions.sessions = [here, helper];
    const about = { about: [], holds: 1, since: 1 };
    const things = [
      { ...about, id: "run:r", source: "run", kind: "plan", lead: { ...here, id: "lead", title: "Typed settings" } },
      { ...about, id: "s", source: "chat", kind: "allow", session: here },
      { ...about, id: "h", source: "chat", kind: "allow", session: helper },
      { ...about, id: far.id, source: "chat", kind: "allow", session: far },
    ];
    publishDesk({ ...getDesk(), things: things as never });
    await settle();
    const view = views().at(-1) as unknown as { count: number; list: { word: string; rows: { id: string; title: string; project: string; state: string }[] } };
    expect(view).toMatchObject({ count: things.length, list: { word: "4 need you" } });
    expect(view.list.rows.map((row) => row.title)).toEqual(["Fix cart", "Typed settings", "Helper", "Bisect"]);
    expect(view.list.rows[3]).toMatchObject({ project: "relay · dev-server", state: "Needs approval" });

    // Autopilot stops and Linear tickets are hidden by default, and their backing local sessions
    // neither leak into recently completed rows while hidden nor duplicate when issues are enabled.
    const { setPrefs } = await import("./prefs");
    const autopilot = {
      ...here,
      id: "auto",
      title: "Ship checkout",
      tabs: [{ ...here.tabs[0], status: "completed" as const }],
      pipeline: { group: "needs", headline: { label: "Ready to merge", tone: "add" } },
    };
    const ticketBacking = {
      ...here,
      id: "ticket-session",
      title: "PRO-99 work",
      tabs: [{ ...here.tabs[0], status: "completed" as const }],
    };
    f.sessions.sessions = [here, helper, autopilot, ticketBacking];
    const linearTicket = {
      ...about,
      id: "ticket:lin-99",
      source: "ticket",
      kind: "stopped",
      view: {
        ticket: { issue: { identifier: "PRO-99", title: "Stopped Linear issue" }, sessions: [ticketBacking.id], others: [] },
        session: ticketBacking,
      },
    };
    publishDesk({
      ...getDesk(),
      things: [
        ...things,
        { ...about, id: "auto", source: "chat", kind: "stopped", session: autopilot },
        linearTicket,
      ] as never,
    });
    await settle();
    const defaultRows = (views().at(-1) as unknown as { list: { rows: { id: string; state: string }[] } }).list.rows;
    expect(defaultRows.find((row) => row.id === "desk:auto" || row.id === "auto")).toBeUndefined();
    expect(defaultRows.find((row) => row.id === "desk:ticket:lin-99" || row.id === "ticket-session")).toBeUndefined();

    setPrefs({ islandShowIssues: true });
    await settle();
    const withAutopilot = views().at(-1) as unknown as { list: { rows: { id: string; state: string }[] } };
    expect(withAutopilot.list.rows.find((row) => row.id === "desk:auto")?.state).toBe("Ready to merge");
    expect(withAutopilot.list.rows.find((row) => row.id === "desk:ticket:lin-99")?.state).toBe("Stopped");
    expect(withAutopilot.list.rows.find((row) => row.id === "auto")).toBeUndefined();
    expect(withAutopilot.list.rows.find((row) => row.id === "ticket-session")).toBeUndefined();
    setPrefs({ islandShowIssues: false });
    f.sessions.sessions = [here, helper];
    publishDesk({ ...getDesk(), things: things as never });
    await settle();
    press(null, "desk:run:r");
    await vi.dynamicImportSettled();
    expect(f.openThing).toHaveBeenCalledWith(things[0]);
    // The helper went on; Home's queue says so a moment later. It is not counted meanwhile.
    f.sessions.sessions = [here, { ...helper, tabs: [{ ...helper.tabs[0], status: "in_progress" }] }];
    for (const tell of f.changed) tell();
    await settle();
    expect(views().at(-1)).toMatchObject({ count: 3 });
  });

  it("a press on a card that was replaced answers nothing", async () => {
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const old = views().at(-1)!.card!.id;
    log(answered("r1"), asks("r2", "rm -rf build", 2));
    press(old, "allow");
    await settle();
    expect(views().at(-1)?.card?.command).toBe("rm -rf build");
    press(old, "allow");
    await settle();
    expect(f.respond).not.toHaveBeenCalled();
  });

  it("says that an answer was not sent, and takes another try", async () => {
    f.respond.mockRejectedValueOnce(new Error("gone"));
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const card = views().at(-1)!.card!.id;
    press(card, "allow");
    await settle();
    expect(views().at(-1)?.card).toMatchObject({ detail: "Not sent. Try again, or open the session." });
    press(card, "allow");
    await settle();
    expect(f.respond).toHaveBeenCalledTimes(2);
  });

  it("does not open again what was folded away or seen in the app", async () => {
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    press(views().at(-1)!.card!.id, "fold");
    await settle();
    expect(views().at(-1)).toMatchObject({ mark: "waiting" });
    expect(views().at(-1)?.card).toBeUndefined();
    log(answered("r1"), asks("r2", "pwd", 2));
    away = false;
    window.dispatchEvent(new Event("focus"));
    await settle();
    away = true;
    window.dispatchEvent(new Event("blur"));
    await settle();
    expect(views().at(-1)?.card).toBeUndefined();
  });

  it("keeps a log it cannot read to itself", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    status("waiting");
    expect(() => log(event(1, { type: "permission_decided", requestId: "r1" }))).not.toThrow();
    await settle();
    expect(warned).toHaveBeenCalled();
    warned.mockRestore();
  });

  it("shows no card during a Focus, not even for a moment, and sends the banner the system keeps for later", async () => {
    f.dnd = true;
    const banner = vi.fn();
    status("waiting");
    expect(takes("s", "t", banner)).toBe(true);
    log(asks("r1", "ls"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(views().at(-1)).toMatchObject({ mark: "waiting" });
    expect(views().filter((view) => view.card)).toEqual([]);
    expect(banner).toHaveBeenCalledTimes(1);
  });

  it("opens cards again once the Focus is over", async () => {
    f.dnd = true;
    status("waiting");
    log(asks("r1", "ls"));
    await vi.advanceTimersByTimeAsync(400);
    f.dnd = false;
    log(answered("r1"), asks("r2", "pwd", 2));
    await settle();
    expect(views().at(-1)?.card?.command).toBe("pwd");
  });

  it("opens a request that is still there after the Focus with the next thing that happens", async () => {
    f.dnd = true;
    status("waiting");
    log(asks("r1", "ls"));
    await vi.advanceTimersByTimeAsync(60_000);
    f.dnd = false;
    status("waiting");
    await settle();
    expect(views().at(-1)?.card?.command).toBe("ls");
  });

  it("tells of a request by its card alone, and by a banner when no card can come", async () => {
    const banner = vi.fn();
    status("waiting");
    takes("s", "t", banner);
    log(asks("r1", "ls"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(views().at(-1)?.card?.command).toBe("ls");
    expect(banner).not.toHaveBeenCalled();
    // Of this tab the island never hears, as of one that is muted meanwhile.
    takes("other", "t", banner);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(banner).toHaveBeenCalledTimes(1);
  });

  it("opens the request of a second tab when that of the first was folded away", async () => {
    const banner = vi.fn();
    status("waiting", "idle");
    log(asks("r1", "ls"));
    await settle();
    press(views().at(-1)!.card!.id, "fold");
    await settle();
    status("waiting", "waiting");
    takes("s", "u", banner);
    logOf("u", asks("r2", "pwd"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(views().at(-1)?.card?.command).toBe("pwd");
    expect(banner).not.toHaveBeenCalled();
  });

  it("says in which other folder a command would run", async () => {
    status("waiting");
    log(asks("r1", "rm -rf build", 1, { cwd: "/work/other" }));
    await settle();
    expect(views().at(-1)?.card).toMatchObject({ title: "Run a command in /work/other?", command: "rm -rf build" });
    log(asks("r1", "ls", 1, { cwd: "/work/storefront" }));
    await settle();
    expect(views().at(-1)?.card?.title).toBe("Run a command?");
  });

  it("opens the session although the app came forward first", async () => {
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const card = views().at(-1)!.card!.id;
    away = false;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(views().at(-1)?.card).toBeUndefined();
    press(card, "open");
    expect(f.openTarget).toHaveBeenCalledWith({ sessionId: "s", tabId: "t" });
  });

  it("keeps an uncertain answer uncertain even after a second press", async () => {
    f.respond.mockRejectedValueOnce(new Error("This machine cannot say whether the answer arrived"));
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const card = views().at(-1)!.card!.id;
    for (let i = 0; i < 2; i++) {
      press(card, "allow");
      await settle();
      expect(views().at(-1)?.card?.detail).toMatch(/^Not known whether/);
    }
    expect(f.respond).toHaveBeenCalledTimes(1);
  });

  it("says that an answer came too late, and is free for the next one", async () => {
    f.respond.mockRejectedValueOnce(new Error("that request is no longer open"));
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    press(views().at(-1)!.card!.id, "allow");
    await settle();
    expect(views().at(-1)?.card?.sending).toBeUndefined();
    expect(views().at(-1)?.card?.detail).toMatch(/^Already closed\./);
    log(answered("r1"), asks("r2", "pwd", 2));
    await settle();
    press(views().at(-1)!.card!.id, "allow");
    await settle();
    expect(f.respond).toHaveBeenLastCalledWith("s", "t", "r2", "yes");
  });

  it("says the same of a question", async () => {
    f.questions.mockRejectedValueOnce(new Error("the agent stopped waiting for that request"));
    status("waiting");
    log(event(1, { type: "questions_asked", requestId: "q1", toolUseId: "q1", questions: [{ question: "Which total?", header: "Total", multiSelect: false, options: [{ label: "Items", description: "" }, { label: "All", description: "" }] }] }));
    await settle();
    press(views().at(-1)!.card!.id, "1");
    await settle();
    expect(f.questions).toHaveBeenCalledWith("s", "t", "q1", { "Which total?": "All" });
    expect(views().at(-1)?.card?.detail).toMatch(/^Already closed\./);
  });

  it("tells of a turn that ended while the reader was away, and of none they watched", async () => {
    status("in_progress");
    await settle();
    status("completed");
    await settle();
    expect(views().at(-1)?.card?.word).toBe("Done");
    press(views().at(-1)!.card!.id, "left");
    await settle();
    expect(views().at(-1)).toMatchObject({ mark: "done" });
    expect(views().at(-1)?.card).toBeUndefined();
    const { setPrefs } = await import("./prefs");
    setPrefs({ islandShowRecentCompleted: false });
    await settle();
    expect(views().at(-1)).toEqual({});
    setPrefs({ islandShowRecentCompleted: true });
    away = false;
    status("in_progress");
    await settle();
    status("completed");
    await settle();
    expect(views().at(-1)?.card).toBeUndefined();
  });

  it("lets desktop banners handle waiting tabs when Needs you is disabled on the island", async () => {
    const { setPrefs } = await import("./prefs");
    const banner = vi.fn();
    setPrefs({ islandShowNeedsYou: false });
    try {
      expect(takes("s", "t", banner)).toBe(false);
    } finally {
      setPrefs({ islandShowNeedsYou: true });
    }
  });
});
