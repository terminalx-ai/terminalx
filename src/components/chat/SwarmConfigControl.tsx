import { useRef, useState } from "react";
import { Network } from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import {
  formatMachineTargetToken,
  resetSwarmStickyConfig,
  resolveEffectiveSwarmConfig,
  saveOrchestratorSwarmPatch,
  setSwarmStickyConfig,
  useCachedOrchestratorSettings,
  useSwarmStickyConfig,
  type SwarmConfigSource,
} from "@/lib/swarmConfig";
import { parseMachineTargetToken } from "@/lib/swarmCommand";
import { openSettingRow } from "@/lib/settingsLinks";
import type { SwarmTransportTarget, SwarmWorkspaceMode } from "@/lib/swarmClient";

const WORKSPACE_OPTIONS: readonly { value: SwarmWorkspaceMode; label: string }[] = [
  { value: "inherit", label: "Coordinator" },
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
  const global = useCachedOrchestratorSettings(open && !remote);
  const sticky = useSwarmStickyConfig(scopeKey);
  const resolved = resolveEffectiveSwarmConfig({
    global,
    projectPath,
    session: sticky,
  });

  const [coordDraft, setCoordDraft] = useState<string | null>(null);
  const [workerDraft, setWorkerDraft] = useState<string | null>(null);
  const [targetDraft, setTargetDraft] = useState<string | null>(null);
  const enableSwitchRef = useRef<HTMLButtonElement | null>(null);

  const hasSessionOverrides = Object.keys(sticky).length > 0;
  const compactWorkspace =
    resolved.workspaceMode === "branch"
      ? "branch"
      : resolved.workspaceMode === "share"
        ? "same checkout"
        : "coordinator";
  const summaryLabel = resolved.enabled
    ? narrow
      ? "Swarm"
      : `Swarm · ${resolved.workers ? `${resolved.workers}w` : "Auto"} · ${compactWorkspace}`
    : "Swarm";

  const commitCoord = () => {
    if (coordDraft === null) return;
    const trimmed = coordDraft.trim();
    setCoordDraft(null);
    setSwarmStickyConfig(scopeKey, { coordinatorModel: trimmed || null }, remoteTarget);
  };
  const commitWorker = () => {
    if (workerDraft === null) return;
    const trimmed = workerDraft.trim();
    setWorkerDraft(null);
    setSwarmStickyConfig(scopeKey, { workerModel: trimmed || null }, remoteTarget);
  };
  const commitTarget = () => {
    if (targetDraft === null) return;
    const trimmed = targetDraft.trim();
    setTargetDraft(null);
    setSwarmStickyConfig(
      scopeKey,
      {
        machineTarget: trimmed ? (parseMachineTargetToken(trimmed) ?? null) : null,
      },
      remoteTarget,
    );
  };

  const saveDefault = async (targetProject?: string | null) => {
    setSaving(true);
    setSaveNotice(null);
    const nextCoord = coordDraft !== null ? coordDraft.trim() || null : resolved.coordinatorModel;
    const nextWorker = workerDraft !== null ? workerDraft.trim() || null : resolved.workerModel;
    const nextTarget =
      targetDraft !== null
        ? targetDraft.trim()
          ? parseMachineTargetToken(targetDraft.trim()) ?? null
          : null
        : resolved.machineTarget;
    setCoordDraft(null);
    setWorkerDraft(null);
    setTargetDraft(null);
    const targetLayer: SwarmConfigSource = targetProject ? "project" : "global";
    try {
      const targetStr = formatMachineTargetToken(nextTarget) || null;
      await saveOrchestratorSwarmPatch({
        ...(targetProject ? { project: targetProject } : {}),
        swarmEnabledByDefault: resolved.enabled,
        ...(sticky.workers !== undefined || resolved.sources.workers === targetLayer
          ? { swarmDefaultWorkers: resolved.workers }
          : {}),
        ...(sticky.workspaceMode !== undefined || resolved.sources.workspaceMode === targetLayer
          ? { swarmWorkspaceMode: resolved.workspaceMode }
          : {}),
        ...(coordDraft !== null || sticky.coordinatorModel !== undefined || resolved.sources.coordinatorModel === targetLayer
          ? { swarmCoordinatorModel: nextCoord }
          : {}),
        ...(workerDraft !== null || sticky.workerModel !== undefined || resolved.sources.workerModel === targetLayer
          ? { swarmWorkerModel: nextWorker }
          : {}),
        ...(targetDraft !== null || sticky.machineTarget !== undefined || resolved.sources.machineTarget === targetLayer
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
    "h-7 rounded-md border border-hairline bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40";
  const inputClass =
    "h-7 w-full rounded-md border border-hairline bg-background px-2 font-mono text-xs text-foreground placeholder:text-faint outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setSaveNotice(null);
          setCoordDraft(null);
          setWorkerDraft(null);
          setTargetDraft(null);
        }
      }}
    >
      <WithTooltip label={resolved.enabled ? `Swarm mode active (${summaryLabel})` : "Configure persistent Swarm mode"}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={disabled}
            data-testid={testId}
            aria-pressed={resolved.enabled}
            className={cn(
              "h-7 max-w-[200px] gap-1.5 rounded-full px-2 text-xs font-medium transition-colors",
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
        label="Swarm settings"
        className="w-80 space-y-3 text-xs"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          enableSwitchRef.current?.focus();
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="font-medium text-foreground">Run consecutive tasks as Swarm</div>
            <div className="text-2xs text-muted-foreground">
              {enabledScopeCopy(resolved.enabled, resolved.sources.enabled)}
            </div>
          </div>
          <Switch
            ref={enableSwitchRef}
            size="sm"
            data-testid="swarm-config-enabled-switch"
            aria-label="Run consecutive tasks as Swarm"
            checked={resolved.enabled}
            onCheckedChange={(checked) => setSwarmStickyConfig(scopeKey, { enabled: checked }, remoteTarget)}
          />
        </div>

        {remote && (
          <div className="rounded-md border border-hairline bg-well px-2.5 py-1.5 text-2xs text-muted-foreground">
            Remote workspaces preserve your Swarm preferences locally; host Swarm execution runs on Local PC sessions.
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1">
            <span className="flex items-center justify-between text-2xs text-muted-foreground">
              <span>Workers</span>
              <span>{sourceBadge(resolved.sources.workers)}</span>
            </span>
            <select
              data-testid="swarm-config-workers"
              aria-label="Swarm workers"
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
            <span className="flex items-center justify-between text-2xs text-muted-foreground">
              <span>Workspace</span>
              <span>{sourceBadge(resolved.sources.workspaceMode)}</span>
            </span>
            <select
              data-testid="swarm-config-workspace"
              aria-label="Swarm worker workspace"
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

        <label className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>Coordinator model</span>
            <span>{sourceBadge(resolved.sources.coordinatorModel)}</span>
          </span>
          <input
            type="text"
            aria-label="Swarm coordinator model"
            placeholder="Inherit active tab"
            className={inputClass}
            value={coordDraft ?? resolved.coordinatorModel ?? ""}
            onChange={(e) => setCoordDraft(e.target.value)}
            onBlur={commitCoord}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>Worker model</span>
            <span>{sourceBadge(resolved.sources.workerModel)}</span>
          </span>
          <input
            type="text"
            aria-label="Swarm worker model"
            placeholder="Inherit coordinator"
            className={inputClass}
            value={workerDraft ?? resolved.workerModel ?? ""}
            onChange={(e) => setWorkerDraft(e.target.value)}
            onBlur={commitWorker}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="flex items-center justify-between text-2xs text-muted-foreground">
            <span>Machine target</span>
            <span>{sourceBadge(resolved.sources.machineTarget)}</span>
          </span>
          <input
            type="text"
            aria-label="Swarm machine target"
            placeholder="local (or ssh:host / cloud-vm:id)"
            className={inputClass}
            value={targetDraft ?? formatMachineTargetToken(resolved.machineTarget)}
            onChange={(e) => setTargetDraft(e.target.value)}
            onBlur={commitTarget}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
          />
        </label>

        <p className="text-2xs leading-snug text-muted-foreground">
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
          <div role="status" className="text-2xs text-muted-foreground">
            {saveNotice}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
