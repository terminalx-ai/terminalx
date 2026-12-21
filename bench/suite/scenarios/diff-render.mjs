// SPDX-License-Identifier: MIT
// Scenario: diff-render — unified diff parsing, hunk indexing, and virtualized
// viewport window slicing throughput vs 16.67 ms (60 fps) frame budget.

import { elapsedMs } from '../lib/process.mjs';
import { percentile, round, summarizeSamples } from '../stats.mjs';

export const id = 'diff-render';
export const name = 'Diff Parse, Index & Virtualized Render Budget';
export const description =
  'Generates deterministic multi-file unified diffs (50 files / 5,000 lines and 200 files / 20,000 lines) and benchmarks unified diff parsing, hunk indexing, throughput (lines/sec), and virtualized viewport slicing against the 16.67 ms 60 fps frame budget.';

const FRAME_BUDGET_60FPS_MS = 16.67;
const VIEWPORT_ROWS = 60;
const SCROLL_FRAMES_PER_RUN = 120;

/**
 * Deterministic Mulberry32 PRNG for reproducible synthetic diffs across platforms.
 *
 * @param {number} seed
 */
function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a realistic deterministic multi-file unified diff with exact file
 * and changed-line counts.
 *
 * @param {number} fileCount
 * @param {number} totalChangedLines
 * @param {number} seed
 */
export function generateSyntheticDiff(fileCount, totalChangedLines, seed = 0x54584245) {
  const rng = createRng(seed);
  const linesPerFile = Math.floor(totalChangedLines / fileCount);
  const remainder = totalChangedLines - linesPerFile * fileCount;
  const hunksPerFile = 5;
  const out = [];

  for (let f = 0; f < fileCount; f += 1) {
    const fileChanged = linesPerFile + (f < remainder ? 1 : 0);
    const dirIdx = Math.floor(f / 10);
    const filePath = `packages/module-${String(dirIdx).padStart(2, '0')}/src/component_${String(f).padStart(3, '0')}.ts`;

    out.push(`diff --git a/${filePath} b/${filePath}`);
    out.push(`index ${(0x1000000 + f * 31).toString(16)}..${(0x2000000 + f * 37).toString(16)} 100644`);
    out.push(`--- a/${filePath}`);
    out.push(`+++ b/${filePath}`);

    const basePerHunk = Math.floor(fileChanged / hunksPerFile);
    let extra = fileChanged - basePerHunk * hunksPerFile;
    let oldLine = 10;
    let newLine = 10;

    for (let h = 0; h < hunksPerFile; h += 1) {
      const changedInHunk = basePerHunk + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
      const deletions = Math.floor(changedInHunk / 2);
      const additions = changedInHunk - deletions;
      const contextBefore = 2;
      const contextAfter = 2;

      const oldCount = contextBefore + deletions + contextAfter;
      const newCount = contextBefore + additions + contextAfter;

      out.push(
        `@@ -${oldLine},${oldCount} +${newLine},${newCount} @@ export function handleState${f}_${h}(ctx: BenchContext) {`,
      );

      for (let c = 0; c < contextBefore; c += 1) {
        out.push(`   const snapshot_${h}_${c} = ctx.readSlot(${oldLine + c});`);
      }
      for (let d = 0; d < deletions; d += 1) {
        const token = Math.floor(rng() * 10000);
        out.push(`-  const legacyVal_${d} = computeLegacy(${token}, snapshot_${h}_0);`);
      }
      for (let a = 0; a < additions; a += 1) {
        const token = Math.floor(rng() * 10000);
        out.push(`+  const nextVal_${a} = computeOptimized(${token}, snapshot_${h}_0);`);
      }
      for (let c = 0; c < contextAfter; c += 1) {
        out.push(`   return ctx.commitSlot(${newLine + c});`);
      }

      oldLine += oldCount + 12;
      newLine += newCount + 12;
    }
  }

  return out.join('\n');
}

/**
 * Parse a unified diff into a flat row model + file/hunk index suitable for
 * virtualized list rendering.
 *
 * @param {string} diffText
 */
export function parseAndIndexDiff(diffText) {
  const rawLines = diffText.split('\n');
  const files = [];
  const hunks = [];
  const rows = new Array(rawLines.length);

  let currentFileIndex = -1;
  let currentHunkIndex = -1;
  let oldLineNo = 0;
  let newLineNo = 0;
  let addedLines = 0;
  let deletedLines = 0;
  let rowCount = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line.startsWith('diff --git ')) {
      const spaceIdx = line.indexOf(' b/', 11);
      const filePath = spaceIdx !== -1 ? line.slice(spaceIdx + 3) : line.slice(11);
      currentFileIndex = files.length;
      files.push({
        index: currentFileIndex,
        path: filePath,
        startRow: rowCount,
        hunkStart: hunks.length,
        hunkCount: 0,
        added: 0,
        deleted: 0,
      });
      rows[rowCount] = {
        kind: 'file',
        fileIndex: currentFileIndex,
        hunkIndex: -1,
        oldLine: null,
        newLine: null,
        text: filePath,
      };
      rowCount += 1;
      continue;
    }

    if (line.startsWith('@@ ')) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        oldLineNo = Number.parseInt(match[1], 10);
        newLineNo = Number.parseInt(match[2], 10);
      }
      currentHunkIndex = hunks.length;
      hunks.push({
        index: currentHunkIndex,
        fileIndex: currentFileIndex,
        startRow: rowCount,
        oldStart: oldLineNo,
        newStart: newLineNo,
        header: line,
      });
      if (currentFileIndex >= 0) {
        files[currentFileIndex].hunkCount += 1;
      }
      rows[rowCount] = {
        kind: 'hunk',
        fileIndex: currentFileIndex,
        hunkIndex: currentHunkIndex,
        oldLine: null,
        newLine: null,
        text: line,
      };
      rowCount += 1;
      continue;
    }

    if (
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      continue;
    }

    const prefix = line.charCodeAt(0);
    if (prefix === 43 /* '+' */) {
      addedLines += 1;
      if (currentFileIndex >= 0) files[currentFileIndex].added += 1;
      rows[rowCount] = {
        kind: 'add',
        fileIndex: currentFileIndex,
        hunkIndex: currentHunkIndex,
        oldLine: null,
        newLine: newLineNo++,
        text: line.slice(1),
      };
      rowCount += 1;
    } else if (prefix === 45 /* '-' */) {
      deletedLines += 1;
      if (currentFileIndex >= 0) files[currentFileIndex].deleted += 1;
      rows[rowCount] = {
        kind: 'del',
        fileIndex: currentFileIndex,
        hunkIndex: currentHunkIndex,
        oldLine: oldLineNo++,
        newLine: null,
        text: line.slice(1),
      };
      rowCount += 1;
    } else if (prefix === 32 /* ' ' */) {
      rows[rowCount] = {
        kind: 'ctx',
        fileIndex: currentFileIndex,
        hunkIndex: currentHunkIndex,
        oldLine: oldLineNo++,
        newLine: newLineNo++,
        text: line.slice(1),
      };
      rowCount += 1;
    }
  }

  rows.length = rowCount;

  return {
    files,
    hunks,
    rows,
    totalRows: rowCount,
    addedLines,
    deletedLines,
    changedLines: addedLines + deletedLines,
  };
}

/**
 * Slice a virtualized viewport window and resolve the sticky file + hunk header
 * for the top visible row using binary search on indexed offsets.
 *
 * @param {ReturnType<typeof parseAndIndexDiff>} indexed
 * @param {number} scrollRow
 * @param {number} viewportRows
 */
export function sliceVirtualWindow(indexed, scrollRow, viewportRows = VIEWPORT_ROWS) {
  const maxStart = Math.max(0, indexed.totalRows - viewportRows);
  const start = Math.max(0, Math.min(scrollRow, maxStart));
  const end = Math.min(indexed.totalRows, start + viewportRows);

  // Binary search active sticky file header.
  let lo = 0;
  let hi = indexed.files.length - 1;
  let stickyFile = indexed.files[0] ?? null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (indexed.files[mid].startRow <= start) {
      stickyFile = indexed.files[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const visible = new Array(end - start);
  let checksum = 0;
  for (let i = start; i < end; i += 1) {
    const row = indexed.rows[i];
    visible[i - start] = row;
    checksum += row.text.length;
  }

  return {
    start,
    end,
    stickyFilePath: stickyFile?.path ?? '',
    visibleCount: visible.length,
    checksum,
  };
}

export async function runScenario(ctx) {
  const { mode = 'synthetic', runs = 5, warmup = 1 } = ctx;

  // Pre-generate deterministic fixtures outside the timed loop.
  const mediumDiff = generateSyntheticDiff(50, 5000, 0x54580050);
  const largeDiff = generateSyntheticDiff(200, 20000, 0x54580200);

  const totalIterations = warmup + runs;
  const mediumMsSamples = [];
  const largeMsSamples = [];
  const throughputSamples = [];
  const frameP95Samples = [];
  const warmupMedium = [];
  const warmupLarge = [];

  let lastMediumStats = null;
  let lastLargeStats = null;

  for (let i = 0; i < totalIterations; i += 1) {
    // 1. Medium workload: 50 files / 5,000 changed lines
    const medStart = process.hrtime.bigint();
    const medIndexed = parseAndIndexDiff(mediumDiff);
    const medMs = elapsedMs(medStart);
    lastMediumStats = {
      files: medIndexed.files.length,
      hunks: medIndexed.hunks.length,
      changedLines: medIndexed.changedLines,
      totalRows: medIndexed.totalRows,
    };

    // 2. Large workload: 200 files / 20,000 changed lines
    const largeStart = process.hrtime.bigint();
    const largeIndexed = parseAndIndexDiff(largeDiff);
    const largeMs = elapsedMs(largeStart);
    lastLargeStats = {
      files: largeIndexed.files.length,
      hunks: largeIndexed.hunks.length,
      changedLines: largeIndexed.changedLines,
      totalRows: largeIndexed.totalRows,
    };

    const linesPerSec =
      largeMs > 0 ? (largeIndexed.totalRows / (largeMs / 1000)) : 0;

    // 3. Virtualized viewport slicing across 120 scroll positions
    const frameTimes = [];
    const maxOffset = Math.max(1, largeIndexed.totalRows - VIEWPORT_ROWS);
    let scrollChecksum = 0;
    for (let f = 0; f < SCROLL_FRAMES_PER_RUN; f += 1) {
      const offset = Math.floor((f / SCROLL_FRAMES_PER_RUN) * maxOffset);
      const frameStart = process.hrtime.bigint();
      const windowSlice = sliceVirtualWindow(largeIndexed, offset, VIEWPORT_ROWS);
      frameTimes.push(elapsedMs(frameStart));
      scrollChecksum += windowSlice.checksum;
    }
    if (scrollChecksum < 0) {
      throw new Error('Unexpected negative checksum');
    }
    frameTimes.sort((a, b) => a - b);
    const runFrameP95 = percentile(frameTimes, 95);

    if (i < warmup) {
      warmupMedium.push(medMs);
      warmupLarge.push(largeMs);
    } else {
      mediumMsSamples.push(medMs);
      largeMsSamples.push(largeMs);
      throughputSamples.push(linesPerSec);
      frameP95Samples.push(runFrameP95);
    }
  }

  const medSummary = summarizeSamples(mediumMsSamples, {
    warmupSamples: warmupMedium,
    unit: 'ms',
    direction: 'lower_is_better',
  });
  const largeSummary = summarizeSamples(largeMsSamples, {
    warmupSamples: warmupLarge,
    unit: 'ms',
    direction: 'lower_is_better',
  });
  const throughputSummary = summarizeSamples(throughputSamples, {
    unit: 'lines/s',
    direction: 'higher_is_better',
    decimals: 0,
  });
  const frameP95Summary = summarizeSamples(frameP95Samples, {
    unit: 'ms',
    direction: 'lower_is_better',
    decimals: 4,
  });

  const within60fps = frameP95Summary.p95 <= FRAME_BUDGET_60FPS_MS;
  const countsExact =
    lastMediumStats?.files === 50 &&
    lastMediumStats?.changedLines === 5000 &&
    lastLargeStats?.files === 200 &&
    lastLargeStats?.changedLines === 20000;

  return {
    id,
    name,
    description,
    mode,
    metrics: {
      parse_index_50f_ms: medSummary,
      parse_index_200f_ms: largeSummary,
      throughput_lines_per_sec: throughputSummary,
      virtual_frame_p95_ms: frameP95Summary,
    },
    checks: [
      {
        name: 'Within 60 fps frame budget (16.67 ms)',
        passed: within60fps,
        detail: `virtual window p95=${frameP95Summary.p95.toFixed(4)} ms vs ${FRAME_BUDGET_60FPS_MS} ms target`,
      },
      {
        name: 'Exact multi-file diff parse integrity',
        passed: countsExact,
        detail: `medium=${lastMediumStats.files}f/${lastMediumStats.changedLines}L, large=${lastLargeStats.files}f/${lastLargeStats.changedLines}L`,
      },
    ],
    highlights: [
      `200 files / 20,000 changed lines (${lastLargeStats.totalRows} total rows) parsed & indexed in p50=${largeSummary.p50.toFixed(2)} ms (${round(throughputSummary.p50, 0).toLocaleString('en-US')} lines/sec)`,
      `Virtualized ${VIEWPORT_ROWS}-row viewport scroll slice p95: ${frameP95Summary.p95.toFixed(4)} ms (${within60fps ? 'well within' : 'exceeds'} 16.67 ms 60 fps budget)`,
    ],
    metadata: {
      frameBudgetMs: FRAME_BUDGET_60FPS_MS,
      viewportRows: VIEWPORT_ROWS,
      scrollFramesPerRun: SCROLL_FRAMES_PER_RUN,
      mediumWorkload: lastMediumStats,
      largeWorkload: lastLargeStats,
    },
  };
}
