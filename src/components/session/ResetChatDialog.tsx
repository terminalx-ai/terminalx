import { useEffect, useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage, type ResetBoundary, type ResetChatPreview, type ResetPreviewFile } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import type { ResetTarget } from "@/components/chat/Chat";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Starts the backend's refusal when restoring files would overwrite other changes (session_reset.rs `OVERLAP`). */
const OVERLAP = "Other changes to these files would be overwritten: ";
/** Ends that refusal: the token that confirms exactly the plan it lists (session_reset.rs `CONFIRM`). */
const CONFIRM = "Confirm: ";

/** The paths and confirmation token in an overlap refusal, or null for any other error. */
export function overlapRefusal(message: string): { paths: string[]; token: string } | null {
  const at = message.indexOf(OVERLAP);
  const confirm = message.lastIndexOf(CONFIRM);
  if (at < 0 || confirm < at) return null;
  const rest = message.slice(at + OVERLAP.length, confirm);
  const token = message.slice(confirm + CONFIRM.length).trim();
  try {
    const paths: unknown = JSON.parse(rest.slice(0, rest.lastIndexOf("]") + 1));
    return token && Array.isArray(paths) && paths.every((path) => typeof path === "string") ? { paths, token } : null;
  } catch {
    return null;
  }
}

const SHOWN = 5;

function splitPreviewPath(filePath: string): { name: string; dir: string | null } {
  const normalized = filePath.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { name: normalized, dir: null };
  return { name: normalized.slice(slash + 1), dir: normalized.slice(0, slash) };
}

function PreviewFileRow({ file }: { file: ResetPreviewFile }) {
  const { name, dir } = splitPreviewPath(file.path);
  const tooltip = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
  return (
    <li className="flex min-w-0 items-center gap-2.5 text-body" data-testid="reset-preview-file">
      <FileTypeIcon name={name} isDir={false} size={16} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={tooltip}>
        {name}
        {dir ? <span className="ml-1.5 text-support font-normal text-muted-foreground">{dir}</span> : null}
      </span>
      {file.status === "deleted" ? (
        <span className="ml-auto shrink-0 text-body font-medium text-destructive">Delete</span>
      ) : file.status === "added" ? (
        <span className="ml-auto shrink-0 text-body font-medium text-add">Restore</span>
      ) : file.binary ? (
        <span className="ml-auto shrink-0 text-body font-medium text-muted-foreground">Binary</span>
      ) : (
        <span className="ml-auto flex shrink-0 items-center gap-1.5 font-mono text-code tabular-nums">
          {file.additions > 0 && <span className="text-add">+{file.additions}</span>}
          {file.deletions > 0 && <span className="text-destructive">-{file.deletions}</span>}
          {file.additions === 0 && file.deletions === 0 && (
            <span className="font-sans text-muted-foreground">{file.status === "renamed" ? "Renamed" : "Modified"}</span>
          )}
        </span>
      )}
    </li>
  );
}

/** Mounted per selection, so confirmation always previews and names the selected turn. */
export function ResetChatDialog({
  reset: run,
  previewReset,
  endSeq,
  boundary = "afterTurn",
  mode,
  target,
  filesRestored,
  initialPreview,
  onClose,
  onSuccess,
  onWarning,
}: {
  /**
   * The session's reset (`TurnActions.reset`): this computer's runtime for a
   * local tab, the session's own for a cloud or machine one (#1326). Resolves
   * to a warning about what went wrong after the reset, or null.
   */
  reset: (endSeq: number | null, resetFiles: boolean, confirm: string | null, boundary?: ResetBoundary) => Promise<string | null>;
  /** Dry-run preview of files affected by resetting to `endSeq`. */
  previewReset?: (endSeq: number, boundary?: ResetBoundary) => Promise<ResetChatPreview>;
  endSeq: number | null;
  boundary?: ResetBoundary;
  /** "undo" = Confirm Undo, "edit" = Confirm Edit & Rewind, "redo" = Undo chat reset? (when endSeq === null). */
  mode?: "undo" | "edit" | "redo";
  /** The turn reset to, the turns that go, and fallback file count when preview is unavailable. */
  target?: ResetTarget;
  /** The agent's name, kept for caller compatibility. */
  agent?: string;
  /** Undo-reset (Redo) only: how many files the reset being undone restored. */
  filesRestored?: number;
  /** Optional pre-fetched preview (e.g. from Edit flow) to avoid double-fetching. */
  initialPreview?: ResetChatPreview | null;
  onClose: () => void;
  onSuccess?: (result: { resetFiles: boolean }) => void | Promise<void>;
  onWarning: (message: string) => void;
}) {
  const undo = endSeq === null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<{ paths: string[]; token: string } | null>(null);
  const [preview, setPreview] = useState<ResetChatPreview | null>(initialPreview ?? null);
  const [loadingPreview, setLoadingPreview] = useState(!undo && initialPreview === undefined && !!previewReset);
  const [revertFiles, setRevertFiles] = useState(true);
  const [previewFailed, setPreviewFailed] = useState(false);

  useEffect(() => {
    if (undo || endSeq === null || initialPreview !== undefined || !previewReset) return;
    let cancelled = false;
    setLoadingPreview(true);
    previewReset(endSeq, boundary)
      .then((result) => {
        if (cancelled) return;
        setPreview(result);
        setLoadingPreview(false);
      })
      .catch(() => {
        if (cancelled) return;
        setPreview(null);
        setPreviewFailed(true);
        setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
  }, [undo, endSeq, boundary, initialPreview, previewReset]);

  const canRevertFiles = preview ? preview.canRevertFiles : true;
  const willRevertFiles = !undo && canRevertFiles && revertFiles;
  const previewFiles = preview?.files ?? [];
  const hasFileChanges = preview ? previewFiles.length > 0 : (target?.files ?? 0) > 0;
  const previewOverlap = willRevertFiles && preview && preview.overlap.length > 0 ? preview.overlap : null;
  const overlap = refusal?.paths ?? previewOverlap;
  const confirmToken = refusal?.token ?? (previewOverlap ? preview?.overlapToken ?? null : null);

  async function confirmReset() {
    if (busy || loadingPreview) return;
    setBusy(true);
    setError(null);
    try {
      const warning = await run(endSeq, willRevertFiles, confirmToken, undo ? undefined : boundary);
      if (warning) onWarning(warning);
      await onSuccess?.({ resetFiles: willRevertFiles });
      onClose();
    } catch (e) {
      const message = errorMessage(e);
      const next = overlapRefusal(message);
      setRefusal(next);
      if (!next) setError(message);
    } finally {
      setBusy(false);
    }
  }

  const title = undo
    ? "Undo chat reset?"
    : mode === "edit"
      ? "Rewind to edit?"
      : "Undo this turn?";
  const verb = mode === "edit" ? "Rewind" : "Undo";

  const description = undo
    ? `Restore the conversation saved before the last reset. Messages sent since that reset will leave this chat.${filesRestored ? ` The ${filesRestored === 1 ? "file it restored goes" : `${filesRestored} files it restored go`} back to how ${filesRestored === 1 ? "it was" : "they were"} before the reset.` : ""}`
    : loadingPreview
      ? "Checking file changes…"
      : previewFailed && willRevertFiles
        ? "The chat goes back to this message, and so do the files changed since."
      : willRevertFiles && hasFileChanges
        ? "The chat goes back to this message, and these files with it:"
        : "The chat goes back to this message. No file changes.";

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent
        width="max-w-[30rem]"
        className="p-6"
        showClose={!busy}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          if (event.metaKey || event.ctrlKey) {
            event.preventDefault();
            void confirmReset();
            return;
          }
          const targetEl = event.target as HTMLElement | null;
          if (targetEl?.closest("button[data-reset-cancel], button[aria-label='Close']")) return;
          event.preventDefault();
          void confirmReset();
        }}
      >
        <DialogHeader className="mb-3 gap-2">
          <DialogTitle className="text-heading font-semibold">{title}</DialogTitle>
          <DialogDescription className="text-body text-muted-foreground">{description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-body">
          {!undo && (
            <div className="space-y-2.5">
              <Checkbox
                checked={willRevertFiles}
                disabled={busy || !canRevertFiles}
                label="Revert file changes"
                className="gap-2.5 text-body font-medium text-foreground"
                onChange={(checked) => {
                  setRevertFiles(checked);
                  setRefusal(null);
                  setError(null);
                }}
              >
                <span>Revert file changes</span>
              </Checkbox>

              {!canRevertFiles && preview?.unavailableReason && (
                <p className="text-support text-muted-foreground" data-testid="reset-revert-unavailable">
                  {preview.unavailableReason}
                </p>
              )}

              {previewFailed && !loadingPreview && (
                <p className="text-body text-warning" role="status" data-testid="reset-preview-failed">
                  Couldn’t check which files would change. Untick Revert file changes to rewind only the chat.
                </p>
              )}

              {loadingPreview && (
                <div className="tx-late flex items-center gap-2 text-support text-muted-foreground" data-testid="reset-preview-loading">
                  <ProcessingMark tone="current" decorative className="size-3.5" />
                  <span>Loading file changes…</span>
                </div>
              )}

              {!loadingPreview && willRevertFiles && previewFiles.length > 0 && (
                <ul
                  data-testid="reset-preview-files"
                  className="max-h-56 space-y-2 overflow-y-auto pt-1 scrollbar-thin"
                >
                  {previewFiles.map((file) => (
                    <PreviewFileRow key={`${file.status}:${file.path}`} file={file} />
                  ))}
                </ul>
              )}

              {!loadingPreview && preview?.isRunning && (
                <div
                  role="status"
                  data-testid="reset-running-notice"
                  className="rounded-lg px-3 py-2 text-body text-foreground bg-warning/8"
                >
                  The agent is working. It is interrupted first.
                </div>
              )}
            </div>
          )}

          {overlap && overlap.length > 0 && (
            <div role="alert" className="rounded-lg p-3 text-body bg-warning/8">
              <p>
                {overlap.length === 1 ? "This file was" : `${overlap.length} files were`} changed by another chat or by hand since {undo ? "the reset" : "this turn"}:
              </p>
              <ul className="my-1.5 space-y-0.5 font-mono">
                {overlap.slice(0, SHOWN).map((path) => (
                  <li key={path} className="truncate" title={path}>{path}</li>
                ))}
                {overlap.length > SHOWN && (
                  <li className="font-sans text-muted-foreground">and {overlap.length - SHOWN} more</li>
                )}
              </ul>
              <p>{undo ? "Undoing the reset" : "Reverting files"} removes those changes too.</p>
            </div>
          )}

          {error && <p role="alert" className="text-body text-destructive">{error}</p>}
        </div>

        <DialogFooter className="mt-6 items-center gap-2.5">
          <Button variant="ghost" data-reset-cancel disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="accent"
            disabled={busy || loadingPreview}
            data-testid="reset-confirm-button"
                        onClick={() => void confirmReset()}
          >
            {busy
              ? (undo ? "Restoring…" : "Undoing…")
              : undo
                ? (refusal ? "Undo anyway" : "Undo reset")
                : (
                  <>
                    <span>{refusal ? `${verb} anyway` : verb}</span>
                    <span aria-hidden className="ml-0.5 opacity-80">↵</span>
                  </>
                )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
