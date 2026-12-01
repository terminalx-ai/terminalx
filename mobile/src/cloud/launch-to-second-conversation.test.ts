import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeAgent } from "@terminalx/portable/workspace";
import { type CloudCommand, type CloudWorkspace } from "./api";
import { b64, type CommandEnvelope } from "./crypto";
import { NOW, pairingCode, Refusal, Runtime } from "./fake-runtime";
import { launchOf, taskAgents, taskProgress } from "./first-task";
import { EMPTY_FIRST_TASK_CHECKED_LIVE } from "./live-checks";
import { conversationTitle, initialStartChoices, PROVEN_BY_LIVE_CHECK, START_WORDS, startFailure, startParams } from "./start-tab";
import { account } from "./testing/account";
import { outboxLine } from "./words";
import { CloudWorkspaceSession } from "./workspace";

/**
 * PRO-549 automated end-to-end coverage (Steps 1–6) against the real CloudApi,
 * CloudWorkspaceSession, encrypted Runtime link, and first-task / start-tab state
 * machines. Physical iPhone + live production server execution remains an external
 * gate; until that run passes, live-only copy flags stay off.
 */

const waitFor = <T>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const model = (id: string, label: string, fields: Partial<RuntimeAgent["models"][number]> = {}) =>
  ({ id, label, efforts: [] as string[], defaultEffort: null, isDefault: false, ...fields }) as RuntimeAgent["models"][number];

const CLAUDE: RuntimeAgent = {
  id: "claude",
  name: "Claude Code",
  caps: {} as never,
  defaultMode: "bypassPermissions",
  signIn: "signedIn",
  modes: ["plan", "manual", "auto", "acceptEdits", "bypassPermissions"],
  models: [
    model("opus", "Opus", { isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "high" }),
    model("sonnet", "Sonnet", { efforts: ["low", "medium"], defaultEffort: "medium" }),
  ],
};

const CODEX: RuntimeAgent = {
  id: "codex",
  name: "Codex",
  caps: {} as never,
  defaultMode: "bypassPermissions",
  signIn: "signedIn",
  modes: ["plan", "manual", "auto", "acceptEdits", "bypassPermissions"],
  models: [model("gpt-5", "GPT-5", { isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" })],
};

const MANAGER = { userId: "u-manager", role: "manager", canApprove: true, canStart: true };

function connectWorkspace(workspace: CloudWorkspace, you: Record<string, unknown>, initialTabs: { sessionId: string; tabId: string; title: string | null; harness: string; status: string; pendingPermissions: unknown[] }[]) {
  const key = new Uint8Array(randomBytes(32));
  const runtimes: Runtime[] = [];
  const posted: CommandEnvelope[] = [];
  let tabs = [...initialTabs];
  const command = (envelope: CommandEnvelope, state = "queued", category?: string): CloudCommand => ({
    clientCommandId: envelope.clientCommandId,
    tabId: envelope.tabId,
    kind: envelope.kind,
    state,
    ...(category ? { category } : {}),
    keyId: envelope.keyId,
    createdAt: 1,
    updatedAt: 1,
  });
  const statuses: CloudCommand[] = [];
  const api = {
    open: vi.fn(async () => ({
      id: "att-1",
      workspaceId: workspace.id,
      state: "ready" as const,
      authority: "participate" as const,
      expiresAt: NOW + 600_000,
      pairingCode: pairingCode(),
      attachTicket: {
        v: 1 as const,
        token: "attach-jwt",
        expiresAt: NOW + 60_000,
        runtimeGeneration: 3,
        protocol: "terminalx-workspace-rpc/1" as const,
      },
    })),
    enqueue: vi.fn(async (_org: string, _ws: string, envelope: CommandEnvelope) => {
      posted.push(envelope);
      const entry = command(envelope);
      statuses.push(entry);
      return { command: entry, existing: false, wake: "not-needed" };
    }),
    commandStatuses: vi.fn(async () => [...statuses]),
    cancelCommand: vi.fn(async (_org: string, _ws: string, id: string) => command(posted.find((entry) => entry.clientCommandId === id)!, "cancelled")),
    checkpoints: vi.fn(async () => []),
    checkpoint: vi.fn(async () => null),
  };
  const answers: Record<string, (params: Record<string, unknown>) => unknown> = {};
  const blobs = new Map<string, string>();
  const secrets = new Map<string, string>();
  const session = new CloudWorkspaceSession({
    scope: { organizationId: workspace.orgId, workspaceId: workspace.id },
    api: api as never,
    secrets: {
      get: async (name) => secrets.get(name) ?? null,
      set: async (name, value) => void secrets.set(name, value),
      delete: async (name) => void secrets.delete(name),
    },
    storage: {
      getItem: async (name) => blobs.get(name) ?? null,
      setItem: async (name, value) => void blobs.set(name, value),
      removeItem: async (name) => void blobs.delete(name),
    },
    listed: () => workspace,
    clientInstallationId: "mobile-pro549",
    appVersion: "0.1.3",
    link: {
      now: () => NOW,
      createSocket: (url) => {
        const runtime = new Runtime();
        runtime.url = url;
        runtime.you = you;
        runtime.methods = {
          "keys.get": () => ({ currentKeyId: "k1", keys: [{ keyId: "k1", key: b64(key), createdAt: 1, retiredAt: null }] }),
          "session.tabs": () => ({ tabs }),
          "session.subscribe": () => ({ subscriptionId: "sub-1", events: [], cursor: "c0" }),
          "session.nudge": () => ({}),
          "runtime.agents": () => ({ agents: [CLAUDE, CODEX] }),
          ...answers,
        };
        runtimes.push(runtime);
        queueMicrotask(() => runtime.onopen?.());
        return runtime as never;
      },
    },
  });
  const sent = (method: string) =>
    runtimes.flatMap((runtime) => runtime.requests).filter((request) => request.method === method).map((request) => request.params as Record<string, unknown>);
  return {
    session,
    runtimes,
    posted,
    statuses,
    answers,
    sent,
    setTabs: (next: typeof tabs) => { tabs = next; },
  };
}

describe("PRO-549: phone launch to second conversation and added agent tab", () => {
  it("walks steps 1–4: launches with a first task, opens the running tab, sends a follow-up, starts a second conversation, and adds an agent tab", async () => {
    // Step 1: Price and launch a workspace with a first task (never Bypass).
    const service = account({ role: "owner" });
    const credentials = await service.api.credentials("org-1");
    const agents = taskAgents(credentials);
    const launch = launchOf({ agent: "claude", mode: "manual", text: "Check why checkout tests fail on CI" }, agents);
    expect(launch).toEqual({ v: 1, agent: "claude", mode: "manual", prompt: "Check why checkout tests fail on CI" });

    const setup = await service.api.providerSetup("org-1", "box");
    const quote = await service.api.quote("org-1", {
      provider: "box",
      sourceId: setup.defaults.sourceId,
      locationId: setup.defaults.locationId,
      machineClassId: setup.defaults.machineClassId,
      idleSuspendMinutes: setup.defaults.idleSuspendMinutes,
      retentionDays: setup.defaults.retentionDays,
      networkPolicy: setup.defaults.networkPolicy,
    });
    const created = await service.api.createWorkspace(
      "org-1",
      { name: "Checkout parity check", quoteId: quote.id, confirmProviderSpend: true, launch },
      "idem-pro549-1",
    );
    const workspaceId = created.workspace.id;
    const operationId = created.operation.id;

    // Step 2: Follow all 6 launch phases to running, landing on the launched tab.
    expect(taskProgress(created, 0, service.api.serverNow())).toMatchObject({ phase: "launching", stage: 0 });

    service.advance(operationId, { stage: "bootstrapping" });
    expect(taskProgress(await service.api.operation("org-1", operationId), 0, service.api.serverNow())).toMatchObject({ phase: "launching", stage: 1 });

    service.advance(operationId, { state: "succeeded", stage: "ready", cancelable: false }, { state: "ready" });
    expect(taskProgress(await service.api.operation("org-1", operationId), 1, service.api.serverNow())).toMatchObject({ phase: "starting", stage: 2 });

    service.advanceLaunch(workspaceId, { state: "claimed", syncingAt: Date.now() });
    expect(taskProgress(await service.api.operation("org-1", operationId), 2, service.api.serverNow())).toMatchObject({ phase: "starting", stage: 3 });

    service.advanceLaunch(workspaceId, { state: "claimed", startingAgentAt: Date.now() });
    expect(taskProgress(await service.api.operation("org-1", operationId), 3, service.api.serverNow())).toMatchObject({ phase: "starting", stage: 4 });

    service.advanceLaunch(workspaceId, { state: "started", runningAt: Date.now(), sessionId: "s-launch", tabId: "t-launch" });
    const readyLife = await service.api.operation("org-1", operationId);
    expect(taskProgress(readyLife, 4, service.api.serverNow())).toMatchObject({ phase: "running", stage: 5, status: "finished" });
    expect(readyLife.workspace.launch?.tabId).toBe("t-launch");

    // Step 3: Connect to the running workspace over the encrypted participate link and send a follow-up.
    const h = connectWorkspace(readyLife.workspace, MANAGER, [
      { sessionId: "s-launch", tabId: "t-launch", title: "Check why checkout tests fail on CI", harness: "claude", status: "idle", pendingPermissions: [] },
    ]);
    h.answers["session.create"] = (params) => {
      const createdTab = {
        sessionId: "s-2",
        tabId: "t-conv-2",
        title: String(params.title ?? "Agent 2"),
        harness: String(params.agent ?? "codex"),
        status: "in_progress",
        pendingPermissions: [],
      };
      h.setTabs([
        { sessionId: "s-launch", tabId: "t-launch", title: "Check why checkout tests fail on CI", harness: "claude", status: "idle", pendingPermissions: [] },
        createdTab,
      ]);
      return { sessionId: "s-2", tabId: "t-conv-2", tab: createdTab, startError: null };
    };
    h.answers["session.addTab"] = (params) => {
      const addedTab = {
        sessionId: String(params.sessionId),
        tabId: "t-tab-3",
        title: null,
        harness: String(params.agent ?? "claude"),
        status: "idle",
        pendingPermissions: [],
      };
      h.setTabs([
        { sessionId: "s-launch", tabId: "t-launch", title: "Check why checkout tests fail on CI", harness: "claude", status: "idle", pendingPermissions: [] },
        { sessionId: "s-2", tabId: "t-conv-2", title: "Write release notes", harness: "codex", status: "in_progress", pendingPermissions: [] },
        addedTab,
      ]);
      return { sessionId: String(params.sessionId), tabId: "t-tab-3", session: {}, tab: addedTab };
    };

    try {
      await h.session.start();
      await waitFor(() => expect(h.session.getSnapshot().tabs[0]?.source).toBe("live"));
      expect(h.session.getSnapshot().startOffer).toBe("yes");

      await h.session.send("t-launch", "Summarize the failing spec.");
      expect(h.posted).toHaveLength(1);
      expect(h.posted[0]!.tabId).toBe("t-launch");

      // Step 4: Start a second conversation via narrow session.create (never Bypass).
      const runtimeAgents = await h.session.startAgents();
      const choices = initialStartChoices(runtimeAgents);
      const secondParams = startParams(runtimeAgents, { ...choices, agent: "codex", model: "gpt-5", effort: "medium", mode: "manual" });
      const secondPrompt = "Write release notes\nInclude migration steps.";
      const started = await h.session.startConversation(
        secondParams,
        { title: conversationTitle(secondPrompt, h.session.getSnapshot().tabs.length), prompt: secondPrompt },
        "req-conv-2",
      );
      expect(started).toEqual({ sessionId: "s-2", tabId: "t-conv-2", promptNotSent: false });
      expect(h.sent("session.create")).toEqual([{
        agent: "codex",
        model: "gpt-5",
        effort: "medium",
        mode: "manual",
        title: "Write release notes",
        prompt: secondPrompt,
        clientRequestId: "req-conv-2",
      }]);
      expect(h.session.getSnapshot().tabs.map((tab) => tab.tabId)).toContain("t-conv-2");

      // Step 5: Add an agent tab beside the second conversation via narrow session.addTab (no title, no prompt).
      const addParams = startParams(runtimeAgents, { ...choices, agent: "claude", model: "sonnet", effort: "low", mode: "plan" });
      const added = await h.session.addAgentTab("s-2", addParams, "req-tab-3");
      expect(added).toEqual({ sessionId: "s-2", tabId: "t-tab-3" });
      expect(h.sent("session.addTab")).toEqual([{
        sessionId: "s-2",
        agent: "claude",
        model: "sonnet",
        effort: "low",
        mode: "plan",
        clientRequestId: "req-tab-3",
      }]);
      expect(h.session.getSnapshot().tabs.map((tab) => tab.tabId)).toEqual(["t-launch", "t-conv-2", "t-tab-3"]);
    } finally {
      h.session.close();
    }
  });

  it("enforces step 6 boundaries: non-manager refusal, old runtime fallback, tab-unknown recovery, and live-check flags held off", async () => {
    // Live-only copy flags must remain false until verified on a physical phone against live production.
    expect(EMPTY_FIRST_TASK_CHECKED_LIVE).toBe(false);
    expect(PROVEN_BY_LIVE_CHECK).toEqual({ emptyFirstMessageStartsAgent: false, stopAndStartReplacesRuntime: false });

    const baseWorkspace = {
      id: "ws-boundaries",
      orgId: "org-1",
      name: "Boundary check",
      provider: "box",
      state: "ready",
      you: { role: "driver", canApprove: true },
    } as CloudWorkspace;

    // Non-manager driver cannot start conversations or tabs.
    const driver = connectWorkspace(baseWorkspace, { userId: "u-driver", role: "driver", canApprove: true, canStart: false }, [
      { sessionId: "s1", tabId: "t1", title: "Work", harness: "claude", status: "idle", pendingPermissions: [] },
    ]);
    driver.answers["session.create"] = () => new Refusal("forbidden", "session.create needs a workspace manager", { role: "driver" });
    try {
      await driver.session.start();
      await waitFor(() => expect(driver.session.getSnapshot().tabs[0]?.source).toBe("live"));
      expect(driver.session.getSnapshot().startOffer).toBe("no");
      const refused = await driver.session
        .startConversation({ agent: "claude", mode: "manual" }, { title: "Blocked", prompt: "Blocked" }, "req-driver")
        .catch((error: unknown) => error);
      expect(startFailure(refused, true)).toEqual({ kind: "refused", text: START_WORDS.refused });
    } finally {
      driver.session.close();
    }

    // Older runtime without `canStart` exposes the upgrade fallback sentence.
    const oldRuntime = connectWorkspace(
      { ...baseWorkspace, you: { role: "manager", canApprove: true } },
      { userId: "u-manager", role: "manager", canApprove: true },
      [],
    );
    try {
      await oldRuntime.session.start();
      await waitFor(() => expect(oldRuntime.session.getSnapshot().connection.state).toBe("connected"));
      expect(oldRuntime.session.getSnapshot().startOffer).toBe("old");
      expect(START_WORDS.old).toBe("This workspace needs a newer runtime before a phone can start a conversation. Stop it and start it again.");
    } finally {
      oldRuntime.session.close();
    }

    // Mailbox `tab-unknown` rejection maps to clear user-facing wording on the phone.
    expect(outboxLine({ state: "rejected", category: "tab-unknown" } as never)).toEqual({
      tone: "warn",
      text: "Not sent: this agent tab is no longer in the workspace.",
    });
  });
});
