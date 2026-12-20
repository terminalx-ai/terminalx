import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  ANDROID_LIVE_UPDATE_PERMISSIONS,
  ANDROID_TWO_WAY_AUDIO_PERMISSIONS,
  applyLiveActivitiesInfoPlist,
  applyLiveUpdatesAndroidManifest,
  withLiveActivities,
} from "../../plugins/with-live-activities.js";
import resolveAppConfig from "../../app.config.js";
import {
  accentColorForStatus,
  canPostPromotedLiveUpdates,
  shortChipForStatus,
  type TxLiveActivitiesNativeModule,
} from "../../modules/tx-live-activities";
import {
  buildLiveActivityPayload,
  createLiveActivitiesController,
  toAgentTurnStatus,
} from "./live-activities";
import { defaultSettings, type NotificationSettings } from "./model";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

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
  };
}

describe("Expo config plugin: with-live-activities", () => {
  it("injects NSSupportsLiveActivities and NSSupportsLiveActivitiesFrequentUpdates into iOS Info.plist", () => {
    const existing = {
      CFBundleDisplayName: "TerminalX",
      UIBackgroundModes: ["remote-notification"],
    };
    const next = applyLiveActivitiesInfoPlist(existing);

    expect(next).toEqual({
      CFBundleDisplayName: "TerminalX",
      UIBackgroundModes: ["remote-notification"],
      NSSupportsLiveActivities: true,
      NSSupportsLiveActivitiesFrequentUpdates: true,
    });
    // Does not mutate caller object
    expect("NSSupportsLiveActivities" in existing).toBe(false);
  });

  it("injects Android POST_NOTIFICATIONS, POST_PROMOTED_NOTIFICATIONS, and MODIFY_AUDIO_SETTINGS idempotently", () => {
    const manifest = {
      "uses-permission": [
        { $: { "android:name": "android.permission.INTERNET" } },
        { $: { "android:name": "android.permission.POST_NOTIFICATIONS" } },
      ],
    };

    const once = applyLiveUpdatesAndroidManifest(manifest);
    const twice = applyLiveUpdatesAndroidManifest(once);
    const names = twice["uses-permission"].map((entry: { $?: { "android:name"?: string } }) => entry.$?.["android:name"]);

    expect(names).toContain("android.permission.INTERNET");
    for (const permission of [...ANDROID_LIVE_UPDATE_PERMISSIONS, ...ANDROID_TWO_WAY_AUDIO_PERMISSIONS]) {
      expect(names.filter((name: string | undefined) => name === permission)).toHaveLength(1);
    }

    const withoutVoice = applyLiveUpdatesAndroidManifest({}, { includeTwoWayAudio: false });
    const withoutVoiceNames = withoutVoice["uses-permission"].map(
      (entry: { $?: { "android:name"?: string } }) => entry.$?.["android:name"],
    );
    expect(withoutVoiceNames).toEqual(ANDROID_LIVE_UPDATE_PERMISSIONS);
  });

  it("wires Info.plist and AndroidManifest mods through withLiveActivities and app.config.js", async () => {
    const pluginApplied = withLiveActivities({ name: "TerminalX", slug: "terminalx-mobile" });
    const infoPlistMod = (pluginApplied as { mods?: { ios?: { infoPlist?: (arg: unknown) => Promise<unknown> } } })
      .mods?.ios?.infoPlist;
    const androidManifestMod = (
      pluginApplied as { mods?: { android?: { manifest?: (arg: unknown) => Promise<unknown> } } }
    ).mods?.android?.manifest;

    expect(typeof infoPlistMod).toBe("function");
    expect(typeof androidManifestMod).toBe("function");

    const plistResult = (await infoPlistMod!({
      modRequest: {},
      modResults: { CFBundleName: "TerminalX" },
    })) as { modResults: Record<string, unknown> };
    expect(plistResult.modResults.NSSupportsLiveActivities).toBe(true);
    expect(plistResult.modResults.NSSupportsLiveActivitiesFrequentUpdates).toBe(true);

    const manifestResult = (await androidManifestMod!({
      modRequest: {},
      modResults: { manifest: { application: [{ $: {} }] } },
    })) as { modResults: { manifest: { "uses-permission": Array<{ $: { "android:name": string } }> } } };
    const manifestPerms = manifestResult.modResults.manifest["uses-permission"].map((p) => p.$["android:name"]);
    expect(manifestPerms).toContain("android.permission.POST_NOTIFICATIONS");
    expect(manifestPerms).toContain("android.permission.POST_PROMOTED_NOTIFICATIONS");

    // Verify app.config.js includes withLiveActivities in its composed mods
    const resolved = resolveAppConfig({
      config: { name: "TerminalX", slug: "terminalx-mobile", ios: {}, android: {} },
    });
    const appInfoPlistMod = (resolved as { mods?: { ios?: { infoPlist?: (arg: unknown) => Promise<unknown> } } })
      .mods?.ios?.infoPlist;
    const appAndroidManifestMod = (
      resolved as { mods?: { android?: { manifest?: (arg: unknown) => Promise<unknown> } } }
    ).mods?.android?.manifest;

    const appPlistOut = (await appInfoPlistMod!({
      modRequest: {},
      modResults: { CFBundleURLTypes: [{ CFBundleURLSchemes: ["terminalx", "exp+terminalx-mobile"] }] },
    })) as { modResults: Record<string, unknown> };
    expect(appPlistOut.modResults.NSSupportsLiveActivities).toBe(true);
    expect(appPlistOut.modResults.NSSupportsLiveActivitiesFrequentUpdates).toBe(true);

    const appManifestOut = (await appAndroidManifestMod!({
      modRequest: {},
      modResults: { manifest: { application: [{ $: {} }] } },
    })) as { modResults: { manifest: { "uses-permission": Array<{ $: { "android:name": string } }> } } };
    const appPerms = appManifestOut.modResults.manifest["uses-permission"].map((p) => p.$["android:name"]);
    expect(appPerms).toContain("android.permission.POST_NOTIFICATIONS");
    expect(appPerms).toContain("android.permission.POST_PROMOTED_NOTIFICATIONS");
  });
});

describe("Live Activity state mapping (working, needs_approval, done, error) & teardown", () => {
  it("maps working, needs_approval, done, and error states with accurate chips, accents, and privacy redaction", () => {
    expect(toAgentTurnStatus("working")).toBe("running");
    expect(toAgentTurnStatus("needs_approval")).toBe("waiting_for_approval");
    expect(toAgentTurnStatus("done")).toBe("completed");
    expect(toAgentTurnStatus("error")).toBe("failed");

    expect(shortChipForStatus("failed")).toBe("Failed");
    expect(shortChipForStatus("failed", "nothing")).toBe("Active");
    expect(accentColorForStatus("failed")).toBe("#db695f");
    expect(accentColorForStatus("failed", "nothing")).toBe("#a0a0a6");

    const errorEverything = buildLiveActivityPayload(
      {
        sessionId: "sess-err",
        hostName: "Studio-Mac",
        projectName: "terminalx",
        sessionTitle: "fix/live-updates",
        state: "error",
        detail: "xcodebuild exited with status 65",
      },
      "everything",
      1_700_000_000_000,
    );
    expect(errorEverything).toMatchObject({
      status: "failed",
      title: "fix/live-updates · Turn failed",
      detail: "xcodebuild exited with status 65",
      shortChip: "Failed",
      accentColorHex: "#db695f",
      progress: null,
      redacted: false,
      allowInlineActions: false,
    });

    const errorSessionOnly = buildLiveActivityPayload(
      {
        sessionId: "sess-err",
        hostName: "Studio-Mac",
        projectName: "terminalx",
        sessionTitle: "fix/live-updates",
        state: "error",
        detail: "secret stderr trace",
      },
      "sessionName",
      1_700_000_000_000,
    );
    expect(errorSessionOnly).toMatchObject({
      status: "failed",
      hostName: "TerminalX",
      title: "fix/live-updates failed",
      detail: "Open TerminalX to inspect the error.",
      shortChip: "Failed",
      redacted: true,
      allowInlineActions: false,
    });
    expect(JSON.stringify(errorSessionOnly)).not.toContain("secret stderr");
    expect(JSON.stringify(errorSessionOnly)).not.toContain("Studio-Mac");

    const errorNothing = buildLiveActivityPayload(
      {
        sessionId: "sess-err",
        hostName: "Studio-Mac",
        sessionTitle: "fix/live-updates",
        state: "error",
        detail: "secret stderr trace",
      },
      "nothing",
      1_700_000_000_000,
    );
    expect(errorNothing).toMatchObject({
      status: "failed",
      hostName: "TerminalX",
      title: "An agent needs attention",
      detail: "Unlock your phone to view session activity.",
      shortChip: "Active",
      redacted: true,
      allowInlineActions: false,
    });
    expect(JSON.stringify(errorNothing)).not.toContain("fix/live-updates");
    expect(JSON.stringify(errorNothing)).not.toContain("secret stderr");
  });

  it("transitions working -> needs_approval -> error and tears down cleanly without leaving orphan activities", async () => {
    const started: Record<string, unknown>[] = [];
    const updated: Array<{ id: string; payload: Record<string, unknown> }> = [];
    const ended: Array<{ id: string; policy: string }> = [];

    const nativeMock: TxLiveActivitiesNativeModule = {
      areActivitiesEnabled: vi.fn(() => true),
      canPostPromotedNotifications: vi.fn(() => true),
      startActivity: vi.fn(async (payload) => {
        started.push(payload);
        return "act-err-1";
      }),
      updateActivity: vi.fn(async (id, payload) => {
        updated.push({ id, payload });
        return true;
      }),
      endActivity: vi.fn(async (id, policy) => {
        ended.push({ id, policy });
        return true;
      }),
      endAllActivities: vi.fn(async () => 1),
      setActiveSessionOnScreen: vi.fn(),
    };

    expect(canPostPromotedLiveUpdates(nativeMock)).toBe(true);
    expect(canPostPromotedLiveUpdates(null)).toBe(false);

    const controller = createLiveActivitiesController({
      nativeModule: nativeMock,
      loadSettings: async () => makeSettings({ lockScreen: { show: "everything", sound: true } }),
      now: () => 1_700_000_000_000,
    });

    // Error on untracked session is a no-op
    await controller.syncSession({
      sessionId: "sess-1",
      hostName: "Studio",
      sessionTitle: "Build",
      state: "error",
      detail: "Failed before tracking",
    });
    expect(started).toHaveLength(0);

    // Start working -> needs_approval -> error teardown
    await controller.syncSession({
      sessionId: "sess-1",
      hostName: "Studio",
      sessionTitle: "Build",
      state: "working",
      detail: "Compiling Swift",
      progress: 0.4,
    });
    expect(controller.getActiveActivityId("sess-1")).toBe("act-err-1");

    await controller.syncSession({
      sessionId: "sess-1",
      hostName: "Studio",
      sessionTitle: "Build",
      state: "needs_approval",
      detail: "Approve pod install",
    });
    expect(updated[0]?.payload).toMatchObject({
      status: "waiting_for_approval",
      shortChip: "Approve",
      allowInlineActions: true,
    });

    await controller.syncSession({
      sessionId: "sess-1",
      hostName: "Studio",
      sessionTitle: "Build",
      state: "error",
      detail: "Linker failed",
    });
    expect(updated[1]?.payload).toMatchObject({
      status: "failed",
      shortChip: "Failed",
      accentColorHex: "#db695f",
      detail: "Linker failed",
    });
    expect(ended).toEqual([{ id: "act-err-1", policy: "default" }]);
    expect(controller.getActiveCount()).toBe(0);
  });

  it("ships matching iOS WidgetKit SwiftUI ActivityConfiguration and reflection-safe Android 16 Kotlin builder", () => {
    const attributesSwift = fs.readFileSync(
      path.join(mobileRoot, "modules/tx-live-activities/ios/LiveActivityAttributes.swift"),
      "utf8",
    );
    const widgetSwift = fs.readFileSync(
      path.join(mobileRoot, "modules/tx-live-activities/ios/TerminalXAgentActivityWidget.swift"),
      "utf8",
    );
    const kotlinModule = fs.readFileSync(
      path.join(
        mobileRoot,
        "modules/tx-live-activities/android/src/main/java/expo/modules/txliveactivities/TxLiveActivitiesModule.kt",
      ),
      "utf8",
    );

    expect(attributesSwift).toContain("public struct TxAgentActivityAttributes: ActivityAttributes");
    expect(attributesSwift).toContain("public enum TxAgentVisualState");
    expect(widgetSwift).toContain("ActivityConfiguration(for: TxAgentActivityAttributes.self)");
    expect(widgetSwift).toContain("compactLeading:");
    expect(widgetSwift).toContain("compactTrailing:");
    expect(widgetSwift).toContain("minimal:");
    expect(widgetSwift).toContain("DynamicIslandExpandedRegion(.bottom)");

    // Android 16 promotion uses reflection + extras so older compileSdk builds stay green
    expect(kotlinModule).toContain("android.requestPromotedOngoing");
    expect(kotlinModule).toContain("android.shortCriticalText");
    expect(kotlinModule).toContain('getMethod(\n        "setRequestPromotedOngoing"');
    expect(kotlinModule).not.toContain("builder.setRequestPromotedOngoing(");
    expect(kotlinModule).not.toContain("builder.setShortCriticalText(");
  });
});
