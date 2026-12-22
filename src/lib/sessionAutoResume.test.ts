import { afterEach, describe, expect, it, vi } from "vitest";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import {
  AUTO_RESUME_PROMPT,
  DEFAULT_AUTO_RESUME_SNOOZE_MS,
  MAX_AUTO_RESUME_WAIT_MS,
  SESSION_AUTO_RESUME_EVENT,
  armSessionAutoResume,
  cancelSessionAutoResume,
  formatAutoResumeCountdown,
  getSessionAutoResume,
  isAutoResumePending,
  listSessionAutoResumes,
  parseRateLimitResetMs,
  remainingAutoResumeBudget,
  snoozeSessionAutoResume,
  subscribeSessionAutoResume,
  type AutoResumeEntry,
} from "./sessionAutoResume";

afterEach(() => {
  vi.clearAllMocks();
});

const sampleEntry = (overrides: Partial<AutoResumeEntry> = {}): AutoResumeEntry => ({
  sessionId: "s1",
  tabId: "t1",
  dispatchId: "ar-1",
  status: "armed",
  resetsAtMs: 1_800_000_300_000,
  resumeAtMs: 1_800_000_302_000,
  armedAtMs: 1_800_000_000_000,
  updatedAtMs: 1_800_000_000_000,
  window: "five_hour",
  capped: false,
  attemptsUsed: 0,
  maxAttempts: 3,
  snoozeCount: 0,
  isSwarmWorker: false,
  ...overrides,
});

describe("sessionAutoResume helpers and Tauri command bridge", () => {
  it("uses the exact continuation prompt and calculates remaining budget", () => {
    expect(AUTO_RESUME_PROMPT).toBe("Continue where you left off.");
    expect(isAutoResumePending(sampleEntry({ status: "armed" }))).toBe(true);
    expect(isAutoResumePending(sampleEntry({ status: "snoozed" }))).toBe(true);
    expect(isAutoResumePending(sampleEntry({ status: "cancelled" }))).toBe(false);
    expect(remainingAutoResumeBudget(sampleEntry({ attemptsUsed: 2, maxAttempts: 3 }))).toBe(1);
    expect(remainingAutoResumeBudget(sampleEntry({ attemptsUsed: 4, maxAttempts: 3 }))).toBe(0);
  });

  it("formats live countdown strings across seconds, minutes, and hours", () => {
    const now = 1_800_000_000_000;
    expect(formatAutoResumeCountdown(now - 1000, now)).toBe("now");
    expect(formatAutoResumeCountdown(now + 24_000, now)).toBe("24s");
    expect(formatAutoResumeCountdown(now + 5 * 60_000 + 12_000, now)).toBe("5m 12s");
    expect(formatAutoResumeCountdown(now + 2 * 3_600_000 + 15 * 60_000, now)).toMatch(/2h 15m/);
  });

  it("parses structured resetsAt, resetAt, ISO timestamps, and retry-after headers", () => {
    const now = 1_800_000_000_000;
    expect(parseRateLimitResetMs('{"resetsAt": 1791745200}', undefined, now)).toBe(1_791_745_200_000);
    expect(parseRateLimitResetMs('{"resetAt": "2026-12-22T12:00:00Z"}', undefined, now)).toBe(
      Date.parse("2026-12-22T12:00:00Z"),
    );
    expect(parseRateLimitResetMs("Rate limit reached", "retry-after: 90", now)).toBe(now + 90_000);
    expect(parseRateLimitResetMs("Rate limit reached", "retry_after_ms: 45000", now)).toBe(now + 45_000);
    // Clamps retry-after to 24h cap
    expect(parseRateLimitResetMs("Rate limit reached", "retry-after: 999999", now)).toBe(
      now + MAX_AUTO_RESUME_WAIT_MS,
    );
  });

  it("invokes backend arm/cancel/snooze/get/list commands and subscribes to events", async () => {
    const armed = sampleEntry();
    invokeMock.mockResolvedValueOnce(armed);
    const res = await armSessionAutoResume({
      sessionId: "s1",
      tabId: "t1",
      resetsAtMs: armed.resetsAtMs,
      window: "five_hour",
    });
    expect(res).toEqual(armed);
    expect(invokeMock).toHaveBeenCalledWith("session_auto_resume_arm", {
      sessionId: "s1",
      tabId: "t1",
      resetsAtMs: armed.resetsAtMs,
      window: "five_hour",
      isSwarmWorker: false,
      swarmId: null,
      workerName: null,
    });

    invokeMock.mockResolvedValueOnce({ ...armed, status: "snoozed", snoozeCount: 1 });
    await snoozeSessionAutoResume("s1", "t1");
    expect(invokeMock).toHaveBeenCalledWith("session_auto_resume_snooze", {
      sessionId: "s1",
      tabId: "t1",
      snoozeMs: DEFAULT_AUTO_RESUME_SNOOZE_MS,
    });

    invokeMock.mockResolvedValueOnce({ ...armed, status: "cancelled" });
    await cancelSessionAutoResume("s1", "t1");
    expect(invokeMock).toHaveBeenCalledWith("session_auto_resume_cancel", {
      sessionId: "s1",
      tabId: "t1",
      reason: "user_cancelled",
    });

    invokeMock.mockResolvedValueOnce(armed);
    await getSessionAutoResume("s1", "t1");
    expect(invokeMock).toHaveBeenCalledWith("session_auto_resume_get", {
      sessionId: "s1",
      tabId: "t1",
    });

    invokeMock.mockResolvedValueOnce([armed]);
    expect(await listSessionAutoResumes()).toEqual([armed]);
    expect(invokeMock).toHaveBeenCalledWith("session_auto_resume_list");

    const unlisten = vi.fn();
    listenMock.mockImplementationOnce(async (eventName, cb) => {
      expect(eventName).toBe(SESSION_AUTO_RESUME_EVENT);
      cb({ payload: { action: "armed", entry: armed } });
      return unlisten;
    });
    const received = vi.fn();
    const stop = await subscribeSessionAutoResume(received);
    expect(received).toHaveBeenCalledWith({ action: "armed", entry: armed });
    stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });
});
