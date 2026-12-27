import { useState } from "react";
import type { PrMergeMethods } from "@terminalx/portable/workspaceGit";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import { currentMergeMethod, mergeMethodLabel, methodAllowed, orderedMergeMethods, repositoryDefault, type MergeMethod } from "@/lib/mergeMethods";
import { mergeWords } from "@/lib/branchStepView";
import { keycaps, useKeymap, joinKeycaps } from "@/lib/shortcuts";

/** What to do around the merge, chosen as it is confirmed. */
export interface MergeChoices {
  /** Archive this session once merged: only offered for a workspace this app manages. */
  archive: boolean;
  /** Delete the head branch on GitHub once merged: only where the source can. */
  deleteBranch: boolean;
}

/** The words for a method on its row: what the person's commits become. */
function description(method: MergeMethod, methods: PrMergeMethods | null | undefined, commits: number | null | undefined, base: string): string {
  if (!methodAllowed(methods, method)) return "Not allowed in this repository";
  if (method === "squash" && commits && commits > 1) return `Your ${commits} commits become one on ${base}.`;
  return mergeWords(method, base);
}

/**
 * The Merge button and its question. A merge reaches everyone on the base branch and is not undone from here, so it is
 * asked once, in plain words: what happens to the commits, and what happens to this session and branch afterwards.
 * The method used last here is chosen; the one the Merge shortcut uses shows its keys.
 */
export function MergeButton({ number, url, base, headSha, methods, commits, disabled, working, size = "xs", archive, canDeleteBranch, shortcutMethod, stack, onMerge }: {
  number: number;
  url: string;
  base: string;
  /** The head commit this was read at: only that commit is merged. */
  headSha?: string | null;
  methods?: PrMergeMethods | null;
  commits?: number | null;
  disabled: boolean;
  working: boolean;
  size?: "xs" | "sm";
  /** The archive choice's starting value, or null where the session cannot be archived from here. */
  archive: boolean | null;
  canDeleteBranch: boolean;
  /** The method the Merge pull request shortcut uses (the project's pipeline setting), when known. */
  shortcutMethod?: MergeMethod | null;
  /** The open pull requests of a stack, bottom first, when this one is part of it (PRO-257). */
  stack?: { openNumbers: number[]; onMergeStack: (method: MergeMethod) => void } | null;
  onMerge: (method: MergeMethod, choices: MergeChoices) => void;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<MergeMethod | null>(null);
  const [archiveChoice, setArchive] = useState<boolean | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const ordered = orderedMergeMethods(methods).filter((method) => methodAllowed(methods, method));
  const refused = orderedMergeMethods(methods).filter((method) => !methodAllowed(methods, method));
  const current = picked ?? currentMergeMethod(url, methods);
  const archiving = archive === null ? false : archiveChoice ?? archive;
  const keys = useKeymap()["git.merge"]?.[0];
  const into = base.replace(/^origin\//, "");
  const stacked = stack && stack.openNumbers.length >= 2 ? stack : null;
  const move = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step || ordered.length < 2) return;
    event.preventDefault();
    const next = ordered[(ordered.indexOf(current) + step + ordered.length) % ordered.length]!;
    setPicked(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-method="${next}"]`)?.focus();
  };
  return (
    <>
      <Button size={size} busy={working} disabled={disabled} onClick={() => setOpen(true)}>Merge</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent data-testid="merge-dialog">
          <DialogHeader>
            <DialogTitle className="text-base font-medium">Merge #{number} into {into}?</DialogTitle>
            <DialogDescription className="text-sm text-muted-foreground">Everyone who works from {into} gets these changes. Only a new change can take them back.</DialogDescription>
          </DialogHeader>
          <div role="radiogroup" aria-label="How to merge" onKeyDown={move} className="-mx-2 flex flex-col">
            {ordered.map((method) => (
              <button key={method} type="button" role="radio" aria-checked={method === current} data-method={method} tabIndex={method === current ? 0 : -1} onClick={() => setPicked(method)}
                className="flex items-start gap-3 rounded-lg px-2 py-2 text-start outline-none hover:bg-veil focus-visible:ring-2 focus-visible:ring-ring/45">
                <span aria-hidden className={cn("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border", method === current ? "border-foreground" : "border-muted-foreground/60")}>
                  {method === current && <span className="size-2 rounded-full bg-foreground" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2 text-sm text-foreground">
                    {mergeMethodLabel(method)}
                    {repositoryDefault(methods) === method && <span className="text-xs text-muted-foreground">Usual here</span>}
                    {keys && shortcutMethod === method && <kbd className="ms-auto font-sans text-xs text-faint">{joinKeycaps(keycaps(keys))}</kbd>}
                  </span>
                  <span className="block text-xs text-muted-foreground">{description(method, methods, commits, into)}</span>
                </span>
              </button>
            ))}
          </div>
          {refused.length > 0 && <p className="mt-1 text-xs text-muted-foreground">This repository doesn’t allow {refused.map((method) => ({ merge: "merge commits", squash: "squashing", rebase: "rebasing" })[method]).join(" or ")}.</p>}
          {(archive !== null || canDeleteBranch) && (
            <div className="mt-4 flex flex-col gap-2 border-t border-hairline pt-4 text-sm">
              {archive !== null && <Checkbox label="Archive this session after merge" checked={archiving} onChange={setArchive}>Archive this session after merge</Checkbox>}
              {canDeleteBranch && <Checkbox label="Delete the branch after merge" checked={deleteBranch} onChange={setDeleteBranch}>Delete the branch after merge</Checkbox>}
            </div>
          )}
          {headSha && <p className="mt-3 text-xs text-muted-foreground" data-testid="merge-head-pin">Merges the branch as of <span className="font-mono">{headSha.slice(0, 7)}</span>. If someone pushes first, nothing is merged.</p>}
          <DialogFooter>
            {stacked && <Button variant="ghost" className="me-auto" data-testid="merge-stack-item" title={`${stacked.openNumbers.map((n) => `#${n}`).join(", then ")}. Stops at the first failure.`}
              onClick={() => { setOpen(false); stacked.onMergeStack(current); }}>Merge all {stacked.openNumbers.length} in the stack</Button>}
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button autoFocus onClick={() => { setOpen(false); onMerge(current, { archive: archiving, deleteBranch }); }}>{current === "merge" ? "Merge" : mergeMethodLabel(current)}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
