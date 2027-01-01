import type { PrAssociation, PullRequest } from "@/lib/api";
import { checkCounts } from "@/lib/checks";
import type { GitSource } from "@/lib/gitSource";

/**
 * Whether a pull request may be merged, and the one command that merges it: for the pull request panel and for Home,
 * so that no place has a gate of its own. Both ask with the same dialog (`MergeButton`) first.
 */

/** GitHub's lifecycle and queue take precedence over head-branch checks. */
export function mergeReadiness(
  pr: PullRequest,
  options?: { treatOptionalChecksAsBlocking?: boolean },
): { ok: boolean; label: string; waiting?: number } {
  const blocked = (label: string) => ({ ok: false, label });
  if (pr.state === "MERGED") return blocked("Merged");
  if (pr.state === "CLOSED") return blocked("Closed");
  if (pr.isDraft) return blocked("Draft");
  if (pr.detailsError) return blocked("Merge details unavailable");
  if (pr.mergeQueueEntry) {
    switch (pr.mergeQueueEntry.state) {
      case "AWAITING_CHECKS": return blocked("Checks running in queue");
      case "UNMERGEABLE": return blocked("Blocked in queue");
      case "LOCKED": return blocked("Locked");
      default: return blocked(`Queued (position ${pr.mergeQueueEntry.position})`);
    }
  }
  if (pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY") return blocked("Has conflicts");
  if (pr.mergeQueueEnabled && pr.autoMergeEnabled) return blocked("Waiting to enter merge queue");
  const treatOptional = options?.treatOptionalChecksAsBlocking === true;
  const counts = checkCounts(
    treatOptional ? pr.checks : pr.checks.filter((check) => pr.requiredChecks == null || pr.requiredChecks.includes(check.name)),
  );
  if (counts.failed) return blocked("Checks failing");
  // Checks still running are the wait only when nothing else holds the PR: review and a stale base
  // are said first. GitHub reports BLOCKED while required checks run, so that alone is still a wait.
  if (pr.mergeState === "BEHIND") return blocked("Behind base");
  if (pr.reviewDecision === "CHANGES_REQUESTED" || pr.reviewDecision === "REVIEW_REQUIRED") return blocked("Blocked");
  if (counts.running) return { ok: false, label: `Waiting for ${counts.running} ${counts.running === 1 ? "check" : "checks"}`, waiting: counts.running };
  if (pr.mergeState === "BLOCKED") return blocked(pr.mergeBlockedBy ? `Blocked: ${pr.mergeBlockedBy}` : "Blocked");
  if (pr.mergeState === "UNSTABLE" && !counts.unknown && pr.mergeable === "MERGEABLE") {
    if (treatOptional) return blocked("Checks failing");
    return { ok: true, label: "Unstable: optional checks failing" };
  }
  if (counts.unknown || pr.mergeable === "UNKNOWN" || pr.mergeState === "UNKNOWN") return blocked("Checking mergeability");
  return { ok: true, label: "Ready to merge" };
}

/**
 * Merges one pull request at the commit the person was shown: with a head that moved on, GitHub refuses. One the
 * session is known by is merged through its own repository, whatever is checked out here now.
 */
export async function mergePullRequest(source: GitSource, target: { association?: PrAssociation; number: number }, method: "merge" | "squash" | "rebase" | "queue", headSha: string | undefined): Promise<void> {
  await (target.association && source.prAccess ? source.prAccess(target.association).merge(method, headSha) : source.mergePr(target.number, method, headSha));
}
