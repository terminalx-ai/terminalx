import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry } from "@/types/session";
import type { TerminalPane } from "@/lib/terminal";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { clearNewSessionOverview, prepareNewSessionOverview } from "@/lib/newSessionOverview";
import { registerReconciledSessionKey, resetOptimisticSessionsForTests } from "@/lib/optimisticSession";

const mocks = vi.hoisted(() => ({
  showPanelTab: vi.fn(),
  showPanelBackgroundTask: vi.fn(),
  activateLatestTerminal: vi.fn(async () => undefined),
  selectSessionTab: vi.fn(),
  openExternalWebUrl: vi.fn(async () => undefined),
  openImageViewer: vi.fn(),
  openArtifactTab: vi.fn(),
  openAttachment: vi.fn(),
  setLastFocused: vi.fn(),
  openTarget: vi.fn(),
  setActiveTab: vi.fn(async () => undefined),
  showRunView: vi.fn(),
  activeSwarmId: null as string | null,
  sessionSwarmBySession: new Map<string, string | null>(),
  getSwarmSnapshot: vi.fn(async () => null as unknown),
  listSwarms: vi.fn(async () => [] as unknown[]),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => []),
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));
vi.mock("@/lib/panelTab", () => ({
  showPanelTab: mocks.showPanelTab,
  showPanelBackgroundTask: mocks.showPanelBackgroundTask,
}));
vi.mock("@/lib/terminal", () => ({
  useTerminals: () => ({ panes: [], selected: {} }),
  activateLatestTerminal: mocks.activateLatestTerminal,
  selectSessionTab: mocks.selectSessionTab,
}));
vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: mocks.openExternalWebUrl,
}));
vi.mock("@/lib/imageViewer", () => ({
  openImageViewer: mocks.openImageViewer,
}));
vi.mock("@/lib/editors", () => ({
  openArtifactTab: mocks.openArtifactTab,
  openAttachment: mocks.openAttachment,
  setLastFocused: mocks.setLastFocused,
}));
vi.mock("@/lib/sessions", () => ({
  openTarget: mocks.openTarget,
  setActiveTab: mocks.setActiveTab,
}));
vi.mock("@/lib/orchestration", () => ({
  useRun: () => null,
  showRunView: mocks.showRunView,
}));
vi.mock("@/lib/localArtifacts", () => ({
  useLocalArtifacts: () => ({ artifacts: [], loading: false, error: null, reload: vi.fn() }),
}));
vi.mock("@/lib/agentEvents", () => ({
  useTabLogEvents: () => ({ events: [], version: 0 }),
}));
vi.mock("@/lib/swarmCommand", () => ({
  useActiveSwarmId: () => mocks.activeSwarmId,
  useActiveSwarmSelection: () => ({ swarmId: mocks.activeSwarmId, explicit: false, sessionId: null }),
  useSessionSwarmInfo: (sessionId?: string) => ({
    swarmId: sessionId ? (mocks.sessionSwarmBySession.get(sessionId) ?? null) : null,
    coordinatorTabIds: new Set(),
    workerTabIds: new Set(),
    resolving: false,
  }),
  resolveEffectiveSwarmId: (active: string | null, _sid?: string, resolved?: string | null) =>
    resolved ?? active ?? null,
}));
vi.mock("@/lib/swarmClient", () => ({
  getSwarmSnapshot: mocks.getSwarmSnapshot,
  listSwarms: mocks.listSwarms,
}));

const {
  SessionOverviewMenu,
  computeOverviewAlignOffset,
  extractOverviewBackgroundTasks,
  extractOverviewGoals,
  extractOverviewSubagents,
  extractOverviewUploads,
} = await import("./SessionOverviewMenu");

function makeSession(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    id: "sess-1",
    projectPath: "/repo",
    cwd: "/repo/worktree-1",
    title: "Session overview work",
    branch: "ui/session-overview",
    tabs: [
      {
        id: "tab-1",
        title: "Main agent",
        harness: "claude",
        status: "idle",
        created: "2026-12-05T10:00:00Z",
      },
    ],
    activeTab: "tab-1",
    created: "2026-12-05T10:00:00Z",
    ...overrides,
  } as SessionEntry;
}

const SAMPLE_PRS = [
  { number: 1757, title: "Introduce workbench design tokens", url: "https://github.com/org/repo/pull/1757", state: "MERGED" as const },
  { number: 1758, title: "Frame AppShell in inset sheet", url: "https://github.com/org/repo/pull/1758", state: "MERGED" as const },
  { number: 1759, title: "Refine chat timeline spacing", url: "https://github.com/org/repo/pull/1759", state: "OPEN" as const },
  { number: 1760, title: "Land Stages 2-4 polish", url: "https://github.com/org/repo/pull/1760", state: "MERGED" as const },
  { number: 1761, title: "Align Settings modal geometry", url: "https://github.com/org/repo/pull/1761", state: "CLOSED" as const },
  { number: 1762, title: "Polish side pane headers", url: "https://github.com/org/repo/pull/1762", state: "DRAFT" as const },
];

const SAMPLE_SUBAGENTS = [
  { id: "w1", name: "wave7-verifier", label: "Team agent (wave7-verifier)", state: "working" as const, tabId: "tab-w1" },
  { id: "w2", name: "polish-sidebar", label: "Team agent (polish-sidebar)", state: "working" as const },
  { id: "w3", name: "monitor", label: "Team agent (monitor)", state: "done" as const },
  { id: "w4", name: "fix-bugs", label: "Team agent (fix-bugs)", state: "stopped" as const },
  { id: "w5", name: "tokens-ui", label: "Team agent (tokens-ui)", state: "killed" as const },
];

const SAMPLE_TASKS = [
  { id: "task-1", label: "Inspect main CI run status", status: "running" as const, paneId: "pane-1" },
  { id: "task-2", label: "Build desktop bundle", status: "done" as const, paneId: "pane-2" },
  { id: "task-3", label: "Retry-safe screenshot capture", status: "error" as const },
  { id: "task-4", label: "Run type-scale check", status: "done" as const },
  { id: "task-5", label: "Archive build outputs", status: "done" as const },
];

const SAMPLE_GOALS = [
  { id: "codex-goal", objective: "Ship session overview popover menu with full tests", status: "active" as const, source: "codex" as const },
];

const SAMPLE_ARTIFACTS = [
  { slug: "ui-audit-report", title: "UI Audit Report", kind: "markdown" as const, version: 2 },
];

const SAMPLE_UPLOADS = [
  { id: "u1", name: "Header Screenshot.png", kind: "image" as const, url: "https://example.com/1.png" },
  { id: "u2", name: "Collapsed Card.png", kind: "image" as const, url: "https://example.com/2.png" },
  { id: "u3", name: "Expanded PRs.jpg", kind: "image" as const, path: "/tmp/3.jpg" },
  { id: "u4", name: "Subagent List.jpg", kind: "image" as const, url: "https://example.com/4.jpg" },
  { id: "u5", name: "spec-notes.md", kind: "file" as const, path: "/tmp/spec-notes.md" },
];

function renderMenu(props: Partial<React.ComponentProps<typeof SessionOverviewMenu>> = {}) {
  return render(
    <TooltipProvider>
      <div data-testid="outside-area">Outside</div>
      <SessionOverviewMenu
        session={makeSession()}
        isGit
        local
        hasBrowser
        hasArtifacts
        hasComputer
        pullRequests={SAMPLE_PRS}
        subagents={SAMPLE_SUBAGENTS}
        backgroundTasks={SAMPLE_TASKS}
        goals={SAMPLE_GOALS}
        artifacts={SAMPLE_ARTIFACTS}
        uploads={SAMPLE_UPLOADS}
        {...props}
      />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.activeSwarmId = null;
  mocks.sessionSwarmBySession.clear();
  mocks.getSwarmSnapshot.mockResolvedValue(null);
  mocks.listSwarms.mockResolvedValue([]);
  clearNewSessionOverview();
  resetOptimisticSessionsForTests();
  setPrefs({ panelOpen: false });
});

afterEach(() => {
  clearNewSessionOverview();
  resetOptimisticSessionsForTests();
  cleanup();
});

describe("SessionOverviewMenu", () => {
  it("opens on trigger click, renders quick actions and plugins submenu, and triggers action handlers", async () => {
    const onOpenReview = vi.fn();
    const onOpenFiles = vi.fn();
    const onOpenTerminal = vi.fn();
    const onOpenPanelTab = vi.fn();

    renderMenu({ onOpenReview, onOpenFiles, onOpenTerminal, onOpenPanelTab });

    const trigger = screen.getByTestId("session-overview-menu-button");
    expect(trigger.getAttribute("aria-label")).toBe("Session overview");
    expect(screen.queryByTestId("session-overview-menu")).toBeNull();

    // Open menu
    fireEvent.click(trigger);
    const menu = await screen.findByTestId("session-overview-menu");
    expect(within(menu).getByText("Overview")).toBeTruthy();
    expect(within(menu).getByTestId("overview-action-review")).toBeTruthy();
    expect(within(menu).getByTestId("overview-action-files")).toBeTruthy();
    expect(within(menu).getByTestId("overview-action-terminal")).toBeTruthy();
    expect(within(menu).getByTestId("overview-action-plugins")).toBeTruthy();

    // Click Review -> calls handler and closes menu
    fireEvent.click(within(menu).getByTestId("overview-action-review"));
    expect(onOpenReview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());

    // Reopen and click Files
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-action-files"));
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());

    // Reopen and click Terminal
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-action-terminal"));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());

    // Reopen and expand Plugins submenu -> click Browser
    fireEvent.click(trigger);
    const pluginsBtn = await screen.findByTestId("overview-action-plugins");
    fireEvent.click(pluginsBtn);
    const submenu = screen.getByTestId("overview-plugins-submenu");
    expect(within(submenu).getByTestId("overview-plugin-swarm")).toBeTruthy();
    expect(within(submenu).getByTestId("overview-plugin-browser")).toBeTruthy();
    fireEvent.click(within(submenu).getByTestId("overview-plugin-browser"));
    expect(onOpenPanelTab).toHaveBeenCalledWith("browser");
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());
  });

  it("expands and collapses sections and paginates with See all / See less", async () => {
    renderMenu({ defaultOpen: true });

    // Pull Requests starts expanded with 4 items and "See all"
    const prsSection = screen.getByTestId("overview-section-prs");
    expect(within(prsSection).getByTestId("overview-section-count-prs").textContent).toBe("6");
    expect(within(prsSection).getByTestId("overview-pr-1757")).toBeTruthy();
    expect(within(prsSection).getByTestId("overview-pr-1760")).toBeTruthy();
    expect(within(prsSection).queryByTestId("overview-pr-1761")).toBeNull();

    fireEvent.click(within(prsSection).getByTestId("overview-prs-see-all"));
    expect(within(prsSection).getByTestId("overview-pr-1761")).toBeTruthy();
    expect(within(prsSection).getByTestId("overview-pr-1762")).toBeTruthy();
    expect(within(prsSection).getByTestId("overview-prs-see-all").textContent).toBe("See less");

    fireEvent.click(within(prsSection).getByTestId("overview-prs-see-all"));
    expect(within(prsSection).queryByTestId("overview-pr-1761")).toBeNull();
    expect(within(prsSection).getByTestId("overview-prs-see-all").textContent).toBe("See all");

    // Collapse Pull Requests section via header click
    const prToggle = within(prsSection).getByTestId("overview-section-toggle-prs");
    expect(prToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(prToggle);
    expect(prToggle.getAttribute("aria-expanded")).toBe("false");
    // Folded rows ease away but stay in the page, out of reach.
    expect(within(prsSection).getByTestId("overview-pr-1757").closest("[inert][aria-hidden='true']")).not.toBeNull();

    // Background Tasks starts expanded with 4 items -> toggle collapse & expand, then See all / See less
    const tasksSection = screen.getByTestId("overview-section-tasks");
    const tasksToggle = within(tasksSection).getByTestId("overview-section-toggle-tasks");
    expect(tasksToggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(tasksSection).getByTestId("overview-task-task-1")).toBeTruthy();
    expect(within(tasksSection).queryByTestId("overview-task-task-5")).toBeNull();

    fireEvent.click(tasksToggle);
    expect(tasksToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(tasksSection).getByTestId("overview-task-task-1").closest("[inert][aria-hidden='true']")).not.toBeNull();

    fireEvent.click(tasksToggle);
    expect(tasksToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(within(tasksSection).getByTestId("overview-tasks-see-all"));
    expect(within(tasksSection).getByTestId("overview-task-task-5")).toBeTruthy();

    // Subagents shows "Show 1 more subagents" -> expands to show 5th item
    const subagentsSection = screen.getByTestId("overview-section-subagents");
    expect(within(subagentsSection).queryByTestId("overview-subagent-tokens-ui")).toBeNull();
    fireEvent.click(within(subagentsSection).getByTestId("overview-subagents-see-all"));
    expect(within(subagentsSection).getByTestId("overview-subagent-tokens-ui")).toBeTruthy();
    expect(within(subagentsSection).getByTestId("overview-subagents-see-all").textContent).toBe("See less");

    // Uploads shows first 4 items -> See all reveals 5th
    const uploadsSection = screen.getByTestId("overview-section-uploads");
    expect(within(uploadsSection).queryByTestId("overview-upload-u5")).toBeNull();
    fireEvent.click(within(uploadsSection).getByTestId("overview-uploads-see-all"));
    expect(within(uploadsSection).getByTestId("overview-upload-u5")).toBeTruthy();
    expect(within(uploadsSection).getByTestId("overview-uploads-see-all").textContent).toBe("See less");

    // Overflow ⋮ menu expands/collapses all sections
    fireEvent.click(screen.getByTestId("session-overview-more-button"));
    fireEvent.click(screen.getByTestId("overview-more-collapse-all"));
    expect(screen.getByTestId("overview-section-toggle-uploads").getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("overview-section-toggle-artifacts").getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByTestId("session-overview-more-button"));
    fireEvent.click(screen.getByTestId("overview-more-expand-all"));
    expect(screen.getByTestId("overview-section-toggle-goals").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("overview-goal-codex-goal")).toBeTruthy();
  });

  it("wires default controllers for quick actions, PRs, external PR globe, subagents, tasks, artifacts, and uploads", async () => {
    renderMenu();
    const trigger = screen.getByTestId("session-overview-menu-button");

    // Default Review -> showPanelTab("changes")
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-action-review"));
    expect(mocks.showPanelTab).toHaveBeenCalledWith("changes");

    // Default Files -> showPanelTab("files")
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-action-files"));
    expect(mocks.showPanelTab).toHaveBeenCalledWith("files");

    // Default Terminal -> opens Right Sidebar terminal dock (no center terminal tabs)
    setPrefs({ panelOpen: false, panelTerminalDock: false, panelTerminalOpen: false });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-action-terminal"));
    expect(getPrefs()).toMatchObject({ panelOpen: true, panelTerminalDock: true, panelTerminalOpen: true });

    // External PR globe opens URL without closing or invoking branch panel
    mocks.showPanelTab.mockClear();
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-pr-external-1758"));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith("https://github.com/org/repo/pull/1758");
    expect(mocks.showPanelTab).not.toHaveBeenCalled();

    // Clicking PR row opens branch/checks panel
    fireEvent.click(screen.getByTestId("overview-pr-1758"));
    expect(mocks.showPanelTab).toHaveBeenCalledWith("branch");

    // Clicking Subagent row opens swarm panel and focuses worker tab
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-subagent-wave7-verifier"));
    expect(mocks.showPanelTab).toHaveBeenCalledWith("swarm");
    expect(mocks.setActiveTab).toHaveBeenCalledWith("sess-1", "tab-w1");

    // Clicking Background Task focuses the task/terminal in the Right Panel
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-task-task-1"));
    expect(mocks.showPanelBackgroundTask).toHaveBeenCalledWith("pane-1");

    // Clicking Artifact opens artifact tab and Artifacts panel
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-artifact-ui-audit-report"));
    expect(mocks.openArtifactTab).toHaveBeenCalledWith("sess-1", "/repo/worktree-1", {
      slug: "ui-audit-report",
      title: "UI Audit Report",
      version: 2,
    });
    expect(mocks.showPanelTab).toHaveBeenCalledWith("artifacts");

    // Clicking Image Upload opens image viewer
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-upload-u2"));
    expect(mocks.openImageViewer).toHaveBeenCalledTimes(1);
    const [viewerImages, viewerIdx] = mocks.openImageViewer.mock.calls[0];
    expect(viewerImages).toHaveLength(4);
    expect(viewerIdx).toBe(1);

    // Clicking non-image File Upload opens attachment editor
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByTestId("overview-uploads-see-all"));
    fireEvent.click(screen.getByTestId("overview-upload-u5"));
    expect(mocks.openAttachment).toHaveBeenCalledWith(
      "sess-1",
      { path: "/tmp/spec-notes.md", name: "spec-notes.md" },
      undefined,
      "/repo/worktree-1",
    );
    expect(mocks.setLastFocused).toHaveBeenCalledWith("editor");
  });

  it("hides empty sections cleanly", async () => {
    renderMenu({
      defaultOpen: true,
      pullRequests: [],
      subagents: [],
      backgroundTasks: [],
      goals: [],
      artifacts: [],
      uploads: [],
    });

    expect(screen.getByTestId("overview-action-review")).toBeTruthy();
    expect(screen.queryByTestId("overview-section-prs")).toBeNull();
    expect(screen.queryByTestId("overview-section-subagents")).toBeNull();
    expect(screen.queryByTestId("overview-section-tasks")).toBeNull();
    expect(screen.queryByTestId("overview-section-goals")).toBeNull();
    expect(screen.queryByTestId("overview-section-artifacts")).toBeNull();
    expect(screen.queryByTestId("overview-section-uploads")).toBeNull();
  });

  it("renders Review diff stats and Modified Files on both local and cloud/remote git sources", async () => {
    const cloudGitSource = {
      key: "machine:m-ubuntu:proj-1",
      cloud: true,
      canWrite: true,
      workingChanges: vi.fn(async () => ({
        head: "abc1234",
        files: [
          { path: "src/components/session/SessionView.tsx", status: "modified" as const, additions: 42, deletions: 4 },
          { path: "src/lib/gitSource.ts", status: "modified" as const, additions: 232, deletions: 5 },
          { path: "README.md", status: "modified" as const, additions: 0, deletions: 0 },
        ],
      })),
    } as unknown as import("@/lib/gitSource").GitSource;
    const onSelectModifiedFile = vi.fn();

    renderMenu({
      defaultOpen: true,
      local: false,
      cloud: true,
      gitSource: cloudGitSource,
      pullRequests: [],
      subagents: [],
      backgroundTasks: [],
      goals: [],
      artifacts: [],
      uploads: [],
      onSelectModifiedFile,
    });

    const stat = await screen.findByTestId("overview-review-diff-stat");
    expect(stat.textContent).toContain("+274");
    expect(stat.textContent).toContain("-9");

    const section = screen.getByTestId("overview-section-modifiedFiles");
    expect(within(section).getByTestId("overview-section-count-modifiedFiles").textContent).toBe("3");
    const row = within(section).getByTestId("overview-modified-file-src/components/session/SessionView.tsx");
    expect(row.textContent).toContain("SessionView.tsx");
    expect(row.textContent).toContain("src/components/session");

    fireEvent.click(row);
    expect(onSelectModifiedFile).toHaveBeenCalledWith(
      expect.objectContaining({ path: "src/components/session/SessionView.tsx", additions: 42, deletions: 4 }),
    );
  });

  it("closes on Escape key and on outside pointer interaction", async () => {
    renderMenu();
    const trigger = screen.getByTestId("session-overview-menu-button");

    // Open then press Escape
    fireEvent.click(trigger);
    expect(await screen.findByTestId("session-overview-menu")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());

    // Open then click outside
    fireEvent.click(trigger);
    expect(await screen.findByTestId("session-overview-menu")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("outside-area"), { pointerType: "mouse", button: 0 });
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());
  });

  it("auto-opens in the clicked state for a newly started session, keeps right panel closed, notifies onOpenChange, and tolerates composer autofocus", async () => {
    setPrefs({ panelOpen: true });
    prepareNewSessionOverview("optimistic:new-1");
    expect(getPrefs().panelOpen).toBe(false);

    const onOpenChange = vi.fn();
    const renderFor = (id: string) => (
      <TooltipProvider>
        <input data-testid="composer-input" />
        <SessionOverviewMenu
          session={makeSession({ id })}
          isGit
          local
          onOpenChange={onOpenChange}
          pullRequests={[]}
          subagents={[]}
          backgroundTasks={[]}
          goals={[]}
          artifacts={[]}
          uploads={[]}
        />
      </TooltipProvider>
    );

    const { rerender } = render(renderFor("optimistic:new-1"));

    const trigger = screen.getByTestId("session-overview-menu-button");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.className).toContain("bg-veil-strong");
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(await screen.findByTestId("session-overview-menu")).toBeTruthy();

    // Composer autofocusing outside the popover must not dismiss the auto-opened overview.
    const composer = screen.getByTestId("composer-input");
    composer.focus();
    fireEvent.focusIn(composer);
    expect(screen.getByTestId("session-overview-menu")).toBeTruthy();

    // Reconciling optimistic -> real session keeps the overview open seamlessly.
    registerReconciledSessionKey("real-new-1", "optimistic:new-1");
    rerender(renderFor("real-new-1"));
    expect(screen.getByTestId("session-overview-menu")).toBeTruthy();

    // Switching to an unrelated existing session closes it and notifies onOpenChange.
    rerender(renderFor("existing-session"));
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());
    expect(screen.getByTestId("session-overview-menu-button").getAttribute("aria-expanded")).toBe("false");
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("closes the auto-opened menu when the right panel opens, without closing manually opened menus", async () => {
    prepareNewSessionOverview("sess-panel-open");
    renderMenu({ session: makeSession({ id: "sess-panel-open" }) });

    expect(await screen.findByTestId("session-overview-menu")).toBeTruthy();
    setPrefs({ panelOpen: true });
    await waitFor(() => expect(screen.queryByTestId("session-overview-menu")).toBeNull());

    // Manually opening Session Overview while panel is closed is not dismissed by panelOpen changes.
    setPrefs({ panelOpen: false });
    fireEvent.click(screen.getByTestId("session-overview-menu-button"));
    expect(await screen.findByTestId("session-overview-menu")).toBeTruthy();
    setPrefs({ panelOpen: true });
    expect(screen.getByTestId("session-overview-menu")).toBeTruthy();
  });
});

describe("SessionOverviewMenu data extractors", () => {
  it("extracts goals, uploads, subagents, and background tasks from session events and stores", () => {
    const events: AgentEvent[] = [
      {
        id: "e1",
        sessionId: "sess-1",
        tabId: "tab-1",
        harness: "codex",
        seq: 1,
        ts: "2026-12-05T10:00:00Z",
        payload: {
          type: "user_message",
          text: "Review screenshots",
          queued: false,
          images: [{ url: "https://example.com/a.png", name: "Mockup A.png" }],
          files: [
            { path: "/tmp/design.png", name: "design.png" },
            { path: "/tmp/notes.txt", name: "notes.txt" },
          ],
        },
      },
      {
        id: "e2",
        sessionId: "sess-1",
        tabId: "tab-1",
        harness: "codex",
        seq: 2,
        ts: "2026-12-05T10:01:00Z",
        payload: {
          type: "goal_updated",
          goal: { objective: "Polish overview menu", status: "active", tokenBudget: 50000, tokensUsed: 12000 },
        },
      },
      {
        id: "e3",
        sessionId: "sess-1",
        tabId: "tab-1",
        harness: "codex",
        seq: 3,
        ts: "2026-12-05T10:02:00Z",
        payload: {
          type: "subagent_started",
          agentId: "sub-1",
          label: "Audit verifier",
        },
      },
      {
        id: "e4",
        sessionId: "sess-1",
        tabId: "tab-1",
        harness: "codex",
        seq: 4,
        ts: "2026-12-05T10:03:00Z",
        payload: {
          type: "background_tasks_changed",
          tasks: [
            { id: "bg-1", label: "pnpm test:watch" },
            { id: "conv/task-2\\nTask Description: pnpm dev", label: "Background task", kind: "background" },
          ],
        },
      },
    ];

    const workers: SwarmWorker[] = [
      {
        id: "sw-1",
        name: "author-1",
        model: "sonnet",
        state: "working",
        ownedSlice: "SessionOverviewMenu.tsx",
        machineTarget: { kind: "local", hostId: "local" },
      },
    ];

    const panes: TerminalPane[] = [
      {
        id: "pane-shell",
        sessionId: "sess-1",
        title: "vite dev",
        created: "2026-12-05T10:00:00Z",
        exited: false,
        exitCode: null,
      },
    ];

    const goals = extractOverviewGoals(events, null, null);
    expect(goals).toEqual([
      { id: "codex-goal", objective: "Polish overview menu", status: "active", source: "codex" },
    ]);

    const uploads = extractOverviewUploads(events);
    expect(uploads.map((u) => [u.name, u.kind])).toEqual([
      ["Mockup A.png", "image"],
      ["design.png", "image"],
      ["notes.txt", "file"],
    ]);

    const subagents = extractOverviewSubagents(workers, null, events);
    expect(subagents.map((s) => [s.label, s.state])).toEqual([
      ["Team agent (author-1)", "working"],
      ["Audit verifier", "working"],
    ]);

    const tasks = extractOverviewBackgroundTasks(makeSession(), panes, [], events);
    expect(tasks.map((t) => [t.label, t.status])).toEqual([
      ["vite dev", "running"],
      ["pnpm test:watch", "running"],
    ]);
  });

  it("truncates long modified filenames inside the compact 204px popover and keeps focus-visible rings on overflow actions", async () => {
    const longPath = "src/components/deeply/nested/VeryLongModifiedComponentFileNameThatWouldOverflowPopover.tsx";
    renderMenu({
      modifiedFiles: [
        { path: longPath, additions: 4, deletions: 1 },
        { path: "RootOnlyVeryLongFileNameWithoutDirectorySegment.md", additions: 2, deletions: 0 },
      ],
    });

    fireEvent.click(screen.getByTestId("session-overview-menu-button"));
    const menu = await screen.findByTestId("session-overview-menu");
    expect(menu.className).toContain("w-[204px]");
    expect(menu.className).toContain("max-w-[calc(100vw-16px)]");

    // Overflow (⋮) menu buttons include focus-visible rings and single-line truncation.
    fireEvent.click(within(menu).getByTestId("session-overview-more-button"));
    const moreMenu = within(menu).getByTestId("session-overview-more-menu");
    for (const button of within(moreMenu).getAllByRole("button")) {
      expect(button.className).toContain("focus-visible:ring-2");
      expect(button.querySelector("span.truncate")).not.toBeNull();
    }

    // Modified Files section is expanded by default; check filename truncation classes.
    const toggle = within(menu).getByTestId("overview-section-toggle-modifiedFiles");
    if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
    const nestedRow = within(menu).getByTestId(`overview-modified-file-${longPath}`);
    const nestedName = within(nestedRow).getByText("VeryLongModifiedComponentFileNameThatWouldOverflowPopover.tsx");
    expect(nestedName.className).toContain("truncate");
    expect(nestedName.className).toContain("max-w-[65%]");
    expect(nestedRow.getAttribute("title")).toBe(longPath);

    const rootRow = within(menu).getByTestId("overview-modified-file-RootOnlyVeryLongFileNameWithoutDirectorySegment.md");
    const rootName = within(rootRow).getByText("RootOnlyVeryLongFileNameWithoutDirectorySegment.md");
    expect(rootName.className).toContain("truncate");
    expect(rootName.className).toContain("min-w-0");
  });

  it("computes right-edge alignOffset to hug the conversation column without overlapping an open right panel", () => {
    // Panel closed on macOS calm header: trigger sits left of 28px panel toggle + 2px gap + 8px padding.
    expect(computeOverviewAlignOffset(1402, 1440)).toBe(-30);
    // Panel closed on Windows/Linux with window controls to the right.
    expect(computeOverviewAlignOffset(1264, 1440)).toBe(-168);
    // Panel open: panel toggle folded away, trigger already sits 8px from column right edge.
    expect(computeOverviewAlignOffset(1072, 1080)).toBe(0);
    // Trigger already closer than the 8px inset: never shifts left over messages.
    expect(computeOverviewAlignOffset(1076, 1080)).toBe(0);
    // Guard non-finite inputs.
    expect(computeOverviewAlignOffset(Number.NaN, 1440)).toBe(0);
    expect(computeOverviewAlignOffset(1402, Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("re-measures alignment on layout transitions inside the conversation column while ignoring non-layout hover transitions", async () => {
    const view = render(
      <TooltipProvider>
        <div data-conversation-column data-testid="conversation-col">
          <header data-testid="session-header">
            <div data-testid="session-header-actions">
              <SessionOverviewMenu
                session={makeSession()}
                isGit
                local
                pullRequests={SAMPLE_PRS}
                subagents={[]}
                backgroundTasks={SAMPLE_TASKS}
                goals={[]}
                artifacts={[]}
                uploads={[]}
              />
            </div>
          </header>
        </div>
      </TooltipProvider>,
    );

    const col = view.getByTestId("conversation-col");
    const header = view.getByTestId("session-header");
    const trigger = view.getByTestId("session-overview-menu-button");
    const colRectSpy = vi.spyOn(col, "getBoundingClientRect").mockReturnValue(new DOMRect(276, 0, 1156, 900));
    const triggerRectSpy = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(1366, 6, 28, 28));

    fireEvent.click(trigger);
    const menu = await screen.findByTestId("session-overview-menu");
    expect(within(menu).getByTestId("overview-section-toggle-tasks").querySelector("span.truncate")).not.toBeNull();
    expect(within(menu).getByTestId("overview-pr-1757").className).toContain("group-hover/row:pr-8");
    expect(within(menu).getByTestId("overview-pr-1757").className).not.toContain(" pr-8");

    const readsAfterOpen = triggerRectSpy.mock.calls.length;
    expect(readsAfterOpen).toBeGreaterThanOrEqual(1);

    // Non-layout color transition bubbling from a sibling header icon must not trigger layout reads.
    const colorEvent = new Event("transitionend", { bubbles: true }) as TransitionEvent;
    Object.defineProperty(colorEvent, "propertyName", { value: "background-color" });
    header.dispatchEvent(colorEvent);
    expect(triggerRectSpy.mock.calls.length).toBe(readsAfterOpen);

    // Layout transition (e.g., HeaderPanelToggle folding width) must re-measure alignment.
    const widthEvent = new Event("transitionend", { bubbles: true }) as TransitionEvent;
    Object.defineProperty(widthEvent, "propertyName", { value: "width" });
    header.dispatchEvent(widthEvent);
    expect(triggerRectSpy.mock.calls.length).toBeGreaterThan(readsAfterOpen);

    colRectSpy.mockRestore();
    triggerRectSpy.mockRestore();
  });

  it("never pulls swarms from other sessions in the same repo/project or leaks global activeSwarmId into optimistic/cloud sessions", async () => {
    mocks.listSwarms.mockResolvedValue([
      {
        swarmId: "swarm-other-session",
        title: "Other session swarm",
        goal: "Goal from another session",
        rootDir: "/repo",
        workerCount: 2,
        activeWorkerCount: 1,
        messageCount: 1,
        latestSeq: 1,
        createdAt: "2026-12-05T09:00:00Z",
        updatedAt: "2026-12-05T10:00:00Z",
      },
    ]);
    mocks.getSwarmSnapshot.mockResolvedValue({
      swarmId: "swarm-other-session",
      title: "Other session swarm",
      goal: "Goal from another session",
      rootDir: "/repo",
      workers: [
        {
          id: "m-coord",
          name: "coordinator",
          role: "Coordinator",
          model: "sonnet",
          state: "working",
          ownedSlice: "Coordinate",
          workspaceMode: "inherit",
          machineTarget: { kind: "local", hostId: "local" },
          sessionId: "sess-other",
          tabId: "tab-other",
          lastPostSeq: 1,
        },
      ],
      threads: [],
      tasks: [],
      messages: [],
      lastReadSeq: 0,
      createdAt: "2026-12-05T09:00:00Z",
      updatedAt: "2026-12-05T10:00:00Z",
    });

    // 1. Fresh local session in the same repo has no swarm of its own: must NEVER fall back to listSwarms by projectPath/cwd.
    const view = render(
      <TooltipProvider>
        <SessionOverviewMenu
          session={makeSession({ id: "sess-fresh", projectPath: "/repo", cwd: "/repo/worktree-fresh" })}
          isGit={false}
          local
          defaultOpen
        />
      </TooltipProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("session-overview-menu")).toBeTruthy());
    expect(mocks.listSwarms).not.toHaveBeenCalled();
    expect(mocks.getSwarmSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByTestId("overview-section-subagents")).toBeNull();
    expect(screen.queryByTestId("overview-section-goals")).toBeNull();

    // 2. Optimistic new session (right after send) must never inherit another session's global activeSwarmId.
    mocks.activeSwarmId = "swarm-other-session";
    view.rerender(
      <TooltipProvider>
        <SessionOverviewMenu
          session={makeSession({ id: "optimistic:new-42", projectPath: "/repo", cwd: "/repo/worktree-new" })}
          isGit={false}
          local
          defaultOpen
        />
      </TooltipProvider>,
    );
    expect(mocks.getSwarmSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByTestId("overview-section-subagents")).toBeNull();

    // 3. Cloud session must never inherit local activeSwarmId.
    view.rerender(
      <TooltipProvider>
        <SessionOverviewMenu
          session={makeSession({ id: "cloud:org:ws:sess-1", projectPath: "/repo", cwd: "/repo" })}
          isGit={false}
          local={false}
          cloud
          defaultOpen
        />
      </TooltipProvider>,
    );
    expect(mocks.getSwarmSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByTestId("overview-section-subagents")).toBeNull();
  });

  it("clears previous session's swarm subagents and goals immediately when switching to another session", async () => {
    mocks.sessionSwarmBySession.set("sess-with-swarm", "swarm-a");
    mocks.getSwarmSnapshot.mockResolvedValue({
      swarmId: "swarm-a",
      title: "Session A Swarm",
      goal: "Session A goal",
      rootDir: "/repo",
      workers: [
        {
          id: "w-a",
          name: "builder-a",
          role: "Builder",
          model: "sonnet",
          state: "working",
          ownedSlice: "A",
          workspaceMode: "inherit",
          machineTarget: { kind: "local", hostId: "local" },
          sessionId: "sess-with-swarm",
          tabId: "tab-a",
          lastPostSeq: 1,
        },
      ],
      threads: [],
      tasks: [],
      messages: [],
      lastReadSeq: 0,
      createdAt: "2026-12-05T09:00:00Z",
      updatedAt: "2026-12-05T10:00:00Z",
    });

    const view = render(
      <TooltipProvider>
        <SessionOverviewMenu
          session={makeSession({ id: "sess-with-swarm" })}
          isGit={false}
          local
          open
        />
      </TooltipProvider>,
    );

    expect(await screen.findByTestId("overview-subagent-builder-a")).toBeTruthy();
    expect(screen.getByTestId("overview-section-goals")).toBeTruthy();

    // Switch in-place to a session without a swarm: previous swarm data clears immediately.
    view.rerender(
      <TooltipProvider>
        <SessionOverviewMenu
          session={makeSession({ id: "sess-without-swarm" })}
          isGit={false}
          local
          open
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("overview-subagent-builder-a")).toBeNull();
      expect(screen.queryByTestId("overview-section-goals")).toBeNull();
    });
  });

  it("B3: reads cloud subagents from the VM via swarm.getSnapshot when open and connected with swarm/1", async () => {
    const listSwarmsMock = vi.fn(async () => [
      { swarmId: "swarm-cloud-1", title: "Cloud Swarm", goal: "Fix VM tests", sessionId: "s-cloud-1" },
    ]);
    const getSwarmSnapshotMock = vi.fn(async () => ({
      swarmId: "swarm-cloud-1",
      title: "Cloud Swarm",
      goal: "Fix VM tests",
      coordinator: { name: "coordinator", state: "working" },
      workers: [
        { id: "w-1", name: "worker-alpha", state: "working", model: "claude", role: "worker" },
        { id: "w-2", name: "worker-beta", state: "waiting", model: "claude", role: "worker" },
      ],
      messages: [],
    }));
    const cloudClient = {
      connection: { state: "connected" },
      hasCapability: (cap: string) => cap === "swarm/1",
      listSwarms: listSwarmsMock,
      getSwarmSnapshot: getSwarmSnapshotMock,
    } as unknown as import("@terminalx/portable/workspace").WorkspaceRpcClient;

    render(
      <TooltipProvider>
        <SessionOverviewMenu
          session={makeSession({ id: "cloud:org-1:ws-1:s-cloud-1" })}
          logSessionId="s-cloud-1"
          isGit={false}
          local={false}
          cloud
          cloudClient={cloudClient}
        />
      </TooltipProvider>,
    );

    fireEvent.click(screen.getByTestId("session-overview-menu-button"));
    await waitFor(() => {
      expect(listSwarmsMock).toHaveBeenCalledWith({ sessionId: "s-cloud-1" });
      expect(getSwarmSnapshotMock).toHaveBeenCalledWith("swarm-cloud-1", { withMessages: false });
    });
    const menu = await screen.findByTestId("session-overview-menu");
    expect(await within(menu).findByText("Team agent (worker-alpha)")).toBeTruthy();
    expect(within(menu).getByText("Team agent (worker-beta)")).toBeTruthy();
  });
});
