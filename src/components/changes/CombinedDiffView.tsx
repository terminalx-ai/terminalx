import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, Layers, MessageSquare, EllipsisVertical, X } from "@/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { appendToDraftAndFocus } from "@/lib/drafts";
import {
  buildSplitRows,
  createInlineDiffCommentStore,
  formatDiffLineExcerpt,
  injectDiffCommentsIntoComposer,
  useInlineDiffComments,
  useReviewedFiles,
  type CombinedDiffFile,
  type CombinedDiffFileInput,
  type DiffHunk,
  type DiffLine,
  type DiffLineSide,
  type InlineDiffComment,
  type InlineDiffCommentInput,
  type InlineDiffCommentStore,
  type InlineLineRange,
  type ReviewedFilesStore,
  type ReviewedFileStatus,
  type SplitDiffRow,
} from "@/lib/diffReview";
import type { GitSource } from "@/lib/gitSource";
import { dirName, fileName } from "@/lib/paths";
import { useReducedMotion } from "@/lib/reducedMotion";
import {
  SEMANTIC_REVIEW_CAPABILITY,
  analyzeSemanticDiff,
  buildPrCommentRevisionId,
  type AutofixPayload,
  type InlineReviewCommentResult,
  type PostInlineReviewCommentParams,
  type ReviewFinding,
  type SemanticReviewReport,
} from "@/lib/semanticReview";
import { hasUnifiedCapability, type UnifiedWorkspaceRoutingInput } from "@/lib/unifiedWorkspace";
import { useViewedChanges } from "@/lib/viewedChanges";
import type { ChangedFile } from "@/types/session";
import {
  InlineCommentComposer,
  InlineCommentThreadCard,
  LineRangeGutterButton,
  PendingReviewCommentsBar,
  useLineRangeSelection,
} from "./InlineDiffComments";
import { FileReviewedToggle, type ReviewedFilesFilter } from "./ReviewedFilesBar";
import { DiffStats, formatSize, TooLargeState } from "./FileDiff";
import { STATUS_LETTER } from "./FileList";
import { useCombinedDiffContents, useContentsArriving } from "./CombinedDiffContents";
import { useCombinedDiffModel } from "./CombinedDiffModel";
import { CombinedDiffViewport, CombinedDiffWindow, CombinedDiffLines, COMBINED_FILE_WINDOW_THRESHOLD, COMBINED_LINE_WINDOW_THRESHOLD } from "./CombinedDiffWindow";
import type { AnalysisGap } from "./AnalysisGaps";
import { BugCatcherPanel } from "./BugCatcherPanel";
import { SemanticModeToggle, SemanticReviewGuide, type SemanticViewMode } from "./SemanticReviewGuide";

export type CombinedDiffLayoutMode = "unified" | "split";

export interface CombinedDiffViewProps {
  /** Workspace key scoping reviewed-file state. */
  workspaceKey: string;
  /** Preloaded file diffs (takes precedence over `source` + `changedFiles`). */
  files?: readonly CombinedDiffFileInput[];
  /** Live GitSource loader used when wiring directly into ChangesPanel. */
  source?: GitSource;
  changedFiles?: readonly ChangedFile[];
  base?: string;
  head?: string | null;
  hideWhitespace?: boolean;
  /** Initial layout mode ("unified" | "split"). */
  initialMode?: CombinedDiffLayoutMode;
  /** Active chat tab id for direct "Send N review comments to Chat" injection. */
  reviewTabId?: string | null;
  /** Optional custom callback when sending review comments to chat. */
  onSendCommentsToChat?: (prompt: string, comments: readonly InlineDiffComment[]) => void;
  /** Optional external stores for controlled/shared state and testing. */
  reviewedStore?: ReviewedFilesStore;
  commentStore?: InlineDiffCommentStore;
  /** Compact focused turn-review layout without the secondary summary/filter toolbar. */
  turnReviewMode?: boolean;
  /** Whether to show the right-hand "Agent Edits" file navigation rail. */
  showAgentEditsRail?: boolean;
  /** Heading shown at the top of the right-hand file rail. */
  agentEditsTitle?: string;
  /** Optional case-insensitive file path filter query. */
  searchQuery?: string;
  /** Optional file path to scroll into view when opened. */
  focusPath?: string | null;
  /** Monotonic sequence counter to re-trigger scrolling when re-clicking the same file. */
  focusSeq?: number;
  /** Optional callback to open a file directly in the workspace editor (e.g. when too large to diff). */
  openFileAction?: (path: string) => (() => void) | undefined;
  /** Whether the user explicitly toggled the Agent Edits rail open (forces visible even on narrow panels). */
  forceAgentEditsRail?: boolean;
  /** Optional callback to dismiss the narrow-viewport overlay Agent Edits rail (Escape, backdrop, or file pick). */
  onCloseAgentEditsRail?: () => void;
  /** Optional precomputed semantic review report (skips lazy IPC when supplied). */
  semanticReport?: SemanticReviewReport | null;
  /** Optional local workspace path override for semantic diff analysis & autofix prompts. */
  workspaceDir?: string | null;
  /** Optional local workspace path forwarded to inline PR review comments. */
  workspacePath?: string | null;
  /** Optional callback when 1-click Autofix in Session dispatches from Guide View or Bug Catcher. */
  onAutofixFinding?: (payload: AutofixPayload, findings: readonly ReviewFinding[]) => void | Promise<void>;
  /** Active GitHub PR number for posting inline review comments from Semantic Review. */
  prNumber?: number | null;
  /** Active GitHub PR head commit SHA for anchoring inline review comments. */
  commitSha?: string | null;
  /** Optional alias for the active GitHub PR head commit SHA. */
  prCommitSha?: string | null;
  /** Optional GitHub repository slug (`owner/repo` or `host/owner/repo`) for inline review comments. */
  prRepo?: string | null;
  /** Optional override poster function for inline PR review comments (defaults to Tauri IPC). */
  onPostInlinePrComment?: (params: PostInlineReviewCommentParams) => Promise<InlineReviewCommentResult>;
  className?: string;
}

function buildUnifiedDiffFromModel(files: readonly CombinedDiffFile[]): string {
  const chunks: string[] = [];
  for (const file of files) {
    if (file.isBinary || file.isTooLarge || file.hunks.length === 0) continue;
    const oldPath = file.oldPath ?? file.path;
    const headerOld = file.status === "added" ? "/dev/null" : `a/${oldPath}`;
    const headerNew = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
    chunks.push(`diff --git a/${oldPath} b/${file.path}`);
    if (file.status === "added") chunks.push("new file mode 100644");
    else if (file.status === "deleted") chunks.push("deleted file mode 100644");
    else if (file.status === "renamed" && file.oldPath) {
      chunks.push(`rename from ${file.oldPath}`, `rename to ${file.path}`);
    }
    chunks.push(`--- ${headerOld}`, `+++ ${headerNew}`);
    for (const hunk of file.hunks) {
      chunks.push(hunk.header);
      for (const line of hunk.lines) {
        const prefix = line.type === "add" ? "+" : line.type === "delete" ? "-" : " ";
        chunks.push(`${prefix}${line.content}`);
      }
    }
  }
  return chunks.join("\n");
}

interface GapExpansionState {
  top: number;
  bottom: number;
  all?: boolean;
}

const CONTEXT_EXPAND_STEP = 10;
const EMPTY_COMMENTS: readonly InlineDiffComment[] = [];
const splitRowsCache = new WeakMap<DiffHunk, readonly SplitDiffRow[]>();

function getCachedSplitRows(hunk: DiffHunk): readonly SplitDiffRow[] {
  let rows = splitRowsCache.get(hunk);
  if (!rows) {
    rows = buildSplitRows(hunk);
    splitRowsCache.set(hunk, rows);
  }
  return rows;
}

function buildGapContextLines(
  lines: readonly string[],
  startNewLine: number,
  startOldLine: number,
  count: number,
): DiffLine[] {
  const out: DiffLine[] = [];
  for (let i = 0; i < count; i++) {
    const newNum = startNewLine + i;
    const oldNum = startOldLine + i;
    const content = lines[newNum - 1];
    if (content === undefined) break;
    out.push({
      type: "context",
      content,
      oldLineNumber: oldNum > 0 ? oldNum : null,
      newLineNumber: newNum > 0 ? newNum : null,
      oldPosition: Math.max(1, oldNum),
      newPosition: Math.max(1, newNum),
    });
  }
  return out;
}


function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

function extractExcerptForRange(
  hunks: readonly DiffHunk[],
  side: DiffLineSide,
  startLine: number,
  endLine: number,
): string {
  const matched: DiffLine[] = [];
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const num = side === "old" ? line.oldLineNumber : line.newLineNumber;
      if (num !== null && num >= startLine && num <= endLine) {
        matched.push(line);
      }
    }
  }
  return formatDiffLineExcerpt(matched);
}

/**
 * Combined multi-file diff viewer with unified/split layout toggle, keyboard
 * file navigation (`j`/`k`), content-hash-invalidated reviewed checkboxes, and
 * interactive inline line-range commenting.
 */
export function CombinedDiffView({
  workspaceKey,
  files: preloadedFiles,
  source,
  changedFiles,
  base,
  head = null,
  hideWhitespace = false,
  initialMode = "unified",
  reviewTabId,
  onSendCommentsToChat,
  reviewedStore,
  commentStore: externalCommentStore,
  turnReviewMode = false,
  showAgentEditsRail = false,
  agentEditsTitle = "Agent edits",
  searchQuery = "",
  focusPath = null,
  focusSeq = 0,
  openFileAction,
  forceAgentEditsRail = false,
  onCloseAgentEditsRail,
  semanticReport: externalSemanticReport,
  workspaceDir,
  workspacePath,
  onAutofixFinding,
  prNumber = null,
  commitSha = null,
  prCommitSha = null,
  prRepo = null,
  onPostInlinePrComment,
  className,
}: CombinedDiffViewProps) {
  const [localCommentStore] = useState<InlineDiffCommentStore>(() =>
    createInlineDiffCommentStore(),
  );
  const activeCommentStore = externalCommentStore ?? localCommentStore;
  const reducedMotion = useReducedMotion();

  const [mode, setMode] = useState<CombinedDiffLayoutMode>(initialMode);
  const [reviewViewMode, setReviewViewMode] = useState<SemanticViewMode>("flat");
  const [bugCatcherOpen, setBugCatcherOpen] = useState(false);
  const [loadedSemanticReport, setLoadedSemanticReport] = useState<SemanticReviewReport | null>(null);
  const [semanticLoading, setSemanticLoading] = useState(false);
  const [semanticError, setSemanticError] = useState<string | null>(null);
  const [semanticRetrySeq, setSemanticRetrySeq] = useState(0);
  const [analysisGaps, setAnalysisGaps] = useState<readonly AnalysisGap[]>([]);
  const [dispatchedFindingIds, setDispatchedFindingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [postedPrComments, setPostedPrComments] = useState<
    Record<string, InlineReviewCommentResult>
  >({});
  const [postingPrKeys, setPostingPrKeys] = useState<ReadonlySet<string>>(() => new Set());
  const inFlightPrKeysRef = useRef<Set<string>>(new Set());
  const effectiveCommitSha = prCommitSha ?? commitSha ?? null;
  const activePrRevisionId = useMemo(
    () => buildPrCommentRevisionId({ prRepo, prNumber, prCommitSha: effectiveCommitSha }),
    [prRepo, prNumber, effectiveCommitSha],
  );
  const activePrRevisionIdRef = useRef(activePrRevisionId);
  activePrRevisionIdRef.current = activePrRevisionId;
  const lastAnalyzedKeyRef = useRef<string | null>(null);
  const [reviewedFilter, setReviewedFilter] = useState<ReviewedFilesFilter>("all");
  const [showFileJump, setShowFileJump] = useState(false);
  const { contents: loadedMap, loading: loadingContents } = useCombinedDiffContents(source, changedFiles, base, head, !preloadedFiles);
  const contentsArriving = useContentsArriving(loadingContents, Object.keys(loadedMap).length);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedGaps, setExpandedGaps] = useState<Record<string, GapExpansionState>>({});
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [sendNotice, setSendNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  const handleExpandGap = useCallback((gapKey: string, direction: "top" | "bottom" | "all") => {
    setExpandedGaps((prev) => {
      const cur = prev[gapKey] ?? { top: 0, bottom: 0 };
      if (direction === "all") return { ...prev, [gapKey]: { ...cur, all: true } };
      if (direction === "top") return { ...prev, [gapKey]: { ...cur, top: cur.top + CONTEXT_EXPAND_STEP } };
      return { ...prev, [gapKey]: { ...cur, bottom: cur.bottom + CONTEXT_EXPAND_STEP } };
    });
  }, []);

  const lastInputs = useRef<readonly CombinedDiffFileInput[]>([]);
  const effectiveInputs = useMemo<readonly CombinedDiffFileInput[]>(() => {
    if (preloadedFiles) return preloadedFiles;
    if (!changedFiles) return [];
    const next = changedFiles.map((file) => {
      const loaded = loadedMap[file.path];
      return {
        path: file.path,
        oldPath: file.oldPath,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        blobHash: file.blobHash,
        before: loaded?.before,
        after: loaded?.after,
        isTooLarge: loaded?.isTooLarge,
      };
    });
    // An unchanged status poll allocates new metadata rows, but must not
    // rebuild every text diff and split every file into lines again.
    const previous = lastInputs.current;
    if (previous.length === next.length && next.every((file, index) => {
      const prior = previous[index];
      return Object.keys(file).every((key) => file[key as keyof typeof file] === prior[key as keyof CombinedDiffFileInput]);
    })) return previous;
    lastInputs.current = next;
    return next;
  }, [preloadedFiles, changedFiles, loadedMap]);

  const { model, rawFileLinesByPath } = useCombinedDiffModel(effectiveInputs, hideWhitespace);

  const localWorkspaceDir = useMemo(() => {
    if (workspacePath) return workspacePath;
    if (workspaceDir) return workspaceDir;
    if (source && !source.cloud && source.key.startsWith("local:")) {
      return source.key.slice(6);
    }
    return null;
  }, [workspacePath, workspaceDir, source]);

  const remoteSemanticCapable = Boolean(
    source?.cloud && hasUnifiedCapability(source.remoteClient, SEMANTIC_REVIEW_CAPABILITY),
  );
  const remoteSemanticRouting = useMemo<UnifiedWorkspaceRoutingInput | undefined>(() => {
    if (!source?.cloud) return undefined;
    return {
      client: source.remoteClient ?? null,
      targetKey: source.key,
      repo: source.remoteRepo ?? null,
    };
  }, [source?.cloud, source?.remoteClient, source?.key, source?.remoteRepo]);

  const semanticActivated = reviewViewMode === "guide" || bugCatcherOpen;
  const effectiveSemanticReport = externalSemanticReport ?? loadedSemanticReport;
  const semanticPending = semanticLoading || (contentsArriving && !effectiveSemanticReport);

  // Null while the files' text is arriving: the hashes change as each one arrives, and each change would analyze again.
  const semanticFingerprint = useMemo(() => {
    if (!semanticActivated || externalSemanticReport !== undefined || contentsArriving) return null;
    const filesKey = model.files.map((f) => `${f.path}:${f.contentHash}`).join(",");
    return `${localWorkspaceDir ?? ""}|${remoteSemanticCapable ? source?.key ?? "" : ""}|${base ?? ""}|${head ?? ""}|${filesKey}|${semanticRetrySeq}`;
  }, [
    semanticActivated,
    externalSemanticReport,
    contentsArriving,
    model.files,
    localWorkspaceDir,
    remoteSemanticCapable,
    source?.key,
    base,
    head,
    semanticRetrySeq,
  ]);

  // Given the text on screen, an analysis sees only what was read; reading the repository itself, it sees every file.
  // A ref, so a status poll that rebuilds the contents does not start the analysis over.
  const gapsNow = useRef<readonly AnalysisGap[]>([]);
  gapsNow.current =
    !preloadedFiles && (localWorkspaceDir || (source?.cloud && remoteSemanticCapable))
      ? []
      : effectiveInputs.flatMap((file): AnalysisGap[] => {
          if (file.isTooLarge) return [{ path: file.path, reason: "too-large" }];
          const unread = !preloadedFiles && (!loadedMap[file.path] || loadedMap[file.path].error !== undefined);
          return unread ? [{ path: file.path, reason: "unread" }] : [];
        });

  // Lazily invoke semantic diff analysis ONLY after the user switches to Guide View or opens Bug Catcher.
  useEffect(() => {
    if (!semanticActivated || externalSemanticReport !== undefined || !semanticFingerprint) return;
    if (lastAnalyzedKeyRef.current === semanticFingerprint && loadedSemanticReport) return;

    let cancelled = false;
    setSemanticLoading(true);
    setSemanticError(null);

    const gaps = gapsNow.current;
    const request =
      !preloadedFiles && source?.cloud && remoteSemanticCapable && remoteSemanticRouting
        ? analyzeSemanticDiff({
            remote: remoteSemanticRouting,
            repo: source.remoteRepo ?? null,
            baseRef: base ?? null,
            headRef: head ?? null,
          })
        : !preloadedFiles && localWorkspaceDir
          ? analyzeSemanticDiff({
              cwd: localWorkspaceDir,
              baseRef: base ?? null,
              headRef: head ?? null,
            })
          : analyzeSemanticDiff({
              rawDiff: buildUnifiedDiffFromModel(model.files),
              baseRef: base ?? null,
              headRef: head ?? null,
              ...(remoteSemanticRouting ? { remote: remoteSemanticRouting } : {}),
            });

    void request
      .then((report) => {
        if (cancelled) return;
        lastAnalyzedKeyRef.current = semanticFingerprint;
        setLoadedSemanticReport(report);
        setAnalysisGaps(gaps);
        setSemanticLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setSemanticError(err instanceof Error ? err.message : String(err));
        setSemanticLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    semanticActivated,
    externalSemanticReport,
    semanticFingerprint,
    loadedSemanticReport,
    preloadedFiles,
    localWorkspaceDir,
    remoteSemanticCapable,
    remoteSemanticRouting,
    source?.cloud,
    source?.remoteRepo,
    base,
    head,
    model.files,
  ]);

  const hashList = useMemo(
    () => model.files.map((f) => ({ path: f.path, contentHash: f.contentHash })),
    [model.files],
  );

  const reviewed = useReviewedFiles(workspaceKey, hashList, reviewedStore);
  const viewed = useViewedChanges(workspaceKey);
  const commentApi = useInlineDiffComments(activeCommentStore);
  const rangeSelection = useLineRangeSelection();

  const changedFileByPath = useMemo(() => {
    const map = new Map<string, ChangedFile>();
    for (const file of changedFiles ?? []) map.set(file.path, file);
    return map;
  }, [changedFiles]);

  // Keep CombinedDiffView's reviewed marks synchronized with Single-mode & ReviewStack's `useViewedChanges`.
  const shouldSyncViewed = !reviewedStore && Boolean(changedFiles?.length);
  useEffect(() => {
    if (!shouldSyncViewed) return;
    // Collect all pending changes first so synchronization writes localStorage once instead of once per file.
    const toMark: Array<{ path: string; contentHash: string }> = [];
    const toUnmark: string[] = [];
    for (const file of model.files) {
      const cf = changedFileByPath.get(file.path);
      if (!cf?.blobHash) continue;
      const isViewed = viewed.status(cf).viewed;
      const currentStatus = reviewed.getStatus(file.path, file.contentHash);
      if (isViewed && !currentStatus.reviewed) {
        toMark.push({ path: file.path, contentHash: file.contentHash });
      } else if (!isViewed && currentStatus.reviewed) {
        toUnmark.push(file.path);
      }
    }
    if (toMark.length > 0 || toUnmark.length > 0) {
      reviewed.applyBatch({ mark: toMark, unmark: toUnmark });
    }
  }, [shouldSyncViewed, model.files, changedFileByPath, viewed, reviewed]);

  const reviewedRef = useRef(reviewed);
  reviewedRef.current = reviewed;
  const viewedRef = useRef(viewed);
  viewedRef.current = viewed;
  const changedFileByPathRef = useRef(changedFileByPath);
  changedFileByPathRef.current = changedFileByPath;
  const shouldSyncViewedRef = useRef(shouldSyncViewed);
  shouldSyncViewedRef.current = shouldSyncViewed;

  const handleToggleFileReviewed = useCallback(
    (path: string, contentHash: string) => {
      const currentReviewed = reviewedRef.current;
      const wasReviewed = currentReviewed.getStatus(path, contentHash).reviewed;
      const nextReviewed = !wasReviewed;
      if (nextReviewed) currentReviewed.markReviewed(path, contentHash);
      else currentReviewed.unmarkReviewed(path);
      if (shouldSyncViewedRef.current) {
        const cf = changedFileByPathRef.current.get(path);
        if (cf?.blobHash) viewedRef.current.set(cf, nextReviewed);
      }
    },
    [],
  );

  const handleMarkAllReviewed = useCallback(() => {
    reviewed.markAll();
    if (shouldSyncViewed && changedFiles?.length) {
      viewed.setMany(changedFiles, true);
    }
  }, [reviewed, shouldSyncViewed, changedFiles, viewed]);

  const handleResetAllReviewed = useCallback(() => {
    reviewed.clear();
    if (shouldSyncViewed && changedFiles?.length) {
      viewed.setMany(changedFiles, false);
    }
  }, [reviewed, shouldSyncViewed, changedFiles, viewed]);

  const effectiveFilter: ReviewedFilesFilter =
    reviewedFilter === "stale" && reviewed.progress.staleCount === 0
      ? "all"
      : reviewedFilter;

  const normalizedSearch = searchQuery.trim().toLowerCase();

  const visibleFiles = useMemo(() => {
    return model.files.filter((file) => {
      if (normalizedSearch && !file.path.toLowerCase().includes(normalizedSearch)) {
        return false;
      }
      if (effectiveFilter === "all") return true;
      const status = reviewed.getStatus(file.path, file.contentHash);
      return effectiveFilter === "stale" ? status.stale : !status.reviewed;
    });
  }, [model.files, normalizedSearch, effectiveFilter, reviewed]);

  const handleToggleCollapse = useCallback((filePath: string) => {
    setCollapsed((prev) => ({ ...prev, [filePath]: !prev[filePath] }));
  }, []);

  const addComment = commentApi.addComment;
  const handleAddComment = useCallback(
    (input: InlineDiffCommentInput) => {
      addComment(input);
      rangeSelection.clearSelection();
      setSendNotice(null);
    },
    [addComment, rangeSelection.clearSelection],
  );

  const reviewedStatusByPath = useMemo(() => {
    const map = new Map<string, ReviewedFileStatus>();
    for (const file of model.files) {
      map.set(file.path, reviewed.getStatus(file.path, file.contentHash));
    }
    return map;
  }, [model.files, reviewed]);

  const commentsByFile = useMemo(() => {
    if (commentApi.comments.length === 0) return null;
    const map = new Map<string, InlineDiffComment[]>();
    for (const comment of commentApi.comments) {
      let list = map.get(comment.filePath);
      if (!list) {
        list = [];
        map.set(comment.filePath, list);
      }
      list.push(comment);
    }
    return map;
  }, [commentApi.comments]);

  const allCollapsed =
    visibleFiles.length > 0 && visibleFiles.every((file) => Boolean(collapsed[file.path]));

  const handleToggleAllCollapse = () => {
    const nextValue = !allCollapsed;
    setCollapsed((prev) => {
      const next = { ...prev };
      for (const file of visibleFiles) {
        next[file.path] = nextValue;
      }
      return next;
    });
  };

  // Keep activeIndex in bounds when visible file list shrinks.
  useEffect(() => {
    if (visibleFiles.length === 0) {
      setActiveIndex(0);
    } else if (activeIndex >= visibleFiles.length) {
      setActiveIndex(visibleFiles.length - 1);
    }
  }, [visibleFiles.length, activeIndex]);

  const jumpToFile = useCallback(
    (nextIdx: number) => {
      if (visibleFiles.length === 0) return;
      const clamped = Math.max(0, Math.min(visibleFiles.length - 1, nextIdx));
      setActiveIndex(clamped);
      const target = visibleFiles[clamped];
      if (!target) return;
      const el = sectionRefs.current.get(target.anchorId);
      el?.scrollIntoView?.({ block: "nearest" });
    },
    [visibleFiles],
  );

  // Scroll to an explicitly focused file path (e.g. clicking a file in Changes or TurnChanges).
  useEffect(() => {
    if (!focusPath) return;
    const idx = visibleFiles.findIndex((file) => file.path === focusPath || file.path.endsWith(`/${focusPath}`));
    if (idx < 0) return;
    const target = visibleFiles[idx];
    if (target) {
      setCollapsed((prev) => (prev[target.path] ? { ...prev, [target.path]: false } : prev));
    }
    jumpToFile(idx);
  }, [focusPath, focusSeq, visibleFiles, jumpToFile, loadingContents]);

  useEffect(() => {
    if (!showAgentEditsRail || !forceAgentEditsRail || !onCloseAgentEditsRail) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseAgentEditsRail();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showAgentEditsRail, forceAgentEditsRail, onCloseAgentEditsRail]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isEditableTarget(e.target) || visibleFiles.length === 0) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "j") {
      e.preventDefault();
      jumpToFile(activeIndex + 1);
    } else if (e.key === "k") {
      e.preventDefault();
      jumpToFile(activeIndex - 1);
    }
  };

  const canSendToChat = Boolean(onSendCommentsToChat || reviewTabId);

  const handleSendToChat = (prompt: string, sentComments: readonly InlineDiffComment[]) => {
    if (onSendCommentsToChat) {
      onSendCommentsToChat(prompt, sentComments);
    } else if (reviewTabId) {
      injectDiffCommentsIntoComposer(reviewTabId, sentComments);
    } else {
      return;
    }
    commentApi.markSent(sentComments.map((c) => c.id));
    setSendNotice(
      `Sent ${sentComments.length} review ${sentComments.length === 1 ? "comment" : "comments"} to chat.`,
    );
  };

  const handleCopyPrompt = (prompt: string) => {
    void copyText(prompt).catch(() => {});
  };

  const handleJumpToFilePath = useCallback(
    (filePath: string) => {
      setReviewViewMode("flat");
      setReviewedFilter("all");
      setCollapsed((prev) => (prev[filePath] ? { ...prev, [filePath]: false } : prev));
      const idx = model.files.findIndex(
        (file) => file.path === filePath || file.path.endsWith(`/${filePath}`),
      );
      if (idx < 0) return;
      setActiveIndex(idx);
      const target = model.files[idx];
      if (!target) return;
      // Wait a microtask/frame if transitioning from Guide View back to Flat files so the section mounts.
      window.requestAnimationFrame(() => {
        const el = sectionRefs.current.get(target.anchorId);
        el?.scrollIntoView?.({ block: "nearest" });
      });
    },
    [model.files],
  );

  const canAutofixInSession = Boolean(onAutofixFinding || reviewTabId);

  const handleAutofixDispatch = useCallback(
    async (payload: AutofixPayload, targetFindings: readonly ReviewFinding[]) => {
      if (!onAutofixFinding && !reviewTabId) {
        return;
      }
      const includedIdSet = new Set(payload.findingIds);
      const deliveredFindings = targetFindings.filter((f) => includedIdSet.has(f.id));
      const deliveredIds = deliveredFindings.map((f) => f.id);
      if (deliveredIds.length === 0) {
        return;
      }
      if (onAutofixFinding) {
        await onAutofixFinding(payload, deliveredFindings);
      } else if (reviewTabId) {
        appendToDraftAndFocus(reviewTabId, payload.prompt);
      }
      setDispatchedFindingIds((prev) => {
        const next = new Set(prev);
        for (const id of deliveredIds) next.add(id);
        return next;
      });
      setSendNotice(
        `Added ${deliveredIds.length} ${deliveredIds.length === 1 ? "finding" : "findings"} to your message. Send it when it says what you want.`,
      );
    },
    [onAutofixFinding, reviewTabId],
  );

  const handleResetAutofix = useCallback((findingId: string) => {
    setDispatchedFindingIds((prev) => {
      if (!prev.has(findingId)) return prev;
      const next = new Set(prev);
      next.delete(findingId);
      return next;
    });
  }, []);

  const handleAcquirePrPostLock = useCallback((revisionKey: string) => {
    if (inFlightPrKeysRef.current.has(revisionKey)) return false;
    inFlightPrKeysRef.current.add(revisionKey);
    setPostingPrKeys(new Set(inFlightPrKeysRef.current));
    return true;
  }, []);

  const handleReleasePrPostLock = useCallback((revisionKey: string) => {
    if (!inFlightPrKeysRef.current.delete(revisionKey)) return;
    setPostingPrKeys(new Set(inFlightPrKeysRef.current));
  }, []);

  const handlePrCommentPosted = useCallback(
    (revisionKey: string, result: InlineReviewCommentResult) => {
      if (!revisionKey.startsWith(`${activePrRevisionIdRef.current}:`)) return;
      setPostedPrComments((prev) => ({ ...prev, [revisionKey]: result }));
      setSendNotice(`Commented on ${result.path}, line ${result.line}.`);
    },
    [],
  );

  const semanticFindings = effectiveSemanticReport?.staticFindings ?? [];
  const remainingBugFindings = useMemo(
    () => semanticFindings.filter((f) => !dispatchedFindingIds.has(f.id)).length,
    [semanticFindings, dispatchedFindingIds],
  );

  if (model.files.length === 0) {
    return (
      <div
        data-testid="combined-diff-empty"
        className={cn(
          "flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center text-support text-muted-foreground",
          className,
        )}
      >
        <Layers aria-hidden className="size-4 text-faint" />
        <span>No changed files to review.</span>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      data-testid="combined-diff-view"
      className={cn("@container flex h-full min-h-0 flex-col bg-background outline-none", className)}
    >
      {/* Compact unified sticky header combining file stats, reviewed progress/filter, layout toggle, and on-demand file jump */}
      {!turnReviewMode && (
      <div
        data-testid="combined-sticky-header"
        className="shrink-0 bg-popover text-dense"
      >
        <div className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5">
          <span data-testid="reviewed-files-bar" className="shrink-0 font-medium tabular-nums text-foreground">
            {reviewed.progress.reviewedCount} of {reviewed.progress.totalCount} viewed
          </span>
          <DiffStats additions={model.totalAdditions} deletions={model.totalDeletions} />
          {reviewed.progress.staleCount > 0 && (
            <button type="button" data-testid="reviewed-stale-summary" title="Edited after you viewed them. Press to see only these." onClick={() => setReviewedFilter(effectiveFilter === "stale" ? "all" : "stale")}
              className="shrink-0 rounded-md text-warning tabular-nums outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45">
              {reviewed.progress.staleCount} changed since
            </button>
          )}
          {reviewViewMode === "flat" && effectiveFilter !== "all" && (
            <button type="button" data-testid="reviewed-filter-clear" aria-label={`Remove filter: ${effectiveFilter === "stale" ? "Changed since viewed" : "Not viewed yet"}`} onClick={() => setReviewedFilter("all")}
              className="tx-control tx-pressable inline-flex h-6 items-center gap-1 rounded-[8px] ps-2 pe-1.5 text-foreground">
              {effectiveFilter === "stale" ? "Changed since viewed" : "Not viewed yet"}<X aria-hidden className="size-3 text-faint" />
            </button>
          )}
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {(bugCatcherOpen || (effectiveSemanticReport && remainingBugFindings > 0)) && (
              <Button size="xs" variant={bugCatcherOpen ? "secondary" : "ghost"} data-testid="combined-bug-catcher-toggle" aria-pressed={bugCatcherOpen} title="What the analysis found in these changes" onClick={() => setBugCatcherOpen((prev) => !prev)}>
                {remainingBugFindings > 0 && effectiveSemanticReport ? `${remainingBugFindings} ${remainingBugFindings === 1 ? "finding" : "findings"}` : "Findings"}
              </Button>
            )}
            <SemanticModeToggle value={reviewViewMode} onChange={setReviewViewMode} />
            <DropdownMenu>
              <WithTooltip label="View options"><DropdownMenuTrigger asChild><Button size="icon-xs" variant="ghost" aria-label="View options" data-testid="combined-view-options"><EllipsisVertical /></Button></DropdownMenuTrigger></WithTooltip>
              <DropdownMenuContent align="end" className="w-60">
                {reviewViewMode === "flat" && <>
                  <DropdownMenuRadioGroup value={mode} onValueChange={(next) => setMode(next as CombinedDiffLayoutMode)}>
                    <DropdownMenuRadioItem value="unified">Unified</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="split">Side by side</DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuRadioGroup value={effectiveFilter} onValueChange={(next) => setReviewedFilter(next as ReviewedFilesFilter)}>
                    <DropdownMenuRadioItem value="all">Every file</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="unreviewed" data-testid="reviewed-filter-unreviewed">Not viewed yet</DropdownMenuRadioItem>
                    {reviewed.progress.staleCount > 0 && <DropdownMenuRadioItem value="stale" data-testid="reviewed-filter-stale">Changed since viewed</DropdownMenuRadioItem>}
                  </DropdownMenuRadioGroup>
                  <DropdownMenuSeparator />
                  {visibleFiles.length > 1 && <DropdownMenuItem data-testid="combined-jump-toggle" onSelect={() => setShowFileJump((prev) => !prev)}>{showFileJump ? "Hide the file strip" : "Show a strip of files to jump to"}</DropdownMenuItem>}
                  {visibleFiles.length > 1 && <DropdownMenuItem data-testid="combined-toggle-all" onSelect={handleToggleAllCollapse}>{allCollapsed ? "Expand all files" : "Collapse all files"}</DropdownMenuItem>}
                  {reviewed.progress.reviewedCount < reviewed.progress.totalCount && <DropdownMenuItem data-testid="combined-mark-all-reviewed" onSelect={handleMarkAllReviewed}>Mark all as viewed</DropdownMenuItem>}
                  {(reviewed.progress.reviewedCount > 0 || reviewed.progress.staleCount > 0) && <DropdownMenuItem data-testid="combined-reset-reviewed" onSelect={handleResetAllReviewed}>Clear the viewed marks</DropdownMenuItem>}
                  <DropdownMenuSeparator />
                </>}
                <DropdownMenuItem data-testid="combined-bug-catcher-menu" onSelect={() => setBugCatcherOpen((prev) => !prev)}>{bugCatcherOpen ? "Hide findings" : "Show findings"}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Subtle 2px progress accent line integrated into the header bottom edge */}
        {reviewed.progress.totalCount > 0 && (
          <div
            role="progressbar"
            aria-label="Reviewed files progress"
            aria-valuemin={0}
            aria-valuemax={reviewed.progress.totalCount}
            aria-valuenow={reviewed.progress.reviewedCount}
            className="h-0.5 w-full bg-well"
          >
            <div
              className={cn(
                "h-full",
                !reducedMotion && "transition-[width,background-color] duration-200",
                reviewed.progress.reviewedCount === reviewed.progress.totalCount ? "bg-success" : "bg-foreground",
              )}
              style={{ width: `${reviewed.progress.percent}%` }}
            />
          </div>
        )}

        {/* On-demand collapsible file-jump strip */}
        {reviewViewMode === "flat" && showFileJump && visibleFiles.length > 1 && (
          <nav
            aria-label="Changed files"
            data-testid="combined-diff-file-list"
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-3 py-1.5 scrollbar-thin"
          >
            {visibleFiles.map((file, idx) => {
              const isActive = idx === activeIndex;
              const statusMeta = STATUS_LETTER[file.status];
              const status = reviewed.getStatus(file.path, file.contentHash);
              return (
                <button
                  key={file.anchorId}
                  type="button"
                  aria-current={isActive ? "true" : undefined}
                  onClick={() => jumpToFile(idx)}
                  title={file.path}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-[8px] border px-2.5 py-0.5 font-mono text-dense transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                    isActive
                      ? "border-accent/50 bg-accent/12 font-medium text-foreground"
                      : status.reviewed
                        ? "border-hairline bg-card/60 text-muted-foreground hover:border-hairline-strong hover:text-foreground"
                        : "border-hairline bg-card text-muted-foreground hover:border-hairline-strong hover:text-foreground",
                  )}
                >
                  <span
                    className={cn(
                      "font-semibold",
                      file.status === "added"
                        ? "text-add"
                        : file.status === "deleted"
                          ? "text-destructive"
                          : file.status === "renamed"
                            ? "text-info"
                            : "text-warning",
                    )}
                  >
                    {statusMeta.letter}
                  </span>
                  <span className="max-w-44 truncate">{fileName(file.path)}</span>
                  {status.reviewed && <CheckCircle2 aria-hidden className="size-3 text-add" />}
                </button>
              );
            })}
          </nav>
        )}
      </div>
      )}

      {sendNotice && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-dense text-foreground"
        >
          <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-add" />
          <span className="min-w-0 flex-1 truncate">{sendNotice}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setSendNotice(null)}
            className="grid size-4 shrink-0 place-items-center rounded text-faint outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            <X aria-hidden className="size-3" />
          </button>
        </div>
      )}

      {/* Multi-file diff stream (Flat files or Semantic Guide View) + optional right-hand rails */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {reviewViewMode === "guide" ? (
          <SemanticReviewGuide
            report={effectiveSemanticReport}
            loading={semanticPending}
            gaps={externalSemanticReport === undefined ? analysisGaps : undefined}
            error={semanticError}
            onRetry={() => {
              lastAnalyzedKeyRef.current = null;
              setSemanticRetrySeq((n) => n + 1);
            }}
            workspaceDir={localWorkspaceDir}
            workspacePath={localWorkspaceDir}
            remoteSemanticRouting={remoteSemanticRouting}
            remoteSemanticCapable={remoteSemanticCapable}
            onJumpToFile={(filePath) => handleJumpToFilePath(filePath)}
            dispatchedFindingIds={dispatchedFindingIds}
            onAutofix={canAutofixInSession ? handleAutofixDispatch : undefined}
            onResetAutofix={handleResetAutofix}
            prNumber={prNumber}
            commitSha={effectiveCommitSha}
            prCommitSha={effectiveCommitSha}
            prRepo={prRepo}
            postedPrComments={postedPrComments}
            onPrCommentPosted={handlePrCommentPosted}
            postingPrKeys={postingPrKeys}
            onAcquirePrPostLock={handleAcquirePrPostLock}
            onReleasePrPostLock={handleReleasePrPostLock}
            onPostPrComment={onPostInlinePrComment}
            className="min-h-0 min-w-0 flex-1"
          />
        ) : (
        <div
          ref={viewportRef}
          data-testid="combined-diff-scroller"
          className={cn(
            "min-h-0 min-w-0 flex-1 overflow-y-auto scrollbar-thin",
            turnReviewMode ? "divide-y divide-hairline bg-background" : "divide-y divide-hairline bg-background",
          )}
        >
          <CombinedDiffViewport.Provider value={viewportRef}>
          {visibleFiles.length === 0 ? (
            <div
              data-testid="combined-filter-empty"
              className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-support text-muted-foreground"
            >
              <CheckCircle2 aria-hidden className="size-4 text-add" />
              <span>
                {normalizedSearch
                  ? `No files match "${searchQuery.trim()}".`
                  : effectiveFilter === "stale"
                    ? "No files have changed since your last review."
                    : "All files in this scope are marked reviewed."}
              </span>
              {!normalizedSearch && (
                <Button size="xs" variant="outline" onClick={() => setReviewedFilter("all")}>
                  Show all files
                </Button>
              )}
            </div>
          ) : (
            visibleFiles.map((file, fileIdx) => {
              const isActive = fileIdx === activeIndex;
              const isCollapsed = Boolean(collapsed[file.path]);
              const fileStatus =
                reviewedStatusByPath.get(file.path) ??
                reviewed.getStatus(file.path, file.contentHash);
              const fileComments = commentsByFile?.get(file.path) ?? EMPTY_COMMENTS;
              const loadError = loadedMap[file.path]?.error;
              const fileSize = loadedMap[file.path]?.size;
              const rawLines = rawFileLinesByPath.get(file.path);
              const activeSelection =
                rangeSelection.selection?.filePath === file.path
                  ? rangeSelection.selection
                  : null;
              const selectionDragging = Boolean(activeSelection && rangeSelection.dragging);

              return (
                <CombinedDiffWindow key={file.anchorId} name={`file:${file.path}`}
                  enabled={visibleFiles.length > COMBINED_FILE_WINDOW_THRESHOLD}
                  layoutKey={`${file.contentHash}:${mode}:${isCollapsed}`}
                  estimate={isCollapsed ? 48 : 48 + Math.max((file.additions + file.deletions) * 20, file.hunks.reduce((height, hunk) => height + 28 + hunk.lines.length * 20, 0))}
                  force={isActive || activeSelection !== null}
                  register={(el) => {
                    if (el) sectionRefs.current.set(file.anchorId, el);
                    else sectionRefs.current.delete(file.anchorId);
                  }}>
                {() => <CombinedFileSection
                  file={file}
                  fileIdx={fileIdx}
                  active={isActive}
                  collapsed={isCollapsed}
                  mode={mode}
                  turnReviewMode={turnReviewMode}
                  reducedMotion={reducedMotion}
                  reviewedStatus={fileStatus}
                  fileComments={fileComments}
                  loading={loadingContents && !loadedMap[file.path]}
                  loadError={loadError}
                  fileSize={fileSize}
                  onOpenFile={file.isTooLarge ? openFileAction?.(file.path) : undefined}
                  rawAfterLines={rawLines?.after ?? null}
                  rawBeforeLines={rawLines?.before ?? null}
                  expandedGaps={expandedGaps}
                  onExpandGap={handleExpandGap}
                  activeSelection={activeSelection}
                  selectionDragging={selectionDragging}
                  onStartRange={rangeSelection.startRange}
                  onExtendRange={rangeSelection.extendRangeIfDragging}
                  onFinishRange={rangeSelection.finishRange}
                  onClearSelection={rangeSelection.clearSelection}
                  onFocusFile={setActiveIndex}
                  onToggleCollapse={handleToggleCollapse}
                  onToggleReviewed={handleToggleFileReviewed}
                  onAddComment={handleAddComment}
                  onUpdateComment={commentApi.updateComment}
                  onDeleteComment={commentApi.deleteComment}
                  onToggleResolveComment={commentApi.toggleResolve}
                />}
                </CombinedDiffWindow>
              );
            })
          )}
          </CombinedDiffViewport.Provider>
        </div>
        )}

        {bugCatcherOpen && (
          <BugCatcherPanel
            findings={semanticFindings}
            workspaceDir={localWorkspaceDir}
            workspacePath={localWorkspaceDir}
            remoteSemanticRouting={remoteSemanticRouting}
            remoteSemanticCapable={remoteSemanticCapable}
            dispatchedIds={dispatchedFindingIds}
            loading={semanticPending}
            gaps={externalSemanticReport === undefined ? analysisGaps : undefined}
            error={semanticError}
            onRetry={() => {
              lastAnalyzedKeyRef.current = null;
              setSemanticRetrySeq((n) => n + 1);
            }}
            onAutofix={canAutofixInSession ? handleAutofixDispatch : undefined}
            onResetAutofix={handleResetAutofix}
            onInspectFinding={(finding) => {
              handleJumpToFilePath(finding.filePath);
              // In a narrow panel the findings lie over the diff: they give way to what was asked for.
              const width = containerRef.current?.clientWidth;
              if (width && width < 640) setBugCatcherOpen(false);
            }}
            prNumber={prNumber}
            commitSha={effectiveCommitSha}
            prCommitSha={effectiveCommitSha}
            prRepo={prRepo}
            postedPrComments={postedPrComments}
            onPrCommentPosted={handlePrCommentPosted}
            postingPrKeys={postingPrKeys}
            onAcquirePrPostLock={handleAcquirePrPostLock}
            onReleasePrPostLock={handleReleasePrPostLock}
            onPostPrComment={onPostInlinePrComment}
            onClose={() => setBugCatcherOpen(false)}
            className="absolute inset-0 z-10 @[640px]:static @[640px]:w-80 @[640px]:shrink-0"
          />
        )}

        {showAgentEditsRail && visibleFiles.length > 0 && (
          <>
            {forceAgentEditsRail && onCloseAgentEditsRail && (
              <div
                aria-hidden="true"
                data-testid="agent-edits-rail-backdrop"
                onClick={onCloseAgentEditsRail}
                className="absolute inset-0 z-10 bg-background/40 @[680px]:hidden"
              />
            )}
            <aside
              aria-label={agentEditsTitle}
              data-testid="agent-edits-rail"
              className={cn(
                "shrink-0 flex-col border-l border-hairline",
                forceAgentEditsRail
                  ? "absolute inset-y-0 right-0 z-20 flex w-[min(13rem,78%)] bg-card/98 shadow-elevated backdrop-blur-xs @[680px]:static @[680px]:w-52 @[680px]:bg-background/85 @[680px]:shadow-none"
                  : "hidden w-52 bg-background/85 @[680px]:flex",
              )}
            >
              <div className="shrink-0 px-3 py-2 text-dense font-medium text-muted-foreground">
                {agentEditsTitle}
              </div>
              <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-1.5 pb-3 scrollbar-thin">
                {visibleFiles.map((file, idx) => {
                  const isActive = idx === activeIndex;
                  const base = fileName(file.path);
                  const dir = dirName(file.path);
                  return (
                    <button
                      key={file.anchorId}
                      type="button"
                      title={file.path}
                      aria-current={isActive ? "true" : undefined}
                      data-testid={`agent-edit-item-${file.path}`}
                      onClick={() => {
                        setCollapsed((prev) => (prev[file.path] ? { ...prev, [file.path]: false } : prev));
                        jumpToFile(idx);
                        if (forceAgentEditsRail) onCloseAgentEditsRail?.();
                      }}
                      className={cn(
                        "flex w-full min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-left text-dense transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                        isActive
                          ? "bg-veil-raised text-foreground"
                          : "text-muted-foreground hover:bg-veil hover:text-foreground",
                      )}
                    >
                      <FileTypeIcon name={base} isDir={false} size={13} className="shrink-0" />
                      <span
                        className={cn(
                          "min-w-0 truncate font-medium",
                          dir ? "max-w-[70%]" : "flex-1",
                          isActive ? "text-foreground" : "text-foreground/90",
                          file.status === "deleted" && "text-muted-foreground line-through",
                        )}
                      >
                        {base}
                      </span>
                      {dir && (
                        <span className="min-w-0 flex-1 truncate text-left text-support text-muted-foreground/65 [direction:rtl]">
                          <span className="[unicode-bidi:plaintext]">{dir}</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>
            </aside>
          </>
        )}
      </div>

      {/* Pending review comments bar */}
      <PendingReviewCommentsBar
        comments={commentApi.comments}
        disabled={!canSendToChat}
        onSendToChat={handleSendToChat}
        onCopyPrompt={handleCopyPrompt}
        onClearAll={() => commentApi.clear()}
      />
    </div>
  );
}

interface UnifiedDiffLineRowProps {
  filePath: string;
  fileHunks: readonly DiffHunk[];
  line: DiffLine;
  turnReviewMode: boolean;
  reducedMotion: boolean;
  selected: boolean;
  lineComments: readonly InlineDiffComment[];
  composerSelection: InlineLineRange | null;
  onStartRange: (filePath: string, side: DiffLineSide, line: number, shiftKey?: boolean) => void;
  onExtendRange: (filePath: string, side: DiffLineSide, line: number) => void;
  onFinishRange: () => void;
  onClearSelection: () => void;
  onAddComment: (input: InlineDiffCommentInput) => void;
  onUpdateComment: (id: string, body: string) => void;
  onDeleteComment: (id: string) => void;
  onToggleResolveComment: (id: string) => void;
}

const UnifiedDiffLineRow = memo(function UnifiedDiffLineRow({
  filePath,
  fileHunks,
  line,
  turnReviewMode,
  reducedMotion,
  selected,
  lineComments,
  composerSelection,
  onStartRange,
  onExtendRange,
  onFinishRange,
  onClearSelection,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onToggleResolveComment,
}: UnifiedDiffLineRowProps) {
  const targetSide: DiffLineSide = line.type === "delete" ? "old" : "new";
  const targetLineNum = targetSide === "old" ? line.oldLineNumber : line.newLineNumber;
  const excerpt = composerSelection
    ? extractExcerptForRange(
        fileHunks,
        composerSelection.side,
        composerSelection.startLine,
        composerSelection.endLine,
      )
    : "";

  return (
    <div>
      <div
        data-diff-line-type={line.type}
        data-selected={selected ? "true" : undefined}
        className={cn(
          "group/line flex items-stretch border-l-2 leading-5",
          selected
            ? "border-l-accent bg-accent/15 ring-1 ring-inset ring-accent/20"
            : line.type === "add"
              ? "border-l-add/60 bg-add/12 hover:bg-add/18"
              : line.type === "delete"
                ? "border-l-destructive/60 bg-destructive/12 hover:bg-destructive/18"
                : "border-l-transparent hover:bg-veil/60",
        )}
      >
        <div className="flex w-6 shrink-0 items-start justify-center bg-well/25 pt-0.5 select-none">
          {targetLineNum !== null && (
            <LineRangeGutterButton
              filePath={filePath}
              side={targetSide}
              lineNumber={targetLineNum}
              selected={selected}
              dragging
              reducedMotion={reducedMotion}
              onStartRange={onStartRange}
              onExtendRange={onExtendRange}
              onFinishRange={onFinishRange}
            />
          )}
        </div>
        {turnReviewMode ? (
          <span className="w-11 shrink-0 select-none bg-well/25 px-1.5 text-right text-support leading-5 text-faint tabular-nums">
            {line.newLineNumber ?? line.oldLineNumber ?? ""}
          </span>
        ) : (
          <>
            <span className="w-10 shrink-0 select-none bg-well/35 px-1.5 text-right text-support leading-5 text-faint tabular-nums">
              {line.oldLineNumber ?? ""}
            </span>
            <span className="w-10 shrink-0 select-none border-r border-hairline bg-well/35 px-1.5 text-right text-support leading-5 text-faint tabular-nums">
              {line.newLineNumber ?? ""}
            </span>
          </>
        )}
        <span
          className={cn(
            "w-4 shrink-0 select-none text-center leading-5",
            line.type === "add" && "text-add",
            line.type === "delete" && "text-destructive",
            line.type === "context" && "text-faint",
          )}
        >
          {line.type === "add" ? "+" : line.type === "delete" ? "−" : " "}
        </span>
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-1.5 text-foreground">
          {line.content}
        </span>
      </div>
      {lineComments.map((comment) => (
        <InlineCommentThreadCard
          key={comment.id}
          comment={comment}
          onUpdate={onUpdateComment}
          onDelete={onDeleteComment}
          onToggleResolve={onToggleResolveComment}
        />
      ))}
      {composerSelection && (
        <InlineCommentComposer
          range={composerSelection}
          codeExcerpt={excerpt || undefined}
          onSubmit={(body) =>
            onAddComment({
              filePath,
              side: composerSelection.side,
              startLine: composerSelection.startLine,
              endLine: composerSelection.endLine,
              body,
              codeExcerpt: excerpt || undefined,
            })
          }
          onCancel={onClearSelection}
        />
      )}
    </div>
  );
});

interface SplitDiffLineRowProps {
  filePath: string;
  fileHunks: readonly DiffHunk[];
  row: SplitDiffRow;
  reducedMotion: boolean;
  oldSelected: boolean;
  newSelected: boolean;
  oldComments: readonly InlineDiffComment[];
  newComments: readonly InlineDiffComment[];
  composerSelection: InlineLineRange | null;
  onStartRange: (filePath: string, side: DiffLineSide, line: number, shiftKey?: boolean) => void;
  onExtendRange: (filePath: string, side: DiffLineSide, line: number) => void;
  onFinishRange: () => void;
  onClearSelection: () => void;
  onAddComment: (input: InlineDiffCommentInput) => void;
  onUpdateComment: (id: string, body: string) => void;
  onDeleteComment: (id: string) => void;
  onToggleResolveComment: (id: string) => void;
}

const SplitDiffLineRow = memo(function SplitDiffLineRow({
  filePath,
  fileHunks,
  row,
  reducedMotion,
  oldSelected,
  newSelected,
  oldComments,
  newComments,
  composerSelection,
  onStartRange,
  onExtendRange,
  onFinishRange,
  onClearSelection,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onToggleResolveComment,
}: SplitDiffLineRowProps) {
  const excerpt = composerSelection
    ? extractExcerptForRange(
        fileHunks,
        composerSelection.side,
        composerSelection.startLine,
        composerSelection.endLine,
      )
    : "";

  return (
    <div>
      <div className="grid grid-cols-2 divide-x divide-hairline leading-5">
        {/* Old / before cell */}
        <div
          data-split-side="old"
          data-selected={oldSelected ? "true" : undefined}
          className={cn(
            "group/line flex min-w-0 items-stretch border-l-2",
            oldSelected
              ? "border-l-accent bg-accent/15 ring-1 ring-inset ring-accent/20"
              : row.old.type === "delete"
                ? "border-l-destructive/50 bg-destructive/10 hover:bg-destructive/15"
                : row.old.type === "empty"
                  ? "border-l-transparent bg-well/40"
                  : "border-l-transparent hover:bg-veil/60",
          )}
        >
          <div className="flex w-5 shrink-0 items-center justify-center bg-well/35 select-none">
            {row.old.lineNumber !== null && (
              <LineRangeGutterButton
                filePath={filePath}
                side="old"
                lineNumber={row.old.lineNumber}
                selected={oldSelected}
                dragging
                reducedMotion={reducedMotion}
                onStartRange={onStartRange}
                onExtendRange={onExtendRange}
                onFinishRange={onFinishRange}
              />
            )}
          </div>
          <span className="w-9 shrink-0 select-none border-r border-hairline bg-well/35 px-1 text-right text-support text-faint tabular-nums">
            {row.old.lineNumber ?? ""}
          </span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-1.5 text-foreground">
            {row.old.content}
          </span>
        </div>

        {/* New / after cell */}
        <div
          data-split-side="new"
          data-selected={newSelected ? "true" : undefined}
          className={cn(
            "group/line flex min-w-0 items-stretch border-l-2",
            newSelected
              ? "border-l-accent bg-accent/15 ring-1 ring-inset ring-accent/20"
              : row.new.type === "add"
                ? "border-l-add/50 bg-add/10 hover:bg-add/15"
                : row.new.type === "empty"
                  ? "border-l-transparent bg-well/40"
                  : "border-l-transparent hover:bg-veil/60",
          )}
        >
          <div className="flex w-5 shrink-0 items-center justify-center bg-well/35 select-none">
            {row.new.lineNumber !== null && (
              <LineRangeGutterButton
                filePath={filePath}
                side="new"
                lineNumber={row.new.lineNumber}
                selected={newSelected}
                dragging
                reducedMotion={reducedMotion}
                onStartRange={onStartRange}
                onExtendRange={onExtendRange}
                onFinishRange={onFinishRange}
              />
            )}
          </div>
          <span className="w-9 shrink-0 select-none border-r border-hairline bg-well/35 px-1 text-right text-support text-faint tabular-nums">
            {row.new.lineNumber ?? ""}
          </span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] px-1.5 text-foreground">
            {row.new.content}
          </span>
        </div>
      </div>

      {oldComments.map((comment) => (
        <InlineCommentThreadCard
          key={comment.id}
          comment={comment}
          onUpdate={onUpdateComment}
          onDelete={onDeleteComment}
          onToggleResolve={onToggleResolveComment}
        />
      ))}
      {newComments.map((comment) => (
        <InlineCommentThreadCard
          key={comment.id}
          comment={comment}
          onUpdate={onUpdateComment}
          onDelete={onDeleteComment}
          onToggleResolve={onToggleResolveComment}
        />
      ))}
      {composerSelection && (
        <InlineCommentComposer
          range={composerSelection}
          codeExcerpt={excerpt || undefined}
          onSubmit={(body) =>
            onAddComment({
              filePath,
              side: composerSelection.side,
              startLine: composerSelection.startLine,
              endLine: composerSelection.endLine,
              body,
              codeExcerpt: excerpt || undefined,
            })
          }
          onCancel={onClearSelection}
        />
      )}
    </div>
  );
});

interface CombinedFileSectionProps {
  file: CombinedDiffFile;
  fileIdx: number;
  active: boolean;
  collapsed: boolean;
  mode: CombinedDiffLayoutMode;
  turnReviewMode: boolean;
  reducedMotion: boolean;
  reviewedStatus: ReviewedFileStatus;
  fileComments: readonly InlineDiffComment[];
  loading?: boolean;
  loadError?: string;
  fileSize?: number | null;
  onOpenFile?: () => void;
  rawAfterLines: readonly string[] | null;
  rawBeforeLines: readonly string[] | null;
  expandedGaps: Record<string, GapExpansionState>;
  onExpandGap: (gapKey: string, direction: "top" | "bottom" | "all") => void;
  activeSelection: InlineLineRange | null;
  selectionDragging: boolean;
  onStartRange: (filePath: string, side: DiffLineSide, line: number, shiftKey?: boolean) => void;
  onExtendRange: (filePath: string, side: DiffLineSide, line: number) => void;
  onFinishRange: () => void;
  onClearSelection: () => void;
  onFocusFile: (fileIdx: number) => void;
  onToggleCollapse: (filePath: string) => void;
  onToggleReviewed: (path: string, contentHash: string) => void;
  onAddComment: (input: InlineDiffCommentInput) => void;
  onUpdateComment: (id: string, body: string) => void;
  onDeleteComment: (id: string) => void;
  onToggleResolveComment: (id: string) => void;
}

const CombinedFileSection = memo(function CombinedFileSection({
  file,
  fileIdx,
  active,
  collapsed,
  mode,
  turnReviewMode,
  reducedMotion,
  reviewedStatus,
  fileComments,
  loading = false,
  loadError,
  fileSize,
  onOpenFile,
  rawAfterLines,
  rawBeforeLines,
  expandedGaps,
  onExpandGap,
  activeSelection,
  selectionDragging,
  onStartRange,
  onExtendRange,
  onFinishRange,
  onClearSelection,
  onFocusFile,
  onToggleCollapse,
  onToggleReviewed,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onToggleResolveComment,
}: CombinedFileSectionProps) {
  const statusMeta = STATUS_LETTER[file.status];
  const parentDir = dirName(file.path);
  const baseName = fileName(file.path);
  const isRenamed = Boolean(file.oldPath && file.oldPath !== file.path);

  const windowLines = file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0) > COMBINED_LINE_WINDOW_THRESHOLD;
  const pinLine = (line: DiffLine) => !!activeSelection && (activeSelection.side === "old" ? line.oldLineNumber : line.newLineNumber) === activeSelection.endLine;

  const commentsBySideLine = useMemo(() => {
    if (fileComments.length === 0) return null;
    const map = new Map<string, InlineDiffComment[]>();
    for (const comment of fileComments) {
      const key = `${comment.side}:${comment.endLine}`;
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(comment);
    }
    return map;
  }, [fileComments]);

  const commentsAt = (side: DiffLineSide, lineNumber: number | null): readonly InlineDiffComment[] =>
    lineNumber === null || !commentsBySideLine
      ? EMPTY_COMMENTS
      : commentsBySideLine.get(`${side}:${lineNumber}`) ?? EMPTY_COMMENTS;

  const isLineSelected = (side: DiffLineSide, lineNumber: number | null): boolean =>
    Boolean(
      activeSelection &&
        lineNumber !== null &&
        activeSelection.side === side &&
        lineNumber >= activeSelection.startLine &&
        lineNumber <= activeSelection.endLine,
    );

  const composerAt = (side: DiffLineSide, lineNumber: number | null) =>
    Boolean(
      activeSelection &&
        !selectionDragging &&
        activeSelection.side === side &&
        lineNumber !== null &&
        activeSelection.endLine === lineNumber,
    );

  const renderUnifiedLine = (line: DiffLine, key: string) => {
    const targetSide: DiffLineSide = line.type === "delete" ? "old" : "new";
    const targetLineNum = targetSide === "old" ? line.oldLineNumber : line.newLineNumber;
    const selected = isLineSelected(targetSide, targetLineNum);
    const lineComments = commentsAt(targetSide, targetLineNum);
    const showComposer = composerAt(targetSide, targetLineNum);

    return (
      <UnifiedDiffLineRow
        key={key}
        filePath={file.path}
        fileHunks={file.hunks}
        line={line}
        turnReviewMode={turnReviewMode}
        reducedMotion={reducedMotion}
        selected={selected}
        lineComments={lineComments}
        composerSelection={showComposer ? activeSelection : null}
        onStartRange={onStartRange}
        onExtendRange={onExtendRange}
        onFinishRange={onFinishRange}
        onClearSelection={onClearSelection}
        onAddComment={onAddComment}
        onUpdateComment={onUpdateComment}
        onDeleteComment={onDeleteComment}
        onToggleResolveComment={onToggleResolveComment}
      />
    );
  };

  const renderContextGap = (
    gapIdx: number,
    newStart: number,
    oldStart: number,
    totalHidden: number,
    options: { allowTop: boolean; allowBottom: boolean; fallbackHeader?: string },
  ) => {
    const sourceLines = file.status === "deleted" ? rawBeforeLines : rawAfterLines;
    if (!sourceLines || totalHidden <= 0) {
      if (!options.fallbackHeader) return null;
      return (
        <div
          key={`hdr-${gapIdx}`}
          className={cn(
            "border-b border-hairline bg-well/80 px-3 py-1 text-support text-muted-foreground",
            gapIdx > 0 && "border-t",
          )}
        >
          {options.fallbackHeader}
        </div>
      );
    }

    const gapKey = `${file.path}:gap:${gapIdx}`;
    const state = expandedGaps[gapKey] ?? { top: 0, bottom: 0 };
    if (state.all || state.top + state.bottom >= totalHidden) {
      const revealedAll = buildGapContextLines(sourceLines, newStart, oldStart, totalHidden);
      return (
        <div key={gapKey}>
          <CombinedDiffLines lines={revealedAll} name={`${gapKey}-all`} enabled={windowLines || revealedAll.length > COMBINED_LINE_WINDOW_THRESHOLD} pin={pinLine}
            renderLine={(line, i) => renderUnifiedLine(line, `${gapKey}-all-${i}`)} />
        </div>
      );
    }

    const topCount = Math.min(state.top, totalHidden);
    const bottomCount = Math.min(state.bottom, totalHidden - topCount);
    const remaining = totalHidden - topCount - bottomCount;
    const topLines = topCount > 0 ? buildGapContextLines(sourceLines, newStart, oldStart, topCount) : [];
    const bottomStartOffset = totalHidden - bottomCount;
    const bottomLines =
      bottomCount > 0
        ? buildGapContextLines(sourceLines, newStart + bottomStartOffset, oldStart + bottomStartOffset, bottomCount)
        : [];

    return (
      <div key={gapKey}>
        <CombinedDiffLines lines={topLines} name={`${gapKey}-top`} enabled={windowLines || topLines.length > COMBINED_LINE_WINDOW_THRESHOLD} pin={pinLine}
          renderLine={(line, i) => renderUnifiedLine(line, `${gapKey}-top-${i}`)} />
        <div
          data-testid={`diff-gap-${file.path}-${gapIdx}`}
          className="flex items-center justify-center gap-2 border-y border-hairline/70 bg-well/35 px-3 py-1 font-sans text-support text-muted-foreground select-none"
        >
          <button
            type="button"
            onClick={() => onExpandGap(gapKey, "all")}
            className="rounded px-1.5 py-0.5 outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            +{remaining} more {remaining === 1 ? "line" : "lines"}
          </button>
          <div className="tx-quiet inline-flex flex-col overflow-hidden rounded font-mono text-dense leading-none">
            {options.allowTop && (
              <button
                type="button"
                aria-label={`Expand ${CONTEXT_EXPAND_STEP} lines down in ${file.path}`}
                title="Show 10 more lines below"
                onClick={() => onExpandGap(gapKey, "top")}
                className="px-1.5 py-0.5 text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
              >
                +{CONTEXT_EXPAND_STEP}
              </button>
            )}
            {options.allowTop && options.allowBottom && <div className="h-px bg-hairline" />}
            {options.allowBottom && (
              <button
                type="button"
                aria-label={`Expand ${CONTEXT_EXPAND_STEP} lines up in ${file.path}`}
                title="Show 10 more lines above"
                onClick={() => onExpandGap(gapKey, "bottom")}
                className="px-1.5 py-0.5 text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
              >
                +{CONTEXT_EXPAND_STEP}
              </button>
            )}
          </div>
        </div>
        <CombinedDiffLines lines={bottomLines} name={`${gapKey}-bot`} enabled={windowLines || bottomLines.length > COMBINED_LINE_WINDOW_THRESHOLD} pin={pinLine}
          renderLine={(line, i) => renderUnifiedLine(line, `${gapKey}-bot-${i}`)} />
      </div>
    );
  };

  return (
    <section
      id={file.anchorId}
      data-testid={`combined-file-${file.path}`}
      data-active={active ? "true" : "false"}
      data-reviewed={reviewedStatus.reviewed ? "true" : "false"}
      aria-label={`Diff for ${file.path}`}
      onClick={() => onFocusFile(fileIdx)}
      className={cn(
        // Use overflow-clip rather than overflow-hidden so sticky file headers remain pinned while scrolling.
        turnReviewMode
          ? "overflow-clip bg-background"
          : "overflow-clip bg-background",
      )}
    >
      {/* Sticky file header */}
      {turnReviewMode ? (
        <header
          className={cn(
            "sticky top-0 z-10 flex items-center gap-2 bg-popover px-3 py-2 text-dense",
            !collapsed && "border-b border-hairline",
          )}
        >
          <FileTypeIcon name={baseName} isDir={false} size={14} />

          <span className="min-w-0 flex-1 truncate text-dense" title={file.path}>
            {isRenamed ? (
              <span className="font-medium text-foreground">
                {file.oldPath} → {file.path}
              </span>
            ) : (
              <>
                <span
                  className={cn(
                    "font-medium text-foreground",
                    file.status === "deleted" && "text-muted-foreground line-through",
                  )}
                >
                  {baseName}
                </span>
                {parentDir && (
                  <span className="ml-2 text-muted-foreground/80">{parentDir}</span>
                )}
              </>
            )}
          </span>

          {fileComments.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 text-support text-info tabular-nums">
              <MessageSquare aria-hidden className="size-2.5 shrink-0" />
              {fileComments.length}
            </span>
          )}

          <span className="inline-flex shrink-0 items-center gap-1 font-mono text-dense tabular-nums">
            {file.additions > 0 && <span className="text-add">+{file.additions}</span>}
            {file.deletions > 0 && <span className="text-destructive">-{file.deletions}</span>}
          </span>

          <button
            type="button"
            aria-label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
            aria-expanded={!collapsed}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(file.path);
            }}
            className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5",
                !reducedMotion && "transition-transform duration-150",
                collapsed && "-rotate-90",
              )}
            />
          </button>
        </header>
      ) : (
        <header
          className={cn(
            "sticky top-0 z-10 flex items-center gap-2 border-t bg-popover px-3 py-2 text-dense",
            active ? "border-foreground/40" : "border-transparent",
            !collapsed && "border-b border-b-hairline",
          )}
        >
          <button
            type="button"
            aria-label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
            aria-expanded={!collapsed}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(file.path);
            }}
            className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
          >
            <ChevronDown
              aria-hidden
              className={cn(
                "size-3.5",
                !reducedMotion && "transition-transform duration-150",
                collapsed && "-rotate-90",
              )}
            />
          </button>

          <span className={cn("w-3 shrink-0 font-mono", statusMeta.tone)} title={statusMeta.word}>{statusMeta.letter}</span>

          <FileTypeIcon name={baseName} isDir={false} size={13} />

          <span
            className="flex min-w-0 flex-1 font-mono text-dense"
            title={file.path}
          >
            {isRenamed ? (
              <span className="truncate text-foreground">
                {file.oldPath} → {file.path}
              </span>
            ) : (
              <>
                {parentDir && (
                  <span className="min-w-0 truncate text-muted-foreground">{parentDir}/</span>
                )}
                <span
                  className={cn(
                    "max-w-full shrink-0 truncate font-medium text-foreground",
                    file.status === "deleted" && "text-muted-foreground line-through",
                  )}
                >
                  {baseName}
                </span>
              </>
            )}
          </span>

          {fileComments.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 text-support text-info tabular-nums">
              <MessageSquare aria-hidden className="size-2.5 shrink-0" />
              {fileComments.length} {fileComments.length === 1 ? "comment" : "comments"}
            </span>
          )}

          {file.isTooLarge && fileSize != null && (
            <span className="shrink-0 font-mono text-dense text-faint tabular-nums">
              {formatSize(fileSize)}
            </span>
          )}

          <DiffStats additions={file.additions} deletions={file.deletions} />

          <div onClick={(e) => e.stopPropagation()}>
            <FileReviewedToggle
              path={file.path}
              status={reviewedStatus}
              onToggle={() => onToggleReviewed(file.path, file.contentHash)}
            />
          </div>
        </header>
      )}

      {/* File body */}
      {!collapsed && (
        <div className={cn("font-mono text-dense scrollbar-thin", mode === "unified" ? "overflow-x-hidden" : "overflow-x-auto")}>
          {loading ? (
            <div role="status" data-testid={`combined-file-loading-${file.path}`} className="space-y-1.5 p-3 font-sans text-support text-muted-foreground">
              <div className="h-3 w-3/4 animate-pulse rounded bg-well" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-well" />
            </div>
          ) : loadError ? (
            <p role="alert" className="p-3 font-sans text-dense text-destructive">
              {loadError}
            </p>
          ) : file.isTooLarge ? (
            <TooLargeState path={file.path} size={fileSize} onOpenFile={onOpenFile} />
          ) : file.isBinary ? (
            <p className="p-3 font-sans text-support text-muted-foreground">
              Binary file changed.
            </p>
          ) : file.hunks.length === 0 ? (
            <p className="p-3 font-sans text-support text-muted-foreground">
              No text line changes in this file.
            </p>
          ) : mode === "unified" ? (
            <div data-testid={`unified-diff-${file.path}`}>
              {file.hunks.map((hunk, hunkIdx) => {
                const prevHunk = hunkIdx > 0 ? file.hunks[hunkIdx - 1] : null;
                const sourceLines = file.status === "deleted" ? rawBeforeLines : rawAfterLines;
                const useExpandableGaps = Boolean(sourceLines && sourceLines.length > 0 && file.status !== "deleted");

                let gapEl: React.ReactNode = null;
                if (useExpandableGaps) {
                  if (!prevHunk) {
                    const leadingHidden = Math.max(0, hunk.newStart - 1);
                    if (leadingHidden > 0) {
                      gapEl = renderContextGap(0, 1, 1, leadingHidden, {
                        allowTop: false,
                        allowBottom: true,
                      });
                    }
                  } else {
                    const prevEndNew = prevHunk.newStart + prevHunk.newLines - 1;
                    const prevEndOld = prevHunk.oldStart + prevHunk.oldLines - 1;
                    const hidden = Math.max(0, hunk.newStart - prevEndNew - 1);
                    if (hidden > 0) {
                      gapEl = renderContextGap(hunkIdx, prevEndNew + 1, prevEndOld + 1, hidden, {
                        allowTop: true,
                        allowBottom: true,
                      });
                    }
                  }
                } else {
                  gapEl = (
                    <div
                      className={cn(
                        "border-b border-hairline bg-well/80 px-3 py-1 text-support text-muted-foreground",
                        hunkIdx > 0 && "border-t",
                      )}
                    >
                      {hunk.header}
                    </div>
                  );
                }

                return (
                  <div key={hunk.id}>
                    {gapEl}
                    <CombinedDiffLines lines={hunk.lines} name={hunk.id} enabled={windowLines} first={hunkIdx === 0} pin={pinLine}
                      renderLine={(line, lineIdx) => renderUnifiedLine(line, `${hunk.id}-${lineIdx}`)} />
                  </div>
                );
              })}
              {(() => {
                const sourceLines = file.status === "deleted" ? null : rawAfterLines;
                const lastHunk = file.hunks[file.hunks.length - 1];
                if (!sourceLines || !lastHunk) return null;
                const lastEndNew = lastHunk.newStart + lastHunk.newLines - 1;
                const lastEndOld = lastHunk.oldStart + lastHunk.oldLines - 1;
                const trailingHidden = Math.max(0, sourceLines.length - lastEndNew);
                if (trailingHidden <= 0) return null;
                return renderContextGap(file.hunks.length, lastEndNew + 1, lastEndOld + 1, trailingHidden, {
                  allowTop: true,
                  allowBottom: false,
                });
              })()}
            </div>
          ) : (
            <div data-testid={`split-diff-${file.path}`} className="min-w-[540px]">
              {file.hunks.map((hunk, hunkIdx) => {
                const splitRows = getCachedSplitRows(hunk);
                return (
                  <div key={hunk.id}>
                    <div
                      className={cn(
                        "border-b border-hairline bg-well/80 px-3 py-1 text-support text-muted-foreground",
                        hunkIdx > 0 && "border-t",
                      )}
                    >
                      {hunk.header}
                    </div>
                    <CombinedDiffLines lines={splitRows} name={`${hunk.id}-split`} enabled={windowLines} first={hunkIdx === 0}
                      pin={(row) => !!activeSelection && (activeSelection.side === "old" ? row.old.lineNumber : row.new.lineNumber) === activeSelection.endLine}
                      renderLine={(row, rowIdx) => {
                        const oldSelected = isLineSelected("old", row.old.lineNumber);
                        const newSelected = isLineSelected("new", row.new.lineNumber);
                        const oldComments = commentsAt("old", row.old.lineNumber);
                        const newComments = commentsAt("new", row.new.lineNumber);
                        const showOldComposer = composerAt("old", row.old.lineNumber);
                        const showNewComposer = composerAt("new", row.new.lineNumber);

                        return (
                          <SplitDiffLineRow
                            key={`${hunk.id}-split-${rowIdx}`}
                            filePath={file.path}
                            fileHunks={file.hunks}
                            row={row}
                            reducedMotion={reducedMotion}
                            oldSelected={oldSelected}
                            newSelected={newSelected}
                            oldComments={oldComments}
                            newComments={newComments}
                            composerSelection={
                              showOldComposer || showNewComposer ? activeSelection : null
                            }
                            onStartRange={onStartRange}
                            onExtendRange={onExtendRange}
                            onFinishRange={onFinishRange}
                            onClearSelection={onClearSelection}
                            onAddComment={onAddComment}
                            onUpdateComment={onUpdateComment}
                            onDeleteComment={onDeleteComment}
                            onToggleResolveComment={onToggleResolveComment}
                          />
                        );
                      }} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
