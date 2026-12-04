// @vitest-environment node
/**
 * Mechanically verifies that every Tauri command invoked from non-test frontend
 * source (`invoke("cmd", ...)`) is registered in `tauri::generate_handler![...]`
 * inside `src-tauri/src/lib.rs`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseRegisteredHandlers(libSource) {
  const marker = "tauri::generate_handler![";
  const idx = libSource.indexOf(marker);
  if (idx === -1) throw new Error("tauri::generate_handler![ not found in src-tauri/src/lib.rs");
  let depth = 1;
  let i = idx + marker.length;
  while (i < libSource.length && depth > 0) {
    if (libSource[i] === "[") depth++;
    else if (libSource[i] === "]") depth--;
    i++;
  }
  const block = libSource.slice(idx + marker.length, i - 1);
  const handlers = new Set();
  for (const rawLine of block.split("\n")) {
    const line = rawLine.replace(/\/\/.*/, "").trim();
    if (!line || line.startsWith("#[")) continue;
    for (const part of line.split(",")) {
      const cleaned = part.trim();
      if (cleaned) handlers.add(cleaned.split("::").pop());
    }
  }
  return handlers;
}

function collectSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !entry.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

describe("Tauri command invoke() ↔ generate_handler![] contract", () => {
  it("registers every command invoked from non-test src/ in src-tauri/src/lib.rs", () => {
    const libSource = readFileSync(resolve(root, "src-tauri/src/lib.rs"), "utf8");
    const handlers = parseRegisteredHandlers(libSource);
    expect(handlers.size).toBeGreaterThan(100);

    const missing = [];
    const invokeRe = /\binvoke(?:<[^>\n]*>)?\(\s*["']([a-z0-9_]+)["']/g;
    for (const file of collectSourceFiles(resolve(root, "src"))) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(invokeRe)) {
        const cmd = match[1];
        if (!handlers.has(cmd)) {
          missing.push(`${relative(root, file)}: invoke("${cmd}")`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
