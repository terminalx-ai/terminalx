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

const CRON_FIELD_PATTERNS = [
  // minute (0-59)
  /^(\*|\d{1,2}(-\d{1,2})?)(,\s*(\*|\d{1,2}(-\d{1,2})?))*(\/\d{1,2})?$/,
  // hour (0-23)
  /^(\*|\d{1,2}(-\d{1,2})?)(,\s*(\*|\d{1,2}(-\d{1,2})?))*(\/\d{1,2})?$/,
  // day of month (1-31, ?, L, W)
  /^(\*|\?|L|\d{1,2}W?|\d{1,2}-\d{1,2})(,\s*(\*|\?|L|\d{1,2}W?|\d{1,2}-\d{1,2}))*(\/\d{1,2})?$/i,
  // month (1-12 or JAN-DEC)
  /^(\*|\d{1,2}|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(-(\d{1,2}|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC))?(,(\*|\d{1,2}|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(-(\d{1,2}|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC))?)*(\/\d{1,2})?$/i,
  // day of week (0-7 or SUN-SAT, ?, L, #)
  /^(\*|\?|\d|SUN|MON|TUE|WED|THU|FRI|SAT)(-(\d|SUN|MON|TUE|WED|THU|FRI|SAT)|#[1-5]|L)?(,(\*|\?|\d|SUN|MON|TUE|WED|THU|FRI|SAT)(-(\d|SUN|MON|TUE|WED|THU|FRI|SAT)|#[1-5]|L)?)*(\/\d{1,2})?$/i,
];

function cronTokenInBounds(field: string, min: number, max: number): boolean {
  const parts = field.split(",");
  for (const part of parts) {
    const [base, step] = part.split("/");
    if (step !== undefined) {
      const stepNum = Number(step);
      if (!Number.isInteger(stepNum) || stepNum < 1 || stepNum > max) return false;
    }
    if (base === "*" || base === "?" || base.toUpperCase() === "L") continue;
    const range = base.split("-");
    if (range.length > 2) return false;
    for (const bound of range) {
      if (/^[A-Za-z]+$/.test(bound)) continue;
      const numeric = bound.replace(/[WL#].*$/i, "");
      if (!/^\d+$/.test(numeric)) return false;
      const value = Number(numeric);
      if (!Number.isInteger(value) || value < min || value > max) return false;
    }
    if (range.length === 2 && /^\d+$/.test(range[0]) && /^\d+$/.test(range[1]) && Number(range[0]) > Number(range[1])) {
      return false;
    }
  }
  return true;
}

const CRON_BOUNDS: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

/** Validates a standard five-field cron expression (`min hour dom month dow`). */
export function isValidFiveFieldCron(expression: string | undefined): boolean {
  const trimmed = expression?.trim() ?? "";
  if (!trimmed) return false;
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, index) => CRON_FIELD_PATTERNS[index].test(field) && cronTokenInBounds(field, CRON_BOUNDS[index][0], CRON_BOUNDS[index][1]));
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
