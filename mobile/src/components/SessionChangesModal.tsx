import { useCallback, useEffect, useMemo, useState } from "react";
import { Modal, Pressable, ScrollView, Share, StyleSheet, Text, View, useColorScheme } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  Check,
  ChevronLeft,
  ChevronsUpDown,
  FileCode2,
  Folder,
  GitBranch,
  GitCommitHorizontal,
  Image as ImageIcon,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  X,
} from "lucide-react-native";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { readRemoteFile, type RemoteDirEntry } from "@terminalx/portable/workspaceFiles";
import {
  RemoteGit,
  type GitAuthor,
  type RemoteChangedFile,
  type RemoteCommit,
  type RemoteStatusFile,
} from "@terminalx/portable/workspaceGit";
import { statWithLargeFileGuard, type FileSizeAssessment } from "../data/fs-search";
import type { DeviceScope, HostApi } from "../data/host-api";
import { useDiffReview, useWorktreeFileMutations } from "../data/use-diff-review";
import { formatResolveConflictsPrompt, usePrSync } from "../data/use-pr-sync";
import { DEFAULT_LOG_LIMIT, useRepoChanges } from "../data/use-repo-changes";
import {
  formatWorkspaceRpcError,
  hostWorkspaceRpcClient,
  type HostRequestTransport,
} from "../data/workspace-rpc";
import { useTheme } from "../ui/theme";
import { CodeView, MONO_FONT, detectLanguageFromPath, tokenizeCodeLine, type CodeRow } from "./CodeView";
import { CommitLogView, BranchSummaryCard } from "./CommitLogView";
import { CommitSheet, type StagedFileSummary } from "./CommitSheet";
import { DiffViewer, diffTones, loadWorkspaceDirectory, loadWorkspaceFileRows } from "./DiffViewer";
import { FileSearchPanel } from "./FileSearchPanel";
import { isImagePath } from "./ImageDiffView";
import { ConflictBanner } from "./pr/ConflictBanner";
import { PrTab } from "./pr/PrTab";
import { ReviewBatchBar } from "./review/ReviewBatchBar";
import { ReviewedFilesHeader } from "./review/ReviewedFilesHeader";
import { WorktreeFileActionsSheet } from "./review/WorktreeFileActionsSheet";

export { hostWorkspaceRpcClient, type HostRequestTransport };

export type SessionChangesTab = "changes" | "files" | "pr";
type ChangesScopeSegment = "working" | "branch" | "commits";

export interface SessionChangesModalProps {
  visible: boolean;
  title?: string;
  client: WorkspaceRpcClient | null;
  worktree?: string;
  initialTab?: SessionChangesTab;
  /** Paired device scope (`"driver"` | `"viewer"` | `"session"`). Cloud workspaces omit this (read-only). */
  deviceScope?: DeviceScope | null;
  /** Explicit override for Driver write capabilities (defaults to `deviceScope === "driver"`). */
  canDrive?: boolean;
  /** Optional transport getter for oversized payload error messages. */
  transport?: () => "direct" | "relay" | null;
  /** Optional default Git author for local commits. */
  defaultAuthor?: GitAuthor | null;
  /** Optional paired-machine HostApi enabling PRO-634 PR/Git sync & PRO-635 review/FS writes. */
  hostApi?: HostApi | null;
  /** Session ID on the paired host (required for PRO-634 & PRO-635 RPCs). */
  sessionId?: string | null;
  /** Optional active agent tab ID for one-tap agent prompts and `review.submitToAgent`. */
  activeTabId?: string | null;
  /** Optional handler invoked when sending prompts to the active agent. */
  onSendToAgent?: (prompt: string) => void | Promise<void>;
  onClose(): void;
}

function tint(color: string | undefined, alphaHex: string): string | undefined {
  if (!color) return undefined;
  return /^#[0-9a-fA-F]{6}$/.test(color) ? `${color}${alphaHex}` : color;
}

function splitPath(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { name: filePath, dir: "" };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx + 1) };
}

function formatRepoLabel(repo: string): string {
  if (!repo || repo === ".") return "root";
  return repo.endsWith("/") ? repo : `${repo}/`;
}

function statusBadgeInfo(
  code: string,
  palette: ReturnType<typeof useTheme>["palette"],
): { letter: string; color: string; bg: string | undefined } {
  const upper = code.toUpperCase();
  if (upper === "A" || upper === "?") {
    return { letter: upper === "?" ? "U" : "A", color: palette.success, bg: tint(palette.success, "26") };
  }
  if (upper === "D") {
    return { letter: "D", color: palette.danger, bg: tint(palette.danger, "26") };
  }
  if (upper === "R") {
    return { letter: "R", color: palette.accent, bg: tint(palette.accent, "26") };
  }
  if (upper === "U") {
    return { letter: "!", color: palette.warning, bg: tint(palette.warning, "26") };
  }
  return { letter: "M", color: palette.info, bg: tint(palette.info, "26") };
}

function changedStatusCode(status: RemoteChangedFile["status"]): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    default:
      return "M";
  }
}

function isStatUnsupportedError(error: unknown): boolean {
  if (error instanceof WorkspaceRpcError) {
    return error.code === "method_not_found" || error.code === "capability_not_granted";
  }
  if (error instanceof Error) {
    return /unexpected fs\.stat|method_not_found|unknown method/i.test(error.message);
  }
  return false;
}

/**
 * Modal sheet presenting live git diffs (`DiffViewer` + `ImageDiffView`),
 * multi-repo switching, diff scopes (`Working changes`, `Branch vs base`, `Commits`),
 * Driver-only staging & local commit sheet (`CommitSheet`), and workspace files
 * (`FileSearchPanel` + `fs.stat` >512 KB large-file warning + `CodeView`).
 */
export function SessionChangesModal({
  visible,
  title,
  client,
  worktree,
  initialTab = "changes",
  deviceScope,
  canDrive,
  transport,
  defaultAuthor,
  hostApi,
  sessionId,
  activeTabId,
  onSendToAgent,
  onClose,
}: SessionChangesModalProps) {
  if (!visible) return null;
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <SessionChangesSurface
        title={title}
        client={client}
        worktree={worktree}
        initialTab={initialTab}
        deviceScope={deviceScope}
        canDrive={canDrive}
        transport={transport}
        defaultAuthor={defaultAuthor}
        hostApi={hostApi}
        sessionId={sessionId}
        activeTabId={activeTabId}
        onSendToAgent={onSendToAgent}
        onClose={onClose}
      />
    </Modal>
  );
}

function SessionChangesSurface({
  title,
  client,
  worktree,
  initialTab,
  deviceScope,
  canDrive,
  transport,
  defaultAuthor,
  hostApi = null,
  sessionId = null,
  activeTabId = null,
  onSendToAgent,
  onClose,
}: Omit<SessionChangesModalProps, "visible">) {
  const { palette, name: themeName } = useTheme();
  const insets = useSafeAreaInsets();
  const scheme = typeof useColorScheme === "function" ? useColorScheme() : "dark";
  const isLight = scheme === "light" && themeName !== "Ember";
  const tones = useMemo(() => diffTones(isLight), [isLight]);

  const effectiveScope: DeviceScope =
    canDrive === true ? "driver" : canDrive === false ? "viewer" : (deviceScope ?? "viewer");

  const [tab, setTab] = useState<SessionChangesTab>(initialTab ?? "changes");
  const [segment, setSegment] = useState<ChangesScopeSegment>("working");
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const [selectedBaseBranch, setSelectedBaseBranch] = useState<string | null>(null);
  const [includeUncommitted, setIncludeUncommitted] = useState(true);
  const [inspectedPath, setInspectedPath] = useState<string | null>(null);
  const [inspectedCommit, setInspectedCommit] = useState<RemoteCommit | null>(null);
  const [commitSheetOpen, setCommitSheetOpen] = useState(false);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [loadingMoreCommits, setLoadingMoreCommits] = useState(false);
  const [hasMoreCommits, setHasMoreCommits] = useState(false);
  const [filesReloadTick, setFilesReloadTick] = useState(0);

  // Files tab state
  const [currentDir, setCurrentDir] = useState("");
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [entries, setEntries] = useState<RemoteDirEntry[]>([]);
  const [openFile, setOpenFile] = useState<{
    path: string;
    rows: CodeRow[];
    language: string | null;
    binary: boolean;
    text: string;
    etag: string;
    mtimeMs: number | null;
  } | null>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [confirmLeaveEditor, setConfirmLeaveEditor] = useState(false);
  const [fileSheet, setFileSheet] = useState<{
    mode: "create" | "actions";
    entry?: RemoteDirEntry | null;
  } | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [pendingLargeFile, setPendingLargeFile] = useState<{
    path: string;
    assessment: FileSizeAssessment;
  } | null>(null);

  const repoChanges = useRepoChanges(client, {
    preferredRepo: worktree,
    deviceScope: effectiveScope,
    transport,
  });

  const {
    repositories,
    repo,
    setRepo,
    setDiffScope,
    status,
    partitions,
    branches,
    currentBranch,
    defaultBranch,
    branchBase,
    branchDiffSize,
    commits,
    files,
    baseTree,
    headTree,
    loading: changesLoading,
    mutating,
    error: changesError,
    capabilities,
    refresh: refreshChanges,
    loadBranches,
    loadCommits,
    stage,
    unstage,
  } = repoChanges;

  const git = useMemo(() => (client ? new RemoteGit(client, repo) : null), [client, repo]);

  const activeRepoMeta = useMemo(
    () => repositories.find((item) => item.repo === repo) ?? repositories[0] ?? null,
    [repositories, repo],
  );
  const activeBranch = status?.branch ?? currentBranch ?? activeRepoMeta?.branch ?? null;
  const effectiveBaseBranch =
    selectedBaseBranch ?? status?.defaultBranch ?? defaultBranch ?? activeRepoMeta?.defaultBranch ?? "main";

  const prSync = usePrSync(hostApi, sessionId, {
    repo,
    defaultBranch: effectiveBaseBranch,
    deviceScope: effectiveScope,
    enabled: Boolean(hostApi && sessionId),
    onMutated: refreshChanges,
  });

  const diffReview = useDiffReview(hostApi, sessionId, {
    deviceScope: effectiveScope,
    enabled: Boolean(hostApi && sessionId),
  });

  const fileMutations = useWorktreeFileMutations(hostApi, sessionId, {
    deviceScope: effectiveScope,
    onChanged: () => setFilesReloadTick((n) => n + 1),
  });

  // If the modal opened on `"pr"` but the host doesn't support `gitNetworkPr`, fall back to `"changes"`.
  useEffect(() => {
    if (tab === "pr" && !prSync.checking && !prSync.supported) {
      setTab("changes");
    }
  }, [tab, prSync.checking, prSync.supported]);
  const shortHead = useMemo(() => {
    const raw = status?.head ?? activeRepoMeta?.head ?? (baseTree !== "HEAD" ? baseTree : null);
    if (!raw) return null;
    return raw.length > 7 ? raw.slice(0, 7) : raw;
  }, [status?.head, activeRepoMeta?.head, baseTree]);

  const fileStatsByPath = useMemo(() => {
    const map = new Map<string, RemoteChangedFile>();
    for (const file of files) {
      map.set(file.path, file);
    }
    return map;
  }, [files]);

  const unstagedAll: RemoteStatusFile[] = useMemo(
    () => [...partitions.unstaged, ...partitions.untracked],
    [partitions.unstaged, partitions.untracked],
  );

  const stagedSummaryFiles: StagedFileSummary[] = useMemo(
    () =>
      partitions.staged.map((item) => {
        const stats = fileStatsByPath.get(item.path);
        return {
          path: item.path,
          additions: stats?.additions,
          deletions: stats?.deletions,
        };
      }),
    [partitions.staged, fileStatsByPath],
  );

  const stagedTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const item of stagedSummaryFiles) {
      additions += item.additions ?? 0;
      deletions += item.deletions ?? 0;
    }
    return { additions, deletions };
  }, [stagedSummaryFiles]);

  const totalWorkingCount = useMemo(() => {
    if (!status) return files.length;
    const unique = new Set<string>();
    for (const f of status.files) unique.add(f.path);
    for (const f of files) unique.add(f.path);
    return unique.size;
  }, [status, files]);

  const handleSelectRepo = useCallback(
    (nextRepo: string) => {
      setRepoPickerOpen(false);
      setBranchPickerOpen(false);
      setInspectedPath(null);
      setInspectedCommit(null);
      setSelectedBaseBranch(null);
      setRepo(nextRepo);
      if (segment === "commits") {
        setSegment("working");
        setDiffScope({ kind: "working" });
      }
    },
    [setRepo, segment, setDiffScope],
  );

  const handleSelectSegment = useCallback(
    (next: ChangesScopeSegment) => {
      setSegment(next);
      setInspectedPath(null);
      setInspectedCommit(null);
      setBranchPickerOpen(false);
      if (next === "working") {
        setDiffScope({ kind: "working" });
      } else if (next === "branch") {
        setDiffScope({ kind: "branch", base: selectedBaseBranch, uncommitted: includeUncommitted });
        void loadBranches();
      } else {
        setLoadingCommits(true);
        void loadCommits(null, DEFAULT_LOG_LIMIT)
          .then((list) => {
            setHasMoreCommits(list.length >= DEFAULT_LOG_LIMIT);
          })
          .finally(() => {
            setLoadingCommits(false);
          });
      }
    },
    [setDiffScope, selectedBaseBranch, includeUncommitted, loadBranches, loadCommits],
  );

  const handleToggleIncludeUncommitted = useCallback(() => {
    setIncludeUncommitted((prev) => {
      const next = !prev;
      if (segment === "branch") {
        setDiffScope({ kind: "branch", base: selectedBaseBranch, uncommitted: next });
      }
      return next;
    });
  }, [segment, selectedBaseBranch, setDiffScope]);

  const handleSelectBaseBranch = useCallback(
    (branchName: string) => {
      setSelectedBaseBranch(branchName);
      setBranchPickerOpen(false);
      setInspectedPath(null);
      setDiffScope({ kind: "branch", base: branchName, uncommitted: includeUncommitted });
    },
    [includeUncommitted, setDiffScope],
  );

  const handleLoadMoreCommits = useCallback(() => {
    const last = commits[commits.length - 1];
    if (!last?.parent || loadingMoreCommits) return;
    setLoadingMoreCommits(true);
    void loadCommits(last.parent, DEFAULT_LOG_LIMIT, { append: true })
      .then((list) => {
        setHasMoreCommits(list.length >= DEFAULT_LOG_LIMIT);
      })
      .finally(() => {
        setLoadingMoreCommits(false);
      });
  }, [commits, loadingMoreCommits, loadCommits]);

  const handleInspectCommit = useCallback(
    (commit: RemoteCommit, filePath?: string) => {
      setInspectedCommit(commit);
      setInspectedPath(filePath ?? null);
      setDiffScope({
        kind: "commit",
        sha: commit.sha,
        parent: commit.parent,
        tree: commit.tree,
        subject: commit.subject,
      });
    },
    [setDiffScope],
  );

  const handleRefresh = useCallback(() => {
    if (tab === "pr") {
      void prSync.refresh();
      refreshChanges();
    } else if (tab === "changes") {
      refreshChanges();
      if (diffReview.supported) void diffReview.refresh();
      if (prSync.supported) void prSync.refresh();
      if (segment === "commits" && !inspectedCommit) {
        setLoadingCommits(true);
        void loadCommits(null, DEFAULT_LOG_LIMIT)
          .then((list) => setHasMoreCommits(list.length >= DEFAULT_LOG_LIMIT))
          .finally(() => setLoadingCommits(false));
      }
    } else {
      setFilesReloadTick((n) => n + 1);
    }
  }, [tab, prSync, diffReview, refreshChanges, segment, inspectedCommit, loadCommits]);

  // Directory listing in Files tab
  useEffect(() => {
    if (tab !== "files" || openFile) return;
    if (!client) {
      setDirError("Connect to a workspace to browse files.");
      setEntries([]);
      setDirLoading(false);
      return;
    }
    let cancelled = false;
    setDirLoading(true);
    setDirError(null);
    void loadWorkspaceDirectory(client, currentDir)
      .then((listed) => {
        if (!cancelled) setEntries(listed);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setEntries([]);
          const formatted = formatWorkspaceRpcError(cause, { transport: transport?.() ?? null });
          setDirError(formatted.message || "Could not list workspace files.");
        }
      })
      .finally(() => {
        if (!cancelled) setDirLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, tab, currentDir, openFile, filesReloadTick, transport]);

  const readFileDirectly = useCallback(
    async (filePath: string, mtimeMs: number | null = null) => {
      if (!client) return;
      setFileLoading(true);
      setFileError(null);
      try {
        const { file, rows, language } = await loadWorkspaceFileRows(client, filePath);
        setPendingLargeFile(null);
        setEditorDirty(false);
        setConfirmLeaveEditor(false);
        fileMutations.clearConflict();
        fileMutations.clearError();
        setOpenFile({
          path: file.path,
          rows,
          language,
          binary: file.binary,
          text: file.text ?? "",
          etag: file.etag,
          mtimeMs,
        });
      } catch (cause: unknown) {
        const formatted = formatWorkspaceRpcError(cause, { transport: transport?.() ?? null });
        setFileError(formatted.message || "Could not read file.");
      } finally {
        setFileLoading(false);
      }
    },
    [client, transport, fileMutations],
  );

  const openWorkspaceFileWithGuard = useCallback(
    async (filePath: string) => {
      if (!client) return;
      setFileError(null);
      setPendingLargeFile(null);
      let mtimeMs: number | null = null;
      try {
        const assessment = await statWithLargeFileGuard(client, filePath);
        mtimeMs = assessment.stat.modifiedMs ?? null;
        if (assessment.isLarge || assessment.exceedsLimit) {
          setPendingLargeFile({ path: filePath, assessment });
          return;
        }
      } catch (cause: unknown) {
        // Older hosts or minimal mocks without `fs.stat` fall through to `fs.read`.
        if (!isStatUnsupportedError(cause)) {
          const formatted = formatWorkspaceRpcError(cause, { transport: transport?.() ?? null });
          setFileError(formatted.message || "Could not inspect file metadata.");
          return;
        }
      }
      await readFileDirectly(filePath, mtimeMs);
    },
    [client, readFileDirectly, transport],
  );

  const handleOpenEntry = useCallback(
    (entry: RemoteDirEntry) => {
      if (entry.kind === "directory") {
        setCurrentDir(entry.path);
        setFileError(null);
        setPendingLargeFile(null);
        return;
      }
      void openWorkspaceFileWithGuard(entry.path);
    },
    [openWorkspaceFileWithGuard],
  );

  const navigateUp = useCallback(() => {
    if (!currentDir) return;
    const parts = currentDir.split("/").filter(Boolean);
    parts.pop();
    setCurrentDir(parts.join("/"));
    setPendingLargeFile(null);
  }, [currentDir]);

  // Build changed-file list suitable for DiffViewer when inspecting a status file
  const diffFilesForViewer = useMemo<RemoteChangedFile[]>(() => {
    if (files.length > 0) return files;
    if (!status) return [];
    return status.files.map((item) => ({
      path: item.path,
      status:
        item.index === "A" || item.index === "?"
          ? "added"
          : item.index === "D" || item.worktree === "D"
            ? "deleted"
            : item.index === "R"
              ? "renamed"
              : "modified",
      additions: 0,
      deletions: 0,
    }));
  }, [files, status]);

  const inspectedIsStaged = useMemo(
    () => (inspectedPath ? partitions.staged.some((f) => f.path === inspectedPath) : false),
    [inspectedPath, partitions.staged],
  );
  const inspectedIsUnstaged = useMemo(
    () => (inspectedPath ? unstagedAll.some((f) => f.path === inspectedPath) : false),
    [inspectedPath, unstagedAll],
  );

  const showStagingOverview =
    segment === "working" && status !== null && !inspectedPath;

  const branchTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of files) {
      additions += f.additions;
      deletions += f.deletions;
    }
    return { additions, deletions };
  }, [files]);

  // PRO-635: Reviewed-files progress & filtering
  const allChangePaths = useMemo(() => {
    const seen = new Set<string>();
    if (segment === "working" && status) {
      for (const f of partitions.conflicted) seen.add(f.path);
      for (const f of partitions.staged) seen.add(f.path);
      for (const f of unstagedAll) seen.add(f.path);
    } else {
      for (const f of files) seen.add(f.path);
    }
    return [...seen];
  }, [segment, status, partitions.conflicted, partitions.staged, unstagedAll, files]);

  const reviewedProgress = useMemo(
    () => diffReview.reviewedProgress(allChangePaths),
    [diffReview, allChangePaths],
  );
  const reviewedPaths = reviewedProgress.reviewedPaths;

  const visibleConflicted = useMemo(
    () => (diffReview.supported ? diffReview.filterFiles(partitions.conflicted) : partitions.conflicted),
    [diffReview, partitions.conflicted],
  );
  const visibleStaged = useMemo(
    () => (diffReview.supported ? diffReview.filterFiles(partitions.staged) : partitions.staged),
    [diffReview, partitions.staged],
  );
  const visibleUnstaged = useMemo(
    () => (diffReview.supported ? diffReview.filterFiles(unstagedAll) : unstagedAll),
    [diffReview, unstagedAll],
  );
  const visibleBranchFiles = useMemo(
    () => (diffReview.supported ? diffReview.filterFiles(files) : files),
    [diffReview, files],
  );
  const visibleDiffFiles = useMemo(
    () => (diffReview.supported ? diffReview.filterFiles(diffFilesForViewer) : diffFilesForViewer),
    [diffReview, diffFilesForViewer],
  );

  const pendingCommentFileCount = useMemo(() => {
    const paths = new Set<string>();
    for (const c of diffReview.comments) {
      if (!c.sent) paths.add(c.path);
    }
    return paths.size;
  }, [diffReview.comments]);

  const handleResolveConflictsWithAgent = useCallback(async () => {
    if (!prSync.conflicts) return;
    if (onSendToAgent) {
      const prompt = formatResolveConflictsPrompt({
        conflicts: prSync.conflicts,
        branch: prSync.info?.branch ?? activeBranch,
      });
      await onSendToAgent(prompt);
      return;
    }
    if (activeTabId) {
      await prSync.askAgentToResolveConflicts(activeTabId);
    }
  }, [prSync, activeBranch, onSendToAgent, activeTabId]);

  const handleSubmitReviewCommentsToAgent = useCallback(async () => {
    if (activeTabId) {
      await diffReview.submitToAgent(activeTabId);
      return;
    }
    if (onSendToAgent) {
      const pending = diffReview.comments.filter((c) => !c.sent);
      if (pending.length === 0) return;
      const lines = [
        `Please address the following ${pending.length} inline diff review ${pending.length === 1 ? "comment" : "comments"}:`,
        ...pending.map((c, idx) => `${idx + 1}. \`${c.path}:${c.startLine}\` (${c.side}): ${c.note}`),
      ];
      await onSendToAgent(lines.join("\n"));
    }
  }, [activeTabId, diffReview, onSendToAgent]);

  const buildRowsFromText = useCallback((filePath: string, text: string): CodeRow[] => {
    const language = detectLanguageFromPath(filePath);
    const normalized = text.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.map((lineText, index) => ({
      id: `${filePath}:${index + 1}`,
      number: index + 1,
      text: lineText,
      tokens: tokenizeCodeLine(lineText, language),
    }));
  }, []);

  const handleSaveOpenFile = useCallback(
    async (nextText: string): Promise<boolean> => {
      if (!openFile) return false;
      const res = await fileMutations.writeFile({
        path: openFile.path,
        text: nextText,
        expectedEtag: openFile.etag || undefined,
        expectedMtimeMs: openFile.mtimeMs ?? undefined,
      });
      if (!res.ok) return false;
      setEditorDirty(false);
      setOpenFile((prev) =>
        prev
          ? {
              ...prev,
              text: nextText,
              rows: buildRowsFromText(prev.path, nextText),
              etag: res.value.etag,
              mtimeMs: res.value.mtimeMs,
            }
          : null,
      );
      return true;
    },
    [openFile, fileMutations, buildRowsFromText],
  );

  const handleOverwriteOpenFile = useCallback(
    async (nextText: string): Promise<boolean> => {
      if (!openFile) return false;
      const res = await fileMutations.overwriteFile(openFile.path, nextText);
      if (!res.ok) return false;
      setEditorDirty(false);
      fileMutations.clearConflict();
      setOpenFile((prev) =>
        prev
          ? {
              ...prev,
              text: nextText,
              rows: buildRowsFromText(prev.path, nextText),
              etag: res.value.etag,
              mtimeMs: res.value.mtimeMs,
            }
          : null,
      );
      return true;
    },
    [openFile, fileMutations, buildRowsFromText],
  );

  const handleShareEntry = useCallback(
    async (entry: RemoteDirEntry) => {
      if (typeof Share?.share !== "function") return;
      if (client && entry.kind === "file") {
        try {
          const loaded = await readRemoteFile(client, entry.path);
          await Share.share({ title: entry.name, message: loaded.text ?? entry.path });
          return;
        } catch {
          // Fall back to sharing the path if read fails.
        }
      }
      await Share.share({ title: entry.name, message: entry.path });
    },
    [client],
  );

  return (
    <View
      style={[
        styles.container,
        { backgroundColor: palette.page, paddingTop: insets.top + 8, paddingBottom: insets.bottom },
      ]}
    >
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <View style={styles.headerTitles}>
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { color: palette.ink }]}>
            {title ? `Changes · ${title}` : "Changes / Files"}
          </Text>
        </View>
        <View style={styles.headerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Refresh changes"
            onPress={handleRefresh}
            style={[styles.iconButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <RefreshCw size={16} color={palette.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close changes"
            onPress={onClose}
            style={[styles.iconButton, { backgroundColor: palette.raised, borderColor: palette.border }]}
          >
            <X size={16} color={palette.ink} />
          </Pressable>
        </View>
      </View>

      <View style={[styles.tabBar, { borderBottomColor: palette.border, backgroundColor: palette.card }]}>
        <View style={styles.tabGroup}>
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="Changes"
            accessibilityState={{ selected: tab === "changes" }}
            onPress={() => setTab("changes")}
            style={[
              styles.tabPill,
              tab === "changes"
                ? { backgroundColor: palette.selected, borderColor: palette.border }
                : undefined,
            ]}
          >
            <Text style={[styles.tabText, { color: tab === "changes" ? palette.ink : palette.muted }]}>
              Changes{totalWorkingCount > 0 ? ` (${totalWorkingCount})` : ""}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="tab"
            accessibilityLabel="Files"
            accessibilityState={{ selected: tab === "files" }}
            onPress={() => setTab("files")}
            style={[
              styles.tabPill,
              tab === "files"
                ? { backgroundColor: palette.selected, borderColor: palette.border }
                : undefined,
            ]}
          >
            <Text style={[styles.tabText, { color: tab === "files" ? palette.ink : palette.muted }]}>
              Files
            </Text>
          </Pressable>
          {prSync.supported ? (
            <Pressable
              accessibilityRole="tab"
              accessibilityLabel="Branch / PR"
              accessibilityState={{ selected: tab === "pr" }}
              onPress={() => setTab("pr")}
              style={[
                styles.tabPill,
                tab === "pr"
                  ? { backgroundColor: palette.selected, borderColor: palette.border }
                  : undefined,
              ]}
            >
              <Text style={[styles.tabText, { color: tab === "pr" ? palette.ink : palette.muted }]}>
                Branch / PR{prSync.pr ? ` #${prSync.pr.number}` : ""}
              </Text>
            </Pressable>
          ) : null}
        </View>
        {shortHead ? (
          <View style={[styles.headPill, { backgroundColor: palette.raised }]}>
            <Text style={[styles.headPillText, { color: palette.muted }]}>HEAD {shortHead}</Text>
          </View>
        ) : null}
      </View>

      {prSync.supported && prSync.hasConflicts && prSync.conflicts ? (
        <ConflictBanner
          conflicts={prSync.conflicts}
          canDrive={prSync.canMutate}
          busy={prSync.busy}
          onAbortMerge={async () => {
            await prSync.abortMerge();
            refreshChanges();
          }}
          onResolveWithAgent={
            prSync.canMutate && (onSendToAgent || activeTabId)
              ? handleResolveConflictsWithAgent
              : undefined
          }
        />
      ) : null}

      {tab === "pr" && prSync.supported ? (
        <PrTab
          hostApi={hostApi}
          sessionId={sessionId}
          activeTabId={activeTabId}
          prSync={prSync}
          branch={activeBranch}
          defaultBranch={effectiveBaseBranch}
          ahead={status?.ahead ?? 0}
          behind={status?.behind ?? 0}
          dirty={status?.dirty ?? false}
          branches={branches}
          onSendToAgent={onSendToAgent}
          onGitMutated={refreshChanges}
        />
      ) : tab === "changes" ? (
        <View style={styles.body}>
          {/* Multi-repo switcher (only shown when repositories.length > 1) + Diff Scope selector */}
          <View style={[styles.scopeHeader, { borderBottomColor: palette.border, backgroundColor: palette.page }]}>
            {repositories.length > 1 ? (
              <View style={styles.repoPickerWrap}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Switch repository, current ${formatRepoLabel(repo)}`}
                  accessibilityState={{ expanded: repoPickerOpen }}
                  onPress={() => setRepoPickerOpen((open) => !open)}
                  style={[styles.repoPill, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  <GitBranch size={15} color={palette.accent} />
                  <View style={styles.repoPillText}>
                    <View style={styles.repoPillTop}>
                      <Text numberOfLines={1} style={[styles.repoName, { color: palette.ink }]}>
                        {formatRepoLabel(repo)}
                      </Text>
                      <View style={[styles.repoCountBadge, { backgroundColor: palette.raised }]}>
                        <Text style={[styles.repoCountText, { color: palette.muted }]}>
                          {repositories.length} repos
                        </Text>
                      </View>
                    </View>
                    <Text numberOfLines={1} style={[styles.repoBranchSub, { color: palette.muted }]}>
                      {activeBranch || "detached HEAD"}
                      {effectiveBaseBranch ? ` · base ${effectiveBaseBranch}` : ""}
                    </Text>
                  </View>
                  <ChevronsUpDown size={15} color={palette.faint} />
                </Pressable>

                {repoPickerOpen ? (
                  <View
                    accessibilityLabel="Repository list"
                    style={[styles.dropdownCard, { backgroundColor: palette.card, borderColor: palette.border }]}
                  >
                    {repositories.map((item, idx) => {
                      const selected = item.repo === repo;
                      return (
                        <Pressable
                          key={item.repo}
                          accessibilityRole="button"
                          accessibilityLabel={`Select repository ${formatRepoLabel(item.repo)}`}
                          accessibilityState={{ selected }}
                          onPress={() => handleSelectRepo(item.repo)}
                          style={[
                            styles.dropdownRow,
                            selected ? { backgroundColor: palette.selected } : undefined,
                            idx < repositories.length - 1
                              ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                              : undefined,
                          ]}
                        >
                          <View style={styles.dropdownMeta}>
                            <Text numberOfLines={1} style={[styles.dropdownTitle, { color: palette.ink }]}>
                              {formatRepoLabel(item.repo)}
                            </Text>
                            <Text numberOfLines={1} style={[styles.dropdownSub, { color: palette.muted }]}>
                              {item.branch || "HEAD"}
                            </Text>
                          </View>
                          {selected ? <Check size={15} color={palette.accent} /> : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}

            <View
              accessibilityRole="tablist"
              style={[styles.scopeBar, { backgroundColor: palette.card, borderColor: palette.border }]}
            >
              {(
                [
                  { id: "working", label: "Working changes" },
                  { id: "branch", label: "Branch vs base" },
                  { id: "commits", label: "Commits" },
                ] as const
              ).map((option) => {
                const selected = segment === option.id;
                return (
                  <Pressable
                    key={option.id}
                    accessibilityRole="tab"
                    accessibilityLabel={option.label}
                    accessibilityState={{ selected }}
                    onPress={() => handleSelectSegment(option.id)}
                    style={[
                      styles.scopeSegment,
                      selected
                        ? { backgroundColor: palette.selected, borderColor: palette.border }
                        : undefined,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.scopeText, { color: selected ? palette.ink : palette.muted }]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {diffReview.supported && segment !== "commits" && !inspectedCommit && allChangePaths.length > 0 ? (
            <ReviewedFilesHeader
              progress={reviewedProgress}
              hideReviewed={diffReview.hideReviewed}
              onToggleHideReviewed={() => diffReview.setHideReviewed(!diffReview.hideReviewed)}
            />
          ) : null}

          {/* Main Changes content */}
          {!client ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>
                Connect to a workspace to inspect changes.
              </Text>
            </View>
          ) : segment === "commits" && !inspectedCommit ? (
            <CommitLogView
              commits={commits}
              loading={loadingCommits}
              repo={repo}
              baseName={effectiveBaseBranch}
              currentBranch={activeBranch}
              branchBase={branchBase}
              branchDiffSize={branchDiffSize}
              git={git}
              transport={transport}
              canLoadMore={hasMoreCommits}
              loadingMore={loadingMoreCommits}
              onLoadMore={handleLoadMoreCommits}
              onInspectCommit={handleInspectCommit}
            />
          ) : changesLoading ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>Loading changes…</Text>
            </View>
          ) : changesError ? (
            <View style={styles.stateBox}>
              <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
                {changesError}
              </Text>
            </View>
          ) : inspectedCommit ? (
            <View style={styles.body}>
              <View style={[styles.subBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Back to commits"
                  onPress={() => {
                    setInspectedCommit(null);
                    setInspectedPath(null);
                  }}
                  style={styles.backRow}
                >
                  <ChevronLeft size={16} color={palette.ink} />
                  <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.ink }]}>
                    {inspectedCommit.shortSha} · {inspectedCommit.subject}
                  </Text>
                </Pressable>
              </View>
              {files.length === 0 ? (
                <View style={styles.stateBox}>
                  <Text style={[styles.stateText, { color: palette.muted }]}>
                    No file changes in this commit.
                  </Text>
                </View>
              ) : (
                <DiffViewer
                  files={files}
                  selectedPath={inspectedPath ?? undefined}
                  git={git ?? undefined}
                  baseRef={baseTree}
                  headRef={headTree}
                  transport={transport}
                />
              )}
            </View>
          ) : inspectedPath ? (
            <View style={styles.body}>
              <View style={[styles.subBarRow, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Back to changes"
                  onPress={() => setInspectedPath(null)}
                  style={styles.backRow}
                >
                  <ChevronLeft size={16} color={palette.ink} />
                  <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.ink }]}>
                    {inspectedPath}
                  </Text>
                </Pressable>
                {segment === "working" && capabilities.canStage && inspectedIsUnstaged ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Stage ${inspectedPath}`}
                    disabled={mutating}
                    onPress={() => void stage([inspectedPath])}
                    style={[styles.inlineActionBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                  >
                    <Plus size={14} color={palette.accent} />
                    <Text style={[styles.inlineActionText, { color: palette.ink }]}>Stage</Text>
                  </Pressable>
                ) : segment === "working" && capabilities.canUnstage && inspectedIsStaged ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Unstage ${inspectedPath}`}
                    disabled={mutating}
                    onPress={() => void unstage([inspectedPath])}
                    style={[styles.inlineActionBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                  >
                    <Minus size={14} color={palette.muted} />
                    <Text style={[styles.inlineActionText, { color: palette.ink }]}>Unstage</Text>
                  </Pressable>
                ) : null}
              </View>
              <DiffViewer
                files={visibleDiffFiles.length > 0 ? visibleDiffFiles : diffFilesForViewer}
                selectedPath={inspectedPath}
                git={git ?? undefined}
                baseRef={baseTree}
                headRef={headTree}
                transport={transport}
                commentsByPath={diffReview.supported ? diffReview.commentsByPath : undefined}
                canComment={diffReview.canMutate}
                reviewBusy={diffReview.busy}
                onAddComment={async (p) => (await diffReview.addComment(p)).ok}
                onUpdateComment={async (id, rev, note) => (await diffReview.updateComment(id, rev, note)).ok}
                onDeleteComment={async (id, rev) => (await diffReview.deleteComment(id, rev)).ok}
                reviewedPaths={diffReview.supported ? reviewedPaths : undefined}
                canToggleReviewed={diffReview.canMutate}
                onToggleReviewed={(filePath, rev) => void diffReview.setFileReviewed(filePath, rev)}
              />
            </View>
          ) : segment === "branch" ? (
            <ScrollView
              accessibilityLabel="Branch changes"
              contentContainerStyle={styles.listContent}
              style={styles.body}
            >
              <BranchSummaryCard
                baseName={effectiveBaseBranch}
                currentBranch={activeBranch}
                branchBase={branchBase}
                branchDiffSize={branchDiffSize}
                aheadCount={status?.aheadOfBase ?? null}
                fileCount={files.length}
                additions={branchTotals.additions}
                deletions={branchTotals.deletions}
              />

              <View style={styles.branchControlsRow}>
                {branches.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Base branch ${effectiveBaseBranch}`}
                    onPress={() => setBranchPickerOpen((o) => !o)}
                    style={[styles.filterPill, { backgroundColor: palette.card, borderColor: palette.border }]}
                  >
                    <GitBranch size={13} color={palette.accent} />
                    <Text style={[styles.filterPillText, { color: palette.ink }]}>
                      Base: {effectiveBaseBranch}
                    </Text>
                    <ChevronsUpDown size={13} color={palette.faint} />
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Include uncommitted changes"
                  accessibilityState={{ selected: includeUncommitted }}
                  onPress={handleToggleIncludeUncommitted}
                  style={[
                    styles.filterPill,
                    {
                      backgroundColor: includeUncommitted ? palette.selected : palette.card,
                      borderColor: includeUncommitted ? palette.accent : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.filterPillText,
                      { color: includeUncommitted ? palette.ink : palette.muted },
                    ]}
                  >
                    {includeUncommitted ? "✓ Include uncommitted" : "Include uncommitted"}
                  </Text>
                </Pressable>
              </View>

              {branchPickerOpen && branches.length > 1 ? (
                <View
                  accessibilityLabel="Base branch list"
                  style={[styles.dropdownCard, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  {branches.map((br, idx) => {
                    const selected = br.name === effectiveBaseBranch;
                    return (
                      <Pressable
                        key={`${br.remote ? "r:" : "l:"}${br.name}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Compare against ${br.name}`}
                        onPress={() => handleSelectBaseBranch(br.name)}
                        style={[
                          styles.dropdownRow,
                          selected ? { backgroundColor: palette.selected } : undefined,
                          idx < branches.length - 1
                            ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                            : undefined,
                        ]}
                      >
                        <Text numberOfLines={1} style={[styles.dropdownTitle, { color: palette.ink }]}>
                          {br.name}
                        </Text>
                        {selected ? <Check size={15} color={palette.accent} /> : null}
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {visibleBranchFiles.length === 0 ? (
                <View style={styles.stateBox}>
                  <Text style={[styles.stateText, { color: palette.muted }]}>
                    {files.length > 0 && diffReview.hideReviewed
                      ? "All changed files are marked reviewed."
                      : `No changes compared to ${effectiveBaseBranch}.`}
                  </Text>
                </View>
              ) : (
                <View style={[styles.sectionCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
                  {visibleBranchFiles.map((file, idx) => {
                    const { name, dir } = splitPath(file.path);
                    const badge = statusBadgeInfo(changedStatusCode(file.status), palette);
                    const isImg = isImagePath(file.path);
                    const isReviewed = diffReview.supported && reviewedPaths.has(file.path);
                    return (
                      <View
                        key={file.path}
                        style={[
                          styles.fileRow,
                          idx < visibleBranchFiles.length - 1
                            ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                            : undefined,
                        ]}
                      >
                        {diffReview.supported ? (
                          <Pressable
                            accessibilityRole="checkbox"
                            accessibilityLabel={`Toggle reviewed for ${file.path}`}
                            accessibilityState={{ checked: isReviewed, disabled: !diffReview.canMutate }}
                            disabled={!diffReview.canMutate}
                            onPress={() => void diffReview.setFileReviewed(file.path, !isReviewed)}
                            style={[
                              styles.reviewedCheckBtn,
                              {
                                backgroundColor: isReviewed ? palette.success : "transparent",
                                borderColor: isReviewed ? palette.success : palette.border,
                              },
                            ]}
                          >
                            {isReviewed ? <Check size={11} color="#ffffff" /> : null}
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Inspect diff for ${file.path}`}
                          onPress={() => setInspectedPath(file.path)}
                          style={styles.fileRowMain}
                        >
                          <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                            <Text style={[styles.statusBadgeText, { color: badge.color }]}>
                              {badge.letter}
                            </Text>
                          </View>
                          <View style={styles.fileRowMeta}>
                            <View style={styles.fileNameLine}>
                              {isImg ? <ImageIcon size={13} color={palette.warning} /> : null}
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.fileRowName,
                                  { color: palette.ink },
                                  isReviewed ? styles.reviewedRowText : undefined,
                                ]}
                              >
                                {name}
                              </Text>
                            </View>
                            {dir ? (
                              <Text numberOfLines={1} style={[styles.fileRowDir, { color: palette.faint }]}>
                                {dir}
                              </Text>
                            ) : null}
                          </View>
                          <View style={styles.fileRowStats}>
                            {isImg ? (
                              <View style={[styles.imgChip, { backgroundColor: tint(palette.warning, "26") }]}>
                                <Text style={[styles.imgChipText, { color: palette.warning }]}>IMG</Text>
                              </View>
                            ) : (
                              <>
                                <Text style={[styles.statPill, { backgroundColor: tones.add.row, color: tones.add.fg }]}>
                                  +{file.additions}
                                </Text>
                                <Text style={[styles.statPill, { backgroundColor: tones.del.row, color: tones.del.fg }]}>
                                  -{file.deletions}
                                </Text>
                              </>
                            )}
                          </View>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              )}
            </ScrollView>
          ) : showStagingOverview ? (
            totalWorkingCount === 0 ? (
              <View style={styles.stateBox}>
                <Text style={[styles.stateText, { color: palette.muted }]}>No uncommitted changes.</Text>
              </View>
            ) : (
              <View style={styles.body}>
                <ScrollView
                  accessibilityLabel="Working changes"
                  contentContainerStyle={[
                    styles.listContent,
                    capabilities.canCommit ? styles.listContentWithCommitBar : undefined,
                  ]}
                  style={styles.body}
                >
                  {visibleConflicted.length > 0 ? (
                    <StatusFileSection
                      title="Conflicted"
                      count={visibleConflicted.length}
                      countTone={{ bg: tint(palette.danger, "26"), fg: palette.danger }}
                      files={visibleConflicted}
                      kind="conflicted"
                      fileStatsByPath={fileStatsByPath}
                      canMutate={false}
                      mutating={mutating}
                      tones={tones}
                      reviewedPaths={diffReview.supported ? reviewedPaths : undefined}
                      canToggleReviewed={diffReview.canMutate}
                      onToggleReviewed={(p, rev) => void diffReview.setFileReviewed(p, rev)}
                      onOpenFile={setInspectedPath}
                    />
                  ) : null}

                  {visibleStaged.length > 0 ? (
                    <StatusFileSection
                      title="Staged changes"
                      count={visibleStaged.length}
                      countTone={{ bg: tint(palette.success, "26"), fg: palette.success }}
                      actionLabel={capabilities.canUnstage ? "Unstage all" : undefined}
                      actionColor={palette.muted}
                      onAction={
                        capabilities.canUnstage
                          ? () => void unstage(partitions.staged.map((f) => f.path))
                          : undefined
                      }
                      files={visibleStaged}
                      kind="staged"
                      fileStatsByPath={fileStatsByPath}
                      canMutate={capabilities.canUnstage}
                      mutating={mutating}
                      tones={tones}
                      reviewedPaths={diffReview.supported ? reviewedPaths : undefined}
                      canToggleReviewed={diffReview.canMutate}
                      onToggleReviewed={(p, rev) => void diffReview.setFileReviewed(p, rev)}
                      onToggleFile={(filePath) => void unstage([filePath])}
                      onOpenFile={setInspectedPath}
                    />
                  ) : null}

                  {visibleUnstaged.length > 0 ? (
                    <StatusFileSection
                      title="Unstaged changes"
                      count={visibleUnstaged.length}
                      countTone={{ bg: palette.raised, fg: palette.muted }}
                      actionLabel={capabilities.canStage ? "Stage all" : undefined}
                      actionColor={palette.accent}
                      onAction={
                        capabilities.canStage
                          ? () => void stage(unstagedAll.map((f) => f.path))
                          : undefined
                      }
                      files={visibleUnstaged}
                      kind="unstaged"
                      fileStatsByPath={fileStatsByPath}
                      canMutate={capabilities.canStage}
                      mutating={mutating}
                      tones={tones}
                      reviewedPaths={diffReview.supported ? reviewedPaths : undefined}
                      canToggleReviewed={diffReview.canMutate}
                      onToggleReviewed={(p, rev) => void diffReview.setFileReviewed(p, rev)}
                      onToggleFile={(filePath) => void stage([filePath])}
                      onOpenFile={setInspectedPath}
                    />
                  ) : null}

                  {diffReview.supported &&
                  diffReview.hideReviewed &&
                  visibleConflicted.length === 0 &&
                  visibleStaged.length === 0 &&
                  visibleUnstaged.length === 0 ? (
                    <View style={styles.stateBox}>
                      <Text style={[styles.stateText, { color: palette.muted }]}>
                        All files are marked reviewed.
                      </Text>
                    </View>
                  ) : null}
                </ScrollView>

                {capabilities.canCommit ? (
                  <View
                    style={[
                      styles.commitBar,
                      {
                        backgroundColor: palette.card,
                        borderTopColor: palette.border,
                      },
                    ]}
                  >
                    <View style={styles.commitBarMeta}>
                      <Text style={[styles.commitBarCount, { color: palette.ink }]}>
                        {partitions.staged.length} file{partitions.staged.length === 1 ? "" : "s"} staged
                      </Text>
                      <Text numberOfLines={1} style={[styles.commitBarSub, { color: palette.muted }]}>
                        <Text style={{ color: tones.add.fg }}>+{stagedTotals.additions}</Text>
                        {" · "}
                        <Text style={{ color: tones.del.fg }}>-{stagedTotals.deletions}</Text>
                        {" · "}
                        {formatRepoLabel(repo)}
                      </Text>
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Open commit sheet"
                      disabled={mutating}
                      onPress={() => setCommitSheetOpen(true)}
                      style={[
                        styles.commitBarButton,
                        {
                          backgroundColor: palette.accent,
                          opacity: mutating ? 0.6 : 1,
                        },
                      ]}
                    >
                      <GitCommitHorizontal size={17} color={palette.accentInk} />
                      <Text style={[styles.commitBarButtonText, { color: palette.accentInk }]}>
                        Commit…
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            )
          ) : files.length === 0 ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>No uncommitted changes.</Text>
            </View>
          ) : (
            <DiffViewer
              files={visibleDiffFiles.length > 0 ? visibleDiffFiles : files}
              git={git ?? undefined}
              baseRef={baseTree}
              headRef={headTree}
              transport={transport}
              commentsByPath={diffReview.supported ? diffReview.commentsByPath : undefined}
              canComment={diffReview.canMutate}
              reviewBusy={diffReview.busy}
              onAddComment={async (p) => (await diffReview.addComment(p)).ok}
              onUpdateComment={async (id, rev, note) => (await diffReview.updateComment(id, rev, note)).ok}
              onDeleteComment={async (id, rev) => (await diffReview.deleteComment(id, rev)).ok}
              reviewedPaths={diffReview.supported ? reviewedPaths : undefined}
              canToggleReviewed={diffReview.canMutate}
              onToggleReviewed={(filePath, rev) => void diffReview.setFileReviewed(filePath, rev)}
            />
          )}

          {diffReview.supported && diffReview.pendingCount > 0 ? (
            <ReviewBatchBar
              pendingCount={diffReview.pendingCount}
              fileCount={pendingCommentFileCount}
              canDrive={diffReview.canMutate && Boolean(activeTabId || onSendToAgent)}
              submitting={diffReview.busy}
              onSendAll={handleSubmitReviewCommentsToAgent}
            />
          ) : null}

          {capabilities.canCommit ? (
            <CommitSheet
              visible={commitSheetOpen}
              client={client}
              repo={repo}
              branch={activeBranch}
              head={status?.head ?? null}
              stagedFiles={stagedSummaryFiles}
              deviceScope={effectiveScope}
              defaultAuthor={defaultAuthor}
              transport={transport}
              onClose={() => setCommitSheetOpen(false)}
              onCommitted={() => {
                refreshChanges();
              }}
            />
          ) : null}
        </View>
      ) : openFile ? (
        <View style={styles.body}>
          <View style={[styles.subBar, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to files"
              onPress={() => {
                if (editorDirty) {
                  setConfirmLeaveEditor(true);
                } else {
                  setOpenFile(null);
                  fileMutations.clearConflict();
                  fileMutations.clearError();
                }
              }}
              style={styles.backRow}
            >
              <ChevronLeft size={16} color={palette.ink} />
              <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.ink }]}>
                {openFile.path}
              </Text>
            </Pressable>
          </View>
          {confirmLeaveEditor ? (
            <View
              accessibilityRole="alert"
              style={[
                styles.unsavedGuardBar,
                { backgroundColor: tint(palette.warning, "20"), borderBottomColor: palette.border },
              ]}
            >
              <Text style={[styles.unsavedGuardText, { color: palette.ink }]}>
                You have unsaved edits in {openFile.path}. Leave anyway?
              </Text>
              <View style={styles.unsavedGuardActions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Stay in editor"
                  onPress={() => setConfirmLeaveEditor(false)}
                  style={[styles.inlineActionBtn, { backgroundColor: palette.card, borderColor: palette.border }]}
                >
                  <Text style={[styles.inlineActionText, { color: palette.ink }]}>Stay</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Leave and discard edits"
                  onPress={() => {
                    setConfirmLeaveEditor(false);
                    setEditorDirty(false);
                    setOpenFile(null);
                  }}
                  style={[styles.inlineActionBtn, { backgroundColor: palette.danger, borderColor: palette.danger }]}
                >
                  <Text style={[styles.inlineActionText, { color: "#ffffff" }]}>Discard</Text>
                </Pressable>
              </View>
            </View>
          ) : null}
          {openFile.binary ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>
                Binary file cannot be previewed.
              </Text>
            </View>
          ) : (
            <CodeView
              rows={openFile.rows}
              language={openFile.language}
              accessibilityLabel={`File ${openFile.path}`}
              filePath={openFile.path}
              canEdit={fileMutations.canMutate}
              initialText={openFile.text}
              saving={fileMutations.busy}
              saveError={fileMutations.error}
              conflict={fileMutations.conflict}
              onDirtyChange={setEditorDirty}
              onSave={handleSaveOpenFile}
              onReloadConflict={() => readFileDirectly(openFile.path)}
              onOverwriteConflict={handleOverwriteOpenFile}
              onDismissConflict={() => {
                fileMutations.clearConflict();
                fileMutations.clearError();
              }}
            />
          )}
        </View>
      ) : (
        <FileSearchPanel
          client={client}
          scopePath={currentDir || undefined}
          transport={transport}
          largeFileWarning={
            pendingLargeFile
              ? {
                  path: pendingLargeFile.path,
                  assessment: pendingLargeFile.assessment,
                  loading: fileLoading,
                  onCancel: () => setPendingLargeFile(null),
                  onLoadAnyway: () => void readFileDirectly(pendingLargeFile.path),
                }
              : null
          }
          onSelectFile={(filePath) => void openWorkspaceFileWithGuard(filePath)}
        >
          {currentDir || fileMutations.canMutate ? (
            <View style={[styles.subBarRow, { backgroundColor: palette.card, borderBottomColor: palette.border }]}>
              {currentDir ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Up one folder"
                  onPress={navigateUp}
                  style={styles.backRow}
                >
                  <ChevronLeft size={16} color={palette.ink} />
                  <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.ink }]}>
                    {currentDir}
                  </Text>
                </Pressable>
              ) : (
                <Text numberOfLines={1} style={[styles.pathLabel, { color: palette.muted }]}>
                  Worktree files
                </Text>
              )}
              {fileMutations.canMutate ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="New file or folder"
                  onPress={() => setFileSheet({ mode: "create" })}
                  style={[styles.inlineActionBtn, { backgroundColor: palette.accent, borderColor: palette.accent }]}
                >
                  <Plus size={14} color={palette.accentInk} />
                  <Text style={[styles.inlineActionText, { color: palette.accentInk }]}>New</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
          {fileError ? (
            <View style={styles.stateBox}>
              <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
                {fileError}
              </Text>
            </View>
          ) : null}
          {dirLoading || fileLoading ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>
                {fileLoading ? "Loading file…" : "Loading files…"}
              </Text>
            </View>
          ) : dirError ? (
            <View style={styles.stateBox}>
              <Text accessibilityRole="alert" style={[styles.stateText, { color: palette.danger }]}>
                {dirError}
              </Text>
            </View>
          ) : entries.length === 0 ? (
            <View style={styles.stateBox}>
              <Text style={[styles.stateText, { color: palette.muted }]}>This folder is empty.</Text>
            </View>
          ) : (
            <ScrollView accessibilityLabel="Workspace files" style={styles.body}>
              {entries.map((entry) => (
                <View key={entry.path} style={[styles.entryRow, { borderBottomColor: palette.border }]}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      entry.kind === "directory" ? `Open folder ${entry.name}` : `Open file ${entry.path}`
                    }
                    onPress={() => handleOpenEntry(entry)}
                    style={styles.entryMainPressable}
                  >
                    {entry.kind === "directory" ? (
                      <Folder size={16} color={palette.muted} />
                    ) : (
                      <FileCode2 size={16} color={palette.muted} />
                    )}
                    <Text numberOfLines={1} style={[styles.entryName, { color: palette.ink }]}>
                      {entry.kind === "directory" ? `${entry.name}/` : entry.name}
                    </Text>
                  </Pressable>
                  {fileMutations.supported ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Actions for ${entry.name}`}
                      onPress={() => setFileSheet({ mode: "actions", entry })}
                      style={[styles.rowActionBtn, { backgroundColor: palette.raised, borderColor: palette.border }]}
                    >
                      <MoreHorizontal size={15} color={palette.muted} />
                    </Pressable>
                  ) : null}
                </View>
              ))}
            </ScrollView>
          )}
          <WorktreeFileActionsSheet
            visible={Boolean(fileSheet)}
            mode={fileSheet?.mode ?? "create"}
            currentDir={currentDir}
            entry={fileSheet?.entry ?? null}
            mutations={fileMutations}
            onShareEntry={handleShareEntry}
            onCompleted={() => setFilesReloadTick((n) => n + 1)}
            onClose={() => setFileSheet(null)}
          />
        </FileSearchPanel>
      )}
    </View>
  );
}

function StatusFileSection({
  title,
  count,
  countTone,
  actionLabel,
  actionColor,
  onAction,
  files,
  kind,
  fileStatsByPath,
  canMutate,
  mutating,
  tones,
  reviewedPaths,
  canToggleReviewed,
  onToggleReviewed,
  onToggleFile,
  onOpenFile,
}: {
  title: string;
  count: number;
  countTone: { bg: string | undefined; fg: string };
  actionLabel?: string;
  actionColor?: string;
  onAction?(): void;
  files: readonly RemoteStatusFile[];
  kind: "staged" | "unstaged" | "conflicted";
  fileStatsByPath: ReadonlyMap<string, RemoteChangedFile>;
  canMutate: boolean;
  mutating: boolean;
  tones: ReturnType<typeof diffTones>;
  reviewedPaths?: ReadonlySet<string>;
  canToggleReviewed?: boolean;
  onToggleReviewed?(path: string, reviewed: boolean): void;
  onToggleFile?(path: string): void;
  onOpenFile(path: string): void;
}) {
  const { palette } = useTheme();
  return (
    <View style={styles.sectionBlock}>
      <View style={styles.sectionHeader}>
        <View style={styles.sectionTitleGroup}>
          <Text style={[styles.sectionEyebrow, { color: palette.muted }]}>{title.toUpperCase()}</Text>
          <View style={[styles.countPill, { backgroundColor: countTone.bg }]}>
            <Text style={[styles.countPillText, { color: countTone.fg }]}>{count}</Text>
          </View>
        </View>
        {actionLabel && onAction ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={actionLabel}
            disabled={mutating}
            onPress={onAction}
          >
            <Text style={[styles.sectionAction, { color: actionColor ?? palette.accent, opacity: mutating ? 0.5 : 1 }]}>
              {actionLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={[styles.sectionCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
        {files.map((item, idx) => {
          const { name, dir } = splitPath(item.path);
          const code =
            kind === "staged"
              ? item.index
              : kind === "conflicted"
                ? "U"
                : item.worktree === "?"
                  ? "?"
                  : item.worktree;
          const badge = statusBadgeInfo(code, palette);
          const stats = fileStatsByPath.get(item.path);
          const isImg = isImagePath(item.path);
          const toggleVerb = kind === "staged" ? "Unstage" : "Stage";
          const isReviewed = Boolean(reviewedPaths?.has(item.path));

          return (
            <View
              key={`${kind}:${item.path}`}
              style={[
                styles.fileRow,
                idx < files.length - 1
                  ? { borderBottomColor: palette.border, borderBottomWidth: StyleSheet.hairlineWidth }
                  : undefined,
              ]}
            >
              {reviewedPaths !== undefined ? (
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel={`Toggle reviewed for ${item.path}`}
                  accessibilityState={{ checked: isReviewed, disabled: !canToggleReviewed }}
                  disabled={!canToggleReviewed}
                  onPress={() => onToggleReviewed?.(item.path, !isReviewed)}
                  style={[
                    styles.reviewedCheckBtn,
                    {
                      backgroundColor: isReviewed ? palette.success : "transparent",
                      borderColor: isReviewed ? palette.success : palette.border,
                    },
                  ]}
                >
                  {isReviewed ? <Check size={11} color="#ffffff" /> : null}
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Inspect diff for ${item.path}`}
                onPress={() => onOpenFile(item.path)}
                style={styles.fileRowMain}
              >
                <View style={[styles.statusBadge, { backgroundColor: badge.bg }]}>
                  <Text style={[styles.statusBadgeText, { color: badge.color }]}>{badge.letter}</Text>
                </View>
                <View style={styles.fileRowMeta}>
                  <View style={styles.fileNameLine}>
                    {isImg ? <ImageIcon size={13} color={palette.warning} /> : null}
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.fileRowName,
                        { color: palette.ink },
                        isReviewed ? styles.reviewedRowText : undefined,
                      ]}
                    >
                      {name}
                    </Text>
                  </View>
                  {dir ? (
                    <Text numberOfLines={1} style={[styles.fileRowDir, { color: palette.faint }]}>
                      {dir}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.fileRowStats}>
                  {isImg ? (
                    <View style={[styles.imgChip, { backgroundColor: tint(palette.warning, "26") }]}>
                      <Text style={[styles.imgChipText, { color: palette.warning }]}>IMG</Text>
                    </View>
                  ) : stats ? (
                    <>
                      <Text style={[styles.statPill, { backgroundColor: tones.add.row, color: tones.add.fg }]}>
                        +{stats.additions}
                      </Text>
                      <Text style={[styles.statPill, { backgroundColor: tones.del.row, color: tones.del.fg }]}>
                        -{stats.deletions}
                      </Text>
                    </>
                  ) : null}
                </View>
              </Pressable>

              {canMutate && onToggleFile ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${toggleVerb} ${name}`}
                  disabled={mutating}
                  onPress={() => onToggleFile(item.path)}
                  style={[
                    styles.stageButton,
                    {
                      backgroundColor: palette.raised,
                      borderColor: palette.border,
                      opacity: mutating ? 0.5 : 1,
                    },
                  ]}
                >
                  {kind === "staged" ? (
                    <Minus size={15} color={palette.ink} />
                  ) : (
                    <Plus size={15} color={palette.ink} />
                  )}
                </Pressable>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitles: { flex: 1, minWidth: 0 },
  title: { fontSize: 16, fontWeight: "600" },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  iconButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  tabBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tabGroup: { flexDirection: "row", alignItems: "center", gap: 8 },
  tabPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
  },
  tabText: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  headPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  headPillText: { fontSize: 11, fontFamily: MONO_FONT, fontWeight: "500" },
  body: { flex: 1 },
  scopeHeader: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  repoPickerWrap: { gap: 6 },
  repoPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  repoPillText: { flex: 1, minWidth: 0 },
  repoPillTop: { flexDirection: "row", alignItems: "center", gap: 6 },
  repoName: { fontSize: 13, fontWeight: "600", fontFamily: MONO_FONT, flexShrink: 1 },
  repoCountBadge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999 },
  repoCountText: { fontSize: 11, fontWeight: "500", fontVariant: ["tabular-nums"] },
  repoBranchSub: { fontSize: 11, marginTop: 1 },
  dropdownCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  dropdownRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  dropdownMeta: { flex: 1, minWidth: 0 },
  dropdownTitle: { fontSize: 13, fontWeight: "600", fontFamily: MONO_FONT },
  dropdownSub: { fontSize: 11.5, marginTop: 1 },
  scopeBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    padding: 4,
    borderRadius: 11,
    borderWidth: StyleSheet.hairlineWidth,
  },
  scopeSegment: {
    flex: 1,
    paddingVertical: 6,
    paddingHorizontal: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
    alignItems: "center",
  },
  scopeText: { fontSize: 12, fontWeight: "600" },
  listContent: { padding: 16, gap: 16, paddingBottom: 28 },
  listContentWithCommitBar: { paddingBottom: 100 },
  branchControlsRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  filterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterPillText: { fontSize: 12, fontWeight: "600" },
  sectionBlock: { gap: 8 },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitleGroup: { flexDirection: "row", alignItems: "center", gap: 7 },
  sectionEyebrow: { fontSize: 11.5, fontWeight: "600", letterSpacing: 0.7 },
  countPill: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999 },
  countPillText: { fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] },
  sectionAction: { fontSize: 12, fontWeight: "600" },
  sectionCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  fileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  fileRowMain: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 },
  statusBadge: {
    width: 22,
    height: 22,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  statusBadgeText: { fontSize: 11, fontWeight: "700", fontFamily: MONO_FONT },
  fileRowMeta: { flex: 1, minWidth: 0 },
  fileNameLine: { flexDirection: "row", alignItems: "center", gap: 5 },
  fileRowName: { fontSize: 13.5, fontWeight: "500", fontFamily: MONO_FONT, flexShrink: 1 },
  fileRowDir: { fontSize: 11.5, fontFamily: MONO_FONT, marginTop: 1 },
  fileRowStats: { flexDirection: "row", alignItems: "center", gap: 4 },
  statPill: {
    fontSize: 11,
    fontFamily: MONO_FONT,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 5,
    overflow: "hidden",
  },
  imgChip: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  imgChipText: { fontSize: 10.5, fontFamily: MONO_FONT, fontWeight: "600" },
  stageButton: {
    width: 30,
    height: 30,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  commitBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  commitBarMeta: { flex: 1, minWidth: 0 },
  commitBarCount: { fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] },
  commitBarSub: { fontSize: 11.5, fontFamily: MONO_FONT, fontVariant: ["tabular-nums"], marginTop: 1 },
  commitBarButton: {
    minHeight: 44,
    paddingHorizontal: 18,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 7,
  },
  commitBarButtonText: { fontSize: 15, fontWeight: "600" },
  subBar: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  subBarRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backRow: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  pathLabel: { flex: 1, fontSize: 13, fontWeight: "600", fontFamily: MONO_FONT },
  inlineActionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  inlineActionText: { fontSize: 12, fontWeight: "600" },
  entryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  entryName: { flex: 1, fontSize: 14, fontFamily: MONO_FONT },
  entryMainPressable: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 10 },
  rowActionBtn: {
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  reviewedCheckBtn: {
    width: 20,
    height: 20,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  reviewedRowText: {
    textDecorationLine: "line-through",
    opacity: 0.62,
  },
  unsavedGuardBar: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  unsavedGuardText: { fontSize: 12.5, fontWeight: "500" },
  unsavedGuardActions: { flexDirection: "row", justifyContent: "flex-end", gap: 8 },
  stateBox: { padding: 24, alignItems: "center" },
  stateText: { fontSize: 14, textAlign: "center" },
});
