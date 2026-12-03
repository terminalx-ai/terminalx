/**
 * Task DAG & Decision-Gate Orchestration Scheduler (PRO-616).
 *
 * Pure TypeScript directed acyclic graph engine providing:
 * - Topological sort, dependency tiering, and explicit cycle-path detection (`validateTaskDag`)
 * - Ready-frontier calculation (`getReadyNodes`) respecting upstream `done` dependencies
 *   AND explicit human/coordinator approval on `decision_gate` nodes
 * - Cross-machine worker target assignment (`local` / SSH host / Cloud VM host ID from Phase 1 fleet)
 * - Critical-path calculation and DAG progress summary
 */

export type DagNodeKind = "task" | "decision_gate";

export type DagNodeStatus =
  | "pending"
  | "ready"
  | "running"
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "done"
  | "failed"
  | "blocked"
  | "skipped";

export type DagMachineTargetKind = "local" | "ssh" | "cloud-vm";

/** Execution target aligned with TerminalX Phase 1 fleet host IDs. */
export interface DagMachineTarget {
  kind: DagMachineTargetKind;
  hostId: string;
  label?: string;
}

export type DecisionGateVerdict = "pending" | "approved" | "rejected";

export interface DecisionGate {
  prompt: string;
  decision: DecisionGateVerdict;
  requiredApprovers?: string[];
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
}

export interface DagNode {
  id: string;
  title: string;
  description?: string;
  kind: DagNodeKind;
  status: DagNodeStatus;
  dependsOn: string[];
  assignedWorker?: string;
  machineTarget: DagMachineTarget;
  /** Optional duration weight (ms) used for critical-path calculation (defaults to 1 unit). */
  estimatedDurationMs?: number;
  decisionGate?: DecisionGate;
}

export interface TaskDag {
  id: string;
  title: string;
  nodes: DagNode[];
}

export type DagValidationIssueCode =
  | "duplicate_node"
  | "missing_dependency"
  | "self_dependency"
  | "cycle"
  | "missing_decision_gate";

export interface DagValidationIssue {
  code: DagValidationIssueCode;
  message: string;
  nodeIds: string[];
}

export interface DagValidationResult {
  valid: boolean;
  /** Deterministic topological ordering of node IDs (empty if a cycle or structural error prevents full ordering). */
  topologicalOrder: string[];
  /** Parallelizable dependency tiers: tier 0 has no upstream dependencies; tier k depends only on tiers < k. */
  tiers: string[][];
  /** Explicit cycle path (e.g. `["a", "b", "c", "a"]`) when a cycle is detected, otherwise `null`. */
  cyclePath: string[] | null;
  issues: DagValidationIssue[];
}

export interface DagProgressSummary {
  total: number;
  done: number;
  running: number;
  ready: number;
  awaitingApproval: number;
  blocked: number;
  failed: number;
  rejected: number;
  pending: number;
  percentComplete: number;
  criticalPathNodeIds: string[];
  criticalPathDepth: number;
  criticalPathDurationMs: number;
  machineDistribution: Record<string, number>;
}

/**
 * Whether an upstream dependency node is satisfied so downstream dependents may proceed.
 *
 * - For `"task"` nodes: satisfied when `status === "done"` or `"skipped"`.
 * - For `"decision_gate"` nodes: requires explicit `"approved"` verdict on `decisionGate`
 *   (and status `"approved"` or `"done"`). A pending or rejected gate NEVER unlocks downstream work.
 */
export function isNodeSatisfied(node: DagNode): boolean {
  if (node.kind === "decision_gate") {
    return (
      node.decisionGate?.decision === "approved" &&
      (node.status === "approved" || node.status === "done")
    );
  }
  return node.status === "done" || node.status === "skipped";
}

/** Whether a node has permanently halted downstream dependents until repaired/reopened. */
export function isNodeBlockingDownstream(node: DagNode): boolean {
  if (node.kind === "decision_gate" && node.decisionGate?.decision === "rejected") {
    return true;
  }
  return node.status === "failed" || node.status === "rejected" || node.status === "blocked";
}

/**
 * Validate a `TaskDag` for structural integrity, compute Kahn topological tiers,
 * and detect cycles with an explicit `cyclePath`.
 */
export function validateTaskDag(dag: TaskDag): DagValidationResult {
  const issues: DagValidationIssue[] = [];
  const nodeById = new Map<string, DagNode>();
  const duplicateIds = new Set<string>();

  for (const node of dag.nodes) {
    if (nodeById.has(node.id)) {
      duplicateIds.add(node.id);
    } else {
      nodeById.set(node.id, node);
    }
    if (node.kind === "decision_gate" && !node.decisionGate) {
      issues.push({
        code: "missing_decision_gate",
        message: `Decision gate node "${node.id}" is missing decisionGate metadata.`,
        nodeIds: [node.id],
      });
    }
  }

  for (const dup of duplicateIds) {
    issues.push({
      code: "duplicate_node",
      message: `Duplicate node ID "${dup}" in DAG "${dag.id}".`,
      nodeIds: [dup],
    });
  }

  const dependents = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodeById.values()) {
    dependents.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const node of nodeById.values()) {
    const seenDeps = new Set<string>();
    for (const depId of node.dependsOn) {
      if (depId === node.id) {
        issues.push({
          code: "self_dependency",
          message: `Node "${node.id}" cannot depend on itself.`,
          nodeIds: [node.id],
        });
        continue;
      }
      if (!nodeById.has(depId)) {
        issues.push({
          code: "missing_dependency",
          message: `Node "${node.id}" depends on unknown node "${depId}".`,
          nodeIds: [node.id, depId],
        });
        continue;
      }
      if (seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      dependents.get(depId)!.push(node.id);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  // Kahn's algorithm grouped into topological dependency tiers.
  // Preserve input order within each tier for deterministic UI rendering.
  const orderIndex = new Map<string, number>();
  dag.nodes.forEach((node, idx) => {
    if (!orderIndex.has(node.id)) orderIndex.set(node.id, idx);
  });
  const byInputOrder = (a: string, b: string) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);

  let frontier = [...nodeById.keys()]
    .filter((id) => (inDegree.get(id) ?? 0) === 0)
    .sort(byInputOrder);

  const topologicalOrder: string[] = [];
  const tiers: string[][] = [];

  while (frontier.length > 0) {
    tiers.push(frontier);
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      topologicalOrder.push(id);
      for (const child of dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 0) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) {
          nextFrontier.push(child);
        }
      }
    }
    frontier = nextFrontier.sort(byInputOrder);
  }

  let cyclePath: string[] | null = null;
  if (topologicalOrder.length < nodeById.size) {
    cyclePath = findCyclePath(nodeById, dependents);
    issues.push({
      code: "cycle",
      message: cyclePath
        ? `Dependency cycle detected: ${cyclePath.join(" -> ")}.`
        : "Dependency cycle detected in task DAG.",
      nodeIds: cyclePath ? [...new Set(cyclePath)] : [...nodeById.keys()].filter((id) => !topologicalOrder.includes(id)),
    });
  }

  return {
    valid: issues.length === 0,
    topologicalOrder: cyclePath ? [] : topologicalOrder,
    tiers: cyclePath ? [] : tiers,
    cyclePath,
    issues,
  };
}

function findCyclePath(
  nodeById: Map<string, DagNode>,
  dependents: Map<string, string[]>,
): string[] | null {
  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=visited
  const stack: string[] = [];

  const dfs = (id: string): string[] | null => {
    color.set(id, 1);
    stack.push(id);
    for (const next of dependents.get(id) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) {
        const startIdx = stack.indexOf(next);
        return [...stack.slice(startIdx), next];
      }
      if (state === 0) {
        const found = dfs(next);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };

  for (const id of nodeById.keys()) {
    if ((color.get(id) ?? 0) === 0) {
      const found = dfs(id);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Compute whether every upstream dependency of `node` is satisfied,
 * and whether any upstream dependency is blocking (failed/rejected/blocked).
 */
export function inspectUpstreamDependencies(
  dag: TaskDag,
  node: DagNode,
): { allSatisfied: boolean; blockedBy: string[]; waitingOn: string[] } {
  const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));
  const blockedBy: string[] = [];
  const waitingOn: string[] = [];

  for (const depId of node.dependsOn) {
    const dep = nodeById.get(depId);
    if (!dep) {
      blockedBy.push(depId);
      continue;
    }
    if (isNodeSatisfied(dep)) continue;
    if (isNodeBlockingDownstream(dep)) {
      blockedBy.push(dep.id);
    } else {
      waitingOn.push(dep.id);
    }
  }

  return {
    allSatisfied: blockedBy.length === 0 && waitingOn.length === 0,
    blockedBy,
    waitingOn,
  };
}

/**
 * Compute the effective runtime status of a node taking upstream dependencies and
 * decision-gate state into account without mutating the DAG.
 */
export function getEffectiveNodeStatus(dag: TaskDag, node: DagNode): DagNodeStatus {
  if (node.kind === "decision_gate") {
    const verdict = node.decisionGate?.decision ?? "pending";
    if (verdict === "approved") return "approved";
    if (verdict === "rejected" || node.status === "rejected") return "rejected";
    const upstream = inspectUpstreamDependencies(dag, node);
    if (upstream.blockedBy.length > 0) return "blocked";
    if (upstream.allSatisfied) return "awaiting_approval";
    return "pending";
  }

  if (
    node.status === "running" ||
    node.status === "done" ||
    node.status === "failed" ||
    node.status === "skipped"
  ) {
    return node.status;
  }

  const upstream = inspectUpstreamDependencies(dag, node);
  if (upstream.blockedBy.length > 0) return "blocked";
  if (upstream.allSatisfied) return "ready";
  return "pending";
}

/**
 * Return the ready frontier of runnable `task` nodes:
 * - DAG must be acyclic/valid
 * - Node is a `"task"` in `"pending"` or `"ready"` state
 * - Every upstream `"task"` is `"done"` (or `"skipped"`)
 * - Every upstream `"decision_gate"` has explicit human/coordinator `"approved"` verdict
 */
export function getReadyNodes(dag: TaskDag): DagNode[] {
  const validation = validateTaskDag(dag);
  if (!validation.valid) return [];

  const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));
  const ready: DagNode[] = [];

  for (const id of validation.topologicalOrder) {
    const node = nodeById.get(id);
    if (!node || node.kind !== "task") continue;
    if (node.status !== "pending" && node.status !== "ready") continue;
    const upstream = inspectUpstreamDependencies(dag, node);
    if (upstream.allSatisfied) {
      ready.push(node);
    }
  }

  return ready;
}

/**
 * Return `decision_gate` nodes whose upstream dependencies are all satisfied
 * and are currently awaiting explicit human/coordinator Approve or Reject.
 */
export function getPendingDecisionGates(dag: TaskDag): DagNode[] {
  const validation = validateTaskDag(dag);
  if (!validation.valid) return [];

  const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));
  const gates: DagNode[] = [];

  for (const id of validation.topologicalOrder) {
    const node = nodeById.get(id);
    if (!node || node.kind !== "decision_gate") continue;
    if (node.decisionGate?.decision !== "pending") continue;
    const upstream = inspectUpstreamDependencies(dag, node);
    if (upstream.allSatisfied) {
      gates.push(node);
    }
  }

  return gates;
}

export interface DecisionGateResolution {
  decision: "approved" | "rejected";
  decidedBy: string;
  decidedAt?: string;
  reason?: string;
}

/**
 * Immutably resolve a `decision_gate` node (`approved` or `rejected`) and refresh
 * downstream node statuses (`ready` / `blocked` / `awaiting_approval`).
 */
export function resolveDecisionGate(
  dag: TaskDag,
  nodeId: string,
  resolution: DecisionGateResolution,
): TaskDag {
  const decidedAt = resolution.decidedAt ?? new Date().toISOString();
  const updatedNodes = dag.nodes.map((node) => {
    if (node.id !== nodeId || node.kind !== "decision_gate") return node;
    const existingGate: DecisionGate = node.decisionGate ?? {
      prompt: node.title,
      decision: "pending",
    };
    return {
      ...node,
      status: resolution.decision as DagNodeStatus,
      decisionGate: {
        ...existingGate,
        decision: resolution.decision,
        decidedBy: resolution.decidedBy,
        decidedAt,
        ...(resolution.reason !== undefined ? { reason: resolution.reason } : {}),
      },
    };
  });

  const nextDag: TaskDag = { ...dag, nodes: updatedNodes };
  return syncDerivedDagStatuses(nextDag);
}

/** Update a node's execution status and propagate derived ready/blocked states downstream. */
export function updateDagNodeStatus(dag: TaskDag, nodeId: string, status: DagNodeStatus): TaskDag {
  const nextDag: TaskDag = {
    ...dag,
    nodes: dag.nodes.map((node) => (node.id === nodeId ? { ...node, status } : node)),
  };
  return syncDerivedDagStatuses(nextDag);
}

/** Assign or reassign a node's cross-machine target (`local` / SSH / Cloud VM host ID) and optional worker. */
export function assignNodeMachineTarget(
  dag: TaskDag,
  nodeId: string,
  machineTarget: DagMachineTarget,
  assignedWorker?: string,
): TaskDag {
  return {
    ...dag,
    nodes: dag.nodes.map((node) => {
      if (node.id !== nodeId) return node;
      return {
        ...node,
        machineTarget,
        ...(assignedWorker !== undefined ? { assignedWorker } : {}),
      };
    }),
  };
}

/** Propagate derived statuses (`ready`, `awaiting_approval`, `blocked`, `pending`) in topological order. */
export function syncDerivedDagStatuses(dag: TaskDag): TaskDag {
  const validation = validateTaskDag(dag);
  if (!validation.valid) return dag;

  const nodeMap = new Map(dag.nodes.map((n) => [n.id, { ...n }]));
  for (const id of validation.topologicalOrder) {
    const node = nodeMap.get(id);
    if (!node) continue;
    const tempDag: TaskDag = { ...dag, nodes: [...nodeMap.values()] };
    const effective = getEffectiveNodeStatus(tempDag, node);
    if (
      node.status === "pending" ||
      node.status === "ready" ||
      node.status === "blocked" ||
      node.status === "awaiting_approval"
    ) {
      node.status = effective;
    }
  }

  return {
    ...dag,
    nodes: dag.nodes.map((orig) => nodeMap.get(orig.id) ?? orig),
  };
}

/** Format a cross-machine target badge string (`local`, `ssh:<host>`, `vm:<host>`). */
export function formatDagMachineTarget(target: DagMachineTarget): string {
  if (target.label?.trim()) return target.label.trim();
  if (target.kind === "local") return target.hostId || "local";
  if (target.kind === "ssh") return `ssh:${target.hostId}`;
  return `vm:${target.hostId}`;
}

/** Compute critical path, completion percentage, status counts, and machine distribution. */
export function getDagProgressSummary(dag: TaskDag): DagProgressSummary {
  const validation = validateTaskDag(dag);
  const summary: DagProgressSummary = {
    total: dag.nodes.length,
    done: 0,
    running: 0,
    ready: 0,
    awaitingApproval: 0,
    blocked: 0,
    failed: 0,
    rejected: 0,
    pending: 0,
    percentComplete: 0,
    criticalPathNodeIds: [],
    criticalPathDepth: 0,
    criticalPathDurationMs: 0,
    machineDistribution: {},
  };

  for (const node of dag.nodes) {
    const effective = getEffectiveNodeStatus(dag, node);
    if (effective === "done" || effective === "approved" || effective === "skipped") {
      summary.done += 1;
    } else if (effective === "running") {
      summary.running += 1;
    } else if (effective === "ready") {
      summary.ready += 1;
    } else if (effective === "awaiting_approval") {
      summary.awaitingApproval += 1;
    } else if (effective === "blocked") {
      summary.blocked += 1;
    } else if (effective === "failed") {
      summary.failed += 1;
    } else if (effective === "rejected") {
      summary.rejected += 1;
    } else {
      summary.pending += 1;
    }

    const machineKey = `${node.machineTarget.kind}:${node.machineTarget.hostId}`;
    summary.machineDistribution[machineKey] = (summary.machineDistribution[machineKey] ?? 0) + 1;
  }

  summary.percentComplete =
    summary.total === 0 ? 100 : Math.round((summary.done / summary.total) * 100);

  if (validation.valid && validation.topologicalOrder.length > 0) {
    const nodeById = new Map(dag.nodes.map((n) => [n.id, n]));
    const bestDuration = new Map<string, number>();
    const bestDepth = new Map<string, number>();
    const prevNode = new Map<string, string | null>();

    let bestEnd: string | null = null;
    let maxDur = -1;
    let maxDepth = -1;

    for (const id of validation.topologicalOrder) {
      const node = nodeById.get(id)!;
      const weight =
        typeof node.estimatedDurationMs === "number" && node.estimatedDurationMs > 0
          ? node.estimatedDurationMs
          : 1;

      let bestParentDur = 0;
      let bestParentDepth = 0;
      let bestParent: string | null = null;

      for (const depId of node.dependsOn) {
        const depDur = bestDuration.get(depId) ?? 0;
        const depDepth = bestDepth.get(depId) ?? 0;
        if (depDur > bestParentDur || (depDur === bestParentDur && depDepth > bestParentDepth)) {
          bestParentDur = depDur;
          bestParentDepth = depDepth;
          bestParent = depId;
        }
      }

      const totalDur = bestParentDur + weight;
      const totalDepth = bestParentDepth + 1;
      bestDuration.set(id, totalDur);
      bestDepth.set(id, totalDepth);
      prevNode.set(id, bestParent);

      if (totalDur > maxDur || (totalDur === maxDur && totalDepth > maxDepth)) {
        maxDur = totalDur;
        maxDepth = totalDepth;
        bestEnd = id;
      }
    }

    const path: string[] = [];
    let cursor = bestEnd;
    while (cursor) {
      path.push(cursor);
      cursor = prevNode.get(cursor) ?? null;
    }
    path.reverse();

    summary.criticalPathNodeIds = path;
    summary.criticalPathDepth = path.length;
    summary.criticalPathDurationMs = maxDur > 0 ? maxDur : 0;
  }

  return summary;
}
