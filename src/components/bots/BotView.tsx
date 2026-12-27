import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Github,
  Hash,
  Home,
  MessageSquare,
  MessageSquarePlus,
  Pause,
  Play,
  Send,
  SquareKanban,
  X,
} from "@/icons";
import { BotDuties } from "@/components/bots/BotDuties";
import { StateWord } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { BotRoleMemory } from "@/components/bots/BotRoleMemory";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { WindowControls } from "@/components/layout/WindowControls";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { SessionView } from "@/components/session/SessionView";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { PanelToggleButton } from "@/components/ui/PanelToggleButton";
import { WithTooltip } from "@/components/ui/tooltip";
import { useAccount } from "@/lib/account";
import { namedOrganizations } from "@/lib/organizationName";
import { errorMessage } from "@/lib/api";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import {
  botChats,
  botDoing,
  botPlaces,
  botSessionSource,
  openHomeChat,
  startBotChat,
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
  useBotItems,
  useNeedsYou,
  useNeedsYouError,
  useOpeningItem,
} from "@/lib/botItems";
import { heldLine, pausedBySentence, usePauseHeld } from "@/lib/botPause";
import { dismissResume, resumeBot, useBotStore } from "@/lib/bots";
import { clearBotInspectorRequest, showBotsTeam, useBotInspectorRequest, type BotInspectorTab } from "@/lib/botsPage";
import { runQuestionsIn } from "@/lib/botRuns";
import { cn } from "@/lib/cn";
import { appendToDraftAndFocus } from "@/lib/drafts";
import { goBack, goForward, useNavigationHistory } from "@/lib/navigationHistory";
import { selectSession, upsertSession, useSessionStore } from "@/lib/sessions";
import type { Bot } from "@/types/bots";
import type { NeedsYouEntry } from "@/types/botItems";
import type { SessionEntry } from "@/types/session";
import { BotAvatar } from "./BotAvatar";
import { BotMascotAvatar } from "./BotMascotAvatar";
import { botChatTitle } from "./BotChatRow";
import { HandoffStrip, TeamBriefEditor } from "./BotHandoffs";
import { BotInspectorPanel, startedRows, type InspectorDrawer } from "./BotInspectorPanel";
import { BotItemPage } from "./BotItemPage";
import { BotMenu } from "./BotMenu";
import { RunPlanCards } from "./BotRuns";
import { BotDetailSettings, type BotSettingsPart } from "@/components/settings/BotDetailSettings";
import { waited } from "./NeedsYou";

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
 * One bot: its chat, and beside it what it works on, its chats, its apps and how it is set up. What needs the person is
 * asked once, in a band over the chat, where they would answer anyway.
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
  const [inspectorTab, setInspectorTab] = useState<BotInspectorTab>("home");
  const [openItem, setOpenItem] = useState<number | null>(null);
  const [drawer, setDrawerState] = useState<{ which: InspectorDrawer; part: BotSettingsPart } | null>(null);
  const setDrawer = (which: InspectorDrawer | null, part: BotSettingsPart = null) => setDrawerState(which && { which, part });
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
    setInspectorTab("home");
    setOpenItem(opening);
    tookOpening();
  }, [opening]);

  const needs = useNeedsYou();
  const asking = needsYouCount(needs, botId);
  const askingEntries = useMemo(() => needsYouOf(needs, botId), [needs, botId]);
  const { list: botItems } = useBotItems(botId);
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
  // A run plan drawn in this chat already asks its own question under the plan, so the band leaves it out.
  const planned = open ? runQuestionsIn(botItems?.items ?? [], open.id, !!open.bot?.home, chats).map((item) => item.number) : [];
  const bandEntries = askingEntries.filter((entry) => entry.kind !== "item" || !planned.includes(entry.item.number));
  const openTab = open?.activeTab ?? open?.tabs[0]?.id ?? null;

  return (
    <main className="@container/bot-chat flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-chat" aria-label={`${bot.name}, ${bot.roleTitle}`}>
      <BotHeader
        bot={bot}
        openSession={open}
        working={working}
        asking={asking}
        trouble={trouble}
        busy={busy}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={onToggleSidebar}
        titlebarInset={titlebarInset}
        inspectorOpen={inspectorOpen}
        onToggleInspector={() => setInspectorOpen((value) => !value)}
        onNewChat={newChat}
        onError={setError}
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
          {bandEntries.length > 0 && (
            <NeedsYouTopBar
              bot={bot}
              entries={bandEntries}
              onInspectItem={(number) => {
                setInspectorOpen(true);
                setInspectorTab("home");
                setOpenItem(number);
              }}
              onInspectWork={() => {
                setInspectorOpen(true);
                setInspectorTab("home");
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
                    hideHeader: true,
                    emptyState: (
                      <BotHomeEmptyState
                        bot={bot}
                        harnessName={harnessName}
                        onStart={openTab && askingEntries.length === 0 ? (text) => appendToDraftAndFocus(openTab, text) : undefined}
                      />
                    ),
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
            onNewChat={newChat}
            busy={busy}
            onOpenItem={(number) => setOpenItem(number)}
            onOpenDrawer={setDrawer}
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
          drawer={drawer.which}
          part={drawer.part}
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
      <PanelToggleButton side="left" open={false} label="sidebar" shortcut="app.toggleSidebar" onToggle={onToggleSidebar} />
      <WindowControls />
    </header>
  );
}

/**
 * One row: back, whose chat this is and which one, and how the bot stands; then a new chat, the bot's menu and the
 * panel, whose button counts what needs the person.
 */
function BotHeader({
  bot,
  openSession,
  working,
  asking,
  trouble,
  busy,
  sidebarOpen,
  onToggleSidebar,
  titlebarInset,
  inspectorOpen,
  onToggleInspector,
  onNewChat,
  onError,
}: {
  bot: Bot;
  openSession: SessionEntry | null;
  working: boolean;
  asking: number;
  trouble: string | null;
  busy: boolean;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  titlebarInset: number;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onNewChat: (org?: string) => void;
  onError: (error: string | null) => void;
}) {
  const { status } = useAccount();
  const { canGoBack, canGoForward } = useNavigationHistory();
  const places = botPlaces(bot, namedOrganizations(status));
  const isHome = !openSession || !!openSession.bot?.home;
  const sessionTitle = openSession ? botChatTitle(openSession, !!openSession.bot?.home) : "Home chat";
  const tabLabel = sessionTitle;
  const sourceKind: BotSessionSource = openSession ? botSessionSource(openSession) : "home";
  const sourceMeta = SOURCE_META[sourceKind];
  const SourceIcon = sourceMeta.icon;

  return (
    <header
      data-tauri-drag-region="deep"
      data-testid="bot-header"
      className="flex h-(--titlebar-h) shrink-0 items-center gap-2 border-b border-hairline bg-chat pr-2.5"
      style={{ paddingLeft: sidebarOpen ? 10 : unscaledTitlebarInset(titlebarInset) }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {!sidebarOpen && (
          // The sidebar's own header has its Hide; this Show is here only while the sidebar is closed.
          <PanelToggleButton side="left" open={false} compact label="sidebar" shortcut="app.toggleSidebar" className="shrink-0" onToggle={onToggleSidebar} />
        )}

        {/* Back & forward navigation arrows */}
        <div className="flex shrink-0 items-center gap-0.5">
          <WithTooltip label={canGoBack ? "Back" : "Back to Bots"}>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Bots"
              onClick={() => (canGoBack ? goBack() : showBotsTeam())}
              className="text-muted-foreground hover:text-foreground"
              data-testid="bot-back-team"
            >
              <ArrowLeft className="size-3.5" />
            </Button>
          </WithTooltip>
          <WithTooltip label="Forward">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Forward"
              disabled={!canGoForward}
              onClick={() => goForward()}
              className="text-muted-foreground hover:text-foreground disabled:opacity-35"
              data-testid="bot-nav-forward"
            >
              <ArrowRight className="size-3.5" />
            </Button>
          </WithTooltip>
        </div>

        <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="xs" paused={!!bot.paused} className="size-5" />
        <h1 className="min-w-0 shrink truncate text-sm font-medium text-foreground" title={bot.name}>{bot.name}</h1>
        {!isHome && (
          <span className="flex min-w-0 shrink-[2] items-center gap-1.5 text-xs text-muted-foreground" title={`${sourceMeta.label}: ${tabLabel}`}>
            <span aria-hidden className="text-faint">/</span>
            <SourceIcon aria-label={sourceMeta.label} className="size-3.5 shrink-0" data-testid="bot-header-source" data-source={sourceKind} />
            <span className="min-w-0 truncate" data-testid="bot-header-session">{tabLabel}</span>
          </span>
        )}
        {bot.paused ? <StateWord tone="neutral" className="ms-1 shrink-0">Paused</StateWord>
          : working ? <span className="ms-1 flex shrink-0" data-testid="bot-header-working"><StateWord tone="working" live>Working</StateWord></span> : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {places.length > 1 ? (
          <NewChatIn bot={bot} places={places} busy={busy} onNewChat={onNewChat} />
        ) : (
          <WithTooltip label="New chat">
            <Button size="icon-sm" variant="ghost" disabled={busy} onClick={() => onNewChat()} aria-label={`New chat with ${bot.name}`} data-testid="bot-new-chat"><MessageSquarePlus /></Button>
          </WithTooltip>
        )}
        <BotMenu bot={bot} onError={onError} onDeleted={() => showBotsTeam(true)} />

        <PanelToggleButton
          side="right"
          open={inspectorOpen}
          label="right panel"
          onToggle={onToggleInspector}
          data-testid="bot-inspector-toggle"
          badge={trouble ? (
            <span className="rounded-full bg-destructive/15 px-1 text-xs font-medium text-destructive" title={`Couldn't read what needs you: ${trouble}`} data-testid="bot-inspector-count-error">!</span>
          ) : asking > 0 ? (
            <span className="rounded-full bg-warning/15 px-1.5 text-xs font-medium tabular-nums text-warning" aria-label={`${asking} need you`} data-testid="bot-inspector-count">
              {asking}
            </span>
          ) : null}
        />

        {!sidebarOpen && <WindowControls />}
      </div>
    </header>
  );
}

const STARTERS = ["What can you do for me here?", "Look around and tell me what needs doing", "Every weekday at 9, send me a short status"];

/**
 * A chat with nothing in it yet: whose it is and something to begin with. A starter is put in the message box, not
 * sent, so it can be changed first. Short on purpose: the chat gives it little height in a small window.
 */
function BotHomeEmptyState({ bot, harnessName, onStart }: { bot: Bot; harnessName: string; onStart?: (text: string) => void }) {
  return (
    <div className="flex w-full max-w-md flex-col items-center px-4 text-center" data-testid="bot-home-empty-state">
      <BotMascotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="lg" className="mb-3 rounded-2xl [@media(max-height:600px)]:hidden" />
      <h2 className="text-base font-medium text-foreground">Tell {bot.name} what you need</h2>
      <p className="mt-0.5 text-xs text-muted-foreground">{bot.name.trim().toLowerCase() === bot.roleTitle.trim().toLowerCase() ? "" : `${bot.roleTitle}, `}running on {harnessName}. It remembers what you teach it.</p>
      {onStart && (
        <div className="mt-4 flex flex-wrap justify-center gap-1.5">
          {STARTERS.map((text) => <Button key={text} variant="secondary" size="sm" onClick={() => onStart(text)} data-testid="bot-starter">{text}</Button>)}
        </div>
      )}
    </div>
  );
}

/**
 * What needs the person, in a band over the chat: the question, the answer the bot recommends, and the item it is
 * about. It can be folded to one line while they read the chat first.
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
        <div key={entry.requestId} className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 basis-40 truncate text-sm text-foreground" title={prompt}>{prompt}</span>
          <span className="shrink-0 text-xs text-faint">{waited(entry.at)}</span>
          <Button size="xs" variant={isLead ? "accent" : "secondary"} onClick={() => onOpenSessionId(entry.sessionId)}>Open session</Button>
        </div>
      );
    }
    const { item } = entry;
    const question = item.question;
    const rec = question?.recommended;
    const recLabel = rec != null ? question?.answers[rec] : undefined;
    const key = `item-${item.number}`;
    return (
      <div key={key} className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="line-clamp-2 min-w-0 flex-1 basis-40 text-sm text-foreground" title={`#${item.number} ${item.title}`}>{question?.text ?? item.title}</span>
        {question && <span className="shrink-0 text-xs text-faint">{waited(question.asked)}</span>}
        {recLabel && (
          <Button
            size="xs"
            variant={isLead ? "accent" : "secondary"}
            busy={busyKey === key}
            onClick={() => answerRecommended(entry)}
            data-testid="bot-needs-you-quick-answer"
          >
            <span className="max-w-44 truncate">{recLabel}</span>
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={() => onInspectItem(item.number)} aria-label={`Open #${item.number} ${item.title}`} data-testid="bot-needs-you-inspect">Open</Button>
      </div>
    );
  };

  return (
    <div
      role="region"
      aria-label="Needs you"
      data-testid="bot-needs-you-bar"
      className="flex max-h-[45%] shrink-0 flex-col gap-1.5 overflow-y-auto border-b border-hairline px-4 py-2 scrollbar-thin"
    >
      <div className="flex min-w-0 items-start gap-2">
        <span className="shrink-0 py-1"><StateWord tone="attention" className="font-medium">{entries.length === 1 ? "Needs you" : `${entries.length} need you`}</StateWord></span>
        {collapsed ? (
          <span className="min-w-0 flex-1 truncate py-1 text-xs text-muted-foreground">
            {first.kind === "item" ? (first.item.question?.text ?? first.item.title) : (first.questions[0]?.question ?? "Waiting for your reply")}
          </span>
        ) : (
          <div className="min-w-0 flex-1">{renderEntryRow(first, true)}</div>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Show what needs you" : "Fold what needs you"}
          onClick={() => setCollapsed((v) => !v)}
          data-testid="bot-needs-you-collapse"
        >
          {collapsed ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
        </Button>
      </div>
      {!collapsed && entries.length > 1 && (
        <div className="flex flex-col gap-1.5">
          {entries.slice(1, 3).map((entry) => renderEntryRow(entry, false))}
          {entries.length > 3 && (
            <Button size="xs" variant="ghost" className="w-fit" onClick={onInspectWork}>Show {entries.length - 3} more</Button>
          )}
        </div>
      )}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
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
        "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline px-4 py-2",
      )}
    >
      <Pause className={cn("size-4 shrink-0", asked ? "text-warning" : "text-muted-foreground")} />
      <p className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">
        {asked ? (
          <>
            <span className="font-medium text-foreground">Resume {bot.name}?</span> The terminalx command line asked to resume it. Only you can, here.
          </>
        ) : (
          <>
            <span className="font-medium text-foreground">Paused.</span> <span data-testid="bot-paused-by">{by}</span>
            {was && was !== "was quiet" ? ` It ${was}.` : ""}
            {holding !== "Nothing held" ? <span data-testid="bot-paused-held"> {holding}.</span> : null} It still answers you here, but changes and starts nothing until you resume it.
          </>
        )}
      </p>
      {asked && <Button size="xs" variant="ghost" disabled={busy} onClick={onDismiss}>Not now</Button>}
      <Button size="xs" variant="secondary" disabled={busy} onClick={onResume}><Play /> Resume</Button>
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
        <Button variant="ghost" size="icon-sm" aria-label={`New chat with ${bot.name}`} disabled={busy} data-testid="bot-new-chat"><MessageSquarePlus /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>New chat, working in</DropdownMenuLabel>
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
  brief: { title: "Team brief", width: "max-w-[40rem]" },
  settings: { title: "Settings", width: "max-w-[42rem]" },
};

function InspectorDrawerDialog({
  bot,
  bots,
  unreadable,
  drawer,
  part,
  onClose,
  onOpenSession,
}: {
  bot: Bot;
  bots: Bot[];
  unreadable: number;
  drawer: InspectorDrawer;
  part: BotSettingsPart;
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
        <div className="flex h-11 shrink-0 items-center justify-between gap-2 px-5">
          <DialogTitle className="truncate text-sm font-medium text-foreground">
            {drawer === "brief" ? meta.title : `${bot.name} · ${meta.title}`}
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
              <TeamBriefEditor hideHeading />
            </ErrorBoundary>
          ) : (
            <div className="px-5 pt-1 pb-4" data-testid="bot-view-settings">
              <ErrorBoundary key={bot.id} label="the settings">
                <BotDetailSettings
                  key={bot.id}
                  bot={bot}
                  part={part}
                  onBack={onClose}
                />
              </ErrorBoundary>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
