import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { EXTERNAL_MCP_CHANGED, externalMcp, type ExternalMcpStatusView } from "@/lib/externalMcp";

/** How outside apps stand, read once for everything on screen that shows it and again when Rust says it changed. */
let status: ExternalMcpStatusView | null = null;
let reading: Promise<void> | null = null;
let again = false;
let users = 0;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

export function setExternalMcpStatus(next: ExternalMcpStatusView | null) {
  status = next;
  for (const listener of listeners) listener();
}

/** Two changes close together are read as one, and the later one is never missed. */
export function refreshExternalMcpStatus(): Promise<void> {
  if (reading) {
    again = true;
    return reading;
  }
  reading = (async () => {
    do {
      again = false;
      try {
        setExternalMcpStatus(await externalMcp.status());
      } catch (error) {
        console.error("read how outside apps stand", error);
      }
    } while (again);
  })().finally(() => { reading = null; });
  return reading;
}

function follow(): () => void {
  users++;
  if (users === 1) {
    let live = true;
    const listening = listen(EXTERNAL_MCP_CHANGED, () => { void refreshExternalMcpStatus(); });
    listening.catch(() => {});
    const focused = () => { void refreshExternalMcpStatus(); };
    window.addEventListener("focus", focused);
    void refreshExternalMcpStatus();
    stop = () => {
      if (!live) return;
      live = false;
      window.removeEventListener("focus", focused);
      void listening.then((unlisten) => unlisten(), () => {});
    };
  }
  return () => {
    users--;
    if (users === 0) { stop?.(); stop = null; }
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const current = () => status;
const none = () => null;

export function useExternalMcpStatus(): ExternalMcpStatusView | null {
  useEffect(follow, []);
  return useSyncExternalStore(subscribe, current, none);
}
