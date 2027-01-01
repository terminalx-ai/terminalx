import { describe, expect, it } from "vitest";
import { GOES_ON_GRACE_MS, goesOnByItself, tabEndUnread, tabNeedsPerson, tabTurnFailed } from "./goesOn";
import { isUnread, sessionColumn } from "./dashboard";
import { sessionStatus, type StatusTab } from "./sessionStatus";

const AT = 1_800_000_000_000;

describe("a chat that goes on by itself", () => {
  it.each([
    ["it waits and says nothing more", { status: "waiting" }, AT, false, true],
    ["it goes on in ten seconds", { status: "waiting", goesOnAt: AT }, AT - 10_000, true, false],
    ["its time has just come", { status: "waiting", goesOnAt: AT }, AT + 1_000, true, false],
    ["its time has long passed and nothing happened", { status: "waiting", goesOnAt: AT }, AT + GOES_ON_GRACE_MS, false, true],
    ["an older runtime sends null", { status: "waiting", goesOnAt: null }, AT, false, true],
    ["it works again and the mark is a leftover", { status: "in_progress", goesOnAt: AT }, AT - 10_000, false, false],
    ["it ended", { status: "completed", goesOnAt: AT }, AT - 10_000, false, false],
  ] as const)("%s", (_what, tab, now, goesOn, needsPerson) => {
    expect([goesOnByItself(tab, now), tabNeedsPerson(tab, now)]).toEqual([goesOn, needsPerson]);
  });

  it("reads as work in a version that does not know the word", () => {
    const later = { tabs: [{ status: "in_progress", activity: "a word of a later version" as StatusTab["activity"] }] } as const;
    expect(sessionStatus(later)).toMatchObject({ id: "working", label: "Working" });
  });
});

it("puts a chat that goes on by itself before the stop of its pipeline, as any turn at work", () => {
  const session = { hasMessages: true, pipeline: { group: "needs" as const }, tabs: [{ harness: "codex", status: "waiting" as const, goesOnAt: Date.now() + 10_000 }] };
  expect(sessionColumn(session)).toBe("working");
  expect(sessionColumn({ ...session, tabs: [{ harness: "codex", status: "waiting", turnFailed: true }] })).toBe("needs");
});

describe("a chat whose turn failed", () => {
  // The warning with Retry keeps the tab waiting: what is said of it is that it failed, not that it asks something.
  it.each([
    ["its failure left a warning", { status: "waiting", turnFailed: true }, true, false, true],
    ["its failure left none", { status: "completed", turnFailed: true }, true, false, true],
    ["it goes on by itself, which comes first", { status: "waiting", turnFailed: true, goesOnAt: AT }, false, false, false],
    ["it asks something", { status: "waiting" }, false, true, false],
    ["it answered", { status: "completed" }, false, false, true],
    ["it works again and the mark is a leftover", { status: "in_progress", turnFailed: true }, false, false, false],
    ["somebody looked at it", { status: "idle", turnFailed: true }, false, false, false],
  ] as const)("%s", (_what, tab, failed, needsPerson, unread) => {
    expect([tabTurnFailed(tab, AT), tabNeedsPerson(tab, AT), tabEndUnread(tab, AT)]).toEqual([failed, needsPerson, unread]);
  });

  it("is news on the Overview, and calls nobody", () => {
    const failed = { hasMessages: true, tabs: [{ harness: "codex", status: "waiting" as const, turnFailed: true }] };
    expect([sessionColumn(failed), isUnread(failed)]).toEqual(["done", true]);
    const asks = { ...failed, tabs: [...failed.tabs, { harness: "codex", status: "waiting" as const }] };
    expect([sessionColumn(asks), isUnread(asks)]).toEqual(["needs", false]);
  });
});
