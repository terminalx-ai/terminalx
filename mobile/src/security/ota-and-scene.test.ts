import { describe, expect, it } from "vitest";
import { applySceneManifest, patchAppDelegateForSceneLifecycle } from "../../plugins/with-scene-lifecycle.js";
import fingerprintConfig, { resolveAppMajorVersion } from "../../fingerprint.config.js";
import { buildOtaConfig } from "../../app.config.js";

describe("iOS 27 scene lifecycle plugin & OTA fingerprint config", () => {
  it("adds EXExpoAppSceneDelegate manifest to Info.plist", () => {
    const next = applySceneManifest({ CFBundleName: "TerminalX" });
    expect(next.CFBundleName).toBe("TerminalX");
    expect(next.UIApplicationSceneManifest).toEqual({
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: "Default Configuration",
            UISceneDelegateClassName: "EXExpoAppSceneDelegate",
          },
        ],
      },
    });
  });

  it("patches Swift AppDelegate to conform to ExpoReactNativeFactoryProvider and strip window bootstrap", () => {
    const sample = `
class AppDelegate: ExpoAppDelegate {
  func application() -> Bool {
#if os(iOS) || os(tvOS)
    window = UIWindow(frame: UIScreen.main.bounds)
    factory.startReactNative(withModuleName: "main", in: window)
#endif
    return true
  }
}
`;
    const patched = patchAppDelegateForSceneLifecycle(sample);
    expect(patched).toContain("class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {");
    expect(patched).not.toContain("factory.startReactNative(");
    // Idempotent on second run
    expect(patchAppDelegateForSceneLifecycle(patched)).toBe(patched);
  });

  it("extracts major app version and includes local modules/plugins in fingerprint.config.js", () => {
    expect(resolveAppMajorVersion()).toMatch(/^\d+$/);
    expect(fingerprintConfig.nativeModuleSourceType).toBe("files");
    expect(fingerprintConfig.extraSources.some((src) => src.id === "appMajorVersion")).toBe(true);
    expect(fingerprintConfig.extraSources.some((src) => src.filePath === "./modules")).toBe(true);
    expect(fingerprintConfig.extraSources.some((src) => src.filePath === "./plugins")).toBe(true);
  });

  it("configures fingerprint runtimeVersion and enabled updates for preview/production, appVersion for dev", () => {
    expect(buildOtaConfig({ isDevelopment: true })).toEqual({
      runtimeVersion: { policy: "appVersion" },
      updates: {
        enabled: false,
        checkAutomatically: "ON_LOAD",
        fallbackToCacheTimeout: 0,
      },
    });

    expect(buildOtaConfig({ isDevelopment: false, updatesUrl: "https://u.expo.dev/test" })).toEqual({
      runtimeVersion: { policy: "fingerprint" },
      updates: {
        enabled: true,
        checkAutomatically: "ON_LOAD",
        fallbackToCacheTimeout: 0,
        url: "https://u.expo.dev/test",
      },
    });
  });
});
