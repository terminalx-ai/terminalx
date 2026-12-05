import { describe, expect, it } from "vitest";
import { describeSchedule, isValidFiveFieldCron, isValidTimezone, supportedTimezones } from "@/lib/automationSchedule";
import type { AutomationSchedule } from "@/types/automations";

function schedule(patch: Partial<AutomationSchedule>): AutomationSchedule {
  return {
    kind: "preset",
    preset: "weekdays",
    hour: 9,
    minute: 0,
    weekdays: [],
    timezone: "Asia/Dubai",
    dtstart: "2026-09-02T09:00:00+04:00",
    ...patch,
  };
}

describe("describeSchedule", () => {
  it("writes the weekday preset as a sentence", () => {
    expect(describeSchedule(schedule({}))).toBe("Weekdays at 09:00");
  });

  it("recognises a five-minute cron schedule", () => {
    expect(describeSchedule(schedule({ kind: "cron", preset: undefined, cron: "*/5 * * * *" }))).toBe("Every 5 minutes");
  });
});

describe("cron and timezone validation", () => {
  it("accepts valid five-field cron expressions and rejects malformed ones", () => {
    for (const valid of ["*/5 * * * *", "0 9 * * 1-5", "30 14 1,15 * *", "0 0 * JAN MON", "15 */2 * * 0"]) {
      expect(isValidFiveFieldCron(valid), valid).toBe(true);
    }
    for (const invalid of ["", "* * *", "* * * * * *", "60 9 * * *", "0 24 * * *", "0 9 32 * *", "0 9 * 13 *", "0 9 * * 8", "10-5 * * * *", "bad cron expr here !"]) {
      expect(isValidFiveFieldCron(invalid), invalid).toBe(false);
    }
  });

  it("validates IANA timezones and exposes supported options", () => {
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("America/New_York")).toBe(true);
    expect(isValidTimezone("")).toBe(false);
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
    expect(supportedTimezones()).toContain("UTC");
  });
});
