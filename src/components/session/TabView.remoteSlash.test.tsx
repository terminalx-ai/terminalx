import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry } from "@/types/session";
import type { SessionBackend } from "@/lib/sessionBackend";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  selectSessionTab: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => ({ views: {}, errors: {}, info: {}, switching: {}, waiting: {} }),
  isPtyFirst: () => true,
  startTabAgent: vi.fn(),
  terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(),
  forgetTabView: vi.fn(),
  leaveTerminalView: vi.fn(),
  enterTerminalView: vi.fn(),
  cancelTerminalView: vi.fn(),
}));
vi.mock("@/lib/terminal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/terminal")>()),
  selectSessionTab: mocks.selectSessionTab,
}));
vi.mock("@/components/raccoon/Raccoon", () => ({ Raccoon: () => null, RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));

import { TabView } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setPrefs } from "@/lib/prefs";
import { setDraft } from "@/lib/drafts";
import { refreshModels } from "@/lib/models";
import { isMac } from "@/lib/shortcuts";
import { setFavouriteSlot } from "@/lib/favouriteModels";
import { resetSnippetsCache } from "@/lib/snippets";
import { applyEvent } from "@/lib/agentEvents";

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeRemoteBackend(overrides: Partial<SessionBackend> = {}) {
  const send = vi.fn(async () => ({ events: [], queued: true }));
  const stop = vi.fn(async () => undefined);
  const setModel = vi.fn(async () => undefined);
  const setEffort = vi.fn(async () => undefined);
  const setPermissionMode = vi.fn(async () => undefined);
  const addSessionTab = vi.fn(async () => ({
    sessionId: "remote-s1",
    tabId: "remote-t2",
    session: { id: "remote-s1", title: "Remote", tabs: [] },
  }));
  const modelClient = {
    connection: { state: "connected" },
    hasCapability: (cap: string) => cap === "session/2" || cap === "composer/1",
    addSessionTab,
    call: vi.fn(async () => ({ agents: [] })),
    onState: () => () => {},
  } as unknown as WorkspaceRpcClient;

  const backend: SessionBackend = {
    kind: "cloud",
    key: "machine:m-1:p-1:remote-s1",
    generation: "gen-1",
    caps: { local: false, write: true, steer: true, images: true, files: true, recovery: false, interrupt: true },
    readOnlyReason: null,
    logSessionId: "remote-s1",
    modelClient,
    openTab: () => () => {},
    send,
    steer: vi.fn(async () => undefined),
    interrupt: vi.fn(async () => undefined),
    stop,
    respondPermission: vi.fn(async () => undefined),
    answerQuestions: vi.fn(async () => undefined),
    setModel,
    setEffort,
    setPermissionMode,
    markRead: vi.fn(async () => undefined),
    patchTab: vi.fn(),
    setTabStatus: vi.fn(),
    commands: () => ({
      key: "machine:m-1:p-1|remote-s1|claude|all|live",
      known: () => ({
        commands: [
          { name: "compact", description: "CLI compact", source: "builtin" },
          { name: "review", description: "Review remote diff", source: "user" },
          { name: "deploy", description: "Deploy skill", source: "skill" },
        ],
        note: null,
      }),
      load: async () => ({
        commands: [
          { name: "compact", description: "CLI compact", source: "builtin" },
          { name: "review", description: "Review remote diff", source: "user" },
          { name: "deploy", description: "Deploy skill", source: "skill" },
        ],
        note: null,
      }),
    }),
    ...overrides,
  };

  return { backend, send, stop, setModel, setEffort, setPermissionMode, addSessionTab };
}

function makeSession(tabId: string): SessionEntry {
  return {
    id: "machine:m-1:p-1:remote-s1",
    projectPath: "machine:m-1:p-1",
    cwd: "machine:m-1:p-1",
    title: "Remote SSH Session",
    created: "2026-12-06T00:00:00Z",
    modified: "2026-12-06T00:00:00Z",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [
      {
        id: tabId,
        harness: "claude",
        model: "opus",
        effort: "medium",
        permissionMode: "default",
        status: "idle",
        created: "2026-12-06T00:00:00Z",
        modified: "2026-12-06T00:00:00Z",
      },
    ],
  };
}

beforeEach(() => {
  resetSnippetsCache();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd: string) => (cmd.startsWith("list_") ? [] : null));
  mocks.selectSessionTab.mockReset();
  setPrefs({
    richComposer: false,
    favourites: [],
    promptSnippets: [{ id: "snip-1", name: "audit", keyword: "audit", text: "Audit security boundaries" }],
  });
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));
});

afterEach(() => {
  cleanup();
  setPrefs({ promptSnippets: [] });
  vi.unstubAllGlobals();
});

const field = () => document.querySelector("textarea[data-composer]") as HTMLTextAreaElement;

describe("the project's name in a chat on another device", () => {
  it.each([
    ["a paired machine", "machine:m-1:p-1:remote-s1", "machine:m-1:p-1", "orders"],
    ["a cloud VM without a repository", "cloud:org-1:ws-1:remote-s1", "cloud:org-1:ws-1", undefined],
  ])("is never the key it is kept under: %s", async (_, key, projectPath, projectName) => {
    const session = { ...makeSession(`named-${projectPath}`), id: key, projectPath, cwd: projectPath };
    const tab = Object.assign(session.tabs[0], { status: "waiting" });
    const { backend } = makeRemoteBackend({ key, projectName });
    applyEvent({ id: `ask-${key}`, sessionId: "remote-s1", tabId: tab.id, harness: "claude", seq: 1, ts: "2026-12-06T00:00:00Z",
      payload: { type: "permission_requested", requestId: "r1", toolName: "Bash", input: { command: "echo hi" }, options: [{ id: "once", label: "Allow once", kind: "allow_once" }] } } as AgentEvent);
    const { container } = render(<TooltipProvider><TabView session={session} tab={tab} active backend={backend} /></TooltipProvider>);
    await screen.findByRole("button", { name: /^Allow/ });
    expect(container.textContent).toContain(projectName ? `Ask every time · ${projectName}` : "Ask every time");
    expect(container.textContent).not.toMatch(/(machine|cloud):|ws-1/);
  });
});

describe("TabView unified remote slash commands and model loadouts", () => {
  it.each([true, false])("routes Steer with a screenshot on structured Codex (local=%s)", async (local) => {
    const session = makeSession(`steer-image-${local}`);
    const tab = session.tabs[0];
    Object.assign(tab, { harness: "codex", transport: "structuredStdio", status: "in_progress" });
    const changeHeldQueue = vi.fn(async () => ({ events: [], queued: true }));
    const { backend, send } = makeRemoteBackend({ changeHeldQueue });
    backend.caps.local = local;
    setPrefs({ followUps: "now" });
    const { container } = render(
      <TooltipProvider>
        <TabView session={session} tab={tab} active backend={backend} />
      </TooltipProvider>,
    );
    const image = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [image] } });
    await screen.findByTitle("shot.png");
    fireEvent.change(field(), { target: { value: "Look here" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    const images = [expect.objectContaining({ name: "shot.png", mediaType: "image/png" })];
    if (local) {
      await waitFor(() => expect(send).toHaveBeenCalledWith(tab.id, "Look here", images, { pressedAt: expect.any(Number) }));
      expect(changeHeldQueue).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(changeHeldQueue).toHaveBeenCalledWith(tab.id, { type: "enqueue", text: "Look here", images, sendNow: false }));
      expect(send).not.toHaveBeenCalled();
    }
    expect(backend.steer).not.toHaveBeenCalled();
  });

  it("exposes shared TerminalX slash commands (/clear, /restart, /plan, /compact) alongside remote CLI commands and snippets, hiding local-only /add-dir", async () => {
    const tabId = `remote-tab-${Math.random().toString(36).slice(2)}`;
    const session = makeSession(tabId);
    const { backend, send, stop, setPermissionMode, addSessionTab } = makeRemoteBackend();

    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active backend={backend} />
      </TooltipProvider>,
    );

    const box = field();
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });

    const options = await screen.findAllByRole("option");
    const texts = options.map((opt) => opt.textContent ?? "");
    expect(texts.some((t) => t.includes("/clear"))).toBe(true);
    expect(texts.some((t) => t.includes("/restart"))).toBe(true);
    expect(texts.some((t) => t.includes("/plan"))).toBe(true);
    expect(texts.some((t) => t.includes("/compact"))).toBe(true);
    expect(texts.some((t) => t.includes("/audit"))).toBe(true);
    expect(texts.some((t) => t.includes("/review"))).toBe(true);
    expect(texts.some((t) => t.includes("/deploy"))).toBe(true);
    expect(texts.some((t) => t.includes("/add-dir"))).toBe(false);
    expect(texts.some((t) => t.includes("/fast"))).toBe(false);
    expect(texts.some((t) => t.includes("/swarm"))).toBe(false);

    // /plan switches permission mode via RPC.
    fireEvent.change(box, { target: { value: "/plan", selectionStart: 5 } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(setPermissionMode).toHaveBeenCalledWith(tabId, "plan"));
    await waitFor(() => expect(box.value).toBe(""));

    // /compact passes through backend.send with optional arguments.
    fireEvent.change(box, { target: { value: "/compact keep auth context", selectionStart: 26 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(send).toHaveBeenCalledWith(tabId, "/compact keep auth context", []));

    // /clear opens a fresh remote agent tab with the same settings and selects it.
    fireEvent.change(box, { target: { value: "/clear", selectionStart: 6 } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() =>
      expect(addSessionTab).toHaveBeenCalledWith("remote-s1", {
        agent: "claude",
        model: "opus",
        effort: "medium",
        mode: "default",
        nativeCodex: undefined,
      }),
    );
    await waitFor(() =>
      expect(mocks.selectSessionTab).toHaveBeenCalledWith("machine:m-1:p-1:remote-s1", {
        kind: "agent",
        id: "remote-t2",
      }),
    );

    // /restart stops the remote agent cleanly (and sends trailing prompt when provided).
    fireEvent.change(box, { target: { value: "/restart", selectionStart: 8 } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(stop).toHaveBeenCalledWith(tabId));

    fireEvent.change(box, { target: { value: "/restart continue", selectionStart: 17 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(send).toHaveBeenCalledWith(tabId, "continue", []));
  });

  it("applies the effort shortcut for Pi's catalogued Default with an empty model id", async () => {
    const session = makeSession("pi-default");
    const tab = session.tabs[0];
    Object.assign(tab, { harness: "pi", model: "", effort: "low" });
    const { backend, setModel, setEffort } = makeRemoteBackend();
    backend.caps.local = true;
    mocks.invoke.mockImplementation(async (cmd: string) => cmd === "list_models"
      ? [{ harness: "pi", id: "", label: "Default", isDefault: true, efforts: ["low", "high"], defaultEffort: null }]
      : []);
    await refreshModels();
    setPrefs({ favourites: [{ provider: "pi", model: "", effort: "high", fast: false }] });
    render(<TooltipProvider><TabView session={session} tab={tab} active backend={backend} /></TooltipProvider>);
    fireEvent.keyDown(field(), { key: "1", code: "Digit1", ...(isMac ? { metaKey: true, ctrlKey: true } : { altKey: true }) });
    await waitFor(() => expect(setEffort).toHaveBeenCalledWith(tab.id, "high"));
    expect(setModel).not.toHaveBeenCalled();
  });

  it("applies favourite model slots over RPC on remote tabs and enables /fast when backend.setFastMode exists", async () => {
    const tabId = `remote-fav-${Math.random().toString(36).slice(2)}`;
    const session = makeSession(tabId);
    setDraft(tabId, "");
    const setFastMode = vi.fn(async () => undefined);
    const { backend, setModel, setEffort } = makeRemoteBackend({ setFastMode });

    setFavouriteSlot(0, { agent: "claude", model: "sonnet", effort: "high", fast: true });
    setFavouriteSlot(1, { agent: "claude", model: "haiku", effort: "low" });

    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active backend={backend} />
      </TooltipProvider>,
    );

    const box = field();
    fireEvent.change(box, { target: { value: "/fa", selectionStart: 3 } });
    expect(await screen.findByRole("option", { name: /\/fast/ })).toBeTruthy();

    fireEvent.change(box, { target: { value: "/fast on", selectionStart: 8 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(setFastMode).toHaveBeenCalledWith(tabId, true));

    // The tab owns the global shortcut, including when the composer has focus.
    fireEvent.keyDown(box, { key: "2", code: "Digit2", ...(isMac ? { metaKey: true, ctrlKey: true } : { altKey: true }) });
    await waitFor(() => expect(setModel).toHaveBeenCalledWith(tabId, "haiku"));
    await waitFor(() => expect(setEffort).toHaveBeenCalledWith(tabId, "low"));

    // Also exercise the shared picker directly.
    const modelPicker = screen.getByTestId("model-picker");
    fireEvent.pointerDown(modelPicker, { button: 0, ctrlKey: false });
    fireEvent.click(modelPicker);
    const favRow = await screen.findByText(/sonnet/i);
    fireEvent.click(favRow);
    await waitFor(() => expect(setModel).toHaveBeenCalledWith(tabId, "sonnet"));
    await waitFor(() => expect(setEffort).toHaveBeenCalledWith(tabId, "high"));
  });

  it("takes a favourite's keys in the open model menu too: the model changes once and the menu closes", async () => {
    const tabId = `remote-fav-menu-${Math.random().toString(36).slice(2)}`;
    const session = makeSession(tabId);
    const { backend, setModel } = makeRemoteBackend();
    setPrefs({ favourites: [{ provider: "claude", model: "sonnet", effort: null, fast: false }, { provider: "claude", model: "haiku", effort: null, fast: false }], favouritesMigrated: true });
    render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active backend={backend} /></TooltipProvider>);
    const modelPicker = screen.getByTestId("model-picker");
    fireEvent.pointerDown(modelPicker, { button: 0, ctrlKey: false });
    fireEvent.click(modelPicker);
    await screen.findByTestId("model-picker-favourites");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "2", code: "Digit2", ...(isMac ? { metaKey: true, ctrlKey: true } : { altKey: true }) });
    await waitFor(() => expect(setModel).toHaveBeenCalledWith(tabId, "haiku"));
    await waitFor(() => expect(screen.queryByTestId("model-picker-favourites")).toBeNull());
    expect(setModel).toHaveBeenCalledTimes(1);
  });

  it("hides app slash commands for view-only remote tabs", () => {
    const tabId = `remote-ro-${Math.random().toString(36).slice(2)}`;
    const session = makeSession(tabId);
    const { backend } = makeRemoteBackend({
      caps: { local: false, write: false, steer: false, images: false, files: false, recovery: false, interrupt: false },
      readOnlyReason: "View only",
      commands: () => null,
    });

    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active backend={backend} />
      </TooltipProvider>,
    );

    const box = field();
    fireEvent.change(box, { target: { value: "/plan", selectionStart: 5 } });
    expect(screen.queryByRole("option", { name: /\/plan/ })).toBeNull();
  });
});
