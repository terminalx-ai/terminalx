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
import { existsSync, readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The libtest filter that runs the tests of a Rust source file, or null for one that holds a crate together. */
export function rustModule(file, read = (path) => readFileSync(join(ROOT, path), "utf8"), list = (path) => readdirSync(join(ROOT, path))) {
  const inside = /^src-tauri\/src\/(.+)\.rs$/.exec(file)?.[1];
  if (!inside || inside === "lib" || inside === "main") return null;
  const parts = inside.split("/");
  const name = parts.pop();
  // `#[path = "name.rs"] mod other;` in a file beside it gives the module another parent and name.
  const folder = dirname(file);
  for (const beside of list(folder)) {
    // Git's paths have `/` on Windows too, where `join` puts `\`.
    const sibling = `${folder}/${beside}`;
    if (!sibling.endsWith(".rs") || sibling === file) continue;
    const declared = new RegExp(`#\\[path = "${name}\\.rs"\\]\\s*(?:#\\[[^\\]]*\\]\\s*)*(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+(\\w+)\\s*;`).exec(read(sibling));
    if (declared) {
      const parent = rustModule(sibling, read, list);
      return parent ? `${parent}${declared[1]}::` : `${declared[1]}::`;
    }
  }
  return `${[...parts, ...(name === "mod" ? [] : [name])].join("::")}::`;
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
    add("Types", ["pnpm", "exec", "tsc", "--noEmit"]);
    if (ui) {
      add("Type scale", ["pnpm", "lint:type-scale"]);
      add("Spacing", ["pnpm", "lint:spacing"]);
    }
    if (desktop.length) add("Tests that use the changed files", ["pnpm", "exec", "vitest", "related", "--run", "--passWithNoTests", ...desktop]);
  }
  if (phone.length) {
    add("Phone: types", ["pnpm", "--dir", "mobile", "exec", "tsc", "--noEmit"]);
    add("Phone: tests that use the changed files", ["pnpm", "--dir", "mobile", "exec", "vitest", "related", "--run", "--passWithNoTests", ...phone.map((file) => (file.startsWith("mobile/") ? file.slice("mobile/".length) : `../${file}`))]);
  }

  const rustFiles = files.filter((file) => file.startsWith("src-tauri/"));
  if (rustFiles.length && rust) {
    const modules = [...new Set(rustFiles.map((file) => moduleOf(file)).filter(Boolean))].sort();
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

function checkSubjects(base) {
  const folder = mkdtempSync(join(tmpdir(), "check-changed-"));
  try {
    return lines(git("rev-list", "--no-merges", `${base}..HEAD`)).flatMap((commit) => {
      const file = join(folder, commit);
      writeFileSync(file, git("log", "-1", "--format=%B", commit));
      const { status, stdout, stderr } = spawnSync(process.execPath, ["scripts/check-commit-msg.mjs", file], { cwd: ROOT, encoding: "utf8" });
      return status === 0 ? [] : [`${commit.slice(0, 9)}: ${(stderr || stdout).trim()}`];
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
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
