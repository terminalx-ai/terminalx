import { describe, expect, it } from "vitest";
import { checksFact, proofFact, proofOf, provesSomething, sameCommit, statusChecksFact, uncommittedFact } from "./deskProof";
import type { VerifyPrRunState, VerifyPrRunSummaryItem } from "./verifyPr";

const HEAD = "def5678aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const run = (headSha: string, state: VerifyPrRunState, createdAt = "2026-12-30T10:00:00Z", extra: Partial<VerifyPrRunSummaryItem> = {}): VerifyPrRunSummaryItem => ({
  runId: headSha + state + createdAt, repoSlug: "acme/shop", prNumber: 7, branch: "x", headSha, targetRuntime: "localHost", state, createdAt, updatedAt: createdAt, totalSteps: 5, passedSteps: 5, failedSteps: 0, ...extra,
});

describe("what proves finished work", () => {
  it("counts a run on the newest commit, also when one of the names is short", () => {
    const proof = proofOf([run("def5678", "passed")], HEAD);
    expect(proof.state).toBe("passed");
    expect(proofFact(proof, true)).toEqual({ id: "proof", text: "Proved at def5678: 5 of 5 steps passed, with a recording", tone: "good" });
  });

  it("says that a proof of an older commit is out of date, and never that the work is proved", () => {
    const proof = proofOf([run("abc1234", "passed")], HEAD);
    expect(proof.state).toBe("outdated");
    expect(proofFact(proof, false)).toEqual({ id: "proof", text: "Proof is out of date", detail: "It passed at abc1234, and the branch is at def5678", tone: "warn" });
  });

  it("does not call a proof current when nobody can say which commit is the newest", () => {
    const proof = proofOf([run("abc1234", "passed")], null);
    expect(proof.state).toBe("outdated");
    expect(proofFact(proof, false)?.text).toContain("Whether that is the newest commit is not known");
  });

  it("goes by the newest run on the newest commit, and passes over one that was cancelled", () => {
    const runs = [run(HEAD, "passed", "2026-12-30T10:00:00Z"), run(HEAD, "failed", "2026-12-30T11:00:00Z", { passedSteps: 3, failedSteps: 2 }), run(HEAD, "cancelled", "2026-12-30T12:00:00Z"), run("abc1234", "passed", "2026-12-30T13:00:00Z")];
    const proof = proofOf(runs, HEAD);
    expect(proof.state).toBe("failed");
    expect(proofFact(proof, false)).toMatchObject({ text: "Proof failed at def5678: 2 of 5 steps failed", tone: "bad" });
  });

  it("says nothing where there is no run, and does not match a name too short to tell", () => {
    expect(proofFact(proofOf([], HEAD), false)).toBeNull();
    expect(sameCommit("def", HEAD)).toBe(false);
  });

  it("tells the checks from GitHub's list, and an optional failure apart from one that holds the merge", () => {
    const check = (state: string) => ({ name: state, state }) as never;
    expect(checksFact({ checks: [check("success"), check("success")] })).toMatchObject({ text: "2 checks passed", tone: "good" });
    expect(checksFact({ checks: [check("failure")] })).toMatchObject({ text: "1 check failed", tone: "bad" });
    expect(checksFact({ checks: [check("failure")] }, true)).toMatchObject({ text: "1 optional check failed", tone: "warn" });
    expect(checksFact({ checks: [] })).toMatchObject({ text: "No checks ran", tone: "plain" });
  });

  it("does not take a run that tried nothing for a proof", () => {
    const git = { id: "g", label: "Verify PR checkout state", type: "shellCommand" as const, command: "git", args: ["status"] };
    expect(provesSomething({ totalSteps: 1 }, [git])).toBe(false);
    expect(provesSomething({ totalSteps: 2 }, [git, { ...git, command: "pnpm" }])).toBe(true);
    const none = proofFact(proofOf([run(HEAD, "passed", undefined, { totalSteps: 0, passedSteps: 0 })], HEAD), false);
    expect(none).toEqual({ id: "proof", text: "Nothing was tried at def5678, so nothing is proved", tone: "warn" });
  });

  it("does not say that no check ran when GitHub did not tell", () => {
    expect(checksFact({ checks: [], detailsError: "HTTP 502" })).toMatchObject({ text: "Checks could not be read", tone: "warn" });
  });

  it("does not tell the checks of another branch, or of work whose state is not known", () => {
    const pr = { number: 1, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false };
    expect(statusChecksFact({ tabs: [], branch: "a", branchStatus: { branch: "a", checked: true, pr } })?.text).toBe("Checks passed");
    expect(statusChecksFact({ tabs: [], branch: "a", branchStatus: { branch: "b", checked: true, pr } })).toBeNull();
    expect(statusChecksFact(null)).toBeNull();
    expect(uncommittedFact({ tabs: [], work: "uncommitted" }, 1)?.text).toBe("1 file not committed");
    expect(uncommittedFact({ tabs: [] }, 4)).toBeNull();
  });
});
