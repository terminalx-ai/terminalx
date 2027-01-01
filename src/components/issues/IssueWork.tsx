import { Cloud, Laptop, Link2, Users } from "@/icons";
import { thisComputer } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { ago, linkText, stateText, useOthersOnIssue, warningText, workerLabel, type IssueWorker } from "@/lib/issueWork";
import type { SessionEntry } from "@/types/session";

function PlaceIcon({ worker, className }: { worker: IssueWorker; className?: string }) {
  const Icon = worker.place === "this" ? Link2 : worker.place === "team" ? Users : worker.place === "cloud" ? Cloud : Laptop;
  return <Icon className={cn("size-3 shrink-0", className)} />;
}

/**
 * One person's work on the issue: who and where, the session, its branch and
 * state, and when it was last active. `fade` dims work that went quiet; its
 * "Was working on this" line says so either way.
 */
function WorkerRow({ worker, now, fade }: { worker: IssueWorker; now: number; fade: boolean }) {
  const where = worker.place === "this" ? thisComputer : worker.place === "machine" ? worker.machine : worker.place === "cloud" || worker.cloud ? "cloud" : null;
  return (
    <li className={cn("flex min-w-0 items-start gap-2", fade && worker.phase === "faded" && "opacity-70")} data-testid="issue-worker">
      <PlaceIcon worker={worker} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-foreground">
          {worker.person}
          {where && <span className="text-muted-foreground"> · {where}</span>}
        </div>
        <div className="truncate text-muted-foreground">{worker.title}</div>
        {worker.branch && <div className="truncate font-mono text-code text-faint">{worker.branch}</div>}
        <div className="text-faint">
          {worker.phase === "faded" ? `Was working on this, ${ago(worker.lastActive, now)}` : `${stateText(worker.state)} · last active ${ago(worker.lastActive, now)}`}
          {worker.link && ` · ${linkText(worker.link).toLowerCase()}`}
        </div>
      </div>
    </li>
  );
}

export function IssueWorkList({ workers, now = Date.now(), fade = true, className }: { workers: IssueWorker[]; now?: number; fade?: boolean; className?: string }) {
  return (
    <ul className={cn("flex flex-col gap-2 text-body", className)}>
      {workers.map((worker) => (
        <WorkerRow key={worker.key} worker={worker} now={now} fade={fade} />
      ))}
    </ul>
  );
}

/**
 * Who is working on an issue, as a chip: the first of them, and "+N" for the
 * rest. Hovering shows each one: person, their own machine's name, session,
 * branch, state and when it was last active.
 */
export function IssueWorkChip({ workers, now = Date.now(), className }: { workers: IssueWorker[]; now?: number; className?: string }) {
  const first = workers[0];
  if (!first) return null;
  const faded = first.phase === "faded";
  return (
    <Tooltip delayDuration={250}>
      <TooltipTrigger asChild>
        <span
          className={cn("flex min-w-0 items-center gap-1", faded ? "text-faint" : first.place === "this" ? "text-info" : "text-warning", className)}
          data-testid="issue-work-chip"
          aria-label={workers.map((worker) => workerLabel(worker, now)).join(", ")}
        >
          <PlaceIcon worker={first} />
          <span className="truncate">{workerLabel(first, now)}</span>
          {workers.length > 1 && <span className="shrink-0 rounded-sm bg-veil-strong px-1 text-support text-muted-foreground">+{workers.length - 1}</span>}
        </span>
      </TooltipTrigger>
      {/* The card is a flex row, so the list has to be allowed to shrink
          below its longest line: otherwise that line sets the list's width,
          runs past the card's edge and is never cut with "…" (#713). Its
          lines lie over the rows below: like every tooltip it is opaque,
          and it dims none of its rows. */}
      <TooltipContent side="bottom" align="start" className="max-w-72 items-start" data-testid="issue-work-card">
        <IssueWorkList workers={workers} now={now} fade={false} className="min-w-0 flex-1" />
      </TooltipContent>
    </Tooltip>
  );
}

/** "Alexandria and 2 others are working on this", for who does now; else who did last. */
function whoText(workers: IssueWorker[]): string {
  const now = workers.filter((worker) => worker.phase !== "faded");
  const people = [...new Set((now.length ? now : workers).map((worker) => worker.person))];
  const names = people.length === 1 ? people[0] : people.length === 2 ? `${people[0]} and ${people[1] === "You" ? "you" : people[1]}` : `${people[0]} and ${people.length - 1} others`;
  const one = people.length === 1 && people[0] !== "You";
  return `${names} ${now.length ? (one ? "is" : "are") : one ? "was" : "were"} working on this`;
}

/** On the open issue, before the way to start: everyone who works on it, said first in one sentence. */
export function IssueWorkPanel({ workers, now = Date.now(), note }: { workers: IssueWorker[]; now?: number; note?: string | null }) {
  if (!workers.length && !note) return null;
  const taken = workers.some((worker) => !worker.you && worker.phase !== "faded");
  return (
    <section aria-label="Who is working on this" data-tone={taken ? "attention" : undefined} className="tx-notice flex flex-col gap-2 rounded-xl px-3.5 py-3" data-testid="issue-work-panel">
      {workers.length > 0 && (
        <>
          <h3 className={cn("text-body font-medium", taken ? "text-warning" : "text-foreground")}>{whoText(workers)}</h3>
          <IssueWorkList workers={workers} now={now} />
        </>
      )}
      {note && <p className="text-support text-muted-foreground">{note}</p>}
    </section>
  );
}

/**
 * Before a session starts on an issue someone works on now: say who, where
 * and since when. A warning, never a lock: starting anyway stays possible.
 */
export function TakenIssueDialog({
  workers,
  now = Date.now(),
  elsewhere = null,
  onStart,
  onOpen,
  onCancel,
  onOpenCloud,
}: {
  workers: IssueWorker[];
  now?: number;
  /** What the account service says of another computer or cloud machine that has the ticket. */
  elsewhere?: string | null;
  onStart: () => void;
  /** The existing session, when it is on this Mac. */
  onOpen: ((sessionId: string) => void) | null;
  onCancel: () => void;
  onOpenCloud?: (key: string, tabId?: string) => void;
}) {
  const first = workers[0];
  if (!first && !elsewhere) return null;
  const local = workers.find((worker) => worker.place === "this" && worker.sessionId);
  const cloud = workers.find((worker) => worker.you && worker.place === "cloud" && worker.cloudSession);
  return (
    <Dialog open onOpenChange={(open) => !open && onCancel()}>
      <DialogContent width="max-w-[28rem]" onEscapeKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle className="text-heading font-semibold">Someone is working on this issue</DialogTitle>
          <DialogDescription className="text-body text-muted-foreground" data-testid="taken-issue-warning">
            {elsewhere ?? (first && warningText(first, now))}
            {!elsewhere && workers.length > 1 && ` ${workers.length - 1} other session${workers.length === 2 ? " works" : "s work"} on it too.`}
          </DialogDescription>
        </DialogHeader>
        {workers.length > 0 && <IssueWorkList workers={workers} now={now} className="max-h-48 overflow-y-auto" />}
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          {local && onOpen && (
            <Button variant="secondary" onClick={() => onOpen(local.sessionId!)}>
              Open the existing session
            </Button>
          )}
          {!local && cloud?.cloudSession && onOpenCloud && (
            <Button variant="secondary" onClick={() => onOpenCloud(cloud.cloudSession!.key, cloud.cloudSession!.tabId)}>
              Open the existing session
            </Button>
          )}
          <Button variant="accent" onClick={onStart}>Start anyway</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Beside a session's issue chip: who else works on that issue now, if anyone. */
export function SessionIssueWork({ session, sessions, className }: { session: SessionEntry; sessions: SessionEntry[]; className?: string }) {
  const { workers, now } = useOthersOnIssue(session, sessions);
  if (!workers.length) return null;
  return <IssueWorkChip workers={workers} now={now} className={cn("tx-quiet h-6 items-center rounded-md px-1.5 text-support", className)} />;
}
