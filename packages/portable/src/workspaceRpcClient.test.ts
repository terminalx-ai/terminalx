import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TRANSCRIPT_TAIL_LIMIT,
  DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES,
  TailFirstTranscriptSync,
  WORKSPACE_RPC_PROTOCOL,
  WorkspaceRpcClient,
  WorkspaceRpcClientError,
  canonicalJsonString,
  computeEventChainHash,
  computeTranscriptChainHash,
  extendEventChainHash,
  sha256Hex,
  transcriptChainGenesisHash,
  verifyTailPageLink,
  workspaceRpcTargetKey,
  type StructuredChatGetTranscriptParams,
  type StructuredChatTranscript,
  type StructuredChatTranscriptItem,
  type WorkspaceRpcConnectionState,
  type WorkspaceRpcCursorGapFrame,
  type WorkspaceRpcEventFrame,
  type WorkspaceRpcStreamFrame,
  type WorkspaceRpcSubscribeParams,
  type WorkspaceRpcTarget,
  type WorkspaceRpcTransport,
  type WorkspaceTailEventEnvelope,
  type WorkspaceTailParams,
  type WorkspaceTailResponse,
} from "./workspaceRpcClient";

interface MockTransportController {
  transport: WorkspaceRpcTransport;
  requests: { method: string; params: unknown; clientRequestId?: string }[];
  subscriptions: WorkspaceRpcSubscribeParams[];
  emit: (channel: string, frame: WorkspaceRpcStreamFrame<unknown>) => void;
  setState: (state: WorkspaceRpcConnectionState) => void;
  activeListeners: () => number;
}

function createMockTransport(
  target: WorkspaceRpcTarget,
  handler: (method: string, params: unknown) => unknown = () => ({}),
): MockTransportController {
  const requests: { method: string; params: unknown; clientRequestId?: string }[] = [];
  const subscriptions: WorkspaceRpcSubscribeParams[] = [];
  const listeners = new Map<string, Set<(frame: WorkspaceRpcStreamFrame<unknown>) => void>>();
  const stateListeners = new Set<(state: WorkspaceRpcConnectionState) => void>();

  const transport: WorkspaceRpcTransport = {
    target,
    async request<TResult = unknown, TParams = Record<string, unknown>>(
      method: string,
      params?: TParams,
      options?: { clientRequestId?: string },
    ): Promise<TResult> {
      requests.push({ method, params, clientRequestId: options?.clientRequestId });
      return (await handler(method, params)) as TResult;
    },
    subscribe<TPayload = unknown>(
      params: WorkspaceRpcSubscribeParams,
      listener: (frame: WorkspaceRpcStreamFrame<TPayload>) => void,
    ): () => void {
      subscriptions.push(params);
      let channelSet = listeners.get(params.channel);
      if (!channelSet) {
        channelSet = new Set();
        listeners.set(params.channel, channelSet);
      }
      const wrapped = listener as (frame: WorkspaceRpcStreamFrame<unknown>) => void;
      channelSet.add(wrapped);
      return () => {
        channelSet?.delete(wrapped);
        if (channelSet && channelSet.size === 0) {
          listeners.delete(params.channel);
        }
      };
    },
    onStateChange(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
  };

  return {
    transport,
    requests,
    subscriptions,
    emit(channel, frame) {
      for (const listener of listeners.get(channel) ?? []) {
        listener(frame);
      }
    },
    setState(state) {
      for (const listener of stateListeners) {
        listener(state);
      }
    },
    activeListeners() {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

describe("WorkspaceRpcClient (terminalx-workspace-rpc/1)", () => {
  it("exposes protocol version and deterministic target keys for local, ssh, and cloud", () => {
    expect(WORKSPACE_RPC_PROTOCOL).toBe("terminalx-workspace-rpc/1");
    expect(workspaceRpcTargetKey({ kind: "local", workspaceId: "ws-1" })).toBe("local:ws-1");
    expect(
      workspaceRpcTargetKey({ kind: "ssh", workspaceId: "ws-2", host: "dev.box", user: "ubuntu", port: 2222 }),
    ).toBe("ssh:ubuntu@dev.box:2222:ws-2");
    expect(
      workspaceRpcTargetKey({ kind: "cloud", organizationId: "org-9", workspaceId: "ws-3" }),
    ).toBe("cloud:org-9:ws-3");
  });

  it("routes sessions, git, files, terminal, and structuredChat through one contract across targets", async () => {
    const targets: WorkspaceRpcTarget[] = [
      { kind: "local", workspaceId: "local-1", socketPath: "/tmp/tx.sock" },
      { kind: "ssh", workspaceId: "ssh-1", host: "10.0.0.4", user: "dev" },
      { kind: "cloud", organizationId: "org-1", workspaceId: "cloud-1" },
    ];

    for (const target of targets) {
      let reqCounter = 0;
      const mock = createMockTransport(target, (method) => {
        if (method === "rpc.hello") {
          return {
            protocol: WORKSPACE_RPC_PROTOCOL,
            targetKind: target.kind,
            capabilities: ["sessions/1", "git/1", "files/1", "terminal/1", "structuredChat/1"],
            generation: 1,
            latestSequence: 42,
          };
        }
        if (method === "sessions.list") {
          return [{ id: "s-1", title: "Main", status: "idle", targetKind: target.kind }];
        }
        if (method === "git.status") {
          return { branch: "main", ahead: 0, behind: 0, clean: true, staged: [], unstaged: [], untracked: [] };
        }
        if (method === "files.read") {
          return { path: "README.md", content: "# Hello", encoding: "utf8", size: 7 };
        }
        if (method === "terminal.create") {
          return { ptyId: "pty-1", cols: 120, rows: 40, exited: false };
        }
        if (method === "structuredChat.sendTurn") {
          return { turnId: "turn-1", sessionId: "s-1", acceptedSeq: 43 };
        }
        return {};
      });

      const client = new WorkspaceRpcClient(mock.transport, {
        newRequestId: () => `id-${++reqCounter}`,
      });

      const hello = await client.hello();
      expect(hello.protocol).toBe(WORKSPACE_RPC_PROTOCOL);
      expect(hello.targetKind).toBe(target.kind);

      const sessions = await client.sessions.list();
      expect(sessions[0]?.id).toBe("s-1");

      const gitStatus = await client.git.status({ sessionId: "s-1" });
      expect(gitStatus.branch).toBe("main");

      const file = await client.files.read({ path: "README.md" });
      expect(file.content).toBe("# Hello");

      const pty = await client.terminal.create({ sessionId: "s-1", cols: 120, rows: 40 });
      expect(pty.ptyId).toBe("pty-1");

      const turn = await client.structuredChat.sendTurn({
        sessionId: "s-1",
        prompt: "Fix tests",
        mode: "steer",
      });
      expect(turn.turnId).toBe("turn-1");

      // Mutations attach deterministic clientRequestId
      const createCall = mock.requests.find((r) => r.method === "terminal.create");
      const turnCall = mock.requests.find((r) => r.method === "structuredChat.sendTurn");
      expect(createCall?.clientRequestId).toBe("id-1");
      expect(turnCall?.clientRequestId).toBe("id-2");

      await client.close();
    }
  });

  it("tracks monotonic afterSequence cursor and deduplicates overlapping events on reconnect", async () => {
    const mock = createMockTransport({ kind: "cloud", organizationId: "org-1", workspaceId: "ws-1" });
    const client = new WorkspaceRpcClient(mock.transport);
    const received: WorkspaceRpcEventFrame<{ text: string }>[] = [];

    const stream = await client.structuredChat.streamTurn<{ text: string }>({
      sessionId: "sess-1",
      afterSequence: 10,
      onEvent: (event) => received.push(event),
    });

    expect(mock.subscriptions[0]).toMatchObject({
      channel: "structuredChat:sess-1",
      afterSequence: 10,
      sessionId: "sess-1",
    });

    mock.emit("structuredChat:sess-1", {
      kind: "event",
      seq: 11,
      channel: "structuredChat:sess-1",
      eventType: "delta",
      eventId: "ev-11",
      payload: { text: "hello " },
    });
    mock.emit("structuredChat:sess-1", {
      kind: "event",
      seq: 12,
      channel: "structuredChat:sess-1",
      eventType: "delta",
      eventId: "ev-12",
      payload: { text: "world" },
    });

    expect(stream.getCursor()).toBe(12);
    expect(received.map((e) => e.seq)).toEqual([11, 12]);

    // Reconnect should resume with afterSequence: 12
    await stream.reconnect();
    expect(mock.subscriptions[1]).toMatchObject({
      channel: "structuredChat:sess-1",
      afterSequence: 12,
    });

    // Server replays overlapping seq 11 & 12 plus a duplicate eventId on seq 13, then fresh seq 14
    mock.emit("structuredChat:sess-1", {
      kind: "event",
      seq: 11,
      channel: "structuredChat:sess-1",
      eventType: "delta",
      eventId: "ev-11",
      payload: { text: "hello " },
    });
    mock.emit("structuredChat:sess-1", {
      kind: "event",
      seq: 12,
      channel: "structuredChat:sess-1",
      eventType: "delta",
      eventId: "ev-12",
      payload: { text: "world" },
    });
    mock.emit("structuredChat:sess-1", {
      kind: "event",
      seq: 13,
      channel: "structuredChat:sess-1",
      eventType: "delta",
      eventId: "ev-12", // duplicate eventId even with newer seq
      payload: { text: "dup" },
    });
    mock.emit("structuredChat:sess-1", {
      kind: "event",
      seq: 14,
      channel: "structuredChat:sess-1",
      eventType: "delta",
      eventId: "ev-14",
      payload: { text: "!" },
    });

    expect(received.map((e) => e.payload.text)).toEqual(["hello ", "world", "!"]);
    expect(stream.getCursor()).toBe(14);
    expect(stream.getStats()).toMatchObject({
      cursor: 14,
      deliveredCount: 3,
      deduplicatedCount: 3,
      reconnectCount: 1,
    });

    stream.unsubscribe();
    expect(mock.activeListeners()).toBe(0);
  });

  it("detects cursorGap, triggers automatic snapshot resync, and buffers concurrent live events", async () => {
    const mock = createMockTransport({ kind: "local", workspaceId: "ws-local" });
    const client = new WorkspaceRpcClient(mock.transport);

    const received: number[] = [];
    const gaps: WorkspaceRpcCursorGapFrame[] = [];
    let resolveResync!: (value: { snapshotSeq: number }) => void;
    const onSnapshotResync = vi.fn(
      () =>
        new Promise<{ snapshotSeq: number }>((resolve) => {
          resolveResync = resolve;
        }),
    );

    const stream = await client.sessions.subscribe<{ delta: string }>({
      sessionId: "s-42",
      afterSequence: 5,
      onEvent: (event) => received.push(event.seq),
      onCursorGap: (gap) => gaps.push(gap),
      onSnapshotResync,
    });

    // Server signals eviction gap (client asked after 5, oldest available is 20, latest is 25)
    mock.emit("sessions:s-42", {
      kind: "cursorGap",
      channel: "sessions:s-42",
      requestedAfterSequence: 5,
      oldestAvailableSequence: 20,
      latestSequence: 25,
      reason: "evicted",
    });

    expect(gaps).toHaveLength(1);
    expect(onSnapshotResync).toHaveBeenCalledTimes(1);

    // Events arriving while snapshot fetch is in flight get buffered
    mock.emit("sessions:s-42", {
      kind: "event",
      seq: 24,
      channel: "sessions:s-42",
      eventType: "item",
      payload: { delta: "covered-by-snapshot" },
    });
    mock.emit("sessions:s-42", {
      kind: "event",
      seq: 27,
      channel: "sessions:s-42",
      eventType: "item",
      payload: { delta: "after-snapshot-2" },
    });
    mock.emit("sessions:s-42", {
      kind: "event",
      seq: 26,
      channel: "sessions:s-42",
      eventType: "item",
      payload: { delta: "after-snapshot-1" },
    });

    expect(received).toEqual([]);

    // Snapshot completes at seq 25 -> seq 24 is deduplicated, seq 26 & 27 drain in ascending order
    resolveResync({ snapshotSeq: 25 });
    await vi.waitFor(() => {
      expect(received).toEqual([26, 27]);
    });

    expect(stream.getCursor()).toBe(27);
    expect(stream.getStats()).toMatchObject({
      cursor: 27,
      gapCount: 1,
      resyncCount: 1,
      deliveredCount: 2,
      deduplicatedCount: 1,
    });

    stream.unsubscribe();
  });

  it("triggers snapshot resync on strict contiguous sequence jump and runtime generation changes", async () => {
    const mock = createMockTransport({ kind: "ssh", workspaceId: "ws-ssh", host: "vm.local" });
    const client = new WorkspaceRpcClient(mock.transport);

    const received: number[] = [];
    const gapReasons: string[] = [];
    let nextSnapshotSeq = 10;

    const stream = await client.terminal.subscribe({
      ptyId: "pty-9",
      afterSequence: 0,
      strictContiguousSequence: true,
      onEvent: (event) => received.push(event.seq),
      onCursorGap: (gap) => gapReasons.push(gap.reason ?? "unknown"),
      onSnapshotResync: () => ({ snapshotSeq: nextSnapshotSeq }),
    });

    mock.emit("terminal:pty-9", {
      kind: "event",
      seq: 1,
      generation: 1,
      channel: "terminal:pty-9",
      eventType: "output",
      payload: { ptyId: "pty-9", data: "a" },
    });
    expect(received).toEqual([1]);

    // Jump from seq 1 to seq 11 triggers sequence_jump gap
    nextSnapshotSeq = 10;
    mock.emit("terminal:pty-9", {
      kind: "event",
      seq: 11,
      generation: 1,
      channel: "terminal:pty-9",
      eventType: "output",
      payload: { ptyId: "pty-9", data: "b" },
    });

    await vi.waitFor(() => {
      expect(received).toEqual([1, 11]);
    });
    expect(gapReasons).toEqual(["sequence_jump"]);

    // Generation bump resets cursor safely via snapshot resync
    nextSnapshotSeq = 2;
    mock.emit("terminal:pty-9", {
      kind: "event",
      seq: 3,
      generation: 2,
      channel: "terminal:pty-9",
      eventType: "output",
      payload: { ptyId: "pty-9", data: "c" },
    });

    await vi.waitFor(() => {
      expect(received).toEqual([1, 11, 3]);
    });
    expect(gapReasons).toEqual(["sequence_jump", "generation_changed"]);
    expect(stream.getCursor()).toBe(3);

    stream.unsubscribe();
  });

  it("auto-reconnects active streams on transport reconnect and rejects calls after close", async () => {
    const mock = createMockTransport({ kind: "cloud", organizationId: "o", workspaceId: "w" });
    const client = new WorkspaceRpcClient(mock.transport);

    mock.setState({ status: "connected", protocol: WORKSPACE_RPC_PROTOCOL, generation: 1 });
    const stream = await client.sessions.subscribe({
      afterSequence: 0,
      onEvent: () => {},
    });

    mock.emit("sessions", {
      kind: "event",
      seq: 7,
      channel: "sessions",
      eventType: "updated",
      payload: {},
    });
    expect(stream.getCursor()).toBe(7);

    mock.setState({ status: "reconnecting", attempt: 1 });
    mock.setState({ status: "connected", protocol: WORKSPACE_RPC_PROTOCOL, generation: 1 });

    await vi.waitFor(() => {
      expect(mock.subscriptions).toHaveLength(2);
    });
    expect(mock.subscriptions[1]?.afterSequence).toBe(7);

    await client.close();
    expect(client.isClosed).toBe(true);
    expect(mock.activeListeners()).toBe(0);

    await expect(client.sessions.list()).rejects.toBeInstanceOf(WorkspaceRpcClientError);
  });

  it("routes swarm namespace RPCs, idempotent mutations, sticky config, and resumable swarm.event streams", async () => {
    const targets: WorkspaceRpcTarget[] = [
      { kind: "local", workspaceId: "local-1", socketPath: "/tmp/tx.sock" },
      { kind: "ssh", workspaceId: "ssh-1", host: "10.0.0.4", user: "dev" },
      { kind: "cloud", organizationId: "org-1", workspaceId: "cloud-1" },
    ];

    for (const target of targets) {
      let reqCounter = 0;
      const mock = createMockTransport(target, (method, params) => {
        if (method === "swarm.list") {
          return {
            swarms: [
              {
                swarmId: "swarm-1",
                title: "Remote Sync",
                goal: "Wire RPCs",
                rootDir: "/repo",
                workerCount: 2,
                activeWorkerCount: 1,
                messageCount: 3,
                latestSeq: 3,
                createdAt: "2026-12-16T00:00:00Z",
                updatedAt: "2026-12-16T00:01:00Z",
              },
            ],
          };
        }
        if (method === "swarm.getSnapshot") {
          const p = params as { swarmId: string };
          return {
            snapshot: {
              swarmId: p.swarmId,
              title: "Remote Sync",
              goal: "Wire RPCs",
              rootDir: "/repo",
              workers: [],
              threads: [],
              messages: [],
              tasks: [],
              lastReadSeq: 0,
              createdAt: "2026-12-16T00:00:00Z",
              updatedAt: "2026-12-16T00:01:00Z",
            },
          };
        }
        if (method === "swarm.create") {
          const p = params as { title: string; goal: string; rootDir?: string };
          return {
            snapshot: {
              swarmId: "swarm-2",
              title: p.title,
              goal: p.goal,
              rootDir: p.rootDir ?? "/repo",
              workers: [],
              threads: [],
              messages: [],
              tasks: [],
              lastReadSeq: 0,
              createdAt: "2026-12-16T00:00:00Z",
              updatedAt: "2026-12-16T00:00:00Z",
            },
          };
        }
        if (method === "swarm.postMessage") {
          const p = params as { text: string; author?: string };
          return {
            message: {
              seq: 4,
              sender: p.author ?? "coordinator",
              text: p.text,
              mentions: ["worker-1"],
              tags: [],
              timestamp: "2026-12-16T00:02:00Z",
            },
          };
        }
        if (method === "swarm.addWorker") {
          const p = params as { name: string; brief: string };
          return {
            member: {
              id: "m-2",
              name: p.name,
              role: "implementer",
              model: "opus",
              state: "working",
              ownedSlice: "remote",
              workspaceMode: "inherit",
              machineTarget: { kind: target.kind === "cloud" ? "cloud-vm" : target.kind, hostId: target.workspaceId },
              lastPostSeq: 0,
              brief: p.brief,
            },
          };
        }
        if (method === "swarm.killWorker") {
          const p = params as { name: string };
          return {
            member: {
              id: "m-2",
              name: p.name,
              role: "implementer",
              model: "opus",
              state: "killed",
              ownedSlice: "remote",
              workspaceMode: "inherit",
              machineTarget: { kind: "local", hostId: "local" },
              lastPostSeq: 0,
            },
            keptWorktree: "/repo/.worktrees/worker-1",
          };
        }
        if (method === "swarm.getSticky") {
          return {
            scopeKey: "sess-1",
            config: { enabled: true, workers: 3, workspaceMode: "branch" },
          };
        }
        if (method === "swarm.setSticky") {
          const p = params as { config?: Record<string, unknown> };
          return {
            scopeKey: "sess-1",
            config: p.config ?? { enabled: false },
          };
        }
        return {};
      });

      const client = new WorkspaceRpcClient(mock.transport, {
        newRequestId: () => `swarm-req-${++reqCounter}`,
      });

      const summaries = await client.swarm.list({ sessionId: "sess-1" });
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.swarmId).toBe("swarm-1");

      const snapByObj = await client.swarm.getSnapshot({ swarmId: "swarm-1" });
      expect(snapByObj.swarmId).toBe("swarm-1");
      const snapById = await client.swarm.getSnapshot("swarm-1");
      expect(snapById.swarmId).toBe("swarm-1");

      const created = await client.swarm.create({
        title: "New Task",
        goal: "Ship it",
        sessionId: "sess-1",
        tabId: "tab-1",
      });
      expect(created.swarmId).toBe("swarm-2");

      const msg = await client.swarm.postMessage({
        swarmId: "swarm-2",
        author: "coordinator",
        text: "@worker-1 start",
      });
      expect(msg.seq).toBe(4);

      const added = await client.swarm.addWorker({
        swarmId: "swarm-2",
        name: "worker-1",
        brief: "Build RPCs",
      });
      expect(added.name).toBe("worker-1");

      const killed = await client.swarm.killWorker({
        swarmId: "swarm-2",
        name: "worker-1",
      });
      expect(killed.state).toBe("killed");
      expect(killed.keptWorktree).toBe("/repo/.worktrees/worker-1");

      const sticky = await client.swarm.getSticky("sess-1");
      expect(sticky).toEqual({ enabled: true, workers: 3, workspaceMode: "branch" });

      const updatedSticky = await client.swarm.setSticky({
        scopeKey: "sess-1",
        config: { enabled: true, workers: 4, workspaceMode: "share" },
      });
      expect(updatedSticky).toEqual({ enabled: true, workers: 4, workspaceMode: "share" });

      // All 5 mutating calls carry deterministic clientRequestId
      const mutatingMethods = [
        "swarm.create",
        "swarm.postMessage",
        "swarm.addWorker",
        "swarm.killWorker",
        "swarm.setSticky",
      ];
      mutatingMethods.forEach((method, idx) => {
        const call = mock.requests.find((r) => r.method === method);
        expect(call?.clientRequestId).toBe(`swarm-req-${idx + 1}`);
      });

      // Resumable swarm.event stream scoped to swarm-2
      const seenSeqs: number[] = [];
      const stream = await client.swarm.subscribe({
        swarmId: "swarm-2",
        afterSequence: 1,
        onEvent: (ev) => seenSeqs.push(ev.seq),
      });
      expect(mock.subscriptions[0]).toMatchObject({
        channel: "swarm:swarm-2",
        afterSequence: 1,
      });

      mock.emit("swarm:swarm-2", {
        kind: "event",
        seq: 2,
        channel: "swarm:swarm-2",
        eventType: "swarm.event",
        eventId: "sw-ev-2",
        payload: { kind: "messagePosted", swarmId: "swarm-2", message: msg },
      });
      // Duplicate seq 2 is deduplicated
      mock.emit("swarm:swarm-2", {
        kind: "event",
        seq: 2,
        channel: "swarm:swarm-2",
        eventType: "swarm.event",
        eventId: "sw-ev-2",
        payload: { kind: "messagePosted", swarmId: "swarm-2", message: msg },
      });
      expect(seenSeqs).toEqual([2]);
      expect(stream.getCursor()).toBe(2);

      stream.unsubscribe();
      await client.close();
    }
  });

  it("supports hash-chained tail-first transcript hydration via unified events.tail, clears loading before resolving, and detects divergence", async () => {
    // Verify pure-TS SHA-256 against well-known RFC/NIST vector ("abc").
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(canonicalJsonString({ b: 2, a: { d: 4, c: 3 } })).toBe('{"a":{"c":3,"d":4},"b":2}');

    // Build a 25-turn canonical WorkspaceTailEventEnvelope history matching Rust workspace_rpc_uds.rs.
    const channel = "structuredChat:sess-huge:tab-1";
    const serverEvents: WorkspaceTailEventEnvelope[] = Array.from({ length: 25 }, (_, i) => ({
      seq: i + 1,
      channel,
      eventType: "turn",
      payload: {
        id: `m-${i + 1}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn content #${i + 1}`,
      },
      timestampMs: 1_700_000_000_000 + i,
      generation: 1,
    }));

    function serveEventsTail(params: WorkspaceTailParams): WorkspaceTailResponse {
      const limit = params.tailLimit ?? params.maxItems ?? DEFAULT_TRANSCRIPT_TAIL_LIMIT;
      const maxBytes = params.tailMaxBytes ?? params.maxBytes ?? DEFAULT_TRANSCRIPT_TAIL_MAX_BYTES;
      const eligible = serverEvents.filter((ev) =>
        params.beforeSeq === undefined ? true : ev.seq < params.beforeSeq,
      );
      const selectedRev: WorkspaceTailEventEnvelope[] = [];
      let totalBytes = 0;
      let truncatedByBytes = false;
      let oversizedItem = false;
      for (let i = eligible.length - 1; i >= 0; i -= 1) {
        if (selectedRev.length >= limit) break;
        const ev = eligible[i];
        const size = new TextEncoder().encode(JSON.stringify(ev)).length;
        if (totalBytes + size > maxBytes) {
          truncatedByBytes = true;
          if (selectedRev.length === 0) oversizedItem = true;
          break;
        }
        totalBytes += size;
        selectedRev.push(ev);
      }
      const prefixCount = eligible.length - selectedRev.length;
      const prefixHash = computeEventChainHash(
        eligible.slice(0, prefixCount),
        transcriptChainGenesisHash(),
      );
      const events = selectedRev.reverse();
      const tailHash = computeEventChainHash(events, prefixHash);
      const hasMore = prefixCount > 0;
      const prefixHashMismatch =
        params.expectedTailHash !== undefined && params.expectedTailHash !== tailHash;

      return {
        mode: "tail",
        channel: params.channel,
        events,
        prefixHash,
        tailHash,
        beforeSeq: hasMore ? (events[0]?.seq ?? null) : null,
        hasMore,
        historyGap: false,
        oldestAvailableSequence: serverEvents[0]?.seq ?? 0,
        latestSequence: serverEvents[serverEvents.length - 1]?.seq ?? 0,
        totalBytes,
        truncatedByBytes,
        oversizedItem,
        prefixHashMismatch,
      };
    }

    const mock = createMockTransport(
      { kind: "local", workspaceId: "ws-tail" },
      (method, params) => {
        if (method === "events.tail") {
          return serveEventsTail(params as WorkspaceTailParams);
        }
        return {};
      },
    );
    const client = new WorkspaceRpcClient(mock.transport);
    const onDivergence = vi.fn();
    const sync = new TailFirstTranscriptSync(client, {
      sessionId: "sess-huge",
      tabId: "tab-1",
      onDivergence,
    });

    // 1. Initial hydrateTail calls unified `events.tail` and resolves with loading === false (#24).
    const s1 = await sync.hydrateTail();
    expect(mock.requests[0]).toMatchObject({
      method: "events.tail",
      params: {
        channel: "structuredChat:sess-huge:tab-1",
        mode: "tail",
        tailLimit: 12,
        tailMaxBytes: 24_576,
      },
    });
    expect(s1.loading).toBe(false);
    expect(s1.items.map((i) => i.seq)).toEqual([14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    expect(s1.beforeSeq).toBe(14);
    expect(s1.hasMore).toBe(true);
    expect(s1.divergenceDetected).toBe(false);

    // 2. First backward page chains cleanly via Rust-identical SHA-256 event hashing & resolves with loading === false.
    const r2 = await sync.loadOlder();
    expect(r2.diverged).toBe(false);
    expect(r2.loaded).toBe(12);
    expect(r2.state.loading).toBe(false);
    expect(r2.state.items[0].seq).toBe(2);
    expect(r2.state.items.length).toBe(24);
    expect(r2.state.beforeSeq).toBe(2);
    expect(r2.state.hasMore).toBe(true);

    // 3. Final backward page loads seq 1 and reaches genesis (hasMore = false).
    const r3 = await sync.loadOlder();
    expect(r3.diverged).toBe(false);
    expect(r3.loaded).toBe(1);
    expect(r3.state.loading).toBe(false);
    expect(r3.state.items.length).toBe(25);
    expect(r3.state.items[0].seq).toBe(1);
    expect(r3.state.prefixHash).toBe(transcriptChainGenesisHash());
    expect(r3.state.hasMore).toBe(false);
    expect(r3.state.beforeSeq).toBeNull();
    expect(onDivergence).not.toHaveBeenCalled();

    // 4. Detect history divergence when an earlier event is rewritten before loadOlder!
    const syncDiverged = new TailFirstTranscriptSync(client, {
      sessionId: "sess-huge",
      tabId: "tab-1",
      onDivergence,
    });
    const d1 = await syncDiverged.hydrateTail();
    expect(d1.beforeSeq).toBe(14);
    expect(d1.loading).toBe(false);

    // Mutate older history on the server (seq 5 rewritten).
    serverEvents[4] = {
      ...serverEvents[4],
      payload: { id: "m-5", role: "user", content: "REWRITTEN HISTORY" },
    };

    const d2 = await syncDiverged.loadOlder();
    expect(d2.diverged).toBe(true);
    expect(d2.loaded).toBe(0);
    expect(d2.state.loading).toBe(false);
    expect(d2.state.divergenceDetected).toBe(true);
    expect(onDivergence).toHaveBeenCalledTimes(1);

    // Direct verifyTailPageLink check catches client-side mismatch on canonical events even if server flag is false.
    const badCheck = verifyTailPageLink(
      {
        items: [],
        events: serverEvents.slice(0, 5),
        prefixHash: transcriptChainGenesisHash(),
        tailHash: computeEventChainHash(serverEvents.slice(0, 5)),
        prefixHashMismatch: false,
      },
      "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    );
    expect(badCheck.valid).toBe(false);
    expect(badCheck.reason).toBe("prefix_hash_mismatch");

    // 5. Resync cleanly recovers from divergence with loading === false.
    const recovered = await syncDiverged.resync();
    expect(recovered.loading).toBe(false);
    expect(recovered.divergenceDetected).toBe(false);
    expect(recovered.items.length).toBe(12);

    // Verify extendEventChainHash matches canonical JSON key ordering (object keys sorted).
    const hA = extendEventChainHash(transcriptChainGenesisHash(), {
      seq: 1,
      channel: "structuredChat:s",
      eventType: "turn",
      payload: { z: 1, a: 2 },
    });
    const hB = extendEventChainHash(transcriptChainGenesisHash(), {
      seq: 1,
      channel: "structuredChat:s",
      eventType: "turn",
      payload: { a: 2, z: 1 },
    });
    expect(hA).toBe(hB);

    await client.close();
  });

  it("falls back gracefully to structuredChat.getTranscript when an older runtime lacks events.tail", async () => {
    const legacyItems: StructuredChatTranscriptItem[] = [
      { id: "m-1", role: "user", content: "Old runtime prompt", seq: 1 },
      { id: "m-2", role: "assistant", content: "Old runtime reply", seq: 2 },
    ];
    const mock = createMockTransport(
      { kind: "cloud", organizationId: "org-1", workspaceId: "ws-legacy" },
      (method, params) => {
        if (method === "events.tail") {
          throw new WorkspaceRpcClientError(
            "method_not_found",
            "Unknown workspace RPC method: events.tail",
            "events.tail",
          );
        }
        if (method === "structuredChat.getTranscript") {
          const p = params as StructuredChatGetTranscriptParams;
          return {
            sessionId: p.sessionId,
            mode: "tail",
            items: legacyItems,
            lastSeq: 2,
            hasMore: false,
            prefixHash: transcriptChainGenesisHash(),
            tailHash: computeTranscriptChainHash(legacyItems),
          } satisfies StructuredChatTranscript;
        }
        return {};
      },
    );

    const client = new WorkspaceRpcClient(mock.transport);
    const sync = new TailFirstTranscriptSync(client, { sessionId: "sess-old" });
    const state = await sync.hydrateTail();
    expect(state.loading).toBe(false);
    expect(state.items).toEqual(legacyItems);
    expect(mock.requests.map((r) => r.method)).toEqual([
      "events.tail",
      "structuredChat.getTranscript",
    ]);

    await client.close();
  });
});
