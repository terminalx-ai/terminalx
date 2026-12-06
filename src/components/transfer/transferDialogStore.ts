import { createElement, lazy, Suspense, useSyncExternalStore } from "react";
import type { TransferSource } from "@/lib/projectTransfer";

/** Source passed when opening the Transfer dialog from any project or session menu. */
export type TransferDialogSource = TransferSource;

interface TransferDialogState {
  source: TransferDialogSource | null;
}

let state: TransferDialogState = { source: null };
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): TransferDialogState {
  return state;
}

function setState(next: TransferDialogState) {
  state = next;
  for (const listener of [...listeners]) {
    listener();
  }
}

/** Open the global "Transfer to another machine" dialog for any local, machine, or cloud source. */
export function openTransferDialog(source: TransferDialogSource): void {
  setState({ source });
}

/** Close the global "Transfer to another machine" dialog. */
export function closeTransferDialog(): void {
  if (state.source === null) return;
  setState({ source: null });
}

/** Subscribe to the current transfer dialog state. */
export function useTransferDialog(): TransferDialogState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Reset the store between unit tests. */
export function resetTransferDialogForTests(): void {
  setState({ source: null });
}

const LazyTransferProjectDialog = lazy(() =>
  import("./TransferProjectDialog").then((mod) => ({ default: mod.TransferProjectDialog })),
);

/**
 * Mounted once in `App.tsx` so any project or session menu anywhere in the workbench
 * can open the transfer dialog with a single `openTransferDialog(source)` call.
 */
export function TransferProjectDialogHost() {
  const { source } = useTransferDialog();
  if (!source) return null;
  return createElement(
    Suspense,
    { fallback: null },
    createElement(LazyTransferProjectDialog, {
      source,
      onClose: closeTransferDialog,
    }),
  );
}
