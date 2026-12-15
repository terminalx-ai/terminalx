import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowRight,
  Bot,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Lock,
  RefreshCw,
  RotateCw,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { errorMessage } from "@/lib/api";
import { showBotsTeam } from "@/lib/botsPage";
import { cn } from "@/lib/cn";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import {
  evaluateResidentRotation,
  formatHabitOccurrence,
  formatRotationPercent,
  listResidentPersonas,
  nextHabitOccurrences,
  type ContextRotationDecision,
  type HabitSchedule,
  type ResidentPersona,
} from "@/lib/residentAgents";

const INPUT_CLASS =
  "h-7 w-full rounded-control border border-hairline bg-background px-2 font-mono text-xs text-foreground placeholder:text-placeholder outline-none transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20";

const HABIT_PREVIEW_COUNT = 3;

interface HabitOccurrenceState {
  loading: boolean;
  items: string[];
  error: string | null;
}

interface RotationPreviewState {
  usedTokens: string;
  maxContextTokens: string;
  thresholdPercent: string;
  evaluating: boolean;
  error: string | null;
  decision: ContextRotationDecision | null;
}

function initialRotationState(persona: ResidentPersona): RotationPreviewState {
  const pct = Math.round(persona.rotationPolicy.thresholdRatio * 100);
  return {
    usedTokens: "160000",
    maxContextTokens: "200000",
    thresholdPercent: String(pct > 0 ? pct : 80),
    evaluating: false,
    error: null,
    decision: null,
  };
}

function parseNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseStrictNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function ResidentPersonasSection({
  defaultExpanded = false,
}: {
  defaultExpanded?: boolean;
} = {}) {
  const botsOn = useExperimentalSettings()?.bots === true;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [personas, setPersonas] = useState<ResidentPersona[]>([]);
  const [loading, setLoading] = useState(defaultExpanded);
  const [error, setError] = useState<string | null>(null);
  const [habitOccurrences, setHabitOccurrences] = useState<Record<string, HabitOccurrenceState>>({});

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const habitSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadHabitSchedules = useCallback(async (list: ResidentPersona[]) => {
    const seq = ++habitSeqRef.current;
    const pairs: Array<{ key: string; habit: HabitSchedule }> = [];
    for (const persona of list) {
      for (const habit of persona.habits) {
        pairs.push({ key: `${persona.id}:${habit.id}`, habit });
      }
    }
    if (pairs.length === 0) {
      if (mountedRef.current && habitSeqRef.current === seq) {
        setHabitOccurrences({});
      }
      return;
    }

    setHabitOccurrences((prev) => {
      const next = { ...prev };
      for (const { key } of pairs) {
        next[key] = { loading: true, items: prev[key]?.items ?? [], error: null };
      }
      return next;
    });

    const settled = await Promise.all(
      pairs.map(async ({ key, habit }) => {
        try {
          const items = await nextHabitOccurrences({
            cronExpression: habit.cronExpression,
            timezone: habit.timezone,
            count: HABIT_PREVIEW_COUNT,
          });
          return [key, { loading: false, items: Array.isArray(items) ? items : [], error: null }] as const;
        } catch (err) {
          return [key, { loading: false, items: [], error: errorMessage(err) }] as const;
        }
      }),
    );

    if (!mountedRef.current || habitSeqRef.current !== seq) return;
    setHabitOccurrences(Object.fromEntries(settled));
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await listResidentPersonas();
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      const safeList = Array.isArray(list) ? list : [];
      setPersonas(safeList);
      void loadHabitSchedules(safeList);
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setError(errorMessage(err));
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [loadHabitSchedules]);

  useEffect(() => {
    if (!expanded) return;
    void refresh();
  }, [expanded, refresh]);

  return (
    <section
      className="mt-6 border-t border-hairline pt-6"
      aria-labelledby="resident-personas-heading"
      data-testid="resident-personas-section"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="resident-personas-heading" className="text-sm font-semibold text-foreground">
              Resident Persona Templates
            </h2>
            <span className="tx-status-pill tx-pill-neutral" data-testid="resident-personas-preview-badge">
              Read-only preview
            </span>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            Built-in persona blueprints for simulating cron schedules, heartbeat policies, scoped{" "}
            <span className="font-mono text-xs">/operator</span> rules, and context-window rotation.
            Templates are not active background agents — use Bots for live autonomous duties.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {expanded && (
            <Button
              size="sm"
              variant="ghost"
              className="shrink-0"
              aria-label="Refresh resident personas"
              disabled={loading}
              onClick={() => void refresh()}
            >
              {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Refresh
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            aria-expanded={expanded}
            aria-label={expanded ? "Hide resident persona templates" : "Show resident persona templates"}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? <ChevronDown /> : <ChevronRight />} {expanded ? "Hide preview" : "Show preview"}
          </Button>
        </div>
      </div>

      {botsOn && (
        <div
          data-testid="resident-personas-bots-link"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-surface-subtle/60 px-3 py-2 text-xs text-muted-foreground"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Bot className="size-3.5 shrink-0 text-accent" aria-hidden />
            <span className="truncate">
              Persistent teammates with memory, duties, and Slack/Telegram live in Bots.
            </span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => showBotsTeam()}
            data-testid="resident-personas-open-bots"
            className="shrink-0 gap-1 text-foreground hover:bg-surface-hover"
          >
            Open Bots <ArrowRight className="size-3" aria-hidden />
          </Button>
        </div>
      )}

      {expanded && error && (
        <p role="alert" className="mt-3 text-xs text-destructive" data-testid="resident-personas-error">
          {error}
        </p>
      )}

      {expanded && loading && personas.length === 0 && !error && (
        <p className="mt-3 text-xs text-faint" data-testid="resident-personas-loading">
          Loading resident persona templates…
        </p>
      )}

      {expanded && !loading && personas.length === 0 && !error && (
        <p className="mt-3 text-xs text-faint" data-testid="resident-personas-empty">
          No resident persona templates available.
        </p>
      )}

      {expanded && personas.length > 0 && (
        <div className="mt-3.5 grid grid-cols-1 gap-3">
          {personas.map((persona) => (
            <PersonaCard
              key={persona.id}
              persona={persona}
              habitOccurrences={habitOccurrences}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function PersonaCard({
  persona,
  habitOccurrences,
}: {
  persona: ResidentPersona;
  habitOccurrences: Record<string, HabitOccurrenceState>;
}) {
  const [rotationOpen, setRotationOpen] = useState(false);
  const [rotation, setRotation] = useState<RotationPreviewState>(() => initialRotationState(persona));
  const mountedRef = useRef(true);
  const evalSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const thresholdPct = Math.round(persona.rotationPolicy.thresholdRatio * 100);

  const handleEvaluateRotation = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const usedTokens = parseNonNegativeInt(rotation.usedTokens);
    const maxContextTokens = parseNonNegativeInt(rotation.maxContextTokens);
    const parsedPct = parseStrictNumber(rotation.thresholdPercent);

    if (usedTokens === null) {
      setRotation((prev) => ({
        ...prev,
        decision: null,
        error: "Used tokens must be a non-negative integer.",
      }));
      return;
    }
    if (maxContextTokens === null || maxContextTokens === 0) {
      setRotation((prev) => ({
        ...prev,
        decision: null,
        error: "Context limit must be a positive integer.",
      }));
      return;
    }
    if (parsedPct === null || parsedPct < 5 || parsedPct > 100) {
      setRotation((prev) => ({
        ...prev,
        decision: null,
        error: "Threshold must be between 5% and 100%.",
      }));
      return;
    }

    const seq = ++evalSeqRef.current;
    setRotation((prev) => ({ ...prev, evaluating: true, error: null }));
    try {
      const decision = await evaluateResidentRotation({
        usedTokens,
        maxContextTokens,
        sessionGeneration: persona.sessionGeneration,
        thresholdRatio: parsedPct / 100,
      });
      if (!mountedRef.current || evalSeqRef.current !== seq) return;
      setRotation((prev) => ({ ...prev, evaluating: false, decision }));
    } catch (err) {
      if (!mountedRef.current || evalSeqRef.current !== seq) return;
      setRotation((prev) => ({
        ...prev,
        evaluating: false,
        decision: null,
        error: errorMessage(err),
      }));
    }
  };

  return (
    <article
      data-testid="resident-persona-card"
      data-persona-id={persona.id}
      className="rounded-2xl border border-hairline bg-card/70 p-4 space-y-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-surface-subtle text-muted-foreground">
            <Bot className="size-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-sm font-medium text-foreground">{persona.name}</h3>
              <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                {persona.model}
              </span>
              <span className="tx-status-pill tx-pill-neutral">Gen {persona.sessionGeneration}</span>
              <span
                className="tx-status-pill tx-pill-neutral"
                data-testid={`operator-scope-badge-${persona.id}`}
              >
                {persona.operatorScope.enabled ? "/operator scoped (template)" : "/operator off"}
              </span>
              {persona.operatorScope.denyDestructive && (
                <span className="tx-status-pill tx-pill-neutral">
                  <Lock className="size-2.5" aria-hidden /> Destructive blocked
                </span>
              )}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{persona.role}</p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 rounded-xl border border-hairline bg-veil-card/40 p-3 sm:grid-cols-2">
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-faint">
            <Activity className="size-3" aria-hidden />
            Heartbeat template
          </div>
          {persona.heartbeat.enabled ? (
            <p className="text-xs text-foreground">
              Every <span className="font-mono">{persona.heartbeat.intervalMinutes}m</span>
              <span className="text-muted-foreground">
                {" "}
                · grace {persona.heartbeat.missedBeatGraceMinutes}m · max backoff{" "}
                {persona.heartbeat.maxBackoffMinutes}m
              </span>
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">Disabled</p>
          )}
        </div>

        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-faint">
            <Lock className="size-3" aria-hidden />
            /operator Policy
          </div>
          {persona.operatorScope.enabled ? (
            <div className="space-y-1 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-faint">Tools:</span>
                {persona.operatorScope.allowedTools.length > 0 ? (
                  persona.operatorScope.allowedTools.map((tool) => (
                    <span
                      key={tool}
                      className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-2xs text-foreground"
                    >
                      {tool}
                    </span>
                  ))
                ) : (
                  <span>None</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-faint">Paths:</span>
                <span className="font-mono text-2xs text-foreground">
                  {persona.operatorScope.allowedRepoPaths.length > 0
                    ? persona.operatorScope.allowedRepoPaths.join(", ")
                    : "None"}
                </span>
                <span className="text-faint">
                  · max {persona.operatorScope.maxConcurrentSessions} concurrent
                </span>
              </div>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No /operator tool access granted.</p>
          )}
        </div>
      </div>

      {persona.habits.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 text-2xs font-medium uppercase tracking-wide text-faint">
            <CalendarClock className="size-3" aria-hidden />
            Habits ({persona.habits.length})
          </div>
          <ul className="space-y-2" aria-label={`${persona.name} habits`}>
            {persona.habits.map((habit) => {
              const key = `${persona.id}:${habit.id}`;
              const occ = habitOccurrences[key];
              return (
                <li
                  key={habit.id}
                  data-testid={`habit-row-${habit.id}`}
                  className="rounded-xl border border-hairline bg-background/50 px-3 py-2.5 space-y-1.5"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{habit.name}</span>
                    <span className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                      {habit.cronExpression}
                    </span>
                    <span className="text-2xs text-faint">{habit.timezone}</span>
                    <span className="tx-status-pill tx-pill-neutral">
                      {habit.enabled ? "Default on" : "Default off"}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground">{habit.prompt}</p>
                  <div className="text-2xs text-faint" data-testid={`habit-occurrences-${habit.id}`}>
                    {occ?.loading ? (
                      <span>Computing sample runs…</span>
                    ) : occ?.error ? (
                      <span className="text-destructive">Schedule error: {occ.error}</span>
                    ) : occ && occ.items.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground">Simulated next runs (UTC):</span>
                        {occ.items.map((ts) => (
                          <span
                            key={ts}
                            title={ts}
                            className="rounded bg-surface-subtle px-1.5 py-0.5 font-mono text-2xs text-foreground"
                          >
                            {formatHabitOccurrence(ts)}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span>No upcoming runs calculated.</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div className="border-t border-hairline pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <RotateCw className="size-3.5 text-faint" aria-hidden />
            <span>
              Auto-rotates at{" "}
              <span className="font-mono text-foreground">&ge;{thresholdPct}%</span> context · keeps{" "}
              {persona.rotationPolicy.keepRecentExchanges} recent exchanges
            </span>
          </div>
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={rotationOpen}
            aria-label={`Preview context rotation for ${persona.name}`}
            onClick={() => setRotationOpen((open) => !open)}
          >
            {rotationOpen ? <ChevronDown /> : <ChevronRight />} Preview rotation
          </Button>
        </div>

        {rotationOpen && (
          <form
            onSubmit={(event) => void handleEvaluateRotation(event)}
            data-testid={`rotation-preview-${persona.id}`}
            className="mt-2.5 rounded-xl border border-hairline bg-veil-card/40 p-3 space-y-2.5"
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="space-y-1">
                <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                  Used tokens
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label={`Used tokens for ${persona.name}`}
                  value={rotation.usedTokens}
                  onChange={(event) =>
                    setRotation((prev) => ({ ...prev, usedTokens: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
              </label>

              <label className="space-y-1">
                <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                  Context limit
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  aria-label={`Context limit for ${persona.name}`}
                  value={rotation.maxContextTokens}
                  onChange={(event) =>
                    setRotation((prev) => ({ ...prev, maxContextTokens: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
              </label>

              <label className="space-y-1">
                <span className="block text-2xs font-medium uppercase tracking-wide text-faint">
                  Threshold (%)
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={`Rotation threshold percent for ${persona.name}`}
                  value={rotation.thresholdPercent}
                  onChange={(event) =>
                    setRotation((prev) => ({ ...prev, thresholdPercent: event.target.value }))
                  }
                  className={INPUT_CLASS}
                />
              </label>
            </div>

            {rotation.error && (
              <p role="alert" className="text-xs text-destructive">
                {rotation.error}
              </p>
            )}

            <div className="flex items-center justify-end">
              <Button type="submit" size="sm" variant="secondary" disabled={rotation.evaluating}>
                {rotation.evaluating ? <ProcessingMark size="icon" tone="current" decorative /> : null}
                {rotation.evaluating ? "Evaluating…" : "Evaluate rotation"}
              </Button>
            </div>

            {rotation.decision && (
              <div
                data-testid={`rotation-result-${persona.id}`}
                className="rounded-lg border border-hairline bg-background/60 px-3 py-2 space-y-1"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={cn(
                      "tx-status-pill",
                      rotation.decision.shouldRotate ? "tx-pill-waiting" : "tx-pill-neutral",
                    )}
                  >
                    {rotation.decision.shouldRotate
                      ? `Rotate to Gen ${rotation.decision.nextGeneration}`
                      : `Stay on Gen ${rotation.decision.currentGeneration}`}
                  </span>
                  <span className="font-mono text-xs text-foreground">
                    {formatRotationPercent(rotation.decision.utilization)} used
                  </span>
                  <span className="text-2xs text-faint">
                    (threshold {formatRotationPercent(rotation.decision.thresholdRatio)} ·{" "}
                    {rotation.decision.remainingTokens.toLocaleString()} tokens remaining)
                  </span>
                </div>
                <p className="text-xs text-muted-foreground">{rotation.decision.reason}</p>
              </div>
            )}
          </form>
        )}
      </div>
    </article>
  );
}
