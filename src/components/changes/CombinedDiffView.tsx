import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, ChevronsDownUp, ChevronsUpDown, Columns2, Layers, List, MessageSquare, RotateCcw, Rows2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { FileTypeIcon } from "@/components/files/FileTypeIcon";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import {
  buildCombinedDiffModel,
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
  type InlineDiffCommentStore,
  type ReviewedFilesStore,
} from "@/lib/diffReview";
import type { GitSource } from "@/lib/gitSource";
import { dirName, fileName } from "@/lib/paths";
import { useReducedMotion } from "@/lib/reducedMotion";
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
import { DiffStats, TOO_LARGE } from "./FileDiff";
import { STATUS_LETTER } from "./FileList";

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
  className?: string;
}

const STATUS_BADGE_TONE: Record<ChangedFile["status"], string> = {
  added: "border-add/30 bg-add/12 text-add",
  modified: "border-warning/30 bg-warning/12 text-warning",
  deleted: "border-destructive/30 bg-destructive/12 text-destructive",
  renamed: "border-info/30 bg-info/12 text-info",
};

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
  className,
}: CombinedDiffViewProps) {
  const [localCommentStore] = useState<InlineDiffCommentStore>(() =>
    createInlineDiffCommentStore(),
  );
  const activeCommentStore = externalCommentStore ?? localCommentStore;
  const reducedMotion = useReducedMotion();

  const [mode, setMode] = useState<CombinedDiffLayoutMode>(initialMode);
  const [reviewedFilter, setReviewedFilter] = useState<ReviewedFilesFilter>("all");
  const [showFileJump, setShowFileJump] = useState(false);
  const [loadedMap, setLoadedMap] = useState<
    Record<string, { before: string; after: string; isTooLarge?: boolean; error?: string }>
  >({});
  const [loadingContents, setLoadingContents] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [sendNotice, setSendNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Load file contents when driven by GitSource + ChangedFile[].
  useEffect(() => {
    if (preloadedFiles || !source || !changedFiles || !base) {
      setLoadingContents(false);
      return;
    }
    let cancelled = false;
    setLoadingContents(true);
    const filesToLoad = [...changedFiles];

    void Promise.all(
      filesToLoad.map(async (file) => {
        try {
          const next = await source.fileContentsAt(file.path, base, head);
          const prev = file.oldPath
            ? await source.fileContentsAt(file.oldPath, base, head)
            : next;
          const before = prev.before;
          const after = next.after;
          if (before === TOO_LARGE || after === TOO_LARGE) {
            return [file.path, { before: "", after: "", isTooLarge: true }] as const;
          }
          return [file.path, { before: before ?? "", after: after ?? "" }] as const;
        } catch (err) {
          return [
            file.path,
            { before: "", after: "", error: source.errorMessage(err) },
          ] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setLoadedMap(Object.fromEntries(entries));
      setLoadingContents(false);
    });

    return () => {
      cancelled = true;
    };
  }, [preloadedFiles, source, changedFiles, base, head]);

  const effectiveInputs = useMemo<readonly CombinedDiffFileInput[]>(() => {
    if (preloadedFiles) return preloadedFiles;
    if (!changedFiles) return [];
    return changedFiles.map((file) => {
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
  }, [preloadedFiles, changedFiles, loadedMap]);

  const model = useMemo(
    () => buildCombinedDiffModel(effectiveInputs, { hideWhitespace }),
    [effectiveInputs, hideWhitespace],
  );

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
    for (const file of model.files) {
      const cf = changedFileByPath.get(file.path);
      if (!cf?.blobHash) continue;
      const isViewed = viewed.status(cf).viewed;
      const currentStatus = reviewed.getStatus(file.path, file.contentHash);
      if (isViewed && !currentStatus.reviewed) {
        reviewed.markReviewed(file.path, file.contentHash);
      } else if (!isViewed && currentStatus.reviewed) {
        reviewed.unmarkReviewed(file.path);
      }
    }
  }, [shouldSyncViewed, model.files, changedFileByPath, viewed, reviewed]);

  const handleToggleFileReviewed = useCallback(
    (path: string, contentHash: string) => {
      const wasReviewed = reviewed.getStatus(path, contentHash).reviewed;
      const nextReviewed = !wasReviewed;
      if (nextReviewed) reviewed.markReviewed(path, contentHash);
      else reviewed.unmarkReviewed(path);
      if (shouldSyncViewed) {
        const cf = changedFileByPath.get(path);
        if (cf?.blobHash) viewed.set(cf, nextReviewed);
      }
    },
    [reviewed, shouldSyncViewed, changedFileByPath, viewed],
  );

  const handleMarkAllReviewed = useCallback(() => {
    reviewed.markAll();
    if (shouldSyncViewed) {
      for (const cf of changedFiles ?? []) {
        if (cf.blobHash) viewed.set(cf, true);
      }
    }
  }, [reviewed, shouldSyncViewed, changedFiles, viewed]);

  const handleResetAllReviewed = useCallback(() => {
    reviewed.clear();
    if (shouldSyncViewed) {
      for (const cf of changedFiles ?? []) {
        if (cf.blobHash) viewed.set(cf, false);
      }
    }
  }, [reviewed, shouldSyncViewed, changedFiles, viewed]);

  const effectiveFilter: ReviewedFilesFilter =
    reviewedFilter === "stale" && reviewed.progress.staleCount === 0
      ? "all"
      : reviewedFilter;

  const visibleFiles = useMemo(() => {
    if (effectiveFilter === "all") return model.files;
    return model.files.filter((file) => {
      const status = reviewed.getStatus(file.path, file.contentHash);
      return effectiveFilter === "stale" ? status.stale : !status.reviewed;
    });
  }, [model.files, effectiveFilter, reviewed]);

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

  if (model.files.length === 0) {
    return (
      <div
        data-testid="combined-diff-empty"
        className={cn(
          "flex flex-col items-center justify-center gap-1.5 px-4 py-8 text-center text-xs text-muted-foreground",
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
      <div
        data-testid="combined-sticky-header"
        className="shrink-0 border-b border-hairline bg-card/85 text-xs"
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 font-medium tabular-nums text-foreground">
              {model.totalFiles} {model.totalFiles === 1 ? "file" : "files"}
            </span>
            <DiffStats additions={model.totalAdditions} deletions={model.totalDeletions} pill />
            <span aria-hidden className="text-hairline-strong">·</span>
            <span
              data-testid="reviewed-files-bar"
              className="inline-flex items-center gap-1 text-muted-foreground"
            >
              <CheckCircle2
                aria-hidden
                className={cn(
                  "size-3 shrink-0",
                  !reducedMotion && "transition-colors duration-150",
                  reviewed.progress.totalCount > 0 && reviewed.progress.reviewedCount === reviewed.progress.totalCount
                    ? "text-add"
                    : "text-faint",
                )}
              />
              <span className="shrink-0 font-medium tabular-nums text-foreground">
                {reviewed.progress.reviewedCount} / {reviewed.progress.totalCount} reviewed
              </span>
            </span>
            {reviewed.progress.staleCount > 0 && (
              <span
                data-testid="reviewed-stale-summary"
                className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warning/30 bg-warning/12 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-warning"
                title="Files edited after being marked reviewed were automatically reset"
              >
                <RotateCcw aria-hidden className="size-2.5 shrink-0" />
                {reviewed.progress.staleCount} stale
              </span>
            )}
          </div>

          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
            {reviewed.progress.totalCount > 0 && (
              <div
                role="group"
                aria-label="Filter reviewed files"
                className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-hairline bg-well p-0.5 text-2xs"
              >
                <button
                  type="button"
                  data-testid="reviewed-filter-all"
                  aria-pressed={effectiveFilter === "all"}
                  onClick={() => setReviewedFilter("all")}
                  className={cn(
                    "rounded-full px-2 py-0.5 font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    !reducedMotion && "transition-colors",
                    effectiveFilter === "all"
                      ? "bg-card text-foreground shadow-button"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  All
                </button>
                <button
                  type="button"
                  data-testid="reviewed-filter-unreviewed"
                  aria-pressed={effectiveFilter === "unreviewed"}
                  onClick={() => setReviewedFilter(effectiveFilter === "unreviewed" ? "all" : "unreviewed")}
                  className={cn(
                    "rounded-full px-2 py-0.5 font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    !reducedMotion && "transition-colors",
                    effectiveFilter === "unreviewed"
                      ? "bg-card text-foreground shadow-button"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  Unreviewed ({Math.max(0, reviewed.progress.totalCount - reviewed.progress.reviewedCount)})
                </button>
                {reviewed.progress.staleCount > 0 && (
                  <button
                    type="button"
                    data-testid="reviewed-filter-stale"
                    aria-pressed={effectiveFilter === "stale"}
                    onClick={() => setReviewedFilter(effectiveFilter === "stale" ? "all" : "stale")}
                    className={cn(
                      "rounded-full px-2 py-0.5 font-medium tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      !reducedMotion && "transition-colors",
                      effectiveFilter === "stale"
                        ? "bg-warning/15 text-warning shadow-button"
                        : "text-warning/85 hover:text-warning",
                    )}
                  >
                    Stale ({reviewed.progress.staleCount})
                  </button>
                )}
              </div>
            )}

            {visibleFiles.length > 1 && (
              <Button
                size="xs"
                variant={showFileJump ? "secondary" : "ghost"}
                data-testid="combined-jump-toggle"
                aria-expanded={showFileJump}
                title="Jump to file (j/k)"
                onClick={() => setShowFileJump((prev) => !prev)}
              >
                <List aria-hidden className="size-3" />
                <span className="hidden @[480px]:inline">Jump</span>
              </Button>
            )}

            {visibleFiles.length > 1 && (
              <Button
                size="xs"
                variant="ghost"
                data-testid="combined-toggle-all"
                title={allCollapsed ? "Expand all files" : "Collapse all files"}
                onClick={handleToggleAllCollapse}
              >
                {allCollapsed ? <ChevronsUpDown aria-hidden /> : <ChevronsDownUp aria-hidden />}
                <span>{allCollapsed ? "Expand all" : "Collapse all"}</span>
              </Button>
            )}

            {reviewed.progress.totalCount > 0 &&
              reviewed.progress.reviewedCount < reviewed.progress.totalCount && (
                <Button
                  size="xs"
                  variant="ghost"
                  data-testid="combined-mark-all-reviewed"
                  className="hidden @[560px]:inline-flex"
                  onClick={handleMarkAllReviewed}
                >
                  Mark all
                </Button>
              )}

            {(reviewed.progress.reviewedCount > 0 || reviewed.progress.staleCount > 0) && (
              <Button
                size="xs"
                variant="ghost"
                data-testid="combined-reset-reviewed"
                className="hidden @[560px]:inline-flex"
                onClick={handleResetAllReviewed}
              >
                Reset
              </Button>
            )}

            <Segmented<CombinedDiffLayoutMode>
              aria-label="Combined diff layout"
              value={mode}
              onChange={setMode}
              className="h-6 rounded-full border border-hairline text-2xs"
              options={[
                {
                  value: "unified",
                  "aria-label": "Unified",
                  title: "Unified diff",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Rows2 aria-hidden className="size-3" />
                      <span className="hidden @[440px]:inline">Unified</span>
                    </span>
                  ),
                },
                {
                  value: "split",
                  "aria-label": "Split",
                  title: "Split diff",
                  label: (
                    <span className="inline-flex items-center gap-1">
                      <Columns2 aria-hidden className="size-3" />
                      <span className="hidden @[440px]:inline">Split</span>
                    </span>
                  ),
                },
              ]}
            />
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
                reviewed.progress.reviewedCount === reviewed.progress.totalCount ? "bg-add" : "bg-accent",
              )}
              style={{ width: `${reviewed.progress.percent}%` }}
            />
          </div>
        )}

        {/* On-demand collapsible file-jump strip */}
        {showFileJump && visibleFiles.length > 1 && (
          <nav
            aria-label="Changed files"
            data-testid="combined-diff-file-list"
            className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-hairline bg-well/25 px-3 py-1.5 scrollbar-thin"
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
                    "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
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

      {sendNotice && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-1.5 border-b border-hairline bg-add/8 px-3 py-1.5 text-2xs text-foreground"
        >
          <CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-add" />
          <span className="min-w-0 flex-1 truncate">{sendNotice}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setSendNotice(null)}
            className="grid size-4 shrink-0 place-items-center rounded text-faint hover:bg-veil-raised hover:text-foreground"
          >
            <X aria-hidden className="size-3" />
          </button>
        </div>
      )}

      {/* Multi-file diff stream */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-well/25 p-3 scrollbar-thin">
        {visibleFiles.length === 0 ? (
          <div
            data-testid="combined-filter-empty"
            className="flex flex-col items-center justify-center gap-2 rounded-lg border border-hairline bg-card px-4 py-8 text-center text-xs text-muted-foreground"
          >
            <CheckCircle2 aria-hidden className="size-4 text-add" />
            <span>
              {effectiveFilter === "stale"
                ? "No files have changed since your last review."
                : "All files in this scope are marked reviewed."}
            </span>
            <Button size="xs" variant="outline" onClick={() => setReviewedFilter("all")}>
              Show all files
            </Button>
          </div>
        ) : (
          visibleFiles.map((file, fileIdx) => {
            const isActive = fileIdx === activeIndex;
            const isCollapsed = Boolean(collapsed[file.path]);
            const fileStatus = reviewed.getStatus(file.path, file.contentHash);
            const fileComments = commentApi.getCommentsForFile(file.path);
            const loadError = loadedMap[file.path]?.error;

            return (
              <CombinedFileSection
                key={file.anchorId}
                file={file}
                active={isActive}
                collapsed={isCollapsed}
                mode={mode}
                reducedMotion={reducedMotion}
                reviewedStatus={fileStatus}
                fileComments={fileComments}
                loading={loadingContents && !loadedMap[file.path]}
                loadError={loadError}
                selection={rangeSelection}
                onFocusFile={() => setActiveIndex(fileIdx)}
                onToggleCollapse={() =>
                  setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }))
                }
                onToggleReviewed={() => handleToggleFileReviewed(file.path, file.contentHash)}
                onAddComment={(input) => {
                  commentApi.addComment(input);
                  rangeSelection.clearSelection();
                  setSendNotice(null);
                }}
                onUpdateComment={commentApi.updateComment}
                onDeleteComment={commentApi.deleteComment}
                onToggleResolveComment={commentApi.toggleResolve}
                registerRef={(el) => {
                  if (el) sectionRefs.current.set(file.anchorId, el);
                  else sectionRefs.current.delete(file.anchorId);
                }}
              />
            );
          })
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

interface CombinedFileSectionProps {
  file: CombinedDiffFile;
  active: boolean;
  collapsed: boolean;
  mode: CombinedDiffLayoutMode;
  reducedMotion: boolean;
  reviewedStatus: ReturnType<ReturnType<typeof useReviewedFiles>["getStatus"]>;
  fileComments: readonly InlineDiffComment[];
  loading?: boolean;
  loadError?: string;
  selection: ReturnType<typeof useLineRangeSelection>;
  onFocusFile: () => void;
  onToggleCollapse: () => void;
  onToggleReviewed: () => void;
  onAddComment: (input: {
    filePath: string;
    side: DiffLineSide;
    startLine: number;
    endLine: number;
    body: string;
    codeExcerpt?: string;
  }) => void;
  onUpdateComment: (id: string, body: string) => void;
  onDeleteComment: (id: string) => void;
  onToggleResolveComment: (id: string) => void;
  registerRef: (el: HTMLElement | null) => void;
}

function CombinedFileSection({
  file,
  active,
  collapsed,
  mode,
  reducedMotion,
  reviewedStatus,
  fileComments,
  loading = false,
  loadError,
  selection,
  onFocusFile,
  onToggleCollapse,
  onToggleReviewed,
  onAddComment,
  onUpdateComment,
  onDeleteComment,
  onToggleResolveComment,
  registerRef,
}: CombinedFileSectionProps) {
  const statusMeta = STATUS_LETTER[file.status];
  const parentDir = dirName(file.path);
  const baseName = fileName(file.path);
  const isRenamed = Boolean(file.oldPath && file.oldPath !== file.path);
  const activeSelection =
    selection.selection && selection.selection.filePath === file.path
      ? selection.selection
      : null;

  const commentsAt = (side: DiffLineSide, lineNumber: number | null) =>
    lineNumber === null
      ? []
      : fileComments.filter((c) => c.side === side && c.endLine === lineNumber);

  const composerAt = (side: DiffLineSide, lineNumber: number | null) =>
    Boolean(
      activeSelection &&
        !selection.dragging &&
        activeSelection.side === side &&
        lineNumber !== null &&
        activeSelection.endLine === lineNumber,
    );

  const renderComposer = () => {
    if (!activeSelection) return null;
    const excerpt = extractExcerptForRange(
      file.hunks,
      activeSelection.side,
      activeSelection.startLine,
      activeSelection.endLine,
    );
    return (
      <InlineCommentComposer
        range={activeSelection}
        codeExcerpt={excerpt || undefined}
        onSubmit={(body) =>
          onAddComment({
            filePath: file.path,
            side: activeSelection.side,
            startLine: activeSelection.startLine,
            endLine: activeSelection.endLine,
            body,
            codeExcerpt: excerpt || undefined,
          })
        }
        onCancel={selection.clearSelection}
      />
    );
  };

  return (
    <section
      ref={registerRef}
      id={file.anchorId}
      data-testid={`combined-file-${file.path}`}
      data-active={active ? "true" : "false"}
      data-reviewed={reviewedStatus.reviewed ? "true" : "false"}
      aria-label={`Diff for ${file.path}`}
      onClick={onFocusFile}
      className={cn(
        // Use overflow-clip rather than overflow-hidden so sticky file headers remain pinned while scrolling.
        "overflow-clip rounded-xl border bg-background shadow-[inset_0_0_0_0.5px_var(--card-edge,var(--hairline))]",
        !reducedMotion && "transition-[border-color,box-shadow] duration-150",
        active
          ? "border-accent/55 ring-1 ring-accent/20"
          : reviewedStatus.reviewed
            ? "border-hairline bg-card/60"
            : "border-hairline",
      )}
    >
      {/* Sticky file header */}
      <header
        className={cn(
          "sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-card/95 px-3 py-2 text-xs backdrop-blur-xs",
          collapsed ? "rounded-xl" : "rounded-t-xl border-b border-hairline",
        )}
      >
        <button
          type="button"
          aria-label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
          aria-expanded={!collapsed}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCollapse();
          }}
          className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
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

        <span
          className={cn(
            "grid size-5 shrink-0 place-items-center rounded-full border font-mono text-2xs font-semibold",
            STATUS_BADGE_TONE[file.status],
          )}
          title={statusMeta.word}
        >
          {statusMeta.letter}
        </span>

        <FileTypeIcon name={baseName} isDir={false} size={13} />

        <span
          className="min-w-0 flex-1 truncate font-mono text-xs"
          title={file.path}
        >
          {isRenamed ? (
            <span className="text-foreground">
              {file.oldPath} → {file.path}
            </span>
          ) : (
            <>
              {parentDir && (
                <span className="text-muted-foreground">{parentDir}/</span>
              )}
              <span
                className={cn(
                  "font-medium text-foreground",
                  file.status === "deleted" && "text-muted-foreground line-through",
                )}
              >
                {baseName}
              </span>
            </>
          )}
        </span>

        {fileComments.length > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded border border-info/25 bg-info/12 px-1.5 py-0.5 text-2xs font-medium text-info tabular-nums">
            <MessageSquare aria-hidden className="size-2.5 shrink-0" />
            {fileComments.length} {fileComments.length === 1 ? "comment" : "comments"}
          </span>
        )}

        <DiffStats additions={file.additions} deletions={file.deletions} pill />

        <div onClick={(e) => e.stopPropagation()}>
          <FileReviewedToggle
            path={file.path}
            status={reviewedStatus}
            onToggle={onToggleReviewed}
          />
        </div>
      </header>

      {/* File body */}
      {!collapsed && (
        <div className="overflow-x-auto font-mono text-xs scrollbar-thin">
          {loading ? (
            <div role="status" data-testid={`combined-file-loading-${file.path}`} className="space-y-1.5 p-3 font-sans text-xs text-muted-foreground">
              <div className="h-3 w-3/4 animate-pulse rounded bg-well" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-well" />
            </div>
          ) : loadError ? (
            <p role="alert" className="p-3 font-sans text-xs text-destructive">
              {loadError}
            </p>
          ) : file.isTooLarge ? (
            <p className="p-3 font-sans text-xs text-muted-foreground">
              File is over the text preview limit.
            </p>
          ) : file.isBinary ? (
            <p className="p-3 font-sans text-xs text-muted-foreground">
              Binary file changed.
            </p>
          ) : file.hunks.length === 0 ? (
            <p className="p-3 font-sans text-xs text-muted-foreground">
              No text line changes in this file.
            </p>
          ) : mode === "unified" ? (
            <div data-testid={`unified-diff-${file.path}`}>
              {file.hunks.map((hunk, hunkIdx) => (
                <div key={hunk.id}>
                  <div
                    className={cn(
                      "border-b border-hairline bg-well/80 px-3 py-1 text-2xs text-muted-foreground",
                      hunkIdx > 0 && "border-t",
                    )}
                  >
                    {hunk.header}
                  </div>
                  {hunk.lines.map((line, lineIdx) => {
                    const targetSide: DiffLineSide = line.type === "delete" ? "old" : "new";
                    const targetLineNum =
                      targetSide === "old" ? line.oldLineNumber : line.newLineNumber;
                    const isSelected = selection.isLineSelected(
                      file.path,
                      targetSide,
                      targetLineNum,
                    );
                    const lineComments = commentsAt(targetSide, targetLineNum);
                    const showComposer = composerAt(targetSide, targetLineNum);

                    return (
                      <div key={`${hunk.id}-${lineIdx}`}>
                        <div
                          data-diff-line-type={line.type}
                          data-selected={isSelected ? "true" : undefined}
                          className={cn(
                            "group/line flex items-stretch border-l-2 leading-5",
                            isSelected
                              ? "border-l-accent bg-accent/15 ring-1 ring-inset ring-accent/20"
                              : line.type === "add"
                                ? "border-l-add/50 bg-add/10 hover:bg-add/15"
                                : line.type === "delete"
                                  ? "border-l-destructive/50 bg-destructive/10 hover:bg-destructive/15"
                                  : "border-l-transparent hover:bg-veil/60",
                          )}
                        >
                          <div className="flex w-6 shrink-0 items-center justify-center bg-well/35 select-none">
                            {targetLineNum !== null && (
                              <LineRangeGutterButton
                                filePath={file.path}
                                side={targetSide}
                                lineNumber={targetLineNum}
                                selected={isSelected}
                                dragging={selection.dragging}
                                onStartRange={selection.startRange}
                                onExtendRange={selection.extendRange}
                                onFinishRange={selection.finishRange}
                              />
                            )}
                          </div>
                          <span className="w-10 shrink-0 select-none bg-well/35 px-1.5 text-right text-2xs text-faint tabular-nums">
                            {line.oldLineNumber ?? ""}
                          </span>
                          <span className="w-10 shrink-0 select-none border-r border-hairline bg-well/35 px-1.5 text-right text-2xs text-faint tabular-nums">
                            {line.newLineNumber ?? ""}
                          </span>
                          <span
                            className={cn(
                              "w-5 shrink-0 select-none text-center",
                              line.type === "add" && "text-add",
                              line.type === "delete" && "text-destructive",
                              line.type === "context" && "text-faint",
                            )}
                          >
                            {line.type === "add" ? "+" : line.type === "delete" ? "−" : " "}
                          </span>
                          <span className="min-w-0 flex-1 whitespace-pre px-1.5 text-foreground">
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
                        {showComposer && renderComposer()}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div data-testid={`split-diff-${file.path}`} className="min-w-[540px]">
              {file.hunks.map((hunk, hunkIdx) => {
                const splitRows = buildSplitRows(hunk);
                return (
                  <div key={hunk.id}>
                    <div
                      className={cn(
                        "border-b border-hairline bg-well/80 px-3 py-1 text-2xs text-muted-foreground",
                        hunkIdx > 0 && "border-t",
                      )}
                    >
                      {hunk.header}
                    </div>
                    {splitRows.map((row, rowIdx) => {
                      const oldSelected = selection.isLineSelected(
                        file.path,
                        "old",
                        row.old.lineNumber,
                      );
                      const newSelected = selection.isLineSelected(
                        file.path,
                        "new",
                        row.new.lineNumber,
                      );
                      const oldComments = commentsAt("old", row.old.lineNumber);
                      const newComments = commentsAt("new", row.new.lineNumber);
                      const showOldComposer = composerAt("old", row.old.lineNumber);
                      const showNewComposer = composerAt("new", row.new.lineNumber);

                      return (
                        <div key={`${hunk.id}-split-${rowIdx}`}>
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
                                    filePath={file.path}
                                    side="old"
                                    lineNumber={row.old.lineNumber}
                                    selected={oldSelected}
                                    dragging={selection.dragging}
                                    onStartRange={selection.startRange}
                                    onExtendRange={selection.extendRange}
                                    onFinishRange={selection.finishRange}
                                  />
                                )}
                              </div>
                              <span className="w-9 shrink-0 select-none border-r border-hairline bg-well/35 px-1 text-right text-2xs text-faint tabular-nums">
                                {row.old.lineNumber ?? ""}
                              </span>
                              <span className="min-w-0 flex-1 whitespace-pre px-1.5 text-foreground">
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
                                    filePath={file.path}
                                    side="new"
                                    lineNumber={row.new.lineNumber}
                                    selected={newSelected}
                                    dragging={selection.dragging}
                                    onStartRange={selection.startRange}
                                    onExtendRange={selection.extendRange}
                                    onFinishRange={selection.finishRange}
                                  />
                                )}
                              </div>
                              <span className="w-9 shrink-0 select-none border-r border-hairline bg-well/35 px-1 text-right text-2xs text-faint tabular-nums">
                                {row.new.lineNumber ?? ""}
                              </span>
                              <span className="min-w-0 flex-1 whitespace-pre px-1.5 text-foreground">
                                {row.new.content}
                              </span>
                            </div>
                          </div>

                          {[...oldComments, ...newComments].map((comment) => (
                            <InlineCommentThreadCard
                              key={comment.id}
                              comment={comment}
                              onUpdate={onUpdateComment}
                              onDelete={onDeleteComment}
                              onToggleResolve={onToggleResolveComment}
                            />
                          ))}
                          {(showOldComposer || showNewComposer) && renderComposer()}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
