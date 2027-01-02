import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  accentColorForStatus,
  shortChipForStatus,
  type TxLiveActivitiesNativeModule,
} from "../../modules/tx-live-activities";
import type { SessionSummary } from "../data/host-api";
import {
  buildLiveActivityPayload,
  createLiveActivitiesController,
  liveActivitiesController,
  mapNotificationEventToLiveState,
  mapSessionSummaryToLiveState,
  toAgentTurnStatus,
  type LiveActivitySessionInput,
  type LiveActivityTurnState,
} from "./live-activities";
import { defaultSettings, type LockScreenShow, type NotificationSettings } from "./model";

const hoisted = vi.hoisted(() => ({
  nativeModule: null as TxLiveActivitiesNativeModule | null,
  storage: new Map<string, string>(),
  scheduled: [] as unknown[],
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "TxLiveActivities" ? hoisted.nativeModule : null,
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => hoisted.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { hoisted.storage.set(key, value); },
    removeItem: async (key: string) => { hoisted.storage.delete(key); },
    getAllKeys: async () => [...hoisted.storage.keys()],
  },
}));

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

vi.mock("react-native", () => ({
  Linking: { openSettings: vi.fn(async () => undefined) },
  Platform: { OS: "ios" },
}));

vi.mock("expo-notifications", () => ({
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: async () => ({ granted: true, status: "granted" }),
  requestPermissionsAsync: async () => ({ granted: true, status: "granted" }),
  scheduleNotificationAsync: async (req: unknown) => { hoisted.scheduled.push(req); return "notif-1"; },
  getPresentedNotificationsAsync: async () => [],
  dismissNotificationAsync: async () => undefined,
  setNotificationCategoryAsync: async () => undefined,
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  setNotificationChannelAsync: async () => null,
}));

interface MockNativeSpy {
  module: TxLiveActivitiesNativeModule;
  enabled: boolean;
  started: Record<string, unknown>[];
  updated: { id: string; payload: Record<string, unknown> }[];
  ended: { id: string; policy: string }[];
  endedAllCount: number;
  activeScreenHistory: (string | null)[];
  nextId: number;
  updateReturnValue: boolean;
}

function createMockNative(enabled = true): MockNativeSpy {
  const spy: MockNativeSpy = {
    enabled,
    started: [],
    updated: [],
    ended: [],
    endedAllCount: 0,
    activeScreenHistory: [],
    nextId: 1,
    updateReturnValue: true,
    module: {} as TxLiveActivitiesNativeModule,
  };
  spy.module = {
    areActivitiesEnabled: vi.fn(() => spy.enabled),
    startActivity: vi.fn(async (payload) => {
      spy.started.push(payload);
      return `activity-${spy.nextId++}`;
    }),
    updateActivity: vi.fn(async (id, payload) => {
      spy.updated.push({ id, payload });
      return spy.updateReturnValue;
    }),
    endActivity: vi.fn(async (id, policy) => {
      spy.ended.push({ id, policy });
      return true;
    }),
    endAllActivities: vi.fn(async () => {
      spy.endedAllCount += 1;
      return spy.started.length;
    }),
    setActiveSessionOnScreen: vi.fn((sessionId) => {
      spy.activeScreenHistory.push(sessionId);
    }),
  };
  return spy;
}

function makeSettings(overrides: Partial<NotificationSettings> = {}): NotificationSettings {
  const base = defaultSettings();
  return {
    ...base,
    allow: true,
    ...overrides,
    lockScreen: {
      ...base.lockScreen,
      ...(overrides.lockScreen ?? {}),
    },
    machines: {
      ...base.machines,
      ...(overrides.machines ?? {}),
    },
    perSession: {
      ...base.perSession,
      ...(overrides.perSession ?? {}),
    },
    started: {
      ...base.started,
      ...(overrides.started ?? {}),
    },
  };
}

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess-1",
    title: "feat/mobile-parity",
    branch: "feat/mobile-parity",
    project: "terminalx",
    worktree: "/Users/dev/terminalx",
    modified: "2026-12-11T10:25:00Z",
    tabs: [{ id: "tab-1", harness: "claude", status: "in_progress" }],
    ...overrides,
  };
}

const SENSITIVE_INPUT: Omit<LiveActivitySessionInput, "state"> = {
  sessionId: "sess-secret-42",
  hostId: "host-studio",
  hostName: "Paresh-Studio-MacBook",
  projectName: "internal-payments-core",
  sessionTitle: "secret-billing-migration",
  detail: "Run: psql prod_db -c 'ALTER TABLE invoices' && cat ~/.ssh/id_ed25519",
  progress: 0.68,
};

const ALL_STATES: LiveActivityTurnState[] = [
  "working",
  "needs_approval",
  "needs_answer",
  "done",
];

describe("PRO-628 state mapping & Superdesign 28.01-28.03 alignment", () => {
  it("maps all 4 canonical states to native status, short chips, and accent colors", () => {
    expect(toAgentTurnStatus("working")).toBe("running");
    expect(toAgentTurnStatus("needs_approval")).toBe("waiting_for_approval");
    expect(toAgentTurnStatus("needs_answer")).toBe("waiting_for_input");
    expect(toAgentTurnStatus("done")).toBe("completed");

    expect(shortChipForStatus("running")).toBe("Working");
    expect(shortChipForStatus("waiting_for_approval")).toBe("Approve");
    expect(shortChipForStatus("waiting_for_input")).toBe("Answer");
    expect(shortChipForStatus("completed")).toBe("Done");
    expect(shortChipForStatus("waiting_for_approval", "nothing")).toBe("Active");
    expect(shortChipForStatus("completed", "nothing")).toBe("Done");

    expect(accentColorForStatus("running")).toBe("#7db0ff");
    expect(accentColorForStatus("waiting_for_approval")).toBe("#f2b95a");
    expect(accentColorForStatus("waiting_for_input")).toBe("#f2b95a");
    expect(accentColorForStatus("completed")).toBe("#62d991");
    expect(accentColorForStatus("waiting_for_approval", "nothing")).toBe("#a0a0a6");
  });

  it("maps SessionSummary rowStatus and legacy tab statuses accurately", () => {
    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
          tabs: [{ id: "tab-1", harness: "claude", status: "waiting" }],
        }),
      ),
    ).toBe("needs_approval");

    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: { tabs: [{ status: "waiting", activity: "review_plan" }] },
          tabs: [{ id: "tab-1", harness: "claude", status: "waiting" }],
        }),
      ),
    ).toBe("needs_approval");

    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_answer" }] },
          tabs: [{ id: "tab-1", harness: "claude", status: "waiting" }],
        }),
      ),
    ).toBe("needs_answer");

    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: { tabs: [{ status: "in_progress", activity: "setting_up" }] },
        }),
      ),
    ).toBe("working");

    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: { tabs: [{ status: "idle", activity: "setup_failed" }] },
          tabs: [{ id: "tab-1", harness: "claude", status: "idle" }],
        }),
      ),
    ).toBe("error");

    // Older Mac without rowStatus falls back to tabs
    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: undefined,
          tabs: [{ id: "tab-1", harness: "claude", status: "in_progress" }],
        }),
      ),
    ).toBe("working");
    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: undefined,
          tabs: [{ id: "tab-1", harness: "claude", status: "waiting" }],
        }),
      ),
    ).toBe("needs_answer");
    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: undefined,
          tabs: [{ id: "tab-1", harness: "claude", status: "completed" }],
        }),
      ),
    ).toBe("done");
    expect(
      mapSessionSummaryToLiveState(
        makeSessionSummary({
          rowStatus: undefined,
          tabs: [{ id: "tab-1", harness: "claude", status: "idle" }],
        }),
      ),
    ).toBeNull();
  });

  it("maps HostNotification kinds into canonical live states", () => {
    const base = { seq: 1, epoch: "e1", title: "Session", body: "Detail", sessionId: "s-1" };
    expect(mapNotificationEventToLiveState({ ...base, kind: "approval" })).toBe("needs_approval");
    expect(mapNotificationEventToLiveState({ ...base, kind: "question" })).toBe("needs_answer");
    expect(mapNotificationEventToLiveState({ ...base, kind: "bot_question" })).toBe("needs_answer");
    expect(mapNotificationEventToLiveState({ ...base, kind: "finished" })).toBe("done");
    expect(mapNotificationEventToLiveState({ ...base, kind: "failed" })).toBe("error");
    expect(mapNotificationEventToLiveState({ ...base, kind: "automation_failed" })).toBe("error");
    expect(mapNotificationEventToLiveState({ ...base, kind: "pr_merged" })).toBeNull();
  });
});

describe("PRO-628 Lock-Screen Privacy Redaction (28.04)", () => {
  it("Everything: preserves full session title, host/project label, specific detail, and inline actions", () => {
    for (const state of ALL_STATES) {
      const payload = buildLiveActivityPayload({ ...SENSITIVE_INPUT, state }, "everything", 1_700_000_000_000);
      expect(payload.privacyMode).toBe("everything");
      expect(payload.redacted).toBe(false);
      expect(payload.title).toContain("secret-billing-migration");
      expect(payload.hostName).toContain("Paresh-Studio-MacBook");
      expect(payload.hostName).toContain("internal-payments-core");
      expect(payload.projectName).toBe("internal-payments-core");
      expect(payload.detail).toContain("psql prod_db");
      expect(payload.allowInlineActions).toBe(state === "needs_approval" || state === "needs_answer");
    }

    const working = buildLiveActivityPayload({ ...SENSITIVE_INPUT, state: "working" }, "everything", 100);
    expect(working.shortChip).toBe("Working");
    expect(working.progress).toBe(0.68);
    expect(buildLiveActivityPayload({ ...SENSITIVE_INPUT, state: "needs_approval" }, "everything", 100).shortChip).toBe("Approve");
    expect(buildLiveActivityPayload({ ...SENSITIVE_INPUT, state: "needs_answer" }, "everything", 100).shortChip).toBe("Answer");
    const done = buildLiveActivityPayload({ ...SENSITIVE_INPUT, state: "done" }, "everything", 100);
    expect(done.shortChip).toBe("Done");
    expect(done.progress).toBe(1);
  });

  it("Session name only: keeps session title + generic status and leaks ZERO prompt, tool, file, project, or host detail", () => {
    const forbiddenTokens = [
      "psql",
      "prod_db",
      "ALTER TABLE",
      "invoices",
      "id_ed25519",
      "~/.ssh",
      "Paresh-Studio-MacBook",
      "internal-payments-core",
    ];

    for (const state of ALL_STATES) {
      const payload = buildLiveActivityPayload({ ...SENSITIVE_INPUT, state }, "sessionName", 1_700_000_000_000);
      expect(payload.privacyMode).toBe("sessionName");
      expect(payload.redacted).toBe(true);
      expect(payload.allowInlineActions).toBe(false);
      expect(payload.hostName).toBe("TerminalX");
      expect(payload.projectName).toBeUndefined();
      expect(payload.progress).toBeNull();
      expect(payload.title).toContain("secret-billing-migration");

      const serialized = JSON.stringify({
        hostName: payload.hostName,
        projectName: payload.projectName,
        title: payload.title,
        detail: payload.detail,
        shortChip: payload.shortChip,
      });
      for (const forbidden of forbiddenTokens) {
        expect(serialized).not.toContain(forbidden);
      }
    }

    expect(
      buildLiveActivityPayload({ ...SENSITIVE_INPUT, state: "needs_approval" }, "sessionName", 100),
    ).toMatchObject({
      title: "secret-billing-migration needs approval",
      detail: "Open TerminalX to inspect and respond.",
      shortChip: "Approve",
    });
  });

  it("Nothing: strictly redacts session title, host, project, detail, and action hints across all 4 states", () => {
    const forbiddenTokens = [
      "secret-billing-migration",
      "Paresh-Studio-MacBook",
      "internal-payments-core",
      "psql",
      "prod_db",
      "invoices",
      "id_ed25519",
      "Approve",
      "Answer",
    ];

    for (const state of ALL_STATES) {
      const payload = buildLiveActivityPayload({ ...SENSITIVE_INPUT, state }, "nothing", 1_700_000_000_000);
      expect(payload.privacyMode).toBe("nothing");
      expect(payload.redacted).toBe(true);
      expect(payload.allowInlineActions).toBe(false);
      expect(payload.hostName).toBe("TerminalX");
      expect(payload.projectName).toBeUndefined();
      expect(payload.progress).toBeNull();
      expect(payload.detail).toBe("Unlock your phone to view session activity.");
      expect(payload.shortChip).toBe(state === "done" ? "Done" : "Active");

      const serialized = JSON.stringify({
        hostName: payload.hostName,
        projectName: payload.projectName,
        title: payload.title,
        detail: payload.detail,
        shortChip: payload.shortChip,
      });
      for (const forbidden of forbiddenTokens) {
        expect(serialized).not.toContain(forbidden);
      }
    }
  });
});

describe("LiveActivitiesController lifecycle", () => {
  let mock: MockNativeSpy;
  let currentSettings: NotificationSettings;

  beforeEach(() => {
    mock = createMockNative(true);
    currentSettings = makeSettings({ lockScreen: { show: "everything", sound: true } });
  });

  it("starts on working, updates in place through approval/answer, deduplicates, and ends cleanly on done", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
      now: () => 1_700_000_000_000,
    });

    // Done for an untracked session is a no-op (never starts an activity just to end it)
    await controller.syncSession({ ...SENSITIVE_INPUT, state: "done" });
    expect(mock.started).toHaveLength(0);
    expect(mock.ended).toHaveLength(0);

    // 1. Working starts a new activity
    await controller.syncSession({ ...SENSITIVE_INPUT, state: "working", detail: "Running cargo test" });
    expect(mock.started).toHaveLength(1);
    expect(mock.started[0]).toMatchObject({
      sessionId: "sess-secret-42",
      status: "running",
      shortChip: "Working",
      detail: "Running cargo test",
    });
    expect(controller.getActiveActivityId("sess-secret-42")).toBe("activity-1");

    // Duplicate identical state is deduplicated (no extra bridge call)
    await controller.syncSession({ ...SENSITIVE_INPUT, state: "working", detail: "Running cargo test" });
    expect(mock.updated).toHaveLength(0);

    // 2. Needs approval updates in place
    await controller.syncSession({
      ...SENSITIVE_INPUT,
      state: "needs_approval",
      detail: "Run: pnpm --dir mobile test",
    });
    expect(mock.started).toHaveLength(1);
    expect(mock.updated).toHaveLength(1);
    expect(mock.updated[0]).toMatchObject({
      id: "activity-1",
      payload: {
        status: "waiting_for_approval",
        shortChip: "Approve",
        detail: "Run: pnpm --dir mobile test",
        allowInlineActions: true,
      },
    });

    // 3. Needs answer updates in place
    await controller.syncSession({
      ...SENSITIVE_INPUT,
      state: "needs_answer",
      detail: "Keep legacy AsyncStorage fallback?",
    });
    expect(mock.updated).toHaveLength(2);
    expect(mock.updated[1]?.payload).toMatchObject({
      status: "waiting_for_input",
      shortChip: "Answer",
      detail: "Keep legacy AsyncStorage fallback?",
    });

    // 4. Done updates with Done state and ends with default policy
    await controller.syncSession({
      ...SENSITIVE_INPUT,
      state: "done",
      detail: "42 tests passed",
    });
    expect(mock.updated).toHaveLength(3);
    expect(mock.updated[2]?.payload).toMatchObject({
      status: "completed",
      shortChip: "Done",
      detail: "42 tests passed",
    });
    expect(mock.ended).toEqual([{ id: "activity-1", policy: "default" }]);
    expect(controller.getActiveCount()).toBe(0);
  });

  it("recreates activity immediately when privacy tightens so immutable host attributes never leak", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
      now: () => 1_700_000_000_000,
    });

    await controller.syncSession({ ...SENSITIVE_INPUT, state: "needs_approval" });
    expect(mock.started).toHaveLength(1);
    expect(mock.started[0]?.hostName).toContain("Paresh-Studio-MacBook");

    // User switches Lock Screen -> Show from "everything" to "nothing"
    currentSettings = makeSettings({ lockScreen: { show: "nothing", sound: true } });
    await controller.syncSettings(currentSettings);

    expect(mock.ended).toEqual([{ id: "activity-1", policy: "immediate" }]);
    expect(mock.started).toHaveLength(2);
    expect(mock.started[1]).toMatchObject({
      hostName: "TerminalX",
      title: "An agent needs attention",
      detail: "Unlock your phone to view session activity.",
      shortChip: "Active",
      privacyMode: "nothing",
      redacted: true,
      allowInlineActions: false,
    });
    const secondSerialized = JSON.stringify(mock.started[1]);
    expect(secondSerialized).not.toContain("Paresh-Studio-MacBook");
    expect(secondSerialized).not.toContain("secret-billing-migration");
    expect(secondSerialized).not.toContain("psql");
    expect(controller.getActiveActivityId("sess-secret-42")).toBe("activity-2");
  });

  it("auto-clears active Live Activity when viewing that exact session and suppresses new starts while on screen", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
    });

    await controller.syncSession({ ...SENSITIVE_INPUT, sessionId: "sess-a", state: "working" });
    await controller.syncSession({ ...SENSITIVE_INPUT, sessionId: "sess-b", state: "working" });
    expect(controller.getActiveCount()).toBe(2);

    // User opens sess-a on screen -> syncActiveSessionOnScreen + immediate end ONLY for sess-a
    await controller.setActiveTarget({ hostId: "host-studio", sessionId: "sess-a" });
    expect(mock.activeScreenHistory).toEqual(["sess-a"]);
    expect(mock.ended).toEqual([{ id: "activity-1", policy: "immediate" }]);
    expect(controller.getActiveActivityId("sess-a")).toBeNull();
    expect(controller.getActiveActivityId("sess-b")).toBe("activity-2");

    // Further updates for sess-a while open on screen do not start a Live Activity
    await controller.syncSession({ ...SENSITIVE_INPUT, sessionId: "sess-a", state: "needs_approval" });
    expect(controller.getActiveActivityId("sess-a")).toBeNull();
    expect(mock.started).toHaveLength(2);

    // Navigating away allows sess-a to start a Live Activity again
    await controller.setActiveTarget(null);
    expect(mock.activeScreenHistory).toEqual(["sess-a", null]);
    await controller.syncSession({ ...SENSITIVE_INPUT, sessionId: "sess-a", state: "needs_approval" });
    expect(controller.getActiveActivityId("sess-a")).toBe("activity-3");
  });

  it("ends all Live Activities when master notifications toggle is turned off and blocks new starts", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
    });

    await controller.syncSession({ ...SENSITIVE_INPUT, sessionId: "sess-a", state: "working" });
    expect(controller.getActiveCount()).toBe(1);

    currentSettings = makeSettings({ allow: false });
    await controller.syncSettings(currentSettings);
    expect(mock.endedAllCount).toBe(1);
    expect(controller.getActiveCount()).toBe(0);

    await controller.syncSession({ ...SENSITIVE_INPUT, sessionId: "sess-b", state: "needs_approval" });
    expect(mock.started).toHaveLength(1);
    expect(controller.getActiveCount()).toBe(0);
  });

  it("respects per-machine off, per-session mute, and sessions='mine' scope", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
    });

    await controller.syncSession({ ...SENSITIVE_INPUT, hostId: "mac-1", sessionId: "s-1", state: "working" });
    await controller.syncSession({ ...SENSITIVE_INPUT, hostId: "mac-2", sessionId: "s-2", state: "working" });
    expect(controller.getActiveCount()).toBe(2);

    // Mute s-1 only
    currentSettings = makeSettings({
      lockScreen: { show: "everything", sound: true },
      perSession: { "mac-1": { "s-1": "mute" } },
    });
    await controller.syncSettings(currentSettings);
    expect(controller.getActiveActivityId("s-1")).toBeNull();
    expect(controller.getActiveActivityId("s-2")).toBe("activity-2");

    // Disable mac-2 -> ends s-2
    currentSettings = makeSettings({
      lockScreen: { show: "everything", sound: true },
      machines: { "mac-2": false },
    });
    await controller.syncSettings(currentSettings);
    expect(controller.getActiveCount()).toBe(0);

    // Scope = "mine" -> only followed/started sessions start activities
    currentSettings = makeSettings({
      lockScreen: { show: "everything", sound: true },
      sessions: "mine",
      started: { "mac-1": ["s-mine"] },
    });
    await controller.syncSession({ ...SENSITIVE_INPUT, hostId: "mac-1", sessionId: "s-other", state: "working" });
    await controller.syncSession({ ...SENSITIVE_INPUT, hostId: "mac-1", sessionId: "s-mine", state: "working" });
    expect(controller.getActiveActivityId("s-other")).toBeNull();
    expect(controller.getActiveActivityId("s-mine")).toBe("activity-3");
  });

  it("cleans up on sign-out (clearAll) and host disconnect (clearHost) and syncSessions removal", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
    });

    await controller.syncSessions({
      hostId: "mac-1",
      hostName: "Studio MacBook",
      sessions: [
        makeSessionSummary({ id: "s-1", tabs: [{ id: "t-1", harness: "claude", status: "in_progress" }] }),
        makeSessionSummary({ id: "s-2", tabs: [{ id: "t-2", harness: "claude", status: "waiting" }] }),
      ],
    });
    expect(controller.getActiveCount()).toBe(2);

    // Removing s-2 from sessions list ends its activity
    await controller.syncSessions({
      hostId: "mac-1",
      hostName: "Studio MacBook",
      sessions: [
        makeSessionSummary({ id: "s-1", tabs: [{ id: "t-1", harness: "claude", status: "in_progress" }] }),
      ],
    });
    expect(controller.getActiveActivityId("s-1")).toBe("activity-1");
    expect(controller.getActiveActivityId("s-2")).toBeNull();

    // Add a session on mac-2, then disconnect mac-1 only
    await controller.syncSession({ ...SENSITIVE_INPUT, hostId: "mac-2", sessionId: "s-3", state: "working" });
    await controller.clearHost("mac-1");
    expect(controller.getActiveActivityId("s-1")).toBeNull();
    expect(controller.getActiveActivityId("s-3")).toBe("activity-3");

    // Sign-out calls clearAll -> clears screen target + ends all native activities
    await controller.clearAll();
    expect(mock.activeScreenHistory.at(-1)).toBeNull();
    expect(mock.endedAllCount).toBe(1);
    expect(controller.getActiveCount()).toBe(0);
  });

  it("preserves rich notification detail across subsequent syncSessions polls in Everything mode and redacts in SessionName/Nothing", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
    });

    await controller.syncFromNotification("mac-1", "Studio MacBook", {
      seq: 5,
      epoch: "ep-1",
      kind: "approval",
      sessionId: "s-1",
      sessionTitle: "feat/mobile-parity",
      title: "Approval required",
      body: "Run: cargo test -p terminalx-remote",
      approval: { requestId: "req-1" },
    });
    expect(mock.started).toHaveLength(1);
    expect(mock.started[0]?.detail).toBe("Run: cargo test -p terminalx-remote");

    // Subsequent sessions poll still in needs_approval preserves the richer command detail
    await controller.syncSessions({
      hostId: "mac-1",
      hostName: "Studio MacBook",
      sessions: [
        makeSessionSummary({
          id: "s-1",
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
          lastPrompt: "Generic earlier prompt",
        }),
      ],
    });
    expect(mock.updated).toHaveLength(0);

    // Same notification under "sessionName" never leaks command detail
    const redactedSpy = createMockNative(true);
    const redactedSettings = makeSettings({ lockScreen: { show: "sessionName", sound: true } });
    const redactedController = createLiveActivitiesController({
      nativeModule: redactedSpy.module,
      loadSettings: async () => redactedSettings,
    });
    await redactedController.syncFromNotification("mac-1", "Studio MacBook", {
      seq: 6,
      epoch: "ep-1",
      kind: "approval",
      sessionId: "s-1",
      sessionTitle: "feat/mobile-parity",
      title: "Approval required",
      body: "Run: cargo test -p terminalx-remote",
      approval: { requestId: "req-1" },
    });
    expect(JSON.stringify(redactedSpy.started[0])).not.toContain("cargo test");
    expect(JSON.stringify(redactedSpy.started[0])).not.toContain("Studio MacBook");
    expect(redactedSpy.started[0]?.title).toBe("feat/mobile-parity needs approval");
  });

  it("restarts gracefully when OS dismissed an existing activity (updateActivity returns false)", async () => {
    const controller = createLiveActivitiesController({
      nativeModule: mock.module,
      loadSettings: async () => currentSettings,
    });

    await controller.syncSession({ ...SENSITIVE_INPUT, state: "working", detail: "Step 1" });
    expect(controller.getActiveActivityId("sess-secret-42")).toBe("activity-1");

    mock.updateReturnValue = false;
    await controller.syncSession({ ...SENSITIVE_INPUT, state: "needs_approval", detail: "Approve step 2" });
    expect(mock.updated).toHaveLength(1);
    expect(mock.started).toHaveLength(2);
    expect(controller.getActiveActivityId("sess-secret-42")).toBe("activity-2");
  });

  it("safely no-ops when native module is unlinked (Expo Go / Vitest / web) or OS Live Activities are disabled", async () => {
    const unlinked = createLiveActivitiesController({
      nativeModule: null,
      loadSettings: async () => currentSettings,
    });
    expect(unlinked.isEnabled()).toBe(false);
    await expect(unlinked.syncSession({ ...SENSITIVE_INPUT, state: "working" })).resolves.toBeUndefined();
    await expect(
      unlinked.syncSessions({
        hostId: "mac-1",
        hostName: "Studio",
        sessions: [makeSessionSummary()],
      }),
    ).resolves.toBeUndefined();
    await expect(unlinked.setActiveTarget({ sessionId: "sess-1" })).resolves.toBeUndefined();
    await expect(unlinked.syncSettings(makeSettings({ allow: false }))).resolves.toBeUndefined();
    await expect(unlinked.clearHost("mac-1")).resolves.toBeUndefined();
    await expect(unlinked.clearAll()).resolves.toBeUndefined();
    expect(unlinked.getActiveCount()).toBe(0);

    // Linked module with OS Live Activities disabled
    const disabledMock = createMockNative(false);
    const disabled = createLiveActivitiesController({
      nativeModule: disabledMock.module,
      loadSettings: async () => currentSettings,
    });
    expect(disabled.isEnabled()).toBe(false);
    await disabled.syncSession({ ...SENSITIVE_INPUT, state: "working" });
    expect(disabledMock.started).toHaveLength(0);

    // Linked module whose native calls throw
    const throwingModule: TxLiveActivitiesNativeModule = {
      areActivitiesEnabled: () => true,
      startActivity: vi.fn(async () => { throw new Error("ActivityKit limit reached"); }),
      updateActivity: vi.fn(async () => { throw new Error("Activity expired"); }),
      endActivity: vi.fn(async () => { throw new Error("End failed"); }),
      endAllActivities: vi.fn(async () => { throw new Error("EndAll failed"); }),
      setActiveSessionOnScreen: vi.fn(() => { throw new Error("Bridge error"); }),
    };
    const resilient = createLiveActivitiesController({
      nativeModule: throwingModule,
      loadSettings: async () => currentSettings,
    });
    await expect(resilient.syncSession({ ...SENSITIVE_INPUT, state: "working" })).resolves.toBeUndefined();
    await expect(resilient.setActiveTarget({ sessionId: "sess-1" })).resolves.toBeUndefined();
    await expect(resilient.clearAll()).resolves.toBeUndefined();
  });

  it("handles all LockScreenShow levels consistently through syncSessions", async () => {
    const levels: LockScreenShow[] = ["everything", "sessionName", "nothing"];
    for (const show of levels) {
      const spy = createMockNative(true);
      const settings = makeSettings({ lockScreen: { show, sound: true } });
      const controller = createLiveActivitiesController({
        nativeModule: spy.module,
        loadSettings: async () => settings,
      });
      await controller.syncSessions({
        hostId: "mac-1",
        hostName: "Private-Work-Mac",
        sessions: [
          makeSessionSummary({
            id: "s-priv",
            title: "confidential-payroll-fix",
            branch: "confidential-payroll-fix",
            project: "payroll-secrets",
            lastPrompt: "Inspect SSN column in payroll_prod.sql",
            tabs: [{ id: "t-1", harness: "claude", status: "in_progress" }],
          }),
        ],
      });
      expect(spy.started).toHaveLength(1);
      const blob = JSON.stringify(spy.started[0]);
      if (show === "everything") {
        expect(blob).toContain("confidential-payroll-fix");
        expect(blob).toContain("Private-Work-Mac");
        expect(blob).toContain("payroll-secrets");
        expect(blob).toContain("SSN column");
      } else if (show === "sessionName") {
        expect(blob).toContain("confidential-payroll-fix");
        expect(blob).not.toContain("Private-Work-Mac");
        expect(blob).not.toContain("payroll-secrets");
        expect(blob).not.toContain("SSN column");
      } else {
        expect(blob).not.toContain("confidential-payroll-fix");
        expect(blob).not.toContain("Private-Work-Mac");
        expect(blob).not.toContain("payroll-secrets");
        expect(blob).not.toContain("SSN column");
      }
    }
  });

  it("isolates live activities and cached notification details across two hosts that share a sessionId", async () => {
    const spy = createMockNative(true);
    const settings = makeSettings({ lockScreen: { show: "everything", sound: true } });
    const controller = createLiveActivitiesController({
      nativeModule: spy.module,
      loadSettings: async () => settings,
    });

    await controller.syncFromNotification("mac-a", "Studio A", {
      seq: 1,
      epoch: "ea",
      kind: "approval",
      title: "Session A",
      body: "Run command on A",
      sessionId: "shared-1",
      tabId: "t-1",
      approval: { requestId: "r-a" },
    });
    await controller.syncFromNotification("mac-b", "Studio B", {
      seq: 1,
      epoch: "eb",
      kind: "approval",
      title: "Session B",
      body: "Run command on B",
      sessionId: "shared-1",
      tabId: "t-1",
      approval: { requestId: "r-b" },
    });

    expect(controller.getActiveCount()).toBe(2);
    expect(controller.getActiveActivityId("shared-1", "mac-a")).toBe("activity-1");
    expect(controller.getActiveActivityId("shared-1", "mac-b")).toBe("activity-2");

    // Answering on mac-b clears only mac-b's cached detail, not mac-a's.
    await controller.forgetRequest("mac-b", "shared-1");
    await controller.syncSessions({
      hostId: "mac-a",
      hostName: "Studio A",
      sessions: [
        makeSessionSummary({
          id: "shared-1",
          title: "Session A",
          tabs: [{ id: "t-1", harness: "claude", status: "waiting" }],
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
        }),
      ],
    });
    expect(spy.updated.at(-1)?.payload.detail ?? spy.started[0]?.detail).toBe("Run command on A");
    const activeIdA = controller.getActiveActivityId("shared-1", "mac-a");
    expect(activeIdA).not.toBeNull();

    // mac-b going idle ends only mac-b's Live Activity and leaves mac-a active.
    await controller.syncSessions({
      hostId: "mac-b",
      hostName: "Studio B",
      sessions: [
        makeSessionSummary({
          id: "shared-1",
          title: "Session B",
          tabs: [{ id: "t-1", harness: "claude", status: "idle" }],
          rowStatus: { tabs: [{ status: "idle" }] },
        }),
      ],
    });
    expect(controller.getActiveActivityId("shared-1", "mac-a")).toBe(activeIdA);
    expect(controller.getActiveActivityId("shared-1", "mac-b")).toBeNull();
    expect(controller.getActiveCount()).toBe(1);
  });
});

describe("local.ts & notification settings store runtime integration", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    hoisted.nativeModule = null;
    hoisted.storage.clear();
    hoisted.scheduled = [];
    liveActivitiesController.resetForTests();
  });

  it("wires incoming notification events, active target auto-clear, and master toggle off through local.ts", async () => {
    const spy = createMockNative(true);
    hoisted.nativeModule = spy.module;

    vi.resetModules();
    const store = await import("./store");
    const live = await import("./live-activities");
    const local = await import("./local");

    hoisted.storage.set(
      "terminalx:mobile:hosts:v1",
      JSON.stringify([
        {
          id: "mac-1",
          label: "Paired Mac",
          hostName: "Studio MacBook",
          publicKeyB64: "pk",
          endpoint: "ws://mac.local",
          lastConnectedAt: 1,
          provenance: { kind: "explicit" },
        },
      ]),
    );
    await store.updateNotificationSettings((s) => ({
      ...s,
      allow: true,
      lockScreen: { ...s.lockScreen, show: "sessionName" },
    }));

    // 1. Incoming approval notification starts a redacted Session-name-only Live Activity
    await local.handleNotificationEvent("mac-1", {
      seq: 1,
      epoch: "ep-live",
      kind: "approval",
      sessionId: "sess-live-1",
      sessionTitle: "feat/live-updates",
      title: "Approval needed",
      body: "Run: rm -rf /tmp/secret-cache",
      approval: { requestId: "req-9" },
    });
    await flush();

    expect(spy.started).toHaveLength(1);
    expect(spy.started[0]).toMatchObject({
      sessionId: "sess-live-1",
      title: "feat/live-updates needs approval",
      detail: "Open TerminalX to inspect and respond.",
      shortChip: "Approve",
      hostName: "TerminalX",
      privacyMode: "sessionName",
      redacted: true,
      allowInlineActions: false,
    });
    expect(JSON.stringify(spy.started[0])).not.toContain("secret-cache");
    expect(JSON.stringify(spy.started[0])).not.toContain("Studio MacBook");

    // 2. Opening that exact session auto-clears the Live Activity & calls setActiveSessionOnScreen
    local.setActiveNotificationTarget({ hostId: "mac-1", sessionId: "sess-live-1" });
    await flush();
    expect(spy.activeScreenHistory).toContain("sess-live-1");
    expect(spy.ended).toEqual([{ id: "activity-1", policy: "immediate" }]);

    // 3. Leave screen, receive question event, then turn master notifications toggle off -> endAllActivities
    local.setActiveNotificationTarget(null);
    await local.handleNotificationEvent("mac-1", {
      seq: 2,
      epoch: "ep-live",
      kind: "question",
      sessionId: "sess-live-2",
      sessionTitle: "fix/auth-token",
      title: "Agent asks",
      body: "Rotate signing key now?",
      question: { requestId: "q-1", options: [{ label: "Yes" }, { label: "No" }] },
    });
    await flush();
    expect(spy.started).toHaveLength(2);

    const beforeEndAll = spy.endedAllCount;
    await store.updateNotificationSettings((s) => ({ ...s, allow: false }));
    await flush();
    expect(spy.endedAllCount).toBe(beforeEndAll + 1);
    expect(live.liveActivitiesController.getActiveCount()).toBe(0);
  });
});

describe("a chat that goes on by itself", () => {
  const cutOff = (goesOnAt: number) => ({
    id: "s", title: "S", project: "p", worktree: "", modified: "",
    rowStatus: { tabs: [{ status: "in_progress", activity: "going_on" }] },
    tabs: [{ id: "t", harness: "claude", status: "waiting", goesOnAt }],
  }) as Parameters<typeof mapSessionSummaryToLiveState>[0];

  it("is at work on the lock screen, with and without row facts, and asks once its time has run out", () => {
    const soon = cutOff(Date.now() + 10_000);
    expect(mapSessionSummaryToLiveState(soon)).toBe("working");
    expect(mapSessionSummaryToLiveState({ ...soon, rowStatus: undefined })).toBe("working");
    expect(mapSessionSummaryToLiveState(cutOff(Date.now() - 60_000))).toBe("needs_answer");
  });
});

it("says on the lock screen that a turn failed, not that it asks, with and without row facts", () => {
  const failed = { id: "s", title: "S", project: "p", worktree: "", modified: "", rowStatus: { tabs: [{ status: "completed", activity: "turn_failed" }] }, tabs: [{ id: "t", harness: "codex", status: "waiting", turnFailed: true }] } as Parameters<typeof mapSessionSummaryToLiveState>[0];
  expect(mapSessionSummaryToLiveState(failed)).toBe("error");
  expect(mapSessionSummaryToLiveState({ ...failed, rowStatus: undefined })).toBe("error");
});
