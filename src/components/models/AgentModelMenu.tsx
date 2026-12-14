import { Fragment, useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Check, ExternalLink, Pencil, Plus, Star, Zap } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { FastModeMenuRow } from "@/components/chat/FastModeControls";
import { ModelSearchInput } from "@/components/chat/ModelPickerSearch";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  MenuShortcut,
} from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import type { ModelInfo } from "@/lib/api";
import { FAVOURITE_SHORTCUT_IDS } from "@/lib/favouriteModels";
import {
  addFavourite,
  FAVOURITE_SHORTCUT_COUNT,
  FAVOURITES_MAX,
  favouriteKey,
  moveFavourite,
  removeFavourite,
  toggleFavourite,
  useFavourites,
  type FavouriteModel,
  type ModelSwitchRequest,
} from "@/lib/favourites";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, modelGroups, modelNote, prettyModelId } from "@/lib/models";
import { providerDisplayName, type UnifiedModelChoice } from "@/lib/modelLoadouts";
import { openSettingRow } from "@/lib/settingsLinks";

export interface AgentModelMenuAgent {
  id: string;
  name: string;
  available?: boolean;
  state?: "ready" | "missing" | "signed_out" | "checking" | "unknown";
  hint?: string;
  setup?: boolean;
  disabled?: boolean;
}

export interface AgentModelMenuProps {
  context: "new" | "running";
  current: {
    provider: string;
    model: string | null;
    effort: string | null;
    fast: boolean;
  };
  agents: readonly AgentModelMenuAgent[];
  models: ModelInfo[];
  listedModelIds?: ReadonlySet<string> | null;
  allChoices: readonly UnifiedModelChoice[];
  efforts: readonly string[];
  allowDefaultEffort?: boolean;
  defaultEffort?: string | null;
  requestedModel?: string | null;
  requestedEffort?: string | null;
  requestedFast?: boolean | null;
  reportedRuns?: string | null;
  modelRowValue?: string;
  modelRowError?: boolean;
  fastSupported?: boolean;
  searchHint?: string;
  cycleEffortHint?: string;
  disabled?: boolean;
  emptyModelsSlot?: ReactNode;
  accountSection?: { label: string; content: ReactNode } | null;
  query?: string;
  onQueryChange?: (next: string) => void;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  onPickAgent: (id: string) => void;
  onPickModel: (id: string) => void;
  onPickEffort: (effort: string | null) => void;
  onToggleFast?: (enabled: boolean) => void;
  onSwitch: (req: ModelSwitchRequest) => void;
  onAddCurrentFavourite?: () => void;
  onEditFavourites?: () => void;
  onClose?: () => void;
}

/** Shared search state for any host mounting `AgentModelMenu`. */
export function useAgentModelMenu() {
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const resetQuery = useCallback(() => setQuery(""), []);
  return { query, setQuery, searchInputRef, resetQuery };
}

function resolveAgentDisplayName(id: string, agents: readonly AgentModelMenuAgent[]): string {
  const lower = id.trim().toLowerCase();
  const match = agents.find((a) => a.id.trim().toLowerCase() === lower);
  if (match?.name) return match.name;
  const known = agentName(lower);
  return known || providerDisplayName(lower);
}

/**
 * Shared model picker menu for new sessions and running chats (P8 / P7 / P6).
 * Always renders the same sections in the same order:
 * Search · Favourites · Agent · (Account, new only) · Model · Effort · Fast.
 */
export function AgentModelMenu({
  context,
  current,
  agents,
  models,
  listedModelIds,
  allChoices,
  efforts,
  allowDefaultEffort = false,
  defaultEffort = null,
  requestedModel = null,
  requestedEffort = null,
  requestedFast = null,
  reportedRuns = null,
  modelRowValue,
  modelRowError = false,
  fastSupported = false,
  searchHint,
  cycleEffortHint,
  disabled = false,
  emptyModelsSlot,
  accountSection,
  query: controlledQuery,
  onQueryChange,
  searchInputRef: externalSearchRef,
  onPickAgent,
  onPickModel,
  onPickEffort,
  onToggleFast,
  onSwitch,
  onAddCurrentFavourite,
  onEditFavourites,
  onClose,
}: AgentModelMenuProps) {
  const [uncontrolledQuery, setUncontrolledQuery] = useState("");
  const internalSearchRef = useRef<HTMLInputElement>(null);
  const query = controlledQuery ?? uncontrolledQuery;
  const setQuery = onQueryChange ?? setUncontrolledQuery;
  const searchRef = externalSearchRef ?? internalSearchRef;

  const favourites = useFavourites();
  const keysOf = useShortcutKeycaps();
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);

  const currentProvider = current.provider.trim().toLowerCase();
  const currentAgentLabel = resolveAgentDisplayName(currentProvider, agents);
  const currentModelInfo = useMemo(
    () => (current.model ? models.find((m) => m.id === current.model) ?? null : null),
    [models, current.model],
  );
  const currentModelLabel =
    modelRowValue ??
    (currentModelInfo?.label ?? (current.model ? prettyModelId(current.model) : "Model"));
  const currentEffortLabel = current.effort
    ? (EFFORT_LABEL[current.effort] ?? current.effort)
    : defaultEffort
      ? (EFFORT_LABEL[defaultEffort] ?? defaultEffort)
      : "Default";

  const favKeys = useMemo(
    () => new Set(favourites.map((f) => favouriteKey(f))),
    [favourites],
  );

  const isStarred = useCallback(
    (provider: string, model: string) => favKeys.has(favouriteKey({ provider, model })),
    [favKeys],
  );

  const choiceByKey = useMemo(() => {
    const map = new Map<string, UnifiedModelChoice>();
    for (const c of allChoices) {
      map.set(favouriteKey({ provider: c.provider, model: c.model }), c);
    }
    return map;
  }, [allChoices]);

  const currentModelById = useMemo(() => {
    const map = new Map<string, ModelInfo>();
    for (const m of models) map.set(m.id, m);
    return map;
  }, [models]);

  // Search results grouped by provider, current provider first.
  const searchGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];

    const combined: UnifiedModelChoice[] = [];
    const seen = new Set<string>();
    for (const m of models) {
      const key = favouriteKey({ provider: currentProvider, model: m.id });
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({
        provider: currentProvider,
        model: m.id,
        label: m.label,
        efforts: m.efforts,
        defaultEffort: m.defaultEffort,
        description: m.description,
      });
    }
    for (const c of allChoices) {
      const key = favouriteKey({ provider: c.provider, model: c.model });
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({ ...c, provider: c.provider.trim().toLowerCase() });
    }

    const matched = combined.filter((c) => {
      const hay = `${c.provider} ${resolveAgentDisplayName(c.provider, agents)} ${c.model} ${c.label} ${c.description ?? ""}`.toLowerCase();
      return hay.includes(needle);
    });

    const byProvider = new Map<string, UnifiedModelChoice[]>();
    for (const item of matched) {
      const list = byProvider.get(item.provider) ?? [];
      list.push(item);
      byProvider.set(item.provider, list);
    }

    const orderedProviders = [...byProvider.keys()].sort((a, b) => {
      if (a === currentProvider) return -1;
      if (b === currentProvider) return 1;
      return resolveAgentDisplayName(a, agents).localeCompare(resolveAgentDisplayName(b, agents));
    });

    return orderedProviders.map((provider) => ({
      provider,
      name: resolveAgentDisplayName(provider, agents),
      items: byProvider.get(provider) ?? [],
    }));
  }, [query, models, allChoices, currentProvider, agents]);

  const handleAddCurrent = useCallback(() => {
    if (onAddCurrentFavourite) {
      onAddCurrentFavourite();
      return;
    }
    if (!currentProvider || !current.model) return;
    addFavourite({
      provider: currentProvider,
      model: current.model,
      effort: current.effort ?? defaultEffort ?? null,
      fast: currentProvider === "claude" && current.fast === true,
      label: currentModelInfo?.label ?? prettyModelId(current.model),
    });
  }, [onAddCurrentFavourite, currentProvider, current.model, current.effort, current.fast, defaultEffort, currentModelInfo?.label]);

  const handleEditFavourites = useCallback(() => {
    onClose?.();
    if (onEditFavourites) {
      onEditFavourites();
      return;
    }
    openSettingRow("defaultModels.slots");
  }, [onClose, onEditFavourites]);

  const handlePickFavourite = useCallback(
    (fav: FavouriteModel) => {
      onSwitch({
        provider: fav.provider,
        model: fav.model,
        effort: fav.effort,
        fast: fav.fast,
        source: "favourite",
      });
      onClose?.();
    },
    [onSwitch, onClose],
  );

  const handlePickSearchChoice = useCallback(
    (choice: UnifiedModelChoice) => {
      const provider = choice.provider.trim().toLowerCase();
      if (context === "running" && provider === currentProvider) {
        onPickModel(choice.model);
      } else {
        onSwitch({
          provider,
          model: choice.model,
          effort: choice.defaultEffort ?? null,
          fast: false,
          source: "search",
        });
      }
      onClose?.();
    },
    [context, currentProvider, onPickModel, onSwitch, onClose],
  );

  const handlePickOtherAgent = useCallback(
    (agentId: string) => {
      const lower = agentId.trim().toLowerCase();
      if (context === "new" || lower === currentProvider) {
        onPickAgent(agentId);
        return;
      }
      const firstChoice = allChoices.find((c) => c.provider.trim().toLowerCase() === lower);
      onSwitch({
        provider: lower,
        model: firstChoice?.model ?? "",
        effort: firstChoice?.defaultEffort ?? null,
        fast: false,
        source: "agent",
      });
      onClose?.();
    },
    [context, currentProvider, onPickAgent, allChoices, onSwitch, onClose],
  );

  const canAddCurrent =
    !disabled &&
    !!currentProvider &&
    !!current.model &&
    (favourites.length < FAVOURITES_MAX || isStarred(currentProvider, current.model));

  const showSearch = models.length > 0 || allChoices.length > 0;
  const searching = query.trim().length > 0;

  const installedAgents = useMemo(
    () => agents.filter((a) => a.available !== false && a.state !== "missing"),
    [agents],
  );
  const uninstalledAgents = useMemo(
    () => agents.filter((a) => a.available === false || a.state === "missing"),
    [agents],
  );

  const renderAgentItem = (agent: AgentModelMenuAgent) => {
    const lower = agent.id.trim().toLowerCase();
    const isCurrent = lower === currentProvider;
    const opensNewTab = context === "running" && !isCurrent;
    return (
      <DropdownMenuItem
        key={agent.id}
        disabled={disabled || agent.disabled}
        onSelect={() => handlePickOtherAgent(agent.id)}
        data-testid={`model-picker-agent-${lower}`}
        className="flex items-center gap-2"
      >
        <AgentMark id={agent.id} decorative brand className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{agent.name}</span>
        {isCurrent ? (
          <Check aria-hidden className="size-3.5 shrink-0 text-accent" />
        ) : agent.hint ? (
          <span className="ml-auto shrink-0 pl-2 text-2xs text-faint">{agent.hint}</span>
        ) : opensNewTab ? (
          <span
            data-opens-new-tab="true"
            title={`Opens in a new tab: this tab runs ${currentAgentLabel}`}
            className="ml-auto inline-flex shrink-0 items-center text-faint"
          >
            <ExternalLink aria-hidden className="size-3" />
          </span>
        ) : null}
      </DropdownMenuItem>
    );
  };

  return (
    <>
      {showSearch && (
        <div data-picker-section="search">
          <ModelSearchInput
            value={query}
            onChange={setQuery}
            inputRef={searchRef}
            shortcutHint={searchHint}
          />
        </div>
      )}

      {searching ? (
        searchGroups.length === 0 ? (
          <div className="px-2.5 py-3 text-xs text-muted-foreground" data-testid="model-picker-no-match">
            No models match “{query.trim()}”
          </div>
        ) : (
          <div className="max-h-72 overflow-y-auto overscroll-contain py-1 scrollbar-thin" data-testid="model-picker-search-results">
            {searchGroups.map((group, groupIndex) => (
              <div key={group.provider} className={cn(groupIndex > 0 && "mt-1 border-t border-hairline pt-1")}>
                <div className="flex items-center gap-1.5 px-2.5 py-1 text-2xs font-medium text-muted-foreground">
                  <AgentMark id={group.provider} decorative brand className="size-3 shrink-0" />
                  <span className="truncate">{group.name}</span>
                </div>
                {group.provider === currentProvider ? (
                  <DropdownMenuRadioGroup
                    value={current.model ?? ""}
                    onValueChange={(id) => {
                      const chosen = group.items.find((item) => item.model === id);
                      if (chosen) handlePickSearchChoice(chosen);
                    }}
                  >
                    {group.items.map((choice) => {
                      const starred = isStarred(choice.provider, choice.model);
                      const localModel = currentModelById.get(choice.model);
                      const note =
                        choice.model === requestedModel
                          ? "switching…"
                          : choice.model === current.model && reportedRuns
                            ? `latest · ${prettyModelId(reportedRuns)}`
                            : localModel
                              ? modelNote(localModel, models)
                              : null;
                      const itemDisabled =
                        disabled || (!!listedModelIds && !listedModelIds.has(choice.model));
                      return (
                        <div key={`${choice.provider}::${choice.model}`} className="flex items-center gap-0.5 pr-1">
                          <DropdownMenuRadioItem
                            value={choice.model}
                            data-testid={`unified-model-${choice.provider}-${choice.model}`}
                            disabled={itemDisabled}
                            className="min-w-0 flex-1"
                          >
                            <span className="min-w-0 truncate">{choice.label}</span>
                            {note ? <span className="ml-1.5 shrink-0 text-faint">{note}</span> : null}
                          </DropdownMenuRadioItem>
                          <button
                            type="button"
                            disabled={disabled}
                            aria-pressed={starred}
                            aria-label={starred ? `Unstar ${choice.label}` : `Star ${choice.label}`}
                            data-testid={`favorite-toggle-${choice.provider}-${choice.model}`}
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              toggleFavourite({
                                provider: choice.provider,
                                model: choice.model,
                                effort: choice.defaultEffort ?? null,
                                fast: false,
                                label: choice.label,
                              });
                            }}
                            className={cn(
                              "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                              starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                            )}
                          >
                            <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                          </button>
                        </div>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                ) : (
                  group.items.map((choice) => {
                    const starred = isStarred(choice.provider, choice.model);
                    const opensNewTab = context === "running";
                    return (
                      <div
                        key={`${choice.provider}::${choice.model}`}
                        className="group flex items-center gap-1 rounded-control px-1.5 py-0.5 text-xs transition-colors hover:bg-surface-hover"
                      >
                        <button
                          type="button"
                          disabled={disabled}
                          data-testid={`unified-model-${choice.provider}-${choice.model}`}
                          onClick={() => handlePickSearchChoice(choice)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                        >
                          <AgentMark id={choice.provider} decorative brand className="size-3.5 shrink-0" />
                          <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                            {choice.label}
                          </span>
                          {opensNewTab && (
                            <span
                              data-opens-new-tab="true"
                              title={`Opens in a new tab: this tab runs ${currentAgentLabel}`}
                              className="inline-flex shrink-0 text-faint"
                            >
                              <ExternalLink aria-hidden className="size-3" />
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={disabled}
                          aria-pressed={starred}
                          aria-label={starred ? `Unstar ${choice.label}` : `Star ${choice.label}`}
                          data-testid={`favorite-toggle-${choice.provider}-${choice.model}`}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            toggleFavourite({
                              provider: choice.provider,
                              model: choice.model,
                              effort: choice.defaultEffort ?? null,
                              fast: false,
                              label: choice.label,
                            });
                          }}
                          className={cn(
                            "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                            starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                          )}
                        >
                          <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            ))}
          </div>
        )
      ) : (
        <>
          <div data-picker-section="favourites" data-testid="model-picker-favourites" className="px-1 py-1">
            <div className="flex items-center gap-1 px-1.5 pb-1">
              <span className="flex-1 text-2xs font-medium text-muted-foreground">Favourites</span>
              <button
                type="button"
                disabled={!canAddCurrent}
                aria-label="Add current model to favourites"
                title="Add current model to favourites"
                data-testid="favourite-menu-add"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  handleAddCurrent();
                }}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-40"
              >
                <Plus aria-hidden className="size-3" />
              </button>
              <button
                type="button"
                aria-label="Edit favourites"
                title="Edit favourites"
                data-testid="favourite-menu-edit"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  handleEditFavourites();
                }}
                className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
              >
                <Pencil aria-hidden className="size-3" />
              </button>
            </div>

            {favourites.length === 0 ? (
              <div className="px-1.5 py-1 text-xs text-faint" data-testid="model-picker-favourites-empty">
                Star a model to pin it here
              </div>
            ) : (
              <div className="max-h-40 space-y-0.5 overflow-y-auto overscroll-contain scrollbar-thin">
                {favourites.map((fav, index) => {
                  const matchedChoice = choiceByKey.get(favouriteKey(fav));
                  const favLabel = matchedChoice?.label ?? fav.label ?? prettyModelId(fav.model);
                  const effortLabel = fav.effort ? (EFFORT_LABEL[fav.effort] ?? fav.effort) : null;
                  const isCurrent =
                    fav.provider === currentProvider &&
                    fav.model === current.model &&
                    (!fav.effort || fav.effort === (current.effort ?? defaultEffort));
                  const opensNewTab = context === "running" && fav.provider !== currentProvider;
                  const keys = index < FAVOURITE_SHORTCUT_COUNT ? keysOf(FAVOURITE_SHORTCUT_IDS[index]) : [];

                  return (
                    <div
                      key={`${fav.provider}::${fav.model}`}
                      draggable={!disabled}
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
                      data-favourite-row=""
                      data-testid={`favourite-menu-slot-${index}`}
                      className={cn(
                        "group flex items-center gap-1 rounded-control px-1 py-0.5 text-xs transition-colors",
                        isCurrent ? "bg-veil-strong text-foreground" : "hover:bg-surface-hover",
                        dragOver === index && dragFrom !== index && "ring-1 ring-inset ring-accent",
                      )}
                    >
                      <button
                        type="button"
                        disabled={disabled}
                        data-testid={`model-picker-favorite-${fav.provider}-${fav.model}`}
                        onClick={() => handlePickFavourite(fav)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                      >
                        <AgentMark id={fav.provider} decorative brand className="size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{favLabel}</span>
                        {effortLabel && <span className="shrink-0 text-2xs text-muted-foreground">{effortLabel}</span>}
                        {fav.provider === "claude" && fav.fast && (
                          <Zap aria-hidden className="size-3 shrink-0 text-warning" />
                        )}
                        {opensNewTab && (
                          <span
                            data-opens-new-tab="true"
                            title={`Opens in a new tab: this tab runs ${currentAgentLabel}`}
                            className="inline-flex shrink-0 text-faint"
                          >
                            <ExternalLink aria-hidden className="size-3" />
                          </span>
                        )}
                        {keys.length > 0 && <MenuShortcut keys={keys} />}
                      </button>
                      <button
                        type="button"
                        disabled={disabled}
                        aria-label={`Remove ${favLabel} from favourites`}
                        title={`Remove ${favLabel} from favourites`}
                        data-testid={`model-picker-favorite-unstar-${fav.provider}-${fav.model}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          removeFavourite(index);
                        }}
                        className="inline-flex size-5 shrink-0 items-center justify-center rounded text-warning opacity-0 transition-opacity outline-none hover:bg-veil-strong focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 group-hover:opacity-100"
                      >
                        <Star aria-hidden className="size-3 fill-current" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <DropdownMenuSeparator />

          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-picker-section="agent" data-testid="model-picker-agent">
              <span className="flex-1">Agent</span>
              <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{currentAgentLabel}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[14rem]">
              <DropdownMenuLabel>Agent</DropdownMenuLabel>
              {context === "new" && installedAgents.length > 0 && uninstalledAgents.length > 0 ? (
                <>
                  {installedAgents.map(renderAgentItem)}
                  <DropdownMenuSeparator />
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger data-testid="agent-menu-more">
                      <span className="text-muted-foreground">More agents</span>
                      <span className="ml-auto pl-3 text-2xs text-faint">{uninstalledAgents.length} not installed</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="min-w-[14rem]">
                      {uninstalledAgents.map(renderAgentItem)}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                </>
              ) : (
                (context === "running"
                  ? (installedAgents.length > 0 ? installedAgents : agents)
                  : agents
                ).map(renderAgentItem)
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>

          {context === "new" && accountSection && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-picker-section="account" data-testid="model-picker-account">
                <span className="flex-1">Account</span>
                <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{accountSection.label}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[14rem]">
                {accountSection.content}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-picker-section="model" data-testid="model-picker-model">
              <span className="flex-1">Model</span>
              <span
                className={cn(
                  "ml-auto max-w-[10rem] truncate pl-3 text-xs",
                  modelRowError ? "text-destructive" : "text-faint",
                )}
                data-testid="model-picker-model-value"
              >
                {currentModelLabel}
              </span>
            </DropdownMenuSubTrigger>
            {models.length === 0 && emptyModelsSlot ? (
              <DropdownMenuSubContent className="w-80 p-0">
                {emptyModelsSlot}
              </DropdownMenuSubContent>
            ) : (
              <DropdownMenuSubContent className="min-w-[14rem]">
                <DropdownMenuRadioGroup value={current.model ?? ""} onValueChange={onPickModel}>
                  {modelGroups(models).map((group) => (
                    <Fragment key={group.title ?? "models"}>
                      {group.title ? <DropdownMenuLabel className="pt-2">{group.title}</DropdownMenuLabel> : null}
                      {group.models.map((m) => {
                        const note =
                          m.id === requestedModel
                            ? "switching…"
                            : m.id === current.model && reportedRuns
                              ? `latest · ${prettyModelId(reportedRuns)}`
                              : modelNote(m, models);
                        const starred = isStarred(currentProvider, m.id);
                        const itemDisabled = disabled || (!!listedModelIds && !listedModelIds.has(m.id));
                        return (
                          <div key={m.id} className="flex items-center gap-0.5 pr-1">
                            <DropdownMenuRadioItem
                              value={m.id}
                              disabled={itemDisabled}
                              className="min-w-0 flex-1"
                            >
                              <span className="min-w-0 truncate">{m.label}</span>
                              {note ? <span className="ml-1.5 shrink-0 text-faint">{note}</span> : null}
                            </DropdownMenuRadioItem>
                            <button
                              type="button"
                              disabled={disabled}
                              aria-pressed={starred}
                              aria-label={starred ? `Unstar ${m.label}` : `Star ${m.label}`}
                              data-testid={`favorite-toggle-${currentProvider}-${m.id}`}
                              onClick={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                toggleFavourite({
                                  provider: currentProvider,
                                  model: m.id,
                                  effort: m.defaultEffort ?? null,
                                  fast: false,
                                  label: m.label,
                                });
                              }}
                              className={cn(
                                "inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
                                starred ? "text-warning" : "text-faint hover:text-muted-foreground",
                              )}
                            >
                              <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
                            </button>
                          </div>
                        );
                      })}
                    </Fragment>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            )}
          </DropdownMenuSub>

          {efforts.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-picker-section="effort" data-testid="model-picker-effort">
                <span className="flex-1">Effort</span>
                <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{currentEffortLabel}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[12rem]">
                <DropdownMenuRadioGroup
                  value={current.effort ?? (allowDefaultEffort ? "" : defaultEffort ?? "")}
                  onValueChange={(v) => onPickEffort(v === "" ? null : v)}
                >
                  {allowDefaultEffort && <DropdownMenuRadioItem value="">Default</DropdownMenuRadioItem>}
                  {efforts.map((e) => (
                    <DropdownMenuRadioItem key={e} value={e}>
                      {EFFORT_LABEL[e] ?? e}
                      {e === requestedEffort ? <span className="ml-1.5 text-faint">switching…</span> : null}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {cycleEffortHint && (
                  <>
                    <DropdownMenuSeparator />
                    <div
                      className="flex items-center justify-between px-2 py-1 text-2xs text-faint"
                      data-testid="model-picker-cycle-effort-hint"
                    >
                      <span>Cycle effort</span>
                      <span className="font-mono">{cycleEffortHint}</span>
                    </div>
                  </>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}

          {onToggleFast && fastSupported && (
            <div data-picker-section="fast">
              <FastModeMenuRow
                harness={currentProvider}
                modelId={current.model}
                modelLabel={currentModelLabel}
                effective={current.fast}
                requested={requestedFast}
                disabled={disabled}
                onToggle={onToggleFast}
              />
            </div>
          )}
        </>
      )}
    </>
  );
}
