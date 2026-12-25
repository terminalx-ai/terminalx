// @vitest-environment node
/**
 * Keeps AGENTS.md true: every repository path and every package script it
 * names must exist. CLAUDE.md only imports it.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");

/** Words after `pnpm` that are not scripts: its own commands, and the tool it runs from node_modules. */
const PNPM_COMMANDS = new Set(["install", "exec", "vitest"]);
const FILE_NAME = /^[\w.-]+\.(?:css|html|json|lock|md|mjs|py|rs|sh|toml|tsx?|ya?ml)$/;

/** Git's own list, so a build output or another letter case on this disk does not count as there. */
function repositoryPaths() {
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  const known = new Set();
  for (const file of files.split("\0")) {
    for (let path = file; path && path !== "."; path = posix.dirname(path)) known.add(path);
  }
  return known;
}

/** The code in a Markdown text: each line of a fenced block (without its comment), and each inline span. */
function codeIn(markdown) {
  const code = [];
  const prose = markdown.replace(/^```.*\n([\s\S]*?)^```$/gm, (_, block) => {
    code.push(...block.split("\n").map((line) => line.replace(/(?:^|\s)#\s.*$/, "")));
    return "";
  });
  for (const [, span] of prose.matchAll(/`([^`\n]+)`/g)) code.push(span);
  return code.filter((text) => text.trim());
}

/** The folders a command runs in: `cd <folder>` and `--dir <folder>`. */
const foldersOf = (code) => [...code.matchAll(/(?:\bcd|--dir)\s+(\S+)/g)].map((match) => match[1].replace(/\/$/, ""));

function pathsIn(code) {
  const words = code.split(/\s+/).map((word) => word.replace(/^["'(]+|["'),;:]+$/g, ""));
  return words.filter((word) => FILE_NAME.test(word) || (word.includes("/") && !/^(?:[-~$@</]|\w+=|\w+:\/\/)/.test(word)));
}

function missingPaths(markdown, known) {
  const missing = [];
  for (const code of codeIn(markdown)) {
    const folders = foldersOf(code);
    for (const path of [...folders, ...pathsIn(code)]) {
      const candidates = ["", ...folders].map((folder) => posix.join(folder, path).replace(/\/$/, ""));
      if (!candidates.some((candidate) => known.has(candidate))) missing.push(path);
    }
  }
  return missing;
}

function missingScripts(markdown, scriptsOf) {
  const missing = [];
  for (const code of codeIn(markdown)) {
    for (const [, folder = "", script] of code.matchAll(/\bpnpm\s+(?:--dir\s+(\S+)\s+)?(?:run\s+)?([\w:.-]+)/g)) {
      if (!PNPM_COMMANDS.has(script) && !(script in scriptsOf(folder))) missing.push(folder ? `${folder}: ${script}` : script);
    }
  }
  return missing;
}

describe("AGENTS.md", () => {
  const instructions = read("AGENTS.md");
  const known = repositoryPaths();
  const scriptsOf = (folder) => JSON.parse(read(posix.join(folder, "package.json"))).scripts;

  it("names only repository paths that exist", () => {
    expect(missingPaths(instructions, known)).toEqual([]);
  });

  it("names only package scripts that exist", () => {
    expect(missingScripts(instructions, scriptsOf)).toEqual([]);
  });

  it("is what CLAUDE.md imports", () => {
    expect(read("CLAUDE.md").trim()).toBe("@AGENTS.md");
  });

  it("would be told of a path or a script that is not there", () => {
    const wrong = "See `src/gone/` and `gone.json`.\n\n```sh\ncd src-gone && cargo test   # one file\npnpm --dir mobile test src/data/gone.test.ts\npnpm gone:script && pnpm --dir mobile gone\n```\n";
    expect(missingPaths(wrong, known)).toEqual(["src-gone", "src/data/gone.test.ts", "src/gone/", "gone.json"]);
    expect(missingScripts(wrong, scriptsOf)).toEqual(["gone:script", "mobile: gone"]);
  });
});
