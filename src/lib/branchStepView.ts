import { useSyncExternalStore } from "react";
import type { PrCheck } from "@/lib/api";
import type { BranchAction, BranchSnapshot, BranchState } from "@/lib/branchStep";

/**
 * The branch's one next step as the session's header holds it: read, offered and run in one place. The Changes view
 * says and presses the same step through this, so the two can never name different ones or run it twice.
 */
export interface BranchStepView {
  state: BranchState;
  /** What the line reads of the branch; a paired machine's or a cloud workspace's has no more than this in common with a local one. */
  snapshot: Pick<BranchSnapshot, "base" | "behindUpstream"> & { pr: { number: number; checks?: PrCheck[] } | null };
  /** The machine or workspace the branch is on. Absent for this computer. */
  place?: string;
  /** What the step's button says now, the progress of a running action included. */
  label: string;
  action: BranchAction | null;
  enabled: boolean;
  busy: boolean;
  error: string | null;
  notice: string | null;
  /** Runs the step through the header's own checks and questions. */
  run: () => void;
}

const views = new Map<string, BranchStepView>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Null takes the step away: the header left, or the branch could not be read. */
export function noteBranchStep(sessionId: string, view: BranchStepView | null) {
  if (!view && !views.has(sessionId)) return;
  if (view) views.set(sessionId, view); else views.delete(sessionId);
  emit();
}

export function useBranchStepView(sessionId: string | undefined): BranchStepView | null {
  return useSyncExternalStore(subscribe, () => (sessionId ? views.get(sessionId) ?? null : null), () => null);
}

const checks = (n: number) => `${n} ${n === 1 ? "check" : "checks"}`;
/** The same words wherever failing checks are handed to the agent. */
export const fixChecksLabel = (failing: number) => failing > 0 ? `Fix ${failing} failing ${failing === 1 ? "check" : "checks"}` : "Fix checks";

export type StepLineTone = "neutral" | "working" | "attention" | "done" | "failed";

/** Where the branch stands, and in one sentence why its step is the next one. */
export function stepLine({ state, snapshot, place }: Pick<BranchStepView, "state" | "snapshot" | "place">, failing: number): { title: string; why: string; tone: StepLineTone } | null {
  const base = snapshot.base.replace(/^origin\//, "");
  switch (state) {
    case "hidden": return null;
    case "agentWorking": return { title: "The agent is working", why: "The next step comes back when it finishes.", tone: "working" };
    case "uncommitted": return { title: "Changes not committed yet", why: snapshot.pr ? `Commit and push them to add them to #${snapshot.pr.number}.` : "Commit and push them, then open a pull request.", tone: "attention" };
    case "noPr": return { title: "Pushed, no pull request yet", why: `Open one to run the checks and merge into ${base}.`, tone: "neutral" };
    case "ahead": return { title: "Commits not pushed yet", why: snapshot.pr ? `#${snapshot.pr.number} doesn’t have your newest commits.` : `They are only on ${place ?? "this computer"}.`, tone: "attention" };
    case "behind": return { title: snapshot.behindUpstream ? "Newer commits on the remote" : `Behind ${base}`, why: snapshot.behindUpstream ? "Pull them before you go on." : `Bring in what changed on ${base} first.`, tone: "attention" };
    case "diverged": return { title: "This branch and its remote differ", why: "Both have commits the other lacks. The agent keeps both sides.", tone: "failed" };
    case "conflicts": return { title: `Conflicts with ${base}`, why: "The same lines changed on both sides. It can’t merge until they are resolved.", tone: "failed" };
    case "changesRequested": return { title: "A reviewer asked for changes", why: "The agent can work through their comments.", tone: "attention" };
    case "draft": return { title: "Draft pull request", why: "Mark it ready when it can be reviewed.", tone: "neutral" };
    case "checksFailing": return { title: failing ? `${checks(failing)} failed` : "Checks failed", why: "The agent gets the logs.", tone: "failed" };
    case "checksPending": return { title: "Waiting for checks", why: "It can merge once GitHub says they passed.", tone: "working" };
    case "reviewRequired": return { title: "Can’t merge yet", why: `${base} still needs a review, or another rule set on GitHub.`, tone: "attention" };
    case "ready": return { title: "Ready to merge", why: `Everything ${base} asks for is done.`, tone: "done" };
    case "merged": return { title: `Merged into ${base}`, why: "This work is done.", tone: "done" };
  }
}

const METHOD_WORDS = {
  squash: (base: string) => `All commits become one commit on ${base}.`,
  merge: (base: string) => `Every commit is kept, joined to ${base} by a merge commit.`,
  rebase: (base: string) => `Every commit is kept and placed on top of ${base}.`,
} as const;
export const MERGE_VERB = { squash: "Squash and merge", merge: "Create merge commit", rebase: "Rebase and merge" } as const;
/** What a merge does, for someone who has not merged before. */
export function mergeWords(method: keyof typeof METHOD_WORDS, base: string): string {
  return METHOD_WORDS[method](base.replace(/^origin\//, ""));
}
