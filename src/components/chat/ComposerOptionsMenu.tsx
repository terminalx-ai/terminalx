import { Archive, ArchiveRestore, AtSign, AudioLines, Bookmark, Check, Ellipsis, Link2, MessageCircleQuestion, Mic, Plus, Shield, Slash, Sparkles } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { WithTooltip } from "@/components/ui/tooltip";
import { useRowMenu } from "@/components/ui/useRowMenu";

/**
 * Composer options menu & narrow-composer overflow (PRO-208, screens 02.08 & 03.15).
 * Offers "Link issue", a "Plan mode" toggle, and "Add snippet" (when snippets exist),
 * and folds secondary toolbar actions inside when the composer is narrow so every
 * action remains reachable regardless of pane width.
 */
export function ComposerOptionsMenu({
  disabled = false,
  narrow = false,
  onLinkIssue,
  canPlanMode = false,
  planModeActive = false,
  planModeLocked = null,
  onTogglePlanMode,
  hasSnippets = false,
  snippetsShortcut,
  onOpenSnippets,
  onSlashCommand,
  onMentionFile,
  onAttachFiles,
  onOpenAiEditor,
  aiEditorDisabled = false,
  onToggleDictate,
  dictating = false,
  onStashDraft,
  canStashDraft = false,
  stashedCount = 0,
  onRestoreStash,
  onToggleSideQuestion,
  sideQuestionOpen = false,
  onToggleVoiceMode,
  voiceModeActive = false,
  voiceBarOpen = false,
}: {
  disabled?: boolean;
  narrow?: boolean;
  onLinkIssue?: () => void;
  canPlanMode?: boolean;
  planModeActive?: boolean;
  planModeLocked?: string | null;
  onTogglePlanMode?: () => void;
  hasSnippets?: boolean;
  snippetsShortcut?: string;
  onOpenSnippets?: () => void;
  onSlashCommand?: () => void;
  onMentionFile?: () => void;
  onAttachFiles?: () => void;
  onOpenAiEditor?: () => void;
  aiEditorDisabled?: boolean;
  onToggleDictate?: () => void;
  dictating?: boolean;
  onStashDraft?: () => void;
  canStashDraft?: boolean;
  stashedCount?: number;
  onRestoreStash?: () => void;
  onToggleSideQuestion?: () => void;
  sideQuestionOpen?: boolean;
  onToggleVoiceMode?: () => void;
  voiceModeActive?: boolean;
  voiceBarOpen?: boolean;
}) {
  const menu = useRowMenu();
  const hasComposerEntries = Boolean(
    onLinkIssue ||
      (canPlanMode && onTogglePlanMode) ||
      (hasSnippets && onOpenSnippets) ||
      onStashDraft ||
      (stashedCount > 0 && onRestoreStash) ||
      onToggleSideQuestion ||
      (onToggleVoiceMode && (voiceModeActive || voiceBarOpen)),
  );
  const hasOverflowEntries = Boolean(narrow && (onSlashCommand || onMentionFile || onAttachFiles || onOpenAiEditor || onToggleDictate || onToggleVoiceMode));
  if (!hasComposerEntries && !hasOverflowEntries) return null;

  return (
    <DropdownMenu {...menu.root}>
      <WithTooltip label="More composer actions">
        <DropdownMenuTrigger asChild {...menu.trigger}>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full"
            disabled={disabled}
            aria-label="More composer actions"
            data-testid="composer-options-menu"
          >
            <Ellipsis aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent align="end" className="min-w-[14rem] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto scrollbar-thin">
        <DropdownMenuLabel>Composer actions</DropdownMenuLabel>
        {canPlanMode && onTogglePlanMode && (
          <DropdownMenuItem
            disabled={!!planModeLocked}
            onSelect={onTogglePlanMode}
            data-testid="composer-option-plan-mode"
          >
            <Shield aria-hidden />
            <span className="flex-1">Plan mode</span>
            {planModeActive && <Check aria-hidden className="size-3.5 text-info" />}
          </DropdownMenuItem>
        )}
        {onLinkIssue && (
          <DropdownMenuItem onSelect={onLinkIssue} data-testid="composer-option-link-issue">
            <Link2 aria-hidden />
            <span className="flex-1">Link issue</span>
          </DropdownMenuItem>
        )}
        {hasSnippets && onOpenSnippets && (
          <DropdownMenuItem onSelect={onOpenSnippets} data-testid="composer-option-add-snippet">
            <Bookmark aria-hidden />
            <span className="flex-1">Add snippet</span>
            {snippetsShortcut && <span className="ml-auto pl-3 font-mono text-2xs text-faint">{snippetsShortcut}</span>}
          </DropdownMenuItem>
        )}
        {onStashDraft && (
          <DropdownMenuItem disabled={!canStashDraft} onSelect={onStashDraft} data-testid="composer-option-stash-draft">
            <Archive aria-hidden />
            <span className="flex-1">Stash draft</span>
          </DropdownMenuItem>
        )}
        {stashedCount > 0 && onRestoreStash && (
          <DropdownMenuItem onSelect={onRestoreStash} data-testid="composer-option-restore-stash">
            <ArchiveRestore aria-hidden />
            <span className="flex-1">Restore stashed draft ({stashedCount})</span>
          </DropdownMenuItem>
        )}
        {onToggleSideQuestion && (
          <DropdownMenuItem onSelect={onToggleSideQuestion} data-testid="composer-option-side-question">
            <MessageCircleQuestion aria-hidden />
            <span className="flex-1">{sideQuestionOpen ? "Hide side question" : "Ask side question"}</span>
          </DropdownMenuItem>
        )}
        {onToggleVoiceMode && (
          <DropdownMenuItem onSelect={onToggleVoiceMode} data-testid="composer-option-voice-mode">
            <AudioLines aria-hidden className={voiceModeActive ? "text-accent" : undefined} />
            <span className="flex-1">{voiceBarOpen || voiceModeActive ? "Hide voice mode" : "Voice mode"}</span>
            {voiceModeActive && <Check aria-hidden className="size-3.5 text-accent" />}
          </DropdownMenuItem>
        )}
        {hasOverflowEntries && (
          <>
            {hasComposerEntries && <DropdownMenuSeparator />}
            {onSlashCommand && (
              <DropdownMenuItem onSelect={onSlashCommand} data-testid="composer-overflow-slash">
                <Slash aria-hidden />
                <span className="flex-1">Slash commands</span>
                <span className="ml-auto pl-3 font-mono text-xs text-faint">/</span>
              </DropdownMenuItem>
            )}
            {onMentionFile && (
              <DropdownMenuItem onSelect={onMentionFile} data-testid="composer-overflow-mention">
                <AtSign aria-hidden />
                <span className="flex-1">Mention a file</span>
                <span className="ml-auto pl-3 font-mono text-xs text-faint">@</span>
              </DropdownMenuItem>
            )}
            {onAttachFiles && (
              <DropdownMenuItem onSelect={onAttachFiles} data-testid="composer-overflow-attach">
                <Plus aria-hidden />
                <span className="flex-1">Add attachment</span>
              </DropdownMenuItem>
            )}
            {onOpenAiEditor && (
              <DropdownMenuItem disabled={aiEditorDisabled} onSelect={onOpenAiEditor} data-testid="composer-overflow-ai-editor">
                <Sparkles aria-hidden />
                <span className="flex-1">AI Editor</span>
              </DropdownMenuItem>
            )}
            {onToggleDictate && (
              <DropdownMenuItem onSelect={onToggleDictate} data-testid="composer-overflow-dictate">
                <Mic aria-hidden />
                <span className="flex-1">{dictating ? "Stop dictating" : "Dictate"}</span>
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
