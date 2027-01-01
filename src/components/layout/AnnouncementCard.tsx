import { openUrl } from "@tauri-apps/plugin-opener";
import { validateExternalWebUrl } from "@/lib/externalUrl";
import { ArrowUpRight, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { StateWord } from "@/components/ui/page";
import { useAccount } from "@/lib/account";
import { announcementOrg, useAnnouncement } from "@/lib/announcements";
import { useDataPrivacy } from "@/lib/dataPrivacy";

/**
 * The sidebar footer's announcement (PRO-241, 01.06 and 13.17): NEW, a title, a line, and Read the changelog. Title and
 * body are plain text, never markup.
 */
export function AnnouncementCard() {
  const { status } = useAccount();
  const privacy = useDataPrivacy();
  const { announcement, dismiss } = useAnnouncement(announcementOrg(status, privacy));
  if (!announcement) return null;
  // The runtime drops any other link already; the card opens only validated https URLs in the browser.
  const link = announcement.link ? validateExternalWebUrl(announcement.link) : null;
  return (
    <section aria-label="Announcement" data-testid="announcement-card" className="tx-notice mx-2 mb-2 shrink-0 rounded-xl px-3 py-2.5 text-body">
      <div className="flex items-start gap-2">
        {announcement.badge && <StateWord tone="working" className="mt-px shrink-0 font-medium">New</StateWord>}
        <h2 className="min-w-0 flex-1 text-body font-medium">{announcement.title}</h2>
        <Button variant="ghost" size="icon-xs" aria-label="Close announcement" className="-mr-1 -mt-0.5 shrink-0" onClick={dismiss}><X /></Button>
      </div>
      <p className="mt-1 text-muted-foreground">{announcement.body}</p>
      {link && (
        <Button size="xs" variant="secondary" className="mt-2" onClick={() => void openUrl(link).catch(console.error)}>
          Read the changelog <ArrowUpRight aria-hidden />
        </Button>
      )}
    </section>
  );
}
