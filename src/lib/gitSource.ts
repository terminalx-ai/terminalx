import { reviewFileReader } from "./reviewThreads";
import { cloudWorkspaceKey, machineProjectKey, parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";
import { WorkspaceRpcError, type WorkspaceConnectionState, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { RemoteGit, gitErrorMessage, type GitAuthor, type PrConversationAccess, type RemotePrCreateInput } from "@terminalx/portable/workspaceGit";
import { api, errorMessage, gh, git, type CheckAuthority, type GitHubConnectionStatus, type CheckLog, type MergeStackResult, type PrStack, type PullRequest, type PrAssociation, type PrScope, type StackMergeEntry } from "@/lib/api";
import type { BranchInfo, ChangedFile, CommitInfo, ConflictChoice, ConflictFile, UnfinishedMerge, WorkStatus } from "@/types/session";

/** A workspace's Git status, with what is left in progress in it. */
export interface SourceStatus extends WorkStatus {
  /** Paths with unresolved merge conflicts. */
  conflicted?: string[];
  /** A merge, rebase, cherry-pick or revert left in progress. */
  operation?: string | null;
}

/**
 * Where the Changes, Repo and PR panels read and write Git: the local
 * checkout through the Tauri commands (unchanged behaviour), or one
 * repository of a cloud workspace over its connection (PRO-27). The panels
 * never branch on which it is beyond the optional capabilities below.
 */
export interface GitSource {
  /** Changes whenever what it points at does; effects key on it. */
  key: string;
  /** A cloud repository: its commits carry `author` and its PRs go through the runtime. */
  cloud: boolean;
  /** False for a read-only (participate) attachment. */
  canWrite: boolean;
  /** Underlying remote RPC client for cloud workspaces and paired machines. */
  remoteClient?: WorkspaceRpcClient;
  /** Repository checkout selector on the remote runtime (e.g. `.` or subdir). */
  remoteRepo?: string;
  workingChanges(hideWhitespace?: boolean): Promise<{ head: string | null; files: ChangedFile[] }>;
  workingChangeSets?(hideWhitespace?: boolean): Promise<{ head: string | null; index: string | null; staged: ChangedFile[]; unstaged: ChangedFile[] }>;
  stagePaths?(paths: string[]): Promise<void>;
  unstagePaths?(paths: string[]): Promise<void>;
  unstageAll?(): Promise<void>;
  applyHunk?(path: string, oldPath: string | undefined, index: number, reverse: boolean): Promise<void>;
  hunkCount?(path: string, oldPath: string | undefined, staged: boolean): Promise<number>;
  generateCommitMessage?(agent: "claude" | "codex"): Promise<string>;
  reviewRange(target: string | null, uncommitted: boolean): Promise<{ target: string; base: string; head: string }>;
  changesBetween(base: string, head: string | null, hideWhitespace?: boolean): Promise<ChangedFile[]>;
  fileContentsAt(path: string, base: string, head: string | null): Promise<{ before: string | null; after: string | null; beforeSize?: number | null; afterSize?: number | null }>;
  fileContentsBatch?(items: readonly { path: string; oldPath?: string | null }[], base: string, head: string | null): Promise<{ before: string | null; after: string | null; beforeSize?: number | null; afterSize?: number | null }[]>;
  mediaContentAt?(path: string, tree: string | null): Promise<{ data: string; mime: string } | null>;
  workStatus(): Promise<SourceStatus>;
  branchBase?(base: string): ReturnType<RemoteGit["branchBase"]>;
  branchDiffSize?(base: string): Promise<Awaited<ReturnType<RemoteGit["branchDiffSize"]>> | "unsupported">;
  landed?(): Promise<Pick<import("@/types/session").Landed, "safe" | "head" | "branch"> | null>;
  prAssociations?(sessionId: string): Promise<{ associations: PrAssociation[]; discoveryOnly?: boolean; branchPrLinks?: boolean; pendingCreation?: boolean; pendingCreationUrls?: string[] }>;
  /** Machine only: clear a pending create's cleanup guard once its PR merged or closed. */
  reconcilePrCreation?(url: string): Promise<void>;
  linkBranchPr?(sessionId: string, url: string, branch: string): Promise<void>;
  unlinkPr?(sessionId: string, url: string): Promise<void>;
  /** Recent history, a commit-id cursor, or `baseBranch..HEAD` for branch-owned commits. */
  logCommits(from: string | null, limit: number): Promise<CommitInfo[]>;
  branches(): Promise<BranchInfo[]>;
  /** Resolves to a notice worth showing (e.g. what a reconciled push found), or null. */
  commit(message: string): Promise<string | null>;
  commitForPush?(message: string, branch: string, head: string): Promise<string>;
  push(branch?: string, head?: string): Promise<string | null>;
  pull(): Promise<string | null>;
  remoteUrl?(): Promise<string | null>;
  pullRebase?(): Promise<boolean>;
  fetch?(): Promise<string | null>;
  /** Local only: discarding in a cloud workspace is left to its terminal. */
  discard?(path: string, base?: string | null, oldPath?: string | null): Promise<void>;
  /** Local only: a merge left in progress, told apart file by file (#736). */
  unfinishedMerge?(): Promise<UnfinishedMerge | null>;
  /** Local only, with `unfinishedMerge`: commit or abort exactly the merge that was read. */
  commitMerge?(merge: UnfinishedMerge): Promise<void>;
  abortMerge?(merge: UnfinishedMerge): Promise<void>;
  /** Local only, with `unfinishedMerge`: resolve a conflicted file in place (PRO-293). */
  conflictFile?(merge: UnfinishedMerge, path: string): Promise<ConflictFile>;
  resolveConflict?(merge: UnfinishedMerge, file: ConflictFile, index: number, choice: ConflictChoice): Promise<ConflictFile>;
  markResolved?(merge: UnfinishedMerge, file: ConflictFile): Promise<void>;
  ghAvailable(): Promise<boolean>;
  /** Local connection setup; cloud credentials belong to the workspace. */
  githubStatus?(): Promise<GitHubConnectionStatus>;
  hasRemote?(): Promise<boolean>;
  addRemote?(url: string): Promise<void>;
  createRepository?(name: string, privateRepo: boolean): Promise<void>;
  /** Actions operations are optional for runtimes that cannot yet serve logs. */
  checkLog?(prUrl: string, checkUrl: string, failed: boolean): Promise<CheckLog>;
  checkAuthority?(): Promise<CheckAuthority>;
  rerunCheck?(prUrl: string, checkUrl: string, failed: boolean, authority: CheckAuthority): Promise<void>;
  prs(branch: string): Promise<PullRequest[]>;
  /** Review threads through this source's GitHub credentials, when supported. */
  reviewThreads?(url: string): import("./reviewThreads").ReviewThreadAccess;
  /** Durable transport locator, separate from the repository/PR URL identity. */
  prScope?: PrScope;
  prAccess?(association: PrAssociation): {
    read(): Promise<PullRequest>;
    ready(): Promise<void>;
    merge(method: "merge" | "squash" | "rebase" | "queue", head?: string): Promise<void>;
  };
  conversation?(pr: PullRequest, association?: PrAssociation): PrConversationAccess;
  createPr(input: RemotePrCreateInput): Promise<string | null>;
  createPrWithPush?(input: RemotePrCreateInput, head: string): Promise<string | null>;
  readyPr(number: number): Promise<void>;
  /** `head`, where given, pins the merge to that commit (a machine's or workspace's `git.prMerge`). */
  mergePr(number: number, method: "merge" | "squash" | "rebase" | "queue", head?: string): Promise<void>;
  setAutoMerge?(number: number, enable: boolean, method?: "merge" | "squash" | "rebase", url?: string): Promise<void>;
  /** Stacked pull requests detected from PR base chains (PRO-257). */
  prStack?(number: number): Promise<PrStack | null>;
  mergeStack?(entries: StackMergeEntry[], rootBase: string, method: "merge" | "squash" | "rebase"): Promise<MergeStackResult>;
  /** "Delete the branch after merge": only a local checkout can ask for it today. */
  deleteMergedBranch?(number: number, url?: string): Promise<void>;
  errorMessage(error: unknown): string;
}

const locals = new Map<string, GitSource>();

/** The local checkout at `cwd`, through the existing Tauri commands. */
export function localGitSource(cwd: string, authority?: CheckAuthority): GitSource {
  // Action-scoped readers must not enter the ordinary source cache.
  const known = authority ? undefined : locals.get(cwd);
  if (known) return known;
  const source: GitSource = {
    key: `local:${cwd}`,
    cloud: false,
    canWrite: true,
    workingChanges: (hideWhitespace) => git.workingChanges(cwd, hideWhitespace).then(([head, files]) => ({ head, files })),
    workingChangeSets: (hideWhitespace) => git.workingChangeSets(cwd, hideWhitespace).then(([head, index, staged, unstaged]) => ({ head, index, staged, unstaged })),
    stagePaths: (paths) => git.stagePaths(cwd, paths),
    unstagePaths: (paths) => git.unstagePaths(cwd, paths),
    unstageAll: () => git.unstageAll(cwd),
    applyHunk: (path, oldPath, index, reverse) => git.applyHunk(cwd, path, oldPath, index, reverse),
    hunkCount: (path, oldPath, staged) => git.hunkCount(cwd, path, oldPath, staged),
    generateCommitMessage: (agent) => git.generateCommitMessage(cwd, agent),
    reviewRange: (target, uncommitted) => api.reviewRange(cwd, target, uncommitted),
    changesBetween: (base, head, hideWhitespace) => api.changesBetween(cwd, base, head, hideWhitespace),
    fileContentsAt: (path, base, head) => api.fileContentsAt(cwd, path, base, head),
    fileContentsBatch: typeof api.fileContentsBatch === "function"
      ? (items, base, head) => api.fileContentsBatch(cwd, items, base, head)
      : undefined,
    mediaContentAt: (path, tree) => api.diffMediaContent(cwd, path, tree),
    workStatus: () => api.workStatus(cwd),
    landed: () => gh.landed(cwd),
    logCommits: (from, limit) => api.logCommits(cwd, from, limit),
    branches: () => api.listBranches(cwd),
    commit: (message) => git.commit(cwd, message).then(() => null),
    push: () => git.push(cwd).then(() => null),
    pull: () => git.pull(cwd).then(() => null),
    remoteUrl: () => git.remoteUrl(cwd),
    pullRebase: () => git.pullRebase(cwd),
    discard: (path, base, oldPath) => git.discard(cwd, path, base, oldPath),
    unfinishedMerge: () => git.unfinishedMerge(cwd),
    commitMerge: (merge) => git.commitMerge(cwd, merge.head, merge.mergeHead).then(() => undefined),
    abortMerge: (merge) => git.abortMerge(cwd, merge.head, merge.mergeHead),
    conflictFile: (merge, path) => git.conflictFile(cwd, merge.head, merge.mergeHead, path),
    resolveConflict: (merge, file, index, choice) => git.resolveConflict(cwd, merge.head, merge.mergeHead, file.path, file.version, index, choice),
    markResolved: (merge, file) => git.markResolved(cwd, merge.head, merge.mergeHead, file.path, file.version),
    ghAvailable: () => gh.available(),
    githubStatus: () => gh.connectionStatus(cwd),
    hasRemote: () => git.hasRemote(cwd),
    addRemote: (url) => git.addRemote(cwd, url),
    createRepository: (name, privateRepo) => gh.createRepository(cwd, name, privateRepo),
    checkLog: (prUrl, checkUrl, failed) => gh.checkLog(cwd, prUrl, checkUrl, failed),
    checkAuthority: () => gh.checkAuthority(),
    rerunCheck: (prUrl, checkUrl, failed, original) => gh.rerunCheck(cwd, prUrl, checkUrl, failed, original),
    prs: (branch) => gh.list(cwd, branch, authority),
    reviewThreads: (url) => ({
      read: () => gh.reviewThreads(url),
      file: reviewFileReader((snapshot) => gh.reviewFiles(url, snapshot.headOid, snapshot.baseOid)),
      resolve: (id, resolved) => gh.resolveReview(url, id, resolved),
      reply: (id, body) => gh.replyReview(url, id, body),
    }),
    prScope: { kind: "local", cwd },
    prAccess: (association) => {
      if (association.scope.kind !== "local") throw new Error("Reconnect this PR's cloud VM to refresh it.");
      return {
        read: () => gh.details(cwd, association.number, association.url, authority),
        ready: () => gh.ready(cwd, association.number, association.url),
        merge: (method, head) => gh.merge(cwd, association.number, method, association.url, head),
      };
    },
    conversation: (pr, association) => {
      if (association && association.scope.kind !== "local") throw new Error("Reconnect this PR's cloud VM to read its conversation.");
      return gh.conversation(pr.url);
    },
    createPr: ({ title, body, base, draft, sessionId }) => gh.create(cwd, title, body, base, draft, sessionId).then(() => null),
    readyPr: (number) => gh.ready(cwd, number),
    mergePr: (number, method, head) => gh.merge(cwd, number, method, undefined, head),
    setAutoMerge: (number, enable, method, url) => gh.setAutoMerge(cwd, number, enable, method, url),
    prStack: (number) => gh.stack(cwd, number),
    mergeStack: (entries, rootBase, method) => gh.mergeStack(cwd, entries, rootBase, method),
    deleteMergedBranch: (number, url) => gh.deleteBranch(cwd, number, url),
    errorMessage,
  };
  if (locals.size > 64) locals.clear();
  if (!authority) locals.set(cwd, source);
  return source;
}

export class MissingIdentityError extends Error {
  constructor() {
    super('Commits in a cloud VM carry your Git identity. Set it on this computer with git config --global user.name "…" and user.email "…".');
  }
}

/**
 * The runtime's own id of a session, when `sessionKey` names one of
 * `workspaceKey`'s: a cloud session of that workspace, or a machine session
 * of that machine project (`machine:<m>:<p>`, PRO-347). Null otherwise.
 */
export function runtimeSessionIn(workspaceKey: string, sessionKey: string): string | null {
  const machine = parseMachineKey(sessionKey);
  if (machine) return machine.sessionId && machine.projectId && machineProjectKey(machine.machineId, machine.projectId) === workspaceKey ? machine.sessionId : null;
  const parsed = parseCloudWorkspaceKey(sessionKey);
  return parsed?.sessionId && cloudWorkspaceKey(parsed.orgId, parsed.workspaceId) === workspaceKey ? parsed.sessionId : null;
}

/**
 * One repository of a cloud workspace, or of a machine project (its
 * `workspaceKey` is then `machine:<m>:<p>`). `author` is read when committing
 * (the person's own Git identity from this computer); the workspace's GitHub
 * credentials never leave the runtime.
 */
export function cloudGitSource(input: { workspaceKey: string; remote: RemoteGit; canWrite: boolean; author: () => Promise<GitAuthor | null>; sessionCheckout?: boolean }): GitSource {
  let servesBranchDiffSize = true;
  const { remote } = input;
  const fromMachine = !!parseMachineKey(input.workspaceKey);
  const canManageMachine = fromMachine && input.canWrite;
  const legacyUrlGuard = new WeakMap<PrAssociation, WorkspaceConnectionState>();
  function sessionIdOnRuntime(sessionId: string): string {
    const runtimeId = runtimeSessionIn(input.workspaceKey, sessionId);
    if (!runtimeId) throw new Error("This session belongs to a different workspace.");
    return runtimeId;
  }
  const createPr = async ({ title, body, base, draft, sessionId, branch }: RemotePrCreateInput, head?: string) => {
    const runtimeId = fromMachine && sessionId ? sessionIdOnRuntime(sessionId) : null;
    if (head !== undefined && !runtimeId) throw new Error("Publishing from the pull request form requires a machine session.");
    const request = { title, body, base, draft, ...(branch ? { branch } : {}) };
    const result = runtimeId ? await remote.createSessionPr({ ...request, sessionId: runtimeId }, head).catch((error: unknown) => {
      if (error instanceof WorkspaceRpcError && error.code === "method_not_found") {
        throw new WorkspaceRpcError("method_not_found", "Update the machine runtime to create a pull request for this session.", "git.prCreateForSession");
      }
      throw error;
    }) : await remote.createPr(request);
    if (runtimeId && result.existing && result.sessionAssociated === false) return `Pull request #${result.pr.number} is already open. Use Link existing branch PR to add it to this session.`;
    if (runtimeId && !result.sessionAssociated) {
      const open = `Pull request #${result.pr.number} is open on GitHub.`;
      return `${open} The machine could not verify that it belongs to this session.`;
    }
    if (sessionId && !fromMachine) await gh.associations(sessionId, [{ url: result.pr.url, number: result.pr.number, head: result.pr.head, scope: { kind: "cloud", workspace: input.workspaceKey, repo: remote.repo } }]);
    if (result.existing) return `Pull request #${result.pr.number} for this branch already exists; it is linked below, not duplicated.`;
    return result.reconciled ? `Created #${result.pr.number} (found on GitHub after the answer was lost).` : null;
  };
  const statusOf = async (): Promise<SourceStatus> => {
    const status = await remote.status();
    return {
      isRepo: true,
      dirty: status.dirty,
      branch: status.branch,
      upstream: status.upstream,
      ahead: status.ahead,
      behind: status.behind,
      defaultBranch: status.defaultBranch,
      aheadOfBase: status.aheadOfBase,
      head: status.head,
      conflicted: status.conflicted,
      operation: status.operation,
    };
  };
  return {
    key: `${input.workspaceKey}|${remote.repo}`,
    cloud: true,
    canWrite: input.canWrite,
    remoteClient: remote.client,
    remoteRepo: remote.repo,
    workingChanges: (hideWhitespace) => remote.workingChanges(hideWhitespace).then(({ head, files }) => ({ head, files })),
    workingChangeSets: async (hideWhitespace) => {
      const [{ head, files }, st] = await Promise.all([
        remote.workingChanges(hideWhitespace),
        remote.status().catch(() => null),
      ]);
      const statusByPath = new Map((st?.files ?? []).map((entry) => [entry.path, entry]));
      const staged: ChangedFile[] = [];
      const unstaged: ChangedFile[] = [];
      for (const file of files) {
        const entry = statusByPath.get(file.path);
        if (!entry) {
          unstaged.push(file);
          continue;
        }
        const isStaged = entry.index !== " " && entry.index !== "?";
        const isUnstaged = entry.worktree !== " " || entry.index === "?";
        if (isStaged) staged.push(file);
        if (isUnstaged || !isStaged) unstaged.push(file);
      }
      return { head, index: null, staged, unstaged };
    },
    ...(input.canWrite && {
      stagePaths: (paths: string[]) => remote.stage(paths).then(() => undefined),
      unstagePaths: (paths: string[]) => remote.unstage(paths).then(() => undefined),
      unstageAll: async () => {
        const st = await remote.status();
        const stagedPaths = st.files.filter((entry) => entry.index !== " " && entry.index !== "?").map((entry) => entry.path);
        if (stagedPaths.length > 0) await remote.unstage(stagedPaths);
      },
    }),
    reviewRange: (target, uncommitted) => remote.reviewRange(target, uncommitted),
    changesBetween: (base, head, hideWhitespace) => remote.changesBetween(base, head, hideWhitespace).then((answer) => {
      if (answer.truncated) throw new WorkspaceRpcError("response_truncated", "Too many changed files to load a complete comparison.", "git.changesBetween");
      return answer.files;
    }),
    fileContentsAt: (path, base, head) => remote.fileContents(path, base, head),
    mediaContentAt: (path, tree) => remote.mediaContent(path, tree),
    workStatus: statusOf,
    branchBase: (base) => remote.branchBase(base),
    branchDiffSize: async (base) => {
      if (!servesBranchDiffSize) return "unsupported";
      try {
        return await remote.branchDiffSize(base);
      } catch (error) {
        if (!(error instanceof WorkspaceRpcError) || error.code !== "method_not_found") throw error;
        servesBranchDiffSize = false;
        return "unsupported";
      }
    },
    landed: input.canWrite ? async () => {
      try { return await remote.prLanded(); }
      catch (error) {
        if (error instanceof WorkspaceRpcError && error.code === "method_not_found") return null;
        throw error;
      }
    } : undefined,
    logCommits: (from, limit) => remote.log(limit, from),
    branches: () => remote.branches().then((answer) => answer.branches),
    commit: async (message) => {
      const author = await input.author();
      if (!author) throw new MissingIdentityError();
      const st = await remote.status().catch(() => null);
      const hasStaged = Boolean(st?.files.some((entry) => entry.index !== " " && entry.index !== "?"));
      if (hasStaged) await remote.commit(message, author, { staged: true });
      else await remote.commit(message, author);
      return null;
    },
    commitForPush: async (message, branch, head) => {
      const author = await input.author();
      if (!author) throw new MissingIdentityError();
      const current = await statusOf();
      if (current.branch !== branch || current.head !== head) throw new Error("The checkout changed on the machine. Refresh and try again.");
      const committed = await remote.commitForPush(message, author, branch, head).catch((error: unknown) => {
        if (error instanceof WorkspaceRpcError && error.code === "method_not_found") {
          throw new Error("Update the machine runtime to use Commit and Push.");
        }
        throw error;
      });
      if (committed.branch !== branch || !committed.commit || committed.commit === head) {
        throw new Error("The machine's commit could not be verified on the selected branch. Check the checkout before pushing.");
      }
      return committed.commit;
    },
    push: async (branch, head) => {
      const result = await remote.push(branch, head).catch((error: unknown) => {
        if (head !== undefined && error instanceof WorkspaceRpcError && error.code === "method_not_found") {
          throw new Error("Update the machine runtime to push a confirmed commit.");
        }
        throw error;
      });
      if (head && result.head !== head) throw new Error("The pushed commit does not match the expected head. Refresh the branch before continuing.");
      if (!result.pushed) return `GitHub already has ${result.branch} at ${result.head.slice(0, 7)}; nothing was pushed again.`;
      return result.reconciled ? `Pushed ${result.branch} (confirmed with GitHub after the connection faltered).` : null;
    },
    pull: () => remote.pull().then(() => null),
    fetch: () => remote.fetch().then(() => null),
    ghAvailable: () => Promise.resolve(true),
    prs: (branch) => remote.prs(branch).then((answer) => answer.prs),
    prAssociations: async (sessionId) => {
      const runtimeId = sessionIdOnRuntime(sessionId);
      const connection = remote.client.connection;
      let response;
      try { response = await remote.prAssociations(runtimeId); }
      catch (error) {
        if (!(error instanceof WorkspaceRpcError) || error.code !== "method_not_found") throw error;
        // Older git/1 runtimes can list branch PRs but cannot prove session
        // ownership. Show those transiently, never persist them as associations.
        return { associations: fromMachine ? [] : await gh.associations(sessionId), discoveryOnly: true };
      }
      const runtimeRows = response.associations.map((entry) => ({
        url: entry.url, number: entry.number, head: entry.head,
        // Older machines omit provenance. Their entries can only be acted
        // on when discovered on the current branch.
        linked: entry.linked ?? (fromMachine ? true : undefined),
        scope: { kind: "cloud" as const, workspace: input.workspaceKey, repo: entry.repo ?? "" },
      }));
      // Older desktops stored ownership and read-through links identically.
      // Only the machine's current registry can provide association rows.
      if (fromMachine) {
        if (response.branchPrLinks && connection === remote.client.connection) {
          for (const entry of runtimeRows) legacyUrlGuard.set(entry, connection);
        }
        return {
          associations: runtimeRows, branchPrLinks: response.branchPrLinks,
          ...(response.pendingCreation ? { pendingCreation: true, pendingCreationUrls: response.pendingCreationUrls ?? [] } : {}),
        };
      }
      const cached = await gh.associations(sessionId, runtimeRows);
      // The cache may predate the linked bit.
      const linked = new Map(runtimeRows.map((entry) => [entry.url, entry.linked]));
      return { associations: cached.map((entry) => {
        const flag = linked.get(entry.url);
        return flag === undefined ? entry : { ...entry, linked: flag };
      }) };
    },
    ...(canManageMachine && input.sessionCheckout && {
      linkBranchPr: async (sessionId: string, url: string, branch: string) => {
        const result = await remote.linkBranchPr(sessionIdOnRuntime(sessionId), url, branch);
        if (!result.sessionAssociated) throw new Error("The machine did not save the pull request to this session.");
      },
    }),
    ...(canManageMachine && {
      unlinkPr: (sessionId: string, url: string) => remote.unlinkPr(sessionIdOnRuntime(sessionId), url).then(() => undefined),
      reconcilePrCreation: (url: string) => remote.reconcilePrCreation(url).then(() => undefined, (error: unknown) => {
        if (error instanceof WorkspaceRpcError && error.code === "method_not_found") throw new Error("Update the machine runtime to verify this pull request.");
        throw error;
      }),
    }),
    prScope: { kind: "cloud", workspace: input.workspaceKey, repo: remote.repo },
    prAccess: (association) => {
      if (association.scope.kind !== "cloud" || association.scope.workspace !== input.workspaceKey) throw new Error("Reconnect this PR's workspace to refresh it.");
      if (!association.scope.repo) throw new Error("This PR’s repository is unavailable in the workspace.");
      const repository = new RemoteGit(remote.client, association.scope.repo);
      const hasLegacyUrlGuard = () => legacyUrlGuard.has(association) && legacyUrlGuard.get(association) === remote.client.connection;
      const read = async () => {
        const { prs } = await repository.prs(association.head, association.number, repository.supportsPrUrl || hasLegacyUrlGuard() ? association.url : undefined);
        const pr = prs.find((pr) => pr.url.toLowerCase().replace(/\/$/, "") === association.url.toLowerCase().replace(/\/$/, ""));
        if (!pr) throw new Error(`GitHub did not return associated PR #${association.number}.`);
        return pr;
      };
      const writeTarget = async () => {
        if (repository.supportsPrUrl) return { target: association.url };
        const connection = remote.client.connection;
        if (hasLegacyUrlGuard()) return { target: association.number, url: association.url, connection };
        if (fromMachine && !association.url.toLowerCase().startsWith("https://github.com/")) {
          throw new Error("Update this machine's runtime to change an Enterprise pull request.");
        }
        // Older runtimes accept only a number. Check their current
        // route even if branch discovery already showed this PR in the UI.
        await read();
        return { target: association.number, connection };
      };
      return {
        read,
        ready: async () => {
          const { target, url, connection } = await writeTarget();
          await repository.readyPr(target, url, connection);
        },
        merge: async (method, head) => {
          const { target, url, connection } = await writeTarget();
          await repository.mergePr(target, method, head, url, connection);
        },
      };
    },
    conversation: (pr, association) => {
      if (!association) return remote.prConversation(pr.url);
      if (association.scope.kind !== "cloud" || association.scope.workspace !== input.workspaceKey || !association.scope.repo) throw new Error("Reconnect this PR's workspace to read its conversation.");
      return new RemoteGit(remote.client, association.scope.repo).prConversation(pr.url);
    },
    createPr,
    createPrWithPush: fromMachine ? createPr : undefined,
    readyPr: (number) => remote.readyPr(number).then(() => undefined),
    mergePr: (number, method, head) => remote.mergePr(number, method, head).then(() => undefined),
    errorMessage: (error) => (error instanceof MissingIdentityError ? error.message : gitErrorMessage(error)),
  };
}

let identity: Promise<GitAuthor | null> | null = null;

/** This person's Git identity, read once (and again after a miss). */
export function desktopGitIdentity(): Promise<GitAuthor | null> {
  if (!identity) {
    identity = api.gitIdentity().catch(() => null);
    void identity.then((found) => {
      if (!found) identity = null;
    });
  }
  return identity;
}
