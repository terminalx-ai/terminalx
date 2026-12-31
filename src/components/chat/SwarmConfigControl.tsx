import { useEffect, useMemo, useRef, useState } from "react";
import { Network } from "@/icons";
import { ModelSelectionDialog } from "@/components/models/ModelSelectionDialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { useMachineConnections } from "@/lib/machineConnections";
import {
  buildSwarmTargetOptions,
  formatMachineTargetToken,
  resetSwarmStickyConfig,
  resolveEffectiveSwarmConfig,
  saveOrchestratorSwarmPatch,
  setSwarmStickyConfig,
  useCachedOrchestratorSettings,
  useSyncedSwarmStickyConfig,
  type SwarmConfigSource,
} from "@/lib/swarmConfig";
import { parseMachineTargetToken } from "@/lib/swarmCommand";
import { openSettingRow } from "@/lib/settingsLinks";
import {
  resolveRemoteSwarmClient,
  type SwarmRpcClient,
  type SwarmTransportTarget,
  type SwarmWorkspaceMode,
} from "@/lib/swarmClient";

const WORKSPACE_OPTIONS: readonly { value: SwarmWorkspaceMode; label: string }[] = [
  { value: "inherit", label: "Main agent" },
  { value: "share", label: "Same checkout" },
  { value: "branch", label: "Branch worktree" },
];

function sourceBadge(source: SwarmConfigSource): string {
  switch (source) {
    case "task":
      return "Task";
    case "session":
      return "Session";
    case "project":
      return "Project";
    case "global":
      return "Global";
    default:
      return "Default";
  }
}

function enabledScopeCopy(enabled: boolean, source: SwarmConfigSource): string {
  switch (source) {
    case "session":
      return enabled ? "On for this session" : "Off for this session";
    case "project":
      return enabled ? "Project default (on)" : "Project default (off)";
    case "global":
      return enabled ? "Global default (on)" : "Global default (off)";
    default:
      return "Off by default";
  }
}

export interface SwarmConfigControlProps {
  scopeKey: string | null | undefined;
  projectPath?: string | null;
  remoteTarget?: SwarmTransportTarget;
  disabled?: boolean;
  remote?: boolean;
  narrow?: boolean;
  className?: string;
  testId?: string;
}

function directRemoteSwarmCapability(remoteTarget: SwarmTransportTarget): boolean | null {
  if (!remoteTarget || typeof remoteTarget !== "object") return null;
  if ("hasCapability" in remoteTarget && typeof (remoteTarget as SwarmRpcClient).hasCapability === "function") {
    return (remoteTarget as SwarmRpcClient).hasCapability("swarm/1");
  }
  if ("client" in remoteTarget && remoteTarget.client && typeof remoteTarget.client.hasCapability === "function") {
    return remoteTarget.client.hasCapability("swarm/1");
  }
  return null;
}

/**
 * Shared Swarm configuration trigger and popover for both Composer and NewSessionView.
 * Persists sticky session preferences separately from per-task goals and `--dir` overrides.
 */
export function SwarmConfigControl({
  scopeKey,
  projectPath,
  remoteTarget,
  disabled = false,
  remote = false,
  narrow = false,
  className,
  testId = "swarm-config-trigger",
}: SwarmConfigControlProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const explicitRemoteCapable = directRemoteSwarmCapability(remoteTarget);
  const [probedRemoteCapable, setProbedRemoteCapable] = useState(false);

  useEffect(() => {
    if (!remote || explicitRemoteCapable !== null || !remoteTarget) {
      setProbedRemoteCapable(false);
      return undefined;
    }
    let active = true;
    void resolveRemoteSwarmClient(remoteTarget)
      .then((ctx) => {
        if (active) setProbedRemoteCapable(Boolean(ctx?.client.hasCapability("swarm/1")));
      })
      .catch(() => {
        if (active) setProbedRemoteCapable(false);
      });
    return () => {
      active = false;
    };
  }, [remote, explicitRemoteCapable, remoteTarget]);

  const remoteSwarmSupported = explicitRemoteCapable ?? probedRemoteCapable;
  const global = useCachedOrchestratorSettings(open && !remote);
  const sticky = useSyncedSwarmStickyConfig(scopeKey, remoteTarget);
  const machineConnections = useMachineConnections();
  const cloudCatalog = useCloudCatalog();
  const resolved = resolveEffectiveSwarmConfig({
    global,
    projectPath,
    session: sticky,
  });

  const enableSwitchRef = useRef<HTMLButtonElement | null>(null);

  const currentTargetToken = formatMachineTargetToken(resolved.machineTarget) || "local";
  const targetOptions = useMemo(
    () =>
      buildSwarmTargetOptions({
        machines: machineConnections.machines,
        machineStates: machineConnections.states,
        cloudOrgs: cloudCatalog.orgs,
        currentToken: currentTargetToken,
      }),
    [machineConnections.machines, machineConnections.states, cloudCatalog.orgs, currentTargetToken],
  );

  const hasSessionOverrides = Object.keys(sticky).length > 0;
  const compactWorkspace =
    resolved.workspaceMode === "branch"
      ? "branch"
      : resolved.workspaceMode === "share"
        ? "same checkout"
        : "coordinator";
  const summaryLabel = resolved.enabled
    ? narrow
      ? "Team"
      : `Team · ${resolved.workers ? `${resolved.workers}w` : "Auto"} · ${compactWorkspace}`
    : "Team";

  const coordSource =
    resolved.sources.coordinatorModel !== "builtin"
      ? resolved.sources.coordinatorModel
      : resolved.sources.coordinatorAgent !== "builtin"
        ? resolved.sources.coordinatorAgent
        : resolved.sources.coordinatorEffort;
  const workerSource =
    resolved.sources.workerModel !== "builtin"
      ? resolved.sources.workerModel
      : resolved.sources.workerAgent !== "builtin"
        ? resolved.sources.workerAgent
        : resolved.sources.workerEffort;

  const saveDefault = async (targetProject?: string | null) => {
    setSaving(true);
    setSaveNotice(null);
    const targetLayer: SwarmConfigSource = targetProject ? "project" : "global";
    const includeCoord =
      sticky.coordinatorAgent !== undefined ||
      sticky.coordinatorModel !== undefined ||
      sticky.coordinatorEffort !== undefined ||
      resolved.sources.coordinatorAgent === targetLayer ||
      resolved.sources.coordinatorModel === targetLayer ||
      resolved.sources.coordinatorEffort === targetLayer;
    const includeWorker =
      sticky.workerAgent !== undefined ||
      sticky.workerModel !== undefined ||
      sticky.workerEffort !== undefined ||
      resolved.sources.workerAgent === targetLayer ||
      resolved.sources.workerModel === targetLayer ||
      resolved.sources.workerEffort === targetLayer;
    try {
      const targetStr = formatMachineTargetToken(resolved.machineTarget) || null;
      await saveOrchestratorSwarmPatch({
        ...(targetProject ? { project: targetProject } : {}),
        swarmEnabledByDefault: resolved.enabled,
        ...(sticky.workers !== undefined || resolved.sources.workers === targetLayer
          ? { swarmDefaultWorkers: resolved.workers }
          : {}),
        ...(sticky.workspaceMode !== undefined || resolved.sources.workspaceMode === targetLayer
          ? { swarmWorkspaceMode: resolved.workspaceMode }
          : {}),
        ...(includeCoord
          ? {
              swarmCoordinatorAgent: resolved.coordinatorAgent,
              swarmCoordinatorModel: resolved.coordinatorModel,
              swarmCoordinatorEffort: resolved.coordinatorEffort,
            }
          : {}),
        ...(includeWorker
          ? {
              swarmWorkerAgent: resolved.workerAgent,
              swarmWorkerModel: resolved.workerModel,
              swarmWorkerEffort: resolved.workerEffort,
            }
          : {}),
        ...(sticky.machineTarget !== undefined || resolved.sources.machineTarget === targetLayer
          ? { swarmDefaultTarget: targetStr }
          : {}),
      });
      resetSwarmStickyConfig(scopeKey, remoteTarget);
      setSaveNotice(targetProject ? "Saved as project default." : "Saved as global default.");
    } catch {
      setSaveNotice("Couldn't save defaults right now.");
    } finally {
      setSaving(false);
    }
  };

  const selectClass =
    "h-7 rounded-md border border-hairline bg-background px-2 text-body text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

  const keepOpenForDialog = (event: Event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("[role='dialog'], [data-dialog-overlay]")) {
      event.preventDefault();
    }
  };

  const builtinTargets = targetOptions.filter((o) => o.group === "builtin");
  const machineTargets = targetOptions.filter((o) => o.group === "machine");
  const cloudTargets = targetOptions.filter((o) => o.group === "cloud");
  const customTargets = targetOptions.filter((o) => o.group === "custom");

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setSaveNotice(null);
        }
      }}
    >
      <WithTooltip label={resolved.enabled ? `Tasks are split between several agents (${summaryLabel})` : "Split every task between several agents"}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            data-testid={testId}
            aria-pressed={resolved.enabled}
            className={cn(
              "h-7 max-w-[200px] gap-1.5 rounded-[9px] px-2 text-body font-medium transition-colors",
              resolved.enabled
                ? "bg-accent/15 text-accent hover:bg-accent/20"
                : "text-muted-foreground hover:text-foreground",
              className,
            )}
          >
            <Network className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{summaryLabel}</span>
          </Button>
        </PopoverTrigger>
      </WithTooltip>

      <PopoverContent
        label="Team settings"
        className="w-80 space-y-3 text-body"
        onInteractOutside={keepOpenForDialog}
        onPointerDownOutside={keepOpenForDialog}
        onFocusOutside={keepOpenForDialog}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          enableSwitchRef.current?.focus();
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-medium text-foreground">Split every task between several agents</div>
            <div className="text-support text-muted-foreground">
              {enabledScopeCopy(resolved.enabled, resolved.sources.enabled)}
            </div>
          </div>
          <Switch
            ref={enableSwitchRef}
            size="sm"
            data-testid="swarm-config-enabled-switch"
            aria-label="Split every task between several agents"
            checked={resolved.enabled}
            onCheckedChange={(checked) => setSwarmStickyConfig(scopeKey, { enabled: checked }, remoteTarget)}
          />
        </div>

        {remote && !remoteSwarmSupported && (
          <div
            data-testid="swarm-config-remote-fallback-notice"
            className="tx-quiet rounded-md px-2.5 py-1.5 text-support text-muted-foreground"
          >
            TerminalX on this machine is too old for teams. Your choices are kept here until it is updated.
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="flex items-center justify-between text-support text-muted-foreground">
              <span>Agents</span>
              <span>{sourceBadge(resolved.sources.workers)}</span>
            </span>
            <select
              data-testid="swarm-config-workers"
              aria-label="Agents in the team"
              className={selectClass}
              value={resolved.workers === null ? "" : String(resolved.workers)}
              onChange={(e) => {
                const v = e.target.value;
                setSwarmStickyConfig(
                  scopeKey,
                  {
                    workers: v === "" ? null : Number.parseInt(v, 10),
                  },
                  remoteTarget,
                );
              }}
            >
              <option value="">Auto</option>
              {Array.from({ length: Math.max(1, resolved.maxMembers - 1) }, (_, idx) => idx + 1).map((n) => (
                <option key={n} value={String(n)}>
                  {n} {n === 1 ? "worker" : "workers"}
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className="flex items-center justify-between text-support text-muted-foreground">
              <span>Workspace</span>
              <span>{sourceBadge(resolved.sources.workspaceMode)}</span>
            </span>
            <select
              data-testid="swarm-config-workspace"
              aria-label="Where agents change files"
              className={selectClass}
              value={resolved.workspaceMode}
              onChange={(e) =>
                setSwarmStickyConfig(
                  scopeKey,
                  {
                    workspaceMode: e.target.value as SwarmWorkspaceMode,
                  },
                  remoteTarget,
                )
              }
            >
              {WORKSPACE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-support text-muted-foreground">
            <span>Main agent’s model</span>
            <span>{sourceBadge(coordSource)}</span>
          </span>
          <ModelSelectionDialog
            compact
            label="Main agent’s model"
            placeholder="Inherit active tab"
            inheritLabel="Inherit"
            testId="swarm-config-coordinator-model"
            value={{
              agent: resolved.coordinatorAgent,
              model: resolved.coordinatorModel,
              effort: resolved.coordinatorEffort,
            }}
            onChange={(next) =>
              setSwarmStickyConfig(
                scopeKey,
                {
                  coordinatorAgent: next.agent,
                  coordinatorModel: next.model,
                  coordinatorEffort: next.effort,
                },
                remoteTarget,
              )
            }
          />
        </div>

        <div className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-support text-muted-foreground">
            <span>Other agents’ model</span>
            <span>{sourceBadge(workerSource)}</span>
          </span>
          <ModelSelectionDialog
            compact
            label="Other agents’ model"
            placeholder="Same as the main agent"
            inheritLabel="Inherit"
            testId="swarm-config-worker-model"
            value={{
              agent: resolved.workerAgent,
              model: resolved.workerModel,
              effort: resolved.workerEffort,
            }}
            onChange={(next) =>
              setSwarmStickyConfig(
                scopeKey,
                {
                  workerAgent: next.agent,
                  workerModel: next.model,
                  workerEffort: next.effort,
                },
                remoteTarget,
              )
            }
          />
        </div>

        <label className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-support text-muted-foreground">
            <span>Target device</span>
            <span>{sourceBadge(resolved.sources.machineTarget)}</span>
          </span>
          <select
            data-testid="swarm-config-target"
            aria-label="Where the team runs"
            className={cn(selectClass, "w-full")}
            value={currentTargetToken}
            onChange={(e) => {
              const v = e.target.value;
              setSwarmStickyConfig(
                scopeKey,
                {
                  machineTarget: parseMachineTargetToken(v) ?? null,
                },
                remoteTarget,
              );
            }}
          >
            {builtinTargets.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
            {machineTargets.length > 0 && (
              <optgroup label="Paired machines">
                {machineTargets.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </optgroup>
            )}
            {cloudTargets.length > 0 && (
              <optgroup label="Cloud VMs">
                {cloudTargets.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </optgroup>
            )}
            {customTargets.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <p className="text-support leading-snug text-muted-foreground">
          Task goals, titles, and <span className="font-mono">--dir</span> apply once per task; settings above carry forward.
        </p>

        <div className="flex flex-wrap items-center gap-1.5 border-t border-hairline pt-2">
          {projectPath && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => void saveDefault(projectPath)}
            >
              Save project default
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={saving}
            onClick={() => void saveDefault(null)}
          >
            Save global
          </Button>
          {hasSessionOverrides && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-muted-foreground"
              onClick={() => {
                resetSwarmStickyConfig(scopeKey, remoteTarget);
                setSaveNotice("Reset session overrides.");
              }}
            >
              Reset
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ml-auto text-muted-foreground"
            onClick={() => {
              setOpen(false);
              openSettingRow("swarm.enabledByDefault");
            }}
          >
            All settings
          </Button>
        </div>
        {saveNotice && (
          <div role="status" className="text-support text-muted-foreground">
            {saveNotice}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
