import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const {
  tauriInvoke,
  tauriListen,
  workStatus,
  gitPanelMounted,
  filesMounted,
  liveSwarmMounted,
  setActiveTabMock,
  openTargetMock,
  openBrowserPageMock,
  terminalDockMounted,
  prefsState,
} = vi.hoisted(() => ({
  tauriInvoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => []),
  tauriListen: vi.fn(async () => () => {}),
  prefsState: { panelWidth: 360 } as Record<string, unknown>,
  workStatus: vi.fn(),
  gitPanelMounted: vi.fn(),
  filesMounted: vi.fn(),
  liveSwarmMounted: vi.fn(),
  setActiveTabMock: vi.fn(async () => {}),
  openTargetMock: vi.fn(),
  openBrowserPageMock: vi.fn(async () => "page-1"),
  terminalDockMounted: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriListen }));
vi.mock("@/lib/api", () => ({
  invoke: tauriInvoke,
  api: { workStatus, reviewRange: vi.fn(() => new Promise(() => {})) },
  gh: { associationsBatch: vi.fn(async () => ({})) },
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
vi.mock("@/lib/dialogs", () => ({ openSettle: vi.fn(), openWorkspaceDelete: vi.fn() }));
vi.mock("@/lib/sessions", () => ({ setActiveTab: setActiveTabMock, openTarget: openTargetMock }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/changes/ChangesPanel", () => ({ ChangesPanel: () => { gitPanelMounted(); return <div>Commit changes</div>; } }));
vi.mock("@/components/changes/BranchTab", () => ({ BranchTab: ({ branch }: { branch: unknown }) => { gitPanelMounted(); return <div>{branch ? "Branch overview" : "Pull request only"}</div>; } }));
vi.mock("@/components/files/FileTree", () => ({ FileTree: (props: { active: boolean; isGit: boolean }) => { filesMounted(props); return <div>Folder files</div>; } }));
vi.mock("@/components/terminal/TerminalDock", () => ({
  TerminalDock: (props: unknown) => {
    terminalDockMounted(props);
    return <div data-testid="mock-terminal-dock">Legacy Terminal Dock</div>;
  },
}));
vi.mock("@/components/orchestration/LiveSwarmBoard", () => ({
  LiveSwarmBoard: (props: { swarmId: string | null; onSelectWorker?: (w: { id: string; name: string; tabId?: string; sessionId?: string }) => void }) => {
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
      </div>
    );
  },
}));
const { computerPanel } = vi.hoisted(() => ({ computerPanel: vi.fn() }));
vi.mock("@/components/computer/ComputerPanel", () => ({ ComputerPanel: (props: unknown) => { computerPanel(props); return <div>Computer panel</div>; } }));
const { resetSwarmSessionCache, setActiveSwarmId } = await import("@/lib/swarmCommand");
const { rememberPanelTab, resetPanelTabs, showPanelTab } = await import("@/lib/panelTab");
const { RightPanel, resetRightPanelDockInit } = await import("./RightPanel");
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  tauriInvoke.mockImplementation(async () => []);
  setActiveSwarmId(null);
  resetSwarmSessionCache();
  resetRightPanelDockInit();
  resetPanelTabs();
  for (const key of Object.keys(prefsState)) delete prefsState[key];
  prefsState.panelWidth = 360;
});

it("defaults to the + New Tab Hub with zero auto-opened tabs and inactive background views", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" computer browser terminals sessionId="s-default" />);

  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.getByTestId("right-panel-new-tab").getAttribute("aria-pressed")).toBe("true");
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(within(tablist).queryAllByRole("tab")).toHaveLength(0);
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-browser")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-swarm")).toBeNull();
  expect(gitPanelMounted).not.toHaveBeenCalled();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: false, isGit: true }));

  // Clicking + while already on the hub with zero open tabs stays on the hub.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(within(tablist).queryAllByRole("tab")).toHaveLength(0);

  // Picking Files from the Hub opens only Files and activates FileTree.
  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(screen.queryByTestId("right-panel-new-tab-hub")).toBeNull();
  expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByTestId("panel-core-tab-branch")).toBeNull();
  expect(screen.queryByTestId("panel-core-tab-changes")).toBeNull();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, isGit: true }));

  // Clicking + from an open tab toggles the Hub; clicking + again returns to the open tab.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.queryByTestId("right-panel-new-tab-hub")).toBeNull();
  expect(screen.getByTestId("panel-core-tab-files").getAttribute("aria-selected")).toBe("true");

  // Closing the last open tab returns to the Hub.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  expect(screen.queryByTestId("panel-core-tab-files")).toBeNull();
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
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
  expect((screen.getByTestId("hub-open-changes") as HTMLButtonElement).disabled).toBe(true);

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

it("frames the body inside an inset sheet card, hides the legacy bottom dock by default, and supports keyboard resizing", async () => {
  const { clampPanelWidth } = await import("./RightPanel");
  expect(clampPanelWidth(400, 760, 200)).toBe(240);

  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals computer browser sessionId="s1" />);
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(tablist.className).toContain("overflow-x-auto");
  expect(tablist.className).toContain("min-w-0");
  expect(document.querySelector("[data-right-panel-sheet]")).toBeTruthy();

  // Legacy TerminalDock is hidden by default (hide, never delete).
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();
  expect(terminalDockMounted).not.toHaveBeenCalled();

  const separator = screen.getByRole("separator", { name: "Resize right panel" });
  expect(separator.tabIndex).toBe(0);
  fireEvent.keyDown(separator, { key: "ArrowLeft" });
  expect(document.documentElement.style.getPropertyValue("--panel-w")).toBe("376px");

  // The bottom dock shows once the saved preference says so.
  view.unmount();
  prefsState.panelTerminalDock = true;
  render(<RightPanel cwd="/repo" isGit branch="main" terminals sessionId="s1" />);
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();
});

it("shows the bottom dock whenever something unfolds it, keeps it pinned when folded, and saves the + menu switch", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  const props = { cwd: "/repo", isGit: true, branch: "main", terminals: true, sessionId: "s1" } as const;
  const view = render(<RightPanel {...props} dock={<div data-testid="machine-dock">Machine terminals</div>} />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();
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
  expect(screen.getByTestId("mock-terminal-dock")).toBeTruthy();

  // The + menu's switch hides it and saves that, and shows it again unfolded.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.pointerDown(screen.getByTestId("hub-overflow-menu"), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByTestId("hub-toggle-legacy-dock"));
  expect(setPrefs).toHaveBeenLastCalledWith({ panelTerminalDock: false, panelTerminalOpen: false });
  view.rerender(<RightPanel {...props} dock={<div data-testid="machine-dock">Machine terminals</div>} />);
  expect(screen.queryByTestId("mock-terminal-dock")).toBeNull();
  expect(screen.queryByTestId("machine-dock")).toBeNull();
});

it("never reopens a closed core tab when an auxiliary tab closes", () => {
  render(<RightPanel cwd="/repo" isGit branch="main" sessionId="s1" />);
  const tabs = () => within(screen.getByRole("tablist", { name: "Panel views" })).getAllByRole("tab").map((tab) => tab.textContent);
  const selected = () => within(screen.getByRole("tablist", { name: "Panel views" })).queryAllByRole("tab", { selected: true }).map((tab) => tab.textContent);

  // Review and Files open from the default Hub, Files shown; Terminal from +.
  fireEvent.click(screen.getByTestId("hub-open-changes"));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(selected()).toEqual(["Files"]);
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  expect(selected()).toEqual(["Terminal"]);

  // Closing Files while Terminal is shown, then Terminal, lands on Review.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  fireEvent.click(screen.getByTestId("panel-hub-tab-close-terminal"));
  expect(tabs()).toEqual(["Review"]);
  expect(selected()).toEqual(["Review"]);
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

it("scopes tabs per session: fresh sessions open on the Hub and returning restores only still-open tabs", () => {
  showPanelTab("branch");
  const view = render(<RightPanel cwd="/repo" isGit branch="main" sessionId="a" />);
  const tabs = () => within(screen.getByRole("tablist", { name: "Panel views" })).queryAllByRole("tab").map((tab) => tab.textContent);
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-files"));
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  // Files (remembered for "a") closes behind the Terminal tab.
  fireEvent.click(screen.getByTestId("panel-core-tab-close-files"));
  expect(tabs()).toEqual(["Checks", "Terminal"]);

  // Switching to session "b" with no explicitly opened tabs shows the + Hub with zero tabs.
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" sessionId="b" />);
  expect(tabs()).toEqual([]);
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();

  // Returning to session "a" restores only the still-open Checks tab (never the closed Files tab).
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" sessionId="a" />);
  expect(tabs()).toEqual(["Checks"]);
  expect(screen.getByTestId("panel-core-tab-branch").getAttribute("aria-selected")).toBe("true");
});

it("renders the first-class Swarm tab synced with activeSwarmId and inspects workers in the right panel without focusing workspace tabs", () => {
  setActiveSwarmId("swarm-live-77");
  showPanelTab("swarm");
  render(<RightPanel cwd="/repo" isGit sessionId="session-1" />);

  expect(screen.getByTestId("panel-swarm")).toBeTruthy();
  expect(screen.getByTestId("mock-live-swarm-board").textContent).toContain("Swarm:swarm-live-77");
  expect(screen.getByTestId("panel-swarm-active")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Jump worker" }));
  expect(setActiveTabMock).not.toHaveBeenCalled();
  expect(openTargetMock).not.toHaveBeenCalled();
  // Clicking a worker opens a switchable closeable Subagent tab right inside the RightPanel.
  expect(screen.getByTestId("panel-subagent-tab-worker-1")).toBeTruthy();
  expect(screen.getByTestId("panel-hub-subagent-worker-1")).toBeTruthy();

  // Cross-session worker selection also stays inside the right panel without switching workspace tabs.
  fireEvent.click(screen.getByTestId("panel-core-tab-swarm"));
  fireEvent.click(screen.getByRole("button", { name: "Jump remote worker" }));
  expect(setActiveTabMock).not.toHaveBeenCalled();
  expect(openTargetMock).not.toHaveBeenCalled();
  expect(screen.getByTestId("panel-subagent-tab-worker-2")).toBeTruthy();
  expect(screen.getByTestId("panel-hub-subagent-worker-2")).toBeTruthy();

  // Explicit "Focus session tab" action inside the subagent inspector still jumps on demand.
  fireEvent.click(screen.getByRole("button", { name: "Focus session tab" }));
  expect(openTargetMock).toHaveBeenCalledWith({ sessionId: "session-other", tabId: "tab-worker-2" });

  fireEvent.click(screen.getByTestId("panel-subagent-tab-close-worker-2"));
  expect(screen.queryByTestId("panel-subagent-tab-worker-2")).toBeNull();
  fireEvent.click(screen.getByTestId("panel-subagent-tab-close-worker-1"));
  expect(screen.queryByTestId("panel-subagent-tab-worker-1")).toBeNull();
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

  // Open + New Tab vertical launcher (no legacy "Side Panel Hub" heading or card grid)
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.queryByText("Side Panel Hub")).toBeNull();
  expect(screen.getByTestId("hub-search-input")).toBeTruthy();
  expect(screen.getByTestId("hub-open-changes")).toBeTruthy();
  expect(screen.getByTestId("hub-open-files")).toBeTruthy();
  expect(screen.getByTestId("hub-open-terminal")).toBeTruthy();
  expect(screen.getByTestId("hub-open-browser")).toBeTruthy();
  expect(screen.getByTestId("hub-open-side-question")).toBeTruthy();
  expect(screen.getByTestId("hub-open-swarm")).toBeTruthy();
  expect(screen.getByTestId("hub-open-plugins")).toBeTruthy();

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

  // Open Terminal & Plugins from + launcher
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-terminal"));
  expect(screen.getByTestId("panel-hub-terminal")).toBeTruthy();

  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  fireEvent.click(screen.getByTestId("hub-open-plugins"));
  expect(screen.getByTestId("panel-hub-plugins")).toBeTruthy();

  // Close right panel
  fireEvent.click(screen.getByTestId("right-panel-close"));
  expect(setPrefs).toHaveBeenCalledWith({ panelOpen: false });
});

it("pins + button outside scrollable tablist, clears maximized on resize, preserves Side Question state across tab switches, and scopes tabs per session", () => {
  const view = render(<RightPanel cwd="/repo" isGit branch="main" terminals browser sessionId="session-a" />);

  // + New Tab button sits outside the scrollable tablist so it never scrolls off-screen.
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
  fireEvent.click(screen.getByTestId("hub-open-files"));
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

  // Open + -> Swarm while global activeSwarmId is still null.
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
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
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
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
