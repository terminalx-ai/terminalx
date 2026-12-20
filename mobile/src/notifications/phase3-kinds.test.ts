import { describe, expect, it, vi } from "vitest";
import {
  AUTOMATION_FAILED,
  RUN_APPROVAL_GATE,
  SWARM_NEEDS_YOU,
  genericText,
  notificationRoute,
  present,
  shouldShow,
  subscribeFilter,
  type HostNotification,
} from "./filter";
import { mapNotificationEventToLiveState } from "./live-activities";
import {
  defaultSettings,
  isExtraKindEnabled,
  isPhase3NotificationKind,
  parseSettings,
  withExtraKind,
  withOverride,
  type NotificationSettings,
} from "./model";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), getAllKeys: vi.fn(async () => []) },
}));
vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  scheduleNotificationAsync: vi.fn(),
  getPermissionsAsync: vi.fn(async () => ({ granted: true, status: "granted" })),
  requestPermissionsAsync: vi.fn(async () => ({ granted: true, status: "granted" })),
  AndroidImportance: { DEFAULT: 3, HIGH: 4 },
  setNotificationChannelAsync: vi.fn(),
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Linking: { openSettings: vi.fn() },
}));

const on = (change: Partial<NotificationSettings> = {}): NotificationSettings => ({
  ...defaultSettings(),
  allow: true,
  ...change,
});
const at = (hours: number, minutes = 0) => new Date(2026, 10, 15, hours, minutes);
const noon = at(12);

const event = (fields: Partial<HostNotification>): HostNotification => ({
  seq: 10,
  epoch: "e1",
  title: "Notice title",
  body: "Detailed body",
  sessionId: "s-1",
  tabId: "t-1",
  ...fields,
});

describe("Phase 3 notification event kinds (PRO-639 & PRO-640)", () => {
  it("recognizes Phase 3 kinds and preserves defaultSettings shape without breaking existing preferences", () => {
    expect(isPhase3NotificationKind(SWARM_NEEDS_YOU)).toBe(true);
    expect(isPhase3NotificationKind(RUN_APPROVAL_GATE)).toBe(true);
    expect(isPhase3NotificationKind(AUTOMATION_FAILED)).toBe(true);
    expect(isPhase3NotificationKind("question")).toBe(false);

    const defaults = defaultSettings();
    expect("extraKinds" in defaults).toBe(false);
    expect(isExtraKindEnabled(defaults, SWARM_NEEDS_YOU)).toBe(true);
    expect(isExtraKindEnabled(defaults, RUN_APPROVAL_GATE)).toBe(true);
    expect(isExtraKindEnabled(defaults, AUTOMATION_FAILED)).toBe(true);

    // Explicit overrides persist through parseSettings JSON round-trip and can be reset to "default".
    const overridden = withExtraKind(withExtraKind(on(), AUTOMATION_FAILED, false), SWARM_NEEDS_YOU, false);
    expect(overridden.extraKinds).toEqual({ automation_failed: false, swarm_needs_you: false });
    expect(parseSettings(JSON.parse(JSON.stringify(overridden))).extraKinds).toEqual({
      automation_failed: false,
      swarm_needs_you: false,
    });
    expect(isExtraKindEnabled(overridden, AUTOMATION_FAILED)).toBe(false);
    expect(isExtraKindEnabled(overridden, RUN_APPROVAL_GATE)).toBe(true);

    const cleared = withExtraKind(withExtraKind(overridden, AUTOMATION_FAILED, "default"), SWARM_NEEDS_YOU, "default");
    expect("extraKinds" in cleared).toBe(false);
  });

  it("includes Phase 3 kinds in subscribeFilter only when the Mac advertises their capabilities", () => {
    const settings = on();
    // Legacy host without Phase 3 capabilities: untouched list.
    expect(subscribeFilter(settings, "mac")).toEqual({
      kinds: ["question", "approval", "finished", "failed", "pr_checks_failed"],
      sessions: { scope: "all" },
      overrides: {},
    });

    // Host advertising swarmOrchestration + automations.
    const withPhase3 = subscribeFilter(settings, "mac", {
      bots: true,
      swarmOrchestration: true,
      automations: true,
    });
    expect(withPhase3.kinds).toEqual([
      "question",
      "approval",
      "finished",
      "failed",
      "pr_checks_failed",
      "bot_question",
      "swarm_needs_you",
      "run_approval_gate",
      "automation_failed",
    ]);

    // Respects explicit extraKinds disable override.
    const mutedAutomation = withExtraKind(settings, AUTOMATION_FAILED, false);
    const filtered = subscribeFilter(mutedAutomation, "mac", {
      swarmOrchestration: true,
      automations: true,
    });
    expect(filtered.kinds).toContain(SWARM_NEEDS_YOU);
    expect(filtered.kinds).toContain(RUN_APPROVAL_GATE);
    expect(filtered.kinds).not.toContain(AUTOMATION_FAILED);
  });

  it("filters Phase 3 kinds correctly across quiet hours, needsMe, sessions=mine, and per-session mute", () => {
    const swarmEvt = event({
      kind: SWARM_NEEDS_YOU,
      title: "Swarm needs you",
      body: "@you Review API conflict",
      swarm: { swarmId: "sw-1", member: "p3-phone-rpc", seq: 42 },
    });
    const runEvt = event({
      kind: RUN_APPROVAL_GATE,
      title: "Plan ready for approval",
      body: "4 pieces ready in Mobile Parity run",
      run: { runId: "run-99" },
    });
    const autoEvt = event({
      kind: AUTOMATION_FAILED,
      title: "Nightly Lint failed",
      body: "Exit code 1 on lint check",
      sessionId: undefined,
      tabId: undefined,
      automation: { automationId: "auto-7", runId: "arun-1", scope: "local" },
    });

    // Shown even when sessions="mine" because swarms/runs/automations are often triggered off-phone.
    const mine = on({ sessions: "mine" });
    expect(shouldShow(mine, "mac", swarmEvt, noon)).toBe(true);
    expect(shouldShow(mine, "mac", runEvt, noon)).toBe(true);
    expect(shouldShow(mine, "mac", autoEvt, noon)).toBe(true);

    // Per-session mute suppresses session-bound notices.
    expect(shouldShow(withOverride(on(), "mac", "s-1", "mute"), "mac", swarmEvt, noon)).toBe(false);
    expect(shouldShow(withOverride(on(), "mac", "s-1", "mute"), "mac", runEvt, noon)).toBe(false);

    // Quiet hours: stillNotifyNeedsMe lets swarm_needs_you & run_approval_gate through, holds automation_failed.
    const quiet = on({ quietHours: { on: true, start: 22 * 60, end: 7 * 60, stillNotifyNeedsMe: true } });
    expect(shouldShow(quiet, "mac", swarmEvt, at(23))).toBe(true);
    expect(shouldShow(quiet, "mac", runEvt, at(1))).toBe(true);
    expect(shouldShow(quiet, "mac", autoEvt, at(1))).toBe(false);

    // Explicit disable via extraKinds blocks delivery.
    expect(shouldShow(withExtraKind(on(), RUN_APPROVAL_GATE, false), "mac", runEvt, noon)).toBe(false);
    expect(shouldShow(withExtraKind(on(), AUTOMATION_FAILED, false), "mac", autoEvt, noon)).toBe(false);
  });

  it("formats generic text, thread IDs, deep-link routes, and strict lock-screen redaction", () => {
    expect(genericText(SWARM_NEEDS_YOU)).toEqual({
      title: "A swarm needs your input",
      body: "Open TerminalX to see the swarm board.",
    });
    expect(genericText(RUN_APPROVAL_GATE)).toEqual({
      title: "An orchestrator run needs approval",
      body: "Open TerminalX to review the plan.",
    });
    expect(genericText(AUTOMATION_FAILED)).toEqual({
      title: "An automation failed",
      body: "Open TerminalX to see the run log.",
    });

    const swarmEvt = event({
      kind: SWARM_NEEDS_YOU,
      title: "Phase 3 Swarm",
      body: "Secret prompt details here",
      sessionId: "sess-sw",
      swarm: { swarmId: "sw-1", member: "p3-phone-rpc", seq: 5 },
    });
    const runEvt = event({
      kind: RUN_APPROVAL_GATE,
      title: "Plan approval",
      body: "Sensitive file list",
      run: { runId: "run-42", pieceId: "piece-a" },
    });
    const autoEvt = event({
      kind: AUTOMATION_FAILED,
      title: "Deploy check failed",
      body: "Stack trace line 1",
      sessionId: undefined,
      tabId: undefined,
      automation: { automationId: "auto-5", scope: "organization" },
    });

    const redacted = on({ lockScreen: { show: "nothing", sound: true } });
    const shownSwarm = present(redacted, "mac", "Studio", swarmEvt);
    expect(shownSwarm.title).toBe("A swarm needs your input");
    expect(shownSwarm.body).toBe("Open TerminalX to see the swarm board.");
    expect(shownSwarm.thread).toBe("mac:swarm:sw-1");
    expect(shownSwarm.data).toMatchObject({
      kind: SWARM_NEEDS_YOU,
      detailsHidden: true,
      swarmId: "sw-1",
      route: "/swarm/sess-sw",
    });

    const shownRun = present(redacted, "mac", "Studio", runEvt);
    expect(shownRun.title).toBe("An orchestrator run needs approval");
    expect(shownRun.thread).toBe("mac:run:run-42");
    expect(shownRun.data).toMatchObject({
      kind: RUN_APPROVAL_GATE,
      detailsHidden: true,
      runId: "run-42",
      pieceId: "piece-a",
      route: "/run/run-42",
    });

    const shownAuto = present(on({ lockScreen: { show: "everything", sound: false } }), "mac", "Studio", autoEvt);
    expect(shownAuto.title).toBe("Deploy check failed");
    expect(shownAuto.body).toBe("Stack trace line 1");
    expect(shownAuto.subtitle).toBe("Studio");
    expect(shownAuto.thread).toBe("mac:automation:auto-5");
    expect(shownAuto.data).toMatchObject({
      kind: AUTOMATION_FAILED,
      detailsHidden: false,
      automationId: "auto-5",
      automationScope: "organization",
      route: "/automations/auto-5",
    });

    expect(notificationRoute({ kind: AUTOMATION_FAILED, sessionId: "", automationId: undefined })).toBe("/automations");
  });

  it("parses Phase 3 notice metadata in parseNotification and maps Live Activity states", async () => {
    const { parseNotification } = await import("./local");
    const parsedRun = parseNotification({
      seq: 12,
      epoch: "ep-1",
      kind: RUN_APPROVAL_GATE,
      title: "Plan ready",
      body: "Review 3 pieces",
      sessionId: "s-run",
      tabId: "t-run",
      run: { runId: "run-7", pieceId: "p-1" },
    });
    expect(parsedRun?.run).toEqual({ runId: "run-7", pieceId: "p-1" });
    expect(mapNotificationEventToLiveState(parsedRun!)).toBe("needs_approval");

    const parsedSwarm = parseNotification({
      seq: 13,
      epoch: "ep-1",
      kind: SWARM_NEEDS_YOU,
      title: "Swarm stalled",
      body: "Need decision",
      sessionId: "s-sw",
      swarm: { swarmId: "sw-9", member: "monitor", seq: 88 },
    });
    expect(parsedSwarm?.swarm).toEqual({ swarmId: "sw-9", member: "monitor", seq: 88 });
    expect(mapNotificationEventToLiveState(parsedSwarm!)).toBe("needs_answer");

    const parsedAuto = parseNotification({
      seq: 14,
      epoch: "ep-1",
      kind: AUTOMATION_FAILED,
      title: "Automation failed",
      body: "Timed out",
      automation: { automationId: "auto-3", runId: "ar-2", scope: "local" },
    });
    expect(parsedAuto?.automation).toEqual({ automationId: "auto-3", runId: "ar-2", scope: "local" });
    expect(mapNotificationEventToLiveState(parsedAuto!)).toBe("error");
  });
});
