import { useEffect, useState } from "react";
import { errorMessage, type TurnCheckpoint, type TurnUndoResult } from "@/lib/api";
import { localTurnCheckpoints, type TurnCheckpointApi } from "@/lib/turnCheckpoints";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { openChatLink, type ChatLinkContext } from "@/lib/chatLinks";
import { reviewPath } from "@/lib/editors";
import type { ChangeRange } from "@/lib/changes";
import { cn } from "@/lib/cn";
import { dirName, fileName, shortPath } from "@/lib/paths";
import type { TurnFileChange } from "@/lib/turnChanges";
import { requestTurnReview } from "@/lib/turnReviewScope";
import { Check, ChevronRight, FileDiff, Undo2 } from "@/icons";
import { useDisclosure } from "./disclosures";

/** Compact one-line summary of the user prompt for the Review panel's `For Turn` badge. */
function summarizeTurnPrompt(prompt?: string): string {
  const cleaned = (prompt ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Turn changes";
  return cleaned.length > 96 ? `${cleaned.slice(0, 95)}…` : cleaned;
}

/**
 * Compact per-turn file-change bar under a finished turn:
 * `N files changed  +A -R  >   [Review]`
 * Clicking the left summary expands the changed files (with Undo/Keep/Restore
 * controls when backed by a turn checkpoint); clicking `Review` opens the
 * Right Panel scoped directly to this turn's stacked diff.
 */
export function TurnChanges({
  changes: fallback,
  cwd,
  linkContext,
  checkpoint,
  range = null,
  turnPrompt,
}: {
  changes: TurnFileChange[];
  cwd?: string;
  linkContext?: ChatLinkContext;
  checkpoint?: { sessionId: string; tabId: string; seq: number; api?: TurnCheckpointApi };
  range?: ChangeRange | null;
  turnPrompt?: string;
}) {
  const [saved, setSaved] = useState<TurnCheckpoint | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [overlap, setOverlap] = useState<(TurnUndoResult & { action: "undo" | "restore" }) | null>(null);
  /** Keep takes Undo away for good, so it asks first. */
  const [confirmingKeep, setConfirmingKeep] = useState(false);
  // The turn's read, apart from Keep and Undo: a read that failed is offered again.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setSaved(null);
    setError(null);
    setLoadError(null);
    setOverlap(null);
    if (checkpoint) void (checkpoint.api ?? localTurnCheckpoints).get(checkpoint.sessionId, checkpoint.tabId, checkpoint.seq)
      .then((value) => { if (!cancelled) setSaved(value); })
      .catch((e) => { if (!cancelled) setLoadError(errorMessage(e)); });
    return () => { cancelled = true; };
  }, [checkpoint?.sessionId, checkpoint?.tabId, checkpoint?.seq, checkpoint?.api, reload]);

  const changes: TurnFileChange[] = saved
    ? saved.files.map((f) => ({
      path: f.path,
      kind: f.status === "added" ? "create" : f.status === "deleted" ? "delete" : "update",
      added: f.additions,
      removed: f.deletions,
    }))
    : fallback;

  const review = async (action: "keep" | "undo" | "restore", confirmed: string | null = null) => {
    if (!checkpoint || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { sessionId, tabId, seq } = checkpoint;
      const checkpoints = checkpoint.api ?? localTurnCheckpoints;
      let backupRef: string | null = null;
      if (action === "keep") await checkpoints.keep(sessionId, tabId, seq);
      else {
        const result = await (action === "restore" ? checkpoints.restore : checkpoints.undo)(sessionId, tabId, seq, confirmed);
        if (!result.undone) { setOverlap({ ...result, action }); return; }
        backupRef = result.backupRef ?? null;
        window.dispatchEvent(new Event("workspace-files-changed"));
      }
      setOverlap(null);
      setSaved((value) => value ? { ...value, reviewed: true, undone: action === "undo", restored: action === "restore", backupRef } : value);
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const [expanded, setExpanded] = useDisclosure("changes");
  if (!changes.length && !error && !loadError && !saved?.unavailableReason) return null;

  const totalAdded = changes.reduce((sum, c) => sum + c.added, 0);
  const totalRemoved = changes.reduce((sum, c) => sum + c.removed, 0);
  const effectiveCwd = linkContext?.cwd ?? cwd;

  const handleOpenReview = (focusPath?: string) => {
    const relativePaths = changes.map((c) => {
      if (effectiveCwd) return reviewPath(effectiveCwd, c.path) ?? shortPath(c.path, effectiveCwd);
      return c.path;
    });
    requestTurnReview({
      sourceKey: linkContext?.gitSourceKey ?? (effectiveCwd ? `local:${effectiveCwd}` : undefined),
      sessionId: linkContext?.sessionId ?? checkpoint?.sessionId,
      checkpointId: checkpoint ? JSON.stringify([checkpoint.sessionId, checkpoint.tabId, checkpoint.seq]) : null,
      range,
      promptLabel: summarizeTurnPrompt(turnPrompt),
      paths: relativePaths,
      focusPath,
    });
  };

  const canReviewActions = Boolean(saved && changes.length > 0 && !saved.reviewed && !saved.unavailableReason && !checkpoint?.api?.readOnly);
  const canRestore = Boolean(saved?.undone && saved.backupRef && !checkpoint?.api?.readOnly);

  return (
    <div
      className="mb-3 overflow-hidden rounded-xl border border-border-subtle bg-surface-subtle/40"
      data-testid="turn-changes"
      aria-label="Files changed in this turn"
    >
      {changes.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2">
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            data-testid="turn-changes-toggle"
            className="-ml-1.5 flex min-w-0 basis-[11rem] flex-1 items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <span className="min-w-0 truncate font-medium text-foreground/90 tabular-nums">
              {changes.length} {changes.length === 1 ? "file" : "files"} changed
            </span>
            {(totalAdded > 0 || totalRemoved > 0) && (
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
                {totalAdded > 0 && <span className="text-add">+{totalAdded}</span>}
                {totalRemoved > 0 && <span className="text-destructive">-{totalRemoved}</span>}
              </span>
            )}
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                expanded && "rotate-90",
              )}
            />
          </button>

          {saved?.reviewed && (
            <span role="status" className="shrink-0 text-2xs text-muted-foreground">
              {saved.undone ? "Undone" : saved.restored ? "Restored" : "Kept"}
            </span>
          )}

          <button
            type="button"
            onClick={() => handleOpenReview()}
            data-testid="turn-changes-review"
            className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border-control bg-popover/80 px-2.5 text-xs font-medium text-foreground/90 transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <FileDiff aria-hidden className="size-3.5 text-muted-foreground" />
            <span>Review</span>
          </button>
        </div>
      )}

      {expanded && changes.length > 0 && (
        <div className="border-t border-hairline bg-background/40 px-2 py-1.5" data-testid="turn-changes-list">
          <div className="flex flex-col gap-0.5">
            {changes.map((change) => {
              const rel = linkContext ? reviewPath(linkContext.cwd, change.path) : null;
              const diffable = !!rel && !!range;
              const displayShort = shortPath(change.path, effectiveCwd);
              const base = fileName(change.path);
              const dir = dirName(displayShort);
              const label = `${displayShort}${change.kind === "create" ? " (new)" : change.kind === "delete" ? " (deleted)" : ""}`;
              const clickable = Boolean(linkContext && (diffable || change.kind !== "delete"));
              return (
                <button
                  key={change.path}
                  type="button"
                  title={label}
                  disabled={!clickable}
                  onClick={clickable ? () => {
                    setError(null);
                    try {
                      if (rel && range && linkContext) handleOpenReview(rel);
                      else if (linkContext) void openChatLink({ kind: "local", href: change.path, path: change.path }, linkContext).catch((e) => setError(errorMessage(e)));
                    } catch (e) { setError(errorMessage(e)); }
                  } : undefined}
                  className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 enabled:hover:bg-surface-hover disabled:cursor-default"
                >
                  <FileTypeIcon name={base} isDir={false} size={14} />
                  <span
                    className={cn(
                      "min-w-0 truncate font-medium text-foreground/90",
                      dir ? "max-w-[65%]" : "flex-1",
                      change.kind === "delete" && "text-muted-foreground line-through",
                    )}
                  >
                    {base}
                  </span>
                  {dir && (
                    <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground/85">
                      {dir}
                    </span>
                  )}
                  <span className="ml-auto shrink-0 font-mono text-xs tabular-nums">
                    {change.added > 0 && <span className="text-add">+{change.added}</span>}
                    {change.added > 0 && change.removed > 0 && " "}
                    {change.removed > 0 && <span className="text-destructive">-{change.removed}</span>}
                  </span>
                </button>
              );
            })}
          </div>
          {(canReviewActions || canRestore) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 border-t border-hairline/70 px-1 pt-1.5">
              {canReviewActions && (
                <>
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => void review("undo")}><Undo2 /> Undo turn</Button>
                  <Button size="xs" variant="ghost" disabled={busy} onClick={() => setConfirmingKeep(true)}><Check /> Keep</Button>
                </>
              )}
              {canRestore && (
                <Button size="xs" variant="ghost" disabled={busy} title={`Backup: ${saved?.backupRef}`} onClick={() => void review("restore")}>Restore what Undo removed</Button>
              )}
            </div>
          )}
        </div>
      )}

      {canReviewActions && saved?.expiresIn ? (
        <p role="status" className="border-t border-hairline/60 px-3 py-1.5 text-xs text-muted-foreground">
          {expiryNote(saved.expiresIn)}
        </p>
      ) : null}
      {saved?.unavailableReason && (
        <p role="status" className="border-t border-hairline/60 px-3 py-1.5 text-xs text-muted-foreground">
          {saved.unavailableReason}
        </p>
      )}
      {error && (
        <p role="alert" className="border-t border-hairline/60 px-3 py-1.5 text-xs wrap-anywhere text-destructive">
          {error}
        </p>
      )}
      {loadError && (
        <p role="alert" className="flex flex-wrap items-center gap-2 border-t border-hairline/60 px-3 py-1.5 text-xs text-destructive">
          <span className="min-w-0 wrap-anywhere">Couldn’t read this turn’s changes. {loadError}</span>
          <Button size="xs" variant="outline" onClick={() => setReload((n) => n + 1)}>Retry</Button>
        </p>
      )}

      <Dialog open={!!overlap} onOpenChange={(open) => { if (!open && !busy) setOverlap(null); }}>
        <DialogContent showClose={!busy}>
          <DialogTitle>{overlap?.action === "restore" ? "Restore what Undo removed?" : `Undo turn ${saved?.number}?`}</DialogTitle>
          <DialogDescription className="mt-2 text-sm text-muted-foreground">{overlap?.action === "restore"
            ? "These files changed after Undo. Restoring the backup will replace those newer changes."
            : "Other tabs or sessions worked on these files during this turn, or later turns or your own edits changed them. Undo will replace those changes with the versions from before this turn."}</DialogDescription>
          <ul className="mt-3 max-h-48 overflow-auto font-mono text-sm [overflow-wrap:anywhere]">{overlap?.overlap.map((path) => <li key={path} className="break-all">{path}</li>)}</ul>
          {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={() => setOverlap(null)}>Cancel</Button>
            <Button variant="destructive" disabled={busy} onClick={() => overlap && void review(overlap.action, overlap.token)}>{overlap?.action === "restore" ? "Restore anyway" : "Undo anyway"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={confirmingKeep} onOpenChange={(open) => { if (!open && !busy) setConfirmingKeep(false); }}>
        <DialogContent showClose={!busy}>
          <DialogTitle>{`Keep turn ${saved?.number}'s changes?`}</DialogTitle>
          <DialogDescription className="mt-2 text-sm text-muted-foreground">Undo for this turn will no longer be offered.</DialogDescription>
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={() => setConfirmingKeep(false)}>Cancel</Button>
            <Button disabled={busy} onClick={() => { setConfirmingKeep(false); void review("keep"); }}>Keep</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** The workspace keeps the last turns' checkpoints only: say when this one's Undo is about to go. */
export function expiryNote(turns: number): string {
  return turns === 1
    ? "Undo for this turn expires after the next turn in this workspace."
    : `Undo for this turn expires after ${turns} more turns in this workspace.`;
}
