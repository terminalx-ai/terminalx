import { useState } from "react";
import { Check, ChevronDown, Pencil, Settings, Sparkles } from "@/icons";
import { SavedModelPicker } from "@/components/models/SavedModelPicker";
import { agentName } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import {
  AsyncDropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { showError } from "@/lib/errorToasts";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { prettyModelId, useModels } from "@/lib/models";
import {
  setReviewModel,
  startOnDemandReview,
  useReviewModel,
  type ReviewPromptContext,
} from "@/lib/onDemandReview";
import { openSettingRow } from "@/lib/settingsLinks";
import { joinKeycaps } from "@/lib/shortcuts";

/**
 * On-demand Review menu in the Changes panel header (PRO-242, design 05.04):
 * Start review (⌥⌘R), Edit before sending, Review model submenu, and Review preferences….
 */
export function ReviewMenu({
  sessionId,
  context,
  disabled,
}: {
  sessionId?: string;
  context: ReviewPromptContext;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const reviewModel = useReviewModel();
  const keysOf = useShortcutKeycaps();
  const models = useModels();
  const startShortcut = joinKeycaps(keysOf("review.startReview"));
  const fileCount = context.files.length;
  const canStart = !!sessionId && !disabled && !busy && fileCount > 0;

  const modelDisplay = reviewModel
    ? `${agentName(reviewModel.agent)} · ${
        models.find((m) => m.harness.toLowerCase() === reviewModel.agent && m.id === reviewModel.model)?.label ??
        prettyModelId(reviewModel.model)
      }`
    : "Same as default";

  const launch = async (editBeforeSending: boolean) => {
    if (!sessionId || busy || fileCount === 0) return;
    setBusy(true);
    try {
      await startOnDemandReview({ sessionId, context, editBeforeSending });
    } catch (error) {
      showError("Couldn’t start review", error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AsyncDropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!sessionId || disabled}
          aria-label="Review"
          data-testid="changes-review-menu"
          className="h-7 shrink-0 gap-1 px-2 text-xs"
        >
          <Sparkles aria-hidden className="size-3" />
          <span>Review</span>
          <ChevronDown aria-hidden className="size-3 text-faint" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-[18rem]" data-testid="changes-review-menu-content">
        <DropdownMenuItem
          disabled={!canStart}
          onSelect={() => void launch(false)}
          data-testid="review-menu-start"
          className="items-start py-1.5"
        >
          <Sparkles className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">Start review</span>
              {startShortcut && (
                <span aria-hidden className="shrink-0 font-sans text-2xs text-faint">
                  {startShortcut}
                </span>
              )}
            </span>
            <span className="block truncate text-xs text-faint">
              Opens a reviewer tab over {context.scopeLabel} ({fileCount} {fileCount === 1 ? "file" : "files"})
            </span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!canStart}
          onSelect={() => void launch(true)}
          data-testid="review-menu-edit"
        >
          <Pencil className="size-3.5 shrink-0" />
          <span>Edit before sending</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="review-menu-model">
            <span className="flex-1">Review model</span>
            <span className="ml-auto max-w-[9rem] truncate pl-3 text-xs text-faint">{modelDisplay}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[14rem]">
            <DropdownMenuItem onSelect={() => setReviewModel(null)} data-testid="review-model-default">
              <span className="flex size-3.5 shrink-0 items-center justify-center">
                {!reviewModel && <Check className="size-3.5 text-accent" />}
              </span>
              <span>Same as default</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <SavedModelPicker
              value={reviewModel ? { provider: reviewModel.agent, model: reviewModel.model, effort: reviewModel.effort ?? null, fast: false } : undefined}
              onSave={({ provider, model, effort }) => setReviewModel({ agent: provider, model, effort })}
            />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem
          onSelect={() => openSettingRow("defaultModels.reviewModel")}
          data-testid="review-menu-preferences"
        >
          <Settings className="size-3.5 shrink-0" />
          <span>Review preferences…</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </AsyncDropdownMenu>
  );
}
