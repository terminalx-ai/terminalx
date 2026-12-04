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

  it("renders structured Overview facts (goal, tasks, progress, threads, revision) without fabricating state", () => {
    // Without a published overview, switching to Overview shows an honest empty state
    const { rerender } = render(<SwarmBoardView state={mockBoardState} />);
    fireEvent.click(screen.getByTestId("swarm-tab-overview"));
    expect(screen.getByTestId("swarm-overview-empty")).toBeTruthy();

    // With a published overview, renders revision badge, goal, threads, tasks, owners, progress, and notes
    const stateWithOverview: SwarmBoardState = {
      ...mockBoardState,
      overview: {
        revision: 4,
        source: "coordinator",
        updatedAt: "2026-12-03T18:20:00Z",
        overview: {
          version: 1,
          goal: {
            title: "Ship Onyx Workbench Swarm Board",
            line: "Overview, Live Roster, and Hive graph wired to host telemetry",
          },
          tasks: [
            {
              id: "task-ui",
              title: "Render structured overview",
              owners: ["p3-orchestration"],
              state: "active",
              progress: { done: 2, total: 3 },
              note: "Hive graph next",
            },
            {
              id: "task-rpc",
              title: "Verify RPC contract",
              owners: ["p3-rpc"],
              state: "blocked",
              note: "Waiting for schema confirmation",
            },
            {
              id: "task-unstated",
              title: "Pending triage task",
              owners: ["coordinator"],
            },
          ],
          threads: [
            {
              id: "th-ui",
              title: "Frontend Delivery",
              goal: "Ship board views",
              tasks: ["task-ui"],
            },
          ],
        },
      },
      hostStats: {
        busy: true,
        toolEvents: 14,
        toolFailures: 2,
        errors: 1,
      },
    };

    rerender(<SwarmBoardView state={stateWithOverview} />);
    expect(screen.getByTestId("swarm-overview-revision").textContent).toContain("rev #4");
    expect(screen.getByTestId("swarm-overview-goal").textContent).toContain(
      "Ship Onyx Workbench Swarm Board",
    );
    expect(screen.getByTestId("swarm-overview-thread-th-ui").textContent).toContain(
      "Frontend Delivery",
    );

    const uiTask = screen.getByTestId("swarm-overview-task-task-ui");
    expect(uiTask.getAttribute("data-task-state")).toBe("active");
    expect(uiTask.textContent).toContain("2/3");
    expect(uiTask.textContent).toContain("@p3-orchestration");
    expect(uiTask.textContent).toContain("Hive graph next");

    const unstatedTask = screen.getByTestId("swarm-overview-task-task-unstated");
    expect(unstatedTask.getAttribute("data-task-state")).toBe("unspecified");

    expect(screen.getByTestId("swarm-host-stats").textContent).toContain("14 tools");
    expect(screen.getByTestId("swarm-host-tool-failures").textContent).toContain("2 failed");
    expect(screen.getByTestId("swarm-host-errors").textContent).toContain("1 err");
  });

  it("renders the Hive mention graph with weighted edges and supports inline Add/Switch/Kill roster controls", async () => {
    const onAddWorker = vi.fn();
    const onSwitchWorkerModel = vi.fn();
    const onKillWorker = vi.fn();
    const onSelectWorker = vi.fn();

    const stateWithChannel: SwarmBoardState = {
      ...mockBoardState,
      messages: [
        ...mockBoardState.messages,
        {
          seq: 4,
          sender: "p3-orchestration",
          text: "@#frontend-ui @coordinator synced graph styles",
          createdAt: "2026-12-03T18:12:00Z",
          threadId: "t-dag",
        },
      ],
    };

    render(
      <SwarmBoardView
        state={stateWithChannel}
        onAddWorker={onAddWorker}
        onSwitchWorkerModel={onSwitchWorkerModel}
        onKillWorker={onKillWorker}
        onSelectWorker={onSelectWorker}
      />,
    );

    // @#channel token rendered on Board feed
    expect(screen.getByRole("button", { name: "@#frontend-ui" })).toBeTruthy();

    // Switch to Graph tab -> Hive honeycomb renders first, then Mentions network graph
    fireEvent.click(screen.getByTestId("swarm-tab-graph"));
    expect(screen.getByTestId("swarm-hive-honeycomb")).toBeTruthy();
    expect(screen.getByTestId("swarm-honeycomb-cell-coordinator")).toBeTruthy();
    expect(screen.getByTestId("swarm-honeycomb-cell-p3-orchestration")).toBeTruthy();

    fireEvent.click(screen.getByTestId("swarm-graph-mode-mentions"));
    expect(screen.getByTestId("swarm-hive-graph")).toBeTruthy();
    expect(screen.getByTestId("swarm-hive-node-coordinator")).toBeTruthy();
    expect(screen.getByTestId("swarm-hive-node-p3-orchestration")).toBeTruthy();
    expect(screen.getByTestId("swarm-hive-edge-p3-orchestration-p3-rpc")).toBeTruthy();
    expect(
      screen.getByTestId("swarm-hive-edge-p3-orchestration-coordinator").getAttribute("data-weight"),
    ).toBe("1");

    // Clicking a node invokes onSelectWorker and opens inline Worker Inspector
    fireEvent.click(screen.getByTestId("swarm-hive-node-p3-rpc"));
    expect(onSelectWorker).toHaveBeenCalledWith(
      expect.objectContaining({ name: "p3-rpc" }),
    );
    expect(screen.getByTestId("swarm-worker-inspector").textContent).toContain("@p3-rpc");

    // Switch to Members tab -> roster table + inline Add / Switch Model / Kill
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    expect(screen.getByTestId("swarm-members-table")).toBeTruthy();
    expect(screen.getByTestId("swarm-member-row-p3-orchestration")).toBeTruthy();

    // Inline + Add Worker
    fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
    fireEvent.change(screen.getByTestId("swarm-add-worker-name"), {
      target: { value: "verifier" },
    });
    fireEvent.change(screen.getByTestId("swarm-add-worker-model"), {
      target: { value: "custom-fast" },
    });
    fireEvent.change(screen.getByTestId("swarm-add-worker-workspace"), {
      target: { value: "branch" },
    });
    fireEvent.change(screen.getByTestId("swarm-add-worker-brief"), {
      target: { value: "Run verification suite" },
    });
    fireEvent.click(screen.getByTestId("swarm-add-worker-submit"));
    expect(onAddWorker).toHaveBeenCalledWith({
      name: "verifier",
      model: "custom-fast",
      workspaceMode: "branch",
      brief: "Run verification suite",
    });

    // Inline Switch Model on p3-orchestration
    fireEvent.click(screen.getByTestId("swarm-switch-model-btn-p3-orchestration"));
    fireEvent.change(screen.getByTestId("swarm-switch-model-input-p3-orchestration"), {
      target: { value: "next-gen-model" },
    });
    fireEvent.click(screen.getByTestId("swarm-switch-model-save-p3-orchestration"));
    expect(onSwitchWorkerModel).toHaveBeenCalledWith("p3-orchestration", "next-gen-model");

    // Inline Kill on p3-rpc (and coordinator has no Kill button)
    expect(screen.queryByTestId("swarm-kill-worker-btn-coordinator")).toBeNull();
    fireEvent.click(screen.getByTestId("swarm-kill-worker-btn-p3-rpc"));
    expect(onKillWorker).toHaveBeenCalledWith("p3-rpc");
  });

  it("supports clickable @mention filter chips with All reset, working pulse indicator, and Enter submit", () => {
    const onSendMessage = vi.fn();
    const stateWithWorkspace: SwarmBoardState = {
      ...mockBoardState,
      workers: mockBoardState.workers.map((w) =>
        w.name === "p3-orchestration"
          ? ({ ...w, workspaceMode: "share" } as typeof w)
          : w,
      ),
    };

    render(
      <SwarmBoardView
        state={stateWithWorkspace}
        tasks={[
          { id: "tk-1", title: "Wire tiers", status: "done", dependsOn: [], threadId: "t-dag" },
          { id: "tk-2", title: "Polish badges", status: "inProgress", dependsOn: ["tk-1"], threadId: "t-dag" },
        ]}
        onSendMessage={onSendMessage}
      />,
    );

    // Working badge carries subtle animate-pulse-soft indicator & workspace metadata renders
    expect(
      screen.getByTestId("swarm-worker-pulse-p3-orchestration").className,
    ).toContain("animate-pulse-soft");
    expect(screen.getByTestId("swarm-worker-workspace-p3-orchestration").textContent).toContain(
      "worktree",
    );
    expect(screen.getByTestId("swarm-thread-tasks-t-dag").textContent).toContain("1/2 tasks");

    // Distinct target mention badge rendered on message #3
    expect(screen.getByTestId("swarm-message-targets-3").textContent).toContain("@p3-rpc");

    // Click @mention filter chip -> active state & filtered feed
    const allChip = screen.getByTestId("swarm-mention-filter-reset");
    const rpcChip = screen.getByTestId("swarm-mention-filter-p3-rpc");
    expect(allChip.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(rpcChip);
    expect(rpcChip.getAttribute("aria-pressed")).toBe("true");
    expect(allChip.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("swarm-message-2")).toBeNull();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();

    // Clicking "All" resets mention filter
    fireEvent.click(allChip);
    expect(allChip.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();

    // Composer Enter submits and Escape cancels reply banner
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    expect(screen.getByTestId("swarm-replying-banner")).toBeTruthy();
    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("swarm-replying-banner")).toBeNull();

    fireEvent.change(input, { target: { value: "@p3-orchestration Ready for check" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "@p3-orchestration Ready for check",
        mentions: ["p3-orchestration"],
      }),
    );
  });

  it("supports all 5 underline tabs, Graph Task DAG mode, Raw JSON inspector, maximize toggle, Done/Decisions filters, and verbose message folding", () => {
    const verboseText = [
      "You have just started. Your assignment (recorded on the board as #9):",
      "MANDATORY RULES: Keep all features intact and verify tests.",
      "Strict Ownership: src/components/orchestration/*",
      "Line 4 technical payload details",
      "Line 5 more system boilerplate",
      "Line 6 verification steps",
      "Line 7 extra technical instructions",
    ].join("\n");

    const richState: SwarmBoardState = {
      ...mockBoardState,
      messages: [
        ...mockBoardState.messages,
        {
          seq: 4,
          sender: "coordinator",
          text: "@p3-rpc [decision] Approved schema v2 for host IDs.",
          createdAt: "2026-12-03T18:14:00Z",
          threadId: "t-rpc",
        },
        {
          seq: 5,
          sender: "coordinator",
          text: verboseText,
          createdAt: "2026-12-03T18:15:00Z",
          threadId: "t-dag",
        },
      ],
    };

    const onExportGraphSvg = vi.fn();
    render(
      <SwarmBoardView
        state={richState}
        onExportGraphSvg={onExportGraphSvg}
        tasks={[
          { id: "tk-1", title: "Wire tiers", status: "done", dependsOn: [], threadId: "t-dag" },
          { id: "tk-2", title: "Polish badges", status: "inProgress", dependsOn: ["tk-1"], threadId: "t-dag" },
        ]}
      />,
    );

    // 5 tabs present
    expect(screen.getByTestId("swarm-tab-overview")).toBeTruthy();
    expect(screen.getByTestId("swarm-tab-board")).toBeTruthy();
    expect(screen.getByTestId("swarm-tab-members")).toBeTruthy();
    expect(screen.getByTestId("swarm-tab-graph")).toBeTruthy();
    expect(screen.getByTestId("swarm-tab-raw")).toBeTruthy();

    // Maximize / expand toggle
    const expandBtn = screen.getByTestId("swarm-expand-toggle");
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-expanded")).toBe("false");
    fireEvent.click(expandBtn);
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-expanded")).toBe("true");
    fireEvent.click(expandBtn);
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-expanded")).toBe("false");

    // Verbose technical message folded by default with expandable details toggle
    const detailsToggle = screen.getByTestId("swarm-message-details-toggle-5");
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("swarm-message-5").textContent).not.toContain("Line 7 extra technical instructions");
    fireEvent.click(detailsToggle);
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("swarm-message-5").textContent).toContain("Line 7 extra technical instructions");

    // Board category filters: Done and Decisions
    fireEvent.click(screen.getByTestId("swarm-board-filter-done"));
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-4")).toBeNull();

    fireEvent.click(screen.getByTestId("swarm-board-filter-decisions"));
    expect(screen.getByTestId("swarm-message-4")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-3")).toBeNull();

    // Graph -> Export SVG pill works on Hive mode, then Task DAG sub-mode renders integrated TaskDagDock
    fireEvent.click(screen.getByTestId("swarm-tab-graph"));
    fireEvent.click(screen.getByTestId("swarm-graph-export"));
    expect(onExportGraphSvg).toHaveBeenCalledWith(expect.stringContaining("<svg"), "hive");

    fireEvent.click(screen.getByTestId("swarm-graph-mode-dag"));
    expect(screen.getByTestId("task-dag-dock")).toBeTruthy();
    expect(screen.getByTestId("dag-node-tk-1")).toBeTruthy();
    expect(screen.getByTestId("dag-node-tk-2")).toBeTruthy();

    // Raw tab renders live JSON inspector + copy button + scope toggles
    fireEvent.click(screen.getByTestId("swarm-tab-raw"));
    expect(screen.getByTestId("swarm-raw-panel")).toBeTruthy();
    expect(screen.getByTestId("swarm-raw-json").textContent).toContain('"swarmId": "swarm-1"');
    expect(screen.getByTestId("swarm-raw-copy")).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-raw-scope-plan"));
    expect(screen.getByTestId("swarm-raw-json").textContent).toContain('"Wire tiers"');
  });
});
