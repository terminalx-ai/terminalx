/**
 * Bridges classic orchestration `Run` data into Phase 3 `SwarmBoardState` and
 * `TaskDag` models so `RunView` can render live Swarm Board and Task DAG tabs
 * alongside the classic run table (PRO-616).
 */
import {
  extractMentions,
  normalizeHandle,
  type SwarmBoardState,
  type SwarmGoalThread,
  type SwarmMessage,
  type SwarmWorker,
  type SwarmWorkerState,
} from "@/lib/swarmBoard";
import type {
  DagNode,
  DagNodeStatus,
  DecisionGateVerdict,
  TaskDag,
} from "@/lib/taskDag";
import type { PieceState, Run, RunPiece } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

export const PLAN_APPROVAL_GATE_ID = "gate:plan-approval";

export function pieceGateId(pieceId: string): string {
  return `gate:piece:${pieceId}`;
}

function mapPieceStateToSwarmWorkerState(state: PieceState): SwarmWorkerState {
  switch (state) {
    case "running":
    case "verifying":
      return "working";
    case "queued":
      return "waiting";
    case "blocked":
    case "stalled":
    case "failed":
      return "blocked";
    case "done":
    case "skipped":
    case "lead":
      return "done";
    case "stopped":
      return "stopped";
  }
}

function mapPieceStateToDagStatus(state: PieceState): DagNodeStatus {
  switch (state) {
    case "queued":
      return "pending";
    case "running":
    case "verifying":
      return "running";
    case "done":
    case "lead":
      return "done";
    case "blocked":
    case "stalled":
      return "blocked";
    case "failed":
      return "failed";
    case "stopped":
    case "skipped":
      return "skipped";
  }
}

function toWorkerHandle(piece: RunPiece): string {
  const cleaned = normalizeHandle(piece.id).replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "worker";
}

/**
 * Project a classic orchestration `Run` into a `SwarmBoardState` so users can
 * inspect active workers, owned slices, and run activity in `SwarmBoardView`.
 */
export function runToSwarmBoardState(
  run: Run,
  lead: Pick<SessionEntry, "id" | "title" | "tabs">,
  extraMessages: readonly SwarmMessage[] = [],
): SwarmBoardState {
  const leadModel = lead.tabs[0]?.model || lead.tabs[0]?.harness || "lead";
  const leadState: SwarmWorkerState =
    run.state === "done"
      ? "done"
      : run.state === "stopped"
        ? "stopped"
        : run.state === "failed" || run.state === "needsYou"
          ? "blocked"
          : run.state === "running" || run.state === "verifying" || run.state === "merging"
            ? "working"
            : "waiting";

  const coordinatorWorker: SwarmWorker = {
    id: lead.id,
    name: "coordinator",
    model: leadModel,
    state: leadState,
    ownedSlice: run.goal,
    role: "Lead",
    machineTarget: { kind: "local", hostId: "local", label: "Local" },
    activeThreadId: run.id,
  };

  const pieceWorkers: SwarmWorker[] = run.pieces.map((piece) => ({
    id: piece.worker?.sessionId ?? piece.id,
    name: toWorkerHandle(piece),
    model: piece.model || piece.agent || "default",
    state: mapPieceStateToSwarmWorkerState(piece.state),
    ownedSlice: piece.owns.length > 0 ? piece.owns.join(", ") : piece.title,
    role: piece.kind ?? piece.agent,
    machineTarget: { kind: "local", hostId: "local", label: "Local" },
    activeThreadId: run.id,
  }));

  const threadStatus: SwarmGoalThread["status"] =
    run.state === "done"
      ? "completed"
      : run.state === "failed" || run.state === "needsYou"
        ? "blocked"
        : "active";

  const threads: SwarmGoalThread[] = [
    {
      id: run.id,
      title: run.goal,
      goal: run.goal,
      status: threadStatus,
      ownerWorker: "coordinator",
      createdAt: run.created,
    },
  ];

  const messages: SwarmMessage[] = [];
  let seq = 1;

  messages.push({
    seq: seq++,
    sender: "coordinator",
    text: `@all Orchestration plan ready: ${run.goal} (${run.pieces.length} ${run.pieces.length === 1 ? "piece" : "pieces"}).`,
    createdAt: run.created,
    threadId: run.id,
    mentions: ["all"],
  });

  for (const piece of run.pieces) {
    const handle = toWorkerHandle(piece);
    const reportLine =
      piece.note?.trim() ||
      piece.tries?.at(-1)?.detail?.trim() ||
      piece.tries?.at(-1)?.report?.result?.trim();
    if (!reportLine) continue;
    const isDone = piece.state === "done";
    const text = isDone
      ? `@coordinator [done] ${piece.title}: ${reportLine}`
      : `@coordinator ${piece.title} (${piece.state}): ${reportLine}`;
    messages.push({
      seq: seq++,
      sender: handle,
      text,
      createdAt: piece.tries?.at(-1)?.ended ?? piece.tries?.at(-1)?.started ?? run.created,
      threadId: run.id,
      mentions: extractMentions(text),
      isDone,
    });
  }

  for (const event of run.events ?? []) {
    const targetHandle = event.piece ? `@${normalizeHandle(event.piece)}` : "@all";
    const text = `${targetHandle} ${event.message}`;
    messages.push({
      seq: seq++,
      sender: "coordinator",
      text,
      createdAt: event.at,
      threadId: run.id,
      mentions: extractMentions(text),
    });
  }

  for (const extra of extraMessages) {
    messages.push({
      ...extra,
      seq: seq++,
      threadId: extra.threadId ?? run.id,
      mentions: extra.mentions ?? extractMentions(extra.text),
    });
  }

  return {
    swarmId: run.id,
    title: run.goal,
    workers: [coordinatorWorker, ...pieceWorkers],
    threads,
    messages,
    lastReadSeq: messages.length,
  };
}

export interface GateDecisionOverride {
  decision: DecisionGateVerdict;
  reason?: string;
  decidedAt?: string;
}

/**
 * Project an orchestration `Run`'s pieces and dependencies into a `TaskDag`
 * with explicit `decision_gate` nodes for pending plan approval or blocked
 * piece intervention.
 */
export function runToTaskDag(
  run: Run,
  gateOverrides: Readonly<Record<string, GateDecisionOverride>> = {},
): TaskDag {
  const nodes: DagNode[] = [];
  const hasPlanGate = run.state === "awaitingApproval" || Boolean(gateOverrides[PLAN_APPROVAL_GATE_ID]);

  if (hasPlanGate) {
    const override = gateOverrides[PLAN_APPROVAL_GATE_ID];
    const decision: DecisionGateVerdict =
      override?.decision ?? (run.state === "awaitingApproval" ? "pending" : "approved");
    const status: DagNodeStatus =
      decision === "approved"
        ? "approved"
        : decision === "rejected"
          ? "rejected"
          : "awaiting_approval";
    nodes.push({
      id: PLAN_APPROVAL_GATE_ID,
      title: "Approve orchestration plan",
      description: `Review ${run.pieces.length} ${run.pieces.length === 1 ? "piece" : "pieces"} before launching workers.`,
      kind: "decision_gate",
      status,
      dependsOn: [],
      assignedWorker: "coordinator",
      machineTarget: { kind: "local", hostId: "local", label: "Local" },
      decisionGate: {
        prompt: `Approve plan to start ${run.pieces.length} ${run.pieces.length === 1 ? "piece" : "pieces"} for "${run.goal}"`,
        decision,
        requiredApprovers: ["coordinator"],
        decidedBy: decision === "pending" ? undefined : "you",
        decidedAt: override?.decidedAt,
        reason: override?.reason,
      },
    });
  }

  const pieceIds = new Set(run.pieces.map((p) => p.id));

  for (const piece of run.pieces) {
    const validDeps = piece.dependsOn.filter((dep) => pieceIds.has(dep));
    const dependsOn =
      hasPlanGate && validDeps.length === 0 ? [PLAN_APPROVAL_GATE_ID] : validDeps;

    nodes.push({
      id: piece.id,
      title: piece.title,
      description: piece.brief?.goal || piece.owns.join(", ") || undefined,
      kind: "task",
      status: mapPieceStateToDagStatus(piece.state),
      dependsOn,
      assignedWorker: toWorkerHandle(piece),
      machineTarget: { kind: "local", hostId: "local", label: "Local" },
    });

    const pGateId = pieceGateId(piece.id);
    const pieceGateOverride = gateOverrides[pGateId];
    if (piece.state === "blocked" || pieceGateOverride) {
      const decision: DecisionGateVerdict = pieceGateOverride?.decision ?? "pending";
      const status: DagNodeStatus =
        decision === "approved"
          ? "approved"
          : decision === "rejected"
            ? "rejected"
            : "awaiting_approval";
      nodes.push({
        id: pGateId,
        title: `Decision gate: ${piece.title}`,
        description: piece.note || "Blocked piece requires coordinator decision.",
        kind: "decision_gate",
        status,
        dependsOn: validDeps,
        assignedWorker: "coordinator",
        machineTarget: { kind: "local", hostId: "local", label: "Local" },
        decisionGate: {
          prompt: `Approve to resolve "${piece.title}" in lead, or reject to send back.`,
          decision,
          requiredApprovers: ["coordinator"],
          decidedBy: decision === "pending" ? undefined : "you",
          decidedAt: pieceGateOverride?.decidedAt,
          reason: pieceGateOverride?.reason,
        },
      });
    }
  }

  return {
    id: run.id,
    title: run.goal,
    nodes,
  };
}
