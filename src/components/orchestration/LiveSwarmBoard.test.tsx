import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
});

describe("LiveSwarmBoard", () => {
  it("renders an empty hint when no swarmId is selected", () => {
    render(<LiveSwarmBoard swarmId={null} />);
    expect(screen.getByTestId("live-swarm-empty").textContent).toContain("/swarm");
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
    expect(screen.getByTestId("swarm-message-1").textContent).toContain(
      "@all Kickoff live swarm board.",
    );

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

    expect(screen.getByTestId("swarm-worker-card-worker-1")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-2").textContent).toContain(
      "Backend tests green.",
    );

    // Compose and send a live message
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
});
