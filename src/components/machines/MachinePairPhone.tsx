import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { CheckCircle2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { CopySwap } from "@/components/ui/CopySwap";
import { Notice, StateWord } from "@/components/ui/page";
import { FingerprintBox } from "./machineText";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { NoPhoneCanReachError, type PhonePairOffer, type PhonePairRoad, type WaitingPhone } from "@/lib/machinePhonePairing";
import type { SshRemoteAccountLoginResult } from "@/lib/sshFleet";

/** Signing a server in to the person's account from its page. */
export type RemoteLoginUiState =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "waiting"; result: SshRemoteAccountLoginResult }
  | { phase: "authenticated"; account: string | null }
  | { phase: "error"; message: string };

function extractPairingCode(link: string, fallbackCode?: string): string | null {
  const trimmed = link.trim();
  if (trimmed) {
    try {
      const parsed = new URL(trimmed);
      const param = parsed.searchParams.get("code");
      if (param) return param;
    } catch {
      const match = /[?&]code=([^&]+)/.exec(trimmed);
      if (match?.[1]) {
        try {
          return decodeURIComponent(match[1]);
        } catch {
          return match[1];
        }
      }
    }
  }
  const code = fallbackCode?.trim();
  return code || null;
}

function decodeBase64UrlJson(encoded: string): Record<string, unknown> | null {
  const normalized = encoded.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized) return null;
  const padLen = (4 - (normalized.length % 4)) % 4;
  try {
    const binary = atob(normalized + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host.startsWith("127.") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host === "::"
  );
}

function isReachableUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    if (parsed.port === "0") return false;
    return !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Returns true when a phone pairing offer only advertises loopback / port-0
 * endpoints (such as `ws://127.0.0.1:0` on a loopback-only SSH VM) and has no
 * reachable Relay URL.
 */
export function isLoopbackOnlyPairingOffer(
  offer: Pick<PhonePairOffer, "link" | "code">,
): boolean {
  const rawCode = extractPairingCode(offer.link, offer.code);
  if (!rawCode) return false;
  const payload = decodeBase64UrlJson(rawCode);
  if (!payload) return false;

  const relay = payload.relay;
  if (typeof relay === "string" && isReachableUrl(relay)) return false;
  if (relay && typeof relay === "object") {
    const relayObj = relay as Record<string, unknown>;
    if (isReachableUrl(relayObj.cellUrl) || isReachableUrl(relayObj.directorUrl)) {
      return false;
    }
  }

  const endpoints: string[] = [];
  if (typeof payload.endpoint === "string" && payload.endpoint.trim()) {
    endpoints.push(payload.endpoint.trim());
  }
  if (Array.isArray(payload.directEndpoints)) {
    for (const entry of payload.directEndpoints) {
      if (typeof entry === "string" && entry.trim()) endpoints.push(entry.trim());
    }
  }
  if (endpoints.length === 0) return false;

  return endpoints.every((endpoint) => !isReachableUrl(endpoint));
}

const ENDED = {
  rejected: "Phone pairing request was declined.",
  expired: "Pairing code expired. Generate a new code to try again.",
  error: "Phone pairing failed.",
} as const;

type PhonePairModalState =
  | { phase: "loading" }
  /** The server made no code; this computer can sign it in, so that phones reach it through Relay. */
  | { phase: "unreachable" }
  | { phase: "offer"; session: PhonePairOffer }
  | {
      phase: "pending";
      session: PhonePairOffer;
      phone: WaitingPhone;
      approving: boolean;
    }
  | { phase: "approved"; message?: string | null }
  | { phase: "error"; message: string };

/** Signing the server in from here, which only its SSH road can do. */
export interface PairPhoneRelay {
  loginState: RemoteLoginUiState;
  copiedCode: boolean;
  onEnable: () => Promise<void>;
  onCopyUserCode: (code: string) => Promise<void>;
}

/**
 * "Pair Phone (QR)" on a server's page: a code made on the server, the
 * phone's fingerprint, and the person's Allow or Decline. `road` is how this
 * computer reaches the server (`machinePhonePairing`).
 */
export function PairPhoneModal({
  name,
  road,
  relay,
  onClose,
}: {
  name: string;
  road: PhonePairRoad;
  relay: PairPhoneRelay | null;
  onClose: () => void;
}) {
  const loginState: RemoteLoginUiState = relay?.loginState ?? { phase: "idle" };
  const copiedCode = relay?.copiedCode ?? false;
  const [state, setState] = useState<PhonePairModalState>({ phase: "loading" });
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showLoopbackAnyway, setShowLoopbackAnyway] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const prevLoginPhase = useRef(loginState.phase);

  useEffect(() => () => void (copyTimer.current != null && window.clearTimeout(copyTimer.current)), []);

  const canSignIn = relay !== null;
  // The code on the screen, until it is answered: closing the window ends it on the server.
  const watched = useRef<{ road: PhonePairRoad; offer: PhonePairOffer } | null>(null);
  const attempt = useRef(0);
  const letGo = useCallback(() => {
    attempt.current += 1;
    const last = watched.current;
    watched.current = null;
    if (last) last.road.giveUp(last.offer);
  }, []);

  const startSession = useCallback(async () => {
    letGo();
    const mine = attempt.current;
    setState({ phase: "loading" });
    setQrDataUrl(null);
    try {
      const session = await road.start();
      if (attempt.current !== mine) {
        road.giveUp(session);
        return;
      }
      watched.current = { road, offer: session };
      setState({ phase: "offer", session });
    } catch (err) {
      if (attempt.current !== mine) return;
      setState(canSignIn && err instanceof NoPhoneCanReachError ? { phase: "unreachable" } : { phase: "error", message: errorMessage(err) });
    }
  }, [road, letGo, canSignIn]);

  useEffect(() => letGo, [letGo]);

  useEffect(() => {
    void startSession();
  }, [startSession]);

  useEffect(() => {
    const previous = prevLoginPhase.current;
    prevLoginPhase.current = loginState.phase;
    if (previous !== "authenticated" && loginState.phase === "authenticated") {
      setShowLoopbackAnyway(false);
      void startSession();
    }
  }, [loginState.phase, startSession]);

  const activeSession =
    state.phase === "offer" || state.phase === "pending" ? state.session : null;

  useEffect(() => {
    if (!activeSession?.link) return;
    let live = true;
    void QRCode.toDataURL(activeSession.link, { errorCorrectionLevel: "M", margin: 4, scale: 8 })
      .then((url) => {
        if (live) setQrDataUrl(url);
      })
      .catch(() => {
        if (live) setQrDataUrl(null);
      });
    return () => {
      live = false;
    };
  }, [activeSession?.link]);

  useEffect(() => {
    if (!activeSession) return;
    return road.watch(activeSession, (progress) => {
      if (progress.event === "pending") {
        setState((prev) =>
          prev.phase === "offer" || prev.phase === "pending" ? { phase: "pending", session: prev.session, phone: progress.phone, approving: false } : prev,
        );
        return;
      }
      watched.current = null;
      if (progress.event === "approved") setState({ phase: "approved", message: progress.message });
      else setState({ phase: "error", message: progress.message ?? ENDED[progress.event] });
    });
  }, [activeSession, road]);

  const decide = async (allow: boolean) => {
    if (state.phase !== "pending") return;
    const { session } = state;
    setState({ ...state, approving: true });
    try {
      const answered = await road.decide(session, allow);
      watched.current = null;
      if (allow && answered.allowed) {
        setState({ phase: "approved", message: answered.message });
      } else {
        setState({ phase: "error", message: answered.message ?? (allow ? (road.asksItself ? "The phone was not let in." : "Could not approve phone pairing.") : "Pairing request declined.") });
      }
    } catch (err) {
      setState({ phase: "error", message: errorMessage(err) });
    }
  };

  // One question, not two: where the app asks it natively, the page only says so.
  const asks = state.phase === "pending" && !state.approving && road.asksItself;
  const decideNow = useRef(decide);
  decideNow.current = decide;
  useEffect(() => {
    if (asks) void decideNow.current(true);
  }, [asks]);

  const copyPairingLink = async (link: string) => {
    try {
      await copyText(link);
    } catch {
      return;
    }
    setCopiedLink(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedLink(false), 1500);
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        width="max-w-[440px]"
        className="p-6"
        data-testid="ssh-pair-phone-modal"
      >
        <DialogTitle className="truncate pr-7 text-heading">
          {state.phase === "pending" ? "Is this your phone?" : `Pair a phone with ${name}`}
        </DialogTitle>
        <DialogDescription className="mt-1 text-body text-muted-foreground">
          {state.phase === "pending"
            ? `Once allowed it can read and drive the sessions on ${name}.`
            : "Open TerminalX on the phone, tap Add a machine (+), and scan the code."}
        </DialogDescription>

        <div className="mt-5 flex min-w-0 flex-col gap-3">
          {state.phase === "loading" && (
            <div className="flex h-[248px] flex-col items-center justify-center gap-2 text-body text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-5" />
              <span>Starting phone pairing on {name}…</span>
            </div>
          )}

          {(state.phase === "offer" || state.phase === "unreachable") && (() => {
            // Without SSH the server makes no code that only it could use.
            const loopbackOnly = state.phase === "unreachable" || (!!relay && isLoopbackOnlyPairingOffer(state.session));
            if (state.phase === "unreachable" || (loopbackOnly && !showLoopbackAnyway)) {
              return (
                <div
                  data-testid="ssh-phone-loopback-callout"
                  className="flex flex-col gap-3"
                >
                  <div>
                    <p className="text-body font-medium text-foreground">Phones cannot reach {name} yet</p>
                    <p className="mt-0.5 text-body text-muted-foreground">It answers only over SSH. Sign it in to your TerminalX account, and your phone reaches it from anywhere through the encrypted relay.</p>
                  </div>

                  {loginState.phase === "waiting" ? (
                    <RemoteLoginCode testId="ssh-phone-relay-login-code" codeTestId="ssh-phone-relay-user-code" result={loginState.result} copied={copiedCode} onCopy={(code) => void relay?.onCopyUserCode(code)} />
                  ) : (
                    <Button
                      variant="accent"
                      busy={loginState.phase === "starting"}
                      onClick={() => void relay?.onEnable()}
                      data-testid="ssh-phone-enable-relay-button"
                      className="self-start"
                    >
                      Sign in {name}
                    </Button>
                  )}

                  {loginState.phase === "error" && (
                    <Notice tone="failed">{loginState.message}</Notice>
                  )}

                  {state.phase === "offer" && <div>
                    <button
                      type="button"
                      onClick={() => setShowLoopbackAnyway(true)}
                      data-testid="ssh-phone-show-loopback-toggle"
                      className="text-support text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    >
                      Show a code that works only on that machine
                    </button>
                  </div>}
                </div>
              );
            }
            return (
              <div className="grid w-full min-w-0 justify-items-center gap-3">
                <div
                  data-testid="ssh-phone-qr-box"
                  className="flex size-[248px] items-center justify-center overflow-hidden rounded-2xl bg-white p-1 hairline"
                >
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt={`Phone pairing QR code for ${name}`}
                      className="size-full"
                    />
                  ) : (
                    <ProcessingMark decorative className="size-5 text-black/50" />
                  )}
                </div>
                <div className="flex items-center gap-1 text-support text-muted-foreground">
                  <StateWord tone="working" live>Waiting for a phone to scan it</StateWord>
                  <Button size="xs" variant="ghost" title={state.session.link} onClick={() => void copyPairingLink(state.session.link)} aria-label={copiedLink ? "Pairing link copied" : "Copy pairing link"}>
                    <CopySwap copied={copiedLink} /> {copiedLink ? "Copied" : "Copy link"}
                  </Button>
                </div>
                {loopbackOnly && (
                  <button
                    type="button"
                    onClick={() => setShowLoopbackAnyway(false)}
                    className="text-support text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    Back to signing it in
                  </button>
                )}
              </div>
            );
          })()}

          {state.phase === "pending" && (
            <div
              data-testid="ssh-phone-pair-pending"
              className="flex flex-col gap-4"
            >
              <div data-testid="ssh-phone-pair-fingerprint">
                <FingerprintBox fingerprint={state.phone.fingerprint} caption={`Does ${state.phone.deviceName ?? "the phone"} show these same characters?`} />
              </div>
              {road.asksItself ? (
                <p role="status" className="flex items-center gap-1.5 text-body text-muted-foreground" data-testid="machine-phone-asked">
                  <ProcessingMark tone="current" decorative className="size-3" /> Answer the question TerminalX asks about it.
                </p>
              ) : (
              <div className="flex items-center justify-end gap-2">
                <Button
                  variant="secondary"
                  disabled={state.approving}
                  onClick={() => void decide(false)}
                >
                  Decline
                </Button>
                <Button
                  variant="accent"
                  busy={state.approving}
                  onClick={() => void decide(true)}
                  data-testid="ssh-phone-pair-allow"
                >
                  Allow
                </Button>
              </div>
              )}
            </div>
          )}

          {state.phase === "approved" && (
            <div
              role="status"
              data-testid="ssh-phone-pair-approved"
              className="flex flex-col items-center gap-1 py-4 text-center"
            >
              <CheckCircle2 className="mb-2 size-7 text-success" aria-hidden />
              <div className="text-base font-medium text-foreground">Phone paired</div>
              <p className="text-body text-muted-foreground">
                {state.message || `Your phone can now operate ${name}${relay ? " over end-to-end encrypted Relay" : ""}.`}
              </p>
              <Button variant="accent" onClick={onClose} className="mt-4">
                Done
              </Button>
            </div>
          )}

          {state.phase === "error" && (
            <>
              <Notice tone="failed"><span className="break-words">{state.message}</span></Notice>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={onClose}>Cancel</Button>
                <Button variant="accent" onClick={() => void startSession()}>Try again</Button>
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The code to type in the browser to sign a server in, shown on its page and in the phone dialog. */
export function RemoteLoginCode({ testId, codeTestId, result, copied, onCopy }: { testId: string; codeTestId: string; result: Extract<RemoteLoginUiState, { phase: "waiting" }>["result"]; copied: boolean; onCopy: (code: string) => void }) {
  const uri = result.verificationUriComplete ?? result.verificationUri;
  return (
    <div role="status" data-testid={testId} className="flex flex-col gap-2 rounded-2xl bg-(--control) px-4 py-4">
      <p className="text-body text-muted-foreground">Approve the sign-in in your browser. It shows this code:</p>
      {result.userCode && (
        <div className="flex items-center gap-2">
          <code data-testid={codeTestId} className="font-mono text-xl tracking-wider text-foreground">{result.userCode}</code>
          <Button size="xs" variant="ghost" onClick={() => onCopy(result.userCode!)} aria-label={copied ? "Code copied" : "Copy verification code"}>
            <CopySwap copied={copied} /> {copied ? "Copied" : "Copy"}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StateWord tone="working" live>Waiting for approval</StateWord>
        {uri && <Button size="xs" variant="ghost" onClick={() => void openExternalWebUrl(uri).catch(() => undefined)}>Open browser</Button>}
      </div>
    </div>
  );
}
