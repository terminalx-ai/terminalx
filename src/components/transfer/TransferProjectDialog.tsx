import { useEffect, useMemo, useRef, useState } from "react";
import { open as openDirectoryDialog } from "@tauri-apps/plugin-dialog";
import { Check, CheckCircle2, Cloud, FolderOpen, Monitor, Server, SquareTerminal, X } from "@/icons";
import { OpenSshHostDialog } from "@/components/machines/OpenSshHostDialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Facts, Notice, Section, StateWord } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { cn } from "@/lib/cn";
import { useMachineConnections } from "@/lib/machineConnections";
import { ThisComputer } from "@/lib/platform";
import {
  listTransferTargets,
  parseAntiClobberConflict,
  transferProject,
  type AntiClobberConflict,
  type TransferDestination,
  type TransferOutcome,
  type TransferProgress,
  type TransferTarget,
} from "@/lib/projectTransfer";
import { openSettingRow } from "@/lib/settingsLinks";
import type { TransferDialogSource } from "./transferDialogStore";

const AUTO_CLOSE_MS = 1_200;
const DEFAULT_LOCAL_PARENT = "~/code";
const DEFAULT_REMOTE_PARENT = "~/projects";

type TransferViewState =
  | { phase: "idle" }
  | { phase: "running"; progress: TransferProgress }
  | { phase: "cancelled"; message?: string }
  | { phase: "conflict"; conflict: AntiClobberConflict; target: TransferTarget; staleRetry?: boolean }
  | { phase: "error"; message: string }
  | { phase: "success"; outcome: TransferOutcome; targetName: string };

function formatShortFingerprint(digest: string | null | undefined): string {
  const trimmed = digest?.trim();
  if (!trimmed) return "Clean tree expected";
  if (trimmed.length <= 12) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

function extractAntiClobberConflict(error: unknown): AntiClobberConflict | null {
  return parseAntiClobberConflict(error);
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; message?: unknown };
  if (err.name === "AbortError") return true;
  if (typeof err.message === "string" && /\babort(ed)?\b|\bcancell?ed\b/i.test(err.message)) {
    return true;
  }
  return false;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function defaultPhaseMessage(phase: TransferProgress["phase"]): string {
  switch (phase) {
    case "packing":
      return "Packing workspace…";
    case "streaming":
      return "Transferring project…";
    case "applying":
      return "Applying worktree & registering project…";
    case "handoff":
      return "Preparing conversation handoff…";
    case "done":
      return "Transfer complete";
  }
}

function progressStatusLine(progress: TransferProgress): string {
  const base = progress.message?.trim() || defaultPhaseMessage(progress.phase);
  if (
    progress.phase === "streaming" &&
    typeof progress.transferredBytes === "number" &&
    typeof progress.totalBytes === "number" &&
    progress.totalBytes > 0 &&
    !/\d+\s*(B|KB|MB|%)/i.test(base)
  ) {
    const pct =
      typeof progress.percent === "number"
        ? Math.min(100, Math.max(0, Math.round(progress.percent)))
        : Math.min(100, Math.round((progress.transferredBytes / progress.totalBytes) * 100));
    return `Transferring ${formatBytes(progress.transferredBytes)} / ${formatBytes(progress.totalBytes)} (${pct}%)…`;
  }
  return base;
}

function progressPercent(progress: TransferProgress): number {
  if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
    return Math.min(100, Math.max(2, Math.round(progress.percent)));
  }
  if (
    typeof progress.transferredBytes === "number" &&
    typeof progress.totalBytes === "number" &&
    progress.totalBytes > 0
  ) {
    return Math.min(100, Math.max(2, Math.round((progress.transferredBytes / progress.totalBytes) * 100)));
  }
  switch (progress.phase) {
    case "packing":
      return 12;
    case "streaming":
      return 50;
    case "applying":
      return 88;
    case "handoff":
      return 95;
    case "done":
      return 100;
  }
}

function shortHomePath(path: string): string {
  const home = path.match(/^\/Users\/[^/]+|^\/home\/[^/]+/)?.[0];
  return home ? `~${path.slice(home.length)}` : path;
}

function sourceOriginLabel(source: TransferDialogSource): string {
  switch (source.kind) {
    case "local":
      return ThisComputer;
    case "machine":
      return source.machineName;
    case "cloud":
      return source.workspaceName;
  }
}

function TargetIcon({ kind }: { kind: TransferTarget["kind"] }) {
  if (kind === "local") return <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
  if (kind === "cloud") return <Cloud className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
  return <Server className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
}

export interface TransferProjectDialogProps {
  source: TransferDialogSource;
  onClose: () => void;
  onTransferred?: (outcome: TransferOutcome) => void;
}

/**
 * Unified "Transfer to another machine" dialog supporting Local <-> Paired SSH/Tailscale
 * Machines <-> Cloud / Dynamic Adapter Workspaces.
 */
export function TransferProjectDialog({
  source,
  onClose,
  onTransferred,
}: TransferProjectDialogProps) {
  const machineConnections = useMachineConnections();
  const cloudCatalog = useCloudCatalog();
  const [refreshTick, setRefreshTick] = useState(0);
  const [sshDialogOpen, setSshDialogOpen] = useState(false);

  const targets = useMemo(
    () => listTransferTargets(source),
    // Re-compute targets whenever paired machine connections, cloud workspaces, or SSH pairing changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [source, machineConnections, cloudCatalog, refreshTick],
  );

  const firstAvailableId = useMemo(
    () => targets.find((target) => target.available)?.id ?? null,
    [targets],
  );

  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(firstAvailableId);
  const [localParent, setLocalParent] = useState<string>(DEFAULT_LOCAL_PARENT);
  const [localParentCustom, setLocalParentCustom] = useState(false);
  const [remoteParent, setRemoteParent] = useState<string>(DEFAULT_REMOTE_PARENT);
  const [createWorktree, setCreateWorktree] = useState(true);
  const [carryConversation, setCarryConversation] = useState(Boolean(source.sessionId));
  const [includeSessionArtifacts, setIncludeSessionArtifacts] = useState(true);
  const [forceDrawerOpen, setForceDrawerOpen] = useState(false);
  const [forceAcknowledged, setForceAcknowledged] = useState(false);
  const [viewState, setViewState] = useState<TransferViewState>({ phase: "idle" });
  const [folderPickerError, setFolderPickerError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Keep selected target valid as targets update.
  useEffect(() => {
    if (!selectedTargetId || !targets.some((t) => t.id === selectedTargetId && t.available)) {
      setSelectedTargetId(firstAvailableId);
    }
  }, [targets, selectedTargetId, firstAvailableId]);

  // Reset per-source defaults when source changes.
  useEffect(() => {
    setCarryConversation(Boolean(source.sessionId));
    setIncludeSessionArtifacts(true);
    setForceDrawerOpen(false);
    setForceAcknowledged(false);
    setLocalParent(DEFAULT_LOCAL_PARENT);
    setLocalParentCustom(false);
    setRemoteParent(DEFAULT_REMOTE_PARENT);
    setCreateWorktree(true);
    setViewState({ phase: "idle" });
    setFolderPickerError(null);
  }, [source]);

  // Abort any in-flight transfer and clear timers on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  const selectedTarget = useMemo(
    () => targets.find((target) => target.id === selectedTargetId) ?? null,
    [targets, selectedTargetId],
  );

  const running = viewState.phase === "running";
  const succeeded = viewState.phase === "success";
  const inConflict = viewState.phase === "conflict";
  const canStart = Boolean(
    selectedTarget?.available && selectedTarget.destination && !running && !succeeded && !inConflict,
  );

  const handleClose = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    onClose();
  };

  const handleCancelTransfer = () => {
    if (!abortRef.current) {
      handleClose();
      return;
    }
    abortRef.current.abort();
    abortRef.current = null;
    setViewState({ phase: "cancelled" });
  };

  const chooseLocalFolder = async () => {
    setFolderPickerError(null);
    try {
      const picked = await openDirectoryDialog({
        directory: true,
        multiple: false,
        title: "Choose destination folder",
      });
      if (typeof picked === "string" && picked.trim()) {
        setLocalParent(picked.trim());
        setLocalParentCustom(true);
      }
    } catch (error) {
      setFolderPickerError(errorMessage(error));
    }
  };

  const buildDestination = (
    target: TransferTarget,
    overrides?: { forceOverwrite?: boolean; expectedTargetFingerprint?: string | null },
  ): TransferDestination | null => {
    const base = target.destination;
    if (!base) return null;
    const guardFields = {
      ...(overrides?.forceOverwrite !== undefined ? { forceOverwrite: overrides.forceOverwrite } : {}),
      ...(overrides?.expectedTargetFingerprint !== undefined
        ? { expectedTargetFingerprint: overrides.expectedTargetFingerprint }
        : {}),
    };
    if (base.kind === "local") {
      const existingPath = target.existingProject?.path;
      const reuseExisting = Boolean(existingPath && !localParentCustom);
      return {
        ...base,
        destinationParent: localParentCustom ? localParent : base.destinationParent,
        targetProjectPath: reuseExisting ? existingPath : undefined,
        createWorktree: reuseExisting ? createWorktree : false,
        ...guardFields,
      };
    }
    if (base.kind === "machine") {
      const existingId = target.existingProject?.projectId;
      const reuseExisting = Boolean(existingId);
      const trimmedRemote = remoteParent.trim();
      return {
        ...base,
        targetProjectId: reuseExisting ? existingId : base.targetProjectId,
        destinationParent: reuseExisting
          ? base.destinationParent
          : trimmedRemote || base.destinationParent,
        createWorktree: reuseExisting ? createWorktree : false,
        ...guardFields,
      };
    }
    const trimmedRemote = remoteParent.trim();
    return {
      ...base,
      destinationParent: trimmedRemote || base.destinationParent,
      createWorktree: Boolean(target.existingProject) ? createWorktree : false,
      ...guardFields,
    };
  };

  const runTransfer = async (overrides?: {
    target?: TransferTarget;
    forceOverwrite?: boolean;
    expectedTargetFingerprint?: string | null;
  }) => {
    const target = overrides?.target ?? selectedTarget;
    if (!target || !target.available) return;
    const destination = buildDestination(target, {
      forceOverwrite: overrides?.forceOverwrite,
      expectedTargetFingerprint: overrides?.expectedTargetFingerprint,
    });
    if (!destination) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setForceDrawerOpen(false);
    setForceAcknowledged(false);
    setViewState({
      phase: "running",
      progress: { phase: "packing", message: "Packing workspace…" },
    });

    const includeConversation = Boolean(source.sessionId && carryConversation);

    try {
      const outcome = await transferProject({
        source,
        destination,
        includeConversation,
        includeSessionArtifacts,
        signal: controller.signal,
        onProgress: (progress) => {
          if (controller.signal.aborted) return;
          setViewState({ phase: "running", progress });
        },
      });
      if (controller.signal.aborted) {
        setViewState({ phase: "cancelled" });
        return;
      }
      abortRef.current = null;
      setViewState({ phase: "success", outcome, targetName: target.name });
      onTransferred?.(outcome);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        onClose();
      }, AUTO_CLOSE_MS);
    } catch (error) {
      abortRef.current = null;
      if (controller.signal.aborted || isAbortError(error)) {
        setViewState({ phase: "cancelled" });
        return;
      }
      const conflict = extractAntiClobberConflict(error);
      if (conflict) {
        setForceDrawerOpen(false);
        setForceAcknowledged(false);
        setViewState({
          phase: "conflict",
          conflict,
          target,
          staleRetry: Boolean(overrides?.forceOverwrite),
        });
        return;
      }
      setViewState({ phase: "error", message: errorMessage(error) });
    }
  };

  const handleAbortConflict = () => {
    setForceDrawerOpen(false);
    setForceAcknowledged(false);
    setViewState({
      phase: "cancelled",
      message: "Transfer cancelled. The work there was not touched.",
    });
  };

  if (sshDialogOpen) {
    return (
      <OpenSshHostDialog
        open
        onOpenChange={(next) => {
          setSshDialogOpen(next);
          if (!next) setRefreshTick((tick) => tick + 1);
        }}
        onPaired={() => {
          setSshDialogOpen(false);
          setRefreshTick((tick) => tick + 1);
        }}
      />
    );
  }

  const localPreviewPath =
    selectedTarget?.kind === "local" && selectedTarget.existingProject?.path && !localParentCustom
      ? shortHomePath(selectedTarget.existingProject.path)
      : `${shortHomePath(localParent).replace(/\/+$/, "")}/${source.projectName}`;

  const hasMatchingExistingProject = Boolean(selectedTarget?.existingProject);

  return (
    <Dialog open onOpenChange={(next) => !next && handleClose()}>
      <DialogContent width="max-w-[520px]" className="p-0" data-testid="transfer-project-dialog">
        <header className="px-6 pt-6">
          <DialogTitle className="pr-7 text-heading text-foreground">
            {viewState.phase === "conflict" ? `Work on ${viewState.target.name} would be overwritten` : "Transfer to another machine"}
          </DialogTitle>
          <DialogDescription className="mt-1 text-body text-muted-foreground" data-testid="transfer-source-pill">
            {viewState.phase === "conflict" ? (
              `${source.projectName} has changes there that are not committed and did not come from here. Nothing was changed.`
            ) : (
              <>
                <span className="text-foreground">{source.projectName}</span> from {sourceOriginLabel(source)}
                {source.branch && <>, on <span className="font-mono text-code" title={source.branch} data-testid="transfer-source-branch">{source.branch}</span></>}
              </>
            )}
          </DialogDescription>
        </header>

        {viewState.phase === "conflict" ? (
          <div className="flex flex-col gap-4 px-6 py-5" data-testid="transfer-conflict-guard">
            {viewState.staleRetry && (
              <div data-testid="transfer-conflict-stale-notice">
                <Notice tone="attention" title={`${viewState.target.name} changed after you looked`}>So nothing was overwritten. This is how it is now.</Notice>
              </div>
            )}
            <div data-testid="conflict-dirty-paths">
              {viewState.conflict.conflictingPaths.length > 0 ? (
                <>
                  <h3 className="text-body font-medium">
                    Changed there <span className="ms-1 text-support font-normal text-faint tabular-nums">{viewState.conflict.conflictingPaths.length}</span>
                  </h3>
                  <ul className="mt-1.5 flex max-h-40 flex-col gap-1 overflow-y-auto font-mono text-code text-muted-foreground scrollbar-thin">
                    {viewState.conflict.conflictingPaths.map((dirtyPath) => <li key={dirtyPath} className="truncate" title={dirtyPath}>{dirtyPath}</li>)}
                  </ul>
                </>
              ) : <p className="text-body text-muted-foreground">{viewState.conflict.reason}</p>}
            </div>
            <Section fold title="Details" note={shortHomePath(viewState.conflict.targetPath)}>
              <Facts facts={[
                { label: "Folder there", value: <span className="font-mono text-code">{shortHomePath(viewState.conflict.targetPath)}</span> },
                { label: "Expected files", value: <span className="font-mono text-code" title={viewState.conflict.expectedFingerprint ?? undefined} data-testid="conflict-source-fingerprint">{formatShortFingerprint(viewState.conflict.expectedFingerprint)}</span> },
                { label: "Files there now", value: <span className="font-mono text-code" title={viewState.conflict.actualFingerprint} data-testid="conflict-target-fingerprint">{formatShortFingerprint(viewState.conflict.actualFingerprint)}</span> },
              ]} />
            </Section>
            {forceDrawerOpen && (
              <div data-testid="transfer-force-confirm-box" className="tx-unfold">
                <label className="flex cursor-pointer items-start gap-2.5 text-body text-foreground select-none">
                  <input
                    type="checkbox"
                    checked={forceAcknowledged}
                    onChange={(event) => setForceAcknowledged(event.target.checked)}
                    data-testid="transfer-force-ack"
                    className="mt-1 size-3.5 rounded-sm accent-destructive"
                  />
                  <span>
                    Replace {dirtyCount(viewState.conflict)} on {viewState.target.name} with the files from here. This can’t be undone.
                  </span>
                </label>
              </div>
            )}
          </div>
        ) : (
        <div className="flex flex-col gap-6 px-6 py-5">
          {targets.length === 0 ? (
            <div data-testid="transfer-empty-state">
              <p className="text-body font-medium">There is no other machine yet</p>
              <p className="mt-1 text-body text-muted-foreground">Connect one over SSH, or pair a computer that runs TerminalX.</p>
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <Button variant="accent" onClick={() => setSshDialogOpen(true)}><SquareTerminal /> Connect SSH host…</Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    openSettingRow("machines.yours");
                    handleClose();
                  }}
                >
                  Machine settings
                </Button>
              </div>
            </div>
          ) : (
            <section aria-labelledby="transfer-where">
              <h3 id="transfer-where" className="mb-1 text-body font-medium">Where to</h3>
              <div role="radiogroup" aria-label="Destination machine" data-testid="transfer-target-list" className="-mx-3 flex max-h-[280px] flex-col overflow-y-auto scrollbar-thin">
                {targets.map((target) => {
                  const selected = target.id === selectedTargetId && target.available;
                  const disabled = !target.available || running || succeeded;
                  const line = !target.available
                    ? target.reason
                    : [target.routeLabel, target.existingProject ? "has a project with this name" : null].filter(Boolean).join(" · ");
                  return (
                    <button
                      key={target.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-disabled={!target.available || undefined}
                      disabled={disabled}
                      data-testid={`transfer-target-${target.id}`}
                      data-target-kind={target.kind}
                      onClick={() => {
                        if (!target.available || running || succeeded) return;
                        setSelectedTargetId(target.id);
                        setLocalParentCustom(false);
                        if (viewState.phase === "error" || viewState.phase === "cancelled") {
                          setViewState({ phase: "idle" });
                        }
                      }}
                      className={cn(
                        "flex w-full shrink-0 items-center gap-3 rounded-lg px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45",
                        selected ? "bg-(--control)" : target.available && "hover:bg-(--control)",
                        !target.available && "cursor-not-allowed opacity-60",
                      )}
                    >
                      <TargetIcon kind={target.kind} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body font-medium text-foreground">{target.name}</span>
                        {line && <span className="block truncate text-support text-muted-foreground" title={line}>{line}</span>}
                      </span>
                      {selected && <Check className="size-4 shrink-0" aria-hidden />}
                    </button>
                  );
                })}
              </div>
              {selectedTarget?.available && (
                <div className="mt-3 flex flex-col gap-2">
                  {selectedTarget.kind === "local" ? (
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0 text-support text-muted-foreground">
                        In <span className="font-mono text-foreground" title={localPreviewPath} data-testid="transfer-local-folder">{localPreviewPath}</span>
                      </span>
                      <Button variant="ghost" size="sm" disabled={running || succeeded} onClick={() => void chooseLocalFolder()}><FolderOpen /> Change…</Button>
                    </div>
                  ) : !hasMatchingExistingProject && (
                    <div>
                      <label htmlFor="transfer-remote-folder" className="mb-1.5 block text-body text-muted-foreground">Destination folder</label>
                      <input
                        id="transfer-remote-folder"
                        type="text"
                        value={remoteParent}
                        disabled={running || succeeded}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder={DEFAULT_REMOTE_PARENT}
                        onChange={(event) => setRemoteParent(event.target.value)}
                        className="tx-field h-8 w-full min-w-0 rounded-lg bg-transparent px-3 font-mono text-code outline-none placeholder:text-faint disabled:opacity-60"
                      />
                    </div>
                  )}
                  {(selectedTarget.kind === "local" ? selectedTarget.existingProject?.path && !localParentCustom : hasMatchingExistingProject) && (
                    <Choice checked={createWorktree} disabled={running || succeeded} onChange={setCreateWorktree} title="Create new worktree"
                      note={`Beside the repository that is there already. Its own checkout is not touched.`} />
                  )}
                  {folderPickerError && <p role="alert" className="text-body text-destructive">{folderPickerError}</p>}
                </div>
              )}
            </section>
          )}

          {selectedTarget?.available && viewState.phase !== "running" && !succeeded && (
            <section aria-labelledby="transfer-what" className="flex flex-col gap-3">
              <h3 id="transfer-what" className="text-body font-medium">What goes along</h3>
              <p className="flex items-start gap-2.5 text-body">
                <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
                <span>All commits and uncommitted changes<span className="block text-support text-muted-foreground">Also the ones that were never pushed.</span></span>
              </p>
              {source.sessionId && (
                <div data-testid="transfer-carry-conversation">
                  <Choice checked={carryConversation} onChange={setCarryConversation} title="This conversation" note="Its last turns, so the agent there goes on from here." />
                </div>
              )}
              <div data-testid="transfer-include-session-artifacts">
                <Choice checked={includeSessionArtifacts} onChange={setIncludeSessionArtifacts} title="Agent transcripts and restore points" note="Claude’s and Codex’s, with secrets taken out." />
              </div>
              <p className="flex items-start gap-2.5 text-body text-muted-foreground">
                <X className="mt-0.5 size-4 shrink-0 text-faint" aria-hidden />
                <span>Secrets and files Git ignores stay behind<span className="block text-body">The project here is kept as it is.</span></span>
              </p>
            </section>
          )}

          {viewState.phase === "running" && (
            <div data-testid="transfer-progress" role="status" aria-live="polite">
              <div className="flex items-center justify-between gap-3">
                <StateWord tone="working" live className="text-body">{progressStatusLine(viewState.progress)}</StateWord>
                {typeof viewState.progress.percent === "number" && (
                  <span className="shrink-0 text-support tabular-nums text-muted-foreground">{Math.min(100, Math.max(0, Math.round(viewState.progress.percent)))}%</span>
                )}
              </div>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-(--control)" role="progressbar" aria-label="Transfer progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent(viewState.progress)}>
                <div className="h-full rounded-full bg-info transition-[width] duration-200 ease-out" style={{ width: `${progressPercent(viewState.progress)}%` }} />
              </div>
            </div>
          )}

          {viewState.phase === "cancelled" && (
            <div data-testid="transfer-cancelled"><Notice>{viewState.message ?? "Transfer cancelled. Nothing was changed on the destination."}</Notice></div>
          )}

          {viewState.phase === "error" && (
            <div data-testid="transfer-error"><Notice tone="failed" title="The transfer stopped"><span className="break-words">{viewState.message}</span></Notice></div>
          )}

          {viewState.phase === "success" && (
            <div role="status" data-testid="transfer-success" className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="text-body font-medium">Transferred {viewState.outcome.projectName} to {viewState.targetName}</div>
                <div className="mt-0.5 break-all font-mono text-code text-muted-foreground" title={viewState.outcome.worktreePath}>{shortHomePath(viewState.outcome.worktreePath)}</div>
                {viewState.outcome.conversationCarried && <div className="mt-0.5 text-support text-muted-foreground">Its session goes on from this conversation.</div>}
                {viewState.outcome.sessionArtifacts && viewState.outcome.sessionArtifacts.entries.length > 0 && (
                  <div className="mt-0.5 text-support text-muted-foreground">
                    With {viewState.outcome.sessionArtifacts.entries.length} {viewState.outcome.sessionArtifacts.entries.length === 1 ? "transcript or restore point" : "transcripts and restore points"}.
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        )}

        <footer className="flex flex-wrap items-center justify-end gap-2 px-6 pb-5">
          {viewState.phase === "conflict" ? (
            forceDrawerOpen ? (
              <>
                <Button variant="ghost" data-testid="transfer-force-back" onClick={() => { setForceDrawerOpen(false); setForceAcknowledged(false); }}>Back</Button>
                <Button
                  variant="danger"
                  disabled={!forceAcknowledged}
                  data-testid="transfer-confirm-force"
                  onClick={() =>
                    void runTransfer({
                      target: viewState.target,
                      forceOverwrite: true,
                      expectedTargetFingerprint: viewState.conflict.actualFingerprint,
                    })
                  }
                >
                  Overwrite
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" data-testid="transfer-force-trigger" onClick={() => { setForceDrawerOpen(true); setForceAcknowledged(false); }}>Overwrite them…</Button>
                <Button variant="accent" data-testid="transfer-abort" onClick={handleAbortConflict}>Keep them</Button>
              </>
            )
          ) : running ? (
            <Button variant="secondary" onClick={handleCancelTransfer}>Cancel</Button>
          ) : succeeded ? (
            <Button variant="accent" onClick={handleClose}>Done</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={handleClose}>Cancel</Button>
              {targets.length > 0 && (
                <Button variant="accent" disabled={!canStart} onClick={() => void runTransfer()}>
                  {viewState.phase === "error" ? "Try again" : "Transfer project"}
                </Button>
              )}
            </>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/** "2 files", or what is known when the files are not. */
function dirtyCount(conflict: AntiClobberConflict): string {
  const count = conflict.conflictingPaths.length;
  return count === 0 ? "the uncommitted work" : `${count} changed ${count === 1 ? "file" : "files"}`;
}

/** Something that goes along unless it is taken off. */
function Choice({ checked, disabled, onChange, title, note }: { checked: boolean; disabled?: boolean; onChange: (on: boolean) => void; title: string; note: string }) {
  return (
    <Checkbox checked={checked} disabled={disabled} onChange={onChange} label={title} className="w-full items-start gap-2.5 text-body text-foreground [&>span:first-child]:mx-px [&>span:first-child]:mt-[3px]">
      <span className="min-w-0">{title}<span className="block text-support text-muted-foreground">{note}</span></span>
    </Checkbox>
  );
}
