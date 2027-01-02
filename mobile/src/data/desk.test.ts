import { deskWords } from "@terminalx/portable/desk";
import type { TicketCard } from "@terminalx/portable/tickets";
import { describe, expect, it } from "vitest";
import type { BotsOverview } from "./bots";
import { buildDesk, deskSources, hostReadState, NO_EXTRAS, readyFacts, type DeskHost } from "./desk";
import type { SessionSummary } from "./host-api";
import type { SanitizedRun } from "./phase3-types";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
type Status = SessionSummary["tabs"][number]["status"];
const session = (id: string, status: Status, minutes: number, activity?: string, fields: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: `Chat ${id}`, project: "storefront", worktree: id, modified: ago(minutes),
  tabs: [{ id: `${id}-t`, harness: "claude", status, modified: ago(minutes) }],
  rowStatus: { branch: `feat/${id}`, tabs: [{ status, ...(activity ? { activity: activity as "needs_answer" } : {}) }], started: true }, ...fields,
});
const withPr = (item: SessionSummary, pr: object = {}, headMatches = true, work: "uncommitted" | "none" = "none"): SessionSummary => ({
  ...item, rowStatus: { ...item.rowStatus!, work, branchStatus: { branch: item.rowStatus!.branch!, checked: true, headMatches, pr: { number: 12, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false, ...pr } } },
});
const host = (sessions: SessionSummary[], over: Partial<DeskHost> = {}): DeskHost => ({ id: "h", name: "Studio", state: "read", sessions, extras: NO_EXTRAS, ...over });
const ids = (hosts: DeskHost[]) => buildDesk({ hosts, now: NOW }).things.map((thing) => thing.id);
const run = (over: Partial<SanitizedRun> = {}) => ({ id: "r", lead: { sessionId: "lead", tabId: "lead-t" }, goal: "Typed settings", state: "running", budget: { dollars: 8 }, pieces: [], workerMode: "ask", created: ago(9), modified: ago(9), ...over }) as SanitizedRun;
const piece = (id: string, state: string, dependsOn: string[] = [], over: object = {}) => ({ id, title: `Piece ${id}`, state, dependsOn, ...over }) as SanitizedRun["pieces"][number];
const bots = (entries: unknown[]): BotsOverview => ({ bots: { revision: 1, bots: [{ id: "ada", name: "Ada", roleTitle: "Billing" }], unreadable: 0 }, needsYou: { entries, counts: [] }, team: [] }) as unknown as BotsOverview;
const extras = (over: Partial<DeskHost["extras"]>) => ({ ...NO_EXTRAS, ...over });

describe("what waits for the person", () => {
  it("puts the longest wait first, not the newest, and something that stopped after the answers", () => {
    expect(ids([host([
      session("new", "waiting", 2, "needs_permission"), session("old", "waiting", 50, "needs_answer"), session("failed", "waiting", 90, "setup_failed"), session("busy", "in_progress", 1),
    ])])).toEqual(["host:h:session:old", "host:h:session:new", "host:h:session:failed"]);
  });

  it("counts what the desktop's board has under Needs you: an agent that could not start too, a merge conflict not", () => {
    const desk = buildDesk({ hosts: [host([session("failed", "waiting", 1, "setup_failed"), withPr(session("conflict", "completed", 1), { mergeable: "CONFLICTING" })])], now: NOW });
    expect(desk.things.map((thing) => [thing.id, thing.kind])).toEqual([["host:h:session:failed", "stopped"]]);
    expect(desk.ready.map((thing) => thing.id)).toEqual(["host:h:session:conflict"]);
  });

  it("asks nobody for a chat that goes on by itself, which is at work, nor for one whose turn failed, which is there to look at", () => {
    const tab = (id: string, more: object) => ({ tabs: [{ id: `${id}-t`, harness: "claude", status: "waiting" as const, modified: ago(1), ...more }] });
    const desk = buildDesk({ hosts: [host([
      session("asks", "waiting", 1, "needs_answer"),
      session("goesOn", "waiting", 1, undefined, tab("goesOn", { goesOnAt: Date.now() + 10_000 })),
      session("failed", "waiting", 1, undefined, tab("failed", { turnFailed: true })),
    ])], now: NOW });
    expect(desk.things.map((thing) => thing.id)).toEqual(["host:h:session:asks"]);
    expect(desk.working).toBe(1);
    expect(desk.ready.map((thing) => [thing.id, thing.facts.map((fact) => fact.text)])).toEqual([["host:h:session:failed", ["Last turn failed"]]]);
  });

  it("opens the tab that asks, not one beside it that goes on by itself", () => {
    const tabs = [{ id: "goesOn", harness: "claude", status: "waiting" as const, goesOnAt: Date.now() + 10_000 }, { id: "asks", harness: "claude", status: "waiting" as const }];
    const two = session("two", "waiting", 1, undefined, { tabs, rowStatus: { tabs: [{ status: "in_progress", activity: "going_on" }, { status: "waiting", activity: "needs_answer" }] } });
    const [thing] = buildDesk({ hosts: [host([two])], now: NOW }).things;
    expect(thing?.source === "chat" && thing.row.tabId).toBe("asks");
  });

  it("says why a pipeline stopped in its own words, and has one that only waits for the merge under finished work", () => {
    const desk = buildDesk({ hosts: [host([
      session("stuck", "completed", 5, undefined, { pipeline: { state: "needsYou", reason: { kind: "reviewLimit" }, note: "The review asked for changes three times." } }),
      session("plan", "completed", 5, undefined, { pipeline: { state: "needsYou", reason: { kind: "planApproval" } } }),
      session("merge", "completed", 5, undefined, { pipeline: { state: "readyToMerge", pr: { number: 4, url: "" } } }),
    ])], now: NOW });
    expect(desk.things.map((thing) => [thing.id, thing.kind, thing.words])).toEqual([["host:h:session:plan", "plan", "Plan needs you"], ["host:h:session:stuck", "stopped", "The review asked for changes three times."]]);
    expect(desk.ready[0]!.facts.map((fact) => fact.text)).toEqual(["Ready to merge", "Pull request #4"]);
  });

  it("asks once for a question that its session and its bot both tell of, and keeps the bot's other questions", () => {
    const entries = [
      { kind: "agentQuestion", botId: "ada", sessionId: "chat", tabId: "chat-t", requestId: "q", sessionTitle: "Home", questions: [{ question: "Which?" }], at: ago(9) },
      { kind: "item", botId: "ada", at: ago(1), item: { number: 7, title: "Refund limits", state: "needsYou", question: { id: "x", asked: ago(1), text: "Refund under 20?", answers: ["Yes", "No"] } } },
    ];
    const things = buildDesk({ hosts: [host([session("chat", "waiting", 3, "needs_answer")], { extras: extras({ bots: bots(entries) }) })], now: NOW }).things;
    expect(things.map((thing) => [thing.source, thing.words])).toEqual([["chat", "Needs your answer"], ["bot", "Refund under 20?"]]);
  });

  it("puts what holds up the most first: a run's plan by its pieces, a worker by the pieces behind it", () => {
    const plan = run({ id: "p", state: "awaitingApproval", pieces: [piece("a", "queued"), piece("b", "queued"), piece("c", "queued")] });
    const under = run({ id: "u", pieces: [piece("a", "running", [], { worker: { sessionId: "worker", tabId: "t" } }), piece("b", "queued", ["a"])] });
    const things = buildDesk({ hosts: [host([session("lead", "in_progress", 1), session("worker", "waiting", 1, "needs_permission"), session("other", "waiting", 99, "needs_permission")], { extras: extras({ runs: [plan, under] }) })], now: NOW }).things;
    expect(things.map((thing) => [thing.id, thing.holds])).toEqual([["host:h:run:p", 3], ["host:h:session:worker", 2], ["host:h:session:other", 1]]);
  });

  it("does not ask for a blocked piece beside the question of the agent that works on it", () => {
    const blocked = run({ pieces: [piece("a", "blocked", [], { worker: { sessionId: "worker", tabId: "t" } }), piece("b", "blocked", [], { note: "Needs a key" })] });
    const things = buildDesk({ hosts: [host([session("lead", "in_progress", 1), session("worker", "waiting", 1, "needs_answer")], { extras: extras({ runs: [blocked] }) })], now: NOW }).things;
    expect(things.map((thing) => thing.words)).toEqual(["Needs your answer", "Piece b: Needs a key"]);
  });

  it("tells a cloud ticket and its VM once, in the ticket's words, and has one that only waits for the merge under finished work", () => {
    const card = (id: string, over: object) => ({ key: id, id, place: { kind: "cloud", id: "o" }, issue: { identifier: "#7", title: "Search", url: null }, column: "needs", headline: { label: "Needs you", tone: "warning" }, note: "Which index?", pr: null, unfinished: false, takenAt: NOW, startedAt: NOW, endedAt: null, ...over }) as unknown as TicketCard;
    const ticket = (id: string, over: object = {}) => ({ orgId: "o", automationId: "auto", workspaceId: `vm-${id}`, place: "Acme cloud", card: card(id, over) });
    const desk = buildDesk({ hosts: [], now: NOW, cloud: [{ orgId: "o", workspaceId: "vm-a", place: "Acme cloud", title: "vm", words: "Needs approval", approval: true, time: NOW - 1 }], tickets: [ticket("a"), ticket("b", { headline: { label: "Ready to merge", tone: "add" }, pr: { number: 9, url: null } })] });
    expect(desk.things.map((thing) => [thing.title, thing.words])).toEqual([["#7 Search", "Which index?"]]);
    expect(desk.ready.map((thing) => thing.facts.map((fact) => fact.text))).toEqual([["Ready to merge", "Pull request #9"]]);
  });

  it("asks for each of two tickets that are worked on in one VM, and not for the VM beside them", () => {
    const ticket = (id: string) => ({ orgId: "o", automationId: "auto", workspaceId: "vm", place: "Acme cloud", card: { key: id, id, place: { kind: "cloud", id: "o" }, issue: { identifier: id, title: "", url: null }, column: "needs", headline: { label: "Needs you", tone: "warning" }, note: "Which?", pr: null, unfinished: false, takenAt: NOW, startedAt: NOW, endedAt: null } as unknown as TicketCard });
    const vm = (workspaceId: string) => ({ orgId: "o", workspaceId, place: "Acme cloud", title: workspaceId, words: "Needs approval", approval: true, time: NOW });
    const desk = buildDesk({ hosts: [], now: NOW, cloud: [vm("vm"), vm("other")], tickets: [ticket("#1"), ticket("#2")] });
    expect(desk.things.map((thing) => thing.title).sort()).toEqual(["#1", "#2", "other"]);
  });

  it("asks nothing for a run that is over, one that goes on by itself, or one whose lead is not listed", () => {
    const quiet = [run({ state: "done", pieces: [piece("a", "blocked")] }), run({ state: "needsYou", pause: { byItself: true, resumeAt: ago(-60) } as unknown as SanitizedRun["pause"] }), run({ state: "awaitingApproval", lead: { sessionId: "gone", tabId: "t" } })];
    expect(ids([host([session("lead", "idle", 1)], { extras: extras({ runs: quiet }) })])).toEqual([]);
  });

  it("opens the tab that asks, also when it is a worker's that the list leaves out", () => {
    const item = session("team", "waiting", 1, "needs_answer", { tabs: [{ id: "main", harness: "claude", status: "in_progress" }, { id: "worker", harness: "claude", status: "waiting", swarmWorker: "worker-1" }], rowStatus: { tabs: [{ status: "in_progress" }, { status: "waiting", activity: "needs_answer" }] } });
    const [thing] = buildDesk({ hosts: [host([item])], now: NOW }).things;
    expect(thing!.source === "chat" && thing!.row.tabId).toBe("worker");
  });

  it("keeps colliding session, bot, and run ids from two hosts distinct in both things and ready", () => {
    const desk = buildDesk({
      hosts: [
        host([session("same", "waiting", 10, "needs_permission"), withPr(session("done", "completed", 5))], { id: "mac-a", name: "Studio A" }),
        host([session("same", "waiting", 5, "needs_answer"), withPr(session("done", "completed", 2))], { id: "mac-b", name: "Studio B" }),
      ],
      now: NOW,
    });
    expect(desk.things.map((thing) => [thing.hostId, thing.id])).toEqual([
      ["mac-a", "host:mac-a:session:same"],
      ["mac-b", "host:mac-b:session:same"],
    ]);
    expect(desk.ready.map((thing) => [thing.hostId, thing.id])).toEqual([
      ["mac-b", "host:mac-b:session:done"],
      ["mac-a", "host:mac-a:session:done"],
    ]);
  });
});

describe("finished work", () => {
  it("says what the computer holds, and that a pull request is not what the computer has", () => {
    expect(readyFacts(withPr(session("a", "completed", 1), { checks: "FAILURE" }, false, "uncommitted")).map((fact) => [fact.text, fact.tone])).toEqual([
      ["Pull request #12", "plain"], ["Checks failed", "bad"], ["Differs from the branch on the computer", "warn"], ["Changes not committed", "warn"],
    ]);
  });

  it("says nothing of a pull request that was read for another branch", () => {
    const item = withPr(session("a", "completed", 1));
    item.rowStatus!.branch = "feat/other";
    expect(readyFacts(item)).toEqual([]);
  });

  it("lists open work however old, unread answers for a week, and nothing that merged", () => {
    const desk = buildDesk({ hosts: [host([
      withPr(session("open", "idle", 60 * 24 * 40)), session("unread", "completed", 60), session("history", "completed", 60 * 24 * 9), withPr(session("merged", "completed", 5), { state: "MERGED" }), session("read", "idle", 5),
    ])], now: NOW });
    expect(desk.ready.map((thing) => thing.id)).toEqual(["host:h:session:open", "host:h:session:unread"]);
  });

  it("leaves out what an automation finished, but not what one asks", () => {
    const automation = { automation: { id: "nightly" } };
    const desk = buildDesk({ hosts: [host([session("chore", "completed", 5, undefined, automation), withPr(session("chorePr", "idle", 5, undefined, automation)), session("asks", "waiting", 5, "needs_answer", automation)])], now: NOW });
    expect([desk.ready.map((thing) => thing.id), desk.things.map((thing) => thing.id)]).toEqual([[], ["host:h:session:asks"]]);
  });
});

describe("what may be said when a place was not read", () => {
  const say = (hosts: DeskHost[], cloud: Parameters<typeof deskSources>[0]["cloud"] = null) => {
    const sources = deskSources({ hosts, cloud });
    return deskWords({ needs: buildDesk({ hosts, now: NOW }).things.map((thing) => thing.kind), ready: 0, loading: sources.some((source) => source.state === "asking"), unread: sources.filter((source) => source.state === "failed").map((source) => source.name) });
  };

  it("never says that nothing needs the person while a computer is away, or before its list was read again", () => {
    expect(say([host([])]).title).toBe("Nothing needs you");
    expect(say([host([], { state: hostReadState("unreachable", true) })]).title).toBe("Nothing needs you, as far as can be seen");
    expect(say([host([], { state: hostReadState("connected", false) })]).title).toBeNull();
    expect(say([host([]), host([], { id: "b", name: "build-01", state: "failed" })]).note).toBe("Could not look at build-01. What waits there is not known.");
  });

  it("tells a computer that is offline apart from one that did not answer, and calls nobody clear for it", () => {
    const attic = host([session("late", "waiting", 5, "needs_answer")], { id: "b", name: "attic", state: "off" });
    expect(deskSources({ hosts: [host([]), attic], cloud: null })).toContainEqual({ name: "attic", state: "off" });
    // Its bots and runs are not asked about beside it, and what it said last is marked as that.
    expect(deskSources({ hosts: [attic], cloud: null })).toHaveLength(1);
    expect(buildDesk({ hosts: [attic], now: NOW }).things[0]).toMatchObject({ away: true });
  });

  it("names the bots, the runs and the cloud when those are what could not be read", () => {
    expect(say([host([], { extras: extras({ botsState: "failed" }) })]).note).toContain("the bots on Studio");
    expect(say([host([])], "asking").title).toBeNull();
    const cloud = { organizations: [{ organization: { orgId: "o", name: "Acme", role: "owner" }, workspaces: [], error: "unavailable", loaded: true }], error: null, loading: false, saved: false, refreshedAt: 1 };
    expect(say([host([])], cloud).note).toContain("Acme’s cloud VMs");
  });

  it("counts an organization's automations, and a VM that runs and is silent, among what has to be read", () => {
    const org = { organization: { orgId: "o", name: "Acme", role: "owner" }, workspaces: [], error: null, loaded: true };
    const cloud = { organizations: [org], error: null, loading: false, saved: false, refreshedAt: 1 };
    expect(deskSources({ hosts: [], cloud, tickets: { o: { state: "failed", tickets: [] } }, untold: ["search-vm"] })).toEqual([
      { name: "Acme’s cloud VMs", state: "read" }, { name: "Acme’s automations", state: "failed" }, { name: "search-vm", state: "failed" },
    ]);
  });

  it("keeps what a computer that is away said last, and says that it is away", () => {
    const [thing] = buildDesk({ hosts: [host([session("a", "waiting", 1, "needs_permission")], { state: "failed" })], now: NOW }).things;
    expect(thing).toMatchObject({ away: true, place: "Studio" });
  });
});
