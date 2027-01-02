import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  timerCard,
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

  it("D5: arms, snoozes, cancels, and fires client-side remote auto-resume timers without switching accounts", async () => {
    vi.useFakeTimers();
    try {
      const mod = await import("./sessionAutoResume");
      mod.resetRemoteSessionAutoResumes();

      const onFire = vi.fn(async () => undefined);
      const now = 1_700_000_000_000;
      vi.setSystemTime(now);

      const armed = mod.armRemoteSessionAutoResume({
        sessionId: "cloud:org:ws:s1",
        tabId: "t1",
        resetsAtMs: now + 60_000,
        onFire,
      });
      expect(armed.status).toBe("armed");
      expect(armed.resumeAtMs).toBe(now + 60_000);
      expect(mod.getRemoteSessionAutoResume("cloud:org:ws:s1", "t1")?.status).toBe("armed");

      // Snooze extends the deadline by 15m and prevents firing at 60s.
      const snoozed = mod.snoozeRemoteSessionAutoResume("cloud:org:ws:s1", "t1", 120_000);
      expect(snoozed?.status).toBe("snoozed");
      expect(snoozed?.snoozeCount).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onFire).not.toHaveBeenCalled();

      // Advancing past snoozed deadline fires AUTO_RESUME_PROMPT once.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire).toHaveBeenCalledWith(mod.AUTO_RESUME_PROMPT);
      expect(mod.getRemoteSessionAutoResume("cloud:org:ws:s1", "t1")?.status).toBe("dispatched");
      expect(mod.getRemoteSessionAutoResume("cloud:org:ws:s1", "t1")?.attemptsUsed).toBe(1);

      // Cancel stops a newly armed timer from firing.
      const onFire2 = vi.fn(async () => undefined);
      mod.armRemoteSessionAutoResume({
        sessionId: "cloud:org:ws:s1",
        tabId: "t2",
        resetsAtMs: Date.now() + 30_000,
        onFire: onFire2,
      });
      const cancelled = mod.cancelRemoteSessionAutoResume("cloud:org:ws:s1", "t2");
      expect(cancelled?.status).toBe("cancelled");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(onFire2).not.toHaveBeenCalled();

      // canFire returning false skips sending when the tab recovered early.
      const onFire3 = vi.fn(async () => undefined);
      mod.armRemoteSessionAutoResume({
        sessionId: "cloud:org:ws:s1",
        tabId: "t3",
        resetsAtMs: Date.now() + 10_000,
        onFire: onFire3,
        canFire: () => false,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(onFire3).not.toHaveBeenCalled();
      expect(mod.getRemoteSessionAutoResume("cloud:org:ws:s1", "t3")?.status).toBe("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("which card shows a timer", () => {
  const cutOff = (cause: "restarted" | "disconnected", over: Partial<AutoResumeEntry> = {}) => sampleEntry({ cutOff: { cause }, ...over });

  it("is one of the two for every timer that stands, in each state the runtime can leave", () => {
    for (const status of ["armed", "snoozed", "dispatching"] as const) {
      expect(timerCard(cutOff("restarted", { status }), null)).toBe("notice");
      expect(timerCard(cutOff("restarted", { status }), "disconnected")).toBe("notice");
      expect(timerCard(cutOff("disconnected", { status }), "disconnected")).toBe("warning");
      expect(timerCard(cutOff("disconnected", { status }), null)).toBe("notice");
      expect(timerCard(sampleEntry({ status }), "usage_limit")).toBe("warning");
    }
  });

  it("is none under a warning the timer does not belong to, and none for a timer a person ended", () => {
    expect(timerCard(null, "disconnected")).toBeNull();
    expect(timerCard(sampleEntry(), null)).toBeNull();
    expect(timerCard(sampleEntry(), "disconnected")).toBeNull();
    for (const cause of ["restarted", "disconnected"] as const) {
      expect(timerCard(cutOff(cause), "usage_limit")).toBeNull();
      expect(timerCard(cutOff(cause), "signed_out")).toBeNull();
      expect(timerCard(cutOff(cause, { status: "cancelled", cancelReason: "user_cancelled" }), null)).toBeNull();
      expect(timerCard(cutOff(cause, { status: "dispatched" }), null)).toBeNull();
    }
  });

  it("is still the restart's notice after a person's no, and never a lost connection's", () => {
    const no = { status: "cancelled", cancelReason: "user_cancelled" } as const;
    expect(timerCard(cutOff("restarted", no), "disconnected")).toBe("notice");
    expect(timerCard(cutOff("disconnected", no), "disconnected")).toBe("warning");
  });
});

describe("a usage limit in a chat on a cloud VM", () => {
  const NOW = 1_700_000_000_000;
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const sent = vi.fn(async (_prompt: string) => undefined);
  let mod: typeof import("./sessionAutoResume");
  let stillLimited = true;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.resetModules();
    mod = await import("./sessionAutoResume");
    sent.mockClear();
    stillLimited = true;
  });
  afterEach(() => {
    mod.resetRemoteSessionAutoResumes();
    vi.useRealTimers();
  });

  const limit = (turn: string, resetsAtMs: number | null, hitAtMs = Date.now()) =>
    mod.followRemoteUsageLimit({ sessionId: "cloud:o:w:s", tabId: "t", turn, hitAtMs, resetsAtMs, onFire: sent, canFire: () => stillLimited });
  const entry = () => mod.getRemoteSessionAutoResume("cloud:o:w:s", "t");

  it("goes on half a minute after the reset, and not after 15 minutes", async () => {
    limit("1", NOW + 5 * HOUR);
    await vi.advanceTimersByTimeAsync(5 * HOUR + 29_000);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent.mock.calls).toEqual([[mod.AUTO_RESUME_PROMPT]]);
  });

  it("says that it goes on by itself under a card that names the reset", () => {
    limit("1", NOW + 5 * HOUR);
    expect(mod.autoResumeText({ entry: entry()! }, NOW, NOW + 5 * HOUR)).toBe("Goes on by itself");
  });

  it("waits for a weekly reset to the end, and a snooze never brings it forward", async () => {
    limit("1", NOW + 4 * 24 * HOUR);
    expect(entry()).toMatchObject({ resumeAtMs: NOW + 4 * 24 * HOUR + 30_000, capped: false });
    mod.snoozeRemoteSessionAutoResume("cloud:o:w:s", "t");
    expect(entry()!.resumeAtMs).toBe(NOW + 4 * 24 * HOUR + 30_000 + 15 * MINUTE);
    await vi.advanceTimersByTimeAsync(4 * 24 * HOUR);
    expect(sent).not.toHaveBeenCalled();
  });

  it("does not go on at once for a reset further off than a timer can count", async () => {
    limit("1", NOW + 40 * 24 * HOUR);
    await vi.advanceTimersByTimeAsync(39 * 24 * HOUR);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25 * HOUR);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1])("sends nothing at once for a reset that is no date: %s", async (reset) => {
    limit("1", reset);
    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends nothing into a chat that has gone on by then", async () => {
    limit("1", NOW + HOUR);
    stillLimited = false;
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(sent).not.toHaveBeenCalled();
  });

  it("sets no timer for a reset that is past, and drops one left from before", async () => {
    limit("1", NOW - MINUTE);
    expect(entry()).toBeNull();
    limit("2", NOW + HOUR);
    vi.setSystemTime(NOW + HOUR + 10_000);
    limit("3", NOW + HOUR);
    expect(mod.isAutoResumePending(entry())).toBe(false);
  });

  it("tries once after 15 minutes when the reset is not known", async () => {
    limit("1", null);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(sent).toHaveBeenCalledTimes(1);
    limit("2", null);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("sets no timer when the reset is not known and the limit is from before the window", () => {
    limit("1", null, NOW - MINUTE);
    expect(entry()).toBeNull();
  });

  it("takes the reset over when it is told after the limit", () => {
    limit("1", null);
    limit("1", NOW + 2 * HOUR);
    expect(entry()).toMatchObject({ status: "armed", resumeAtMs: NOW + 2 * HOUR + 30_000 });
  });

  it("keeps its timer, and the time it was put off to, while the same limit lasts", () => {
    limit("1", NOW + HOUR);
    const { dispatchId } = entry()!;
    mod.snoozeRemoteSessionAutoResume("cloud:o:w:s", "t");
    limit("1", NOW + HOUR);
    expect(entry()).toMatchObject({ dispatchId, status: "snoozed" });
  });

  it("goes on after a second limit too, three times at most, and counts anew after a turn that went well", async () => {
    for (const turn of ["1", "2", "3"]) {
      limit(turn, Date.now() + HOUR);
      await vi.advanceTimersByTimeAsync(HOUR + 30_000);
    }
    expect(sent).toHaveBeenCalledTimes(3);
    limit("4", Date.now() + HOUR);
    expect(entry()).toMatchObject({ status: "exhausted", attemptsUsed: 3 });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(sent).toHaveBeenCalledTimes(3);

    mod.endRemoteSessionAutoResume("cloud:o:w:s", "t");
    limit("6", Date.now() + HOUR);
    expect(entry()).toMatchObject({ status: "armed", attemptsUsed: 0 });
  });

  it("holds \"Not now\" for that limit, also when the person writes and is refused again, and not for the next one", async () => {
    limit("1", NOW + HOUR);
    mod.cancelRemoteSessionAutoResume("cloud:o:w:s", "t");
    limit("1", NOW + HOUR);
    limit("2", NOW + HOUR + 1_000);
    expect(entry()!.status).toBe("cancelled");
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(sent).not.toHaveBeenCalled();
    limit("3", Date.now() + 5 * HOUR);
    expect(entry()!.status).toBe("armed");
  });

  it("looks again half a minute later when the computer slept over the time", async () => {
    limit("1", NOW + HOUR);
    // The timer fires on waking, long after its time, and the connection is not back yet.
    vi.setSystemTime(NOW + 8 * HOUR);
    await vi.advanceTimersByTimeAsync(HOUR + 30_000);
    expect(sent).not.toHaveBeenCalled();
    stillLimited = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends nothing into a tab that was closed", async () => {
    limit("1", NOW + HOUR);
    mod.endRemoteAutoResumesOfTab("t");
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(sent).not.toHaveBeenCalled();
    expect(entry()).toBeNull();
  });
});
