import { setCloudPipelineResolveConflicts } from "@/lib/cloudPipelines";
import { actionInstructions, primeSharedPrompts } from "@/lib/sharedSetups";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Check, ChevronRight, CircleAlert, Cloud, CornerUpLeft, ExternalLink, GitMerge, GitPullRequest, MessageSquare, Pause, RotateCw } from "@/icons";
import { StatusPinwheel, ProcessingMark } from "@/components/ui/StatusPinwheel";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Fold } from "@/components/ui/Fold";
import { StateWord } from "@/components/ui/page";
import { CheckLogView, PipelineCheckList, webUrl } from "@/components/changes/PrChecks";
import { errorMessage, gh } from "@/lib/api";
import { cn } from "@/lib/cn";
import { findCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { openCloudSession } from "@/lib/cloudDashboard";
import { lookAtCloudPipeline } from "@/lib/cloudPipelines";
import type { ChangedFile } from "@/types/session";
import type { ChangeRange } from "@/lib/changes";
import { chooseInApp } from "@/lib/confirm";
import { openReviewStack } from "@/lib/editors";
import { localGitSource } from "@/lib/gitSource";
import { hasActionsLog, sendFailedChecks } from "@/lib/fixCheckErrors";
import { actOnAnyPipeline, actOnPipeline, canFixChecks, ciFixButtons, ciFixing, ciFixOutcome, ciFixStop, checksFailedDetail, checksHeadline, countOf, inTrial, fixChecksOf, pipelineActions, pipelineChecksView, pipelineHeadline, pipelineSettings, pipelineStateWordTone, pipelineSteps, requiredChecksLine, reviewChecksLine, setPipelineAutoMerge, setPipelineFixChecks, setPipelineResolveConflicts, trialLine, trialOutcome, TRIAL_RUN_HELD, type PipelineStep, type PipelineTone } from "@/lib/issuePipeline";
import { selectSession, useSessionStore } from "@/lib/sessions";
import { relativeTime } from "@/lib/time";
import type { CiFix, CiFixAction, FindingSeverity, IssuePipeline, PipelineAction, PipelineFinding } from "@/types/issuePipeline";

const TONE_DOT: Record<PipelineTone, string> = {
  add: "bg-add",
  warning: "bg-warning",
  info: "bg-info",
  merged: "bg-merged",
  faint: "bg-faint",
  failed: "bg-destructive",
};

const TONE_TEXT: Record<PipelineTone, string> = {
  add: "text-add",
  warning: "text-warning",
  info: "text-foreground",
  merged: "text-merged",
  faint: "text-muted-foreground",
  failed: "text-foreground",
};

/** Where a pipeline stands: a dot in the state's colour and two or three words, small enough for a header or a list row. */
export function PipelineStatus({
  pipeline,
  className,
  dotClassName,
  iconClassName,
  labelClassName,
  lead,
  headline: given,
}: {
  pipeline: IssuePipeline;
  className?: string;
  dotClassName?: string;
  /** Applied to the working pinwheel in place of `-m-[3px]` + `dotClassName`, so fixed-height yielding chips stay vertically centered. */
  iconClassName?: string;
  /** The words as one label, so a tight header can cut them with an ellipsis while the dot stays. */
  labelClassName?: string;
  /** Words before the status inside that label, such as the session's part in the pipeline. */
  lead?: ReactNode;
  /** Said instead of the pipeline's own headline, where the page knows more. */
  headline?: { label: string; tone: PipelineTone };
}) {
  const headline = given ?? pipelineHeadline(pipeline);
  return (
    <span className={cn("flex items-center gap-1.5 text-support font-medium", TONE_TEXT[headline.tone], className)}>
      {headline.tone === "info"
        ? <StatusPinwheel state="working" decorative className={iconClassName ? cn("size-3 shrink-0", iconClassName) : cn("-m-[3px] size-3", dotClassName)} />
        : <span className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[headline.tone], dotClassName)} />}
      <span className={labelClassName}>
        {lead}
        {headline.label}
      </span>
    </span>
  );
}

/** When something was read, as a sentence says it: "a moment ago", "5m ago", "on Oct 12". */
function readWhen(at: number): string {
  const when = relativeTime(new Date(at).toISOString());
  if (when === "now") return "a moment ago";
  return /^\d+[mhd]$/.test(when) ? `${when} ago` : `on ${when}`;
}

function StepGlyph({ status, failed }: { status: PipelineStep["status"]; failed?: boolean }) {
  if (status === "done") return <Check className="size-3 text-add" aria-label="done" />;
  if (status === "current") return <ProcessingMark state="processing" tone="info" label="in progress" className="size-3" />;
  if (status === "attention") return <CircleAlert className={cn("size-3", failed ? "text-destructive" : "text-warning")} aria-label="needs you" />;
  if (status === "stopped") return <Pause className="size-3 text-faint" aria-label="stopped" />;
  return <span aria-hidden>·</span>;
}

const SEVERITY_TONE: Record<FindingSeverity, string> = {
  critical: "bg-destructive/15 text-destructive",
  high: "bg-destructive/15 text-destructive",
  medium: "bg-warning/15 text-warning",
  low: "bg-veil-raised text-muted-foreground",
  nit: "bg-veil-raised text-faint",
};

const SEVERITY_ORDER: FindingSeverity[] = ["critical", "high", "medium", "low", "nit"];

function Finding({ finding }: { finding: PipelineFinding }) {
  const place = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}` : null;
  return (
    <li className="flex items-start gap-2 text-body">
      <span className={cn("mt-px shrink-0 rounded px-1 py-px text-support font-medium", SEVERITY_TONE[finding.severity])}>
        {finding.severity}
        {finding.security ? " · security" : ""}
      </span>
      <span className="min-w-0">
        <span className="text-foreground">{finding.title}</span>
        {place && <span className="ml-1.5 break-all font-mono text-support text-faint">{place}</span>}
        {finding.detail && <span className="mt-0.5 block whitespace-pre-wrap text-muted-foreground">{finding.detail}</span>}
      </span>
    </li>
  );
}

/** The time, again each half minute while `ticking`: the check list's clocks move without asking GitHub anything. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

/**
 * The failed required checks' names, said once: "check", "check and lint".
 */
function namesOf(checks: { name: string }[]): string {
  const names = checks.map((check) => check.name);
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What a commit that was not pushed changes, read in the author's checkout:
 * it is nowhere else. `files` is null until it is read, and `error` says why
 * it cannot be, which is also why nobody can approve it.
 */
function useUnpushedChange(cwd: string | null, base: string | undefined, head: string | undefined): { files: ChangedFile[] | null; error: string | null } {
  const key = head ? `${cwd}\0${base}\0${head}` : null;
  const [read, setRead] = useState<{ key: string; files: ChangedFile[] | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!key || !cwd || !base || !head) return;
    let current = true;
    localGitSource(cwd).changesBetween(base, head, false).then(
      (files) => { if (current) setRead(files.length ? { key, files, error: null } : { key, files: null, error: "it holds no changes." }); },
      (cause) => { if (current) setRead({ key, files: null, error: errorMessage(cause) }); },
    );
    return () => { current = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!key) return { files: null, error: null };
  if (!cwd) return { files: null, error: "the author session is not on this computer." };
  return read?.key === key ? read : { files: null, error: null };
}

/** The fixes a run has made for failed checks, and those it may still make. A summary is the author's own words. */
function CiFixes({ ciFix, limit, working }: { ciFix: CiFix; limit: number; working: boolean }) {
  const made = [...(ciFix.history ?? [])].sort((a, b) => a.round - b.round);
  const current = working && !made.some(({ round }) => round === ciFix.round);
  const used = Math.max(ciFix.round, ...made.map(({ round }) => round), 0);
  return (
    <section aria-label="CI fixes" data-testid="pipeline-ci-fixes" className="min-w-0 rounded-lg bg-well text-body">
      <div className="flex items-baseline justify-between gap-2 px-3 py-2"><span className="font-medium">CI fixes</span><span className="text-support text-muted-foreground">{used} of {ciFix.maxRounds || limit} used</span></div>
      {(made.length > 0 || current) && <ol className="divide-y divide-hairline border-t border-hairline">
        {made.map((fix) => (
          <li key={fix.round} className="flex min-w-0 items-baseline gap-2 px-3 py-2">
            <span className="shrink-0 tabular-nums text-faint">{fix.round}</span>
            <span className="min-w-0 flex-1 truncate" title={fix.summary ?? undefined}>{fix.summary || (fix.pushed ? `Pushed ${fix.pushed.slice(0, 7)}` : `For ${namesOf(fix.checks.map((name) => ({ name })))}`)}</span>
            <span className={cn("shrink-0", fix.outcome === "failed" ? "text-destructive" : fix.outcome === "passed" ? "text-add" : "text-muted-foreground")}>{ciFixOutcome(fix) ?? (working && fix.round === ciFix.round ? "In progress" : "")}</span>
          </li>
        ))}
        {current && <li className="flex min-w-0 items-baseline gap-2 px-3 py-2">
          <span className="shrink-0 tabular-nums text-faint">{ciFix.round}</span>
          <span className="min-w-0 flex-1 truncate">For {namesOf(ciFix.checks.map((name) => ({ name })))}</span>
          <span className="shrink-0 text-muted-foreground">In progress</span>
        </li>}
      </ol>}
    </section>
  );
}

/** Folded disclosure showing the failing reproduction test recorded before changing code. */
function ReproFold({ reproduction }: { reproduction: NonNullable<IssuePipeline["reproduction"]> }) {
  return (
    <Fold
      testId="pipeline-repro-fold"
      label={
        <span className="inline-flex min-w-0 items-baseline gap-2">
          <span>See the failing test</span>
          <span className="truncate font-mono text-faint">{reproduction.reproLocation}</span>
        </span>
      }
    >
      <div className="ps-4 pt-1.5">
        <p className="text-support text-muted-foreground">{reproduction.reproSummary}</p>
        {reproduction.reproOutput && (
          <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap font-mono text-code text-muted-foreground">{reproduction.reproOutput}</pre>
        )}
      </div>
    </Fold>
  );
}

/** Single-line quiet stage rail with no colored progress bars and no sub-labels. */
function QuietStageRail({ steps }: { steps: PipelineStep[] }) {
  return (
    <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body" aria-label="Stages">
      {steps.map((step, index) => (
        <li
          key={step.stage}
          aria-current={step.status === "current" || step.status === "attention" ? "step" : undefined}
          className={cn(
            "inline-flex items-center",
            index > 0 && "before:me-2 before:text-faint before:content-['·']",
            step.status === "current" || step.status === "attention"
              ? "font-medium text-foreground"
              : step.status === "done"
                ? "text-muted-foreground"
                : "text-faint",
          )}
        >
          {step.status === "done" ? `✓ ${step.label}` : step.label}
        </li>
      ))}
    </ol>
  );
}

/**
 * One issue's pipeline on the issue page: the stage it is at and why, the
 * switch that lets it merge by itself, the reviewer's open findings, and the
 * record of everything that happened, with links to the sessions and the
 * pull request. A cloud workspace's pipeline has no switch: it stops at
 * Ready to merge, and Merge here uses the reader's own GitHub sign-in.
 */
export function IssuePipelinePanel({ pipeline }: { pipeline: IssuePipeline }) {
  const store = useSessionStore();
  const catalog = useCloudCatalog();
  const [busy, setBusy] = useState<PipelineAction | CiFixAction | "autoMerge" | "fixChecks" | "resolveConflicts" | "sendFailure" | "rerun" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [askingChanges, setAskingChanges] = useState(false);
  const [planFeedback, setPlanFeedback] = useState("");

  const place = pipeline.place ?? null;
  const project = store.projects.find((value) => value.path === pipeline.projectPath) ?? null;
  const settings = pipelineSettings(project);
  const steps = pipelineSteps(pipeline);
  const { primary, secondary } = pipelineActions(pipeline);
  // A cloud workspace's sessions are its runtime's: they open from their keys, listed here or not.
  const hasSession = (id: string | null | undefined) => id != null && (place != null || store.sessions.some((session) => session.id === id));
  const openSession = (id: string, tabId?: string) => (place ? openCloudSession(id, tabId) : selectSession(id));
  const authorHere = hasSession(pipeline.author.sessionId);
  const reviewerHere = pipeline.reviewer != null && hasSession(pipeline.reviewer.sessionId);
  const workspace = place ? findCloudWorkspace(catalog, place.orgId, place.workspaceId)?.workspace ?? null : null;
  const asleep = workspace != null && workspace.state !== "ready";
  const findings = [...(pipeline.verdict?.findings ?? [])].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  const checksLine = reviewChecksLine(pipeline.verdict);
  const done = pipeline.state === "merged";
  const trial = inTrial(pipeline);
  // A run that left Trial goes on as any other; what Trial said is told again once its pull request ended.
  const trialWords = trial || trialOutcome(pipeline)
    ? [trialLine(pipeline) ?? (done ? null : "This run is in Trial. Autopilot stops at Ready to merge and records what Auto would have done."), trialOutcome(pipeline)].filter(Boolean).join(" ")
    : null;
  const now = useNow(pipeline.checks != null && pipeline.state === "waiting");
  const checks = pipelineChecksView(pipeline, now);
  const failedChecks = checks?.outcome === "failed" ? checks.failing : [];
  // Stopped fixing: the engine says why and what a person can do. A cloud workspace fixes no checks.
  const stop = place ? null : ciFixStop(pipeline);
  const stopButtons = stop && !pipeline.ciFix?.allowed ? ciFixButtons(stop) : [];
  // Running the check again comes before a fix where the code may not be at fault.
  const fixLater = stop?.kind === "unreadable" || stop?.kind === "notCode";
  const fixing = place ? null : ciFixing(pipeline);
  // Once a fix is pushed there is only the next one to stop, and with the switch off there is none.
  const pushedFix = fixing?.phase === "waiting";
  const canStopFixing = fixing != null && (!pushedFix || !!pipeline.fixChecks);
  const fixLimit = pipeline.ciFix?.maxRounds || fixChecksOf(settings).maxRounds;
  // Each failed Actions run once, as the pull request panel re-runs them.
  const failedRuns = [...new Map(failedChecks.filter(hasActionsLog).map((check) => [check.actions!.runId, check])).values()];
  const runUrl = failedChecks.map((check) => webUrl(check.url)).find(Boolean) ?? null;
  const authorCwd = store.sessions.find((session) => session.id === pipeline.author.sessionId)?.cwd ?? null;
  // The words stay where there is no list, and where the list cannot say what is awaited (workflow evidence).
  const unpushed: ChangeRange | null = stop?.commit && pipeline.ciFix ? { base: pipeline.ciFix.commit, head: stop.commit } : null;
  const change = useUnpushedChange(authorCwd, unpushed?.base, unpushed?.head ?? undefined);
  const guarded = stopButtons.some(({ action }) => action === "approveCiFix");
  /** From the commit whose checks failed to the one not pushed, as the guard read it, opened on a file its reason names. */
  const reviewChange = () => {
    if (!change.files || !unpushed || !authorCwd) return;
    const file = change.files.find(({ path }) => stop!.text.includes(path)) ?? change.files[0];
    openSession(pipeline.author.sessionId, pipeline.author.tabId);
    openReviewStack(pipeline.author.sessionId, authorCwd, file.path, { scope: "turn", range: unpushed, turnLabel: `Not pushed ${unpushed.head!.slice(0, 7)}` });
  };
  const showNote = pipeline.note && (!checks || fixing || (checks.outcome === "waiting" ? checks.counts.waiting === 0 : checks.outcome === "stalled"));

  const run = useCallback(
    async (what: PipelineAction | CiFixAction | "autoMerge" | "fixChecks" | "resolveConflicts" | "sendFailure" | "rerun", work: () => Promise<unknown>) => {
      setBusy(what);
      setError(null);
      setNotice(null);
      try {
        const said = await work();
        if (typeof said === "string") setNotice(said);
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  // Opening the issue is a reason to look at its pull request now, rather
  // than at the next pass. A look that fails changes nothing and says nothing.
  const { id, stage, state } = pipeline;
  const watchesPullRequest = stage === "merge" && state !== "merged" && state !== "stopped";
  useEffect(() => {
    // Once per issue opened, not once per change to it. A cloud workspace is asked only while it runs.
    if (watchesPullRequest) void (place ? lookAtCloudPipeline(pipeline) : actOnPipeline(id, "refresh")).catch(() => {});
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const reviewButton = unpushed && stopButtons.some(({ commit }) => commit) && (
    <Button key="review" size="sm" variant={guarded ? "accent" : "outline"} disabled={!change.files} title={`Opens what commit ${unpushed.head!.slice(0, 7)} changes, in the author session's right panel.`} onClick={reviewChange}>Review the change</Button>
  );
  const ciFixButtonRow = stopButtons.map(({ action, label, title, commit }, index) => (
    <Button key={action} size="sm" variant={index === 0 && !fixLater && !guarded ? "accent" : "outline"} title={title}
      // Nobody pushes past the guard what cannot be looked at.
      disabled={busy != null || (action === "approveCiFix" && !change.files)}
      onClick={() => void run(action, async () => {
        // Past the guard: the one push that is asked about, because a changed workflow runs as soon as it is there.
        if (action === "approveCiFix") {
          const answer = await chooseInApp({ title: `Push commit ${commit!.slice(0, 7)}?`, body: `${stop!.text} Workflow changes run on GitHub as soon as they are pushed.`, action: "Push it", alternative: "Review the change" });
          if (answer === "alternative") reviewChange();
          if (answer !== "action") return;
        }
        const updated = await actOnPipeline(pipeline.id, action, commit);
        if (commit) return !ciFixStop(updated) && updated.stage === "review" && updated.state === "working" ? `Commit ${commit.slice(0, 7)} was pushed and is being reviewed.` : undefined;
        return "One more CI fix is allowed. It starts as soon as the author session is free.";
      })}>
      {busy === action && <ProcessingMark size="icon" tone="current" decorative />}
      {label}
    </Button>
  ));

  // Under a stop they stand in its box, beside the sentence they answer; else with the run's other buttons.
  const failureButtons = (
    <>
      {guarded && reviewButton}
      {!fixLater && ciFixButtonRow}
      {!guarded && reviewButton}
      {failedChecks.length > 0 && (
        <>
          {/* With automatic fixing on, or stopped, a fix is one of its rounds: no way around the count. */}
          {!place && !stop && !pipeline.fixChecks && (() => {
            const sendTitle = !authorHere ? "The author session is not on this computer." : failedRuns.length === 0 ? "Send the author session what the failed checks report: name, text and link"
              : failedChecks.every(hasActionsLog) ? "Send the failed check logs to the author session" : "Send the author session the failed check logs, and the name, text and link of the checks without one";
            const sendDisabled = busy != null || !authorHere;
            return (
              <span className="inline-flex" title={sendTitle}>
                <Button
                  size="sm"
                  variant="accent"
                  disabled={sendDisabled}
                  title={sendTitle}
                  onClick={() => void run("sendFailure", () => primeSharedPrompts(pipeline.author.sessionId).then(() => sendFailedChecks(pipeline.author.sessionId, pipeline.author.tabId, pipeline.pr!.url, actionInstructions("fixChecks", pipeline.author.sessionId), undefined, undefined, failedChecks)).then((said) => said && "Sent the failure to the author session."))}
                >
                  {busy === "sendFailure" ? <ProcessingMark size="icon" tone="current" decorative /> : <CornerUpLeft />}
                  Send the failure to the author
                </Button>
              </span>
            );
          })()}
          {!place && (() => {
            const rerunTitle = failedRuns.length === 0 ? "Only a GitHub Actions run can be re-run from here." : undefined;
            const rerunDisabled = busy != null || !authorCwd || failedRuns.length === 0;
            return (
              <span className="inline-flex" title={rerunTitle}>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={rerunDisabled}
                  title={rerunTitle}
                  onClick={() =>
                    void run("rerun", async () => {
                      const authority = await gh.checkAuthority();
                      for (const check of failedRuns) await gh.rerunCheck(authorCwd!, pipeline.pr!.url, check.url!, true, authority);
                      return `Re-run requested for ${countOf(failedRuns.length, "Actions run")}. Autopilot waits on ${failedRuns.length === 1 ? "it" : "them"} once GitHub starts ${failedRuns.length === 1 ? "it" : "them"}.`;
                    })
                  }
                >
                  {busy === "rerun" ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCw />}
                  Re-run check
                </Button>
              </span>
            );
          })()}
          <Button size="sm" variant="outline" disabled={!runUrl} onClick={() => void openExternalWebUrl(runUrl!)}>
            <ExternalLink />
            Open the run
          </Button>
          {stop && authorCwd && failedRuns.length > 0 && <Button size="sm" variant="outline" aria-expanded={logOpen} onClick={() => setLogOpen((open) => !open)}>{logOpen ? "Hide the log" : "Show the log"}</Button>}
        </>
      )}
      {fixLater && ciFixButtonRow}
    </>
  );

  const headline = checksHeadline(checks) ?? pipelineHeadline(pipeline);
  const planApprovalPending = pipeline.stage === "plan" && pipeline.state === "needsYou" && pipeline.reason?.kind === "planApproval";
  const bugReproView = (pipeline.stage === "reproduce" || (pipeline.stage === "work" && pipeline.reproduction != null && !pipeline.pr)) && !done;

  if (pipeline.state === "answered") {
    return (
      <section aria-label="Autopilot" className="flex shrink-0 flex-col gap-2 px-5 py-3" data-testid="issue-pipeline">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <StateWord tone="neutral" className="font-medium">Answered</StateWord>
          <p role="status" className="min-w-0 flex-1 text-support text-muted-foreground">
            {pipeline.answerSummary || pipeline.note || "Answered without starting a branch."}
          </p>
          {authorHere && (
            <Button size="sm" variant="secondary" onClick={() => openSession(pipeline.author.sessionId, pipeline.author.tabId)}>
              Open session
            </Button>
          )}
        </div>
      </section>
    );
  }

  if (planApprovalPending) {
    return (
      <section aria-label="Autopilot" className="shrink-0 px-5 py-3" data-testid="issue-pipeline">
        <div data-testid="pipeline-plan-approval" className="tx-needs-you flex flex-col gap-3 rounded-xl px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <StateWord tone="attention" className="font-medium">Plan needs you</StateWord>
              <p role="status" className="text-support text-muted-foreground">{pipeline.note || "No branch has been started yet."}</p>
            </div>
            {authorHere && (
              <Button size="xs" variant="ghost" onClick={() => openSession(pipeline.author.sessionId, pipeline.author.tabId)}>
                Open session
              </Button>
            )}
          </div>

          <QuietStageRail steps={steps} />

          {pipeline.plan && (
            <div className="flex flex-col gap-2">
              <ol className="list-decimal space-y-1 ps-4 text-body text-foreground">
                {pipeline.plan.planSteps.map((stepText, index) => (
                  <li key={`${index}:${stepText}`}>{stepText}</li>
                ))}
              </ol>
              {pipeline.plan.planFiles.length > 0 && (
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-code text-muted-foreground">
                  {pipeline.plan.planFiles.map((file) => (
                    <span key={file}>{file}</span>
                  ))}
                </div>
              )}
              {pipeline.plan.planNote && <p className="text-support text-muted-foreground">{pipeline.plan.planNote}</p>}
            </div>
          )}

          {askingChanges ? (
            <div className="flex flex-col gap-2">
              <textarea
                aria-label="What should change in the plan?"
                rows={2}
                value={planFeedback}
                placeholder="Describe what should change before starting a branch"
                onChange={(event) => setPlanFeedback(event.target.value)}
                className="tx-field w-full resize-y rounded-[10px] bg-transparent px-3 py-2 text-body text-foreground outline-none placeholder:text-faint focus-visible:ring-2 focus-visible:ring-ring/40"
              />
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                <Button size="sm" variant="ghost" disabled={busy != null} onClick={() => { setAskingChanges(false); setPlanFeedback(""); }}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy != null || !planFeedback.trim()}
                  onClick={() => void run("requestPlanChanges", async () => {
                    await actOnAnyPipeline(pipeline, "requestPlanChanges", planFeedback.trim());
                    setAskingChanges(false);
                    setPlanFeedback("");
                  })}
                >
                  {busy === "requestPlanChanges" && <ProcessingMark size="icon" tone="current" decorative />}
                  Send feedback
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button size="sm" variant="secondary" disabled={busy != null} onClick={() => setAskingChanges(true)}>
                Ask for changes
              </Button>
              <Button
                size="sm"
                variant="accent"
                disabled={busy != null}
                onClick={() => void run("approvePlan", () => actOnAnyPipeline(pipeline, "approvePlan"))}
              >
                {busy === "approvePlan" && <ProcessingMark size="icon" tone="current" decorative />}
                Approve plan
              </Button>
            </div>
          )}

          {error && <p role="alert" className="text-body text-destructive">{error}</p>}
        </div>
      </section>
    );
  }

  if (bugReproView) {
    return (
      <section aria-label="Autopilot" className="flex shrink-0 flex-col gap-2.5 px-5 py-3" data-testid="issue-pipeline">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <StateWord tone={pipelineStateWordTone(headline.tone)} live={headline.tone === "info"} className="font-medium">
            {headline.label}
          </StateWord>
          <p role="status" className={cn("min-w-0 flex-1 text-body", pipeline.state === "needsYou" ? "text-foreground" : "text-muted-foreground")}>
            {pipeline.note || (pipeline.reproduction ? "Reproduced the bug. Now changing the code." : "Reproducing the bug before changing code.")}
          </p>
          <div className="flex shrink-0 items-center gap-1.5">
            {pipeline.pr && (
              <Button size="sm" variant="ghost" onClick={() => void openExternalWebUrl(pipeline.pr!.url)}>
                <GitPullRequest /> Pull request #{pipeline.pr.number}
              </Button>
            )}
            {authorHere && (
              <Button size="sm" variant="secondary" onClick={() => openSession(pipeline.author.sessionId, pipeline.author.tabId)}>
                Open session
              </Button>
            )}
          </div>
        </div>

        <QuietStageRail steps={steps} />

        {pipeline.reproduction && <ReproFold reproduction={pipeline.reproduction} />}

        {(pipeline.state === "needsYou" || pipeline.state === "readyToMerge" || pipeline.state === "stopped") && (primary || secondary.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {primary && (
              <Button
                size="sm"
                variant={primary.action === "merge" ? "default" : "secondary"}
                className={cn(primary.action === "merge" && "bg-merge text-merge-foreground hover:opacity-90")}
                disabled={busy != null}
                onClick={() => void run(primary.action, () => actOnAnyPipeline(pipeline, primary.action))}
              >
                {busy === primary.action ? <ProcessingMark size="icon" tone="current" decorative /> : primary.action === "merge" ? <GitMerge /> : null}
                {primary.label}
              </Button>
            )}
            {secondary.map((button) => (
              <Button key={button.action} size="sm" variant="ghost" className="text-body" disabled={busy != null} onClick={() => void run(button.action, () => actOnAnyPipeline(pipeline, button.action))}>
                {busy === button.action ? <ProcessingMark size="icon" tone="current" decorative /> : null}
                {button.label}
              </Button>
            ))}
          </div>
        )}

        {error && <p role="alert" className="text-body text-destructive">{error}</p>}
        {notice && <p role="status" className="text-support text-muted-foreground">{notice}</p>}
      </section>
    );
  }

  return (
    <section aria-label="Autopilot" className="flex shrink-0 flex-col gap-2.5 px-5 py-3" data-testid="issue-pipeline">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex items-baseline gap-1.5">
          <PipelineStatus pipeline={pipeline} headline={checksHeadline(checks)} className="text-body" />
          {checks && checks.counts.total > 0 && <span data-testid="pipeline-checks-count" className="text-support text-muted-foreground">· {requiredChecksLine(checks)}</span>}
        </span>
        {pipeline.pr && (
          <button type="button" onClick={() => void openExternalWebUrl(pipeline.pr!.url)} className="flex items-center gap-1 text-support text-muted-foreground hover:text-foreground">
            {done ? <GitMerge className="size-3 text-merged" /> : <GitPullRequest className="size-3" />}
            Pull request #{pipeline.pr.number}
            <ExternalLink className="size-3" />
          </button>
        )}
        {authorHere && (
          <button type="button" onClick={() => openSession(pipeline.author.sessionId, pipeline.author.tabId)} className="flex items-center gap-1 text-support text-muted-foreground hover:text-foreground">
            <MessageSquare className="size-3" /> Author session
          </button>
        )}
        {reviewerHere && (
          <button type="button" onClick={() => openSession(pipeline.reviewer!.sessionId, pipeline.reviewer!.tabId)} className="flex items-center gap-1 text-support text-muted-foreground hover:text-foreground">
            <MessageSquare className="size-3" /> Reviewer session
          </button>
        )}
      </div>

      {place && asleep && !done && (
        <p className="flex items-start gap-1.5 text-support text-faint" data-testid="pipeline-asleep">
          <Cloud className="mt-px size-3 shrink-0" />
          <span>
            Its cloud VM is asleep. This is where it stood when it was last read, {readWhen(place.readAt)}; it goes on when the VM wakes, and Stop, Resume or a review wakes it now.
          </span>
        </p>
      )}

      {showNote && (
        <p role="status" className={cn("text-body leading-relaxed", pipeline.state === "needsYou" ? "text-foreground" : "text-muted-foreground")}>
          {pipeline.note}
        </p>
      )}

      {trialWords && <p data-testid="pipeline-trial" className="text-body leading-relaxed text-foreground">{trialWords}</p>}

      <ol className="flex flex-wrap gap-x-4 gap-y-1 text-body" aria-label="Stages">
        {steps.map((step) => (
          <li
            key={step.stage}
            aria-current={step.status === "current" || step.status === "attention" ? "step" : undefined}
            className={cn("flex items-center gap-1", step.status === "pending" || step.status === "skipped" ? "text-faint" : step.status === "done" ? "text-muted-foreground" : "text-foreground")}
          >
            <span className="inline-flex w-3.5 justify-center">
              <StepGlyph status={step.status} failed={step.stage === "merge" && checks?.outcome === "failed"} />
            </span>
            {step.label}
            {step.detail && <span className="text-faint">{step.detail}</span>}
          </li>
        ))}
      </ol>

      {pipeline.reproduction && <ReproFold reproduction={pipeline.reproduction} />}

      {(stop || checks?.outcome === "failed") && (
        <div className="flex items-start gap-2 rounded-lg px-3 py-2 text-support leading-relaxed text-muted-foreground bg-destructive/8">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0 text-destructive" />
          <div className="min-w-0 flex-1">
            <p role="status" data-testid="pipeline-check-failed"><span className="font-medium text-foreground">
              {stop ? stop.text : `${namesOf(failedChecks)} failed on ${checks!.commit.slice(0, 7)}.`}
            </span>{" "}
            Nothing is merged.{stop ? pipeline.ciFix?.allowed && " One more fix starts as soon as the author session is free." : ` ${checksFailedDetail(pipeline) ?? (place ? "Open the run to see why." : "The failure goes back to the author session, or you can run the check again.")}`}</p>
            {unpushed && change.error && <p className="mt-1" data-testid="pipeline-change-unread">What commit {unpushed.head!.slice(0, 7)} changes cannot be shown: {change.error}{guarded && " It cannot be approved unseen."}</p>}
            {stop && <div className="mt-2 flex flex-wrap items-center gap-1.5">{failureButtons}</div>}
            {/* Beside the button that was refused: the panel's end may be out of sight. */}
            {stop && error && <p role="alert" className="mt-2 text-destructive">{error}</p>}
          </div>
        </div>
      )}

      {stop && logOpen && authorCwd && failedRuns[0] && <CheckLogView pr={pipeline.pr!} check={failedRuns[0]} source={{ checkLog: (prUrl, checkUrl, failed) => gh.checkLog(authorCwd, prUrl, checkUrl, failed), errorMessage }} onClose={() => setLogOpen(false)} />}
      {checks && <PipelineCheckList view={checks} now={now} />}
      {!place && pipeline.ciFix && (pipeline.ciFix.round > 0 || !!pipeline.ciFix.history?.length) && <CiFixes ciFix={pipeline.ciFix} limit={fixLimit} working={fixing != null || (pipeline.state === "working" && pipeline.answered != null)} />}

      {!done && place && (
        <p className="rounded-lg bg-well px-3 py-2 text-support text-muted-foreground" data-testid="pipeline-cloud-merge">
          <span className="block font-medium text-foreground">A person merges this one</span>
          A cloud VM stops at Ready to merge. Merge here uses your own GitHub sign-in, only at the reviewed commit, with its checks passed and no finding of medium severity or higher open. A cloud VM does not fix failed checks yet.
        </p>
      )}

      {!done && <label className="flex items-center justify-between gap-3 rounded-lg bg-well px-3 py-2 text-body">
        <span>Resolve conflicts automatically</span>
        <Switch aria-label="Resolve conflicts automatically" size="sm" checked={pipeline.resolveConflicts ?? false} disabled={busy != null}
          onCheckedChange={(value) => void run("resolveConflicts", () => place ? setCloudPipelineResolveConflicts(pipeline, value) : setPipelineResolveConflicts(pipeline.id, value))} />
      </label>}

      {!done && !place && canFixChecks(project?.issuePipeline) && <label className="flex items-center justify-between gap-3 rounded-lg bg-well px-3 py-2 text-body">
        <span className="min-w-0">
          <span className="block font-medium">Fix failed checks</span>
          <span className="text-faint">Up to {fixLimit} {fixLimit === 1 ? "fix" : "fixes"} for this pull request. Each uses the author's and the reviewer's agent.</span>
        </span>
        <Switch aria-label="Fix failed checks" size="sm" checked={pipeline.fixChecks ?? false} disabled={busy != null} onCheckedChange={(value) => void run("fixChecks", () => setPipelineFixChecks(pipeline.id, value))} />
      </label>}

      {!done && !place && trial && (
        <div className="flex items-center justify-between gap-3 rounded-lg bg-well px-3 py-2 text-body">
          <span className="min-w-0">
            <span className="block font-medium">Merge when green</span>
            <span className="text-faint">{TRIAL_RUN_HELD}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2.5">
            <Button size="xs" variant="outline" disabled={busy != null} onClick={() => void run("leaveTrial", () => actOnPipeline(pipeline.id, "leaveTrial"))}>Leave Trial</Button>
            <Switch aria-label="Merge when green" size="sm" checked={false} disabled onCheckedChange={() => {}} />
          </span>
        </div>
      )}

      {!done && !place && !trial && (
        <label className="flex items-center justify-between gap-3 rounded-lg bg-well px-3 py-2 text-body">
          <span className="min-w-0">
            <span className="block font-medium">Merge when green</span>
            <span className="text-faint">
              {settings.requirePerson
                ? "This project has a person do the merge, whatever this is set to."
                : "Only at the reviewed commit, with its checks passed and no finding of medium severity or higher open."}
            </span>
          </span>
          <Switch
            aria-label="Merge when green"
            size="sm"
            checked={pipeline.autoMerge}
            disabled={busy != null || settings.requirePerson}
            onCheckedChange={(value) => void run("autoMerge", () => setPipelineAutoMerge(pipeline.id, value))}
          />
        </label>
      )}

      {(primary || secondary.length > 0 || failedChecks.length > 0 || canStopFixing) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {!stop && failureButtons}
          {canStopFixing && <Button size="sm" variant="secondary" disabled={busy != null} title={pushedFix ? "Starts no further fix. The one already pushed is reviewed and checked as any other commit." : "Starts no further fix. The author session finishes its turn, and nothing it does then is pushed by itself."}
            onClick={() => void run("stopCiFix", () => actOnPipeline(pipeline.id, "stopCiFix").then(() => pushedFix ? "No further CI fix is started. The one already pushed goes on." : "Fixing CI is stopped."))}>Stop fixing CI</Button>}
          {primary && (
            <Button
              size="sm"
              variant={failedChecks.length > 0 ? "ghost" : primary.action === "merge" ? "default" : "secondary"}
              className={cn(primary.action === "merge" && "bg-merge text-merge-foreground hover:opacity-90")}
              disabled={busy != null}
              onClick={() => void run(primary.action, () => actOnAnyPipeline(pipeline, primary.action))}
            >
              {busy === primary.action ? <ProcessingMark size="icon" tone="current" decorative /> : primary.action === "merge" ? <GitMerge /> : null}
              {primary.label}
            </Button>
          )}
          {secondary.map((button) => (
            <Button key={button.action} size="sm" variant="ghost" className="text-body" disabled={busy != null} onClick={() => void run(button.action, () => actOnAnyPipeline(pipeline, button.action))}>
              {busy === button.action ? <ProcessingMark size="icon" tone="current" decorative /> : null}
              {button.label}
            </Button>
          ))}
        </div>
      )}

      {error && !stop && <div className="rounded-md bg-destructive/10 px-3 py-2 text-body text-destructive">{error}</div>}
      {notice && <p role="status" className="text-support text-muted-foreground">{notice}</p>}

      {checksLine && (
        <p data-testid="pipeline-review-checks" className={cn("text-support leading-relaxed", pipeline.verdict?.checks === "failed" ? "text-foreground" : "text-muted-foreground")}>
          {checksLine}
        </p>
      )}

      {pipeline.verdict && findings.length > 0 && (
        <div>
          <div className="mb-1 text-support font-medium text-faint">
            {countOf(findings.length, "open finding")} · review {pipeline.verdict.round} of <span className="font-mono normal-case">{pipeline.verdict.commit.slice(0, 7)}</span>
          </div>
          <ul className="flex flex-col gap-1.5">
            {findings.map((finding, index) => (
              <Finding key={`${finding.title}:${index}`} finding={finding} />
            ))}
          </ul>
        </div>
      )}

      <div>
        <button type="button" aria-expanded={recordOpen} onClick={() => setRecordOpen((open) => !open)} className="flex items-center gap-1 text-support text-muted-foreground hover:text-foreground">
          <ChevronRight className={cn("size-3 transition-transform", recordOpen && "rotate-90")} />
          Record · {pipeline.events.length} {pipeline.events.length === 1 ? "entry" : "entries"}
        </button>
        {recordOpen && (
          <ol className="mt-1.5 flex flex-col gap-1 text-body" aria-label="Record">
            {pipeline.events.map((event, index) => (
              <li key={`${event.at}:${index}`} className="flex items-baseline gap-2">
                <span className="w-9 shrink-0 text-right font-mono text-support text-faint" title={event.at}>
                  {relativeTime(event.at)}
                </span>
                <span className="min-w-0 text-muted-foreground">
                  {event.message}
                  {event.url && (
                    <button type="button" aria-label="Open on the web" onClick={() => void openExternalWebUrl(event.url!)} className="ml-1.5 inline-flex translate-y-0.5 text-faint hover:text-foreground">
                      <ExternalLink className="size-3" />
                    </button>
                  )}
                  {hasSession(event.sessionId) && (
                    <button type="button" aria-label="Open the session" onClick={() => openSession(event.sessionId!)} className="ml-1.5 inline-flex translate-y-0.5 text-faint hover:text-foreground">
                      <MessageSquare className="size-3" />
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
