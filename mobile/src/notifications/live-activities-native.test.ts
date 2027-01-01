import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  ANDROID_LIVE_UPDATE_PERMISSIONS,
  ANDROID_TWO_WAY_AUDIO_PERMISSIONS,
  EMBED_EXTENSIONS_PHASE_NAME,
  WIDGET_EXTENSION_COMPILATION_CONDITION,
  WIDGET_EXTENSION_FRAMEWORKS,
  WIDGET_EXTENSION_NAME,
  WIDGET_EXTENSION_SWIFT_FILES,
  applyLiveActivitiesInfoPlist,
  applyLiveUpdatesAndroidManifest,
  applyWidgetExtensionXcodeProject,
  materializeWidgetExtensionFiles,
  withLiveActivities,
} from "../../plugins/with-live-activities.js";
import resolveAppConfig from "../../app.config.js";
import {
  accentColorForStatus,
  canPostPromotedLiveUpdates,
  shortChipForStatus,
  type TxLiveActivitiesNativeModule,
} from "../../modules/tx-live-activities";
import { AUTOMATION_FAILED } from "./filter";
import {
  buildLiveActivityPayload,
  createLiveActivitiesController,
  mapNotificationEventToLiveState,
  mapSessionSummaryToLiveState,
  toAgentTurnStatus,
} from "./live-activities";
import { defaultSettings, type NotificationSettings } from "./model";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const xcode = require(
  require.resolve("xcode", {
    paths: [mobileRoot, path.dirname(require.resolve("expo/config-plugins"))],
  }),
);

function createFixturePbxproj({
  bundleId = "ai.terminalx.mobile",
  deploymentTarget = "15.1",
  developmentTeam = "ABCDE12345",
} = {}) {
  const teamLine = developmentTeam ? `\t\t\t\tDEVELOPMENT_TEAM = ${developmentTeam};\n` : "";
  const pbxText = `// !$*UTF8*$!
{
\tarchiveVersion = 1;
\tclasses = {
\t};
\tobjectVersion = 54;
\tobjects = {
/* Begin PBXBuildFile section */
\t\t13B07FBF1A68108700A75B9A /* AppDelegate.swift in Sources */ = {isa = PBXBuildFile; fileRef = 13B07FB01A68108700A75B9A /* AppDelegate.swift */; };
/* End PBXBuildFile section */

/* Begin PBXFileReference section */
\t\t13B07F961A680F5B00A75B9A /* TerminalX.app */ = {isa = PBXFileReference; explicitFileType = wrapper.application; includeInIndex = 0; path = TerminalX.app; sourceTree = BUILT_PRODUCTS_DIR; };
\t\t13B07FB01A68108700A75B9A /* AppDelegate.swift */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; name = AppDelegate.swift; path = TerminalX/AppDelegate.swift; sourceTree = "<group>"; };
/* End PBXFileReference section */

/* Begin PBXFrameworksBuildPhase section */
\t\t13B07F8C1A680F5B00A75B9A /* Frameworks */ = {
\t\t\tisa = PBXFrameworksBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
/* End PBXFrameworksBuildPhase section */

/* Begin PBXGroup section */
\t\t83CBB9F61A601CBA00E9B192 = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t13B07FAE1A68108700A75B9A /* TerminalX */,
\t\t\t\t832341AE1AAA6A7D00B99B32 /* Frameworks */,
\t\t\t\t83CBBA001A601CBA00E9B192 /* Products */,
\t\t\t);
\t\t\tsourceTree = "<group>";
\t\t};
\t\t13B07FAE1A68108700A75B9A /* TerminalX */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t13B07FB01A68108700A75B9A /* AppDelegate.swift */,
\t\t\t);
\t\t\tname = TerminalX;
\t\t\tsourceTree = "<group>";
\t\t};
\t\t832341AE1AAA6A7D00B99B32 /* Frameworks */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t);
\t\t\tname = Frameworks;
\t\t\tsourceTree = "<group>";
\t\t};
\t\t83CBBA001A601CBA00E9B192 /* Products */ = {
\t\t\tisa = PBXGroup;
\t\t\tchildren = (
\t\t\t\t13B07F961A680F5B00A75B9A /* TerminalX.app */,
\t\t\t);
\t\t\tname = Products;
\t\t\tsourceTree = "<group>";
\t\t};
/* End PBXGroup section */

/* Begin PBXNativeTarget section */
\t\t13B07F861A680F5B00A75B9A /* TerminalX */ = {
\t\t\tisa = PBXNativeTarget;
\t\t\tbuildConfigurationList = 13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "TerminalX" */;
\t\t\tbuildPhases = (
\t\t\t\t13B07F871A680F5B00A75B9A /* Sources */,
\t\t\t\t13B07F8C1A680F5B00A75B9A /* Frameworks */,
\t\t\t\t13B07F8E1A680F5B00A75B9A /* Resources */,
\t\t\t);
\t\t\tbuildRules = (
\t\t\t);
\t\t\tdependencies = (
\t\t\t);
\t\t\tname = TerminalX;
\t\t\tproductName = TerminalX;
\t\t\tproductReference = 13B07F961A680F5B00A75B9A /* TerminalX.app */;
\t\t\tproductType = "com.apple.product-type.application";
\t\t};
/* End PBXNativeTarget section */

/* Begin PBXProject section */
\t\t83CBB9F71A601CBA00E9B192 /* Project object */ = {
\t\t\tisa = PBXProject;
\t\t\tattributes = {
\t\t\t\tLastUpgradeCheck = 1500;
\t\t\t\tTargetAttributes = {
\t\t\t\t\t13B07F861A680F5B00A75B9A = {
\t\t\t\t\t\tLastSwiftMigration = 1500;
\t\t\t\t\t};
\t\t\t\t};
\t\t\t};
\t\t\tbuildConfigurationList = 83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "TerminalX" */;
\t\t\tcompatibilityVersion = "Xcode 12.0";
\t\t\tdevelopmentRegion = en;
\t\t\thasScannedForEncodings = 0;
\t\t\tknownRegions = (
\t\t\t\ten,
\t\t\t);
\t\t\tmainGroup = 83CBB9F61A601CBA00E9B192;
\t\t\tproductRefGroup = 83CBBA001A601CBA00E9B192 /* Products */;
\t\t\tprojectDirPath = "";
\t\t\tprojectRoot = "";
\t\t\ttargets = (
\t\t\t\t13B07F861A680F5B00A75B9A /* TerminalX */,
\t\t\t);
\t\t};
/* End PBXProject section */

/* Begin PBXResourcesBuildPhase section */
\t\t13B07F8E1A680F5B00A75B9A /* Resources */ = {
\t\t\tisa = PBXResourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
/* End PBXResourcesBuildPhase section */

/* Begin PBXSourcesBuildPhase section */
\t\t13B07F871A680F5B00A75B9A /* Sources */ = {
\t\t\tisa = PBXSourcesBuildPhase;
\t\t\tbuildActionMask = 2147483647;
\t\t\tfiles = (
\t\t\t\t13B07FBF1A68108700A75B9A /* AppDelegate.swift in Sources */,
\t\t\t);
\t\t\trunOnlyForDeploymentPostprocessing = 0;
\t\t};
/* End PBXSourcesBuildPhase section */

/* Begin XCBuildConfiguration section */
\t\t13B07F941A680F5B00A75B9A /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
${teamLine}\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${deploymentTarget};
\t\t\t\tMARKETING_VERSION = 0.1.11;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "${bundleId}";
\t\t\t\tPRODUCT_NAME = TerminalX;
\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = "$(inherited) DEBUG";
\t\t\t\tSWIFT_VERSION = 5.9;
\t\t\t};
\t\t\tname = Debug;
\t\t};
\t\t13B07F951A680F5B00A75B9A /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
${teamLine}\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${deploymentTarget};
\t\t\t\tMARKETING_VERSION = 0.1.11;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = "${bundleId}";
\t\t\t\tPRODUCT_NAME = TerminalX;
\t\t\t\tSWIFT_VERSION = 5.9;
\t\t\t};
\t\t\tname = Release;
\t\t};
\t\t83CBBA201A601CBA00E9B192 /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${deploymentTarget};
\t\t\t};
\t\t\tname = Debug;
\t\t};
\t\t83CBBA211A601CBA00E9B192 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${deploymentTarget};
\t\t\t};
\t\t\tname = Release;
\t\t};
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
\t\t13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "TerminalX" */ = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t13B07F941A680F5B00A75B9A /* Debug */,
\t\t\t\t13B07F951A680F5B00A75B9A /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t};
\t\t83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "TerminalX" */ = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t83CBBA201A601CBA00E9B192 /* Debug */,
\t\t\t\t83CBBA211A601CBA00E9B192 /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t};
/* End XCConfigurationList section */
\t};
\trootObject = 83CBB9F71A601CBA00E9B192 /* Project object */;
}
`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tx-xcode-fixture-"));
  const pbxPath = path.join(tmpDir, "project.pbxproj");
  fs.writeFileSync(pbxPath, pbxText, "utf8");
  const proj = xcode.project(pbxPath);
  proj.parseSync();
  return {
    proj,
    pbxPath,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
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

    // Verify iOS dangerous mod + xcodeproj mod are registered by withLiveActivities
    const iosMods = (
      pluginApplied as {
        mods?: {
          ios?: {
            dangerous?: (arg: unknown) => Promise<unknown>;
            xcodeproj?: (arg: unknown) => Promise<unknown>;
          };
        };
      }
    ).mods?.ios;
    expect(typeof iosMods?.dangerous).toBe("function");
    expect(typeof iosMods?.xcodeproj).toBe("function");
  });

  it("excludes TerminalXAgentActivityWidget.swift from TxLiveActivities.podspec while keeping host pod sources", () => {
    const podspec = fs.readFileSync(
      path.join(mobileRoot, "modules/tx-live-activities/ios/TxLiveActivities.podspec"),
      "utf8",
    );
    expect(podspec).toContain("LiveActivityAttributes.swift");
    expect(podspec).toContain("TxLiveActivitiesModule.swift");
    expect(podspec).toContain("s.exclude_files = 'TerminalXAgentActivityWidget.swift'");
    expect(podspec).not.toContain("s.source_files = '*.swift'");
  });

  it("materializes ios/TerminalXAgentActivityWidget extension files idempotently", () => {
    const tmpIosRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tx-widget-files-"));
    try {
      const first = materializeWidgetExtensionFiles({ platformProjectRoot: tmpIosRoot });
      const second = materializeWidgetExtensionFiles({ platformProjectRoot: tmpIosRoot });

      expect(first.extensionDir).toBe(path.join(tmpIosRoot, WIDGET_EXTENSION_NAME));
      expect(second.extensionDir).toBe(first.extensionDir);

      const plistContent = fs.readFileSync(first.infoPlistPath, "utf8");
      expect(plistContent).toContain("<key>NSExtensionPointIdentifier</key>");
      expect(plistContent).toContain("<string>com.apple.widgetkit-extension</string>");

      for (const fileName of WIDGET_EXTENSION_SWIFT_FILES) {
        const expectedSrc = fs.readFileSync(
          path.join(mobileRoot, "modules/tx-live-activities/ios", fileName),
          "utf8",
        );
        const copied = fs.readFileSync(path.join(first.extensionDir, fileName), "utf8");
        expect(copied).toBe(expectedSrc);
      }

      const entries = fs.readdirSync(first.extensionDir).sort();
      expect(entries).toEqual([
        "Info.plist",
        "LiveActivityAttributes.swift",
        "TerminalXAgentActivityWidget.swift",
      ]);
    } finally {
      fs.rmSync(tmpIosRoot, { recursive: true, force: true });
    }
  });

  it("configures and embeds TerminalXAgentActivityWidget app_extension target in Xcode project idempotently", () => {
    const fixture = createFixturePbxproj({
      bundleId: "ai.terminalx.mobile",
      deploymentTarget: "15.1",
      developmentTeam: "TEAM987654",
    });

    try {
      const first = applyWidgetExtensionXcodeProject(fixture.proj, {
        mainBundleId: "ai.terminalx.mobile",
      });
      // Run a second time to prove idempotency across repeated `expo prebuild` invocations
      const second = applyWidgetExtensionXcodeProject(fixture.proj, {
        mainBundleId: "ai.terminalx.mobile",
      });

      expect(second.extensionTargetUuid).toBe(first.extensionTargetUuid);
      expect(first.extensionBundleId).toBe("ai.terminalx.mobile.TerminalXAgentActivityWidget");
      expect(first.deploymentTarget).toBe("16.2");

      // Round-trip through writeSync -> parseSync to guarantee valid pbxproj serialization
      const serialized = fixture.proj.writeSync();
      expect(serialized).not.toContain("= undefined;");
      expect(serialized).not.toContain("= ;");
      fs.writeFileSync(fixture.pbxPath, serialized, "utf8");
      const reparsed = xcode.project(fixture.pbxPath);
      reparsed.parseSync();

      const objects = reparsed.hash.project.objects;
      const nativeTargets = Object.entries(objects.PBXNativeTarget).filter(
        ([k]) => !k.endsWith("_comment"),
      ) as Array<[string, Record<string, any>]>;

      const extTargets = nativeTargets.filter(
        ([, t]) => String(t.name).replace(/^"|"$/g, "") === WIDGET_EXTENSION_NAME,
      );
      expect(extTargets).toHaveLength(1);
      const [extUuid, extTarget] = extTargets[0]!;
      expect(String(extTarget.productType).replace(/^"|"$/g, "")).toBe(
        "com.apple.product-type.app-extension",
      );

      // Verify extension target build configurations
      const extConfigList = objects.XCConfigurationList[extTarget.buildConfigurationList];
      expect(extConfigList.buildConfigurations).toHaveLength(2);
      for (const entry of extConfigList.buildConfigurations) {
        const cfg = objects.XCBuildConfiguration[entry.value];
        const settings = cfg.buildSettings;
        expect(String(settings.PRODUCT_BUNDLE_IDENTIFIER).replace(/^"|"$/g, "")).toBe(
          "ai.terminalx.mobile.TerminalXAgentActivityWidget",
        );
        expect(String(settings.IPHONEOS_DEPLOYMENT_TARGET)).toBe("16.2");
        expect(String(settings.SKIP_INSTALL)).toBe("YES");
        expect(String(settings.APPLICATION_EXTENSION_API_ONLY)).toBe("YES");
        expect(String(settings.INFOPLIST_FILE).replace(/^"|"$/g, "")).toBe(
          "TerminalXAgentActivityWidget/Info.plist",
        );
        expect(String(settings.DEVELOPMENT_TEAM).replace(/^"|"$/g, "")).toBe("TEAM987654");
        const conditions = String(settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS)
          .replace(/^"|"$/g, "")
          .split(/\s+/);
        expect(
          conditions.filter((flag) => flag === WIDGET_EXTENSION_COMPILATION_CONDITION),
        ).toHaveLength(1);
      }

      // Verify main app target NEVER receives TERMINALX_WIDGET_EXTENSION
      const mainTargets = nativeTargets.filter(
        ([, t]) => String(t.productType).replace(/^"|"$/g, "") === "com.apple.product-type.application",
      );
      expect(mainTargets).toHaveLength(1);
      const [, mainTarget] = mainTargets[0]!;
      const mainConfigList = objects.XCConfigurationList[mainTarget.buildConfigurationList];
      for (const entry of mainConfigList.buildConfigurations) {
        const settings = objects.XCBuildConfiguration[entry.value].buildSettings;
        expect(String(settings.SWIFT_ACTIVE_COMPILATION_CONDITIONS || "")).not.toContain(
          WIDGET_EXTENSION_COMPILATION_CONDITION,
        );
      }

      // Verify extension target Sources build phase compiles the 2 Swift files (no duplicates)
      const extSourcesEntry = extTarget.buildPhases.find(
        (bp: { value: string }) => objects.PBXSourcesBuildPhase[bp.value],
      );
      expect(extSourcesEntry).toBeDefined();
      const extSourcesFiles = objects.PBXSourcesBuildPhase[extSourcesEntry.value].files.map(
        (f: { value: string }) => {
          const bf = objects.PBXBuildFile[f.value];
          return String(objects.PBXFileReference[bf.fileRef].path).replace(/^"|"$/g, "");
        },
      );
      expect(extSourcesFiles.sort()).toEqual([...WIDGET_EXTENSION_SWIFT_FILES].sort());

      // Verify extension target Frameworks build phase links WidgetKit & SwiftUI (no duplicates)
      const extFrameworksEntry = extTarget.buildPhases.find(
        (bp: { value: string }) => objects.PBXFrameworksBuildPhase[bp.value],
      );
      expect(extFrameworksEntry).toBeDefined();
      const extFrameworks = objects.PBXFrameworksBuildPhase[extFrameworksEntry.value].files.map(
        (f: { value: string }) => {
          const bf = objects.PBXBuildFile[f.value];
          return String(objects.PBXFileReference[bf.fileRef].name).replace(/^"|"$/g, "");
        },
      );
      expect(extFrameworks.sort()).toEqual([...WIDGET_EXTENSION_FRAMEWORKS].sort());

      // Verify main target embeds `.appex` in `Embed Foundation Extensions` (exactly once)
      const embedEntries = mainTarget.buildPhases.filter((bp: { value: string; comment?: string }) => {
        const phase = objects.PBXCopyFilesBuildPhase?.[bp.value];
        return (
          phase &&
          (String(phase.name).replace(/^"|"$/g, "") === EMBED_EXTENSIONS_PHASE_NAME ||
            bp.comment === EMBED_EXTENSIONS_PHASE_NAME)
        );
      });
      expect(embedEntries).toHaveLength(1);
      const embedPhase = objects.PBXCopyFilesBuildPhase[embedEntries[0].value];
      expect(Number(embedPhase.dstSubfolderSpec)).toBe(13);
      expect(embedPhase.files).toHaveLength(1);
      const embeddedBf = objects.PBXBuildFile[embedPhase.files[0].value];
      expect(embeddedBf.fileRef).toBe(extTarget.productReference);
      expect(embeddedBf.settings?.ATTRIBUTES).toContain("RemoveHeadersOnCopy");

      // Verify main target depends on extension target (exactly once)
      const extDeps = mainTarget.dependencies.filter(
        (dep: { value: string }) => objects.PBXTargetDependency[dep.value]?.target === extUuid,
      );
      expect(extDeps).toHaveLength(1);

      // Verify widget PBXGroup exists once with all 3 files
      const widgetGroups = Object.entries(objects.PBXGroup)
        .filter(([k]) => !k.endsWith("_comment"))
        .filter(([, g]: [string, any]) => String(g.name || "").replace(/^"|"$/g, "") === WIDGET_EXTENSION_NAME);
      expect(widgetGroups).toHaveLength(1);
      const widgetGroupChildren = (widgetGroups[0]![1] as any).children.map((c: { comment: string }) => c.comment);
      expect(widgetGroupChildren.sort()).toEqual([
        "Info.plist",
        "LiveActivityAttributes.swift",
        "TerminalXAgentActivityWidget.swift",
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("preserves higher host deployment target (17.0) on the WidgetKit extension target", () => {
    const fixture = createFixturePbxproj({
      bundleId: "ai.terminalx.mobile.dev",
      deploymentTarget: "17.0",
      developmentTeam: "",
    });
    try {
      const result = applyWidgetExtensionXcodeProject(fixture.proj, {
        mainBundleId: "ai.terminalx.mobile.dev",
      });
      expect(result.deploymentTarget).toBe("17.0");
      expect(result.extensionBundleId).toBe("ai.terminalx.mobile.dev.TerminalXAgentActivityWidget");
    } finally {
      fixture.cleanup();
    }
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
    expect(accentColorForStatus("failed")).toBe("#ff7a7a");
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
      accentColorHex: "#ff7a7a",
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
      accentColorHex: "#ff7a7a",
      detail: "Linker failed",
    });
    expect(ended).toEqual([{ id: "act-err-1", policy: "default" }]);
    expect(controller.getActiveCount()).toBe(0);
  });

  it("maps failure events (setup_failed, failed, AUTOMATION_FAILED) to 'error' and success events to 'done'", async () => {
    // Session summary rowStatus failure vs tab completion
    expect(
      mapSessionSummaryToLiveState({
        id: "sess-setup-fail",
        title: "Setup failure",
        branch: "fix/setup",
        project: "terminalx",
        worktree: "/tmp/wt",
        modified: "2026-12-20T00:00:00Z",
        rowStatus: { tabs: [{ status: "idle", activity: "setup_failed" }] },
        tabs: [{ id: "t-1", harness: "claude", status: "idle" }],
      }),
    ).toBe("error");
    expect(
      mapSessionSummaryToLiveState({
        id: "sess-completed",
        title: "Success",
        branch: "fix/ok",
        project: "terminalx",
        worktree: "/tmp/wt",
        modified: "2026-12-20T00:00:00Z",
        tabs: [{ id: "t-1", harness: "claude", status: "completed" }],
      }),
    ).toBe("done");

    // Notification event kinds
    const base = { seq: 1, epoch: "ep-1", title: "Session", body: "Build exited 1", sessionId: "sess-fail" };
    expect(mapNotificationEventToLiveState({ ...base, kind: "failed" })).toBe("error");
    expect(mapNotificationEventToLiveState({ ...base, kind: AUTOMATION_FAILED })).toBe("error");
    expect(mapNotificationEventToLiveState({ ...base, kind: "finished" })).toBe("done");

    // Controller end-to-end: failed notification updates active activity to "failed"/"Failed" (never "completed"/"Done")
    const updated: Array<{ id: string; payload: Record<string, unknown> }> = [];
    const ended: Array<{ id: string; policy: string }> = [];
    const nativeMock: TxLiveActivitiesNativeModule = {
      areActivitiesEnabled: vi.fn(() => true),
      startActivity: vi.fn(async () => "act-fail-1"),
      updateActivity: vi.fn(async (id, payload) => {
        updated.push({ id, payload });
        return true;
      }),
      endActivity: vi.fn(async (id, policy) => {
        ended.push({ id, policy });
        return true;
      }),
      endAllActivities: vi.fn(async () => 0),
    };

    const controller = createLiveActivitiesController({
      nativeModule: nativeMock,
      loadSettings: async () => makeSettings({ lockScreen: { show: "everything", sound: true } }),
      now: () => 1_700_000_000_000,
    });

    await controller.syncSession({
      sessionId: "sess-fail",
      hostId: "host-1",
      hostName: "Studio",
      sessionTitle: "CI Check",
      state: "working",
      detail: "Running tests",
    });

    await controller.syncFromNotification("host-1", "Studio", {
      ...base,
      kind: "failed",
      sessionTitle: "CI Check",
      body: "Test suite failed",
    });

    expect(updated).toHaveLength(1);
    expect(updated[0]?.payload).toMatchObject({
      status: "failed",
      shortChip: "Failed",
      accentColorHex: "#ff7a7a",
      title: "CI Check · Turn failed",
      detail: "Test suite failed",
    });
    expect(ended).toEqual([{ id: "act-fail-1", policy: "default" }]);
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

    // A button that only opens the session must not say that it allows (it did, beside a command cut to two lines).
    expect(widgetSwift).not.toMatch(/"(Allow|Deny|Review & Allow)"/);
    expect(widgetSwift).toContain("context.isStale");

    // Android 16 promotion uses reflection + extras so older compileSdk builds stay green
    expect(kotlinModule).toContain("android.requestPromotedOngoing");
    expect(kotlinModule).toContain("android.shortCriticalText");
    expect(kotlinModule).toContain('getMethod(\n        "setRequestPromotedOngoing"');
    expect(kotlinModule).not.toContain("builder.setRequestPromotedOngoing(");
    expect(kotlinModule).not.toContain("builder.setShortCriticalText(");
  });
});
