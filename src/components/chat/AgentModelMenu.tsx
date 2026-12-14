import { Fragment, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown, ChevronRight, ExternalLink, Gripper, Pencil, Plus, Star, Zap } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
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
import { AccountRadioItems } from "@/components/session/AccountRadioItems";
import type { AgentAccount } from "@/lib/agentAccounts";
import type { ModelInfo } from "@/lib/api";
import { cn } from "@/lib/cn";
import { moveFavourite } from "@/lib/favouriteModels";
import { useShortcutKeycaps } from "@/lib/hotkeys";
import { EFFORT_LABEL, modelGroups } from "@/lib/models";
import { openSettingRow } from "@/lib/settingsLinks";
import type { UnifiedModelChoice } from "@/lib/unifiedModels";
import { filterModels, ModelSearchInput } from "./ModelPickerSearch";
import type { AgentModelPicker, FavouriteRow } from "./useAgentModelPicker";

export interface AgentOption {
  id: string;
  name: string;
  /** "current", "not installed", "sign in required"… */
  hint?: string | null;
  disabled?: boolean;
  /** Listed under "More agents". */
  more?: boolean;
  onSelect: () => void;
}

export interface AgentModelMenuProps {
  picker: AgentModelPicker;
  /** Prefix of the rows' test ids: each place keeps its own. */
  testIdPrefix?: string;
  /** Why nothing here can be changed now (a CLI started by hand…). */
  lock?: string | null;
  searchRef?: RefObject<HTMLInputElement | null>;
  searchHint?: string;
  agent: { name: string; options: AgentOption[]; moreHint?: string };
  account?: { label: string; accounts: AgentAccount[]; value: string; onSelect: (id: string) => void } | null;
  model?: {
    label: string;
    error?: boolean;
    models: readonly ModelInfo[];
    value: string;
    onSelect: (id: string) => void;
    note?: (m: ModelInfo) => string | null;
    disabled?: (m: ModelInfo) => boolean;
    /** Shown beside the Model row instead of a list: no models, loading, sign in… */
    empty?: ReactNode;
    /** A first choice for "no model named" (value ""): the agent's default, the author's, by kind… */
    defaultLabel?: string;
    /** The model list's accessible name. */
    groupLabel?: string;
  } | null;
  effort?: {
    label: string;
    options: readonly string[];
    value: string;
    allowDefault?: boolean;
    /** The "Default" choice's own text, when a place says what it comes to. */
    defaultLabel?: string;
    /** The effort list's accessible name. */
    groupLabel?: string;
    onSelect: (value: string) => void;
    note?: (effort: string) => string | null;
    footer?: ReactNode;
  } | null;
  /** The Fast row (Claude), as each place reads and sets it. */
  fast?: ReactNode;
  /** Rows a place adds after Fast, such as a default permission mode. */
  extra?: ReactNode;
}

const STAR_CLASS =
  "inline-flex size-6 shrink-0 items-center justify-center rounded px-0 py-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40";

/**
 * A model row's ★: a button beside the row, not a menu item, so the arrow keys
 * move model to model. The keyboard stars the focused row with F (`starKeys`).
 */
function StarButton({ picker, provider, model, label, disabled }: { picker: AgentModelPicker; provider: string; model: string; label: string; disabled?: boolean }) {
  const starred = picker.isStarred(provider, model);
  return (
    <button
      type="button"
      tabIndex={-1}
      disabled={disabled}
      aria-pressed={starred}
      aria-label={starred ? `Unstar ${label}` : `Star ${label}`}
      title={starred ? `Unstar ${label} (F)` : `Star ${label} (F)`}
      data-testid={`favorite-toggle-${provider}-${model}`}
      onClick={() => picker.toggleStar(provider, model)}
      className={cn(STAR_CLASS, "outline-none transition-colors hover:bg-veil disabled:pointer-events-none disabled:opacity-50", starred ? "text-warning" : "text-faint hover:text-muted-foreground")}
    >
      <Star aria-hidden className={cn("size-3", starred && "fill-current")} />
    </button>
  );
}

/** What a starrable model row adds: F stars or unstars it, and its tooltip says so. */
function starKeys(picker: AgentModelPicker, provider: string, model: string, label: string, disabled?: boolean) {
  const starred = picker.isStarred(provider, model);
  return {
    "aria-keyshortcuts": "F",
    title: `${label} · F to ${starred ? "unstar" : "star"}`,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (disabled || event.key.toLowerCase() !== "f" || event.metaKey || event.ctrlKey || event.altKey) return;
      // Handled here, so the menu's type-to-find does not move the focus.
      event.preventDefault();
      picker.toggleStar(provider, model);
    },
  };
}

/** "Opens a new tab": another agent's model in a running chat (P6). */
function NewTabMark({ testId }: { testId?: string }) {
  return (
    <span className="inline-flex shrink-0 items-center text-faint" title="Runs in another agent: opens a choice" data-testid={testId}>
      <ExternalLink aria-hidden className="size-3" />
      <span className="sr-only">opens in another agent</span>
    </span>
  );
}

function ProviderRow({ picker, choice, current, disabled, testPrefix = "unified-model" }: { picker: AgentModelPicker; choice: UnifiedModelChoice; current: boolean; disabled?: boolean; testPrefix?: string }) {
  const provider = choice.provider.trim().toLowerCase();
  return (
    <div className="flex items-center gap-0.5 pr-1">
      <DropdownMenuItem
        disabled={disabled}
        data-testid={`${testPrefix}-${choice.provider}-${choice.model}`}
        onSelect={() => picker.pickChoice(choice)}
        {...starKeys(picker, choice.provider, choice.model, choice.label, disabled)}
        className={cn("min-w-0 flex-1 gap-2", current && "bg-veil-strong")}
      >
        <AgentMark id={provider} decorative brand className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">{choice.label}</span>
        {picker.opensChoice(provider) && <NewTabMark />}
      </DropdownMenuItem>
      <StarButton picker={picker} provider={choice.provider} model={choice.model} label={choice.label} disabled={disabled} />
    </div>
  );
}

/**
 * The one Favourites list (P7): a heading with small + (pin what is selected
 * now) and ✎ (edit in Settings) buttons, then one line per favourite with the
 * provider's logo, model, effort, Fast and its Alt+1–5 shortcut. Rows drag to
 * reorder, which moves their shortcut.
 */
export function FavouritesSection({ picker, disabled = false, onApplied }: { picker: AgentModelPicker; disabled?: boolean; onApplied?: () => void }) {
  const keysOf = useShortcutKeycaps();
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const rows = picker.favourites;

  const row = ({ fav, index, label, otherAgent, current, shortcut, unavailable }: FavouriteRow) => {
    const effortLabel = fav.effort ? (EFFORT_LABEL[fav.effort] ?? fav.effort) : null;
    const keys = shortcut ? keysOf(shortcut) : [];
    const opensChoice = otherAgent && picker.sections.otherAgentOpensTab;
    return (
      <DropdownMenuItem
        key={`${index}:${fav.provider}:${fav.model}:${fav.effort ?? ""}`}
        disabled={disabled || unavailable}
        draggable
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
          if (Number.isInteger(from) && from !== index) moveFavourite(from, index);
          setDragFrom(null);
          setDragOver(null);
        }}
        onDragEnd={() => {
          setDragFrom(null);
          setDragOver(null);
        }}
        onSelect={() => {
          picker.pick(fav);
          onApplied?.();
        }}
        aria-current={current || undefined}
        title={
          unavailable
            ? `${label} runs in ${agentName(fav.provider)}, which cannot be chosen here`
            : opensChoice ? `${label} runs in ${agentName(fav.provider)}: choose to continue this chat there or open a new tab` : undefined
        }
        data-testid={`favourite-row-${index}`}
        className={cn("group gap-2", current && "bg-veil-strong", dragOver === index && dragFrom !== index && "ring-1 ring-inset ring-accent")}
      >
        <Gripper aria-hidden className="-ml-1 size-3 shrink-0 cursor-grab text-faint opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
        <AgentMark id={fav.provider} decorative brand className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          <span className="text-foreground">{label}</span>
          {effortLabel && <span className="ml-1.5 text-muted-foreground">{effortLabel}</span>}
        </span>
        {fav.fast && <Zap aria-label="Fast" className="size-3 shrink-0 text-warning" />}
        {opensChoice && <NewTabMark testId={`favourite-new-tab-${index}`} />}
        {keys.length > 0 && <MenuShortcut keys={keys} />}
      </DropdownMenuItem>
    );
  };

  return (
    <div data-testid="favourites-section">
      <div className="flex items-center gap-0.5 pr-1">
        <DropdownMenuLabel className="flex-1">Favourites</DropdownMenuLabel>
        <DropdownMenuItem
          disabled={disabled || !picker.canAddCurrent}
          aria-label="Add the current model to Favourites"
          title="Add the current model to Favourites"
          data-testid="favourites-add"
          onSelect={(event) => {
            event.preventDefault();
            picker.addCurrent();
          }}
          className={cn(STAR_CLASS, "text-muted-foreground")}
        >
          <Plus aria-hidden className="size-3.5" />
        </DropdownMenuItem>
        <DropdownMenuItem
          aria-label="Edit Favourites"
          title="Edit Favourites"
          data-testid="favourites-edit"
          onSelect={() => openSettingRow("defaultModels.slots")}
          className={cn(STAR_CLASS, "text-muted-foreground")}
        >
          <Pencil aria-hidden className="size-3" />
        </DropdownMenuItem>
      </div>
      {rows.length === 0 ? (
        <p className="px-2 pb-1.5 text-xs text-faint" data-testid="favourites-empty">
          Star a model to pin it here
        </p>
      ) : (
        <div className="max-h-48 overflow-y-auto overscroll-contain scrollbar-thin">{rows.map(row)}</div>
      )}
    </div>
  );
}

/**
 * One menu body for every Agent / Model / Effort picker (P8), with the same
 * sections in the same order: Search, Favourites, Agent, Account, Model,
 * Effort, Fast, All providers. `picker.context` hides what does not belong in
 * a place (see `pickerSections`); each place keeps its own trigger.
 */
export function AgentModelMenu({ picker, testIdPrefix = "model-picker", lock = null, searchRef, searchHint, agent, account, model, effort, fast, extra }: AgentModelMenuProps) {
  const [allOpen, setAllOpen] = useState(false);
  const locked = !!lock;
  const query = picker.query.trim();
  const ownMatches = model ? filterModels(model.models, picker.query) : [];
  const otherMatches = picker.otherProviders;
  const currentProvider = (choice: UnifiedModelChoice) =>
    choice.provider.trim().toLowerCase() === picker.agentId && choice.model === model?.value;
  const installed = agent.options.filter((option) => !option.more);
  const more = agent.options.filter((option) => option.more);
  const agentItem = (option: AgentOption) => (
    <DropdownMenuItem key={option.id} disabled={option.disabled} onSelect={option.onSelect} data-testid={`${testIdPrefix}-agent-${option.id}`}>
      <AgentMark id={option.id} decorative brand />
      <span>{option.name}</span>
      {option.hint ? <span className="ml-auto pl-3 text-2xs text-faint">{option.hint}</span> : null}
    </DropdownMenuItem>
  );

  return (
    <>
      <ModelSearchInput value={picker.query} onChange={picker.setQuery} inputRef={searchRef} shortcutHint={searchHint} />
      {query ? (
        ownMatches.length === 0 && otherMatches.length === 0 ? (
          <div className="px-2.5 py-3 text-xs text-muted-foreground" data-testid="model-picker-no-match">
            No models match “{query}”
          </div>
        ) : (
          <div className="py-1">
            {model && ownMatches.length > 0 && (
              <DropdownMenuRadioGroup value={model.value} onValueChange={model.onSelect}>
                {ownMatches.map((m) => {
                  const note = model.note?.(m) ?? null;
                  return (
                    <div key={m.id} className="flex items-center gap-0.5 pr-1">
                      <DropdownMenuRadioItem value={m.id} data-testid={`unified-model-${picker.agentId}-${m.id}`} disabled={locked || model.disabled?.(m)} {...starKeys(picker, picker.agentId, m.id, m.label, locked)} className="min-w-0 flex-1">
                        <AgentMark id={picker.agentId} decorative brand className="size-3.5 shrink-0" />
                        <span className="min-w-0 truncate">{m.label}</span>
                        {note ? <span className="ml-1.5 text-faint">{note}</span> : null}
                      </DropdownMenuRadioItem>
                      <StarButton picker={picker} provider={picker.agentId} model={m.id} label={m.label} disabled={locked} />
                    </div>
                  );
                })}
              </DropdownMenuRadioGroup>
            )}
            {otherMatches.length > 0 && (
              <div data-testid="model-picker-all-providers" className={cn(ownMatches.length > 0 && "mt-1 border-t border-hairline pt-1")}>
                <DropdownMenuLabel>All providers</DropdownMenuLabel>
                {otherMatches.map((choice) => (
                  <ProviderRow key={`${choice.provider}::${choice.model}`} picker={picker} choice={choice} current={false} disabled={locked} />
                ))}
              </div>
            )}
          </div>
        )
      ) : (
        <>
          {picker.sections.favourites && (
            <>
              <FavouritesSection picker={picker} disabled={locked} />
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid={`${testIdPrefix}-agent`}>
              <span className="flex-1">Agent</span>
              <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{agent.name}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-[14rem]">
              {installed.length === 0 || more.length === 0 ? (
                agent.options.map(agentItem)
              ) : (
                <>
                  {installed.map(agentItem)}
                  <DropdownMenuSeparator />
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger data-testid={`${testIdPrefix}-more`}>
                      <span className="flex-1 text-muted-foreground">More agents</span>
                      <span className="ml-auto pl-3 text-2xs text-faint">{agent.moreHint ?? `${more.length} not installed`}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="min-w-[14rem]">{more.map(agentItem)}</DropdownMenuSubContent>
                  </DropdownMenuSub>
                </>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {picker.sections.account && account && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`${testIdPrefix}-account`}>
                <span className="flex-1">Account</span>
                <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{account.label}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[14rem]">
                <AccountRadioItems accounts={account.accounts} value={account.value} onValueChange={account.onSelect} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {model && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`${testIdPrefix}-model`} disabled={locked}>
                <span className="flex-1">Model</span>
                <span
                  className={cn("ml-auto max-w-[10rem] truncate pl-3 text-xs", model.error ? "text-destructive" : "text-faint")}
                  data-testid={`${testIdPrefix}-model-value`}
                >
                  {model.label}
                </span>
              </DropdownMenuSubTrigger>
              {model.empty ? (
                <DropdownMenuSubContent className="w-80 p-0">{model.empty}</DropdownMenuSubContent>
              ) : (
                <DropdownMenuSubContent className="min-w-[14rem]">
                  <DropdownMenuRadioGroup aria-label={model.groupLabel} value={model.value} onValueChange={model.onSelect}>
                    {model.defaultLabel !== undefined && (
                      <DropdownMenuRadioItem value="" disabled={locked} className="whitespace-normal">
                        {model.defaultLabel}
                      </DropdownMenuRadioItem>
                    )}
                    {modelGroups([...model.models]).map((group) => (
                      <Fragment key={group.title ?? "models"}>
                        {group.title ? <DropdownMenuLabel className="pt-2">{group.title}</DropdownMenuLabel> : null}
                        {group.models.map((m) => {
                          const note = model.note?.(m) ?? null;
                          return (
                            <div key={m.id} className="flex items-center gap-0.5 pr-1">
                              <DropdownMenuRadioItem value={m.id} disabled={locked || model.disabled?.(m)} {...(picker.sections.favourites ? starKeys(picker, picker.agentId, m.id, m.label, locked) : {})} className="min-w-0 flex-1 whitespace-normal">
                                {m.label}
                                {note ? <span className="ml-1.5 text-faint">{note}</span> : null}
                              </DropdownMenuRadioItem>
                              {picker.sections.favourites && <StarButton picker={picker} provider={picker.agentId} model={m.id} label={m.label} disabled={locked} />}
                            </div>
                          );
                        })}
                      </Fragment>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              )}
            </DropdownMenuSub>
          )}
          {effort && (effort.options.length > 0 || effort.allowDefault) && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`${testIdPrefix}-effort`} disabled={locked}>
                <span className="flex-1">Effort</span>
                <span className="ml-auto max-w-[10rem] truncate pl-3 text-xs text-faint">{effort.label}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[12rem]">
                <DropdownMenuRadioGroup aria-label={effort.groupLabel} value={effort.value} onValueChange={effort.onSelect}>
                  {effort.allowDefault && <DropdownMenuRadioItem value="">{effort.defaultLabel ?? "Default"}</DropdownMenuRadioItem>}
                  {effort.options.map((e) => {
                    const note = effort.note?.(e) ?? null;
                    return (
                      <DropdownMenuRadioItem key={e} value={e}>
                        {EFFORT_LABEL[e] ?? e}
                        {note ? <span className="ml-1.5 text-faint">{note}</span> : null}
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuRadioGroup>
                {effort.footer}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {fast}
          {extra}
          {picker.otherProviders.length > 0 || picker.allProviders.length > (model?.models.length ?? 0) ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                aria-expanded={allOpen}
                data-testid="model-picker-all-providers-toggle"
                onSelect={(event) => {
                  event.preventDefault();
                  setAllOpen((open) => !open);
                }}
                className="gap-1.5 text-muted-foreground"
              >
                {allOpen ? <ChevronDown aria-hidden className="size-3 shrink-0" /> : <ChevronRight aria-hidden className="size-3 shrink-0" />}
                <span className="flex-1">All providers</span>
                <span className="text-2xs tabular-nums text-faint">{picker.allProviders.length}</span>
              </DropdownMenuItem>
              {allOpen && (
                <div data-testid="model-picker-all-providers" className="max-h-48 overflow-y-auto overscroll-contain scrollbar-thin">
                  {picker.allProviders.map((choice) => (
                    <ProviderRow key={`${choice.provider}::${choice.model}`} picker={picker} choice={choice} current={currentProvider(choice)} disabled={locked} />
                  ))}
                </div>
              )}
            </>
          ) : null}
        </>
      )}
    </>
  );
}
