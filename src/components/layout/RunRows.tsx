import { createContext, useContext, useMemo, useRef, useState, type ReactElement } from "react";
import { ChevronRight, CircleAlert, GitFork, Network, ShieldAlert } from "@/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PieceStateIcon, PIECE_STATE_STYLE } from "@/components/orchestration/PieceStateMark";
import { StatusMarkIcon } from "@/components/ui/SessionStatus";
import { WorkingIndicator } from "@/components/ui/StatusPinwheel";
import { formatCost } from "@/components/session/SessionCost";
import { cn } from "@/lib/cn";
import { isUnread } from "@/lib/dashboard";
import { PIECE_STATE_LABEL, numberList, pieceNumbers } from "@/lib/orchestration";
import { useSessionRowStatuses } from "@/lib/sessionRowStatus";
import { useSessionSelector } from "@/lib/sessions";
import { familyNeeds, familyRows, modelTier, needsMark, orderWorkers, runningWorkers, runProgress, runSpend, tryOf, workerModel, workerTitle, type FamilyRow, type Need, type WorkerTry } from "@/lib/runFamily";
import { SESSION_STATUSES, type StatusDescription } from "@terminalx/portable/sessionStatus";
import type { Run, RunPiece } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

/**
 * A project's leads and their workers, as the sidebar nests them (PRO-281):
 * each listed lead's workers by its id, and the run each session leads.
 * Empty while Settings → Experimental → Orchestrator is off, so every row is
 * drawn as before.
 */
export interface RunFamilies {
  workersOf: Record<string, SessionEntry[]>;
  runs: Record<string, Run | null>;
}
export const RunFamiliesContext = createContext<RunFamilies>({ workersOf: {}, runs: {} });

export interface LeadFamily {
  lead: SessionEntry;
  workers: SessionEntry[];
  run: Run | null;
  /** What nests under the lead, in the run's order: its workers' rows and its queued pieces that have no worker yet. */
  rows: FamilyRow[];
}

/**
 * The family a row stands for when it is a lead's: its workers (of every session it stands for) and its run.
 * A session whose children only record it as their parent has a family with no run ([`leadsRun`] is false):
 * they still nest under it, but it is no run's lead (PRO-337).
 */
export function useLeadFamily(lead: SessionEntry, peers: readonly SessionEntry[]): LeadFamily | null {
  const { workersOf, runs } = useContext(RunFamiliesContext);
  return useMemo(() => {
    const run = peers.map((peer) => runs[peer.id]).find(Boolean) ?? null;
    const workers = orderWorkers(peers.flatMap((peer) => workersOf[peer.id] ?? []), run);
    return workers.length || run ? { lead, workers, run, rows: familyRows(workers, run) } : null;
  }, [lead, peers, workersOf, runs]);
}

/**
 * The piece a worker ran a try at, in the run its lead leads (PRO-364): `piece` is set for every try, the
 * earlier ones too, and `found` says which try it was and whether it is the piece's current one.
 */
export function useWorkerPiece(worker: SessionEntry): { piece: RunPiece | null; run: Run | null; found: WorkerTry | null } {
  const { runs } = useContext(RunFamiliesContext);
  const run = worker.parent ? runs[worker.parent.sessionId] ?? null : null;
  const found = tryOf(run, worker.id);
  return { piece: found?.piece ?? null, run, found };
}

/** Which try a worker ran at a piece tried more than once, after its title: a quiet "try N" on every try, the first too (PRO-364). */
export function TryMark({ found }: { found: WorkerTry | null }) {
  if (!found || found.of < 2) return null;
  return (
    <span data-testid="try-mark" data-try={found.number} title={found.current ? `Try ${found.number}, the piece's current one` : `Try ${found.number}, an earlier one`}
      className="shrink-0 text-support tabular-nums text-muted-foreground">
      try {found.number}
    </span>
  );
}

const NO_SESSIONS: SessionEntry[] = [];
const fallback = SESSION_STATUSES.find((status) => status.id === "no_changes")!;

export type LeadSummary = NonNullable<ReturnType<typeof useLeadSummary>>;

/** What a lead row shows of its family: what waits on the person, what runs, and how far the run is. `null` for any other row. */
export function useLeadSummary(family: LeadFamily | null) {
  // Only a lead adds its workers up: any other row is not drawn again for a change to some session.
  const sessions = useSessionSelector((store) => (family ? store.sessions : NO_SESSIONS));
  const statuses = useSessionRowStatuses(useMemo(() => (family ? [family.lead, ...family.workers] : []), [family]));
  return useMemo(() => {
    if (!family) return null;
    const statusOf = (id: string): StatusDescription => statuses[id] ?? fallback;
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const spend = family.run ? runSpend(family.run, byId) : null;
    const needs = familyNeeds({ lead: family.lead, leadStatus: statusOf(family.lead.id), run: family.run, workers: family.workers, statusOf, spend });
    // A blocked piece is answered in the lead's Run view (PRO-361): the open lead carries it, though the
    // family's list names it once as its worker's question when that worker also asks.
    const own = needs.filter((need) => need.sessionId === family.lead.id);
    const blocked = (family.run?.pieces ?? []).filter((piece) => piece.state === "blocked" && !own.some((need) => need.piece === piece.id));
    return {
      needs,
      /** The lead's own: itself, the run as a whole, and the pieces blocked in it. */
      ownNeeds: [...own, ...blocked.map((piece): Need => ({ kind: "attention", sessionId: family.lead.id, text: `${piece.title}: ${piece.note ?? "blocked"}`, piece: piece.id }))],
      running: runningWorkers(family.workers, family.run, statusOf),
      /** A worker has output not read yet: the folded lead carries the unread mark. */
      unread: family.workers.some(isUnread),
      progress: family.run && family.run.pieces.length ? runProgress(family.run) : null,
      spend,
      statusOf,
    };
  }, [family, statuses, sessions]);
}

/** One mark for what waits on the person, with how many: "Needs approval" or "Needs you" (PRO-329's row rules). The reasons are its tooltip. */
export function NeedsBadge({ needs, className }: { needs: readonly Need[]; className?: string }) {
  const kind = needsMark(needs);
  if (!kind) return null;
  const Icon = kind === "approval" ? ShieldAlert : CircleAlert;
  const label = kind === "approval" ? "Needs approval" : "Needs you";
  const reasons = needs.map((need) => need.text).join("\n");
  return (
    <span role="img" aria-label={`${label}: ${needs.length}`} title={`${label}\n${reasons}`} data-needs={kind} data-testid="lead-needs"
      className={cn("inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-warning/14 px-1.5 text-body font-medium tabular-nums text-warning", className)}>
      <Icon aria-hidden className="size-3" />{needs.length}
    </span>
  );
}

/** Whether the family's row is a run's lead: only that row has the lead glyph and the run's summary (PRO-337). */
export function leadsRun(family: LeadFamily | null): family is LeadFamily & { run: Run } {
  return !!family?.run;
}

/** A lead row's mark: the run's glyph, where any other row has its status mark. */
export function LeadGlyph() {
  return <Network aria-hidden data-testid="lead-glyph" className="size-3.5 shrink-0 text-accent" />;
}

/**
 * The quieter mark of a session that started others but leads no run (PRO-337):
 * after its title, the row keeping its own status mark, and no run summary.
 */
export function StarterMark() {
  return (
    <span role="img" aria-label="Started these sessions" title="Started these sessions" data-testid="starter-mark" className="inline-flex shrink-0 text-faint">
      <GitFork aria-hidden className="size-3" />
    </span>
  );
}

/**
 * What follows a lead's title. Folded, its workers' marks come up to it
 * (18.07): what waits on the person, how many run, unread, and pieces done
 * out of total. Open, the workers' rows carry theirs, and the lead shows its
 * own and what the run has cost.
 */
export function LeadTrailing({ family, folded, summary, fallback }: { family: LeadFamily; folded: boolean; summary: LeadSummary; fallback: ReactElement }) {
  if (!folded) {
    return <>
      <NeedsBadge needs={summary.ownNeeds} />
      {family.run && summary.spend != null ? <span data-row-meta="spend" className="shrink-0 text-support tabular-nums text-muted-foreground">{formatCost(summary.spend)}</span> : fallback}
    </>;
  }
  return <>
    <NeedsBadge needs={summary.needs} />
    {summary.running > 0 && (
      <span role="img" aria-label={`${summary.running} running`} data-testid="lead-running" className="inline-flex shrink-0 items-center gap-1 text-support tabular-nums text-muted-foreground">
        <WorkingIndicator decorative className="size-3 text-accent" />{summary.running}
      </span>
    )}
    {summary.progress
      ? <span data-testid="lead-progress" aria-label={`${summary.progress.done} of ${summary.progress.total} pieces done`} className="shrink-0 whitespace-nowrap text-support tabular-nums text-muted-foreground">{summary.progress.done}/{summary.progress.total}</span>
      : fallback}
  </>;
}

/** How far the card keeps from the sidebar's edge. */
const CARD_GAP = 6;

/**
 * Where the card goes beside its row: past the sidebar's edge rather than the
 * row's button, which ends inside the sidebar, and level with the row's top
 * rather than the button's (18.07, PRO-336).
 */
export function besideSidebar(trigger: HTMLElement | null) {
  const button = trigger?.getBoundingClientRect();
  const row = trigger?.parentElement?.getBoundingClientRect();
  const rail = trigger?.closest("[data-testid=sidebar-rail]")?.getBoundingClientRect();
  if (!button || !row || !rail) return { side: CARD_GAP, align: 0 };
  return { side: Math.max(CARD_GAP, rail.right - button.right + CARD_GAP), align: row.top - button.top };
}

/**
 * Hovering a folded lead (18.07): the run in a line, then each piece that is
 * not done with its state and whether it waits on the person, and how many
 * are. A lead with no run lists the workers that are not idle. The card sits
 * outside the sidebar, beside the row, and is opaque like every tooltip, so
 * the rows it passes over never show through it.
 */
export function LeadHoverCard({ family, summary, title, children }: { family: LeadFamily; summary: LeadSummary; title: string; children: ReactElement }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [offset, setOffset] = useState({ side: CARD_GAP, align: 0 });
  const waiting = new Set(summary.needs.map((need) => need.sessionId));
  const run = family.run;
  const open = run ? run.pieces.filter((piece) => piece.state !== "done") : [];
  const done = run ? run.pieces.length - open.length : 0;
  const head = [run && summary.progress ? `${summary.progress.done} of ${summary.progress.total}` : `${family.workers.length} ${family.workers.length === 1 ? "agent" : "agents"}`, summary.spend != null ? formatCost(summary.spend) : null].filter(Boolean).join(" · ");
  return (
    <Tooltip delayDuration={500} onOpenChange={(open) => { if (open) setOffset(besideSidebar(trigger.current)); }}>
      <TooltipTrigger asChild ref={trigger}>{children}</TooltipTrigger>
      <TooltipContent side="right" align="start" sideOffset={offset.side} alignOffset={offset.align} className="block w-[300px] p-0 text-body" data-testid="lead-hover">
        {/* The title in full (18.07): it wraps rather than give way to the progress beside it. */}
        <div className="flex items-start gap-2 border-b border-hairline px-3 pt-2.5 pb-2">
          <span className="min-w-0 flex-1 break-words font-medium">{title}</span>
          <span className="shrink-0 whitespace-nowrap font-mono text-muted-foreground">{head}</span>
        </div>
        <ul className="flex flex-col gap-1.5 px-3 py-2">
          {run ? <>
            {open.map((piece) => {
              const { icon: Icon, className } = PIECE_STATE_STYLE[piece.state];
              const needsYou = (piece.worker && waiting.has(piece.worker.sessionId)) || (piece.state === "blocked" && !piece.toLead);
              return (
                <li key={piece.id} className="flex min-w-0 items-center gap-2">
                  <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />
                  <span className={cn("shrink-0", className)}>{piece.state === "queued" && piece.dependsOn.length ? "Waiting" : PIECE_STATE_LABEL[piece.state]}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{piece.title}</span>
                  {needsYou && <span className="shrink-0 text-accent">needs you</span>}
                </li>
              );
            })}
            {done > 0 && <li className="flex items-center gap-2"><PieceStateIcon state="done" /><span className="text-add">Done</span><span className="text-muted-foreground">{done} {done === 1 ? "piece" : "pieces"}</span></li>}
            {summary.needs.filter((need) => need.sessionId === family.lead.id).map((need) => (
              <li key={need.text} className="flex items-center gap-2 text-accent"><CircleAlert aria-hidden className="size-3.5 shrink-0" /><span className="min-w-0 truncate">{need.text}</span></li>
            ))}
          </> : family.workers.map((worker) => {
            const status = summary.statusOf(worker.id);
            return (
              <li key={worker.id} className="flex min-w-0 items-center gap-2">
                <StatusMarkIcon status={status} decorative />
                <span className="shrink-0 text-muted-foreground">{status.label}</span>
                <span className="min-w-0 flex-1 truncate">{workerTitle(worker, null)}</span>
              </li>
            );
          })}
        </ul>
        <div className="flex h-8 items-center border-t border-hairline px-3 text-support text-faint">
          <span>{run ? "Click to open the run" : "Click to open"} · <ChevronRight role="img" aria-label="the chevron" className="inline size-3 align-[-2px]" /> to unfold</span>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/** A worker row's mark: its session's when it waits on the person (one "Needs approval" mark), else its piece's state, else its session's. */
export function WorkerMark({ piece, status }: { piece: RunPiece | null; status: StatusDescription }) {
  if (piece && status.label !== "Needs approval" && status.label !== "Needs you") return <PieceStateIcon state={piece.state} />;
  return <StatusMarkIcon status={status} decorative={false} />;
}

/** A worker row's metadata: its model as one word, coloured by tier (18.07). An earlier try says the model it ran on. */
export function WorkerTier({ piece, found, session }: { piece: RunPiece | null; found?: WorkerTry | null; session: SessionEntry }) {
  const earlier = found && !found.current && found.attempt?.model ? { ...found.piece, model: found.attempt.model } : piece;
  const { agent, model } = workerModel(earlier, session);
  const tier = modelTier(agent, model);
  return <span data-row-meta="model" className={cn("shrink-0 text-body", tier.className)}>{tier.text}</span>;
}

/**
 * A piece whose worker has not started, under its lead (18.03, 18.07): its
 * queued mark, its title, and the pieces it waits for by their plan numbers.
 * It is no session, so it has no actions and opens nothing; its worker's row
 * takes its place when that worker starts.
 */
export function QueuedPieceRow({ piece, run }: { piece: RunPiece; run: Run }) {
  const numbers = pieceNumbers(run);
  const after = piece.dependsOn.map((id) => numbers[id]).filter(Boolean);
  const waitsFor = piece.dependsOn.map((id) => run.pieces.find((entry) => entry.id === id)?.title).filter(Boolean);
  const title = [piece.title, PIECE_STATE_LABEL.queued, waitsFor.length ? `waits for ${waitsFor.join(", ")}` : null].filter(Boolean).join(" · ");
  return (
    <li data-queued-piece={piece.id}>
      <div title={title} className="relative flex min-h-7 items-center gap-2 rounded-md py-0.5 pl-[calc(0.75rem+var(--indent,0px))] pr-2.5">
        {/* It hangs from its lead's glyph by the same line as the workers. */}
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-[calc(var(--lead-indent,0px)+1rem+7px)] border-l border-hairline" />
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <PieceStateIcon state="queued" />
          <span className="min-w-0 flex-1 truncate text-support text-muted-foreground">{piece.title}</span>
          {after.length > 0 && <span data-row-meta="after" aria-label={`Waits for piece ${numberList(after)}`} className="shrink-0 whitespace-nowrap text-support text-faint">after {numberList(after)}</span>}
        </span>
      </div>
    </li>
  );
}
