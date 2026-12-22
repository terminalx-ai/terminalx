import { useRef, useState } from "react";
import type { AuthRelayCli, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { CircleAlert, KeyRound, ShieldCheck } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { liveMachineClient } from "@/lib/machineCatalog";
import {
  clearPairedMachineUnauthenticated,
  completePairedMachineCodeExchange,
  lendEphemeralAccessGrant,
  signInPairedMachineFromThisComputer,
  usePairedMachineAuthAlerts,
  type PairedMachineAuthAlert,
  type RemoteSignInProgress,
} from "@/lib/remoteAuthRelay";

export interface PairedMachineAuthBannerProps {
  harness: AuthRelayCli;
  agentName: string;
  /** Optional explicit alerts (defaults to live alerts reported by paired machines for `harness`). */
  alerts?: PairedMachineAuthAlert[];
  /** Optional client lookup override for tests. */
  resolveClient?: (machineId: string) => WorkspaceRpcClient | null;
  onAuthenticated?: (machineId: string) => void;
}

/**
 * 1-click **"Sign in from this computer"** banner shown when a paired SSH
 * machine reports an unauthenticated error for an agent CLI (`auth-relay/1`).
 *
 * Defaults to Path A (one-shot state-swapped OAuth callback relay over E2EE).
 * Offers opt-in Path B (ephemeral short-lived tmpfs access-token lending,
 * never writing refresh tokens to remote disk) behind explicit confirmation.
 */
export function PairedMachineAuthBanner({
  harness,
  agentName,
  alerts: explicitAlerts,
  resolveClient = liveMachineClient,
  onAuthenticated,
}: PairedMachineAuthBannerProps) {
  const storeAlerts = usePairedMachineAuthAlerts(harness);
  const items = explicitAlerts ?? storeAlerts;

  if (!items.length) return null;

  return (
    <div
      role="region"
      aria-label={`Paired machine sign-in for ${agentName}`}
      data-testid="paired-machine-auth-banner"
      className="mt-3 grid gap-2"
    >
      {items.map((alert) => (
        <PairedMachineAuthRow
          key={`${alert.machineId}:${alert.cli}`}
          alert={alert}
          agentName={agentName}
          resolveClient={resolveClient}
          onAuthenticated={onAuthenticated}
        />
      ))}
    </div>
  );
}

function PairedMachineAuthRow({
  alert,
  agentName,
  resolveClient,
  onAuthenticated,
}: {
  alert: PairedMachineAuthAlert;
  agentName: string;
  resolveClient: (machineId: string) => WorkspaceRpcClient | null;
  onAuthenticated?: (machineId: string) => void;
}) {
  const [progress, setProgress] = useState<RemoteSignInProgress | null>(null);
  const [lending, setLending] = useState(false);
  const [showLendConfirm, setShowLendConfirm] = useState(false);
  const [pendingCodeAttemptId, setPendingCodeAttemptId] = useState<string | null>(null);
  const [exchangeCode, setExchangeCode] = useState("");
  const [submittingCode, setSubmittingCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneNotice, setDoneNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const busy =
    progress?.phase === "starting" ||
    (progress?.phase === "browser" && !pendingCodeAttemptId) ||
    progress?.phase === "relaying" ||
    lending ||
    submittingCode;

  const startRelaySignIn = async () => {
    const client = resolveClient(alert.machineId);
    if (!client) {
      setError(`${alert.machineName} is not connected right now. Reconnect it, then try again.`);
      return;
    }
    setError(null);
    setDoneNotice(null);
    setShowLendConfirm(false);
    setPendingCodeAttemptId(null);
    setExchangeCode("");
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const outcome = await signInPairedMachineFromThisComputer(client, {
        machineId: alert.machineId,
        cli: alert.cli,
        signal: controller.signal,
        onProgress: setProgress,
      });
      if (outcome.status === "completed") {
        setProgress(null);
        setDoneNotice(`Signed in to ${agentName} on ${alert.machineName}.`);
        onAuthenticated?.(alert.machineId);
      } else if (outcome.status === "codeExchangePending") {
        setPendingCodeAttemptId(outcome.attemptId);
      } else if (outcome.status === "expired") {
        setProgress(null);
        setError(`Sign-in for ${alert.machineName} expired before completing. Try again.`);
      } else {
        setProgress(null);
      }
    } catch (e) {
      setProgress(null);
      setError(errorMessage(e));
    } finally {
      abortRef.current = null;
    }
  };

  const submitCodeExchange = async () => {
    if (!pendingCodeAttemptId || !exchangeCode.trim()) return;
    const client = resolveClient(alert.machineId);
    if (!client) {
      setError(`${alert.machineName} is not connected right now.`);
      return;
    }
    setError(null);
    setSubmittingCode(true);
    try {
      const outcome = await completePairedMachineCodeExchange(client, {
        machineId: alert.machineId,
        cli: alert.cli,
        attemptId: pendingCodeAttemptId,
        exchangeResponse: exchangeCode.trim(),
      });
      if (outcome.phase === "completed") {
        setPendingCodeAttemptId(null);
        setExchangeCode("");
        setProgress(null);
        setDoneNotice(`Signed in to ${agentName} on ${alert.machineName}.`);
        onAuthenticated?.(alert.machineId);
      } else {
        setError(`Sign-in for ${alert.machineName} did not complete (${outcome.phase}). Try again.`);
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSubmittingCode(false);
    }
  };

  const cancelSignIn = () => {
    abortRef.current?.abort();
  };

  const confirmLendToken = async () => {
    const client = resolveClient(alert.machineId);
    if (!client) {
      setError(`${alert.machineName} is not connected right now.`);
      return;
    }
    setError(null);
    setLending(true);
    try {
      await lendEphemeralAccessGrant(client, {
        machineId: alert.machineId,
        provider: alert.cli,
        optIn: true,
      });
      setShowLendConfirm(false);
      setDoneNotice(`Lent a temporary ${agentName} access token to ${alert.machineName} (memory-only tmpfs, no refresh token).`);
      onAuthenticated?.(alert.machineId);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLending(false);
    }
  };

  return (
    <div
      data-testid="paired-machine-auth-item"
      data-machine-id={alert.machineId}
      className="rounded-lg border border-warning/40 bg-warning/5 p-3"
    >
      <div className="flex flex-wrap items-start gap-2.5">
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-foreground">
            {alert.machineName} needs {agentName} sign-in
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {alert.reason} Complete sign-in in your browser on this computer without opening a remote terminal.
          </p>
          {progress?.phase === "browser" && progress.userCode && (
            <p className="mt-1.5 text-xs text-foreground" role="status">
              Enter code <code className="rounded bg-card px-1.5 py-0.5 font-mono text-xs">{progress.userCode}</code> in your browser.
            </p>
          )}
          {progress && (progress.phase === "starting" || progress.phase === "browser" || progress.phase === "relaying") && (
            <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
              <ProcessingMark size="icon" tone="current" decorative />
              <span>
                {progress.phase === "starting"
                  ? `Starting ${agentName} sign-in on ${alert.machineName}…`
                  : progress.phase === "relaying"
                    ? `Relaying verified callback to ${alert.machineName}…`
                    : `Finish sign-in in your browser; the verified callback relays automatically.`}
              </span>
            </div>
          )}
          {doneNotice && (
            <p role="status" className="mt-1.5 flex items-center gap-1.5 text-xs text-add">
              <ShieldCheck className="size-3.5 shrink-0" aria-hidden />
              <span>{doneNotice}</span>
            </p>
          )}
          {error && (
            <p role="alert" className="mt-1.5 text-xs text-destructive">
              {error}
            </p>
          )}
          {pendingCodeAttemptId && !submittingCode && (
            <div className="mt-2 rounded-md border border-hairline bg-card p-2.5" data-testid="paired-machine-code-exchange">
              <p className="text-xs text-muted-foreground">
                Paste the authorization code or callback URL from your browser to complete sign-in on {alert.machineName}:
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  value={exchangeCode}
                  onChange={(e) => setExchangeCode(e.target.value)}
                  placeholder="Paste authorization code"
                  aria-label="Authorization code"
                  className="min-w-0 flex-1 rounded-md border border-hairline bg-background px-2.5 py-1 text-xs text-foreground"
                />
                <Button size="sm" variant="outline" disabled={!exchangeCode.trim()} onClick={() => void submitCodeExchange()}>
                  Complete sign-in
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPendingCodeAttemptId(null);
                    setExchangeCode("");
                    setProgress(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {showLendConfirm && !busy && (
            <div className="mt-2 rounded-md border border-hairline bg-card p-2.5">
              <p className="text-xs text-muted-foreground">
                {alert.cli === "codex"
                  ? `Opt-in temporary grant (local account): seals your short-lived Codex OAuth access token, ID token, and account ID into an isolated memory-only tmpfs home on ${alert.machineName}. Refresh tokens and permanent API keys are never sent.`
                  : `Opt-in temporary grant (local account): seals only your short-lived Claude OAuth access token into memory on ${alert.machineName} with zero remote files. Refresh tokens and permanent API keys are never sent.`}
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Button size="sm" variant="outline" onClick={() => void confirmLendToken()}>
                  <KeyRound /> Confirm temporary token
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setShowLendConfirm(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {busy ? (
              <Button size="sm" variant="ghost" onClick={cancelSignIn}>
                Cancel sign-in
              </Button>
            ) : (
              <>
                <Button size="sm" variant="outline" onClick={() => void startRelaySignIn()}>
                  Sign in from this computer
                </Button>
                {(alert.cli === "claude" || alert.cli === "codex") && !showLendConfirm && (
                  <Button size="sm" variant="ghost" onClick={() => setShowLendConfirm(true)}>
                    <KeyRound /> Lend temporary token
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => clearPairedMachineUnauthenticated(alert.machineId, alert.cli)}
                >
                  Dismiss
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
