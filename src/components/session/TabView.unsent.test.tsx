import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry, TabEntry } from "@/types/session";

// What someone wrote is never lost and never sent twice when an answer, a resend or a command fails.
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), startTabAgent: vi.fn(), ptyFirst: false, views: { views: {}, errors: {}, info: {}, switching: {}, waiting: {} } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => mocks.views, isPtyFirst: () => mocks.ptyFirst, startTabAgent: mocks.startTabAgent, terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(), forgetTabView: vi.fn(), leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({ DictationStatus: () => null, MicButton: () => null, useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }), useDictationShortcuts: vi.fn() }));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null, RaccoonRunner: () => null }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent, dropTabLog, reconcileAgentEvents } from "@/lib/agentEvents";
import { getDraft, setDraft } from "@/lib/drafts";
import { upsertSession, useSessionStore } from "@/lib/sessions";
import { localSessionBackend, type SessionBackend } from "@/lib/sessionBackend";

let session: SessionEntry;
let tabId: string;
let saved: AgentEvent[];
let page: Record<string, unknown>;
/** What the runtime answers to a command, instead of nothing. */
let answers: Record<string, (args: Record<string, unknown>) => unknown>;
class QuietResizeObserver { observe() {} unobserve() {} disconnect() {} }

const event = (seq: number, payload: object): AgentEvent => ({ id: `e${seq}`, sessionId: session.id, tabId, harness: "claude", seq, ts: "2026-12-11T10:00:00Z", payload }) as unknown as AgentEvent;
const calls = (command: string) => mocks.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args as Record<string, unknown>);
const draft = () => getDraft(tabId);
const fails = (message: string) => () => Promise.reject(new Error(message));

beforeEach(() => {
  const id = `unsent-${Math.random().toString(36).slice(2)}`;
  tabId = `${id}-tab`;
  session = { id, projectPath: "/workspace", cwd: "/workspace", title: "Unsent", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: tabId, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "" } as TabEntry] };
  saved = [];
  page = {};
  answers = { send_message: () => ({ queued: false, events: [] }) };
  mocks.ptyFirst = false;
  mocks.startTabAgent.mockReset().mockResolvedValue(undefined);
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (answers[command]) return answers[command](args);
    if (command === "load_tab_events") return saved;
    if (command === "load_tab_events_tail") return { events: saved, hasMoreOlder: false, oldestSeq: saved[0]?.seq ?? null, ...page };
    return command.startsWith("list_") ? [] : null;
  });
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); setDraft(tabId, ""); dropTabLog(session.id, tabId); vi.unstubAllGlobals(); });

function Live({ backend }: { backend?: SessionBackend }) {
  const live = useSessionStore().sessions.find((candidate) => candidate.id === session.id)!;
  return <TooltipProvider><TabView session={live} tab={live.tabs[0]} active backend={backend} /></TooltipProvider>;
}
async function open(status: TabEntry["status"] = "idle", backend?: SessionBackend) {
  upsertSession({ ...session, tabs: [{ ...session.tabs[0], status }] });
  const { container } = render(<Live backend={backend} />);
  return waitFor(() => {
    const composer = container.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
    expect(composer).toBeTruthy();
    return composer!;
  });
}
const type = (composer: HTMLTextAreaElement, text: string) => fireEvent.change(composer, { target: { value: text } });
const send = async (composer: HTMLTextAreaElement, text: string) => {
  type(composer, text);
  await act(async () => { fireEvent.keyDown(composer, { key: "Enter" }); });
};

// ---- feedback on a plan

const planAsked = () => event(2, { type: "permission_requested", requestId: "plan", toolUseId: "tool", toolName: "ExitPlanMode", input: { plan: "# Plan\n\n- Step" }, options: [
  { id: "allow", label: "Allow once", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" },
] });

it("gives feedback on a plan back when it could not be delivered", async () => {
  saved = [event(1, { type: "user_message", text: "Plan it", queued: false }), planAsked()];
  answers.respond_permission = fails("the runtime is not connected");
  const composer = await open("waiting");
  await screen.findByTestId("plan-card");
  await send(composer, "use another database");
  await waitFor(() => expect(draft()).toBe("use another database"));
  expect(calls("respond_permission")).toMatchObject([{ requestId: "plan", optionId: "deny", message: "use another database" }]);
  expect(calls("send_message")).toEqual([]);
  expect(document.body.textContent).toContain("Couldn’t send your feedback on the plan");
});

it("gives feedback on a plan back when the plan was answered elsewhere first", async () => {
  saved = [event(1, { type: "user_message", text: "Plan it", queued: false }), planAsked()];
  answers.respond_permission = fails("that request is no longer open");
  const composer = await open("waiting");
  await screen.findByTestId("plan-card");
  await send(composer, "use another database");
  await waitFor(() => expect(draft()).toBe("use another database"));
  expect(document.body.textContent).toContain("This plan was already answered");
});

it("sends feedback on a plan once and empties the composer when it arrives", async () => {
  saved = [event(1, { type: "user_message", text: "Plan it", queued: false }), planAsked()];
  const composer = await open("waiting");
  await screen.findByTestId("plan-card");
  await send(composer, "use another database");
  await waitFor(() => expect(calls("respond_permission")).toHaveLength(1));
  expect(draft()).toBe("");
});

// ---- editing a message

const turn = (prompt: object = {}) => [
  event(1, { type: "user_message", text: "Old prompt", queued: false, ...prompt }),
  event(2, { type: "turn_started" }),
  event(3, { type: "assistant_text", text: "Old reply" }),
  event(4, { type: "turn_completed", status: "ok", finalText: "Old reply" }),
];
const preview = (files: object[] = []) => ({ canRevertFiles: true, unavailableReason: null, files, overlap: [], overlapToken: null, isRunning: false, rewindStrategy: "nativeJsonl" });
async function edit(text: string) {
  fireEvent.click(await screen.findByTestId("prompt-edit-resend"));
  fireEvent.change(screen.getByTestId("inline-edit-textarea"), { target: { value: text } });
  await act(async () => { fireEvent.click(screen.getByTestId("inline-edit-save")); });
}

it("puts an edited message into the composer when it could not be sent after the chat went back", async () => {
  saved = turn();
  answers.preview_reset_chat = () => preview();
  answers.reset_chat = () => { saved = []; return null; };
  answers.send_message = fails("the agent did not start");
  await open();
  setDraft(tabId, "typed since");
  await edit("Better prompt");
  await waitFor(() => expect(draft()).toBe("Better prompt\n\ntyped since"));
  expect(calls("send_message")).toHaveLength(1);
  expect(document.body.textContent).toContain("Couldn’t send the edited message");
});

it("does the same after the dialog was confirmed, whatever the composer holds", async () => {
  saved = turn();
  answers.preview_reset_chat = () => preview([{ path: "a.txt", status: "modified", additions: 1, deletions: 0 }]);
  answers.reset_chat = () => { saved = []; return null; };
  answers.send_message = fails("the agent did not start");
  await open();
  setDraft(tabId, "typed since");
  await edit("Better prompt");
  const confirm = await screen.findByTestId("reset-confirm-button");
  await act(async () => { fireEvent.click(confirm); });
  await waitFor(() => expect(draft()).toBe("Better prompt\n\ntyped since"));
});

it("refuses an edit before the chat goes back when a picture of the message cannot be read", async () => {
  saved = turn({ images: [{ url: "/tmp/shot.png", name: "shot.png" }] });
  answers.preview_reset_chat = () => preview();
  answers.read_image = fails("no such file");
  await open();
  await edit("Better prompt");
  await waitFor(() => expect(screen.getByTestId("inline-edit-error").textContent).toContain("Couldn’t read “shot.png”"));
  expect(calls("reset_chat")).toEqual([]);
  expect(calls("send_message")).toEqual([]);
  expect((screen.getByTestId("inline-edit-textarea") as HTMLTextAreaElement).value).toBe("Better prompt");
});

it("refuses an edit on another computer before the chat goes back when the message has attachments", async () => {
  saved = turn({ images: [{ url: "/remote/shot.png", name: "shot.png" }] });
  const local = localSessionBackend(session.id);
  const reset = vi.fn(async () => null);
  const remoteSend = vi.fn(async () => ({ queued: false, events: [] }));
  await open("idle", { ...local, kind: "cloud", key: `cloud:o:w:${session.id}`, caps: { ...local.caps, local: false, recovery: false }, send: remoteSend,
    turns: { checkpoints: local.turns!.checkpoints, reset, fork: vi.fn() } } as unknown as SessionBackend);
  await edit("Better prompt");
  await waitFor(() => expect(screen.getByTestId("inline-edit-error").textContent).toContain("This message had attachments"));
  expect(reset).not.toHaveBeenCalled();
  expect(remoteSend).not.toHaveBeenCalled();
});

// ---- the held queue

const queue = (text: string) => ({ items: [{ id: "h1", text, images: [] }], paused: false, sending: null, next: null, error: null });

it("keeps the held messages when a later history page no longer reaches the change that holds them", async () => {
  saved = [event(1, { type: "user_message", text: "Go", queued: false }), event(2, { type: "held_queue", queue: queue("then update the docs") })];
  await open("in_progress");
  expect(await screen.findByText("then update the docs")).toBeTruthy();
  // The computer slept: the newest page starts after it.
  saved = Array.from({ length: 5 }, (_, at) => event(700 + at, { type: "assistant_text", text: `step ${at}` }));
  page = { hasMoreOlder: true, held: { seq: 704, held: queue("then update the docs") } };
  answers.list_sessions = () => [{ ...session, tabs: [{ ...session.tabs[0], status: "in_progress" }] }];
  await act(async () => { await reconcileAgentEvents(); });
  await screen.findByText("step 4");
  expect(screen.getByText("then update the docs")).toBeTruthy();
  // What happens to the queue from then on is heard as before.
  await act(async () => applyEvent(event(705, { type: "held_queue", queue: { ...queue(""), items: [] } })));
  await waitFor(() => expect(screen.queryByText("then update the docs")).toBeNull());
});

// ---- commands with words after them

it("sends the words after /plan once the mode is on", async () => {
  mocks.ptyFirst = true;
  const composer = await open();
  await send(composer, "/plan add rate limiting");
  await waitFor(() => expect(calls("send_message")).toMatchObject([{ text: "add rate limiting" }]));
  const order = mocks.invoke.mock.calls.map(([name]) => name).filter((name) => name === "set_tab_permission_mode" || name === "send_message");
  expect(order).toEqual(["set_tab_permission_mode", "send_message"]);
  expect(draft()).toBe("");
});

it("gives the words after /plan back when the mode could not be set, and sends nothing", async () => {
  answers.set_tab_permission_mode = fails("the agent is busy");
  mocks.ptyFirst = true;
  const composer = await open();
  await send(composer, "/plan add rate limiting");
  await waitFor(() => expect(draft()).toBe("/plan add rate limiting"));
  expect(calls("send_message")).toEqual([]);
});

it("sends the words after /restart once the agent is up again, and keeps what is typed meanwhile", async () => {
  let up!: () => void;
  mocks.startTabAgent.mockImplementation(() => new Promise<void>((resolve) => { up = resolve; }));
  mocks.ptyFirst = true;
  const composer = await open();
  await send(composer, "/restart run the tests");
  await waitFor(() => expect(up).toBeTypeOf("function"));
  expect(calls("send_message")).toEqual([]);
  type(composer, "and then the docs");
  await act(async () => up());
  await waitFor(() => expect(calls("send_message")).toMatchObject([{ text: "run the tests" }]));
  expect(draft()).toBe("and then the docs");
});

it("keeps what is typed while /restart runs", async () => {
  let up!: () => void;
  mocks.startTabAgent.mockImplementation(() => new Promise<void>((resolve) => { up = resolve; }));
  mocks.ptyFirst = true;
  const composer = await open();
  // With the button: Enter would pick the command from the menu, which empties the box by itself.
  type(composer, "/restart");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Send" })); });
  await waitFor(() => expect(up).toBeTypeOf("function"));
  type(composer, "the next message");
  await act(async () => { up(); await new Promise((resolve) => setTimeout(resolve, 20)); });
  expect(draft()).toBe("the next message");
  expect(calls("send_message")).toEqual([]);
});

it("moves the words after /clear to the new tab", async () => {
  answers.add_tab = () => ({ ...session.tabs[0], id: `${tabId}-new` });
  mocks.ptyFirst = true;
  const composer = await open();
  await send(composer, "/clear start with the parser");
  await waitFor(() => expect(getDraft(`${tabId}-new`)).toBe("start with the parser"));
  expect(calls("send_message")).toEqual([]);
  setDraft(`${tabId}-new`, "");
});

it.each([
  ["/add-dir /elsewhere", "add_tab_directory"],
  ["/fast on", "set_tab_fast_mode"],
])("gives %s back when it fails", async (line, command) => {
  answers[command] = fails("it did not work");
  mocks.ptyFirst = true;
  const composer = await open();
  await send(composer, line);
  await waitFor(() => expect(calls(command)).toHaveLength(1));
  await waitFor(() => expect(draft()).toBe(line));
});

// ---- sending again

it("sends a message again once, however often the button is pressed, and lets it be tried again when that failed", async () => {
  saved = [event(1, { type: "user_message", text: "Go on", queued: false }), event(2, { type: "prompt_withdrawn", promptSeq: 1 })];
  const ends: { ok: (out: unknown) => void; no: (error: Error) => void }[] = [];
  answers.resend_message = () => new Promise((ok, no) => { ends.push({ ok, no }); });
  await open("waiting");
  const button = () => screen.getByRole("button", { name: "Send again" }) as HTMLButtonElement;
  await screen.findByRole("button", { name: "Send again" });
  await act(async () => { fireEvent.click(button()); fireEvent.click(button()); });
  await act(async () => { fireEvent.click(button()); });
  expect(calls("resend_message")).toHaveLength(1);
  await act(async () => ends[0].no(new Error("the agent did not start")));
  await waitFor(() => expect(button().disabled).toBe(false));
  await act(async () => { fireEvent.click(button()); });
  expect(calls("resend_message")).toHaveLength(2);
  await act(async () => ends[1].ok({ queued: false, events: [] }));
  await act(async () => { fireEvent.click(button()); });
  expect(calls("resend_message")).toHaveLength(2);
});

it("offers a message that is back in the message box from there only, and no more once it went", async () => {
  saved = [event(1, { type: "user_message", text: "Go on", queued: false }), event(2, { type: "prompt_withdrawn", promptSeq: 1 })];
  await open("waiting");
  await screen.findByRole("button", { name: "Send again" });
  act(() => { setDraft(tabId, "Go on\n\nand the docs"); });
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  // Thrown away, the chat is the one place left to send it from.
  act(() => { setDraft(tabId, ""); });
  expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();
  await act(async () => applyEvent(event(3, { type: "user_message", text: "Go on", queued: false })));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Send again" })).toBeNull());
});

it("does not offer a message again that went again, when the chat is drawn anew", async () => {
  // As the runtime records it: the first message is the second one.
  saved = [
    event(1, { type: "user_message", text: "Go on", queued: false }), event(2, { type: "prompt_withdrawn", promptSeq: 1 }),
    event(3, { type: "user_message", text: "Go on", queued: false }), event(4, { type: "prompt_joined", promptSeq: 1, intoSeq: 3 }),
  ];
  await open("in_progress");
  await waitFor(() => expect(screen.getAllByTestId("reader-message")).toHaveLength(1));
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
});

// ---- two requests on screen

it("does not answer the second of two requests with the key press meant for the first", async () => {
  const ask = (seq: number, command: string) => event(seq, { type: "permission_requested", requestId: `r${seq}`, toolUseId: `t${seq}`, toolName: "Bash", input: { command }, options: [
    { id: "allow", label: "Allow once", kind: "allow_once" }, { id: "allow_session", label: "Allow for this session", kind: "allow_always" }, { id: "deny", label: "Deny", kind: "deny" },
  ] });
  saved = [event(1, { type: "user_message", text: "Go on", queued: false }), ask(2, "ls"), ask(3, "rm -rf build")];
  const start = performance.now();
  const clock = vi.spyOn(performance, "now").mockReturnValue(start);
  try {
    await open("waiting");
    await waitFor(() => expect(document.querySelectorAll("[data-ask-card]")).toHaveLength(2));
    const press = () => act(async () => { fireEvent.keyDown(window, { key: "Enter", ctrlKey: true }); });
    // Both have been read for long enough.
    clock.mockReturnValue(start + 5000);
    await press();
    expect(calls("respond_permission")).toHaveLength(1);
    const first = calls("respond_permission")[0].requestId;
    await act(async () => applyEvent(event(4, { type: "permission_decided", requestId: first as string, allowed: true, label: "Allowed", automatic: false })));
    await press();
    expect(calls("respond_permission")).toHaveLength(1);
    clock.mockReturnValue(start + 6000);
    await press();
    expect(calls("respond_permission")).toHaveLength(2);
  } finally { clock.mockRestore(); }
});

it("says so when compacting from a failed turn does not work", async () => {
  saved = [
    event(1, { type: "user_message", text: "Go on", queued: false }),
    event(2, { type: "error", message: "prompt is too long: 210000 tokens > 200000 maximum" }),
    event(3, { type: "turn_completed", status: "error", finalText: "prompt is too long: 210000 tokens > 200000 maximum" }),
  ];
  answers.send_message = fails("the agent did not start");
  await open("completed");
  await act(async () => { fireEvent.click((await screen.findAllByRole("button", { name: /Compact/ }))[0]); });
  expect(calls("send_message")).toMatchObject([{ text: "/compact" }]);
  await waitFor(() => expect(document.body.textContent).toContain("Couldn’t compact the conversation"));
});
