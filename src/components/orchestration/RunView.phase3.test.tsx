import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Run } from "@/types/orchestration";
import type { SessionEntry } from "@/types/session";

const mockInvoke = vi.hoisted(() => vi.fn());
const mockListen = vi.hoisted(() => vi.fn(async () => () => {}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/models", async () => {
  const actual = await vi.importActual<typeof import("@/lib/models")>("@/lib/models");
  return {
    ...actual,
    useModels: () => [],
  };
});

import { noteRun } from "@/lib/orchestration";
import { notifySwarmLaunched, setActiveSwarmId } from "@/lib/swarmCommand";
import type { SwarmSnapshot } from "@/lib/swarmClient";
import { RunView } from "./RunView";

const session = {
  id: "lead-session",
  title: "Lead session",
  projectPath: "/repo",
  cwd: "/repo",
  branch: "main",
  created: "2026-12-04T00:00:00Z",
  modified: "2026-12-04T00:00:00Z",
  activeTab: "t1",
  tabs: [{ id: "t1", title: "Claude", harness: "claude", model: "claude-sonnet-4-6", permissionMode: "default", status: "idle", created: "2026-12-04T00:00:00Z", modified: "2026-12-04T00:00:00Z" }],
} as SessionEntry;

function makeWaitingRun(): Run {
  return {
    id: "run-phase3",
    lead: { sessionId: "lead-session", tabId: "t1" },
    projectPath: "/repo",
    goal: "Ship Phase 3 orchestration tabs",
    created: "2026-12-04T00:00:00Z",
    modified: "2026-12-04T00:00:00Z",
    state: "awaitingApproval",
    workerMode: "acceptEdits",
    budget: { dollars: 15, points: 25 },
    ready: ["core"],
    waiting: [{ piece: "ui", on: ["core"] }],
    estimate: null,
    unestimated: 2,
    pieces: [
      {
        id: "core",
        title: "Build core engine",
        brief: { goal: "Build engine", why: "Foundation", scope: "src/core", outOfScope: "", known: [], readFirst: [], limits: [] },
        owns: ["src/core/**"],
        dependsOn: [],
        doneChecks: [{ type: "command", run: "pnpm test" }],
        agent: "claude",
        model: "claude-sonnet-4-6",
        readsUntrusted: false,
        attempts: 0,
        state: "queued",
      },
      {
        id: "ui",
        title: "Mount UI tabs",
        brief: { goal: "Mount tabs", why: "Visibility", scope: "src/ui", outOfScope: "", known: [], readFirst: [], limits: [] },
        owns: ["src/ui/**"],
        dependsOn: ["core"],
        doneChecks: [{ type: "command", run: "pnpm test" }],
        agent: "claude",
        model: "claude-sonnet-4-6",
        readsUntrusted: false,
        attempts: 0,
        state: "queued",
      },
    ],
  };
}

function makeSwarmSnapshot(swarmId = "swarm-live-1"): SwarmSnapshot {
  return {
    swarmId,
    title: "Live Phase 3 Swarm",
    goal: "Wire Phase 3 end-to-end",
    rootDir: "/repo",
    workers: [
      {
        id: "coordinator",
        name: "coordinator",
        role: "Coordinator",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: "Wire Phase 3 end-to-end",
        machineTarget: { kind: "local", hostId: "local", label: "Local" },
        workspaceMode: "inherit",
        lastPostSeq: 1,
      },
    ],
    threads: [
      {
        id: "general",
        title: "Live Phase 3 Swarm",
        status: "active",
        createdAt: "2026-12-04T00:00:00Z",
      },
    ],
    messages: [
      {
        seq: 1,
        sender: "coordinator",
        text: "@all Swarm started from /swarm command.",
        createdAt: "2026-12-04T00:00:00Z",
        threadId: "general",
        mentions: ["all"],
      },
    ],
    tasks: [],
    lastReadSeq: 1,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
  };
}

beforeEach(() => {
  mockInvoke.mockReset();
  mockListen.mockClear();
  setActiveSwarmId(null);
});

afterEach(() => {
  cleanup();
  setActiveSwarmId(null);
});

describe("RunView Phase 3 tabs (Swarm Board & Task DAG)", () => {
  it("defaults to Run tab, bridges classic run workers on Swarm Board, and maps Task DAG with live Approve gate", async () => {
    const waiting = makeWaitingRun();
    const approvedRun: Run = { ...waiting, state: "running" };
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "orchestration_run_for_session") return waiting;
      if (command === "orchestration_approve") return { run: approvedRun };
      if (command === "orchestration_stop") return { run: { ...waiting, state: "stopped" } };
      return null;
    });

    noteRun(waiting);
    render(<RunView session={session} onShowChat={vi.fn()} />);

    // Defaults to Run tab with live count/gate badges across segmented tabs
    expect(screen.getByTestId("run-view-tab-run").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("run-view-tab-run-badge").textContent).toContain("0/2");
    expect(screen.getByTestId("run-view-tab-swarm-badge").textContent).toContain("3");
    expect(screen.getByTestId("run-view-tab-dag-badge").textContent).toContain("1 gate");
    expect(screen.getByTestId("run-state").textContent).toBeTruthy();

    // Switch to Swarm Board -> renders bridged SwarmBoardView with workers from pieces
    fireEvent.click(screen.getByTestId("run-view-tab-swarm"));
    expect(screen.getByTestId("run-view-tab-swarm").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("swarm-board-view")).toBeTruthy();
    expect(screen.getByTestId("swarm-worker-card-core")).toBeTruthy();
    expect(screen.getByTestId("swarm-worker-card-ui")).toBeTruthy();

    // Switch to Task DAG -> renders TaskDagDock with Approve decision gate
    fireEvent.click(screen.getByTestId("run-view-tab-dag"));
    expect(screen.getByTestId("run-view-tab-dag").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("task-dag-dock")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Build core engine" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mount UI tabs" })).toBeTruthy();

    // Approve plan decision gate triggers orchestration_approve
    const approveBtn = screen.getByTestId("dag-gate-approve-gate:plan-approval");
    fireEvent.click(approveBtn);
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("orchestration_approve", { id: "run-phase3" }),
    );
  });

  it("rejects the plan decision gate via orchestration_stop", async () => {
    const waiting = makeWaitingRun();
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "orchestration_run_for_session") return waiting;
      if (command === "orchestration_stop") return { run: { ...waiting, state: "stopped" } };
      return null;
    });

    noteRun(waiting);
    render(<RunView session={session} onShowChat={vi.fn()} initialMode="dag" />);

    const rejectBtn = screen.getByTestId("dag-gate-reject-gate:plan-approval");
    fireEvent.click(rejectBtn);
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("orchestration_stop", { id: "run-phase3" }),
    );
  });

  it("marks the run's state in the tab badges with the shared status pinwheel, never a pulsing dot", () => {
    const glyph = (testId: string) =>
      screen.getByTestId(testId).querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel");
    const expected = [
      ["running", "working"],
      ["awaitingApproval", "needs-you"],
      ["needsYou", "needs-you"],
      ["done", "done"],
      ["failed", "failed"],
      ["stopped", "stopped"],
    ] as const;
    for (const [state, pinwheel] of expected) {
      const run: Run = { ...makeWaitingRun(), id: `run-${state}`, state };
      mockInvoke.mockImplementation(async (command: string) => (command === "orchestration_run_for_session" ? run : null));
      noteRun(run);
      const { container, unmount } = render(<RunView session={session} onShowChat={vi.fn()} />);
      expect(glyph("run-view-tab-run-badge")).toBe(pinwheel);
      expect(container.querySelector("[data-testid='run-view-tab-run-badge'] .animate-pulse-soft")).toBeNull();
      unmount();
    }
    // A plan gate waiting on the person is marked as needing them.
    const waiting = makeWaitingRun();
    noteRun(waiting);
    render(<RunView session={session} onShowChat={vi.fn()} />);
    expect(glyph("run-view-tab-dag-badge")).toBe("needs-you");
  });

  it("mounts LiveSwarmBoard and auto-switches to Swarm Board when notifySwarmLaunched fires", async () => {
    const snapshot = makeSwarmSnapshot("swarm-live-42");
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "orchestration_run_for_session") return null;
      if (command === "orchestration_limits") return null;
      if (command === "swarm_get_snapshot") return snapshot;
      return null;
    });

    render(<RunView session={session} onShowChat={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("run-view-tab-run")).toBeTruthy());

    act(() => {
      notifySwarmLaunched(snapshot);
    });

    await waitFor(() =>
      expect(screen.getByTestId("run-view-tab-swarm").getAttribute("aria-selected")).toBe("true"),
    );
    expect(screen.getByTestId("run-view-tab-swarm-badge").textContent).toContain("Live");
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("swarm_get_snapshot", { swarmId: "swarm-live-42" }),
    );
    expect((await screen.findAllByText(/Swarm started from \/swarm command/)).length).toBeGreaterThan(0);
  });
});
