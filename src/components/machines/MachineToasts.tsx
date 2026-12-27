import { CircleCheck, CircleX, ShieldAlert } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { machineConnection, useMachineConnections } from "@/lib/machineConnections";
import { dismissMachineToast, useMachineToasts, type MachineToast } from "@/lib/machineToasts";
import { dismissNotice, openNotice, type Notice } from "@/lib/notify";
import { routeText } from "./connectionStatus";
import { runningText, useRunningSessions } from "./useRunningSessions";

/**
 * The machine toasts of screen 21.09: Connected to a machine, a machine
 * session that needs the person (with Open), and a pairing that failed (with
 * Try again). Each has its icon, a title, one line, and a close button.
 */
/** "Mac mini needs you": a machine session's wait, raised by `raiseMachineAttention`. */
export function MachineNoticeCard({ notice }: { notice: Notice }) {
  return (
    <CornerNotice
      data-testid="machine-toast-needs-you"
      icon={ShieldAlert}
      tone="attention"
      title={notice.title}
      actions={<Button size="sm" variant="secondary" onClick={() => openNotice(notice)}>Open</Button>}
      onDismiss={() => dismissNotice(notice.id)}
    >
      {notice.body}
    </CornerNotice>
  );
}

function ConnectedToast({ toast }: { toast: Extract<MachineToast, { kind: "connected" }> }) {
  const store = useMachineConnections();
  const { connection, state } = machineConnection(store, toast.machineId);
  const linked = state.state === "direct" || state.state === "relay";
  const running = useRunningSessions(connection, linked);
  // The route as it is now: a move to a direct route while the toast shows is the one named.
  const route = linked ? state.route : toast.route;
  const detail = [routeText(route), running === null ? null : runningText(running)].filter(Boolean).join(" · ");
  return <CornerNotice data-testid="machine-toast-connected" icon={CircleCheck} tone="done" title={`Connected to ${toast.name}`} onDismiss={() => dismissMachineToast(toast.id)}>{detail}</CornerNotice>;
}

function PairFailedToast({ toast }: { toast: Extract<MachineToast, { kind: "pairFailed" }> }) {
  const retry = toast.retry;
  return (
    <CornerNotice
      data-testid="machine-toast-pair-failed"
      icon={CircleX}
      tone="failed"
      title={`Couldn’t pair with ${toast.name}`}
      actions={retry && <Button size="sm" variant="secondary" onClick={() => { dismissMachineToast(toast.id); retry(); }}>Try again</Button>}
      onDismiss={() => dismissMachineToast(toast.id)}
    >
      {toast.detail}
    </CornerNotice>
  );
}

export function MachineToasts() {
  const toasts = useMachineToasts();
  if (!toasts.length) return null;
  return (
    <div className="contents" data-testid="machine-toasts">
      {toasts.map((toast) => (toast.kind === "connected" ? <ConnectedToast key={toast.id} toast={toast} /> : <PairFailedToast key={toast.id} toast={toast} />))}
    </div>
  );
}
