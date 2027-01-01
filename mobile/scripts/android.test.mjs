import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { detectSingleDeviceAbi, isDirectRun, resolveExpoCommand } from "./android.mjs";

test("resolveExpoCommand invokes Node directly on Expo CLI entrypoint without Windows cmd.exe wrappers", () => {
  const root = mkdtempSync(path.join(tmpdir(), "android script & spaces "));
  try {
    const mobileDir = path.join(root, "mobile");
    const expoCli = path.join(mobileDir, "node_modules", "expo", "bin", "cli");
    mkdirSync(path.dirname(expoCli), { recursive: true });
    writeFileSync(expoCli, "#!/usr/bin/env node\n");

    for (const platform of ["win32", "darwin", "linux"]) {
      const resolved = resolveExpoCommand(mobileDir, platform, { execPath: "/custom/node" });
      assert.deepEqual(resolved, { command: "/custom/node", prefix: [expoCli] });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveExpoCommand falls back to Node JS runner on Windows without shell:true or fails explicitly", () => {
  const root = mkdtempSync(path.join(tmpdir(), "android-fallback-"));
  try {
    const mobileDir = path.join(root, "mobile");
    mkdirSync(mobileDir, { recursive: true });
    const fakeNodeDir = path.join(root, "node-dist");
    const fakeNode = path.join(fakeNodeDir, "node.exe");
    const fakePnpm = path.join(root, "pnpm.cjs");
    const fakeNpx = path.join(fakeNodeDir, "node_modules", "npm", "bin", "npx-cli.js");
    mkdirSync(path.dirname(fakeNpx), { recursive: true });
    writeFileSync(fakePnpm, "");
    writeFileSync(fakeNpx, "");

    assert.deepEqual(
      resolveExpoCommand(mobileDir, "win32", { execPath: fakeNode, env: { npm_execpath: fakePnpm } }),
      { command: fakeNode, prefix: [fakePnpm, "exec", "expo"] },
    );
    assert.deepEqual(
      resolveExpoCommand(mobileDir, "win32", { execPath: fakeNode, env: {} }),
      { command: fakeNode, prefix: [fakeNpx, "expo"] },
    );
    assert.throws(
      () => resolveExpoCommand(mobileDir, "win32", { execPath: path.join(root, "missing", "node.exe"), env: {} }),
      /Expo CLI not found/,
    );
    assert.deepEqual(resolveExpoCommand(mobileDir, "linux", { execPath: "/usr/bin/node", env: {} }), {
      command: "npx",
      prefix: ["expo"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("isDirectRun uses process.argv[1] compatibility guard instead of Node 24.2-only import.meta.main", () => {
  const scriptPath = fileURLToPath(new URL("./android.mjs", import.meta.url));
  assert.equal(isDirectRun(scriptPath, new URL("./android.mjs", import.meta.url).href), true);
  assert.equal(isDirectRun(fileURLToPath(import.meta.url), new URL("./android.mjs", import.meta.url).href), false);
  assert.equal(isDirectRun(undefined, new URL("./android.mjs", import.meta.url).href), false);
});

test("detectSingleDeviceAbi returns sole device ABI and respects explicit overrides", () => {
  const fakeRun = (cmd, args) => {
    assert.equal(cmd, "adb");
    if (args[0] === "devices") {
      return { status: 0, stdout: "List of devices attached\nemulator-5554\tdevice\n" };
    }
    return { status: 0, stdout: "arm64-v8a\n" };
  };
  assert.equal(detectSingleDeviceAbi([], {}, fakeRun), "arm64-v8a");
  assert.equal(detectSingleDeviceAbi(["--device", "foo"], {}, fakeRun), null);
  assert.equal(detectSingleDeviceAbi([], { ORG_GRADLE_PROJECT_reactNativeArchitectures: "x86_64" }, fakeRun), null);
});
