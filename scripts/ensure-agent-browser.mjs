#!/usr/bin/env node
// Copy the agent-browser runtime for this machine (or --all platforms) out of
// the pinned npm package into src-tauri/binaries, where Tauri picks it up as
// the `agent-browser` sidecar. Run before `tauri dev` and `tauri build`; the
// copies are git-ignored. `cargo test` and `clippy` do not need it: build.rs
// writes a stand-in when nothing is there.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "src-tauri", "binaries");
const HASH_CHUNK_BYTES = 1024 * 1024;

// npm binary name → Rust target triple Tauri expects in the file name.
export const PLATFORMS = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
};

export function sha256File(filePath) {
  const hash = createHash("sha256");
  const fd = openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export function agentBrowserStampPath(outDir, triple, ext = "") {
  return join(outDir, `.agent-browser-${triple}${ext}.stamp.json`);
}

function writeStamp(stampPath, sourceStat, targetStat, digest) {
  if (!stampPath) return;
  const payload = {
    sourceSize: sourceStat.size,
    sourceMtimeMs: sourceStat.mtimeMs,
    targetSize: targetStat.size,
    targetMtimeMs: targetStat.mtimeMs,
    sha256: digest,
  };
  const staging = `${stampPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staging, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(staging, stampPath);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function isTargetFresh(source, target, stampPath) {
  if (!existsSync(target)) return false;
  const targetStat = statSync(target);
  const sourceStat = statSync(source);
  if (!target.endsWith(".exe") && process.platform !== "win32" && (targetStat.mode & 0o111) === 0) return false;
  if (targetStat.size !== sourceStat.size) return false;
  // Fast path: match the sidecar stamp against current source and target
  // metadata so unchanged runs skip hashing 10-30 MB without ever backdating
  // target's mtime (which would defeat Cargo's rerun-if-changed check).
  if (stampPath && existsSync(stampPath)) {
    try {
      const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
      if (
        stamp.sourceSize === sourceStat.size &&
        Math.abs(stamp.sourceMtimeMs - sourceStat.mtimeMs) < 0.01 &&
        stamp.targetSize === targetStat.size &&
        Math.abs(stamp.targetMtimeMs - targetStat.mtimeMs) < 0.01
      ) {
        return true;
      }
    } catch {
      // Fall through to content hash check on a corrupt stamp.
    }
  }
  const sourceDigest = sha256File(source);
  if (sha256File(target) !== sourceDigest) return false;
  writeStamp(stampPath, sourceStat, targetStat, sourceDigest);
  return true;
}

function hostKey() {
  const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : null;
  if (!arch) throw new Error(`unsupported architecture ${process.arch}`);
  return `${process.platform}-${arch}`;
}

export function syncAgentBrowser({ wanted, binDir, outDir = out, version = "unknown" }) {
  mkdirSync(outDir, { recursive: true });
  const results = [];
  for (const key of wanted) {
    const triple = PLATFORMS[key];
    if (!triple) throw new Error(`no agent-browser build for ${key}`);
    const ext = key.startsWith("win32") ? ".exe" : "";
    const source = join(binDir, `agent-browser-${key}${ext}`);
    const target = join(outDir, `agent-browser-${triple}${ext}`);
    const stampPath = agentBrowserStampPath(outDir, triple, ext);
    if (!existsSync(source)) throw new Error(`${source} is missing; run pnpm install`);
    const fresh = isTargetFresh(source, target, stampPath);
    if (!fresh) {
      const tmp = `${target}.tmp.${process.pid}`;
      try {
        const sourceStat = statSync(source);
        copyFileSync(source, tmp);
        if (!ext) chmodSync(tmp, 0o755);
        // Keep the fresh write mtime on target so Cargo's rerun-if-changed
        // detects upgrades and replacement of build.rs's shell stand-in.
        renameSync(tmp, target);
        writeStamp(stampPath, sourceStat, statSync(target), sha256File(target));
      } catch (err) {
        try { unlinkSync(tmp); } catch {}
        throw err;
      }
    }
    console.log(`agent-browser ${version} → ${target}${fresh ? " (up to date)" : ""}`);
    results.push({ key, source, target, fresh });
  }
  return results;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  const require = createRequire(import.meta.url);
  const pkg = require("agent-browser/package.json");
  const binDir = join(dirname(require.resolve("agent-browser/package.json")), "bin");
  const wanted = process.argv.includes("--all") ? Object.keys(PLATFORMS) : [hostKey()];
  syncAgentBrowser({ wanted, binDir, outDir: out, version: pkg.version });
}
