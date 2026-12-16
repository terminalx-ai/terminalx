import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Archive, Check, Clock, GitBranch, Pause, Trash2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox, Segmented } from "@/components/ui/controls";
import { api, type CloudWorkspaceDisposition, type CloudWorkspaceListItem, type CloudWorkspaceOperation, type CloudWorkspaceSnapshot } from "@/lib/api";
import {
  checkRuntime,
  cleanupKindText,
  daysText,
  cleanupStateText,
  dateText,
  DAY_MS,
  deadlineText,
  deletion,
  isOpen,
  lifecycleErrorMessage,
  pushable,
  pushRepository,
  deleteAwaitsProvider,
  deleteFailure,
  RETRY_DELETE,
  remaining,
  repositoryLabel,
  repositoryRiskLines,
  resumeBehaviourText,
  risksOf,
  type RuntimeCheck,
} from "@/lib/cloudLifecycle";
import { errorCode } from "@/lib/cloudTerminals";
import { cloudOrgArg } from "@/lib/cloudCatalog";
import { cloudProviderName } from "@/lib/cloudSession";
import { useCloudProviderDescriptors } from "@/lib/cloudProviders";

export type LifecycleAction = "stop" | "archive" | "delete";

const POLL_MS = 3000;

/** The actions a workspace in this state offers. */
export function actionsFor(item: CloudWorkspaceListItem): LifecycleAction[] {
  const { state } = item.workspace;
  const actions: LifecycleAction[] = [];
  if (state === "ready") actions.push("stop");
  // A failed archive stays in the archive list and is retried by archiving again.
  if (["ready", "suspended", "attention-required"].includes(state)) actions.push("archive");
  // A delete only the provider can finish is not offered again (PRO-52).
  if (state !== "destroyed" && !(item.latestOperation?.action === "delete" && item.latestOperation.state === "failed" && deleteAwaitsProvider(item.latestOperation))) actions.push("delete");
  return actions;
}

const LABELS: Record<LifecycleAction, string> = { stop: "Stop", archive: "Archive", delete: "Delete" };

/**
 * Stop, archive or permanently delete a cloud workspace. The three are shown
 * side by side because they differ in what is kept and what keeps billing;
 * before an archive or delete the server's facts (running agent turns,
 * pending approvals) and the runtime's (uncommitted and unpushed work, open
 * pull requests, running terminals) are listed, with a way to open the
 * workspace and push or copy files out first. Running agent work is only
 * stopped by an archive or delete the person explicitly confirmed.
 */
export function CloudWorkspaceLifecycleDialog({
  item,
  initial,
  onClose,
  onDone,
  onExport,
  check = checkRuntime,
  push = pushRepository,
}: {
  item: CloudWorkspaceListItem;
  initial: LifecycleAction;
  onClose: () => void;
  /**
   * The action went through. `done.action` is the one performed, which need
   * not be `initial` (the dialog lets the person switch), and
   * `done.requestedAt` is when it was asked for.
   */
  onDone: (snapshot: CloudWorkspaceSnapshot, done: { action: LifecycleAction; requestedAt: number }) => void;
  /** Open the workspace (its Git view) to push or copy files out first. */
  onExport: () => void;
  check?: typeof checkRuntime;
  /** Push a repository's commits from the dialog, before the action. */
  push?: typeof pushRepository;
}) {
  // Provider names come from the descriptors the app has read (PRO-415): re-render when a list brings new ones.
  useCloudProviderDescriptors();
  const { workspace } = item;
  const actions = actionsFor(item);
  const [action, setAction] = useState<LifecycleAction>(actions.includes(initial) ? initial : actions[0]);
  const [again, setAgain] = useState(0);
  const [serverState, setServerState] = useState<{ again: number; facts: CloudWorkspaceDisposition | null } | null>(null);
  const server = serverState && serverState.again === again ? serverState.facts : undefined;
  const [serverError, setServerError] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeCheck | null>(null);
  const [force, setForce] = useState(false);
  const [forceAsked, setForceAsked] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The retention period chosen for an archive; null keeps the workspace's own.
  const [chosenDays, setChosenDays] = useState<number | null>(null);
  const [pushing, setPushing] = useState<string | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);
  // Repositories pushed from this dialog: not offered again, whatever the facts still count (a branch that tracks a differently named upstream).
  const [pushed, setPushed] = useState<ReadonlySet<string>>(new Set());

  const destructive = action !== "stop";

  useEffect(() => {
    let live = true;
    const currentAgain = again;
    setServerError(null);
    if (destructive) setRuntime(null);
    api
      .cloudWorkspaceDisposition(workspace.id, cloudOrgArg(workspace.orgId))
      .then((facts) => {
        if (!live) return;
        setServerState({ again: currentAgain, facts });
        if (destructive) {
          void check(workspace, facts).then((result) => {
            if (live) setRuntime(result);
          });
        }
      })
      .catch((e: unknown) => {
        if (!live) return;
        setServerState({ again: currentAgain, facts: null });
        setServerError(lifecycleErrorMessage(errorCode(e)));
        if (destructive) {
          void check(workspace, null).then((result) => {
            if (live) setRuntime(result);
          });
        }
      });
    return () => {
      live = false;
    };
    // The workspace's identity is what matters; `again` re-reads after a refusal or on "Check again".
  }, [workspace.id, again]); // eslint-disable-line react-hooks/exhaustive-deps

  // If the dialog opened on Stop (non-destructive) and the user later switches to Archive/Delete, probe runtime then.
  useEffect(() => {
    if (!destructive || server === undefined || runtime !== null) return;
    let live = true;
    void check(workspace, server).then((result) => {
      if (live) setRuntime(result);
    });
    return () => {
      live = false;
    };
  }, [destructive, server, runtime, workspace.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const risks = risksOf(server ?? null, runtime);
  const needsForce = destructive && (risks.needsForce || forceAsked);
  const permanentDelete = server?.providerCapabilities.permanentDelete ?? true;
  const defaultDays = server?.archiveRetentionDays ?? 30;
  // Only a server that lists the periods takes one; an older one refuses the field.
  const choices = [...new Set(server?.archiveRetentionChoices ?? [])].filter((days) => Number.isInteger(days) && days > 0).sort((a, b) => a - b);
  const retentionDays = chosenDays !== null && choices.includes(chosenDays) ? chosenDays : defaultDays;
  const unverified = destructive && runtime !== null && runtime.kind !== "checked";
  const ready =
    !busy &&
    // Not mid-push: the action would race the push it was meant to wait for.
    pushing === null &&
    // Wait for both answers (the runtime's is bounded) so nothing at risk is missed.
    (!destructive || (server !== undefined && runtime !== null)) &&
    (!needsForce || force) &&
    (action !== "delete" || (acknowledged && permanentDelete));

  const run = async () => {
    setBusy(true);
    setError(null);
    const requestedAt = Date.now();
    try {
      const snapshot =
        action === "stop"
          ? await api.cloudWorkspaceSuspend(workspace.id, cloudOrgArg(workspace.orgId))
          : action === "archive"
            ? await api.cloudWorkspaceArchive(workspace.id, needsForce && force, cloudOrgArg(workspace.orgId), retentionDays === defaultDays ? null : retentionDays)
            : await api.cloudWorkspaceDelete(workspace.id, needsForce && force, cloudOrgArg(workspace.orgId));
      onDone(snapshot, { action, requestedAt });
    } catch (e) {
      const code = errorCode(e);
      if (code === "cloud_workspace_active_work") {
        // Work started after the facts were read: show it and ask again.
        setForceAsked(true);
        setForce(false);
        setAgain((value) => value + 1);
      }
      setError(lifecycleErrorMessage(code));
    } finally {
      setBusy(false);
    }
  };

  const pushNow = async (repo: string) => {
    setPushing(repo);
    setPushError(null);
    try {
      await push(workspace, repo);
      setPushed((done) => new Set(done).add(repo));
      // Read the facts again: what was pushed is no longer at risk.
      setAgain((value) => value + 1);
    } catch (e) {
      setPushError(e instanceof Error ? e.message : String(e));
    } finally {
      setPushing(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent width="max-w-[34rem]" data-testid="cloud-lifecycle-dialog">
        <DialogHeader>
          <DialogTitle>{workspace.name}</DialogTitle>
          <DialogDescription>Choose what happens to this cloud workspace.</DialogDescription>
        </DialogHeader>
        {actions.length > 1 && (
          <Segmented
            className="mt-3"
            aria-label="Action"
            value={action}
            onChange={(next) => {
              setAction(next);
              setError(null);
            }}
            options={actions.map((value) => ({ value, label: LABELS[value] }))}
          />
        )}
        <ActionSummary
          action={action}
          retentionDays={retentionDays}
          removedOnDelete={server?.removedOnDelete ?? []}
          // Until the server has answered, nothing is said about the resume that might be wrong.
          resume={server === undefined ? null : resumeBehaviourText(cloudProviderName(server?.provider ?? workspace.provider), server?.providerCapabilities.preservesProcessesOnResume)}
        />

        {action === "archive" && choices.length > 1 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs" data-testid="cloud-lifecycle-retention">
            <span className="text-muted-foreground">Keep it for</span>
            <Segmented aria-label="Keep it for" value={String(retentionDays)} onChange={(next) => setChosenDays(Number(next))} options={choices.map((days) => ({ value: String(days), label: daysText(days) }))} />
          </div>
        )}

        {destructive && (
          <section className="mt-3 flex flex-col gap-1.5 rounded-lg bg-well px-3 py-2 text-xs" aria-label="Before this action" data-testid="cloud-lifecycle-facts">
            {(server === undefined || (runtime === null && server !== undefined)) && (
              <span className="flex items-center gap-2 text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-3.5" /> Checking for running and unpublished work…
              </span>
            )}
            {serverError && <span className="text-destructive">{serverError}</span>}
            {risks.activeTurns > 0 && <Warn text={`${risks.activeTurns} agent turn${risks.activeTurns === 1 ? " is" : "s are"} running.`} />}
            {risks.pendingApprovals > 0 && <Warn text={`${risks.pendingApprovals} permission request${risks.pendingApprovals === 1 ? " is" : "s are"} waiting for an answer.`} />}
            {risks.runningProcesses > 0 && <Warn text={`${risks.runningProcesses} terminal${risks.runningProcesses === 1 ? " is" : "s are"} running a program.`} />}
            {risks.operationInProgress && <Warn text="Another action on this workspace is still running." />}
            {risks.repositories.map((repo) => (
              <div key={repo.path} className="flex items-start gap-2">
                <GitBranch className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span className="min-w-0 flex-1" data-testid="cloud-lifecycle-repo">
                  <span className="font-mono">
                    {repositoryLabel(repo, workspace.name)}
                    {repo.branch ? ` · ${repo.branch}` : ""}
                  </span>
                  : {repositoryRiskLines(repo).join(", ")}
                </span>
                {pushed.has(repo.path) ? (
                  <span className="shrink-0 text-muted-foreground">Pushed</span>
                ) : pushable(repo) && (
                  <Button size="xs" variant="outline" className="shrink-0" disabled={busy || pushing !== null} onClick={() => void pushNow(repo.path)} aria-label={`Push ${repositoryLabel(repo, workspace.name)}`}>
                    {pushing === repo.path && <ProcessingMark size="icon" tone="current" decorative />} Push
                  </Button>
                )}
              </div>
            ))}
            {runtime?.kind === "checked" && risks.repositories.length === 0 && runtime.facts.repositories.length > 0 && (
              <Ok text="Everything is committed and pushed, with no open pull requests." />
            )}
            {runtime?.kind === "offline" && (
              <span className="text-muted-foreground">
                {offlineText(server?.state ?? workspace.state)}
              </span>
            )}
            {runtime?.kind === "unreachable" && (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                Couldn't reach the workspace to check for uncommitted and unpushed work.
                <Button size="xs" variant="ghost" onClick={() => setAgain((value) => value + 1)}>
                  Check again
                </Button>
              </span>
            )}
            {runtime?.kind === "unsupported" && <span className="text-muted-foreground">This workspace's runtime does not report unpublished work.</span>}
            {runtime?.kind === "error" && <span className="text-muted-foreground">The runtime could not be asked about unpublished work ({runtime.message}).</span>}
            {pushError && (
              <span className="text-destructive" role="alert">
                {pushError}
              </span>
            )}
            {(risks.repositories.length > 0 || unverified) && (
              <div className="mt-1 flex flex-wrap items-center gap-2" data-testid="cloud-lifecycle-export">
                <span className="text-muted-foreground">
                  {risks.repositories.some((repo) => repo.dirtyFiles) ? "Uncommitted files need a commit, or a copy, before they can leave:" : "Push or copy files out first:"}
                </span>
                <Button size="xs" variant="outline" onClick={onExport}>
                  Open workspace
                </Button>
                {action === "delete" && actions.includes("archive") && (
                  <Button size="xs" variant="outline" onClick={() => setAction("archive")}>
                    Archive instead (kept {daysText(retentionDays)})
                  </Button>
                )}
              </div>
            )}
          </section>
        )}

        {action === "delete" && !permanentDelete && (
          <p className="mt-2 text-xs text-destructive">This provider connection cannot delete workspaces permanently; archive it instead.</p>
        )}
        {needsForce && (
          <Checkbox
            checked={force}
            onChange={setForce}
            label="Stop the running agent work"
            className="mt-3 items-start gap-2 text-xs text-foreground [&>span:first-child]:mt-0.5"
          >
            <span>
              Stop the running agent work and {action === "archive" ? "archive" : "delete"} anyway. A turn that is still running is interrupted.
            </span>
          </Checkbox>
        )}
        {action === "delete" && permanentDelete && (
          <Checkbox
            checked={acknowledged}
            onChange={setAcknowledged}
            label="I understand this cannot be undone"
            className="mt-3 items-start gap-2 text-xs text-foreground [&>span:first-child]:mt-0.5"
          >
            <span>
              I understand this cannot be undone: the machine, its disk and snapshots, and the saved conversations are removed
              {risks.repositories.length > 0 ? ", including the unpublished work above" : ""}.
            </span>
          </Checkbox>
        )}
        {error && <p className="mt-2 text-xs text-destructive">{error}</p>}

        <DialogFooter className="mt-4">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={action === "delete" ? "destructive" : "default"} disabled={!ready} onClick={() => void run()}>
            {busy ? <ProcessingMark size="icon" tone="current" decorative /> : action === "stop" ? <Pause /> : action === "archive" ? <Archive /> : <Trash2 />}
            {action === "stop" ? "Stop workspace" : action === "archive" ? "Archive workspace" : "Delete permanently"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ActionSummary({ action, retentionDays, removedOnDelete, resume }: { action: LifecycleAction; retentionDays: number; removedOnDelete: string[]; resume: string | null }) {
  const until = dateText(Date.now() + retentionDays * DAY_MS);
  return (
    <dl className="mt-3 grid grid-cols-[6rem_1fr] gap-x-3 gap-y-1 text-xs" data-testid="cloud-lifecycle-summary" data-action={action}>
      <dt className="text-muted-foreground">Compute</dt>
      <dd>{action === "delete" ? "Removed." : "Stops. Nothing runs until it is resumed."}</dd>
      <dt className="text-muted-foreground">Data</dt>
      <dd>
        {action === "stop" && "Kept: the files in the workspace, its repositories among them, and the saved conversations."}
        {action === "archive" && `Kept for ${retentionDays} days, until ${until}, then deleted automatically. Unarchive any time before.`}
        {action === "delete" &&
          `Removed once the provider confirms${removedOnDelete.length ? `: ${removedOnDelete.map(cleanupKindText).join(", ").toLowerCase()}` : ""}.`}
      </dd>
      <dt className="text-muted-foreground">Charges</dt>
      <dd>{action === "delete" ? "Stop once the provider confirms the removal." : "Storage keeps billing at the provider while it is kept."}</dd>
      <dt className="text-muted-foreground">Undo</dt>
      <dd data-testid="cloud-lifecycle-undo">{action === "stop" ? (resume ?? "Resume at any time.") : action === "archive" ? "Unarchive, then resume." : "Not possible."}</dd>
    </dl>
  );
}

/** Why a workspace that is not running cannot be asked about its work. */
function offlineText(state: string): string {
  if (state === "provisioning") return "The workspace is still starting, so its uncommitted and unpushed work cannot be checked yet.";
  return `The workspace ${state === "archived" ? "is archived" : "is not running"}, so its uncommitted and unpushed work cannot be checked without waking it.`;
}

function Warn({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2">
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" />
      <span>{text}</span>
    </div>
  );
}

function Ok({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2">
      <Check className="mt-0.5 size-3.5 shrink-0 text-add" />
      <span>{text}</span>
    </div>
  );
}

/**
 * A permanent delete's cleanup, from its operation until the provider
 * confirms everything is gone: what is removed, what remains, and why. A
 * delete that stopped (for example on a provider credential that needs
 * repair) is retried from here and resumes the same operation.
 */
export function DeletionProgress({
  item,
  onChanged,
  onForceNeeded,
}: {
  item: CloudWorkspaceListItem;
  onChanged: () => void;
  /** The retry was refused for running agent work: confirm in the dialog. */
  onForceNeeded: () => void;
}) {
  const initial = item.latestOperation!;
  const [operation, setOperation] = useState<CloudWorkspaceOperation>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The operation was read here, cleanup report included (a list row carries none).
  const [readId, setReadId] = useState<string | null>(null);
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const running = isOpen(operation);

  // A list reload carries no cleanup report: keep the newer one polled here.
  useEffect(
    () => setOperation((current) => (current.id === initial.id && current.updatedAt >= initial.updatedAt ? current : initial)),
    [initial],
  );

  useEffect(() => {
    let live = true;
    const read = () =>
      api
        .cloudWorkspaceOperation(operation.id, cloudOrgArg(item.workspace.orgId))
        .then((snapshot) => {
          if (!live) return;
          setOperation(snapshot.operation);
          setReadId(snapshot.operation.id);
          if (!isOpen(snapshot.operation)) changed.current();
        })
        .catch((e: unknown) => {
          // Gone from view: the tombstone in the list says the rest.
          if (live && ["cloud_workspace_not_found", "cloud_workspace_operation_not_found"].includes(errorCode(e))) changed.current();
        });
    void read();
    if (!running) return () => void (live = false);
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [operation.id, item.workspace.orgId, running]);

  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      const snapshot = await api.cloudWorkspaceDelete(item.workspace.id, false, cloudOrgArg(item.workspace.orgId));
      setOperation(snapshot.operation);
      changed.current();
    } catch (e) {
      const code = errorCode(e);
      if (code === "cloud_workspace_active_work") onForceNeeded();
      else setError(lifecycleErrorMessage(code));
    } finally {
      setBusy(false);
    }
  };

  const items = operation.cleanup?.items ?? [];
  const left = operation.cleanup ? remaining(operation.cleanup) : [];
  const failure = operation.state === "failed" ? deleteFailure(operation, item.workspace.provider, { idRead: readId === operation.id }) : null;
  return (
    <div className="flex flex-col gap-1 text-xs" data-testid="cloud-deletion-progress" data-state={operation.state}>
      <span className={failure ? "text-destructive" : "text-muted-foreground"}>
        {running
          ? items.length
            ? `Deleting: ${items.length - left.length} of ${items.length} removed.`
            : "Deleting…"
          : failure
            ? `The delete stopped: ${failure.text}`
            : "Deleted."}
      </span>
      {left.length > 0 && (
        <ul className="flex flex-col gap-0.5" aria-label="Cleanup remaining">
          {left.map((entry) => (
            <li key={entry.kind} className="flex items-start gap-1.5 text-muted-foreground" data-testid="cloud-cleanup-item" data-state={entry.state}>
              <Clock className="mt-0.5 size-3 shrink-0" />
              <span>
                {cleanupKindText(entry.kind)}: {cleanupStateText(entry)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {failure?.retry && (
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void retry()}>
            {busy && <ProcessingMark size="icon" tone="current" decorative />} {RETRY_DELETE}
          </Button>
          <span className="text-muted-foreground">Resumes the same cleanup; nothing is created again.</span>
        </div>
      )}
      {error && <span className="text-destructive">{error}</span>}
    </div>
  );
}

/** How long an archived workspace is kept, and what its final save did. */
/**
 * A delete in a row's own words: how far the cleanup is while it runs, why it
 * stopped when it failed. Null when the workspace is not being deleted.
 */
export function deletionLine(item: CloudWorkspaceListItem): string | null {
  const state = deletion(item);
  const operation = item.latestOperation;
  if (!state || !operation) return null;
  // The same sentence as the stopped delete's own view gives (PRO-52).
  if (state !== "running") return `The delete stopped: ${deleteFailure(operation, item.workspace.provider).text}`;
  const items = operation.cleanup?.items ?? [];
  return items.length ? `Deleting: ${items.length - remaining(operation.cleanup!).length} of ${items.length} removed.` : "Deleting…";
}

export function archiveLine(item: CloudWorkspaceListItem, now = Date.now()): string {
  const { deleteAfter } = item.workspace;
  if (!deleteAfter) return "Archived.";
  return `Deleted automatically on ${dateText(deleteAfter)} (${deadlineText(deleteAfter, now)}).`;
}
