import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Github,
  Hash,
  Home,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pause,
  Play,
  Plus,
  Send,
  SquareKanban,
  X,
} from "@/icons";
import { BotDuties } from "@/components/bots/BotDuties";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { BotRoleMemory } from "@/components/bots/BotRoleMemory";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { WindowControls } from "@/components/layout/WindowControls";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { SessionView } from "@/components/session/SessionView";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { errorMessage } from "@/lib/api";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import {
  botChats,
  botDoing,
  botPlaces,
  botSessionSource,
  botSpentToday,
  openHomeChat,
  spentTodayLabel,
  startBotChat,
  usageKey,
  type BotPlace,
  type BotSessionSource,
} from "@/lib/botChats";
import {
  answerBotItem,
  needsYouCount,
  needsYouOf,
  needsYouTrouble,
  questionKey,
  tookOpening,
  useNeedsYou,
  useNeedsYouError,
  useOpeningItem,
} from "@/lib/botItems";
import { heldLine, pausedBySentence, usePauseHeld } from "@/lib/botPause";
import { dismissResume, pauseBot, resumeBot, useBotStore } from "@/lib/bots";
import { clearBotInspectorRequest, showBotsTeam, useBotInspectorRequest, type BotInspectorTab } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { selectSession, upsertSession, useSessionStore } from "@/lib/sessions";
import type { Bot } from "@/types/bots";
import type { NeedsYouEntry } from "@/types/botItems";
import type { SessionEntry } from "@/types/session";
import { BotAvatar } from "./BotAvatar";
import { botChatTitle } from "./BotChatRow";
import { HandoffStrip, TeamBriefEditor } from "./BotHandoffs";
import { BotInspectorPanel, startedRows, type InspectorDrawer } from "./BotInspectorPanel";
import { BotItemPage } from "./BotItemPage";
import { BotMenu } from "./BotMenu";
import { RunPlanCards } from "./BotRuns";
import { BotSettings } from "./BotSettings";
import { waited } from "./NeedsYou";
import { usePlaceName } from "./useBotPlace";

export { startedRows };

const SOURCE_META: Record<BotSessionSource, { label: string; icon: typeof Home }> = {
  home: { label: "Home", icon: Home },
  slack: { label: "Slack", icon: Hash },
  telegram: { label: "Telegram", icon: Send },
  github: { label: "GitHub", icon: Github },
  linear: { label: "Linear", icon: SquareKanban },
  duty: { label: "Duty", icon: CalendarClock },
  handoff: { label: "Hand-off", icon: ArrowLeftRight },
  chat: { label: "Chat", icon: MessageSquare },
};

/**
 * Chat-First Bot Workspace (SuperDesign 45.01–45.03 & 45.05):
 * slim single-row header (`← Bots`, BotAvatar, name / session title + source pill, subtle mono metadata,
 * `+ New chat`, `Pause/Resume`, `BotMenu`, `Inspector` toggle), full-bleed chat canvas with collapsible
 * top `Needs you` bar, and toggleable 312px contextual Right Inspector (`Work` · `Duties` · `Setup`).
 */
export function BotView({ botId, chatId, sidebarOpen, onToggleSidebar, titlebarInset }: {
  botId: string;
  /** The bot's chat selected in the session store, if one is; else its home chat is shown. */
  chatId: string | null;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  titlebarInset: number;
}) {
  const bots = useBotStore();
  const store = useSessionStore();
  const bot = bots.bots.find((value) => value.id === botId) ?? null;
  const { chats, startedBy, dutyRuns } = useMemo(() => botChats(store.sessions, botId), [store.sessions, botId]);

  // A session one of the bot's chats started, opened here rather than in its project.
  const [startedId, setStartedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(() => (typeof window === "undefined" ? true : window.innerWidth >= 1024));
  const [inspectorTab, setInspectorTab] = useState<BotInspectorTab>("work");
  const [openItem, setOpenItem] = useState<number | null>(null);
  const [drawer, setDrawer] = useState<InspectorDrawer | null>(null);
  const activeBotId = useRef(botId);
  activeBotId.current = botId;

  useEffect(() => {
    if (typeof window === "undefined") return;
    let wasWide = window.innerWidth >= 1024;
    let collapsedByWidth = false;
    const onResize = () => {
      const isWide = window.innerWidth >= 1024;
      if (wasWide && !isWide) {
        setInspectorOpen((prev) => {
          collapsedByWidth = prev;
          return false;
        });
      } else if (!wasWide && isWide && collapsedByWidth) {
        collapsedByWidth = false;
        setInspectorOpen(true);
      }
      wasWide = isWide;
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    setError(null);
    setBusy(false);
    setOpenItem(null);
    setDrawer(null);
  }, [botId]);
  useEffect(() => setStartedId(null), [chatId]);

  // Respond to contextual inspector navigation requests (e.g. from fleet table or notifications).
  const inspectorRequest = useBotInspectorRequest?.() ?? null;
  useEffect(() => {
    if (!inspectorRequest || inspectorRequest.botId !== botId) return;
    setInspectorOpen(true);
    setInspectorTab(inspectorRequest.tab);
    if (inspectorRequest.subSection === "role" || inspectorRequest.subSection === "memory") setDrawer("role");
    else if (inspectorRequest.subSection === "settings") setDrawer("settings");
    else if (inspectorRequest.subSection === "brief") setDrawer("brief");
    else if (inspectorRequest.subSection === "duties") setDrawer("duties");
    clearBotInspectorRequest(inspectorRequest.seq);
  }, [inspectorRequest, botId]);

  // Respond to external item-opening requests (e.g. Needs you queue Open button).
  const opening = useOpeningItem(botId);
  useEffect(() => {
    if (opening === null) return;
    setInspectorOpen(true);
    setInspectorTab("work");
    setOpenItem(opening);
    tookOpening();
  }, [opening]);

  const needs = useNeedsYou();
  const asking = needsYouCount(needs, botId);
  const askingEntries = useMemo(() => needsYouOf(needs, botId), [needs, botId]);
  const trouble = needsYouTrouble(needs, useNeedsYouError(), botId);
  const doing = useMemo(() => (bot?.paused ? null : botDoing(store.sessions, botId)), [bot?.paused, store.sessions, botId]);
  const working = (needs?.counts.find((count) => count.botId === botId)?.inProgress ?? 0) > 0 || doing?.state === "working";

  // The home chat is made at hire; a bot hired before, or whose home chat was archived, gets one when it is opened.
  const hasHome = chats.some((chat) => chat.bot?.home);
  const [homeFailed, setHomeFailed] = useState(false);
  useEffect(() => setHomeFailed(false), [botId]);
  const botKnown = !!bot;
  useEffect(() => {
    if (!botKnown || hasHome) return;
    let live = true;
    openHomeChat(botId).then(
      (chat) => { if (live) upsertSession(chat); },
      (cause) => { if (live) { setError(errorMessage(cause)); setHomeFailed(true); } },
    );
    return () => { live = false; };
  }, [botId, botKnown, hasHome]);

  // The day's spend, read again whenever one of its sessions records usage, and when the day changes.
  const [spent, setSpent] = useState<{ usd: number; day: string } | null>(null);
  const spentKey = useMemo(() => usageKey([...chats, ...startedBy, ...dutyRuns]), [chats, startedBy, dutyRuns]);
  const [day, setDay] = useState(() => new Date().toDateString());
  useEffect(() => {
    const timer = window.setInterval(() => setDay(new Date().toDateString()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!botKnown) return;
    let live = true;
    botSpentToday(botId).then((value) => { if (live) setSpent(value); }, () => { if (live) setSpent(null); });
    return () => { live = false; };
  }, [botId, botKnown, spentKey, day]);

  const open = startedBy.find((chat) => chat.id === startedId) ?? [...chats, ...dutyRuns].find((chat) => chat.id === chatId) ?? chats[0] ?? null;
  const select = (chat: SessionEntry) => {
    if (chats.includes(chat) || dutyRuns.includes(chat)) selectSession(chat.id);
    else setStartedId(chat.id);
  };

  if (!bot) {
    return (
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-chat">
        <TitleStrip sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} inset={titlebarInset} />
        <p className="px-6 py-8 text-sm text-muted-foreground">
          {!bots.loaded ? "Reading the bots…" : bots.error ? `The bots cannot be read: ${bots.error}` : bots.unreadable > 0 ? "This bot cannot be read by this version of TerminalX." : "This bot is no longer here."}
        </p>
      </main>
    );
  }

  const act = (action: () => Promise<unknown>) => {
    const forBot = bot.id;
    setBusy(true);
    action()
      .then(
        () => { if (activeBotId.current === forBot) setError(null); },
        (cause) => { if (activeBotId.current === forBot) setError(errorMessage(cause)); },
      )
      .finally(() => { if (activeBotId.current === forBot) setBusy(false); });
  };
  const newChat = (org?: string) => act(async () => {
    const chat = await startBotChat(bot.id, org);
    upsertSession(chat);
    selectSession(chat.id);
  });

  const harnessName = store.harnesses.find((harness) => harness.id === bot.harness)?.name ?? bot.harness;

  return (
    <main className="@container/bot-chat flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat" aria-label={`${bot.name}, ${bot.roleTitle}`}>
      <TitleStrip sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} inset={titlebarInset} />
      <BotHeader
        bot={bot}
        openSession={open}
        working={working}
        asking={asking}
        trouble={trouble}
        spent={spentTodayLabel(spent?.usd ?? null)}
        harnessName={harnessName}
        busy={busy}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen((value) => !value)}
        onNewChat={newChat}
        onPause={() => act(() => pauseBot(bot.id))}
        onResume={() => act(() => resumeBot(bot.id))}
      />
      {error && <MachineHostError error={error} onRestarted={() => setError(null)} onFailed={setError} className="shrink-0 px-4 py-2 text-xs" />}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden @[720px]/bot-chat:flex-row">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" aria-label="Chat">
          {bot.paused && (
            <PausedBanner
              bot={bot}
              busy={busy}
              onResume={() => act(() => resumeBot(bot.id))}
              onDismiss={() => act(() => dismissResume(bot.id))}
            />
          )}
          {askingEntries.length > 0 && (
            <NeedsYouTopBar
              bot={bot}
              entries={askingEntries}
              onInspectItem={(number) => {
                setInspectorOpen(true);
                setInspectorTab("work");
                setOpenItem(number);
              }}
              onInspectWork={() => {
                setInspectorOpen(true);
                setInspectorTab("work");
              }}
              onOpenSessionId={(sessionId) => selectSession(sessionId)}
            />
          )}
          {open ? (
            <ErrorBoundary key={open.id} label="the chat">
              <HandoffStrip bot={bot} chatId={open.id} />
              <RunPlanCards bot={bot} chatId={open.id} chats={chats} />
              <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                <SessionView
                  session={open}
                  sidebarOpen
                  onToggleSidebar={onToggleSidebar}
                  chrome={{
                    compact: true,
                    noNewTab: true,
                    leading: <span className="truncate px-1 text-sm text-foreground">{botChatTitle(open, !!open.bot?.home)}</span>,
                  }}
                />
              </div>
            </ErrorBoundary>
          ) : homeFailed ? (
            <p className="px-6 py-8 text-sm text-muted-foreground">The home chat could not be opened. Start a new chat, or open the bot again.</p>
          ) : (
            <p className="flex items-center gap-2 px-6 py-8 text-sm text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-4" /> Opening the home chat…
            </p>
          )}
        </section>

        {inspectorOpen && (
          <BotInspectorPanel
            bot={bot}
            bots={bots.bots}
            tab={inspectorTab}
            onTabChange={setInspectorTab}
            onClose={() => setInspectorOpen(false)}
            sessions={store.sessions}
            chats={chats}
            startedBy={startedBy}
            dutyRuns={dutyRuns}
            openSessionId={open?.id ?? null}
            onOpenSession={select}
            onSelectSessionId={(sessionId) => selectSession(sessionId)}
            onNewChat={newChat}
            busy={busy}
            onOpenItem={(number) => setOpenItem(number)}
            onOpenDrawer={(next) => setDrawer(next)}
          />
        )}
      </div>

      {/* Item detail sheet (BotItemPage) */}
      {openItem !== null && (
        <Dialog open onOpenChange={(next) => { if (!next) setOpenItem(null); }}>
          <DialogContent placement="right" layout="pinned" width="max-w-[54rem]" className="p-0" showClose={false} data-testid="bot-item-sheet">
            <DialogTitle className="sr-only">Item #{openItem}</DialogTitle>
            <DialogDescription className="sr-only">{bot.name}'s work item #{openItem}</DialogDescription>
            <ErrorBoundary label="the item">
              <BotItemPage bot={bot} number={openItem} onBack={() => setOpenItem(null)} />
            </ErrorBoundary>
          </DialogContent>
        </Dialog>
      )}

      {/* Deep editor sheets opened from Inspector tabs */}
      {drawer !== null && (
        <InspectorDrawerDialog
          bot={bot}
          bots={bots.bots}
          unreadable={bots.unreadable}
          drawer={drawer}
          onClose={() => setDrawer(null)}
          onOpenSession={(sessionId) => {
            setDrawer(null);
            selectSession(sessionId);
          }}
        />
      )}
    </main>
  );
}

function TitleStrip({ sidebarOpen, onToggleSidebar, inset }: { sidebarOpen: boolean; onToggleSidebar: () => void; inset: number }) {
  if (sidebarOpen) return null;
  return (
    <header data-tauri-drag-region="deep" className="flex h-(--titlebar-h) shrink-0 items-center px-2" style={{ paddingLeft: unscaledTitlebarInset(inset) }}>
      <WithTooltip label="Show sidebar" shortcut="app.toggleSidebar">
        <Button variant="ghost" size="icon-sm" aria-label="Show sidebar" onClick={onToggleSidebar}><PanelLeft /></Button>
      </WithTooltip>
      <WindowControls />
    </header>
  );
}

/**
 * Slim single-row header (`h-11`):
 * Left: `← Bots`, BotAvatar, name / session title + source pill, subtle mono metadata.
 * Right: `+ New chat`, `Pause/Resume`, `BotMenu`, `Inspector` toggle with amber badge.
 */
function BotHeader({
  bot,
  openSession,
  working,
  asking,
  trouble,
  spent,
  harnessName,
  busy,
  inspectorOpen,
  onToggleInspector,
  onNewChat,
  onPause,
  onResume,
}: {
  bot: Bot;
  openSession: SessionEntry | null;
  working: boolean;
  asking: number;
  trouble: string | null;
  spent: string;
  harnessName: string;
  busy: boolean;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onNewChat: (org?: string) => void;
  onPause: () => void;
  onResume: () => void;
}) {
  const placeName = usePlaceName(bot.runsOn);
  const { status } = useAccount();
  const places = botPlaces(bot, status.state === "signed-in" ? (status.organizations ?? []) : []);
  const sessionTitle = openSession ? botChatTitle(openSession, !!openSession.bot?.home) : "Home chat";
  const sourceKind: BotSessionSource = openSession ? botSessionSource(openSession) : "home";
  const sourceMeta = SOURCE_META[sourceKind];
  const SourceIcon = sourceMeta.icon;
  const modelLabel = bot.model ? `${harnessName} · ${bot.model}` : harnessName;

  return (
    <header
      data-tauri-drag-region="deep"
      data-testid="bot-header"
      className="flex h-11 shrink-0 items-center gap-2 border-b border-hairline px-3"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Button variant="ghost" size="xs" onClick={() => showBotsTeam()} className="shrink-0 text-muted-foreground hover:text-foreground" data-testid="bot-back-team">
          <ArrowLeft className="size-3.5" />
          <span>Bots</span>
        </Button>

        <BotAvatar roleTemplateId={bot.roleTemplateId} size="sm" paused={!!bot.paused} />

        <div className="flex min-w-0 items-center gap-1.5">
          <h1 className="shrink-0 truncate text-sm font-semibold text-foreground">{bot.name}</h1>
          <span aria-hidden className="shrink-0 text-xs text-faint">/</span>
          <span className="min-w-0 truncate text-xs text-foreground" title={sessionTitle} data-testid="bot-header-session">
            {sessionTitle}
          </span>
          <Chip className="shrink-0" data-testid="bot-header-source">
            <SourceIcon className="size-3" />
            <span>{sourceMeta.label}</span>
          </Chip>
          {working && !bot.paused && (
            <ProcessingMark state="working" tone="info" label="Working" className="size-3.5 shrink-0" data-testid="bot-header-working" />
          )}
        </div>

        <span
          className="ml-1 hidden min-w-0 truncate font-mono text-2xs text-faint lg:inline"
          title={`${modelLabel} · ${placeName} · ${spent}`}
          data-testid="bot-header-meta"
        >
          {modelLabel} · {placeName} · {spent}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {places.length > 1 ? (
          <NewChatIn bot={bot} places={places} busy={busy} onNewChat={onNewChat} />
        ) : (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => onNewChat()} aria-label={`New chat with ${bot.name}`} data-testid="bot-new-chat">
            <Plus />
            <span className="hidden sm:inline">New chat</span>
          </Button>
        )}

        {bot.paused ? (
          <Button size="xs" variant="outline" disabled={busy} onClick={onResume}><Play /> Resume</Button>
        ) : (
          <Button size="xs" variant="outline" disabled={busy} onClick={onPause}><Pause /> Pause</Button>
        )}

        <BotMenu bot={bot} onDeleted={() => showBotsTeam(true)} />

        <Button
          size="xs"
          variant={inspectorOpen ? "secondary" : "outline"}
          aria-pressed={inspectorOpen}
          aria-label="Inspector"
          onClick={onToggleInspector}
          data-testid="bot-inspector-toggle"
        >
          <PanelRight className="size-3.5" />
          <span className="hidden sm:inline">Inspector</span>
          {trouble ? (
            <span className="rounded-full bg-destructive/15 px-1 text-2xs font-medium text-destructive" title={`Couldn't read what needs you: ${trouble}`} data-testid="bot-inspector-count-error">!</span>
          ) : asking > 0 ? (
            <span className="rounded-full bg-warning/15 px-1.5 text-2xs font-medium tabular-nums text-warning" aria-label={`${asking} need you`} data-testid="bot-inspector-count">
              {asking}
            </span>
          ) : null}
        </Button>
      </div>
    </header>
  );
}

/**
 * Compact collapsible top `Needs you` bar above the chat canvas when `asking > 0`:
 * offers a 1-click recommended answer and `Inspect` to open the item in the Inspector/overlay.
 */
function NeedsYouTopBar({
  bot,
  entries,
  onInspectItem,
  onInspectWork,
  onOpenSessionId,
}: {
  bot: Bot;
  entries: NeedsYouEntry[];
  onInspectItem: (number: number) => void;
  onInspectWork: () => void;
  onOpenSessionId: (sessionId: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const first = entries[0];
  if (!first) return null;

  const answerRecommended = (entry: Extract<NeedsYouEntry, { kind: "item" }>) => {
    const question = entry.item.question;
    const rec = question?.recommended;
    if (!question || rec == null) return;
    const key = `item-${entry.item.number}`;
    setBusyKey(key);
    setError(null);
    answerBotItem(bot.id, entry.item.number, { answer: rec }, questionKey(question))
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusyKey(null));
  };

  const renderEntryRow = (entry: NeedsYouEntry, isLead: boolean) => {
    if (entry.kind === "agentQuestion") {
      const prompt = entry.questions[0]?.question ?? `${bot.name} asks a question`;
      return (
        <div key={entry.requestId} className="flex min-w-0 items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 truncate text-foreground" title={prompt}>{prompt}</span>
          <span className="shrink-0 text-2xs text-faint">{waited(entry.at)}</span>
          <Button size="xs" variant="outline" onClick={() => onOpenSessionId(entry.sessionId)}>Open session</Button>
          {isLead && <Button size="xs" variant="ghost" onClick={onInspectWork} data-testid="bot-needs-you-inspect">Inspect</Button>}
        </div>
      );
    }
    const { item } = entry;
    const question = item.question;
    const rec = question?.recommended;
    const recLabel = rec != null ? question?.answers[rec] : undefined;
    const key = `item-${item.number}`;
    return (
      <div key={key} className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate text-foreground" title={question?.text ?? item.title}>
          <span className="font-medium text-warning">#{item.number}</span> {question?.text ?? item.title}
        </span>
        {question && <span className="shrink-0 text-2xs text-faint">{waited(question.asked)}</span>}
        {recLabel && (
          <Button
            size="xs"
            variant="accent"
            disabled={busyKey === key}
            onClick={() => answerRecommended(entry)}
            data-testid="bot-needs-you-quick-answer"
          >
            {busyKey === key && <ProcessingMark size="icon" tone="current" decorative />}
            <span className="max-w-[180px] truncate">{recLabel}</span>
          </Button>
        )}
        <Button size="xs" variant="outline" onClick={() => onInspectItem(item.number)} data-testid="bot-needs-you-inspect">
          Inspect
        </Button>
      </div>
    );
  };

  return (
    <div
      role="region"
      aria-label="Needs you"
      data-testid="bot-needs-you-bar"
      className="flex shrink-0 flex-col gap-1.5 border-b border-warning/30 bg-warning/[0.06] px-4 py-1.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <CircleAlert className="size-3.5 shrink-0 text-warning" />
        <span className="shrink-0 text-xs font-medium text-warning">
          {entries.length === 1 ? "Needs you" : `${entries.length} need you`}
        </span>
        {collapsed ? (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {first.kind === "item" ? (first.item.question?.text ?? first.item.title) : (first.questions[0]?.question ?? "Waiting for your reply")}
          </span>
        ) : (
          <div className="min-w-0 flex-1">{renderEntryRow(first, true)}</div>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Expand needs you bar" : "Collapse needs you bar"}
          onClick={() => setCollapsed((v) => !v)}
          data-testid="bot-needs-you-collapse"
        >
          {collapsed ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
        </Button>
      </div>
      {!collapsed && entries.length > 1 && (
        <div className="flex flex-col gap-1 border-t border-warning/20 pt-1.5 pl-5">
          {entries.slice(1, 3).map((entry) => renderEntryRow(entry, false))}
          {entries.length > 3 && (
            <button type="button" onClick={onInspectWork} className="w-fit text-2xs font-medium text-warning hover:underline">
              +{entries.length - 3} more in Inspector
            </button>
          )}
        </div>
      )}
      {error && <p role="alert" className="pl-5 text-2xs text-destructive">{error}</p>}
    </div>
  );
}

/**
 * A paused bot still answers a direct message (23.12), in plan mode, and the reply view says so. A resume asked for
 * from the `terminalx` CLI waits here for the owner: only this Resume applies it (PRO-468).
 */
function PausedBanner({ bot, busy, onResume, onDismiss }: { bot: Bot; busy: boolean; onResume: () => void; onDismiss: () => void }) {
  const asked = !!bot.resumeRequest;
  const bots = useBotStore().bots;
  const held = usePauseHeld();
  const by = pausedBySentence([bot], bots);
  const was = bot.paused?.stopped?.was;
  const holding = heldLine(bot, held);
  return (
    <div
      role="status"
      className={cn(
        "mx-4 mt-3 flex shrink-0 items-center gap-3 rounded-lg border px-3 py-2",
        asked ? "border-warning/40 bg-warning/10" : "border-hairline-strong bg-card",
      )}
    >
      <Pause className={cn("size-4 shrink-0", asked ? "text-warning" : "text-muted-foreground")} />
      <p className="min-w-0 flex-1 text-xs text-foreground">
        {asked ? (
          <>
            <span className="font-medium">Resume {bot.name}?</span> The terminalx command line asked to resume it. Only you can, here.
          </>
        ) : (
          <>
            <span className="font-medium text-muted-foreground">Paused.</span> <span data-testid="bot-paused-by">{by}</span>
            {was && was !== "was quiet" ? ` It ${was}.` : ""}
            {holding !== "Nothing held" ? <span data-testid="bot-paused-held"> {holding}.</span> : null} {bot.name} still answers you here, in plan mode, and
            says it is paused: it changes nothing and starts no sessions or runs until you resume it.
          </>
        )}
      </p>
      {asked && <Button size="xs" variant="ghost" disabled={busy} onClick={onDismiss}>Not now</Button>}
      <Button size="xs" variant="outline" disabled={busy} onClick={onResume}><Play /> Resume</Button>
    </div>
  );
}

/**
 * New chat, for a bot that works in more than one place (PRO-483): the chat is started in the place chosen, and is
 * given that place's notes, work items and cloud workspaces only.
 */
function NewChatIn({ bot, places, busy, onNewChat }: { bot: Bot; places: BotPlace[]; busy: boolean; onNewChat: (org?: string) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="xs" aria-label={`New chat with ${bot.name}`} disabled={busy} data-testid="bot-new-chat">
          <Plus />
          <span className="hidden sm:inline">New chat</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>New session, working in</DropdownMenuLabel>
        {places.map((place) => (
          <DropdownMenuItem key={place.key} onSelect={() => onNewChat(place.key)} data-testid="bot-new-chat-in">
            <span className="truncate" title={place.name}>{place.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const DRAWER_META: Record<InspectorDrawer, { title: string; width: string }> = {
  duties: { title: "Duties", width: "max-w-[60rem]" },
  role: { title: "Role and memory", width: "max-w-[58rem]" },
  brief: { title: "Team brief", width: "max-w-[46rem]" },
  settings: { title: "Settings", width: "max-w-[54rem]" },
};

function InspectorDrawerDialog({
  bot,
  bots,
  unreadable,
  drawer,
  onClose,
  onOpenSession,
}: {
  bot: Bot;
  bots: Bot[];
  unreadable: number;
  drawer: InspectorDrawer;
  onClose: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const meta = DRAWER_META[drawer];
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        placement="right"
        layout="pinned"
        width={meta.width}
        className="p-0"
        showClose={false}
        data-testid={`bot-drawer-${drawer}`}
      >
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-hairline px-5">
          <DialogTitle className="truncate text-sm font-semibold text-foreground">
            {bot.name} · {meta.title}
          </DialogTitle>
          <DialogDescription className="sr-only">{bot.name}'s {meta.title.toLowerCase()}</DialogDescription>
          <Button variant="ghost" size="icon-xs" aria-label={`Close ${meta.title}`} onClick={onClose} data-testid="bot-drawer-close">
            <X className="size-4" />
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto scrollbar-thin">
          {drawer === "duties" ? (
            <ErrorBoundary key={bot.id} label="the duties">
              <BotDuties key={bot.id} bot={bot} onOpenSession={onOpenSession} />
            </ErrorBoundary>
          ) : drawer === "role" ? (
            <ErrorBoundary key={bot.id} label="the role and memory">
              <BotRoleMemory bot={bot} bots={bots} unreadable={unreadable} />
            </ErrorBoundary>
          ) : drawer === "brief" ? (
            <ErrorBoundary label="the team brief">
              <TeamBriefEditor />
            </ErrorBoundary>
          ) : (
            <div className="px-6 py-4" data-testid="bot-view-settings">
              <ErrorBoundary key={bot.id} label="the settings">
                <BotSettings key={bot.id} bot={bot} />
              </ErrorBoundary>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
