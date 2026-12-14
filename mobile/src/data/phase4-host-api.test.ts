import { describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi } from "./host-api";
import { HostRefusal } from "./host-refusal";

vi.mock("expo-crypto", () => ({ randomUUID: () => "phase4-client-id" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));

function makeHostApi(request: ReturnType<typeof vi.fn>) {
  const api = new HostApi({
    request,
    onEvent: () => () => undefined,
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  return { api };
}

describe("HostApi Phase 4 capability helpers", () => {
  it("reads all 6 Phase 4 capability flags and caches sync.capabilities", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        artifacts: 1,
        customizations: 1,
        hostAdmin: 1,
        voiceDuplex: 1,
        statsResources: 1,
        previewsSnapshots: 1,
      },
    });
    const { api } = makeHostApi(request);

    await expect(api.hasArtifacts()).resolves.toBe(true);
    await expect(api.hasCustomizations()).resolves.toBe(true);
    await expect(api.hasHostAdmin()).resolves.toBe(true);
    await expect(api.hasVoiceDuplex()).resolves.toBe(true);
    await expect(api.hasStatsResources()).resolves.toBe(true);
    await expect(api.hasPreviewsSnapshots()).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("returns false for older hosts omitting Phase 4 capabilities", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      value: { macSettings: 1, automations: 1 },
    });
    const { api } = makeHostApi(request);

    await expect(api.hasArtifacts()).resolves.toBe(false);
    await expect(api.hasCustomizations()).resolves.toBe(false);
    await expect(api.hasHostAdmin()).resolves.toBe(false);
    await expect(api.hasVoiceDuplex()).resolves.toBe(false);
    await expect(api.hasStatsResources()).resolves.toBe(false);
    await expect(api.hasPreviewsSnapshots()).resolves.toBe(false);
  });
});

describe("HostApi Phase 4 wire contract — extended mac.settings & all 31 RPCs", () => {
  it("supports backwards-compatible and extended mac.settings / mac.setSettings", async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "sync.capabilities") return { ok: true, value: { macSettings: 1, hostAdmin: 1 } };
      return {
        ok: true,
        value: {
          nativeCodex: params?.nativeCodex ?? false,
          defaultAgent: params?.defaultAgent ?? "claude",
          defaultModel: params?.defaultModel ?? "claude-sonnet-4-6",
          defaultEffort: params?.defaultEffort ?? null,
          dataPrivacyMode: params?.dataPrivacyMode ?? true,
          dataPrivacyManaged: false,
        },
      };
    });
    const { api } = makeHostApi(request);

    const read = await api.macSettings();
    expect(read).toMatchObject({ nativeCodex: false, defaultAgent: "claude", dataPrivacyMode: true });

    await api.setNativeCodex(true);
    expect(request).toHaveBeenLastCalledWith("mac.setSettings", { nativeCodex: true });

    await api.setMacSettings({
      defaultAgent: "codex",
      defaultModel: null,
      defaultEffort: "high",
      dataPrivacyMode: true,
    });
    expect(request).toHaveBeenLastCalledWith("mac.setSettings", {
      defaultAgent: "codex",
      defaultModel: null,
      defaultEffort: "high",
      dataPrivacyMode: true,
    });
  });

  it("PRO-641: sends exact camelCase wire params for Artifacts, Customizations, and Host Admin RPCs", async () => {
    const request = vi.fn(async () => ({ ok: true, value: { ok: true } }));
    const { api } = makeHostApi(request);

    // Artifacts (4)
    await api.artifactsList({ sessionId: "s1" });
    await api.artifactsGet({ sessionId: "s1", slug: "report", version: 3 });
    await api.teamArtifactsList({ orgId: "org-1", includeTemplates: true });
    await api.teamArtifactsGet({ artifactId: "ta-1", version: 2 });

    // Customizations (3)
    await api.customizationsList({ sessionId: "s1", refresh: true });
    await api.customizationsSetEnabled({ kind: "mcp", id: "linear", enabled: false });
    await api.mcpProbe({ id: "linear", harness: "claude", forceRefresh: true });

    // Host & Project Admin (12)
    await api.actionsList({ sessionId: "s1" });
    await api.actionsStates({ sessionId: "s1" });
    await api.actionsRun({ sessionId: "s1", actionId: "dev", restart: true });
    await api.setupStatus({ sessionId: "s1" });
    await api.setupRerun({ sessionId: "s1" });
    await api.accountsList({ provider: "claude" });
    await api.accountsSetDefault({ provider: "claude", accountId: null, projectId: "p1" });
    await api.accountsSetAutoSwitch({
      provider: "codex",
      enabled: true,
      threshold: 85,
      order: "mostRoom",
      notifySwitch: true,
      accountIds: [{ id: "local", use: true }],
    });
    await api.devicesList();
    await api.devicesRevoke({ deviceId: "dev-other" });
    await api.updaterStatus({ checkNow: true, channel: "stable" });
    await api.updaterInstall({ updateId: "upd-1", channel: "stable" });

    expect(request.mock.calls).toEqual([
      ["artifacts.list", { sessionId: "s1" }],
      ["artifacts.get", { sessionId: "s1", slug: "report", version: 3 }],
      ["teamArtifacts.list", { orgId: "org-1", includeTemplates: true }],
      ["teamArtifacts.get", { artifactId: "ta-1", version: 2 }],
      ["customizations.list", { sessionId: "s1", refresh: true }],
      ["customizations.setEnabled", { kind: "mcp", id: "linear", enabled: false }],
      ["mcp.probe", { id: "linear", harness: "claude", forceRefresh: true }],
      ["actions.list", { sessionId: "s1" }],
      ["actions.states", { sessionId: "s1" }],
      ["actions.run", { sessionId: "s1", actionId: "dev", restart: true }],
      ["setup.status", { sessionId: "s1" }],
      ["setup.rerun", { sessionId: "s1" }],
      ["accounts.list", { provider: "claude" }],
      ["accounts.setDefault", { provider: "claude", accountId: null, projectId: "p1" }],
      [
        "accounts.setAutoSwitch",
        {
          provider: "codex",
          enabled: true,
          threshold: 85,
          order: "mostRoom",
          notifySwitch: true,
          accountIds: [{ id: "local", use: true }],
        },
      ],
      ["devices.list", {}],
      ["devices.revoke", { deviceId: "dev-other" }],
      ["updater.status", { checkNow: true, channel: "stable" }],
      ["updater.install", { updateId: "upd-1", channel: "stable" }],
    ]);
  });

  it("PRO-642 & PRO-643: sends exact camelCase wire params for Voice, Stats/Resources, and Previews/Snapshots RPCs", async () => {
    const request = vi.fn(async () => ({ ok: true, value: { ok: true } }));
    const { api } = makeHostApi(request);

    // Voice (6)
    await api.voiceStatus({ sessionId: "s1" });
    await api.voiceStart({ sessionId: "s1", tabId: "t1", sampleRateHz: 16000, bargeInEnabled: true, vadMode: "hands_free" });
    await api.voiceStop({ voiceSessionId: "vs-1", sessionId: "s1", flush: true });
    await api.voiceInterrupt({ voiceSessionId: "vs-1", sessionId: "s1", reason: "barge_in" });
    await api.voiceSendAudioChunk({
      voiceSessionId: "vs-1",
      seq: 1,
      pcm16Base64: "AAAA",
      sampleRateHz: 16000,
      isFinal: false,
      agentSpeaking: true,
    });
    await api.voiceTtsSynthesize({ text: "Hello", rate: 1.1, maxChunkChars: 240, preferAudio: true });

    // Stats & Resources (4)
    await api.statsUsage({ days: 30, refresh: true });
    await api.statusQuotas({ refresh: true });
    await api.statusResources();
    await api.statusKillProcess({ processId: "txp_123", confirmed: true });

    // Previews & Visual Snapshots (2)
    await api.portsList({ sessionId: "s1" });
    await api.visualSnapshot({ source: "browser", targetId: "tab-1", sessionId: "s1", maxWidth: 960 });

    expect(request.mock.calls).toEqual([
      ["voice.status", { sessionId: "s1" }],
      ["voice.start", { sessionId: "s1", tabId: "t1", sampleRateHz: 16000, bargeInEnabled: true, vadMode: "hands_free" }],
      ["voice.stop", { voiceSessionId: "vs-1", sessionId: "s1", flush: true }],
      ["voice.interrupt", { voiceSessionId: "vs-1", sessionId: "s1", reason: "barge_in" }],
      [
        "voice.sendAudioChunk",
        {
          voiceSessionId: "vs-1",
          seq: 1,
          pcm16Base64: "AAAA",
          sampleRateHz: 16000,
          isFinal: false,
          agentSpeaking: true,
        },
      ],
      ["voice.ttsSynthesize", { text: "Hello", rate: 1.1, maxChunkChars: 240, preferAudio: true }],
      ["stats.usage", { days: 30, refresh: true }],
      ["status.quotas", { refresh: true }],
      ["status.resources", {}],
      ["status.killProcess", { processId: "txp_123", confirmed: true }],
      ["ports.list", { sessionId: "s1" }],
      ["visual.snapshot", { source: "browser", targetId: "tab-1", sessionId: "s1", maxWidth: 960 }],
    ]);
  });

  it("propagates HostRefusal on read failures and { ok: false } on Driver mutation refusals", async () => {
    const request = vi.fn(async () => ({
      ok: false,
      refusal: { code: "forbidden", message: "Viewer device cannot perform this action." },
    }));
    const { api } = makeHostApi(request);

    await expect(api.artifactsList({ sessionId: "s1" })).rejects.toBeInstanceOf(HostRefusal);
    await expect(api.statusKillProcess({ processId: "txp_1" })).resolves.toEqual({
      ok: false,
      code: "forbidden",
      message: "Viewer device cannot perform this action.",
    });
  });
});
