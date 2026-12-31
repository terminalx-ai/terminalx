import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from "react";
import { useReducedMotion } from "@/lib/reducedMotion";

/**
 * The rows of the queue as they are on screen, which is not always the queue as it is: nothing may slide under a
 * pointer that is about to press Allow. While the pointer is over the list, or the keyboard is in it, rows keep their
 * order and new ones come after them. A row whose request is settled keeps its place too, without its buttons, until
 * the pointer is gone and its last words were read.
 */

export interface DeskRowEntry<T extends { id: string }> {
  id: string;
  thing: T;
  /** When it left the queue, ms; null while it waits. */
  goneAt: number | null;
  /** When it began to close its height, ms. From then on it goes, whoever comes. */
  closingAt?: number;
}

/** How long a settled row says so before it leaves. */
export const SETTLED_FOR_MS = 1_400;
/** How long a row takes to close its height. */
export const CLOSES_IN_MS = 180;

export interface Holding { pointer: boolean; keyboard: boolean }

/** The next rows, from those on screen and the queue as it is now. The same array while nothing changed. Pure. */
export function nextRows<T extends { id: string }>(rows: readonly DeskRowEntry<T>[], things: readonly T[], { pointer, keyboard }: Holding, now: number, closes = CLOSES_IN_MS, lingers: (id: string) => boolean = () => true): readonly DeskRowEntry<T>[] {
  const live = new Map(things.map((thing) => [thing.id, thing]));
  const kept = rows.flatMap((row): DeskRowEntry<T>[] => {
    const thing = live.get(row.id);
    if (thing) return [thing === row.thing && row.goneAt === null ? row : { id: row.id, thing, goneAt: null }];
    const goneAt = row.goneAt ?? now;
    if (!pointer && !lingers(row.id)) return [];
    if (row.closingAt !== undefined) return now - row.closingAt >= closes ? [] : [row];
    if (!pointer && now - goneAt >= SETTLED_FOR_MS) return closes ? [{ ...row, goneAt, closingAt: now }] : [];
    return [row.goneAt === null ? { ...row, goneAt } : row];
  });
  const shown = new Map(kept.map((row) => [row.id, row]));
  const waiting = things.filter((thing) => !shown.has(thing.id)).map((thing): DeskRowEntry<T> => ({ id: thing.id, thing, goneAt: null }));
  const still = pointer || keyboard || kept.some((row) => row.goneAt !== null);
  const next = still ? [...kept, ...waiting] : things.map((thing) => shown.get(thing.id) ?? { id: thing.id, thing, goneAt: null });
  return next.length === rows.length && next.every((row, index) => row === rows[index]) ? rows : next;
}

/** How long rows must have been where they are before a press on an answer counts. */
export const STILL_FOR_MS = 500;

/** `lingers`: whether a row that left has something to say about it. One that has not goes at once, unless the pointer is there. */
export function useDeskRows<T extends { id: string }>(things: readonly T[], lingers?: (id: string) => boolean) {
  const closes = useReducedMotion() ? 0 : CLOSES_IN_MS;
  const [pointer, setPointer] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [rows, setRows] = useState<readonly DeskRowEntry<T>[]>(() => nextRows<T>([], things, { pointer: false, keyboard: false }, 0));
  const next = nextRows(rows, things, { pointer, keyboard }, Date.now(), closes, lingers);
  // Taken while rendering: a row that left the queue must never be drawn with its buttons for one more frame.
  if (next !== rows) setRows(next);
  // An empty list is not drawn, so nothing says that the pointer or the keyboard left it.
  const empty = next.length === 0;
  useEffect(() => { if (empty) { setPointer(false); setKeyboard(false); } }, [empty]);

  const [, look] = useState(0);
  const due = next.reduce((first, row) => Math.min(first, row.closingAt !== undefined ? row.closingAt + closes : row.goneAt === null || pointer ? Infinity : row.goneAt + SETTLED_FOR_MS), Infinity);
  useEffect(() => {
    if (due === Infinity) return;
    const timer = window.setTimeout(() => look((count) => count + 1), Math.max(0, due - Date.now()) + 5);
    return () => window.clearTimeout(timer);
  });

  // When anything in the list last moved, by itself or because something above it did.
  const movedAt = useRef(-Infinity);
  const moved = useCallback(() => { movedAt.current = performance.now(); }, []);
  const still = useCallback(() => performance.now() - movedAt.current >= STILL_FOR_MS, []);
  const order = next.map((row) => row.id).join("\n");
  // Also when it first appears: it comes under a pointer that was there for something else.
  useLayoutEffect(moved, [order, moved]);
  const observer = useRef<ResizeObserver | null>(null);
  const list = useCallback((element: HTMLElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!element || typeof ResizeObserver === "undefined") return;
    // Rows move when one of them grows, and all of them when something over the list does: the page grows then too. What
    // changes below the list moves nothing in it, so its own place and height decide.
    const place = () => `${element.offsetTop} ${element.offsetHeight}`;
    let before = place();
    observer.current = new ResizeObserver(() => {
      const now = place();
      if (now !== before) moved();
      before = now;
    });
    observer.current.observe(element);
    const page = element.closest("[data-desk-page]");
    if (page) observer.current.observe(page);
  }, [moved]);

  return {
    rows: next, moved, still,
    /** Somebody is in the list, or something settled is still leaving it: no row may go because others came. */
    held: pointer || keyboard || next.some((row) => row.goneAt !== null),
    list: {
      ref: list,
      onPointerEnter: useCallback(() => setPointer(true), []),
      onPointerLeave: useCallback(() => setPointer(false), []),
      // A press leaves the focus on its button: only focus the keyboard moved holds the list.
      onFocus: useCallback((event: FocusEvent) => setKeyboard(event.target.matches(":focus-visible")), []),
      onBlur: useCallback((event: FocusEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setKeyboard(false); }, []),
    },
  };
}
