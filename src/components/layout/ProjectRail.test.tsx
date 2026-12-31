import { act, cleanup, fireEvent, render as renderBare, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";
import { wirePipeline } from "@/test/fakeAutomationMachine";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { Home } from "@/icons";
import { AppDestinations, DEFAULT_SIDEBAR_VISIBILITY, setSidebarVisibilityOverrides } from "./ProjectRail";
import { resetPortfolioStoresForTests, seedPortfolioQuotaPaceForTests } from "@/components/portfolio/portfolioData";

vi.mock("./SessionSidebar", () => ({ SessionSidebar: () => null }));
vi.mock("./ChatListSidebar", () => ({ ChatListSidebar: () => null }));
vi.mock("./SessionRowExtras", () => ({ SessionRowData: () => null }));
let sessionView: string = "agents";
/** The app has one tooltip provider around everything. */
const render = (ui: ReactElement) => renderBare(ui, { wrapper: TooltipProvider });
const openCloudVmsMock = vi.fn();
const openNewTeamMock = vi.fn();
const openPortfolioMock = vi.fn();
let mockSessions: { id: string; archived?: boolean; modified: string; tabs: { status: string }[] }[] = [];
let mockMachineSessions: object[] = [];
let mockMachinePipelines: object[] = [];
let mockLocalSections: { id: string; name: string; sessions: string[]; workstream?: { state: string; managerSessionIds: string[]; compactSidebar: boolean } }[] = [];
let cloudOrgs: Record<string, { workspaces: { workspace: { id: string; orgId: string; state: string }; latestOperation: null }[] }> = {};
vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ sessions: mockSessions, view: sessionView }),
  openCloudVms: () => openCloudVmsMock(),
  openNewTeam: () => openNewTeamMock(),
  openPortfolio: (id?: string | null) => openPortfolioMock(id),
}));
vi.mock("@/lib/localSections", () => ({
  useLocalSections: () => ({ revision: 1, sections: mockLocalSections, error: null, dialog: null }),
  refreshLocalSections: vi.fn(async () => undefined),
}));
vi.mock("@/lib/machineDashboard", () => ({
  useMachineDashboard: () => mockMachineSessions,
  openMachineSession: vi.fn(),
}));
vi.mock("@/lib/machineAutomations", () => ({ getMachinePipelines: () => mockMachinePipelines, subscribeMachinePipelines: () => () => {} }));
let automations: { lastOutcome?: string }[] = [];
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations }) }));
vi.mock("@/lib/cloudCatalog", () => {
  const catalog = { orgs: {} };
  return { useCloudCatalog: () => ({ orgs: cloudOrgs }), getCloudCatalog: () => catalog, subscribeCloudCatalog: () => () => undefined };
});
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => [] }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: [] }) }));

beforeEach(() => {
  sessionView = "agents";
  automations = [];
  cloudOrgs = {};
  mockSessions = [];
  mockMachineSessions = [];
  mockMachinePipelines = [];
  mockLocalSections = [];
  openCloudVmsMock.mockReset();
  openPortfolioMock.mockReset();
  resetPortfolioStoresForTests();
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
  expect(labels).toEqual(["New session", "New team", OVERVIEW, "Cloud VMs", "Automations", "Plugins", "Issues"]);
});

const OVERVIEW = "Overview, 0 needs you, 0 working, 0 done, 0 not started";

it("counts the sessions of paired machines in Overview's totals, by their Autopilot runs", () => {
  const key = (id: string) => `machine:box:P1:${id}`;
  const session = (id: string, status: string) => ({ kind: "machine", id: key(id), key: key(id), archived: false, modified: "2026-12-24T01:00:00Z", tabs: [{ status }] });
  mockMachineSessions = [session("asks", "waiting"), session("ready", "completed"), session("works", "in_progress")];
  mockMachinePipelines = [wirePipeline("p1", "readyToMerge", "2026-12-24T01:00:00Z", { author: { sessionId: key("ready"), tabId: "t" } })];
  const open = vi.fn();
  render(<AppDestinations onOpenHome={open} onNewSession={open} onSearch={open} onOpenIssues={open} onOpenAgents={open} onOpenAutomations={open} onOpenSkills={open} />);
  expect(screen.getByRole("button", { name: "Overview, 2 needs you, 1 working, 0 done, 0 not started" })).toBeTruthy();
});

it("does not bring Overview back for someone who hid it", () => {
  const open = vi.fn();
  act(() => setSidebarVisibilityOverrides({ showOverview: false }));
  try {
    render(<AppDestinations onOpenHome={open} onNewSession={open} onSearch={open} onOpenIssues={open} onOpenAgents={open} onOpenAutomations={open} onOpenSkills={open} />);
    expect(screen.queryByRole("button", { name: /^Overview/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Automations" })).toBeTruthy();
  } finally {
    act(() => setSidebarVisibilityOverrides(null));
  }
});

it("keeps streamlined default destinations (New session, Overview, Cloud VMs, Automations, Plugins) and hides Portfolio, Issues, and Bots when experimental switches are off", () => {
  expect(DEFAULT_SIDEBAR_VISIBILITY.showOverview).toBe(true);
  expect(DEFAULT_SIDEBAR_VISIBILITY.showPortfolio).toBe(true);
  expect(DEFAULT_SIDEBAR_VISIBILITY.showCloudVms).toBe(true);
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
  expect(labels).toEqual(["New session", "New team", OVERVIEW, "Cloud VMs", "Automations", "Plugins", "Issues"]);
  // Default top nav hides noisy boxed keycaps while keeping aria-keyshortcuts intact.
  expect(buttons.every((button) => button.querySelector("kbd") === null)).toBe(true);
  expect(screen.getByRole("button", { name: "New session" }).className).not.toContain("tx-control");
  expect(screen.queryByRole("button", { name: /^Portfolio/ })).toBeNull();
  expect(screen.getByRole("button", { name: /^Issues/ })).toBeTruthy();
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
  // "New team" stands after "New session".
  expect(buttons).toHaveLength(7);
  for (const button of buttons) {
    const label = button.querySelector("[data-destination-label]");
    expect(label).toBeTruthy();
    if (button.getAttribute("aria-label") === "New team") {
      // It gives way whole: only its icon stays beside "New session" until both words fit.
      expect(label?.className.split(" ")).toEqual(["hidden", "whitespace-nowrap", "@[15rem]/destination-pair:inline"]);
      expect(button.querySelector("svg")).toBeTruthy();
      expect(button.closest("[data-destination-pair]")?.className).toContain("@container/destination-pair");
      continue;
    }
    expect(label?.className).toContain("min-w-0");
    expect(label?.className).toContain("truncate");
  }

  buttons[0].focus();
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(buttons[1]);
  fireEvent.keyDown(buttons[1], { key: "End" });
  expect(document.activeElement).toBe(buttons[6]);
  fireEvent.keyDown(buttons[6], { key: "Home" });
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowUp" });
  expect(document.activeElement).toBe(buttons[6]);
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
  expect(automations.className).toContain("bg-selected");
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
  // A quiet number: no fill, and no color where nothing needs attention.
  expect(pill.className).not.toContain("bg-");
  expect(pill.className).toContain("text-muted-foreground");

  fireEvent.click(cloudButton);
  expect(openCloudVmsMock).toHaveBeenCalledOnce();
});

it("places Portfolio underneath Overview when experimental.portfolio is enabled, defaults to openPortfolio when omitted, highlights active state, and shows over-budget or running pills", () => {
  noteExperimentalSettings({ nativeCodex: false, portfolio: true });
  sessionView = "portfolio";
  mockLocalSections = [
    {
      id: "sec-1",
      name: "Schema v3",
      sessions: ["s-1", "s-2"],
      workstream: { state: "active", managerSessionIds: [], compactSidebar: false },
    },
  ];
  mockSessions = [
    { id: "s-1", archived: false, modified: "2026-12-22T18:00:00Z", tabs: [{ status: "in_progress" }] },
    { id: "s-2", archived: false, modified: "2026-12-22T17:55:00Z", tabs: [{ status: "in_progress" }] },
  ];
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

  const portfolioBtn = screen.getByRole("button", { name: "Portfolio, 2 running" });
  expect(portfolioBtn.getAttribute("aria-pressed")).toBe("true");
  expect(portfolioBtn.className).toContain("bg-selected");
  expect(screen.getByTestId("portfolio-nav-pill").textContent).toBe("2");
  expect(screen.getByTestId("portfolio-nav-pill").className).toContain("text-add");

  fireEvent.click(portfolioBtn);
  expect(openPortfolioMock).toHaveBeenCalledOnce();

  // Over-budget pace takes precedence with an error-toned multiplier pill.
  act(() => {
    seedPortfolioQuotaPaceForTests("6h", {
      generatedAt: new Date().toISOString(),
      range: "6h",
      reservePct: 5,
      overBudgetCount: 1,
      attribution: [],
      windows: [
        {
          agent: "claude",
          providerLabel: "Claude Code",
          accountId: "personal",
          windowKey: "7d",
          usedPercent: 11,
          leftPct: 89,
          hoursToReset: 156,
          budgetPctPerHr: 0.56,
          burnPctPerHr: 2.27,
          xBudget: 4.1,
          emptyInHours: 39,
          emptyBeforeReset: true,
          status: "over",
          sparkline: [],
        },
      ],
    });
  });

  const onOpenPortfolio = vi.fn();
  rerender(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenPortfolio={onOpenPortfolio}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const pill = screen.getByTestId("portfolio-nav-pill");
  expect(pill.textContent).toBe("4.1×");
  expect(pill.className).toContain("text-destructive");
  fireEvent.click(screen.getByRole("button", { name: "Portfolio, Over budget (4.1×)" }));
  expect(onOpenPortfolio).toHaveBeenCalledOnce();
});

it("gives Overview a drawing of its own, not the house of Home", () => {
  render(<><Home /><AppDestinations onOpenHome={vi.fn()} onNewSession={vi.fn()} onSearch={vi.fn()} onOpenIssues={vi.fn()} onOpenAgents={vi.fn()} onOpenAutomations={vi.fn()} onOpenSkills={vi.fn()} /></>);
  const house = document.querySelector("svg")!.innerHTML;
  const overview = screen.getByRole("button", { name: /^Overview/ }).querySelector("svg")!.innerHTML;
  expect(overview).not.toBe(house);
});

it("offers New team beside New session, quieter, and reaches both with the arrow keys", () => {
  openNewTeamMock.mockReset();
  const onNewSession = vi.fn();
  render(<AppDestinations onOpenHome={vi.fn()} onNewSession={onNewSession} onSearch={vi.fn()} onOpenIssues={vi.fn()} onOpenAgents={vi.fn()} onOpenAutomations={vi.fn()} onOpenSkills={vi.fn()} />);
  const session = screen.getByRole("button", { name: "New session" });
  const team = screen.getByRole("button", { name: "New team" });
  expect(session.nextElementSibling).toBe(team);
  // Both are plain rows, as every destination: the first in full ink, the second muted, neither in a box.
  expect(session.className.split(" ")).toContain("text-foreground");
  expect(team.className.split(" ")).toContain("text-muted-foreground");
  for (const button of [session, team]) expect(button.className).not.toMatch(/tx-control|shadow-hairline/);
  session.focus();
  fireEvent.keyDown(session, { key: "ArrowRight" });
  expect(document.activeElement).toBe(team);
  fireEvent.keyDown(team, { key: "ArrowRight" });
  expect(document.activeElement).toBe(team);
  fireEvent.keyDown(team, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Overview/ }));
  fireEvent.click(team);
  expect(openNewTeamMock).toHaveBeenCalledOnce();
  expect(onNewSession).not.toHaveBeenCalled();
});
