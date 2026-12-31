import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({ loginPanes: [] as { id: string; exited: boolean }[], invoke: vi.fn(), openTerminal: vi.fn(), enterTerminalView: vi.fn(), answerPermission: (_request: string, _option: string): void => {}, views: { views: {} as Record<string, string>, errors: {}, info: {}, switching: {}, waiting: {} } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : () => null) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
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
vi.mock("@/components/chat/Composer", () => ({ Composer: ({ draft, busy }: { draft: string; busy?: boolean }) => <textarea aria-label="Unsent prompt" data-busy={String(!!busy)} value={draft} readOnly /> }));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: ({ onClose, onDelivered }: {
  onClose: () => void; onDelivered: (to: { sessionId: string; tabId: string }) => void;
}) => <div role="dialog" aria-label="Continue dialog">
  <button onClick={onClose}>Dismiss continuation</button>
  <button onClick={() => { onDelivered({ sessionId: "destination", tabId: "destination-tab" }); onClose(); }}>Deliver continuation</button>
</div> }));

import { TabView } from "./TabView";
import { ProjectNavigation } from "@/components/layout/SidebarTree";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent, setTabStatus } from "@/lib/agentEvents";
import { getSessionStore, removeSessions, upsertSession, useSessionStore, selectSession } from "@/lib/sessions";
import { bucketSessions } from "@/lib/dashboard";
import { getDraft, setDraft } from "@/lib/drafts";
import { clockTime } from "@terminalx/portable/heldQueue";
import { CONTINUE_PROMPT, RECOVERY_PROMPT } from "@/lib/recovery";
import { announceReadiness } from "@/lib/agentReadiness";
import { localSessionBackend, type SessionBackend } from "@/lib/sessionBackend";

let seq = 0;
let session: SessionEntry;
const event = (payload: Payload): AgentEvent => ({ id: `e${++seq}`, seq, sessionId: session.id, tabId: session.tabs[0].id, harness: "codex", ts: new Date().toISOString(), payload });
const emit = (payload: Payload) => act(() => applyEvent(event(payload)));
function Harness({ backend }: { backend?: SessionBackend } = {}) {
  const store = useSessionStore();
  const current = store.sessions.find(s => s.id === session.id)!;
  const counts = bucketSessions([current]);
  return <TooltipProvider>
    <aside aria-label="Sidebar"><ProjectNavigation project={{ path: "/workspace", name: "Project" }} expanded /></aside>
    <output aria-label="Working count">{counts.working.length}</output>
    <TabView session={current} tab={current.tabs[0]} active backend={backend} />
  </TooltipProvider>;
}
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  session = { id: `session${++seq}`, projectPath: "/workspace", cwd: "/workspace", title: "Recovery test", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `tab${seq}`, harness: "codex", model: "original", permissionMode: "default", status: "in_progress", created: "", modified: "" }] };
  mocks.views.views = { [session.tabs[0].id]: "terminal" };
  mocks.invoke.mockReset();
  mocks.loginPanes = [];
  mocks.openTerminal.mockReset().mockImplementation(async () => {
    const pane = { id: `login-${mocks.loginPanes.length}`, exited: false };
    mocks.loginPanes.push(pane);
    return pane;
  });
  mocks.enterTerminalView.mockReset().mockResolvedValue(undefined);
  let attemptSeq = 0;
  mocks.invoke.mockImplementation(async (command: string, args?: unknown) => {
    if (command === "load_tab_events" || command === "list_workspaces") return [];
    if (command === "load_tab_events_tail") return { events: [], hasMoreOlder: false, oldestSeq: null };
    if (command === "check_agent_readiness") return { state: "signed_out", checkedAt: null, version: null };
    if (command === "list_models") return [{ id: "available", harness: "codex", label: "Available model", efforts: [] }];
    if (command === "agent_accounts_sign_in_again") {
      const { harness, accountId } = args as { harness: string; accountId: string };
      const attemptId = `att-${++attemptSeq}`;
      return harness === "codex"
        ? { attemptId, agent: "codex", accountId, again: true, flow: "deviceCode", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234", expiresInSeconds: 900 }
        : { attemptId, agent: harness, accountId, again: true, flow: "browser", verificationUrl: "https://claude.ai/oauth/authorize?code=true&state=test", expiresInSeconds: 930 };
    }
    if (command === "agent_accounts_add_finish") return { status: "waiting" };
    if (command === "agent_accounts_add_cancel" || command === "agent_accounts_open_page") return null;
    if (command === "stop_tab") {
      applyEvent(event({ type: "recovery", kind: null }));
      setTabStatus(session.id, session.tabs[0].id, "idle");
    }
    if (command === "send_message") {
      // As the runtime does for a prompt that starts a turn.
      setTabStatus(session.id, session.tabs[0].id, "in_progress");
      return { queued: false, events: [event({ type: "user_message", text: (args as { text: string }).text, queued: false })] };
    }
  });
  upsertSession(session);
  selectSession(session.id);
  setDraft(session.tabs[0].id, "Keep this unsent prompt");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  // Each test adds its own session; left in the store, every later test's sidebar draws them all.
  removeSessions(getSessionStore().sessions.map(s => s.id));
});

it.each(["chat", "terminal"])("says once that the chat can't be saved while it is shown as a %s", (mode) => {
  mocks.views.views = { [session.tabs[0].id]: mode };
  render(<Harness />);
  emit({ type: "delta", delta: "unsaved", waiting: true, full: true, cut: false });
  expect(screen.getAllByTestId("chat-unsaved").filter((notice) => !notice.closest("[aria-hidden='true'], .invisible"))).toHaveLength(1);
  emit({ type: "delta", delta: "unsaved", waiting: false, full: false, cut: false });
  expect(screen.queryByTestId("chat-unsaved")).toBeNull();
});

describe("a question the agent went on without, in a chat that needs recovery", () => {
  const lapse = () => {
    mocks.views.views = { [session.tabs[0].id]: "chat" };
    render(<Harness />);
    emit({ type: "user_message", text: "Release it", queued: false });
    emit({ type: "questions_asked", requestId: "q1", toolUseId: "", questions: [{ question: "Ship it?", header: "", multiSelect: false, freeText: false, options: [{ label: "Yes" }, { label: "No" }] }] });
    emit({ type: "permission_decided", requestId: "q1", allowed: false, label: "Lapsed", automatic: true });
  };

  it.each([
    ["signed_out", ["Sign in", "Retry", "Continue here", "Stop session", "Continue in new session"]],
    ["usage_limit", ["Stop session", "Continue in new session"]],
    ["disconnected", ["Retry safely", "Continue here", "Stop session", "Continue in new session"]],
  ] as const)("keeps the controls of %s, above the question", (kind, controls) => {
    lapse();
    emit({ type: "recovery", kind });
    const banner = screen.getByRole("region", { name: "Session recovery" });
    for (const name of controls) expect(within(banner).getByRole("button", { name })).toBeTruthy();
    const card = screen.getByText(/went on without an answer/);
    expect(banner.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps what was chosen on the card when the warning appears over it", () => {
    lapse();
    const yes = () => screen.getByRole("button", { name: /Yes/ });
    fireEvent.click(yes());
    const before = yes();
    emit({ type: "recovery", kind: "disconnected" });
    expect(yes()).toBe(before);
    expect((screen.getByRole("button", { name: /^Answer/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("leaves the warning as it is, with what was begun in it, when the question is put away", async () => {
    lapse();
    emit({ type: "recovery", kind: "signed_out" });
    const banner = () => screen.getByRole("region", { name: "Session recovery" });
    const before = banner();
    fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    await waitFor(() => expect(screen.queryByText(/went on without an answer/)).toBeNull());
    expect(banner()).toBe(before);
  });

  it("still says that the terminal asks for something, and how to stop, above the question", async () => {
    lapse();
    // The agent went on, and its CLI now asks in its own terminal: the tab waits, and nothing else says on what.
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    const banner = await screen.findByRole("region", { name: "Session recovery" });
    expect(banner.textContent).toContain("Check the terminal for a pending decision");
    expect(within(banner).getByRole("button", { name: "Stop session" })).toBeTruthy();
    expect(banner.compareDocumentPosition(screen.getByText(/went on without an answer/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("has no warning beside it while the agent works or once it has ended", () => {
    lapse();
    for (const status of ["in_progress", "idle"] as const) {
      act(() => setTabStatus(session.id, session.tabs[0].id, status));
      expect(screen.getByText(/went on without an answer/)).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Session recovery" })).toBeNull();
    }
  });
});

describe("TabView recovery lifecycle", () => {
  const signedIn = async (harness = "codex") => {
    // A visible pending banner can precede its passive readiness subscription.
    // Finish mounting that observer before simulating an external login result.
    await act(async () => {});
    await act(async () => announceReadiness(harness, { state: "ready", checkedAt: new Date().toISOString(), version: null }));
  };
  const sends = () => mocks.invoke.mock.calls.filter(([command]) => command === "send_message");
  const signIns = () => mocks.invoke.mock.calls.filter(([command]) => command === "agent_accounts_sign_in_again");

  it("opens one headless login for repeated sign-in and retry clicks, and retries once only after verified authentication", async () => {
    const mounted = render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    // While the first press opens the login, the button is off and says why.
    const opening = screen.getByRole("button", { name: "Sign in: Sign-in is already opening." }) as HTMLButtonElement;
    expect(opening.disabled).toBe(true);
    fireEvent.click(opening);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    expect(screen.getByTestId("inline-signin-code").textContent).toBe("ABCD-1234");
    expect(screen.getByTestId("inline-signin-url").textContent).toBe("https://auth.openai.com/codex/device");
    mounted.rerender(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(signIns()).toHaveLength(1);
    expect(signIns()[0][1]).toEqual({ harness: "codex", accountId: "local" });
    expect(mocks.openTerminal).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(0);
    await signedIn("claude");
    expect(sends()).toHaveLength(0);
    await signedIn();
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0][1]).toEqual(expect.objectContaining({ text: RECOVERY_PROMPT, images: [] }));
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "stop_tab")).toHaveLength(1);
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
    await signedIn();
    expect(sends()).toHaveLength(1);
  });

  it("uses Retry to check failed sign-in without launching another login", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    act(() => announceReadiness("codex", { state: "unknown", checkedAt: null, version: null }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(sends()).toHaveLength(0);
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "check_agent_readiness"
      ? Promise.resolve({ state: "ready", checkedAt: null, version: null }) : original(command, args));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("allows sign-in after opening and dismissing a continuation dialog before login", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    await screen.findByRole("dialog", { name: "Continue dialog" });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss continuation" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("preserves the pending login when a continuation dialog is dismissed, without replaying while it is open", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    await screen.findByRole("dialog", { name: "Continue dialog" });
    await signedIn();
    await act(async () => {});
    expect(sends()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss continuation" }));
    await screen.findByText(/After sign-in is verified/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("revokes the source's pending retry when the continuation is delivered", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    await screen.findByRole("dialog", { name: "Continue dialog" });
    fireEvent.click(screen.getByRole("button", { name: "Deliver continuation" }));
    await signedIn();
    await act(async () => {});
    expect(sends()).toHaveLength(0);
  });

  it("keeps sign-in available if stopping to open the continuation dialog fails", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "stop_tab"
      ? Promise.reject(new Error("Stop failed")) : original(command, args));
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    // Off, with the reason, while the stop is tried; on again once it has failed.
    expect((screen.getByRole("button", { name: /^Sign in: / }) as HTMLButtonElement).disabled).toBe(true);
    const signIn = await screen.findByRole("button", { name: "Sign in" }) as HTMLButtonElement;
    expect(signIn.disabled).toBe(false);
    fireEvent.click(signIn);
    await screen.findByText(/After sign-in is verified/);
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(0);
  });

  it("waits for local write admission to return before checking and retrying the login", async () => {
    const backend = localSessionBackend(session.id);
    const mounted = render(<Harness backend={backend} />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    mounted.rerender(<Harness backend={{ ...backend, caps: { ...backend.caps, write: false } }} />);
    await signedIn();
    await act(async () => {});
    expect(sends()).toHaveLength(0);
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "check_agent_readiness"
      ? Promise.resolve({ state: "ready", checkedAt: null, version: null }) : original(command, args));
    mounted.rerender(<Harness backend={backend} />);
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("starts Claude headless OAuth inline with copyable URL without entering terminal or typing /login", async () => {
    session = { ...session, tabs: [{ ...session.tabs[0], harness: "claude" }] };
    upsertSession(session);
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    expect(screen.getByTestId("inline-signin-url").textContent).toBe("https://claude.ai/oauth/authorize?code=true&state=test");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => {});
    expect(signIns()).toHaveLength(1);
    expect(signIns()[0][1]).toEqual({ harness: "claude", accountId: "local" });
    expect(mocks.enterTerminalView).not.toHaveBeenCalled();
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "pty_write")).toHaveLength(0);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
    expect(sends()).toHaveLength(0);
    await signedIn("claude");
    await waitFor(() => expect(sends()).toHaveLength(1));
  });

  it("can start Claude sign-in after a continuation dialog interrupts starting headless OAuth", async () => {
    session = { ...session, tabs: [{ ...session.tabs[0], harness: "claude" }] };
    upsertSession(session);
    let resolveFirst!: (value: unknown) => void;
    const original = mocks.invoke.getMockImplementation()!;
    let firstStart = true;
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === "agent_accounts_sign_in_again" && firstStart) {
        firstStart = false;
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue in new session" }));
    await screen.findByRole("dialog", { name: "Continue dialog" });
    await act(async () => resolveFirst({
      attemptId: "att-cancelled",
      agent: "claude",
      accountId: "local",
      again: true,
      flow: "browser",
      verificationUrl: "https://claude.ai/oauth/authorize?code=true&state=cancelled",
      expiresInSeconds: 930,
    }));
    expect(mocks.invoke.mock.calls.some(([command, args]) => command === "agent_accounts_add_cancel" && (args as { attemptId: string }).attemptId === "att-cancelled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss continuation" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    expect(signIns()).toHaveLength(2);
    expect(mocks.enterTerminalView).not.toHaveBeenCalled();
    await signedIn("claude");
    await waitFor(() => expect(sends()).toHaveLength(1));
  });

  it.each(["stop", "unmount", "replacement", "new turn"])("cancels an authenticated retry after %s", async cancellation => {
    const mounted = render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    if (cancellation === "stop") fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    if (cancellation === "unmount") mounted.unmount();
    if (cancellation === "replacement") act(() => upsertSession({ ...session, tabs: [{ ...session.tabs[0], conversation: "replacement" }] }));
    if (cancellation === "new turn") emit({ type: "user_message", text: "A new task", queued: false });
    await signedIn();
    await act(async () => {});
    expect(sends()).toHaveLength(0);
  });

  it("does not replay after closing while the authenticated retry awaits confirmed exit", async () => {
    let settle!: () => void;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "stop_tab"
      ? new Promise<void>(resolve => { settle = resolve; }) : original(command, args));
    const mounted = render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(settle).toBeTypeOf("function"));
    mounted.unmount();
    await act(async () => settle());
    expect(sends()).toHaveLength(0);
  });

  it.each(["replacement", "backend replacement", "new turn", "write admission"])("does not replay after %s changes while awaiting confirmed exit", async change => {
    let settle!: () => void;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "stop_tab"
      ? new Promise<void>(resolve => { settle = resolve; }) : original(command, args));
    const backend = localSessionBackend(session.id);
    const mounted = render(<Harness backend={backend} />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(settle).toBeTypeOf("function"));
    if (change === "replacement") act(() => upsertSession({ ...session, tabs: [{ ...session.tabs[0], conversation: "replacement" }] }));
    if (change === "new turn") emit({ type: "user_message", text: "A new task", queued: false });
    if (change === "backend replacement") mounted.rerender(<Harness backend={{ ...backend, generation: "replacement" }} />);
    if (change === "write admission") mounted.rerender(<Harness backend={{ ...backend, caps: { ...backend.caps, write: false } }} />);
    await act(async () => settle());
    expect(sends()).toHaveLength(0);
    if (change !== "write admission") expect(screen.queryByText("Needs attention")).toBeNull();
  });

  it("allows an explicit retry after authenticated recovery cannot confirm exit", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    let failStop = true;
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === "stop_tab" && failStop) {
        failStop = false;
        return Promise.reject(new Error("Could not confirm process exit"));
      }
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect((screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(false));
    expect(sends()).toHaveLength(0);
    // A failed stop must not loop automatically or require another login.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps sign-in usable after Stop fails (login already open: %s)", async opened => {
    const original = mocks.invoke.getMockImplementation()!;
    let failStop = true;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "stop_tab" && failStop
      ? Promise.reject(new Error("Stop failed")) : original(command, args));
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    if (opened) {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      await screen.findByText(/After sign-in is verified/);
    }
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Sign in" }) as HTMLButtonElement).disabled).toBe(false));
    failStop = false;
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("retains the login incident when the delivered recovery turn is also signed out", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    // send_message emitted RECOVERY_PROMPT as a user message. It is still
    // recovery of the same interrupted work, not a fresh login incident.
    emit({ type: "recovery", kind: "signed_out" });
    await signedIn();
    expect(sends()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(2));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it.each([false, true])("reuses successful login after the attempt ends (prior delivery failed: %s)", async failed => {
    const original = mocks.invoke.getMockImplementation()!;
    let finishStatus: unknown = { status: "waiting" };
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === "send_message" && failed) return Promise.reject(new Error("Agent is signed out"));
      if (command === "agent_accounts_add_finish") return Promise.resolve(finishStatus);
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    if (failed) {
      await signedIn();
      await waitFor(() => expect(sends()).toHaveLength(1));
      await act(async () => {});
    }
    finishStatus = { status: "expired" };
    const sending = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "check_agent_readiness"
      ? Promise.resolve({ state: "ready", checkedAt: null, version: null }) : sending(command, args));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(sends()).toHaveLength(failed ? 2 : 1));
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "expired"])("restarts a headless sign-in that %s before sign-in finished", async ended => {
    const original = mocks.invoke.getMockImplementation()!;
    let finishResult: unknown = ended === "expired" ? { status: "expired" } : { status: "waiting" };
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === "agent_accounts_add_finish") return Promise.resolve(finishResult);
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    if (ended === "cancelled") {
      await screen.findByText(/After sign-in is verified/);
      fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    } else {
      await screen.findByText(/sign-in expired/i);
    }
    finishResult = { status: "waiting" };
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(signIns()).toHaveLength(2));
    await screen.findByText(/After sign-in is verified/);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(signIns()).toHaveLength(2);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
  });

  it("allows another explicit attempt when headless sign-in failed to start", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    let failFirst = true;
    mocks.invoke.mockImplementation((command: string, args: unknown) => {
      if (command === "agent_accounts_sign_in_again" && failFirst) {
        failFirst = false;
        return Promise.reject(new Error("Could not start sign-in"));
      }
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await act(async () => {});
    expect(sends()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    expect(signIns()).toHaveLength(2);
  });

  it("does not loop after failed delivery but allows another explicit retry without another login", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "send_message"
      ? Promise.reject(new Error("Agent is signed out")) : original(command, args));
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    await act(async () => {});
    await signedIn();
    expect(sends()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText(/After sign-in is verified/);
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(2));
    await signedIn();
    expect(sends()).toHaveLength(2);
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it.each([["allow", "chat"], ["deny", "chat"], ["allow", "terminal"], ["deny", "terminal"]])("keeps %s in %s pending until delivery, then retires duplicate Codex requests (PRO-160)", async (option, mode) => {
    const original = mocks.invoke.getMockImplementation()!;
    let enqueued!: () => void;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "respond_permission"
      ? new Promise<void>(resolve => { enqueued = resolve; }) : original(command, args));
    mocks.views.views[session.tabs[0].id] = mode;
    render(<Harness />);
    const request: Payload = { type: "permission_requested", requestId: "codex-request", toolUseId: "", toolName: "Bash", input: { command: "pwd" }, options: [
      { id: "allow", kind: "allow_once", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" },
    ] };
    emit(request);
    emit(request);
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    expect(screen.getAllByText("Run a command?")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: option === "allow" ? /^Allow/ : /^Deny/ }));
    fireEvent.click(screen.getByRole("button", { name: option === "allow" ? /^Allow/ : /^Deny/ }));
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "respond_permission")).toHaveLength(1);
    await act(async () => enqueued());
    // IPC success acknowledges the queue, not provider delivery. A duplicate
    // request must still leave one usable card until the owner settles it.
    expect(screen.getByRole("button", { name: /^Allow/ })).toBeTruthy();
    emit(request);
    expect(screen.getAllByText("Run a command?")).toHaveLength(1);
    emit({ type: "permission_decided", requestId: "codex-request", allowed: option === "allow", label: option === "allow" ? "Allowed" : "Denied", automatic: false });
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull());
    emit(request);
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "respond_permission")).toHaveLength(1);
  });

  it("draws a lone request inline in the chat's turn, and Escape denies it instead of interrupting (PRO-382)", () => {
    mocks.views.views[session.tabs[0].id] = "chat";
    render(<Harness />);
    emit({ type: "permission_requested", requestId: "esc-request", toolUseId: "", toolName: "Bash", input: { command: "pwd" }, options: [
      { id: "allow", kind: "allow_once", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" },
    ] });
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    const card = screen.getByTestId("permission-title");
    // In the transcript at the messages' width, not docked over the composer.
    expect(card.closest("[data-chat-scroller]")).toBeTruthy();
    expect(card.closest('[aria-label="Session recovery"]')).toBeNull();
    fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
    const answers = mocks.invoke.mock.calls.filter(([c]) => c === "respond_permission");
    expect(answers).toHaveLength(1);
    expect(JSON.stringify(answers[0][1])).toContain("deny");
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "interrupt_turn" || c === "interrupt")).toHaveLength(0);
  });

  it("retires a request answered in the terminal immediately (PRO-160)", () => {
    render(<Harness />);
    emit({ type: "permission_requested", requestId: "terminal-request", toolUseId: "", toolName: "Bash", input: { command: "pwd" }, options: [{ id: "allow", kind: "allow_once", label: "Allow" }] });
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    expect(screen.getByRole("button", { name: /^Allow/ })).toBeTruthy();
    emit({ type: "permission_decided", requestId: "terminal-request", allowed: true, label: "Allowed", automatic: false });
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "respond_permission")).toHaveLength(0);
  });

  it("does nothing when a stale card's callback runs after a terminal answer, and explains why (PRO-160)", async () => {
    mocks.views.views[session.tabs[0].id] = "chat";
    render(<Harness />);
    emit({ type: "permission_requested", requestId: "stale-request", toolUseId: "", toolName: "Bash", input: { command: "pwd" }, options: [{ id: "allow", kind: "allow_once", label: "Allow" }] });
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    const stale = mocks.answerPermission;
    emit({ type: "permission_decided", requestId: "stale-request", allowed: true, label: "Allowed", automatic: false });
    await act(async () => stale("stale-request", "allow"));
    expect(screen.getByText("This request was already answered or is no longer open.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "respond_permission")).toHaveLength(0);
  });

  it("retires a stale card when another window wins the answer before the backend receives this one (PRO-160)", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "respond_permission" ? Promise.reject("that request is no longer open") : original(command, args));
    render(<Harness />);
    emit({ type: "permission_requested", requestId: "stale-request", toolUseId: "", toolName: "Bash", input: { command: "pwd" }, options: [{ id: "allow", kind: "allow_once", label: "Allow" }] });
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    fireEvent.click(screen.getByRole("button", { name: /^Allow/ }));
    await screen.findByText("This request was already answered or is no longer open.");
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(screen.queryByText(/Retry safely/)).toBeNull();
  });

  it("sends a prompt the agent never received again, as it was sent, and leaves the draft alone (#663)", async () => {
    const otherwise = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => command === "resend_unsent"
      ? { queued: false, events: [event({ type: "user_message", text: "Fix the flaky test", queued: false })] }
      : otherwise(command, args));
    render(<Harness />);
    emit({ type: "user_message", text: "Fix the flaky test", queued: false });
    emit({ type: "recovery", kind: "unsent" });
    expect(screen.getByText("Prompt not received")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry safely" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Resend last prompt" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("resend_unsent", { sessionId: session.id, tabId: session.tabs[0].id }));
    // The prompt went again: the notice is answered, and nothing the reader was typing is touched.
    await waitFor(() => expect(screen.queryByLabelText("Session recovery")).toBeNull());
    expect(mocks.invoke).not.toHaveBeenCalledWith("send_message", expect.anything());
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it("shows one delivery notice with resend instructions and clears it when activity arrives", async () => {
    render(<Harness />);
    emit({ type: "user_message", text: "Implement my change", queued: false });
    emit({ type: "recovery", kind: "delivery_unconfirmed" });
    expect(screen.getAllByLabelText("Session recovery")).toHaveLength(1);
    expect(screen.getByText(/Prompt delivery could not be confirmed.*press Up in the composer/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop session" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry safely" })).toBeNull();
    // Typing into the CLI clears its input first, and the unsent prompt with it.
    expect(screen.queryByRole("button", { name: "Continue here" })).toBeNull();
    expect(screen.queryByText(/No progress was confirmed before the timeout/)).toBeNull();
    emit({ type: "recovery", kind: null });
    act(() => setTabStatus(session.id, session.tabs[0].id, "in_progress"));
    expect(screen.queryByLabelText("Session recovery")).toBeNull();
    expect(screen.getByText("Terminal view · Working")).toBeTruthy();
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it("exits composer busy/Steer/Stop mode and offers Open terminal in chat view while waiting on recovery", async () => {
    mocks.views.views[session.tabs[0].id] = "chat";
    setDraft(session.tabs[0].id, "");
    render(<Harness />);
    emit({ type: "user_message", text: "Implement my change", queued: false });
    emit({ type: "turn_completed", status: "aborted", authFailed: false, durationMs: 26_000 });
    emit({ type: "recovery", kind: "delivery_unconfirmed" });
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));

    expect(screen.getByRole("button", { name: "Open terminal" })).toBeTruthy();
    expect(screen.getByLabelText("Unsent prompt").getAttribute("data-busy")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(mocks.enterTerminalView).toHaveBeenCalledTimes(1);
  });

  it.each(["terminal", "chat"])("keeps usage exhaustion without retry after reopening the local %s view", view => {
    mocks.views.views[session.tabs[0].id] = view;
    const mounted = render(<Harness />);
    emit({ type: "rate_limited", status: "rejected", window: "seven_day", resetsAt: Date.now() + 3_600_000 });
    emit({ type: "recovery", kind: "usage_limit" });
    expect(screen.getByText("Usage limit reached")).toBeTruthy();
    expect(screen.queryByText(/Retry/i)).toBeNull();
    mounted.unmount();
    render(<Harness />);
    expect(screen.getByText("Usage limit reached")).toBeTruthy();
    expect(screen.getByTestId("usage-limit-reset").textContent).toContain("Weekly limit");
    expect(screen.queryByText(/Retry/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Stop session" })).toBeTruthy();
  });

  it("says when a limit resets once, on its card, and in the queue only where no card says it", async () => {
    mocks.views.views[session.tabs[0].id] = "chat";
    const resetsAt = Date.now() + 3 * 3_600_000;
    const time = clockTime(resetsAt);
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args?: unknown) => command === "session_auto_resume_get"
      ? { sessionId: session.id, tabId: session.tabs[0].id, dispatchId: "d1", status: "armed", resetsAtMs: resetsAt, resumeAtMs: resetsAt, armedAtMs: Date.now(), updatedAtMs: Date.now(), window: "five_hour", capped: false, attemptsUsed: 0, maxAttempts: 3, snoozeCount: 0, isSwarmWorker: false }
      : original(command, args));
    render(<Harness />);
    emit({ type: "rate_limited", status: "rejected", window: "five_hour", resetsAt });
    emit({ type: "recovery", kind: "usage_limit" });
    act(() => setTabStatus(session.id, session.tabs[0].id, "idle"));
    emit({ type: "held_queue", queue: { items: [{ id: "q1", text: "Then the tests", images: [] }], sending: null, next: null, paused: false, error: null, waitsForLimit: { until: resetsAt } } });
    await waitFor(() => expect(screen.getByTestId("auto-resume-countdown-chip").textContent).toMatch(/^Goes on by itself, then your message follows/));
    expect(screen.getByTestId("held-waits-for-limit").textContent).toBe("Goes out after the limit resets");
    expect(document.body.textContent!.split(time)).toHaveLength(2);
    emit({ type: "recovery", kind: null });
    expect(screen.queryByTestId("usage-limit-reset")).toBeNull();
    expect(screen.getByTestId("held-waits-for-limit").textContent).toBe(`Goes out at ${time}, when the limit resets`);
  });

  it("updates the actual sidebar, terminal header and dashboard count on capacity, then settles Stop", async () => {
    render(<Harness />);
    await screen.findByText("Terminal view · Working");
    emit({ type: "recovery", kind: "capacity" });
    expect(screen.getByText("Terminal view · Needs attention")).toBeTruthy();
    expect(within(screen.getByRole("complementary", { name: "Sidebar" })).getByRole("img", { name: "Needs attention" })).toBeTruthy();
    expect(screen.getByLabelText("Working count").textContent).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await screen.findByText("Terminal view · Idle");
    expect(screen.queryByLabelText("Session recovery")).toBeNull();
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it("awaits stop before retrying once, preserves the draft, and never replays tool input", async () => {
    let settle!: () => void;
    const stopped = new Promise<void>(resolve => { settle = resolve; });
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "stop_tab" ? stopped : original(command, args));
    render(<Harness />);
    emit({ type: "recovery", kind: "tool" });
    fireEvent.click(screen.getByRole("button", { name: "Retry safely" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry safely" }));
    expect(mocks.invoke.mock.calls.filter(([c]) => c === "send_message")).toHaveLength(0);
    await act(async () => settle());
    await waitFor(() => expect(mocks.invoke.mock.calls.filter(([c]) => c === "send_message")).toHaveLength(1));
    expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({ text: RECOVERY_PROMPT, images: [] }));
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it.each(["capacity", "usage_limit"] as const)("switches an available model after %s and resumes the existing conversation", async kind => {
    render(<Harness />);
    emit({ type: "recovery", kind });
    if (kind === "usage_limit") expect(screen.queryByText(/Retry/i)).toBeNull();
    fireEvent.click(screen.getByRole("combobox", { name: "Choose another model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Available model" }));
    fireEvent.click(screen.getByRole("button", { name: "Switch & retry" }));
    await waitFor(() => expect(mocks.invoke.mock.calls.some(([c]) => c === "send_message")).toBe(true));
    const actions = mocks.invoke.mock.calls.filter(([c]) => ["stop_tab", "set_tab_model", "send_message"].includes(c));
    expect(actions.map(([c]) => c)).toEqual(["stop_tab", "set_tab_model", "send_message"]);
    for (const [, args] of actions) expect(args).toEqual(expect.objectContaining({ sessionId: session.id, tabId: session.tabs[0].id }));
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it("shows and expires a permission request in terminal view without counting it as work", async () => {
    render(<Harness />);
    emit({ type: "permission_requested", requestId: "r", toolUseId: "call", toolName: "Bash", input: { command: "private" }, options: [
      { id: "allow", kind: "allow_once", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" },
    ] });
    act(() => setTabStatus(session.id, session.tabs[0].id, "waiting"));
    expect(screen.getByText("Terminal view · Needs attention")).toBeTruthy();
    expect(screen.getByLabelText("Working count").textContent).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: /^Allow/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("respond_permission", expect.objectContaining({ requestId: "r", optionId: "allow" })));
    emit({ type: "permission_decided", requestId: "r", allowed: false, automatic: true, label: "Lapsed" });
    emit({ type: "recovery", kind: "permission_expired" });
    expect(screen.queryByRole("button", { name: /^Allow/ })).toBeNull();
    expect(screen.getByText(/permission request expired/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop session" })).toBeTruthy();
  });

  it("does not retry or switch model when local exit cannot be verified", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "stop_tab" ? Promise.reject("connection unknown TOKEN=secret /Users/private") : original(command, args));
    render(<Harness />);
    emit({ type: "recovery", kind: "disconnected" });
    fireEvent.click(screen.getByRole("button", { name: "Retry safely" }));
    await waitFor(() => expect((screen.getByRole("button", { name: "Retry safely" }) as HTMLButtonElement).disabled).toBe(false));
    expect(mocks.invoke.mock.calls.some(([c]) => c === "send_message" || c === "set_tab_model")).toBe(false);
    expect(document.body.textContent).not.toMatch(/secret|TOKEN|\/Users/);
  });

  it("sends \"continue\" once in the same conversation without stopping, and keeps the draft", async () => {
    let deliver!: () => void;
    const delivered = new Promise<void>(resolve => { deliver = resolve; });
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === "send_message") await delivered;
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "user_message", text: "Implement my change", queued: false });
    emit({ type: "recovery", kind: "failed" });
    fireEvent.click(screen.getByRole("button", { name: "Continue here" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue here" }));
    await act(async () => deliver());
    // The sent message is the new turn, which ends the recovery.
    await waitFor(() => expect(screen.queryByLabelText("Session recovery")).toBeNull());
    const actions = mocks.invoke.mock.calls.filter(([c]) => ["stop_tab", "set_tab_model", "send_message"].includes(c));
    expect(actions).toEqual([["send_message", expect.objectContaining({ sessionId: session.id, tabId: session.tabs[0].id, text: CONTINUE_PROMPT, images: [] })]]);
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it.each([
    ["codex", false], ["codex", true], ["claude", false], ["claude", true],
  ] as const)("allows explicit %s sign-in after Stop (login already pending: %s)", async (harness, pending) => {
    session.tabs[0].harness = harness;
    upsertSession(session);
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === "stop_tab") { setTabStatus(session.id, session.tabs[0].id, "idle"); return; }
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    if (pending) {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      await screen.findByText(/After sign-in is verified/);
    }
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await screen.findByText(/^Session closed/);
    await signedIn(harness);
    expect(sends()).toHaveLength(0);
    const button = screen.getByRole("button", { name: "Sign in" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText(/After sign-in is verified/);
    expect(signIns()).toHaveLength(pending ? 2 : 1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
    expect(mocks.enterTerminalView).not.toHaveBeenCalled();
    await signedIn(harness);
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0][1].text).toBe(RECOVERY_PROMPT);
    await signedIn(harness);
    expect(sends()).toHaveLength(1);
  });

  it("does not revive a cancelled login's delayed completion after explicit sign-in", async () => {
    let finishOld!: (started: unknown) => void;
    let firstStart = true;
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === "agent_accounts_sign_in_again" && firstStart) {
        firstStart = false;
        return new Promise(resolve => { finishOld = resolve; });
      }
      if (command === "stop_tab") { setTabStatus(session.id, session.tabs[0].id, "idle"); return; }
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await screen.findByText(/^Session closed/);
    const button = screen.getByRole("button", { name: "Sign in" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await screen.findByText(/After sign-in is verified/);
    await act(async () => finishOld({
      attemptId: "old-login",
      agent: "codex",
      accountId: "local",
      again: true,
      flow: "deviceCode",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "OLD0-0000",
      expiresInSeconds: 900,
    }));
    await signedIn();
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(signIns()).toHaveLength(2);
    await signedIn();
    expect(sends()).toHaveLength(1);
  });

  it("continues explicitly after Stop cancels a pending login, even when signed-out recovery remains", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, args: unknown) => {
      if (command === "stop_tab") { setTabStatus(session.id, session.tabs[0].id, "idle"); return; }
      return original(command, args);
    });
    render(<Harness />);
    emit({ type: "recovery", kind: "signed_out" });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText(/After sign-in is verified/);
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await screen.findByText(/^Session closed/);
    const button = screen.getAllByRole("button", { name: "Continue here" }).at(-1) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(sends()).toHaveLength(1));
    expect(sends()[0][1].text).toBe(CONTINUE_PROMPT);
    expect(signIns()).toHaveLength(1);
    expect(mocks.openTerminal).not.toHaveBeenCalled();
  });

  it("continues the same conversation from the closed session's bar after Stop", async () => {
    render(<Harness />);
    emit({ type: "recovery", kind: "capacity" });
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await screen.findByText(/^Session closed/);
    const button = screen.getByRole("button", { name: "Continue here" }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByText(/^Session closed/)).toBeNull());
    // Stop's own exit, then the send that starts the agent again on its conversation; no second stop.
    const actions = mocks.invoke.mock.calls.filter(([c]) => ["stop_tab", "send_message"].includes(c));
    expect(actions.map(([c, args]) => [c, (args as { text?: string }).text])).toEqual([["stop_tab", undefined], ["send_message", CONTINUE_PROMPT]]);
    expect(getDraft(session.tabs[0].id)).toBe("Keep this unsent prompt");
  });

  it("leaves an empty draft empty when \"continue\" cannot be sent", async () => {
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "send_message"
      ? Promise.reject("Stop has not confirmed local process exit. Retry Stop before resuming.")
      : original(command, args));
    setDraft(session.tabs[0].id, "");
    render(<Harness />);
    emit({ type: "recovery", kind: "disconnected" });
    const button = screen.getByRole("button", { name: "Continue here" }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({ text: CONTINUE_PROMPT }));
    expect(mocks.invoke.mock.calls.some(([c]) => c === "stop_tab")).toBe(false);
    // Unlike a composer send, recovery does not put what it sent into the draft.
    expect(getDraft(session.tabs[0].id)).toBe("");
    expect(screen.getByLabelText("Session recovery")).toBeTruthy();
  });

  it("shows a checkout refusal notice when Continue here is refused on an idle tab", async () => {
    const refusal = "This checkout is reserved for conflict resolution. Wait for the resolver to finish before starting another turn.";
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string, args: unknown) => command === "send_message"
      ? Promise.reject(refusal)
      : original(command, args));
    render(<Harness />);
    emit({ type: "recovery", kind: "disconnected" });
    fireEvent.click(screen.getByRole("button", { name: "Continue here" }));
    await waitFor(() => expect(screen.getByText(refusal)).toBeTruthy());
  });
});
