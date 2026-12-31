import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight } from "@/icons";
import { Button } from "@/components/ui/button";
import { FoldBody } from "@/components/ui/Fold";
import { Facts, Notice, Section } from "@/components/ui/page";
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
    <Section
      fold
      defaultOpen={defaultExpanded}
      onOpenChange={setExpanded}
      title="Persona templates"
      note="Built-in patterns to look at; nothing here runs"
      data-testid="resident-personas-section"
    >
      <p className="max-w-[70ch] text-body text-muted-foreground">
        How a resident agent could be set up: when it wakes, what it may touch, and when it starts a fresh conversation. You can try the numbers here.
        {botsOn && <> For teammates that really run, with memory and duties, <button type="button" data-testid="resident-personas-open-bots" onClick={() => showBotsTeam()} className="text-link underline-offset-4 hover:underline">open Bots</button>.</>}
      </p>
      {error && (
        <div data-testid="resident-personas-error">
          <Notice tone="failed" className="mt-3" action={<Button size="sm" variant="secondary" busy={loading} onClick={() => void refresh()}>Try again</Button>}>{error}</Notice>
        </div>
      )}
      {loading && personas.length === 0 && !error && <p role="status" className="mt-3 text-body text-muted-foreground" data-testid="resident-personas-loading">Reading the templates…</p>}
      {expanded && !loading && personas.length === 0 && !error && <p className="mt-3 text-body text-muted-foreground" data-testid="resident-personas-empty">There are no templates.</p>}
      {personas.length > 0 && (
        <div className="mt-2 divide-y divide-hairline">
          {personas.map((persona) => <PersonaCard key={persona.id} persona={persona} habitOccurrences={habitOccurrences} />)}
        </div>
      )}
    </Section>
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

  const { operatorScope: scope, heartbeat } = persona;
  const field = (key: "usedTokens" | "maxContextTokens" | "thresholdPercent", label: string, spoken: string, inputMode: "numeric" | "decimal" = "numeric") => (
    <label className="flex flex-col gap-1 text-body text-muted-foreground">
      {label}
      <input
        type="text"
        inputMode={inputMode}
        aria-label={`${spoken} for ${persona.name}`}
        value={rotation[key]}
        onChange={(event) => setRotation((prev) => ({ ...prev, [key]: event.target.value }))}
        className="tx-field h-8 w-full rounded-[10px] bg-transparent px-2.5 font-mono text-code text-foreground outline-none"
      />
    </label>
  );

  return (
    <article data-testid="resident-persona-card" data-persona-id={persona.id} className="py-5">
      <h3 className="text-body font-medium text-foreground">{persona.name}</h3>
      <p className="mt-0.5 max-w-[70ch] text-support text-muted-foreground">{persona.role}</p>
      <Facts
        className="mt-3 text-body"
        facts={[
          { label: "Model", value: <span className="font-mono">{persona.model}</span> },
          { label: "Wakes", value: heartbeat.enabled ? `Every ${heartbeat.intervalMinutes} minutes. Late by up to ${heartbeat.missedBeatGraceMinutes} is fine; after failures it waits up to ${heartbeat.maxBackoffMinutes}.` : "Only for its habits" },
          {
            label: "May touch",
            value: (
              <span data-testid={`operator-scope-badge-${persona.id}`}>
                {!scope.enabled ? "Nothing through /operator" : <>
                  {scope.allowedTools.length ? <span className="font-mono">{scope.allowedTools.join(", ")}</span> : "No tools"} in {scope.allowedRepoPaths.length ? <span className="font-mono">{scope.allowedRepoPaths.join(", ")}</span> : "no folder"}, {scope.maxConcurrentSessions} at once{scope.denyDestructive ? ". Destructive commands are blocked" : ""}
                </>}
              </span>
            ),
          },
          { label: "Starts afresh", value: `At ${thresholdPct}% of its context, keeping the last ${persona.rotationPolicy.keepRecentExchanges} exchanges` },
        ]}
      />

      {persona.habits.length > 0 && (
        <ul className="mt-4 flex flex-col gap-3" aria-label={`${persona.name} habits`}>
          {persona.habits.map((habit) => {
            const occ = habitOccurrences[`${persona.id}:${habit.id}`];
            return (
              <li key={habit.id} data-testid={`habit-row-${habit.id}`} className="border-s border-hairline-strong ps-3">
                <p className="text-body font-medium text-foreground">{habit.name}{!habit.enabled && <span className="font-normal text-faint"> · off at first</span>}</p>
                <p className="mt-0.5 text-support text-muted-foreground">{habit.prompt}</p>
                <p className="mt-0.5 text-support text-faint" data-testid={`habit-occurrences-${habit.id}`}>
                  <span className="font-mono">{habit.cronExpression}</span> {habit.timezone}
                  {occ?.loading ? " · working out when" : occ?.error ? <span className="text-destructive"> · {occ.error}</span> : occ?.items.length ? ` · would run ${occ.items.map(formatHabitOccurrence).join(", then ")}` : " · no run ahead"}
                </p>
              </li>
            );
          })}
        </ul>
      )}

      <Button size="sm" variant="ghost" className="-ms-2.5 mt-3" aria-expanded={rotationOpen} aria-label={`Preview context rotation for ${persona.name}`} onClick={() => setRotationOpen((open) => !open)}>
        <ChevronRight className={cn("transition-transform duration-150", rotationOpen && "rotate-90")} /> Try when it starts afresh
      </Button>
      <FoldBody open={rotationOpen} lazy className="p-1">
        <form onSubmit={(event) => void handleEvaluateRotation(event)} data-testid={`rotation-preview-${persona.id}`} className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-3 @min-[480px]/page:grid-cols-3">
            {field("usedTokens", "Used tokens", "Used tokens")}
            {field("maxContextTokens", "Context limit", "Context limit")}
            {field("thresholdPercent", "Starts afresh at (%)", "Rotation threshold percent", "decimal")}
          </div>
          {rotation.error && <p role="alert" className="text-body text-destructive">{rotation.error}</p>}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" size="sm" variant="secondary" busy={rotation.evaluating}>Work it out</Button>
            {rotation.decision && (
              <div data-testid={`rotation-result-${persona.id}`} className="min-w-0 flex-1 basis-60 text-support text-muted-foreground">
                <span className="font-medium text-foreground">{rotation.decision.shouldRotate ? `Rotate to Gen ${rotation.decision.nextGeneration}` : `Stay on Gen ${rotation.decision.currentGeneration}`}</span>
                {" · "}{formatRotationPercent(rotation.decision.utilization)} used of a {formatRotationPercent(rotation.decision.thresholdRatio)} limit, {rotation.decision.remainingTokens.toLocaleString()} tokens left. {rotation.decision.reason}
              </div>
            )}
          </div>
        </form>
      </FoldBody>
    </article>
  );
}
