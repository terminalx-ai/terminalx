import { selectSidebarSort, useSidebarOrder } from "@/lib/sidebarOrder";
import { useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { useCloudProjectChoices } from "@/components/session/CloudNewSession";
import { useOrganizationVisibility } from "@/lib/organizationVisibility";
import { canonicalProject, sidebarProjectOf } from "@/lib/sidebarView";
import { Check, ChevronDown, Cloud, Home, Info, ListFilter, Monitor, PanelLeft, Search, SlidersHorizontal, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { InNoticeColumn } from "@/components/ui/NoticeColumn";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cn } from "@/lib/cn";
import { isUnread } from "@/lib/dashboard";
import { reportError } from "@/lib/errorToasts";
import { SIDEBAR_FILTERS, setSidebarFilter, useSidebarFilter } from "@/lib/sidebarFilter";
import {
  effectiveSidebarGroupBy,
  setPrefs,
  usePrefs,
  type SidebarEnvironmentFilter,
  type SidebarGroupBy,
  type SidebarLastActivity,
} from "@/lib/prefs";
import { getSessions, setSessionUnread, setShowArchived, useSessionStore } from "@/lib/sessions";
import { conversationTime } from "@/lib/messageActivity";
import type { Prefs } from "@/lib/prefs";
import type { SessionEntry } from "@/types/session";
import { TITLEBAR_INSET } from "./AppShell";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import { ariaKeyShortcut, useKeymap } from "@/lib/shortcuts";
import { AppMenu } from "./AppMenu";

/**
 * The sidebar's titlebar, the same in every layout: AppMenu (Win/Linux), then compact Home and Search icon
 * buttons on the left, and Hide sidebar at the right end, keeping top chrome to a single 38px row.
 */
export function SidebarTitlebar({
  onHide,
  onOpenHome,
  onSearch,
  homeActive = false,
}: {
  onHide: () => void;
  onOpenHome?: () => void;
  onSearch?: () => void;
  homeActive?: boolean;
}) {
  const keymap = useKeymap();
  const homeKeyShortcuts = keymap["app.home"].map((binding) => ariaKeyShortcut(binding)).filter(Boolean).join(" ") || undefined;
  const searchKeyShortcuts = keymap["app.commandPalette"].map((binding) => ariaKeyShortcut(binding)).filter(Boolean).join(" ") || undefined;
  return (
    <div data-tauri-drag-region="deep" className="flex h-(--titlebar-h) shrink-0 items-center gap-1 pr-2" style={{ paddingLeft: unscaledTitlebarInset(TITLEBAR_INSET) }} data-testid="sidebar-titlebar">
      <AppMenu />
      {(onOpenHome || onSearch) && (
        <div className="flex shrink-0 items-center gap-0.5">
          {onOpenHome && (
            <WithTooltip label="Home" shortcut="app.home">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Home"
                aria-pressed={homeActive}
                aria-keyshortcuts={homeKeyShortcuts}
                data-testid="sidebar-titlebar-home"
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur();
                  onOpenHome();
                }}
                className={cn(
                  "rounded-lg transition-colors focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4",
                  homeActive
                    ? "bg-selected text-foreground shadow-hairline"
                    : "text-faint hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <Home />
              </Button>
            </WithTooltip>
          )}
          {onSearch && (
            <WithTooltip label="Search" shortcut="app.commandPalette">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Search"
                aria-keyshortcuts={searchKeyShortcuts}
                data-testid="sidebar-titlebar-search"
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur();
                  onSearch();
                }}
                className="rounded-lg text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4"
              >
                <Search />
              </Button>
            </WithTooltip>
          )}
        </div>
      )}
      <div className="min-w-0 flex-1" />
      <WithTooltip label="Hide sidebar" shortcut="app.toggleSidebar">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Hide sidebar"
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            onHide();
          }}
          className="rounded-lg text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4"
        >
          <PanelLeft />
        </Button>
      </WithTooltip>
    </div>
  );
}

// ---- Mark All as Read undo toast store

export interface MarkAllReadNotice {
  id: string;
  sessionIds: string[];
  count: number;
}

export const MARK_ALL_READ_UNDO_MS = 10_000;

let markReadNotices: MarkAllReadNotice[] = [];
let markReadSeq = 0;
const markReadTimers = new Map<string, ReturnType<typeof setTimeout>>();
const markReadListeners = new Set<() => void>();

function setMarkReadNotices(next: MarkAllReadNotice[]) {
  markReadNotices = next;
  for (const listener of [...markReadListeners]) listener();
}

function subscribeMarkReadNotices(listener: () => void) {
  markReadListeners.add(listener);
  return () => { markReadListeners.delete(listener); };
}

function clearMarkReadTimer(id: string) {
  const timer = markReadTimers.get(id);
  if (timer) clearTimeout(timer);
  markReadTimers.delete(id);
}

export function dismissMarkAllReadNotice(id: string) {
  clearMarkReadTimer(id);
  if (!markReadNotices.some((notice) => notice.id === id)) return;
  setMarkReadNotices(markReadNotices.filter((notice) => notice.id !== id));
}

export function clearMarkAllReadNotices() {
  for (const notice of markReadNotices) clearMarkReadTimer(notice.id);
  if (markReadNotices.length) setMarkReadNotices([]);
}

export function useMarkAllReadNotices(): MarkAllReadNotice[] {
  return useSyncExternalStore(subscribeMarkReadNotices, () => markReadNotices, () => markReadNotices);
}

/**
 * Mark every unread non-archived conversation as read and offer a 10-second Undo toast
 * that restores their unread flags.
 */
export async function markAllReadWithUndo(): Promise<number> {
  const unreadIds = getSessions().sessions
    .filter((session) => !session.archived && isUnread(session))
    .map((session) => session.id);
  if (unreadIds.length === 0) return 0;
  await setSessionUnread(unreadIds, false);
  const id = `mark-read-${++markReadSeq}`;
  for (const existing of markReadNotices) clearMarkReadTimer(existing.id);
  const notice: MarkAllReadNotice = { id, sessionIds: unreadIds, count: unreadIds.length };
  setMarkReadNotices([notice]);
  markReadTimers.set(id, setTimeout(() => dismissMarkAllReadNotice(id), MARK_ALL_READ_UNDO_MS));
  return unreadIds.length;
}

async function undoMarkAllRead(notice: MarkAllReadNotice): Promise<void> {
  clearMarkReadTimer(notice.id);
  await setSessionUnread(notice.sessionIds, true);
  dismissMarkAllReadNotice(notice.id);
}

function MarkAllReadNotices() {
  const notices = useMarkAllReadNotices();
  const [busyId, setBusyId] = useState<string | null>(null);
  if (!notices.length) return null;
  return (
    <InNoticeColumn>
      {notices.map((notice) => (
        <div
          key={notice.id}
          role="status"
          data-testid="mark-all-read-toast"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            dismissMarkAllReadNotice(notice.id);
          }}
          className="pointer-events-auto flex items-start justify-between gap-3 rounded-xl bg-popover px-4 py-3 text-card-foreground shadow-elevated hairline animate-fade-in"
        >
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium leading-snug">
              Marked {notice.count} {notice.count === 1 ? "conversation" : "conversations"} as read
            </div>
            <div className="mt-2.5 flex items-center gap-2">
              <button
                type="button"
                disabled={busyId === notice.id}
                onClick={() => {
                  setBusyId(notice.id);
                  void undoMarkAllRead(notice)
                    .catch(reportError("Couldn't restore unread status"))
                    .finally(() => setBusyId((current) => (current === notice.id ? null : current)));
                }}
                className="inline-flex h-7 items-center justify-center rounded-full bg-veil-strong px-3.5 text-xs font-medium text-foreground/90 transition-colors hover:bg-veil-raised hover:text-foreground disabled:opacity-60"
              >
                Undo
              </button>
            </div>
          </div>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => dismissMarkAllReadNotice(notice.id)}
            className="rounded-sm p-0.5 text-faint transition-colors hover:bg-veil-strong hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        </div>
      ))}
    </InNoticeColumn>
  );
}

// ---- Sidebar View popover

const GROUP_BY_OPTIONS: readonly { id: SidebarGroupBy; label: string }[] = [
  { id: "project", label: "Project" },
  { id: "repo", label: "Repo" },
  { id: "environment", label: "Environment" },
  { id: "status", label: "Status" },
  { id: "none", label: "None" },
];

const SORT_BY_OPTIONS: readonly { id: "updated" | "created" | "custom"; label: string }[] = [
  { id: "updated", label: "Last Updated" },
  { id: "created", label: "Last Prompt" },
  { id: "custom", label: "Manual Order" },
];

const LAST_ACTIVITY_OPTIONS: readonly { id: SidebarLastActivity; label: string }[] = [
  { id: "any", label: "Any time" },
  { id: "7d", label: "7 days" },
  { id: "14d", label: "14 days" },
  { id: "21d", label: "21 days" },
];

const ENVIRONMENT_OPTIONS: readonly { id: SidebarEnvironmentFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "local", label: "This Computer" },
  { id: "remote", label: "Remote" },
];

const LAST_ACTIVITY_MS: Record<Exclude<SidebarLastActivity, "any">, number> = {
  "7d": 7 * 24 * 60 * 60 * 1000,
  "14d": 14 * 24 * 60 * 60 * 1000,
  "21d": 21 * 24 * 60 * 60 * 1000,
};

/** Whether a local session passes the View popover's Advanced → Filters settings. */
export function passesSidebarViewFilters(
  session: SessionEntry,
  prefs: Pick<Prefs, "sidebarLastActivity" | "sidebarShowAutomations" | "sidebarShowPlugins">,
  selectedId: string | null,
  now = Date.now(),
): boolean {
  if (session.id === selectedId) return true;
  if (!prefs.sidebarShowAutomations && (session.automation || session.botDuty)) return false;
  if (!prefs.sidebarShowPlugins && (session.bot || session.botStarted)) return false;
  if (prefs.sidebarLastActivity !== "any") {
    const ts = Date.parse(conversationTime(session)) || Date.parse(session.modified) || Date.parse(session.created) || 0;
    if (ts > 0 && now - ts > LAST_ACTIVITY_MS[prefs.sidebarLastActivity]) return false;
  }
  return true;
}

function applyGroupBy(groupBy: SidebarGroupBy) {
  if (groupBy === "status") {
    setPrefs({ sidebarLayout: "status", sidebarGroupBy: "status" });
  } else if (groupBy === "none") {
    setPrefs({ sidebarLayout: "list", sidebarGroupBy: "none" });
  } else {
    setPrefs({ sidebarLayout: "simple", sidebarGroupBy: groupBy });
  }
}

/** Compact iOS-style pill toggle rendered inside a `menuitemcheckbox` row (no nested button). */
function ViewSwitch({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      data-state={checked ? "checked" : "unchecked"}
      className={cn(
        "ml-auto inline-flex h-[18px] w-8 shrink-0 items-center rounded-full border border-transparent transition-colors",
        checked ? "bg-accent" : "bg-(--switch-off) shadow-hairline",
      )}
    >
      <span
        className={cn(
          "block size-3.5 rounded-full bg-white shadow-button transition-transform",
          checked ? "translate-x-[15px]" : "translate-x-[1px]",
        )}
      />
    </span>
  );
}

/**
 * Compact 4-row Sidebar View popover (`Group By >`, `Sort By >`, `Archived Only`,
 * collapsible `Advanced ⌄`) with nested hover/click flyout submenus for Filters,
 * Subtitle, Decorations, Auto Pin, and Mark All as Read with Undo toast.
 */
export function ViewMenu() {
  const filter = useSidebarFilter();
  const prefs = usePrefs();
  const { showArchived } = useSessionStore();
  const order = useSidebarOrder();
  const menu = useRowMenu();
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const groupBy = effectiveSidebarGroupBy(prefs);
  const groupLabel = GROUP_BY_OPTIONS.find((item) => item.id === groupBy)?.label ?? "Project";

  const activeSort: "updated" | "created" | "custom" = order.custom
    ? "custom"
    : prefs.sidebarSort === "created"
      ? "created"
      : "updated";
  const sortLabel = SORT_BY_OPTIONS.find((item) => item.id === activeSort)?.label ?? "Last Updated";

  const lastActivityLabel = LAST_ACTIVITY_OPTIONS.find((item) => item.id === prefs.sidebarLastActivity)?.label ?? "Any time";
  const envLabel = ENVIRONMENT_OPTIONS.find((item) => item.id === prefs.sidebarEnvironment)?.label ?? "All";

  const showing = SIDEBAR_FILTERS.find((entry) => entry.id === filter.filter)!.label;
  const hasAdvancedFilter =
    prefs.sidebarLastActivity !== "any" ||
    prefs.sidebarEnvironment !== "all" ||
    !prefs.sidebarShowAutomations ||
    !prefs.sidebarShowPlugins;
  const label =
    filter.filter !== "all"
      ? `View: showing ${showing}`
      : prefs.sidebarProject
        ? "View: filtered by project"
        : showArchived
          ? "View: showing archived"
          : hasAdvancedFilter
            ? "View: filtered"
            : "View";
  const busy = !order.loaded || order.pending;

  const handleOpenChange = (open: boolean) => {
    menu.root.onOpenChange(open);
    if (!open) setAdvancedOpen(false);
  };

  return (
    <>
      <DropdownMenu open={menu.root.open} onOpenChange={handleOpenChange}>
        <DropdownMenuTrigger asChild {...menu.trigger}>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            title={label}
            className={cn(
              "rounded-md transition-colors focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              filter.active || showArchived || hasAdvancedFilter
                ? "bg-veil-raised text-foreground"
                : "text-faint hover:bg-surface-hover hover:text-foreground",
            )}
            data-testid="sidebar-filter"
            data-filter={filter.filter}
          >
            <SlidersHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={6} className="w-[244px] rounded-xl p-1.5" data-testid="sidebar-view-popover">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-1.5 [&>svg:last-child]:ml-1">
              <span className="min-w-0 flex-1 truncate">Group By</span>
              <span className="shrink-0 pl-2 text-xs text-muted-foreground">{groupLabel}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-44 rounded-xl p-1.5" sideOffset={6}>
              {GROUP_BY_OPTIONS.map((option) => (
                <DropdownMenuItem
                  key={option.id}
                  role="menuitemradio"
                  aria-checked={groupBy === option.id}
                  onSelect={() => applyGroupBy(option.id)}
                >
                  <span className={cn("min-w-0 flex-1 truncate", groupBy === option.id && "font-medium text-foreground")}>{option.label}</span>
                  {groupBy === option.id && <Check className="ml-auto size-3.5! text-foreground!" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-1.5 [&>svg:last-child]:ml-1">
              <span className="min-w-0 flex-1 truncate">Sort By</span>
              <span className="shrink-0 pl-2 text-xs text-muted-foreground">{sortLabel}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-44 rounded-xl p-1.5" sideOffset={6}>
              {SORT_BY_OPTIONS.map((option) => (
                <DropdownMenuItem
                  key={option.id}
                  role="menuitemradio"
                  aria-checked={activeSort === option.id}
                  disabled={busy}
                  onSelect={() => void selectSidebarSort(option.id)}
                >
                  <span className={cn("min-w-0 flex-1 truncate", activeSort === option.id && "font-medium text-foreground")}>{option.label}</span>
                  {activeSort === option.id && <Check className="ml-auto size-3.5! text-foreground!" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuItem
            role="menuitemcheckbox"
            aria-checked={showArchived}
            onSelect={() => setShowArchived(!showArchived)}
          >
            <span className="min-w-0 flex-1 truncate">Archived Only</span>
            <ViewSwitch checked={showArchived} />
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem
            aria-expanded={advancedOpen}
            data-testid="view-advanced-toggle"
            onSelect={(event) => {
              event.preventDefault();
              setAdvancedOpen((prev) => !prev);
            }}
          >
            <span className="min-w-0 flex-1 truncate">Advanced</span>
            <ChevronDown className={cn("ml-auto size-3.5! text-faint! transition-transform duration-150", advancedOpen && "rotate-180")} />
          </DropdownMenuItem>

          {advancedOpen && (
            <>
              <DropdownMenuSeparator />

              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span className="min-w-0 flex-1 truncate">Filters</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-[228px] rounded-xl p-1.5" sideOffset={6}>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="gap-1.5 [&>svg:last-child]:ml-1">
                      <span className="min-w-0 flex-1 truncate">Last Activity</span>
                      <span className="shrink-0 pl-2 text-xs text-muted-foreground">{lastActivityLabel}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-40 rounded-xl p-1.5" sideOffset={6}>
                      {LAST_ACTIVITY_OPTIONS.map((option) => (
                        <DropdownMenuItem
                          key={option.id}
                          role="menuitemradio"
                          aria-checked={prefs.sidebarLastActivity === option.id}
                          onSelect={() => setPrefs({ sidebarLastActivity: option.id })}
                        >
                          <span className={cn("min-w-0 flex-1 truncate", prefs.sidebarLastActivity === option.id && "font-medium text-foreground")}>{option.label}</span>
                          {prefs.sidebarLastActivity === option.id && <Check className="ml-auto size-3.5! text-foreground!" />}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>

                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="gap-1.5 [&>svg:last-child]:ml-1">
                      <span className="min-w-0 flex-1 truncate">Environment</span>
                      <span className="shrink-0 pl-2 text-xs text-muted-foreground">{envLabel}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-44 rounded-xl p-1.5" sideOffset={6}>
                      {ENVIRONMENT_OPTIONS.map((option) => (
                        <DropdownMenuItem
                          key={option.id}
                          role="menuitemradio"
                          aria-checked={prefs.sidebarEnvironment === option.id}
                          onSelect={() => setPrefs({ sidebarEnvironment: option.id })}
                        >
                          {option.id === "local" && <Monitor className="size-3.5!" />}
                          {option.id === "remote" && <Cloud className="size-3.5!" />}
                          <span className={cn("min-w-0 flex-1 truncate", prefs.sidebarEnvironment === option.id && "font-medium text-foreground")}>{option.label}</span>
                          {prefs.sidebarEnvironment === option.id && <Check className="ml-auto size-3.5! text-foreground!" />}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>

                  <DropdownMenuItem
                    role="menuitemcheckbox"
                    aria-checked={prefs.sidebarShowAutomations}
                    onSelect={(event) => {
                      event.preventDefault();
                      setPrefs({ sidebarShowAutomations: !prefs.sidebarShowAutomations });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">Show Automations</span>
                    <ViewSwitch checked={prefs.sidebarShowAutomations} />
                  </DropdownMenuItem>

                  <DropdownMenuItem
                    role="menuitemcheckbox"
                    aria-checked={prefs.sidebarShowPlugins}
                    onSelect={(event) => {
                      event.preventDefault();
                      setPrefs({ sidebarShowPlugins: !prefs.sidebarShowPlugins });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">Show Plugins</span>
                    <ViewSwitch checked={prefs.sidebarShowPlugins} />
                  </DropdownMenuItem>

                  <DropdownMenuSeparator />

                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="gap-1.5 [&>svg:last-child]:ml-1">
                      <span className="min-w-0 flex-1 truncate">Show</span>
                      <span className="shrink-0 pl-2 text-xs text-muted-foreground">{showing}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-44 rounded-xl p-1.5" sideOffset={6}>
                      {SIDEBAR_FILTERS.map((entry) => (
                        <DropdownMenuItem
                          key={entry.id}
                          role="menuitemradio"
                          aria-checked={filter.filter === entry.id}
                          onSelect={() => setSidebarFilter(entry.id)}
                        >
                          <span className={cn("min-w-0 flex-1 truncate", filter.filter === entry.id && "font-medium text-foreground")}>{entry.label}</span>
                          {filter.filter === entry.id && <Check className="ml-auto size-3.5! text-foreground!" />}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>

                  <ProjectFilterMenu />
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span className="min-w-0 flex-1 truncate">Subtitle</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-48 rounded-xl p-1.5" sideOffset={6}>
                  <DropdownMenuItem
                    role="menuitemcheckbox"
                    aria-checked={prefs.sidebarSubtitleWorktree}
                    onSelect={(event) => {
                      event.preventDefault();
                      setPrefs({ sidebarSubtitleWorktree: !prefs.sidebarSubtitleWorktree });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">Worktree</span>
                    <ViewSwitch checked={prefs.sidebarSubtitleWorktree} />
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span className="min-w-0 flex-1 truncate">Decorations</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-48 rounded-xl p-1.5" sideOffset={6}>
                  <DropdownMenuItem
                    role="menuitemcheckbox"
                    aria-checked={prefs.sidebarDecorationsPr}
                    onSelect={(event) => {
                      event.preventDefault();
                      setPrefs({ sidebarDecorationsPr: !prefs.sidebarDecorationsPr });
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">Pull Requests</span>
                    <ViewSwitch checked={prefs.sidebarDecorationsPr} />
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>

              <DropdownMenuItem
                role="menuitemcheckbox"
                aria-checked={prefs.sidebarAutoPin}
                onSelect={(event) => {
                  event.preventDefault();
                  setPrefs({ sidebarAutoPin: !prefs.sidebarAutoPin });
                }}
              >
                <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 truncate">
                  <span className="truncate">Auto Pin</span>
                  <WithTooltip label="Automatically pin conversations when you send a message">
                    <span
                      aria-label="Automatically pin conversations when you send a message"
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-veil-raised text-faint"
                    >
                      <Info className="size-3!" />
                    </span>
                  </WithTooltip>
                </span>
                <ViewSwitch checked={prefs.sidebarAutoPin} />
              </DropdownMenuItem>

              <DropdownMenuItem
                onSelect={() => {
                  void markAllReadWithUndo().catch(reportError("Couldn't mark conversations as read"));
                }}
              >
                <span className="min-w-0 flex-1 truncate">Mark All as Read</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <MarkAllReadNotices />
    </>
  );
}

/** Project names and paths are searchable; looking at cloud projects never starts them. */
function ProjectFilterMenu() {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const { sidebarProject } = usePrefs();
  const store = useSessionStore();
  const cloud = useCloudProjectChoices();
  const { visibleIds } = useOrganizationVisibility();
  const choices = new Map<string, string>();
  for (const project of store.projects) {
    if (canonicalProject(project.path) !== (store.chatsPath && canonicalProject(store.chatsPath))) choices.set(canonicalProject(project.path), project.name);
  }
  for (const session of store.sessions) {
    const path = sidebarProjectOf(session, store.chatsPath, store);
    if (path && !choices.has(path)) choices.set(path, path.split(/[\\/]/).filter(Boolean).pop() || path);
  }
  for (const org of cloud) if (visibleIds.has(org.orgId)) {
    for (const project of org.projects) choices.set(project.key, `${project.fullName} · ${org.orgName}`);
  }
  if (sidebarProject && !choices.has(sidebarProject)) choices.set(sidebarProject, sidebarProject.split(/[\\/]/).filter(Boolean).pop() || sidebarProject);
  const matching = [...choices].filter(([path, name]) => `${name} ${path}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())).sort((a, b) => a[1].localeCompare(b[1]));
  const keepSearchFocus = (event: PointerEvent) => {
    // A pointer leaving a formerly hovered result also moves Radix focus.
    // Protect both leave and move while typing; clicking a result still selects it.
    if (query && document.activeElement === search.current) event.preventDefault();
  };
  return <DropdownMenuSub onOpenChange={(open) => {
    setQuery("");
    // Radix's submenu autofocus runs during mount; focus the editable field afterwards.
    if (open) window.setTimeout(() => search.current?.focus(), 0);
  }}>
    <DropdownMenuSubTrigger className="gap-1.5 [&>svg:last-child]:ml-1">
      <ListFilter className="size-3.5!" />
      <span className="min-w-0 flex-1 truncate">Project</span>
      <span className="max-w-20 shrink-0 truncate pl-1 text-right text-xs text-muted-foreground">{sidebarProject ? choices.get(sidebarProject) ?? "1 project" : "All"}</span>
    </DropdownMenuSubTrigger>
    <DropdownMenuSubContent ref={content} className="w-64 rounded-xl p-1.5" sideOffset={6} onPointerMoveCapture={keepSearchFocus} onKeyDown={(event) => {
      if (event.key === "ArrowUp" && event.target === content.current?.querySelector('[role="menuitemradio"]')) {
        event.preventDefault(); search.current?.focus();
      }
    }}>
      <input ref={search} aria-label="Search projects" placeholder="Search projects…" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
        if (event.key === "Escape") return;
        event.stopPropagation();
        if (event.key === "ArrowDown" || event.key === "Tab") {
          event.preventDefault();
          const items = content.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
          items?.[event.shiftKey ? items.length - 1 : 0]?.focus();
        }
      }} className="mb-1 w-full rounded-md bg-well px-2 py-1.5 text-sm outline-none focus:ring-1 focus:ring-ring" />
      <DropdownMenuItem role="menuitemradio" aria-checked={!sidebarProject} onPointerLeave={keepSearchFocus} onSelect={() => setPrefs({ sidebarProject: null })}>
        {!sidebarProject ? <Check className="size-3.5!" /> : <span className="size-3.5" />}All projects
      </DropdownMenuItem>
      <div className="max-h-64 overflow-y-auto">
        {matching.map(([path, name]) => <DropdownMenuItem key={path} role="menuitemradio" aria-checked={sidebarProject === path} onPointerLeave={keepSearchFocus} onSelect={() => setPrefs({ sidebarProject: path })} title={path}>
          {sidebarProject === path ? <Check className="size-3.5!" /> : <span className="size-3.5" />}<span className="truncate">{name}</span>
        </DropdownMenuItem>)}
        {!matching.length && <p className="px-2 py-2 text-xs text-muted-foreground">No matching projects.</p>}
      </div>
    </DropdownMenuSubContent>
  </DropdownMenuSub>;
}
