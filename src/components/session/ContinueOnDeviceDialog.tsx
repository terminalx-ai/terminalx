import { StateWord } from "@/components/ui/page";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Cloud,
  GitBranch,
  Monitor,
  RefreshCw,
  Server,
  ShieldAlert,
  Sparkles,
  X,
} from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  cancelCrossDeviceHandoffConflict,
  continueSessionOnDevice,
  settledSourceLock,
  unlockSourceChat,
  sourceOriginLabel,
  sourceTargetToken,
  type CrossDeviceHandoffResult,
  type HandoffContextMode,
  type HandoffPhase,
  type HandoffProgress,
  type HandoffSource,
} from "@/lib/crossDeviceHandoff";
import {
  fetchFleetPlacementPreview,
  formatResourceSummary,
  formatRouteLabel,
  type FleetHostKind,
  type FleetHostTelemetry,
  type FleetPlacementPreview,
} from "@/lib/fleetPlacement";
import { EFFORT_LABEL, modelLabel, useModels } from "@/lib/models";
import type { AntiClobberConflict } from "@/lib/projectTransfer";
import { useSessionStore } from "@/lib/sessions";

export interface HandoffModelSelection {
  agent: string | null;
  model: string | null;
  effort: string | null;
}

export interface ContinueOnDeviceDialogProps {
  open: boolean;
  source: HandoffSource;
  onClose: () => void;
  onCompleted?: (result: Extract<CrossDeviceHandoffResult, { status: "completed" }>) => void;
  /**
   * Optional pluggable model selector (e.g. Track 3's unified ModelSelectionDialog).
   * Falls back to a built-in Onyx provider/model/effort selector when omitted.
   */
  renderModelSelector?: (props: {
    value: HandoffModelSelection;
    onChange: (next: HandoffModelSelection) => void;
    disabled?: boolean;
  }) => ReactNode;
}

const KEEP_CURRENT_SELECTION: HandoffModelSelection = {
  agent: null,
  model: null,
  effort: null,
};

type DialogPhaseState =
  | { kind: "idle" }
  | { kind: "running"; progress: HandoffProgress }
  | {
      kind: "conflict";
      targetToken: string;
      targetLabel: string;
      conflict: AntiClobberConflict;
    }
  | {
      kind: "error";
      message: string;
      /** The lock that stays on this chat, when the failure left one. */
      lockedBy?: string;
    }
  | {
      kind: "done";
      result: Extract<CrossDeviceHandoffResult, { status: "completed" }>;
    };

const PROGRESS_STEPS: readonly { phase: HandoffPhase; label: string }[] = [
  { phase: "fencing", label: "Fencing" },
  { phase: "transferring", label: "Transferring" },
  { phase: "launching", label: "Launching" },
];

function stepIndexForPhase(phase: HandoffPhase): number {
  switch (phase) {
    case "fencing":
    case "resolving":
      return 0;
    case "transferring":
      return 1;
    case "launching":
      return 2;
    case "done":
      return 3;
    case "conflict":
      return 1;
  }
}

function HostIcon({ kind }: { kind: FleetHostKind }) {
  if (kind === "local") return <Monitor className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
  if (kind === "cloud-vm") return <Cloud className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
  return <Server className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
}

function formatShortFingerprint(fingerprint: string | null | undefined): string {
  const trimmed = fingerprint?.trim();
  if (!trimmed) return "Clean tree expected";
  if (trimmed.length <= 16) return trimmed;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-6)}`;
}

function BuiltInModelSelector({
  source,
  value,
  onChange,
  disabled = false,
}: {
  source: HandoffSource;
  value: HandoffModelSelection;
  onChange: (next: HandoffModelSelection) => void;
  disabled?: boolean;
}) {
  const harnesses = useSessionStore().harnesses;
  const allModels = useModels();

  const availableHarnesses = useMemo(() => {
    const list = harnesses.filter((h) => h.available);
    if (list.some((h) => h.id === source.currentAgent)) return list;
    return [
      { id: source.currentAgent, name: source.currentAgent, available: true },
      ...list,
    ];
  }, [harnesses, source.currentAgent]);

  const isKeepCurrent = value.agent === null && value.model === null && value.effort === null;
  const activeAgent = value.agent ?? source.currentAgent;

  const agentModels = useMemo(
    () => allModels.filter((m) => m.harness === activeAgent),
    [allModels, activeAgent],
  );

  const selectedModelInfo = useMemo(() => {
    if (!value.model) return agentModels.find((m) => m.isDefault) ?? agentModels[0] ?? null;
    return agentModels.find((m) => m.id === value.model) ?? null;
  }, [agentModels, value.model]);

  const currentAgentLabel =
    availableHarnesses.find((h) => h.id === source.currentAgent)?.name ?? source.currentAgent;
  const currentModelText = source.currentModel
    ? modelLabel(source.currentAgent, source.currentModel)
    : "Default";
  const currentSummary = [
    currentAgentLabel,
    currentModelText,
    source.currentEffort ? (EFFORT_LABEL[source.currentEffort] ?? source.currentEffort) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const enableOverride = () => {
    const defaultModel =
      allModels.find((m) => m.harness === source.currentAgent && m.id === source.currentModel)?.id ??
      allModels.find((m) => m.harness === source.currentAgent && m.isDefault)?.id ??
      source.currentModel ??
      null;
    onChange({
      agent: source.currentAgent,
      model: defaultModel,
      effort: source.currentEffort ?? null,
    });
  };

  return (
    <div className="grid gap-2" data-testid="handoff-builtin-model-selector">
      <div className="inline-flex w-fit rounded-md bg-veil-raised p-0.5 text-xs" role="radiogroup" aria-label="Target model mode">
        <button
          type="button"
          role="radio"
          aria-checked={isKeepCurrent}
          disabled={disabled}
          data-testid="handoff-model-keep-current"
          onClick={() => onChange(KEEP_CURRENT_SELECTION)}
          className={cn(
            "rounded-sm px-2.5 py-1 transition-colors",
            isKeepCurrent
              ? "bg-popover font-medium text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Keep current
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={!isKeepCurrent}
          disabled={disabled}
          data-testid="handoff-model-override"
          onClick={enableOverride}
          className={cn(
            "rounded-sm px-2.5 py-1 transition-colors",
            !isKeepCurrent
              ? "bg-popover font-medium text-foreground shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Switch provider / model
        </button>
      </div>

      {isKeepCurrent ? (
        <div className="flex items-center gap-2 rounded-lg border border-hairline bg-shell px-3 py-2 text-xs text-muted-foreground">
          <AgentMark id={source.currentAgent} className="size-3.5 shrink-0" decorative brand />
          <span className="truncate">{currentSummary}</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <label className="grid gap-1 text-2xs text-muted-foreground">
            <span>Provider</span>
            <select
              aria-label="Target provider"
              data-testid="handoff-select-agent"
              disabled={disabled}
              value={activeAgent}
              onChange={(event) => {
                const nextAgent = event.target.value;
                const nextModels = allModels.filter((m) => m.harness === nextAgent);
                const def = nextModels.find((m) => m.isDefault) ?? nextModels[0] ?? null;
                onChange({
                  agent: nextAgent,
                  model: def?.id ?? null,
                  effort: def?.defaultEffort ?? null,
                });
              }}
              className="h-8 rounded-md border border-hairline bg-shell px-2 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring/40"
            >
              {availableHarnesses.map((harness) => (
                <option key={harness.id} value={harness.id}>
                  {harness.name}
                </option>
              ))}
            </select>
          </label>

          <label className="grid gap-1 text-2xs text-muted-foreground">
            <span>Model</span>
            <select
              aria-label="Target model"
              data-testid="handoff-select-model"
              disabled={disabled}
              value={value.model ?? ""}
              onChange={(event) => {
                const nextModelId = event.target.value || null;
                const info = agentModels.find((m) => m.id === nextModelId);
                onChange({
                  agent: activeAgent,
                  model: nextModelId,
                  effort: info?.efforts?.length ? (info.defaultEffort ?? null) : null,
                });
              }}
              className="h-8 rounded-md border border-hairline bg-shell px-2 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring/40"
            >
              <option value="">Provider default</option>
              {agentModels.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label || model.id}
                </option>
              ))}
            </select>
          </label>

          <label className="grid gap-1 text-2xs text-muted-foreground">
            <span>Effort</span>
            <select
              aria-label="Target effort"
              data-testid="handoff-select-effort"
              disabled={disabled || !(selectedModelInfo?.efforts?.length)}
              value={value.effort ?? ""}
              onChange={(event) =>
                onChange({
                  agent: activeAgent,
                  model: value.model,
                  effort: event.target.value || null,
                })
              }
              className="h-8 rounded-md border border-hairline bg-shell px-2 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring/40 disabled:opacity-50"
            >
              <option value="">Default</option>
              {(selectedModelInfo?.efforts ?? []).map((effort) => (
                <option key={effort} value={effort}>
                  {EFFORT_LABEL[effort] ?? effort}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

/**
 * Crisp Onyx 1-click "Continue on another device" dialog:
 * - Auto (best available device via live fleet telemetry) or explicit Local / Paired Machine / Cloud VM
 * - Optional target provider + model + effort override (with `renderModelSelector` extension point)
 * - Context mode: Focused vs Full (secret-scrubbed transcript + checkpoints)
 * - Anti-clobber conflict confirmation panel with dirty paths + fingerprint + overwrite/cancel
 * - Live fencing -> transferring -> launching progress indicator
 */
export function ContinueOnDeviceDialog({
  open,
  source,
  onClose,
  onCompleted,
  renderModelSelector,
}: ContinueOnDeviceDialogProps) {
  const [selectedTarget, setSelectedTarget] = useState<"auto" | string>("auto");
  const [modelSelection, setModelSelection] = useState<HandoffModelSelection>(
    KEEP_CURRENT_SELECTION,
  );
  const [contextMode, setContextMode] = useState<HandoffContextMode>("focused");
  const [preview, setPreview] = useState<FleetPlacementPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [phaseState, setPhaseState] = useState<DialogPhaseState>({ kind: "idle" });
  const [unlocking, setUnlocking] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const previewGenRef = useRef(0);
  const pendingConflictRef = useRef<{ tabId: string; sessionId: string } | null>(null);
  const ownToken = useMemo(() => sourceTargetToken(source), [source]);
  const effectiveAgent = modelSelection.agent?.trim() || source.currentAgent;

  const loadPreview = useCallback(async () => {
    const gen = ++previewGenRef.current;
    setLoadingPreview(true);
    try {
      const next = await fetchFleetPlacementPreview({
        requiredAgent: effectiveAgent,
        excludeTargets: [ownToken],
      });
      if (gen !== previewGenRef.current) return;
      setPreview(next);
    } finally {
      if (gen === previewGenRef.current) {
        setLoadingPreview(false);
      }
    }
  }, [effectiveAgent, ownToken]);

  useEffect(() => {
    if (!open) return;
    void loadPreview();
  }, [open, loadPreview]);

  useEffect(() => {
    if (!open) {
      previewGenRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      if (pendingConflictRef.current) {
        cancelCrossDeviceHandoffConflict(
          pendingConflictRef.current.tabId,
          pendingConflictRef.current.sessionId,
        );
        pendingConflictRef.current = null;
      }
      return;
    }
    setSelectedTarget("auto");
    setModelSelection(KEEP_CURRENT_SELECTION);
    setContextMode("focused");
    // A chat that was moved is opened to be unlocked: say so before a device is chosen for nothing.
    const locked = settledSourceLock(source.tabId);
    setPhaseState(locked ? { kind: "error", ...locked } : { kind: "idle" });
  }, [open, source.sessionId, source.tabId]);

  useEffect(() => {
    return () => {
      previewGenRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      if (pendingConflictRef.current) {
        cancelCrossDeviceHandoffConflict(
          pendingConflictRef.current.tabId,
          pendingConflictRef.current.sessionId,
        );
        pendingConflictRef.current = null;
      }
    };
  }, []);

  const candidates: FleetHostTelemetry[] = useMemo(
    () =>
      (preview?.candidates ?? []).filter(
        (candidate) => candidate.targetToken !== ownToken && candidate.hostId !== ownToken,
      ),
    [preview, ownToken],
  );

  const recommendedCandidate = useMemo(
    () =>
      preview?.recommendedTarget
        ? candidates.find(
            (candidate) =>
              candidate.targetToken === preview.recommendedTarget ||
              candidate.hostId === preview.recommendedHostId,
          ) ?? null
        : null,
    [preview, candidates],
  );

  const running = phaseState.kind === "running";
  const inConflict = phaseState.kind === "conflict";
  const completed = phaseState.kind === "done";

  const selectedCandidate = useMemo(() => {
    if (selectedTarget === "auto") return recommendedCandidate;
    return candidates.find((candidate) => candidate.targetToken === selectedTarget) ?? null;
  }, [selectedTarget, recommendedCandidate, candidates]);

  const canStart = Boolean(
    !running &&
      !inConflict &&
      !completed &&
      !loadingPreview &&
      (selectedTarget === "auto"
        ? Boolean(preview?.recommendedTarget)
        : Boolean(selectedCandidate?.eligible)),
  );

  const handleClose = () => {
    if (running) return;
    if (phaseState.kind === "conflict") {
      cancelCrossDeviceHandoffConflict(source.tabId, source.sessionId);
      pendingConflictRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    onClose();
  };

  const handleCancelConflict = () => {
    cancelCrossDeviceHandoffConflict(source.tabId, source.sessionId);
    pendingConflictRef.current = null;
    setPhaseState({ kind: "idle" });
  };

  const runHandoff = async (overrides?: {
    target?: string;
    forceOverwrite?: boolean;
    expectedTargetFingerprint?: string | null;
  }) => {
    if (overrides?.forceOverwrite) {
      // Ownership of the pending conflict fence transfers immediately to this retry attempt
      // so unmount cleanup cannot unfence a retry that already progressed to launch.
      pendingConflictRef.current = null;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setPhaseState({
      kind: "running",
      progress: {
        phase: "fencing",
        message: "Pausing source session and fencing edits…",
        percent: 8,
      },
    });

    const keepCurrent =
      modelSelection.agent === null &&
      modelSelection.model === null &&
      modelSelection.effort === null;

    try {
      const result = await continueSessionOnDevice({
        source,
        target: overrides?.target ?? selectedTarget,
        ...(keepCurrent
          ? {}
          : {
              targetAgent: modelSelection.agent,
              targetModel: modelSelection.model,
              targetEffort: modelSelection.effort,
            }),
        contextMode,
        forceOverwrite: overrides?.forceOverwrite ?? false,
        expectedTargetFingerprint: overrides?.expectedTargetFingerprint ?? null,
        placementPreview: selectedTarget === "auto" ? preview : null,
        signal: controller.signal,
        onProgress: (progress) => {
          if (controller.signal.aborted) return;
          setPhaseState({ kind: "running", progress });
        },
      });

      if (controller.signal.aborted) return;
      abortRef.current = null;

      if (result.status === "conflict") {
        pendingConflictRef.current = { tabId: source.tabId, sessionId: source.sessionId };
        setPhaseState({
          kind: "conflict",
          targetToken: result.targetToken,
          targetLabel: result.targetLabel,
          conflict: result.conflict,
        });
        return;
      }

      pendingConflictRef.current = null;
      setPhaseState({ kind: "done", result });
      onCompleted?.(result);
      onClose();
    } catch (error) {
      abortRef.current = null;
      if (controller.signal.aborted) {
        setPhaseState({ kind: "idle" });
        return;
      }
      const lockedBy = (error as { lockedBy?: unknown } | null)?.lockedBy;
      setPhaseState({ kind: "error", message: errorMessage(error), ...(typeof lockedBy === "string" ? { lockedBy } : {}) });
    }
  };

  const unlock = async (lockedBy: string) => {
    setUnlocking(true);
    try {
      await unlockSourceChat(source, lockedBy);
      onClose();
    } catch (error) {
      setPhaseState({ kind: "error", message: errorMessage(error), lockedBy });
    } finally {
      setUnlocking(false);
    }
  };

  if (!open) return null;

  const activeStepIndex =
    phaseState.kind === "running"
      ? stepIndexForPhase(phaseState.progress.phase)
      : phaseState.kind === "done"
        ? 3
        : -1;

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent
        width={inConflict ? "max-w-[38rem]" : "max-w-[34rem]"}
        showClose={false}
        className="gap-0 overflow-hidden rounded-2xl p-0"
        data-testid="continue-on-device-dialog"
      >
        <header className="flex items-start gap-3 border-b border-hairline px-5 py-4">
          <div
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border",
              inConflict
                ? "border-warning/35 bg-warning/15 text-warning"
                : "border-hairline bg-raised text-muted-foreground",
            )}
          >
            {inConflict ? (
              <ShieldAlert className="size-4" aria-hidden />
            ) : (
              <ArrowLeftRight className="size-4" aria-hidden />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="text-sm font-semibold tracking-tight text-foreground">
                {inConflict ? "Destination has uncommitted changes" : "Continue on another device"}
              </DialogTitle>
              {inConflict && (
                <StateWord tone="attention">Nothing overwritten</StateWord>
              )}
            </div>
            <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {inConflict
                ? `Handoff to ${phaseState.targetLabel} paused to protect dirty files. Review the conflicting paths and fingerprint before overwriting.`
                : "Fences this session, syncs uncommitted changes and scrubbed transcripts, and launches your live session on the target device."}
            </DialogDescription>
          </div>
          <DialogClose asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Close"
              disabled={running}
              className="shrink-0 text-faint hover:text-foreground"
            >
              <X />
            </Button>
          </DialogClose>
        </header>

        {phaseState.kind === "conflict" ? (
          <div className="grid gap-4 px-5 py-4" data-testid="handoff-conflict-panel">
            <div className="flex items-start gap-2.5 rounded-xl border border-warning/40 px-3.5 py-2.5 text-xs text-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0 flex-1 leading-relaxed">
                <p className="font-medium text-foreground">{phaseState.conflict.reason}</p>
                <p className="mt-1 font-mono text-2xs text-muted-foreground">
                  Destination fingerprint:{" "}
                  <span data-testid="handoff-conflict-fingerprint" title={phaseState.conflict.actualFingerprint}>
                    {formatShortFingerprint(phaseState.conflict.actualFingerprint)}
                  </span>
                </p>
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border border-hairline bg-shell">
              <div className="flex items-center justify-between gap-2 border-b border-hairline px-3.5 py-2 text-2xs">
                <span className="font-medium text-foreground">
                  Conflicting files on {phaseState.targetLabel} ({phaseState.conflict.conflictingPaths.length})
                </span>
                <span className="truncate font-mono text-3xs text-faint" title={phaseState.conflict.targetPath}>
                  {phaseState.conflict.targetPath}
                </span>
              </div>
              <ul
                className="max-h-36 divide-y divide-hairline overflow-y-auto font-mono text-2xs scrollbar-thin"
                data-testid="handoff-conflict-paths"
              >
                {phaseState.conflict.conflictingPaths.map((dirtyPath) => (
                  <li key={dirtyPath} className="flex items-center justify-between gap-2 px-3.5 py-1.5">
                    <span className="truncate text-foreground" title={dirtyPath}>
                      {dirtyPath}
                    </span>
                    <span className="shrink-0 text-3xs text-warning">dirty</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-hairline pt-3">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="handoff-conflict-cancel"
                onClick={handleCancelConflict}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="danger"
                data-testid="handoff-conflict-overwrite"
                onClick={() =>
                  void runHandoff({
                    target: phaseState.targetToken,
                    forceOverwrite: true,
                    expectedTargetFingerprint: phaseState.conflict.actualFingerprint,
                  })
                }
              >
                Overwrite destination &amp; continue
              </Button>
            </div>
          </div>
        ) : (
          <div className="grid gap-4 px-5 py-4">
            {/* Source summary chip */}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-faint">From</span>
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-[8px] border border-hairline bg-raised px-2.5 py-0.5 text-foreground">
                <span className="truncate font-medium">{sourceOriginLabel(source)}</span>
                <span aria-hidden className="text-faint">·</span>
                <span className="truncate font-mono text-muted-foreground">{source.projectName}</span>
              </span>
              {source.branch && (
                <span className="inline-flex max-w-[14rem] items-center gap-1 rounded-[8px] border border-hairline bg-well px-2 py-0.5 font-mono text-2xs text-muted-foreground">
                  <GitBranch className="size-3 shrink-0 text-faint" aria-hidden />
                  <span className="truncate">{source.branch}</span>
                </span>
              )}
            </div>

            {/* Target Device Selection */}
            <div className="grid gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">Target device</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={loadingPreview || running}
                  onClick={() => void loadPreview()}
                  className="h-6 gap-1 px-1.5 text-2xs text-muted-foreground"
                  data-testid="handoff-refresh-fleet"
                >
                  {loadingPreview ? <ProcessingMark size={12} tone="current" decorative /> : <RefreshCw className="size-3" aria-hidden />}
                  Refresh
                </Button>
              </div>

              <div
                role="radiogroup"
                aria-label="Target device"
                data-testid="handoff-device-list"
                className="grid max-h-[240px] gap-1.5 overflow-y-auto pr-0.5 scrollbar-thin"
              >
                {/* Auto — Best Available Device */}
                <button
                  type="button"
                  role="radio"
                  aria-checked={selectedTarget === "auto"}
                  disabled={running}
                  data-testid="handoff-target-auto"
                  onClick={() => setSelectedTarget("auto")}
                  className={cn(
                    "flex w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    selectedTarget === "auto"
                      ? "border-accent/60 bg-accent/10"
                      : "border-hairline bg-shell hover:bg-raised",
                  )}
                >
                  <Sparkles className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">
                        Auto — best available device
                      </span>
                      {recommendedCandidate && (
                        <span className="rounded-[8px] bg-accent/15 px-1.5 py-0.5 text-3xs font-medium text-accent">
                          {recommendedCandidate.label}
                        </span>
                      )}
                    </div>
                    <p
                      className="mt-0.5 text-2xs leading-relaxed text-muted-foreground"
                      data-testid="handoff-auto-explanation"
                    >
                      {loadingPreview
                        ? "Checking live CPU, RAM, and network routes across your devices…"
                        : preview?.explanation || "No eligible devices detected."}
                    </p>
                  </div>
                </button>

                {/* Individual Fleet Devices */}
                {candidates.map((host) => {
                  const isSelected = selectedTarget === host.targetToken;
                  const disabled = !host.eligible || running;
                  return (
                    <button
                      key={host.targetToken}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      aria-disabled={!host.eligible || undefined}
                      disabled={disabled}
                      data-testid={`handoff-target-${host.targetToken}`}
                      onClick={() => {
                        if (!host.eligible || running) return;
                        setSelectedTarget(host.targetToken);
                      }}
                      className={cn(
                        "flex w-full items-start gap-2.5 rounded-xl border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                        isSelected
                          ? "border-accent/60 bg-accent/10"
                          : "border-hairline bg-shell hover:bg-raised",
                        !host.eligible && "cursor-not-allowed opacity-60 hover:bg-shell",
                      )}
                    >
                      <span className="mt-0.5">
                        <HostIcon kind={host.kind} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-foreground">
                            {host.label}
                          </span>
                          <span className="text-xs text-faint">
                            {formatRouteLabel(host.route)}
                          </span>
                          <span
                            className={cn(
                              "ml-auto text-xs",
                              host.eligible ? "text-add" : "text-faint",
                            )}
                          >
                            {host.eligible ? "Ready" : host.online ? "Ineligible" : "Offline"}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                          {host.eligible
                            ? formatResourceSummary(host)
                            : host.explanation || formatResourceSummary(host)}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Target Provider + Model + Effort */}
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Agent &amp; model</span>
              {renderModelSelector ? (
                <div data-testid="handoff-custom-model-selector">
                  {renderModelSelector({
                    value: modelSelection,
                    onChange: setModelSelection,
                    disabled: running,
                  })}
                </div>
              ) : (
                <BuiltInModelSelector
                  source={source}
                  value={modelSelection}
                  onChange={setModelSelection}
                  disabled={running}
                />
              )}
            </div>

            {/* Context Mode */}
            <div className="grid gap-1.5">
              <span className="text-xs font-medium text-foreground">Context to transfer</span>
              <div
                className="grid grid-cols-2 gap-1 rounded-lg bg-veil-raised p-1 text-xs"
                role="radiogroup"
                aria-label="Context mode"
                data-testid="handoff-context-mode"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={contextMode === "focused"}
                  disabled={running}
                  data-testid="handoff-context-focused"
                  onClick={() => setContextMode("focused")}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-left transition-colors",
                    contextMode === "focused"
                      ? "bg-popover text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span className="block font-medium">Focused</span>
                  <span className="block text-3xs text-muted-foreground">
                    Compact continuation summary
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={contextMode === "full"}
                  disabled={running}
                  data-testid="handoff-context-full"
                  onClick={() => setContextMode("full")}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 text-left transition-colors",
                    contextMode === "full"
                      ? "bg-popover text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span className="block font-medium">Full</span>
                  <span className="block text-3xs text-muted-foreground">
                    Scrubbed transcript &amp; checkpoints
                  </span>
                </button>
              </div>
            </div>

            {/* Live Progress Indicator */}
            {phaseState.kind === "running" && (
              <div
                role="status"
                aria-live="polite"
                data-testid="handoff-progress"
                className="grid gap-2 rounded-xl border border-hairline bg-shell px-3.5 py-3"
              >
                <div className="flex items-center gap-2 text-xs text-foreground">
                  <ProcessingMark tone="current" decorative className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{phaseState.progress.message}</span>
                  {typeof phaseState.progress.percent === "number" && (
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      {Math.round(phaseState.progress.percent)}%
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 text-3xs">
                  {PROGRESS_STEPS.map((step, idx) => {
                    const done = idx < activeStepIndex;
                    const active = idx === activeStepIndex;
                    return (
                      <div key={step.phase} className="flex items-center gap-1">
                        {done ? (
                          <CheckCircle2 className="size-3 text-add" aria-hidden />
                        ) : (
                          <span
                            className={cn(
                              "size-1.5 rounded-full",
                              active ? "bg-accent" : "bg-hairline",
                            )}
                          />
                        )}
                        <span
                          className={cn(
                            done
                              ? "text-add"
                              : active
                                ? "font-medium text-foreground"
                                : "text-faint",
                          )}
                        >
                          {step.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Error Banner */}
            {phaseState.kind === "error" && (
              <div
                role="alert"
                data-testid="handoff-error"
                className="rounded-xl border border-pill-error-border px-3 py-2 text-xs text-pill-error-fg"
              >
                <p>{phaseState.message}</p>
                {phaseState.lockedBy && (
                  <Button type="button" size="xs" variant="outline" className="mt-2" disabled={unlocking} onClick={() => void unlock(phaseState.lockedBy!)}>
                    Unlock this chat
                  </Button>
                )}
              </div>
            )}

            {/* Footer */}
            <div className="flex items-center justify-end gap-2 border-t border-hairline pt-3">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={running}
                onClick={handleClose}
                data-testid="handoff-cancel"
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={!canStart}
                onClick={() => void runHandoff()}
                data-testid="handoff-submit"
              >
                {running ? (
                  <>
                    <ProcessingMark tone="current" decorative className="size-3.5" />
                    Handing off…
                  </>
                ) : selectedCandidate ? (
                  `Continue on ${selectedCandidate.label}`
                ) : (
                  "Continue on device"
                )}
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
