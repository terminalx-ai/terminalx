import { describe, expect, it } from "vitest";
import {
  cronForInterval,
  describeCronWeekdays,
  describeSchedule,
  INTERVAL_PRESETS,
  isValidFiveFieldCron,
  isValidOnceDate,
  isValidTimezone,
  parseFiveFieldCron,
  parseIntervalCron,
  supportedTimezones,
  utcIsoForZonedWallTime,
  zonedWallParts,
} from "@/lib/automationSchedule";
import cronCases from "@/lib/fixtures/cronExpressions.json";
import type { AutomationSchedule } from "@/types/automations";

interface CronCase {
  expression: string;
  valid: boolean;
  minutes?: number[];
  weekdays?: number[];
}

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

  it("recognises every-N-hours cron schedules", () => {
    expect(describeSchedule(schedule({ kind: "cron", preset: undefined, cron: "0 */4 * * *" }))).toBe("Every 4 hours");
    expect(describeSchedule(schedule({ kind: "cron", preset: undefined, cron: "15 */2 * * *" }))).toBe("Every 2 hours at :15");
  });

  it("builds and round-trips every-N-minutes and every-N-hours interval presets as valid 5-field cron", () => {
    for (const preset of INTERVAL_PRESETS) {
      const cron = cronForInterval(preset.interval);
      expect(isValidFiveFieldCron(cron)).toBe(true);
      expect(parseIntervalCron(cron)).toEqual(preset.interval);
    }
    expect(cronForInterval({ unit: "minutes", every: 15 })).toBe("*/15 * * * *");
    expect(cronForInterval({ unit: "hours", every: 6 })).toBe("0 */6 * * *");
    expect(cronForInterval({ unit: "hours", every: 1 })).toBe("0 * * * *");
    expect(parseIntervalCron("0 9 * * 1-5")).toBeNull();
  });

  it("validates calendar dates, resolves zoned wall times, and formats one-time schedules", () => {
    expect(isValidOnceDate("2026-12-15")).toBe(true);
    expect(isValidOnceDate("2028-02-29")).toBe(true);
    expect(isValidOnceDate("2026-02-29")).toBe(false);
    expect(isValidOnceDate("2026-02-31")).toBe(false);
    expect(isValidOnceDate("2026-13-01")).toBe(false);
    expect(isValidOnceDate("")).toBe(false);

    expect(utcIsoForZonedWallTime("2026-12-15", "09:30", "UTC")).toBe("2026-12-15T09:30:00.000Z");
    expect(utcIsoForZonedWallTime("2026-12-15", "09:30", "America/New_York")).toBe("2026-12-15T14:30:00.000Z");
    expect(utcIsoForZonedWallTime("2026-07-15", "09:30", "America/New_York")).toBe("2026-07-15T13:30:00.000Z");
    expect(utcIsoForZonedWallTime("2026-02-31", "09:30", "UTC")).toBeNull();

    expect(zonedWallParts("2026-12-15T14:30:00.000Z", "America/New_York")).toEqual({ date: "2026-12-15", time: "09:30" });
    expect(zonedWallParts("2026-12-15T09:30:00.000Z", "UTC")).toEqual({ date: "2026-12-15", time: "09:30" });

    expect(
      describeSchedule(schedule({ kind: "once", preset: undefined, timezone: "UTC", dtstart: "2026-12-15T09:30:00.000Z" })),
    ).toMatch(/^Once · Dec 15, 2026.*09:30/);
    expect(
      describeSchedule(schedule({ kind: "once", preset: undefined, timezone: "UTC", dtstart: "" })),
    ).toBe("One-time schedule");
  });
});

describe("cron and timezone validation", () => {
  // The same table the Rust test `five_field_cron_cases_match_the_editor` runs through the scheduler's parser.
  it.each(cronCases.cases)("reads $expression as the scheduler does", (entry: CronCase) => {
    const parsed = parseFiveFieldCron(entry.expression);
    expect(isValidFiveFieldCron(entry.expression)).toBe(entry.valid);
    expect(parsed !== null).toBe(entry.valid);
    if (entry.minutes) expect(parsed?.[0]).toEqual(entry.minutes);
    if (entry.weekdays) expect(parsed?.[4]).toEqual(entry.weekdays);
  });

  it("accepts a step on any list element, not only the last", () => {
    expect(isValidFiveFieldCron("0-10/2,30 * * * *")).toBe(true);
    expect(isValidFiveFieldCron("*/15,7 9-17/4 * * *")).toBe(true);
  });

  it("rejects weekday 0, which the scheduler does not count as a day", () => {
    expect(isValidFiveFieldCron("0 9 * * 0")).toBe(false);
    expect(isValidFiveFieldCron("0 9 * * 1")).toBe(true);
  });

  it("names the days a weekday field means, counting Sunday as 1", () => {
    expect(describeCronWeekdays("0 9 * * 1-5")).toBe("Sun–Thu");
    expect(describeCronWeekdays("0 9 * * 2-6")).toBe("Mon–Fri");
    expect(describeCronWeekdays("0 9 * * MON-FRI")).toBe("Mon–Fri");
    expect(describeCronWeekdays("0 9 * * 1,7")).toBe("Sun, Sat");
    expect(describeCronWeekdays("0 9 * * 2,3,5-7")).toBe("Mon, Tue, Thu–Sat");
    expect(describeCronWeekdays("0 9 * * *")).toBeNull();
    expect(describeCronWeekdays("0 9 * * ?")).toBeNull();
    expect(describeCronWeekdays("0 9 * * 0")).toBeNull();
  });

  it("validates IANA timezones and exposes supported options", () => {
    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("America/New_York")).toBe(true);
    expect(isValidTimezone("")).toBe(false);
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
    expect(supportedTimezones()).toContain("UTC");
  });
});
