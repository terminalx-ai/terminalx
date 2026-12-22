import { withEntitlementsPlist } from "expo/config-plugins";
import { withLiveActivities } from "./plugins/with-live-activities.js";
import { withNotificationServiceExtension } from "./plugins/with-notification-service-extension.js";
import { withSecurityHardening } from "./plugins/security-hardening.js";
import { withSceneLifecycle } from "./plugins/with-scene-lifecycle.js";

/**
 * Builds the `expo-updates` OTA and `runtimeVersion` configuration:
 * - Development builds pin `appVersion` so dev-client builds avoid fingerprint churn.
 * - Preview/production builds use Expo `fingerprint` (backed by `fingerprint.config.js`)
 *   so OTA updates only land on natives with an exact native ABI match.
 */
export function buildOtaConfig({ isDevelopment = false, updatesUrl = process.env.TERMINALX_UPDATES_URL } = {}) {
  return {
    runtimeVersion: {
      policy: isDevelopment ? "appVersion" : "fingerprint",
    },
    updates: {
      enabled: !isDevelopment,
      checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0,
      ...(updatesUrl ? { url: updatesUrl } : {}),
    },
  };
}

// Keep static settings in app.json; only development builds carry the D badge.
//
// TERMINALX_PERSONAL_TEAM_BUNDLE_ID: a development build signed with a free
// personal Apple team, which cannot sign push notifications or the shared
// bundle id, goes under this bundle id and without the push entitlement.
// Push notifications do not reach such a build. Unset, nothing changes.
export default ({ config }) => {
  const isDevelopment = process.env.APP_VARIANT === "development";
  const withOta = {
    ...config,
    ...buildOtaConfig({ isDevelopment }),
  };
  const withScene = withSceneLifecycle(withOta);
  const withLive = withLiveActivities(withScene);
  const personal = isDevelopment ? process.env.TERMINALX_PERSONAL_TEAM_BUNDLE_ID : undefined;
  const withNse = personal ? withLive : withNotificationServiceExtension(withLive);
  const hardened = withSecurityHardening(withNse, { isDevelopment });
  // Explicitly align iOS APNs entitlement (`aps-environment`) and runtime
  // `extra.apnsEnvironment` with the build variant (`development` vs
  // `production`) so prebuilds, local archives, and push registration match.
  const withApns = withEntitlementsPlist(
    {
      ...hardened,
      extra: {
        ...hardened.extra,
        apnsEnvironment: isDevelopment ? "sandbox" : "production",
      },
    },
    (mod) => {
      mod.modResults["aps-environment"] = isDevelopment ? "development" : "production";
      return mod;
    },
  );
  if (!isDevelopment) return withApns;
  const development = {
    ...withApns,
    icon: "./assets/icon-dev.png",
    android: {
      ...withApns.android,
      adaptiveIcon: {
        // The themed icon keeps the plain glyph: Android draws only its shape, so the badge would be a blank disc.
        ...withApns.android?.adaptiveIcon,
        foregroundImage: "./assets/adaptive-icon-dev.png",
      },
    },
  };
  if (!personal) return development;
  return withEntitlementsPlist({ ...development, ios: { ...development.ios, bundleIdentifier: personal } }, (mod) => {
    delete mod.modResults["aps-environment"];
    return mod;
  });
};
