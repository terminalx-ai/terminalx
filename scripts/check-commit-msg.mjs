#!/usr/bin/env node
/**
 * Executable commit-message validator enforcing the repo's commit conventions
 * (formerly prose in CONTRIBUTING.md):
 *   - Non-empty imperative subject line (<= 100 chars)
 *   - No Conventional Commits type prefix (`feat:`, `fix(scope):`, etc.)
 *   - No trailing period on the subject line
 *   - No trailers (`Co-Authored-By:`, `Signed-off-by:`, `Generated-By:`, etc.)
 *
 * Usage:
 *   node scripts/check-commit-msg.mjs <path-to-commit-msg-file>
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CONVENTIONAL_PREFIX_RE = /^(feat|fix|chore|docs|refactor|test|ci|build|perf|style|revert)(\([^)]+\))?!?:\s+/i;
const FORBIDDEN_TRAILER_RE = /^(Co-Authored-By|Signed-off-by|Acked-by|Reviewed-by|Generated-By|Generated-With):/i;
const GENERATED_LINE_RE = /generated\s+(with|by)\s+/i;

export function validateCommitMessage(raw) {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !line.startsWith("#"));
  const subject = (lines[0] ?? "").trim();
  const errors = [];

  if (!subject) {
    errors.push("Commit subject line must not be empty.");
    return errors;
  }

  // Allow Git-generated merge/revert subjects without false positives.
  const isGitGenerated = /^Merge (branch|pull request|remote-tracking branch) /.test(subject);

  if (!isGitGenerated) {
    if (subject.length > 100) {
      errors.push(`Commit subject exceeds 100 characters (${subject.length}).`);
    }
    if (subject.endsWith(".")) {
      errors.push("Commit subject must not end with a trailing period.");
    }
    if (CONVENTIONAL_PREFIX_RE.test(subject)) {
      errors.push("Commit subject must not use a type/scope prefix (use plain imperative prose).");
    }
  }

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (FORBIDDEN_TRAILER_RE.test(line)) {
      errors.push(`Forbidden trailer on line ${i + 1}: "${line}"`);
    } else if (GENERATED_LINE_RE.test(line) && (line.includes("Claude") || line.includes("Codex") || line.includes("AI") || line.includes("Copilot"))) {
      errors.push(`Forbidden generated-with footer on line ${i + 1}: "${line}"`);
    }
  }

  return errors;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: node scripts/check-commit-msg.mjs <commit-msg-file>");
    process.exit(2);
  }
  const errors = validateCommitMessage(readFileSync(file, "utf8"));
  if (errors.length > 0) {
    for (const err of errors) console.error(`commit-msg: ${err}`);
    process.exit(1);
  }
}
