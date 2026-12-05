import { useEffect, useState } from "react";
import { Check, ChevronDown, Copy, Gripper, More, Star, Trash2, Zap } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { useAccount } from "@/lib/account";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { agentSettings, errorMessage, type ModelInfo } from "@/lib/api";
import { showError } from "@/lib/errorToasts";
import {
  CLAUDE_OUTPUT_STYLE_OPTIONS,
  CODEX_PERSONALITY_OPTIONS,
  FAVOURITE_SHORTCUT_IDS,
  clearFavouriteSlot,
  makeDefaultFavouriteSlot,
  reorderFavouriteSlots,
  setFavouriteSlot,
  useFavouriteSlots,
  type ClaudeOutputStyle,
  type CodexPersonality,
  type FavouriteAgent,
  type FavouriteModelSlot,
} from "@/lib/favouriteModels";
import { shareableSlots, slotsLink } from "@/lib/favouriteSlots";
import { type FavouriteSlot } from "@/lib/prefs";
import { sharedSetupsApi, useSharedSetupsOrg } from "@/lib/sharedSetups";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, prettyModelId, useModels } from "@/lib/models";
import { setReviewModel, useReviewModel } from "@/lib/onDemandReview";
import { joinKeycaps } from "@/lib/shortcuts";
import { RegisteredSetting } from "./settingsRegistry";

type SlotModelChoice = Pick<ModelInfo, "id" | "label" | "efforts" | "defaultEffort">;

const FALLBACK_MODELS: Record<FavouriteAgent, readonly SlotModelChoice[]> = {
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

function agentLabel(agent: FavouriteAgent): string {
  return agent === "claude" ? "Claude Code" : "Codex";
}

function SlotEditorRow({
  index,
  slot,
  claudeModels,
  codexModels,
  shortcutText,
  dragActive,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: {
  index: number;
  slot: FavouriteModelSlot | null;
  claudeModels: readonly ModelInfo[];
  codexModels: readonly ModelInfo[];
  shortcutText: string;
  dragActive: boolean;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
}) {
  const modelsFor = (agent: FavouriteAgent): readonly SlotModelChoice[] => {
    const live = agent === "claude" ? claudeModels : codexModels;
    return live.length > 0 ? live : FALLBACK_MODELS[agent];
  };

  const activeAgent: FavouriteAgent = slot?.agent ?? "claude";
  const choices = modelsFor(activeAgent);
  const currentModelInfo = slot ? choices.find((m) => m.id === slot.model) : null;
  const modelLabel = slot ? (currentModelInfo?.label ?? prettyModelId(slot.model)) : null;
  const efforts = currentModelInfo?.efforts ?? [];
  const effortLabel = slot?.effort ? (EFFORT_LABEL[slot.effort] ?? slot.effort) : null;
  const fastSupported = slot ? supportsFastMode(slot.agent, slot.model) : false;

  const chooseAgent = (agent: FavouriteAgent) => {
    const list = modelsFor(agent);
    const first = list[0];
    setFavouriteSlot(index, {
      agent,
      model: first?.id ?? (agent === "claude" ? "opus" : "gpt-5.6-sol"),
      effort: first?.defaultEffort ?? first?.efforts[0] ?? null,
      fast: false,
    });
  };

  const chooseModel = (modelId: string) => {
    const list = modelsFor(activeAgent);
    const chosen = list.find((m) => m.id === modelId);
    const nextEffort = slot?.effort && chosen?.efforts.includes(slot.effort)
      ? slot.effort
      : (chosen?.defaultEffort ?? chosen?.efforts[0] ?? null);
    setFavouriteSlot(index, {
      agent: activeAgent,
      model: modelId,
      effort: nextEffort,
      fast: activeAgent === "claude" && supportsFastMode("claude", modelId) && slot?.fast === true,
    });
  };

  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
      data-testid={`favourite-slot-${index}`}
      className={cn(
        "flex items-center gap-3 px-4 py-3 transition-colors hover:bg-veil-raised/40",
        dragActive && "bg-selected ring-1 ring-inset ring-accent",
      )}
    >
      <Gripper aria-hidden className="size-3.5 shrink-0 cursor-grab text-faint" />
      <span className="inline-flex min-w-12 shrink-0 items-center justify-center rounded-md border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
        {shortcutText || `Slot ${index + 1}`}
      </span>
      <div className="min-w-0 flex-1">
        {slot ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <AgentMark id={slot.agent} decorative className="size-3.5 shrink-0" />
            <span className="truncate text-xs font-medium text-foreground">{modelLabel}</span>
            {effortLabel && <span className="text-xs text-muted-foreground">{effortLabel}</span>}
            {slot.agent === "claude" && slot.fast && (
              <span className="inline-flex items-center gap-0.5 rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
                <Zap aria-hidden className="size-2.5" />
                Fast
              </span>
            )}
            {index === 0 && (
              <span className="rounded bg-accent/15 px-1.5 py-0.5 text-2xs font-medium uppercase tracking-wide text-accent" data-testid="slot-default-badge">
                DEFAULT
              </span>
            )}
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-xs text-faint">Empty slot</span>
            {index === 0 && (
              <span className="rounded bg-veil px-1.5 py-0.5 text-2xs font-medium uppercase tracking-wide text-faint">
                DEFAULT
              </span>
            )}
          </div>
        )}
        {index === 0 && (
          <div className="text-2xs text-faint">Slot 1 starts new chats</div>
        )}
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" aria-label={`Edit slot ${index + 1}`} data-testid={`favourite-slot-menu-${index}`} className="gap-1">
            <span>{slot ? "Edit" : "Configure"}</span>
            <More className="size-3.5 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[14rem]">
          <DropdownMenuLabel>Slot {index + 1}</DropdownMenuLabel>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid={`slot-${index}-agent`}>
              <span className="flex-1">Agent</span>
              <span className="ml-auto pl-3 text-xs text-faint">{slot ? agentLabel(slot.agent) : "Choose"}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[12rem]">
              <DropdownMenuRadioGroup value={slot?.agent ?? ""} onValueChange={(v) => chooseAgent(v as FavouriteAgent)}>
                <DropdownMenuRadioItem value="claude">
                  <AgentMark id="claude" decorative />
                  Claude Code
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="codex">
                  <AgentMark id="codex" decorative />
                  Codex
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid={`slot-${index}-model`}>
              <span className="flex-1">Model</span>
              <span className="ml-auto max-w-[9rem] truncate pl-3 text-xs text-faint">{modelLabel ?? "Choose"}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[13rem]">
              <DropdownMenuRadioGroup value={slot?.model ?? ""} onValueChange={chooseModel}>
                {choices.map((m) => (
                  <DropdownMenuRadioItem key={m.id} value={m.id}>
                    {m.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          {slot && efforts.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`slot-${index}-effort`}>
                <span className="flex-1">Effort</span>
                <span className="ml-auto pl-3 text-xs text-faint">{effortLabel ?? "Default"}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[11rem]">
                <DropdownMenuRadioGroup
                  value={slot.effort ?? ""}
                  onValueChange={(effort) => setFavouriteSlot(index, { ...slot, effort })}
                >
                  {efforts.map((effort) => (
                    <DropdownMenuRadioItem key={effort} value={effort}>
                      {EFFORT_LABEL[effort] ?? effort}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          {slot && slot.agent === "claude" && (
            <DropdownMenuItem
              disabled={!fastSupported}
              onSelect={(e) => {
                e.preventDefault();
                if (!fastSupported) return;
                setFavouriteSlot(index, { ...slot, fast: !slot.fast });
              }}
              data-testid={`slot-${index}-fast`}
              className="flex items-center justify-between gap-2"
            >
              <span className="flex items-center gap-1.5">
                <Zap aria-hidden className="size-3.5 text-warning" />
                <span>Fast mode</span>
              </span>
              <span className="text-xs text-faint">{slot.fast ? "On" : "Off"}</span>
            </DropdownMenuItem>
          )}

          {slot && (
            <>
              <DropdownMenuSeparator />
              {index > 0 && (
                <DropdownMenuItem
                  onSelect={() => makeDefaultFavouriteSlot(index)}
                  data-testid={`slot-${index}-make-default`}
                  className="gap-2"
                >
                  <Star aria-hidden className="size-3.5" />
                  <span>Make default</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onSelect={() => clearFavouriteSlot(index)}
                data-testid={`slot-${index}-clear`}
                className="gap-2 text-destructive focus:text-destructive"
              >
                <Trash2 aria-hidden className="size-3.5" />
                <span>Clear slot</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function toShareableSlots(slots: readonly (FavouriteModelSlot | null)[]): (FavouriteSlot | null)[] {
  return shareableSlots(
    slots.map((slot) =>
      slot ? { agent: slot.agent, model: slot.model, effort: slot.effort ?? null, mode: null, fast: slot.fast === true } : null,
    ),
  );
}

/**
 * Settings › Default models (PRO-219 + PRO-154, designs 04.04, 09.19, 09.20, 09.21):
 * manages the 5 favourite model slots, organization sharing / link export,
 * Claude's default output style, and Codex's default personality.
 */
export function DefaultModelsSettings() {
  const slots = useFavouriteSlots();
  const keysOf = useShortcutKeycaps();
  const { status } = useAccount();
  const org = useSharedSetupsOrg();
  const [shared, setShared] = useState<boolean | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const claudeModels = useModels("claude");
  const codexModels = useModels("codex");
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [claudeStyle, setClaudeStyle] = useState<ClaudeOutputStyle>("default");
  const [codexPersonality, setCodexPersonality] = useState<CodexPersonality>("pragmatic");
  const reviewModel = useReviewModel();
  const claudeChoices = claudeModels.length > 0 ? claudeModels : FALLBACK_MODELS.claude;
  const codexChoices = codexModels.length > 0 ? codexModels : FALLBACK_MODELS.codex;
  const activeReviewLabel = reviewModel
    ? `${agentLabel(reviewModel.agent)} · ${
        (reviewModel.agent === "claude" ? claudeChoices : codexChoices).find((m) => m.id === reviewModel.model)?.label ??
        prettyModelId(reviewModel.model)
      }`
    : "Same as default";

  const shareable = toShareableSlots(slots);
  const hasShareableSlots = shareable.some(Boolean);
  const shareableKey = JSON.stringify(shareable);

  useEffect(() => {
    setShared(null);
    if (!org) return;
    let cancelled = false;
    sharedSetupsApi.slots(org.id).then((answer) => { if (!cancelled) setShared(answer.shared); }).catch(() => {});
    return () => { cancelled = true; };
  }, [org]);

  useEffect(() => {
    if (!org || !shared) return;
    const sync = hasShareableSlots
      ? sharedSetupsApi.shareSlots(org.id, shareable)
      : sharedSetupsApi.stopSharingSlots(org.id).then(() => setShared(false));
    void sync.catch((error) => showError(`Couldn't update the slots you share with ${org.name}`, error));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shareableKey]);

  const toggleShare = async (on: boolean) => {
    if (!org || shareBusy) return;
    setShareBusy(true);
    try {
      if (on) await sharedSetupsApi.shareSlots(org.id, shareable);
      else await sharedSetupsApi.stopSharingSlots(org.id);
      setShared(on);
    } catch (error) {
      showError(on ? `Couldn't share your slots with ${org.name}` : `Couldn't stop sharing your slots`, error);
    } finally {
      setShareBusy(false);
    }
  };

  const copyLink = async () => {
    const from = status.identity?.name?.trim() || "A teammate";
    await copyText(slotsLink(from, shareable));
    showError("Anyone in your organization who opens it can equip these slots.", undefined, { title: "Link copied", key: "slots-link-copied", tone: "success", copy: false });
  };

  useEffect(() => {
    let cancelled = false;
    agentSettings
      .get()
      .then((settings) => {
        if (cancelled) return;
        if (settings.claudeOutputStyle && CLAUDE_OUTPUT_STYLE_OPTIONS.some((o) => o.id === settings.claudeOutputStyle)) {
          setClaudeStyle(settings.claudeOutputStyle as ClaudeOutputStyle);
        }
        if (settings.codexPersonality && CODEX_PERSONALITY_OPTIONS.some((o) => o.id === settings.codexPersonality)) {
          setCodexPersonality(settings.codexPersonality as CodexPersonality);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const chooseClaudeStyle = (next: ClaudeOutputStyle) => {
    const prev = claudeStyle;
    setClaudeStyle(next);
    void agentSettings.setClaudeOutputStyle(next).catch((e) => {
      setClaudeStyle(prev);
      showError("Could not save Claude output style", errorMessage(e));
    });
  };

  const chooseCodexPersonality = (next: CodexPersonality) => {
    const prev = codexPersonality;
    setCodexPersonality(next);
    void agentSettings.setCodexPersonality(next).catch((e) => {
      setCodexPersonality(prev);
      showError("Could not save Codex personality", errorMessage(e));
    });
  };

  const activeClaudeStyle = CLAUDE_OUTPUT_STYLE_OPTIONS.find((o) => o.id === claudeStyle) ?? CLAUDE_OUTPUT_STYLE_OPTIONS[0];
  const activeCodexPersonality = CODEX_PERSONALITY_OPTIONS.find((o) => o.id === codexPersonality) ?? CODEX_PERSONALITY_OPTIONS[0];

  return (
    <div className="flex flex-col gap-6">
      <RegisteredSetting setting="defaultModels.slots">
        <section aria-label="Default & Favourite Models">
          <h3 className="mb-2 text-xs font-medium text-foreground">Default &amp; Favourite Models</h3>
          <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
            <div className="px-4 py-3.5">
              <div className="text-sm font-medium text-foreground">Favourite model slots</div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Save up to five agent, model, effort and Fast combinations. Drag to reorder; Slot 1 starts new chats.
              </p>
            </div>
            {slots.map((slot, index) => (
              <SlotEditorRow
                key={index}
                index={index}
                slot={slot}
                claudeModels={claudeModels}
                codexModels={codexModels}
                shortcutText={joinKeycaps(keysOf(FAVOURITE_SHORTCUT_IDS[index]))}
                dragActive={dragOver === index && dragFrom !== index}
                onDragStart={(e) => {
                  setDragFrom(index);
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", String(index));
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOver !== index) setDragOver(index);
                }}
                onDragLeave={() => {
                  if (dragOver === index) setDragOver(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const raw = e.dataTransfer.getData("text/plain");
                  const from = dragFrom ?? (raw ? Number(raw) : NaN);
                  if (Number.isInteger(from) && from !== index) {
                    reorderFavouriteSlots(from, index);
                  }
                  setDragFrom(null);
                  setDragOver(null);
                }}
                onDragEnd={() => {
                  setDragFrom(null);
                  setDragOver(null);
                }}
              />
            ))}
            <div className="flex items-center gap-3 px-4 py-3">
              {org && (
                <label className="flex items-center gap-2 text-xs text-foreground">
                  <Switch aria-label={`Share with ${org.name}`} checked={!!shared} disabled={shareBusy || shared === null || !hasShareableSlots} onCheckedChange={(on) => void toggleShare(on)} />
                  Share with {org.name}
                </label>
              )}
              <Button className="ml-auto rounded-full" size="xs" variant="outline" disabled={!hasShareableSlots} onClick={() => void copyLink()}><Copy />Copy link</Button>
            </div>
          </div>
        </section>
      </RegisteredSetting>

      <section aria-label="Review Model">
        <h3 className="mb-2 text-xs font-medium text-foreground">Review Model</h3>
        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-3.5">
            <RegisteredSetting
              setting="defaultModels.reviewModel"
              control={
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" className="min-w-[12rem] justify-between gap-2 rounded-full border-hairline-strong bg-well hover:bg-surface-hover" data-testid="review-model-trigger">
                      <span className="flex min-w-0 items-center gap-1.5 truncate">
                        {reviewModel && <AgentMark id={reviewModel.agent} decorative className="size-3.5 shrink-0" />}
                        <span className="truncate">{activeReviewLabel}</span>
                      </span>
                      <ChevronDown className="size-3.5 shrink-0 text-faint" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[16rem]">
                    <DropdownMenuLabel>Review model</DropdownMenuLabel>
                    <DropdownMenuItem
                      onSelect={() => setReviewModel(null)}
                      data-testid="review-model-option-default"
                      className="flex items-center gap-2 py-1.5"
                    >
                      <span className="flex size-3.5 shrink-0 items-center justify-center">
                        {!reviewModel && <Check className="size-3.5 text-accent" />}
                      </span>
                      <span className="text-xs text-foreground">Same as default</span>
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
                          data-testid={`review-model-option-claude-${model.id}`}
                          className="flex items-center gap-2 py-1.5"
                        >
                          <span className="flex size-3.5 shrink-0 items-center justify-center">
                            {selected ? <Check className="size-3.5 text-accent" /> : <AgentMark id="claude" decorative className="size-3" />}
                          </span>
                          <span className="text-xs text-foreground">{model.label}</span>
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
                          data-testid={`review-model-option-codex-${model.id}`}
                          className="flex items-center gap-2 py-1.5"
                        >
                          <span className="flex size-3.5 shrink-0 items-center justify-center">
                            {selected ? <Check className="size-3.5 text-accent" /> : <AgentMark id="codex" decorative className="size-3" />}
                          </span>
                          <span className="text-xs text-foreground">{model.label}</span>
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              }
            />
          </div>
        </div>
      </section>

      <section aria-label="Agent Defaults">
        <h3 className="mb-2 text-xs font-medium text-foreground">Agent Defaults</h3>
        <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-3.5">
            <RegisteredSetting
              setting="defaultModels.claudeOutputStyle"
              control={
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" className="min-w-[10rem] justify-between gap-2 rounded-full border-hairline-strong bg-well hover:bg-surface-hover" data-testid="claude-output-style-trigger">
                      <span>{activeClaudeStyle.label}</span>
                      <ChevronDown className="size-3.5 text-faint" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[16rem]">
                    <DropdownMenuLabel>Claude output style</DropdownMenuLabel>
                    {CLAUDE_OUTPUT_STYLE_OPTIONS.map((opt) => (
                      <DropdownMenuItem
                        key={opt.id}
                        onSelect={() => chooseClaudeStyle(opt.id)}
                        data-testid={`claude-output-style-${opt.id}`}
                        className="flex items-start gap-2 py-1.5"
                      >
                        <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                          {claudeStyle === opt.id && <Check className="size-3.5 text-accent" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs text-foreground">{opt.label}</span>
                          <span className="block text-2xs text-faint">{opt.hint}</span>
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              }
            />
          </div>

          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-3.5">
            <RegisteredSetting
              setting="defaultModels.codexPersonality"
              control={
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" size="sm" className="min-w-[10rem] justify-between gap-2 rounded-full border-hairline-strong bg-well hover:bg-surface-hover" data-testid="codex-personality-trigger">
                      <span>{activeCodexPersonality.label}</span>
                      <ChevronDown className="size-3.5 text-faint" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[16rem]">
                    <DropdownMenuLabel>Codex personality</DropdownMenuLabel>
                    {CODEX_PERSONALITY_OPTIONS.map((opt) => (
                      <DropdownMenuItem
                        key={opt.id}
                        onSelect={() => chooseCodexPersonality(opt.id)}
                        data-testid={`codex-personality-${opt.id}`}
                        className="flex items-start gap-2 py-1.5"
                      >
                        <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                          {codexPersonality === opt.id && <Check className="size-3.5 text-accent" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs text-foreground">{opt.label}</span>
                          <span className="block text-2xs text-faint">{opt.hint}</span>
                        </span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              }
            />
          </div>
        </div>
      </section>
    </div>
  );
}
