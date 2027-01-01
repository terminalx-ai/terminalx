import { describe, expect, it } from "vitest";
import { asideFamilies, readAside, type SetAsideMark } from "./setAside";

const NOW = Date.parse("2026-12-30T12:00:00Z");
const mark: SetAsideMark = { until: "2026-12-31T09:00:00Z", at: "2026-12-30T10:00:00Z" };
const chat = (id: string, over: { parent?: string; setAside?: SetAsideMark; status?: string; archived?: boolean } = {}) => ({ id, archived: false, tabs: [{ status: over.status ?? "idle", modified: "2026-12-30T09:00:00Z" }], ...over });
const read = (sessions: ReturnType<typeof chat>[], now = NOW) => {
  const { aside, back } = readAside(asideFamilies(sessions, (session) => session.parent), now, () => null, () => null);
  return { aside: [...aside].sort(), back };
};

describe("what a mark leaves out", () => {
  it("takes along what the chat started, however far down, and nothing else", () => {
    expect(read([chat("lead", { setAside: mark }), chat("child", { parent: "lead" }), chat("grandchild", { parent: "child" }), chat("other")])).toEqual({ aside: ["child", "grandchild", "lead"], back: [] });
  });

  it("brings them all back once one of them wants the person, or the time has come", () => {
    const family = [chat("lead", { setAside: mark }), chat("child", { parent: "lead", status: "waiting" })];
    expect(read(family)).toEqual({ aside: [], back: ["lead"] });
    expect(read([chat("lead", { setAside: mark })], Date.parse(mark.until!))).toEqual({ aside: [], back: ["lead"] });
  });

  it("ends with two chats that name each other as the one that started them", () => {
    expect(read([chat("a", { setAside: mark, parent: "b" }), chat("b", { parent: "a" })]).aside).toEqual(["a", "b"]);
  });
});
