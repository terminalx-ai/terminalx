// `git/1`, `lifecycle.dispositionFacts` and `lifecycle.resources` from a client (PRO-27,
// docs/CLOUD-GIT.md): review, commit, push and pull requests in a cloud
// workspace's repositories.
// - Every call names its repository. A workspace with several is never
//   answered for "whichever": the runtime refuses `ambiguous_repository`.
// - A commit carries the person's own Git identity; the workspace's GitHub
//   credentials stay in the runtime and are never sent from here.
// - A resend after a dropped connection keeps its `clientRequestId`, so the
//   runtime answers it from its cache. Trying again after a refusal is a new
//   request, and the runtime checks the remote before repeating anything.
import { WorkspaceRpcError, type WorkspaceConnectionState, type WorkspaceRpcClient } from "./workspace";

export interface GitAuthor {
  name: string;
  email: string;
}

export interface RemoteRepository {
  /** Workspace-relative; `.` for a workspace that is itself the repository. */
  repo: string;
  branch: string | null;
  head: string | null;
  remote: string | null;
  defaultBranch: string | null;
}

export interface RemoteStatusFile {
  path: string;
  index: string;
  worktree: string;
  from?: string | null;
}

export interface RemoteGitStatus {
  repository: true;
  repo: string;
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  defaultBranch: string | null;
  aheadOfBase: number | null;
  dirty: boolean;
  /** A merge, rebase or cherry-pick left in progress. */
  operation: "merge" | "rebase" | "cherry-pick" | null;
  conflicted: string[];
  files: RemoteStatusFile[];
}

export interface RemoteChangedFile {
  path: string;
  oldPath?: string;
  /** Head blob ID, or deleted:<removed blob ID>. Absent on older runtimes. */
  blobHash?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
}

export interface RemoteCommit {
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

export interface RemoteBranch {
  name: string;
  current: boolean;
  remote: boolean;
  /** When the branch's tip was committed (RFC 3339), when reported by the runtime. */
  updated?: string;
  /** Who wrote the tip commit, when reported by the runtime. */
  author?: string;
}

export type RemoteGitStatusResult = RemoteGitStatus | { repository: false };

export interface RemoteGitDiff {
  repo: string;
  diff: string;
  truncated: boolean;
}

export interface RemoteGitPathsResult {
  repo: string;
  paths: string[];
}

export interface RemoteGitMediaContent {
  data: string;
  mime: string;
}

export interface RemoteGitReviewRange {
  target: string;
  base: string;
  head: string;
}

export interface RemoteGitBranchBase {
  aheadOfBase: number;
  head: string | null;
}

export interface RemoteGitBranchDiffSize {
  additions: number;
  deletions: number;
  head: string | null;
}

export interface RemoteGitBranchesResult {
  repo?: string;
  branches: RemoteBranch[];
  current: string | null;
  defaultBranch: string | null;
}

export interface RemoteGitCommitResult {
  repo?: string;
  commit: string;
  branch: string | null;
  author?: GitAuthor;
}

export interface RemotePullRequest {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  base: string;
  head: string;
  /** The head commit GitHub has for the pull request. Empty or absent on older runtimes. */
  headSha?: string;
  additions: number;
  deletions: number;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** Absent on older workspace runtimes. */
  mergeState?: string;
  mergeQueueEnabled?: boolean | null;
  mergeQueueEntry?: { position: number; state: string } | null;
  autoMergeEnabled?: boolean;
  requiredChecks?: string[] | null;
  deployments?: { name: string; state: string; url?: string | null }[];
  detailsError?: string | null;
  reviewDecision: string | null;
  checks: { name: string; state: string; url?: string | null }[];
  body: string;
  author: string;
}

/** PR conversation returned by one paginated GraphQL query. */
export interface PrReviewer {
  login: string;
  kind: "user" | "team" | "bot";
  state: string;
  requested: boolean;
  /** Display name, when the account has one. Absent on older runtimes. */
  name?: string;
  /** When the latest review was submitted, or a pending request made. */
  at?: string;
}
/** How a merged pull request merged. Absent on older runtimes. */
export interface PrMerged {
  at: string | null;
  by: string | null;
  commit: string | null;
  /** It merged with a merge commit (two parents), not squash or rebase. */
  mergeCommit: boolean;
  /** GitHub no longer has the head branch. */
  branchDeleted: boolean;
}
/** The repository's merge methods for this viewer. */
export interface PrMergeMethods {
  default: "MERGE" | "SQUASH" | "REBASE" | null;
  merge: boolean;
  squash: boolean;
  rebase: boolean;
}
export interface PrActivity {
  id: string;
  kind: "comment" | "review" | "commit" | "force_push";
  author: string;
  body: string;
  at: string;
  url: string | null;
  state: string | null;
  before: string | null;
  after: string | null;
}
export interface PrConversation {
  url: string;
  title: string;
  body: string;
  state: string;
  author: string;
  viewer: string;
  canEdit: boolean;
  reviewers: PrReviewer[];
  unresolvedThreads: number;
  activity: PrActivity[];
  base?: string;
  commits?: number | null;
  merged?: PrMerged | null;
  mergeMethods?: PrMergeMethods | null;
}
export type PrConversationAction =
  | { kind: "edit"; title: string; body: string; expectedTitle: string; expectedBody: string }
  | { kind: "request" | "remove"; login: string; team: boolean }
  | { kind: "approve"; viewer: string }
  | { kind: "requestChanges"; viewer: string; body: string };
/** Readback belongs to the same native request as the completed mutation. */
export interface PrConversationUpdate {
  conversation: PrConversation | null;
  error: string | null;
}
export interface PrConversationAccess {
  read(): Promise<PrConversation>;
  /** Older runtimes return no readback. Never renew authority from that reply. */
  act(action: PrConversationAction): Promise<PrConversationUpdate | void>;
  search(query: string): Promise<string[]>;
}

export interface RemotePushResult {
  repo: string;
  branch: string;
  head: string;
  /** False when the remote already had the head: nothing was pushed. */
  pushed: boolean;
  /** The answer came from asking the remote, after a resend or an ambiguous failure. */
  reconciled: boolean;
}

export interface RemotePrCreateInput {
  title: string;
  body: string;
  base: string | null;
  draft: boolean;
  branch?: string;
  sessionId?: string;
  associateExisting?: boolean;
}

export interface RemotePrCreateResult {
  repo: string;
  pr: RemotePullRequest;
  created: boolean;
  /** An open pull request for the branch already existed. */
  existing: boolean;
  reconciled?: boolean;
  /** The machine saved this pull request to the named session. */
  sessionAssociated?: boolean;
}

export interface RepositoryFacts {
  path: string;
  branch: string | null;
  dirtyFiles: number | null;
  untrackedFiles: number | null;
  /** Ahead of the upstream; null without one. */
  unpushedCommits: number | null;
  hasUpstream: boolean;
  /** Commits no remote branch has, upstream or not. */
  localOnlyCommits: number | null;
  /** Null when GitHub could not be asked in time. */
  openPullRequests: { number: number; url: string; state: string }[] | null;
}

export interface DispositionFacts {
  v: 1;
  repositories: RepositoryFacts[];
  activeTasks: { sessionId: string; tabId?: string; kind: string; startedAt: unknown }[];
  runningProcesses: number;
  observedAt: number;
}

/** Whether a repository's facts show work that archiving or deleting would put at risk. */
export function hasUnpublishedWork(facts: RepositoryFacts): boolean {
  return !!(facts.dirtyFiles || facts.unpushedCommits || facts.localOnlyCommits || facts.openPullRequests?.length);
}

/** The repositories of a cloud workspace. */
export async function listRepositories(client: WorkspaceRpcClient, preferredRepo?: string): Promise<RemoteRepository[]> {
  const listed = await client.call<{ repositories: RemoteRepository[] }>("git.repositories", preferredRepo ? { preferredRepo } : undefined);
  return listed.repositories;
}

/** What an archive or delete would lose; null when the runtime does not report it. */
export async function dispositionFacts(client: WorkspaceRpcClient): Promise<DispositionFacts | null> {
  try {
    return await client.call<DispositionFacts>("lifecycle.dispositionFacts");
  } catch (error) {
    if (error instanceof WorkspaceRpcError && ["capability_not_granted", "method_not_found"].includes(error.code)) return null;
    throw error;
  }
}

/** What the machine under a workspace has left (`lifecycle.resources`, PRO-33). */
export interface RuntimeResources {
  v: 1;
  /** Null where the machine does not report it (not Linux). */
  memory: { totalBytes: number; availableBytes: number } | null;
  /** The disk that holds the workspace; null when it could not be asked. */
  storage: { totalBytes: number; availableBytes: number; totalInodes: number; availableInodes: number } | null;
  /**
   * The processor (PRO-350): its logical cores, and how busy all of them
   * were, 0 to 1, since the previous call (null on the first, which has
   * nothing to compare with). Absent from an older runtime.
   */
  cpu?: { cores: number; usage: number | null } | null;
  observedAt: number;
}

/** Free memory and disk, read without side effects; null from a runtime that does not report them. */
export async function runtimeResources(client: WorkspaceRpcClient): Promise<RuntimeResources | null> {
  try {
    return await client.call<RuntimeResources>("lifecycle.resources");
  } catch (error) {
    if (error instanceof WorkspaceRpcError && ["capability_not_granted", "method_not_found"].includes(error.code)) return null;
    throw error;
  }
}

/** One repository of a cloud workspace, by its `repo` path. */
export class RemoteGit {
  constructor(readonly client: WorkspaceRpcClient, readonly repo: string) {}

  private read<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.client.call<T>(method, { ...params, repo: this.repo });
  }

  private write<T>(method: string, params: Record<string, unknown> = {}, connection?: WorkspaceConnectionState): Promise<T> {
    const request = { ...params, repo: this.repo };
    return connection ? this.client.mutate<T>(method, request, undefined, connection) : this.client.mutate<T>(method, request);
  }

  status(): Promise<RemoteGitStatus> {
    return this.read("git.status");
  }

  diff(options: { staged?: boolean; path?: string } = {}): Promise<RemoteGitDiff> {
    return this.read("git.diff", {
      ...(options.staged ? { staged: true } : {}),
      ...(options.path ? { path: options.path } : {}),
    });
  }

  branchBase(base: string): Promise<RemoteGitBranchBase> {
    return this.read("git.branchBase", { base });
  }

  branchDiffSize(base: string): Promise<RemoteGitBranchDiffSize> {
    return this.read("git.branchDiffSize", { base });
  }

  workingChanges(hideWhitespace = false): Promise<{ repo?: string; head: string; files: RemoteChangedFile[]; truncated: boolean }> {
    return this.read("git.workingChanges", hideWhitespace ? { hideWhitespace } : {});
  }

  reviewRange(target: string | null, uncommitted: boolean): Promise<RemoteGitReviewRange> {
    return this.read("git.reviewRange", { target, uncommitted });
  }

  changesBetween(base: string, head: string | null, hideWhitespace = false): Promise<{ repo?: string; files: RemoteChangedFile[]; truncated?: boolean }> {
    return this.read("git.changesBetween", { base, ...(head ? { head } : {}), ...(hideWhitespace ? { hideWhitespace } : {}) });
  }

  fileContents(path: string, base: string, head: string | null): Promise<{ before: string | null; after: string | null; beforeSize?: number | null; afterSize?: number | null }> {
    return this.read("git.fileContents", head ? { path, base, head } : { path, base });
  }

  mediaContent(path: string, tree: string | null): Promise<RemoteGitMediaContent | null> {
    return this.read("git.mediaContent", { path, ...(tree ? { tree } : {}) });
  }

  async log(limit = 60, from?: string | null): Promise<RemoteCommit[]> {
    const listed = await this.read<{ repo?: string; commits: RemoteCommit[] }>("git.log", from ? { limit, from } : { limit });
    return listed.commits;
  }

  branches(): Promise<RemoteGitBranchesResult> {
    return this.read("git.branches");
  }

  get supportsPrUrl(): boolean {
    return this.client.hasCapability?.("git-pr-target/1") ?? false;
  }

  /** Refresh a retained PR by URL where supported, with a number and branch for older runtimes.
   * Callers still verify the returned identity. */
  prs(branch?: string, number?: number, url?: string): Promise<{ branch: string; prs: RemotePullRequest[] }> {
    return this.read("git.prs", { ...(branch ? { branch } : {}), ...(number ? { number } : {}), ...(url ? { url } : {}) });
  }

  prConversation(url: string): PrConversationAccess {
    return {
      read: () => this.read("git.prConversation", { url }),
      act: (action) => this.write<PrConversationUpdate | null>("git.prConversationAction", { url, action }).then((update) => update && ("conversation" in update || "error" in update) ? update : undefined),
      search: (query) => this.read("git.prReviewerSearch", { url, query }),
    };
  }

  prAssociations(sessionId: string): Promise<{ pendingCreation?: boolean; pendingCreationUrls?: string[]; branchPrLinks?: boolean; associations: { url: string; number: number; head: string; repo: string | null; linked?: boolean }[] }> {
    return this.read("git.prAssociations", { sessionId });
  }

  linkBranchPr(sessionId: string, url: string, branch: string): Promise<{ sessionAssociated: boolean }> {
    return this.write("git.prLinkBranch", { sessionId, url, branch });
  }

  unlinkPr(sessionId: string, url: string): Promise<unknown> {
    return this.write("git.prUnlink", { sessionId, url });
  }

  /**
   * Settle a pull request a create left unverified, by its URL alone: the
   * machine clears its cleanup guard once GitHub shows it merged or closed.
   * Not routed by repository, since its checkout or branch may be gone.
   */
  reconcilePrCreation(url: string): Promise<{ url: string; state?: string; cleared: number }> {
    return this.client.mutate("git.prReconcileCreation", { url });
  }

  prLanded(): Promise<{ safe: boolean; head: string | null; branch: string | null }> {
    return this.read("git.prLanded");
  }

  stage(paths: string[]): Promise<RemoteGitPathsResult> {
    return this.write("git.stage", { paths });
  }

  unstage(paths: string[]): Promise<RemoteGitPathsResult> {
    return this.write("git.unstage", { paths });
  }

  /** Stages everything (or only `paths`) and commits it as `author`. */
  commit(message: string, author: GitAuthor, options: { paths?: string[]; staged?: boolean; expectedBranch?: string; expectedHead?: string } = {}): Promise<RemoteGitCommitResult> {
    return this.write("git.commit", { message, author, ...options });
  }

  commitForPush(message: string, author: GitAuthor, expectedBranch: string, expectedHead: string): Promise<{ commit: string; branch: string }> {
    return this.write("git.commitForPush", { message, author, expectedBranch, expectedHead });
  }

  checkout(branch: string, options: { create?: boolean; from?: string } = {}): Promise<unknown> {
    return this.write("git.checkout", { branch, ...options });
  }

  fetch(): Promise<{ ahead: number; behind: number }> {
    return this.write("git.fetch");
  }

  pull(): Promise<unknown> {
    return this.write("git.pull");
  }

  push(branch?: string, head?: string): Promise<RemotePushResult> {
    if (head !== undefined) return this.write("git.pushHead", { branch, head });
    return this.write("git.push", branch ? { branch } : {});
  }

  createPr(input: RemotePrCreateInput): Promise<RemotePrCreateResult> {
    const { base, ...rest } = input;
    return this.write("git.prCreate", base ? { ...rest, base } : rest);
  }

  createSessionPr(input: Omit<RemotePrCreateInput, "associateExisting"> & { sessionId: string }, pushHead?: string): Promise<RemotePrCreateResult> {
    const { base, ...rest } = input;
    return this.write("git.prCreateForSession", { ...rest, ...(base ? { base } : {}), ...(pushHead === undefined ? {} : { pushHead }) });
  }

  readyPr(pr: number | string, url?: string, connection?: WorkspaceConnectionState): Promise<unknown> {
    return this.write("git.prReady", typeof pr === "string" ? { url: pr } : { number: pr, ...(url ? { url } : {}) }, connection);
  }

  /**
   * `head` pins the merge to the commit the person saw: GitHub refuses it
   * (`conflict`) once the head has moved. A runtime before PRO-404 ignores it.
   */
  mergePr(pr: number | string, method: "merge" | "squash" | "rebase" | "queue", head?: string, url?: string, connection?: WorkspaceConnectionState): Promise<unknown> {
    const target = typeof pr === "string" ? { url: pr } : { number: pr, ...(url ? { url } : {}) };
    return this.write("git.prMerge", head ? { ...target, method, head } : { ...target, method }, connection);
  }
}

/** What a refused Git call means to the person, by the runtime's error code. */
export function gitErrorMessage(error: unknown): string {
  if (!(error instanceof WorkspaceRpcError)) {
    return "The workspace did not answer, so it is unknown whether this happened. Trying again checks the remote first.";
  }
  switch (error.code) {
    case "auth_failed":
      return "GitHub refused this workspace's access: its token expired or the GitHub App lost access to the repository. Try again; if it keeps failing, an organization admin can reconnect GitHub in Settings.";
    case "outcome_unknown":
      return "GitHub could not be reached, so it is unknown whether this happened. Trying again checks the remote first and never repeats it.";
    case "conflict":
      return error.message.includes("push")
        ? "The remote branch has commits this one does not. Pull (or fetch and merge) first; nothing was forced."
        : error.message;
    case "unpushed":
      return "Push the branch first: GitHub does not have its latest commit.";
    case "ambiguous_repository":
      return "This workspace has several repositories. Choose one first.";
    case "forbidden":
      return "This attachment can only read; committing and publishing need manage access.";
    default:
      return error.message;
  }
}
