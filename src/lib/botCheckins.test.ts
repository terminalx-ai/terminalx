import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoked = vi.hoisted(() => ({ calls: [] as { cmd: string; args: Record<string, unknown> }[], checkins: [] as unknown[] }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
    invoked.calls.push({ cmd, args });
    if (cmd === "bot_checkins_list") return { checkins: invoked.checkins };
    if (cmd === "bot_checkin_run_now") {
      const id = String(args.checkinId);
      const next = (invoked.checkins as { id: string; remaining: number; state: string }[]).map((c) =>
        c.id === id ? { ...c, remaining: Math.max(0, c.remaining - 1), state: c.remaining <= 1 ? "completed" : "pending" } : c,
      );
      invoked.checkins = next;
      return { checkin: next.find((c) => c.id === id) };
    }
    if (cmd === "bot_checkin_cancel") {
      const id = String(args.checkinId);
      const next = (invoked.checkins as { id: string; remaining: number; state: string }[]).map((c) =>
        c.id === id ? { ...c, remaining: 0, state: "cancelled" } : c,
      );
      invoked.checkins = next;
      return { checkin: next.find((c) => c.id === id) };
    }
    return {};
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));

import {
  cancelBotCheckin,
  formatCheckinIn,
  formatCheckinLine,
  formatRemainingCount,
  refreshBotCheckins,
  resetBotCheckinsForTests,
  runCheckinNow,
} from "./botCheckins";

describe("bot check-in formatting and store helpers", () => {
  beforeEach(() => {
    invoked.calls = [];
    invoked.checkins = [];
    resetBotCheckinsForTests();
  });

  afterEach(() => {
    resetBotCheckinsForTests();
  });

  it("formats countdown and quiet check-in footer copy with plain wording", () => {
    const now = Date.parse("2026-12-30T12:00:00Z");
    expect(formatCheckinIn("2026-12-30T12:03:00Z", now)).toBe("in 3 min");
    expect(formatCheckinIn("2026-12-30T12:00:25Z", now)).toBe("in <1 min");
    expect(formatCheckinIn("2026-12-30T11:59:50Z", now)).toBe("soon");
    expect(formatCheckinIn("2026-12-30T14:00:00Z", now)).toBe("in 2 hr");

    expect(formatCheckinLine({ nextAt: "2026-12-30T12:03:00Z", remaining: 2 }, now)).toBe(
      "Checks again in 3 min · up to 2 more times",
    );
    expect(formatCheckinLine({ nextAt: "2026-12-30T12:03:00Z", remaining: 1 }, now)).toBe(
      "Checks again in 3 min · up to 1 more time",
    );
    expect(formatCheckinLine({ nextAt: "2026-12-30T11:59:55Z", remaining: 2 }, now)).toBe(
      "Checks again soon · up to 2 more times",
    );
    expect(formatRemainingCount(2)).toBe("2 left");
    expect(formatRemainingCount(1)).toBe("1 left");
  });

  it("refreshes, runs now, and cancels check-ins via Tauri commands", async () => {
    invoked.checkins = [
      {
        id: "chk_1",
        botId: "b1",
        sessionId: "s1",
        tabId: "t1",
        title: "Check CI on PR #42",
        prompt: "SECRET_INTERNAL_PROMPT",
        everySeconds: 300,
        remaining: 2,
        maxTimes: 3,
        nextAt: "2026-12-30T12:03:00Z",
        silentOnChatApps: true,
        createdAt: "2026-12-30T12:00:00Z",
        state: "pending",
      },
    ];
    await refreshBotCheckins("b1");
    expect(invoked.calls[0]).toEqual({
      cmd: "bot_checkins_list",
      args: { id: "b1", sessionId: null, includeClosed: false },
    });

    const ran = await runCheckinNow("b1", "chk_1");
    expect(ran.remaining).toBe(1);
    expect(invoked.calls.some((c) => c.cmd === "bot_checkin_run_now" && c.args.checkinId === "chk_1")).toBe(true);

    const cancelled = await cancelBotCheckin("b1", "chk_1");
    expect(cancelled.state).toBe("cancelled");
    expect(invoked.calls.some((c) => c.cmd === "bot_checkin_cancel" && c.args.checkinId === "chk_1")).toBe(true);
  });
});
