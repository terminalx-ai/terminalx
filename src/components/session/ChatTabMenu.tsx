import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Columns2,
  Ellipsis,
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
import { confirmInApp } from "@/lib/confirm";
import { showForkError, showForkSuccess } from "@/lib/forkNotices";
import { getPrefs } from "@/lib/prefs";
import { bindingText } from "@/lib/shortcuts";
import { forkTab, useSessionStore } from "@/lib/sessions";
import {
  isShellPeer,
  openRowTab,
  peerLabel,
  peerStatus,
  useSessionSwarmTabFilter,
  useTabRow,
  visibleSessionStripTabs,
  type PeerTab,
} from "@/lib/sessionTabs";
import {
  canMoveTab,
  moveTabBy,
  moveTabToNewPane,
  renamePeer,
} from "@/lib/tabActions";
import { MAX_PANES, panesOf } from "@/lib/tabLayouts";
import type { SelectedSessionTab } from "@/lib/terminal";
import { defaultLaunchForAgent } from "@/lib/useSessionAgent";
import type { SessionEntry } from "@/types/session";
import { closeRowTabTelling, openTabTelling } from "./TabMenu";

type AgentPeer = Extract<PeerTab, { kind: "agent" }>;

function statusWord(status: ReturnType<typeof peerStatus>): string {
  switch (status) {
    case "in_progress":
      return "Working";
    case "waiting":
      return "Needs you";
    default:
      return "Idle";
  }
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
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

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
      // Ignore clicks inside portaled Radix DropdownMenu content or confirm dialogs.
      if (target.closest("[data-radix-popper-content-wrapper], [role='menu'], [role='dialog']")) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (editingKey) {
          event.stopPropagation();
          setEditingKey(null);
        } else {
          event.stopPropagation();
          setOpen(false);
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, editingKey]);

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
  const otherNeedsYou = otherTabs.some((tab) => peerStatus(tab) === "waiting");
  const otherWorking = !otherNeedsYou && otherTabs.some((tab) => peerStatus(tab) === "in_progress");

  const canSplitMore = panesOf(row.layout, row.tabs.map((tab) => tab.key)).length < MAX_PANES;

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
    if (!tab.tab.conversation) return;
    setOpen(false);
    try {
      const created = await forkTab(tab.sessionId, tab.id);
      if (created) showForkSuccess("tab");
    } catch (error) {
      showForkError(error);
    }
  };

  const handleClose = async (tab: AgentPeer) => {
    const label = labelOf(tab);
    const status = peerStatus(tab);
    if (status === "in_progress" || status === "waiting") {
      const confirmed = await confirmInApp({
        title: `Close “${label}”?`,
        body:
          status === "waiting"
            ? `${harnessLabel(tab.tab.harness)} is waiting for your reply in this chat. Closing it stops the current turn.`
            : `${harnessLabel(tab.tab.harness)} is still running in this chat. Closing it stops the current turn.`,
        action: "Stop & close",
        cancel: "Keep running",
        destructive: true,
      });
      if (!confirmed) return;
    }
    setOpen(false);
    await closeRowTabTelling(row, tab, selected, label);
  };

  return (
    <div ref={rootRef} className="relative ml-1 shrink-0" data-testid="session-chat-tab-menu-root">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Chats in this session (${activeIndex + 1} of ${chatTabs.length}): ${activeLabel}`}
        onClick={() => setOpen((current) => !current)}
        data-testid="session-chat-tab-menu-trigger"
        className={cn(
          "inline-flex h-6 max-w-52 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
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
        <span className="min-w-0 truncate font-medium text-foreground">{activeLabel}</span>
        <span className="shrink-0 font-mono text-2xs tabular-nums text-faint">
          {activeIndex + 1}/{chatTabs.length}
        </span>
        <ChevronDown className={cn("size-3 shrink-0 text-faint transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Chats in this session"
          data-testid="session-chat-tab-menu"
          className="absolute left-0 top-full z-50 mt-1.5 w-[328px] overflow-hidden rounded-xl border border-hairline-strong bg-popover shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-hairline px-3 py-2">
            <span className="text-2xs font-medium uppercase tracking-[.05em] text-faint">
              Chats in this session · {chatTabs.length}
            </span>
            {!noNewTab && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => void handleNewChat()}
                data-testid="chat-tab-menu-new"
                className="h-6 gap-1 px-2 text-2xs"
              >
                <Plus className="size-3" />
                <span>New chat</span>
                <span className="font-mono text-2xs text-faint">{bindingText("mod+t")}</span>
              </Button>
            )}
          </div>

          <ul className="flex max-h-80 flex-col gap-0.5 overflow-y-auto p-1.5 scrollbar-thin">
            {chatTabs.map((tab, index) => {
              const isActive = tab.key === activePeer.key;
              const isEditing = editingKey === tab.key;
              const label = labelOf(tab);
              const status = peerStatus(tab);
              const shortcut = index < 8 ? bindingText(`mod+${index + 1}`) : index === chatTabs.length - 1 ? bindingText("mod+9") : null;
              const canUp = canMoveTab(row, tab, "left");
              const canDown = canMoveTab(row, tab, "right");

              if (isEditing) {
                return (
                  <li
                    key={tab.key}
                    className="flex items-center gap-1.5 rounded-lg border border-accent/50 bg-selected px-2 py-1.5"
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
                          setEditingKey(null);
                        }
                      }}
                      className="h-6 min-w-0 flex-1 rounded border border-hairline-strong bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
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
                      ) : (
                        <span className="size-1.5 rounded-full bg-muted-foreground/40" />
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={cn("block truncate text-xs", isActive ? "font-medium text-foreground" : "text-foreground/90")}>
                        {label}
                      </span>
                      <span
                        className={cn(
                          "block truncate text-2xs",
                          status === "waiting" ? "text-warning" : status === "in_progress" ? "text-info" : "text-faint",
                        )}
                      >
                        {harnessLabel(tab.tab.harness)} · {statusWord(status)}
                      </span>
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center gap-0.5">
                    {shortcut && (
                      <span className="mr-1 font-mono text-2xs text-faint group-hover/tabrow:hidden group-focus-within/tabrow:hidden">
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
                          <Ellipsis className="size-3.5" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-44">
                        <DropdownMenuItem onSelect={() => beginRename(tab)} data-testid={`chat-tab-action-rename-${tab.id}`}>
                          <Pencil className="size-3.5 text-muted-foreground" /> Rename
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!tab.tab.conversation}
                          onSelect={() => void handleFork(tab)}
                          data-testid={`chat-tab-action-fork-${tab.id}`}
                        >
                          <GitFork className="size-3.5 text-muted-foreground" /> Fork chat
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={!canSplitMore}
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
                          <DropdownMenuItem onSelect={() => moveTabBy(row, tab, "left")} data-testid={`chat-tab-action-up-${tab.id}`}>
                            <ArrowUp className="size-3.5 text-muted-foreground" /> Move up
                          </DropdownMenuItem>
                        )}
                        {canDown && (
                          <DropdownMenuItem onSelect={() => moveTabBy(row, tab, "right")} data-testid={`chat-tab-action-down-${tab.id}`}>
                            <ArrowDown className="size-3.5 text-muted-foreground" /> Move down
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          destructive
                          onSelect={() => void handleClose(tab)}
                          data-testid={`chat-tab-action-close-${tab.id}`}
                        >
                          <X className="size-3.5" /> Close chat
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </li>
              );
            })}
          </ul>

          <div className="flex items-center justify-between border-t border-hairline bg-well/40 px-3 py-1.5 text-2xs text-faint">
            <span>Switch: {bindingText("mod+[")} / {bindingText("mod+]")}</span>
            <span>Reopen: {bindingText("mod+shift+t")}</span>
          </div>
        </div>
      )}
    </div>
  );
}
