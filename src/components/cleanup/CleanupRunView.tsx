import { useLayoutEffect, useRef, useState } from "react";
import type { ArchiveFailure, CleanupStep } from "@terminalx/portable/workspace";
import { ArchiveTerminal } from "@/components/terminal/ArchiveTerminal";
import { Button } from "@/components/ui/button";
import { Notice, StateWord } from "@/components/ui/page";
import { useArchiveTerminal } from "@/lib/archiveScript";
import { errorMessage } from "@/lib/api";
import { retryArchiveFailures } from "@/lib/cleanupRun";
import { Cloud, Monitor } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { DialogScrollArea } from "@/components/ui/dialog";
import { summarize, type CleanupRun, type CleanupRunSummary } from "@/lib/cleanupRun";
import { formatSize } from "@/lib/workspaceSizes";
import { candidateKey, type CleanupOutcome } from "@/lib/worktreeCleanup";

const OUTCOME_LABEL: Record<CleanupOutcome["outcome"], string> = {
  removed: "Removed",
  alreadyRemoved: "Already removed",
  skipped: "Skipped",
  failed: "Failed",
  unknown: "Not known",
};

const STEP_LABEL: Record<CleanupStep, string> = {
  measuring: "Measuring",
  archiving: "Running archive script",
  checking: "Checking it again",
  removing: "Removing",
  sessions: "Updating sessions",
};

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** "3.2 GB", or "about 3.2 GB" when some of it is what the review measured. */
export function freedText(sum: Pick<CleanupRunSummary, "freedBytes" | "freedEstimated">): string {
  return `${sum.freedEstimated ? "about " : ""}${formatSize(sum.freedBytes)}`;
}

/** What is freed so far against what the review expected: "3.2 GB of about 11 GB". */
export function reclaimedText(sum: CleanupRunSummary): string {
  const freed = formatSize(sum.freedBytes);
  // Nothing was measured in the review: there is no total to hold it against.
  if (sum.unsized === sum.total) return `${freed} freed so far`;
  return `${freed} of ${sum.unsized ? "at least" : "about"} ${formatSize(sum.expectedBytes)} freed`;
}

/** The sentence a finished run is summed up in. */
export function resultText(sum: CleanupRunSummary): string {
  return `Removed ${sum.removed} and freed ${freedText(sum)}. ${sum.skipped} skipped, ${sum.failed} failed.`;
}

/**
 * A clean-up run, as the dialog shows it: how far it is and what each
 * worktree came to while it runs, and the same list as its result once it
 * is over.
 */
export function CleanupRunView({ run }: { run: CleanupRun }) {
  const sum = summarize(run);
  const running = run.status === "running";
  const item = (key: string) => run.items.find((entry) => entry.key === key);
  const current = run.current ? item(run.current.key) : undefined;
  const archivePane = useArchiveTerminal(current?.hostKind === "local" ? current.path : null);
  const [log, setLog] = useState<ArchiveFailure | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failures = run.outcomes.filter((outcome) => outcome.hostId === "local" && outcome.archiveFailure);
  const retry = async () => {
    setRetrying(true);
    setError(null);
    try { await retryArchiveFailures(); setLog(null); }
    catch (error) { setError(errorMessage(error)); }
    finally { setRetrying(false); }
  };
  const list = useRef<HTMLDivElement>(null);
  // The newest outcome stays in view unless the person scrolled up to read an earlier one.
  const follow = useRef(true);
  useLayoutEffect(() => {
    const area = list.current;
    if (area && running && follow.current) area.scrollTop = area.scrollHeight;
  }, [running, run.outcomes.length]);

  return (
    <>
      {running ? (
        <div className="mb-3 shrink-0">
          <div
            role="progressbar"
            aria-label="Worktrees cleaned up"
            aria-valuemin={0}
            aria-valuemax={sum.total}
            aria-valuenow={sum.done}
            aria-valuetext={`${sum.done} of ${plural(sum.total, "worktree", "worktrees")} done`}
            className="h-1 overflow-hidden rounded-full bg-(--hairline-strong)"
          >
            <div className="h-full rounded-full bg-info transition-[width] duration-300" style={{ width: `${sum.total ? (sum.done / sum.total) * 100 : 0}%` }} />
          </div>
          <div role="status" className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
            <span className="text-foreground">
              {sum.done} of {plural(sum.total, "worktree", "worktrees")} done
            </span>
            <span className="tabular-nums text-muted-foreground">{reclaimedText(sum)}</span>
            <span className="tabular-nums text-muted-foreground">
              {sum.removed} removed · {sum.skipped} skipped · {sum.failed} failed
            </span>
          </div>
          <div aria-label="Being cleaned up now" className="mt-3 flex min-h-9 items-start gap-2.5 text-xs">
            <ProcessingMark tone="info" decorative className="mt-0.5 size-4 shrink-0" />
            {run.stopping && !current ? (
              <span className="text-muted-foreground">Stopping…</span>
            ) : current ? (
              <>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    <span className="truncate text-sm text-foreground">{current.name}</span>
                    <span className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                      {current.hostKind === "cloud" ? <Cloud aria-hidden className="size-3" /> : <Monitor aria-hidden className="size-3" />}
                      on {current.hostName}
                    </span>
                  </span>
                  <span className="block truncate font-mono text-2xs text-faint">{current.path}</span>
                </span>
                <span className="shrink-0 text-muted-foreground">{run.current?.step ? STEP_LABEL[run.current.step] : "Working"}…</span>
              </>
            ) : (
              <span className="text-muted-foreground">Starting…</span>
            )}
          </div>
          {run.stopping && (
            <p role="status" className="mt-2 text-2xs text-muted-foreground">
              Stopping. The worktree being removed is finished first; the rest are left as they are.
            </p>
          )}
        </div>
      ) : (
        <p role="status" className="mb-3 shrink-0 text-sm text-foreground">
          {resultText(sum)}
        </p>
      )}
      {(running && archivePane || log) && <ArchiveTerminal pane={log?.pane ?? archivePane!} output={log?.log} />}
      {!running && failures.length > 0 && <Notice tone="attention" className="mb-3 shrink-0" title={`${failures.length} archive script${failures.length === 1 ? "" : "s"} failed`} action={<Button variant="destructive" size="sm" disabled={retrying} onClick={() => void retry()}>{retrying ? "Checking…" : "Remove failed workspaces anyway"}</Button>}>
        <p>Those workspaces were kept. Removing them anyway skips the script.</p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </Notice>}
      <DialogScrollArea
        ref={list}
        aria-label="Results, scrollable"
        onScroll={(event) => {
          const area = event.currentTarget;
          follow.current = area.scrollHeight - area.scrollTop - area.clientHeight < 32;
        }}
      >
        {running && run.outcomes.length === 0 && <p className="py-2 text-xs text-muted-foreground">Each worktree is listed here as soon as it is done.</p>}
        <ul aria-label="Results" className="flex flex-col divide-y divide-hairline">
          {run.outcomes.map((outcome) => {
            const key = candidateKey(outcome.hostId, outcome.path);
            const row = item(key);
            const good = outcome.outcome === "removed" || outcome.outcome === "alreadyRemoved";
            return (
              <li key={key} className="py-2">
                <div className="flex items-baseline gap-2">
                  <span className="truncate text-sm text-foreground">{row?.name ?? outcome.path}</span>
                  {row && <span className="shrink-0 text-2xs text-muted-foreground">on {row.hostName}</span>}
                  <StateWord tone={good ? "done" : outcome.outcome === "skipped" ? "attention" : "failed"} className="ml-auto shrink-0">{OUTCOME_LABEL[outcome.outcome]}</StateWord>
                  {outcome.freedBytes > 0 && (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {outcome.freedEstimated ? "about " : ""}
                      {formatSize(outcome.freedBytes)}
                    </span>
                  )}
                </div>
                {outcome.reason && <div className="text-2xs text-muted-foreground">{outcome.reason}</div>}
                {outcome.archiveFailure?.detail && !outcome.archiveFailure.timedOut && <div className="wrap-anywhere text-2xs text-muted-foreground">It printed “{outcome.archiveFailure.detail}”.</div>}
                {outcome.hostId === "local" && outcome.archiveFailure && <Button variant="secondary" size="xs" className="mt-1" onClick={() => setLog(outcome.archiveFailure!)}>Open log</Button>}
                {good && (
                  <div className="text-2xs text-muted-foreground">
                    {[
                      outcome.keptBranch && `Branch ${outcome.keptBranch} kept`,
                      outcome.sessionsKept.length > 0 && `${plural(outcome.sessionsKept.length, "conversation", "conversations")} kept`,
                      outcome.sessionsDeleted.length > 0 && `${plural(outcome.sessionsDeleted.length, "conversation", "conversations")} deleted`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </DialogScrollArea>
    </>
  );
}
