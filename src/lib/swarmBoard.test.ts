import { describe, expect, it } from "vitest";
import {
  appendSwarmMessage,
  extractChannelMentions,
  extractMentions,
  filterSwarmMessages,
  filterSwarmWorkers,
  formatMachineTargetKindBadge,
  formatMachineTargetLabel,
  formatMentionReplyPrefix,
  GENERAL_THREAD_ID,
  getMessageMentions,
  getSwarmStatusCounts,
  getUnreadCount,
  getWorkerEffectiveModel,
  groupMessagesByThread,
  markSwarmBoardRead,
  parseDoneMarker,
  reportIn,
  tokenizeMessageContent,
  type SwarmBoardState,
} from "./swarmBoard";

function sampleState(): SwarmBoardState {
  return {
    swarmId: "swarm-phase3",
    title: "Phase 3 Hive — Orchestration & RPC",
    lastReadSeq: 2,
    workers: [
      {
        id: "w-1",
        name: "coordinator",
        model: "claude-opus-4-6",
        state: "waiting",
        ownedSlice: "Integration & phase merge",
        machineTarget: { kind: "local", hostId: "mac-studio", label: "Local Mac" },
        role: "lead",
      },
      {
        id: "w-2",
        name: "p3-orchestration",
        model: "claude-sonnet-4-6",
        state: "working",
        ownedSlice: "Swarm Board + Task DAG + Resident Agents",
        machineTarget: { kind: "ssh", hostId: "gpu-box-1" },
      },
      {
        id: "w-3",
        name: "p3-rpc",
        model: "gpt-5.4",
        state: "blocked",
        ownedSlice: "WorkspaceRpcClient & replica cache",
        machineTarget: { kind: "cloud-vm", hostId: "vm-us-east-42" },
      },
      {
        id: "w-4",
        name: "p3-visual",
        model: "gemini-3-pro",
        state: "done",
        ownedSlice: "Fiber annotator & artifact:// previews",
        machineTarget: { kind: "local", hostId: "local" },
      },
    ],
    threads: [
      {
        id: "thread-dag",
        title: "PRO-616 Task DAG",
        goal: "Ship cycle-checked scheduler & decision gates",
        status: "active",
        ownerWorker: "p3-orchestration",
        createdAt: "2026-12-03T18:00:00Z",
      },
      {
        id: "thread-rpc",
        title: "PRO-614 Unified RPC",
        goal: "Retire local/cloud UI split",
        status: "blocked",
        ownerWorker: "p3-rpc",
        createdAt: "2026-12-03T18:05:00Z",
      },
    ],
    messages: [
      {
        seq: 1,
        sender: "coordinator",
        text: "@all Kickoff for Phase 3. Keep commits atomic and zero-conflict.",
        createdAt: "2026-12-03T18:00:00Z",
      },
      {
        seq: 2,
        sender: "p3-orchestration",
        text: "@coordinator starting DAG scheduler and resident persona engine.",
        createdAt: "2026-12-03T18:02:00Z",
        threadId: "thread-dag",
      },
      {
        seq: 3,
        sender: "p3-rpc",
        text: "@coordinator @p3-orchestration blocked on fleet host ID shape (see #2); email dev@example.com for creds.",
        createdAt: "2026-12-03T18:10:00Z",
        threadId: "thread-rpc",
        replyToSeq: 2,
      },
      {
        seq: 4,
        sender: "p3-visual",
        text: "@coordinator [done] Fiber annotator and artifact preview landed cleanly.",
        createdAt: "2026-12-03T18:15:00Z",
        threadId: "thread-dag",
        isDone: true,
      },
    ],
  };
}

describe("swarmBoard (PRO-616)", () => {
  it("extracts unique normalized @mentions while ignoring email addresses", () => {
    const mentions = extractMentions(
      "@Coordinator ping @p3-rpc and @P3-RPC (cc @p3_visual). Contact ops@terminalx.dev or bob@example.com!",
    );
    expect(mentions).toEqual(["coordinator", "p3-rpc", "p3_visual"]);
  });

  it("tokenizes message text into text, @mention, and #seq reference segments losslessly", () => {
    const raw = "@coordinator see #12 and (@p3-rpc) for details, not a@b.com";
    const segments = tokenizeMessageContent(raw);
    expect(segments.map((s) => s.value).join("")).toBe(raw);
    expect(segments.filter((s) => s.kind === "mention")).toEqual([
      { kind: "mention", value: "@coordinator", handle: "coordinator" },
      { kind: "mention", value: "@p3-rpc", handle: "p3-rpc" },
    ]);
    expect(segments.filter((s) => s.kind === "seqRef")).toEqual([
      { kind: "seqRef", value: "#12", seq: 12 },
    ]);
  });

  it("detects [done] markers case-insensitively", () => {
    expect(parseDoneMarker("@coordinator [done] all tests pass")).toBe(true);
    expect(parseDoneMarker("[DONE] complete")).toBe(true);
    expect(parseDoneMarker("almost done with tests")).toBe(false);
  });

  it.each([
    ["[done] All tests pass.", true],
    ["@coordinator, @w2: [done] Ready", true],
    ["**[done]** Ready", true],
    ["What I did.\n\n[done] It works.", true],
    ["The report is long. [done]", true],
    ["The report is long. [done] @coordinator", true],
    ["From a worker's [done] until the main agent wakes: 4 s", false],
    ["- **[done] until the main agent wakes, 4 s:** two waits", false],
    ['The text says "conclude with [done]"', false],
    ["Write `[done]`", false],
    ["```\n[done] example\n```", false],
  ])("takes %j as a report of finished work: %s", (text, report) => {
    expect(parseDoneMarker(text)).toBe(report);
    // The two others are read by the same rule.
    for (const word of ["done", "blocked", "failed"]) {
      expect(reportIn(text.replaceAll("[done]", `[${word}]`)), word).toBe(report ? word : null);
    }
  });

  // The texts are those of `a_log_with_failed_tests_in_it_is_not_a_worker_that_gave_up` in swarm_board.rs.
  it.each([
    ["@coordinator The run as it stands:\n[FAILED] checkout.spec.ts\n[PASSED] cart.spec.ts\nLooking into it.", null],
    ["[FAILED] The library has no such call.", "failed"],
    ["What I tried.\n[failed] @coordinator It has no such call.", "failed"],
    ["It has no such call. [FAILED]", "failed"],
  ])("tells a log with failed tests in it from a worker that gave up: %j", (text, report) => {
    expect(reportIn(text)).toBe(report);
  });

  it("computes live status counts and unread counts (overall and per-worker)", () => {
    const state = sampleState();
    const counts = getSwarmStatusCounts(state);
    expect(counts).toEqual({
      totalWorkers: 4,
      working: 1,
      waiting: 1,
      blocked: 1,
      stopped: 0,
      done: 1,
      killed: 0,
      totalMessages: 4,
      unreadMessages: 2,
    });

    // seq 3 & 4 are unread (> lastReadSeq=2); both mention coordinator, seq 3 mentions p3-orchestration
    expect(getUnreadCount(state, "coordinator")).toBe(2);
    expect(getUnreadCount(state, "p3-orchestration")).toBe(1);
    expect(getUnreadCount(state, "p3-rpc")).toBe(0); // p3-rpc sent seq 3, not mentioned in seq 4
  });

  describe("a long board, of which only the newest messages are loaded", () => {
    const board = (first: number, lastReadSeq: number): SwarmBoardState => ({
      ...sampleState(),
      lastReadSeq,
      messages: Array.from({ length: 5000 - first + 1 }, (_, at) => ({
        seq: first + at, sender: "p3-rpc", text: "A message", mentions: ["coordinator"], createdAt: "2026-07-01T10:00:00Z",
      })),
      earlierMessages: first - 1,
    });

    it("counts the unread messages that are not loaded yet", () => {
      expect(getUnreadCount(board(4083, 0))).toBe(5000);
      expect(getSwarmStatusCounts(board(4083, 0)).unreadMessages).toBe(5000);
    });

    it("counts of the older ones only those after the last one read", () => {
      expect(getUnreadCount(board(4083, 1000))).toBe(4000);
      expect(getUnreadCount(board(4083, 4081))).toBe(919);
    });

    it("counts only loaded ones where the older ones are read", () => {
      expect(getUnreadCount(board(4083, 4082))).toBe(918);
      expect(getUnreadCount(board(4083, 4900))).toBe(100);
    });

    it("has nothing unread once the board is marked as read", () => {
      expect(getUnreadCount(markSwarmBoardRead(board(4083, 0)))).toBe(0);
    });

    it("keeps its number while older messages load", () => {
      for (const first of [4083, 3000, 2, 1]) expect(getUnreadCount(board(first, 500))).toBe(4500);
    });

    it("counts no older ones than the board says there are", () => {
      expect(getUnreadCount({ ...board(4083, 0), earlierMessages: undefined })).toBe(918);
      expect(getUnreadCount({ ...board(4083, 0), earlierMessages: 7 })).toBe(925);
    });

    it("counts for one worker only messages that are loaded, as nobody knows yet whom the others mention", () => {
      expect(getUnreadCount(board(4083, 0), "coordinator")).toBe(918);
    });
  });

  it("groups messages into goal threads plus General Hive Feed for unthreaded posts", () => {
    const groups = groupMessagesByThread(sampleState());
    expect(groups.map((g) => g.thread.id)).toEqual(["thread-dag", "thread-rpc", GENERAL_THREAD_ID]);

    const dagGroup = groups[0];
    expect(dagGroup.messages.map((m) => m.seq)).toEqual([2, 4]);
    expect(dagGroup.unreadCount).toBe(1);
    expect(dagGroup.latestSeq).toBe(4);
    expect(dagGroup.participants).toContain("p3-orchestration");
    expect(dagGroup.participants).toContain("p3-visual");

    const generalGroup = groups[2];
    expect(generalGroup.messages.map((m) => m.seq)).toEqual([1]);
    expect(generalGroup.unreadCount).toBe(0);
  });

  it("filters messages by worker, @mention, thread, unread, and search query", () => {
    const state = sampleState();

    // Filter by worker (sender OR mentioned OR @all)
    const forOrch = filterSwarmMessages(state, { worker: "p3-orchestration" });
    expect(forOrch.map((m) => m.seq)).toEqual([1, 2, 3]);

    // Filter by explicit @mention
    const mentioningOrch = filterSwarmMessages(state, { mention: "@p3-orchestration" });
    expect(mentioningOrch.map((m) => m.seq)).toEqual([1, 3]);

    // Filter by @all strictly
    const allBroadcasts = filterSwarmMessages(state, { mention: "all" });
    expect(allBroadcasts.map((m) => m.seq)).toEqual([1]);

    // Filter by thread + unread
    const unreadInDag = filterSwarmMessages(state, { threadId: "thread-dag", onlyUnread: true });
    expect(unreadInDag.map((m) => m.seq)).toEqual([4]);

    // Free-text query matches #seq and message body
    expect(filterSwarmMessages(state, { query: "#3" }).map((m) => m.seq)).toEqual([3]);
    expect(filterSwarmMessages(state, { query: "artifact preview" }).map((m) => m.seq)).toEqual([4]);
  });

  it("filters workers and formats machine target labels and reply prefixes", () => {
    const state = sampleState();
    expect(filterSwarmWorkers(state.workers, "gpu-box").map((w) => w.name)).toEqual(["p3-orchestration"]);
    expect(filterSwarmWorkers(state.workers, "cloud-vm").map((w) => w.name)).toEqual(["p3-rpc"]);

    expect(formatMachineTargetLabel({ kind: "local", hostId: "local" })).toBe("local");
    expect(formatMachineTargetLabel({ kind: "auto", hostId: "auto" })).toBe("Auto");
    expect(formatMachineTargetLabel({ kind: "machine", hostId: "mac-studio" })).toBe("machine:mac-studio");
    expect(formatMachineTargetLabel({ kind: "ssh", hostId: "gpu-box-1" })).toBe("ssh:gpu-box-1");
    expect(formatMachineTargetLabel({ kind: "cloud-vm", hostId: "vm-us-east-42" })).toBe("vm:vm-us-east-42");

    expect(formatMachineTargetKindBadge("local")).toBe("Local");
    expect(formatMachineTargetKindBadge("auto")).toBe("Auto");
    expect(formatMachineTargetKindBadge("machine")).toBe("Machine");
    expect(formatMachineTargetKindBadge("ssh")).toBe("SSH");
    expect(formatMachineTargetKindBadge("cloud-vm")).toBe("Cloud VM");

    expect(formatMentionReplyPrefix("p3-rpc", 3)).toBe("@p3-rpc (re #3) ");
    expect(formatMentionReplyPrefix("@all")).toBe("@all ");
  });

  it("appends messages with auto-incrementing seq, parsed mentions, and marks board read", () => {
    const initial = sampleState();
    const { state: next, message } = appendSwarmMessage(initial, {
      sender: "coordinator",
      text: "@p3-rpc [done] Unblocked — use MachineTarget { kind, hostId }.",
      threadId: "thread-rpc",
      replyToSeq: 3,
      createdAt: "2026-12-03T18:20:00Z",
    });

    expect(message.seq).toBe(5);
    expect(message.mentions).toEqual(["p3-rpc"]);
    expect(message.isDone).toBe(true);
    expect(getUnreadCount(next)).toBe(3);

    const read = markSwarmBoardRead(next);
    expect(read.lastReadSeq).toBe(5);
    expect(getUnreadCount(read)).toBe(0);
  });

  it("tokenizes @#channel mentions alongside @mentions and resolves effective worker models", () => {
    const raw = "@coordinator @#frontend-ui check #4 and @#backend";
    const segments = tokenizeMessageContent(raw);
    expect(segments.map((s) => s.value).join("")).toBe(raw);
    expect(segments.filter((s) => s.kind === "channel")).toEqual([
      { kind: "channel", value: "@#frontend-ui", channel: "frontend-ui" },
      { kind: "channel", value: "@#backend", channel: "backend" },
    ]);
    expect(extractChannelMentions(raw)).toEqual(["frontend-ui", "backend"]);

    expect(
      getWorkerEffectiveModel({
        model: "fallback-model",
        desiredModel: "desired-model",
        appliedModel: "applied-model",
      }),
    ).toBe("applied-model");
    expect(
      getWorkerEffectiveModel({
        model: "fallback-model",
        desiredModel: "desired-model",
      }),
    ).toBe("desired-model");
    expect(getWorkerEffectiveModel({ model: "fallback-model" })).toBe("fallback-model");
  });

  it("keeps chronological seq order for unsorted and pre-sorted boards without mutating input messages", () => {
    const base = sampleState();
    const unsortedMessages = [base.messages[3], base.messages[0], base.messages[2], base.messages[1]];
    const unsortedState: SwarmBoardState = { ...base, messages: unsortedMessages };

    expect(filterSwarmMessages(unsortedState).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(unsortedState.messages.map((m) => m.seq)).toEqual([4, 1, 3, 2]);
    expect(groupMessagesByThread(unsortedState)[0].messages.map((m) => m.seq)).toEqual([2, 4]);

    // Repeated search queries reuse cached per-message search haystacks and still return exact matches.
    const sorted = sampleState();
    expect(filterSwarmMessages(sorted, { query: "phase 3" }).map((m) => m.seq)).toEqual([1]);
    expect(filterSwarmMessages(sorted, { query: "@p3-orchestration" }).map((m) => m.seq)).toEqual([3]);
    expect(filterSwarmMessages(sorted, { query: "#4" }).map((m) => m.seq)).toEqual([4]);
    expect(filterSwarmMessages(sorted)).not.toBe(sorted.messages);

    // Cached mention arrays are frozen so consumers cannot mutate WeakMap entries.
    const mentions = getMessageMentions(sorted.messages[0]);
    expect(Object.isFrozen(mentions)).toBe(true);
    expect(() => {
      (mentions as string[]).push("tampered");
    }).toThrow();
    expect(getMessageMentions(sorted.messages[0])).toEqual(mentions);
  });
});
