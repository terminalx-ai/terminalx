import { describe, expect, it } from "vitest";
import { compareSidebarSessions, groupSessionsByStatus, sidebarProjectOf, sidebarStatusOf } from "./sidebarView";
import { sessionPassesFilter } from "./sidebarFilter";
import type { SessionEntry, TabStatus } from "@/types/session";

const tab = (status: TabStatus, extra: Partial<SessionEntry["tabs"][number]> = {}) => ({
  id: `${status}-tab`, harness: "claude", model: "", permissionMode: "auto", created: "", modified: "", status, ...extra,
});

const session = (id: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id, title: id, projectPath: "/a", cwd: "/a", created: "2026-01-01", modified: "2026-01-01",
  pinned: false, archived: false, worktreeRemoved: false, tabs: [], ...extra,
});

describe("sidebar view choices", () => {
  it("groups sessions by live runtime status in priority order and omits empty groups", () => {
    const rows = [
      session("idle-legacy", { manualStatus: "in_review", tabs: [tab("idle")] }),
      session("unread-completed", { tabs: [tab("completed")] }),
      session("running-active", { tabs: [tab("in_progress")] }),
      session("needs-waiting", { tabs: [tab("waiting")] }),
      session("unread-marked", { tabs: [tab("idle", { markedUnread: true })] }),
      session("idle-empty"),
    ];
    expect(groupSessionsByStatus(rows).map((group) => [group.status, group.sessions.map((row) => row.id)])).toEqual([
      ["needs_attention", ["needs-waiting"]],
      ["running", ["running-active"]],
      ["unread", ["unread-completed", "unread-marked"]],
      ["idle", ["idle-legacy", "idle-empty"]],
    ]);
    expect(groupSessionsByStatus([])).toEqual([]);
  });

  it("classifies all live runtime activities into Needs attention or Running with priority over Unread", () => {
    for (const activity of ["needs_permission", "needs_answer", "review_plan", "setup_failed"] as const) {
      expect(
        sidebarStatusOf(
          session(activity, {
            tabs: [tab("in_progress", { markedUnread: true })],
            rowStatus: { tabs: [{ status: "idle", activity }] },
          }),
        ),
        activity,
      ).toBe("needs_attention");
    }

    for (const activity of ["setting_up", "stopping", "background"] as const) {
      expect(
        sidebarStatusOf(
          session(activity, {
            tabs: [tab("completed", { markedUnread: true })],
            rowStatus: { tabs: [{ status: "idle", activity }] },
          }),
        ),
        activity,
      ).toBe("running");
    }

    // Live polled facts supply activities while fresh session.tabs status wins over stale polled coarse status and activities.
    const finished = session("s1", { tabs: [tab("completed")] });
    expect(sidebarStatusOf(finished, { tabs: [{ status: "in_progress", activity: null }] })).toBe("unread");
    expect(sidebarStatusOf(finished, { tabs: [{ status: "in_progress", activity: "stopping" }] })).toBe("unread");
    expect(sidebarStatusOf(finished, { tabs: [{ status: "waiting", activity: "needs_permission" }] })).toBe("unread");
    expect(sidebarStatusOf(session("s2", { tabs: [tab("in_progress")] }), { tabs: [{ status: "waiting", activity: "needs_permission" }] })).toBe("running");
    expect(sidebarStatusOf(finished, { tabs: [{ status: "idle", activity: "background" }] })).toBe("running");
    expect(sidebarStatusOf(finished, { tabs: [{ status: "idle", activity: "needs_permission" }] })).toBe("needs_attention");
    // Stale coarse status on session.rowStatus does not override fresh non-empty session.tabs.
    expect(sidebarStatusOf(session("s3", { tabs: [tab("idle")], rowStatus: { tabs: [{ status: "waiting" }] } }))).toBe("idle");
    expect(
      sidebarStatusOf(
        session("s3-resolved", {
          tabs: [tab("in_progress")],
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
        }),
      ),
    ).toBe("running");
    expect(
      sidebarStatusOf(
        session("s3-done", {
          tabs: [tab("idle")],
          rowStatus: { tabs: [{ status: "waiting", activity: "needs_permission" }] },
        }),
      ),
    ).toBe("idle");

    // Completed hidden swarm worker tabs do not keep a read coordinator session in Unread.
    expect(
      sidebarStatusOf({
        id: "s-swarm",
        tabs: [
          { status: "idle", title: "Start analysing bots", harness: "antigravity" },
          { status: "completed", title: "@t3-orca-ux", swarmWorker: "t3-orca-ux", harness: "claude" },
          { status: "completed", title: "@bots-mobile-v2", harness: "codex" },
        ],
      }),
    ).toBe("idle");
  });

  it("classifies cloud rows using unread and pendingApprovals fields", () => {
    const cloudRows = [
      { id: "c-idle-read", tabs: [{ status: "completed" as const, unread: false, pendingApprovals: 0 }] },
      { id: "c-unread", tabs: [{ status: "completed" as const, unread: true, pendingApprovals: 0 }] },
      { id: "c-approval", tabs: [{ status: "idle" as const, unread: false, pendingApprovals: 1 }] },
      { id: "c-running", tabs: [{ status: "in_progress" as const, unread: false, pendingApprovals: 0 }] },
    ];
    expect(groupSessionsByStatus(cloudRows).map((group) => [group.status, group.sessions.map((row) => row.id)])).toEqual([
      ["needs_attention", ["c-approval"]],
      ["running", ["c-running"]],
      ["unread", ["c-unread"]],
      ["idle", ["c-idle-read"]],
    ]);
  });

  it("sorts by creation or message update, keeping pins first without mutating the list", () => {
    const rows = [session("old", { lastMessageAt: "2026-03-01" }), session("new", { created: "2026-02-01" }), session("pin", { pinned: true })];
    expect([...rows].sort((a, b) => compareSidebarSessions(a, b, "updated")).map((s) => s.id)).toEqual(["pin", "old", "new"]);
    expect([...rows].sort((a, b) => compareSidebarSessions(a, b, "created")).map((s) => s.id)).toEqual(["pin", "new", "old"]);
    expect(rows.map((s) => s.id)).toEqual(["old", "new", "pin"]);
    expect(compareSidebarSessions(session("a", { created: "bad" }), session("b", { created: "bad" }), "created")).toBeLessThan(0);
  });

  it.each(["all", "unread", "needs"] as const)("combines %s with project, sort and status groups", (filter) => {
    const rows = [session("read", { tabs: [tab("idle")] }), session("unread", { tabs: [tab("completed")], created: "2026-02-01" }), session("needs", { tabs: [tab("waiting")], created: "2026-03-01" }), session("other", { projectPath: "/b", tabs: [tab("waiting")] })];
    const listed = rows.filter((row) => sidebarProjectOf(row, null) === "/a" && sessionPassesFilter(filter, row)).sort((a, b) => compareSidebarSessions(a, b, "created"));
    expect(listed.map((row) => row.id)).toEqual(filter === "all" ? ["needs", "unread", "read"] : [filter]);
    expect(groupSessionsByStatus(listed).reduce((count, group) => count + group.sessions.length, 0)).toBe(listed.length);
  });

  it("filters chats by their linked project, using canonical paths and keeping unlinked chats out", () => {
    expect(sidebarProjectOf(session("project", { projectPath: "/a///" }), null)).toBe("/a");
    expect(sidebarProjectOf(session("chat", { projectPath: "/Chats/", link: { path: "/a/" } }), "/Chats")).toBe("/a");
    expect(sidebarProjectOf(session("chat", { projectPath: "/Chats" }), "/Chats")).toBeNull();
    expect(sidebarProjectOf(session("quick", { kind: "quick" }), null)).toBeNull();
  });

  it("filters a quick chat by the listed project it was pointed into, as the sidebar lists it (#1464)", () => {
    const listed = { projects: [{ path: "/repos/web", name: "web", kind: "git" as const }], workspaces: {} };
    const quick = (cwd: string) => session("quick", { kind: "quick", projectPath: "/store/quick/q", cwd });
    expect(sidebarProjectOf(quick("/repos/web/src"), "/Chats", listed)).toBe("/repos/web");
    expect(sidebarProjectOf(quick("/repos/website"), "/Chats", listed)).toBeNull();
    expect(sidebarProjectOf(quick("/store/quick/q"), "/Chats", listed)).toBeNull();
  });

  it("lists a quick chat under the project it was pointed into on Windows too", () => {
    const listed = {
      projects: [{ path: "C:\\code\\web", name: "web", kind: "git" as const }],
      workspaces: { "C:\\code\\web": [{ path: "C:\\code\\web-fix", branch: "fix", isMain: false } as never] },
    };
    const quick = (cwd: string) => session("quick", { kind: "quick", projectPath: "C:\\store\\quick\\q", cwd });
    expect(sidebarProjectOf(quick("C:\\code\\web\\src"), "C:\\Chats", listed)).toBe("C:\\code\\web");
    expect(sidebarProjectOf(quick("c:/Code/web/src/"), "C:\\Chats", listed)).toBe("C:\\code\\web");
    expect(sidebarProjectOf(quick("C:\\code\\web-fix\\src"), "C:\\Chats", listed)).toBe("C:\\code\\web");
    expect(sidebarProjectOf(quick("C:\\code\\website"), "C:\\Chats", listed)).toBeNull();
    expect(sidebarProjectOf(session("project", { projectPath: "C:\\code\\web\\" }), null)).toBe("C:\\code\\web");
  });
});

it("files a session under the status its Autopilot pipeline is at, by id or cloud key, as the Overview does", () => {
  const rows = [
    { id: "ready", tabs: [tab("completed")] },
    { id: "continued", tabs: [tab("in_progress")] },
    { key: "cloud:o:w:s", tabs: [tab("idle")] },
    { id: "waits", tabs: [tab("waiting")] },
    { id: "merged", tabs: [tab("completed")] },
  ];
  const pipelines = new Map<string, { group: "needs" | "working" | null }>([
    ["ready", { group: "needs" }],
    ["continued", { group: "needs" }],
    ["cloud:o:w:s", { group: "working" }],
    ["waits", { group: "working" }],
    ["merged", { group: null }],
  ]);
  const names = (groups: { status: string; sessions: { id?: string; key?: string }[] }[]) => groups.map((group) => [group.status, group.sessions.map((row) => row.id ?? row.key)]);
  // An actively working turn supersedes a stale Autopilot "needs" stop, while an idle/completed session still shows under Needs attention.
  expect(names(groupSessionsByStatus(rows, undefined, pipelines))).toEqual([
    ["needs_attention", ["ready", "waits"]],
    ["running", ["continued", "cloud:o:w:s"]],
    ["unread", ["merged"]],
  ]);
  // Without pipelines, exactly the tabs' own.
  expect(names(groupSessionsByStatus(rows))).toEqual([
    ["needs_attention", ["waits"]],
    ["running", ["continued"]],
    ["unread", ["ready", "merged"]],
    ["idle", ["cloud:o:w:s"]],
  ]);
});
