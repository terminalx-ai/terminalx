// Run with tsx from mobile/. This builds a tiny Android app with disposable keys.
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import resolveAppConfig from "../app.config.js";

const mobile = fileURLToPath(new URL("..", import.meta.url));
const gradle = path.resolve(process.argv[2] ?? path.join(mobile, "android", "gradlew"));
const rn = createRequire(import.meta.resolve("react-native/package.json"));
const plugin = path.dirname(rn.resolve("@react-native/gradle-plugin/package.json"));
const versions = fs.readFileSync(path.join(plugin, "gradle/libs.versions.toml"), "utf8");
const agp = versions.match(/^agp = "([\d.]+)"/m)?.[1];
assert(agp, "Cannot find the Android Gradle plugin version in React Native's version catalog");
const cachedGradle = process.env.GRADLE_USER_HOME ?? path.join(os.homedir(), ".gradle");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "terminalx-apk-"));
const write = (name, text) => fs.writeFileSync(path.join(root, name), text, { mode: 0o600 });
const pin = "TERMINALX_ANDROID_APK_CERT_SHA256";
const env = {
  PATH: process.env.PATH,
  HOME: root,
  ANDROID_HOME: process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT,
  GRADLE_USER_HOME: path.join(root, ".gradle-home"),
  ANDROID_USER_HOME: path.join(root, ".android"),
  GRADLE_RO_DEP_CACHE: process.env.GRADLE_RO_DEP_CACHE ?? path.join(cachedGradle, "caches"),
  JAVA_HOME: process.env.JAVA_HOME,
  FIXTURE_PASSWORD: randomBytes(24).toString("hex"),
};

function signAs(commonName) {
  const store = path.join(root, commonName + ".p12");
  const options = ["-keystore", store, "-alias", "fixture", "-storepass:env", "FIXTURE_PASSWORD"];
  execFileSync("keytool", ["-genkeypair", "-keyalg", "RSA", "-dname", "CN=" + commonName, ...options], { env });
  const certificate = execFileSync("keytool", ["-exportcert", ...options], { env });
  write("gradle.properties", [
    "android.injected.signing.store.file=" + store,
    "android.injected.signing.store.password=" + env.FIXTURE_PASSWORD,
    "android.injected.signing.key.alias=fixture",
    "android.injected.signing.key.password=" + env.FIXTURE_PASSWORD,
  ].join("\n"));
  return createHash("sha256").update(certificate).digest("hex");
}

let daemonStarted = false;

function assemble(expected, rejection) {
  // Reuse one isolated daemon inside the temporary GRADLE_USER_HOME across all five
  // runs instead of booting five cold JVMs and AGP instances; finally stops it cleanly.
  daemonStarted = true;
  const runEnv = expected === undefined ? env : { ...env, [pin]: expected };
  const run = spawnSync(gradle, ["--offline", "--daemon", "--max-workers=2", "--quiet", "assembleRelease"], {
    cwd: root, env: runEnv, encoding: "utf8",
  });
  if (run.error) throw run.error;
  if (rejection) {
    assert.notEqual(run.status, 0, "An untrusted APK passed assembleRelease");
    assert.match(run.stderr, rejection);
  } else {
    assert.equal(run.status, 0, run.stderr);
  }
}

try {
  process.env.APP_VARIANT = "production";
  const config = resolveAppConfig({ config: { name: "Fixture", slug: "fixture" } });
  const contents = [
    "buildscript { repositories { google(); mavenCentral() }; dependencies { classpath 'com.android.tools.build:gradle:" + agp + "' } }",
    'apply plugin: "com.android.application"',
    "repositories { google(); mavenCentral() }",
    "android { namespace = 'example.fixture'; compileSdk = 36; defaultConfig { minSdk = 24 } }",
  ].join("\n");
  const result = await config.mods.android.appBuildGradle({
    modRequest: { projectRoot: mobile }, modResults: { language: "groovy", contents },
  });
  write("settings.gradle", "rootProject.name = 'app'\n");
  write("build.gradle", result.modResults.contents);
  fs.mkdirSync(path.join(root, "src/main"), { recursive: true });
  write("src/main/AndroidManifest.xml", "<manifest><application /></manifest>\n");
  const debug = signAs("Android Debug");
  assemble(debug, /Android Debug cannot sign/);
  const release = signAs("Fixture Release");
  assemble(release.toUpperCase());
  // Reuse the signed output. Changing or dropping the pin must still fail on a warm build.
  assemble(undefined, /TERMINALX_ANDROID_APK_CERT_SHA256/);
  assemble("invalid", /TERMINALX_ANDROID_APK_CERT_SHA256/);
  assemble(debug, /does not match/);
  console.log("Only the pinned release signer passed assembleRelease.");
} finally {
  try {
    if (daemonStarted) {
      spawnSync(gradle, ["--stop"], { cwd: root, env, stdio: "ignore" });
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}
