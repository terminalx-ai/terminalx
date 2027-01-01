/** The rule itself is shared with the phone. */
export { isSetAside, wantsPerson, type SetAsideMark } from "@terminalx/portable/setAside";

/** Nine in the morning of the next day, in this computer's time. */
export function tomorrowMorning(now: number): Date {
  const day = new Date(now);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1, 9);
}

/** "Thu 9:00 AM", in the way this computer writes times. */
export function asideTime(until: Date): string {
  return until.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
}
