import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";

const {
  tauriInvoke,
  tauriListen,
  workStatus,
  ptySpawn,
  ptyKill,
  gitPanelMounted,
  changesPanelProps,
  filesMounted,
  liveSwarmMounted,
  setActiveTabMock,
  openTargetMock,
  openWorkerChatMock,
  openBrowserPageMock,
  terminalDockMounted,
  prefsState,
} = vi.hoisted(() => ({
  tauriInvoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => []),
  tauriListen: vi.fn(async () => () => {}),
  prefsState: { panelWidth: 360, animations: true } as Record<string, unknown>,
  workStatus: vi.fn(),
  ptySpawn: vi.fn(async () => {}),
  ptyKill: vi.fn(async () => {}),
  gitPanelMounted: vi.fn(),
  changesPanelProps: vi.fn(),
  filesMounted: vi.fn(),
  liveSwarmMounted: vi.fn(),
  setActiveTabMock: vi.fn(async () => {}),
  openTargetMock: vi.fn(),
  openWorkerChatMock: vi.fn(),
  openBrowserPageMock: vi.fn(async () => "page-1"),
  terminalDockMounted: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriListen }));
vi.mock("@/lib/api", () => ({
  invoke: tauriInvoke,
  api: { workStatus, reviewRange: vi.fn(() => new Promise(() => {})) },
  gh: { associationsBatch: vi.fn(async () => ({})) },
  pty: {
    spawn: ptySpawn,
    kill: ptyKill,
    busy: vi.fn(async () => []),
    rename: vi.fn(async () => {}),
    detachAll: vi.fn(async () => {}),
    shells: vi.fn(async () => []),
    agents: vi.fn(async () => []),
  },
  errorMessage: String,
}));
vi.mock("@/lib/browser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browser")>()),
  openBrowserPage: openBrowserPageMock,
}));
vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({ ...prefsState }),
  getPrefs: () => ({ sidebarShowArchived: false }),
  setPrefs: vi.fn((patch: Record<string, unknown>) => Object.assign(prefsState, patch)),
}));
vi.mock("@/lib/hotkeys", () => ({ useHotkey: vi.fn(), keycaps: () => [], useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/dialogs", () => ({ openSettle: vi.fn(), openWorkspaceDelete: vi.fn(), openWorkspaceRemove: vi.fn() }));
vi.mock("@/lib/sessions", () => ({ setActiveTab: setActiveTabMock, openTarget: openTargetMock }));
vi.mock("@/lib/workerChat", () => ({ openWorkerChat: openWorkerChatMock }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/changes/ChangesPanel", () => ({
  ChangesPanel: (props: Record<string, unknown>) => {
    gitPanelMounted();
    changesPanelProps(props);
    return <div>Commit changes</div>;
  },
}));
vi.mock("@/components/changes/BranchTab", () => ({ BranchTab: ({ branch }: { branch: unknown }) => { gitPanelMounted(); return <div>{branch ? "Branch overview" : "Pull request only"}</div>; } }));
vi.mock("@/components/files/FileTree", () => ({
  FileTree: (props: {
    active: boolean;
    isGit: boolean;
    activeRel?: string | null;
    onOpenFile?: (rel: string, line?: number) => void;
  }) => {
    filesMounted(props);
    return (
      <div data-testid="mock-file-tree" data-active-rel={props.activeRel ?? ""}>
        Folder files
        <button type="button" onClick={() => props.onOpenFile?.("src/app.ts")}>
          Open src/app.ts
        </button>
        <button type="button" onClick={() => props.onOpenFile?.("README.md")}>
          Open README.md
        </button>
      </div>
    );
  },
}));
vi.mock("@/components/editor/EditorSplit", () => ({
  FileViewer: ({ entry, visible }: { entry: { id: string; rel: string; name: string }; visible: boolean }) => (
    <div data-testid={`mock-file-viewer-${entry.rel}`} data-visible={String(visible)}>
      File viewer: {entry.rel}
    </div>
  ),
}));
vi.mock("@/components/terminal/TerminalView", () => ({
  TerminalView: ({ id, visible, focused }: { id: string; visible: boolean; focused?: boolean }) => (
    <div
      data-testid={`mock-terminal-view-${id}`}
      data-visible={String(visible)}
      data-focused={String(Boolean(focused))}
    >
      Terminal view: {id}
    </div>
  ),
}));
vi.mock("@/components/terminal/TerminalDock", () => ({
  TerminalDock: (props: { onHideDock?: () => void }) => {
    terminalDockMounted(props);
    return (
      <div data-testid="mock-terminal-dock">
        Legacy Terminal Dock
        {props.onHideDock && (
          <button type="button" data-testid="mock-terminal-dock-hide" onClick={props.onHideDock}>
            Hide dock
          </button>
        )}
      </div>
    );
  },
}));
vi.mock("@/components/orchestration/LiveSwarmBoard", () => ({
  LiveSwarmBoard: (props: { swarmId: string | null; onSelectWorker?: (w: { id: string; name: string; tabId?: string; sessionId?: string; state?: string }) => void }) => {
    liveSwarmMounted(props);
    return (
      <div data-testid="mock-live-swarm-board">
        Swarm:{props.swarmId ?? "none"}
        <button
          type="button"
          onClick={() => props.onSelectWorker?.({ id: "w1", name: "worker-1", tabId: "tab-worker-1" })}
        >
          Jump worker
        </button>
        <button
          type="button"
          onClick={() => props.onSelectWorker?.({ id: "w2", name: "worker-2", sessionId: "session-other", tabId: "tab-worker-2" })}
        >
          Jump remote worker
        </button>
        <button type="button" onClick={() => props.onSelectWorker?.({ id: "w3", name: "worker-busy", state: "working" })}>
          Jump busy worker
        </button>
        <button type="button" onClick={() => props.onSelectWorker?.({ id: "w4", name: "worker-held", state: "blocked" })}>
          Jump held worker
        </button>
      </div>
    );
  },
}));
const { computerPanel } = vi.hoisted(() => ({ computerPanel: vi.fn() }));
vi.mock("@/components/computer/ComputerPanel", () => ({ ComputerPanel: (props: unknown) => { computerPanel(props); return <div>Computer panel</div>; } }));
const { resetSwarmSessionCache, setActiveSwarmId } = await import("@/lib/swarmCommand");
const { shownSwarmTab } = await import("@/lib/swarmBoardMemory");
const { rememberPanelTab, resetPanelTabs, showPanelFile, showPanelTab } = await import("@/lib/panelTab");
const { dropEditors, getEditors, isPanelEditor, isTabEditor, openPanelFile, setEditorDirty } = await import("@/lib/editors");
const { answerConfirm, pendingConfirm } = await import("@/lib/confirm");
const { dropSessionTerminals, getTerminalState, renameTerminal } = await import("@/lib/terminal");
const { PANEL_MAX, RightPanel, panelBounds, resetRightPanelDockInit } = await import("./RightPanel");
const { getDraft, onDraftInjected, setDraft } = await import("@/lib/drafts");
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  dropEditors(() => true);
  const paneSessionIds = [...new Set(getTerminalState().panes.map((pane) => pane.sessionId))];
  if (paneSessionIds.length > 0) dropSessionTerminals(paneSessionIds);
  tauriInvoke.mockImplementation(async () => []);
  setActiveSwarmId(null);
  resetSwarmSessionCache();
  resetRightPanelDockInit();
  resetPanelTabs();
  for (const key of Object.keys(prefsState)) delete prefsState[key];
  prefsState.panelWidth = 360;
  prefsState.animations = true;
});

it("defaults to the + New Tab Hub with zero auto-opened tabs and inactive background views", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" computer browser terminals sessionId="s-default" />);

  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  // With zero tabs the launcher is already on screen, so no lone + repeats it.
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(within(tablist).queryAllByRole("tab")).toHaveLength(0);
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-browser")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-swarm")).toBeNull();
  expect(gitPanelMounted).not.toHaveBeenCalled();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: false, isGit: true }));

  // The hub stays up with zero open tabs, still without a + in the header.
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(within(tablist).queryAllByRole("tab")).toHaveLength(0);
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();

  // Picking Files from the Hub opens only Files and activates FileTree.
  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(screen.queryByTestId("right-panel-new-tab-hub")).toBeNull();
  expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, isGit: true }));

  // Clicking + from an open tab toggles the Hub (+ shown pressed); clicking + again returns to the open tab.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.getByTestId("right-panel-new-tab").getAttribute("aria-pressed")).toBe("true");
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.queryByTestId("right-panel-new-tab-hub")).toBeNull();
  expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");

  // Closing the last open tab returns to the Hub.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();
});

it("opens on the + Hub without mounting Git panels or resolving branch labels for non-git folders", () => {
  render(<RightPanel cwd="/tmp/folder" isGit={false} labelMode="base" />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(screen.getByText("Folder")).toBeTruthy();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: false, isGit: false }));
  expect(gitPanelMounted).not.toHaveBeenCalled();
  expect(workStatus).not.toHaveBeenCalled();
  expect(screen.queryByTestId("hub-open-changes")).toBeNull();

  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(screen.getByTestId("panel-core-tab-files")).toBeTruthy();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, isGit: false }));
  expect(gitPanelMounted).not.toHaveBeenCalled();
  expect(workStatus).not.toHaveBeenCalled();
});

it("renders dynamic open-tabs-only header (never all 8 static legacy tabs) and opens tabs on demand", async () => {
  const view = render(<RightPanel cwd="/tmp/folder" isGit={false} />);
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(within(tablist).queryAllByRole("tab")).toHaveLength(0);

  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(within(tablist).getAllByRole("tab", { selected: true }).map((b) => b.textContent)).toEqual(["Files"]);

  // Switching to a Git repo keeps only the user's open tabs without auto-opening Checks or Review.
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" computer browser sessionId="s1" />);
  expect(screen.getByTestId("panel-core-tab-files")).toBeTruthy();
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-swarm")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-browser")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-computer")).toBeNull();

  // Opening Checks via the Hub overflow menu mounts BranchTab on demand.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByTestId("hub-menu-branch"));
  expect(screen.getByTestId("panel-core-tab-branch")).toBeTruthy();
  expect(screen.getByText("Branch overview")).toBeTruthy();

  // Roving arrow-key navigation across open tabs inside the tablist.
  const branchTab = screen.getByTestId("panel-core-tab-branch");
  const filesTab = screen.getByTestId("panel-core-tab-files");
  branchTab.focus();
  fireEvent.keyDown(branchTab, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(filesTab);
  fireEvent.keyDown(filesTab, { key: "End" });
  expect(document.activeElement).toBe(branchTab);
  fireEvent.keyDown(branchTab, { key: "Home" });
  expect(document.activeElement).toBe(filesTab);

  // Closing open tabs falls back cleanly to the + New Tab launcher when none remain.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-branch"));
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("releases a clicked tab's tooltip but leaves keyboard focus on the selected tab", () => {
  render(<RightPanel cwd="/bots/b1" isGit={false} botPage={<p>Its work</p>} sessionId="bot-chat" />);
  const tab = screen.getByTestId("panel-core-tab-bot");
  act(() => tab.focus());
  fireEvent.click(tab, { detail: 0 });
  expect(document.activeElement).toBe(tab);
  fireEvent.click(tab, { detail: 1 });
  expect(document.activeElement).not.toBe(tab);
});

it("blurs pointer clicks on New tab and Maximize panel buttons while preserving keyboard focus", () => {
  render(<RightPanel cwd="/bots/b1" isGit={false} botPage={<p>Its work</p>} sessionId="bot-chat-header-blur" />);
  for (const testId of ["right-panel-new-tab", "right-panel-maximize"]) {
    const button = screen.getByTestId(testId);
    act(() => button.focus());
    fireEvent.click(button, { detail: 0 });
    expect(document.activeElement).toBe(button);
    fireEvent.click(button, { detail: 1 });
    expect(document.activeElement).not.toBe(button);
  }
});

it("opens a bot's chat on the Bot tab, its first, and offers it again in the launcher once closed", () => {
  render(<RightPanel cwd="/bots/b1" isGit={false} gitNote="No repository here" botPage={<p>Its work</p>} browser terminals sessionId="bot-chat" />);
  const tabs = () => within(screen.getByRole("tablist", { name: "Panel views" })).getAllByRole("tab").map((item) => item.textContent);
  expect(tabs()).toEqual(["Bot"]);
  expect(screen.getByTestId("panel-core-tab-bot").getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("panel-bot").textContent).toBe("Its work");
  // Why there is no repository is said where the entries that need one are missing: in the launcher, and only there.
  expect(screen.queryByTestId("panel-no-repository")).toBeNull();

  act(() => showPanelTab("files"));
  expect(tabs()).toEqual(["Bot", "Files"]);
  expect(screen.queryByTestId("panel-no-repository")).toBeNull();
  expect(screen.getByTestId("panel-bot").className).toContain("hidden");

  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  fireEvent.click(screen.getByTestId("panel-core-tab-close-bot"));
  expect(screen.queryByTestId("panel-bot")).toBeNull();
  expect(screen.getByTestId("panel-no-repository").textContent).toBe("No repository here");
  fireEvent.click(screen.getByTestId("hub-open-bot"));
  expect(screen.getByTestId("panel-bot")).toBeTruthy();
});

it("opens a bot's chat on the tab asked for before it was drawn, with the Bot tab before it", () => {
  showPanelTab("browser");
  render(<RightPanel cwd="/bots/b1" isGit={false} botPage={<p>Its work</p>} browser sessionId="bot-asked" />);
  expect(within(screen.getByRole("tablist", { name: "Panel views" })).getAllByRole("tab").map((item) => item.textContent)).toEqual(["Bot", "Browser"]);
  expect(screen.getByTestId("panel-core-tab-browser").getAttribute("aria-selected")).toBe("true");
});

it("keeps the bot's page mounted from one of its chats to the next, and each chat's own tabs", () => {
  const mounted = vi.fn();
  function Page() {
    useEffect(() => { mounted(); }, []);
    return <p>Its work</p>;
  }
  const page = <Page />;
  const view = (sessionId: string) => <RightPanel cwd="/bots/b1" isGit={false} botPage={page} browser sessionId={sessionId} />;
  const { rerender } = render(view("chat-a"));
  act(() => showPanelTab("files"));
  rerender(view("chat-b"));
  expect(screen.getByTestId("panel-core-tab-bot").getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  rerender(view("chat-a"));
  expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");
  expect(mounted).toHaveBeenCalledTimes(1);
});

it("does not draw the bot's page again for an event of the open turn", () => {
  const drawn = vi.fn();
  function Page() { drawn(); return <p>Its work</p>; }
  const page = <Page />;
  const view = (version: number) => <RightPanel cwd="/bots/b1" isGit={false} botPage={page} sessionId="chat-live" events={[]} version={version} live />;
  const { rerender } = render(view(1));
  const before = drawn.mock.calls.length;
  for (let version = 2; version < 12; version++) rerender(view(version));
  expect(drawn).toHaveBeenCalledTimes(before);
});

it("has no Bot tab for any other session, even when one is asked for", async () => {
  showPanelTab("bot");
  render(<RightPanel cwd="/repo" isGit branch="main" browser sessionId="plain" />);
  expect(screen.queryByTestId("panel-core-tab-bot")).toBeNull();
  expect(screen.queryByTestId("hub-open-bot")).toBeNull();
  act(() => showPanelTab("bot"));
  expect(screen.queryByTestId("panel-core-tab-bot")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("opens a requested tab directly when showPanelTab is called while mounted", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" browser sessionId="s-explicit" />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();

  act(() => showPanelTab("changes"));
  expect(screen.getByTestId("panel-core-tab-changes").getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText("Commit changes")).toBeTruthy();

  act(() => showPanelTab("browser"));
  expect(screen.getByTestId("panel-core-tab-browser").getAttribute("aria-selected")).toBe("true");
});

it("keeps a Checks tab for a cloud workspace when programmatically opened, showing its pull request alone", () => {
  const source = { cloud: true, key: "cloud:w|repo", workStatus: workStatus } as never;
  workStatus.mockResolvedValue({ branch: "main" });
  showPanelTab("branch");
  render(<RightPanel cwd="/w" branch="main" gitSource={source} />);
  expect(screen.getByTestId("panel-core-tab-branch")).toBeTruthy();
  expect(screen.getByText("Pull request only")).toBeTruthy();
});

it("attaches the Computer tab to the tab on screen and its own conversation when opened via showPanelTab", () => {
  showPanelTab("computer");
  render(
    <RightPanel
      cwd="/repo"
      isGit={false}
      computer
      sessionId="session"
      mentionTabId="persisted-tab"
      computerTab={{ tabId: "shown-tab", conversation: "shown-conversation" }}
    />,
  );
  expect(screen.getByTestId("panel-core-tab-computer")).toBeTruthy();
  expect(computerPanel).toHaveBeenLastCalledWith(
    expect.objectContaining({ context: { sessionId: "session", tabId: "shown-tab", conversation: "shown-conversation" } }),
  );
});

it("frames the body inside an inset sheet card, shows the collapsed bottom dock by default, supports direct hide, and keyboard resizes", async () => {
  const { clampPanelWidth } = await import("./RightPanel");
  const { setPrefs } = await import("@/lib/prefs");
  expect(clampPanelWidth(400, 760, 200)).toBe(240);

  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals computer browser sessionId="s1" />);
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(tablist.className).toContain("overflow-x-auto");
  expect(tablist.className).toContain("min-w-0");
  expect(document.querySelector("[data-right-panel-sheet]")).toBeTruthy();

  // Bottom TerminalDock is shown by default (collapsed bar) and receives onHideDock.
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();
  expect(terminalDockMounted).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1", cwd: "/repo", onHideDock: expect.any(Function) }));

  const separator = screen.getByRole("separator", { name: "Resize right panel" });
  expect(separator.tabIndex).toBe(0);
  fireEvent.keyDown(separator, { key: "ArrowLeft" });
  expect(document.documentElement.style.getPropertyValue("--panel-w")).toBe("376px");

  // Direct Hide button on TerminalDock hides the dock and saves panelTerminalDock: false.
  fireEvent.click(screen.getByTestId("mock-terminal-dock-hide"));
  expect(setPrefs).toHaveBeenLastCalledWith({ panelTerminalDock: false, panelTerminalOpen: false });
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals computer browser sessionId="s1" version={1} />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();

  // Respects explicit panelTerminalDock: false on fresh mount.
  view.unmount();
  prefsState.panelTerminalDock = false;
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s1" />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();
});

it("persists explicit Hide bottom terminal dock across session switches and remounts, and restores in 1 click via More menu", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s-hide-a" />);
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();

  // Direct Hide from TerminalDock persists panelTerminalDock: false.
  fireEvent.click(screen.getByTestId("mock-terminal-dock-hide"));
  expect(setPrefs).toHaveBeenLastCalledWith({ panelTerminalDock: false, panelTerminalOpen: false });

  // Switching to another session keeps the dock hidden.
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s-hide-b" />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();

  // Unmounting and remounting keeps the dock hidden.
  view.unmount();
  const remounted = render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s-hide-b" />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();

  // + Hub -> More -> Show bottom terminal dock restores it in 1 click.
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByTestId("hub-toggle-legacy-dock"));
  expect(setPrefs).toHaveBeenLastCalledWith({ panelTerminalDock: true, panelTerminalOpen: true });
  remounted.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s-hide-b" version={1} />);
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();
});

it("shows the bottom dock whenever something unfolds it from a hidden state, keeps it pinned when folded, and saves the + menu switch", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  prefsState.panelTerminalDock = false;
  const props = { cwd: "/repo", isGit: true, branch: "main", terminals: true, sessionId: "s1" } as const;
  const view = render(<RightPanel {...props} dock={<div data-testid="machine-dock">Machine terminals</div>} />);
  expect(screen.queryByTestId("machine-dock")).toBeNull();

  // "Move to dock", "Show setup log", a run or a machine terminal unfold the dock through panelTerminalOpen.
  prefsState.panelTerminalOpen = true;
  view.rerender(<RightPanel {...props} dock={<div data-testid="machine-dock">Machine terminals</div>} />);
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();
  expect(screen.getByTestId("machine-dock")).toBeTruthy();
  // Unfolding pins it, saved, so folding it keeps its tab row (Setup, Run, Device) on screen.
  expect(setPrefs).toHaveBeenCalledWith({ panelTerminalDock: true });
  prefsState.panelTerminalOpen = false;
  view.rerender(<RightPanel {...props} dock={<div data-testid="machine-dock">Machine terminals</div>} />);
  expect(screen.getByTestId("machine-dock")).toBeTruthy();

  // The + menu's switch hides it and saves that, and shows it again unfolded. With no tab open the
  // launcher is already on screen, so there is no + to click first.
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByTestId("hub-toggle-legacy-dock"));
  expect(setPrefs).toHaveBeenLastCalledWith({ panelTerminalDock: false, panelTerminalOpen: false });
  view.rerender(<RightPanel {...props} dock={<div data-testid="machine-dock">Machine terminals</div>} />);
  expect(screen.queryByTestId("machine-dock")).toBeNull();
});

it("never reopens a closed core tab when an auxiliary tab closes", async () => {
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s1" />);
  const tabs = () => within(screen.getByRole("tablist", { name: "Panel views" })).getAllByRole("tab").map((tab) => tab.textContent);
  const selected = () => within(screen.getByRole("tablist", { name: "Panel views" })).queryAllByRole("tab", { selected: true }).map((tab) => tab.textContent);

  // Review and Files open from the default Hub, Files shown; Terminal 1 from +.
  fireEvent.click(screen.getByTestId("hub-open-changes"));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(selected()).toEqual(["Files"]);
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(selected()).toEqual(["Terminal 1"]));
  const termPane = getTerminalState().panes.find((pane) => pane.sessionId === "s1")!;

  // Closing Files while Terminal 1 is shown, then Terminal 1, lands on Changes.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  fireEvent.click(screen.getByTestId(`panel-terminal-tab-close-${termPane.id}`));
  await waitFor(() => expect(tabs()).toEqual(["Changes"]));
  expect(selected()).toEqual(["Changes"]);
});

it("never reopens a closed core tab when a subagent tab closes or the + launcher toggles back", () => {
  setActiveSwarmId("swarm-1");
  showPanelTab("branch");
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s1" />);
  const tablist = () => screen.getByRole("tablist", { name: "Panel views" });
  const tabs = () => within(tablist()).getAllByRole("tab").map((tab) => tab.textContent);
  const selected = () => within(tablist()).queryAllByRole("tab", { selected: true }).map((tab) => tab.textContent);

  // Checks, Files and Swarm open; Swarm shown, then a subagent tab from its board.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-files"));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-swarm"));
  fireEvent.click(screen.getByRole("button", { name: "Jump worker" }));
  expect(selected()).toEqual(["@worker-1"]);

  // Closing Swarm (the pick) behind the subagent tab, then the subagent tab, lands on Files.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-swarm"));
  fireEvent.click(screen.getByTestId("panel-subagent-tab-close-worker-1"));
  expect(tabs()).toEqual(["Checks", "Files"]);
  expect(selected()).toEqual(["Files"]);

  // From the + launcher, closing Files behind it and toggling + back lands on Checks.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(tabs()).toEqual(["Checks"]);
  expect(selected()).toEqual(["Checks"]);
});

it("scopes tabs per session: fresh sessions open on the Hub and returning restores only still-open tabs", async () => {
  showPanelTab("branch");
  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="a" />);
  const tabs = () => within(screen.getByRole("tablist", { name: "Panel views" })).queryAllByRole("tab").map((tab) => tab.textContent);
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-files"));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(tabs()).toEqual(["Checks", "Files", "Terminal 1"]));
  // Files (remembered for "a") closes behind the Terminal 1 tab.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  expect(tabs()).toEqual(["Checks", "Terminal 1"]);

  // Switching to session "b" with no explicitly opened tabs shows the + Hub with zero tabs.
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="b" />);
  expect(tabs()).toEqual([]);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();

  // Returning to session "a" restores only the still-open Checks and Terminal 1 tabs (never the closed Files tab).
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="a" />);
  expect(tabs()).toEqual(["Checks", "Terminal 1"]);
});

it("renders the first-class Swarm tab synced with activeSwarmId and inspects workers in the right panel without focusing workspace tabs", () => {
  setActiveSwarmId("swarm-live-77");
  showPanelTab("swarm");
  render(<RightPanel cwd="/repo" isGit sessionId="session-1" />);

  expect(screen.getByTestId("panel-swarm")).toBeTruthy();
  expect(screen.getByTestId("mock-live-swarm-board").textContent).toContain("Swarm:swarm-live-77");
  expect(screen.getByTestId("panel-swarm-active")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Jump worker" }));
  expect(openWorkerChatMock).not.toHaveBeenCalled();
  // Clicking a worker opens a switchable closeable Subagent tab right inside the RightPanel.
  expect(screen.getByTestId("panel-subagent-tab-worker-1")).toBeTruthy();
  expect(screen.getByTestId("panel-hub-subagent-worker-1")).toBeTruthy();

  // Cross-session worker selection also stays inside the right panel without switching workspace tabs.
  fireEvent.click(screen.getByTestId("panel-core-tab-swarm"));
  fireEvent.click(screen.getByRole("button", { name: "Jump remote worker" }));
  expect(openWorkerChatMock).not.toHaveBeenCalled();
  expect(screen.getByTestId("panel-subagent-tab-worker-2")).toBeTruthy();
  expect(screen.getByTestId("panel-hub-subagent-worker-2")).toBeTruthy();

  // An agent's page leads to where its model is switched and it is stopped, on the team's own tab.
  fireEvent.click(screen.getByRole("button", { name: "Switch model or stop" }));
  expect(screen.getByTestId("panel-swarm")).toBeTruthy();
  expect(shownSwarmTab("swarm-live-77")).toBe("members");
  fireEvent.click(screen.getByTestId("panel-subagent-tab-worker-2"));

  // Explicit "Focus session tab" action inside the subagent inspector still jumps on demand.
  fireEvent.click(screen.getByRole("button", { name: "Focus session tab" }));
  expect(openWorkerChatMock).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-other", tabId: "tab-worker-2" }), "session-1");

  fireEvent.click(screen.getByTestId("panel-subagent-tab-close-worker-2"));
  expect(screen.queryByTestId("panel-subagent-tab-worker-2")).toBeNull();
  fireEvent.click(screen.getByTestId("panel-subagent-tab-close-worker-1"));
  expect(screen.queryByTestId("panel-subagent-tab-worker-1")).toBeNull();
});

it("marks each worker tab with the shared status pinwheel: busy turns, held up by another worker is neutral, never red", () => {
  setActiveSwarmId("swarm-live-77");
  showPanelTab("swarm");
  render(<RightPanel cwd="/repo" isGit sessionId="session-1" />);
  const glyph = (name: string) =>
    screen.getByTestId(`panel-subagent-tab-${name}`).querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel");

  fireEvent.click(screen.getByRole("button", { name: "Jump busy worker" }));
  expect(glyph("worker-busy")).toBe("working");
  fireEvent.click(screen.getByTestId("panel-core-tab-swarm"));
  fireEvent.click(screen.getByRole("button", { name: "Jump held worker" }));
  expect(glyph("worker-held")).toBe("stopped");
  expect(screen.getByTestId("panel-subagent-tab-worker-held").innerHTML).not.toContain("destructive");
});

it("supports the vertical + New Tab launcher (search, URL launch, actions), closeable auxiliary tabs, maximize, and close", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  render(<RightPanel cwd="/repo" isGit branch="main" terminals browser sessionId="session-2" />);

  // Header controls: +, Maximize, Close
  const maxBtn = screen.getByTestId("right-panel-maximize");
  const aside = document.querySelector("[data-right-panel]")!;
  expect(aside.getAttribute("data-maximized")).toBe("false");
  fireEvent.click(maxBtn);
  expect(aside.getAttribute("data-maximized")).toBe("true");
  fireEvent.click(maxBtn);
  expect(aside.getAttribute("data-maximized")).toBe("false");

  // The + New Tab launcher is already open with no tab (compact horizontal strip + More overflow menu,
  // no legacy "Side Panel Hub" heading), so the header shows no + yet.
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByText("Side Panel Hub")).toBeNull();
  expect(screen.getByTestId("hub-search-input")).toBeTruthy();
  expect(screen.getByTestId("hub-action-list")).toBeTruthy();
  expect(screen.getByTestId("hub-open-changes")).toBeTruthy();
  expect(screen.getByTestId("hub-open-files")).toBeTruthy();
  expect(screen.getByTestId("hub-open-terminal")).toBeTruthy();
  expect(screen.getByTestId("hub-open-browser")).toBeTruthy();
  expect(screen.getByTestId("hub-open-side-question")).toBeTruthy();
  expect(screen.getByTestId("hub-open-swarm")).toBeTruthy();
  expect(screen.getByTestId("hub-overflow-menu")).toBeTruthy();

  // Search filters rows live and typing a URL opens Browser
  fireEvent.change(screen.getByTestId("hub-search-input"), { target: { value: "localhost:5173" } });
  expect(screen.getByTestId("hub-open-url")).toBeTruthy();
  fireEvent.click(screen.getByTestId("hub-open-url"));
  expect(openBrowserPageMock).toHaveBeenCalledWith("/repo", "http://localhost:5173");
  expect(screen.getByTestId("panel-core-tab-browser")).toBeTruthy();

  // Open Side Question as a closeable tab and add a note
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-side-question"));
  expect(screen.getByTestId("panel-hub-tab-side-question")).toBeTruthy();
  expect(screen.getByTestId("panel-hub-side-question")).toBeTruthy();
  fireEvent.change(screen.getByTestId("side-question-input"), {
    target: { value: "Check edge cases for split resize?" },
  });
  fireEvent.click(screen.getByTestId("side-question-submit"));
  expect(screen.getByTestId("panel-hub-side-question").textContent).toContain(
    "Check edge cases for split resize?",
  );
  fireEvent.click(screen.getByTestId("panel-hub-tab-close-side-question"));
  expect(screen.queryByTestId("panel-hub-tab-side-question")).toBeNull();

  // Open Terminal directly & Plugins from + launcher
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(1));
  const spawnedPane = getTerminalState().panes.find((pane) => pane.sessionId === "session-2")!;
  expect(screen.getByTestId(`panel-terminal-tab-${spawnedPane.id}`)).toBeTruthy();
  expect(await screen.findByTestId(`mock-terminal-view-${spawnedPane.id}`)).toBeTruthy();
  expect(screen.queryByText("Open shell terminal")).toBeNull();

  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-plugins"));
  expect(screen.getByTestId("panel-hub-plugins")).toBeTruthy();

  // Close right panel
  fireEvent.click(screen.getByTestId("right-panel-close"));
  expect(setPrefs).toHaveBeenCalledWith({ panelOpen: false });
});

it("pins + button outside scrollable tablist, clears maximized on resize, preserves Side Question state across tab switches, and scopes tabs per session", () => {
  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals browser sessionId="session-a" />);

  // + New Tab button (shown once a tab is open) sits outside the scrollable tablist so it never scrolls off-screen.
  fireEvent.click(screen.getByTestId("hub-open-files"));
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  const newTabBtn = screen.getByTestId("right-panel-new-tab");
  expect(tablist.contains(newTabBtn)).toBe(false);

  // Sheet uses @container without redundant outer rounded inset card margins.
  const sheet = document.querySelector("[data-right-panel-sheet]")!;
  expect(sheet.className).toContain("@container");

  // Keyboard resize clears maximized state cleanly.
  const aside = document.querySelector("[data-right-panel]")!;
  fireEvent.click(screen.getByTestId("right-panel-maximize"));
  expect(aside.getAttribute("data-maximized")).toBe("true");
  fireEvent.keyDown(screen.getByRole("separator", { name: "Resize right panel" }), { key: "ArrowRight" });
  expect(aside.getAttribute("data-maximized")).toBe("false");

  // Side Question scratch notes survive switching to another tab and back.
  fireEvent.click(newTabBtn);
  fireEvent.click(screen.getByTestId("hub-open-side-question"));
  fireEvent.change(screen.getByTestId("side-question-input"), { target: { value: "Keep me alive" } });
  fireEvent.click(screen.getByTestId("side-question-submit"));
  expect(screen.getByTestId("panel-hub-side-question").textContent).toContain("Keep me alive");
  fireEvent.click(screen.getByTestId("panel-core-tab-files"));
  fireEvent.click(screen.getByTestId("panel-hub-tab-side-question"));
  expect(screen.getByTestId("panel-hub-side-question").textContent).toContain("Keep me alive");

  // Switching to a different defined session scopes open tabs per session and opens on the Hub.
  expect(screen.getByTestId("panel-core-tab-files")).toBeTruthy();
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals browser sessionId="session-b" />);
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.queryByTestId("panel-hub-tab-side-question")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("never auto-opens Review, Checks, or Files on fresh mount even when previously remembered", () => {
  const source = { cloud: true, key: "cloud:w|repo", workStatus } as never;
  workStatus.mockResolvedValue({ branch: "main" });
  rememberPanelTab("cloud-session", "changes");
  const cloudView = render(<RightPanel cwd="/w" branch="main" sessionId="cloud-session" gitSource={source} />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(screen.queryByText("Commit changes")).toBeNull();
  cloudView.unmount();

  rememberPanelTab("local-session", "branch");
  const localView = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="local-session" />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.queryByText("Commit changes")).toBeNull();

  // Switching to another session with a remembered changes tab also opens on the Hub.
  rememberPanelTab("local-session-2", "changes");
  localView.rerender(<RightPanel cwd="/repo" isGit branch="main" sessionId="local-session-2" />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();

  // Explicitly opening Review from the Hub mounts ChangesPanel on demand.
  fireEvent.click(screen.getByTestId("hub-open-changes"));
  expect(screen.getByTestId("panel-core-tab-changes").getAttribute("aria-selected")).toBe("true");
  expect(screen.getByText("Commit changes")).toBeTruthy();
});

it("resolves a persisted session swarm when opening + -> Swarm while activeSwarmId starts as null", async () => {
  tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "swarm_list") {
      return [
        {
          swarmId: "swarm-persisted-99",
          title: "Persisted session swarm",
          goal: "Audit open issues",
          rootDir: "/repo",
          workerCount: 2,
          activeWorkerCount: 1,
          messageCount: 3,
          latestSeq: 3,
          createdAt: "2026-12-05T09:00:00Z",
          updatedAt: "2026-12-05T10:00:00Z",
        },
      ];
    }
    if (cmd === "swarm_get_snapshot" && args?.swarmId === "swarm-persisted-99") {
      return {
        swarmId: "swarm-persisted-99",
        title: "Persisted session swarm",
        goal: "Audit open issues",
        rootDir: "/repo",
        lastReadSeq: 0,
        createdAt: "2026-12-05T09:00:00Z",
        updatedAt: "2026-12-05T10:00:00Z",
        workers: [
          {
            id: "m-coord",
            name: "coordinator",
            role: "Coordinator",
            model: "claude-opus-4-6",
            state: "waiting",
            ownedSlice: "Coordinate",
            workspaceMode: "inherit",
            machineTarget: { kind: "local", hostId: "local" },
            sessionId: "sess-with-swarm",
            tabId: "tab-coord",
            lastPostSeq: 1,
          },
          {
            id: "m-w1",
            name: "worker-1",
            role: "Worker",
            model: "claude-sonnet-4-6",
            state: "working",
            ownedSlice: "Slice 1",
            workspaceMode: "share",
            machineTarget: { kind: "local", hostId: "local" },
            sessionId: "sess-with-swarm",
            tabId: "tab-w1",
            lastPostSeq: 2,
          },
        ],
        threads: [],
        tasks: [],
        messages: [],
      };
    }
    return [];
  });

  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="sess-with-swarm" />);

  // Open Swarm from the launcher (shown with no tab open) while global activeSwarmId is still null.
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  fireEvent.click(screen.getByTestId("hub-open-swarm"));

  await waitFor(() => {
    expect(screen.getByTestId("mock-live-swarm-board").textContent).toContain("Swarm:swarm-persisted-99");
  });
  expect(screen.getByTestId("panel-swarm-active")).toBeTruthy();
});

it("never auto-expands the legacy bottom dock on session load from stale panelTerminalOpen prefs", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  prefsState.panelTerminalOpen = true;
  prefsState.panelTerminalDock = false;

  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-stale-dock" />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();
  expect(terminalDockMounted).not.toHaveBeenCalled();
  expect(setPrefs).toHaveBeenCalledWith({ panelTerminalOpen: false });
  expect(setPrefs).not.toHaveBeenCalledWith({ panelTerminalDock: true });

  // Once settled, an explicit + -> Show bottom terminal dock action still opens it cleanly.
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-stale-dock" />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByTestId("hub-toggle-legacy-dock"));
  expect(setPrefs).toHaveBeenLastCalledWith({ panelTerminalDock: true, panelTerminalOpen: true });
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-stale-dock" />);
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();
});

it("uses onClose instead of mutating prefs.panelOpen when provided", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  vi.mocked(setPrefs).mockClear();
  const onClose = vi.fn();

  render(<RightPanel cwd="/repo" isGit branch="main" onClose={onClose} />);
  fireEvent.click(screen.getByTestId("right-panel-close"));

  expect(onClose).toHaveBeenCalledTimes(1);
  expect(setPrefs).not.toHaveBeenCalledWith({ panelOpen: false });
});

it("opens files from FileTree directly as top-level RightPanel tabs without creating center editor tabs", async () => {
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-files" />);

  // Open Files tree from the Hub and click a file inside it.
  fireEvent.click(screen.getByTestId("hub-open-files"));
  fireEvent.click(screen.getByRole("button", { name: "Open src/app.ts" }));

  const appTab = screen.getByTestId("panel-file-tab-src/app.ts");
  expect(appTab.getAttribute("aria-selected")).toBe("true");
  expect(appTab.textContent).toContain("app.ts");
  const appViewer = await screen.findByTestId("mock-file-viewer-src/app.ts");
  expect(appViewer.getAttribute("data-visible")).toBe("true");

  // Stored as a panel-only editor: never a center workspace tab and never selects a center review tab.
  const entries = getEditors().editors.filter((entry) => entry.sessionId === "sess-files");
  expect(entries).toHaveLength(1);
  expect(isPanelEditor(entries[0]!)).toBe(true);
  expect(isTabEditor(entries[0]!)).toBe(false);
  expect(getEditors().active["sess-files"]).toBeUndefined();
  expect(getTerminalState().selected["sess-files"]).toBeUndefined();

  // Open a second file from Files: both stay mounted, inactive hidden.
  fireEvent.click(screen.getByTestId("panel-core-tab-files"));
  fireEvent.click(screen.getByRole("button", { name: "Open README.md" }));
  const readmeTab = screen.getByTestId("panel-file-tab-README.md");
  expect(readmeTab.getAttribute("aria-selected")).toBe("true");
  const readmeViewer = await screen.findByTestId("mock-file-viewer-README.md");
  expect(readmeViewer.getAttribute("data-visible")).toBe("true");
  expect(screen.getByTestId("mock-file-viewer-src/app.ts").getAttribute("data-visible")).toBe("false");

  // + toggle from a file tab returns directly to that file tab.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.getByTestId("hub-open-files-section").textContent).toContain("app.ts");
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("panel-file-tab-README.md").getAttribute("aria-selected")).toBe("true");

  // Closing the active file tab focuses the sibling file tab; closing all tabs returns to the Hub.
  fireEvent.click(screen.getByTestId("panel-file-tab-close-README.md"));
  await waitFor(() => expect(screen.queryByTestId("panel-file-tab-README.md")).toBeNull());
  expect(screen.getByTestId("panel-file-tab-src/app.ts").getAttribute("aria-selected")).toBe("true");

  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  fireEvent.click(screen.getByTestId("panel-file-tab-close-src/app.ts"));
  await waitFor(() => expect(screen.queryByTestId("panel-file-tab-src/app.ts")).toBeNull());
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("spawns direct multi-tab top-level terminals from the + Hub with no splash screen or nested tab bar", async () => {
  // Without terminals support, the Hub lists no Terminal.
  const disabledView = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="sess-no-term" />);
  expect(screen.queryByTestId("hub-open-terminal")).toBeNull();
  disabledView.unmount();

  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-terms" />);
  expect((screen.getByTestId("hub-open-terminal") as HTMLButtonElement).disabled).toBe(false);

  // First click spawns Terminal 1 directly in the top strip (no splash, no inner tab bar).
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(1));
  const firstPane = getTerminalState().panes.find((pane) => pane.sessionId === "sess-terms")!;
  expect(firstPane.title).toBe("Terminal 1");
  expect(screen.getByTestId(`panel-terminal-tab-${firstPane.id}`).textContent).toBe("Terminal 1");
  expect(screen.getByTestId(`panel-terminal-tab-${firstPane.id}`).getAttribute("aria-selected")).toBe("true");
  expect(await screen.findByTestId(`mock-terminal-view-${firstPane.id}`)).toBeTruthy();
  expect(screen.getByTestId(`mock-terminal-view-${firstPane.id}`).getAttribute("data-visible")).toBe("true");
  expect(screen.queryByText("Open shell terminal")).toBeNull();
  expect(screen.queryByTestId("hub-terminal-new")).toBeNull();
  expect(screen.queryByTestId("hub-terminal-launch")).toBeNull();

  // Clicking + -> Terminal a second time spawns Terminal 2 as a second top-level tab beside Terminal 1.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(2));
  const sessionPanes = getTerminalState().panes.filter((pane) => pane.sessionId === "sess-terms");
  expect(sessionPanes.map((pane) => pane.title)).toEqual(["Terminal 1", "Terminal 2"]);
  const secondPane = sessionPanes[1]!;

  expect(screen.getByTestId(`panel-terminal-tab-${firstPane.id}`).getAttribute("aria-selected")).toBe("false");
  expect(screen.getByTestId(`panel-terminal-tab-${secondPane.id}`).getAttribute("aria-selected")).toBe("true");
  expect(await screen.findByTestId(`mock-terminal-view-${secondPane.id}`)).toBeTruthy();
  // Both terminals stay mounted while switching so scrollback and processes survive.
  expect(screen.getByTestId(`mock-terminal-view-${firstPane.id}`).getAttribute("data-visible")).toBe("false");
  expect(screen.getByTestId(`mock-terminal-view-${secondPane.id}`).getAttribute("data-visible")).toBe("true");

  // Switching back to Terminal 1 keeps both mounted and flips visibility cleanly.
  fireEvent.click(screen.getByTestId(`panel-terminal-tab-${firstPane.id}`));
  expect(screen.getByTestId(`mock-terminal-view-${firstPane.id}`).getAttribute("data-visible")).toBe("true");
  expect(screen.getByTestId(`mock-terminal-view-${secondPane.id}`).getAttribute("data-visible")).toBe("false");

  // + toggle from Terminal 1 returns directly to Terminal 1.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId(`panel-terminal-tab-${firstPane.id}`).getAttribute("aria-selected")).toBe("true");

  // Closing Terminal 1 kills its shell and focuses Terminal 2; closing Terminal 2 returns to the Hub.
  fireEvent.click(screen.getByTestId(`panel-terminal-tab-close-${firstPane.id}`));
  await waitFor(() => expect(ptyKill).toHaveBeenCalledWith(firstPane.id));
  expect(screen.queryByTestId(`panel-terminal-tab-${firstPane.id}`)).toBeNull();
  expect(screen.getByTestId(`panel-terminal-tab-${secondPane.id}`).getAttribute("aria-selected")).toBe("true");

  fireEvent.click(screen.getByTestId(`panel-terminal-tab-close-${secondPane.id}`));
  await waitFor(() => expect(ptyKill).toHaveBeenCalledWith(secondPane.id));
  expect(screen.queryByTestId(`panel-terminal-tab-${secondPane.id}`)).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("preserves open right-panel terminal and file tabs across RightPanel unmount/remount without orphaning PTYs", async () => {
  const first = render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-remount" />);

  // Open Terminal 1, Terminal 2, and a file tab.
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(2));

  const panes = getTerminalState().panes.filter((pane) => pane.sessionId === "sess-remount");
  expect(panes.map((pane) => pane.title)).toEqual(["Terminal 1", "Terminal 2"]);
  const [term1, term2] = panes;
  expect(screen.getByTestId(`panel-terminal-tab-${term2!.id}`).getAttribute("aria-selected")).toBe("true");

  // Unmount RightPanel (simulating closing the panel or AppShell remounting on session switch).
  first.unmount();

  // Remount for the same session: both Terminal 1 and Terminal 2 return in the top strip with Terminal 2 active.
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-remount" />);
  expect(screen.getByTestId(`panel-terminal-tab-${term1!.id}`).textContent).toBe("Terminal 1");
  expect(screen.getByTestId(`panel-terminal-tab-${term2!.id}`).textContent).toBe("Terminal 2");
  expect(screen.getByTestId(`panel-terminal-tab-${term2!.id}`).getAttribute("aria-selected")).toBe("true");
  expect(await screen.findByTestId(`mock-terminal-view-${term2!.id}`)).toBeTruthy();
  expect(ptySpawn).toHaveBeenCalledTimes(2);
});

it("truncates long terminal and subagent tab labels with tooltips and scrolls overflowing tab strips via vertical wheel", async () => {
  setActiveSwarmId("swarm-1");
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-overflow" />);

  // Spawn a terminal and simulate a long OSC title update.
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(1));
  const pane = getTerminalState().panes.find((entry) => entry.sessionId === "sess-overflow")!;
  const longOscTitle = "user@production-build-host:~/workspace/packages/extremely-long-terminal-osc-title";
  renameTerminal(pane.id, longOscTitle);

  const termTab = screen.getByTestId(`panel-terminal-tab-${pane.id}`);
  await waitFor(() => expect(termTab.getAttribute("title")).toBe(longOscTitle));
  const termLabel = termTab.querySelector("span");
  expect(termLabel?.textContent).toBe(longOscTitle);
  expect(termLabel?.className).toContain("max-w-32");
  expect(termLabel?.className).toContain("truncate");

  // Open a subagent tab and verify its label also truncates with a full-name title tooltip.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-swarm"));
  fireEvent.click(screen.getByRole("button", { name: "Jump worker" }));
  const subagentTab = screen.getByTestId("panel-subagent-tab-worker-1");
  expect(subagentTab.getAttribute("title")).toBe("@worker-1");
  const subagentLabel = [...subagentTab.querySelectorAll("span")].find((el) => el.textContent === "@worker-1");
  expect(subagentLabel?.className).toContain("max-w-32");
  expect(subagentLabel?.className).toContain("truncate");

  // Vertical mouse wheel over an overflowing tablist scrolls horizontally and prevents default vertical scroll.
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  let scrollWidth = 600;
  let clientWidth = 240;
  Object.defineProperty(tablist, "scrollWidth", { configurable: true, get: () => scrollWidth });
  Object.defineProperty(tablist, "clientWidth", { configurable: true, get: () => clientWidth });
  tablist.scrollLeft = 0;

  const verticalWheel = new WheelEvent("wheel", { deltaY: 90, deltaX: 0, bubbles: true, cancelable: true });
  tablist.dispatchEvent(verticalWheel);
  expect(verticalWheel.defaultPrevented).toBe(true);
  expect(tablist.scrollLeft).toBe(90);

  // Horizontal-dominant wheel passes through without hijacking.
  const horizontalWheel = new WheelEvent("wheel", { deltaY: 10, deltaX: 60, bubbles: true, cancelable: true });
  tablist.dispatchEvent(horizontalWheel);
  expect(horizontalWheel.defaultPrevented).toBe(false);
  expect(tablist.scrollLeft).toBe(90);

  // Non-overflowing tablist leaves vertical wheel untouched.
  scrollWidth = 200;
  clientWidth = 240;
  const nonOverflowWheel = new WheelEvent("wheel", { deltaY: 75, deltaX: 0, bubbles: true, cancelable: true });
  tablist.dispatchEvent(nonOverflowWheel);
  expect(nonOverflowWheel.defaultPrevented).toBe(false);
  expect(tablist.scrollLeft).toBe(90);
});

it("includes file and terminal tabs in Close other tabs and Close all tabs context menu actions", async () => {
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-ctx-close" />);

  // Open a core tab (Files), two file tabs, and a terminal tab.
  fireEvent.click(screen.getByTestId("hub-open-files"));
  fireEvent.click(screen.getByRole("button", { name: "Open src/app.ts" }));
  fireEvent.click(screen.getByTestId("panel-core-tab-files"));
  fireEvent.click(screen.getByRole("button", { name: "Open README.md" }));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(1));

  const pane = getTerminalState().panes.find((entry) => entry.sessionId === "sess-ctx-close")!;
  expect(screen.getByTestId("panel-core-tab-files")).toBeTruthy();
  expect(screen.getByTestId("panel-file-tab-src/app.ts")).toBeTruthy();
  expect(screen.getByTestId("panel-file-tab-README.md")).toBeTruthy();
  expect(screen.getByTestId(`panel-terminal-tab-${pane.id}`)).toBeTruthy();

  // Right-click a file tab and choose "Close other tabs": only src/app.ts remains; Files, README.md, and terminal close.
  fireEvent.contextMenu(screen.getByTestId("panel-file-tab-src/app.ts"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Close other tabs" }));

  await waitFor(() => {
    expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
    expect(screen.queryByTestId("panel-file-tab-README.md")).toBeNull();
    expect(screen.queryByTestId(`panel-terminal-tab-${pane.id}`)).toBeNull();
  });
  expect(ptyKill).toHaveBeenCalledWith(pane.id);
  expect(screen.getByTestId("panel-file-tab-src/app.ts").getAttribute("aria-selected")).toBe("true");

  // Reopen a terminal tab, then right-click the terminal tab and choose "Close all tabs": everything closes back to Hub.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  await waitFor(() => expect(ptySpawn).toHaveBeenCalledTimes(2));
  const pane2 = getTerminalState().panes.filter((entry) => entry.sessionId === "sess-ctx-close").at(-1)!;
  expect(screen.getByTestId(`panel-terminal-tab-${pane2.id}`)).toBeTruthy();

  fireEvent.contextMenu(screen.getByTestId(`panel-terminal-tab-${pane2.id}`));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Close all tabs" }));

  await waitFor(() => {
    expect(screen.queryByTestId("panel-file-tab-src/app.ts")).toBeNull();
    expect(screen.queryByTestId(`panel-terminal-tab-${pane2.id}`)).toBeNull();
  });
  expect(ptyKill).toHaveBeenCalledWith(pane2.id);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("closes unsaved file tabs one at a time and stops at the first cancelled discard, keeping the open tab (G3)", async () => {
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="sess-close-dirty" />);
  fireEvent.click(screen.getByTestId("hub-open-files"));
  fireEvent.click(screen.getByRole("button", { name: "Open src/app.ts" }));
  fireEvent.click(screen.getByTestId("panel-core-tab-files"));
  fireEvent.click(screen.getByRole("button", { name: "Open README.md" }));
  for (const entry of getEditors().editors.filter((item) => isPanelEditor(item))) setEditorDirty(entry.id, true);
  expect(screen.getByTestId("panel-file-tab-README.md").getAttribute("aria-selected")).toBe("true");

  fireEvent.contextMenu(screen.getByTestId("panel-file-tab-README.md"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Close all tabs" }));

  // One question at a time; cancelling it ends the whole close.
  await waitFor(() => expect(pendingConfirm()).not.toBeNull());
  const first = pendingConfirm()!;
  await act(async () => answerConfirm(first.id, "cancel"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(pendingConfirm()).toBeNull();
  expect(screen.getByTestId("panel-file-tab-src/app.ts")).toBeTruthy();
  expect(screen.getByTestId("panel-file-tab-README.md")).toBeTruthy();
  // Something stayed open, so the panel did not jump to the hub.
  expect(screen.queryByTestId("right-panel-new-tab-hub")).toBeNull();
  expect(screen.getByTestId("panel-file-tab-README.md").getAttribute("aria-selected")).toBe("true");

  // Agreeing to each closes them in turn.
  fireEvent.contextMenu(screen.getByTestId("panel-file-tab-README.md"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Close all tabs" }));
  for (let index = 0; index < 2; index++) {
    await waitFor(() => expect(pendingConfirm()).not.toBeNull());
    const ask = pendingConfirm()!;
    await act(async () => answerConfirm(ask.id, "action"));
  }
  await waitFor(() => expect(screen.queryByTestId("panel-file-tab-README.md")).toBeNull());
  expect(screen.queryByTestId("panel-file-tab-src/app.ts")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("wires onSendImageAnnotationsToChat and onSendCommentsToChat into ChangesPanel and suppresses them in read-only mode", () => {
  setDraft("tab-img-chat", "Existing context");
  const injectedSpy = vi.fn();
  const off = onDraftInjected("tab-img-chat", injectedSpy);
  try {
    render(
      <RightPanel
        cwd="/repo"
        isGit
        branch="main"
        sessionId="sess-img-wire"
        mentionTabId="tab-img-chat"
      />,
    );
    fireEvent.click(screen.getByTestId("hub-open-changes"));

    const lastProps = changesPanelProps.mock.calls.at(-1)?.[0] as {
      reviewTabId?: string | null;
      onSendCommentsToChat?: (prompt: string) => void;
      onSendImageAnnotationsToChat?: (prompt: string) => void;
    };
    expect(lastProps.reviewTabId).toBe("tab-img-chat");
    expect(typeof lastProps.onSendCommentsToChat).toBe("function");
    expect(typeof lastProps.onSendImageAnnotationsToChat).toBe("function");

    lastProps.onSendImageAnnotationsToChat?.("Image region #1: tighten spacing");
    expect(getDraft("tab-img-chat")).toBe("Existing context\n\nImage region #1: tighten spacing");
    expect(injectedSpy).toHaveBeenCalledTimes(1);

    // Explicit callbacks override the default draft injection and readOnlyReason disables both.
    cleanup();
    changesPanelProps.mockClear();
    const customImageSend = vi.fn();
    const customCommentSend = vi.fn();
    render(
      <RightPanel
        cwd="/repo"
        isGit
        branch="main"
        sessionId="sess-img-wire-2"
        mentionTabId="tab-img-chat"
        onSendCommentsToChat={customCommentSend}
        onSendImageAnnotationsToChat={customImageSend}
      />,
    );
    fireEvent.click(screen.getByTestId("hub-open-changes"));
    const customProps = changesPanelProps.mock.calls.at(-1)?.[0] as {
      onSendCommentsToChat?: (prompt: string) => void;
      onSendImageAnnotationsToChat?: (prompt: string) => void;
    };
    customProps.onSendImageAnnotationsToChat?.("Annotated frame");
    customProps.onSendCommentsToChat?.("Inline comment");
    expect(customImageSend).toHaveBeenCalledWith("Annotated frame");
    expect(customCommentSend).toHaveBeenCalledWith("Inline comment");

    cleanup();
    changesPanelProps.mockClear();
    render(
      <RightPanel
        cwd="/repo"
        isGit
        branch="main"
        sessionId="sess-img-ro"
        mentionTabId="tab-img-chat"
        readOnlyReason="Read-only preview"
        onSendCommentsToChat={customCommentSend}
        onSendImageAnnotationsToChat={customImageSend}
      />,
    );
    fireEvent.click(screen.getByTestId("hub-open-changes"));
    const roProps = changesPanelProps.mock.calls.at(-1)?.[0] as {
      reviewTabId?: string | null;
      onSendCommentsToChat?: (prompt: string) => void;
      onSendImageAnnotationsToChat?: (prompt: string) => void;
    };
    expect(roProps.reviewTabId).toBeNull();
    expect(roProps.onSendCommentsToChat).toBeUndefined();
    expect(roProps.onSendImageAnnotationsToChat).toBeUndefined();
  } finally {
    off();
    setDraft("tab-img-chat", "");
  }
});

it("uses OnyxSelect for multi-repository switching with zero native <select> elements", async () => {
  const onSelect = vi.fn();
  render(
    <RightPanel
      cwd="/repo"
      isGit
      branch="main"
      sessionId="sess-repo-select"
      repositories={{ list: ["apps/web", "packages/core"], selected: "apps/web", onSelect }}
    />,
  );

  expect(document.querySelector("select")).toBeNull();
  const repoPicker = screen.getByRole("combobox", { name: "Repository" });
  expect(repoPicker.textContent).toContain("apps/web");
  fireEvent.click(repoPicker);
  fireEvent.click(await screen.findByRole("option", { name: "packages/core" }));
  expect(onSelect).toHaveBeenCalledWith("packages/core");
});

it("selects a file the chat opened in the panel, mounted or drawn later", () => {
  const { unmount } = render(<RightPanel cwd="/repo" isGit branch="main" browser sessionId="sess-chat" />);
  act(() => showPanelTab("changes"));
  act(() => showPanelFile(openPanelFile("sess-chat", "/repo", "src/app.ts", undefined, "/repo")));
  expect(screen.getByTestId("panel-file-tab-src/app.ts").getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("panel-core-tab-changes").getAttribute("aria-selected")).toBe("false");
  unmount();

  showPanelFile(openPanelFile("sess-chat", "/repo", "README.md", undefined, "/repo"));
  render(<RightPanel cwd="/repo" isGit branch="main" browser sessionId="sess-chat" />);
  expect(screen.getByTestId("panel-file-tab-README.md").getAttribute("aria-selected")).toBe("true");
});

it("ignores a file opened for another session's panel", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" browser sessionId="sess-mine" />);
  act(() => showPanelFile(openPanelFile("sess-other", "/repo", "src/app.ts", undefined, "/repo")));
  expect(screen.queryByTestId("panel-file-tab-src/app.ts")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
});

it("deletes a session's workspace from the PR panel through the settling dialog, so it can move the session to the project", async () => {
  const { workspaceDeleteAction } = await import("./RightPanel");
  const dialogs = await import("@/lib/dialogs");
  vi.mocked(dialogs.openWorkspaceRemove).mockClear();
  vi.mocked(dialogs.openWorkspaceDelete).mockClear();
  workspaceDeleteAction({ projectPath: "/repo", name: "feature" }, "/repo/.wt/feature", "s-1")();
  expect(dialogs.openWorkspaceRemove).toHaveBeenCalledWith({ projectPath: "/repo", path: "/repo/.wt/feature", name: "feature", mode: "settle", sessionId: "s-1" });
  expect(dialogs.openWorkspaceDelete).not.toHaveBeenCalled();
  // With no session to move, it is a plain delete.
  workspaceDeleteAction({ projectPath: "/repo", name: "feature" }, "/repo/.wt/feature", undefined)();
  expect(dialogs.openWorkspaceDelete).toHaveBeenCalledWith("/repo", "/repo/.wt/feature", "feature");
});

it("labels the computer tab Desktop and renders cloudDesktop when provided on a cloud session", () => {
  showPanelTab("computer");
  render(
    <RightPanel
      cwd="/w"
      isGit={false}
      sessionId="sess-cloud-desktop"
      computer
      cloudDesktop={() => <div data-testid="live-cloud-desktop-body">Cloud VM Desktop</div>}
    />,
  );
  const tab = screen.getByTestId("panel-core-tab-computer");
  expect(tab.textContent).toBe("Desktop");
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("panel-cloud-desktop")).toBeTruthy();
  expect(screen.getByTestId("live-cloud-desktop-body").textContent).toBe("Cloud VM Desktop");
  expect(computerPanel).not.toHaveBeenCalled();
});

it("keeps cloudDesktop mounted with hidden class while switching to another right-panel tab", () => {
  showPanelTab("computer");
  render(
    <RightPanel
      cwd="/repo"
      isGit
      branch="main"
      sessionId="sess-cloud-keep-mounted"
      computer
      cloudDesktop={() => <div data-testid="live-cloud-desktop-body">Persistent VNC</div>}
    />,
  );
  const desktopWrap = screen.getByTestId("panel-cloud-desktop");
  expect(desktopWrap.className).not.toContain("hidden");

  act(() => showPanelTab("files"));
  const hiddenWrap = screen.getByTestId("panel-cloud-desktop");
  expect(hiddenWrap.className).toContain("hidden");
  expect(screen.getByTestId("live-cloud-desktop-body").textContent).toBe("Persistent VNC");
});

it("restores remembered Swarm tab across session switches and remounts when swarm is active", () => {
  setActiveSwarmId("swarm-restore-1");
  const { unmount } = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="sess-swarm-restore" />);
  fireEvent.click(screen.getByTestId("hub-open-swarm"));
  expect(screen.getByTestId("panel-core-tab-swarm").getAttribute("aria-selected")).toBe("true");
  unmount();

  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="sess-swarm-restore" />);
  expect(screen.getByTestId("panel-core-tab-swarm").getAttribute("aria-selected")).toBe("true");
});

it("exposes the Swarm hub entry and live tab on remote sessions when swarmRpcClient supports swarm/1", async () => {
  const swarmRpc = {
    connection: { state: "connected" },
    hasCapability: (cap: string) => cap === "swarm/1",
    listSwarms: vi.fn(async () => []),
    getSwarmSnapshot: vi.fn(),
    postSwarmMessage: vi.fn(),
    addSwarmWorker: vi.fn(),
    killSwarmWorker: vi.fn(),
    getSwarmSticky: vi.fn(async () => ({ scopeKey: "sess-remote", config: {} })),
    setSwarmSticky: vi.fn(async () => ({ scopeKey: "sess-remote", config: {} })),
    onSwarmEvent: vi.fn(() => () => {}),
  };

  render(
    <RightPanel
      cwd="/workspace/repo"
      gitSource={{ cloud: true, key: "cloud:w|repo", workStatus: workStatus } as never}
      sessionId="cloud:org-1:ws-1:sess-remote"
      swarmRpcClient={swarmRpc as never}
    />,
  );

  const hubBtn = screen.getByTestId("hub-open-swarm");
  expect(hubBtn).toBeTruthy();
  fireEvent.click(hubBtn);

  expect(screen.getByTestId("panel-core-tab-swarm").getAttribute("aria-selected")).toBe("true");
  expect(liveSwarmMounted).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessionId: "cloud:org-1:ws-1:sess-remote",
      rpcClient: swarmRpc,
    }),
  );
});

it("hides the + launcher while no tabs are open and places it right after the last tab once one opens", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-plus" />);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();

  fireEvent.click(screen.getByTestId("hub-open-files"));
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  const plus = screen.getByTestId("right-panel-new-tab");
  expect(tablist.nextElementSibling).toBe(plus);

  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  expect(screen.queryByTestId("right-panel-new-tab")).toBeNull();
});

it("ends the panel header with [Maximize][Hide panel], the toggle last, on the shared corner geometry", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-corner" />);
  const bar = screen.getByTestId("right-panel-header");
  expect(bar.className).toContain("pr-2");
  const buttons = Array.from(bar.querySelectorAll("button")).filter(
    (btn) => !btn.closest('[data-testid="window-controls"]'),
  );
  const close = screen.getByTestId("right-panel-close");
  const max = screen.getByTestId("right-panel-maximize");
  expect(buttons.at(-1)).toBe(close);
  expect(buttons.at(-2)).toBe(max);
  expect(close.getAttribute("aria-label")).toBe("Hide panel");
  expect(screen.getAllByRole("button", { name: "Hide panel" })).toHaveLength(1);
  for (const btn of [close, max]) expect(btn.className).toContain("size-7");
  expect(close.parentElement).toBe(max.parentElement);
  expect(close.parentElement!.className).toContain("gap-0.5");
});

it("maximizes to the viewport minus the sidebar with no split caps, and follows window resizes", () => {
  const sidebar = document.createElement("div");
  sidebar.setAttribute("data-sidebar", "");
  document.body.appendChild(sidebar);
  document.documentElement.style.setProperty("--sidebar-w", "248px");
  const innerWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
  try {
    expect(panelBounds(1600, 248, { maximized: true }).max).toBe(1352);
    expect(panelBounds(1600, 248).max).toBe(PANEL_MAX);

    render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-max" />);
    const panelW = () => document.documentElement.style.getPropertyValue("--panel-w");
    expect(panelW()).toBe("360px");
    const max = screen.getByTestId("right-panel-maximize");
    fireEvent.click(max);
    expect(panelW()).toBe("1352px");
    // The width eases with the motion tokens while header and sheet keep the target width (no squeezed text).
    const aside = document.querySelector<HTMLElement>("[data-right-panel]")!;
    expect(aside.getAttribute("data-width-motion")).toBe("true");
    expect(aside.className).toContain("duration-(--duration-panel)");
    expect(aside.className).toContain("ease-(--ease-out-soft)");
    expect(aside.className).not.toContain("border-l");
    expect(screen.getByTestId("right-panel-header").className).toContain("min-w-(--panel-w)");
    expect(document.querySelector("[data-right-panel-sheet]")!.className).toContain("min-w-(--panel-w)");
    // Its label says the state; aria-pressed as well would read "Restore split view, pressed".
    expect(max.hasAttribute("aria-pressed")).toBe(false);
    expect(max.getAttribute("aria-label")).toBe("Restore split view");

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1100 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(panelW()).toBe("852px");

    fireEvent.click(max);
    expect(panelW()).toBe("360px");
    expect(max.getAttribute("aria-label")).toBe("Maximize panel");
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: innerWidth });
    sidebar.remove();
    document.documentElement.style.removeProperty("--sidebar-w");
  }
});

it("follows the sidebar while maximized: showing, hiding and resizing it re-sizes the panel", async () => {
  const observers: { cb: ResizeObserverCallback; targets: Set<Element> }[] = [];
  const NativeRO = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    entry: { cb: ResizeObserverCallback; targets: Set<Element> };
    constructor(cb: ResizeObserverCallback) { this.entry = { cb, targets: new Set() }; observers.push(this.entry); }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { this.entry.targets.clear(); }
  } as unknown as typeof ResizeObserver;
  const fire = (target: Element) => act(() => {
    for (const o of observers) if (o.targets.has(target)) o.cb([], {} as ResizeObserver);
  });
  const shell = document.createElement("div");
  shell.setAttribute("data-workspace-shell", "");
  document.body.appendChild(shell);
  const innerWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
  const panelW = () => document.documentElement.style.getPropertyValue("--panel-w");
  try {
    render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-max-sidebar" />);
    fireEvent.click(screen.getByTestId("right-panel-maximize"));
    expect(panelW()).toBe("1600px");

    // The sidebar comes back: the panel gives it its room rather than pushing Restore and Hide panel off-screen.
    document.documentElement.style.setProperty("--sidebar-w", "248px");
    const presence = document.createElement("div");
    presence.setAttribute("data-side", "left");
    const sidebar = document.createElement("aside");
    sidebar.setAttribute("data-sidebar", "");
    presence.appendChild(sidebar);
    await act(async () => { shell.appendChild(presence); });
    await waitFor(() => expect(panelW()).toBe("1352px"));

    // Dragging the sidebar wider.
    document.documentElement.style.setProperty("--sidebar-w", "300px");
    fire(presence);
    expect(panelW()).toBe("1300px");

    // Hiding it gives the room back.
    await act(async () => { presence.remove(); });
    await waitFor(() => expect(panelW()).toBe("1600px"));
  } finally {
    globalThis.ResizeObserver = NativeRO;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: innerWidth });
    shell.remove();
    document.documentElement.style.removeProperty("--sidebar-w");
  }
});

it("restores on the first Escape even while Restore's tooltip is open and claims it", () => {
  // A Radix tooltip closes on Escape from a document capture listener, marking the event handled.
  const tooltip = (e: KeyboardEvent) => { if (e.key === "Escape") e.preventDefault(); };
  document.addEventListener("keydown", tooltip, { capture: true });
  try {
    render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-esc-tip" />);
    const aside = document.querySelector("[data-right-panel]")!;
    const max = screen.getByTestId("right-panel-maximize");
    fireEvent.click(max);
    max.focus();
    fireEvent.keyDown(max, { key: "Escape" });
    expect(aside.getAttribute("data-maximized")).toBe("false");
  } finally {
    document.removeEventListener("keydown", tooltip, { capture: true });
  }
});

it("animates Maximize unless the system asks for less motion, whether or not the raccoon is hidden", () => {
  prefsState.animations = false;
  const view = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-motion" />);
  fireEvent.click(screen.getByTestId("right-panel-maximize"));
  const aside = () => document.querySelector<HTMLElement>("[data-right-panel]")!;
  expect(aside().className).toContain("duration-(--duration-panel)");
  view.unmount();
  prefsState.animations = true;
  const matchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  try {
    render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-motion-2" />);
    fireEvent.click(screen.getByTestId("right-panel-maximize"));
    expect(aside().className).not.toContain("duration-(--duration-panel)");
  } finally {
    window.matchMedia = matchMedia;
  }
});

it("takes the whole width beside the sidebar when maximized, so the corner buttons stay where they were", () => {
  const innerWidth = window.innerWidth;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
  try {
    render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-gutter" />);
    fireEvent.click(screen.getByTestId("right-panel-maximize"));
    expect(document.documentElement.style.getPropertyValue("--panel-w")).toBe("1600px");
  } finally {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: innerWidth });
  }
});

it("draws the corner pair at the header buttons' size, so neither changes as the panel opens", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-size" />);
  for (const id of ["right-panel-maximize", "right-panel-close"]) {
    expect(screen.getByTestId(id).className).toContain("size-7");
    expect(screen.getByTestId(id).className).toContain("[&_svg]:size-4");
  }
});

it("offers Show bottom terminal dock only where there is a dock to show", async () => {
  const view = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-no-dock" />);
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  await screen.findByTestId("hub-menu-refresh");
  expect(screen.queryByTestId("hub-toggle-legacy-dock")).toBeNull();
  view.unmount();
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s-local-dock" />);
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  expect(await screen.findByTestId("hub-toggle-legacy-dock")).toBeTruthy();
});

it("restores the split on Escape only while focus is inside the panel header", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-esc" />);
  const aside = document.querySelector("[data-right-panel]")!;
  const max = screen.getByTestId("right-panel-maximize");
  fireEvent.click(max);
  expect(aside.getAttribute("data-maximized")).toBe("true");

  // Escape from the panel body (for example a search field) leaves the layout alone.
  const search = screen.getByTestId("hub-search-input");
  search.focus();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(aside.getAttribute("data-maximized")).toBe("true");

  max.focus();
  fireEvent.keyDown(max, { key: "Escape" });
  expect(aside.getAttribute("data-maximized")).toBe("false");

  // Escape while already split does nothing.
  fireEvent.keyDown(max, { key: "Escape" });
  expect(aside.getAttribute("data-maximized")).toBe("false");
});

it("gives tabs a size-5 close target, rings the whole pill on keyboard focus, and fades the overflowing strip edge", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s-pills" />);
  fireEvent.click(screen.getByTestId("hub-open-files"));
  const tab = screen.getByTestId("panel-core-tab-files");
  const close = screen.getByTestId("panel-core-tab-close-files");
  const pill = tab.closest(".group\\/tab")!;
  expect(close.className).toContain("size-5");
  expect(pill.className).toContain("has-[[role=tab]:focus-visible]:ring-2");
  expect(tab.className).not.toContain("focus-visible:ring-2");

  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(tablist.hasAttribute("data-overflow-end")).toBe(false);
  Object.defineProperty(tablist, "scrollWidth", { configurable: true, value: 600 });
  Object.defineProperty(tablist, "clientWidth", { configurable: true, value: 200 });
  fireEvent.scroll(tablist);
  expect(tablist.getAttribute("data-overflow-end")).toBe("true");
  expect(tablist.hasAttribute("data-overflow-start")).toBe(false);
  Object.defineProperty(tablist, "scrollLeft", { configurable: true, value: 400 });
  fireEvent.scroll(tablist);
  expect(tablist.getAttribute("data-overflow-start")).toBe("true");
  expect(tablist.hasAttribute("data-overflow-end")).toBe(false);
});

it("scopes right-panel swarm indicator and hub subagents strictly to the running session", async () => {
  setActiveSwarmId("swarm-sess-a", { explicit: true, sessionId: "sess-a" });
  tauriInvoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "swarm_get_snapshot" && args?.swarmId === "swarm-sess-a") {
      return {
        swarmId: "swarm-sess-a",
        title: "Session A Swarm",
        goal: "Work in A",
        rootDir: "/repo",
        lastReadSeq: 0,
        createdAt: "2026-12-05T09:00:00Z",
        updatedAt: "2026-12-05T10:00:00Z",
        workers: [
          {
            id: "m-a1",
            name: "worker-only-in-a",
            role: "Builder",
            model: "sonnet",
            state: "working",
            ownedSlice: "A",
            workspaceMode: "inherit",
            machineTarget: { kind: "local", hostId: "local" },
            sessionId: "sess-a",
            tabId: "tab-a1",
            lastPostSeq: 1,
          },
        ],
        threads: [],
        tasks: [],
        messages: [],
      };
    }
    return [];
  });

  // Session A sees its own swarm worker in the Hub.
  const view = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="sess-a" />);
  await waitFor(() => {
    expect(screen.getByTestId("hub-section-subagents").textContent).toContain("worker-only-in-a");
  });
  expect(screen.getByTestId("hub-dot-swarm")).toBeTruthy();

  // Switching in-place to Session B clears Session A's swarm workers and indicator immediately.
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" sessionId="sess-b" />);
  await waitFor(() => {
    expect(screen.queryByTestId("hub-section-subagents")?.textContent ?? "").not.toContain("worker-only-in-a");
  });
  expect(screen.queryByTestId("hub-dot-swarm")).toBeNull();

  // Optimistic new session or pre-session checkout (no sessionId) never inherits global activeSwarmId.
  setActiveSwarmId("swarm-global-unscoped");
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" sessionId="optimistic:new-1" />);
  expect(screen.queryByTestId("hub-dot-swarm")).toBeNull();
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" />);
  expect(screen.queryByTestId("hub-dot-swarm")).toBeNull();
});

it("preserves open right-panel tabs across optimistic-to-real session reconciliation", async () => {
  const { registerReconciledSessionKey, resetOptimisticSessionsForTests } = await import("@/lib/optimisticSession");
  resetOptimisticSessionsForTests();
  try {
    const view = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="optimistic:rec-1" />);
    fireEvent.click(screen.getByTestId("hub-open-files"));
    expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");

    registerReconciledSessionKey("real-rec-1", "optimistic:rec-1");
    view.rerender(<RightPanel cwd="/repo" isGit branch="main" sessionId="real-rec-1" />);
    expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");
  } finally {
    resetOptimisticSessionsForTests();
  }
});

it("updates hub overview incrementally across appended committed events without rescanning earlier events and resets on history replacement", () => {
  let earlierPayloadReads = 0;
  const firstPayload = {
    type: "user_message" as const,
    text: "/goal Ship incremental panel",
    queued: false,
    images: [{ url: "/tmp/first.png", name: "first.png" }],
  };
  const firstEvent = {
    id: "rp-1",
    sessionId: "sess-rp-inc",
    tabId: "tab-rp-inc",
    harness: "claude" as const,
    seq: 1,
    ts: "2026-12-08T10:00:00Z",
  } as import("@/types/events").AgentEvent;
  Object.defineProperty(firstEvent, "payload", {
    enumerable: true,
    get() {
      earlierPayloadReads++;
      return firstPayload;
    },
  });

  const events: import("@/types/events").AgentEvent[] = [firstEvent];
  const view = render(
    <RightPanel cwd="/repo" isGit branch="main" sessionId="sess-rp-inc" events={events} version={1} />,
  );
  expect(screen.getByTestId("hub-section-goals").textContent).toContain("Ship incremental panel");
  expect(screen.getByTestId("hub-section-uploads").textContent).toContain("First");

  // Append a new committed event in place and bump version: earlier event payload must not be re-read.
  earlierPayloadReads = 0;
  events.push({
    id: "rp-2",
    sessionId: "sess-rp-inc",
    tabId: "tab-rp-inc",
    harness: "claude",
    seq: 2,
    ts: "2026-12-08T10:00:05Z",
    payload: {
      type: "tool_call_started",
      callId: "sub-rp-1",
      name: "invoke_subagent",
      toolType: "other",
      input: { Role: "Verifier", TypeName: "research", Prompt: "Check" },
    },
  });
  view.rerender(
    <RightPanel cwd="/repo" isGit branch="main" sessionId="sess-rp-inc" events={events} version={2} />,
  );
  expect(screen.getByTestId("hub-section-subagents").textContent).toContain("Verifier");
  expect(earlierPayloadReads).toBe(0);

  // Replacing the event log (e.g. history reset or tab switch) clears prior overview state cleanly.
  const replacement: import("@/types/events").AgentEvent[] = [
    {
      id: "rp-reset-1",
      sessionId: "sess-rp-inc",
      tabId: "tab-rp-inc",
      harness: "claude",
      seq: 1,
      ts: "2026-12-08T11:00:00Z",
      payload: { type: "user_message", text: "/goal Fresh history", queued: false },
    },
  ];
  view.rerender(
    <RightPanel cwd="/repo" isGit branch="main" sessionId="sess-rp-inc" events={replacement} version={3} />,
  );
  expect(screen.getByTestId("hub-section-goals").textContent).toContain("Fresh history");
  expect(screen.getByTestId("hub-section-goals").textContent).not.toContain("Ship incremental panel");
  expect(screen.queryByTestId("hub-section-subagents")?.textContent ?? "").not.toContain("Verifier");
});

it("says so when an address from the launcher cannot be opened", async () => {
  const { getErrorToasts, dismissError } = await import("@/lib/errorToasts");
  openBrowserPageMock.mockRejectedValueOnce(new Error("the page process ended"));
  render(<RightPanel cwd="/repo" isGit branch="main" terminals browser sessionId="session-open-url" />);
  fireEvent.change(screen.getByTestId("hub-search-input"), { target: { value: "localhost:5173" } });
  fireEvent.click(screen.getByTestId("hub-open-url"));
  await waitFor(() => expect(getErrorToasts().map(({ action, cause }) => [action, cause])).toContainEqual(["Couldn’t open the page", expect.stringContaining("the page process ended")]));
  for (const toast of getErrorToasts()) dismissError(toast.id);
});

it("caps panelBounds at viewportWidth on very narrow zoomed viewports", () => {
  expect(panelBounds(260, 0, { maximized: true })).toEqual({ min: 260, max: 260 });
  expect(panelBounds(260, 0)).toEqual({ min: 200, max: 200 });
  expect(panelBounds(180, 0)).toEqual({ min: 180, max: 180 });
});

it("moves focus into the right panel on zoomed takeover open and returns focus to Show panel on close", async () => {
  const originalMatchMedia = window.matchMedia;
  const originalRaf = window.requestAnimationFrame;
  const rafQueue: FrameRequestCallback[] = [];
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  }) as typeof window.requestAnimationFrame;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(max-width: 560px)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  try {
    const { PanelToggleButton } = await import("@/components/ui/PanelToggleButton");
    const focusPrevented: boolean[] = [];
    const view = render(
      <div data-workspace-shell="" data-compact-navigation="true">
        <div data-inset-sheet-frame="">
          <PanelToggleButton side="right" open={false} onToggle={() => {}} label="panel" onFocus={(e) => { focusPrevented.push(e.defaultPrevented); }} />
          <RightPanel cwd="/bots/b1" isGit={false} botPage={<p>Its work</p>} sessionId="zoom-takeover" />
        </div>
      </div>,
    );
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    const panel = view.container.querySelector("[data-right-panel]");
    expect(panel?.contains(document.activeElement)).toBe(true);

    view.rerender(
      <div data-workspace-shell="" data-compact-navigation="true">
        <div data-inset-sheet-frame="">
          <PanelToggleButton side="right" open={false} onToggle={() => {}} label="panel" onFocus={(e) => { focusPrevented.push(e.defaultPrevented); }} />
        </div>
      </div>,
    );
    act(() => {
      while (rafQueue.length) rafQueue.shift()!(0);
    });
    const showPanel = screen.getByRole("button", { name: "Show panel" });
    expect(document.activeElement).toBe(showPanel);
    expect(showPanel.dataset.suppressFocusTooltip).toBeUndefined();
    expect(focusPrevented).toEqual([true]);
  } finally {
    window.matchMedia = originalMatchMedia;
    window.requestAnimationFrame = originalRaf;
  }
});

it("drops right-panel-header min-width inside the 560px compact-navigation takeover rule", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const css = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
  expect(css).toMatch(/@media\s*\(max-width:\s*560px\)[\s\S]*\[data-compact-navigation\]\s*\[data-testid="right-panel-header"\][\s\S]*min-width:\s*0/);
});
