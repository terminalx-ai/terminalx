import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { SessionEntry } from "@/types/session";
import type { MachineDashboardSession } from "@/lib/machineDashboard";
import type { CloudDashboardSession } from "@/lib/cloudDashboard";
import {
  buildUnifiedPortfolioSessions,
  collectHostFilterOptions,
  PORTFOLIO_MANAGER_STARTER_PROMPT,
  pruneExpiredPortfolioQuotaSnapshot,
  refreshPortfolioQuotaPace,
  refreshPortfolioReports,
  resetPortfolioStoresForTests,
  runPortfolioManagerAction,
  selectWorkstreamRows,
  sendPromptToPortfolioManager,
  usePortfolioQuotaPace,
  type ChangelogEntry,
  type QuotaPaceSnapshot,
  type WorkstreamReportsState,
  type WorkstreamSection,
} from "./portfolioData";
import { PortfolioView } from "./PortfolioView";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  selectSession: vi.fn(),
  upsertSession: vi.fn(),
  openMachineSession: vi.fn(),
  openCloudSession: vi.fn(),
  archiveSessions: vi.fn(async (_ids: string[], _archived: boolean) => undefined),
  createQuickChat: vi.fn(),
  listHarnesses: vi.fn(async () => [{ id: "claude", available: true }]),
  agentEnsureStarted: vi.fn(async (..._args: unknown[]) => undefined),
  agentSend: vi.fn(async (..._args: unknown[]) => undefined),
  agentSendToPortfolioManager: vi.fn(async (..._args: unknown[]) => undefined),
  setSelectedPortfolioWorkstreamId: vi.fn(),
  refreshLocalSections: vi.fn(async () => undefined),
}));

let mockSections: WorkstreamSection[] = [];
let mockLocalSessions: SessionEntry[] = [];
let mockMachineSessions: MachineDashboardSession[] = [];
let mockCloudSessions: CloudDashboardSession[] = [];
let mockPipelines: IssuePipeline[] = [];
let mockSelectedPortfolioWorkstreamId: string | null = null;

vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/api", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
  api: {
    listHarnesses: () => mocks.listHarnesses(),
    createQuickChat: (req: unknown) => mocks.createQuickChat(req),
  },
  agent: {
    ensureStarted: (...args: unknown[]) => mocks.agentEnsureStarted(...args),
    send: (...args: unknown[]) => mocks.agentSend(...args),
    sendToPortfolioManager: (...args: unknown[]) => mocks.agentSendToPortfolioManager(...args),
  },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, cb: (event: { payload: unknown }) => void) => {
    let set = eventListeners.get(eventName);
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(cb);
    return () => {
      eventListeners.get(eventName)?.delete(cb);
    };
  }),
}));

vi.mock("@/lib/localSections", () => ({
  useLocalSections: () => ({ revision: 1, sections: mockSections, error: null, dialog: null }),
  refreshLocalSections: () => mocks.refreshLocalSections(),
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({
    sessions: mockLocalSessions,
    selectedPortfolioWorkstreamId: mockSelectedPortfolioWorkstreamId,
    navigationVersion: 1,
  }),
  getSessionStore: () => ({
    sessions: mockLocalSessions,
    selectedPortfolioWorkstreamId: mockSelectedPortfolioWorkstreamId,
    navigationVersion: 1,
  }),
  conversationTitle: (s: SessionEntry) => s.title,
  selectSession: (id: string) => mocks.selectSession(id),
  upsertSession: (s: SessionEntry) => {
    mocks.upsertSession(s);
    if (!mockLocalSessions.some((x) => x.id === s.id)) {
      mockLocalSessions = [...mockLocalSessions, s];
    }
  },
  archiveSessions: (ids: string[], archived: boolean) => mocks.archiveSessions(ids, archived),
  setSelectedPortfolioWorkstreamId: (id: string | null) => mocks.setSelectedPortfolioWorkstreamId(id),
}));

vi.mock("@/lib/sessionRowStatus", () => ({
  useSessionRowFacts: () => ({}),
}));

vi.mock("@/lib/machineDashboard", () => ({
  useMachineDashboard: () => mockMachineSessions,
  openMachineSession: (key: string) => mocks.openMachineSession(key),
}));

vi.mock("@/lib/cloudDashboard", () => ({
  useCloudDashboard: () => mockCloudSessions,
  openCloudSession: (key: string) => mocks.openCloudSession(key),
}));

vi.mock("@/lib/issuePipeline", () => ({
  useIssuePipelines: () => mockPipelines,
}));

function makeLocalSession(id: string, title: string, status: "idle" | "in_progress" | "completed" | "waiting", extra: Partial<SessionEntry> = {}): SessionEntry {
  const now = new Date().toISOString();
  return {
    id,
    projectPath: "/repos/terminalx-app",
    cwd: "/repos/terminalx-app",
    title,
    created: now,
    modified: now,
    lastMessageAt: now,
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    activeTab: `${id}-t1`,
    tabs: [
      {
        id: `${id}-t1`,
        harness: "claude",
        model: "claude-sonnet-4",
        permissionMode: "auto",
        status,
        created: now,
        modified: now,
      },
    ],
    ...extra,
  };
}

function makeMachineSession(id: string, title: string, status: "idle" | "in_progress" | "completed" | "waiting"): MachineDashboardSession {
  const now = new Date().toISOString();
  return {
    kind: "machine",
    id: id as MachineDashboardSession["id"],
    key: id as MachineDashboardSession["key"],
    machineId: "gpu-1",
    machineName: "Linux GPU",
    projectId: "proj-1",
    projectKey: "machine:gpu-1:proj-1" as MachineDashboardSession["projectKey"],
    projectPath: "machine:gpu-1:proj-1",
    projectName: "terminalx-app",
    sessionId: "remote-1",
    cwd: "terminalx-app",
    title,
    modified: now,
    created: now,
    lastMessageAt: now,
    hasMessages: true,
    pinned: false,
    archived: false,
    ownerId: null,
    connected: true,
    tabs: [
      {
        tabId: "rt-1",
        harness: "codex",
        title,
        status,
        lastMessageAt: now,
        pendingApprovals: status === "waiting" ? 1 : 0,
        live: true,
      },
    ],
  };
}

function makeCloudSession(id: string, title: string, status: "idle" | "in_progress" | "completed" | "waiting"): CloudDashboardSession {
  const now = new Date().toISOString();
  return {
    kind: "cloud",
    id,
    key: id,
    orgId: "org-1",
    orgName: "Acme Cloud",
    workspaceId: "ws-1",
    workspaceName: "evals-box",
    sessionId: "cs-1",
    projectPath: "cloud:org-1:acme/repo",
    projectKey: "cloud:org-1:acme/repo",
    projectName: "acme/repo",
    repository: "github.com/acme/repo",
    cwd: "evals-box",
    title,
    modified: now,
    created: now,
    lastMessageAt: now,
    pinned: false,
    hasMessages: true,
    archived: false,
    ownerId: null,
    connected: true,
    stopped: false,
    fresh: true,
    reportedAt: Date.now(),
    tabs: [
      {
        tabId: "ct-1",
        harness: "gemini",
        title,
        status,
        requestIds: [],
        waitingOn: null,
        from: "live",
      },
    ],
  };
}

const SAMPLE_REPORTS: WorkstreamReportsState = {
  portfolioManagerSessionId: "pm-1",
  reports: {
    "ws-schema": {
      sectionId: "ws-schema",
      goal: "One v3 schema for results, subgroups, and evals.",
      finishLine: "Schema v3 landed on main with zero regression.",
      milestones: [
        {
          id: "m-1",
          title: "Wave 3: content-ID keys",
          status: "in_progress",
          estHoursLeft: 0.75,
          basis: "PR #846 draft",
          updatedAt: new Date().toISOString(),
        },
        {
          id: "m-2",
          title: "Wave 1 foundations",
          status: "done",
          estHoursLeft: null,
          basis: "Landed on main",
          updatedAt: new Date().toISOString(),
        },
        {
          id: "m-3",
          title: "Cross-region backfill",
          status: "blocked",
          estHoursLeft: 2,
          basis: "Waiting on schema approval",
          updatedAt: new Date().toISOString(),
        },
      ],
      updatedAt: new Date().toISOString(),
      updatedByLabel: "Schema v3 Program Manager",
    },
    "ws-evals": {
      sectionId: "ws-evals",
      goal: "Continuous quality regression loop.",
      finishLine: "Keep floors green across all suites.",
      cadenceNote: "Loop every 3 h · no estimate",
      milestones: [],
      updatedAt: new Date().toISOString(),
    },
  },
};

const SAMPLE_QUOTA: QuotaPaceSnapshot = {
  generatedAt: new Date().toISOString(),
  range: "6h",
  reservePct: 5,
  overBudgetCount: 1,
  windows: [
    {
      agent: "claude",
      providerLabel: "Claude Code",
      accountId: "personal",
      accountLabel: "Personal",
      windowKey: "7d",
      windowLabel: "7d",
      usedPercent: 11,
      leftPct: 89,
      hoursToReset: 156,
      budgetPctPerHr: 0.56,
      burnPctPerHr: 2.27,
      xBudget: 4.1,
      emptyInHours: 39,
      emptyBeforeReset: true,
      status: "over",
      sparkline: [
        { ts: "2026-12-22T12:00:00Z", xBudget: 0.9, burnPctPerHr: 0.5 },
        { ts: "2026-12-22T18:00:00Z", xBudget: 4.1, burnPctPerHr: 2.27 },
      ],
    },
    {
      agent: "agy-claude",
      providerLabel: "Claude / GPT (agy)",
      accountId: "pool",
      accountLabel: "Antigravity pool",
      windowKey: "7d",
      usedPercent: 45,
      leftPct: 55,
      hoursToReset: 157,
      budgetPctPerHr: 0.34,
      burnPctPerHr: 0.27,
      xBudget: 0.8,
      emptyInHours: 204,
      emptyBeforeReset: false,
      status: "headroom",
      sparkline: [
        { ts: "2026-12-22T12:00:00Z", xBudget: 0.5, burnPctPerHr: 0.17 },
        { ts: "2026-12-22T18:00:00Z", xBudget: 0.8, burnPctPerHr: 0.27 },
      ],
    },
  ],
  attribution: [
    {
      id: "attr-schema",
      sectionId: "ws-schema",
      label: "Schema v3",
      priority: 1,
      agent: "claude",
      providerLabel: "Claude Code",
      modelEffort: "Sonnet · H",
      lastHourPctPerHr: 1.4,
      avgPctPerHr: 0.8,
      xProviderBudget: 2.5,
      pctOfBurn: 62,
      costUsdEstimate: 14.5,
      hourlyBars: [0, 0, 0.2, 0.4, 0.8, 1.4],
    },
    {
      id: "attr-other",
      sectionId: null,
      label: "Other threads in terminalx-app",
      priority: null,
      agent: "claude",
      providerLabel: "Claude Code",
      modelEffort: "—",
      lastHourPctPerHr: 0.87,
      avgPctPerHr: 0.2,
      xProviderBudget: 1.55,
      pctOfBurn: 38,
      costUsdEstimate: 6.2,
      hourlyBars: [0, 0, 0, 0.1, 0.3, 0.87],
    },
  ],
};

const SAMPLE_CHANGELOG: ChangelogEntry[] = [
  {
    id: "cl-1",
    ts: new Date().toISOString(),
    sectionId: "ws-schema",
    kind: "quota_rebalance",
    summary: "Rebalanced weekly quota across Schema v3 & Evals",
    detail: "Shifted 2 workers onto Antigravity pool headroom.",
    actorSessionId: "pm-1",
    actorLabel: "Portfolio Manager",
  },
  {
    id: "cl-2",
    ts: new Date().toISOString(),
    sectionId: "ws-schema",
    kind: "sidebar_edit",
    summary: "Tidied sidebar section Schema v3: archived 4 finished workers",
    detail: "Restorable anytime.",
    actorSessionId: "mgr-1",
    actorLabel: "Schema v3 Program Manager",
    revertEditId: "edit-42",
  },
];

beforeEach(() => {
  resetPortfolioStoresForTests();
  mocks.invoke.mockReset();
  mocks.selectSession.mockReset();
  mocks.upsertSession.mockReset();
  mocks.openMachineSession.mockReset();
  mocks.openCloudSession.mockReset();
  mocks.archiveSessions.mockReset();
  mocks.listHarnesses.mockReset().mockResolvedValue([{ id: "claude", available: true }]);
  mocks.createQuickChat.mockReset().mockImplementation(async () =>
    makeLocalSession("new-pm-session", "Portfolio Manager", "idle"),
  );
  mocks.agentEnsureStarted.mockReset().mockResolvedValue(undefined);
  mocks.agentSend.mockReset().mockResolvedValue(undefined);
  mocks.agentSendToPortfolioManager.mockReset().mockResolvedValue(undefined);
  mocks.setSelectedPortfolioWorkstreamId.mockReset();
  mocks.refreshLocalSections.mockReset().mockResolvedValue(undefined);
  mockSelectedPortfolioWorkstreamId = null;

  mockSections = [
    {
      id: "ws-schema",
      name: "Schema v3",
      sessions: ["mgr-1", "w-local-1", "w-local-done", "machine:gpu-1:proj-1:remote-1"],
      workstream: {
        priority: 1,
        previousPriority: 2,
        priorityBasis: "set by owner",
        priorityUpdatedAt: new Date().toISOString(),
        managerSessionIds: ["mgr-1"],
        state: "active",
        compactSidebar: true,
        quotaShareTarget: 0.3,
      },
    },
    {
      id: "ws-evals",
      name: "Evals & quality loop",
      sessions: ["cloud:org-1:ws-1:cs-1"],
      workstream: {
        priority: 2,
        previousPriority: 2,
        managerSessionIds: [],
        state: "paused",
        compactSidebar: false,
      },
    },
  ];

  mockLocalSessions = [
    makeLocalSession("pm-1", "Portfolio Manager", "in_progress"),
    makeLocalSession("mgr-1", "Schema v3 Program Manager", "in_progress"),
    makeLocalSession("w-local-1", "ProtocolSpec migration", "in_progress"),
    makeLocalSession("w-local-done", "Finished worker", "completed"),
  ];
  mockMachineSessions = [makeMachineSession("machine:gpu-1:proj-1:remote-1", "Convex backfill worker", "in_progress")];
  mockCloudSessions = [makeCloudSession("cloud:org-1:ws-1:cs-1", "Nightly eval suite", "idle")];
  mockPipelines = [
    {
      id: "pipe-1",
      projectPath: "/repos/terminalx-app",
      author: { sessionId: "w-local-1", tabId: "w-local-1-t1" },
      state: "readyToMerge",
      stage: "merge",
      round: 1,
      maxRounds: 3,
      created: new Date().toISOString(),
      updated: new Date().toISOString(),
    } as unknown as IssuePipeline,
  ];

  mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
    if (command === "workstreams_reports_get") return SAMPLE_REPORTS;
    if (command === "quota_pace_get") return { ...SAMPLE_QUOTA, range: (args?.range as string) ?? "6h" };
    if (command === "workstreams_changelog_list") {
      const query = (args?.query as Record<string, unknown> | undefined) ?? args;
      const entries = SAMPLE_CHANGELOG.filter((e) => {
        if (query?.kind && e.kind !== query.kind) return false;
        if (query?.sectionId && e.sectionId !== query.sectionId) return false;
        return true;
      });
      return { entries, hasMore: false, nextBefore: null };
    }
    if (command === "edit_local_section") return { revision: 2, sections: mockSections };
    if (command === "workstreams_portfolio_manager_set") return null;
    return null;
  });
});

afterEach(() => {
  cleanup();
});

describe("portfolioData pure selectors", () => {
  it("aggregates local, paired machine, and cloud sessions with needsPerson attention badges", () => {
    const unified = buildUnifiedPortfolioSessions({
      localSessions: mockLocalSessions,
      machineSessions: mockMachineSessions,
      cloudSessions: mockCloudSessions,
      pipelines: mockPipelines,
    });
    const hostOptions = collectHostFilterOptions(unified);
    expect(hostOptions.map((h) => h.id)).toEqual(["all", "local", "machine:gpu-1", "cloud:org-1"]);

    const rows = selectWorkstreamRows({
      sections: mockSections,
      reportsState: SAMPLE_REPORTS,
      sessions: unified,
      hostFilter: "all",
    });

    expect(rows).toHaveLength(2);
    expect(rows[0].name).toBe("Schema v3");
    expect(rows[0].rank).toBe(1);
    expect(rows[0].priorityDelta).toBe("up");
    // w-local-1 has a readyToMerge pipeline -> needsPerson === true
    expect(rows[0].needsAttentionCount).toBe(1);
    // mgr-1 (local) + remote-1 (machine) are running; w-local-1 is needs_attention
    expect(rows[0].runningCount).toBe(2);
    expect(rows[0].doneMilestones).toBe(1);
    expect(rows[0].totalMilestones).toBe(3);
    expect(rows[0].shippedThisWeek).toBeGreaterThanOrEqual(2);
    expect(rows[0].providerMix.length).toBeGreaterThan(0);

    // Host filter narrows to only Linux GPU machine
    const gpuOnly = selectWorkstreamRows({
      sections: mockSections,
      reportsState: SAMPLE_REPORTS,
      sessions: unified,
      hostFilter: "machine:gpu-1",
    });
    expect(gpuOnly[0].runningCount).toBe(1);
    expect(gpuOnly[0].openCount).toBe(1);
  });
});

/** Opens a menu by the keyboard, presses one of its choices and waits until it has closed. */
const choose = async (trigger: HTMLElement, option: string) => {
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
};

describe("PortfolioView", () => {
  it("lists the workstreams with what waits, narrows them to one computer, reorders them and opens a manager", async () => {
    render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("workstream-row-ws-schema")).toBeTruthy());

    expect(screen.getByTestId("workstream-attention-ws-schema").textContent).toBe("1 needs you");
    expect(screen.getByText(/^Claude Code runs out in/)).toBeTruthy();
    expect(screen.getByTestId("overview-quota-pill")).toBeTruthy();

    // Host filter switches cleanly
    await choose(screen.getByTestId("portfolio-host-filter"), "Linux GPU");
    expect(screen.getByTestId("workstream-row-ws-schema").textContent).toContain("1 running");

    // Reorder invokes edit_local_section
    fireEvent.click(screen.getByRole("button", { name: "Move Schema v3 down" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "reorder", id: "ws-schema", by: 1 },
      }),
    );

    // Clicking manager link opens that manager session
    fireEvent.click(screen.getByRole("button", { name: /Schema v3 Program Manager/ }));
    expect(mocks.selectSession).toHaveBeenCalledWith("mgr-1");
  });

  it("switches to the limits, changes the time they are read over, and opens the workstream behind a use", async () => {
    render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("rail-quota-alert-dot")).toBeTruthy());

    fireEvent.click(screen.getByRole("radio", { name: "Limits" }));
    await waitFor(() => expect(screen.getByTestId("portfolio-quota-pace")).toBeTruthy());

    expect(screen.getByTestId("quota-window-claude-7d").textContent).toContain("4.1×");
    expect(screen.getByTestId("quota-window-claude-7d").textContent).toContain("Empty in");
    expect(screen.getByTestId("quota-advisor-callout")).toBeTruthy();

    // Switch range to 24h
    fireEvent.click(screen.getByRole("radio", { name: "24 hours" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("quota_pace_get", { range: "24h" }));

    // Click attributed workstream to jump into detail view
    const attrRow = screen.getByTestId("quota-attr-row-attr-schema");
    fireEvent.click(within(attrRow).getByRole("button", { name: "Schema v3" }));
    await waitFor(() => expect(screen.getByTestId("portfolio-workstream-detail")).toBeTruthy());
  });

  it("opens one workstream with its milestones and sessions, and archives the finished ones", async () => {
    mockSelectedPortfolioWorkstreamId = "ws-schema";
    render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("portfolio-workstream-detail")).toBeTruthy());

    expect(screen.getByTestId("detail-attention-pill").textContent).toBe("1 needs you");
    expect(screen.getByTestId("milestone-row-m-1")).toBeTruthy();
    expect(screen.getByTestId("milestone-row-m-2")).toBeTruthy();
    expect(screen.getByTestId("milestone-row-m-3")).toBeTruthy();

    // Three milestones are read faster than narrowed
    expect(screen.queryByRole("radiogroup", { name: "Filter milestones" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Convex backfill worker" }));
    expect(mocks.openMachineSession).toHaveBeenCalledWith("machine:gpu-1:proj-1:remote-1");

    // 1-click Archive finished archives w-local-done (not managers or running/needs-attention threads)
    fireEvent.click(screen.getByRole("button", { name: "Archive 1 finished" }));
    await waitFor(() => expect(mocks.archiveSessions).toHaveBeenCalledWith(["w-local-done"], true));
  });

  it("shows what changed, narrows it, and takes a change to the sidebar back", async () => {
    render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("portfolio-overview")).toBeTruthy());

    fireEvent.click(screen.getByRole("radio", { name: "History" }));
    await waitFor(() => expect(screen.getByTestId("changelog-entry-cl-2")).toBeTruthy());

    await choose(screen.getByRole("button", { name: "Filter" }), "Sidebar changes");
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("workstreams_changelog_list", {
        query: {
          limit: 100,
          kind: "sidebar_edit",
        },
      }),
    );

    fireEvent.click(screen.getByTestId("revert-sidebar-edit-cl-2"));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "revert", editId: "edit-42" },
      }),
    );
    expect(screen.getByTestId("revert-sidebar-edit-cl-2").textContent).toBe("Undone");
  });

  it("jumps to live Portfolio Manager on Ask the manager, delivers pacing prompts, briefs new managers, and surfaces designation errors", async () => {
    const { unmount } = render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("portfolio-ask-manager")).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByTestId("portfolio-ask-manager"));
    });
    expect(mocks.selectSession).toHaveBeenCalledWith("pm-1");
    expect(mocks.agentSendToPortfolioManager).not.toHaveBeenCalled();
    expect(mocks.agentSend).not.toHaveBeenCalled();

    // Ask manager to pace from the limits delivers the rebalancing prompt via guarded sendToPortfolioManager
    fireEvent.click(screen.getByRole("radio", { name: "Limits" }));
    await waitFor(() => expect(screen.getByTestId("portfolio-quota-pace")).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ask the manager to slow it down" }));
    });
    expect(mocks.agentSendToPortfolioManager).toHaveBeenCalledWith(
      "pm-1",
      "pm-1-t1",
      expect.stringContaining("Rebalance active workstreams"),
    );
    expect(mocks.agentSend).not.toHaveBeenCalled();
    expect(mocks.selectSession).toHaveBeenCalledWith("pm-1");
    unmount();

    // When no portfolio manager is set yet, clicking Ask the manager creates, designates, and briefs one
    resetPortfolioStoresForTests();
    mocks.agentSendToPortfolioManager.mockReset().mockResolvedValue(undefined);
    mocks.agentSend.mockReset().mockResolvedValue(undefined);
    mocks.selectSession.mockReset();
    let currentPm: string | null = null;
    mocks.invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "workstreams_reports_get") return { portfolioManagerSessionId: currentPm, reports: {} };
      if (command === "quota_pace_get") return null;
      if (command === "workstreams_changelog_list") return [];
      if (command === "workstreams_portfolio_manager_set") {
        currentPm = (args?.sessionId as string | null) ?? null;
        return { portfolioManagerSessionId: currentPm, reports: {} };
      }
      return null;
    });
    const created = render(<PortfolioView />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Start a manager" })).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByTestId("portfolio-ask-manager"));
    });
    expect(mocks.createQuickChat).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Portfolio Manager" }),
    );
    expect(mocks.invoke).toHaveBeenCalledWith("workstreams_portfolio_manager_set", {
      sessionId: "new-pm-session",
      onlyIfNoLiveManager: true,
    });
    expect(mocks.agentSendToPortfolioManager).toHaveBeenCalledWith(
      "new-pm-session",
      "new-pm-session-t1",
      PORTFOLIO_MANAGER_STARTER_PROMPT,
    );
    expect(mocks.agentSend).not.toHaveBeenCalled();
    expect(mocks.selectSession).toHaveBeenCalledWith("new-pm-session");
    created.unmount();

    // When designation fails, the error is surfaced instead of silently swallowed
    resetPortfolioStoresForTests();
    mocks.agentSendToPortfolioManager.mockReset();
    mocks.agentSend.mockReset();
    mocks.selectSession.mockReset();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "workstreams_reports_get") return { portfolioManagerSessionId: null, reports: {} };
      if (command === "quota_pace_get") return null;
      if (command === "workstreams_changelog_list") return [];
      if (command === "workstreams_portfolio_manager_set") {
        throw new Error("Portfolio feature is disabled");
      }
      return null;
    });
    render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("portfolio-ask-manager")).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByTestId("portfolio-ask-manager"));
    });
    expect(screen.getByTestId("portfolio-manager-error").textContent).toContain("Portfolio feature is disabled");
    expect(mocks.selectSession).not.toHaveBeenCalled();
  });

  it("prunes expired quota windows and clears stale overBudgetCount", () => {
    const expiredSnapshot: QuotaPaceSnapshot = {
      ...SAMPLE_QUOTA,
      windows: [
        { ...SAMPLE_QUOTA.windows[0], resetsAt: "2026-12-22T00:00:00Z", status: "exhausted" },
        { ...SAMPLE_QUOTA.windows[1], resetsAt: "2026-12-25T00:00:00Z", status: "headroom" },
      ],
      overBudgetCount: 1,
    };
    const pruned = pruneExpiredPortfolioQuotaSnapshot(expiredSnapshot, Date.parse("2026-12-23T00:00:00Z"));
    expect(pruned?.windows).toHaveLength(1);
    expect(pruned?.windows[0].agent).toBe("agy-claude");
    expect(pruned?.overBudgetCount).toBe(0);
  });

  it("ignores stale out-of-order quota responses so a removed exhausted account cannot reappear", async () => {
    let resolveStale!: (val: unknown) => void;
    let resolveFresh!: (val: unknown) => void;
    mocks.invoke.mockReset();
    mocks.invoke
      .mockImplementationOnce(() => new Promise((r) => { resolveStale = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveFresh = r; }));

    const staleReq = refreshPortfolioQuotaPace("6h");
    const freshReq = refreshPortfolioQuotaPace("6h");

    // Newer post-removal empty snapshot arrives first
    resolveFresh({ ...SAMPLE_QUOTA, windows: [], overBudgetCount: 0 });
    const fresh = await freshReq;
    expect(fresh?.windows).toHaveLength(0);
    expect(fresh?.overBudgetCount).toBe(0);

    // Older exhausted snapshot resolves later and must be discarded
    resolveStale({ ...SAMPLE_QUOTA, overBudgetCount: 1 });
    const afterStale = await staleReq;
    expect(afterStale?.windows).toHaveLength(0);
    expect(afterStale?.overBudgetCount).toBe(0);
  });

  it("coalesces a 6-event usage burst into one trailing quota_pace_get while keeping explicit refresh immediate", async () => {
    vi.useFakeTimers();
    try {
      mocks.invoke.mockReset();
      mocks.invoke
        .mockResolvedValueOnce({ ...SAMPLE_QUOTA, overBudgetCount: 1 })
        .mockResolvedValueOnce({ ...SAMPLE_QUOTA, overBudgetCount: 2 })
        .mockResolvedValueOnce({ ...SAMPLE_QUOTA, overBudgetCount: 3 });

      const { result } = renderHook(() => usePortfolioQuotaPace("6h"));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.snapshot?.overBudgetCount).toBe(1);
      expect(mocks.invoke).toHaveBeenCalledTimes(1);

      const emit = (name: string, payload: unknown) => {
        for (const cb of eventListeners.get(name) ?? []) {
          cb({ payload });
        }
      };

      // Simulate one backend refresh_usage burst: 3x (status_usage + quota_pace_updated).
      act(() => {
        emit("status_usage", {});
        emit("quota_pace_updated", { revision: 1 });
        vi.advanceTimersByTime(50);
        emit("status_usage", {});
        emit("quota_pace_updated", { revision: 2 });
        vi.advanceTimersByTime(50);
        emit("status_usage", {});
        emit("quota_pace_updated", { revision: 3 });
      });

      expect(mocks.invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mocks.invoke).toHaveBeenCalledTimes(2);
      expect(result.current.snapshot?.overBudgetCount).toBe(2);

      // Explicit refresh runs immediately even when an event debounce is pending, and cancels the duplicate timer.
      act(() => {
        emit("status_usage", {});
        emit("quota_pace_updated", { revision: 4 });
      });
      expect(mocks.invoke).toHaveBeenCalledTimes(2);

      await act(async () => {
        await result.current.refresh();
      });
      expect(mocks.invoke).toHaveBeenCalledTimes(3);
      expect(result.current.snapshot?.overBudgetCount).toBe(3);

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(mocks.invoke).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("excludes canceled sessions (local, machine, cloud; open or archived) from done status and shipped counts", () => {
    const canceledOpen = makeLocalSession("w-canceled-open", "Canceled open", "completed", {
      manualStatus: "canceled",
    });
    const canceledArchived = makeLocalSession("w-canceled-arch", "Canceled archived", "completed", {
      manualStatus: "canceled",
      archived: true,
    });
    const canceledMachine: MachineDashboardSession = {
      ...makeMachineSession("machine:gpu-1:proj-1:m-cancel", "Canceled machine", "completed"),
      manualStatus: "canceled",
      archived: true,
    };
    const canceledCloud: CloudDashboardSession = {
      ...makeCloudSession("cloud:org-1:ws-1:c-cancel", "Canceled cloud", "completed"),
      manualStatus: "canceled",
      archived: true,
    };
    const unified = buildUnifiedPortfolioSessions({
      localSessions: [canceledOpen, canceledArchived],
      machineSessions: [canceledMachine],
      cloudSessions: [canceledCloud],
      pipelines: [],
    });
    expect(unified.every((s) => s.status === "idle")).toBe(true);
    const rows = selectWorkstreamRows({
      sections: [
        {
          id: "ws-cancel",
          name: "Cancel check",
          sessions: [
            "w-canceled-open",
            "w-canceled-arch",
            "machine:gpu-1:proj-1:m-cancel",
            "cloud:org-1:ws-1:c-cancel",
          ],
          workstream: { priority: 1, managerSessionIds: [], state: "active", compactSidebar: false },
        },
      ],
      reportsState: { portfolioManagerSessionId: null, reports: {} },
      sessions: unified,
    });
    expect(rows[0].shippedThisWeek).toBe(0);
  });

  it("ignores stale out-of-order report refreshes so an older Portfolio Manager cannot overwrite a newer one", async () => {
    let resolveStale!: (val: unknown) => void;
    let resolveFresh!: (val: unknown) => void;
    mocks.invoke.mockReset();
    mocks.invoke
      .mockImplementationOnce(() => new Promise((r) => { resolveStale = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveFresh = r; }));

    const staleReq = refreshPortfolioReports();
    const freshReq = refreshPortfolioReports();

    resolveFresh({ portfolioManagerSessionId: "pm-new", reports: {} });
    const fresh = await freshReq;
    expect(fresh.portfolioManagerSessionId).toBe("pm-new");

    resolveStale({ portfolioManagerSessionId: "pm-old", reports: {} });
    const afterStale = await staleReq;
    expect(afterStale.portfolioManagerSessionId).toBe("pm-new");

    // When an authoritative refresh is superseded while the newer refresh is still in flight,
    // the superseded caller awaits the newer refresh instead of returning stale cached data.
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    mocks.invoke.mockReset();
    mocks.invoke
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const firstReq = refreshPortfolioReports({ throwOnError: true });
    const secondReq = refreshPortfolioReports();

    resolveFirst({ portfolioManagerSessionId: "pm-old", reports: {} });
    resolveSecond({ portfolioManagerSessionId: "pm-latest", reports: {} });

    const [firstResult, secondResult] = await Promise.all([firstReq, secondReq]);
    expect(firstResult.portfolioManagerSessionId).toBe("pm-latest");
    expect(secondResult.portfolioManagerSessionId).toBe("pm-latest");

    // When a superseding background refresh fails (in either completion order),
    // the authoritative throwOnError caller rejects instead of returning stale data.
    for (const rejectSecondFirst of [false, true]) {
      let resAuth!: (val: unknown) => void;
      let rejBg!: (err: unknown) => void;
      mocks.invoke.mockReset();
      mocks.invoke
        .mockImplementationOnce(() => new Promise((r) => { resAuth = r; }))
        .mockImplementationOnce(() => new Promise((_, rej) => { rejBg = rej; }));

      const authReq = refreshPortfolioReports({ throwOnError: true });
      const bgReq = refreshPortfolioReports();

      if (rejectSecondFirst) {
        rejBg(new Error("backend down"));
        await bgReq;
        resAuth({ portfolioManagerSessionId: "pm-old", reports: {} });
      } else {
        resAuth({ portfolioManagerSessionId: "pm-old", reports: {} });
        rejBg(new Error("backend down"));
        await bgReq;
      }
      await expect(authReq).rejects.toThrow("backend down");
    }
  });

  it("aborts prompt delivery if the Portfolio Manager changes during tab startup and serializes overlapping manager actions", async () => {
    let activePm = "pm-1";
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "workstreams_reports_get") {
        return { portfolioManagerSessionId: activePm, reports: {} };
      }
      return null;
    });
    mocks.agentEnsureStarted.mockImplementationOnce(async () => {
      // Another actor replaces the Portfolio Manager while pm-1 is starting up
      activePm = "pm-2";
    });
    mocks.agentSendToPortfolioManager.mockReset();
    mocks.agentSend.mockReset();
    await expect(
      sendPromptToPortfolioManager("pm-1", "Rebalance now", mockLocalSessions),
    ).rejects.toThrow("Portfolio Manager changed");
    expect(mocks.agentSendToPortfolioManager).not.toHaveBeenCalled();
    expect(mocks.agentSend).not.toHaveBeenCalled();

    // Archived manager refuses prompt delivery even if archived mid-startup
    activePm = "pm-1";
    mocks.agentEnsureStarted.mockImplementationOnce(async () => {
      mockLocalSessions = mockLocalSessions.map((s) =>
        s.id === "pm-1" ? { ...s, archived: true } : s,
      );
    });
    await expect(
      sendPromptToPortfolioManager("pm-1", "Rebalance now", mockLocalSessions),
    ).rejects.toThrow("archived");
    expect(mocks.agentSendToPortfolioManager).not.toHaveBeenCalled();
    expect(mocks.agentSend).not.toHaveBeenCalled();

    // Serialized queue runs overlapping actions strictly sequentially
    const order: string[] = [];
    const p1 = runPortfolioManagerAction(async () => {
      order.push("start-1");
      await new Promise((r) => setTimeout(r, 10));
      order.push("end-1");
    });
    const p2 = runPortfolioManagerAction(async () => {
      order.push("start-2");
      order.push("end-2");
    });
    await Promise.all([p1, p2]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });

  it("shows a clean empty state when no workstreams exist yet", async () => {
    mockSections = [];
    render(<PortfolioView />);
    await waitFor(() => expect(screen.getByTestId("portfolio-empty-state")).toBeTruthy());
    expect(screen.getByText("No workstreams yet")).toBeTruthy();
  });
});
