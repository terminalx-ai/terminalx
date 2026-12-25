import { describe, expect, it } from "vitest";
import cases from "./ticketColumnCases.json";
import { cloudTicket, computerTickets, foldedSessions, oneCardEach, settle, ticketKey, ticketsOfToday, type CloudRun, type ComputerPipeline, type ComputerRun, type TicketCard, type TicketPlace } from "./tickets";

const HERE: TicketPlace = { kind: "here", id: "" };
const SERVER: TicketPlace = { kind: "machine", id: "m-server" };
const CLOUD: TicketPlace = { kind: "cloud", id: "org-1" };
const REPO = "https://github.com/acme/shop";

const issue = (number: number, title = "Show the total in the cart", repo = REPO) => ({ identifier: `#${number}`, title, url: `${repo}/issues/${number}` });
const run = (change: Partial<ComputerRun> = {}): ComputerRun => ({ runId: "r", status: "completed", issue: issue(46), startedAt: "2026-11-12T11:05:00Z", sessionId: "s", ...change });
const pipeline = (change: Partial<ComputerPipeline> = {}): ComputerPipeline => ({ id: "p", state: "working", issue: issue(46), author: { sessionId: "s" }, created: "2026-11-12T11:05:04.000Z", modified: "2026-11-12T11:12:01.000Z", ...change });
const cloud = (change: object = {}): CloudRun => ({ id: "run", state: "working", scheduledFor: Date.parse("2026-11-12T10:02:00Z"), startedAt: Date.parse("2026-11-12T10:02:30Z"), issue: { number: 42, title: "Add a search box to the catalog", url: `${REPO}/issues/42` }, ...change }) as CloudRun;
const only = (cards: TicketCard[]) => {
  expect(cards).toHaveLength(1);
  return cards[0]!;
};

interface Case { name: string; run?: Partial<ComputerRun>; pipeline?: Partial<ComputerPipeline>; cloud?: object; column: string; label: string }

it.each(cases as Case[])("$name: $column, $label", (each) => {
  const card = each.cloud
    ? cloudTicket(CLOUD, cloud(each.cloud))!
    : only(computerTickets(SERVER, each.run ? [run(each.run)] : [], each.pipeline ? [pipeline(each.pipeline)] : []));
  expect([card.column, card.headline.label]).toEqual([each.column, each.label]);
  // An end is said only of what is over.
  if (card.column !== "done" && !card.unfinished) expect(card.endedAt).toBeNull();
});

describe("a computer's ticket", () => {
  it("is one card from its run and the Autopilot run that carries it on", () => {
    const card = only(computerTickets(SERVER, [run()], [pipeline({
      state: "merged", stage: "merge", note: "TerminalX merged pull request #49 at 0123456789 into main.", reviewer: { sessionId: "reviewer" },
      pr: { number: 49, url: `${REPO}/pull/49` }, merged: { at: "2026-11-12T11:12:00.000Z", by: "pipeline" },
    })]));
    expect(card).toMatchObject({
      key: "github.com/acme/shop/issues/46", id: "machine:m-server:r", place: SERVER, issue: { identifier: "#46" }, pr: { number: 49 }, mergedBy: "terminalx",
      note: "TerminalX merged pull request #49 at 0123456789 into main.", startedAt: Date.parse("2026-11-12T11:05:00Z"), endedAt: Date.parse("2026-11-12T11:12:00.000Z"), sessions: ["s", "reviewer"],
    });
  });

  it("names a person where TerminalX did not merge, and nobody where a newer build says something else", () => {
    const by = (who: string) => only(computerTickets(HERE, [run()], [pipeline({ state: "merged", merged: { at: "2026-11-12T11:12:00Z", by: who } })])).mergedBy;
    expect([by("pipeline"), by("person"), by("elsewhere"), by("toString")]).toEqual(["terminalx", "person", "person", null]);
  });

  it("knows the state of one on a computer that is away, of which only the id, state and time were kept", () => {
    const card = only(computerTickets(SERVER, [run({ awaitsPipeline: "p" })], [{ id: "p", state: "readyToMerge", modified: "2026-11-12T11:08:00Z" }]));
    expect(card).toMatchObject({ column: "needs", issue: { identifier: "#46" }, pr: null, sessions: ["s"] });
  });

  it("does not take the Autopilot run of another ticket the session worked on", () => {
    const cards = computerTickets(HERE, [run({ issue: issue(48), runId: "r48", status: "running" })], [pipeline({ state: "merged" })]);
    expect(cards.map((card) => [card.issue?.identifier, card.column])).toEqual([["#48", "working"], ["#46", "done"]]);
  });

  it("is none for a schedule's run, an ordinary chat's Autopilot, a run that never took its ticket, or one started by hand with nothing to carry", () => {
    expect(computerTickets(HERE, [run({ issue: null, sessionId: "a" })], [pipeline({ issue: null })])).toEqual([]);
    expect(computerTickets(HERE, ["skippedPrecheck", "skippedMissed", "skippedUnavailable"].map((status) => run({ status, runId: status })), [])).toEqual([]);
    expect(computerTickets(HERE, [], [pipeline({ standby: true })])).toEqual([]);
  });

  it("says why a run failed before Autopilot had anything", () => {
    expect(only(computerTickets(HERE, [run({ status: "failed", error: "The agent could not start.", endedAt: "2026-11-12T11:05:08Z" })], []))).toMatchObject({ note: "The agent could not start.", endedAt: Date.parse("2026-11-12T11:05:08Z") });
  });
});

describe("a cloud ticket", () => {
  it("says what it used, and keeps its card after its session is gone", () => {
    const merged = cloud({ state: "completed", phase: "merged", finishedAt: Date.parse("2026-11-12T10:16:00Z"), awakeSeconds: 1250, costMicros: 5210 });
    expect(cloudTicket(CLOUD, merged, { spend: { currency: "USD", mixed: false } })).toMatchObject({ use: "Awake 21 min · $0.0052", endedAt: Date.parse("2026-11-12T10:16:00Z"), mergedBy: null, sessions: [] });
    // Without a currency the cost is left out.
    expect(cloudTicket(CLOUD, merged, { session: "cloud-session" })).toMatchObject({ use: "Awake 21 min", sessions: ["cloud-session"] });
  });

  it("says why it waits, and why it ended", () => {
    expect(cloudTicket(CLOUD, cloud({ phase: "queued", waitReason: "parallel" }))!.note).toContain("free place");
    expect(cloudTicket(CLOUD, cloud({ state: "failed", phase: "ended", category: "stopped-by-user" }))!.note).toBe("A person stopped it.");
    expect(cloudTicket(CLOUD, cloud({ state: "completed", phase: "merged", category: "completed" }))!.note).toBeNull();
  });

  it("is none for a run no ticket started, and stands alone where the server named no ticket", () => {
    expect(cloudTicket(CLOUD, { id: "x", state: "working" })).toBeNull();
    expect(cloudTicket(CLOUD, { id: "x", state: "working", phase: "working" } as CloudRun)).toMatchObject({ issue: null, key: "cloud:org-1:x" });
  });
});

describe("one ticket, several runs", () => {
  it("shows the newest, with the others below it, whatever place they ran in", () => {
    const old = computerTickets(HERE, [run({ status: "cancelled", startedAt: "2026-11-11T09:00:00Z" })], []);
    const again = computerTickets(SERVER, [run({ status: "cancelled", runId: "r42" })], []);
    const card = only(oneCardEach([...old, ...again]));
    expect(card.place).toEqual(SERVER);
    expect(card.others.map((other) => other.place)).toEqual([HERE]);
  });

  it("never hides one that goes on behind a newer one that is over", () => {
    const waits = computerTickets(HERE, [run({ startedAt: "2026-11-11T09:00:00Z" })], [pipeline({ state: "readyToMerge" })]);
    const failed = computerTickets(SERVER, [run({ status: "failed" })], []);
    expect(only(oneCardEach([...failed, ...waits])).column).toBe("needs");
  });

  it("lets the one that wants somebody speak, whether it is the newer or the older", () => {
    const at = (when: string, state: string, place: TicketPlace) => computerTickets(place, [run({ runId: when, startedAt: `2026-11-12T${when}:00Z`, sessionId: when })], [pipeline({ state, stage: "review", author: { sessionId: when } })]);
    for (const [ready, works] of [["08:00", "09:00"], ["09:00", "08:00"]] as const) {
      const card = only(oneCardEach([...at(ready, "readyToMerge", HERE), ...at(works, "working", SERVER)]));
      expect([card.headline.label, card.place, card.others.map((other) => other.column)]).toEqual(["Ready to merge", HERE, ["working"]]);
    }
  });

  it("asks for somebody after a run that failed, until a later run has the ticket, it was merged, or it is settled", () => {
    const failed = computerTickets(HERE, [run({ status: "failed", error: "The agent could not start.", startedAt: "2026-11-12T08:00:00Z", endedAt: "2026-11-12T08:01:00Z" })], [])[0]!;
    expect(failed).toMatchObject({ column: "needs", unfinished: true, note: "The agent could not start." });
    expect(settle(failed)).toMatchObject({ column: "done", unfinished: false, headline: { label: "Failed" } });
    const later = computerTickets(SERVER, [run({ status: "running", runId: "later", startedAt: "2026-11-12T09:00:00Z" })], []);
    expect(only(oneCardEach([failed, ...later]))).toMatchObject({ column: "working", others: [{ column: "done", unfinished: false }] });
    const before = computerTickets(SERVER, [run({ status: "running", runId: "before", startedAt: "2026-11-12T07:00:00Z" })], []);
    expect(only(oneCardEach([failed, ...before])).unfinished).toBe(true);
    const merged = computerTickets(SERVER, [run({ runId: "merged", startedAt: "2026-11-12T07:00:00Z" })], [pipeline({ state: "merged", merged: { at: "2026-11-12T09:00:00Z", by: "person" } })]);
    expect(only(oneCardEach([failed, ...merged]))).toMatchObject({ column: "done", mergedBy: "person" });
    // Another day it still asks: nobody has dealt with it.
    expect(ticketsOfToday([failed], new Date(2026, 10, 15)).today).toHaveLength(1);
    expect(ticketsOfToday([settle(failed)], new Date(2026, 10, 15)).earlier).toHaveLength(1);
  });

  it("keeps the same number in two repositories apart", () => {
    expect(oneCardEach(computerTickets(HERE, [run(), run({ runId: "r42", sessionId: "s42", issue: issue(46, "Another", "https://github.com/acme/other") })], []))).toHaveLength(2);
  });

  it("knows a ticket by its address however it is written", () => {
    const key = "github.com/acme/shop/issues/46";
    for (const url of [`${REPO}/issues/46`, "https://GitHub.com/Acme/Shop/issues/46/", `${REPO}/issues/46#issuecomment-1`, `${REPO}/issues/46?x=1`]) expect(ticketKey(url)).toBe(key);
    expect(ticketKey("https://linear.app/acme/issue/ENG-7/say-whether-a-year")).toBe(ticketKey("https://linear.app/acme/issue/ENG-7/a-new-title"));
    expect(ticketKey("https://gitlab.com/acme/api/-/issues/46")).not.toBe(ticketKey("https://gitlab.com/acme/api/-/issues/100"));
    expect(ticketKey("https://acme.atlassian.net/browse/ENG-7")).toBe("acme.atlassian.net/browse/eng-7");
    for (const none of [null, "", "not an address", "javascript:alert(1)"]) expect(ticketKey(none)).toBeNull();
  });
});

describe("today", () => {
  const ended = (at: Date | null) => computerTickets(HERE, [run({ status: "cancelled", endedAt: at?.toISOString() ?? "soon" })], []);
  const day = (cards: TicketCard[], now: Date) => (ticketsOfToday(cards, now).today.length ? "today" : "earlier");

  it("lasts until this device's midnight", () => {
    const late = ended(new Date(2026, 10, 12, 23, 58));
    expect(day(late, new Date(2026, 10, 12, 23, 59, 59))).toBe("today");
    expect(day(late, new Date(2026, 10, 13, 0, 0))).toBe("earlier");
    expect(day(ended(new Date(2026, 10, 13, 0, 0)), new Date(2026, 10, 13, 9, 0))).toBe("today");
  });

  it("does not claim an end that cannot be read, and keeps what goes on from any day", () => {
    const now = new Date(2026, 10, 15, 9, 0);
    expect(day(ended(null), now)).toBe("earlier");
    expect(day(computerTickets(HERE, [run()], [pipeline({ state: "readyToMerge" })]), now)).toBe("today");
  });
});

it("folds away the sessions of a card and of the runs below it", () => {
  const cards = oneCardEach([
    ...computerTickets(HERE, [run({ status: "failed", startedAt: "2026-11-11T09:00:00Z", sessionId: "first" })], []),
    ...computerTickets(HERE, [run({ runId: "r42" })], [pipeline({ reviewer: { sessionId: "reviewer" } })]),
  ]);
  expect([...foldedSessions(cards)].sort()).toEqual(["first", "reviewer", "s"]);
});
