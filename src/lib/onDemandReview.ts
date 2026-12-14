import { useSyncExternalStore } from "react";
import { FIRST_RUN_PERMISSION_MODE } from "@terminalx/portable/agentSettings";
import { agent } from "@/lib/api";
import { setDraft } from "@/lib/drafts";
import { defaultFavourite } from "@/lib/favourites";
import { normalizeReviewModel, type ReviewModelChoice } from "@/lib/reviewModel";
import { getPrefs, setPrefs, subscribePrefs } from "@/lib/prefs";
import { addTab } from "@/lib/sessions";
import type { ChangedFile } from "@/types/session";

export { normalizeReviewModel, type ReviewModelChoice } from "@/lib/reviewModel";

export interface ReviewPromptContext {
  scopeLabel: string;
  scope: "all" | "stack" | "uncommitted" | "turn" | "checkpoint" | "commit" | "history";
  base?: string | null;
  head?: string | null;
  target?: string | null;
  commit?: string | null;
  files: readonly ChangedFile[];
  customInstructions?: string | null;
}

const UNCOMMITTED_SCOPE_EVENT = "terminalx:changes-uncommitted-scope";

export function getReviewModel(): ReviewModelChoice | null {
  return getPrefs().reviewModel;
}

export function setReviewModel(choice: ReviewModelChoice | null): void {
  setPrefs({ reviewModel: normalizeReviewModel(choice) });
}

export function useReviewModel(): ReviewModelChoice | null {
  return useSyncExternalStore(subscribePrefs, getReviewModel, getReviewModel);
}

/** Resolve which agent, model and effort an on-demand review tab should start with. */
export function resolveReviewModel(): { agent: string; model: string; effort: string | null } {
  const configured = getReviewModel();
  if (configured) {
    return { agent: configured.agent, model: configured.model, effort: configured.effort ?? null };
  }
  const slot = defaultFavourite();
  if (slot) {
    return { agent: slot.provider, model: slot.model, effort: slot.effort ?? null };
  }
  const prefs = getPrefs();
  const fallbackAgent = prefs.lastAgent || "claude";
  const model = prefs.lastModel[fallbackAgent] || (fallbackAgent === "codex" ? "gpt-5.4" : fallbackAgent === "claude" ? "sonnet" : "");
  const effort = prefs.lastEffort[fallbackAgent] ?? null;
  return { agent: fallbackAgent, model, effort };
}

/** Build the reviewer prompt for the active Changes diff scope (PRO-242). */
export function buildReviewPrompt(context: ReviewPromptContext): string {
  const { scopeLabel, scope, base, head, target, commit, files, customInstructions } = context;
  const count = files.length;
  const scopeLine =
    (scope === "all" || scope === "stack") && target
      ? `${scopeLabel} against ${target}`
      : scope === "commit" && commit
        ? `${scopeLabel} (${commit.slice(0, 7)})`
        : scopeLabel;

  const inspectHint =
    scope === "uncommitted"
      ? "Inspect the uncommitted changes with `git diff` (and `git diff --cached` / `git status` for staged and untracked files)."
      : scope === "commit" && commit
        ? `Inspect this commit with \`git show ${commit}\`.`
        : base && head
          ? `Inspect the diff with \`git diff ${base}..${head}\`.`
          : base
            ? `Inspect the diff against \`${base}\` with \`git diff ${base}\`.`
            : target
              ? `Inspect the diff against \`${target}\` with \`git diff ${target}...HEAD\`.`
              : "Inspect the current workspace diff with `git diff`.";

  const maxListed = 40;
  const fileLines = files.slice(0, maxListed).map((file) => {
    const stat = file.additions || file.deletions ? ` (+${file.additions}/-${file.deletions})` : "";
    const rename = file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path;
    return `- ${rename} [${file.status}]${stat}`;
  });
  if (files.length > maxListed) {
    fileLines.push(`- … and ${files.length - maxListed} more files`);
  }

  const parts = [
    `Review the code changes in scope: **${scopeLine}** (${count} ${count === 1 ? "file" : "files"}).`,
    "",
    inspectHint,
    "Do not edit, commit, stash, or push anything — leave the checkout as you found it.",
    "Focus on correctness, bugs, edge cases, regressions, security issues, and missing tests. Cite file paths and line numbers for each finding.",
  ];

  if (fileLines.length > 0) {
    parts.push("", "Changed files:", ...fileLines);
  }

  const extra = (customInstructions ?? getPrefs().actionPrompts.review ?? "").trim();
  if (extra) {
    parts.push("", "Additional review instructions:", extra);
  }

  return parts.join("\n");
}

/** Open a new reviewer tab over the active diff scope, either sending immediately or staging in the composer. */
export async function startOnDemandReview({
  sessionId,
  context,
  editBeforeSending = false,
}: {
  sessionId: string;
  context: ReviewPromptContext;
  editBeforeSending?: boolean;
}): Promise<{ tabId: string; prompt: string }> {
  const prompt = buildReviewPrompt(context);
  const resolved = resolveReviewModel();
  const permissionMode = getPrefs().lastMode || FIRST_RUN_PERMISSION_MODE;
  const tab = await addTab(sessionId, resolved.agent, resolved.model, resolved.effort, permissionMode);
  if (editBeforeSending) {
    setDraft(tab.id, prompt);
    requestAnimationFrame(() => {
      const composer = [...document.querySelectorAll<HTMLTextAreaElement>("[data-composer]")]
        .find((el) => el.getClientRects().length);
      composer?.focus({ preventScroll: true });
    });
  } else {
    await agent.send(sessionId, tab.id, prompt);
  }
  return { tabId: tab.id, prompt };
}

/** Ask Changes to switch to the Uncommitted changes scope (⌘⌥U). */
export function requestUncommittedScope(): void {
  window.dispatchEvent(new CustomEvent(UNCOMMITTED_SCOPE_EVENT));
}

export function onUncommittedScope(listener: () => void): () => void {
  window.addEventListener(UNCOMMITTED_SCOPE_EVENT, listener);
  return () => window.removeEventListener(UNCOMMITTED_SCOPE_EVENT, listener);
}

/**
 * Focus the next or previous rendered review comment / GitHub review thread
 * inside `container` (⌘⌥J / ⌘⌥K, PRO-242). Returns true when a comment was focused.
 */
export function focusAdjacentComment(container: ParentNode | null | undefined, direction: 1 | -1): boolean {
  if (!container) return false;
  const nodes = [...container.querySelectorAll<HTMLElement>("[data-review-comment], [data-review-thread]")];
  if (nodes.length === 0) return false;
  const active = document.activeElement;
  const currentIndex = nodes.findIndex((node) => node === active || (active instanceof Node && node.contains(active)));
  const nextIndex =
    currentIndex < 0
      ? direction > 0
        ? 0
        : nodes.length - 1
      : (currentIndex + direction + nodes.length) % nodes.length;
  const target = nodes[nextIndex];
  if (!target) return false;
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.scrollIntoView?.({ block: "center" });
  target.focus({ preventScroll: true });
  return true;
}
