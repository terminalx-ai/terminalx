import { cronForInterval } from "@/lib/automationSchedule";
import type { AutomationSchedule } from "@/types/automations";

/**
 * What a person wrote in "Describe what should run by itself", read for the one thing the form cannot do without:
 * when. Only plain, whole phrases count ("every weekday at 9", "every 2 hours", "on Mondays"). Anything else is not
 * guessed at: `null` sends the sentence to an agent, which asks.
 */
export interface AutomationSentence {
  schedule: Pick<AutomationSchedule, "kind" | "preset" | "cron" | "hour" | "minute" | "weekdays">;
  /** What is left once the timing is taken out: the instructions. */
  task: string;
  /** The first words of the task, for a name. */
  name: string;
}

const DAY_CODES = { monday: "MO", tuesday: "TU", wednesday: "WE", thursday: "TH", friday: "FR", saturday: "SA", sunday: "SU" } as const;
const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR"];
const DAY = "(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?";
const CLOCK = "(?:\\s*,?\\s*at\\s+(noon|midnight|\\d{1,2}(?:[:.]\\d{2})?\\s*(?:am|pm)?)(?:\\s*o'?clock)?)?";
const PART = "(?:\\s+(morning|afternoon|evening|night))?";
/** Where a phrase may start and end: never inside a word. */
const WHOLE = (body: string) => new RegExp(`(?:^|(?<=[\\s,;.]))${body}(?=$|[\\s,;.:])`, "i");

const PART_HOUR: Record<string, number> = { morning: 9, afternoon: 14, evening: 18, night: 22 };

const EVERY_N = WHOLE("every\\s+(\\d{1,2})\\s*(minutes?|mins?|hours?|hrs?)");
const HOURLY = WHOLE("(?:every\\s+hour|hourly)");
const ON_WEEKDAYS = WHOLE(`(?:every\\s+(?:weekday|work(?:ing)?\\s?day)|(?:on\\s+)?weekdays)${PART}${CLOCK}`);
const ON_DAYS = WHOLE(`(?:every|on|each)\\s+(${DAY}(?:(?:\\s*,\\s*|\\s+and\\s+|\\s*,\\s*and\\s+)${DAY})*)${PART}${CLOCK}`);
const WEEKLY = WHOLE(`(?:every\\s+week|once\\s+a\\s+week|weekly)${CLOCK}`);
const DAILY = WHOLE(`(?:(?:every|each)\\s+(?:day|(morning|afternoon|evening|night))|daily|once\\s+a\\s+day|nightly)${CLOCK}`);

function clock(text: string | undefined, part: string | undefined): { hour: number; minute: number } | null {
  if (!text) return { hour: PART_HOUR[part?.toLowerCase() ?? ""] ?? 9, minute: 0 };
  const said = text.toLowerCase().replace(/\s+/g, "");
  if (said === "noon") return { hour: 12, minute: 0 };
  if (said === "midnight") return { hour: 0, minute: 0 };
  const match = /^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/.exec(said);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[3] === "pm" ? 12 : 0);
  } else if (part?.toLowerCase() === "night" && (hour === 12 || (hour >= 1 && hour < 6))) {
    // "every night at 2" is after midnight, not two in the afternoon.
    hour %= 12;
  } else if (part?.toLowerCase() === "evening" && hour === 12) {
    // Noon or midnight: only the person can say.
    return null;
  } else if (part && part.toLowerCase() !== "morning" && hour >= 1 && hour < 12) {
    // "every evening at 6" is six in the evening.
    hour += 12;
  }
  return hour > 23 || minute > 59 ? null : { hour, minute };
}

type Timing = AutomationSentence["schedule"];

/** "Friday night at 1" may be Friday's or Saturday's: only the person can say. */
const nextDay = (part: string | undefined, at: { hour: number } | null) => part?.toLowerCase() === "night" && at !== null && at.hour < 6;

function timingOf(text: string): { schedule: Timing; phrase: string } | null {
  const every = EVERY_N.exec(text);
  if (every) {
    const count = Number(every[1]);
    const unit = /^h/i.test(every[2]!) ? "hours" as const : "minutes" as const;
    // Cron starts an interval anew each hour or day: one that does not divide it would not run evenly.
    if (count < 1 || (unit === "hours" ? 24 : 60) % count !== 0) return null;
    if (unit === "hours" && count === 24) return { schedule: { kind: "preset", preset: "daily", hour: 9, minute: 0, weekdays: [] }, phrase: every[0] };
    return { schedule: { kind: "cron", cron: cronForInterval({ unit, every: count }), weekdays: [] }, phrase: every[0] };
  }
  const hourly = HOURLY.exec(text);
  if (hourly) return { schedule: { kind: "preset", preset: "hourly", minute: 0, weekdays: [] }, phrase: hourly[0] };
  const weekdays = ON_WEEKDAYS.exec(text);
  if (weekdays) {
    const at = clock(weekdays[2], weekdays[1]);
    if (nextDay(weekdays[1], at)) return null;
    return at && { schedule: { kind: "preset", preset: "weekdays", ...at, weekdays: WEEKDAYS }, phrase: weekdays[0] };
  }
  const days = ON_DAYS.exec(text);
  if (days) {
    const at = clock(days[3], days[2]);
    if (nextDay(days[2], at)) return null;
    const codes = [...days[1]!.toLowerCase().matchAll(/monday|tuesday|wednesday|thursday|friday|saturday|sunday/g)].map((day) => DAY_CODES[day[0] as keyof typeof DAY_CODES]);
    return at && { schedule: { kind: "preset", preset: "weekly", ...at, weekdays: [...new Set(codes)] }, phrase: days[0] };
  }
  const weekly = WEEKLY.exec(text);
  if (weekly) {
    const at = clock(weekly[1], undefined);
    return at && { schedule: { kind: "preset", preset: "weekly", ...at, weekdays: ["MO"] }, phrase: weekly[0] };
  }
  const daily = DAILY.exec(text);
  if (daily) {
    const at = clock(daily[2], /nightly/i.test(daily[0]) ? "night" : daily[1]);
    return at && { schedule: { kind: "preset", preset: "daily", ...at, weekdays: [] }, phrase: daily[0] };
  }
  return null;
}

/** Words that say something else starts it, or that there is a second time: an agent asks about those. */
const SOMETHING_ELSE = /\b(?:when(?:ever)?|if|after each|on (?:each|every|new) (?:pull|pr|issue|commit|push|ticket|merge)|for (?:each|every) new|tomorrow|(?:first|last) \w+ of|every other|biweekly|month|monthly|quarter|year)\b/i;

export function readAutomationSentence(text: string): AutomationSentence | null {
  const said = text.trim();
  if (!said) return null;
  const timing = timingOf(said);
  if (!timing) return null;
  const rest = said.replace(timing.phrase, " ");
  // The condition may belong to the task ("every day, tell me when a check fails"), but only the person can say.
  if (SOMETHING_ELSE.test(rest) || timingOf(rest) || /\bat\s+\d/.test(rest)) return null;
  const task = rest.replace(/\s+/g, " ").replace(/\s+([,;.:])/g, "$1").replace(/^[\s,;.:]+(?:then\s+)?/i, "").replace(/[\s,;:]+$/, "").trim();
  if (!task) return null;
  const sentence = task.charAt(0).toUpperCase() + task.slice(1);
  const words = sentence.replace(/[.!?]$/, "").split(" ");
  return { schedule: timing.schedule, task: sentence, name: words.slice(0, 7).join(" ") };
}

/** The first message of the chat that sets one up, with what the person wrote word for word. */
export function automationChatPrompt(text: string): string {
  const said = text.trim();
  const ask = "Ask me for what is missing: what should run, when or on which repository event, and in which project or workspace. Then write the schedule and the instructions, and set it up.";
  return said ? `Help me set up an automation. This is what I want:\n\n${said}\n\n${ask}` : `Help me set up an automation. ${ask}`;
}
