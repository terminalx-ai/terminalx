import { useEffect, useRef, useState } from "react";
import type { PrMergeMethods } from "@terminalx/portable/workspaceGit";
import type { StackMergeEntry } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Notice } from "@/components/ui/page";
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

/**
 * What "Archive this session after merge" asks of this session's workspace once the merge is through: where clean-up
 * archives merged sessions, unticking it keeps this one; where it does not, ticking it opens the archive dialog. Only
 * the session's own pull request offers the choice: merging a linked one says nothing about this workspace.
 */
export function afterMerge(current: boolean, choices: MergeChoices | undefined, cleanupOn: boolean): "hold" | "archive" | null {
  if (!current || !choices) return null;
  if (!choices.archive && cleanupOn) return "hold";
  if (choices.archive && !cleanupOn) return "archive";
  return null;
}

/** The words for a method on its row: what the person's commits become. */
function description(method: MergeMethod, methods: PrMergeMethods | null | undefined, commits: number | null | undefined, base: string): string {
  if (!methodAllowed(methods, method)) return "Not allowed in this repository";
  if (method === "squash" && commits && commits > 1) return `Your ${commits} commits become one on ${base}.`;
  return mergeWords(method, base);
}

/** The open pull requests of a stack as they were shown, bottom first, each with the commit that is merged. */
export interface MergeStackOffer {
  rootBase: string;
  entries: StackMergeEntry[];
}

/** What the dialog asks about, as it was when it asked. Only this is ever merged. */
interface MergeOffer {
  number: number;
  url: string;
  base: string;
  headSha: string | null;
  commits: number | null;
  stack: MergeStackOffer | null;
}

const short = (sha: string) => sha.slice(0, 7);
const branchName = (base: string) => base.replace(/^origin\//, "");
const numbers = (stack: MergeStackOffer) => stack.entries.map((entry) => `#${entry.number}`).join(", ");

/** What is different now from what was asked, a sentence each. Empty while the question still stands. */
function changesSince(asked: MergeOffer, now: MergeOffer): string[] {
  const said: string[] = [];
  if (asked.url !== now.url || asked.number !== now.number) said.push(`This is #${now.number} now, not #${asked.number}.`);
  if (asked.base !== now.base) said.push(`It goes into ${branchName(now.base)} now, not ${branchName(asked.base)}.`);
  if (asked.headSha !== now.headSha) {
    said.push(asked.headSha && now.headSha ? `New commits were pushed: the branch is at ${short(now.headSha)} now, not ${short(asked.headSha)}.`
      : now.headSha ? `The branch was read again: it is at ${short(now.headSha)}.` : "The branch’s newest commit could not be read.");
  }
  // A stack read only after the dialog opened was never offered in it, so nothing that was asked is different.
  if (asked.stack) {
    const before = asked.stack;
    if (!now.stack) said.push("It is not part of a stack any more, or the stack could not be read.");
    else {
      const after = now.stack;
      if (before.rootBase !== after.rootBase) said.push(`The stack goes into ${branchName(after.rootBase)} now, not ${branchName(before.rootBase)}.`);
      if (numbers(before) !== numbers(after)) said.push(`The stack is ${numbers(after)} now. It was ${numbers(before)}.`);
      for (const entry of after.entries) {
        const was = before.entries.find((candidate) => candidate.number === entry.number);
        // This pull request's own new commits are said above.
        if (was && was.headSha !== entry.headSha && entry.number !== now.number) said.push(`New commits were pushed to #${entry.number}.`);
      }
      const own = (stack: MergeStackOffer) => stack.entries.find((entry) => entry.number === now.number)?.headSha;
      if (!said.length && own(before) !== own(after)) said.push(`New commits were pushed to #${now.number}.`);
    }
  }
  return said;
}

/**
 * The Merge button and its question. A merge reaches everyone on the base branch and is not undone from here, so it is
 * asked once, in plain words: what happens to the commits, and what happens to this session and branch afterwards.
 * The method used last here is chosen; the one the Merge shortcut uses shows its keys.
 *
 * The panel behind reads GitHub again every half minute, so the question is kept as it was asked. What is merged is what
 * it showed: when the pull request is different by then, the dialog says how, and merges nothing until that was looked at.
 */
export function MergeButton({ number, url, base, headSha, methods, commits, disabled, blocked, working, offered = true, size = "xs", variant, name, archive, canDeleteBranch, shortcutMethod, stack, onAsking, onMerge }: {
  number: number;
  url: string;
  base: string;
  /** The head commit this was read at: only that commit is merged. */
  headSha?: string | null;
  methods?: PrMergeMethods | null;
  commits?: number | null;
  disabled: boolean;
  /** Why it cannot be merged as it stands, where that is why it is disabled. */
  blocked?: string | null;
  working: boolean;
  /** False once there is nothing to merge: the button goes, and a question that is open says why it cannot be answered. */
  offered?: boolean;
  size?: "xs" | "sm";
  /** Quieter than the solid button, in a list where the merge is not the one thing to do. */
  variant?: "secondary" | "ghost";
  /** Whose pull request it is, for a screen reader, where several can be merged on one page. */
  name?: string;
  /** The archive choice's starting value, or null where the session cannot be archived from here. */
  archive: boolean | null;
  canDeleteBranch: boolean;
  /** The method the Merge pull request shortcut uses (the project's pipeline setting), when known. */
  shortcutMethod?: MergeMethod | null;
  /** The open pull requests of a stack, bottom first, when this one is part of it (PRO-257). */
  stack?: (MergeStackOffer & { onMergeStack: (method: MergeMethod, choices: MergeChoices, stack: MergeStackOffer) => void }) | null;
  /** Told when the question opens and closes, so that the panel keeps it on screen meanwhile. */
  onAsking?: (asking: boolean) => void;
  onMerge: (method: MergeMethod, choices: MergeChoices, asked: { number: number; headSha: string | undefined }) => void;
}) {
  const now: MergeOffer = {
    number, url, base, headSha: headSha || null, commits: commits ?? null,
    stack: stack && stack.entries.length >= 2 ? { rootBase: stack.rootBase, entries: stack.entries.map((entry) => ({ number: entry.number, headSha: entry.headSha })) } : null,
  };
  const [open, setOpenState] = useState(false);
  // Kept after the dialog closed too: it is still drawn while it leaves.
  const [asked, setAsked] = useState<MergeOffer>(now);
  const [method, setMethod] = useState<MergeMethod>(() => currentMergeMethod(url, methods));
  const [archiveChoice, setArchive] = useState<boolean | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const answered = useRef(false);
  const group = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const tellAsking = useRef(onAsking);
  tellAsking.current = onAsking;
  useEffect(() => () => tellAsking.current?.(false), []);

  const ordered = orderedMergeMethods(methods).filter((candidate) => methodAllowed(methods, candidate));
  const refused = orderedMergeMethods(methods).filter((candidate) => !methodAllowed(methods, candidate));
  const allowed = ordered.includes(method);
  const changes = open ? changesSince(asked, now) : [];
  const archiving = archive === null ? false : archiveChoice ?? archive;
  const keys = useKeymap()["git.merge"]?.[0];
  const into = branchName(asked.base);
  const stacked = asked.stack;
  const answerable = open && offered && !disabled && !working && allowed && changes.length === 0;
  const waiting = changes.length || !allowed ? null : blocked ? `It can’t be merged now: ${blocked}.` : disabled || working ? "Reading GitHub again…" : null;

  const setOpen = (next: boolean) => {
    setOpenState(next);
    onAsking?.(next);
  };
  const ask = () => {
    answered.current = false;
    setAsked(now);
    setMethod(currentMergeMethod(url, methods));
    setOpen(true);
  };
  const answer = (send: () => void) => {
    if (!answerable || answered.current) return;
    answered.current = true;
    setOpen(false);
    send();
  };
  const cancel = () => {
    answered.current = true;
    setOpen(false);
  };
  const lookAgain = () => {
    setAsked(now);
    // The button that was pressed goes: the keyboard stays in the question, not on the button that merges.
    group.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  };
  // A key that is still held from opening the dialog is not an answer to it.
  const notHeld = (event: React.KeyboardEvent) => { if (event.repeat) event.preventDefault(); };
  const move = (event: React.KeyboardEvent) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step || !ordered.length || (ordered.length < 2 && allowed)) return;
    event.preventDefault();
    const next = ordered[(ordered.indexOf(method) + step + ordered.length) % ordered.length]!;
    setMethod(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-method="${next}"]`)?.focus();
  };
  // Not `disabled`: the panel looks at GitHub every half minute, and the keyboard would lose its place each time.
  const held = { "aria-disabled": !answerable || undefined, onKeyDown: notHeld };
  const heldLook = "aria-disabled:cursor-not-allowed aria-disabled:opacity-45";
  return (
    <>
      {offered && <Button size={size} ref={button} variant={variant} aria-label={name ? `Merge ${name}` : undefined} busy={working} disabled={disabled} onClick={ask}>Merge</Button>}
      <Dialog open={open} onOpenChange={(next) => { if (!next) cancel(); }}>
        <DialogContent data-testid="merge-dialog" onCloseAutoFocus={(event) => { if (button.current) { event.preventDefault(); button.current.focus({ preventScroll: true }); } }}>
          <DialogHeader>
            <DialogTitle className="text-heading font-medium">Merge #{asked.number} into {into}?</DialogTitle>
            <DialogDescription className="text-body text-muted-foreground">Everyone who works from {into} gets these changes. Only a new change can take them back.</DialogDescription>
          </DialogHeader>
          {(changes.length > 0 || !allowed) && (
            <div data-testid="merge-changed" className="mb-4">
              <Notice tone="attention" title={changes.length ? "This changed after you opened it" : undefined}
                action={changes.length ? <Button size="sm" variant="secondary" onClick={lookAgain}>Show how it is now</Button> : undefined}>
                {changes.map((said) => <p key={said}>{said}</p>)}
                {!allowed && <p>{mergeMethodLabel(method)} is no longer allowed in this repository.{ordered.length ? " Choose another way." : ""}</p>}
              </Notice>
            </div>
          )}
          <div ref={group} role="radiogroup" aria-label="How to merge" onKeyDown={move} className="-mx-2 flex flex-col">
            {ordered.map((candidate, index) => (
              <button key={candidate} type="button" role="radio" aria-checked={candidate === method} data-method={candidate} tabIndex={candidate === method || (!allowed && index === 0) ? 0 : -1} onClick={() => setMethod(candidate)}
                className="flex items-start gap-3 rounded-lg px-2 py-2 text-start outline-none hover:bg-veil focus-visible:ring-2 focus-visible:ring-ring/45">
                <span aria-hidden className={cn("mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border", candidate === method ? "border-foreground" : "border-muted-foreground/60")}>
                  {candidate === method && <span className="size-2 rounded-full bg-foreground" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2 text-body text-foreground">
                    {mergeMethodLabel(candidate)}
                    {repositoryDefault(methods) === candidate && <span className="text-support text-muted-foreground">Usual here</span>}
                    {keys && shortcutMethod === candidate && <kbd className="ms-auto font-sans text-support text-faint">{joinKeycaps(keycaps(keys))}</kbd>}
                  </span>
                  <span className="block text-support text-muted-foreground">{description(candidate, methods, asked.commits, into)}</span>
                </span>
              </button>
            ))}
          </div>
          {refused.length > 0 && <p className="mt-1 text-support text-muted-foreground">This repository doesn’t allow {refused.map((candidate) => ({ merge: "merge commits", squash: "squashing", rebase: "rebasing" })[candidate]).join(" or ")}.</p>}
          {(archive !== null || canDeleteBranch) && (
            <div className="mt-4 flex flex-col gap-2 border-t border-hairline pt-4 text-body">
              {archive !== null && <Checkbox label="Archive this session after merge" checked={archiving} onChange={setArchive}>Archive this session after merge</Checkbox>}
              {canDeleteBranch && <Checkbox label="Delete the branch after merge" checked={deleteBranch} onChange={setDeleteBranch}>Delete the branch after merge</Checkbox>}
              {stacked && <p className="text-support text-muted-foreground" data-testid="merge-stack-choices">With the whole stack, this waits until all of it is merged{canDeleteBranch ? `, and only the branch of #${asked.number} is deleted` : ""}.</p>}
            </div>
          )}
          {asked.headSha && <p className="mt-3 text-support text-muted-foreground" data-testid="merge-head-pin">Merges the branch as of <span className="font-mono">{short(asked.headSha)}</span>. If someone pushes first, nothing is merged.</p>}
          {/* The line is always there, so that a look at GitHub does not move the buttons under the pointer. */}
          <p role="status" className="mt-1 min-h-4 text-support text-muted-foreground">{waiting}</p>
          <DialogFooter>
            {stacked && <Button variant="ghost" className={cn("me-auto", heldLook)} data-testid="merge-stack-item" title={`${stacked.entries.map((entry) => `#${entry.number}`).join(", then ")}. Stops at the first failure.`}
              {...held} onClick={() => answer(() => stack?.onMergeStack(method, { archive: archiving, deleteBranch }, stacked))}>Merge all {stacked.entries.length} in the stack</Button>}
            <Button variant="ghost" onClick={cancel}>Cancel</Button>
            <Button autoFocus className={heldLook} {...held} onClick={() => answer(() => onMerge(method, { archive: archiving, deleteBranch }, { number: asked.number, headSha: asked.headSha ?? undefined }))}>{method === "merge" ? "Merge" : mergeMethodLabel(method)}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
