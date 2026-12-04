/**
 * Interactive Task DAG & Decision-Gate Orchestration Dock (PRO-616).
 *
 * Renders:
 * - Topological dependency tiers (`Tier 1`, `Tier 2`, …) with critical-path highlighting
 * - Live node status badges, upstream dependency links, and Phase 1 fleet machine-target badges
 * - Inline Approve / Reject decision-gate controls for actionable gates
 * - Validation & cycle-detection alert banner when graph constraints are violated
 */
import { useMemo, useState } from "react";
import {
  Check,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Cloud,
  GitBranch,
  Laptop,
  LoaderCircle,
  Play,
  Server,
  ShieldAlert,
  ShieldCheck,
  X,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/cn";
import {
  formatDagMachineTarget,
  getDagProgressSummary,
  getEffectiveNodeStatus,
  getPendingDecisionGates,
  getReadyNodes,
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
  { label: string; icon: typeof CircleCheck; badgeClass: string; spin?: boolean }
> = {
  pending: {
    label: "Pending",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-muted-foreground",
  },
  ready: {
    label: "Ready",
    icon: Play,
    badgeClass: "border-info/40 bg-info/10 text-info",
  },
  running: {
    label: "Running",
    icon: LoaderCircle,
    badgeClass: "border-accent/40 bg-accent/10 text-accent",
    spin: true,
  },
  awaiting_approval: {
    label: "Awaiting Approval",
    icon: ShieldAlert,
    badgeClass: "border-warning/40 bg-warning/15 text-warning",
  },
  approved: {
    label: "Approved",
    icon: ShieldCheck,
    badgeClass: "border-add/40 bg-add/10 text-add",
  },
  rejected: {
    label: "Rejected",
    icon: CircleX,
    badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  done: {
    label: "Done",
    icon: CircleCheck,
    badgeClass: "border-add/40 bg-add/10 text-add",
  },
  failed: {
    label: "Failed",
    icon: CircleX,
    badgeClass: "border-destructive/40 bg-destructive/10 text-destructive",
  },
  blocked: {
    label: "Blocked",
    icon: CircleAlert,
    badgeClass: "border-destructive/30 bg-destructive/10 text-destructive",
  },
  skipped: {
    label: "Skipped",
    icon: CircleDashed,
    badgeClass: "border-hairline bg-well text-faint",
  },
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
  const [machineFilter, setMachineFilter] = useState<DagMachineTargetKind | "all">("all");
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
        "flex flex-col overflow-hidden rounded-xl border border-hairline bg-background text-foreground",
        className,
      )}
    >
      {/* Header & Progress Overview */}
      <header className="flex flex-wrap items-center gap-2 border-b border-hairline bg-veil-raised/60 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch aria-hidden className="size-4 shrink-0 text-accent" />
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-foreground">{dag.title}</h2>
            <p className="text-2xs text-muted-foreground" data-testid="dag-progress-text">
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
          <Chip className="border-info/30 bg-info/10 text-info">{summary.ready} ready</Chip>
          {summary.running > 0 && (
            <Chip className="border-accent/30 bg-accent/10 text-accent">
              {summary.running} running
            </Chip>
          )}
          {summary.awaitingApproval > 0 && (
            <Chip className="border-warning/40 bg-warning/15 text-warning">
              {summary.awaitingApproval} {summary.awaitingApproval === 1 ? "gate" : "gates"} waiting
            </Chip>
          )}
          {summary.blocked > 0 && (
            <Chip className="border-destructive/30 bg-destructive/10 text-destructive">
              {summary.blocked} blocked
            </Chip>
          )}
        </div>

        {/* Machine target filter */}
        <div className="ml-auto flex items-center gap-1" role="group" aria-label="Filter by machine target">
          {(["all", "local", "ssh", "cloud-vm"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              data-testid={`dag-machine-filter-${kind}`}
              aria-pressed={machineFilter === kind}
              onClick={() => setMachineFilter(kind)}
              className={cn(
                "rounded-md border px-2 py-0.5 text-2xs font-medium transition-colors",
                machineFilter === kind
                  ? "border-accent bg-accent/15 text-accent"
                  : "border-hairline bg-well text-muted-foreground hover:text-foreground",
              )}
            >
              {kind === "all"
                ? "All hosts"
                : kind === "local"
                  ? "Local"
                  : kind === "ssh"
                    ? "SSH"
                    : "Cloud VM"}
            </button>
          ))}
        </div>
      </header>

      {/* Progress Bar */}
      <div className="h-1 w-full bg-well" aria-hidden>
        <div
          className="h-full bg-accent transition-all"
          style={{ width: `${summary.percentComplete}%` }}
        />
      </div>

      {/* Validation / Cycle Error Banner */}
      {!validation.valid && (
        <div
          role="alert"
          data-testid="dag-validation-alert"
          className="flex flex-col gap-1 border-b border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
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
      <div className="flex gap-3 overflow-x-auto p-3.5" data-testid="dag-tiers-container">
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

          return (
            <div
              key={tierIndex}
              data-testid={`dag-tier-${tierIndex}`}
              className="flex min-w-64 max-w-80 shrink-0 flex-col gap-2 rounded-lg border border-hairline bg-well/30 p-2.5"
            >
              <div className="flex items-center justify-between border-b border-hairline pb-1.5">
                <span className="text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Tier {tierIndex + 1}
                </span>
                <span className="text-3xs text-faint">
                  {filteredNodes.length} {filteredNodes.length === 1 ? "node" : "nodes"}
                </span>
              </div>

              {filteredNodes.map((node) => {
                const effectiveStatus = getEffectiveNodeStatus(dag, node);
                const statusMeta = NODE_STATUS_STYLE[effectiveStatus];
                const StatusIcon = statusMeta.icon;
                const isReady = readyIds.has(node.id);
                const isActionableGate = actionableGateIds.has(node.id);
                const onCriticalPath = criticalPathSet.has(node.id);

                return (
                  <article
                    key={node.id}
                    data-testid={`dag-node-${node.id}`}
                    data-node-status={effectiveStatus}
                    data-node-kind={node.kind}
                    className={cn(
                      "flex flex-col gap-2 rounded-lg border bg-background p-2.5 transition-colors",
                      isActionableGate
                        ? "border-warning/60 shadow-surface"
                        : onCriticalPath
                          ? "border-accent/40"
                          : "border-hairline",
                    )}
                  >
                    {/* Title & Status */}
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => onSelectNode?.(node)}
                        className="min-w-0 text-left text-xs font-semibold text-foreground hover:text-accent"
                      >
                        {node.title}
                      </button>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-3xs font-medium",
                          statusMeta.badgeClass,
                        )}
                      >
                        <StatusIcon
                          aria-hidden
                          className={cn("size-2.5", statusMeta.spin && "animate-spin")}
                        />
                        {statusMeta.label}
                      </span>
                    </div>

                    {node.description && (
                      <p className="text-2xs text-muted-foreground">{node.description}</p>
                    )}

                    {/* Badges: Kind, Critical Path, Machine Target, Worker */}
                    <div className="flex flex-wrap items-center gap-1">
                      <span
                        className={cn(
                          "rounded border px-1.5 py-0.5 text-3xs font-medium",
                          node.kind === "decision_gate"
                            ? "border-warning/30 bg-warning/10 text-warning"
                            : "border-hairline bg-well text-muted-foreground",
                        )}
                      >
                        {node.kind === "decision_gate" ? "Decision Gate" : "Task"}
                      </span>

                      <span
                        data-testid={`dag-node-machine-${node.id}`}
                        className="inline-flex items-center gap-1 rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground"
                      >
                        <MachineTargetIcon kind={node.machineTarget.kind} className="size-2.5" />
                        {formatDagMachineTarget(node.machineTarget)}
                      </span>

                      {node.assignedWorker && (
                        <span className="rounded border border-hairline bg-well px-1.5 py-0.5 text-3xs text-foreground">
                          @{node.assignedWorker}
                        </span>
                      )}

                      {onCriticalPath && (
                        <span className="rounded border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-3xs font-medium text-accent">
                          Critical path
                        </span>
                      )}
                    </div>

                    {/* Upstream dependencies */}
                    {node.dependsOn.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 text-3xs text-faint">
                        <span>After:</span>
                        {node.dependsOn.map((depId) => {
                          const dep = nodeById.get(depId);
                          return (
                            <span
                              key={depId}
                              className="rounded bg-well px-1 py-0.5 font-mono text-muted-foreground"
                            >
                              {dep?.title ?? depId}
                            </span>
                          );
                        })}
                      </div>
                    )}

                    {/* Decision Gate Prompt & Approve/Reject Controls */}
                    {node.kind === "decision_gate" && node.decisionGate && (
                      <div className="rounded-md border border-hairline bg-well/50 p-2 text-2xs">
                        <p className="font-medium text-foreground">{node.decisionGate.prompt}</p>

                        {isActionableGate && (
                          <div className="mt-2 flex flex-col gap-1.5">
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
                              className="h-6 rounded border border-hairline bg-background px-2 text-2xs text-foreground placeholder:text-faint outline-none focus:border-ring"
                            />
                            <div className="flex items-center gap-1.5">
                              <Button
                                size="xs"
                                variant="accent"
                                data-testid={`dag-gate-approve-${node.id}`}
                                onClick={() => submitGateDecision(node.id, "approved")}
                              >
                                <Check aria-hidden />
                                Approve
                              </Button>
                              <Button
                                size="xs"
                                variant="destructive"
                                data-testid={`dag-gate-reject-${node.id}`}
                                onClick={() => submitGateDecision(node.id, "rejected")}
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
                            className="mt-1 text-3xs text-muted-foreground"
                          >
                            {node.decisionGate.decision === "approved" ? "Approved" : "Rejected"}
                            {node.decisionGate.decidedBy ? ` by @${node.decisionGate.decidedBy}` : ""}
                            {node.decisionGate.reason ? ` — ${node.decisionGate.reason}` : ""}
                          </p>
                        )}
                      </div>
                    )}

                    {/* Ready task quick-start button */}
                    {isReady && onStartNode && (
                      <div className="flex justify-end">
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
                <p className="py-3 text-center text-2xs text-faint">No nodes on this host filter.</p>
              )}
            </div>
          );
        })}

        {displayTiers.length === 0 && (
          <div className="w-full py-8 text-center text-xs text-muted-foreground">
            No tasks scheduled in this DAG.
          </div>
        )}
      </div>
    </section>
  );
}
