import { checkCounts } from "@/lib/checks";
import type { PullRequest } from "@/lib/api";
import { isTerminalVerifyState, type VerifyPrRunSummaryItem, type VerifyStepSpec } from "@/lib/verifyPr";
import type { SessionStatusInput } from "@terminalx/portable/sessionStatus";

/**
 * What is known of finished work, as facts a person can decide on. Only what the app holds is said, each with what it
 * is about: a check of an older commit proves nothing of the newest one. What only the agent claims is not in here.
 */

export type FactTone = "good" | "bad" | "running" | "plain" | "warn";
export interface Fact { id: string; text: string; tone: FactTone; /** More of it, for whoever points at it. */ detail?: string }

const short = (sha: string) => sha.slice(0, 7);

/** Whether two names mean one commit, where either may be cut short. */
export function sameCommit(a: string, b: string): boolean {
  const [one, other] = [a.trim().toLowerCase(), b.trim().toLowerCase()];
  return one.length >= 7 && other.length >= 7 && (one.startsWith(other) || other.startsWith(one));
}

export type Proof =
  | { state: "none" }
  | { state: "running"; run: VerifyPrRunSummaryItem }
  /** It ran on the pull request's newest commit. */
  | { state: "passed" | "failed"; run: VerifyPrRunSummaryItem }
  /** It ran on another commit, or nobody can say which commit is the newest. */
  | { state: "outdated"; run: VerifyPrRunSummaryItem; head: string | null };

/** The Verify PR run that says something of the pull request as it is now. One that was cancelled says nothing. */
export function proofOf(runs: readonly VerifyPrRunSummaryItem[], headSha: string | null | undefined): Proof {
  const newest = runs.filter((run) => run.state !== "cancelled").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const head = headSha?.trim() || null;
  const own = head ? newest.filter((run) => sameCommit(run.headSha, head)) : [];
  const run = own[0] ?? newest[0];
  if (!run) return { state: "none" };
  if (!isTerminalVerifyState(run.state)) return { state: "running", run };
  if (!own.length) return { state: "outdated", run, head };
  return { state: run.state === "passed" ? "passed" : "failed", run };
}

/**
 * Whether a run tried anything of the work. With no step, or where the plan found nothing to run and only asked git
 * for its status, it ended well without having looked at a thing.
 */
export function provesSomething(run: Pick<VerifyPrRunSummaryItem, "totalSteps">, checklist: readonly VerifyStepSpec[] | null | undefined): boolean {
  return run.totalSteps > 0 && !(checklist?.length && checklist.every((step) => step.type === "shellCommand" && step.command === "git"));
}

/** `recorded`: the run left a video. `empty`: it tried nothing (`provesSomething`). */
export function proofFact(proof: Proof, recorded: boolean, empty = proof.state !== "none" && proof.run.totalSteps === 0): Fact | null {
  if (proof.state === "none") return null;
  const { run } = proof;
  const at = short(run.headSha);
  const video = recorded ? ", with a recording" : "";
  switch (proof.state) {
    case "running":
      return { id: "proof", text: `Proving ${at} now`, tone: "running" };
    case "passed":
      if (empty) return { id: "proof", text: `Nothing was tried at ${at}, so nothing is proved`, tone: "warn" };
      return { id: "proof", text: `Proved at ${at}: ${run.passedSteps} of ${run.totalSteps} steps passed${video}`, tone: "good" };
    case "failed":
      return { id: "proof", text: run.failedSteps ? `Proof failed at ${at}: ${run.failedSteps} of ${run.totalSteps} steps failed${video}` : `Proof did not finish at ${at}`, tone: "bad" };
    case "outdated":
      return proof.head
        ? { id: "proof", text: "Proof is out of date", detail: `It ${run.state === "passed" ? "passed" : "failed"} at ${at}, and the branch is at ${short(proof.head)}`, tone: "warn" }
        : { id: "proof", text: `Proof ${run.state === "passed" ? "passed" : "failed"} at ${at}. Whether that is the newest commit is not known`, tone: "warn" };
  }
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The state of the pull request's checks, from GitHub's own list. `mergeable`: what failed is not required for a merge. */
export function checksFact(pr: Pick<PullRequest, "checks" | "detailsError">, mergeable = false): Fact {
  if (pr.detailsError) return { id: "checks", text: "Checks could not be read", tone: "warn" };
  const { failed, running, passed, skipped, unknown } = checkCounts(pr.checks);
  if (failed) return mergeable ? { id: "checks", text: `${count(failed, "optional check")} failed`, tone: "warn" } : { id: "checks", text: `${count(failed, "check")} failed`, tone: "bad" };
  if (running) return { id: "checks", text: `${count(running, "check")} running`, tone: "running" };
  if (unknown) return { id: "checks", text: "Checks could not be read", tone: "warn" };
  if (passed) return { id: "checks", text: `${count(passed, "check")} passed`, tone: "good" };
  return { id: "checks", text: skipped ? "Every check was skipped" : "No checks ran", tone: "plain" };
}

/** The same as far as the session's own state tells it, for a pull request that is not read here. */
export function statusChecksFact(status: SessionStatusInput | null | undefined): Fact | null {
  const known = status?.branchStatus;
  if (!known?.checked || known.branch !== status?.branch || known.pr?.state !== "OPEN") return null;
  switch (known.pr.checks) {
    case "SUCCESS": return { id: "checks", text: "Checks passed", tone: "good" };
    case "FAILURE": case "ERROR": return { id: "checks", text: "Checks failed", tone: "bad" };
    case "PENDING": case "EXPECTED": return { id: "checks", text: "Checks running", tone: "running" };
    default: return null;
  }
}

/** Work that is on this computer and in no commit: a merge does not carry it. */
export function uncommittedFact(status: SessionStatusInput | null | undefined, files: number): Fact | null {
  if (status?.work !== "uncommitted") return null;
  return { id: "uncommitted", text: files ? `${count(files, "file")} not committed` : "Changes not committed", tone: "warn" };
}

export function sizeFact(size: { additions: number; deletions: number } | null | undefined): Fact | null {
  return size && size.additions + size.deletions > 0 ? { id: "size", text: `+${size.additions} −${size.deletions} lines`, tone: "plain" } : null;
}
