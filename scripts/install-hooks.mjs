#!/usr/bin/env node
// Opt-in installer for the repository's fast local git hooks (`pnpm hooks:install`).
import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";

const hooksDir = fileURLToPath(new URL("./hooks", import.meta.url));
for (const name of ["pre-commit", "commit-msg", "pre-push"]) {
  chmodSync(`${hooksDir}/${name}`, 0o755);
}
execFileSync("git", ["config", "core.hooksPath", "scripts/hooks"], { stdio: "inherit" });
console.log("Installed git hooks from scripts/hooks (pre-commit, commit-msg, pre-push).");
