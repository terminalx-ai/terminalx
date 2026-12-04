import { CheckCircle2, RotateCcw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import type { ReviewedFileStatus, ReviewedProgress } from "@/lib/diffReview";
import { useReducedMotion } from "@/lib/reducedMotion";

export type ReviewedFilesFilter = "all" | "unreviewed" | "stale";

export interface ReviewedFilesBarProps {
  progress: ReviewedProgress;
  onMarkAll?: () => void;
  onResetAll?: () => void;
  /** Optional filter controlling which files are shown in the diff stream. */
  filter?: ReviewedFilesFilter;
  onFilterChange?: (next: ReviewedFilesFilter) => void;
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
  filter = "all",
  onFilterChange,
  className,
}: ReviewedFilesBarProps) {
  const reducedMotion = useReducedMotion();
  const { reviewedCount, staleCount, totalCount, percent } = progress;
  const unreviewedCount = Math.max(0, totalCount - reviewedCount);
  const allReviewed = totalCount > 0 && reviewedCount === totalCount;

  return (
    <div
      data-testid="reviewed-files-bar"
      className={cn(
        "flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-hairline bg-card/70 px-3 py-1.5 text-xs",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 text-muted-foreground">
        <CheckCircle2
          aria-hidden
          className={cn(
            "size-3.5 shrink-0",
            !reducedMotion && "transition-colors duration-150",
            allReviewed ? "text-add" : "text-faint",
          )}
        />
        <span className="shrink-0 font-medium tabular-nums text-foreground">
          {reviewedCount} / {totalCount} reviewed
        </span>
        <span
          className={cn(
            "shrink-0 rounded px-1 py-0.5 font-mono text-2xs tabular-nums",
            allReviewed ? "bg-add/12 text-add" : "bg-well text-muted-foreground",
          )}
        >
          ({percent}%)
        </span>
      </div>

      <div
        role="progressbar"
        aria-label="Reviewed files progress"
        aria-valuemin={0}
        aria-valuemax={totalCount}
        aria-valuenow={reviewedCount}
        className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-well ring-1 ring-inset ring-hairline"
      >
        <div
          className={cn(
            "h-full rounded-full",
            !reducedMotion && "transition-[width,background-color] duration-200",
            allReviewed ? "bg-add" : "bg-accent",
          )}
          style={{ width: `${percent}%` }}
        />
      </div>

      {staleCount > 0 && (
        <span
          data-testid="reviewed-stale-summary"
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/30 bg-warning/12 px-2 py-0.5 text-2xs font-medium text-warning tabular-nums"
          title="Files edited after being marked reviewed were automatically reset"
        >
          <RotateCcw aria-hidden className="size-3 shrink-0" />
          {staleCount} changed since review
        </span>
      )}

      {onFilterChange && totalCount > 0 && (
        <div
          role="group"
          aria-label="Filter reviewed files"
          className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-hairline bg-well p-0.5 text-2xs"
        >
          <button
            type="button"
            data-testid="reviewed-filter-all"
            aria-pressed={filter === "all"}
            onClick={() => onFilterChange("all")}
            className={cn(
              "rounded-full px-2 py-0.5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              !reducedMotion && "transition-colors",
              filter === "all"
                ? "bg-card text-foreground shadow-button"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            All
          </button>
          <button
            type="button"
            data-testid="reviewed-filter-unreviewed"
            aria-pressed={filter === "unreviewed"}
            onClick={() => onFilterChange(filter === "unreviewed" ? "all" : "unreviewed")}
            className={cn(
              "rounded-full px-2 py-0.5 font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
              !reducedMotion && "transition-colors",
              filter === "unreviewed"
                ? "bg-card text-foreground shadow-button"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            Unreviewed ({unreviewedCount})
          </button>
          {staleCount > 0 && (
            <button
              type="button"
              data-testid="reviewed-filter-stale"
              aria-pressed={filter === "stale"}
              onClick={() => onFilterChange(filter === "stale" ? "all" : "stale")}
              className={cn(
                "rounded-full px-2 py-0.5 font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                !reducedMotion && "transition-colors",
                filter === "stale"
                  ? "bg-warning/15 text-warning shadow-button"
                  : "text-warning/85 hover:text-warning",
              )}
            >
              Stale ({staleCount})
            </button>
          )}
        </div>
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
  const reducedMotion = useReducedMotion();

  return (
    <div className={cn("flex shrink-0 items-center gap-1.5", className)}>
      {status.stale && (
        <span
          data-testid={`stale-badge-${path}`}
          className="inline-flex items-center gap-1 rounded-md border border-warning/30 bg-warning/12 px-1.5 py-0.5 text-2xs font-medium text-warning"
          title="File was edited since your last review — review mark automatically reset"
        >
          <RotateCcw aria-hidden className="size-2.5 shrink-0" />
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
        className={cn(
          "rounded-full border px-2.5 py-0.5 select-none",
          !reducedMotion && "transition-colors duration-150",
          status.reviewed
            ? "border-add/30 bg-add/10 text-add"
            : status.stale
              ? "border-warning/35 bg-warning/8 text-foreground hover:bg-warning/15"
              : "border-hairline bg-background/80 text-muted-foreground hover:border-hairline-strong hover:bg-veil-raised hover:text-foreground",
        )}
      >
        <span className="text-2xs font-medium">
          {status.reviewed ? "Reviewed" : "Viewed"}
        </span>
      </Checkbox>
    </div>
  );
}
