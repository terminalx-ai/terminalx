/**
 * Expo config plugin adopting the iOS 27 `UIScene` lifecycle (`EXExpoAppSceneDelegate`).
 *
 * MIT License — Ported and adapted for TerminalX Mobile from Orca
 * (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md).
 */
import { withAppDelegate, withInfoPlist } from "expo/config-plugins";

/**
 * Adds the `UIApplicationSceneManifest` configuration pointing UIKit at
 * `EXExpoAppSceneDelegate` so iOS 27+ launches cleanly under the scene lifecycle.
 */
export function applySceneManifest(infoPlist) {
  return {
    ...infoPlist,
    UIApplicationSceneManifest: {
      UIApplicationSupportsMultipleScenes: false,
      UISceneConfigurations: {
        UIWindowSceneSessionRoleApplication: [
          {
            UISceneConfigurationName: "Default Configuration",
            UISceneDelegateClassName: "EXExpoAppSceneDelegate",
          },
        ],
      },
    },
  };
}

/**
 * Patches a Swift `AppDelegate.swift` so `AppDelegate` conforms to
 * `ExpoReactNativeFactoryProvider` and lets `EXExpoAppSceneDelegate` own window
 * creation and `factory.startReactNative(...)`.
 */
export function patchAppDelegateForSceneLifecycle(source) {
  let next = source;
  const replace = (pattern, value) => {
    if (!pattern.test(next)) {
      throw new Error(`with-scene-lifecycle could not find ${pattern} in AppDelegate.swift`);
    }
    next = next.replace(pattern, value);
  };

  if (!next.includes("ExpoReactNativeFactoryProvider")) {
    replace(
      /class AppDelegate: ExpoAppDelegate \{/,
      "class AppDelegate: ExpoAppDelegate, ExpoReactNativeFactoryProvider {",
    );
  }

  // The scene delegate creates the window and starts React Native into it.
  if (next.includes("factory.startReactNative(")) {
    replace(
      /\n#if os\(iOS\) \|\| os\(tvOS\)\n\s*window = UIWindow\(frame: UIScreen\.main\.bounds\)\n\s*factory\.startReactNative\([\s\S]*?\)\n#endif\n/,
      "",
    );
  }

  return next;
}

/**
 * Configures iOS `Info.plist` and Swift `AppDelegate.swift` for iOS 27 scene lifecycle.
 */
export function withSceneLifecycle(config) {
  const withManifest = withInfoPlist(config, (mod) => {
    mod.modResults = applySceneManifest(mod.modResults);
    return mod;
  });

  return withAppDelegate(withManifest, (mod) => {
    if (mod.modResults.language !== "swift") {
      throw new Error("with-scene-lifecycle expects a Swift AppDelegate");
    }
    mod.modResults.contents = patchAppDelegateForSceneLifecycle(mod.modResults.contents);
    return mod;
  });
}

export default withSceneLifecycle;
