import needsPersonCases from "../../../packages/portable/src/pipelineNeedsPersonCases.json";
import { describe, expect, it } from "vitest";
import { SESSION_STATUSES, sessionStatus, statusText, type SessionStatusInput, type StatusTab } from "@terminalx/portable/sessionStatus";
import { GOES_ON_GRACE_MS } from "@terminalx/portable/goesOn";
import type { SessionSummary } from "./host-api";
import {
  activeRows,
  agoTime,
  archivedRows,
  branchChats,
  chatRows,
  filterCounts,
  filterRowsByManualStatus,
  listSections,
  liveStatusCounts,
  liveStatusFromSectionKey,
  liveStatusOf,
  liveStatusSections,
  MANUAL_STATUS_FILTERS,
  manualStatusCounts,
  manualStatusSections,
  projectGroups,
  QUICK_CHATS,
  rowManualStatus,
  rowStatus,
  SESSION_LIST_FILTERS,
  sessionFilterCounts,
  shortTime,
  spokenTime,
  withPinnedCloud,
  type CloudPinRow,
  type ListRow,
  type RowSection,
} from "./session-list";
import { bucketSessions } from "@terminalx/portable/dashboard";

const session = (id: string, fields: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: `Chat ${id}`, project: "terminalx", worktree: `branch-${id}`, modified: "2026-11-07T10:00:00Z",
  tabs: [{ id: `${id}-tab`, harness: "claude", status: "idle" }], ...fields,
});
/** A session whose Mac sent row facts: one tab per fact, in order. */
const reported = (id: string, tabs: StatusTab[], facts: Omit<SessionStatusInput, "tabs"> = {}, fields: Partial<SessionSummary> = {}) => session(id, {
  tabs: tabs.map((tab, index) => ({ id: `${id}-t${index}`, harness: "claude", status: tab.status })),
  rowStatus: { tabs, ...facts }, ...fields,
});
const pr = (fields: Record<string, unknown>) => ({ branch: "feature", branchStatus: { branch: "feature", checked: true, headMatches: true, pr: { number: 781, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false, ...fields } } });
const one = (value: SessionSummary) => chatRows([value])[0];

describe("a row's status", () => {
  it("reads every shared rule in the sidebar's words, a question as Needs your answer", () => {
    for (const status of SESSION_STATUSES) {
      expect(rowStatus(status).words).toBe(status.id === "needs_answer" ? "Needs your answer" : statusText(status));
    }
  });

  it("draws the design's mark for each rule", () => {
    const marks = Object.fromEntries(SESSION_STATUSES.map((status) => [status.id, rowStatus(status).mark]));
    expect(marks).toEqual({
      needs_permission: "approval", needs_answer: "answer", review_plan: "approval", setup_failed: "failed", needs_attention: "answer",
      stopping: "working", setting_up: "working", going_on: "working", working: "working", background: "working",
      turn_failed: "failed", merged: "done", merge_conflict: "failed", checks_failing: "failed", in_merge_queue: "done", draft: "idle", checks_running: "idle",
      ready_to_merge: "done", open_pr: "idle", uncommitted: "idle", local_only: "idle", not_started: "idle", shares_branch: "idle", no_changes: "idle",
    });
  });

  it("takes the status the computer decided, as the desktop sidebar does, with the PR it is about", () => {
    const cases: [SessionSummary, string, string][] = [
      [reported("w", [{ status: "in_progress" }]), "Working", "working"],
      [reported("q", [{ status: "waiting", activity: "needs_answer" }]), "Needs your answer", "answer"],
      [reported("p", [{ status: "waiting", activity: "needs_permission" }]), "Needs approval", "approval"],
      [reported("plan", [{ status: "waiting", activity: "review_plan" }]), "Needs approval", "approval"],
      [reported("f", [{ status: "waiting", activity: "setup_failed" }]), "Needs you", "failed"],
      [reported("m", [{ status: "idle" }], { ...pr({ state: "MERGED" }) }), "Merged", "done"],
      [reported("c", [{ status: "idle" }], { ...pr({ checks: "FAILURE" }) }), "Checks failing · PR #781", "failed"],
      [reported("r", [{ status: "idle" }], { ...pr({}) }), "Ready to merge · PR #781", "done"],
      [reported("u", [{ status: "idle" }], { work: "uncommitted" }), "Uncommitted", "idle"],
      [reported("n", [{ status: "completed" }]), "No changes", "idle"],
    ];
    for (const [value, words, mark] of cases) {
      const row = one(value);
      expect([row.status.words, row.status.mark]).toEqual([words, mark]);
      expect(row.status.status).toEqual(sessionStatus(value.rowStatus!));
    }
  });

  it("lets the most urgent tab win, and gives each tab its own status", () => {
    const row = one(reported("mixed", [{ status: "completed" }, { status: "in_progress" }, { status: "waiting", activity: "needs_answer" }], { ...pr({ checks: "FAILURE" }) }));
    expect(row.status.words).toBe("Needs your answer");
    expect(row.needsYou).toBe(true);
    expect(row.tabs.map((tab) => tab.status.words)).toEqual(["No changes", "Working", "Needs your answer"]);
    // A tab whose turn finished shows Done's tick; the session's own row still reads the branch (22.04).
    expect(row.tabs.map((tab) => tab.status.mark)).toEqual(["done", "working", "answer"]);
    // A tap opens the tab that is waiting.
    expect(row.tabId).toBe("mixed-t2");
    const working = one(reported("w", [{ status: "idle" }, { status: "waiting", activity: "needs_permission" }, { status: "in_progress" }]));
    expect([working.status.words, working.tabId]).toEqual(["Needs approval", "w-t1"]);
  });

  it("reads a waiting tab from an older Mac, which sends no row facts, as needing the person", () => {
    const row = one(session("old", { tabs: [{ id: "a", harness: "claude", status: "idle" }, { id: "b", harness: "claude", status: "waiting" }] }));
    expect([row.status.words, row.status.mark, row.needsYou, row.tabId]).toEqual(["Needs you", "answer", true, "b"]);
  });

  it("keeps an idle tab's mark idle, and a finished one-tab session's row on the branch's word", () => {
    const row = one(reported("two", [{ status: "idle" }, { status: "completed" }]));
    expect(row.tabs.map((tab) => tab.status.mark)).toEqual(["idle", "done"]);
    expect(one(reported("n", [{ status: "completed" }])).status.mark).toBe("idle");
  });

  it("never shows the linked issue's state", () => {
    const row = one(reported("i", [{ status: "idle" }], {}, { issueRef: "PRO-986" }));
    expect(JSON.stringify([row.title, row.status.words, row.branch])).not.toMatch(/Backlog|PRO-986/);
  });
});

describe("the session list", () => {
  it("agrees with the desktop board on outstanding background work as it clears", () => {
    const active = reported("active", [{ status: "in_progress" }]);
    const background = reported("background", [{ status: "completed", activity: "background" }]);
    const compare = (items: SessionSummary[]) => {
      const rows = chatRows(items);
      const desktop = items.map((item) => ({ ...item, pipeline: undefined, projectPath: "/project", cwd: "/project", archived: false }));
      const working = bucketSessions(desktop).working.map((item) => item.id).sort();
      expect(filterCounts(rows).working).toBe(working.length);
      expect(listSections(rows, "working").flatMap((section) => section.data.map((row) => row.session.id)).sort()).toEqual(working);
      return working;
    };
    expect(compare([active, background])).toEqual(["active", "background"]);
    expect(compare([active, reported("background", [{ status: "completed" }])])).toEqual(["active"]);
  });
  it("puts sessions that wait on the person first, then by last activity", () => {
    const rows = chatRows([
      session("old", { modified: "2026-11-01T10:00:00Z" }),
      reported("asks", [{ status: "waiting", activity: "needs_answer" }], {}, { modified: "2026-10-01T10:00:00Z" }),
      session("new", { modified: "2026-11-07T10:00:00Z" }),
      reported("approve", [{ status: "waiting", activity: "needs_permission" }], {}, { modified: "2026-10-05T10:00:00Z" }),
      reported("works", [{ status: "in_progress" }], {}, { modified: "2026-11-02T10:00:00Z" }),
    ]);
    expect(rows.map((row) => row.key)).toEqual(["approve", "asks", "new", "works", "old"]);
  });

  it("titles a row by the session and puts its branch on its own line", () => {
    const row = one(session("s", { title: "Mobile question card", branch: "acme/979-mobile-answer-an-agents-question" }));
    expect([row.title, row.branch]).toEqual(["Mobile question card", "acme/979-mobile-answer-an-agents-question"]);
    // A drawn worktree name is not a branch to show, and a quick chat has none.
    expect(one(session("d", { branch: "dc/calm-ember-panda" })).branch).toBeNull();
    expect(one(session("q", { kind: "quick", project: QUICK_CHATS, branch: "main" })).branch).toBeNull();
  });

  it("matches desktop conversationTitle: prefers the single tab title over a stale session title and never substitutes branch", () => {
    const singleTabRenamed = one(session("s1", {
      title: "New session",
      branch: "raccoon/fix-bot-permissions",
      tabs: [{ id: "t1", harness: "claude", status: "idle", title: "Fix bot permissions" }],
    }));
    expect(singleTabRenamed.title).toBe("Fix bot permissions");
    expect(singleTabRenamed.branch).toBe("raccoon/fix-bot-permissions");

    const multiTab = one(session("s2", {
      title: "Design review",
      branch: "raccoon/design-review",
      tabs: [
        { id: "t1", harness: "claude", status: "idle", title: "Child tab A" },
        { id: "t2", harness: "codex", status: "idle", title: "Child tab B" },
      ],
    }));
    expect(multiTab.title).toBe("Design review");
  });

  it("names a row as the computer's project list does: by branch, else by title", () => {
    const named = (fields: Partial<SessionSummary>) => { const row = one(session("s", { title: "Fix the login", ...fields })); return [row.name, row.branched]; };
    expect(named({ branch: "dc/design-tweaks" })).toEqual(["dc/design-tweaks", true]);
    // The Mac says the branch has no real name: the title stands.
    expect(named({ branch: null })).toEqual(["Fix the login", false]);
    // An older Mac sends no branch: the worktree's name stands in, unless it is a drawn one.
    expect(named({ worktree: "develop-ios-widget" })).toEqual(["develop-ios-widget", true]);
    expect(named({ worktree: "calm-ember-panda" })).toEqual(["Fix the login", false]);
    expect(named({ branch: "dc/calm-ember-panda" })).toEqual(["Fix the login", false]);
    expect(named({ kind: "quick", project: QUICK_CHATS, branch: "main" })).toEqual(["Fix the login", false]);
  });

  it("dates each tab by its own last activity", () => {
    const row = one(session("t", { tabs: [
      { id: "a", harness: "claude", status: "idle", modified: "2026-11-07T09:00:00Z" },
      { id: "b", harness: "codex", status: "idle" },
    ] }));
    expect(row.tabs.map((tab) => [tab.name, tab.time])).toEqual([["Claude Code", Date.parse("2026-11-07T09:00:00Z")], ["Codex", 0]]);
  });

  it("searches titles, projects, branches, agents and what was said, every word", () => {
    const sessions = [
      session("a", { title: "Fix login", lastReply: "Updated the token refresh" }),
      session("b", { title: "Docs", project: "website", tabs: [{ id: "t", harness: "codex", status: "idle" }] }),
    ];
    expect(chatRows(sessions, "token").map((row) => row.key)).toEqual(["a"]);
    expect(chatRows(sessions, "codex").map((row) => row.key)).toEqual(["b"]);
    expect(chatRows(sessions, "website docs").map((row) => row.key)).toEqual(["b"]);
    expect(chatRows(sessions, "branch-a login").map((row) => row.key)).toEqual(["a"]);
    expect(chatRows(sessions, "gemini")).toEqual([]);
  });
});

describe("the list's sections and filters", () => {
  const rows = chatRows([
    reported("asks", [{ status: "waiting", activity: "needs_answer" }], {}, { project: "beta", modified: "2026-11-07T09:58:00Z" }),
    reported("approve", [{ status: "waiting", activity: "review_plan" }], {}, { project: "alpha", modified: "2026-11-07T09:51:00Z" }),
    reported("failed", [{ status: "waiting", activity: "setup_failed" }], {}, { project: "alpha", modified: "2026-11-07T09:00:00Z" }),
    reported("works", [{ status: "in_progress" }, { status: "completed" }], {}, { project: "alpha", modified: "2026-11-07T10:00:00Z" }),
    reported("bg", [{ status: "idle", activity: "background" }], {}, { project: "beta", modified: "2026-11-06T10:00:00Z" }),
    reported("merged", [{ status: "idle" }], { ...pr({ state: "MERGED" }) }, { project: "beta", modified: "2026-11-07T09:08:00Z" }),
    reported("quick", [{ status: "idle" }], {}, { kind: "quick", project: QUICK_CHATS, modified: "2026-11-07T11:00:00Z" }),
  ]);
  const shape = (filter: Parameters<typeof listSections>[1]) => listSections(rows, filter).map((section) => [section.title, section.data.map((row) => row.key)]);

  it("lists what waits on the person first, across projects, and the rest by project", () => {
    expect(shape("all")).toEqual([
      ["Needs you", ["asks", "approve"]],
      ["alpha", ["works", "failed"]],
      ["beta", ["merged", "bg"]],
      [QUICK_CHATS, ["quick"]],
    ]);
  });

  it("filters to exactly the sessions waiting for an answer or an approval", () => {
    expect(shape("needs")).toEqual([["", ["asks", "approve"]]]);
  });

  it("filters to the sessions whose agent works, by project", () => {
    expect(shape("working")).toEqual([["alpha", ["works"]], ["beta", ["bg"]]]);
  });

  it("counts each filter", () => {
    expect(filterCounts(rows)).toEqual({ all: 7, needs: 2, working: 2 });
    expect(filterCounts([])).toEqual({ all: 0, needs: 0, working: 0 });
    expect(listSections([], "all")).toEqual([]);
  });
});

describe("sessions pinned on the computer (#1403)", () => {
  const sessions = [
    reported("asks", [{ status: "waiting", activity: "needs_answer" }], {}, { project: "beta", pinned: true, modified: "2026-11-07T09:58:00Z" }),
    reported("works", [{ status: "in_progress" }], {}, { project: "alpha", pinned: true, modified: "2026-11-07T10:00:00Z" }),
    reported("old", [{ status: "idle" }], {}, { project: "beta", pinned: true, modified: "2026-11-06T10:00:00Z" }),
    reported("loose", [{ status: "idle" }], {}, { project: "alpha", modified: "2026-11-07T09:00:00Z" }),
    reported("other", [{ status: "idle" }], {}, { project: "beta", modified: "2026-11-07T08:00:00Z" }),
  ];
  const shape = (sections: RowSection<ListRow>[]) => sections.map((section) => [section.title, section.data.map((row) => row.key)]);
  const all = shape(listSections(chatRows(sessions), "all"));

  it("lists Needs you, then Pinned, newest first, then the projects, with no session twice", () => {
    expect(all).toEqual([
      ["Needs you", ["asks"]],
      ["Pinned", ["works", "old"]],
      ["alpha", ["loose"]],
      ["beta", ["other"]],
    ]);
    const keys = all.flatMap(([, keys]) => keys as string[]);
    expect(new Set(keys).size).toBe(keys.length);
    // The pinned session waiting on the person keeps its pin, in Needs you.
    expect(one(sessions[0]).pinned).toBe(true);
  });

  it("lists the list as before for a Mac that sends no pins", () => {
    const older = sessions.map(({ pinned: _pinned, ...rest }) => rest);
    expect(chatRows(older).every((row) => !row.pinned && row.pinnedRank === null)).toBe(true);
    expect(shape(listSections(chatRows(older), "all"))).toEqual([
      ["Needs you", ["asks"]],
      ["alpha", ["works", "loose"]],
      ["beta", ["other", "old"]],
    ]);
  });

  it("orders Pinned as the computer's custom order places it", () => {
    const ranked = [
      ...sessions.slice(0, 3).map((value, index) => ({ ...value, pinnedRank: [2, 1, 0][index] })),
      // A rank on a session that is not pinned means nothing.
      { ...sessions[3], pinnedRank: 5 },
      sessions[4],
    ];
    expect(shape(listSections(chatRows(ranked), "all"))[1]).toEqual(["Pinned", ["old", "works"]]);
    expect(chatRows(ranked).find((row) => row.key === "loose")?.pinnedRank).toBeNull();
  });

  it("keeps pinned sessions in their projects under Working and in a search", () => {
    expect(shape(listSections(chatRows(sessions), "working"))).toEqual([["alpha", ["works"]]]);
    expect(shape(listSections(chatRows(sessions, "chat"), "all", true))).toEqual([
      ["Needs you", ["asks"]],
      ["alpha", ["works", "loose"]],
      ["beta", ["other", "old"]],
    ]);
  });

  const cloud = (id: string, time: number): CloudPinRow => ({
    kind: "cloud", key: `cloud:org-1:${id}`, orgId: "org-1", identity: "github.com/acme/web", title: id, time,
    item: { workspace: { id, orgId: "org-1", name: id, state: "running" } } as CloudPinRow["item"],
  });

  it("adds the pinned cloud workspaces to Pinned, by activity, or after the computer's own in its custom order", () => {
    const works = Date.parse("2026-11-07T10:00:00Z");
    const sections = listSections(chatRows(sessions), "all");
    const withCloud = withPinnedCloud(sections, [cloud("early", works - 1), cloud("late", works + 1)], "all");
    expect(shape(withCloud)[1]).toEqual(["Pinned", ["cloud:org-1:late", "works", "cloud:org-1:early", "old"]]);
    const ranked = listSections(chatRows(sessions.map((value, index) => index < 3 ? { ...value, pinnedRank: index } : value)), "all");
    expect(shape(withPinnedCloud(ranked, [cloud("late", works + 1)], "all"))[1]).toEqual(["Pinned", ["works", "old", "cloud:org-1:late"]]);
    // Nothing of the Mac's own pinned: the section is made for the cloud ones, after Needs you.
    const unpinned = listSections(chatRows(sessions.map((value) => ({ ...value, pinned: false }))), "all");
    expect(shape(withPinnedCloud(unpinned, [cloud("late", 0)], "all")).map(([title]) => title)).toEqual(["Needs you", "Pinned", "alpha", "beta"]);
    // Only All, out of a search, has a Pinned section.
    expect(withPinnedCloud(unpinned, [cloud("late", 0)], "working")).toBe(unpinned);
    expect(withPinnedCloud(unpinned, [cloud("late", 0)], "all", true)).toBe(unpinned);
  });
});

describe("the sessions by project", () => {
  it("lists the most recently active project first, quick chats last", () => {
    const groups = projectGroups(chatRows([
      session("q", { kind: "quick", project: QUICK_CHATS, modified: "2026-11-07T12:00:00Z" }),
      session("a", { project: "alpha", modified: "2026-11-01T10:00:00Z" }),
      session("b", { project: "beta", modified: "2026-11-05T10:00:00Z" }),
      session("c", { project: "alpha", modified: "2026-11-06T10:00:00Z" }),
    ]));
    expect(groups.map((group) => [group.project, group.rows.map((row) => row.key)])).toEqual([["alpha", ["c", "a"]], ["beta", ["b"]], [QUICK_CHATS, ["q"]]]);
  });
});

describe("when, as a chat list says it", () => {
  const now = Date.parse("2026-11-07T12:00:00Z");
  it("counts minutes and hours, then names the day", () => {
    expect(shortTime(now - 20_000, now)).toBe("now");
    expect(shortTime(now - 5 * 60_000, now)).toBe("5m");
    expect(shortTime(now - 3 * 3_600_000, now)).toBe("3h");
    expect(shortTime(now - 3 * 86_400_000, now)).toMatch(/^\p{L}+/u);
    expect(shortTime(0, now)).toBe("");
  });

  it("says days as days ago where there is room, as the Cloud list does (22.06)", () => {
    const now = Date.UTC(2026, 10, 16, 10, 25);
    expect(agoTime(now - 6 * 60_000, now)).toBe("6m");
    expect(agoTime(now - 5 * 3_600_000, now)).toBe("5h");
    expect(agoTime(now - 30 * 3_600_000, now)).toBe("1 day ago");
    expect(agoTime(now - 2 * 86_400_000, now)).toBe("2 days ago");
    expect(agoTime(now - 3 * 86_400_000 - 60_000, now)).toBe("3 days ago");
    expect(agoTime(now - 8 * 86_400_000, now)).toBe(shortTime(now - 8 * 86_400_000, now));
    expect(agoTime(0, now)).toBe("");
  });

  it("says the time in words for VoiceOver", () => {
    expect(spokenTime(now - 20_000, now)).toBe("active now");
    expect(spokenTime(now - 60_000, now)).toBe("active 1 minute ago");
    expect(spokenTime(now - 52 * 60_000, now)).toBe("active 52 minutes ago");
    expect(spokenTime(now - 12 * 3_600_000, now)).toBe("active 12 hours ago");
    expect(spokenTime(now - 3 * 86_400_000, now)).toMatch(/^active \p{L}+/u);
    expect(spokenTime(0, now)).toBe("");
  });
});

describe("the chats a branch holds", () => {
  it("lists each tab by its own title, else its agent, with how it is doing", () => {
    expect(branchChats(session("s", { tabs: [
      { id: "a", harness: "claude", title: "Functionality", status: "in_progress" },
      { id: "b", harness: "claude", title: "Claude Code", status: "waiting" },
      { id: "c", harness: "codex", title: null, status: "completed" },
    ] }))).toEqual([
      { id: "a", name: "Functionality", harness: "claude", state: "working", unread: false },
      { id: "b", name: "Claude Code", harness: "claude", state: "needs", unread: false },
      { id: "c", name: "Codex", harness: "codex", state: "done", unread: true },
    ]);
  });

  it("names a tab by its generated title, and by its request's first words only until there is one", () => {
    const names = (tabs: SessionSummary["tabs"]) => branchChats(session("s", { tabs })).map((chat) => chat.name);
    const prompt = { id: "a", harness: "claude", title: "You are the owner's chief of staff for", status: "idle" as const };
    expect(names([prompt])).toEqual(["You are the owner's chief of staff for"]);
    expect(names([{ ...prompt, generatedTitle: "Triage the support inbox" }])).toEqual(["Triage the support inbox"]);
    // Nothing made yet, or an older Mac: the tab's own title stands.
    expect(names([{ ...prompt, generatedTitle: null }])).toEqual(["You are the owner's chief of staff for"]);
    expect(names([{ id: "c", harness: "codex", status: "idle", generatedTitle: "PRO-123 Short generated names" }])).toEqual(["PRO-123 Short generated names"]);
  });
});

describe("archived and manual workflow status filtering & grouping (PRO-629)", () => {
  const rows = chatRows([
    reported("active-backlog", [{ status: "idle" }], {}, { project: "alpha", manualStatus: null, modified: "2026-11-07T09:00:00Z" }),
    reported("active-progress", [{ status: "in_progress" }], {}, { project: "alpha", manualStatus: "in_progress", modified: "2026-11-07T10:00:00Z" }),
    reported("active-review", [{ status: "waiting", activity: "needs_answer" }], {}, { project: "beta", manualStatus: "in_review", modified: "2026-11-07T09:30:00Z" }),
    reported("active-done", [{ status: "completed" }], {}, { project: "beta", manualStatus: "done", modified: "2026-11-07T08:00:00Z" }),
    reported("arch-1", [{ status: "waiting", activity: "needs_permission" }], {}, { project: "alpha", archived: true, manualStatus: "canceled", modified: "2026-11-06T12:00:00Z" }),
    reported("arch-2", [{ status: "in_progress" }], {}, { project: "beta", archived: true, manualStatus: "done", modified: "2026-11-05T12:00:00Z" }),
  ]);

  it("separates archived sessions from active filters and counts them cleanly", () => {
    expect(SESSION_LIST_FILTERS.map((f) => f.id)).toEqual(["all", "needs", "working", "archived"]);
    expect(activeRows(rows).map((r) => r.key)).toEqual(["active-review", "active-progress", "active-backlog", "active-done"]);
    expect(archivedRows(rows).map((r) => r.key)).toEqual(["arch-1", "arch-2"]);
    expect(filterCounts(rows)).toEqual({ all: 4, needs: 1, working: 1 });
    expect(sessionFilterCounts(rows)).toEqual({ all: 4, needs: 1, working: 1, archived: 2 });

    // Archived sessions never appear under All, Needs you, or Working.
    expect(listSections(rows, "all").flatMap((s) => s.data.map((r) => r.key))).not.toContain("arch-1");
    expect(listSections(rows, "needs").flatMap((s) => s.data.map((r) => r.key))).toEqual(["active-review"]);
    expect(listSections(rows, "working").flatMap((s) => s.data.map((r) => r.key))).toEqual(["active-progress"]);

    // Archived filter groups archived sessions by project.
    expect(listSections(rows, "archived").map((s) => [s.key, s.title, s.data.map((r) => r.key)])).toEqual([
      ["archived:alpha", "alpha", ["arch-1"]],
      ["archived:beta", "beta", ["arch-2"]],
    ]);
  });

  it("filters and groups sessions by manual workflow status", () => {
    expect(MANUAL_STATUS_FILTERS.map((f) => f.id)).toEqual(["all", "backlog", "in_progress", "in_review", "done", "canceled"]);
    // Absent/null manualStatus normalizes to backlog.
    expect(rowManualStatus(rows.find((r) => r.key === "active-backlog")!)).toBe("backlog");

    expect(manualStatusCounts(rows)).toEqual({ backlog: 1, in_progress: 1, in_review: 1, done: 1, canceled: 0 });
    expect(manualStatusCounts(rows, { includeArchived: true })).toEqual({ backlog: 1, in_progress: 1, in_review: 1, done: 2, canceled: 1 });

    expect(filterRowsByManualStatus(activeRows(rows), "in_review").map((r) => r.key)).toEqual(["active-review"]);
    expect(filterRowsByManualStatus(activeRows(rows), "all")).toHaveLength(4);

    expect(manualStatusSections(rows).map((s) => [s.key, s.title, s.data.map((r) => r.key)])).toEqual([
      ["status:backlog", "Backlog", ["active-backlog"]],
      ["status:in_progress", "In progress", ["active-progress"]],
      ["status:in_review", "In review", ["active-review"]],
      ["status:done", "Done", ["active-done"]],
    ]);

    expect(manualStatusSections(rows, { includeEmpty: true }).map((s) => s.key)).toEqual([
      "status:backlog",
      "status:in_progress",
      "status:in_review",
      "status:done",
      "status:canceled",
    ]);

    // listSections supports manualStatus filtering and manualStatus grouping.
    expect(listSections(rows, "all", false, { manualStatus: "in_progress" }).map((s) => [s.title, s.data.map((r) => r.key)])).toEqual([
      ["alpha", ["active-progress"]],
    ]);
    expect(listSections(rows, "all", false, { groupBy: "manualStatus" }).map((s) => s.title)).toEqual([
      "Backlog",
      "In progress",
      "In review",
      "Done",
    ]);
    expect(listSections(rows, "archived", false, { groupBy: "manualStatus" }).map((s) => [s.title, s.data.map((r) => r.key)])).toEqual([
      ["Done", ["arch-2"]],
      ["Canceled", ["arch-1"]],
    ]);
  });

  it("classifies, counts, and groups sessions by live runtime status (Needs you → Running → Unread → Idle)", () => {
    const liveRows = chatRows([
      session("s-wait", { tabs: [{ id: "t1", harness: "claude", status: "waiting" }] }),
      session("s-run", { tabs: [{ id: "t2", harness: "codex", status: "in_progress" }] }),
      session("s-unread", { tabs: [{ id: "t3", harness: "claude", status: "completed", markedUnread: true }] }),
      session("s-idle", { tabs: [{ id: "t4", harness: "claude", status: "idle" }] }),
    ]);

    expect(liveRows.map((r) => [r.key, liveStatusOf(r.session), r.liveStatus])).toEqual([
      ["s-wait", "needs_attention", "needs_attention"],
      ["s-run", "running", "running"],
      ["s-unread", "unread", "unread"],
      ["s-idle", "idle", "idle"],
    ]);
    expect(liveStatusCounts(liveRows)).toEqual({ needs_attention: 1, running: 1, unread: 1, idle: 1 });
    const sections = liveStatusSections(liveRows);
    expect(sections.map((s) => [s.key, s.title, liveStatusFromSectionKey(s.key), s.data.map((r) => r.key)])).toEqual([
      ["live-status:needs_attention", "Needs you", "needs_attention", ["s-wait"]],
      ["live-status:running", "Running", "running", ["s-run"]],
      ["live-status:unread", "Unread", "unread", ["s-unread"]],
      ["live-status:idle", "Idle", "idle", ["s-idle"]],
    ]);
  });

  it("hides swarm worker tabs from Sessions list expansion and tab strip unless explicitly selected", () => {
    const swarmed = session("s-swarm", {
      title: "/swarm start analysing bots",
      tabs: [
        { id: "coord", title: "Start analysing bots", harness: "antigravity", status: "in_progress" },
        { id: "w1", title: "@t3-orca-ux", harness: "claude", status: "completed", swarmWorker: "t3-orca-ux" },
        { id: "w2", title: "@bots-mobile-v2", harness: "codex", status: "idle" },
      ],
    });
    const row = one(swarmed);
    // Only the coordinator tab is listed in the row, so tapping opens directly instead of expanding 3 tabs.
    expect(row.tabs.map((t) => t.id)).toEqual(["coord"]);
    expect(row.tabId).toBe("coord");
    expect(branchChats(swarmed).map((t) => t.id)).toEqual(["coord"]);
    // Explicitly viewing a swarm worker tab keeps that active tab visible in the strip.
    expect(branchChats(swarmed, { selectedTabId: "w1" }).map((t) => t.id)).toEqual(["coord", "w1"]);
  });

  it("does not keep a read swarm session unread when hidden swarm worker tabs are completed", () => {
    const readSwarm = session("s-swarm-read", {
      title: "/swarm start analysing bots",
      tabs: [
        { id: "coord", title: "Start analysing bots", harness: "antigravity", status: "idle" },
        { id: "w1", title: "@t3-orca-ux", harness: "claude", status: "completed", swarmWorker: "t3-orca-ux" },
        { id: "w2", title: "@bots-mobile-v2", harness: "codex", status: "completed" },
      ],
    });
    const row = one(readSwarm);
    expect(row.unread).toBe(false);
    expect(row.liveStatus).toBe("idle");
    expect(liveStatusOf(readSwarm)).toBe("idle");

    // When the coordinator tab itself is unread, the session is still unread.
    const unreadSwarm = session("s-swarm-unread", {
      title: "/swarm start analysing bots",
      tabs: [
        { id: "coord", title: "Start analysing bots", harness: "antigravity", status: "completed" },
        { id: "w1", title: "@t3-orca-ux", harness: "claude", status: "completed", swarmWorker: "t3-orca-ux" },
      ],
    });
    expect(one(unreadSwarm).unread).toBe(true);
    expect(liveStatusOf(unreadSwarm)).toBe("unread");
  });
});

describe("a session with an Autopilot pipeline", () => {
  const finished = (pipeline?: SessionSummary["pipeline"]) => session("run", { tabs: [{ id: "t", harness: "claude", status: "completed" }], pipeline });

  it.each(needsPersonCases)("$name: the filters and groups agree with the desktop", ({ pipeline, needsPerson }) => {
    const row = one(finished(pipeline));
    const working = pipeline.state === "working" || pipeline.state === "waiting";
    expect(row.needsYou).toBe(needsPerson);
    expect(row.liveStatus).toBe(needsPerson ? "needs_attention" : working ? "running" : "unread");
    expect(filterCounts([row])).toEqual({ all: 1, needs: needsPerson ? 1 : 0, working: working ? 1 : 0 });
  });

  it("reads what the run is at, and an agent's own question before it", () => {
    expect(one(finished({ state: "needsYou", stage: "merge", reason: { kind: "checksFailed" }, pr: { number: 427, url: "https://github.com/orchard/web/pull/427" } })).status).toMatchObject({ words: "Needs you · PR #427", mark: "failed" });
    expect(one(finished({ state: "needsYou", reason: { kind: "pullRequestClosed" } })).status).toMatchObject({ words: "Pull request closed", mark: "idle" });
    const asks = reported("asks", [{ status: "waiting", activity: "needs_answer" }], {}, { pipeline: { state: "working", stage: "work" } });
    expect(one(asks)).toMatchObject({ needsYou: true, liveStatus: "needs_attention", status: { words: "Needs your answer", mark: "answer" } });
  });

  it("changes nothing for a computer that sends no pipeline", () => {
    expect(one(finished())).toMatchObject({ needsYou: false, liveStatus: "unread" });
  });

  it("moves a Needs you pipeline back to working once an agent tab is actively running again", () => {
    const running = session("run-active", {
      tabs: [{ id: "t", harness: "claude", status: "in_progress" }],
      pipeline: { state: "needsYou", stage: "work", reason: { kind: "authorNotDone" } },
    });
    expect(one(running)).toMatchObject({ needsYou: false, liveStatus: "running", status: { words: "Working", mark: "working" } });
    // If another tab is waiting, Needs you still wins.
    const mixed = session("run-mixed", {
      tabs: [{ id: "t1", harness: "claude", status: "in_progress" }, { id: "t2", harness: "claude", status: "waiting" }],
      pipeline: { state: "needsYou", stage: "work" },
    });
    expect(one(mixed)).toMatchObject({ needsYou: true, liveStatus: "needs_attention" });
  });
});

describe("the bot a session works for", () => {
  const atlas = { id: "b1", name: "Atlas", roleTemplateId: "cto" };

  it("is named on the row: started by it, or a chat of it", () => {
    expect(one(session("a", { bot: atlas })).bot).toEqual({ ...atlas, label: "Started by Atlas" });
    expect(one(session("b", { bot: { ...atlas, chat: true } })).bot?.label).toBe("Chat of Atlas");
  });

  it("is found by its name", () => {
    expect(chatRows([session("a", { bot: atlas }), session("b")], "atlas").map((row) => row.key)).toEqual(["a"]);
  });

  it("is left out for a computer that sends none, or no name for it", () => {
    for (const bot of [undefined, null, { ...atlas, name: " " }, { id: "b1" }]) {
      expect(one(session("a", { bot } as Partial<SessionSummary>)).bot).toBeNull();
    }
  });
});

describe("a chat that goes on by itself", () => {
  const cutOff = (goesOnAt: number | null | undefined, rowStatus: SessionStatusInput | undefined = { tabs: [{ status: "in_progress", activity: "going_on" }] }) =>
    session("a", { rowStatus, tabs: [{ id: "t", harness: "claude", status: "waiting", ...(goesOnAt === undefined ? {} : { goesOnAt }) }] });
  const soon = () => Date.now() + 10_000;

  it("needs nobody: it is at work in the row, the groups, the filters and the tab strip", () => {
    const row = one(cutOff(soon()));
    expect(row).toMatchObject({ needsYou: false, liveStatus: "running" });
    expect(row.status).toMatchObject({ mark: "working", words: "Working" });
    expect(row.tabs[0].status.mark).toBe("working");
    expect(filterCounts([row])).toMatchObject({ needs: 0, working: 1 });
    expect(branchChats(cutOff(soon()))[0].state).toBe("working");
  });

  it("reads the same from a computer that sends no row facts with it", () => {
    expect(one({ ...cutOff(soon()), rowStatus: undefined })).toMatchObject({ needsYou: false, liveStatus: "running" });
  });

  it("needs the person once its time has run out and nothing came: the computer may be gone", () => {
    const row = one(cutOff(Date.now() - GOES_ON_GRACE_MS - 1));
    expect(row).toMatchObject({ needsYou: true, liveStatus: "needs_attention" });
    expect(row.status.words).toBe("Needs you");
    expect(row.tabs[0].status.mark).toBe("answer");
    expect(branchChats(row.session)[0].state).toBe("needs");
  });

  it("needs the person when it does not go on, as from an older computer", () => {
    for (const goesOnAt of [undefined, null]) {
      expect(one(cutOff(goesOnAt, { tabs: [{ status: "waiting", activity: null }] }))).toMatchObject({ needsYou: true, liveStatus: "needs_attention" });
    }
  });

  it("still needs the person for what another of its chats asks", () => {
    const asks = session("a", {
      rowStatus: { tabs: [{ status: "in_progress", activity: "going_on" }, { status: "waiting", activity: "needs_answer" }] },
      tabs: [{ id: "t", harness: "claude", status: "waiting", goesOnAt: soon() }, { id: "u", harness: "codex", status: "waiting" }],
    });
    expect(one(asks)).toMatchObject({ needsYou: true, liveStatus: "needs_attention", tabId: "u" });
  });
});

describe("a chat whose last turn failed", () => {
  const failed = (status: "waiting" | "completed", fields: Partial<SessionSummary> = {}, tab: Partial<SessionSummary["tabs"][number]> = {}) =>
    session("a", { rowStatus: { tabs: [{ status: "completed", activity: "turn_failed" }] }, tabs: [{ id: "t", harness: "codex", status, turnFailed: true, ...tab }], ...fields });

  it("is news and calls nobody, whether its warning stands in the chat or not", () => {
    for (const status of ["waiting", "completed"] as const) {
      const row = one(failed(status));
      expect(row, status).toMatchObject({ needsYou: false, unread: true, liveStatus: "unread" });
      expect(row.status, status).toMatchObject({ mark: "failed", words: "Failed" });
      expect(row.tabs[0].status.mark, status).toBe("failed");
      expect(filterCounts([row]), status).toMatchObject({ needs: 0, working: 0 });
      expect(branchChats(row.session)[0], status).toMatchObject({ state: "done", unread: true });
    }
  });

  it("reads the same from a computer that sends no row facts with it", () => {
    expect(one(failed("waiting", { rowStatus: undefined }))).toMatchObject({ needsYou: false, unread: true, status: { words: "Failed" } });
  });

  it("goes on by itself first, and is failed once that time has run out", () => {
    const facts = { rowStatus: { tabs: [{ status: "in_progress" as const, activity: "going_on" as const }] } };
    expect(one(failed("waiting", facts, { goesOnAt: Date.now() + 10_000 }))).toMatchObject({ needsYou: false, unread: false, liveStatus: "running" });
    expect(one(failed("waiting", facts, { goesOnAt: Date.now() - GOES_ON_GRACE_MS - 1 }))).toMatchObject({ needsYou: false, unread: true, status: { words: "Failed" } });
  });

  it("asks for the person when the computer does not say that it failed", () => {
    expect(one(failed("waiting", { rowStatus: { tabs: [{ status: "waiting", activity: null }] } }, { turnFailed: undefined }))).toMatchObject({ needsYou: true, liveStatus: "needs_attention" });
  });
});

describe("chatRows multi-tab parity and 3,000-session scale", () => {
  it("matches exact multi-tab status, tie-breaking, hidden swarm tabs, and per-tab timestamps", () => {
    const swarmedMixed = session("mix-swarm", {
      title: "Mixed swarm",
      modified: "2026-11-07T10:00:00Z",
      tabs: [
        { id: "t-idle", harness: "claude", status: "idle", title: "Main", modified: "2026-11-07T10:00:00Z" },
        { id: "t-worker", harness: "codex", status: "waiting", title: "@worker-1", swarmWorker: "worker-1", modified: "2026-11-07T10:05:00Z" },
        { id: "t-work", harness: "codex", status: "in_progress", title: "Review", modified: "2026-11-07T09:30:00Z" },
        { id: "t-ask", harness: "claude", status: "waiting", title: "Ask", modified: "2026-11-07T09:45:00Z" },
      ],
      rowStatus: {
        tabs: [
          { status: "idle" },
          { status: "waiting", activity: "needs_permission" },
          { status: "in_progress" },
          { status: "waiting", activity: "needs_answer" },
        ],
        ...pr({ checks: "FAILURE" }),
      },
    });
    const row = one(swarmedMixed);
    // Visible tabs exclude @worker-1, so tap opens t-ask (highest urgency among visible tabs).
    expect(row.tabs.map((t) => [t.id, t.status.status.id, t.status.mark, t.time])).toEqual([
      ["t-idle", "no_changes", "idle", Date.parse("2026-11-07T10:00:00Z")],
      ["t-work", "working", "working", Date.parse("2026-11-07T09:30:00Z")],
      ["t-ask", "needs_answer", "answer", Date.parse("2026-11-07T09:45:00Z")],
    ]);
    expect(row.tabId).toBe("t-ask");
    expect(row.status.status.id).toBe("needs_permission");
    expect(row.needsYou).toBe(true);

    // Equal-priority visible tabs keep the first matching tab id.
    const tied = one(reported("tied", [
      { status: "idle" },
      { status: "in_progress" },
      { status: "in_progress" },
    ]));
    expect(tied.tabId).toBe("tied-t1");

    // Mismatched rowStatus.tabs length falls back to each tab's own status.
    const mismatched = one(session("mismatch", {
      tabs: [
        { id: "m1", harness: "claude", status: "completed" },
        { id: "m2", harness: "codex", status: "waiting" },
      ],
      rowStatus: { tabs: [{ status: "idle" }] },
    }));
    expect(mismatched.tabs.map((t) => [t.id, t.status.mark])).toEqual([["m1", "done"], ["m2", "answer"]]);
    expect(mismatched.tabId).toBe("m2");
  });

  it("handles 3,000 mixed sessions accurately with Needs you ordered ahead of recent activity", () => {
    const now = Date.parse("2026-11-07T12:00:00Z");
    const sessions: SessionSummary[] = Array.from({ length: 3000 }, (_, i) => {
      const mod = new Date(now - i * 60_000).toISOString();
      if (i % 60 === 0) {
        return reported(`s-${i}`, [{ status: "idle" }, { status: "waiting", activity: "needs_permission" }], {}, { modified: mod });
      }
      if (i % 15 === 0) {
        return reported(`s-${i}`, [{ status: "completed" }, { status: "in_progress" }], {}, { modified: mod });
      }
      if (i % 6 === 0) {
        return reported(`s-${i}`, [{ status: "completed" }], { ...pr({ checks: "FAILURE", number: 1000 + i }) }, { modified: mod });
      }
      return reported(`s-${i}`, [{ status: "idle" }, { status: "idle" }], { work: i % 2 === 0 ? "uncommitted" : "none" }, { modified: mod });
    });

    const rows = chatRows(sessions, "", now);
    expect(rows).toHaveLength(3000);
    const needsCount = rows.filter((r) => r.needsYou).length;
    expect(needsCount).toBe(50);
    // Every needsYou row precedes every non-needsYou row, each group sorted descending by time.
    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1]!;
      const curr = rows[i]!;
      if (prev.needsYou === curr.needsYou) {
        expect(prev.time).toBeGreaterThanOrEqual(curr.time);
      } else {
        expect(prev.needsYou).toBe(true);
        expect(curr.needsYou).toBe(false);
      }
    }
    // Spot-check selected urgent tab ids across representative rows.
    const permRow = rows.find((r) => r.key === "s-0")!;
    expect(permRow.tabId).toBe("s-0-t1");
    expect(permRow.status.status.id).toBe("needs_permission");
    const workRow = rows.find((r) => r.key === "s-15")!;
    expect(workRow.tabId).toBe("s-15-t1");
    expect(workRow.tabs[0]!.status.mark).toBe("done");
    expect(workRow.tabs[1]!.status.mark).toBe("working");
    const prRow = rows.find((r) => r.key === "s-6")!;
    expect(prRow.status.words).toBe("Checks failing · PR #1006");
  });
});
