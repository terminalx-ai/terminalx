import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  EMBED_EXTENSIONS_PHASE_NAME,
  KEYCHAIN_GROUP_INFO_KEY,
  NSE_EXTENSION_NAME,
  NSE_SWIFT_FILES,
  applyNseXcodeProject,
  buildKeychainAccessGroup,
  buildNseEntitlementsPlist,
  buildNseInfoPlist,
  materializeNseFiles,
} from "../../plugins/with-notification-service-extension.js";
import { applyWidgetExtensionXcodeProject } from "../../plugins/with-live-activities.js";
import { getOrCreatePushPublicKey, syncPushLockScreenShow, type TxPushCryptoNativeModule } from "../../modules/tx-push-crypto";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const xcode = require(
  require.resolve("xcode", {
    paths: [mobileRoot, path.dirname(require.resolve("expo/config-plugins"))],
  }),
);

function createFixturePbxproj({
  bundleId = "com.terminalx.next.mobile",
  deploymentTarget = "16.4",
  developmentTeam = "H95S4NW26R",
} = {}) {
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
\t\t\t};
\t\t\tbuildConfigurationList = 83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "TerminalX" */;
\t\t\tcompatibilityVersion = "Xcode 3.2";
\t\t\tmainGroup = 83CBB9F61A601CBA00E9B192;
\t\t\tproductRefGroup = 83CBBA001A601CBA00E9B192 /* Products */;
\t\t\tprojectDirPath = "";
\t\t\tprojectRoot = "";
\t\t\ttargets = (
\t\t\t\t13B07F861A680F5B00A75B9A /* TerminalX */,
\t\t\t);
\t\t};
/* End PBXProject section */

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
\t\t\t\tDEVELOPMENT_TEAM = ${developmentTeam};
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${deploymentTarget};
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${bundleId};
\t\t\t\tSWIFT_VERSION = 5.9;
\t\t\t};
\t\t\tname = Debug;
\t\t};
\t\t13B07F951A680F5B00A75B9A /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tDEVELOPMENT_TEAM = ${developmentTeam};
\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = ${deploymentTarget};
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = ${bundleId};
\t\t\t\tSWIFT_VERSION = 5.9;
\t\t\t};
\t\t\tname = Release;
\t\t};
\t\t83CBBA201A601CBA00E9B192 /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t};
\t\t\tname = Debug;
\t\t};
\t\t83CBBA211A601CBA00E9B192 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tx-nse-test-"));
  const pbxPath = path.join(tmpDir, "project.pbxproj");
  fs.writeFileSync(pbxPath, pbxText, "utf8");
  const proj = xcode.project(pbxPath);
  proj.parseSync();
  return { proj, tmpDir };
}

describe("with-notification-service-extension", () => {
  it("generates Info.plist, entitlements, and copies Swift sources cleanly", () => {
    const group = buildKeychainAccessGroup("com.terminalx.next.mobile");
    expect(group).toBe("$(AppIdentifierPrefix)com.terminalx.next.mobile");

    const info = buildNseInfoPlist({ keychainAccessGroup: group });
    expect(info).toContain("com.apple.usernotifications.service");
    expect(info).toContain("$(PRODUCT_MODULE_NAME).NotificationService");
    expect(info).toContain(KEYCHAIN_GROUP_INFO_KEY);
    expect(info).toContain(group);

    const ent = buildNseEntitlementsPlist(group);
    expect(ent).toContain("keychain-access-groups");
    expect(ent).toContain(group);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tx-nse-files-"));
    try {
      materializeNseFiles({
        platformProjectRoot: tmpRoot,
        mainBundleId: "com.terminalx.next.mobile",
      });
      const extDir = path.join(tmpRoot, NSE_EXTENSION_NAME);
      expect(fs.existsSync(path.join(extDir, "Info.plist"))).toBe(true);
      expect(fs.existsSync(path.join(extDir, `${NSE_EXTENSION_NAME}.entitlements`))).toBe(true);
      for (const swiftFile of NSE_SWIFT_FILES) {
        expect(fs.existsSync(path.join(extDir, swiftFile))).toBe(true);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("coexists idempotently with TerminalXAgentActivityWidget in Embed Foundation Extensions", () => {
    const { proj, tmpDir } = createFixturePbxproj();
    try {
      applyWidgetExtensionXcodeProject(proj, {
        mainBundleId: "com.terminalx.next.mobile",
        marketingVersion: "0.1.11",
        currentProjectVersion: "15",
      });
      const first = applyNseXcodeProject(proj, {
        mainBundleId: "com.terminalx.next.mobile",
        marketingVersion: "0.1.11",
        currentProjectVersion: "15",
      });
      const second = applyNseXcodeProject(proj, {
        mainBundleId: "com.terminalx.next.mobile",
        marketingVersion: "0.1.11",
        currentProjectVersion: "15",
      });

      expect(first.extensionBundleId).toBe("com.terminalx.next.mobile.NotificationService");
      expect(second.extensionTargetUuid).toBe(first.extensionTargetUuid);

      const copyPhases = Object.entries(proj.hash.project.objects.PBXCopyFilesBuildPhase || {}).filter(
        ([key]) => !key.endsWith("_comment"),
      );
      expect(copyPhases).toHaveLength(1);
      const [, embedPhase] = copyPhases[0] as [string, { name: string; files: unknown[] }];
      expect(embedPhase.name).toContain(EMBED_EXTENSIONS_PHASE_NAME);
      expect(embedPhase.files).toHaveLength(2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes safe no-op and native delegation for TxPushCrypto", async () => {
    expect(await getOrCreatePushPublicKey(null)).toBeNull();
    expect(await syncPushLockScreenShow("everything", null)).toBe(false);

    const mockNative: TxPushCryptoNativeModule = {
      getOrCreatePublicKey: vi.fn(async () => "  mockBase64Key==  "),
      syncLockScreenShow: vi.fn(async () => true),
    };
    expect(await getOrCreatePushPublicKey(mockNative)).toBe("mockBase64Key==");
    expect(await syncPushLockScreenShow("everything", mockNative)).toBe(true);
  });
});
