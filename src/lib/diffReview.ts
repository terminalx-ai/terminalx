/**
 * Next-gen diff review model: structured unified/split hunk parser, combined
 * multi-file diff aggregation, content-hash-invalidated reviewed-file tracking,
 * and inline line-range diff comments with composer prompt formatting.
 *
 * Incorporates patterns adapted from MIT-licensed open-source reference
 * implementations (diff excerpt framing, quote-safe comment formatting, and
 * hash-keyed reviewed-file state).
 */

import { useSyncExternalStore } from "react";
import { getDraft, notifyDraftInjected, setDraft } from "@/lib/drafts";

// ---------------------------------------------------------------------------
// Hashing & Stable File Anchors
// ---------------------------------------------------------------------------

/**
 * Deterministic 64-bit FNV-1a content hash returned as 16 lowercase hex chars.
 * Synchronous so diff models and reviewed-file checks stay pure and instant.
 */
export function computeContentHash(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code >>> 8) ^ (code & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hi = (h1 >>> 0).toString(16).padStart(8, "0");
  const lo = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${hi}${lo}`;
}

/** Deterministic hash representing a file's before/after diff pair. */
export function hashDiffPair(before: string, after: string): string {
  return computeContentHash(`${before.length}:${before}\0${after.length}:${after}`);
}

/** Stable DOM-safe anchor id for a changed file in combined multi-file views. */
export function stableFileAnchor(path: string, oldPath?: string): string {
  const key = oldPath && oldPath !== path ? `${oldPath}->${path}` : path;
  const slug = path
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "file";
  const digest = computeContentHash(key).slice(0, 8);
  return `diff-file-${slug}-${digest}`;
}

// ---------------------------------------------------------------------------
// Structured Unified / Split Hunk Model
// ---------------------------------------------------------------------------

export type DiffLineType = "context" | "add" | "delete";
export type DiffLineSide = "old" | "new";
export type CombinedDiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffLine {
  readonly type: DiffLineType;
  readonly content: string;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
  /** 1-based position on each side, including the side this line does not consume. */
  readonly oldPosition: number;
  readonly newPosition: number;
}

export interface DiffHunk {
  readonly id: string;
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly DiffLine[];
}

export interface SplitDiffCell {
  readonly type: DiffLineType | "empty";
  readonly content: string;
  readonly lineNumber: number | null;
  readonly position: number;
}

export interface SplitDiffRow {
  readonly old: SplitDiffCell;
  readonly new: SplitDiffCell;
}

export interface ParsedUnifiedFile {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: CombinedDiffFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly hunks: readonly DiffHunk[];
  readonly isBinary: boolean;
}

export interface CombinedDiffFileInput {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: CombinedDiffFileStatus;
  readonly before?: string | null;
  readonly after?: string | null;
  readonly patch?: string;
  readonly additions?: number;
  readonly deletions?: number;
  readonly blobHash?: string;
  readonly isBinary?: boolean;
  readonly isTooLarge?: boolean;
}

export interface CombinedDiffFile {
  readonly anchorId: string;
  readonly path: string;
  readonly oldPath?: string;
  readonly status: CombinedDiffFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly contentHash: string;
  readonly hunks: readonly DiffHunk[];
  readonly isBinary: boolean;
  readonly isTooLarge: boolean;
}

export interface CombinedDiffModel {
  readonly files: readonly CombinedDiffFile[];
  readonly totalFiles: number;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly modelHash: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function stripDiffPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "/dev/null") return "/dev/null";
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) return trimmed.slice(2);
  return trimmed;
}

/**
 * Parses a git unified diff patch (single-file or multi-file) into structured
 * files, hunks, and lines with old/new line numbers and positions.
 */
export function parseUnifiedDiff(patch: string): ParsedUnifiedFile[] {
  if (!patch.trim()) return [];
  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedUnifiedFile[] = [];

  let currentPath = "";
  let currentOldPath: string | undefined;
  let currentStatus: CombinedDiffFileStatus = "modified";
  let currentBinary = false;
  let currentHunks: DiffHunk[] = [];
  let currentLines: DiffLine[] | null = null;
  let hunkHeader = "";
  let oldStart = 1;
  let oldCount = 0;
  let newStart = 1;
  let newCount = 0;
  let oldLine = 1;
  let newLine = 1;
  let additions = 0;
  let deletions = 0;
  let hasFile = false;

  const flushHunk = () => {
    if (!currentLines) return;
    currentHunks.push({
      id: `hunk-${currentHunks.length}-${oldStart}-${newStart}`,
      header: hunkHeader,
      oldStart,
      oldLines: oldCount,
      newStart,
      newLines: newCount,
      lines: currentLines,
    });
    currentLines = null;
  };

  const flushFile = () => {
    flushHunk();
    if (!hasFile) return;
    const path = currentPath || currentOldPath || "unknown";
    files.push({
      path,
      oldPath: currentOldPath && currentOldPath !== path ? currentOldPath : undefined,
      status: currentStatus,
      additions,
      deletions,
      hunks: currentHunks,
      isBinary: currentBinary,
    });
    currentPath = "";
    currentOldPath = undefined;
    currentStatus = "modified";
    currentBinary = false;
    currentHunks = [];
    additions = 0;
    deletions = 0;
    hasFile = false;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];

    if (line.startsWith("diff --git ")) {
      flushFile();
      hasFile = true;
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match) {
        currentOldPath = match[1];
        currentPath = match[2];
        if (currentOldPath !== currentPath) currentStatus = "renamed";
      }
      continue;
    }

    if (line.startsWith("new file mode ")) {
      hasFile = true;
      currentStatus = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      hasFile = true;
      currentStatus = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      hasFile = true;
      currentOldPath = line.slice("rename from ".length).trim();
      currentStatus = "renamed";
      continue;
    }
    if (line.startsWith("rename to ")) {
      hasFile = true;
      currentPath = line.slice("rename to ".length).trim();
      currentStatus = "renamed";
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      hasFile = true;
      currentBinary = true;
      continue;
    }

    if (line.startsWith("--- ") && currentLines === null) {
      hasFile = true;
      const from = stripDiffPrefix(line.slice(4));
      if (from === "/dev/null") {
        currentStatus = "added";
      } else {
        currentOldPath = from;
        if (!currentPath) currentPath = from;
      }
      continue;
    }
    if (line.startsWith("+++ ") && currentLines === null) {
      hasFile = true;
      const to = stripDiffPrefix(line.slice(4));
      if (to === "/dev/null") {
        currentStatus = "deleted";
        if (currentOldPath) currentPath = currentOldPath;
      } else {
        currentPath = to;
      }
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      flushHunk();
      hasFile = true;
      oldStart = Number(hunkMatch[1]);
      oldCount = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
      newStart = Number(hunkMatch[3]);
      newCount = hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]);
      oldLine = oldStart === 0 ? 1 : oldStart;
      newLine = newStart === 0 ? 1 : newStart;
      hunkHeader = line;
      currentLines = [];
      continue;
    }

    if (currentLines === null) continue;

    if (line === "\\ No newline at end of file") {
      continue;
    }

    if (line.startsWith("+")) {
      currentLines.push({
        type: "add",
        content: line.slice(1),
        oldLineNumber: null,
        newLineNumber: newLine,
        oldPosition: oldLine,
        newPosition: newLine,
      });
      newLine++;
      additions++;
    } else if (line.startsWith("-")) {
      currentLines.push({
        type: "delete",
        content: line.slice(1),
        oldLineNumber: oldLine,
        newLineNumber: null,
        oldPosition: oldLine,
        newPosition: newLine,
      });
      oldLine++;
      deletions++;
    } else if (line.startsWith(" ")) {
      currentLines.push({
        type: "context",
        content: line.slice(1),
        oldLineNumber: oldLine,
        newLineNumber: newLine,
        oldPosition: oldLine,
        newPosition: newLine,
      });
      oldLine++;
      newLine++;
    } else if (line === "" && i === rawLines.length - 1) {
      // Trailing newline at end of patch.
      continue;
    }
  }

  flushFile();
  return files;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function lineKey(line: string, hideWhitespace: boolean): string {
  return hideWhitespace ? line.replace(/[ \t\r\f\v]+/g, "") : line;
}

interface RawEditOp {
  readonly type: DiffLineType;
  readonly oldIdx: number | null;
  readonly newIdx: number | null;
  readonly content: string;
}

const MAX_LCS_CELLS = 1_500_000;

/**
 * Computes line-level edit operations between `beforeLines` and `afterLines`,
 * trimming common prefix/suffix and falling back to a single replacement block
 * on very large inputs so rendering never stalls.
 */
function computeLineOps(
  beforeLines: readonly string[],
  afterLines: readonly string[],
  hideWhitespace: boolean,
): RawEditOp[] {
  const beforeKeys = beforeLines.map((l) => lineKey(l, hideWhitespace));
  const afterKeys = afterLines.map((l) => lineKey(l, hideWhitespace));

  let start = 0;
  while (
    start < beforeKeys.length &&
    start < afterKeys.length &&
    beforeKeys[start] === afterKeys[start]
  ) {
    start++;
  }

  let endA = beforeKeys.length;
  let endB = afterKeys.length;
  while (
    endA > start &&
    endB > start &&
    beforeKeys[endA - 1] === afterKeys[endB - 1]
  ) {
    endA--;
    endB--;
  }

  const ops: RawEditOp[] = [];
  for (let i = 0; i < start; i++) {
    ops.push({ type: "context", oldIdx: i, newIdx: i, content: afterLines[i] });
  }

  const rows = endA - start;
  const cols = endB - start;
  if (rows === 0 && cols === 0) {
    // Identical under current comparison options.
  } else if (rows === 0) {
    for (let j = start; j < endB; j++) {
      ops.push({ type: "add", oldIdx: null, newIdx: j, content: afterLines[j] });
    }
  } else if (cols === 0) {
    for (let i = start; i < endA; i++) {
      ops.push({ type: "delete", oldIdx: i, newIdx: null, content: beforeLines[i] });
    }
  } else if (rows * cols > MAX_LCS_CELLS) {
    for (let i = start; i < endA; i++) {
      ops.push({ type: "delete", oldIdx: i, newIdx: null, content: beforeLines[i] });
    }
    for (let j = start; j < endB; j++) {
      ops.push({ type: "add", oldIdx: null, newIdx: j, content: afterLines[j] });
    }
  } else {
    const width = cols + 1;
    const dp = new Uint32Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--) {
      const aKey = beforeKeys[start + i];
      const rowOff = i * width;
      const nextRowOff = (i + 1) * width;
      for (let j = cols - 1; j >= 0; j--) {
        if (aKey === afterKeys[start + j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
        } else {
          const down = dp[nextRowOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows || j < cols) {
      if (i < rows && j < cols && beforeKeys[start + i] === afterKeys[start + j]) {
        ops.push({
          type: "context",
          oldIdx: start + i,
          newIdx: start + j,
          content: afterLines[start + j],
        });
        i++;
        j++;
      } else if (
        i < rows &&
        (j === cols || dp[(i + 1) * width + j] >= dp[i * width + j + 1])
      ) {
        ops.push({
          type: "delete",
          oldIdx: start + i,
          newIdx: null,
          content: beforeLines[start + i],
        });
        i++;
      } else {
        ops.push({
          type: "add",
          oldIdx: null,
          newIdx: start + j,
          content: afterLines[start + j],
        });
        j++;
      }
    }
  }

  for (let i = endA, j = endB; i < beforeLines.length && j < afterLines.length; i++, j++) {
    ops.push({ type: "context", oldIdx: i, newIdx: j, content: afterLines[j] });
  }

  return ops;
}

/**
 * Builds git-style unified hunks directly from before/after text snapshots.
 */
export function buildDiffHunks(
  before: string,
  after: string,
  options: { contextLines?: number; hideWhitespace?: boolean } = {},
): DiffHunk[] {
  const contextLines = Math.max(0, options.contextLines ?? 3);
  const hideWhitespace = Boolean(options.hideWhitespace);
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = computeLineOps(beforeLines, afterLines, hideWhitespace);

  // Convert ops to positioned DiffLines.
  const allLines: DiffLine[] = [];
  let oldPos = 1;
  let newPos = 1;
  for (const op of ops) {
    if (op.type === "context") {
      allLines.push({
        type: "context",
        content: op.content,
        oldLineNumber: oldPos,
        newLineNumber: newPos,
        oldPosition: oldPos,
        newPosition: newPos,
      });
      oldPos++;
      newPos++;
    } else if (op.type === "delete") {
      allLines.push({
        type: "delete",
        content: op.content,
        oldLineNumber: oldPos,
        newLineNumber: null,
        oldPosition: oldPos,
        newPosition: newPos,
      });
      oldPos++;
    } else {
      allLines.push({
        type: "add",
        content: op.content,
        oldLineNumber: null,
        newLineNumber: newPos,
        oldPosition: oldPos,
        newPosition: newPos,
      });
      newPos++;
    }
  }

  // Group changed line indices into context-bounded ranges.
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i].type === "context") continue;
    const from = Math.max(0, i - contextLines);
    const to = Math.min(allLines.length - 1, i + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && from <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], to);
    } else {
      ranges.push([from, to]);
    }
  }

  return ranges.map(([from, to], idx) => {
    const slice = allLines.slice(from, to + 1);
    const oldLinesCount = slice.filter((l) => l.oldLineNumber !== null).length;
    const newLinesCount = slice.filter((l) => l.newLineNumber !== null).length;
    const firstOld = slice[0]?.oldPosition ?? 1;
    const firstNew = slice[0]?.newPosition ?? 1;
    const oldStart = oldLinesCount === 0 ? Math.max(0, firstOld - 1) : firstOld;
    const newStart = newLinesCount === 0 ? Math.max(0, firstNew - 1) : firstNew;
    const header = `@@ -${oldStart},${oldLinesCount} +${newStart},${newLinesCount} @@`;
    return {
      id: `hunk-${idx}-${oldStart}-${newStart}`,
      header,
      oldStart,
      oldLines: oldLinesCount,
      newStart,
      newLines: newLinesCount,
      lines: slice,
    };
  });
}

/**
 * Aligns a unified hunk into side-by-side split rows, pairing adjacent
 * deletions and additions horizontally and padding shorter runs with empty cells.
 */
export function buildSplitRows(hunk: DiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  const lines = hunk.lines;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({
        old: {
          type: "context",
          content: line.content,
          lineNumber: line.oldLineNumber,
          position: line.oldPosition,
        },
        new: {
          type: "context",
          content: line.content,
          lineNumber: line.newLineNumber,
          position: line.newPosition,
        },
      });
      i++;
      continue;
    }

    const deletes: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < lines.length && lines[i].type === "delete") {
      deletes.push(lines[i]);
      i++;
    }
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i++;
    }

    const maxLen = Math.max(deletes.length, adds.length);
    for (let k = 0; k < maxLen; k++) {
      const del = deletes[k];
      const add = adds[k];
      rows.push({
        old: del
          ? {
              type: "delete",
              content: del.content,
              lineNumber: del.oldLineNumber,
              position: del.oldPosition,
            }
          : {
              type: "empty",
              content: "",
              lineNumber: null,
              position: add ? add.oldPosition : 0,
            },
        new: add
          ? {
              type: "add",
              content: add.content,
              lineNumber: add.newLineNumber,
              position: add.newPosition,
            }
          : {
              type: "empty",
              content: "",
              lineNumber: null,
              position: del ? del.newPosition : 0,
            },
      });
    }
  }

  return rows;
}

/**
 * Formats selected diff rows as a unified diff excerpt, emitting a separate
 * hunk header for each non-contiguous run so line numbers stay exact.
 */
export function formatDiffLineExcerpt(lines: readonly DiffLine[]): string {
  if (lines.length === 0) return "";
  const runs: DiffLine[][] = [];
  let prev: DiffLine | undefined;
  for (const line of lines) {
    const run = runs[runs.length - 1];
    if (
      !run ||
      !prev ||
      line.oldPosition !== prev.oldPosition + (prev.oldLineNumber === null ? 0 : 1) ||
      line.newPosition !== prev.newPosition + (prev.newLineNumber === null ? 0 : 1)
    ) {
      runs.push([line]);
    } else {
      run.push(line);
    }
    prev = line;
  }

  return runs
    .flatMap((run) => {
      const oldCount = run.filter((l) => l.oldLineNumber !== null).length;
      const newCount = run.filter((l) => l.newLineNumber !== null).length;
      const oldPos = run[0]?.oldPosition ?? 1;
      const newPos = run[0]?.newPosition ?? 1;
      const oldStart = oldCount === 0 ? Math.max(0, oldPos - 1) : oldPos;
      const newStart = newCount === 0 ? Math.max(0, newPos - 1) : newPos;
      return [
        `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
        ...run.map((l) => {
          const marker = l.type === "add" ? "+" : l.type === "delete" ? "-" : " ";
          return `${marker}${l.content}`;
        }),
      ];
    })
    .join("\n");
}

/**
 * Aggregates all changed files into a combined multi-file diff model with
 * stable anchors, per-file content hashes, hunks, and rolled-up stats.
 */
export function buildCombinedDiffModel(
  entries: readonly CombinedDiffFileInput[],
  options: { contextLines?: number; hideWhitespace?: boolean } = {},
): CombinedDiffModel {
  const files: CombinedDiffFile[] = entries.map((entry) => {
    const isTooLarge = Boolean(entry.isTooLarge);
    const before = entry.before ?? "";
    const after = entry.after ?? "";
    const isBinary =
      Boolean(entry.isBinary) || before.includes("\0") || after.includes("\0");

    let hunks: readonly DiffHunk[] = [];
    let additions = entry.additions;
    let deletions = entry.deletions;
    let contentHash: string;

    if (entry.patch !== undefined && !isTooLarge) {
      const parsed = parseUnifiedDiff(entry.patch)[0];
      hunks = parsed?.hunks ?? [];
      if (additions === undefined) additions = parsed?.additions ?? 0;
      if (deletions === undefined) deletions = parsed?.deletions ?? 0;
      contentHash = entry.blobHash
        ? computeContentHash(`${entry.path}:${entry.blobHash}`)
        : computeContentHash(`${entry.path}:${entry.patch}`);
    } else if (!isBinary && !isTooLarge && (entry.before !== undefined || entry.after !== undefined)) {
      hunks = buildDiffHunks(before, after, options);
      if (additions === undefined || deletions === undefined) {
        let add = 0;
        let del = 0;
        for (const h of hunks) {
          for (const l of h.lines) {
            if (l.type === "add") add++;
            else if (l.type === "delete") del++;
          }
        }
        if (additions === undefined) additions = add;
        if (deletions === undefined) deletions = del;
      }
      contentHash = entry.blobHash
        ? computeContentHash(`${entry.path}:${entry.blobHash}:${hashDiffPair(before, after)}`)
        : hashDiffPair(before, after);
    } else {
      contentHash = entry.blobHash
        ? computeContentHash(`${entry.path}:${entry.blobHash}`)
        : computeContentHash(`${entry.path}:${entry.status}:${entry.additions ?? 0}:${entry.deletions ?? 0}`);
    }

    return {
      anchorId: stableFileAnchor(entry.path, entry.oldPath),
      path: entry.path,
      oldPath: entry.oldPath,
      status: entry.status,
      additions: additions ?? 0,
      deletions: deletions ?? 0,
      contentHash,
      hunks,
      isBinary,
      isTooLarge,
    };
  });

  let totalAdditions = 0;
  let totalDeletions = 0;
  const hashParts: string[] = [];
  for (const file of files) {
    totalAdditions += file.additions;
    totalDeletions += file.deletions;
    hashParts.push(`${file.path}@${file.contentHash}`);
  }

  return {
    files,
    totalFiles: files.length,
    totalAdditions,
    totalDeletions,
    modelHash: computeContentHash(hashParts.join("\n")),
  };
}

// ---------------------------------------------------------------------------
// Reviewed-File Tracker with Per-File Content-Hash Invalidation
// ---------------------------------------------------------------------------

export const REVIEWED_FILES_STORAGE_PREFIX = "terminalx-diff-reviewed:v1:";

export interface ReviewedFileRecord {
  readonly path: string;
  readonly contentHash: string;
  readonly reviewedAt: number;
}

export type ReviewedFileStatusKind = "unreviewed" | "reviewed" | "stale";

export interface ReviewedFileStatus {
  readonly status: ReviewedFileStatusKind;
  readonly reviewed: boolean;
  /** True when the file was previously reviewed but its content hash changed. */
  readonly stale: boolean;
  readonly reviewedHash: string | null;
  readonly reviewedAt: number | null;
}

export interface ReviewedProgress {
  readonly reviewedCount: number;
  readonly staleCount: number;
  readonly totalCount: number;
  /** Rounded integer 0..100. */
  readonly percent: number;
}

export interface ReviewedFilesState {
  readonly workspaceKey: string;
  readonly records: Readonly<Record<string, ReviewedFileRecord>>;
  readonly updatedAt: number;
}

export function createReviewedFilesState(
  workspaceKey: string,
  now = Date.now(),
): ReviewedFilesState {
  return { workspaceKey, records: {}, updatedAt: now };
}

export function markFileReviewed(
  state: ReviewedFilesState,
  path: string,
  contentHash: string,
  now = Date.now(),
): ReviewedFilesState {
  if (!path || !contentHash) return state;
  return {
    ...state,
    records: {
      ...state.records,
      [path]: { path, contentHash, reviewedAt: now },
    },
    updatedAt: now,
  };
}

export function unmarkFileReviewed(
  state: ReviewedFilesState,
  path: string,
  now = Date.now(),
): ReviewedFilesState {
  if (!(path in state.records)) return state;
  const nextRecords = { ...state.records };
  delete nextRecords[path];
  return {
    ...state,
    records: nextRecords,
    updatedAt: now,
  };
}

export function toggleFileReviewed(
  state: ReviewedFilesState,
  path: string,
  contentHash: string,
  now = Date.now(),
): ReviewedFilesState {
  const current = getReviewedFileStatus(state, path, contentHash);
  return current.reviewed
    ? unmarkFileReviewed(state, path, now)
    : markFileReviewed(state, path, contentHash, now);
}

export function markAllFilesReviewed(
  state: ReviewedFilesState,
  files: ReadonlyArray<{ path: string; contentHash: string }>,
  now = Date.now(),
): ReviewedFilesState {
  const nextRecords: Record<string, ReviewedFileRecord> = { ...state.records };
  for (const file of files) {
    if (!file.path || !file.contentHash) continue;
    nextRecords[file.path] = {
      path: file.path,
      contentHash: file.contentHash,
      reviewedAt: now,
    };
  }
  return { ...state, records: nextRecords, updatedAt: now };
}

export function clearReviewedFiles(
  state: ReviewedFilesState,
  now = Date.now(),
): ReviewedFilesState {
  return { ...state, records: {}, updatedAt: now };
}

/**
 * Evaluates a file's reviewed state against its current `contentHash`.
 * If an agent edits the file again (`record.contentHash !== currentContentHash`),
 * `reviewed` automatically resets to `false` and `stale` becomes `true`.
 */
export function getReviewedFileStatus(
  state: ReviewedFilesState,
  path: string,
  currentContentHash: string,
): ReviewedFileStatus {
  const record = state.records[path];
  if (!record || !currentContentHash) {
    return {
      status: "unreviewed",
      reviewed: false,
      stale: false,
      reviewedHash: null,
      reviewedAt: null,
    };
  }
  if (record.contentHash === currentContentHash) {
    return {
      status: "reviewed",
      reviewed: true,
      stale: false,
      reviewedHash: record.contentHash,
      reviewedAt: record.reviewedAt,
    };
  }
  return {
    status: "stale",
    reviewed: false,
    stale: true,
    reviewedHash: record.contentHash,
    reviewedAt: record.reviewedAt,
  };
}

/**
 * Computes reviewed progress metrics across the current diff file set.
 * Stale files do not count toward `reviewedCount`.
 */
export function getReviewedProgress(
  state: ReviewedFilesState,
  files: ReadonlyArray<{ path: string; contentHash: string }>,
): ReviewedProgress {
  const totalCount = files.length;
  let reviewedCount = 0;
  let staleCount = 0;
  for (const file of files) {
    const status = getReviewedFileStatus(state, file.path, file.contentHash);
    if (status.reviewed) reviewedCount++;
    else if (status.stale) staleCount++;
  }
  const percent = totalCount === 0 ? 0 : Math.round((reviewedCount / totalCount) * 100);
  return { reviewedCount, staleCount, totalCount, percent };
}

/**
 * Reports paths whose saved reviewed hash no longer matches the current diff
 * and prunes records for files no longer in the diff scope.
 */
export function reconcileReviewedFiles(
  state: ReviewedFilesState,
  files: ReadonlyArray<{ path: string; contentHash: string }>,
  now = Date.now(),
): { state: ReviewedFilesState; invalidatedPaths: string[] } {
  const currentMap = new Map(files.map((f) => [f.path, f.contentHash]));
  const invalidatedPaths: string[] = [];
  const nextRecords: Record<string, ReviewedFileRecord> = {};
  let changed = false;

  for (const [path, record] of Object.entries(state.records)) {
    const activeHash = currentMap.get(path);
    if (activeHash === undefined) {
      changed = true;
      continue;
    }
    if (record.contentHash !== activeHash) {
      invalidatedPaths.push(path);
    }
    // Preserve stale record so the UI can display the stale-hash reset badge
    // until the user re-reviews or explicitly resets it.
    nextRecords[path] = record;
  }

  return {
    state: changed ? { ...state, records: nextRecords, updatedAt: now } : state,
    invalidatedPaths,
  };
}

export interface ReviewedFilesStore {
  getSnapshot(): ReviewedFilesState;
  subscribe(listener: () => void): () => void;
  markReviewed(path: string, contentHash: string): void;
  unmarkReviewed(path: string): void;
  toggleReviewed(path: string, contentHash: string): void;
  markAll(files: ReadonlyArray<{ path: string; contentHash: string }>): void;
  clear(): void;
  getStatus(path: string, contentHash: string): ReviewedFileStatus;
  getProgress(files: ReadonlyArray<{ path: string; contentHash: string }>): ReviewedProgress;
}

export function createReviewedFilesStore(
  workspaceKey: string,
  storage?: Pick<Storage, "getItem" | "setItem">,
  now: () => number = Date.now,
): ReviewedFilesStore {
  const storageKey = `${REVIEWED_FILES_STORAGE_PREFIX}${workspaceKey}`;
  const listeners = new Set<() => void>();

  const load = (): ReviewedFilesState => {
    if (!storage) return createReviewedFilesState(workspaceKey, now());
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return createReviewedFilesState(workspaceKey, now());
      const parsed = JSON.parse(raw) as Partial<ReviewedFilesState> | null;
      if (!parsed || typeof parsed !== "object" || !parsed.records || typeof parsed.records !== "object") {
        return createReviewedFilesState(workspaceKey, now());
      }
      const validRecords: Record<string, ReviewedFileRecord> = {};
      for (const [path, rec] of Object.entries(parsed.records)) {
        if (
          rec &&
          typeof rec.path === "string" &&
          typeof rec.contentHash === "string" &&
          rec.contentHash.length > 0 &&
          typeof rec.reviewedAt === "number" &&
          Number.isFinite(rec.reviewedAt)
        ) {
          validRecords[path] = {
            path: rec.path,
            contentHash: rec.contentHash,
            reviewedAt: rec.reviewedAt,
          };
        }
      }
      return {
        workspaceKey,
        records: validRecords,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : now(),
      };
    } catch {
      return createReviewedFilesState(workspaceKey, now());
    }
  };

  let state: ReviewedFilesState = load();

  const persist = () => {
    if (!storage) return;
    try {
      storage.setItem(storageKey, JSON.stringify(state));
    } catch {
      // Continue in memory if storage quota is full or unavailable.
    }
  };

  const commit = (next: ReviewedFilesState) => {
    if (next === state) return;
    state = next;
    persist();
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    markReviewed: (path, contentHash) => commit(markFileReviewed(state, path, contentHash, now())),
    unmarkReviewed: (path) => commit(unmarkFileReviewed(state, path, now())),
    toggleReviewed: (path, contentHash) => commit(toggleFileReviewed(state, path, contentHash, now())),
    markAll: (files) => commit(markAllFilesReviewed(state, files, now())),
    clear: () => commit(clearReviewedFiles(state, now())),
    getStatus: (path, contentHash) => getReviewedFileStatus(state, path, contentHash),
    getProgress: (files) => getReviewedProgress(state, files),
  };
}

const reviewedStores = new Map<string, ReviewedFilesStore>();

function getWorkspaceReviewedStore(workspaceKey: string): ReviewedFilesStore {
  let store = reviewedStores.get(workspaceKey);
  if (!store) {
    let storage: Storage | undefined;
    try {
      storage = typeof localStorage !== "undefined" ? localStorage : undefined;
    } catch {
      storage = undefined;
    }
    store = createReviewedFilesStore(workspaceKey, storage);
    reviewedStores.set(workspaceKey, store);
  }
  return store;
}

/** React hook binding a workspace's reviewed-file tracker store. */
export function useReviewedFiles(
  workspaceKey: string,
  files: ReadonlyArray<{ path: string; contentHash: string }> = [],
  externalStore?: ReviewedFilesStore,
) {
  const store = externalStore ?? getWorkspaceReviewedStore(workspaceKey);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const progress = getReviewedProgress(state, files);

  return {
    state,
    progress,
    getStatus: (path: string, contentHash: string) =>
      getReviewedFileStatus(state, path, contentHash),
    markReviewed: store.markReviewed,
    unmarkReviewed: store.unmarkReviewed,
    toggleReviewed: store.toggleReviewed,
    markAll: () => store.markAll(files),
    clear: store.clear,
  };
}

// ---------------------------------------------------------------------------
// Inline Line-Range Diff Comment Store & Prompt Formatter
// ---------------------------------------------------------------------------

export interface InlineLineRange {
  readonly filePath: string;
  readonly side: DiffLineSide;
  readonly startLine: number;
  readonly endLine: number;
}

export interface InlineDiffComment extends InlineLineRange {
  readonly id: string;
  readonly body: string;
  readonly codeExcerpt?: string;
  readonly resolved: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Timestamp when handed off to chat; editing clears it so updated feedback re-queues. */
  readonly sentAt?: number;
}

export interface InlineDiffCommentInput extends InlineLineRange {
  readonly body: string;
  readonly codeExcerpt?: string;
}

export function normalizeLineRange(
  startLine: number,
  endLine: number,
): { startLine: number; endLine: number } {
  const a = Math.max(1, Math.floor(startLine));
  const b = Math.max(1, Math.floor(endLine));
  return a <= b ? { startLine: a, endLine: b } : { startLine: b, endLine: a };
}

export function formatLineRangeLabel(
  range: Pick<InlineLineRange, "startLine" | "endLine" | "side">,
): string {
  const norm = normalizeLineRange(range.startLine, range.endLine);
  const lines =
    norm.startLine === norm.endLine
      ? `L${norm.startLine}`
      : `L${norm.startLine}-L${norm.endLine}`;
  return range.side === "old" ? `${lines} (old)` : lines;
}

export function sortInlineDiffComments(
  comments: readonly InlineDiffComment[],
): InlineDiffComment[] {
  return [...comments].sort((a, b) => {
    if (a.filePath !== b.filePath) return a.filePath < b.filePath ? -1 : 1;
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    if (a.endLine !== b.endLine) return a.endLine - b.endLine;
    if (a.side !== b.side) return a.side === "old" ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
}

export interface InlineDiffCommentStore {
  getSnapshot(): readonly InlineDiffComment[];
  subscribe(listener: () => void): () => void;
  addComment(input: InlineDiffCommentInput): InlineDiffComment | null;
  updateComment(id: string, body: string): InlineDiffComment | null;
  deleteComment(id: string): boolean;
  setResolved(id: string, resolved: boolean): InlineDiffComment | null;
  toggleResolve(id: string): InlineDiffComment | null;
  markSent(ids: readonly string[]): void;
  clear(filePath?: string): void;
  getCommentsForFile(filePath: string): InlineDiffComment[];
  getCommentsForLine(filePath: string, side: DiffLineSide, lineNumber: number): InlineDiffComment[];
  getPendingComments(): InlineDiffComment[];
}

export function createInlineDiffCommentStore(options: {
  initialComments?: readonly InlineDiffComment[];
  now?: () => number;
  idFactory?: () => string;
} = {}): InlineDiffCommentStore {
  const now = options.now ?? Date.now;
  let seq = 0;
  const idFactory = options.idFactory ?? (() => `dc-${now()}-${++seq}`);
  let comments: InlineDiffComment[] = sortInlineDiffComments(options.initialComments ?? []);
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  return {
    getSnapshot: () => comments,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    addComment: (input) => {
      const body = input.body.trim();
      if (!body || !input.filePath.trim()) return null;
      const range = normalizeLineRange(input.startLine, input.endLine);
      const ts = now();
      const created: InlineDiffComment = {
        id: idFactory(),
        filePath: input.filePath,
        side: input.side,
        startLine: range.startLine,
        endLine: range.endLine,
        body,
        codeExcerpt: input.codeExcerpt?.trim() ? input.codeExcerpt : undefined,
        resolved: false,
        createdAt: ts,
        updatedAt: ts,
      };
      comments = sortInlineDiffComments([...comments, created]);
      emit();
      return created;
    },
    updateComment: (id, rawBody) => {
      const body = rawBody.trim();
      if (!body) return null;
      let updated: InlineDiffComment | null = null;
      const ts = now();
      comments = comments.map((c) => {
        if (c.id !== id) return c;
        updated = { ...c, body, updatedAt: ts, sentAt: undefined };
        return updated;
      });
      if (updated) emit();
      return updated;
    },
    deleteComment: (id) => {
      const before = comments.length;
      comments = comments.filter((c) => c.id !== id);
      if (comments.length !== before) {
        emit();
        return true;
      }
      return false;
    },
    setResolved: (id, resolved) => {
      let updated: InlineDiffComment | null = null;
      const ts = now();
      comments = comments.map((c) => {
        if (c.id !== id) return c;
        updated = { ...c, resolved, updatedAt: ts };
        return updated;
      });
      if (updated) emit();
      return updated;
    },
    toggleResolve: (id) => {
      const target = comments.find((c) => c.id === id);
      if (!target) return null;
      const nextResolved = !target.resolved;
      const ts = now();
      let updated: InlineDiffComment | null = null;
      comments = comments.map((c) => {
        if (c.id !== id) return c;
        updated = { ...c, resolved: nextResolved, updatedAt: ts };
        return updated;
      });
      if (updated) emit();
      return updated;
    },
    markSent: (ids) => {
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const ts = now();
      let changed = false;
      comments = comments.map((c) => {
        if (!idSet.has(c.id)) return c;
        changed = true;
        return { ...c, sentAt: ts };
      });
      if (changed) emit();
    },
    clear: (filePath) => {
      const before = comments.length;
      comments = filePath ? comments.filter((c) => c.filePath !== filePath) : [];
      if (comments.length !== before) emit();
    },
    getCommentsForFile: (filePath) => comments.filter((c) => c.filePath === filePath),
    getCommentsForLine: (filePath, side, lineNumber) =>
      comments.filter(
        (c) => c.filePath === filePath && c.side === side && c.endLine === lineNumber,
      ),
    getPendingComments: () => comments.filter((c) => !c.resolved && c.sentAt === undefined),
  };
}

const defaultCommentStore = createInlineDiffCommentStore();

export function useInlineDiffComments(store: InlineDiffCommentStore = defaultCommentStore) {
  const comments = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const pending = comments.filter((c) => !c.resolved && c.sentAt === undefined);
  return {
    comments,
    pending,
    addComment: store.addComment,
    updateComment: store.updateComment,
    deleteComment: store.deleteComment,
    setResolved: store.setResolved,
    toggleResolve: store.toggleResolve,
    markSent: store.markSent,
    clear: store.clear,
    getCommentsForFile: store.getCommentsForFile,
    getCommentsForLine: store.getCommentsForLine,
  };
}

function quoteCodeExcerpt(excerpt: string): string {
  const lines = excerpt.replace(/\r\n/g, "\n").split("\n");
  const clipped = lines.slice(0, 20);
  const out = clipped.map((line) => `> ${line}`).join("\n");
  return lines.length > 20 ? `${out}\n> ... (${lines.length - 20} more lines omitted)` : out;
}

/** Formats a single inline diff comment deterministically for an agent prompt. */
export function formatInlineDiffComment(comment: InlineDiffComment): string {
  const location = `${comment.filePath}:${formatLineRangeLabel(comment)}`;
  const sideLabel = comment.side === "old" ? "old (before)" : "new (after)";
  const lines = [
    `### ${location} [${sideLabel}]`,
    ...(comment.codeExcerpt ? [quoteCodeExcerpt(comment.codeExcerpt)] : []),
    comment.body.trim(),
  ];
  return lines.join("\n");
}

/**
 * Formats pending inline line-range diff comments into a crisp, structured
 * markdown prompt block ready to inject into the active chat composer.
 */
export function formatInlineDiffCommentsPrompt(
  comments: readonly InlineDiffComment[],
  options: {
    heading?: string;
    includeResolved?: boolean;
    includeSent?: boolean;
  } = {},
): string {
  const filtered = sortInlineDiffComments(
    comments.filter(
      (c) =>
        (options.includeResolved || !c.resolved) &&
        (options.includeSent || c.sentAt === undefined),
    ),
  );
  if (filtered.length === 0) return "";

  const heading =
    options.heading ??
    `Please address the following ${filtered.length} diff review ${filtered.length === 1 ? "comment" : "comments"}:`;

  const blocks = filtered.map(formatInlineDiffComment);
  return `${heading}\n\n${blocks.join("\n\n")}`;
}

/**
 * Formats pending comments and appends them cleanly into the active tab's
 * chat composer draft without overwriting text already typed by the user.
 */
export function injectDiffCommentsIntoComposer(
  tabId: string,
  comments: readonly InlineDiffComment[],
  options?: { heading?: string; includeResolved?: boolean; includeSent?: boolean },
): string {
  const prompt = formatInlineDiffCommentsPrompt(comments, options);
  if (!prompt) return "";
  const existing = getDraft(tabId);
  const combined = existing.trim() ? `${existing.trimEnd()}\n\n${prompt}` : prompt;
  setDraft(tabId, combined);
  notifyDraftInjected(tabId);
  return prompt;
}
