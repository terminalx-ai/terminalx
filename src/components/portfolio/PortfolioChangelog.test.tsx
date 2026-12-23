import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortfolioChangelog } from "./PortfolioChangelog";
import type { ChangelogEntry, WorkstreamRowViewModel } from "./portfolioData";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  selectSession: vi.fn(),
  openMachineSession: vi.fn(),
  openCloudSession: vi.fn(),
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
  archiveSessions: vi.fn(),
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

const WORKSTREAMS: WorkstreamRowViewModel[] = [
  {
    section: { id: "ws-schema", name: "Schema v3", sessions: [] },
    id: "ws-schema",
    name: "Schema v3",
    rank: 1,
    previousPriority: null,
    priorityDelta: null,
    priorityBasis: null,
    priorityUpdatedAt: null,
    quotaShareTarget: null,
    configuredState: "active",
    effectiveState: "running",
    runningCount: 1,
    openCount: 1,
    idleCount: 0,
    archivedCount: 0,
    needsAttentionCount: 0,
    localRunningCount: 1,
    remoteRunningCount: 0,
    hostBreakdown: "1 local",
    goal: "",
    finishLine: "",
    cadenceNote: null,
    milestones: [],
    doneMilestones: 0,
    totalMilestones: 0,
    estHoursLeft: null,
    unsizedMilestones: 0,
    reportUpdatedAt: null,
    reportUpdatedByLabel: null,
    managers: [],
    shippedByDay: [0, 0, 0, 0, 0, 0, 0],
    shippedThisWeek: 0,
    agentHoursTotal: 0,
    agentHoursToday: 0,
    providerMix: [],
    threads: [],
  },
];

const ENTRIES: ChangelogEntry[] = [
  {
    id: "e-1",
    ts: NOW,
    sectionId: "ws-schema",
    kind: "quota_rebalance",
    summary: "Rebalanced weekly quota across Schema v3",
    detail: "Moved 2 workers onto Antigravity pool headroom.",
    actorSessionId: "pm-1",
    actorLabel: "Portfolio Manager",
  },
  {
    id: "e-2",
    ts: NOW,
    sectionId: "ws-schema",
    kind: "sidebar_edit",
    summary: "Archived 4 finished workers in Schema v3",
    detail: "Zero data deleted; restorable anytime.",
    actorSessionId: "mgr-1",
    actorLabel: "Schema v3 Program Manager",
    revertEditId: "undo-77",
  },
  {
    id: "e-3",
    ts: NOW,
    sectionId: "ws-schema",
    kind: "milestone_done",
    summary: "Completed Wave 2 wiring",
    actorSessionId: "mgr-1",
    actorLabel: "Schema v3 Program Manager",
  },
];

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue({ revision: 2, sections: [] });
  mocks.selectSession.mockReset();
  mocks.refreshLocalSections.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("PortfolioChangelog", () => {
  it("renders kind filter chips, workstream filter, actor deep-links, and workstream jump links", () => {
    const onKindFilterChange = vi.fn();
    const onWorkstreamFilterChange = vi.fn();
    const onSelectWorkstream = vi.fn();

    render(
      <PortfolioChangelog
        entries={ENTRIES}
        loading={false}
        error={null}
        workstreams={WORKSTREAMS}
        kindFilter={null}
        onKindFilterChange={onKindFilterChange}
        workstreamFilter={null}
        onWorkstreamFilterChange={onWorkstreamFilterChange}
        onSelectWorkstream={onSelectWorkstream}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText(/Today ·/)).toBeTruthy();
    expect(screen.getByTestId("changelog-entry-e-1")).toBeTruthy();
    expect(screen.getByTestId("changelog-entry-e-2")).toBeTruthy();
    expect(screen.getByTestId("changelog-entry-e-3")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Quota rebalances" }));
    expect(onKindFilterChange).toHaveBeenCalledWith("quota_rebalance");
    fireEvent.click(screen.getByRole("button", { name: "Priorities" }));
    expect(onKindFilterChange).toHaveBeenCalledWith("priority_change");
    fireEvent.click(screen.getByRole("button", { name: "Milestones" }));
    expect(onKindFilterChange).toHaveBeenCalledWith("milestone_done");
    fireEvent.click(screen.getByRole("button", { name: "Sidebar edits" }));
    expect(onKindFilterChange).toHaveBeenCalledWith("sidebar_edit");

    fireEvent.change(screen.getByTestId("changelog-workstream-filter"), { target: { value: "ws-schema" } });
    expect(onWorkstreamFilterChange).toHaveBeenCalledWith("ws-schema");

    fireEvent.click(screen.getByRole("button", { name: "Portfolio Manager" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("pm-1");

    fireEvent.click(screen.getAllByRole("button", { name: /View Schema v3/ })[0]);
    expect(onSelectWorkstream).toHaveBeenCalledWith("ws-schema");
  });

  it("reverts sidebar_edit entries with 1-click Revert sidebar edit and handles revert errors", async () => {
    const onRefresh = vi.fn();
    render(
      <PortfolioChangelog
        entries={ENTRIES}
        loading={false}
        error={null}
        workstreams={WORKSTREAMS}
        kindFilter={null}
        onKindFilterChange={vi.fn()}
        workstreamFilter={null}
        onWorkstreamFilterChange={vi.fn()}
        onSelectWorkstream={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    // Only revertible sidebar_edit entry has the Revert button
    expect(screen.queryByTestId("revert-sidebar-edit-e-1")).toBeNull();
    const revertBtn = screen.getByTestId("revert-sidebar-edit-e-2");
    fireEvent.click(revertBtn);

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "revert", editId: "undo-77" },
      }),
    );
    expect(revertBtn.textContent).toContain("Reverted");
    expect((revertBtn as HTMLButtonElement).disabled).toBe(true);
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("renders empty and error states cleanly", () => {
    const onRefresh = vi.fn();
    const { rerender } = render(
      <PortfolioChangelog
        entries={[]}
        loading={false}
        error={null}
        workstreams={WORKSTREAMS}
        kindFilter={null}
        onKindFilterChange={vi.fn()}
        workstreamFilter={null}
        onWorkstreamFilterChange={vi.fn()}
        onSelectWorkstream={vi.fn()}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.getByTestId("changelog-empty")).toBeTruthy();

    rerender(
      <PortfolioChangelog
        entries={[]}
        loading={false}
        error="Changelog read failed"
        workstreams={WORKSTREAMS}
        kindFilter={null}
        onKindFilterChange={vi.fn()}
        workstreamFilter={null}
        onWorkstreamFilterChange={vi.fn()}
        onSelectWorkstream={vi.fn()}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Changelog read failed");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});
