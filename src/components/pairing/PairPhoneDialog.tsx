import { useEffect, useMemo, useRef, useState } from "react";
import { isMac, thisComputer } from "@/lib/platform";
import QRCode from "qrcode";
import { RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { CopySwap } from "@/components/ui/CopySwap";
import { Notice, Section } from "@/components/ui/page";
import { FingerprintBox } from "@/components/machines/machineText";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { PrivacyImage } from "@/components/ui/privacy-image";
import { PrivacyEmptyState } from "@/components/settings/PrivacyEmptyState";
import { signIn, useAccount } from "@/lib/account";
import { cn } from "@/lib/cn";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { approvePairing, closePairPhone, declinePairing, generatePairing, setKeepAwake, setRemoteControl, usePairing } from "@/lib/pairing";
import type { PairingApprovalRequest, PairingConnectionMode, PairingStatus } from "@/types/pairing";
import { AccountPhonesReview } from "./AccountPhonesReview";
import { PairedDeviceList, pairedDevices } from "./PairedDevices";
import { fallbackCode, minutesSeconds, pathLabel, useSecondsLeft } from "./pairingText";
import { copyText } from "@/lib/clipboard";

const MODE_OPTIONS = [
  { value: "automatic" as const, label: "Relay and nearby" },
  { value: "local-only" as const, label: "Only this network" },
];

const MODE_COPY: Record<PairingConnectionMode, string> = {
  automatic: `Phone can be on cellular or any Wi-Fi. Nearby, it tries ${thisComputer} directly first, then falls back to Relay. Every path is end-to-end encrypted.`,
  "local-only": `Phone must be on this Wi-Fi or reach ${thisComputer} through Tailscale. No Relay invite is made. The connection is end-to-end encrypted.`,
};

/** The Pair a phone dialog, wherever it was opened from. It also opens by itself while a phone waits for approval. */
export function PairPhoneDialogHost() {
  const pairing = usePairing();
  const open = pairing.dialogOpen || pairing.status.pendingApproval != null;
  if (!open) return <AccountPhonesReview />;
  return <PairPhoneDialog />;
}

function PairPhoneDialog() {
  const privacy = useDataPrivacy();
  const pairing = usePairing();
  const pending = pairing.status.pendingApproval;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        // The dialog stays up while a phone waits, so closing it is an answer: the phone was not approved.
        if (pending) void declinePairing(pending.requestId);
        closePairPhone();
      }}
    >
      <DialogContent width="max-w-[440px]" className="p-6">
        <DialogTitle className="pr-7 text-heading">{pending?.fromAccount ? "Let this phone in?" : pending ? "Is this your phone?" : "Pair a phone"}</DialogTitle>
        <DialogDescription className="mt-1 text-body text-muted-foreground">
          {pending?.fromAccount
            ? `It is signed in to your account and wants to use ${thisComputer}.`
            : pending
              ? `Once approved it can read and drive every session on ${thisComputer}.`
              : remoteControlOff(pairing)
                ? `Phones cannot control ${thisComputer} yet.`
                : "Open TerminalX on the phone, tap Add a machine (+), and scan this."}
        </DialogDescription>
        {privacy.enabled ? <div className="mt-4"><PrivacyEmptyState /></div> : <PairPhoneBody />}
      </DialogContent>
    </Dialog>
  );
}

/** No code can be made while phones may not control this computer. Not said before the switch has been read. */
function remoteControlOff({ ready, status }: { ready: boolean; status: PairingStatus }): boolean {
  return ready && !status.remoteControl;
}

function relayUsable(signedIn: boolean, status: PairingStatus): boolean {
  return signedIn && status.relay.phase === "connected";
}

function PairPhoneBody() {
  const account = useAccount();
  const pairing = usePairing();
  const { status } = pairing;
  const signedIn = account.status.state === "signed-in";
  const paired = pairedDevices(status.devices);
  const off = remoteControlOff(pairing);
  const [mode, setMode] = useState<PairingConnectionMode>(() => status.activePairing?.connectionMode ?? "automatic");
  const canGenerate = (next: PairingConnectionMode) => next === "local-only" || relayUsable(signedIn, status);

  // Opening the dialog is asking for a code: make one unless a live one for this path is already showing.
  // While the path cannot make one yet (Relay down, signed out) keep waiting, so the code appears once it can.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || off || !pairing.ready || !account.ready || pairing.busy) return;
    // A phone already waits on the code: after the answer the dialog offers a new code rather than making one.
    if (status.pendingApproval) {
      asked.current = true;
      return;
    }
    const offer = status.activePairing;
    const live = offer && offer.connectionMode === mode && offer.expiresAt > Date.now();
    if (!live && !canGenerate(mode)) return;
    asked.current = true;
    if (!live) void generatePairing(mode);
  });

  const changeMode = (next: PairingConnectionMode) => {
    if (next === mode) return;
    setMode(next);
    if (canGenerate(next)) void generatePairing(next);
  };

  // One step at a time: while a phone waits for an answer, the answer is all there is.
  if (status.pendingApproval) return <ApprovalPrompt request={status.pendingApproval} error={status.lastError} />;
  if (off) return <RemoteControlStep pending={pairing.remoteControlPending} error={pairing.remoteControlError ?? status.lastError} />;

  return (
    <div className="mt-5 flex flex-col gap-4">
      {mode === "automatic" && <RelayTrouble signedIn={signedIn} accountReady={account.ready} accountBusy={account.busy} status={status} onNearby={() => changeMode("local-only")} />}
      <CodeColumn mode={mode} signedIn={signedIn} canGenerate={canGenerate(mode)} />
      {status.lastError && <Notice tone="failed">{status.lastError}</Notice>}
      <div>
        <Section fold title="Connection" note={MODE_OPTIONS.find((option) => option.value === mode)!.label}>
          <Segmented
            aria-label={`How the phone reaches ${thisComputer}`}
            value={mode}
            onChange={changeMode}
            options={MODE_OPTIONS}
            disabled={pairing.busy}
          />
          <p className="mt-2 text-support text-muted-foreground">{MODE_COPY[mode]}</p>
          <label className="mt-3 flex items-center gap-3">
            <span className="text-body">Keep {thisComputer} awake while a phone is connected{!isMac && <span className="block text-support text-muted-foreground">Available on macOS only.</span>}</span>
            <Switch
              className="ml-auto"
              aria-label={`Keep ${thisComputer} awake while a phone is connected`}
              disabled={!isMac}
              checked={isMac && status.keepAwake}
              onCheckedChange={(enabled) => void setKeepAwake(enabled)}
            />
          </label>
        </Section>
        {paired.length > 0 && (
          <Section fold title="Paired phones" count={paired.length}>
            <PairedDeviceList />
          </Section>
        )}
      </div>
    </div>
  );
}

/** The step before any code: the same switch as in Settings → Devices. Once it is on, the code follows by itself. */
function RemoteControlStep({ pending, error }: { pending: boolean; error: string | null }) {
  return (
    <div className="mt-5 flex flex-col gap-4" data-testid="pairing-remote-control">
      <p className="text-body text-foreground">Turn on remote control and the code to scan appears here. A phone you approve can then read and drive every session on {thisComputer}. The connection is end-to-end encrypted.</p>
      {error && <Notice tone="failed" title="Remote control is still off">{error}</Notice>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="me-auto text-support text-muted-foreground">You can turn it off in Settings → Devices.</span>
        <Button variant="accent" busy={pending} onClick={() => void setRemoteControl(true)}>Turn on remote control</Button>
      </div>
    </div>
  );
}

/** Said only when Relay cannot make a code: why, and the one way on. */
function RelayTrouble({ signedIn, accountReady, accountBusy, status, onNearby }: { signedIn: boolean; accountReady: boolean; accountBusy: boolean; status: PairingStatus; onNearby: () => void }) {
  if (accountReady && !signedIn) {
    return (
      <Notice title="Sign in to pair from anywhere" action={<Button size="sm" variant="secondary" busy={accountBusy} onClick={() => void signIn()}>Sign in</Button>}>
        Without an account, a phone can pair <button type="button" className="text-link underline-offset-4 hover:underline" onClick={onNearby}>on this network</button>.
      </Notice>
    );
  }
  const { phase, message } = status.relay;
  if (phase === "connected") return null;
  return (
    <div data-testid="relay-status">
      <Notice
        tone={phase === "connecting" ? "neutral" : "attention"}
        title={phase === "connecting" ? "Relay is connecting…" : undefined}
        action={<Button size="sm" variant="secondary" onClick={onNearby}>Use this network</Button>}
      >
        {phase === "connecting" ? "The code appears once it is ready." : (message ?? "Relay is not connected.")}
      </Notice>
    </div>
  );
}

/** The step before a phone waits: the code, how long it lasts, and a way to make another. */
function CodeColumn({ mode, signedIn, canGenerate }: { mode: PairingConnectionMode; signedIn: boolean; canGenerate: boolean }) {
  const pairing = usePairing();
  const active = pairing.status.activePairing;
  const offer = active?.connectionMode === mode ? active : null;
  const generationError = pairing.generationError?.connectionMode === mode ? pairing.generationError.message : null;
  const remaining = useSecondsLeft(offer?.expiresAt ?? null);
  const expired = Boolean(offer && remaining === 0);
  const [qr, setQr] = useState<{ url: string; image: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const code = useMemo(() => (offer ? fallbackCode(offer.pairingUrl) : ""), [offer]);

  useEffect(() => {
    if (!offer || expired) return;
    let current = true;
    // Dense relay offers need a full quiet zone and a bitmap that scales with the number of modules.
    void QRCode.toDataURL(offer.pairingUrl, { errorCorrectionLevel: "M", margin: 4, scale: 8 })
      .then((image) => {
        if (current) setQr({ url: offer.pairingUrl, image });
      })
      .catch(() => {
        if (current) setQr(null);
      });
    return () => {
      current = false;
    };
  }, [expired, offer]);

  const copyCode = async () => {
    await copyText(code);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  };

  const showing = offer && !expired && !generationError;
  const image = showing && qr?.url === offer.pairingUrl ? qr.image : null;

  return (
    <div className="flex flex-col items-center gap-3">
      <div
        data-testid="pairing-code"
        className={cn(
          "flex size-[248px] items-center justify-center overflow-hidden rounded-2xl",
          showing ? "bg-white p-1 hairline" : "bg-(--control) p-5 text-center",
        )}
      >
        {showing ? (
          image ? (
            <PrivacyImage src={image} alt="TerminalX phone pairing QR code" className="size-full" />
          ) : (
            <ProcessingMark decorative className="size-5 text-black/50" />
          )
        ) : (
          <EmptyCode expired={expired} busy={pairing.busy} error={generationError} mode={mode} signedIn={signedIn} />
        )}
      </div>
      <span className="sr-only" aria-live="polite">
        {expired && !generationError
          ? "Pairing code expired."
          : showing && remaining <= 60_000
            ? "Pairing code expires in less than a minute."
            : showing
              ? "Pairing code ready."
              : ""}
      </span>
      {showing ? (
        <div className="flex flex-wrap items-center justify-center gap-1 text-support text-muted-foreground">
          <span className="me-1 tabular-nums">Expires in {minutesSeconds(remaining)}</span>
          <Button variant="ghost" size="xs" onClick={() => void copyCode()}>
            <CopySwap copied={copied} /> {copied ? "Copied" : "Copy code"}
          </Button>
          <Button variant="ghost" size="xs" aria-label="Generate a new code" busy={pairing.busy} disabled={!canGenerate} onClick={() => void generatePairing(mode)}>
            <RefreshCw /> New code
          </Button>
        </div>
      ) : canGenerate && !pairing.busy && (
        <Button variant="accent" onClick={() => void generatePairing(mode)}>Generate a new code</Button>
      )}
      {showing && offer.connectionMode === "automatic" && !offer.directAvailable && (
        <p className="text-center text-support text-muted-foreground">Nearby connections are unavailable right now. This code works through Relay.</p>
      )}
    </div>
  );
}

function EmptyCode({ expired, busy, error, mode, signedIn }: { expired: boolean; busy: boolean; error: string | null; mode: PairingConnectionMode; signedIn: boolean }) {
  if (error) return <p role="alert" className="text-body text-destructive">{error}</p>;
  if (busy) return <ProcessingMark label="Making a code" className="size-5 text-muted-foreground" />;
  const [title, detail] = expired
    ? ["This code has expired", "It can no longer be scanned."]
    : mode === "automatic" && !signedIn
      ? ["No code yet", "It appears here once you sign in."]
      : mode === "automatic"
        ? ["No code yet", "It appears here once Relay is ready."]
        : ["No code yet", "Generate a code to pair a phone."];
  return (
    <div className="grid gap-1">
      <div className="text-body font-medium">{title}</div>
      <div className="text-support leading-4 text-muted-foreground">{detail}</div>
    </div>
  );
}

/** A phone scanned the code, or came through the account, and waits: the person compares the fingerprint with the phone's, then answers. */
function ApprovalPrompt({ request, error }: { request: PairingApprovalRequest; error: string | null }) {
  const pairing = usePairing();
  const remaining = useSecondsLeft(request.expiresAt);
  const device = pairing.status.devices.find((entry) => entry.id === request.deviceId);
  const name = device?.label.trim() ? device.label : "the phone";
  return (
    <section role="group" aria-label="Approve this phone" data-testid="pairing-approval" className="mt-5 flex flex-col gap-4">
      <FingerprintBox fingerprint={request.fingerprint} caption={`Does ${name} show these same characters?`} />
      <p className="text-support text-muted-foreground">
        {request.fromAccount
          ? "If it shows no fingerprint, or you don’t know this phone, decline. Somebody else may be signed in to your account."
          : "If they differ, decline. Another phone may have scanned the code."}
      </p>
      {error && <Notice tone="failed">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-2">
        <span className="me-auto text-support text-faint tabular-nums">
          {request.fromAccount ? "Came" : "Scanned"} {pathLabel(request.transport)} · declines in {minutesSeconds(remaining)}
        </span>
        <Button autoFocus={request.fromAccount} variant="secondary" disabled={pairing.busy} onClick={() => void declinePairing(request.requestId)}>
          Decline
        </Button>
        <Button variant="accent" disabled={pairing.busy || remaining === 0} onClick={() => void approvePairing(request.requestId)}>
          Approve
        </Button>
      </div>
    </section>
  );
}
