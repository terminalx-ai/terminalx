import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { LogoLinear } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/controls";
import { errorMessage, issues as issuesApi, LINEAR_STATUS_EVENT, type LinearStatus } from "@/lib/api";

const LINEAR_KEYS_URL = "https://linear.app/settings/account/security";

/** Linear is not connected yet: start OAuth in the browser, or fall back to an API key. */
export function ConnectLinear({ onConnected }: { onConnected: () => void }) {
  const [entering, setEntering] = useState(false);
  const [connectingOAuth, setConnectingOAuth] = useState(false);
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    void listen<LinearStatus>(LINEAR_STATUS_EVENT, ({ payload }) => {
      if (!live || !payload) return;
      if (payload.connected) {
        setConnectingOAuth(false);
        onConnected();
      } else if (!payload.connecting) {
        setConnectingOAuth(false);
        if (payload.lastError) setError(payload.lastError);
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
  }, [onConnected]);

  const startOAuth = async () => {
    setSaving(true);
    setError(null);
    try {
      const status = await issuesApi.linearOAuthStart();
      if (status?.connected) onConnected();
      else setConnectingOAuth(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const connect = async () => {
    if (!key.trim() || saving) return;
    setSaving(true);
    setError(null);
    try {
      const status = await issuesApi.linearSetApiKey(key.trim());
      if (status.connected) onConnected();
      else setError("Linear did not accept that key.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center" data-testid="connect-linear">
      <LogoLinear className="size-7 text-foreground" aria-hidden />
      <p className="text-base font-medium text-foreground">Connect Linear</p>
      <p className="max-w-[36ch] text-body text-muted-foreground">Start sessions from your Linear issues. You sign in in your browser.</p>
      {entering ? (
        <form
          className="mt-3 flex w-full max-w-sm flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <TextField
            autoFocus
            type="password"
            aria-label="Linear API key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="lin_api_…"
            className="font-mono"
          />
          <div className="flex items-center justify-between gap-2">
            <button type="button" className="rounded text-body text-muted-foreground underline decoration-hairline-strong underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45" onClick={() => void openExternalWebUrl(LINEAR_KEYS_URL).catch(() => {})}>
              Create a key in Linear
            </button>
            <Button size="sm" type="submit" disabled={!key.trim() || saving}>
              {saving && <ProcessingMark size="icon" tone="current" decorative />}
              Connect
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-left text-body text-destructive">
              {error}
            </p>
          )}
        </form>
      ) : (
        <div className="mt-3 flex flex-col items-center gap-2">
          <Button size="sm" className="gap-1.5" disabled={saving} onClick={() => void startOAuth()}>
            {(saving || connectingOAuth) ? <ProcessingMark size="icon" tone="current" decorative /> : <LogoLinear aria-hidden />}
            {connectingOAuth ? "Waiting for Linear…" : "Connect Linear"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setEntering(true)}>Use an API key instead</Button>
          {error && (
            <p role="alert" className="text-body text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
