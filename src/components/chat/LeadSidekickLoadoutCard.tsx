import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Beaker,
  CornerDownRight,
  Diff,
  FileText,
  Laptop,
  Lock,
  Search,
  Sliders,
  Sparkles,
  Unlock,
  X,
  Zap,
} from "@/icons";
import { cn } from "@/lib/cn";
import { prettyModelId } from "@/lib/models";
import {
  BUILTIN_DUAL_MODEL_PRESETS,
  calculateByteReductionPercent,
  DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  DEFAULT_SIDEKICK_ROUTING_RULES,
  formatSidekickSavingsSummary,
  getSidekickSettings,
  getSidekickStats,
  providerDisplayName,
  resolveEffectiveSidekickRules,
  setSidekickSettings,
  updateEffectiveSidekickRules,
  type DualModelLoadoutProfile,
  type DualModelLoadoutSettings,
  type SidekickRoutingRules,
  type SidekickSavingsSnapshot,
} from "@/lib/modelLoadouts";

export type SidekickPresetKey = "single" | "fast-cloud" | "local-ollama";

const EMPTY_STATS: SidekickSavingsSnapshot = Object.freeze({
  delegatedTurns: 0,
  leadTurns: 0,
  rawInputBytesOffloaded: 0,
  compactSummaryBytesReturned: 0,
  estimatedLeadTokensSaved: 0,
  compressionRatio: 1,
});

const FAST_CLOUD_PROFILE_ID = "frontier-fast";
const LOCAL_OLLAMA_PROFILE_ID = "frontier-local-ollama";

/** Type guard for validating `sidekick_get_settings` IPC responses. */
export function isValidDualModelSettings(raw: unknown): raw is DualModelLoadoutSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const candidate = raw as Partial<DualModelLoadoutSettings>;
  return (
    typeof candidate.enabled === "boolean" &&
    candidate.rules !== null &&
    typeof candidate.rules === "object" &&
    typeof candidate.rules.delegateRepoSearch === "boolean"
  );
}

/** Type guard for validating `sidekick_stats` IPC responses. */
export function isValidSidekickStats(raw: unknown): raw is SidekickSavingsSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const candidate = raw as Partial<SidekickSavingsSnapshot>;
  return (
    typeof candidate.delegatedTurns === "number" &&
    typeof candidate.leadTurns === "number" &&
    typeof candidate.estimatedLeadTokensSaved === "number"
  );
}

function normalizeSettings(raw: DualModelLoadoutSettings): DualModelLoadoutSettings {
  return {
    enabled: Boolean(raw.enabled),
    activeProfileId: raw.activeProfileId ?? null,
    rules: {
      ...DEFAULT_SIDEKICK_ROUTING_RULES,
      ...raw.rules,
    },
    profiles: Array.isArray(raw.profiles)
      ? raw.profiles.map((profile) => ({
          ...profile,
          rules: {
            ...DEFAULT_SIDEKICK_ROUTING_RULES,
            ...profile.rules,
          },
        }))
      : [],
  };
}

/** Resolve the active profile for `settings`, falling back to the default fast-cloud preset. */
export function resolveActiveSidekickProfile(
  settings: DualModelLoadoutSettings,
): DualModelLoadoutProfile {
  const id = settings.activeProfileId?.trim();
  if (id) {
    const custom = settings.profiles.find((profile) => profile.id === id);
    if (custom) return custom;
    const builtin = BUILTIN_DUAL_MODEL_PRESETS.find((profile) => profile.id === id);
    if (builtin) return builtin;
  }
  return BUILTIN_DUAL_MODEL_PRESETS[0]!;
}

/** Map `DualModelLoadoutSettings` onto one of the 3 top-level preset pills. */
export function resolveSidekickPresetKey(settings: DualModelLoadoutSettings): SidekickPresetKey {
  if (!settings.enabled) return "single";
  const profile = resolveActiveSidekickProfile(settings);
  if (
    profile.id === LOCAL_OLLAMA_PROFILE_ID ||
    profile.sidekick.routeProvider === "ollama" ||
    profile.sidekick.harness.trim().toLowerCase() === "ollama"
  ) {
    return "local-ollama";
  }
  return "fast-cloud";
}

/** Compact Sidekick label for toolbar badges and summaries. */
export function formatSidekickShortLabel(profile: DualModelLoadoutProfile): string {
  const isOllama =
    profile.sidekick.routeProvider === "ollama" ||
    profile.sidekick.harness.trim().toLowerCase() === "ollama";
  if (isOllama) return "Local Ollama";
  return prettyModelId(profile.sidekick.model);
}

/** Format a token count compactly (e.g. `14200` -> `14.2k`, `850` -> `850`). */
export function formatCompactTokenCount(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? Math.round(tokens) : 0;
  if (safe >= 1000) return `${(safe / 1000).toFixed(1)}k`;
  return String(safe);
}

/** Heuristic lead-token savings percentage from active delegation rules before live stats arrive. */
export function estimateRuleSavingsPercent(rules: SidekickRoutingRules): number {
  const activeCount = [
    rules.delegateRepoSearch,
    rules.delegateLogParsing,
    rules.delegateTestLoops,
    rules.delegateDiffSummaries,
  ].filter(Boolean).length;
  if (activeCount === 0) return 0;
  return Math.min(76, 18 + activeCount * 15);
}

interface RuleChipDef {
  key: keyof Pick<
    SidekickRoutingRules,
    "delegateRepoSearch" | "delegateLogParsing" | "delegateTestLoops" | "delegateDiffSummaries"
  >;
  testId: string;
  label: string;
  icon: typeof Search;
}

const DELEGATION_RULE_CHIPS: readonly RuleChipDef[] = [
  { key: "delegateRepoSearch", testId: "sidekick-rule-repo-search", label: "Repo Search", icon: Search },
  { key: "delegateLogParsing", testId: "sidekick-rule-log-parsing", label: "Log Parsing", icon: FileText },
  { key: "delegateTestLoops", testId: "sidekick-rule-test-loops", label: "Test Loops", icon: Beaker },
  { key: "delegateDiffSummaries", testId: "sidekick-rule-diff-summaries", label: "Diff Summaries", icon: Diff },
];

export interface LeadSidekickLoadoutCardProps {
  /** Current session Lead model display label (defaults to active profile's Lead model). */
  leadModelLabel?: string | null;
  /** Current session Lead provider id (defaults to active profile's Lead harness). */
  leadProvider?: string | null;
  /** Optional pre-hydrated settings to avoid an initial state jump. */
  initialSettings?: DualModelLoadoutSettings;
  /** Optional pre-hydrated savings telemetry snapshot. */
  initialStats?: SidekickSavingsSnapshot;
  /** Notified whenever settings are loaded or saved. */
  onSettingsChange?: (settings: DualModelLoadoutSettings) => void;
  /** Optional close button handler when rendered inside a floating popover. */
  onClose?: () => void;
  className?: string;
}

export function LeadSidekickLoadoutCard({
  leadModelLabel,
  leadProvider,
  initialSettings,
  initialStats,
  onSettingsChange,
  onClose,
  className,
}: LeadSidekickLoadoutCardProps) {
  const [settings, setSettings] = useState<DualModelLoadoutSettings>(() =>
    normalizeSettings(initialSettings ?? DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS),
  );
  const [stats, setStats] = useState<SidekickSavingsSnapshot>(() => initialStats ?? EMPTY_STATS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve(getSidekickSettings())
      .then((loaded) => {
        if (cancelled || !isValidDualModelSettings(loaded)) return;
        const normalized = normalizeSettings(loaded);
        setSettings(normalized);
        onSettingsChange?.(normalized);
      })
      .catch(() => {
        /* stay on defaults when backend settings are unavailable */
      });

    void Promise.resolve(getSidekickStats())
      .then((loadedStats) => {
        if (cancelled || !isValidSidekickStats(loadedStats)) return;
        setStats(loadedStats);
      })
      .catch(() => {
        /* ignore stats lookup errors */
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const persist = useCallback(
    async (next: DualModelLoadoutSettings, previous: DualModelLoadoutSettings) => {
      setSettings(next);
      setSaving(true);
      setError(null);
      try {
        const saved = await setSidekickSettings(next);
        if (!mountedRef.current) return;
        const finalSettings = isValidDualModelSettings(saved) ? normalizeSettings(saved) : next;
        setSettings(finalSettings);
        onSettingsChange?.(finalSettings);
      } catch (err) {
        if (!mountedRef.current) return;
        setSettings(previous);
        setError(err instanceof Error ? err.message : "Could not save model loadout settings.");
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [onSettingsChange],
  );

  const presetKey = useMemo(() => resolveSidekickPresetKey(settings), [settings]);
  const activeProfile = useMemo(() => resolveActiveSidekickProfile(settings), [settings]);
  const effectiveRules = useMemo(() => resolveEffectiveSidekickRules(settings), [settings]);
  const isSingle = presetKey === "single";
  const isLocalOllama = presetKey === "local-ollama";
  const isOpenRouter = activeProfile.sidekick.routeProvider === "openrouter";

  const selectPreset = useCallback(
    (nextPreset: SidekickPresetKey) => {
      if (nextPreset === presetKey) return;
      const previous = settings;
      let next: DualModelLoadoutSettings;
      if (nextPreset === "single") {
        next = {
          ...settings,
          enabled: false,
          activeProfileId: null,
        };
      } else if (nextPreset === "local-ollama") {
        next = {
          ...settings,
          enabled: true,
          activeProfileId: LOCAL_OLLAMA_PROFILE_ID,
        };
      } else {
        next = {
          ...settings,
          enabled: true,
          activeProfileId: FAST_CLOUD_PROFILE_ID,
        };
      }
      void persist(next, previous);
    },
    [persist, presetKey, settings],
  );

  const toggleRule = useCallback(
    (key: RuleChipDef["key"]) => {
      const previous = settings;
      const next = updateEffectiveSidekickRules(settings, (rules) => ({
        ...rules,
        [key]: !rules[key],
      }));
      void persist(next, previous);
    },
    [persist, settings],
  );

  const toggleReadOnly = useCallback(() => {
    const previous = settings;
    const next = updateEffectiveSidekickRules(settings, (rules) => ({
      ...rules,
      readOnlySidekick: !rules.readOnlySidekick,
    }));
    void persist(next, previous);
  }, [persist, settings]);

  const resolvedLeadLabel = leadModelLabel?.trim() || prettyModelId(activeProfile.lead.model);
  const resolvedLeadProvider = providerDisplayName(leadProvider?.trim() || activeProfile.lead.harness);
  const resolvedSidekickModel = prettyModelId(activeProfile.sidekick.model);
  const resolvedSidekickDisplay = isLocalOllama
    ? `Local Ollama (${resolvedSidekickModel})`
    : resolvedSidekickModel;

  const totalTrackedTurns = stats.delegatedTurns + stats.leadTurns;
  const hasLiveSavings = stats.estimatedLeadTokensSaved > 0;
  const estimatedPct = estimateRuleSavingsPercent(effectiveRules);
  const byteReductionPct = calculateByteReductionPercent(stats);

  const savingsPillLabel = isSingle
    ? "Single context"
    : hasLiveSavings
      ? `~${formatCompactTokenCount(stats.estimatedLeadTokensSaved)} lead tokens saved`
      : `~${estimatedPct}% lead tokens saved`;

  return (
    <section
      aria-label="Lead and Sidekick model loadout"
      data-testid="lead-sidekick-loadout-card"
      data-preset={presetKey}
      className={cn(
        "w-full max-w-[34rem] space-y-3.5 rounded-xl border border-card-edge bg-popover p-4 text-popover-foreground shadow-elevated",
        className,
      )}
    >
      {/* Header + Live Savings Badge */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <Sliders aria-hidden className="size-3.5 shrink-0 text-primary" />
            <span>Model Loadout</span>
          </h2>
          <p className="mt-0.5 text-2xs text-muted-foreground">
            Keep frontier tokens focused on reasoning while a fast Sidekick distills context.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-testid="sidekick-savings-pill"
            className={cn(
              "inline-flex items-center rounded-pill border px-2.5 py-0.5 text-3xs font-medium tabular-nums",
              isSingle
                ? "border-pill-neutral-border bg-pill-neutral-bg text-pill-neutral-fg"
                : "border-pill-success-border bg-pill-success-bg text-pill-success-fg",
            )}
          >
            {savingsPillLabel}
          </span>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Model Loadout"
              data-testid="loadout-card-close"
              className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Preset Selector Pills */}
      <div
        role="radiogroup"
        aria-label="Loadout presets"
        className="flex items-center gap-1 rounded-control border border-hairline bg-well p-1"
      >
        <button
          type="button"
          role="radio"
          aria-checked={presetKey === "single"}
          disabled={saving}
          data-testid="loadout-preset-single"
          onClick={() => selectPreset("single")}
          className={cn(
            "inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
            presetKey === "single"
              ? "border-card-edge bg-card text-foreground shadow-card"
              : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
          )}
        >
          <span>Single Model</span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={presetKey === "fast-cloud"}
          disabled={saving}
          data-testid="loadout-preset-fast-cloud"
          onClick={() => selectPreset("fast-cloud")}
          className={cn(
            "inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
            presetKey === "fast-cloud"
              ? "border-card-edge bg-card text-foreground shadow-card"
              : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
          )}
        >
          <Zap aria-hidden className="size-3 shrink-0" />
          <span className="truncate">Frontier + Fast Cloud</span>
        </button>

        <button
          type="button"
          role="radio"
          aria-checked={presetKey === "local-ollama"}
          disabled={saving}
          data-testid="loadout-preset-local-ollama"
          onClick={() => selectPreset("local-ollama")}
          className={cn(
            "inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
            presetKey === "local-ollama"
              ? "border-card-edge bg-card text-foreground shadow-card"
              : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
          )}
        >
          <Laptop aria-hidden className="size-3 shrink-0" />
          <span className="truncate">Frontier + Local Ollama</span>
        </button>
      </div>

      {/* Lead + Sidekick Pairing Summary */}
      <div className="overflow-hidden rounded-card border border-card-edge bg-shell">
        {/* Lead Model Row */}
        <div
          data-testid="loadout-lead-summary"
          className="flex flex-wrap items-center justify-between gap-2 p-3"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
                Lead Model
              </span>
              <span className="rounded border border-hairline bg-muted px-1.5 py-0.5 text-3xs text-faint">
                {resolvedLeadProvider} · BYO
              </span>
            </div>
            <div className="mt-0.5 text-2xs text-faint">
              Architecture, planning &amp; final edits
            </div>
          </div>

          <div className="inline-flex items-center gap-1.5 rounded-control border border-card-edge bg-card px-2.5 py-1 text-xs font-medium text-foreground">
            <Sparkles aria-hidden className="size-3.5 shrink-0 text-primary" />
            <span data-testid="loadout-lead-model-name" className="truncate">
              {resolvedLeadLabel}
            </span>
          </div>
        </div>

        {!isSingle ? (
          <>
            {/* Connector Divider */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-y border-hairline bg-frame px-3 py-1.5 text-3xs text-faint">
              <span className="inline-flex items-center gap-1.5">
                <CornerDownRight aria-hidden className="size-3 shrink-0" />
                <span>Auto-delegates read-heavy sub-tasks &amp; returns compact summaries</span>
              </span>
              <span className="font-medium text-success" data-testid="loadout-sidekick-cost-hint">
                {isLocalOllama ? "Local GPU · $0 inference" : "Fast Cloud · Low latency"}
              </span>
            </div>

            {/* Sidekick Model Row */}
            <div
              data-testid="loadout-sidekick-summary"
              className="flex flex-wrap items-center justify-between gap-2 p-3"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="text-3xs font-semibold uppercase tracking-wider text-thinking">
                    Sidekick Model
                  </span>
                  <span
                    data-testid="loadout-sidekick-tier-badge"
                    className="rounded border border-hairline bg-muted px-1.5 py-0.5 text-3xs text-faint"
                  >
                    {isLocalOllama
                      ? "Local · Offline"
                      : isOpenRouter
                        ? "OpenRouter · Fast"
                        : "Fast Cloud · BYO"}
                  </span>
                </div>
                <div className="mt-0.5 text-2xs text-faint">
                  Repo search, log parsing &amp; test loops
                </div>
              </div>

              <div className="inline-flex items-center gap-1.5 rounded-control border border-card-edge bg-card px-2.5 py-1 text-xs font-medium text-foreground">
                {isLocalOllama ? (
                  <Laptop aria-hidden className="size-3.5 shrink-0 text-thinking" />
                ) : (
                  <Zap aria-hidden className="size-3.5 shrink-0 text-thinking" />
                )}
                <span data-testid="loadout-sidekick-model-name" className="truncate">
                  {resolvedSidekickDisplay}
                </span>
              </div>
            </div>
          </>
        ) : (
          <div
            data-testid="loadout-sidekick-disabled"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline bg-frame px-3 py-2.5 text-xs text-muted-foreground"
          >
            <span>Sidekick off — all searches and tool loops run on Lead.</span>
            <button
              type="button"
              disabled={saving}
              data-testid="loadout-enable-sidekick"
              onClick={() => selectPreset("fast-cloud")}
              className="text-2xs font-medium text-info transition-colors hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring/40 rounded"
            >
              Enable Sidekick
            </button>
          </div>
        )}
      </div>

      {/* Delegation Rule Chips + Read-Only Safety Lock */}
      {!isSingle && (
        <div data-testid="sidekick-delegation-controls" className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-3xs font-medium text-muted-foreground">
              Auto-delegate to Sidekick
            </span>
            <button
              type="button"
              disabled={saving}
              aria-pressed={effectiveRules.readOnlySidekick}
              data-testid="sidekick-readonly-lock"
              onClick={toggleReadOnly}
              className={cn(
                "inline-flex items-center gap-1 rounded-pill border px-2.5 py-0.5 text-3xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
                effectiveRules.readOnlySidekick
                  ? "border-pill-success-border bg-pill-success-bg text-pill-success-fg"
                  : "border-pill-waiting-border bg-pill-waiting-bg text-pill-waiting-fg",
              )}
            >
              {effectiveRules.readOnlySidekick ? (
                <Lock aria-hidden className="size-3 shrink-0" />
              ) : (
                <Unlock aria-hidden className="size-3 shrink-0" />
              )}
              <span>
                {effectiveRules.readOnlySidekick ? "Read-Only Sidekick" : "Sidekick Can Run Tests"}
              </span>
            </button>
          </div>

          <div
            role="group"
            aria-label="Auto-delegation rules"
            className="flex flex-wrap items-center gap-1.5"
          >
            {DELEGATION_RULE_CHIPS.map(({ key, testId, label, icon: Icon }) => {
              const active = effectiveRules[key];
              return (
                <button
                  key={key}
                  type="button"
                  disabled={saving}
                  aria-pressed={active}
                  data-testid={testId}
                  onClick={() => toggleRule(key)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-pill border px-2.5 py-1 text-2xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-60",
                    active
                      ? "border-pill-working-border bg-pill-working-bg text-pill-working-fg"
                      : "border-hairline bg-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
                  )}
                >
                  <Icon aria-hidden className="size-3 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>

          <p data-testid="sidekick-readonly-note" className="text-3xs text-faint">
            {effectiveRules.readOnlySidekick
              ? "Safety lock on: Sidekick can inspect files, logs, and test output, but only Lead can write edits or run mutating commands."
              : "Sandboxed execution enabled: Sidekick may execute read-only test loops; file writes still require Lead."}
          </p>
        </div>
      )}

      {/* Live Telemetry Footer (shown when delegation stats exist) */}
      {totalTrackedTurns > 0 && (
        <div
          data-testid="sidekick-stats-summary"
          className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-hairline bg-frame px-3 py-1.5 text-3xs text-muted-foreground tabular-nums"
        >
          <span>{formatSidekickSavingsSummary(stats)}</span>
          {byteReductionPct > 0 && (
            <span className="font-mono text-success">{byteReductionPct.toFixed(1)}% reduced</span>
          )}
        </div>
      )}

      {error && (
        <div
          role="alert"
          data-testid="sidekick-settings-error"
          className="rounded-control border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive"
        >
          {error}
        </div>
      )}
    </section>
  );
}
