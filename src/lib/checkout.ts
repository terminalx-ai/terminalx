import { isWindowsPath } from "@/lib/paths";
import type { SessionEntry, Workspace } from "@/types/session";

/**
 * Canonicalize a checkout path for equality lookups across POSIX and Windows:
 * strips trailing separators (preserving bare roots like `/` and `c:/`), and
 * normalizes separator direction and case on Windows drive and UNC paths.
 */
export function canonicalCheckoutPath(path: string): string {
  if (isWindowsPath(path)) {
    const normalized = path.replace(/\\/g, "/").toLowerCase();
    const trimmed = normalized.replace(/\/+$/, "");
    if (/^[a-z]:$/.test(trimmed) && trimmed.length < normalized.length) return `${trimmed}/`;
    return trimmed || normalized;
  }
  const trimmed = path.replace(/\/+$/, "");
  return trimmed || (path ? "/" : path);
}

interface WorkspaceIndex {
  length: number;
  main: Workspace | undefined;
  byPath: Map<string, Workspace>;
  mainByPath: Map<string, Workspace>;
  worktreeByPath: Map<string, Workspace>;
  byBranch: Map<string, Workspace>;
}

const workspaceIndexCache = new WeakMap<readonly Workspace[], WorkspaceIndex>();

/** Index a project's workspace listing once per array reference so per-session lookups stay O(1) while preserving first-match `.find()` order. */
function indexWorkspaces(workspaces: readonly Workspace[]): WorkspaceIndex {
  const cached = workspaceIndexCache.get(workspaces);
  if (cached && cached.length === workspaces.length) return cached;
  let main: Workspace | undefined;
  const byPath = new Map<string, Workspace>();
  const mainByPath = new Map<string, Workspace>();
  const worktreeByPath = new Map<string, Workspace>();
  const byBranch = new Map<string, Workspace>();
  for (let i = 0; i < workspaces.length; i++) {
    const workspace = workspaces[i];
    if (workspace.isMain && main === undefined) main = workspace;
    const key = canonicalCheckoutPath(workspace.path);
    if (!byPath.has(key)) byPath.set(key, workspace);
    if (workspace.isMain) {
      if (!mainByPath.has(key)) mainByPath.set(key, workspace);
    } else if (!worktreeByPath.has(key)) {
      worktreeByPath.set(key, workspace);
    }
    if (workspace.branch != null && !byBranch.has(workspace.branch)) {
      byBranch.set(workspace.branch, workspace);
    }
  }
  const index: WorkspaceIndex = { length: workspaces.length, main, byPath, mainByPath, worktreeByPath, byBranch };
  workspaceIndexCache.set(workspaces, index);
  return index;
}

/** First workspace in `workspaces` whose canonical path matches `path` (O(1) via WeakMap index). */
export function findCheckoutByPath(workspaces: readonly Workspace[] | undefined, path: string): Workspace | undefined {
  if (!workspaces?.length) return undefined;
  return indexWorkspaces(workspaces).byPath.get(canonicalCheckoutPath(path));
}

/** First main checkout (`isMain`) in `workspaces` (O(1) via WeakMap index). */
export function findMainCheckout(workspaces: readonly Workspace[] | undefined): Workspace | undefined {
  if (!workspaces?.length) return undefined;
  return indexWorkspaces(workspaces).main;
}

/** First workspace in `workspaces` checked out on `branch` (O(1) via WeakMap index). */
export function findCheckoutByBranch(workspaces: readonly Workspace[] | undefined, branch: string): Workspace | undefined {
  if (!workspaces?.length) return undefined;
  return indexWorkspaces(workspaces).byBranch.get(branch);
}

/**
 * What a session's own worktree has checked out now, as the last workspace
 * listing read it. An agent can switch the worktree to another branch, or to
 * a bare commit, in the middle of a conversation; the branch the session was
 * made on is then only where it started. Undefined for a session in the
 * project's shared checkout, or before the listing has the worktree.
 */
export function worktreeCheckout(session: SessionEntry, workspaces: Record<string, Workspace[]>): Workspace | undefined {
  if (!session.worktreeName || session.worktreeRemoved) return undefined;
  const list = workspaces[session.projectPath];
  if (!list?.length) return undefined;
  return indexWorkspaces(list).worktreeByPath.get(canonicalCheckoutPath(session.cwd));
}

/**
 * The project's own checkout, for a conversation that works in it rather than
 * in a worktree of its own: whatever is checked out there now, which another
 * conversation (or anyone at a terminal) may have switched.
 */
export function rootCheckout(session: SessionEntry, workspaces: Record<string, Workspace[]>): Workspace | undefined {
  if (session.worktreeName || session.worktreeRemoved) return undefined;
  const list = workspaces[session.projectPath];
  if (!list?.length) return undefined;
  return indexWorkspaces(list).mainByPath.get(canonicalCheckoutPath(session.cwd));
}

/**
 * Whether a session's worktree is still on the branch name drawn for it
 * (`calm-ember-panda`). Until somebody names a branch the conversation goes
 * by its title, as a chat does; it becomes a branch once it is on a real one.
 */
export function onPlaceholder(session: SessionEntry, workspaces: Record<string, Workspace[]>): boolean {
  return !!worktreeCheckout(session, workspaces)?.placeholder;
}

/** A checkout in a few words: its branch, else the commit it is detached at. */
export function checkoutLabel(checkout: Pick<Workspace, "branch" | "head">): string | null {
  if (checkout.branch) return checkout.branch;
  return checkout.head ? `detached at ${checkout.head.slice(0, 7)}` : null;
}

/**
 * The branch a conversation works on, as the sidebar names it. A chat's is
 * the branch of the repo it is linked to. A worktree has its branch to
 * itself, so it is what is checked out there now (its agent may have
 * switched it, or left it on a bare commit). A conversation in the project's
 * own checkout shares it, so its branch is the one its agent last worked on
 * (or started on), not wherever another conversation has since switched it.
 * A removed workspace's is the branch it had.
 */
export function conversationBranch(session: SessionEntry, chatsPath: string | null, workspaces: Record<string, Workspace[]>): string | null {
  if (chatsPath != null && canonicalCheckoutPath(session.projectPath) === canonicalCheckoutPath(chatsPath)) return session.link?.branch ?? null;
  if (session.worktreeRemoved) return session.removedWorkspace?.branch ?? null;
  if (session.worktreeName) {
    const own = worktreeCheckout(session, workspaces);
    return (own && checkoutLabel(own)) ?? session.branch ?? session.worktreeName;
  }
  const knownBranch = session.link?.branch ?? session.branch;
  if (knownBranch != null) return knownBranch;
  const checkout = findCheckoutByPath(workspaces[session.projectPath], session.cwd);
  return checkout?.branch ?? null;
}

const worktreeBaseSessionCache = new WeakMap<readonly SessionEntry[], { length: number; byPath: Map<string, SessionEntry> }>();

function worktreeBaseSessionFor(sessions: readonly SessionEntry[], path: string): SessionEntry | undefined {
  if (!sessions.length) return undefined;
  let cached = worktreeBaseSessionCache.get(sessions);
  if (!cached || cached.length !== sessions.length) {
    const byPath = new Map<string, SessionEntry>();
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      if (!session.worktreeBase?.commit) continue;
      const key = canonicalCheckoutPath(session.cwd);
      if (!byPath.has(key)) byPath.set(key, session);
    }
    cached = { length: sessions.length, byPath };
    worktreeBaseSessionCache.set(sessions, cached);
  }
  return cached.byPath.get(canonicalCheckoutPath(path));
}

/**
 * Whether the work on a checkout's branch is in the default branch. The
 * listing says `merged` only for a squash or rebase merge: a branch merged
 * with a merge commit reads `clean`, as does a new one with nothing of its
 * own yet, since either way its tip is already in the default branch's
 * history. Where a session made the worktree, the commit it started from
 * tells them apart: a clean checkout that has moved on from it had work of
 * its own, and that work is merged.
 */
export function branchMerged(workspace: Workspace, sessions: SessionEntry[]): boolean {
  if (workspace.isMain || !workspace.branch) return false;
  if (workspace.state === "merged") return true;
  if (workspace.state !== "clean" || !workspace.head) return false;
  const made = worktreeBaseSessionFor(sessions, workspace.path);
  return !!made?.worktreeBase && made.worktreeBase.commit !== workspace.head;
}
