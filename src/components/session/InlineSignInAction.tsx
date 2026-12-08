import { useEffect, useState } from "react";
import { AlertCircle, Check, CheckCircle2, Copy, ExternalLink, Loader2 } from "@/icons";
import { Button } from "@/components/ui/button";
import type { AgentAccountLoginStarted } from "@/lib/agentAccounts";
import { errorMessage } from "@/lib/api";

export type InlineSignInPhase = "starting" | "waiting" | "signed_in" | "expired" | "failed";

/**
 * Live state for a terminal-free inline OAuth / device-code sign-in inside
 * chat recovery (`RecoveryBanner`, PRO-610).
 */
export interface InlineSignInState {
  phase: InlineSignInPhase;
  agentName: string;
  started: AgentAccountLoginStarted | null;
  error?: string | null;
  onOpenPage?: () => void | Promise<void>;
  onCancel?: () => void;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Inline terminal-free sign-in progress and copy-link / device-code surface
 * rendered inside `RecoveryBanner` for `signed_out` recovery (PRO-610).
 */
export function InlineSignInAction({ state }: { state: InlineSignInState }) {
  const { phase, agentName, started, error, onOpenPage, onCancel } = state;
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  useEffect(() => {
    setCopiedUrl(false);
    setCopiedCode(false);
    setOpenError(null);
  }, [started?.attemptId, phase]);

  const handleCopyUrl = async () => {
    if (!started?.verificationUrl) return;
    if (await copyText(started.verificationUrl)) {
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    }
  };

  const handleCopyCode = async () => {
    if (!started?.userCode) return;
    if (await copyText(started.userCode)) {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    }
  };

  const handleOpenPage = async () => {
    if (!onOpenPage) return;
    setOpenError(null);
    try {
      await onOpenPage();
    } catch (e) {
      setOpenError(errorMessage(e));
    }
  };

  const isWorking = phase === "starting" || phase === "waiting";
  const isError = phase === "expired" || phase === "failed";

  return (
    <div
      role={isError ? "alert" : "status"}
      data-testid="inline-signin-action"
      aria-label={`Signing in to ${agentName}`}
      className="mt-2.5 rounded-control border border-border-control bg-popover px-3.5 py-3 text-xs shadow-card"
    >
      <div className="flex items-start gap-2">
        {isWorking && <Loader2 aria-hidden className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground" />}
        {phase === "signed_in" && <CheckCircle2 aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />}
        {isError && <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />}
        <p className="min-w-0 flex-1 leading-relaxed text-foreground" data-testid="inline-signin-status">
          {phase === "starting"
            ? `Starting ${agentName} sign-in… After sign-in is verified, the interrupted turn will retry once.`
            : phase === "waiting"
              ? started?.flow === "deviceCode"
                ? `Enter this one-time code at ${started.verificationUrl ? hostOf(started.verificationUrl) : "the sign-in page"}. After sign-in is verified, the interrupted turn will retry once.`
                : `Finish signing in to ${agentName} in your browser. After sign-in is verified, the interrupted turn will retry once.`
              : phase === "signed_in"
                ? "Signed in. Send again."
                : (error ?? `${agentName} sign-in did not finish. Try again.`)}
        </p>
      </div>

      {phase === "waiting" && started?.flow === "deviceCode" && started.userCode && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <code
            aria-label="Sign-in code"
            data-testid="inline-signin-code"
            className="max-w-full select-all break-all rounded-control border border-border-control bg-well px-3 py-1 font-mono text-sm font-medium tracking-[0.2em] text-foreground"
          >
            {started.userCode}
          </code>
          <Button type="button" size="sm" variant="outline" onClick={() => void handleCopyCode()}>
            {copiedCode ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
            {copiedCode ? "Copied code" : "Copy code"}
          </Button>
        </div>
      )}

      {phase === "waiting" && started?.verificationUrl && (
        <div className="mt-2.5 flex flex-col gap-2">
          <div className="flex min-w-0 items-center gap-1.5 rounded-control border border-border-subtle bg-well/70 px-2.5 py-1.5">
            <span
              data-testid="inline-signin-url"
              className="min-w-0 flex-1 select-all truncate font-mono text-2xs text-muted-foreground"
              title={started.verificationUrl}
            >
              {started.verificationUrl}
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {onOpenPage && (
              <Button type="button" size="sm" variant="outline" onClick={() => void handleOpenPage()}>
                <ExternalLink aria-hidden className="size-3.5" />
                {started.flow === "deviceCode" ? "Open sign-in page" : "Open sign-in page again"}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => void handleCopyUrl()}>
              {copiedUrl ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
              {copiedUrl ? "Copied link" : "Copy sign-in link"}
            </Button>
            {onCancel && (
              <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
                Cancel sign-in
              </Button>
            )}
          </div>
        </div>
      )}

      {isWorking && !started?.verificationUrl && onCancel && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel sign-in
          </Button>
        </div>
      )}

      {openError && (
        <p role="alert" className="mt-1.5 text-xs text-destructive">
          {openError}
        </p>
      )}
    </div>
  );
}
