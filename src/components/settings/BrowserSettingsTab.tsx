import { useEffect, useState } from "react";
import { Check, Globe, Loader2, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { api, errorMessage, type BrowserRuntimeStatus } from "@/lib/api";
import { setPrefs, usePrefs } from "@/lib/prefs";

/**
 * Settings → Browser: built-in browser runtime, website link routing, link actions,
 * and preview / port forwarding shortcuts.
 */
export function BrowserSettingsTab({
  onOpenProjectPreview,
  onOpenPortForwarding,
}: {
  onOpenProjectPreview?: () => void;
  onOpenPortForwarding?: () => void;
}) {
  const prefs = usePrefs();
  const [status, setStatus] = useState<BrowserRuntimeStatus | null>(null);
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    setBusy("check");
    setError(null);
    try {
      setStatus(await api.browserRuntimeStatus());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const install = async () => {
    setBusy("install");
    setError(null);
    try {
      setStatus(await api.browserInstallBrowser());
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const runtimeDescription = !status
    ? "Checking the built-in agent-browser runtime…"
    : !status.binary
      ? "The agent-browser runtime is not bundled with this build. Agents cannot open browser tabs until it is available."
      : !status.browser
        ? `agent-browser ${status.version ?? "?"} is ready, but no Chrome or Chromium was found. Install Chromium for agents to drive.`
        : `agent-browser ${status.version ?? "?"} drives ${status.browser}. Agents open preview and web tabs directly inside TerminalX.`;

  return (
    <div className="flex flex-col" data-testid="browser-settings-tab">
      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Built-in browser runtime</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{runtimeDescription}</p>
          </div>
          <div className="shrink-0">
            {status?.binary && !status.browser ? (
              <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void install()}>
                {busy === "install" ? <Loader2 className="animate-spin" /> : null}
                Install Chromium
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void refresh()}>
                {busy === "check" ? <Loader2 className="animate-spin" /> : status?.browser ? <Check /> : <RefreshCw />}
                {status?.browser ? "Ready" : "Re-check"}
              </Button>
            )}
          </div>
        </div>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Website links</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Choose whether links clicked in conversations open in TerminalX Browser, your system browser, or ask each time.
            </p>
          </div>
          <div className="shrink-0">
            <Segmented
              aria-label="Browser website links"
              value={prefs.linkBrowser}
              onChange={(value) => setPrefs({ linkBrowser: value, linkBrowserChosen: true })}
              options={[
                { value: "ask", label: "Ask every time" },
                { value: "system", label: "System Browser" },
                { value: "terminalx", label: "TerminalX Browser" },
              ]}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Link actions</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Show quick browser actions on web links inside transcripts so you can preview pages without leaving the workbench.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Browser link actions"
              checked={prefs.linkActions}
              onCheckedChange={(linkActions) => setPrefs({ linkActions })}
            />
          </div>
        </div>
      </div>

      <div className="mt-5 rounded-2xl border border-hairline bg-veil-card p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-veil-raised text-muted-foreground">
            <Globe className="size-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Project previews &amp; port forwarding</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Configure per-project preview URLs under Project settings, or manage cloud workspace port forwarding under Account connections.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {onOpenProjectPreview && (
                <Button size="sm" variant="outline" className="rounded-full" onClick={onOpenProjectPreview}>
                  Project preview URLs
                </Button>
              )}
              {onOpenPortForwarding && (
                <Button size="sm" variant="ghost" className="rounded-full" onClick={onOpenPortForwarding}>
                  Port forwarding
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
