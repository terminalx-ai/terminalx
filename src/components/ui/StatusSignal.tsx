import { parseMachineKey } from "@/types/target";
import { machineConnection, useMachineConnections } from "@/lib/machineConnections";
import { useSessionHeldCount } from "@/lib/idleUpdate";
import { rowSignal, type StatusSignal } from "@/lib/statusSignals";
import { StatusPinwheel } from "./StatusPinwheel";

/** A quiet state in the chat status line: the mark and the whole label. */
export function SignalLine({ signal }: { signal: StatusSignal | null }) {
  if (!signal) return null;
  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-support text-muted-foreground" data-testid="status-signal" data-signal={signal.state}>
      <StatusPinwheel state={signal.state} decorative />
      <span className="min-w-0 truncate">{signal.label}</span>
    </span>
  );
}

/** A quiet state at the end of a sidebar row: the short word in the meta slot, then the named mark. */
export function RowSignal({ signal }: { signal: StatusSignal | null }) {
  if (!signal) return null;
  return (
    <>
      <span data-row-meta="signal" className="shrink-0 text-support text-muted-foreground">{signal.short}</span>
      <StatusPinwheel state={signal.state} label={signal.label} />
    </>
  );
}

/** The quiet signal for a session row: its machine's lost link, else its held follow-ups. */
export function useRowSignal(sessionId: string, working: boolean): StatusSignal | null {
  const machines = useMachineConnections();
  const queued = useSessionHeldCount(sessionId);
  const machineId = parseMachineKey(sessionId)?.machineId;
  const connection = machineId ? machineConnection(machines, machineId).state.state : undefined;
  return rowSignal({ connection, queued, working });
}
