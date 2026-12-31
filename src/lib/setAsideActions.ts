import { dismissArchiveNotice, getArchiveNotices, offerSetAsideUndo } from "@/lib/archiveNotices";
import { bringSessionBack, conversationTitle, getSessions, setSessionAside } from "@/lib/sessions";

/** Put the sessions a row stands for aside, and say so with Undo. */
export async function setAsideWithUndo(ids: readonly string[], until: Date | null): Promise<void> {
  await Promise.all(ids.map((id) => setSessionAside(id, until?.toISOString() ?? null)));
  const session = getSessions().sessions.find((candidate) => candidate.id === ids[0]);
  if (!session) return;
  offerSetAsideUndo({
    sessionId: session.id,
    title: conversationTitle(session) || "Untitled session",
    headline: until ? "Set aside until tomorrow" : "Set aside until it needs you",
    restore: () => bringBack(ids),
  });
}

export async function bringBack(ids: readonly string[]): Promise<void> {
  await Promise.all(ids.map((id) => bringSessionBack(id)));
  for (const notice of getArchiveNotices()) if (notice.headline && ids.includes(notice.sessionId)) dismissArchiveNotice(notice.id);
}
