import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { AppDestinations, DEFAULT_SIDEBAR_VISIBILITY } from "./ProjectRail";

vi.mock("./SessionSidebar", () => ({ SessionSidebar: () => null }));
vi.mock("./ChatListSidebar", () => ({ ChatListSidebar: () => null }));
vi.mock("./SessionRowExtras", () => ({ SessionRowData: () => null }));
let sessionView: string = "agents";
const openCloudVmsMock = vi.fn();
const openLiveDiveMock = vi.fn();
let cloudOrgs: Record<string, { workspaces: { workspace: { id: string; orgId: string; state: string }; latestOperation: null }[] }> = {};
let liveDiveStatusState: { running: boolean; hudVisible: boolean; state: string } = {
  running: false,
  hudVisible: false,
  state: "idle",
};
vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ sessions: [], view: sessionView }),
  openCloudVms: () => openCloudVmsMock(),
  openLiveDive: () => openLiveDiveMock(),
}));
vi.mock("@/lib/liveDive", () => ({
  useLiveDiveStatus: () => liveDiveStatusState,
}));
let automations: { lastOutcome?: string }[] = [];
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations }) }));
vi.mock("@/lib/cloudCatalog", () => ({ useCloudCatalog: () => ({ orgs: cloudOrgs }) }));
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => [] }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: [] }) }));

beforeEach(() => {
  sessionView = "agents";
  automations = [];
  cloudOrgs = {};
  liveDiveStatusState = { running: false, hudVisible: false, state: "idle" };
  openCloudVmsMock.mockReset();
  openLiveDiveMock.mockReset();
  setPrefs({ shortcuts: {} });
  resetExperimentalSettingsForTests();
});
afterEach(() => {
  cleanup();
  resetExperimentalSettingsForTests();
});

it("defaults showBots to true for the sidebar section above Projects without duplicating Bots above Automations", () => {
  expect(DEFAULT_SIDEBAR_VISIBILITY.showBots).toBe(true);
  noteExperimentalSettings({
    nativeCodex: false,
    orchestratorRuns: false,
    localVmTasks: false,
    experimentalChatTerminalHandoff: false,
    experimentalLegacyPtyAgent: false,
    worktreeFromRemoteMain: true,
    antigravityClaudeGptLimits: false,
    bots: true,
  });
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const labels = screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
  expect(labels).toEqual(["New session", "Cloud VMs", "Live Dive", "Automations", "Plugins"]);
});

it("keeps streamlined default destinations (New session, Cloud VMs, Live Dive, Automations, Plugins) and hides Overview, Issues, and Bots when experimental Bots is off", () => {
  expect(DEFAULT_SIDEBAR_VISIBILITY.showCloudVms).toBe(true);
  expect(DEFAULT_SIDEBAR_VISIBILITY.showLiveDive).toBe(true);
  const onOpenSkills = vi.fn();
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={onOpenSkills}
    />,
  );
  const buttons = screen.getAllByRole("button");
  const labels = buttons.map((button) => button.getAttribute("aria-label"));
  expect(labels).toEqual(["New session", "Cloud VMs", "Live Dive", "Automations", "Plugins"]);
  // Default top nav hides noisy boxed keycaps while keeping aria-keyshortcuts intact.
  expect(buttons.every((button) => button.querySelector("kbd") === null)).toBe(true);
  expect(screen.getByRole("button", { name: "New session" }).className).toContain("border-border");
  expect(screen.queryByRole("button", { name: /^Overview/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Issues/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Bots/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
  expect(onOpenSkills).toHaveBeenCalledOnce();
});

it("keeps Overview keycaps and ARIA in sync when Overview and nav keycaps visibility are enabled", () => {
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
      visibility={{ showOverview: true, showNavKeycaps: true }}
    />,
  );
  const overview = screen.getByRole("button", { name: /^Overview/ });
  expect(overview.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+0");
  expect(overview.textContent).toContain("Ctrl+Shift+0");
  act(() => setPrefs({ shortcuts: { "app.agentDashboard": ["mod+shift+a", "mod+0"] } }));
  expect(overview.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+A Control+0");
  expect(overview.textContent).toContain("Ctrl+Shift+A");
  const unboundCases: Record<string, string[]>[] = [{ "session.tab1": ["mod+shift+0"] }, { "app.agentDashboard": [] }];
  for (const shortcuts of unboundCases) {
    act(() => setPrefs({ shortcuts }));
    expect(overview.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(overview.querySelector("kbd")).toBeNull();
  }
});

it("truncates destination labels for narrow widths and supports ArrowDown/ArrowUp/Home/End keyboard navigation", () => {
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const toolbar = screen.getByRole("toolbar", { name: "Destinations" });
  const buttons = toolbar.querySelectorAll<HTMLButtonElement>("button");
  expect(buttons).toHaveLength(5);
  for (const button of buttons) {
    const label = button.querySelector("[data-destination-label]");
    expect(label).toBeTruthy();
    expect(label?.className).toContain("min-w-0");
    expect(label?.className).toContain("truncate");
  }

  buttons[0].focus();
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(buttons[1]);
  fireEvent.keyDown(buttons[1], { key: "End" });
  expect(document.activeElement).toBe(buttons[4]);
  fireEvent.keyDown(buttons[4], { key: "Home" });
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowUp" });
  expect(document.activeElement).toBe(buttons[4]);
});

it("highlights active Automations and Plugins destinations cleanly with inset focus rings", () => {
  sessionView = "automations";
  const { rerender } = render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const automations = screen.getByRole("button", { name: "Automations" });
  expect(automations.getAttribute("aria-pressed")).toBe("true");
  expect(automations.className).toContain("bg-selected");
  expect(automations.className).toContain("font-medium");
  expect(automations.className).toContain("shadow-hairline");
  expect(automations.className).toContain("focus-visible:ring-inset");

  sessionView = "skills";
  rerender(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const plugins = screen.getByRole("button", { name: "Plugins" });
  expect(plugins.getAttribute("aria-pressed")).toBe("true");
  expect(plugins.className).toContain("bg-selected");
  expect(plugins.className).toContain("font-medium");
  expect(screen.getByRole("button", { name: "Automations" }).getAttribute("aria-pressed")).toBe("false");
});

it("marks a running destination with the working pinwheel and a failure with a still warning count", () => {
  const props = {
    onOpenHome: vi.fn(),
    onNewSession: vi.fn(),
    onSearch: vi.fn(),
    onOpenIssues: vi.fn(),
    onOpenAgents: vi.fn(),
    onOpenAutomations: vi.fn(),
    onOpenSkills: vi.fn(),
  };
  automations = [{ lastOutcome: "running" }];
  const view = render(<AppDestinations {...props} />);
  const button = screen.getByRole("button", { name: /^Automations/ });
  const glyph = button.querySelector('[data-status-pinwheel="working"]');
  expect(glyph?.getAttribute("aria-hidden")).toBe("true");
  expect(button.querySelector("[class*='animate-pulse']")).toBeNull();

  automations = [{ lastOutcome: "failed" }];
  view.rerender(<AppDestinations {...props} />);
  expect(button.querySelector("[data-status-pinwheel]")).toBeNull();
  expect(button.querySelector(".text-warning")?.textContent).toBe("1");
});

it("opens Cloud VMs on click, highlights active when view === 'cloud', and renders live running count pill", () => {
  sessionView = "cloud";
  cloudOrgs = {
    "org-1": {
      workspaces: [
        { workspace: { id: "ws-1", orgId: "org-1", state: "ready" }, latestOperation: null },
        { workspace: { id: "ws-2", orgId: "org-1", state: "ready" }, latestOperation: null },
        { workspace: { id: "ws-3", orgId: "org-1", state: "suspended" }, latestOperation: null },
      ],
    },
  };
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const cloudButton = screen.getByRole("button", { name: "Cloud VMs, 2 running" });
  expect(cloudButton.getAttribute("aria-pressed")).toBe("true");
  expect(cloudButton.className).toContain("bg-selected");
  const pill = screen.getByTestId("cloud-vms-running-count");
  expect(pill.textContent).toBe("2");
  expect(pill.className).toContain("bg-add/15");
  expect(pill.className).toContain("text-add");

  fireEvent.click(cloudButton);
  expect(openCloudVmsMock).toHaveBeenCalledOnce();
});

it("opens Live Dive on click, highlights active when view === 'liveDive', and shows live pulsing dot when active", () => {
  sessionView = "liveDive";
  liveDiveStatusState = { running: true, hudVisible: true, state: "driving" };
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const liveDiveButton = screen.getByRole("button", { name: "Live Dive, Live · driving" });
  expect(liveDiveButton.getAttribute("aria-pressed")).toBe("true");
  expect(liveDiveButton.className).toContain("bg-selected");
  const dot = screen.getByTestId("live-dive-active-dot");
  expect(dot.className).toContain("bg-add");
  expect(dot.className).toContain("animate-pulse");

  fireEvent.click(liveDiveButton);
  expect(openLiveDiveMock).toHaveBeenCalledOnce();
});
