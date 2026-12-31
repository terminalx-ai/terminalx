import { useState } from "react";
import { Archive, ArchiveRestore, Moon, Undo2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage } from "@/lib/api";
import { dismissArchiveNotice, restoreArchived, useArchiveNotices, type ArchiveNotice } from "@/lib/archiveNotices";
import { useSessionStore } from "@/lib/sessions";

/**
 * "Archived <title>" with Restore (PRO-386, screen 02.23), bottom right with
 * the other toasts. Mounted once by each window's shell.
 */
export function ArchiveNotices() {
  const notices = useArchiveNotices();
  if (!notices.length) return null;
  return (
    <>
      {notices.map((notice) => <ArchiveNoticeCard key={notice.id} notice={notice} />)}
    </>
  );
}

function ArchiveNoticeCard({ notice }: { notice: ArchiveNotice }) {
  const session = useSessionStore().sessions.find((candidate) => candidate.id === notice.sessionId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Brought back some other way, or deleted: there is nothing left to restore.
  if (!notice.restore && (!session || (!session.archived && !busy))) return null;
  const restore = () => {
    setBusy(true);
    setError(null);
    void restoreArchived(notice).catch((cause: unknown) => setError(errorMessage(cause))).finally(() => setBusy(false));
  };
  return (
    <CornerNotice
      data-testid="archive-notice"
      icon={notice.headline ? Moon : Archive}
      title={notice.headline ?? `Archived ${notice.title}`}
      error={error && `Couldn't ${notice.headline ? "bring it back" : "restore it"}: ${error}`}
      busy={busy}
      onDismiss={() => dismissArchiveNotice(notice.id)}
      actions={
        <Button size="sm" variant="secondary" disabled={busy} aria-busy={busy || undefined} onClick={restore}>
          {busy ? <ProcessingMark size="icon" tone="current" decorative /> : notice.headline ? <Undo2 aria-hidden /> : <ArchiveRestore aria-hidden />}{notice.headline ? "Undo" : "Restore"}
        </Button>
      }
    >
      {notice.headline && <span className="block truncate">{notice.title}</span>}
      {notice.project && <span className="block truncate">{notice.project}{notice.workspaceRemoved ? " · worktree removed, chats kept" : ""}</span>}
    </CornerNotice>
  );
}
