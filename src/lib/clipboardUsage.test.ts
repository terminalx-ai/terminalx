import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every copy goes through copyText (lib/clipboard.ts): WebKit refuses the
 * webview's own clipboard write when it does not count the click as a gesture,
 * so a direct navigator.clipboard.writeText can fail without a word.
 */
const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const ALLOWED = new Set(["src/lib/clipboard.ts"]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

describe("clipboard writes", () => {
  it("go through copyText, never navigator.clipboard.writeText directly", () => {
    const offenders = sourceFiles(SRC)
      .map((path) => relative(ROOT, path).replace(/\\/g, "/"))
      .filter((rel) => !ALLOWED.has(rel) && !rel.startsWith("src/test/"))
      .filter((rel) => /navigator\.clipboard\??\.writeText/.test(readFileSync(join(ROOT, rel), "utf8")));
    expect(offenders).toEqual([]);
  });
});
