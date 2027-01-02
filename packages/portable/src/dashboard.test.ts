import { describe, expect, it } from "vitest";
import { pipelineGroup, type PipelineFacts } from "./pipelineSummary";
import { dashboardPreferences, DEFAULT_DASHBOARD_PREFERENCES, filterSessions, isUnread, nextDashboardSort, NO_FILTERS, sessionColumn, sortDashboardRows, TABLE_COLUMNS, tableColumns, toggleTableColumn, WHERE_COLUMN, type ColumnId, type DashboardSession, type DashboardTableRow, type SessionActivityInput, workspaceName } from "./dashboard";

const row = (id: string, patch: Partial<DashboardTableRow> = {}): DashboardTableRow => ({
  id, status: "Needs you", name: "Task 2", project: "Api", where: "Cloud", branch: "feature/2", agent: "Claude", pr: 2, changes: 9, owner: "Amy",
  updated: "2026-11-01T12:00:00Z", created: "2026-10-01T12:00:00Z", ...patch,
});

describe("table sorting", () => {
  it.each(TABLE_COLUMNS)("sorts $id in both directions without changing the input", ({ id }) => {
    const larger = row("b", { status: "Working", name: "Task 10", project: "Site", where: "Local", branch: "feature/10", agent: "Codex", pr: 10, changes: 100, owner: "Zoe", updated: "2026-11-02T12:00:00Z", created: "2026-10-02T12:00:00Z" });
    const input = [larger, row("a")];
    const ascending = nextDashboardSort({ column: id, direction: "desc" }, id);
    expect(sortDashboardRows(input, ascending).map((r) => r.id)).toEqual(["a", "b"]);
    expect(sortDashboardRows(input, nextDashboardSort(ascending, id)).map((r) => r.id)).toEqual(["b", "a"]);
    expect(input.map((r) => r.id)).toEqual(["b", "a"]);
  });
  it("compares instants with timezone offsets and always puts missing/invalid values last", () => {
    const rows = [row("unknown", { updated: "invalid" }), row("later", { updated: "2026-11-01T10:00:00-04:00" }), row("earlier")];
    expect(sortDashboardRows(rows, { column: "updated", direction: "asc" }).map((r) => r.id)).toEqual(["earlier", "later", "unknown"]);
    expect(sortDashboardRows(rows, { column: "updated", direction: "desc" }).map((r) => r.id)).toEqual(["later", "earlier", "unknown"]);
    expect(sortDashboardRows([row("unknown", { pr: null }), row("known")], { column: "pr", direction: "desc" }).map((r) => r.id)).toEqual(["known", "unknown"]);
  });
  it("breaks ties by identity consistently and starts a newly chosen column ascending", () => {
    expect(sortDashboardRows([row("b"), row("a")], { column: "name", direction: "desc" }).map((r) => r.id)).toEqual(["a", "b"]);
    expect(nextDashboardSort({ column: "updated", direction: "asc" }, "name")).toEqual({ column: "name", direction: "asc" });
  });
  it("matches comparator semantics identically across all columns, directions, ties, statuses, and missing or invalid dates", () => {
    const STATUS_ORDER = ["Needs approval", "Needs you", "Working", "Opening pull request", "Addressing findings", "Resolving conflicts", "Checking", "Merging", "Waiting for checks", "Waiting for GitHub", "Checks failing", "Draft PR", "In review", "Ready to merge", "Uncommitted", "Not started", "No changes", "Stopped", "Pull request closed", "Merged"];
    const NEEDS_YOU_RANK = STATUS_ORDER.indexOf("Needs you");
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const referenceSort = (rows: readonly DashboardTableRow[], sort: { column: typeof TABLE_COLUMNS[number]["id"]; direction: "asc" | "desc" }) => {
      const val = (item: DashboardTableRow): string | number | null => {
        const raw = item[sort.column];
        if (raw === null || raw === undefined || raw === "") return null;
        if (sort.column === "updated" || sort.column === "created") {
          const parsed = Date.parse(String(raw));
          return Number.isFinite(parsed) ? parsed : null;
        }
        if (sort.column === "status") {
          const label = String(raw).split(" · ")[0];
          const rank = STATUS_ORDER.indexOf(label);
          if (item.needsPerson && rank !== 0) return NEEDS_YOU_RANK;
          return rank < 0 ? STATUS_ORDER.length : rank;
        }
        return raw;
      };
      return [...rows].sort((left, right) => {
        const a = val(left), b = val(right);
        if (a === null || b === null) return a === b ? left.id.localeCompare(right.id) : a === null ? 1 : -1;
        const compared = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
        return compared ? compared * (sort.direction === "asc" ? 1 : -1) : left.id.localeCompare(right.id);
      });
    };

    const fixtures: DashboardTableRow[] = [
      row("z-tie", { status: "Ready to merge · PR #12", needsPerson: true, name: "Task 2", project: "Api", where: "Cloud", branch: "feat/a", agent: "Claude", pr: 12, changes: 0, owner: "Amy", updated: "2026-11-01T12:00:00Z", created: "2026-10-01T08:00:00-04:00" }),
      row("A-tie", { status: "Needs approval", needsPerson: true, name: "Task 2", project: "Api", where: "Cloud", branch: "feat/a", agent: "Claude", pr: 12, changes: 0, owner: "Amy", updated: "2026-11-01T08:00:00-04:00", created: "2026-10-01T12:00:00Z" }),
      row("a-tie", { status: "Future status · PR #99", needsPerson: false, name: "Task 10", project: "api", where: "This Mac", branch: null, agent: "Codex", pr: null, changes: null, owner: null, updated: "not-a-date", created: "" }),
      row("empty", { status: "", needsPerson: true, name: "", project: null, where: undefined, branch: "", agent: null, pr: 1, changes: 42, owner: "Zoe", updated: null, created: "invalid" }),
      row("unknown-person", { status: "Future status", needsPerson: true, name: "Task 1", project: "Web", where: "Mac mini", branch: "main", agent: "Claude", pr: 100, changes: 42, owner: "Bob", updated: "2026-11-02T00:00:00.000Z", created: "2026-09-15T00:00:00Z" }),
      row("merged", { status: "Merged · PR #5", needsPerson: false, name: "Task 10", project: "Web", where: null, branch: "fix/1", agent: "Gemini", pr: 5, changes: 7, owner: "Bob", updated: "2026-10-31T23:59:59Z", created: null }),
    ];

    for (const { id: column } of TABLE_COLUMNS) {
      for (const direction of ["asc", "desc"] as const) {
        const expected = referenceSort(fixtures, { column, direction }).map((item) => item.id);
        const actual = sortDashboardRows(fixtures, { column, direction }).map((item) => item.id);
        expect(actual, `${column} ${direction}`).toEqual(expected);
      }
    }
    expect(sortDashboardRows([], { column: "updated", direction: "desc" })).toEqual([]);
    const single = [fixtures[0]!];
    const singleSorted = sortDashboardRows(single, { column: "updated", direction: "desc" });
    expect(singleSorted).toEqual(single);
    expect(singleSorted).not.toBe(single);
  });
});

describe("column preferences", () => {
  it.each(TABLE_COLUMNS.filter((c) => c.id !== "name"))("hides and restores $id without changing the original", ({ id }) => {
    const hidden = toggleTableColumn([], id);
    expect(hidden).toEqual([id]);
    expect(toggleTableColumn(hidden, id)).toEqual([]);
    expect(hidden).toEqual([id]);
    const saved = { view: "table", sort: { column: id, direction: "asc" }, hiddenColumns: hidden, compact: true, owners: ["amy"], columnSet: 2 };
    expect(dashboardPreferences(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });
  it("never hides the session column and sanitizes persisted data", () => {
    expect(toggleTableColumn([], "name")).toEqual([]);
    expect(dashboardPreferences({ hiddenColumns: TABLE_COLUMNS.map((c) => c.id), columnSet: 2 }).hiddenColumns).not.toContain("name");
    expect(dashboardPreferences({ view: "bad", sort: { column: "bad" }, hiddenColumns: ["bad", "pr", "pr"], compact: "yes", owners: [1, "amy", "amy"], columnSet: 2 }))
      .toEqual({ ...DEFAULT_DASHBOARD_PREFERENCES, hiddenColumns: ["pr"], owners: ["amy"] });
    expect(dashboardPreferences(null)).toEqual(DEFAULT_DASHBOARD_PREFERENCES);
  });
  it("hides the PR and Created columns once for choices saved before them, so the default set fits 1440 wide", () => {
    expect(dashboardPreferences({ view: "table", hiddenColumns: ["branch"] }).hiddenColumns).toEqual(["branch", "pr", "created"]);
    expect(dashboardPreferences({ view: "table", hiddenColumns: [], columnSet: 2 }).hiddenColumns).toEqual([]);
  });
});

describe("status sorting", () => {
  it("orders by the session's own status, what needs the reader first, whatever PR it names", () => {
    const rows = ["Merged", "In review · PR #212", "Needs approval", "Checks failing · PR #781", "Working"].map((status, index) => row(String(index), { status }));
    expect(sortDashboardRows(rows, { column: "status", direction: "asc" }).map((r) => r.status)).toEqual(["Needs approval", "Working", "Checks failing · PR #781", "In review · PR #212", "Merged"]);
  });
});

it("shares archive, automation, owner, agent, project and search filters across both views", () => {
  const session: DashboardSession = { id: "live", title: "Fix login", projectPath: "/api", cwd: "/api", modified: "2026-11-01", archived: false, tabs: [{ harness: "codex", status: "in_progress" }], automation: { id: "auto" }, ownerId: "amy" };
  const archived = { ...session, id: "archived", archived: true };
  const options = { query: "login api", projectName: () => "Api", filters: { ...NO_FILTERS, projects: ["/api"], harnesses: ["codex"], owners: ["amy"], automations: "only" as const } };
  expect(filterSessions([session, archived], options)).toEqual([session]);
  expect(filterSessions([session, archived], { ...options, filters: { ...options.filters, archived: "only" } })).toEqual([archived]);
  expect(filterSessions([session, archived], { ...options, filters: { ...options.filters, columns: ["working"], archived: "show" } })).toEqual([session, archived]);
  // Automations are hidden unless asked for, as the toolbar's chip says.
  expect(filterSessions([session], { ...options, filters: { ...options.filters, automations: undefined } })).toEqual([]);
  expect(filterSessions([session, { ...session, id: "plain", automation: null }], { ...options, filters: { ...options.filters, automations: "show" } }).map((s) => s.id)).toEqual(["live", "plain"]);
  expect(filterSessions([{ ...session, automation: null }, { ...session, ownerId: "zoe" }, { ...session, tabs: [] }], options)).toEqual([]);
  expect(filterSessions([session], { ...options, query: "nothing" })).toEqual([]);
});

it("keeps an automation's session in sight while automations are hidden, if it needs the reader or its Autopilot run goes on", () => {
  const automation: DashboardSession = { id: "run", title: "#12 Add due dates", projectPath: "/api", cwd: "/api", modified: "2026-12-24", archived: false, tabs: [{ harness: "claude", status: "completed" }], automation: { id: "worker" } };
  const run = (group: "needs" | "working" | null) => ({ ...automation, pipeline: { group } as DashboardSession["pipeline"] });
  const shown = (session: DashboardSession, automations?: "hide" | "show" | "only") => filterSessions([session], { query: "", projectName: () => "Api", filters: { ...NO_FILTERS, automations } }).length === 1;
  // A finished chore, a merged run and a chore at work stay hidden.
  expect(shown(automation)).toBe(false);
  expect(shown(run(null))).toBe(false);
  expect(shown({ ...automation, tabs: [{ harness: "claude", status: "in_progress" }] })).toBe(false);
  // Ready to merge or stopped for a person, a question from the agent, and a ticket on its way.
  expect(shown(run("needs"))).toBe(true);
  expect(shown({ ...automation, tabs: [{ harness: "claude", status: "waiting" }] })).toBe(true);
  expect(shown(run("working"))).toBe(true);
  expect(shown(run("needs"), "hide")).toBe(true);
  // An archived one is the archive filter's to show, and "Only automations" still means only those.
  expect(filterSessions([{ ...run("needs"), archived: true }], { query: "", projectName: () => "Api", filters: { ...NO_FILTERS, archived: "show" } })).toEqual([]);
  expect(shown({ ...run("needs"), automation: null }, "only")).toBe(false);
});

describe("the Where column (PRO-346)", () => {
  it("is offered after Project only when asked, leaving the usual columns as they were", () => {
    expect(tableColumns(true)).toBe(TABLE_COLUMNS);
    expect(tableColumns(false).map((c) => c.id)).toEqual(TABLE_COLUMNS.map((c) => c.id).filter((id) => id !== "where"));
    expect(tableColumns(true).map((c) => c.id).indexOf("where")).toBe(tableColumns(true).map((c) => c.id).indexOf("project") + 1);
    expect(WHERE_COLUMN.label).toBe("Where");
  });
  it("sorts by where a session runs, rows without it last", () => {
    const rows = [row("a", { where: "This Mac" }), row("b", { where: "Cloud" }), row("c", { where: null }), row("d", { where: "Mac mini" })];
    expect(sortDashboardRows(rows, { column: "where", direction: "asc" }).map((r) => r.id)).toEqual(["b", "d", "a", "c"]);
    expect(sortDashboardRows(rows, { column: "where", direction: "desc" }).map((r) => r.id)).toEqual(["a", "d", "b", "c"]);
  });
  it("keeps a saved Where choice, and the last column offered stays shown", () => {
    expect(dashboardPreferences({ sort: { column: "where", direction: "asc" }, hiddenColumns: ["where"], columnSet: DEFAULT_DASHBOARD_PREFERENCES.columnSet })).toMatchObject({ sort: { column: "where", direction: "asc" }, hiddenColumns: ["where"] });
    const allButWhere = tableColumns(true).filter((c) => c.id !== "where").map((c) => c.id);
    expect(toggleTableColumn(allButWhere, "where", tableColumns(true))).toEqual(allButWhere);
    // Where hidden too still leaves Name, as Where is not always offered.
    expect(dashboardPreferences({ hiddenColumns: [...allButWhere, "where"] }).hiddenColumns).not.toContain("name");
  });
});

describe("a session's column with an Autopilot pipeline", () => {
  const TABS = {
    waiting: { tabs: [{ harness: "claude", status: "waiting" }] },
    running: { tabs: [{ harness: "claude", status: "in_progress" }] },
    background: { tabs: [{ harness: "claude", status: "completed" }], rowStatus: { tabs: [{ activity: "background" }] } },
    finished: { tabs: [{ harness: "claude", status: "completed" }] },
    read: { tabs: [{ harness: "claude", status: "idle" }], hasMessages: true },
    empty: { tabs: [{ harness: "claude", status: "idle" }] },
  } satisfies Record<string, SessionActivityInput>;
  const TODAY = { waiting: "needs", running: "working", background: "working", finished: "done", read: "done", empty: "not-started" } as const;
  const all = <T,>(column: T) => ({ waiting: "needs" as const, running: column, background: column, finished: column, read: column, empty: column });
  const needsUnlessWorking = { waiting: "needs" as const, running: "working" as const, background: "needs" as const, finished: "needs" as const, read: "needs" as const, empty: "needs" as const };
  const EXPECTED: [string, PipelineFacts | null, Record<keyof typeof TABS, ColumnId>][] = [
    ["no pipeline", null, TODAY],
    ["working", { state: "working" }, all("working")],
    ["waiting", { state: "waiting" }, all("working")],
    ["readyToMerge", { state: "readyToMerge", reason: { kind: "autoMergeOff" } }, needsUnlessWorking],
    ["needsYou", { state: "needsYou", reason: { kind: "checksFailed" } }, needsUnlessWorking],
    ["needsYou, no reason", { state: "needsYou" }, needsUnlessWorking],
    ["needsYou, pull request closed", { state: "needsYou", reason: { kind: "pullRequestClosed" } }, TODAY],
    ["merged", { state: "merged" }, TODAY],
    ["stopped", { state: "stopped" }, TODAY],
    ["a state this build does not know", { state: "somethingNewer" }, TODAY],
  ];
  const PAIRS = EXPECTED.flatMap(([name, pipeline, columns]) => (Object.keys(TABS) as (keyof typeof TABS)[]).map((tab) => ({ name, tab, pipeline, column: columns[tab] })));

  it.each(PAIRS)("$name with a $tab tab is in $column", ({ tab, pipeline, column }) => {
    const session: SessionActivityInput = TABS[tab];
    expect(sessionColumn(pipeline ? { ...session, pipeline: { group: pipelineGroup(pipeline) } } : session)).toBe(column);
  });

  it("leaves an unread answer unread wherever the pipeline puts the session", () => {
    for (const group of ["needs", "working", null] as const) {
      expect(isUnread({ ...TABS.finished, pipeline: { group } })).toBe(true);
      expect(isUnread({ ...TABS.read, pipeline: { group } })).toBe(false);
    }
  });

  it("sorts a run that waits for a person with Needs you, before a pull request that is merely ready", () => {
    const rows = [row("github", { status: "Ready to merge · PR #1" }), row("run", { status: "Ready to merge · PR #2", needsPerson: true }), row("busy", { status: "Addressing findings · PR #3" }), row("asks", { status: "Needs approval" })];
    expect(sortDashboardRows(rows, { column: "status", direction: "asc" }).map((r) => r.id)).toEqual(["asks", "run", "busy", "github"]);
  });
});

describe("workspace name", () => {
  const at = (cwd: string) => workspaceName({ id: "a", title: "A", projectPath: cwd, cwd, modified: "2026-11-01", archived: false, tabs: [] });
  it("is the last folder of the path, with or without a slash at its end", () => {
    expect([at("/work/api"), at("/work/api///"), at("/")]).toEqual(["api", "api", "/"]);
  });
  it("reads a path of very many slashes at once", () => {
    const start = performance.now();
    expect(at(`/work${"/".repeat(200_000)}api`)).toBe("api");
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});
