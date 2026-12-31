import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Beaker, Check, Diff, FileText, Search, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { prettyModelId } from "@/lib/models";
import {
  BUILTIN_DUAL_MODEL_PRESETS,
  DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS,
  DEFAULT_SIDEKICK_ROUTING_RULES,
  getSidekickSettings,
  getSidekickStats,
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
  { key: "delegateRepoSearch", testId: "sidekick-rule-repo-search", label: "Search the code", icon: Search },
  { key: "delegateLogParsing", testId: "sidekick-rule-log-parsing", label: "Read logs", icon: FileText },
  { key: "delegateTestLoops", testId: "sidekick-rule-test-loops", label: "Run tests", icon: Beaker },
  { key: "delegateDiffSummaries", testId: "sidekick-rule-diff-summaries", label: "Sum up changes", icon: Diff },
];

export interface LeadSidekickLoadoutCardProps {
  /** Current session Lead model display label (defaults to active profile's Lead model). */
  leadModelLabel?: string | null;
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
        setError(err instanceof Error ? err.message : "That could not be saved. Try again.");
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
  const resolvedSidekickModel = prettyModelId(activeProfile.sidekick.model);

  const choices: { key: SidekickPresetKey; testId: string; label: string; note: string }[] = [
    { key: "single", testId: "loadout-preset-single", label: "Off", note: `${resolvedLeadLabel} does everything` },
    { key: "fast-cloud", testId: "loadout-preset-fast-cloud", label: presetKey === "fast-cloud" ? resolvedSidekickModel : "A fast model", note: isOpenRouter && presetKey === "fast-cloud" ? "Runs through OpenRouter" : "Runs with the login you already have" },
    { key: "local-ollama", testId: "loadout-preset-local-ollama", label: isLocalOllama ? `${resolvedSidekickModel} on this computer` : "A model on this computer", note: "Runs in Ollama, costs nothing" },
  ];
  return (
    <section
      aria-label="Cheaper model for the legwork"
      data-testid="lead-sidekick-loadout-card"
      data-preset={presetKey}
      className={cn("flex w-full max-w-[24rem] flex-col gap-4 rounded-[14px] bg-popover p-4 text-body text-popover-foreground shadow-elevated hairline", className)}
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-body font-medium text-foreground">Cheaper model for the legwork</h2>
          <p className="mt-0.5 text-muted-foreground"><span data-testid="loadout-lead-model-name">{resolvedLeadLabel}</span> plans and edits. The other one reads, and hands back a short answer.</p>
        </div>
        {onClose && <Button size="icon-xs" variant="ghost" aria-label="Close" data-testid="loadout-card-close" onClick={onClose}><X /></Button>}
      </div>

      <div role="radiogroup" aria-label="Cheaper model for the legwork" className="-mx-2 flex flex-col">
        {choices.map((choice) => {
          const on = choice.key === presetKey;
          return (
            <button key={choice.key} type="button" role="radio" aria-checked={on} disabled={saving} data-testid={choice.testId} onClick={() => selectPreset(choice.key)}
              className="flex items-start gap-2.5 rounded-lg px-2 py-1.5 text-start outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 disabled:opacity-60">
              <span aria-hidden className={cn("mt-px flex size-4 shrink-0 items-center justify-center rounded-full border", on ? "border-foreground" : "border-muted-foreground/60")}>{on && <span className="size-2 rounded-full bg-foreground" />}</span>
              <span className="min-w-0"><span className="block text-foreground">{choice.label}</span><span className="block text-muted-foreground">{choice.note}</span></span>
            </button>
          );
        })}
      </div>

      {!isSingle && (
        <div data-testid="sidekick-delegation-controls" className="flex flex-col gap-3 border-t border-hairline pt-3">
          <div role="group" aria-label="What it does" className="flex flex-wrap gap-1.5">
            {DELEGATION_RULE_CHIPS.map(({ key, testId, label, icon: Icon }) => {
              const active = effectiveRules[key];
              return (
                <button key={key} type="button" disabled={saving} aria-pressed={active} data-testid={testId} onClick={() => toggleRule(key)}
                  className={cn("tx-pressable inline-flex h-7 items-center gap-1.5 rounded-[9px] px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:opacity-60", active ? "tx-control text-foreground" : "text-faint hover:text-foreground")}>
                  {active ? <Check aria-hidden className="size-3.5 shrink-0" /> : <Icon aria-hidden className="size-3.5 shrink-0" />}{key === "delegateTestLoops" && effectiveRules.readOnlySidekick ? "Read test results" : label}
                </button>
              );
            })}
          </div>
          <label className="flex items-center justify-between gap-3">
            <span className="min-w-0">
              <span className="block text-foreground">Only let it read</span>
              <span className="block text-muted-foreground" data-testid="sidekick-readonly-note">{effectiveRules.readOnlySidekick ? "It opens files and logs, and runs nothing." : "It may also run tests, in a sandbox. It never edits files."}</span>
            </span>
            <Switch aria-label="Only let it read" data-testid="sidekick-readonly-lock" checked={effectiveRules.readOnlySidekick} disabled={saving} onCheckedChange={toggleReadOnly} />
          </label>
        </div>
      )}

      {/* Only what was really saved. Before there is any, there is nothing to say. */}
      {stats.estimatedLeadTokensSaved > 0 && <p data-testid="sidekick-stats-summary" className="text-muted-foreground tabular-nums">About {formatCompactTokenCount(stats.estimatedLeadTokensSaved)} tokens saved so far.</p>}
      {error && <p role="alert" data-testid="sidekick-settings-error" className="text-destructive">{error}</p>}
    </section>
  );
}
