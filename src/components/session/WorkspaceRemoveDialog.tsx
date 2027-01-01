import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TriangleAlert } from "@/icons";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/controls";
import { Section, StateWord } from "@/components/ui/page";
import { CONVERSATION_DELETION } from "@/lib/conversationRetention";
import type { ArchiveFailure } from "@terminalx/portable/workspace";
import { ArchiveTerminal } from "@/components/terminal/ArchiveTerminal";
import { archiveFailureDetail, archiveFailureTitle, useArchiveTerminal } from "@/lib/archiveScript";
import { errorMessage } from "@/lib/api";
import { WorkspaceRpcError } from "@terminalx/portable/workspace";
import { closeWorkspaceRemove, openWorktreeCleanup, useDialogs } from "@/lib/dialogs";
import { initialDeleteBranch, loadRemoveWorkspaceBehavior } from "@/lib/removeWorkspaceBehavior";
import { unsavedFiles, unsavedWarning } from "@/lib/editors";
import { relocateSession } from "@/lib/sessions";
import { localWorkspaceHost, type WorkspaceHost } from "@/lib/workspaceRemoval";
import { dismissWorkspaceRemoval, startWorkspaceRemoval, useWorkspaceRemovalJob } from "@/lib/workspaceRemoveRun";
import { confirmRiskyRemoval } from "@/lib/worktreeConfirm";
import type { Landed, WorkspaceDisposition } from "@/types/session";

const MERGED_HOW: Record<NonNullable<Landed["merged"]>, string> = {
  ancestor: "is in",
  rebase: "was rebased into",
  squash: "was squash-merged into",
  noChanges: "changes nothing relative to",
  superseded: "is backed up; its run merged into",
};

/**
 * The one dialog for removing a workspace, whichever way it was started: the
 * workspace menu, the right panel, settling, or deleting a workspace's last
 * session. Removing the checkout keeps conversations by default through the
 * existing settle transition. Permanent conversation deletion is a separate
 * explicit choice, regardless of whether the checkout is clean and merged.
 *
 * One check decides how much confirmation is needed: the workspace is safe
 * when it is clean and its work is merged into the default branch. Then the
 * button here is the only confirmation. Otherwise what would be lost is
 * listed and a second, explicit confirmation is asked.
 */
export function WorkspaceRemoveDialog() {
  const { workspaceRemove: request } = useDialogs();
  const [failure, setFailure] = useState<ArchiveFailure | null>(null);
  const [showLog, setShowLog] = useState(false);
  const archivePane = useArchiveTerminal(request?.path ?? null);
  const [disp, setDisp] = useState<WorkspaceDisposition | null>(null);
  // The check itself failed: the workspace is then as unknown as one that
  // could not be verified.
  const [checkFailed, setCheckFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"relocate" | "verify" | null>(null);
  // A create the host never verified blocks the check; the host can settle it by URL.
  const [pendingPr, setPendingPr] = useState<string | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(true);
  const userToggledDeleteBranch = useRef(false);
  const [deleteConversations, setDeleteConversations] = useState(false);
  const activeRequest = useRef(request);
  activeRequest.current = request;

  const check = useCallback(async (host: WorkspaceHost, projectPath: string | null, isLive: () => boolean = () => true) => {
    setDisp(null);
    setCheckFailed(false);
    setPendingPr(null);
    try {
      // The one caller that fetches: the answer decides whether this
      // workspace can go with a single confirmation.
      const [d, behavior] = await Promise.all([
        host.disposition({ fetch: true }),
        loadRemoveWorkspaceBehavior(projectPath),
      ]);
      if (!isLive()) return;
      setDisp(d);
      // Preselect according to the user's/project's "When removing a workspace"
      // default unless the user already toggled the switch in this dialog.
      // Existing unpushed-commit and open-PR guards still apply regardless.
      if (!userToggledDeleteBranch.current) {
        setDeleteBranch(initialDeleteBranch(behavior, !!d.landed?.safe));
      }
    } catch (e) {
      if (!isLive()) return;
      setCheckFailed(true);
      setError(errorMessage(e));
      const url = e instanceof WorkspaceRpcError && e.code === "pending_pr_creation" ? (e.data as { url?: unknown } | undefined)?.url : undefined;
      if (typeof url === "string") setPendingPr(url);
    }
  }, []);

  // The host that owns the workspace: this computer, unless the request names a cloud runtime.
  const host = useMemo(() => (request ? (request.host ?? localWorkspaceHost(request.projectPath, request.path)) : null), [request]);
  const job = useWorkspaceRemovalJob(host?.key ?? null);
  const attachedJob = job && (job.status === "running" || (request?.removalJobId !== undefined && job.id === request.removalJobId)) ? job : null;
  const attachedJobId = attachedJob?.id ?? null;
  const attachedJobStatus = attachedJob?.status ?? null;
  const attachedJobRef = useRef(attachedJob);
  attachedJobRef.current = attachedJob;

  useEffect(() => {
    if (!host || !request) return;
    setBusy(null);
    const currentJob = attachedJobRef.current;
    if (currentJob?.status === "running") {
      setShowLog(false);
      return;
    }
    if (currentJob?.status === "failed") {
      setShowLog(false);
      setDeleteConversations(currentJob.deleteConversations);
      userToggledDeleteBranch.current = true;
      setDeleteBranch(currentJob.deleteBranch);
      if (currentJob.archiveFailure) {
        setFailure(currentJob.archiveFailure);
        setError(currentJob.error);
        setDisp(currentJob.disposition);
        setCheckFailed(!currentJob.disposition);
        setPendingPr(null);
        return;
      }
      setFailure(null);
      setError(currentJob.error);
      let live = true;
      void check(host, request.projectPath, () => live);
      return () => {
        live = false;
      };
    }
    if (job && job.status !== "running") {
      dismissWorkspaceRemoval(job.key);
    }
    setError(null);
    setFailure(request.archiveFailure ?? null);
    setShowLog(false);
    setDeleteConversations(false);
    userToggledDeleteBranch.current = false;
    setDeleteBranch(false);
    let live = true;
    void check(host, request.projectPath, () => live);
    return () => {
      live = false;
    };
  }, [host, check, request, attachedJobId, attachedJobStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!request || !host) return null;

  const close = () => {
    if (attachedJob?.status === "failed") dismissWorkspaceRemoval(attachedJob.key);
    closeWorkspaceRemove();
  };

  if (attachedJob?.status === "running") {
    return (
      <Dialog open onOpenChange={(o) => !o && close()}>
        <DialogContent width="max-w-[30rem]">
          <DialogHeader>
            <DialogTitle className="pe-8 text-heading font-semibold">{attachedJob.deleteConversations ? "Deleting conversations and workspace" : "Removing workspace"}</DialogTitle>
            <DialogDescription className="text-support text-muted-foreground">
              <span className="font-mono text-foreground">{request.name}</span> is being removed in the background. You can close this dialog and keep working.
            </DialogDescription>
          </DialogHeader>
          <StateWord tone="working" live>{archivePane ? "Running archive script…" : "Removing workspace…"}</StateWord>
          {archivePane && <div className="mt-3"><ArchiveTerminal pane={archivePane} /></div>}
          <DialogFooter>
            <Button variant="secondary" onClick={close}>Hide</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const settle = !deleteConversations;
  const keepUnavailable = host.keepConversationsUnavailable;
  const landed = disp?.landed ?? null;
  // A folder that is not on disk (removed by hand, or on a volume that is not
  // mounted) cannot be checked, so it is never "safe".
  const gone = !!disp && !disp.exists;
  const safe = !!landed?.safe;
  const known = !!disp || checkFailed;
  const risky = known && !safe;
  // The second confirmation is given for what was shown; without a check
  // there is nothing to confirm against, so there is nothing to remove.
  const confirmable = !!landed;
  const losses = landed?.losses ?? [];
  const pr = disp?.pr ?? null;
  const verb = settle ? "Remove" : "Delete";

  const remove = async (bypass?: string, retry?: string) => {
    if (settle && keepUnavailable) return;
    if (risky && !(await confirmRiskyRemoval(request.path, losses))) return;
    startWorkspaceRemoval({
      request,
      host,
      options: {
        keepSessions: settle,
        deleteBranch,
        // Ignored files do not make it risky, but they go only when they were shown.
        confirmedDigest: risky || losses.length > 0 ? (landed?.digest ?? null) : null,
        expectedSessions: disp?.sessionIds ?? [],
        ...(bypass ? { archiveFailure: bypass } : {}),
        ...(retry ? { archiveRetry: retry } : {}),
      },
      disposition: disp,
      deleteConversations,
      deleteBranch,
    });
  };

  const verifyPendingPr = async () => {
    if (!pendingPr || !host.reconcilePrCreation) return;
    const sameRequest = () => activeRequest.current === request;
    setBusy("verify");
    setError(null);
    try {
      await host.reconcilePrCreation(pendingPr);
      if (!sameRequest()) return;
      await check(host, request.projectPath, sameRequest);
    } catch (e) {
      if (sameRequest()) setError(errorMessage(e));
    } finally {
      if (sameRequest()) setBusy(null);
    }
  };

  const relocate = async () => {
    if (!request.sessionId) return;
    const sameRequest = () => activeRequest.current === request;
    setBusy("relocate");
    setError(null);
    try {
      await relocateSession(request.sessionId);
      if (sameRequest()) closeWorkspaceRemove();
    } catch (e) {
      if (sameRequest()) setError(errorMessage(e));
    } finally {
      if (sameRequest()) setBusy(null);
    }
  };

  const removable = !busy && known && confirmable && !disp?.isMain && !(settle && keepUnavailable);
  if (failure) {
    // The archive script failed or timed out: nothing was removed. Ask only this, as its own small dialog.
    return (
      <Dialog open onOpenChange={(o) => !o && close()}>
        <DialogContent width="max-w-[30rem]">
          <DialogHeader>
            <DialogTitle className="pe-8 text-heading font-semibold">{archiveFailureTitle(failure)}</DialogTitle>
            <DialogDescription className="text-support text-muted-foreground wrap-anywhere">{archiveFailureDetail(failure)}</DialogDescription>
          </DialogHeader>
          {error && <div role="alert" className="mt-3 whitespace-pre-line text-body text-destructive">{error}</div>}
          {showLog && failure.pane && <div className="mt-3"><ArchiveTerminal pane={failure.pane} output={failure.log} /></div>}
          <DialogFooter className="mt-4">
            <span className="-ms-3.5 me-auto flex">
              <Button variant="ghost" onClick={() => setShowLog(!showLog)}>{showLog ? "Hide log" : "Open log"}</Button>
              <Button variant="ghost" disabled={!removable} onClick={() => void remove(undefined, failure.token)}>Run archive script again</Button>
            </span>
            <Button variant="secondary" onClick={close}>Keep workspace</Button>
            <Button variant="danger" disabled={!removable} onClick={() => void remove(failure.token)}>
              Remove anyway
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const sessions = disp?.sessions ?? 0;
  // Only this window knows what is typed in its editors and not written: no check of the folder finds it.
  const unsaved = unsavedWarning([...new Set((disp?.sessionIds ?? []).flatMap((id) => unsavedFiles(id)))]);
  // One line says whether it can go; under it what would be lost, and how it was merged. That it is clean is the line itself.
  const base = landed?.base ?? "the default branch";
  const facts = landed?.checked ? [
    landed.merged ? `Merged: the branch ${MERGED_HOW[landed.merged]} ${base}${landed.notVerified ? ", as far as could be checked" : ""}.` : `Not merged into ${base}.`,
  ] : [];
  if (landed?.checked && !landed.clean && losses.length === 0) facts.unshift("Not clean.");

  return (
    <Dialog open onOpenChange={(o) => !o && close()}>
      <DialogContent width="max-w-[30rem]">
        <DialogHeader>
          <DialogTitle className="pe-8 text-heading font-semibold">{settle ? "Remove this workspace?" : "Delete this workspace and its conversations?"}</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">
            <span className="font-mono text-foreground">{request.name}</span>
            {disp?.branch && <> on <span className="font-mono text-foreground">{disp.branch}</span></>}. Its folder is deleted, not moved to the Trash.
          </DialogDescription>
        </DialogHeader>

        <div className="text-support text-muted-foreground" aria-live="polite">
          {!known && <StateWord tone="working" live>Looking for work that is only here…</StateWord>}
          {disp && (
            <StateWord tone={safe && losses.length === 0 && !unsaved ? "done" : "attention"} className="font-medium">
              {safe
                ? losses.length > 0
                  ? "Clean and merged, but files Git ignores go with it."
                  : unsaved
                    ? "Clean and merged, but unsaved changes in open files would be lost."
                    : "Clean and merged: safe to remove."
                : "Removing it now needs a second confirmation."}
            </StateWord>
          )}
          <div className="flex flex-col gap-1 ps-3 not-empty:mt-1">
            {checkFailed && !pendingPr && <Problem text="The workspace could not be checked, so it cannot be removed from here. Close this and try again." />}
            {checkFailed && pendingPr && (
              <>
                <Problem text={`A pull request created from this workspace was never verified: ${pendingPr}. It stays until the pull request is merged or closed.`} />
                {host.reconcilePrCreation && <Button size="xs" variant="secondary" className="self-start" busy={busy === "verify"} disabled={!!busy} onClick={() => void verifyPendingPr()}>Verify pull request</Button>}
              </>
            )}
            {gone && <Problem text="The workspace folder is not on disk. It may have been removed by hand, or be on a volume that is not mounted." />}
            {losses.length > 0 && (
              <ul aria-label="What would be lost" className="list-disc ps-4 text-foreground">
                {losses.map((line) => <li key={line}>{line}</li>)}
              </ul>
            )}
            {unsaved && <p className="text-foreground wrap-anywhere">{unsaved}</p>}
            {facts.map((line) => <p key={line}>{line}</p>)}
            {pr && (
              <p>
                Pull request{" "}
                <button type="button" className="rounded text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45" onClick={() => void openExternalWebUrl(pr.url)}>#{pr.number}</button>{" "}
                is {pr.state === "MERGED" ? "merged" : pr.state === "OPEN" ? (pr.isDraft ? "still an open draft" : "still open") : "closed without merging"}.
              </p>
            )}
            {error && <p role="alert" className="whitespace-pre-line text-destructive">{error}</p>}
          </div>
        </div>

        <fieldset className="mt-5 text-body" disabled={!!busy}>
          <legend className="mb-2 text-body font-medium">Its conversations</legend>
          <Choice checked={settle} onChange={() => setDeleteConversations(false)} name="Remove workspace, keep conversations" title="Keep them"
            note={keepUnavailable ?? "You can read them any time. Opened again, an agent goes on in the project folder."} />
          <Choice checked={!settle} onChange={() => setDeleteConversations(true)} name="Permanently delete conversations too" title="Delete them too" note={settle ? "For good. Nothing is kept." : CONVERSATION_DELETION} />
        </fieldset>
        {disp && <SessionsRow count={sessions} titles={disp.sessionTitles ?? []} kept={settle} />}
        {settle && !keepUnavailable && sessions > 0 && (
          <Section fold title="More about keeping them" className="mt-1">
            <p className="text-support text-muted-foreground wrap-anywhere">
              Conversations and their original workspace context stay readable. Agents stop, and resume in the project folder ({request.projectPath}) when opened again. Keep the workspace if you do not want agents to run there. Claude Code and Codex need their own saved files to resume; a missing one cannot be made again.
            </p>
          </Section>
        )}

        {disp?.exists && !disp.isMain && disp.branch && (
          <label className="mt-4 flex items-center justify-between gap-4 border-t border-hairline pt-4 text-body">
            <span className="min-w-0">Also delete the branch <span className="font-mono break-all">{disp.branch}</span></span>
            <Switch checked={deleteBranch} onCheckedChange={(next) => { userToggledDeleteBranch.current = true; setDeleteBranch(next); }} />
          </label>
        )}
        {request.archiveNotice && <p className="mt-3 text-body text-warning">{request.archiveNotice}</p>}

        <DialogFooter>
          {settle && request.sessionId && <Button variant="ghost" className="-ms-3.5 me-auto" busy={busy === "relocate"} onClick={() => void relocate()} disabled={!!busy}>Move session to project</Button>}
          {settle && keepUnavailable && host.bulkCleanupAvailable && <Button variant="secondary" disabled={!!busy} onClick={() => { close(); openWorktreeCleanup(); }}>Clean up worktrees…</Button>}
          <Button variant="ghost" onClick={close}>{settle ? "Keep as is" : "Cancel"}</Button>
          <Button variant={risky || !settle ? "danger" : "default"} onClick={() => void remove()} disabled={!removable}>
            {risky ? `${verb} anyway…` : settle ? "Remove workspace" : "Delete conversations and workspace"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Choice({ checked, onChange, name, title, note }: { checked: boolean; onChange: () => void; name: string; title: string; note: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 py-1.5">
      <input type="radio" name="conversation-retention" aria-label={name} checked={checked} onChange={onChange} className="mt-0.5 size-3.5 shrink-0 accent-accent" />
      <span className="min-w-0"><span className="block text-foreground">{title}</span><span className="block text-muted-foreground wrap-anywhere">{note}</span></span>
    </label>
  );
}

/** The sessions in the workspace, by name, and what happens to them. */
function SessionsRow({ count, titles, kept }: { count: number; titles: string[]; kept: boolean }) {
  const many = count !== 1;
  const text = count === 0
    ? "No sessions run here."
    : kept
      ? `${count} session${many ? "s are" : " is"} kept and move${many ? "" : "s"} to the project${titles.length ? ":" : "."}`
      : `${count} session${many ? "s" : ""} and ${many ? "their" : "its"} transcripts will be deleted${titles.length ? ":" : "."}`;
  return (
    <div className="mt-1 ps-6 text-support text-muted-foreground">
      <p>{text}</p>
      {titles.length > 0 && (
        <ul aria-label="Sessions in this workspace" className="max-h-24 overflow-y-auto text-foreground scrollbar-thin">
          {titles.map((title, i) => <li key={`${i}-${title}`} className="truncate">{title}</li>)}
        </ul>
      )}
    </div>
  );
}

function Problem({ text }: { text: string }) {
  return <p className="-ms-3 flex items-start gap-2 text-foreground"><TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0 text-warning" /><span className="min-w-0 wrap-anywhere">{text}</span></p>;
}
