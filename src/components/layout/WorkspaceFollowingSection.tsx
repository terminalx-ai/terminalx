import { Eye } from "@/icons";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { openCloudWorkspaceChat } from "@/lib/cloudDashboard";
import { useSessionStore } from "@/lib/sessions";
import { useAccount } from "@/lib/account";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { phase2Ready } from "@/lib/phase2Readiness";
import { PresenceFaces } from "@/components/dashboard/TeamOverview";
import { cn } from "@/lib/cn";
import { yieldsToRowActions } from "./RowActions";
import { useCloudPresence } from "@/lib/cloudPresence";

/** Following is read from the same authorized live catalog as the rows, never a grant. */
export function WorkspaceFollowingSection({ orgId }: { orgId: string }) {
  const { status } = useAccount();
  const privacy = useDataPrivacy();
  const catalog = useCloudCatalog();
  const store = useSessionStore();
  const org = catalog.orgs[orgId];
  if (privacy.enabled || !phase2Ready(status, orgId, "followReassign") || org?.source !== "live" || org.error) return null;
  const rows = org.workspaces.filter((item) => item.following === true && item.workspace.state !== "destroyed" && !item.workspace.deletedAt && !item.workspace.archivedAt);
  if (!rows.length) return null;
  return <section aria-label="Following" className="mb-2">
    <h3 className="flex h-7 items-center gap-1.5 pl-2.5 pr-2 text-body font-medium text-faint"><Eye className="size-3" />Following <span className="ml-auto tabular-nums">{rows.length}</span></h3>
    <ul>{rows.map((item) => {
      const key = `cloud:${orgId}:${item.workspace.id}`;
      const selected = store.selectedCloudWorkspace === key || (store.selectedSessionId?.startsWith(`${key}:`) ?? false);
      return <li key={item.workspace.id} data-row-selected={selected ? "true" : undefined} className={cn("flex h-8 min-w-0 items-center gap-1 rounded-lg pl-2.5 pr-1 transition-colors duration-150", selected ? "bg-selected text-foreground" : "hover:bg-surface-hover")}>
        <button
          type="button"
          data-row-trigger
          aria-current={selected ? "true" : undefined}
          className={cn("flex h-full min-w-0 flex-1 items-center rounded-md text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50", selected ? "text-foreground" : "text-foreground/90")}
          onClick={(event) => {
            if (event.detail > 0) event.currentTarget.blur();
            openCloudWorkspaceChat(key);
          }}
        >
          <span className="min-w-0 flex-1 truncate">{item.workspace.name}</span>
        </button>
        <PresenceFaces orgId={orgId} workspaceId={item.workspace.id} othersOnly compact quiet />
      </li>;
    })}</ul>
  </section>;
}
export function OrganizationPresenceCount({ orgId, quiet = false }: { orgId: string; quiet?: boolean }) {
  const presence = useCloudPresence(orgId);
  const count = new Set(presence.activeMembers.map((person) => person.userId)).size;
  if (quiet && presence.state !== "live") return null;
  const label = presence.state === "live" ? `cloud · ${count} online` : presence.state === "loading" ? "Presence loading…" : presence.state === "stale" ? "Presence stale" : "Presence unavailable";
  return <span className={cn("max-w-14 shrink-0 truncate text-support text-faint", quiet && yieldsToRowActions)} aria-label={label} title={label}>{presence.state === "live" ? <><span className="sr-only">cloud · </span>{count} online</> : "—"}</span>;
}
