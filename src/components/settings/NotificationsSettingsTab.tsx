import { useEffect, useState } from "react";
import { Switch } from "@/components/ui/controls";
import { NotificationSettingsStatusCard } from "@/components/ui/NotificationsOffCard";
import { errorMessage } from "@/lib/api";
import { DEFAULT_COMPLETION_SOUND } from "@/lib/completionSounds";
import { loadDesktopNotifications, setDesktopNotifications, useDesktopNotifications } from "@/lib/desktopNotifications";
import {
  loadMobilePushSettings,
  updateMobilePushSettings,
  useMobilePushSettings,
  type MobilePushKindKey,
} from "@/lib/mobilePushNotifications";
import type { IslandShows } from "@/lib/island";
import { isMac, thisComputer } from "@/lib/platform";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { CompletionSoundControl } from "./GeneralBehaviorSettings";
import { SettingsCardGroup, SettingsCardRow, SettingsSelect } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";

/** What the island beside the notch can display, in the order rows appear. */
const ISLAND_DISPLAY_ROWS: {
  setting: "notifications.island.needsYou" | "notifications.island.running" | "notifications.island.recentCompleted" | "notifications.island.issues";
  key: "islandShowNeedsYou" | "islandShowRunning" | "islandShowRecentCompleted" | "islandShowIssues";
  label: string;
}[] = [
  { setting: "notifications.island.needsYou", key: "islandShowNeedsYou", label: "Needs you" },
  { setting: "notifications.island.running", key: "islandShowRunning", label: "Running sessions" },
  { setting: "notifications.island.recentCompleted", key: "islandShowRecentCompleted", label: "Recently completed sessions" },
  { setting: "notifications.island.issues", key: "islandShowIssues", label: "Autopilot issues and tickets" },
];

/** What a phone can be told about, in the order of how much it needs the person. */
const MOBILE_PUSH_KIND_ROWS: { key: MobilePushKindKey; label: string }[] = [
  { key: "question", label: "An agent asks a question" },
  { key: "approval", label: "An agent needs your approval" },
  { key: "failed", label: "An agent stops on an error" },
  { key: "usageLimit", label: "An agent reaches its usage limit" },
  { key: "finished", label: "An agent finishes its turn" },
  { key: "prChecksFailed", label: "A pull request’s checks fail" },
  { key: "prMerged", label: "A pull request is merged" },
];

/** Settings → Notifications: what this computer says, the sounds it makes, and what goes to the phone. */
export function NotificationsSettingsTab() {
  const prefs = usePrefs();
  const notificationsEnabled = useDesktopNotifications();
  const mobilePush = useMobilePushSettings();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mobilePushBusy, setMobilePushBusy] = useState(false);
  const [mobilePushError, setMobilePushError] = useState<string | null>(null);

  useEffect(() => {
    void loadDesktopNotifications();
    void loadMobilePushSettings();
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

  const toggleMobilePush = async (patch: Parameters<typeof updateMobilePushSettings>[0]) => {
    setMobilePushBusy(true);
    setMobilePushError(null);
    try {
      await updateMobilePushSettings(patch);
    } catch (reason) {
      setMobilePushError(errorMessage(reason));
    } finally {
      setMobilePushBusy(false);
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
      <SettingsCardGroup title={`On ${thisComputer}`}>
        {/* Only while the system keeps TerminalX quiet: it says so before the switches that then do nothing. */}
        <NotificationSettingsStatusCard />
        <RegisteredSetting
          setting="general.notifications"
          control={
            <Switch
              aria-label={`Notifications on ${thisComputer}`}
              checked={notificationsEnabled}
              disabled={busy}
              onCheckedChange={(next) => void toggleNotifications(next)}
            />
          }
        />
        {error && <p role="alert" className="px-4 py-2.5 text-body text-destructive">{error}</p>}
        {isMac && <RegisteredSetting
          setting="notifications.island"
          control={
            <SettingsSelect aria-label="Island at the top of the screen" value={prefs.island} onChange={(event) => setPrefs({ island: event.target.value as IslandShows })}>
              <option value="everything">Show everything</option>
              <option value="sessionName">Session name only</option>
              <option value="nothing">Only that one needs you</option>
              <option value="off">Off</option>
            </SettingsSelect>
          }
        />}
        {isMac && ISLAND_DISPLAY_ROWS.map((row) => (
          <RegisteredSetting key={row.key} setting={row.setting}>
            <SettingsCardRow
              className="py-2.5 ps-8"
              disabled={prefs.island === "off"}
              label={<span className="font-normal">{row.label}</span>}
              control={
                <Switch
                  aria-label={`Island: ${row.label}`}
                  checked={prefs[row.key]}
                  disabled={prefs.island === "off"}
                  onCheckedChange={(checked) => setPrefs({ [row.key]: checked })}
                />
              }
            />
          </RegisteredSetting>
        ))}
        <RegisteredSetting
          setting="notifications.readyToMerge"
          control={
            <Switch
              aria-label="Ready to merge"
              checked={prefs.readyToMergeNotifications}
              onCheckedChange={(readyToMergeNotifications) => setPrefs({ readyToMergeNotifications })}
            />
          }
        />
        <RegisteredSetting
          setting="general.mentionNotifications"
          control={
            <Switch
              aria-label="Mentions"
              checked={prefs.mentionNotifications}
              onCheckedChange={(mentionNotifications) => setPrefs({ mentionNotifications })}
            />
          }
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="Sounds">
        <RegisteredSetting
          setting="general.sounds"
          control={<Switch aria-label="Sounds" checked={prefs.sounds} onCheckedChange={toggleSounds} />}
        />
        <RegisteredSetting setting="notifications.completionSound" disabled={!prefs.sounds} control={<CompletionSoundControl disabled={!prefs.sounds} />} />
        <RegisteredSetting
          setting="notifications.volume"
          disabled={!prefs.sounds}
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
                className="h-1.5 w-36 cursor-pointer accent-accent outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
              />
              <span data-testid="notification-volume-value" className="w-10 text-right text-support tabular-nums text-muted-foreground">{volume}%</span>
            </div>
          }
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="On your phone" data-testid="mobile-push-settings-group">
        <RegisteredSetting
          setting="notifications.mobilePush"
          control={
            <Switch
              aria-label="Notifications on your phone"
              checked={mobilePush.enabled}
              disabled={mobilePushBusy}
              onCheckedChange={(enabled) => void toggleMobilePush({ enabled })}
            />
          }
        />
        {mobilePushError && <p role="alert" className="px-4 py-2.5 text-body text-destructive">{mobilePushError}</p>}
        {MOBILE_PUSH_KIND_ROWS.map((row) => (
          <RegisteredSetting key={row.key} setting={`notifications.mobilePush.${row.key}`}>
            <SettingsCardRow
              className="py-2.5 ps-8"
              disabled={!mobilePush.enabled}
              label={<span className="font-normal">{row.label}</span>}
              control={
                <Switch
                  aria-label={`On your phone: ${row.label}`}
                  checked={mobilePush[row.key]}
                  disabled={mobilePushBusy || !mobilePush.enabled}
                  onCheckedChange={(checked) => void toggleMobilePush({ [row.key]: checked })}
                />
              }
            />
          </RegisteredSetting>
        ))}
      </SettingsCardGroup>
    </div>
  );
}
