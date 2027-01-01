import { goesOnByItself, tabNeedsPerson, tabTurnFailed } from "@terminalx/portable/goesOn";
import { EllipsisVertical, Github, Hash, Home, MessageSquare, Send, SquareKanban } from "@/icons";
import { RowActions, actionRow } from "@/components/layout/RowActions";
import { ConversationMenuItems, RowContextMenu, rowMenuKeys } from "@/components/layout/SessionSidebar";
import { ArchiveRowButton } from "@/components/layout/SessionRowExtras";
import { Button } from "@/components/ui/button";
import { StatusPinwheel, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { AsyncContextMenu, AsyncDropdownMenu, ContextMenuTrigger, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/menu";
import { useMinute } from "@/lib/statusTime";
import { chatSource } from "@/lib/botChats";
import { keepFocusForNameField } from "@/lib/cloudSidebarSections";
import { cn } from "@/lib/cn";
import { openRenameSession } from "@/lib/dialogs";
import { conversationTitle } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { SessionEntry } from "@/types/session";

/**
 * The name a bot's chat goes by: the session's own, as the person, the hand-off or the channel gave it, since a tab's
 * is made from what was last asked and would take the name's place after a reply. Only a chat still called
 * "Chat with …" goes by what its tab is about. A home chat is "Home chat" until it is renamed.
 */
export function botChatTitle(chat: SessionEntry, home: boolean): string {
  const own = chat.title?.trim();
  if (home) return own || "Home chat";
  return own && (chat.botChannel || chat.botDuty || !/^Chat with ./.test(own)) ? own : conversationTitle(chat);
}

/**
 * One of a bot's chats in its Chat tab (PRO-468). A bot's chat is an ordinary session (PRO-459), so its row has the
 * sidebar's own session actions and nothing of its own (PRO-521): the same right-click and ⋯ menu with its keys,
 * Rename… and a double-click open the app's one rename dialog, and Archive and Delete session… close it as they close
 * any session. The home chat is the bot's standing chat: it is renamed here, but not archived or deleted.
 */
export function ChatRow({ chat, selected, home, onOpen, sub, place, runFailed = false }: {
  chat: SessionEntry;
  selected: boolean;
  home: boolean;
  onOpen: (chat: SessionEntry) => void;
  sub?: string;
  /** The place the chat works in, by name (PRO-483): shown only while the bot works in more than one. */
  place?: string;
  /** A duty's run that failed, by its own record. */
  runFailed?: boolean;
}) {
  useMinute();
  const waiting = chat.tabs.some((tab) => tabNeedsPerson(tab));
  const working = chat.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
  const turnFailed = chat.tabs.some((tab) => tabTurnFailed(tab));
  const source = home ? null : chatSource(chat);
  const kind = chat.botChannel?.kind;
  const Icon = home ? Home : kind === "github" ? Github : kind === "linear" ? SquareKanban : kind === "slack" ? Hash : kind === "telegram" ? Send : MessageSquare;
  const title = botChatTitle(chat, home);
  const rename = () => openRenameSession(chat.id);
  return (
    <li>
      <AsyncDropdownMenu>
        <AsyncContextMenu>
          <ContextMenuTrigger asChild>
            <div className={cn(actionRow, "flex min-w-0 items-start rounded-md pr-1", selected ? "bg-veil-strong" : "hover:bg-veil")} data-bot-chat={chat.id}>
              <button
                type="button"
                aria-current={selected ? "page" : undefined}
                onClick={() => onOpen(chat)}
                onDoubleClick={rename}
                className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-foreground" data-testid="bot-chat-title">{title}</span>
                  <span className="block truncate text-support text-faint" data-testid={!sub && source ? "bot-chat-source" : undefined}>
                    {place && <span data-testid="bot-chat-place">{place} · </span>}
                    {sub ?? (source ? `${source} · ${relativeTime(chat.modified || chat.created)}` : relativeTime(chat.modified || chat.created))}
                  </span>
                </span>
                {waiting ? <StatusPinwheel state="needs-you" label="Waiting for you" className="mt-0.5" />
                  : working ? <WorkingIndicator label="Working" className="mt-0.5 text-info" />
                    // In a word too, as on the sidebar's row: beside one that waits, the mark differs only in its colour.
                    : turnFailed || runFailed ? (
                      <span className="mt-0.5 flex shrink-0 items-center gap-1.5">
                        <span aria-hidden className="text-xs text-destructive">Failed</span>
                        <StatusPinwheel state="failed" label={turnFailed ? "Failed" : "The run failed"} />
                      </span>
                    ) : null}
              </button>
              <RowActions className="mt-1">
                {!home && <ArchiveRowButton session={chat} title={title} />}
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-xs" aria-label={`Menu for ${title}`}>
                    <EllipsisVertical />
                  </Button>
                </DropdownMenuTrigger>
              </RowActions>
            </div>
          </ContextMenuTrigger>
          <RowContextMenu session={chat} branch={null} rename={rename} standing={home} />
        </AsyncContextMenu>
        <DropdownMenuContent align="end" className="w-56" onKeyDown={rowMenuKeys} onCloseAutoFocus={keepFocusForNameField}>
          <ConversationMenuItems session={chat} branch={null} rename={rename} standing={home} />
        </DropdownMenuContent>
      </AsyncDropdownMenu>
    </li>
  );
}
