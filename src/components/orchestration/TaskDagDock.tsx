/**
 * The tasks of a live team in the order they can run (PRO-616): a column a step, what each task waits for in words, and
 * the decisions only the person can make, answered on the task that waits for them.
 */
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice, StateWord, type Tone } from "@/components/ui/page";
import { cn } from "@/lib/cn";
import {
  getDagProgressSummary,
  getEffectiveNodeStatus,
  getPendingDecisionGates,
  getReadyNodes,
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

const NODE_STATE: Record<DagNodeStatus, { label: string; tone: Tone }> = {
  pending: { label: "Waiting", tone: "neutral" },
  ready: { label: "Can start", tone: "neutral" },
  running: { label: "Working", tone: "working" },
  awaiting_approval: { label: "Needs you", tone: "attention" },
  approved: { label: "Approved", tone: "done" },
  rejected: { label: "Rejected", tone: "failed" },
  done: { label: "Done", tone: "done" },
  failed: { label: "Failed", tone: "failed" },
  blocked: { label: "Held up", tone: "failed" },
  skipped: { label: "Skipped", tone: "neutral" },
};

const MACHINE_KINDS: readonly DagMachineTargetKind[] = ["local", "ssh", "cloud-vm"];
const MACHINE_KIND_LABEL: Record<DagMachineTargetKind, string> = { local: "This computer", ssh: "Machines", "cloud-vm": "Cloud VMs" };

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

  const taskCard = (node: DagNode) => {
    const status = getEffectiveNodeStatus(dag, node);
    const isGate = node.kind === "decision_gate";
    const isActionableGate = actionableGateIds.has(node.id);
    const onCriticalPath = criticalPathSet.has(node.id);
    const state = NODE_STATE[status];
    const icon = isActionableGate ? "actionable" : node.decisionGate?.decision === "approved" ? "approved" : node.decisionGate?.decision === "rejected" ? "rejected" : "pending";
    // A decision whose turn has not come asks nothing of the person yet.
    const later = isGate && !isActionableGate && node.decisionGate?.decision === "pending" && (status === "awaiting_approval" || status === "pending");
    const waitsFor = node.dependsOn.filter((id) => { const dep = nodeById.get(id); return !dep || !isNodeSatisfied(dep); });
    return (
      <article
        key={node.id} data-testid={`dag-node-${node.id}`} data-node-status={status} data-node-kind={node.kind} data-critical-path={onCriticalPath ? "true" : "false"}
        className={cn("tx-piece-card flex flex-col gap-1.5 rounded-xl px-3 py-2.5", highlightCriticalOnly && !onCriticalPath && "opacity-40")}
      >
        {onSelectNode
          ? <button type="button" onClick={() => onSelectNode(node)} className="min-w-0 rounded-sm text-start text-body font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">{node.title}</button>
          : <p className="min-w-0 break-words text-body font-medium text-foreground">{node.title}</p>}
        {node.description && <p className="line-clamp-2 text-support text-muted-foreground">{node.description}</p>}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-support text-muted-foreground">
          <StateWord tone={later ? "neutral" : state.tone} live={status === "running"}>{later ? "Asks you later" : state.label}</StateWord>
          {node.assignedWorker && <span>@{node.assignedWorker}</span>}
          {/* On this computer is where everything runs unless said. */}
          {node.machineTarget.kind !== "local" && <span data-testid={`dag-node-machine-${node.id}`}>{node.machineTarget.kind === "cloud-vm" ? "Cloud VM" : "Machine"} {node.machineTarget.label ?? node.machineTarget.hostId}</span>}
          {!!node.estimatedDurationMs && <span className="tabular-nums">about {formatDurationMs(node.estimatedDurationMs)}</span>}
        </div>
        {waitsFor.length > 0 && <p className="text-support text-muted-foreground" data-testid={`dag-node-after-${node.id}`}>After {waitsFor.map((id) => nodeById.get(id)?.title ?? id).join(", ")}</p>}
        {isGate && node.decisionGate && (
          <div className="mt-1 flex flex-col gap-2">
            <p data-testid={`dag-gate-icon-${node.id}`} data-gate-icon={icon} className="text-body text-foreground">{node.decisionGate.prompt}</p>
            {isActionableGate && <>
              <input
                type="text" value={gateReasons[node.id] ?? ""} onChange={(event) => setGateReasons((prev) => ({ ...prev, [node.id]: event.target.value }))}
                placeholder="Add a note, if you like" aria-label={`Note on ${node.title}`} data-testid={`dag-gate-reason-${node.id}`}
                className="tx-field h-7 rounded-[9px] bg-transparent px-2.5 text-body text-foreground outline-none placeholder:text-faint"
              />
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="accent" data-testid={`dag-gate-approve-${node.id}`} onClick={() => submitGateDecision(node.id, "approved")}>Approve</Button>
                <Button size="sm" variant="ghost" data-testid={`dag-gate-reject-${node.id}`} onClick={() => submitGateDecision(node.id, "rejected")}>Reject</Button>
              </div>
            </>}
            {node.decisionGate.decision !== "pending" && (
              <p data-testid={`dag-gate-verdict-${node.id}`} className="text-support text-muted-foreground">
                {node.decisionGate.decision === "approved" ? "Approved" : "Rejected"}{node.decisionGate.decidedBy ? ` by ${node.decisionGate.decidedBy === "you" ? "you" : `@${node.decisionGate.decidedBy}`}` : ""}{node.decisionGate.reason ? `: ${node.decisionGate.reason}` : ""}
              </p>
            )}
          </div>
        )}
        {readyIds.has(node.id) && onStartNode && <Button size="sm" variant="secondary" className="mt-1 self-start" data-testid={`dag-start-node-${node.id}`} onClick={() => onStartNode(node.id)}>Start</Button>}
      </article>
    );
  };

  const kinds = MACHINE_KINDS.filter((kind) => dag.nodes.some((node) => node.machineTarget.kind === kind));
  const facts = [
    `${summary.done} of ${summary.total} done`,
    summary.awaitingApproval > 0 ? `${summary.awaitingApproval} ${summary.awaitingApproval === 1 ? "waits" : "wait"} for your decision` : null,
    summary.blocked > 0 ? `${summary.blocked} held up` : null,
    summary.running > 0 ? `${summary.running} under way` : null,
    summary.ready > 0 ? `${summary.ready} can start` : null,
  ].filter(Boolean).join(", ");

  return (
    <section aria-label="Order of tasks" data-testid="task-dag-dock" className={cn("flex min-w-0 flex-col gap-3 text-foreground", className)}>
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-48 text-support text-muted-foreground tabular-nums" data-testid="dag-progress-text">
          {facts}.{summary.criticalPathDepth > 1 && ` The longest chain is ${summary.criticalPathDepth} steps${summary.criticalPathDurationMs > summary.criticalPathDepth ? `, about ${formatDurationMs(summary.criticalPathDurationMs)}` : ""}.`}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {summary.criticalPathDepth > 1 && (
            <Button size="sm" variant={highlightCriticalOnly ? "secondary" : "ghost"} data-testid="dag-critical-path-toggle" aria-pressed={highlightCriticalOnly} onClick={() => setHighlightCriticalOnly((prev) => !prev)}>
              Show the longest chain
            </Button>
          )}
          {/* Where tasks run is worth narrowing by only when they run in more than one place. */}
          {kinds.length > 1 && (
            <div className="flex items-center gap-1" role="group" aria-label="Show tasks that run on">
              {(["all", ...kinds] as const).map((kind) => (
                <Button key={kind} size="sm" variant={machineFilter === kind ? "secondary" : "ghost"} data-testid={`dag-machine-filter-${kind}`} aria-pressed={machineFilter === kind} onClick={() => setMachineFilter(kind)}>
                  {kind === "all" ? "All" : MACHINE_KIND_LABEL[kind]}
                </Button>
              ))}
            </div>
          )}
        </div>
      </header>

      {!validation.valid && (
        <div role="alert" data-testid="dag-validation-alert">
          <Notice tone="failed" title="These tasks cannot run in this order">
            <ul className="space-y-0.5">{validation.issues.map((issue, index) => <li key={`${issue.code}-${index}`}>{issue.message}</li>)}</ul>
          </Notice>
        </div>
      )}

      <div className="flex min-w-0 items-start gap-6 overflow-x-auto pb-2 scrollbar-thin" data-testid="dag-tiers-container">
        {displayTiers.map((tierIds, tierIndex) => {
          const nodes = tierIds.map((id) => nodeById.get(id)).filter((node): node is DagNode => !!node && (machineFilter === "all" || node.machineTarget.kind === machineFilter));
          if (nodes.length === 0) return null;
          return (
            <div key={tierIndex} data-testid={`dag-tier-${tierIndex}`} className="flex w-64 shrink-0 flex-col gap-2">
              <h3 className="flex h-6 items-center text-body font-medium text-muted-foreground">Step {tierIndex + 1}</h3>
              {nodes.map(taskCard)}
            </div>
          );
        })}
        {displayTiers.length === 0 && <p className="w-full py-10 text-center text-body text-muted-foreground">No tasks yet.</p>}
      </div>
    </section>
  );
}
