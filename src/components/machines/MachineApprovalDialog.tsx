import { useEffect } from "react";
import { isMac, thisComputer } from "@/lib/platform";
import { Check, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { approveMachine, bootMachineHost, clearMachineHostError, setMachineHostError, declineMachine, refreshMachineHost, setMachinesKeepAwake, useMachineHost } from "@/lib/machines";
import { MachineHostError } from "./MachineHostError";
import type { PendingComputer } from "@/types/machines";
import { FingerprintBox, PlatformIcon } from "./machineText";

const ABLE = [
  `Start, steer and stop sessions in ${thisComputer}’s projects`,
  "Open terminals and read or change files in those projects",
  `Commit, push and open pull requests with ${thisComputer}’s git sign-in`,
];

// Owner decision 2 (2026-11-15): what TerminalX offers it, and a plain line on what a shell can reach.
const NOT_OFFERED = [
  `Use ${thisComputer}’s built-in browser, computer use or dictation`,
  `Pair other computers or change who may operate ${thisComputer}`,
];

/** Screen 21.05, app-wide: it opens by itself while a computer waits for Allow, and goes when the request ends. */
export function MachineApprovalHost() {
  const host = useMachineHost();
  useEffect(() => {
    void bootMachineHost();
  }, []);
  const pending = host.view?.status?.pending ?? null;
  if (!pending) return null;
  // A new request is a new dialog: nothing from the last one carries over.
  return <MachineApprovalDialog key={pending.requestId} request={pending} />;
}

export function MachineApprovalDialog({ request }: { request: PendingComputer }) {
  const host = useMachineHost();
  const keepAwake = host.view?.keepAwake ?? true;
  const decline = () => {
    if (!host.busy) void declineMachine(request.requestId);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // Closing it is an answer: the computer was not allowed. Block dismissal while an approval or decline is in flight.
        if (!open && !host.busy) decline();
      }}
    >
      <DialogContent width="max-w-[500px]" showClose={false} className="p-0" data-testid="machine-approval">
        <header className="flex items-start gap-3 px-6 pb-4 pt-6">
          <PlatformIcon platform={request.platform} className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div className="min-w-0">
            <DialogTitle className="text-base font-semibold tracking-tight">Let {request.label} operate {thisComputer}?</DialogTitle>
            <DialogDescription className="mt-0.5 text-sm text-muted-foreground">
              It asked to pair a moment ago, {request.transport === "relay" ? "through TerminalX Relay" : "over this network"}.
            </DialogDescription>
          </div>
        </header>
        <div className="grid gap-4 px-6 pb-5">
          <FingerprintBox fingerprint={request.fingerprint} caption={`Allow only if ${request.label} shows the same one`} />
          <section className="grid gap-2" aria-label="It will be able to">
            <div className="text-sm font-medium">It will be able to</div>
            <ul className="grid gap-1.5 text-sm text-muted-foreground">
              {ABLE.map((item) => (
                <li key={item} className="flex items-start gap-2.5">
                  <Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </section>
          <section className="grid gap-2" aria-label="TerminalX won't let it">
            <div className="text-sm font-medium">TerminalX won’t let it</div>
            <ul className="grid gap-1.5 text-sm text-muted-foreground">
              {NOT_OFFERED.map((item) => (
                <li key={item} className="flex items-start gap-2.5">
                  <X className="mt-0.5 size-4 shrink-0 text-faint" aria-hidden />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
            <p className="text-sm text-muted-foreground">Its terminals and agents run as you, so they can reach anything your account can.</p>
          </section>
          <label className="flex items-center gap-3">
            <span className="text-sm">Keep {thisComputer} awake while it is connected{!isMac && <span className="block text-xs text-muted-foreground">Available on macOS only.</span>}</span>
            <Switch
              className="ml-auto"
              aria-label={`Keep ${thisComputer} awake while it is connected`}
              disabled={!isMac}
              checked={isMac && keepAwake}
              onCheckedChange={(enabled) => void setMachinesKeepAwake(enabled)}
            />
          </label>
          {host.error && (
            <MachineHostError
              error={host.error}
              onRestarted={() => {
                clearMachineHostError();
                void refreshMachineHost();
              }}
              onFailed={setMachineHostError}
            />
          )}
        </div>
        <footer className="flex items-center gap-2 px-6 pb-5">
          <span className="min-w-0 flex-1 text-xs text-muted-foreground">You can revoke it later in Settings → Updates and devices → Machines and SSH.</span>
          <Button variant="secondary" disabled={host.busy} onClick={decline}>
            Don’t allow
          </Button>
          <Button variant="accent" disabled={host.busy} onClick={() => void approveMachine(request.requestId)}>
            Allow
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
