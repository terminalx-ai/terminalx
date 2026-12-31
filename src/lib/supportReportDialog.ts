import { useSyncExternalStore } from "react";

export const SUPPORT_REPORT_OPEN_EVENT = "terminalx-open-support-report";

let openCount = 0;
let pendingOpen = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function openSupportReport() {
  openCount += 1;
  pendingOpen = true;
  for (const listener of [...listeners]) listener();
  window.dispatchEvent(new Event(SUPPORT_REPORT_OPEN_EVENT));
}

export function consumePendingSupportReportOpen(): boolean {
  if (!pendingOpen) return false;
  pendingOpen = false;
  return true;
}

export function useSupportReportRequested(): boolean {
  return useSyncExternalStore(subscribe, () => openCount > 0, () => false);
}
