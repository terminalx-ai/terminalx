import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Columns2, Layers, Rows2 } from "@/icons";
import { Segmented } from "@/components/ui/controls";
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
import type { ChangedFile } from "@/types/session";
import {
  InlineCommentComposer,
  InlineCommentThreadCard,
  LineRangeGutterButton,
  PendingReviewCommentsBar,
  useLineRangeSelection,
} from "./InlineDiffComments";
import { FileReviewedToggle, ReviewedFilesBar } from "./ReviewedFilesBar";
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
  const localCommentStoreRef = useRef<InlineDiffCommentStore | null>(null);
  if (!externalCommentStore && !localCommentStoreRef.current) {
    localCommentStoreRef.current = createInlineDiffCommentStore();
  }
  const activeCommentStore = externalCommentStore ?? localCommentStoreRef.current!;

  const [mode, setMode] = useState<CombinedDiffLayoutMode>(initialMode);
  const [loadedMap, setLoadedMap] = useState<
    Record<string, { before: string; after: string; isTooLarge?: boolean; error?: string }>
  >({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [sendNotice, setSendNotice] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  // Load file contents when driven by GitSource + ChangedFile[].
  useEffect(() => {
    if (preloadedFiles || !source || !changedFiles || !base) return;
    let cancelled = false;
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
  const commentApi = useInlineDiffComments(activeCommentStore);
  const rangeSelection = useLineRangeSelection();

  // Keep activeIndex in bounds when file list shrinks.
  useEffect(() => {
    if (model.files.length === 0) {
      setActiveIndex(0);
    } else if (activeIndex >= model.files.length) {
      setActiveIndex(model.files.length - 1);
    }
  }, [model.files.length, activeIndex]);

  const jumpToFile = useCallback(
    (nextIdx: number) => {
      if (model.files.length === 0) return;
      const clamped = Math.max(0, Math.min(model.files.length - 1, nextIdx));
      setActiveIndex(clamped);
      const target = model.files[clamped];
      if (!target) return;
      const el = sectionRefs.current.get(target.anchorId);
      el?.scrollIntoView?.({ block: "nearest" });
    },
    [model.files],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isEditableTarget(e.target) || model.files.length === 0) return;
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
      className={cn("flex h-full min-h-0 flex-col outline-none", className)}
    >
      {/* Top toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-background px-3 py-1.5 text-xs">
        <span className="font-medium text-foreground tabular-nums">
          {model.totalFiles} {model.totalFiles === 1 ? "file" : "files"}
        </span>
        <DiffStats additions={model.totalAdditions} deletions={model.totalDeletions} />
        <span className="hidden text-2xs text-faint sm:inline">
          Press <kbd className="rounded border border-hairline px-1 font-mono">j</kbd>/
          <kbd className="rounded border border-hairline px-1 font-mono">k</kbd> to navigate files
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <Segmented<CombinedDiffLayoutMode>
            aria-label="Combined diff layout"
            value={mode}
            onChange={setMode}
            className="h-6"
            options={[
              {
                value: "unified",
                "aria-label": "Unified",
                title: "Unified diff",
                label: (
                  <span className="inline-flex items-center gap-1">
                    <Rows2 aria-hidden className="size-3" />
                    Unified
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
                    Split
                  </span>
                ),
              },
            ]}
          />
        </div>
      </div>

      {/* Reviewed files progress bar */}
      <ReviewedFilesBar
        progress={reviewed.progress}
        onMarkAll={reviewed.markAll}
        onResetAll={reviewed.clear}
      />

      {sendNotice && (
        <div
          role="status"
          className="shrink-0 border-b border-hairline bg-well px-3 py-1 text-2xs text-muted-foreground"
        >
          {sendNotice}
        </div>
      )}

      {/* Multi-file diff stream */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3 scrollbar-thin">
        {model.files.map((file, fileIdx) => {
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
              reviewedStatus={fileStatus}
              fileComments={fileComments}
              loadError={loadError}
              selection={rangeSelection}
              onFocusFile={() => setActiveIndex(fileIdx)}
              onToggleCollapse={() =>
                setCollapsed((prev) => ({ ...prev, [file.path]: !prev[file.path] }))
              }
              onToggleReviewed={() => reviewed.toggleReviewed(file.path, file.contentHash)}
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
        })}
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
  reviewedStatus: ReturnType<ReturnType<typeof useReviewedFiles>["getStatus"]>;
  fileComments: readonly InlineDiffComment[];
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
  reviewedStatus,
  fileComments,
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
      aria-label={`Diff for ${file.path}`}
      onClick={onFocusFile}
      className={cn(
        "overflow-hidden rounded-lg border bg-background transition-colors",
        active ? "border-accent/60 ring-1 ring-accent/25" : "border-hairline",
      )}
    >
      {/* File header */}
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-hairline bg-well px-2.5 py-1.5 text-xs">
        <button
          type="button"
          aria-label={collapsed ? `Expand ${file.path}` : `Collapse ${file.path}`}
          aria-expanded={!collapsed}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCollapse();
          }}
          className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-veil-raised hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRight aria-hidden className="size-3.5" />
          ) : (
            <ChevronDown aria-hidden className="size-3.5" />
          )}
        </button>

        <span
          className={cn("w-3 shrink-0 font-mono text-2xs font-semibold", statusMeta.tone)}
          title={statusMeta.word}
        >
          {statusMeta.letter}
        </span>

        <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground" title={file.path}>
          {file.oldPath && file.oldPath !== file.path
            ? `${file.oldPath} → ${file.path}`
            : file.path}
        </span>

        {fileComments.length > 0 && (
          <span className="shrink-0 rounded bg-info/15 px-1.5 py-0.5 text-2xs font-medium text-info tabular-nums">
            {fileComments.length} {fileComments.length === 1 ? "comment" : "comments"}
          </span>
        )}

        <DiffStats additions={file.additions} deletions={file.deletions} />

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
        <div className="overflow-x-auto font-mono text-xs">
          {loadError ? (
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
              {file.hunks.map((hunk) => (
                <div key={hunk.id}>
                  <div className="border-y border-hairline bg-well/70 px-3 py-1 text-2xs text-muted-foreground">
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
                            "group/line flex items-stretch leading-5",
                            line.type === "add" && "bg-add/10",
                            line.type === "delete" && "bg-destructive/10",
                            isSelected && "bg-accent/15",
                          )}
                        >
                          <div className="flex w-6 shrink-0 items-center justify-center select-none">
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
                          <span className="w-10 shrink-0 select-none px-1.5 text-right text-2xs text-faint tabular-nums">
                            {line.oldLineNumber ?? ""}
                          </span>
                          <span className="w-10 shrink-0 select-none border-r border-hairline px-1.5 text-right text-2xs text-faint tabular-nums">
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
            <div data-testid={`split-diff-${file.path}`}>
              {file.hunks.map((hunk) => {
                const splitRows = buildSplitRows(hunk);
                return (
                  <div key={hunk.id}>
                    <div className="border-y border-hairline bg-well/70 px-3 py-1 text-2xs text-muted-foreground">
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
                                "group/line flex min-w-0 items-stretch",
                                row.old.type === "delete" && "bg-destructive/10",
                                row.old.type === "empty" && "bg-well/40",
                                oldSelected && "bg-accent/15",
                              )}
                            >
                              <div className="flex w-5 shrink-0 items-center justify-center select-none">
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
                              <span className="w-9 shrink-0 select-none border-r border-hairline px-1 text-right text-2xs text-faint tabular-nums">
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
                                "group/line flex min-w-0 items-stretch",
                                row.new.type === "add" && "bg-add/10",
                                row.new.type === "empty" && "bg-well/40",
                                newSelected && "bg-accent/15",
                              )}
                            >
                              <div className="flex w-5 shrink-0 items-center justify-center select-none">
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
                              <span className="w-9 shrink-0 select-none border-r border-hairline px-1 text-right text-2xs text-faint tabular-nums">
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
