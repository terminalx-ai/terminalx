import { cn } from "@/lib/cn";

/**
 * A session row's unread mark: a small dot beside the title, which keeps its
 * weight (a bolder title would re-truncate). Decorative: the row says
 * "Unread" in its own accessible text.
 */
export function UnreadDot({ className }: { className?: string }) {
  return <span aria-hidden data-testid="row-unread-dot" className={cn("size-1.5 shrink-0 rounded-full bg-info", className)} />;
}
