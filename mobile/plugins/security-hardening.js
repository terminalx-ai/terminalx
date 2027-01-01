import fs from "node:fs";
import path from "node:path";
import { CodeGenerator, withAndroidManifest, withAppBuildGradle, withDangerousMod, withInfoPlist } from "expo/config-plugins";

/** TerminalX's own servers, with their subdomains: never reached without TLS. */
export const CLEARTEXT_DENIED_DOMAINS = ["terminalx.ai"];

/**
 * Android network security configuration (S-46).
 *
 * A computer paired on the local network is reached at `ws://<its address>:<port>`, and outside macOS
 * that address is an IP, never a `.local` name. Android's configuration names domains only and cannot
 * hold an address range, so a rule that refuses cleartext by default leaves a phone no way to reach
 * such a computer. Cleartext is therefore permitted in general and refused for TerminalX's own
 * servers. Which hosts a `ws:` link may name is decided before the socket opens, by
 * `DirectEndpointUrlSchema` in `src/pairing/contracts.ts`: `localhost` and loopback, the private IPv4
 * ranges, link-local, the shared range a VPN such as Tailscale uses (100.64.0.0/10), IPv6 unique-local
 * and `.local` names, and nothing else. What travels over it is sealed end to end to the key pinned at
 * pairing.
 */
export const LAN_NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true" />
  <domain-config cleartextTrafficPermitted="false">
${CLEARTEXT_DENIED_DOMAINS.map((domain) => `    <domain includeSubdomains="true">${domain}</domain>`).join("\n")}
  </domain-config>
</network-security-config>
`;

/**
 * Strips `exp+*` development URL schemes from iOS `Info.plist` `CFBundleURLTypes`
 * so production builds never expose the Expo dev-client scheme (`exp+terminalx-mobile`, S-57).
 */
export function stripDevUrlSchemes(infoPlist) {
  const urlTypes = infoPlist?.CFBundleURLTypes;
  if (!Array.isArray(urlTypes)) return infoPlist;
  const filtered = urlTypes
    .map((entry) => {
      if (!entry || !Array.isArray(entry.CFBundleURLSchemes)) return entry;
      const schemes = entry.CFBundleURLSchemes.filter((scheme) => typeof scheme === "string" && !/^exp\+/i.test(scheme));
      return { ...entry, CFBundleURLSchemes: schemes };
    })
    .filter((entry) => !Array.isArray(entry?.CFBundleURLSchemes) || entry.CFBundleURLSchemes.length > 0);
  return { ...infoPlist, CFBundleURLTypes: filtered };
}

// The publisher sets APP_VARIANT at prebuild. Gradle can run later in a different shell.
function withApkSigningCheck(config) {
  const variant = process.env.APP_VARIANT ?? process.env.EAS_BUILD_PROFILE;
  const tag = "terminalx-production-apk";
  return withAppBuildGradle(config, (mod) => {
    const { contents: src, language } = mod.modResults;
    if (variant === "development" || variant === "preview") {
      mod.modResults.contents = CodeGenerator.removeContents({ src, tag }).contents;
    } else {
      if (language !== "groovy") throw new Error("The production APK check needs app/build.gradle in Groovy.");
      const file = path.join(mod.modRequest.projectRoot, "plugins", "production-apk.gradle");
      mod.modResults.contents = CodeGenerator.mergeContents({
        tag,
        src,
        newSrc: fs.readFileSync(file, "utf8").trim(),
        anchor: /^\s*apply plugin:\s*["']com\.android\.application["']/,
        offset: 1,
        comment: "//",
      }).contents;
    }
    return mod;
  });
}

/**
 * Writes `content` to `destPath` only when the file does not exist or its bytes differ,
 * preserving mtimes across repeated prebuilds so Gradle resource merging stays up to date.
 */
function writeFileIfChanged(destPath, content) {
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  try {
    if (fs.readFileSync(destPath).equals(next)) return false;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  fs.writeFileSync(destPath, next);
  return true;
}

/**
 * Applies Android network security (S-46), checks production APKs and strips
 * dev URL schemes from the production iOS Info.plist (S-57).
 */
export function withSecurityHardening(config, { isDevelopment = false } = {}) {
  let next = withAndroidManifest(config, (mod) => {
    const application = mod.modResults.manifest.application?.[0];
    if (application?.$) {
      // Says what the configuration's base rule says; Android reads the configuration, not this.
      application.$["android:usesCleartextTraffic"] = "true";
      application.$["android:networkSecurityConfig"] = "@xml/network_security_config";
    }
    return mod;
  });

  next = withDangerousMod(next, [
    "android",
    async (mod) => {
      const xmlDir = path.join(mod.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      writeFileIfChanged(path.join(xmlDir, "network_security_config.xml"), LAN_NETWORK_SECURITY_CONFIG_XML);
      return mod;
    },
  ]);

  if (!isDevelopment) {
    next = withInfoPlist(next, (mod) => {
      mod.modResults = stripDevUrlSchemes(mod.modResults);
      return mod;
    });
  }

  return withApkSigningCheck(next);
}
