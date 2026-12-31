import { useSyncExternalStore } from "react";
import { retireAutomationTargetScope } from "./CloudAutomationScope";

export interface SchedulesTarget {
  /** Told once the dialog is closed, and only if something was changed in it, so that a list behind it can read again. */
  onChanged?: () => void;
  orgId: string;
  workspaceId: string;
  name: string;
}

let schedulesTarget: SchedulesTarget | null = null;
const schedulesListeners = new Set<() => void>();
const subscribeSchedules = (listener: () => void) => {
  schedulesListeners.add(listener);
  return () => {
    schedulesListeners.delete(listener);
  };
};

export function openSchedulesDialog(target: SchedulesTarget | null) {
  if (schedulesTarget?.orgId !== target?.orgId || schedulesTarget?.workspaceId !== target?.workspaceId) {
    retireAutomationTargetScope();
  }
  // A reused A object after batched A -> B -> A still needs a new store snapshot.
  schedulesTarget = target ? { ...target } : null;
  for (const listener of [...schedulesListeners]) listener();
}

export function useSchedulesTarget(): SchedulesTarget | null {
  return useSyncExternalStore(
    subscribeSchedules,
    () => schedulesTarget,
    () => null,
  );
}
