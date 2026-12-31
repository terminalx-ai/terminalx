import { useSyncExternalStore } from "react";

export interface NewCloudWorkspaceDialogState {
  open: boolean;
  organizationId: string | null;
}

let dialogState: NewCloudWorkspaceDialogState = { open: false, organizationId: null };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getSnapshot = () => dialogState;
const serverSnapshot: NewCloudWorkspaceDialogState = { open: false, organizationId: null };
const getServerSnapshot = () => serverSnapshot;

/**
 * Open (or close) the full new-workspace form: several repositories with
 * their base branches, the provider, and who can see it. A project's `+` is
 * the quicker way to one more session; this is the explicit, priced step.
 */
export function openNewCloudWorkspace(next = true, options?: { organizationId?: string | null }) {
  const organizationId = next ? (options?.organizationId?.trim() || null) : null;
  dialogState = { open: next, organizationId };
  for (const listener of [...listeners]) listener();
}

export function useNewCloudWorkspaceDialog(): NewCloudWorkspaceDialogState {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
