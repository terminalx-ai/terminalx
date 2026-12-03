import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
import type { SwarmBoardState } from "@/lib/swarmBoard";
import { SwarmBoardView } from "./SwarmBoardView";

const mockBoardState: SwarmBoardState = {
  swarmId: "swarm-1",
  title: "Phase 3 Delivery Swarm",
  lastReadSeq: 1,
  workers: [
    {
      id: "w-coord",
      name: "coordinator",
      model: "claude-opus-4-6",
      state: "waiting",
      ownedSlice: "Merge coordination",
      machineTarget: { kind: "local", hostId: "local", label: "Local Mac" },
    },
    {
      id: "w-orch",
      name: "p3-orchestration",
      model: "claude-sonnet-4-6",
      state: "working",
      ownedSlice: "Swarm Board + Task DAG",
      machineTarget: { kind: "ssh", hostId: "gpu-host-1" },
    },
    {
      id: "w-rpc",
      name: "p3-rpc",
      model: "gpt-5.4",
      state: "blocked",
      ownedSlice: "Unified WorkspaceRpcClient",
      machineTarget: { kind: "cloud-vm", hostId: "vm-eu-1" },
    },
  ],
  threads: [
    {
      id: "t-dag",
      title: "Task DAG",
      status: "active",
      createdAt: "2026-12-03T18:00:00Z",
    },
    {
      id: "t-rpc",
      title: "RPC Unification",
      status: "blocked",
      createdAt: "2026-12-03T18:05:00Z",
    },
  ],
  messages: [
    {
      seq: 1,
      sender: "coordinator",
      text: "@all Begin Phase 3 worktrees.",
      createdAt: "2026-12-03T18:00:00Z",
      threadId: "t-dag",
    },
    {
      seq: 2,
      sender: "p3-rpc",
      text: "@coordinator waiting on host ID schema (see #1).",
      createdAt: "2026-12-03T18:06:00Z",
      threadId: "t-rpc",
    },
    {
      seq: 3,
      sender: "p3-orchestration",
      text: "@p3-rpc [done] Published MachineTarget interface.",
      createdAt: "2026-12-03T18:10:00Z",
      threadId: "t-dag",
      isDone: true,
    },
  ],
};

afterEach(() => {
  cleanup();
});

describe("SwarmBoardView (PRO-616)", () => {
  it("renders worker roster cards with model, state badge, slice, and machine target", () => {
    render(<SwarmBoardView state={mockBoardState} />);

    const counts = screen.getByTestId("swarm-status-counts");
    expect(counts.textContent).toContain("1 working");
    expect(counts.textContent).toContain("1 waiting");
    expect(counts.textContent).toContain("1 blocked");
    expect(counts.textContent).toContain("2 unread");

    const orchCard = screen.getByTestId("swarm-worker-card-p3-orchestration");
    expect(orchCard.textContent).toContain("claude-sonnet-4-6");
    expect(orchCard.textContent).toContain("Working");
    expect(orchCard.textContent).toContain("Swarm Board + Task DAG");
    expect(orchCard.textContent).toContain("ssh:gpu-host-1");

    const rpcCard = screen.getByTestId("swarm-worker-card-p3-rpc");
    expect(rpcCard.textContent).toContain("Blocked");
    expect(rpcCard.textContent).toContain("vm:vm-eu-1");
  });

  it("filters chronological hive messages by thread, search query, and unread toggle", () => {
    render(<SwarmBoardView state={mockBoardState} />);

    expect(screen.getByTestId("swarm-message-1")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();

    // Select RPC thread -> only seq 2 visible
    fireEvent.click(screen.getByTestId("swarm-thread-t-rpc"));
    expect(screen.queryByTestId("swarm-message-1")).toBeNull();
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-3")).toBeNull();

    // Reset to all threads, then toggle unread only -> seq 2 and 3 visible
    fireEvent.click(screen.getByTestId("swarm-thread-all"));
    fireEvent.click(screen.getByTestId("swarm-unread-filter"));
    expect(screen.queryByTestId("swarm-message-1")).toBeNull();
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();

    // Search query narrows to seq 3
    fireEvent.change(screen.getByTestId("swarm-search-input"), {
      target: { value: "MachineTarget" },
    });
    expect(screen.queryByTestId("swarm-message-2")).toBeNull();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();
  });

  it("supports quick-reply with @mention prefill and submits parsed mentions", () => {
    const onSendMessage = vi.fn();
    const onMarkRead = vi.fn();

    render(
      <SwarmBoardView
        state={mockBoardState}
        onSendMessage={onSendMessage}
        onMarkRead={onMarkRead}
      />,
    );

    // Click Mark read
    fireEvent.click(screen.getByTestId("swarm-mark-read"));
    expect(onMarkRead).toHaveBeenCalledWith(3);

    // Click Reply on message #2 (from p3-rpc in thread t-rpc)
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    const banner = screen.getByTestId("swarm-replying-banner");
    expect(banner.textContent).toContain("Replying to #2 (@p3-rpc)");

    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    expect(input.value).toBe("@p3-rpc (re #2) ");

    // Insert additional @mention via quick pill
    fireEvent.click(screen.getByTestId("swarm-mention-pill-p3-orchestration"));
    fireEvent.change(input, {
      target: { value: `${input.value}Please sync host schema.` },
    });

    fireEvent.click(screen.getByTestId("swarm-composer-send"));

    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(onSendMessage).toHaveBeenCalledWith({
      text: "@p3-rpc (re #2) @p3-orchestration Please sync host schema.",
      threadId: "t-rpc",
      replyToSeq: 2,
      mentions: ["p3-rpc", "p3-orchestration"],
    });

    // Clicking an inline @mention filters the feed
    const msg3 = screen.getByTestId("swarm-message-3");
    const mentionBtn = within(msg3).getByRole("button", { name: "@p3-rpc" });
    fireEvent.click(mentionBtn);
    expect(screen.getByTestId("active-mention-filter").textContent).toContain("@p3-rpc");
  });
});
