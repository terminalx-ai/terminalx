import { describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi } from "./host-api";
import { HostRefusal } from "./host-refusal";

vi.mock("expo-crypto", () => ({ randomUUID: () => "phase3-client-id" }));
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
  const listeners = new Set<(event: { method: string; params?: unknown }) => void>();
  const api = new HostApi({
    request,
    onEvent: (listener: (event: { method: string; params?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reassemblesFragments: async () => true,
  } as unknown as HostConnection);
  const emit = (method: string, params?: unknown) => {
    for (const listener of [...listeners]) listener({ method, params });
  };
  return { api, emit };
}

describe("HostApi Phase 3 capability helpers & coalesced invalidations", () => {
  it("reads all 3 Phase 3 capability flags accurately and caches sync.capabilities", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      value: { bots: 1, botsManage: 1, swarmOrchestration: 1, automations: 1 },
    });
    const { api } = makeHostApi(request);
    await expect(api.hasBotsManage()).resolves.toBe(true);
    await expect(api.hasSwarmOrchestration()).resolves.toBe(true);
    await expect(api.hasAutomations()).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("returns false for older hosts omitting Phase 3 capabilities", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      value: { bots: 1, gitNetworkPr: 1 },
    });
    const { api } = makeHostApi(request);
    await expect(api.hasBotsManage()).resolves.toBe(false);
    await expect(api.hasSwarmOrchestration()).resolves.toBe(false);
    await expect(api.hasAutomations()).resolves.toBe(false);
  });

  it("dispatches coalesced swarm.changed, runs.changed, and bots.changed notifications and unsubscribes cleanly", () => {
    const { api, emit } = makeHostApi(vi.fn());
    const onSwarm = vi.fn();
    const onRuns = vi.fn();
    const onBots = vi.fn();

    const offSwarm = api.onSwarmChanged(onSwarm);
    const offRuns = api.onRunsChanged(onRuns);
    const offBots = api.onBotsChanged(onBots);

    emit("swarm.changed");
    emit("runs.changed");
    emit("bots.changed");
    expect(onSwarm).toHaveBeenCalledTimes(1);
    expect(onRuns).toHaveBeenCalledTimes(1);
    expect(onBots).toHaveBeenCalledTimes(1);

    offSwarm();
    offRuns();
    offBots();
    emit("swarm.changed");
    emit("runs.changed");
    emit("bots.changed");
    expect(onSwarm).toHaveBeenCalledTimes(1);
    expect(onRuns).toHaveBeenCalledTimes(1);
    expect(onBots).toHaveBeenCalledTimes(1);
  });
});

describe("HostApi Phase 3 wire contract — all 62 RPC methods", () => {
  it("PRO-638: sends exact camelCase wire params for all 29 bots.* RPC methods", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({
      ok: true,
      value: { ok: true },
    }));
    const { api } = makeHostApi(request);

    const schedule = {
      kind: "preset" as const,
      preset: "daily" as const,
      hour: 9,
      minute: 0,
      weekdays: [],
      timezone: "UTC",
      dtstart: "2026-12-11T09:00:00Z",
    };

    // 8 Viewer methods
    await api.botsTemplates();
    await api.botsSuggestions({ id: "b1" });
    await api.botsMemory({ id: "b1" });
    await api.botsBrief();
    await api.botsHandoffs({ id: "b1" });
    await api.botsSpend({ id: "b1" });
    await api.botsChatApps({ id: "b1" });
    await api.botsQuietHours({ id: "b1" });

    // 21 Driver methods
    await api.botsCreate({
      roleTemplateId: "tpl-triage",
      name: "Sentry Bot",
      effort: null,
      quietHours: null,
    });
    await api.botsUpdate({ id: "b1", patch: { name: "Renamed", effort: null, model: undefined } });
    await api.botsDelete({ id: "b1" });
    await api.botsMove({ id: "b1", destination: "thisMac" });
    await api.botsResumeAll();
    await api.botsWriteRole({ id: "b1", text: "# Role", expectedHash: "h1", expectedMtimeMs: 1234 });
    await api.botsWriteMemory({ id: "b1", place: "bot", addNote: "Remember X", expectedHash: "h2" });
    await api.botsWriteBrief({ text: "# Team Brief", expectedHash: "hb" });
    await api.botsDutyCreate({ id: "b1", input: { name: "Morning check", prompt: "Check CI", schedule, enabled: true } });
    await api.botsDutyUpdate({ id: "b1", dutyId: "d1", input: { name: "Updated", prompt: "Check CI", schedule } });
    await api.botsDutyDelete({ id: "b1", dutyId: "d1" });
    await api.botsDutyToggle({ id: "b1", dutyId: "d1", enabled: false });
    await api.botsDutyRunNow({ id: "b1", dutyId: "d1" });
    await api.botsItemGive({ id: "b1", title: "Fix flaky test", summary: "Details", start: true });
    await api.botsItemComment({ id: "b1", number: 3, text: "Looks good" });
    await api.botsItemStop({ id: "b1", number: 3 });
    await api.botsItemResend({ id: "b1", number: 3 });
    await api.botsItemReopen({ id: "b1", number: 3 });
    await api.botsHandoffAction({ action: "handItem", id: "b1", to: "b2", number: 3, note: "Take over" });
    await api.botsChatAppUpdate({ id: "b1", action: "link", service: "slack" });
    await api.botsSetQuietHours({ id: "b1", quietHours: null });

    expect(request.mock.calls.map(([m]) => m)).toEqual([
      "bots.templates",
      "bots.suggestions",
      "bots.memory",
      "bots.brief",
      "bots.handoffs",
      "bots.spend",
      "bots.chatApps",
      "bots.quietHours",
      "bots.create",
      "bots.update",
      "bots.delete",
      "bots.move",
      "bots.resumeAll",
      "bots.writeRole",
      "bots.writeMemory",
      "bots.writeBrief",
      "bots.dutyCreate",
      "bots.dutyUpdate",
      "bots.dutyDelete",
      "bots.dutyToggle",
      "bots.dutyRunNow",
      "bots.itemGive",
      "bots.itemComment",
      "bots.itemStop",
      "bots.itemResend",
      "bots.itemReopen",
      "bots.handoffAction",
      "bots.chatAppUpdate",
      "bots.setQuietHours",
    ]);

    for (const [, params] of request.mock.calls) {
      expect(Object.values(params as Record<string, unknown>)).not.toContain(undefined);
    }

    // Explicit nulls preserved (effort: null, quietHours: null), undefined stripped inside nested patch.
    const createCall = request.mock.calls[8]![1] as Record<string, unknown>;
    expect(createCall.effort).toBeNull();
    expect(createCall.quietHours).toBeNull();

    const updateCall = request.mock.calls[9]![1] as { patch: Record<string, unknown> };
    expect(updateCall.patch).toEqual({ name: "Renamed", effort: null });
    expect("model" in updateCall.patch).toBe(false);

    const quietCall = request.mock.calls[28]![1] as Record<string, unknown>;
    expect(quietCall).toEqual({ id: "b1", quietHours: null });
  });

  it("PRO-639: sends exact camelCase wire params for all 22 swarm.* & runs.* RPC methods", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({
      ok: true,
      value: { ok: true },
    }));
    const { api } = makeHostApi(request);

    // 5 Swarm Viewer
    await api.swarmOverview({ swarmId: "sw-1" });
    await api.swarmBoard({ swarmId: "sw-1", since: 10, limit: 50, channel: "api" });
    await api.swarmMembers({ swarmId: "sw-1", includeKilled: false });
    await api.swarmSubscribe({ swarmId: "sw-1" });
    await api.swarmUnsubscribe({ subscriptionId: "sub-1" });

    // 5 Swarm Driver
    await api.swarmPostMessage({ swarmId: "sw-1", text: "@coordinator ready", replyToSeq: 9, tags: ["done"] });
    await api.swarmAddWorker({ swarmId: "sw-1", name: "worker-a", brief: "Own API", workspaceMode: "share" });
    await api.swarmSwitchModel({ swarmId: "sw-1", name: "worker-a", model: null });
    await api.swarmKillWorker({ swarmId: "sw-1", name: "worker-a" });
    await api.swarmSetTitle({ swarmId: "sw-1", title: "Phase 3 Swarm" });

    // 3 Runs Viewer
    await api.runsList({ sessionId: "s1", state: "running" });
    await api.runsGet({ runId: "run-1" });
    await api.runsPieces({ runId: "run-1" });

    // 9 Runs Driver
    await api.runsCreate({ sessionId: "s1", plan: { goal: "Ship P3", pieces: [] } });
    await api.runsApprovePlan({ runId: "run-1" });
    await api.runsRejectPlan({ runId: "run-1", reason: "Split backend slice" });
    await api.runsRetryPiece({ runId: "run-1", pieceId: "p1", note: "Re-run tests" });
    await api.runsSendBackPiece({ runId: "run-1", pieceId: "p1", note: "Fix edge case" });
    await api.runsTakeOverPiece({ runId: "run-1", pieceId: "p1" });
    await api.runsWidenScope({ runId: "run-1", pieceId: "p1", own: ["mobile/src/data/*"] });
    await api.runsMerge({ runId: "run-1", skip: ["p2"], recheck: true });
    await api.runsCancel({ runId: "run-1" });

    expect(request.mock.calls.map(([m]) => m)).toEqual([
      "swarm.overview",
      "swarm.board",
      "swarm.members",
      "swarm.subscribe",
      "swarm.unsubscribe",
      "swarm.postMessage",
      "swarm.addWorker",
      "swarm.switchModel",
      "swarm.killWorker",
      "swarm.setTitle",
      "runs.list",
      "runs.get",
      "runs.pieces",
      "runs.create",
      "runs.approvePlan",
      "runs.rejectPlan",
      "runs.retryPiece",
      "runs.sendBackPiece",
      "runs.takeOverPiece",
      "runs.widenScope",
      "runs.merge",
      "runs.cancel",
    ]);

    for (const [, params] of request.mock.calls) {
      expect(Object.values(params as Record<string, unknown>)).not.toContain(undefined);
    }

    // Explicit `model: null` preserved on `swarm.switchModel`.
    expect(request.mock.calls[7]![1]).toEqual({ swarmId: "sw-1", name: "worker-a", model: null });
  });

  it("PRO-640: sends exact camelCase wire params for all 11 automations.* & residents.* RPC methods", async () => {
    const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => ({
      ok: true,
      value: { ok: true },
    }));
    const { api } = makeHostApi(request);

    const schedule = {
      kind: "cron" as const,
      cron: "0 9 * * 1-5",
      weekdays: [],
      timezone: "UTC",
      dtstart: "2026-12-11T09:00:00Z",
    };

    // 4 Viewer
    await api.automationsList({ includeDuties: false });
    await api.automationsGet({ id: "auto-1" });
    await api.automationsRuns({ id: "auto-1", limit: 25 });
    await api.residentsList();

    // 7 Driver
    await api.automationsCreate({
      input: {
        name: "Daily Lint",
        harness: "claude",
        effort: null,
        prompt: "Run lint",
        workspace: "newWorktree",
        schedule,
      },
    });
    await api.automationsUpdate({
      id: "auto-1",
      input: {
        name: "Daily Lint v2",
        harness: "claude",
        prompt: "Run lint + tests",
        workspace: "newWorktree",
        schedule,
      },
    });
    await api.automationsDelete({ id: "auto-1" });
    await api.automationsSetEnabled({ id: "auto-1", enabled: false });
    await api.automationsRunNow({ id: "auto-1" });
    await api.residentsUpdate({ id: "res-1", name: "Watcher", enabled: true });
    await api.residentsSetEnabled({ id: "res-1", enabled: false });

    expect(request.mock.calls.map(([m]) => m)).toEqual([
      "automations.list",
      "automations.get",
      "automations.runs",
      "residents.list",
      "automations.create",
      "automations.update",
      "automations.delete",
      "automations.setEnabled",
      "automations.runNow",
      "residents.update",
      "residents.setEnabled",
    ]);

    for (const [, params] of request.mock.calls) {
      expect(Object.values(params as Record<string, unknown>)).not.toContain(undefined);
    }
  });

  it("propagates structured HostRefusal on reads and { ok: false, code } on mutations", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: false,
      refusal: { code: "conflict", message: "Stale document hash" },
    });
    const { api } = makeHostApi(request);

    await expect(api.botsBrief()).rejects.toBeInstanceOf(HostRefusal);
    await expect(api.botsWriteBrief({ text: "Updated", expectedHash: "old" })).resolves.toEqual({
      ok: false,
      code: "conflict",
      message: "Stale document hash",
    });
  });
});
