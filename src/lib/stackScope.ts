/**
 * Event bridge for activating the "Stack changes" diff scope from the PR tab
 * (PRO-257 / PRO-259) and building stack rebase prompts.
 */
import type { PrStack } from "@/lib/api";

type Listener = (baseBranch: string) => void;
const listeners = new Map<string, Set<Listener>>();

export function onStackChangesScope(sourceKey: string, listener: Listener): () => void {
  let set = listeners.get(sourceKey);
  if (!set) {
    set = new Set();
    listeners.set(sourceKey, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) listeners.delete(sourceKey);
  };
}

export function requestStackChangesScope(sourceKey: string, baseBranch: string): void {
  const set = listeners.get(sourceKey);
  if (!set) return;
  for (const listener of [...set]) {
    listener(baseBranch);
  }
}

/** Build the rebase prompt sent to the agent when clicking "Sync stack" on a GitHub stack (PRO-257). */
export function buildSyncStackPrompt(stack: PrStack, currentBranch: string): string {
  const current = stack.items.find((item) => item.isCurrent) ?? stack.items.find((item) => item.head === currentBranch);
  const targetBase = current?.retargetedTo ?? current?.base ?? stack.rootBase;
  const order = stack.items.map((item) => `#${item.number} (${item.head} -> ${item.base}, ${item.state.toLowerCase()})`).join(", ");
  return [
    `Sync stacked branch \`${currentBranch}\` onto the latest \`${targetBase}\`.`,
    `Current stack order (bottom to top): ${order}.`,
    `1. Fetch the latest commits for \`${targetBase}\` from the remote.`,
    `2. Rebase \`${currentBranch}\` onto \`${targetBase}\` (use \`git rebase --onto\` if a lower PR in the stack was squash-merged).`,
    "3. Resolve any conflicts while preserving all work, run relevant checks, and report the result. Do not force push or merge without asking.",
  ].join("\n");
}
