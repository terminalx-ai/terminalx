import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, ExternalLink } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { RegisteredSetting } from "./settingsRegistry";
import { errorMessage } from "@/lib/api";
import { loadKeepAwakeStatus, setKeepAwakeAgents, useKeepAwake } from "@/lib/keepAwake";
import { isMac, thisComputer } from "@/lib/platform";

export interface FullDiskAccessStatus {
  supported: boolean;
  status: "granted" | "not-granted" | "unsupported";
}

export const FDA_OPEN_ERROR =
  "Couldn’t open System Settings. Open Privacy & Security › Full Disk Access and turn on TerminalX.";

/**
 * macOS power & Full Disk Access rows on Settings → General (PRO-151).
 * Hidden automatically on non-macOS platforms where these macOS APIs do not apply.
 */
export function SystemPowerRows() {
  if (!isMac) return null;
  return (
    <>
      <KeepAwakeAgentsRow />
      <FullDiskAccessRow />
    </>
  );
}

export function KeepAwakeAgentsRow() {
  const keepAwake = useKeepAwake();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadKeepAwakeStatus();
  }, []);

  if (!isMac && !keepAwake.supported) return null;

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await setKeepAwakeAgents(enabled);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <RegisteredSetting
        setting="general.keepAwakeAgents"
        control={
          <Switch
            aria-label={`Keep ${thisComputer} awake while agents work`}
            checked={keepAwake.agentsEnabled}
            disabled={busy}
            onCheckedChange={(enabled) => void toggle(enabled)}
          />
        }
      />
      {error && <div className="px-4 py-2.5 text-xs text-destructive" role="alert">{error}</div>}
    </>
  );
}

export function FullDiskAccessRow() {
  const [status, setStatus] = useState<FullDiskAccessStatus | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await invoke<FullDiskAccessStatus>("full_disk_access_status");
      setStatus(next);
    } catch {
      /* keep previous status if probe fails */
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  if (!isMac) return null;
  if (status && !status.supported) return null;

  const granted = status?.status === "granted";

  const openSettings = async () => {
    setOpening(true);
    setError(null);
    try {
      await invoke("open_full_disk_access_settings");
    } catch {
      setError(FDA_OPEN_ERROR);
    } finally {
      setOpening(false);
    }
  };

  return (
    <>
      <RegisteredSetting
        setting="general.fullDiskAccess"
        control={
          granted ? (
            <span
              data-testid="fda-granted"
              className="inline-flex items-center gap-1 rounded-full bg-well px-2.5 py-1 text-xs font-medium text-add"
            >
              <Check className="size-3.5" aria-hidden /> Granted
            </span>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground" data-testid="fda-not-granted">
                {status ? "Not granted" : "Checking…"}
              </span>
              <Button
                size="sm"
                variant="outline"
                className="rounded-full"
                disabled={opening}
                onClick={() => void openSettings()}
              >
                {opening ? <ProcessingMark size="icon" tone="current" decorative /> : <ExternalLink className="size-3.5" />}
                Open System Settings
              </Button>
            </div>
          )
        }
      />
      {error && (
        <div className="px-4 py-2.5 text-xs text-destructive" role="alert" data-testid="fda-error">
          {error}
        </div>
      )}
    </>
  );
}
