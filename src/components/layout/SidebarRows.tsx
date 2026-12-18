import { useLayoutEffect, useRef, type HTMLAttributes, type ReactNode, type Ref } from "react";
import { Archive, ArrowUp, ChevronDown, FileCode2, FileDiff, GitPullRequest, Globe, Lock, Pin, ScrollText, Terminal, TriangleAlert, X } from "@/icons";
import { fileChipIcon } from "@/components/chat/FileChip";
import { AgentMark, agentName } from "@/components/AgentMark";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/menu";
import { actionRow, yieldsToRowActions } from "@/components/layout/RowActions";
import { formatSize } from "@/lib/workspaceSizes";
import type { WorkspaceState } from "@/types/session";
import { cn } from "@/lib/cn";
import { recentTime } from "@/lib/time";
import { isSwarmWorkerTab } from "@/lib/tabFront";
import { TAB_STATUS_LABEL, type TabStatus } from "@/types/session";
import { StatusPinwheel, type PinwheelState } from "@/components/ui/StatusPinwheel";

/**
 * Row building blocks for the sidebar navigation tree.
 *
 * These pieces draw rows and nothing else: they take plain values (labels,
 * counts, statuses, flags) and callbacks, never a session, workspace or tab
 * record, and never call a store or a backend. The local tree in
 * `SidebarTree.tsx` wires them to local sessions, and other tree sections can
 * render their own records from the same pieces so every row looks and
 * behaves alike.
 *
 * The tree has two row levels above tabs: a "group" row (a workspace) and an
 * "item" row (a session). Tabs draw as {@link TabRow}s under an item.
 */

/** Chevron that expands or collapses one tree node. `data-tree-toggle` is read by tree keyboard navigation. */
export function TreeToggle({ expanded, label, onToggle, className }: { expanded: boolean; label: string; onToggle: () => void; className?: string }) {
  return (
    <button
      type="button"
      data-tree-toggle
      aria-label={`${expanded ? "Collapse" : "Expand"} ${label}`}
      onClick={onToggle}
      className={cn("shrink-0 rounded-sm p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40", className)}
    >
      <ChevronDown className={cn("size-3 shrink-0 text-faint transition-transform", !expanded && "-rotate-90")} />
    </button>
  );
}

/** One expandable tree node: its row, anything drawn under the row, and its {@link TreeGroup}. */
export function TreeNode({ label, expanded, children }: { label: string; expanded: boolean; children: ReactNode }) {
  return (
    <div role="treeitem" aria-label={label} aria-expanded={expanded} className="min-w-0">
      {children}
    </div>
  );
}

const TREE_ROW = {
  group: {
    base: "relative flex min-h-8 items-center gap-1.5 rounded-lg pr-1 text-sm text-muted-foreground",
    selected: "bg-selected/60",
    idle: "hover:bg-surface-hover",
  },
  item: {
    base: "relative flex min-h-8 cursor-default items-center gap-1.5 rounded-lg pr-1 outline-none",
    selected: "bg-selected",
    idle: "hover:bg-surface-hover",
  },
} as const;

/**
 * The visible row of a {@link TreeNode}. A "group" row is a workspace and an
 * "item" row is a session; `selected` marks the active workspace or the
 * selected session. Trailing content can yield to a {@link RowActions} toolbar.
 */
export function TreeRow({ level, selected, children, ...props }: { level: keyof typeof TREE_ROW; selected: boolean } & HTMLAttributes<HTMLDivElement>) {
  const style = TREE_ROW[level];
  return (
    <div {...props} data-tree-row data-row-selected={selected ? "true" : undefined} className={cn(actionRow, style.base, selected ? style.selected : style.idle)}>
      {children}
    </div>
  );
}

/** The children of a {@link TreeNode}. Collapsed groups stay mounted but hidden. */
export function TreeGroup({ expanded, className, children }: { expanded: boolean; className: string; children: ReactNode }) {
  return (
    <div hidden={!expanded} className={cn(className, !expanded && "hidden")} role="group">
      {children}
    </div>
  );
}

/** The pinwheel a tab's status shows; a finished or idle tab shows none. */
export const TAB_PINWHEEL: Partial<Record<TabStatus, PinwheelState>> = {
  in_progress: "working",
  waiting: "needs-you",
};

/**
 * A tab's icon, or the status pinwheel in its place while the tab is working or waiting on the reader. Both are the
 * same size, so a tab changing state never moves its title.
 */
export function TabStatusMark({ status, children }: { status: TabStatus | null | undefined; children: ReactNode }) {
  const state = status ? TAB_PINWHEEL[status] : undefined;
  return state ? <StatusPinwheel state={state} decorative /> : <>{children}</>;
}

/**
 * Deduplicate providers across a session's tabs in chronological order, placing
 * the active tab's provider last so it renders on top/front of an overlapping icon stack.
 */
export function uniqueProviderStack(
  tabs: readonly { harness: string; id?: string; tabId?: string; swarmWorker?: string | null; front?: string | null }[],
  activeTabId?: string | null,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  let activeProvider: string | null = null;
  for (const tab of tabs) {
    // Swarm workers and plain shells are not providers the chat switched to.
    if (tab.front === "terminal" || isSwarmWorkerTab(tab)) continue;
    const id = tab.harness?.trim().toLowerCase();
    if (!id) continue;
    const key = tab.id ?? tab.tabId;
    if (activeTabId && key === activeTabId) activeProvider = id;
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }
  if (activeProvider && ordered.length > 1 && ordered[ordered.length - 1] !== activeProvider) {
    return [...ordered.filter((p) => p !== activeProvider), activeProvider];
  }
  return ordered;
}

/** Every row's provider slot is this wide (two 18px badges overlapping by 6px), so the titles after it line up. */
export const PROVIDER_SLOT_WIDTH = "w-[30px]";

/**
 * Compact provider brand icon(s) rendered inline inside a single session row, always in a
 * slot of the same width (PROVIDER_SLOT_WIDTH) so every row's title starts at the same place.
 * - 1 provider: a single crisp brand mark at the start of the slot.
 * - 2 providers: overlapping circular badges with cutout rings, active provider on top.
 * - 3+ providers: the active provider's badge + a clickable `+N` pill popover listing all providers.
 */
export function ProviderIconStack({
  providers,
  selected = false,
  onSelectRow,
}: {
  providers: readonly string[];
  selected?: boolean;
  onSelectRow?: (event: React.MouseEvent<HTMLSpanElement>) => void;
}) {
  if (providers.length === 0) return null;
  // Two badges fill the slot: beyond two, the active one and a count.
  const maxVisible = providers.length > 2 ? 1 : 2;
  const chain = providers
    .map((id, idx) => `${agentName(id)}${providers.length > 1 && idx === providers.length - 1 ? " (active)" : ""}`)
    .join(" → ");
  const tooltip = providers.length > maxVisible ? `${providers.length} providers: ${chain}` : chain;

  if (providers.length === 1) {
    return (
      <span
        data-testid="provider-icon-stack"
        data-providers={providers[0]}
        title={tooltip}
        className={cn("inline-flex shrink-0 items-center", PROVIDER_SLOT_WIDTH)}
      >
        <span className="inline-flex size-[18px] shrink-0 items-center justify-center">
          <AgentMark id={providers[0]} className="size-3.5 shrink-0" decorative brand />
        </span>
      </span>
    );
  }

  const visible = providers.slice(-maxVisible);
  const extra = providers.length - visible.length;
  const ringClass = selected ? "ring-selected" : "ring-background";

  return (
    <span
      data-testid="provider-icon-stack"
      data-providers={providers.join(",")}
      title={tooltip}
      aria-label={`Providers: ${tooltip}`}
      onClick={onSelectRow}
      className={cn("inline-flex shrink-0 items-center -space-x-1.5", PROVIDER_SLOT_WIDTH, onSelectRow && "cursor-pointer")}
    >
      {visible.map((id, idx) => {
        const isFront = idx === visible.length - 1;
        return (
          <span
            key={id}
            style={{ zIndex: idx + 1 }}
            className={cn(
              "relative inline-flex size-[18px] shrink-0 items-center justify-center rounded-full bg-popover ring-[1.5px]",
              ringClass,
              isFront && "shadow-xs",
            )}
          >
            <AgentMark id={id} className="size-2.5 shrink-0" decorative brand />
          </span>
        );
      })}
      {extra > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-testid="provider-icon-overflow"
              aria-label={`Show all ${providers.length} providers`}
              title={`+${extra} more · ${chain}`}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              style={{ zIndex: visible.length + 1 }}
              className={cn(
                "relative inline-flex h-[18px] min-w-[18px] shrink-0 cursor-pointer items-center justify-center rounded-full bg-veil-raised px-1 text-3xs font-semibold text-muted-foreground ring-[1.5px] outline-none transition-colors hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
                ringClass,
              )}
            >
              +{extra}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            className="w-52 rounded-xl p-1.5"
            onClick={(event) => event.stopPropagation()}
            data-testid="provider-icon-overflow-menu"
          >
            <DropdownMenuLabel className="text-2xs text-faint">
              {providers.length} providers used
            </DropdownMenuLabel>
            {providers.map((id, idx) => {
              const isActive = idx === providers.length - 1;
              return (
                <DropdownMenuItem key={`${id}-${idx}`} className="gap-2 text-xs">
                  <AgentMark id={id} className="size-3.5 shrink-0" decorative brand />
                  <span className="min-w-0 flex-1 truncate">{agentName(id)}</span>
                  {isActive && <span className="shrink-0 text-2xs font-medium text-add">Active</span>}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
}

/** A tree row's status slot: the pinwheel while working or waiting, empty otherwise, always the same size. */
export function StatusStripe({ status }: { status: TabStatus }) {
  const state = TAB_PINWHEEL[status];
  return (
    <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center">
      {state ? <StatusPinwheel state={state} decorative /> : null}
    </span>
  );
}

/** Small tag after a row's label, such as a workspace kind; `mono` draws a truncated branch name. */
export function RowChip({ mono, title, children }: { mono?: boolean; title?: string; children: ReactNode }) {
  return (
    <span title={title} className={mono ? "max-w-20 shrink-0 truncate rounded-sm bg-veil-raised px-1.5 font-mono text-xs text-faint" : "shrink-0 rounded-sm bg-veil-raised px-1.5 text-xs text-faint"}>
      {children}
    </span>
  );
}

const STATE_TONE: Record<WorkspaceState, string> = {
  clean: "text-faint",
  merged: "text-merged",
  uncommitted: "text-warning",
  unmerged: "text-warning",
  unknown: "text-faint",
};

const STATE_MEANING: Record<WorkspaceState, string> = {
  clean: "Nothing uncommitted and nothing of its own to merge",
  merged: "Its commits are in the default branch",
  uncommitted: "Has uncommitted or stashed work",
  unmerged: "Has commits that are not in the default branch, as far as is known without fetching",
  unknown: "Could not be read",
};

/** A workspace's state in one word, and what it takes on disk once that is known. */
export function WorkspaceFacts({ state, bytes }: { state?: WorkspaceState; bytes?: number }) {
  if (!state && typeof bytes !== "number") return null;
  return (
    <span className={cn("flex shrink-0 items-center gap-1 text-xs", yieldsToRowActions)}>
      {state ? (
        <span className={STATE_TONE[state]} title={STATE_MEANING[state]}>
          {state}
        </span>
      ) : null}
      {typeof bytes === "number" ? (
        <span className="tabular-nums text-faint" title="Size on disk">
          {formatSize(bytes)}
        </span>
      ) : null}
    </span>
  );
}

/** Added and deleted lines plus unpushed commits. Draws nothing when all are zero. */
export function DiffStats({ additions, deletions, unpushed, coloured = true, yields = true }: { additions: number; deletions: number; unpushed: number; coloured?: boolean; yields?: boolean }) {
  if (!additions && !deletions && !unpushed) return null;
  return (
    <span className={cn("flex shrink-0 items-center gap-1 tabular-nums", yields && yieldsToRowActions)}>
      {additions > 0 ? <span className={coloured ? "text-add" : "text-faint"}>+{additions}</span> : null}
      {deletions > 0 ? <span className={coloured ? "text-destructive" : "text-faint"}>−{deletions}</span> : null}
      {unpushed > 0 ? (
        <span className="flex items-center text-warning" title={`${unpushed} unpushed commit${unpushed === 1 ? "" : "s"}`}>
          <ArrowUp className="size-3" />
          {unpushed}
        </span>
      ) : null}
    </span>
  );
}

/** Relative age of a row's last activity, up to six days, which gives way to the row's toolbar. Older rows show none. */
export function RowTime({ at, className = "text-xs", yields = true }: { at: string; className?: string; yields?: boolean }) {
  const age = recentTime(at);
  if (!age) return null;
  return (
    <span className={cn("shrink-0", className, "tabular-nums text-faint", yields && yieldsToRowActions)}>
      {age}
    </span>
  );
}

/** A group row's label as a plain button, for rows whose name cannot be edited. */
export function GroupTitle({ label, onActivate }: { label: string; onActivate: () => void }) {
  return (
    <button type="button" data-row-trigger onClick={onActivate} className="min-w-0 flex-1 truncate rounded-sm text-left font-mono text-foreground/90 outline-none">{label}</button>
  );
}

/**
 * Keeps the first `chars` characters of a truncating label in view: `holder`
 * (the flex item around `label`) gets that much as its minimum width, so the
 * row's shrinkable trailing chips give way before the label does. The width is
 * measured from those characters laid out, so it is exact for the font in use. Does
 * nothing without `chars`, or where nothing is laid out (tests).
 */
function useLabelFloor(text: string, chars: number | undefined) {
  const holder = useRef<HTMLButtonElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const box = holder.current;
    const span = label.current;
    if (!chars || !box || !span) return;
    const measure = () => {
      // A hidden copy of the leading characters, in the label's own font: the
      // label itself only reports what its ellipsis leaves showing.
      const probe = document.createElement("span");
      probe.textContent = text.slice(0, chars);
      probe.className = span.className;
      probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;white-space:pre;overflow:visible;max-width:none;flex:none";
      span.after(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      if (!width) return;
      // What precedes the label (pin, archive marks), the characters, and room for the ellipsis when more follow.
      const lead = span.getBoundingClientRect().left - box.getBoundingClientRect().left;
      const ellipsis = text.length > chars ? parseFloat(getComputedStyle(span).fontSize) : 0;
      box.style.minWidth = `${Math.ceil(lead + width + ellipsis)}px`;
    };
    measure();
    // The first measure may be in a fallback font.
    let live = true;
    void document.fonts?.ready.then(() => live && measure());
    return () => {
      live = false;
      box.style.minWidth = "";
    };
  }, [text, chars]);
  return { holder, label };
}

/**
 * An item row's label: opens the item, with pinned and archived marks and an
 * optional branch chip. `minChars` keeps that many leading characters visible
 * in a row whose trailing chips can shrink (cloud rows).
 */
export function ItemTitle({ title, pinned, archived, badge, minChars, onActivate }: { title: string; pinned?: boolean; archived?: boolean; badge?: string | null; minChars?: number; onActivate: () => void }) {
  const floor = useLabelFloor(title, minChars);
  return (
    <button
      ref={floor.holder}
      type="button"
      data-row-trigger
      onClick={onActivate}
      className="flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left outline-none"
      title={title}
    >
      {pinned ? <Pin className="size-3 shrink-0 text-faint" /> : null}
      {archived ? <Archive className="size-3 shrink-0 text-faint" aria-label="Archived session" /> : null}
      <span ref={floor.label} className="min-w-0 flex-1 truncate text-sm">{title}</span>
      {badge ? <RowChip mono>{badge}</RowChip> : null}
    </button>
  );
}

const TAB_ROW = {
  agent: {
    row: "group/tab relative flex min-h-8 min-w-0 cursor-default items-center gap-2 rounded-lg px-2 py-1 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
    idle: "text-foreground/85 hover:bg-surface-hover hover:text-foreground",
    close: "pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-faint opacity-0 transition-opacity hover:bg-veil-strong hover:text-foreground group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
  },
  peer: {
    row: "group/tab relative flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
    idle: "text-muted-foreground hover:bg-surface-hover",
    close: "pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-faint opacity-0 transition-opacity hover:bg-veil-strong hover:text-foreground group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
  },
} as const;

/** Props a menu trigger (`asChild`) or a caller may add to a tab row's element. */
type TabRowPassThrough = Omit<HTMLAttributes<HTMLDivElement>, "id" | "title" | "className" | "children" | "onClick" | "onAuxClick"> & {
  ref?: Ref<HTMLDivElement>;
};

export interface TabRowProps extends TabRowPassThrough {
  /** "agent" draws a conversation tab; "peer" draws a shell or browser tab. */
  tone: keyof typeof TAB_ROW;
  /** DOM id of the row, which the tab panel's `aria-labelledby` points at. */
  nodeId: string;
  /** DOM id of the panel the tab shows. */
  panelId: string;
  label: string;
  title: string;
  selected: boolean;
  closeLabel: string;
  onOpen: () => void;
  /** Absent when this reader may not close the tab (a cloud tab for anyone but a workspace manager): no close button is drawn. */
  onClose?: () => void;
  /** Pinned in its workspace's row of tabs: listed first, and marked. */
  pinned?: boolean;
  children: ReactNode;
}

/**
 * One tab under an item row. Opens on click, Enter or Space, and closes on a
 * middle click or its hover close button. Remaining props (a context menu
 * trigger's handlers and ref, `aria-description`) land on the row element.
 */
export function TabRow({ tone, nodeId, panelId, label, title, selected, closeLabel, onOpen, onClose, pinned, children, onKeyDown, ...rest }: TabRowProps) {
  const style = TAB_ROW[tone];
  return (
    <div
      {...rest}
      role="treeitem"
      id={nodeId}
      aria-controls={panelId}
      aria-label={label}
      aria-selected={selected}
      tabIndex={0}
      title={title}
      onClick={onOpen}
      onAuxClick={(event) => event.button === 1 && onClose?.()}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className={cn(style.row, selected ? "bg-selected text-foreground" : style.idle)}
    >
      {children}
      {pinned ? <Pin className="size-3 shrink-0 text-faint" aria-label="Pinned tab" /> : null}
      {onClose && (
        <button
          type="button"
          aria-label={closeLabel}
          onClick={(event) => {
            event.stopPropagation();
            onClose();
          }}
          className={style.close}
        >
          <X className="size-3" />
        </button>
      )}
    </div>
  );
}

type TabRowBase = Omit<TabRowProps, "tone" | "label" | "title" | "closeLabel" | "children">;

/** A conversation tab: its agent, status, and whether mobile is driving it or it shows the terminal view. */
export function AgentTabRow({ harness, label, status, mobileDriven, terminalView, ...row }: TabRowBase & {
  harness: string;
  label: string;
  status: TabStatus;
  mobileDriven: boolean;
  terminalView: boolean;
}) {
  return (
    <TabRow
      {...row}
      tone="agent"
      label={label}
      aria-description={agentName(harness)}
      title={`${label} · ${TAB_STATUS_LABEL[status]}`}
      closeLabel={`Close ${label}`}
    >
      <span role="img" aria-label={TAB_STATUS_LABEL[status]} className="sr-only" />
      <TabStatusMark status={status}>
        <AgentMark id={harness} className="size-3.5 shrink-0" decorative brand />
      </TabStatusMark>
      <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
      {mobileDriven ? <Lock className="size-3 shrink-0 text-warning" aria-label="Mobile is driving this terminal" /> : null}
      {terminalView ? <Terminal className="size-3 shrink-0 text-faint" aria-label="In terminal view" /> : null}
    </TabRow>
  );
}

/**
 * A terminal tab; an exited shell stays listed, struck through.
 *
 * `agent` is the agent in front of the terminal when that is one the app
 * draws by its mark and has no chat for (#437): the row is then that agent's,
 * and still a terminal's to open.
 */
export function ShellTabRow({ title, exited, agent, ...row }: TabRowBase & { title: string; exited: boolean; agent?: string | null }) {
  return (
    <TabRow
      {...row}
      tone="peer"
      label={`${title}${exited ? ", exited" : ""}`}
      aria-description={agent ? `${agentName(agent)}, running in a terminal` : undefined}
      title={agent ? `${title} · running in this terminal` : title}
      closeLabel={`Close ${title} terminal tab`}
    >
      {agent ? <AgentMark id={agent} className="size-3.5 shrink-0" decorative /> : <Terminal className="size-3.5 shrink-0" />}
      <span className={cn("min-w-0 flex-1 truncate", exited && "text-faint line-through")}>{title}</span>
    </TabRow>
  );
}

/** A browser page tab; `agentTarget` marks the page agents act on. */
export function BrowserTabRow({ label, url, agentTarget, ...row }: TabRowBase & { label: string; url: string; agentTarget: boolean }) {
  return (
    <TabRow {...row} tone="peer" label={`${label} browser page`} title={url || label} closeLabel={`Close ${label} browser page`}>
      <Globe className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {agentTarget ? <span className="size-1.5 shrink-0 rounded-full bg-info" aria-label="Active page for agents" /> : null}
    </TabRow>
  );
}

/** A full-width diff, pull request or merge conflict, sharing selection with the workspace strip. */
export function ReviewTabRow({ label, kind, dirty, ...row }: TabRowBase & { label: string; kind: "diff" | "pr" | "conflict" | "attachment" | "checkLog" | "artifact"; dirty: boolean }) {
  const Icon = kind === "diff" ? FileDiff : kind === "conflict" ? TriangleAlert : kind === "attachment" ? fileChipIcon(label) : kind === "checkLog" ? ScrollText : kind === "artifact" ? FileCode2 : GitPullRequest;
  return <TabRow {...row} tone="peer" label={label} title={label} closeLabel={`Close ${label}`}>
    <Icon className={kind === "conflict" ? "size-3.5 shrink-0 text-warning" : "size-3.5 shrink-0"} />
    <span className="min-w-0 flex-1 truncate">{label}</span>
    {dirty && <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-label="Unsaved" />}
  </TabRow>;
}
