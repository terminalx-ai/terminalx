import { Segmented, Switch } from "@/components/ui/controls";
import { AI_EDITOR_MODELS, resolveEnglishVariant, type AiEditorModelId, type EnglishVariantPref } from "@/lib/aiEdit";
import { setPrefs, usePrefs, type ContextQuotaIndicator, type ConversationWidth } from "@/lib/prefs";
import { ArchiveIdleSettings } from "./ArchiveIdleSettings";
import { QuickChatSettings } from "./FloatingWindowSettings";
import { FollowUpsRow, HideSycophanticOpenerRow, LongPasteAsAttachmentRow, RichComposerRow, SendKeyRow } from "./GeneralBehaviorSettings";
import { SettingsCardGroup, SettingsFold, SettingsSelect } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";
import { SnippetManager } from "./SnippetManager";

/**
 * Settings → Chats: everything about how a person writes to agents and reads what comes back. It is the one home of
 * these settings; Appearance keeps what changes the look of the whole app.
 */
export function ConversationsSettingsTab() {
  const prefs = usePrefs();
  return (
    <div className="flex flex-col gap-6" data-testid="conversations-settings-tab">
      <SettingsCardGroup title="Writing">
        <SendKeyRow />
        <FollowUpsRow />
        <RegisteredSetting setting="general.autocorrect"
          control={<Switch aria-label="Spell check while typing" checked={prefs.autocorrect} onCheckedChange={(autocorrect) => setPrefs({ autocorrect })} />}
        />
        <RegisteredSetting setting="general.aiEditor"
          control={<Switch aria-label="Writing help" checked={prefs.aiEditor} onCheckedChange={(aiEditor) => setPrefs({ aiEditor })} />}
        />
        <SnippetManager />
      </SettingsCardGroup>

      <SettingsCardGroup title="Reading">
        <RegisteredSetting setting="general.transcriptLayout"
          control={<Segmented aria-label="Chat layout" value={prefs.transcriptLayout} onChange={(transcriptLayout) => setPrefs({ transcriptLayout })}
            options={[{ value: "chat", label: "Chat" }, { value: "wide", label: "Wide" }]} />}
        />
        <RegisteredSetting setting="conversations.width"
          control={<Segmented<ConversationWidth> aria-label="Chat width" value={prefs.conversationWidth} onChange={(conversationWidth) => setPrefs({ conversationWidth })}
            options={[{ value: "compact", label: "Compact" }, { value: "default", label: "Default" }, { value: "wide", label: "Wide" }, { value: "full", label: "Full" }]} />}
        />
        <RegisteredSetting setting="general.foldToolCalls"
          control={<Switch aria-label="Fold finished steps" checked={prefs.foldToolCalls} onCheckedChange={(foldToolCalls) => setPrefs({ foldToolCalls })} />}
        />
        <RegisteredSetting setting="general.turnChanges"
          control={<Switch aria-label="Show files changed" checked={prefs.turnChanges} onCheckedChange={(turnChanges) => setPrefs({ turnChanges })} />}
        />
        <RegisteredSetting setting="general.promptMap"
          control={<Switch aria-label="Prompt map" checked={prefs.promptMap} onCheckedChange={(promptMap) => setPrefs({ promptMap })} />}
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="New and old chats">
        <RegisteredSetting setting="general.useWorktree"
          control={<Switch aria-label="Give each new session its own copy" checked={prefs.useWorktree} onCheckedChange={(useWorktree) => setPrefs({ useWorktree })} />}
        />
        <ArchiveIdleSettings />
      </SettingsCardGroup>

      <div className="flex flex-col gap-3">
        <SettingsFold title="Composer details" note="Chips, long pastes, writing help, how full the chat is">
          <SettingsCardGroup ariaLabel="Composer details">
            <LongPasteAsAttachmentRow />
            <RichComposerRow />
            <RegisteredSetting setting="conversations.contextIndicator"
              control={<Segmented<ContextQuotaIndicator> aria-label="How full the chat is" value={prefs.contextQuotaIndicator} onChange={(contextQuotaIndicator) => setPrefs({ contextQuotaIndicator })}
                options={[{ value: "inline", label: "In the composer" }, { value: "menu", label: "In its menu" }, { value: "off", label: "Off" }]} />}
            />
            <RegisteredSetting setting="general.aiEditorModel"
              disabled={!prefs.aiEditor}
              control={<SettingsSelect aria-label="Model for writing help" disabled={!prefs.aiEditor} value={prefs.aiEditorModel} onChange={(event) => setPrefs({ aiEditorModel: event.target.value as AiEditorModelId })}>
                {AI_EDITOR_MODELS.map((model) => <option key={model.id} value={model.id}>{model.id === "claude:haiku" ? `${model.label} (default)` : model.label}</option>)}
              </SettingsSelect>}
            />
            <RegisteredSetting setting="general.englishVariant"
              disabled={!prefs.aiEditor}
              control={<Segmented<EnglishVariantPref> aria-label="English spelling" disabled={!prefs.aiEditor} value={prefs.englishVariant} onChange={(englishVariant) => setPrefs({ englishVariant })}
                options={[
                  { value: "system", label: `System (${resolveEnglishVariant("system") === "en-GB" ? "UK" : "US"})` },
                  { value: "en-US", label: "US" },
                  { value: "en-GB", label: "UK" },
                ]} />}
            />
          </SettingsCardGroup>
        </SettingsFold>
        <SettingsFold title="Under and around replies" note="Second opinion, fixing checks, the raccoon">
          <SettingsCardGroup ariaLabel="Under and around replies">
            <RegisteredSetting setting="general.secondOpinionButton"
              control={<Switch aria-label="Second opinion button" checked={prefs.secondOpinionButton} onCheckedChange={(secondOpinionButton) => setPrefs({ secondOpinionButton })} />}
            />
            <RegisteredSetting setting="general.fixErrorsInstructions" stacked
              control={<textarea aria-label="When fixing failed checks" value={prefs.fixErrorsInstructions} maxLength={8000} rows={3}
                onChange={(event) => setPrefs({ fixErrorsInstructions: event.target.value })}
                placeholder="For example: run the affected tests before committing."
                className="tx-field w-full resize-y rounded-[10px] px-3 py-2 text-body outline-none placeholder:text-faint" />}
            />
            <HideSycophanticOpenerRow />
            <RegisteredSetting setting="general.animations"
              control={<Switch aria-label="Pixel raccoon" checked={prefs.animations} onCheckedChange={(animations) => setPrefs({ animations })} />}
            />
          </SettingsCardGroup>
        </SettingsFold>
        <SettingsFold title="Quick chats" note="The small window that works from any app">
          <QuickChatSettings />
        </SettingsFold>
      </div>
    </div>
  );
}
