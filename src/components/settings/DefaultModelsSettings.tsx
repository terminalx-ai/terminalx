import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, Copy, Gripper, More, Plus, Star, Trash2, Zap } from "@/icons";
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
  type ClaudeOutputStyle,
  type CodexPersonality,
  type FavouriteAgent,
} from "@/lib/favouriteModels";
import {
  addFavourite,
  FAVOURITES_MAX,
  FAVOURITE_SHORTCUT_COUNT,
  makeDefaultFavourite,
  moveFavourite,
  removeFavourite,
  shareableFavourites,
  updateFavourite,
  useFavourites,
  type FavouriteModel,
} from "@/lib/favourites";
import { shareableSlots, slotsLink } from "@/lib/favouriteSlots";
import { sharedSetupsApi, useSharedSetupsOrg } from "@/lib/sharedSetups";
import { supportsFastMode } from "@/components/chat/FastModeControls";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, prettyModelId, useModels } from "@/lib/models";
import { providerDisplayName } from "@/lib/modelLoadouts";
import { setReviewModel, useReviewModel } from "@/lib/onDemandReview";
import { useSessionStore } from "@/lib/sessions";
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

function agentLabel(agent: string, harnesses: readonly { id: string; name: string }[] = []): string {
  const found = harnesses.find((h) => h.id.toLowerCase() === agent.toLowerCase());
  if (found) return found.name;
  if (agent === "claude") return "Claude Code";
  if (agent === "codex") return "Codex";
  return providerDisplayName(agent);
}

function FavouriteEditorRow({
  index,
  entry,
  allModels,
  providerOptions,
  shortcutText,
  dragActive,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: {
  index: number;
  entry: FavouriteModel;
  allModels: readonly ModelInfo[];
  providerOptions: readonly { id: string; name: string }[];
  shortcutText: string;
  dragActive: boolean;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  onDragEnd: () => void;
}) {
  const modelsFor = (provider: string): readonly SlotModelChoice[] => {
    const live = allModels.filter((m) => m.harness.toLowerCase() === provider.toLowerCase());
    if (live.length > 0) return live;
    if (provider === "claude" || provider === "codex") return FALLBACK_MODELS[provider];
    return [];
  };

  const activeProvider = entry.provider;
  const choices = modelsFor(activeProvider);
  const currentModelInfo = choices.find((m) => m.id === entry.model) ?? null;
  const modelLabel = currentModelInfo?.label ?? entry.label ?? prettyModelId(entry.model);
  const efforts = currentModelInfo?.efforts ?? [];
  const effortLabel = entry.effort ? (EFFORT_LABEL[entry.effort] ?? entry.effort) : null;
  const fastSupported = supportsFastMode(entry.provider, entry.model);

  const chooseProvider = (provider: string) => {
    const list = modelsFor(provider);
    const first = list[0];
    updateFavourite(index, {
      provider,
      model: first?.id ?? (provider === "claude" ? "opus" : provider === "codex" ? "gpt-5.6-sol" : entry.model),
      effort: first?.defaultEffort ?? first?.efforts[0] ?? null,
      fast: false,
      label: first?.label,
    });
  };

  const chooseModel = (modelId: string) => {
    const list = modelsFor(activeProvider);
    const chosen = list.find((m) => m.id === modelId);
    const nextEffort = entry.effort && chosen?.efforts.includes(entry.effort)
      ? entry.effort
      : (chosen?.defaultEffort ?? chosen?.efforts[0] ?? null);
    updateFavourite(index, {
      provider: activeProvider,
      model: modelId,
      effort: nextEffort,
      fast: activeProvider === "claude" && supportsFastMode("claude", modelId) && entry.fast === true,
      label: chosen?.label,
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
        {shortcutText || `#${index + 1}`}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <AgentMark id={entry.provider} decorative brand className="size-3.5 shrink-0" />
          <span className="truncate text-xs font-medium text-foreground">{modelLabel}</span>
          {effortLabel && <span className="text-xs text-muted-foreground">{effortLabel}</span>}
          {entry.provider === "claude" && entry.fast && (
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
        {index === 0 && (
          <div className="text-2xs text-faint">First favourite starts new chats</div>
        )}
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="xs" aria-label={`Edit favourite ${index + 1}`} data-testid={`favourite-slot-menu-${index}`} className="gap-1">
            <span>Edit</span>
            <More className="size-3.5 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-[14rem]">
          <DropdownMenuLabel>Favourite {index + 1}</DropdownMenuLabel>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid={`slot-${index}-agent`}>
              <span className="flex-1">Agent</span>
              <span className="ml-auto pl-3 text-xs text-faint">{agentLabel(entry.provider, providerOptions)}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[12rem]">
              <DropdownMenuRadioGroup value={entry.provider} onValueChange={chooseProvider}>
                {providerOptions.map((p) => (
                  <DropdownMenuRadioItem key={p.id} value={p.id}>
                    <AgentMark id={p.id} decorative brand />
                    {p.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          {choices.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`slot-${index}-model`}>
                <span className="flex-1">Model</span>
                <span className="ml-auto max-w-[9rem] truncate pl-3 text-xs text-faint">{modelLabel}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[13rem]">
                <DropdownMenuRadioGroup value={entry.model} onValueChange={chooseModel}>
                  {choices.map((m) => (
                    <DropdownMenuRadioItem key={m.id} value={m.id}>
                      {m.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          {efforts.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`slot-${index}-effort`}>
                <span className="flex-1">Effort</span>
                <span className="ml-auto pl-3 text-xs text-faint">{effortLabel ?? "Default"}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[11rem]">
                <DropdownMenuRadioGroup
                  value={entry.effort ?? ""}
                  onValueChange={(effort) => updateFavourite(index, { effort })}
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

          {entry.provider === "claude" && (
            <DropdownMenuItem
              disabled={!fastSupported}
              onSelect={(e) => {
                e.preventDefault();
                if (!fastSupported) return;
                updateFavourite(index, { fast: !entry.fast });
              }}
              data-testid={`slot-${index}-fast`}
              className="flex items-center justify-between gap-2"
            >
              <span className="flex items-center gap-1.5">
                <Zap aria-hidden className="size-3.5 text-warning" />
                <span>Fast mode</span>
              </span>
              <span className="text-xs text-faint">{entry.fast ? "On" : "Off"}</span>
            </DropdownMenuItem>
          )}

          <DropdownMenuSeparator />
          {index > 0 && (
            <DropdownMenuItem
              onSelect={() => makeDefaultFavourite(index)}
              data-testid={`slot-${index}-make-default`}
              className="gap-2"
            >
              <Star aria-hidden className="size-3.5" />
              <span>Make default</span>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onSelect={() => removeFavourite(index)}
            data-testid={`slot-${index}-clear`}
            className="gap-2 text-destructive focus:text-destructive"
          >
            <Trash2 aria-hidden className="size-3.5" />
            <span>Remove</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Settings › Default models (PRO-219 + PRO-154 + P7):
 * manages the unified Favourites list (first 5 carry shortcuts, index 0 starts new chats),
 * organization sharing / link export, Claude's default output style, and Codex's default personality.
 */
export function DefaultModelsSettings() {
  const favourites = useFavourites();
  const store = useSessionStore();
  const keysOf = useShortcutKeycaps();
  const { status } = useAccount();
  const org = useSharedSetupsOrg();
  const [shared, setShared] = useState<boolean | null>(null);
  const [shareBusy, setShareBusy] = useState(false);
  const allModels = useModels();
  const claudeModels = useModels("claude");
  const codexModels = useModels("codex");
  const providerOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of store.harnesses) {
      map.set(h.id.toLowerCase(), h.name);
    }
    if (!map.has("claude")) map.set("claude", "Claude Code");
    if (!map.has("codex")) map.set("codex", "Codex");
    for (const m of allModels) {
      const id = m.harness.toLowerCase();
      if (!map.has(id)) map.set(id, providerDisplayName(id));
    }
    for (const f of favourites) {
      if (!map.has(f.provider)) map.set(f.provider, providerDisplayName(f.provider));
    }
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  }, [store.harnesses, allModels, favourites]);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const [claudeStyle, setClaudeStyle] = useState<ClaudeOutputStyle>("default");
  const [codexPersonality, setCodexPersonality] = useState<CodexPersonality>("pragmatic");
  const reviewModel = useReviewModel();
  const claudeChoices = claudeModels.length > 0 ? claudeModels : FALLBACK_MODELS.claude;
  const codexChoices = codexModels.length > 0 ? codexModels : FALLBACK_MODELS.codex;
  const activeReviewLabel = reviewModel
    ? `${agentLabel(reviewModel.agent, providerOptions)} · ${
        (reviewModel.agent === "claude" ? claudeChoices : codexChoices).find((m) => m.id === reviewModel.model)?.label ??
        prettyModelId(reviewModel.model)
      }`
    : "Same as default";

  const shareable = shareableSlots(shareableFavourites());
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
            <div className="flex items-start justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">Favourites</div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Pin your favourite agent, model, effort and Fast combinations. The first five get keyboard shortcuts; drag to reorder.
                </p>
              </div>
              {favourites.length < FAVOURITES_MAX && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="secondary" size="xs" className="shrink-0 gap-1" data-testid="add-favourite-button">
                      <Plus aria-hidden className="size-3.5" />
                      <span>Add favourite</span>
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[14rem]">
                    <DropdownMenuLabel>Add a model</DropdownMenuLabel>
                    {providerOptions.map((provider) => {
                      const live = allModels.filter((m) => m.harness.toLowerCase() === provider.id);
                      const list: readonly SlotModelChoice[] =
                        live.length > 0
                          ? live
                          : provider.id === "claude" || provider.id === "codex"
                            ? FALLBACK_MODELS[provider.id]
                            : [];
                      if (list.length === 0) return null;
                      return (
                        <DropdownMenuSub key={provider.id}>
                          <DropdownMenuSubTrigger>
                            <AgentMark id={provider.id} decorative brand className="size-3.5 shrink-0" />
                            <span className="flex-1 truncate">{provider.name}</span>
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent className="min-w-[13rem]">
                            {list.map((m) => (
                              <DropdownMenuItem
                                key={m.id}
                                onSelect={() => {
                                  addFavourite({
                                    provider: provider.id,
                                    model: m.id,
                                    effort: m.defaultEffort ?? m.efforts[0] ?? null,
                                    fast: false,
                                    label: m.label,
                                  });
                                }}
                              >
                                <span className="truncate">{m.label}</span>
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            {favourites.length === 0 ? (
              <div className="px-4 py-4 text-xs text-muted-foreground" data-testid="favourites-empty">
                Star a model to pin it here
              </div>
            ) : (
              favourites.map((entry, index) => (
                <FavouriteEditorRow
                  key={`${entry.provider}::${entry.model}`}
                  index={index}
                  entry={entry}
                  allModels={allModels}
                  providerOptions={providerOptions}
                  shortcutText={index < FAVOURITE_SHORTCUT_COUNT ? joinKeycaps(keysOf(FAVOURITE_SHORTCUT_IDS[index])) : ""}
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
                      moveFavourite(from, index);
                    }
                    setDragFrom(null);
                    setDragOver(null);
                  }}
                  onDragEnd={() => {
                    setDragFrom(null);
                    setDragOver(null);
                  }}
                />
              ))
            )}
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
