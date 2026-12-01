import { useEffect, useState } from "react";
import { FolderSync, RotateCcw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenuItem } from "@/components/ui/menu";
import { fs, type CloudMirrorDivergence } from "@/lib/api";
import {
  loadCloudMirror,
  resolveCloudMirror,
  restartCloudMirrorSync,
  setCloudMirrorEnabled,
  syncCloudMirrorNow,
  useCloudMirror,
  type CloudMirrorState,
} from "@/lib/cloudMirror";
import { cn } from "@/lib/cn";
import { isMac, thisComputer } from "@/lib/platform";
import { CloudSyncConflictView } from "./CloudSyncConflictView";

/**
 * Local file sync for a cloud workspace (PRO-25, PRO-139, docs/CLOUD-MIRROR.md):
 * opt-in sync, live status, last successful revision, viewer one-way indicator,
 * failure retry, and divergence resolution.
 */

export type MirrorRequest = { orgId: string; workspaceId: string; workspaceName: string };

export function CloudMirrorMenuItem({ onSelect }: { onSelect: () => void }) {
  return (
    <DropdownMenuItem onSelect={onSelect}>
      <FolderSync /> Local mirror…
    </DropdownMenuItem>
  );
}

const REASONS: Record<CloudMirrorDivergence["reason"], string> = {
  modified: "edited here",
  deleted: "deleted here",
  replaced: "replaced here by a link or folder",
  "in-the-way": "a file of yours is where the workspace has one",
};

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function megabytes(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** One line for where file sync stands. Used by the dialog and the header chip. */
export function mirrorSummary(state: CloudMirrorState): string {
  switch (state.phase) {
    case "off":
      return "Off";
    case "paused":
      return state.pendingUploads > 0
        ? `Paused · ${state.pendingUploads} local ${state.pendingUploads === 1 ? "edit" : "edits"} queued for reconnect`
        : "Paused: the workspace is not connected";
    case "queued":
      return "Preparing to sync files…";
    case "syncing":
      if (!state.revision && (!state.progress || state.progress.files === 0)) return "Preparing to sync files…";
      return state.progress ? `Copying files: ${state.progress.files} of ${state.progress.totalFiles}` : "Copying files";
    case "synced":
      return state.mode === "two-way" ? `Sync to ${thisComputer} · In sync` : `File changes synced to ${thisComputer}`;
    case "conflicts":
      return `Sync to ${thisComputer} paused for these files · everything else is in sync`;
    case "failed":
      return "Sync failed";
    case "diverged":
      return `${state.divergedTotal} local ${state.divergedTotal === 1 ? "change" : "changes"}: not syncing`;
    case "unsupported":
      return "This workspace's runtime is too old for a mirror";
  }
}

function skippedLine(skipped: Record<string, number> | null): string | null {
  if (!skipped) return null;
  const parts = [
    skipped.secret ? `${skipped.secret} secret ${skipped.secret === 1 ? "file" : "files"}` : null,
    skipped.toolConfig ? `${skipped.toolConfig} tool settings that run commands (agent, editor and Git hook configuration)` : null,
    skipped.gitDirectory ? `${skipped.gitDirectory} inside a folder Git would treat as a repository` : null,
    skipped.onDisk ? `${skipped.onDisk} that on this disk turned out to be part of a Git repository or tool settings` : null,
    skipped.collision ? `${skipped.collision} whose name is taken by another file on this disk` : null,
    skipped.tooLong ? `${skipped.tooLong} with a name too long for this disk` : null,
    skipped.excluded ? `${skipped.excluded} excluded by the repository` : null,
    skipped.symlink ? `${skipped.symlink} ${skipped.symlink === 1 ? "link" : "links"}` : null,
    skipped.tooLarge ? `${skipped.tooLarge} over 32 MB` : null,
    (skipped.unsupported ?? 0) + (skipped.invalid ?? 0) ? `${(skipped.unsupported ?? 0) + (skipped.invalid ?? 0)} other` : null,
  ].filter(Boolean);
  return parts.length ? `Not mirrored: ${parts.join(", ")}.` : null;
}

export function CloudMirrorDialog({ request, onClose }: { request: MirrorRequest; onClose: () => void }) {
  const { orgId, workspaceId } = request;
  const state = useCloudMirror(orgId, workspaceId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exportedTo, setExportedTo] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [resolvingConflicts, setResolvingConflicts] = useState(false);
  const on = state.phase !== "off";
  const viewOnly = on && state.mode === "one-way";
  const hasConflicts = (state.conflicts?.length ?? 0) > 0;

  // Reads this computer's record only: it connects to nothing.
  useEffect(() => {
    void loadCloudMirror({ orgId, workspaceId }).catch(() => undefined);
  }, [orgId, workspaceId]);

  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    work()
      .catch((failure) => setError(typeof failure === "string" ? failure : failure instanceof Error ? failure.message : "That did not work."))
      .finally(() => setBusy(false));
  };

  const revision = state.revision;
  const left = skippedLine(state.skipped);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent width="max-w-[36rem]" className="flex max-h-[85vh] flex-col" data-testid="cloud-mirror-dialog">
        <DialogHeader className="pr-6">
          <DialogTitle className="truncate">Local mirror · {request.workspaceName}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Sync this cloud workspace&apos;s files to a folder on this computer so you can work with local tools. When you have write access, local saves sync back to the cloud workspace;
            gitignored paths and secrets stay out. Viewers receive a one-way copy only. This is not a backup. The files come from the workspace as they are: treat them like a
            download{isMac ? ", and macOS asks before opening one" : ""}. An editor or build tool opened on the folder may still build or index it, which runs the workspace&apos;s code on
            this computer. The folder cannot be opened as a project or used by an agent here. The copy is removed from this computer if you lose access to the workspace, sign out, or the
            workspace is deleted; files you edited in it are kept aside.
          </DialogDescription>
        </DialogHeader>

        <div className="-mr-2 min-h-0 flex-1 space-y-3 overflow-y-auto pr-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                state.phase === "synced" ? "bg-add" : state.phase === "failed" || state.phase === "diverged" || state.phase === "conflicts" ? "bg-warning" : "bg-faint",
              )}
              aria-hidden
            />
            <span role="status" data-testid="cloud-mirror-state">
              {mirrorSummary(state)}
            </span>
            {viewOnly && (
              <span
                className="rounded-full bg-well px-2 py-0.5 text-2xs text-muted-foreground hairline"
                data-testid="cloud-mirror-view-only"
              >
                One-way (view only)
              </span>
            )}
          </div>

          {hasConflicts && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-well/40 px-3 py-2 hairline" data-testid="cloud-mirror-conflicts-banner">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-foreground">
                  {state.conflicts.length === 1 ? "1 file changed in both places" : `${state.conflicts.length} files changed in both places`}
                </p>
                <p className="text-2xs text-muted-foreground">Sync to {thisComputer} paused for these files · everything else is in sync</p>
              </div>
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setResolvingConflicts(true)}>
                Resolve conflicts
              </Button>
            </div>
          )}

          {state.phase === "synced" && (
            <p className="text-xs text-muted-foreground" data-testid="cloud-mirror-synced-note">
              {state.mode === "two-way" ? `File changes synced to ${thisComputer} and back to the cloud workspace.` : `File changes synced to ${thisComputer}.`}
            </p>
          )}

          {state.phase === "failed" && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-well/40 px-3 py-2 hairline" data-testid="cloud-mirror-failed">
              {state.error && (
                <p className="min-w-0 flex-1 text-xs text-destructive" role="alert">
                  {state.error}
                </p>
              )}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => syncCloudMirrorNow({ orgId, workspaceId }))}>
                Retry
              </Button>
            </div>
          )}
          {state.phase === "paused" && (
            <p className="text-xs text-muted-foreground">
              The mirror updates while the workspace is open and connected. It never starts a stopped workspace.
              {state.pendingUploads > 0 ? " Local edits made offline will upload automatically when the workspace reconnects." : ""}
            </p>
          )}

          {on && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
              <dt className="text-muted-foreground">Last synced</dt>
              <dd data-testid="cloud-mirror-revision">
                {revision ? (
                  <>
                    {when(revision.atMs)} · {revision.files} {revision.files === 1 ? "file" : "files"} · {megabytes(revision.bytes)}
                    {revision.repositories.map((repository) => (
                      <span key={repository.repo} className="block text-muted-foreground">
                        {repository.repo === "." ? "" : `${repository.repo}: `}
                        {repository.branch ?? "detached"} at {repository.head?.slice(0, 7) ?? "no commit"}, with the workspace&apos;s uncommitted files
                      </span>
                    ))}
                  </>
                ) : (
                  "Never"
                )}
              </dd>
              {state.root && (
                <>
                  <dt className="text-muted-foreground">Folder</dt>
                  <dd className="break-all font-mono text-2xs">{state.root}</dd>
                </>
              )}
            </dl>
          )}
          {on && left && <p className="text-xs text-muted-foreground">{left}</p>}

          {state.phase === "diverged" && (
            <div className="space-y-2 rounded-lg p-3 hairline" data-testid="cloud-mirror-diverged">
              <p>
                Files in the mirror were changed on this computer. The mirror is not being updated, and nothing here was overwritten or sent to the workspace. To sync again, choose what
                happens to these {state.divergedTotal === 1 ? "" : `${state.divergedTotal} `}local {state.divergedTotal === 1 ? "change" : "changes"}:
              </p>
              <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-2xs">
                {state.diverged.map((item) => (
                  <li key={item.path} className="flex gap-2">
                    <span className="min-w-0 flex-1 truncate">{item.path}</span>
                    <span className="shrink-0 font-sans text-muted-foreground">{REASONS[item.reason]}</span>
                  </li>
                ))}
                {state.divergedTotal > state.diverged.length && <li className="font-sans text-muted-foreground">and {state.divergedTotal - state.diverged.length} more</li>}
              </ul>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => run(async () => setExportedTo(await resolveCloudMirror({ orgId, workspaceId }, "export")))}
                >
                  Keep a copy, then use the workspace&apos;s files
                </Button>
                {confirmDiscard ? (
                  <div className="flex w-full flex-wrap items-center gap-2 rounded-md bg-well/40 px-2.5 py-2 text-xs" data-testid="cloud-mirror-discard-confirm">
                    <span className="min-w-0 flex-1">Discard your local edits and overwrite them with the workspace&apos;s files? This cannot be undone.</span>
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await resolveCloudMirror({ orgId, workspaceId }, "discard");
                          setConfirmDiscard(false);
                        })
                      }
                    >
                      Discard changes
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDiscard(false)}>
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" variant="destructive" disabled={busy} onClick={() => setConfirmDiscard(true)}>
                    Discard my changes
                  </Button>
                )}
              </div>
            </div>
          )}
          {exportedTo && (
            <p className="text-xs text-muted-foreground" data-testid="cloud-mirror-exported">
              Your versions were copied to <span className="break-all font-mono text-2xs">{exportedTo}</span>
            </p>
          )}

          {removing && (
            <div className="space-y-2 rounded-lg p-3 hairline">
              <p>Remove the mirrored files from this computer? Files you added to the mirror folder yourself are removed too. Copies you kept when resolving changes stay.</p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await setCloudMirrorEnabled({ orgId, workspaceId }, false, { removeFiles: true });
                      setRemoving(false);
                    })
                  }
                >
                  Remove the local copy
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {error && (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>

        <DialogFooter className="flex-wrap">
          {on && state.root && revision && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => run(() => fs.openPath(state.root!))}>
              Show folder
            </Button>
          )}
          {on && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => run(() => restartCloudMirrorSync({ orgId, workspaceId }))}>
              <RotateCcw className="size-3.5" aria-hidden /> Restart sync
            </Button>
          )}
          {on && !removing && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRemoving(true)}>
              Remove local copy…
            </Button>
          )}
          {on ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => run(() => setCloudMirrorEnabled({ orgId, workspaceId }, false))}>
              Turn off
            </Button>
          ) : (
            <Button size="sm" disabled={busy} onClick={() => run(() => setCloudMirrorEnabled({ orgId, workspaceId }, true))}>
              Turn on for this computer
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
      {resolvingConflicts && hasConflicts && (
        <CloudSyncConflictView
          orgId={orgId}
          workspaceId={workspaceId}
          conflicts={state.conflicts}
          onClose={() => setResolvingConflicts(false)}
        />
      )}
    </Dialog>
  );
}

function chipLabel(state: CloudMirrorState): string {
  switch (state.phase) {
    case "off":
      return "";
    case "paused":
      return state.pendingUploads > 0 ? `Sync paused (${state.pendingUploads} queued)` : "Mirror paused";
    case "queued":
      return "Preparing to sync files…";
    case "syncing":
      return !state.revision && (!state.progress || state.progress.files === 0) ? "Preparing to sync files…" : "Syncing files";
    case "synced":
      return state.mode === "two-way" ? `Sync to ${thisComputer} · In sync` : "One-way (view only)";
    case "conflicts": {
      const count = state.conflicts?.length ?? 0;
      return count === 1 ? "1 sync conflict" : `${count} sync conflicts`;
    }
    case "failed":
      return "Sync failed";
    case "diverged":
      return "Mirror: local changes";
    case "unsupported":
      return "Mirror unavailable";
  }
}

/** The header's note that file sync exists and where it stands. Hidden while sync is off. */
export function CloudMirrorChip({ orgId, workspaceId, onOpen }: { orgId: string; workspaceId: string; onOpen: () => void }) {
  const state = useCloudMirror(orgId, workspaceId);
  if (state.phase === "off") return null;
  const attention = state.phase === "failed" || state.phase === "diverged" || state.phase === "conflicts";
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        "ml-1 flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-2xs hairline outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        attention ? "text-warning" : "text-muted-foreground hover:text-foreground",
      )}
      data-testid="cloud-mirror-chip"
      title={`Local mirror: ${mirrorSummary(state)}. File changes synced to ${thisComputer}; it is not a backup.`}
      aria-label={`Local mirror: ${mirrorSummary(state)}`}
    >
      <FolderSync className="size-3" aria-hidden />
      {chipLabel(state)}
    </button>
  );
}
