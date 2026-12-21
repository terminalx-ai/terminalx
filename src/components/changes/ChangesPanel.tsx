import { noteChangesCount } from "@/lib/panelMarks";
import { ReviewCommentsProvider, useReviewComments } from "./ReviewComments";
import { DiscardDialog, DiscardButton } from "./DiscardDialog";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { openConflict, openDiff, openFile, openReviewStack, useEditors } from "@/lib/editors";
import { useTerminals } from "@/lib/terminal";
import { changeRange, type ChangeRange } from "@/lib/changes";
import { localGitSource, type GitSource } from "@/lib/gitSource";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { ArrowDown, ArrowLeft, CheckCircle2, CircleDot, DiffMultiple, DiffSingle, GitCommitHorizontal, Layers, MessageSquare, PanelRight, Search, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { AgentEvent } from "@/types/events";
import type { BranchInfo, ChangedFile, UnfinishedMerge, WorkStatus } from "@/types/session";
import { CombinedDiffView } from "./CombinedDiffView";
import { FileDiff } from "./FileDiff";
import { useDiffOptions } from "@/lib/diffOptions";
import { ReviewFileList } from "./ReviewFileList";
import { ReviewMenu } from "./ReviewMenu";
import { ScopePicker, TargetPicker, scopeName } from "./ScopePicker";
import { EmptyState } from "./EmptyState";
import { checkpointChoices, commitRange, readChangesChoice, saveChangesChoice, type ChangesChoice } from "@/lib/changesScope";
import { MergeInProgress } from "./MergeInProgress";
import { RepoPanel } from "./RepoPanel";
import { gitErrorLine, showCompareSwitchFailed } from "@/lib/branchToasts";
import { dismissErrorKey, showError } from "@/lib/errorToasts";
import { buildPullLatestPrompt } from "@/lib/gitPrompts";
import { isEditable, useShortcut } from "@/lib/hotkeys";
import { focusAdjacentComment, onUncommittedScope, startOnDemandReview } from "@/lib/onDemandReview";
import { matchesShortcut } from "@/lib/shortcuts";
import { onStackChangesScope } from "@/lib/stackScope";
import { onTurnReview, takePendingTurnReview, type TurnReviewRequest } from "@/lib/turnReviewScope";
import { useViewedChanges } from "@/lib/viewedChanges";
import { useSessionStore } from "@/lib/sessions";
import type { InlineDiffComment } from "@/lib/diffReview";
import type { ImageRegionAnnotation } from "@/lib/imageAnnotations";
import { useAgentTab } from "./useAgentTab";
import { onThreadJump, onThreadJumpFallback, pendingThreadJump, setPendingThreadJump, threadCounts, threadFile, type ThreadView } from "@/lib/reviewThreads";
import { parsePrRepoFromUrl } from "@/lib/semanticReview";
import { useSessionThreads } from "./ReviewThreads";

/**
 * Review the accumulated workspace by default; turn snapshots are opt-in.
 * Uncommitted is where a commit is made, and History opens past commits.
 */
export const ChangesPanel = memo(function ChangesPanel(props: {
  reviewTabId?: string | null;
  /** Optional override when sending inline diff comments from CombinedDiffView to chat. */
  onSendCommentsToChat?: (prompt: string, comments: readonly InlineDiffComment[]) => void;
  /** Optional override when sending image region annotations from FileDiff to chat. */
  onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
  /** Supplied by the workspace host only when file access is available. */
  openFileAction?: (path: string) => (() => void) | undefined;
  cwd?: string;
  sessionId?: string;
  source?: GitSource;
  events: AgentEvent[];
  version: number;
  baseRef?: string | null;
  active: boolean;
  live: boolean;
  workingTree?: boolean;
  /** Programmatic request (e.g. from RightPanelNewTabHub Modified Files) to select/open a specific changed file. */
  selectedFileRequest?: { path: string; seq: number } | null;
}) {
  const source = useMemo(() => props.source ?? localGitSource(props.cwd ?? ""), [props.source, props.cwd]);
  const root = !source.cloud ? props.cwd ?? (source.key.startsWith("local:") ? source.key.slice(6) : undefined) : undefined;
  const sessionTabId = useSessionStore()?.sessions?.find((s) => s.id === props.sessionId);
  const fallbackTabId = sessionTabId ? (sessionTabId.activeTab ?? sessionTabId.tabs[0]?.id ?? null) : null;
  // Respect explicit `null` (e.g. read-only mode); fall back to the session's active chat tab only when omitted.
  const effectiveReviewTabId = props.reviewTabId === undefined ? fallbackTabId : props.reviewTabId;
  const panel = <ScopedChanges key={source.key} {...props} reviewTabId={effectiveReviewTabId} source={source} sessionId={props.sessionId} editor={root ? { root, sessionId: props.sessionId ?? `checkout:${root}` } : undefined} />;
  return effectiveReviewTabId ? <ReviewCommentsProvider key={source.key} source={source} active={props.active} tabId={effectiveReviewTabId}>{panel}</ReviewCommentsProvider> : panel;
});

function ScopedChanges({ openFileAction: hostOpenFileAction, source, events, version, active, live, workingTree, editor, sessionId, reviewTabId, onSendCommentsToChat, onSendImageAnnotationsToChat, selectedFileRequest }: {
  openFileAction?: (path: string) => (() => void) | undefined;
  editor?: { root: string; sessionId: string };
  /** The session whose agent tab the merge card asks; none for a checkout without one. */
  sessionId?: string;
  reviewTabId?: string | null;
  onSendCommentsToChat?: (prompt: string, comments: readonly InlineDiffComment[]) => void;
  onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
  source: GitSource;
  events: AgentEvent[];
  version: number;
  active: boolean;
  live: boolean;
  workingTree?: boolean;
  selectedFileRequest?: { path: string; seq: number } | null;
}) {
  const openFileAction = hostOpenFileAction ?? (editor ? (path: string) => () => openFile(editor.sessionId, editor.root, path) : undefined);
  const review = useReviewComments();
  // The session's PR and its threads are read here too: the PR panel need never have been opened (PRO-234).
  const threads = useSessionThreads(source, sessionId, active);
  const activePr = threads?.pr.state === "OPEN" ? threads.pr : null;
  const activePrNumber = activePr?.number ?? null;
  const activePrCommitSha = activePr ? (threads?.snapshot?.headOid ?? null) : null;
  const activePrRepo = useMemo(
    () => (activePr ? parsePrRepoFromUrl(activePr.url) : null),
    [activePr?.url],
  );
  const activeWorkspacePath =
    editor?.root ??
    (!source.cloud && source.key.startsWith("local:") ? source.key.slice(6) : null);
  const { hideWhitespace } = useDiffOptions();
  const [choice, setChoice] = useState(() => readChangesChoice(source.key));
  const turnRange = useMemo(() => {
    let start = 0;
    events.forEach((event, index) => {
      if (event.payload.type === "user_message" && !event.payload.queued) start = index;
    });
    return changeRange(events.slice(start));
  }, [events, version]);
  const checkpoints = useMemo(() => workingTree ? [] : checkpointChoices(events), [events, version, workingTree]);
  const checkpoint = checkpoints.find((entry) => entry.id === choice.checkpoint);
  const [branches, setBranches] = useState<BranchInfo[]>([]);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [targetOpen, setTargetOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const targetInput = useRef<HTMLInputElement>(null);
  const [switching, setSwitching] = useState(false);
  const [tick, setTick] = useState(0);
  const [result, setResult] = useState<{ range: ChangeRange; target: string; files: ChangedFile[]; merge: UnfinishedMerge | null; mergeError: string | null;
    /** A merge's own files: what is uncommitted against HEAD, whichever scope is shown. */
    mergeWork: { range: ChangeRange; files: ChangedFile[] } | null; } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [workStatus, setWorkStatus] = useState<WorkStatus | null>(null);
  const [pulling, setPulling] = useState(false);
  const [pullNotice, setPullNotice] = useState<string | null>(null);
  const [turnReview, setTurnReview] = useState<TurnReviewRequest | null>(() =>
    takePendingTurnReview(source.key, sessionId),
  );
  const [diffViewMode, setDiffViewMode] = useState<"single" | "combined">(() =>
    turnReview ? "combined" : "single",
  );
  const [agentEditsRailOpen, setAgentEditsRailOpen] = useState(true);
  const [narrowPanel, setNarrowPanel] = useState(false);
  const [narrowRailOpen, setNarrowRailOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const [focusedDiff, setFocusedDiff] = useState<{ path: string; seq: number } | null>(null);
  const [turnSearchOpen, setTurnSearchOpen] = useState(false);
  const [turnSearchQuery, setTurnSearchQuery] = useState("");
  const agentTab = useAgentTab(sessionId);
  // History is the repository's view, which reads for itself. Uncommitted is too, except while a
  // merge is in progress (#736) or when reviewing uncommitted files in stacked combined mode: then
  // it is read here like the other scopes.
  const reads = Boolean(turnReview) || choice.scope !== "history";
  const repo = turnReview
    ? null
    : choice.scope === "history"
      ? "history"
      : choice.scope === "uncommitted" && !result?.merge && diffViewMode !== "combined"
        ? "uncommitted"
        : null;
  // What is chosen now, for a step that finishes after an await: Apply's check must not put back a scope changed meanwhile.
  const latestChoice = useRef(choice);
  latestChoice.current = choice;
  const choose = (next: ChangesChoice) => {
    setTurnReview(null);
    setFocusedDiff(null);
    setTurnSearchOpen(false);
    setTurnSearchQuery("");
    latestChoice.current = next;
    setChoice(next);
    setTick((t) => t + 1);
    setResult(null);
    setError(null);
    setLoading(true);
    saveChangesChoice(source.key, next);
  };
  const applyTurnReview = (req: TurnReviewRequest) => {
    setTurnReview(req);
    setFocusedDiff(req.focusPath ? { path: req.focusPath, seq: Date.now() } : null);
    setDiffViewMode("combined");
    setAgentEditsRailOpen(true);
    setNarrowRailOpen(false);
    setTurnSearchOpen(false);
    setTurnSearchQuery("");
    setResult(null);
    setError(null);
    setLoading(true);
    setTick((t) => t + 1);
  };
  const clearTurnReview = () => {
    setTurnReview(null);
    setFocusedDiff(null);
    setTurnSearchOpen(false);
    setTurnSearchQuery("");
    setResult(null);
    setError(null);
    setLoading(true);
    setTick((t) => t + 1);
  };
  useEffect(() => {
    const queued = takePendingTurnReview(source.key, sessionId);
    if (queued) applyTurnReview(queued);
    return onTurnReview(source.key, sessionId, applyTurnReview);
  }, [source.key, sessionId]);
  useEffect(() => onStackChangesScope(source.key, (baseBranch) => {
    choose({ ...latestChoice.current, scope: "stack", target: baseBranch, stackBase: baseBranch, commit: null });
  }), [source.key]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const read = async () => {
      try {
        const next = await source.branches();
        if (!cancelled) { setBranches(next); setBranchError(null); }
      } catch (error) { if (!cancelled) setBranchError(source.errorMessage(error)); }
    };
    void read();
    window.addEventListener("focus", read);
    return () => { cancelled = true; window.removeEventListener("focus", read); };
  }, [source, active]);
  useEffect(() => {
    if (!active || loading || !reads || turnReview || choice.scope === "commit" || choice.scope === "checkpoint") return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") setTick((t) => t + 1);
    }, 4000);
    const refresh = () => setTick((t) => t + 1);
    const onVisibility = () => {
      if (document.visibilityState === "visible") setTick((t) => t + 1);
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("workspace-files-changed", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("workspace-files-changed", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
    }, [active, loading, reads, turnReview, choice.scope]);
  useEffect(() => {
    if (!active || !reads) return;
    let cancelled = false;
    setLoading(true);
    const read = async () => {
      let range: ChangeRange;
      let target: string;
      let turnFilterPaths: string[] | null = null;
      if (turnReview) {
        const matchedCheckpoint = turnReview.checkpointId
          ? checkpoints.find((entry) => entry.id === turnReview.checkpointId)
          : undefined;
        if (turnReview.range) {
          range = turnReview.range;
          target = turnReview.promptLabel;
        } else if (matchedCheckpoint) {
          range = { base: matchedCheckpoint.base, head: matchedCheckpoint.head };
          target = turnReview.promptLabel;
        } else {
          const review = await source.reviewRange(choice.target, false);
          range = review;
          target = turnReview.promptLabel;
          turnFilterPaths = turnReview.paths?.length ? turnReview.paths : null;
        }
      } else if (choice.scope === "commit") {
        if (!choice.commit) {
          setResult(null);
          setError(null);
          return;
        }
        const review = await commitRange(source, choice.commit);
        range = review;
        target = review.target;
      } else if (choice.scope === "checkpoint") {
        if (!checkpoint) throw new Error("This turn checkpoint is unavailable in this conversation. Choose another scope.");
        range = { base: checkpoint.base, head: checkpoint.head };
        target = checkpoint.label;
      } else if (choice.scope === "turn") {
        const turn = turnRange;
        if (!turn || (!live && !turn.head) || workingTree) {
          setResult(null);
          setError("No turn snapshots are available. Choose All changes to review the workspace.");
          return;
        }
        range = turn.head ? turn : { base: turn.base, head: (await source.reviewRange(null, true)).head };
        target = `Turn snapshot ${range.base.slice(0, 7)}`;
      } else if (choice.scope === "stack") {
        const review = await source.reviewRange(choice.stackBase ?? choice.target, false);
        range = review;
        target = review.target;
      } else {
        const review = await source.reviewRange(choice.target, choice.scope === "uncommitted");
        range = review;
        target = review.target;
      }
      if (cancelled) return;
      // A merge left in progress makes the base's files look like this branch's own (#736).
      const [rawFiles, merge] = await Promise.all([
        source.changesBetween(range.base, range.head, hideWhitespace),
        ((!turnReview && (choice.scope === "all" || choice.scope === "uncommitted") ? source.unfinishedMerge?.() : null) ?? Promise.resolve(null)).then(
          (merge) => ({ merge, mergeError: null }),
          (e: unknown) => ({ merge: null, mergeError: source.errorMessage(e) }),
        ),
      ]);
      let files = rawFiles;
      if (turnFilterPaths && turnFilterPaths.length > 0) {
        const normalize = (p: string) => p.replace(/^\.\//, "").replace(/^\/+/, "");
        const wanted = new Set(turnFilterPaths.map(normalize));
        const filtered = rawFiles.filter((f) => {
          const norm = normalize(f.path);
          if (wanted.has(norm)) return true;
          for (const candidate of wanted) {
            if (candidate.endsWith(`/${norm}`) || norm.endsWith(`/${candidate}`)) return true;
          }
          return false;
        });
        if (filtered.length > 0) {
          files = filtered;
        } else if (rawFiles.length === 0) {
          const uncommitted = await source.reviewRange(null, true).catch(() => null);
          if (uncommitted && !cancelled) {
            const dirtyFiles = await source.changesBetween(uncommitted.base, uncommitted.head, hideWhitespace).catch(() => []);
            const dirtyFiltered = dirtyFiles.filter((f) => {
              const norm = normalize(f.path);
              if (wanted.has(norm)) return true;
              for (const candidate of wanted) {
                if (candidate.endsWith(`/${norm}`) || norm.endsWith(`/${candidate}`)) return true;
              }
              return false;
            });
            if (dirtyFiltered.length > 0) {
              range = uncommitted;
              files = dirtyFiltered;
            }
          }
        }
      }
      // The merge card lists what is uncommitted; All changes reads that as well.
      const mergeWork = !merge.merge ? null : choice.scope === "uncommitted" ? { range, files } : await (async () => {
        const work = await source.reviewRange(null, true);
        return { range: { base: work.base, head: work.head }, files: await source.changesBetween(work.base, work.head, hideWhitespace) };
      })();
      if (!cancelled) {
        setResult({ range, target, files, ...merge, mergeWork });
        setError(null);
        // The panel's tab row counts the branch's files (PRO-394): All changes against the default comparison is that.
        if (!turnReview && choice.scope === "all" && !choice.target) noteChangesCount(source.key, files.length);
      }
    };
    void read().catch((e) => {
      if (!cancelled) { setResult(null); setError(source.errorMessage(e)); }
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [source, turnReview, checkpoints, choice.scope, choice.target, choice.stackBase, choice.commit, choice.checkpoint, checkpoint?.base, checkpoint?.head, choice.scope === "turn" ? turnRange?.base : null, choice.scope === "turn" ? turnRange?.head : null, active, tick, workingTree, live, reads, hideWhitespace]);
  // A comparison branch is tried before it is switched to (PRO-295): one that cannot be used leaves the comparison
  // where it was, and a toast says why, what it still compares against, and git's own words.
  const applyTarget = async (target: string | null) => {
    if (switching) return;
    if (!target || target === choice.target) {
      dismissErrorKey("compare-switch");
      choose({ ...choice, target });
      return;
    }
    setSwitching(true);
    try {
      await source.reviewRange(target, false);
    } catch (e) {
      showCompareSwitchFailed({
        target,
        current: result?.target ?? choice.target ?? "the automatic base branch",
        error: source.errorMessage(e),
        branches,
        onChooseAnother: () => setTargetOpen(true),
      });
      return;
    } finally {
      setSwitching(false);
    }
    dismissErrorKey("compare-switch");
    // The check took a while: the target joins the choice as it is now, keeping a scope picked during it.
    choose({ ...latestChoice.current, target });
  };
  const editorsState = useEditors();
  const hasOpenReviewStack = Boolean(
    editor &&
      editorsState.editors.some(
        (entry) =>
          entry.kind === "diff" &&
          entry.diff.stack &&
          entry.sessionId === editor.sessionId &&
          entry.root === editor.root,
      ),
  );
  // Clicking a changed file opens it right inside this Right Panel in stacked wrapped diff mode
  // (just like clicking Review on a turn) instead of opening a separate tab over the main composer.
  // If the user explicitly popped out a full centre Review stack tab, clicking focuses that file in it.
  const onOpenDiff = editor
    ? (file: ChangedFile, range: ChangeRange) => {
        if (hasOpenReviewStack && latestChoice.current.scope !== "history") {
          openReviewStack(editor.sessionId, editor.root, file.path, {
            scope: latestChoice.current.scope === "turn" ? "turn" : "all",
            range: { base: range.base, head: range.head },
            target: latestChoice.current.target,
            uncommitted: latestChoice.current.scope === "uncommitted",
          });
          return;
        }
        if (latestChoice.current.scope === "history" && range.head) {
          choose({ ...latestChoice.current, scope: "commit", commit: range.head });
        }
        setFocusedDiff((prev) => ({ path: file.path, seq: (prev?.seq ?? 0) + 1 }));
        setDiffViewMode("combined");
      }
    : undefined;
  const onOpenThreadDiff = editor
    ? (file: ChangedFile, range: ChangeRange) => {
        openReviewStack(editor.sessionId, editor.root, file.path, {
          scope: choice.scope === "turn" ? "turn" : "all",
          range: { base: range.base, head: range.head },
          target: choice.target,
          uncommitted: choice.scope === "uncommitted",
        });
      }
    : undefined;
  // A Checks row whose file this list does not have yet: read All changes, then open the file (PRO-234).
  useEffect(() => onThreadJumpFallback(source.key, async (thread) => {
    const all = await source.reviewRange(choice.target, false);
    const file = threadFile(await source.changesBetween(all.base, all.head, hideWhitespace), thread);
    if (!file) return false;
    if (editor) {
      openReviewStack(editor.sessionId, editor.root, file.path, { scope: "all", range: { base: all.base, head: all.head }, target: choice.target, uncommitted: false });
      return true;
    }
    // Here the list itself shows the diff: it opens the file once All changes has loaded it.
    setPendingThreadJump(source.key, thread);
    if (choice.scope !== "all") choose({ ...choice, scope: "all" }); else setTick((t) => t + 1);
    return true;
  }), [source, choice, hideWhitespace, editor?.sessionId, editor?.root]);
  useEffect(() => { if (result) review?.refresh(); }, [result, review?.refresh]);
  const merge = result?.merge ?? null;
  // While a merge is in progress, its card is the live views: conflicts, what was changed here, what it brought in.
  // Nothing is listed under it: All changes would count what the merge brings in as the branch's own work.
  const mergeOnly = !!merge && (choice.scope === "uncommitted" || choice.scope === "all");
  const openPath = useOpenConflictPath(editor);
  const onOpenConflict = editor && merge && source.conflictFile ? (path: string) => openConflict(editor.sessionId, editor.root, path, merge, merge.conflictCounts[path] ?? 0) : undefined;
  const onOpenMergeFile = editor && result?.mergeWork ? (file: ChangedFile) => openDiff(editor.sessionId, editor.root, file.path,
    { scope: "all", range: result.mergeWork!.range, oldPath: file.oldPath, target: null, uncommitted: true }) : undefined;
  const currentBranch = branches.find((branch) => branch.current)?.name ?? null;
  const comparedWith = (choice.scope === "all" && result?.target) || choice.target;
  const showTurn = !workingTree && (live || !checkpoints.length);
  const reviewContext = useMemo(
    () => ({
      scopeLabel: scopeName(choice, checkpoint, live),
      scope: choice.scope,
      base: result?.range.base ?? null,
      head: result?.range.head ?? null,
      target: comparedWith ?? null,
      commit: choice.commit ?? null,
      files: result?.files ?? [],
    }),
    [choice, checkpoint, live, result?.range.base, result?.range.head, comparedWith, result?.files],
  );
  useEffect(() => onUncommittedScope(() => {
    if (latestChoice.current.scope !== "uncommitted") choose({ ...latestChoice.current, scope: "uncommitted" });
  }), [source.key]);
  useShortcut("review.startReview", () => {
    if (!active || !sessionId || mergeOnly || reviewContext.files.length === 0) return false;
    void startOnDemandReview({ sessionId, context: reviewContext }).catch((err) => showError("Couldn’t start review", err));
  });
  const back = () => {
    if (turnReview) {
      clearTurnReview();
      return;
    }
    choose({ ...choice, scope: "all" });
  };
  const backButton = <Button size="sm" variant="outline" className="border" onClick={back}><ArrowLeft /> Back to all changes</Button>;
  const commitSubject = choice.scope === "commit" && result?.target ? result.target.split(" · ").slice(1).join(" · ") : "";
  const emptyState = turnReview
    ? <EmptyState icon={<MessageSquare />} title="No changes in the selected turn" actions={backButton}>The agent didn't change any files in this turn.</EmptyState>
    : choice.scope === "all"
    ? <EmptyState icon={<Layers />} title="No file changes yet">This branch has no changes against <span className="font-mono">{result?.target ?? "its base branch"}</span>.</EmptyState>
    : choice.scope === "stack"
      ? <EmptyState icon={<Layers />} title="No stack changes yet" actions={backButton}>This pull request has no changes over <span className="font-mono">{choice.stackBase ?? result?.target ?? "its base PR"}</span>.</EmptyState>
      : choice.scope === "uncommitted"
      ? <EmptyState icon={<CircleDot />} title="No uncommitted changes" actions={backButton}>Everything in this workspace is committed.</EmptyState>
      : choice.scope === "commit"
        ? <EmptyState icon={<GitCommitHorizontal />} title={`No file changes in ${choice.commit?.slice(0, 7) ?? "this commit"}`}
          actions={<>{backButton}<Button size="sm" variant="outline" className="border" onClick={() => setScopeOpen(true)}><GitCommitHorizontal /> Pick another commit</Button></>}>
          {commitSubject && <p className="font-mono text-muted-foreground">{commitSubject}</p>}
          <p>{/^Merge /.test(commitSubject) ? "A merge with no conflicts adds no changes of its own." : "This commit doesn't change any files."}</p>
        </EmptyState>
        : <EmptyState icon={<MessageSquare />} title="No changes in the selected turn" actions={backButton}>The agent didn't change any files in this turn.</EmptyState>;
  const unavailable = loading ? null : choice.scope === "commit" && !choice.commit
    ? <EmptyState icon={<GitCommitHorizontal />} title="Choose a commit" actions={<Button size="sm" variant="outline" className="border" onClick={() => setScopeOpen(true)}><GitCommitHorizontal /> Pick a commit</Button>}>Choose a commit to review its changes.</EmptyState>
    : <EmptyState role="note" icon={choice.scope === "turn" || choice.scope === "checkpoint" ? <MessageSquare /> : <Layers />} title="Changes unavailable" actions={<><Button size="sm" variant="outline" className="border" onClick={() => setTick((t) => t + 1)}>Retry</Button>{choice.scope !== "all" ? backButton : null}</>}><p role="alert">{error ?? "Changes unavailable."}</p></EmptyState>;
  useEffect(() => {
    if (!active || !source.workStatus) return;
    let cancelled = false;
    void source.workStatus().then(
      (next) => { if (!cancelled) setWorkStatus(next); },
      () => { if (!cancelled) setWorkStatus(null); },
    );
    return () => { cancelled = true; };
  }, [source, active, tick]);

  const behindUpstream = workStatus?.behind ?? 0;
  const behindBase = workStatus?.behindBase ?? 0;
  const behindTotal = Math.max(behindUpstream, behindBase);
  const pullTargetLabel = behindUpstream > 0
    ? (workStatus?.upstream?.replace(/^origin\//, "") ?? workStatus?.defaultBranch ?? "upstream")
    : (workStatus?.defaultBranch ?? "main");

  const handlePullLatest = async () => {
    if (pulling || !workStatus) return;
    setPulling(true);
    setPullNotice(null);
    const branch = workStatus.branch ?? "HEAD";
    const remoteTarget = behindUpstream > 0
      ? (workStatus.upstream ?? `origin/${branch}`)
      : `origin/${workStatus.defaultBranch ?? "main"}`;
    const askAgentToPull = async () => {
      const rebase = await (source.pullRebase?.().catch(() => false) ?? Promise.resolve(false));
      const prompt = buildPullLatestPrompt({ branch, target: remoteTarget, rebase, dirty: workStatus.dirty });
      await agentTab.send(prompt);
      setPullNotice(`Asked agent to ${rebase ? "rebase" : "merge"} latest from ${pullTargetLabel}.`);
    };
    try {
      if (workStatus.dirty || behindBase > 0 && behindUpstream === 0 && (workStatus.aheadOfBase ?? 0) > 0) {
        if (!agentTab.unavailable) {
          await askAgentToPull();
          return;
        }
      }
      await source.pull();
      setPullNotice(`Pulled latest from ${pullTargetLabel}.`);
      setTick((t) => t + 1);
    } catch (cause) {
      const detail = source.errorMessage(cause);
      if (!agentTab.unavailable) {
        try {
          await askAgentToPull();
          return;
        } catch {
          // Fall through to failure toast below.
        }
      }
      showError(`Fast-forward pull did not succeed.`, gitErrorLine(detail), {
        title: `Couldn't pull from ${remoteTarget}`,
        key: `pull-latest:${source.key}`,
        tone: "error",
        detail: "line",
        actions: !agentTab.unavailable ? [{
          label: "Ask agent to fix",
          primary: true,
          run: async () => {
            await askAgentToPull();
            return true;
          },
        }] : undefined,
      });
    } finally {
      setPulling(false);
    }
  };

  useLayoutEffect(() => {
    const node = panelRef.current;
    if (!node) return;
    const update = (width: number) => {
      if (width <= 0) return;
      const nextNarrow = width < 680;
      setNarrowPanel((prev) => {
        if (prev && !nextNarrow) setNarrowRailOpen(false);
        return nextNarrow;
      });
    };
    update(node.getBoundingClientRect().width || node.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? (node.getBoundingClientRect().width || node.clientWidth);
      update(width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const railOpen = narrowPanel ? narrowRailOpen : agentEditsRailOpen;
  const toggleAgentEditsRail = () => {
    if (narrowPanel) {
      setNarrowRailOpen((prev) => !prev);
    } else {
      setAgentEditsRailOpen((prev) => !prev);
    }
  };

  return (
    <div ref={panelRef} className="@container flex h-full min-h-0 flex-col">
      {turnReview ? (
        <div
          data-testid="turn-review-header"
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline bg-background px-2 py-1.5"
        >
          <div className="flex min-w-36 flex-1 items-center gap-1.5">
            <div className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-hairline bg-well/75 px-1.5 py-0.5 text-xs">
              <span className="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs font-medium text-foreground">
                For Turn
              </span>
              <span className="min-w-0 truncate text-foreground/90" title={turnReview.promptLabel}>
                {turnReview.promptLabel}
              </span>
              <button
                type="button"
                aria-label="Clear turn review filter"
                data-testid="turn-review-clear"
                onClick={clearTurnReview}
                className="grid size-4 shrink-0 place-items-center rounded text-muted-foreground transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
              >
                <X aria-hidden className="size-3" />
              </button>
            </div>
            {turnSearchOpen && (
              <div className="flex min-w-0 flex-1 basis-28 max-w-52 items-center gap-1 rounded-full border border-hairline bg-well/60 px-2 py-0.5 transition-colors focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
                <Search aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  value={turnSearchQuery}
                  onChange={(e) => setTurnSearchQuery(e.target.value)}
                  placeholder="Filter files…"
                  aria-label="Filter changed files"
                  autoFocus
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                {turnSearchQuery && (
                  <button
                    type="button"
                    aria-label="Clear file filter"
                    onClick={() => setTurnSearchQuery("")}
                    className="grid size-4 shrink-0 place-items-center rounded-full text-muted-foreground outline-none hover:bg-veil-strong hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/50"
                  >
                    <X aria-hidden className="size-3" />
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {editor && result?.range && result.files.length > 0 && !mergeOnly && !repo && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Open full Review tab"
                title="Open full Review tab"
                onClick={() => {
                  const first = result.files[0];
                  if (!first) return;
                  openReviewStack(editor.sessionId, editor.root, focusedDiff?.path ?? first.path, {
                    scope: choice.scope === "turn" ? "turn" : "all",
                    range: { base: result.range.base, head: result.range.head },
                    target: choice.target,
                    uncommitted: choice.scope === "uncommitted",
                  });
                }}
              >
                <Layers className="size-3.5" />
              </Button>
            )}
            {sessionId && <ReviewMenu sessionId={sessionId} context={reviewContext} disabled={mergeOnly} />}
            <Button
              size="icon-xs"
              variant={turnSearchOpen ? "secondary" : "ghost"}
              aria-label="Filter changed files"
              aria-pressed={turnSearchOpen}
              title="Filter changed files"
              onClick={() => {
                setTurnSearchOpen((prev) => {
                  if (prev) setTurnSearchQuery("");
                  return !prev;
                });
              }}
            >
              <Search className="size-3.5" />
            </Button>
            <Button
              size="icon-xs"
              variant={railOpen ? "secondary" : "ghost"}
              aria-label="Toggle Agent Edits sidebar"
              aria-pressed={railOpen}
              data-testid="toggle-agent-edits-rail"
              title="Toggle Agent Edits sidebar"
              onClick={toggleAgentEditsRail}
            >
              <PanelRight className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline bg-background px-2.5 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <ScopePicker source={source} choice={choice} onChoose={choose} checkpoints={checkpoints} showTurn={showTurn} live={live} open={scopeOpen} onOpenChange={setScopeOpen}
              currentBranch={currentBranch} target={comparedWith} onPickTarget={() => setTargetOpen(true)} hideWhitespace={hideWhitespace} />
            {choice.scope === "all" && <TargetPicker open={targetOpen} onOpenChange={setTargetOpen} label={(comparedWith ?? "base").replace(/^origin\//, "")} value={choice.target}
              branches={branches} busy={switching} onApply={(target) => void applyTarget(target)} inputRef={targetInput} />}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {!mergeOnly && !repo && (result?.files.length ?? 0) > 0 && (
              <Segmented<"single" | "combined">
                aria-label="Diff view mode"
                value={diffViewMode}
                onChange={setDiffViewMode}
                className="h-6 border border-hairline text-2xs"
                options={[
                  {
                    value: "single",
                    "aria-label": "Single",
                    title: "Single-file diff view",
                    label: (
                      <span className="inline-flex items-center gap-1">
                        <DiffSingle aria-hidden className="size-3" />
                        <span className="hidden @[440px]:inline">Single</span>
                      </span>
                    ),
                  },
                  {
                    value: "combined",
                    "aria-label": "Combined",
                    title: "Combined multi-file diff view",
                    label: (
                      <span className="inline-flex items-center gap-1">
                        <DiffMultiple aria-hidden className="size-3" />
                        <span className="hidden @[440px]:inline">Combined</span>
                      </span>
                    ),
                  },
                ]}
              />
            )}
            {!mergeOnly && !repo && (result?.files.length ?? 0) > 0 && diffViewMode === "combined" && (
              <Button
                size="icon-xs"
                variant={railOpen ? "secondary" : "ghost"}
                aria-label="Toggle changed files sidebar"
                aria-pressed={railOpen}
                title="Toggle changed files sidebar"
                onClick={toggleAgentEditsRail}
              >
                <PanelRight className="size-3.5" />
              </Button>
            )}
            {editor && result?.range && result.files.length > 0 && !mergeOnly && !repo && (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label="Open full Review tab"
                title="Open full Review tab"
                onClick={() => {
                  const first = result.files[0];
                  if (!first) return;
                  openReviewStack(editor.sessionId, editor.root, focusedDiff?.path ?? first.path, {
                    scope: choice.scope === "turn" ? "turn" : "all",
                    range: { base: result.range.base, head: result.range.head },
                    target: choice.target,
                    uncommitted: choice.scope === "uncommitted",
                  });
                }}
              >
                <Layers className="size-3.5" />
              </Button>
            )}
            {sessionId && <ReviewMenu sessionId={sessionId} context={reviewContext} disabled={mergeOnly} />}
          </div>
        </div>
      )}
      {!turnReview && behindTotal > 0 && source.canWrite && (
        <div data-testid="pull-latest-banner" className="flex shrink-0 items-center gap-2 border-b border-hairline bg-card/70 px-3 py-1.5 text-xs">
          <span className="grid size-5 shrink-0 place-items-center rounded-md bg-accent/12 text-accent">
            <ArrowDown aria-hidden className="size-3" />
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground">
            Pull latest from <span className="font-mono font-medium">{pullTargetLabel}</span>{" "}
            <span className="text-muted-foreground tabular-nums">({behindTotal} {behindTotal === 1 ? "commit" : "commits"})</span>
          </span>
          <Button size="xs" variant="secondary" disabled={pulling} onClick={() => void handlePullLatest()}>
            {pulling && <ProcessingMark tone="current" decorative className="size-3" />}
            Pull
          </Button>
        </div>
      )}
      {pullNotice && (
        <div role="status" className="flex shrink-0 items-center gap-1.5 border-b border-hairline bg-well px-3 py-1 text-2xs text-muted-foreground">
          <CheckCircle2 aria-hidden className="size-3 shrink-0 text-add" />
          <span className="min-w-0 truncate">{pullNotice}</span>
        </div>
      )}
      {choice.scope === "all" && branchError && targetOpen && <p className="px-3 pt-1 text-xs text-muted-foreground">Branch suggestions unavailable: {branchError}</p>}
      {merge && <div className={cn("overflow-y-auto pb-2 scrollbar-thin", mergeOnly ? "min-h-0 flex-1" : "max-h-[55%] shrink-0 border-b border-hairline")}>
        <MergeInProgress source={source} merge={merge} files={result?.mergeWork?.files ?? []} sessionId={sessionId}
          onChanged={() => setTick((t) => t + 1)} onOpenConflict={onOpenConflict} onOpenFile={onOpenMergeFile} openPath={openPath} />
      </div>}
      {result?.mergeError && <div role="alert" className="mx-3 mt-2 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">Whether a merge is in progress could not be read: {result.mergeError}</div>}
      {!mergeOnly && <div className="min-h-0 flex-1">
        {repo ? (
          <RepoPanel openFileAction={openFileAction} onOpenDiff={onOpenDiff} source={source} active={active} revision={tick} view={repo} onViewChange={(view) => choose({ ...choice, scope: view })} onReviewCommit={(commit) => choose({ ...choice, scope: "commit", commit })} reviewTabId={reviewTabId} onSendImageAnnotationsToChat={onSendImageAnnotationsToChat} embedded />
        ) : diffViewMode === "combined" && result?.range && result.files.length > 0 ? (
          <CombinedDiffView
            key={`combined:${turnReview ? `turn:${turnReview.checkpointId ?? turnReview.range?.base ?? turnReview.promptLabel}` : `${choice.scope}:${choice.target}:${choice.commit}:${choice.checkpoint}`}`}
            workspaceKey={source.key}
            source={source}
            changedFiles={result.files}
            base={result.range.base}
            head={result.range.head}
            hideWhitespace={hideWhitespace}
            reviewTabId={reviewTabId}
            onSendCommentsToChat={onSendCommentsToChat}
            turnReviewMode={Boolean(turnReview)}
            showAgentEditsRail={railOpen}
            forceAgentEditsRail={narrowPanel && narrowRailOpen}
            onCloseAgentEditsRail={narrowPanel ? () => setNarrowRailOpen(false) : undefined}
            agentEditsTitle={turnReview ? "Agent Edits" : "Changed Files"}
            searchQuery={turnReview ? turnSearchQuery : ""}
            focusPath={focusedDiff?.path ?? turnReview?.focusPath ?? null}
            focusSeq={focusedDiff?.seq ?? 0}
            openFileAction={openFileAction}
            prNumber={activePrNumber}
            prCommitSha={activePrCommitSha}
            prRepo={activePrRepo}
            workspacePath={activeWorkspacePath}
          />
        ) : (
          <ChangesBody openFileAction={openFileAction} onOpenDiff={onOpenDiff} onOpenThreadDiff={onOpenThreadDiff} key={`${choice.scope}:${choice.target}:${choice.commit}:${choice.checkpoint}`} source={source} files={result?.files ?? []} loading={loading} error={error} range={result?.range ?? null}
            allowDiscard={choice.scope !== "commit" && choice.scope !== "checkpoint"}
            reviewTabId={reviewTabId}
            onSendImageAnnotationsToChat={onSendImageAnnotationsToChat}
            selectedFileRequest={selectedFileRequest}
            empty={emptyState} unavailable={unavailable} onChanged={() => setTick((t) => t + 1)} />
        )}
      </div>}
      {threads?.snapshot && <ReviewThreadsFooter view={threads} />}
    </div>
  );
}

/** The PR's GitHub review threads at a glance (PRO-234, design 05.13): "PR #14 review threads 0 open · 1 resolved". */
function ReviewThreadsFooter({ view }: { view: ThreadView }) {
  const counts = threadCounts(view.snapshot?.threads ?? []);
  return <div data-testid="changes-review-threads" className="flex min-w-0 shrink-0 items-center gap-2 border-t border-hairline bg-card/70 px-3 py-1.5 text-2xs">
    <span className="min-w-0 truncate font-medium text-muted-foreground">PR #{view.pr.number} review threads</span>
    <span className={cn("ml-auto shrink-0 rounded px-1.5 py-0.5 tabular-nums", counts.open > 0 ? "bg-info/12 text-info" : "bg-well text-faint")}>
      {counts.open} open · {counts.resolved} resolved
    </span>
  </div>;
}

/**
 * The conflicted file whose tab is being looked at in this checkout: the
 * selected workspace tab, or the file pane's active entry where a checkout
 * has no workspace tab strip.
 */
function useOpenConflictPath(editor: { root: string; sessionId: string } | undefined): string | null {
  const editors = useEditors();
  const selected = useTerminals().selected;
  if (!editor) return null;
  const pick = selected[editor.sessionId];
  const id = pick ? (pick.kind === "review" ? pick.id : null) : editors.active[editor.sessionId];
  const open = editors.editors.find((e) => e.id === id);
  return open?.kind === "conflict" && open.root === editor.root ? open.rel : null;
}

function ChangesBody({
  openFileAction,
  source,
  files,
  loading,
  error,
  range,
  empty,
  unavailable,
  onOpenDiff,
  onOpenThreadDiff,
  onChanged,
  allowDiscard,
  reviewTabId,
  onSendImageAnnotationsToChat,
  selectedFileRequest,
}: {
  openFileAction?: (path: string) => (() => void) | undefined;
  onOpenDiff?: (file: ChangedFile, range: ChangeRange) => void;
  onOpenThreadDiff?: (file: ChangedFile, range: ChangeRange) => void;
  source: GitSource;
  files: ChangedFile[];
  loading: boolean;
  error: string | null;
  range: ChangeRange | null;
  /** Drawn in place of the list when the scope has no files. */
  empty: React.ReactNode;
  /** Drawn when there is no range to list (loading, failed, nothing chosen); null while loading. */
  unavailable: React.ReactNode;
  onChanged: () => void;
  allowDiscard: boolean;
  reviewTabId?: string | null;
  onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
  selectedFileRequest?: { path: string; seq: number } | null;
}) {
  const [discarding, setDiscarding] = useState<ChangedFile | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const lastHandledRequestSeq = useRef(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const viewed = useViewedChanges(source.key);
  const current = files.find((f) => f.path === selected) ?? null;

  useEffect(() => {
    if (!selectedFileRequest || selectedFileRequest.seq === lastHandledRequestSeq.current) return;
    const match = files.find((f) => f.path === selectedFileRequest.path);
    if (!match || !range) return;
    lastHandledRequestSeq.current = selectedFileRequest.seq;
    setSelected(match.path);
    if (onOpenDiff) onOpenDiff(match, range);
  }, [selectedFileRequest, files, range, onOpenDiff]);

  const select = (path: string) => {
    const file = files.find((f) => f.path === path);
    if (onOpenDiff && file && range) onOpenDiff(file, range);
    else setSelected((s) => s === path ? null : path);
  };
  const onDiffKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || isEditable(e.target) || !files.length) return;
    const inEditor = e.target instanceof Element && !!e.target.closest(".cm-content");
    const stepFile = (delta: 1 | -1) => {
      const idx = selected ? files.findIndex((f) => f.path === selected) : -1;
      const nextIndex = idx < 0 ? (delta > 0 ? 0 : files.length - 1) : Math.max(0, Math.min(files.length - 1, idx + delta));
      const next = files[nextIndex];
      if (!next) return;
      setSelected(next.path);
      if (onOpenDiff && range) onOpenDiff(next, range);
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
      if (focusAdjacentComment(bodyRef.current, 1)) {
        e.preventDefault();
        e.stopPropagation();
      }
    } else if (matchesShortcut(e.nativeEvent, "review.previousComment")) {
      if (focusAdjacentComment(bodyRef.current, -1)) {
        e.preventDefault();
        e.stopPropagation();
      }
    } else if (matchesShortcut(e.nativeEvent, "review.toggleViewed")) {
      const target = current ?? files[0];
      if (target?.blobHash) {
        e.preventDefault();
        e.stopPropagation();
        viewed.set(target, !viewed.status(target).viewed);
      }
    }
  };
  // A thread's row in the Checks list opens its file here, or in its centre diff tab.
  useEffect(() => onThreadJump(source.key, (thread) => {
    const file = threadFile(files, thread);
    if (!file || !range) return false;
    if (onOpenThreadDiff) onOpenThreadDiff(file, range);
    else if (onOpenDiff) onOpenDiff(file, range);
    else setSelected(file.path);
    return true;
  }), [source.key, files, range, onOpenDiff, onOpenThreadDiff]);
  // A jump that had to load this list first.
  useEffect(() => {
    const thread = pendingThreadJump(source.key);
    const file = thread && range ? threadFile(files, thread) : undefined;
    if (!thread || !file || !range) return;
    setPendingThreadJump(source.key, null);
    if (onOpenThreadDiff) onOpenThreadDiff(file, range);
    else if (onOpenDiff) onOpenDiff(file, range);
    else setSelected(file.path);
  }, [source.key, files, range, onOpenDiff, onOpenThreadDiff]);
  const discardAction = allowDiscard && source.discard && source.canWrite ? (file: ChangedFile) => <DiscardButton path={file.path} onClick={() => setDiscarding(file)} /> : undefined;

  if (!range) return unavailable ?? <div role="status" className="animate-panel-content px-3 py-4 text-xs text-muted-foreground">Loading changes…</div>;
  // A range means a read already finished for this choice (choose() clears it): a background refresh keeps
  // the last result, the empty state included, on screen instead of flashing "Loading changes…" (#1662).
  if (!files.length && !error) return empty;

  return (
    <div ref={bodyRef} tabIndex={-1} onKeyDown={onDiffKeyDown} className="animate-panel-content flex h-full min-h-0 flex-col outline-none">
      <DiscardDialog source={source} file={discarding} base={range.base} onClose={() => setDiscarding(null)} onDiscarded={() => { setSelected(null); onChanged(); }} />
      {error && <div role="alert" className="mx-3 mb-2 rounded-md bg-destructive/10 px-2 py-1 text-xs text-destructive">{error} <Button size="xs" variant="outline" onClick={onChanged}>Retry</Button></div>}
      <div className={cn("shrink-0 overflow-y-auto scrollbar-thin", current ? "max-h-[40%] border-b border-hairline" : "flex-1")}>
        <ReviewFileList workspace={source.key} base={range.base} files={files} selected={selected} onSelect={select} empty="No changes in this scope." trailing={discardAction} loading={loading} />
      </div>
      {current && <div className="min-h-0 flex-1">
        <FileDiff onOpenFile={current.status !== "deleted" ? openFileAction?.(current.path) : undefined} source={source} path={current.path} oldPath={current.oldPath} base={range.base} head={range.head} stats={current} onDiscard={discardAction ? () => setDiscarding(current) : undefined} reviewTabId={reviewTabId} onSendImageAnnotationsToChat={onSendImageAnnotationsToChat} />
      </div>}
    </div>
  );
}
