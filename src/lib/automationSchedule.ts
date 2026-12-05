import type { AutomationSchedule } from "@/types/automations";

function clock(hour = 9, minute = 0): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const DAYS: Record<string, string> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
};

/**
 * The scheduler's cron numbers for the days of the week (`automations::next_run_after`, the `cron` crate): 1 = Sunday
 * … 7 = Saturday; 0 is not a day there. Keyed by the presets' day codes.
 */
export const CRON_WEEKDAYS: Record<string, number> = { SU: 1, MO: 2, TU: 3, WE: 4, TH: 5, FR: 6, SA: 7 };

/** The preset day code of a cron day number, or `null` for one the scheduler does not take. */
export function cronWeekdayCode(number: number): string | null {
  return Object.keys(CRON_WEEKDAYS).find((code) => CRON_WEEKDAYS[code] === number) ?? null;
}

/*
 * The scheduler's cron grammar, as the `cron` crate (0.15, `src-tauri/src/automations.rs` `cron_of`) reads each of the
 * five fields: a comma list of elements, each one of
 *   `*` | `?` (day-of-month and weekday only) | `N` | `N-M` | `NAME` | `NAME-NAME` (month and weekday only),
 *   or a step `BASE/S`, where BASE is `*`, `?`, `N` (meaning N to the field's end), `N-M` or `NAME-NAME` and
 *   S is 1 to the field's maximum.
 * Every number must lie in the field's range and a range must not run backwards. There is no `L`, `W` or `#`, and a
 * lone name takes no step. Weekdays count from Sunday = 1 to Saturday = 7.
 */

interface CronField {
  min: number;
  max: number;
  /** The names the field takes, lower case, as the crate spells them. */
  names?: Record<string, number>;
  /** Whether `?` stands for every value. */
  any?: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const WEEKDAY_NAMES: Record<string, number> = {
  sun: 1, sunday: 1, mon: 2, monday: 2, tue: 3, tues: 3, tuesday: 3, wed: 4, wednesday: 4,
  thu: 5, thurs: 5, thursday: 5, fri: 6, friday: 6, sat: 7, saturday: 7,
};

const CRON_FIELDS: CronField[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31, any: true },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 1, max: 7, names: WEEKDAY_NAMES, any: true },
];

const NUMBER = /^\d+$/;
const NAME = /^[A-Za-z]+$/;

function inRange(field: CronField, value: number): boolean {
  return Number.isInteger(value) && value >= field.min && value <= field.max;
}

function span(start: number, end: number): number[] {
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function named(field: CronField, text: string): number | null {
  if (!field.names || !NAME.test(text)) return null;
  return field.names[text.toLowerCase()] ?? null;
}

/** The values of a range or name range (`N-M`, `NAME-NAME`), or `null` when it is not one or runs out of bounds or backwards. */
function rangeValues(field: CronField, text: string): number[] | null {
  const bounds = text.split("-");
  if (bounds.length !== 2) return null;
  const [low, high] = bounds;
  let start: number | null;
  let end: number | null;
  if (NUMBER.test(low) && NUMBER.test(high)) [start, end] = [Number(low), Number(high)];
  else [start, end] = [named(field, low), named(field, high)];
  if (start === null || end === null || !inRange(field, start) || !inRange(field, end) || start > end) return null;
  return span(start, end);
}

/** The values one list element stands for, or `null` when the scheduler would refuse it. */
function elementValues(field: CronField, element: string): number[] | null {
  const parts = element.split("/");
  if (parts.length > 2) return null;
  const [base, stepText] = parts;
  const every = base === "*" || (field.any === true && base === "?");
  if (stepText !== undefined) {
    if (!NUMBER.test(stepText)) return null;
    const step = Number(stepText);
    if (step < 1 || step > field.max) return null;
    let values: number[] | null;
    if (every) values = span(field.min, field.max);
    else if (NUMBER.test(base)) values = inRange(field, Number(base)) ? span(Number(base), field.max) : null;
    else values = rangeValues(field, base);
    return values ? values.filter((_, index) => index % step === 0) : null;
  }
  if (every) return span(field.min, field.max);
  if (NUMBER.test(base)) return inRange(field, Number(base)) ? [Number(base)] : null;
  if (base.includes("-")) return rangeValues(field, base);
  const value = named(field, base);
  return value === null ? null : [value];
}

/** The values a whole field stands for, sorted, or `null` when the scheduler would refuse it. */
function fieldValues(field: CronField, text: string): number[] | null {
  const values = new Set<number>();
  for (const element of text.split(",")) {
    const found = elementValues(field, element);
    if (!found) return null;
    for (const value of found) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

/**
 * A five-field expression (`minute hour day month weekday`) read as the scheduler reads it: each field's values, or
 * `null` for an expression the scheduler would refuse.
 */
export function parseFiveFieldCron(expression: string | undefined): number[][] | null {
  const trimmed = expression?.trim() ?? "";
  if (!trimmed) return null;
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return null;
  const parsed: number[][] = [];
  for (const [index, text] of fields.entries()) {
    const values = fieldValues(CRON_FIELDS[index], text);
    if (!values) return null;
    parsed.push(values);
  }
  return parsed;
}

/** Whether the scheduler takes a five-field cron expression (`min hour dom month dow`). */
export function isValidFiveFieldCron(expression: string | undefined): boolean {
  return parseFiveFieldCron(expression) !== null;
}

const WEEKDAY_SHORT = ["", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * The days a valid expression's weekday field keeps it to, as the scheduler counts them (`1-5` is "Sun–Thu"), or
 * `null` when the expression is invalid or runs on every day of the week.
 */
export function describeCronWeekdays(expression: string | undefined): string | null {
  const days = parseFiveFieldCron(expression)?.[4];
  if (!days || days.length === 7) return null;
  const runs: number[][] = [];
  for (const day of days) {
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] === day - 1) last.push(day);
    else runs.push([day]);
  }
  return runs
    .flatMap((run) => (run.length >= 3 ? [`${WEEKDAY_SHORT[run[0]]}–${WEEKDAY_SHORT[run[run.length - 1]]}`] : run.map((day) => WEEKDAY_SHORT[day])))
    .join(", ");
}

/** Validates an IANA timezone identifier using `Intl.DateTimeFormat`. */
export function isValidTimezone(timezone: string | undefined): boolean {
  const trimmed = timezone?.trim() ?? "";
  if (!trimmed) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

const FALLBACK_TIMEZONES = [
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];

let cachedTimezones: string[] | null = null;

/** Returns the runtime's supported IANA timezones, with a safe fallback list. */
export function supportedTimezones(): string[] {
  if (cachedTimezones) return cachedTimezones;
  try {
    const intl = Intl as typeof Intl & { supportedValuesOf?: (key: string) => string[] };
    const values = intl.supportedValuesOf?.("timeZone");
    if (Array.isArray(values) && values.length > 0) {
      cachedTimezones = values.includes("UTC") ? values : ["UTC", ...values];
      return cachedTimezones;
    }
  } catch {
    /* ignore */
  }
  cachedTimezones = FALLBACK_TIMEZONES;
  return cachedTimezones;
}

export function describeSchedule(schedule: AutomationSchedule): string {
  if (schedule.kind === "cron") {
    const cron = schedule.cron?.trim() ?? "";
    const everyMinutes = cron.match(/^\*\/(\d+) \* \* \* \*$/);
    if (everyMinutes) return `Every ${everyMinutes[1]} minutes`;
    const hourly = cron.match(/^(\d{1,2}) \* \* \* \*$/);
    if (hourly) return `Every hour at :${hourly[1].padStart(2, "0")}`;
    return "Custom schedule";
  }

  switch (schedule.preset) {
    case "hourly":
      return schedule.minute ? `Every hour at :${String(schedule.minute).padStart(2, "0")}` : "Hourly";
    case "daily":
      return `Daily at ${clock(schedule.hour, schedule.minute)}`;
    case "weekdays":
      return `Weekdays at ${clock(schedule.hour, schedule.minute)}`;
    case "weekly": {
      const day = DAYS[schedule.weekdays[0] ?? ""] ?? "Weekly";
      return day === "Weekly" ? `${day} at ${clock(schedule.hour, schedule.minute)}` : `${day}s at ${clock(schedule.hour, schedule.minute)}`;
    }
    default:
      return "Schedule";
  }
}

export function relativeNext(iso: string, now = Date.now()): string {
  const distance = Date.parse(iso) - now;
  if (!Number.isFinite(distance)) return "";
  if (distance <= 30_000) return "now";
  const minutes = Math.ceil(distance / 60_000);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.ceil(minutes / 60);
  if (hours < 48) return `in ${hours}h`;
  return `in ${Math.ceil(hours / 24)}d`;
}

export function nextWallTime(iso: string, timezone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone: timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).format(date);
  } catch {
    return date.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  }
}
