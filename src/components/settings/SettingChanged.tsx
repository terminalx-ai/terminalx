import { useEffect, useRef, useState } from "react";
import { Check } from "@/icons";
import { useSettingsFile, type SettingsFileStatus } from "@/lib/settingsFile";
import { setUserKeys } from "@/lib/settingSources";
import { resetSettingRow, userKeyDefault } from "./SettingRowActions";

/** How long "Saved" stays beside a title. */
export const SETTING_SAVED_MS = 1600;

/** The row's keys whose value is not the built-in one. A default this side does not know counts as changed: the file names it. */
function changedKeys(keys: readonly string[], file: SettingsFileStatus | null): string[] {
  if (!file) return [];
  return setUserKeys(keys, file.setKeys ?? []).filter((key) => {
    const builtIn = userKeyDefault(key);
    const name = key.slice("preferences.".length);
    return builtIn === undefined || !(name in (file.preferences ?? {})) || JSON.stringify(file.preferences[name]) !== JSON.stringify(builtIn);
  });
}

/** What the file holds for these keys, as one string to compare. */
function written(keys: readonly string[], file: SettingsFileStatus | null): string | null {
  if (!file) return null;
  return JSON.stringify(keys.map((key) => [file.setKeys?.includes(key) ?? false, file.preferences?.[key.slice("preferences.".length)]]));
}

/**
 * Beside a setting's title: a quiet dot while it is not at its default, with Reset for the pointer and the keyboard,
 * and "Saved" for a moment after a change made on this row has reached the file. An edit made in an editor changes the
 * row too, but nobody at the row saved anything, so nothing is said.
 */
export function SettingChanged({ keys, title }: { keys: readonly string[]; title: string }) {
  const { file } = useSettingsFile();
  const [saved, setSaved] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  const value = written(keys, file);
  const before = useRef(value);
  useEffect(() => {
    const was = before.current;
    before.current = value;
    if (was === null || value === null || was === value) return;
    const row = anchor.current?.closest("[data-setting-id]");
    if (!row || !(row.contains(document.activeElement) || row.matches(":hover"))) return;
    setSaved(true);
    const timer = window.setTimeout(() => setSaved(false), SETTING_SAVED_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  const changed = changedKeys(keys, file);
  return (
    <span ref={anchor} className="ml-2 inline-flex items-center gap-1.5 align-middle empty:hidden">
      {changed.length > 0 && <>
        <span role="img" aria-label="Changed from the default" title="Changed from the default" data-setting-changed="" className="size-1.5 rounded-full bg-muted-foreground" />
        <button type="button" aria-label={`Reset ${title}`} onClick={() => void resetSettingRow(changed, title)}
          className="rounded text-support font-normal text-muted-foreground underline-offset-2 opacity-0 outline-none transition-opacity hover:text-foreground hover:underline focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/45 group-focus-within/setting:opacity-100 group-hover/setting:opacity-100">
          Reset
        </button>
      </>}
      {saved && <span aria-live="polite" data-setting-saved="" className="tx-unfold inline-flex items-center gap-1 text-support font-normal text-muted-foreground"><Check aria-hidden className="size-3" />Saved</span>}
    </span>
  );
}
