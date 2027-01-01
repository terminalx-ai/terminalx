import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Fold } from "@/components/ui/Fold";
import { Facts, StateWord } from "@/components/ui/page";
import { InlineError } from "@/components/ui/SurfaceState";
import { errorMessage } from "@/lib/api";
import { localVmRequest, type AttachmentReport } from "@/lib/localVm";
import { computerKey, type ComputerContext, type ComputerTarget } from "@/types/computer";

export function MacosAttachment({ target, context, onChecked }: { context: ComputerContext; target: Extract<ComputerTarget, { kind: "macosGuest" }>; onChecked: (available: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [report, setReport] = useState<AttachmentReport | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  async function run(action: "check" | "inspect" | "release") {
    if (busy) return;
    setBusy(true); setError(null); setConfirmed(false); onChecked(false);
    const binding = report?.binding;
    if (action !== "check") setReport(null);
    try {
      if (action === "check") {
        setDetail(null);
        const result = await localVmRequest("computer.checkAttachment", { target, ...context });
        if (computerKey(result.target) !== computerKey(target)) throw new Error("Readiness belongs to another guest. Check the selected environment again.");
        onChecked(result.available === true); setReady(result.available === true); setDetail(result.detail);
      } else {
        if (action === "release" && (!binding || binding.environmentId !== target.environmentId || binding.generation !== target.generation)) throw new Error("An exact retained attachment binding is required.");
        const result = action === "inspect" ? await localVmRequest("computer.attachment", { target })
          : await localVmRequest("computer.reconcileAttachment", { target, binding, confirm: true });
        if (computerKey(result.target) !== computerKey(target) || result.binding && (result.binding.environmentId !== target.environmentId || result.binding.generation !== target.generation)) throw new Error("Ownership receipt belongs to another guest.");
        setReport(result);
      }
    } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }
  const binding = report?.binding;
  return <section aria-label="macOS desktop" className="space-y-3 pt-3">
    <p className="text-muted-foreground">Check that the VM's desktop answers, then attach it to this tab. It stays in the background. For its files and commands, use Run task in VM.</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant={ready ? "secondary" : "default"} disabled={busy} onClick={() => void run("check")}>Check the desktop</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run("inspect")}>Check who is using it</Button>
    </div>
    {detail ? <div role="status" className="space-y-1"><StateWord tone={ready ? "done" : "attention"}>{ready ? "Ready to attach" : "Not ready"}</StateWord><p className="text-muted-foreground">{detail}</p></div> : null}
    {report ? <div role="status" className="space-y-1">
      <StateWord tone={report.status === "unreserved" || report.status === "released" ? "done" : "attention"}>{report.status === "unreserved" ? "Free" : report.status === "released" ? "Let go" : "Held"}</StateWord>
      <p className="text-muted-foreground">{report.status === "unreserved" ? "No tab holds this desktop." : report.detail}</p>
    </div> : null}
    {report?.status === "fenced" ? <p className="text-muted-foreground">The VM has not shown that it let go, and waiting does not change that. It can't be freed from here.</p> : null}
    {report?.status === "releaseAvailable" && binding ? <div className="space-y-2">
      <Checkbox checked={confirmed} onChange={setConfirmed} label="Let go of this desktop" className="shrink items-start [&>span:first-child]:mt-0.5">Let go of it after a new check of the VM. The records are kept, and nothing is sent again.</Checkbox>
      <Button size="sm" variant="secondary" disabled={busy || !confirmed} onClick={() => void run("release")}>Let go of the desktop</Button>
    </div> : null}
    <Fold label="Details">
      <Facts className="pt-1 text-code [&_dd]:break-all [&_dd]:font-mono" facts={[
        { label: "Environment", value: target.environmentId }, { label: "Generation", value: target.generation },
        binding && { label: "Held by session", value: `${binding.sessionId} / ${binding.tabId}` },
        binding && { label: "Conversation", value: binding.conversation ?? "A new one" },
        binding && { label: "Lease", value: binding.leaseId },
      ]} />
    </Fold>
    {error ? <InlineError>{error}</InlineError> : null}
  </section>;
}
