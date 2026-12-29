import { Trash2 } from "@/icons";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { dismissCloudNotice, useCloudCatalog } from "@/lib/cloudCatalog";
import { purgeNoticeBody, purgeNoticeTitle } from "@/lib/cloudLifecycle";
import { useDataPrivacy } from "@/lib/dataPrivacy";

/**
 * What this computer dropped of cloud workspaces deleted elsewhere (unsent
 * messages, unsaved edits), shown in the window's regular bottom-right
 * notification deck and dismissed by hand.
 */
export function CloudPurgeNotices() {
  const { notices } = useCloudCatalog();
  const privacy = useDataPrivacy();
  if (privacy.enabled || !notices.length) return null;
  return (
    <>
      {notices.map((notice) => (
        <CornerNotice key={notice.workspaceId} data-testid="cloud-tombstone-notice" icon={Trash2} title={purgeNoticeTitle(notice)} onDismiss={() => dismissCloudNotice(notice)}>
          {purgeNoticeBody(notice)}
        </CornerNotice>
      ))}
    </>
  );
}
