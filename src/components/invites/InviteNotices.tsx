import { useEffect } from "react";
import { CheckCircle2, Clock, UserPlus } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { useAccount } from "@/lib/account";
import { dismissJoined, dismissKept, dismissNoticed, openInvite, useInvites } from "@/lib/myInvites";
import { organizationSwitchTargets, switchOrganization } from "@/lib/organizationVisibility";
import { useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";

/** How long "kept for later" stays before it goes by itself. */
export const KEPT_NOTICE_MS = 8000;

const dayMonth = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** A new invitation (opens its card on a click), "<org> invitation kept for later" (12.20) and "You joined <org>" (01.08). */
export function InviteNotices() {
  const { kept, joined, noticed, invites, open } = useInvites();
  const invitation = noticed && !open ? invites.find((invite) => invite.id === noticed) : undefined;
  const { status } = useAccount();
  const switching = useOrganizationSwitchingEnabled();

  useEffect(() => {
    if (!kept) return;
    const timer = window.setTimeout(dismissKept, KEPT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [kept]);

  // The joined organization shows once the roles are read again; only then can it be switched to.
  const canSwitch = Boolean(joined && switching && organizationSwitchTargets(status).some((target) => target.id === joined.organizationId));

  return (
    <>
      {invitation && (
        <CornerNotice
          label={`Invitation to ${invitation.organizationName}`}
          icon={UserPlus}
          tone="attention"
          title={`You have an invitation from ${invitation.organizationName}`}
          onDismiss={dismissNoticed}
          actions={<Button size="sm" variant="secondary" onClick={() => openInvite(invitation.id)}>Open</Button>}
        >
          {invitation.invitedBy && `${invitation.invitedBy} invited you to join.`}
        </CornerNotice>
      )}
      {kept && (
        <CornerNotice label="Invitation kept for later" icon={Clock} title={`${kept.organizationName} invitation kept for later`} onDismiss={dismissKept}>
          It waits in Settings → Organizations until {dayMonth(kept.expiresAt)}.
        </CornerNotice>
      )}
      {joined && (
        <CornerNotice
          label={`You joined ${joined.organizationName}`}
          icon={CheckCircle2}
          tone="done"
          title={`You joined ${joined.organizationName}`}
          onDismiss={dismissJoined}
          actions={canSwitch && <Button size="sm" variant="secondary" onClick={() => { switchOrganization(joined.organizationId); dismissJoined(); }}>Switch to {joined.organizationName}</Button>}
        >
          Switch to it to see your team’s sessions and start one in the cloud.
        </CornerNotice>
      )}
    </>
  );
}
