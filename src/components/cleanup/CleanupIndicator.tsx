import { useEffect } from "react";
import { AlertCircle, CheckCircle2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { freedText } from "@/components/cleanup/CleanupRunView";
import { archiveFailureTitle, useArchiveTerminal } from "@/lib/archiveScript";
import { clearCleanupRun, summarize, useCleanupRun, type CleanupRun } from "@/lib/cleanupRun";
import { openWorkspaceRemove, openWorktreeCleanup, useDialogs } from "@/lib/dialogs";
import { clearLeftoverRun, leftoverTotals, useLeftoverRun, useLeftoverRunWatched, type LeftoverRun } from "@/lib/leftoverRun";
import { formatSize } from "@/lib/workspaceSizes";
import { dismissWorkspaceRemoval, useWorkspaceRemovalJobs, workspaceRemoveKey, type WorkspaceRemovalJob } from "@/lib/workspaceRemoveRun";

/** How long a result with nothing to look at stays before it goes by itself. */
export const CLEAN_RESULT_MS = 8_000;

function Ring({ done, total, text }: { done: number; total: number; text: string }) {
  const length = 2 * Math.PI * 8;
  return (
    <svg role="progressbar" aria-label="Progress" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-valuetext={text} viewBox="0 0 20 20" className="size-5 shrink-0 -rotate-90">
      <circle cx="10" cy="10" r="8" fill="none" stroke="var(--hairline-strong)" strokeWidth="2.5" />
      <circle cx="10" cy="10" r="8" fill="none" stroke="var(--ink-strong)" strokeWidth="2.5" strokeLinecap="round" strokeDasharray={`${total ? (done / total) * length : 0} ${length}`} className="transition-[stroke-dasharray] duration-300" />
    </svg>
  );
}

interface CardProps {
  /** What this is, for a screen reader: "Worktree clean-up". */
  label: string;
  /** Still going: there is progress to show, and nothing to dismiss. */
  progress: { done: number; total: number; text: string } | null;
  /** Running without a numeric item count (single workspace removal). */
  indeterminate?: boolean;
  title: string;
  detail: string | null;
  /** The result holds something to look at: it stays until it is dismissed. */
  problems: boolean;
  open: string | null;
  onOpen?: () => void;
  onDismiss: () => void;
}

function Card({ label, progress, indeterminate, title, detail, problems, open, onOpen, onDismiss }: CardProps) {
  const running = !!progress || !!indeterminate;
  const finishedClean = !running && !problems;
  useEffect(() => {
    if (!finishedClean) return;
    const timer = window.setTimeout(onDismiss, CLEAN_RESULT_MS);
    return () => window.clearTimeout(timer);
  }, [finishedClean, onDismiss]);

  return (
    <CornerNotice
      role="region"
      label={label}
      data-cleanup-indicator=""
      compact
      className="w-auto"
      lead={progress ? <Ring {...progress} /> : indeterminate ? <ProcessingMark size="icon" tone="info" decorative className="size-4 shrink-0" /> : undefined}
      icon={problems ? AlertCircle : CheckCircle2}
      tone={problems ? "attention" : "done"}
      title={<span role="status" className="block truncate">{title}</span>}
      // The whole card opens it for the mouse; the button is the same action for the keyboard.
      onPress={onOpen}
      onDismiss={running ? undefined : onDismiss}
      actions={open && onOpen && <Button variant="secondary" size="xs" onClick={onOpen}>{open}</Button>}
    >
      {detail && <span className="block truncate tabular-nums">{detail}</span>}
    </CornerNotice>
  );
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

function worktreeCard(run: CleanupRun): Omit<CardProps, "onOpen" | "onDismiss"> {
  const sum = summarize(run);
  if (run.status === "running") {
    return {
      label: "Worktree clean-up",
      progress: { done: sum.done, total: sum.total, text: `${sum.done} of ${plural(sum.total, "worktree", "worktrees")} done` },
      // The one it is on, not how many are done: "4 of 12" while the fourth is being removed.
      title: run.stopping ? "Stopping the clean-up" : `Cleaning up ${Math.min(sum.done + 1, sum.total)} of ${sum.total}`,
      detail: `${formatSize(sum.freedBytes)} freed`,
      problems: false,
      open: "Show",
    };
  }
  const left = [sum.skipped > 0 && `${sum.skipped} skipped`, sum.failed > 0 && `${sum.failed} failed`].filter(Boolean).join(", ");
  return { label: "Worktree clean-up", progress: null, title: `Removed ${sum.removed}, freed ${freedText(sum)}`, detail: left || null, problems: sum.problems > 0, open: "Details" };
}

function leftoverCard(run: LeftoverRun): Omit<CardProps, "onOpen" | "onDismiss"> {
  const sum = leftoverTotals(run);
  const total = run.items.length;
  if (run.status === "running") {
    return {
      label: "Leftover clean-up",
      progress: { done: run.finished.length, total, text: `${run.finished.length} of ${plural(total, "leftover", "leftovers")} done` },
      title: run.checking ? "Checking leftovers again" : `Deleting leftovers, ${Math.min(run.finished.length + 1, total)} of ${total}`,
      detail: `${formatSize(sum.freedBytes)} freed`,
      problems: false,
      open: "Show",
    };
  }
  if (run.error) return { label: "Leftover clean-up", progress: null, title: "Leftovers could not be deleted", detail: run.error, problems: true, open: "Details" };
  return { label: "Leftover clean-up", progress: null, title: `Deleted ${sum.deleted}, freed ${formatSize(sum.freedBytes)}`, detail: sum.kept > 0 ? `${sum.kept} kept` : null, problems: sum.kept > 0, open: "Details" };
}

function WorkspaceRemovalCard({ job }: { job: WorkspaceRemovalJob }) {
  const archivePane = useArchiveTerminal(job.status === "running" ? job.request.path : null);
  const open = () => openWorkspaceRemove({ ...job.request, host: job.host, removalJobId: job.id });
  const dismiss = () => dismissWorkspaceRemoval(job.key);
  if (job.status === "running") {
    return (
      <Card
        label="Workspace removal"
        progress={null}
        indeterminate
        title={`${job.deleteConversations ? "Deleting" : "Removing"} ${job.request.name}…`}
        detail={archivePane ? "Running archive script…" : "Working in the background"}
        problems={false}
        open="Show"
        onOpen={open}
        onDismiss={dismiss}
      />
    );
  }
  if (job.status === "failed") {
    return (
      <Card
        label="Workspace removal"
        progress={null}
        title={`Could not remove ${job.request.name}`}
        detail={job.archiveFailure ? archiveFailureTitle(job.archiveFailure) : job.error}
        problems
        open="Details"
        onOpen={open}
        onDismiss={dismiss}
      />
    );
  }
  return (
    <Card
      label="Workspace removal"
      progress={null}
      title={`${job.deleteConversations ? "Deleted" : "Removed"} ${job.request.name}`}
      detail={null}
      problems={false}
      open={null}
      onDismiss={dismiss}
    />
  );
}

/**
 * The corner's view of a clean-up that is not on screen: how far it is while
 * it runs, then what it came to. Opening it shows the whole thing where it
 * was started. A result with anything skipped, failed or kept stays until it
 * is dismissed; one where everything went goes by itself.
 *
 * It belongs in the stack the toasts are in, below them, so the two never
 * overlap. It is only as wide as what it says.
 */
export function CleanupIndicator({ onOpenStorage }: { onOpenStorage: () => void }) {
  const run = useCleanupRun();
  const { worktreeCleanup: dialogOpen, workspaceRemove } = useDialogs();
  const leftovers = useLeftoverRun();
  const watched = useLeftoverRunWatched();
  const removalJobs = useWorkspaceRemovalJobs();

  // The dialog is the other view of the same run; the Storage tab of the same leftovers.
  const worktrees = run && !dialogOpen ? run : null;
  const storage = leftovers && !watched && !(leftovers.status === "done" && leftovers.seen) ? leftovers : null;
  const openRemoveKey = workspaceRemove ? workspaceRemoveKey(workspaceRemove) : null;
  const visibleRemovals = removalJobs.filter((job) => job.key !== openRemoveKey);
  if (!worktrees && !storage && visibleRemovals.length === 0) return null;
  return (
    <div className="flex shrink-0 flex-col items-end gap-2">
      {storage && <Card {...leftoverCard(storage)} onOpen={onOpenStorage} onDismiss={clearLeftoverRun} />}
      {worktrees && <Card {...worktreeCard(worktrees)} onOpen={openWorktreeCleanup} onDismiss={clearCleanupRun} />}
      {visibleRemovals.map((job) => (
        <WorkspaceRemovalCard key={job.id} job={job} />
      ))}
    </div>
  );
}
