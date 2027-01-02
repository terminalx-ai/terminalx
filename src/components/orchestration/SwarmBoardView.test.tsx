import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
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
import { answerConfirm, pendingConfirm } from "@/lib/confirm";
import type { SwarmBoardState } from "@/lib/swarmBoard";
import { resetSwarmBoards, showSwarmAgent } from "@/lib/swarmBoardMemory";
const machineProjects = vi.hoisted(() => ({ machines: {} as Record<string, { projects: { projectId: string; name: string; archived: boolean }[] }> }));
vi.mock("@/lib/machineCatalog", async (original) => ({ ...(await original<typeof import("@/lib/machineCatalog")>()), useMachineCatalog: () => machineProjects }));
const machineStore = vi.hoisted(() => ({ machines: [] as { machineId: string; name: string }[], states: {} as Record<string, { state: string }> }));
vi.mock("@/lib/machineConnections", async (original) => ({ ...(await original<typeof import("@/lib/machineConnections")>()), useMachineConnections: () => ({ ready: true, connections: {}, attachErrors: {}, error: null, ...machineStore }) }));
import { SwarmBoardView, type SwarmRunHistoryItem } from "./SwarmBoardView";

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
  resetSwarmBoards();
});

describe("SwarmBoardView (Single-Column 5-Tab Layout)", () => {
  /** The raw data is behind the header's menu: few come for it. */
  const openRaw = () => {
    fireEvent.pointerDown(screen.getByTestId("swarm-more"), { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByTestId("swarm-tab-raw"));
  };

  it("serializes only the latest snapshot when the Raw inspector is visible", () => {
    const serialize = vi.fn((revision: number) => ({ revision }));
    const view = (revision: number) => (
      <SwarmBoardView
        state={{ ...mockBoardState, lastReadSeq: revision }}
        rawPayload={{ toJSON: () => serialize(revision) }}
      />
    );
    const { rerender } = render(view(1));
    rerender(view(2));
    expect(serialize).not.toHaveBeenCalled();
    openRaw();
    expect(screen.getByTestId("swarm-raw-json").textContent).toContain('"revision": 2');
    rerender(view(3));
    expect(screen.getByTestId("swarm-raw-json").textContent).toContain('"revision": 3');
    fireEvent.click(screen.getByTestId("swarm-tab-overview"));
    serialize.mockClear();
    rerender(view(4));
    expect(serialize).not.toHaveBeenCalled();
  });

  it("comes back on the tab last shown for that team, and on the overview for another", () => {
    const selected = (tab: string) => screen.getByTestId(`swarm-tab-${tab}`).getAttribute("aria-selected");
    const first = render(<SwarmBoardView state={mockBoardState} />);
    expect(selected("overview")).toBe("true");
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    first.unmount();

    const other = render(<SwarmBoardView state={{ ...mockBoardState, swarmId: "swarm-other" }} />);
    expect(selected("overview")).toBe("true");
    other.unmount();

    render(<SwarmBoardView state={mockBoardState} />);
    expect(selected("board")).toBe("true");
  });

  it.each([
    ["without the app", false],
    ["with the app", true],
  ])("offers for a team led on another machine %s only what that machine can use", async (_, hasWindow) => {
    machineStore.machines = [{ machineId: "m-1", name: "Laptop" }];
    try {
      const onAddWorker = vi.fn().mockResolvedValue(undefined);
      render(<SwarmBoardView state={mockBoardState} initialTab="members" onAddWorker={onAddWorker} ledElsewhere={{ name: "Orders VM", hasWindow }} defaultMachineTarget={{ kind: "machine", hostId: "m-1" }} />);
      fireEvent.click(within(screen.getByTestId("swarm-member-row-coordinator")).getByRole("button"));
      expect(screen.getByTestId("swarm-member-actions-coordinator").textContent).not.toContain("On this computer");
      fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
      const target = screen.queryByTestId("swarm-add-worker-target") as HTMLSelectElement | null;
      if (hasWindow) {
        expect(Array.from(target!.options, (option) => option.value)).toEqual(["local", "auto"]);
        expect([target!.value, target!.options[0]!.textContent]).toEqual(["local", "On Orders VM"]);
      } else {
        expect(target).toBeNull();
        expect(screen.getByTestId("swarm-add-worker-place").textContent).toBe("Runs on Orders VM, where this team is led.");
      }
      fireEvent.change(screen.getByTestId("swarm-add-worker-name"), { target: { value: "verifier" } });
      fireEvent.change(screen.getByTestId("swarm-add-worker-brief"), { target: { value: "Run the checks" } });
      fireEvent.click(screen.getByTestId("swarm-add-worker-submit"));
      await waitFor(() => expect(onAddWorker).toHaveBeenCalledOnce());
      expect(onAddWorker.mock.calls[0][0].machineTarget).toEqual(hasWindow ? { kind: "local", hostId: "local" } : undefined);
    } finally {
      machineStore.machines = [];
    }
  });

  it("keeps a message that could not be sent, and says why", async () => {
    const onSendMessage = vi.fn().mockRejectedValueOnce("internal: The team is on another machine.").mockResolvedValueOnce(null);
    render(<SwarmBoardView state={mockBoardState} initialTab="board" onSendMessage={onSendMessage} />);
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    const input = () => screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    fireEvent.change(input(), { target: { value: "@p3-rpc please go on" } });
    fireEvent.click(screen.getByTestId("swarm-composer-send"));
    const form = await screen.findByTestId("swarm-composer-form");
    expect((await within(form).findByRole("alert")).textContent).toBe("Not sent. The team is on another machine.");
    expect(input().value).toBe("@p3-rpc please go on");
    expect(screen.getByTestId("swarm-replying-banner").textContent).toContain("#2");

    fireEvent.click(screen.getByTestId("swarm-composer-send"));
    await waitFor(() => expect(onSendMessage).toHaveBeenCalledTimes(2));
    expect(onSendMessage.mock.calls[1][0]).toMatchObject({ text: "@p3-rpc please go on", replyToSeq: 2 });
    await waitFor(() => expect(input().value).toBe(""));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that a message may have arrived when no answer came", async () => {
    render(<SwarmBoardView state={mockBoardState} initialTab="board" onSendMessage={vi.fn().mockRejectedValue(new Error("RPC timed out: swarm.postMessage"))} />);
    fireEvent.click(screen.getByTestId("swarm-compose-toggle"));
    fireEvent.change(screen.getByTestId("swarm-composer-input"), { target: { value: "@p3-rpc go on" } });
    fireEvent.click(screen.getByTestId("swarm-composer-send"));
    expect((await screen.findByRole("alert")).textContent).toBe("It may not have arrived. Look at the messages before you send it again.");
  });

  it("keeps what is being written and the reading place when the board is drawn anew, for that team alone", async () => {
    let refuse = (_: Error) => {};
    const onSendMessage = vi.fn(() => new Promise((_, reject) => { refuse = reject; }));
    const board = (swarmId = "swarm-1") => <SwarmBoardView state={{ ...mockBoardState, swarmId }} initialTab="board" onSendMessage={onSendMessage} onAddWorker={vi.fn()} />;
    const first = render(board());
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    fireEvent.change(screen.getByTestId("swarm-composer-input"), { target: { value: "@p3-rpc half a thought" } });
    fireEvent.click(screen.getByTestId("swarm-composer-send"));
    const feed = screen.getByTestId("swarm-feed");
    Object.defineProperties(feed, { scrollHeight: { value: 2000 }, clientHeight: { value: 400 }, scrollTop: { value: 300, writable: true } });
    fireEvent.scroll(feed);
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
    fireEvent.change(screen.getByTestId("swarm-add-worker-name"), { target: { value: "verifier" } });
    first.unmount();
    // The refusal comes while nobody looks.
    await act(async () => refuse(new Error("No such team.")));

    const other = render(board("swarm-other"));
    expect(screen.queryByTestId("swarm-composer-form")).toBeNull();
    other.unmount();

    render(board());
    expect((screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement).value).toBe("@p3-rpc half a thought");
    expect(screen.getByRole("alert").textContent).toBe("Not sent. No such team.");
    expect(screen.getByTestId("swarm-replying-banner").textContent).toContain("#2");
    expect(screen.getByTestId("swarm-feed").scrollTop).toBe(300);
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    expect((screen.getByTestId("swarm-add-worker-name") as HTMLInputElement).value).toBe("verifier");
  });

  it("shows an agent whose chat waits for the person first on Overview, once, and not as working", () => {
    const onOpenWorkerTab = vi.fn();
    const workers = mockBoardState.workers.map((w) => (w.name === "p3-orchestration" ? { ...w, state: "working" as const, tabId: "tab-orch" } : w));
    const waiting = new Set(["p3-orchestration"]);
    const { rerender } = render(<SwarmBoardView state={{ ...mockBoardState, workers }} waitingHandles={waiting} questionPending onOpenWorkerTab={onOpenWorkerTab} />);
    const needs = screen.getByTestId("swarm-overview-needs-you");
    expect(screen.getByTestId("swarm-overview-needs-you-count").textContent).toBe("1");
    expect(within(needs).getByTestId("swarm-overview-agent-p3-orchestration").textContent).toContain("Its chat waits for your answer");
    expect(screen.getAllByTestId("swarm-overview-agent-p3-orchestration")).toHaveLength(1);
    expect(screen.getByTestId("swarm-worker-pulse-p3-orchestration").getAttribute("data-status-pinwheel")).toBe("needs-you");
    fireEvent.click(within(needs).getByRole("button"));
    expect(onOpenWorkerTab).toHaveBeenCalledWith(expect.objectContaining({ name: "p3-orchestration" }));

    rerender(<SwarmBoardView state={{ ...mockBoardState, workers }} waitingHandles={new Set()} onOpenWorkerTab={onOpenWorkerTab} />);
    expect(screen.queryByTestId("swarm-overview-needs-you")).toBeNull();
  });

  it("shows only the chosen agent's work on Overview", () => {
    const workers = mockBoardState.workers.map((w) => ({ ...w, state: w.name === "p3-rpc" ? ("waiting" as const) : ("working" as const) }));
    render(<SwarmBoardView state={{ ...mockBoardState, workers }} />);
    expect(screen.getByTestId("swarm-overview-running").textContent).toContain("p3-orchestration");
    fireEvent.click(screen.getByTestId("swarm-worker-card-p3-rpc"));
    expect(screen.queryByTestId("swarm-overview-running")).toBeNull();
  });

  it("lists work that was handed in under To review, counts it, and the map says the same as Overview", () => {
    const state: SwarmBoardState = {
      ...mockBoardState,
      workers: mockBoardState.workers.map((w) => (w.name === "p3-rpc" ? { ...w, state: "killed" as const } : w)),
      overview: { revision: 1, source: "coordinator", updatedAt: "2026-12-03T18:20:00Z", overview: { version: 1, goal: { title: "Goal" },
        tasks: [
          { id: "t-in", title: "Read the schema", owners: ["p3-orchestration"], state: "review" },
          { id: "t-cut", title: "Write the calls", owners: ["p3-rpc"], state: "active" },
          { id: "t-left", title: "Check the calls", owners: ["p3-rpc"], state: "review" },
        ],
        threads: [{ id: "th-a", title: "Schema", tasks: ["t-in", "t-left"] }, { id: "th-b", title: "Calls", tasks: ["t-cut"] }] } },
    };
    render(<SwarmBoardView state={state} />);
    expect(screen.getByTestId("swarm-overview-review").textContent).toContain("Read the schema");
    // Handed in before its agent was taken off: still to review, not failed.
    expect(screen.getByTestId("swarm-overview-review").textContent).toContain("Check the calls");
    expect(screen.queryByTestId("swarm-overview-running")?.textContent ?? "").not.toContain("Read the schema");
    expect(screen.getByTestId("swarm-overview-progress").textContent).toContain("0 of 3 done, 2 to review");
    expect(screen.getByTestId("swarm-overview-thread-th-a").textContent).toContain("To review");
    // Its agent was stopped in the middle: failed, on both.
    expect(screen.getByTestId("swarm-overview-task-t-cut").getAttribute("data-task-state")).toBe("failed");
    fireEvent.click(screen.getByTestId("swarm-tab-graph"));
    expect(screen.getByTestId("swarm-honeycomb-group-th-a").textContent).toContain("2 to review");
    expect(screen.getByTestId("swarm-honeycomb-status-th-b").querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel")).toBe("failed");
  });

  it("leaves someone who reads older messages where they are, and offers the way to the newest", () => {
    const feedAt = (el: HTMLElement, top: number) => {
      Object.defineProperties(el, { scrollHeight: { value: 2000, configurable: true }, clientHeight: { value: 400, configurable: true }, scrollTop: { value: top, writable: true, configurable: true } });
      fireEvent.scroll(el);
    };
    const more = (n: number): SwarmBoardState => ({ ...mockBoardState, messages: [...mockBoardState.messages, ...Array.from({ length: n }, (_, i) => ({ seq: 10 + i, sender: "p3-rpc", text: `Step ${i}`, createdAt: "2026-12-03T18:30:00Z" }))] });
    const { rerender } = render(<SwarmBoardView state={more(1)} initialTab="board" />);
    const feed = screen.getByTestId("swarm-feed");
    feedAt(feed, 300);
    rerender(<SwarmBoardView state={more(2)} initialTab="board" />);
    expect(feed.scrollTop).toBe(300);
    fireEvent.click(screen.getByTestId("swarm-feed-to-end"));
    expect(feed.scrollTop).toBe(2000);
    expect(screen.queryByTestId("swarm-feed-to-end")).toBeNull();
    feedAt(feed, 1600);
    rerender(<SwarmBoardView state={more(3)} initialTab="board" />);
    expect(feed.scrollTop).toBe(2000);
  });

  it("takes the replay keys only in the map, and leaves a focused button its Space", () => {
    render(<><button type="button">Beside</button><SwarmBoardView state={mockBoardState} initialTab="graph" /></>);
    const said = () => screen.getByTestId("swarm-replay-telemetry").textContent;
    const live = said();
    for (const key of ["ArrowLeft", "Home", " "]) expect(fireEvent.keyDown(screen.getByText("Beside"), { key })).toBe(true);
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    fireEvent.keyDown(screen.getByTestId("swarm-graph-mode-hive"), { key: " " });
    expect(said()).toBe(live);
    fireEvent.keyDown(screen.getByTestId("swarm-graph-panel"), { key: "ArrowLeft" });
    expect(said()).toContain("2 of 3");
  });

  it("keeps names apart where there is little room, offers every agent at work to write to, and says what is unread", () => {
    const names = ["review-api", "review-ui", "review-docs", "review-build", "release-notes", "review-tests", "review-types"];
    const like = mockBoardState.workers[1];
    const onMarkRead = vi.fn();
    const workers = [mockBoardState.workers[0], ...names.map((name) => ({ ...like, id: name, name, state: name === "review-types" ? ("killed" as const) : ("waiting" as const) }))];
    render(<SwarmBoardView state={{ ...mockBoardState, workers }} onSendMessage={vi.fn()} onMarkRead={onMarkRead} />);
    const tile = screen.getByTestId("swarm-worker-card-review-api");
    expect([tile.textContent, tile.title, tile.getAttribute("aria-label")]).toEqual(["api", "@review-api", "@review-api, Ready for more"]);
    expect(screen.getByTestId("swarm-worker-card-release-notes").textContent).toBe("release-notes");

    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    fireEvent.click(screen.getByTestId("swarm-compose-toggle"));
    expect(screen.getByTestId("swarm-mention-pill-review-tests")).toBeTruthy();
    expect(screen.queryByTestId("swarm-mention-pill-review-types")).toBeNull();
    // Without opening the filters.
    fireEvent.click(screen.getByTestId("swarm-mark-read"));
    expect(onMarkRead).toHaveBeenCalledOnce();
  });

  it("can be reached by keyboard while the raw data is open", () => {
    render(<SwarmBoardView state={mockBoardState} initialTab="raw" />);
    expect(screen.getAllByRole("tab").filter((tab) => tab.tabIndex === 0)).toHaveLength(1);
  });

  it("asks which project an agent is for on a paired machine that has several, and only there", async () => {
    machineStore.machines = [{ machineId: "m-many", name: "Studio" }, { machineId: "m-one", name: "Laptop" }];
    machineProjects.machines = {
      "m-many": { projects: [{ projectId: "p-1", name: "web", archived: false }, { projectId: "p-2", name: "api", archived: false }, { projectId: "p-3", name: "old", archived: true }] },
      "m-one": { projects: [{ projectId: "p-9", name: "docs", archived: false }] },
    };
    try {
      const onAddWorker = vi.fn().mockResolvedValue(undefined);
      render(<SwarmBoardView state={mockBoardState} initialTab="members" onAddWorker={onAddWorker} />);
      fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
      const field = (id: string) => screen.getByTestId(`swarm-add-worker-${id}`) as HTMLSelectElement;
      const set = (id: string, value: string) => fireEvent.change(field(id), { target: { value } });
      const asked = () => screen.queryByTestId("swarm-add-worker-project");
      set("name", "verifier");
      set("brief", "Run the checks");
      for (const target of ["local", "auto", "machine:m-one"]) {
        set("target", target);
        expect(asked()).toBeNull();
        expect(field("submit").disabled).toBe(false);
      }

      set("target", "machine:m-many");
      expect(Array.from(field("project").options, (option) => option.textContent)).toEqual(["Project", "web", "api"]);
      expect([field("project").required, field("project").value, field("submit").disabled]).toEqual([true, "", true]);
      set("project", "p-2");
      expect(field("submit").disabled).toBe(false);
      // Another machine and back: the choice is made again.
      set("target", "machine:m-one");
      set("target", "machine:m-many");
      expect([field("project").value, field("submit").disabled]).toEqual(["", true]);
      set("project", "p-2");
      fireEvent.click(field("submit"));
      await waitFor(() => expect(screen.queryByTestId("swarm-add-worker-form")).toBeNull());
      expect(onAddWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ machineTarget: { kind: "machine", hostId: "m-many" }, project: "p-2" }));
    } finally {
      machineStore.machines = [];
      machineProjects.machines = {};
    }
  });

  it("says why an agent was not added, and keeps what was typed", async () => {
    const onAddWorker = vi.fn().mockRejectedValueOnce("internal: No device can run claude now.").mockResolvedValueOnce(undefined);
    render(<SwarmBoardView state={mockBoardState} initialTab="members" onAddWorker={onAddWorker} />);
    fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
    const field = (id: string) => screen.getByTestId(`swarm-add-worker-${id}`) as HTMLInputElement;
    fireEvent.change(field("name"), { target: { value: "verifier" } });
    fireEvent.change(field("brief"), { target: { value: "Run the checks" } });
    fireEvent.click(field("submit"));
    const form = screen.getByTestId("swarm-add-worker-form");
    expect((await within(form).findByRole("alert")).textContent).toBe("No device can run claude now.");
    expect([field("name").value, field("brief").value, field("submit").textContent]).toEqual(["verifier", "Run the checks", "Add agent"]);

    // The next try takes the old reason away.
    fireEvent.click(field("submit"));
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(screen.queryByTestId("swarm-add-worker-form")).toBeNull());
  });

  it("says on an agent's row why its model was not switched", async () => {
    const onSwitchWorkerModel = vi.fn().mockRejectedValue(new Error("The device does not answer."));
    render(<SwarmBoardView state={mockBoardState} initialTab="members" onSwitchWorkerModel={onSwitchWorkerModel} />);
    const row = screen.getByTestId("swarm-member-row-p3-orchestration");
    fireEvent.click(within(row).getByRole("button"));
    fireEvent.click(screen.getByTestId("swarm-switch-model-btn-p3-orchestration"));
    fireEvent.click(screen.getByTestId("swarm-switch-model-save-p3-orchestration"));
    expect((await within(row).findByRole("alert")).textContent).toBe("The device does not answer.");
    // The choice is still there to try again; leaving it takes the reason along.
    expect(screen.getByTestId("swarm-switch-model-save-p3-orchestration")).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says on an agent's row why it was not stopped", async () => {
    const onKillWorker = vi.fn().mockRejectedValue(new Error("The device does not answer."));
    render(<SwarmBoardView state={mockBoardState} initialTab="members" onKillWorker={onKillWorker} />);
    const row = screen.getByTestId("swarm-member-row-p3-rpc");
    fireEvent.click(within(row).getByRole("button"));
    fireEvent.click(screen.getByTestId("swarm-kill-worker-btn-p3-rpc"));
    await waitFor(() => expect(pendingConfirm()?.request.title).toBe("Stop @p3-rpc?"));
    await act(async () => answerConfirm(pendingConfirm()!.id, "action"));
    expect((await within(row).findByRole("alert")).textContent).toBe("The device does not answer.");
    expect(within(screen.getByTestId("swarm-member-row-p3-orchestration")).queryByRole("alert")).toBeNull();
  });

  it("says on an agent's row until when it waits for its usage limit, and does not show it at work", () => {
    const worker = { ...mockBoardState.workers[2], id: "a", name: "prices", state: "working" as const };
    const board = (limitUntil?: number): SwarmBoardState => ({ ...mockBoardState, workers: [mockBoardState.workers[0], { ...worker, limitUntil }] });
    const { rerender } = render(<SwarmBoardView state={board(Date.now() + 3_600_000)} initialTab="members" />);
    expect(screen.getByTestId("swarm-worker-limit-prices").textContent).toMatch(/^Waits for its limit, goes on at .*\d/);
    expect(screen.queryByTestId("swarm-worker-pulse-prices")).toBeNull();
    rerender(<SwarmBoardView state={board()} initialTab="members" />);
    expect(screen.queryByTestId("swarm-worker-limit-prices")).toBeNull();
    expect(screen.getByTestId("swarm-worker-pulse-prices")).toBeTruthy();
  });

  it("says on an agent's row that messages wait for it, and why, until it works again", () => {
    const like = mockBoardState.workers[2];
    const held = (reason: "noPlace" | "undelivered" | "restart", unread: number) => ({ since: "2026-12-03T18:20:00Z", unread, reason });
    const board = (state: "waiting" | "working"): SwarmBoardState => ({ ...mockBoardState, workers: [mockBoardState.workers[0], { ...like, id: "a", name: "queued", state, heldWake: held("noPlace", 2) }, { ...like, id: "b", name: "silent", state, heldWake: held("undelivered", 1) }, { ...like, id: "c", name: "cut", state, heldWake: held("restart", 0) }] });
    const { rerender } = render(<SwarmBoardView state={board("waiting")} initialTab="members" />);
    expect(screen.getByTestId("swarm-worker-held-queued").textContent).toBe("Waits for a free place2 messages unread");
    expect(screen.getByTestId("swarm-worker-held-silent").textContent).toBe("Could not be reached1 message unread");
    expect(screen.getByTestId("swarm-worker-held-cut").textContent).toBe("Cut off when TerminalX closed. Write to it to go on.");
    const groupOf = (handle: string) => screen.getByTestId(`swarm-member-row-${handle}`).closest("section")?.querySelector("h3")?.textContent;
    expect(["queued", "silent", "cut"].map(groupOf), "none of them is ready for more").toEqual(["Held up3", "Held up3", "Held up3"]);
    rerender(<SwarmBoardView state={board("working")} initialTab="members" />);
    expect(screen.queryByTestId("swarm-worker-held-queued")).toBeNull();
    expect(groupOf("queued")).toBe("Working3");
  });

  it("says on an agent's row that it is signed out, and does not call it ready for more", () => {
    const worker = { ...mockBoardState.workers[2], id: "a", name: "prices", state: "waiting" as const };
    const board = (unread: number): SwarmBoardState => ({ ...mockBoardState, workers: [mockBoardState.workers[0], { ...worker, heldWake: { since: "2026-12-03T18:20:00Z", unread, reason: "signedOut" } }] });
    const { rerender } = render(<SwarmBoardView state={board(0)} initialTab="members" />);
    expect(screen.getByTestId("swarm-worker-held-prices").textContent).toBe("Signed out");
    expect(screen.getByTestId("swarm-member-row-prices").closest("section")?.querySelector("h3")?.textContent).toBe("Held up1");
    rerender(<SwarmBoardView state={board(2)} initialTab="members" />);
    expect(screen.getByTestId("swarm-worker-held-prices").textContent).toBe("Signed out2 messages unread");
  });

  it("says of an agent that it could not finish or is stuck, wherever it works, and lets the person ask it to try again", async () => {
    const [lead, like] = mockBoardState.workers;
    const agent = (name: string, state: "waiting" | "working" | "killed" = "waiting") => ({ ...like, id: `m-${name}`, name, state, heldWake: null });
    const say = (seq: number, sender: string, text: string) => ({ seq, sender, text, createdAt: "2026-12-03T18:20:00Z", mentions: [] });
    const board = (gaveUp: "waiting" | "working" | "killed", more: ReturnType<typeof say>[] = []): SwarmBoardState => ({
      ...mockBoardState,
      workers: [lead, agent("gave-up", gaveUp), agent("stuck"), agent("free")],
      messages: [say(1, "gave-up", "[failed] The library has no such call."), say(2, "stuck", "@coordinator [blocked] Which port?"), say(3, "free", "[done] Ready"), say(4, "coordinator", "@gave-up why did it [failed]?"), ...more],
    });
    const sent: string[] = [];
    let refuse = true;
    const onSendMessage = vi.fn(async (draft: { text: string }) => {
      if (refuse) throw new Error("The background runtime is not attached.");
      sent.push(draft.text);
    });
    const view = (state: SwarmBoardState) => <SwarmBoardView state={state} initialTab="members" onSendMessage={onSendMessage} />;
    const { rerender } = render(view(board("waiting")));
    const groupOf = (handle: string) => screen.getByTestId(`swarm-member-row-${handle}`).closest("section")?.querySelector("h3")?.textContent;
    expect(["gave-up", "stuck", "free"].map(groupOf)).toEqual(["Held up2", "Held up2", "Ready for more1"]);
    expect(screen.getByTestId("swarm-worker-gave-up-gave-up").textContent).toBe("Could not finish");
    expect(within(screen.getByTestId("swarm-member-row-gave-up")).getByText(/The library has no such call/)).toBeTruthy();
    expect(screen.queryByTestId("swarm-try-again-stuck"), "only for the one that gave up").toBeNull();

    fireEvent.click(screen.getByTestId("swarm-try-again-gave-up"));
    expect((await screen.findByRole("alert")).textContent).toBe("The background runtime is not attached.");
    refuse = false;
    fireEvent.click(screen.getByTestId("swarm-try-again-gave-up"));
    await waitFor(() => expect(sent).toEqual(["@gave-up Try again. Read your last report first, and start from what stands now. If you need something for it, say what."]));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());

    // At work again, or with another last word, it is no longer said; one that was taken off has no button.
    rerender(view(board("working")));
    expect(groupOf("gave-up")).toBe("Working1");
    expect(screen.queryByTestId("swarm-try-again-gave-up")).toBeNull();
    rerender(view(board("waiting", [say(5, "gave-up", "[done] It works now.")])));
    expect(groupOf("gave-up")).toBe("Ready for more2");
    rerender(view(board("killed")));
    expect(screen.queryByTestId("swarm-try-again-gave-up")).toBeNull();
  });

  it("offers the messages that are older than those it has, also when none of these fits the search", () => {
    const onLoadEarlier = vi.fn();
    const view = (props: Partial<Parameters<typeof SwarmBoardView>[0]> = {}, earlierMessages = 1200) => (
      <SwarmBoardView state={{ ...mockBoardState, earlierMessages }} initialTab="board" onLoadEarlier={onLoadEarlier} {...props} />
    );
    const { rerender } = render(view());
    const button = () => screen.getByTestId<HTMLButtonElement>("swarm-feed-load-earlier");
    expect(button().textContent).toBe("Show earlier messages (1200 more)");
    fireEvent.click(button());
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    rerender(view({ loadingEarlier: true }));
    expect([button().textContent, button().disabled]).toEqual(["Reading…", true]);
    rerender(view({ earlierError: "The device does not answer." }));
    expect(screen.getByRole("alert").textContent).toBe("The device does not answer.");
    rerender(view({ state: { ...mockBoardState, messages: [], earlierMessages: 7 } }));
    expect(button().textContent).toBe("Show earlier messages (7 more)");
    rerender(view({}, 0));
    expect(screen.queryByTestId("swarm-feed-load-earlier")).toBeNull();
  });

  it("lists an agent that needs the person under Needs you, and under no other heading", () => {
    const [lead, first, ...rest] = mockBoardState.workers;
    const working = { ...mockBoardState, workers: [lead, { ...first, name: "asks", state: "working" as const }, { ...first, id: "m-busy", name: "busy", state: "working" as const }, ...rest] };
    const groupOf = (handle: string) => screen.getByTestId(`swarm-member-row-${handle}`).closest("section")?.querySelector("h3")?.textContent;
    const view = (waiting: string[]) => <SwarmBoardView state={working} initialTab="members" waitingHandles={new Set(waiting)} />;
    const { rerender } = render(view(["asks"]));
    expect(groupOf("asks")).toBe("Needs you1");
    expect(groupOf("busy")).toBe("Working1");
    expect(screen.queryByTestId("swarm-worker-pulse-asks")).toBeNull();

    rerender(view([]));
    expect(groupOf("asks")).toBe("Working2");
    expect(screen.getByTestId("swarm-worker-pulse-asks")).toBeTruthy();
  });

  it("opens on what the team is doing: the work, every task under its goal, and who is in it", () => {
    const onSelectWorker = vi.fn();
    render(<SwarmBoardView state={mockBoardState} isLive onSelectWorker={onSelectWorker} />);

    expect(screen.getByTestId("swarm-tab-overview").getAttribute("aria-selected")).toBe("true");
    // Only messages not read yet are counted: the other numbers change nothing anyone does next.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Messages2", "Agents", "Map"]);
    expect(screen.getByTestId("swarm-live-indicator").textContent).toContain("Live");

    // Clean header has no bloated status counter pills
    expect(screen.queryByTestId("swarm-status-counts")).toBeNull();

    // The goal is the header, said once.
    expect(screen.getAllByText("Phase 3 Delivery Swarm")).toHaveLength(1);
    expect(screen.getByTestId("swarm-overview-running").textContent).toContain("Working");
    expect(screen.getByTestId("swarm-overview-progress")).toBeTruthy();
    expect(screen.getByTestId("swarm-overview-thread-t-dag").textContent).toContain("Task DAG");
    expect(screen.getByTestId("swarm-overview-thread-t-rpc").textContent).toContain(
      "RPC Unification",
    );

    // The team featured card defaults to Coordinator; clicking worker tile selects it
    expect(screen.getByTestId("swarm-team-featured").textContent).toContain("Main agent");
    const orchTile = screen.getByTestId("swarm-worker-card-p3-orchestration");
    expect(screen.getByTestId("swarm-worker-pulse-p3-orchestration").getAttribute("data-status-pinwheel")).toBe("working");
    fireEvent.click(orchTile);
    expect(screen.getByTestId("swarm-team-featured").textContent).toContain("@p3-orchestration");
    // What it is shown on must not be covered by something else.
    expect(onSelectWorker).not.toHaveBeenCalled();
  });

  it("unfolds an agent's row where it stands, with its buttons, and has it unfolded when the board comes back", () => {
    const onSelectWorker = vi.fn();
    const board = () => <SwarmBoardView state={mockBoardState} isLive onSelectWorker={onSelectWorker} onKillWorker={vi.fn()} onSwitchWorkerModel={vi.fn()} />;
    const first = render(board());
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    const row = () => within(screen.getByTestId("swarm-member-row-p3-rpc")).getAllByRole("button")[0];
    fireEvent.click(row());
    expect(row().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("swarm-kill-worker-btn-p3-rpc")).toBeTruthy();
    expect(screen.getByTestId("swarm-switch-model-btn-p3-rpc")).toBeTruthy();
    expect(onSelectWorker).not.toHaveBeenCalled();

    // The panel showed something else for a while.
    first.unmount();
    render(board());
    expect(screen.getByTestId("swarm-tab-members").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("swarm-kill-worker-btn-p3-rpc")).toBeTruthy();

    // With the keyboard it folds and unfolds the same way.
    fireEvent.keyDown(row(), { key: "Enter" });
    expect(screen.queryByTestId("swarm-member-actions-p3-rpc")).toBeNull();
    fireEvent.keyDown(row(), { key: "Enter" });
    expect(screen.getByTestId("swarm-member-actions-p3-rpc")).toBeTruthy();
    expect(onSelectWorker).not.toHaveBeenCalled();
  });

  it("leads from the agent's card on Overview, and from its own page, to its unfolded row", () => {
    const onSelectWorker = vi.fn();
    const board = () => <SwarmBoardView state={mockBoardState} isLive onSelectWorker={onSelectWorker} onKillWorker={vi.fn()} />;
    const first = render(board());
    fireEvent.click(screen.getByTestId("swarm-worker-card-p3-orchestration"));
    fireEvent.click(screen.getByTestId("swarm-team-featured"));
    expect(screen.getByTestId("swarm-kill-worker-btn-p3-orchestration")).toBeTruthy();
    expect(onSelectWorker).not.toHaveBeenCalled();

    first.unmount();
    showSwarmAgent("swarm-1", "p3-rpc");
    render(board());
    expect(screen.getByTestId("swarm-kill-worker-btn-p3-rpc")).toBeTruthy();
    expect(screen.queryByTestId("swarm-member-actions-p3-orchestration")).toBeNull();
  });

  it("renders structured Overview facts (revision, goal, threads, tasks, progress, notes, and host telemetry)", () => {
    const { rerender } = render(<SwarmBoardView state={mockBoardState} />);

    // Without a published overview it says that no tasks are listed yet.
    expect(screen.getByTestId("swarm-overview-empty")).toBeTruthy();

    const stateWithOverview: SwarmBoardState = {
      ...mockBoardState,
      overview: {
        revision: 4,
        source: "coordinator",
        updatedAt: "2026-12-03T18:20:00Z",
        overview: {
          version: 1,
          goal: {
            title: "Ship the Swarm Board",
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
    expect(screen.queryByTestId("swarm-overview-empty")).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Ship the Swarm Board");
    expect(screen.getByTestId("swarm-overview-goal").textContent).toContain("Overview, Live Roster, and Hive graph wired to host telemetry");
    // The revision is for whoever asks: in the tooltip of the time.
    expect(screen.getByTestId("swarm-overview-updated").title).toContain("revision 4");
    expect(screen.getByTestId("swarm-overview-progress").textContent).toContain("0 of 3 done");
    expect(screen.getByTestId("swarm-overview-thread-th-ui").textContent).toContain(
      "Frontend Delivery",
    );

    const uiTask = screen.getByTestId("swarm-overview-task-task-ui");
    expect(uiTask.getAttribute("data-task-state")).toBe("active");
    expect(uiTask.textContent).toContain("2/3");
    expect(uiTask.textContent).toContain("p3-orchestration");
    expect(uiTask.textContent).toContain("Hive graph next");

    const unstatedTask = screen.getByTestId("swarm-overview-task-task-unstated");
    expect(unstatedTask.getAttribute("data-task-state")).toBe("unspecified");

    expect(screen.getByTestId("swarm-host-stats").textContent).toBe("14 tool calls so far, 2 failed, 1 error.");
    expect(screen.getByTestId("swarm-host-tool-failures").textContent).toContain("2 failed");
    expect(screen.getByTestId("swarm-host-errors").textContent).toContain("1 error");
  });

  it("renders full-width Board feed with collapsible filter popover, search, member chips, and on-demand reply composer", () => {
    const onSendMessage = vi.fn();
    const onMarkRead = vi.fn();

    render(
      <SwarmBoardView
        state={mockBoardState}
        initialTab="board"
        onSendMessage={onSendMessage}
        onMarkRead={onMarkRead}
      />,
    );

    // Full-width feed without permanent filter bar or permanent bottom composer
    expect(screen.getByTestId("swarm-message-1")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-targets-3").textContent).toContain("@p3-rpc");
    expect(screen.queryByTestId("swarm-filters-panel")).toBeNull();
    expect(screen.queryByTestId("swarm-composer-form")).toBeNull();

    // Open filter popover -> filter by thread, unread, and member pill
    fireEvent.click(screen.getByTestId("swarm-filter-toggle"));
    expect(screen.getByTestId("swarm-filters-panel")).toBeTruthy();

    fireEvent.change(screen.getByTestId("swarm-filter-thread"), { target: { value: "t-rpc" } });
    expect(screen.queryByTestId("swarm-message-1")).toBeNull();
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-3")).toBeNull();

    fireEvent.change(screen.getByTestId("swarm-filter-thread"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("swarm-filter-category"), { target: { value: "unread" } });
    expect(screen.queryByTestId("swarm-message-1")).toBeNull();
    expect(screen.getByTestId("swarm-message-2")).toBeTruthy();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();

    fireEvent.change(screen.getByTestId("swarm-search-input"), {
      target: { value: "MachineTarget" },
    });
    expect(screen.queryByTestId("swarm-message-2")).toBeNull();
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();

    // Mark read & reset filters
    fireEvent.click(screen.getByTestId("swarm-mark-read"));
    expect(onMarkRead).toHaveBeenCalledWith(3);
    fireEvent.click(screen.getByTestId("swarm-clear-filters"));
    fireEvent.click(screen.getByTestId("swarm-filter-toggle"));

    // Reply on message #2 opens on-demand composer with prefilled mention
    fireEvent.click(screen.getByTestId("swarm-reply-btn-2"));
    expect(screen.getByTestId("swarm-replying-banner").textContent).toContain(
      "Replying to #2 (@p3-rpc)",
    );
    const input = screen.getByTestId("swarm-composer-input") as HTMLTextAreaElement;
    expect(input.value).toBe("@p3-rpc (re #2) ");

    fireEvent.click(screen.getByTestId("swarm-mention-pill-p3-orchestration"));
    fireEvent.change(input, {
      target: { value: `${input.value}Please sync host schema.` },
    });
    fireEvent.click(screen.getByTestId("swarm-composer-send"));

    expect(onSendMessage).toHaveBeenCalledWith({
      text: "@p3-rpc (re #2) @p3-orchestration Please sync host schema.",
      threadId: "t-rpc",
      replyToSeq: 2,
      mentions: ["p3-rpc", "p3-orchestration"],
    });

    // Clicking an inline @mention filters the feed
    const msg3 = screen.getByTestId("swarm-message-3");
    const mentionBtns = within(msg3).getAllByRole("button", { name: "@p3-rpc" });
    fireEvent.click(mentionBtns[mentionBtns.length - 1]);
    expect(screen.getByTestId("active-mention-filter").textContent).toContain("@p3-rpc");
  });

  it("adds an agent, changes one's model, and stops one only once the person confirms", async () => {
    const onAddWorker = vi.fn();
    const onSwitchWorkerModel = vi.fn();
    const onKillWorker = vi.fn();

    const stateWithWorkspace: SwarmBoardState = {
      ...mockBoardState,
      workers: mockBoardState.workers.map((w) =>
        w.name === "p3-orchestration" ? { ...w, workspaceMode: "share" as const } : w,
      ),
    };

    render(
      <SwarmBoardView
        state={stateWithWorkspace}
        initialTab="members"
        onAddWorker={onAddWorker}
        onSwitchWorkerModel={onSwitchWorkerModel}
        onKillWorker={onKillWorker}
      />,
    );

    expect(screen.getByTestId("swarm-members-table")).toBeTruthy();
    const orchRow = screen.getByTestId("swarm-member-row-p3-orchestration");
    expect(orchRow.textContent).toContain("claude-sonnet-4-6");
    expect(orchRow.textContent).toContain("Swarm Board + Task DAG");

    // Inline + Add Worker via quiet '+' icon
    fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
    fireEvent.change(screen.getByTestId("swarm-add-worker-name"), {
      target: { value: "verifier" },
    });
    // Pick custom model + effort via ModelSelectionDialog
    fireEvent.click(screen.getByTestId("swarm-add-worker-model"));
    const addModelDialog = screen.getByTestId("swarm-add-worker-model-dialog");
    fireEvent.change(within(addModelDialog).getByTestId("swarm-add-worker-model-custom-input"), {
      target: { value: "custom-fast" },
    });
    fireEvent.click(within(addModelDialog).getByTestId("swarm-add-worker-model-effort-high"));
    fireEvent.click(within(addModelDialog).getByTestId("swarm-add-worker-model-apply"));
    // "share" works in the same checkout; only "branch" makes its own worktree.
    const workspaceSelect = screen.getByTestId("swarm-add-worker-workspace") as HTMLSelectElement;
    expect(Array.from(workspaceSelect.options, (o) => [o.value, o.textContent])).toEqual([
      ["inherit", "The main agent’s folder"],
      ["share", "One shared folder"],
      ["branch", "Its own branch"],
    ]);
    fireEvent.change(workspaceSelect, {
      target: { value: "branch" },
    });
    const targetSelect = screen.getByTestId("swarm-add-worker-target") as HTMLSelectElement;
    fireEvent.change(targetSelect, { target: { value: "auto" } });
    fireEvent.change(screen.getByTestId("swarm-add-worker-brief"), {
      target: { value: "Run verification suite" },
    });
    fireEvent.click(screen.getByTestId("swarm-add-worker-submit"));
    expect(onAddWorker).toHaveBeenCalledWith({
      name: "verifier",
      model: "custom-fast",
      effort: "high",
      workspaceMode: "branch",
      machineTarget: { kind: "auto", hostId: "auto" },
      brief: "Run verification suite",
    });

    // Click p3-orchestration row to reveal Switch Model + workspace metadata
    fireEvent.click(within(orchRow).getByRole("button"));
    expect(screen.getByTestId("swarm-worker-workspace-p3-orchestration").textContent).toContain(
      "One shared folder",
    );
    fireEvent.click(screen.getByTestId("swarm-switch-model-btn-p3-orchestration"));
    fireEvent.click(screen.getByTestId("swarm-switch-model-picker-p3-orchestration"));
    const switchDialog = screen.getByTestId("swarm-switch-model-picker-p3-orchestration-dialog");
    fireEvent.change(
      within(switchDialog).getByTestId("swarm-switch-model-picker-p3-orchestration-custom-input"),
      { target: { value: "next-gen-model" } },
    );
    fireEvent.click(within(switchDialog).getByTestId("swarm-switch-model-picker-p3-orchestration-apply"));
    fireEvent.click(screen.getByTestId("swarm-switch-model-save-p3-orchestration"));
    expect(onSwitchWorkerModel).toHaveBeenCalledWith("p3-orchestration", "next-gen-model");

    // Click coordinator row -> no Kill button; click p3-rpc row -> Kill works
    const coordRow = screen.getByTestId("swarm-member-row-coordinator");
    fireEvent.click(within(coordRow).getByRole("button"));
    expect(screen.queryByTestId("swarm-kill-worker-btn-coordinator")).toBeNull();

    const rpcRow = screen.getByTestId("swarm-member-row-p3-rpc");
    fireEvent.click(within(rpcRow).getByRole("button"));
    fireEvent.click(screen.getByTestId("swarm-kill-worker-btn-p3-rpc"));
    // Stopping an agent cannot be taken back, so it is asked first.
    await waitFor(() => expect(pendingConfirm()?.request.title).toBe("Stop @p3-rpc?"));
    expect(onKillWorker).not.toHaveBeenCalled();
    await act(async () => answerConfirm(pendingConfirm()!.id, "action"));
    expect(onKillWorker).toHaveBeenCalledWith("p3-rpc");
  });

  it("supports Graph (Hive, Mentions, DAG), Raw JSON inspector, expand toggle, Done/Decisions filters, and verbose message folding", () => {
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
          text: "@#frontend-ui @p3-rpc [decision] Approved schema v2 for host IDs.",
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
    const onSelectWorker = vi.fn();
    render(
      <SwarmBoardView
        state={richState}
        onExportGraphSvg={onExportGraphSvg}
        onSelectWorker={onSelectWorker}
        tasks={[
          { id: "tk-1", title: "Wire tiers", status: "done", dependsOn: [], threadId: "t-dag" },
          {
            id: "tk-2",
            title: "Polish badges",
            status: "inProgress",
            dependsOn: ["tk-1"],
            threadId: "t-dag",
          },
        ]}
      />,
    );

    // Expand / maximize toggle
    const expandBtn = screen.getByTestId("swarm-expand-toggle");
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-expanded")).toBe("false");
    fireEvent.click(expandBtn);
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-expanded")).toBe("true");
    fireEvent.click(expandBtn);
    expect(screen.getByTestId("swarm-board-view").getAttribute("data-expanded")).toBe("false");

    // Board: @#channel token, verbose folding, and Done/Decisions category filters
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    expect(screen.getByRole("button", { name: "@#frontend-ui" })).toBeTruthy();

    const detailsToggle = screen.getByTestId("swarm-message-details-toggle-5");
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("swarm-message-5").textContent).not.toContain(
      "Line 7 extra technical instructions",
    );
    fireEvent.click(detailsToggle);
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("swarm-message-5").textContent).toContain(
      "Line 7 extra technical instructions",
    );

    fireEvent.click(screen.getByTestId("swarm-filter-toggle"));
    fireEvent.change(screen.getByTestId("swarm-filter-category"), { target: { value: "done" } });
    expect(screen.getByTestId("swarm-message-3")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-4")).toBeNull();

    fireEvent.change(screen.getByTestId("swarm-filter-category"), {
      target: { value: "decisions" },
    });
    expect(screen.getByTestId("swarm-message-4")).toBeTruthy();
    expect(screen.queryByTestId("swarm-message-3")).toBeNull();

    // Graph -> Hive honeycomb, Export SVG, Mentions directed graph + inspector, and Task DAG
    fireEvent.click(screen.getByTestId("swarm-tab-graph"));
    expect(screen.getByTestId("swarm-hive-honeycomb")).toBeTruthy();
    expect(screen.getByTestId("swarm-honeycomb-cell-coordinator")).toBeTruthy();
    expect(screen.getByTestId("swarm-honeycomb-cell-p3-orchestration")).toBeTruthy();

    fireEvent.click(screen.getByTestId("swarm-graph-export"));
    expect(onExportGraphSvg).toHaveBeenCalledWith(expect.stringContaining("<svg"), "hive");

    fireEvent.click(screen.getByTestId("swarm-graph-mode-mentions"));
    expect(screen.getByTestId("swarm-hive-graph")).toBeTruthy();
    expect(screen.getByTestId("swarm-hive-node-coordinator")).toBeTruthy();
    expect(screen.getByTestId("swarm-hive-edge-p3-orchestration-p3-rpc")).toBeTruthy();

    fireEvent.click(screen.getByTestId("swarm-hive-node-p3-rpc"));
    expect(onSelectWorker).toHaveBeenCalledWith(expect.objectContaining({ name: "p3-rpc" }));
    expect(screen.getByTestId("swarm-worker-inspector").textContent).toContain("@p3-rpc");

    fireEvent.click(screen.getByTestId("swarm-graph-mode-dag"));
    expect(screen.getByTestId("task-dag-dock")).toBeTruthy();
    expect(screen.getByTestId("dag-node-tk-1")).toBeTruthy();
    expect(screen.getByTestId("dag-node-tk-2")).toBeTruthy();

    // Raw tab renders members.json, board.jsonl, view.json + Copy button
    openRaw();
    expect(screen.getByTestId("swarm-raw-panel")).toBeTruthy();
    expect(screen.getByTestId("swarm-raw-json").textContent).toContain('"swarmId": "swarm-1"');
    expect(screen.getByTestId("swarm-raw-copy")).toBeTruthy();
    fireEvent.click(screen.getByTestId("swarm-raw-scope-plan"));
    expect(screen.getByTestId("swarm-raw-json").textContent).toContain('"Wire tiers"');
  });

  it("offers Open tab on a Members row only for a worker that has an agent tab, and opens that worker's tab", () => {
    const onOpenWorkerTab = vi.fn();
    const onSelectWorker = vi.fn();
    const withTabs: SwarmBoardState = {
      ...mockBoardState,
      workers: mockBoardState.workers.map((w) =>
        w.name === "p3-orchestration" ? { ...w, sessionId: "sess-1", tabId: "tab-orch" } : w,
      ),
    };
    render(
      <SwarmBoardView state={withTabs} initialTab="members" onSelectWorker={onSelectWorker} onOpenWorkerTab={onOpenWorkerTab} />,
    );

    fireEvent.click(within(screen.getByTestId("swarm-member-row-p3-orchestration")).getByRole("button"));
    fireEvent.click(screen.getByTestId("swarm-open-tab-btn-p3-orchestration"));
    expect(onOpenWorkerTab).toHaveBeenCalledTimes(1);
    expect(onOpenWorkerTab.mock.calls[0][0]).toMatchObject({ name: "p3-orchestration", sessionId: "sess-1", tabId: "tab-orch" });

    // A worker with no tab of its own has nothing to open.
    fireEvent.click(within(screen.getByTestId("swarm-member-row-p3-rpc")).getByRole("button"));
    expect(screen.getByTestId("swarm-member-actions-p3-rpc")).toBeTruthy();
    expect(screen.queryByTestId("swarm-open-tab-btn-p3-rpc")).toBeNull();
  });

  it("never shows active overview tasks under Working or with a spinner when their owner is killed, stopped, or done", () => {
    const exitedSwarmState: SwarmBoardState = {
      ...mockBoardState,
      workers: [
        {
          id: "w-coord",
          name: "coordinator",
          model: "claude-opus-4-6",
          state: "killed",
          ownedSlice: "Integration, checks and single PR",
          machineTarget: { kind: "local", hostId: "local" },
        },
        {
          id: "w-stopped",
          name: "agents",
          model: "claude-sonnet-4-6",
          state: "stopped",
          ownedSlice: "Agent fixes",
          machineTarget: { kind: "local", hostId: "local" },
        },
        {
          id: "w-done",
          name: "signin",
          model: "claude-sonnet-4-6",
          state: "done",
          ownedSlice: "Signin fixes",
          machineTarget: { kind: "local", hostId: "local" },
        },
      ],
      overview: {
        revision: 2,
        source: "coordinator",
        updatedAt: "2026-12-05T15:58:00Z",
        overview: {
          version: 1,
          goal: { title: "One PR for the six open issues" },
          tasks: [
            {
              id: "task-pr",
              title: "Integration, checks and single PR",
              owners: ["coordinator"],
              state: "active",
            },
            {
              id: "task-stopped",
              title: "Verify stopped worker slice",
              owners: ["agents"],
              state: "active",
            },
            {
              id: "task-done",
              title: "Fix sign-in button layout",
              owners: ["signin"],
              state: "active",
            },
          ],
          threads: [
            {
              id: "th-triage",
              title: "Triage and pull request",
              tasks: ["task-pr", "task-stopped", "task-done"],
            },
          ],
        },
      },
    };

    const { container } = render(<SwarmBoardView state={exitedSwarmState} />);

    // No phantom Running card when every owner has exited/stopped/finished.
    expect(screen.queryByTestId("swarm-overview-running")).toBeNull();
    // Zero spinning loaders anywhere in the Overview tab.
    expect(container.querySelector(".animate-spin")).toBeNull();

    // Thread tasks reflect reconciled non-spinning states instead of "active".
    expect(screen.getByTestId("swarm-overview-task-task-pr").getAttribute("data-task-state")).toBe("failed");
    expect(screen.getByTestId("swarm-overview-task-task-stopped").getAttribute("data-task-state")).toBe("failed");
    expect(screen.getByTestId("swarm-overview-task-task-done").getAttribute("data-task-state")).toBe("done");
  });

  it("lists blocked tasks in their own Held up group, not under Working", () => {
    const state: SwarmBoardState = {
      ...mockBoardState,
      overview: {
        revision: 1,
        source: "coordinator",
        updatedAt: "2026-12-03T18:20:00Z",
        overview: {
          version: 1,
          goal: { title: "Goal" },
          tasks: [
            { id: "task-ui", title: "Render overview", owners: ["p3-orchestration"], state: "active" },
            {
              id: "task-rpc",
              title: "Verify RPC contract",
              owners: ["p3-rpc"],
              state: "blocked",
              note: "Waiting for schema",
            },
          ],
          threads: [],
        },
      },
    };
    render(<SwarmBoardView state={state} />);

    const running = screen.getByTestId("swarm-overview-running");
    expect(running.textContent).toContain("Render overview");
    expect(running.textContent).not.toContain("Verify RPC contract");
    expect(screen.getByTestId("swarm-overview-running-count").textContent).toBe("1");

    const blocked = screen.getByTestId("swarm-overview-blocked");
    expect(blocked.textContent).toContain("Held up");
    expect(blocked.textContent).toContain("Verify RPC contract");
    expect(blocked.textContent).toContain("Waiting for schema");
    expect(screen.getByTestId("swarm-overview-blocked-count").textContent).toBe("1");
  });

  it("lists tasks waiting on the person in their own calm Needs you group", () => {
    const state: SwarmBoardState = {
      ...mockBoardState,
      overview: {
        revision: 1,
        source: "coordinator",
        updatedAt: "2026-12-03T18:20:00Z",
        overview: {
          version: 1,
          goal: { title: "Goal" },
          tasks: [
            { id: "task-ui", title: "Render overview", owners: ["p3-orchestration"], state: "active" },
            {
              id: "task-rpc",
              title: "Verify RPC contract",
              owners: ["p3-rpc"],
              state: "blocked",
            },
            {
              id: "task-date",
              title: "Pick a release date",
              owners: ["p3-orchestration"],
              state: "needs_you",
              note: "Two options ready",
            },
            {
              id: "task-copy",
              title: "Approve the copy",
              owners: ["p3-rpc"],
              state: "needs_you",
            },
          ],
          threads: [],
        },
      },
    };
    render(<SwarmBoardView state={state} questionPending />);

    const needsYou = screen.getByTestId("swarm-overview-needs-you");
    expect(needsYou.textContent).toContain("Needs you");
    expect(needsYou.textContent).toContain("Pick a release date");
    expect(needsYou.textContent).toContain("Two options ready");
    expect(needsYou.textContent).toContain("Approve the copy");
    expect(screen.getByTestId("swarm-overview-needs-you-count").textContent).toBe("2");
    // An attention style, never the destructive one used for Blocked.
    expect(needsYou.innerHTML).toContain("warning");
    expect(needsYou.innerHTML).not.toContain("destructive");

    expect(screen.getByTestId("swarm-overview-running").textContent).not.toContain(
      "Pick a release date",
    );
    expect(screen.getByTestId("swarm-overview-running-count").textContent).toBe("1");
    expect(screen.getByTestId("swarm-overview-blocked").textContent).not.toContain(
      "Pick a release date",
    );
    expect(screen.getByTestId("swarm-overview-blocked-count").textContent).toBe("1");
    // Held up by another agent is no fault: neutral, and not the person's to answer.
    expect(screen.getByTestId("swarm-overview-blocked").innerHTML).not.toContain("text-warning");
  });

  it("lists a planned task that belongs to no shown thread under Other tasks", () => {
    render(
      <SwarmBoardView
        state={{ ...mockBoardState, overview: undefined }}
        tasks={[
          { id: "p-1", title: "Draw the graph", status: "inProgress", dependsOn: [], threadId: "t-dag" },
          { id: "p-2", title: "Write the changelog", status: "pending", dependsOn: [] },
          { id: "p-3", title: "Close the old thread", status: "pending", dependsOn: [], threadId: "t-gone" },
        ]}
      />,
    );
    const other = screen.getByTestId("swarm-overview-thread-unassigned-tasks");
    expect(other.textContent).toContain("Other tasks");
    const toggle = within(other).getAllByRole("button")[0];
    if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
    expect(other.textContent).toContain("Write the changelog");
    expect(other.textContent).toContain("Close the old thread");
    expect(other.textContent).not.toContain("Draw the graph");
  });

  it("rolls a thread whose open work waits on the person up to Needs you, and blocked still wins", () => {
    const overviewWith = (tasks: NonNullable<SwarmBoardState["overview"]>["overview"]["tasks"]) => ({
      ...mockBoardState,
      overview: {
        revision: 1,
        source: "coordinator" as const,
        updatedAt: "2026-12-03T18:20:00Z",
        overview: {
          version: 1 as const,
          goal: { title: "Goal" },
          tasks,
          threads: [{ id: "th-proof", title: "Verify + proof", tasks: tasks.map((t) => t.id) }],
        },
      },
    });

    const { unmount } = render(
      <SwarmBoardView
        state={overviewWith([
          { id: "t-shots", title: "Approve the screenshots", owners: ["p3-rpc"], state: "needs_you" },
          { id: "t-pr", title: "Open the PR", owners: ["p3-rpc"], state: "queued" },
          { id: "t-tests", title: "Run the tests", owners: ["p3-rpc"], state: "done" },
        ])}
        questionPending
      />,
    );
    const calm = screen.getByTestId("swarm-overview-thread-th-proof");
    expect(calm.textContent).toContain("Needs you");
    expect(calm.textContent).not.toContain("Held up");
    expect(calm.innerHTML).toContain("warning");
    expect(calm.innerHTML).not.toContain("destructive");
    unmount();

    const { rerender } = render(
      <SwarmBoardView
        state={overviewWith([
          { id: "t-shots", title: "Approve the screenshots", owners: ["p3-rpc"], state: "needs_you" },
          { id: "t-schema", title: "Wait for schema", owners: ["p3-rpc"], state: "blocked" },
        ])}
        questionPending
      />,
    );
    const blocked = screen.getByTestId("swarm-overview-thread-th-proof");
    expect(blocked.textContent).toContain("Held up");
    // Held up by another agent is not a fault, and not the person's to answer.
    expect(within(blocked).getByText("Held up").className).toContain("text-muted-foreground");

    rerender(<SwarmBoardView state={overviewWith([{ id: "t-build", title: "Build the app", owners: ["p3-rpc"], state: "failed" }])} />);
    const failed = screen.getByTestId("swarm-overview-thread-th-proof");
    expect(within(failed).getByText("Failed").className).toContain("text-destructive");
  });

  const withOverview = (
    tasks: NonNullable<SwarmBoardState["overview"]>["overview"]["tasks"],
    updatedAt = "2026-12-03T18:20:00Z",
  ): SwarmBoardState => ({
    ...mockBoardState,
    overview: {
      revision: 1,
      source: "coordinator",
      updatedAt,
      overview: {
        version: 1,
        goal: { title: "Goal" },
        tasks,
        threads: [{ id: "th-proof", title: "Verify + proof", tasks: tasks.map((t) => t.id) }],
      },
    },
  });
  const glyphOf = (testId: string) =>
    screen.getByTestId(testId).querySelector("[data-status-pinwheel]")?.getAttribute("data-status-pinwheel");

  it("marks overview tasks with the shared status pinwheel: busy turns, finished stands still, blocked on a worker is neutral", () => {
    const { container } = render(
      <SwarmBoardView
        state={withOverview([
          { id: "t-run", title: "Render overview", owners: ["p3-orchestration"], state: "active" },
          { id: "t-done", title: "Run the tests", owners: ["p3-orchestration"], state: "done" },
          { id: "t-fail", title: "Build the app", owners: ["p3-orchestration"], state: "failed" },
          { id: "t-wait", title: "Wait for schema", owners: ["p3-orchestration"], state: "blocked" },
        ])}
      />,
    );
    expect(glyphOf("swarm-overview-task-t-run")).toBe("working");
    expect(glyphOf("swarm-overview-task-t-done")).toBe("done");
    expect(glyphOf("swarm-overview-task-t-fail")).toBe("failed");
    expect(glyphOf("swarm-overview-task-t-wait")).toBe("stopped");
    expect(screen.getByTestId("swarm-overview-task-t-wait").innerHTML).not.toContain("destructive");
    expect(screen.getByTestId("swarm-overview-task-t-wait").innerHTML).not.toContain("warning");
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(screen.getByTestId("swarm-live-indicator").textContent).toBe("Not live");
  });

  it("shows Needs you only while a question or approval is really pending, and waiting for your go otherwise", () => {
    const tasks = [
      { id: "t-shots", title: "Approve the screenshots", owners: ["p3-rpc"], state: "needs_you" as const },
      { id: "t-pr", title: "Open the PR", owners: ["p3-rpc"], state: "queued" as const },
    ];
    const { unmount } = render(<SwarmBoardView state={withOverview(tasks)} />);
    const thread = screen.getByTestId("swarm-overview-thread-th-proof");
    expect(thread.textContent).toContain("Waiting for your go");
    expect(thread.textContent).not.toContain("Needs you");
    expect(thread.innerHTML).not.toContain("warning");
    expect(screen.queryByTestId("swarm-overview-needs-you")).toBeNull();
    expect(screen.getByTestId("swarm-overview-waiting-go").textContent).toContain("Approve the screenshots");
    expect(glyphOf("swarm-overview-task-t-shots")).not.toBe("needs-you");
    unmount();

    render(<SwarmBoardView state={withOverview(tasks)} questionPending />);
    expect(screen.getByTestId("swarm-overview-thread-th-proof").textContent).toContain("Needs you");
    expect(screen.queryByTestId("swarm-overview-waiting-go")).toBeNull();
    expect(glyphOf("swarm-overview-task-t-shots")).toBe("needs-you");
  });

  it("says how long ago the coordinator last published the overview, and keeps it current each minute", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-03T18:23:00Z"));
      const task = [{ id: "t-run", title: "Render overview", owners: ["p3-orchestration"], state: "active" as const }];
      const { rerender } = render(<SwarmBoardView state={withOverview(task)} />);
      expect(screen.getByTestId("swarm-overview-updated").textContent).toBe("updated 3m ago");
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(screen.getByTestId("swarm-overview-updated").textContent).toBe("updated 4m ago");
      rerender(<SwarmBoardView state={withOverview(task, "2026-12-03T16:24:00Z")} />);
      expect(screen.getByTestId("swarm-overview-updated").textContent).toBe("updated 2h ago");
      rerender(<SwarmBoardView state={withOverview(task, "2026-12-03T18:23:50Z")} />);
      expect(screen.getByTestId("swarm-overview-updated").textContent).toBe("updated just now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the swarm goal title in the header, overview freshness age, and pins the live scrubber right when empty", () => {
    const emptyState: SwarmBoardState = {
      ...mockBoardState,
      messages: [],
      overview: {
        revision: 2,
        source: "coordinator",
        updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        overview: {
          version: 1,
          goal: { title: "Swarm UI Polish & Live Sync" },
          tasks: [],
          threads: [],
        },
      },
    };
    render(<SwarmBoardView state={emptyState} initialTab="overview" />);
    const heading = screen.getByRole("heading", { level: 2 });
    expect(heading.textContent).toBe("Swarm UI Polish & Live Sync");
    expect(heading.className).toContain("truncate");
    expect(screen.getByTestId("swarm-overview-updated").textContent).toMatch(/updated \d+m ago/);

    fireEvent.click(screen.getByTestId("swarm-tab-graph"));
    const slider = screen.getByLabelText("Replay position") as HTMLInputElement;
    expect(slider.value).toBe("1");
    expect(slider.max).toBe("1");
  });

  it("clears stale Needs you state when the task owner already posted a newer [done] report", () => {
    const stateWithNewerDone: SwarmBoardState = {
      ...mockBoardState,
      messages: [
        {
          seq: 99,
          sender: "p3-rpc",
          text: "@coordinator [done] All screenshots approved and committed.",
          createdAt: "2026-12-03T18:25:00Z",
        },
      ],
      overview: {
        revision: 1,
        source: "coordinator",
        updatedAt: "2026-12-03T18:20:00Z",
        overview: {
          version: 1,
          goal: { title: "Goal" },
          tasks: [
            { id: "t-shots", title: "Approve the screenshots", owners: ["p3-rpc"], state: "needs_you" },
          ],
          threads: [{ id: "th-proof", title: "Verify + proof", tasks: ["t-shots"] }],
        },
      },
    };
    render(<SwarmBoardView state={stateWithNewerDone} />);
    expect(screen.queryByTestId("swarm-overview-needs-you")).toBeNull();
    const thread = screen.getByTestId("swarm-overview-thread-th-proof");
    expect(thread.textContent).not.toContain("Needs you");
  });

  it("shows replay post telemetry with elapsed offset and pacing/speed controls on the Graph tab", () => {
    const replayState: SwarmBoardState = {
      ...mockBoardState,
      messages: [
        { seq: 1, sender: "coordinator", text: "@p3-rpc start", createdAt: "2026-12-11T12:02:00Z" },
        { seq: 2, sender: "p3-rpc", text: "@coordinator [done] ready", createdAt: "2026-12-11T12:03:06Z" },
      ],
    };
    render(<SwarmBoardView state={replayState} initialTab="graph" />);

    // Pacing and speed controls are rendered in the Graph toolbar
    expect(screen.getByLabelText("Replay pacing")).toBeTruthy();
    expect(screen.getByLabelText("Replay speed")).toBeTruthy();

    // Jump to start (0 of 2), then step to post 2 -> telemetry shows "2 of 2 · #2" and "(+1m 06s)"
    fireEvent.click(screen.getByLabelText("Jump to start"));
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("0 of 2");

    fireEvent.click(screen.getByLabelText("Next message"));
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("1 of 2 · #1");
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("(+0s)");

    fireEvent.click(screen.getByLabelText("Next message"));
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("2 of 2 · #2");
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("(+1m 06s)");

    // Keyboard stepping (ArrowLeft / ArrowRight) works on the Graph panel
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("1 of 2 · #1");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(screen.getByTestId("swarm-replay-telemetry").textContent).toContain("2 of 2 · #2");
  });

  it("inherits defaultWorkspaceMode and defaultWorkerModel in Add Worker form instead of hardcoding share", async () => {
    const onAddWorker = vi.fn();
    render(
      <SwarmBoardView
        state={mockBoardState}
        initialTab="members"
        defaultWorkspaceMode="branch"
        defaultWorkerModel="worker-custom"
        onAddWorker={onAddWorker}
      />,
    );
    fireEvent.click(screen.getByTestId("swarm-add-worker-toggle"));
    const workspaceSelect = screen.getByTestId("swarm-add-worker-workspace") as HTMLSelectElement;
    const modelTrigger = screen.getByTestId("swarm-add-worker-model") as HTMLButtonElement;
    expect(workspaceSelect.value).toBe("branch");
    expect(modelTrigger.textContent).toContain("worker-custom");

    fireEvent.change(screen.getByTestId("swarm-add-worker-name"), { target: { value: "verifier" } });
    fireEvent.change(screen.getByTestId("swarm-add-worker-brief"), { target: { value: "Verify auth module" } });
    fireEvent.click(screen.getByTestId("swarm-add-worker-submit"));

    await act(async () => {});
    expect(onAddWorker).toHaveBeenCalledWith({
      name: "verifier",
      brief: "Verify auth module",
      model: "worker-custom",
      workspaceMode: "branch",
      machineTarget: { kind: "local", hostId: "local" },
    });
  });

  it("displays worker AgentMark, provider/model label, effort pill, and target device badges across all target kinds", () => {
    const richWorkersState: SwarmBoardState = {
      ...mockBoardState,
      workers: [
        {
          id: "w-coord",
          name: "coordinator",
          agent: "claude",
          model: "claude-opus-4-6",
          effort: "xhigh",
          state: "waiting",
          ownedSlice: "Coordinate",
          machineTarget: { kind: "local", hostId: "local" },
          role: "lead",
        },
        {
          id: "w-auto",
          name: "auto-worker",
          agent: "codex",
          model: "gpt-5.4",
          effort: "high",
          state: "working",
          ownedSlice: "Auto routed work",
          machineTarget: { kind: "auto", hostId: "auto" },
        },
        {
          id: "w-machine",
          name: "paired-worker",
          agent: "claude",
          model: "claude-sonnet-4-6",
          state: "working",
          ownedSlice: "Paired build",
          machineTarget: { kind: "machine", hostId: "mac-studio" },
        },
        {
          id: "w-cloud",
          name: "cloud-worker",
          agent: "codex",
          model: "gpt-5.4",
          state: "working",
          ownedSlice: "Cloud verification",
          machineTarget: { kind: "cloud-vm", hostId: "org-1:ws-42" },
        },
      ],
    };

    render(<SwarmBoardView state={richWorkersState} initialTab="members" />);
    const coordRow = screen.getByTestId("swarm-member-row-coordinator");
    expect(coordRow.querySelector('[data-agent-id="claude"]')).toBeTruthy();
    expect(screen.getByTestId("swarm-worker-effort-coordinator").textContent).toBe("Extra high");
    // On this computer is where agents run unless said, so only another place is named.
    expect(screen.queryByTestId("swarm-worker-target-coordinator")).toBeNull();
    fireEvent.click(within(coordRow).getByRole("button"));
    expect(screen.getByTestId("swarm-member-actions-coordinator").textContent).toContain("On this computer");

    const autoRow = screen.getByTestId("swarm-member-row-auto-worker");
    expect(autoRow.querySelector('[data-agent-id="codex"]')).toBeTruthy();
    expect(screen.getByTestId("swarm-worker-effort-auto-worker").textContent).toBe("High");
    expect(screen.getByTestId("swarm-worker-target-auto-worker").textContent).toBe("Auto");

    expect(screen.getByTestId("swarm-worker-target-paired-worker").textContent).toContain("Machine");
    expect(screen.getByTestId("swarm-worker-target-cloud-worker").textContent).toContain("Cloud VM");
  });

  it("names a worker's machine as the person does, and says when it is not connected", () => {
    machineStore.machines = [{ machineId: "3f9c", name: "Build box" }, { machineId: "77aa", name: "Laptop" }];
    machineStore.states = { "3f9c": { state: "direct" }, "77aa": { state: "offline" } };
    const on = (name: string, hostId: string, state: SwarmBoardState["workers"][number]["state"]) => ({ ...mockBoardState.workers[1]!, id: name, name, state, machineTarget: { kind: "machine" as const, hostId } });
    try {
      render(<SwarmBoardView state={{ ...mockBoardState, workers: [on("near", "3f9c", "working"), on("far", "77aa", "working"), on("unknown", "9999", "working")] }} initialTab="members" />);
      const place = (name: string) => screen.getByTestId(`swarm-worker-target-${name}`).textContent;
      expect(place("near")).toBe("Machine · Build box");
      expect(place("far")).toBe("Machine · Laptop · Not connected");
      expect(place("unknown")).toBe("Machine · machine:9999");

      // The same in the graph, and nothing for a worker on this computer.
      cleanup();
      const here = { ...mockBoardState.workers[1]!, id: "here", name: "here", machineTarget: { kind: "local" as const, hostId: "local" } };
      render(<SwarmBoardView state={{ ...mockBoardState, workers: [mockBoardState.workers[0]!, on("near", "3f9c", "working"), on("far", "77aa", "working"), here] }} initialTab="graph" />);
      expect(screen.getByTestId("swarm-honeycomb-cell-far").querySelector("title")!.textContent).toContain("Machine · Laptop · Not connected");
      expect(screen.getByTestId("swarm-honeycomb-cell-here").querySelector("title")!.textContent).not.toMatch(/Machine|Local/);
    } finally {
      machineStore.machines = [];
      machineStore.states = {};
    }
  });

  it("renders a compact run-history selector for 2+ runs, enforces read-only on superseded runs, and offers Jump to latest", () => {
    const runHistory: SwarmRunHistoryItem[] = [
      {
        swarmId: "swarm-task-1",
        runNumber: 1,
        title: "Task 1: Initial Auth",
        isLive: false,
        isSuperseded: true,
        supersededBy: "swarm-task-2",
      },
      {
        swarmId: "swarm-task-2",
        runNumber: 2,
        title: "Task 2: Billing Follow-up",
        isLive: false,
        isSuperseded: true,
        supersededBy: "swarm-task-3",
      },
      {
        swarmId: "swarm-task-3",
        runNumber: 3,
        title: "Task 3: Final Polish",
        isLive: true,
        isSuperseded: false,
        supersededBy: null,
      },
    ];
    const onSelectRun = vi.fn();
    const onSendMessage = vi.fn();
    const onAddWorker = vi.fn();
    const onSwitchWorkerModel = vi.fn();
    const onKillWorker = vi.fn();

    const task3State: SwarmBoardState = {
      ...mockBoardState,
      swarmId: "swarm-task-3",
      title: "Task 3: Final Polish",
    };
    const task1State: SwarmBoardState = {
      ...mockBoardState,
      swarmId: "swarm-task-1",
      title: "Task 1: Initial Auth",
    };

    const { rerender } = render(
      <SwarmBoardView
        state={task3State}
        isLive
        runHistory={runHistory}
        selectedRunId="swarm-task-3"
        onSelectRun={onSelectRun}
        onSendMessage={onSendMessage}
        onAddWorker={onAddWorker}
        onSwitchWorkerModel={onSwitchWorkerModel}
        onKillWorker={onKillWorker}
      />,
    );

    const bar = screen.getByTestId("swarm-run-history-bar");
    expect(bar.className).toContain("min-w-0");
    const group = within(bar).getByRole("group", { name: "Runs of this team" });
    expect(group.className).toContain("min-w-0");
    const runButtons = within(group).getAllByRole("button");
    expect(runButtons.map((b) => b.textContent)).toEqual([
      "Run 3, live",
      "Run 2, earlier",
      "Run 1, earlier",
    ]);
    for (const btn of runButtons) {
      expect(btn.className).toContain("min-w-0");
      expect(btn.innerHTML).toContain("truncate");
    }
    expect(screen.getByTestId("swarm-run-option-swarm-task-3").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("swarm-run-option-swarm-task-1").getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("swarm-jump-to-latest")).toBeNull();
    expect(screen.getByTestId("swarm-live-indicator").textContent).toContain("Live");

    // 1-click inspection of Task 1 (Superseded)
    fireEvent.click(screen.getByTestId("swarm-run-option-swarm-task-1"));
    expect(onSelectRun).toHaveBeenCalledWith("swarm-task-1");

    // Rerender with Task 1 selected -> read-only mode + Jump to latest pill
    rerender(
      <SwarmBoardView
        state={task1State}
        isLive
        runHistory={runHistory}
        selectedRunId="swarm-task-1"
        onSelectRun={onSelectRun}
        onSendMessage={onSendMessage}
        onAddWorker={onAddWorker}
        onSwitchWorkerModel={onSwitchWorkerModel}
        onKillWorker={onKillWorker}
      />,
    );

    expect(screen.getByTestId("swarm-board-view").getAttribute("data-readonly")).toBe("true");
    expect(screen.getByTestId("swarm-live-indicator").textContent).toContain("Earlier run");
    expect(screen.getByTestId("swarm-live-indicator").querySelector(".bg-success")).toBeNull();

    const jumpBtn = screen.getByTestId("swarm-jump-to-latest");
    expect(jumpBtn.textContent).toContain("Go to the latest");

    // Read-only: Board tab disables compose & reply
    fireEvent.click(screen.getByTestId("swarm-tab-board"));
    expect(screen.queryByTestId("swarm-compose-toggle")).toBeNull();
    expect(screen.queryByTestId("swarm-reply-btn-1")).toBeNull();

    // Read-only: Members tab disables add worker, switch model, and kill
    fireEvent.click(screen.getByTestId("swarm-tab-members"));
    expect(screen.queryByTestId("swarm-add-worker-toggle")).toBeNull();
    fireEvent.click(within(screen.getByTestId("swarm-member-row-p3-orchestration")).getByRole("button"));
    expect(screen.queryByTestId("swarm-switch-model-btn-p3-orchestration")).toBeNull();
    expect(screen.queryByTestId("swarm-kill-worker-btn-p3-orchestration")).toBeNull();

    // Jump to latest triggers selection of newest run (Task 3)
    fireEvent.click(jumpBtn);
    expect(onSelectRun).toHaveBeenLastCalledWith("swarm-task-3");
  });

  it("omits the run-history selector when there is fewer than 2 runs", () => {
    render(
      <SwarmBoardView
        state={mockBoardState}
        runHistory={[
          {
            swarmId: "swarm-1",
            runNumber: 1,
            title: "Only Run",
            isLive: true,
            isSuperseded: false,
          },
        ]}
      />,
    );
    expect(screen.queryByTestId("swarm-run-history-bar")).toBeNull();
  });
});
