import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ heard: [] as { name: string; heard: (event: { payload: unknown }) => void }[], loginPanes: [] as { id: string; exited: boolean }[], invoke: vi.fn(), openTerminal: vi.fn(), enterTerminalView: vi.fn(), answerPermission: (_request: string, _option: string): void => {}, views: { views: {} as Record<string, string>, errors: {}, info: {}, switching: {}, waiting: {} } , readiness: [] as string[], logins: vi.fn(), runtimeAgents: [] as { id: string }[] }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name: string, heard: (event: { payload: unknown }) => void) => {
  mocks.heard.push({ name, heard });
  return () => { mocks.heard = mocks.heard.filter((one) => one.heard !== heard); };
}) }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => mocks.views, isPtyFirst: () => true, startTabAgent: vi.fn(), terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(), forgetTabView: vi.fn(), forgetClosedTabViews: vi.fn(), leaveTerminalView: vi.fn(),
  enterTerminalView: mocks.enterTerminalView,
}));
vi.mock("@/lib/terminal", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/terminal")>();
  return { ...original, openTerminal: mocks.openTerminal,
    getTerminalState: () => ({ ...original.getTerminalState(), panes: mocks.loginPanes }),
  };
});
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => <div>Terminal output</div> }));
vi.mock("@/components/chat/Chat", async importOriginal => {
  const { Chat } = await importOriginal<typeof import("@/components/chat/Chat")>();
  return { Chat: (props: React.ComponentProps<typeof Chat>) => {
    mocks.answerPermission = props.onAnswerPermission;
    return <Chat {...props} />;
  } };
});
vi.mock("@/components/chat/Composer", () => ({ Composer: ({ draft }: { draft: string }) => <textarea aria-label="Unsent prompt" value={draft} readOnly /> }));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: ({ onClose, onDelivered }: {
  onClose: () => void; onDelivered: (to: { sessionId: string; tabId: string }) => void;
}) => <div role="dialog" aria-label="Continue dialog">
  <button onClick={onClose}>Dismiss continuation</button>
  <button onClick={() => { onDelivered({ sessionId: "destination", tabId: "destination-tab" }); onClose(); }}>Deliver continuation</button>
</div> }));

vi.mock("./RemoteHandoffDialog", () => ({ RemoteHandoffDialog: ({ agent, purpose }: { agent: string; purpose: { kind: string } }) =>
  <div role="dialog" aria-label="Hand off on the runtime">{`${agent} ${purpose.kind}`}</div> }));
/** A connected runtime that grants nothing beyond the basics. */
const connectedClient = { connection: { state: "connected" }, onState: () => () => undefined, hasCapability: () => false };
vi.mock("@/lib/cloudModels", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/cloudModels")>();
  return { ...original, useRuntimeModels: (client: unknown) => client ? { agents: mocks.runtimeAgents, models: [] } : null,
    useRuntimeModelsState: (client: unknown) => {
      const reading = client ? { agents: mocks.runtimeAgents, models: [] } : null;
      return { reading, remembered: reading, loading: false, error: null, retry: async () => undefined };
    },
    useCloudAntigravityStatus: () => ({ checked: false, signedIn: null, installed: null, refresh: async () => undefined }),
    usePickerModels: () => ({ models: [], refresh: async () => undefined, loaded: true, foreign: false }) };
});
vi.mock("@/lib/account", () => {
  const account = { status: { state: "signed-in", identity: { name: null, email: "member@example.com", organization: "Acme", organizationId: "org-1" }, expiresAt: null, lastError: null,
    get phase2Readiness() { return { "org-1": mocks.readiness }; }, organizations: [{ id: "org-1", name: "Acme Robotics", cloud: { enabled: true, flags: {} }, role: "member" }] } };
  return { useAccount: () => account, getAccount: () => account, subscribeAccount: () => () => undefined, refreshAccount: vi.fn() };
});
vi.mock("@/lib/api", async importOriginal => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return { ...original, api: { ...original.api, cloudAgentLogins: mocks.logins } };
});

import { GOES_ON_GRACE_MS } from "@terminalx/portable/goesOn";
import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent } from "@/lib/agentEvents";
import { getSessionStore, removeSessions, upsertSession, useSessionStore, selectSession } from "@/lib/sessions";
import { localSessionBackend, type SessionBackend } from "@/lib/sessionBackend";

let seq = 0;
let session: SessionEntry;
const event = (payload: Payload): AgentEvent => ({ id: `e${++seq}`, seq, sessionId: session.id, tabId: session.tabs[0].id, harness: "codex", ts: new Date().toISOString(), payload });
const emit = (payload: Payload) => act(() => applyEvent(event(payload)));

/**
 * A cloud tab's backend: the workspace key, a cloud backend's caps (no recovery card of its own), and a send that
 * is only counted.
 */
function cloudBackend(over: Partial<SessionBackend> = {}): SessionBackend {
  const local = localSessionBackend(session.id);
  return { ...local, key: "cloud:org-1:ws-1", caps: { ...local.caps, local: false, recovery: false }, agentLogin: () => null, send,
    handoff: {} as NonNullable<SessionBackend["handoff"]>, modelClient: connectedClient as unknown as NonNullable<SessionBackend["modelClient"]>, ...over };
}
function Harness({ backend }: { backend: SessionBackend }) {
  const store = useSessionStore();
  const current = store.sessions.find(s => s.id === session.id)!;
  return <TooltipProvider><TabView session={current} tab={current.tabs[0]} active backend={backend} /></TooltipProvider>;
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  session = { id: `session${++seq}`, projectPath: "/workspace", cwd: "/workspace", title: "Restart test", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `tab${seq}`, harness: "codex", model: "original", permissionMode: "default", status: "in_progress", created: "", modified: "" }] };
  mocks.views.views = { [session.tabs[0].id]: "chat" };
  mocks.readiness = ["cloud.agent-logins.usage-limit-card.v1"];
  mocks.runtimeAgents = [{ id: "codex" }, { id: "claude" }];
  mocks.logins.mockReset().mockRejectedValue({ code: "organization_admin_required" });
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "load_tab_events" || command === "list_workspaces") return [];
    if (command === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (command === "list_models") return [];
    return null;
  });
  upsertSession(session);
  selectSession(session.id);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  removeSessions(getSessionStore().sessions.map(s => s.id));
});

const send = vi.fn(async () => ({ queued: false, events: [] }));
const NOTICE = "The workspace runtime restarted and the agent process running this turn ended. Its saved conversation resumes when you send the next message.";
const status = (next: "idle" | "waiting" | "in_progress") => act(() => upsertSession({ ...session, tabs: [{ ...session.tabs[0], status: next }] }));
const cutOff = () => {
  emit({ type: "user_message", text: "Write the list", queued: false } as Payload);
  emit({ type: "assistant_text", text: "1 - apple" } as Payload);
  emit({ type: "status", text: NOTICE } as Payload);
};
const button = () => screen.queryByRole("button", { name: "Continue" });

describe("an answer a workspace restart cut off", () => {
  beforeEach(() => { send.mockClear(); });

  it.each(["idle", "waiting"] as const)("offers one press to carry on in the same conversation (%s), and goes once it has", async (now) => {
    render(<Harness backend={cloudBackend()} />);
    cutOff();
    status(now);
    expect(screen.getByTestId("turn-cut-off").textContent).toContain("A restart cut this answer off.");
    // The banner for a terminal's question has nothing to add.
    expect(screen.queryByText(/Check the terminal/)).toBeNull();
    await act(async () => button()!.click());
    expect(send).toHaveBeenCalledExactlyOnceWith(session.tabs[0].id, "continue", []);
    emit({ type: "user_message", text: "continue", queued: false } as Payload);
    expect(button()).toBeNull();
  });

  it("says nothing while the agent works, after a turn that ended, or where this person may not send", () => {
    const view = render(<Harness backend={cloudBackend()} />);
    cutOff();
    expect(button()).toBeNull();
    status("idle");
    expect(button()).toBeTruthy();
    const local = localSessionBackend(session.id);
    view.rerender(<Harness backend={cloudBackend({ caps: { ...local.caps, local: false, recovery: false, write: false } })} />);
    expect(button()).toBeNull();
    view.rerender(<Harness backend={cloudBackend()} />);
    emit({ type: "user_message", text: "Again", queued: false } as Payload);
    emit({ type: "assistant_text", text: "Done" } as Payload);
    emit({ type: "turn_completed", status: "ok", authFailed: false } as Payload);
    expect(button()).toBeNull();
  });
});

describe("a chat on a cloud workspace or another computer that goes on by itself", () => {
  beforeEach(() => { send.mockClear(); });
  const goesOn = (next: "idle" | "waiting" | "in_progress" | "completed", goesOnAt?: number) => act(() => upsertSession({ ...session, tabs: [{ ...session.tabs[0], status: next, goesOnAt }] }));
  const buttons = () => screen.queryAllByRole("button").map((one) => one.textContent?.trim()).filter((label) => /Continue|Retry|Stop session/.test(label ?? ""));
  const soon = () => !!screen.queryByText(/This answer was cut off\. The chat goes on by itself soon\./);
  /** A turn that was cut off a minute ago. */
  const cutOffEarlier = () => {
    const ts = new Date(Date.now() - 60_000).toISOString();
    for (const payload of [{ type: "user_message", text: "Write the list", queued: false }, { type: "assistant_text", text: "1 - apple" }, { type: "status", text: NOTICE }] as Payload[]) act(() => applyEvent({ ...event(payload), ts }));
  };

  it.each(["idle", "waiting"] as const)("says so, and offers nothing that sends a second time until that time has run out (%s)", async (now) => {
    render(<Harness backend={cloudBackend()} />);
    cutOffEarlier();
    // Its time has come, and what is left of the grace after it runs out in a moment.
    goesOn(now, Date.now() - GOES_ON_GRACE_MS + 400);
    expect([soon(), buttons()]).toEqual([true, ["Stop session"]]);
    await act(async () => { await new Promise((done) => setTimeout(done, 500)); });
    expect([soon(), buttons()]).toEqual([false, ["Continue"]]);
  });

  it("says so to somebody who may only read, too, who cannot stop it", () => {
    render(<Harness backend={cloudBackend({ caps: { ...localSessionBackend(session.id).caps, local: false, recovery: false, write: false } })} />);
    cutOffEarlier();
    goesOn("waiting", Date.now() + 10_000);
    expect(soon()).toBe(true);
    expect((screen.getByRole("button", { name: "Stop session" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says it no more once the chat went on, whatever time is still known", () => {
    render(<Harness backend={cloudBackend()} />);
    cutOffEarlier();
    const at = Date.now() - 1_000;
    goesOn("waiting", at);
    expect(soon()).toBe(true);
    goesOn("in_progress", at);
    expect(soon()).toBe(false);
    // It went on and is through already; its time came before that turn.
    emit({ type: "user_message", text: "Continue where you left off.", queued: false } as Payload);
    emit({ type: "turn_completed", status: "ok", authFailed: false } as Payload);
    goesOn("completed", at);
    expect(soon()).toBe(false);
  });

  it("says nothing over a question, which comes first", () => {
    render(<Harness backend={cloudBackend()} />);
    cutOffEarlier();
    emit({ type: "permission_requested", requestId: "p1", toolUseId: "u1", toolName: "Bash", input: { command: "ls" }, options: [{ id: "allow", kind: "allow_once", label: "Allow" }] } as unknown as Payload);
    goesOn("waiting", Date.now() + 10_000);
    expect(soon()).toBe(false);
  });
});

describe("a question the agent stopped waiting for", () => {
  beforeEach(() => { send.mockClear(); });
  const lapse = () => {
    emit({ type: "user_message", text: "Release it", queued: false } as Payload);
    emit({ type: "questions_asked", requestId: "q1", toolUseId: "", questions: [{ question: "Ship it?", header: "Release", multiSelect: false, freeText: false, options: [{ label: "Yes" }, { label: "No" }] }] } as Payload);
    emit({ type: "permission_decided", requestId: "q1", allowed: false, label: "Lapsed", automatic: true } as Payload);
    emit({ type: "turn_completed", status: "ok", authFailed: false } as Payload);
  };

  it("stays there to be answered, and the answer goes as a message that names it", async () => {
    render(<Harness backend={cloudBackend()} />);
    lapse();
    status("idle");
    expect(screen.getByText(/went on without an answer/)).toBeTruthy();
    await act(async () => screen.getByRole("button", { name: /Yes/ }).click());
    await act(async () => screen.getByRole("button", { name: /^Answer/ }).click());
    expect(send.mock.calls.map((call) => (call as unknown[]).slice(0, 2))).toEqual([[session.tabs[0].id, "My answer to your earlier question “Ship it?”: Yes"]]);
    emit({ type: "user_message", text: "My answer to your earlier question “Ship it?”: Yes", queued: false } as Payload);
    expect(screen.queryByText(/went on without an answer/)).toBeNull();
  });

  it("is put away with Skip, which sends nothing", async () => {
    render(<Harness backend={cloudBackend()} />);
    lapse();
    status("idle");
    await act(async () => screen.getByRole("button", { name: /^Skip/ }).click());
    expect(screen.queryByText(/went on without an answer/)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("stays put away when the chat is opened again, and hides no other chat’s question of the same id", async () => {
    const view = render(<Harness backend={cloudBackend()} />);
    lapse();
    status("idle");
    await act(async () => screen.getByRole("button", { name: /^Skip/ }).click());
    view.unmount();
    render(<Harness backend={cloudBackend()} />);
    expect(screen.queryByText(/went on without an answer/)).toBeNull();
    // Agents number their requests, so two chats can have one with the same id.
    cleanup();
    session = { ...session, id: `${session.id}-b`, tabs: [{ ...session.tabs[0], id: `${session.tabs[0].id}-b` }] };
    mocks.views.views = { [session.tabs[0].id]: "chat" };
    act(() => upsertSession(session));
    render(<Harness backend={cloudBackend()} />);
    lapse();
    status("idle");
    expect(screen.getByText(/went on without an answer/)).toBeTruthy();
  });
});

describe("a turn on this computer that a restart cut off", () => {
  const timer = (over: Record<string, unknown>) => mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "load_tab_events" || command === "list_workspaces" || command === "list_models") return [];
    if (command === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (command === "session_auto_resume_get") return { sessionId: session.id, tabId: session.tabs[0].id, dispatchId: "ar-1", status: "armed", resetsAtMs: 0, resumeAtMs: Date.now() + 9_500, armedAtMs: Date.now() + 5_000, updatedAtMs: 1, capped: false, attemptsUsed: 0, maxAttempts: 3, snoozeCount: 0, isSwarmWorker: false, cutOff: { cause: "restarted" }, ...over };
    return null;
  });
  const shown = async () => {
    render(<Harness backend={localSessionBackend(session.id)} />);
    cutOff();
    status("idle");
    return (await screen.findByTestId("turn-cut-off")).textContent;
  };

  it("says when it goes on by itself, and how to stop that", async () => {
    timer({});
    expect(await shown()).toMatch(/A restart cut this answer off\. It goes on by itself in \d+s\./);
    await act(async () => screen.getByRole("button", { name: "Don’t continue" }).click());
    expect(mocks.invoke).toHaveBeenCalledWith("session_auto_resume_cancel", expect.objectContaining({ sessionId: session.id, tabId: session.tabs[0].id }));
  });

  it("still says so, and how to stop it, above a question the agent went on without", async () => {
    timer({});
    render(<Harness backend={localSessionBackend(session.id)} />);
    emit({ type: "user_message", text: "Release it", queued: false } as Payload);
    emit({ type: "questions_asked", requestId: "q1", toolUseId: "", questions: [{ question: "Ship it?", header: "Release", multiSelect: false, freeText: false, options: [{ label: "Yes" }, { label: "No" }] }] } as Payload);
    emit({ type: "permission_decided", requestId: "q1", allowed: false, label: "Lapsed", automatic: true } as Payload);
    emit({ type: "assistant_text", text: "I go on without it" } as Payload);
    status("idle");
    const notice = await screen.findByTestId("turn-cut-off");
    const card = screen.getByText(/went on without an answer/);
    expect(notice.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => screen.getByRole("button", { name: "Don’t continue" }).click());
    expect(mocks.invoke).toHaveBeenCalledWith("session_auto_resume_cancel", expect.objectContaining({ sessionId: session.id }));
  });

  it("says that it gave up, and offers to go on", async () => {
    timer({ status: "exhausted", attemptsUsed: 3 });
    expect(await shown()).toContain("It went on by itself 3 times and was cut off again, so it waits for you.");
    expect(button()).toBeTruthy();
  });

  it("says nothing about a turn that somebody began after it", async () => {
    timer({ status: "exhausted", attemptsUsed: 3, armedAtMs: 1 });
    render(<Harness backend={localSessionBackend(session.id)} />);
    cutOff();
    status("idle");
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId("turn-cut-off")).toBeNull();
  });

  it("still offers to go on after a second restart, and nothing after a person's no", async () => {
    timer({ status: "cancelled", cancelReason: "restart_requires_confirmation" });
    expect(await shown()).toBe("A restart cut this answer off. Continue");
    cleanup();
    // Quitting with "Stop All" was the person's own doing, and is not called a restart.
    timer({ status: "cancelled", cancelReason: "all_stopped" });
    expect(await shown()).toBe("You stopped all agents. Send a message to go on. Continue");
    cleanup();
    timer({ status: "cancelled", cancelReason: "user_cancelled" });
    render(<Harness backend={localSessionBackend(session.id)} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId("turn-cut-off")).toBeNull();
  });

  /**
   * What the runtime leaves when it is killed at work, and started again: the prompt and what came before the agent's
   * first word, then the warning; the tab waits. The timer's cause is the restart, set just after the warning.
   */
  const killed = (goesOnAt?: number) => {
    emit({ type: "user_message", text: "Write the list", queued: false } as Payload);
    emit({ type: "context_window_changed", contextMax: 1_000_000 } as Payload);
    emit({ type: "settings_changed", model: "opus", effort: "medium" } as Payload);
    emit({ type: "recovery", kind: "disconnected" } as Payload);
    waits(goesOnAt);
  };
  const waits = (goesOnAt?: number) => act(() => upsertSession({ ...session, tabs: [{ ...session.tabs[0], status: "waiting", goesOnAt }] }));
  const settled = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  const cards = () => [screen.queryAllByTestId("turn-cut-off").length, screen.queryAllByRole("region", { name: "Session recovery" }).length, screen.queryAllByTestId("auto-resume-countdown-chip").length];

  it("says it after a kill as well, in one card, and still does once it was told not to go on", async () => {
    timer({ attemptsUsed: 1 });
    render(<Harness backend={localSessionBackend(session.id)} />);
    killed(Date.now() + 9_500);
    await settled();
    expect(screen.getByTestId("turn-cut-off").textContent).toMatch(/A restart cut this answer off\. It goes on by itself in \d+s\./);
    expect(cards()).toEqual([1, 0, 0]);
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    const answered = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) => command === "session_auto_resume_cancel"
      ? { ...await answered("session_auto_resume_get") as object, status: "cancelled", cancelReason: "user_cancelled", updatedAtMs: 2 } : answered(command, ...rest));
    await act(async () => screen.getByRole("button", { name: "Don’t continue" }).click());
    expect(cards()).toEqual([1, 0, 0]);
    expect(screen.getByTestId("turn-cut-off").textContent).toBe("A restart cut this answer off. Continue");
  });

  it("says it over a terminal too, after a kill and after an orderly end", async () => {
    mocks.views.views = { [session.tabs[0].id]: "terminal" };
    timer({});
    render(<Harness backend={localSessionBackend(session.id)} />);
    killed(Date.now() + 9_500);
    await settled();
    expect(cards()).toEqual([1, 0, 0]);
    emit({ type: "recovery", kind: null } as unknown as Payload);
    status("idle");
    await settled();
    expect(cards()).toEqual([1, 0, 0]);
    expect(screen.getByRole("button", { name: "Don’t continue" })).toBeTruthy();
  });

  /** The runtime noted with the tab that the warning is a restart's. */
  const noted = (on = true) => act(() => upsertSession({ ...session, tabs: [{ ...session.tabs[0], status: "waiting", cutOffByRestart: on || undefined }] }));
  const none = (command: string) => (command === "session_auto_resume_get" ? null : ["load_tab_events", "list_workspaces", "list_models"].includes(command) ? [] : command === "check_agent_readiness" ? { state: "ready", checkedAt: null, version: null } : null);

  it.each([
    ["never had a timer", null],
    ["has one that is used up", { status: "dispatched" }],
    ["has one from before this turn", { status: "exhausted", attemptsUsed: 3, armedAtMs: 1 }],
    ["had a usage limit before", { status: "exhausted", attemptsUsed: 3, cutOff: null }],
  ])("says it of a chat that does not go on by itself as well: it %s", async (_, entry) => {
    if (entry) timer(entry);
    else mocks.invoke.mockImplementation(async (command: string) => none(command));
    for (const view of ["chat", "terminal"]) {
      mocks.views.views = view === "terminal" ? { [session.tabs[0].id]: "terminal" } : {};
      render(<Harness backend={{ ...localSessionBackend(session.id), send }} />);
      killed();
      noted();
      await settled();
      expect(cards(), view).toEqual([1, 0, 0]);
      expect(screen.getByTestId("turn-cut-off").textContent).toBe("A restart cut this answer off. Continue");
      expect(screen.queryByText(/The process outcome is unknown/)).toBeNull();
      send.mockClear();
      await act(async () => button()!.click());
      expect(send).toHaveBeenCalledExactlyOnceWith(session.tabs[0].id, "continue", []);
      cleanup();
    }
  });

  it("leaves a lost connection its own warning, and any other", async () => {
    mocks.invoke.mockImplementation(async (command: string) => none(command));
    render(<Harness backend={localSessionBackend(session.id)} />);
    killed();
    noted(false);
    await settled();
    expect(cards()).toEqual([0, 1, 0]);
    expect(screen.getByText("The connection was lost. The process outcome is unknown.")).toBeTruthy();
    noted();
    emit({ type: "recovery", kind: "signed_out" } as Payload);
    await settled();
    expect(cards()).toEqual([0, 1, 0]);
  });

  it("shows a lost connection's own timer in the warning, and in the notice where the warning is gone", async () => {
    timer({ cutOff: { cause: "disconnected" } });
    render(<Harness backend={localSessionBackend(session.id)} />);
    killed(Date.now() + 9_500);
    await settled();
    expect(cards()).toEqual([0, 1, 1]);
    emit({ type: "recovery", kind: null } as unknown as Payload);
    await settled();
    expect(cards()).toEqual([1, 0, 0]);
    expect(screen.getByTestId("turn-cut-off").textContent).toContain("The connection was lost during this answer. It goes on by itself in");
  });

  it("is not said a second time by the card of an answer that failed", async () => {
    timer({ cutOff: { cause: "disconnected" } });
    render(<Harness backend={localSessionBackend(session.id)} />);
    emit({ type: "user_message", text: "Write the list", queued: false } as Payload);
    emit({ type: "error", message: "The agent stopped answering." } as Payload);
    emit({ type: "turn_completed", status: "error", authFailed: false } as Payload);
    emit({ type: "recovery", kind: "disconnected" } as Payload);
    waits(Date.now() + 9_500);
    await settled();
    expect(screen.getByTestId("turn-failure")).toBeTruthy();
    expect(screen.queryAllByText(/Goes on in/)).toHaveLength(1);
  });

  it("shows a usage limit's timer once too, in its warning", async () => {
    timer({ cutOff: null });
    render(<Harness backend={localSessionBackend(session.id)} />);
    emit({ type: "user_message", text: "Write the list", queued: false } as Payload);
    emit({ type: "error", message: "You've hit your usage limit." } as Payload);
    emit({ type: "turn_completed", status: "error", authFailed: false } as Payload);
    emit({ type: "recovery", kind: "usage_limit" } as Payload);
    waits();
    await settled();
    expect(screen.getByTestId("turn-failure")).toBeTruthy();
    expect(screen.queryAllByText(/Goes on (at|by itself)/)).toHaveLength(1);
    expect(cards()).toEqual([0, 1, 1]);
  });

  it.each(["the runtime is back", "the tab says when it goes on"])("reads a timer again whose own message never came: %s", async (how) => {
    render(<Harness backend={localSessionBackend(session.id)} />);
    killed();
    await settled();
    expect(cards()).toEqual([0, 1, 0]);
    timer({});
    if (how === "the runtime is back") act(() => { for (const one of mocks.heard.filter((one) => one.name === "local_runtime_reattached")) one.heard({ payload: { generation: 2 } }); });
    else waits(Date.now() + 9_500);
    await settled();
    expect(cards()).toEqual([1, 0, 0]);
  });
});
