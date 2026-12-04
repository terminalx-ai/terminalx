import { describe, expect, it } from "vitest";
import {
  assignNodeMachineTarget,
  formatDagMachineTarget,
  getDagProgressSummary,
  getEffectiveNodeStatus,
  getPendingDecisionGates,
  getReadyNodes,
  isNodeSatisfied,
  resolveDecisionGate,
  updateDagNodeStatus,
  validateTaskDag,
  type TaskDag,
} from "./taskDag";

function buildReleaseDag(): TaskDag {
  return {
    id: "dag-phase-3",
    title: "Phase 3 Release Pipeline",
    nodes: [
      {
        id: "rpc",
        title: "Unified RPC Client",
        kind: "task",
        status: "done",
        dependsOn: [],
        assignedWorker: "p3-rpc",
        machineTarget: { kind: "local", hostId: "local" },
        estimatedDurationMs: 120_000,
      },
      {
        id: "visual",
        title: "Fiber Annotator",
        kind: "task",
        status: "done",
        dependsOn: [],
        assignedWorker: "p3-visual",
        machineTarget: { kind: "ssh", hostId: "gpu-box-1" },
        estimatedDurationMs: 180_000,
      },
      {
        id: "gate-security",
        title: "Security & Sandbox Review",
        kind: "decision_gate",
        status: "awaiting_approval",
        dependsOn: ["rpc", "visual"],
        machineTarget: { kind: "local", hostId: "coordinator" },
        estimatedDurationMs: 30_000,
        decisionGate: {
          prompt: "Approve artifact:// sandbox CSP and RPC auth scope before cloud deploy?",
          decision: "pending",
          requiredApprovers: ["coordinator"],
        },
      },
      {
        id: "deploy-vm",
        title: "Deploy Staging Cloud VM",
        kind: "task",
        status: "pending",
        dependsOn: ["gate-security"],
        assignedWorker: "p3-orchestration",
        machineTarget: { kind: "cloud-vm", hostId: "vm-us-east-42" },
        estimatedDurationMs: 90_000,
      },
      {
        id: "smoke",
        title: "Cross-Machine Smoke Suite",
        kind: "task",
        status: "pending",
        dependsOn: ["deploy-vm"],
        assignedWorker: "verifier",
        machineTarget: { kind: "ssh", hostId: "gpu-box-1" },
        estimatedDurationMs: 60_000,
      },
    ],
  };
}

describe("taskDag (PRO-616)", () => {
  it("computes deterministic topological order and dependency tiers for a valid DAG", () => {
    const result = validateTaskDag(buildReleaseDag());
    expect(result.valid).toBe(true);
    expect(result.cyclePath).toBeNull();
    expect(result.issues).toEqual([]);
    expect(result.tiers).toEqual([
      ["rpc", "visual"],
      ["gate-security"],
      ["deploy-vm"],
      ["smoke"],
    ]);
    expect(result.topologicalOrder).toEqual(["rpc", "visual", "gate-security", "deploy-vm", "smoke"]);
  });

  it("detects dependency cycles with an explicit cycle path and structural errors", () => {
    const cyclicDag: TaskDag = {
      id: "dag-cycle",
      title: "Broken Cycle",
      nodes: [
        {
          id: "a",
          title: "A",
          kind: "task",
          status: "pending",
          dependsOn: ["c"],
          machineTarget: { kind: "local", hostId: "local" },
        },
        {
          id: "b",
          title: "B",
          kind: "task",
          status: "pending",
          dependsOn: ["a"],
          machineTarget: { kind: "local", hostId: "local" },
        },
        {
          id: "c",
          title: "C",
          kind: "task",
          status: "pending",
          dependsOn: ["b"],
          machineTarget: { kind: "local", hostId: "local" },
        },
      ],
    };

    const result = validateTaskDag(cyclicDag);
    expect(result.valid).toBe(false);
    expect(result.tiers).toEqual([]);
    expect(result.cyclePath).not.toBeNull();
    expect(result.cyclePath![0]).toBe(result.cyclePath![result.cyclePath!.length - 1]);
    expect(result.issues.some((i) => i.code === "cycle")).toBe(true);
    expect(getReadyNodes(cyclicDag)).toEqual([]);
  });

  it("detects missing dependencies, self-dependencies, duplicates, and missing gate metadata", () => {
    const broken: TaskDag = {
      id: "dag-broken",
      title: "Broken",
      nodes: [
        {
          id: "n1",
          title: "Self loop",
          kind: "task",
          status: "pending",
          dependsOn: ["n1", "ghost"],
          machineTarget: { kind: "local", hostId: "local" },
        },
        {
          id: "n1",
          title: "Duplicate",
          kind: "decision_gate",
          status: "pending",
          dependsOn: [],
          machineTarget: { kind: "local", hostId: "local" },
        },
      ],
    };

    const result = validateTaskDag(broken);
    expect(result.valid).toBe(false);
    const codes = result.issues.map((i) => i.code);
    expect(codes).toContain("duplicate_node");
    expect(codes).toContain("self_dependency");
    expect(codes).toContain("missing_dependency");
    expect(codes).toContain("missing_decision_gate");
  });

  it("holds downstream tasks until upstream decision_gate receives explicit approval", () => {
    const dag = buildReleaseDag();

    // Gate is pending: deploy-vm must NOT be ready yet, while gate-security is pending approval.
    expect(getReadyNodes(dag)).toEqual([]);
    expect(getPendingDecisionGates(dag).map((n) => n.id)).toEqual(["gate-security"]);

    // Approve gate -> deploy-vm unlocks immediately, smoke still waits on deploy-vm.
    const approved = resolveDecisionGate(dag, "gate-security", {
      decision: "approved",
      decidedBy: "coordinator",
      decidedAt: "2026-12-03T19:00:00Z",
      reason: "CSP and scoped tokens verified",
    });

    const gateNode = approved.nodes.find((n) => n.id === "gate-security")!;
    expect(isNodeSatisfied(gateNode)).toBe(true);
    expect(getReadyNodes(approved).map((n) => n.id)).toEqual(["deploy-vm"]);
    expect(getPendingDecisionGates(approved)).toEqual([]);

    // Complete deploy-vm -> smoke becomes ready
    const afterDeploy = updateDagNodeStatus(approved, "deploy-vm", "done");
    expect(getReadyNodes(afterDeploy).map((n) => n.id)).toEqual(["smoke"]);
  });

  it("blocks downstream tasks when a decision_gate is rejected", () => {
    const rejected = resolveDecisionGate(buildReleaseDag(), "gate-security", {
      decision: "rejected",
      decidedBy: "coordinator",
      reason: "Needs sandbox hardening first",
    });

    expect(getReadyNodes(rejected)).toEqual([]);
    const deploy = rejected.nodes.find((n) => n.id === "deploy-vm")!;
    const smoke = rejected.nodes.find((n) => n.id === "smoke")!;
    expect(getEffectiveNodeStatus(rejected, deploy)).toBe("blocked");
    expect(getEffectiveNodeStatus(rejected, smoke)).toBe("blocked");
  });

  it("computes critical path, progress summary, and cross-machine target reassignment", () => {
    const dag = buildReleaseDag();
    const summary = getDagProgressSummary(dag);

    // visual (180s) > rpc (120s), so critical path is visual -> gate-security -> deploy-vm -> smoke
    expect(summary.criticalPathNodeIds).toEqual(["visual", "gate-security", "deploy-vm", "smoke"]);
    expect(summary.criticalPathDepth).toBe(4);
    expect(summary.criticalPathDurationMs).toBe(180_000 + 30_000 + 90_000 + 60_000);
    expect(summary.total).toBe(5);
    expect(summary.done).toBe(2);
    expect(summary.awaitingApproval).toBe(1);
    expect(summary.percentComplete).toBe(40);
    expect(summary.machineDistribution).toEqual({
      "local:local": 1,
      "ssh:gpu-box-1": 2,
      "local:coordinator": 1,
      "cloud-vm:vm-us-east-42": 1,
    });

    const reassigned = assignNodeMachineTarget(
      dag,
      "smoke",
      { kind: "cloud-vm", hostId: "vm-eu-west-2", label: "EU Staging VM" },
      "verifier-eu",
    );
    const updatedSmoke = reassigned.nodes.find((n) => n.id === "smoke")!;
    expect(updatedSmoke.assignedWorker).toBe("verifier-eu");
    expect(formatDagMachineTarget(updatedSmoke.machineTarget)).toBe("EU Staging VM");
  });
});
