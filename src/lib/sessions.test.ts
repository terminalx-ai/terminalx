import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, Workspace } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return () => mocks.listeners.delete(event);
  }),
}));

let sessions: typeof import("./sessions");

const projectPath = "/repos/raccoon";
const worktreePath = "/repos/raccoon/.raccoon/worktrees/issue-67";
const main: Workspace = {
  path: projectPath,
  name: "raccoon",
  branch: "main",
  head: "abc1234",
  isMain: true,
  managed: false,
  uncommitted: 0,
  additions: 0,
  deletions: 0,
  unpushed: 0,
  ahead: 0,
  behind: 0,
};
const worktree: Workspace = {
  ...main,
  path: worktreePath,
  name: "issue-67",
  branch: "raccoon/issue-67",
  isMain: false,
  managed: true,
};
const attached: SessionEntry = {
  id: "session-67",
  projectPath,
  cwd: worktreePath,
  worktreeName: "issue-67",
  branch: "raccoon/issue-67",
  baseRef: "main",
  worktreeRemoved: false,
  title: "Fix stale workspace",
  created: "2026-09-04T00:00:00.000Z",
  modified: "2026-09-04T00:00:00.000Z",
  archived: false,
  pinned: false,
  tabs: [
    {
      id: "tab-with-transcript",
      harness: "codex",
      model: "gpt-5",
      permissionMode: "auto",
      status: "idle",
      created: "2026-09-04T00:00:00.000Z",
      modified: "2026-09-04T00:00:00.000Z",
    },
  ],
  activeTab: "tab-with-transcript",
};

beforeEach(async () => {
  vi.resetModules();
  mocks.listeners.clear();
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: projectPath, name: "Raccoon" }], lastSelected: projectPath };
    if (command === "list_sessions") return [attached];
    if (command === "list_harnesses") return [];
    if (command === "list_workspaces") return [main, worktree];
    throw new Error(`Unexpected command: ${command}`);
  });
  sessions = await import("./sessions");
  await sessions.bootSessions();
  await sessions.refreshWorkspaces(projectPath);
});

describe("the history a switch holds for a tab", () => {
  it("is kept while its closed tab can be reopened, and let go once the tab is gone for good", async () => {
    const tab = attached.tabs[0];
    const handoffs = await import("./pendingHandoffs");
    for (const id of [tab.id, "closed", "gone"]) handoffs.holdHandoff(id, `history of ${id}`);
    const closed = (ids: string[]) => mocks.listeners.get("tab_state_changed")!({ payload: { workspaces: {}, closed: ids.map((id) => ({ sessionId: attached.id, tab: { ...tab, id }, closedAt: "" })) } });
    vi.useFakeTimers();
    try {
      // The session drops the tab before the backend says it kept it.
      sessions.upsertSession({ ...attached });
      closed(["closed"]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect([tab.id, "closed", "gone"].map((id) => handoffs.pendingHandoff(id))).toEqual([`history of ${tab.id}`, "history of closed", undefined]);
      closed([]);
      sessions.upsertSession({ ...attached });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(handoffs.pendingHandoff("closed")).toBeUndefined();
      expect(handoffs.pendingHandoff(tab.id)).toBeTruthy();
    } finally {
      vi.useRealTimers();
      handoffs.resetPendingHandoffs();
    }
  });
});

describe("batched unread state", () => {
  it("marks changed tabs across rows in one bridge call and keeps unchanged rows", async () => {
    const first: SessionEntry = { ...attached, tabs: [
      { ...attached.tabs[0], id: "done", status: "completed" },
      { ...attached.tabs[0], id: "waiting", status: "waiting", markedUnread: true },
      { ...attached.tabs[0], id: "read" },
    ] };
    const second: SessionEntry = { ...attached, id: "second", tabs: [{ ...attached.tabs[0], markedUnread: true }] };
    const unchanged: SessionEntry = { ...attached, id: "unchanged" };
    for (const row of [first, second, unchanged]) sessions.upsertSession(row);
    const kept = sessions.getSessionStore().sessions.find((row) => row.id === "unchanged");
    const saved = [first, second].map((row) => ({ ...row, tabs: row.tabs.map((tab) => ({ ...tab, markedUnread: false, status: tab.status === "completed" ? "idle" as const : tab.status })) }));
    mocks.invoke.mockClear();
    mocks.invoke.mockResolvedValue(saved);

    await sessions.setSessionUnread([first.id, second.id, first.id, "unchanged", "missing"], false);

    expect(mocks.invoke.mock.calls).toEqual([["set_tabs_unread", { tabs: [
      { sessionId: first.id, tabId: "done" },
      { sessionId: first.id, tabId: "waiting" },
      { sessionId: second.id, tabId: second.tabs[0].id },
    ], unread: false }]]);
    expect(sessions.getSessionStore().sessions.find((row) => row.id === first.id)?.tabs).toEqual(saved[0].tabs);
    expect(sessions.getSessionStore().sessions.find((row) => row.id === "unchanged")).toBe(kept);
    await sessions.setSessionUnread([first.id, second.id, "unchanged"], false);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("restores reminders on active tabs for undo and falls back to the first tab", async () => {
    const first = { ...attached, activeTab: "active", tabs: [{ ...attached.tabs[0] }, { ...attached.tabs[0], id: "active", status: "in_progress" as const }] };
    const second = { ...attached, id: "second", activeTab: "missing" };
    sessions.upsertSession(first);
    sessions.upsertSession(second);
    sessions.upsertSession({ ...attached, id: "empty", tabs: [] });
    mocks.invoke.mockClear();
    mocks.invoke.mockResolvedValue([]);
    await sessions.setSessionUnread([first.id, second.id, "empty"], true);
    expect(mocks.invoke.mock.calls).toEqual([["set_tabs_unread", { tabs: [
      { sessionId: first.id, tabId: "active" },
      { sessionId: second.id, tabId: second.tabs[0].id },
    ], unread: true }]]);
  });

  it("does nothing for empty or already matching selections and does not acknowledge failed saves", async () => {
    mocks.invoke.mockClear();
    await sessions.setSessionUnread([], false);
    await sessions.setSessionUnread([attached.id, "missing"], false);
    sessions.upsertSession({ ...attached, tabs: [{ ...attached.tabs[0], markedUnread: true }] });
    await sessions.setSessionUnread([attached.id], true);
    expect(mocks.invoke).not.toHaveBeenCalled();
    const before = sessions.getSessionStore().sessions;
    mocks.invoke.mockRejectedValue(new Error("save failed"));
    await expect(sessions.setSessionUnread([attached.id], false)).rejects.toThrow("save failed");
    expect(sessions.getSessionStore().sessions).toBe(before);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });
});

describe("worktree deletion events", () => {
  it("reopens the retained session and tabs in the restored checkout", async () => {
    sessions.upsertSession({ ...attached, cwd: projectPath, worktreeRemoved: true, archived: true });
    const preview = { projectPath, path: worktreePath, branch: attached.branch!, commit: "a".repeat(40), needsBranch: null, suggestedBranch: "restored", legacy: false, sessionIds: [attached.id] };
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "restore_workspace") return [attached];
      if (command === "list_workspaces") return [main, worktree];
      if (command === "list_harnesses") return [];
      throw new Error(`Unexpected command: ${command}`);
    });
    await sessions.restoreWorkspace(attached.id, preview, null);
    expect(mocks.invoke).toHaveBeenCalledWith("restore_workspace", { sessionId: attached.id, expected: preview, newBranch: null, detached: false });
    expect(sessions.getSessionStore().selectedSessionId).toBe(attached.id);
    expect(sessions.getSessionStore().sessions).toEqual([attached]);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "send_message")).toBe(false);
  });

  it("forgets sessions the backend deleted with their worktree and removes the cached workspace", async () => {
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main, worktree]);
    sessions.selectSession(attached.id);

    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_workspaces") return [main];
      if (command === "list_harnesses") return [];
      throw new Error(`Unexpected command: ${command}`);
    });

    mocks.listeners.get("session_deleted")?.({ payload: attached.id });
    mocks.listeners.get("workspaces_changed")?.({ payload: projectPath });
    await vi.waitFor(() => expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]));

    expect(sessions.getSessionStore().sessions).toEqual([]);
    expect(sessions.getSessionStore().selectedSessionId).toBeNull();
  });

  it("removes the sessions a workspace deletion returns and keeps the rest", async () => {
    const other: SessionEntry = { ...attached, id: "session-main", cwd: projectPath, worktreeName: null, branch: "main", title: "On main" };
    sessions.upsertSession(other);
    sessions.selectSession(other.id);
    let resolveList!: (workspaces: Workspace[]) => void;
    const pendingList = new Promise<Workspace[]>((resolve) => {
      resolveList = resolve;
    });
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "remove_workspace") return { sessions: [attached], keptBranch: null, rescuedBranch: null };
      if (command === "list_workspaces") return pendingList;
      if (command === "list_harnesses") return [];
      throw new Error(`Unexpected command: ${command}`);
    });

    // removeWorkspace resolves immediately after remove_workspace without blocking on list_workspaces.
    await sessions.removeWorkspace(projectPath, worktreePath, { keepSessions: false, deleteBranch: true, confirmedDigest: null, expectedSessions: [] });

    expect(mocks.invoke).toHaveBeenCalledWith("remove_workspace", { projectPath, path: worktreePath, keepSessions: false, deleteBranch: true, confirmedDigest: null, expectedSessions: [] });
    expect(sessions.getSessionStore().sessions.map((session) => session.id)).toEqual([other.id]);
    expect(sessions.getSessionStore().selectedSessionId).toBe(other.id);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]);
    resolveList([main]);
    await pendingList;
  });

  it("removes the cached workspace when no session was attached", async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_sessions") return [];
      if (command === "list_workspaces") return [main];
      if (command === "list_harnesses") return [];
      throw new Error(`Unexpected command: ${command}`);
    });
    await sessions.refreshSessions();
    expect(sessions.getSessionStore().sessions).toEqual([]);

    mocks.listeners.get("workspaces_changed")?.({ payload: projectPath });
    await vi.waitFor(() => expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]));
  });

  it("does not let an older refresh restore a workspace after deletion", async () => {
    let resolveOlder!: (workspaces: Workspace[]) => void;
    let resolveDeletion!: (workspaces: Workspace[]) => void;
    const older = new Promise<Workspace[]>((resolve) => {
      resolveOlder = resolve;
    });
    const deletion = new Promise<Workspace[]>((resolve) => {
      resolveDeletion = resolve;
    });
    mocks.invoke.mockImplementationOnce(() => older).mockImplementationOnce(() => deletion);

    const pendingOlder = sessions.refreshWorkspaces(projectPath);
    mocks.listeners.get("workspaces_changed")?.({ payload: projectPath });
    resolveDeletion([main]);
    await vi.waitFor(() => expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]));

    resolveOlder([main, worktree]);
    await pendingOlder;
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]);
  });
});

describe("workspace lists asked for while one is being read", () => {
  const lists = () => mocks.invoke.mock.calls.filter(([command]) => command === "list_workspaces").length;

  it("share one more read, which began after they asked", async () => {
    let endFirst!: (workspaces: Workspace[]) => void;
    const first = new Promise<Workspace[]>((resolve) => { endFirst = resolve; });
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementationOnce(() => first).mockImplementation(async () => [main]);

    const running = sessions.refreshWorkspaces(projectPath);
    const asked = Array.from({ length: 5 }, () => sessions.refreshWorkspaces(projectPath));
    expect(lists()).toBe(1);
    endFirst([main, worktree]);
    await running;
    await Promise.all(asked);
    expect(lists()).toBe(2);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]);
    expect(sessions.getSessionStore().workspacesLoading[projectPath]).toBe(false);

    await sessions.refreshWorkspaces(projectPath);
    expect(lists()).toBe(3);
  });

  it("are read after one that failed, and do not wait for another project's", async () => {
    let failFirst!: (error: Error) => void;
    const first = new Promise<Workspace[]>((_, reject) => { failFirst = reject; });
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementationOnce(() => first).mockImplementation(async () => [main]);

    void sessions.refreshWorkspaces(projectPath);
    const asked = sessions.refreshWorkspaces(projectPath);
    await sessions.refreshWorkspaces("/repos/other");
    expect(lists()).toBe(2);
    failFirst(new Error("Git gave no answer"));
    await asked;
    expect(lists()).toBe(3);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]);
  });
});

describe("scoped single-workspace refresh", () => {
  const lists = () => mocks.invoke.mock.calls.filter(([command]) => command === "list_workspaces").length;
  const singles = () => mocks.invoke.mock.calls.filter(([command]) => command === "get_workspace");

  it("patches only the targeted worktree without calling full list_workspaces when already loaded", async () => {
    const updatedWorktree: Workspace = { ...worktree, branch: "feat/new-branch", uncommitted: 2, additions: 5, deletions: 1, unpushed: 1 };
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string, args?: { projectPath?: string; path?: string }) => {
      if (command === "get_workspace" && args?.projectPath === projectPath && args?.path === worktreePath) return updatedWorktree;
      throw new Error(`Unexpected command: ${command}`);
    });

    await sessions.refreshWorkspace(projectPath, worktreePath);

    expect(lists()).toBe(0);
    expect(singles()).toEqual([["get_workspace", { projectPath, path: worktreePath }]]);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main, updatedWorktree]);
  });

  it("falls back to full list_workspaces when the project is unloaded or the worktree path is unknown", async () => {
    const otherProject = "/repos/unloaded";
    const otherMain: Workspace = { ...main, path: otherProject, name: "unloaded" };
    const extraWorktree: Workspace = { ...worktree, path: `${projectPath}/.raccoon/worktrees/brand-new`, name: "brand-new" };
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string, args?: { projectPath?: string }) => {
      if (command === "list_workspaces" && args?.projectPath === otherProject) return [otherMain];
      if (command === "list_workspaces" && args?.projectPath === projectPath) return [main, worktree, extraWorktree];
      throw new Error(`Unexpected command: ${command}`);
    });

    await sessions.refreshWorkspace(otherProject, otherProject);
    await sessions.refreshWorkspace(projectPath, extraWorktree.path);

    expect(singles()).toEqual([]);
    expect(lists()).toBe(2);
    expect(sessions.getSessionStore().workspaces[otherProject]).toEqual([otherMain]);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main, worktree, extraWorktree]);
  });

  it("falls back to full list_workspaces when get_workspace returns null or fails", async () => {
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_workspace") return null;
      if (command === "list_workspaces") return [main];
      throw new Error(`Unexpected command: ${command}`);
    });

    await sessions.refreshWorkspace(projectPath, worktreePath);
    expect(singles()).toHaveLength(1);
    expect(lists()).toBe(1);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]);

    // Also fall back gracefully if an older runtime rejects unknown command `get_workspace`.
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_workspace") throw new Error("Command get_workspace not found");
      if (command === "list_workspaces") return [{ ...main, uncommitted: 3 }];
      throw new Error(`Unexpected command: ${command}`);
    });

    await sessions.refreshWorkspace(projectPath, projectPath);
    expect(singles()).toHaveLength(1);
    expect(lists()).toBe(1);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([{ ...main, uncommitted: 3 }]);
  });

  it("coalesces overlapping refreshes of the same worktree and lets a newer full refresh win", async () => {
    let resolveFirst!: (ws: Workspace | null) => void;
    const first = new Promise<Workspace | null>((resolve) => { resolveFirst = resolve; });
    const latest: Workspace = { ...worktree, uncommitted: 4 };
    mocks.invoke.mockClear();
    mocks.invoke
      .mockImplementationOnce(() => first)
      .mockImplementation(async (command: string) => {
        if (command === "get_workspace") return latest;
        if (command === "list_workspaces") return [main];
        throw new Error(`Unexpected command: ${command}`);
      });

    const running = sessions.refreshWorkspace(projectPath, worktreePath);
    const queued = Array.from({ length: 4 }, () => sessions.refreshWorkspace(projectPath, worktreePath));
    expect(singles()).toHaveLength(1);
    resolveFirst({ ...worktree, uncommitted: 1 });
    await running;
    await Promise.all(queued);
    expect(singles()).toHaveLength(2);
    expect(lists()).toBe(0);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main, latest]);

    // A full workspaces_changed arriving while get_workspace is in flight supersedes it.
    let resolveStaleSingle!: (ws: Workspace | null) => void;
    const staleSingle = new Promise<Workspace | null>((resolve) => { resolveStaleSingle = resolve; });
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_workspace") return staleSingle;
      if (command === "list_workspaces") return [main];
      throw new Error(`Unexpected command: ${command}`);
    });

    const pendingSingle = sessions.refreshWorkspace(projectPath, worktreePath);
    mocks.listeners.get("workspaces_changed")?.({ payload: projectPath });
    await vi.waitFor(() => expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]));

    resolveStaleSingle({ ...worktree, uncommitted: 9 });
    await pendingSingle;
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]);
  });

  it("applies concurrent single-worktree refreshes for different worktrees without clobbering each other", async () => {
    const wtA = { ...worktree, path: `${projectPath}/.raccoon/worktrees/a`, name: "a" };
    const wtB = { ...worktree, path: `${projectPath}/.raccoon/worktrees/b`, name: "b" };
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_workspaces") return [main, wtA, wtB];
      throw new Error(`Unexpected command: ${command}`);
    });
    await sessions.refreshWorkspaces(projectPath);

    let resolveA!: (ws: Workspace | null) => void;
    let resolveB!: (ws: Workspace | null) => void;
    const pA = new Promise<Workspace | null>((resolve) => { resolveA = resolve; });
    const pB = new Promise<Workspace | null>((resolve) => { resolveB = resolve; });
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string, args?: { path?: string }) => {
      if (command === "get_workspace" && args?.path === wtA.path) return pA;
      if (command === "get_workspace" && args?.path === wtB.path) return pB;
      throw new Error(`Unexpected command: ${command}`);
    });

    const rA = sessions.refreshWorkspace(projectPath, wtA.path);
    const rB = sessions.refreshWorkspace(projectPath, wtB.path);
    const nextA = { ...wtA, uncommitted: 2 };
    const nextB = { ...wtB, unpushed: 3 };
    resolveB(nextB);
    await rB;
    resolveA(nextA);
    await rA;

    expect(lists()).toBe(0);
    expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main, nextA, nextB]);
  });
});

describe("cloud workspace selection (PRO-58)", () => {
  it("shows a cloud workspace until another session or view is chosen", () => {
    sessions.selectCloudWorkspace("cloud:org-a:ws-1");
    expect(sessions.getSessionStore().selectedCloudWorkspace).toBe("cloud:org-a:ws-1");
    expect(sessions.getSessionStore().selectedSessionId).toBeNull();
    sessions.openIssues();
    expect(sessions.getSessionStore().selectedCloudWorkspace).toBeNull();
    sessions.selectCloudWorkspace("cloud:org-a:ws-1");
    sessions.selectSession(null);
    expect(sessions.getSessionStore().selectedCloudWorkspace).toBeNull();
    sessions.selectCloudWorkspace("cloud:org-a:ws-1");
    // Focusing a local project in the sidebar is not navigation away.
    sessions.selectProjectInSidebar(null);
    expect(sessions.getSessionStore().selectedCloudWorkspace).toBe("cloud:org-a:ws-1");
  });
});

describe("a session's terminals", () => {
  async function withTerminals() {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (["pty_spawn", "pty_kill", "list_harnesses"].includes(command)) return command === "list_harnesses" ? [] : undefined;
      if (command === "list_workspaces") return [main, worktree];
      throw new Error(`Unexpected command: ${command}`);
    });
    const terminal = await import("./terminal");
    const shell = await terminal.openTerminal(attached.id, worktreePath);
    await terminal.adoptPane({ id: "tab:tab-with-transcript", sessionId: attached.id, title: "Agent", hidden: true, owned: true });
    const other = await terminal.openTerminal("another-session", projectPath);
    const killed = () => mocks.invoke.mock.calls.filter(([command]) => command === "pty_kill").map(([, args]) => (args as { id: string }).id);
    const panes = () => terminal.getTerminalState().panes.map((pane) => pane.id);
    return { shell, other, killed, panes };
  }

  it("are closed when the backend says the session was deleted", async () => {
    const { shell, other, killed, panes } = await withTerminals();
    mocks.listeners.get("session_deleted")?.({ payload: attached.id });
    expect(panes()).toEqual([other.id]);
    expect(killed().sort()).toEqual([shell.id, "tab:tab-with-transcript"].sort());
  });

  it("lose the shells, and keep the agent's pane, when the session's worktree is removed", async () => {
    const { shell, other, killed, panes } = await withTerminals();
    mocks.listeners.get("session_updated")?.({ payload: { ...attached, worktreeRemoved: true } });
    await vi.waitFor(() => expect(panes()).toEqual(["tab:tab-with-transcript", other.id]));
    expect(killed()).toEqual([shell.id]);
    // Said again (any later update of the same session): nothing more to close.
    mocks.listeners.get("session_updated")?.({ payload: { ...attached, worktreeRemoved: true, title: "Renamed" } });
    await Promise.resolve();
    expect(killed()).toEqual([shell.id]);
  });
});

describe("an agent tab's terminal", () => {
  async function withAgentPane() {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_workspaces") return [main, worktree];
      if (command === "list_harnesses") return [];
      if (command === "remove_tab") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });
    const terminal = await import("./terminal");
    await terminal.adoptPane({ id: "tab:tab-with-transcript", sessionId: attached.id, title: "Agent", hidden: true, owned: true });
    const dispose = vi.fn();
    terminal.getInstance("tab:tab-with-transcript", () => ({ el: document.createElement("div"), term: { write: vi.fn(), dispose }, fit: {} }) as never);
    return { terminal, dispose };
  }

  it("is dropped when the tab is closed here", async () => {
    const { terminal, dispose } = await withAgentPane();
    await sessions.removeTab(attached.id, "tab-with-transcript");
    await Promise.resolve();
    expect(sessions.getSessionStore().sessions[0].tabs).toEqual([]);
    expect(terminal.getTerminalState().panes).toEqual([]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("is dropped when the backend says the session no longer has the tab", async () => {
    const { terminal, dispose } = await withAgentPane();
    mocks.listeners.get("session_updated")?.({ payload: { ...attached, tabs: [], activeTab: null } });
    await Promise.resolve();
    expect(terminal.getTerminalState().panes).toEqual([]);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("is kept through an update that keeps the tab", async () => {
    const { terminal, dispose } = await withAgentPane();
    mocks.listeners.get("session_updated")?.({ payload: { ...attached, title: "Renamed" } });
    await Promise.resolve();
    expect(terminal.getTerminalState().panes.map((pane) => pane.id)).toEqual(["tab:tab-with-transcript"]);
    expect(dispose).not.toHaveBeenCalled();
  });
});

describe("a refreshed session list", () => {
  it("drops the terminals of the tabs and sessions that are no longer in it", async () => {
    const other: SessionEntry = { ...attached, id: "other-session", tabs: [], activeTab: null };
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_workspaces") return [main, worktree];
      if (command === "list_harnesses" ) return [];
      if (command === "pty_spawn" || command === "pty_kill") return undefined;
      // The tab was closed and the other session deleted somewhere this window heard nothing of.
      if (command === "list_sessions") return [{ ...attached, tabs: [], activeTab: null }];
      throw new Error(`Unexpected command: ${command}`);
    });
    sessions.upsertSession(other);
    const terminal = await import("./terminal");
    await terminal.adoptPane({ id: "tab:tab-with-transcript", sessionId: attached.id, title: "Agent", hidden: true, owned: true });
    const kept = await terminal.openTerminal(attached.id, worktreePath);
    await terminal.openTerminal(other.id, projectPath);

    await sessions.refreshSessions();
    await Promise.resolve();

    expect(terminal.getTerminalState().panes.map((pane) => pane.id)).toEqual([kept.id]);
  });
});

describe("new chat", () => {
  it("creates an ordinary session in Chats on send, without the disposable quick-chat kind", async () => {
    const chatsPath = "/Users/me/.raccoon/Chats";
    const chat: SessionEntry = { ...attached, id: "ordinary-chat", projectPath: chatsPath, cwd: chatsPath, branch: null, worktreeName: null };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command, args) => command === "chats_dir" ? Promise.resolve(chatsPath)
      : command === "create_session" ? Promise.resolve(chat) : original(command, args));
    const tab = { harness: "codex", model: "gpt-6-astra", effort: "high", permissionMode: "bypassPermissions" };
    const saved = await sessions.createChat({ title: "Keep this chat", tab });
    expect(mocks.invoke).toHaveBeenCalledWith("create_session", { req: { projectPath: chatsPath, cwd: chatsPath, title: "Keep this chat", useWorktree: false, tab } });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "create_quick_chat" || command === "add_project")).toBe(false);
    expect(saved.kind).toBeUndefined();
    expect(sessions.getSessionStore().chatsPath).toBe(chatsPath);
    expect(sessions.getSessionStore().sessions).toContainEqual(chat);
  });

  it("keeps a chosen folder and personal section when creating an ordinary chat", async () => {
    const chatsPath = "/Users/me/.raccoon/Chats";
    const chat = { ...attached, projectPath: chatsPath, cwd: "/notes" };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command, args) => command === "chats_dir" ? Promise.resolve(chatsPath)
      : command === "create_session" ? Promise.resolve(chat) : original(command, args));
    await sessions.createChat({ title: "Keep my notes", cwd: "/notes", sectionId: "release" });
    expect(mocks.invoke).toHaveBeenCalledWith("create_session", { req: {
      projectPath: chatsPath, cwd: "/notes", title: "Keep my notes", sectionId: "release", useWorktree: false, tab: undefined,
    } });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "create_quick_chat" || command === "add_project")).toBe(false);
  });

  it("starts an ordinary chat on the agent account chosen for it (#980), and names none when none was", async () => {
    const chatsPath = "/Users/me/.raccoon/Chats";
    const chat = { ...attached, projectPath: chatsPath, cwd: chatsPath };
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command, args) => command === "chats_dir" ? Promise.resolve(chatsPath)
      : command === "create_session" ? Promise.resolve(chat) : original(command, args));
    const tab = { harness: "claude", model: "opus", permissionMode: "manual" };
    await sessions.createChat({ title: "On work", tab, account: "0123456789abcdef" });
    expect(mocks.invoke).toHaveBeenCalledWith("create_session", { req: {
      projectPath: chatsPath, cwd: chatsPath, title: "On work", useWorktree: false, tab, account: "0123456789abcdef",
    } });
    await sessions.createChat({ title: "As before", tab, account: null });
    expect(mocks.invoke.mock.calls.filter(([command]) => command === "create_session").at(-1)![1]).not.toHaveProperty("req.account");
  });

  it("resolves a removed conversation's project before opening its branch composer", async () => {
    const removed = "/repos/removed";
    const original = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command, args) => command === "add_project"
      ? Promise.resolve({ path: removed, name: "removed", kind: "git" }) : original(command, args));
    await sessions.startChat({ projectPath: removed, cwd: `${removed}/worktrees/task` });
    expect(mocks.invoke).toHaveBeenCalledWith("add_project", { path: removed });
    expect(sessions.getSessionStore().projects.some((p) => p.path === removed)).toBe(true);
    expect(sessions.getSessionStore().newSessionPreset).toEqual({ projectPath: removed, cwd: `${removed}/worktrees/task` });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("keeps the existing conversation selected when its removed project cannot be resolved", async () => {
    sessions.selectSession(attached.id);
    await expect(sessions.startChat({ projectPath: "/gone", fromBranch: "feature/login" })).rejects.toThrow();
    expect(sessions.getSessionStore()).toMatchObject({ selectedSessionId: attached.id, newSessionPreset: null });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("opens the shared full-screen composer without creating a session or scratch folder, even with no agents", async () => {
    sessions.selectSession(attached.id);
    mocks.invoke.mockClear();
    await sessions.startChat();
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", selectedSessionId: null, newSessionChat: true, newSessionReturn: null });
    expect(sessions.getSessionStore().sessions).toEqual([attached]);
    expect(mocks.invoke.mock.calls.some(([command]) => ["create_session", "create_quick_chat", "chats_dir", "add_project"].includes(command))).toBe(false);
    sessions.closeNewSession();
    expect(sessions.getSessionStore()).toMatchObject({ view: "welcome", newSessionChat: false });
  });

  it("switches between project and project-less destinations without starting anything", async () => {
    mocks.invoke.mockClear();
    await sessions.startChat();
    sessions.startSessionIn(projectPath, null);
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", newSessionChat: false, newSessionPreset: { projectPath, cwd: null } });
    await sessions.startChat();
    expect(sessions.getSessionStore()).toMatchObject({ newSessionChat: true, newSessionPreset: null, cloudSessionPreset: null });
    expect(mocks.invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("keeps the project branch or checkout as an unsent composer destination", async () => {
    await sessions.startChat({ projectPath, fromBranch: "feature/login" });
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", newSessionChat: false, newSessionPreset: { projectPath, cwd: null, fromBranch: "feature/login" } });
    await sessions.startChat({ projectPath, cwd: worktreePath });
    expect(sessions.getSessionStore().newSessionPreset).toEqual({ projectPath, cwd: worktreePath });
    expect(sessions.getSessionStore().sessions).toEqual([attached]);
  });
});

describe("resting navigation", () => {
  it("boots at welcome and keeps explicit creation and deep links", () => {
    expect(sessions.getSessionStore().view).toBe("welcome");
    sessions.selectSession(null);
    expect(sessions.getSessionStore().view).toBe("new");
    sessions.startSessionIn(projectPath, worktreePath);
    expect(sessions.getSessionStore().newSessionPreset).toEqual({ projectPath, cwd: worktreePath });
    sessions.openTarget({ sessionId: attached.id, tabId: attached.tabs[0].id });
    expect(sessions.getSessionStore().selectedSessionId).toBe(attached.id);
  });

  it("returns to welcome when the selection is deleted or archived", () => {
    sessions.selectSession(attached.id);
    sessions.patchSession(attached.id, { archived: true });
    expect(sessions.getSessionStore()).toMatchObject({ view: "welcome", selectedSessionId: null });
    sessions.selectSession(attached.id);
    sessions.removeSessions([attached.id]);
    expect(sessions.getSessionStore()).toMatchObject({ view: "welcome", selectedSessionId: null });
  });

  it("handles background deletion during refresh", async () => {
    sessions.selectSession(attached.id);
    mocks.invoke.mockResolvedValueOnce([]);
    await sessions.refreshSessions();
    expect(sessions.getSessionStore()).toMatchObject({ view: "welcome", selectedSessionId: null });
  });

  it("keeps a replacement selection and unrelated destinations", () => {
    const other = { ...attached, id: "other" };
    sessions.upsertSession(other);
    sessions.selectSession(other.id);
    sessions.removeSessions([attached.id]);
    expect(sessions.getSessionStore().selectedSessionId).toBe(other.id);
    sessions.openIssues();
    sessions.patchSession(other.id, { archived: true });
    expect(sessions.getSessionStore().view).toBe("issues");
    sessions.selectSession(null);
    sessions.removeSessions([other.id]);
    expect(sessions.getSessionStore().view).toBe("new");
  });
});

it("takes the kept pastes of a deleted chat along, and leaves those of an archived one", async () => {
  const drafts = await import("@/lib/composerDrafts");
  const tab = { id: "tab-of-deleted", title: "", harness: "claude", model: "", permissionMode: "auto", status: "idle", created: "", modified: "" } as SessionEntry["tabs"][number];
  sessions.upsertSession({ ...attached, id: "deleted", tabs: [tab] });
  drafts.stashSessionDraft(tab.id, "Put aside");
  sessions.patchSession("deleted", { archived: true });
  expect(drafts.listSessionStashes(tab.id)).toHaveLength(1);
  sessions.removeSessions(["deleted"]);
  expect(drafts.listSessionStashes(tab.id)).toEqual([]);
});

it("retains newer message time when delayed metadata events and refreshes arrive", async () => {
  const latest = "2026-10-05T00:00:00Z";
  mocks.listeners.get("session_updated")?.({ payload: { ...attached, lastMessageAt: latest } });
  mocks.listeners.get("session_updated")?.({ payload: { ...attached, title: "Renamed", lastMessageAt: "2026-10-02T00:00:00Z" } });
  expect(sessions.getSessionStore().sessions[0]).toMatchObject({ title: "Renamed", lastMessageAt: latest });
  await sessions.refreshSessions();
  expect(sessions.getSessionStore().sessions[0].lastMessageAt).toBe(latest);
});

it.each([true, false])("retains boot backfill activity across a stale list (verified timestamps: %s)", async (verified) => {
  vi.resetModules();
  mocks.listeners.clear();
  sessions = await import("./sessions");
  let resolveList!: (entries: SessionEntry[]) => void;
  const pending = new Promise<SessionEntry[]>((resolve) => { resolveList = resolve; });
  const initial = { ...attached, lastMessageAt: verified ? "2026-10-02T00:00:00Z" : undefined };
  const newer = { ...attached, lastMessageAt: verified ? "2026-10-05T00:00:00Z" : undefined, hasMessages: true };
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: projectPath, name: "Synthetic" }], lastSelected: projectPath };
    if (command === "list_sessions") {
      expect(mocks.listeners.has("session_updated")).toBe(true);
      mocks.listeners.get("session_updated")!({ payload: newer });
      // A delayed older backfill event must not displace the newest one.
      mocks.listeners.get("session_updated")!({ payload: initial });
      return pending;
    }
    if (command === "list_harnesses") return [];
    if (command === "list_workspaces") return [main, worktree];
    return undefined;
  });
  const boot = sessions.bootSessions();
  await vi.waitFor(() => expect(mocks.listeners.has("session_updated")).toBe(true));
  expect(sessions.getSessionStore()).toMatchObject({ loaded: false, sessions: [], selectedSessionId: null });
  resolveList([initial]);
  await boot;
  expect(sessions.getSessionStore()).toMatchObject({ loaded: true, selectedSessionId: null });
  expect(sessions.getSessionStore().sessions[0]).toEqual(newer);
  // The same listener continues normal updates after initialization.
  mocks.listeners.get("session_updated")!({ payload: { ...initial, title: "Synthetic rename" } });
  expect(sessions.getSessionStore().sessions[0]).toMatchObject({ title: "Synthetic rename", lastMessageAt: newer.lastMessageAt, hasMessages: true });
});

describe("projects changed outside the window", () => {
  it("lists a project added by the CLI and keeps the reader's project", async () => {
    const added = { path: "/repos/other", name: "Other" };
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_projects") return { projects: [{ path: projectPath, name: "Raccoon" }, added], lastSelected: projectPath };
      throw new Error(`Unexpected command: ${command}`);
    });
    mocks.listeners.get("projects_changed")!({ payload: null });
    await vi.waitFor(() => expect(sessions.getSessionStore().projects.map((project) => project.path)).toEqual([projectPath, added.path]));
    expect(sessions.getSessionStore().lastProject).toBe(projectPath);
  });

  it("stops starting New Session in a project the CLI removed", async () => {
    const other = { path: "/repos/other", name: "Other" };
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_projects") return { projects: [other], lastSelected: other.path };
      throw new Error(`Unexpected command: ${command}`);
    });
    expect(sessions.getSessionStore().lastProject).toBe(projectPath);
    mocks.listeners.get("projects_changed")!({ payload: null });
    await vi.waitFor(() => expect(sessions.getSessionStore().projects).toEqual([other]));
    expect(sessions.getSessionStore().lastProject).toBe(other.path);
  });
});

describe("a new live connection", () => {
  const reads = ["list_projects", "list_sessions", "list_harnesses", "list_workspaces", "chats_dir"];

  it("re-reads the sessions, projects and checkouts the gap hid, and sends nothing", async () => {
    const renamed = { ...attached, title: "Renamed while disconnected" };
    const added = { path: "/repos/other", name: "Other" };
    mocks.invoke.mockClear();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_projects") return { projects: [{ path: projectPath, name: "Raccoon" }, added], lastSelected: projectPath };
      if (command === "list_sessions") return [renamed];
      if (command === "list_harnesses") return [];
      if (command === "list_workspaces") return [main];
      throw new Error(`Unexpected command: ${command}`);
    });
    mocks.listeners.get("local_runtime_reattached")!({ payload: { generation: 2 } });
    await vi.waitFor(() => expect(sessions.getSessionStore().workspaces[projectPath]).toEqual([main]));
    const store = sessions.getSessionStore();
    expect(store.sessions.map((session) => session.title)).toEqual(["Renamed while disconnected"]);
    expect(store.projects.map((project) => project.path)).toEqual([projectPath, added.path]);
    expect(mocks.invoke.mock.calls.every(([command]) => reads.includes(command))).toBe(true);
  });

  it("keeps what it hears while the list is being read again: the answer may be older", async () => {
    const [tab] = attached.tabs;
    const other = { ...attached, id: "other", title: "Other", tabs: [{ ...tab, id: "other-tab" }] };
    const gone = { ...attached, id: "gone", tabs: [{ ...tab, id: "gone-tab" }] };
    const made = { ...attached, id: "made", title: "Made meanwhile", tabs: [{ ...tab, id: "made-tab" }] };
    for (const session of [other, gone]) sessions.upsertSession(session);
    let answer!: (list: unknown) => void;
    const working = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) =>
      command === "list_sessions" ? new Promise((resolve) => { answer = resolve; }) : working(command, ...rest));
    const read = sessions.refreshSessions();
    // The runtime took its list, and then raised a warning, renamed a chat, made one and deleted one.
    sessions.patchTab(attached.id, tab.id, { status: "waiting" });
    mocks.listeners.get("session_updated")!({ payload: { ...other, title: "Renamed meanwhile" } });
    mocks.listeners.get("session_created")!({ payload: made });
    mocks.listeners.get("session_deleted")!({ payload: gone.id });
    answer([{ ...attached, title: "Renamed in the gap", tabs: [{ ...tab, status: "idle" }] }, other, gone]);
    await read;
    expect(sessions.getSessionStore().sessions.map((session) => [session.id, session.title, session.tabs[0].status])).toEqual([
      [attached.id, "Renamed in the gap", "waiting"], ["other", "Renamed meanwhile", tab.status], ["made", "Made meanwhile", tab.status],
    ]);
    // Only what was heard during that read: the next list counts whole again.
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) => command === "list_sessions" ? [attached] : working(command, ...rest));
    await sessions.refreshSessions();
    expect(sessions.getSessionStore().sessions.map((session) => [session.id, session.tabs[0].status])).toEqual([[attached.id, tab.status]]);
  });

  it("keeps a change to many sessions at once that it makes while the list is being read again", async () => {
    const [tab] = attached.tabs;
    const other = { ...attached, id: "other", title: "Other", tabs: [{ ...tab, id: "other-tab" }] };
    sessions.upsertSession(other);
    let answer!: (list: unknown) => void;
    const working = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) =>
      command === "list_sessions" ? new Promise((resolve) => { answer = resolve; }) : working(command, ...rest));
    const read = sessions.refreshSessions();
    sessions.upsertSessions([{ ...attached, title: "Renamed together" }, { ...other, archived: true }]);
    answer([attached, other]);
    await read;
    expect(sessions.getSessionStore().sessions.map((session) => [session.id, session.title, session.archived])).toEqual([
      [attached.id, "Renamed together", attached.archived], ["other", "Other", true],
    ]);
  });

  it("keeps what it hears while it reads its first list: a runtime that starts with the window raises its warnings then", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    const [tab] = attached.tabs;
    const other = { ...attached, id: "other", title: "Other", tabs: [{ ...tab, id: "other-tab" }] };
    const gone = { ...attached, id: "gone", tabs: [{ ...tab, id: "gone-tab" }] };
    const made = { ...attached, id: "made", title: "Made meanwhile", tabs: [{ ...tab, id: "made-tab" }] };
    let answer: ((list: unknown) => void) | undefined;
    const working = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) =>
      command === "list_sessions" ? new Promise((resolve) => { answer = resolve; }) : command === "chats_dir" ? "/chats" : command === "list_harnesses" ? [] : working(command, ...rest));
    const fresh = await import("./sessions");
    const boot = fresh.bootSessions();
    await vi.waitFor(() => expect(answer).toBeDefined());
    fresh.patchTab(attached.id, tab.id, { status: "waiting" });
    mocks.listeners.get("session_updated")!({ payload: { ...other, tabs: [{ ...other.tabs[0], status: "waiting", goesOnAt: 5_000 }] } });
    mocks.listeners.get("session_created")!({ payload: made });
    mocks.listeners.get("session_deleted")!({ payload: gone.id });
    expect(fresh.getSessionStore()).toMatchObject({ loaded: false, sessions: [] });
    answer!([{ ...attached, tabs: [{ ...tab, status: "idle" }] }, other, gone]);
    await boot;
    expect(fresh.getSessionStore().sessions.map((session) => [session.id, session.tabs[0].status, session.tabs[0].goesOnAt])).toEqual([
      [attached.id, "waiting", undefined], ["other", "waiting", 5_000], ["made", tab.status, undefined],
    ]);
  });

  it("loads the index of a window that opened while the runtime was out of reach", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    const working = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...rest: unknown[]) => {
      if (command === "list_sessions") throw new Error("local runtime event connection is closed");
      return working(command, ...rest);
    });
    const fresh = await import("./sessions");
    await expect(fresh.bootSessions()).rejects.toThrow("connection is closed");
    expect(fresh.getSessionStore().loaded).toBe(false);
    mocks.invoke.mockImplementation(working);
    mocks.listeners.get("local_runtime_reattached")!({ payload: { generation: 1 } });
    await vi.waitFor(() => expect(fresh.getSessionStore().loaded).toBe(true));
    expect(fresh.getSessionStore().sessions.map((session) => session.id)).toEqual([attached.id]);
    // And it hears of later changes from then on.
    mocks.listeners.get("session_deleted")!({ payload: attached.id });
    expect(fresh.getSessionStore().sessions).toEqual([]);
  });

  it("skips redundant project, harness and collapsed-workspace scans on initial cold-boot attach (generation 1)", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    const manyProjects = Array.from({ length: 50 }, (_, i) => ({
      path: `/repos/project-${String(i).padStart(2, "0")}`,
      name: `Project ${i}`,
    }));
    const runningOnBoot: SessionEntry = {
      ...attached,
      projectPath: manyProjects[0].path,
      cwd: manyProjects[0].path,
      tabs: [{ ...attached.tabs[0], status: "in_progress" }],
    };
    const resetAfterBoot: SessionEntry = {
      ...runningOnBoot,
      tabs: [{ ...attached.tabs[0], status: "idle" }],
    };
    let sessionsCalls = 0;
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "list_projects") return { projects: manyProjects, lastSelected: manyProjects[0].path };
      if (command === "list_sessions") return ++sessionsCalls === 1 ? [runningOnBoot] : [resetAfterBoot];
      if (command === "list_harnesses") return [];
      if (command === "chats_dir") return "/chats";
      if (command === "list_workspaces") return [main];
      throw new Error(`Unexpected command: ${command}`);
    });
    const fresh = await import("./sessions");
    await fresh.bootSessions();
    expect(fresh.getSessionStore().loaded).toBe(true);
    expect(fresh.getSessionStore().sessions[0].tabs[0].status).toBe("in_progress");

    mocks.invoke.mockClear();
    mocks.listeners.get("local_runtime_reattached")!({ payload: { generation: 1 } });
    await vi.waitFor(() => expect(fresh.getSessionStore().sessions[0].tabs[0].status).toBe("idle"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const invoked = mocks.invoke.mock.calls.map(([command]) => command);
    expect(invoked).toEqual(["list_sessions"]);
    expect(Object.keys(fresh.getSessionStore().workspaces)).toEqual([]);
  });

  it("keeps an already-opened project intact and scans no collapsed projects when generation 1 arrives after selection", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    const manyProjects = Array.from({ length: 10 }, (_, i) => ({
      path: `/repos/project-${i}`,
      name: `Project ${i}`,
    }));
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string, args?: { projectPath?: string }) => {
      if (command === "list_projects") return { projects: manyProjects, lastSelected: manyProjects[0].path };
      if (command === "list_sessions") return [];
      if (command === "list_harnesses") return [];
      if (command === "chats_dir") return "/chats";
      if (command === "list_workspaces") return [{ ...main, path: args?.projectPath ?? main.path }];
      throw new Error(`Unexpected command: ${command}`);
    });
    const fresh = await import("./sessions");
    await fresh.bootSessions();
    fresh.selectProjectInSidebar(manyProjects[0].path);
    await vi.waitFor(() => expect(fresh.getSessionStore().workspaces[manyProjects[0].path]).toHaveLength(1));

    mocks.invoke.mockClear();
    mocks.listeners.get("local_runtime_reattached")!({ payload: { generation: 1 } });
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("list_sessions"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.invoke.mock.calls.map(([command]) => command)).toEqual(["list_sessions"]);
    expect(Object.keys(fresh.getSessionStore().workspaces)).toEqual([manyProjects[0].path]);
  });

  it("scopes workspace refreshes on reconnect (generation >= 2) to loaded and selected projects only", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    const manyProjects = Array.from({ length: 50 }, (_, i) => ({
      path: `/repos/project-${String(i).padStart(2, "0")}`,
      name: `Project ${i}`,
    }));
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string, args?: { projectPath?: string }) => {
      if (command === "list_projects") return { projects: manyProjects, lastSelected: manyProjects[0].path };
      if (command === "list_sessions") return [];
      if (command === "list_harnesses") return [];
      if (command === "chats_dir") return "/chats";
      if (command === "list_workspaces") return [{ ...main, path: args?.projectPath ?? main.path }];
      throw new Error(`Unexpected command: ${command}`);
    });
    const fresh = await import("./sessions");
    await fresh.bootSessions();
    await fresh.refreshWorkspaces(manyProjects[0].path);

    mocks.invoke.mockClear();
    mocks.listeners.get("local_runtime_reattached")!({ payload: { generation: 2 } });
    await vi.waitFor(() =>
      expect(mocks.invoke.mock.calls.some(([command]) => command === "list_workspaces")).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    const workspaceCalls = mocks.invoke.mock.calls
      .filter(([command]) => command === "list_workspaces")
      .map(([, args]) => (args as { projectPath: string }).projectPath);
    expect(workspaceCalls).toEqual([manyProjects[0].path]);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "list_sessions")).toBe(true);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "list_projects")).toBe(true);
    expect(mocks.invoke.mock.calls.some(([command]) => command === "list_harnesses")).toBe(true);
    expect(Object.keys(fresh.getSessionStore().workspaces)).toEqual([manyProjects[0].path]);
  });

  it("refreshes loaded and selected session projects on missedEvents or empty payload while skipping removed and collapsed projects", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    const kept0 = { path: "/repos/kept-0", name: "Kept 0" };
    const removed1 = { path: "/repos/removed-1", name: "Removed 1" };
    const selectedSessionProject = { path: "/repos/selected-2", name: "Selected 2" };
    const collapsed = Array.from({ length: 20 }, (_, i) => ({
      path: `/repos/collapsed-${i}`,
      name: `Collapsed ${i}`,
    }));
    const initialProjects = [kept0, removed1, selectedSessionProject, ...collapsed];
    const afterReconnectProjects = [kept0, selectedSessionProject, ...collapsed];
    const sessionInSelected: SessionEntry = {
      ...attached,
      id: "session-selected-2",
      projectPath: selectedSessionProject.path,
      cwd: selectedSessionProject.path,
    };
    let failSelectedOnce = true;
    let projectsList = initialProjects;
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string, args?: { projectPath?: string }) => {
      if (command === "list_projects") return { projects: projectsList, lastSelected: kept0.path };
      if (command === "list_sessions") return [sessionInSelected];
      if (command === "list_harnesses") return [];
      if (command === "chats_dir") return "/chats";
      if (command === "set_shown_session") return undefined;
      if (command === "list_workspaces") {
        if (args?.projectPath === selectedSessionProject.path && failSelectedOnce) {
          failSelectedOnce = false;
          throw new Error("transient git error");
        }
        return [{ ...main, path: args?.projectPath ?? main.path }];
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const fresh = await import("./sessions");
    await fresh.bootSessions();
    await fresh.refreshWorkspaces(kept0.path);
    await fresh.refreshWorkspaces(removed1.path);
    // Select the session whose initial workspace read fails, leaving workspaces[selectedSessionProject] absent.
    fresh.selectSession(sessionInSelected.id);
    await vi.waitFor(() => expect(fresh.getSessionStore().workspacesLoading[selectedSessionProject.path]).toBe(false));
    expect(fresh.getSessionStore().workspaces[selectedSessionProject.path]).toBeUndefined();

    // Now removed1 is deleted outside the window, and a missedEvents reattach arrives (no generation field).
    projectsList = afterReconnectProjects;
    mocks.invoke.mockClear();
    mocks.listeners.get("local_runtime_reattached")!({ payload: { missedEvents: 5 } });
    await vi.waitFor(() => expect(fresh.getSessionStore().workspaces[selectedSessionProject.path]).toHaveLength(1));

    const missedWorkspaceCalls = mocks.invoke.mock.calls
      .filter(([command]) => command === "list_workspaces")
      .map(([, args]) => (args as { projectPath: string }).projectPath)
      .sort();
    expect(missedWorkspaceCalls).toEqual([kept0.path, selectedSessionProject.path].sort());

    // A null/missing payload also runs the scoped reconnect path safely.
    mocks.invoke.mockClear();
    mocks.listeners.get("local_runtime_reattached")!({ payload: null });
    await vi.waitFor(() =>
      expect(mocks.invoke.mock.calls.filter(([command]) => command === "list_workspaces")).toHaveLength(2),
    );
    const nullPayloadCalls = mocks.invoke.mock.calls
      .filter(([command]) => command === "list_workspaces")
      .map(([, args]) => (args as { projectPath: string }).projectPath)
      .sort();
    expect(nullPayloadCalls).toEqual([kept0.path, selectedSessionProject.path].sort());
  });
});

describe("drafts set aside in a session that is deleted", () => {
  it("go with it, those of its closed tabs too, and those of a tab that can be opened again stay", async () => {
    const drafts = await import("./composerDrafts");
    const layouts = await import("./tabLayouts");
    drafts.resetComposerDraftsForTest();
    const tab = attached.tabs[0];
    const other = { ...attached, id: "other", tabs: [{ ...tab, id: "other-tab" }] };
    sessions.upsertSession({ ...attached, tabs: [{ ...tab, id: "open" }, { ...tab, id: "closing" }] });
    sessions.upsertSession(other);
    layouts.resetTabLayouts({ workspaces: {}, closed: [{ sessionId: attached.id, tab: { ...tab, id: "closing" }, closedAt: "2026-09-05T00:00:00.000Z" }] } as unknown as Parameters<typeof layouts.resetTabLayouts>[0]);
    for (const id of ["open", "closing", "other-tab"]) {
      drafts.stashSessionDraft(id, `set aside in ${id}`);
      drafts.saveSessionDraftSnapshot(id, `typed in ${id}`);
    }
    mocks.invoke.mockResolvedValue(undefined);
    await sessions.removeTab(attached.id, "closing");
    expect(drafts.listSessionStashes("closing")).toHaveLength(1);
    sessions.removeSessions([attached.id]);
    expect(["open", "closing", "other-tab"].map((id) => [drafts.listSessionStashes(id).length, !!drafts.loadSessionDraftSnapshot(id)]))
      .toEqual([[0, false], [0, false], [1, true]]);
    layouts.resetTabLayouts();
  });
});

describe("a project list that cannot be read", () => {
  const damaged = "parse projects.json: expected value at line 1 column 1";
  const failing = (command: string) => mocks.invoke.mockImplementation(async (asked: string) => {
    if (asked === command) throw new Error(damaged);
    if (asked === "list_projects") return { projects: [{ path: projectPath, name: "Raccoon" }], lastSelected: projectPath };
    if (asked === "list_sessions") return [attached];
    if (asked === "list_harnesses") return [];
    if (asked === "list_workspaces") return [main];
    return undefined;
  });

  it("still lists the sessions at start, says so, and reads the projects again on request", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    failing("list_projects");
    const fresh = await import("./sessions");
    const toasts = await import("./errorToasts");
    await fresh.bootSessions();
    expect(fresh.getSessionStore()).toMatchObject({ loaded: true, projects: [] });
    expect(fresh.getSessionStore().sessions.map((session) => session.id)).toEqual([attached.id]);
    // The window goes on hearing of changes.
    expect(mocks.listeners.has("session_deleted")).toBe(true);
    const [toast] = toasts.getErrorToasts();
    expect([toast.title, toast.cause]).toEqual(["Couldn't read your project list", damaged]);
    expect(toast.action).toContain("Your chats are still here");
    // Still damaged: the notice stays.
    await toasts.runErrorAction(toast.id, toast.actions![0]);
    expect(toasts.getErrorToasts()).toHaveLength(1);
    failing("nothing");
    await toasts.runErrorAction(toast.id, toasts.getErrorToasts()[0].actions![0]);
    expect(fresh.getSessionStore().projects.map((project) => project.path)).toEqual([projectPath]);
    expect(toasts.getErrorToasts()).toEqual([]);
  });

  it("can be started again after a start that read nothing", async () => {
    vi.resetModules();
    mocks.listeners.clear();
    failing("list_sessions");
    const fresh = await import("./sessions");
    await expect(fresh.bootSessions()).rejects.toThrow(damaged);
    failing("nothing");
    await fresh.bootSessions();
    expect(fresh.getSessionStore().sessions.map((session) => session.id)).toEqual([attached.id]);
  });

  it("does not hold back the sessions of a global refresh", async () => {
    failing("list_projects");
    const renamed = { ...attached, title: "Renamed" };
    const listing = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string) => command === "list_sessions" ? [renamed] : listing(command));
    await expect(sessions.refreshEverything()).rejects.toThrow(damaged);
    expect(sessions.getSessionStore().sessions.map((session) => session.title)).toEqual(["Renamed"]);
    expect(sessions.getSessionStore().projects.map((project) => project.path)).toEqual([projectPath]);
  });
});

describe("closing a tab", () => {
  it("keeps what its neighbour became, and a tab opened, while it was closing", async () => {
    const tab = attached.tabs[0];
    sessions.upsertSession({ ...attached, tabs: [{ ...tab, id: "closing" }, { ...tab, id: "neighbour", status: "in_progress" }], activeTab: "closing" });
    let closed!: () => void;
    const listing = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command: string) => command === "remove_tab" ? new Promise<void>((resolve) => { closed = resolve; }) : listing(command));
    const closing = sessions.removeTab(attached.id, "closing");
    sessions.patchTab(attached.id, "neighbour", { status: "completed" });
    const now = sessions.getSessionStore().sessions.find((session) => session.id === attached.id)!;
    sessions.upsertSession({ ...now, tabs: [...now.tabs, { ...tab, id: "opened" }] });
    closed();
    await closing;
    const after = sessions.getSessionStore().sessions.find((session) => session.id === attached.id)!;
    expect(after.tabs.map((entry) => [entry.id, entry.status])).toEqual([["neighbour", "completed"], ["opened", tab.status]]);
    expect(after.activeTab).toBe("neighbour");
  });
});

describe("Home navigation (PRO-183)", () => {
  it.each([
    "session", "cloud session", "cloud workspace", "draft", "issues", "automation", "closed workspace",
  ])("leaves the %s for Home and preserves projects and sessions", (from) => {
    if (from === "session") sessions.selectSession(attached.id);
    if (from === "cloud session") sessions.selectCloudSession("cloud:org-a:ws-1:session-1");
    if (from === "cloud workspace") sessions.selectCloudWorkspace("cloud:org-a:ws-1");
    if (from === "draft") sessions.startSessionIn(projectPath, worktreePath);
    if (from === "issues") sessions.openIssues();
    if (from === "automation") sessions.openAutomation("automation-1");
    if (from === "closed workspace") sessions.openWelcome(attached.id);
    const before = sessions.getSessionStore();

    sessions.openHome();

    expect(sessions.getSessionStore()).toMatchObject({
      view: "home", selectedSessionId: null, selectedCloudWorkspace: null,
      selectedAutomationId: null, closedWorkspaceSessionId: null,
      newSessionPreset: null, cloudSessionPreset: null, newSessionReturn: null,
      projects: before.projects, sessions: before.sessions,
    });
    sessions.selectSession(attached.id);
    expect(sessions.getSessionStore().selectedSessionId).toBe(attached.id);
  });

  it("opens full-screen New Session directly without a modal overlay by default", () => {
    sessions.selectSession(attached.id);
    sessions.openNewSession();
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", selectedSessionId: null, newSessionReturn: null });

    sessions.selectSession(attached.id);
    sessions.startSessionIn(projectPath, null);
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", selectedSessionId: null, newSessionReturn: null, newSessionPreset: { projectPath, cwd: null } });
  });

  it("keeps opt-in modal return navigation intact when openNewSessionDialog is invoked explicitly", () => {
    sessions.openHome();
    sessions.openNewSessionDialog();
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", newSessionReturn: { sessionId: null, view: "home" } });
    sessions.closeNewSession();
    expect(sessions.getSessionStore().view).toBe("home");

    sessions.selectSession(attached.id);
    sessions.openNewSession(false, { modal: true });
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", selectedSessionId: null, newSessionReturn: { sessionId: attached.id } });
    sessions.closeNewSession();
    expect(sessions.getSessionStore().selectedSessionId).toBe(attached.id);
  });
});

it("requests Start from only for that new-session navigation", () => {
  sessions.openNewSession(true);
  const first = sessions.getSessionStore().startFromRequest;
  expect(first).toBeGreaterThan(0);
  sessions.openNewSession(true);
  expect(sessions.getSessionStore().startFromRequest).toBeGreaterThan(first);
  sessions.openIssues();
  expect(sessions.getSessionStore()).toMatchObject({ view: "issues", startFromRequest: 0 });
  sessions.openNewSession();
  expect(sessions.getSessionStore().startFromRequest).toBe(0);
});

describe("conversationTitle (PRO-331)", () => {
  const tab = (id: string, title: string | null, extra: object = {}) => ({ id, harness: "claude", title, model: "m", permissionMode: "default", status: "idle", created: "", modified: "", ...extra }) as SessionEntry["tabs"][number];
  const base = { id: "s", title: "PRO-274 Create an orchestration run", projectPath, cwd: worktreePath, created: "", modified: "" } as SessionEntry;

  it("keeps the session's own title when a Reviewer or Conflict resolver tab is in front", async () => {
    const { conversationTitle } = await import("./sessions");
    const tabs = [tab("author", "Do the work"), tab("reviewer", "Reviewer", { titlePinned: true }), tab("resolver", "Conflict resolver", { titlePinned: true })];
    expect(conversationTitle({ ...base, tabs, activeTab: "reviewer" })).toBe("PRO-274 Create an orchestration run");
    expect(conversationTitle({ ...base, tabs, activeTab: "resolver" })).toBe("PRO-274 Create an orchestration run");
  });

  it("goes by the tab's title in a chat of one tab, so a rename shows", async () => {
    const { conversationTitle } = await import("./sessions");
    expect(conversationTitle({ ...base, title: "New session", tabs: [tab("t", "My rename", { titlePinned: true })], activeTab: "t" })).toBe("My rename");
    expect(conversationTitle({ ...base, title: "New session", tabs: [tab("t", null)], activeTab: "t" })).toBe("New session");
  });

  it("falls back to the front tab's title only when a session of several tabs has none of its own", async () => {
    const { conversationTitle } = await import("./sessions");
    expect(conversationTitle({ ...base, title: " ", tabs: [tab("a", "First"), tab("b", "Second")], activeTab: "b" })).toBe("Second");
  });

  it("renames the session alone when it has several tabs, and its tab too when it has one", async () => {
    const { renameConversation } = await import("./sessions");
    mocks.invoke.mockClear();
    mocks.invoke.mockResolvedValue(undefined);
    await renameConversation({ ...base, tabs: [tab("a", "x"), tab("reviewer", "Reviewer")], activeTab: "reviewer" }, "Renamed");
    const commands = mocks.invoke.mock.calls.map((call) => call[0]);
    expect(commands.some((name) => /rename_tab/.test(String(name)))).toBe(false);
    mocks.invoke.mockClear();
    await renameConversation({ ...base, tabs: [tab("a", "x")], activeTab: "a" }, "Renamed");
    expect(mocks.invoke.mock.calls.map((call) => call[0]).some((name) => /rename_tab/.test(String(name)))).toBe(true);
  });
});

it("increments navigationVersion when opening Skills so Settings dismisses", () => {
  const before = sessions.getSessionStore().navigationVersion;
  sessions.openSkills();
  expect(sessions.getSessionStore()).toMatchObject({ view: "skills", selectedSessionId: null });
  expect(sessions.getSessionStore().navigationVersion).toBe(before + 1);
});

describe("openNewSessionWithPrompt", () => {
  it("navigates from Automations to New Session with a one-shot prompt and clears on consumption or leaving", () => {
    sessions.openAutomation("auto-1");
    expect(sessions.getSessionStore()).toMatchObject({ view: "automations", selectedAutomationId: "auto-1" });

    const beforeNav = sessions.getSessionStore().navigationVersion;
    sessions.openNewSessionWithPrompt("Create a daily PR triage automation");
    const after = sessions.getSessionStore();
    expect(after).toMatchObject({
      view: "new",
      selectedSessionId: null,
      selectedAutomationId: null,
      newSessionChat: false,
      newSessionReturn: null,
    });
    expect(after.navigationVersion).toBe(beforeNav + 1);
    expect(after.newSessionPrompt?.text).toBe("Create a daily PR triage automation");
    const nonce = after.newSessionPrompt!.nonce;

    // Stale nonce does not clear a newer prompt.
    sessions.takeNewSessionPrompt(nonce + 999);
    expect(sessions.getSessionStore().newSessionPrompt?.nonce).toBe(nonce);

    // Matching nonce clears the one-shot prompt.
    sessions.takeNewSessionPrompt(nonce);
    expect(sessions.getSessionStore().newSessionPrompt).toBeNull();

    // "New team" is the same page with Team mode on: the page puts the command in front of what the box holds.
    sessions.openNewTeam();
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", selectedSessionId: null, newSessionPrompt: { text: "/swarm ", team: true } });
    sessions.openNewSessionWithPrompt("Plain");
    expect(sessions.getSessionStore().newSessionPrompt).not.toHaveProperty("team");

    // Navigating away before consumption also clears any pending prompt.
    sessions.openNewSessionWithPrompt("Second draft");
    expect(sessions.getSessionStore().newSessionPrompt?.text).toBe("Second draft");
    sessions.openAutomations();
    expect(sessions.getSessionStore().newSessionPrompt).toBeNull();

    // A regular openNewSession() also clears any unconsumed prompt.
    sessions.openNewSessionWithPrompt("Third draft");
    sessions.openNewSession();
    expect(sessions.getSessionStore().newSessionPrompt).toBeNull();
  });

  it("supports explicit chat, projectPath, and modal options, and falls back to chat when no local projects exist", async () => {
    sessions.openNewSessionWithPrompt("Set up remote automation", { chat: true });
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", newSessionChat: true });
    expect(sessions.getSessionStore().newSessionPrompt?.text).toBe("Set up remote automation");

    sessions.openNewSessionWithPrompt("Project prompt", { projectPath });
    expect(sessions.getSessionStore()).toMatchObject({
      view: "new",
      newSessionChat: false,
      newSessionPreset: { projectPath, cwd: null },
      selectedProject: projectPath,
    });
    expect(sessions.getSessionStore().newSessionPrompt?.text).toBe("Project prompt");

    sessions.openAutomations();
    sessions.openNewSessionWithPrompt("Modal prompt", { modal: true });
    expect(sessions.getSessionStore()).toMatchObject({
      view: "new",
      newSessionReturn: { sessionId: null, view: "automations" },
    });

    // When a workspace has zero local projects, automatically open in projectless chat mode
    // so AppShell renders NewSessionView instead of StartScreen.
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "remove_project") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });
    await sessions.removeProject(projectPath);
    expect(sessions.getSessionStore().projects).toEqual([]);
    sessions.openNewSessionWithPrompt("Zero-project automation prompt");
    expect(sessions.getSessionStore()).toMatchObject({ view: "new", newSessionChat: true });
    expect(sessions.getSessionStore().newSessionPrompt?.text).toBe("Zero-project automation prompt");
  });
});

describe("patchTab and archived state synchronization", () => {
  it("skips redundant terminal-archive and tab-view sweeps on status-only patchTab, but still runs them on archive/unarchive and tab removal", async () => {
    const terminal = await import("@/lib/terminal");
    const tabViews = await import("@/lib/tabViews");
    const setArchivedSpy = vi.spyOn(terminal, "setArchivedTerminalSessions");
    const forgetViewsSpy = vi.spyOn(tabViews, "forgetClosedTabViews");

    sessions.upsertSession({
      ...attached,
      id: "s-patch",
      tabs: [
        { ...attached.tabs[0], id: "tab-a", status: "idle" },
        { ...attached.tabs[0], id: "tab-b", status: "idle" },
      ],
    });
    setArchivedSpy.mockClear();
    forgetViewsSpy.mockClear();

    // Status-only patchTab updates tab status without rescanning archived sessions or removed tabs.
    sessions.patchTab("s-patch", "tab-a", { status: "in_progress" });
    expect(sessions.getSessionStore().sessions.find((s) => s.id === "s-patch")?.tabs[0].status).toBe("in_progress");
    expect(setArchivedSpy).not.toHaveBeenCalled();
    expect(forgetViewsSpy).not.toHaveBeenCalled();

    // Archiving then unarchiving transitions still synchronize archived terminal sessions.
    sessions.patchSession("s-patch", { archived: true });
    expect(setArchivedSpy).toHaveBeenCalledWith(expect.arrayContaining(["s-patch"]));
    setArchivedSpy.mockClear();

    sessions.patchSession("s-patch", { archived: false });
    expect(setArchivedSpy).toHaveBeenCalledTimes(1);
    expect(setArchivedSpy.mock.calls[0][0]).not.toContain("s-patch");

    // Removing a tab via upsertSession still forgets closed tab views without rescanning archived sessions.
    const current = sessions.getSessionStore().sessions.find((s) => s.id === "s-patch")!;
    setArchivedSpy.mockClear();
    sessions.upsertSession({ ...current, tabs: [current.tabs[0]] });
    expect(forgetViewsSpy).toHaveBeenCalledWith(["tab-b"]);
    expect(setArchivedSpy).not.toHaveBeenCalled();

    // Adding a tab without changing archived state skips both forgetClosedTabViews and setArchivedTerminalSessions.
    forgetViewsSpy.mockClear();
    setArchivedSpy.mockClear();
    const afterRemove = sessions.getSessionStore().sessions.find((s) => s.id === "s-patch")!;
    sessions.upsertSession({
      ...afterRemove,
      tabs: [...afterRemove.tabs, { ...attached.tabs[0], id: "tab-c", status: "idle" }],
    });
    expect(forgetViewsSpy).not.toHaveBeenCalled();
    expect(setArchivedSpy).not.toHaveBeenCalled();

    setArchivedSpy.mockRestore();
    forgetViewsSpy.mockRestore();
  });

  it("tells the row states of a new time to go on and of a failed turn, though the tab waits as before", async () => {
    const rows = await import("@/lib/sessionRowStatus");
    const told = vi.spyOn(rows, "syncSessionTabStatus");
    const [tab] = attached.tabs;
    const waits = (more: object) => ({ ...attached, tabs: [{ ...tab, status: "waiting" as const, ...more }] });
    for (const send of [sessions.upsertSession, (one: SessionEntry) => sessions.upsertSessions([one, { ...attached, id: "beside", tabs: [] }])]) {
      sessions.upsertSessions([waits({}), { ...attached, id: "beside", tabs: [] }]);
      for (const more of [{ goesOnAt: 5_000_000_000_000 }, { goesOnAt: 6_000_000_000_000 }, { turnFailed: true }, {}]) {
        told.mockClear();
        send(waits(more));
        expect(told.mock.calls.map(([id, tabs]) => [id, tabs[0]]), JSON.stringify(more)).toEqual([[attached.id, expect.objectContaining(more)]]);
        told.mockClear();
        send({ ...waits(more), title: `Renamed ${JSON.stringify(more)}` });
        expect(told).not.toHaveBeenCalled();
      }
    }
    told.mockRestore();
  });

  it("batches upsertSessions into a single notification and handles archive, selection, tab removal, and duplicates", async () => {
    const terminal = await import("@/lib/terminal");
    const tabViews = await import("@/lib/tabViews");
    const setArchivedSpy = vi.spyOn(terminal, "setArchivedTerminalSessions");
    const forgetViewsSpy = vi.spyOn(tabViews, "forgetClosedTabViews");

    const s1 = {
      ...attached,
      id: "batch-1",
      archived: false,
      tabs: [
        { ...attached.tabs[0], id: "batch-1-t1", status: "idle" as const },
        { ...attached.tabs[0], id: "batch-1-t2", status: "idle" as const },
      ],
    };
    const s2 = {
      ...attached,
      id: "batch-2",
      archived: false,
      tabs: [{ ...attached.tabs[0], id: "batch-2-t1", status: "idle" as const }],
    };
    sessions.upsertSessions([s1, s2]);
    sessions.selectSession("batch-1");
    setArchivedSpy.mockClear();
    forgetViewsSpy.mockClear();

    let notifications = 0;
    const unsubscribe = sessions.subscribeSessionStore(() => { notifications++; });
    try {
      // Single batch updates both sessions, drops a tab on batch-1, archives selected batch-1,
      // and applies sequential duplicate entries for batch-2 in one store commit.
      sessions.upsertSessions([
        { ...s1, archived: true, tabs: [s1.tabs[0]] },
        { ...s2, title: "Intermediate" },
        { ...s2, title: "Final", archived: true },
      ]);
      expect(notifications).toBe(1);
      expect(setArchivedSpy).toHaveBeenCalledTimes(1);
      expect(setArchivedSpy.mock.calls[0][0]).toEqual(expect.arrayContaining(["batch-1", "batch-2"]));
      expect(forgetViewsSpy).toHaveBeenCalledWith(["batch-1-t2"]);
      expect(sessions.getSessionStore().selectedSessionId).toBeNull();
      expect(sessions.getSessionStore().view).toBe("welcome");
      expect(sessions.getSessionStore().sessions.find((s) => s.id === "batch-2")?.title).toBe("Final");

      // Unarchiving both in a batch clears them from archived terminal sessions in one call.
      notifications = 0;
      setArchivedSpy.mockClear();
      sessions.upsertSessions([
        { ...s1, archived: false, tabs: [s1.tabs[0]] },
        { ...s2, title: "Final", archived: false },
      ]);
      expect(notifications).toBe(1);
      expect(setArchivedSpy).toHaveBeenCalledTimes(1);
      expect(setArchivedSpy.mock.calls[0][0]).not.toContain("batch-1");
      expect(setArchivedSpy.mock.calls[0][0]).not.toContain("batch-2");
    } finally {
      unsubscribe();
      sessions.removeSessions(["batch-1", "batch-2"]);
      setArchivedSpy.mockRestore();
      forgetViewsSpy.mockRestore();
    }
  });
});

describe("harness list refresh semantics", () => {
  it("uses the warm cache on boot and runtime reattach, and requests a fresh probe on explicit refresh", async () => {
    const bootCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "list_harnesses");
    expect(bootCalls).toEqual([["list_harnesses"]]);

    mocks.invoke.mockClear();
    mocks.listeners.get("local_runtime_reattached")!({ payload: { generation: 3 } });
    await vi.waitFor(() =>
      expect(mocks.invoke.mock.calls.some(([cmd]) => cmd === "list_harnesses")).toBe(true),
    );
    const reattachCalls = mocks.invoke.mock.calls.filter(([cmd]) => cmd === "list_harnesses");
    expect(reattachCalls).toEqual([["list_harnesses"]]);

    mocks.invoke.mockClear();
    await sessions.refreshHarnesses();
    expect(mocks.invoke).toHaveBeenCalledWith("list_harnesses", { refresh: true });

    mocks.invoke.mockClear();
    await sessions.refreshHarnesses(false);
    expect(mocks.invoke).toHaveBeenCalledWith("list_harnesses");
  });
});

describe("O(1) session lookup helpers and incremental activity sync parity", () => {
  it("keeps getSessionById and hasLiveTab in sync across active, archived, updated, and removed sessions", async () => {
    const s1: SessionEntry = {
      ...attached,
      id: "lookup/1",
      archived: false,
      tabs: [
        { ...attached.tabs[0], id: "tab-a", status: "idle" },
        { ...attached.tabs[0], id: "tab-b", status: "in_progress" },
      ],
    };
    const s2: SessionEntry = {
      ...attached,
      id: "lookup/2",
      archived: true,
      tabs: [{ ...attached.tabs[0], id: "tab-archived", status: "idle" }],
    };

    sessions.upsertSession(s1);
    sessions.upsertSession(s2);

    expect(sessions.getSessionById("lookup/1")).toMatchObject({ id: "lookup/1" });
    expect(sessions.getSessionById("lookup/2")).toMatchObject({ id: "lookup/2", archived: true });
    expect(sessions.getSessionById("missing")).toBeUndefined();

    // Active and archived sessions both report their existing tabs as live, matching liveTab semantics.
    expect(sessions.hasLiveTab("lookup/1", "tab-a")).toBe(true);
    expect(sessions.hasLiveTab("lookup/1", "tab-b")).toBe(true);
    expect(sessions.hasLiveTab("lookup/1", "tab-missing")).toBe(false);
    expect(sessions.hasLiveTab("lookup/2", "tab-archived")).toBe(true);
    expect(sessions.hasLiveTab("lookup", "1/tab-a")).toBe(false);
    expect(sessions.hasLiveTab("missing", "tab-a")).toBe(false);

    // patchTab updates tab fields while keeping lookup parity.
    sessions.patchTab("lookup/1", "tab-a", { status: "waiting" });
    expect(sessions.getSessionById("lookup/1")?.tabs.find((t) => t.id === "tab-a")?.status).toBe("waiting");
    expect(sessions.hasLiveTab("lookup/1", "tab-a")).toBe(true);

    // patchSession removing a tab immediately reflects in hasLiveTab.
    sessions.patchSession("lookup/1", { tabs: [s1.tabs[0]] });
    expect(sessions.hasLiveTab("lookup/1", "tab-a")).toBe(true);
    expect(sessions.hasLiveTab("lookup/1", "tab-b")).toBe(false);

    // upsertSessions batch updates and removeSessions maintain exact index parity.
    sessions.upsertSessions([{ ...s2, archived: false, tabs: [...s2.tabs, { ...attached.tabs[0], id: "tab-added" }] }]);
    expect(sessions.getSessionById("lookup/2")?.archived).toBe(false);
    expect(sessions.hasLiveTab("lookup/2", "tab-added")).toBe(true);

    sessions.removeSessions(["lookup/1"]);
    expect(sessions.getSessionById("lookup/1")).toBeUndefined();
    expect(sessions.hasLiveTab("lookup/1", "tab-a")).toBe(false);
    expect(sessions.getSessionById("lookup/2")).toBeDefined();
    expect(sessions.hasLiveTab("lookup/2", "tab-archived")).toBe(true);
  });

  it("keeps idleUpdate activity identical to full scans across upsertSession, patchTab, patchSession, and removeSessions", async () => {
    const idleUpdate = await import("./idleUpdate");
    idleUpdate.clearTabHeldCounts();

    const harnesses = ["claude", "codex", "gemini"] as const;
    const statuses = ["idle", "in_progress", "waiting", "completed"] as const;
    let seed = 0x51a7e123;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];

    let tabCounter = 1;
    let sessionCounter = 1;
    const seenTabs: string[] = [attached.tabs[0].id];

    const assertMatchesFullScan = () => {
      const current = sessions.getSessionStore().sessions;
      const copy = current.slice();
      expect(idleUpdate.hasWorkingTabs()).toBe(idleUpdate.hasWorkingTabs(copy));
      expect(idleUpdate.isAppIdleForUpdate()).toBe(idleUpdate.isAppIdleForUpdate(copy));
      for (const h of harnesses) {
        expect(idleUpdate.workingTabsOf(h)).toBe(idleUpdate.workingTabsOf(h, copy));
      }
      for (const s of current) {
        expect(sessions.getSessionById(s.id)).toBe(s);
        expect(idleUpdate.sessionHeldCount(s.id)).toBe(idleUpdate.sessionHeldCount(s.id, copy));
        for (const tab of s.tabs) {
          expect(sessions.hasLiveTab(s.id, tab.id)).toBe(true);
        }
      }
    };

    try {
      for (let step = 0; step < 200; step++) {
        const list = sessions.getSessionStore().sessions;
        const op = rand();
        if (list.length < 3 || (op < 0.18 && list.length < 12)) {
          const id = `rand-s-${sessionCounter++}`;
          const tId = `rand-t-${tabCounter++}`;
          seenTabs.push(tId);
          sessions.upsertSession({
            ...attached,
            id,
            archived: rand() < 0.2,
            tabs: [{ ...attached.tabs[0], id: tId, harness: pick(harnesses), status: pick(statuses) }],
          });
        } else if (op < 0.5) {
          const target = pick(list);
          if (target.tabs.length > 0) {
            const tab = pick(target.tabs);
            sessions.patchTab(target.id, tab.id, {
              status: pick(statuses),
              harness: rand() < 0.3 ? pick(harnesses) : tab.harness,
            });
          }
        } else if (op < 0.72) {
          const target = pick(list);
          const nextTabs = target.tabs.slice();
          if (rand() < 0.3 && nextTabs.length > 0) {
            nextTabs.splice(Math.floor(rand() * nextTabs.length), 1);
          } else if (rand() < 0.4 && nextTabs.length < 3) {
            const tId = `rand-t-${tabCounter++}`;
            seenTabs.push(tId);
            nextTabs.push({ ...attached.tabs[0], id: tId, harness: pick(harnesses), status: pick(statuses) });
          }
          if (rand() < 0.5) {
            sessions.upsertSession({
              ...target,
              archived: rand() < 0.3 ? !target.archived : target.archived,
              tabs: nextTabs,
            });
          } else {
            sessions.patchSession(target.id, {
              archived: rand() < 0.3 ? !target.archived : target.archived,
              tabs: nextTabs,
            });
          }
        } else if (op < 0.85) {
          const tabId = pick(seenTabs);
          idleUpdate.noteTabHeldCount(tabId, rand() < 0.4 ? 0 : 1 + Math.floor(rand() * 3));
        } else if (op < 0.92 && list.length > 1) {
          const target = pick(list);
          sessions.removeSessions([target.id]);
        } else {
          idleUpdate.clearTabHeldCounts();
        }
        assertMatchesFullScan();
      }
    } finally {
      idleUpdate.clearTabHeldCounts();
    }
  });

  it("wires agentEvents liveTab and reconcileAgentEvents directly against the real sessions index", async () => {
    const events = await import("./agentEvents");
    await events.subscribeAgentEvents();

    const active: SessionEntry = {
      ...attached,
      id: "e2e-active",
      archived: false,
      tabs: [{ ...attached.tabs[0], id: "e2e-t1", status: "idle" }],
    };
    const archived: SessionEntry = {
      ...attached,
      id: "e2e-archived",
      archived: true,
      tabs: [{ ...attached.tabs[0], id: "e2e-t2", status: "idle" }],
    };
    sessions.upsertSession(active);
    sessions.upsertSession(archived);

    const onAgentEvent = mocks.listeners.get("agent_event")!;
    onAgentEvent({
      payload: {
        id: "ev-active",
        sessionId: "e2e-active",
        tabId: "e2e-t1",
        harness: "codex",
        seq: 1,
        ts: "2027-01-01T00:00:00.000Z",
        payload: { type: "assistant_text", text: "from active" },
      },
    });
    onAgentEvent({
      payload: {
        id: "ev-archived",
        sessionId: "e2e-archived",
        tabId: "e2e-t2",
        harness: "codex",
        seq: 1,
        ts: "2027-01-01T00:00:00.000Z",
        payload: { type: "assistant_text", text: "from archived" },
      },
    });
    onAgentEvent({
      payload: {
        id: "ev-ghost",
        sessionId: "e2e-active",
        tabId: "e2e-missing",
        harness: "codex",
        seq: 1,
        ts: "2027-01-01T00:00:00.000Z",
        payload: { type: "assistant_text", text: "ghost" },
      },
    });

    expect(events.getTabLog("e2e-active", "e2e-t1").events.map((e) => e.id)).toEqual(["ev-active"]);
    expect(events.getTabLog("e2e-archived", "e2e-t2").events.map((e) => e.id)).toEqual(["ev-archived"]);
    expect(events.getTabLog("e2e-active", "e2e-missing").events).toHaveLength(0);

    // Removing the session immediately stops new events from being admitted.
    sessions.removeSessions(["e2e-archived"]);
    onAgentEvent({
      payload: {
        id: "ev-after-remove",
        sessionId: "e2e-archived",
        tabId: "e2e-t2",
        harness: "codex",
        seq: 2,
        ts: "2027-01-01T00:00:00.000Z",
        payload: { type: "assistant_text", text: "ignored" },
      },
    });
    expect(events.getTabLog("e2e-archived", "e2e-t2").events.map((e) => e.id)).toEqual(["ev-archived"]);

    events.dropTabLog("e2e-active", "e2e-t1");
    events.dropTabLog("e2e-archived", "e2e-t2");
    sessions.removeSessions(["e2e-active"]);
  });
});
