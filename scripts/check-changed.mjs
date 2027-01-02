#!/usr/bin/env node
/**
 * Runs the checks a change needs, before it is merged, and says which it did not run.
 *
 * CI runs after a merge, so whoever merges picks the checks by hand, and one that was forgotten is found on `main`.
 * This picks them from the files that changed since the merge base with `origin/main`, committed or not: the type
 * checks, the tests that import a changed file, the Rust modules that changed, the policy tests.
 *
 * Usage:
 *   pnpm check:changed                  # against origin/main
 *   pnpm check:changed --base <ref>
 *   pnpm check:changed --list           # only say what would run
 *   pnpm check:changed --no-rust        # leave the slow Rust builds out; the report says so
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateCommitMessage } from "./check-commit-msg.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PATH_MOD_RE = /#\[path = "([^"\n/]+\.rs)"\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/g;

const defaultRead = (path) => readFileSync(join(ROOT, path), "utf8");
const defaultList = (path) => readdirSync(join(ROOT, path));

/** Build a memoized Rust module resolver that caches folder listings, file reads, and `#[path]` tables. */
export function createRustModuleResolver(read = defaultRead, list = defaultList) {
  const dirCache = new Map();
  const fileCache = new Map();
  const declCache = new Map();
  const moduleCache = new Map();

  const listDir = (folder) => {
    if (!dirCache.has(folder)) dirCache.set(folder, list(folder));
    return dirCache.get(folder);
  };
  const readText = (path) => {
    if (!fileCache.has(path)) fileCache.set(path, read(path));
    return fileCache.get(path);
  };
  const pathDeclsFor = (folder) => {
    if (!declCache.has(folder)) {
      const decls = new Map();
      for (const sibling of listDir(folder)) {
        if (!sibling.endsWith(".rs")) continue;
        // Git's paths have `/` on Windows too, where `join` puts `\`.
        const host = `${folder}/${sibling}`;
        for (const match of readText(host).matchAll(PATH_MOD_RE)) {
          const target = match[1];
          if (target === sibling || decls.has(target)) continue;
          decls.set(target, { host, mod: match[2] });
        }
      }
      declCache.set(folder, decls);
    }
    return declCache.get(folder);
  };

  const resolve = (file, visiting = new Set()) => {
    if (moduleCache.has(file)) return moduleCache.get(file);
    const inside = /^src-tauri\/src\/(.+)\.rs$/.exec(file)?.[1];
    if (!inside || inside === "lib" || inside === "main") {
      moduleCache.set(file, null);
      return null;
    }
    const parts = inside.split("/");
    const name = parts.pop();
    // `#[path = "name.rs"] mod other;` in a file beside it gives the module another parent and name.
    const declared = pathDeclsFor(dirname(file)).get(`${name}.rs`);
    if (declared && !visiting.has(declared.host)) {
      visiting.add(file);
      const parent = resolve(declared.host, visiting);
      visiting.delete(file);
      const resolved = parent ? `${parent}${declared.mod}::` : `${declared.mod}::`;
      moduleCache.set(file, resolved);
      return resolved;
    }
    const resolved = `${[...parts, ...(name === "mod" ? [] : [name])].join("::")}::`;
    moduleCache.set(file, resolved);
    return resolved;
  };

  return (file) => resolve(file);
}

const defaultRustModule = createRustModuleResolver();

/** The libtest filter that runs the tests of a Rust source file, or null for one that holds a crate together. */
export function rustModule(file, read, list) {
  if (read === undefined && list === undefined) return defaultRustModule(file);
  return createRustModuleResolver(read ?? defaultRead, list ?? defaultList)(file);
}

/**
 * The checks for a list of changed files, in the order they run: the quick ones first. `readers` are tests that name a
 * changed file and read it as text, which no import shows.
 */
export function planChecks(files, { rust = true, areas = {}, readers = [], nextest = true } = {}, moduleOf = rustModule) {
  const checks = [];
  const skipped = [];
  const add = (name, command, options = {}) => checks.push({ name, command, ...options });
  const code = files.filter((file) => /\.(tsx?|mts|mjs|cts|cjs|jsx?|css|json)$/.test(file));
  const inPhone = (file) => file.startsWith("mobile/");
  const desktop = [...new Set([...code.filter((file) => /^(src|packages|scripts|schemas)\//.test(file) || file === "vite.config.ts"), ...readers.filter((file) => !inPhone(file))])];
  const phone = [...new Set([...code.filter((file) => /^(mobile|packages)\//.test(file)), ...readers.filter(inPhone)])];
  const ui = files.some((file) => /^src\/(components|styles)\//.test(file));

  if (files.some((file) => file.startsWith(".github/") || file.startsWith("infra/ci-runners/")) || areas.rust || areas.frontend) {
    add("CI's own rules", ["python3", "-m", "unittest", "discover", "-s", "infra/ci-runners", "-p", "test_*.py"]);
  }
  if (areas.frontend || desktop.length) {
    add("Types", ["pnpm", "exec", "tsc", "--noEmit", "--incremental", "--tsBuildInfoFile", "node_modules/.cache/tsc/tsconfig.tsbuildinfo"]);
    if (ui) {
      add("Type scale", ["pnpm", "lint:type-scale"]);
      add("Spacing", ["pnpm", "lint:spacing"]);
    }
    if (desktop.length) add("Tests that use the changed files", ["pnpm", "exec", "vitest", "related", "--run", "--passWithNoTests", ...desktop]);
  }
  if (phone.length) {
    add("Phone: types", ["pnpm", "--dir", "mobile", "exec", "tsc", "--noEmit", "--incremental", "--tsBuildInfoFile", "node_modules/.cache/tsc/mobile.tsbuildinfo"]);
    add("Phone: tests that use the changed files", ["pnpm", "--dir", "mobile", "exec", "vitest", "related", "--run", "--passWithNoTests", ...phone.map((file) => (file.startsWith("mobile/") ? file.slice("mobile/".length) : `../${file}`))]);
  }

  const rustFiles = files.filter((file) => file.startsWith("src-tauri/"));
  if (rustFiles.length && rust) {
    const resolveModule = moduleOf === rustModule ? createRustModuleResolver() : moduleOf;
    const modules = [...new Set(rustFiles.map((file) => resolveModule(file)).filter(Boolean))].sort();
    // A module inside another one that runs anyway adds nothing.
    const filters = modules.filter((module) => !modules.some((other) => other !== module && module.startsWith(other)));
    const cwd = "src-tauri";
    // Each test in a process of its own, as in CI: some set what a process can set only once, and fail beside each other.
    const runner = nextest ? ["nextest", "run", "--no-fail-fast", "--locked", "--lib"] : ["test", "--locked", "--lib", "--"];
    if (filters.length) add("Rust: tests of the changed modules", ["cargo", ...runner, ...filters], { cwd, ran: true });
    if (filters.length && !nextest) skipped.push("Rust tests in a process each, as CI runs them: install cargo-nextest, or run a test that failed once more by its name");
    add("Rust: field names", ["cargo", "test", "--locked", "--test", "serde_field_naming"], { cwd });
    add("Rust: clippy", ["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"], { cwd });
    add("Runtime: clippy", ["cargo", "clippy", "--locked", "--all-targets", "--", "-D", "warnings"], { cwd: "src-tauri/serve" });
    for (const test of rustFiles.map((file) => /^src-tauri\/serve\/tests\/([^/]+)\.rs$/.exec(file)?.[1]).filter(Boolean)) {
      add(`Runtime: ${test}`, ["cargo", "test", "--locked", "--features", "local-ui", "--test", test], { cwd: "src-tauri/serve", ran: true });
    }
    skipped.push("Rust tests of modules that use the changed ones");
  } else if (rustFiles.length) {
    skipped.push("every Rust check (--no-rust)");
  }
  if (ui) skipped.push("the layout checks: `pnpm build`, then `node scripts/webkit/run-all.mjs <name>` for the screens you changed");
  if (rustFiles.length || areas.required) skipped.push("what differs on the other operating systems");
  return { checks, skipped };
}

/** libtest and vitest both answer "ok" when a filter matched nothing; that is not a pass. */
export const ranNothing = (output) => {
  const counts = [...output.matchAll(/^running (\d+) tests?$/gm)].map((match) => Number(match[1]));
  return counts.length > 0 && counts.every((count) => count === 0);
};

const git = (...args) => {
  const { status, stdout, stderr } = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr.trim()}`);
  return stdout;
};
/** Tests that name a changed file by its last two folders and read it: a twin in the other language, a rule about its source. */
function readersOf(files) {
  const names = [...new Set(files.filter((file) => !/\.test\.\w+$/.test(file)).map((file) => file.split("/").slice(-2).join("/")).filter((name) => name.includes("/")))];
  if (!names.length) return [];
  const { stdout } = spawnSync("git", ["grep", "-lF", ...names.flatMap((name) => ["-e", name]), "--", "*.test.ts", "*.test.tsx", "*.test.mjs"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 });
  return lines(stdout ?? "");
}
const lines = (text) => text.split("\n").filter(Boolean);
const hasNextest = () => spawnSync("cargo", ["nextest", "--version"], { cwd: join(ROOT, "src-tauri"), shell: process.platform === "win32" }).status === 0;

function areasOf(base) {
  const found = spawnSync("python3", ["infra/ci-runners/macos-rust.py", "--base", base, "--head", "HEAD"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" }, shell: false });
  return Object.fromEntries([...(found.stdout ?? "").matchAll(/^([\w-]+): (true|false)$/gm)].map(([, name, value]) => [name, value === "true"]));
}

export function checkCommitMessages(logOutput) {
  if (!logOutput) return [];
  const failures = [];
  for (const record of logOutput.split("\x1e")) {
    const trimmed = record.replace(/^\n+/, "");
    if (!trimmed) continue;
    const sep = trimmed.indexOf("\x1f");
    if (sep === -1) continue;
    const commit = trimmed.slice(0, sep).trim();
    const body = trimmed.slice(sep + 1);
    if (!commit) continue;
    const errors = validateCommitMessage(body);
    if (errors.length > 0) {
      failures.push(`${commit.slice(0, 9)}: ${errors.map((err) => `commit-msg: ${err}`).join("\n")}`);
    }
  }
  return failures;
}

export function checkSubjects(base) {
  return checkCommitMessages(git("log", "--no-merges", "--format=%H%x1f%B%x1e", `${base}..HEAD`));
}

function main(args) {
  const wants = (flag) => args.includes(flag);
  const ref = wants("--base") ? args[args.indexOf("--base") + 1] : "origin/main";
  const base = git("merge-base", ref, "HEAD").trim();
  const files = [...new Set([...lines(git("diff", "--name-only", "--diff-filter=d", base)), ...lines(git("ls-files", "--others", "--exclude-standard"))])].filter((file) => existsSync(join(ROOT, file)));
  const rust = !wants("--no-rust") && files.some((file) => file.startsWith("src-tauri/"));
  const { checks, skipped } = planChecks(files, { rust: !wants("--no-rust"), areas: areasOf(base), readers: readersOf(files), nextest: rust && hasNextest() });
  console.log(`${files.length} changed ${files.length === 1 ? "file" : "files"} since ${base.slice(0, 9)} (${ref})\n`);
  if (wants("--list")) {
    for (const { name, command, cwd } of checks) console.log(`- ${name}: ${cwd ? `(cd ${cwd}) ` : ""}${command.slice(0, 8).join(" ")}${command.length > 8 ? " …" : ""}`);
    for (const what of skipped) console.log(`- not run: ${what}`);
    return 0;
  }
  const report = [];
  const subjects = checkSubjects(base);
  report.push({ name: "Commit messages", ok: !subjects.length, seconds: 0, note: subjects.join("; ") });
  for (const { name, command, cwd = ".", ran } of checks) {
    console.log(`\n── ${name}`);
    const start = Date.now();
    const { status, stdout, stderr, error } = spawnSync(command[0], command.slice(1), { cwd: join(ROOT, cwd), encoding: "utf8", maxBuffer: 1 << 28, shell: process.platform === "win32" });
    const output = `${stdout ?? ""}${stderr ?? ""}`;
    const nothing = Boolean(ran) && ranNothing(output);
    const ok = status === 0 && !nothing;
    if (!ok) console.log(error ? String(error) : output.split("\n").slice(-80).join("\n"));
    report.push({ name, ok, seconds: Math.round((Date.now() - start) / 1000), note: nothing ? "no test ran" : "" });
  }
  console.log("\n| Check | Result | Time |\n| --- | --- | --- |");
  for (const { name, ok, seconds, note } of report) console.log(`| ${name} | ${ok ? "Passed" : "**Failed**"}${note ? `: ${note}` : ""} | ${seconds} s |`);
  console.log(`\nNot run: ${skipped.length ? skipped.join("; ") : "nothing this change is known to need"}.`);
  return report.every(({ ok }) => ok) ? 0 : 1;
}

if (process.argv[1] && basename(process.argv[1]) === "check-changed.mjs") process.exit(main(process.argv.slice(2)));
