import type { GraphiteStackInfo, PrStack, PullRequest, StackItem } from "@/lib/api";

/**
 * Convert Graphite's `gt state` stack into a `PrStack` enriched with any loaded
 * GitHub PR metadata (PRO-259). Preserves `gt state`'s exact bottom-to-top order,
 * parent relationships (for "Stack changes"), and `needsRestack` flags.
 */
export function buildGraphitePrStack(
  gtStack: GraphiteStackInfo,
  prs: PullRequest[],
  githubStack: PrStack | null,
): PrStack | null {
  if (gtStack.branches.length < 2) return null;

  const prByHead = new Map<string, { number: number; title: string; url: string; state: string; isDraft: boolean; headSha: string }>();
  if (githubStack) {
    for (const item of githubStack.items) {
      prByHead.set(item.head, {
        number: item.number,
        title: item.title,
        url: item.url,
        state: item.state,
        isDraft: item.isDraft,
        headSha: item.headSha,
      });
    }
  }
  for (const pr of prs) {
    prByHead.set(pr.head, {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      isDraft: pr.isDraft,
      headSha: pr.headSha ?? "",
    });
  }

  let lastOpenNumber: number | null = null;
  let currentNumber = 0;
  const items: StackItem[] = gtStack.branches.map((branch, idx) => {
    const known = prByHead.get(branch.name);
    const number = known?.number ?? branch.prNumber ?? idx + 1;
    const state = known?.state ?? "OPEN";
    const isOpen = state === "OPEN";
    const blockedBy = isOpen ? lastOpenNumber : null;
    if (isOpen) lastOpenNumber = number;
    if (branch.isCurrent) currentNumber = number;
    return {
      number,
      title: known?.title ?? branch.name,
      url: known?.url ?? gtStack.stackUrl ?? "",
      state,
      isDraft: known?.isDraft ?? false,
      base: branch.parent,
      head: branch.name,
      headSha: known?.headSha ?? "",
      isCurrent: branch.isCurrent,
      blockedBy,
      needsRebase: branch.needsRestack,
      retargetedTo: null,
      position: idx + 1,
    };
  });

  const openCount = items.filter((item) => item.state === "OPEN").length;
  const currentIdx = items.findIndex((item) => item.isCurrent);
  const nextOpenNumber = currentIdx >= 0
    ? items.slice(currentIdx + 1).find((item) => item.state === "OPEN")?.number ?? null
    : null;

  const currentPr = prByHead.get(gtStack.currentBranch);
  const stackUrl = gtStack.stackUrl && currentPr && !gtStack.stackUrl.endsWith(`/${currentPr.number}`)
    ? `${gtStack.stackUrl}/${currentPr.number}`
    : gtStack.stackUrl ?? null;

  return {
    rootBase: gtStack.rootBase,
    items,
    openCount,
    currentNumber,
    nextOpenNumber,
    source: "graphite",
    stackUrl,
  };
}
