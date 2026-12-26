import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CircleAlert, Copy, RefreshCw } from "@/icons";
import { Button } from "@/components/ui/button";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { automationsApi, errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { machineAutomationReadiness } from "@/lib/machineAutomations";
import { isMachineKey } from "@/types/target";
import type { AutomationInput, AutomationReadiness } from "@/types/automations";

export interface ReadinessState {
  report: AutomationReadiness | null;
  checking: boolean;
  error: string | null;
  /** Something is plainly missing: the automation cannot be switched on. */
  held: boolean;
  check: () => void;
}

/** Asks the computer the automation runs on again whenever what it needs changes. */
export function useAutomationReadiness(input: AutomationInput, open: boolean): ReadinessState {
  // With the project it is about: until the next one is in, another project has none.
  const [answer, setAnswer] = useState<{ projectPath: string; report: AutomationReadiness } | null>(null);
  const report = answer?.projectPath === input.projectPath ? answer.report : null;
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(input);
  latest.current = input;
  const asked = useRef(0);
  const needs = JSON.stringify([
    input.projectPath,
    input.harness,
    input.mode,
    !!input.issueTrigger,
    input.eventTrigger?.source.kind ?? null,
    !!(input.pipeline?.autoMerge || input.pipeline?.resolveConflicts || input.pipeline?.trial),
    !!input.tickets,
  ]);
  const check = useCallback(async () => {
    const mine = ++asked.current;
    if (!latest.current.projectPath || !latest.current.harness) {
      setAnswer(null);
      return;
    }
    setChecking(true);
    setError(null);
    try {
      const asking = latest.current;
      const next = await (isMachineKey(asking.projectPath) ? machineAutomationReadiness(asking) : automationsApi.readiness(asking));
      if (mine === asked.current) setAnswer({ projectPath: asking.projectPath, report: next });
    } catch (cause) {
      if (mine === asked.current) {
        setAnswer(null);
        setError(errorMessage(cause));
      }
    } finally {
      if (mine === asked.current) setChecking(false);
    }
  }, []);
  useEffect(() => {
    if (!open) return;
    setAnswer(null);
    const timer = window.setTimeout(() => void check(), 250);
    return () => {
      asked.current++;
      setChecking(false);
      window.clearTimeout(timer);
    };
  }, [open, needs, check]);
  return { report, checking, error, held: report ? !report.ready : false, check: () => void check() };
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-1.5 flex min-w-0 items-center gap-1.5">
      <code className="min-w-0 flex-1 truncate rounded-lg border border-hairline bg-background/60 px-2 py-1 font-mono text-2xs text-foreground">{text}</code>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? "Copied" : `Copy ${text}`}
        onClick={() => void copyText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
        }, () => undefined)}
      >
        {copied ? <Check /> : <Copy />}
      </Button>
    </span>
  );
}

/** Said of the project's Autopilot settings, and mended there. */
const AUTOPILOT_ITEMS = ["trial", "personMerges"];

/** The note leads to the Autopilot settings itself, so they need no second button. */
export function leadsToAutopilot(state: ReadinessState): boolean {
  return !!state.report?.items.some((item) => AUTOPILOT_ITEMS.includes(item.id));
}

/** What is missing on the computer an automation runs on, and what mends it. Nothing while all is there. */
export function AutomationReadinessNote({ state, place, onAutopilot }: { state: ReadinessState; place: string; onAutopilot?: () => void }) {
  const items = (state.report?.items ?? []).filter((item) => item.standing !== "ready");
  if (state.checking && !state.report) {
    return (
      <p role="status" className="mt-2 flex items-center gap-1.5 text-2xs text-faint">
        <ProcessingMark tone="current" decorative className="size-3" /> Checking what {place} has…
      </p>
    );
  }
  if (state.error) {
    return (
      <p role="note" className="mt-2 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
        Could not check what {place} has: {state.error}
        <Button type="button" variant="ghost" size="xs" onClick={state.check}>Check again</Button>
      </p>
    );
  }
  if (!items.length) return null;
  return (
    <section
      aria-label={state.held ? `${place} is not ready` : `About ${place}`}
      data-testid="automation-readiness"
      className={cn("mt-3 rounded-xl border px-3.5 py-3 text-xs", state.held ? "border-warning/30 bg-warning/10" : "border-hairline bg-well/80")}
    >
      <div className="flex flex-wrap items-center gap-2">
        {state.held && <CircleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />}
        <span className="min-w-0 flex-1 font-medium text-foreground">
          {state.held ? `${place} is not ready for this yet. You can save it switched off.` : `Good to know about ${place}`}
        </span>
        <Button type="button" variant="ghost" size="xs" disabled={state.checking} onClick={state.check}>
          {state.checking ? <ProcessingMark tone="current" decorative className="size-3" /> : <RefreshCw />} Check again
        </Button>
      </div>
      <ul className="mt-2 flex flex-col gap-2.5">
        {items.map((item) => (
          <li key={item.id} className="min-w-0 leading-relaxed text-muted-foreground">
            <span className={cn(item.standing === "missing" && "text-foreground")}>{item.text}</span>
            {onAutopilot && AUTOPILOT_ITEMS.includes(item.id) && <Button type="button" variant="outline" size="xs" className="mt-1.5 flex" onClick={onAutopilot}>Autopilot settings</Button>}
            {item.commands?.map((command) => <Command key={command} text={command} />)}
          </li>
        ))}
      </ul>
    </section>
  );
}
