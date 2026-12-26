import { useEffect, useRef, useState } from "react";
import { Play } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { AUTOMATION_INPUT, AUTOMATION_LABEL, AUTOMATION_TEXTAREA, AUTOMATION_TOGGLE_ROW } from "@/components/automations/automationFormStyles";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { automationsApi, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { AutomationInput, AutomationPrecheck, PrecheckTrial } from "@/types/automations";

export const PRECHECK_DEFAULT_TIMEOUT = 60;
export const PRECHECK_MAX_TIMEOUT = 300;

const VERDICT: Record<PrecheckTrial["outcome"], string> = {
  nothingNew: "Nothing new: the run would end here, with no session and no model call.",
  proceed: "The run would go ahead, with this output under the prompt.",
  failed: "The run would fail without starting the agent.",
};

const OUTCOME_PILL: Record<PrecheckTrial["outcome"], { label: string; tone: string }> = {
  nothingNew: { label: "Nothing new", tone: "tx-pill-neutral" },
  proceed: { label: "Proceeds", tone: "tx-pill-success" },
  failed: { label: "Failed", tone: "tx-pill-error" },
};

/** A saved first check is usable only when it names a command. */
export function precheckReady(precheck: AutomationPrecheck | null | undefined): boolean {
  return !precheck || !!precheck.command.trim();
}

/**
 * The editor's optional "First check" (PRO-484): a shell command run before
 * the agent, in the folder the run would use, and a Try it that runs it once.
 */
export function PrecheckSection({ input, onChange, onTry, where, elsewhere }: {
  input: AutomationInput;
  onChange: (precheck: AutomationPrecheck | null) => void;
  /** Runs Try it somewhere else than the automation's folder (a bot's duty, PRO-471). */
  onTry?: (precheck: AutomationPrecheck) => Promise<PrecheckTrial>;
  /** Where the check runs, said under Try it, when it is not the automation's folder. */
  where?: string;
  /** The machine it runs on, when that is another computer: a command is not tried there from here. */
  elsewhere?: string;
}) {
  const precheck = input.precheck ?? null;
  const [trial, setTrial] = useState<PrecheckTrial | null>(null);
  const [trying, setTrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The timeout as typed: an empty field stays empty until it loses focus.
  const [timeoutText, setTimeoutText] = useState(String(precheck?.timeoutSeconds ?? PRECHECK_DEFAULT_TIMEOUT));
  const folderReady = input.workspace === "newWorktree" || !!input.sessionId;
  // A result belongs to the command, timeout and folder it ran with.
  const key = JSON.stringify([precheck?.command, precheck?.timeoutSeconds, input.projectPath, input.workspace, input.sessionId]);
  const latest = useRef(key);
  latest.current = key;

  useEffect(() => {
    setTrial(null);
    setError(null);
  }, [key]);

  useEffect(() => {
    if (precheck && Number(timeoutText) !== precheck.timeoutSeconds) setTimeoutText(String(precheck.timeoutSeconds));
    // Only an outside change (a reset) rewrites what is being typed.
  }, [precheck?.timeoutSeconds]);

  const setTimeoutFrom = (text: string) => {
    if (!precheck) return;
    const value = Math.round(Number(text));
    if (text.trim() && Number.isFinite(value)) onChange({ ...precheck, timeoutSeconds: Math.min(PRECHECK_MAX_TIMEOUT, Math.max(1, value)) });
  };

  const tryIt = async () => {
    if (!precheck || !precheck.command.trim()) return;
    const asked = key;
    setTrying(true);
    setError(null);
    setTrial(null);
    try {
      const result = onTry ? await onTry(precheck) : await automationsApi.tryPrecheck({ projectPath: input.projectPath, workspace: input.workspace, sessionId: input.sessionId ?? null, precheck });
      if (latest.current === asked) setTrial(result);
    } catch (cause) {
      if (latest.current === asked) setError(errorMessage(cause));
    } finally {
      setTrying(false);
    }
  };

  return (
    <div className="col-span-2 flex flex-col gap-3 border-t border-hairline pt-3.5" data-testid="automation-precheck">
      <label className={cn(AUTOMATION_TOGGLE_ROW, "col-span-1")}>
        <span className="min-w-0">
          <span className="block font-medium text-foreground">First check</span>
          <span className="text-faint">A shell command run before the agent. Prints nothing: “nothing new”, no session. Prints something: the agent gets it with the prompt. Fails or times out: the run fails.</span>
        </span>
        <Switch
          aria-label="Run a first check"
          checked={!!precheck}
          onCheckedChange={(on) => {
            setTimeoutText(String(PRECHECK_DEFAULT_TIMEOUT));
            onChange(on ? { command: "", timeoutSeconds: PRECHECK_DEFAULT_TIMEOUT } : null);
          }}
        />
      </label>
      {precheck && (
        <div className="flex flex-col gap-3 rounded-xl border border-hairline bg-card/40 p-3.5">
          <label className={AUTOMATION_LABEL}>
            Command
            <textarea
              value={precheck.command}
              aria-invalid={!precheck.command.trim() || undefined}
              onChange={(event) => onChange({ ...precheck, command: event.target.value })}
              rows={2}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              className={cn(AUTOMATION_TEXTAREA, "px-3 py-2 font-mono text-xs")}
              placeholder="gh pr list --search 'review-requested:@me' --json number,title --jq '.[] | .title'"
            />
          </label>
          <div className="flex flex-wrap items-end gap-3">
            <label className={`${AUTOMATION_LABEL} w-40`}>
              Timeout (seconds)
              <input
                type="number"
                min={1}
                max={PRECHECK_MAX_TIMEOUT}
                value={timeoutText}
                onChange={(event) => {
                  setTimeoutText(event.target.value);
                  setTimeoutFrom(event.target.value);
                }}
                onBlur={() => setTimeoutText(String(precheck.timeoutSeconds))}
                className={AUTOMATION_INPUT}
              />
            </label>
            {!elsewhere && <Button
              variant="secondary"
              size="sm"
              className="h-9 rounded-full px-3.5"
              disabled={trying || !precheck.command.trim() || (!onTry && (!input.projectPath || !folderReady))}
              onClick={() => void tryIt()}
            >
              {trying ? <><ProcessingMark tone="current" decorative className="size-3.5" /> Trying…</> : <><Play className="size-3" /> Try it</>}
            </Button>}
            <span className="min-w-0 flex-1 pb-2 text-2xs text-faint">
              {elsewhere && `Runs on ${elsewhere}; it cannot be tried from here. `}
              {where ?? (input.workspace === "session" ? "Runs in the chosen session's folder." : "Runs in the project folder, not in the run's new worktree.")}
            </span>
          </div>
          {/* A duty's Try it is guarded (PRO-471): its error can offer a restart, after which it is tried again. */}
          {error && (onTry
            ? <MachineHostError error={error} onRestarted={() => { setError(null); void tryIt(); }} onFailed={setError} />
            : <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>)}
          {trial && <PrecheckTrialResult trial={trial} />}
        </div>
      )}
    </div>
  );
}

function PrecheckTrialResult({ trial }: { trial: PrecheckTrial }) {
  const { result } = trial;
  const pill = OUTCOME_PILL[trial.outcome];
  const facts = [
    result.exitCode != null ? `exit ${result.exitCode}` : result.timedOut ? "timed out" : null,
    `${(result.durationMs / 1000).toFixed(1)} s`,
    result.truncated ? "output cut short" : null,
  ].filter(Boolean).join(" · ");
  return (
    <div role="status" aria-label="First check result" className="min-w-0 rounded-xl border border-hairline bg-well/80 px-3.5 py-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className={cn("tx-status-pill text-2xs", pill.tone)}>{pill.label}</span>
        <span className="text-2xs tabular-nums text-faint">{facts}</span>
      </div>
      <div className={cn("mt-1.5 font-medium", trial.outcome === "failed" ? "text-destructive" : "text-foreground")}>{VERDICT[trial.outcome]}</div>
      {trial.reason && <div className="mt-0.5 text-destructive">{trial.reason}</div>}
      {result.stdoutTail.trim() ? (
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-background/60 px-2.5 py-2 font-mono text-2xs text-foreground scrollbar-thin">
          {result.stdoutTail}
        </pre>
      ) : (
        <div className="mt-2 text-2xs text-faint">It printed nothing.</div>
      )}
      {result.stderrTail.trim() && (
        <pre className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-background/40 px-2.5 py-2 font-mono text-2xs text-muted-foreground scrollbar-thin">
          {result.stderrTail}
        </pre>
      )}
    </div>
  );
}
