import { useSyncExternalStore } from "react";

/** The workspace whose share dialog is open, wherever it was opened from (sidebar row or session header). */
export interface ShareTarget {
  orgId: string;
  workspaceId: string;
  name: string;
  webUrl?: string | null;
  /** From the workspace list: whether it is still private, who created it, and whether this person manages its shares. */
  accessMode?: "private" | "organization";
  createdBy?: string | null;
  canManage?: boolean;
}

let shareTarget: ShareTarget | null = null;
const shareListeners = new Set<() => void>();
const subscribeShare = (listener: () => void) => {
  shareListeners.add(listener);
  return () => {
    shareListeners.delete(listener);
  };
};

export function openShareDialog(target: ShareTarget | null) {
  shareTarget = target;
  for (const listener of [...shareListeners]) listener();
}

export function useShareTarget(): ShareTarget | null {
  return useSyncExternalStore(
    subscribeShare,
    () => shareTarget,
    () => null,
  );
}
