import { createContext, useMemo, useState, type ReactNode } from "react";
import { ChevronDown, Circle, CircleAlert, CircleDot, Plus } from "@/icons";
import { WorkingIcon, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { useSessionRowFacts, type StatusSession } from "@/lib/sessionRowStatus";
import {
  groupSessionsByStatus,
  SIDEBAR_STATUS_GROUP_LABELS,
  type SidebarStatusGroup,
  type SidebarStatusSession,
} from "@/lib/sidebarView";
import { isLocalKey } from "@/types/target";
import { actionRow } from "./RowActions";
import { useReducedMotion } from "@/lib/reducedMotion";
import { cn } from "@/lib/cn";
import { useFold } from "./useFold";

const STATUS_ICONS: Record<SidebarStatusGroup, { Icon: typeof Circle; colorClass: string }> = {
  needs_attention: { Icon: CircleAlert, colorClass: "text-warning" },
  running: { Icon: WorkingIcon, colorClass: "text-accent" },
  unread: { Icon: CircleDot, colorClass: "text-info" },
  idle: { Icon: Circle, colorClass: "text-faint" },
};

/** Status glyph for a live runtime sidebar group header. */
function StatusGroupIcon({ status }: { status: SidebarStatusGroup }) {
  const { Icon, colorClass } = STATUS_ICONS[status];
  if (status === "running") {
    return <WorkingIndicator decorative className={colorClass} />;
  }
  return <Icon className={cn("size-3.5 shrink-0", colorClass)} aria-hidden />;
}

/** The status group a row is drawn in, or null outside one: a row drops a pill or mark that repeats its group's header. */
export const StatusGroupContext = createContext<SidebarStatusGroup | null>(null);

/** The group a row's status mark or pill stands for, so a row inside that group can drop it as a repeat. */
export function statusGroupOfMark(icon: string): SidebarStatusGroup | null {
  if (icon === "working") return "running";
  if (icon === "approval" || icon === "attention") return "needs_attention";
  return null;
}

/**
 * How a row in the status or list layouts is drawn: "two" lines (its title, then its project and branch) for a
 * session that wants attention, "one" for an idle one. Null elsewhere (Group by Project), whose rows keep their shape.
 */
export const SidebarRowShapeContext = createContext<"one" | "two" | null>(null);

/** Idle rows shown before a "Show N more". */
export const IDLE_ROWS_SHOWN = 10;

function useStatusBuckets<T extends SidebarStatusSession>(sessions: T[]) {
  const localSessions = useMemo(
    () =>
      sessions.filter((session): session is T & StatusSession =>
        typeof session.id === "string" && isLocalKey(session.id) && Array.isArray(session.tabs),
      ),
    [sessions],
  );
  const liveFacts = useSessionRowFacts(localSessions);
  return groupSessionsByStatus(sessions, liveFacts);
}

interface GroupedListProps<T extends SidebarStatusSession> {
  sessions: T[];
  children: (session: T) => ReactNode;
  scope?: string;
  /** Wraps a run of rows (a sortable list); given the run's sessions and their rows. */
  renderGroup?: (sessions: T[], children: ReactNode) => ReactNode;
  onAdd?: () => void;
  filtered?: boolean;
  activeId?: string | null;
}

/**
 * Sessions under one header per live runtime status. `onAdd` puts a + on each header, shown on hover in the count's
 * place, that starts a session. While `filtered`, every group is open; folded, a group still shows `activeId`'s row.
 */
export function StatusGroups<T extends SidebarStatusSession>({ sessions, children, scope = "local", renderGroup, onAdd, filtered = false, activeId = null }: GroupedListProps<T>) {
  const draw = (rows: T[]) => (renderGroup ? renderGroup(rows, rows.map(children)) : rows.map(children));
  return <>{useStatusBuckets(sessions).map((group) => <StatusGroup key={group.status} status={group.status} scope={scope} onAdd={onAdd} filtered={filtered} sessions={group.sessions} activeId={activeId} draw={draw} />)}</>;
}

/**
 * The flat list: the sessions that want attention first (needs attention, running, unread, in that order) as
 * two-line rows with their own status marks, then the idle ones under a folding Idle header.
 */
export function ActivityList<T extends SidebarStatusSession>({ sessions, children, scope = "list", renderGroup, onAdd, filtered = false, activeId = null }: GroupedListProps<T>) {
  const draw = (rows: T[]) => (renderGroup ? renderGroup(rows, rows.map(children)) : rows.map(children));
  const groups = useStatusBuckets(sessions);
  const active = groups.filter((group) => group.status !== "idle").flatMap((group) => group.sessions);
  const idle = groups.find((group) => group.status === "idle")?.sessions ?? [];
  return <>
    {active.length > 0 && (
      <li data-active-sessions className="mb-2.5 last:mb-0">
        <SidebarRowShapeContext.Provider value="two">
          <ul className="flex flex-col">{draw(active)}</ul>
        </SidebarRowShapeContext.Provider>
      </li>
    )}
    {idle.length > 0 && <StatusGroup status="idle" scope={scope} onAdd={onAdd} filtered={filtered} sessions={idle} activeId={activeId} draw={draw} />}
  </>;
}

const yieldsToAdd = "transition-opacity duration-100 group-hover/row:opacity-0 group-focus-within/row:opacity-0";
const revealsOnRow = "invisible opacity-0 transition-opacity duration-100 group-hover/row:visible group-hover/row:opacity-100 group-focus-within/row:visible group-focus-within/row:opacity-100";

/** A grid row that grows from nothing to its content's height with the panel's soft motion, which a height alone cannot animate. */
function Fold({ open, children, testId }: { open: boolean; children: ReactNode; testId: string }) {
  const reduced = useReducedMotion();
  return (
    <div
      className={cn("grid", !reduced && "transition-[grid-template-rows,opacity] duration-(--duration-panel) ease-(--ease-out-soft)", open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}
      aria-hidden={!open}
      inert={!open}
      data-testid={testId}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/** A status's header (its fold chevron, icon and name, then its count in a fixed slot) and its rows below. */
function StatusGroup<T extends SidebarStatusSession>({ status, scope, onAdd, filtered, sessions, activeId, draw }: { status: SidebarStatusGroup; scope: string; onAdd?: () => void; filtered: boolean; sessions: T[]; activeId: string | null; draw: (rows: T[]) => ReactNode }) {
  const [stored, toggle] = useFold(`status:${scope}:${status}`, true);
  const [more, setMore] = useState(false);
  // A filter shows every match, so it opens a folded group.
  const open = stored || filtered;
  const label = SIDEBAR_STATUS_GROUP_LABELS[status];
  const count = sessions.length;
  // Folded, the open session's row stays in view under the header; it is drawn there only, never also in the fold.
  const kept = open || !activeId ? null : sessions.find((session) => session.id === activeId) ?? null;
  const inFold = kept ? sessions.filter((session) => session !== kept) : sessions;
  // Idle rows past the first 10 wait behind "Show N more"; the open session stays among the shown ones.
  const capped = status === "idle" && inFold.length > IDLE_ROWS_SHOWN;
  const shown = capped ? inFold.filter((session, index) => index < IDLE_ROWS_SHOWN || session.id === activeId) : inFold;
  const rest = capped ? inFold.filter((session) => !shown.includes(session)) : [];
  return <li data-status-group={status} className="mb-2.5 last:mb-0"><StatusGroupContext.Provider value={status}><SidebarRowShapeContext.Provider value={status === "idle" ? "one" : "two"}>
    <div className={cn(actionRow, "flex h-8 min-w-0 items-center rounded-lg transition-colors duration-150 hover:bg-surface-hover")}>
      <button type="button" data-row-trigger onClick={toggle} aria-expanded={open} aria-label={`${label} ${count}`} className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left text-muted-foreground outline-none">
        <ChevronDown aria-hidden data-testid="status-group-fold" className={cn("size-3 shrink-0 text-faint transition-transform duration-200", !open && "-rotate-90")} />
        <StatusGroupIcon status={status} />
        <span data-status-group-label className="min-w-0 flex-1 truncate text-sm font-normal text-muted-foreground transition-colors group-hover/row:text-foreground">{label}</span>
        <span data-testid="status-group-count" className={cn("flex h-6 min-w-6 shrink-0 items-center justify-center font-mono text-xs tabular-nums text-faint", onAdd && yieldsToAdd)}>{count}</span>
      </button>
      {/* The + takes the count's slot at the header's right padding, so nothing moves on hover. */}
      {onAdd && <Button variant="ghost" size="icon-xs" aria-label={`New session (${label})`} onClick={onAdd} className={cn("absolute top-1 right-2.5 size-6", revealsOnRow)}><Plus /></Button>}
    </div>
    {kept && <ul className="flex flex-col [--indent:10px]">{draw([kept])}</ul>}
    <Fold open={open} testId="status-group-rows">
      <ul className="flex flex-col [--indent:10px]">{draw(shown)}</ul>
      {capped && <>
        <Fold open={more} testId="status-group-more-rows">
          <ul className="flex flex-col [--indent:10px]">{draw(rest)}</ul>
        </Fold>
        <button
          type="button"
          aria-expanded={more}
          onClick={() => setMore((value) => !value)}
          className="flex h-7 w-full min-w-0 items-center rounded-lg pl-[calc(1rem+10px)] pr-2 text-left text-xs text-faint outline-none transition-colors hover:bg-surface-hover hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        >
          {more ? "Show less" : `Show ${rest.length} more`}
        </button>
      </>}
    </Fold>
  </SidebarRowShapeContext.Provider></StatusGroupContext.Provider></li>;
}
