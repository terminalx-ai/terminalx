import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import resolveAppConfig from "../../app.config.js";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const template = 'apply plugin: "com.android.application"\nandroid { }\n';

type GradleMod = (input: unknown) => Promise<{ modResults: { contents: string } }>;

async function prebuild(contents = template, language = "groovy") {
  const config = resolveAppConfig({ config: { name: "TerminalX", slug: "terminalx-mobile" } });
  const mod = (config as { mods?: { android?: { appBuildGradle?: GradleMod } } }).mods?.android?.appBuildGradle;
  if (!mod) return contents;
  const { modResults } = await mod({
    modRequest: { projectRoot, platformProjectRoot: path.join(projectRoot, "android") },
    modResults: { contents, language },
  });
  return modResults.contents;
}

afterEach(() => vi.unstubAllEnvs());

it("preserves one production signing check across repeated Android prebuilds", async () => {
  vi.stubEnv("APP_VARIANT", "production");
  const first = await prebuild();
  expect(first).toContain("TERMINALX_ANDROID_APK_CERT_SHA256");
  expect(await prebuild(first)).toBe(first);
});

it("guards release APKs by default and removes the check for explicit test builds", async () => {
  vi.stubEnv("APP_VARIANT", undefined);
  vi.stubEnv("EAS_BUILD_PROFILE", undefined);
  const production = await prebuild();
  expect(production).toContain("TERMINALX_ANDROID_APK_CERT_SHA256");
  vi.stubEnv("EAS_BUILD_PROFILE", "preview");
  expect(await prebuild(production)).toBe(template);
  vi.stubEnv("APP_VARIANT", "production");
  expect(await prebuild()).toBe(production);
  for (const variant of ["development", "preview"]) {
    vi.stubEnv("APP_VARIANT", variant);
    expect(await prebuild(production)).toBe(template);
  }
});

it("stops production prebuild if the template no longer supports the signing check", async () => {
  vi.stubEnv("APP_VARIANT", "production");
  await expect(prebuild(template, "kotlin")).rejects.toThrow(/Groovy/);
  await expect(prebuild("android {}")).rejects.toThrow();
});
