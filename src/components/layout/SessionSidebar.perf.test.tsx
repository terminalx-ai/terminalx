import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, SessionEntry, Workspace } from "@/types/session";
import { SESSION_STATUSES } from "@terminalx/portable/sessionStatus";

const counters = vi.hoisted(() => ({
  invoke: vi.fn(),
  conversationRowRenders: 0,
  sessionRowExtrasRenders: 0,
  sessionRowDataRenders: 0,
  renderedIds: [] as string[],
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: counters.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@/components/layout/AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
vi.mock("@/components/layout/SessionRowExtras", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/layout/SessionRowExtras")>();
  return {
    ...real,
    useSessionDraft: (sessions: readonly SessionEntry[]) => {
      counters.conversationRowRenders++;
      if (sessions[0]) counters.renderedIds.push(sessions[0].id);
      return real.useSessionDraft(sessions);
    },
    SessionRowExtras: (props: Parameters<typeof real.SessionRowExtras>[0]) => {
      counters.sessionRowExtrasRenders++;
      return real.SessionRowExtras(props);
    },
    SessionRowData: (props: Parameters<typeof real.SessionRowData>[0]) => {
      counters.sessionRowDataRenders++;
      return real.SessionRowData(props);
    },
  };
});

import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectRail } from "./ProjectRail";
import { PROJECT_VISIBLE_LIMIT, groupConversations, hasRowDiffStats, resetSavedSidebarScrollTop } from "./SessionSidebar";
import { selectVisibleSessionAt } from "@/lib/sessionNavigation";
import * as store from "@/lib/sessions";
import * as prefs from "@/lib/prefs";

function makeSidebarFixture(projectCount: number, sessionCount: number, withWorktreeName = false) {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 20) + minute * 60_000).toISOString();
  const projects: Project[] = Array.from({ length: projectCount }, (_, i) => ({
    path: `/repos/project-${i}`,
    name: `project-${i}`,
    kind: "git",
  }));
  const workspacesByProject: Record<string, Workspace[]> = Object.fromEntries(
    projects.map((project) => [project.path, [] as Workspace[]]),
  );
  const sessions: SessionEntry[] = [];
  for (let i = 0; i < sessionCount; i++) {
    const project = projects[i % projectCount];
    const wtPath = `${project.path}/.worktrees/wt-${i}`;
    workspacesByProject[project.path].push({
      path: wtPath,
      name: `wt-${i}`,
      branch: `feat/task-${i}`,
      head: "abc1234",
      isMain: false,
      managed: true,
      uncommitted: i % 3 === 0 ? 1 : 0,
      additions: (i % 50) + 1,
      deletions: i % 20,
      branchAdditions: (i % 80) + 5,
      branchDeletions: (i % 30) + 1,
      unpushed: 1,
      ahead: 1,
      behind: 0,
    });
    sessions.push({
      id: `sess-${i}`,
      projectPath: project.path,
      cwd: wtPath,
      branch: `feat/task-${i}`,
      ...(withWorktreeName ? { worktreeName: `wt-${i}` } : {}),
      title: `Session ${i}`,
      created: at(i),
      modified: at(i),
      pinned: false,
      archived: false,
      worktreeRemoved: false,
      activeTab: `tab-${i}`,
      tabs: [
        {
          id: `tab-${i}`,
          title: `Tab ${i}`,
          harness: "claude",
          model: "",
          permissionMode: "auto",
          status: "idle",
          created: at(i),
          modified: at(i),
        },
      ],
    });
  }
  return { projects, sessions, workspacesByProject };
}

async function mountSidebar(
  projectCount: number,
  sessionCount: number,
  sidebarLayout: "simple" | "list",
  showRowExtras: boolean,
  withWorktreeName = false,
) {
  const fixture = makeSidebarFixture(projectCount, sessionCount, withWorktreeName);
  counters.invoke.mockReset().mockImplementation(async (command: string, args?: { projectPath?: string }) => {
    if (command === "data_privacy_status") return { enabled: false, managed: false };
    if (command === "list_projects") return { projects: fixture.projects, lastSelected: fixture.projects[0]?.path ?? null };
    if (command === "list_sessions") return fixture.sessions;
    if (command === "list_harnesses") return [];
    if (command === "list_workspaces") return fixture.workspacesByProject[args?.projectPath ?? ""] ?? [];
    if (command === "chats_dir") return "/store/Chats";
    if (command === "pty_busy" || command === "pty_listening_sessions") return [];
    return undefined;
  });

  prefs.setPrefs({ sidebarLayout, sidebarSections: {} });
  await act(async () => {
    await store.bootSessions();
    await store.refreshEverything();
    for (const project of fixture.projects) {
      await store.refreshWorkspaces(project.path);
    }
  });

  const noop = () => {};
  render(
    <TooltipProvider>
      <ProjectRail
        onHide={noop}
        onOpenSettings={noop}
        onOpenAccount={noop}
        onOpenHome={noop}
        onNewSession={noop}
        onOpenIssues={noop}
        onOpenAgents={noop}
        onOpenAutomations={noop}
        onOpenSkills={noop}
        onSearch={noop}
        visibility={{ showRowExtras, showStatusPills: true }}
      />
    </TooltipProvider>,
  );
  await act(async () => {});
  return fixture;
}

function resetCounters() {
  counters.conversationRowRenders = 0;
  counters.sessionRowExtrasRenders = 0;
  counters.sessionRowDataRenders = 0;
  counters.renderedIds.length = 0;
}

beforeEach(() => {
  counters.invoke.mockReset();
  resetCounters();
  resetSavedSidebarScrollTop();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("sidebar selection and diff-stat render isolation", () => {
  it("caches workspace path lookups across 200 hasRowDiffStats checks and invalidates on new workspace maps", () => {
    const { sessions, workspacesByProject } = makeSidebarFixture(10, 200);
    const status = SESSION_STATUSES.find((entry) => entry.id === "no_changes")!;
    const valuesSpy = vi.spyOn(Object, "values");

    for (const session of sessions) {
      expect(hasRowDiffStats([session], workspacesByProject, status)).toBe(true);
    }
    // The WeakMap index must be constructed once per workspaces object rather than once per row.
    expect(valuesSpy).toHaveBeenCalledTimes(1);

    // Passing a replacement workspaces snapshot rebuilds the index and reflects updated totals.
    const zeroedProject0 = workspacesByProject["/repos/project-0"].map((workspace) => ({
      ...workspace,
      additions: 0,
      deletions: 0,
      branchAdditions: 0,
      branchDeletions: 0,
    }));
    const nextWorkspaces: Record<string, Workspace[]> = {
      ...workspacesByProject,
      "/repos/project-0": zeroedProject0,
    };
    expect(hasRowDiffStats([sessions[0]], nextWorkspaces, status)).toBe(false);
    expect(hasRowDiffStats([sessions[1]], nextWorkspaces, status)).toBe(true);
    expect(valuesSpy).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "re-renders only the previous and next ConversationRows on selectSession in list layout with 200 sessions (showRowExtras=%s)",
    async (showRowExtras) => {
      const { sessions } = await mountSidebar(10, 200, "list", showRowExtras);
      // Select two newest sessions so neither triggers idle-list expansion changes.
      const first = sessions[199];
      const second = sessions[198];
      const third = sessions[197];

      act(() => store.selectSession(first.id));
      await act(async () => {});

      resetCounters();
      act(() => store.selectSession(second.id));
      expect(counters.conversationRowRenders).toBeLessThanOrEqual(2);
      expect(new Set(counters.renderedIds)).toEqual(new Set([first.id, second.id]));
      expect(counters.sessionRowExtrasRenders).toBeLessThanOrEqual(2);
      expect(counters.sessionRowDataRenders).toBe(0);

      resetCounters();
      act(() => store.selectSession(third.id));
      expect(counters.conversationRowRenders).toBeLessThanOrEqual(2);
      expect(new Set(counters.renderedIds)).toEqual(new Set([second.id, third.id]));
      expect(counters.sessionRowExtrasRenders).toBeLessThanOrEqual(2);
      expect(counters.sessionRowDataRenders).toBe(0);
    },
    30_000,
  );

  it("re-renders only the previous and next ConversationRows on selectSession across and within projects in simple layout", async () => {
    const { sessions } = await mountSidebar(10, 200, "simple", true);
    // Newest rows sit in the visible top 6 of each project (index 199 in project-9, 198 in project-8, 189 also in project-9).
    const p9Newest = sessions[199];
    const p8Newest = sessions[198];
    const p9Second = sessions[189];

    act(() => store.selectSession(p9Newest.id));
    await act(async () => {});

    // Cross-project click must keep the 8 untouched ProjectGroups and sibling rows memoized.
    resetCounters();
    act(() => store.selectSession(p8Newest.id));
    expect(counters.conversationRowRenders).toBeLessThanOrEqual(2);
    expect(new Set(counters.renderedIds)).toEqual(new Set([p9Newest.id, p8Newest.id]));
    expect(counters.sessionRowExtrasRenders).toBeLessThanOrEqual(2);
    expect(counters.sessionRowDataRenders).toBe(0);

    // Same-project click must keep sibling rows inside the active ProjectGroup memoized.
    act(() => store.selectSession(p9Newest.id));
    await act(async () => {});
    resetCounters();
    act(() => store.selectSession(p9Second.id));
    expect(counters.conversationRowRenders).toBeLessThanOrEqual(2);
    expect(new Set(counters.renderedIds)).toEqual(new Set([p9Newest.id, p9Second.id]));
    expect(counters.sessionRowExtrasRenders).toBeLessThanOrEqual(2);
    expect(counters.sessionRowDataRenders).toBe(0);
  }, 30_000);

  it.each(["list", "simple"] as const)(
    "re-renders only the updated ConversationRow on a single background upsertSession in %s layout",
    async (sidebarLayout) => {
      const { sessions } = await mountSidebar(10, 200, sidebarLayout, true);
      const selected = sessions[198];
      const background = sessions[199];

      act(() => store.selectSession(selected.id));
      await act(async () => {});

      resetCounters();
      act(() =>
        store.upsertSession({
          ...background,
          title: "Background title update",
          tabs: background.tabs.map((tab) => ({ ...tab, title: "Background tab update" })),
        }),
      );
      expect(counters.conversationRowRenders).toBe(1);
      expect(counters.renderedIds).toEqual([background.id]);
      expect(counters.sessionRowExtrasRenders).toBe(1);
    },
    30_000,
  );

  it("keeps groupConversations, selectSession, upsertSession, and quick-jump slots fast on a 3,000-worktree monorepo without linear workspace scans", async () => {
    const fixture = await mountSidebar(1, 3000, "simple", false, true);
    const projectPath = fixture.projects[0].path;
    const liveWorkspaces = store.getSessionStore().workspaces[projectPath];
    const workspacesFindSpy = vi.spyOn(liveWorkspaces, "find");

    // Pure grouping on 3,000 worktree sessions in a single project must stay O(S) without scanning workspaces.
    const tGroup = performance.now();
    const grouped = groupConversations(
      fixture.sessions,
      fixture.projects,
      "/store/Chats",
      { [projectPath]: liveWorkspaces },
      null,
      true,
      false,
      "updated",
    );
    const groupMs = performance.now() - tGroup;
    expect(grouped.groups).toHaveLength(1);
    expect(grouped.groups[0].sessions).toHaveLength(3000);
    expect(grouped.groups[0].branches["sess-0"]).toBe("feat/task-0");
    expect(grouped.groups[0].branches["sess-2999"]).toBe("feat/task-2999");
    expect(workspacesFindSpy).not.toHaveBeenCalled();
    expect(groupMs).toBeLessThan(150);

    // Selecting between visible sessions re-renders only the previous and next rows with zero workspace `.find()` scans.
    const newest = fixture.sessions[2999];
    const secondNewest = fixture.sessions[2998];
    const overflowSession = fixture.sessions[0];
    act(() => store.selectSession(newest.id));
    await act(async () => {});

    resetCounters();
    workspacesFindSpy.mockClear();
    const tSelect = performance.now();
    act(() => store.selectSession(secondNewest.id));
    const selectMs = performance.now() - tSelect;
    expect(counters.conversationRowRenders).toBeLessThanOrEqual(2);
    expect(new Set(counters.renderedIds)).toEqual(new Set([newest.id, secondNewest.id]));
    expect(workspacesFindSpy).not.toHaveBeenCalled();
    expect(selectMs).toBeLessThan(250);

    // Selecting a session beyond PROJECT_VISIBLE_LIMIT exposes it as the 7th quick-jump slot without rebuilding all rows.
    act(() => store.selectSession(overflowSession.id));
    await act(async () => {});
    let jumped: string | null = null;
    act(() => {
      jumped = selectVisibleSessionAt(PROJECT_VISIBLE_LIMIT);
    });
    expect(jumped).toBe(overflowSession.id);
    expect(workspacesFindSpy).not.toHaveBeenCalled();

    // Background upsertSession on one of 3,000 worktree sessions re-renders only that row without linear scans.
    act(() => store.selectSession(newest.id));
    await act(async () => {});
    resetCounters();
    workspacesFindSpy.mockClear();
    const tUpsert = performance.now();
    act(() => store.upsertSession({ ...newest, title: "Updated monorepo session" }));
    const upsertMs = performance.now() - tUpsert;
    expect(counters.conversationRowRenders).toBe(1);
    expect(counters.renderedIds).toEqual([newest.id]);
    expect(workspacesFindSpy).not.toHaveBeenCalled();
    expect(upsertMs).toBeLessThan(250);
  }, 30_000);
});
