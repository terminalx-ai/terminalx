import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { StateWord } from "@/components/ui/page";
import { InlineError } from "@/components/ui/SurfaceState";
import { LinuxRuntimeInstaller } from "./LinuxRuntimeInstaller";
import { LocalVmSetup } from "@/components/localVm/LocalVmSetup";
import { reconcileLocalVmState, useLocalVmState } from "@/components/localVm/useLocalVmState";
import { errorMessage } from "@/lib/api";
import { localVmRequest, taskFinished, type AttachmentReport } from "@/lib/localVm";
import { computerKey, type ComputerTarget } from "@/types/computer";
import type { LocalVmJson } from "@/types/localVm";

export function LinuxComputerSetup({ target }: { target: Extract<ComputerTarget, { kind: "linuxContainer" | "linuxGuest" }> }) {
  const { state, error } = useLocalVmState();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [attachment, setAttachment] = useState<AttachmentReport | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const container = { kind: "linuxContainer" as const, runtime: target.runtime, id: target.id };
  const matches = Object.values(state?.environments ?? {}).filter((env) => !env.deletedAt && env.transport?.kind === "linuxContainer"
    && env.transport.runtime === target.runtime && env.transport.id === target.id
    && (target.kind === "linuxContainer" || env.id === target.environmentId && env.generation === target.generation));
  const environment = matches.length === 1 ? matches[0] : null;
  async function run(_label: string, action: () => Promise<LocalVmJson | AttachmentReport>) {
    if (busy) return;
    setBusy(true); setFailure(null);
    try { await action(); }
    catch (error) { setFailure(errorMessage(error)); }
    finally { setBusy(false); await reconcileLocalVmState(); }
  }
  async function ownership(reconcile = false) {
    setConfirmed(false);
    setAttachment(null);
    const result = reconcile && attachment?.markerDigest
      ? await localVmRequest("computer.reconcileAttachment", { target: container, markerDigest: attachment.markerDigest, confirm: true })
      : await localVmRequest("computer.attachment", { target: container });
    if (computerKey(result.target) !== computerKey(container)) throw new Error("Ownership receipt belongs to another container. Inspect again.");
    setAttachment(result);
    return result;
  }
  const held = attachment?.status === "releaseAvailable" || attachment?.status === "fenced";
  return <section aria-label="Linux setup" className="space-y-5 pt-3">
    <div className="space-y-2">
      <h4 className="text-body font-medium text-foreground">Who is using it</h4>
      <p className="break-all text-muted-foreground">{target.runtime} · <span className="font-mono">{target.id.slice(0, 12)}</span>. One agent at a time: its desktop, or a task. Let the current one finish before you change it.</p>
      {attachment ? <div role="status" className="space-y-1">
        <StateWord tone={held ? "attention" : "done"}>{held ? "Held" : attachment.status === "released" ? "Let go" : "Free"}</StateWord>
        <p className="text-muted-foreground">{attachment.status === "unreserved" ? "Nothing holds this desktop. Tasks and accounts are checked on their own." : attachment.status === "released" ? "The desktop is free. Whether its last action went through is still unknown; nothing was sent again." : attachment.detail}</p>
      </div> : null}
      {attachment?.status === "releaseAvailable" && attachment.markerDigest ? <div className="space-y-2">
        <Checkbox checked={confirmed} onChange={setConfirmed} label="Let go of this container" className="shrink items-start [&>span:first-child]:mt-0.5">Let go of this one container, once a new check shows it has stopped. The record of its last action is kept.</Checkbox>
        <Button size="sm" variant="secondary" busy={busy && confirmed} disabled={busy || !confirmed} onClick={() => void run("Reconciling attachment", () => ownership(true))}>Let go of the desktop</Button>
      </div> : null}
      <Button size="sm" variant={attachment ? "ghost" : "secondary"} className={attachment ? "-ms-2.5" : undefined} disabled={busy} onClick={() => void run("Inspecting attachment", () => ownership())}>{attachment ? "Check again" : "Check who is using it"}</Button>
    </div>
    <div className="space-y-2">
      <h4 className="text-body font-medium text-foreground">Running tasks in it</h4>
      {environment ? <LocalVmSetup key={`${environment.id}:${environment.generation}`} environment={environment}
        disabled={busy || state?.enabled !== true} hasActiveTasks={Object.values(state?.tasks ?? {}).some((task) => task.target.environmentId === environment.id && !taskFinished(task.status))}
        run={run} /> : <p className="text-muted-foreground">{state ? matches.length > 1 ? "Several saved setups match this container. Remove the ones you don’t use, then come back." : "This container is not set up for tasks yet. Its desktop can be used without it." : "Reading the saved setups…"}</p>}
      {state && !environment && matches.length === 0 ? <LinuxRuntimeInstaller key={computerKey(container)} target={container} enabled={state.enabled === true} onEnrolled={reconcileLocalVmState} /> : null}
    </div>
    {failure || error ? <InlineError>{failure || error}</InlineError> : null}
  </section>;
}
