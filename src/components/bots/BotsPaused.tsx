import { useEffect, useState } from "react";
import { Github, Handshake, MessageSquare, MessageSquareReply, Timer } from "@/icons";
import { Notice, Section } from "@/components/ui/page";
import { botsApi } from "@/lib/api";
import { clockTime, heldEntryStatus, heldEntryText, numberWord, pausedBySentence, usePauseHeld } from "@/lib/botPause";
import { bindingText, useKeymap } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import type { Bot, PauseHeld, PauseHeldEntry } from "@/types/bots";

/** "$9.80": what the page shows for spend, which is shown and never capped. */
export function dollars(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

type Spent = { usd: number; day: string } | null;

/**
 * What each bot spent today, read apart from what the pause holds: it reads every transcript. Read again when the
 * bots change (a pause or a resume). `null` for a bot whose spend could not be read; absent while it is read.
 */
function useSpentToday(bots: readonly Bot[]): Record<string, Spent> {
  const [spent, setSpent] = useState<Record<string, Spent>>({});
  const key = bots.map((bot) => `${bot.id}:${bot.paused?.at ?? ""}`).join("|");
  useEffect(() => {
    let live = true;
    const ids = key ? key.split("|").map((part) => part.split(":")[0]) : [];
    void Promise.all(
      ids.map((id) =>
        Promise.resolve()
          .then(() => botsApi.spentToday(id))
          .then((answer): [string, Spent] => [id, answer ?? null], (): [string, Spent] => [id, null]),
      ),
    ).then((pairs) => {
      if (live) setSpent(Object.fromEntries(pairs));
    });
    return () => {
      live = false;
    };
  }, [key]);
  return spent;
}

/**
 * What the paused bots spent since their pause: today's spend less what each pause recorded it had spent (all of
 * today's, for one paused on an earlier day). `null` when a bot's spend or its pause's record is not known.
 */
export function spendSincePause(bots: readonly Bot[], spent: Record<string, Spent | undefined>): number | null {
  let since = 0;
  for (const bot of bots.filter((value) => value.paused)) {
    const now = spent[bot.id];
    const before = bot.paused?.stopped?.spent;
    if (!now || !before) return null;
    since += before.day === now.day ? Math.max(0, now.usd - before.usd) : now.usd;
  }
  return since;
}

/**
 * Every bot paused: who paused them, from where and when, what still runs and what was spent. Resume all is the page's
 * one solid button and each bot's own Resume is on its row, so this only says how things stand.
 */
export function PausedNotice({ bots }: { bots: Bot[] }) {
  const held = usePauseHeld();
  const spent = useSpentToday(bots);
  const [, tick] = useState(0);
  // "18 minutes ago" moves on while the page is open.
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  const inTurn = held?.bots.reduce((sum, bot) => sum + bot.inTurn, 0) ?? 0;
  const values = bots.map((bot) => spent[bot.id]);
  const today = values.every((value) => !!value) ? values.reduce<number>((sum, value) => sum + (value?.usd ?? 0), 0) : null;
  const since = today === null ? null : spendSincePause(bots, spent);
  return (
    <div data-testid="bots-paused">
      <Notice title={bots.length === 1 ? `${bots[0].name} is paused` : bots.length === 2 ? "Both bots are paused" : `All ${numberWord(bots.length)} bots are paused`}>
        <p data-testid="bots-paused-by">
          {pausedBySentence(bots)}{" "}
          {inTurn > 0
            ? `Nothing new starts on its own; ${inTurn === 1 ? "1 agent finishes the step it is on" : `${inTurn} agents finish the step they are on`}, then stops.`
            : "Nothing runs on its own."}{" "}
          You can still message a bot, and it answers.
        </p>
        {today !== null && today > 0 && (
          <p className="mt-1 tabular-nums" data-testid="bots-paused-spend">{dollars(today)} spent today{since !== null && since > 0 ? `, ${dollars(since)} of it since the pause` : ""}.</p>
        )}
      </Notice>
    </div>
  );
}

function entryIcon(entry: PauseHeldEntry) {
  switch (entry.source) {
    case "duty":
      return Timer;
    case "events":
      return Github;
    case "handoff":
      return Handshake;
    case "message":
      return MessageSquare;
    default:
      return MessageSquareReply;
  }
}

/** "Held while paused": what came due, arrived or was answered since the pause, oldest first, with what happens to it. */
export function HeldList({ entries, bots, held, error }: { entries: readonly PauseHeldEntry[]; bots: readonly Bot[]; held: PauseHeld | null; error: string | null }) {
  const problems = [...(held?.errors ?? []), ...(error ? [`What is held could not be read: ${error}`] : [])];
  return (
    <div className="min-w-0" data-testid="bots-held">
      {problems.map((problem) => (
        <p key={problem} role="alert" className="mb-1.5 rounded-md bg-destructive/10 px-3 py-1.5 text-body text-destructive">{problem}</p>
      ))}
      <ul className="min-w-0" aria-label="Held while paused">
        {!held && !error && <li className="flex h-8 items-center text-support text-faint">Reading what is held…</li>}
        {held && entries.length === 0 && <li className="flex h-8 items-center text-support text-faint" data-testid="bots-held-empty">Nothing has come due or arrived since the pause.</li>}
        {entries.map((entry, index) => {
          const Icon = entryIcon(entry);
          const text = heldEntryText(entry, bots);
          return (
            <li key={`${entry.source}-${entry.botId}-${entry.at}-${index}`} className="flex h-8 min-w-0 items-center gap-2.5 text-body" data-testid="bots-held-entry" data-kind={entry.kind}>
              <span className="w-10 shrink-0 text-faint tabular-nums">{clockTime(entry.at)}</span>
              <Icon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-foreground" title={text}>{text}</span>
              <span className={cn("shrink-0 whitespace-nowrap pl-3 text-body", entry.kind === "kept" ? "text-muted-foreground" : "text-faint")}>{heldEntryStatus(entry)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const PAUSE_DOES = [
  { title: "Stops everything unattended", text: "Duties, look-arounds, hand-offs and runs. An agent finishes the step it is on, then stops." },
  { title: "Keeps direct chat", text: "Your own messages are answered. The bot starts no work from them until you resume." },
  { title: "Keeps what arrives", text: "Events are kept and handled on resume. Scheduled checks that were due are skipped, not run late." },
  { title: "Stops spending", text: "Only the answers to your own messages are spent on." },
];

/** What pause does, and where it can be done from (23.12): read once, so it stays folded. */
export function WhatPauseDoes() {
  const keys = useKeymap()["app.pauseAllBots"] ?? [];
  return (
    <Section fold title="What pause does" data-testid="bots-pause-does">
      <dl className="grid max-w-3xl gap-x-8 gap-y-3 text-body @min-[640px]/page:grid-cols-2">
        {PAUSE_DOES.map(({ title, text }) => (
          <div key={title}>
            <dt className="font-medium text-foreground">{title}</dt>
            <dd className="mt-0.5 text-muted-foreground">{text}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 max-w-3xl text-support text-muted-foreground" data-testid="bots-pause-where">
        Pause one bot from its menu, here or in the sidebar. Pause all of them here
        {keys.length > 0 ? <>, or with <kbd className="font-sans text-foreground">{bindingText(keys[0])}</kbd> from anywhere in TerminalX</> : null}
        . From a terminal: <code className="font-mono">terminalx bots pause-all</code>.
      </p>
    </Section>
  );
}
