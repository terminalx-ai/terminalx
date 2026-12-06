import { useSyncExternalStore } from "react";
import { startMachineSessionIn } from "@/lib/sessions";

/**
 * "New session in this project" on a paired machine (PRO-346): routes remote
 * project launches (sidebar `+`, SSH auto-pair project pickers) straight into
 * our clean centered `NewSessionView` pre-targeted to that machine + project
 * while closing Settings automatically (`navigationVersion + 1`). The pending
 * request helpers remain available for `MachineMain` when opened explicitly.
 */
export interface MachineNewSessionRequest {
  machineId: string;
  projectId: string;
  /** Changes on every request, so asking twice for the same project opens the form again. */
  nonce: number;
}

let request: MachineNewSessionRequest | null = null;
const listeners = new Set<() => void>();

function publish() {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Open the clean centered new-session composer pre-targeted to one of the machine's projects. */
export function startMachineSession(machineId: string, projectId: string) {
  if (request) {
    request = null;
    publish();
  }
  startMachineSessionIn(machineId, projectId);
}

/** The request for one machine, if one is waiting. */
export function useMachineNewSession(machineId: string): MachineNewSessionRequest | null {
  const current = useSyncExternalStore(subscribe, () => request, () => request);
  return current?.machineId === machineId ? current : null;
}

/** The form has opened (or was dismissed): the request is spent. */
export function takeMachineNewSession(spent: MachineNewSessionRequest) {
  if (request?.nonce !== spent.nonce) return;
  request = null;
  publish();
}

/** For tests. */
export function resetMachineNewSessionForTests() {
  request = null;
  listeners.clear();
}
