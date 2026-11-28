#!/usr/bin/env node
/**
 * PRO-176 codemod: map arbitrary Tailwind `text-[Npx]` utilities in non-test TSX
 * files to the nearest shared type scale token (`text-3xs` .. `text-5xl`).
 *
 * Usage:
 *   node scripts/codemods/type-scale.mjs [--dry-run] [--report] [paths...]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TYPE_SCALE = [
  { token: "3xs", px: 9 },
  { token: "2xs", px: 10.5 },
  { token: "xs", px: 12 },
  { token: "sm", px: 14 },
  { token: "base", px: 16 },
  { token: "lg", px: 18 },
  { token: "xl", px: 20 },
  { token: "2xl", px: 24 },
  { token: "3xl", px: 30 },
  { token: "4xl", px: 36 },
  { token: "5xl", px: 48 },
];

export const ARBITRARY_TEXT_SIZE_RE = /\btext-\[(\d+(?:\.\d+)?)px\]/g;

/** Find the closest scale token for `px`, plus the absolute delta in pixels. */
export function nearestTypeToken(px) {
  let best = TYPE_SCALE[0];
  let bestDiff = Math.abs(px - best.px);
  for (let i = 1; i < TYPE_SCALE.length; i++) {
    const candidate = TYPE_SCALE[i];
    const diff = Math.abs(px - candidate.px);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return { token: best.token, targetPx: best.px, diff: Math.round(bestDiff * 100) / 100 };
}

export function transformSource(source) {
  const replacements = [];
  const outliers = [];
  const output = source.replace(ARBITRARY_TEXT_SIZE_RE, (match, rawPx, offset) => {
    const px = Number(rawPx);
    const { token, targetPx, diff } = nearestTypeToken(px);
    const replacement = `text-${token}`;
    const line = source.slice(0, offset).split("\n").length;
    const entry = { line, from: match, to: replacement, px, targetPx, diff };
    replacements.push(entry);
    if (diff > 1) outliers.push(entry);
    return replacement;
  });
  return { output, changed: output !== source, replacements, outliers };
}

export function collectTsxFiles(roots) {
  const files = [];
  const walk = (target) => {
    const stat = statSync(target);
    if (stat.isFile()) {
      if (extname(target) === ".tsx" && !/\.test\.tsx$/.test(target) && !/\.spec\.tsx$/.test(target)) {
        files.push(target);
      }
      return;
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git" || entry.name === "__snapshots__") continue;
      walk(join(target, entry.name));
    }
  };
  for (const root of roots) walk(resolve(root));
  return files.sort();
}

export function runCodemod({ roots, dryRun = false }) {
  const files = collectTsxFiles(roots);
  let filesChanged = 0;
  let totalReplacements = 0;
  const allOutliers = [];
  for (const file of files) {
    const original = readFileSync(file, "utf8");
    const result = transformSource(original);
    if (!result.changed) continue;
    filesChanged++;
    totalReplacements += result.replacements.length;
    for (const outlier of result.outliers) {
      allOutliers.push({ file, ...outlier });
    }
    if (!dryRun) writeFileSync(file, result.output, "utf8");
  }
  return { filesScanned: files.length, filesChanged, totalReplacements, outliers: allOutliers };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const report = args.includes("--report");
  const roots = args.filter((arg) => !arg.startsWith("--"));
  const summary = runCodemod({ roots: roots.length ? roots : ["src"], dryRun });
  console.log(
    `${dryRun ? "[dry-run] " : ""}Scanned ${summary.filesScanned} TSX files: ${summary.totalReplacements} arbitrary text sizes across ${summary.filesChanged} files (${summary.outliers.length} outliers > 1px).`,
  );
  if (report && summary.outliers.length > 0) {
    for (const item of summary.outliers) {
      console.log(`  outlier ${relative(process.cwd(), item.file)}:${item.line} ${item.from} -> ${item.to} (delta ${item.diff}px)`);
    }
  }
}
