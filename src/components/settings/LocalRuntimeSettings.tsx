import { useSettingsFile } from "@/lib/settingsFile";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState } from "react";
import { ChevronsUpDown } from "@/icons";
import { errorMessage, localRuntime, type LocalRuntimeSettings as Settings, type QuitBehavior } from "@/lib/api";
import { SETTINGS_PILL_SELECT_CLASS, SETTINGS_PILL_SELECT_WRAPPER_CLASS } from "./SettingsCard";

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
      <section aria-label="Quitting TerminalX" className="flex flex-col gap-2.5 px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <label className="block text-sm font-medium text-foreground" htmlFor="local-runtime-quit-behavior">When quitting TerminalX</label>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">Keeping work running lets agents and terminal commands continue in the background. Reopening TerminalX reconnects to them. You can always stop everything from the app menu or menu-bar item.</p>
          </div>
          <span className={`${SETTINGS_PILL_SELECT_WRAPPER_CLASS} min-w-[14rem] max-w-full shrink-0`}>
            <select
              id="local-runtime-quit-behavior"
              className={SETTINGS_PILL_SELECT_CLASS}
              value={settings?.quitBehavior ?? "keepRunning"}
              disabled={!settings || saving}
              onChange={(event) => void save(event.target.value as QuitBehavior)}
            >
              <option value="keepRunning">Quit and keep agents running (default)</option>
              <option value="stopAll">Quit and stop all agents and terminals</option>
            </select>
            <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
          </span>
        </div>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </section>
    </RegisteredSetting>
  );
}
