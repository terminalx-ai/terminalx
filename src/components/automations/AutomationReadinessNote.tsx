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
  /** The answer is still on its way: whoever saves now waits for `settled`. */
  waiting: () => boolean;
  /** Whether something is plainly missing, once the computer has answered. An unanswered check holds nothing. */
  settled: () => Promise<boolean>;
}

/** Why it was not saved, without the code a local refusal starts with. */
export function saveProblem(cause: unknown): string {
  return errorMessage(cause).replace(/^internal: /, "");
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
  const timer = useRef<number | undefined>(undefined);
  /** What was asked last, until the next change: null while nothing has been asked about these needs. */
  const asking = useRef<{ answer: Promise<boolean>; done: boolean } | null>(null);
  const needs = JSON.stringify([
    input.projectPath,
    input.harness,
    input.mode,
    !!input.issueTrigger,
    input.eventTrigger?.source.kind ?? null,
    !!(input.pipeline?.autoMerge || input.pipeline?.resolveConflicts || input.pipeline?.trial),
    !!input.tickets,
  ]);
  const ask = useCallback(async (): Promise<boolean> => {
    const mine = ++asked.current;
    const about = latest.current;
    if (!about.projectPath || !about.harness) {
      setAnswer(null);
      return false;
    }
    setChecking(true);
    setError(null);
    try {
      const next = await (isMachineKey(about.projectPath) ? machineAutomationReadiness(about) : automationsApi.readiness(about));
      if (mine === asked.current) setAnswer({ projectPath: about.projectPath, report: next });
      return next ? !next.ready : false;
    } catch (cause) {
      if (mine === asked.current) {
        setAnswer(null);
        setError(errorMessage(cause));
      }
      return false;
    } finally {
      if (mine === asked.current) setChecking(false);
    }
  }, []);
  const check = useCallback((): Promise<boolean> => {
    window.clearTimeout(timer.current);
    const mine = { answer: ask(), done: false };
    asking.current = mine;
    void mine.answer.then(() => { mine.done = true; });
    return mine.answer;
  }, [ask]);
  useEffect(() => {
    if (!open) return;
    setAnswer(null);
    timer.current = window.setTimeout(() => void check(), 250);
    return () => {
      asked.current++;
      asking.current = null;
      setChecking(false);
      window.clearTimeout(timer.current);
    };
  }, [open, needs, check]);
  return {
    report,
    checking,
    error,
    held: report ? !report.ready : false,
    check: () => void check(),
    waiting: () => open && !asking.current?.done,
    settled: () => asking.current?.answer ?? check(),
  };
}

function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="mt-1.5 flex min-w-0 items-center gap-1.5">
      <code className="min-w-0 flex-1 truncate rounded-lg border border-hairline bg-background/60 px-2 py-1 font-mono text-xs text-foreground">{text}</code>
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
export function AutomationReadinessNote({ state, place, onAutopilot, onTrust }: { state: ReadinessState; place: string; onAutopilot?: () => void; /** To where the agent asks whether to trust the project. */ onTrust?: () => void }) {
  const items = (state.report?.items ?? []).filter((item) => item.standing !== "ready");
  if (state.checking && !state.report) {
    return (
      <p role="status" className="mt-2 flex items-center gap-1.5 text-xs text-faint">
        <ProcessingMark tone="current" decorative className="size-3" /> Checking what {place} has…
      </p>
    );
  }
  if (state.error) {
    return (
      <p role="note" className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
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
      data-tone={state.held ? "attention" : undefined}
      className={"tx-notice mt-3 rounded-xl px-3.5 py-3 text-xs"}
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
            {onTrust && item.id === "trust" && <Button type="button" variant="outline" size="xs" className="mt-1.5 flex" onClick={onTrust}>Start a session there</Button>}
            {item.commands?.map((command) => <Command key={command} text={command} />)}
          </li>
        ))}
      </ul>
    </section>
  );
}
