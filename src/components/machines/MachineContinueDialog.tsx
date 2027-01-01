import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { SkeletonRows } from "@/components/ui/SurfaceState";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SessionAgentControls } from "@/components/session/SessionAgentControls";
import { errorMessage } from "@/lib/api";
import { continuationPrompt, type ContextMode, type ContinuationContext } from "@/lib/continuation";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { launchSettingsOf, useSessionAgent, type LaunchSettings } from "@/lib/useSessionAgent";
import { useSessionStore } from "@/lib/sessions";
import { selectSessionTab } from "@/lib/terminal";
import type { TabEntry } from "@/types/session";

/**
 * Continue in a new tab, for a machine session (PRO-408): a new agent tab in
 * the same session on the machine, handed the context of `source`'s
 * conversation. The context is read on the machine (`session.prepareContinuation`),
 * so its transcript path is one the new tab's agent can open there; the tab
 * is added (`session.addTab`) and sent the handoff as any message to it is.
 * The agent, model, effort and mode are the machine's, as its "+" offers
 * them; nothing chosen here is saved as a preference.
 *
 * Mounted afresh for each opening. Once the tab exists the handoff is sent
 * once: a send that fails leaves the tab open, never a second tab.
 */
export function MachineContinueDialog({ cloud, source, onClose }: { cloud: CloudSessionModel; source: TabEntry; onClose: () => void }) {
  const name = cloud.machine?.name ?? "the machine";
  const client = cloud.client;
  const runtimeSessionId = cloud.backend.logSessionId;
  const [context, setContext] = useState<ContinuationContext | null>(null);
  const [mode, setMode] = useState<ContextMode>("focused");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [starting, setStarting] = useState(false);
  // The tab the handoff went to, or was meant for: it is never made twice.
  const [made, setMade] = useState<string | null>(null);
  const startingRef = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  // The agents are the machine's: those its runtime offers, each available there.
  const { harnesses: known } = useSessionStore();
  const harnesses = useMemo(
    () => known.filter((harness) => cloud.agents.some((agent) => agent.id === harness.id)).map((harness) => ({ ...harness, available: true })),
    [cloud.agents, known],
  );
  const [launch, setLaunch] = useState<LaunchSettings>(() => launchSettingsOf(source));
  const selection = useSessionAgent(harnesses, false, client, { value: launch, onChange: setLaunch });

  const generation = cloud.backend.generation;
  useEffect(() => {
    let canceled = false;
    setLoading(true);
    setError(null);
    setContext(null);
    if (!client) {
      setError(`Continue in a new tab works once ${name} is connected.`);
      setLoading(false);
      return;
    }
    void client.prepareContinuation(runtimeSessionId, source.id).then(
      (prepared) => { if (!canceled) setContext(prepared); },
      (e) => { if (!canceled) setError(`Could not prepare context on ${name}: ${errorMessage(e)}`); },
    ).finally(() => { if (!canceled) setLoading(false); });
    return () => { canceled = true; };
  }, [client, runtimeSessionId, source.id, attempt, generation, name]);

  const close = () => {
    if (!active.current) return;
    active.current = false;
    onClose();
  };

  const start = async () => {
    if (startingRef.current || !context || !selection.harness) return;
    const blocked = cloud.backend.sendHeldReason ?? cloud.backend.readOnlyReason;
    if (blocked) {
      setError(blocked);
      return;
    }
    startingRef.current = true;
    setStarting(true);
    setError(null);
    try {
      const prompt = continuationPrompt(context, mode);
      let tabId = made;
      if (!tabId) {
        const added = await cloud.addAgentTab({ agent: selection.harness.id, model: selection.modelId || undefined, effort: selection.effort, mode: selection.mode });
        if (!added) throw new Error(`${name} did not name the new tab.`);
        tabId = added;
        setMade(added);
      }
      await cloud.backend.send(tabId, prompt, []);
      selectSessionTab(cloud.backend.key, { kind: "agent", id: tabId });
      close();
    } catch (e) {
      if (active.current) setError(errorMessage(e));
    } finally {
      startingRef.current = false;
      if (active.current) setStarting(false);
    }
  };

  const agentName = selection.harness?.name ?? "the agent";
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !starting) close(); }}>
      <DialogContent width="max-w-[30rem]" showClose={!starting} onEscapeKeyDown={(e) => e.stopPropagation()}>
        <div data-testid="machine-continue" className="contents">
          <DialogHeader>
            <DialogTitle className="pe-8 text-heading font-semibold">Continue in a new tab</DialogTitle>
            <DialogDescription className="text-support text-muted-foreground">A new agent on {name} picks up where this conversation is. This tab stays open.</DialogDescription>
          </DialogHeader>
          {loading ? (
            <div role="status"><span className="text-support text-muted-foreground">Preparing context on {name}…</span><SkeletonRows rows={2} className="-mx-2" /></div>
          ) : context && (
            <div className="grid gap-5">
              <div role="group" aria-label="New tab settings" className="grid gap-1.5">
                <span className="text-body font-medium text-foreground">Agent</span>
                <div className="flex min-w-0 items-center gap-1.5"><SessionAgentControls selection={selection} disabled={starting || !!made} fill /></div>
              </div>
              <div className="grid gap-1.5">
                <span className="text-body font-medium text-foreground">What it reads first</span>
                <Segmented<ContextMode>
                  aria-label="Context"
                  value={mode}
                  onChange={setMode}
                  disabled={starting}
                  className="justify-self-start"
                  options={[
                    { value: "focused", label: "Recent context" },
                    { value: "full", label: "Full transcript", disabled: !context.transcriptPath },
                  ]}
                />
                <p className="text-support text-muted-foreground">
                  {mode === "focused" ? "The latest messages and the workspace. It looks further back only when it needs to." : `The whole saved conversation on ${name}. Slower to start, and it uses more context.`}
                  {!context.transcriptPath && <> <span>{context.fullUnavailableReason ?? "The full transcript is not available."}</span></>}
                  {context.partialCapture && " Older content is left out."}
                </p>
              </div>
            </div>
          )}
          {starting && <p role="status" className="mt-4 text-support text-muted-foreground">{made ? `Sending the handoff to ${agentName} on ${name}…` : `Opening a new tab on ${name}…`}</p>}
          {error && <p role="alert" className="mt-4 text-body break-words text-destructive">{error}</p>}
          {made && !starting && error && <p className="mt-1 text-support text-muted-foreground">The new tab is open. Try again to send it the handoff, or open it to check.</p>}
          <DialogFooter>
            <Button variant="ghost" disabled={starting} onClick={() => { if (made) selectSessionTab(cloud.backend.key, { kind: "agent", id: made }); close(); }}>{made ? "Open the new tab" : "Cancel"}</Button>
            {!loading && !context
              ? <Button onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
              : <Button busy={starting} disabled={loading || !context || !selection.harness || !cloud.connected} onClick={() => void start()}>{made ? "Send the handoff" : "Continue"}</Button>}
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
