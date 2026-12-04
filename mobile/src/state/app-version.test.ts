import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ OS: "ios" }));
const constants = vi.hoisted(() => ({ expoConfig: undefined as unknown }));
vi.mock("react-native", () => ({ Platform: platform }));
vi.mock("expo-constants", () => ({ default: constants }));

import { appVersion } from "./app-version";

const appJson = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../app.json"), "utf8")) as {
  expo: { version: string; ios: { buildNumber: string }; android: { versionCode: number } };
};

// Every store build raises both numbers together: Play refuses a versionCode it has seen,
// and a support report should name the same build on either phone.
describe("app version", () => {
  it("keeps the Android versionCode equal to the iOS build number", () => {
    expect(String(appJson.expo.android.versionCode)).toBe(appJson.expo.ios.buildNumber);
  });

  it("shows the same version and build on iOS and Android", () => {
    constants.expoConfig = appJson.expo;
    const shown = (["ios", "android"] as const).map((os) => { platform.OS = os; return appVersion(); });
    expect(shown).toEqual([`${appJson.expo.version} (${appJson.expo.ios.buildNumber})`, `${appJson.expo.version} (${appJson.expo.ios.buildNumber})`]);
  });
});
