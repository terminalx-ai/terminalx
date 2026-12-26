import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import type { SessionEntry, TabStatus } from "@/types/session";

// #815: the real TabView, Chat and Composer over the local backend, for a
// native Codex tab. Only the runtime's replies are made up here.
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), views: { views: {} as Record<string, string>, errors: {}, info: {}, switching: {}, waiting: {} } }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => false, invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => mocks.views, isPtyFirst: () => false, startTabAgent: vi.fn(), terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(), forgetTabView: vi.fn(), leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ actions }: { actions?: React.ReactNode }) => <>{actions}</> }));
vi.mock("@/components/chat/Dictation", () => ({ DictationStatus: () => null, MicButton: () => null, useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }), useDictationShortcuts: vi.fn() }));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));
// jsdom has no 2D canvas: the idle raccoon's animation frame would throw after a test ends.
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonRunner: () => null, RaccoonScene: () => null }));

import { TabView } from "./TabView";
import { ConfirmDialogHost } from "@/components/ui/ConfirmDialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getSessionStore, upsertSession, useSessionStore } from "@/lib/sessions";
import { applyEvent, dropTabLog, mergeTabEvents, reconcileAgentEvents, setTabStatus } from "@/lib/agentEvents";
import { localSessionBackend, type SessionBackend } from "@/lib/sessionBackend";
import { BUSY_NOTICE } from "@/lib/recovery";
import type { UiReport } from "@/lib/recoveryReports";

/** What native Codex says when a message arrives while its turn runs (`session_codex_stdio.rs`). */
const BUSY = "Codex is still working on this turn, so this message was not sent. Send it when the turn ends, or interrupt the turn first.";

/** What the runtime says when the folder holds other code by now, in its own words: they are known here by how they begin. */
const stillAtWork = () => /STILL_AT_WORK: &str = "([^"]+)"/.exec(readFileSync("src-tauri/src/outside_code.rs", "utf8"))![1];

let session: SessionEntry;
let seq: number;
let refuse: string | null;
let queueSends: boolean;
let stopping: { resolve: () => void } | null;
let reports: UiReport[];

function Tab({ active = true }: { active?: boolean }) {
  const current = useSessionStore().sessions.find((s) => s.id === session.id)!;
  return <TooltipProvider><TabView session={current} tab={current.tabs[0]} active={active} /></TooltipProvider>;
}

const field = () => document.querySelector("textarea") as HTMLTextAreaElement;
const tab = () => session.tabs[0].id;
const status = () => getSessionStore().sessions.find((s) => s.id === session.id)!.tabs[0].status;
const event = (payload: Payload): AgentEvent => ({ id: `e${++seq}`, seq, sessionId: session.id, tabId: tab(), harness: "codex", ts: new Date().toISOString(), payload });
const emit = (payload: Payload) => act(() => applyEvent(event(payload)));
const showStatus = (next: TabStatus) => act(() => setTabStatus(session.id, tab(), next));
const banner = () => screen.queryByRole("region", { name: "Session recovery" });
/** What was shown on `surface`: its exposures, not the actions pressed there. */
const of = (surface: UiReport["surface"]) => reports.filter((report) => report.kind === "exposure" && report.surface === surface);
const send = (text: string) => {
  fireEvent.change(field(), { target: { value: text } });
  fireEvent.keyDown(field(), { key: "Enter" });
};

beforeEach(() => {
  const id = `incidents-${Math.random().toString(36).slice(2)}`;
  session = { id, projectPath: "/workspace", cwd: "/workspace", title: "Incident test", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `${id}-tab`, harness: "codex", transport: "experimentalCodexStdio", model: "gpt-6-astra", permissionMode: "default", status: "in_progress", created: "", modified: "" }] };
  seq = 0;
  refuse = null;
  queueSends = false;
  stopping = null;
  reports = [];
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "load_tab_events") return [];
    if (command === "report_recovery_ui") {
      reports.push((args as { report: UiReport }).report);
      return null;
    }
    if (command === "stop_tab") {
      return new Promise<void>((resolve) => {
        stopping = { resolve: () => {
          applyEvent(event({ type: "recovery", kind: null }));
          setTabStatus(session.id, tab(), "idle");
          resolve();
        } };
      });
    }
    if (command === "send_message") {
      if (refuse) throw refuse;
      // As the runtime does for a prompt that starts a turn.
      setTabStatus(session.id, tab(), "in_progress");
      return { queued: queueSends, events: [event({ type: "user_message", text: String(args!.text), queued: queueSends })] };
    }
    return command.startsWith("list_") ? [] : null;
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
  upsertSession(session);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("native Codex follow-ups (#866)", () => {
  it("shows a follow-up as queued until acknowledgement moves it into its own turn", async () => {
    render(<Tab />);
    queueSends = true;
    send("Please also check the remaining tasks");
    await waitFor(() => expect(screen.getByTestId("queued-message").textContent).toContain("Queued"));
    expect(field().value).toBe("");
    expect(banner()).toBeNull();
    const promptSeq = seq;
    emit({ type: "turn_completed", status: "ok", authFailed: false });
    expect(screen.getByTestId("queued-message")).toBeTruthy();
    emit({ type: "prompt_absorbed", promptSeq });
    emit({ type: "turn_started", promptSeq });
    await waitFor(() => expect(screen.queryByTestId("queued-message")).toBeNull());
    expect(screen.getAllByText("Please also check the remaining tasks")).toHaveLength(1);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "send_message")).toHaveLength(1);
  });

  it("preserves an unacknowledged follow-up without offering a blind resend", async () => {
    render(<Tab />);
    queueSends = true;
    send("Keep this follow-up");
    await waitFor(() => expect(screen.getByTestId("queued-message")).toBeTruthy());
    emit({ type: "prompt_withdrawn", promptSeq: seq, unconfirmed: true });
    await waitFor(() => expect(screen.getByTestId("prompt-withdrawn").textContent).toContain("Delivery was not confirmed"));
    expect(screen.getByText("Keep this follow-up")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.queryByText("Queued")).toBeNull();
  });
});

describe("a send native Codex refuses while it works (#815)", () => {
  it("keeps an overflowed message in the composer without changing the running turn", async () => {
    render(<Tab />);
    refuse = "Codex's follow-up queue is full. Wait for a message to be delivered before sending again.";
    send("The thirty-third follow-up");
    await waitFor(() => expect(field().value).toBe("The thirty-third follow-up"));
    expect(banner()).toBeNull();
    expect(status()).toBe("in_progress");
    expect(screen.getByText(/follow-up queue is full/)).toBeTruthy();
    expect(of("banner")).toEqual([]);
  });

  it("says plainly that /clear is not something native Codex can do, with the tab idle (#1498)", async () => {
    render(<Tab />);
    showStatus("completed");
    refuse = "Native Codex can't clear its conversation, so /clear was not sent. Open a new Codex tab to start fresh.";
    send("/clear");
    await waitFor(() => expect(field().value).toBe("/clear"));
    expect(screen.getByText(refuse)).toBeTruthy();
    // A refused request: no warning, no Needs you, no agent error.
    expect(banner()).toBeNull();
    expect(screen.queryByText("The agent encountered an error. Review the conversation before continuing.")).toBeNull();
    expect(status()).toBe("completed");
    expect(of("banner")).toEqual([]);
  });

  it("says why a message waits for the agent to be stopped, and not that the agent failed", async () => {
    render(<Tab />);
    showStatus("completed");
    refuse = stillAtWork();
    expect(refuse).toContain("Stop the agent, then send the message again.");
    send("Go on");
    await waitFor(() => expect(field().value).toBe("Go on"));
    expect(screen.getByText(refuse)).toBeTruthy();
    expect(banner()).toBeNull();
    expect(screen.queryByText("The agent encountered an error. Review the conversation before continuing.")).toBeNull();
    expect(status()).toBe("completed");
    expect(of("banner")).toEqual([]);
  });

  it.each(["Continue here", "Retry safely"])("says so too where %s is refused with no turn running, until the agent is stopped", async (name) => {
    render(<Tab />);
    emit({ type: "recovery", kind: "failed" });
    showStatus("completed");
    refuse = stillAtWork();
    fireEvent.click(await screen.findByRole("button", { name }));
    if (name === "Retry safely") {
      // It stops the agent first, and is refused after that.
      await waitFor(() => expect(stopping).not.toBeNull());
      await act(async () => stopping!.resolve());
      stopping = null;
    }
    await screen.findByText(refuse);
    // Still there once everything has settled, with no turn running.
    await act(async () => {});
    expect(screen.getByText(refuse)).toBeTruthy();
    expect(["completed", "idle"]).toContain(status());

    const sentence = refuse;
    refuse = null;
    emit({ type: "recovery", kind: "failed" });
    fireEvent.click(within(banner()!).getByRole("button", { name: "Stop session" }));
    await waitFor(() => expect(stopping).not.toBeNull());
    await act(async () => stopping!.resolve());
    await waitFor(() => expect(screen.queryByText(sentence)).toBeNull());
  });

  it.each(["the chat box", "a button", "the goal"])("offers the Stop it asks for, though the turn has ended, where %s was refused", async (where) => {
    render(<><Tab /><ConfirmDialogHost /></>);
    showStatus("completed");
    // With no turn running, nothing else here stops the agent.
    expect(screen.queryByRole("button", { name: /^Stop/ })).toBeNull();
    refuse = stillAtWork();
    if (where === "the chat box") send("Go on");
    if (where === "a button") {
      emit({ type: "recovery", kind: "failed" });
      showStatus("completed");
      fireEvent.click(await screen.findByRole("button", { name: "Continue here" }));
    }
    if (where === "the goal") {
      emit({ type: "goal_updated", goal: { objective: "Finish the review", status: "active", tokenBudget: null, tokensUsed: 250 } });
      fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    }
    const words = await screen.findByText(refuse);
    const press = () => fireEvent.click(within(words.parentElement!).getByRole("button", { name: "Stop session" }));

    press();
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Stop this session?" })).getByRole("button", { name: "Cancel" }));
    await act(async () => {});
    expect(stopping).toBeNull();
    expect(screen.getByText(refuse)).toBeTruthy();

    press();
    fireEvent.click(within(await screen.findByRole("alertdialog", { name: "Stop this session?" })).getByRole("button", { name: "Stop session" }));
    await waitFor(() => expect(stopping).not.toBeNull());
    await act(async () => stopping!.resolve());
    await waitFor(() => expect(screen.queryByText(stillAtWork())).toBeNull());
    if (where !== "the chat box") return;
    // The message is still in the box, and goes now.
    expect(field().value).toBe("Go on");
    refuse = null;
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(field().value).toBe(""));
    expect(status()).toBe("in_progress");
  });

  it("offers no Stop beside any other notice", async () => {
    render(<Tab />);
    refuse = BUSY;
    send("Go on");
    const words = await screen.findByText(BUSY_NOTICE);
    expect(within(words.parentElement!).queryByRole("button", { name: "Stop session" })).toBeNull();
  });

  it("puts another reason in the place of that sentence when the next press fails for one", async () => {
    render(<Tab />);
    emit({ type: "recovery", kind: "failed" });
    showStatus("completed");
    const sentence = stillAtWork();
    refuse = sentence;
    fireEvent.click(await screen.findByRole("button", { name: "Continue here" }));
    await screen.findByText(sentence);
    refuse = "Codex connection timed out";
    fireEvent.click(screen.getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(screen.queryByText(sentence)).toBeNull());
  });

  it("says it where the goal's Pause is refused, and not only that the goal could not be updated", async () => {
    render(<Tab />);
    showStatus("completed");
    emit({ type: "goal_updated", goal: { objective: "Finish the review", status: "active", tokenBudget: null, tokensUsed: 250 } });
    refuse = stillAtWork();
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await screen.findByText(refuse);
    expect(screen.queryByText("Couldn’t update the goal. Try again.")).toBeNull();
  });

  it("keeps the message and leaves the running turn as it was", async () => {
    render(<Tab />);
    refuse = BUSY;
    send("Also check the docs");
    await waitFor(() => expect(field().value).toBe("Also check the docs"));
    expect(screen.getByText(BUSY_NOTICE)).toBeTruthy();
    // No warning, no Needs attention, no error row: the turn is still working.
    expect(banner()).toBeNull();
    expect(screen.queryByText("The agent encountered an error. Review the conversation before continuing.")).toBeNull();
    expect(status()).toBe("in_progress");
    await waitFor(() => expect(of("composer_notice").map((r) => [r.phase, r.reason])).toEqual([["shown", null]]));
    expect(of("banner")).toEqual([]);

    // Once the turn it met has ended, the message is just unsent: the notice goes.
    showStatus("completed");
    await waitFor(() => expect(screen.queryByText(BUSY_NOTICE)).toBeNull());
    expect(of("composer_notice").map((r) => [r.phase, r.hideReason])).toEqual([["shown", undefined], ["hidden", "cleared"]]);
    expect(field().value).toBe("Also check the docs");
    // And it goes as an ordinary send.
    refuse = null;
    send("Also check the docs");
    await waitFor(() => expect(mocks.invoke.mock.calls.filter(([command]) => command === "send_message")).toHaveLength(2));
    expect(field().value).toBe("");
  });

  it("still raises a genuine failure of the send", async () => {
    render(<Tab />);
    refuse = "network disconnected";
    send("Run the tests");
    emit({ type: "recovery", kind: "disconnected" });
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(status()).toBe("waiting");
    expect(field().value).toBe("Run the tests");
    await waitFor(() => expect(of("banner").map((r) => [r.phase, r.reason, r.placement])).toEqual([["shown", "disconnected", "composer"]]));
  });

  it.each(["chat", "terminal"])("takes a send error down in %s when the agent resumes", async (mode) => {
    const view = render(<Tab />);
    refuse = "agent error";
    send("Check the remaining tasks");
    emit({ type: "recovery", kind: "failed" });
    await waitFor(() => expect(banner()).toBeTruthy());
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(screen.getAllByText(message)).toHaveLength(1);
    mocks.views.views[tab()] = mode;
    view.rerender(<Tab />);
    expect(within(banner()!).getByText(message)).toBeTruthy();
    emit({ type: "recovery", kind: null });
    emit({ type: "reasoning", text: "Checking the remaining tasks." });
    showStatus("in_progress");
    await waitFor(() => expect(banner()).toBeNull());
    expect(screen.queryByText(message)).toBeNull();
    mocks.views.views[tab()] = "chat";
    view.rerender(<Tab />);
    expect(field().value).toBe("Check the remaining tasks");
  });

  it("clears a window-only send error on live progress even after switching away", async () => {
    const view = render(<Tab />);
    refuse = "agent error";
    send("Check the remaining tasks");
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(await screen.findByText(message)).toBeTruthy();
    expect(banner()).toBeNull();
    expect(status()).toBe("in_progress");
    view.unmount();
    emit({ type: "model_request_started" });
    render(<Tab />);
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    expect(banner()).toBeNull();
    expect(field().value).toBe("Check the remaining tasks");
  });

  it("keeps an unsent follow-up out of the successful turn's recovery", async () => {
    render(<Tab />);
    emit({ type: "assistant_text", text: "The work is done." });
    refuse = "agent error";
    send("A separate follow-up");
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(await screen.findByText(message)).toBeTruthy();
    emit({ type: "turn_completed", status: "ok", authFailed: false });
    showStatus("completed");
    expect(banner()).toBeNull();
    expect(screen.queryByText(message)).toBeNull();
    expect(field().value).toBe("A separate follow-up");
  });

  it("retires a send error while unmounted, even after the log is evicted", async () => {
    const view = render(<Tab />);
    refuse = "agent error";
    send("Keep my draft");
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(await screen.findByText(message)).toBeTruthy();
    view.unmount();
    const resumed = event({ type: "reasoning", text: "Continuing the work." });
    act(() => applyEvent(resumed));
    showStatus("completed");
    act(() => dropTabLog(session.id, tab()));
    act(() => mergeTabEvents(session.id, tab(), [resumed]));
    render(<Tab />);
    expect(screen.queryByText(message)).toBeNull();
    expect(banner()).toBeNull();
    expect(field().value).toBe("Keep my draft");
  });

  it("shows only the inline failure card in chat for a settled failed turn, and keeps the recovery banner in terminal view", async () => {
    const view = render(<Tab />);
    const message = "The agent encountered an error. Review the conversation before continuing.";
    emit({ type: "user_message", text: "Run the tests", queued: false });
    emit({ type: "error", message, fatal: true });
    emit({ type: "recovery", kind: "failed" });
    emit({ type: "turn_completed", status: "error", finalText: message, authFailed: false });
    expect(await screen.findByTestId("turn-failure")).toBeTruthy();
    expect(banner()).toBeNull();
    expect(screen.getAllByText(message)).toHaveLength(1);
    mocks.views.views[tab()] = "terminal";
    view.rerender(<Tab />);
    expect(within(banner()!).getByText(message)).toBeTruthy();
    expect(within(banner()!).getByRole("button", { name: "Retry safely" })).toBeTruthy();
  });

  it("keeps the recovery banner in chat for specialized recoveries like capacity even after a failed turn", async () => {
    render(<Tab />);
    const message = "The provider is at capacity. Retry or choose another available model.";
    emit({ type: "user_message", text: "Run the tests", queued: false });
    emit({ type: "recovery", kind: "capacity" });
    emit({ type: "turn_completed", status: "error", finalText: message, authFailed: false });
    expect(await screen.findByTestId("turn-failure")).toBeTruthy();
    expect(within(banner()!).getByRole("button", { name: "Retry safely" })).toBeTruthy();
  });

  it("tells the terminal user when Stop session fails while the agent is running", async () => {
    const other = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "stop_tab" ? Promise.reject("connection timed out") : other(cmd, args));
    mocks.views.views[tab()] = "terminal";
    render(<Tab />);
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/stop/i);
    expect(status()).toBe("in_progress");
    expect(banner()).toBeNull();
  });

  it("shows an open turn's disconnect sentence once in chat", async () => {
    render(<Tab />);
    const message = "The connection was lost. The process outcome is unknown.";
    emit({ type: "user_message", text: "Check the results", queued: false });
    emit({ type: "recovery", kind: "disconnected" });
    emit({ type: "error", message, fatal: false });
    await waitFor(() => expect(screen.getAllByText(message)).toHaveLength(1));
    expect(within(banner()!).getByRole("button", { name: "Retry safely" })).toBeTruthy();
  });

  it("retires a failed send when reconciliation supplies the missed progress", async () => {
    render(<Tab />);
    const earlier = event({ type: "assistant_text", text: "Starting the check." });
    act(() => applyEvent(earlier));
    refuse = "agent error";
    send("Keep this follow-up");
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(await screen.findByText(message)).toBeTruthy();
    act(() => mergeTabEvents(session.id, tab(), [earlier]));
    expect(screen.getByText(message)).toBeTruthy();
    act(() => mergeTabEvents(session.id, tab(), [
      event({ type: "reasoning", text: "Finishing the check." }),
      event({ type: "turn_completed", status: "ok", authFailed: false }),
    ]));
    showStatus("completed");
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    expect(banner()).toBeNull();
    expect(field().value).toBe("Keep this follow-up");
  });

  it("keeps a late Stop refusal out of a successful turn's recovery", async () => {
    const other = mocks.invoke.getMockImplementation()!;
    let rejectStop!: (reason: string) => void;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "stop_tab" ? new Promise<void>((_, reject) => { rejectStop = reject; }) : other(cmd, args));
    mocks.views.views[tab()] = "terminal";
    render(<Tab />);
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    emit({ type: "turn_completed", status: "ok", authFailed: false });
    showStatus("completed");
    await act(async () => rejectStop("connection timed out"));
    expect(status()).toBe("completed");
    expect(banner()).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry safely" })).toBeNull();
  });

  it("keeps Working when an earlier recovery arrives after its clear", () => {
    render(<Tab />);
    const late = event({ type: "recovery", kind: "failed" });
    emit({ type: "recovery", kind: null });
    act(() => applyEvent(late));
    expect(status()).toBe("in_progress");
    expect(banner()).toBeNull();
  });

  it("shows a compact inline Retry row (not the generic agent error banner) when load_tab_events fails on a working tab", async () => {
    let reads = 0;
    const other = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "load_tab_events" && ++reads === 1) return Promise.reject(new Error("transient read failure"));
      return other(cmd, args);
    });
    render(<Tab />);
    const inline = await screen.findByTestId("chat-load-error-inline");
    expect(inline.textContent).toContain("Couldn't load earlier messages.");
    expect(inline.textContent).toContain("transient read failure");
    expect(screen.queryByText("The agent encountered an error. Review the conversation before continuing.")).toBeNull();
    expect(banner()).toBeNull();
    expect(status()).toBe("in_progress");

    fireEvent.click(within(inline).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByTestId("chat-load-error-inline")).toBeNull());
    expect(reads).toBe(2);
  });

  it("reports a failed interrupt on a working tab with its own message (not generic agent error), keeps it across task-list changes, and allows dismissing it", async () => {
    const other = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) =>
      cmd === "interrupt_turn" ? Promise.reject(new Error("transport refused interrupt")) : other(cmd, args));
    render(<Tab />);
    // Clear the returned draft so Stop is visible, then trigger a failed Stop on a read-only cloud tab.
    fireEvent.change(field(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("Couldn’t interrupt the turn. Try again.")).toBeTruthy();
    expect(screen.queryByText("The agent encountered an error. Review the conversation before continuing.")).toBeNull();

    // An unrelated background-task list change must NOT hide the failed interrupt notice.
    emit({ type: "background_tasks_changed", tasks: [{ id: "bg-1", label: "Scenario 5", kind: "background" }] });
    expect(screen.getByText("Couldn’t interrupt the turn. Try again.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(screen.queryByText("Couldn’t interrupt the turn. Try again.")).toBeNull());
    expect(status()).toBe("in_progress");
  });

  it("clears a stale local composer error when a tab transitions into Working (e.g. swarm wake)", async () => {
    render(<Tab />);
    showStatus("completed");
    refuse = "agent error";
    send("Check status");
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(await screen.findByText(message)).toBeTruthy();

    showStatus("in_progress");
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
  });

  it("dismisses a late-delivery notice when clicking Dismiss notice", async () => {
    let resolveSend!: (out: { queued: boolean; events: AgentEvent[] }) => void;
    const other = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "send_message") {
        return new Promise((resolve) => { resolveSend = resolve; });
      }
      return other(cmd, args);
    });
    render(<Tab />);
    showStatus("completed");
    send("Deploy branch");
    fireEvent.click(await screen.findByTestId("sending-cancel"));
    await act(async () => resolveSend({ queued: false, events: [event({ type: "user_message", text: "Deploy branch", queued: false })] }));
    expect(await screen.findByText(/already reached the agent/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(screen.queryByText(/already reached the agent/i)).toBeNull());
  });

  it("keeps cloud commandError notices across live progress and preserves notice precedence over readOnlyReason", async () => {
    const base = localSessionBackend(session.id);
    const cloudSend = vi.fn().mockRejectedValue(new Error("Connect to this workspace once"));
    const cloudStop = vi.fn().mockRejectedValue(new Error("stop_failed"));
    const remote: SessionBackend = {
      ...base,
      kind: "cloud",
      key: "cloud:org-1:ws-1",
      caps: { ...base.caps, local: false, recovery: false, interrupt: false },
      changeHeldQueue: undefined,
      openTab: () => undefined,
      send: cloudSend,
      stop: cloudStop,
    };
    function RemoteTab({ backend }: { backend: SessionBackend }) {
      const current = useSessionStore().sessions.find((s) => s.id === session.id)!;
      return <TooltipProvider><TabView session={current} tab={current.tabs[0]} active backend={backend} /></TooltipProvider>;
    }

    const view = render(<RemoteTab backend={remote} />);
    send("Please do X");
    const errText = await screen.findByText(/Could not queue the command \(Connect to this workspace once\)/);
    expect(errText).toBeTruthy();

    // Streaming delta and waiting -> in_progress must NOT hide a specific cloud commandError.
    emit({ type: "delta", delta: "text_delta", block: { messageId: "m1", index: 0 }, text: "working..." });
    showStatus("in_progress");
    expect(screen.getByText(/Could not queue the command \(Connect to this workspace once\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(screen.queryByText(/Could not queue the command/)).toBeNull());

    // On a read-only cloud tab, an action error still takes precedence over readOnlyReason, and dismissing reveals readOnlyReason (without a dismiss button).
    const readOnlyRemote: SessionBackend = { ...remote, readOnlyReason: "View only on this workspace." };
    view.rerender(<RemoteTab backend={readOnlyRemote} />);
    expect(screen.getByText("View only on this workspace.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss notice" })).toBeNull();
    // Clear the returned draft so Stop is visible, then trigger a failed Stop on a read-only cloud tab.
    fireEvent.change(field(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(await screen.findByText(/Could not queue the command \(stop_failed\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    await waitFor(() => expect(screen.getByText("View only on this workspace.")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Dismiss notice" })).toBeNull();
  });

  it("clamps unpersisted delta progress seq on local_runtime_reattached so post-restart progress retires new errors", async () => {
    const other = mocks.invoke.getMockImplementation()!;
    const persisted = [event({ type: "assistant_text", text: "Persisted reply." })];
    mocks.invoke.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "load_tab_events") return Promise.resolve(persisted);
      if (cmd === "list_sessions") return Promise.resolve([session]);
      return other(cmd, args);
    });
    render(<Tab />);
    // Unpersisted delta jumps seq to 500 in memory.
    act(() => applyEvent({ ...event({ type: "delta", delta: "text_delta", block: { messageId: "m1", index: 0 }, text: "hi" }), seq: 500 }));
    await act(async () => reconcileAgentEvents({ runtimeRestarted: true }));
    // After runtime restart, new error is captured at persisted seq (1), so seq 4 retires it.
    refuse = "agent error";
    send("Retry after restart");
    const message = "The agent encountered an error. Review the conversation before continuing.";
    expect(await screen.findByText(message)).toBeTruthy();
    act(() => applyEvent({ ...event({ type: "reasoning", text: "Back online" }), seq: 4 }));
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
  });
});

describe("what of a warning was seen, and what was pressed (#815)", () => {
  const failed = () => {
    emit({ type: "recovery", kind: "failed" });
    showStatus("waiting");
  };

  it("says nothing of a tab mounted in the background, and tells hiding and resurfacing by the tab in front", async () => {
    const view = render(<Tab active={false} />);
    failed();
    view.rerender(<Tab active={false} />);
    await act(async () => {});
    expect(reports).toEqual([]);
    view.rerender(<Tab active />);
    await waitFor(() => expect(of("banner")).toHaveLength(1));
    // Drawn again with nothing changed: no second showing.
    view.rerender(<Tab active />);
    emit({ type: "status", text: "still here" });
    expect(of("banner")).toHaveLength(1);
    view.rerender(<Tab active={false} />);
    view.rerender(<Tab active />);
    await waitFor(() => expect(of("banner")).toHaveLength(3));
    expect(of("banner").map((r) => [r.phase, r.hideReason, r.reason, r.activeTab])).toEqual([
      // Hidden by the tab going behind another: said as the tab is then, not in front.
      ["shown", undefined, "failed", true], ["hidden", "tab_hidden", "failed", false], ["resurfaced", undefined, "failed", true],
    ]);
    expect(of("banner")[1].durationMs).toBeGreaterThanOrEqual(0);
    view.unmount();
    expect(of("banner").at(-1)).toMatchObject({ phase: "hidden", hideReason: "unmounted" });
  });

  it("tells each action's start and result, with how it was pressed, and a second press while one runs as rejected", async () => {
    render(<Tab />);
    failed();
    const retry = await screen.findByRole("button", { name: "Retry safely" });
    act(() => {
      fireEvent.click(retry, { detail: 0 });
      fireEvent.click(retry, { detail: 1 });
    });
    await waitFor(() => expect(stopping).not.toBeNull());
    const actions = () => reports.filter((r) => r.kind === "action").map((r) => [r.action, r.phase, r.result, r.input, r.rejectReason, r.reason, r.tabStatus]);
    expect(actions()).toEqual([
      ["retry", "start", "accepted", "keyboard", undefined, "failed", "waiting"],
      ["retry", "start", "rejected", "pointer", "in_progress", "failed", "waiting"],
    ]);
    expect(reports.find((r) => r.kind === "action")!.sinceExposureMs).toBeGreaterThanOrEqual(0);
    await act(async () => stopping!.resolve());
    await waitFor(() => expect(actions().at(-1)).toEqual(["retry", "result", "ok", undefined, undefined, null, "in_progress"]));
    // The banner went with the warning, said as cleared.
    expect(of("banner").map((r) => [r.phase, r.hideReason])).toEqual([["shown", undefined], ["hidden", "cleared"]]);
  });

  it("tells Stop session, Continue here and a failed action with the warning its error would be", async () => {
    render(<Tab />);
    emit({ type: "recovery", kind: "disconnected" });
    showStatus("waiting");
    fireEvent.click(await screen.findByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(reports.filter((r) => r.action === "continue_here")).toHaveLength(2));
    expect(reports.filter((r) => r.action === "continue_here").map((r) => r.result)).toEqual(["accepted", "ok"]);

    emit({ type: "recovery", kind: "disconnected" });
    showStatus("waiting");
    refuse = "Codex connection timed out";
    fireEvent.click(await screen.findByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(reports.filter((r) => r.action === "continue_here")).toHaveLength(4));
    expect(reports.filter((r) => r.action === "continue_here").at(-1)).toMatchObject({ result: "failed", errorKind: "timeout" });

    fireEvent.click(within(banner()!).getByRole("button", { name: "Stop session" }));
    await waitFor(() => expect(stopping).not.toBeNull());
    await act(async () => stopping!.resolve());
    await waitFor(() => expect(reports.filter((r) => r.action === "stop").map((r) => [r.surface, r.result])).toEqual([["banner", "accepted"], ["banner", "ok"]]));
  });

  it("gets on with the tab when the runtime cannot take a report", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) =>
      command === "report_recovery_ui" ? Promise.reject("unknown method runtime.session.incidentUi") : original(command, args));
    render(<Tab />);
    failed();
    fireEvent.click(await screen.findByRole("button", { name: "Retry safely" }));
    await waitFor(() => expect(stopping).not.toBeNull());
    await act(async () => stopping!.resolve());
    await waitFor(() => expect(mocks.invoke.mock.calls.some(([command, args]) => command === "send_message" && (args as { text: string }).text.startsWith("Review the previous"))).toBe(true));
  });
});
