import { useEffect, useState } from "react";
import { ChevronRight } from "@/icons";
import { Switch } from "@/components/ui/controls";
import { NotificationSettingsStatusCard } from "@/components/ui/NotificationsOffCard";
import { errorMessage } from "@/lib/api";
import { DEFAULT_COMPLETION_SOUND } from "@/lib/completionSounds";
import { loadDesktopNotifications, setDesktopNotifications, useDesktopNotifications } from "@/lib/desktopNotifications";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { CompletionSoundControl } from "./GeneralBehaviorSettings";
import { SettingsCardGroup, SettingsCardRow } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";

/**
 * Settings → Notifications: system notifications and agent sound controls,
 * plus advanced sound selection and @mention notifications.
 */
export function NotificationsSettingsTab() {
  const prefs = usePrefs();
  const notificationsEnabled = useDesktopNotifications();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadDesktopNotifications();
  }, []);

  const toggleNotifications = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await setDesktopNotifications(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const toggleSounds = (next: boolean) => {
    if (next) {
      setPrefs({
        sounds: true,
        ...(prefs.completionSound === "none" ? { completionSound: DEFAULT_COMPLETION_SOUND } : {}),
      });
    } else {
      setPrefs({ sounds: false });
    }
  };

  const volume = Math.max(0, Math.min(100, Math.round(prefs.soundVolume ?? 100)));

  return (
    <div className="flex flex-col gap-6" data-testid="notifications-settings-tab">
      <SettingsCardGroup title="General">
        <RegisteredSetting
          setting="general.notifications"
          label="Enable notifications for agent"
          description="Show system notifications when your action is needed or the agent finishes."
          control={
            <Switch
              aria-label="Enable notifications for agent"
              checked={notificationsEnabled}
              disabled={busy}
              onCheckedChange={(next) => void toggleNotifications(next)}
            />
          }
        />
        {error && (
          <div role="alert" className="px-4 py-2.5 text-xs text-pill-error-fg">
            {error}
          </div>
        )}
        <NotificationSettingsStatusCard />
      </SettingsCardGroup>

      <SettingsCardGroup title="Sound">
        <RegisteredSetting
          setting="general.sounds"
          label="Enable sounds for agent"
          description="Play a sound when your action is needed or the agent finishes."
          control={
            <Switch
              aria-label="Enable sounds for agent"
              checked={prefs.sounds}
              onCheckedChange={toggleSounds}
            />
          }
        />

        <SettingsCardRow
          wrap
          disabled={!prefs.sounds}
          label="Volume"
          description="Set the volume of agent sounds."
          control={
            <div className="flex items-center gap-3" data-testid="notification-volume-control">
              <input
                type="range"
                min={0}
                max={100}
                step={1}
                aria-label="Volume"
                disabled={!prefs.sounds}
                value={volume}
                onChange={(event) => setPrefs({ soundVolume: Number(event.target.value) })}
                style={{
                  background: `linear-gradient(to right, var(--color-accent) ${volume}%, var(--color-border) ${volume}%)`,
                }}
                className="h-1.5 w-36 cursor-pointer appearance-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-accent [&::-webkit-slider-thumb]:shadow-sm [&::-moz-range-thumb]:size-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-accent"
              />
              <span
                data-testid="notification-volume-value"
                className="w-10 text-right text-xs font-medium tabular-nums text-foreground"
              >
                {volume}%
              </span>
            </div>
          }
        />
      </SettingsCardGroup>

      <details data-testid="notifications-advanced-settings" className="group">
        <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span>Advanced Settings</span>
          <ChevronRight aria-hidden className="size-3.5 transition-transform group-open:rotate-90" />
        </summary>
        <div className="mt-4">
          <SettingsCardGroup title="Sound & Mentions">
            <SettingsCardRow
              label="Completion sound"
              description="Choose the chime played when an agent finishes a turn."
              control={<CompletionSoundControl />}
            />
            <RegisteredSetting
              setting="general.mentionNotifications"
              control={
                <Switch
                  checked={prefs.mentionNotifications}
                  onCheckedChange={(mentionNotifications) => setPrefs({ mentionNotifications })}
                />
              }
            />
          </SettingsCardGroup>
        </div>
      </details>
    </div>
  );
}
