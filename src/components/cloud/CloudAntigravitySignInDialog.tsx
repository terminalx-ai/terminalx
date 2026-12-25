import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { isAntigravityAuthorizeUrl, type RuntimeAntigravitySignInStatus, type RuntimeAntigravityStatus, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { Check, ExternalLink, LogOut, Sparkles } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { retainCloudConnection, waitCloudConnected } from "@/lib/cloudConnections";
import { openExternalWebUrl } from "@/lib/externalUrl";

export interface CloudAntigravitySignInTarget {
  orgId: string;
  workspaceId: string;
  name: string;
  /** Invoked once when sign-in succeeds (e.g. so a failed turn can stop the stale agent and retry). */
  onSignedIn?: () => void;
}

let currentTarget: CloudAntigravitySignInTarget | null = null;
const listeners = new Set<() => void>();

function setTarget(next: CloudAntigravitySignInTarget | null) {
  currentTarget = next;
  for (const listener of listeners) listener();
}

export function openCloudAntigravitySignInDialog(target: CloudAntigravitySignInTarget) {
  setTarget(target);
}

export function closeCloudAntigravitySignInDialog() {
  setTarget(null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function useAntigravitySignInTarget(): CloudAntigravitySignInTarget | null {
  return useSyncExternalStore(
    subscribe,
    () => currentTarget,
    () => null,
  );
}

const POLL_MS = 500;
const MAX_START_WAIT_MS = 20_000;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  return "Could not reach this workspace. Try again in a moment.";
}

export function CloudAntigravitySignInDialog({
  target,
  onClose,
}: {
  target: CloudAntigravitySignInTarget;
  onClose: () => void;
}) {
  const [client, setClient] = useState<WorkspaceRpcClient | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [status, setStatus] = useState<RuntimeAntigravityStatus | null>(null);
  const [flow, setFlow] = useState<RuntimeAntigravitySignInStatus | null>(null);
  const [codeDraft, setCodeDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openedFlowRef = useRef<string | null>(null);
  const startedAtRef = useRef<number>(0);

  useEffect(() => {
    let active = true;
    let released = false;
    let acquired: Awaited<ReturnType<typeof retainCloudConnection>> | null = null;
    setConnecting(true);
    setUnsupported(false);
    setError(null);
    setStatus(null);
    setFlow(null);
    setCodeDraft("");
    openedFlowRef.current = null;

    void retainCloudConnection({ orgId: target.orgId, workspaceId: target.workspaceId })
      .then(async (lease) => {
        if (released) {
          lease.release();
          return;
        }
        acquired = lease;
        const connected = await waitCloudConnected(lease, 15_000);
        if (!active) return;
        setClient(connected);
        if (!connected.hasCapability("antigravity-login/1")) {
          setUnsupported(true);
          return;
        }
        const next = await connected.antigravityStatus();
        if (!active) return;
        setStatus(next);
        setFlow(next.signIn);
      })
      .catch((err: unknown) => {
        if (active) setError(errorText(err));
      })
      .finally(() => {
        if (active) setConnecting(false);
      });

    return () => {
      active = false;
      released = true;
      acquired?.release();
    };
  }, [target.orgId, target.workspaceId]);

  const openAuthUrl = useCallback((url: string) => {
    if (!isAntigravityAuthorizeUrl(url)) {
      setError("The workspace returned an unexpected sign-in URL.");
      return;
    }
    void openExternalWebUrl(url).catch(() => {
      setError("Could not open your browser automatically. Click Open sign-in page again.");
    });
  }, []);

  useEffect(() => {
    if (!flow || flow.phase !== "waiting" || !flow.flowId || !flow.authorizationUrl) return;
    if (openedFlowRef.current === flow.flowId) return;
    openedFlowRef.current = flow.flowId;
    openAuthUrl(flow.authorizationUrl);
  }, [flow, openAuthUrl]);

  useEffect(() => {
    if (!client || !flow) return;
    if (flow.phase !== "starting" && flow.phase !== "verifying") return;
    let active = true;
    const timer = setInterval(() => {
      if (flow.phase === "starting" && startedAtRef.current > 0 && Date.now() - startedAtRef.current > MAX_START_WAIT_MS) {
        setError("Timed out waiting for Antigravity to produce a sign-in link. Try again.");
        setFlow((prev) => (prev ? { ...prev, phase: "failed" } : prev));
        return;
      }
      void client
        .antigravityStatus()
        .then((next) => {
          if (!active) return;
          setStatus(next);
          setFlow(next.signIn);
          if (next.signIn.phase === "failed" && next.signIn.error) setError(next.signIn.error);
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [client, flow?.phase]);

  const startSignIn = async () => {
    if (!client || busy) return;
    setBusy(true);
    setError(null);
    setCodeDraft("");
    openedFlowRef.current = null;
    startedAtRef.current = Date.now();
    try {
      const next = await client.antigravityStartSignIn();
      setFlow(next);
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const completeSignIn = async () => {
    const pasted = codeDraft.trim();
    const flowId = flow?.flowId;
    if (!client || !flowId || !pasted || busy) return;
    setBusy(true);
    setError(null);
    setCodeDraft("");
    try {
      const next = await client.antigravityCompleteSignIn(flowId, pasted);
      setFlow(next);
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelSignIn = async () => {
    if (!client || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await client.antigravityCancelSignIn();
      setFlow(next);
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    if (!client || busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await client.antigravitySignOut();
      setFlow(next);
      setStatus((prev) => (prev ? { ...prev, signedIn: false, signIn: next } : prev));
    } catch (err: unknown) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const phase = flow?.phase ?? "idle";
  const signedIn = Boolean(status?.signedIn) || phase === "signed_in";
  const cliAvailable = status?.cliAvailable ?? true;

  const notifiedSignedInRef = useRef(false);
  useEffect(() => {
    notifiedSignedInRef.current = false;
  }, [target]);
  useEffect(() => {
    if (!signedIn) {
      notifiedSignedInRef.current = false;
      return;
    }
    if (notifiedSignedInRef.current) return;
    notifiedSignedInRef.current = true;
    target.onSignedIn?.();
  }, [signedIn, target]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-md" data-testid="cloud-antigravity-sign-in-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-accent" />
            Antigravity sign-in
          </DialogTitle>
          <DialogDescription>
            Sign in with your Google subscription directly inside <span className="font-medium text-foreground">{target.name}</span> using its own Antigravity CLI (<code className="text-xs">agy acp --login</code>).
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 pt-1">
          {connecting ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <ProcessingMark state="working" decorative className="size-4" />
              Connecting to {target.name}…
            </div>
          ) : unsupported ? (
            <p className="rounded-md border border-border bg-surface-muted px-3 py-2 text-xs text-muted-foreground">
              This workspace runtime predates per-workspace Antigravity sign-in. Restart or recreate the workspace to update its runtime.
            </p>
          ) : !cliAvailable ? (
            <p className="rounded-md border border-border bg-surface-muted px-3 py-2 text-xs text-muted-foreground">
              Antigravity CLI (<code>agy</code>) is not installed in this workspace.
            </p>
          ) : phase === "starting" || phase === "verifying" ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <ProcessingMark state="working" decorative className="size-4" />
              {phase === "starting" ? "Starting agy acp --login on this workspace…" : "Verifying sign-in code on this workspace…"}
            </div>
          ) : phase === "waiting" ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                Finish signing in on Google’s page, then paste the temporary verification code (or full <code className="text-2xs">antigravity.google/oauth-callback</code> URL) below.
              </p>
              <input
                type="password"
                value={codeDraft}
                onChange={(event) => {
                  setCodeDraft(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="Paste code or callback URL"
                aria-label="Antigravity verification code"
                autoComplete="off"
                className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                disabled={busy}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void completeSignIn();
                }}
              />
            </div>
          ) : signedIn ? (
            <div className="flex items-start gap-2.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-sm">
              <Check className="mt-0.5 size-4 shrink-0 text-emerald-500" />
              <div>
                <p className="font-medium text-foreground">Signed in on {target.name}</p>
                <p className="text-xs text-muted-foreground">
                  Antigravity sessions in this workspace use your Google subscription directly.
                </p>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Credentials stay inside this workspace and are never sent to TerminalX servers.
            </p>
          )}

          {error ? (
            <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2 pt-1">
            {connecting || unsupported || !cliAvailable ? (
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                Close
              </Button>
            ) : phase === "starting" || phase === "verifying" ? (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void cancelSignIn()}>
                Cancel sign-in
              </Button>
            ) : phase === "waiting" ? (
              <>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void cancelSignIn()}>
                  Cancel
                </Button>
                {flow?.authorizationUrl ? (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => openAuthUrl(flow.authorizationUrl!)}>
                    <ExternalLink className="size-3.5" />
                    Open sign-in page
                  </Button>
                ) : null}
                <Button type="button" size="sm" disabled={!codeDraft.trim() || busy} onClick={() => void completeSignIn()}>
                  Complete sign-in
                </Button>
              </>
            ) : signedIn ? (
              <>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void signOut()}>
                  <LogOut className="size-3.5" />
                  Sign out
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void startSignIn()}>
                  Sign in again
                </Button>
                <Button type="button" size="sm" onClick={onClose}>
                  Done
                </Button>
              </>
            ) : (
              <>
                <Button type="button" variant="outline" size="sm" onClick={onClose}>
                  Cancel
                </Button>
                <Button type="button" size="sm" disabled={busy} onClick={() => void startSignIn()}>
                  Sign in with Google
                </Button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function CloudAntigravitySignInDialogHost() {
  const target = useAntigravitySignInTarget();
  if (!target) return null;
  return <CloudAntigravitySignInDialog target={target} onClose={closeCloudAntigravitySignInDialog} />;
}
