import { useEffect, useState } from "react";
import { Volume2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { RegisteredSetting, type SettingId } from "./settingsRegistry";
import { COMPLETION_SOUND_GROUPS, resolveCompletionSound, type CompletionSoundId } from "@/lib/completionSounds";
import { loadDesktopNotifications, setDesktopNotifications, useDesktopNotifications } from "@/lib/desktopNotifications";
import { playCompletionSound } from "@/lib/notify";
import { NotificationSettingsStatusCard } from "@/components/ui/NotificationsOffCard";
import { errorMessage } from "@/lib/api";
import { isMac } from "@/lib/platform";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { currentSendKey, setSendKey, type SendKeyMode } from "@/lib/sendKey";
import { bindingText, useKeymap } from "@/lib/shortcuts";

/**
 * Everyday behaviour rows on Settings → General (PRO-147):
 * Send key, Follow-ups while the agent works, Desktop notifications,
 * Completion sound with Test, Hide “You’re absolutely right”, and
 * Restart to update when idle (also shared with About › Updates for PRO-304).
 */
export function GeneralBehaviorRows() {
  return (
    <>
      <SendKeyRow />
      <FollowUpsRow />
      <DesktopNotificationsRow />
      <CompletionSoundRow />
    </>
  );
}

export function GeneralLowerBehaviorRows() {
  return (
    <>
      <HideSycophanticOpenerRow />
      <LongPasteAsAttachmentRow />
      <RichComposerRow />
      <RestartWhenIdleRow setting="general.restartWhenIdle" />
    </>
  );
}

export function SendKeyRow() {
  const keymap = useKeymap();
  const mode = currentSendKey(keymap);
  const modLabel = isMac ? "⌘ Enter" : "Ctrl+Enter";
  const hint = mode === "mod+enter"
    ? (isMac ? "↵ adds a new line, like an editor" : "Enter adds a new line, like an editor")
    : (isMac ? "⇧↵ adds a new line" : "Shift+Enter adds a new line");

  return (
    <RegisteredSetting
      setting="general.sendKey"
      description={`Choose which key sends a message in every composer. ${hint}.`}
      control={
        <Segmented<SendKeyMode>
          aria-label="Send key"
          value={mode}
          onChange={(next) => setSendKey(next)}
          options={[
            { value: "enter", label: "Enter" },
            { value: "mod+enter", label: modLabel },
          ]}
        />
      }
    />
  );
}

export function FollowUpsRow() {
  const prefs = usePrefs();
  const keymap = useKeymap();
  const altBinding = keymap["composer.sendAlternate"][0] ?? (currentSendKey(keymap) === "mod+enter" ? "mod+shift+enter" : "mod+enter");
  const altHint = `${bindingText(altBinding)} does the other one for a single message.`;

  return (
    <RegisteredSetting
      setting="general.followUps"
      description={`Choose whether follow-ups queue until the turn ends or steer the agent immediately. ${altHint}`}
      control={
        <select
          aria-label="Follow-ups while the agent works"
          value={prefs.followUps}
          onChange={(event) => setPrefs({ followUps: event.target.value as "now" | "hold" })}
          className="h-7 rounded-control border border-border-control bg-surface-subtle px-2.5 text-xs text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          <option value="hold">Queue</option>
          <option value="now">Steer</option>
        </select>
      }
    />
  );
}

export function DesktopNotificationsRow() {
  const enabled = useDesktopNotifications();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void loadDesktopNotifications();
  }, []);

  const toggle = async (next: boolean) => {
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

  return (
    <>
      <RegisteredSetting
        setting="general.notifications"
        control={
          <Switch
            aria-label="Desktop notifications"
            checked={enabled}
            disabled={busy}
            onCheckedChange={(next) => void toggle(next)}
          />
        }
      />
      {error && (
        <div
          className="-mt-1 mb-3 rounded-control border border-pill-error-border bg-pill-error-bg px-3 py-2 text-xs text-pill-error-fg"
          role="alert"
        >
          {error}
        </div>
      )}
      <NotificationSettingsStatusCard />
    </>
  );
}

export function CompletionSoundRow() {
  const prefs = usePrefs();
  const selected = resolveCompletionSound(prefs);

  const onChange = (next: CompletionSoundId) => {
    setPrefs({ completionSound: next, sounds: next !== "none" });
  };

  return (
    <RegisteredSetting
      setting="general.sounds"
      label="Completion sound"
      control={
        <div className="flex items-center gap-2">
          <select
            aria-label="Completion sound"
            value={selected}
            onChange={(event) => onChange(event.target.value as CompletionSoundId)}
            className="h-7 rounded-control border border-border-control bg-surface-subtle px-2.5 text-xs text-foreground outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            <option value="none">No sound</option>
            {COMPLETION_SOUND_GROUPS.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={selected === "none"}
            onClick={() => playCompletionSound(selected, { force: true })}
          >
            <Volume2 className="size-3.5" aria-hidden /> Test
          </Button>
        </div>
      }
    />
  );
}

export function HideSycophanticOpenerRow() {
  const prefs = usePrefs();
  return (
    <RegisteredSetting
      setting="general.hideSycophanticOpener"
      control={
        <Switch
          aria-label="Hide “You’re absolutely right”"
          checked={prefs.hideSycophanticOpener}
          onCheckedChange={(hideSycophanticOpener) => setPrefs({ hideSycophanticOpener })}
        />
      }
    />
  );
}

export function LongPasteAsAttachmentRow() {
  const prefs = usePrefs();
  return (
    <RegisteredSetting
      setting="general.longPasteAsAttachment"
      control={
        <Switch
          aria-label="Long pastes become attachments"
          checked={prefs.longPasteAsAttachment}
          onCheckedChange={(longPasteAsAttachment) => setPrefs({ longPasteAsAttachment })}
        />
      }
    />
  );
}

export function RichComposerRow() {
  const prefs = usePrefs();
  return (
    <RegisteredSetting
      setting="general.richComposer"
      control={
        <Switch
          aria-label="Rich composer with inline chips"
          checked={prefs.richComposer}
          onCheckedChange={(richComposer) => setPrefs({ richComposer })}
        />
      }
    />
  );
}

export function RestartWhenIdleRow({ setting }: { setting: Extract<SettingId, "general.restartWhenIdle" | "about.restartWhenIdle"> }) {
  const prefs = usePrefs();
  return (
    <RegisteredSetting
      setting={setting}
      control={
        <Switch
          aria-label="Restart to update when idle"
          checked={prefs.restartToUpdateWhenIdle}
          onCheckedChange={(restartToUpdateWhenIdle) => setPrefs({ restartToUpdateWhenIdle })}
        />
      }
    />
  );
}
