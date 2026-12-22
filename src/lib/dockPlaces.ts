import { useSyncExternalStore } from "react";

/**
 * Where a session's docked shells are drawn. The dock is in two places, at the
 * foot of the right panel and in the drawer under the chat, with the same
 * tabs; a shell has one screen in a window, so it is drawn in one of them at
 * a time: where it was last asked for, or the only one that is open.
 */
export type DockPlace = "panel" | "drawer";

interface Places {
  /** The places open now, by session. */
  open: Readonly<Record<string, readonly DockPlace[]>>;
  /** The place each shell was last shown in or asked for. */
  claimed: Readonly<Record<string, DockPlace>>;
  /** The place last used, which takes a shell nobody has shown yet. */
  last: DockPlace;
}

const START: Places = { open: {}, claimed: {}, last: "drawer" };
let state = START;
const listeners = new Set<() => void>();

function set(next: Places) {
  state = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The place of a shell: with one place open it is that one, and with none it waits in the drawer. */
export function dockPlaceOf(places: Places, sessionId: string, paneId: string): DockPlace {
  const open = places.open[sessionId] ?? [];
  if (open.length < 2) return open[0] ?? "drawer";
  return places.claimed[paneId] ?? places.last;
}

export function useDockPlaces(): Places {
  return useSyncExternalStore(subscribe, () => state, () => START);
}

/** Says a place is open and drawing a session's shells. Returns the undo. */
export function openDockPlace(sessionId: string, place: DockPlace): () => void {
  set({ ...state, open: { ...state.open, [sessionId]: [...(state.open[sessionId] ?? []).filter((entry) => entry !== place), place] } });
  return () => {
    const rest = (state.open[sessionId] ?? []).filter((entry) => entry !== place);
    const { [sessionId]: _, ...others } = state.open;
    set({ ...state, open: rest.length ? { ...others, [sessionId]: rest } : others });
  };
}

/** A place is being used: a shell opened next is its. */
export function nextDockPlace(place: DockPlace) {
  if (state.last !== place) set({ ...state, last: place });
}

/** Draws a shell in this place from now on. */
export function claimDockShell(paneId: string, place: DockPlace) {
  if (state.claimed[paneId] !== place) set({ ...state, claimed: { ...state.claimed, [paneId]: place } });
}

/** For tests: nothing open, nothing claimed. */
export function resetDockPlaces() {
  set(START);
}
