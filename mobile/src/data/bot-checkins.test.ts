import { describe, expect, it } from "vitest";
import {
  formatBotCheckInLine,
  readBotCheckIn,
  selectBotCheckIn,
  type BotCheckIn,
} from "./bot-checkins";

const NOW = Date.parse("2026-12-30T12:00:00Z");

describe("bot check-in parsing and quiet status formatting", () => {
  it("formats the exact desktop check-in status line without using the word wake", () => {
    const threeMinLater = new Date(NOW + 3 * 60_000).toISOString();
    const line = formatBotCheckInLine({ nextAt: threeMinLater, remaining: 2 }, NOW);
    expect(line).toBe("Checks again in 3 min · up to 2 more times");
    expect(line.toLowerCase()).not.toContain("wake");

    const oneMore = formatBotCheckInLine({ nextAt: new Date(NOW + 5 * 60_000).toISOString(), remaining: 1 }, NOW);
    expect(oneMore).toBe("Checks again in 5 min · up to 1 more time");
    expect(oneMore.toLowerCase()).not.toContain("wake");

    // Zero or absent remaining omits the count (per docs/DESIGN.md: never show a count of zero).
    expect(formatBotCheckInLine({ nextAt: threeMinLater, remaining: 0 }, NOW)).toBe("Checks again in 3 min");
    expect(formatBotCheckInLine({ nextAt: threeMinLater }, NOW)).toBe("Checks again in 3 min");

    // Imminent or overdue check-in.
    expect(formatBotCheckInLine({ nextAt: new Date(NOW + 10_000).toISOString(), remaining: 2 }, NOW)).toBe(
      "Checks again soon · up to 2 more times",
    );

    // Hour-scale check-ins.
    expect(formatBotCheckInLine({ nextAt: new Date(NOW + 90 * 60_000).toISOString(), remaining: 2 }, NOW)).toBe(
      "Checks again in 1 hr 30 min · up to 2 more times",
    );
    expect(formatBotCheckInLine({ nextAt: new Date(NOW + 120 * 60_000).toISOString() }, NOW)).toBe(
      "Checks again in 2 hr",
    );
  });

  it("parses camelCase and snake_case check-in payloads and drops cancelled or completed ones", () => {
    expect(
      readBotCheckIn({
        id: "ci-1",
        next_at: "2026-12-30T12:03:00Z",
        remaining_count: 2,
        session_id: "sess-home",
        state: "scheduled",
      }),
    ).toEqual({
      id: "ci-1",
      nextAt: "2026-12-30T12:03:00Z",
      remaining: 2,
      sessionId: "sess-home",
      reason: null,
      state: "scheduled",
    });

    expect(readBotCheckIn({ nextAt: "2026-12-30T12:03:00Z", state: "cancelled" })).toBeNull();
    expect(readBotCheckIn({ nextAt: "2026-12-30T12:03:00Z", state: "completed" })).toBeNull();
    expect(readBotCheckIn({ nextAt: "not-a-date" })).toBeNull();
  });

  it("selects at most one soonest active check-in across bot home sources", () => {
    const later: BotCheckIn = { id: "later", nextAt: "2026-12-30T12:10:00Z", remaining: 1 };
    const sooner: BotCheckIn = { id: "sooner", nextAt: "2026-12-30T12:03:00Z", remaining: 2 };
    const picked = selectBotCheckIn({
      checkIn: later,
      chats: [{ sessionId: "s1", checkIn: sooner }],
      items: [{ checkBack: { at: "2026-12-30T12:20:00Z", onReport: false } }],
    });
    expect(picked?.id).toBe("sooner");
    expect(selectBotCheckIn({})).toBeNull();
  });
});
