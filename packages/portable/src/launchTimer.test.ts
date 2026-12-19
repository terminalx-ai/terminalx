import { describe, expect, it } from "vitest";
import { computeStageTimers, formatHms, operationStageStarts, taskPhaseStarts } from "./launchTimer";

describe("formatHms", () => {
  it("formats zero, seconds, minutes, and hours as hh:mm:ss", () => {
    expect(formatHms(0)).toBe("00:00:00");
    expect(formatHms(-5000)).toBe("00:00:00");
    expect(formatHms(5_900)).toBe("00:00:05");
    expect(formatHms(65_000)).toBe("00:01:05");
    expect(formatHms(3_661_000)).toBe("01:01:01");
    expect(formatHms(Number.NaN)).toBe("00:00:00");
  });
});

describe("computeStageTimers", () => {
  it("computes completed stage durations, live active stage duration, and total elapsed time", () => {
    const starts = taskPhaseStarts({
      requestedAt: 1_000,
      bootingAt: 4_000,
      authenticatingAt: 10_000,
      syncingAt: 15_000,
      startingAgentAt: null,
      runningAt: null,
    });

    const result = computeStageTimers({
      stageStarts: starts,
      current: 3,
      status: "running",
      now: 22_000,
    });

    expect(result.stages).toEqual([3_000, 6_000, 5_000, 7_000, null, null]);
    expect(result.totalMs).toBe(21_000);
    expect(formatHms(result.totalMs!)).toBe("00:00:21");
  });

  it("freezes all stage durations and total elapsed time when finished", () => {
    const starts = taskPhaseStarts({
      requestedAt: 1_000,
      bootingAt: 5_000,
      authenticatingAt: 12_000,
      syncingAt: 14_000,
      startingAgentAt: 20_000,
      runningAt: 25_000,
    });

    const result = computeStageTimers({
      stageStarts: starts,
      current: 5,
      status: "finished",
      now: 99_000,
      finishedAt: 25_000,
    });

    expect(result.stages).toEqual([4_000, 7_000, 2_000, 6_000, 5_000, null]);
    expect(result.totalMs).toBe(24_000);
  });

  it("freezes the failed stage and total timer at failedAt", () => {
    const starts = taskPhaseStarts({
      requestedAt: 1_000,
      bootingAt: 6_000,
      failedAt: 16_000,
    });

    const result = computeStageTimers({
      stageStarts: starts,
      current: 1,
      status: "failed",
      now: 50_000,
      finishedAt: 16_000,
    });

    expect(result.stages).toEqual([5_000, 10_000, null, null, null, null]);
    expect(result.totalMs).toBe(15_000);
  });

  it("derives operation-only stage starts from operation events and observed fallbacks", () => {
    const starts = operationStageStarts(
      {
        createdAt: 1_000,
        events: [
          { code: "provider-preflight-started", occurredAt: 2_000 },
          { code: "machine-allocation-started", occurredAt: 5_000 },
          { code: "runtime-installation-started", occurredAt: 15_000 },
        ],
      },
      { 4: 25_000 },
    );

    const result = computeStageTimers({
      stageStarts: starts,
      current: 4,
      status: "running",
      now: 30_000,
    });

    expect(result.stages).toEqual([1_000, 3_000, 10_000, 10_000, 5_000, null]);
    expect(result.totalMs).toBe(29_000);
  });

  it("does not keep ticking a completed stage whose next-stage start is unknown", () => {
    const result = computeStageTimers({
      stageStarts: [1_000, null, null, null, null, null],
      current: 2,
      status: "running",
      now: 25_000,
    });

    expect(result.stages).toEqual([null, null, null, null, null, null]);
    expect(result.totalMs).toBe(24_000);
  });
});
