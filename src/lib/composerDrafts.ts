/**
 * Per-session stashed drafts and active draft snapshots (PRO-611).
 *
 * Prompt stash durability and cross-session restore semantics adapted from
 * t3code's `promptStashStore.ts` (MIT License).
 *
 * Persists both active per-session draft snapshots (text + pasted snippet chips)
 * and named stashed drafts cleanly across session switches and reloads using
 * `localStorage` with an automatic in-memory fallback when storage is unavailable.
 */
import { useCallback, useSyncExternalStore } from "react";
import type { PastedSnippetChip } from "@/lib/composerChips";

export const COMPOSER_DRAFTS_STORAGE_KEY = "terminalx:composer-drafts:v1";
export const MAX_STASHES_PER_SESSION = 25;
export const MAX_TOTAL_STASHES = 100;

export interface StashedDraft {
  id: string;
  sessionId: string;
  text: string;
  pasteChips: PastedSnippetChip[];
  /** Compact single-line summary shown in the stash menu. */
  label: string;
  createdAt: string;
}

export interface SessionDraftSnapshot {
  sessionId: string;
  text: string;
  pasteChips: PastedSnippetChip[];
  updatedAt: string;
}

export type StashDraftResult =
  | { ok: true; entry: StashedDraft; durable: boolean }
  | { ok: false; reason: "empty" | "full" | "storage-error"; durable: false };

interface PersistedDraftPayload {
  version: 1;
  stashes: Record<string, StashedDraft[]>;
  snapshots: Record<string, SessionDraftSnapshot>;
}

const EMPTY_STASHES: readonly StashedDraft[] = Object.freeze([]);

let stashesBySession = new Map<string, readonly StashedDraft[]>();
let snapshotsBySession = new Map<string, SessionDraftSnapshot>();
let stashIdCounter = 0;
let hydrated = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    /* ignore SecurityError / disabled storage */
  }
  return null;
}

function sanitizePasteChip(raw: unknown): PastedSnippetChip | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.content !== "string") return null;
  const content = r.content;
  const lineCount = typeof r.lineCount === "number" && r.lineCount >= 0 ? r.lineCount : content.split(/\r\n|\r|\n/).length;
  const charCount = typeof r.charCount === "number" && r.charCount >= 0 ? r.charCount : content.length;
  return {
    id: r.id,
    label: typeof r.label === "string" && r.label ? r.label : `Pasted snippet · ${charCount} chars`,
    content,
    charCount,
    lineCount,
    preview: typeof r.preview === "string" ? r.preview : content.slice(0, 320),
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date(0).toISOString(),
  };
}

function sanitizeStashedDraft(raw: unknown, fallbackSessionId: string): StashedDraft | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.text !== "string") return null;
  const sessionId = typeof r.sessionId === "string" && r.sessionId ? r.sessionId : fallbackSessionId;
  const pasteChips = Array.isArray(r.pasteChips)
    ? r.pasteChips.map(sanitizePasteChip).filter((c): c is PastedSnippetChip => c !== null)
    : [];
  if (!r.text.trim() && pasteChips.length === 0) return null;
  return {
    id: r.id,
    sessionId,
    text: r.text,
    pasteChips,
    label: typeof r.label === "string" && r.label ? r.label : deriveStashLabel(r.text, pasteChips),
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date(0).toISOString(),
  };
}

function sanitizeSnapshot(raw: unknown, fallbackSessionId: string): SessionDraftSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.text !== "string") return null;
  const sessionId = typeof r.sessionId === "string" && r.sessionId ? r.sessionId : fallbackSessionId;
  const pasteChips = Array.isArray(r.pasteChips)
    ? r.pasteChips.map(sanitizePasteChip).filter((c): c is PastedSnippetChip => c !== null)
    : [];
  if (!r.text && pasteChips.length === 0) return null;
  return {
    sessionId,
    text: r.text,
    pasteChips,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : new Date(0).toISOString(),
  };
}

export function deriveStashLabel(text: string, pasteChips: readonly PastedSnippetChip[] = []): string {
  const firstLine = text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
  }
  if (pasteChips.length === 1) return pasteChips[0].label;
  if (pasteChips.length > 1) return `${pasteChips.length} pasted snippets`;
  return "Stashed draft";
}

function hydrateIfNeeded(): void {
  if (hydrated) return;
  hydrated = true;
  reloadComposerDraftsFromStorage(false);
}

/** Re-read persisted stashes and draft snapshots from `localStorage`. */
export function reloadComposerDraftsFromStorage(emit = true): void {
  hydrated = true;
  const storage = getLocalStorage();
  const nextStashes = new Map<string, readonly StashedDraft[]>();
  const nextSnapshots = new Map<string, SessionDraftSnapshot>();
  if (storage) {
    try {
      const raw = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedDraftPayload> | null;
        if (parsed && typeof parsed === "object" && parsed.version === 1) {
          if (parsed.stashes && typeof parsed.stashes === "object") {
            for (const [sessionId, list] of Object.entries(parsed.stashes)) {
              if (!Array.isArray(list)) continue;
              const clean = list
                .map((item) => sanitizeStashedDraft(item, sessionId))
                .filter((item): item is StashedDraft => item !== null)
                .slice(0, MAX_STASHES_PER_SESSION);
              if (clean.length > 0) nextStashes.set(sessionId, Object.freeze(clean));
            }
          }
          if (parsed.snapshots && typeof parsed.snapshots === "object") {
            for (const [sessionId, snap] of Object.entries(parsed.snapshots)) {
              const clean = sanitizeSnapshot(snap, sessionId);
              if (clean) nextSnapshots.set(sessionId, clean);
            }
          }
        }
      }
    } catch {
      /* corrupt storage payload: start clean without throwing */
    }
  }
  stashesBySession = nextStashes;
  snapshotsBySession = nextSnapshots;
  if (emit) notify();
}

function persistState(): { written: boolean; durable: boolean } {
  const storage = getLocalStorage();
  if (!storage) return { written: true, durable: false };
  const stashes: Record<string, StashedDraft[]> = {};
  for (const [sessionId, list] of stashesBySession.entries()) {
    if (list.length > 0) stashes[sessionId] = [...list];
  }
  const snapshots: Record<string, SessionDraftSnapshot> = {};
  for (const [sessionId, snap] of snapshotsBySession.entries()) {
    snapshots[sessionId] = snap;
  }
  const payload: PersistedDraftPayload = { version: 1, stashes, snapshots };
  try {
    storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, JSON.stringify(payload));
    return { written: true, durable: true };
  } catch {
    return { written: false, durable: false };
  }
}

function totalStashCount(): number {
  let count = 0;
  for (const list of stashesBySession.values()) count += list.length;
  return count;
}

/** List all stashed drafts for a session, newest first. */
export function listSessionStashes(sessionId: string): readonly StashedDraft[] {
  hydrateIfNeeded();
  return stashesBySession.get(sessionId) ?? EMPTY_STASHES;
}

/** Find one stashed draft by id for a session. */
export function getSessionStash(sessionId: string, stashId: string): StashedDraft | null {
  return listSessionStashes(sessionId).find((entry) => entry.id === stashId) ?? null;
}

/**
 * Stash the current session draft (text + pasted snippet chips).
 * Fails without mutating state if the draft is empty or capacity is reached.
 */
export function stashSessionDraft(
  sessionId: string,
  text: string,
  pasteChips: readonly PastedSnippetChip[] = [],
  options: { id?: string; label?: string; createdAt?: string } = {},
): StashDraftResult {
  hydrateIfNeeded();
  if (!text.trim() && pasteChips.length === 0) {
    return { ok: false, reason: "empty", durable: false };
  }
  const existing = stashesBySession.get(sessionId) ?? EMPTY_STASHES;
  if (existing.length >= MAX_STASHES_PER_SESSION || totalStashCount() >= MAX_TOTAL_STASHES) {
    return { ok: false, reason: "full", durable: false };
  }

  const entry: StashedDraft = {
    id: options.id ?? `stash-${Date.now().toString(36)}-${++stashIdCounter}`,
    sessionId,
    text,
    pasteChips: pasteChips.map((chip) => ({ ...chip })),
    label: options.label?.trim() || deriveStashLabel(text, pasteChips),
    createdAt: options.createdAt ?? new Date().toISOString(),
  };

  const prevList = stashesBySession.get(sessionId);
  const nextList = Object.freeze([entry, ...existing]);
  stashesBySession.set(sessionId, nextList);

  const persisted = persistState();
  if (!persisted.written) {
    if (prevList) stashesBySession.set(sessionId, prevList);
    else stashesBySession.delete(sessionId);
    return { ok: false, reason: "storage-error", durable: false };
  }

  notify();
  return { ok: true, entry, durable: persisted.durable };
}

/**
 * Pop (restore and remove) a stashed draft for `sessionId`.
 * When `stashId` is omitted, pops the most recent stash for that session.
 */
export function popSessionStash(sessionId: string, stashId?: string): StashedDraft | null {
  hydrateIfNeeded();
  const existing = stashesBySession.get(sessionId);
  if (!existing || existing.length === 0) return null;
  const target = stashId ? existing.find((entry) => entry.id === stashId) : existing[0];
  if (!target) return null;
  const remaining = existing.filter((entry) => entry.id !== target.id);
  if (remaining.length > 0) stashesBySession.set(sessionId, Object.freeze(remaining));
  else stashesBySession.delete(sessionId);
  persistState();
  notify();
  return target;
}

/** Delete a single stashed draft for a session without restoring it. */
export function deleteSessionStash(sessionId: string, stashId: string): boolean {
  hydrateIfNeeded();
  const existing = stashesBySession.get(sessionId);
  if (!existing || !existing.some((entry) => entry.id === stashId)) return false;
  const remaining = existing.filter((entry) => entry.id !== stashId);
  if (remaining.length > 0) stashesBySession.set(sessionId, Object.freeze(remaining));
  else stashesBySession.delete(sessionId);
  persistState();
  notify();
  return true;
}

/** Clear all stashed drafts belonging to a session. */
export function clearSessionStashes(sessionId: string): void {
  hydrateIfNeeded();
  if (!stashesBySession.has(sessionId)) return;
  stashesBySession.delete(sessionId);
  persistState();
  notify();
}

/** Save the active draft (text + paste chips) for a session so it survives switches & reloads. */
export function saveSessionDraftSnapshot(
  sessionId: string,
  text: string,
  pasteChips: readonly PastedSnippetChip[] = [],
): boolean {
  hydrateIfNeeded();
  if (!text && pasteChips.length === 0) {
    if (!snapshotsBySession.has(sessionId)) return true;
    snapshotsBySession.delete(sessionId);
    const { written } = persistState();
    notify();
    return written;
  }
  const existing = snapshotsBySession.get(sessionId);
  if (
    existing &&
    existing.text === text &&
    existing.pasteChips.length === pasteChips.length &&
    existing.pasteChips.every((c, idx) => c.id === pasteChips[idx]?.id && c.content === pasteChips[idx]?.content)
  ) {
    return true;
  }
  snapshotsBySession.set(sessionId, {
    sessionId,
    text,
    pasteChips: pasteChips.map((chip) => ({ ...chip })),
    updatedAt: new Date().toISOString(),
  });
  const { written } = persistState();
  notify();
  return written;
}

/** Read the persisted active draft snapshot for a session, or null when none exists. */
export function loadSessionDraftSnapshot(sessionId: string): SessionDraftSnapshot | null {
  hydrateIfNeeded();
  return snapshotsBySession.get(sessionId) ?? null;
}

/** Remove the persisted active draft snapshot for a session. */
export function clearSessionDraftSnapshot(sessionId: string): void {
  hydrateIfNeeded();
  if (!snapshotsBySession.has(sessionId)) return;
  snapshotsBySession.delete(sessionId);
  persistState();
  notify();
}

export function subscribeComposerDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook subscribing to stashed drafts for a single session. */
export function useSessionStashes(sessionId: string): readonly StashedDraft[] {
  const getSnapshot = useCallback(() => listSessionStashes(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeComposerDrafts, getSnapshot, () => EMPTY_STASHES);
}

/** React hook subscribing to the persisted active draft snapshot for a session. */
export function useSessionDraftSnapshot(sessionId: string): SessionDraftSnapshot | null {
  const getSnapshot = useCallback(() => loadSessionDraftSnapshot(sessionId), [sessionId]);
  return useSyncExternalStore(subscribeComposerDrafts, getSnapshot, () => null);
}

/** Reset module state (and optionally `localStorage`) between unit tests. */
export function resetComposerDraftsForTest(clearStorage = true): void {
  stashesBySession = new Map();
  snapshotsBySession = new Map();
  stashIdCounter = 0;
  hydrated = true;
  if (clearStorage) {
    try {
      getLocalStorage()?.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
  notify();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== COMPOSER_DRAFTS_STORAGE_KEY && event.key !== null) return;
    reloadComposerDraftsFromStorage(true);
  });
}
