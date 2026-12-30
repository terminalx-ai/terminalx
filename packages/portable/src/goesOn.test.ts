import { describe, expect, it } from "vitest";
import { GOES_ON_GRACE_MS, goesOnByItself, tabNeedsPerson } from "./goesOn";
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
