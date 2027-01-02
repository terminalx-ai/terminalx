import type { RepositorySettings, WorktreeCopyReport } from "@/types/repositorySettings";
import type { RepositoryAction, RepositoryPreviewUrl } from "@/lib/repositoryActions";
import type { ManualStatus } from "@terminalx/portable/manualStatus";
export type { ManualStatus } from "@terminalx/portable/manualStatus";
import type { AutomationRef } from "@/types/automations";
import type { IssuePipelineSettings } from "@/types/issuePipeline";

export type TabStatus = "idle" | "in_progress" | "completed" | "waiting";

export const TAB_STATUS_LABEL: Record<TabStatus, string> = {
  idle: "Idle", in_progress: "Working", completed: "Completed", waiting: "Needs attention",
};

export interface TabEntry {
  id: string;
  harness: string;
  title?: string | null;
  /** The automatic title kept before the reader gave the tab their own name (PRO-289). */
  generatedTitle?: string | null;
  /**
   * The live Swarm Mode worker this tab was opened for, by handle (`worker-1`),
   * as the backend marked it when the swarm made the tab. Absent on every other tab,
   * whatever its title says.
   */
  swarmWorker?: string | null;
  /** The model the agent is running: what the next prompt runs on. */
  model: string;
  effort?: string | null;
  /** A model asked for that the agent has not confirmed yet. Drawn as pending, never as current. */
  requestedModel?: string | null;
  requestedEffort?: string | null;
  /** The mode the agent is in: what its next tool call is judged under. */
  permissionMode: string;
  /** A mode asked for that waits for the restart that applies it. Drawn as pending, never as current. */
  requestedPermissionMode?: string | null;
  providerSessionId?: string | null;
  resetLogId?: string;
  resetBackupId?: string;
  /** After a reset: the turn it went back to, and how many files "Also reset files" restored. */
  resetTurn?: number;
  resetFilesRestored?: number;
  /** After a fork (PRO-236): the source tab's title, optional 1-based turn number, and tab id. */
  forkedFromTitle?: string | null;
  forkedFromTurn?: number | null;
  forkedFromTabId?: string | null;
  /**
   * How the app reaches the agent. Absent is its CLI in the tab's terminal.
   * An experimental Codex connection has no terminal: opening the terminal
   * view moves the tab to Codex's own, on the same thread, for good.
   */
  transport?: "experimentalCodexStdio" | "structuredStdio";
  status: TabStatus;
  /** Its last turn ended in an error and nobody has looked since: beside `completed`, or `waiting` where its warning stands. */
  turnFailed?: boolean;
  /** The usage limit its agent stopped at, until a turn starts: read or not, it can do nothing before it resets. */
  usageLimit?: { resetsAtMs?: number };
  /** Its turn was cut off and it goes on by itself at this time, in ms (`@terminalx/portable/goesOn`). Only beside `waiting`. */
  goesOnAt?: number | null;
  /** The warning of a lost connection it waits with is a restart's: the runtime ended under its turn. Only beside `waiting`. */
  cutOffByRestart?: boolean;
  /** A persisted reminder, independent of the agent status. */
  markedUnread?: boolean;
  created: string;
  modified: string;
  /** Latest verified user/assistant message time; absent for unverified history. */
  lastMessageAt?: string | null;
  /** A user/assistant message exists, even when its timestamp cannot be verified. */
  hasMessages?: boolean;
  contextUsed?: number | null;
  contextMax?: number | null;
  /** Tokens and estimated cost of every conversation the tab holds or held, by model, as of its last turn end (PRO-273). */
  usage?: TabUsage | null;
  /**
   * A machine session's tab (PRO-408): the account it runs on as the machine
   * names it, only when its agent has several there; `null` with one. Absent
   * on a tab of this computer, whose account is read from its own list.
   */
  accountLabel?: string | null;
  /**
   * A cloud tab whose conversation has not been read yet and is on its way:
   * the chat says it is loading, not that it is empty. False for a stopped
   * workspace, which shows what was saved, even before that is read.
   */
  loadingHistory?: boolean;
  /**
   * A cloud tab's conversation has been read (this desktop's cache, a
   * checkpoint, the live replay), or it has none (#1341). Unlike
   * `loadingHistory`, a stopped workspace's tab is not read until its saved
   * history has merged: only then is its newest event the one a message on
   * its way comes after. Absent on a local tab, whose log is its own.
   */
  historyRead?: boolean;
  /**
   * What is in the tab's terminal (#437). Absent, or `agent`, is the tab's
   * agent run by the app. `by_hand` is that agent started by hand in the
   * tab's terminal, which the app follows and never restarts. `terminal` is
   * no agent at all: a shell.
   */
  front?: TabFront;
  /** The pane the tab lives in when that is not its own: the shell an agent was first started in. */
  pane?: string | null;
  /** What the tab is called while it is a terminal. */
  terminalTitle?: string | null;
  /** The reader chose `title`: it is the tab's name whatever runs in it. */
  titlePinned?: boolean;
  /** Which of the tab's conversations its events belong to now; absent for the one it began with. */
  conversation?: string | null;
  /** The conversations the tab held before, oldest first. */
  history?: PastConversation[];
  /** Extra directories linked to this tab via /add-dir or the @ menu (PRO-213). */
  addedDirs?: string[];
  /** Effective Claude Fast mode state confirmed by the CLI status line (PRO-216). */
  fastMode?: boolean | null;
  /** Requested Claude Fast mode awaiting CLI confirmation (PRO-216). */
  requestedFastMode?: boolean | null;
  /** Credit warning or refusal message from Claude's `/fast` command (PRO-216). */
  fastModeNotice?: string | null;
}

export type TabFront = "agent" | "by_hand" | "terminal";

/** One model's tokens in a tab or session. `costUsd` is the API list price; `null` when the model has no price, never zero. */
export interface ModelUsage {
  model: string;
  /** Uncached input; cache reads and writes are their own counts. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
}

export interface TabUsage {
  models: ModelUsage[];
  /** When the totals were read from the agent's transcripts. */
  updated: string;
}

/** Several models summed: the priced ones' cost, and the models that have none. */
export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | null;
  unpricedModels: string[];
}

/** `terminalx sessions usage <session> --json`, which the header's popover reads too. */
export interface SessionUsageReport {
  sessionId: string;
  title: string;
  tabs: { tabId: string; title?: string | null; agent: string; models: ModelUsage[]; total: UsageTotals; updated: string }[];
  models: ModelUsage[];
  total: UsageTotals;
  estimate: true;
}

/** A conversation a tab held before the one it holds now. Its events are in the tab's log, under `id`. */
export interface PastConversation {
  /** The marker its events come under; absent for the conversation the tab began with. */
  id?: string | null;
  harness: string;
  providerSessionId?: string | null;
  title?: string | null;
  model?: string;
  ended?: string;
}

export interface IssueRef {
  provider: string;
  id: string;
  identifier: string;
  title: string;
  url: string;
}

/** How a session's issue link came about, when it was not started on the issue (#441). */
export type IssueLinkSource = "branch" | "pull_request" | "prompt" | "manual";

/** What a session's work status says about its issue (#441). Absent while every field is its default. */
export interface IssueWork {
  /** Absent while `issue` is the one the session was started on. */
  link?: IssueLinkSource | null;
  /** Issue URLs unlinked by hand: never linked again automatically. */
  unlinked?: string[];
  /** "Don't share this session": its work status never leaves this machine. */
  private?: boolean;
}

export interface RemovedWorkspace {
  path: string;
  name: string;
  branch?: string | null;
  commit?: string | null;
  repository?: string | null;
}

export interface WorkspaceRestorePreview {
  projectPath: string;
  path: string;
  branch: string | null;
  commit: string;
  needsBranch: string | null;
  suggestedBranch: string;
  legacy: boolean;
  sessionIds: string[];
}

/**
 * What a session belongs to. `project`, or absent as every session stored
 * before quick chats is, is a session of a project the reader attached.
 * `quick` is a quick chat: it has no project.
 */
export type SessionKind = "project" | "quick";

/**
 * The session that started another (PRO-270): `terminalx sessions create` run
 * from inside it, or told `--parent`. A record only: the parent may since
 * have been archived or deleted.
 */
export interface SessionParent {
  sessionId: string;
  /** The tab the command ran in; absent when `--parent` named the session. */
  tabId?: string | null;
}

/** Which bot a session belongs to: its id only, since a bot's name and slug can change. */
export interface SessionBotRef {
  id: string;
  home?: boolean;
  /** The place the chat works in (PRO-483): "personal" or an organisation's id. Absent: the bot's first place. */
  org?: string;
}

/** The Auto PR menu of one session; what is absent follows the project. */
export interface AutoPrChoice {
  /** The whole mode. */
  on?: boolean;
  resolveConflicts?: boolean;
  autoMerge?: boolean;
}

export interface SessionEntry {
  /** Live presentation facts supplied by the owning runtime. */
  rowStatus?: import("@terminalx/portable/sessionStatus").SessionStatusInput;
  /** The person’s workflow status; older entries default to Backlog. */
  manualStatus?: ManualStatus;
  /** What a person chose for Auto PR here (`auto_pr::Choice`); absent, the session follows its project. */
  autoPr?: AutoPrChoice;
  /** Whose code it works on (`owner/name`), when it started from another repository's pull request (outside_code.rs). */
  outsideCode?: string;
  /** Its setup, Git hooks and private files wait there until a person runs the setup. */
  outsideCodeHeld?: boolean;
  id: string;
  kind?: SessionKind;
  /** Absent for a session no other session started. */
  parent?: SessionParent | null;
  /** The bot this session is a chat of (PRO-468): its id, and whether it is the bot's home chat. */
  bot?: SessionBotRef | null;
  /** A session that works for a bot without being its chat (PRO-468): one its chats started, or what those started in turn. */
  botStarted?: { id: string; org?: string } | null;
  /** Started as an orchestration run's worker (`store::index::RUN_WORKER`). Never unmarked: its limits outlive the run. */
  runWorker?: boolean;
  /** A run of one of its bot's duties (PRO-471): the duty's automation id. Listed under its bot apart from its chats. */
  botDuty?: { id: string } | null;
  /** A chat of its bot that a mention on GitHub or Linear started (PRO-480): where it came from. */
  botChannel?: import("@/types/botChannels").SessionBotChannel | null;
  /** Started with Orchestrate (PRO-337): a run this session leads waits for the person's Approve, whatever the project's setting. */
  orchestrateStart?: boolean;
  /**
   * The session's project. A quick chat has none: this is then its scratch
   * directory under the TerminalX home, which is in no project list. Ask
   * `isQuickChat` (`@/lib/quickChats`) before treating it as a project.
   */
  projectPath: string;
  cwd: string;
  worktreeName?: string | null;
  branch?: string | null;
  baseRef?: string | null;
  /** `from`: the ref the worktree was made from, which its branch is read against. */
  worktreeBase?: { commit: string; fetched: boolean; warning: string | null; from?: string | null; fileCopy?: WorktreeCopyReport | null } | null;
  worktreeRemoved: boolean;
  removedWorkspace?: RemovedWorkspace | null;
  /** The issue the session works on: the one it was started from, or one linked later (`issueWork.link`). */
  issue?: IssueRef | null;
  issueWork?: IssueWork | null;
  automation?: AutomationRef | null;
  title: string;
  created: string;
  modified: string;
  /** Latest verified user/assistant message time; absent for unverified history. */
  lastMessageAt?: string | null;
  /** Includes messages in closed tabs and legacy transcripts without verified times. */
  hasMessages?: boolean;
  archived: boolean;
  /** Archived by the idle sweep rather than by a person (#718); absent otherwise. */
  autoArchived?: boolean;
  /** When it last came back from the archive; its idle time counts from here too. */
  unarchivedAt?: string | null;
  pinned: boolean;
  /** Put aside by the person (see `lib/setAside.ts`); absent otherwise, and from a runtime that does not know it. */
  setAside?: { until: string | null; at: string } | null;
  tabs: TabEntry[];
  activeTab?: string | null;
  /** A chat's link: the repo its agent last worked in, and the branch there. */
  link?: { path: string; branch?: string | null } | null;
}

export interface RepositoryScripts {
  setup: string;
  archive: string;
  /** Absent means the default, 5 minutes. One of the Scripts page's choices. */
  archiveTimeoutMinutes?: number | null;
}

export type ProjectIcon =
  | { kind: "icon"; id: string }
  | { kind: "emoji"; value: string }
  | { kind: "github"; owner: string };

export interface DetectedFavicon {
  relativePath: string;
  path: string;
  mimeType: string;
  dataUrl: string;
}

export interface Project {
  /** Older project stores contain Git projects without an explicit kind. */
  kind?: "git" | "folder";
  path: string;
  name: string;
  lastOpened?: string | null;
  color?: string | null;
  mascot?: string | null;
  logo?: string | null;
  icon?: ProjectIcon | null;
  pinned?: boolean;
  /** Hidden from the sidebar; its sessions keep running. Absent is shown. */
  hidden?: boolean;
  archived?: boolean;
  /** Absent while every setting is the default. */
  issuePipeline?: IssuePipelineSettings | null;
  /** Legacy persisted preference; issue approval is always deletion-only. */
  agentIssueUpdates?: boolean;
  /** What the reader calls a branch in the sidebar, by branch name; a branch with none goes by its own name. */
  branchLabels?: Record<string, string>;
  scripts?: RepositoryScripts | null;
  /** Run-menu actions, in saved order. Absent is none. Saved with the `actions` patch. */
  actions?: RepositoryAction[];
  /** Templates with $PORT / $PORT_n, in saved order. Absent is none. Saved with the `previewUrls` patch. */
  previewUrls?: RepositoryPreviewUrl[];
  repositorySettings?: RepositorySettings;
}

export interface ProjectPatch {
  scripts?: RepositoryScripts;
  name?: string;
  color?: string | null;
  mascot?: string | null;
  logo?: string | null;
  icon?: ProjectIcon | null;
  pinned?: boolean;
  hidden?: boolean;
  archived?: boolean;
  issuePipeline?: IssuePipelineSettings;
  agentIssueUpdates?: boolean;
  /** Set one branch's label; null or blank clears it. */
  branchLabel?: { branch: string; label: string | null };
  repositorySettings?: RepositorySettings;
  /** Replaces the saved actions; [] clears them. Leaves the hooks alone. */
  actions?: RepositoryAction[];
  /** Replaces the saved preview URLs; [] clears them. Leaves the hooks alone. */
  previewUrls?: RepositoryPreviewUrl[];
}

/** One checkout of a project: the root or any worktree, whoever made it. */
export interface Workspace {
  path: string;
  name: string;
  branch: string | null;
  head: string | null;
  isMain: boolean;
  managed: boolean;
  uncommitted: number;
  additions: number;
  deletions: number;
  /** Lines the branch adds and removes against the default branch, committed or not (its pull request's size). */
  branchAdditions?: number;
  branchDeletions?: number;
  /** The branch still has the name drawn for its worktree: nobody has named it yet. */
  placeholder?: boolean;
  unpushed: number;
  /** Commits ahead of this checkout's configured upstream. */
  ahead: number;
  /** Commits behind this checkout's configured upstream. */
  behind: number;
  /** As known locally, without a fetch. */
  state?: WorkspaceState;
}

/** A workspace's state in one word. */
export type WorkspaceState = "clean" | "uncommitted" | "unmerged" | "merged" | "unknown";

export interface WorkspacePr {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED" | string;
  isDraft: boolean;
}

/** The clean-and-merged check made before a workspace is deleted. */
export interface Landed {
  /** The directory is a working tree of this project, so it could be read. */
  checked: boolean;
  branch: string | null;
  /** The commit HEAD is at. */
  head: string | null;
  /** What the branch was compared with, e.g. `origin/main`. */
  base: string | null;
  uncommitted: number;
  /** Stash entries made on this branch. */
  stashes: number;
  clean: boolean;
  merged: "ancestor" | "rebase" | "squash" | "noChanges" | "superseded" | null;
  unmergedCommits: number;
  pushed: boolean;
  /** The default branch was fetched for this check. */
  fresh: boolean;
  /** Why "merged" could not be established for certain; null when it was. */
  notVerified: string | null;
  /** Clean, merged and verified: one confirmation is enough. */
  safe: boolean;
  /** What deleting would lose, in plain words. When it is safe, only the ignored files that nothing else has. */
  losses: string[];
  /** Stands for exactly what this check found; a second confirmation is given for one digest. */
  digest: string;
  /** A merge left in progress, by what its uncommitted files are; null when none is. */
  merging?: {
    /** What is being merged: `origin/main`, or `commit 1a2b3c4d5e`. */
    what: string;
    mergeHead: string;
    conflicted: number;
    /** Different from what Git merged by itself: what removing would lose. */
    changedHere: number;
    /** Exactly as Git merged them: the other side still has them. */
    fromBase: number;
  } | null;
}

/**
 * A merge started in a checkout and neither committed nor aborted. Every
 * file it brought in shows as uncommitted; these say which are which.
 */
export interface UnfinishedMerge {
  /** The commit HEAD is at, which the merge goes on top of. */
  head: string;
  /** The commit being merged. */
  mergeHead: string;
  /** Branches pointing at it, remote ones first (`origin/main`); empty when none does. */
  names: string[];
  /** Commits it brings in that HEAD does not have. */
  incoming: number;
  /** Paths still unmerged in the index. */
  conflicted: string[];
  /** Uncommitted paths that differ from what Git merged by itself. */
  changedHere: string[];
  /** Uncommitted paths exactly as Git merged them. */
  fromBase: string[];
  /** The branch HEAD is on (`raccoon/teams-billing`); null when detached. */
  branch: string | null;
  /** For each path in `conflicted`, how many conflict-marker blocks it holds now (0 for a binary or delete conflict). */
  conflictCounts: Record<string, number>;
}

/** Where one side of a conflicted file's text came from (PRO-293). */
export interface ConflictSide {
  /** The branch: this checkout's branch for yours, what is being merged for theirs (`origin/main`, or `commit 1a2b3c4d5e`). */
  branch: string;
  /** The last commit on this side, since the merge base, that changed the file; null when there is none to read. */
  commit: {
    id: string;
    subject: string;
    author: string;
    /** Commit time, Unix seconds. */
    time: number;
    /** The pull request the commit names (`… (#209)`, `Merge pull request #209 …`); null when it names none. */
    pr: number | null;
  } | null;
}

/** One `<<<<<<<` … `>>>>>>>` block, as it is on disk now. */
export interface ConflictHunk {
  /** Its place among the file's conflicts, from 0. */
  index: number;
  /** 1-based line of its `<<<<<<<` marker in the file on disk. */
  line: number;
  /** The text between `<<<<<<<` and `|||||||`/`=======`, each line with its line ending. */
  ours: string;
  /** The text between `=======` and `>>>>>>>`. */
  theirs: string;
  /** The common ancestor's text, when the file was written with diff3 or zdiff3 markers. */
  base: string | null;
}

/** The file on disk, cut into the text outside conflicts and the conflicts. */
export type ConflictSegment =
  | { kind: "text"; text: string }
  | { kind: "conflict"; hunk: ConflictHunk };

/** A conflicted file of a merge in progress, as read from disk (PRO-293). */
export interface ConflictFile {
  path: string;
  /** SHA-256 of the bytes read. A write is refused when the file no longer has them. */
  version: string;
  segments: ConflictSegment[];
  /** How many conflict hunks `segments` holds. */
  conflicts: number;
  ours: ConflictSide;
  theirs: ConflictSide;
  /** Why the file cannot be resolved hunk by hunk (binary, deleted on one side); null when it can. */
  unsupported: string | null;
}

export type ConflictChoice = "ours" | "theirs" | "both";

export interface WorkspaceDisposition {
  exists: boolean;
  /** False when the directory could not be checked: the counts are then 0 and mean "unknown". */
  checked: boolean;
  isMain: boolean;
  branch: string | null;
  uncommitted: number;
  unpushed: number;
  aheadOfBase?: number | null;
  pr?: WorkspacePr | null;
  prChecked: boolean;
  /** Sessions that ran here; deleting the workspace removes them and their transcripts. */
  sessions: number;
  /** Their titles, so the confirmation can name what goes. */
  sessionTitles: string[];
  /** Their ids, in the same order: what the removal is told to expect. */
  sessionIds: string[];
  /** Whether the work is clean and merged into the default branch. Only present when the check was asked for with a fetch. */
  landed?: Landed | null;
}

export interface Capabilities {
  images: boolean;
  steer: boolean;
  permissionModes: boolean;
  effort: boolean;
  slashCommands: boolean;
  atMentions: boolean;
  fork: boolean;
  resume: boolean;
}

export interface HarnessInfo {
  id: string;
  name: string;
  binary: string;
  available: boolean;
  path?: string;
  installHint: string;
  installUrl: string;
  /** The app installs this CLI and signs in to it by itself (PRO-152). */
  installable?: boolean;
  caps: Capabilities;
}

export interface WorkStatus {
  isRepo: boolean;
  dirty: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  defaultBranch: string | null;
  aheadOfBase: number | null;
  /** Commits on the base branch that this branch does not have yet (PRO-253). */
  behindBase?: number | null;
  head: string | null;
  /** A merge, rebase, cherry-pick, revert or bisect left in progress. */
  operation?: string | null;
  /** Paths with unresolved conflicts. */
  conflicted?: string[];
}

export interface BranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
  /** When its tip was committed (RFC 3339). Absent on older runtimes. */
  updated?: string;
  /** Who wrote its tip commit. Absent on older runtimes. */
  author?: string;
}

export type ChangeStatus = "added" | "modified" | "deleted" | "renamed";

export interface ChangedFile {
  path: string;
  oldPath?: string;
  /** Head blob ID, or deleted:<removed blob ID>. Absent on older runtimes. */
  blobHash?: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
}

export interface CommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  author: string;
  email: string;
  date: string;
  parent: string | null;
  tree: string;
}

export interface WorktreeDisposition {
  exists: boolean;
  /** False when the directory could not be checked: the counts are then 0 and mean "unknown". */
  checked: boolean;
  uncommitted: number;
  unpushed: number;
  branch: string | null;
}

/** What a workspace removal did: the sessions it deleted or moved, and what became of the branch. */
export interface WorkspaceRemoveReport {
  sessions: SessionEntry[];
  /** The workspace's branch, when it was kept because it holds commits nothing else has. */
  keptBranch: string | null;
  /** A branch made to keep a detached HEAD's commits reachable. */
  rescuedBranch: string | null;
}

/** Something an earlier delete left on disk; see Storage in Settings. */
export interface Leftover {
  id: string;
  kind: "worktree" | "agentData" | "branch";
  projectPath: string;
  projectName: string;
  name: string;
  agent: string | null;
  paths: string[];
  sizeBytes: number;
  /** Why the clean-up will not remove it; null when it can. */
  keptBecause: string | null;
}

export interface LeftoverRemoval {
  removed: string[];
  failed: { id: string; error: string }[];
  freedBytes: number;
}

/**
 * How far a removal of leftovers is, as the backend reports it while it runs
 * (`cleanup.rs`). Everything is scanned again first (`checking`); then each
 * leftover in turn, `index` counting from 0 over `total`. `error` says why one
 * was kept; null when it was deleted.
 */
export type LeftoverProgress =
  | { kind: "checking"; total: number }
  | { kind: "started"; index: number; total: number; id: string }
  | { kind: "finished"; index: number; total: number; id: string; freedBytes: number; error: string | null };

export function sessionStatus(s: SessionEntry): TabStatus {
  let out: TabStatus = "idle";
  for (const t of s.tabs) {
    if (t.status === "waiting") return "waiting";
    if (t.status === "in_progress") out = "in_progress";
    else if (t.status === "completed" && out === "idle") out = "completed";
  }
  return out;
}
