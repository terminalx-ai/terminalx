#!/usr/bin/env node
// Builds the development app for Android and runs it on the connected phone or emulator:
// `pnpm --dir mobile android`. The android/ project is generated from app.json each time
// (Expo prebuild) and never committed. The variable is set here rather than in package.json
// so the script runs the same from cmd.exe, PowerShell and a POSIX shell.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VALID_ABIS = new Set(["arm64-v8a", "armeabi-v7a", "x86_64", "x86"]);

/**
 * Resolve Expo's JS CLI entrypoint so we spawn Node directly with `shell: false`
 * on every platform (avoiding Windows `cmd.exe` quoting bugs and injection risks).
 */
export function resolveExpoCommand(
  mobileDir = mobile,
  platform = process.platform,
  { execPath = process.execPath, env = process.env } = {},
) {
  for (const dir of [mobileDir, path.resolve(mobileDir, "..")]) {
    const cli = path.join(dir, "node_modules", "expo", "bin", "cli");
    if (fs.existsSync(cli)) return { command: execPath, prefix: [cli] };
  }
  if (platform === "win32") {
    const npmExec = env.npm_execpath;
    if (npmExec && /\.(?:c|m)?js$/i.test(npmExec) && fs.existsSync(npmExec)) {
      return { command: execPath, prefix: [npmExec, "exec", "expo"] };
    }
    const npxCli = path.join(path.dirname(execPath), "node_modules", "npm", "bin", "npx-cli.js");
    if (fs.existsSync(npxCli)) {
      return { command: execPath, prefix: [npxCli, "expo"] };
    }
    throw new Error("android: Expo CLI not found in node_modules; run pnpm install first");
  }
  return { command: "npx", prefix: ["expo"] };
}

/**
 * Return the ABI of the sole online adb device when the caller did not pin architectures
 * or pick a specific device, so local native builds compile one ABI instead of all four.
 */
export function detectSingleDeviceAbi(extraArgs = [], env = process.env, run = spawnSync) {
  if (env.ORG_GRADLE_PROJECT_reactNativeArchitectures) return null;
  if (extraArgs.some((arg) => arg.includes("reactNativeArchitectures"))) return null;
  if (extraArgs.some((arg) => arg === "--device" || arg === "-d" || arg.startsWith("--device="))) return null;
  const devices = run("adb", ["devices"], { encoding: "utf8", timeout: 3000 });
  if (devices.error || devices.status !== 0) return null;
  const online = (devices.stdout || "")
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length >= 2 && parts[1] === "device")
    .map((parts) => parts[0]);
  if (online.length !== 1) return null;
  const prop = run("adb", ["-s", online[0], "shell", "getprop", "ro.product.cpu.abi"], {
    encoding: "utf8",
    timeout: 3000,
  });
  if (prop.error || prop.status !== 0) return null;
  const abi = (prop.stdout || "").trim();
  return VALID_ABIS.has(abi) ? abi : null;
}

export function isDirectRun(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(path.resolve(argv1)) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return path.resolve(argv1) === fileURLToPath(moduleUrl);
  }
}

function main() {
  const extraArgs = process.argv.slice(2);
  const env = { ...process.env, APP_VARIANT: "development" };
  const abi = detectSingleDeviceAbi(extraArgs, env);
  const runEnv = abi
    ? { ...env, ORG_GRADLE_PROJECT_reactNativeArchitectures: abi }
    : env;
  if (abi) {
    // Gradle's ORG_GRADLE_PROJECT_* env var overrides android/gradle.properties without
    // passing unknown -P flags to Expo CLI's argument parser.
    console.log(`android: targeting connected device ABI ${abi} (set ORG_GRADLE_PROJECT_reactNativeArchitectures to override)`);
  }
  const { command, prefix } = resolveExpoCommand();
  const steps = [
    { args: ["prebuild", "--platform", "android", "--no-clean"], stepEnv: env },
    { args: ["run:android", ...extraArgs], stepEnv: runEnv },
  ];
  for (const { args, stepEnv } of steps) {
    const result = spawnSync(command, [...prefix, ...args], {
      cwd: mobile,
      env: stepEnv,
      stdio: "inherit",
      shell: false,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
}

if (isDirectRun()) main();
