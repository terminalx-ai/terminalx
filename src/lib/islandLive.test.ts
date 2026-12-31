import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry, TabStatus } from "@/types/session";

const f = vi.hoisted(() => ({
  invoke: vi.fn(),
  heard: new Map<string, (event: { payload: unknown }) => void>(),
  respond: vi.fn<(...args: unknown[]) => Promise<void>>(),
  sessions: { sessions: [] as unknown[], projects: [] as unknown[], chatsPath: null },
  changed: new Set<() => void>(),
  logs: new Map<string, { events: unknown[]; tell: Set<() => void> }>(),
  openTarget: vi.fn(),
  dnd: false,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: f.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { f.heard.set(name, handler); return () => {}; } }));
vi.mock("@/lib/platform", async (original) => ({ ...(await original<object>()), isMac: true }));
vi.mock("@/lib/appWindow", () => ({ appWindow: () => "main", inAppWindow: () => true }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<object>()), agent: { respondPermission: f.respond, answerQuestions: vi.fn() } }));
vi.mock("@/lib/sessions", () => ({
  getSessions: () => f.sessions, subscribeSessions: (listener: () => void) => { f.changed.add(listener); return () => f.changed.delete(listener); },
  conversationTitle: (session: SessionEntry) => session.title, openTarget: f.openTarget, openAgents: vi.fn(), openNewSession: vi.fn(),
}));
vi.mock("@/lib/tabLayouts", () => ({ isTabMuted: () => false }));
vi.mock("@/lib/agentEvents", () => {
  const log = (session: string, tab: string) => f.logs.get(`${session}/${tab}`) ?? { events: [], tell: new Set<() => void>() };
  return {
    getTabLog: log, loadTab: async () => {},
    subscribeTabLog: (session: string, tab: string, tell: () => void) => { const entry = log(session, tab); f.logs.set(`${session}/${tab}`, entry); entry.tell.add(tell); return () => entry.tell.delete(tell); },
    respondPermissionOnce: async (_s: string, _t: string, _r: string, send: () => Promise<void>) => { await send(); return "sent"; },
  };
});

const event = (seq: number, payload: object) => ({ id: `e${seq}`, sessionId: "s", tabId: "t", harness: "codex", seq, ts: "2026-12-31T09:41:00Z", payload }) as unknown as AgentEvent;
const asks = (requestId: string, command: string, seq = 1) => event(seq, {
  type: "permission_requested", requestId, toolUseId: requestId, toolName: "Bash", input: { command },
  options: [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "no", label: "Deny", kind: "deny" }],
});

const realAdd = window.addEventListener.bind(window);
const added: [string, EventListenerOrEventListenerObject][] = [];
let away = true;
const status = (to: TabStatus) => {
  f.sessions.sessions = [{ id: "s", title: "Fix cart", projectPath: "/work/storefront", cwd: "/work/storefront", archived: false, activeTab: "t", tabs: [{ id: "t", harness: "codex", status: to }] }];
  for (const tell of f.changed) tell();
};
const log = (...events: AgentEvent[]) => {
  const entry = f.logs.get("s/t") ?? { events: [], tell: new Set<() => void>() };
  entry.events = events;
  f.logs.set("s/t", entry);
  for (const tell of entry.tell) tell();
};
const settle = () => vi.advanceTimersByTimeAsync(150);
const views = () => f.invoke.mock.calls.filter(([command]) => command === "island_show").map(([, args]) => (args as { view: { mark?: string; card?: { id: string; command?: string; sending?: string; detail?: string; word?: string } } }).view);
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
  const { startIsland } = await import("./islandLive");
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

  it("a press on a card that was replaced answers nothing", async () => {
    status("waiting");
    log(asks("r1", "ls"));
    await settle();
    const old = views().at(-1)!.card!.id;
    log(event(1, { type: "permission_decided", requestId: "r1", optionId: "yes", label: "Allow", by: "terminal" }), asks("r2", "rm -rf build", 2));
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
    log(event(1, { type: "permission_decided", requestId: "r1", optionId: "yes", label: "Allow", by: "terminal" }), asks("r2", "pwd", 2));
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

  it("opens nothing during a Focus", async () => {
    f.dnd = true;
    status("waiting");
    log(asks("r1", "ls"));
    await vi.advanceTimersByTimeAsync(400);
    expect(views().at(-1)).toMatchObject({ mark: "waiting" });
    expect(views().at(-1)?.card).toBeUndefined();
  });

  it("tells of a turn that ended while the reader was away, and of none they watched", async () => {
    status("in_progress");
    await settle();
    status("completed");
    await settle();
    expect(views().at(-1)?.card?.word).toBe("Done");
    press(views().at(-1)!.card!.id, "left");
    await settle();
    expect(views().at(-1)).toEqual({});
    away = false;
    status("in_progress");
    await settle();
    status("completed");
    await settle();
    expect(views().at(-1)?.card).toBeUndefined();
  });
});
