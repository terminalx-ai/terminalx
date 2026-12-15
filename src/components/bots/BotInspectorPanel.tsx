import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowLeftRight,
  ArrowUp,
  BookOpen,
  Calendar,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileText,
  Github,
  Hash,
  History,
  MessageSquarePlus,
  Moon,
  Play,
  Send,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  SquareKanban,
  Users,
  X,
} from "@/icons";
import { ProcessingMark, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { errorMessage, gh, issues, type GitHubConnectionStatus, type LinearStatus } from "@/lib/api";
import { loadAutomationRuns, useAutomationStore } from "@/lib/automations";
import { useBotChannels } from "@/lib/botChannels";
import { useChatApps } from "@/lib/botChatApps";
import { allBotSessions, botPlaces, chatPlace, type BotPlace } from "@/lib/botChats";
import { clockOf, dutiesApi, dutiesOf, lastRun, reportsToLabel, runAt, runOutcome, wakesOn } from "@/lib/botDuties";
import { useTeamBrief } from "@/lib/botHandoffs";
import { answerBotItem, giveBotWork, needsYouCount, needsYouOf, questionKey, sameDay, snoozed, useBotItems, useNeedsYou } from "@/lib/botItems";
import { hasRoleDraft, useBotRoleMemory } from "@/lib/botMemory";
import { runStateLine, startedStateLine, workerSessions } from "@/lib/botRuns";
import { showBotsDuties, type BotInspectorTab } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { useRunsByLead } from "@/lib/orchestration";
import { openSettingRow } from "@/lib/settingsLinks";
import { relativeTime } from "@/lib/time";
import type { Automation } from "@/types/automations";
import type { ChatAppService } from "@/types/botChatApps";
import type { DutyState, QuietHours } from "@/types/botDuties";
import type { BotItem, NeedsYouEntry } from "@/types/botItems";
import { effectiveAccess, type Bot } from "@/types/bots";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";
import { RunsOnIcon } from "./BotAvatar";
import { ChatAppDialog } from "./BotChatApps";
import { ChatRow } from "./BotChatRow";
import { StateIcon } from "./BotHome";
import { StartedRunRow } from "./BotRuns";
import { Suggestions } from "./BotSuggestions";
import { UndeliveredNotes, waited } from "./NeedsYou";
import { usePlaceName } from "./useBotPlace";

export type InspectorDrawer = "duties" | "role" | "brief" | "settings";

const ACCESS_LABEL = { full: "Full access", askOutward: "Asks before outward", readReport: "Read and report" } as const;

export function botAccessLabel(bot: Bot): string {
  const known = effectiveAccess(bot.access);
  // A level a newer app wrote is shown as it is, and acted on as read and report.
  return known === bot.access ? ACCESS_LABEL[known] : `${bot.access} (read and report here)`;
}

/**
 * "Started by <bot>" (PRO-476, 23.04): the runs led from the bot's sessions, each as one row with where it is, and the
 * other sessions its chats started with their state. A run's workers are under its run, not rows of their own.
 */
export function startedRows(
  startedBy: SessionEntry[],
  chats: SessionEntry[],
  runsByLead: Record<string, Run | null>,
): { runs: { run: Run; lead: SessionEntry }[]; sessions: SessionEntry[] } {
  const leads = [...chats, ...startedBy];
  const runs = leads.flatMap((lead) => {
    const run = runsByLead[lead.id];
    return run ? [{ run, lead }] : [];
  });
  const hidden = new Set<string>();
  for (const { run, lead } of runs) {
    for (const id of workerSessions(run)) hidden.add(id);
    hidden.add(lead.id);
  }
  return { runs, sessions: startedBy.filter((session) => !hidden.has(session.id)) };
}

function isDutyQuarantined(duty: Automation): boolean {
  const raw = duty as Automation & { quarantinedShellApproval?: unknown; is_shell_quarantined?: unknown };
  return raw.quarantinedShellApproval === true || raw.is_shell_quarantined === true;
}

function quietSummary(quiet: QuietHours | null): string {
  return quiet ? `${quiet.from}–${quiet.to} · urgent reports only` : "None · every report notifies";
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const KNOWN_ITEM_STATES = ["planned", "inProgress", "needsYou", "waiting", "done", "dropped"];

/**
 * Contextual Right Inspector Panel (`312px` wide) for Chat-First `BotView` (SuperDesign 45.01–45.03 & 45.05).
 * Houses three focused tabs: Work, Duties, and Setup.
 */
export function BotInspectorPanel({
  bot,
  bots,
  tab,
  onTabChange,
  onClose,
  sessions,
  chats,
  startedBy,
  dutyRuns,
  openSessionId,
  onOpenSession,
  onSelectSessionId,
  onNewChat,
  busy,
  onOpenItem,
  onOpenDrawer,
}: {
  bot: Bot;
  bots: Bot[];
  tab: BotInspectorTab;
  onTabChange: (tab: BotInspectorTab) => void;
  onClose: () => void;
  sessions: readonly SessionEntry[];
  chats: SessionEntry[];
  startedBy: SessionEntry[];
  dutyRuns: SessionEntry[];
  openSessionId: string | null;
  onOpenSession: (chat: SessionEntry) => void;
  onSelectSessionId: (sessionId: string) => void;
  onNewChat: (org?: string) => void;
  busy: boolean;
  onOpenItem: (number: number) => void;
  onOpenDrawer: (drawer: InspectorDrawer) => void;
}) {
  const needs = useNeedsYou();
  const asking = needsYouCount(needs, bot.id);
  const automations = useAutomationStore();
  const botDuties = useMemo(() => dutiesOf(automations.automations ?? [], bot.id), [automations.automations, bot.id]);
  const runsMap = automations.runs ?? {};
  const anyDutyRunning = useMemo(
    () =>
      botDuties.some((duty) => {
        const last = lastRun(runsMap[duty.id] ?? []);
        return last?.status === "running" || last?.status === "pending";
      }),
    [botDuties, runsMap],
  );

  const tabs: { id: BotInspectorTab; label: string; badge?: ReactNode }[] = [
    {
      id: "work",
      label: "Work",
      badge: asking > 0 ? (
        <span className="rounded-full bg-warning/15 px-1.5 text-2xs font-medium tabular-nums text-warning" data-testid="inspector-work-badge">
          {asking}
        </span>
      ) : undefined,
    },
    {
      id: "duties",
      label: "Duties",
      badge: anyDutyRunning ? <WorkingIndicator label="Duty running" className="size-3 text-info" /> : undefined,
    },
    { id: "setup", label: "Setup" },
  ];

  return (
    <aside
      aria-label={`${bot.name} inspector`}
      data-testid="bot-inspector-panel"
      className="absolute inset-y-0 right-0 z-30 flex h-full min-h-0 w-[min(312px,100%)] shrink-0 flex-col overflow-hidden border-l border-hairline bg-card shadow-xl @[720px]/bot-chat:static @[720px]/bot-chat:z-auto @[720px]/bot-chat:w-[312px] @[720px]/bot-chat:bg-card/40 @[720px]/bot-chat:shadow-none"
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-1 border-b border-hairline px-2.5">
        <div role="tablist" aria-label={`${bot.name} inspector sections`} className="flex min-w-0 items-center gap-0.5">
          {tabs.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              onClick={() => onTabChange(entry.id)}
              data-testid={`inspector-tab-${entry.id}`}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                tab === entry.id ? "bg-veil-strong text-foreground" : "text-muted-foreground hover:bg-veil hover:text-foreground",
              )}
            >
              <span>{entry.label}</span>
              {entry.badge}
            </button>
          ))}
        </div>
        <WithTooltip label="Close inspector">
          <Button variant="ghost" size="icon-xs" aria-label="Close inspector" onClick={onClose} data-testid="inspector-close">
            <X className="size-3.5" />
          </Button>
        </WithTooltip>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 scrollbar-thin">
        {tab === "work" ? (
          <WorkTab
            bot={bot}
            sessions={sessions}
            chats={chats}
            startedBy={startedBy}
            dutyRuns={dutyRuns}
            openSessionId={openSessionId}
            onOpenSession={onOpenSession}
            onSelectSessionId={onSelectSessionId}
            onNewChat={onNewChat}
            busy={busy}
            onOpenItem={onOpenItem}
          />
        ) : tab === "duties" ? (
          <DutiesTab bot={bot} bots={bots} duties={botDuties} runsMap={runsMap} onOpenDrawer={onOpenDrawer} />
        ) : (
          <SetupTab bot={bot} onOpenDrawer={onOpenDrawer} />
        )}
      </div>
    </aside>
  );
}

// ---------------------------------------------------------------- Work Tab

function WorkTab({
  bot,
  sessions,
  chats,
  startedBy,
  dutyRuns,
  openSessionId,
  onOpenSession,
  onSelectSessionId,
  onNewChat,
  busy,
  onOpenItem,
}: {
  bot: Bot;
  sessions: readonly SessionEntry[];
  chats: SessionEntry[];
  startedBy: SessionEntry[];
  dutyRuns: SessionEntry[];
  openSessionId: string | null;
  onOpenSession: (chat: SessionEntry) => void;
  onSelectSessionId: (sessionId: string) => void;
  onNewChat: (org?: string) => void;
  busy: boolean;
  onOpenItem: (number: number) => void;
}) {
  const needs = useNeedsYou();
  const { list, error } = useBotItems(bot.id);
  const askingEntries = needsYouOf(needs, bot.id);
  const items = list?.items ?? [];
  const activeItems = items.filter((item) => !snoozed(item) && item.state !== "done" && item.state !== "dropped");
  const doneToday = items.filter((item) => item.state === "done" && sameDay(item.closed));
  const [showDone, setShowDone] = useState(false);

  // Bot-started runs always show when present (no unreachable experimentalSwitches?.orchestratorRuns gate).
  const runsByLead = useRunsByLead(true);
  const started = useMemo(() => startedRows(startedBy, chats, runsByLead), [startedBy, chats, runsByLead]);

  // Order chats by unified allBotSessions urgency/recency while preserving every chat.
  const ordered = useMemo(() => allBotSessions(sessions, bot.id), [sessions, bot.id]);
  const orderIndex = useMemo(() => new Map(ordered.map((session, idx) => [session.id, idx])), [ordered]);
  const sortedChats = useMemo(
    () => [...chats].sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999)),
    [chats, orderIndex],
  );
  const sortedDutyRuns = useMemo(
    () => [...dutyRuns].sort((a, b) => (orderIndex.get(a.id) ?? 999) - (orderIndex.get(b.id) ?? 999)).slice(0, 12),
    [dutyRuns, orderIndex],
  );

  const { status } = useAccount();
  const places = botPlaces(bot, status.state === "signed-in" ? (status.organizations ?? []) : []);
  const placeOf = (chat: SessionEntry) => {
    if (places.length < 2) return undefined;
    const key = chatPlace(chat, bot);
    return key === null ? "No longer works here" : places.find((place) => place.key === key)?.name;
  };

  return (
    <div role="tabpanel" aria-label="Work" className="flex min-w-0 flex-col gap-4" data-testid="inspector-work">
      <QuickGiveTask bot={bot} />
      <UndeliveredNotes bots={[bot]} botId={bot.id} />

      {askingEntries.length > 0 && (
        <section aria-label="Needs you" className="flex min-w-0 flex-col gap-1.5" data-testid="inspector-needs-you">
          <div className="flex items-center justify-between">
            <h2 className="text-2xs font-medium tracking-[.08em] text-warning uppercase">
              Needs you <span className="ml-1 tabular-nums">{askingEntries.length}</span>
            </h2>
          </div>
          <ul className="divide-y divide-hairline overflow-hidden rounded-lg border border-warning/35 bg-card">
            {askingEntries.map((entry) => (
              <InspectorNeedsRow
                key={entry.kind === "item" ? `item-${entry.item.number}` : entry.requestId}
                bot={bot}
                entry={entry}
                onOpenItem={onOpenItem}
                onOpenSessionId={onSelectSessionId}
              />
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Active work" className="flex min-w-0 flex-col gap-1.5" data-testid="inspector-backlog">
        <div className="flex items-center justify-between">
          <h2 className="text-2xs font-medium tracking-[.08em] text-faint uppercase">
            Backlog <span className="ml-1 tabular-nums">{activeItems.length}</span>
          </h2>
          {doneToday.length > 0 && (
            <button
              type="button"
              onClick={() => setShowDone((v) => !v)}
              aria-expanded={showDone}
              className="inline-flex items-center gap-0.5 text-2xs text-faint hover:text-foreground"
            >
              {showDone ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />} Done today · {doneToday.length}
            </button>
          )}
        </div>
        {error && !list && <p role="alert" className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">{error}</p>}
        {activeItems.length > 0 ? (
          <ul className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline bg-card">
            {activeItems.map((item) => (
              <InspectorItemRow key={item.number} item={item} onOpen={onOpenItem} />
            ))}
          </ul>
        ) : (
          <p className="rounded-lg border border-dashed border-hairline-strong px-3 py-2 text-xs text-faint">
            {list ? `No active items for ${bot.name}.` : "No active items yet."}
          </p>
        )}
        {showDone && doneToday.length > 0 && (
          <ul className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline bg-card/60">
            {doneToday.map((item) => (
              <InspectorItemRow key={item.number} item={item} onOpen={onOpenItem} />
            ))}
          </ul>
        )}
      </section>

      <div className="flex min-w-0 flex-col gap-3" data-testid="inspector-sessions">
        <SessionGroup
          label={`Sessions with ${bot.name}`}
          action={
            places.length > 1 ? (
              <NewChatMenu bot={bot} places={places} busy={busy} onNewChat={onNewChat} />
            ) : (
              <WithTooltip label="New chat">
                <Button variant="ghost" size="icon-xs" aria-label={`New chat in ${bot.name} list`} disabled={busy} onClick={() => onNewChat()}>
                  <MessageSquarePlus />
                </Button>
              </WithTooltip>
            )
          }
        >
          {sortedChats.map((chat) => (
            <ChatRow key={chat.id} chat={chat} selected={chat.id === openSessionId} onOpen={onOpenSession} home={!!chat.bot?.home} place={placeOf(chat)} />
          ))}
        </SessionGroup>

        {(started.runs.length > 0 || started.sessions.length > 0) && (
          <SessionGroup label={`Started by ${bot.name}`}>
            {started.runs.map(({ run, lead }) => (
              <StartedRunRow
                key={run.id}
                goal={run.goal}
                state={runStateLine(run)}
                selected={lead.id === openSessionId && !chats.includes(lead)}
                onOpen={() => onOpenSession(lead)}
              />
            ))}
            {started.sessions.map((chat) => (
              <ChatRow
                key={chat.id}
                chat={chat}
                selected={chat.id === openSessionId}
                onOpen={onOpenSession}
                home={false}
                sub={startedStateLine(chat)}
                place={placeOf(chat)}
              />
            ))}
          </SessionGroup>
        )}

        {sortedDutyRuns.length > 0 && (
          <SessionGroup label="Duty runs">
            {sortedDutyRuns.map((chat) => (
              <ChatRow key={chat.id} chat={chat} selected={chat.id === openSessionId} onOpen={onOpenSession} home={false} />
            ))}
          </SessionGroup>
        )}
      </div>

      <div data-testid="inspector-suggestions">
        <Suggestions bot={bot} compact />
      </div>
    </div>
  );
}

function QuickGiveTask({ bot }: { bot: Bot }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError(null);
    giveBotWork(bot.id, clean, "")
      .then(() => setTitle(""), (cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit} className="flex min-w-0 flex-col gap-1" data-testid="inspector-give-task">
      <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-hairline bg-background px-2 py-1 focus-within:border-ring">
        <input
          spellCheck={false}
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={`Give ${bot.name} a task…`}
          aria-label={`Give ${bot.name} a task`}
          className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-faint"
        />
        <Button type="submit" size="icon-xs" variant="secondary" disabled={busy || !title.trim()} aria-label="Give task">
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <ArrowUp />}
        </Button>
      </div>
      {error && <p role="alert" className="text-2xs text-destructive">{error}</p>}
    </form>
  );
}

function InspectorNeedsRow({
  bot,
  entry,
  onOpenItem,
  onOpenSessionId,
}: {
  bot: Bot;
  entry: NeedsYouEntry;
  onOpenItem: (number: number) => void;
  onOpenSessionId: (sessionId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (entry.kind === "agentQuestion") {
    const first = entry.questions[0];
    return (
      <li className="flex min-w-0 flex-col gap-1.5 px-2.5 py-2" data-testid="inspector-needs-item">
        <div className="flex min-w-0 items-start gap-1.5">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <p className="min-w-0 flex-1 line-clamp-2 text-xs text-foreground">{first?.question ?? `${bot.name} asks a question`}</p>
          <span className="shrink-0 text-2xs text-faint">{waited(entry.at)}</span>
        </div>
        <div className="flex items-center justify-between gap-2 pl-5">
          <span className="min-w-0 truncate text-2xs text-faint">{entry.sessionTitle || "Session"}</span>
          <Button size="xs" variant="outline" onClick={() => onOpenSessionId(entry.sessionId)}>Open</Button>
        </div>
      </li>
    );
  }

  const { item } = entry;
  const question = item.question;
  const recIndex = question?.recommended;
  const recLabel = recIndex != null ? question?.answers[recIndex] : undefined;

  const answerRecommended = () => {
    if (!question || recIndex == null || busy) return;
    setBusy(true);
    setError(null);
    answerBotItem(bot.id, item.number, { answer: recIndex }, questionKey(question))
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  return (
    <li className="flex min-w-0 flex-col gap-1.5 px-2.5 py-2" data-testid="inspector-needs-item">
      <div className="flex min-w-0 items-start gap-1.5">
        <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <p className="min-w-0 flex-1 line-clamp-2 text-xs font-medium text-foreground">{question?.text ?? item.title}</p>
        {question && <span className="shrink-0 text-2xs text-faint">{waited(question.asked)}</span>}
      </div>
      <p className="truncate pl-5 text-2xs text-faint">#{item.number} {item.title}</p>
      <div className="flex flex-wrap items-center gap-1.5 pl-5">
        {recLabel && (
          <Button size="xs" variant="accent" disabled={busy} onClick={answerRecommended} className="max-w-full" data-testid="inspector-needs-recommended">
            {busy && <ProcessingMark size="icon" tone="current" decorative />}
            <span className="truncate">{recLabel}</span>
          </Button>
        )}
        <Button size="xs" variant="outline" onClick={() => onOpenItem(item.number)} data-testid="inspector-needs-open">
          Inspect
        </Button>
      </div>
      {error && <p role="alert" className="pl-5 text-2xs text-destructive">{error}</p>}
    </li>
  );
}

function InspectorItemRow({ item, onOpen }: { item: BotItem; onOpen: (number: number) => void }) {
  const lines = item.doneMeans ?? [];
  const met = lines.filter((line) => line.met).length;
  return (
    <li>
      <button
        type="button"
        onClick={() => onOpen(item.number)}
        data-testid="inspector-item-row"
        data-state={item.state}
        className="flex w-full min-w-0 items-center gap-2 px-2.5 py-2 text-left hover:bg-veil"
      >
        <StateIcon item={item} className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs text-foreground" title={item.title}>{item.title}</span>
          <span className="flex items-center gap-1.5 text-2xs text-faint">
            <span>#{item.number}</span>
            {lines.length > 0 && <span>· {met}/{lines.length}</span>}
            {!KNOWN_ITEM_STATES.includes(item.state) && <span>· {item.state}</span>}
            <span>· {relativeTime(item.modified)}</span>
          </span>
        </span>
        <span className="shrink-0 font-mono text-2xs tabular-nums text-faint" data-testid="inspector-item-spend">
          {usd.format(item.spentUsd || 0)}
        </span>
      </button>
    </li>
  );
}

function SessionGroup({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={label} className="min-w-0">
      <div className="flex h-6 items-center justify-between px-1">
        <h2 className="truncate text-2xs font-medium tracking-[.08em] text-faint uppercase">{label}</h2>
        {action}
      </div>
      <ul className="mt-0.5 flex flex-col gap-0.5">{children}</ul>
    </section>
  );
}

function NewChatMenu({ bot, places, busy, onNewChat }: { bot: Bot; places: BotPlace[]; busy: boolean; onNewChat: (org?: string) => void }) {
  return (
    <DropdownMenu>
      <WithTooltip label="New chat">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label={`New chat in ${bot.name} list`} disabled={busy}>
            <MessageSquarePlus />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>New chat, working in</DropdownMenuLabel>
        {places.map((place) => (
          <DropdownMenuItem key={place.key} onSelect={() => onNewChat(place.key)}>
            <span className="truncate" title={place.name}>{place.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ---------------------------------------------------------------- Duties Tab

function DutiesTab({
  bot,
  bots,
  duties,
  runsMap,
  onOpenDrawer,
}: {
  bot: Bot;
  bots: Bot[];
  duties: Automation[];
  runsMap: Record<string, import("@/types/automations").AutomationRun[]>;
  onOpenDrawer: (drawer: InspectorDrawer) => void;
}) {
  const [dutyState, setDutyState] = useState<DutyState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ids = duties.map((duty) => duty.id).join(",");
  useEffect(() => {
    if (typeof loadAutomationRuns !== "function") return;
    for (const id of ids.split(",").filter(Boolean)) void loadAutomationRuns(id).catch(() => {});
  }, [ids]);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => dutiesApi.state(bot.id))
      .then((value) => { if (live) setDutyState(value); }, () => { if (live) setDutyState(null); });
    return () => { live = false; };
  }, [bot.id, ids]);

  const leadName = useCallback((id: string) => bots.find((other) => other.id === id)?.name ?? null, [bots]);

  const act = (key: string, work: () => Promise<unknown>) => {
    setBusyId(key);
    setError(null);
    work().catch((cause) => setError(errorMessage(cause))).finally(() => setBusyId(null));
  };

  return (
    <div role="tabpanel" aria-label="Duties" className="flex min-w-0 flex-col gap-3" data-testid="inspector-duties">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-2xs font-medium tracking-[.08em] text-faint uppercase">
          Duties <span className="ml-1 tabular-nums">{duties.length}</span>
        </h2>
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("duties")} data-testid="inspector-manage-duties">
            Manage
          </Button>
          <Button size="xs" variant="outline" onClick={() => showBotsDuties()} data-testid="inspector-open-calendar">
            <Calendar className="size-3" /> Calendar
          </Button>
        </div>
      </div>

      {error && <p role="alert" className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">{error}</p>}

      {duties.length === 0 ? (
        <div className="rounded-lg border border-dashed border-hairline-strong px-3 py-4 text-center text-xs text-faint">
          <p>{bot.name} has no duties yet.</p>
          <Button size="xs" variant="secondary" className="mt-2" onClick={() => onOpenDrawer("duties")}>
            Add a duty
          </Button>
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {duties.map((duty) => {
            const last = lastRun(runsMap[duty.id] ?? []);
            const running = last?.status === "running" || last?.status === "pending";
            const failed = last?.status === "failed" || last?.status === "timedOut";
            const quarantined = isDutyQuarantined(duty);
            const switching = busyId === `switch:${duty.id}`;
            const runningNow = busyId === `run:${duty.id}`;
            return (
              <li key={duty.id} className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-hairline bg-card px-2.5 py-2" data-testid="inspector-duty-row" data-duty={duty.id}>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenDrawer("duties")}
                    className="min-w-0 truncate text-left text-xs font-medium text-foreground hover:underline"
                    title={duty.name}
                  >
                    {duty.name}
                  </button>
                  <Switch
                    size="sm"
                    checked={duty.enabled}
                    disabled={switching}
                    aria-label={`Toggle ${duty.name}`}
                    onCheckedChange={(on) => act(`switch:${duty.id}`, () => dutiesApi.switch(bot.id, duty.id, on))}
                    data-testid="inspector-duty-switch"
                  />
                </div>

                {(running || quarantined) && (
                  <div className="flex flex-wrap items-center gap-1">
                    {running && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-info/15 px-1.5 py-0.5 text-2xs font-medium text-info" data-testid="inspector-duty-running">
                        <WorkingIndicator decorative className="size-2.5 text-current" /> Running
                      </span>
                    )}
                    {quarantined && (
                      <span
                        className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning"
                        title="Imported shell command is quarantined pending local owner review and save (S-17)"
                        data-testid="inspector-duty-quarantined"
                      >
                        <ShieldAlert className="size-2.5" /> Quarantined
                      </span>
                    )}
                  </div>
                )}

                <p className="truncate text-2xs text-muted-foreground" title={`${wakesOn(duty, leadName)} · ${reportsToLabel(duty.bot?.reportsTo, bot, bots)}`}>
                  <CalendarClock className="mr-1 inline size-3 align-[-2px] text-faint" />
                  {wakesOn(duty, leadName)} · {reportsToLabel(duty.bot?.reportsTo, bot, bots)}
                </p>

                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className={cn("min-w-0 truncate text-2xs", running ? "text-info" : failed ? "text-destructive" : "text-faint")}>
                    {last ? `${runOutcome(last, leadName)} · ${clockOf(runAt(last))}` : "Never ran"}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={runningNow || !!bot.paused || quarantined}
                    title={bot.paused ? `${bot.name} is paused` : quarantined ? "Review and save this duty before running quarantined shell commands" : `Run ${duty.name} now`}
                    onClick={() => act(`run:${duty.id}`, () => dutiesApi.run(bot.id, duty.id))}
                    data-testid="inspector-duty-run"
                  >
                    {runningNow ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Run now
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <section aria-label="Quiet hours" className="rounded-lg border border-hairline bg-card px-2.5 py-2" data-testid="inspector-quiet-hours">
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs font-medium tracking-[.08em] text-faint uppercase">Quiet hours</span>
          <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("duties")}>Edit</Button>
        </div>
        <p className="mt-1 flex items-start gap-1.5 text-xs text-muted-foreground">
          <Moon className="mt-0.5 size-3.5 shrink-0 text-faint" />
          <span>{quietSummary(dutyState?.quietHours ?? null)}</span>
        </p>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- Setup Tab

function SetupTab({ bot, onOpenDrawer }: { bot: Bot; onOpenDrawer: (drawer: InspectorDrawer) => void }) {
  const { view: memoryView } = useBotRoleMemory(bot);
  const { brief } = useTeamBrief();
  const channels = useBotChannels(bot.id);
  const chatApps = useChatApps(bot.id);
  const placeName = usePlaceName(bot.runsOn);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [linearConnected, setLinearConnected] = useState<boolean | null>(null);
  const [chatAppModal, setChatAppModal] = useState<ChatAppService | null>(null);

  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => gh?.connectionStatus?.())
      .then((status: GitHubConnectionStatus | undefined) => { if (live && status) setGithubConnected(status.state === "connected"); }, () => {});
    Promise.resolve()
      .then(() => issues?.linearStatus?.())
      .then((status: LinearStatus | undefined) => { if (live && status) setLinearConnected(status.connected); }, () => {});
    return () => { live = false; };
  }, []);

  const memory = memoryView?.memory;
  const secrets = memoryView?.secrets ?? [];
  const pct = memory && memory.budget > 0 ? Math.min(100, Math.round((memory.read / memory.budget) * 100)) : 0;
  const slack = chatApps?.services.find((s) => s.service === "slack");
  const telegram = chatApps?.services.find((s) => s.service === "telegram");
  const askers = bot.whoCanAsk ?? [];
  const fullAccess = effectiveAccess(bot.access) === "full";
  const unknownAccess = effectiveAccess(bot.access) !== bot.access;
  const dirtyRole = hasRoleDraft(bot.id);
  const recentChannelCount = (channels?.mentions.length ?? 0) + (channels?.posts.length ?? 0);

  return (
    <div role="tabpanel" aria-label="Setup" className="flex min-w-0 flex-col gap-2.5" data-testid="inspector-setup">
      {/* ROLE.md */}
      <SetupCard
        testId="inspector-setup-role"
        icon={<FileText className="size-3.5 text-muted-foreground" />}
        title="ROLE.md"
        actions={
          <>
            <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("role")} data-testid="inspector-role-edit">Edit</Button>
            <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("role")} data-testid="inspector-role-history">
              <History className="size-3" /> History
            </Button>
          </>
        }
      >
        <p className="truncate text-xs text-foreground">{bot.roleTitle}</p>
        <p className="text-2xs text-faint">
          {dirtyRole ? <span className="text-warning">Unsaved draft</span> : memoryView ? `${Math.ceil(memoryView.role.bytes / 1024)} KB · Saved` : "Standing instructions"}
        </p>
      </SetupCard>

      {/* Team Brief */}
      <SetupCard
        testId="inspector-setup-brief"
        icon={<BookOpen className="size-3.5 text-muted-foreground" />}
        title="Team Brief"
        actions={
          <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("brief")} data-testid="inspector-brief-open">
            Open
          </Button>
        }
      >
        <p className={cn("text-xs", brief?.outside ? "text-warning" : "text-muted-foreground")}>
          {!brief ? "Shared house rules for every bot" : brief.text.trim() === "" ? "Empty · write house rules" : `${brief.lines} ${brief.lines === 1 ? "line" : "lines"}${brief.outside ? " · changed outside" : ""}`}
        </p>
      </SetupCard>

      {/* MEMORY.md */}
      <SetupCard
        testId="inspector-setup-memory"
        icon={<ShieldCheck className={cn("size-3.5", secrets.length > 0 ? "text-destructive" : "text-add")} />}
        title="MEMORY.md"
        actions={
          <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("role")} data-testid="inspector-memory-open">
            Inspect
          </Button>
        }
      >
        {memory?.off ? (
          <p className="text-xs text-muted-foreground">Memory is turned off.</p>
        ) : memory ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between text-2xs">
              <span className="font-mono tabular-nums text-foreground">{memory.read} / {memory.budget} lines</span>
              <span className="font-mono tabular-nums text-faint">{pct}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-well">
              <div
                className={cn("h-full rounded-full transition-all", pct >= 100 ? "bg-destructive" : pct >= 85 ? "bg-warning" : "bg-accent")}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>
        ) : (
          <p className="text-2xs text-faint">Line budget and learned notes</p>
        )}
        <div className="mt-1.5 flex items-center gap-1.5 text-2xs" data-testid="inspector-secret-hygiene">
          {secrets.length > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-1.5 py-0.5 font-medium text-destructive">
              <ShieldAlert className="size-2.5" /> {secrets.length} possible {secrets.length === 1 ? "secret" : "secrets"} detected
            </span>
          ) : (
            <span className="text-add">Secret hygiene: clean</span>
          )}
        </div>
      </SetupCard>

      {/* Connected Channels */}
      <SetupCard
        testId="inspector-setup-channels"
        icon={<ArrowLeftRight className="size-3.5 text-muted-foreground" />}
        title="Connected Channels"
        actions={
          recentChannelCount > 0 ? <span className="text-2xs text-faint tabular-nums">{recentChannelCount} recent</span> : undefined
        }
      >
        <ul className="flex flex-col divide-y divide-hairline text-xs">
          <ChannelRow
            icon={<Hash className="size-3 text-muted-foreground" />}
            name="Slack"
            connected={!!slack?.connected}
            actionLabel={slack?.connected ? "Manage" : "Connect"}
            disabled={!chatApps}
            onAction={() => setChatAppModal("slack")}
          />
          <ChannelRow
            icon={<Github className="size-3 text-muted-foreground" />}
            name="GitHub"
            connected={githubConnected === true}
            actionLabel={githubConnected ? "Manage" : "Connect"}
            onAction={() => openSettingRow("integrations.github")}
          />
          <ChannelRow
            icon={<SquareKanban className="size-3 text-muted-foreground" />}
            name="Linear"
            connected={linearConnected === true}
            actionLabel={linearConnected ? "Manage" : "Connect"}
            onAction={() => openSettingRow("integrations.linear")}
          />
          <ChannelRow
            icon={<Send className="size-3 text-muted-foreground" />}
            name="Telegram"
            connected={!!telegram?.connected}
            actionLabel={telegram?.connected ? "Manage" : "Connect"}
            disabled={!chatApps}
            onAction={() => setChatAppModal("telegram")}
          />
        </ul>
        {chatAppModal && <ChatAppDialog bot={bot} service={chatAppModal} onClose={() => setChatAppModal(null)} />}
      </SetupCard>

      {/* Runs on */}
      <SetupCard
        testId="inspector-setup-runs-on"
        icon={<RunsOnIcon runsOn={bot.runsOn} className="size-3.5 text-muted-foreground" />}
        title="Runs on"
        actions={
          <Button size="xs" variant="outline" onClick={() => onOpenDrawer("settings")} data-testid="inspector-move-bot">
            Move
          </Button>
        }
      >
        <p className="truncate text-xs text-foreground">{placeName}</p>
      </SetupCard>

      {/* Access tier */}
      <SetupCard
        testId="inspector-setup-access"
        icon={<ShieldOff className={cn("size-3.5", fullAccess || unknownAccess ? "text-warning" : "text-muted-foreground")} />}
        title="Access"
        actions={
          <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("settings")}>Change</Button>
        }
      >
        <p className={cn("text-xs", fullAccess || unknownAccess ? "text-warning" : "text-foreground")}>{botAccessLabel(bot)}</p>
      </SetupCard>

      {/* Who can ask */}
      <SetupCard
        testId="inspector-setup-who-can-ask"
        icon={<Users className="size-3.5 text-muted-foreground" />}
        title="Who can ask"
        actions={
          <Button size="xs" variant="ghost" onClick={() => onOpenDrawer("settings")}>Edit</Button>
        }
      >
        <p className="text-xs text-muted-foreground">
          {askers.length === 0 ? "You only" : `You + ${askers.length} ${askers.length === 1 ? "other" : "others"}`}
        </p>
      </SetupCard>

      <Button variant="outline" size="sm" className="mt-1 w-full justify-center" onClick={() => onOpenDrawer("settings")} data-testid="inspector-open-settings">
        <Settings2 className="size-3.5" /> Open full Settings <ExternalLink className="size-3 text-faint" />
      </Button>
    </div>
  );
}

function SetupCard({
  testId,
  icon,
  title,
  actions,
  children,
}: {
  testId: string;
  icon: ReactNode;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} data-testid={testId} className="rounded-lg border border-hairline bg-card px-2.5 py-2">
      <div className="mb-1 flex items-center gap-1.5">
        {icon}
        <h3 className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{title}</h3>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

function ChannelRow({
  icon,
  name,
  connected,
  actionLabel,
  disabled = false,
  onAction,
}: {
  icon: ReactNode;
  name: string;
  connected: boolean;
  actionLabel: string;
  disabled?: boolean;
  onAction: () => void;
}) {
  return (
    <li className="flex min-h-7 items-center gap-2 py-1 first:pt-0 last:pb-0">
      {icon}
      <span className="min-w-0 flex-1 truncate text-foreground">{name}</span>
      <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-faint">
        <span aria-hidden className={cn("size-1.5 rounded-full", connected ? "bg-add" : "bg-muted-foreground/40")} />
        {connected ? "On" : "Off"}
      </span>
      <Button size="xs" variant="ghost" disabled={disabled} onClick={onAction} aria-label={`${actionLabel} ${name}`}>
        {actionLabel}
      </Button>
    </li>
  );
}
