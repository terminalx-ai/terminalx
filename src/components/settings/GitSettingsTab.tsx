import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { errorMessage } from "@/lib/api";
import { configuration, type Configuration, type ConfigurationLayer } from "@/lib/configuration";
import {
  normalizeRemoveWorkspaceBehavior,
  REMOVE_WORKSPACE_OPTIONS,
  type RemoveWorkspaceBehavior,
} from "@/lib/removeWorkspaceBehavior";
import type { SettingsFileLayer } from "@/types/settingsSources";
import { RegisteredSetting } from "./settingsRegistry";
import { ValueSource } from "./ValueSource";

const selectClass = "h-8 rounded-md border border-border bg-well px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50";

/**
 * PRO-202, design 09.22: global Settings → Git page.
 * Holds "When removing a workspace" (the default in the remove dialog).
 */
export function GitSettingsTab() {
  const [resolved, setResolved] = useState<Configuration | null>(null);
  const [files, setFiles] = useState<SettingsFileLayer[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const [next, nextFiles] = await Promise.all([
        configuration.resolve(null),
        configuration.files(null).catch(() => []),
      ]);
      setResolved(next);
      setFiles(nextFiles);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let live = true;
    let stop: (() => void) | undefined;
    void load();
    void listen("settings_file_changed", () => {
      if (live) void load();
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    }).catch(() => {});
    return () => {
      live = false;
      stop?.();
    };
  }, []);

  const entry = resolved?.values.removeWorkspaceBehavior;
  const value: RemoveWorkspaceBehavior = normalizeRemoveWorkspaceBehavior(entry?.value);
  const locked = loading || saving || !!entry?.locked;

  const save = async (next: RemoveWorkspaceBehavior | null, layer: ConfigurationLayer = "user") => {
    setSaving(true);
    setError(null);
    try {
      await configuration.write(null, layer, "removeWorkspaceBehavior", next);
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col" data-testid="git-settings">
      <RegisteredSetting
        setting="git.removeWorkspaceBehavior"
        titleAccessory={entry ? <ValueSource value={entry} label="When removing a workspace" repository={false} files={files} onReset={(layer) => save(null, layer)} /> : undefined}
        control={
          <select
            aria-label="When removing a workspace"
            className={selectClass}
            value={value}
            disabled={locked}
            onChange={(event) => void save(event.target.value as RemoveWorkspaceBehavior)}
          >
            {REMOVE_WORKSPACE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        }
      />
      {entry?.locked && <p className="mt-1 text-xs text-muted-foreground">Locked by managed configuration.</p>}
      {error && <p role="alert" className="mt-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}
