/**
 * Unified provider-agnostic model picker with favorites and 5-slot keyboard loadouts (`1..5`) (PRO-611).
 */
import { useMemo, useState, type KeyboardEvent } from "react";
import { Bookmark, Check, Keyboard, Plus, Search, Star, X } from "@/icons";
import { cn } from "@/lib/cn";
import { EFFORT_LABEL, prettyModelId } from "@/lib/models";
import {
  clearModelLoadoutSlot,
  filterUnifiedModels,
  findLoadoutSlotFor,
  formatLoadoutSummary,
  isFavoriteModel,
  LOADOUT_SLOT_INDICES,
  parseLoadoutHotkey,
  providerDisplayName,
  setModelLoadoutSlot,
  toggleFavoriteModel,
  useFavoriteModels,
  useModelLoadoutSlots,
  type LoadoutSlotIndex,
  type ModelLoadoutSlot,
  type UnifiedModelChoice,
} from "@/lib/modelLoadouts";

export interface ModelLoadoutsPickerProps {
  /** Currently active provider (e.g. "claude", "codex", "opencode", "gemini"). */
  currentProvider: string;
  /** Currently active model id. */
  currentModel: string;
  /** Currently active reasoning effort, if any. */
  currentEffort?: string | null;
  /** Human-readable label for the current model. */
  currentLabel?: string;
  /** Optional unified catalog across one or more providers for search & starring. */
  models?: readonly UnifiedModelChoice[];
  disabled?: boolean;
  /** Called when a user applies a 1..5 loadout slot. */
  onApplySlot: (slot: ModelLoadoutSlot, slotNumber: LoadoutSlotIndex) => void;
  /** Called when a user selects a model from the unified list/favorites. */
  onSelectModel?: (choice: UnifiedModelChoice) => void;
  /** Compact mode for embedding inside menus/popovers without full catalog search. */
  compact?: boolean;
  className?: string;
}

/**
 * Interactive 5-Slot Keyboard Loadouts (`Slot 1`–`Slot 5`) + provider-agnostic
 * favorites & unified model picker. Pressing `1`–`5` while focused (and not typing
 * in the search field) immediately applies the corresponding slot.
 */
export function ModelLoadoutsPicker({
  currentProvider,
  currentModel,
  currentEffort = null,
  currentLabel,
  models = [],
  disabled = false,
  onApplySlot,
  onSelectModel,
  compact = false,
  className,
}: ModelLoadoutsPickerProps) {
  const slots = useModelLoadoutSlots();
  const favorites = useFavoriteModels();
  const [query, setQuery] = useState("");

  const activeSlotNumber = findLoadoutSlotFor(currentProvider, currentModel, currentEffort);
  const filledSlotIndices = LOADOUT_SLOT_INDICES.filter((idx) => slots[idx - 1] !== null);
  const emptySlotIndices = LOADOUT_SLOT_INDICES.filter((idx) => slots[idx - 1] === null);

  const currentAsSlot: ModelLoadoutSlot | null =
    currentProvider && currentModel
      ? {
          provider: currentProvider.toLowerCase(),
          model: currentModel,
          effort: currentEffort ?? null,
          label: currentLabel?.trim() || prettyModelId(currentModel),
        }
      : null;

  const filteredModels = useMemo(
    () => filterUnifiedModels(models, query, favorites),
    [models, query, favorites],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const target = event.target as HTMLElement | null;
    const isTypingInInput =
      target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable;
    if (isTypingInInput && query.trim().length > 0) return;

    const slotNumber =
      parseLoadoutHotkey(event.nativeEvent, "chord") ??
      (!isTypingInInput ? parseLoadoutHotkey(event.nativeEvent, "bare") : null);
    if (!slotNumber) return;

    const slot = slots[slotNumber - 1];
    if (!slot) return;
    event.preventDefault();
    onApplySlot(slot, slotNumber);
  };

  return (
    <div
      data-testid="model-loadouts-picker"
      onKeyDown={handleKeyDown}
      tabIndex={-1}
      className={cn("flex flex-col gap-2 outline-none", className)}
    >
      {/* 5-Slot Keyboard Quick Slots (1..5) */}
      <div className="space-y-1.5" role="region" aria-label="Model quick slots 1 to 5">
        <div className="space-y-0.5 px-1">
          <div className="flex items-center justify-between text-2xs font-medium text-muted-foreground">
            <span className="inline-flex items-center gap-1 text-foreground">
              <Keyboard aria-hidden className="size-3 text-muted-foreground" />
              Quick Slots (1–5)
            </span>
            <span className="font-mono text-2xs text-faint">Alt+1–5</span>
          </div>
          <p className="text-2xs text-muted-foreground">
            Bind provider + model + effort presets to Alt+1–5.
          </p>
        </div>

        {filledSlotIndices.length > 0 && (
          <div className="flex flex-col gap-0.5">
            {filledSlotIndices.map((slotNumber) => {
              const slot = slots[slotNumber - 1]!;
              const isActive = activeSlotNumber === slotNumber;
              return (
                <div
                  key={slotNumber}
                  data-testid={`loadout-slot-${slotNumber}`}
                  data-active={isActive ? "true" : "false"}
                  className={cn(
                    "group flex items-center gap-1.5 rounded-control px-1.5 py-1 text-xs transition-colors",
                    isActive
                      ? "bg-accent/12 text-foreground ring-1 ring-inset ring-accent/30"
                      : "hover:bg-surface-hover",
                  )}
                >
                  <kbd
                    aria-hidden
                    className={cn(
                      "inline-flex size-4.5 shrink-0 items-center justify-center rounded border font-mono text-2xs font-medium",
                      isActive
                        ? "border-accent/40 bg-accent/15 text-accent"
                        : "border-border-control bg-surface-subtle text-muted-foreground",
                    )}
                  >
                    {slotNumber}
                  </kbd>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onApplySlot(slot, slotNumber)}
                    data-testid={`loadout-slot-apply-${slotNumber}`}
                    title={`Apply Slot ${slotNumber}: ${formatLoadoutSummary(slot)}`}
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-50"
                  >
                    <span className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 py-px text-2xs font-medium text-muted-foreground">
                      {providerDisplayName(slot.provider)}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {slot.label}
                    </span>
                    {slot.effort && (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {EFFORT_LABEL[slot.effort] ?? slot.effort}
                      </span>
                    )}
                    {isActive && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={`Clear slot ${slotNumber}`}
                    data-testid={`loadout-slot-clear-${slotNumber}`}
                    onClick={() => clearModelLoadoutSlot(slotNumber)}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded text-faint opacity-70 transition-opacity outline-none hover:bg-veil-strong hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-40"
                  >
                    <X aria-hidden className="size-2.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {emptySlotIndices.length > 0 && (
          <div
            data-testid="loadout-empty-slots-bar"
            className="flex flex-wrap items-center justify-between gap-1.5 rounded-control border border-border-subtle bg-surface-subtle/40 px-2 py-1.5"
          >
            <span className="min-w-0 truncate text-2xs text-muted-foreground">
              {currentAsSlot ? `Save ${currentAsSlot.label} to:` : "Empty slots:"}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {emptySlotIndices.map((slotNumber) => (
                <div
                  key={slotNumber}
                  data-testid={`loadout-slot-${slotNumber}`}
                  data-active="false"
                  className="inline-flex"
                >
                  <button
                    type="button"
                    disabled={disabled || !currentAsSlot}
                    data-testid={`loadout-slot-assign-${slotNumber}`}
                    aria-label={
                      currentAsSlot
                        ? `Save ${currentAsSlot.label} to Slot ${slotNumber}`
                        : `Slot ${slotNumber} empty`
                    }
                    title={
                      currentAsSlot
                        ? `Save ${currentAsSlot.label} to Slot ${slotNumber}`
                        : `Slot ${slotNumber} empty`
                    }
                    onClick={() => {
                      if (currentAsSlot) setModelLoadoutSlot(slotNumber, currentAsSlot);
                    }}
                    className="inline-flex h-6 min-w-7 items-center justify-center gap-0.5 rounded-md border border-border-control bg-background/70 px-1.5 font-mono text-2xs font-medium text-muted-foreground transition-colors outline-none hover:border-foreground/25 hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-45"
                  >
                    <Plus aria-hidden className="size-2.5 shrink-0" />
                    <span>{slotNumber}</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Unified Provider-Agnostic Model List & Favorites */}
      {!compact && (models.length > 0 || favorites.length > 0) && (
        <div className="space-y-1.5 border-t border-border-subtle pt-2">
          {models.length > 0 && (
            <div className="relative">
              <Search
                aria-hidden
                className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-faint"
              />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search models across providers…"
                aria-label="Search unified models"
                data-testid="loadout-picker-search"
                className="w-full rounded-control border border-border-control bg-surface-subtle/60 py-1 pl-6.5 pr-2 text-xs text-foreground placeholder:text-faint outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/30"
              />
            </div>
          )}

          {favorites.length > 0 && !query.trim() && models.length === 0 && (
            <div className="space-y-0.5" data-testid="loadout-favorites-section">
              <div className="flex items-center gap-1 px-1 text-2xs font-medium text-muted-foreground">
                <Bookmark aria-hidden className="size-3" />
                <span>Favorites</span>
              </div>
              {favorites.map((fav) => (
                <div
                  key={`${fav.provider}::${fav.model}`}
                  className="flex items-center gap-1.5 rounded-control px-1.5 py-1 text-xs transition-colors hover:bg-surface-hover"
                >
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      onSelectModel?.({
                        provider: fav.provider,
                        model: fav.model,
                        label: fav.label ?? prettyModelId(fav.model),
                      })
                    }
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <span className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 py-px text-2xs text-muted-foreground">
                      {providerDisplayName(fav.provider)}
                    </span>
                    <span className="truncate text-foreground">{fav.label ?? prettyModelId(fav.model)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${fav.label ?? fav.model} from favorites`}
                    data-testid={`favorite-toggle-${fav.provider}-${fav.model}`}
                    onClick={() => toggleFavoriteModel(fav)}
                    className="inline-flex size-5 items-center justify-center rounded text-warning transition-colors outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                  >
                    <Star aria-hidden className="size-3 fill-current" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {models.length > 0 && (
            <div className="max-h-48 space-y-0.5 overflow-y-auto overscroll-contain scrollbar-thin" data-testid="loadout-unified-list">
              {filteredModels.length === 0 ? (
                <div className="px-2 py-2 text-xs text-muted-foreground" data-testid="loadout-no-match">
                  No models match “{query.trim()}”
                </div>
              ) : (
                filteredModels.map((choice) => {
                  const starred = isFavoriteModel(choice.provider, choice.model);
                  const isCurrent =
                    choice.provider.toLowerCase() === currentProvider.toLowerCase() &&
                    choice.model === currentModel;
                  return (
                    <div
                      key={`${choice.provider}::${choice.model}`}
                      data-testid={`unified-model-${choice.provider}-${choice.model}`}
                      className={cn(
                        "flex items-center gap-1.5 rounded-control px-1.5 py-1 text-xs transition-colors",
                        isCurrent ? "bg-veil-strong text-foreground" : "hover:bg-surface-hover",
                      )}
                    >
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => onSelectModel?.(choice)}
                        className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40"
                      >
                        <span className="shrink-0 rounded border border-border-subtle bg-surface-subtle px-1 py-px text-2xs text-muted-foreground">
                          {providerDisplayName(choice.provider)}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                          {choice.label}
                        </span>
                        {isCurrent && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
                      </button>
                      <button
                        type="button"
                        disabled={disabled}
                        aria-pressed={starred}
                        aria-label={starred ? `Unstar ${choice.label}` : `Star ${choice.label}`}
                        data-testid={`favorite-toggle-${choice.provider}-${choice.model}`}
                        onClick={() =>
                          toggleFavoriteModel({
                            provider: choice.provider,
                            model: choice.model,
                            label: choice.label,
                          })
                        }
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
          )}
        </div>
      )}
    </div>
  );
}
