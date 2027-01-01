import { describe, expect, it } from "vitest";
import cases from "./deskCases.json";
import { deskQueue, deskWords, type DeskEntry, type DeskFacts } from "./desk";

describe("the queue of what waits for a person", () => {
  for (const { name, entries, order, kept } of cases.queue as { name: string; entries: DeskEntry[]; order: string[]; kept?: DeskEntry }[]) {
    it(name, () => {
      const queue = deskQueue(entries);
      expect(queue.map((entry) => entry.id)).toEqual(order);
      if (kept) expect(queue.find((entry) => entry.id === kept.id)).toEqual(kept);
    });
  }

  it("does not depend on the order in which entries without a tie came", () => {
    const entries = cases.queue[1].entries as DeskEntry[];
    expect(deskQueue([...entries].reverse()).map((entry) => entry.id)).toEqual(cases.queue[1].order);
  });
});

describe("the sentence on how things stand", () => {
  for (const { facts, title, note, ready } of cases.words as { facts: DeskFacts; title: string | null; note: string | null; ready: string | null }[]) {
    it(`says "${title ?? "nothing yet"}" for ${facts.needs.length} waiting, ${facts.ready} ready${facts.loading ? ", loading" : ""}${facts.unread.length ? `, ${facts.unread.length} unread` : ""}${facts.off?.length ? `, ${facts.off.length} offline` : ""}`, () => {
      expect(deskWords(facts)).toEqual({ title, note, ready });
    });
  }

  it("never says that a person is clear, or that nothing needs them, while a source is unread, offline or loading", () => {
    for (const loading of [true, false]) for (const unread of [[], ["build-01"]]) for (const off of [[], ["attic"]]) for (const count of [0, 1, 3]) for (const ready of [0, 1]) {
      if (!loading && !unread.length && !off.length) continue;
      const { title } = deskWords({ needs: Array(count).fill("answer"), ready, loading, unread, off });
      expect(title ?? "").not.toMatch(/clear|^Nothing needs you$/);
    }
  });
});
