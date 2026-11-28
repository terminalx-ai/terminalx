import type { SessionStatusInput } from "@terminalx/portable/sessionStatus";
import type { BranchSnapshot } from "@/lib/branchStep";
import { isFailingCheck } from "@/lib/checks";
import { isQuickChat } from "@/lib/quickChats";
import type { Project, SessionEntry } from "@/types/session";

/**
 * Context-aware state gating for the command palette's "This session" actions
 * (PRO-201, screen 07.04). Each entry is shown only when it applies to the open
 * session's live Git, pull request, issue and privacy state.
 */

export interface SessionActionInput {
  session: SessionEntry;
  project?: Project | null;
  facts?: SessionStatusInput | null;
  branchSnapshot?: BranchSnapshot | null;
  privacyEnabled?: boolean;
}

export interface SessionActionState {
  isGitRepo: boolean;
  showChanges: boolean;
  commit: boolean;
  createPr: boolean;
  openPr: { number: number; url: string | null } | null;
  markReady: { number: number; url: string | null } | null;
  fixFailingChecks: { number: number | null; failingCount: number | null; url: string | null } | null;
  mergePr: { number: number; url: string | null } | null;
  linkIssue: boolean;
  copyLink: boolean;
  moveToSection: boolean;
  archiveSession: boolean;
}

/**
 * Shortcut action IDs replaced by state-gated entries in "This session" while a
 * local session is open, so gated-out actions never leak back into the list.
 */
export const SESSION_GATED_SHORTCUT_IDS = new Set([
  "panel.changes",
  "git.commitPush",
  "git.createPr",
  "git.merge",
  "git.fixChecks",
  "session.fixErrors",
  "session.linkIssue",
  "session.copyLink",
  "session.archive",
]);

/** Derive which session actions apply for the open local session. Pure. */
export function deriveSessionActionState({
  session,
  project,
  facts,
  branchSnapshot,
  privacyEnabled = false,
}: SessionActionInput): SessionActionState {
  const quick = isQuickChat(session);
  const isGitRepo = !quick && project?.kind !== "folder" && !session.worktreeRemoved;

  const validBranchStatus =
    facts?.branchStatus?.checked && (!session.branch || facts.branchStatus.branch === session.branch)
      ? facts.branchStatus
      : null;
  const statusPr = validBranchStatus?.pr ?? null;
  const snapPr = branchSnapshot?.pr ?? null;

  const prNumber = snapPr?.number ?? statusPr?.number ?? null;
  const prUrl = snapPr?.url ?? null;
  const prStateRaw = (snapPr?.state ?? statusPr?.state ?? null)?.toUpperCase() ?? null;
  const headMatches = validBranchStatus?.headMatches ?? null;

  const isOpenPr = prStateRaw === "OPEN";
  const isMergedPr = prStateRaw === "MERGED" || branchSnapshot?.state === "merged";

  const failingChecksFromSnap = snapPr?.checks
    ? new Set(snapPr.checks.filter(isFailingCheck).map((check) => check.name)).size
    : null;
  const hasFailingChecks = isOpenPr && (
    (failingChecksFromSnap !== null && failingChecksFromSnap > 0)
    || statusPr?.checks === "FAILURE"
    || statusPr?.checks === "ERROR"
    || branchSnapshot?.state === "checksFailing"
    || !!branchSnapshot?.actions.includes("fixChecks")
  );

  const isDraft = isOpenPr && (
    statusPr?.draft === true
    || branchSnapshot?.state === "draft"
    || !!branchSnapshot?.actions.includes("markReady")
  );

  const isReadyToMerge = isOpenPr && !isDraft && !hasFailingChecks && (
    branchSnapshot?.state === "ready"
    || !!branchSnapshot?.actions.includes("merge")
    || (
      statusPr?.mergeable === "MERGEABLE"
      && statusPr?.mergeStateStatus === "CLEAN"
      && (statusPr.checks === "SUCCESS" || statusPr.checks == null)
      && headMatches !== false
    )
    || statusPr?.inMergeQueue === true
  );

  const canCreatePr = isGitRepo
    && !isOpenPr
    && !(isMergedPr && headMatches !== false)
    && (!branchSnapshot || branchSnapshot.state !== "hidden");

  const hasUncommitted =
    facts?.work === "uncommitted"
    || branchSnapshot?.state === "uncommitted"
    || !!branchSnapshot?.actions.includes("commitPush");

  const explicitlyClean =
    facts?.work === "none"
    && !branchSnapshot?.actions.includes("commitPush")
    && branchSnapshot?.state !== "uncommitted";

  const commit = isGitRepo && (hasUncommitted || (!explicitlyClean && (!branchSnapshot || branchSnapshot.state === "noPr" || branchSnapshot.state === "ahead")));

  return {
    isGitRepo,
    showChanges: isGitRepo,
    commit,
    createPr: canCreatePr,
    openPr: isGitRepo && prNumber != null && (isOpenPr || isMergedPr) ? { number: prNumber, url: prUrl } : null,
    markReady: isGitRepo && isDraft && prNumber != null ? { number: prNumber, url: prUrl } : null,
    fixFailingChecks: isGitRepo && hasFailingChecks
      ? {
          number: prNumber,
          failingCount: failingChecksFromSnap && failingChecksFromSnap > 0 ? failingChecksFromSnap : null,
          url: prUrl,
        }
      : null,
    mergePr: isGitRepo && isReadyToMerge && prNumber != null ? { number: prNumber, url: prUrl } : null,
    linkIssue: !quick && !session.issue,
    copyLink: !privacyEnabled,
    moveToSection: true,
    archiveSession: !session.archived,
  };
}
