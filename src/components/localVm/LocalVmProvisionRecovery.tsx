import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { StateWord } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { localVmRequest } from "@/lib/localVm";
import type { LocalVmEnvironment, LocalVmJson, LocalVmProvisionReview } from "@/types/localVm";
import { reconcileLocalVmState } from "./useLocalVmState";

/** Inspection is deliberately initiated by the person, never by mount/reload. */
export function LocalVmProvisionRecovery({ environment, disabled, run }: {
  environment: LocalVmEnvironment;
  disabled: boolean;
  run: (label: string, action: () => Promise<LocalVmJson>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<LocalVmProvisionReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviewedProvision = useRef<string | null>(null);
  const provision = JSON.stringify(environment.provision);
  const proposal = reviewedProvision.current === provision ? review?.proposal : null;
  const bound = proposal?.environmentId === environment.id && proposal.generation === environment.generation
    && proposal.sandbox === environment.sandbox && /^[a-f\d]{64}$/.test(proposal.evidenceDigest);
  const available = review?.available === true && bound;

  async function inspect() {
    setOpen(true); setReview(null); setConfirmed(false); setError(null); reviewedProvision.current = null;
    await run("Inspecting interrupted provisioning", async () => {
      try {
        const inspection = await localVmRequest("environment.inspect", { environmentId: environment.id, generation: environment.generation, purpose: "provisionRecovery" });
        reviewedProvision.current = provision;
        setReview(inspection.reconciliation ?? { available: false, reason: "This owner returned no adoption evidence. Provisioning remains unknown." });
      } catch (error) { setError(errorMessage(error)); }
      return null;
    });
  }

  if (environment.provision?.status !== "outcomeUnknown") return null;
  return <>
    <Button size="sm" variant="secondary" disabled={disabled} onClick={() => void inspect()}>Resolve interrupted provisioning…</Button>
    <Dialog open={open} onOpenChange={(value) => { if (!disabled) { setOpen(value); setConfirmed(false); setReview(null); } }}><DialogContent>
      <DialogHeader><DialogTitle>Resolve interrupted provisioning</DialogTitle><DialogDescription>Setting up {environment.name} stopped halfway, and nobody knows whether it finished. If its VM is there and untouched, you can keep it.</DialogDescription></DialogHeader>
      <div className="max-h-[50vh] space-y-4 overflow-auto text-body scrollbar-thin">
        {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        {review
          ? <div role="status"><StateWord tone={available ? "done" : "attention"} className="text-body [&>span:last-child]:whitespace-normal">{available ? "Fresh bound evidence is available for review. Confirmation checks it again." : review.reason ?? "Evidence is missing or belongs to a changed environment. Inspect again; provisioning remains unknown."}</StateWord></div>
          : <p role="status" className="flex items-center gap-2 text-body text-muted-foreground">{disabled && <ProcessingMark decorative />}{disabled ? "Looking at the VM…" : "Inspection is unavailable. Provisioning remains unknown."}</p>}
        <Checkbox checked={confirmed} disabled={disabled || !available} onChange={setConfirmed} label="I inspected this existing VM and its evidence. Keep this environment; its history still says the first try is unknown." className="items-start gap-2.5 text-foreground"><span className="-mt-0.5">I inspected this existing VM and its evidence. Keep this environment; its history still says the first try is unknown.</span></Checkbox>
        <details className="text-muted-foreground"><summary className="cursor-pointer hover:text-foreground">What this checks</summary>
          <div className="mt-2 space-y-2">
            <p>Only a VM that is ready, made from the exact pinned image and never used can be kept: no tasks on either side, control handed back, and no worker left. Older history may need the guest OS to start once more; this never asks it to.</p>
            <p>Nothing is made again, and stopping or deleting it later still asks. It does not check your sign-in or desktop permissions.</p>
            <p className="break-all font-mono">{environment.sandbox}<br />Environment {environment.id}<br />Generation {environment.generation}</p>
          </div>
        </details>
        {review?.evidence ? <details className="text-muted-foreground"><summary className="cursor-pointer hover:text-foreground">Reviewed VM and guest evidence</summary><pre className="mt-2 whitespace-pre-wrap break-all rounded-lg bg-well p-3 font-mono">{JSON.stringify(review.evidence, null, 2)}</pre></details> : null}
      </div>
      <DialogFooter>
        <Button variant="ghost" disabled={disabled} onClick={() => { setOpen(false); setReview(null); setConfirmed(false); }}>Keep unresolved</Button>
        <Button variant="secondary" disabled={disabled} onClick={() => void inspect()}>Inspect again</Button>
        <Button disabled={disabled || !available || !confirmed} onClick={() => {
          if (!available || !confirmed || !proposal) return;
          const { observedAt: _observedAt, ...binding } = proposal;
          setConfirmed(false); setReview(null);
          void run("Recording provisioning disposition", async () => {
            try {
              await localVmRequest("environment.reconcileProvision", { ...binding, disposition: "adoptExisting", confirm: true });
              setError("Sent. The environment’s own record says whether it was kept.");
            } catch (error) { setError(`${errorMessage(error)} Inspect again before retrying; a lost reply may already have a retained receipt.`); }
            finally { await reconcileLocalVmState(); }
            return null;
          });
        }}>Adopt verified existing VM</Button>
      </DialogFooter>
    </DialogContent></Dialog>
  </>;
}
