import { CheckCircle2, RotateCcw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import type { ReviewedFileStatus, ReviewedProgress } from "@/lib/diffReview";

export interface ReviewedFilesBarProps {
  progress: ReviewedProgress;
  onMarkAll?: () => void;
  onResetAll?: () => void;
  className?: string;
}

/**
 * Progress bar summarizing reviewed files across the current diff scope, with
 * automatic stale-hash reset visibility when an agent edits a previously
 * reviewed file.
 */
export function ReviewedFilesBar({
  progress,
  onMarkAll,
  onResetAll,
  className,
}: ReviewedFilesBarProps) {
  const { reviewedCount, staleCount, totalCount, percent } = progress;
  const allReviewed = totalCount > 0 && reviewedCount === totalCount;

  return (
    <div
      data-testid="reviewed-files-bar"
      className={cn(
        "flex flex-wrap items-center gap-2 border-b border-hairline bg-background px-3 py-1.5 text-xs",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <CheckCircle2
          aria-hidden
          className={cn(
            "size-3.5 shrink-0",
            allReviewed ? "text-add" : "text-faint",
          )}
        />
        <span className="shrink-0 font-medium tabular-nums text-foreground">
          {reviewedCount} / {totalCount} reviewed
        </span>
        <span className="shrink-0 tabular-nums text-faint">({percent}%)</span>
      </div>

      <div
        role="progressbar"
        aria-label="Reviewed files progress"
        aria-valuemin={0}
        aria-valuemax={totalCount}
        aria-valuenow={reviewedCount}
        className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-veil-raised"
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            allReviewed ? "bg-add" : "bg-accent",
          )}
          style={{ width: `${percent}%` }}
        />
      </div>

      {staleCount > 0 && (
        <span
          data-testid="reviewed-stale-summary"
          className="inline-flex shrink-0 items-center gap-1 rounded-md bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning"
          title="Files edited after being marked reviewed were automatically reset"
        >
          <RotateCcw aria-hidden className="size-3" />
          {staleCount} changed since review
        </span>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-1">
        {onMarkAll && totalCount > 0 && !allReviewed && (
          <Button size="xs" variant="ghost" onClick={onMarkAll}>
            Mark all reviewed
          </Button>
        )}
        {onResetAll && (reviewedCount > 0 || staleCount > 0) && (
          <Button size="xs" variant="ghost" onClick={onResetAll}>
            Reset
          </Button>
        )}
      </div>
    </div>
  );
}

export interface FileReviewedToggleProps {
  path: string;
  status: ReviewedFileStatus;
  onToggle: () => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Per-file reviewed checkbox with automatic stale-hash reset badge when the
 * file's content hash changed since it was last reviewed.
 */
export function FileReviewedToggle({
  path,
  status,
  onToggle,
  disabled = false,
  className,
}: FileReviewedToggleProps) {
  return (
    <div className={cn("flex shrink-0 items-center gap-1.5", className)}>
      {status.stale && (
        <span
          data-testid={`stale-badge-${path}`}
          className="inline-flex items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning"
          title="File was edited since your last review — review mark automatically reset"
        >
          <RotateCcw aria-hidden className="size-2.5" />
          Modified since review
        </span>
      )}
      <Checkbox
        label={`Mark ${path} as reviewed`}
        checked={status.reviewed}
        disabled={disabled}
        onChange={() => onToggle()}
        title={
          status.stale
            ? "Changed since last review — click to re-mark reviewed"
            : status.reviewed
              ? "Reviewed"
              : "Mark file as reviewed"
        }
      >
        <span className="text-2xs">
          {status.reviewed ? "Reviewed" : "Viewed"}
        </span>
      </Checkbox>
    </div>
  );
}
