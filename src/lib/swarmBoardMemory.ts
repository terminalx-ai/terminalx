/**
 * What a person left on a team's board: the tab, what they were writing, the
 * half filled "Add agent" form, and how far up they were reading. The board is
 * taken off the screen and put back while a team runs (a panel closed, a
 * moment without data), and must lose none of it; an answer that comes while
 * it is away is told when it is back. Kept per team and for this window only.
 */
import { useCallback, useSyncExternalStore } from "react";

const teams = new Map<string, Map<string, unknown>>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function read<T>(swarmId: string, key: string, initial: T): T {
  const team = teams.get(swarmId);
  return team?.has(key) ? (team.get(key) as T) : initial;
}

function keep(swarmId: string, key: string, value: unknown) {
  let team = teams.get(swarmId);
  if (!team) teams.set(swarmId, (team = new Map()));
  team.set(key, value);
}

/** `useState` for one team's board: `key` names the value, and a change reaches the team it was made for, shown or not. */
export function useTeamState<T>(swarmId: string, key: string, initial: T): [T, (next: T | ((now: T) => T)) => void] {
  const value = useSyncExternalStore(subscribe, () => read(swarmId, key, initial), () => initial);
  const set = useCallback(
    (next: T | ((now: T) => T)) => {
      const now = read(swarmId, key, initial);
      const value = typeof next === "function" ? (next as (now: T) => T)(now) : next;
      if (Object.is(value, now)) return;
      keep(swarmId, key, value);
      for (const listener of [...listeners]) listener();
    },
    [swarmId, key, initial],
  );
  return [value, set];
}

/** The tab last shown for a team. */
export function shownSwarmTab(swarmId: string): string | undefined {
  return read<string | undefined>(swarmId, "tab", undefined);
}

export function rememberSwarmTab(swarmId: string, tab: string): void {
  keep(swarmId, "tab", tab);
}

/** The agent whose row is unfolded on the Agents tab. */
export const UNFOLDED_AGENT = "unfolded";

/** Have a team's board stand on the Agents tab with this agent's row unfolded, when it is next on screen. */
export function showSwarmAgent(swarmId: string, handle: string): void {
  keep(swarmId, "tab", "members");
  keep(swarmId, UNFOLDED_AGENT, handle);
  for (const listener of [...listeners]) listener();
}

/** Where someone is reading older messages; null at the end, where new ones are followed. */
export function readingPlace(swarmId: string): number | null {
  return read<number | null>(swarmId, "place", null);
}

export function rememberReadingPlace(swarmId: string, place: number | null): void {
  keep(swarmId, "place", place);
}

/** Forget every team's board (tests). */
export function resetSwarmBoards(): void {
  teams.clear();
}
