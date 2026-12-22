import { useMemo, type ReactNode } from "react";
import { ChevronDown, Circle, CircleAlert, CircleDot, Plus } from "@/icons";
import { WorkingIcon, WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { useSessionRowFacts, type StatusSession } from "@/lib/sessionRowStatus";
import { useSessionPipelines } from "@/lib/issuePipeline";
import {
  groupSessionsByStatus,
  SIDEBAR_STATUS_GROUP_LABELS,
  type SidebarStatusGroup,
  type SidebarStatusSession,
} from "@/lib/sidebarView";
import { isLocalKey } from "@/types/target";
import { RowActions, actionRow } from "./RowActions";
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

/** Sessions under one header per live runtime status. `onAdd` puts a + on each header, shown on hover, that starts a session. */
export function StatusGroups<T extends SidebarStatusSession>({ sessions, children, scope = "local", renderGroup, onAdd }: { sessions: T[]; children: (session: T) => ReactNode; scope?: string; renderGroup?: (sessions: T[], children: ReactNode) => ReactNode; onAdd?: () => void }) {
  const localSessions = useMemo(
    () =>
      sessions.filter((session): session is T & StatusSession =>
        typeof session.id === "string" && isLocalKey(session.id) && Array.isArray(session.tabs),
      ),
    [sessions],
  );
  const liveFacts = useSessionRowFacts(localSessions);
  const pipelines = useSessionPipelines();
  return <>{groupSessionsByStatus(sessions, liveFacts, pipelines).map((group) => <StatusGroup key={group.status} status={group.status} count={group.sessions.length} scope={scope} onAdd={onAdd}>
    {renderGroup ? renderGroup(group.sessions, group.sessions.map(children)) : group.sessions.map(children)}
  </StatusGroup>)}</>;
}

/** A status's header, chevron first, then its icon, name and count; its rows below. */
function StatusGroup({ status, count, scope, onAdd, children }: { status: SidebarStatusGroup; count: number; scope: string; onAdd?: () => void; children: ReactNode }) {
  const [open, toggle] = useFold(`status:${scope}:${status}`, true);
  const label = SIDEBAR_STATUS_GROUP_LABELS[status];
  return <li data-status-group={status}>
    <div className={cn(actionRow, "relative mt-2 flex h-8 min-w-0 items-center rounded-lg pr-1 transition-colors duration-150 hover:bg-surface-hover")}>
      <button type="button" data-row-trigger onClick={toggle} aria-expanded={open} aria-label={`${label} ${count}`} className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 text-left text-muted-foreground outline-none">
        <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", !open && "-rotate-90")} />
        <StatusGroupIcon status={status} />
        <span className="truncate text-sm font-normal text-muted-foreground transition-colors group-hover/row:text-foreground">{label}</span>
        <span className="font-mono text-xs tabular-nums text-faint">{count}</span>
      </button>
      {onAdd && <RowActions><Button variant="ghost" size="icon-xs" aria-label={`New session (${label})`} onClick={onAdd}><Plus /></Button></RowActions>}
    </div>
    {open && <ul className="flex flex-col [--indent:10px]">{children}</ul>}
  </li>;
}
