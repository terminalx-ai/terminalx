import { expect, it } from "vitest";
import { computerTickets, oneCardEach, type ComputerPipeline, type ComputerRun } from "@terminalx/portable/tickets";
import type { DashboardSession } from "@terminalx/portable/dashboard";
import { overviewTickets, spanText, ticketEnd, ticketMatches, ticketRepository } from "./overviewTickets";

const now = new Date(2026, 10, 12, 15, 40);
const at = (hour: number, minute: number, day = 12) => new Date(2026, 10, day, hour, minute).toISOString();
const run = (number: number, change: Partial<ComputerRun> = {}): ComputerRun => ({ runId: `r${number}`, status: "running", issue: { identifier: `#${number}`, title: `Ticket ${number}`, url: `https://github.com/acme/shop/issues/${number}` }, startedAt: at(15, 20), sessionId: `s${number}`, ...change });
const card = (runs: ComputerRun[], pipelines: ComputerPipeline[] = []) => oneCardEach(computerTickets({ kind: "here", id: "" }, runs, pipelines));
type Shown = DashboardSession & { rowStatus?: null };
const session = (id: string, status: "idle" | "waiting" | "in_progress"): Shown => ({ id, title: id, projectPath: "/p", cwd: "/p", modified: at(15, 0), archived: false, tabs: [{ id: `${id}-t`, harness: "claude", status }] }) as unknown as Shown;
const show = (cards: ReturnType<typeof card>, sessions: Shown[], change = {}) => overviewTickets(cards, sessions, { now, lookedAt: null, ...change });

it("stands for the sessions that work on it, and opens the author's", () => {
  const { views, folded } = show(card([run(46)]), [session("s46", "in_progress"), session("mine", "idle")]);
  expect([views[0]!.column, views[0]!.session?.id, [...folded]]).toEqual(["working", "s46", ["s46"]]);
});

it("is under Needs you while an agent of it asks, whatever its run says", () => {
  const [view] = show(card([run(46)]), [session("s46", "waiting")]).views;
  expect([view!.column, view!.headline]).toEqual(["needs", { label: "Needs you", tone: "warning" }]);
});

it("moves a Needs you ticket back to Working once its session is actively running again", () => {
  const stopped: ComputerPipeline = { id: "p46", state: "needsYou", stage: "work", issue: run(46).issue, author: { sessionId: "s46" } };
  const [working] = show(card([run(46, { status: "completed" })], [stopped]), [session("s46", "in_progress")]).views;
  expect([working!.column, working!.headline]).toEqual(["working", { label: "Working", tone: "info" }]);
  // Idle stays under Needs you, and a waiting tab stays under Needs you.
  const [idle] = show(card([run(46, { status: "completed" })], [stopped]), [session("s46", "idle")]).views;
  expect(idle!.column).toBe("needs");
  const [waiting] = show(card([run(46, { status: "completed" })], [stopped]), [session("s46", "waiting")]).views;
  expect(waiting!.column).toBe("needs");
  // Cut off, and about to go on by itself: at work.
  const cutOff = session("s46", "waiting");
  cutOff.tabs[0]!.goesOnAt = Date.now() + 60_000;
  expect(show(card([run(46, { status: "completed" })], [stopped]), [cutOff]).views[0]!.headline).toEqual({ label: "Working", tone: "info" });
});

it("does not hide a chat that goes on after its ticket is over, nor an earlier run's that still wants something", () => {
  const done = card([run(46, { status: "cancelled", endedAt: at(15, 30) })]);
  expect([...show(done, [session("s46", "in_progress")]).folded]).toEqual([]);
  expect(show(done, [session("s46", "waiting")]).views[0]!.column).toBe("done");
  expect([...show(done, [session("s46", "idle")]).folded]).toEqual(["s46"]);
  const twice = card([run(46), run(46, { runId: "old", sessionId: "old", status: "cancelled", startedAt: at(9, 0) })]);
  expect([...show(twice, [session("s46", "in_progress"), session("old", "waiting")]).folded]).toEqual(["s46"]);
  expect([...show(twice, [session("s46", "in_progress"), session("old", "idle")]).folded]).toEqual(["s46", "old"]);
});

it("never folds away the session of another run that wants somebody", () => {
  const at8 = { runId: "a", sessionId: "a", status: "completed", startedAt: at(8, 0) }, at9 = { runId: "b", sessionId: "b", status: "completed", startedAt: at(9, 0) };
  const ready = (id: string): ComputerPipeline => ({ id: `p${id}`, state: "readyToMerge", issue: run(46).issue, author: { sessionId: id } });
  const { views, folded } = show(card([run(46, at8), run(46, at9)], [ready("a"), ready("b")]), [session("a", "idle"), session("b", "idle")]);
  expect([views.map((view) => view.column), [...folded]]).toEqual([["needs"], ["b"]]);
});

it("marks as new only what ended after the last look, and has earlier days when asked for", () => {
  const cards = card([run(46, { status: "cancelled", endedAt: at(15, 30) }), run(44, { status: "cancelled", endedAt: at(13, 0) }), run(42, { status: "cancelled", endedAt: at(16, 0, 11) }), run(48)]);
  const look = (change = {}) => show(cards, [], { lookedAt: new Date(at(14, 0)).getTime(), ...change });
  expect(look().views.map((view) => [view.ticket.issue!.identifier, view.fresh])).toEqual([["#46", true], ["#44", false], ["#48", false]]);
  expect([look().earlier, look({ earlier: true }).views.length]).toEqual([1, 4]);
  expect(show(cards, []).views.some((view) => view.fresh)).toBe(false);
});

it("says how it ended, where it is from and how long it took, and is found by any of it", () => {
  const [merged] = card([run(48)], [{ id: "p", state: "merged", issue: run(48).issue, author: { sessionId: "s48" }, pr: { number: 50, url: "https://github.com/acme/shop/pull/50" }, merged: { at: at(15, 32), by: "pipeline" } }]);
  expect([ticketEnd(merged!), ticketRepository(merged!)]).toEqual(["Merged by TerminalX", "acme/shop"]);
  for (const query of ["", "#48", "shop", "dev-server merged", "#50"]) expect(ticketMatches(merged!, () => "dev-server", query), query).toBe(true);
  expect(ticketMatches(merged!, () => "dev-server", "#48 cloud")).toBe(false);
  expect([4_000, 60_000, 126_000, 3_600_000, 3_840_000].map(spanText)).toEqual(["4 s", "1 min", "2 min 6 s", "1 h", "1 h 4 min"]);
});
