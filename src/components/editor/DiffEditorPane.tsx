import { selectSessionTab } from "@/lib/terminal";
import { ReviewCommentsProvider } from "@/components/changes/ReviewComments";
import { setActiveTab, useSessionSelector } from "@/lib/sessions";
import { appendToDraftAndFocus } from "@/lib/drafts";
import { activeChatTabIdForSession } from "@/lib/tabFront";
import type { ImageRegionAnnotation } from "@/lib/imageAnnotations";
import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { DiffPane } from "@/components/changes/DiffPane";
import { DiffModeToggle, DiffViewOptionsMenu } from "@/components/changes/DiffOptions";
import { useViewedChanges } from "@/lib/viewedChanges";
import { copyText } from "@/lib/clipboard";
import type { ChangedFile } from "@/types/session";
import { DiffStats, diffMediaKind, FileDiff, PathChip, TOO_LARGE, TooLargeState } from "@/components/changes/FileDiff";
import { ReviewStackPane } from "./ReviewStackPane";
import { DiscardDialog } from "@/components/changes/DiscardDialog";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { diffFileKey, useDiffOptions } from "@/lib/diffOptions";
import { editorLinkContext, fileKind, openDiff, openFile, isMarkdown, setDiffMode, updateDiffRange, type DiffEditorEntry, type DiffMode, type FileEditorEntry } from "@/lib/editors";
import { localGitSource } from "@/lib/gitSource";
import { isEditable } from "@/lib/hotkeys";
import { OpenInSplitButton } from "@/components/external/OpenInButton";
import { openInDefaultExternalApp, useExternalApps } from "@/lib/externalApps";
import { focusAdjacentComment } from "@/lib/onDemandReview";
import { bindingText, isMac, matchesShortcut } from "@/lib/shortcuts";
import { changedSince, useFileSource } from "@/lib/workspaceFiles";
import { useSessionThreads } from "@/components/changes/ReviewThreads";
import { EditorPane } from "./EditorPane";
import { MediaPane } from "./MediaPane";
import { WithTooltip } from "@/components/ui/tooltip";

/** A review tab: the scope's stacked files (PRO-392), or one file with its Entire file, Preview and Edit modes. */
export function DiffEditorPane({ entry, visible }: { entry: DiffEditorEntry; visible: boolean }) {
  return entry.diff.stack ? <ReviewStackPane entry={entry} visible={visible} /> : <SingleDiffPane entry={entry} visible={visible} />;
}

/** Keep each surface mounted: mode switches preserve the diff's scroll and the editor's buffer/undo. */
function SingleDiffPane({ entry, visible }: { entry: DiffEditorEntry; visible: boolean }) {
  const source = useMemo(() => localGitSource(entry.root), [entry.root]);
  const tabId = useSessionSelector((s) => {
    const session = s.sessions.find((item) => item.id === entry.sessionId);
    return activeChatTabIdForSession(session);
  });
  const activeTabId = useSessionSelector((s) => {
    const session = s.sessions.find((item) => item.id === entry.sessionId);
    return session?.activeTab ?? null;
  });
  const sendImageAnnotationsToChat = useMemo(
    () =>
      tabId
        ? (prompt: string) => {
            selectSessionTab(entry.sessionId, { kind: "agent", id: tabId });
            if (activeTabId !== tabId) {
              void setActiveTab(entry.sessionId, tabId);
            }
            appendToDraftAndFocus(tabId, prompt);
          }
        : undefined,
    [entry.sessionId, tabId, activeTabId],
  );
  return (
    <ReviewCommentsProvider
      chrome={false}
      onAdd={() => {
        if (tabId) selectSessionTab(entry.sessionId, { kind: "agent", id: tabId });
      }}
      key={source.key}
      source={source}
      active={visible}
      tabId={tabId ?? undefined}
    >
      <DiffEditorContent
        entry={entry}
        visible={visible}
        reviewTabId={tabId}
        onSendImageAnnotationsToChat={sendImageAnnotationsToChat}
      />
    </ReviewCommentsProvider>
  );
}
function DiffEditorContent({
  entry,
  visible,
  reviewTabId,
  onSendImageAnnotationsToChat,
}: {
  entry: DiffEditorEntry;
  visible: boolean;
  reviewTabId?: string | null;
  onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
}) {
  const { range, mode, scope, target, uncommitted, oldPath } = entry.diff;
  const source = useMemo(() => localGitSource(entry.root), [entry.root]);
  const files = useFileSource(undefined, entry.root);
  const [everVisible, setEverVisible] = useState(visible);
  useEffect(() => {
    if (visible) setEverVisible(true);
  }, [visible]);
  const activated = everVisible || visible;
  // The PR's review threads, found and kept current while its diff is shown here (PRO-234).
  useSessionThreads(source, entry.sessionId.startsWith("checkout:") ? undefined : entry.sessionId, visible);
  const kind = fileKind(entry.rel);
  const media = kind !== "text" || diffMediaKind(entry.rel) === "pdf";
  const options = useDiffOptions(diffFileKey(source.key, entry.rel));
  const [pair, setPair] = useState<{ before: string; after: string; deleted: boolean; originalPath?: string; size?: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [changed, setChanged] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [entire, setEntire] = useState(mode === "entire");
  const [editing, setEditing] = useState(mode === "edit");
  const [previewed, setPreviewed] = useState(mode === "preview");
  useEffect(() => { if (mode === "entire") setEntire(true); if (mode === "edit") setEditing(true); if (mode === "preview") setPreviewed(true); }, [mode]);
  const fileEntry: FileEditorEntry = { ...entry, kind, name: entry.rel.split("/").pop() ?? entry.rel, viewMode: "source" };
  // The file as this scope lists it: its +/− for the header and its identity for the Viewed mark.
  const [scopeFiles, setScopeFiles] = useState<ChangedFile[]>([]);
  const [changedFile, setChangedFile] = useState<ChangedFile | null>(null);
  const diffRootRef = useRef<HTMLDivElement>(null);
  const viewed = useViewedChanges(source.key);
  const { defaultApp: defaultExternalApp } = useExternalApps();
  const [copied, setCopied] = useState<"done" | "failed" | null>(null);
  useEffect(() => {
    if (!activated || !range) { setScopeFiles([]); setChangedFile(null); return; }
    let cancelled = false;
    source.changesBetween(range.base, range.head, options.hideWhitespace)
      .then((list) => { if (!cancelled) { setScopeFiles(list); setChangedFile(list.find((file) => file.path === entry.rel) ?? null); } })
      .catch(() => { if (!cancelled) { setScopeFiles([]); setChangedFile(null); } });
    return () => { cancelled = true; };
  }, [activated, source, entry.rel, range?.base, range?.head, options.hideWhitespace]);

  useEffect(() => {
    if (!activated || !range || media) return;
    let cancelled = false;
    setPair(null);
    setError(null);
    void (async () => {
      const next = await source.fileContentsAt(entry.rel, range.base, range.head);
      // Turn chips carry a path, not Git's rename metadata. Recover the old
      // name when the destination did not exist at the start of the turn.
      const previousPath = oldPath ?? (next.before === null && next.after !== null
        ? (await source.changesBetween(range.base, range.head)).find((file) => file.path === entry.rel)?.oldPath
        : undefined);
      const previous = previousPath ? await source.fileContentsAt(previousPath, range.base, range.head) : next;
      const before = previous.before;
      if (before === null && next.after === null) throw new Error("This file is not present in either snapshot.");
      // Comments made on the before side are keyed by the path they were read from.
      if (!cancelled) setPair({ before: before ?? "", after: next.after ?? "", deleted: next.after === null, originalPath: previousPath, size: next.after === TOO_LARGE ? next.afterSize : previous.beforeSize });
    })().catch((e) => { if (!cancelled) setError(source.errorMessage(e)); });
    return () => { cancelled = true; };
  }, [activated, source, entry.rel, range?.base, range?.head, oldPath, media]);

  // Warn as soon as a snapshot differs from the working file, and when it moves on later.
  useEffect(() => {
    if (!visible || !files) return;
    let cancelled = false;
    let checking = false;
    let initial: Awaited<ReturnType<typeof files.stat>> | undefined;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const now = await files.stat(entry.rel);
        if (initial === undefined) {
          initial = now;
          let differs = false;
          if (pair && !media) {
            if (now === null) differs = !pair.deleted;
            else if (pair.after !== "<file too large to show>") {
              const working = await files.readText(entry.rel);
              differs = !working.truncated && !working.binary && working.content !== pair.after;
            }
          }
          if (!cancelled) setChanged(!!differs);
        } else if (!cancelled && (initial === null ? now !== null : changedSince(initial, now))) setChanged(true);
      } catch { /* The file surface reports read failures when opened. */ }
      finally { checking = false; }
    };
    void check();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void check();
    }, 2000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void check();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [visible, files, entry.rel, pair, media]);

  const refresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const next = await source.reviewRange(target ?? null, uncommitted ?? false);
      const changes = await source.changesBetween(next.base, next.head);
      updateDiffRange(entry.id, next, changes.find((f) => f.path === entry.rel)?.oldPath);
    } catch (e) { setError(source.errorMessage(e)); }
    finally { setRefreshing(false); }
  };
  // Like the Changes panel: only a live comparison can be discarded, never a turn or commit snapshot.
  const canDiscard = scope === "all" && !!range && !!source.discard && source.canWrite;
  const binary = pair?.before.includes("\0") || pair?.after.includes("\0");
  const tooLarge = !!pair && (pair.before === TOO_LARGE || pair.after === TOO_LARGE);
  const canEdit = !media && !binary && !tooLarge && !!pair && !pair.deleted;
  const openWhole = pair && !pair.deleted ? () => openFile(entry.sessionId, entry.root, entry.rel, undefined, entry.workspaceRoot) : undefined;
  const copy = pair && !binary && !tooLarge && !pair.deleted ? () => {
    void copyText(pair.after).then(() => { setCopied("done"); window.setTimeout(() => setCopied(null), 1500); }, () => setCopied("failed"));
  } : undefined;
  const viewedStatus = changedFile ? viewed.status(changedFile) : null;
  const modes: { value: DiffMode; label: string }[] = [{ value: "diff", label: "Diff" }, { value: "entire", label: "Entire file" }];
  if (kind !== "text" || isMarkdown(entry.rel)) modes.push({ value: "preview", label: "Preview" });
  if (canEdit) modes.push({ value: "edit", label: "Edit" });

  const externalPath = `${entry.root}/${entry.rel}`;
  const firstChangedLine = useMemo(() => {
    if (!pair || pair.deleted || pair.before === TOO_LARGE || pair.after === TOO_LARGE) return 1;
    const beforeLines = pair.before.split("\n");
    const afterLines = pair.after.split("\n");
    const limit = Math.max(beforeLines.length, afterLines.length);
    for (let i = 0; i < limit; i++) {
      if (beforeLines[i] !== afterLines[i]) return Math.min(i + 1, Math.max(1, afterLines.length));
    }
    return 1;
  }, [pair]);
  const openExternal = !pair?.deleted ? {
    label: defaultExternalApp ? `Open in ${defaultExternalApp.name} at line ${firstChangedLine}` : `Open at line ${firstChangedLine}`,
    shortcut: bindingText("mod+o"),
    onSelect: () => { void openInDefaultExternalApp({ path: externalPath, line: firstChangedLine }); },
  } : undefined;
  const onDiffKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isEditable(e.target)) return;
    if (!pair?.deleted && (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === "KeyO") {
      e.preventDefault();
      e.stopPropagation();
      void openInDefaultExternalApp({ path: externalPath, line: firstChangedLine });
      return;
    }
    const inEditor = e.target instanceof Element && !!e.target.closest(".cm-content");
    const stepFile = (delta: 1 | -1) => {
      if (!scopeFiles.length || !range) return;
      const idx = scopeFiles.findIndex((f) => f.path === entry.rel);
      const nextIndex = idx < 0 ? 0 : Math.max(0, Math.min(scopeFiles.length - 1, idx + delta));
      const next = scopeFiles[nextIndex];
      if (!next || next.path === entry.rel) return;
      openDiff(entry.sessionId, entry.root, next.path, scope === "all"
        ? { scope: "all", range, oldPath: next.oldPath, target, uncommitted }
        : { scope: "turn", range, oldPath: next.oldPath, turnLabel: entry.diff.turnLabel });
    };
    if (matchesShortcut(e.nativeEvent, "review.nextFile") || (!inEditor && e.key === "ArrowDown" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      stepFile(1);
    } else if (matchesShortcut(e.nativeEvent, "review.previousFile") || (!inEditor && e.key === "ArrowUp" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey)) {
      e.preventDefault();
      e.stopPropagation();
      stepFile(-1);
    } else if (matchesShortcut(e.nativeEvent, "review.nextComment")) {
      if (focusAdjacentComment(diffRootRef.current, 1)) {
        e.preventDefault();
        e.stopPropagation();
      }
    } else if (matchesShortcut(e.nativeEvent, "review.previousComment")) {
      if (focusAdjacentComment(diffRootRef.current, -1)) {
        e.preventDefault();
        e.stopPropagation();
      }
    } else if (matchesShortcut(e.nativeEvent, "review.toggleViewed") && changedFile?.blobHash) {
      e.preventDefault();
      e.stopPropagation();
      viewed.set(changedFile, !viewed.status(changedFile).viewed);
    }
  };

  return <div ref={diffRootRef} tabIndex={-1} onKeyDown={onDiffKeyDown} className="flex h-full min-h-0 flex-col outline-none" data-testid="diff-editor">
    {/* One row (design 05.04): the file, its +/−, the view, then copy, layout, options and Viewed. */}
    <div className="flex h-10 shrink-0 items-center gap-2 overflow-x-auto border-b border-hairline px-3 text-xs scrollbar-none">
      <PathChip path={entry.rel} size={tooLarge ? pair?.size : undefined} />
      {changedFile && <DiffStats additions={changedFile.additions} deletions={changedFile.deletions} />}
      <Segmented aria-label="Diff view" value={mode} onChange={(next) => void setDiffMode(entry.id, next)} options={modes} className="ml-1" />
      {scope === "all" && <WithTooltip label="Refresh diff">
        <Button variant="ghost" size="icon-xs" aria-label="Refresh diff" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}</Button>
      </WithTooltip>}
      {copy && <WithTooltip label="Copy file contents">
        <Button variant="ghost" size="icon-xs" aria-label="Copy file contents" onClick={copy}>{copied === "done" ? <Check /> : <Copy />}</Button>
      </WithTooltip>}
      {mode === "diff" && !media && !binary && !tooLarge && <DiffModeToggle />}
      {!pair?.deleted && <OpenInSplitButton variant="compact" path={externalPath} line={firstChangedLine} title={entry.rel} />}
      <DiffViewOptionsMenu fileKey={diffFileKey(source.key, entry.rel)} openExternal={openExternal} onCopy={copy} onDiscard={canDiscard ? () => setDiscarding(true) : undefined} discardLabel={`Discard changes to ${entry.rel}`} />
      {changedFile && viewedStatus && <Checkbox className="ml-auto pl-2" label={`Viewed ${entry.rel}`} checked={viewedStatus.viewed} disabled={!changedFile.blobHash}
        title={!changedFile.blobHash ? "Viewed marks require file identities from the workspace. Update its runtime and reconnect." : viewedStatus.changed ? "Changed since viewed" : undefined}
        onChange={(on) => viewed.set(changedFile, on)}>Viewed</Checkbox>}
    </div>
    {copied === "done" && <p role="status" className="sr-only">Copied file</p>}
    {copied === "failed" && <p role="status" className="px-3 py-1 text-xs text-muted-foreground">Could not copy file. Try again.</p>}
    {canDiscard && <DiscardDialog source={source} file={discarding ? { path: entry.rel, oldPath, status: changedFile?.status, additions: changedFile?.additions, deletions: changedFile?.deletions } : null} base={uncommitted ? undefined : range?.base}
      onClose={() => setDiscarding(false)} onDiscarded={() => void refresh()} />}
    {changed && <div role="status" className="shrink-0 bg-warning/10 px-3 py-2 text-xs">This file changed on disk or differs from this snapshot. Edit and media preview use the current file.</div>}
    {error && <div role="alert" className="px-3 py-2 text-xs text-destructive">{error}</div>}
    <div className="relative min-h-0 flex-1">
      {(["diff", ...(entire ? ["entire" as const] : [])] as const).map((surface) => <div key={surface} className={cn("absolute inset-0", mode !== surface && "hidden")}>
        {!range ? <p className="p-4 text-sm text-muted-foreground">No snapshots are available for this turn. Open All changes in the Changes panel to review the workspace.</p>
          : tooLarge ? <TooLargeState path={entry.rel} size={pair?.size} onOpenFile={openWhole} />
          : surface === "diff" && !binary && (pair || (media && diffMediaKind(entry.rel))) ? <FileDiff chrome={false} source={source} path={entry.rel} oldPath={oldPath ?? pair?.originalPath} base={range.base} head={range.head} text={pair ?? undefined} reviewTabId={reviewTabId} onSendImageAnnotationsToChat={onSendImageAnnotationsToChat} />
          : media || binary ? <p className="p-4 text-sm text-muted-foreground">Binary file changed.{kind !== "text" && " Choose Preview to view the current file."}</p>
          : pair ? <DiffPane workspace={source.key} path={entry.rel} before={pair.before} after={pair.after} base={range.base} originalPath={oldPath ?? pair.originalPath} mode="entire" wrap={options.wrap} hideWhitespace={options.hideWhitespace} />
          : !error && <p role="status" className="p-4 text-sm text-muted-foreground">Loading file diff…</p>}
      </div>)}
      {previewed && <div className={cn("absolute inset-0", mode !== "preview" && "hidden")}>
        {media ? <MediaPane entry={fileEntry} visible={visible && mode === "preview"} /> : <div className="h-full overflow-auto scrollbar-thin px-6 py-4 select-text"><Markdown text={pair?.after ?? ""} className="prose-chat" linkContext={editorLinkContext(entry)} webLinksOnly remoteImages={false} /></div>}
      </div>}
      {editing && <div className={cn("absolute inset-0", mode !== "edit" && "hidden")}><EditorPane entry={fileEntry} visible={visible && mode === "edit"} embedded /></div>}
    </div>
  </div>;
}
