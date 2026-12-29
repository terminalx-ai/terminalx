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

/** Opens a menu by the keyboard, presses one of its choices and waits until it has closed. */
const choose = async (trigger: HTMLElement, option: string) => {
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: option }));
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
};

describe("PortfolioChangelog", () => {
  it("narrows by what changed and by workstream, and opens the session and the workstream behind a change", async () => {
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

    const filter = screen.getByRole("button", { name: "Filter" });
    await choose(filter, "Limits");
    expect(onKindFilterChange).toHaveBeenCalledWith("quota_rebalance");
    await choose(filter, "Priorities");
    expect(onKindFilterChange).toHaveBeenCalledWith("priority_change");
    await choose(filter, "Milestones");
    expect(onKindFilterChange).toHaveBeenCalledWith("milestone_done");
    await choose(filter, "Sidebar changes");
    expect(onKindFilterChange).toHaveBeenCalledWith("sidebar_edit");

    await choose(filter, "Schema v3");
    expect(onWorkstreamFilterChange).toHaveBeenCalledWith("ws-schema");

    fireEvent.click(screen.getByRole("button", { name: "Open Portfolio Manager that did this" }));
    expect(mocks.selectSession).toHaveBeenCalledWith("pm-1");

    fireEvent.click(screen.getByRole("button", { name: "Completed Wave 2 wiring" }));
    expect(onSelectWorkstream).toHaveBeenCalledWith("ws-schema");
  });

  it("takes a change to the sidebar back where it stands, and offers that for nothing else", async () => {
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

    // Only revertible sidebar_edit entry can be taken back
    expect(screen.queryByTestId("revert-sidebar-edit-e-1")).toBeNull();
    const revertBtn = screen.getByTestId("revert-sidebar-edit-e-2");
    fireEvent.click(revertBtn);

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "revert", editId: "undo-77" },
      }),
    );
    expect(revertBtn.textContent).toBe("Undone");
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
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});
