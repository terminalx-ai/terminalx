import { useCallback, useEffect, useRef, useState } from "react";
import { ThisComputer, thisComputer } from "@/lib/platform";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/page";
import { errorMessage } from "@/lib/api";
import { signIn, useAccount } from "@/lib/account";
import { cn } from "@/lib/cn";
import { machinesApi } from "@/lib/machines";
import type { AccountMachine, MachineAccountDirectory } from "@/types/machines";
import { PlatformIcon, osLabel, seenText } from "./machineText";
import { PairingCheck } from "./PairingCheck";
import { failureCopy, type MachinePairing } from "./useMachinePairing";

/** Why `machines_account_request` stopped, by the prefix the command refuses with. */
export function requestFailure(message: string, name: string): string {
  const code = message.split(":")[0];
  switch (code) {
    case "machine_offline":
      return `${name} is not online. Open TerminalX on it, or wait until it is back, then try again.`;
    case "machine_not_available":
      return `Remote operation is off on ${name}. Turn on letting other computers operate it there, in Settings → Updates and devices → Machines and SSH.`;
    case "grant_refused":
      return `${name} did not give ${thisComputer} a pairing grant. Try again, or use a pairing code.`;
    case "grant_expired":
      return `${name} did not answer within five minutes. Check that TerminalX is open there, then try again.`;
    case "key_mismatch":
      return `${name}’s answer did not match the key the account lists for it, so ${thisComputer} did not use it. Pair with a code from ${name} instead.`;
    case "not_signed_in":
      return "Sign in to your TerminalX account to connect through it.";
    default:
      return message;
  }
}

function rowLine(machine: AccountMachine): string {
  const system = [machine.platform ? osLabel({ family: machine.platform, version: null }) : null, machine.environmentKind === "ssh" ? "headless" : null].filter(Boolean).join(" · ");
  const where = machine.platform === "macos" ? "that Mac" : "that computer";
  if (machine.thisMac) return ThisComputer;
  if (machine.availability === "notAvailable") return `Remote operation is off on ${where}. Turn it on there in Settings → Updates and devices → Machines and SSH.`;
  if (machine.availability === "offline") return machine.lastSeenAt ? `Offline · last seen ${seenText(machine.lastSeenAt)}` : "Offline";
  return [system, "online now"].filter(Boolean).join(" · ");
}

type Asking = { hostId: string; name: string; grantRequestId: string | null; error: string | null };

/**
 * Screen 21.03: the computers on this Mac's TerminalX account. Connect asks
 * that computer for a one-time grant; its sealed offer comes back as a code,
 * and from there it pairs as a pasted code does: the fingerprint here, Allow
 * there.
 */
export function AccountTab({ pairing, onClose, onDone, onUseCode }: { pairing: MachinePairing; onClose: () => void; onDone: () => void; onUseCode: () => void }) {
  // The directory says whether an account is signed in; a sign-in or sign-out here reads it again.
  const signedIn = !!useAccount().status.identity;
  const [directory, setDirectory] = useState<MachineAccountDirectory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const finished = useRef<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setDirectory(await machinesApi.accountList());
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, signedIn]);

  const { step } = pairing;
  // Read by the unmount cleanup and by a request that answers late.
  const askingNow = useRef(asking);
  askingNow.current = asking;
  const stepNow = useRef(step);
  stepNow.current = step;
  const mounted = useRef(true);
  // Each Connect outdates the ones before: a late answer to an old one is dropped.
  const attempt = useRef(0);

  // The grant is consumed once paired, and revoked when the pairing ended for good. A failure
  // that offers Try again keeps it: the retry pairs with the same code, and a revocation could
  // remove the computer the retry paired. Back, close and leaving the tab revoke it then.
  useEffect(() => {
    const grant = asking?.grantRequestId;
    if (!grant || finished.current === grant) return;
    const paired = step.kind === "paired";
    const ended = step.kind === "fault" || (step.kind === "failed" && !failureCopy(step.reason, asking.name).retry);
    if (paired || ended) {
      finished.current = grant;
      void machinesApi.accountFinish(grant, paired).catch(() => undefined);
      if (paired) void load();
    }
  }, [asking?.grantRequestId, asking?.name, step, load]);

  /** Revoke a grant that was not used. */
  const dropGrant = (grant: string) => {
    if (finished.current === grant) return;
    finished.current = grant;
    void machinesApi.accountFinish(grant, false).catch(() => undefined);
  };

  const connect = async (machine: AccountMachine) => {
    const mine = ++attempt.current;
    setAsking({ hostId: machine.hostId, name: machine.name, grantRequestId: null, error: null });
    try {
      const offer = await machinesApi.accountRequest(machine.hostId);
      // The person left the tab, closed the dialog or went back meanwhile: never pair with it.
      if (!mounted.current || attempt.current !== mine || askingNow.current?.hostId !== machine.hostId) {
        dropGrant(offer.grantRequestId);
        return;
      }
      setAsking({ hostId: machine.hostId, name: machine.name, grantRequestId: offer.grantRequestId, error: null });
      await pairing.changeCode(offer.code);
    } catch (e) {
      if (!mounted.current || attempt.current !== mine) return;
      const message = errorMessage(e);
      if (message.startsWith("cancelled")) setAsking(null);
      else setAsking({ hostId: machine.hostId, name: machine.name, grantRequestId: null, error: requestFailure(message, machine.name) });
    }
  };

  /** Stop asking, or drop a grant that was not used: an unused grant is revoked, never left to expire. */
  const letGo = () => {
    const current = askingNow.current;
    if (!current || current.error) return;
    attempt.current++;
    const grant = current.grantRequestId;
    if (!grant) void machinesApi.accountCancel().catch(() => undefined);
    else if (stepNow.current.kind !== "paired") dropGrant(grant);
  };
  const letGoNow = useRef(letGo);
  letGoNow.current = letGo;

  // Escape, the close button and switching tabs unmount this tab: stop the request and drop the grant.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      letGoNow.current();
    };
  }, []);

  const cancelAsking = () => {
    letGo();
    pairing.cancel();
    askingNow.current = null;
    setAsking(null);
  };

  const close = () => {
    letGo();
    onClose();
  };

  // Pairing with the grant's offer: the same fingerprint and Allow as a pasted code.
  if (asking?.grantRequestId) {
    return <AccountPairing pairing={pairing} name={asking.name} onBack={cancelAsking} onClose={close} onDone={onDone} />;
  }

  let body;
  if (directory?.signedIn === false) {
    body = (
      <div className="flex flex-col items-start gap-2 py-2" data-testid="account-sign-in">
        <div className="text-body font-medium">Sign in to see the computers on your account</div>
        <p className="text-body text-muted-foreground">They are listed here by name, ready to connect. Without an account, use a code from the other computer.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="accent" onClick={() => void signIn().catch(() => undefined)}>Sign in</Button>
          <Button variant="ghost" onClick={onUseCode}>Use a pairing code</Button>
        </div>
      </div>
    );
  } else if (error) {
    body = (
      <Notice tone="failed" title="Could not read your account’s computers" action={<Button size="sm" variant="secondary" onClick={() => void load()}>Try again</Button>}>{error}</Notice>
    );
  } else if (!directory) {
    body = <div className="flex items-center gap-2 text-body text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Reading your account…</div>;
  } else if (directory.installation !== "ready") {
    body = (
      <p role="status" className="text-body text-muted-foreground">
        {directory.installation === "approvalRequired"
          ? `Your account has not approved ${thisComputer} yet. Approve it from a device that is already signed in, then reopen this tab.`
          : `Your account asks ${thisComputer} to sign in again. Sign out and in under Settings → Account, then reopen this tab.`}
      </p>
    );
  } else {
    const others = directory.machines.filter((machine) => !machine.thisMac);
    const firstOnline = others.find((machine) => machine.availability === "online" && !machine.paired)?.hostId;
    body =
      others.length === 0 ? (
        <p className="text-body text-muted-foreground" data-testid="account-empty">
          No other computer is signed in as {directory.email}. Sign in to TerminalX on it with that address, or pair it with a code.
        </p>
      ) : (
        <ul className="flex flex-col" aria-label="Computers on your account">
          {others.map((machine) => {
            const dim = machine.availability !== "online";
            const mine = asking?.hostId === machine.hostId;
            return (
              <li key={machine.hostId} className="flex min-h-12 items-center gap-3 py-1.5" data-testid="account-machine" data-availability={machine.availability}>
                <PlatformIcon platform={machine.platform} className="size-5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className={cn("truncate text-body font-medium", dim && "text-muted-foreground")}>{machine.name}</div>
                  <div className={cn("text-body", mine && asking?.error ? "text-destructive" : "text-muted-foreground")}>
                    {mine && asking?.error ? asking.error : mine ? `Asking ${machine.name} for a one-time grant…` : rowLine(machine)}
                  </div>
                </div>
                {machine.paired ? (
                  <span className="shrink-0 text-support whitespace-nowrap text-faint">In your machines</span>
                ) : machine.availability === "notAvailable" ? (
                  <span className="shrink-0 text-support whitespace-nowrap text-faint">Not available</span>
                ) : machine.availability === "offline" ? (
                  <span className="shrink-0 text-support whitespace-nowrap text-faint">Offline</span>
                ) : mine && !asking?.error ? (
                  <Button size="sm" variant="ghost" onClick={cancelAsking}>
                    <ProcessingMark size="icon" tone="current" decorative /> Cancel
                  </Button>
                ) : (
                  <Button size="sm" variant={machine.hostId === firstOnline ? "accent" : "secondary"} disabled={!!asking && !asking.error} onClick={() => void connect(machine)}>
                    {mine ? "Try again" : "Connect"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      );
  }

  return (
    <div className="px-6 pt-5 pb-6">
      {body}
      {directory?.signedIn !== false && (
        <p className="mt-4 text-support text-muted-foreground">
          Connecting asks that computer for a one-time grant, then pairs the two directly. The account lists only each computer’s name and public key. Projects, sessions and terminal output never go through it.
        </p>
      )}
    </div>
  );
}

/** The grant's offer is in: the person compares the fingerprint, then chooses Allow on the machine. */
function AccountPairing({ pairing, name, onBack, onClose, onDone }: { pairing: MachinePairing; name: string; onBack: () => void; onClose: () => void; onDone: () => void }) {
  const { step, inspected, ask } = pairing;
  const failure = step.kind === "failed" ? failureCopy(step.reason, name) : null;
  const askAgain = step.kind === "failed" && (step.reason === "not-approved" || step.reason === "code-inactive");
  return (
    <>
      <div className="px-6 py-5" data-testid="account-pairing">
        {step.kind === "invalid" ? (
          <Notice tone="failed" title={`${name}’s answer could not be read`}>{step.detail ?? "Pair with a code from that computer instead."}</Notice>
        ) : inspected ? (
          <PairingCheck pairing={pairing} name={name} answer="choose Allow" pairedNote="It is in Your machines and in the sidebar."
            failureDetail={askAgain ? `Go back and choose Connect to ask ${name} once more.` : undefined} />
        ) : (
          <div className="flex items-center gap-2 text-body text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Reading {name}’s answer…</div>
        )}
      </div>
      <footer className="flex flex-wrap items-center gap-2 px-6 pb-5">
        {step.kind === "paired" ? (
          <Button variant="accent" className="ml-auto" onClick={onDone}>Done</Button>
        ) : (
          <>
            <Button variant="ghost" className="-ml-2.5" onClick={onBack}>Back</Button>
            <Button variant="ghost" className="ml-auto" onClick={onClose}>Cancel</Button>
            {failure?.retry && <Button variant="accent" onClick={ask}>Try again</Button>}
          </>
        )}
      </footer>
    </>
  );
}
