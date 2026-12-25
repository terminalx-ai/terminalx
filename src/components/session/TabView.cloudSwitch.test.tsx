import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openCloudAntigravitySignInDialog: vi.fn(),
  retainCloudConnection: vi.fn(),
  waitCloudConnected: vi.fn(),
  selectSessionTab: vi.fn(),
  lastComposerProps: null as Record<string, unknown> | null,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tabViews")>()),
  useTabViews: () => ({ views: {}, errors: {}, info: {}, switching: {}, waiting: {} }),
  isPtyFirst: () => false,
  startTabAgent: vi.fn(),
  clearTabViewError: vi.fn(),
  forgetTabView: vi.fn(),
  leaveTerminalView: vi.fn(),
  enterTerminalView: vi.fn(),
  cancelTerminalView: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null, RaccoonRunner: () => null }));
vi.mock("@/components/cloud/CloudAntigravitySignInDialog", () => ({
  openCloudAntigravitySignInDialog: mocks.openCloudAntigravitySignInDialog,
}));
vi.mock("@/lib/cloudConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloudConnections")>()),
  retainCloudConnection: mocks.retainCloudConnection,
  waitCloudConnected: mocks.waitCloudConnected,
}));
vi.mock("@/lib/terminal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/terminal")>()),
  selectSessionTab: mocks.selectSessionTab,
}));
vi.mock("@/components/chat/Composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    mocks.lastComposerProps = props;
    const onSwitchModel = props.onSwitchModel as ((req: { provider: string; model: string }) => void) | undefined;
    const onSend = props.onSend as ((text: string, images: unknown[]) => Promise<void>) | undefined;
    return (
      <div data-testid="mock-composer">
        {onSwitchModel && (
          <button
            type="button"
            data-testid="switch-to-antigravity"
            onClick={() => onSwitchModel({ provider: "antigravity", model: "gemini-3" })}
          >
            Switch to Antigravity
          </button>
        )}
        {onSend && (
          <button
            type="button"
            data-testid="send-hello"
            onClick={() => void onSend("hello after switch", [])}
          >
            Send hello
          </button>
        )}
      </div>
    );
  },
}));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEvent } from "@/lib/agentEvents";
import { continuationPrompt, withUserMessage } from "@/lib/continuation";
import { holdHandoff, pendingHandoff, releaseHandoff } from "@/lib/pendingHandoffs";
import { localSessionBackend, REMOTE_UNAVAILABLE, type HandoffActions, type SessionBackend } from "@/lib/sessionBackend";
import { resetCloudModelsCache } from "@/lib/cloudModels";

let seq = 0;

function makeSession(id: string, tabs: SessionEntry["tabs"]): SessionEntry {
  return {
    id,
    projectPath: "cloud:org-1:ws-1",
    cwd: "cloud://org-1/ws-1",
    title: "Cloud Demo",
    created: "",
    modified: "",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs,
  };
}

function makeModelClient(overrides: Record<string, unknown> = {}) {
  const connection = {
    state: "connected",
    runtimeGeneration: 1,
    runtimeVersion: "0.4.0",
    capabilities: ["agents/1", "session/2", "handoff/1", "antigravity-login/1"],
    authority: "manage",
  };
  return {
    connection,
    onState: (cb: (s: unknown) => void) => {
      cb(connection);
      return () => {};
    },
    hasCapability: (cap: string) => connection.capabilities.includes(cap),
    listRuntimeAgents: vi.fn(async () => [
      { id: "claude", name: "Claude Code", caps: {}, modes: [], defaultMode: "default", models: [{ id: "opus", label: "Opus", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: true, upgrade: null, description: null }] },
      { id: "antigravity", name: "Antigravity", caps: {}, modes: [], defaultMode: "default", models: [{ id: "gemini-3", label: "Gemini 3", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: true, upgrade: null, description: null }] },
    ]),
    antigravityStatus: vi.fn(async () => ({ cliAvailable: true, signedIn: false, signIn: { phase: "idle" } })),
    addSessionTab: vi.fn(async () => ({ tabId: "tab-new-agy" })),
    ...overrides,
  };
}

function makeRemoteBackend(sessionId: string, overrides: Partial<SessionBackend> = {}): SessionBackend {
  const base = localSessionBackend(sessionId);
  return {
    ...base,
    kind: "cloud",
    key: `cloud:org-1:ws-1:${sessionId}`,
    logSessionId: sessionId,
    caps: { ...base.caps, local: false, recovery: false, write: true },
    unavailable: REMOTE_UNAVAILABLE,
    send: vi.fn(async () => ({ events: [], queued: false })),
    stop: vi.fn(async () => undefined),
    resendMessage: vi.fn(async () => ({ events: [], queued: true })),
    ...overrides,
  };
}

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) =>
    command.startsWith("list_") || command === "load_tab_events" ? [] : null,
  );
  mocks.openCloudAntigravitySignInDialog.mockReset();
  mocks.retainCloudConnection.mockReset();
  mocks.waitCloudConnected.mockReset();
  mocks.selectSessionTab.mockReset();
  mocks.lastComposerProps = null;
  resetCloudModelsCache();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  cleanup();
  releaseHandoff("tab-new-agy");
  releaseHandoff("tab-agy-hold");
  vi.unstubAllGlobals();
});

describe("TabView cloud switch, sign-in recovery, wake, and back-to-agent (A2, A3, A11, A13, A14)", () => {
  it("defers cloud cross-agent handoff with holdHandoff and carries it on the next send with handoff:true (A2)", async () => {
    const sid = `s-a2-${++seq}`;
    const tab1 = { id: "tab-claude-a2", harness: "claude", model: "opus", permissionMode: "default", status: "idle" as const, created: "", modified: "" };
    const session = makeSession(sid, [tab1]);
    const modelClient = makeModelClient();
    const handoff: HandoffActions = {
      context: vi.fn(async () => ({
        sessionId: sid,
        tabId: tab1.id,
        title: "Cloud Demo",
        provider: "claude",
        providerSessionId: "ps-1",
        cwd: "/workspace",
        sourceActive: false,
        transcriptPath: "/workspace/.claude/ps-1.jsonl",
        fullUnavailableReason: null,
        lastPrompt: "Initial question",
        lastUpdate: "Initial answer",
        partialCapture: "User: Initial question",
      })),
      open: vi.fn(async () => ({ tabId: "should-not-be-called", startError: null })),
    };
    const backend = makeRemoteBackend(sid, { modelClient: modelClient as never, handoff });

    act(() => {
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tab1.id, harness: "claude", ts: new Date().toISOString(), payload: { type: "user_message", queued: false, text: "Initial question" } });
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tab1.id, harness: "claude", ts: new Date().toISOString(), payload: { type: "turn_completed", status: "ok", authFailed: false } });
    });

    render(<TooltipProvider><TabView session={session} tab={tab1} active backend={backend} /></TooltipProvider>);
    await waitFor(() => expect(modelClient.listRuntimeAgents).toHaveBeenCalled());

    fireEvent.click(screen.getByTestId("switch-to-antigravity"));

    await waitFor(() => expect(modelClient.addSessionTab).toHaveBeenCalledWith(sid, expect.objectContaining({ agent: "antigravity", model: "gemini-3" })));
    // Must defer via holdHandoff instead of calling handoff.open immediately.
    expect(handoff.open).not.toHaveBeenCalled();
    expect(pendingHandoff("tab-new-agy")).toContain("Initial question");

    cleanup();

    // Now on the new cloud tab holding a pending handoff, sending a message carries it with { handoff: true }.
    const tab2 = { id: "tab-agy-hold", harness: "antigravity", model: "gemini-3", permissionMode: "default", status: "idle" as const, created: "", modified: "" };
    const heldPrompt = pendingHandoff("tab-new-agy")!;
    holdHandoff(tab2.id, heldPrompt);
    const sendSpy = vi.fn<SessionBackend["send"]>(async () => ({ events: [], queued: false }));
    const backend2 = makeRemoteBackend(sid, { modelClient: modelClient as never, send: sendSpy });

    render(<TooltipProvider><TabView session={makeSession(sid, [tab1, tab2])} tab={tab2} active backend={backend2} /></TooltipProvider>);
    fireEvent.click(screen.getByTestId("send-hello"));

    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
    const [sentTabId, sentText, , sentOpts] = sendSpy.mock.calls[0]!;
    expect(sentTabId).toBe(tab2.id);
    expect(String(sentText)).toContain("hello after switch");
    expect(String(sentText)).toContain("Initial question");
    expect(sentOpts).toEqual(expect.objectContaining({ handoff: true }));
    expect(pendingHandoff(tab2.id)).toBeUndefined();
  });

  it("wires Sign in & retry on cloud Antigravity auth failure (stops old agent then retries) and shows admin note without manage access (A3)", async () => {
    const sid = `s-a3-${++seq}`;
    const tabAgy = { id: `tab-agy-a3-${seq}`, harness: "antigravity", model: "gemini-3", permissionMode: "default", status: "idle" as const, created: "", modified: "" };
    const session = makeSession(sid, [tabAgy]);
    const stopSpy = vi.fn(async () => undefined);
    const resendSpy = vi.fn(async () => ({ events: [], queued: true }));
    const backend = makeRemoteBackend(sid, { modelClient: makeModelClient() as never, stop: stopSpy, resendMessage: resendSpy });

    const promptSeq = ++seq;
    act(() => {
      applyEvent({ id: `e${promptSeq}`, seq: promptSeq, sessionId: sid, tabId: tabAgy.id, harness: "antigravity", ts: new Date().toISOString(), payload: { type: "user_message", queued: false, text: "Run check" } });
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabAgy.id, harness: "antigravity", ts: new Date().toISOString(), payload: { type: "error", message: "No browser is available. Run `agy acp --login`.", fatal: true } });
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabAgy.id, harness: "antigravity", ts: new Date().toISOString(), payload: { type: "turn_completed", status: "error", authFailed: true } });
    });

    render(<TooltipProvider><TabView session={session} tab={tabAgy} active backend={backend} /></TooltipProvider>);
    const signInBtn = await screen.findByTestId("turn-failure-sign-in");
    expect(signInBtn.textContent).toBe("Sign in & retry");
    fireEvent.click(signInBtn);

    expect(mocks.openCloudAntigravitySignInDialog).toHaveBeenCalledTimes(1);
    const target = mocks.openCloudAntigravitySignInDialog.mock.calls[0]?.[0] as { orgId: string; workspaceId: string; onSignedIn?: () => void };
    expect(target.orgId).toBe("org-1");
    expect(target.workspaceId).toBe("ws-1");
    expect(typeof target.onSignedIn).toBe("function");

    act(() => target.onSignedIn?.());
    await waitFor(() => expect(stopSpy).toHaveBeenCalledWith(tabAgy.id));
    await waitFor(() => expect(resendSpy).toHaveBeenCalledWith(tabAgy.id, promptSeq));

    // Without manage access (viewer / non-manager): shows admin note instead of Sign in & retry button.
    cleanup();
    const readonlyBackend = makeRemoteBackend(sid, {
      caps: { ...localSessionBackend(sid).caps, local: false, recovery: false, write: false },
      readOnlyReason: "View only",
    });
    render(<TooltipProvider><TabView session={session} tab={tabAgy} active backend={readonlyBackend} /></TooltipProvider>);
    expect(screen.queryByTestId("turn-failure-sign-in")).toBeNull();
    expect(screen.getByTestId("turn-failure-sign-in-note").textContent).toContain("Ask an admin to sign in to Antigravity");
  });

  it("shows Back to Claude on a failed switched tab and selects the original Claude tab (A11)", async () => {
    const sid = `s-a11-${++seq}`;
    const tabClaude = { id: `tab-claude-a11-${seq}`, harness: "claude", model: "opus", permissionMode: "default", status: "idle" as const, created: "", modified: "" };
    const tabAgy = { id: `tab-agy-a11-${seq}`, harness: "antigravity", model: "gemini-3", permissionMode: "default", status: "idle" as const, created: "", modified: "" };
    const session = makeSession(sid, [tabClaude, tabAgy]);
    const backend = makeRemoteBackend(sid, { modelClient: makeModelClient() as never });

    const handoffPrompt = withUserMessage(
      continuationPrompt({
        sessionId: sid,
        tabId: tabClaude.id,
        title: "Cloud Demo",
        cwd: "/workspace",
        provider: "claude",
        providerSessionId: "ps-1",
        sourceActive: false,
        transcriptPath: null,
        fullUnavailableReason: null,
        lastPrompt: "hi",
        lastUpdate: "done",
        partialCapture: "User: hi",
      }, "focused"),
      "continue here",
    );

    act(() => {
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabAgy.id, harness: "antigravity", ts: new Date().toISOString(), payload: { type: "user_message", queued: false, text: handoffPrompt } });
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabAgy.id, harness: "antigravity", ts: new Date().toISOString(), payload: { type: "error", message: "Switch failed", fatal: true } });
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabAgy.id, harness: "antigravity", ts: new Date().toISOString(), payload: { type: "turn_completed", status: "error", authFailed: false } });
    });

    render(<TooltipProvider><TabView session={session} tab={tabAgy} active backend={backend} /></TooltipProvider>);
    const backBtn = await screen.findByTestId("turn-failure-back-to-agent");
    expect(backBtn.textContent).toContain("Back to Claude");
    fireEvent.click(backBtn);
    expect(mocks.selectSessionTab).toHaveBeenCalledWith(backend.key, { kind: "agent", id: tabClaude.id });
  });

  it("shows exact old-runtime reason in CrossAgentSwitchDialog and keeps dialog open with error & Retry if waking fails (A13, A14)", async () => {
    const sid = `s-a13-${++seq}`;
    const tabClaude = { id: `tab-claude-a13-${seq}`, harness: "claude", model: "opus", permissionMode: "default", status: "idle" as const, created: "", modified: "" };
    const session = makeSession(sid, [tabClaude]);
    const backend = makeRemoteBackend(sid, {
      modelClient: null,
      handoff: undefined,
      handoffOffReason: "old-runtime",
      handoffOffMessage: "This workspace's runtime is too old to carry context to another agent.",
    });

    mocks.retainCloudConnection.mockResolvedValue({ release: vi.fn() });
    mocks.waitCloudConnected.mockRejectedValue(new Error("VM wake timed out"));

    act(() => {
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabClaude.id, harness: "claude", ts: new Date().toISOString(), payload: { type: "user_message", queued: false, text: "Already have history" } });
      applyEvent({ id: `e${++seq}`, seq, sessionId: sid, tabId: tabClaude.id, harness: "claude", ts: new Date().toISOString(), payload: { type: "turn_completed", status: "ok", authFailed: false } });
    });

    render(<TooltipProvider><TabView session={session} tab={tabClaude} active backend={backend} /></TooltipProvider>);
    fireEvent.click(screen.getByTestId("switch-to-antigravity"));

    const dialog = await screen.findByTestId("cross-agent-switch-dialog");
    expect(dialog.textContent).toContain("too old");

    fireEvent.click(screen.getByTestId("cross-agent-new-tab"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("VM wake timed out"));
    // Dialog stays open with Retry button
    expect(screen.getByTestId("cross-agent-switch-dialog")).toBeTruthy();
    expect(screen.getByTestId("cross-agent-new-tab").textContent).toMatch(/Retry/i);
  });
});
