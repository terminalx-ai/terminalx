import { useEffect, useMemo, useRef, useState } from "react";
import { open as openDirectoryDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Cloud,
  FolderOpen,
  GitBranch,
  Monitor,
  Server,
  Settings,
  SquareTerminal,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { OpenSshHostDialog } from "@/components/machines/OpenSshHostDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { cn } from "@/lib/cn";
import { useMachineConnections } from "@/lib/machineConnections";
import { ThisComputer } from "@/lib/platform";
import {
  listTransferTargets,
  transferProject,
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
  | { phase: "cancelled" }
  | { phase: "error"; message: string }
  | { phase: "success"; outcome: TransferOutcome; targetName: string };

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

function SourceOriginIcon({ kind }: { kind: TransferDialogSource["kind"] }) {
  if (kind === "local") return <Monitor className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  if (kind === "cloud") return <Cloud className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
  return <Server className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />;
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
  const canStart = Boolean(selectedTarget?.available && selectedTarget.destination && !running && !succeeded);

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

  const buildDestination = (target: TransferTarget): TransferDestination | null => {
    const base = target.destination;
    if (!base) return null;
    if (base.kind === "local") {
      const existingPath = target.existingProject?.path;
      const reuseExisting = Boolean(existingPath && !localParentCustom);
      return {
        ...base,
        destinationParent: localParentCustom ? localParent : base.destinationParent,
        targetProjectPath: reuseExisting ? existingPath : undefined,
        createWorktree: reuseExisting ? createWorktree : false,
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
      };
    }
    const trimmedRemote = remoteParent.trim();
    return {
      ...base,
      destinationParent: trimmedRemote || base.destinationParent,
      createWorktree: Boolean(target.existingProject) ? createWorktree : false,
    };
  };

  const runTransfer = async () => {
    if (!selectedTarget || !selectedTarget.available) return;
    const destination = buildDestination(selectedTarget);
    if (!destination) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setViewState({
      phase: "running",
      progress: { phase: "packing", message: "Packing workspace…" },
    });

    try {
      const outcome = await transferProject({
        source,
        destination,
        includeConversation: Boolean(source.sessionId && carryConversation),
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
      setViewState({ phase: "success", outcome, targetName: selectedTarget.name });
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
      setViewState({ phase: "error", message: errorMessage(error) });
    }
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
      <DialogContent
        width="max-w-[540px]"
        showClose={false}
        className="gap-0 overflow-hidden rounded-2xl p-0"
        data-testid="transfer-project-dialog"
      >
        <header className="flex items-start gap-3 border-b border-hairline px-5 py-4">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline bg-raised text-muted-foreground">
            <ArrowLeftRight className="size-4" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-sm font-semibold tracking-tight text-foreground">
              Transfer to another machine
            </DialogTitle>
            <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Moves your project with unpushed commits and uncommitted changes. Secrets and ignored files stay behind.
            </DialogDescription>
          </div>
          <DialogClose asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Close"
              className="shrink-0 text-faint hover:text-foreground"
            >
              <X />
            </Button>
          </DialogClose>
        </header>

        <div className="grid gap-4 px-5 py-4">
          {/* Source pill */}
          <div className="flex flex-wrap items-center gap-2" data-testid="transfer-source-pill">
            <span className="text-xs text-faint">From</span>
            <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-hairline bg-raised px-2.5 py-1 text-xs text-foreground">
              <SourceOriginIcon kind={source.kind} />
              <span className="truncate font-medium">{sourceOriginLabel(source)}</span>
              <span aria-hidden className="text-faint">·</span>
              <span className="truncate font-mono text-xs text-muted-foreground">{source.projectName}</span>
            </span>
            {source.branch && (
              <span
                className="inline-flex max-w-[14rem] items-center gap-1 rounded-full border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground"
                title={source.branch}
                data-testid="transfer-source-branch"
              >
                <GitBranch className="size-3 shrink-0 text-faint" aria-hidden />
                <span className="truncate">{source.branch}</span>
              </span>
            )}
          </div>

          {/* Destination list */}
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Destination</span>
              {targets.length > 0 && (
                <span className="text-2xs text-faint">
                  {targets.filter((target) => target.available).length} ready
                </span>
              )}
            </div>

            {targets.length === 0 ? (
              <div
                className="grid gap-3 rounded-xl border border-hairline bg-well/60 px-4 py-4 text-center"
                data-testid="transfer-empty-state"
              >
                <div className="grid gap-1">
                  <p className="text-xs font-medium text-foreground">No other machines connected</p>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    Connect an SSH host or pair another computer in Settings to transfer projects across machines.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setSshDialogOpen(true)}
                  >
                    <SquareTerminal /> Connect SSH host…
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      openSettingRow("machines.yours");
                      handleClose();
                    }}
                  >
                    <Settings /> Machine settings
                  </Button>
                </div>
              </div>
            ) : (
              <div
                role="radiogroup"
                aria-label="Destination machine"
                data-testid="transfer-target-list"
                className="grid max-h-[280px] gap-1.5 overflow-y-auto pr-1 scrollbar-thin"
              >
                {targets.map((target) => {
                  const selected = target.id === selectedTargetId && target.available;
                  const disabled = !target.available || running || succeeded;
                  const hasExisting = Boolean(target.existingProject);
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
                        "flex w-full items-start gap-3 rounded-xl border px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "border-ring bg-selected/60"
                          : "border-hairline bg-well/40 hover:bg-surface-hover",
                        !target.available && "cursor-not-allowed opacity-55 hover:bg-well/40",
                        (running || succeeded) && target.available && "cursor-default",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn(
                          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
                          selected ? "border-foreground bg-foreground" : "border-hairline-strong bg-transparent",
                        )}
                      >
                        {selected && <span className="size-1.5 rounded-full bg-background" />}
                      </span>
                      <div className="mt-0.5 shrink-0">
                        <TargetIcon kind={target.kind} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {target.name}
                          </span>
                          {target.routeLabel && (
                            <span className="shrink-0 rounded-md border border-hairline bg-raised px-1.5 py-0.5 text-2xs text-muted-foreground">
                              {target.routeLabel}
                            </span>
                          )}
                          {target.available && hasExisting && (
                            <span className="shrink-0 rounded-md border border-add/30 bg-add/10 px-1.5 py-0.5 text-2xs text-add">
                              Matching repo
                            </span>
                          )}
                        </div>
                        {!target.available && target.reason ? (
                          <p className="mt-0.5 truncate text-xs text-muted-foreground" title={target.reason}>
                            {target.reason}
                          </p>
                        ) : target.existingProject?.path ? (
                          <p
                            className="mt-0.5 truncate font-mono text-2xs text-faint"
                            title={target.existingProject.path}
                          >
                            {shortHomePath(target.existingProject.path)}
                          </p>
                        ) : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Destination & handoff options */}
          {selectedTarget?.available && (
            <div className="grid gap-3 rounded-xl border border-hairline bg-well/40 px-3.5 py-3">
              {selectedTarget.kind === "local" ? (
                <div className="grid gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-foreground">Destination folder</div>
                      <div
                        className="mt-0.5 truncate font-mono text-xs text-muted-foreground"
                        title={localPreviewPath}
                        data-testid="transfer-local-folder"
                      >
                        {localPreviewPath}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={running || succeeded}
                      onClick={() => void chooseLocalFolder()}
                    >
                      <FolderOpen /> Change…
                    </Button>
                  </div>
                  {selectedTarget.existingProject?.path && !localParentCustom && (
                    <label className="flex cursor-pointer items-start gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={createWorktree}
                        disabled={running || succeeded}
                        onChange={(event) => setCreateWorktree(event.target.checked)}
                        className="mt-0.5 size-3.5 rounded-sm accent-foreground"
                      />
                      <span>
                        <span className="font-medium text-foreground">Create new worktree</span>
                        <span className="block text-2xs text-faint">
                          Adds an isolated branch worktree inside your existing local repository.
                        </span>
                      </span>
                    </label>
                  )}
                  {folderPickerError && (
                    <p role="alert" className="text-xs text-destructive">
                      {folderPickerError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="grid gap-2">
                  {hasMatchingExistingProject ? (
                    <label className="flex cursor-pointer items-start gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={createWorktree}
                        disabled={running || succeeded}
                        onChange={(event) => setCreateWorktree(event.target.checked)}
                        className="mt-0.5 size-3.5 rounded-sm accent-foreground"
                      />
                      <span>
                        <span className="font-medium text-foreground">Create new worktree</span>
                        <span className="block text-2xs text-faint">
                          Reuses the matching project on {selectedTarget.name} without touching its main checkout.
                        </span>
                      </span>
                    </label>
                  ) : (
                    <div className="grid gap-1">
                      <label htmlFor="transfer-remote-folder" className="text-xs font-medium text-foreground">
                        Destination folder
                      </label>
                      <input
                        id="transfer-remote-folder"
                        type="text"
                        value={remoteParent}
                        disabled={running || succeeded}
                        spellCheck={false}
                        autoComplete="off"
                        placeholder={DEFAULT_REMOTE_PARENT}
                        onChange={(event) => setRemoteParent(event.target.value)}
                        className="h-8 w-full min-w-0 rounded-lg border border-hairline bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-faint outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60"
                      />
                    </div>
                  )}
                </div>
              )}

              {source.sessionId && (
                <div className="border-t border-hairline pt-2.5">
                  <label
                    className="flex cursor-pointer items-start gap-2 text-xs"
                    data-testid="transfer-carry-conversation"
                  >
                    <input
                      type="checkbox"
                      checked={carryConversation}
                      disabled={running || succeeded}
                      onChange={(event) => setCarryConversation(event.target.checked)}
                      className="mt-0.5 size-3.5 rounded-sm accent-foreground"
                    />
                    <span className="min-w-0">
                      <span className="font-medium text-foreground">Carry conversation context</span>
                      <span className="mt-0.5 block text-2xs leading-relaxed text-muted-foreground">
                        Seeds the transferred session with recent conversation turns so the agent can pick up where it left off.
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </div>
          )}

          {/* Live progress */}
          {viewState.phase === "running" && (
            <div
              className="grid gap-2 rounded-xl border border-hairline bg-raised px-3.5 py-3"
              data-testid="transfer-progress"
              role="status"
              aria-live="polite"
            >
              <div className="flex items-center gap-2 text-xs text-foreground">
                <ProcessingMark decorative className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{progressStatusLine(viewState.progress)}</span>
                {typeof viewState.progress.percent === "number" && (
                  <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                    {Math.min(100, Math.max(0, Math.round(viewState.progress.percent)))}%
                  </span>
                )}
              </div>
              <div
                className="h-1.5 overflow-hidden rounded-full bg-well"
                role="progressbar"
                aria-label="Transfer progress"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPercent(viewState.progress)}
              >
                <div
                  className="h-full rounded-full bg-foreground/80 transition-[width] duration-200 ease-out"
                  style={{ width: `${progressPercent(viewState.progress)}%` }}
                />
              </div>
            </div>
          )}

          {/* Cancelled notice */}
          {viewState.phase === "cancelled" && (
            <div
              className="rounded-xl border border-hairline bg-well/60 px-3.5 py-2.5 text-xs text-muted-foreground"
              role="status"
              data-testid="transfer-cancelled"
            >
              Transfer cancelled. No changes were applied on the destination.
            </div>
          )}

          {/* Error alert */}
          {viewState.phase === "error" && (
            <div
              role="alert"
              data-testid="transfer-error"
              className="flex items-start gap-2.5 rounded-xl border border-destructive/35 bg-destructive/10 px-3.5 py-3 text-xs text-destructive"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1 break-words leading-relaxed">{viewState.message}</div>
            </div>
          )}

          {/* Success confirmation */}
          {viewState.phase === "success" && (
            <div
              role="status"
              data-testid="transfer-success"
              className="flex items-start gap-2.5 rounded-xl border border-add/35 bg-add/10 px-3.5 py-3 text-xs text-foreground"
            >
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-add" aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="font-medium">
                  Transferred {viewState.outcome.projectName} to {viewState.targetName}
                </div>
                <div className="mt-0.5 break-all font-mono text-2xs text-muted-foreground" title={viewState.outcome.worktreePath}>
                  {shortHomePath(viewState.outcome.worktreePath)}
                </div>
                {viewState.outcome.conversationCarried && (
                  <div className="mt-0.5 text-2xs text-muted-foreground">
                    Conversation context carried into the new session.
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-hairline px-5 py-3">
          {running ? (
            <Button type="button" variant="outline" size="sm" onClick={handleCancelTransfer}>
              Cancel
            </Button>
          ) : succeeded ? (
            <Button type="button" size="sm" onClick={handleClose}>
              Done
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" onClick={handleClose}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!canStart}
                onClick={() => void runTransfer()}
              >
                {viewState.phase === "error" ? "Try again" : "Transfer project"}
              </Button>
            </>
          )}
        </footer>
      </DialogContent>
    </Dialog>
  );
}
