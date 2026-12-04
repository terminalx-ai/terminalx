import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const { workStatus, gitPanelMounted, filesMounted, liveSwarmMounted, setActiveTabMock, openTargetMock } = vi.hoisted(() => ({
  workStatus: vi.fn(),
  gitPanelMounted: vi.fn(),
  filesMounted: vi.fn(),
  liveSwarmMounted: vi.fn(),
  setActiveTabMock: vi.fn(async () => {}),
  openTargetMock: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ api: { workStatus, reviewRange: vi.fn(() => new Promise(() => {})) }, errorMessage: String }));
vi.mock("@/lib/prefs", () => ({ usePrefs: () => ({ panelWidth: 360 }), getPrefs: () => ({ sidebarShowArchived: false }), setPrefs: vi.fn() }));
vi.mock("@/lib/hotkeys", () => ({ useHotkey: vi.fn(), keycaps: () => [], useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/dialogs", () => ({ openSettle: vi.fn(), openWorkspaceDelete: vi.fn() }));
vi.mock("@/lib/sessions", () => ({ setActiveTab: setActiveTabMock, openTarget: openTargetMock }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/changes/ChangesPanel", () => ({ ChangesPanel: () => { gitPanelMounted(); return <div>Commit changes</div>; } }));
vi.mock("@/components/changes/BranchTab", () => ({ BranchTab: ({ branch }: { branch: unknown }) => { gitPanelMounted(); return <div>{branch ? "Branch overview" : "Pull request only"}</div>; } }));
vi.mock("@/components/files/FileTree", () => ({ FileTree: (props: { active: boolean; isGit: boolean }) => { filesMounted(props); return <div>Folder files</div>; } }));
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
      </div>
    );
  },
}));
const { computerPanel } = vi.hoisted(() => ({ computerPanel: vi.fn() }));
vi.mock("@/components/computer/ComputerPanel", () => ({ ComputerPanel: (props: unknown) => { computerPanel(props); return <div>Computer panel</div>; } }));
const { setActiveSwarmId } = await import("@/lib/swarmCommand");
const { resetPanelTabs, showPanelTab } = await import("@/lib/panelTab");
const { RightPanel } = await import("./RightPanel");
afterEach(() => { cleanup(); vi.clearAllMocks(); setActiveSwarmId(null); resetPanelTabs(); });

it("shows files without mounting Git panels or resolving branch labels for folders", () => {
  render(<RightPanel cwd="/tmp/folder" isGit={false} labelMode="base" />);
  expect(screen.getByRole("button", { name: "Files" })).toBeTruthy();
  for (const name of ["Checks", "Changes"]) expect(screen.queryByRole("button", { name })).toBeNull();
  expect(screen.getByText("Folder")).toBeTruthy();
  expect(filesMounted).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, isGit: false }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(gitPanelMounted).not.toHaveBeenCalled();
  expect(workStatus).not.toHaveBeenCalled();
});

it("preserves Git panels when switching back from a folder", () => {
  const view = render(<RightPanel cwd="/tmp/folder" isGit={false} />);
  view.rerender(<RightPanel cwd="/repo" isGit branch="main" />);
  // Changes (the commit box and history) and Checks (the pull request and its checks) are tabs of their own (PRO-394), alongside Files and Swarm (PRO-624).
  expect(screen.getAllByRole("button").map((b) => b.textContent).filter(Boolean)).toEqual(["Changes", "Checks", "Files", "Swarm"]);
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  expect(gitPanelMounted).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Branch overview")).toBeTruthy();
});

it("keeps a Checks tab for a cloud workspace, its pull request alone", () => {
  const source = { cloud: true, key: "cloud:w|repo", workStatus: workStatus } as never;
  workStatus.mockResolvedValue({ branch: "main" });
  render(<RightPanel cwd="/w" branch="main" gitSource={source} />);
  expect(screen.getByRole("button", { name: "Checks" })).toBeTruthy();
  expect(screen.getByText("Pull request only")).toBeTruthy();
});

it("attaches the Computer tab to the tab on screen and its own conversation (review 2)", () => {
  render(<RightPanel cwd="/repo" isGit={false} computer sessionId="session" mentionTabId="persisted-tab" computerTab={{ tabId: "shown-tab", conversation: "shown-conversation" }} />);
  fireEvent.click(screen.getByRole("button", { name: "Computer" }));
  expect(computerPanel).toHaveBeenLastCalledWith(expect.objectContaining({ context: { sessionId: "session", tabId: "shown-tab", conversation: "shown-conversation" } }));
});

it("keeps panel tabs in a scrollable tablist with Refresh pinned outside and supports keyboard resizing", async () => {
  const { clampPanelWidth } = await import("./RightPanel");
  expect(clampPanelWidth(400, 760, 200)).toBe(240);

  render(<RightPanel cwd="/repo" isGit branch="main" computer browser sessionId="s1" />);
  const tablist = screen.getByRole("tablist", { name: "Panel views" });
  expect(tablist.className).toContain("overflow-x-auto");
  expect(tablist.className).toContain("min-w-0");
  expect(tablist.contains(screen.getByRole("button", { name: "Refresh" }))).toBe(false);

  const separator = screen.getByRole("separator", { name: "Resize right panel" });
  expect(separator.tabIndex).toBe(0);
  fireEvent.keyDown(separator, { key: "ArrowLeft" });
  expect(document.documentElement.style.getPropertyValue("--panel-w")).toBe("376px");
});

it("renders the first-class Swarm tab synced with activeSwarmId and focuses worker tabs on click", () => {
  setActiveSwarmId("swarm-live-77");
  showPanelTab("swarm");
  render(<RightPanel cwd="/repo" isGit sessionId="session-1" />);

  expect(screen.getByTestId("panel-swarm")).toBeTruthy();
  expect(screen.getByTestId("mock-live-swarm-board").textContent).toContain("Swarm:swarm-live-77");
  expect(screen.getByTestId("panel-swarm-active")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Jump worker" }));
  expect(setActiveTabMock).toHaveBeenCalledWith("session-1", "tab-worker-1");
  // Clicking a worker also opens a switchable closeable Subagent pill tab right inside the RightPanel
  expect(screen.getByTestId("panel-subagent-tab-worker-1")).toBeTruthy();
  expect(screen.getByTestId("panel-hub-subagent-worker-1")).toBeTruthy();
  fireEvent.click(screen.getByTestId("panel-subagent-tab-close-worker-1"));
  expect(screen.queryByTestId("panel-subagent-tab-worker-1")).toBeNull();
});

it("supports the + New Tab Hub, closeable Side Question / Terminal / Plugins pill tabs, Overview switcher, maximize, and close", async () => {
  const { setPrefs } = await import("@/lib/prefs");
  render(<RightPanel cwd="/repo" isGit branch="main" browser sessionId="session-2" />);

  // Header controls: +, Overview switcher, Maximize, Close
  expect(screen.getByTestId("right-panel-overview-switcher")).toBeTruthy();
  const maxBtn = screen.getByTestId("right-panel-maximize");
  const aside = document.querySelector("[data-right-panel]")!;
  expect(aside.getAttribute("data-maximized")).toBe("false");
  fireEvent.click(maxBtn);
  expect(aside.getAttribute("data-maximized")).toBe("true");
  fireEvent.click(maxBtn);
  expect(aside.getAttribute("data-maximized")).toBe("false");

  // Open + New Tab Hub
  fireEvent.click(screen.getByTestId("right-panel-new-tab"));
  expect(screen.getByTestId("right-panel-new-tab-hub")).toBeTruthy();
  expect(screen.getByTestId("hub-open-swarm")).toBeTruthy();
  expect(screen.getByTestId("hub-open-changes")).toBeTruthy();
  expect(screen.getByTestId("hub-open-terminal")).toBeTruthy();
  expect(screen.getByTestId("hub-open-files")).toBeTruthy();
  expect(screen.getByTestId("hub-open-browser")).toBeTruthy();
  expect(screen.getByTestId("hub-open-side-question")).toBeTruthy();
  expect(screen.getByTestId("hub-open-plugins")).toBeTruthy();

  // Open Side Question as a closeable pill tab and add a note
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

  // Open Terminal & Plugins from + Hub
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
