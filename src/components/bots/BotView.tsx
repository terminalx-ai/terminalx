import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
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
import { ProcessingMark, WorkingIndicator } from "@/components/ui/StatusPinwheel";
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
  useNeedsYou,
  useNeedsYouError,
  useOpeningItem,
} from "@/lib/botItems";
import { heldLine, pausedBySentence, usePauseHeld } from "@/lib/botPause";
import { dismissResume, resumeBot, useBotStore } from "@/lib/bots";
import { clearBotInspectorRequest, showBotsTeam, useBotInspectorRequest, type BotInspectorTab } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { goBack, goForward, useNavigationHistory } from "@/lib/navigationHistory";
import { selectSession, upsertSession, useSessionStore } from "@/lib/sessions";
import type { Bot } from "@/types/bots";
import type { NeedsYouEntry } from "@/types/botItems";
import type { SessionEntry } from "@/types/session";
import { BotAvatar } from "./BotAvatar";
import { OrcaBotAvatar } from "./OrcaBotAvatar";
import { botChatTitle } from "./BotChatRow";
import { HandoffStrip, TeamBriefEditor } from "./BotHandoffs";
import { BotInspectorPanel, startedRows, type InspectorDrawer } from "./BotInspectorPanel";
import { BotItemPage } from "./BotItemPage";
import { BotMenu } from "./BotMenu";
import { RunPlanCards } from "./BotRuns";
import { OrcaBotDetailSettings } from "@/components/settings/OrcaBotDetailSettings";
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
  const [inspectorTab, setInspectorTab] = useState<BotInspectorTab>("home");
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
    setInspectorTab("home");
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
                        working={working}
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
            working={working}
            tab={inspectorTab}
            onTabChange={setInspectorTab}
            onClose={() => setInspectorOpen(false)}
            onDeleted={() => showBotsTeam(true)}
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
 * Orca-style single-row top header (`h-10`):
 * Left: sidebar toggle (when closed), `←` / `→` nav arrows, `[● avatar Home]` tab pill with hover info card, `+` new chat.
 * Right: right-panel toggle (with amber badge when `asking > 0`) and window controls (when sidebar closed).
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
}) {
  const { status } = useAccount();
  const { canGoBack, canGoForward } = useNavigationHistory();
  const [tabHoverOpen, setTabHoverOpen] = useState(false);
  const places = botPlaces(bot, status.state === "signed-in" ? (status.organizations ?? []) : []);
  const isHome = !openSession || !!openSession.bot?.home;
  const sessionTitle = openSession ? botChatTitle(openSession, !!openSession.bot?.home) : "Home chat";
  const tabLabel = isHome ? "Home" : sessionTitle;
  const sourceKind: BotSessionSource = openSession ? botSessionSource(openSession) : "home";
  const sourceMeta = SOURCE_META[sourceKind];
  const SourceIcon = sourceMeta.icon;
  const statusDotClass = bot.paused
    ? "bg-warning"
    : working
      ? "bg-info animate-pulse"
      : "bg-muted-foreground/75";

  return (
    <header
      data-tauri-drag-region="deep"
      data-testid="bot-header"
      className="flex h-10 shrink-0 items-center gap-2 border-b border-hairline bg-chat pr-2.5"
      style={{ paddingLeft: sidebarOpen ? 10 : unscaledTitlebarInset(titlebarInset) }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {!sidebarOpen && (
          <WithTooltip label="Show sidebar" shortcut="app.toggleSidebar">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Show sidebar"
              onClick={onToggleSidebar}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <PanelLeft className="size-3.5" />
            </Button>
          </WithTooltip>
        )}

        {/* Back & forward arrows matching Orca */}
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Bots"
            title={canGoBack ? "Back" : "Back to Bots"}
            onClick={() => (canGoBack ? goBack() : showBotsTeam())}
            className="text-muted-foreground hover:text-foreground"
            data-testid="bot-back-team"
          >
            <ArrowLeft className="size-3.5" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Forward"
            title="Forward"
            disabled={!canGoForward}
            onClick={() => goForward()}
            className="text-muted-foreground hover:text-foreground disabled:opacity-35"
            data-testid="bot-nav-forward"
          >
            <ArrowRight className="size-3.5" />
          </Button>
        </div>

        <h1 className="sr-only">{bot.name}</h1>

        {/* Orca-style [● avatar Home] tab pill with hover info card */}
        <div
          className="relative"
          onMouseEnter={() => setTabHoverOpen(true)}
          onMouseLeave={() => setTabHoverOpen(false)}
          onFocus={() => setTabHoverOpen(true)}
          onBlur={() => setTabHoverOpen(false)}
        >
          <button
            type="button"
            data-testid="bot-home-tab-pill"
            className="flex h-7 min-w-[112px] max-w-[240px] items-center gap-2 rounded-lg bg-veil-strong px-2.5 text-left transition-colors outline-none hover:bg-veil-strong/90 focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <span aria-hidden className={cn("size-2 shrink-0 rounded-full", statusDotClass)} />
            <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="xs" paused={!!bot.paused} />
            <span
              className="min-w-0 truncate text-xs font-medium text-foreground"
              data-testid="bot-header-session"
            >
              {tabLabel}
            </span>
            {sourceKind !== "home" && (
              <Chip className="shrink-0" data-testid="bot-header-source">
                <SourceIcon className="size-3" />
                <span>{sourceMeta.label}</span>
              </Chip>
            )}
            {working && !bot.paused && (
              <WorkingIndicator label="Working" data-testid="bot-header-working" />
            )}
          </button>

          {tabHoverOpen && (
            <div
              role="tooltip"
              data-testid="bot-home-tab-popover"
              className="pointer-events-none absolute top-full left-0 z-50 mt-1.5 w-[268px] rounded-xl border border-hairline-strong bg-popover p-3.5 text-left shadow-xl"
            >
              <p className="text-sm font-semibold text-foreground">{tabLabel}</p>
              <div className="mt-2.5 flex items-start gap-2">
                <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", statusDotClass)} />
                <div className="mt-0.5 shrink-0">
                  <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="xs" paused={!!bot.paused} />
                </div>
                <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
                  {isHome
                    ? "Home: the bot's main chat. Its memory, automations and requests from others land here."
                    : `${bot.name}'s ${sourceMeta.label.toLowerCase()} chat.`}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Inline '+' new chat button beside tab pill, matching Orca */}
        {places.length > 1 ? (
          <NewChatIn bot={bot} places={places} busy={busy} onNewChat={onNewChat} />
        ) : (
          <WithTooltip label={`New chat with ${bot.name}`}>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={busy}
              onClick={() => onNewChat()}
              aria-label={`New chat with ${bot.name}`}
              className="shrink-0 text-muted-foreground hover:text-foreground"
              data-testid="bot-new-chat"
            >
              <Plus className="size-3.5" />
            </Button>
          </WithTooltip>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {!inspectorOpen && <BotMenu bot={bot} onDeleted={() => showBotsTeam(true)} />}

        <WithTooltip label={inspectorOpen ? "Hide right panel" : "Show right panel"}>
          <Button
            size="xs"
            variant={inspectorOpen ? "secondary" : "ghost"}
            aria-pressed={inspectorOpen}
            aria-label="Inspector"
            onClick={onToggleInspector}
            data-testid="bot-inspector-toggle"
            className="gap-1"
          >
            <PanelRight className="size-3.5" />
            {trouble ? (
              <span className="rounded-full bg-destructive/15 px-1 text-2xs font-medium text-destructive" title={`Couldn't read what needs you: ${trouble}`} data-testid="bot-inspector-count-error">!</span>
            ) : asking > 0 ? (
              <span className="rounded-full bg-warning/15 px-1.5 text-2xs font-medium tabular-nums text-warning" aria-label={`${asking} need you`} data-testid="bot-inspector-count">
                {asking}
              </span>
            ) : null}
          </Button>
        </WithTooltip>

        {!sidebarOpen && <WindowControls />}
      </div>
    </header>
  );
}

/**
 * Orca-style centered empty state for a bot's chat before the first message:
 * illustrated character avatar, bot name, harness caption, and 3-step startup checklist card.
 */
function BotHomeEmptyState({ bot, harnessName, working }: { bot: Bot; harnessName: string; working: boolean }) {
  return (
    <div
      className="flex w-full max-w-[360px] flex-col items-center px-4 text-center"
      data-testid="bot-home-empty-state"
    >
      <OrcaBotAvatar
        botId={bot.id}
        roleTemplateId={bot.roleTemplateId}
        size="xl"
        className="size-[72px] rounded-2xl shadow-sm"
      />
      <h2 className="mt-4 text-lg font-semibold tracking-tight text-foreground">{bot.name}</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        Your new bot · runs your {harnessName}
      </p>

      <div className="mt-5 w-full rounded-xl border border-hairline bg-card/40 px-4 py-3.5 text-left">
        <ul className="flex flex-col gap-2.5 text-xs">
          <li className="flex items-center gap-2.5 text-foreground">
            <CheckCircle2 className="size-4 shrink-0 text-muted-foreground" />
            <span>Create bot</span>
          </li>
          <li className="flex items-center gap-2.5 text-foreground">
            <CheckCircle2 className="size-4 shrink-0 text-muted-foreground" />
            <span>Start {harnessName}</span>
          </li>
          <li className="flex items-center gap-2.5 text-foreground">
            {working ? (
              <ProcessingMark size="icon" tone="current" decorative className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <Circle className="size-4 shrink-0 text-muted-foreground/60" />
            )}
            <span>First message</span>
          </li>
        </ul>
      </div>
    </div>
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
                <OrcaBotDetailSettings
                  key={bot.id}
                  bot={bot}
                  onBack={onClose}
                  onOpenChat={() => onClose()}
                />
              </ErrorBoundary>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
