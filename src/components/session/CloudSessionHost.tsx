import { SurfaceState } from "@/components/ui/SurfaceState";
import { useAccount } from "@/lib/account";
import { useCloudSession } from "@/lib/cloudSession";
import { isMultiOrg } from "@/lib/multiOrg";
import { selectSession } from "@/lib/sessions";
import { parseCloudWorkspaceKey } from "@/types/target";
import { SessionView } from "./SessionView";

/**
 * A selected cloud session (`cloud:<orgId>:<workspaceId>:<sessionId>`) in the
 * same SessionView as a local one. Mounting it never wakes the workspace.
 */
export function CloudSessionHost({ sessionKey, sidebarOpen, onToggleSidebar }: { sessionKey: string; sidebarOpen: boolean; onToggleSidebar: () => void }) {
  const cloud = useCloudSession(sessionKey);
  const { status } = useAccount();
  const orgId = parseCloudWorkspaceKey(sessionKey)?.orgId ?? null;
  // Every organization live (CS-18): the user left this session's
  // organization, so nothing of it is connected or shown any more.
  const left = !!orgId && isMultiOrg(status) && !(status.organizations ?? []).some((org) => org.id === orgId) && status.identity?.organizationId !== orgId;
  if (left) {
    return (
      <div className="grid flex-1 place-items-center" data-testid="cloud-session-no-access">
        <SurfaceState status="no-access" title="You no longer have access to this organization." description="Ask one of its admins to invite you again. Nothing in it was changed." action={{ label: "Back", onAction: () => selectSession(null) }} />
      </div>
    );
  }
  if (!cloud) {
    return <div className="grid flex-1 place-items-center">
      <SurfaceState status="empty" title="This cloud session link is not valid." description="It may have been cut short when it was copied." action={{ label: "Back", onAction: () => selectSession(null) }} />
    </div>;
  }
  return <SessionView session={cloud.session} cloud={cloud} sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar} />;
}
