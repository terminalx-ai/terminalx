import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

import {
  evaluateResidentRotation,
  formatHabitOccurrence,
  formatRotationPercent,
  listResidentPersonas,
  nextHabitOccurrences,
  type ContextRotationDecision,
  type ResidentPersona,
} from "./residentAgents";

beforeEach(() => {
  mockInvoke.mockReset();
});

describe("residentAgents typed IPC wrappers", () => {
  it("invokes list_resident_personas and returns personas", async () => {
    const personas: ResidentPersona[] = [
      {
        id: "repo-steward",
        name: "Repo Steward",
        role: "Maintains branch hygiene",
        model: "claude-sonnet-4-6",
        sessionGeneration: 1,
        habits: [],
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
          allowedRepoPaths: ["src"],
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
    mockInvoke.mockResolvedValueOnce(personas);

    const result = await listResidentPersonas();
    expect(result).toEqual(personas);
    expect(mockInvoke).toHaveBeenCalledWith("list_resident_personas");
  });

  it("invokes evaluate_resident_rotation with camelCase arguments and null defaults", async () => {
    const decision: ContextRotationDecision = {
      shouldRotate: true,
      utilization: 0.85,
      thresholdRatio: 0.8,
      remainingTokens: 30000,
      currentGeneration: 1,
      nextGeneration: 2,
      reason: "context utilization 85.0% reached rotation threshold 80.0%",
    };
    mockInvoke.mockResolvedValueOnce(decision);

    const first = await evaluateResidentRotation({
      usedTokens: 170000,
      maxContextTokens: 200000,
    });
    expect(first).toEqual(decision);
    expect(mockInvoke).toHaveBeenCalledWith("evaluate_resident_rotation", {
      usedTokens: 170000,
      maxContextTokens: 200000,
      sessionGeneration: null,
      thresholdRatio: null,
    });

    mockInvoke.mockResolvedValueOnce(decision);
    await evaluateResidentRotation({
      usedTokens: 170000,
      maxContextTokens: 200000,
      sessionGeneration: 3,
      thresholdRatio: 0.75,
    });
    expect(mockInvoke).toHaveBeenLastCalledWith("evaluate_resident_rotation", {
      usedTokens: 170000,
      maxContextTokens: 200000,
      sessionGeneration: 3,
      thresholdRatio: 0.75,
    });
  });

  it("invokes next_habit_occurrences with defaults and explicit overrides", async () => {
    const timestamps = ["2026-12-08T09:00:00+00:00", "2026-12-09T09:00:00+00:00"];
    mockInvoke.mockResolvedValueOnce(timestamps);

    const first = await nextHabitOccurrences({ cronExpression: "0 9 * * 1-5" });
    expect(first).toEqual(timestamps);
    expect(mockInvoke).toHaveBeenCalledWith("next_habit_occurrences", {
      cronExpression: "0 9 * * 1-5",
      timezone: null,
      afterRfc3339: null,
      count: null,
    });

    mockInvoke.mockResolvedValueOnce(timestamps);
    await nextHabitOccurrences({
      cronExpression: "0 * * * *",
      timezone: "America/New_York",
      afterRfc3339: "2026-12-08T00:00:00Z",
      count: 3,
    });
    expect(mockInvoke).toHaveBeenLastCalledWith("next_habit_occurrences", {
      cronExpression: "0 * * * *",
      timezone: "America/New_York",
      afterRfc3339: "2026-12-08T00:00:00Z",
      count: 3,
    });
  });

  it("propagates IPC errors from next_habit_occurrences", async () => {
    mockInvoke.mockRejectedValueOnce("invalid cron expression 'bad'");
    await expect(nextHabitOccurrences({ cronExpression: "bad" })).rejects.toBe(
      "invalid cron expression 'bad'",
    );
  });
});

describe("residentAgents formatting helpers", () => {
  it("formats rotation percentages with clamping", () => {
    expect(formatRotationPercent(0.8)).toBe("80.0%");
    expect(formatRotationPercent(0.8124)).toBe("81.2%");
    expect(formatRotationPercent(-0.5)).toBe("0.0%");
    expect(formatRotationPercent(1.5)).toBe("100.0%");
    expect(formatRotationPercent(Number.NaN)).toBe("0.0%");
  });

  it("formats RFC3339 timestamps deterministically in UTC and falls back on invalid strings", () => {
    expect(formatHabitOccurrence("2026-12-08T09:05:00Z")).toBe("Tue, Dec 8 · 09:05 UTC");
    expect(formatHabitOccurrence("not-a-timestamp")).toBe("not-a-timestamp");
  });
});
