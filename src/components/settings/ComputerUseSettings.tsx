import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState } from "react";
import { Check, Radio } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { api, errorMessage, type ComputerPermissionId, type ComputerPermissionStatus } from "@/lib/api";
import {
  DEFAULT_LIVE_DIVE_MODELS,
  DEFAULT_LOCAL_OLLAMA_URL,
  useLiveDive,
  type LiveDiveMode,
  type LiveDiveProvider,
} from "@/lib/liveDive";
import { openLiveDive } from "@/lib/sessions";

const COMPUTER_PERMISSIONS: { id: ComputerPermissionId; label: string; description: string }[] = [
  {
    id: "accessibility",
    label: "Accessibility",
    description: "Lets agents read app windows as accessibility trees and press, type, scroll, and drag in them.",
  },
  {
    id: "screenshots",
    label: "Screen Recording",
    description: "Lets agents capture a screenshot of the window they are working in.",
  },
];

/**
 * Computer use permissions belong to the bundled "TerminalX Computer Use Helper"
 * helper app, not to TerminalX itself, so an agent shell needs no grants of
 * its own. Each Grant button opens the macOS prompt through that helper; the
 * status re-polls while a prompt is open so the row flips without a restart.
 */
export function ComputerUseRows() {
  const [status, setStatus] = useState<ComputerPermissionStatus | null>(null);
  const [preconditions, setPreconditions] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ComputerPermissionId | "reset" | null>(null);
  const [polling, setPolling] = useState(false);
  const refresh = async () => {
    try {
      const next = await api.computerPermissionStatus();
      if (next.platform !== "macos") {
        const setup = await api.computerOpenPermission(null);
        setPreconditions(setup.nextStep?.split("\n") ?? []);
      }
      setStatus(next);
      setError(null);
      return next;
    } catch (e) {
      setError(errorMessage(e));
      return null;
    }
  };
  useEffect(() => {
    void refresh();
  }, []);
  useEffect(() => {
    if (!polling) return;
    const started = Date.now();
    const timer = setInterval(async () => {
      const next = await refresh();
      const done = next?.permissions.every((p) => p.status === "granted") ?? false;
      if (done || Date.now() - started > 5 * 60_000) setPolling(false);
    }, 2000);
    return () => clearInterval(timer);
  }, [polling]);
  const grant = async (id: ComputerPermissionId) => {
    setBusy(id);
    setError(null);
    try {
      await api.computerOpenPermission(id);
      setPolling(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const reset = async () => {
    setBusy("reset");
    setError(null);
    try {
      setStatus(await api.computerResetPermissions());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  if (status && status.platform !== "macos") return (
    <div className="flex flex-col" data-testid="computer-use-settings">
      <RegisteredSetting setting="general.computerUse" stacked control={null} />
      <ul className="ml-8 list-disc space-y-1 px-4 pb-3.5 text-xs leading-relaxed text-muted-foreground">
        {preconditions.map((item) => <li key={item}>{item}</li>)}
      </ul>
      {error && <div className="px-4 pb-3 text-xs text-destructive">{error}</div>}
      <LiveDiveCompactSettings />
    </div>
  );
  const unavailable = status?.helperUnavailableReason ?? null;
  const allGranted = status?.permissions.every((p) => p.status === "granted") ?? false;
  // Helpers from older versions trust whoever starts them (PRO-90), so this
  // version's helper is a new app to macOS and the app removes the old one's
  // permission at every launch. `legacyHelper` is what this launch's removal
  // reported; only a removal that failed asks the person to do it by hand.
  const legacy = !unavailable ? status?.legacyHelper ?? null : null;
  const explainNewHelper = Boolean(legacy) && !allGranted;
  const removalFailed = legacy?.removed === false;
  return (
    <div className="flex flex-col" data-testid="computer-use-settings">
      <RegisteredSetting setting="general.computerUse"
        stacked
        description={
          unavailable
            ? `The TerminalX Computer Use Helper app is missing (${unavailable}). Reinstall TerminalX to restore desktop automation for agents.`
            : "Agents drive desktop apps through terminalx computer … using the bundled TerminalX Computer Use Helper, which holds these permissions so shells never need them. TerminalX itself should not be listed under Accessibility or Screen Recording in System Settings: remove it if it is, or every program an agent runs has those permissions too."
        }
        control={
          !unavailable && status ? (
            <Button size="xs" variant="ghost" className="rounded-full" disabled={busy !== null} onClick={() => void reset()}>
              {busy === "reset" ? <ProcessingMark size="icon" tone="current" decorative /> : null}
              Reset permissions
            </Button>
          ) : null
        }
      />
      {!unavailable && (
        <div className="flex flex-col gap-2 px-4 pb-3.5">
          {COMPUTER_PERMISSIONS.map((permission) => {
            const state = status?.permissions.find((p) => p.id === permission.id)?.status ?? null;
            const granted = state === "granted";
            return (
              <div key={permission.id} className="flex items-center justify-between gap-4 border-l border-hairline py-1 pl-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">{permission.label}</div>
                  <div className="text-xs leading-relaxed text-muted-foreground">{permission.description}</div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0 rounded-full"
                  disabled={granted || busy !== null || !status}
                  onClick={() => void grant(permission.id)}
                  aria-label={granted ? `${permission.label} granted` : `Grant ${permission.label}`}
                >
                  {busy === permission.id ? <ProcessingMark size="icon" tone="current" decorative /> : granted ? <Check /> : null}
                  {granted ? "Granted" : state === null ? "Checking…" : "Grant…"}
                </Button>
              </div>
            );
          })}
        </div>
      )}
      {(explainNewHelper || removalFailed) && (
        <div className="mx-4 mb-3.5 rounded-lg border border-hairline bg-well px-3 py-2 text-xs leading-relaxed text-muted-foreground" role="note" data-testid="computer-use-upgrade-note">
          {explainNewHelper && (
            <p>
              <span className="font-medium text-foreground">If you allowed computer use in an earlier TerminalX:</span> its helper was replaced for security by "TerminalX Computer Use Helper", which only answers TerminalX itself. macOS treats it as a new app, so grant both permissions to it here once more.
              {legacy?.removed ? " The old helper's permission has been removed." : ""}
            </p>
          )}
          {removalFailed && (
            <p className={explainNewHelper ? "mt-1.5" : undefined} role="alert">
              <span className="font-medium text-foreground">Remove the old helper yourself.</span> TerminalX could not remove the permission of the helper from an older version. Open System Settings → Privacy & Security and, under both Accessibility and Screen Recording, remove "TerminalX Computer Use" with the − button. Keep "TerminalX Computer Use Helper". While the old one is listed, any program on this Mac can use it to press TerminalX's buttons. TerminalX tries again each time it starts.
            </p>
          )}
        </div>
      )}
      {polling && !allGranted && (
        <div className="px-4 pb-3 text-xs text-muted-foreground">Waiting for the macOS prompt… allow "TerminalX Computer Use Helper" in System Settings.</div>
      )}
      {error && <div className="px-4 pb-3 text-xs text-destructive">{error}</div>}
      <LiveDiveCompactSettings />
    </div>
  );
}

const LIVE_DIVE_PROVIDERS: { value: LiveDiveProvider; label: string }[] = [
  { value: "geminiLive", label: "Gemini Live" },
  { value: "openaiRealtime", label: "OpenAI Realtime" },
  { value: "localOllama", label: "Local Ollama" },
];

const LIVE_DIVE_MODES: { value: LiveDiveMode; label: string }[] = [
  { value: "guide", label: "Guide" },
  { value: "background", label: "Background" },
  { value: "drive", label: "Drive" },
  { value: "dryRun", label: "Dry-run" },
];

/** Compact Live Dive configuration strip embedded inside Computer Use settings. */
function LiveDiveCompactSettings() {
  const { settings, loading, error, updateSettings } = useLiveDive();

  const handleProviderChange = (provider: LiveDiveProvider) => {
    const model = DEFAULT_LIVE_DIVE_MODELS[provider];
    void updateSettings(
      provider === "localOllama"
        ? { provider, model, endpointUrl: settings.endpointUrl || DEFAULT_LOCAL_OLLAMA_URL }
        : { provider, model },
    );
  };

  return (
    <div
      className="mx-4 mb-3.5 rounded-xl border border-hairline bg-well/60 p-3.5"
      data-testid="computer-use-live-dive-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
        <div className="flex items-center gap-2">
          <Radio className="size-3.5 text-accent" aria-hidden />
          <div>
            <div className="text-xs font-semibold text-foreground">Live Dive</div>
            <div className="text-2xs text-muted-foreground">
              Voice + vision desktop overlay, annotations, and session HUD defaults.
            </div>
          </div>
        </div>
        <Button
          size="xs"
          variant="outline"
          onClick={() => openLiveDive()}
          data-testid="settings-open-live-dive-btn"
        >
          Open Live Dive
        </Button>
      </div>

      <div className="flex flex-col gap-3 border-t border-hairline pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">Provider</span>
          <Segmented<LiveDiveProvider>
            aria-label="Live Dive provider"
            value={settings.provider}
            disabled={loading}
            onChange={handleProviderChange}
            options={LIVE_DIVE_PROVIDERS}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">Default mode</span>
          <Segmented<LiveDiveMode>
            aria-label="Live Dive default mode"
            value={settings.defaultMode}
            disabled={loading}
            onChange={(defaultMode) => void updateSettings({ defaultMode })}
            options={LIVE_DIVE_MODES}
          />
        </div>

        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-xs font-medium text-foreground">
              Auto-show Live Dive HUD on agent Computer Use
            </div>
            <div className="text-2xs leading-relaxed text-muted-foreground">
              Surfaces the capture-excluded Dive Bar HUD, overlay highlights, and Confirm Pill when any session drives your desktop.
            </div>
          </div>
          <Switch
            aria-label="Auto-show Live Dive HUD on agent Computer Use"
            checked={settings.autoShowHudOnAgentUse}
            disabled={loading}
            onCheckedChange={(autoShowHudOnAgentUse) => void updateSettings({ autoShowHudOnAgentUse })}
            data-testid="settings-live-dive-auto-hud"
          />
        </div>

        {error && <div className="text-2xs text-destructive">{error}</div>}
      </div>
    </div>
  );
}
