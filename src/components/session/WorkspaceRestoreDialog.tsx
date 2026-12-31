import { useEffect, useState, type ReactNode } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/controls";
import { Facts } from "@/components/ui/page";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { closeWorkspaceRestore, useDialogs } from "@/lib/dialogs";
import { homeShort, useHome } from "@/lib/homePath";
import { restoreWorkspace } from "@/lib/sessions";
import type { WorkspaceRestorePreview } from "@/types/session";

export function WorkspaceRestoreDialog() {
  const { workspaceRestore } = useDialogs();
  return workspaceRestore ? <Restore key={workspaceRestore} sessionId={workspaceRestore} /> : null;
}

/**
 * Put a removed workspace back (02.16): its commit and path, and, when its branch cannot be had back as it was, a
 * choice between a new branch from the recorded commit and that commit checked out detached.
 */
function Restore({ sessionId }: { sessionId: string }) {
  const home = useHome();
  const [preview, setPreview] = useState<WorkspaceRestorePreview | null>(null);
  const [branch, setBranch] = useState("");
  const [mode, setMode] = useState<"branch" | "detached">("branch");
  const [checking, setChecking] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setChecking(true);
    setError(null);
    setPreview(null);
    api.previewWorkspaceRestore(sessionId).then((value) => {
      if (!live) return;
      setPreview(value);
      setBranch(value.suggestedBranch);
    }).catch((error) => live && setError(errorMessage(error))).finally(() => live && setChecking(false));
    return () => { live = false; };
  }, [sessionId, attempt]);

  const detached = !!preview?.needsBranch && mode === "detached";
  const ready = !!preview && !busy && !checking && (!preview.needsBranch || detached || !!branch.trim());
  const restore = async () => {
    if (!preview || !ready) return;
    setBusy(true);
    setError(null);
    try {
      if (detached) await restoreWorkspace(sessionId, preview, null, true);
      else await restoreWorkspace(sessionId, preview, preview.needsBranch ? branch.trim() : null);
      closeWorkspaceRestore();
    } catch (error) {
      setPreview(null);
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const short = preview?.commit.slice(0, 7) ?? "";
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && closeWorkspaceRestore()}>
      <DialogContent width="max-w-[520px]" showClose={!busy}>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void restore();
          }}
        >
          <DialogHeader>
            <DialogTitle>{preview?.needsBranch ? "Restore on a new branch?" : "Restore session?"}</DialogTitle>
            <DialogDescription>
              {preview?.needsBranch
                ? `${preview.needsBranch} TerminalX can put the worktree back at the commit it was archived at.`
                : preview
                  ? <>TerminalX puts the worktree back on <span className="font-mono">{preview.branch}</span> and reopens {preview.sessionIds.length === 1 ? "its conversation" : `its ${preview.sessionIds.length} conversations`} there.</>
                  : "TerminalX puts the worktree back at the commit it was archived at."}
            </DialogDescription>
          </DialogHeader>
          {checking && <p role="status" className="flex items-center gap-2 text-body text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Checking the saved workspace…</p>}
          {preview && (
            <Facts className="text-body" facts={[
              !preview.needsBranch && !!preview.branch && { label: "Branch", value: <span className="block truncate font-mono">{preview.branch}</span> },
              { label: "Commit", value: <span className="font-mono" title={preview.commit}>{short}</span> },
              { label: "Path", value: <span className="block truncate font-mono" title={preview.path}>{homeShort(preview.path, home)}</span> },
            ]} />
          )}
          {preview?.legacy && <p className="mt-3 text-body text-warning">No removal commit was saved by this older version. This restores the branch at its current commit.</p>}
          {preview?.needsBranch && (
            <div role="radiogroup" aria-label="Restore as" className="mt-4 grid gap-1">
              <Choice selected={mode === "branch"} onSelect={() => setMode("branch")} label="New branch" disabled={busy}>
                {mode === "branch" && (
                  <TextField
                    aria-label="New branch name"
                    className="mt-1.5 font-mono"
                    value={branch}
                    onChange={(event) => setBranch(event.target.value)}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    autoFocus
                  />
                )}
              </Choice>
              <Choice selected={mode === "detached"} onSelect={() => setMode("detached")} label={`Detached at ${short}`} disabled={busy}>
                <div className="text-support text-muted-foreground">Read-only. Good for checking something without a branch.</div>
              </Choice>
            </div>
          )}
          {preview && <p className="mt-4 text-support text-muted-foreground">Tabs and terminals come back as they were. Only committed files do: uncommitted changes and deleted conversations can't be recovered.</p>}
          {error && <p role="alert" className="mt-3 whitespace-pre-line text-body text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={closeWorkspaceRestore}>Cancel</Button>
            {error && !preview && <Button type="button" variant="secondary" disabled={busy || checking} onClick={() => setAttempt((value) => value + 1)}>Check again</Button>}
            <Button type="submit" disabled={!ready}>
              {busy && <ProcessingMark size="icon" tone="current" decorative />} Restore session
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Choice({ selected, onSelect, label, disabled, children }: { selected: boolean; onSelect: () => void; label: string; disabled: boolean; children?: ReactNode }) {
  return (
    <div
      role="radio"
      aria-checked={selected}
      aria-label={label}
      aria-disabled={disabled || undefined}
      tabIndex={0}
      onClick={() => !disabled && onSelect()}
      onKeyDown={(event) => {
        if (disabled || event.key !== " ") return;
        if ((event.target as HTMLElement).tagName === "INPUT") return;
        event.preventDefault();
        onSelect();
      }}
      className={cn(
        "-mx-2 flex cursor-default items-start gap-2.5 rounded-[10px] px-2 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
        !selected && !disabled && "hover:bg-(--control)",
      )}
    >
      <span aria-hidden className={cn("mt-0.5 size-4 shrink-0 rounded-full", selected ? "border-[5px] border-accent" : "border border-muted-foreground/60")} />
      <div className="min-w-0 flex-1">
        <div className={"text-body font-medium"}>{label}</div>
        {children}
      </div>
    </div>
  );
}
