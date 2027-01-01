import { describe, expect, it } from "vitest";
import type { SessionStatusInput } from "@terminalx/portable/sessionStatus";
import { GOES_ON_GRACE_MS } from "@terminalx/portable/goesOn";
import { isSetAside, tomorrowMorning, wantsPerson } from "./setAside";

const at = "2026-12-30T10:00:00Z";
const until = "2026-12-31T09:00:00Z";
const now = Date.parse("2026-12-30T12:00:00Z");
type Tab = Parameters<typeof isSetAside>[0]["tabs"][number];
const chat = (tab: Partial<Tab> = {}, mark: { until: string | null; at: string } | null = { until, at }) => ({
  archived: false, setAside: mark, tabs: [{ status: "idle", modified: "2026-12-30T09:00:00Z", lastMessageAt: "2026-12-30T09:00:00Z", ...tab } as Tab],
});

const facts = (pr: { checks?: string; mergeable?: string }, tabs: SessionStatusInput["tabs"] = [{ status: "idle" }]): SessionStatusInput => ({
  tabs, branch: "sort-orders",
  branchStatus: { branch: "sort-orders", checked: true, headMatches: true, pr: { number: 48, state: "OPEN", draft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", checks: "SUCCESS", inMergeQueue: false, ...pr } },
});

describe("isSetAside", () => {
  it("holds until its time has come, and not a moment longer", () => {
    expect(isSetAside(chat(), now)).toBe(true);
    expect(isSetAside(chat(), Date.parse(until) - 1)).toBe(true);
    expect(isSetAside(chat(), Date.parse(until))).toBe(false);
    // The computer slept through it.
    expect(isSetAside(chat(), Date.parse(until) + 3 * 24 * 60 * 60_000)).toBe(false);
    // Without a time it holds as long as nothing happens.
    expect(isSetAside(chat({}, { until: null, at }), now + 365 * 24 * 60 * 60_000)).toBe(true);
  });

  it("never holds a chat that wants the person", () => {
    expect(isSetAside(chat({ status: "waiting" }), now)).toBe(false);
    for (const activity of ["needs_permission", "needs_answer", "review_plan", "setup_failed"] as const) expect(isSetAside(chat(), now, { tabs: [{ status: "idle", activity }] })).toBe(false);
    expect(isSetAside(chat(), now, facts({ checks: "FAILURE" }))).toBe(false);
    expect(isSetAside(chat(), now, facts({ mergeable: "CONFLICTING" }))).toBe(false);
    expect(isSetAside(chat(), now, facts({}), { group: "needs" } as never)).toBe(false);
    expect(isSetAside(chat(), now, facts({}))).toBe(true);
    expect(wantsPerson(chat(), facts({}))).toBe(false);
  });

  it("sees failing checks and a conflict behind an agent at work", () => {
    const working = [{ status: "in_progress" as const }];
    expect(isSetAside(chat({ status: "in_progress" }), now, facts({}, working))).toBe(true);
    expect(isSetAside(chat({ status: "in_progress" }), now, facts({ checks: "FAILURE" }, working))).toBe(false);
    expect(isSetAside(chat({ status: "in_progress" }), now, facts({ mergeable: "CONFLICTING" }, working))).toBe(false);
  });

  it("holds a working chat, and gives it back once it has finished or failed", () => {
    expect(isSetAside(chat({ status: "in_progress", lastMessageAt: "2026-12-30T11:00:00Z" }), now)).toBe(true);
    expect(isSetAside(chat({ status: "completed", lastMessageAt: "2026-12-30T11:00:00Z" }), now)).toBe(false);
    // Read meanwhile on the phone: it has still finished since.
    expect(isSetAside(chat({ status: "idle", lastMessageAt: "2026-12-30T11:00:00Z" }), now)).toBe(false);
    // Ended without a word.
    expect(isSetAside(chat({ status: "completed", modified: "2026-12-30T11:00:00Z" }), now)).toBe(false);
    // Unread already when it was put aside: that is not news.
    expect(isSetAside(chat({ status: "completed" }), now)).toBe(true);
  });

  it("leaves a chat out that was cut off and goes on by itself, also with half an answer, until its time has run out", () => {
    const cutOff = chat({ status: "waiting", goesOnAt: now + 10_000, lastMessageAt: "2026-12-30T11:00:00Z" });
    expect(isSetAside(cutOff, now)).toBe(true);
    expect(isSetAside(cutOff, now + 10_000 + GOES_ON_GRACE_MS)).toBe(false);
  });

  it("brings a chat back whose turn failed, whether its warning keeps it waiting or not", () => {
    expect(isSetAside(chat({ status: "waiting", turnFailed: true }), now)).toBe(false);
    expect(isSetAside(chat({ status: "completed", turnFailed: true }), now)).toBe(false);
  });

  it("shows a chat rather than lose it when the mark cannot be read", () => {
    expect(isSetAside(chat({}, null), now)).toBe(false);
    expect(isSetAside(chat({}, { until: "soon", at }), now)).toBe(false);
    expect(isSetAside(chat({}, { until, at: "" }), now)).toBe(false);
    expect(isSetAside({ ...chat(), archived: true }, now)).toBe(false);
  });
});

it("means nine in the morning of the next day, also over the end of a month", () => {
  expect(tomorrowMorning(new Date(2026, 11, 30, 23, 50).getTime())).toEqual(new Date(2026, 11, 31, 9));
  expect(tomorrowMorning(new Date(2026, 11, 31, 0, 10).getTime())).toEqual(new Date(2027, 0, 1, 9));
});
