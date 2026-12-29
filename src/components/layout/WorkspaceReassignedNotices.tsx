import { CheckCircle2, Cloud } from "@/icons";
import { useReassignedNotices, dismissReassignedNotice } from "@/lib/desktopInbox";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { usePeople } from "@/lib/cloudPeople";
import { selectCloudWorkspace } from "@/lib/sessions";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { dismissWorkspaceReassignReceipt, useWorkspaceReassignReceipt } from "@/lib/workspaceFollowing";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";

export function WorkspaceReassignedNotices() {
  const notices = useReassignedNotices();
  const catalog = useCloudCatalog();
  const name = usePeople(false);
  const privacy = useDataPrivacy();
  const receipt = useWorkspaceReassignReceipt();
  if (privacy.enabled) return null;
  const visibleWorkspace = (orgId: string, workspaceId: string) => {
    const org = catalog.orgs[orgId];
    return org?.source === "live" && !org.error
      ? org.workspaces.find(({ workspace }) => workspace.id === workspaceId && workspace.state !== "destroyed" && !workspace.deletedAt)?.workspace
      : undefined;
  };
  const visible = notices.filter((notice) => catalog.viewerUserId
    && visibleWorkspace(notice.organizationId, notice.workspaceId)?.createdBy === catalog.viewerUserId);
  const sentWorkspace = receipt && visibleWorkspace(receipt.orgId, receipt.workspaceId);
  if (!receipt && visible.length === 0) return null;
  return <>
    {receipt && (
      <CornerNotice
        icon={CheckCircle2}
        tone="done"
        title={receipt.reassigned
          ? sentWorkspace ? `Reassigned ${sentWorkspace.name} to ${receipt.targetName}` : "VM reassigned"
          : "The server confirmed the earlier reassignment."}
        onDismiss={dismissWorkspaceReassignReceipt}
        dismissLabel="Dismiss reassignment confirmation"
      />
    )}
    {visible.map((notice) => (
      <CornerNotice
        key={notice.id}
        icon={Cloud}
        tone="attention"
        title={`${name(notice.actorId)} reassigned to you ${notice.name}`}
        onDismiss={() => dismissReassignedNotice(notice.id)}
        dismissLabel="Dismiss reassignment"
        actions={<Button variant="secondary" size="sm" onClick={() => selectCloudWorkspace(`cloud:${notice.organizationId}:${notice.workspaceId}`)}>Open VM</Button>}
      >
        {notice.note && <span className="whitespace-pre-wrap">{notice.note}</span>}
      </CornerNotice>
    ))}
  </>;
}
