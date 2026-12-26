import { sessionStatus as detailedStatus } from "@terminalx/portable/sessionStatus";
import { thisComputer } from "@/lib/platform";
import { archiveWithUndo } from "@/lib/archiveNotices";
import { StatusBadge, SessionStatus } from "@/components/ui/SessionStatus";
import { useEffect, useRef, type ReactNode } from "react";
import { Archive, Cloud, FolderGit2, FolderOpen, GitBranch, MessageCircle, MessageSquare, PanelsTopLeft, Square } from "@/icons";
import type { PipelineSummary } from "@terminalx/portable/pipelineSummary";
import { askingFor, IssuePill, PipelineChecks, PipelineLines } from "./AutopilotCard";
import { AgentMark, agentName as agentDisplayName } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { ProjectGlyph } from "@/components/layout/ProjectRail";
import { agent, errorMessage, type SessionSummary } from "@/lib/api";
import { archiveSession, selectSession } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import { cn } from "@/lib/cn";
import { workspaceName, type DashboardState } from "@/lib/dashboard";
import { isQuickChat, quickChatPlace, sessionProjectName } from "@/lib/quickChats";
import type { CloudDashboardSession } from "@/lib/cloudDashboard";
import type { MachineDashboardSession } from "@/lib/machineDashboard";
import { MachineIcon } from "@/components/machines/connectionStatus";
import type { PairedMachine } from "@/types/machines";
import type { Project, SessionEntry } from "@/types/session";

/**
 * One session as a card.
 * Cards keep their content height inside the dashboard's scrolling flex columns.
 *
 * The card answers "can I leave this alone?" without opening the session, so
 * it carries the last thing said in both directions — and, when the agent is
 * parked on a decision, what it is parked on instead of its last reply, which
 * by then is stale news.
 */
export function AgentCard({
  session,
  summary,
  column,
  project,
  agentName,
  focused,
  tabbable = focused,
  focusSignal = 0,
  onFocus,
}: {
  session: SessionEntry & { pipeline?: PipelineSummary | null };
  summary?: SessionSummary;
  column: DashboardState;
  project?: Project;
  agentName: string;
  focused: boolean;
  tabbable?: boolean;
  focusSignal?: number;
  onFocus: () => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const quick = isQuickChat(session);
  const wsLabel = quick ? "" : workspaceName(session);
  const harnesses = [...new Set(session.tabs.map((t) => t.harness))];
  const { pipeline } = session;
  const issue = session.issue ?? pipeline?.issue;
  const asking = pipeline ? askingFor(session) : null;
  const stoppable = session.tabs.filter((t) => t.status === "in_progress" || t.status === "waiting");

  // The keyboard cursor lives in the dashboard; the card follows it into view and takes DOM focus on keyboard nav.
  useEffect(() => {
    if (!focused) return;
    cardRef.current?.scrollIntoView({ block: "nearest" });
    if (focusSignal > 0) ref.current?.focus({ preventScroll: true });
  }, [focused, focusSignal]);

  const open = () => selectSession(session.id);
  const stop = () => {
    for (const t of stoppable) {
      void agent.stop(session.id, t.id).catch((e) => console.error("stop failed", errorMessage(e)));
    }
  };

  return (
    <DropdownMenu>
      <article
        ref={cardRef}
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest("button, a")) return;
          onFocus();
          open();
        }}
        className={cn(
          "group relative flex shrink-0 cursor-default flex-col gap-1.5 overflow-hidden rounded-lg bg-card p-2.5 pl-3 text-left shadow-card transition-colors hover:bg-selected/50 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/50",
          focused ? "ring-2 ring-inset ring-ring/50" : "hairline",
        )}
      >
        <ColumnStripe column={column} />

        <div className="flex min-w-0 items-center gap-2">
          <div className="flex shrink-0 -space-x-1 text-muted-foreground">
            {harnesses.map((h) => (
              <AgentMark key={h} id={h} className="size-4 rounded-full bg-background" decorative />
            ))}
          </div>
          <button
            ref={ref}
            type="button"
            tabIndex={tabbable ? 0 : -1}
            aria-label={`${session.title}, ${harnesses.map(agentDisplayName).join(", ")}`}
            onClick={() => {
              onFocus();
              open();
            }}
            onFocus={onFocus}
            className="min-w-0 flex-1 truncate text-left text-xs font-medium outline-none after:absolute after:inset-0"
          >
            {session.title}
          </button>
          <span className="shrink-0 text-2xs tabular-nums text-faint group-hover:opacity-0 group-has-[[data-state=open]]:opacity-0">
            {relativeTime(session.modified)}
          </span>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Session menu"
              className="absolute right-1.5 top-1.5 z-10 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="text-xs leading-none">…</span>
            </Button>
          </DropdownMenuTrigger>
        </div>

        {(quick || wsLabel || issue) && (
          <div className={cn("flex min-w-0 items-center gap-1", !pipeline && "flex-wrap")}>
            {quick ? (
              // No branch or worktree to name: where it runs instead.
              <span className="flex min-w-0 max-w-full items-center gap-1 rounded-sm bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground" title={session.cwd}>
                <FolderOpen className="size-2.5 shrink-0" />
                <span className="truncate">{quickChatPlace(session)}</span>
              </span>
            ) : wsLabel ? (
              <span className="flex min-w-0 max-w-full items-center gap-1 rounded-sm bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">
                <GitBranch className="size-2.5 shrink-0" />
                <span className="truncate font-mono">{wsLabel}</span>
              </span>
            ) : null}
            {issue && <IssuePill issue={issue} />}
          </div>
        )}

        {pipeline ? (
          <PipelineLines pipeline={pipeline} asking={asking ? { label: asking, text: summary?.waitingOn ?? summary?.lastReply } : null} />
        ) : (
          <>
            {/* A session's card is its detail view: it names the state behind the label too. */}
            <SessionStatus session={session} detail />
            <Snippet who="You" text={summary?.lastPrompt} icon={<MessageSquare className="size-3" />} />
            {column === "needs" ? (
              <Snippet who={agentName} text={summary?.waitingOn ?? summary?.lastReply} tone="warning" />
            ) : (
              <Snippet who={agentName} text={summary?.lastReply} />
            )}
          </>
        )}

        <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-2xs text-faint">
          {project ? <ProjectGlyph project={project} size={12} /> : quick ? <MessageCircle className="size-3" /> : <FolderOpen className="size-3" />}
          <span className="min-w-0 truncate">{sessionProjectName(session, project)}</span>
          {session.tabs.length > 1 && <span className="shrink-0">· {session.tabs.length} tabs</span>}
          {pipeline && <PipelineChecks checks={pipeline.checks} />}
        </div>
      </article>

      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={open}>
          <PanelsTopLeft /> Open
        </DropdownMenuItem>
        {stoppable.length > 0 && (
          <DropdownMenuItem onSelect={stop}>
            <Square /> Stop
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void (session.archived ? archiveSession(session.id, false) : archiveWithUndo(session.id)).catch(() => {})}>
          <Archive /> {session.archived ? "Unarchive" : "Archive"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A cloud session as a card (PRO-23 CS-19), drawn like a local one: its
 * agents, title, branch, and what it waits on. It runs in a cloud workspace,
 * so there is no local transcript to quote; the card says where it runs and
 * what it waits on instead. Opening it only looks: nothing wakes the workspace.
 */
export function CloudAgentCard({
  session,
  column,
  agentName,
  focused,
  tabbable = focused,
  focusSignal = 0,
  onFocus,
  onOpen,
}: {
  session: CloudDashboardSession;
  column: DashboardState;
  agentName: string;
  focused: boolean;
  tabbable?: boolean;
  focusSignal?: number;
  onFocus: () => void;
  onOpen: () => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const harnesses = [...new Set(session.tabs.map((t) => t.harness))];
  const waiting = session.tabs.find((t) => t.status === "waiting");
  const { pipeline } = session;
  const asking = pipeline ? askingFor(session) : null;
  useEffect(() => {
    if (!focused) return;
    cardRef.current?.scrollIntoView({ block: "nearest" });
    if (focusSignal > 0) ref.current?.focus({ preventScroll: true });
  }, [focused, focusSignal]);
  const state = column === "archived" ? "Archived" : column === "needs"
    ? waiting?.failure ? "Workspace needs recovery" : waiting?.waitingOn ? `Wants to use ${waiting.waitingOn}` : "Waiting for your decision"
    : column === "working" ? "Working" : column === "not-started" ? "Not started" : session.stopped ? "Workspace stopped" : "Finished";

  return (
    <DropdownMenu>
      <article
        ref={cardRef}
        data-testid="cloud-agent-card"
        data-session={session.key}
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest("button, a")) return;
          onFocus();
          onOpen();
        }}
        className={cn(
          "group relative flex shrink-0 cursor-default flex-col gap-1.5 overflow-hidden rounded-lg bg-card p-2.5 pl-3 text-left shadow-card transition-colors hover:bg-selected/50 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/50",
          focused ? "ring-2 ring-inset ring-ring/50" : "hairline",
        )}
      >
        <ColumnStripe column={column} />

        <div className="flex min-w-0 items-center gap-2">
          <div className="flex shrink-0 -space-x-1 text-muted-foreground">
            {harnesses.map((h) => (
              <AgentMark key={h} id={h} className="size-4 rounded-full bg-background" decorative />
            ))}
          </div>
          <button
            ref={ref}
            type="button"
            tabIndex={tabbable ? 0 : -1}
            aria-label={`${session.title}, ${harnesses.map(agentDisplayName).join(", ")}, in ${session.orgName} cloud`}
            onClick={() => {
              onFocus();
              onOpen();
            }}
            onFocus={onFocus}
            className="min-w-0 flex-1 truncate text-left text-xs font-medium outline-none after:absolute after:inset-0"
          >
            {session.title}
          </button>
          <span className="shrink-0 text-2xs tabular-nums text-faint group-hover:opacity-0 group-has-[[data-state=open]]:opacity-0">
            {relativeTime(session.modified)}
          </span>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Session menu"
              className="absolute right-1.5 top-1.5 z-10 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="text-xs leading-none">…</span>
            </Button>
          </DropdownMenuTrigger>
        </div>

        <div className={cn("flex min-w-0 items-center gap-1", !pipeline && "flex-wrap")}>
          {(session.worktreeName || session.branch) && (
            <span className="flex min-w-0 max-w-full items-center gap-1 rounded-sm bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">
              <GitBranch className="size-2.5 shrink-0" />
              <span className="truncate font-mono">{workspaceName(session)}</span>
            </span>
          )}
          {pipeline ? pipeline.issue && <IssuePill issue={pipeline.issue} /> : (
            <span className="flex min-w-0 shrink items-center gap-1 rounded-sm bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground" title={`Runs in the cloud workspace ${session.workspaceName} (${session.orgName}), not on this computer`}>
              <Cloud className="size-2.5 shrink-0" />
              <span className="truncate">{session.workspaceName}</span>
            </span>
          )}
        </div>

        {pipeline ? (
          <PipelineLines pipeline={pipeline} asking={asking ? { label: asking, text: state } : null} />
        ) : (
          <>
            <StatusBadge status={detailedStatus(session.rowStatus ?? session)} detail />
            {column === "needs" && <Snippet who={agentName} text={state} tone="warning" />}
            {session.stopped && <Snippet who={agentName} text="Workspace stopped" />}
          </>
        )}

        <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-2xs text-faint">
          {pipeline ? (
            <>
              <Cloud className="size-3 shrink-0" />
              <span className="min-w-0 truncate" title={cloudPlace(session, pipeline)}>{session.projectName}{session.stopped && " · Asleep"}</span>
            </>
          ) : (
            <>
              <FolderGit2 className="size-3 shrink-0" />
              <span className="min-w-0 truncate">{session.projectName}</span>
              <span className="shrink-0">· {session.orgName}</span>
            </>
          )}
          {session.tabs.length > 1 && <span className="shrink-0">· {session.tabs.length} tabs</span>}
          {pipeline && <PipelineChecks checks={pipeline.checks} />}
        </div>
      </article>

      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onOpen}>
          <PanelsTopLeft /> Open
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Where a cloud run is, and how old what the card says is while its workspace sleeps: looking never wakes it. */
function cloudPlace(session: CloudDashboardSession, pipeline: PipelineSummary): string {
  const place = `Runs in the cloud workspace ${session.workspaceName} (${session.orgName}), not on this computer.`;
  return session.stopped && pipeline.readAt ? `${place} Last read ${new Date(pipeline.readAt).toLocaleString()}.` : place;
}

/**
 * A session on a paired machine (PRO-346): the same card as a cloud one, with
 * the machine in place of the workspace. Opening it shows the machine's view.
 */
export function MachineAgentCard({
  session,
  machine,
  column,
  agentName,
  focused,
  tabbable = focused,
  focusSignal = 0,
  onFocus,
  onOpen,
}: {
  session: MachineDashboardSession;
  machine: PairedMachine | null;
  column: DashboardState;
  agentName: string;
  focused: boolean;
  tabbable?: boolean;
  focusSignal?: number;
  onFocus: () => void;
  onOpen: () => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const ref = useRef<HTMLButtonElement>(null);
  const harnesses = [...new Set(session.tabs.map((t) => t.harness))];
  useEffect(() => {
    if (!focused) return;
    cardRef.current?.scrollIntoView({ block: "nearest" });
    if (focusSignal > 0) ref.current?.focus({ preventScroll: true });
  }, [focused, focusSignal]);
  const { pipeline } = session;
  const asking = pipeline ? askingFor(session) : null;
  const state = column === "needs" ? "Waiting for your decision" : null;

  return (
    <DropdownMenu>
      <article
        ref={cardRef}
        data-testid="machine-agent-card"
        data-session={session.key}
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest("button, a")) return;
          onFocus();
          onOpen();
        }}
        className={cn(
          "group relative flex shrink-0 cursor-default flex-col gap-1.5 overflow-hidden rounded-lg bg-card p-2.5 pl-3 text-left shadow-card transition-colors hover:bg-selected/50 focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/50",
          focused ? "ring-2 ring-inset ring-ring/50" : "hairline",
        )}
      >
        <ColumnStripe column={column} />

        <div className="flex min-w-0 items-center gap-2">
          <div className="flex shrink-0 -space-x-1 text-muted-foreground">
            {harnesses.map((h) => (
              <AgentMark key={h} id={h} className="size-4 rounded-full bg-background" decorative />
            ))}
          </div>
          <button
            ref={ref}
            type="button"
            tabIndex={tabbable ? 0 : -1}
            aria-label={`${session.title}, ${harnesses.map(agentDisplayName).join(", ")}, on ${session.machineName}`}
            onClick={() => {
              onFocus();
              onOpen();
            }}
            onFocus={onFocus}
            className="min-w-0 flex-1 truncate text-left text-xs font-medium outline-none after:absolute after:inset-0"
          >
            {session.title}
          </button>
          <span className="shrink-0 text-2xs tabular-nums text-faint group-hover:opacity-0 group-has-[[data-state=open]]:opacity-0">
            {relativeTime(session.modified)}
          </span>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Session menu"
              className="absolute right-1.5 top-1.5 z-10 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="text-xs leading-none">…</span>
            </Button>
          </DropdownMenuTrigger>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1">
          {(session.worktreeName || session.branch) && (
            <span className="flex min-w-0 max-w-full items-center gap-1 rounded-sm bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">
              <GitBranch className="size-2.5 shrink-0" />
              <span className="truncate font-mono">{workspaceName(session)}</span>
            </span>
          )}
          <span className="flex min-w-0 shrink items-center gap-1 rounded-sm bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground" title={`Runs on ${session.machineName}, not on ${thisComputer}`}>
            <MachineIcon machine={machine} className="size-2.5 shrink-0" />
            <span className="truncate">{session.machineName}</span>
          </span>
        </div>

        {pipeline ? (
          <PipelineLines pipeline={pipeline} asking={asking ? { label: asking, text: state } : null} />
        ) : (
          <>
            <StatusBadge status={detailedStatus(session.rowStatus ?? session)} detail />
            {state && <Snippet who={agentName} text={state} tone="warning" />}
          </>
        )}
        {!session.connected && <Snippet who={session.machineName} text="Not connected · last known state" />}

        <div className="flex min-w-0 items-center gap-1.5 pt-0.5 text-2xs text-faint">
          <FolderGit2 className="size-3 shrink-0" />
          <span className="min-w-0 truncate">{session.projectName}</span>
          {session.tabs.length > 1 && <span className="shrink-0">· {session.tabs.length} tabs</span>}
          {pipeline && <PipelineChecks checks={pipeline.checks} />}
        </div>
      </article>

      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onOpen}>
          <PanelsTopLeft /> Open
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One line of what was said: who said it, then as much as fits. */
/** A card's leading edge in its column's colour. Still: the status badge's pinwheel is what moves. */
export function ColumnStripe({ column }: { column: DashboardState }) {
  return (
    <span
      aria-hidden
      className={cn(
        "absolute left-0 top-2 bottom-2 w-0.5 rounded-full",
        column === "needs" && "bg-warning",
        column === "working" && "bg-info",
        column === "done" && "bg-add",
        (column === "not-started" || column === "archived") && "bg-faint",
      )}
    />
  );
}

function Snippet({ who, text, tone, icon }: { who: string; text?: string | null; tone?: "warning"; icon?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-baseline gap-1.5 text-xs leading-snug">
      <span className="flex min-w-0 max-w-[55%] items-center gap-1 text-2xs text-faint" title={who}>
        {icon && <span className="shrink-0">{icon}</span>}
        <span className="min-w-0 truncate">{who}</span>
      </span>
      <span className={cn("min-w-0 flex-1 truncate", tone === "warning" ? "text-warning" : "text-muted-foreground", !text && "text-faint")}>
        {text ?? "—"}
      </span>
    </div>
  );
}

/** What a card looks like before its snippets have been read off disk. */
export function AgentCardSkeleton() {
  return (
    <div aria-hidden className="flex shrink-0 flex-col gap-2 rounded-lg bg-card p-2.5 pl-3 shadow-card hairline">
      <div className="h-3 w-2/3 rounded-sm bg-veil-raised" />
      <div className="h-2.5 w-1/3 rounded-sm bg-veil-raised" />
      <div className="h-2.5 w-5/6 rounded-sm bg-veil-raised" />
      <div className="h-2.5 w-1/2 rounded-sm bg-veil-raised" />
    </div>
  );
}
