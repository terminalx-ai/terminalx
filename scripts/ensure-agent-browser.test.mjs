import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { agentBrowserStampPath, isTargetFresh, PLATFORMS, syncAgentBrowser } from "./ensure-agent-browser.mjs";

test("syncAgentBrowser never backdates target mtime when replacing a stub or upgrading from an old npm tarball", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ensure-agent-browser-test-"));
  try {
    const binDir = path.join(dir, "npm-bin");
    const outDir = path.join(dir, "binaries");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });

    const key = "darwin-arm64";
    const triple = PLATFORMS[key];
    const source = path.join(binDir, `agent-browser-${key}`);
    const target = path.join(outDir, `agent-browser-${triple}`);
    const stamp = agentBrowserStampPath(outDir, triple);

    // Pre-existing build.rs shell stub with a recent mtime.
    writeFileSync(target, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const stubMtime = statSync(target).mtimeMs;

    // Real npm binary carrying an old tarball timestamp (2020-01-01).
    writeFileSync(source, "real-agent-browser-v1-payload");
    const oldDate = new Date("2020-01-01T00:00:00.000Z");
    utimesSync(source, oldDate, oldDate);

    const beforeSync = Date.now() - 1000;
    const [first] = syncAgentBrowser({ wanted: [key], binDir, outDir, version: "1.0.0" });
    assert.equal(first.fresh, false);
    const copiedMtime = statSync(target).mtimeMs;
    assert.ok(
      copiedMtime >= beforeSync && copiedMtime >= stubMtime - 5,
      `target mtime (${copiedMtime}) must stay fresh instead of being backdated to npm source (${oldDate.getTime()})`,
    );
    assert.equal(isTargetFresh(source, target, stamp), true);

    // Second run hits the sidecar stamp fast-path without rewriting target.
    const [second] = syncAgentBrowser({ wanted: [key], binDir, outDir, version: "1.0.0" });
    assert.equal(second.fresh, true);
    assert.equal(statSync(target).mtimeMs, copiedMtime);

    // Upgrading to a new binary that also carries an older npm mtime still updates target with a fresh mtime.
    writeFileSync(source, "real-agent-browser-v2-payload");
    const olderDate = new Date("2019-06-01T00:00:00.000Z");
    utimesSync(source, olderDate, olderDate);
    assert.equal(isTargetFresh(source, target, stamp), false);
    const [third] = syncAgentBrowser({ wanted: [key], binDir, outDir, version: "2.0.0" });
    assert.equal(third.fresh, false);
    assert.ok(statSync(target).mtimeMs >= beforeSync);

    // Dropping executable bit invalidates freshness on Unix.
    if (process.platform !== "win32") {
      chmodSync(target, 0o644);
      assert.equal(isTargetFresh(source, target, stamp), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
