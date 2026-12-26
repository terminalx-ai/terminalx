import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Check, CheckCircle2, Copy, ExternalLink, Globe, RefreshCw, ShieldCheck, Smartphone, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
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
        showClose={false}
        className="gap-0 rounded-2xl p-6"
        data-testid="ssh-pair-phone-modal"
      >
        <header className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <DialogTitle className="truncate text-base font-semibold text-foreground">
              Pair phone with {name}
            </DialogTitle>
          </div>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Close" className="text-muted-foreground hover:text-foreground">
              <X />
            </Button>
          </DialogClose>
        </header>
        <DialogDescription className="mt-1.5 text-xs text-muted-foreground">
          Scan with TerminalX on your phone. Verify the fingerprint below before allowing access.
        </DialogDescription>

        <div className="mt-4 grid min-w-0 gap-3">
          {state.phase === "loading" && (
            <div className="flex h-[220px] flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-well text-xs text-muted-foreground">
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
                  className="grid gap-3 rounded-xl border border-hairline-strong bg-well px-4 py-4 text-xs"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-background text-muted-foreground">
                      <Globe className="size-4" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="font-medium text-foreground">Enable Relay to pair your phone</div>
                      <p className="text-muted-foreground">
                        This machine is locked to loopback-only SSH mode. Enable Relay &amp; Anywhere Access so your phone can connect securely from anywhere.
                      </p>
                    </div>
                  </div>

                  {loginState.phase === "waiting" ? (
                    <div
                      role="status"
                      data-testid="ssh-phone-relay-login-code"
                      className="grid gap-2 rounded-lg border border-hairline bg-background px-3 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground">
                          Approve sign-in in your browser using this code:
                        </span>
                        {(loginState.result.verificationUriComplete ?? loginState.result.verificationUri) && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              const uri = loginState.result.verificationUriComplete ?? loginState.result.verificationUri;
                              if (uri) void openExternalWebUrl(uri).catch(() => undefined);
                            }}
                            className="h-6 shrink-0 gap-1 px-2 text-xs"
                          >
                            <ExternalLink className="size-3" /> Open browser
                          </Button>
                        )}
                      </div>
                      {loginState.result.userCode && (
                        <div className="flex items-center gap-2">
                          <code
                            data-testid="ssh-phone-relay-user-code"
                            className="rounded-md border border-hairline bg-well px-2.5 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                          >
                            {loginState.result.userCode}
                          </code>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => void relay?.onCopyUserCode(loginState.result.userCode!)}
                            aria-label={copiedCode ? "Code copied" : "Copy verification code"}
                            className="h-6 gap-1 px-2 text-xs"
                          >
                            {copiedCode ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
                            {copiedCode ? "Copied" : "Copy"}
                          </Button>
                          <span className="ml-auto inline-flex items-center gap-1.5 text-muted-foreground">
                            <ProcessingMark tone="current" decorative className="size-3" /> Waiting…
                          </span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="accent"
                      disabled={loginState.phase === "starting"}
                      onClick={() => void relay?.onEnable()}
                      data-testid="ssh-phone-enable-relay-button"
                      className="w-full"
                    >
                      {loginState.phase === "starting" ? <ProcessingMark size="icon" tone="current" decorative /> : <Globe />}
                      Enable Relay &amp; Anywhere Access
                    </Button>
                  )}

                  {loginState.phase === "error" && (
                    <p role="alert" className="text-xs text-destructive">
                      {loginState.message}
                    </p>
                  )}

                  {state.phase === "offer" && <div className="flex justify-center pt-0.5">
                    <button
                      type="button"
                      onClick={() => setShowLoopbackAnyway(true)}
                      data-testid="ssh-phone-show-loopback-toggle"
                      className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    >
                      Show loopback QR anyway
                    </button>
                  </div>}
                </div>
              );
            }
            return (
              <div className="grid w-full min-w-0 justify-items-center gap-3">
                <div
                  data-testid="ssh-phone-qr-box"
                  className="flex size-[216px] items-center justify-center overflow-hidden rounded-xl bg-white p-1.5"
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
                <div className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md border border-hairline bg-well px-2.5 py-1.5 font-mono text-xs text-foreground">
                  <code className="min-w-0 flex-1 truncate" title={state.session.link}>
                    {state.session.link}
                  </code>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void copyPairingLink(state.session.link)}
                    aria-label={copiedLink ? "Pairing link copied" : "Copy pairing link"}
                    className="h-6 shrink-0 gap-1 px-2 text-xs"
                  >
                    {copiedLink ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
                    {copiedLink ? "Copied" : "Copy"}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Waiting for your phone to scan this QR code…
                </p>
                {loopbackOnly && (
                  <button
                    type="button"
                    onClick={() => setShowLoopbackAnyway(false)}
                    className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    Back to Relay setup
                  </button>
                )}
              </div>
            );
          })()}

          {state.phase === "pending" && (
            <div
              data-testid="ssh-phone-pair-pending"
              className="grid gap-3 rounded-xl border border-hairline-strong bg-raised/70 p-4 text-xs"
            >
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-info" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-foreground">{state.phone.deviceName ?? "TerminalX Mobile"} wants to pair</div>
                  <p className="mt-0.5 text-muted-foreground">
                    Confirm this fingerprint matches the one shown on your phone:
                  </p>
                </div>
              </div>
              <div
                data-testid="ssh-phone-pair-fingerprint"
                className="rounded-lg border border-hairline bg-well px-3 py-2 text-center font-mono text-sm font-semibold tracking-wider text-foreground"
              >
                {state.phone.fingerprint}
              </div>
              {road.asksItself ? (
                <p role="status" className="flex items-center gap-1.5 text-muted-foreground" data-testid="machine-phone-asked">
                  <ProcessingMark tone="current" decorative className="size-3" /> Answer the question TerminalX asks about it.
                </p>
              ) : (
              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={state.approving}
                  onClick={() => void decide(false)}
                >
                  Decline
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="accent"
                  disabled={state.approving}
                  onClick={() => void decide(true)}
                  data-testid="ssh-phone-pair-allow"
                >
                  {state.approving ? <ProcessingMark size="icon" tone="current" decorative /> : null} Allow
                </Button>
              </div>
              )}
            </div>
          )}

          {state.phase === "approved" && (
            <div
              role="status"
              data-testid="ssh-phone-pair-approved"
              className="grid justify-items-center gap-2.5 rounded-xl border border-hairline bg-well px-4 py-6 text-center text-xs"
            >
              <CheckCircle2 className="size-7 text-add" aria-hidden />
              <div className="text-sm font-semibold text-foreground">Phone paired</div>
              <p className="text-muted-foreground">
                {state.message || `Your phone can now operate ${name}${relay ? " over end-to-end encrypted Relay" : ""}.`}
              </p>
              <Button type="button" size="sm" variant="outline" onClick={onClose} className="mt-1">
                Done
              </Button>
            </div>
          )}

          {state.phase === "error" && (
            <div role="alert" className="grid gap-3 rounded-xl border border-pill-error-border bg-pill-error-bg p-3.5 text-xs text-destructive">
              <p className="break-words">{state.message}</p>
              <div className="flex justify-end gap-2">
                <Button type="button" size="xs" variant="outline" onClick={onClose}>
                  Close
                </Button>
                <Button type="button" size="xs" variant="outline" onClick={() => void startSession()}>
                  <RefreshCw className="size-3" /> Try again
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
