import { describe, expect, it } from "vitest";
import { requestCardId, islandView, newsCardId, type IslandInput, type IslandView, type IslandWait } from "./island";
import type { PendingAsk } from "@/lib/transcript";
import type { SessionEntry, TabStatus } from "@/types/session";
import example from "./fixtures/islandView.json";

const session = (id: string, status: TabStatus, more: Partial<SessionEntry> = {}): SessionEntry => ({
  id, title: `Session ${id}`, projectPath: "/work/storefront", cwd: "/work/storefront", archived: false, parent: null, activeTab: "t",
  tabs: [{ id: "t", harness: "codex", status }], ...more,
} as unknown as SessionEntry);

const command = (text: string, more: Partial<PendingAsk> = {}): PendingAsk => ({
  requestId: "r1", toolUseId: "u1", seq: 1, kind: "permission", toolName: "Bash", input: { command: text },
  options: [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "always", label: "Always allow", kind: "allow_always" }, { id: "no", label: "Deny", kind: "deny" }],
  ...more,
} as PendingAsk);

const question = (labels: string[]): PendingAsk => ({
  requestId: "q1", toolUseId: "u1", seq: 1, kind: "questions",
  questions: [{ question: "Which total?", header: "Total", multiSelect: false, options: labels.map((label) => ({ label, description: "" })) }],
} as unknown as PendingAsk);

const wait = (ask: PendingAsk | null, since = 1, terminal: string | null = null): IslandWait => ({
  tabId: "t", since, terminal, ask: ask ? { sessionId: "s", tabId: "t", ask } : null,
});

const input = (more: Partial<IslandInput>): IslandInput => ({
  shows: "everything", sessions: [], waits: new Map(), others: [], workingSince: new Map(), news: null, away: true, put: new Set(), busy: () => null, failed: null,
  projectName: () => "storefront", sessionTitle: (s) => s.title, muted: () => false, ...more,
});
const waiting = (ask: PendingAsk | null, more: Partial<IslandInput> = {}) => input({ sessions: [session("s", "waiting")], waits: new Map([["s/t", [wait(ask)]]]), ...more });
const text = (view: IslandView) => JSON.stringify(view);

describe("what the island says", () => {
  it("says nothing while nothing runs, and while it is off", () => {
    expect(islandView(input({ sessions: [session("s", "idle"), session("old", "waiting", { archived: true })] })).view).toEqual({});
    expect(islandView(waiting(command("ls"), { shows: "off" })).view).toEqual({});
  });

  it("counts the sessions a person follows, not the helpers they started", () => {
    const sessions = [session("a", "in_progress"), session("b", "in_progress"), session("c", "in_progress", { parent: { sessionId: "a" } } as unknown as Partial<SessionEntry>)];
    expect(islandView(input({ sessions })).view).toMatchObject({ mark: "working", count: 2, list: { word: "2 working" } });
  });

  it("counts a chat that goes on by itself as at work, and one whose turn failed as neither", () => {
    const tab = (more: object) => ({ tabs: [{ id: "t", harness: "codex", status: "waiting", ...more }] }) as unknown as Partial<SessionEntry>;
    const goesOn = session("a", "waiting", tab({ goesOnAt: Date.now() + 10_000 }));
    const { view } = islandView(input({ sessions: [goesOn, session("b", "waiting", tab({ turnFailed: true }))] }));
    expect(view).toMatchObject({ mark: "working", count: 1, list: { word: "1 working", rows: [{ id: "a", agent: "codex", state: "Working" }] } });
    expect(view.card).toBeUndefined();
  });

  it("offers the narrowest yes for a command, beside the whole of it", () => {
    const { view, request } = islandView(waiting(command("pnpm vitest run cart-drawer")));
    expect(view.card).toMatchObject({ word: "Needs you", title: "Run a command?", command: "pnpm vitest run cart-drawer" });
    expect(view.card?.buttons).toEqual([{ id: "deny", label: "Deny" }, { id: "allow", label: "Allow", solid: true }]);
    expect(request?.choices?.find((choice) => choice.id === "allow")?.answer).toEqual({ option: "yes" });
  });

  it.each([
    ["a command too long to read whole", command("x".repeat(241))],
    ["a command that runs in a folder it does not show", command("ls", { input: { command: "ls", cwd: "/elsewhere" } } as Partial<PendingAsk>)],
    ["a command with a safety reason to read", command("ls", { reason: "It writes outside the workspace." })],
    ["an edit", command("", { toolName: "Edit", input: { file_path: "a.ts" } } as Partial<PendingAsk>)],
    ["a plan", command("", { toolName: "ExitPlanMode", input: { plan: "1. Do it" } } as Partial<PendingAsk>)],
    ["a question with an answer longer than a line", question(["Items", "I".repeat(45)])],
  ])("opens the session for %s and offers no answer", (_, ask) => {
    const { view, request } = islandView(waiting(ask));
    expect(view.card?.buttons?.map((button) => button.id)).toEqual(["open"]);
    expect(view.card?.command).toBeUndefined();
    expect(request?.choices).toBeNull();
  });

  it("stacks the answers of one short question", () => {
    const { view } = islandView(waiting(question(["Items only", "Items and shipping"])));
    expect(view.card).toMatchObject({ title: "Which total?", stacked: true, buttons: [{ label: "Items only" }, { label: "Items and shipping" }] });
  });

  it("shows no more than the reader chose", () => {
    const secret = command("deploy --token hunter2");
    const others = [
      { id: "remote:1", agent: "claude", title: "Remote task", project: "api · dev-server", since: 1, failed: false, state: "Needs approval" },
      { id: "auto:1", agent: "claude", title: "Auto PR", project: "api · Autopilot", since: 2, failed: true, state: "Ready to merge" },
    ];
    const name = islandView(waiting(secret, { shows: "sessionName", others })).view;
    expect(text(name)).toContain("Session s");
    expect(text(name)).not.toMatch(/hunter2|Run a command|Needs approval|Ready to merge/);
    expect(name.list?.rows.find((row) => row.id === "desk:remote:1")?.state).toBe("Needs you");
    expect(name.list?.rows.find((row) => row.id === "desk:auto:1")?.state).toBe("Stopped");
    const full = islandView(waiting(secret, { shows: "everything", others })).view;
    expect(full.list?.rows.find((row) => row.id === "desk:remote:1")?.state).toBe("Needs approval");
    expect(full.list?.rows.find((row) => row.id === "desk:auto:1")?.state).toBe("Ready to merge");
    const nothing = islandView(waiting(secret, { shows: "nothing", others })).view;
    expect(text(nothing)).not.toMatch(/hunter2|Session s\b|storefront|Ready to merge/);
    expect(nothing.list).toBeUndefined();
    const news = { sessionId: "s", tabId: "t", at: 5, tookMs: null };
    expect(text(islandView(input({ shows: "nothing", sessions: [session("s", "completed")], news })).view)).not.toMatch(/Session s\b|storefront/);
  });

  it("opens the oldest request first and says how many wait", () => {
    const sessions = [session("new", "waiting"), session("old", "waiting")];
    const waits = new Map([["new/t", [wait(command("ls"), 20)]], ["old/t", [wait(command("pwd"), 10)]]]);
    const { view } = islandView(input({ sessions, waits }));
    expect(view.card).toMatchObject({ note: "1 of 2", command: "pwd" });
    const put = new Set([requestCardId("old", waits.get("old/t")![0])]);
    expect(islandView(input({ sessions, waits, put })).view.card).toMatchObject({ command: "ls" });
  });

  it("opens nothing in front of the app itself or for what was folded away, but keeps its mark", () => {
    const put = new Set([requestCardId("s", wait(command("ls")))]);
    for (const more of [{ away: false }, { put }]) {
      const { view, request } = islandView(waiting(command("ls"), more));
      expect(view.card).toBeUndefined();
      expect(request).toBeNull();
      expect(view).toMatchObject({ mark: "waiting", count: 1 });
    }
  });

  it("tells of a finished turn once, and lets a request go first", () => {
    const news = { sessionId: "done", tabId: "t", at: 5, tookMs: 12 * 60_000 };
    const sessions = [session("done", "completed"), session("s", "waiting")];
    expect(islandView(input({ sessions: sessions.slice(0, 1), news })).view).toMatchObject({ mark: "done", card: { word: "Done", note: "12m", leavesAfterMs: 5000 } });
    expect(islandView(input({ sessions, news, waits: new Map([["s/t", [wait(command("ls"))]]]) })).view.card?.word).toBe("Needs you");
    // Once dismissed, an unread completed session stays listed when recentCompleted is on, and clears when it is off.
    expect(islandView(input({ sessions: sessions.slice(0, 1), news, put: new Set([newsCardId(news)]) })).view).toMatchObject({
      mark: "done",
      count: 1,
      list: { word: "1 done", tone: "done", rows: [{ id: "done", state: "Done", tone: "done" }] },
    });
    expect(islandView(input({ sessions: sessions.slice(0, 1), news, put: new Set([newsCardId(news)]), display: { recentCompleted: false } })).view).toEqual({});
  });

  it("orders Needs you first, then running sessions, then recently completed sessions, and hides Linear issues by default", () => {
    const now = Date.parse("2027-01-02T12:00:00Z");
    const sessions = [
      session("done-old", "idle", { hasMessages: true, lastMessageAt: "2027-01-01T08:00:00Z" }),
      session("done-read", "idle", { hasMessages: true, lastMessageAt: "2027-01-02T11:30:00Z" }),
      session("done-unread", "completed", { modified: "2027-01-02T11:45:00Z" }),
      session("run", "in_progress"),
      session("wait", "waiting"),
    ];
    const others = [
      { id: "remote:1", agent: "claude", title: "Remote task", project: "api · dev-server", since: 1, failed: false, state: "Needs approval" },
      { id: "ticket:lin-1", agent: "claude", title: "PRO-42 Stopped Linear ticket", project: "Autopilot", since: 2, failed: true, state: "Stopped", isIssue: true },
    ];
    const { view } = islandView(input({ sessions, others, now }));
    expect(view).toMatchObject({ mark: "waiting", count: 2, list: { word: "2 need you", note: "1 working" } });
    expect(view.list?.rows.map((row) => [row.id, row.state])).toEqual([
      ["wait", "Needs you"],
      ["desk:remote:1", "Needs approval"],
      ["run", "Working"],
      ["done-unread", "Done"],
      ["done-read", "Done"],
    ]);

    // Turning issues on brings Linear/Autopilot tickets back; turning categories off filters them out cleanly.
    const withIssues = islandView(input({ sessions, others, now, display: { issues: true } })).view;
    expect(withIssues.count).toBe(3);
    expect(withIssues.list?.rows.map((row) => row.id)).toContain("desk:ticket:lin-1");

    const runningOnly = islandView(input({ sessions, others, now, display: { needsYou: false, recentCompleted: false, issues: false } })).view;
    expect(runningOnly).toMatchObject({ mark: "working", count: 1, list: { word: "1 working", rows: [{ id: "run", state: "Working" }] } });
    expect(runningOnly.card).toBeUndefined();
  });

  it("keeps recently completed read sessions in the shortcut list without lighting the folded notch pill", () => {
    const now = Date.parse("2027-01-02T12:00:00Z");
    const sessions = [session("done-read", "idle", { hasMessages: true, lastMessageAt: "2027-01-02T11:30:00Z" })];
    const { view } = islandView(input({ sessions, now }));
    expect(view.mark).toBeUndefined();
    expect(view.list).toMatchObject({ word: "1 done", tone: "done", rows: [{ id: "done-read", state: "Done" }] });
  });

  it("never leaks stopped Autopilot or ticket-backed local sessions into recently completed rows or duplicates them", () => {
    const now = Date.parse("2027-01-02T12:00:00Z");
    const sessions = [
      session("auto-session", "completed", { modified: "2027-01-02T11:50:00Z" }),
      session("ticket-session", "completed", { modified: "2027-01-02T11:40:00Z" }),
      session("normal-done", "completed", { modified: "2027-01-02T11:30:00Z" }),
    ];
    const others = [
      { id: "auto-session", agent: "codex", title: "Autopilot stop", project: "storefront · Autopilot", since: 1, failed: true, state: "Stopped", isIssue: true, sessionIds: ["auto-session"] },
      { id: "ticket:lin-1", agent: "claude", title: "PRO-42 Stopped ticket", project: "Autopilot", since: 2, failed: true, state: "Stopped", isIssue: true, sessionIds: ["ticket-session"] },
    ];
    const hidden = islandView(input({ sessions, others, now })).view;
    expect(hidden.list?.rows.map((row) => row.id)).toEqual(["normal-done"]);
    expect(hidden).toMatchObject({ mark: "done", count: 1 });

    const shown = islandView(input({ sessions, others, now, display: { issues: true } })).view;
    expect(shown.list?.rows.map((row) => row.id)).toEqual(["normal-done", "desk:auto-session", "desk:ticket:lin-1"]);
  });

  it("lets no folded request hide another, in the same tab or in another tab of its session", () => {
    const two = session("s", "waiting", { tabs: [{ id: "t", harness: "codex", status: "waiting" }, { id: "u", harness: "claude", status: "waiting" }] } as unknown as Partial<SessionEntry>);
    const first = wait(command("ls"));
    const next = wait(command("pwd", { requestId: "r2" }));
    const other = { ...wait(command("whoami", { requestId: "r3" }), 2), tabId: "u" };
    const waits = new Map([["s/t", [first, next]], ["s/u", [other]]]);
    const shown = (...folded: IslandWait[]) => islandView(input({ sessions: [two], waits, put: new Set(folded.map((one) => requestCardId("s", one))) }));
    expect(shown().view.card).toMatchObject({ command: "ls", note: "1 of 3" });
    expect(shown(first).view.card).toMatchObject({ command: "pwd", note: "1 of 2" });
    expect(shown(first, next).view.card).toMatchObject({ command: "whoami", agent: "claude" });
    expect([...shown(first, next).told]).toEqual(["s/u"]);
    // It is still one session that needs the reader.
    expect(shown().view.count).toBe(1);
  });

  it("names the folder a command runs in when that is not the session's own", () => {
    const { view } = islandView(waiting({ ...command("rm -rf build"), folder: "/work/other" } as PendingAsk));
    expect(view.card).toMatchObject({ title: "Run a command in /work/other?", command: "rm -rf build" });
    // One that reads as another folder than it is has to be opened.
    const disguised = islandView(waiting({ ...command("rm -rf build"), folder: "/work/s\u0430fe" } as PendingAsk));
    expect(disguised.view.card?.buttons?.map((button) => button.id)).toEqual(["open"]);
  });

  it("keeps the pressed answer busy, and says when it was not used", () => {
    const card = requestCardId("s", wait(command("ls")));
    expect(islandView(waiting(command("ls"), { busy: () => "allow" })).view.card?.sending).toBe("allow");
    expect(islandView(waiting(command("ls"), { failed: { card, late: false } })).view.card?.detail).toBe("Not sent. Try again, or open the session.");
    expect(islandView(waiting(command("ls"), { failed: { card, late: true } })).view.card?.detail).toMatch(/^Already closed\./);
  });

  it("names a broken setup as one", () => {
    const broken = session("s", "waiting", { rowStatus: { tabs: [{ status: "waiting", activity: "setup_failed" }] } } as Partial<SessionEntry>);
    expect(islandView(input({ sessions: [broken], waits: new Map([["s/t", [wait(null)]]]) })).view).toMatchObject({ mark: "failed", card: { tone: "failed", word: "Setup failed" }, list: { rows: [{ state: "Setup failed" }] } });
  });

  it("sends all waiting rows beyond five so the native list can scroll through them", () => {
    const sessions = Array.from({ length: 8 }, (_, index) => session(`s${index}`, "waiting"));
    const { view } = islandView(input({ sessions }));
    expect(view.count).toBe(8);
    expect(view.list?.word).toBe("8 need you");
    expect(view.list?.rows).toHaveLength(8);
    expect(view.list?.rows.map((row) => row.title)).toEqual(sessions.map((item) => item.title));
  });

  it("names the waiting tab in a multi-tab local session", () => {
    const multi = session("s", "waiting", {
      tabs: [
        { id: "a", harness: "codex", status: "in_progress", title: "Build" },
        { id: "b", harness: "claude", status: "waiting", title: "Review auth" },
      ],
    } as unknown as Partial<SessionEntry>);
    const { view } = islandView(input({ sessions: [multi] }));
    expect(view.list?.rows[0]?.project).toBe("storefront · Review auth");
  });

  it("sends the fields the native side reads", () => {
    const sessions = [session("s", "waiting"), session("w", "in_progress")];
    const { view } = islandView(input({ sessions, waits: new Map([["s/t", [wait(command("pnpm vitest run cart-drawer"))]]]) }));
    const keys = (value: object) => Object.keys(value).sort();
    expect(keys(view)).toEqual(keys(example));
    expect(keys(view.card!)).toEqual(keys(example.card));
    expect(keys(view.list!)).toEqual(keys(example.list));
    expect(keys(view.list!.rows[0])).toEqual(keys(example.list.rows[0]));
  });
});
