import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkstreamDetailView } from "./WorkstreamDetailView";
import type { UnifiedPortfolioSession, WorkstreamRowViewModel } from "./portfolioData";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  selectSession: vi.fn(),
  openMachineSession: vi.fn(),
  openCloudSession: vi.fn(),
  archiveSessions: vi.fn(async (_ids: string[], _archived: boolean) => undefined),
  refreshLocalSections: vi.fn(async () => undefined),
}));

vi.mock("@/lib/api", () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

vi.mock("@/lib/localSections", () => ({
  useLocalSections: () => ({ revision: 1, sections: [], error: null, dialog: null }),
  refreshLocalSections: () => mocks.refreshLocalSections(),
}));

vi.mock("@/lib/sessions", () => ({
  selectSession: (id: string) => mocks.selectSession(id),
  archiveSessions: (ids: string[], archived: boolean) => mocks.archiveSessions(ids, archived),
  conversationTitle: (s: { title: string }) => s.title,
  createChat: vi.fn(),
  openNewSessionWithPrompt: vi.fn(),
  useSessionStore: () => ({ sessions: [] }),
}));

vi.mock("@/lib/machineDashboard", () => ({
  useMachineDashboard: () => [],
  openMachineSession: (key: string) => mocks.openMachineSession(key),
}));

vi.mock("@/lib/cloudDashboard", () => ({
  useCloudDashboard: () => [],
  openCloudSession: (key: string) => mocks.openCloudSession(key),
}));

const NOW = new Date().toISOString();

const THREADS: UnifiedPortfolioSession[] = [
  {
    id: "mgr-1",
    title: "Schema v3 Program Manager",
    hostKind: "local",
    hostId: "local",
    hostLabel: "Local",
    projectName: "terminalx-app",
    status: "running",
    needsAttention: false,
    archived: false,
    modified: NOW,
    created: NOW,
    lastMessageAt: NOW,
    estimatedHoursTotal: 6,
    estimatedHoursToday: 2,
    providers: [],
  },
  {
    id: "w-needs",
    title: "ProtocolSpec migration",
    hostKind: "local",
    hostId: "local",
    hostLabel: "Local",
    projectName: "terminalx-app",
    status: "needs_attention",
    needsAttention: true,
    archived: false,
    modified: NOW,
    created: NOW,
    lastMessageAt: NOW,
    estimatedHoursTotal: 4,
    estimatedHoursToday: 2,
    providers: [],
  },
  {
    id: "w-done",
    title: "Wave 2 cleanup worker",
    hostKind: "local",
    hostId: "local",
    hostLabel: "Local",
    projectName: "terminalx-app",
    status: "done",
    needsAttention: false,
    archived: false,
    modified: NOW,
    created: NOW,
    lastMessageAt: NOW,
    estimatedHoursTotal: 2,
    estimatedHoursToday: 1,
    providers: [],
  },
  {
    id: "machine:gpu-1:p1:r1",
    title: "GPU parity worker",
    hostKind: "machine",
    hostId: "machine:gpu-1",
    hostLabel: "Linux GPU",
    projectName: "terminalx-app",
    status: "running",
    needsAttention: false,
    archived: false,
    modified: NOW,
    created: NOW,
    lastMessageAt: NOW,
    estimatedHoursTotal: 3,
    estimatedHoursToday: 1,
    providers: [],
  },
];

const WORKSTREAM: WorkstreamRowViewModel = {
  section: { id: "ws-schema", name: "Schema v3", sessions: THREADS.map((t) => t.id) },
  id: "ws-schema",
  name: "Schema v3 & eval unification",
  rank: 1,
  previousPriority: 1,
  priorityDelta: null,
  priorityBasis: "set by owner",
  priorityUpdatedAt: NOW,
  quotaShareTarget: 0.3,
  configuredState: "active",
  effectiveState: "running",
  runningCount: 2,
  openCount: 4,
  idleCount: 1,
  archivedCount: 8,
  needsAttentionCount: 1,
  localRunningCount: 1,
  remoteRunningCount: 1,
  hostBreakdown: "1 local · 1 Linux GPU",
  goal: "One v3 schema for results, subgroups, and evals.",
  finishLine: "Every slice landed on main with zero regression.",
  cadenceNote: null,
  milestones: [
    { id: "m-1", title: "Wave 3 keys", status: "in_progress", estHoursLeft: 0.75, basis: "PR #846", updatedAt: NOW },
    { id: "m-2", title: "Wave 1 foundations", status: "done", estHoursLeft: null, basis: "Merged", updatedAt: NOW },
    { id: "m-3", title: "Backfill audit", status: "blocked", estHoursLeft: 2, basis: "Needs review", updatedAt: NOW },
    { id: "m-4", title: "Retire v2 tables", status: "not_started", estHoursLeft: 1, basis: "After Wave 3", updatedAt: NOW },
  ],
  doneMilestones: 1,
  totalMilestones: 4,
  estHoursLeft: 3.75,
  unsizedMilestones: 0,
  reportUpdatedAt: NOW,
  reportUpdatedByLabel: "Schema v3 Program Manager",
  managers: [
    { sessionId: "mgr-1", title: "Schema v3 Program Manager", hostLabel: "Local", running: true, needsAttention: false },
  ],
  shippedByDay: [0, 0, 0, 0, 0, 1, 2],
  shippedThisWeek: 3,
  agentHoursTotal: 15,
  agentHoursToday: 6,
  providerMix: [],
  threads: THREADS,
};

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue({ revision: 2, sections: [] });
  mocks.selectSession.mockReset();
  mocks.openMachineSession.mockReset();
  mocks.archiveSessions.mockReset().mockResolvedValue(undefined);
  mocks.refreshLocalSections.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("WorkstreamDetailView", () => {
  it("renders header pills, goal/basis, state switcher, and Jump to manager button", async () => {
    const onBack = vi.fn();
    const onRefresh = vi.fn();
    render(
      <WorkstreamDetailView
        workstream={WORKSTREAM}
        allSessions={THREADS}
        onBack={onBack}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByText("P1")).toBeTruthy();
    expect(screen.getByText("2 running")).toBeTruthy();
    expect(screen.getByTestId("detail-attention-pill").textContent).toContain("1 needs you");
    expect(screen.getByText(/Priority basis: set by owner · quota target 30% of weekly pool/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Jump to manager" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("mgr-1");

    fireEvent.click(screen.getByRole("button", { name: "Back to Workstreams" }));
    expect(onBack).toHaveBeenCalledOnce();

    fireEvent.change(screen.getByLabelText("Workstream state"), { target: { value: "paused" } });
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "set_state", id: "ws-schema", state: "paused" },
      }),
    );
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("assigns and removes manager threads via edit_local_section", async () => {
    const onRefresh = vi.fn();
    render(
      <WorkstreamDetailView
        workstream={WORKSTREAM}
        allSessions={THREADS}
        onBack={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assign" }));
    fireEvent.change(screen.getByLabelText("Choose manager thread"), { target: { value: "w-needs" } });
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "set_managers", id: "ws-schema", managerSessionIds: ["mgr-1", "w-needs"] },
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove Schema v3 Program Manager as manager" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "set_managers", id: "ws-schema", managerSessionIds: [] },
      }),
    );
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("filters milestones across all statuses and expands collapsible threads strip with Archive finished", async () => {
    const onRefresh = vi.fn();
    render(
      <WorkstreamDetailView
        workstream={WORKSTREAM}
        allSessions={THREADS}
        onBack={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByTestId("milestone-row-m-1")).toBeTruthy();
    expect(screen.getByTestId("milestone-row-m-2")).toBeTruthy();
    expect(screen.getByTestId("milestone-row-m-3")).toBeTruthy();
    expect(screen.getByTestId("milestone-row-m-4")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "In progress 1" }));
    expect(screen.getByTestId("milestone-row-m-1")).toBeTruthy();
    expect(screen.queryByTestId("milestone-row-m-2")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Not started 1" }));
    expect(screen.getByTestId("milestone-row-m-4")).toBeTruthy();
    expect(screen.queryByTestId("milestone-row-m-1")).toBeNull();

    // Expand threads strip
    fireEvent.click(screen.getByRole("button", { name: /Inspect threads/ }));
    expect(screen.getByText("Needs you")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "GPU parity worker" }));
    expect(mocks.openMachineSession).toHaveBeenCalledWith("machine:gpu-1:p1:r1");

    // Archive finished only archives local non-manager done/idle threads without needsAttention
    fireEvent.click(screen.getByRole("button", { name: /Archive finished \(1\)/ }));
    await waitFor(() => expect(mocks.archiveSessions).toHaveBeenCalledWith(["w-done"], true));
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});
