import { useEffect, useState } from "react";
import { thisComputer } from "@/lib/platform";
import { save } from "@tauri-apps/plugin-dialog";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { AlertTriangle } from "@/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { Section, StateWord } from "@/components/ui/page";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { InNoticeColumn } from "@/components/ui/NoticeColumn";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { OPEN_STARTUP_DIAGNOSTICS, startupDiagnostics, type StartupPolicy, type StartupPreview, type StartupProbe, type StartupRecorderExit, type StartupSnapshot } from "@/lib/startupDiagnostics";

const ISSUE = "https://github.com/terminalx-ai/terminalx/issues/813";

/** One poller per window. Incidents live in the owner, so closing this view
 * cannot stop escalation, discard a result, or restart a probe. */
export function StartupDiagnostics() {
  const [state, setState] = useState<StartupSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<StartupPreview | null>(null);
  const [consent, setConsent] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try { const next = await startupDiagnostics.status(); if (!cancelled) setState(next); }
      catch (reason) { if (!cancelled) setError(errorMessage(reason)); }
      finally { pending = false; }
    };
    void refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 5_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const show = () => { setOpen(true); void refresh(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener(OPEN_STARTUP_DIAGNOSTICS, show);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener(OPEN_STARTUP_DIAGNOSTICS, show);
    };
  }, []);

  const incident = state?.incidents.find((entry) => entry.recoveredAt === null);
  const affected = state?.launches.filter((launch) => incident?.launches.includes(launch.id)) ?? [];
  const panes = new Set(affected.map((launch) => launch.pane)).size;
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError(null);
    try { await work(); } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  };
  const makePreview = () => run(async () => {
    setPreview(await startupDiagnostics.preview()); setConsent(false); setSaved(false);
  });
  const dismiss = (id: string) => run(async () => { setState(await startupDiagnostics.dismiss(id)); });
  const waits = incident?.recoveryWaits?.length ?? 0;
  const savePreview = () => run(async () => {
    if (!preview || !consent) return;
    const path = await save({ title: "Save local startup diagnostics", defaultPath: "terminalx-startup-diagnostics.json", filters: [{ name: "JSON", extensions: ["json"] }] });
    if (!path) return;
    await startupDiagnostics.export(preview.id, path);
    setSaved(true);
  });

  return <>
    {/* With the window's toasts, bottom right, off the composer (PRO-575, PRO-591). Hiding it keeps
        validation held; the owner shows it again for a new or worse incident. */}
    {incident && !incident.dismissed && !open && <InNoticeColumn>
      <CornerNotice
        label="Local startup incident"
        data-startup-incident=""
        icon={AlertTriangle}
        tone="attention"
        title={incident.escalatedAt === null ? "Something may be stuck while starting" : "Something is stuck while starting"}
        error={error}
        onDismiss={() => void dismiss(incident.id)}
        dismissLabel="Hide startup incident"
        dismissDisabled={busy}
        actions={<Button variant="secondary" size="sm" onClick={() => setOpen(true)}>Inspect incident</Button>}
      >
        {panes} affected {panes === 1 ? "pane" : "panes"}. New heavy checks on {thisComputer} wait until programs start normally again.
      </CornerNotice>
    </InNoticeColumn>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent width="max-w-[48rem]">
        <DialogHeader>
          <DialogTitle>Local startup diagnostics</DialogTitle>
          <DialogDescription>Whether programs start as they should on {thisComputer}, and a report you can save. Nothing is sent from here.</DialogDescription>
        </DialogHeader>
        <div className="space-y-6 text-body">
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {!state ? <p role="status" className="flex items-center gap-2 text-muted-foreground"><ProcessingMark decorative />Reading what has started…</p> : incident ? (
            <section aria-label="Incident details" className="space-y-4">
              <div className="space-y-1.5">
                <StateWord tone="attention" live={incident.escalatedAt === null} className="text-body">{incident.escalatedAt !== null ? "Needs attention" : "May be stuck"}</StateWord>
                <p role="note" aria-label="Still held">{incident.dismissed ? "The banner is hidden, but nothing was released. " : ""}Still held until this incident recovers: new heavy local validation on {thisComputer}, and the checks of {incident.blockedPipelines.length} {incident.blockedPipelines.length === 1 ? "pipeline" : "pipelines"}.{waits > 0 ? ` Recovery also waits on ${waits} permission ${waits === 1 ? "prompt" : "prompts"} in the affected panes or in new launches; answer ${waits === 1 ? "it" : "them"} yourself.` : ""}</p>
                {incident.dismissed && <p className="text-support text-muted-foreground">The banner comes back if this incident escalates or reaches more panes, or for a new incident.</p>}
                {state.censusIncomplete && <p role="status" className="text-body text-warning">Some owned processes could not be observed. The incident stays held until all of them can be, and programs start normally again.</p>}
              </div>
              <div className="space-y-2">
                {incident.probe && <p role="status">{probeStatus(incident.probe)}</p>}
                {incident.probe?.shell && !incident.probe.result && <p className="text-support text-muted-foreground">The plain shell ended with {incident.probe.shell.exitCode ?? "an unknown code"}. The TerminalX check has no final result yet.</p>}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <Button variant="secondary" disabled={busy || Boolean(incident.probe && !canRetry(incident.probe))} onClick={() => void run(async () => { setState(await startupDiagnostics.probe()); })}>Run one health probe</Button>
                  <p className="min-w-0 flex-1 basis-60 text-support text-muted-foreground">Starts one plain shell command and one TerminalX check. It stops and restarts nothing.</p>
                </div>
              </div>
              <Section fold title="What is stuck" count={affected.length}>
                <ul className="max-h-52 space-y-3 overflow-y-auto text-body scrollbar-thin">
                  {affected.map((launch) => <li key={launch.id} className="break-all">
                    <p className="text-foreground">{plain(launch.category)} · {plain(launch.phase)}{launch.exitCode !== null ? ` · exit ${launch.exitCode}` : ""}</p>
                    <p className="text-muted-foreground">Last progress <time dateTime={new Date(launch.lastProgressAt).toISOString()}>{clock(launch.lastProgressAt)}</time> · <span className="font-mono">PID {launch.pid ?? "not assigned"} · {launch.pane}</span></p>
                    {launch.recorderExit && <p className="text-muted-foreground">Recorder owner: {ownerStatus(launch.recorderExit)}. Its exit alone releases nothing.</p>}
                  </li>)}
                </ul>
                <p className="mt-3 text-support text-muted-foreground">Noticed <time dateTime={new Date(incident.detectedAt).toISOString()}>{clock(incident.detectedAt)}</time>. A small, unchanged process image makes this likely; it does not say why.</p>
                <p className="mt-1 break-all font-mono text-code text-faint">Incident {incident.id}</p>
              </Section>
            </section>
          ) : <StateWord tone="done" className="text-body">Nothing is stuck.{state.incidents.length > 0 ? " Earlier incidents are in the report." : ""}</StateWord>}
          <section aria-label="Export and report" className="space-y-3">
            {!preview ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <Button variant="secondary" disabled={busy || !state} onClick={() => void makePreview()}>Preview redacted report</Button>
              <p className="min-w-0 flex-1 basis-60 text-support text-muted-foreground">Times, versions, counts and exit codes. Never tokens, prompts, transcripts, commands or paths.</p>
            </div> : <>
              <h3 className="font-medium">Report</h3>
              <pre aria-label="Report preview" tabIndex={0} className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-well p-3 text-code outline-none scrollbar-thin focus-visible:ring-2 focus-visible:ring-ring/45">{preview.content}</pre>
              <Checkbox checked={consent} onChange={setConsent} label="I reviewed this report and want to save these exact contents to a file I choose." className="items-start text-foreground"><span className="-mt-0.5">I reviewed this report and want to save these exact contents to a file I choose.</span></Checkbox>
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={busy || !consent || saved} onClick={() => void savePreview()}>Choose destination and save</Button>
                <Button variant="ghost" disabled={busy} onClick={() => void run(() => openExternalWebUrl(ISSUE))}>Open public issue #813 to report manually</Button>
              </div>
              {saved && <p role="status" className="text-success">Report saved locally. Nothing has been uploaded.</p>}
              <p className="text-support text-muted-foreground">If you report it, say what you did, how long it waited and which prompts were on screen. Send anything sensitive through a private channel you agreed on.</p>
            </>}
          </section>
          {state && <Section fold title="When to warn">
            <Policy key={`${state.policy.suspectAfterSeconds}:${state.policy.escalateAfterSeconds}`} policy={state.policy} busy={busy} onSave={(policy) => void run(async () => { await startupDiagnostics.policy(policy); setState(await startupDiagnostics.status()); })} />
          </Section>}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}

/** "awaitingReady" as a person reads it: "awaiting ready". */
const plain = (word: string) => word.replace(/([A-Z])/g, " $1").toLowerCase();
const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

function canRetry(probe: StartupProbe) {
  return probe.ownerExit?.failure === "spawn" || Boolean(probe.result && probe.ownerExit && probe.ownerExit.failure !== "wait");
}

function ownerStatus(exit: StartupRecorderExit) {
  if (exit.failure) return `${exit.failure === "spawn" ? "could not start" : "wait failed"}${exit.osError !== null ? ` (OS error ${exit.osError})` : ""}`;
  return exit.signal !== null ? `signal ${exit.signal}` : `exit ${exit.exitCode ?? "unknown"}`;
}

function probeStatus(probe: StartupProbe) {
  const owner = probe.ownerExit;
  if (owner?.failure === "spawn") return `Recorder could not start${owner.osError !== null ? ` (OS error ${owner.osError})` : ""}. No probe child started; you may try again.`;
  if (owner && (!probe.result || owner.exitCode !== 0 || owner.signal !== null || owner.failure)) {
    return `Recorder failure: ${ownerStatus(owner)}. ${probe.result ? "Child results are retained." : "No final child result was recorded."} Surviving child work is not ruled out; this is not a pass.`;
  }
  if (probe.result) return `Health steps finished: shell exit ${probe.result.shell.exitCode ?? "unknown"}, native exit ${probe.result.native.exitCode ?? "unknown"}.${!owner ? " Recorder exit is still unobserved." : ""}${probe.observationTimedOut ? " This result arrived after observation timed out." : ""}`;
  return probe.observationTimedOut ? "Observation timed out. The recorder is still pending and will retain its final result; this is not a pass." : "Observing shell and native launch health…";
}

function Policy({ policy, busy, onSave }: { policy: StartupPolicy; busy: boolean; onSave: (policy: StartupPolicy) => void }) {
  const [suspect, setSuspect] = useState(policy.suspectAfterSeconds);
  const [escalate, setEscalate] = useState(policy.escalateAfterSeconds);
  const valid = [suspect, escalate].every((value) => Number.isInteger(value) && value >= 15 && value <= 3600);
  const field = "tx-field h-8 w-20 rounded-[10px] bg-transparent px-2.5 text-body tabular-nums outline-none";
  return <fieldset className="space-y-3 text-body">
    <legend className="sr-only">Startup thresholds</legend>
    <label className="flex items-center justify-between gap-3">Seconds without progress before it counts as stuck<input aria-label="Suspect after seconds" className={field} type="number" min={15} max={3600} value={suspect} onChange={(event) => setSuspect(event.target.valueAsNumber)} /></label>
    <label className="flex items-center justify-between gap-3">Seconds after that before it needs attention<input aria-label="Escalate after seconds" className={field} type="number" min={15} max={3600} value={escalate} onChange={(event) => setEscalate(event.target.valueAsNumber)} /></label>
    {!valid && <p role="alert" className="text-destructive">Use whole seconds from 15 to 3600.</p>}
    <Button size="sm" variant="secondary" disabled={busy || !valid || (suspect === policy.suspectAfterSeconds && escalate === policy.escalateAfterSeconds)} onClick={() => onSave({ suspectAfterSeconds: suspect, escalateAfterSeconds: escalate })}>Save thresholds</Button>
  </fieldset>;
}
