import { useState } from "react";
import { Check, ChevronDown, Pencil, Settings, Sparkles } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import type { ModelInfo } from "@/lib/api";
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
import type { FavouriteAgent } from "@/lib/favouriteModels";

type ModelChoice = Pick<ModelInfo, "id" | "label" | "defaultEffort" | "efforts">;

const FALLBACK_MODELS: Record<FavouriteAgent, readonly ModelChoice[]> = {
  claude: [
    { id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    { id: "haiku", label: "Haiku", efforts: [], defaultEffort: null },
  ],
  codex: [
    { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
    { id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ],
};

function agentName(agent: FavouriteAgent): string {
  return agent === "claude" ? "Claude Code" : "Codex";
}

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
  const claudeModels = useModels("claude");
  const codexModels = useModels("codex");
  const startShortcut = joinKeycaps(keysOf("review.startReview"));
  const fileCount = context.files.length;
  const canStart = !!sessionId && !disabled && !busy && fileCount > 0;

  const claudeChoices = claudeModels.length > 0 ? claudeModels : FALLBACK_MODELS.claude;
  const codexChoices = codexModels.length > 0 ? codexModels : FALLBACK_MODELS.codex;
  const modelDisplay = reviewModel
    ? `${agentName(reviewModel.agent)} · ${
        (reviewModel.agent === "claude" ? claudeChoices : codexChoices).find((m) => m.id === reviewModel.model)?.label ??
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
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!sessionId || disabled}
          aria-label="Review"
          data-testid="changes-review-menu"
          className="ml-auto h-7 shrink-0 gap-1 px-2 text-xs"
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
            <DropdownMenuLabel>Claude Code</DropdownMenuLabel>
            {claudeChoices.map((model) => {
              const selected = reviewModel?.agent === "claude" && reviewModel.model === model.id;
              return (
                <DropdownMenuItem
                  key={`claude:${model.id}`}
                  onSelect={() =>
                    setReviewModel({
                      agent: "claude",
                      model: model.id,
                      effort: model.defaultEffort ?? model.efforts[0] ?? null,
                    })
                  }
                  data-testid={`review-model-claude-${model.id}`}
                >
                  <span className="flex size-3.5 shrink-0 items-center justify-center">
                    {selected ? <Check className="size-3.5 text-accent" /> : <AgentMark id="claude" decorative className="size-3" />}
                  </span>
                  <span>{model.label}</span>
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Codex</DropdownMenuLabel>
            {codexChoices.map((model) => {
              const selected = reviewModel?.agent === "codex" && reviewModel.model === model.id;
              return (
                <DropdownMenuItem
                  key={`codex:${model.id}`}
                  onSelect={() =>
                    setReviewModel({
                      agent: "codex",
                      model: model.id,
                      effort: model.defaultEffort ?? model.efforts[0] ?? null,
                    })
                  }
                  data-testid={`review-model-codex-${model.id}`}
                >
                  <span className="flex size-3.5 shrink-0 items-center justify-center">
                    {selected ? <Check className="size-3.5 text-accent" /> : <AgentMark id="codex" decorative className="size-3" />}
                  </span>
                  <span>{model.label}</span>
                </DropdownMenuItem>
              );
            })}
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
    </DropdownMenu>
  );
}
