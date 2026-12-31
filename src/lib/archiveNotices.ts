import { useSyncExternalStore } from "react";
import { archiveSession, conversationTitle, getSessions } from "@/lib/sessions";
import { PausableTimerMap } from "@/lib/toastHover";
import type { SessionEntry } from "@/types/session";

/**
 * Feedback for archiving a session (PRO-386, screen 02.23): the row leaves
 * the list, and a toast says which one went and offers Restore. Before it
 * the row disappeared without a word, and nothing put it back but finding
 * Show archived.
 */
export interface ArchiveNotice {
  id: string;
  sessionId: string;
  /** The session's title as it was archived. */
  title: string;
  /** The project it is under, named on the toast's second line. */
  project: string | null;
  /** Its workspace was removed: the conversations are kept, the checkout is not. */
  workspaceRemoved: boolean;
  /** Optional custom restore handler (e.g. Cloud VM session unarchive). */
  restore?: () => Promise<void>;
  /** Said instead of "Archived <title>", for a session that was set aside; its title is then the second line. */
  headline?: string;
}

/** How long Restore is offered. The project's Archived fold has the session after that. */
export const ARCHIVE_UNDO_MS = 12_000;

let notices: ArchiveNotice[] = [];
let next = 0;
const timers = new PausableTimerMap<string>();
const listeners = new Set<() => void>();

function set(list: ArchiveNotice[]) {
  notices = list;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useArchiveNotices(): ArchiveNotice[] {
  return useSyncExternalStore(subscribe, () => notices, () => notices);
}

export function getArchiveNotices(): ArchiveNotice[] {
  return notices;
}

function clearTimer(id: string) {
  timers.clear(id);
}

/** Say that this session was archived, with Restore. A newer archive of the same session takes the older one's place. */
export function offerArchiveUndo(session: SessionEntry): string {
  const id = `archive-${++next}`;
  for (const old of notices.filter((notice) => notice.sessionId === session.id)) clearTimer(old.id);
  const project = getSessions().projects.find((candidate) => candidate.path === session.projectPath)?.name ?? null;
  const notice: ArchiveNotice = { id, sessionId: session.id, title: conversationTitle(session) || "Untitled session", project, workspaceRemoved: !!session.worktreeRemoved };
  set([...notices.filter((candidate) => candidate.sessionId !== session.id), notice]);
  timers.schedule(id, ARCHIVE_UNDO_MS, () => dismissArchiveNotice(id));
  return id;
}

/** Keep a notice up until it is dismissed: its Restore is under way, and a failure must stay to be read. */
export function holdArchiveNotice(id: string) {
  clearTimer(id);
}

export function dismissArchiveNotice(id: string) {
  clearTimer(id);
  if (!notices.some((notice) => notice.id === id)) return;
  set(notices.filter((notice) => notice.id !== id));
}

/** Archive a session the reader chose to archive, and say so with Restore. Rejects as `archiveSession` does. */
export async function archiveWithUndo(sessionId: string): Promise<void> {
  await archiveSession(sessionId, true);
  const session = getSessions().sessions.find((candidate) => candidate.id === sessionId);
  if (session) offerArchiveUndo(session);
}

/** Offer Restore undo toast for any archived session (e.g. Cloud VM session). */
export function offerCustomArchiveUndo(input: {
  sessionId: string;
  title: string;
  project?: string | null;
  restore: () => Promise<void>;
  headline?: string;
}): string {
  const id = `archive-${++next}`;
  for (const old of notices.filter((notice) => notice.sessionId === input.sessionId)) clearTimer(old.id);
  const notice: ArchiveNotice = {
    id,
    sessionId: input.sessionId,
    title: input.title || "Untitled session",
    project: input.project ?? null,
    workspaceRemoved: false,
    restore: input.restore,
    ...(input.headline ? { headline: input.headline } : {}),
  };
  set([...notices.filter((candidate) => candidate.sessionId !== input.sessionId), notice]);
  timers.schedule(id, ARCHIVE_UNDO_MS, () => dismissArchiveNotice(id));
  return id;
}

/** Say that a session was set aside, with Undo. */
export function offerSetAsideUndo(input: { sessionId: string; title: string; headline: string; restore: () => Promise<void> }): string {
  return offerCustomArchiveUndo(input);
}

/** Restore: the session comes back to the list, and the notice goes. */
export async function restoreArchived(notice: ArchiveNotice): Promise<void> {
  holdArchiveNotice(notice.id);
  if (notice.restore) await notice.restore();
  else await archiveSession(notice.sessionId, false);
  dismissArchiveNotice(notice.id);
}
