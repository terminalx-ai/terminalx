import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { errorMessage, invoke } from "@/lib/api";
import type { Tone } from "@/components/ui/page";
import type { Bot } from "@/types/bots";
import type { BotFix, BotFixList, BotFixState } from "@/types/botFixes";

/** Event the runtime sends whenever the bots fixes store changes (`bots::fixes::EVENT`). */
export const BOT_FIXES_EVENT = "bot_fixes_changed";

/** Recurring friction & suggested fixes logged by bots. Refused while Settings → Bots is off. */
export const botFixesApi = {
  /** Every fix logged by bots, newest first, with revision and unreadable count. */
  list: () => invoke<BotFixList>("bot_fixes"),
  /** Dismiss an open fix. */
  dismiss: (id: string) => invoke<{ fix: BotFix }>("bot_fix_dismiss", { id }),
  /** Move an open fix to in_review (opening a pull request) or mark it applied. */
  apply: (id: string, options?: { prUrl?: string; markApplied?: boolean }) =>
    invoke<{ fix: BotFix }>("bot_fix_apply", {
      id,
      prUrl: options?.prUrl ?? null,
      markApplied: options?.markApplied ?? false,
    }),
};

/** Whether a fix still needs attention or review; unknown states from a newer build count as open. */
export function isFixOpen(fix: Pick<BotFix, "state">): boolean {
  return !["applied", "dismissed"].includes(fix.state);
}

/** Count of open fixes (needs_you, suggested, in_review) shown on the Fixes tab when > 0. */
export function openFixCount(fixes: readonly Pick<BotFix, "state">[]): number {
  return fixes.filter(isFixOpen).length;
}

/** Resolve bot IDs against known bots when possible and join names in plain English. */
export function formatBotNames(bots: readonly string[], knownBots: readonly Pick<Bot, "id" | "name">[] = []): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of bots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const matched = knownBots.find((bot) => bot.id === trimmed || bot.name.toLowerCase() === trimmed.toLowerCase());
    const label = matched?.name ?? trimmed;
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      names.push(label);
    }
  }
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** Short note under a Needs you fix, e.g. "Stopped Atlas and Sentry 4 times, about 18 minutes". */
export function needsYouNote(
  fix: Pick<BotFix, "bots" | "occurrences" | "minutesLost">,
  knownBots: readonly Pick<Bot, "id" | "name">[] = [],
): string {
  const times = fix.occurrences === 1 ? "once" : `${fix.occurrences} times`;
  const names = formatBotNames(fix.bots, knownBots);
  const lead = names ? `Stopped ${names} ${times}` : `Happened ${times}`;
  const minutes = fix.minutesLost && fix.minutesLost > 0
    ? `, about ${fix.minutesLost} ${fix.minutesLost === 1 ? "minute" : "minutes"}`
    : "";
  return `${lead}${minutes}`;
}

/** Second line on a Suggested row: occurrences and project, omitting absent fields without dashes. */
export function suggestedNote(fix: Pick<BotFix, "occurrences" | "project">): string {
  const times = fix.occurrences === 1 ? "Once" : `${fix.occurrences} times`;
  const project = fix.project?.trim();
  return project ? `${times} · ${project}` : times;
}

/** Disclosure label for a fix's changed files: "See changes · N files". */
export function filesChangedLabel(filesChanged: readonly string[]): string {
  if (filesChanged.length === 0) return "See changes";
  return filesChanged.length === 1 ? "See changes · 1 file" : `See changes · ${filesChanged.length} files`;
}

/** StateWord tone and plain sentence-case label for a fix state. */
export function fixStateWord(state: BotFixState): { tone: Tone; label: string } {
  switch (state) {
    case "in_review":
      return { tone: "neutral", label: "In review" };
    case "suggested":
      return { tone: "attention", label: "Ready to review" };
    case "applied":
      return { tone: "done", label: "Applied" };
    case "needs_you":
      return { tone: "attention", label: "Needs you" };
    case "dismissed":
      return { tone: "neutral", label: "Dismissed" };
    default:
      return { tone: "neutral", label: state };
  }
}

/** Every bot-logged fix, read on mount, on `bot_fixes_changed`, and on runtime reattach. */
export function useBotFixes(enabled = true): { list: BotFixList | null; error: string | null; reload: () => void } {
  const [list, setList] = useState<BotFixList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setList(null);
    setError(null);
    if (!enabled) return;
    let live = true;
    const load = () =>
      Promise.resolve()
        .then(() => botFixesApi.list())
        .then(
          (next) => {
            if (live) {
              setList(next);
              setError(null);
            }
          },
          (cause) => {
            if (live) setError(errorMessage(cause));
          },
        );
    void load();
    const quiet = () => undefined;
    const stops: Promise<() => void>[] = [BOT_FIXES_EVENT, "local_runtime_reattached"].map((name) =>
      listen(name, () => void load()).catch(() => quiet),
    );
    return () => {
      live = false;
      for (const stop of stops) void stop.then((unlisten) => unlisten());
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || tick === 0) return;
    let live = true;
    Promise.resolve()
      .then(() => botFixesApi.list())
      .then(
        (next) => {
          if (live) {
            setList(next);
            setError(null);
          }
        },
        (cause) => {
          if (live) setError(errorMessage(cause));
        },
      );
    return () => {
      live = false;
    };
  }, [enabled, tick]);

  return { list, error, reload: useCallback(() => setTick((value) => value + 1), []) };
}
