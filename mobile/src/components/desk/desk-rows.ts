import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DeskThing } from "@mobile/data/desk";

/**
 * The rows of the queue as they are on screen, which is not always the queue as it is: nothing may slide under a
 * thumb that is about to press Allow. A row that is settled keeps its place, without its buttons, until its last words
 * were read, and new ones come after the rest meanwhile. The desktop's `useDeskRows` does the same with a pointer.
 */
export interface DeskRowEntry { id: string; thing: DeskThing; /** When it left the queue, ms; null while it waits. */ goneAt: number | null }

/** How long a settled row says so before it leaves. */
export const SETTLED_FOR_MS = 1_400;
/** How long the rows must have been where they are before a press on an answer counts. */
export const STILL_FOR_MS = 500;

/** The next rows, from those on screen and the queue as it is now. The same array while nothing changed. Pure. */
export function nextRows(rows: readonly DeskRowEntry[], things: readonly DeskThing[], now: number): readonly DeskRowEntry[] {
  const live = new Map(things.map((thing) => [thing.id, thing]));
  const kept = rows.flatMap((row): DeskRowEntry[] => {
    const thing = live.get(row.id);
    if (thing) return [thing === row.thing && row.goneAt === null ? row : { id: row.id, thing, goneAt: null }];
    const goneAt = row.goneAt ?? now;
    if (now - goneAt >= SETTLED_FOR_MS) return [];
    return [row.goneAt === null ? { ...row, goneAt } : row];
  });
  const shown = new Map(kept.map((row) => [row.id, row]));
  const fresh = (thing: DeskThing): DeskRowEntry => shown.get(thing.id) ?? { id: thing.id, thing, goneAt: null };
  const next = kept.some((row) => row.goneAt !== null) ? [...kept, ...things.filter((thing) => !shown.has(thing.id)).map(fresh)] : things.map(fresh);
  return next.length === rows.length && next.every((row, index) => row === rows[index]) ? rows : next;
}

export function useDeskRows(things: readonly DeskThing[]) {
  const [rows, setRows] = useState<readonly DeskRowEntry[]>(() => nextRows([], things, 0));
  // eslint-disable-next-line react-hooks/purity -- when a row left is only known once the queue without it is drawn
  const next = nextRows(rows, things, Date.now());
  // Taken while rendering: a row that left the queue must never be drawn with its buttons for one more frame.
  if (next !== rows) setRows(next);

  const [, look] = useState(0);
  const leaving = next.reduce<number | null>((first, row) => (row.goneAt === null ? first : Math.min(first ?? Infinity, row.goneAt)), null);
  useEffect(() => {
    if (leaving === null) return;
    const timer = setTimeout(() => look((count) => count + 1), Math.max(0, leaving + SETTLED_FOR_MS - Date.now()) + 5);
    return () => clearTimeout(timer);
  });

  // When anything in the list last moved, by itself or because something over it did.
  const movedAt = useRef(-Infinity);
  const moved = useCallback(() => { movedAt.current = Date.now(); }, []);
  const still = useCallback(() => Date.now() - movedAt.current >= STILL_FOR_MS, []);
  const order = next.map((row) => row.id).join("\n");
  useLayoutEffect(moved, [order, moved]);
  return { rows: next, moved, still };
}
