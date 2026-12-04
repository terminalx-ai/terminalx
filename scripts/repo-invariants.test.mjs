// @vitest-environment node
/**
 * Mechanically enforces repository-wide invariants previously maintained only
 * as prose in docs/RELEASING.md and docs/CONFIRMATIONS.md.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");

function collectSrcFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSrcFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

describe("repository code invariants", () => {
  it("keeps package.json, src-tauri/Cargo.toml, and src-tauri/tauri.conf.json versions identical", () => {
    const pkg = JSON.parse(read("package.json")).version;
    const tauri = JSON.parse(read("src-tauri/tauri.conf.json")).version;
    const cargoMatch = read("src-tauri/Cargo.toml").match(/^version\s*=\s*"([^"]+)"/m);
    expect(cargoMatch).not.toBeNull();
    const cargo = cargoMatch[1];
    expect({ pkg, tauri, cargo }).toEqual({ pkg, tauri: pkg, cargo: pkg });
  });

  it("forbids raw window.alert/prompt/confirm in non-test webview code (use in-app ConfirmDialog)", () => {
    // Scoped fallback when terminalLinks is called without an injected confirmation callback.
    const ALLOWED = new Set(["src/lib/terminalLinks.ts"]);
    const forbiddenRe = /\bwindow\.(alert|prompt|confirm)\s*\(/g;
    const violations = [];
    for (const file of collectSrcFiles(resolve(root, "src"))) {
      const rel = relative(root, file).replace(/\\/g, "/");
      if (ALLOWED.has(rel)) continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(forbiddenRe)) {
        violations.push(`${rel}: ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids dead agent checkpoint scratchpads and keeps CONTRIBUTING.md minimal with valid paths", () => {
    expect(existsSync(resolve(root, "coord"))).toBe(false);

    const docsDir = resolve(root, "docs");
    const forbiddenDocs = [];
    for (const entry of readdirSync(docsDir)) {
      if (/^(PHASE2-|PRO-)/.test(entry) || entry.endsWith("-STEP1-PR.md") || entry.endsWith("-EVIDENCE.md")) {
        forbiddenDocs.push(`docs/${entry}`);
      }
      const full = join(docsDir, entry);
      if (statSync(full).isFile() && entry.endsWith(".md")) {
        const text = readFileSync(full, "utf8");
        if (/\bALL UNRUN\b/.test(text)) {
          forbiddenDocs.push(`docs/${entry} (contains ALL UNRUN checkpoint prose)`);
        }
      }
    }
    expect(forbiddenDocs).toEqual([]);

    const contributing = read("CONTRIBUTING.md");
    expect(Buffer.byteLength(contributing, "utf8")).toBeLessThanOrEqual(2048);

    const missingRefs = [];
    for (const match of contributing.matchAll(/(?:`|\()((?:src|src-tauri|scripts|docs|infra|packages|skills|skill-guides|schemas)\/[A-Za-z0-9_./-]+)(?:`|\))/g)) {
      const ref = match[1].replace(/\/$/, "");
      if (!existsSync(resolve(root, ref))) {
        missingRefs.push(ref);
      }
    }
    expect(missingRefs).toEqual([]);
  });
});
