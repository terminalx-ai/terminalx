import type { CleanupRunSummary } from "@/lib/cleanupRun";
import { formatSize } from "@/lib/workspaceSizes";

/** "3.2 GB", or "about 3.2 GB" when some of it is what the review measured. */
export function freedText(sum: Pick<CleanupRunSummary, "freedBytes" | "freedEstimated">): string {
  return `${sum.freedEstimated ? "about " : ""}${formatSize(sum.freedBytes)}`;
}
