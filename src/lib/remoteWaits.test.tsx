import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { replaceTabEvents } from "@/lib/agentEvents";
import type { OutboxEntry, OutboxState } from "@/lib/cloudAgentApi";
import type { AgentEvent } from "@/types/events";
import type { RemoteSession } from "./remoteWaits";

const fake = vi.hoisted(() => ({
  read: vi.fn(() => () => {}), follow: vi.fn(async () => () => {}), decide: vi.fn(async (): Promise<unknown> => null), takesLive: true,
  client: null as unknown, machine: null as unknown,
  connection: { state: "suspended", authority: null } as { state: string; authority: string | null },
  outbox: [] as unknown[],
  wake: true, refresh: vi.fn(async () => {}), org: { source: "live", error: null, fetchedAt: Infinity } as Record<string, unknown>, operation: null as unknown,
  workspace: { state: "ready", authority: "manage", you: null } as Record<string, unknown>,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => { throw new Error("no native side"); }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/cloudAgents", async (original) => ({ ...await original<typeof import("@/lib/cloudAgents")>(), readCloudAgentTab: fake.read, followCloudAgentTab: fake.follow, decideCloudAgent: fake.decide, takesLiveCommands: () => fake.takesLive, getCloudAgents: () => ({ tabs: [], outbox: fake.outbox }) }));
vi.mock("@/lib/account", async (original) => ({ ...await original<typeof import("@/lib/account")>(), getAccount: () => ({ status: { state: "signed-in", agentCommandWake: fake.wake } }) }));
vi.mock("@/lib/cloudConnections", async (original) => ({ ...await original<typeof import("@/lib/cloudConnections")>(), connectedCloudClient: () => fake.client, cloudConnectionInfo: () => fake.connection }));
vi.mock("@/lib/machineCatalog", async (original) => ({ ...await original<typeof import("@/lib/machineCatalog")>(), liveMachineClient: () => fake.machine }));
vi.mock("@/lib/cloudCatalog", async (original) => ({ ...await original<typeof import("@/lib/cloudCatalog")>(), refreshCloudCatalog: fake.refresh, getCloudCatalog: () => ({ orgs: { o: fake.org } }), findCloudWorkspace: () => (fake.workspace ? { workspace: fake.workspace, latestOperation: fake.operation } : null) }));

const { answerRemote, cloudAccessBlocked, decisionOutcome, remoteAnswerBlocked, useRemoteAsk } = await import("./remoteWaits");

const cloud = (extra: object = {}) => ({ kind: "cloud", key: "cloud:o:w:s", id: "cloud:o:w:s", orgId: "o", workspaceId: "w", sessionId: "s", stopped: false, reportedAt: 1, tabs: [{ tabId: "t", status: "waiting", harness: "claude" }], ...extra }) as unknown as RemoteSession;
const machine = { kind: "machine", key: "machine:m:p:s", id: "machine:m:p:s", machineId: "m", sessionId: "s", tabs: [{ tabId: "t", status: "waiting", harness: "claude" }] } as unknown as RemoteSession;
const ask = [{ id: "e1", seq: 1, sessionId: "s", tabId: "t", ts: "", harness: "claude", payload: { type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "Bash", input: { command: "ls" }, reason: "It leaves the project", options: [] } }] as unknown as AgentEvent[];

beforeEach(() => {
  vi.clearAllMocks();
  fake.wake = true; fake.org = { source: "live", error: null, fetchedAt: Infinity }; fake.operation = null; fake.refresh.mockReset().mockResolvedValue(undefined);
  fake.outbox = []; fake.client = null; fake.machine = null; fake.takesLive = true;
  fake.connection = { state: "suspended", authority: null };
  fake.workspace = { state: "ready", authority: "manage", you: null };
  replaceTabEvents("s", "t", []);
});
afterEach(cleanup);

describe("what a remote chat asks", () => {
  it("is read from the newest checkpoint of a VM that is not connected, without a connection", () => {
    const { result } = renderHook(() => useRemoteAsk(cloud()));
    expect(fake.read).toHaveBeenCalledWith({ organizationId: "o", workspaceId: "w" }, "t", null, "s");
    expect(result.current).toBeNull();
    act(() => replaceTabEvents("s", "t", ask));
    // With all of it: the reason a check gives is what keeps such a request from being answered on a row.
    expect(result.current).toMatchObject({ sessionId: "s", tabId: "t", ask: { requestId: "r", reason: "It leaves the project" } });
  });

  it("is read again when the server has newer word of the VM, and not at every other change", () => {
    const { rerender } = renderHook(({ session }) => useRemoteAsk(session), { initialProps: { session: cloud() } });
    rerender({ session: cloud({ title: "Renamed" }) });
    expect(fake.read).toHaveBeenCalledTimes(1);
    rerender({ session: cloud({ reportedAt: 2 }) });
    expect(fake.read).toHaveBeenCalledTimes(2);
  });

  it("comes over the machine's own connection, and is not asked for while it is away", () => {
    renderHook(() => useRemoteAsk(machine));
    expect(fake.follow).not.toHaveBeenCalled();
    cleanup();
    fake.machine = { connection: { state: "connected" } };
    renderHook(() => useRemoteAsk(machine));
    expect(fake.follow).toHaveBeenCalledWith({ organizationId: "", workspaceId: "machine:m" }, "t", fake.machine);
    expect(fake.read).not.toHaveBeenCalled();
  });

  it("is not read for a chat that does not wait, nor for a VM that only needs recovery", () => {
    renderHook(() => useRemoteAsk(cloud({ tabs: [{ tabId: "t", status: "in_progress" }] })));
    renderHook(() => useRemoteAsk(cloud({ tabs: [{ tabId: "t", status: "waiting", failure: true }] })));
    expect(fake.read).not.toHaveBeenCalled();
  });
});

describe("an answer to a remote chat", () => {
  it("is not sent to a VM that is stopped, so that it is never woken in passing", async () => {
    await expect(answerRemote(cloud({ stopped: true }), "t", "r", { option: "allow" })).rejects.toThrow("This VM is stopped");
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it("is refused to somebody who may only look, or who may not approve", async () => {
    fake.workspace = { state: "ready", authority: "participate", you: null };
    expect(cloudAccessBlocked({ orgId: "o", workspaceId: "w" })).toContain("View only");
    fake.workspace = { state: "ready", authority: "participate", you: { role: "driver", canApprove: false } };
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).rejects.toThrow("Waiting for someone who can approve");
    fake.workspace = { state: "ready", authority: "participate", you: { role: "driver", canApprove: true } };
    expect(cloudAccessBlocked({ orgId: "o", workspaceId: "w" })).toBeNull();
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it("goes to a machine only while it is connected and takes answers", async () => {
    expect(remoteAnswerBlocked(machine)).toContain("Not connected");
    fake.machine = { connection: { state: "connected" } };
    fake.takesLive = false;
    expect(remoteAnswerBlocked(machine)).toContain("newer TerminalX");
    fake.takesLive = true;
    await answerRemote(machine, "t", "r", { answers: { "Which?": "This" } });
    expect(fake.decide).toHaveBeenCalledWith({ organizationId: "", workspaceId: "machine:m" }, "t", { requestId: "r", answers: { "Which?": "This" } }, fake.machine, {});
  });

  it("asks a server that can to start nothing, and says that the VM is stopped when it refuses", async () => {
    fake.decide.mockResolvedValueOnce({ clientCommandId: "c1" });
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).resolves.toBe("sent");
    expect(fake.decide).toHaveBeenLastCalledWith({ organizationId: "o", workspaceId: "w" }, "t", { requestId: "r", optionId: "allow" }, null, { wake: false });
    fake.decide.mockRejectedValueOnce("cloud_workspace_stopped");
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).rejects.toThrow("This VM is stopped");
  });

  it("reads the list again before it answers over a server that starts a VM for any answer", async () => {
    fake.wake = false;
    fake.decide.mockResolvedValue({ clientCommandId: "c1" });
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).resolves.toBe("sent");
    expect(fake.refresh).toHaveBeenCalledWith("o");
    expect(fake.decide).toHaveBeenLastCalledWith({ organizationId: "o", workspaceId: "w" }, "t", { requestId: "r", optionId: "allow" }, null, {});
    fake.decide.mockClear();
    // The row's own list still says that it runs. The new one does not.
    fake.refresh.mockImplementation(async () => { fake.workspace = { state: "suspended", authority: "manage", you: null }; });
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).rejects.toThrow("This VM is stopped");
    fake.refresh.mockImplementation(async () => { fake.workspace = { state: "ready", authority: "manage", you: null }; fake.operation = { state: "running", action: "suspend" }; });
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).rejects.toThrow("This VM is stopped");
    fake.operation = null;
    fake.refresh.mockRejectedValue(new Error("no network"));
    fake.org = { source: "live", error: "no network", fetchedAt: 1 };
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).rejects.toThrow("not known whether this VM is running");
    expect(fake.decide).not.toHaveBeenCalled();
  });

  it("answers a connected VM over such a server without asking for the list", async () => {
    fake.wake = false;
    fake.client = { connection: { state: "connected" } };
    fake.connection = { state: "connected", authority: "manage" };
    fake.decide.mockResolvedValueOnce({ clientCommandId: "c1" });
    await expect(answerRemote(cloud(), "t", "r", { option: "allow" })).resolves.toBe("sent");
    expect(fake.refresh).not.toHaveBeenCalled();
  });

  it("does not pass for sent when an earlier one stands, or another is just on its way", async () => {
    fake.outbox = [{ clientCommandId: "first" }];
    fake.decide.mockResolvedValueOnce({ clientCommandId: "first" });
    await expect(answerRemote(cloud(), "t", "r", { option: "deny" })).resolves.toBe("earlier");
    fake.decide.mockResolvedValueOnce(null);
    await expect(answerRemote(cloud(), "t", "r", { option: "deny" })).resolves.toBe("sending");
  });

  it("is told by what became of it on its way", () => {
    const entry = (state: OutboxState, category?: string) => [{ clientCommandId: "c", tabId: "t", kind: "permission-decision", requestId: "r", state, category, createdAt: 1, updatedAt: 1 }] as OutboxEntry[];
    expect(decisionOutcome([], "r")).toBeNull();
    expect(decisionOutcome(entry("queued"), "r")).toEqual({ state: "sent" });
    expect(decisionOutcome(entry("rejected", "request-not-pending"), "r")).toEqual({ state: "late" });
    expect(decisionOutcome(entry("rejected", "forbidden"), "r")).toMatchObject({ state: "failed" });
    expect(decisionOutcome(entry("expired"), "r")).toMatchObject({ state: "failed" });
    expect(decisionOutcome(entry("outcome-unknown"), "r")).toEqual({ state: "unknown" });
    expect(decisionOutcome(entry("queued"), "another")).toBeNull();
  });
});
