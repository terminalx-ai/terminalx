import { useEffect, useRef, useState } from "react";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { CopySwap } from "@/components/ui/CopySwap";
import { Facts, Notice } from "@/components/ui/page";
import { OnyxSelect } from "@/components/ui/select";
import { TooltipProvider, WithTooltip } from "@/components/ui/tooltip";
import { copyText } from "@/lib/clipboard";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAccount } from "@/lib/account";
import {
  canSubmitReport, coverageLabel, features, prepareReport, reportWindows, sourceLabels, supportConsole, supportError, supportReference, symptoms,
  type LocalSource, type PreparedReport, type Problem, type ReportHours, type ServerPreview,
} from "@terminalx/portable/supportReports";

const LABEL = "grid gap-1.5 text-body font-medium text-foreground";
const words = (part: string) => { const text = part.replaceAll("-", " "); return text.charAt(0).toUpperCase() + text.slice(1); };
const moment = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

import {
  consumePendingSupportReportOpen,
  openSupportReport,
  SUPPORT_REPORT_OPEN_EVENT,
} from "@/lib/supportReportDialog";

export { openSupportReport };

export function SupportReportDialog() {
  const [open, setOpen] = useState(() => consumePendingSupportReportOpen());
  const [retainAttempt, setRetainAttempt] = useState(false);
  const account = useAccount();
  const revision = account.status.state === "signed-in" ? account.status.context?.revision : undefined;
  useEffect(() => {
    const show = () => {
      consumePendingSupportReportOpen();
      setOpen(true);
    };
    window.addEventListener(SUPPORT_REPORT_OPEN_EVENT, show);
    return () => window.removeEventListener(SUPPORT_REPORT_OPEN_EVENT, show);
  }, []);
  return <Dialog open={open} onOpenChange={(value) => { if (value) setOpen(true); }}>
    {(open || retainAttempt) && <ReportForm key={revision} revision={revision} close={(keepAttempt) => {
      setRetainAttempt(keepAttempt);
      setOpen(false);
    }} />}
  </Dialog>;
}

function ReportForm({ revision, close }: { revision?: string; close: (keepAttempt: boolean) => void }) {
  const [problem, setProblem] = useState<Problem>({ feature: "connection", symptom: "failed" });
  const [hours, setHours] = useState<ReportHours>(24);
  const [attach, setAttach] = useState(false);
  const [reference, setReference] = useState("");
  const [local, setLocal] = useState(false);
  const [server, setServer] = useState(false);
  const [preview, setPreview] = useState<PreparedReport & { proof?: string }>();
  const [receipt, setReceipt] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [copied, setCopied] = useState(false);
  const active = useRef(false);

  async function run(action: () => Promise<void>, context: "preview" | "submit" | "copy" = "submit") {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError(undefined);
    try { await action(); }
    catch (cause) {
      if (cause === "support_preview_expired" || cause === "support_scope_changed") { setPreview(undefined); setAttempted(false); }
      setError(supportError(cause, context));
    }
    finally { active.current = false; setBusy(false); }
  }

  const prepare = () => run(async () => {
    const input = attach ? { reference: reference.trim().toLowerCase(), server: false as const } : { to: Date.now(), hours, server };
    let proof: string | undefined;
    const result = await prepareReport(input,
      (request) => invoke<ServerPreview>("support_report_preview", { revision: revision ?? "", request }),
      async ({ from, to }) => {
        const source = await invoke<{ local: LocalSource; proof?: string }>("support_report_local", { revision: revision ?? null, from, to, selected: local });
        proof = source.proof;
        return source.local;
      }, { platform: "unknown", appVersion: await getVersion().catch(() => "unknown") },
    );
    setPreview({ ...result, proof });
    setError(result.error);
  }, "preview");

  const submit = () => run(async () => {
    if (!preview?.key || !revision || !canSubmitReport(preview, attach)) return;
    setAttempted(true);
    const result = await invoke<{ reference: string }>("support_report_submit", {
      revision,
      proof: preview.proof,
      request: { v: 1, key: preview.key, problem: attach ? undefined : problem, local: preview.local },
    });
    if (!supportReference.test(result.reference)) throw new Error("unavailable");
    setReceipt(result.reference);
  });

  const coverage = preview && coverageLabel(preview.local, preview);
  const dismiss = () => close(attempted && !receipt);

  return <DialogContent width={preview && !receipt ? "max-w-[41rem]" : undefined} onEscapeKeyDown={(event) => { event.preventDefault(); if (!busy) dismiss(); }}
    onPointerDownOutside={(event) => event.preventDefault()} showClose={false}>
    <DialogHeader>
      <DialogTitle>{receipt ? "Report delivered" : "Send a support report"}</DialogTitle>
      <DialogDescription>{receipt
        ? "Keep this reference: it is how support finds the report."
        : preview ? "Read what will be sent. Nothing has left this computer yet." : "Connection problems, told to TerminalX Support. You see everything before it is sent."}</DialogDescription>
    </DialogHeader>
    {receipt ? <>
      <div className="flex items-center gap-2">
        <code className="min-w-0 select-all break-all font-mono text-code text-foreground">{receipt}</code>
        <TooltipProvider><WithTooltip label={copied ? "Copied" : "Copy reference"}>
          <Button variant="ghost" size="icon-sm" aria-label="Copy reference" onClick={() => { void copyText(receipt).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); }, () => setError("Could not copy the reference. Select it and copy it.")); }}><CopySwap copied={copied} className="size-4" /></Button>
        </WithTooltip></TooltipProvider>
      </div>
      <p className="mt-3 text-support text-muted-foreground">To include another device, open Send a support report on that device, turn on Add to a report and enter this reference. The report is deleted after 30 days.</p>
      {error && <p role="alert" className="mt-3 text-body text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="secondary" onClick={() => { void openExternalWebUrl(supportConsole).catch(() => setError("Open Support reports at console.terminalx.ai to manage this report.")); }}>Manage report</Button>
        <Button onClick={dismiss}>Done</Button>
      </DialogFooter>
    </> : <>
      {!preview && <fieldset disabled={busy} className="grid gap-5 text-body">
        {attach ? <label className={LABEL}>Support reference<input autoFocus className="tx-field h-9 rounded-[11px] bg-transparent px-3 font-mono text-code font-normal outline-none" value={reference} onChange={(event) => setReference(event.target.value)} maxLength={36} /></label> :
          <div className="grid gap-4 sm:grid-cols-2">
            <div className={`${LABEL} sm:col-span-2`}><span id="support-feature">Where is the problem?</span><OnyxSelect aria-labelledby="support-feature" disabled={busy} value={problem.feature} onValueChange={(feature) => setProblem({ ...problem, feature: feature as Problem["feature"] })} options={features.map((part) => ({ value: part, label: words(part) }))} /></div>
            <div className={LABEL}><span id="support-symptom">What happened?</span><OnyxSelect aria-labelledby="support-symptom" disabled={busy} value={problem.symptom} onValueChange={(symptom) => setProblem({ ...problem, symptom: symptom as Problem["symptom"] })} options={symptoms.map((part) => ({ value: part, label: words(part) }))} /></div>
            <div className={LABEL}><span id="support-window">When?</span><OnyxSelect aria-labelledby="support-window" disabled={busy} value={String(hours)} onValueChange={(value) => setHours(Number(value) as ReportHours)} options={reportWindows.map((part) => ({ value: String(part), label: part === 168 ? "Last 7 days" : part === 24 ? "Last 24 hours" : "Last hour" }))} /></div>
          </div>}
        <div className="grid gap-2.5">
          <span className="font-medium text-foreground">What to include</span>
          <Checkbox checked={local} disabled={busy} onChange={setLocal} label="This desktop’s runtime connections" className="gap-2 text-foreground">This desktop’s runtime connections</Checkbox>
          {!attach && <Checkbox checked={server} disabled={busy} onChange={setServer} label="Server events for this account" className="gap-2 text-foreground">Server events for this account</Checkbox>}
          <p className="text-muted-foreground">Times, app versions and event types can show when you used TerminalX. Prompts, raw logs and terminal output are never in it.</p>
        </div>
        <Checkbox checked={attach} disabled={busy} onChange={setAttach} label="Add to a report" className="gap-2">Add to a report I already sent</Checkbox>
      </fieldset>}
      {preview && <div className="space-y-4">
        <Facts className="text-body" facts={[
          !attach && { label: "Problem", value: `${words(problem.feature)}, ${problem.symptom}` },
          { label: "Time", value: <><time dateTime={new Date(preview.from).toISOString()}>{moment(preview.from)}</time> to <time dateTime={new Date(preview.to).toISOString()}>{moment(preview.to)}</time></> },
          { label: "Desktop connections", value: <>{sourceLabels[preview.local.status]}{preview.local.truncated ? " (limited to newest events)" : ""}{coverage && <span className="block text-muted-foreground">{coverage}</span>}</> },
          { label: "Account server events", value: <>{attach ? "Unchanged from the original report" : sourceLabels[preview.server.status]}{preview.server.truncated ? " (limited to newest events)" : ""}</> },
          { label: "Not in it", value: "Earlier runs of this app, and organization and relay service events" },
        ]} />
        {attach && !canSubmitReport(preview, attach) && <Notice tone="attention">This attachment needs device events. Edit the draft and include this desktop’s runtime connections.</Notice>}
        {!attach && <p className="text-support text-muted-foreground">The problem was on your phone? Send this, then add the phone to it from the phone.</p>}
        <details className="text-support text-muted-foreground"><summary className="cursor-pointer rounded outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">Review diagnostic fields</summary><pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-well p-3 font-mono text-code scrollbar-thin">{JSON.stringify({ desktop: preview.local, ...(!attach && { server: preview.server }) }, null, 2)}</pre></details>
      </div>}
      {error && <p role="alert" className="mt-4 text-body text-destructive">{error}</p>}
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={dismiss}>{attempted ? "Close" : "Cancel"}</Button>
        {preview ? <>
          {!attempted && <Button variant="secondary" disabled={busy} onClick={() => { setPreview(undefined); setError(undefined); }}>Edit draft</Button>}
          <Button variant="secondary" disabled={busy} title="Share it only with the person who should have it." onClick={() => void run(async () => {
            const { from, to, local, proof } = preview;
            await invoke("support_report_copy", {
              revision,
              proof,
              draft: { from, to, local, problem: attach ? undefined : problem },
            });
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }, "copy")}><CopySwap copied={copied} />Copy local report</Button>
          <Button disabled={busy || !canSubmitReport(preview, attach)} onClick={() => void submit()}>{attempted ? "Retry same report" : "Send to TerminalX Support"}</Button>
        </> : <Button disabled={busy || (attach && !supportReference.test(reference.trim().toLowerCase()))} onClick={() => void prepare()}>Prepare preview</Button>}
      </DialogFooter>
    </>}
  </DialogContent>;
}
