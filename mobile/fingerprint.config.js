// @ts-check
/**
 * Expo Fingerprint configuration for OTA runtime-version safety.
 *
 * MIT License — Ported and adapted for TerminalX Mobile from Orca
 * (`stablyai/orca`, Copyright (c) 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md).
 *
 * Injects the app's major version (which Expo's default fingerprint ignores) so
 * OTA JavaScript bundles can never target an incompatible store binary, and
 * tracks local native modules & config plugins explicitly.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveAppMajorVersion(appJsonPath = path.join(__dirname, "app.json")) {
  const raw = fs.readFileSync(appJsonPath, "utf8");
  const parsed = JSON.parse(raw);
  const version = process.env.TERMINALX_MOBILE_VERSION ?? parsed?.expo?.version;
  const majorVersion = typeof version === "string" ? version.match(/^(\d+)\./)?.[1] : null;
  if (!majorVersion) {
    throw new Error("fingerprint.config.js could not read the app version from app.json");
  }
  return majorVersion;
}

const config = {
  nativeModuleSourceType: "files",
  extraSources: [
    {
      type: "contents",
      id: "appMajorVersion",
      contents: resolveAppMajorVersion(),
    },
    {
      type: "dir",
      filePath: "./modules",
      reasons: ["terminalxLocalModules"],
    },
    {
      type: "dir",
      filePath: "./plugins",
      reasons: ["terminalxConfigPlugins"],
    },
  ],
};

export default config;
