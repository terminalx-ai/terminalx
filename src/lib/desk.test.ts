import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OverviewSession } from "@/components/dashboard/sessionFacts";
import type { NeedsYou } from "@/types/botItems";
import type { Bot } from "@/types/bots";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { Run, RunPiece } from "@/types/orchestration";
import type { TicketCard } from "@terminalx/portable/tickets";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => { throw new Error("no native side"); }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const access = vi.hoisted(() => ({ blocked: new Set<string>() }));
vi.mock("@/lib/remoteWaits", () => ({ cloudAccessBlocked: ({ workspaceId }: { workspaceId: string }) => (access.blocked.has(workspaceId) ? "View only" : null) }));

const { disconnectMachine, resetMachineConnectionsForTests } = await import("./machineConnections");
const { accountSource, buildDesk, deskSources } = await import("./desk");

const NOW = new Date("2026-12-30T12:00:00Z");
const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function chat(id: string, status: "waiting" | "in_progress" | "completed" | "idle", minutes = 5, extra: Record<string, unknown> = {}): OverviewSession {
  return {
    id, projectPath: "/code/shop", cwd: `/code/shop/${id}`, title: `Chat ${id}`, created: at(600), modified: at(minutes), lastMessageAt: at(minutes), hasMessages: true, archived: false, pinned: false, branch: id, worktreeName: id,
    tabs: [{ id: `${id}-t`, harness: "claude", model: "", permissionMode: "default", status, created: at(600), modified: at(minutes) }], activeTab: `${id}-t`, ...extra,
  } as unknown as OverviewSession;
}
const pipe = (label: string, tone: "add" | "warning") => ({ group: "needs", headline: { label, tone }, note: "Said by the run", issue: null, pr: null, checks: null, stages: [], readAt: null });
const piece = (id: string, state: string, extra: Record<string, unknown> = {}) => ({ id, title: `Piece ${id}`, state, dependsOn: [], agent: "claude", model: "", tries: [], owns: [], doneChecks: [], attempts: 0, readsUntrusted: false, ...extra }) as unknown as RunPiece;
const run = (state: string, pieces: RunPiece[], extra: Record<string, unknown> = {}) => ({ id: "r1", lead: { sessionId: "lead" }, projectPath: "/code/shop", goal: "Typed settings", state, budget: {}, pieces, ready: [], waiting: [], created: at(60), modified: at(9), ...extra }) as unknown as Run;
const nothing = { sessions: [], tickets: [], bots: [], needs: null, runs: {}, pipelines: [], now: NOW };

beforeEach(() => access.blocked.clear());

describe("the front desk's queue", () => {
  it("holds every chat that waits, here, on a machine and in the cloud, the longest wait first", () => {
    const { things, working } = buildDesk({ ...nothing, sessions: [
      chat("here", "waiting", 3),
      chat("machine:m:p:s", "waiting", 9, { kind: "machine", machineId: "m", machineName: "build-01", projectName: "api", sessionId: "s", connected: true }),
      chat("cloud:o:w:s", "waiting", 6, { kind: "cloud", orgId: "o", workspaceId: "w", sessionId: "s", stopped: false }),
      chat("busy", "in_progress"),
    ] });
    expect(things.map((thing) => thing.id)).toEqual(["machine:m:p:s", "cloud:o:w:s", "here"]);
    expect(working).toBe(1);
  });

  it("asks nobody for a chat that goes on by itself, which is at work, nor for one whose turn failed, which is there to look at", () => {
    const tab = (id: string, more: object) => ({ tabs: [{ id: `${id}-t`, harness: "claude", status: "waiting", modified: at(5), ...more }] });
    const { things, working, ready } = buildDesk({ ...nothing, sessions: [
      chat("asks", "waiting"),
      chat("goes-on", "waiting", 5, tab("goes-on", { goesOnAt: Date.now() + 10_000 })),
      chat("failed", "waiting", 5, tab("failed", { turnFailed: true })),
    ] });
    expect(things.map((thing) => thing.id)).toEqual(["asks"]);
    expect(working).toBe(1);
    expect(ready.map((thing) => thing.id)).toEqual(["failed"]);
    // Nor does its warning hide that its run is through and only waits for the merge.
    const through = buildDesk({ ...nothing, sessions: [chat("through", "waiting", 5, { ...tab("through", { turnFailed: true }), pipeline: pipe("Ready to merge", "add") })] });
    expect([through.things, through.ready.map((thing) => thing.id)]).toEqual([[], ["through"]]);
  });

  it("leaves out a cloud chat that this person may not answer: it waits for somebody else", () => {
    access.blocked.add("w");
    const { things } = buildDesk({ ...nothing, sessions: [chat("cloud:o:w:s", "waiting", 6, { kind: "cloud", orgId: "o", workspaceId: "w", sessionId: "s", stopped: false })] });
    expect(things).toEqual([]);
  });

  it("shows a bot's open question once, as the chat it is asked in", () => {
    const bots = [{ id: "b", name: "Ada" }] as unknown as Bot[];
    const needs = { counts: [], entries: [
      { kind: "agentQuestion", botId: "b", at: at(2), sessionId: "asks", tabId: "asks-t", requestId: "q", sessionTitle: "Chat asks", questions: [{ question: "Which?" }] },
      { kind: "item", botId: "b", at: at(1), item: { number: 4, title: "Invoices", state: "needsYou", question: { id: "q4", text: "Send them?", answers: ["Yes", "No"], asked: at(1) } } },
    ] } as unknown as NeedsYou;
    const { things } = buildDesk({ ...nothing, sessions: [chat("asks", "waiting", 5)], bots, needs });
    expect(things.map((thing) => [thing.source, thing.id])).toEqual([["chat", "asks"], ["bot", "bot:b#4:q4"]]);
  });

  it("puts a plan that holds back a whole run before a chat that waited longer", () => {
    const { things } = buildDesk({ ...nothing, sessions: [chat("lead", "idle"), chat("old", "waiting", 500)], runs: { lead: run("awaitingApproval", [piece("a", "queued"), piece("b", "queued")]) } });
    expect(things.map((thing) => [thing.id, thing.kind, thing.holds])).toEqual([["run:r1", "plan", 2], ["old", "answer", 1]]);
  });

  it("asks once for a plan that a bot asks about as well", () => {
    const needs = { counts: [], entries: [{ kind: "item", botId: "b", at: at(1), item: { number: 7, title: "Settings", state: "needsYou", question: { id: "q", text: "Start the run?", answers: ["Start", "Not now"], asked: at(1), purpose: "startRun", run: "r1" } } }] } as unknown as NeedsYou;
    const { things } = buildDesk({ ...nothing, sessions: [chat("lead", "idle")], bots: [{ id: "b", name: "Ada" }] as unknown as Bot[], needs, runs: { lead: run("awaitingApproval", [piece("a", "queued"), piece("b", "queued"), piece("c", "queued")]) } });
    expect(things).toHaveLength(1);
    expect(things[0]).toMatchObject({ source: "bot", kind: "plan", holds: 3 });
  });

  it("tells a blocked piece as its agent's question, with what waits behind it", () => {
    const blocked = run("running", [piece("a", "blocked", { worker: { sessionId: "worker" }, note: "Which key?" }), piece("b", "queued", { dependsOn: ["a"] }), piece("c", "queued", { dependsOn: ["b"] }), piece("d", "running")]);
    const { things } = buildDesk({ ...nothing, sessions: [chat("lead", "idle"), chat("worker", "waiting", 5), chat("other", "waiting", 400)], runs: { lead: blocked } });
    expect(things.map((thing) => [thing.id, thing.holds])).toEqual([["worker", 3], ["other", 1]]);
  });

  it("does not list a run beside the chats of all its blocked pieces, and lists it for one that nobody asks about", () => {
    const pieces = [piece("a", "blocked", { worker: { sessionId: "one" } }), piece("b", "blocked", { worker: { sessionId: "two" } })];
    const sessions = [chat("lead", "idle"), chat("one", "waiting", 9), chat("two", "waiting", 5)];
    expect(buildDesk({ ...nothing, sessions, runs: { lead: run("running", pieces) } }).things.map((thing) => thing.id)).toEqual(["one", "two"]);
    const { things } = buildDesk({ ...nothing, sessions, runs: { lead: run("running", [...pieces, piece("c", "blocked", { note: "No access" })]) } });
    expect(things.filter((thing) => thing.source === "run")).toMatchObject([{ more: 0, need: { text: "Piece c: No access" } }]);
  });

  it("asks for the plan of a run that an automation began", () => {
    const { things } = buildDesk({ ...nothing, sessions: [chat("lead", "completed", 5, { automation: { id: "nightly" } })], runs: { lead: run("awaitingApproval", [piece("a", "queued")]) } });
    expect(things.map((thing) => thing.id)).toEqual(["run:r1"]);
  });

  it("asks about a run that is paused at its budget, and not about one that goes on by itself or is over", () => {
    const paused = (extra: Record<string, unknown>) => buildDesk({ ...nothing, sessions: [chat("lead", "idle")], runs: { lead: run("needsYou", [piece("a", "queued")], extra) } }).things;
    expect(paused({ pause: { kind: "dollars", message: "It reached $5.00 of $5.00" } })).toMatchObject([{ source: "run", kind: "stopped", need: { text: "It reached $5.00 of $5.00" } }]);
    expect(paused({ pause: { kind: "points", message: "Spent", byItself: true, resumeAt: 5 } })).toEqual([]);
    expect(buildDesk({ ...nothing, sessions: [chat("lead", "idle")], runs: { lead: run("stopped", [piece("a", "blocked")]) } }).things).toEqual([]);
  });

  it("shows a ticket and the chat that works on it once: the chat while it asks, else the ticket", () => {
    const ticket = { key: "k", id: "t1", place: { kind: "here", id: "" }, issue: { identifier: "#7", title: "Search", url: "" }, column: "needs", headline: { label: "Needs you", tone: "warning" }, note: "It stopped at the review", pr: null, mergedBy: null, unfinished: false, takenAt: NOW.getTime() - 1000, startedAt: NOW.getTime() - 1000, endedAt: null, asOf: null, use: null, sessions: ["author"], others: [] } as unknown as TicketCard;
    const asks = buildDesk({ ...nothing, sessions: [chat("author", "waiting")], tickets: [ticket] }).things;
    expect(asks.map((thing) => thing.source)).toEqual(["chat"]);
    const stopped = buildDesk({ ...nothing, sessions: [chat("author", "idle", 5, { pipeline: pipe("Needs you", "warning") })], tickets: [ticket] }).things;
    expect(stopped.map((thing) => thing.source)).toEqual(["ticket"]);
  });

  it("leaves out the ticket of a cloud chat that this person may not answer, unless its run wants somebody itself", () => {
    access.blocked.add("w");
    const cloud = chat("cloud:o:w:s", "waiting", 6, { kind: "cloud", orgId: "o", workspaceId: "w", sessionId: "s", stopped: false });
    const ticket = (column: string) => ({ key: "k", id: "t1", place: { kind: "org", id: "o" }, issue: { identifier: "#7", title: "Search", url: "" }, column, headline: { label: "Working", tone: "info" }, note: null, pr: null, mergedBy: null, unfinished: false, takenAt: NOW.getTime() - 1000, startedAt: NOW.getTime() - 1000, endedAt: null, asOf: null, use: null, sessions: ["cloud:o:w:s"], others: [] }) as unknown as TicketCard;
    expect(buildDesk({ ...nothing, sessions: [cloud], tickets: [ticket("working")] }).things).toEqual([]);
    expect(buildDesk({ ...nothing, sessions: [cloud], tickets: [ticket("needs")] }).things.map((thing) => thing.source)).toEqual(["ticket"]);
    access.blocked.clear();
    expect(buildDesk({ ...nothing, sessions: [cloud], tickets: [ticket("working")] }).things.map((thing) => thing.source)).toEqual(["chat"]);
  });

  it("asks for a plan that Autopilot stopped at, since the time it stopped", () => {
    const pipelines = [{ id: "p", author: { sessionId: "author", tabId: "t" }, modified: at(12), state: "needsYou", reason: { kind: "planApproval" } }] as unknown as IssuePipeline[];
    const { things } = buildDesk({ ...nothing, sessions: [chat("author", "idle", 300, { pipeline: pipe("Plan needs you", "warning") })], pipelines });
    expect(things).toMatchObject([{ kind: "plan", since: Date.parse(at(12)) }]);
  });
});

describe("finished work on the front desk", () => {
  it("counts a run that is only to be merged as finished work and not as a question", () => {
    const { things, ready } = buildDesk({ ...nothing, sessions: [chat("author", "idle", 5, { pipeline: pipe("Ready to merge", "add") })] });
    expect(things).toEqual([]);
    expect(ready.map((entry) => entry.id)).toEqual(["author"]);
  });

  it("leaves work out that was set aside, and never what waits for an answer or for the merge of a run", () => {
    const aside = new Set(["later", "asks", "author"]);
    const { things, ready } = buildDesk({ ...nothing, aside, sessions: [chat("later", "completed", 1), chat("now", "completed", 1), chat("asks", "waiting"), chat("author", "idle", 5, { pipeline: pipe("Ready to merge", "add") })] });
    expect(ready.map((entry) => entry.id)).toEqual(["author", "now"]);
    expect(things.map((thing) => thing.id)).toEqual(["asks"]);
  });

  it("puts what can be merged before what is only unread, and leaves out what is merged or old", () => {
    const pr = (branch: string, extra: object) => ({ tabs: [{ status: "completed" }], branch, branchStatus: { branch, checked: true, headMatches: true, pr: { number: 1, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false, ...extra } } });
    const { ready } = buildDesk({ ...nothing, sessions: [
      chat("unread", "completed", 1),
      chat("merge", "idle", 90, { rowStatus: pr("merge", {}) }),
      chat("merged", "completed", 2, { rowStatus: pr("merged", { state: "MERGED" }) }),
      chat("old", "completed", 60 * 24 * 30),
    ] });
    expect(ready.map((entry) => entry.id)).toEqual(["merge", "unread"]);
  });

  it("skips finished-work classification when withReady is false", () => {
    const { things, ready } = buildDesk({ ...nothing, withReady: false, sessions: [chat("asks", "waiting"), chat("done", "completed", 1)] });
    expect(things.map((thing) => thing.id)).toEqual(["asks"]);
    expect(ready).toEqual([]);
  });

  it("notifies desk-things subscribers only when the waiting queue itself changes", async () => {
    const { getDesk, publishDesk, subscribeDeskThings } = await import("./deskState");
    const heard = vi.fn();
    const stop = subscribeDeskThings(heard);
    const base = getDesk();
    const ask = { id: "s1", source: "chat", kind: "allow", holds: 1, since: 100, about: ["session:s1"] } as never;
    publishDesk({ ...base, things: [ask], ready: [], working: 0 });
    expect(heard).toHaveBeenCalledTimes(1);
    // Changing `ready` or `working` while `things` stays structurally identical must not wake `things` subscribers.
    publishDesk({ ...base, things: [{ ...(ask as object) } as never], ready: [{ id: "r1", session: null, view: null, at: 1 }], working: 3 });
    expect(heard).toHaveBeenCalledTimes(1);
    publishDesk(null);
    stop();
  });
});

describe("what the front desk could look at", () => {
  const known = { loaded: true, branches: "read" as const, account: "read" as const, switches: "read" as const, machineList: "read" as const, machineCatalog: {}, pipelines: "read" as const, runs: null, bots: null, orgs: [], catalog: { orgs: {} }, machines: [], machineStates: {}, tickets: [] };
  const states = (extra: object) => Object.fromEntries(deskSources({ ...known, ...extra }).map((source) => [source.name, source.state]));

  it("does not count a machine that is away as looked at", () => {
    const machines = [{ machineId: "a", name: "build-01" }, { machineId: "b", name: "attic" }, { machineId: "c", name: "van" }];
    expect(states({ machines, machineCatalog: { a: { source: "live" } }, machineStates: { a: { state: "relay" }, b: { state: "offline" }, c: { state: "connecting", trying: [] } } })).toMatchObject({ "build-01": "read", attic: "off", van: "asking" });
    // Let go of by this person: it stays so until they say otherwise.
    disconnectMachine("c");
    expect(states({ machines, machineStates: { c: { state: "idle" } } }).van).toBe("off");
    resetMachineConnectionsForTests();
    // Any other reason is one to look into.
    for (const state of ["reconnecting", "needsUpdate"]) expect(states({ machines, machineStates: { b: { state } } }).attic).toBe("failed");
  });

  it("does not count a connected machine as looked at before it told its chats, nor what was saved of them", () => {
    const machines = [{ machineId: "a", name: "build-01" }];
    expect(states({ machines, machineStates: { a: { state: "direct" } } })["build-01"]).toBe("asking");
    expect(states({ machines, machineStates: { a: { state: "direct" } }, machineCatalog: { a: { source: "cache" } } })["build-01"]).toBe("asking");
  });

  it("knows the account only once it is read, and not where the saved sign-in could not be", () => {
    const signedOut = { state: "signed-out" };
    const source = (ready: boolean, status: object) => accountSource({ ready, status } as never);
    expect(source(false, signedOut)).toBe("asking");
    expect(source(true, signedOut)).toBe("read");
    expect(source(true, { ...signedOut, sessionUnreadable: true })).toBe("failed");
    expect(source(true, { state: "signed-in", organizations: [] })).toBe("read");
    expect(source(true, { state: "signed-in", lastError: "offline" })).toBe("failed");
  });

  it("takes a saved list of cloud VMs as still being asked, and one that failed as failed", () => {
    const orgs = [{ id: "a", name: "Acme" }, { id: "b", name: "Beta" }, { id: "c", name: "Coda" }];
    expect(states({ orgs, catalog: { orgs: { a: { source: "live", error: null }, b: { source: "cache", error: "timeout" } } } })).toMatchObject({ "Acme’s cloud VMs": "read", "Beta’s cloud VMs": "failed", "Coda’s cloud VMs": "asking" });
  });

  it("names the automations that could not be asked, also of a machine too old to tell, but not those of one that is away", () => {
    const names = Object.keys(states({ orgs: [{ id: "a", name: "Acme" }], machines: [{ machineId: "old", name: "attic" }], tickets: [
      { place: { kind: "machine", id: "old" }, why: "old", asOf: null, blank: true },
      { place: { kind: "cloud", id: "a" }, why: "failed", asOf: null, blank: true },
      { place: { kind: "cloud", id: "gone" }, why: "failed", asOf: null, blank: true },
      { place: { kind: "machine", id: "m" }, why: "away", asOf: null, blank: true },
    ] }));
    expect(names.filter((name) => name.includes("automations"))).toEqual(["attic’s automations", "Acme’s automations"]);
  });
});
