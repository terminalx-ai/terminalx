import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Notice } from "@/components/ui/page";
import { Kbd } from "@/components/ui/tooltip";
import { errorMessage } from "@/lib/api";
import { externalMcp, type OutsideAccess, type SignInRequest } from "@/lib/externalMcp";
import { refreshExternalMcpStatus, setExternalMcpStatus, useExternalMcpStatus } from "@/lib/externalMcpStatus";
import { chosenAccess, destinationName, knownDestination, NO_ACCESS } from "@/lib/outsideApps";
import { AccessChoice } from "./AccessChoice";

/** A question that has just come up takes no press for this long, so a click meant for what was there before cannot answer it. */
const ARM_MS = 500;

/** Asks, wherever the person is in TerminalX, about an app that signs in from outside (`external_mcp_changed`). */
export function SignInRequestHost() {
  const status = useExternalMcpStatus();
  const request = status?.signInRequests?.[0] ?? null;
  // What went wrong stays to be read after its question is gone.
  const [failed, setFailed] = useState<{ app: string; why: string } | null>(null);
  if (failed) return <NotLetIn app={failed.app} why={failed.why} onClose={() => setFailed(null)} />;
  if (!request) return null;
  return <SignInQuestion key={request.id} request={request} more={(status?.signInRequests?.length ?? 1) - 1} onFailed={(why) => setFailed({ app: request.clientName, why })} />;
}

function SignInQuestion({ request, more, onFailed }: { request: SignInRequest; more: number; onFailed: (why: string) => void }) {
  const known = knownDestination(request.goesTo);
  // An app nobody here knows starts with the least; the person can still give it more.
  const [access, setAccess] = useState<OutsideAccess>(() => (known ? chosenAccess() : NO_ACCESS));
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const sent = useRef(false);
  const content = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setArmed(true), ARM_MS);
    return () => window.clearTimeout(timer);
  }, []);
  // It runs out by itself; then there is nothing left to answer.
  useEffect(() => {
    const timer = window.setTimeout(() => { void refreshExternalMcpStatus(); }, Math.max(0, request.expiresAt * 1000 - Date.now()) + 1000);
    return () => window.clearTimeout(timer);
  }, [request.expiresAt]);

  const answer = useCallback(async (number: number | null) => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    try {
      setExternalMcpStatus(await externalMcp.answerSignIn(request.id, number, access));
    } catch (error) {
      onFailed(errorMessage(error));
      void refreshExternalMcpStatus();
    }
  }, [access, onFailed, request.id]);

  return (
    <Dialog open>
      <DialogContent ref={content} data-testid="sign-in-request" showClose={false} width="max-w-[27rem]" tabIndex={-1}
        onOpenAutoFocus={(event) => { event.preventDefault(); content.current?.focus(); }}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => { event.preventDefault(); void answer(null); }}>
        <DialogTitle className="text-base font-semibold text-foreground">Let <span className="break-words">{request.clientName}</span> use TerminalX?</DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">
          It signs in from a page in your browser. The access goes to <span className="[overflow-wrap:anywhere] text-foreground">{destinationName(request.goesTo)}</span>.
        </DialogDescription>
        <div className="mt-4 flex flex-col gap-5">
          {!known && <Notice tone="attention" title="TerminalX does not know this app">Go on only if you started this sign-in yourself.</Notice>}
          <AccessChoice access={access} onChange={setAccess} disabled={busy} />
          <div>
            <p className="text-sm font-medium text-foreground">Which number does the page show?</p>
            <div role="group" aria-label="Which number does the page show?" className="mt-2 grid grid-cols-3 gap-2">
              {request.numbers.map((number) => (
                <Button key={number} variant="outline" disabled={!armed || busy} onClick={() => void answer(number)} className="h-16 text-2xl font-semibold tabular-nums">{number}</Button>
              ))}
            </div>
            <p className="mt-2 text-xs text-muted-foreground">Press it to let the app in. Any other number refuses it.</p>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-faint">{more > 0 ? `${more} more after this` : "You can take it back in Settings, MCP servers."}</p>
          <Button variant="ghost" disabled={busy} onClick={() => void answer(null)}>Refuse<Kbd>Esc</Kbd></Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function NotLetIn({ app, why, onClose }: { app: string; why: string; onClose: () => void }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent width="max-w-[27rem]">
        <DialogTitle className="text-base font-semibold text-foreground">{app} was not let in</DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">{why}</DialogDescription>
        <div className="mt-5 flex justify-end"><Button variant="accent" onClick={onClose}>Close</Button></div>
      </DialogContent>
    </Dialog>
  );
}
