import { useEffect, useState } from "react";
import { AlertCircle, ExternalLink, KeyRound } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { OrganizationSummary } from "@/lib/api";
import { cancelSignIn, signIn, signInWithSso, signOut, useAccount } from "@/lib/account";
import { organizationName } from "@/lib/organizationVisibility";

const SSO_WAIT_SECONDS = 300;

function formatTimer(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export interface SsoSignInModalProps {
  organization: OrganizationSummary | null;
  onClose: () => void;
}

export function SsoSignInModal({ organization, onClose }: SsoSignInModalProps) {
  const { status, busy } = useAccount();
  const [waiting, setWaiting] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState(SSO_WAIT_SECONDS);
  const [localError, setLocalError] = useState<string | null>(null);

  const sso = organization?.sso;
  const orgName = organization ? organizationName(organization) : "";
  const providerName = sso?.providerName?.trim() || "your identity provider";
  const required = sso?.required === true;

  useEffect(() => {
    setWaiting(false);
    setRemainingSeconds(SSO_WAIT_SECONDS);
    setLocalError(null);
  }, [organization?.id]);

  // Close automatically once the user completes SSO sign-in.
  useEffect(() => {
    if (waiting && status.state === "signed-in" && status.identity?.authMethod === "sso") {
      setWaiting(false);
      onClose();
    }
  }, [waiting, status.state, status.identity?.authMethod, onClose]);

  // Surface provider error returned from callback and leave waiting state.
  useEffect(() => {
    if (waiting && status.lastError) {
      setWaiting(false);
      setLocalError(status.lastError);
    }
  }, [waiting, status.lastError]);

  useEffect(() => {
    if (!waiting) return;
    const interval = window.setInterval(() => {
      setRemainingSeconds((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [waiting]);

  if (!organization || !sso?.enabled) return null;

  const errorBanner = localError || status.lastError;

  const startSso = async () => {
    setLocalError(null);
    setRemainingSeconds(SSO_WAIT_SECONDS);
    setWaiting(true);
    try {
      await signInWithSso(organization.id, sso.connectionId);
    } catch (error) {
      setWaiting(false);
      setLocalError(error instanceof Error ? error.message : String(error));
    }
  };

  const handleUseAnotherAccount = async () => {
    setWaiting(false);
    setLocalError(null);
    await cancelSignIn();
    await signOut();
    onClose();
    await signIn();
  };

  const handleCancel = async () => {
    if (waiting) {
      setWaiting(false);
      await cancelSignIn();
    }
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) void handleCancel(); }}>
      <DialogContent className="max-w-md" data-testid="sso-sign-in-modal">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <KeyRound className="size-4 text-accent" aria-hidden />
            {required ? `${orgName} requires single sign-on` : `Sign in to ${orgName}`}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {required
              ? `Required by an admin. Sign in through ${providerName} to open ${orgName}'s workspaces.`
              : `Sign in through ${providerName} to connect your work identity for ${orgName}.`}
          </DialogDescription>
        </DialogHeader>

        {errorBanner && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
            data-testid="sso-provider-error"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>{errorBanner}</span>
          </div>
        )}

        {waiting ? (
          <div className="space-y-3 rounded-lg bg-well px-3.5 py-3" data-testid="sso-waiting-step">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="flex items-center gap-2 font-medium">
                <ProcessingMark decorative className="size-3.5" />
                Finish signing in in your browser
              </span>
              <span className="font-mono text-2xs text-muted-foreground" data-testid="sso-wait-timer">
                {formatTimer(remainingSeconds)}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Complete authentication with {providerName}, then return to TerminalX.
            </p>
            <div className="flex flex-wrap gap-2 pt-1">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void startSso()}>
                <ExternalLink className="size-3.5" /> Open browser again
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleUseAnotherAccount()}>
                Use another account
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-2 pt-1">
            <Button size="sm" disabled={busy} onClick={() => void startSso()} data-testid="sso-continue-btn">
              {busy ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <KeyRound className="size-3.5" />}
              Continue with {providerName}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void handleUseAnotherAccount()}>
              Use another account
            </Button>
          </div>
        )}

        <DialogFooter>
          <Button size="sm" variant="outline" onClick={() => void handleCancel()}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
