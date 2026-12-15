import { CircleDot, ExternalLink, GitMerge, GitPullRequest, GitPullRequestDraft, Layers, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import type { PrStack, StackItem } from "@/lib/api";

/**
 * Stacked PR card in the PR tab (PRO-257 & PRO-259, designs 05.10 & 05.18):
 * shows stack order bottom-to-top, highlights current PR, marks "Blocked by #n"
 * and "Needs rebase" / "Retargeted to <base>", and provides Stack changes,
 * Sync stack, Open in Graphite (when enabled), and session-kept notice.
 */
export function PrStackCard({
  stack,
  syncing = false,
  onStackChanges,
  onSyncStack,
  onOpenPr,
  onOpenGraphite,
  onArchiveAnyway,
  showSessionKept = false,
}: {
  stack: PrStack;
  syncing?: boolean;
  onStackChanges?: (baseBranch: string) => void;
  onSyncStack?: () => void;
  onOpenPr?: (item: StackItem) => void;
  onOpenGraphite?: () => void;
  onArchiveAnyway?: () => void;
  showSessionKept?: boolean;
}) {
  const current = stack.items.find((item) => item.isCurrent);
  const currentMerged = current?.state === "MERGED";
  const nextOpen = stack.nextOpenNumber ? stack.items.find((item) => item.number === stack.nextOpenNumber) : undefined;
  const remainingOpen = stack.items.filter((item) => item.state === "OPEN" && !item.isCurrent).length;
  const heading = currentMerged
    ? `Stack · ${stack.openCount} open`
    : `Stack · ${stack.items.length} PRs`;

  return (
    <section
      data-testid="pr-stack-card"
      aria-label="Pull request stack"
      className="flex flex-col gap-2 border-b border-hairline bg-well/40 px-3 py-2.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Layers className="size-3.5 shrink-0 text-accent" aria-hidden />
        <span className="font-medium text-foreground">{heading}</span>
        {stack.source === "graphite" && (
          <span className="rounded bg-veil-raised px-1.5 py-0.5 text-2xs text-muted-foreground">Graphite</span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {onStackChanges && current && (
            <Button size="xs" variant="ghost" onClick={() => onStackChanges(current.base)}>
              Stack changes
            </Button>
          )}
          {onSyncStack && (
            <Button size="xs" variant="outline" disabled={syncing} onClick={onSyncStack}>
              {syncing ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw className="size-3" />}
              Sync stack
            </Button>
          )}
          {onOpenGraphite && (
            <Button size="xs" variant="ghost" onClick={onOpenGraphite}>
              <ExternalLink className="size-3" />
              Open in Graphite
            </Button>
          )}
        </div>
      </div>

      {currentMerged && remainingOpen > 0 && (
        <div
          data-testid="stack-session-kept"
          className="flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-background/70 px-2.5 py-1.5 text-xs"
        >
          <span className="min-w-0 flex-1 text-muted-foreground">
            Session kept: {remainingOpen} {remainingOpen === 1 ? "PR" : "PRs"} in the stack still build on this branch.
          </span>
          {nextOpen && onOpenPr && (
            <Button size="xs" variant="secondary" onClick={() => onOpenPr(nextOpen)}>
              Open #{nextOpen.number}
            </Button>
          )}
          {showSessionKept && onArchiveAnyway && (
            <Button size="xs" variant="ghost" onClick={onArchiveAnyway}>
              Archive anyway
            </Button>
          )}
        </div>
      )}

      <ol className="flex flex-col gap-1" aria-label="Stacked pull requests">
        {stack.items.map((item) => {
          const Icon = item.state === "MERGED"
            ? GitMerge
            : item.isDraft
              ? GitPullRequestDraft
              : item.state === "OPEN"
                ? GitPullRequest
                : CircleDot;
          const iconTone = item.state === "MERGED"
            ? "text-merged"
            : item.isDraft
              ? "text-muted-foreground"
              : "text-info";
          return (
            <li
              key={item.number}
              data-testid={`stack-pr-${item.number}`}
              data-current={item.isCurrent || undefined}
              className={cn(
                "flex items-start gap-2 rounded-md px-2 py-1.5",
                item.isCurrent ? "bg-selected text-foreground" : "text-muted-foreground hover:bg-veil",
              )}
            >
              <Icon className={cn("mt-0.5 size-3.5 shrink-0", iconTone)} aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  {onOpenPr && !item.isCurrent ? (
                    <button
                      type="button"
                      onClick={() => onOpenPr(item)}
                      className="truncate text-left font-medium text-foreground hover:underline"
                    >
                      #{item.number} {item.title}
                    </button>
                  ) : (
                    <span className="truncate font-medium text-foreground">
                      #{item.number} {item.title}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-faint">
                  {item.isCurrent && <span className="text-foreground">This PR · base <span className="font-mono">{item.base}</span></span>}
                  {!item.isCurrent && <span>base <span className="font-mono">{item.base}</span></span>}
                  {item.state === "MERGED" && <span className="text-merged">Merged</span>}
                  {item.blockedBy != null && (
                    <span className="text-warning" data-testid={`stack-blocked-${item.number}`}>Blocked by #{item.blockedBy}</span>
                  )}
                  {item.retargetedTo && (
                    <span className="text-info">Retargeted to <span className="font-mono">{item.retargetedTo}</span></span>
                  )}
                  {item.needsRebase && (
                    <span className="text-warning" data-testid={`stack-needs-rebase-${item.number}`}>Needs rebase</span>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
