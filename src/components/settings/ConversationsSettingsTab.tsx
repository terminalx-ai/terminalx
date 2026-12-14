import { ChevronsUpDown } from "@/icons";
import { Segmented, Switch } from "@/components/ui/controls";
import { setPrefs, usePrefs } from "@/lib/prefs";
import {
  SETTINGS_PILL_SELECT_CLASS,
  SETTINGS_PILL_SELECT_WRAPPER_CLASS,
  SettingsCardGroup,
  SettingsCardRow,
} from "./SettingsCard";

/**
 * Settings → Conversations: defaults for standalone and project conversations,
 * transcript layout, worktree creation, follow-ups, and writing ergonomics.
 */
export function ConversationsSettingsTab() {
  const prefs = usePrefs();

  return (
    <div className="flex flex-col gap-6" data-testid="conversations-settings-tab">
      <SettingsCardGroup title="Transcript & Layout">
        <SettingsCardRow
          wrap
          label="Transcript layout"
          description="Choose between a full-width engineering transcript and a centered conversational column."
          control={
            <Segmented
              aria-label="Conversation transcript layout"
              value={prefs.transcriptLayout}
              onChange={(transcriptLayout) => setPrefs({ transcriptLayout })}
              options={[
                { value: "wide", label: "Wide" },
                { value: "chat", label: "Chat" },
              ]}
            />
          }
        />

        <SettingsCardRow
          wrap
          label="Text size"
          description="Scales transcript messages and the conversation composer."
          control={
            <Segmented
              aria-label="Conversation text size"
              value={prefs.fontScale}
              onChange={(fontScale) => setPrefs({ fontScale })}
              options={[
                { value: "sm", label: "Small" },
                { value: "md", label: "Default" },
                { value: "lg", label: "Large" },
              ]}
            />
          }
        />

        <SettingsCardRow
          label="Fold tool calls"
          description="Collapse verbose tool call payloads in transcripts until you expand them."
          control={
            <Switch
              aria-label="Conversation fold tool calls"
              checked={prefs.foldToolCalls}
              onCheckedChange={(foldToolCalls) => setPrefs({ foldToolCalls })}
            />
          }
        />

        <SettingsCardRow
          label="Show files changed per turn"
          description="Display a compact file-diff summary at the bottom of turns that modified repository files."
          control={
            <Switch
              aria-label="Conversation files changed"
              checked={prefs.turnChanges}
              onCheckedChange={(turnChanges) => setPrefs({ turnChanges })}
            />
          }
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="Workspaces & Follow-ups">
        <SettingsCardRow
          label="Create new worktrees by default"
          description="Isolate each new project conversation in its own git worktree instead of editing the main checkout."
          control={
            <Switch
              aria-label="Create new worktrees by default"
              checked={prefs.useWorktree}
              onCheckedChange={(useWorktree) => setPrefs({ useWorktree })}
            />
          }
        />

        <SettingsCardRow
          wrap
          label="Follow-ups while the agent works"
          description="Send follow-up messages immediately to steer the active turn, or queue them until the turn finishes."
          control={
            <span className={`${SETTINGS_PILL_SELECT_WRAPPER_CLASS} min-w-[12.5rem]`}>
              <select
                aria-label="Conversation follow-ups"
                value={prefs.followUps}
                onChange={(event) => setPrefs({ followUps: event.target.value as "now" | "hold" })}
                className={SETTINGS_PILL_SELECT_CLASS}
              >
                <option value="now">Send to the agent now</option>
                <option value="hold">Hold until the turn ends</option>
              </select>
              <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
            </span>
          }
        />

        <SettingsCardRow
          label="Tab bar"
          description="Show open agent and terminal tabs along the top of the active workspace pane."
          control={
            <Switch
              aria-label="Conversation tab bar"
              checked={prefs.tabStrip}
              onCheckedChange={(tabStrip) => setPrefs({ tabStrip })}
            />
          }
        />

        <SettingsCardRow
          wrap
          label="Sessions on a branch"
          description="Display multiple conversations on the same branch as workspace tabs or separate sidebar items."
          control={
            <Segmented<"tabs" | "sidebar">
              aria-label="Conversation sessions on a branch"
              value={prefs.tabStrip ? prefs.branchSessions : "sidebar"}
              disabled={!prefs.tabStrip}
              onChange={(branchSessions) => setPrefs({ branchSessions })}
              options={[
                { value: "tabs", label: "Tabs" },
                { value: "sidebar", label: "Sidebar" },
              ]}
            />
          }
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="Composer & Assistance">
        <SettingsCardRow
          label="Second opinion button"
          description="Offer a one-click action to ask a second model to review the active conversation or diff."
          control={
            <Switch
              aria-label="Conversation second opinion"
              checked={prefs.secondOpinionButton}
              onCheckedChange={(secondOpinionButton) => setPrefs({ secondOpinionButton })}
            />
          }
        />

        <SettingsCardRow
          label="Prompt map"
          description="Show a jump rail along long conversations to move directly between your prompts."
          control={
            <Switch
              aria-label="Conversation prompt map"
              checked={prefs.promptMap}
              onCheckedChange={(promptMap) => setPrefs({ promptMap })}
            />
          }
        />

        <SettingsCardRow
          label="Spell check while typing"
          description="Underline misspelled words in the conversation composer. On macOS this also turns on smart quotes and dashes."
          control={
            <Switch
              aria-label="Spell check while typing"
              checked={prefs.autocorrect}
              onCheckedChange={(autocorrect) => setPrefs({ autocorrect })}
            />
          }
        />

        <SettingsCardRow
          label="AI Editor"
          description="Check, restyle or translate your draft on demand, then accept or reject each change."
          control={
            <Switch
              aria-label="Conversation AI Editor"
              checked={prefs.aiEditor}
              onCheckedChange={(aiEditor) => setPrefs({ aiEditor })}
            />
          }
        />
      </SettingsCardGroup>
    </div>
  );
}
