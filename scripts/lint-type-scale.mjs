#!/usr/bin/env node
/**
 * PRO-176 lint rule: reject arbitrary Tailwind text sizes (`text-[Npx]`,
 * `text-[Nrem]`, `text-[Nem]`) in non-test TSX files so components stay on the
 * shared type scale (`text-2xs` .. `text-5xl`).
 *
 * Usage:
 *   node scripts/lint-type-scale.mjs [paths...]
 */
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectTsxFiles, nearestTypeToken } from "./codemods/type-scale.mjs";

export const FORBIDDEN_TEXT_SIZE_RE = /\btext-\[(\d+(?:\.\d+)?)(px|rem|em)\]/g;

export function findArbitraryTextSizes(source) {
  const violations = [];
  for (const match of source.matchAll(FORBIDDEN_TEXT_SIZE_RE)) {
    const raw = match[0];
    const value = Number(match[1]);
    const unit = match[2];
    const offset = match.index ?? 0;
    const prefix = source.slice(0, offset);
    const lines = prefix.split("\n");
    const line = lines.length;
    const column = lines[lines.length - 1].length + 1;
    const px = unit === "px" ? value : value * 16;
    const suggestion = nearestTypeToken(px);
    violations.push({ line, column, match: raw, suggestion: `text-${suggestion.token}`, deltaPx: suggestion.diff });
  }
  for (const { index, 0: raw } of source.matchAll(/\b(?:text-3xs\b|leading-\[[\d.]+px\]|lineHeight:\s*["'`][\d.]+px["'`])/g)) {
    const prefix = source.slice(0, index);
    violations.push({
      line: prefix.split("\n").length, column: index - prefix.lastIndexOf("\n"), match: raw,
      suggestion: raw === "text-3xs" ? "text-support" : "role leading", deltaPx: 0,
    });
  }
  return violations;
}

export function lintTypeScale(roots = ["src"]) {
  const files = collectTsxFiles(roots);
  const violations = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const item of findArbitraryTextSizes(source)) {
      violations.push({ file, ...item });
    }
  }
  return { filesScanned: files.length, violations };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const roots = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const result = lintTypeScale(roots.length ? roots : ["src"]);
  if (result.violations.length > 0) {
    for (const v of result.violations) {
      console.error(`${relative(process.cwd(), v.file)}:${v.line}:${v.column} arbitrary text size "${v.match}" — use "${v.suggestion}" instead`);
    }
    console.error(`\nFound ${result.violations.length} arbitrary text size(s) across ${result.filesScanned} TSX file(s). Run \`node scripts/codemods/type-scale.mjs\` to migrate.`);
    process.exit(1);
  }
  console.log(`Type scale lint passed across ${result.filesScanned} TSX file(s).`);
}
