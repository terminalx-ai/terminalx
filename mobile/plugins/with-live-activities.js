/**
 * Expo config plugin for TerminalX Mobile Live Status:
 * - iOS ActivityKit Live Activities (`NSSupportsLiveActivities` &
 *   `NSSupportsLiveActivitiesFrequentUpdates` in `Info.plist`)
 * - Android 16 (API 36) Promoted Ongoing Live Updates (`POST_NOTIFICATIONS` &
 *   `POST_PROMOTED_NOTIFICATIONS` in `AndroidManifest.xml`, safely ignored on
 *   older Android API levels so older `compileSdk` / OS builds never break)
 * - Optional Android audio routing permission (`MODIFY_AUDIO_SETTINGS`) for
 *   hardware-AEC full-duplex voice mode when `expo-two-way-audio` is linked.
 *
 * MIT License — TerminalX Mobile.
 */
import { withAndroidManifest, withInfoPlist } from "expo/config-plugins";

/** Android notification permissions required for Android 13+ notifications and Android 16 Live Updates. */
export const ANDROID_LIVE_UPDATE_PERMISSIONS = [
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.POST_PROMOTED_NOTIFICATIONS",
];

/** Additional Android permission enabling hardware-AEC communication routing for full-duplex voice. */
export const ANDROID_TWO_WAY_AUDIO_PERMISSIONS = [
  "android.permission.MODIFY_AUDIO_SETTINGS",
];

/**
 * Enables iOS ActivityKit Live Activities and frequent lock-screen/Dynamic Island updates in `Info.plist`.
 */
export function applyLiveActivitiesInfoPlist(infoPlist = {}) {
  return {
    ...infoPlist,
    NSSupportsLiveActivities: true,
    NSSupportsLiveActivitiesFrequentUpdates: true,
  };
}

/**
 * Ensures `AndroidManifest.xml` declares `POST_NOTIFICATIONS` and
 * `POST_PROMOTED_NOTIFICATIONS` (plus `MODIFY_AUDIO_SETTINGS` when enabled)
 * without duplicating entries or breaking older Android API builds.
 */
export function applyLiveUpdatesAndroidManifest(manifest = {}, { includeTwoWayAudio = true } = {}) {
  const existing = Array.isArray(manifest["uses-permission"])
    ? [...manifest["uses-permission"]]
    : [];

  const declared = new Set(
    existing
      .map((entry) => entry?.$?.["android:name"])
      .filter((name) => typeof name === "string" && name.length > 0),
  );

  const requiredPermissions = includeTwoWayAudio
    ? [...ANDROID_LIVE_UPDATE_PERMISSIONS, ...ANDROID_TWO_WAY_AUDIO_PERMISSIONS]
    : [...ANDROID_LIVE_UPDATE_PERMISSIONS];

  for (const permission of requiredPermissions) {
    if (!declared.has(permission)) {
      existing.push({
        $: {
          "android:name": permission,
        },
      });
      declared.add(permission);
    }
  }

  return {
    ...manifest,
    "uses-permission": existing,
  };
}

/**
 * Configures iOS `Info.plist` for Live Activities and Android `AndroidManifest.xml`
 * for Android 16 Promoted Live Updates and full-duplex audio routing.
 */
export function withLiveActivities(config, options = {}) {
  const withIosLiveActivities = withInfoPlist(config, (mod) => {
    mod.modResults = applyLiveActivitiesInfoPlist(mod.modResults);
    return mod;
  });

  return withAndroidManifest(withIosLiveActivities, (mod) => {
    mod.modResults.manifest = applyLiveUpdatesAndroidManifest(mod.modResults.manifest, options);
    return mod;
  });
}

export default withLiveActivities;
