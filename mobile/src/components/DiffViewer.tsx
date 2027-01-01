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
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from "react-native";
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

  // LCS DP over lines (falls back to prefix/suffix diff for very large files to stay O(N)).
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

function computeLineOps(a: string[], b: string[]): { kind: DiffLineKind; text: string }[] {
  const n = a.length;
  const m = b.length;

  // Strip common prefix and suffix first for fast O(N) common cases.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) {
    suffix += 1;
  }

  const midA = a.slice(prefix, n - suffix);
  const midB = b.slice(prefix, m - suffix);
  const out: { kind: DiffLineKind; text: string }[] = [];

  for (let i = 0; i < prefix; i++) out.push({ kind: "context", text: a[i] });

  if (midA.length * midB.length > 250_000) {
    // Bounded fallback for gigantic files so mobile UI never stalls.
    for (const line of midA) out.push({ kind: "del", text: line });
    for (const line of midB) out.push({ kind: "add", text: line });
  } else {
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const dp = new Int32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          dp[i * cols + j] = Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        out.push({ kind: "context", text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        out.push({ kind: "del", text: midA[i] });
        i += 1;
      } else {
        out.push({ kind: "add", text: midB[j] });
        j += 1;
      }
    }
    while (i < midA.length) out.push({ kind: "del", text: midA[i++] });
    while (j < midB.length) out.push({ kind: "add", text: midB[j++] });
  }

  for (let i = n - suffix; i < n; i++) out.push({ kind: "context", text: a[i] });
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
  const language = options.language ?? detectLanguageFromPath(diff.path);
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
            tokens: tokenizeCodeLine(text, language),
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
        tokens: tokenizeCodeLine(line.text, language),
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
          tokens: tokenizeCodeLine(text, language),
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
    tokens: tokenizeCodeLine(text, language),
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
      resolvedDiff
        ? buildUnifiedDiffRows(resolvedDiff, { tones, expandedGapIds: expandedGaps, language })
        : [],
    [resolvedDiff, tones, expandedGaps, language],
  );

  const splitPairs = useMemo(
    () => (resolvedDiff && mode === "split" ? buildSplitDiffPairs(resolvedDiff, expandedGaps) : []),
    [resolvedDiff, mode, expandedGaps],
  );

  const fileTree = useMemo(() => (files ? buildChangedFileTree(files) : []), [files]);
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

function SplitDiffSurface({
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
  return (
    <ScrollView accessibilityLabel="Split diff" style={styles.splitScroll}>
      <ScrollView horizontal>
        <View>
          {pairs.map((pair) => {
            if (pair.expandable) {
              const label = `Expand ${pair.expandable.hiddenCount} hidden line${pair.expandable.hiddenCount === 1 ? "" : "s"}`;
              return (
                <Pressable
                  key={pair.id}
                  accessibilityRole="button"
                  accessibilityLabel={label}
                  onPress={() => onExpandGap(pair.expandable!.gapId)}
                  style={[styles.splitHunk, { backgroundColor: palette.raised, borderColor: palette.border }]}
                >
                  <Text style={[styles.splitExpandText, { color: palette.accent }]}>⋯ {label}</Text>
                </Pressable>
              );
            }
            if (pair.hunkHeader) {
              return (
                <View key={pair.id} style={[styles.splitHunk, { backgroundColor: palette.raised, borderColor: palette.border }]}>
                  <Text style={[styles.splitHunkText, { color: palette.muted }]}>{pair.hunkHeader}</Text>
                </View>
              );
            }
            const leftTone = pair.left?.kind === "del" ? tones.del : null;
            const rightTone = pair.right?.kind === "add" ? tones.add : null;
            const leftEmpty = pair.left === null;
            const rightEmpty = pair.right === null;
            return (
              <View key={pair.id} style={styles.splitRow}>
                <View
                  style={[
                    styles.splitPane,
                    { borderColor: palette.border },
                    leftTone ? { backgroundColor: leftTone.row } : leftEmpty ? { backgroundColor: palette.raised } : undefined,
                  ]}
                >
                  <View
                    style={[
                      styles.splitGutter,
                      { borderRightColor: palette.border },
                      leftTone ? { backgroundColor: leftTone.gutter } : undefined,
                    ]}
                  >
                    <Text style={[styles.splitNum, { color: leftTone ? leftTone.fg : palette.muted }]}>
                      {pair.left?.oldNumber ?? ""}
                    </Text>
                    <Text style={[styles.splitSign, { color: leftTone ? leftTone.fg : palette.muted }]}>
                      {pair.left?.kind === "del" ? "−" : " "}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={[styles.splitCode, pair.left?.kind === "context" ? styles.splitDim : undefined]}
                  >
                    {pair.left
                      ? tokenizeCodeLine(pair.left.text, language).map((token, idx) => (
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
                    { borderColor: palette.border },
                    rightTone ? { backgroundColor: rightTone.row } : rightEmpty ? { backgroundColor: palette.raised } : undefined,
                  ]}
                >
                  <View
                    style={[
                      styles.splitGutter,
                      { borderRightColor: palette.border },
                      rightTone ? { backgroundColor: rightTone.gutter } : undefined,
                    ]}
                  >
                    <Text style={[styles.splitNum, { color: rightTone ? rightTone.fg : palette.muted }]}>
                      {pair.right?.newNumber ?? ""}
                    </Text>
                    <Text style={[styles.splitSign, { color: rightTone ? rightTone.fg : palette.muted }]}>
                      {pair.right?.kind === "add" ? "+" : " "}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={[styles.splitCode, pair.right?.kind === "context" ? styles.splitDim : undefined]}
                  >
                    {pair.right
                      ? tokenizeCodeLine(pair.right.text, language).map((token, idx) => (
                          <Text key={idx} style={{ color: syntaxColors[token.kind] }}>
                            {token.text}
                          </Text>
                        ))
                      : " "}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>
      </ScrollView>
    </ScrollView>
  );
}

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
  splitRow: { flexDirection: "row", minHeight: 21 },
  splitPane: {
    width: 296,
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
  splitCode: { flex: 1, paddingLeft: 8, fontSize: 12, fontFamily: MONO_FONT, lineHeight: 21 },
  splitDim: { opacity: 0.72 },
  splitHunk: {
    paddingHorizontal: 12,
    paddingVertical: 6,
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
