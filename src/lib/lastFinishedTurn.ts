import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { AgentEvent } from "@/types/events";

/**
 * Where a copy of a chat may end: its last turn that finished well, or 0
 * without one. The chat's last number is not it: after a turn the runtime
 * writes entries of its own, such as the turn's checkpoint, and refuses a
 * copy that ends at one of those.
 */
export async function lastFinishedTurn(client: Pick<WorkspaceRpcClient, "subscribeSession">, sessionId: string, tabId: string): Promise<number> {
  let last = 0;
  const stop = await client.subscribeSession(sessionId, tabId, (entry) => {
    const event = entry as AgentEvent;
    if (event.payload?.type === "turn_completed" && event.payload.status === "ok" && !event.subagent) last = event.seq;
  });
  stop();
  return last;
}
