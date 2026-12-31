import { findCloudWorkspace, getCloudCatalog, refreshCloudCatalog } from "@/lib/cloudCatalog";
import { stopping } from "@/lib/cloudLifecycle";
import { cloudAsleep } from "@/lib/sessionBackend";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";

/**
 * Whether a cloud workspace runs, for a message that must not start it. The server resumes a stopped workspace for any
 * message, so this must not go by what the list said a while ago:
 *
 * - connected to it: it is running;
 * - otherwise the list is read again now. "stopped" is also one on its way down (a stop still running). "unknown": the
 *   list could not be read, so it may be stopped. "missing": the list has no such workspace.
 */
export async function cloudRunning(orgId: string, workspaceId: string, state: WorkspaceConnectionState): Promise<"running" | "stopped" | "unknown" | "missing"> {
  if (state.state === "connected") return "running";
  const asked = Date.now();
  await refreshCloudCatalog(orgId).catch(() => undefined);
  const catalog = getCloudCatalog();
  const org = catalog.orgs[orgId];
  const fresh = !!org && org.source === "live" && org.error === null && (org.fetchedAt ?? 0) >= asked;
  const item = findCloudWorkspace(catalog, orgId, workspaceId);
  if (!item) return "missing";
  if (!fresh) return "unknown";
  return cloudAsleep(state, item.workspace.state) || stopping(item) || item.workspace.state !== "ready" ? "stopped" : "running";
}
