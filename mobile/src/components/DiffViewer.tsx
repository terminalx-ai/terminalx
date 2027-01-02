/**
 * Mobile Git Diff & Workspace File Viewer wired to `@terminalx/portable`
 * (`workspaceGit.ts` and `workspaceFiles.ts`).
 *
 * Supports unified and split hunk rendering, old/new line numbers, syntax
 * highlighting, expandable context gaps, and directory/file tree navigation.
 *
 * MIT License — Adapted for TerminalX Mobile from Orca (`stablyai/orca`,
 * Copyright (c) 2026 Lovecast Inc., MIT License; see THIRD-PARTY-NOTICES.md)
 * mobile diff UX patterns.
 */
import { typography } from "@mobile/ui/typography";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from "react-native";
import { Check } from "lucide-react-native";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import {
  listRemoteDir,
  readRemoteFile,
  type PathScope,
  type RemoteDirEntry,
  type RemoteFile,
} from "@terminalx/portable/workspaceFiles";
import type { RemoteChangedFile, RemoteGit } from "@terminalx/portable/workspaceGit";
import type {
  ReviewAddCommentParams,
  ReviewComment,
  ReviewCommentSide,
} from "../data/phase2-types";
import { formatWorkspaceRpcError } from "../data/workspace-rpc";
import { useTheme } from "../ui/theme";
import {
  CodeView,
  DARK_SYNTAX,
  LIGHT_SYNTAX,
  MONO_FONT,
  detectLanguageFromPath,
  tokenizeCodeLine,
  type CodeLineTone,
  type CodeRow,
  type SyntaxTokenKind,
} from "./CodeView";
import { ImageDiffView, isImagePath } from "./ImageDiffView";
import { InlineCommentBubble } from "./review/InlineCommentBubble";
import { InlineCommentComposer } from "./review/InlineCommentComposer";

export type DiffLineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  oldNumber: number | null;
  newNumber: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface ParsedFileDiff {
  path: string;
  oldPath?: string;
  status?: RemoteChangedFile["status"];
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  /** Optional full before/after file lines for expanding collapsed context gaps. */
  beforeLines?: string[];
  afterLines?: string[];
}

export interface SplitDiffPair {
  id: string;
  hunkHeader?: string;
  expandable?: { gapId: string; hiddenCount: number };
  left: DiffLine | null;
  right: DiffLine | null;
}

export interface FileTreeNode {
  name: string;
  path: string;
  kind: "directory" | "file";
  status?: RemoteChangedFile["status"];
  additions?: number;
  deletions?: number;
  children: FileTreeNode[];
}

export type DiffViewMode = "unified" | "split";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parses a standard unified git diff string into structured `DiffHunk[]` with
 * exact old/new line number mapping and addition/deletion counts.
 */
export function parseUnifiedDiff(patch: string, fallbackPath = ""): ParsedFileDiff {
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  let path = fallbackPath;
  let oldPath: string | undefined;
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;

  for (const raw of rawLines) {
    if (raw.startsWith("--- ")) {
      const candidate = raw.slice(4).trim().replace(/^a\//, "");
      if (candidate !== "/dev/null") oldPath = candidate;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const candidate = raw.slice(4).trim().replace(/^b\//, "");
      if (candidate !== "/dev/null") path = candidate;
      continue;
    }

    const headerMatch = HUNK_HEADER_RE.exec(raw);
    if (headerMatch) {
      const oldStart = Number(headerMatch[1]);
      const oldCount = headerMatch[2] === undefined ? 1 : Number(headerMatch[2]);
      const newStart = Number(headerMatch[3]);
      const newCount = headerMatch[4] === undefined ? 1 : Number(headerMatch[4]);
      current = {
        header: raw,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      hunks.push(current);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!current) continue;
    if (raw.startsWith("\\ No newline at end of file")) continue;

    if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", text: raw.slice(1), oldNumber: null, newNumber: newLine });
      newLine += 1;
      additions += 1;
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "del", text: raw.slice(1), oldNumber: oldLine, newNumber: null });
      oldLine += 1;
      deletions += 1;
    } else if (raw.startsWith(" ")) {
      current.lines.push({ kind: "context", text: raw.slice(1), oldNumber: oldLine, newNumber: newLine });
      oldLine += 1;
      newLine += 1;
    }
  }

  return {
    path,
    ...(oldPath && oldPath !== path ? { oldPath } : {}),
    additions,
    deletions,
    hunks,
  };
}

function splitSourceLines(text: string | null): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Computes line-level diff hunks directly from `before` and `after` file text
 * (as returned by `@terminalx/portable`'s `RemoteGit.fileContents()`).
 */
export function buildDiffFromContents(
  path: string,
  before: string | null,
  after: string | null,
  options: { contextLines?: number; status?: RemoteChangedFile["status"]; oldPath?: string } = {},
): ParsedFileDiff {
  const contextLines = options.contextLines ?? 3;
  const beforeLines = splitSourceLines(before);
  const afterLines = splitSourceLines(after);

  // Linear-space Myers diff over lines with a bounded fallback for pathological rewrites.
  const ops = computeLineOps(beforeLines, afterLines);
  let additions = 0;
  let deletions = 0;
  const allLines: DiffLine[] = [];
  let oldNum = 1;
  let newNum = 1;
  for (const op of ops) {
    if (op.kind === "context") {
      allLines.push({ kind: "context", text: op.text, oldNumber: oldNum++, newNumber: newNum++ });
    } else if (op.kind === "del") {
      allLines.push({ kind: "del", text: op.text, oldNumber: oldNum++, newNumber: null });
      deletions += 1;
    } else {
      allLines.push({ kind: "add", text: op.text, oldNumber: null, newNumber: newNum++ });
      additions += 1;
    }
  }

  const changedIndices: number[] = [];
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i].kind !== "context") changedIndices.push(i);
  }

  if (changedIndices.length === 0) {
    return {
      path,
      ...(options.oldPath ? { oldPath: options.oldPath } : {}),
      ...(options.status ? { status: options.status } : {}),
      additions: 0,
      deletions: 0,
      hunks: [],
      beforeLines,
      afterLines,
    };
  }

  // Group changed indices into hunks with `contextLines` padding.
  const ranges: [number, number][] = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(allLines.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: DiffHunk[] = ranges.map(([start, end]) => {
    const slice = allLines.slice(start, end + 1);
    const oldNums = slice.map((l) => l.oldNumber).filter((n): n is number => n !== null);
    const newNums = slice.map((l) => l.newNumber).filter((n): n is number => n !== null);
    const oldStart = oldNums[0] ?? 1;
    const newStart = newNums[0] ?? 1;
    const oldCount = oldNums.length;
    const newCount = newNums.length;
    return {
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldStart,
      oldCount,
      newStart,
      newCount,
      lines: slice,
    };
  });

  return {
    path,
    ...(options.oldPath ? { oldPath: options.oldPath } : {}),
    ...(options.status ? { status: options.status } : {}),
    additions,
    deletions,
    hunks,
    beforeLines,
    afterLines,
  };
}

/**
 * Maximum edit distance explored by linear-space Myers before degrading to
 * delete-all + add-all on the differing middle region (matches `src/lib/diff.ts`).
 */
const MYERS_MAX_D = 2000;

interface LineOp {
  kind: DiffLineKind;
  text: string;
}

interface MiddleSnake {
  xStart: number;
  yStart: number;
  xEnd: number;
  yEnd: number;
  editBefore: boolean;
  editKind: "del" | "add";
  leftBudget: number;
  rightBudget: number;
}

/**
 * Finds a middle snake of an optimal edit script between `a[aStart..aEnd]` and
 * `b[bStart..bEnd]` using Myers' O((N + M) · D) linear-space bidirectional
 * search (counterpart to desktop `src/lib/diff.ts`). Returns `null` when the
 * shortest edit distance exceeds `maxD`.
 *
 * Precondition: `aEnd > aStart`, `bEnd > bStart`, and common prefix/suffix have
 * already been stripped (`a[aStart] !== b[bStart]`, `a[aEnd-1] !== b[bEnd-1]`).
 */
function findMiddleSnake(
  a: string[],
  aStart: number,
  aEnd: number,
  b: string[],
  bStart: number,
  bEnd: number,
  maxD: number,
  vf: Int32Array,
  vb: Int32Array,
): MiddleSnake | null {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const limit = Math.min(Math.ceil((n + m) / 2), Math.ceil(maxD / 2));
  const offset = limit + 1;

  // d = 0: prefix/suffix are already stripped so both snakes have length 0.
  vf[offset] = 0;
  vb[offset] = 0;

  for (let d = 1; d <= limit; d++) {
    // Forward step reaches edit distance d (overlap gives total distance 2d - 1).
    if (2 * d - 1 <= maxD) {
      for (let k = -d; k <= d; k += 2) {
        let downValid = false;
        let downX = -1;
        if (k !== d) {
          const prevX = vf[k + 1 + offset];
          if (prevX >= 0 && prevX <= n && prevX - k <= m) {
            downValid = true;
            downX = prevX;
          }
        }
        let rightValid = false;
        let rightX = -1;
        if (k !== -d) {
          const prevX = vf[k - 1 + offset];
          if (prevX >= 0 && prevX + 1 <= n && prevX + 1 - k <= m) {
            rightValid = true;
            rightX = prevX + 1;
          }
        }
        if (!downValid && !rightValid) {
          vf[k + offset] = -1;
          continue;
        }
        const down = downValid && (!rightValid || downX >= rightX);
        const xStart = down ? downX : rightX;
        const yStart = xStart - k;
        let x = xStart;
        let y = yStart;
        while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
          x += 1;
          y += 1;
        }
        vf[k + offset] = x;

        if (odd) {
          const c = delta - k;
          if (c >= -(d - 1) && c <= d - 1) {
            const bu = vb[c + offset];
            if (bu >= 0 && x + bu >= n) {
              return {
                xStart,
                yStart,
                xEnd: x,
                yEnd: y,
                editBefore: true,
                editKind: down ? "add" : "del",
                leftBudget: d - 1,
                rightBudget: d - 1,
              };
            }
          }
        }
      }
    }

    // Backward step reaches edit distance d (overlap gives total distance 2d).
    if (2 * d <= maxD) {
      for (let c = -d; c <= d; c += 2) {
        let upValid = false;
        let upU = -1;
        if (c !== d) {
          const prevU = vb[c + 1 + offset];
          if (prevU >= 0 && prevU <= n && prevU - c <= m) {
            upValid = true;
            upU = prevU;
          }
        }
        let leftValid = false;
        let leftU = -1;
        if (c !== -d) {
          const prevU = vb[c - 1 + offset];
          if (prevU >= 0 && prevU + 1 <= n && prevU + 1 - c <= m) {
            leftValid = true;
            leftU = prevU + 1;
          }
        }
        if (!upValid && !leftValid) {
          vb[c + offset] = -1;
          continue;
        }
        const up = upValid && (!leftValid || upU >= leftU);
        const uStart = up ? upU : leftU;
        const vStart = uStart - c;
        let u = uStart;
        let v = vStart;
        while (u < n && v < m && a[aEnd - 1 - u] === b[bEnd - 1 - v]) {
          u += 1;
          v += 1;
        }
        vb[c + offset] = u;

        if (!odd) {
          const k = delta - c;
          if (k >= -d && k <= d) {
            const fx = vf[k + offset];
            if (fx >= 0 && fx + u >= n) {
              return {
                xStart: n - u,
                yStart: m - v,
                xEnd: n - uStart,
                yEnd: m - vStart,
                editBefore: false,
                editKind: up ? "add" : "del",
                leftBudget: d,
                rightBudget: d - 1,
              };
            }
          }
        }
      }
    }
  }

  return null;
}

function diffSliceMyers(
  a: string[],
  aStart: number,
  aEnd: number,
  b: string[],
  bStart: number,
  bEnd: number,
  maxD: number,
  vf: Int32Array,
  vb: Int32Array,
  out: LineOp[],
): void {
  // Trim common prefix and suffix on every subproblem so large unchanged spans cost O(1) space.
  let prefix = 0;
  const maxCommon = Math.min(aEnd - aStart, bEnd - bStart);
  while (prefix < maxCommon && a[aStart + prefix] === b[bStart + prefix]) {
    prefix += 1;
  }
  for (let i = 0; i < prefix; i++) {
    out.push({ kind: "context", text: a[aStart + i] });
  }
  aStart += prefix;
  bStart += prefix;

  let suffix = 0;
  const maxTail = Math.min(aEnd - aStart, bEnd - bStart);
  while (suffix < maxTail && a[aEnd - 1 - suffix] === b[bEnd - 1 - suffix]) {
    suffix += 1;
  }
  const midAEnd = aEnd - suffix;
  const midBEnd = bEnd - suffix;

  const n = midAEnd - aStart;
  const m = midBEnd - bStart;

  if (n === 0) {
    for (let j = bStart; j < midBEnd; j++) out.push({ kind: "add", text: b[j] });
  } else if (m === 0) {
    for (let i = aStart; i < midAEnd; i++) out.push({ kind: "del", text: a[i] });
  } else {
    const snake = maxD >= 1 ? findMiddleSnake(a, aStart, midAEnd, b, bStart, midBEnd, maxD, vf, vb) : null;
    if (!snake) {
      for (let i = aStart; i < midAEnd; i++) out.push({ kind: "del", text: a[i] });
      for (let j = bStart; j < midBEnd; j++) out.push({ kind: "add", text: b[j] });
    } else if (snake.editBefore) {
      const leftAEnd = aStart + (snake.editKind === "del" ? snake.xStart - 1 : snake.xStart);
      const leftBEnd = bStart + (snake.editKind === "add" ? snake.yStart - 1 : snake.yStart);
      diffSliceMyers(a, aStart, leftAEnd, b, bStart, leftBEnd, snake.leftBudget, vf, vb, out);
      if (snake.editKind === "del") {
        out.push({ kind: "del", text: a[leftAEnd] });
      } else {
        out.push({ kind: "add", text: b[leftBEnd] });
      }
      for (let i = snake.xStart; i < snake.xEnd; i++) {
        out.push({ kind: "context", text: a[aStart + i] });
      }
      diffSliceMyers(a, aStart + snake.xEnd, midAEnd, b, bStart + snake.yEnd, midBEnd, snake.rightBudget, vf, vb, out);
    } else {
      diffSliceMyers(a, aStart, aStart + snake.xStart, b, bStart, bStart + snake.yStart, snake.leftBudget, vf, vb, out);
      for (let i = snake.xStart; i < snake.xEnd; i++) {
        out.push({ kind: "context", text: a[aStart + i] });
      }
      if (snake.editKind === "del") {
        out.push({ kind: "del", text: a[aStart + snake.xEnd] });
        diffSliceMyers(a, aStart + snake.xEnd + 1, midAEnd, b, bStart + snake.yEnd, midBEnd, snake.rightBudget, vf, vb, out);
      } else {
        out.push({ kind: "add", text: b[bStart + snake.yEnd] });
        diffSliceMyers(a, aStart + snake.xEnd, midAEnd, b, bStart + snake.yEnd + 1, midBEnd, snake.rightBudget, vf, vb, out);
      }
    }
  }

  for (let i = 0; i < suffix; i++) {
    out.push({ kind: "context", text: a[midAEnd + i] });
  }
}

/**
 * Places deletions before additions inside each contiguous non-context run so
 * unified hunks match git output and split view aligns replacements side-by-side.
 */
function normalizeChangeRuns(ops: LineOp[]): void {
  let i = 0;
  while (i < ops.length) {
    if (ops[i].kind === "context") {
      i += 1;
      continue;
    }
    const start = i;
    let seenAdd = false;
    let needsSort = false;
    while (i < ops.length && ops[i].kind !== "context") {
      if (ops[i].kind === "add") seenAdd = true;
      else if (seenAdd) needsSort = true;
      i += 1;
    }
    if (needsSort) {
      const dels: LineOp[] = [];
      const adds: LineOp[] = [];
      for (let k = start; k < i; k++) {
        if (ops[k].kind === "del") dels.push(ops[k]);
        else adds.push(ops[k]);
      }
      let pos = start;
      for (const op of dels) ops[pos++] = op;
      for (const op of adds) ops[pos++] = op;
    }
  }
}

function computeLineOps(a: string[], b: string[], maxD = MYERS_MAX_D): LineOp[] {
  const out: LineOp[] = [];
  if (a.length === 0) {
    for (let j = 0; j < b.length; j++) out.push({ kind: "add", text: b[j] });
    return out;
  }
  if (b.length === 0) {
    for (let i = 0; i < a.length; i++) out.push({ kind: "del", text: a[i] });
    return out;
  }
  const budget = Math.min(a.length + b.length, maxD);
  const halfMax = Math.ceil(budget / 2);
  const bufSize = 2 * halfMax + 3;
  const vf = new Int32Array(bufSize);
  const vb = new Int32Array(bufSize);
  diffSliceMyers(a, 0, a.length, b, 0, b.length, budget, vf, vb, out);
  normalizeChangeRuns(out);
  return out;
}

export interface DiffTones {
  add: CodeLineTone;
  del: CodeLineTone;
}

export function diffTones(isLight: boolean): DiffTones {
  return isLight
    ? {
        add: { row: "#dafbe1", gutter: "#ccffd8", fg: "#116329" },
        del: { row: "#ffebe9", gutter: "#ffd7d5", fg: "#82071e" },
      }
    : {
        add: { row: "rgba(46, 160, 67, 0.16)", gutter: "rgba(46, 160, 67, 0.28)", fg: "#56d364" },
        del: { row: "rgba(248, 81, 73, 0.16)", gutter: "rgba(248, 81, 73, 0.28)", fg: "#ff7b72" },
      };
}

/**
 * Converts a `ParsedFileDiff` into `CodeRow[]` for unified rendering,
 * including expandable context gap rows when lines between hunks are hidden.
 */
export function buildUnifiedDiffRows(
  diff: ParsedFileDiff,
  options: {
    tones: DiffTones;
    expandedGapIds?: ReadonlySet<string>;
    language?: string | null;
  },
): CodeRow[] {
  const expanded = options.expandedGapIds ?? new Set<string>();
  const rows: CodeRow[] = [];

  let prevNewEnd = 0;
  let prevOldEnd = 0;

  diff.hunks.forEach((hunk, hunkIndex) => {
    // Leading or inter-hunk hidden context gap
    const gapNewStart = prevNewEnd + 1;
    const gapNewEnd = hunk.newStart - 1;
    const gapOldStart = prevOldEnd + 1;
    const hiddenCount = Math.max(0, gapNewEnd - gapNewStart + 1);
    const gapId = `gap-${hunkIndex}`;

    if (hiddenCount > 0) {
      if (expanded.has(gapId) && diff.afterLines) {
        for (let offset = 0; offset < hiddenCount; offset++) {
          const newNumber = gapNewStart + offset;
          const oldNumber = gapOldStart + offset;
          const text = diff.afterLines[newNumber - 1] ?? "";
          rows.push({
            id: `${gapId}-line-${newNumber}`,
            number: newNumber,
            oldNumber,
            newNumber,
            text,
            sign: " ",
            tone: null,
            dim: true,
          });
        }
      } else if (diff.afterLines) {
        rows.push({
          id: gapId,
          number: null,
          text: "",
          expandable: { gapId, hiddenCount },
        });
      }
    }

    rows.push({
      id: `hunk-${hunkIndex}`,
      number: null,
      text: hunk.header,
      hunk: true,
    });

    hunk.lines.forEach((line, lineIndex) => {
      rows.push({
        id: `hunk-${hunkIndex}-line-${lineIndex}`,
        number: line.kind === "del" ? line.oldNumber : line.newNumber,
        oldNumber: line.oldNumber,
        newNumber: line.newNumber,
        text: line.text,
        sign: line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ",
        tone: line.kind === "add" ? options.tones.add : line.kind === "del" ? options.tones.del : null,
        dim: line.kind === "context",
      });
    });

    prevOldEnd = hunk.oldStart + Math.max(0, hunk.oldCount - 1);
    prevNewEnd = hunk.newStart + Math.max(0, hunk.newCount - 1);
  });

  // Trailing hidden context after the last hunk
  if (diff.afterLines && prevNewEnd > 0 && prevNewEnd < diff.afterLines.length) {
    const gapId = "gap-trailing";
    const hiddenCount = diff.afterLines.length - prevNewEnd;
    if (expanded.has(gapId)) {
      for (let offset = 1; offset <= hiddenCount; offset++) {
        const newNumber = prevNewEnd + offset;
        const oldNumber = prevOldEnd + offset;
        const text = diff.afterLines[newNumber - 1] ?? "";
        rows.push({
          id: `${gapId}-line-${newNumber}`,
          number: newNumber,
          oldNumber,
          newNumber,
          text,
          sign: " ",
          tone: null,
          dim: true,
        });
      }
    } else {
      rows.push({
        id: gapId,
        number: null,
        text: "",
        expandable: { gapId, hiddenCount },
      });
    }
  }

  return rows;
}

/**
 * Pairs removed and added lines within each hunk for side-by-side split view.
 */
export function buildSplitDiffPairs(
  diff: ParsedFileDiff,
  expandedGapIds?: ReadonlySet<string>,
): SplitDiffPair[] {
  const expanded = expandedGapIds ?? new Set<string>();
  const pairs: SplitDiffPair[] = [];
  let prevNewEnd = 0;
  let prevOldEnd = 0;

  diff.hunks.forEach((hunk, hunkIndex) => {
    const gapNewStart = prevNewEnd + 1;
    const gapNewEnd = hunk.newStart - 1;
    const gapOldStart = prevOldEnd + 1;
    const hiddenCount = Math.max(0, gapNewEnd - gapNewStart + 1);
    const gapId = `gap-${hunkIndex}`;

    if (hiddenCount > 0 && diff.afterLines) {
      if (expanded.has(gapId)) {
        for (let offset = 0; offset < hiddenCount; offset++) {
          const newNumber = gapNewStart + offset;
          const oldNumber = gapOldStart + offset;
          const text = diff.afterLines[newNumber - 1] ?? "";
          const ctx: DiffLine = { kind: "context", text, oldNumber, newNumber };
          pairs.push({ id: `${gapId}-split-${newNumber}`, left: ctx, right: ctx });
        }
      } else {
        pairs.push({ id: gapId, expandable: { gapId, hiddenCount }, left: null, right: null });
      }
    }

    pairs.push({ id: `split-hunk-${hunkIndex}`, hunkHeader: hunk.header, left: null, right: null });

    let i = 0;
    while (i < hunk.lines.length) {
      const line = hunk.lines[i];
      if (line.kind === "context") {
        pairs.push({ id: `split-${hunkIndex}-${i}`, left: line, right: line });
        i += 1;
        continue;
      }
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < hunk.lines.length && hunk.lines[i].kind === "del") dels.push(hunk.lines[i++]);
      while (i < hunk.lines.length && hunk.lines[i].kind === "add") adds.push(hunk.lines[i++]);
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k++) {
        pairs.push({
          id: `split-${hunkIndex}-${i}-pair-${k}`,
          left: dels[k] ?? null,
          right: adds[k] ?? null,
        });
      }
    }

    prevOldEnd = hunk.oldStart + Math.max(0, hunk.oldCount - 1);
    prevNewEnd = hunk.newStart + Math.max(0, hunk.newCount - 1);
  });

  return pairs;
}

/**
 * Builds a sorted directory/file tree from `@terminalx/portable`'s `RemoteChangedFile[]`.
 */
export function buildChangedFileTree(files: readonly RemoteChangedFile[]): FileTreeNode[] {
  const root: FileTreeNode[] = [];
  const dirMap = new Map<string, FileTreeNode>();

  const ensureDir = (dirPath: string): FileTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    const name = parts[parts.length - 1];
    const node: FileTreeNode = { name, path: dirPath, kind: "directory", children: [] };
    dirMap.set(dirPath, node);
    if (parts.length === 1) {
      root.push(node);
    } else {
      ensureDir(parts.slice(0, -1).join("/")).children.push(node);
    }
    return node;
  };

  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    const name = parts[parts.length - 1] ?? file.path;
    const fileNode: FileTreeNode = {
      name,
      path: file.path,
      kind: "file",
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      children: [],
    };
    if (parts.length <= 1) {
      root.push(fileNode);
    } else {
      ensureDir(parts.slice(0, -1).join("/")).children.push(fileNode);
    }
  }

  const sortNodes = (nodes: FileTreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      if (node.children.length > 0) sortNodes(node.children);
    }
  };
  sortNodes(root);
  return root;
}

/** Loads a changed file's diff via `@terminalx/portable/workspaceGit`'s `RemoteGit`. */
export async function loadRemoteFileDiff(
  git: RemoteGit,
  file: RemoteChangedFile,
  base: string,
  head: string | null = null,
): Promise<ParsedFileDiff> {
  const contents = await git.fileContents(file.path, base, head);
  return buildDiffFromContents(file.path, contents.before, contents.after, {
    status: file.status,
    oldPath: file.oldPath,
  });
}

/** Loads a workspace file via `@terminalx/portable/workspaceFiles`'s `readRemoteFile`. */
export async function loadWorkspaceFileRows(
  client: WorkspaceRpcClient,
  path: string,
  scope: PathScope = {},
): Promise<{ file: RemoteFile; rows: CodeRow[]; language: string | null }> {
  const file = await readRemoteFile(client, path, scope);
  const language = detectLanguageFromPath(file.path);
  const lines = splitSourceLines(file.text);
  const rows: CodeRow[] = lines.map((text, index) => ({
    id: `${file.path}:${index + 1}`,
    number: index + 1,
    text,
  }));
  return { file, rows, language };
}

/** Lists a remote directory via `@terminalx/portable/workspaceFiles`'s `listRemoteDir`. */
export async function loadWorkspaceDirectory(
  client: WorkspaceRpcClient,
  path: string,
  scope: PathScope = {},
): Promise<RemoteDirEntry[]> {
  const listing = await listRemoteDir(client, path, scope);
  return [...listing.entries].sort((a, b) => {
    if (a.kind === "directory" && b.kind !== "directory") return -1;
    if (a.kind !== "directory" && b.kind === "directory") return 1;
    return a.name.localeCompare(b.name);
  });
}

export interface DiffViewerProps {
  /** Pre-parsed diff, unified patch string, or before/after file contents. */
  diff?: ParsedFileDiff;
  patch?: string;
  path?: string;
  before?: string | null;
  after?: string | null;
  /** Optional list of changed files for built-in file tree navigation. */
  files?: readonly RemoteChangedFile[];
  selectedPath?: string;
  onSelectFile?: (file: RemoteChangedFile) => void;
  /** Optional `RemoteGit` client to automatically load file diffs when selecting from `files`. */
  git?: RemoteGit;
  baseRef?: string;
  headRef?: string | null;
  initialMode?: DiffViewMode;
  wrap?: boolean;
  transport?: () => "direct" | "relay" | null;
  /** PRO-635: Inline review comments for this diff or across the session. */
  comments?: readonly ReviewComment[];
  /** PRO-635: Optional pre-grouped review comments by path. */
  commentsByPath?: ReadonlyMap<string, ReviewComment[]>;
  /** PRO-635: Enables tappable line gutter + composer + comment edit/delete (Driver + `diffReview`). */
  canComment?: boolean;
  /** PRO-635: Mutation-in-progress state for review actions. */
  reviewBusy?: boolean;
  /** PRO-635: Adds a new inline review comment anchored to `(path, line, side)`. */
  onAddComment?: (params: Omit<ReviewAddCommentParams, "sessionId">) => Promise<boolean | void> | boolean | void;
  /** PRO-635: Updates an existing inline review comment. */
  onUpdateComment?: (id: string, revision: number, note: string) => Promise<boolean | void> | boolean | void;
  /** PRO-635: Deletes an existing inline review comment. */
  onDeleteComment?: (id: string, revision: number) => Promise<boolean | void> | boolean | void;
  /** PRO-635: Set of file paths currently marked as reviewed. */
  reviewedPaths?: ReadonlySet<string>;
  /** PRO-635: Whether the user can toggle per-file reviewed checkboxes (Driver + `diffReview`). */
  canToggleReviewed?: boolean;
  /** PRO-635: Toggles reviewed state for a file path. */
  onToggleReviewed?: (path: string, reviewed: boolean) => void;
}

/**
 * Interactive mobile DiffViewer with unified/split toggle, expandable context,
 * syntax highlighting, line numbers, and changed-file tree navigation.
 */
export function DiffViewer({
  diff: explicitDiff,
  patch,
  path = "",
  before,
  after,
  files,
  selectedPath,
  onSelectFile,
  git,
  baseRef = "HEAD",
  headRef = null,
  initialMode = "unified",
  wrap = false,
  transport,
  comments,
  commentsByPath,
  canComment = false,
  reviewBusy = false,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  reviewedPaths,
  canToggleReviewed = false,
  onToggleReviewed,
}: DiffViewerProps) {
  const { palette, name: themeName } = useTheme();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const [mode, setMode] = useState<DiffViewMode>(initialMode);
  const [treeOpen, setTreeOpen] = useState(false);
  const [expandedGaps, setExpandedGaps] = useState<Set<string>>(() => new Set());
  const [composerAnchor, setComposerAnchor] = useState<{
    path: string;
    line: number;
    side: ReviewCommentSide;
    lineText: string;
  } | null>(null);
  const [activeFile, setActiveFile] = useState<RemoteChangedFile | null>(() =>
    files?.find((f) => f.path === selectedPath) ?? files?.[0] ?? null,
  );

  useEffect(() => {
    if (!files || files.length === 0) {
      setActiveFile(null);
      return;
    }
    if (selectedPath) {
      const matched = files.find((f) => f.path === selectedPath);
      if (matched) {
        setActiveFile(matched);
        return;
      }
    }
    setActiveFile((current) => {
      if (current && files.some((f) => f.path === current.path)) return current;
      return files[0] ?? null;
    });
  }, [files, selectedPath]);

  const isActiveImage = Boolean(
    git &&
      !explicitDiff &&
      patch === undefined &&
      before === undefined &&
      after === undefined &&
      activeFile &&
      isImagePath(activeFile.path),
  );

  const requestKey =
    git && activeFile && !isActiveImage ? `${activeFile.path}:${baseRef}:${headRef ?? ""}` : null;
  const [loadState, setLoadState] = useState<{
    key: string | null;
    diff: ParsedFileDiff | null;
    error: string | null;
  }>({ key: null, diff: null, error: null });

  useEffect(() => {
    if (!git || !activeFile || !requestKey || isActiveImage) return;
    let cancelled = false;
    void loadRemoteFileDiff(git, activeFile, baseRef, headRef)
      .then((result) => {
        if (!cancelled) {
          setLoadState({ key: requestKey, diff: result, error: null });
          setExpandedGaps(new Set());
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          const formatted = formatWorkspaceRpcError(error, { transport: transport?.() ?? null });
          setLoadState({
            key: requestKey,
            diff: null,
            error: formatted.message || (error instanceof Error ? error.message : "Could not load file diff."),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [git, activeFile, baseRef, headRef, requestKey, isActiveImage, transport]);

  const loading = Boolean(requestKey && loadState.key !== requestKey);
  const loadedDiff = requestKey && loadState.key === requestKey ? loadState.diff : null;
  const loadError = requestKey && loadState.key === requestKey ? loadState.error : null;

  const resolvedDiff = useMemo<ParsedFileDiff | null>(() => {
    if (explicitDiff) return explicitDiff;
    if (loadedDiff) return loadedDiff;
    if (patch !== undefined) return parseUnifiedDiff(patch, path);
    if (before !== undefined || after !== undefined) {
      return buildDiffFromContents(path, before ?? null, after ?? null);
    }
    return null;
  }, [explicitDiff, loadedDiff, patch, path, before, after]);

  const language = useMemo(
    () => detectLanguageFromPath(resolvedDiff?.path ?? path),
    [resolvedDiff?.path, path],
  );

  const onExpandGap = useCallback((gapId: string) => {
    setExpandedGaps((prev) => {
      const next = new Set(prev);
      next.add(gapId);
      return next;
    });
  }, []);

  const unifiedRows = useMemo(
    () =>
      resolvedDiff && mode === "unified"
        ? buildUnifiedDiffRows(resolvedDiff, { tones, expandedGapIds: expandedGaps, language })
        : [],
    [resolvedDiff, mode, tones, expandedGaps, language],
  );

  const splitPairs = useMemo(
    () => (resolvedDiff && mode === "split" ? buildSplitDiffPairs(resolvedDiff, expandedGaps) : []),
    [resolvedDiff, mode, expandedGaps],
  );

  const fileTree = useMemo(
    () => (treeOpen && files ? buildChangedFileTree(files) : []),
    [treeOpen, files],
  );
  const activePath = activeFile?.path || resolvedDiff?.path || path || "";

  useEffect(() => {
    setComposerAnchor(null);
  }, [activePath]);

  const activeFileComments = useMemo<ReviewComment[]>(() => {
    if (!activePath) return [];
    if (commentsByPath) return commentsByPath.get(activePath) ?? [];
    if (comments) return comments.filter((c) => c.path === activePath);
    return [];
  }, [activePath, commentsByPath, comments]);

  const isActiveReviewed = Boolean(activePath && reviewedPaths?.has(activePath));

  const handlePressDiffLine = useCallback(
    (row: CodeRow) => {
      if (!canComment || !activePath || row.hunk || row.expandable) return;
      const side: ReviewCommentSide = row.sign === "−" ? "before" : "after";
      const line = side === "before" ? (row.oldNumber ?? row.number) : (row.newNumber ?? row.number);
      if (line === null) return;
      setComposerAnchor({ path: activePath, line, side, lineText: row.text });
    },
    [canComment, activePath],
  );

  const handleSubmitInlineComment = useCallback(
    async (note: string): Promise<boolean> => {
      if (!composerAnchor || !onAddComment) return false;
      const idx = unifiedRows.findIndex((r) =>
        composerAnchor.side === "before"
          ? r.sign !== "+" && r.oldNumber === composerAnchor.line
          : r.sign !== "−" && r.newNumber === composerAnchor.line,
      );
      const contextBefore =
        idx > 0
          ? unifiedRows
              .slice(Math.max(0, idx - 2), idx)
              .filter((r) => !r.hunk && !r.expandable)
              .map((r) => r.text)
          : [];
      const contextAfter =
        idx >= 0
          ? unifiedRows
              .slice(idx + 1, idx + 3)
              .filter((r) => !r.hunk && !r.expandable)
              .map((r) => r.text)
          : [];
      const ok = await onAddComment({
        path: composerAnchor.path,
        side: composerAnchor.side,
        startLine: composerAnchor.line,
        endLine: composerAnchor.line,
        lineText: composerAnchor.lineText,
        note,
        contextBefore,
        contextAfter,
      });
      if (ok !== false) {
        setComposerAnchor(null);
        return true;
      }
      return false;
    },
    [composerAnchor, onAddComment, unifiedRows],
  );

  const hasInlineReviewSurface = Boolean(
    canComment || activeFileComments.length > 0 || composerAnchor,
  );

  const renderAfterDiffRow = useCallback(
    (row: CodeRow) => {
      if (row.hunk || row.expandable) return null;
      const matchingComments = activeFileComments.filter((comment) =>
        comment.side === "before"
          ? row.sign !== "+" && row.oldNumber === comment.startLine
          : row.sign !== "−" && row.newNumber === comment.startLine,
      );
      const showComposer = Boolean(
        composerAnchor &&
          composerAnchor.path === activePath &&
          (composerAnchor.side === "before"
            ? row.sign !== "+" && row.oldNumber === composerAnchor.line
            : row.sign !== "−" && row.newNumber === composerAnchor.line),
      );
      if (matchingComments.length === 0 && !showComposer) return null;
      return (
        <View style={styles.inlineThreadContainer}>
          {matchingComments.map((comment) => (
            <InlineCommentBubble
              key={comment.id}
              comment={comment}
              canDrive={canComment}
              busy={reviewBusy}
              onUpdate={onUpdateComment}
              onDelete={onDeleteComment}
            />
          ))}
          {showComposer && composerAnchor ? (
            <InlineCommentComposer
              path={composerAnchor.path}
              line={composerAnchor.line}
              side={composerAnchor.side}
              lineText={composerAnchor.lineText}
              busy={reviewBusy}
              onSubmit={handleSubmitInlineComment}
              onCancel={() => setComposerAnchor(null)}
            />
          ) : null}
        </View>
      );
    },
    [
      activeFileComments,
      composerAnchor,
      activePath,
      canComment,
      reviewBusy,
      onUpdateComment,
      onDeleteComment,
      handleSubmitInlineComment,
    ],
  );

  const handleSelectFile = useCallback(
    (filePath: string) => {
      const target = files?.find((f) => f.path === filePath);
      if (!target) return;
      setActiveFile(target);
      setTreeOpen(false);
      onSelectFile?.(target);
    },
    [files, onSelectFile],
  );

  return (
    <View style={[styles.container, { backgroundColor: palette.page }]}>
      <View style={[styles.toolbar, { backgroundColor: palette.card, borderColor: palette.border }]}>
        <View style={styles.headerMeta}>
          <Text numberOfLines={1} style={[styles.pathTitle, { color: palette.ink }]}>
            {activePath || "Diff"}
          </Text>
          {resolvedDiff ? (
            <View style={styles.stats}>
              <Text style={[styles.statAdd, { color: tones.add.fg, backgroundColor: tones.add.row }]}>
                +{resolvedDiff.additions}
              </Text>
              <Text style={[styles.statDel, { color: tones.del.fg, backgroundColor: tones.del.row }]}>
                -{resolvedDiff.deletions}
              </Text>
            </View>
          ) : null}
        </View>
        <View style={styles.controls}>
          {reviewedPaths !== undefined && activePath ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel={
                isActiveReviewed
                  ? `Unmark ${activePath} as reviewed`
                  : `Mark ${activePath} as reviewed`
              }
              accessibilityState={{ checked: isActiveReviewed, disabled: !canToggleReviewed }}
              disabled={!canToggleReviewed}
              onPress={() => onToggleReviewed?.(activePath, !isActiveReviewed)}
              style={[
                styles.reviewedPill,
                {
                  backgroundColor: isActiveReviewed ? `${palette.success}24` : palette.raised,
                  borderColor: isActiveReviewed ? palette.success : palette.border,
                  opacity: canToggleReviewed ? 1 : 0.65,
                },
              ]}
            >
              <View
                style={[
                  styles.reviewedBox,
                  {
                    backgroundColor: isActiveReviewed ? palette.success : "transparent",
                    borderColor: isActiveReviewed ? palette.success : palette.muted,
                  },
                ]}
              >
                {isActiveReviewed ? <Check size={10} color={palette.page} /> : null}
              </View>
              <Text
                style={[
                  styles.pillText,
                  { color: isActiveReviewed ? palette.success : palette.ink },
                ]}
              >
                Reviewed
              </Text>
            </Pressable>
          ) : null}
          {files && files.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Toggle file tree"
              onPress={() => setTreeOpen((open) => !open)}
              style={[styles.pill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.pillText, { color: palette.ink }]}>
                Files ({files.length})
              </Text>
            </Pressable>
          ) : null}
          {!isActiveImage ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={mode === "unified" ? "Switch to split diff" : "Switch to unified diff"}
              onPress={() => setMode((m) => (m === "unified" ? "split" : "unified"))}
              style={[styles.pill, { backgroundColor: palette.raised, borderColor: palette.border }]}
            >
              <Text style={[styles.pillText, { color: palette.ink }]}>
                {mode === "unified" ? "Unified" : "Split"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {treeOpen && fileTree.length > 0 ? (
        <ScrollView
          accessibilityLabel="Changed files tree"
          style={[styles.treePanel, { backgroundColor: palette.card, borderColor: palette.border }]}
        >
          <FileTreeBranch
            nodes={fileTree}
            depth={0}
            selectedPath={activeFile?.path ?? resolvedDiff?.path}
            onSelect={handleSelectFile}
            tones={tones}
            reviewedPaths={reviewedPaths}
            canToggleReviewed={canToggleReviewed}
            onToggleReviewed={onToggleReviewed}
          />
        </ScrollView>
      ) : null}

      {isActiveImage && activeFile && git ? (
        <ImageDiffView
          path={activeFile.path}
          status={activeFile.status}
          git={git}
          baseRef={baseRef}
          headRef={headRef}
          transport={transport}
        />
      ) : loading ? (
        <View style={styles.stateBox}>
          <Text style={[styles.stateText, { color: palette.muted }]}>Loading diff…</Text>
        </View>
      ) : loadError ? (
        <View style={styles.stateBox}>
          <Text style={[styles.stateText, { color: palette.danger }]}>{loadError}</Text>
        </View>
      ) : !resolvedDiff || resolvedDiff.hunks.length === 0 ? (
        <View style={styles.stateBox}>
          <Text style={[styles.stateText, { color: palette.muted }]}>No changes to display.</Text>
        </View>
      ) : mode === "unified" ? (
        <CodeView
          rows={unifiedRows}
          language={language}
          dualGutter
          wrap={wrap}
          onExpandGap={onExpandGap}
          onPressLine={canComment ? handlePressDiffLine : undefined}
          renderAfterRow={hasInlineReviewSurface ? renderAfterDiffRow : undefined}
          accessibilityLabel="Unified diff"
        />
      ) : (
        <SplitDiffSurface
          pairs={splitPairs}
          tones={tones}
          isLight={isLight}
          language={language}
          onExpandGap={onExpandGap}
        />
      )}
    </View>
  );
}

function FileTreeBranch({
  nodes,
  depth,
  selectedPath,
  onSelect,
  tones,
  reviewedPaths,
  canToggleReviewed,
  onToggleReviewed,
}: {
  nodes: FileTreeNode[];
  depth: number;
  selectedPath?: string;
  onSelect: (path: string) => void;
  tones: DiffTones;
  reviewedPaths?: ReadonlySet<string>;
  canToggleReviewed?: boolean;
  onToggleReviewed?: (path: string, reviewed: boolean) => void;
}) {
  const { palette } = useTheme();
  return (
    <>
      {nodes.map((node) => (
        <View key={node.path}>
          {node.kind === "directory" ? (
            <>
              <View style={[styles.treeRow, { paddingLeft: 12 + depth * 14 }]}>
                <Text style={[styles.treeDir, { color: palette.muted }]}>{node.name}/</Text>
              </View>
              <FileTreeBranch
                nodes={node.children}
                depth={depth + 1}
                selectedPath={selectedPath}
                onSelect={onSelect}
                tones={tones}
                reviewedPaths={reviewedPaths}
                canToggleReviewed={canToggleReviewed}
                onToggleReviewed={onToggleReviewed}
              />
            </>
          ) : (
            <View
              style={[
                styles.treeRow,
                { paddingLeft: 12 + depth * 14 },
                selectedPath === node.path ? { backgroundColor: palette.selected } : undefined,
              ]}
            >
              {reviewedPaths !== undefined ? (
                <Pressable hitSlop={13}
                  accessibilityRole="checkbox"
                  accessibilityLabel={`Toggle reviewed for ${node.path}`}
                  accessibilityState={{ checked: reviewedPaths.has(node.path), disabled: !canToggleReviewed }}
                  disabled={!canToggleReviewed}
                  onPress={() => onToggleReviewed?.(node.path, !reviewedPaths.has(node.path))}
                  style={[
                    styles.treeCheckbox,
                    {
                      backgroundColor: reviewedPaths.has(node.path) ? palette.success : "transparent",
                      borderColor: reviewedPaths.has(node.path) ? palette.success : palette.border,
                    },
                  ]}
                >
                  {reviewedPaths.has(node.path) ? <Check size={11} color={palette.page} /> : null}
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open diff for ${node.path}`}
                onPress={() => onSelect(node.path)}
                style={styles.treeFilePressable}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    styles.treeFile,
                    { color: palette.ink },
                    reviewedPaths?.has(node.path) ? styles.treeFileReviewed : undefined,
                  ]}
                >
                  {node.name}
                </Text>
                <Text style={styles.treeCounts}>
                  {node.additions ? <Text style={{ color: tones.add.fg }}>+{node.additions} </Text> : null}
                  {node.deletions ? <Text style={{ color: tones.del.fg }}>-{node.deletions}</Text> : null}
                </Text>
              </Pressable>
            </View>
          )}
        </View>
      ))}
    </>
  );
}

const SPLIT_ROW_HEIGHT = 21;
const SPLIT_HUNK_HEIGHT = 30;
const SPLIT_PANE_WIDTH = 296;
const SPLIT_ROW_WIDTH = SPLIT_PANE_WIDTH * 2;

const splitPairKeyExtractor = (pair: SplitDiffPair) => pair.id;

const SplitDiffRow = memo(function SplitDiffRow({
  pair,
  tones,
  syntaxColors,
  language,
  borderColor,
  raisedColor,
  mutedColor,
  accentColor,
  onExpandGap,
}: {
  pair: SplitDiffPair;
  tones: DiffTones;
  syntaxColors: Record<SyntaxTokenKind, string>;
  language: string | null;
  borderColor: string;
  raisedColor: string;
  mutedColor: string;
  accentColor: string;
  onExpandGap: (gapId: string) => void;
}) {
  const leftTokens = useMemo(
    () => (pair.left ? tokenizeCodeLine(pair.left.text, language) : null),
    [pair.left, language],
  );
  const rightTokens = useMemo(() => {
    if (!pair.right) return null;
    if (pair.right === pair.left) return leftTokens;
    return tokenizeCodeLine(pair.right.text, language);
  }, [pair.left, pair.right, leftTokens, language]);

  if (pair.expandable) {
    const label = `Expand ${pair.expandable.hiddenCount} hidden line${pair.expandable.hiddenCount === 1 ? "" : "s"}`;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        testID={`expand-gap-${pair.expandable.gapId}`}
        onPress={() => onExpandGap(pair.expandable!.gapId)}
        style={[styles.splitHunk, { backgroundColor: raisedColor, borderColor }]}
      >
        <Text numberOfLines={1} style={[styles.splitExpandText, { color: accentColor }]}>
          ⋯ {label}
        </Text>
      </Pressable>
    );
  }
  if (pair.hunkHeader) {
    return (
      <View style={[styles.splitHunk, { backgroundColor: raisedColor, borderColor }]}>
        <Text numberOfLines={1} style={[styles.splitHunkText, { color: mutedColor }]}>
          {pair.hunkHeader}
        </Text>
      </View>
    );
  }

  const leftTone = pair.left?.kind === "del" ? tones.del : null;
  const rightTone = pair.right?.kind === "add" ? tones.add : null;
  const leftEmpty = pair.left === null;
  const rightEmpty = pair.right === null;
  return (
    <View style={styles.splitRow}>
      <View
        style={[
          styles.splitPane,
          { borderColor },
          leftTone ? { backgroundColor: leftTone.row } : leftEmpty ? { backgroundColor: raisedColor } : undefined,
        ]}
      >
        <View
          style={[
            styles.splitGutter,
            { borderRightColor: borderColor },
            leftTone ? { backgroundColor: leftTone.gutter } : undefined,
          ]}
        >
          <Text style={[styles.splitNum, { color: leftTone ? leftTone.fg : mutedColor }]}>
            {pair.left?.oldNumber ?? ""}
          </Text>
          <Text style={[styles.splitSign, { color: leftTone ? leftTone.fg : mutedColor }]}>
            {pair.left?.kind === "del" ? "−" : " "}
          </Text>
        </View>
        <Text
          numberOfLines={1}
          style={[styles.splitCode, pair.left?.kind === "context" ? styles.splitDim : undefined]}
        >
          {leftTokens
            ? leftTokens.map((token, idx) => (
                <Text key={idx} style={{ color: syntaxColors[token.kind] }}>
                  {token.text}
                </Text>
              ))
            : " "}
        </Text>
      </View>
      <View
        style={[
          styles.splitPane,
          { borderColor },
          rightTone ? { backgroundColor: rightTone.row } : rightEmpty ? { backgroundColor: raisedColor } : undefined,
        ]}
      >
        <View
          style={[
            styles.splitGutter,
            { borderRightColor: borderColor },
            rightTone ? { backgroundColor: rightTone.gutter } : undefined,
          ]}
        >
          <Text style={[styles.splitNum, { color: rightTone ? rightTone.fg : mutedColor }]}>
            {pair.right?.newNumber ?? ""}
          </Text>
          <Text style={[styles.splitSign, { color: rightTone ? rightTone.fg : mutedColor }]}>
            {pair.right?.kind === "add" ? "+" : " "}
          </Text>
        </View>
        <Text
          numberOfLines={1}
          style={[styles.splitCode, pair.right?.kind === "context" ? styles.splitDim : undefined]}
        >
          {rightTokens
            ? rightTokens.map((token, idx) => (
                <Text key={idx} style={{ color: syntaxColors[token.kind] }}>
                  {token.text}
                </Text>
              ))
            : " "}
        </Text>
      </View>
    </View>
  );
});

const SplitDiffSurface = memo(function SplitDiffSurface({
  pairs,
  tones,
  isLight,
  language,
  onExpandGap,
}: {
  pairs: SplitDiffPair[];
  tones: DiffTones;
  isLight: boolean;
  language: string | null;
  onExpandGap: (gapId: string) => void;
}) {
  const { palette } = useTheme();
  const syntaxColors = isLight ? LIGHT_SYNTAX : DARK_SYNTAX;

  const offsets = useMemo(() => {
    const out = new Int32Array(pairs.length + 1);
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i];
      out[i + 1] = out[i] + (pair.hunkHeader || pair.expandable ? SPLIT_HUNK_HEIGHT : SPLIT_ROW_HEIGHT);
    }
    return out;
  }, [pairs]);

  const getItemLayout = useCallback(
    (_data: ArrayLike<SplitDiffPair> | null | undefined, index: number) => ({
      length: (offsets[index + 1] ?? offsets[offsets.length - 1]) - (offsets[index] ?? 0),
      offset: offsets[index] ?? 0,
      index,
    }),
    [offsets],
  );

  const renderPair = useCallback(
    ({ item }: { item: SplitDiffPair }) => (
      <SplitDiffRow
        pair={item}
        tones={tones}
        syntaxColors={syntaxColors}
        language={language}
        borderColor={palette.border}
        raisedColor={palette.raised}
        mutedColor={palette.muted}
        accentColor={palette.accent}
        onExpandGap={onExpandGap}
      />
    ),
    [
      tones,
      syntaxColors,
      language,
      palette.border,
      palette.raised,
      palette.muted,
      palette.accent,
      onExpandGap,
    ],
  );

  return (
    <ScrollView horizontal accessibilityLabel="Split diff" style={styles.splitScroll}>
      <FlatList
        data={pairs}
        keyExtractor={splitPairKeyExtractor}
        renderItem={renderPair}
        getItemLayout={getItemLayout}
        initialNumToRender={40}
        maxToRenderPerBatch={40}
        windowSize={11}
      />
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  container: { flex: 1 },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerMeta: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 },
  pathTitle: { ...typography.code, fontWeight: "600", flexShrink: 1, fontFamily: MONO_FONT },
  stats: { flexDirection: "row", gap: 4 },
  statAdd: {
    fontSize: 12,
    fontWeight: "600",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  statDel: {
    fontSize: 12,
    fontWeight: "600",
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  controls: { flexDirection: "row", gap: 6 },
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: { ...typography.support, fontWeight: "600" },
  treePanel: { maxHeight: 220, borderBottomWidth: StyleSheet.hairlineWidth },
  treeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 7,
    paddingRight: 12,
    gap: 8,
  },
  treeDir: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  treeFile: { ...typography.code, flex: 1, fontFamily: MONO_FONT },
  treeCounts: { ...typography.code, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"] },
  stateBox: { padding: 24, alignItems: "center" },
  stateText: { ...typography.body },
  splitScroll: { flex: 1 },
  splitRow: { flexDirection: "row", height: SPLIT_ROW_HEIGHT, width: SPLIT_ROW_WIDTH },
  splitPane: {
    width: SPLIT_PANE_WIDTH,
    flexDirection: "row",
    alignItems: "center",
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingRight: 10,
  },
  splitGutter: {
    flexDirection: "row",
    alignSelf: "stretch",
    alignItems: "center",
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  splitNum: {
    width: 36,
    textAlign: "right",
    paddingRight: 5,
    fontSize: 12,
    fontFamily: MONO_FONT,
    fontVariant: ["tabular-nums"],
    opacity: 0.85,
  },
  splitSign: {
    width: 16,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "600",
    fontFamily: MONO_FONT,
  },
  splitCode: { flex: 1, paddingLeft: 8, fontSize: 12, fontFamily: MONO_FONT, lineHeight: SPLIT_ROW_HEIGHT },
  splitDim: { opacity: 0.72 },
  splitHunk: {
    height: SPLIT_HUNK_HEIGHT,
    width: SPLIT_ROW_WIDTH,
    justifyContent: "center",
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  splitHunkText: { ...typography.code, fontFamily: MONO_FONT, letterSpacing: 0.15 },
  splitExpandText: { ...typography.code, fontWeight: "600", fontFamily: MONO_FONT },
  inlineThreadContainer: { paddingVertical: 2 },
  reviewedPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  reviewedBox: {
    width: 15,
    height: 15,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  treeCheckbox: {
    width: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  treeFilePressable: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  treeFileReviewed: {
    textDecorationLine: "line-through",
    opacity: 0.65,
  },
});
