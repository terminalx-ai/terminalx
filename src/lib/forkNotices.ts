import { errorMessage } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import type { TabEntry } from "@/types/session";

/**
 * Transcript notice shown at the top of a forked tab (PRO-236, screen 03.16):
 * `Forked from "Fix duplicate permission cards", turn 2` (or without the turn
 * when forked from the latest state).
 */
export function forkNotice(tab: Pick<TabEntry, "forkedFromTitle" | "forkedFromTurn">): string | null {
  const title = tab.forkedFromTitle?.trim();
  if (!title) return null;
  return typeof tab.forkedFromTurn === "number"
    ? `Forked from "${title}", turn ${tab.forkedFromTurn}`
    : `Forked from "${title}"`;
}

/**
 * Show the fork completion toast (PRO-236, screen 03.16): e.g.
 * "Forked to a new tab from turn 2". When the backend returned a file-state
 * caveat (`note`), surface it as a warning without losing the heading.
 */
export function showForkSuccess(into: "tab" | "session", turn?: number | null, note?: string | null): void {
  const base = into === "tab" ? "Forked to a new tab" : "Forked to a new session";
  const title = typeof turn === "number" ? `${base} from turn ${turn}` : base;
  if (note) {
    showError(note, undefined, { title, tone: "warning", copy: false });
  } else {
    showError("", undefined, { title, tone: "success", copy: false });
  }
}

/**
 * Show a fork failure toast, mapping detached-HEAD refusals to the design's
 * exact copy (PRO-236, screen 03.16).
 */
export function showForkError(error: unknown): void {
  const text = errorMessage(error);
  if (/HEAD is detached/i.test(text)) {
    showError("Check out a branch in this worktree, then try again", undefined, {
      title: "Can't fork: HEAD is detached",
      key: "fork:detached-head",
      tone: "warning",
      icon: "branch",
      copy: false,
    });
    return;
  }
  showError("Couldn't fork the conversation", error);
}
