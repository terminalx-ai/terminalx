// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type RunPiece, type SanitizedRun, type SanitizedSwarmMember } from "./host-api";
import {
  SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE,
  buildPieceDependencyGraph,
  extractMentionTargets,
  insertMentionToken,
  mergeBoardMessages,
  summarizeRunPieces,
  useOrchestratorRunDetail,
  useOrchestratorRuns,
  useSwarmBoard,
  type UseOrchestratorRunDetailResult,
  type UseOrchestratorRunsResult,
  type UseSwarmBoardResult,
} from "./use-swarm-runs";

vi.mock("expo-crypto", () => ({ randomUUID: () => "swarm-runs-test" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeApi(
  handler: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const listeners = new Set<(event: { method: string; params?: unknown }) => void>();
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: (listener: (event: { method: string; params?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  const emit = (method: string) => {
    for (const listener of [...listeners]) listener({ method });
  };
  return { api, request, emit };
}

function makeMember(name: string, state: SanitizedSwarmMember["state"] = "working"): SanitizedSwarmMember {
  return {
    id: `m-${name}`,
    name,
    role: "Engineer",
    model: "gemini-4-neon",
    desiredModel: "gemini-4-neon",
    appliedModel: "gemini-4-neon",
    state,
    wakeMode: "mentions",
    waitSince: 0,
    lastReadSeq: 0,
    lastNudgedSeq: 0,
    lastParkBlockedSeq: 0,
    desiredState: state === "killed" ? "KILLED" : "RUNNING",
    phase: state === "killed" ? "KILLED" : "RUNNING",
    ownedSlice: "src/*",
    workspaceMode: "share",
    hasIsolatedWorktree: true,
    machineTarget: { kind: "local", hostId: "local" },
    lastPostSeq: 0,
  };
}

function makePiece(id: string, state: RunPiece["state"], dependsOn: string[] = []): RunPiece {
  return {
    id,
    title: `Piece ${id}`,
    brief: { goal: "g", why: "w", scope: "s", outOfScope: "", known: [], readFirst: [], limits: [] },
    owns: [`src/${id}/*`],
    dependsOn,
    doneChecks: [{ type: "command", run: "pnpm test" }],
    agent: "claude",
    model: "claude-sonnet-4-6",
    readsUntrusted: false,
    attempts: 1,
    state,
  };
}

function makeRun(id: string, state: SanitizedRun["state"], pieces: RunPiece[]): SanitizedRun {
  return {
    id,
    lead: { sessionId: "s-lead", tabId: "t-lead" },
    projectId: "proj-1",
    goal: "Ship Phase 3",
    state,
    budget: {},
    pieces,
    workerMode: "auto",
    created: "2026-12-11T10:00:00Z",
    modified: "2026-12-11T10:05:00Z",
  };
}

describe("PRO-639 pure helpers", () => {
  it("deduplicates and orders board messages by seq, formats @mentions, and builds piece DAG", () => {
    const merged = mergeBoardMessages(
      [
        { seq: 2, sender: "a", text: "second", createdAt: "", mentions: [], isDone: false },
        { seq: 1, sender: "b", text: "first", createdAt: "", mentions: [], isDone: false },
      ],
      [
        { seq: 2, sender: "a", text: "second-updated", createdAt: "", mentions: [], isDone: false },
        { seq: 3, sender: "c", text: "third", createdAt: "", mentions: [], isDone: false },
      ],
    );
    expect(merged.head).toBe(3);
    expect(merged.messages.map((m) => [m.seq, m.text])).toEqual([
      [1, "first"],
      [2, "second-updated"],
      [3, "third"],
    ]);

    expect(insertMentionToken("", "coordinator")).toBe("@coordinator ");
    expect(insertMentionToken("Please check @p3-", "p3-phone-rpc")).toBe("Please check @p3-phone-rpc ");
    expect(insertMentionToken("Hello", "@all")).toBe("Hello @all ");

    expect(
      extractMentionTargets([
        makeMember("coordinator", "waiting"),
        makeMember("worker-a", "working"),
        makeMember("worker-dead", "killed"),
      ]),
    ).toEqual(["coordinator", "all", "worker-a"]);

    const pieces = [
      makePiece("c", "queued", ["b"]),
      makePiece("a", "done"),
      makePiece("b", "blocked", ["a"]),
    ];
    const dag = buildPieceDependencyGraph(pieces);
    expect(dag.map((n) => [n.piece.id, n.depth, n.blockedBy])).toEqual([
      ["a", 0, []],
      ["b", 1, []],
      ["c", 2, ["b"]],
    ]);
    expect(summarizeRunPieces(pieces)).toEqual({
      total: 3,
      done: 1,
      active: 0,
      queued: 1,
      needsAttention: 1,
      failed: 0,
    });
  });
});

describe("PRO-639 React hooks (useSwarmBoard, useOrchestratorRuns, useOrchestratorRunDetail)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("paginates board messages with since cursor dedup, subscribes/unsubscribes, and coalesces burst swarm.changed events", async () => {
    let boardCalls = 0;
    let unsubscribedId: string | null = null;
    const { api, emit } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { swarmOrchestration: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "swarm.overview") {
        return {
          ok: true,
          value: {
            swarm: {
              swarmId: "sw-1",
              title: "Phase 3",
              goal: "Ship",
              createdAt: "",
              updatedAt: "",
              latestSeq: 4,
              lastReadSeq: 0,
              overview: null,
              tasks: [],
              threads: [],
              memberCounts: { total: 2, live: 2, working: 1, waiting: 1, blocked: 0, stopped: 0, done: 0, killed: 0 },
              hostStats: { busy: false, toolEvents: 0, toolFailures: 0, errors: [] },
              workers: [makeMember("worker-1")],
            },
          },
        };
      }
      if (method === "swarm.members") {
        return { ok: true, value: { swarmId: "sw-1", members: [makeMember("worker-1")], head: 4 } };
      }
      if (method === "swarm.subscribe") {
        return { ok: true, value: { subscriptionId: "sub-42", swarmId: "sw-1", head: 4 } };
      }
      if (method === "swarm.unsubscribe") {
        unsubscribedId = String(params?.subscriptionId ?? "");
        return { ok: true, value: { removed: true } };
      }
      if (method === "swarm.board") {
        boardCalls += 1;
        const since = Number(params?.since ?? 0);
        if (since === 0) {
          return {
            ok: true,
            value: {
              swarmId: "sw-1",
              messages: [
                { seq: 1, sender: "coordinator", text: "Brief", createdAt: "", mentions: [], isDone: false },
                { seq: 2, sender: "worker-1", text: "Started", createdAt: "", mentions: [], isDone: false },
              ],
              head: 4,
              nextSince: 2,
              hasMore: true,
            },
          };
        }
        if (since === 2) {
          return {
            ok: true,
            value: {
              swarmId: "sw-1",
              messages: [
                { seq: 2, sender: "worker-1", text: "Started", createdAt: "", mentions: [], isDone: false }, // overlap deduped
                { seq: 3, sender: "worker-1", text: "Done", createdAt: "", mentions: ["coordinator"], isDone: true },
              ],
              head: 3,
              nextSince: 3,
              hasMore: false,
            },
          };
        }
        return {
          ok: true,
          value: {
            swarmId: "sw-1",
            messages: [
              { seq: 4, sender: "coordinator", text: "Merged", createdAt: "", mentions: [], isDone: false },
            ],
            head: 4,
            nextSince: 4,
            hasMore: false,
          },
        };
      }
      if (method === "swarm.postMessage") {
        return {
          ok: true,
          value: {
            swarmId: "sw-1",
            head: 5,
            message: { seq: 5, sender: "owner", text: String(params?.text), createdAt: "", mentions: ["coordinator"], isDone: false },
          },
        };
      }
      return { ok: true, value: {} };
    });

    let latest!: UseSwarmBoardResult;
    function Harness() {
      latest = useSwarmBoard({ api, swarmId: "sw-1", pageSize: 2 });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(true);
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(latest.hasMore).toBe(true);
    expect(boardCalls).toBe(1);

    // Load next cursor page -> deduplicates seq 2 and appends seq 3.
    await act(async () => {
      await latest.loadMore();
    });
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(latest.hasMore).toBe(false);
    expect(boardCalls).toBe(2);

    // Rapid burst of 15 coalesced swarm.changed notifications collapses to 1 incremental board fetch.
    await act(async () => {
      for (let i = 0; i < 15; i += 1) emit("swarm.changed");
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(boardCalls).toBe(3);
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);

    // Post message appends seq 5 immediately.
    const postRes = await act(async () => latest.postMessage("@coordinator ship it"));
    expect(postRes.ok).toBe(true);
    expect(latest.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);

    // Unmount calls swarm.unsubscribe.
    await act(async () => {
      root.unmount();
    });
    expect(unsubscribedId).toBe("sub-42");
  });

  it("handles Orchestrator Runs list, Plan Gate approve/reject, Piece Steering, coalesced runs.changed, and Viewer gating", async () => {
    const pieces = [makePiece("p1", "blocked"), makePiece("p2", "queued", ["p1"])];
    let currentRun = makeRun("run-1", "awaitingApproval", pieces);
    let runsListCalls = 0;

    const { api, emit } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { swarmOrchestration: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "runs.list") {
        runsListCalls += 1;
        return { ok: true, value: { runs: [currentRun] } };
      }
      if (method === "runs.get") return { ok: true, value: { run: currentRun } };
      if (method === "runs.pieces") {
        return {
          ok: true,
          value: { runId: currentRun.id, state: currentRun.state, pieces: currentRun.pieces, mergeOrder: ["p1", "p2"], ready: [], waiting: [{ piece: "p2", on: ["p1"] }] },
        };
      }
      if (method === "runs.approvePlan") {
        currentRun = makeRun("run-1", "running", pieces);
        return { ok: true, value: { run: currentRun, started: ["p1"], waiting: [], failed: [] } };
      }
      if (method === "runs.widenScope") {
        const added = (params?.own as string[]) ?? [];
        return { ok: true, value: { run: currentRun, pieceId: String(params?.pieceId), added } };
      }
      if (method === "runs.merge") {
        currentRun = makeRun("run-1", "merging", pieces);
        return { ok: true, value: { run: currentRun, mergeUnderWay: true } };
      }
      return { ok: true, value: { run: currentRun } };
    });

    let listState!: UseOrchestratorRunsResult;
    let detailState!: UseOrchestratorRunDetailResult;

    function Harness({ scope }: { scope?: "driver" | "viewer" }) {
      listState = useOrchestratorRuns({ api, scope });
      detailState = useOrchestratorRunDetail({ api, runId: "run-1", scope });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(listState.runs).toHaveLength(1);
    expect(detailState.awaitingApproval).toBe(true);
    expect(detailState.pieceGraph.map((n) => n.piece.id)).toEqual(["p1", "p2"]);

    // Approve plan transitions run to running.
    const approved = await act(async () => detailState.approvePlan());
    expect(approved.ok).toBe(true);
    expect(detailState.awaitingApproval).toBe(false);
    expect(detailState.run?.state).toBe("running");

    // Piece steering: widenScope + mergeRun.
    expect((await act(async () => detailState.widenScope("p1", ["mobile/src/data/*"]))).ok).toBe(true);
    expect((await act(async () => detailState.mergeRun({ recheck: true }))).ok).toBe(true);
    expect(detailState.run?.state).toBe("merging");

    // Burst of runs.changed notifications coalesces cleanly.
    const beforeBurst = runsListCalls;
    await act(async () => {
      for (let i = 0; i < 10; i += 1) emit("runs.changed");
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(runsListCalls).toBe(beforeBurst + 1);

    // Viewer scope blocks plan approval and steering locally.
    await act(async () => {
      root.render(<Harness scope="viewer" />);
    });
    expect(await act(async () => detailState.rejectPlan("no"))).toEqual({
      ok: false,
      code: "forbidden",
      message: SWARM_ORCHESTRATION_FORBIDDEN_MESSAGE,
    });
  });
});
