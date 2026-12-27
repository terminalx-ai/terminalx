import { AlertTriangle } from "@/icons";
import { memoryNoticeText, storageNotice, useCloudResources } from "@/lib/cloudResources";
import { Band } from "@/components/ui/Band";

/**
 * Says when the machine under a connected cloud workspace is running out of
 * disk, or of memory while an agent turn runs (PRO-33), where the session or
 * the workspace is shown. It reads over the connection already held and
 * shows nothing for a workspace that is not connected, so looking at a
 * stopped workspace never wakes it. `turn`: an agent turn is running here.
 */
export function CloudResourceNotice({ workspaceKey, turn = false, manage = false }: { workspaceKey: string | null; turn?: boolean; /** This person has a terminal in the workspace to act with. */ manage?: boolean }) {
  const { resources, memoryWarning } = useCloudResources(workspaceKey, turn);
  const storage = storageNotice(resources?.storage ?? null, manage);
  const memory = memoryWarning && resources?.memory ? memoryNoticeText(resources.memory, manage) : null;
  if (!storage && !memory) return null;
  return (
    <>
      {storage && <Band data-testid="cloud-storage-notice" data-level={storage.level} role={storage.level === "full" ? "alert" : "status"} icon={AlertTriangle} tone={storage.level === "full" ? "failed" : "attention"} title={storage.text} />}
      {memory && <Band data-testid="cloud-memory-notice" data-level="low" icon={AlertTriangle} tone="attention" title={memory} />}
    </>
  );
}
