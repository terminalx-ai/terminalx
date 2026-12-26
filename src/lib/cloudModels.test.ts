import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcClient, type RuntimeAgent, type WorkspaceConnectionState } from "@terminalx/portable/workspace";
import type { ModelInfo } from "@/lib/api";
import { modelOptionText } from "@/lib/models";
import {
  STANDARD_CLOUD_AGENTS,
  fallbackCloudHarnesses,
  machineAgentSignInReason,
  withheldModeReason,
  resetCloudModelsCache,
  useCloudAntigravityStatus,
  usePickerModels,
  useRuntimeModelsState,
} from "./cloudModels";
import { FakeAgentRuntime } from "@/test/fakeAgentRuntime";

const opus: ModelInfo = { id: "opus", label: "Opus", harness: "claude", alias: true, resolved: "claude-opus-5-5", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: true, upgrade: null, description: null };
const local = [opus, { ...opus, id: "claude-opus-5-5", alias: false }];
const agents = (version: string): RuntimeAgent[] => [{
  id: "claude", name: "Claude Code", caps: {}, modes: [], defaultMode: "bypassPermissions",
  models: [{ ...opus, resolved: version }, { ...opus, id: version, label: "VM pinned model", alias: false, resolved: null }],
}];
afterEach(() => {
  cleanup();
  resetCloudModelsCache();
  vi.useRealTimers();
});

describe("workspace model discovery", () => {
  it("shares the runtime list across pickers and refreshes it on demand", async () => {
    const runtime = new FakeAgentRuntime();
    runtime.agents = agents("claude-opus-4-6");
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();
    const first = renderHook(() => usePickerModels(local, true, client, "claude"));
    const second = renderHook(() => usePickerModels(local, true, client, "claude"));
    await waitFor(() => expect(first.result.current.models.map((m) => m.id)).toEqual(["opus", "claude-opus-4-6"]));
    expect(second.result.current.models).toEqual(first.result.current.models);
    expect(modelOptionText(first.result.current.models[0], first.result.current.models)).toBe("Opus (latest · Opus 4.6)");
    expect(runtime.methods("runtime.agents")).toHaveLength(1);
    runtime.agents = agents("claude-opus-5");
    await act(() => first.result.current.refresh());
    expect(second.result.current.models[1].id).toBe("claude-opus-5");
  });

  it("drops pinned choices immediately offline and reads anew on reconnect", async () => {
    const runtime = new FakeAgentRuntime();
    runtime.agents = agents("claude-opus-4-6");
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();
    const { result } = renderHook(() => usePickerModels(local, true, client, "claude"));
    await waitFor(() => expect(result.current.models).toHaveLength(2));
    for (const state of ["reconnecting", "suspended"] as const) {
      act(() => runtime.emit({ state } as WorkspaceConnectionState));
      expect(result.current.models.map((m) => m.id)).toEqual(["opus"]);
      expect(result.current.models[0].resolved).toBeNull();
      await act(() => result.current.refresh());
      expect(runtime.methods("runtime.agents")).toHaveLength(1);
    }
    runtime.agents = agents("claude-opus-5");
    act(() => runtime.connect());
    await waitFor(() => expect(result.current.models[1]?.id).toBe("claude-opus-5"));
    expect(runtime.methods("runtime.agents")).toHaveLength(2);
  });

  it("never carries a response across workspaces or reconnects, even if it arrives late", async () => {
    const runtime = new FakeAgentRuntime();
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();
    let resolve!: (agents: RuntimeAgent[]) => void;
    vi.spyOn(client, "listRuntimeAgents").mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const { result, rerender } = renderHook(({ client }) => usePickerModels(local, true, client, "claude"), { initialProps: { client } });
    act(() => runtime.emit({ state: "reconnecting" } as WorkspaceConnectionState));
    await act(async () => resolve(agents("claude-opus-4-6")));
    expect(result.current.models.map((m) => m.id)).toEqual(["opus"]);
    const other = new FakeAgentRuntime();
    other.agents = agents("claude-opus-5");
    const otherClient = new WorkspaceRpcClient(other);
    other.connect();
    rerender({ client: otherClient });
    await waitFor(() => expect(result.current.models[1]?.id).toBe("claude-opus-5"));
  });

  it("uses aliases when the runtime is absent, old, or fails to answer", async () => {
    const runtime = new FakeAgentRuntime();
    runtime.capabilities = ["session/1"];
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();
    const { result, rerender } = renderHook(({ client }: { client: WorkspaceRpcClient | null }) => usePickerModels(local, true, client, "claude"), { initialProps: { client: null } as { client: WorkspaceRpcClient | null } });
    expect(result.current.models.map((m) => m.id)).toEqual(["opus"]);
    rerender({ client });
    await act(() => result.current.refresh());
    expect(runtime.methods("runtime.agents")).toHaveLength(0);
    const read = vi.spyOn(client, "listRuntimeAgents").mockRejectedValue(new Error("unavailable"));
    runtime.capabilities.push("agents/1");
    act(() => runtime.connect());
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(result.current.models.map((m) => m.id)).toEqual(["opus"]);
    expect(modelOptionText(result.current.models[0], result.current.models)).toBe("Opus (latest)");
  });
});

describe("a mode an agent refuses on the computer it runs on", () => {
  const claude = (withheldModes?: RuntimeAgent["withheldModes"]) => [{ id: "claude", withheldModes }];

  it("is told with that computer's reason, however the mode is spelled, and of that agent alone", () => {
    const agents = claude([{ id: "bypassPermissions", reason: "TerminalX runs as root here." }]);
    for (const mode of ["bypassPermissions", "bypass", ""]) expect(withheldModeReason(agents, "claude", mode), mode).toBe("TerminalX runs as root here.");
    expect(withheldModeReason(agents, "claude", "auto")).toBeNull();
    expect(withheldModeReason(agents, "codex", "bypassPermissions")).toBeNull();
  });

  it("is not claimed where the computer does not say, or has not answered", () => {
    expect(withheldModeReason(claude(), "claude", "bypassPermissions")).toBeNull();
    expect(withheldModeReason(null, "claude", "bypassPermissions")).toBeNull();
  });
});

describe("an agent not signed in on a machine (PRO-350)", () => {
  const codex = (signIn?: RuntimeAgent["signIn"]): RuntimeAgent => ({ id: "codex", name: "Codex", caps: {}, modes: [], defaultMode: "", models: [], ...(signIn ? { signIn } : {}) });

  it("names the agent and the machine, and says where to sign in", () => {
    expect(machineAgentSignInReason([codex("signedOut")], "codex", "dev-server")).toBe("Codex is not signed in on dev-server. Sign in from its machine page.");
  });

  it("says nothing when it is signed in, could not be told, or the runtime does not say", () => {
    expect(machineAgentSignInReason([codex("signedIn")], "codex", "dev-server")).toBeNull();
    expect(machineAgentSignInReason([codex("unknown")], "codex", "dev-server")).toBeNull();
    expect(machineAgentSignInReason([codex()], "codex", "dev-server")).toBeNull();
    expect(machineAgentSignInReason(null, "codex", "dev-server")).toBeNull();
    expect(machineAgentSignInReason([codex("signedOut")], "claude", "dev-server")).toBeNull();
  });
});

describe("remembered VM agents, retry backoff, and Antigravity sign-in status (A8, A9, A4)", () => {
  const twoAgents = (): RuntimeAgent[] => [
    { id: "claude", name: "Claude Code", caps: {}, modes: [], defaultMode: "bypassPermissions", models: [{ ...opus, resolved: "claude-opus-4-6" }] },
    { id: "antigravity", name: "Antigravity", caps: {}, modes: [], defaultMode: "default", models: [{ ...opus, id: "agy-1", label: "Agy 1", resolved: null }] },
  ];

  it("remembers each workspace's last agent list across disconnects and sleep, and falls back to standard cloud agents when uncached (A8)", async () => {
    const runtime = new FakeAgentRuntime();
    runtime.agents = twoAgents();
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();

    const { result, rerender } = renderHook(
      ({ c }: { c: WorkspaceRpcClient | null }) => useRuntimeModelsState(c, "cloud:org-1:ws-a8"),
      { initialProps: { c: client as WorkspaceRpcClient | null } },
    );
    await waitFor(() => expect(result.current.reading?.agents.map((a) => a.id)).toEqual(["claude", "antigravity"]));

    // Link drops: live reading clears, remembered list keeps Claude Code + Antigravity.
    act(() => runtime.emit({ state: "reconnecting", attempt: 1, reason: "1006", retryInMs: 250 }));
    expect(result.current.reading).toBeNull();
    expect(result.current.remembered?.agents.map((a) => a.id)).toEqual(["claude", "antigravity"]);

    // Workspace sleeps (client = null): remembered list still available by workspaceKey.
    rerender({ c: null });
    expect(result.current.remembered?.agents.map((a) => a.id)).toEqual(["claude", "antigravity"]);

    // Uncached workspace falls back to session-used agents + standard cloud agents.
    expect(fallbackCloudHarnesses(null, ["antigravity"])).toEqual(["antigravity", ...STANDARD_CLOUD_AGENTS.filter((a) => a !== "antigravity")]);
  });

  it("retries failed agent discovery automatically with exponential backoff and surfaces error state (A9)", async () => {
    vi.useFakeTimers();
    const runtime = new FakeAgentRuntime();
    runtime.agents = twoAgents();
    const client = new WorkspaceRpcClient(runtime);
    let fail = 1;
    const orig = client.listRuntimeAgents.bind(client);
    const spy = vi.spyOn(client, "listRuntimeAgents").mockImplementation(async () => {
      if (fail-- > 0) throw new Error("temporarily unavailable");
      return orig();
    });
    runtime.connect();

    const { result } = renderHook(() => useRuntimeModelsState(client, "cloud:org-1:ws-a9"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe("temporarily unavailable");
    expect(result.current.reading).toBeNull();

    // Backoff retry succeeds automatically.
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBeNull();
    expect(result.current.reading?.agents.map((a) => a.id)).toEqual(["claude", "antigravity"]);
  });

  it("checks antigravity.status when connected with manage access, and skips it without manage access (A4)", async () => {
    const runtime = new FakeAgentRuntime();
    runtime.capabilities = ["session/1", "agents/1", "antigravity-login/1"];
    const client = new WorkspaceRpcClient(runtime);
    const statusSpy = vi.spyOn(client, "antigravityStatus").mockResolvedValue({ cliAvailable: true, signedIn: false } as never);
    runtime.connect();

    const { result, unmount } = renderHook(() => useCloudAntigravityStatus(client));
    await waitFor(() => expect(result.current.checked).toBe(true));
    expect(result.current.signedIn).toBe(false);
    expect(statusSpy).toHaveBeenCalledTimes(1);
    unmount();

    // View-only / non-manage attachment must not query antigravity.status.
    const viewerRuntime = new FakeAgentRuntime();
    viewerRuntime.capabilities = ["session/1", "agents/1", "antigravity-login/1"];
    const viewerClient = new WorkspaceRpcClient(viewerRuntime);
    const viewerSpy = vi.spyOn(viewerClient, "antigravityStatus");
    viewerRuntime.emit({
      state: "connected",
      runtimeGeneration: 7,
      runtimeEpoch: "e1",
      runtimeVersion: "0.2.2",
      capabilities: viewerRuntime.capabilities,
      authority: "participate",
    });
    const viewer = renderHook(() => useCloudAntigravityStatus(viewerClient));
    await act(async () => { await Promise.resolve(); });
    expect(viewer.result.current.checked).toBe(false);
    expect(viewer.result.current.signedIn).toBeNull();
    expect(viewerSpy).not.toHaveBeenCalled();
  });
});
