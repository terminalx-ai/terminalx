import { api } from "@/lib/api";
import { getSessions, patchSession } from "@/lib/sessions";
import type { AutoPrChoice } from "@/types/session";

/** Why a session's run could not start, by its id. It is tried again once a person changes something in the menu, or the app starts again. */
let refused: Readonly<Record<string, string>> = {};
const listeners = new Set<() => void>();

function setRefused(next: Readonly<Record<string, string>>) {
  refused = next;
  for (const listener of listeners) listener();
}

export const autoPrRefusals = () => refused;

export function subscribeAutoPrRefusals(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * Change what `patch` names of a session's Auto PR. It is kept with the
 * session, so another window and a paired phone follow the same switch.
 */
export async function chooseAutoPr(sessionId: string, patch: AutoPrChoice): Promise<void> {
  const before = getSessions().sessions.find((session) => session.id === sessionId)?.autoPr;
  patchSession(sessionId, { autoPr: { ...before, ...patch } });
  const { [sessionId]: _tried, ...others } = refused;
  setRefused(others);
  try {
    await api.setSessionAutoPr(sessionId, patch);
  } catch (cause) {
    patchSession(sessionId, { autoPr: before });
    throw cause;
  }
}

/** A run could not start: say why in the menu, and do not ask again with every message. */
export function noteAutoPrRefused(sessionId: string, reason: string) {
  setRefused({ ...refused, [sessionId]: reason });
}

/** Forget what this module read, for a test that starts afresh. */
export function resetAutoPrForTests() {
  refused = {};
}
