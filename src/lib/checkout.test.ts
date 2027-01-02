import { describe, expect, it, vi } from "vitest";
import {
  branchMerged,
  canonicalCheckoutPath,
  checkoutLabel,
  conversationBranch,
  findCheckoutByBranch,
  findCheckoutByPath,
  findMainCheckout,
  onPlaceholder,
  rootCheckout,
  worktreeCheckout,
} from "./checkout";
import type { SessionEntry, Workspace } from "@/types/session";

const ws = (path: string, branch: string | null, isMain: boolean, patch: Partial<Workspace> = {}) =>
  ({
    path,
    name: path,
    branch,
    head: "abc1234567890",
    isMain,
    managed: !isMain,
    uncommitted: 0,
    additions: 0,
    deletions: 0,
    ...patch,
  }) as Workspace;

const workspaces = {
  "/repo": [ws("/repo", "dc/design-tweaks", true), ws("/repo/.raccoon/worktrees/calm", "fix/tabs", false)],
};
const session = (patch: Partial<SessionEntry>) =>
  ({ id: "s", projectPath: "/repo", cwd: "/repo", branch: "dc/panel-slide", ...patch }) as SessionEntry;

describe("checkout helpers", () => {
  it("reads the project's own checkout live for a conversation in it, not the branch it started on", () => {
    expect(rootCheckout(session({}), workspaces)?.branch).toBe("dc/design-tweaks");
    expect(worktreeCheckout(session({}), workspaces)).toBeUndefined();
  });

  it("leaves a worktree's conversation to its own worktree", () => {
    const inWorktree = session({ cwd: "/repo/.raccoon/worktrees/calm", worktreeName: "calm" });
    expect(rootCheckout(inWorktree, workspaces)).toBeUndefined();
    expect(worktreeCheckout(inWorktree, workspaces)?.branch).toBe("fix/tabs");
    expect(rootCheckout(session({ worktreeRemoved: true }), workspaces)).toBeUndefined();
  });

  it("canonicalizes POSIX trailing slashes and Windows drive/UNC separator and case differences", () => {
    expect(canonicalCheckoutPath("/repo/")).toBe("/repo");
    expect(canonicalCheckoutPath("/repo///")).toBe("/repo");
    expect(canonicalCheckoutPath("/")).toBe("/");
    expect(canonicalCheckoutPath("///")).toBe("/");
    expect(canonicalCheckoutPath("")).toBe("");
    // POSIX paths remain case-sensitive.
    expect(canonicalCheckoutPath("/Users/Dev/Repo")).not.toBe(canonicalCheckoutPath("/Users/dev/Repo"));
    // Windows drive and UNC paths normalize separators, trailing slashes, and case.
    expect(canonicalCheckoutPath("C:\\Users\\Dev\\Repo\\")).toBe("c:/users/dev/repo");
    expect(canonicalCheckoutPath("c:/users/dev/repo/")).toBe("c:/users/dev/repo");
    expect(canonicalCheckoutPath("C:\\")).toBe("c:/");
    expect(canonicalCheckoutPath("c:/")).toBe("c:/");
    expect(canonicalCheckoutPath("\\\\Server\\Share\\Repo\\")).toBe("//server/share/repo");
    expect(canonicalCheckoutPath("\\\\server\\share\\repo")).toBe("//server/share/repo");
  });

  it("matches trailing slashes and Windows C:\\ vs c:/ paths identically across all checkout lookups", () => {
    const winProject = "C:\\Users\\Dev\\Repo";
    const winMain = ws("C:\\Users\\Dev\\Repo\\", "main", true);
    const winWt = ws("C:\\Users\\Dev\\Repo\\.worktrees\\wt-1\\", "feat/win", false);
    const posixWt = ws("/repo/.raccoon/worktrees/calm/", "fix/tabs", false);
    const map: Record<string, Workspace[]> = {
      [winProject]: [winMain, winWt],
      "/repo": [ws("/repo/", "main", true), posixWt],
    };

    const winRootSession = session({ projectPath: winProject, cwd: "c:/users/dev/repo" });
    const winWtSession = session({ projectPath: winProject, cwd: "c:/users/dev/repo/.worktrees/wt-1", worktreeName: "wt-1" });
    const posixWtSession = session({ projectPath: "/repo", cwd: "/repo/.raccoon/worktrees/calm", worktreeName: "calm" });

    expect(rootCheckout(winRootSession, map)).toBe(winMain);
    expect(worktreeCheckout(winWtSession, map)).toBe(winWt);
    expect(worktreeCheckout(posixWtSession, map)).toBe(posixWt);
    expect(findCheckoutByPath(map[winProject], "c:/users/dev/repo/.worktrees/wt-1/")).toBe(winWt);
    expect(findMainCheckout(map[winProject])).toBe(winMain);
    expect(findCheckoutByBranch(map[winProject], "feat/win")).toBe(winWt);
    expect(conversationBranch(winWtSession, null, map)).toBe("feat/win");
  });

  it("preserves first-match precedence on duplicate paths, main checkouts, and branches", () => {
    const firstMain = ws("/repo", "main-first", true);
    const secondMain = ws("/repo/", "main-second", true);
    const firstWt = ws("/repo/.wt/a", "shared-branch", false);
    const secondWt = ws("/repo/.wt/a/", "other-branch", false);
    const thirdWt = ws("/repo/.wt/b", "shared-branch", false);
    // Main and non-main sharing the exact same canonical path stay cleanly separated for root vs worktree lookups.
    const samePathWorktree = ws("/repo", "wt-on-root", false);
    const list = [firstMain, secondMain, samePathWorktree, firstWt, secondWt, thirdWt];
    const map: Record<string, Workspace[]> = { "/repo": list };

    expect(findMainCheckout(list)).toBe(firstMain);
    expect(findCheckoutByPath(list, "/repo/")).toBe(firstMain);
    expect(findCheckoutByPath(list, "/repo/.wt/a")).toBe(firstWt);
    expect(findCheckoutByBranch(list, "shared-branch")).toBe(firstWt);
    expect(rootCheckout(session({ cwd: "/repo/" }), map)).toBe(firstMain);
    expect(worktreeCheckout(session({ cwd: "/repo/", worktreeName: "root-wt" }), map)).toBe(samePathWorktree);
    expect(worktreeCheckout(session({ cwd: "/repo/.wt/a/", worktreeName: "a" }), map)).toBe(firstWt);
  });

  it("handles detached HEAD, removed worktrees, placeholders, chats, and merged branches accurately", () => {
    const detached = ws("/repo/.wt/detached", null, false, { head: "deadbeef12345" });
    const placeholder = ws("/repo/.wt/place", "calm-ember-panda", false, { placeholder: true });
    const cleanMerged = ws("/repo/.wt/clean-merged", "feat/merged", false, { state: "clean", head: "2222222" });
    const cleanFresh = ws("/repo/.wt/clean-fresh", "feat/fresh", false, { state: "clean", head: "1111111" });
    const squashMerged = ws("/repo/.wt/squash", "feat/squash", false, { state: "merged", head: "3333333" });
    const map: Record<string, Workspace[]> = {
      "/repo": [ws("/repo", "main", true), detached, placeholder, cleanMerged, cleanFresh, squashMerged],
    };

    const detachedSession = session({ cwd: "/repo/.wt/detached", worktreeName: "detached", branch: "old-branch" });
    expect(checkoutLabel(detached)).toBe("detached at deadbee");
    expect(conversationBranch(detachedSession, null, map)).toBe("detached at deadbee");

    const removedSession = session({
      cwd: "/repo/.wt/detached",
      worktreeName: "detached",
      worktreeRemoved: true,
      removedWorkspace: { name: "detached", path: "/repo/.wt/detached", branch: "feat/gone" },
    });
    expect(worktreeCheckout(removedSession, map)).toBeUndefined();
    expect(conversationBranch(removedSession, null, map)).toBe("feat/gone");

    expect(onPlaceholder(session({ cwd: "/repo/.wt/place", worktreeName: "place" }), map)).toBe(true);
    expect(onPlaceholder(detachedSession, map)).toBe(false);

    const chatSession = session({ projectPath: "/store/Chats/", cwd: "/store/Chats/", branch: "ignored", link: { path: "/repo", branch: "feat/chat" } });
    expect(conversationBranch(chatSession, "/store/Chats", map)).toBe("feat/chat");

    const sessions: SessionEntry[] = [
      session({ id: "a", cwd: "/repo/.wt/clean-merged/", worktreeBase: { commit: "1111111", fetched: false, warning: null } }),
      session({ id: "b", cwd: "/repo/.wt/clean-merged", worktreeBase: { commit: "2222222", fetched: false, warning: null } }),
      session({ id: "c", cwd: "/repo/.wt/clean-fresh", worktreeBase: { commit: "1111111", fetched: false, warning: null } }),
    ];
    // First-match session for clean-merged started at 1111111 !== 2222222, so it counts as merged.
    expect(branchMerged(cleanMerged, sessions)).toBe(true);
    expect(branchMerged(cleanFresh, sessions)).toBe(false);
    expect(branchMerged(squashMerged, sessions)).toBe(true);
    expect(branchMerged(ws("/repo", "main", true, { state: "merged" }), sessions)).toBe(false);

    // Replacing the sessions array invalidates the cached worktreeBase index.
    const nextSessions = [sessions[1], sessions[2]];
    expect(branchMerged(cleanMerged, nextSessions)).toBe(false);
  });

  it("indexes a 3,000-worktree monorepo once in O(1) per lookup and invalidates on array replacement", () => {
    const projectPath = "/repos/monorepo";
    const list: Workspace[] = [ws(projectPath, "main", true)];
    const entries: SessionEntry[] = [];
    for (let i = 0; i < 3000; i++) {
      const wtPath = `${projectPath}/.worktrees/wt-${i}`;
      list.push(ws(wtPath, `feat/task-${i}`, false));
      entries.push(session({ id: `s-${i}`, projectPath, cwd: wtPath, worktreeName: `wt-${i}`, branch: `old-${i}` }));
    }
    const map: Record<string, Workspace[]> = { [projectPath]: list };
    const findSpy = vi.spyOn(list, "find");

    const t0 = performance.now();
    for (let i = 0; i < entries.length; i++) {
      expect(worktreeCheckout(entries[i], map)?.branch).toBe(`feat/task-${i}`);
      expect(conversationBranch(entries[i], "/store/Chats", map)).toBe(`feat/task-${i}`);
      expect(findCheckoutByPath(list, entries[i].cwd)?.branch).toBe(`feat/task-${i}`);
      expect(findCheckoutByBranch(list, `feat/task-${i}`)?.path).toBe(entries[i].cwd);
    }
    const elapsedMs = performance.now() - t0;

    expect(findSpy).not.toHaveBeenCalled();
    expect(findMainCheckout(list)?.path).toBe(projectPath);
    expect(elapsedMs).toBeLessThan(150);

    // Replacing the workspace array rebuilds the index and reflects updated branches immediately.
    const updatedList = list.map((entry, idx) => (idx === 1 ? { ...entry, branch: "feat/renamed-0" } : entry));
    const updatedMap: Record<string, Workspace[]> = { [projectPath]: updatedList };
    expect(worktreeCheckout(entries[0], updatedMap)?.branch).toBe("feat/renamed-0");
    expect(findCheckoutByBranch(updatedList, "feat/renamed-0")?.path).toBe(entries[0].cwd);
  });
});
