import { useMemo } from "react";
import { ChevronRight } from "@/icons";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { useSessionPipelines } from "@/lib/issuePipeline";
import { useSessionRowFacts } from "@/lib/sessionRowStatus";
import { selectSession, useSessionStore } from "@/lib/sessions";
import { groupSessionsByStatus } from "@/lib/sidebarView";
import { isLocalKey } from "@/types/target";

/**
 * Above the session list, only while something waits: how many sessions need the reader. Pressing it opens the first,
 * and from one that waits, the next, so a morning's questions are answered in a few presses wherever their projects are.
 */
export function NeedsYouLine() {
  const store = useSessionStore();
  const local = useMemo(() => store.sessions.filter((session) => isLocalKey(session.id) && !session.archived), [store.sessions]);
  const facts = useSessionRowFacts(local);
  const pipelines = useSessionPipelines();
  const waiting = groupSessionsByStatus(local, facts, pipelines).find((group) => group.status === "needs_attention")?.sessions ?? [];
  if (!waiting.length) return null;
  const at = waiting.findIndex((session) => session.id === store.selectedSessionId);
  // The one that is open is already being looked at: with nothing else waiting there is nowhere to go.
  if (waiting.length === 1 && at === 0) return null;
  const next = waiting[(at + 1) % waiting.length];
  const label = waiting.length === 1 ? "1 session needs you" : `${waiting.length} sessions need you`;
  return (
    <button
      type="button"
      data-testid="needs-you-line"
      onClick={() => selectSession(next.id)}
      className="tx-pressable tx-control mb-2 flex h-8 w-full min-w-0 items-center gap-2 rounded-[9px] px-2.5 text-left text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
    >
      <StatusPinwheel state="needs-you" decorative />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <span className="shrink-0 text-xs font-normal text-muted-foreground">{at >= 0 ? "Next" : "Open"}</span>
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
    </button>
  );
}
