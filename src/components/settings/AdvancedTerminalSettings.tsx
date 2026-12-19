import { useEffect, useState } from "react";
import { Check, Pencil, Plus, Trash2, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import {
  clampTerminalScrollbackMb,
  DEFAULT_TERMINAL_SCROLLBACK_MB,
  getTerminalSettings,
  MAX_TERMINAL_SCROLLBACK_MB,
  MIN_TERMINAL_SCROLLBACK_MB,
  setTerminalScrollbackMb,
  type DefaultNewTab,
  type NewTabPreset,
} from "@/lib/newTabPresets";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { useSessionStore } from "@/lib/sessions";
import { RegisteredSetting } from "./settingsRegistry";

function nextPresetId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `preset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Settings › Advanced controls for Terminal scrollback (1–64 MB), New tab
 * presets (name + command), and Default for new tabs (PRO-192).
 */
export function AdvancedTerminalSettings({ inCard = false }: { inCard?: boolean } = {}) {
  const prefs = usePrefs();
  const { harnesses } = useSessionStore();

  const [scrollbackMb, setScrollbackMb] = useState<number>(prefs.terminalScrollbackMb);
  const [scrollbackError, setScrollbackError] = useState<string | null>(null);
  const [savingScrollback, setSavingScrollback] = useState(false);

  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftCommand, setDraftCommand] = useState("");
  const [presetError, setPresetError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getTerminalSettings()
      .then((settings) => {
        if (!live) return;
        const mb = clampTerminalScrollbackMb(settings?.scrollbackMb ?? DEFAULT_TERMINAL_SCROLLBACK_MB);
        setScrollbackMb(mb);
        if (prefs.terminalScrollbackMb !== mb) setPrefs({ terminalScrollbackMb: mb });
      })
      .catch(() => {
        /* outside Tauri webview */
      });
    return () => {
      live = false;
    };
  }, []);

  const commitScrollback = async (rawValue: number) => {
    const next = clampTerminalScrollbackMb(rawValue);
    setScrollbackMb(next);
    setPrefs({ terminalScrollbackMb: next });
    setScrollbackError(null);
    setSavingScrollback(true);
    try {
      const saved = await setTerminalScrollbackMb(next);
      const confirmed = clampTerminalScrollbackMb(saved?.scrollbackMb ?? next);
      setScrollbackMb(confirmed);
      setPrefs({ terminalScrollbackMb: confirmed });
    } catch (failure) {
      setScrollbackError(errorMessage(failure));
    } finally {
      setSavingScrollback(false);
    }
  };

  const resetDraft = () => {
    setAdding(false);
    setEditingId(null);
    setDraftName("");
    setDraftCommand("");
    setPresetError(null);
  };

  const startEdit = (preset: NewTabPreset) => {
    setAdding(false);
    setEditingId(preset.id);
    setDraftName(preset.name);
    setDraftCommand(preset.command);
    setPresetError(null);
  };

  const savePreset = () => {
    const name = draftName.trim();
    const command = draftCommand.trim();
    if (!name || !command) {
      setPresetError("Enter both a preset name and a command.");
      return;
    }
    if (editingId) {
      const next = prefs.newTabPresets.map((item) => (item.id === editingId ? { ...item, name, command } : item));
      setPrefs({ newTabPresets: next });
    } else {
      const created: NewTabPreset = { id: nextPresetId(), name, command };
      setPrefs({ newTabPresets: [...prefs.newTabPresets, created] });
    }
    resetDraft();
  };

  const deletePreset = (id: string) => {
    const nextPresets = prefs.newTabPresets.filter((item) => item.id !== id);
    const patch: Partial<typeof prefs> = { newTabPresets: nextPresets };
    if (prefs.defaultNewTab === `preset:${id}`) {
      patch.defaultNewTab = "";
    }
    setPrefs(patch);
    if (editingId === id) resetDraft();
  };

  const installedAgents = harnesses.filter((harness) => harness.available);

  return (
    <>
      <RegisteredSetting
        setting="advanced.terminalScrollback"
        control={
          <div className="flex items-center gap-2">
            <input
              type="range"
              aria-label="Terminal scrollback slider"
              min={MIN_TERMINAL_SCROLLBACK_MB}
              max={MAX_TERMINAL_SCROLLBACK_MB}
              step={1}
              value={scrollbackMb}
              disabled={savingScrollback}
              onChange={(event) => setScrollbackMb(clampTerminalScrollbackMb(event.target.value))}
              onMouseUp={(event) => void commitScrollback(Number((event.target as HTMLInputElement).value))}
              onKeyUp={(event) => void commitScrollback(Number((event.target as HTMLInputElement).value))}
              className="w-28 accent-accent"
            />
            <input
              type="number"
              aria-label="Terminal scrollback"
              min={MIN_TERMINAL_SCROLLBACK_MB}
              max={MAX_TERMINAL_SCROLLBACK_MB}
              step={1}
              value={scrollbackMb}
              disabled={savingScrollback}
              onChange={(event) => {
                const value = Number(event.target.value);
                if (!Number.isNaN(value)) void commitScrollback(value);
              }}
              className="h-7 w-16 rounded-md border border-hairline bg-well px-2 text-right font-mono text-xs tabular-nums text-foreground outline-none focus:border-ring"
            />
            <span className="text-xs text-muted-foreground">MB</span>
          </div>
        }
      />
      {scrollbackError && (
        <p role="alert" className={inCard ? "px-4 py-2.5 text-xs text-destructive" : "-mt-2 mb-2 text-xs text-destructive"}>
          {scrollbackError}
        </p>
      )}

      <RegisteredSetting setting="advanced.newTabPresets">
        <div className={inCard ? "px-4 py-3.5" : "border-b border-hairline py-3.5"} data-testid="new-tab-presets-editor">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className={inCard ? "text-sm font-medium text-foreground" : "text-xs font-medium text-foreground"}>New tab presets</div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                Saved commands shown under Presets in the + new-tab menu. Each preset opens in a new terminal tab.
              </p>
            </div>
            {!adding && !editingId && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setAdding(true);
                  setDraftName("");
                  setDraftCommand("");
                  setPresetError(null);
                }}
              >
                <Plus className="size-3.5" /> Add preset
              </Button>
            )}
          </div>

          {prefs.newTabPresets.length > 0 ? (
            <ul aria-label="Saved new tab presets" className="mt-3 flex flex-col divide-y divide-hairline rounded-lg border border-hairline bg-well/40">
              {prefs.newTabPresets.map((preset) => (
                <li key={preset.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-foreground">{preset.name}</div>
                    <div className="truncate font-mono text-2xs text-muted-foreground">{preset.command}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Edit preset ${preset.name}`}
                      onClick={() => startEdit(preset)}
                    >
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Delete preset ${preset.name}`}
                      onClick={() => deletePreset(preset.id)}
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            !adding && <p className="mt-2 text-xs text-faint">No presets yet.</p>
          )}

          {(adding || editingId) && (
            <div className="mt-3 flex flex-col gap-2 rounded-lg border border-hairline bg-well p-3 text-xs">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="font-medium text-foreground">Preset name</span>
                  <input
                    type="text"
                    aria-label="Preset name"
                    value={draftName}
                    maxLength={80}
                    onChange={(event) => setDraftName(event.target.value)}
                    placeholder="e.g. Tail logs"
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-medium text-foreground">Command</span>
                  <input
                    type="text"
                    aria-label="Preset command"
                    value={draftCommand}
                    maxLength={2000}
                    onChange={(event) => setDraftCommand(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        savePreset();
                      }
                    }}
                    placeholder="e.g. pnpm dev"
                    spellCheck={false}
                    className="h-8 rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-ring"
                  />
                </label>
              </div>
              {presetError && (
                <p role="alert" className="text-xs text-destructive">
                  {presetError}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" size="xs" variant="ghost" onClick={resetDraft}>
                  <X className="size-3" /> Cancel
                </Button>
                <Button type="button" size="xs" onClick={savePreset}>
                  <Check className="size-3" /> {editingId ? "Save preset" : "Add preset"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </RegisteredSetting>

      <RegisteredSetting
        setting="advanced.defaultNewTab"
        control={
          <select
            aria-label="Default for new tabs"
            value={prefs.defaultNewTab}
            onChange={(event) => setPrefs({ defaultNewTab: event.target.value as DefaultNewTab })}
            className="h-7 min-w-44 rounded-md border border-hairline bg-well px-2 text-xs text-foreground outline-none focus:border-ring"
          >
            <option value="">Ask every time (open menu)</option>
            <option value="terminal">Terminal</option>
            {installedAgents.length > 0 && (
              <optgroup label="Agents">
                {installedAgents.map((agent) => (
                  <option key={agent.id} value={`agent:${agent.id}`}>
                    {agent.name} chat
                  </option>
                ))}
              </optgroup>
            )}
            {prefs.newTabPresets.length > 0 && (
              <optgroup label="Presets">
                {prefs.newTabPresets.map((preset) => (
                  <option key={preset.id} value={`preset:${preset.id}`}>
                    {preset.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        }
      />
    </>
  );
}
