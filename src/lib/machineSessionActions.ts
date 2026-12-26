import { offerCustomArchiveUndo } from "@/lib/archiveNotices";
import { errorMessage } from "@/lib/api";
import { getCloudAgents } from "@/lib/cloudAgents";
import { NEEDS_SECOND_CONFIRMATION } from "@/lib/cloudSessions";
import { confirmInApp } from "@/lib/confirm";
import { deleteMachineSession, findMachineSession, liveMachineClient, machineAgentScope, updateMachineSession, type MachineSessionRow } from "@/lib/machineCatalog";
import { machineConnection, getMachineConnections } from "@/lib/machineConnections";
import { getSessionStore, openWelcome, selectCloudSession } from "@/lib/sessions";
import { reportSessionDeletion, WORKTREE_GOES_TOO } from "@/lib/worktreeConfirm";
import { machineSessionKey } from "@/types/target";

/**
 * What a person does to a session on a paired machine, the same from its row,
 * its title's menu and the keyboard, and the same as to a cloud session.
 */

const machineName = (machineId: string) => machineConnection(getMachineConnections(), machineId).machine?.name ?? "the machine";

/** Archive it on the machine, or bring it back. Archiving offers Undo, and leaves the session if it is open. */
export async function setMachineSessionArchived(key: string, archived: boolean): Promise<void> {
  const row = findMachineSession(key);
  // Put away already, perhaps long ago: nothing to do, and no Undo that would bring it back.
  if (row?.archived === archived) return;
  const before = getSessionStore();
  await updateMachineSession(key, { archived });
  if (!archived) return;
  const now = getSessionStore();
  // Only if the person has not gone elsewhere while the machine answered.
  if (before.selectedSessionId === key && now.selectedSessionId === key && now.navigationVersion === before.navigationVersion) openWelcome();
  offerCustomArchiveUndo({
    sessionId: key,
    title: row?.title ?? "",
    project: row ? machineName(row.machineId) : null,
    restore: () => updateMachineSession(key, { archived: false }),
  });
}

/** A copy of the conversation as it is now, in a session of its own, which is then opened. */
export async function forkMachineSession(row: MachineSessionRow, tabId: string): Promise<void> {
  const client = liveMachineClient(row.machineId);
  if (!client) throw new Error("The machine is not connected");
  const known = getCloudAgents(machineAgentScope(row.machineId)).tabs.find((tab) => tab.tabId === tabId)?.info.lastSeq ?? 0;
  const endSeq = known > 0 ? known : (await client.listAgentTabs()).find((tab) => tab.tabId === tabId)?.lastSeq ?? 0;
  if (endSeq <= 0) throw new Error("Nothing to fork in this chat yet.");
  const created = await client.forkAgentTab({ sessionId: row.sessionId, tabId, endSeq, into: "session" });
  selectCloudSession(machineSessionKey(row.machineId, row.projectId, created.sessionId));
}

/** What a deletion does to an agent that works there now. Read for each question: one may have begun while the other stood open. */
function agentAtWork(row: MachineSessionRow): string {
  const { tabs, worktreeName } = findMachineSession(row.key) ?? row;
  if (!tabs.some((tab) => tab.status === "in_progress" || tab.status === "waiting")) return "";
  // Without a worktree of its own it writes in the project's folder, which stays.
  return worktreeName ? "An agent is working there. It is stopped, and what it has not committed is lost." : "An agent is working there. It is stopped.";
}

/**
 * Delete it with its history. It is somebody's own disk, so both questions are
 * asked: the first always, the second when the machine finds work in the
 * worktree that is nowhere else, in the machine's own words.
 */
export async function askToDeleteMachineSession(row: MachineSessionRow): Promise<void> {
  const place = machineName(row.machineId);
  const working = agentAtWork(row);
  const yes = await confirmInApp({
    title: `Delete "${row.title}"?`,
    body: `${working && `${working}\n\n`}This permanently deletes the chat history on ${place}.${row.worktreeName ? WORKTREE_GOES_TOO : ""} This cannot be undone.`,
    action: "Delete",
    destructive: true,
  });
  if (!yes) return;
  let outcome;
  try {
    outcome = await deleteMachineSession(row);
  } catch (refused) {
    const reason = errorMessage(refused);
    if (!reason.includes(NEEDS_SECOND_CONFIRMATION)) throw refused;
    const stillWorking = agentAtWork(row);
    const sure = await confirmInApp({
      title: `Delete "${row.title}" and its worktree anyway?`,
      body: `${reason}${stillWorking && `\n\n${stillWorking}`}\n\nNothing was deleted.`,
      action: "Delete anyway",
      destructive: true,
    });
    if (!sure) return;
    outcome = await deleteMachineSession(row, { confirmedUnsafe: true });
  }
  reportSessionDeletion(row.title, outcome);
  // Read at the time of the action, not of the question.
  if (getSessionStore().selectedSessionId === row.key) openWelcome();
}
