import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), views: { views: {}, errors: {}, info: {}, switching: {}, waiting: {} } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => mocks.views, isPtyFirst: () => false, startTabAgent: vi.fn(), terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(), forgetTabView: vi.fn(), leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({ DictationStatus: () => null, MicButton: () => null, useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }), useDictationShortcuts: vi.fn() }));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent, dropTabLog, getTabLog, setTabStatus } from "@/lib/agentEvents";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { getSessions, upsertSession, useSessionStore } from "@/lib/sessions";

let session: SessionEntry;
let request: AgentEvent;
class QuietResizeObserver { observe() {} unobserve() {} disconnect() {} }
beforeEach(() => {
  const id = `approval-${Math.random().toString(36).slice(2)}`;
  session = { id, projectPath: "/workspace", cwd: "/workspace", title: "Approval", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `${id}-tab`, harness: "opencode", model: "default", permissionMode: "default", status: "waiting", created: "", modified: "" }] };
  request = { id: "asked", sessionId: id, tabId: session.tabs[0].id, harness: "opencode", seq: 1, ts: "2026-11-09T09:00:00Z",
    payload: { type: "permission_requested", requestId: "approval", toolUseId: "tool", toolName: "Bash", input: { command: "echo approved" }, options: [
      { id: "once", label: "Allow once", kind: "allow_once" }, { id: "reject", label: "Reject", kind: "deny" },
    ] } };
  mocks.invoke.mockReset();
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  upsertSession(session);
});
afterEach(() => { cleanup(); dropTabLog(session.id, session.tabs[0].id); vi.unstubAllGlobals(); });

it.each(["HTTP 500", "transport failure"])("lets the same desktop retry after an enqueued OpenCode reply has a %s", async (failure) => {
  // Real TabView, local backend, response cache and permission card. The IPC
  // double models the native HTTP worker: enqueue succeeds before delivery.
  // The matching Rust test exercises both failures over a real HTTP connection.
  let acknowledge!: () => void;
  let delivery!: (outcome: string) => void;
  let inFlight = false;
  const answers: unknown[] = [];
  mocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
    if (command === "load_tab_events") return Promise.resolve([request]);
    if (command !== "respond_permission") return Promise.resolve(command.startsWith("list_") ? [] : null);
    if (inFlight) return Promise.reject(new Error("The permission answer is still being delivered"));
    inFlight = true;
    answers.push(args);
    delivery = (outcome) => {
      inFlight = false;
      if (outcome === "delivered") applyEvent({ ...request, id: "decided", seq: 2, payload: {
        type: "permission_decided", requestId: "approval", allowed: false, label: "Denied", automatic: false,
      } });
    };
    return new Promise<void>((resolve) => { acknowledge = resolve; });
  });
  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
  const allow = await screen.findByRole("button", { name: /^Allow/ });
  fireEvent.click(allow);
  fireEvent.click(allow);
  expect(answers).toHaveLength(1);
  await act(async () => acknowledge());
  expect(screen.getByRole("button", { name: /^Allow/ })).toBeTruthy();
  expect(getTabLog(session.id, session.tabs[0].id).permissionResponses?.has("approval")).toBeFalsy();
  await act(async () => delivery(failure));
  expect(screen.getByRole("button", { name: /^Deny/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Deny/ }));
  expect(answers).toHaveLength(2);
  expect(answers[1]).toEqual(expect.objectContaining({ requestId: "approval", optionId: "reject" }));
  await act(async () => acknowledge());
  expect(screen.getByRole("button", { name: /^Deny/ })).toBeTruthy();
  await act(async () => delivery("delivered"));
  await waitFor(() => expect(screen.queryByRole("button", { name: /^Deny/ })).toBeNull());
  expect(getTabLog(session.id, session.tabs[0].id).events.filter(e => e.payload.type === "permission_decided")).toHaveLength(1);
});

/** The tab as the window's own list has it, so that its status changes as in the app. */
function LiveTab({ id }: { id: string }) {
  const live = useSessionStore().sessions.find((candidate) => candidate.id === id)!;
  return <TooltipProvider><TabView session={live} tab={live.tabs[0]} active /></TooltipProvider>;
}
/**
 * A tab with `status`, in which `begin` sends something by `command`. The runtime's answer is held back until `answer`,
 * so that what the agent does meanwhile (`report`) comes first.
 */
async function sendUnanswered(command: string, status: SessionEntry["tabs"][number]["status"], begin: (composer: HTMLTextAreaElement) => void, before: AgentEvent[] = []) {
  const tabId = session.tabs[0].id;
  upsertSession({ ...session, tabs: [{ ...session.tabs[0], harness: "claude", status }] });
  let seq = 0;
  const event = (payload: AgentEvent["payload"]): AgentEvent => ({ ...request, harness: "claude", id: `event-${++seq}`, seq, payload });
  const prompt = event({ type: "user_message", text: "Run the tests", queued: false });
  let resolve: ((out: { queued: boolean; events: AgentEvent[] }) => void) | undefined;
  mocks.invoke.mockImplementation((name: string) => {
    if (name === command) return new Promise((done) => { resolve = done; });
    return Promise.resolve(name.startsWith("list_") || name === "load_tab_events" ? [] : null);
  });
  const { container } = render(<LiveTab id={session.id} />);
  const composer = await waitFor(() => {
    const found = container.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
    expect(found).toBeTruthy();
    return found!;
  });
  await act(async () => before.forEach((known) => applyEvent({ ...known, ...event(known.payload) })));
  begin(composer);
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  return {
    /** The turn begins, and then the agent does this and the tab has that status. */
    report: (payload: AgentEvent["payload"], then: SessionEntry["tabs"][number]["status"]) => act(async () => {
      setTabStatus(session.id, tabId, "in_progress");
      applyEvent(prompt);
      setTabStatus(session.id, tabId, then);
      applyEvent(event(payload));
    }),
    answer: () => act(async () => resolve!({ queued: false, events: [prompt] })),
    status: () => getSessions().sessions.find((s) => s.id === session.id)!.tabs[0].status,
  };
}
const typeAndSend = (composer: HTMLTextAreaElement) => {
  fireEvent.change(composer, { target: { value: "Run the tests" } });
  fireEvent.keyDown(composer, { key: "Enter" });
};
const approvalShown = () => {
  expect(screen.getByRole("button", { name: /^Allow/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Deny/ })).toBeTruthy();
};

it("keeps an approval on screen when the agent asks before the send is answered", async () => {
  const { report, answer, status } = await sendUnanswered("send_message", "idle", typeAndSend);
  await report(request.payload, "waiting");
  approvalShown();
  await answer();
  approvalShown();
  expect(status()).toBe("waiting");
});

it("keeps a question on screen when the agent asks it before the send is answered", async () => {
  const { report, answer, status } = await sendUnanswered("send_message", "idle", typeAndSend);
  await report({ type: "questions_asked", requestId: "question", toolUseId: "tool", questions: [
    { question: "Which database?", multiSelect: false, freeText: false, options: [{ label: "Postgres" }, { label: "SQLite" }] },
  ] }, "waiting");
  expect(screen.getByText("Which database?")).toBeTruthy();
  await answer();
  expect(screen.getByText("Which database?")).toBeTruthy();
  expect(status()).toBe("waiting");
});

it("leaves a turn ended that was over before the send was answered", async () => {
  const { report, answer, status } = await sendUnanswered("send_message", "idle", typeAndSend);
  await report({ type: "turn_completed", status: "ok" } as AgentEvent["payload"], "completed");
  await answer();
  expect(status()).toBe("completed");
  expect(screen.queryByTestId("working-line")).toBeNull();
});

it("keeps an approval on screen when the agent asks before a resend is answered", async () => {
  const unsent = [{ ...request, payload: { type: "recovery", kind: "unsent" } as AgentEvent["payload"] }];
  const { report, answer, status } = await sendUnanswered("resend_unsent", "waiting", () => fireEvent.click(screen.getByRole("button", { name: "Resend last prompt" })), unsent);
  await act(async () => applyEvent({ ...request, harness: "claude", id: "resumed", seq: 3, payload: { type: "recovery", kind: null } as AgentEvent["payload"] }));
  await report(request.payload, "waiting");
  await answer();
  approvalShown();
  expect(status()).toBe("waiting");
});

it("keeps an approval on screen when the agent asks before a held message is answered", async () => {
  const { followUps } = getPrefs();
  setPrefs({ followUps: "hold" });
  try {
    const { report, answer, status } = await sendUnanswered("change_held_queue", "in_progress", typeAndSend);
    await report(request.payload, "waiting");
    await answer();
    approvalShown();
    expect(status()).toBe("waiting");
  } finally { setPrefs({ followUps }); }
});

it("shows the tab as working once the send is answered, when nothing newer was reported", async () => {
  const { answer, status } = await sendUnanswered("send_message", "idle", typeAndSend);
  await answer();
  expect(status()).toBe("in_progress");
});

it("guards plan feedback through the same request answer guard as the permission card", async () => {
  const planRequest: AgentEvent = {
    ...request,
    id: "plan-asked",
    harness: "claude",
    payload: {
      type: "permission_requested",
      requestId: "plan-1",
      toolUseId: "tool-plan",
      toolName: "ExitPlanMode",
      input: { plan: "1. Edit file" },
      options: [
        { id: "allow", label: "Approve plan", kind: "allow_once" },
        { id: "deny", label: "Reject", kind: "deny" },
      ],
    },
  };
  let finish!: () => void;
  const answers: unknown[] = [];
  mocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
    if (command === "load_tab_events") return Promise.resolve([planRequest]);
    if (command === "respond_permission") {
      answers.push(args);
      return new Promise<void>((resolve) => { finish = resolve; });
    }
    return Promise.resolve(command.startsWith("list_") ? [] : null);
  });
  upsertSession({ ...session, tabs: [{ ...session.tabs[0], harness: "claude", status: "waiting" }] });
  const { container } = render(<LiveTab id={session.id} />);
  const composer = await waitFor(() => {
    const found = container.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
    expect(found).toBeTruthy();
    return found!;
  });
  const planCard = await screen.findByTestId("plan-card");
  // Submitting feedback via the composer claims the request via giveAnswer so a simultaneous card click cannot double-send.
  fireEvent.change(composer, { target: { value: "Please keep the tests green" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  expect(answers).toHaveLength(1);
  expect(answers[0]).toEqual(expect.objectContaining({ requestId: "plan-1", optionId: "deny", message: "Please keep the tests green" }));
  const buttons = planCard.querySelectorAll("button");
  for (const btn of buttons) {
    if (!btn.disabled && /approve|implement|allow/i.test(btn.textContent ?? "")) fireEvent.click(btn);
  }
  expect(answers).toHaveLength(1);
  await act(async () => finish());
  expect(answers).toHaveLength(1);
});
