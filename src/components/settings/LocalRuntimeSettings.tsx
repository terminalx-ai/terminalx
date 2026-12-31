import { useSettingsFile } from "@/lib/settingsFile";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState } from "react";
import { errorMessage, localRuntime, type LocalRuntimeSettings as Settings, type QuitBehavior } from "@/lib/api";
import { SettingsSelect } from "./SettingsCard";

export function LocalRuntimeSettings() {
  const { revision } = useSettingsFile();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [available, setAvailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([localRuntime.status(), localRuntime.settings()]).then(([runtime, found]) => {
      if (cancelled) return;
      // During the staged native cutover, the legacy owner must not advertise
      // a quit policy that it cannot implement yet.
      setAvailable(runtime.state !== "inProcess");
      setSettings(found);
    }).catch((reason: unknown) => {
      if (!cancelled) { setAvailable(true); setError(errorMessage(reason)); }
    });
    return () => { cancelled = true; };
  }, [revision]);

  async function save(quitBehavior: QuitBehavior) {
    setSaving(true);
    setError(null);
    try { setSettings(await localRuntime.setQuitBehavior(quitBehavior)); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setSaving(false); }
  }

  if (!available) return null;
  return (
    <RegisteredSetting setting="general.quitBehavior">
      <section aria-label="When quitting TerminalX" className="flex flex-col gap-2.5 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <label className="block text-body font-medium text-foreground" htmlFor="local-runtime-quit-behavior">When quitting TerminalX</label>
            <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">Agents and terminals can go on in the background; TerminalX picks them up when you open it again. The app menu can always stop everything.</p>
          </div>
          <SettingsSelect
              id="local-runtime-quit-behavior"
              value={settings?.quitBehavior ?? "keepRunning"}
              disabled={!settings || saving}
              onChange={(event) => void save(event.target.value as QuitBehavior)}
            >
              <option value="keepRunning">Keep agents running</option>
              <option value="stopAll">Stop agents and terminals</option>
            </SettingsSelect>
        </div>
        {error && <p role="alert" className="text-body text-destructive">{error}</p>}
      </section>
    </RegisteredSetting>
  );
}
