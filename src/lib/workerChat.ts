import { getCloudDashboard, openCloudSession } from "@/lib/cloudDashboard";
import { showError } from "@/lib/errorToasts";
import { getMachineDashboard, openMachineSession } from "@/lib/machineDashboard";
import { getSessionStore, openTarget, setActiveTab } from "@/lib/sessions";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { openSwarmWorkerTab } from "@/lib/tabActions";
import { selectSessionTab } from "@/lib/terminal";

type WorkerChat = Pick<SwarmWorker, "name" | "sessionId" | "tabId"> & Partial<Pick<SwarmWorker, "machineTarget">>;

/** Open a chat on a paired device or a cloud VM as its row in the sidebar does. It only looks: a VM that sleeps stays asleep. */
function openElsewhere(worker: WorkerChat, sessionId: string, tabId: string): boolean {
  const host = worker.machineTarget?.hostId;
  // A chat continued on another device can be known under one id on both: the agent's own device goes first.
  const machines = getMachineDashboard().filter((row) => row.sessionId === sessionId || row.key === sessionId);
  const machine = machines.find((row) => row.machineId === host) ?? machines[0];
  const clouds = getCloudDashboard().filter((row) => row.sessionId === sessionId || row.key === sessionId);
  const cloud = clouds.find((row) => row.workspaceId === host || `${row.orgId}:${row.workspaceId}` === host) ?? clouds[0];
  if (cloud && (!machine || worker.machineTarget?.kind === "cloud-vm")) {
    openCloudSession(cloud.key, tabId);
    return true;
  }
  if (!machine) return false;
  openMachineSession(machine.key);
  selectSessionTab(machine.key, { kind: "agent", id: tabId });
  return true;
}

/**
 * Open the chat of a team's agent, wherever it runs, and say so when that is not possible.
 * `leadSessionId` is the session whose team it is; with `keep` a tab of this computer stays in
 * the tab strip after the reader has gone to another one.
 */
export function openWorkerChat(worker: WorkerChat, leadSessionId: string | undefined, { keep = false }: { keep?: boolean } = {}): void {
  const { tabId } = worker;
  const sessionId = worker.sessionId ?? leadSessionId;
  if (!tabId || !sessionId) return;
  const options = { title: `The chat of @${worker.name} cannot be opened`, key: `worker-chat:${tabId}`, tone: "warning", copy: false } as const;
  const here = getSessionStore().sessions.find((session) => session.id === sessionId);
  if (here) {
    if (!here.tabs.some((tab) => tab.id === tabId)) {
      showError("It was closed", undefined, options);
      return;
    }
    if (keep && openSwarmWorkerTab(sessionId, tabId)) return;
    if (sessionId !== leadSessionId) openTarget({ sessionId, tabId });
    else void setActiveTab(sessionId, tabId).catch((error: unknown) => showError("Try again in a moment", error, options));
    return;
  }
  if (!openElsewhere(worker, sessionId, tabId)) showError("Its device is not connected, or the chat was closed there", undefined, options);
}
