import { useState, type ReactNode } from "react";
import { Popover } from "radix-ui";
import { Archive, ArchiveRestore, ArrowLeftRight, AtSign, AudioLines, Bookmark, BookmarkPlus, Check, ChevronDown, EllipsisVertical, History, Link2, MessageCircleQuestion, Mic, Network, Plus, Shield, Slash, Sparkles, SpellCheck } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { WithTooltip } from "@/components/ui/tooltip";

/**
 * Unified `+` popover menu for the active chat composer.
 * Keeps the visible composer bar minimal (`+`, `Model v`, `→`) while keeping every
 * secondary control — attachments, slash/mention triggers, AI Editor, dictation,
 * voice mode, permissions, MCP status, context usage, and mid-turn steering —
 * one click away.
 */
export function ComposerOptionsMenu({
  disabled = false,
  onLinkIssue,
  onContinueOnDevice,
  canPlanMode = false,
  planModeActive = false,
  planModeLocked = null,
  onTogglePlanMode,
  swarmActive = false,
  swarmSummary,
  swarmDisabledReason = null,
  onToggleSwarm,
  hasSnippets = false,
  snippetsShortcut,
  onOpenSnippets,
  onCreateSnippet,
  onSearchHistory,
  historySearchShortcut,
  autocorrect = false,
  onToggleAutocorrect,
  onSlashCommand,
  onMentionFile,
  mentionLabel = "Mention a file",
  onAttachFiles,
  onOpenAiEditor,
  aiEditorDisabled = false,
  aiEditorShortcut,
  aiEditorReason = null,
  onToggleDictate,
  dictating = false,
  onStashDraft,
  canStashDraft = false,
  stashedCount = 0,
  onRestoreStash,
  onToggleSideQuestion,
  sideQuestionOpen = false,
  sideQuestionShortcut,
  onToggleVoiceMode,
  voiceModeActive = false,
  voiceBarOpen = false,
  microphoneControl,
  permissionControl,
  mcpStatus,
  contextControl,
  turnTrackControl,
  extraControl,
  autoPrControl,
}: {
  disabled?: boolean;
  /** Kept for caller compatibility; all secondary actions live in the `+` popover at every width. */
  narrow?: boolean;
  onLinkIssue?: () => void;
  /** Carry this chat on, on another computer of theirs. */
  onContinueOnDevice?: () => void;
  canPlanMode?: boolean;
  planModeActive?: boolean;
  planModeLocked?: string | null;
  onTogglePlanMode?: () => void;
  swarmActive?: boolean;
  swarmSummary?: string;
  swarmDisabledReason?: string | null;
  onToggleSwarm?: () => void;
  hasSnippets?: boolean;
  snippetsShortcut?: string;
  onOpenSnippets?: () => void;
  /** With no snippets saved, the Snippets row creates the first one instead of opening an empty picker. */
  onCreateSnippet?: () => void;
  /** Opens the search over this chat's sent messages. */
  onSearchHistory?: () => void;
  historySearchShortcut?: string;
  /** Settings → Spell check while typing, toggled here as well. */
  autocorrect?: boolean;
  onToggleAutocorrect?: () => void;
  onSlashCommand?: () => void;
  onMentionFile?: () => void;
  mentionLabel?: string;
  onAttachFiles?: () => void;
  onOpenAiEditor?: () => void;
  aiEditorDisabled?: boolean;
  aiEditorShortcut?: string;
  aiEditorReason?: string | null;
  onToggleDictate?: () => void;
  dictating?: boolean;
  onStashDraft?: () => void;
  canStashDraft?: boolean;
  stashedCount?: number;
  onRestoreStash?: () => void;
  onToggleSideQuestion?: () => void;
  sideQuestionOpen?: boolean;
  sideQuestionShortcut?: string;
  onToggleVoiceMode?: () => void;
  voiceModeActive?: boolean;
  voiceBarOpen?: boolean;
  microphoneControl?: ReactNode;
  permissionControl?: ReactNode;
  mcpStatus?: ReactNode;
  contextControl?: ReactNode;
  turnTrackControl?: ReactNode;
  extraControl?: ReactNode;
  /** Auto PR while it is off: where it is turned on. */
  autoPrControl?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // What a message needs now and then waits one step down, in this same menu, folded again each time it opens.
  const [more, setMore] = useState(false);

  const runAndClose = (fn?: () => void) => () => {
    setOpen(false);
    fn?.();
  };

  const hasPrimaryActions = Boolean(
    onAttachFiles ||
      onSlashCommand ||
      onMentionFile ||
      onToggleDictate ||
      onToggleVoiceMode ||
      microphoneControl,
  );
  const hasWritingEntries = Boolean(onOpenAiEditor || onToggleAutocorrect);
  const hasComposerEntries = Boolean(
    onLinkIssue ||
      (canPlanMode && onTogglePlanMode) ||
      onToggleSwarm ||
      (hasSnippets && onOpenSnippets) ||
      (!hasSnippets && onCreateSnippet) ||
      onSearchHistory ||
      onStashDraft ||
      (stashedCount > 0 && onRestoreStash) ||
      onToggleSideQuestion,
  );
  const hasSessionControls = Boolean(
    permissionControl || mcpStatus || contextControl || turnTrackControl || extraControl || autoPrControl,
  );
  if (!hasPrimaryActions && !hasWritingEntries && !hasComposerEntries && !hasSessionControls) return null;

  const hasMore = Boolean(onToggleDictate || onToggleVoiceMode || microphoneControl || hasWritingEntries || onContinueOnDevice || hasSnippets || onCreateSnippet || onSearchHistory || onStashDraft || (stashedCount > 0 && onRestoreStash));

  const rowClass =
    "flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-body outline-none hover:bg-(--control-hover) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0";

  return (
    <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (next) setMore(false); }}>
      <WithTooltip label="Add context and options" side="top">
        <Popover.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-8 shrink-0"
            aria-label="Add context and options"
            data-testid="composer-options-menu"
          >
            <Plus className="size-4" aria-hidden />
          </Button>
        </Popover.Trigger>
      </WithTooltip>
      <Popover.Portal>
        <Popover.Content
          // Never bounce focus back to the `+` trigger on close: returning focus both
          // dismisses non-modal panels opened from this menu (such as AI Editor) and
          // re-opens the trigger's Radix tooltip right over the composer placeholder.
          onCloseAutoFocus={(event) => event.preventDefault()}
          // Keep the `+` popover open while interacting with nested portaled menus/popovers
          // (such as Microphone input picker, Context popover, or TurnTrack menu).
          onInteractOutside={(event) => {
            const target = (event.detail?.originalEvent?.target ?? event.target) as HTMLElement | null;
            if (target?.closest?.('[data-radix-popper-content-wrapper], [role="menu"]')) {
              event.preventDefault();
            }
          }}
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          sticky="always"
          data-testid="composer-plus-popover"
          className="z-(--z-menu) w-72 max-w-[calc(100vw-2rem)] max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] overflow-y-auto overscroll-contain scrollbar-thin rounded-[14px] bg-popover p-1.5 text-body text-popover-foreground shadow-elevated hairline outline-none motion-safe:data-[state=open]:animate-menu-in"
        >
          {hasPrimaryActions && (
            <div className="flex flex-col gap-0.5">
              {onAttachFiles && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={runAndClose(onAttachFiles)}
                  data-testid="composer-overflow-attach"
                  className={rowClass}
                >
                  <Plus aria-hidden className="text-muted-foreground" />
                  <span className="flex-1">Attach files or images</span>
                </button>
              )}
              {onSlashCommand && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={runAndClose(onSlashCommand)}
                  data-testid="composer-overflow-slash"
                  className={rowClass}
                >
                  <Slash aria-hidden className="text-muted-foreground" />
                  <span className="flex-1">Slash commands</span>
                  <span className="ml-auto pl-3 font-mono text-code text-faint">/</span>
                </button>
              )}
              {onMentionFile && (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={runAndClose(onMentionFile)}
                  data-testid="composer-overflow-mention"
                  className={rowClass}
                >
                  <AtSign aria-hidden className="text-muted-foreground" />
                  <span className="flex-1">{mentionLabel}</span>
                  <span className="ml-auto pl-3 font-mono text-code text-faint">@</span>
                </button>
              )}
            </div>
          )}

          {hasComposerEntries && (
            <>
              {(hasPrimaryActions || hasWritingEntries) && <div className="my-1.5 border-t border-hairline" />}
              <div className="flex flex-col gap-0.5">
                {canPlanMode && onTogglePlanMode && (
                  <button
                    type="button"
                    disabled={disabled || !!planModeLocked}
                    onClick={runAndClose(onTogglePlanMode)}
                    data-testid="composer-option-plan-mode"
                    className={rowClass}
                  >
                    <Shield aria-hidden className={planModeActive ? "text-info" : "text-muted-foreground"} />
                    <span className="flex-1">Plan mode</span>
                    {planModeActive && <Check aria-hidden className="size-3.5 text-info" />}
                  </button>
                )}
                {onToggleSwarm && (
                  <button
                    type="button"
                    aria-pressed={swarmActive}
                    disabled={disabled || !!swarmDisabledReason}
                    title={swarmDisabledReason ?? undefined}
                    onClick={runAndClose(onToggleSwarm)}
                    data-testid="composer-option-swarm"
                    className={rowClass}
                  >
                    <Network aria-hidden className={swarmActive ? "text-accent" : "text-muted-foreground"} />
                    <span className="min-w-0 flex-1 truncate">Team mode</span>
                    {swarmSummary && <span className="ml-auto pl-2 text-support text-faint">{swarmSummary}</span>}
                    <Check aria-hidden className={swarmActive ? "size-3.5 text-accent" : "size-3.5 invisible"} />
                  </button>
                )}
                {onLinkIssue && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={runAndClose(onLinkIssue)}
                    data-testid="composer-option-link-issue"
                    className={rowClass}
                  >
                    <Link2 aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">Link issue</span>
                  </button>
                )}
                {onToggleSideQuestion && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={runAndClose(onToggleSideQuestion)}
                    data-testid="composer-option-side-question"
                    className={rowClass}
                  >
                    <MessageCircleQuestion aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">{sideQuestionOpen ? "Hide side question" : "Ask side question"}</span>
                    {sideQuestionShortcut && <span className="ml-auto pl-3 font-mono text-code text-faint">{sideQuestionShortcut}</span>}
                  </button>
                )}
              </div>
            </>
          )}

          {hasSessionControls && (
            <>
              {(hasPrimaryActions || hasComposerEntries) && <div className="my-1.5 border-t border-hairline" />}
              <div className="flex flex-col gap-1.5 px-1.5 py-1" data-testid="composer-session-controls">
                {permissionControl && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-support text-muted-foreground">Permissions</span>
                    {permissionControl}
                  </div>
                )}
                {autoPrControl && <div className="-mx-1.5 flex [&>button]:w-full [&>button]:justify-start [&>button]:px-2.5" data-testid="composer-option-auto-pr">{autoPrControl}</div>}
                {mcpStatus && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-support text-muted-foreground">Connected tools</span>
                    <div className="flex items-center">{mcpStatus}</div>
                  </div>
                )}
                {contextControl && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-support text-muted-foreground">Context</span>
                    {contextControl}
                  </div>
                )}
                {turnTrackControl && (
                  <div className="space-y-1.5 border-t border-hairline pt-1.5" data-testid="turn-track-bar">
                    <span className="block text-support text-muted-foreground">When the agent gets your message</span>
                    {turnTrackControl}
                  </div>
                )}
                {extraControl && (
                  <div className="flex items-center justify-between gap-2 border-t border-hairline pt-1.5">
                    {extraControl}
                  </div>
                )}
              </div>
            </>
          )}
          {hasMore && (
            <>
              <div className="mx-2.5 my-1.5 border-t border-hairline" />
              <button type="button" aria-expanded={more} onClick={() => setMore((shown) => !shown)} data-testid="composer-plus-more" className={rowClass}>
                <EllipsisVertical aria-hidden className="text-muted-foreground" />
                <span className="flex-1">More: voice, writing and drafts</span>
                <ChevronDown aria-hidden className={cn("ml-auto size-3.5 text-faint transition-transform", more && "rotate-180")} />
              </button>
              {more && (
                <div className="tx-unfold flex flex-col gap-0.5">
                  {onToggleDictate && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={runAndClose(onToggleDictate)}
                      data-testid="composer-overflow-dictate"
                      className={rowClass}
                    >
                      <Mic aria-hidden className="text-muted-foreground" />
                      <span className="flex-1">{dictating ? "Stop dictating" : "Dictate"}</span>
                    </button>
                  )}
                  {onToggleVoiceMode && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={runAndClose(onToggleVoiceMode)}
                      data-testid="composer-option-voice-mode"
                      className={rowClass}
                    >
                      <AudioLines aria-hidden className={voiceModeActive ? "text-accent" : "text-muted-foreground"} />
                      <span className="flex-1">{voiceBarOpen || voiceModeActive ? "Hide voice mode" : "Voice mode"}</span>
                      {voiceModeActive && <Check aria-hidden className="size-3.5 text-accent" />}
                    </button>
                  )}
                  {microphoneControl && (
                    <div
                      data-testid="composer-option-microphone"
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-body"
                    >
                      <span className="inline-flex shrink-0 items-center gap-2 text-foreground">
                        <Mic aria-hidden className="size-3.5 text-muted-foreground" />
                        <span>Microphone</span>
                      </span>
                      <div className="flex min-w-0 items-center">{microphoneControl}</div>
                    </div>
                  )}
          {hasWritingEntries && (
            <>
              <div className="flex flex-col gap-0.5" role="group" aria-label="Writing">
                {onOpenAiEditor && (
                  <button
                    type="button"
                    disabled={disabled || aiEditorDisabled}
                    title={aiEditorDisabled && aiEditorReason ? aiEditorReason : undefined}
                    onClick={runAndClose(onOpenAiEditor)}
                    data-testid="composer-overflow-ai-editor"
                    className={rowClass}
                  >
                    <Sparkles aria-hidden className="text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">AI editor</span>
                    {aiEditorShortcut && <span className="ml-auto pl-3 font-mono text-code text-faint">{aiEditorShortcut}</span>}
                  </button>
                )}
                {onToggleAutocorrect && (
                  <button
                    type="button"
                    aria-pressed={autocorrect}
                    onClick={onToggleAutocorrect}
                    data-testid="composer-option-autocorrect"
                    className={rowClass}
                  >
                    <SpellCheck aria-hidden className={autocorrect ? "text-accent" : "text-muted-foreground"} />
                    <span className="min-w-0 flex-1 truncate">Spell check while typing</span>
                    <Check aria-hidden className={autocorrect ? "size-3.5 text-accent" : "size-3.5 invisible"} />
                  </button>
                )}
              </div>
            </>
          )}
                {hasSnippets && onOpenSnippets && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={runAndClose(onOpenSnippets)}
                    data-testid="composer-option-add-snippet"
                    className={rowClass}
                  >
                    <Bookmark aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">Snippets</span>
                    {snippetsShortcut && <span className="ml-auto pl-3 font-mono text-code text-faint">{snippetsShortcut}</span>}
                  </button>
                )}
                {!hasSnippets && onCreateSnippet && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={runAndClose(onCreateSnippet)}
                    data-testid="composer-option-create-snippet"
                    className={rowClass}
                  >
                    <BookmarkPlus aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">Create snippet…</span>
                  </button>
                )}
                {onSearchHistory && (
                  <button
                    type="button"
                    onClick={runAndClose(onSearchHistory)}
                    data-testid="composer-option-search-history"
                    className={rowClass}
                  >
                    <History aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">Search history</span>
                    {historySearchShortcut && <span className="ml-auto pl-3 font-mono text-code text-faint">{historySearchShortcut}</span>}
                  </button>
                )}
                {onStashDraft && (
                  <button
                    type="button"
                    disabled={disabled || !canStashDraft}
                    onClick={runAndClose(onStashDraft)}
                    data-testid="composer-option-stash-draft"
                    className={rowClass}
                  >
                    <Archive aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">Stash draft</span>
                  </button>
                )}
                {stashedCount > 0 && onRestoreStash && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={runAndClose(onRestoreStash)}
                    data-testid="composer-option-restore-stash"
                    className={rowClass}
                  >
                    <ArchiveRestore aria-hidden className="text-muted-foreground" />
                    <span className="flex-1">Restore stashed draft ({stashedCount})</span>
                  </button>
                )}
                  {onContinueOnDevice && (
                    <button type="button" onClick={runAndClose(onContinueOnDevice)} data-testid="tab-continue-on-device" className={rowClass}>
                      <ArrowLeftRight aria-hidden className="text-muted-foreground" />
                      <span className="flex-1">Continue on another device…</span>
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
