import { useTick } from "@/components/machines/connectionStatus";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { findCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { resumeProgress, resumeReason, type ResumeProgress } from "@/lib/cloudResuming";

/** A workspace's resume, counted every second; null once nothing resumes. `askedAt` is when this window asked for it. */
function useResumeProgress(orgId: string, workspaceId: string, askedAt?: number | null): ResumeProgress | null {
  const item = findCloudWorkspace(useCloudCatalog(), orgId, workspaceId);
  const running = resumeProgress(item, Date.now(), askedAt) !== null;
  return resumeProgress(item, useTick(running), askedAt);
}

/**
 * A workspace coming back from a stop: how long it has been, what it waits
 * for, and that it is slow once it is. The clock is not announced, so a screen
 * reader hears the step change and not every second.
 */
export function CloudResumeStatus({ orgId, workspaceId, title, askedAt, onStop, stacked }: {
  orgId: string;
  workspaceId: string;
  /** What is starting: "Resuming api-fix…". */
  title: string;
  askedAt?: number | null;
  /** Stop waiting for it; offered once the wait is a long one. */
  onStop?: () => void;
  /** Centered, one thing under another, for an empty page. */
  stacked?: boolean;
}) {
  const progress = useResumeProgress(orgId, workspaceId, askedAt);
  const reason = progress && <p className="min-w-0 text-faint" data-testid="cloud-resume-reason">{resumeReason(progress)}</p>;
  const line = (
    <>
      <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{title}</span>
      {progress && <span aria-hidden className="shrink-0 tabular-nums" data-testid="cloud-resume-elapsed">{progress.elapsed}</span>}
    </>
  );
  if (stacked) {
    return (
      <div role="status" className="flex max-w-sm flex-col items-center gap-1 px-6 text-center text-support text-muted-foreground">
        <div className="flex max-w-full items-center gap-2 text-body">{line}</div>
        {reason}
      </div>
    );
  }
  return (
    <div role="status" className="min-w-0 space-y-0.5 text-support text-muted-foreground">
      <div className="flex min-h-6 min-w-0 items-center gap-2">
        {line}
        {progress?.slow && onStop && <Button size="xs" variant="ghost" className="ml-auto shrink-0" onClick={onStop}>Stop waiting</Button>}
      </div>
      {/* Under the name, past the mark. */}
      {reason && <div className="pl-5.5">{reason}</div>}
    </div>
  );
}
