import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, RotateCw, Search, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogScrollArea,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ModelInfo } from "@/lib/api";
import { cn } from "@/lib/cn";
import { EFFORT_LABEL, modelNote, refreshModels, useModels } from "@/lib/models";
import { useSessionStore } from "@/lib/sessions";

export interface ModelSelectionValue {
  agent: string | null;
  model: string | null;
  effort: string | null;
}

export interface ModelSelectionDialogProps {
  value: ModelSelectionValue;
  onChange: (next: ModelSelectionValue) => void;
  label: string;
  placeholder?: string;
  inheritLabel?: string;
  allowInherit?: boolean;
  allowCustomModel?: boolean;
  disabled?: boolean;
  compact?: boolean;
  title?: string;
  description?: string;
  testId?: string;
}

export const MODEL_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export const MODEL_EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export function formatModelEffortLabel(effort: string | null | undefined): string {
  if (!effort) return "Default";
  const key = effort.trim().toLowerCase();
  return MODEL_EFFORT_LABELS[key] ?? EFFORT_LABEL[key] ?? effort;
}

interface ProviderOption {
  id: string;
  name: string;
  available: boolean;
  modelCount: number;
}

function normalizeId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

function inferAgentForModel(modelId: string | null, catalog: readonly ModelInfo[]): string | null {
  if (!modelId) return null;
  const match = catalog.find((m) => m.id === modelId);
  return match ? match.harness.toLowerCase() : null;
}

function resolveCatalogModel(
  agent: string | null,
  modelId: string | null,
  catalog: readonly ModelInfo[],
): ModelInfo | undefined {
  if (!modelId) return undefined;
  if (agent) {
    return catalog.find((m) => m.harness.toLowerCase() === agent && m.id === modelId);
  }
  return catalog.find((m) => m.id === modelId);
}

export function ModelSelectionDialog({
  value,
  onChange,
  label,
  placeholder,
  inheritLabel = "Inherit",
  allowInherit = true,
  allowCustomModel = true,
  disabled = false,
  compact = false,
  title,
  description,
  testId,
}: ModelSelectionDialogProps) {
  const catalog = useModels();
  const sessionStore = useSessionStore();
  const harnesses = sessionStore?.harnesses ?? [];

  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [draftAgent, setDraftAgent] = useState<string | null>(null);
  const [draftModel, setDraftModel] = useState<string | null>(null);
  const [draftEffort, setDraftEffort] = useState<string | null>(null);
  const [customModelDraft, setCustomModelDraft] = useState("");

  const providers = useMemo<ProviderOption[]>(() => {
    const counts = new Map<string, number>();
    for (const model of catalog) {
      const hid = model.harness.toLowerCase();
      counts.set(hid, (counts.get(hid) ?? 0) + 1);
    }

    const byId = new Map<string, ProviderOption>();
    for (const h of harnesses) {
      const id = h.id.toLowerCase();
      byId.set(id, {
        id,
        name: h.name || agentName(id),
        available: h.available,
        modelCount: counts.get(id) ?? 0,
      });
    }
    for (const [id, count] of counts.entries()) {
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name: agentName(id),
          available: true,
          modelCount: count,
        });
      }
    }

    const extraAgents = [normalizeId(value.agent), normalizeId(draftAgent)].filter(
      (id): id is string => Boolean(id),
    );
    for (const id of extraAgents) {
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          name: agentName(id),
          available: (counts.get(id) ?? 0) > 0,
          modelCount: counts.get(id) ?? 0,
        });
      }
    }

    return Array.from(byId.values());
  }, [catalog, harnesses, value.agent, draftAgent]);

  // Trigger display resolution
  const valueAgent = normalizeId(value.agent) ?? inferAgentForModel(value.model, catalog);
  const valueModelInfo = resolveCatalogModel(valueAgent, value.model, catalog);
  const hasValue = Boolean(value.agent || value.model || value.effort);

  const providerDisplayName = valueAgent
    ? providers.find((p) => p.id === valueAgent)?.name ?? agentName(valueAgent)
    : null;
  const modelDisplayName = valueModelInfo?.label ?? value.model ?? null;
  const effortDisplayName = value.effort ? formatModelEffortLabel(value.effort) : null;

  const triggerParts = [providerDisplayName, modelDisplayName, effortDisplayName].filter(
    (part): part is string => Boolean(part),
  );
  const unsetText = placeholder ?? inheritLabel;
  const triggerText = triggerParts.length > 0 ? triggerParts.join(" · ") : unsetText;

  // Hydrate draft state whenever the dialog opens.
  useEffect(() => {
    if (!open) return;
    let active = true;
    const initialAgent =
      normalizeId(value.agent) ??
      inferAgentForModel(value.model, catalog) ??
      providers.find((p) => p.modelCount > 0)?.id ??
      providers.find((p) => p.available)?.id ??
      providers[0]?.id ??
      null;
    const initialModel = value.model?.trim() || null;
    const matched = resolveCatalogModel(initialAgent, initialModel, catalog);
    setDraftAgent(initialAgent);
    setDraftModel(initialModel);
    setDraftEffort(value.effort?.trim() || null);
    setCustomModelDraft(initialModel && !matched ? initialModel : "");
    setSearchQuery("");

    setRefreshing(true);
    let refreshResult: Promise<void> | undefined;
    try {
      refreshResult = refreshModels();
    } catch {
      refreshResult = undefined;
    }
    void Promise.resolve(refreshResult)
      .catch(() => undefined)
      .finally(() => {
        if (active) setRefreshing(false);
      });
    return () => {
      active = false;
    };
    // Initialize draft on dialog open only so live catalog refreshes don't clobber user edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const providerModels = useMemo(() => {
    if (!draftAgent) return catalog;
    return catalog.filter((m) => m.harness.toLowerCase() === draftAgent);
  }, [catalog, draftAgent]);

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return providerModels;
    return providerModels.filter((m) => {
      const hay = [m.label, m.id, m.description ?? "", m.resolved ?? ""].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }, [providerModels, searchQuery]);

  const selectedCatalogModel = useMemo(
    () => resolveCatalogModel(draftAgent, draftModel, catalog),
    [catalog, draftAgent, draftModel],
  );

  const effortOptions = useMemo(() => {
    const base: Array<{ value: string | null; label: string }> = [{ value: null, label: "Default" }];
    let supported: string[];
    if (selectedCatalogModel) {
      const raw = selectedCatalogModel.efforts ?? [];
      const canonical = MODEL_EFFORT_LEVELS.filter((lvl) => raw.includes(lvl));
      const extras = raw.filter(
        (lvl) => !(MODEL_EFFORT_LEVELS as readonly string[]).includes(lvl),
      );
      supported = [...canonical, ...extras];
    } else if (draftModel) {
      // Custom / unlisted model: offer the full reasoning effort range.
      supported = [...MODEL_EFFORT_LEVELS];
    } else {
      supported = [];
    }

    // Never show an unsupported effort when a known catalog model defines an explicit effort list.
    if (
      draftEffort &&
      !supported.includes(draftEffort) &&
      (!selectedCatalogModel || (selectedCatalogModel.efforts?.length ?? 0) === 0)
    ) {
      supported = [...supported, draftEffort];
    }

    for (const effort of supported) {
      base.push({ value: effort, label: formatModelEffortLabel(effort) });
    }
    return base;
  }, [selectedCatalogModel, draftModel, draftEffort]);

  const handleSelectProvider = (providerId: string) => {
    setDraftAgent(providerId);
    const modelsForProvider = catalog.filter((m) => m.harness.toLowerCase() === providerId);
    const stillMatches = draftModel && modelsForProvider.some((m) => m.id === draftModel);
    if (stillMatches) return;

    // If user explicitly typed a custom model ID, preserve it across provider switches.
    if (customModelDraft.trim()) return;

    const fallback = modelsForProvider.find((m) => m.isDefault) ?? modelsForProvider[0] ?? null;
    setDraftModel(fallback?.id ?? null);
    if (draftEffort && fallback && !fallback.efforts.includes(draftEffort)) {
      setDraftEffort(null);
    }
  };

  const handleSelectCatalogModel = (model: ModelInfo) => {
    setDraftAgent(model.harness.toLowerCase());
    setDraftModel(model.id);
    setCustomModelDraft("");
    if (draftEffort && !model.efforts.includes(draftEffort)) {
      setDraftEffort(null);
    }
  };

  const handleCustomModelChange = (nextText: string) => {
    setCustomModelDraft(nextText);
    const trimmed = nextText.trim();
    setDraftModel(trimmed || null);
  };

  const handleApply = () => {
    const modelId = draftModel?.trim() || null;
    if (!modelId) return;
    // Restrict catalog lookup strictly to the explicitly selected provider so a custom
    // model ID can never silently switch providers to another harness.
    const normalizedProvider = draftAgent?.trim().toLowerCase() || null;
    const matched = normalizedProvider
      ? catalog.find(
          (m) => m.harness.toLowerCase() === normalizedProvider && m.id === modelId,
        ) ?? null
      : resolveCatalogModel(null, modelId, catalog);
    const resolvedAgent = normalizedProvider ?? matched?.harness.toLowerCase() ?? null;
    const validEffort =
      draftEffort && (!matched || matched.efforts.length === 0 || matched.efforts.includes(draftEffort))
        ? matched && matched.efforts.length === 0
          ? null
          : draftEffort
        : null;
    onChange({
      agent: resolvedAgent,
      model: modelId,
      effort: validEffort,
    });
    setOpen(false);
  };

  const handleInherit = () => {
    onChange({ agent: null, model: null, effort: null });
    setOpen(false);
  };

  const handleRefresh = () => {
    setRefreshing(true);
    let refreshResult: Promise<void> | undefined;
    try {
      refreshResult = refreshModels();
    } catch {
      refreshResult = undefined;
    }
    void Promise.resolve(refreshResult)
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  };

  const prefix = testId ?? "model-selection";

  return (
    <span className={cn("inline-flex max-w-full items-center gap-1.5", compact && "w-full")}>
      <button
        type="button"
        disabled={disabled}
        aria-label={label}
        data-testid={testId}
        onClick={() => setOpen(true)}
        className={cn(
          "inline-flex min-w-0 items-center justify-between gap-2 rounded-md border border-hairline bg-background text-left text-xs transition-colors outline-none hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60",
          compact ? "h-7 w-full flex-1 px-2" : "h-7 min-w-[11rem] max-w-[20rem] px-2.5",
        )}
      >
        <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
          {valueAgent && (
            <AgentMark
              id={valueAgent}
              brand
              decorative
              className="size-3.5 shrink-0"
            />
          )}
          <span
            className={cn(
              "min-w-0 truncate",
              hasValue ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            {triggerText}
          </span>
        </span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </button>

      {allowInherit && hasValue && !disabled && (
        <button
          type="button"
          data-testid={`${prefix}-clear`}
          aria-label={`Reset ${label} to ${inheritLabel}`}
          title={`Reset to ${inheritLabel}`}
          onClick={() => onChange({ agent: null, model: null, effort: null })}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-md text-2xs text-muted-foreground transition-colors hover:bg-well hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 outline-none",
            compact ? "size-7 border border-hairline bg-background" : "h-7 px-1.5",
          )}
        >
          {compact ? <X aria-hidden className="size-3.5" /> : inheritLabel}
        </button>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          layout="pinned"
          width="max-w-[36rem]"
          data-testid={`${prefix}-dialog`}
          className="gap-0"
        >
          <DialogHeader className="mb-3">
            <DialogTitle className="text-sm font-semibold text-foreground">
              {title ?? label}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {description ?? "Choose a provider, model, and reasoning effort."}
            </DialogDescription>
          </DialogHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-3.5">
            {/* (a) Provider / Agent selector */}
            <section aria-label="Provider">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-2xs font-medium uppercase tracking-wider text-faint">
                  Provider
                </span>
                <button
                  type="button"
                  onClick={handleRefresh}
                  disabled={refreshing}
                  data-testid={`${prefix}-refresh`}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-well hover:text-foreground disabled:opacity-50"
                >
                  {refreshing ? <ProcessingMark size={12} tone="current" decorative /> : <RotateCw aria-hidden className="size-3" />}
                  {refreshing ? "Refreshing…" : "Refresh"}
                </button>
              </div>
              {providers.length > 0 ? (
                <div
                  role="radiogroup"
                  aria-label="Provider"
                  className="grid grid-cols-2 gap-1.5 sm:grid-cols-3"
                >
                  {providers.map((provider) => {
                    const selected = draftAgent === provider.id;
                    return (
                      <button
                        key={provider.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-testid={`${prefix}-provider-${provider.id}`}
                        onClick={() => handleSelectProvider(provider.id)}
                        className={cn(
                          "flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          selected
                            ? "border-accent bg-accent/10 text-foreground"
                            : "border-hairline bg-card/60 text-foreground/85 hover:bg-well/70",
                        )}
                      >
                        <AgentMark id={provider.id} brand decorative className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium">{provider.name}</span>
                          <span className="flex items-center gap-1 text-2xs text-muted-foreground">
                            <span
                              aria-hidden
                              className={cn(
                                "inline-block size-1.5 rounded-full",
                                provider.available ? "bg-add" : "bg-muted-foreground/45",
                              )}
                            />
                            <span className="truncate">
                              {provider.available
                                ? provider.modelCount > 0
                                  ? `${provider.modelCount} ${provider.modelCount === 1 ? "model" : "models"}`
                                  : "Installed"
                                : "Not installed"}
                            </span>
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-hairline bg-well/40 px-3 py-2 text-xs text-muted-foreground">
                  No providers detected yet. Refresh or enter a custom model ID below.
                </div>
              )}
            </section>

            {/* (b) Searchable Model list */}
            <section aria-label="Model" className="flex min-h-0 flex-1 flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-2xs font-medium uppercase tracking-wider text-faint">
                  Model
                </span>
                {draftAgent && (
                  <span className="text-2xs text-muted-foreground">
                    {providers.find((p) => p.id === draftAgent)?.name ?? agentName(draftAgent)}
                  </span>
                )}
              </div>

              <label className="flex h-8 items-center gap-2 rounded-md border border-hairline bg-background px-2.5 focus-within:ring-2 focus-within:ring-ring/40">
                <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  type="text"
                  aria-label="Search models"
                  data-testid={`${prefix}-search`}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search models…"
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-faint outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear model search"
                    onClick={() => setSearchQuery("")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                )}
              </label>

              <DialogScrollArea
                aria-label="Available models"
                className="max-h-52 rounded-lg border border-hairline bg-well/35 p-1"
              >
                {filteredModels.length > 0 ? (
                  <div role="listbox" aria-label="Models" className="flex flex-col gap-0.5">
                    {filteredModels.map((model) => {
                      const isSelected = draftModel === model.id && !customModelDraft.trim();
                      const note = modelNote(model, providerModels);
                      return (
                        <button
                          key={`${model.harness}:${model.id}`}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-testid={`${prefix}-model-${model.id}`}
                          onClick={() => handleSelectCatalogModel(model)}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                            isSelected
                              ? "bg-accent/15 text-foreground"
                              : "text-foreground/90 hover:bg-well",
                          )}
                        >
                          <span className="flex size-3.5 shrink-0 items-center justify-center">
                            {isSelected && <Check aria-hidden className="size-3.5 text-accent" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="flex items-baseline gap-1.5">
                              <span className="truncate text-xs font-medium">{model.label}</span>
                              {note && (
                                <span className="shrink-0 text-2xs text-muted-foreground">
                                  {note}
                                </span>
                              )}
                            </span>
                            <span className="block truncate font-mono text-2xs text-muted-foreground">
                              {model.id}
                              {model.description ? ` · ${model.description}` : ""}
                            </span>
                          </span>
                          {model.isDefault && (
                            <span className="shrink-0 rounded bg-well px-1.5 py-0.5 text-2xs text-muted-foreground">
                              Default
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-1.5 py-6 text-center text-xs text-muted-foreground">
                    <span>
                      {searchQuery.trim()
                        ? `No models matching “${searchQuery.trim()}”.`
                        : "No cataloged models for this provider."}
                    </span>
                  </div>
                )}
              </DialogScrollArea>

              {allowCustomModel && (
                <label className="flex flex-col gap-1 pt-0.5">
                  <span className="text-2xs text-muted-foreground">
                    Custom model ID (for unlisted or preview models)
                  </span>
                  <input
                    type="text"
                    aria-label="Custom model ID"
                    data-testid={`${prefix}-custom-input`}
                    value={customModelDraft}
                    onChange={(e) => handleCustomModelChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && draftModel?.trim()) {
                        e.preventDefault();
                        handleApply();
                      }
                    }}
                    placeholder="e.g. claude-sonnet-4-6 or preview-model-id"
                    className="h-7 w-full rounded-md border border-hairline bg-background px-2 font-mono text-xs text-foreground placeholder:text-faint outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                  />
                </label>
              )}
            </section>

            {/* (c) Reasoning Effort segmented pill selector */}
            <section aria-label="Reasoning effort">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-2xs font-medium uppercase tracking-wider text-faint">
                  Reasoning Effort
                </span>
                {selectedCatalogModel && selectedCatalogModel.efforts.length === 0 && (
                  <span className="text-2xs text-muted-foreground">
                    Model uses built-in effort
                  </span>
                )}
              </div>
              <div
                role="radiogroup"
                aria-label="Reasoning effort"
                className="flex flex-wrap gap-1"
              >
                {effortOptions.map((opt) => {
                  const selected = (draftEffort ?? null) === opt.value;
                  return (
                    <button
                      key={opt.value ?? "default"}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      data-testid={`${prefix}-effort-${opt.value ?? "default"}`}
                      onClick={() => setDraftEffort(opt.value)}
                      className={cn(
                        "inline-flex h-7 items-center rounded-md border px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                        selected
                          ? "border-accent bg-accent/15 text-foreground"
                          : "border-hairline bg-background text-muted-foreground hover:bg-well hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </section>
          </div>

          <DialogFooter className="mt-4 items-center justify-between border-t border-hairline pt-3">
            <div>
              {allowInherit && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid={`${prefix}-inherit`}
                  onClick={handleInherit}
                  className="text-muted-foreground"
                >
                  {inheritLabel}
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={!draftModel?.trim()}
                data-testid={`${prefix}-apply`}
                onClick={handleApply}
              >
                Apply
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </span>
  );
}
