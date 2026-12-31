import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown, ExternalLink, Pencil, Plus, Star, Zap } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { FastModeMenuRow } from "@/components/chat/FastModeControls";
import { ModelSearchInput } from "@/components/chat/ModelPickerSearch";
import {
  DropdownMenuItem,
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
import { useFavouriteModelShortcuts } from "@/lib/favouriteShortcuts";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, foldedModels, modelNote, prettyModelId } from "@/lib/models";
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
  /** Cloud workspace agent needs sign-in on the VM (A4). */
  signInRequired?: boolean;
  /** Open the VM sign-in flow for this agent (A4). */
  onSignIn?: () => void;
}

export interface AgentModelMenuProps {
  context: "new" | "running" | "settings";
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
  /** Prefix of the section rows' test ids, so each place keeps its own. */
  testIdPrefix?: string;
  /** A first Model choice for "no model named" (value ""): the agent's default, the author's, by kind… */
  defaultModelLabel?: string;
  /** The Effort list's "" choice text, when a place says what it comes to. */
  defaultEffortLabel?: string;
  /** Show the Effort row even when the model names no efforts (its "" choice still says what it comes to). */
  alwaysShowEffort?: boolean;
  /** Accessible names of the Model and Effort lists. */
  modelGroupLabel?: string;
  effortGroupLabel?: string;
  /**
   * The providers a pick may land on, when a place cannot offer every one (a form's own list, a fixed agent).
   * Other providers' favourites and search results are shown but cannot be picked.
   */
  pickableProviders?: readonly string[] | null;
  /** Remote workspace agent discovery is still connecting or retrying (A9). */
  workspaceConnecting?: boolean;
  /** Remote workspace agent discovery failed with an error (A9). */
  workspaceError?: string | null;
  /** Retry remote workspace agent discovery (A9). */
  onRetryWorkspace?: () => void;
}

/** Shared DropdownMenuContent / DropdownMenuSubContent sizing for the model picker. */
export const AGENT_MODEL_MENU_CONTENT_CLASS =
  "w-[min(23rem,calc(100vw-1.5rem))] max-w-[min(23rem,var(--radix-dropdown-menu-content-available-width),calc(100vw-1.5rem))] max-h-[min(36rem,var(--radix-dropdown-menu-content-available-height),calc(100dvh-24px))] overflow-y-auto overscroll-contain scrollbar-thin";

/** Agents currently surfaced in the model picker and cross-agent search. */
export const VISIBLE_MODEL_PICKER_AGENTS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "chatgpt",
  "antigravity",
]);

const EFFORT_ITEM =
  "flex-1 justify-center rounded-[8px] px-1.5 py-1 text-body text-muted-foreground data-[state=checked]:bg-(--surface-thumb) data-[state=checked]:font-medium data-[state=checked]:text-foreground data-[state=checked]:shadow-button [&>.absolute]:hidden";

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

/** A starrable row's keys: F stars or unstars it, since its ★ button is off the arrow-key path. */
function starKeys(starred: boolean, label: string, disabled: boolean, toggle: () => void) {
  return {
    "aria-keyshortcuts": "F",
    title: `${label} · F to ${starred ? "unstar" : "star"}`,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (disabled || event.key.toLowerCase() !== "f" || event.metaKey || event.ctrlKey || event.altKey) return;
      // Handled here, so the menu's type-to-find does not move the focus.
      event.preventDefault();
      toggle();
    },
  };
}

/**
 * Shared model picker for new sessions, running chats, saved settings and
 * the launch forms (automations, bots, schedules, the issue pipeline, runs).
 * Settings omits the favourites controls while editing a saved model.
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
  testIdPrefix = "model-picker",
  defaultModelLabel,
  defaultEffortLabel,
  alwaysShowEffort = false,
  modelGroupLabel,
  effortGroupLabel,
  pickableProviders = null,
  workspaceConnecting = false,
  workspaceError = null,
  onRetryWorkspace,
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
  // Older and fixed versions stay folded until asked for, again each time the menu opens.
  const [allVersions, setAllVersions] = useState(false);
  const [browsed, setBrowsed] = useState<{ base: string; provider: string } | null>(null);

  const currentProvider = current.provider.trim().toLowerCase();
  const browsedProvider = browsed && browsed.base === currentProvider ? browsed.provider : currentProvider;
  const browsingOtherInRunning = context === "running" && browsedProvider !== currentProvider;
  const currentAgentLabel = resolveAgentDisplayName(currentProvider, agents);
  const browsedAgentLabel = resolveAgentDisplayName(browsedProvider, agents);
  const browsedAgent = useMemo(
    () => agents.find((a) => a.id.trim().toLowerCase() === browsedProvider) ?? null,
    [agents, browsedProvider],
  );
  const currentModelInfo = useMemo(
    () => (current.model != null ? models.find((m) => m.id === current.model) ?? null : null),
    [models, current.model],
  );
  const currentModelLabel =
    modelRowValue ??
    (currentModelInfo?.label ?? (current.model ? prettyModelId(current.model) : "Model"));
  const pickable = useMemo(
    () => (pickableProviders ? new Set(pickableProviders.map((id) => id.trim().toLowerCase())) : null),
    [pickableProviders],
  );
  const canPick = useCallback((provider: string) => !pickable || pickable.has(provider.trim().toLowerCase()), [pickable]);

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
      const provider = c.provider.trim().toLowerCase();
      if (!VISIBLE_MODEL_PICKER_AGENTS.has(provider) && provider !== currentProvider) continue;
      const key = favouriteKey({ provider, model: c.model });
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({ ...c, provider });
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
    if (!currentProvider || current.model == null) return;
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
  // The keys each favourite shows are the menu's while it is open: they pick it as a press on its row does, and close the menu.
  useFavouriteModelShortcuts((index) => {
    const fav = favourites[index];
    if (!fav) return false;
    if (!disabled && canPick(fav.provider)) handlePickFavourite(fav);
  }, { enabled: context !== "settings", priority: 1 });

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

  const handleRailAgentClick = useCallback(
    (agent: AgentModelMenuAgent) => {
      const lower = agent.id.trim().toLowerCase();
      if (context === "running") {
        setBrowsed(lower === currentProvider ? null : { base: currentProvider, provider: lower });
        return;
      }
      setBrowsed(null);
      onPickAgent(agent.id);
      if (agent.setup) onClose?.();
    },
    [context, currentProvider, onPickAgent, onClose],
  );

  const browsedChoices = useMemo(() => {
    if (!browsingOtherInRunning) return [];
    const seen = new Set<string>();
    const list: UnifiedModelChoice[] = [];
    for (const c of allChoices) {
      if (c.provider.trim().toLowerCase() !== browsedProvider) continue;
      const key = favouriteKey({ provider: browsedProvider, model: c.model });
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ ...c, provider: browsedProvider });
    }
    return list;
  }, [browsingOtherInRunning, allChoices, browsedProvider]);

  const canAddCurrent =
    !disabled &&
    !!currentProvider &&
    current.model != null &&
    (favourites.length < FAVOURITES_MAX || isStarred(currentProvider, current.model));

  const showFavourites = context !== "settings";
  const showSearch = models.length > 0 || allChoices.length > 0;
  const searching = query.trim().length > 0;

  const visibleAgents = useMemo(
    () =>
      agents.filter((a) => {
        const lower = a.id.trim().toLowerCase();
        return VISIBLE_MODEL_PICKER_AGENTS.has(lower) || lower === currentProvider;
      }),
    [agents, currentProvider],
  );

  const installedAgents = useMemo(
    () => visibleAgents.filter((a) => a.available !== false && a.state !== "missing"),
    [visibleAgents],
  );
  const uninstalledAgents = useMemo(
    () => visibleAgents.filter((a) => a.available === false || a.state === "missing"),
    [visibleAgents],
  );
  const railInstalled = context === "running"
    ? (installedAgents.length > 0 ? installedAgents : visibleAgents)
    : installedAgents;
  const railUninstalled = context === "running" ? [] : uninstalledAgents;

  const showEffortSection = !browsingOtherInRunning && (efforts.length > 0 || (alwaysShowEffort && allowDefaultEffort));
  const showFastSection = !browsingOtherInRunning && Boolean(onToggleFast && fastSupported);
  const { main: mainModels, rest: restModels } = useMemo(() => foldedModels(models, current.model), [models, current.model]);

  const renderStar = (provider: string, model: string, label: string, effort?: string | null, hoverReveal = false) => {
    if (!showFavourites) return null;
    const starred = isStarred(provider, model);
    return (
      <button
        type="button"
        disabled={disabled}
        aria-pressed={starred}
        aria-label={starred ? `Unstar ${label}` : `Star ${label}`}
        data-testid={`favorite-toggle-${provider}-${model}`}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          toggleFavourite({ provider, model, effort: effort ?? null, fast: false, label });
        }}
        className={cn(
          "inline-flex h-5 shrink-0 items-center justify-center rounded transition-all outline-none hover:bg-veil-strong focus-visible:w-5 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40",
          starred
            ? "w-5 text-warning opacity-100"
            : hoverReveal
              ? "w-0 overflow-hidden text-faint opacity-0 group-hover/model:w-5 group-hover/model:opacity-100 hover:text-muted-foreground"
              : "w-5 text-faint hover:text-muted-foreground",
        )}
      >
        <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
      </button>
    );
  };

  const starKeysFor = (provider: string, model: string, label: string, effort?: string | null) =>
    showFavourites
      ? starKeys(isStarred(provider, model), label, disabled, () => toggleFavourite({ provider, model, effort: effort ?? null, fast: false, label }))
      : {};

  const renderRailAgent = (agent: AgentModelMenuAgent, isUninstalled = false) => {
    const lower = agent.id.trim().toLowerCase();
    const isCurrent = lower === currentProvider;
    const isBrowsed = lower === browsedProvider;
    const opensNewTab = context === "running" && !isCurrent;
    const tooltipParts = [agent.name];
    if (agent.signInRequired) tooltipParts.push("Sign in required");
    else if (agent.hint) tooltipParts.push(agent.hint);
    else if (isUninstalled) tooltipParts.push("Not installed");
    if (opensNewTab) tooltipParts.push(`Opens in a new tab (this tab runs ${currentAgentLabel})`);

    return (
      <button
        key={agent.id}
        type="button"
        role="menuitem"
        aria-current={isCurrent ? "true" : undefined}
        data-active={isBrowsed ? "true" : undefined}
        data-opens-new-tab={opensNewTab ? "true" : undefined}
        disabled={disabled || agent.disabled}
        title={tooltipParts.join(" · ")}
        data-testid={`${testIdPrefix}-agent-${lower}`}
        onClick={() => handleRailAgentClick(agent)}
        className={cn(
          "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-[9px] px-2 text-body outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-40",
          isBrowsed ? "bg-(--control) font-medium text-foreground" : "text-muted-foreground hover:bg-(--control-hover) hover:text-foreground",
          isUninstalled && !isBrowsed && "opacity-55 hover:opacity-100",
        )}
      >
        <AgentMark id={agent.id} decorative brand className="size-3.5 shrink-0" />
        <span className="truncate">{agent.name}</span>
        {agent.signInRequired && !isCurrent && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />}
      </button>
    );
  };

  const renderModel = (m: ModelInfo) => {
    const note =
      m.id === requestedModel
        ? "switching…"
        : m.id === current.model && reportedRuns
          ? `latest · ${prettyModelId(reportedRuns)}`
          : modelNote(m, models);
    const itemDisabled = disabled || (!!listedModelIds && !listedModelIds.has(m.id));
    return (
      <div key={m.id} className="group/model flex items-center gap-0.5">
        <DropdownMenuRadioItem
          value={m.id}
          disabled={itemDisabled}
          {...starKeysFor(currentProvider, m.id, m.label, m.defaultEffort)}
          className="min-w-0 flex-1 rounded-lg text-body data-[state=checked]:font-medium"
        >
          <span className="min-w-0 truncate">{m.label}</span>
          {note ? <span className="ml-1.5 shrink-0 font-normal text-faint">{note}</span> : null}
        </DropdownMenuRadioItem>
        {renderStar(currentProvider, m.id, m.label, m.defaultEffort, true)}
      </div>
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
          <div className="px-2.5 py-3 text-support text-muted-foreground" data-testid="model-picker-no-match">
            No models match “{query.trim()}”
          </div>
        ) : (
          <div className="max-h-72 overflow-y-auto overscroll-contain py-1 scrollbar-thin" data-testid="model-picker-search-results">
            {searchGroups.map((group, groupIndex) => (
              <div key={group.provider} className={cn(groupIndex > 0 && "mt-1 border-t border-hairline pt-1")}>
                <div className="flex items-center gap-1.5 px-2.5 py-1 text-body font-medium text-muted-foreground">
                  <AgentMark id={group.provider} decorative brand className="size-3 shrink-0" />
                  <span className="truncate">{group.name}</span>
                </div>
                {group.provider === currentProvider ? (
                  <DropdownMenuRadioGroup
                    value={current.model ?? undefined}
                    onValueChange={(id) => {
                      const chosen = group.items.find((item) => item.model === id);
                      if (chosen) handlePickSearchChoice(chosen);
                    }}
                  >
                    {group.items.map((choice) => {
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
                            {...starKeysFor(choice.provider, choice.model, choice.label, choice.defaultEffort)}
                            className="min-w-0 flex-1"
                          >
                            <span className="min-w-0 truncate">{choice.label}</span>
                            {note ? <span className="ml-1.5 shrink-0 text-faint">{note}</span> : null}
                          </DropdownMenuRadioItem>
                          {renderStar(choice.provider, choice.model, choice.label, choice.defaultEffort)}
                        </div>
                      );
                    })}
                  </DropdownMenuRadioGroup>
                ) : (
                  group.items.map((choice) => {
                    const opensNewTab = context === "running";
                    const unavailable = !canPick(choice.provider);
                    return (
                      <div
                        key={`${choice.provider}::${choice.model}`}
                        className="group flex items-center gap-1 rounded-control px-1.5 py-0.5 text-body transition-colors hover:bg-surface-hover"
                      >
                        <button
                          type="button"
                          disabled={disabled || unavailable}
                          title={unavailable ? `${choice.label} runs in ${group.name}, which cannot be chosen here` : undefined}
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
                        {renderStar(choice.provider, choice.model, choice.label, choice.defaultEffort)}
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
          {/* Nothing pinned, nothing shown: the star on each model is where a favourite is made. */}
          {showFavourites && favourites.length > 0 && (
            <>
              <div data-picker-section="favourites" data-testid="model-picker-favourites" className="px-0.5 pb-1">
                <div className="flex items-center gap-1 px-2.5 pb-0.5">
                  <span className="flex-1 text-support text-faint">Favourites</span>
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
                  <div className="max-h-36 space-y-0.5 overflow-y-auto overscroll-contain scrollbar-thin">
                      {favourites.map((fav, index) => {
                        const matchedChoice = choiceByKey.get(favouriteKey(fav));
                        const favLabel = matchedChoice?.label ?? fav.label ?? prettyModelId(fav.model);
                        const effortLabel = fav.effort ? (EFFORT_LABEL[fav.effort] ?? fav.effort) : null;
                        const isCurrent =
                          fav.provider === currentProvider &&
                          fav.model === current.model &&
                          (!fav.effort || fav.effort === (current.effort ?? defaultEffort));
                        const opensNewTab = context === "running" && fav.provider !== currentProvider;
                        const unavailable = !canPick(fav.provider);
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
                              "group flex items-center gap-1 rounded-control px-1 py-0.5 text-body transition-colors",
                              isCurrent ? "bg-veil-strong text-foreground" : "hover:bg-surface-hover",
                              dragOver === index && dragFrom !== index && "ring-1 ring-inset ring-accent",
                            )}
                          >
                            <button
                              type="button"
                              disabled={disabled || unavailable}
                              title={unavailable ? `${favLabel} runs in ${resolveAgentDisplayName(fav.provider, agents)}, which cannot be chosen here` : undefined}
                              data-testid={`model-picker-favorite-${fav.provider}-${fav.model}`}
                              onClick={() => handlePickFavourite(fav)}
                              className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                            >
                              <AgentMark id={fav.provider} decorative brand className="size-3.5 shrink-0" />
                              <span className="min-w-0 flex-1 truncate font-medium text-foreground">{favLabel}</span>
                              {effortLabel && <span className="shrink-0 text-support text-muted-foreground">{effortLabel}</span>}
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
              </div>
              <DropdownMenuSeparator className="my-1" />
            </>
          )}

          {/* Whose model, which one, how hard it thinks: one column, read downwards. */}
          <div className="flex min-h-0 flex-col" data-testid={`${testIdPrefix}-panes`}>
            <div
              data-picker-section="agent"
              data-testid={`${testIdPrefix}-agent`}
              aria-label="Agents"
              className={cn("flex flex-wrap items-center gap-0.5 px-1 pb-1.5 pt-1", visibleAgents.length < 2 && "sr-only")}
            >
              {railInstalled.map((agent) => renderRailAgent(agent, false))}
              {railUninstalled.map((agent) => renderRailAgent(agent, true))}
            </div>

            <div
              data-picker-section="model"
              data-testid={`${testIdPrefix}-model`}
              className="flex min-h-0 min-w-0 flex-col"
            >
              <div className={cn("flex items-center justify-between gap-2 px-2.5 pb-1", !browsingOtherInRunning && !modelRowError && "sr-only")}>
                <span className="min-w-0 truncate text-support text-faint">{browsedAgentLabel}</span>
                {browsingOtherInRunning ? (
                  <span
                    data-opens-new-tab="true"
                    title={`Opens in a new tab: this tab runs ${currentAgentLabel}`}
                    className="inline-flex shrink-0 items-center gap-1 text-support text-faint"
                  >
                    <ExternalLink aria-hidden className="size-3" />
                    Opens in a new tab
                  </span>
                ) : (
                  <span
                    data-testid={`${testIdPrefix}-model-value`}
                    className={cn(
                      modelRowError ? "shrink-0 text-body font-medium text-destructive" : "sr-only",
                    )}
                  >
                    {currentModelLabel}
                  </span>
                )}
              </div>

              {browsedAgent?.signInRequired && (
                <div
                  data-testid={`${testIdPrefix}-signin-required`}
                  className="mb-1 flex items-center justify-between gap-2 rounded-lg bg-pill-warning-bg px-2 py-1 text-body text-pill-warning-fg ring-1 ring-inset ring-pill-warning-border"
                >
                  <span className="min-w-0 truncate">Sign in required</span>
                  {browsedAgent.onSignIn && (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        browsedAgent.onSignIn?.();
                        onClose?.();
                      }}
                      className="shrink-0 font-medium underline underline-offset-2 outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring/40"
                    >
                      Sign in
                    </button>
                  )}
                </div>
              )}

              <div className="flex max-h-[15rem] min-h-0 flex-col gap-0.5 overflow-y-auto overscroll-contain scrollbar-thin">
                {browsingOtherInRunning ? (
                  browsedChoices.length > 0 ? (
                    browsedChoices.map((choice) => {
                      const unavailable = !canPick(choice.provider);
                      return (
                        <div key={`${choice.provider}::${choice.model}`} className="group/model flex items-center gap-0.5">
                          <DropdownMenuItem
                            disabled={disabled || unavailable}
                            title={unavailable ? `${choice.label} runs in ${browsedAgentLabel}, which cannot be chosen here` : undefined}
                            data-testid={`unified-model-${choice.provider}-${choice.model}`}
                            onSelect={() => {
                              onSwitch({
                                provider: browsedProvider,
                                model: choice.model,
                                effort: choice.defaultEffort ?? null,
                                fast: false,
                                source: "agent",
                              });
                              onClose?.();
                            }}
                            {...starKeysFor(choice.provider, choice.model, choice.label, choice.defaultEffort)}
                            className="min-w-0 flex-1 rounded-lg px-2 py-1.5 text-body"
                          >
                            <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                            <ExternalLink aria-hidden className="ml-auto size-3 shrink-0 text-faint" />
                          </DropdownMenuItem>
                          {renderStar(choice.provider, choice.model, choice.label, choice.defaultEffort, true)}
                        </div>
                      );
                    })
                  ) : (
                    <DropdownMenuItem
                      disabled={disabled || !canPick(browsedProvider)}
                      onSelect={() => {
                        onSwitch({
                          provider: browsedProvider,
                          model: "",
                          effort: null,
                          fast: false,
                          source: "agent",
                        });
                        onClose?.();
                      }}
                      className="rounded-lg px-2 py-1.5 text-body"
                    >
                      <span className="min-w-0 flex-1 truncate">Open {browsedAgentLabel} in a new tab</span>
                      <ExternalLink aria-hidden className="ml-auto size-3 shrink-0 text-faint" />
                    </DropdownMenuItem>
                  )
                ) : models.length === 0 && emptyModelsSlot ? (
                  emptyModelsSlot
                ) : (
                  <DropdownMenuRadioGroup
                    aria-label={modelGroupLabel}
                    value={current.model ?? (defaultModelLabel !== undefined ? "" : undefined)}
                    onValueChange={onPickModel}
                    className="flex flex-col gap-0.5"
                  >
                    {defaultModelLabel !== undefined && (
                      <DropdownMenuRadioItem
                        value=""
                        disabled={disabled}
                        className="whitespace-normal rounded-lg px-2 py-1.5 text-body data-[state=checked]:bg-selected data-[state=checked]:font-medium"
                      >
                        {defaultModelLabel}
                      </DropdownMenuRadioItem>
                    )}
                    {mainModels.map(renderModel)}
                    {restModels.length > 0 && (
                      <DropdownMenuItem
                        aria-expanded={allVersions}
                        data-testid={`${testIdPrefix}-versions`}
                        onSelect={(event) => { event.preventDefault(); setAllVersions((shown) => !shown); }}
                        className="rounded-lg text-support text-muted-foreground"
                      >
                        <ChevronDown aria-hidden className={cn("size-3.5! transition-transform", allVersions && "rotate-180")} />
                        {allVersions ? "Fewer versions" : `Other versions (${restModels.length})`}
                      </DropdownMenuItem>
                    )}
                    {allVersions && restModels.map(renderModel)}
                  </DropdownMenuRadioGroup>
                )}
              </div>
            </div>

            {showEffortSection && (
              <div data-picker-section="effort" data-testid={`${testIdPrefix}-effort`} className="mx-1 mt-1 border-t border-hairline pt-2">
                <div className="flex items-center justify-between gap-2 px-1.5 pb-1.5 text-support text-faint">
                  <span>Effort</span>
                  {cycleEffortHint && <span className="font-mono" title={`Cycle effort (${cycleEffortHint})`} data-testid="model-picker-cycle-effort-hint">{cycleEffortHint}</span>}
                </div>
                {/* One track, from the least to the most: the marked end of the menu's radio items has no room here. */}
                <DropdownMenuRadioGroup
                  aria-label={effortGroupLabel ?? "Effort"}
                  value={current.effort ?? (allowDefaultEffort ? "" : defaultEffort ?? "")}
                  onValueChange={(v) => onPickEffort(v === "" ? null : v)}
                  className="flex flex-wrap rounded-[10px] bg-(--control) p-0.5"
                >
                  {allowDefaultEffort && <DropdownMenuRadioItem value="" disabled={disabled} className={EFFORT_ITEM}>{defaultEffortLabel ?? "Default"}</DropdownMenuRadioItem>}
                  {efforts.map((e) => (
                    <DropdownMenuRadioItem key={e} value={e} disabled={disabled} aria-busy={e === requestedEffort || undefined} title={e === requestedEffort ? "Switching…" : undefined} className={cn(EFFORT_ITEM, e === requestedEffort && "tx-breathe")}>
                      {EFFORT_LABEL[e] ?? e}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </div>
            )}

            {showFastSection && onToggleFast && (
              <div data-picker-section="fast" className="mt-1">
                <FastModeMenuRow
                  compact
                  showDivider={false}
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
          </div>

          {(workspaceConnecting || workspaceError) && (
            <div
              data-testid={`${testIdPrefix}-workspace-status`}
              className="mt-1 flex items-center justify-between gap-2 border-t border-hairline px-2 pt-1.5 pb-0.5 text-support text-muted-foreground"
            >
              <span className="min-w-0 truncate">Connecting to the workspace…</span>
              {onRetryWorkspace && (
                <button
                  type="button"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onRetryWorkspace();
                  }}
                  className="shrink-0 font-medium text-foreground underline underline-offset-2 outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {context === "new" && accountSection && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-picker-section="account" data-testid={`${testIdPrefix}-account`}>
                  <span className="flex-1">Account</span>
                  <span className="ml-auto max-w-[10rem] truncate pl-3 text-support text-faint">{accountSection.label}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[14rem]">
                  {accountSection.content}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          )}
        </>
      )}
    </>
  );
}
