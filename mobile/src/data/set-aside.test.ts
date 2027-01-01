import { describe, expect, it } from "vitest";
import { buildDesk, NO_EXTRAS } from "./desk";
import type { SessionSummary } from "./host-api";
import { ASIDE_SECTION, chatRows, filterCounts, listSections } from "./session-list";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const until = new Date(NOW + 60 * 60_000).toISOString();
/** A chat with a pull request that is ready for its merge: finished work, which the desk offers. */
const session = (id: string, over: Partial<SessionSummary> = {}, status: SessionSummary["tabs"][number]["status"] = "idle"): SessionSummary => ({
  id, title: id, project: "storefront", worktree: id, modified: ago(60),
  tabs: [{ id: `${id}-t`, harness: "claude", status, modified: ago(60), lastMessageAt: ago(60) }],
  rowStatus: { branch: `feat/${id}`, started: true, tabs: [{ status }], branchStatus: { branch: `feat/${id}`, checked: true, headMatches: true, pr: { number: 7, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false } } }, ...over,
});
const aside = { setAside: { until, at: ago(30) } };
const desk = (sessions: SessionSummary[], now = NOW) => buildDesk({ hosts: [{ id: "h", name: "Studio", state: "read", sessions, extras: NO_EXTRAS }], now });
const sections = (sessions: SessionSummary[], filter: "all" | "working" = "all", searching = false) => listSections(chatRows(sessions, "", NOW), filter, searching).map(({ key, data }) => [key, data.map((row) => row.session.id)]);

describe("a session that was set aside on the computer", () => {
  it("is not offered as finished work before its time, and is again when that has come", () => {
    const list = [session("here"), session("later", aside)];
    expect(desk(list).ready.map(({ id }) => id)).toEqual(["host:h:session:here"]);
    expect(desk(list, Date.parse(until)).ready.map(({ id }) => id).sort()).toEqual(["host:h:session:here", "host:h:session:later"]);
  });

  it("comes back by itself when it wants the person, with its finished work and in the count", () => {
    expect(desk([session("asks", aside, "waiting")]).things.map(({ id }) => id)).toEqual(["host:h:session:asks"]);
    const failing = session("failing", aside);
    failing.rowStatus!.branchStatus!.pr!.checks = "FAILURE";
    expect(desk([failing]).ready.map(({ id }) => id)).toEqual(["host:h:session:failing"]);
    const answered = session("answered", aside);
    answered.tabs[0]!.lastMessageAt = ago(5);
    expect(desk([answered]).ready.map(({ id }) => id)).toEqual(["host:h:session:answered"]);
  });

  it("takes the sessions that it started along, and comes back with one of them that asks", () => {
    const child = session("child", { parentId: "lead" });
    expect(desk([session("lead", aside), child]).ready).toEqual([]);
    const both = desk([session("lead", aside), session("child", { parentId: "lead" }, "waiting")]);
    expect([both.things.map(({ id }) => id), both.ready.map(({ id }) => id)]).toEqual([["host:h:session:child"], ["host:h:session:lead"]]);
  });

  it("stands at the end of the whole list, and in its own place in a filter or a search", () => {
    const list = [session("here"), session("pinned", { ...aside, pinned: true }), session("busy", aside, "in_progress")];
    expect(sections(list)).toEqual([["project:storefront", ["here"]], [ASIDE_SECTION, ["pinned", "busy"]]]);
    expect(sections(list, "working")).toEqual([["project:storefront", ["busy"]]]);
    expect(sections(list, "all", true)).toEqual([["project:storefront", ["here", "pinned", "busy"]]]);
    expect(filterCounts(chatRows(list, "", NOW))).toEqual({ all: 3, needs: 0, working: 1 });
  });

  it("is an ordinary session where an older computer says nothing of it", () => {
    expect(chatRows([session("old")], "", NOW)[0]!.aside).toBe(false);
  });
});
