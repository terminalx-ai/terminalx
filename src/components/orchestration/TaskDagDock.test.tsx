import "@testing-library/dom";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);
import { resolveDecisionGate, type TaskDag } from "@/lib/taskDag";
import { TaskDagDock } from "./TaskDagDock";

function makeDag(): TaskDag {
  return {
    id: "dag-1",
    title: "Phase 3 Fleet Rollout",
    nodes: [
      {
        id: "build",
        title: "Build Workspace",
        kind: "task",
        status: "done",
        dependsOn: [],
        assignedWorker: "p3-rpc",
        machineTarget: { kind: "local", hostId: "local" },
        estimatedDurationMs: 60_000,
      },
      {
        id: "gate-prod",
        title: "Production Approval Gate",
        kind: "decision_gate",
        status: "awaiting_approval",
        dependsOn: ["build"],
        machineTarget: { kind: "local", hostId: "coordinator" },
        decisionGate: {
          prompt: "Approve cloud rollout to vm-us-east-1?",
          decision: "pending",
        },
      },
      {
        id: "deploy",
        title: "Deploy Cloud VM",
        kind: "task",
        status: "pending",
        dependsOn: ["gate-prod"],
        assignedWorker: "p3-orchestration",
        machineTarget: { kind: "cloud-vm", hostId: "vm-us-east-1" },
        estimatedDurationMs: 120_000,
      },
      {
        id: "bench",
        title: "SSH Benchmark",
        kind: "task",
        status: "pending",
        dependsOn: ["deploy"],
        assignedWorker: "verifier",
        machineTarget: { kind: "ssh", hostId: "gpu-box-1" },
        estimatedDurationMs: 90_000,
      },
    ],
  };
}

afterEach(() => {
  cleanup();
});

describe("TaskDagDock (PRO-616)", () => {
  it("puts tasks in the steps they can run in, names where each runs, and takes the decision on the task that waits for it", () => {
    const onStartNode = vi.fn();

    function Harness() {
      const [dag, setDag] = useState<TaskDag>(makeDag);
      return (
        <TaskDagDock
          dag={dag}
          onApproveGate={(nodeId, reason) =>
            setDag((prev) =>
              resolveDecisionGate(prev, nodeId, {
                decision: "approved",
                decidedBy: "coordinator",
                reason,
              }),
            )
          }
          onRejectGate={(nodeId, reason) =>
            setDag((prev) =>
              resolveDecisionGate(prev, nodeId, {
                decision: "rejected",
                decidedBy: "coordinator",
                reason,
              }),
            )
          }
          onStartNode={onStartNode}
        />
      );
    }

    render(<Harness />);

    // A column a step.
    expect(screen.getByTestId("dag-tier-0")).toBeTruthy();
    expect(screen.getByTestId("dag-tier-1")).toBeTruthy();
    expect(screen.getByTestId("dag-tier-2")).toBeTruthy();
    expect(screen.getByTestId("dag-tier-3")).toBeTruthy();

    // Machine badges displayed
    expect(screen.getByTestId("dag-node-machine-deploy").textContent).toBe("Cloud VM vm-us-east-1");
    expect(screen.getByTestId("dag-node-machine-bench").textContent).toBe("Machine gpu-box-1");

    // On this computer is where everything runs unless said.
    expect(screen.queryByTestId("dag-node-machine-build")).toBeNull();

    // Deploy cannot be started before gate approval
    expect(screen.queryByTestId("dag-start-node-deploy")).toBeNull();

    // Enter note and approve decision gate
    fireEvent.change(screen.getByTestId("dag-gate-reason-gate-prod"), {
      target: { value: "Green CI checks" },
    });
    fireEvent.click(screen.getByTestId("dag-gate-approve-gate-prod"));

    // Verdict displayed and deploy can be started
    expect(screen.getByTestId("dag-gate-verdict-gate-prod").textContent).toContain(
      "Approved by @coordinator: Green CI checks",
    );
    const dispatchBtn = screen.getByTestId("dag-start-node-deploy");
    fireEvent.click(dispatchBtn);
    expect(onStartNode).toHaveBeenCalledWith("deploy");
  });

  it("blocks downstream tasks on gate rejection and supports machine-target filtering", () => {
    const onReject = vi.fn();
    const rejected = resolveDecisionGate(makeDag(), "gate-prod", {
      decision: "rejected",
      decidedBy: "lead",
      reason: "Hold release",
    });

    render(<TaskDagDock dag={rejected} onRejectGate={onReject} />);

    expect(screen.getByTestId("dag-node-deploy").getAttribute("data-node-status")).toBe("blocked");
    expect(screen.getByTestId("dag-node-bench").getAttribute("data-node-status")).toBe("blocked");

    // Filter to Cloud VM -> only deploy node visible
    fireEvent.click(screen.getByTestId("dag-machine-filter-cloud-vm"));
    expect(screen.getByTestId("dag-node-deploy")).toBeTruthy();
    expect(screen.queryByTestId("dag-node-build")).toBeNull();
    expect(screen.queryByTestId("dag-node-bench")).toBeNull();
  });

  it("displays a validation alert when a cycle is detected in the DAG", () => {
    const cyclic: TaskDag = {
      id: "cyclic",
      title: "Cyclic Graph",
      nodes: [
        {
          id: "x",
          title: "Step X",
          kind: "task",
          status: "pending",
          dependsOn: ["y"],
          machineTarget: { kind: "local", hostId: "local" },
        },
        {
          id: "y",
          title: "Step Y",
          kind: "task",
          status: "pending",
          dependsOn: ["x"],
          machineTarget: { kind: "local", hostId: "local" },
        },
      ],
    };

    render(<TaskDagDock dag={cyclic} />);
    const alert = screen.getByTestId("dag-validation-alert");
    expect(alert.textContent).toContain("Dependency cycle detected");
  });

  it("toggles critical-path focus highlight without hiding dependency tiers", () => {
    const dagWithSideBranch: TaskDag = {
      ...makeDag(),
      nodes: [
        ...makeDag().nodes,
        {
          id: "docs-side",
          title: "Update Docs",
          kind: "task",
          status: "done",
          dependsOn: [],
          machineTarget: { kind: "local", hostId: "local" },
          estimatedDurationMs: 5_000,
        },
      ],
    };

    render(<TaskDagDock dag={dagWithSideBranch} />);

    const toggle = screen.getByTestId("dag-critical-path-toggle");
    const sideNode = screen.getByTestId("dag-node-docs-side");
    const deployNode = screen.getByTestId("dag-node-deploy");

    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(sideNode.getAttribute("data-critical-path")).toBe("false");
    expect(deployNode.getAttribute("data-critical-path")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(sideNode.className).toContain("opacity-40");
    expect(deployNode.className).not.toContain("opacity-40");
  });

  it("asks nothing of the person for a decision whose turn has not come", () => {
    const waitingDag: TaskDag = {
      ...makeDag(),
      nodes: makeDag().nodes.map((node) => (node.id === "build" ? { ...node, status: "running" } : node)),
    };
    render(<TaskDagDock dag={waitingDag} />);
    const gate = screen.getByTestId("dag-node-gate-prod");
    expect(screen.getByTestId("dag-gate-icon-gate-prod").getAttribute("data-gate-icon")).toBe("pending");
    expect(gate.textContent).toContain("Asks you later");
    expect(gate.textContent).not.toContain("Needs you");
    expect(gate.textContent).toContain("After Build Workspace");
    expect(screen.queryByTestId("dag-gate-approve-gate-prod")).toBeNull();
    // Only what is at work breathes.
    expect(screen.getByTestId("dag-node-build").querySelector(".tx-breathe")).toBeTruthy();
    expect(gate.querySelector(".tx-breathe")).toBeNull();
  });

  it("says how things stand in one line, and offers no place to filter by when every task runs in one", () => {
    const { unmount } = render(<TaskDagDock dag={makeDag()} />);
    expect(screen.getByTestId("dag-progress-text").textContent).toBe("1 of 4 done, 1 waits for your decision. The longest chain is 4 steps, about 4m 30s.");
    expect(screen.getByTestId("dag-node-gate-prod").textContent).toContain("Needs you");
    unmount();
    render(<TaskDagDock dag={{ ...makeDag(), nodes: makeDag().nodes.map((node) => ({ ...node, machineTarget: { kind: "local", hostId: "local" } })) }} />);
    expect(screen.queryByRole("group", { name: "Show tasks that run on" })).toBeNull();
  });
});
