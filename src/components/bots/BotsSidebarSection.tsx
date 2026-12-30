import { useMemo, useState, useSyncExternalStore } from "react";
import {
  ArrowRightLeft,
  CalendarClock,
  ChevronDown,
  CircleAlert,
  Github,
  Home,
  LogoLinear,
  LogoSlack,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RotateCw,
  Send,
  Settings,
  Users,
  PanelsTopLeft,
} from "@/icons";
import { ProcessingMark, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import {
  AsyncContextMenu,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/menu";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { ListSection, RowContextMenu } from "@/components/layout/SessionSidebar";
import { useFold } from "@/components/layout/useFold";
import { errorMessage } from "@/lib/api";
import {
  allBotSessions,
  botDoing,
  botSessionSource,
  startBotChat,
  type BotSessionSource,
} from "@/lib/botChats";
import { needsYouCount, needsYouTrouble, useNeedsYou, useNeedsYouError } from "@/lib/botItems";
import { pausedStatus, usePauseHeld } from "@/lib/botPause";
import { pauseBot, reloadBots, resumeBot, useBotStore } from "@/lib/bots";
import { openBotInspector, openNewBotModal, showBotsTeam } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { openRenameSession } from "@/lib/dialogs";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { openBot, selectSession, upsertSession, useSessionStore } from "@/lib/sessions";
import { useSessionPipelines } from "@/lib/issuePipeline";
import { sidebarStatusOf, type SidebarStatusGroup } from "@/lib/sidebarView";
import { relativeTime } from "@/lib/time";
import type { Bot } from "@/types/bots";
import type { SessionEntry } from "@/types/session";
import { BotAvatar } from "./BotAvatar";
import { botChatTitle } from "./BotChatRow";
import { runsOnLabel, statusLine } from "./botLabels";

/** What the sidebar says with no bots (SuperDesign 45.01). */
export const NO_BOTS_TEXT = "No bots yet.";

const BOTS_SIDEBAR_SKIPPED_KEY = "terminalx.bots.sidebarSkipped.v1";
const skipListeners = new Set<() => void>();

function readSkipped(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    return window.localStorage.getItem(BOTS_SIDEBAR_SKIPPED_KEY) === "true";
  } catch {
    return false;
  }
}

let sidebarSkipped = readSkipped();

function subscribeSkipped(listener: () => void) {
  skipListeners.add(listener);
  return () => {
    skipListeners.delete(listener);
  };
}

export function setBotsSidebarSkipped(skipped: boolean): void {
  sidebarSkipped = skipped;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      if (skipped) window.localStorage.setItem(BOTS_SIDEBAR_SKIPPED_KEY, "true");
      else window.localStorage.removeItem(BOTS_SIDEBAR_SKIPPED_KEY);
    }
  } catch {
    // Ignore storage errors in restricted environments.
  }
  for (const listener of [...skipListeners]) listener();
}

export function useBotsSidebarSkipped(): boolean {
  return useSyncExternalStore(subscribeSkipped, () => sidebarSkipped, () => sidebarSkipped);
}

export function resetBotsSidebarSkipForTests(): void {
  sidebarSkipped = false;
  skipListeners.clear();
}

/** "2 bots were saved by a newer TerminalX …": records exist that this build cannot show. */
export function unreadableText(count: number): string {
  return `${count === 1 ? "1 bot was" : `${count} bots were`} saved by a newer TerminalX and can't be shown here. Update the app to see ${count === 1 ? "it" : "them"}.`;
}

const BOT_SOURCE_META: Record<BotSessionSource, { label: string; Icon: typeof Home }> = {
  home: { label: "Home", Icon: Home },
  slack: { label: "Slack", Icon: LogoSlack },
  telegram: { label: "Telegram", Icon: Send },
  github: { label: "GitHub", Icon: Github },
  linear: { label: "Linear", Icon: LogoLinear },
  duty: { label: "Duty", Icon: CalendarClock },
  handoff: { label: "Hand-off", Icon: ArrowRightLeft },
  chat: { label: "Chat", Icon: MessageSquare },
};

/** Human-readable source micro-label for a bot session. */
export function botSourceLabel(source: BotSessionSource): string {
  return BOT_SOURCE_META[source].label;
}

/** Source app micro-icon for a bot session in BotsSidebarSection. */
export function BotSourceIcon({ source, className }: { source: BotSessionSource; className?: string }) {
  const { Icon } = BOT_SOURCE_META[source];
  return <Icon aria-hidden className={cn("size-3 shrink-0", className)} />;
}

/**
 * The sidebar's Bots section (SuperDesign 45.01 / 45.05): each bot renders as an expandable parent
 * group matching Projects' grammar, with its active sessions indented beneath a subtle tree line.
 * Hidden while Settings → Bots is off.
 */
export function BotsSidebarSection() {
  const on = useExperimentalSettings()?.bots === true;
  const skipped = useBotsSidebarSkipped();
  const store = useBotStore();
  if (!on) return null;
  if (skipped && store.bots.length === 0) return null;
  return <BotsList />;
}

function BotsList() {
  const store = useBotStore();
  const count = store.bots.length + store.unreadable;
  return (
    <ListSection
      id="bots"
      label="Bots"
      mark={<Users className="size-3.5 shrink-0 text-muted-foreground" />}
      note={count > 0 ? String(count) : undefined}
      data-testid="bots-sidebar-section"
      // Shown even while the section is folded: they say the list is not the whole team.
      notes={
        <>
          {store.error && (
            <p role="alert" className="flex items-center gap-1 px-2.5 py-1 text-xs text-destructive" title={store.error}>
              <span className="min-w-0 flex-1">Couldn't read the bots: {store.error}</span>
              <WithTooltip label="Read the bots again">
                <Button variant="ghost" size="icon-xs" aria-label="Read the bots again" onClick={() => void reloadBots()}>
                  <RotateCw />
                </Button>
              </WithTooltip>
            </p>
          )}
          {store.unreadable > 0 && (
            <p className="px-2.5 py-1 text-xs text-warning" data-testid="bots-sidebar-unreadable">
              {unreadableText(store.unreadable)}
            </p>
          )}
        </>
      }
      actions={<>
        <WithTooltip label="All bots">
          <Button variant="ghost" size="icon-xs" aria-label="All bots" className="text-faint" onClick={() => showBotsTeam()} data-testid="bots-sidebar-open">
            <PanelsTopLeft />
          </Button>
        </WithTooltip>
        <WithTooltip label="New bot">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="New bot"
            className="text-faint"
            onClick={() => openNewBotModal()}
            data-testid="bots-sidebar-hire"
          >
            <Plus />
          </Button>
        </WithTooltip>
      </>}
    >
      {store.loaded && !store.error && store.bots.length === 0 && store.unreadable === 0 && (
        <div
          className="flex flex-col gap-1.5 rounded-lg px-2 py-1.5 text-xs text-faint"
          data-testid="bots-sidebar-empty"
        >
          <span className="sr-only">{NO_BOTS_TEXT}</span>
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="xs"
              onClick={() => openNewBotModal()}
              data-testid="bots-sidebar-empty-hire"
              className="h-7 flex-1 justify-start gap-1.5 rounded-lg border border-hairline bg-card/60 px-2.5 text-xs font-medium text-foreground hover:border-hairline-strong hover:bg-card"
            >
              <Plus className="size-3.5 shrink-0" />
              <span>New bot</span>
            </Button>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setBotsSidebarSkipped(true)}
              data-testid="bots-sidebar-skip"
              className="h-7 shrink-0 rounded-lg px-2 text-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              Skip
            </Button>
          </div>
        </div>
      )}
      {store.bots.length > 0 && (
        <ul className="flex flex-col gap-0.5" aria-label="Bots">
          {store.bots.map((bot) => (
            <BotGroup key={bot.id} bot={bot} />
          ))}
        </ul>
      )}
    </ListSection>
  );
}

/** An expandable Bot parent group with its indented live sessions underneath (SuperDesign 45.01 / 45.05). */
function BotGroup({ bot }: { bot: Bot }) {
  const store = useSessionStore();
  const needs = useNeedsYou();
  const asking = needsYouCount(needs, bot.id);
  const trouble = needsYouTrouble(needs, useNeedsYouError(), bot.id);
  const botSessions = useMemo(() => allBotSessions(store.sessions, bot.id), [store.sessions, bot.id]);
  const liveFacts = useSessionRowFacts(botSessions);
  const pipelines = useSessionPipelines();

  const hasActiveSession =
    asking > 0 ||
    botSessions.some((session) => {
      const state = sidebarStatusOf(session, liveFacts[session.id], pipelines.get(session.id));
      return state === "needs_attention" || state === "running";
    });
  const selectedChildId = botSessions.find((session) => session.id === store.selectedSessionId)?.id ?? null;
  const botViewSelected = store.view === "bot" && store.selectedBotId === bot.id;
  const holdsSelected = selectedChildId !== null || botViewSelected;

  const [expanded, toggleFold] = useFold(`bot:${bot.id}`, hasActiveSession || holdsSelected);
  const parentCurrent = botViewSelected && !selectedChildId;
  const parentSelected = parentCurrent || (!expanded && selectedChildId !== null);

  const place = runsOnLabel(bot.runsOn);
  const held = usePauseHeld();
  const doing = bot.paused ? null : botDoing(store.sessions, bot.id);
  const status = bot.paused ? pausedStatus(bot, held) : statusLine(bot, doing);

  const [busy, setBusy] = useState(false);
  const [startingChat, setStartingChat] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const togglePause = () => {
    setBusy(true);
    setError(null);
    (bot.paused ? resumeBot(bot.id) : pauseBot(bot.id))
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setBusy(false));
  };

  const handleNewChat = () => {
    setStartingChat(true);
    setError(null);
    void startBotChat(bot.id)
      .then((chat) => {
        if (chat?.id) {
          upsertSession(chat);
          selectSession(chat.id);
        }
      })
      .catch((cause) => setError(errorMessage(cause)))
      .finally(() => setStartingChat(false));
  };

  // Keep expanded quiet rows single-line like Projects; show live status visibly when paused or collapsed/empty.
  const showStatusLine = !!bot.paused || (!!doing && (!expanded || botSessions.length === 0));

  return (
    <li role="group" aria-label={bot.name} data-bot-group={bot.id} className="mb-1 last:mb-0">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            data-row-selected={parentSelected ? "true" : undefined}
            className={cn(
              actionRow,
              "relative flex min-h-8 items-center gap-1 rounded-lg pl-1 pr-1 py-0.5 transition-colors duration-150 hover:bg-surface-hover",
              parentSelected && "bg-selected ring-1 ring-inset ring-hairline",
            )}
          >
            <button
              type="button"
              onClick={toggleFold}
              aria-expanded={expanded}
              aria-label={expanded ? `Collapse ${bot.name}` : `Expand ${bot.name}`}
              data-testid="bot-fold"
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-faint outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            >
              <ChevronDown className={cn("size-3 transition-transform duration-150", !expanded && "-rotate-90")} />
            </button>

            <button
              type="button"
              data-row-trigger
              onClick={() => openBot(bot.id)}
              aria-current={parentCurrent ? "page" : undefined}
              aria-label={`${bot.name}, ${bot.roleTitle}, ${status}${asking ? `, ${asking} need${asking === 1 ? "s" : ""} you` : ""}, runs on ${place}`}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-sm py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
              data-testid="bot-row"
              data-bot={bot.id}
            >
              <BotAvatar
                botId={bot.id}
                roleTemplateId={bot.roleTemplateId}
                size="xs"
                paused={!!bot.paused}
                className="size-5 rounded-md"
              />
              <span className="flex min-w-0 flex-1 flex-col">
                {(() => {
                  const showRole = !!bot.roleTitle.trim() && bot.name.trim().toLowerCase() !== bot.roleTitle.trim().toLowerCase();
                  return (
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      <span
                        className={cn(
                          "min-w-0 truncate text-sm font-normal transition-colors",
                          showRole ? "max-w-[65%] shrink-0" : "flex-1",
                          parentSelected ? "text-foreground" : "text-foreground/90 group-hover/row:text-foreground",
                        )}
                      >
                        {bot.name}
                      </span>
                      {showRole && <span className="min-w-0 truncate text-xs text-faint">{bot.roleTitle}</span>}
                    </span>
                  );
                })()}
                <span
                  className={cn(
                    showStatusLine ? "truncate text-xs leading-tight" : "sr-only",
                    bot.paused
                      ? "text-warning"
                      : doing?.state === "waiting"
                        ? "text-warning"
                        : doing
                          ? "text-muted-foreground"
                          : "text-faint",
                  )}
                  title={doing || bot.paused ? status : undefined}
                  data-testid="bot-row-status"
                  data-doing={bot.paused ? "paused" : doing?.state ?? "quiet"}
                >
                  {status}
                </span>
              </span>
            </button>

            {trouble ? (
              <span
                className={cn("shrink-0 pr-1 text-xs font-medium text-destructive", yieldsToRowActions)}
                title={`Couldn't read what needs you: ${trouble}`}
                data-testid="bot-row-needs-you-error"
              >
                !
              </span>
            ) : asking > 0 ? (
              <span
                className={cn(
                  "inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-warning/15 px-1.5 font-mono text-xs font-medium tabular-nums text-warning",
                  yieldsToRowActions,
                )}
                title={`${asking} need${asking === 1 ? "s" : ""} you`}
                data-testid="bot-row-needs-you"
              >
                {asking}
              </span>
            ) : bot.paused ? (
              <span
                aria-hidden
                title={status}
                className={cn("inline-flex shrink-0 items-center pr-1 text-warning", yieldsToRowActions)}
                data-testid="bot-row-paused-mark"
              >
                <Pause className="size-3" />
              </span>
            ) : doing ? (
              <span
                aria-hidden
                title={status}
                className={cn("mr-1 inline-flex shrink-0 items-center", yieldsToRowActions)}
              >
                {doing.state === "waiting" ? (
                  <span className="size-1.5 rounded-full bg-warning" />
                ) : (
                  <ProcessingMark state="working" tone="info" decorative className="size-3" />
                )}
              </span>
            ) : null}

            <RowActions>
              <WithTooltip label={`New chat with ${bot.name}`}>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`New chat with ${bot.name}`}
                  data-testid="bot-row-new-chat"
                  disabled={startingChat}
                  onClick={handleNewChat}
                >
                  <Plus />
                </Button>
              </WithTooltip>
            </RowActions>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52" data-testid="bot-row-menu">
          <ContextMenuItem onSelect={() => openBot(bot.id)}>
            <MessageSquare /> Open {bot.name}
          </ContextMenuItem>
          <ContextMenuItem disabled={startingChat} onSelect={handleNewChat} data-testid="bot-row-menu-new-chat">
            <Plus /> New chat
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={busy} onSelect={togglePause} data-testid="bot-row-pause">
            {bot.paused ? (
              <>
                <Play /> Resume {bot.name}
              </>
            ) : (
              <>
                <Pause /> Pause {bot.name}
              </>
            )}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => openBotInspector(bot.id, "setup")} data-testid="bot-row-setup">
            <Settings /> Setup
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {error && (
        <p role="alert" className="px-2.5 py-1 text-xs text-destructive" data-testid="bot-row-pause-error">
          {error}
        </p>
      )}

      {expanded && botSessions.length > 0 && (
        <ul
          aria-label={`${bot.name} sessions`}
          data-testid="bot-sessions"
          className="ml-3.5 mt-0.5 flex flex-col gap-0.5 border-l border-hairline pl-2"
        >
          {botSessions.map((session) => (
            <BotSessionRow
              key={session.id}
              session={session}
              status={sidebarStatusOf(session, liveFacts[session.id], pipelines.get(session.id))}
              selected={store.selectedSessionId === session.id}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function BotSessionStatusIcon({ status }: { status: SidebarStatusGroup }) {
  switch (status) {
    case "needs_attention":
      return <CircleAlert aria-label="Needs attention" className="size-3.5 shrink-0 text-warning" />;
    case "running":
      return <WorkingIndicator label="Running" className="text-info" />;
    case "unread":
      return (
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          <span role="img" aria-label="Unread" className="size-1.5 rounded-full bg-info" />
        </span>
      );
    default:
      return (
        <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center">
          <span className="size-1.5 rounded-full bg-faint/55" />
        </span>
      );
  }
}

function BotSessionRow({
  session,
  status,
  selected,
}: {
  session: SessionEntry;
  status: SidebarStatusGroup;
  selected: boolean;
}) {
  const home = !!session.bot?.home;
  const title = botChatTitle(session, home);
  const source = botSessionSource(session);
  const sourceLabel = botSourceLabel(source);
  const channelDetail = session.botChannel?.label ? `${sourceLabel} · ${session.botChannel.label}` : sourceLabel;
  const age = relativeTime(session.modified || session.created);

  return (
    <li>
      <AsyncContextMenu>
        <ContextMenuTrigger asChild>
          <button
            type="button"
            data-row-trigger
            data-testid="bot-session-row"
            data-session={session.id}
            data-status={status}
            data-source={source}
            data-row-selected={selected ? "true" : undefined}
            aria-current={selected ? "true" : undefined}
            aria-label={`${title}, ${sourceLabel}`}
            title={`${title} · ${channelDetail}`}
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              selectSession(session.id);
            }}
            onDoubleClick={() => openRenameSession(session.id)}
            className={cn(
              "flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              selected ? "bg-selected text-foreground" : "text-foreground/85 hover:bg-surface-hover",
            )}
          >
            <span className="flex w-full min-w-0 items-center gap-1.5">
              <BotSessionStatusIcon status={status} />
              <span data-testid="bot-session-title" className="min-w-0 flex-1 truncate text-xs">
                {title}
              </span>
              <span data-testid="bot-session-time" className="shrink-0 font-mono text-xs tabular-nums text-faint">
                {age}
              </span>
            </span>
            <span
              data-testid="bot-session-source"
              data-source={source}
              className="flex w-full min-w-0 items-center gap-1 pl-5 text-xs text-faint"
            >
              <BotSourceIcon source={source} className="size-2.5 shrink-0" />
              <span className="min-w-0 truncate">{channelDetail}</span>
            </span>
          </button>
        </ContextMenuTrigger>
        <RowContextMenu
          session={session}
          branch={null}
          rename={() => openRenameSession(session.id)}
          standing={home}
        />
      </AsyncContextMenu>
    </li>
  );
}
