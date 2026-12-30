import type { AgentEvent } from "@terminalx/portable/events";
import { applyEvent, tabStatusReports } from "@/lib/agentEvents";
import { patchTab } from "@/lib/sessions";
import type { TabEntry } from "@/types/session";

/**
 * Call it as a message is sent, and what it returns with the runtime's
 * answer: that shows the answer's events, and the tab as working.
 *
 * The answer may come after what followed the message: the agent can have
 * asked for something, ended its turn or failed by then. The runtime reports
 * each such change itself, so a status it reported since the send began
 * stands. Taken back to working, a tab that waits for an approval would hide
 * the request, and its agent would wait for good.
 */
export function trackSend(
  sessionId: string,
  tabId: string,
  patch: (tabId: string, patch: Partial<TabEntry>) => void = (id, change) => patchTab(sessionId, id, change),
): (out: { queued: boolean; events: AgentEvent[] }) => void {
  const reported = tabStatusReports(sessionId, tabId);
  return (out) => {
    for (const event of out.events) applyEvent(event);
    if (!out.queued && tabStatusReports(sessionId, tabId) === reported) patch(tabId, { status: "in_progress" });
  };
}
