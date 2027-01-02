import { describe, expect, it } from "vitest";
import { isStrictEventAppend, mergeAgentEvents, type AgentEvent } from "./events";

const makeEvent = (seq: number, text = `m${seq}`): AgentEvent => ({
  id: `e-${seq}`,
  sessionId: "s1",
  tabId: "t1",
  harness: "claude",
  seq,
  ts: "2026-11-01T00:00:00Z",
  payload: { type: "status", text },
});

describe("mergeAgentEvents fast paths (P-13)", () => {
  it("appends strictly increasing events in O(1)/linear copy and marks strict append lineage", () => {
    const e0: AgentEvent[] = [];
    const e1 = mergeAgentEvents(e0, [makeEvent(1), makeEvent(2)]);
    const e2 = mergeAgentEvents(e1, [makeEvent(3)]);
    const e3 = mergeAgentEvents(e2, [makeEvent(4), makeEvent(5)]);

    expect(e3.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(isStrictEventAppend(e0, e1)).toBe(true);
    expect(isStrictEventAppend(e1, e2)).toBe(true);
    expect(isStrictEventAppend(e1, e3)).toBe(true);
    expect(isStrictEventAppend(e2, e3)).toBe(true);
  });

  it("returns the exact same array reference for empty incoming or identical duplicate tail", () => {
    const ev1 = makeEvent(1);
    const ev2 = makeEvent(2);
    const base = mergeAgentEvents([], [ev1, ev2]);

    expect(mergeAgentEvents(base, [])).toBe(base);
    expect(mergeAgentEvents(base, [ev2])).toBe(base);

    const updatedTail = makeEvent(2, "updated");
    const replaced = mergeAgentEvents(base, [updatedTail]);
    expect(replaced).not.toBe(base);
    expect(replaced.map((e) => e.seq)).toEqual([1, 2]);
    expect(replaced[1]).toBe(updatedTail);
    expect(isStrictEventAppend(base, replaced)).toBe(false);
  });

  it("falls back cleanly to deduplicated sort on out-of-order or prepended events", () => {
    const base = mergeAgentEvents([], [makeEvent(3), makeEvent(4)]);
    const prepended = mergeAgentEvents(base, [makeEvent(1), makeEvent(2)]);
    expect(prepended.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(isStrictEventAppend(base, prepended)).toBe(false);

    const unsortedExisting = [makeEvent(5), makeEvent(2)];
    const merged = mergeAgentEvents(unsortedExisting, [makeEvent(4), makeEvent(2, "override")]);
    expect(merged.map((e) => e.seq)).toEqual([2, 4, 5]);
    expect((merged[0].payload as { text: string }).text).toBe("override");
  });

  it("recognizes unchanged overlapping sliding-window appends and preserves strict-append lineage at N=500 and N=2500", () => {
    // Normal N=500 sliding window (499 overlapping refs + 1 new tail event).
    let existing = mergeAgentEvents([], Array.from({ length: 500 }, (_, i) => makeEvent(i + 1)));
    const first = existing;
    for (let tick = 1; tick <= 10; tick++) {
      const nextEvent = makeEvent(500 + tick);
      const slidingWindow = existing.slice(-499).concat([nextEvent]);
      const next = mergeAgentEvents(existing, slidingWindow);
      expect(isStrictEventAppend(existing, next)).toBe(true);
      expect(next).toHaveLength(500 + tick);
      expect(next[next.length - 1]).toBe(nextEvent);
      existing = next;
    }
    expect(isStrictEventAppend(first, existing)).toBe(true);

    // Degraded N=2,500 after Load Earlier, receiving 500-event sliding windows.
    let large = mergeAgentEvents([], Array.from({ length: 2500 }, (_, i) => makeEvent(i + 1)));
    for (let tick = 1; tick <= 5; tick++) {
      const tail = [makeEvent(2500 + tick * 2 - 1), makeEvent(2500 + tick * 2)];
      const window = large.slice(-498).concat(tail);
      const next = mergeAgentEvents(large, window);
      expect(isStrictEventAppend(large, next)).toBe(true);
      expect(next).toHaveLength(2500 + tick * 2);
      large = next;
    }

    // Identical overlapping suffix with zero new events returns the exact same reference.
    expect(mergeAgentEvents(large, large.slice(-500))).toBe(large);

    // Freshly cloned/deserialized overlapping events with identical fields still count as strict append.
    const base = mergeAgentEvents([], [makeEvent(1), makeEvent(2), makeEvent(3)]);
    const clonedOverlap = [makeEvent(2), makeEvent(3), makeEvent(4)];
    const appended = mergeAgentEvents(base, clonedOverlap);
    expect(isStrictEventAppend(base, appended)).toBe(true);
    expect(appended.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(appended[1]).toBe(base[1]);
  });

  it("falls back to full merge and never marks strict append on modified overlap, gaps, reorders, duplicates, or non-positive seqs", () => {
    const base = mergeAgentEvents([], [makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(4)]);

    // Modified payload at an overlapping seq inside the window.
    const editedMiddle = mergeAgentEvents(base, [base[1], makeEvent(3, "edited"), base[3], makeEvent(5)]);
    expect(isStrictEventAppend(base, editedMiddle)).toBe(false);
    expect((editedMiddle[2].payload as { text: string }).text).toBe("edited");
    expect(editedMiddle.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);

    // Modified payload at the last existing seq followed by a new event.
    const editedLast = mergeAgentEvents(base, [base[2], makeEvent(4, "reconciled"), makeEvent(5)]);
    expect(isStrictEventAppend(base, editedLast)).toBe(false);
    expect((editedLast[3].payload as { text: string }).text).toBe("reconciled");

    // Duplicate seq inside incoming.
    const dupIncoming = mergeAgentEvents(base, [base[2], base[3], makeEvent(4, "dup"), makeEvent(5)]);
    expect(isStrictEventAppend(base, dupIncoming)).toBe(false);
    expect(dupIncoming.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);

    // Out-of-order incoming.
    const reordered = mergeAgentEvents(base, [base[3], base[2], makeEvent(5)]);
    expect(isStrictEventAppend(base, reordered)).toBe(false);
    expect(reordered.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);

    // Prepend + overlap + append.
    const baseMid = mergeAgentEvents([], [makeEvent(3), makeEvent(4)]);
    const withPrepend = mergeAgentEvents(baseMid, [makeEvent(2), baseMid[0], baseMid[1], makeEvent(5)]);
    expect(isStrictEventAppend(baseMid, withPrepend)).toBe(false);
    expect(withPrepend.map((e) => e.seq)).toEqual([2, 3, 4, 5]);

    // Gap fill inserting a missing seq inside existing range.
    const gapped = mergeAgentEvents([], [makeEvent(1), makeEvent(2), makeEvent(5), makeEvent(6)]);
    const filled = mergeAgentEvents(gapped, [gapped[1], makeEvent(3), gapped[2], gapped[3], makeEvent(7)]);
    expect(isStrictEventAppend(gapped, filled)).toBe(false);
    expect(filled.map((e) => e.seq)).toEqual([1, 2, 3, 5, 6, 7]);

    // Non-positive seq (seq <= 0) must fall back and not claim strict append.
    const zeroSeqBase = mergeAgentEvents([], [makeEvent(0), makeEvent(1)]);
    const afterZero = mergeAgentEvents(zeroSeqBase, [zeroSeqBase[1], makeEvent(2)]);
    expect(isStrictEventAppend(zeroSeqBase, afterZero)).toBe(false);
    expect(afterZero.map((e) => e.seq)).toEqual([0, 1, 2]);

    const negIncoming = mergeAgentEvents(base, [makeEvent(-1), ...base, makeEvent(5)]);
    expect(isStrictEventAppend(base, negIncoming)).toBe(false);
    expect(negIncoming.map((e) => e.seq)).toEqual([-1, 1, 2, 3, 4, 5]);
  });

  it("prepends disjoint ascending pages without sorting and preserves isStrictEventAppend === false", () => {
    // Multi-page backward pagination (4 pages = 2,000 events).
    const pages = Array.from({ length: 4 }, (_, page) =>
      Array.from({ length: 500 }, (_, i) => makeEvent(page * 500 + i + 1)),
    );
    let acc = mergeAgentEvents([], pages[3]);
    for (let page = 2; page >= 0; page -= 1) {
      const prev = acc;
      acc = mergeAgentEvents(prev, pages[page]);
      expect(isStrictEventAppend(prev, acc)).toBe(false);
      expect(acc[0]).toBe(pages[page][0]);
      expect(acc[acc.length - 1]).toBe(prev[prev.length - 1]);
    }
    expect(acc).toHaveLength(2000);
    expect(acc[0].seq).toBe(1);
    expect(acc[1999].seq).toBe(2000);

    // Subsequent strict append onto a prepended result still tracks strict-append lineage.
    const nextLive = makeEvent(2001);
    const afterAppend = mergeAgentEvents(acc, [nextLive]);
    expect(isStrictEventAppend(acc, afterAppend)).toBe(true);
    expect(afterAppend[afterAppend.length - 1]).toBe(nextLive);

    // Non-positive disjoint prepend still orders cleanly and is not a strict append.
    const posBase = mergeAgentEvents([], [makeEvent(1), makeEvent(2)]);
    const negPrepend = mergeAgentEvents(posBase, [makeEvent(-2), makeEvent(-1)]);
    expect(negPrepend.map((e) => e.seq)).toEqual([-2, -1, 1, 2]);
    expect(isStrictEventAppend(posBase, negPrepend)).toBe(false);
  });

  it("falls back from disjoint prepend on unsorted, duplicate, overlapping, or unsorted-existing inputs", () => {
    const base = mergeAgentEvents([], [makeEvent(10), makeEvent(11)]);

    // Unsorted incoming must fall back to full sort.
    const unsortedIncoming = mergeAgentEvents(base, [makeEvent(3), makeEvent(1), makeEvent(2)]);
    expect(unsortedIncoming.map((e) => e.seq)).toEqual([1, 2, 3, 10, 11]);
    expect(isStrictEventAppend(base, unsortedIncoming)).toBe(false);

    // Duplicate seq inside incoming must fall back and keep the last event for that seq.
    const dupIncoming = mergeAgentEvents(base, [makeEvent(1), makeEvent(2, "first"), makeEvent(2, "second")]);
    expect(dupIncoming.map((e) => e.seq)).toEqual([1, 2, 10, 11]);
    expect((dupIncoming[1].payload as { text: string }).text).toBe("second");
    expect(isStrictEventAppend(base, dupIncoming)).toBe(false);

    // Overlapping boundary (incoming[last].seq === existing[0].seq) must fall back and override existing[0].
    const overlapping = mergeAgentEvents(base, [makeEvent(8), makeEvent(9), makeEvent(10, "updated")]);
    expect(overlapping.map((e) => e.seq)).toEqual([8, 9, 10, 11]);
    expect((overlapping[2].payload as { text: string }).text).toBe("updated");
    expect(isStrictEventAppend(base, overlapping)).toBe(false);

    // Unsorted existing with strictly ascending lower incoming must fall back and sort existing too.
    const unsortedExisting = [makeEvent(20), makeEvent(10)];
    const mergedUnsorted = mergeAgentEvents(unsortedExisting, [makeEvent(1), makeEvent(2)]);
    expect(mergedUnsorted.map((e) => e.seq)).toEqual([1, 2, 10, 20]);
    expect(isStrictEventAppend(unsortedExisting, mergedUnsorted)).toBe(false);
  });
});
