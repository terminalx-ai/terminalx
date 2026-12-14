import { useSyncExternalStore } from "react";
import type { AutomationInput } from "@/types/automations";

export const AUTOMATION_DRAFTS_STORAGE_KEY = "terminalx.automationDrafts.v1";

export interface AutomationDraft {
  id: string;
  title: string;
  updatedAt: string;
  input: AutomationInput;
}

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined = undefined;
let cachedDrafts: AutomationDraft[] = [];

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function parseDrafts(raw: string | null): AutomationDraft[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is AutomationDraft =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as AutomationDraft).id === "string" &&
          typeof (item as AutomationDraft).title === "string" &&
          typeof (item as AutomationDraft).updatedAt === "string" &&
          typeof (item as AutomationDraft).input === "object" &&
          (item as AutomationDraft).input !== null,
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    return [];
  }
}

function readSnapshot(): AutomationDraft[] {
  const storage = getStorage();
  if (!storage) return cachedDrafts;
  let raw: string | null = null;
  try {
    raw = storage.getItem(AUTOMATION_DRAFTS_STORAGE_KEY);
  } catch {
    return cachedDrafts;
  }
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedDrafts = parseDrafts(raw);
  }
  return cachedDrafts;
}

function writeDrafts(next: AutomationDraft[]): void {
  const sorted = [...next].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const serialized = JSON.stringify(sorted);
  cachedDrafts = sorted;
  cachedRaw = serialized;
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(AUTOMATION_DRAFTS_STORAGE_KEY, serialized);
    } catch {
      /* ignore quota / storage errors */
    }
  }
  for (const listener of listeners) listener();
}

function makeDraftId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `draft-${crypto.randomUUID()}`;
  }
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function loadAutomationDrafts(): AutomationDraft[] {
  return readSnapshot();
}

export function saveAutomationDraft(input: AutomationInput, existingId?: string | null): AutomationDraft {
  const current = readSnapshot();
  const title = input.name.trim() || "Untitled draft";
  const now = new Date().toISOString();
  const id = existingId && current.some((entry) => entry.id === existingId) ? existingId : existingId || makeDraftId();
  const draft: AutomationDraft = {
    id,
    title,
    updatedAt: now,
    input: { ...input },
  };
  const next = [draft, ...current.filter((entry) => entry.id !== id)];
  writeDrafts(next);
  return draft;
}

export function deleteAutomationDraft(id: string): void {
  const current = readSnapshot();
  if (!current.some((entry) => entry.id === id)) return;
  writeDrafts(current.filter((entry) => entry.id !== id));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === AUTOMATION_DRAFTS_STORAGE_KEY) {
      cachedRaw = undefined;
      listener();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useAutomationDrafts(): AutomationDraft[] {
  return useSyncExternalStore(subscribe, readSnapshot, () => []);
}
