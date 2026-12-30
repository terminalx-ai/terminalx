import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { answerConfirm, pendingConfirm } from "@/lib/confirm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
}));

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
  eventHandler: null as ((event: { payload: unknown }) => void) | null,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen,
}));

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

const remote = vi.hoisted(() => ({ machine: [] as unknown[], cloud: [] as unknown[] }));
vi.mock("@/lib/machineCatalog", async (original) => ({ ...(await original<typeof import("@/lib/machineCatalog")>()), useAllMachineSessions: () => remote.machine }));
vi.mock("@/lib/cloudDashboard", async (original) => ({ ...(await original<typeof import("@/lib/cloudDashboard")>()), useCloudDashboard: () => remote.cloud }));
import { buildSwarmRunChain, LiveSwarmBoard } from "@/components/orchestration/LiveSwarmBoard";
import type { SwarmBoardEvent, SwarmSnapshot, SwarmSummary } from "@/lib/swarmClient";
import { resetSwarmBoards } from "@/lib/swarmBoardMemory";
import { resetSwarmSessionCache } from "@/lib/swarmCommand";
import { patchTab, removeSessions, upsertSession } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";

const initialSnapshot: SwarmSnapshot = {
  swarmId: "swarm-live-42",
  title: "Live Swarm Mode",
  goal: "Coordinate parallel workers",
  rootDir: "/repo",
  lastReadSeq: 0,
  createdAt: "2026-12-04T05:00:00Z",
  updatedAt: "2026-12-04T05:00:00Z",
  workers: [
    {
      id: "m-coord",
      name: "coordinator",
      role: "Swarm Coordinator",
      model: "claude-opus-4-6",
      state: "waiting",
      ownedSlice: "Coordinate parallel workers",
      workspaceMode: "inherit",
      machineTarget: { kind: "local", hostId: "local" },
      lastPostSeq: 1,
    },
  ],
  threads: [
    {
      id: "goal",
      title: "Live Swarm Mode",
      goal: "Coordinate parallel workers",
      status: "active",
      createdAt: "2026-12-04T05:00:00Z",
    },
  ],
  tasks: [],
  messages: [
    {
      seq: 1,
      sender: "coordinator",
      text: "@all Kickoff live swarm board.",
      createdAt: "2026-12-04T05:01:00Z",
      threadId: "goal",
      mentions: ["all"],
      isDone: false,
    },
  ],
};

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.listen.mockReset();
  mocks.unlisten.mockReset();
  mocks.eventHandler = null;
  mocks.listen.mockImplementation(async (_name, handler) => {
    mocks.eventHandler = handler;
    return mocks.unlisten;
  });
});

afterEach(() => {
  cleanup();
  resetSwarmSessionCache();
  resetSwarmBoards();
});

describe("LiveSwarmBoard", () => {
  it("renders an empty hint when no swarmId is selected", () => {
    render(<LiveSwarmBoard swarmId={null} />);
    expect(screen.getByTestId("live-swarm-empty").textContent).toContain("/swarm");
  });

  it("auto-resolves the session's persisted swarm when mounted with swarmId=null and a sessionId", async () => {
    const persistedSnapshot: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-session-55",
      workers: [
        {
          ...initialSnapshot.workers[0],
          sessionId: "sess-55",
          tabId: "tab-coord-55",
        },
      ],
    };
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_list") {
        return [
          {
            swarmId: "swarm-session-55",
            title: "Live Swarm Mode",
            goal: "Coordinate parallel workers",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 1,
            messageCount: 1,
            latestSeq: 1,
            createdAt: "2026-12-04T05:00:00Z",
            updatedAt: "2026-12-04T05:00:00Z",
          },
        ];
      }
      if (cmd === "swarm_get_snapshot" && args?.swarmId === "swarm-session-55") {
        return persistedSnapshot;
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    render(<LiveSwarmBoard swarmId={null} sessionId="sess-55" />);

    await waitFor(() => {
      expect(screen.getByTestId("swarm-board-view")).toBeTruthy();
    });
    expect(screen.queryByTestId("live-swarm-empty")).toBeNull();
  });

  it("loads the live snapshot, streams swarm_board_event updates, and posts messages", async () => {
    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_get_snapshot") return initialSnapshot;
      if (cmd === "swarm_post_message") {
        return {
          seq: 3,
          sender: args?.author ?? "coordinator",
          text: args?.text ?? "",
          createdAt: "2026-12-04T05:05:00Z",
          threadId: args?.threadId ?? undefined,
          mentions: ["worker-1"],
          isDone: false,
        };
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    const { unmount } = render(<LiveSwarmBoard swarmId="swarm-live-42" />);

    await waitFor(() => {
      expect(screen.getByTestId("swarm-board-view")).toBeTruthy();
    });

    // Default tab is Overview
    expect(screen.getByTestId("swarm-tab-overview").getAttribute("aria-selected")).toBe("true");

    // Push live worker addition + message over swarm_board_event
    const addedEvent: SwarmBoardEvent = {
      kind: "memberAdded",
      swarmId: "swarm-live-42",
      member: {
        id: "m-w1",
        name: "worker-1",
        role: "Worker",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: "Backend tests",
        workspaceMode: "share",
        machineTarget: { kind: "ssh", hostId: "gpu-1" },
        lastPostSeq: 0,
      },
    };
    const postedEvent: SwarmBoardEvent = {
      kind: "messagePosted",
      swarmId: "swarm-live-42",
      message: {
        seq: 2,
        sender: "worker-1",
        text: "@coordinator Backend tests green.",
        createdAt: "2026-12-04T05:03:00Z",
        threadId: "goal",
        mentions: ["coordinator"],
        isDone: false,
      },
    };

    act(() => {
      mocks.eventHandler?.({ payload: addedEvent });
      mocks.eventHandler?.({ payload: postedEvent });
    });

    // Overview team strip reflects the new worker tile
    expect(screen.getByTestId("swarm-worker-card-worker-1")).toBeTruthy();

    // Switch to Board tab to verify live feed + compose & send message
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    expect(screen.getByTestId("swarm-message-1").textContent).toContain(
      "@all Kickoff live swarm board.",
    );
    expect(screen.getByTestId("swarm-message-2").textContent).toContain(
      "Backend tests green.",
    );

    fireEvent.click(screen.getByTestId("swarm-compose-toggle"));
    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "@worker-1 Ship it!" } });
    fireEvent.click(screen.getByTestId("swarm-composer-send"));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith(
        "swarm_post_message",
        expect.objectContaining({
          swarmId: "swarm-live-42",
          author: "coordinator",
          text: "@worker-1 Ship it!",
        }),
      );
    });
    expect(screen.getByTestId("swarm-message-3").textContent).toContain("Ship it!");

    unmount();
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });

  it("shows an error state with retry when snapshot loading fails", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("swarm not found"));
    render(<LiveSwarmBoard swarmId="swarm-missing" />);

    await waitFor(() => {
      expect(screen.getByTestId("live-swarm-error").textContent).toContain("swarm not found");
    });

    mocks.invoke.mockResolvedValueOnce(initialSnapshot);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(screen.getByTestId("swarm-board-view")).toBeTruthy();
    });
  });

  it("handles live overviewPublished events and invokes switch_model and kill_worker IPC", async () => {
    const snapshotWithWorker: SwarmSnapshot = {
      ...initialSnapshot,
      workers: [
        ...initialSnapshot.workers,
        {
          id: "m-w2",
          name: "worker-ui",
          role: "Worker",
          model: "model-a",
          state: "working",
          ownedSlice: "UI",
          workspaceMode: "share",
          machineTarget: { kind: "local", hostId: "local" },
          lastPostSeq: 0,
        },
      ],
    };

    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_get_snapshot") return snapshotWithWorker;
      if (cmd === "swarm_switch_model") {
        return {
          ...snapshotWithWorker.workers[1],
          model: String(args?.model ?? ""),
          desiredModel: String(args?.model ?? ""),
        };
      }
      if (cmd === "swarm_kill_worker") {
        return {
          ...snapshotWithWorker.workers[1],
          state: "killed",
        };
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    render(<LiveSwarmBoard swarmId="swarm-live-42" />);
    await waitFor(() => expect(screen.getByTestId("swarm-board-view")).toBeTruthy());

    // Push live overviewPublished event (Overview is default tab)
    const overviewEvent: SwarmBoardEvent = {
      kind: "overviewPublished",
      swarmId: "swarm-live-42",
      overview: {
        revision: 2,
        source: "coordinator",
        updatedAt: "2026-12-04T05:10:00Z",
        overview: {
          version: 1,
          goal: { title: "Live Overview Goal", line: "Synced over IPC" },
          tasks: [
            {
              id: "t1",
              title: "Wire LiveSwarmBoard",
              owners: ["worker-ui"],
              state: "active",
              progress: { done: 1, total: 2 },
            },
          ],
          threads: [],
        },
      },
    };
    act(() => {
      mocks.eventHandler?.({ payload: overviewEvent });
    });

    expect(screen.getByTestId("swarm-overview-updated").title).toContain("revision 2");
    expect(screen.getByTestId("swarm-overview-task-t1").textContent).toContain("Wire LiveSwarmBoard");

    // Switch to Members tab, expand worker-ui row, and invoke Switch Model + Kill IPC
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    const row = screen.getByTestId("swarm-member-row-worker-ui");
    fireEvent.click(within(row).getByRole("button"));

    fireEvent.click(screen.getByTestId("swarm-switch-model-btn-worker-ui"));
    fireEvent.click(screen.getByTestId("swarm-switch-model-picker-worker-ui"));
    const switchDialog = screen.getByTestId("swarm-switch-model-picker-worker-ui-dialog");
    fireEvent.change(
      within(switchDialog).getByTestId("swarm-switch-model-picker-worker-ui-custom-input"),
      { target: { value: "model-b" } },
    );
    fireEvent.click(within(switchDialog).getByTestId("swarm-switch-model-picker-worker-ui-apply"));
    fireEvent.click(screen.getByTestId("swarm-switch-model-save-worker-ui"));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("swarm_switch_model", {
        swarmId: "swarm-live-42",
        name: "worker-ui",
        model: "model-b",
      });
    });

    // Stopping an agent is asked first, then done.
    fireEvent.click(screen.getByTestId("swarm-kill-worker-btn-worker-ui"));
    await waitFor(() => expect(pendingConfirm()?.request.title).toBe("Stop @worker-ui?"));
    await act(async () => answerConfirm(pendingConfirm()!.id, "action"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("swarm_kill_worker", {
        swarmId: "swarm-live-42",
        name: "worker-ui",
      });
    });
  });

  it("shows the connecting state with the shared working pinwheel, not a spinner and a pulse", () => {
    mocks.invoke.mockImplementation(() => new Promise(() => {}));
    const { container } = render(<LiveSwarmBoard swarmId="swarm-live-42" />);
    const loading = screen.getByTestId("live-swarm-loading");
    expect(loading.querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("working");
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(container.querySelector(".animate-pulse-soft")).toBeNull();
  });

  it("shows Needs you only while one of the swarm's agent tabs really waits on the person", async () => {
    const snapshot: SwarmSnapshot = {
      ...initialSnapshot,
      workers: [{ ...initialSnapshot.workers[0], sessionId: "sess-ask", tabId: "tab-ask" }],
      overview: {
        revision: 1,
        source: "coordinator",
        updatedAt: "2026-12-04T05:02:00Z",
        overview: {
          version: 1,
          goal: { title: "Goal" },
          tasks: [{ id: "t-ok", title: "Approve the copy", owners: ["coordinator"], state: "needs_you" }],
          threads: [{ id: "th-ok", title: "Copy", tasks: ["t-ok"] }],
        },
      },
    };
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "swarm_get_snapshot") return snapshot;
      return null;
    });
    upsertSession({
      id: "sess-ask",
      kind: "quick",
      title: "Lead",
      projectPath: "/repo",
      cwd: "/repo",
      created: "2026-12-04T05:00:00Z",
      modified: "2026-12-04T05:00:00Z",
      activeTab: "tab-ask",
      tabs: [{ id: "tab-ask", harness: "claude", model: "m", permissionMode: "default", status: "in_progress", created: "", modified: "" }],
    } as unknown as SessionEntry);
    try {
      render(<LiveSwarmBoard swarmId="swarm-live-42" />);
      const thread = await screen.findByTestId("swarm-overview-thread-th-ok");
      expect(thread.textContent).toContain("Waiting for your go");

      // The thread is on screen a moment before React's effects have run, and only they give the store's subscription
      // the workers just read. A change made in between is seen when they run, not within `act`.
      const said = () => screen.getByTestId("swarm-overview-thread-th-ok").textContent;
      act(() => patchTab("sess-ask", "tab-ask", { status: "waiting" }));
      await waitFor(() => expect(said()).toContain("Needs you"));

      act(() => patchTab("sess-ask", "tab-ask", { status: "in_progress" }));
      await waitFor(() => expect(said()).toContain("Waiting for your go"));

      // Cut off, and about to go on by itself: it asks nobody.
      act(() => patchTab("sess-ask", "tab-ask", { status: "waiting", goesOnAt: Date.now() + 60_000 }));
      expect(said()).toContain("Waiting for your go");
      act(() => patchTab("sess-ask", "tab-ask", { status: "waiting", goesOnAt: null }));
      await waitFor(() => expect(said()).toContain("Needs you"));
    } finally {
      removeSessions(["sess-ask"]);
    }
  });

  const soon = Date.now() + 3_600_000;
  it.each([
    ["machine", { source: "live" }, true, {}],
    ["machine", { source: "cache" }, false, {}],
    ["machine", { source: "live" }, false, { goesOnAt: soon }],
    ["cloud", { connected: true }, true, {}],
    ["cloud", { connected: false }, false, {}],
    ["cloud", { connected: true }, false, { goesOnAt: soon }],
  ] as const)("says that a worker on a %s (%o) waits for an answer: %s (%o)", async (where, known, said, goesOn) => {
    const snapshot = { ...initialSnapshot, workers: [initialSnapshot.workers[0], { ...initialSnapshot.workers[0], id: "m-far", name: "far", state: "working", machineTarget: { kind: "machine", hostId: "m1" }, sessionId: "r-s", tabId: "r-t" }] };
    mocks.invoke.mockImplementation(async (cmd: string) => (cmd === "swarm_get_snapshot" ? snapshot : null));
    remote[where] = [{ sessionId: "r-s", tabs: [{ tabId: "r-t", status: "waiting", ...goesOn }], ...known }];
    try {
      render(<LiveSwarmBoard swarmId="swarm-live-42" initialTab="members" />);
      const row = await screen.findByTestId("swarm-member-row-far");
      expect(within(row).queryByText("Needs you") !== null).toBe(said);
      expect(within(screen.getByTestId("swarm-member-row-coordinator")).queryByText("Needs you")).toBeNull();
    } finally {
      remote[where] = [];
    }
  });

  it("surfaces a multi-run chain selector from listSwarms, inspects superseded runs read-only in 1 click, and jumps to latest", async () => {
    const task1Snapshot: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-run-1",
      title: "Task 1: Auth Setup",
      goal: "Build initial auth",
      supersededBy: "swarm-run-2",
      createdAt: "2026-12-04T04:00:00Z",
      updatedAt: "2026-12-04T04:30:00Z",
      workers: [
        {
          ...initialSnapshot.workers[0],
          state: "killed",
          sessionId: "sess-chain",
          tabId: "tab-chain",
        },
      ],
      messages: [
        {
          seq: 1,
          sender: "coordinator",
          text: "@all Completed Task 1 auth.",
          createdAt: "2026-12-04T04:10:00Z",
          threadId: "goal",
          mentions: ["all"],
          isDone: true,
        },
      ],
    };

    const task2Snapshot: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-run-2",
      title: "Task 2: Billing Sync",
      goal: "Add billing sync",
      supersededBy: null,
      createdAt: "2026-12-04T05:00:00Z",
      updatedAt: "2026-12-04T05:10:00Z",
      workers: [
        {
          ...initialSnapshot.workers[0],
          state: "waiting",
          sessionId: "sess-chain",
          tabId: "tab-chain",
        },
      ],
      messages: [
        {
          seq: 1,
          sender: "coordinator",
          text: "@all Running Task 2 billing.",
          createdAt: "2026-12-04T05:01:00Z",
          threadId: "goal",
          mentions: ["all"],
          isDone: false,
        },
      ],
    };

    const unrelatedSnapshot: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-unrelated",
      title: "Unrelated Other Session",
      workers: [
        {
          ...initialSnapshot.workers[0],
          sessionId: "sess-other",
          tabId: "tab-other",
        },
      ],
    };

    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_list") {
        return [
          {
            swarmId: "swarm-run-2",
            title: "Task 2: Billing Sync",
            goal: "Add billing sync",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 1,
            messageCount: 1,
            latestSeq: 1,
            supersededBy: null,
            createdAt: "2026-12-04T05:00:00Z",
            updatedAt: "2026-12-04T05:10:00Z",
          },
          {
            swarmId: "swarm-run-1",
            title: "Task 1: Auth Setup",
            goal: "Build initial auth",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 0,
            messageCount: 1,
            latestSeq: 1,
            supersededBy: "swarm-run-2",
            createdAt: "2026-12-04T04:00:00Z",
            updatedAt: "2026-12-04T04:30:00Z",
          },
          {
            swarmId: "swarm-unrelated",
            title: "Unrelated Other Session",
            goal: "Other",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 1,
            messageCount: 1,
            latestSeq: 1,
            supersededBy: null,
            createdAt: "2026-12-04T05:05:00Z",
            updatedAt: "2026-12-04T05:05:00Z",
          },
        ];
      }
      if (cmd === "swarm_get_snapshot") {
        if (args?.swarmId === "swarm-run-2") return task2Snapshot;
        if (args?.swarmId === "swarm-run-1") return task1Snapshot;
        if (args?.swarmId === "swarm-unrelated") return unrelatedSnapshot;
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    render(<LiveSwarmBoard swarmId={null} sessionId="sess-chain" />);

    await waitFor(() => {
      expect(screen.getByTestId("swarm-run-history-bar")).toBeTruthy();
    });

    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Task 2: Billing Sync");
    expect(screen.getByTestId("swarm-run-option-swarm-run-2").textContent).toContain("Run 2, live");
    expect(screen.getByTestId("swarm-run-option-swarm-run-1").textContent).toContain("Run 1, earlier");
    expect(screen.queryByTestId("swarm-run-option-swarm-unrelated")).toBeNull();
    expect(screen.queryByTestId("swarm-jump-to-latest")).toBeNull();

    // 1-click inspect superseded Task 1
    fireEvent.click(screen.getByTestId("swarm-run-option-swarm-run-1"));

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Task 1: Auth Setup");
    });
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-readonly")).toBe("true");
    expect(screen.getByTestId("swarm-live-indicator").textContent).toContain("Earlier run");
    expect(screen.getByTestId("swarm-jump-to-latest")).toBeTruthy();

    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    expect(screen.getByTestId("swarm-message-1").textContent).toContain("Completed Task 1 auth.");
    expect(screen.queryByTestId("swarm-compose-toggle")).toBeNull();

    // Quick "Jump to latest" returns to live Task 2
    fireEvent.click(screen.getByTestId("swarm-jump-to-latest"));

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Task 2: Billing Sync");
    });
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-readonly")).toBe("false");
    expect(screen.getByTestId("swarm-live-indicator").textContent).toContain("Live");
    expect(screen.queryByTestId("swarm-jump-to-latest")).toBeNull();
    expect(screen.getByTestId("swarm-compose-toggle")).toBeTruthy();
  });

  it("opens an explicitly linked superseded swarm read-only and jumps to the latest run in a 3-run chain", async () => {
    const task1: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-t1",
      title: "Task 1",
      supersededBy: "swarm-t2",
      workers: [{ ...initialSnapshot.workers[0], state: "killed" }],
    };
    const task3: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-t3",
      title: "Task 3",
      supersededBy: null,
      workers: [{ ...initialSnapshot.workers[0], state: "waiting" }],
    };

    mocks.invoke.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "swarm_list") {
        return [
          {
            swarmId: "swarm-t3",
            title: "Task 3",
            goal: "G3",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 1,
            messageCount: 1,
            latestSeq: 1,
            supersededBy: null,
            createdAt: "2026-12-04T06:00:00Z",
            updatedAt: "2026-12-04T06:00:00Z",
          },
          {
            swarmId: "swarm-t2",
            title: "Task 2",
            goal: "G2",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 0,
            messageCount: 1,
            latestSeq: 1,
            supersededBy: "swarm-t3",
            createdAt: "2026-12-04T05:00:00Z",
            updatedAt: "2026-12-04T05:00:00Z",
          },
          {
            swarmId: "swarm-t1",
            title: "Task 1",
            goal: "G1",
            rootDir: "/repo",
            workerCount: 1,
            activeWorkerCount: 0,
            messageCount: 1,
            latestSeq: 1,
            supersededBy: "swarm-t2",
            createdAt: "2026-12-04T04:00:00Z",
            updatedAt: "2026-12-04T04:00:00Z",
          },
        ];
      }
      if (cmd === "swarm_get_snapshot") {
        if (args?.swarmId === "swarm-t1") return task1;
        if (args?.swarmId === "swarm-t3") return task3;
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    render(<LiveSwarmBoard swarmId="swarm-t1" />);

    await waitFor(() => {
      expect(screen.getByTestId("swarm-run-history-bar")).toBeTruthy();
    });
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-readonly")).toBe("true");
    expect(screen.getByTestId("swarm-run-option-swarm-t3").textContent).toContain("Run 3, live");
    expect(screen.getByTestId("swarm-run-option-swarm-t2").textContent).toContain("Run 2, earlier");
    expect(screen.getByTestId("swarm-run-option-swarm-t1").textContent).toContain("Run 1, earlier");

    fireEvent.click(screen.getByTestId("swarm-jump-to-latest"));
    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Task 3");
    });
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-readonly")).toBe("false");
    expect(screen.queryByTestId("swarm-jump-to-latest")).toBeNull();
  });
});

describe("buildSwarmRunChain", () => {
  const makeSummary = (
    swarmId: string,
    supersededBy: string | null,
    activeWorkerCount = 0,
    createdAt = "2026-12-04T05:00:00Z",
  ): SwarmSummary => ({
    swarmId,
    title: swarmId,
    goal: "goal",
    rootDir: "/repo",
    workerCount: 1,
    activeWorkerCount,
    messageCount: 1,
    latestSeq: 1,
    supersededBy,
    createdAt,
    updatedAt: createdAt,
  });

  it("returns an empty chain for single runs and guards cycles safely", () => {
    expect(buildSwarmRunChain([makeSummary("s1", null, 1)], "s1")).toEqual([]);
    const cyclic = [
      makeSummary("c1", "c2", 0, "2026-12-04T01:00:00Z"),
      makeSummary("c2", "c1", 0, "2026-12-04T02:00:00Z"),
    ];
    expect(buildSwarmRunChain(cyclic, "c2").map((r) => r.swarmId)).toEqual(["c1", "c2"]);
  });

  it("shows empty swarm command hint when remote session supports swarm/1 and preserves local-only notice when unsupported", async () => {
    const capableRpc = {
      connection: { state: "connected" },
      hasCapability: (cap: string) => cap === "swarm/1",
      listSwarms: vi.fn(async () => []),
      getSwarmSnapshot: vi.fn(),
      postSwarmMessage: vi.fn(),
      addSwarmWorker: vi.fn(),
      killSwarmWorker: vi.fn(),
      getSwarmSticky: vi.fn(async () => ({ scopeKey: "s", config: {} })),
      setSwarmSticky: vi.fn(async () => ({ scopeKey: "s", config: {} })),
      onSwarmEvent: vi.fn(() => () => {}),
    };
    const { rerender } = render(
      <LiveSwarmBoard
        swarmId={null}
        sessionId="cloud:org-1:ws-1:sess-r1"
        rpcClient={capableRpc as never}
      />,
    );
    expect(await screen.findByText("No team at work")).toBeTruthy();
    expect(screen.queryByText("Teams start on this computer")).toBeNull();

    const unsupportedRpc = {
      ...capableRpc,
      hasCapability: () => false,
    };
    rerender(
      <LiveSwarmBoard
        swarmId={null}
        sessionId="cloud:org-1:ws-1:sess-r1"
        rpcClient={unsupportedRpc as never}
      />,
    );
    expect(screen.getByText("Teams start on this computer")).toBeTruthy();
  });

  it("resolves active remote swarm bound to the remote session when swarm/1 client is provided", async () => {
    const remoteSnap: SwarmSnapshot = {
      ...initialSnapshot,
      swarmId: "swarm-remote-99",
      title: "Remote Cloud Swarm",
      workers: [
        {
          ...initialSnapshot.workers[0],
          sessionId: "sess-remote-1",
        },
      ],
    };
    const capableRpc = {
      connection: { state: "connected" },
      hasCapability: (cap: string) => cap === "swarm/1",
      listSwarms: vi.fn(async () => [
        {
          swarmId: "swarm-remote-99",
          title: "Remote Cloud Swarm",
          goal: "Coordinate remotely",
          rootDir: "/workspace/repo",
          workerCount: 1,
          activeWorkerCount: 1,
          messageCount: 1,
          latestSeq: 1,
          supersededBy: null,
          createdAt: "2026-12-04T05:00:00Z",
          updatedAt: "2026-12-04T05:00:00Z",
        },
      ]),
      getSwarmSnapshot: vi.fn(async () => remoteSnap),
      postSwarmMessage: vi.fn(),
      addSwarmWorker: vi.fn(),
      killSwarmWorker: vi.fn(),
      getSwarmSticky: vi.fn(async () => ({ scopeKey: "sess-remote-1", config: {} })),
      setSwarmSticky: vi.fn(async () => ({ scopeKey: "sess-remote-1", config: {} })),
      onSwarmEvent: vi.fn(() => () => {}),
    };

    render(
      <LiveSwarmBoard
        swarmId={null}
        sessionId="cloud:org-1:ws-1:sess-remote-1"
        rpcClient={capableRpc as never}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Remote Cloud Swarm");
    });

    // It is led on the VM, so an agent added here works there and nowhere else.
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
    expect(screen.getByTestId("swarm-add-worker-place").textContent).toContain("where this team is led");
  });
});
