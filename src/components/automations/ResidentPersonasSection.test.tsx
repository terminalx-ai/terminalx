import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextRotationDecision, ResidentPersona } from "@/lib/residentAgents";

const mocks = vi.hoisted(() => ({
  listResidentPersonas: vi.fn(),
  evaluateResidentRotation: vi.fn(),
  nextHabitOccurrences: vi.fn(),
}));

vi.mock("@/lib/residentAgents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/residentAgents")>()),
  listResidentPersonas: mocks.listResidentPersonas,
  evaluateResidentRotation: mocks.evaluateResidentRotation,
  nextHabitOccurrences: mocks.nextHabitOccurrences,
}));

import { ResidentPersonasSection } from "./ResidentPersonasSection";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { getBotsPage, resetBotsPageForTests } from "@/lib/botsPage";
import { getSessionStore, openAutomations } from "@/lib/sessions";

const PERSONAS: ResidentPersona[] = [
  {
    id: "repo-steward",
    name: "Repo Steward",
    role: "Maintains branch hygiene, triages stale PRs, and flags build regressions",
    model: "claude-sonnet-4-6",
    sessionGeneration: 1,
    habits: [
      {
        id: "daily-triage",
        name: "Weekday Morning Triage",
        cronExpression: "0 9 * * 1-5",
        timezone: "UTC",
        prompt: "Review open diffs and failing checks.",
        enabled: true,
        quietIfNothingToReport: true,
        lastRunAt: null,
      },
    ],
    heartbeat: {
      enabled: true,
      intervalMinutes: 30,
      missedBeatGraceMinutes: 5,
      maxBackoffMinutes: 240,
      quietStreak: 0,
      lastBeatAt: null,
      lastActivityAt: null,
      recentReports: [],
    },
    operatorScope: {
      enabled: true,
      allowedTools: ["read_file", "git_status"],
      allowedRepoPaths: ["src", "docs"],
      denyDestructive: true,
      maxConcurrentSessions: 2,
    },
    rotationPolicy: {
      thresholdRatio: 0.8,
      keepRecentExchanges: 2,
      maxEarlierExchanges: 10,
      maxHandoffChars: 12000,
    },
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listResidentPersonas.mockResolvedValue(PERSONAS);
  mocks.nextHabitOccurrences.mockResolvedValue([
    "2026-12-08T09:00:00Z",
    "2026-12-09T09:00:00Z",
    "2026-12-10T09:00:00Z",
  ]);
});

afterEach(() => {
  cleanup();
  resetExperimentalSettingsForTests();
  resetBotsPageForTests();
});

describe("ResidentPersonasSection", () => {
  it("starts collapsed as a read-only preview and loads templates only when expanded", async () => {
    render(<ResidentPersonasSection />);

    expect(screen.getByTestId("resident-personas-preview-badge").textContent).toBe("Read-only preview");
    expect(mocks.listResidentPersonas).not.toHaveBeenCalled();
    expect(screen.queryByTestId("resident-persona-card")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show resident persona templates" }));

    const card = await screen.findByTestId("resident-persona-card");
    expect(within(card).getByText("Repo Steward")).toBeTruthy();
    expect(within(card).getByText("claude-sonnet-4-6")).toBeTruthy();
    expect(within(card).getByTestId("operator-scope-badge-repo-steward").textContent).toBe(
      "/operator scoped (template)",
    );
    expect(within(card).getByText("Destructive blocked")).toBeTruthy();
    expect(within(card).getByText("read_file")).toBeTruthy();
    expect(within(card).getByText("git_status")).toBeTruthy();
    expect(within(card).getByText("Weekday Morning Triage")).toBeTruthy();
    expect(within(card).getByText("Default on")).toBeTruthy();
    // Never renders misleading green active-agent pills on read-only templates
    expect(card.querySelector(".tx-pill-success")).toBeNull();

    await waitFor(() =>
      expect(mocks.nextHabitOccurrences).toHaveBeenCalledWith({
        cronExpression: "0 9 * * 1-5",
        timezone: "UTC",
        count: 3,
      }),
    );

    const occurrences = within(card).getByTestId("habit-occurrences-daily-triage");
    await waitFor(() => {
      expect(occurrences.textContent).toContain("Simulated next runs (UTC):");
      expect(occurrences.textContent).toContain("Tue, Dec 8 · 09:00 UTC");
      expect(occurrences.textContent).toContain("Wed, Dec 9 · 09:00 UTC");
    });
  });

  it("evaluates rotation preview, rejects trailing-garbage thresholds, and clears stale results on error", async () => {
    const stayDecision: ContextRotationDecision = {
      shouldRotate: false,
      utilization: 0.5,
      thresholdRatio: 0.8,
      remainingTokens: 100000,
      currentGeneration: 1,
      nextGeneration: 1,
      reason: "context utilization 50.0% is below rotation threshold 80.0%",
    };
    const rotateDecision: ContextRotationDecision = {
      shouldRotate: true,
      utilization: 0.85,
      thresholdRatio: 0.8,
      remainingTokens: 30000,
      currentGeneration: 1,
      nextGeneration: 2,
      reason: "context utilization 85.0% reached rotation threshold 80.0%",
    };
    mocks.evaluateResidentRotation
      .mockResolvedValueOnce(stayDecision)
      .mockResolvedValueOnce(rotateDecision);

    render(<ResidentPersonasSection defaultExpanded />);
    await screen.findByTestId("resident-persona-card");

    fireEvent.click(
      screen.getByRole("button", { name: "Preview context rotation for Repo Steward" }),
    );
    const preview = screen.getByTestId("rotation-preview-repo-steward");

    // Stay below threshold
    fireEvent.change(within(preview).getByLabelText("Used tokens for Repo Steward"), {
      target: { value: "100000" },
    });
    fireEvent.click(within(preview).getByRole("button", { name: "Evaluate rotation" }));

    await waitFor(() =>
      expect(mocks.evaluateResidentRotation).toHaveBeenCalledWith({
        usedTokens: 100000,
        maxContextTokens: 200000,
        sessionGeneration: 1,
        thresholdRatio: 0.8,
      }),
    );
    const firstResult = await within(preview).findByTestId("rotation-result-repo-steward");
    expect(firstResult.textContent).toContain("Stay on Gen 1");
    expect(firstResult.textContent).toContain("50.0% used");

    // Malformed threshold ("80abc") is rejected and clears the previous stale decision
    fireEvent.change(within(preview).getByLabelText("Rotation threshold percent for Repo Steward"), {
      target: { value: "80abc" },
    });
    fireEvent.click(within(preview).getByRole("button", { name: "Evaluate rotation" }));
    expect(within(preview).getByRole("alert").textContent).toMatch(/between 5% and 100%/i);
    expect(within(preview).queryByTestId("rotation-result-repo-steward")).toBeNull();

    // Fix threshold and trigger rotation at 85%
    fireEvent.change(within(preview).getByLabelText("Rotation threshold percent for Repo Steward"), {
      target: { value: "80" },
    });
    fireEvent.change(within(preview).getByLabelText("Used tokens for Repo Steward"), {
      target: { value: "170000" },
    });
    fireEvent.click(within(preview).getByRole("button", { name: "Evaluate rotation" }));

    await waitFor(() =>
      expect(within(preview).getByTestId("rotation-result-repo-steward").textContent).toContain(
        "Rotate to Gen 2",
      ),
    );
    expect(within(preview).getByTestId("rotation-result-repo-steward").textContent).toContain(
      "85.0% used",
    );
  });

  it("ignores stale habit-schedule responses from superseded refresh calls", async () => {
    let resolveSlowHabit!: (value: string[]) => void;
    let resolveFastHabit!: (value: string[]) => void;
    mocks.nextHabitOccurrences
      .mockReturnValueOnce(new Promise<string[]>((resolve) => { resolveSlowHabit = resolve; }))
      .mockReturnValueOnce(new Promise<string[]>((resolve) => { resolveFastHabit = resolve; }));

    render(<ResidentPersonasSection defaultExpanded />);
    await screen.findByTestId("resident-persona-card");

    // Trigger a second refresh while the first habit lookup is still pending
    fireEvent.click(screen.getByRole("button", { name: "Refresh resident personas" }));
    await waitFor(() => expect(mocks.nextHabitOccurrences).toHaveBeenCalledTimes(2));

    // Newer call finishes first with Dec 15
    resolveFastHabit(["2026-12-15T09:00:00Z"]);
    const occ = screen.getByTestId("habit-occurrences-daily-triage");
    await waitFor(() => expect(occ.textContent).toContain("Tue, Dec 15 · 09:00 UTC"));

    // Older call resolves later with Dec 1 and must NOT clobber Dec 15
    resolveSlowHabit(["2026-12-01T09:00:00Z"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(occ.textContent).toContain("Tue, Dec 15 · 09:00 UTC");
    expect(occ.textContent).not.toContain("Dec 1 ·");
  });

  it("renders empty state, persona load error, and habit schedule error honestly", async () => {
    mocks.listResidentPersonas.mockResolvedValueOnce([]);
    render(<ResidentPersonasSection defaultExpanded />);
    expect(await screen.findByTestId("resident-personas-empty")).toBeTruthy();

    mocks.listResidentPersonas.mockRejectedValueOnce(new Error("ipc unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Refresh resident personas" }));
    const err = await screen.findByTestId("resident-personas-error");
    expect(err.textContent).toContain("ipc unavailable");

    mocks.listResidentPersonas.mockResolvedValueOnce(PERSONAS);
    mocks.nextHabitOccurrences.mockRejectedValueOnce("invalid cron expression");
    fireEvent.click(screen.getByRole("button", { name: "Refresh resident personas" }));
    const occ = await screen.findByTestId("habit-occurrences-daily-triage");
    await waitFor(() => expect(occ.textContent).toContain("invalid cron expression"));
  });

  it("renders a Bots cross-link only when experimental Bots is enabled and opens Bots team on click", () => {
    const { rerender } = render(<ResidentPersonasSection />);
    expect(screen.queryByTestId("resident-personas-bots-link")).toBeNull();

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
    openAutomations();
    rerender(<ResidentPersonasSection />);

    const banner = screen.getByTestId("resident-personas-bots-link");
    expect(banner.textContent).toMatch(/memory, duties, and Slack\/Telegram live in Bots/i);

    fireEvent.click(within(banner).getByTestId("resident-personas-open-bots"));
    expect(getSessionStore().view).toBe("bots");
    expect(getBotsPage()).toEqual({ page: "team" });
  });
});
