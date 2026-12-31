import { useSyncExternalStore } from "react";

export interface CloudAntigravitySignInTarget {
  orgId: string;
  workspaceId: string;
  name: string;
  /** Invoked once when sign-in succeeds (e.g. so a failed turn can stop the stale agent and retry). */
  onSignedIn?: () => void;
}

let currentTarget: CloudAntigravitySignInTarget | null = null;
const listeners = new Set<() => void>();

function setTarget(next: CloudAntigravitySignInTarget | null) {
  currentTarget = next;
  for (const listener of listeners) listener();
}

export function openCloudAntigravitySignInDialog(target: CloudAntigravitySignInTarget) {
  setTarget(target);
}

export function closeCloudAntigravitySignInDialog() {
  setTarget(null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAntigravitySignInTarget(): CloudAntigravitySignInTarget | null {
  return useSyncExternalStore(
    subscribe,
    () => currentTarget,
    () => null,
  );
}
