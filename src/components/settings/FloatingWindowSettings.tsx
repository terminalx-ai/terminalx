import { SettingsCardGroup } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { bootFloating, saveFloatingSettings, useFloating } from "@/lib/floating";
import { bootIslandShortcut, saveIslandShortcutSettings, useIslandShortcut } from "@/lib/islandShortcut";
import { suspendHotkeys } from "@/lib/hotkeys";
import { bindingText, chordOf, conflictOf, isMac, isModifierKey, useKeymap, type ShortcutId } from "@/lib/shortcuts";
import { ChordCap, SHORTCUT_CARD, SHORTCUT_GROUP_TITLE } from "./Keycap";

/** What the window's shortcut is when the reader has not chosen one; the same default the backend has. */
export const DEFAULT_FLOATING_SHORTCUT = "alt+shift+space";
/** What the island's shortcut is on macOS when the reader has not chosen one; the same default the backend has. */
export const DEFAULT_ISLAND_SHORTCUT = "alt+shift+i";

/** A chord the system could register for every app: it needs a modifier other than Shift. */
function systemWideProblem(chord: string): string | null {
  const parts = chord.split("+");
  if (!parts.some((part) => part === "mod" || part === "ctrl" || part === "alt" || part === "meta")) {
    return `A system-wide shortcut needs ${isMac ? "⌘, ⌃ or ⌥" : "Ctrl, Alt or the Windows key"}: without one it would take the key from every other app.`;
  }
  return null;
}

function SystemShortcutRow({
  dataId,
  title,
  description,
  defaultShortcut,
  ignoreAction,
  shortcut,
  shortcutError,
  ready,
  onSave,
}: {
  dataId: string;
  title: string;
  description: string;
  defaultShortcut: string;
  ignoreAction: ShortcutId;
  shortcut: string | null;
  shortcutError: string | null;
  ready: boolean;
  onSave: (shortcut: string) => Promise<void>;
}) {
  const keymap = useKeymap();
  const [recording, setRecording] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const recorder = useRef<HTMLButtonElement>(null);

  // The app's own shortcuts stay out of the way while keys are being recorded.
  useEffect(() => {
    if (!recording) return;
    recorder.current?.focus();
    return suspendHotkeys();
  }, [recording]);

  const apply = async (nextShortcut: string) => {
    setSaving(true);
    setProblem(null);
    try {
      await onSave(nextShortcut);
      setRecording(false);
    } catch (e) {
      setProblem(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Tab leaves the box; Escape gives up; every other key is the shortcut.
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      setRecording(false);
      setProblem(null);
      return;
    }
    if (isModifierKey(e.nativeEvent)) return;
    const chord = chordOf(e.nativeEvent);
    if (!chord) return;
    const refused = systemWideProblem(chord);
    if (refused) return setProblem(refused);
    void apply(chord);
  };

  // Registered for every app, it is pressed before the window's own shortcuts see it.
  const shadowed = shortcut ? conflictOf(shortcut, ignoreAction, keymap) : null;
  return (
    <div className="px-4 py-2" data-system-shortcut={dataId}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <div className="text-body font-medium text-foreground">{title}</div>
          <div className="mt-0.5 text-support leading-relaxed text-muted-foreground">{description}</div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {recording ? (
            <button
              ref={recorder}
              type="button"
              onKeyDown={onKeyDown}
              onBlur={() => setRecording(false)}
              aria-label="Press the new shortcut"
              className="rounded-md border border-ring bg-well px-2 py-1 text-support text-muted-foreground outline-none"
            >
              {saving ? "Saving…" : "Press the keys…"}
            </button>
          ) : shortcut ? (
            <button type="button" onClick={() => setRecording(true)} className="flex items-center gap-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/40" aria-label={`Change ${bindingText(shortcut)}`} title="Click to change">
              <ChordCap binding={shortcut} className={cn(shortcutError && "text-warning")} />
            </button>
          ) : (
            <span className="text-support text-faint">Off</span>
          )}
          {!recording && (
            <>
              <Button size="sm" variant="outline" disabled={!ready || saving} onClick={() => setRecording(true)}>
                {shortcut ? "Change" : "Set"}
              </Button>
              {shortcut ? (
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => void apply("")}>
                  Turn off
                </Button>
              ) : (
                <Button size="sm" variant="ghost" disabled={!ready || saving} onClick={() => void apply(defaultShortcut)}>
                  Use {bindingText(defaultShortcut)}
                </Button>
              )}
            </>
          )}
        </div>
      </div>
      {(problem || shortcutError) && (
        <p role="alert" className="mt-2 rounded-md bg-warning/10 px-2.5 py-1.5 text-body leading-relaxed text-warning" data-testid="system-shortcut-error">
          {problem ?? shortcutError}
        </p>
      )}
      {!problem && !shortcutError && shadowed && shortcut && (
        <p className="mt-2 text-support leading-relaxed text-muted-foreground">
          {bindingText(shortcut)} is also “{shadowed.label}” inside TerminalX. The system-wide shortcut is pressed first, so that one will not run.
        </p>
      )}
    </div>
  );
}

/**
 * Settings → Shortcuts → System-wide: shortcuts that work from any app.
 * Unlike the shortcuts below them, the system registers them, so one can be
 * refused (another app has it, or the desktop does not allow it): that is said
 * here, and each shortcut can be changed or turned off.
 */
export function SystemShortcutSection() {
  const { status } = useFloating();
  const { status: islandStatus } = useIslandShortcut();

  useEffect(() => {
    void bootFloating();
    if (isMac) void bootIslandShortcut();
  }, []);

  return (
    <RegisteredSetting setting="shortcuts.systemWide"><section aria-label="System-wide shortcuts" data-testid="system-shortcuts">
      <div className={SHORTCUT_GROUP_TITLE}>System-wide</div>
      <div className={cn(SHORTCUT_CARD, "divide-y divide-border/50")}>
        <SystemShortcutRow
          dataId="floating.toggle"
          title="Show or hide the floating chat window"
          description="Works from any app, whether or not TerminalX has the focus."
          defaultShortcut={DEFAULT_FLOATING_SHORTCUT}
          ignoreAction="app.quickChat"
          shortcut={status?.shortcut ?? null}
          shortcutError={status?.shortcutError ?? null}
          ready={!!status}
          onSave={async (shortcut) => { await saveFloatingSettings({ shortcut }); }}
        />
        {isMac && (
          <RegisteredSetting setting="shortcuts.islandToggle">
            <div>
              <SystemShortcutRow
                dataId="island.toggle"
                title="Open or close the island"
                description="Works from any app. Press 1–9 to open a session, or Esc to close."
                defaultShortcut={DEFAULT_ISLAND_SHORTCUT}
                ignoreAction="app.agentDashboard"
                shortcut={islandStatus?.shortcut ?? null}
                shortcutError={islandStatus?.shortcutError ?? null}
                ready={!!islandStatus}
                onSave={async (shortcut) => { await saveIslandShortcutSettings({ shortcut }); }}
              />
            </div>
          </RegisteredSetting>
        )}
      </div>
    </section></RegisteredSetting>
  );
}

const RETENTION: { id: string; label: string; days: number }[] = [
  { id: "7", label: "7 days", days: 7 },
  { id: "30", label: "30 days", days: 30 },
  { id: "90", label: "90 days", days: 90 },
  { id: "0", label: "Never", days: 0 },
];

/** Settings → Chats: how the floating window sits among other windows, and how long idle quick chats are kept. */
export function QuickChatSettings() {
  const { status } = useFloating();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void bootFloating();
  }, []);
  const save = (patch: { alwaysOnTop?: boolean; retentionDays?: number }) => {
    setError(null);
    saveFloatingSettings(patch).catch((e: unknown) => setError(errorMessage(e)));
  };
  const days = status?.retentionDays ?? 30;
  // A number of days set some other way (the settings file) is shown as it is, beside the usual choices.
  const options = RETENTION.some((option) => option.days === days) ? RETENTION : [...RETENTION, { id: String(days), label: `${days} days`, days }];
  return (
    <section aria-label="Quick chats" data-testid="quick-chat-settings">
      <SettingsCardGroup ariaLabel="Quick chat settings">
        <RegisteredSetting setting="general.floatingOnTop"
          control={<Switch checked={status?.alwaysOnTop ?? true} disabled={!status} onCheckedChange={(value) => save({ alwaysOnTop: value })} />}
        />
        <RegisteredSetting setting="general.quickChatRetention"
          control={<Segmented aria-label="Delete idle quick chats after" value={String(days)} options={options.map((option) => ({ value: option.id, label: option.label }))} onChange={(value) => save({ retentionDays: Number(value) })} />}
        />
      </SettingsCardGroup>
      {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
    </section>
  );
}
