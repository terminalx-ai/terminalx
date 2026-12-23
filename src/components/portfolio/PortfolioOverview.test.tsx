import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PortfolioOverview } from "./PortfolioOverview";
import type { HostFilterOption, QuotaPaceSnapshot, WorkstreamRowViewModel } from "./portfolioData";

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

function makeRow(overrides: Partial<WorkstreamRowViewModel> = {}): WorkstreamRowViewModel {
  const id = overrides.id ?? "ws-1";
  const name = overrides.name ?? "Schema v3";
  return {
    section: { id, name, sessions: [] },
    id,
    name,
    rank: 1,
    previousPriority: 2,
    priorityDelta: "up",
    priorityBasis: "set by owner",
    priorityUpdatedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    quotaShareTarget: 0.3,
    configuredState: "active",
    effectiveState: "running",
    runningCount: 3,
    openCount: 5,
    idleCount: 2,
    archivedCount: 4,
    needsAttentionCount: 1,
    localRunningCount: 2,
    remoteRunningCount: 1,
    hostBreakdown: "2 local · 1 Linux GPU",
    goal: "One v3 schema for results, subgroups, and evals.",
    finishLine: "All slices landed on main.",
    cadenceNote: null,
    milestones: [],
    doneMilestones: 8,
    totalMilestones: 12,
    estHoursLeft: 2,
    unsizedMilestones: 1,
    reportUpdatedAt: new Date().toISOString(),
    reportUpdatedByLabel: "Schema v3 Program Manager",
    managers: [
      {
        sessionId: "mgr-1",
        title: "Schema v3 Program Manager",
        hostLabel: "Local",
        running: true,
        needsAttention: false,
      },
    ],
    shippedByDay: [0, 0, 1, 0, 2, 1, 3],
    shippedThisWeek: 7,
    agentHoursTotal: 17,
    agentHoursToday: 4.5,
    providerMix: [
      { provider: "Claude", model: "Sonnet", label: "Sonnet", color: "#f09c42", pct: 60, weight: 3 },
      { provider: "Codex", model: "Neon", label: "Neon", color: "#4da3ff", pct: 40, weight: 2 },
    ],
    threads: [],
    ...overrides,
  };
}

const HOST_OPTIONS: HostFilterOption[] = [
  { id: "all", label: "All hosts (3)", hostKind: "all", count: 8 },
  { id: "local", label: "Local", hostKind: "local", count: 5 },
  { id: "machine:gpu-1", label: "Linux GPU", hostKind: "machine", count: 2 },
  { id: "cloud:org-1", label: "Acme Cloud", hostKind: "cloud", count: 1 },
];

const OVER_BUDGET_QUOTA: QuotaPaceSnapshot = {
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
};

beforeEach(() => {
  mocks.invoke.mockReset().mockResolvedValue({ revision: 2, sections: [] });
  mocks.selectSession.mockReset();
  mocks.refreshLocalSections.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("PortfolioOverview", () => {
  it("renders ranked workstreams with priority deltas, needsPerson attention badges, progress, sparkline, and provider mix", () => {
    const onSelectWorkstream = vi.fn();
    const onOpenQuotaPace = vi.fn();
    const rows = [
      makeRow({ id: "ws-schema", name: "Schema v3", rank: 1, priorityDelta: "up", needsAttentionCount: 2 }),
      makeRow({
        id: "ws-ingestion",
        name: "Ingestion",
        rank: 2,
        priorityDelta: "down",
        effectiveState: "paused",
        configuredState: "paused",
        runningCount: 0,
        needsAttentionCount: 0,
        totalMilestones: 0,
        doneMilestones: 0,
        cadenceNote: "Held until schema settles",
      }),
    ];

    render(
      <PortfolioOverview
        rows={rows}
        hostOptions={HOST_OPTIONS}
        hostFilter="all"
        onHostFilterChange={vi.fn()}
        quotaSnapshot={OVER_BUDGET_QUOTA}
        updatedAt={new Date().toISOString()}
        onSelectWorkstream={onSelectWorkstream}
        onOpenQuotaPace={onOpenQuotaPace}
        onAskManager={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Promoted in priority")).toBeTruthy();
    expect(screen.getByLabelText("Demoted in priority")).toBeTruthy();
    expect(screen.getByTestId("workstream-attention-ws-schema").textContent).toContain("2 needs you");
    expect(screen.queryByTestId("workstream-attention-ws-ingestion")).toBeNull();
    expect(screen.getByText("8/12 done · ~2 h left")).toBeTruthy();
    expect(screen.getByText("(+1 unsized)")).toBeTruthy();
    expect(screen.getByText("Held until schema settles")).toBeTruthy();
    const schemaRow = screen.getByTestId("workstream-row-ws-schema");
    expect(within(schemaRow).getByText("Sonnet, Neon")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Schema v3" }));
    expect(onSelectWorkstream).toHaveBeenCalledWith("ws-schema");

    fireEvent.click(screen.getByTestId("overview-quota-pill"));
    expect(onOpenQuotaPace).toHaveBeenCalledOnce();

    fireEvent.click(within(schemaRow).getByRole("button", { name: /Schema v3 Program Manager/ }));
    expect(mocks.selectSession).toHaveBeenCalledWith("mgr-1");
  });

  it("supports host filtering and reordering rows via edit_local_section", async () => {
    const onHostFilterChange = vi.fn();
    const onRefresh = vi.fn();
    const rows = [
      makeRow({ id: "ws-1", name: "First", rank: 1 }),
      makeRow({ id: "ws-2", name: "Second", rank: 2 }),
    ];

    render(
      <PortfolioOverview
        rows={rows}
        hostOptions={HOST_OPTIONS}
        hostFilter="all"
        onHostFilterChange={onHostFilterChange}
        quotaSnapshot={null}
        updatedAt={null}
        onSelectWorkstream={vi.fn()}
        onOpenQuotaPace={vi.fn()}
        onAskManager={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    fireEvent.change(screen.getByTestId("portfolio-host-filter"), { target: { value: "machine:gpu-1" } });
    expect(onHostFilterChange).toHaveBeenCalledWith("machine:gpu-1");

    expect((screen.getByRole("button", { name: "Move First up" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Move Second down" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Move Second up" }));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "reorder", id: "ws-2", by: -1 },
      }),
    );
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("renders empty state with create workstream form and Portfolio Manager CTA", async () => {
    const onAskManager = vi.fn();
    const onRefresh = vi.fn();

    render(
      <PortfolioOverview
        rows={[]}
        hostOptions={HOST_OPTIONS}
        hostFilter="all"
        onHostFilterChange={vi.fn()}
        quotaSnapshot={null}
        updatedAt={null}
        onSelectWorkstream={vi.fn()}
        onOpenQuotaPace={vi.fn()}
        onAskManager={onAskManager}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByTestId("portfolio-empty-state")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Ask the Portfolio Manager/ }));
    expect(onAskManager).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Create workstream" }));
    const input = screen.getByLabelText("New workstream name");
    fireEvent.change(input, { target: { value: "Release hardening" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
        edit: { kind: "create", name: "Release hardening", emoji: null },
      }),
    );
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("renders exhausted and over-reserve (xBudget: null) accounts as error pills, never as green on pace", () => {
    render(
      <PortfolioOverview
        rows={[]}
        hostOptions={HOST_OPTIONS}
        hostFilter="all"
        onHostFilterChange={vi.fn()}
        quotaSnapshot={{
          generatedAt: new Date().toISOString(),
          range: "6h",
          reservePct: 5,
          overBudgetCount: 1,
          windows: [
            {
              agent: "claude",
              providerLabel: "Claude Code",
              accountId: "local",
              windowKey: "7d",
              usedPercent: 100,
              leftPct: 0,
              hoursToReset: 24,
              budgetPctPerHr: 0,
              burnPctPerHr: 0,
              xBudget: null,
              emptyBeforeReset: true,
              status: "exhausted",
              sparkline: [],
            },
          ],
          attribution: [],
        }}
        updatedAt={null}
        onSelectWorkstream={vi.fn()}
        onOpenQuotaPace={vi.fn()}
        onAskManager={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    const pill = screen.getByTestId("overview-quota-pill");
    expect(pill.textContent).toContain("exhausted");
    expect(pill.textContent).not.toContain("on pace");
    expect(pill.className).toContain("bg-pill-error-bg");
  });
});
