import { useCallback, useEffect, useMemo, useState, type FocusEvent } from "react";

/**
 * `items` in the order `held` names them, so nothing moves while someone is about to press it. What `held` does not
 * name comes after, in its own order; with nothing held, the items as they are.
 */
export function inHeldOrder<T>(items: readonly T[], held: readonly string[] | null, keyOf: (item: T) => string): readonly T[] {
  if (!held) return items;
  const place = new Map(held.map((key, index) => [key, index]));
  const at = (item: T) => place.get(keyOf(item)) ?? held.length;
  return [...items].sort((a, b) => at(a) - at(b));
}

/**
 * A list that sorts itself keeps its order while the pointer is over it or the keyboard is in it, and takes the new
 * one once both have left. `keyOf` must not change between renders. Give `list` to the element around the items.
 */
export function useHeldOrder<T>(items: readonly T[], keyOf: (item: T) => string) {
  const [pointer, setPointer] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const [held, setHeld] = useState<readonly string[] | null>(null);
  const holding = (pointer || keyboard) && items.length > 0;
  // Taken as the hold starts: what is on screen at that moment.
  if (holding && !held) setHeld(items.map(keyOf));
  if (!holding && held) setHeld(null);
  // An empty list is not drawn, so nothing says the pointer or the keyboard left it.
  const empty = items.length === 0;
  useEffect(() => {
    if (!empty) return;
    setPointer(false);
    setKeyboard(false);
  }, [empty]);
  const onPointerEnter = useCallback(() => setPointer(true), []);
  const onPointerLeave = useCallback(() => setPointer(false), []);
  // A press leaves the focus on its button: only focus the keyboard moved holds the list.
  const onFocus = useCallback((event: FocusEvent) => setKeyboard(event.target.matches(":focus-visible")), []);
  const onBlur = useCallback((event: FocusEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setKeyboard(false);
  }, []);
  const ordered = useMemo(() => inHeldOrder(items, holding ? held : null, keyOf), [items, holding, held, keyOf]);
  return { ordered, list: { onPointerEnter, onPointerLeave, onFocus, onBlur } };
}
