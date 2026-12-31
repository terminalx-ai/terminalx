import { describe, expect, it, vi } from "vitest";
import type { RpcWireRequest } from "./rpc";
import {
  METHOD_CAPABILITIES,
  MUTATING_METHODS,
  WORKSPACE_CAPABILITIES,
  WorkspaceRpcClient,
  WorkspaceRpcError,
  agentPtyId,
  type RuntimeSession,
  type WorkspaceConnectionState,
  type WorkspaceTransport,
} from "./workspace";
// The runtime's side of the contract, read as text so the two cannot drift.
import protocolSource from "../../../src-tauri/src/remote/protocol.rs?raw";

const connected = (generation = 7, capabilities = ["pty/1", "fs/1", "git/1", "session/1"], epoch = "e1"): WorkspaceConnectionState => ({
  state: "connected",
  runtimeGeneration: generation,
  runtimeEpoch: epoch,
  runtimeVersion: "0.2.2",
  capabilities,
  authority: "manage",
});

/** A machine's update status as `machine/3` answers it (PRO-354). */
const MACHINE_UPDATE = {
  method: "installer",
  current: "0.2.29",
  available: { version: "0.2.33" },
  checkedAt: 1,
  blockers: [{ id: "pty-7", kind: "terminal", title: "npm run dev" }],
  otherComputers: [{ id: "c2", label: "Studio" }],
  kept: ["0.2.29", "0.2.28"],
  progress: { phase: "idle" },
};

/** A runtime with the contract's idempotency and seq rules, behind a droppable link. */
class FakeRuntime implements WorkspaceTransport {
  up = false;
  generation = 7;
  epoch = "e1";
  /** Answer the next pty.write with this error code instead. */
  refuseWrite: string | null = null;
  /** The message an unknown method is refused with, in place of the method's name. */
  refusalMessage: { value: unknown } | null = null;
  sent: RpcWireRequest[] = [];
  /** Requests are received but the answer is lost with the connection. */
  loseAnswers = false;
  output = "";
  writes: string[] = [];
  created = 0;
  /** Sessions `session.create` made (a resend answered from the cache makes none). */
  sessionsCreated = 0;
  agentEvents: { seq: number; id: string }[] = [];
  sessions: RuntimeSession[] = [session("s1", "Fix login")];
  updates = 0;
  terminalWaiting = false;
  private cache = new Map<string, unknown>();
  private applied = new Map<string, number>();
  private subscription = 0;
  private messages = new Set<(message: unknown) => void>();
  private states = new Set<(state: WorkspaceConnectionState) => void>();

  send(frame: RpcWireRequest): boolean {
    if (!this.up) return false;
    this.sent.push(frame);
    const answer = this.answer(frame);
    if (!this.loseAnswers) queueMicrotask(() => this.deliver(answer));
    return true;
  }
  onMessage(listener: (message: unknown) => void) {
    this.messages.add(listener);
    return () => this.messages.delete(listener);
  }
  onState(listener: (state: WorkspaceConnectionState) => void) {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }
  close() {}

  connect(capabilities?: string[]) {
    this.up = true;
    this.loseAnswers = false;
    for (const listener of this.states) listener(connected(this.generation, capabilities, this.epoch));
  }
  /** The same connection moved to another link (a machine's relay → direct handover); answers in flight still arrive. */
  relink(link: number, capabilities?: string[]) {
    this.up = true;
    for (const listener of this.states) listener({ ...connected(this.generation, capabilities, this.epoch), link } as WorkspaceConnectionState);
  }
  drop() {
    this.up = false;
    for (const listener of this.states) listener({ state: "reconnecting", attempt: 1, reason: "1006", retryInMs: 250 });
  }
  deliver(message: unknown) {
    for (const listener of this.messages) listener(message);
  }
  /**
   * The workspace stopped and woke: this client is a new device now, and the
   * runtime counts writes per device, so it knows none of its writers any more.
   */
  newDevice() {
    this.applied.clear();
  }
  typeOutput(text: string) {
    const offset = this.output.length;
    this.output += text;
    this.deliver({ event: "pty.output", params: { subscriptionId: `sub-${this.subscription}`, ptyId: "p1", offset, data: btoa(text) } });
  }

  private answer(frame: RpcWireRequest) {
    const params = (frame.params ?? {}) as Record<string, unknown>;
    const ok = (result: unknown) => ({ id: frame.id, ok: true, result });
    const key = typeof params.clientRequestId === "string" ? params.clientRequestId : null;
    if (key && this.cache.has(key)) return ok(this.cache.get(key));
    switch (frame.method) {
      case "pty.create": {
        this.created++;
        const result = { ptyId: "p1", epoch: this.epoch };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "pty.write": {
        const seq = Number(params.seq);
        const writer = String(params.writerId);
        const applied = this.applied.get(writer) ?? 0;
        if (params.epoch !== undefined && params.epoch !== this.epoch) return { id: frame.id, ok: false, error: { code: "not_found", message: "old epoch" } };
        if (seq <= applied) return ok({ applied: false, seq: applied });
        if (seq !== applied + 1) return { id: frame.id, ok: false, error: { code: "conflict", message: `expected ${applied + 1}` } };
        if (this.refuseWrite) {
          const code = this.refuseWrite;
          this.refuseWrite = null;
          return { id: frame.id, ok: false, error: { code, message: code } };
        }
        this.applied.set(writer, seq);
        this.writes.push(String(params.data));
        return ok({ applied: true, seq });
      }
      case "pty.attach": {
        if (params.sinceOffset !== undefined && (params.runtimeGeneration !== this.generation || params.epoch !== this.epoch)) {
          return { id: frame.id, ok: false, error: { code: "cursor_expired", message: "other generation" } };
        }
        const from = Number(params.sinceOffset ?? 0);
        this.subscription++;
        return ok({
          subscriptionId: `sub-${this.subscription}`,
          epoch: this.epoch,
          offset: from,
          data: btoa(this.output.slice(from)),
          truncated: false,
          exited: false,
          control: "you",
          cols: 80,
          rows: 24,
        });
      }
      case "session.subscribe": {
        this.subscription++;
        const since = typeof params.sinceCursor === "string" ? Number(params.sinceCursor.split(":")[1]) : 0;
        if (typeof params.sinceCursor === "string" && !params.sinceCursor.startsWith(`${this.generation}:`)) {
          return { id: frame.id, ok: false, error: { code: "cursor_expired", message: "other generation" } };
        }
        const events = this.agentEvents.filter((event) => event.seq > since).map((event) => ({ cursor: `${this.generation}:${event.seq}`, event }));
        return ok({ subscriptionId: `sub-${this.subscription}`, events, cursor: `${this.generation}:${this.agentEvents.at(-1)?.seq ?? since}` });
      }
      case "session.tabs":
        return ok({ tabs: [{ sessionId: "s1", tabId: "t1", status: "idle", process: "running" }] });
      case "session.configure": {
        const result = { tab: { sessionId: params.sessionId, tabId: params.tabId, model: params.model } };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "session.interrupt":
        return ok({ interrupted: true });
      case "session.toTerminal":
        return ok({ sessionId: params.sessionId, tabId: params.tabId, ...(this.terminalWaiting ? { waitingForTurn: true } : {}) });
      case "session.nudge":
        return ok({});
      case "session.list":
        return ok({ sessions: this.sessions });
      case "session.update": {
        const session = this.sessions.find((entry) => entry.id === params.sessionId);
        if (!session) return { id: frame.id, ok: false, error: { code: "not_found", message: "no such session" } };
        this.updates++;
        Object.assign(session, Object.fromEntries(["title", "pinned", "archived", "manualStatus"].filter((field) => field in params).map((field) => [field, params[field]])));
        const result = { session: { ...session } };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "session.addTab": {
        const result = { sessionId: params.sessionId, tabId: "t2", session: this.sessions[0], tab: null };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "session.delete": {
        this.sessions = this.sessions.filter((entry) => entry.id !== params.sessionId);
        const result = { sessionId: params.sessionId, deleted: [params.sessionId] };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "runtime.agents":
        return ok({ agents: [{ id: "claude", name: "Claude Code", caps: { effort: true }, models: [{ id: "opus", label: "Opus 5.5", efforts: ["high"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null }], modes: ["plan", "bypassPermissions"], defaultMode: "bypassPermissions" }] });
      case "pty.list":
        return ok({ epoch: this.epoch, terminals: [{ ptyId: "p1", epoch: this.epoch, sessionId: "s1" }, { ptyId: "p2", epoch: this.epoch }] });
      case "cleanup.scan":
        return ok({ projects: [{ path: "/w", name: "w", note: null, candidates: [] }] });
      case "cleanup.size":
        return ok({ bytes: params.path === "/w/cancelled" ? null : 4096 });
      case "cleanup.cancel":
        return ok({});
      case "cleanup.remove": {
        const items = params.items as { projectPath: string; path: string }[];
        const result = { results: items.map((item) => ({ ...item, outcome: "removed" })) };
        this.cache.set(key!, result);
        // As the runtime does: the caller hears of each worktree before the answer.
        const run = params.clientRequestId;
        items.forEach((item, index) => {
          this.deliver({ event: "cleanup.progress", params: { run, kind: "started", index, total: items.length, projectPath: item.projectPath, path: item.path } });
          this.deliver({ event: "cleanup.progress", params: { run, kind: "step", index, total: items.length, path: item.path, step: "removing" } });
          this.deliver({ event: "cleanup.progress", params: { run, kind: "finished", index, total: items.length, result: result.results[index] } });
        });
        return ok(result);
      }
      case "workspace.disposition":
        return ok({ disposition: { exists: true, isMain: false, landed: params.fetch ? { safe: true } : null } });
      case "workspace.remove": {
        const result = { deleted: params.expectedSessions, keptBranch: null, rescuedBranch: null };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "workspace.sweepMerged": {
        const result = { statuses: [{ path: "/w/.raccoon/worktrees/a", phase: params.graceSeconds === 0 ? "removed" : "scheduled", sessions: ["s1"] }], unreadable: [{ projectPath: "/w/other", reason: "gh is not signed in" }] };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "workspace.holdMerged":
        return ok({});
      case "pipeline.reviewers":
        return ok(params.after ? { sessionIds: ["r2"], next: null } : { sessionIds: ["r1"], next: "r1" });
      case "pipeline.list":
        return ok({ pipelines: [{ id: "p1", cloud: true, state: "working" }] });
      case "pipeline.act": {
        const result = { pipeline: { id: params.pipeline, cloud: true, state: params.action === "stop" ? "stopped" : "working" } };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "pipeline.noteMerge": {
        const result = { pipeline: { id: params.pipeline, cloud: true, state: "merged", merged: { commit: params.commit, by: "person" } } };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "pipeline.noteTracker": {
        const result = { pipeline: { id: params.pipeline, cloud: true, events: [{ kind: "tracker", message: params.message }] } };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "session.create": {
        this.sessionsCreated++;
        const result = { sessionId: "s9", tabId: "t9", pipeline: params.issue ? { id: "p9", cloud: true } : null, pipelineNote: null };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "workspace.removedRecords":
        return ok({ records: [{ id: "r1", path: "/w/.raccoon/worktrees/a", blocked: null }] });
      case "workspace.restoreRemoved": {
        const result = { record: { id: params.id, restoredAt: "2026-10-12T00:00:00Z" }, notes: [] };
        this.cache.set(key!, result);
        return ok(result);
      }
      case "machine.updateStatus":
        return ok({ ...MACHINE_UPDATE, checkedAt: params.refresh === true ? 2 : 1 });
      case "machine.update":
        if (JSON.stringify(params.confirmedOthers) !== JSON.stringify(["c2"]) || JSON.stringify(params.stop) !== JSON.stringify(["pty-7"])) {
          return { id: frame.id, ok: false, error: { code: "update_confirm", message: "Confirm the update", data: MACHINE_UPDATE } };
        }
        return ok({ ...MACHINE_UPDATE, progress: { phase: "downloading", version: params.version, since: 3 } });
      case "transfer.pack":
        return ok({
          transferId: "tx-1",
          kind: "gitBundle",
          projectName: "demo-app",
          branch: "feat/transfer",
          tip: "aaaa1111",
          snapshot: "bbbb2222",
          remoteUrl: "https://github.com/acme/demo-app.git",
          hasUncommitted: true,
          totalBytes: 12,
          sha256: "deadbeef",
          chunkSize: 262144,
        });
      case "transfer.readChunk":
        return ok({
          dataB64: btoa("hello world!"),
          offset: Number(params.offset ?? 0),
          eof: true,
        });
      case "transfer.beginApply":
        return ok({ accepted: true });
      case "transfer.writeChunk": {
        const offset = Number(params.offset ?? 0);
        const decoded = atob(String(params.dataB64 ?? "")).length;
        return ok({ receivedBytes: offset + decoded });
      }
      case "transfer.commitApply":
        return ok({
          project: {
            projectId: "proj-1",
            name: "demo-app",
            path: "/home/dev/projects/demo-app",
            kind: "git",
            defaultBranch: "main",
            archived: false,
          },
          worktreePath: params.createWorktree ? "/home/dev/projects/demo-app/.worktrees/tx-1" : "/home/dev/projects/demo-app",
          branch: "feat/transfer",
        });
      case "transfer.cancel":
        return ok({ ok: true });
      case "swarm.list":
        return ok({
          swarms: [
            {
              swarmId: "swarm-1",
              title: "Remote Sync",
              goal: "Wire RPCs",
              rootDir: "/workspace",
              workerCount: 2,
              activeWorkerCount: 1,
              messageCount: 1,
              latestSeq: 1,
              createdAt: "2026-12-16T00:00:00Z",
              updatedAt: "2026-12-16T00:00:00Z",
            },
          ],
        });
      case "swarm.getSnapshot":
        return ok({
          snapshot: {
            swarmId: String(params.swarmId),
            title: "Remote Sync",
            goal: "Wire RPCs",
            rootDir: "/workspace",
            workers: [],
            threads: [],
            messages: [],
            tasks: [],
            lastReadSeq: 0,
            createdAt: "2026-12-16T00:00:00Z",
            updatedAt: "2026-12-16T00:00:00Z",
          },
        });
      case "swarm.create": {
        const result = {
          snapshot: {
            swarmId: "swarm-created",
            title: String(params.title),
            goal: String(params.goal),
            rootDir: String(params.rootDir ?? "/workspace"),
            workers: [],
            threads: [],
            messages: [],
            tasks: [],
            lastReadSeq: 0,
            createdAt: "2026-12-16T00:00:00Z",
            updatedAt: "2026-12-16T00:00:00Z",
          },
        };
        if (key) this.cache.set(key, result);
        return ok(result);
      }
      case "swarm.postMessage": {
        const result = {
          message: {
            seq: 2,
            sender: String(params.author ?? "coordinator"),
            text: String(params.text),
            mentions: ["worker-1"],
            tags: Array.isArray(params.tags) ? params.tags : [],
            timestamp: "2026-12-16T00:01:00Z",
          },
        };
        if (key) this.cache.set(key, result);
        return ok(result);
      }
      case "swarm.addWorker": {
        const result = {
          member: {
            id: "m-1",
            name: String(params.name),
            role: String(params.role ?? "implementer"),
            model: String(params.model ?? "opus"),
            state: "working",
            ownedSlice: String(params.ownedSlice ?? ""),
            workspaceMode: String(params.workspaceMode ?? "inherit"),
            machineTarget: { kind: "local", hostId: "local" },
            lastPostSeq: 0,
            brief: String(params.brief),
          },
        };
        if (key) this.cache.set(key, result);
        return ok(result);
      }
      case "swarm.killWorker": {
        const result = {
          member: {
            id: "m-1",
            name: String(params.name),
            role: "implementer",
            model: "opus",
            state: "killed",
            ownedSlice: "",
            workspaceMode: "inherit",
            machineTarget: { kind: "local", hostId: "local" },
            lastPostSeq: 0,
          },
          keptWorktree: "/workspace/.worktrees/worker-1",
        };
        if (key) this.cache.set(key, result);
        return ok(result);
      }
      case "swarm.getSticky":
        return ok({
          scopeKey: String(params.scopeKey ?? params.sessionId ?? ""),
          config: { enabled: true, workers: 3, workspaceMode: "branch" },
        });
      case "swarm.setSticky": {
        const result = {
          scopeKey: String(params.scopeKey ?? params.sessionId ?? ""),
          config: (params.config as Record<string, unknown>) ?? { enabled: false },
        };
        if (key) this.cache.set(key, result);
        return ok(result);
      }
      default:
        return { id: frame.id, ok: false, error: { code: "method_not_found", message: this.refusalMessage ? this.refusalMessage.value : frame.method } };
    }
  }
}

function session(id: string, title: string): RuntimeSession {
  return { id, projectPath: "/workspace", cwd: "/workspace", title, created: "", modified: "", archived: false, pinned: false, tabs: [] };
}

const SESSION_1 = ["pty/1", "fs/1", "git/1", "session/1", "keys/1", "lifecycle/1"];

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
let counter = 0;
const ids = () => `req-${++counter}`;

describe("workspace RPC client", () => {
  it("resends a mutation with the same clientRequestId after a drop, so it runs once", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.loseAnswers = true;
    const created = client.mutate("pty.create", { cols: 80, rows: 24 });
    await settle();
    runtime.drop();
    runtime.connect();
    await expect(created).resolves.toEqual({ ptyId: "p1", epoch: "e1" });
    const creates = runtime.sent.filter((frame) => frame.method === "pty.create");
    expect(creates).toHaveLength(2);
    expect(new Set(creates.map((frame) => (frame.params as { clientRequestId: string }).clientRequestId)).size).toBe(1);
    expect(runtime.created).toBe(1);
    client.close();
  });

  it("does not replay a connection-bound PR write on a replacement runtime", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const view = client.forProject("project");
    runtime.loseAnswers = true;
    const write = view.mutate("git.prReady", { number: 1, url: "https://github.com/acme/repo/pull/1" }, undefined, view.connection);
    const refused = expect(write).rejects.toMatchObject({ code: "outcome_unknown" });
    await settle();
    runtime.drop();
    runtime.connect();
    await refused;
    const requests = runtime.sent.filter((frame) => frame.method === "git.prReady");
    expect(requests).toHaveLength(1);
    expect(requests[0].params).toMatchObject({ projectId: "project", number: 1, url: "https://github.com/acme/repo/pull/1" });
    client.close();
  });

  it("numbers terminal writes so a resend is not typed twice", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.loseAnswers = true;
    const write = client.write("p1", "ls\n");
    await settle();
    runtime.drop();
    runtime.connect();
    await expect(write).resolves.toBeUndefined();
    expect(runtime.writes).toEqual(["ls\n"]);
    await client.write("p1", "pwd\n");
    expect(runtime.writes).toEqual(["ls\n", "pwd\n"]);
    client.close();
  });

  it("sends input one write at a time, in order, batching what was typed meanwhile", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    await Promise.all(["e", "c", "h", "o"].map((key) => client.write("p1", key)));
    expect(runtime.writes).toEqual(["e", "cho"]);
    const seqs = runtime.sent.filter((frame) => frame.method === "pty.write").map((frame) => (frame.params as { seq: number }).seq);
    expect(seqs).toEqual([1, 2]);
    client.close();
  });

  it("reports refused input instead of dropping it, and retries backpressure with the same seq", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.refuseWrite = "not_controller";
    await expect(client.write("p1", "rm -rf build\n")).rejects.toMatchObject({ code: "not_controller" });
    expect(runtime.writes).toEqual([]);
    runtime.refuseWrite = "backpressure";
    await client.write("p1", "q");
    expect(runtime.writes).toEqual(["q"]);
    const seqs = runtime.sent.filter((frame) => frame.method === "pty.write").map((frame) => (frame.params as { seq: number }).seq);
    expect(seqs).toEqual([1, 1, 1], "a refusal does not spend the seq");
    client.close();
  });

  it("types again after it became a new device to the runtime", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    await client.write("p1", "one\n");
    await client.write("p1", "two\n");
    // Stop and wake: the same client object, a new device on the runtime.
    runtime.drop();
    runtime.newDevice();
    runtime.connect();
    // The first key after the wake was refused, not applied: it is typed once, under a new writer.
    await expect(client.write("p1", "three\n")).resolves.toBeUndefined();
    await client.write("p1", "four\n");
    expect(runtime.writes).toEqual(["one\n", "two\n", "three\n", "four\n"]);
    const writes = runtime.sent.filter((frame) => frame.method === "pty.write").map((frame) => frame.params as { seq: number; writerId: string });
    expect(writes.map((write) => write.seq)).toEqual([1, 2, 3, 1, 2]);
    expect(writes[3]!.writerId).not.toBe(writes[0]!.writerId);
    expect(writes[4]!.writerId).toBe(writes[3]!.writerId);
    client.close();
  });

  it("never types twice what may have landed before it became a new device", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    await client.write("p1", "one\n");
    // Sent, applied, and its answer lost with the connection; then the wake.
    runtime.loseAnswers = true;
    const doubtful = client.write("p1", "rm -rf build\n");
    await settle();
    runtime.drop();
    runtime.newDevice();
    runtime.connect();
    await expect(doubtful).rejects.toMatchObject({ code: "conflict" });
    expect(runtime.writes).toEqual(["one\n", "rm -rf build\n"]);
    // It was reported, and what is typed next goes through.
    await client.write("p1", "ls\n");
    expect(runtime.writes).toEqual(["one\n", "rm -rf build\n", "ls\n"]);
    client.close();
  });

  it("resumes a terminal from the last byte after a reconnect, also across a new generation of the same runtime", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.output = "hello ";
    let seen = "";
    await client.attachPty("p1", {
      onData: (bytes) => {
        seen += new TextDecoder().decode(bytes);
      },
    });
    runtime.typeOutput("world");
    runtime.drop();
    runtime.output += "!";
    runtime.connect();
    await settle();
    await settle();
    const attaches = runtime.sent.filter((frame) => frame.method === "pty.attach");
    expect(attaches[1]!.params).toEqual({ ptyId: "p1", sinceOffset: 11, runtimeGeneration: 7, epoch: "e1" });
    expect(seen).toBe("hello world!");

    // The relay re-registered at a newer generation; the process (and its
    // terminals) are the same, so output resumes without a replay.
    runtime.drop();
    runtime.generation = 8;
    runtime.connect();
    await settle();
    await settle();
    expect(runtime.sent.filter((frame) => frame.method === "pty.attach").at(-1)!.params).toEqual({
      ptyId: "p1",
      sinceOffset: 12,
      runtimeGeneration: 8,
      epoch: "e1",
    });
    expect(seen).toBe("hello world!");
    client.close();
  });

  it("preserves output batch sizes while deduplicating bytes and accepts older peers without sizes", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const onData = vi.fn();
    await client.attachPty("p1", { onData });
    const output = (data: string, offset: number, size?: unknown) => runtime.deliver({ event: "pty.output", params: { subscriptionId: "sub-1", ptyId: "p1", data: btoa(data), offset, size } });
    output("abc", 0, { cols: 30, rows: 12 });
    output("bc", 1, { cols: 30, rows: 12 }); // Duplicate after a reconnect.
    output("def", 3, { cols: 18, rows: 8 });
    output("old", 6);
    expect(onData).toHaveBeenCalledTimes(3);
    const calls = onData.mock.calls.map(([bytes, ...rest]) => [new TextDecoder().decode(bytes), ...rest]);
    expect(calls[0]).toEqual(["abc", 0, false, { cols: 30, rows: 12 }]);
    expect(calls[1]).toEqual(["def", 3, false, { cols: 18, rows: 8 }]);
    expect(calls[2]).toEqual(["old", 6, false]);
    client.close();
  });

  it("delivers ordered size-only completions without advancing or rewinding the byte cursor", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const onData = vi.fn();
    const attachment = await client.attachPty("p1", { onData });
    runtime.typeOutput("kept");
    const complete = (cols: number, rows: number, offset = 4) => runtime.deliver({ event: "pty.resize-complete", params: { subscriptionId: "sub-1", ptyId: "p1", offset, size: { cols, rows } } });
    complete(30, 8);
    complete(18, 8);
    complete(80, 12, 0); // An old completion replayed behind the byte cursor is stale.
    expect(onData).toHaveBeenCalledTimes(3);
    expect(onData.mock.calls.slice(1).map(([bytes, ...rest]) => [bytes.length, ...rest])).toEqual([
      [0, 4, false, { cols: 30, rows: 8 }], [0, 4, false, { cols: 18, rows: 8 }],
    ]);
    expect(attachment.cursor()?.offset).toBe(4);
    client.close();
  });

  it("resumes from a kept cursor, and again from the last byte when the runtime says the link lagged", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.output = "old output|";
    let seen = "";
    const attachment = await client.attachPty("p1", {
      since: { offset: 11, epoch: "e1" },
      onData: (bytes) => {
        seen += new TextDecoder().decode(bytes);
      },
    });
    expect(runtime.sent.at(-1)!.params).toEqual({ ptyId: "p1", sinceOffset: 11, runtimeGeneration: 7, epoch: "e1" });
    runtime.output += "missed";
    runtime.deliver({ event: "pty.lagged", params: { subscriptionId: "sub-1", ptyId: "p1", offset: 11 } });
    await settle();
    await settle();
    expect(runtime.sent.at(-1)!.params).toEqual({ ptyId: "p1", sinceOffset: 11, runtimeGeneration: 7, epoch: "e1" });
    expect(seen).toBe("missed");
    expect(attachment.cursor()).toEqual({ offset: 17, epoch: "e1" });
    client.close();
  });

  it("keeps output that arrives before its subscription's answer has been handled", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.output = "first|";
    let seen = "";
    const originalSend = runtime.send.bind(runtime);
    runtime.send = (frame) => {
      const sent = originalSend(frame);
      // The rest of a long replay, queued right behind the answer.
      if (frame.method === "pty.attach") runtime.deliver({ event: "pty.output", params: { subscriptionId: "sub-1", ptyId: "p1", offset: 6, data: btoa("rest") } });
      return sent;
    };
    await client.attachPty("p1", { onData: (bytes) => (seen += new TextDecoder().decode(bytes)) });
    await settle();
    expect(seen).toBe("first|rest");
    client.close();
  });

  it("reports a terminal closed elsewhere and does not resume it", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const gone: string[] = [];
    await client.attachPty("p1", { onData: () => undefined, onGone: (reason) => gone.push(reason) });
    runtime.deliver({ event: "pty.closed", params: { subscriptionId: "sub-1", ptyId: "p1" } });
    expect(gone).toEqual(["closed"]);
    runtime.drop();
    runtime.connect();
    await settle();
    expect(runtime.sent.filter((frame) => frame.method === "pty.attach")).toHaveLength(1);
    client.close();
  });

  it("keeps trying to resume a lagged stream while the link is up", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids, 20);
    runtime.connect();
    let seen = "";
    await client.attachPty("p1", { onData: (bytes) => (seen += new TextDecoder().decode(bytes)) });
    runtime.loseAnswers = true;
    runtime.deliver({ event: "pty.lagged", params: { subscriptionId: "sub-1", ptyId: "p1", offset: 0 } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    runtime.loseAnswers = false;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(runtime.sent.filter((frame) => frame.method === "pty.attach").length).toBeGreaterThanOrEqual(3);
    runtime.typeOutput("back");
    expect(seen).toBe("back");
    client.close();
  });

  it("recovers a terminal stream when the first re-attach after reconnect goes unanswered", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids, 20);
    let seen = "";
    runtime.connect();
    await client.attachPty("p1", { onData: (b) => (seen += new TextDecoder().decode(b)) });
    runtime.typeOutput("a");
    const send = runtime.send.bind(runtime);
    let mute = true;
    runtime.send = (f) => (mute && f.method === "pty.attach" ? (runtime.sent.push(f), true) : send(f));
    runtime.drop();
    runtime.connect();
    await new Promise((r) => setTimeout(r, 60));
    mute = false;
    await new Promise((r) => setTimeout(r, 600));
    runtime.typeOutput("b");
    expect(seen).toBe("ab");
    client.close();
  });

  it("recovers a session subscription when re-subscribe after reconnect times out or is transiently refused", async () => {
    for (const mode of ["timeout", "refuse"] as const) {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids, 20);
      runtime.connect();
      const seen: number[] = [];
      await client.subscribeSession("s1", "t1", (event) => seen.push((event as { seq: number }).seq));
      runtime.agentEvents.push({ seq: 1, id: "e1" });
      runtime.deliver({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "7:1", event: { seq: 1, id: "e1" } } });
      expect(seen).toEqual([1]);

      const send = runtime.send.bind(runtime);
      let failOnce = true;
      runtime.send = (frame) => {
        if (failOnce && frame.method === "session.subscribe") {
          runtime.sent.push(frame);
          if (mode === "refuse") {
            queueMicrotask(() => runtime.deliver({ id: frame.id, ok: false, error: { code: "unavailable", message: "busy" } }));
          }
          return true;
        }
        return send(frame);
      };

      runtime.drop();
      runtime.connect();
      await new Promise((r) => setTimeout(r, 60));
      failOnce = false;
      runtime.agentEvents.push({ seq: 2, id: "e2" });
      await new Promise((r) => setTimeout(r, 600));
      expect(seen).toEqual([1, 2]);
      client.close();
    }
  });

  it("recovers a session subscription whose initial subscribe timed out while connected", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids, 20);
    runtime.connect();
    const send = runtime.send.bind(runtime);
    let mute = true;
    runtime.send = (frame) => (mute && frame.method === "session.subscribe" ? (runtime.sent.push(frame), true) : send(frame));

    const seen: number[] = [];
    await client.subscribeSession("s1", "t1", (event) => seen.push((event as { seq: number }).seq));
    mute = false;
    runtime.agentEvents.push({ seq: 1, id: "e1" });
    await new Promise((r) => setTimeout(r, 600));
    expect(seen).toEqual([1]);
    client.close();
  });

  it("recovers file watching when the first re-watch after reconnect goes unanswered", async () => {
    const runtime = new FakeRuntime();
    const send = runtime.send.bind(runtime);
    let watchSub = 0;
    let mute = false;
    let watchCalls = 0;
    runtime.send = (frame) => {
      if (frame.method === "fs.watch") {
        watchCalls++;
        runtime.sent.push(frame);
        if (!mute) {
          const id = `watch-${++watchSub}`;
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { subscriptionId: id } }));
        }
        return true;
      }
      return send(frame);
    };
    const client = new WorkspaceRpcClient(runtime, ids, 20);
    runtime.connect();
    const changes: (string[] | null)[] = [];
    await client.watchFiles(".", (paths) => changes.push(paths));
    expect(watchCalls).toBe(1);

    runtime.drop();
    mute = true;
    runtime.connect();
    await new Promise((r) => setTimeout(r, 60));
    mute = false;
    await new Promise((r) => setTimeout(r, 600));
    expect(watchCalls).toBeGreaterThanOrEqual(3);
    expect(changes).toContain(null);
    runtime.deliver({ event: "fs.changed", params: { subscriptionId: `watch-${watchSub}`, paths: ["src/a.ts"] } });
    expect(changes.at(-1)).toEqual(["src/a.ts"]);
    client.close();
  });

  it("stops retrying reconnect resubscribe on permanent refusals and cancels retry timers on close or unsubscribe", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids, 20);
    runtime.connect();
    await client.subscribeSession("s1", "t1", () => undefined);

    const send = runtime.send.bind(runtime);
    let subscribeCalls = 0;
    runtime.send = (frame) => {
      if (frame.method === "session.subscribe") {
        subscribeCalls++;
        runtime.sent.push(frame);
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: false, error: { code: "permission_denied", message: "denied" } }));
        return true;
      }
      return send(frame);
    };

    runtime.drop();
    runtime.connect();
    await new Promise((r) => setTimeout(r, 400));
    expect(subscribeCalls).toBe(1);
    client.close();
  });

  it("never re-attaches or types into a terminal whose runtime restarted", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const gone: string[] = [];
    await client.attachPty("p1", { onData: () => undefined, onGone: (reason) => gone.push(reason) });
    runtime.drop();
    const typed = client.write("p1", "make deploy\n");
    runtime.epoch = "e2";
    runtime.connect();
    await settle();
    await expect(typed).rejects.toMatchObject({ code: "not_found" });
    expect(gone).toEqual(["runtime-restarted"]);
    expect(runtime.sent.filter((frame) => frame.method === "pty.attach")).toHaveLength(1);
    expect(runtime.writes).toEqual([]);
    client.close();
  });

  it("refuses input that was waiting out a drop once the drop is a stop, and never sends it after the wake", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    await client.write("p1", "ls\n");
    // The connection goes first (the stop revoked the attachment); a key lands in that moment.
    runtime.drop();
    const held = client.write("p1", "y\n");
    const refused = expect(held).rejects.toThrow(/suspended/);
    await settle();
    // Then the client learns the workspace is stopped: the key is refused now, not kept for the reconnect.
    for (const listener of (runtime as unknown as { states: Set<(state: WorkspaceConnectionState) => void> }).states) listener({ state: "suspended" });
    await refused;
    // Woken: nothing typed before the stop arrives, and what is typed now arrives once.
    runtime.connect();
    await settle();
    await client.write("p1", "pwd\n");
    expect(runtime.writes).toEqual(["ls\n", "pwd\n"]);
    client.close();
  });

  it("still holds input through a drop that is only a drop", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.drop();
    const held = client.write("p1", "ls\n");
    await settle();
    runtime.connect();
    await expect(held).resolves.toBeUndefined();
    expect(runtime.writes).toEqual(["ls\n"]);
    client.close();
  });

  it("fails input at once while the workspace is suspended rather than holding it", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    runtime.up = false;
    for (const listener of (runtime as unknown as { states: Set<(state: WorkspaceConnectionState) => void> }).states) listener({ state: "suspended" });
    await expect(client.write("p1", "x")).rejects.toThrow(/suspended/);
    client.close();
  });

  it("refuses methods whose namespace the runtime did not grant, and surfaces refusals as codes", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["fs/1"]);
    await expect(client.call("pty.attach", { ptyId: "p1" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(client.call("fs.list", {})).rejects.toBeInstanceOf(WorkspaceRpcError);
    await expect(client.call("fs.list", {})).rejects.toMatchObject({ code: "method_not_found" });
    client.close();
  });

  it.each([42, null, undefined, { text: "no" }])("reads a refusal whose message is not a string (%s) as its code", async (message) => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["fs/1"]);
    runtime.refusalMessage = { value: message };
    const refused = await client.call("fs.list", {}).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(WorkspaceRpcError);
    expect(refused).toMatchObject({ code: "method_not_found", message: "method_not_found", method: "fs.list" });
    runtime.refusalMessage = { value: "the runtime's own words" };
    await expect(client.call("fs.list", {})).rejects.toMatchObject({ message: "the runtime's own words" });
    client.close();
  });
  it("resumes every subscription from its cursor when a connected state carries a new link, without failing requests in flight", async () => {
    const runtime = new FakeRuntime();
    runtime.agentEvents = [1, 2].map((seq) => ({ seq, id: `e${seq}` }));
    const client = new WorkspaceRpcClient(runtime, ids);
    const capabilities = ["pty/1", "session/1", "session/2", "machine/1"];
    runtime.relink(1, capabilities);
    runtime.output = "hello ";
    let seen = "";
    await client.attachPty("p1", { onData: (bytes) => (seen += new TextDecoder().decode(bytes)) });
    runtime.typeOutput("world");
    const events: number[] = [];
    await client.subscribeSession("s1", "t1", (event) => events.push((event as { seq: number }).seq));
    expect(events).toEqual([1, 2]);

    // A rename goes out on link 1; its answer is still on the way when link 2 takes over.
    runtime.loseAnswers = true;
    let renamed: unknown = null;
    const rename = client.mutate("session.update", { sessionId: "s1", title: "Renamed" }).then((value) => (renamed = value));
    await settle();
    const pending = runtime.sent.at(-1)!;
    expect(pending.method).toBe("session.update");
    runtime.loseAnswers = false;
    runtime.output += "!";
    runtime.agentEvents.push({ seq: 3, id: "e3" });
    const before = runtime.sent.length;
    runtime.relink(2, capabilities);
    await settle();
    await settle();
    const resumed = runtime.sent.slice(before);
    expect(resumed.find((frame) => frame.method === "pty.attach")!.params).toEqual({ ptyId: "p1", sinceOffset: 11, runtimeGeneration: 7, epoch: "e1" });
    expect(resumed.find((frame) => frame.method === "session.subscribe")!.params).toMatchObject({ sessionId: "s1", tabId: "t1", sinceCursor: "7:2" });
    expect(seen).toBe("hello world!");
    expect(events).toEqual([1, 2, 3]);
    // The old link answers the rename: it was neither rejected nor resent.
    runtime.deliver({ id: pending.id, ok: true, result: { session: { id: "s1", title: "Renamed" } } });
    await rename;
    expect(renamed).toMatchObject({ session: { title: "Renamed" } });
    expect(runtime.sent.filter((frame) => frame.method === "session.update")).toHaveLength(1);

    // The same link announced again is not a new session: nothing resubscribes.
    const settled = runtime.sent.length;
    runtime.relink(2, capabilities);
    await settle();
    expect(runtime.sent.length).toBe(settled);
    client.close();
  });

  it("keeps a subscription made while disconnected and starts it on connect", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    const attachment = await client.attachPty("p1", { onData: () => undefined });
    expect(runtime.sent).toHaveLength(0);
    runtime.connect();
    await settle();
    expect(runtime.sent.map((frame) => frame.method)).toEqual(["pty.attach"]);
    attachment.detach();
    client.close();
  });

  it("resumes an agent tab from a kept cursor, reports cursors and status, and starts over for a new generation", async () => {
    const runtime = new FakeRuntime();
    runtime.agentEvents = [1, 2, 3].map((seq) => ({ seq, id: `e${seq}` }));
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const seen: number[] = [];
    const cursors: (string | undefined)[] = [];
    const statuses: string[] = [];
    await client.subscribeSession("s1", "t1", (event) => seen.push((event as { seq: number }).seq), {
      sinceCursor: "7:2",
      onCursor: (cursor) => cursors.push(cursor),
      // The process is not part of a status change; it comes with `session.tabs`.
      onStatus: (change) => statuses.push(`${change.status}/${change.process ?? "-"}`),
    });
    expect(seen).toEqual([3]);
    expect(runtime.sent[0]!.params).toMatchObject({ sessionId: "s1", tabId: "t1", sinceCursor: "7:2" });
    runtime.deliver({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "7:4", event: { seq: 4 } } });
    runtime.deliver({ event: "session.status", params: { subscriptionId: "sub-1", sessionId: "s1", tabId: "t1", status: "in_progress" } });
    expect(seen).toEqual([3, 4]);
    expect(cursors.at(-1)).toBe("7:4");
    expect(statuses).toEqual(["in_progress/-"]);
    // A runtime of another generation cannot resume the cursor: a full replay follows.
    runtime.drop();
    runtime.generation = 8;
    runtime.connect();
    await settle();
    await settle();
    expect(seen).toEqual([3, 4, 1, 2, 3]);
    expect(cursors).toContain(undefined);
    client.close();
  });

  it("says when an agent tab's replay is all in, and again after each resume, never for a live event (#644)", async () => {
    const runtime = new FakeRuntime();
    runtime.agentEvents = [1, 2].map((seq) => ({ seq, id: `e${seq}` }));
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const order: string[] = [];
    await client.subscribeSession("s1", "t1", (event) => order.push(`event ${(event as { seq: number }).seq}`), { onReplayed: () => order.push("replayed") });
    expect(order).toEqual(["event 1", "event 2", "replayed"]);
    runtime.deliver({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "7:3", event: { seq: 3 } } });
    expect(order.at(-1)).toBe("event 3");
    // A reconnect resumes from the cursor: what the runtime holds after it, then the word that it is all in.
    runtime.agentEvents.push({ seq: 3, id: "e3" }, { seq: 4, id: "e4" });
    runtime.drop();
    runtime.connect();
    await settle();
    expect(order.slice(4)).toEqual(["event 4", "replayed"]);
    client.close();
  });

  it("lists and configures agent tabs, gives configure a stable request id, and hands broadcasts to listeners", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect();
    const broadcasts: string[] = [];
    client.onNotification((notification) => broadcasts.push(notification.event));
    expect(await client.listAgentTabs()).toEqual([{ sessionId: "s1", tabId: "t1", status: "idle", process: "running" }]);
    const tab = await client.configureAgentTab({ sessionId: "s1", tabId: "t1", model: "opus" });
    expect(tab).toMatchObject({ model: "opus" });
    const configure = runtime.sent.find((frame) => frame.method === "session.configure")!;
    expect(typeof (configure.params as Record<string, unknown>).clientRequestId).toBe("string");
    await client.nudgeMailbox();
    runtime.deliver({ event: "session.tabs", params: { tabs: [] } });
    expect(broadcasts).toEqual(["session.tabs"]);
    client.close();
  });

  describe("CS-12: agents/1, session/2 and pty/2", () => {
    it("asks for the same namespace versions the runtime serves, and gates each addition by its own version", () => {
      const served = /pub const CAPABILITIES: &\[&str\] =\s*&\[([^\]]*)\]/.exec(protocolSource)?.[1];
      expect(served?.match(/"[^"]+"/g)?.map((entry) => JSON.parse(entry))).toEqual([...WORKSPACE_CAPABILITIES]);
      const methods = [...protocolSource.matchAll(/method\("([^"]+)", "([^"]+)", (Manage|Participate), (true|false), (?:Served|NeedsProject|NotServed)\)/g)].map(([, name, capability, authority, idempotent]) => ({
        name: name!,
        capability: capability!,
        authority,
        idempotent: idempotent === "true",
      }));
      for (const method of methods) {
        const [namespace, version] = method.capability.split("/");
        // Anything beyond "<own namespace>/1" must be named here, or an older runtime would be sent it.
        if (namespace !== method.name.split(".")[0] || version !== "1") expect(METHOD_CAPABILITIES[method.name], method.name).toBe(method.capability);
      }
      for (const [name, capability] of Object.entries(METHOD_CAPABILITIES)) {
        expect(methods.find((method) => method.name === name)?.capability, name).toBe(capability);
      }
      for (const name of ["session.update", "session.addTab", "session.delete"]) {
        const method = methods.find((entry) => entry.name === name)!;
        expect(method).toMatchObject({ authority: "Manage", idempotent: true });
        expect(MUTATING_METHODS.has(name), name).toBe(true);
      }
    });

    it("workspace/1: a session's worktree is read and removed by its session id, the removal is one idempotent request, and an older runtime is never asked", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.workspaceDisposition("s1")).toMatchObject({ exists: true, landed: null });
      expect(await client.workspaceDisposition("s1", { fetch: true })).toMatchObject({ landed: { safe: true } });
      const removed = await client.removeSessionWorkspace("s1", { deleteBranch: true, confirmedDigest: null, expectedSessions: ["s1", "s2"] });
      expect(removed.deleted).toEqual(["s1", "s2"]);
      const sent = runtime.sent.find((frame) => frame.method === "workspace.remove")!.params as Record<string, unknown>;
      expect(sent).toMatchObject({ sessionId: "s1", deleteBranch: true, confirmedDigest: null, expectedSessions: ["s1", "s2"] });
      expect(typeof sent.clientRequestId).toBe("string");
      expect(MUTATING_METHODS.has("workspace.remove")).toBe(true);
      client.close();

      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(SESSION_1);
      expect(before.hasCapability("workspace/1")).toBe(false);
      await expect(before.workspaceDisposition("s1")).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.removeSessionWorkspace("s1", { deleteBranch: false, confirmedDigest: null, expectedSessions: ["s1"] })).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(old.sent.some((frame) => frame.method.startsWith("workspace."))).toBe(false);
      before.close();
    });

    it("workspace/2: the removal that follows a merge is the runtime's to run, every change is one idempotent request, and a workspace/1 runtime is never asked", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.sweepMergedWorkspaces({ deleteSessions: false, graceSeconds: 600 })).toEqual({
        statuses: [expect.objectContaining({ phase: "scheduled", sessions: ["s1"] })],
        unreadable: [{ projectPath: "/w/other", reason: "gh is not signed in" }],
      });
      await client.holdMergedWorkspace("/w/.raccoon/worktrees/a", true);
      expect(await client.removedWorkspaceRecords()).toEqual([expect.objectContaining({ id: "r1", blocked: null })]);
      expect(await client.restoreRemovedWorkspace("r1")).toMatchObject({ record: { id: "r1" }, notes: [] });
      const sent = (method: string) => runtime.sent.find((frame) => frame.method === method)!.params as Record<string, unknown>;
      expect(sent("workspace.sweepMerged")).toMatchObject({ deleteSessions: false, graceSeconds: 600 });
      expect(sent("workspace.holdMerged")).toMatchObject({ path: "/w/.raccoon/worktrees/a", held: true });
      for (const method of ["workspace.sweepMerged", "workspace.holdMerged", "workspace.restoreRemoved"]) {
        expect(typeof sent(method).clientRequestId, method).toBe("string");
        expect(MUTATING_METHODS.has(method), method).toBe(true);
      }
      client.close();

      // A runtime from before it still serves the removal dialog, and is asked nothing more.
      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(WORKSPACE_CAPABILITIES.filter((capability) => capability !== "workspace/2"));
      expect(before.hasCapability("workspace/1")).toBe(true);
      expect(before.hasCapability("workspace/2")).toBe(false);
      await expect(before.sweepMergedWorkspaces({ deleteSessions: false, graceSeconds: 600 })).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.holdMergedWorkspace("/w/a", true)).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.removedWorkspaceRecords()).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.restoreRemovedWorkspace("r1")).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(old.sent.some((frame) => ["workspace.sweepMerged", "workspace.holdMerged", "workspace.removedRecords", "workspace.restoreRemoved"].includes(frame.method))).toBe(false);
      before.close();
    });

    it("pipeline/2: reads every reviewer page independently of pipeline history", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.listPipelineReviewers()).toEqual(["r1", "r2"]);
      expect(runtime.sent.filter((frame) => frame.method === "pipeline.reviewers").map((frame) => frame.params)).toEqual([{}, { after: "r1" }]);
      client.close();
      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(WORKSPACE_CAPABILITIES.filter((capability) => capability !== "pipeline/2"));
      await expect(before.listPipelineReviewers()).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(old.sent.some((frame) => frame.method === "pipeline.reviewers")).toBe(false);
      before.close();
    });

    it("negotiates repository session targets and never sends them to an older runtime", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      const repository = { identity: "github.com/acme/api", directory: "api" };
      await client.createAgentTab({ agent: "codex", useWorktree: true, repository });
      expect(runtime.sent.find((frame) => frame.method === "session.create")?.params).toMatchObject({ repository });
      client.close();
      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(WORKSPACE_CAPABILITIES.filter((capability) => capability !== "session-repository/1"));
      expect(() => before.createAgentTab({ agent: "codex", repository })).toThrow("cloud_repository_session_runtime_update_required");
      expect(old.sent.some((frame) => frame.method === "session.create")).toBe(false);
      await before.createAgentTab({ agent: "codex" });
      before.close();
    });

    it("session-base/1: a new session's base branch goes only to a runtime that takes it (PRO-348)", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      await client.createAgentTab({ agent: "claude", projectId: "p1", useWorktree: true, baseRef: "release/2" });
      expect(runtime.sent.find((frame) => frame.method === "session.create")?.params).toMatchObject({ projectId: "p1", baseRef: "release/2", useWorktree: true });
      client.close();
      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(WORKSPACE_CAPABILITIES.filter((capability) => capability !== "session-base/1"));
      expect(() => before.createAgentTab({ agent: "claude", projectId: "p1", baseRef: "release/2" })).toThrow(WorkspaceRpcError);
      expect(old.sent.some((frame) => frame.method === "session.create")).toBe(false);
      // Without a base it starts from the default branch, as before.
      await before.createAgentTab({ agent: "claude", projectId: "p1", baseRef: null });
      expect(old.sent.find((frame) => frame.method === "session.create")?.params).not.toHaveProperty("baseRef");
      before.close();
    });

    it("keeps a caller's create id: a create whose answer was lost, pressed again, is one session with one first prompt (PRO-348)", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      runtime.loseAnswers = true;
      const id = client.requestId();
      const request = { agent: "claude", prompt: "Add read markers", projectId: "p1", useWorktree: true, clientRequestId: id };
      const first = client.createAgentTab(request);
      await settle();
      runtime.drop();
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      await expect(first).resolves.toMatchObject({ sessionId: "s9", tabId: "t9" });
      // Create pressed again with the id the form kept: answered from the runtime's cache.
      await expect(client.createAgentTab(request)).resolves.toMatchObject({ sessionId: "s9" });
      const creates = runtime.sent.filter((frame) => frame.method === "session.create");
      expect(creates.length).toBeGreaterThanOrEqual(3);
      expect(new Set(creates.map((frame) => (frame.params as { clientRequestId: string }).clientRequestId))).toEqual(new Set([id]));
      expect(creates.every((frame) => (frame.params as { prompt: string }).prompt === "Add read markers")).toBe(true);
      expect(runtime.sessionsCreated).toBe(1);
      client.close();
    });

    it("pipeline/1: the runtime's pipelines are read and steered, a merge is only ever noted, and an older runtime is never asked", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.listPipelines()).toEqual([{ id: "p1", cloud: true, state: "working" }]);
      expect(await client.actOnPipeline("p1", "stop")).toMatchObject({ id: "p1", state: "stopped" });
      expect(await client.noteMerge("p1", "1111111")).toMatchObject({ state: "merged", merged: { commit: "1111111", by: "person" } });
      expect(await client.noteTracker("p1", "Moved ENG-42 to In Review in Linear.")).toMatchObject({ events: [{ kind: "tracker" }] });
      const sent = (method: string) => runtime.sent.find((frame) => frame.method === method)!.params as Record<string, unknown>;
      expect(sent("pipeline.act")).toMatchObject({ pipeline: "p1", action: "stop" });
      expect(sent("pipeline.noteMerge")).toMatchObject({ pipeline: "p1", commit: "1111111" });
      expect(sent("pipeline.noteTracker")).toMatchObject({ pipeline: "p1", message: "Moved ENG-42 to In Review in Linear." });
      for (const method of ["pipeline.act", "pipeline.noteMerge", "pipeline.noteTracker"]) {
        expect(typeof sent(method).clientRequestId, method).toBe("string");
        expect(MUTATING_METHODS.has(method), method).toBe(true);
      }
      // A session started from an issue says so, and hears back what its pipeline is.
      const issue = { provider: "github" as const, id: "433", identifier: "#433", title: "Pipeline", url: "https://github.com/acme/widgets/issues/433" };
      const created = await client.createAgentTab({ agent: "claude", prompt: "Work on it", useWorktree: true, issue, issueBody: "Body", pipeline: true, worktreeName: "433-pipeline" });
      expect(created.pipeline).toMatchObject({ id: "p9" });
      expect(sent("session.create")).toMatchObject({ issue, issueBody: "Body", pipeline: true, worktreeName: "433-pipeline" });
      // Each write is announced on its own.
      const heard: string[] = [];
      const stop = client.onPipeline((pipeline) => heard.push(pipeline.id));
      runtime.deliver({ event: "pipeline.changed", params: { pipeline: { id: "p2" } } });
      runtime.deliver({ event: "pipeline.changed", params: { pipeline: "not one" } });
      runtime.deliver({ event: "session.sessions", params: { sessions: [] } });
      stop();
      runtime.deliver({ event: "pipeline.changed", params: { pipeline: { id: "p3" } } });
      expect(heard).toEqual(["p2"]);
      client.close();

      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(WORKSPACE_CAPABILITIES.filter((capability) => capability !== "pipeline/1"));
      expect(before.hasCapability("pipeline/1")).toBe(false);
      await expect(before.listPipelines()).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.actOnPipeline("p1", "review")).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.noteMerge("p1", "1111111")).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(old.sent.some((frame) => frame.method.startsWith("pipeline."))).toBe(false);
      before.close();
    });

    it("cleanup/1: the runtime is asked about its own worktrees, a removal is one idempotent request, and an older runtime is never asked", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.scanCleanup()).toEqual([{ path: "/w", name: "w", note: null, candidates: [] }]);
      expect(await client.cleanupSize("1", "/w", "/w/a")).toBe(4096);
      expect(await client.cleanupSize("2", "/w", "/w/cancelled")).toBeNull();
      await client.cancelCleanupSizes();
      const results = await client.removeCleanup([{ projectPath: "/w", path: "/w/a", token: "t" }]);
      expect(results).toEqual([expect.objectContaining({ path: "/w/a", outcome: "removed" })]);
      const sent = runtime.sent.find((frame) => frame.method === "cleanup.remove")!.params as Record<string, unknown>;
      expect(sent).toMatchObject({ items: [{ projectPath: "/w", path: "/w/a", token: "t" }] });
      expect(typeof sent.clientRequestId).toBe("string");
      expect(MUTATING_METHODS.has("cleanup.remove")).toBe(true);

      // A removal's caller hears how far it is, in order, and only of its own request.
      const told: string[] = [];
      const pending = client.removeCleanup(
        [
          { projectPath: "/w", path: "/w/b", token: "t", estimatedBytes: 2048 },
          { projectPath: "/w", path: "/w/c", token: "t" },
        ],
        (progress) => told.push(`${progress.kind} ${progress.index}/${progress.total} ${progress.kind === "finished" ? progress.result.path : progress.path}`),
      );
      runtime.deliver({ event: "cleanup.progress", params: { run: "someone-else", kind: "started", index: 0, total: 1, projectPath: "/w", path: "/w/other" } });
      expect(await pending).toHaveLength(2);
      expect(told).toEqual(["started 0/2 /w/b", "step 0/2 /w/b", "finished 0/2 /w/b", "started 1/2 /w/c", "step 1/2 /w/c", "finished 1/2 /w/c"]);
      expect((runtime.sent.at(-1)!.params as { items: unknown[] }).items[0]).toMatchObject({ estimatedBytes: 2048 });
      // Once it has answered, nothing more is heard for that request.
      runtime.deliver({ event: "cleanup.progress", params: { run: (runtime.sent.at(-1)!.params as { clientRequestId: string }).clientRequestId, kind: "step", index: 0, total: 2, path: "/w/b", step: "sessions" } });
      expect(told).toHaveLength(6);
      client.close();

      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect(SESSION_1);
      expect(before.hasCapability("cleanup/1")).toBe(false);
      await expect(before.scanCleanup()).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(before.removeCleanup([{ projectPath: "/w", path: "/w/a", token: "t" }])).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(old.sent.some((frame) => frame.method.startsWith("cleanup."))).toBe(false);
      before.close();
    });

    it("opts into deferred terminal switching and also accepts an older runtime's completed response", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.moveAgentTabToTerminal("s1", "t1")).toEqual({ sessionId: "s1", tabId: "t1" });
      runtime.terminalWaiting = true;
      expect(await client.moveAgentTabToTerminal("s1", "t1", { deferUntilIdle: true })).toMatchObject({ waitingForTurn: true });
      const requests = runtime.sent.filter((frame) => frame.method === "session.toTerminal");
      expect(requests).toHaveLength(2);
      expect(requests[0].params.deferUntilIdle).toBeUndefined();
      expect(requests[1].params.deferUntilIdle).toBe(true);
      client.close();
    });

    it("session/3: an interrupt is one live call, never resent after a drop, and an older runtime is never asked", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      const interrupts = () => runtime.sent.filter((frame) => frame.method === "session.interrupt");
      expect(await client.interruptAgentTab({ sessionId: "s1", tabId: "t1" })).toEqual({ interrupted: true });
      // Not a mutation: it carries no request id for the runtime to answer a second time from.
      expect(interrupts().map((frame) => frame.params)).toEqual([{ sessionId: "s1", tabId: "t1" }]);
      expect(MUTATING_METHODS.has("session.interrupt")).toBe(false);

      // An Escape whose answer was lost with the connection is not typed again into whatever runs afterwards.
      runtime.loseAnswers = true;
      void client.interruptAgentTab({ sessionId: "s1", tabId: "t1" }).catch(() => undefined);
      await settle();
      runtime.drop();
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      await settle();
      expect(interrupts()).toHaveLength(2);
      client.close();

      const old = new FakeRuntime();
      const before = new WorkspaceRpcClient(old, ids);
      old.connect([...SESSION_1, "session/2"]);
      expect(before.hasCapability("session/3")).toBe(false);
      await expect(before.interruptAgentTab({ sessionId: "s1", tabId: "t1" })).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(old.sent.some((frame) => frame.method === "session.interrupt")).toBe(false);
      before.close();
    });

    it("a session/1 runtime is never sent a session/2, pty/2 or agents/1 call", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect(SESSION_1);
      expect(client.hasCapability("session/2")).toBe(false);
      expect(client.hasCapability("session/1")).toBe(true);
      await expect(client.updateSession("s1", { title: "x" })).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(client.addSessionTab("s1", { agent: "claude" })).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(client.deleteSession("s1")).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(client.listRuntimeAgents()).rejects.toMatchObject({ code: "capability_not_granted" });
      await expect(client.createPty({ cols: 80, rows: 24, sessionId: "s1" })).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(runtime.sent.map((frame) => frame.method)).toEqual([]);
      // What session/1 had still works.
      expect((await client.listSessions()).map((entry) => entry.id)).toEqual(["s1"]);
      await client.createPty({ cols: 80, rows: 24 });
      expect((runtime.sent.at(-1)!.params as Record<string, unknown>).sessionId).toBeUndefined();
      client.close();
    });

    it("requires manual status support before updating an older runtime", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect(["session/1", "session/2"]);
      await expect(client.updateSession("s1", { manualStatus: "done" })).rejects.toMatchObject({ code: "capability_not_granted" });
      expect(runtime.sent.some((frame) => frame.method === "session.update")).toBe(false);
      runtime.drop();
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(await client.updateSession("s1", { manualStatus: "in_review" })).toMatchObject({ manualStatus: "in_review" });
      client.close();
    });

    it("updates, adds tabs to and deletes sessions once each, and hands on the session list", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      const lists: string[][] = [];
      client.onSessions((sessions) => lists.push(sessions.map((entry) => entry.title)));

      runtime.loseAnswers = true;
      const updating = client.updateSession("s1", { title: "Fix the login", pinned: true, archived: undefined });
      await settle();
      runtime.drop();
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      const updated = await updating;
      expect(updated).toMatchObject({ title: "Fix the login", pinned: true, archived: false });
      const sends = runtime.sent.filter((frame) => frame.method === "session.update");
      expect(sends).toHaveLength(2);
      expect((sends[0]!.params as Record<string, unknown>).clientRequestId).toBe((sends[1]!.params as Record<string, unknown>).clientRequestId);
      expect("archived" in (sends[0]!.params as Record<string, unknown>)).toBe(false);
      expect(runtime.updates).toBe(1);

      expect(await client.addSessionTab("s1", { agent: "codex", model: "", effort: null, mode: "plan" })).toMatchObject({ tabId: "t2" });
      const add = runtime.sent.find((frame) => frame.method === "session.addTab")!.params as Record<string, unknown>;
      expect(add).toMatchObject({ sessionId: "s1", agent: "codex", mode: "plan" });
      expect("model" in add || "effort" in add).toBe(false);

      expect(await client.deleteSession("s1", { removeWorktree: true })).toEqual({ sessionId: "s1", deleted: ["s1"] });
      expect(runtime.sent.find((frame) => frame.method === "session.delete")!.params).toMatchObject({ sessionId: "s1", removeWorktree: true });

      runtime.deliver({ event: "session.sessions", params: { sessions: [session("s2", "Other")] } });
      expect(lists).toEqual([["Other"]]);
      client.close();
    });

    it("lists runtime agents and the session a terminal was opened for", async () => {
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      const [agent] = await client.listRuntimeAgents();
      expect(agent).toMatchObject({ id: "claude", defaultMode: "bypassPermissions" });
      expect(agent!.models[0]).toMatchObject({ id: "opus", efforts: ["high"] });
      await client.createPty({ cols: 80, rows: 24, sessionId: "s1" });
      expect(runtime.sent.find((frame) => frame.method === "pty.create")!.params).toMatchObject({ sessionId: "s1" });
      const listed = await client.listPtys();
      expect(listed.terminals.map((terminal) => terminal.sessionId)).toEqual(["s1", undefined]);
      client.close();
    });
  });

  describe("PRO-86: agent-pty/1", () => {
    it("addresses an agent tab's terminal by its tab, and asks for a start only when told to", async () => {
      expect(agentPtyId("t1")).toBe("tab:t1");
      const runtime = new FakeRuntime();
      const client = new WorkspaceRpcClient(runtime, ids);
      runtime.connect(["pty/1", "session/1"]);
      // An older runtime: the capability says so before anything is sent.
      expect(client.hasCapability("agent-pty/1")).toBe(false);
      runtime.drop();
      runtime.connect([...WORKSPACE_CAPABILITIES]);
      expect(client.hasCapability("agent-pty/1")).toBe(true);
      await client.controlPty(agentPtyId("t1"), 100, 40).catch(() => undefined);
      await client.controlPty(agentPtyId("t1"), 100, 40, { start: true }).catch(() => undefined);
      const controls = runtime.sent.filter((frame) => frame.method === "pty.control").map((frame) => frame.params);
      expect(controls).toEqual([
        { ptyId: "tab:t1", cols: 100, rows: 40 },
        { ptyId: "tab:t1", cols: 100, rows: 40, start: true },
      ]);
      // It adds no method: the terminal calls are the shells'.
      expect(protocolSource).not.toMatch(/method\("[^"]+", "agent-pty\/1"/);
      client.close();
    });
  });
});

describe("machine/3: a machine's update (PRO-354)", () => {
  it("reads the status, asks to confirm, updates once confirmed, and hears each change", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, () => `req-m3-${Math.random()}`);
    runtime.connect(["session/1", "machine/1", "machine/2", "machine/3"]);
    expect(await client.machineUpdateStatus()).toMatchObject({ method: "installer", current: "0.2.29", available: { version: "0.2.33" }, checkedAt: 1 });
    expect((await client.machineUpdateStatus(true)).checkedAt).toBe(2);
    expect(runtime.sent.filter((frame) => frame.method === "machine.updateStatus").map((frame) => frame.params)).toEqual([{}, { refresh: true }]);
    // Blockers and other computers not confirmed: refused with the status to confirm against.
    const refused = await client.updateMachine({ version: "0.2.33" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(WorkspaceRpcError);
    expect(refused).toMatchObject({ code: "update_confirm", data: { blockers: [{ id: "pty-7" }] } });
    const started = await client.updateMachine({ version: "0.2.33", stop: ["pty-7"], confirmedOthers: ["c2"] });
    expect(started.progress).toEqual({ phase: "downloading", version: "0.2.33", since: 3 });
    const heard: string[] = [];
    const stop = client.onMachineUpdate((status) => heard.push(status.progress.phase));
    runtime.deliver({ event: "machine.updateChanged", params: { status: { ...MACHINE_UPDATE, progress: { phase: "handingOver", version: "0.2.33", since: 4 } } } });
    runtime.deliver({ event: "machine.updateChanged", params: { status: "not one" } });
    runtime.deliver({ event: "machine.changed", params: {} });
    stop();
    runtime.deliver({ event: "machine.updateChanged", params: { status: MACHINE_UPDATE } });
    expect(heard).toEqual(["handingOver"]);
    client.close();
  });

  it("never asks a machine that did not grant machine/3", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, () => `req-m2-${Math.random()}`);
    runtime.connect(["session/1", "machine/1", "machine/2"]);
    expect(client.hasCapability("machine/3")).toBe(false);
    await expect(client.machineUpdateStatus()).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(client.updateMachine({ version: "0.2.33" })).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(runtime.sent.some((frame) => frame.method.startsWith("machine.update"))).toBe(false);
    client.close();
  });
});

describe("a machine project's view of the connection (PRO-347)", () => {
  const params = (runtime: FakeRuntime, method: string) => runtime.sent.filter((frame) => frame.method === method).map((frame) => frame.params as Record<string, unknown>);

  it("names the project on every fs and git call, and on nothing else", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["fs/1", "git/1", "session/1"]);
    const project = client.forProject("p1");
    await project.call("fs.list", { path: "src" }).catch(() => undefined);
    await project.call("git.status", { repo: "." }).catch(() => undefined);
    await project.call("session.list").catch(() => undefined);
    // One given by the caller stays.
    await project.call("fs.read", { path: "a", projectId: "p2" }).catch(() => undefined);
    expect(params(runtime, "fs.list")).toEqual([{ path: "src", projectId: "p1" }]);
    expect(params(runtime, "git.status")).toEqual([{ repo: ".", projectId: "p1" }]);
    expect(params(runtime, "session.list")[0]).not.toHaveProperty("projectId");
    expect(params(runtime, "fs.read")).toEqual([{ path: "a", projectId: "p2" }]);
    client.close();
  });

  it("is one view per project, over the same connection", () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    expect(client.forProject("p1")).toBe(client.forProject("p1"));
    expect(client.forProject("p1")).not.toBe(client.forProject("p2"));
    expect(client.forProject("p1").forProject("p2")).toBe(client.forProject("p2"));
    expect(client.forProject("p1").connection).toBe(client.connection);
    client.close();
  });

  it("creates a terminal in the project unless it is a session's, and watches the project's files", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["pty/1", "pty/2", "fs/1", "session/1"]);
    const project = client.forProject("p1");
    await project.createPty({ cols: 80, rows: 24 }).catch(() => undefined);
    await project.createPty({ cols: 80, rows: 24, sessionId: "s1" }).catch(() => undefined);
    // This fake runtime has no fs.watch; what was asked is what matters.
    void project.watchFiles("src", () => undefined).catch(() => undefined);
    await vi.waitFor(() => expect(params(runtime, "fs.watch")).toHaveLength(1));
    const created = params(runtime, "pty.create");
    expect(created[0]).toMatchObject({ cols: 80, rows: 24, projectId: "p1" });
    expect(created[1]).toMatchObject({ sessionId: "s1" });
    expect(created[1]).not.toHaveProperty("projectId");
    expect(params(runtime, "fs.watch")[0]).toMatchObject({ path: "src", projectId: "p1" });
    client.close();
  });
});

describe("transfer/1: bidirectional project transfer RPC methods", () => {
  it("calls all six transfer.* RPC methods with exact camelCase payloads", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["session/1", "machine/1", "transfer/1"]);
    expect(client.hasCapability("transfer/1")).toBe(true);

    const packed = await client.transferPack({ projectId: "p1", sessionId: "s1" });
    expect(packed).toMatchObject({
      transferId: "tx-1",
      kind: "gitBundle",
      projectName: "demo-app",
      branch: "feat/transfer",
      hasUncommitted: true,
      totalBytes: 12,
      sha256: "deadbeef",
      chunkSize: 262144,
    });
    expect(runtime.sent.find((f) => f.method === "transfer.pack")!.params).toEqual({ projectId: "p1", sessionId: "s1" });

    const chunk = await client.transferReadChunk("tx-1", 0, 262144);
    expect(chunk).toEqual({ dataB64: btoa("hello world!"), offset: 0, eof: true });
    expect(runtime.sent.find((f) => f.method === "transfer.readChunk")!.params).toEqual({
      transferId: "tx-1",
      offset: 0,
      length: 262144,
    });

    const begun = await client.transferBeginApply({
      transferId: "tx-1",
      kind: "gitBundle",
      projectName: "demo-app",
      destinationParent: "/home/dev/projects",
      targetProjectId: "p-target",
      branch: "feat/transfer",
      tip: "aaaa1111",
      snapshot: "bbbb2222",
      remoteUrl: "https://github.com/acme/demo-app.git",
      totalBytes: 12,
      sha256: "deadbeef",
    });
    expect(begun).toEqual({ accepted: true });
    expect(runtime.sent.find((f) => f.method === "transfer.beginApply")!.params).toEqual({
      transferId: "tx-1",
      kind: "gitBundle",
      projectName: "demo-app",
      destinationParent: "/home/dev/projects",
      targetProjectId: "p-target",
      branch: "feat/transfer",
      tip: "aaaa1111",
      snapshot: "bbbb2222",
      remoteUrl: "https://github.com/acme/demo-app.git",
      totalBytes: 12,
      sha256: "deadbeef",
    });

    const written = await client.transferWriteChunk("tx-1", 0, chunk.dataB64);
    expect(written).toEqual({ receivedBytes: 12 });
    expect(runtime.sent.find((f) => f.method === "transfer.writeChunk")!.params).toEqual({
      transferId: "tx-1",
      offset: 0,
      dataB64: chunk.dataB64,
    });

    const applied = await client.transferCommitApply("tx-1", true);
    expect(applied).toMatchObject({
      project: { projectId: "proj-1", name: "demo-app" },
      worktreePath: "/home/dev/projects/demo-app/.worktrees/tx-1",
      branch: "feat/transfer",
    });
    expect(runtime.sent.find((f) => f.method === "transfer.commitApply")!.params).toEqual({
      transferId: "tx-1",
      createWorktree: true,
    });

    const cancelled = await client.transferCancel("tx-1");
    expect(cancelled).toEqual({ ok: true });
    expect(runtime.sent.find((f) => f.method === "transfer.cancel")!.params).toEqual({ transferId: "tx-1" });
    client.close();
  });

  it("refuses transfer.* calls when runtime did not grant transfer/1", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["session/1", "fs/1", "git/1", "workspace-transfer/3"]);
    expect(client.hasCapability("transfer/1")).toBe(false);

    await expect(client.transferPack({ projectId: "p1" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(client.transferReadChunk("tx-1", 0)).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(
      client.transferBeginApply({
        transferId: "tx-1",
        kind: "folderArchive",
        projectName: "demo-app",
        totalBytes: 10,
        sha256: "abc",
      }),
    ).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(client.transferWriteChunk("tx-1", 0, btoa("hi"))).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(client.transferCommitApply("tx-1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(client.transferCancel("tx-1")).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(runtime.sent.some((frame) => frame.method.startsWith("transfer."))).toBe(false);
    client.close();
  });

  it("forwards projectId on transfer.pack via forProject unless already set", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["session/1", "machine/1", "transfer/1"]);
    const view = client.forProject("p-scoped");

    await view.transferPack();
    await view.transferPack({ sessionId: "s1" });
    await view.transferPack({ projectId: "p-explicit" });
    await view.call("transfer.pack", {});
    await view.transferReadChunk("tx-1", 0);

    const packs = runtime.sent.filter((frame) => frame.method === "transfer.pack").map((frame) => frame.params);
    expect(packs).toEqual([
      { projectId: "p-scoped" },
      { sessionId: "s1", projectId: "p-scoped" },
      { projectId: "p-explicit" },
      { projectId: "p-scoped" },
    ]);
    const reads = runtime.sent.filter((frame) => frame.method === "transfer.readChunk").map((frame) => frame.params);
    expect(reads[0]).not.toHaveProperty("projectId");
    client.close();
  });

  it("swarm/1: negotiates capability, enforces gating, sends idempotent mutations, and delivers swarm.event notifications", async () => {
    const runtime = new FakeRuntime();
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect([...WORKSPACE_CAPABILITIES]);
    expect(client.hasCapability("swarm/1")).toBe(true);

    const swarms = await client.listSwarms();
    expect(swarms).toHaveLength(1);
    expect(swarms[0]?.swarmId).toBe("swarm-1");

    const snap = await client.getSwarmSnapshot("swarm-1");
    expect(snap.swarmId).toBe("swarm-1");

    const created = await client.createSwarm({ title: "Batch A1", goal: "Wire swarm/1", sessionId: "s1", tabId: "t1" });
    expect(created.swarmId).toBe("swarm-created");

    const msg = await client.postSwarmMessage({ swarmId: "swarm-created", author: "coordinator", text: "@worker-1 start" });
    expect(msg.seq).toBe(2);

    const added = await client.addSwarmWorker({ swarmId: "swarm-created", name: "worker-1", brief: "Implement" });
    expect(added.name).toBe("worker-1");

    const killed = await client.killSwarmWorker("swarm-created", "worker-1");
    expect(killed.state).toBe("killed");
    expect(killed.keptWorktree).toBe("/workspace/.worktrees/worker-1");

    const sticky = await client.getSwarmSticky("s1");
    expect(sticky).toEqual({ scopeKey: "s1", config: { enabled: true, workers: 3, workspaceMode: "branch" } });

    const setSticky = await client.setSwarmSticky({
      scopeKey: "s1",
      config: { enabled: true, workers: 4, workspaceMode: "share" },
    });
    expect(setSticky).toEqual({ scopeKey: "s1", config: { enabled: true, workers: 4, workspaceMode: "share" } });

    for (const method of ["swarm.create", "swarm.postMessage", "swarm.addWorker", "swarm.killWorker", "swarm.setSticky"]) {
      expect(MUTATING_METHODS.has(method), method).toBe(true);
      const sent = runtime.sent.find((frame) => frame.method === method)?.params as Record<string, unknown> | undefined;
      expect(typeof sent?.clientRequestId, method).toBe("string");
    }

    const received: unknown[] = [];
    const unlisten = client.onSwarmEvent((ev) => received.push(ev));
    runtime.deliver({
      event: "swarm.event",
      params: {
        swarmId: "swarm-created",
        seq: 5,
        event: { kind: "messagePosted", swarmId: "swarm-created", message: msg },
      },
    });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ swarmId: "swarm-created", seq: 5, event: { kind: "messagePosted" } });
    unlisten();
    client.close();

    // Runtime without swarm/1 rejects every swarm.* call before sending anything.
    const old = new FakeRuntime();
    const before = new WorkspaceRpcClient(old, ids);
    old.connect(WORKSPACE_CAPABILITIES.filter((cap) => cap !== "swarm/1"));
    expect(before.hasCapability("swarm/1")).toBe(false);
    await expect(before.listSwarms()).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.getSwarmSnapshot("swarm-1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.createSwarm({ title: "A", goal: "B" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.postSwarmMessage({ swarmId: "swarm-1", text: "hi" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.addSwarmWorker({ swarmId: "swarm-1", name: "w1", brief: "b" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.killSwarmWorker("swarm-1", "w1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.getSwarmSticky("s1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(before.setSwarmSticky({ scopeKey: "s1", enabled: true })).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(old.sent.some((frame) => frame.method.startsWith("swarm."))).toBe(false);
    before.close();
  });

  it("hands on the running text of the answer, and every event the runtime sent just before it", async () => {
    const msgs = new Set<(m: unknown) => void>();
    const states = new Set<(s: WorkspaceConnectionState) => void>();
    const live = { seq: 1, blocks: [{ block: { messageId: "m1", index: 0 }, kind: "text", text: "so far" }] };
    // As many as the runtime keeps during the read (`MAX_BUFFERED_SESSION_EVENTS`).
    const early = Array.from({ length: 1024 }, (_, at) => at + 2);
    const client = new WorkspaceRpcClient({
      send: (frame) => {
        if (frame.method === "session.subscribe") queueMicrotask(() => {
          for (const seq of early) for (const l of msgs) l({ event: "session.event", params: { subscriptionId: "sub-1", cursor: `7:e1:${seq}`, event: { seq } } });
          for (const l of msgs) l({ id: frame.id, ok: true, result: { subscriptionId: "sub-1", sessionId: "s1", tabId: "t1", events: [], cursor: "7:e1:1", hasMore: false, live } });
        });
        return true;
      },
      onMessage: (l) => { msgs.add(l); return () => msgs.delete(l); },
      onState: (l) => { states.add(l); return () => states.delete(l); },
      close: () => {},
    });
    for (const l of states) l(connected());
    const order: unknown[] = [];
    await client.subscribeSession("s1", "t1", (event) => order.push((event as { seq: number }).seq), { onReplayed: (text) => order.push(text) });
    expect(order).toEqual([live, ...early]);
    client.close();
  });

  it("paginates session.subscribe across multiple pages until hasMore is false (S4)", async () => {
    const msgs = new Set<(m: unknown) => void>();
    const states = new Set<(s: WorkspaceConnectionState) => void>();
    const requests: RpcWireRequest[] = [];
    let subCount = 0;
    const allEvents = [
      { cursor: "7:e1:1", event: { id: "e1", seq: 1 } },
      { cursor: "7:e1:2", event: { id: "e2", seq: 2 } },
      { cursor: "7:e1:3", event: { id: "e3", seq: 3 } },
      { cursor: "7:e1:4", event: { id: "e4", seq: 4 } },
    ];
    const transport: WorkspaceTransport = {
      send: (frame) => {
        requests.push(frame);
        if (frame.method === "session.subscribe") {
          const params = (frame.params ?? {}) as { sinceCursor?: string; maxBytes?: number };
          const since = params.sinceCursor ? Number(params.sinceCursor.split(":")[2]) : 0;
          const remaining = allEvents.filter((e) => e.event.seq > since);
          const page = remaining.slice(0, 2);
          const hasMore = remaining.length > 2;
          const lastCursor = page.at(-1)?.cursor ?? params.sinceCursor ?? "7:e1:0";
          const result = hasMore
            ? { subscriptionId: null, sessionId: "s1", tabId: "t1", events: page, cursor: lastCursor, hasMore: true }
            : { subscriptionId: `sub-${++subCount}`, sessionId: "s1", tabId: "t1", events: page, cursor: lastCursor, hasMore: false };
          queueMicrotask(() => { for (const l of msgs) l({ id: frame.id, ok: true, result }); });
        }
        return true;
      },
      onMessage: (l) => { msgs.add(l); return () => msgs.delete(l); },
      onState: (l) => { states.add(l); return () => states.delete(l); },
      close: () => {},
    };
    const client = new WorkspaceRpcClient(transport);
    for (const l of states) l(connected());
    const received: number[] = [];
    const cursors: (string | undefined)[] = [];
    let replayed = 0;
    const stop = await client.subscribeSession("s1", "t1", (ev) => received.push((ev as { seq: number }).seq), {
      onCursor: (c) => cursors.push(c),
      onReplayed: () => { replayed++; },
    });
    expect(received).toEqual([1, 2, 3, 4]);
    expect(replayed).toBe(1);
    expect(cursors.at(-1)).toBe("7:e1:4");
    expect(requests.filter((r) => r.method === "session.subscribe")).toHaveLength(2);
    const requestedMaxBytes = (requests[0]!.params as { maxBytes?: number }).maxBytes ?? 0;
    expect(requestedMaxBytes).toBeGreaterThan(0);
    // Sealed (+82 B) + JSON-RPC envelope + base64 (~4/3) must fit comfortably inside the 1 MiB relay frame limit.
    expect(Math.ceil((requestedMaxBytes + 1024) / 3) * 4).toBeLessThan(1024 * 1024);
    expect((requests[1]!.params as { sinceCursor?: string }).sinceCursor).toBe("7:e1:2");

    // Live events stream normally after final page attaches.
    for (const l of msgs) l({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "7:e1:5", event: { id: "e5", seq: 5 } } });
    expect(received).toEqual([1, 2, 3, 4, 5]);
    stop();
    client.close();
  });

  it("stops auto-resuming session.subscribe after 2 consecutive mid-flight drops on older VMs (S4 fallback)", async () => {
    const msgs = new Set<(m: unknown) => void>();
    const states = new Set<(s: WorkspaceConnectionState) => void>();
    let subscribes = 0;
    let drops = 0;
    let up = false;
    const connect = () => {
      up = true;
      for (const l of states) l(connected());
    };
    const drop = () => {
      drops++;
      up = false;
      for (const l of states) l({ state: "reconnecting", attempt: drops, reason: "1006", retryInMs: 10 });
    };
    const transport: WorkspaceTransport = {
      send: (frame) => {
        if (!up) return false;
        if (frame.method === "session.subscribe") {
          subscribes++;
          // Simulate oversized frame killing the socket before a reply arrives.
          queueMicrotask(() => drop());
        }
        return true;
      },
      onMessage: (l) => { msgs.add(l); return () => msgs.delete(l); },
      onState: (l) => { states.add(l); return () => states.delete(l); },
      close: () => {},
    };
    const client = new WorkspaceRpcClient(transport);
    connect();
    let oversizedCalls = 0;
    const stop = await client.subscribeSession("s1", "t1", () => {}, {
      onOversized: () => { oversizedCalls++; },
    });
    // First drop already happened during initial subscribe; reconnect triggers attempt 2 -> drop 2 -> circuit opens.
    await Promise.resolve();
    connect();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    // Third reconnect must NOT send another session.subscribe.
    connect();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(subscribes).toBe(2);
    expect(drops).toBe(2);
    expect(oversizedCalls).toBe(1);
    stop();
    client.close();
  });

  it("persists mid-flight drop count across unsubscribe on disconnect and fresh subscribeSession on reconnect (S4 React cleanup)", async () => {
    const msgs = new Set<(m: unknown) => void>();
    const states = new Set<(s: WorkspaceConnectionState) => void>();
    let subscribes = 0;
    let drops = 0;
    let up = false;
    const connect = () => {
      up = true;
      for (const l of states) l(connected());
    };
    const drop = () => {
      drops++;
      up = false;
      for (const l of states) l({ state: "reconnecting", attempt: drops, reason: "1006", retryInMs: 10 });
    };
    const transport: WorkspaceTransport = {
      send: (frame) => {
        if (!up) return false;
        if (frame.method === "session.subscribe") {
          subscribes++;
          queueMicrotask(() => drop());
        }
        return true;
      },
      onMessage: (l) => { msgs.add(l); return () => msgs.delete(l); },
      onState: (l) => { states.add(l); return () => states.delete(l); },
      close: () => {},
    };
    const client = new WorkspaceRpcClient(transport);
    let oversizedCalls = 0;

    // Attempt 1: connect -> subscribe -> drops mid-flight -> React unsubscribes on disconnect.
    connect();
    const stop1 = await client.subscribeSession("s1", "t1", () => {}, { onOversized: () => { oversizedCalls++; } });
    stop1();

    // Attempt 2: reconnect -> fresh subscribeSession -> drops mid-flight -> trips onOversized -> React unsubscribes.
    connect();
    const stop2 = await client.subscribeSession("s1", "t1", () => {}, { onOversized: () => { oversizedCalls++; } });
    stop2();
    expect(subscribes).toBe(2);
    expect(drops).toBe(2);
    expect(oversizedCalls).toBe(1);

    // Attempt 3: reconnect -> fresh subscribeSession must NOT send a 3rd RPC; immediately invokes onOversized.
    connect();
    const stop3 = await client.subscribeSession("s1", "t1", () => {}, { onOversized: () => { oversizedCalls++; } });
    stop3();
    expect(subscribes).toBe(2);
    expect(drops).toBe(2);
    expect(oversizedCalls).toBe(2);

    // Manual Retry clears the breaker and allows a fresh attempt.
    client.resetSessionOversized("s1", "t1");
    connect();
    const stop4 = await client.subscribeSession("s1", "t1", () => {}, { onOversized: () => { oversizedCalls++; } });
    stop4();
    expect(subscribes).toBe(3);
    client.close();
  });

  it("does not regress session.subscribe cursor backwards on late out-of-order events (S5)", async () => {
    const msgs = new Set<(m: unknown) => void>();
    const states = new Set<(s: WorkspaceConnectionState) => void>();
    const transport: WorkspaceTransport = {
      send: (frame) => {
        if (frame.method === "session.subscribe") {
          queueMicrotask(() => {
            for (const l of msgs) l({ id: frame.id, ok: true, result: { subscriptionId: "sub-1", events: [], cursor: "7:e1:0" } });
          });
        }
        return true;
      },
      onMessage: (l) => { msgs.add(l); return () => msgs.delete(l); },
      onState: (l) => { states.add(l); return () => states.delete(l); },
      close: () => {},
    };
    const client = new WorkspaceRpcClient(transport);
    for (const l of states) l(connected());
    const received: number[] = [];
    let latestCursor: string | undefined;
    const stop = await client.subscribeSession("s1", "t1", (ev) => received.push((ev as { seq: number }).seq), {
      onCursor: (c) => { latestCursor = c; },
    });
    // seq 2 arrives first, then late seq 1 arrives.
    for (const l of msgs) l({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "7:e1:2", event: { id: "e2", seq: 2 } } });
    for (const l of msgs) l({ event: "session.event", params: { subscriptionId: "sub-1", cursor: "7:e1:1", event: { id: "e1", seq: 1 } } });
    expect(received).toEqual([2, 1]);
    expect(latestCursor).toBe("7:e1:2");
    stop();
    client.close();
  });

  it("supports session/5 (resendMessage, setFastMode, dismissFastModeNotice) and session-usage/1 with older-runtime gating (C1, C2, C5)", async () => {
    const runtime = new FakeRuntime();
    const send = runtime.send.bind(runtime);
    runtime.send = (frame) => {
      if (frame.method === "session.resendMessage") {
        runtime.sent.push(frame);
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: {} }));
        return true;
      }
      if (frame.method === "session.setFastMode" || frame.method === "session.dismissFastModeNotice") {
        runtime.sent.push(frame);
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { tab: { sessionId: "s1", tabId: "t1", fastMode: frame.method === "session.setFastMode" ? Boolean((frame.params as { enabled?: boolean }).enabled) : false } } }));
        return true;
      }
      if (frame.method === "session.usage") {
        runtime.sent.push(frame);
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { usage: { sessionId: "s1", title: "Fix login", tabs: [] }, windows: [] } }));
        return true;
      }
      return send(frame);
    };
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["session/1", "session/5", "session-usage/1"]);

    await client.resendAgentMessage("s1", "t1", 7);
    const fast = await client.setAgentFastMode("s1", "t1", true);
    expect(fast?.fastMode).toBe(true);
    await client.dismissAgentFastModeNotice("s1", "t1");
    const usage = await client.sessionUsage("s1");
    expect(usage.usage.sessionId).toBe("s1");
    for (const method of ["session.resendMessage", "session.setFastMode", "session.dismissFastModeNotice"]) {
      expect(MUTATING_METHODS.has(method), method).toBe(true);
      const sent = runtime.sent.find((f) => f.method === method);
      expect(sent).toBeDefined();
    }
    client.close();

    // Older runtime without session/5 or session-usage/1 rejects before sending.
    const old = new FakeRuntime();
    const older = new WorkspaceRpcClient(old, ids);
    old.connect(["session/1", "session/4"]);
    await expect(older.resendAgentMessage("s1", "t1", 7)).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.setAgentFastMode("s1", "t1", true)).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.dismissAgentFastModeNotice("s1", "t1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.sessionUsage("s1")).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(old.sent).toHaveLength(0);
    older.close();
  });

  it("supports session/6, ai-assist/1, and mcp-status/1 with older-runtime gating (C3, C6, C7, C8)", async () => {
    const runtime = new FakeRuntime();
    const send = runtime.send.bind(runtime);
    runtime.send = (frame) => {
      switch (frame.method) {
        case "session.answerTerminalPrompt":
          runtime.sent.push(frame);
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { ok: true } }));
          return true;
        case "session.setUnread":
          runtime.sent.push(frame);
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { ok: true, unread: Boolean((frame.params as { unread?: boolean }).unread) } }));
          return true;
        case "session.askSideQuestion":
          runtime.sent.push(frame);
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { answer: "VM answer", harness: "claude", model: "haiku", durationMs: 12 } }));
          return true;
        case "session.cancelSideQuestion":
        case "session.aiEditCancel":
          runtime.sent.push(frame);
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { ok: true } }));
          return true;
        case "session.aiEdit":
        case "session.aiEditDraft":
          runtime.sent.push(frame);
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { text: "Polished on VM" } }));
          return true;
        case "session.mcpStatus":
          runtime.sent.push(frame);
          queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { harness: "claude", cwd: "/w", servers: [], checkedAt: "2026-12-24T00:00:00Z" } }));
          return true;
        default:
          return send(frame);
      }
    };
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(["session/1", "session/6", "ai-assist/1", "mcp-status/1"]);

    await expect(client.answerTerminalPrompt("s1", "t1", "p-1", 0)).resolves.toEqual({ ok: true });
    await expect(client.setAgentTabUnread("s1", "t1", true)).resolves.toEqual({ ok: true, unread: true });
    await expect(client.askSideQuestion({ sessionId: "s1", tabId: "t1", question: "Why?" })).resolves.toMatchObject({ answer: "VM answer" });
    await expect(client.cancelSideQuestion("sq-1")).resolves.toEqual({ ok: true });
    await expect(client.aiEdit({ sessionId: "s1", tabId: "t1", requestId: "e-1", edit: { kind: "fix" }, text: "hi" })).resolves.toEqual({ text: "Polished on VM" });
    await expect(client.aiEditDraft({ sessionId: "s1", requestId: "e-2", edit: { kind: "fix" }, text: "hi" })).resolves.toEqual({ text: "Polished on VM" });
    await expect(client.aiEditCancel("e-1")).resolves.toEqual({ ok: true });
    await expect(client.mcpStatus({ sessionId: "s1", tabId: "t1" })).resolves.toMatchObject({ harness: "claude", servers: [] });
    client.close();

    // Older runtime without session/6, ai-assist/1, or mcp-status/1 rejects before sending.
    const old = new FakeRuntime();
    const older = new WorkspaceRpcClient(old, ids);
    old.connect(["session/1", "session/5"]);
    await expect(older.answerTerminalPrompt("s1", "t1", "p-1", 0)).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.setAgentTabUnread("s1", "t1", true)).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.askSideQuestion({ sessionId: "s1", tabId: "t1", question: "Why?" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.cancelSideQuestion("sq-1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.aiEdit({ sessionId: "s1", tabId: "t1", requestId: "e-1", edit: { kind: "fix" }, text: "hi" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.aiEditDraft({ sessionId: "s1", requestId: "e-2", edit: { kind: "fix" }, text: "hi" })).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.aiEditCancel("e-1")).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.mcpStatus({ sessionId: "s1", tabId: "t1" })).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(old.sent).toHaveLength(0);
    older.close();
  });

  it("negotiates and calls session/7 issue linking methods and rejects on older runtimes (D4)", async () => {
    const runtime = new FakeRuntime();
    const issue = {
      provider: "linear" as const,
      id: "lin-1",
      identifier: "PRO-42",
      title: "Fix cloud parity",
      url: "https://linear.app/acme/issue/PRO-42",
    };
    const send = runtime.send.bind(runtime);
    runtime.send = (frame) => {
      if (frame.method === "session.linkIssue") {
        runtime.sent.push(frame);
        const params = (frame.params ?? {}) as { sessionId: string; issue: unknown };
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { session: { id: params.sessionId, title: "Cloud session", issue: params.issue } } }));
        return true;
      }
      if (frame.method === "session.unlinkIssue") {
        runtime.sent.push(frame);
        const params = (frame.params ?? {}) as { sessionId: string };
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { session: { id: params.sessionId, title: "Cloud session", issue: null } } }));
        return true;
      }
      return send(frame);
    };
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(WORKSPACE_CAPABILITIES);
    expect(client.hasCapability("session/7")).toBe(true);
    await expect(client.linkSessionIssue("s1", issue)).resolves.toMatchObject({ id: "s1", issue });
    await expect(client.unlinkSessionIssue("s1")).resolves.toMatchObject({ id: "s1", issue: null });
    client.close();

    const old = new FakeRuntime();
    const older = new WorkspaceRpcClient(old, ids);
    old.connect(["session/1", "session/6"]);
    expect(older.hasCapability("session/7")).toBe(false);
    await expect(older.linkSessionIssue("s1", issue)).rejects.toMatchObject({ code: "capability_not_granted" });
    await expect(older.unlinkSessionIssue("s1")).rejects.toMatchObject({ code: "capability_not_granted" });
    expect(old.sent).toHaveLength(0);
    older.close();
  });

  it("composer/6: stages pre-session attachments via attachPart and sends images/files on createAgentTab", async () => {
    const runtime = new FakeRuntime();
    const send = runtime.send.bind(runtime);
    runtime.send = (frame) => {
      if (frame.method === "session.attach") {
        runtime.sent.push(frame);
        const params = (frame.params ?? {}) as { attachmentId: string; last: boolean };
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { attachmentId: params.attachmentId, size: 3, complete: params.last } }));
        return true;
      }
      if (frame.method === "session.create") {
        runtime.sent.push(frame);
        queueMicrotask(() => runtime.deliver({ id: frame.id, ok: true, result: { sessionId: "s-pre", tabId: "t-pre" } }));
        return true;
      }
      return send(frame);
    };
    const client = new WorkspaceRpcClient(runtime, ids);
    runtime.connect(WORKSPACE_CAPABILITIES);
    expect(client.hasCapability("composer/6")).toBe(true);

    const attached = await client.attachPart({
      attachmentId: "pre-img-01",
      mediaType: "image/png",
      name: "shot.png",
      offset: 0,
      data: "YWJj",
      last: true,
    });
    expect(attached).toEqual({ attachmentId: "pre-img-01", size: 3, complete: true });
    const attachParams = runtime.sent.find((frame) => frame.method === "session.attach")!.params as Record<string, unknown>;
    expect(attachParams).not.toHaveProperty("sessionId");
    expect(attachParams).not.toHaveProperty("tabId");

    await expect(client.createAgentTab({ agent: "claude", images: ["pre-img-01"], files: [] })).resolves.toEqual({ sessionId: "s-pre", tabId: "t-pre" });
    const createParams = runtime.sent.find((frame) => frame.method === "session.create")!.params as Record<string, unknown>;
    expect(createParams).toMatchObject({ agent: "claude", images: ["pre-img-01"] });
    expect(createParams).not.toHaveProperty("files");
    client.close();

    const old = new FakeRuntime();
    const older = new WorkspaceRpcClient(old, ids);
    old.connect(["session/1", "composer/3", "composer/4"]);
    expect(older.hasCapability("composer/6")).toBe(false);
    expect(() =>
      older.attachPart({ attachmentId: "pre-img-02", mediaType: "image/png", offset: 0, data: "YWJj", last: true }),
    ).toThrow(WorkspaceRpcError);
    expect(() =>
      older.attachPart({ sessionId: "s1", attachmentId: "pre-img-03", mediaType: "image/png", offset: 0, data: "YWJj", last: true }),
    ).toThrow(WorkspaceRpcError);
    expect(() =>
      older.createAgentTab({ agent: "claude", images: ["pre-img-02"] }),
    ).toThrow(WorkspaceRpcError);
    expect(old.sent).toHaveLength(0);
    older.close();

    // Symmetric composer/3 gate: composer/6 without composer/3 still refuses image uploads and creates.
    const noImageCap = new FakeRuntime();
    const noImageClient = new WorkspaceRpcClient(noImageCap, ids);
    noImageCap.connect(["session/1", "composer/6"]);
    expect(() =>
      noImageClient.attachPart({ attachmentId: "pre-img-04", mediaType: "image/png", offset: 0, data: "YWJj", last: true }),
    ).toThrow(WorkspaceRpcError);
    expect(() =>
      noImageClient.createAgentTab({ agent: "claude", images: ["pre-img-04"] }),
    ).toThrow(WorkspaceRpcError);
    expect(noImageCap.sent).toHaveLength(0);
    noImageClient.close();
  });
});
