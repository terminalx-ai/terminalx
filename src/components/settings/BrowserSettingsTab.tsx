import { useEffect, useState } from "react";
import { Check, Loader2, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { api, errorMessage, type BrowserRuntimeStatus } from "@/lib/api";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { SettingsCardGroup, SettingsCardRow } from "./SettingsCard";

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
    <div className="flex flex-col gap-6" data-testid="browser-settings-tab">
      <SettingsCardGroup title="Built-in Browser">
        <SettingsCardRow
          label="Built-in browser runtime"
          description={runtimeDescription}
          control={
            status?.binary && !status.browser ? (
              <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void install()}>
                {busy === "install" ? <Loader2 className="animate-spin" /> : null}
                Install Chromium
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void refresh()}>
                {busy === "check" ? <Loader2 className="animate-spin" /> : status?.browser ? <Check /> : <RefreshCw />}
                {status?.browser ? "Ready" : "Re-check"}
              </Button>
            )
          }
        >
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </SettingsCardRow>

        <SettingsCardRow
          wrap
          label="Website links"
          description="Choose whether links clicked in conversations open in TerminalX Browser, your system browser, or ask each time."
          control={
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
          }
        />

        <SettingsCardRow
          label="Link actions"
          description="Show quick browser actions on web links inside transcripts so you can preview pages without leaving the workbench."
          control={
            <Switch
              aria-label="Browser link actions"
              checked={prefs.linkActions}
              onCheckedChange={(linkActions) => setPrefs({ linkActions })}
            />
          }
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="Previews & Forwarding">
        <SettingsCardRow
          wrap
          label="Project previews & port forwarding"
          description="Configure per-project preview URLs under Project settings, or manage cloud workspace port forwarding under Account connections."
          control={
            (onOpenProjectPreview || onOpenPortForwarding) ? (
              <div className="flex flex-wrap items-center gap-2">
                {onOpenProjectPreview && (
                  <Button size="sm" variant="outline" className="rounded-full" onClick={onOpenProjectPreview}>
                    Project preview URLs
                  </Button>
                )}
                {onOpenPortForwarding && (
                  <Button size="sm" variant="outline" className="rounded-full" onClick={onOpenPortForwarding}>
                    Port forwarding
                  </Button>
                )}
              </div>
            ) : undefined
          }
        />
      </SettingsCardGroup>
    </div>
  );
}
