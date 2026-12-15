import { useCallback, useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Check, CircleAlert, ExternalLink, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { errorMessage, issues, LINEAR_STATUS_EVENT, type LinearStatus } from "@/lib/api";
import { forgetIssueViewers } from "@/lib/issueViewer";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { secretStoreThe, secretStoreShort, secretStoreWord } from "@/lib/platform";

const LINEAR_KEYS_URL = "https://linear.app/settings/account/security";

export function useLinearStatus(revision?: number) {
  const [status, setStatus] = useState<LinearStatus | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await issues.linearStatus();
      if (next && typeof next.connected === "boolean") setStatus(next);
    } catch {
      setStatus({ connected: false });
    }
  }, []);

  useEffect(() => {
    let live = true;
    void Promise.resolve()
      .then(() => issues.linearStatus())
      .then((value) => {
        if (live && value && typeof value.connected === "boolean") setStatus(value);
      })
      .catch(() => {
        if (live) setStatus({ connected: false });
      });
    let unlisten: (() => void) | undefined;
    void listen<LinearStatus>(LINEAR_STATUS_EVENT, ({ payload }) => {
      if (live && payload && typeof payload.connected === "boolean") {
        forgetIssueViewers("linear");
        setStatus(payload);
      }
    })
      .then((fn) => {
        if (live) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, [revision]);

  return { status, setStatus, reload };
}

export function LinearManageDialog({
  open,
  status,
  onStatusChange,
  onClose,
}: {
  open: boolean;
  status: LinearStatus;
  onStatusChange: (next: LinearStatus) => void;
  onClose: () => void;
}) {
  const [showApiKey, setShowApiKey] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [pasteLink, setPasteLink] = useState("");
  const [busy, setBusy] = useState<"oauth" | "key" | "disconnect" | "paste" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isOAuth = status.connected && status.method === "oauth";
  const isApiKey = status.connected && status.method === "api_key";

  const startOAuth = async () => {
    setBusy("oauth");
    setError(null);
    try {
      const next = await issues.linearOAuthStart();
      if (next) onStatusChange(next);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const saveApiKey = async () => {
    if (!apiKey.trim()) return;
    setBusy("key");
    setError(null);
    try {
      const next = await issues.linearSetApiKey(apiKey.trim());
      forgetIssueViewers("linear");
      if (next) onStatusChange(next);
      setApiKey("");
      setShowApiKey(false);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    setError(null);
    try {
      const next = await issues.linearOAuthDisconnect(true);
      forgetIssueViewers("linear");
      if (next) onStatusChange(next);
      onClose();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const submitCallbackLink = async () => {
    if (!pasteLink.trim()) return;
    setBusy("paste");
    setError(null);
    try {
      const next = await issues.linearOAuthPasteCallback(pasteLink.trim());
      forgetIssueViewers("linear");
      if (next) onStatusChange(next);
      setPasteLink("");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent width="max-w-md" data-testid="linear-manage-dialog">
        <DialogTitle className="text-base font-medium">Linear connection</DialogTitle>
        <DialogDescription className="mt-1 text-xs text-muted-foreground">
          {isOAuth
            ? `Connected with OAuth${status.workspace ? ` to ${status.workspace}` : ""}. Access and refresh tokens are kept in ${secretStoreThe} and refresh automatically.`
            : isApiKey
              ? `Connected with a personal API key${status.viewer ? ` as ${status.viewer}` : ""}. Switch to OAuth so tokens stay in ${secretStoreThe} and rotate automatically.`
              : "Connect Linear with OAuth or use a personal API key."}
        </DialogDescription>

        {status.connected && (
          <dl className="mt-4 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-lg border border-hairline bg-well/50 p-3 text-xs">
            <dt className="text-faint">Workspace</dt>
            <dd className="truncate font-medium text-foreground">{status.workspace ?? "Connected workspace"}</dd>
            {status.viewer && (
              <>
                <dt className="text-faint">Account</dt>
                <dd className="truncate text-foreground">{status.viewer}</dd>
              </>
            )}
            <dt className="text-faint">Method</dt>
            <dd className="text-foreground">{isOAuth ? `OAuth (${secretStoreWord})` : "Personal API key"}</dd>
            {isOAuth && status.scopes && status.scopes.length > 0 && (
              <>
                <dt className="text-faint">Scopes</dt>
                <dd className="font-mono text-2xs text-muted-foreground">{status.scopes.join(", ")}</dd>
              </>
            )}
          </dl>
        )}

        {status.connecting && (
          <div className="mt-3 flex flex-col gap-2 rounded-lg bg-well px-3 py-2.5 text-xs text-muted-foreground">
            <div className="flex items-center gap-2">
              <ProcessingMark tone="current" decorative className="size-3.5" />
              <span>Finish authorizing Linear in your browser, then return here.</span>
            </div>
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void submitCallbackLink();
              }}
            >
              <input
                type="text"
                aria-label="Linear callback link"
                value={pasteLink}
                onChange={(event) => setPasteLink(event.target.value)}
                placeholder="Paste terminalx://linear/callback… if the browser did not return"
                className="h-7 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2 font-mono text-2xs outline-none placeholder:text-faint"
              />
              <Button size="xs" type="submit" variant="outline" disabled={busy !== null || !pasteLink.trim()}>
                Apply
              </Button>
            </form>
          </div>
        )}

        {isApiKey && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-accent/30 bg-accent/5 p-3 text-xs">
            <span className="text-muted-foreground">{`Switch to OAuth to replace the static API key with auto-refreshing tokens kept in ${secretStoreShort}.`}</span>
            <Button size="sm" variant="accent" className="shrink-0" disabled={busy !== null} onClick={() => void startOAuth()}>
              {busy === "oauth" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
              Switch to OAuth
            </Button>
          </div>
        )}

        <div className="mt-3 flex flex-col gap-2">
          <button
            type="button"
            className="self-start text-xs text-muted-foreground underline decoration-hairline-strong underline-offset-2 hover:text-foreground"
            onClick={() => setShowApiKey((v) => !v)}
          >
            {showApiKey ? "Hide API key form" : "Use an API key instead"}
          </button>
          {showApiKey && (
            <form
              className="flex flex-col gap-2 rounded-lg border border-hairline bg-well/40 p-3"
              onSubmit={(event) => {
                event.preventDefault();
                void saveApiKey();
              }}
            >
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  aria-label="Linear API key"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder="lin_api_…"
                  spellCheck={false}
                  className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2 font-mono text-xs outline-none placeholder:text-faint focus-visible:border-ring"
                />
                <Button size="sm" variant="outline" type="submit" disabled={busy !== null || !apiKey.trim()}>
                  {busy === "key" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
                  Save key
                </Button>
              </div>
              <button
                type="button"
                className="inline-flex items-center gap-1 self-start text-2xs text-muted-foreground hover:text-foreground hover:underline"
                onClick={() => void openExternalWebUrl(LINEAR_KEYS_URL)}
              >
                Create a personal API key in Linear <ExternalLink className="size-3" />
              </button>
            </form>
          )}
        </div>

        {(error || status.lastError) && (
          <p role="alert" className="mt-3 text-xs text-destructive">
            {error ?? status.lastError}
          </p>
        )}

        <div className="mt-4 flex items-center justify-between gap-2">
          {status.connected ? (
            <Button size="sm" variant="outline" className="text-destructive" disabled={busy !== null} onClick={() => void disconnect()}>
              {busy === "disconnect" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
              Disconnect
            </Button>
          ) : (
            <Button size="sm" variant="accent" disabled={busy !== null} onClick={() => void startOAuth()}>
              {busy === "oauth" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
              Connect Linear
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Shared Linear connection row rendered in both Settings › Account (09.06, 09.41)
 * and Settings › Connections › Accounts (09.24).
 */
export function LinearAccountRow({
  variant,
  revision,
}: {
  variant: "account" | "connections";
  revision?: number;
}) {
  const { status, setStatus } = useLinearStatus(revision);
  const [manageOpen, setManageOpen] = useState(false);
  const [showInlineKey, setShowInlineKey] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"oauth" | "refresh" | "key" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const linear: LinearStatus = status ?? { connected: false };
  const isOAuth = linear.connected && linear.method === "oauth";
  const isApiKey = linear.connected && linear.method === "api_key";

  const startOAuth = async () => {
    setBusy("oauth");
    setError(null);
    try {
      const next = await issues.linearOAuthStart();
      if (next) setStatus(next);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const refresh = async () => {
    setBusy("refresh");
    setError(null);
    try {
      const next = await issues.linearOAuthRefresh();
      forgetIssueViewers("linear");
      if (next) setStatus(next);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const saveKey = async (value: string) => {
    setBusy("key");
    setError(null);
    try {
      const next = await issues.linearSetApiKey(value);
      forgetIssueViewers("linear");
      if (next) setStatus(next);
      setKey("");
      setShowInlineKey(false);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const description = isOAuth
    ? variant === "connections"
      ? `Connected with OAuth${linear.workspace ? ` to ${linear.workspace}` : ""}. Tokens are in ${secretStoreThe} and refresh on their own.`
      : `Connected to the ${linear.workspace ?? "Linear"} workspace. Issues open as sessions.`
    : isApiKey
      ? `Connected as ${linear.viewer ?? "you"} with a personal API key.`
      : "Connect your Linear workspace with OAuth to open issues as sessions.";

  return (
    <div className={variant === "account" ? "px-4 py-3.5" : "py-3"} data-testid={`linear-row-${variant}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className={variant === "account" ? "flex items-center gap-2 text-sm font-medium text-foreground" : "flex items-center gap-2 text-xs font-medium"}>
            <span>Linear</span>
            {linear.connected ? (
              <span className="inline-flex items-center gap-1 text-2xs font-normal text-add">
                <Check className="size-3" /> {isOAuth ? "OAuth" : "API key"}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-2xs font-normal text-faint">
                <CircleAlert className="size-3" /> Not connected
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {linear.connected ? (
            <>
              {isApiKey && (
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void startOAuth()}>
                  {busy === "oauth" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
                  Switch to OAuth
                </Button>
              )}
              {variant === "account" && (
                <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void refresh()}>
                  {busy === "refresh" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <RefreshCw className="size-3.5" />}
                  Refresh
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={() => setManageOpen(true)}>
                Manage
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void startOAuth()}>
              {busy === "oauth" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
              Connect Linear
            </Button>
          )}
        </div>
      </div>

      {linear.connecting && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-md bg-well px-2.5 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-2">
            <ProcessingMark tone="current" decorative className="size-3.5" /> Finish connecting Linear in your browser, then return here.
          </span>
          <Button size="xs" variant="ghost" onClick={() => void issues.linearOAuthCancel().then((next) => next && setStatus(next)).catch(() => {})}>
            Cancel
          </Button>
        </div>
      )}

      {!linear.connected && (
        <div className="mt-2">
          <button
            type="button"
            className="text-xs text-muted-foreground underline decoration-hairline-strong underline-offset-2 hover:text-foreground"
            onClick={() => setShowInlineKey((v) => !v)}
          >
            Use an API key instead
          </button>
          {showInlineKey && (
            <div className="mt-2 flex items-center gap-2">
              <input
                type="password"
                aria-label="Linear API key"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !busy && key.trim() && void saveKey(key)}
                placeholder="lin_api_…"
                spellCheck={false}
                className="h-8 min-w-0 flex-1 rounded-md bg-well px-2 font-mono text-xs outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40"
              />
              <Button size="sm" variant="outline" disabled={busy !== null || !key.trim()} onClick={() => void saveKey(key)}>
                {busy === "key" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null} Save
              </Button>
            </div>
          )}
        </div>
      )}

      {(error || linear.lastError) && <div role="alert" className="mt-2 text-xs text-destructive">{error ?? linear.lastError}</div>}

      <LinearManageDialog
        open={manageOpen}
        status={linear}
        onStatusChange={(next) => setStatus(next)}
        onClose={() => setManageOpen(false)}
      />
    </div>
  );
}
