import { useEffect, useMemo, useSyncExternalStore } from "react";
import { otherFolder, type RowAsk } from "@/components/dashboard/askInPlace";
import { buildTranscript } from "@/lib/transcript";
import { useTabLogEvents } from "@/lib/agentEvents";
import { DEV_SCOPE_NOTICE, EXPIRED_DECISION_NOTE, LIVE_NOT_CONNECTED, decideCloudAgent, decisionFor, expiredDecisionFor, getCloudAgents, followCloudAgentTab, isDevScope, readCloudAgentTab, takesLiveCommands, useCloudAgents } from "@/lib/cloudAgents";
import { getAccount } from "@/lib/account";
import { cloudRunning } from "@/lib/cloudAwake";
import { WORKSPACE_STOPPED, type CloudAgentScope, type OutboxEntry } from "@/lib/cloudAgentApi";
import { findCloudWorkspace, getCloudCatalog } from "@/lib/cloudCatalog";
import { APPROVE_BLOCKED_REASON, canApprove, getCollab, listedYou } from "@/lib/cloudCollab";
import { cloudConnectionInfo, connectedCloudClient, subscribeCloudConnections } from "@/lib/cloudConnections";
import { isCloudDashboardSession, type CloudDashboardSession } from "@/lib/cloudDashboard";
import { liveMachineClient, machineAgentScope } from "@/lib/machineCatalog";
import { subscribeMachineConnections } from "@/lib/machineConnections";
import type { MachineDashboardSession } from "@/lib/machineDashboard";
import { cloudReadOnlyReason } from "@/lib/sessionBackend";
import { cloudWorkspaceKey } from "@/types/target";

/**
 * What a session on another computer or in a cloud VM asks, and the way to answer it without opening it.
 *
 * The request is read from the tab's own log, which carries all of it, the reason for a check and the folder too: the
 * list of tabs has only a part. The log comes from where the session's own view takes it, a checkpoint first and then
 * the connection that is already up. Nothing here opens a connection, and nothing wakes a VM: what cannot be read
 * stays "not known", and the row keeps its general words.
 */

export type RemoteSession = CloudDashboardSession | MachineDashboardSession;

export interface RemoteAsk {
  sessionId: string;
  tabId: string;
  ask: RowAsk;
}

export function remoteScope(session: RemoteSession): CloudAgentScope {
  return isCloudDashboardSession(session) ? { organizationId: session.orgId, workspaceId: session.workspaceId } : machineAgentScope(session.machineId);
}

/** The connection that is up, or null. Never one made for the asking. */
function clientOf(session: RemoteSession) {
  return isCloudDashboardSession(session) ? connectedCloudClient(cloudWorkspaceKey(session.orgId, session.workspaceId)) : liveMachineClient(session.machineId);
}

const subscribeConnections = (listener: () => void) => {
  const stop = [subscribeCloudConnections(listener), subscribeMachineConnections(listener)];
  return () => stop.forEach((end) => end());
};

/** Why this person's answer would not be taken from here, in the words the session's own view uses; null when it would. */
export function remoteAnswerBlocked(session: RemoteSession): string | null {
  const client = clientOf(session);
  if (!isCloudDashboardSession(session)) {
    if (!client) return LIVE_NOT_CONNECTED;
    return takesLiveCommands(remoteScope(session), client) ? null : DEV_SCOPE_NOTICE;
  }
  // An answer would start the machine again: that is decided where the session is open, not in passing.
  if (session.stopped) return VM_STOPPED;
  return cloudAccessBlocked(session);
}

/** Whether somebody else has to answer: this person may only look at the VM, or may not approve in it. */
export function cloudAccessBlocked(session: Pick<CloudDashboardSession, "orgId" | "workspaceId">): string | null {
  const key = cloudWorkspaceKey(session.orgId, session.workspaceId);
  const workspace = findCloudWorkspace(getCloudCatalog(), session.orgId, session.workspaceId)?.workspace;
  const connection = cloudConnectionInfo(key);
  const connected = connection.state === "connected";
  const collab = getCollab(key);
  const you = (connected ? collab.you : null) ?? listedYou(workspace?.you) ?? collab.lastYou;
  const authority = connected ? connection.authority : workspace?.authority ?? null;
  return cloudReadOnlyReason(authority, workspace?.state ?? null, you) ?? (you && !canApprove(you) ? APPROVE_BLOCKED_REASON : null);
}

/** The oldest open request of a remote session's waiting tab; null until it is read, and where it cannot be. */
export function useRemoteAsk(session: RemoteSession | null): RemoteAsk | null {
  const sessionId = session?.sessionId ?? "";
  const tab = session?.tabs.find((candidate) => candidate.status === "waiting");
  // A VM that needs recovery waits for no answer.
  const tabId = tab && !("failure" in tab && tab.failure) ? tab.tabId : "";
  const client = useSyncExternalStore(subscribeConnections, () => (session ? clientOf(session) : null), () => null);
  const scope = session ? remoteScope(session) : null;
  const organizationId = scope?.organizationId ?? "";
  const workspaceId = scope?.workspaceId ?? "";
  // Without a connection the checkpoint is all there is: it is read again when the server's list has newer word.
  const heard = !client && session && isCloudDashboardSession(session) ? session.reportedAt : null;
  useEffect(() => {
    if (!tabId || !workspaceId) return;
    const from = { organizationId, workspaceId };
    if (!isDevScope(from)) return readCloudAgentTab(from, tabId, client, sessionId);
    // A paired machine keeps no checkpoint anywhere: its log comes over the connection or not at all.
    if (!client) return;
    let stop: (() => void) | null = null;
    let ended = false;
    void followCloudAgentTab(from, tabId, client).then((leave) => { if (ended) leave(); else stop = leave; }, () => undefined);
    return () => { ended = true; stop?.(); };
  }, [organizationId, workspaceId, sessionId, tabId, client, heard]);
  const { events } = useTabLogEvents(sessionId, tabId);
  return useMemo(() => {
    if (!tabId || !events.length) return null;
    const ask = buildTranscript(events, true).pendingAsks[0];
    // Nothing here knows which folder is the session's own over there, so the one a command runs in is always named.
    const folder = ask?.kind === "permission" ? otherFolder(ask.cwd, undefined) : undefined;
    return ask ? { sessionId, tabId, ask: folder ? { ...ask, folder } : ask } : null;
  }, [events, sessionId, tabId]);
}

/**
 * What became of an answer that is or was on its way to a cloud VM, from this row or from the session's own view.
 * `sent`: it is out, and another is not taken. `late`: somebody else was first. `failed`: it did not arrive.
 * `unknown`: nobody can say whether it did, so no second one is offered.
 */
export type RemoteAnswer = { state: "sent" } | { state: "late" } | { state: "unknown" } | { state: "failed"; why: string };

export function decisionOutcome(outbox: OutboxEntry[], requestId: string): RemoteAnswer | null {
  const entry = decisionFor(outbox, requestId);
  if (entry?.state === "rejected") return { state: "late" };
  if (entry?.state === "outcome-unknown") return { state: "unknown" };
  if (entry) return { state: "sent" };
  if (expiredDecisionFor(outbox, requestId)) return { state: "failed", why: EXPIRED_DECISION_NOTE };
  // Refused for another reason: nothing was decided, and another answer may be given.
  const last = outbox.filter((each) => each.kind === "permission-decision" && each.requestId === requestId).at(-1);
  return last?.state === "rejected" ? { state: "failed", why: "The VM did not take the answer." } : null;
}

const NOWHERE: CloudAgentScope = { organizationId: "", workspaceId: "" };

/** See `RemoteAnswer`; null while no answer to `requestId` is known. */
export function useRemoteAnswer(session: RemoteSession | null, requestId: string | null): RemoteAnswer | null {
  const cloud = session && isCloudDashboardSession(session) ? session : null;
  const scope = useMemo(() => (cloud ? { organizationId: cloud.orgId, workspaceId: cloud.workspaceId } : NOWHERE), [cloud?.orgId, cloud?.workspaceId]);
  const { outbox } = useCloudAgents(scope);
  return useMemo(() => (cloud && requestId ? decisionOutcome(outbox, requestId) : null), [cloud, outbox, requestId]);
}

/** The words for a VM that stopped before the answer came: it is not started for it. */
export const VM_STOPPED = "This VM is stopped";
/** The words where it cannot be told, and an answer might start it. */
export const VM_UNKNOWN = "It is not known whether this VM is running";

/**
 * Sends an answer the way the session's own view does, one decision for each request, ever. "earlier": one was given
 * already, from this computer too, and this one was not used. "sending": another is just on its way. Refused with the
 * reason where this person may not answer, and never the cause of a VM's start.
 */
export async function answerRemote(session: RemoteSession, tabId: string, requestId: string, answer: { option: string } | { answers: Record<string, string> }): Promise<"sent" | "earlier" | "sending"> {
  const blocked = remoteAnswerBlocked(session);
  if (blocked) throw new Error(blocked);
  const scope = remoteScope(session);
  const decision = "option" in answer ? { requestId, optionId: answer.option } : { requestId, answers: answer.answers };
  const before = new Set(getCloudAgents(scope).outbox.map((entry) => entry.clientCommandId));
  // The list that says it runs may be a minute old. A server that can refuse a stopped VM is asked to; for one that
  // starts it for any answer the list is read again first, unless the VM is connected.
  const refuses = getAccount().status.agentCommandWake === true;
  const options = isCloudDashboardSession(session) && refuses ? { wake: false } : {};
  if (isCloudDashboardSession(session) && !refuses && !clientOf(session)) {
    const running = await cloudRunning(session.orgId, session.workspaceId, { state: "idle" });
    if (running !== "running") throw new Error(running === "stopped" ? VM_STOPPED : VM_UNKNOWN);
  }
  try {
    const entry = await decideCloudAgent(scope, tabId, decision, clientOf(session), options);
    if (!entry) return "sending";
    return before.has(entry.clientCommandId) ? "earlier" : "sent";
  } catch (cause) {
    if ((cause instanceof Error ? cause.message : String(cause)) === WORKSPACE_STOPPED) throw new Error(VM_STOPPED);
    throw cause;
  }
}
