import { useSyncExternalStore } from "react";

/**
 * The sidebar's picked rows, for its bulk bar (#718): Archive, Unarchive or Delete several conversations at once.
 * Picking is apart from the open session. Explicit Select mode also works with no rows picked; leaving a sidebar
 * clears its selection and invalidates pending bulk confirmations.
 *
 * A row may stand for several sessions (a branch drawn as tabs is one row for all of them); a row is picked or not as
 * a whole. Shift-click picks every row drawn between the last one picked and this one, in the order they are drawn,
 * which is read from the list itself (`ROW_ATTRIBUTE`), so a range is always what the reader sees.
 */
let picked: readonly string[] = [];
let pickedIds = new Set<string>();
let anchor: readonly string[] | null = null;
let explicit = false;
let action: object | null = null;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** The attribute every pickable row carries: the ids of the sessions it stands for, space-separated. */
export const ROW_ATTRIBUTE = "data-row-sessions";

function set(next: readonly string[]) {
  if (next !== picked) pickedIds = new Set(next);
  picked = next;
  for (const listener of listeners) listener();
}

export function usePickedSessions(): readonly string[] {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => picked,
    () => picked,
  );
}

export function getPickedSessions(): readonly string[] {
  return picked;
}

export const hasPickedSession = (id: string) => pickedIds.has(id);

export function usePickingSessions(): boolean {
  return useSyncExternalStore(__subscribe_listeners, isPickingSessions, () => false);
}

export const isPickingSessions = () => explicit || picked.length > 0;

export function usePickingBusy(): boolean {
  return useSyncExternalStore(__subscribe_listeners, () => action !== null, () => false);
}

export function startPicking() {
  explicit = true;
  set(picked);
}

export function selectPicked(ids: readonly string[]) {
  if (action) return;
  explicit = true;
  anchor = null;
  set([...new Set(ids)]);
}

export function removePicked(ids: readonly string[]) {
  const removed = new Set(ids);
  set(picked.filter((id) => !removed.has(id)));
}

/** Clearing or leaving selection invalidates pending confirmations and queued work. */
export function beginPickedAction(): object {
  action = {};
  set(picked);
  return action;
}

export const isPickedActionCurrent = (token: object) => action === token;

export function endPickedAction(token: object) {
  if (action !== token) return;
  action = null;
  set(picked);
}

/** Whether every session of a row is picked. */
export function isPicked(ids: readonly string[], among: readonly string[] = picked): boolean {
  return ids.length > 0 && ids.every((id) => among.includes(id));
}

/** Pick a row, or let it go when it is picked. */
export function togglePicked(ids: readonly string[]) {
  if (action) return;
  anchor = ids;
  set(isPicked(ids) ? picked.filter((id) => !ids.includes(id)) : [...picked, ...ids.filter((id) => !picked.includes(id))]);
}

/** Pick every row drawn in `list` from the last one picked to `ids`, both included. */
export function pickRange(list: ParentNode, ids: readonly string[]) {
  if (action) return;
  const rows = [...list.querySelectorAll<HTMLElement>(`[${ROW_ATTRIBUTE}]`)].map((row) => (row.getAttribute(ROW_ATTRIBUTE) ?? "").split(" ").filter(Boolean));
  const at = (row: readonly string[]) => rows.findIndex((drawn) => drawn.length === row.length && drawn.every((id) => row.includes(id)));
  const from = anchor ? at(anchor) : -1;
  const to = at(ids);
  if (from < 0 || to < 0) return togglePicked(ids);
  const between = rows.slice(Math.min(from, to), Math.max(from, to) + 1).flat();
  set([...picked, ...between.filter((id) => !picked.includes(id))]);
  anchor = ids;
}

export function clearPicked() {
  anchor = null;
  const changed = picked.length > 0 || explicit || action !== null;
  explicit = false;
  action = null;
  if (changed) set([]);
}

/**
 * Let go of picked sessions that are gone or hidden from the current view: deleted, filtered or folded away.
 * Otherwise one gone would keep the list picking, every plain click picking a row instead of opening it, while no bar
 * shows anything picked. `existing`: the sessions still eligible in the current view.
 */
export function keepPicked(existing: readonly string[]) {
  const there = new Set(existing);
  if (anchor && !anchor.every((id) => there.has(id))) anchor = null;
  const kept = picked.filter((id) => there.has(id));
  if (kept.length !== picked.length) set(kept);
}

/**
 * What a click on a row does while picking: with ⌘ or Ctrl it picks or lets go of the row, with Shift it picks a
 * range, and once anything is picked a plain click picks too. True when the click was taken for that; otherwise the
 * row opens its session as usual.
 */
export function pickOnClick(event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; currentTarget: Element }, ids: readonly string[]): boolean {
  if (event.shiftKey) {
    const list = event.currentTarget.closest("[data-testid=conversation-list]") ?? document;
    pickRange(list, ids);
    return true;
  }
  if (event.metaKey || event.ctrlKey || explicit || picked.length > 0) {
    togglePicked(ids);
    return true;
  }
  return false;
}
