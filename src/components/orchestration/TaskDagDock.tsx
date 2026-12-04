/**
 * Interactive Task DAG & Decision-Gate Orchestration Dock (PRO-616).
 *
 * Renders:
 * - Topological dependency tiers (`Tier 1`, `Tier 2`, …) with clear tier framing and critical-path highlighting
 * - Live node status badges, upstream dependency links with live satisfaction cues, and fleet machine-target badges
 * - Prominent yet calm inline Approve / Reject decision-gate controls for actionable gates
 * - Validation & cycle-detection alert banner when graph constraints are violated
 */
import { useMemo, useState } from "react";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Cloud,
  GitBranch,
  Laptop,
  LoaderCircle,
  Play,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/cn";
import { useReducedMotion } from "@/lib/reducedMotion";
import {
  formatDagMachineTarget,
  getDagProgressSummary,
  getEffectiveNodeStatus,
  getPendingDecisionGates,
  getReadyNodes,
  isNodeBlockingDownstream,
  isNodeSatisfied,
  validateTaskDag,
  type DagMachineTargetKind,
  type DagNode,
  type DagNodeStatus,
  type TaskDag,
} from "@/lib/taskDag";

export interface TaskDagDockProps {
  dag: TaskDag;
  /** Called when the user approves an actionable `decision_gate` node. */
  onApproveGate?: (nodeId: string, reason?: string) => void;
  /** Called when the user rejects an actionable `decision_gate` node. */
  onRejectGate?: (nodeId: string, reason?: string) => void;
  /** Called when the user triggers execution of a ready task node. */
  onStartNode?: (nodeId: string) => void;
  /** Called when the user clicks a node card for inspection. */
  onSelectNode?: (node: DagNode) => void;
  className?: string;
}

const NODE_STATUS_STYLE: Record<
  DagNodeStatus,
  {
    label: string;
    icon: typeof CircleCheck;
    badgeClass: string;
    dotClass: string;
    spin?: boolean;
    pulse?: boolean;
  }
> = {
  pending: {
    label: "Pending",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-muted-foreground",
    dotClass: "bg-faint",
  },
  ready: {
    label: "Ready",
    icon: Play,
    badgeClass: "border-info/35 bg-info/10 text-info",
    dotClass: "bg-info",
  },
  running: {
    label: "Running",
    icon: LoaderCircle,
    badgeClass: "border-accent/35 bg-accent/10 text-accent",
    dotClass: "bg-accent",
    spin: true,
    pulse: true,
  },
  awaiting_approval: {
    label: "Awaiting Approval",
    icon: ShieldAlert,
    badgeClass: "border-warning/40 bg-warning/15 text-warning",
    dotClass: "bg-warning",
    pulse: true,
  },
  approved: {
    label: "Approved",
    icon: ShieldCheck,
    badgeClass: "border-add/35 bg-add/10 text-add",
    dotClass: "bg-add",
  },
  rejected: {
    label: "Rejected",
    icon: CircleX,
    badgeClass: "border-destructive/35 bg-destructive/10 text-destructive",
    dotClass: "bg-destructive",
  },
  done: {
    label: "Done",
    icon: CircleCheck,
    badgeClass: "border-add/35 bg-add/10 text-add",
    dotClass: "bg-add",
  },
  failed: {
    label: "Failed",
    icon: CircleX,
    badgeClass: "border-destructive/35 bg-destructive/10 text-destructive",
    dotClass: "bg-destructive",
  },
  blocked: {
    label: "Blocked",
    icon: CircleAlert,
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
    dotClass: "bg-destructive",
  },
  skipped: {
    label: "Skipped",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-faint",
    dotClass: "bg-faint",
  },
};

const MACHINE_BADGE_STYLE: Record<DagMachineTargetKind, string> = {
  local: "border-hairline bg-well/80 text-muted-foreground",
  ssh: "border-info/25 bg-info/10 text-info",
  "cloud-vm": "border-merged/30 bg-merged/10 text-merged",
};

function MachineTargetIcon({ kind, className }: { kind: DagMachineTargetKind; className?: string }) {
  if (kind === "cloud-vm") return <Cloud aria-hidden className={className} />;
  if (kind === "ssh") return <Server aria-hidden className={className} />;
  return <Laptop aria-hidden className={className} />;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function TaskDagDock({
  dag,
  onApproveGate,
  onRejectGate,
  onStartNode,
  onSelectNode,
  className,
}: TaskDagDockProps) {
  const reduced = useReducedMotion();
  const [machineFilter, setMachineFilter] = useState<DagMachineTargetKind | "all">("all");
  const [highlightCriticalOnly, setHighlightCriticalOnly] = useState(false);
  const [gateReasons, setGateReasons] = useState<Record<string, string>>({});

  const validation = useMemo(() => validateTaskDag(dag), [dag]);
  const summary = useMemo(() => getDagProgressSummary(dag), [dag]);
  const readyIds = useMemo(() => new Set(getReadyNodes(dag).map((n) => n.id)), [dag]);
  const actionableGateIds = useMemo(
    () => new Set(getPendingDecisionGates(dag).map((n) => n.id)),
    [dag],
  );
  const criticalPathSet = useMemo(
    () => new Set(summary.criticalPathNodeIds),
    [summary.criticalPathNodeIds],
  );

  const nodeById = useMemo(() => {
    const map = new Map<string, DagNode>();
    for (const node of dag.nodes) {
      map.set(node.id, node);
    }
    return map;
  }, [dag.nodes]);

  // Fall back to a single tier displaying raw nodes if the DAG has validation errors.
  const displayTiers = useMemo(() => {
    if (validation.tiers.length > 0) return validation.tiers;
    return dag.nodes.length > 0 ? [dag.nodes.map((n) => n.id)] : [];
  }, [validation.tiers, dag.nodes]);

  const progressBarTone =
    summary.blocked > 0 || summary.failed > 0 || summary.rejected > 0
      ? "bg-destructive"
      : summary.awaitingApproval > 0
        ? "bg-warning"
        : summary.percentComplete >= 100
          ? "bg-add"
          : "bg-accent";

  const submitGateDecision = (nodeId: string, decision: "approved" | "rejected") => {
    const reason = gateReasons[nodeId]?.trim() || undefined;
    if (decision === "approved") {
      onApproveGate?.(nodeId, reason);
    } else {
      onRejectGate?.(nodeId, reason);
    }
    setGateReasons((prev) => {
      if (!(nodeId in prev)) return prev;
      const next = { ...prev };
      delete next[nodeId];
      return next;
    });
  };

  return (
    <section
      aria-label="Task DAG orchestration dock"
      data-testid="task-dag-dock"
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-hairline bg-card text-foreground shadow-[inset_0_0_0_0.5px_var(--card-edge,var(--hairline))]",
        className,
      )}
    >
      {/* Header & Progress Overview */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-hairline bg-raised/70 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-card text-accent shadow-surface">
            <GitBranch aria-hidden className="size-3.5" />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold tracking-tight text-foreground">
              {dag.title}
            </h2>
            <p
              className="text-2xs tabular-nums text-muted-foreground"
              data-testid="dag-progress-text"
            >
              {summary.done}/{summary.total} complete ({summary.percentComplete}%)
              {summary.criticalPathDepth > 0 && (
                <>
                  {" "}
                  · Critical path: {summary.criticalPathDepth}{" "}
                  {summary.criticalPathDepth === 1 ? "step" : "steps"}
                  {summary.criticalPathDurationMs > summary.criticalPathDepth &&
                    ` (${formatDurationMs(summary.criticalPathDurationMs)})`}
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5" data-testid="dag-status-pills">
          <Chip className="border-info/30 bg-info/10 tabular-nums text-info">
            {summary.ready} ready
          </Chip>
          {summary.running > 0 && (
            <Chip className="border-accent/30 bg-accent/10 tabular-nums text-accent">
              <span
                aria-hidden
                className={cn("size-1.5 rounded-full bg-accent", !reduced && "animate-pulse-soft")}
              />
              {summary.running} running
            </Chip>
          )}
          {summary.awaitingApproval > 0 && (
            <Chip className="border-warning/40 bg-warning/15 tabular-nums text-warning">
              <span
                aria-hidden
                className={cn("size-1.5 rounded-full bg-warning", !reduced && "animate-pulse-soft")}
              />
              {summary.awaitingApproval} {summary.awaitingApproval === 1 ? "gate" : "gates"} waiting
            </Chip>
          )}
          {summary.blocked > 0 && (
            <Chip className="border-destructive/30 bg-destructive/10 tabular-nums text-destructive">
              {summary.blocked} blocked
            </Chip>
          )}
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {summary.criticalPathDepth > 0 && (
            <button
              type="button"
              data-testid="dag-critical-path-toggle"
              aria-pressed={highlightCriticalOnly}
              onClick={() => setHighlightCriticalOnly((prev) => !prev)}
              className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                highlightCriticalOnly
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-hairline bg-well text-muted-foreground hover:text-foreground",
              )}
            >
              <Sparkles aria-hidden className="size-3" />
              Critical path
            </button>
          )}

          {/* Segmented machine target filter */}
          <div
            className="inline-flex items-center gap-0.5 rounded-full border border-hairline bg-well p-0.5"
            role="group"
            aria-label="Filter by machine target"
          >
            {(["all", "local", "ssh", "cloud-vm"] as const).map((kind) => {
              const active = machineFilter === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  data-testid={`dag-machine-filter-${kind}`}
                  aria-pressed={active}
                  onClick={() => setMachineFilter(kind)}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    active
                      ? "bg-card text-foreground shadow-surface"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {kind !== "all" && <MachineTargetIcon kind={kind} className="size-2.5" />}
                  {kind === "all"
                    ? "All hosts"
                    : kind === "local"
                      ? "Local"
                      : kind === "ssh"
                        ? "SSH"
                        : "Cloud VM"}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* Progress Bar */}
      <div className="h-1.5 w-full bg-well" aria-hidden>
        <div
          className={cn("h-full transition-all duration-300", progressBarTone)}
          style={{ width: `${summary.percentComplete}%` }}
        />
      </div>

      {/* Validation / Cycle Error Banner */}
      {!validation.valid && (
        <div
          role="alert"
          data-testid="dag-validation-alert"
          className="flex flex-col gap-1 border-b border-destructive/30 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <CircleAlert aria-hidden className="size-3.5 shrink-0" />
            <span>Task DAG validation failed</span>
          </div>
          <ul className="list-disc space-y-0.5 pl-5 text-2xs">
            {validation.issues.map((issue, idx) => (
              <li key={`${issue.code}-${idx}`}>{issue.message}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Topological Dependency Tiers */}
      <div
        className="flex items-start gap-2.5 overflow-x-auto bg-background/60 p-4 scrollbar-thin"
        data-testid="dag-tiers-container"
      >
        {displayTiers.map((tierIds, tierIndex) => {
          const filteredNodes = tierIds
            .map((id) => nodeById.get(id))
            .filter((node): node is DagNode => {
              if (!node) return false;
              if (machineFilter !== "all" && node.machineTarget.kind !== machineFilter) {
                return false;
              }
              return true;
            });

          const tierDoneCount = filteredNodes.filter((node) => {
            const st = getEffectiveNodeStatus(dag, node);
            return st === "done" || st === "approved" || st === "skipped";
          }).length;
          const tierHasActionableGate = filteredNodes.some((node) => actionableGateIds.has(node.id));

          return (
            <div key={tierIndex} className="flex shrink-0 items-start gap-2.5">
              {tierIndex > 0 && (
                <div
                  aria-hidden
                  className="mt-8 flex shrink-0 items-center text-faint/70"
                >
                  <span className="h-px w-3 bg-hairline-strong" />
                  <span className="text-3xs">▸</span>
                </div>
              )}

              <div
                data-testid={`dag-tier-${tierIndex}`}
                className={cn(
                  "flex min-w-68 max-w-84 shrink-0 flex-col gap-2.5 rounded-xl border p-3",
                  tierHasActionableGate
                    ? "border-warning/35 bg-warning/[0.04]"
                    : "border-hairline bg-well/40",
                )}
              >
                <div className="flex items-center justify-between gap-2 border-b border-hairline/80 pb-2">
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex size-5 items-center justify-center rounded-md border border-hairline bg-card font-mono text-3xs font-semibold tabular-nums text-muted-foreground">
                      {String(tierIndex + 1).padStart(2, "0")}
                    </span>
                    <span className="text-2xs font-semibold uppercase tracking-wide text-foreground">
                      Tier {tierIndex + 1}
                    </span>
                    {tierHasActionableGate && (
                      <span className="rounded-full border border-warning/35 bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning">
                        Gate
                      </span>
                    )}
                  </div>
                  <span className="font-mono text-3xs tabular-nums text-faint">
                    {filteredNodes.length} {filteredNodes.length === 1 ? "node" : "nodes"}
                    {filteredNodes.length > 0 && ` · ${tierDoneCount}/${filteredNodes.length}`}
                  </span>
                </div>

                {filteredNodes.map((node) => {
                  const effectiveStatus = getEffectiveNodeStatus(dag, node);
                  const statusMeta = NODE_STATUS_STYLE[effectiveStatus];
                  const StatusIcon = statusMeta.icon;
                  const isReady = readyIds.has(node.id);
                  const isActionableGate = actionableGateIds.has(node.id);
                  const onCriticalPath = criticalPathSet.has(node.id);
                  const dimmed = highlightCriticalOnly && !onCriticalPath;

                  return (
                    <article
                      key={node.id}
                      data-testid={`dag-node-${node.id}`}
                      data-node-status={effectiveStatus}
                      data-node-kind={node.kind}
                      data-critical-path={onCriticalPath ? "true" : "false"}
                      className={cn(
                        "flex flex-col gap-2 rounded-lg border bg-card p-3 shadow-surface transition-all",
                        isActionableGate
                          ? "border-warning/60 ring-1 ring-warning/20 shadow-card"
                          : effectiveStatus === "blocked" ||
                              effectiveStatus === "failed" ||
                              effectiveStatus === "rejected"
                            ? "border-destructive/35"
                            : onCriticalPath
                              ? "border-accent/45"
                              : "border-hairline hover:border-hairline-strong",
                        dimmed && "opacity-45",
                      )}
                    >
                      {/* Title & Status */}
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectNode?.(node)}
                          className="min-w-0 text-left text-xs font-semibold leading-snug text-foreground transition-colors hover:text-accent"
                        >
                          {node.title}
                        </button>
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-3xs font-medium",
                            statusMeta.badgeClass,
                          )}
                        >
                          {statusMeta.pulse ? (
                            <span
                              aria-hidden
                              className={cn(
                                "size-1.5 rounded-full",
                                statusMeta.dotClass,
                                !reduced && "animate-pulse-soft",
                              )}
                            />
                          ) : (
                            <StatusIcon
                              aria-hidden
                              className={cn("size-2.5", statusMeta.spin && !reduced && "animate-spin")}
                            />
                          )}
                          {statusMeta.label}
                        </span>
                      </div>

                      {node.description && (
                        <p className="text-2xs leading-relaxed text-muted-foreground">
                          {node.description}
                        </p>
                      )}

                      {/* Badges: Kind, Critical Path, Machine Target, Worker, Duration */}
                      <div className="flex flex-wrap items-center gap-1">
                        <span
                          className={cn(
                            "rounded-md border px-1.5 py-0.5 text-3xs font-medium",
                            node.kind === "decision_gate"
                              ? "border-warning/35 bg-warning/10 text-warning"
                              : "border-hairline bg-well/80 text-muted-foreground",
                          )}
                        >
                          {node.kind === "decision_gate" ? "Decision Gate" : "Task"}
                        </span>

                        <span
                          data-testid={`dag-node-machine-${node.id}`}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-3xs",
                            MACHINE_BADGE_STYLE[node.machineTarget.kind],
                          )}
                        >
                          <MachineTargetIcon kind={node.machineTarget.kind} className="size-2.5 shrink-0" />
                          {formatDagMachineTarget(node.machineTarget)}
                        </span>

                        {node.assignedWorker && (
                          <span className="rounded-md border border-hairline bg-well/80 px-1.5 py-0.5 font-mono text-3xs text-foreground">
                            @{node.assignedWorker}
                          </span>
                        )}

                        {onCriticalPath && (
                          <span className="inline-flex items-center gap-1 rounded-md border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-3xs font-medium text-accent">
                            <Sparkles aria-hidden className="size-2.5" />
                            Critical path
                          </span>
                        )}

                        {typeof node.estimatedDurationMs === "number" &&
                          node.estimatedDurationMs > 0 && (
                            <span className="inline-flex items-center gap-0.5 rounded-md border border-hairline bg-well/70 px-1.5 py-0.5 font-mono text-3xs tabular-nums text-faint">
                              <Clock aria-hidden className="size-2.5" />
                              {formatDurationMs(node.estimatedDurationMs)}
                            </span>
                          )}
                      </div>

                      {/* Upstream dependencies with live satisfaction dots */}
                      {node.dependsOn.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 border-t border-hairline/70 pt-2 text-3xs text-faint">
                          <span>After:</span>
                          {node.dependsOn.map((depId) => {
                            const dep = nodeById.get(depId);
                            const depSatisfied = dep ? isNodeSatisfied(dep) : false;
                            const depBlocking = dep ? isNodeBlockingDownstream(dep) : true;
                            return (
                              <span
                                key={depId}
                                className="inline-flex items-center gap-1 rounded-md border border-hairline bg-well/80 px-1.5 py-0.5 font-mono text-muted-foreground"
                              >
                                <span
                                  aria-hidden
                                  className={cn(
                                    "size-1.5 rounded-full",
                                    depSatisfied
                                      ? "bg-add"
                                      : depBlocking
                                        ? "bg-destructive"
                                        : "bg-faint",
                                  )}
                                />
                                {dep?.title ?? depId}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      {/* Decision Gate Prompt & Approve/Reject Controls */}
                      {node.kind === "decision_gate" && node.decisionGate && (
                        <div
                          className={cn(
                            "rounded-lg border p-2.5 text-2xs",
                            isActionableGate
                              ? "border-warning/35 bg-warning/[0.06]"
                              : "border-hairline bg-well/50",
                          )}
                        >
                          <div className="flex items-start gap-1.5">
                            {isActionableGate ? (
                              <ShieldAlert
                                aria-hidden
                                data-testid={`dag-gate-icon-${node.id}`}
                                data-gate-icon="actionable"
                                className="mt-0.5 size-3.5 shrink-0 text-warning"
                              />
                            ) : node.decisionGate.decision === "approved" ? (
                              <ShieldCheck
                                aria-hidden
                                data-testid={`dag-gate-icon-${node.id}`}
                                data-gate-icon="approved"
                                className="mt-0.5 size-3.5 shrink-0 text-add"
                              />
                            ) : node.decisionGate.decision === "rejected" ? (
                              <CircleX
                                aria-hidden
                                data-testid={`dag-gate-icon-${node.id}`}
                                data-gate-icon="rejected"
                                className="mt-0.5 size-3.5 shrink-0 text-destructive"
                              />
                            ) : (
                              <ShieldAlert
                                aria-hidden
                                data-testid={`dag-gate-icon-${node.id}`}
                                data-gate-icon="pending"
                                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                              />
                            )}
                            <p className="font-medium leading-snug text-foreground">
                              {node.decisionGate.prompt}
                            </p>
                          </div>

                          {isActionableGate && (
                            <div className="mt-2.5 flex flex-col gap-2">
                              <input
                                type="text"
                                value={gateReasons[node.id] ?? ""}
                                onChange={(event) =>
                                  setGateReasons((prev) => ({
                                    ...prev,
                                    [node.id]: event.target.value,
                                  }))
                                }
                                placeholder="Optional decision note…"
                                aria-label={`Decision note for ${node.title}`}
                                data-testid={`dag-gate-reason-${node.id}`}
                                className="h-7 rounded-md border border-hairline bg-card px-2 text-2xs text-foreground placeholder:text-faint outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25"
                              />
                              <div className="grid grid-cols-2 gap-1.5">
                                <Button
                                  size="xs"
                                  variant="accent"
                                  data-testid={`dag-gate-approve-${node.id}`}
                                  onClick={() => submitGateDecision(node.id, "approved")}
                                  className="w-full"
                                >
                                  <Check aria-hidden />
                                  Approve
                                </Button>
                                <Button
                                  size="xs"
                                  variant="destructive"
                                  data-testid={`dag-gate-reject-${node.id}`}
                                  onClick={() => submitGateDecision(node.id, "rejected")}
                                  className="w-full"
                                >
                                  <X aria-hidden />
                                  Reject
                                </Button>
                              </div>
                            </div>
                          )}

                          {node.decisionGate.decision !== "pending" && (
                            <p
                              data-testid={`dag-gate-verdict-${node.id}`}
                              className="mt-1.5 pl-5 text-3xs text-muted-foreground"
                            >
                              {node.decisionGate.decision === "approved" ? "Approved" : "Rejected"}
                              {node.decisionGate.decidedBy
                                ? ` by @${node.decisionGate.decidedBy}`
                                : ""}
                              {node.decisionGate.reason ? ` — ${node.decisionGate.reason}` : ""}
                            </p>
                          )}
                        </div>
                      )}

                      {/* Ready task quick-start button */}
                      {isReady && onStartNode && (
                        <div className="flex justify-end border-t border-hairline/70 pt-2">
                          <Button
                            size="xs"
                            variant="outline"
                            data-testid={`dag-start-node-${node.id}`}
                            onClick={() => onStartNode(node.id)}
                          >
                            <Play aria-hidden />
                            Dispatch
                          </Button>
                        </div>
                      )}
                    </article>
                  );
                })}

                {filteredNodes.length === 0 && (
                  <p className="rounded-lg border border-dashed border-hairline py-4 text-center text-2xs text-faint">
                    No nodes on this host filter.
                  </p>
                )}
              </div>
            </div>
          );
        })}

        {displayTiers.length === 0 && (
          <div className="w-full rounded-xl border border-dashed border-hairline bg-card/50 py-10 text-center text-xs text-muted-foreground">
            No tasks scheduled in this DAG.
          </div>
        )}
      </div>
    </section>
  );
}
