import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleStop, Github, Handshake, Inbox, ListChecks, MessageSquare, MessageSquareReply, Pause, Play, Receipt, Timer } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/lib/account";
import { botsApi, errorMessage } from "@/lib/api";
import { resumeBot } from "@/lib/bots";
import { clockTime, heldEntryStatus, heldEntryText, heldLine, heldNote, keptCount, numberWord, pausedBySentence, skippedCount, usePauseHeld, usePauseHeldError, wasLine } from "@/lib/botPause";
import { needsYouCount, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { bindingText, useKeymap } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { openBot } from "@/lib/sessions";
import type { Bot, PauseHeld, PauseHeldEntry } from "@/types/bots";
import { BotAvatar, RunsOnIcon } from "./BotAvatar";
import { worksInLabel } from "./botLabels";
import { usePlaceName } from "./useBotPlace";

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
 * Every bot paused (V2.1 calm card & status-strip grammar): who paused them, from where and when; live fleet spend
 * and held summary; single-column paused bot cards with individual Resume; "Held while paused"; and what pause does.
 */
export function BotsPaused({
  bots,
  busy,
  onResumeAll,
  onError,
  children,
}: {
  bots: Bot[];
  busy: boolean;
  onResumeAll: () => void;
  onError: (error: string | null) => void;
  children?: ReactNode;
}) {
  const held = usePauseHeld();
  const heldError = usePauseHeldError();
  const needs = useNeedsYou();
  const needsError = useNeedsYouError();
  const spent = useSpentToday(bots);
  const { status: accountStatus } = useAccount();
  const orgs = useMemo(
    () => (accountStatus.state === "signed-in" ? (accountStatus.organizations ?? []) : []),
    [accountStatus],
  );
  const team = useRef<HTMLDivElement>(null);
  const [, tick] = useState(0);
  // "18 minutes ago" moves on while the page is open.
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);

  const entries = held?.entries ?? [];
  const inTurn = held?.bots.reduce((sum, bot) => sum + bot.inTurn, 0) ?? 0;
  const workersStopped = bots.reduce((sum, bot) => sum + (bot.paused?.stopped?.workers ?? 0), 0);
  const asking = needsYouCount(needs, null);
  const spentValues = bots.map((bot) => spent[bot.id]);
  const spentToday = spentValues.some((value) => value === undefined)
    ? undefined
    : spentValues.some((value) => value === null)
      ? null
      : spentValues.reduce<number>((sum, value) => sum + (value?.usd ?? 0), 0);
  const since = spentToday === undefined ? undefined : spendSincePause(bots, spent);

  const resumeOneByOne = () => {
    team.current?.scrollIntoView({ block: "start", behavior: "smooth" });
    team.current?.querySelector<HTMLButtonElement>("[data-testid=bots-paused-resume]")?.focus();
  };

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="bots-paused">
      <section
        role="status"
        aria-labelledby="bots-paused-title"
        className="flex flex-wrap items-start gap-4 rounded-2xl border border-hairline-strong bg-card/75 px-5 py-4"
        data-testid="bots-paused-banner"
      >
        <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-xl border border-hairline bg-well text-muted-foreground">
          <Pause className="size-[18px]" />
        </span>
        <div className="min-w-[240px] flex-1">
          <h2 id="bots-paused-title" className="text-sm font-semibold text-foreground">
            {bots.length === 1 ? `${bots[0].name} is paused` : bots.length === 2 ? "Both bots are paused" : `All ${numberWord(bots.length)} bots are paused`}
          </h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground" data-testid="bots-paused-by">
            {pausedBySentence(bots)}{" "}
            {inTurn > 0
              ? `Nothing new starts on its own; ${inTurn === 1 ? "1 worker finishes the step it is on" : `${inTurn} workers finish the step they are on`}, then stops.`
              : "Nothing runs on its own."}{" "}
            A message you send to a bot is still answered, and the answer says the bot is paused; answering is the only thing it spends on.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          <Button variant="outline" size="sm" className="rounded-full px-3" onClick={resumeOneByOne} data-testid="bots-resume-one-by-one">
            <ListChecks /> Resume one by one
          </Button>
          <Button variant="accent" size="sm" className="rounded-full px-3.5" disabled={busy} onClick={onResumeAll} data-testid="bots-paused-resume-all">
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Resume all
          </Button>
        </div>
      </section>

      <div className="grid grid-cols-2 gap-3 @2xl/editor-host:grid-cols-4" data-testid="bots-stats">
        <Stat
          label="Working now"
          value={String(inTurn)}
          note={
            inTurn > 0
              ? `${inTurn === 1 ? "1 worker finishes" : `${inTurn} workers finish`} its current step`
              : workersStopped > 0
                ? `${workersStopped === 1 ? "1 worker" : `${workersStopped} workers`} stopped at a safe point`
                : "Nothing was cut short"
          }
          tone={inTurn > 0 ? "info" : "default"}
        />
        <Stat
          label="Needs you"
          value={needsError ? "—" : String(asking)}
          note={needsError ? "Couldn't be read" : "you can still answer; used on resume"}
          tone={needsError ? "destructive" : asking > 0 ? "warning" : "default"}
        />
        <Stat
          label="Held while paused"
          value={heldError && !held ? "—" : String(skippedCount(entries) + keptCount(entries))}
          note={heldError && !held ? "Couldn't be read" : heldNote(entries)}
          tone={heldError && !held ? "destructive" : "default"}
        />
        <Stat
          label="Spent today"
          value={spentToday === undefined ? "…" : spentToday === null ? "—" : dollars(spentToday)}
          note={since === undefined ? "Reading…" : since === null ? "Since the pause: not known" : `${dollars(since)} since the pause`}
          mono
        />
      </div>

      {/* What needs you, to answer while paused: the answer is kept and used on resume. */}
      {children}

      <div className="flex min-w-0 flex-col gap-6 @5xl/editor-host:flex-row">
        <div className="min-w-0 flex-1" ref={team}>
          <h2 className="mb-2 text-2xs font-medium uppercase tracking-[.08em] text-faint">Team</h2>
          <div className="flex min-w-0 flex-col gap-2" role="list" aria-label="Paused team" data-testid="bots-paused-list">
            {bots.map((bot) => (
              <PausedCard
                key={bot.id}
                bot={bot}
                orgs={orgs}
                held={held}
                spendUsd={spent[bot.id]?.usd ?? null}
                onError={onError}
              />
            ))}
          </div>

          <h2 className="mb-1.5 mt-5 text-2xs font-medium uppercase tracking-[.08em] text-faint">Held while paused</h2>
          <HeldList entries={entries} bots={bots} held={held} error={heldError} />
        </div>
        <WhatPauseDoes />
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  note,
  tone = "default",
  mono = false,
}: {
  label: string;
  value: string;
  note: string;
  tone?: "default" | "warning" | "info" | "destructive";
  mono?: boolean;
}) {
  return (
    <div className="min-w-0 rounded-2xl border border-hairline bg-card/65 px-4 py-3.5" data-testid="bots-stat">
      <p className="truncate text-2xs font-medium uppercase tracking-[.06em] text-faint">{label}</p>
      <p
        className={cn(
          "mt-1.5 truncate text-lg font-semibold tracking-tight",
          mono && "font-mono tabular-nums",
          tone === "warning" ? "text-warning" : tone === "info" ? "text-info" : tone === "destructive" ? "text-destructive" : "text-foreground",
        )}
      >
        {value}
      </p>
      <p className="mt-0.5 text-xs text-muted-foreground">{note}</p>
    </div>
  );
}

/** Calm single-column paused bot card matching BotsView's Onyx card grammar. */
function PausedCard({
  bot,
  orgs,
  held,
  spendUsd,
  onError,
}: {
  bot: Bot;
  orgs: readonly { id: string; name: string }[];
  held: PauseHeld | null;
  spendUsd: number | null;
  onError: (error: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const placeName = usePlaceName(bot.runsOn);
  const worksIn = worksInLabel(bot.worksIn, orgs);
  const resume = () => {
    setBusy(true);
    resumeBot(bot.id).then(() => onError(null), (cause) => onError(errorMessage(cause))).finally(() => setBusy(false));
  };
  const was = wasLine(bot);
  const holding = heldLine(bot, held);
  const sameNameAsRole = bot.name.trim().toLowerCase() === bot.roleTitle.trim().toLowerCase();
  return (
    <article
      role="listitem"
      className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2.5 rounded-2xl border border-hairline bg-card/65 px-5 py-4 transition-colors hover:border-hairline-strong hover:bg-card/85"
      data-testid="bots-paused-row"
      data-bot={bot.id}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3.5">
        <button
          type="button"
          onClick={() => openBot(bot.id)}
          aria-label={`Open ${bot.name}`}
          className="mt-0.5 shrink-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="md" paused />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <button
              type="button"
              onClick={() => openBot(bot.id)}
              className="flex min-w-0 items-baseline gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="truncate text-sm font-semibold text-foreground hover:underline" title={bot.name}>{bot.name}</span>
              {!sameNameAsRole && (
                <>
                  <span aria-hidden className="text-xs text-hairline-strong">·</span>
                  <span className="truncate text-xs text-muted-foreground">{bot.roleTitle}</span>
                </>
              )}
            </button>
            <span
              className="inline-flex max-w-[280px] items-center gap-1 rounded-full border border-hairline bg-well px-2.5 py-0.5 text-2xs font-medium text-muted-foreground"
              title={was}
              data-testid="bots-paused-was"
            >
              <Pause className="size-3 shrink-0" />
              <span className="truncate">{bot.resumeRequest ? "Paused · asks to resume" : was}</span>
            </span>
          </div>

          <p className="mt-1 truncate text-xs text-muted-foreground" title={holding} data-testid="bots-paused-held">
            {holding}
          </p>

          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground/80">
              <RunsOnIcon runsOn={bot.runsOn} className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{placeName}</span>
            </span>
            <span aria-hidden className="text-hairline-strong">·</span>
            <span className="truncate">{worksIn}</span>
            {spendUsd !== null && (
              <>
                <span aria-hidden className="text-hairline-strong">·</span>
                <span className="whitespace-nowrap font-mono tabular-nums text-foreground/75">{dollars(spendUsd)} today</span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Button variant="ghost" size="sm" className="rounded-full px-3" onClick={() => openBot(bot.id)}>
          <MessageSquare /> Open chat
        </Button>
        <Button variant="outline" size="sm" className="rounded-full px-3.5" disabled={busy} onClick={resume} aria-label={`Resume ${bot.name}`} data-testid="bots-paused-resume">
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Resume
        </Button>
      </div>
    </article>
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
        <p key={problem} role="alert" className="mb-1.5 rounded-md bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{problem}</p>
      ))}
      <ul className="rounded-2xl border border-hairline bg-card/60 px-4" aria-label="Held while paused">
        {!held && !error && <li className="flex h-9 items-center text-xs text-faint">Reading what is held…</li>}
        {held && entries.length === 0 && <li className="flex h-9 items-center text-xs text-faint" data-testid="bots-held-empty">Nothing has come due or arrived since the pause.</li>}
        {entries.map((entry, index) => {
          const Icon = entryIcon(entry);
          const text = heldEntryText(entry, bots);
          return (
            <li key={`${entry.source}-${entry.botId}-${entry.at}-${index}`} className="flex h-9 min-w-0 items-center gap-2.5 border-t border-hairline text-xs first:border-t-0" data-testid="bots-held-entry" data-kind={entry.kind}>
              <span className="w-10 shrink-0 font-mono text-xs text-faint">{clockTime(entry.at)}</span>
              <Icon className="size-[13px] shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-foreground" title={text}>{text}</span>
              <span className={cn("shrink-0 whitespace-nowrap pl-3 text-xs", entry.kind === "kept" ? "text-muted-foreground" : "text-faint")}>{heldEntryStatus(entry)}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** What pause does, and where it can be done from (23.12). */
function WhatPauseDoes() {
  const keys = useKeymap()["app.pauseAllBots"] ?? [];
  const items = [
    { icon: CircleStop, muted: false, title: "Stops everything unattended", text: "Duties, look-arounds, hand-offs and runs. A worker finishes the step it is on, then stops." },
    { icon: MessageSquare, muted: true, title: "Keeps direct chat", text: "Your own messages are answered. The bot starts no work from them until you resume." },
    { icon: Inbox, muted: true, title: "Keeps what arrives", text: "Events are kept and handled on resume. Scheduled checks that were due are skipped, not run late." },
    { icon: Receipt, muted: true, title: "Stops spending", text: "Nothing starts on its own, so once the workers finish their step only the answers to your own messages are spent on." },
  ];
  return (
    <aside className="w-full shrink-0 @5xl/editor-host:w-[280px]" aria-labelledby="bots-pause-does" data-testid="bots-pause-does">
      <h2 id="bots-pause-does" className="mb-1 text-2xs font-medium uppercase tracking-[.08em] text-faint">What pause does</h2>
      {items.map(({ icon: Icon, muted, title, text }) => (
        <div key={title} className="flex gap-3 border-t border-hairline py-2.5 first-of-type:border-t-0">
          <Icon className={cn("mt-0.5 size-[15px] shrink-0", muted ? "text-muted-foreground" : "text-foreground")} />
          <div className="leading-[18px]">
            <p className="text-xs font-medium text-foreground">{title}</p>
            <p className="mt-0.5 text-xs text-faint">{text}</p>
          </div>
        </div>
      ))}
      <h2 className="mb-1.5 mt-4 text-2xs font-medium uppercase tracking-[.08em] text-faint">Where you can pause</h2>
      <p className="text-xs leading-[19px] text-muted-foreground" data-testid="bots-pause-where">
        The Pause switch on every bot and its sidebar menu, Pause all here
        {keys.length > 0 ? <>, and <kbd className="rounded border border-hairline bg-well px-1 font-sans text-xs text-foreground">{bindingText(keys[0])}</kbd> from anywhere in TerminalX</> : null}
        . From a terminal, <code className="font-mono text-xs">terminalx bots pause-all</code>.
      </p>
    </aside>
  );
}
