import { Trash2, X } from "@/icons";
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
      {notices.map((notice) => {
        const id = `cloud-purge-${notice.workspaceId}`;
        return (
          <aside
            key={notice.workspaceId}
            role="status"
            aria-labelledby={`${id}-title`}
            aria-describedby={`${id}-body`}
            data-testid="cloud-tombstone-notice"
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              dismissCloudNotice(notice);
            }}
            className="pointer-events-auto flex items-start gap-2.5 rounded-xl bg-popover p-3 text-sm text-card-foreground shadow-surface hairline animate-fade-in"
          >
            <Trash2 aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div id={`${id}-title`} className="break-words font-medium">
                {purgeNoticeTitle(notice)}
              </div>
              <div id={`${id}-body`} className="mt-0.5 break-words text-xs leading-relaxed text-muted-foreground">
                {purgeNoticeBody(notice)}
              </div>
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => dismissCloudNotice(notice)}
              className="rounded-sm p-0.5 text-faint outline-none hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X className="size-3.5" />
            </button>
          </aside>
        );
      })}
    </>
  );
}
