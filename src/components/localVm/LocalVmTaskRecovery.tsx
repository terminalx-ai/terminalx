import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { localVmModelLabel, localVmRequest, taskFinished } from "@/lib/localVm";
import type { LocalVmTask } from "@/types/localVm";
import { localVmFieldClass } from "./fields";
import { loadRecovery, recoveryAcknowledged, recoveryInstructionsError, recoveryStorageKey, type PendingLocalVmRecovery } from "./recovery";
import { reconcileLocalVmState } from "./useLocalVmState";

export function LocalVmTaskRecovery({ task, busy, readOnly, run }: {
  task: LocalVmTask; busy: boolean; readOnly: boolean;
  run: (label: string, action: () => Promise<void>) => Promise<void>;
}) {
  const [saved] = useState(() => {
    try { return { pending: loadRecovery(task.target), error: null }; }
    catch (error) { return { pending: null, error: errorMessage(error) }; }
  });
  const [pending, setPending] = useState<PendingLocalVmRecovery | null>(saved.pending);
  const [text, setText] = useState(saved.pending?.request.text ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const acknowledged = pending ? recoveryAcknowledged(task, pending) : false;
  const instructionsError = recoveryInstructionsError(text, task.input.prompt);
  const storageKey = recoveryStorageKey(task.target);

  useEffect(() => {
    if (!acknowledged) return;
    try { localStorage.removeItem(storageKey); setPending(null); setText(""); setConfirmed(false); setOpen(false); setError(null); }
    catch (error) { setError(`Recovery is acknowledged in retained history, but its saved request could not be cleared: ${errorMessage(error)}`); }
  }, [acknowledged, storageKey]);

  if (task.status !== "outcomeUnknown" && !pending && !saved.error) return null;
  const maySend = !busy && !readOnly && !saved.error && !taskFinished(task.status) && !!task.providerConversationId && (!!pending || task.status === "outcomeUnknown");

  async function sendRecovery() {
    if (!maySend || !confirmed || instructionsError) return;
    await run("Requesting interrupted task recovery", async () => {
      setError(null);
      try {
        let retry = pending;
        if (!retry) {
          retry = { afterSeq: task.lastEventSeq, request: { target: task.target, text, idempotencyKey: crypto.randomUUID(), confirm: true } };
          // Storage must succeed before calling the backend. RPC success alone never clears this record.
          localStorage.setItem(storageKey, JSON.stringify(retry));
          setPending(retry);
        }
        await localVmRequest("task.recover", retry.request);
      } catch (error) { setError(errorMessage(error)); }
    });
  }

  return <section aria-label="Interrupted task recovery" className="space-y-2 border-s-2 border-warning ps-3">
    {pending ? <p role="status">Recovery acknowledgment pending. Your new instructions may have arrived; they are kept, unchanged, until the task’s history says so.</p> : null}
    {saved.error ? <p role="alert" className="text-destructive">{saved.error}</p> : null}
    <Button size="xs" variant="secondary" disabled={busy || readOnly || !!saved.error} onClick={() => { setConfirmed(false); setOpen(true); }}>{pending ? "Review saved recovery request…" : "Resolve interrupted task…"}</Button>
    {pending ? <Button size="xs" variant="ghost" disabled={busy} onClick={() => void reconcileLocalVmState()}>Check recovery acknowledgment</Button> : null}
    {error && !open ? <p role="alert" className="text-destructive">{error}</p> : null}
    <Dialog open={open} onOpenChange={setOpen}><DialogContent>
      <DialogHeader><DialogTitle>Resolve interrupted task</DialogTitle><DialogDescription>The task stopped and nobody knows how far it got. Look at what it already did, then tell it how to go on. Its first message is never sent again.</DialogDescription></DialogHeader>
      <div className="space-y-4 text-body">
        <label className="block space-y-1.5 font-medium text-foreground"><span>New recovery instructions</span><textarea className={`${localVmFieldClass} font-normal`} rows={4} value={text} disabled={busy || !!pending || readOnly} onChange={(event) => setText(event.target.value)} /></label>
        {text && instructionsError ? <p role="alert" className="text-destructive">{instructionsError}</p> : null}
        <p className="text-muted-foreground">Goes on in the same conversation with {task.input.harness} · {localVmModelLabel(task.input.model)} · {task.input.effort ?? "default effort"} · {task.input.permissionMode}.{!task.providerConversationId && " That conversation was not kept, so this task cannot be recovered."}</p>
        {pending ? <p className="break-all text-warning">Saved recovery key: {pending.request.idempotencyKey}. Retrying sends exactly the same instructions. A reply alone does not mean it recovered.</p> : null}
        <Checkbox checked={confirmed} disabled={busy || readOnly} onChange={setConfirmed} label="I looked at what it already did. Send only these new instructions, to the same conversation." className="items-start gap-2.5 text-foreground"><span className="-mt-0.5">I looked at what it already did. Send only these new instructions, to the same conversation.</span></Checkbox>
        {error ? <p role="alert" className="text-destructive">{error}</p> : null}
        <details className="text-muted-foreground"><summary className="cursor-pointer hover:text-foreground">If its process may still be running</summary>
          <p className="mt-2">Then the guest OS has to start again first. TerminalX refuses to recover on the same start.</p>
          <p className="mt-2 break-all font-mono">{task.target.environmentId} / {task.target.generation} / {task.target.workspaceId} / {task.target.taskId}</p>
          <p className="break-all font-mono">Provider resume ID: {task.providerConversationId ?? "Not retained; recovery is unavailable"}</p>
        </details>
      </div>
      <DialogFooter><Button variant="ghost" onClick={() => setOpen(false)}>Close</Button><Button disabled={!maySend || !confirmed || !!instructionsError} onClick={() => void sendRecovery()}>{pending ? "Retry same recovery request" : "Confirm recovery instructions"}</Button></DialogFooter>
    </DialogContent></Dialog>
  </section>;
}
