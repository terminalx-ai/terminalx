import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeftRight,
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
import { Notice, StateWord } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { BotRoleMemory } from "@/components/bots/BotRoleMemory";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { HEADER_ICON_BUTTON } from "@/components/layout/HeaderChrome";
import { NavigationButtons } from "@/components/layout/NavigationButtons";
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
  botOf,
  botPlaces,
  botSessionSource,
  openHomeChat,
  startBotChat,
  type BotSessionSource,
} from "@/lib/botChats";
import { useSessionCheckins } from "@/lib/botCheckins";
import {
  entryAsks,
  needsYouCount,
  needsYouOf,
  needsYouTrouble,
  tookOpening,
  useBotItems,
  useNeedsYou,
  useNeedsYouError,
  useOpeningItem,
} from "@/lib/botItems";
import { heldLine, pausedBySentence, usePauseHeld, wasSentence } from "@/lib/botPause";
import { dismissResume, reloadBots, resumeBot, useBotStore } from "@/lib/bots";
import { clearBotInspectorRequest, showBotsTeam, useBotInspectorRequest, type BotInspectorTab } from "@/lib/botsPage";
import { runQuestionsIn } from "@/lib/botRuns";
import { cn } from "@/lib/cn";
import { appendToDraftAndFocus } from "@/lib/drafts";
import { restartRequired } from "@/lib/machines";
import { showBotPanel } from "@/lib/panelTab";
import { openBot, openTarget, selectSession, upsertSession, useSessionStore } from "@/lib/sessions";
import { checkForUpdate } from "@/lib/updates";
import type { Bot } from "@/types/bots";
import type { NeedsYouEntry } from "@/types/botItems";
import type { SessionEntry } from "@/types/session";
import { BotAvatar } from "./BotAvatar";
import { BotMascotAvatar } from "./BotMascotAvatar";
import { HandoffStrip, TeamBriefEditor } from "./BotHandoffs";
import { BotInspectorPanel, startedRows, type InspectorDrawer } from "./BotInspectorPanel";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { BotItemPage } from "./BotItemPage";
import { BotMenu } from "./BotMenu";
import { RunPlanCards } from "./BotRuns";
import { BotDetailSettings, type BotSettingsPart } from "@/components/settings/BotDetailSettings";
import { useItemAnswer, waited } from "./NeedsYou";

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

/** How long a read may take before the page says so and offers to ask again. */
const SLOW_MS = 8_000;

/** Whether `waiting` has gone on for long. A new `round` starts the wait over. */
function useSlow(waiting: boolean, round: number | string): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!waiting) return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, round]);
  return slow;
}

/** What failed, with the way to do it again when there is one. */
interface Failure { message: string; retry?: () => void }

/** The class of the main slot, as any session's view has it. */
const MAIN = "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip";

/**
 * One bot, on one of its chats. The chat is drawn by the ordinary session view, with its header, right panel, terminal
 * and shortcuts; the bot adds its name and New chat to that header, what needs the person above the chat, and the
 * panel's Bot tab. The sessions a bot started are not shown here: each opens as itself.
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
  const { chats } = useMemo(() => botChats(store.sessions, botId), [store.sessions, botId]);

  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<BotInspectorTab>("home");
  const [openItem, setOpenItem] = useState<number | null>(null);
  const [drawer, setDrawerState] = useState<{ which: InspectorDrawer; part: BotSettingsPart } | null>(null);
  const setDrawer = useCallback((which: InspectorDrawer | null, part: BotSettingsPart = null) => setDrawerState(which && { which, part }), []);
  const activeBotId = useRef(botId);
  activeBotId.current = botId;
  const shownChatId = useRef(chatId);
  shownChatId.current = chatId;

  useEffect(() => {
    setFailure(null);
    setBusy(false);
    setOpenItem(null);
    setDrawer(null);
    setPage("home");
  }, [botId, setDrawer]);

  // Something elsewhere asked for one of the bot's pages (the team page, Settings, the sidebar).
  const inspectorRequest = useBotInspectorRequest();
  useEffect(() => {
    if (!inspectorRequest || inspectorRequest.botId !== botId) return;
    showBotPanel();
    setPage(inspectorRequest.tab);
    if (inspectorRequest.subSection === "role" || inspectorRequest.subSection === "memory") setDrawer("role");
    else if (inspectorRequest.subSection === "settings") setDrawer("settings");
    else if (inspectorRequest.subSection === "brief") setDrawer("brief");
    else if (inspectorRequest.subSection === "duties") setDrawer("duties");
    clearBotInspectorRequest(inspectorRequest.seq);
  }, [inspectorRequest, botId, setDrawer]);

  // An item opened here stands over the chat, with the bot's work beside it once it is closed.
  const showItem = useCallback((number: number) => {
    showBotPanel();
    setPage("home");
    setOpenItem(number);
  }, []);
  const opening = useOpeningItem(botId);
  useEffect(() => {
    if (opening === null) return;
    showItem(opening);
    tookOpening();
  }, [opening, showItem]);

  const needs = useNeedsYou();
  const asking = needsYouCount(needs, botId);
  const askingEntries = useMemo(() => needsYouOf(needs, botId), [needs, botId]);
  const { list: botItems } = useBotItems(botId);
  const trouble = needsYouTrouble(needs, useNeedsYouError(), botId);

  // The home chat is made at hire; a bot hired before, or whose home chat was archived, gets one when it is opened.
  const hasHome = chats.some((chat) => chat.bot?.home);
  const [homeError, setHomeError] = useState<string | null>(null);
  const [homeRound, setHomeRound] = useState(0);
  const openHomeAgain = useCallback(() => setHomeRound((round) => round + 1), []);
  const botKnown = !!bot;
  useEffect(() => {
    setHomeError(null);
    if (!botKnown || hasHome) return;
    let live = true;
    openHomeChat(botId).then(
      (chat) => {
        if (!live) return;
        upsertSession(chat);
        // Nothing of the bot's was selected: this chat is, so the window's shortcuts act on it.
        if (shownChatId.current === null) openBot(botId);
      },
      (cause) => { if (live) setHomeError(errorMessage(cause)); },
    );
    return () => { live = false; };
  }, [botId, botKnown, hasHome, homeRound]);
  const homeSlow = useSlow(botKnown && !hasHome && homeError === null, `${botId}:${homeRound}`);

  // Any session of the bot's that was selected, one opened from the archive too.
  const open = (chatId ? store.sessions.find((chat) => chat.id === chatId && botOf(chat) === botId) : undefined) ?? chats[0] ?? null;
  const openId = open?.id ?? null;
  const sessionCheckins = useSessionCheckins(bot?.id ?? null, openId);
  const waitingOnCheckin = sessionCheckins.length > 0;

  const act = useCallback((action: () => Promise<unknown>) => {
    const forBot = activeBotId.current;
    const run = () => {
      setBusy(true);
      setFailure(null);
      action()
        .catch((cause) => { if (activeBotId.current === forBot) setFailure({ message: errorMessage(cause), retry: run }); })
        .finally(() => { if (activeBotId.current === forBot) setBusy(false); });
    };
    run();
  }, []);
  const newChat = useCallback((org?: string) => act(async () => {
    const chat = await startBotChat(botId, org);
    upsertSession(chat);
    selectSession(chat.id);
  }), [act, botId]);
  const openSession = useCallback((chat: SessionEntry) => selectSession(chat.id), []);
  const onMenuError = useCallback((message: string | null) => setFailure(message === null ? null : { message }), []);

  const all = bots.bots;
  const panelPage = useMemo(() => bot && (
    <ErrorBoundary label="the bot's page" resetKey={bot.id}>
      <BotInspectorPanel
        bot={bot}
        bots={all}
        tab={page}
        onTabChange={setPage}
        openSessionId={openId}
        onOpenSession={openSession}
        onNewChat={newChat}
        busy={busy}
        onOpenItem={setOpenItem}
        onOpenDrawer={setDrawer}
      />
    </ErrorBoundary>
  ), [bot, all, page, openId, openSession, newChat, busy, setDrawer]);

  if (!bot) return <NoBot sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} inset={titlebarInset} />;

  const harnessName = store.harnesses.find((harness) => harness.id === bot.harness)?.name ?? bot.harness;
  // A run plan drawn in this chat already asks its own question under the plan, and so does a question card of the tab
  // on screen, so the band leaves them out.
  const openTab = open?.activeTab ?? open?.tabs[0]?.id ?? null;
  const planned = open ? runQuestionsIn(botItems?.items ?? [], open.id, !!open.bot?.home, chats).map((item) => item.number) : [];
  const bandEntries = askingEntries.filter((entry) => (entry.kind === "item" ? !planned.includes(entry.item.number) : entry.sessionId !== openId || entry.tabId !== openTab));

  const pause = bot.paused && (
    <PausedBanner
      bot={bot}
      busy={busy}
      onResume={() => act(() => resumeBot(bot.id))}
      onDismiss={() => act(() => dismissResume(bot.id))}
    />
  );
  // One limit and one scroller for all that stands above the chat: each part with a limit of its own was cut to a strip
  // with no whole line in it in a small window or at a large zoom, and several together covered the message box. What is
  // left out is a composer whose controls wrap to two rows and the Latest button above it (15rem). The 6rem keep a first
  // part readable where that leaves nothing. With nothing to say it has no height and no line.
  const notices = (
    <div className="flex max-h-[max(6rem,min(55%,calc(100%-15rem)))] shrink-0 flex-col overflow-y-auto scrollbar-thin empty:hidden" data-testid="bot-notices">
      {failure && <FailureStrip failure={failure} onDismiss={() => setFailure(null)} onFailed={(message) => setFailure({ ...failure, message })} />}
      {open && homeError !== null && <FailureStrip failure={{ message: `The home chat could not be opened: ${homeError}`, retry: openHomeAgain }} />}
      {/* What waits for an answer first: in a small window the rest is scrolled to. */}
      {bot.resumeRequest && pause}
      {bandEntries.length > 0 && <NeedsYouTopBar bot={bot} entries={bandEntries} onInspectItem={showItem} />}
      {open && <ErrorBoundary label="the run's plan" resetKey={open.id}><RunPlanCards bot={bot} chatId={open.id} chats={chats} /></ErrorBoundary>}
      {!bot.resumeRequest && pause}
      {open && <ErrorBoundary label="the hand-offs" resetKey={open.id}><HandoffStrip bot={bot} chatId={open.id} /></ErrorBoundary>}
    </div>
  );
  const place = <BotPlaceName bot={bot} chat={open} onError={onMenuError} />;
  // Beside the chat's title, so it is that chat's: what the bot does elsewhere is on its row in the sidebar.
  const inChat = (says: (tab: SessionEntry["tabs"][number]) => boolean) => !!open?.tabs.some(says);
  const state = bot.paused ? <ChatState tone="neutral">Paused</ChatState>
    : inChat((tab) => tabNeedsPerson(tab)) ? <ChatState tone="attention">Waiting for you</ChatState>
      : inChat((tab) => tab.status === "in_progress" || goesOnByItself(tab)) ? <ChatState tone="working">Working</ChatState>
        : waitingOnCheckin ? <ChatState tone="neutral" testId="bot-header-waiting">Waiting</ChatState> : null;
  const actions = <NewChatButton bot={bot} busy={busy} onNewChat={newChat} />;

  return (
    <main className={MAIN} aria-label={`${bot.name}, ${bot.roleTitle}`}>
      {open ? (
        // Not drawn anew for another chat of the bot: the panel stays, and its page of the bot with it.
        <ErrorBoundary label="the chat" resetKey={open.id}>
          <SessionView
            session={open}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={onToggleSidebar}
            chrome={{
              noNewTab: true,
              emptyState: (
                <BotHomeEmptyState
                  bot={bot}
                  harnessName={harnessName}
                  yields={bandEntries.length > 0}
                  onStart={openTab && askingEntries.length === 0 ? (text) => appendToDraftAndFocus(openTab, text) : undefined}
                />
              ),
              bot: { place, state, actions, badge: <NeedsBadge asking={asking} trouble={trouble} />, notices, page: panelPage },
            }}
          />
        </ErrorBoundary>
      ) : (
        <>
          <TitleStrip sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} inset={titlebarInset}>
            <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1 text-body">{place}{state}</div>
            {actions}
          </TitleStrip>
          {notices}
          {homeError !== null ? (
            <PageNotice tone="failed" title="The home chat could not be opened">
              <MachineHostError error={homeError} onRestarted={openHomeAgain} onFailed={setHomeError} />
              <p className="mt-1">Nothing is lost. Try again, or start a new chat with {bot.name}.</p>
              <PageActions>
                <Button size="sm" variant="secondary" onClick={openHomeAgain} data-testid="bot-home-retry">Try again</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => newChat()}>New chat</Button>
              </PageActions>
            </PageNotice>
          ) : homeSlow ? (
            <PageNotice title="Opening the home chat takes longer than usual">
              <p>TerminalX is still working on it. You can ask again, or start a new chat with {bot.name}.</p>
              <PageActions>
                <Button size="sm" variant="secondary" onClick={openHomeAgain} data-testid="bot-home-retry">Try again</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => newChat()}>New chat</Button>
              </PageActions>
            </PageNotice>
          ) : (
            <Waiting>Opening the home chat…</Waiting>
          )}
          {/* With no chat there is no panel beside it: the bot's work and setup are reached here all the same. */}
          {(homeError !== null || homeSlow) && <div className="@container min-h-0 w-full max-w-xl flex-1 border-t border-hairline">{panelPage}</div>}
        </>
      )}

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

      {/* What the Bot tab's rows open to read and change */}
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

/** The bot is not in the list: still being read, unreadable, or gone. Each says so, and what to do. */
function NoBot({ sidebarOpen, onToggleSidebar, inset }: { sidebarOpen: boolean; onToggleSidebar: () => void; inset: number }) {
  const bots = useBotStore();
  const privacy = useDataPrivacy();
  const [reading, setReading] = useState(false);
  const [round, setRound] = useState(0);
  const slow = useSlow(!bots.loaded, round);
  const again = () => {
    setReading(true);
    setRound((value) => value + 1);
    void reloadBots().finally(() => setReading(false));
  };
  const retry = <Button size="sm" variant="secondary" busy={reading} onClick={again} data-testid="bots-read-again">Try again</Button>;
  const team = <Button size="sm" variant="ghost" onClick={() => showBotsTeam()} data-testid="bot-all-bots">All bots</Button>;
  return (
    <main className={MAIN} aria-label="Bot">
      <TitleStrip sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} inset={inset} />
      {!bots.loaded && !slow ? <Waiting>Reading the bots…</Waiting>
        : !bots.loaded ? (
          <PageNotice title="Reading the bots takes longer than usual">
            <p>The background runtime may still be starting. The bots show here as soon as they are read.</p>
            <PageActions>{retry}</PageActions>
          </PageNotice>
        ) : bots.error ? (
          <PageNotice tone="failed" title="The bots cannot be read">
            <MachineHostError error={bots.error} onRestarted={again} />
            <PageActions>{retry}{team}</PageActions>
          </PageNotice>
        ) : bots.unreadable > 0 ? (
          <PageNotice tone="attention" title="This bot cannot be read by this version of TerminalX">
            <p>
              A newer TerminalX saved it. Nothing is lost: update the app to see it.
              {privacy.enabled && (privacy.error
                ? " TerminalX does not look for new versions until it can read whether data privacy mode is on."
                : ` Data privacy mode is on, so TerminalX does not look for new versions.${privacy.managed ? "" : " Turn it off under Settings → Account to check."}`)}
            </p>
            <PageActions><Button size="sm" variant="secondary" disabled={privacy.enabled} onClick={() => void checkForUpdate()} data-testid="bot-check-update">Check for updates</Button>{team}</PageActions>
          </PageNotice>
        ) : (
          <PageNotice title="This bot is no longer here">
            <p>Its chats are in the archive, where you can still read them.</p>
            <PageActions>{team}</PageActions>
          </PageNotice>
        )}
    </main>
  );
}

function Waiting({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="flex items-center gap-2 px-6 py-8 text-body text-muted-foreground">
      <ProcessingMark tone="current" decorative className="size-4" /> {children}
    </p>
  );
}

function PageNotice({ children, ...notice }: { tone?: "attention" | "failed"; title: string; children: ReactNode }) {
  return <Notice {...notice} className="m-4 max-w-xl">{children}</Notice>;
}

function PageActions({ children }: { children: ReactNode }) {
  return <div className="mt-3 flex flex-wrap items-center gap-1.5">{children}</div>;
}

/** Something the person asked for failed: why, and the way to ask again. */
function FailureStrip({ failure, onDismiss, onFailed }: { failure: Failure; onDismiss?: () => void; onFailed?: (message: string) => void }) {
  return (
    <div className="flex shrink-0 items-start gap-2 px-4 py-2" data-testid="bot-failure">
      <MachineHostError error={failure.message} onRestarted={() => (failure.retry ? failure.retry() : onDismiss?.())} onFailed={onFailed} className="min-w-0 flex-1 py-1 text-body break-words" />
      {failure.retry && !restartRequired(failure.message) && <Button size="xs" variant="secondary" onClick={failure.retry} data-testid="bot-failure-retry">Try again</Button>}
      {onDismiss && <Button size="icon-xs" variant="ghost" aria-label="Dismiss" onClick={onDismiss}><X /></Button>}
    </div>
  );
}

/**
 * The title row while there is no chat to draw one: the same height and places as a session's. It is there with nothing
 * in it too, since the window is dragged by it and, on Windows and Linux, closed from it.
 */
function TitleStrip({ sidebarOpen, onToggleSidebar, inset, children }: { sidebarOpen: boolean; onToggleSidebar: () => void; inset: number; children?: ReactNode }) {
  return (
    <header data-tauri-drag-region="deep" className="@container/session-header flex h-(--titlebar-h) shrink-0 items-center gap-1 px-2" style={{ paddingLeft: sidebarOpen ? 8 : unscaledTitlebarInset(inset) }}>
      {!sidebarOpen && <PanelToggleButton side="left" open={false} label="sidebar" shortcut="app.toggleSidebar" onToggle={onToggleSidebar} />}
      {!sidebarOpen && <NavigationButtons />}
      {children}
      <WindowControls />
    </header>
  );
}

/** The state after the chat's title. It gives way before the bot's name does: the sidebar's row says it as well. */
function ChatState({ tone, testId = "bot-header-state", children }: { tone: "neutral" | "attention" | "working"; testId?: string; children: ReactNode }) {
  return (
    <span className="ms-1 flex shrink-0 @max-[560px]/session-header:hidden" data-testid={testId}>
      <StateWord tone={tone} live={tone === "working"}>{children}</StateWord>
    </span>
  );
}

/**
 * Whose chat this is, where a session's header names its project. The name opens what can be done with the bot; ⋮ at
 * the right is the chat's own menu, as in any session. A chat that came from elsewhere says from where by its mark.
 */
function BotPlaceName({ bot, chat, onError }: { bot: Bot; chat: SessionEntry | null; onError: (error: string | null) => void }) {
  const source: BotSessionSource = chat ? botSessionSource(chat) : "home";
  const { label, icon: SourceIcon } = SOURCE_META[source];
  return (
    // As wide as the name needs, up to its share: the chat's title is what gets shorter beside it. Once only a few letters
    // of that are left (SessionView keeps them), the name gives way too, and in the tightest header its picture stands for it.
    <span className="flex max-w-[60%] min-w-16 shrink items-center gap-1.5 @max-[430px]/session-header:min-w-0 @max-[430px]/session-header:shrink-0" data-testid="bot-header">
      <BotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="xs" paused={!!bot.paused} className="size-5 shrink-0" />
      <BotMenu
        bot={bot}
        places
        onError={onError}
        onDeleted={() => showBotsTeam(true)}
        trigger={
          <button type="button" title={`More for ${bot.name}`} className="-mx-1 flex h-6 min-w-0 items-center gap-1 rounded-md px-1 text-muted-foreground outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 data-[state=open]:bg-surface-hover data-[state=open]:text-foreground" data-testid="bot-menu">
            <span className="truncate @max-[430px]/session-header:sr-only">{bot.name}</span>
            <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />
          </button>
        }
      />
      {chat && <span aria-hidden className="shrink-0 text-faint @max-[430px]/session-header:hidden">/</span>}
      {chat && source !== "home" && source !== "chat" && (
        <span role="img" aria-label={`From ${label}`} title={label} className="flex shrink-0 text-muted-foreground" data-testid="bot-header-source" data-source={source}><SourceIcon aria-hidden className="size-3.5" /></span>
      )}
    </span>
  );
}

/** What needs the person, where the panel that lists it is closed: pressed, it opens there. */
function NeedsBadge({ asking, trouble }: { asking: number; trouble: string | null }) {
  if (!trouble && asking === 0) return null;
  const label = trouble ? "Couldn't read what needs you" : `${asking} ${asking === 1 ? "needs" : "need"} you`;
  return (
    <WithTooltip label={label}>
      <button
        type="button"
        aria-label={label}
        onClick={showBotPanel}
        className={cn("h-5 min-w-5 shrink-0 rounded-full px-1.5 text-body font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/50", trouble ? "bg-destructive/15 text-destructive" : "bg-warning/15 text-warning")}
        data-testid={trouble ? "bot-inspector-count-error" : "bot-inspector-count"}
      >
        {trouble ? "!" : asking}
      </button>
    </WithTooltip>
  );
}

const STARTERS = ["What can you do for me here?", "Look around and tell me what needs doing", "Every weekday at 9, send me a short status"];

/**
 * A chat with nothing in it yet: whose it is and something to begin with. A starter is put in the message box, not
 * sent, so it can be changed first. Short on purpose: the chat gives it little height in a small window, and none when
 * something above the chat already waits for the person (`yields`).
 */
function BotHomeEmptyState({ bot, harnessName, yields, onStart }: { bot: Bot; harnessName: string; yields: boolean; onStart?: (text: string) => void }) {
  return (
    <div className={cn("flex w-full max-w-md flex-col items-center px-4 text-center", yields && "[@media(max-height:600px)]:hidden")} data-testid="bot-home-empty-state">
      <BotMascotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="lg" className="mb-3 rounded-2xl [@media(max-height:600px)]:hidden" />
      <h2 className="text-heading font-medium text-foreground">Tell {bot.name} what you need</h2>
      <p className="mt-0.5 text-support text-muted-foreground">{bot.name.trim().toLowerCase() === bot.roleTitle.trim().toLowerCase() ? "" : `${bot.roleTitle}, `}running on {harnessName}. It remembers what you teach it.</p>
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
}: {
  bot: Bot;
  entries: NeedsYouEntry[];
  onInspectItem: (number: number) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [all, setAll] = useState(false);
  const first = entries[0];
  if (!first) return null;

  const renderEntryRow = (entry: NeedsYouEntry, isLead: boolean) => {
    if (entry.kind !== "item") {
      // Answered in its session, on the tab that asks: this line can be cut, and a permission is given on the whole command.
      const prompt = entryAsks(entry, bot.name);
      return (
        <div key={entry.requestId} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 flex-1 basis-40 truncate text-body text-foreground" title={prompt}>{prompt}</span>
          <span className="shrink-0 text-support text-faint">{waited(entry.at)}</span>
          <Button size="xs" variant={isLead ? "accent" : "secondary"} onClick={() => openTarget({ sessionId: entry.sessionId, tabId: entry.tabId })}>Answer</Button>
        </div>
      );
    }
    const { item } = entry;
    const question = item.question;
    const rec = question?.recommended;
    const recLabel = rec != null ? question?.answers[rec] : undefined;
    const key = `item-${item.number}`;
    return (
      <div key={key} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span data-bot-question-text className="line-clamp-2 min-w-0 flex-1 basis-40 text-body text-foreground" title={`#${item.number} ${item.title}`}>{question?.text ?? item.title}</span>
        {question && <span className="shrink-0 text-support text-faint">{waited(question.asked)}</span>}
        {recLabel && rec != null && <QuickAnswer bot={bot} item={item} index={rec} label={recLabel} lead={isLead} onInspectItem={onInspectItem} />}
        <Button size="xs" variant="ghost" onClick={() => onInspectItem(item.number)} aria-label={`Open #${item.number} ${item.title}`} data-testid="bot-needs-you-inspect">Open</Button>
      </div>
    );
  };

  return (
    <div
      role="region"
      aria-label="Needs you"
      data-testid="bot-needs-you-bar"
      // Its height is the band's around it, where everything above the chat scrolls as one.
      className="@container/needs-you flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-2"
    >
      <div className={cn("flex min-w-0 items-center gap-2", collapsed ? "flex-nowrap" : "flex-wrap @min-[30rem]/needs-you:flex-nowrap")}>
        {/* Disclosure trigger comes first in DOM so keyboard Tab order matches visual order at every width. */}
        <button
          type="button"
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 rounded-md py-0.5 text-left outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/50",
            !collapsed && "w-full justify-between @min-[30rem]/needs-you:w-auto",
          )}
          aria-expanded={!collapsed}
          aria-label={collapsed ? "Show what needs you" : "Fold what needs you"}
          onClick={() => setCollapsed((v) => !v)}
          data-testid="bot-needs-you-collapse"
        >
          <StateWord tone="attention" className="font-medium">{entries.length === 1 ? "Needs you" : `${entries.length} need you`}</StateWord>
          {collapsed ? <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /> : <ChevronUp className="size-3.5 shrink-0 text-muted-foreground" />}
        </button>
        {collapsed ? (
          <span className="min-w-0 flex-1 truncate text-support text-muted-foreground">
            {entryAsks(first, bot.name)}
          </span>
        ) : (
          <div className="min-w-0 basis-full @min-[30rem]/needs-you:flex-1 @min-[30rem]/needs-you:basis-auto">{renderEntryRow(first, true)}</div>
        )}
      </div>
      {!collapsed && entries.length > 1 && (
        <div className="flex flex-col gap-2">
          {entries.slice(1, all ? undefined : 3).map((entry) => (
            <div key={entry.kind === "item" ? `extra-item-${entry.item.number}` : `extra-${entry.requestId}`} className="border-t border-hairline pt-2">
              {renderEntryRow(entry, false)}
            </div>
          ))}
          {entries.length > 3 && (
            <Button size="xs" variant="ghost" className="w-fit" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${entries.length - 3} more`}</Button>
          )}
        </div>
      )}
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
  const was = wasSentence(bot, held);
  const holding = heldLine(bot, held);
  return (
    <div
      role="status"
      className={cn(
        "flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline px-4 py-2",
      )}
    >
      <Pause className={cn("size-4 shrink-0", asked ? "text-warning" : "text-muted-foreground")} />
      <p className="min-w-0 flex-1 basis-60 text-support text-muted-foreground">
        {asked ? (
          <>
            <span className="font-medium text-foreground">Resume {bot.name}?</span> The terminalx command line asked to resume it. Only you can, here.
          </>
        ) : (
          <>
            <span className="font-medium text-foreground">Paused.</span> <span data-testid="bot-paused-by">{by}</span>
            {was && ` ${was}`}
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
 * New chat. For a bot that works in more than one place (PRO-483) it asks which: the chat is given that place's notes,
 * work items and cloud workspaces only.
 */
function NewChatButton({ bot, busy, onNewChat }: { bot: Bot; busy: boolean; onNewChat: (org?: string) => void }) {
  const { status } = useAccount();
  const places = botPlaces(bot, namedOrganizations(status));
  const label = `New chat with ${bot.name}`;
  if (places.length < 2) {
    return (
      <WithTooltip label="New chat">
        <Button size="icon-sm" variant="ghost" className={HEADER_ICON_BUTTON} disabled={busy} onClick={() => onNewChat()} aria-label={label} data-testid="bot-new-chat"><MessageSquarePlus /></Button>
      </WithTooltip>
    );
  }
  return (
    <DropdownMenu>
      <WithTooltip label="New chat">
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" className={HEADER_ICON_BUTTON} disabled={busy} aria-label={label} data-testid="bot-new-chat"><MessageSquarePlus /></Button>
        </DropdownMenuTrigger>
      </WithTooltip>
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
          <DialogTitle className="truncate text-heading text-foreground">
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

function QuickAnswer({ bot, item, index, label, lead, onInspectItem }: { bot: Bot; item: Extract<NeedsYouEntry, { kind: "item" }>["item"]; index: number; label: string; lead: boolean; onInspectItem: (number: number) => void }) {
  const { busy, blocked, error, sendReply } = useItemAnswer(bot, item);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  return (
    <>
      <Button
        size="xs"
        variant={lead ? "accent" : "secondary"}
        busy={busy}
        disabled={busy || blocked}
        onClick={(event) => {
          // Never submit a blind one-click answer when the question or option label was visually truncated.
          const row = event.currentTarget.parentElement;
          const questionEl = row?.querySelector<HTMLElement>("[data-bot-question-text]");
          const labelEl = labelRef.current;
          const truncated = Boolean(
            (questionEl && (questionEl.scrollHeight > questionEl.clientHeight + 1 || questionEl.scrollWidth > questionEl.clientWidth + 1))
            || (labelEl && labelEl.scrollWidth > labelEl.clientWidth + 1),
          );
          if (truncated) {
            onInspectItem(item.number);
            return;
          }
          void sendReply({ answer: index });
        }}
        data-testid="bot-needs-you-quick-answer"
      >
        <span ref={labelRef} className="max-w-44 truncate">{label}</span>
      </Button>
      {error && <p role="alert" className="w-full text-body text-destructive">{error}</p>}
    </>
  );
}
