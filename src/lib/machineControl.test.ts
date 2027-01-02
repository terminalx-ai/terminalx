import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineConnectionState } from "@/types/machines";

const store = {
  ready: true,
  machines: [{ machineId: "m1", name: "Mac mini", version: "0.2.30" }],
  states: {} as Record<string, MachineConnectionState>,
  connections: {} as Record<string, unknown>,
  attachErrors: {} as Record<string, string>,
  error: null,
};
const live: { client: unknown } = { client: null };
const reconnect = vi.fn(async (_machineId: string): Promise<void> => undefined);
const signInPairedMachineFromThisComputer = vi.fn();
const lendEphemeralAccessGrant = vi.fn();
const revokeEphemeralAccessGrant = vi.fn();

vi.mock("@/lib/remoteAuthRelay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/remoteAuthRelay")>()),
  signInPairedMachineFromThisComputer: (...args: unknown[]) => signInPairedMachineFromThisComputer(...args),
  lendEphemeralAccessGrant: (...args: unknown[]) => lendEphemeralAccessGrant(...args),
  revokeEphemeralAccessGrant: (...args: unknown[]) => revokeEphemeralAccessGrant(...args),
}));

vi.mock("@/lib/machineConnections", () => ({
  getMachineConnections: () => store,
  isMachineDisconnected: () => false,
  reconnectMachine: (machineId: string) => reconnect(machineId),
  subscribeMachineConnections: () => () => undefined,
}));
vi.mock("@/lib/machineCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/machineCatalog")>()),
  liveMachineClient: () => live.client,
}));

const { answerMachineControl, connectedClient, CONNECT_WITHIN_MS, stateRefusal } = await import("@/lib/machineControl");

const machine = { machineId: "m1", name: "Mac mini" };

/** A clock the test moves: `sleep` advances it instead of waiting. */
function clock() {
  let at = 1_000;
  const slept: number[] = [];
  return {
    now: () => at,
    sleep: async (ms: number) => {
      slept.push(ms);
      at += ms;
    },
    slept,
  };
}

beforeEach(() => {
  store.states = {};
  store.connections = {};
  store.attachErrors = {};
  live.client = null;
  reconnect.mockClear();
  signInPairedMachineFromThisComputer.mockReset();
  lendEphemeralAccessGrant.mockReset();
  revokeEphemeralAccessGrant.mockReset();
});

describe("machine control", () => {
  it("gives each state that cannot answer its own code, as native code does", () => {
    const codes = (state: MachineConnectionState) => stateRefusal("Mac mini", state)?.code ?? null;
    expect(codes({ state: "idle" })).toBeNull();
    expect(codes({ state: "connecting", trying: ["lan"] })).toBeNull();
    expect(codes({ state: "direct", route: { kind: "lan", endpoint: "ws://10.0.0.2:6768/machine/1" }, since: 1, rttMs: 4 })).toBeNull();
    expect(codes({ state: "offline", lastSeenAt: null, retryInMs: 10_000 })).toBe("machine_offline");
    expect(codes({ state: "reconnecting", lostAt: 1, attempt: 1, retryInMs: 250, trying: [] })).toBe("machine_offline");
    expect(codes({ state: "needsUpdate", version: "0.2.1", side: "machine" })).toBe("machine_needs_update");
    expect(codes({ state: "updating", version: "0.2.41", since: 1 })).toBe("machine_updating");
    expect(codes({ state: "accessRemoved" })).toBe("machine_access_removed");
    expect(codes({ state: "disconnected" })).toBe("machine_disconnected");
  });

  it("refuses an offline machine at once, without waiting for it", async () => {
    store.states.m1 = { state: "offline", lastSeenAt: null, retryInMs: 10_000 };
    const time = clock();
    await expect(connectedClient(machine, time.sleep, time.now)).rejects.toMatchObject({ code: "machine_offline" });
    expect(time.slept).toEqual([]);
  });

  it("attaches a machine this window does not hold and waits a bounded time for it", async () => {
    const time = clock();
    const client = { connection: { state: "connected" }, hasCapability: () => true };
    store.states.m1 = { state: "connecting", trying: ["lan"] };
    reconnect.mockImplementationOnce(async (_machineId: string) => {
      store.connections.m1 = {};
    });
    const waiting = connectedClient(machine, async (ms) => {
      await time.sleep(ms);
      if (time.slept.length === 3) live.client = client;
    }, time.now);
    await expect(waiting).resolves.toBe(client);
    expect(reconnect).toHaveBeenCalledTimes(1);

    // One that never connects is refused as offline once the bound has passed: never a socket timeout.
    live.client = null;
    const slow = clock();
    await expect(connectedClient(machine, slow.sleep, slow.now)).rejects.toMatchObject({ code: "machine_offline" });
    expect(slow.slept.reduce((sum, ms) => sum + ms, 0)).toBe(CONNECT_WITHIN_MS);
  });

  it("says when the machine's version does not serve a command", async () => {
    live.client = { connection: { state: "connected" }, hasCapability: (capability: string) => capability !== "session/2" };
    const answer = await answerMachineControl("sessions.rename", { machine, session: "s1", title: "New" });
    expect(answer).toMatchObject({ ok: false, error: { code: "machine_unsupported" } });
    if (!answer.ok) expect(answer.error.message).toContain("Mac mini runs TerminalX 0.2.30");
  });

  it("previews a worktree delete whatever its verdict, and refuses the delete itself without --force", async () => {
    const candidate = { projectPath: "/srv/api", path: "/srv/api-wt/fix", name: "fix", branch: "fix", managed: true, verdict: "dirty", reason: "2 files changed", lastActivity: null, sessions: [], token: "t1" };
    const removeCleanup = vi.fn();
    live.client = {
      connection: { state: "connected" },
      hasCapability: () => true,
      machineProjects: async () => [{ projectId: "p1", name: "api", path: "/srv/api", kind: "git", defaultBranch: "main", archived: false }],
      scanCleanup: async () => [{ path: "/srv/api", name: "api", note: null, candidates: [candidate] }],
      removeCleanup,
    };
    const preview = await answerMachineControl("worktrees.delete", { machine, worktree: "fix", dryRun: true });
    expect(preview).toMatchObject({ ok: true, result: { dryRun: true, wouldRemove: false, worktree: { name: "fix", verdict: "dirty" } } });
    expect(await answerMachineControl("worktrees.delete", { machine, worktree: "fix", dryRun: true, force: true })).toMatchObject({ ok: true, result: { wouldRemove: true } });
    expect(await answerMachineControl("worktrees.delete", { machine, worktree: "fix", confirmed: true })).toMatchObject({ ok: false, error: { code: "worktree_not_safe" } });
    expect(removeCleanup).not.toHaveBeenCalled();
  });

  it("answers an unknown command or a missing machine in the CLI's error shape", async () => {
    expect(await answerMachineControl("exec", { machine })).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(await answerMachineControl("read", { target: "s1" })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  });

  it("gates paired-machine auth actions on auth-relay/1 and enforces opt-in for ephemeral grants", async () => {
    live.client = {
      connection: { state: "connected" },
      hasCapability: (capability: string) => capability !== "auth-relay/1",
    };
    const unsupported = await answerMachineControl("auth.signIn", { machine, cli: "claude" });
    expect(unsupported).toMatchObject({ ok: false, error: { code: "machine_unsupported" } });

    live.client = {
      connection: { state: "connected" },
      hasCapability: () => true,
      authRelayStatus: vi.fn(async () => ({ phase: "completed" })),
    };
    expect(await answerMachineControl("auth.status", { machine })).toMatchObject({
      ok: true,
      result: { machine: { id: "m1", name: "Mac mini" }, status: { phase: "completed" } },
    });

    signInPairedMachineFromThisComputer.mockResolvedValueOnce({
      status: "completed",
      machineId: "m1",
      cli: "claude",
      attemptId: "att-1",
    });
    expect(await answerMachineControl("auth.signIn", { machine, cli: "claude" })).toMatchObject({
      ok: true,
      result: { status: "completed", cli: "claude", attemptId: "att-1" },
    });

    // Path B grant lending must require explicit optIn: true.
    expect(await answerMachineControl("auth.lendGrant", { machine, provider: "claude" })).toMatchObject({
      ok: false,
      error: { code: "confirmation_required" },
    });
    expect(lendEphemeralAccessGrant).not.toHaveBeenCalled();

    lendEphemeralAccessGrant.mockResolvedValueOnce({
      provider: "claude",
      credentialId: "desktop-claude-local",
      grantId: "lent-1",
      epoch: 1,
      expiresAt: 123456,
      tmpfsBacked: true,
    });
    expect(await answerMachineControl("auth.lendGrant", { machine, provider: "claude", optIn: true })).toMatchObject({
      ok: true,
      result: { grant: { provider: "claude", tmpfsBacked: true } },
    });

    revokeEphemeralAccessGrant.mockResolvedValueOnce({ provider: "claude", revoked: true });
    expect(await answerMachineControl("auth.revokeGrant", { machine, provider: "claude" })).toMatchObject({
      ok: true,
      result: { provider: "claude", revoked: true },
    });
  });

  it("returns history_unavailable instead of empty events when reading a tab whose replay hit oversized fallback", async () => {
    const { applyLiveTabs, resetCloudAgents } = await import("@/lib/cloudAgents");
    const { machineAgentScope } = await import("@/lib/machineCatalog");
    resetCloudAgents();
    const scope = machineAgentScope("m1");
    applyLiveTabs(scope, [
      {
        sessionId: "s1",
        tabId: "t1",
        harness: "antigravity",
        title: "Test tab",
        status: "idle",
        model: "gemini-4-neon",
        effort: null,
        permissionMode: "bypassPermissions",
        created: "2026-12-26T00:00:00Z",
        modified: "2026-12-26T00:00:00Z",
        lastSeq: 1072,
        pendingPermissions: [],
        followUps: [],
        process: "not-started",
      },
    ]);
    live.client = {
      connection: { state: "connected" },
      hasCapability: () => true,
      onState: () => () => undefined,
      listSessions: async () => [{ id: "s1", projectId: "p1", activeTab: "t1" }],
      subscribeSession: async (_sid: string, _tid: string, _onEvent: unknown, options?: { onOversized?: (err: unknown) => void }) => {
        options?.onOversized?.(new Error("frame_too_large"));
        return () => undefined;
      },
    };
    const answer = await answerMachineControl("read", { machine, target: "machine:m1:p1:s1" });
    expect(answer).toMatchObject({
      ok: false,
      error: { code: "history_unavailable" },
    });
    resetCloudAgents();
  });

  it("returns history_unavailable on the very first mid-flight subscribe drop with a real WorkspaceRpcClient", async () => {
    const { WorkspaceRpcClient } = await import("@terminalx/portable/workspace");
    const { applyLiveTabs, resetCloudAgents } = await import("@/lib/cloudAgents");
    const { machineAgentScope } = await import("@/lib/machineCatalog");
    resetCloudAgents();
    const scope = machineAgentScope("m1");
    const tab = {
      sessionId: "s1",
      tabId: "t1",
      harness: "antigravity",
      title: "Test tab",
      status: "idle" as const,
      model: "gemini-4-neon",
      effort: null,
      permissionMode: "bypassPermissions",
      created: "2026-12-26T00:00:00Z",
      modified: "2026-12-26T00:00:00Z",
      lastSeq: 1072,
      pendingPermissions: [],
      followUps: [],
      process: "not-started" as const,
    };
    applyLiveTabs(scope, [tab]);

    const msgs = new Set<(m: unknown) => void>();
    const states = new Set<(s: import("@terminalx/portable/workspace").WorkspaceConnectionState) => void>();
    let up = false;
    let subscribes = 0;
    const emitState = (s: import("@terminalx/portable/workspace").WorkspaceConnectionState) => {
      for (const l of [...states]) l(s);
    };
    const connect = () => {
      up = true;
      emitState({
        state: "connected",
        runtimeGeneration: 1,
        runtimeEpoch: "ep-1",
        runtimeVersion: "0.2.83",
        capabilities: ["session/1", "session/2", "agents/1"],
        authority: "manage",
      });
    };
    const transport = {
      send: (frame: { id: string; method: string }) => {
        if (!up) return false;
        if (frame.method === "session.list") {
          queueMicrotask(() => {
            for (const l of [...msgs]) l({ id: frame.id, ok: true, result: { sessions: [{ id: "s1", projectId: "p1", activeTab: "t1" }] } });
          });
        } else if (frame.method === "session.tabs") {
          queueMicrotask(() => {
            for (const l of [...msgs]) l({ id: frame.id, ok: true, result: { tabs: [tab] } });
          });
        } else if (frame.method === "session.subscribe") {
          subscribes++;
          // Simulate relay dropping the socket mid-flight before any reply arrives.
          queueMicrotask(() => {
            up = false;
            emitState({ state: "reconnecting", attempt: subscribes, reason: "1006", retryInMs: 5000 });
          });
        }
        return true;
      },
      onMessage: (l: (m: unknown) => void) => { msgs.add(l); return () => msgs.delete(l); },
      onState: (l: (s: import("@terminalx/portable/workspace").WorkspaceConnectionState) => void) => { states.add(l); return () => states.delete(l); },
      close: () => {},
    };
    const client = new WorkspaceRpcClient(transport as never);
    live.client = client;

    // Drop #1 (midFlightDrops = 1, below the 2-drop breaker): must fail with history_unavailable instead of empty events.
    connect();
    const first = await answerMachineControl("read", { machine, target: "machine:m1:p1:s1" });
    expect(subscribes).toBe(1);
    expect(first).toMatchObject({ ok: false, error: { code: "history_unavailable" } });

    // Drop #2 (midFlightDrops = 2, trips onOversized): also returns history_unavailable with the oversized message.
    connect();
    const second = await answerMachineControl("read", { machine, target: "machine:m1:p1:s1" });
    expect(subscribes).toBe(2);
    expect(second).toMatchObject({ ok: false, error: { code: "history_unavailable" } });

    client.close();
    resetCloudAgents();
  });
});

describe("letting a phone in (machine/11)", () => {
  it("is no command's to ask", async () => {
    const { answerMachineControl } = await import("./machineControl");
    for (const action of ["phoneCode", "phoneStatus", "phoneAllow", "phoneDecline", "phones", "phoneRemove"]) {
      for (const name of [action, `machine.${action}`]) {
        expect(await answerMachineControl(name, { machine: "dev-server", codeId: "c", requestId: "r", fingerprint: "f" })).toMatchObject({ ok: false, error: { code: "unsupported" } });
      }
    }
  });
});

describe("an app that works on another computer", () => {
  const tab = {
    sessionId: "s1", tabId: "t1", harness: "codex", title: null, status: "completed" as const, model: "gpt", effort: null, permissionMode: "auto",
    created: "2026-12-30T00:00:00Z", modified: "2026-12-30T00:00:00Z", lastSeq: 3, pendingPermissions: [], followUps: [], process: "exited" as const,
  };

  it("gets the agent's reply from a wait that asks for it", async () => {
    const { applyLiveTabs, getCloudAgents, resetCloudAgents } = await import("@/lib/cloudAgents");
    const { mergeTabEvents } = await import("@/lib/agentEvents");
    const { machineAgentScope } = await import("@/lib/machineCatalog");
    resetCloudAgents();
    const said = (seq: number, payload: Record<string, unknown>) => ({ id: `r${seq}`, sessionId: "s1", tabId: "t1", harness: "codex", seq, ts: "2026-12-30T00:00:00Z", payload });
    const events = [said(1, { type: "user_message", text: "Which tests are weakest?" }), said(2, { type: "assistant_text", text: "Three of them." }), said(3, { type: "turn_completed", status: "ok" })];
    live.client = {
      connection: { state: "connected" },
      hasCapability: () => true,
      onState: () => () => undefined,
      listSessions: async () => [{ id: "s1", projectId: "p1", activeTab: "t1" }],
      listAgentTabs: async () => [tab],
      subscribeAgentTab: async () => () => undefined,
      call: async () => ({ sessions: [{ id: "s1", projectId: "p1", activeTab: "t1" }] }),
    };
    applyLiveTabs(machineAgentScope("m1"), [tab as never]);
    // Followed already, as a tab that shows on screen is.
    getCloudAgents(machineAgentScope("m1")).tabs[0].live = true;
    mergeTabEvents("s1", "t1", events as never);
    const ask = { machine, target: "s1", timeoutSeconds: 1 };
    expect(await answerMachineControl("wait", { ...ask, withReply: true })).toMatchObject({ ok: true, result: { reason: "stop", reply: "Three of them." } });
    const plain = await answerMachineControl("wait", ask);
    expect(plain).toMatchObject({ ok: true, result: { reason: "stop" } });
    expect((plain as { result: object }).result).not.toHaveProperty("reply");
    resetCloudAgents();
  });

  it("holds a lost connection for a moment: whether the chat goes on by itself is known only after its state", async () => {
    const { applyLiveTabs, getCloudAgents, resetCloudAgents } = await import("@/lib/cloudAgents");
    const { mergeTabEvents } = await import("@/lib/agentEvents");
    const { machineAgentScope } = await import("@/lib/machineCatalog");
    const { waitForMachineTab } = await import("./machineControl");
    const said = (tabId: string, seq: number, payload: Record<string, unknown>) => ({ id: `${tabId}${seq}`, sessionId: "s1", tabId, harness: "codex", seq, ts: "2026-12-30T00:00:00Z", payload });
    /** How long the wait held a chat that stopped on `kind`, and what it said. */
    const waited = async (tabId: string, kind: string, timeoutSeconds: number) => {
      resetCloudAgents();
      const waits = { ...tab, tabId, status: "waiting" as const, lastSeq: 2 };
      live.client = {
        connection: { state: "connected" }, hasCapability: () => true, onState: () => () => undefined,
        listSessions: async () => [{ id: "s1", projectId: "p1", activeTab: tabId }], listAgentTabs: async () => [waits],
        subscribeAgentTab: async () => () => undefined, call: async () => ({ sessions: [{ id: "s1", projectId: "p1", activeTab: tabId }] }),
      };
      applyLiveTabs(machineAgentScope("m1"), [waits as never]);
      getCloudAgents(machineAgentScope("m1")).tabs[0].live = true;
      mergeTabEvents("s1", tabId, [said(tabId, 1, { type: "user_message", text: "Go" }), said(tabId, 2, { type: "recovery", kind })] as never);
      let now = 1_000_000;
      const answer = await waitForMachineTab({ machine, target: "s1", timeoutSeconds }, async (ms) => { now += ms; }, () => now);
      return [now - 1_000_000, answer.reason];
    };
    expect(await waited("lost", "disconnected", 20)).toEqual([3_000, "recovery"]);
    // Nothing goes on after a failure like this, and a short wait says what it knows at its own end.
    expect(await waited("failed", "failed", 20)).toEqual([0, "recovery"]);
    expect(await waited("short", "disconnected", 1)).toEqual([1_000, "recovery"]);
    resetCloudAgents();
  });

  it("starts the agent this person uses, or the first that is ready there", async () => {
    const { setPrefs } = await import("@/lib/prefs");
    setPrefs({ lastAgent: "codex", lastAgentChosen: true });
    const started = async (agents: { id: string; name: string; signIn?: string }[] | null, asked?: string) => {
      const createAgentTab = vi.fn(async (_request: { agent: string }) => ({ tabId: "t9", sessionId: "s9" }));
      live.client = {
        connection: { state: "connected" },
        hasCapability: (name: string) => name !== "agents/1" || agents !== null,
        requestId: () => "id",
        machineProjects: async () => [{ projectId: "p1", name: "api", path: "/api", archived: false }],
        runtimeAgentsReport: async () => ({ agents }),
        createAgentTab,
      };
      expect(await answerMachineControl("sessions.create", { machine, project: "p1", prompt: "go", ...(asked ? { agent: asked } : {}) })).toMatchObject({ ok: true });
      return createAgentTab.mock.calls[0][0].agent;
    };
    const claude = { id: "claude", name: "Claude Code", signIn: "signedIn" };
    const codex = { id: "codex", name: "Codex", signIn: "signedIn" };
    expect(await started([claude, codex])).toBe("codex");
    expect(await started([claude, codex], "claude")).toBe("claude");
    expect(await started([claude])).toBe("claude");
    expect(await started([{ ...codex, signIn: "signedOut" }, claude])).toBe("claude");
    expect(await started(null)).toBe("codex");
  });
});
