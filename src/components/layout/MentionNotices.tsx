import { AtSign } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { dismissMentionNotice, openMention, readMention, useMentionNotices } from "@/lib/mentionNotices";

/** The newest few; older ones wait under the @ on their session rows. */
const SHOWN = 3;

/**
 * "Aisha Khan mentioned you" (PRO-141, design 13.03): the workspace and the
 * message, quoted from this device's own transcript when it has it, with Open
 * and Mark as read. Stays until one is pressed or it is dismissed.
 */
export function MentionNotices() {
  const notices = useMentionNotices();
  const privacy = useDataPrivacy();
  if (privacy.enabled || !notices.length) return null;
  return <>
    {notices.slice(-SHOWN).map((notice) => (
      <CornerNotice
        key={notice.id}
        data-testid="mention-notice"
        icon={AtSign}
        tone="attention"
        title={`${notice.actorName} mentioned you`}
        onDismiss={() => dismissMentionNotice(notice.id)}
        dismissLabel="Dismiss mention"
        actions={<>
          <Button size="sm" variant="secondary" onClick={() => openMention(notice)}>Open</Button>
          <Button size="sm" variant="ghost" onClick={() => readMention(notice)}>Mark as read</Button>
        </>}
      >
        <span className="line-clamp-2" data-testid="mention-notice-body">
          {notice.workspaceName}
          {notice.quote && <> · <span className="text-foreground/80">“{notice.quote}”</span></>}
        </span>
      </CornerNotice>
    ))}
  </>;
}
