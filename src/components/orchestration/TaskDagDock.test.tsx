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
  it("renders topological dependency tiers, machine badges, and interactive decision-gate approval", () => {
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

    // 4 topological tiers rendered
    expect(screen.getByTestId("dag-tier-0")).toBeTruthy();
    expect(screen.getByTestId("dag-tier-1")).toBeTruthy();
    expect(screen.getByTestId("dag-tier-2")).toBeTruthy();
    expect(screen.getByTestId("dag-tier-3")).toBeTruthy();

    // Machine badges displayed
    expect(screen.getByTestId("dag-node-machine-deploy").textContent).toContain("vm:vm-us-east-1");
    expect(screen.getByTestId("dag-node-machine-bench").textContent).toContain("ssh:gpu-box-1");

    // Deploy cannot be dispatched before gate approval
    expect(screen.queryByTestId("dag-start-node-deploy")).toBeNull();

    // Enter note and approve decision gate
    fireEvent.change(screen.getByTestId("dag-gate-reason-gate-prod"), {
      target: { value: "Green CI checks" },
    });
    fireEvent.click(screen.getByTestId("dag-gate-approve-gate-prod"));

    // Verdict displayed and deploy unlocks with Dispatch button
    expect(screen.getByTestId("dag-gate-verdict-gate-prod").textContent).toContain(
      "Approved by @coordinator — Green CI checks",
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
    expect(sideNode.className).toContain("opacity-45");
    expect(deployNode.className).not.toContain("opacity-45");
  });

  it("renders a muted pending shield icon for a non-actionable decision gate waiting on upstream work", () => {
    const waitingDag: TaskDag = {
      ...makeDag(),
      nodes: makeDag().nodes.map((node) =>
        node.id === "build" ? { ...node, status: "running" } : node,
      ),
    };

    render(<TaskDagDock dag={waitingDag} />);

    const gateIcon = screen.getByTestId("dag-gate-icon-gate-prod");
    expect(gateIcon.getAttribute("data-gate-icon")).toBe("pending");
    expect(gateIcon.getAttribute("class")).toContain("text-muted-foreground");
    expect(gateIcon.getAttribute("class")).not.toContain("text-destructive");
    expect(screen.queryByTestId("dag-gate-approve-gate-prod")).toBeNull();
  });

  it("marks running nodes and gates waiting on the person with the shared status pinwheel, not pulsing dots or spinners", () => {
    const glyph = (el: Element) => el.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel");
    const { container, unmount } = render(<TaskDagDock dag={makeDag()} />);
    expect(glyph(screen.getByTestId("dag-node-gate-prod"))).toBe("needs-you");
    expect(glyph(screen.getByTestId("dag-status-pills"))).toBe("needs-you");
    expect(container.querySelector(".animate-pulse-soft, .animate-spin")).toBeNull();
    unmount();

    const runningDag: TaskDag = {
      ...makeDag(),
      nodes: makeDag().nodes.map((node) => (node.id === "build" ? { ...node, status: "running" } : node)),
    };
    const running = render(<TaskDagDock dag={runningDag} />);
    expect(glyph(screen.getByTestId("dag-node-build"))).toBe("working");
    // A gate still waiting on upstream work is not the person's turn yet.
    expect(glyph(screen.getByTestId("dag-node-gate-prod"))).not.toBe("needs-you");
    expect(running.container.querySelector(".animate-pulse-soft, .animate-spin")).toBeNull();
  });
});
