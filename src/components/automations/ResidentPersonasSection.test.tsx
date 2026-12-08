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

afterEach(cleanup);

describe("ResidentPersonasSection", () => {
  it("renders personas, heartbeat info, /operator scope badges, and next habit occurrences", async () => {
    render(<ResidentPersonasSection />);

    const card = await screen.findByTestId("resident-persona-card");
    expect(within(card).getByText("Repo Steward")).toBeTruthy();
    expect(within(card).getByText("claude-sonnet-4-6")).toBeTruthy();
    expect(within(card).getByTestId("operator-scope-badge-repo-steward").textContent).toBe(
      "/operator scoped",
    );
    expect(within(card).getByText("Destructive blocked")).toBeTruthy();
    expect(within(card).getByText("read_file")).toBeTruthy();
    expect(within(card).getByText("git_status")).toBeTruthy();
    expect(within(card).getByText("Weekday Morning Triage")).toBeTruthy();

    await waitFor(() =>
      expect(mocks.nextHabitOccurrences).toHaveBeenCalledWith({
        cronExpression: "0 9 * * 1-5",
        timezone: "UTC",
        count: 3,
      }),
    );

    const occurrences = within(card).getByTestId("habit-occurrences-daily-triage");
    await waitFor(() => {
      expect(occurrences.textContent).toContain("Tue, Dec 8 · 09:00 UTC");
      expect(occurrences.textContent).toContain("Wed, Dec 9 · 09:00 UTC");
    });
  });

  it("evaluates context-window rotation preview for both stay and rotate outcomes", async () => {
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

    render(<ResidentPersonasSection />);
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

    // Trigger rotation at 85%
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

  it("renders empty state, persona load error, and habit schedule error honestly", async () => {
    mocks.listResidentPersonas.mockResolvedValueOnce([]);
    render(<ResidentPersonasSection />);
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
});
