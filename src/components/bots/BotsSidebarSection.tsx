import { memo, useMemo, useState, useSyncExternalStore } from "react";
import { ChevronDown, EllipsisVertical, MessageSquare, PanelsTopLeft, Pause, Pin, Play, Plus, RotateCw, Settings, Users } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { useSidebarVisibility } from "@/components/layout/ProjectRail";
import { isFoldOpen } from "@/components/layout/useFold";
import { RowActions, actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { SIDEBAR_MENU_PLACEMENT } from "@/components/layout/sidebarMenu";
import { RunFamiliesContext, type RunFamilies } from "@/components/layout/RunRows";
import { ConversationRow, ListSection, markProjectRowsExpanded } from "@/components/layout/SessionSidebar";
import { errorMessage } from "@/lib/api";
import { startBotChat } from "@/lib/botChats";
import { refreshNeedsYou } from "@/lib/botItems";
import { pausedStatus, usePauseHeld } from "@/lib/botPause";
import { stopWord, useBotStops } from "@/lib/botStops";
import { pauseBot, reloadBots, resumeBot, useBotStore } from "@/lib/bots";
import { openBotInspector, openNewBotModal, showBotsTeam } from "@/lib/botsPage";
import { botFolderKey } from "@/lib/botFolders";
import { cn } from "@/lib/cn";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { openBot, selectSession, upsertSession } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";
import { BotAvatar } from "./BotAvatar";
import { BotFolderGroup, BotFolderScope, BotList, BotPlaceItems, useBotDrag } from "./BotFolders";
import { runsOnLabel, statusLine } from "./botLabels";
import { botGroupKey, botRunsKey, useBotSidebarGroups, type BotSidebarGroup } from "./botSidebarGroups";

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

/**
 * The sidebar's Bots section (SuperDesign 45.01 / 45.05): each bot renders as an expandable parent
 * group matching Projects' grammar, with its live chats indented beneath a subtle tree line.
 * Hidden while Settings → Bots is off. The sidebar hands in the `groups` it numbers its rows by, so the
 * two can never differ; drawn on its own, the section reads them itself.
 */
export function BotsSidebarSection({ groups }: { groups?: BotSidebarGroup[] }) {
  const on = useExperimentalSettings()?.bots === true;
  const skipped = useBotsSidebarSkipped();
  const store = useBotStore();
  if (!on) return null;
  if (skipped && store.bots.length === 0 && store.unreadable === 0 && !store.error) return null;
  return groups ? <BotsList groups={groups} /> : <OwnBotsList />;
}

function OwnBotsList() {
  return <BotsList groups={useBotSidebarGroups(useSidebarVisibility().showWorkerSessions)} />;
}

function BotsList({ groups }: { groups: BotSidebarGroup[] }) {
  const store = useBotStore();
  const { sidebarSections } = usePrefs();
  const count = store.bots.length + store.unreadable;
  const rows = (which: (group: BotSidebarGroup) => boolean) => groups.filter(which).map((group) => <BotGroup key={group.bot.id} group={group} />);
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
      {groups.length > 0 && (
        <BotFolderScope>
          <BotList>
            {rows((group) => group.bot.pinned === true)}
            {store.folders.map((folder) => {
              const inside = groups.filter((group) => group.folder?.id === folder.id);
              return <BotFolderGroup key={folder.id} folder={folder} groups={inside} open={inside[0]?.folderOpen ?? isFoldOpen(sidebarSections, botFolderKey(folder.id), true)}>{rows((group) => inside.includes(group))}</BotFolderGroup>;
            })}
            {rows((group) => !group.bot.pinned && !group.folder)}
          </BotList>
        </BotFolderScope>
      )}
    </ListSection>
  );
}

/** An expandable Bot parent group with its indented live chats underneath (SuperDesign 45.01 / 45.05). */
const BotGroup = memo(function BotGroup({ group }: { group: BotSidebarGroup }) {
  const { bot, chats, shown, quietRuns, quietRunsOpen, failedRuns, failed, working, waiting, workersOf, runs, open: expanded, started, doing, limit, asking, trouble, selectedId, pageOpen } = group;
  // What is drawn is what folds: the default follows the bot's work, so the opposite of it is what a press asks for.
  const fold = (key: string, open: boolean) => setPrefs({ sidebarSections: { ...getPrefs().sidebarSections, [key]: open ? "collapsed" : "expanded" } });
  const toggleFold = () => fold(botGroupKey(bot.id), expanded);
  const chatRow = (chat: SessionEntry) => (
    <ConversationRow key={chat.id} session={chat} selected={chat.id === selectedId} branch={null} linkTo={null} underBot runFailed={failedRuns.includes(chat.id)} />
  );
  const parentSelected = pageOpen || (!expanded && selectedId !== null);
  const families = useMemo<RunFamilies>(() => ({ workersOf, runs }), [workersOf, runs]);
  const hidden = chats.length - shown.length;

  const place = runsOnLabel(bot.runsOn);
  const held = usePauseHeld();
  // Folded, its row carries what its chats' rows would say; one state never hides another.
  const inFold = expanded ? [] : [
    waiting > 0 && !(asking > 0) && { state: "waiting", text: `${waiting} ${waiting === 1 ? "session waits" : "sessions wait"} for you` },
    failed + failedRuns.length > 0 && { state: "failed", text: [
      failed > 0 && `${failed} ${failed === 1 ? "chat" : "chats"} failed`,
      failedRuns.length > 0 && `${failedRuns.length} duty ${failedRuns.length === 1 ? "run" : "runs"} failed`,
    ].filter(Boolean).join(", ") },
    working > 0 && { state: "working", text: `${working} ${working === 1 ? "session" : "sessions"} at work` },
  ].filter((mark) => mark !== false);
  // A bot that is held up says why, in words; what it is doing meanwhile, or that it is paused, stays beside it.
  const stops = useBotStops(bot, limit);
  const stopped = stops.map((stop) => stopWord(stop)).join(" · ");
  const usual = bot.paused ? pausedStatus(bot, held) : statusLine(bot, doing);
  const status = !stopped ? usual : bot.paused || doing ? `${usual} · ${stopped}` : stopped;

  const menu = useRowMenu();
  const drag = useBotDrag(bot);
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
  const showStatusLine = !!bot.paused || !!stopped || (!!doing && (!expanded || chats.length + quietRuns.length === 0));

  return (
    <li role="group" aria-label={bot.name} data-bot-group={bot.id} className="mb-1 last:mb-0">
      <DropdownMenu {...menu.root}>
          <div
            ref={drag.ref}
            {...menu.surface}
            onPointerDown={drag.onPointerDown}
            data-row-selected={parentSelected ? "true" : undefined}
            className={cn(
              actionRow,
              drag.isDragging && "opacity-40",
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
              aria-current={pageOpen ? "page" : undefined}
              aria-label={`${bot.name}, ${bot.roleTitle}${bot.pinned ? ", pinned" : ""}, ${status}${trouble ? ", what needs you could not be read" : asking ? `, ${asking} need${asking === 1 ? "s" : ""} you` : ""}${inFold.map((mark) => `, ${mark.text}`).join("")}, runs on ${place}`}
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
                      {bot.pinned && <Pin aria-label="Pinned" className="size-3 shrink-0 self-center text-faint" />}
                      {showRole && <span className="min-w-0 truncate text-xs text-faint">{bot.roleTitle}</span>}
                    </span>
                  );
                })()}
                <span
                  className={cn(
                    showStatusLine ? "truncate text-xs leading-tight" : "sr-only",
                    bot.paused
                      ? "text-warning"
                      : doing?.state === "waiting" || stops.some((stop) => stop.kind === "limit")
                        ? "text-warning"
                        : doing || stopped
                          ? "text-muted-foreground"
                          : "text-faint",
                  )}
                  title={doing || bot.paused || stopped ? status : undefined}
                  data-testid="bot-row-status"
                  data-doing={bot.paused ? "paused" : doing?.state ?? "quiet"}
                  data-stopped={stops.map((stop) => stop.kind).join(" ") || undefined}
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
            ) : doing && !inFold.some((mark) => mark.state === doing.state) ? (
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
            {inFold.map((mark) => (
              <span key={mark.state} aria-hidden title={mark.text} data-testid="bot-row-folded-mark" data-state={mark.state} className={cn("mr-1 inline-flex shrink-0 items-center", yieldsToRowActions)}>
                {mark.state === "working"
                  ? <ProcessingMark state="working" tone="info" decorative className="size-3" />
                  : <span className={cn("size-1.5 rounded-full", mark.state === "failed" ? "bg-destructive" : "bg-warning")} />}
              </span>
            ))}

            <RowActions open={menu.open}>
              {trouble && (
                <WithTooltip label="Read what needs you again">
                  <Button variant="ghost" size="icon-xs" aria-label={`Read what ${bot.name} needs from you again`} onClick={refreshNeedsYou} data-testid="bot-row-needs-you-retry">
                    <RotateCw />
                  </Button>
                </WithTooltip>
              )}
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
              <DropdownMenuTrigger asChild {...menu.trigger}>
                <Button variant="ghost" size="icon-xs" aria-label={`Menu for ${bot.name}`} data-testid="bot-row-menu-trigger"><EllipsisVertical /></Button>
              </DropdownMenuTrigger>
            </RowActions>
          </div>
        <DropdownMenuContent {...SIDEBAR_MENU_PLACEMENT} className="w-52" data-testid="bot-row-menu">
          <DropdownMenuItem onSelect={() => openBot(bot.id)}>
            <MessageSquare /> Open {bot.name}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={startingChat} onSelect={handleNewChat} data-testid="bot-row-menu-new-chat">
            <Plus /> New chat
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <BotPlaceItems bot={bot} />
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy} onSelect={togglePause} data-testid="bot-row-pause">
            {bot.paused ? (
              <>
                <Play /> Resume {bot.name}
              </>
            ) : (
              <>
                <Pause /> Pause {bot.name}
              </>
            )}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => openBotInspector(bot.id, "setup")} data-testid="bot-row-setup">
            <Settings /> Settings
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {error && (
        <p role="alert" className="px-2.5 py-1 text-xs text-destructive" data-testid="bot-row-pause-error">
          {error}
        </p>
      )}

      {expanded && (chats.length + quietRuns.length > 0 || started > 0) && (
        <RunFamiliesContext.Provider value={families}>
          <ul
            aria-label={`${bot.name} sessions`}
            data-testid="bot-sessions"
            className="ml-3.5 mt-0.5 flex flex-col border-l border-hairline pl-1"
          >
            {shown.map(chatRow)}
            {hidden > 0 && (
              <li>
                <button type="button" data-row-trigger onClick={() => markProjectRowsExpanded(botGroupKey(bot.id))} className={quietRow} data-testid="bot-show-more">
                  <span className="min-w-0 truncate">Show {hidden} more</span>
                </button>
              </li>
            )}
            {quietRuns.length > 0 && (
              <li>
                <button type="button" data-row-trigger aria-expanded={quietRunsOpen} onClick={() => fold(botRunsKey(bot.id), quietRunsOpen)} className={quietRow} data-testid="bot-quiet-runs" aria-label={`${quietRuns.length} earlier duty ${quietRuns.length === 1 ? "run" : "runs"} of ${bot.name}`}>
                  <span className="min-w-0 truncate">{quietRuns.length} earlier duty {quietRuns.length === 1 ? "run" : "runs"}</span>
                  <ChevronDown aria-hidden className={cn("ml-1 size-3 shrink-0 transition-transform duration-150", !quietRunsOpen && "-rotate-90")} />
                </button>
                {quietRunsOpen && <ul aria-label={`Earlier duty runs of ${bot.name}`} className="flex flex-col">{quietRuns.map(chatRow)}</ul>}
              </li>
            )}
            {/* What it started is in its projects, one row each: this only says so, and leads to the list of them. */}
            {started > 0 && (
              <li>
                <button type="button" data-row-trigger onClick={() => openBotInspector(bot.id, "chats")} className={quietRow} data-testid="bot-started-sessions" title={`Listed in their projects. Shows them in ${bot.name}'s Chats.`} aria-label={`Started ${started} ${started === 1 ? "session" : "sessions"}, show in ${bot.name}'s Chats`}>
                  <span className="min-w-0 truncate">Started {started} {started === 1 ? "session" : "sessions"}</span>
                  <ChevronDown aria-hidden className="ml-1 size-3 shrink-0 -rotate-90" />
                </button>
              </li>
            )}
          </ul>
        </RunFamiliesContext.Provider>
      )}
    </li>
  );
});

const quietRow = "flex h-8 w-full min-w-0 items-center rounded-lg pl-3 pr-2 text-left text-xs text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";
