import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { LiveSwarmBoard } from "@/components/orchestration/LiveSwarmBoard";
import type { SwarmBoardEvent, SwarmSnapshot } from "@/lib/swarmClient";
import { resetSwarmSessionCache } from "@/lib/swarmCommand";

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
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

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

    expect(screen.getByTestId("swarm-overview-revision").textContent).toContain("rev #2");
    expect(screen.getByTestId("swarm-overview-task-t1").textContent).toContain("Wire LiveSwarmBoard");

    // Switch to Members tab, expand worker-ui row, and invoke Switch Model + Kill IPC
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    const row = screen.getByTestId("swarm-member-row-worker-ui");
    fireEvent.click(within(row).getByRole("button"));

    fireEvent.click(screen.getByTestId("swarm-switch-model-btn-worker-ui"));
    fireEvent.change(screen.getByTestId("swarm-switch-model-input-worker-ui"), {
      target: { value: "model-b" },
    });
    fireEvent.click(screen.getByTestId("swarm-switch-model-save-worker-ui"));

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("swarm_switch_model", {
        swarmId: "swarm-live-42",
        name: "worker-ui",
        model: "model-b",
      });
    });

    // Kill worker via IPC
    fireEvent.click(screen.getByTestId("swarm-kill-worker-btn-worker-ui"));
    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("swarm_kill_worker", {
        swarmId: "swarm-live-42",
        name: "worker-ui",
      });
    });
  });
});
