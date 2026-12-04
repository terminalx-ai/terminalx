import { ChevronsUpDown } from "@/icons";
import { Segmented, Switch } from "@/components/ui/controls";
import { setPrefs, usePrefs } from "@/lib/prefs";

/**
 * Settings → Conversations: defaults for standalone and project conversations,
 * transcript layout, worktree creation, follow-ups, and writing ergonomics.
 */
export function ConversationsSettingsTab() {
  const prefs = usePrefs();

  return (
    <div className="flex flex-col" data-testid="conversations-settings-tab">
      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Transcript layout</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Choose between a full-width engineering transcript and a centered conversational column.
            </p>
          </div>
          <div className="shrink-0">
            <Segmented
              aria-label="Conversation transcript layout"
              value={prefs.transcriptLayout}
              onChange={(transcriptLayout) => setPrefs({ transcriptLayout })}
              options={[
                { value: "wide", label: "Wide" },
                { value: "chat", label: "Chat" },
              ]}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Text size</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Scales transcript messages and the conversation composer.
            </p>
          </div>
          <div className="shrink-0">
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
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Create new worktrees by default</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Isolate each new project conversation in its own git worktree instead of editing the main checkout.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Create new worktrees by default"
              checked={prefs.useWorktree}
              onCheckedChange={(useWorktree) => setPrefs({ useWorktree })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Follow-ups while the agent works</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Send follow-up messages immediately to steer the active turn, or queue them until the turn finishes.
            </p>
          </div>
          <div className="shrink-0">
            <span className="relative inline-flex h-8 min-w-[12.5rem] items-center rounded-full border border-border-control bg-surface-subtle text-xs transition-colors hover:bg-surface-hover focus-within:ring-2 focus-within:ring-ring/40">
              <select
                aria-label="Conversation follow-ups"
                value={prefs.followUps}
                onChange={(event) => setPrefs({ followUps: event.target.value as "now" | "hold" })}
                className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none"
              >
                <option value="now">Send to the agent now</option>
                <option value="hold">Hold until the turn ends</option>
              </select>
              <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
            </span>
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Fold tool calls</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Collapse verbose tool call payloads in transcripts until you expand them.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation fold tool calls"
              checked={prefs.foldToolCalls}
              onCheckedChange={(foldToolCalls) => setPrefs({ foldToolCalls })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Show files changed per turn</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Display a compact file-diff summary at the bottom of turns that modified repository files.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation files changed"
              checked={prefs.turnChanges}
              onCheckedChange={(turnChanges) => setPrefs({ turnChanges })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Second opinion button</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Offer a one-click action to ask a second model to review the active conversation or diff.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation second opinion"
              checked={prefs.secondOpinionButton}
              onCheckedChange={(secondOpinionButton) => setPrefs({ secondOpinionButton })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Prompt map</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Show a jump rail along long conversations to move directly between your prompts.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation prompt map"
              checked={prefs.promptMap}
              onCheckedChange={(promptMap) => setPrefs({ promptMap })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Tab bar</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Show open agent and terminal tabs along the top of the active workspace pane.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation tab bar"
              checked={prefs.tabStrip}
              onCheckedChange={(tabStrip) => setPrefs({ tabStrip })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Sessions on a branch</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Display multiple conversations on the same branch as workspace tabs or separate sidebar items.
            </p>
          </div>
          <div className="shrink-0">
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
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Autocorrect</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Enable system spelling and autocorrection while typing in the conversation composer.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation autocorrect"
              checked={prefs.autocorrect}
              onCheckedChange={(autocorrect) => setPrefs({ autocorrect })}
            />
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-2 py-4">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">AI Editor</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Enable inline AI editing assistance inside the conversation and code editor views.
            </p>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Conversation AI Editor"
              checked={prefs.aiEditor}
              onCheckedChange={(aiEditor) => setPrefs({ aiEditor })}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
