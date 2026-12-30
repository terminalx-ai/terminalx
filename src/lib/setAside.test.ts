import { describe, expect, it } from "vitest";
import { isSetAside, tomorrowMorning, wantsPerson } from "./setAside";

const at = "2026-12-30T10:00:00Z";
const until = "2026-12-31T09:00:00Z";
const now = Date.parse("2026-12-30T12:00:00Z");
type Tab = Parameters<typeof isSetAside>[0]["tabs"][number];
const chat = (tab: Partial<Tab> = {}, mark: { until: string | null; at: string } | null = { until, at }) => ({
  archived: false, setAside: mark, tabs: [{ status: "idle", modified: "2026-12-30T09:00:00Z", lastMessageAt: "2026-12-30T09:00:00Z", ...tab } as Tab],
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
    for (const icon of ["approval", "attention", "failing"]) expect(isSetAside(chat(), now, { icon })).toBe(false);
    expect(isSetAside(chat(), now, { icon: "none" }, { group: "needs" } as never)).toBe(false);
    expect(isSetAside(chat(), now, { icon: "working" })).toBe(true);
    expect(wantsPerson(chat(), { icon: "pr" })).toBe(false);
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
