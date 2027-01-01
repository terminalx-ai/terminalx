import { useState } from "react";
import { GitMerge, Trash2, Undo2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { cn } from "@/lib/cn";
import { errorMessage } from "@/lib/api";
import { branchOutcome, dismissMergedNotice, holdMergedWorkspace, isStaleNoPr, mergedDue, restoreMergedRemoval, useMergedCleanup, type MergedNotice } from "@/lib/mergedCleanup";

/** How many notices are shown at once; the rest are in Settings → Storage. */
const SHOWN = 3;
function NoticeCard({ notice }: { notice: MergedNotice }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** What an undo could not put back; the notice stays to say it. */
  const [notes, setNotes] = useState<string[] | null>(null);
  const { status } = notice;
  const removed = notice.kind === "removed";
  const act = (work: () => Promise<string[] | void>) => {
    setBusy(true);
    setError(null);
    work()
      .then((left) => (left?.length ? setNotes(left) : dismissMergedNotice(notice.id)))
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(false));
  };
  const [details, setDetails] = useState(false);
  const Icon = removed ? Trash2 : GitMerge;
  const stale = isStaleNoPr(status);
  // What became of the branches can run long: the card says it in two lines, and the rest is a click away.
  const body = notes
    ? notes.join(" ")
    : removed
      ? `${stale ? "It was idle with no local commits." : `Its pull request #${status.pr.number} was merged.`} ${status.record ? branchOutcome(status.record) : ""}`.trim()
      : `The workspace ${status.name} and its branch will be deleted ${mergedDue(status)}.`;
  const long = body.length > 140;
  return (
    <CornerNotice
      data-testid="merged-notice"
      lead={<Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-merged" />}
      title={notes ? `Brought back ${status.name}` : removed ? `Deleted workspace ${status.name}` : stale ? `Idle workspace ${status.name}` : `Pull request #${status.pr.number} merged`}
      error={error}
      busy={busy}
      onDismiss={() => dismissMergedNotice(notice.id)}
      actions={notes ? null : <>
        {removed ? (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => act(() => restoreMergedRemoval(notice.hostId, notice.id).then((restored) => restored.notes))}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : <Undo2 aria-hidden />} Undo
          </Button>
        ) : (
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => act(() => holdMergedWorkspace(notice.hostId, status.path, true))}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} Keep workspace
          </Button>
        )}
        {long && <Button size="sm" variant="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>{details ? "Less" : "Details"}</Button>}
      </>}
    >
      <span className={cn("block", long && !details && "line-clamp-2")}>{body}</span>
    </CornerNotice>
  );
}

/**
 * Notices of the removal that follows a merged pull request, top right under the tabs: one when a workspace is about
 * to go (Keep workspace), one when it has gone (Undo). Only these pop up, as they have a short window to answer; a
 * workspace clean-up kept is said in its Branch tab instead (docs/CLEANUP-PLACEMENT.md). Mounted once by AppShell.
 */
export function MergedCleanupNotices() {
  const { notices } = useMergedCleanup();
  if (!notices.length) return null;
  const shown = notices.slice(-SHOWN);
  const more = notices.length - shown.length;
  return (
    <>
      {more > 0 ? (
        <CornerNotice compact icon={GitMerge} title={`${more} more ${more === 1 ? "workspace" : "workspaces"}; see Settings → Storage.`} />
      ) : null}
      {shown.map((notice) => (
        <NoticeCard key={notice.id} notice={notice} />
      ))}
    </>
  );
}
