import { Volume2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { RegisteredSetting } from "./settingsRegistry";
import { SettingsSelect } from "./SettingsCard";
import { COMPLETION_SOUND_GROUPS, resolveCompletionSound, type CompletionSoundId } from "@/lib/completionSounds";
import { playCompletionSound } from "@/lib/notify";
import { isMac } from "@/lib/platform";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { currentSendKey, setSendKey, type SendKeyMode } from "@/lib/sendKey";
import { bindingText, useKeymap } from "@/lib/shortcuts";

/** Which key sends. It writes the pair of composer shortcuts, so Shortcuts and this row always agree. */
export function SendKeyRow() {
  const keymap = useKeymap();
  const mode = currentSendKey(keymap);
  const modLabel = isMac ? "⌘ Enter" : "Ctrl+Enter";
  const hint = mode === "mod+enter"
    ? "Enter starts a new line."
    : `${bindingText("shift+enter")} starts a new line.`;

  return (
    <RegisteredSetting
      setting="general.sendKey"
      description={hint}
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
  const altHint = `${bindingText(altBinding)} does the other for one message.`;

  return (
    <RegisteredSetting
      setting="general.followUps"
      description={`Queue holds what you write until the turn ends. Steer sends it to the agent at once. ${altHint}`}
      control={
        <Segmented<"hold" | "now">
          aria-label="Messages while the agent works"
          value={prefs.followUps}
          onChange={(followUps) => setPrefs({ followUps })}
          options={[
            { value: "hold", label: "Queue" },
            { value: "now", label: "Steer" },
          ]}
        />
      }
    />
  );
}

export function CompletionSoundControl({ disabled = false }: { disabled?: boolean }) {
  const prefs = usePrefs();
  const selected = resolveCompletionSound(prefs);
  const volume = Math.max(0, Math.min(100, Math.round(prefs.soundVolume ?? 100)));

  const onChange = (next: CompletionSoundId) => {
    setPrefs({ completionSound: next, sounds: next !== "none" });
  };

  return (
    <div className="flex items-center gap-2">
      <SettingsSelect
          aria-label="Which sound"
          value={selected}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value as CompletionSoundId)}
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
        </SettingsSelect>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || selected === "none" || volume <= 0}
        onClick={() => playCompletionSound(selected, { force: true })}
      >
        <Volume2 className="size-3.5" aria-hidden /> Test
      </Button>
    </div>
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
          aria-label="Show mentions as chips"
          checked={prefs.richComposer}
          onCheckedChange={(richComposer) => setPrefs({ richComposer })}
        />
      }
    />
  );
}

export function RestartWhenIdleRow() {
  const prefs = usePrefs();
  return (
    <RegisteredSetting
      setting="about.restartWhenIdle"
      control={
        <Switch
          aria-label="Update when nothing is running"
          checked={prefs.restartToUpdateWhenIdle}
          onCheckedChange={(restartToUpdateWhenIdle) => setPrefs({ restartToUpdateWhenIdle })}
        />
      }
    />
  );
}
