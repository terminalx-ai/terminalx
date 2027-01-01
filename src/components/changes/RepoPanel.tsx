import { useReviewComments } from "./ReviewComments";
import { bindingText } from "@/lib/shortcuts";
import { DiscardDialog, DiscardButton, workingDiscardTarget, type DiscardTarget } from "./DiscardDialog";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, ChevronRight, CloudDownload, TriangleAlert } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { commitRange } from "@/lib/changesScope";
import { useGitWorkingChanges, type ChangeRange } from "@/lib/changes";
import { localGitSource, type GitSource, type SourceStatus } from "@/lib/gitSource";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { Segmented, Checkbox } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { relativeTime } from "@/lib/time";
import type { ChangedFile, CommitInfo } from "@/types/session";
import { FileDiff } from "./FileDiff";
import type { ImageRegionAnnotation } from "@/lib/imageAnnotations";
import { useDiffOptions } from "@/lib/diffOptions";
import { ReviewFileList } from "./ReviewFileList";
import { AddRemote, GitError } from "./GitRecovery";
import { setPrefs, usePrefs } from "@/lib/prefs";

export type RepoView = "uncommitted" | "history";

/**
 * The whole repository: uncommitted changes with a commit box, and history
 * opening commits in place. Reads live; commit, push and pull are the only
 * writes, and each refetches. `source` is a cloud repository (PRO-27);
 * without it this is the local checkout at `cwd`.
 */
export function RepoPanel({ cwd, source: given, active, view: sub, onViewChange: setSub, author, embedded = false, stepAbove = false, onReviewCommit, revision = 0, onOpenDiff, openFileAction, reviewTabId, onSendImageAnnotationsToChat }: {
  openFileAction?: (path: string) => (() => void) | undefined;
  onOpenDiff?: (file: ChangedFile, range: ChangeRange) => void;
  cwd?: string;
  source?: GitSource;
  active: boolean;
  view: RepoView;
  onViewChange: (view: RepoView) => void;
  /** Shown above the commit box: whose identity a cloud commit carries. */
  author?: string | null;
  /** Inside the Changes tab, whose scope picks the view: no switch of its own. */
  embedded?: boolean;
  /** The Changes view already offers the next step above, so the commit form does not compete with it. */
  stepAbove?: boolean;
  onReviewCommit?: (sha: string) => void;
  revision?: number;
  reviewTabId?: string | null;
  onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void;
}) {
  const source = useMemo(() => given ?? localGitSource(cwd ?? ""), [given, cwd]);
  const selectedSource = useRef({ source, generation: 0 });
  if (selectedSource.current.source !== source) selectedSource.current = { source, generation: selectedSource.current.generation + 1 };
  const generation = selectedSource.current.generation;
  const [discarding, setDiscarding] = useState<DiscardTarget | null>(null);
  const { hideWhitespace } = useDiffOptions();
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((t) => t + 1);
  const { head, index, files, staged, unstaged, loading, error: readError } = useGitWorkingChanges(source, active && sub === "uncommitted", tick + revision, hideWhitespace);
  // Asked about the file as a whole, staged and unstaged: that is what a discard takes back.
  const askDiscard = (file: DiscardTarget) => setDiscarding(workingDiscardTarget(file.path, staged, unstaged) ?? file);
  const [status, setStatus] = useState<SourceStatus | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedStaged, setSelectedStaged] = useState(false);
  const review = useReviewComments();
  useEffect(() => { review?.refresh(); }, [files, head, review?.refresh]);
  const current = (selectedStaged ? staged : unstaged).find((file) => file.path === selected) ?? files.find((file) => file.path === selected);
  useEffect(() => {
    if (!selected) return;
    if (!selectedStaged && !unstaged.some((file) => file.path === selected) && staged.some((file) => file.path === selected)) setSelectedStaged(true);
    else if (selectedStaged && !staged.some((file) => file.path === selected) && unstaged.some((file) => file.path === selected)) setSelectedStaged(false);
  }, [selected, selectedStaged, staged, unstaged]);
  const [message, setMessage] = useState("");
  const [previousMessage, setPreviousMessage] = useState<string | null>(null);
  const messageRef = useRef(message);
  messageRef.current = message;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [operation, setOperation] = useState<string | undefined>();
  const [needsRemote, setNeedsRemote] = useState(false);
  /** Null until the history is read: an empty list is then really empty. */
  const [commits, setCommits] = useState<CommitInfo[] | null>(null);
  const [openCommit, setOpenCommit] = useState<string | null>(null);
  const prefs = usePrefs();
  const [commitAgent, setCommitAgent] = useState<"claude" | "codex">("claude");

  useEffect(() => {
    setDiscarding(null);
    setStatus(null);
    setCommits(null);
    setSelected(null);
    setNotice(null);
    setError(null);
    setNeedsRemote(false);
    setBusy(null);
  }, [source]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    source.workStatus().then((next) => { if (!cancelled) { setStatus(next); setStatusError(null); } }).catch((e) => !cancelled && setStatusError(source.errorMessage(e)));
    return () => {
      cancelled = true;
    };
  }, [source, active, tick, revision]);

  useEffect(() => {
    if (!active || sub !== "history") return;
    let cancelled = false;
    setHistoryError(null);
    source.logCommits(null, 60).then((next) => !cancelled && setCommits(next)).catch((e) => { if (!cancelled) { setCommits((now) => now ?? []); setHistoryError(source.errorMessage(e)); } });
    return () => {
      cancelled = true;
    };
  }, [source, active, sub, tick]);

  const run = async (label: string, fn: () => Promise<string | null | void>) => {
    setOperation(label);
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const said = await fn();
      if (selectedSource.current.generation !== generation) return false;
      if (said) setNotice(said);
      refresh();
      return true;
    } catch (e) {
      if (selectedSource.current.generation !== generation) return false;
      setError(source.errorMessage(e));
      refresh();
      return false;
    } finally {
      if (selectedSource.current.generation === generation) setBusy(null);
    }
  };
  const commit = () => void run("commit", () => source.commit(message.trim())).then((ok) => {
    if (ok) {
      setMessage("");
      setPreviousMessage(null);
    }
  });
  const pathArgs = (file: ChangedFile) => [file.path, ...(file.oldPath ? [file.oldPath] : [])];
  const stageFile = (file: ChangedFile) => void run("stage", async () => { await source.stagePaths?.(pathArgs(file)); });
  const unstageFile = (file: ChangedFile) => void run("unstage", async () => { await source.unstagePaths?.(pathArgs(file)); });
  const applyHunk = (index: number) => {
    if (!current || !source.applyHunk) return;
    void run(selectedStaged ? "unstage hunk" : "stage hunk", () => source.applyHunk!(current.path, current.oldPath, index, selectedStaged));
  };
  const generateMessage = () => void run("generate message", async () => {
    if (!source.generateCommitMessage) throw new Error("Commit message generation is available for local repositories.");
    const before = messageRef.current;
    const generated = await source.generateCommitMessage(commitAgent);
    if (selectedSource.current.generation === generation) {
      if (before.trim() && before !== generated) setPreviousMessage(before);
      else setPreviousMessage(null);
      setMessage(generated);
    }
  });
  const commitLabel = staged.length ? `Commit ${staged.length} staged file${staged.length === 1 ? "" : "s"}` : `Commit all ${files.length} file${files.length === 1 ? "" : "s"}`;
  const push = () => void run("push", async () => {
    if (source.hasRemote && !await source.hasRemote()) {
      if (selectedSource.current.generation === generation) setNeedsRemote(true);
      return;
    }
    if (selectedSource.current.generation !== generation) return;
    setNeedsRemote(false);
    return source.push();
  });
  const writable = source.canWrite;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <DiscardDialog source={source} file={discarding} onClose={() => setDiscarding(null)} onDiscarded={() => { setSelected(null); refresh(); }} />
      {!embedded && <div className="flex items-center gap-2 px-3 py-2">
        <Segmented<RepoView>
          aria-label="Repository view"
          value={sub}
          onChange={setSub}
          options={[
            { value: "uncommitted", label: `Uncommitted${files.length ? ` · ${files.length}` : ""}` },
            { value: "history", label: "History" },
          ]}
        />
        <div className="ml-auto flex min-w-0 items-center gap-1 text-support text-muted-foreground">
          {status?.branch && <span className="truncate font-mono" title={status.branch}>{status.branch}</span>}
          {status && status.ahead > 0 && <span className="text-faint">↑{status.ahead}</span>}
          {status && status.behind > 0 && <span className="text-faint">↓{status.behind}</span>}
        </div>
      </div>}
      {needsRemote && source.addRemote && <AddRemote key={source.key} source={source} onDone={() => { setNeedsRemote(false); setError(null); setNotice("Remote added. Push when you’re ready."); refresh(); }} />}
      {error && (source.cloud ? <div role="alert" className="mx-3 mb-2 rounded-md bg-destructive/10 px-2 py-1 text-dense text-destructive">{error}</div> : <GitError details={error} operation={operation} />)}
      {!error && readError != null && (
        source.cloud ? <div role="alert" className="mx-3 mb-2 rounded-md bg-destructive/10 px-2 py-1 text-dense text-destructive">{source.errorMessage(readError)} <Button size="xs" variant="outline" onClick={refresh}>Retry</Button></div> : <GitError details={source.errorMessage(readError)} onRetry={refresh} />
      )}
      {!error && readError == null && statusError != null && (
        <div role="alert" className="mx-3 mb-2 rounded-md bg-destructive/10 px-2 py-1 text-dense text-destructive">Couldn’t read the branch status. {statusError} <Button size="xs" variant="outline" onClick={refresh}>Retry</Button></div>
      )}
      {notice && <div role="status" className="mx-3 mb-2 rounded-md bg-well px-2 py-1 text-support text-muted-foreground">{notice}</div>}
      {(status?.operation || !!status?.conflicted?.length) && (
        <div role="alert" className="mx-3 mb-2 flex items-start gap-1.5 rounded-md bg-warning/10 px-2 py-1 text-dense text-foreground">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span>
            {status?.operation ? `A ${status.operation} is in progress. ` : ""}
            {status?.conflicted?.length
              ? status.operation === "merge" && source.unfinishedMerge && source.conflictFile && source.canWrite
                ? `Conflicts in ${status.conflicted.join(", ")}: open each from Merge in progress in Changes to resolve it there, or ask the agent to, before committing.`
                : `Conflicts in ${status.conflicted.join(", ")}: resolve them in the workspace before committing.`
              : status?.operation === "merge" && source.unfinishedMerge
                ? "Commit or abort it from Changes, which shows what the merge brought in."
                : "Finish or abort it in the workspace's terminal."}
          </span>
        </div>
      )}

      {sub === "uncommitted" && (
        <>
          {!embedded && <p className="px-3 pb-2 text-support text-muted-foreground">Commit uncommitted changes here. Changes reviews all workspace work against your target branch.</p>}
          {writable && <div className={cn("px-3 pb-2", embedded && "pt-2")}>
            {author !== undefined && (
              <div className="mb-1 truncate px-1 text-support text-faint" data-testid="commit-author">
                {author ? `Committing as ${author}` : "No Git identity on this computer: set user.name and user.email to commit."}
              </div>
            )}
            <div className="rounded-lg bg-well p-2 focus-within:ring-2 focus-within:ring-ring/40">
              <textarea
                aria-label="Commit message"
                value={message}
                onChange={(e) => {
                  setMessage(e.target.value);
                  setPreviousMessage(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && message.trim() && !busy) {
                    e.preventDefault();
                    commit();
                  }
                }}
                rows={2}
                placeholder={`Commit message (${bindingText("mod+enter")} to commit)`}
                className="w-full resize-none bg-transparent px-1 text-dense outline-none placeholder:text-faint"
              />
              {previousMessage !== null && (
                <div className="mb-1.5 flex items-center justify-between gap-2 px-1 text-support text-muted-foreground" role="status">
                  <span>Replaced your previous commit message.</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setMessage(previousMessage);
                      setPreviousMessage(null);
                    }}
                  >
                    Undo
                  </Button>
                </div>
              )}
              {source.generateCommitMessage && <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-dense">
                <Checkbox className="min-w-0 shrink text-dense text-foreground" label="Write commit messages with the agent" checked={prefs.writeCommitMessagesWithAgent} onChange={(on) => setPrefs({ writeCommitMessagesWithAgent: on })}>Write commit messages with the agent</Checkbox>
                <span className="text-faint">Uses your own quota.</span>
                {prefs.writeCommitMessagesWithAgent && <><select aria-label="Commit message agent" value={commitAgent} onChange={(event) => setCommitAgent(event.target.value as "claude" | "codex")} className="rounded bg-background px-1 py-0.5"><option value="claude">Claude</option><option value="codex">Codex</option></select><Button size="xs" variant="secondary" disabled={!staged.length || !!busy} onClick={generateMessage}>{busy === "generate message" ? <ProcessingMark size="icon" tone="current" decorative /> : null}Generate message</Button></>}
              </div>}
              <div className="flex items-center gap-1">
                <Button
                  size="sm"
                  variant={stepAbove ? "secondary" : "default"}
                  busy={busy === "commit"}
                  disabled={!message.trim() || !files.length || !!busy || !!status?.conflicted?.length}
                  onClick={commit}
                >
                  {commitLabel}
                </Button>
                <WithTooltip label="Push">
                  <Button size="sm" variant="secondary" busy={busy === "push"} disabled={!!busy} onClick={push}>
                    Push
                  </Button>
                </WithTooltip>
                <WithTooltip label="Pull (fast-forward only)">
                  <Button size="sm" variant="ghost" aria-label="Pull" disabled={!!busy} onClick={() => void run("pull", () => source.pull())}>
                    {busy === "pull" ? <ProcessingMark size="icon" tone="current" decorative /> : <ArrowDownToLine />}
                  </Button>
                </WithTooltip>
                {source.fetch && (
                  <WithTooltip label="Fetch">
                    <Button size="sm" variant="ghost" aria-label="Fetch" disabled={!!busy} onClick={() => void run("fetch", () => source.fetch!())}>
                      {busy === "fetch" ? <ProcessingMark size="icon" tone="current" decorative /> : <CloudDownload />}
                    </Button>
                  </WithTooltip>
                )}
                {loading && <span className="ml-auto text-support text-faint">…</span>}
              </div>
            </div>
          </div>}
          <div className={cn("shrink-0 overflow-y-auto scrollbar-thin", current ? "max-h-[35%] border-b border-hairline" : "flex-1")}>
            {source.stagePaths && source.unstagePaths ? <div className="space-y-2 px-2 pb-2">
              <section aria-label="Staged">
                <div className="flex items-center justify-between px-2 py-1 text-dense"><h3 className="font-medium">Staged{staged.length > 0 && ` · ${staged.length}`}</h3><Button size="xs" variant="ghost" className={cn(!staged.length && "invisible")} disabled={!staged.length || !!busy} onClick={() => void run("unstage all", async () => { await source.unstageAll?.(); })}>Unstage all</Button></div>
                <ReviewFileList workspace={source.key} base={head ?? undefined} files={staged} selected={selectedStaged ? selected : null} onSelect={(p) => { setSelectedStaged(true); setSelected(p); }} empty="Nothing staged yet."
                  trailing={(file) => <Button size="xs" variant="ghost" disabled={!!busy} onClick={() => unstageFile(file)}>Unstage</Button>} />
              </section>
              <section aria-label="Unstaged">
                <div className="flex items-center justify-between px-2 py-1 text-dense"><h3 className="font-medium">Not staged{unstaged.length > 0 && ` · ${unstaged.length}`}</h3><Button size="xs" variant="ghost" className={cn(!unstaged.length && "invisible")} disabled={!unstaged.length || !!busy} onClick={() => void run("stage all", () => source.stagePaths!(unstaged.flatMap(pathArgs)))}>Stage all</Button></div>
                <ReviewFileList workspace={source.key} base={head ?? undefined} files={unstaged} selected={!selectedStaged ? selected : null} onSelect={(p) => { setSelectedStaged(false); setSelected(p); }} empty="Working tree is clean."
                  trailing={(file) => <Button size="xs" variant="ghost" disabled={!!busy} onClick={() => stageFile(file)}>Stage</Button>} />
              </section>
            </div> : <ReviewFileList
              workspace={source.key}
              base={head ?? undefined}
              files={files}
              selected={selected}
              onSelect={(p) => {
                const file = files.find((f) => f.path === p);
                setSelectedStaged(false);
                if (onOpenDiff && file && head) onOpenDiff(file, { base: head, head: null });
                else setSelected((s) => s === p ? null : p);
              }}
              empty="Working tree is clean."
              trailing={(f) => source.discard && writable && (
                <DiscardButton path={f.path} onClick={() => askDiscard(f)} />
              )}
            />}
          </div>
          {current && head && <div className="min-h-0 flex-1">
            <FileDiff key={current.blobHash ?? revision} source={source} path={current.path} oldPath={current.oldPath} base={selectedStaged ? head : index ?? head} head={selectedStaged ? index : null} revision={tick} onDiscard={source.discard && writable ? () => askDiscard(current) : undefined}
              onOpenFile={current.status !== "deleted" ? openFileAction?.(current.path) : undefined}
              reviewTabId={reviewTabId}
              onSendImageAnnotationsToChat={onSendImageAnnotationsToChat}
              staging={source.applyHunk ? { staged: selectedStaged, disabled: !!busy, onHunk: applyHunk } : undefined} />
          </div>}
        </>
      )}

      {sub === "history" && (
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin px-1.5 py-1">
          {historyError && (
            <div role="alert" className="mx-1.5 my-2 text-dense text-destructive">Couldn’t read the history. {historyError} <Button size="xs" variant="outline" onClick={refresh}>Retry</Button></div>
          )}
          {commits === null ? (
            <div role="status" className="tx-late flex items-center gap-1.5 px-2 py-4 text-support text-faint"><ProcessingMark tone="current" decorative className="size-3" /> Loading history…</div>
          ) : commits.length === 0 && !historyError ? (
            <div className="px-2 py-4 text-support text-muted-foreground">No commits yet.</div>
          ) : null}
          {(commits ?? []).map((c) => (
            <CommitRow key={c.sha} source={source} commit={c} onReview={onReviewCommit} reviewTabId={reviewTabId} onSendImageAnnotationsToChat={onSendImageAnnotationsToChat} open={openCommit === c.sha} onToggle={() => setOpenCommit((o) => (o === c.sha ? null : c.sha))} />
          ))}
        </div>
      )}
    </div>
  );
}

function CommitRow({ source, commit, open, onToggle, onReview, reviewTabId, onSendImageAnnotationsToChat }: { source: GitSource; commit: CommitInfo; open: boolean; onToggle: () => void; onReview?: (sha: string) => void; reviewTabId?: string | null; onSendImageAnnotationsToChat?: (prompt: string, annotations: readonly ImageRegionAnnotation[]) => void }) {
  const { hideWhitespace } = useDiffOptions();
  const [files, setFiles] = useState<ChangedFile[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [base, setBase] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const review = useReviewComments();
  useEffect(() => { review?.refresh(); }, [files, base, review?.refresh]);
  const current = files.find((file) => file.path === selected);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      const range = await commitRange(source, commit.sha);
      const f = await source.changesBetween(range.base, range.head, hideWhitespace);
      if (!cancelled) {
        setBase(range.base);
        setError(null);
        setFiles(f);
        setSelected((previous) => f.some((file) => file.path === previous) ? previous : f[0]?.path ?? null);
      }
    })().catch((e) => { if (!cancelled) setError(source.errorMessage(e)); });
    return () => {
      cancelled = true;
    };
  }, [open, source, commit.sha, hideWhitespace, attempt]);
  return (
    <div className="mb-0.5">
      <button
        type="button"
        onClick={onToggle}
        className={cn("flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40", open ? "bg-selected" : "hover:bg-selected/50")}
      >
        <ChevronRight className={cn("mt-0.5 size-3.5 shrink-0 text-faint transition-transform", open && "rotate-90")} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-dense">{commit.subject}</div>
          <div className="truncate text-support text-faint">
            <span className="font-mono">{commit.shortSha}</span> · {commit.author} · {relativeTime(commit.date)}
          </div>
        </div>
      </button>
      {open && (
        <div className="ml-3 border-l border-hairline">
          {commit.body && <div className="px-3 py-1 text-support text-muted-foreground whitespace-pre-wrap select-text">{commit.body}</div>}
          {onReview && <Button size="xs" variant="ghost" onClick={() => onReview(commit.sha)}>Review this commit</Button>}
          <ReviewFileList workspace={source.key} base={base ?? undefined} files={files} selected={selected} onSelect={setSelected} empty="No files." />
          {error && <p role="alert" className="p-2 text-dense text-destructive">Couldn’t read this commit. {error} <Button size="xs" variant="outline" onClick={() => { setError(null); setAttempt((n) => n + 1); }}>Retry</Button></p>}
          {current && base && <div className="h-96 border-t border-hairline">
            <FileDiff source={source} path={current.path} oldPath={current.oldPath} base={base} head={commit.tree} imageLabel={`${current.path}@${commit.shortSha}`} reviewTabId={reviewTabId} onSendImageAnnotationsToChat={onSendImageAnnotationsToChat} />
          </div>}
        </div>
      )}
    </div>
  );
}
