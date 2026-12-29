import { ThisComputer } from "@/lib/platform";
import type { Bot, BotAccess, BotDutyWake, BotRunsOn } from "@/types/bots";
import { effectiveAccess, runsOnPlace } from "@/types/bots";
import { doingLine, type BotDoing } from "@/lib/botChats";

/** Where a bot runs, in words, without its workspace's or machine's name (`usePlaceName` has that). A place a newer app wrote is shown as its own text. */
export function runsOnLabel(runsOn: BotRunsOn): string {
  const place = runsOnPlace(runsOn);
  switch (place.kind) {
    case "thisMac":
      return ThisComputer;
    case "cloud":
      return "Cloud VM";
    case "machine":
      return "Another machine";
    default:
      return runsOn;
  }
}

/**
 * Whom a bot reports to: you, or another bot by its id. A lead that is not in the list is gone, unless records exist
 * that this build cannot read: it may be one of those.
 */
export function reportsToLabel(reportsTo: string, bots: Bot[], unreadable = 0): string {
  if (reportsTo === "owner") return "You";
  return bots.find((bot) => bot.id === reportsTo)?.name ?? (unreadable > 0 ? "A bot this version can't read" : "A removed bot");
}

/** Where it works: `personal` is you alone; an empty list means wherever it is given work. Resolves organisation names when provided. */
export function worksInLabel(
  worksIn: string[],
  orgs?: readonly { id: string; name: string }[] | ReadonlyMap<string, string>,
): string {
  if (!worksIn.length) return "Wherever you give it work";
  const lookup = (id: string): string => {
    if (!orgs) return id;
    if (orgs instanceof Map) return orgs.get(id) ?? id;
    return (orgs as readonly { id: string; name: string }[]).find((org) => org.id === id)?.name ?? id;
  };
  return worksIn.map((place) => (place === "personal" ? "Personal" : lookup(place))).join(", ");
}

/** `Atlas Prime` → `atlas-prime`, matching the runtime's `slugify` rule. */
export function botSlugPreview(name: string, maxChars = 40): string {
  let slug = "";
  for (const ch of name) {
    if (/[a-zA-Z0-9]/.test(ch)) {
      slug += ch.toLowerCase();
    } else if (slug.length > 0 && !slug.endsWith("-")) {
      slug += "-";
    }
    if (slug.length >= maxChars) break;
  }
  const trimmed = slug.replace(/-+$/, "");
  return trimmed || "bot";
}

/** What a bot may do without asking, in the one set of words every page uses for it. */
export const ACCESS_NAMES = { full: "Full access", askOutward: "Asks before acting outside", readReport: "Read and report" } as const;

/** What the middle level lets through, as the runtime holds it (src-tauri/src/bots/access.rs): only a read goes unasked. */
export const ASKS_OUTWARD_NOTE = "Reads, searches the web and runs commands that read. Asks before anything else: an edit, a push, a message or opening a web page.";

/** The access level as the page names it. A level a newer app wrote is shown as itself, and acted on as read and report. */
export function accessLabel(access: BotAccess): string {
  const known = effectiveAccess(access);
  if (known !== access) return `${access} (acts as Read and report)`;
  return ACCESS_NAMES[known];
}

/**
 * The one status line under a bot's name. A resume asked for from the `terminalx` CLI waits on the owner's answer in
 * the bot's view (PRO-468); the runtime stops listing it after a day. An unpaused bot says what its sessions are doing
 * (`botDoing`, PRO-515), and "Quiet" only when none of them is in a turn.
 */
export function statusLine(bot: Bot, doing: BotDoing | null): string {
  if (!bot.paused) return doing ? doingLine(doing) : "Quiet";
  return bot.resumeRequest ? "Paused · asks to resume" : "Paused";
}

/** What wakes a duty, as the line after its title. */
export function wakeLabel(wake: BotDutyWake): string {
  switch (wake.kind) {
    case "schedule":
      return `On a schedule · ${wake.cron}`;
    case "github":
      return `GitHub · ${wake.event}`;
    case "linear":
      return `Linear · ${wake.event}`;
    case "bot":
      return "When another bot asks";
    case "message":
      return "When you message it";
    default:
      // A kind a newer app wrote is shown as itself.
      return String((wake as { kind?: unknown }).kind ?? "");
  }
}

/** The bullets under "## What you do" in a role's text, for its "What it does". */
export function roleDuties(role: string): string[] {
  const lines = role.split("\n");
  const start = lines.findIndex((line) => /^##\s+what you do\s*$/i.test(line.trim()));
  if (start < 0) return [];
  const items: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line.trim())) break;
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item) items.push(item[1].trim());
  }
  return items;
}
