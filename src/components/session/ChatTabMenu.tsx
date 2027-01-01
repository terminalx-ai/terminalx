import { tabTurnFailed } from "@terminalx/portable/goesOn";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Columns2,
  EllipsisVertical,
  GitFork,
  Pencil,
  Plus,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import { showForkError, showForkSuccess } from "@/lib/forkNotices";
import { getPrefs } from "@/lib/prefs";
import { bindingText, useKeymap, type ShortcutId } from "@/lib/shortcuts";
import { forkTab, getSessionStore, useSessionStore } from "@/lib/sessions";
import {
  isShellPeer,
  openRowTab,
  peerLabel,
  peerShownStatus,
  useSessionSwarmTabFilter,
  useTabRow,
  visibleSessionStripTabs,
  workspaceRow,
  type PeerTab,
} from "@/lib/sessionTabs";
import {
  confirmCloseTab,
  moveTab,
  moveTabToNewPane,
  renamePeer,
} from "@/lib/tabActions";
import { MAX_PANES, panesOf } from "@/lib/tabLayouts";
import type { SelectedSessionTab } from "@/lib/terminal";
import { defaultLaunchForAgent } from "@/lib/useSessionAgent";
import type { SessionEntry } from "@/types/session";
import { closeRowTabTelling, openTabTelling } from "./TabMenu";

type AgentPeer = Extract<PeerTab, { kind: "agent" }>;

const TAB_POSITION_SHORTCUTS = [
  "session.tab1",
  "session.tab2",
  "session.tab3",
  "session.tab4",
  "session.tab5",
  "session.tab6",
  "session.tab7",
  "session.tab8",
] as const satisfies readonly ShortcutId[];

/** The menu's width, and how far it stays from the window's edges. */
const MENU_WIDTH = 328;
const MENU_MARGIN = 8;

function isTabUnread(tab: AgentPeer): boolean {
  return Boolean(tab.tab.markedUnread) || peerShownStatus(tab) === "completed";
}

function statusWord(status: ReturnType<typeof peerShownStatus>, unread: boolean): string {
  switch (status) {
    case "in_progress":
      return "Working";
    case "waiting":
      return "Needs you";
    default:
      return unread ? "Unread" : "Idle";
  }
}

function hasOpenNestedOverlay(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector("[role='menu'], [role='alertdialog'], [data-confirm-dialog]"));
}

/**
 * Compact session-header chat switcher & tab actions menu.
 * Renders nothing when a session has only one chat tab so single-chat headers stay calm.
 */
export function ChatTabMenu({
  session,
  selected,
  noNewTab = false,
}: {
  session: SessionEntry;
  selected: SelectedSessionTab | null;
  noNewTab?: boolean;
}) {
  const row = useTabRow(session);
  const store = useSessionStore();
  const keymap = useKeymap();
  const swarmFilter = useSessionSwarmTabFilter(session.id, session.tabs);
  const selectedKey = selected ? `${selected.kind}:${selected.id}` : null;

  const chatTabs = useMemo(
    () =>
      visibleSessionStripTabs(row.tabs, selectedKey, swarmFilter).filter(
        (tab): tab is AgentPeer => tab.kind === "agent" && !isShellPeer(tab),
      ),
    [row.tabs, selectedKey, swarmFilter],
  );

  const [open, setOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  /** Where the menu starts, from the chip's left edge: before it when the chip is near the window's right edge. */
  const [menuLeft, setMenuLeft] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setOpen(false);
    setEditingKey(null);
    setDraft("");
  }, [session.id]);

  useEffect(() => {
    if (chatTabs.length <= 1) {
      setOpen(false);
      setEditingKey(null);
    }
  }, [chatTabs.length]);

  useEffect(() => {
    if (!open) {
      setEditingKey(null);
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      // Ignore clicks inside portaled Radix menus or confirmation dialogs.
      if (target.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='dialog'], [role='alertdialog'], [data-confirm-dialog]")) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // A nested menu or dialog that took this Escape marks it as handled, and may be gone from the page by now.
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Let nested DropdownMenu or ConfirmDialog handle Escape first.
      if (hasOpenNestedOverlay()) return;
      if (editingKey) {
        event.stopPropagation();
        setEditingKey(null);
      } else {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, editingKey]);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const chip = rootRef.current?.getBoundingClientRect().left ?? 0;
      const left = Math.max(MENU_MARGIN, Math.min(chip, window.innerWidth - MENU_WIDTH - MENU_MARGIN));
      setMenuLeft(Math.round(left - chip));
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  useEffect(() => {
    if (!editingKey) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editingKey]);

  if (chatTabs.length <= 1) return null;

  const activeIndex = Math.max(
    0,
    chatTabs.findIndex(
      (tab) =>
        (selected?.kind === "agent" && selected.id === tab.id) ||
        (selected?.kind !== "agent" && tab.id === session.activeTab),
    ),
  );
  const harnessName = (harness: string) =>
    store.harnesses.find((candidate) => candidate.id === harness)?.name;
  const harnessLabel = (harness: string) => harnessName(harness) ?? harness;
  const labelOf = (tab: PeerTab) => peerLabel(tab, row.layout, harnessName);

  const activePeer = chatTabs[activeIndex] ?? chatTabs[0]!;
  const activeLabel = labelOf(activePeer);

  // Badge dot reflects the most urgent *other* chat so nothing hidden needs you unnoticed.
  const otherTabs = chatTabs.filter((tab) => tab.key !== activePeer.key);
  const otherNeedsYou = otherTabs.some((tab) => peerShownStatus(tab) === "waiting");
  const otherWorking = !otherNeedsYou && otherTabs.some((tab) => peerShownStatus(tab) === "in_progress");
  const otherUnread = !otherNeedsYou && !otherWorking && otherTabs.some(isTabUnread);

  // Compute split availability against chat-only panes (matches #2043 WorkspacePanes / TabMenu).
  const chatKeys = chatTabs.map((tab) => tab.key);
  const chatPanes = panesOf(row.layout, chatKeys);
  const canSplitTab = (tab: AgentPeer) => {
    if (chatPanes.length >= MAX_PANES) return false;
    const ownPane = chatPanes.find((pane) => pane.tabs.includes(tab.key));
    return (ownPane?.tabs.length ?? chatKeys.length) > 1;
  };

  // Move adjacent within visible chatTabs (skipping intervening non-chat/hidden worker tabs).
  const moveChatBy = (index: number, delta: -1 | 1) => {
    const tab = chatTabs[index];
    const neighbor = chatTabs[index + delta];
    if (!tab || !neighbor || tab.pinned !== neighbor.pinned) return;
    const neighborRowIndex = row.tabs.findIndex((candidate) => candidate.key === neighbor.key);
    if (neighborRowIndex < 0) return;
    moveTab(row, tab, neighborRowIndex);
  };

  const canMoveChatBy = (index: number, delta: -1 | 1) => {
    const tab = chatTabs[index];
    const neighbor = chatTabs[index + delta];
    return Boolean(tab && neighbor && tab.pinned === neighbor.pinned);
  };

  const beginRename = (tab: AgentPeer) => {
    setEditingKey(tab.key);
    setDraft(labelOf(tab));
  };

  const commitRename = async (tab: AgentPeer) => {
    setEditingKey(null);
    const next = draft.trim();
    const current = labelOf(tab);
    if (!next || next === current) return;
    setBusyKey(tab.key);
    try {
      await renamePeer(row, tab, next);
    } catch (error) {
      showError("Couldn't rename the chat", errorMessage(error), { copy: false });
    } finally {
      setBusyKey(null);
    }
  };

  const handleNewChat = async () => {
    setOpen(false);
    const prefs = getPrefs();
    const harness = activePeer.tab.harness || prefs.lastAgent || "claude";
    const launch = defaultLaunchForAgent(harness, prefs);
    await openTabTelling(row, {
      kind: "agent",
      harness,
      model: launch.model,
      effort: launch.effort,
      mode: prefs.lastMode,
    });
  };

  const handleFork = async (tab: AgentPeer) => {
    if (noNewTab) return;
    setOpen(false);
    try {
      const created = await forkTab(tab.sessionId, tab.id);
      if (created) showForkSuccess("tab", created.turn, created.note);
    } catch (error) {
      showForkError(error);
    }
  };

  const handleClose = async (tab: AgentPeer) => {
    const label = labelOf(tab);
    if (!(await confirmCloseTab(tab, label))) return;
    // Re-check that the tab still exists after awaiting confirmation.
    const latestSession = getSessionStore().sessions.find((candidate) => candidate.id === row.session.id);
    const latestRow = latestSession ? workspaceRow(latestSession) : row;
    const latestTab = latestRow.tabs.find((candidate) => candidate.key === tab.key);
    if (!latestTab) return;
    setOpen(false);
    await closeRowTabTelling(latestRow, latestTab, selected, label);
  };

  const shortcutFor = (id: ShortcutId): string => {
    const first = keymap[id]?.[0];
    return first ? bindingText(first) : "";
  };
  const newTabKey = shortcutFor("session.newTab");
  const prevTabKey = shortcutFor("session.previousTab");
  const nextTabKey = shortcutFor("session.nextTab");
  const reopenTabKey = shortcutFor("session.reopenTab");

  return (
    // In a narrow header it gives up the chat's name (the order is in SessionView, by HEADER_PLACE_YIELDS). Its smallest
    // width is its own min-content: the dot, the position and (over 430 px) the arrow, since the name's grid column counts for nothing.
    <div ref={rootRef} className="relative ml-1 flex shrink-[20]" data-testid="session-chat-tab-menu-root">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Chats in this session (${activeIndex + 1} of ${chatTabs.length}): ${activeLabel}${otherNeedsYou ? ". Another chat needs you" : otherWorking ? ". Another chat is working" : otherUnread ? ". Another chat is unread" : ""}`}
        onClick={() => setOpen((current) => !current)}
        data-testid="session-chat-tab-menu-trigger"
        className={cn(
          "inline-flex h-6 min-w-min max-w-52 items-center gap-1.5 rounded-md border px-2 text-dense transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
          open
            ? "border-accent/50 bg-selected text-foreground"
            : "border-hairline-strong bg-raised/70 text-muted-foreground hover:bg-raised hover:text-foreground",
        )}
      >
        {otherNeedsYou && (
          <span
            aria-label="Another chat needs you"
            data-testid="session-chat-tab-menu-dot-waiting"
            className="size-1.5 shrink-0 rounded-full bg-warning"
          />
        )}
        {otherWorking && (
          <span
            aria-label="Another chat is working"
            data-testid="session-chat-tab-menu-dot-working"
            className="size-1.5 shrink-0 rounded-full bg-info"
          />
        )}
        {otherUnread && (
          <span
            aria-label="Another chat is unread"
            data-testid="session-chat-tab-menu-dot-unread"
            className="size-1.5 shrink-0 rounded-full bg-info"
          />
        )}
        <span className="grid min-w-0 grid-cols-[minmax(0,max-content)]" data-testid="session-chat-tab-menu-name">
          {/* One line high: with no room for a readable prefix the name wraps below it, out of sight, and no 2-letter stub is left. */}
          <span className="flex h-4 min-w-0 flex-wrap overflow-hidden leading-4">
            <span aria-hidden className="h-4 w-0" />
            <span className="min-w-[6ch] grow basis-0 truncate font-medium text-foreground">{activeLabel}</span>
          </span>
        </span>
        <span className="shrink-0 font-mono text-code tabular-nums text-faint" data-testid="session-chat-tab-menu-position">
          {activeIndex + 1}/{chatTabs.length}
        </span>
        <ChevronDown className={cn("size-3 shrink-0 text-faint transition-transform @max-[430px]/session-header:hidden", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Chats in this session"
          data-testid="session-chat-tab-menu"
          style={{ left: `${menuLeft}px`, width: MENU_WIDTH }}
          className="absolute top-full z-(--z-menu) mt-1.5 max-w-[calc(100vw-1rem)] overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-hairline px-3 py-2">
            <span className="text-support font-medium text-faint">
              Chats in this session · {chatTabs.length}
            </span>
            {!noNewTab && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void handleNewChat()}
                data-testid="chat-tab-menu-new"
                className="h-6 gap-1 px-2 text-support"
              >
                <Plus className="size-3" />
                <span>New chat</span>
                {newTabKey && <span className="font-mono text-support text-faint">{newTabKey}</span>}
              </Button>
            )}
          </div>

          <ul className="flex max-h-80 flex-col gap-0.5 overflow-y-auto p-1.5 scrollbar-thin">
            {chatTabs.map((tab, index) => {
              const isActive = tab.key === activePeer.key;
              const isEditing = editingKey === tab.key;
              const label = labelOf(tab);
              const status = peerShownStatus(tab);
              const failed = tabTurnFailed(tab.tab);
              const unread = isTabUnread(tab);
              const leadingUnread = !isActive && status !== "waiting" && status !== "in_progress" && unread;
              const shortcutId: ShortcutId | null =
                index < TAB_POSITION_SHORTCUTS.length
                  ? TAB_POSITION_SHORTCUTS[index]!
                  : index === chatTabs.length - 1
                    ? "session.lastTab"
                    : null;
              const shortcut = shortcutId ? shortcutFor(shortcutId) || null : null;
              const canUp = canMoveChatBy(index, -1);
              const canDown = canMoveChatBy(index, 1);
              const canSplit = canSplitTab(tab);

              if (isEditing) {
                return (
                  <li
                    key={tab.key}
                    className="flex items-center gap-1.5 rounded-lg bg-selected px-2 py-1.5"
                    data-testid={`chat-tab-row-editing-${tab.id}`}
                  >
                    <input
                      ref={inputRef}
                      type="text"
                      value={draft}
                      aria-label="Rename chat"
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void commitRename(tab);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setEditingKey(null);
                        }
                      }}
                      className="h-6 min-w-0 flex-1 rounded border border-hairline-strong bg-background px-2 text-dense text-foreground outline-none focus:border-ring"
                      data-testid="chat-tab-rename-input"
                    />
                    <Button
                      type="button"
                      size="xs"
                      onClick={() => void commitRename(tab)}
                      data-testid="chat-tab-rename-save"
                    >
                      Save
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setEditingKey(null)}
                    >
                      Cancel
                    </Button>
                  </li>
                );
              }

              return (
                <li
                  key={tab.key}
                  data-testid={`chat-tab-row-${tab.id}`}
                  className={cn(
                    "group/tabrow flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors",
                    isActive ? "bg-selected" : "hover:bg-surface-hover",
                    busyKey === tab.key && "opacity-60",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => {
                      openRowTab(row, tab);
                      setOpen(false);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
                    data-testid={`chat-tab-select-${tab.id}`}
                  >
                    <span className="grid size-4 shrink-0 place-items-center">
                      {isActive ? (
                        <Check className="size-3.5 text-accent" />
                      ) : status === "waiting" ? (
                        <span className="size-2 rounded-full bg-warning" />
                      ) : status === "in_progress" ? (
                        <span className="size-2 rounded-full bg-info" />
                      ) : leadingUnread ? (
                        <span
                          aria-label="Unread"
                          data-testid={`chat-tab-unread-${tab.id}`}
                          className="size-1.5 rounded-full bg-info"
                        />
                      ) : (
                        <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className={cn("min-w-0 truncate text-body", isActive || unread ? "font-medium text-foreground" : "text-foreground/90")}>
                          {label}
                        </span>
                        {unread && !leadingUnread && (
                          <span
                            aria-label="Unread"
                            data-testid={`chat-tab-unread-${tab.id}`}
                            className="size-1.5 shrink-0 rounded-full bg-info"
                          />
                        )}
                      </span>
                      <span
                        className={cn(
                          "block truncate text-support",
                          failed ? "text-destructive" : status === "waiting" ? "text-warning" : status === "in_progress" || unread ? "text-info" : "text-faint",
                        )}
                      >
                        {harnessLabel(tab.tab.harness)} · {failed ? "Failed" : statusWord(status, unread)}
                      </span>
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {shortcut && (
                      <span className="mr-1 font-mono text-support text-faint group-hover/tabrow:hidden group-focus-within/tabrow:hidden">
                        {shortcut}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={`Rename ${label}`}
                      title="Rename"
                      onClick={() => beginRename(tab)}
                      data-testid={`chat-tab-rename-${tab.id}`}
                      className="hidden size-6 place-items-center rounded-md text-muted-foreground hover:bg-veil-strong hover:text-foreground group-hover/tabrow:grid group-focus-within/tabrow:grid"
                    >
                      <Pencil className="size-3" />
                    </button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`Actions for ${label}`}
                          data-testid={`chat-tab-more-${tab.id}`}
                          className="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-veil-strong hover:text-foreground"
                        >
                          <EllipsisVertical className="size-3.5" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-44">
                        <DropdownMenuItem onSelect={() => beginRename(tab)} data-testid={`chat-tab-action-rename-${tab.id}`}>
                          <Pencil className="size-3.5 text-muted-foreground" /> Rename
                        </DropdownMenuItem>
                        {!noNewTab && (
                          <DropdownMenuItem
                            onSelect={() => void handleFork(tab)}
                            data-testid={`chat-tab-action-fork-${tab.id}`}
                          >
                            <GitFork className="size-3.5 text-muted-foreground" /> Fork chat
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          disabled={!canSplit}
                          onSelect={() => {
                            moveTabToNewPane(row, tab, selected);
                            setOpen(false);
                          }}
                          data-testid={`chat-tab-action-split-${tab.id}`}
                        >
                          <Columns2 className="size-3.5 text-muted-foreground" /> Open side by side
                        </DropdownMenuItem>
                        {(canUp || canDown) && <DropdownMenuSeparator />}
                        {canUp && (
                          <DropdownMenuItem onSelect={() => moveChatBy(index, -1)} data-testid={`chat-tab-action-up-${tab.id}`}>
                            <ArrowUp className="size-3.5 text-muted-foreground" /> Move up
                          </DropdownMenuItem>
                        )}
                        {canDown && (
                          <DropdownMenuItem onSelect={() => moveChatBy(index, 1)} data-testid={`chat-tab-action-down-${tab.id}`}>
                            <ArrowDown className="size-3.5 text-muted-foreground" /> Move down
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onSelect={() => void handleClose(tab)}
                          data-testid={`chat-tab-action-close-${tab.id}`}
                        >
                          <X className="size-3.5 text-muted-foreground" /> Close chat
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </li>
              );
            })}
          </ul>

          {(prevTabKey || nextTabKey || reopenTabKey) && (
            <div className="flex items-center justify-between border-t border-hairline bg-well/40 px-3 py-1.5 text-support text-faint">
              <span>
                {prevTabKey || nextTabKey ? `Switch: ${[prevTabKey, nextTabKey].filter(Boolean).join(" / ")}` : ""}
              </span>
              {reopenTabKey && <span>Reopen: {reopenTabKey}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
