import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { LogoLinear } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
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
    <div className="flex flex-col items-center gap-2 px-6 pb-5 pt-4 text-center" data-testid="connect-linear">
      <LogoLinear className="size-7 text-foreground" aria-hidden />
      <p className="text-sm font-medium text-foreground">Connect Linear</p>
      <p className="max-w-[36ch] text-xs leading-relaxed text-muted-foreground">Start sessions from your Linear issues. Connect with OAuth or a personal API key.</p>
      {entering ? (
        <form
          className="mt-1 flex w-full max-w-sm flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void connect();
          }}
        >
          <input
            autoFocus
            type="password"
            aria-label="Linear API key"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="lin_api_…"
            className="h-8 w-full rounded-md bg-well px-2.5 font-mono text-xs outline-none ring-1 ring-hairline placeholder:text-faint focus:ring-ring/60"
          />
          <div className="flex items-center justify-between gap-2">
            <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={() => void openExternalWebUrl(LINEAR_KEYS_URL).catch(() => {})}>
              Create a key in Linear
            </button>
            <Button size="sm" type="submit" disabled={!key.trim() || saving}>
              {saving && <ProcessingMark size="icon" tone="current" decorative />}
              Connect
            </Button>
          </div>
          {error && (
            <p role="alert" className="text-left text-xs text-destructive">
              {error}
            </p>
          )}
        </form>
      ) : (
        <div className="mt-1 flex flex-col items-center gap-2">
          <Button size="sm" className="gap-1.5" disabled={saving} onClick={() => void startOAuth()}>
            {(saving || connectingOAuth) ? <ProcessingMark size="icon" tone="current" decorative /> : <LogoLinear aria-hidden />}
            {connectingOAuth ? "Waiting for Linear…" : "Connect Linear"}
          </Button>
          <button
            type="button"
            className="text-xs text-muted-foreground underline decoration-hairline-strong underline-offset-2 hover:text-foreground"
            onClick={() => setEntering(true)}
          >
            Use an API key instead
          </button>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
