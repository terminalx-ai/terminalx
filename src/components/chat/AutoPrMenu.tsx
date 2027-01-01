import { lazy, Suspense, useState, type ReactNode } from "react";
import { ChevronDown, GitMerge, GitPullRequestCreate, Eye, GitBranch } from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
const MergedCleanupSettings = lazy(() => import("@/components/settings/MergedCleanupSettings").then((m) => ({ default: m.MergedCleanupSettings })));
import { isMachineKey } from "@/types/target";
import { errorMessage } from "@/lib/api";
import { autoPrLeftToPerson, autoPrStoppedBecause, autoPrUnavailable, useAutoPr, type AutoPrPlace } from "@/lib/autoPr";
import { chooseAutoPr } from "@/lib/autoPrChoices";
import { cn } from "@/lib/cn";
import { confirmInApp } from "@/lib/confirm";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { autoPrPromise, needsPerson, pipelineHeadline } from "@terminalx/portable/pipelineSummary";
import { actOnPipeline, canFixChecks, pipelineForSession, pipelineModePatch, pipelineSettings, setPipelineAutoMerge, setPipelineResolveConflicts, useIssuePipelines } from "@/lib/issuePipeline";
import { mergedCleanupOn, useMergedCleanup } from "@/lib/mergedCleanup";
import { automates, type usePipelineLaunch } from "@/lib/pipelineLaunch";
import { showPanelTab } from "@/lib/panelRequests";
import { leaveProjectTrial, updateProject } from "@/lib/sessions";
import type { IssuePipeline } from "@/types/issuePipeline";
import type { Project, SessionEntry } from "@/types/session";

/** One of the four steps, as the menu lists it. */
interface Step {
  on: boolean;
  /** Absent: the step has no switch of its own and comes with the mode. */
  onChange?: (on: boolean) => void;
  /** Why its switch cannot be changed. */
  locked?: string | null;
}

export interface AutoPrMenuProps {
  on: boolean;
  onToggle: (on: boolean) => void;
  resolve: Step;
  merge: Step;
  /** Why the mode cannot be used here; the menu then only says so. */
  unavailable?: string | null;
  /** What it is doing now, in a sentence. */
  note?: string | null;
  /** Why it is off, where that was not the person's own choice. */
  off?: string | null;
  /** The words on the button; "Auto PR" until there is something to say. */
  status?: { label: string; attention: boolean } | null;
  busy?: boolean;
  error?: string | null;
  /** The button shows its icon alone. */
  narrow?: boolean;
  disabled?: boolean;
  footer?: ReactNode;
  /** Which of its two homes this is; without one it is always drawn. */
  home?: "bar" | "menu";
}

const STEPS = {
  create: { icon: GitPullRequestCreate, label: "Create pull request", about: "Opens it when the work is committed" },
  review: { icon: Eye, label: "Review pull request", about: "A separate agent reviews, and findings get fixed" },
  resolve: { icon: GitBranch, label: "Resolve conflicts", about: "Merges the base branch in when it conflicts" },
  merge: { icon: GitMerge, label: "Merge pull request", about: "Once it is reviewed and its checks pass" },
} as const;

function StepRow({ id, step, modeOn, busy }: { id: keyof typeof STEPS; step: Step; modeOn: boolean; busy: boolean }) {
  const { icon: Icon, label, about } = STEPS[id];
  const on = modeOn && step.on;
  const body = (
    <>
      <Icon aria-hidden className={cn("mt-0.5 size-3.5! shrink-0 self-start", on ? "text-accent!" : "text-faint!")} />
      <span className="flex min-w-0 flex-1 flex-col whitespace-normal">
        <span className={on ? "text-foreground" : "text-muted-foreground"}>{label}</span>
        <span className="text-support leading-snug text-faint">{step.locked ?? about}</span>
      </span>
    </>
  );
  if (!step.onChange) {
    return (
      // An item, so that the arrow keys come by and it is read out; there is nothing to press.
      <DropdownMenuItem aria-disabled onSelect={(event) => event.preventDefault()} className="cursor-default items-center gap-3" data-testid={`auto-pr-${id}`} data-on={on}>
        {body}
        <span className="shrink-0 text-support text-faint">{on ? "Always" : "Off"}</span>
      </DropdownMenuItem>
    );
  }
  const change = step.onChange;
  const disabled = !modeOn || busy || !!step.locked;
  return (
    <DropdownMenuItem
      role="menuitemcheckbox"
      aria-checked={on}
      // Not `disabled`, which the arrow keys skip: the row says why it cannot be changed.
      aria-disabled={disabled}
      // The menu stays open: more than one switch may be meant.
      onSelect={(event) => { event.preventDefault(); if (!disabled) change(!step.on); }}
      className={cn("items-center gap-3", disabled && "cursor-default")}
      data-testid={`auto-pr-${id}`}
      data-on={on}
    >
      {body}
      {/* The row is the control; the switch only draws where it stands. */}
      <Switch size="sm" checked={on} disabled={disabled} tabIndex={-1} aria-hidden className="pointer-events-none shrink-0" />
    </DropdownMenuItem>
  );
}

/** The chat box's Auto PR menu: the mode, and the four things it does for the reader. */
export function AutoPrMenu({ on, onToggle, resolve, merge, unavailable, note, off, status, busy = false, error, narrow = false, disabled = false, footer, home }: AutoPrMenuProps) {
  const menu = useRowMenu();
  const live = on && !unavailable;
  // Where it cannot work there is nothing to choose, so there is no button that opens only to say so.
  if (unavailable) return null;
  // On, it is part of what the next message does, so it stands in the bar. Off, it waits in the + menu.
  if (home && (home === "bar") !== live) return null;
  const merges = merge.on && !merge.locked;
  const label = live && status ? status.label : "Auto PR";
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger} disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-label={`Auto PR: ${unavailable ? "not available here" : !on ? "off" : status ? status.label : "on"}`}
          title={unavailable ?? (on ? note ?? autoPrPromise(merges, "button") : "Auto PR is off for this session")}
          data-testid="auto-pr"
          data-on={live}
          className={cn(
            "h-8 min-w-0 shrink gap-1.5 px-2",
            live ? "text-foreground/90" : "text-muted-foreground",
          )}
        >
          <GitPullRequestCreate aria-hidden className={cn("size-3.5 shrink-0", !live ? undefined : status?.attention ? "text-warning" : "text-accent")} />
          {!narrow && <span className="max-w-36 truncate">{label}</span>}
          {!narrow && !live && !unavailable && <span className="text-support text-faint">Off</span>}
          {!narrow && <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-80 max-w-[calc(100vw-2rem)]" data-testid="auto-pr-menu">
        <DropdownMenuItem
          role="menuitemcheckbox"
          aria-checked={live}
          disabled={!!unavailable || busy}
          onSelect={(event) => { event.preventDefault(); onToggle(!on); }}
          className="items-center gap-3"
          data-testid="auto-pr-mode"
        >
          <span className="flex min-w-0 flex-1 flex-col whitespace-normal">
            <span className="font-medium text-foreground">Auto PR</span>
            <span className="text-support leading-snug text-muted-foreground">
              {unavailable ?? (on ? note ?? autoPrPromise(merges) : off ?? "Off. The agent works, and the pull request is yours to open.")}
            </span>
          </span>
          <Switch size="sm" checked={live} disabled={!!unavailable || busy} tabIndex={-1} aria-hidden className="pointer-events-none shrink-0" />
        </DropdownMenuItem>
        {error && <p role="alert" className="px-2.5 pb-1 text-support text-destructive">{error}</p>}
        {!unavailable && (
          <>
            <DropdownMenuSeparator />
            <StepRow id="create" step={{ on: true }} modeOn={on} busy={busy} />
            <StepRow id="review" step={{ on: true }} modeOn={on} busy={busy} />
            <StepRow id="resolve" step={resolve} modeOn={on} busy={busy} />
            <StepRow id="merge" step={merge} modeOn={on} busy={busy} />
          </>
        )}
        {footer && <><DropdownMenuSeparator />{footer}</>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const PERSON_MERGES = "This project has a person merge";
const IN_TRIAL = "This project is in Trial: it says what it would merge, and does not";

/** Leave Trial, asked for first: from then on the project merges by itself. */
async function leaveTrial(project: Project): Promise<void> {
  const sure = await confirmInApp({
    title: `Let ${project.name} merge by itself?`,
    body: "The project leaves Trial. From now on Auto PR merges its pull requests by itself, once they are reviewed and their checks pass.",
    action: "Leave Trial",
  });
  if (!sure) return;
  // As the project's Autopilot settings leave it: built on what the project holds after Trial.
  const left = pipelineSettings(await leaveProjectTrial(project.path));
  await updateProject(project.path, { issuePipeline: { ...left, ...pipelineModePatch(left, "auto") } });
}

function LeaveTrialItem({ project, onError }: { project: Project; onError: (message: string) => void }) {
  return (
    <DropdownMenuItem data-testid="auto-pr-leave-trial" onSelect={() => void leaveTrial(project).catch((cause) => onError(errorMessage(cause)))}>
      Let this project merge by itself…
    </DropdownMenuItem>
  );
}

/** What a run says on the button: nothing while it has nothing to carry. */
function statusOf(pipeline: IssuePipeline): AutoPrMenuProps["status"] {
  if (pipeline.standby) return null;
  const { label } = pipelineHeadline(pipeline);
  return { label: pipeline.pr ? `#${pipeline.pr.number} ${label}` : label, attention: needsPerson(pipeline) };
}

/** The menu of a chat that is open: on its run where there is one, else on what its next message starts. */
export function SessionAutoPrMenu({ session, project, place, narrow, disabled, home }: { session: SessionEntry; project: Project | undefined; place: AutoPrPlace; narrow?: boolean; disabled?: boolean; home?: "bar" | "menu" }) {
  const pipeline = pipelineForSession(useIssuePipelines(), session.id)?.pipeline;
  const auto = useAutoPr(session, project);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const settings = pipelineSettings(project);
  const run = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void work().catch((cause) => setError(errorMessage(cause))).finally(() => setBusy(false));
  };
  const trial = pipeline ? !!pipeline.trial && !pipeline.trial.leftAt : !!settings.trial;
  const mergeLocked = settings.requirePerson ? PERSON_MERGES : trial ? IN_TRIAL : null;
  const footer = (
    <>
      {trial && !settings.requirePerson && project && !pipeline && <LeaveTrialItem project={project} onError={setError} />}
      {pipeline?.pr && (
        <DropdownMenuItem onSelect={() => void openExternalWebUrl(pipeline.pr!.url)}>
          Open pull request #{pipeline.pr.number}
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onSelect={() => showPanelTab("branch")}>Show progress in the Branch tab</DropdownMenuItem>
    </>
  );
  if (pipeline) {
    const over = pipeline.state === "merged";
    return (
      <AutoPrMenu
        home={home}
        on={!pipeline.stopped}
        onToggle={(on) => {
          run(async () => {
            // The runtime keeps what is switched on a run with its session.
            await actOnPipeline(pipeline.id, on ? "resume" : "stop");
          });
        }}
        unavailable={over ? "This branch's pull request was merged. Autopilot goes on once another one is open from new commits here." : null}
        resolve={{ on: !!pipeline.resolveConflicts, onChange: (resolveConflicts) => run(() => setPipelineResolveConflicts(pipeline.id, resolveConflicts)) }}
        merge={{ on: pipeline.autoMerge, onChange: (autoMerge) => run(() => setPipelineAutoMerge(pipeline.id, autoMerge)), locked: mergeLocked }}
        note={pipeline.note}
        off={autoPrStoppedBecause(pipeline)}
        status={statusOf(pipeline)}
        busy={busy}
        error={error}
        narrow={narrow}
        disabled={disabled}
        footer={footer}
      />
    );
  }
  const unavailable = autoPrUnavailable(session, project, place);
  return (
    <AutoPrMenu
      home={home}
      on={auto.on}
      onToggle={(on) => run(() => chooseAutoPr(session.id, { on }))}
      unavailable={unavailable}
      off={autoPrLeftToPerson(session)}
      resolve={{ on: auto.resolveConflicts, onChange: (resolveConflicts) => run(() => chooseAutoPr(session.id, { resolveConflicts })) }}
      merge={{ on: auto.autoMerge, onChange: (autoMerge) => run(() => chooseAutoPr(session.id, { autoMerge })), locked: mergeLocked }}
      error={error ?? (auto.on && auto.refused ? `It could not start: ${auto.refused}` : null)}
      narrow={narrow}
      disabled={disabled}
      footer={unavailable ? undefined : footer}
    />
  );
}

/** What only a new session can still choose, under the four steps. */
function LaunchFooter({ launch, on, project, disabled, onError, onCleanup }: { launch: ReturnType<typeof usePipelineLaunch>; on: boolean; project: Project | undefined; disabled?: boolean; onError: (message: string) => void; onCleanup: () => void }) {
  const cleanup = useMergedCleanup();
  const { value, settings } = launch;
  const toggles = [
    launch.trial ? { id: "trial", label: launch.trial === "held" ? "In Trial" : "Start in Trial", on: !!value.trial, off: launch.trial === "held", change: (trial: boolean) => launch.change({ trial }) } : null,
    !launch.mergeUnavailable && canFixChecks(settings) ? { id: "fix-checks", label: "Fix failed checks", on: on && !!value.fixChecks, off: !on, change: (fixChecks: boolean) => launch.change({ fixChecks }) } : null,
  ];
  return (
    <>
      {toggles.map((item) => item && (
        <DropdownMenuItem key={item.id} role="menuitemcheckbox" aria-checked={item.on} aria-disabled={disabled || item.off} data-testid={`auto-pr-${item.id}`} className={cn("justify-between gap-3", (disabled || item.off) && "cursor-default text-muted-foreground")}
          onSelect={(event) => { event.preventDefault(); if (!disabled && !item.off) item.change(!item.on); }}>
          {item.label}<Switch size="sm" checked={item.on} disabled={disabled || item.off} tabIndex={-1} aria-hidden className="pointer-events-none shrink-0" />
        </DropdownMenuItem>
      ))}
      {launch.trial === "choice" && !settings.requirePerson && project && <LeaveTrialItem project={project} onError={onError} />}
      {/* A machine cleans up as it is set up there; this computer's settings say nothing of it. */}
      {launch.projectPath && !isMachineKey(launch.projectPath) && (
        <DropdownMenuItem data-testid="auto-pr-cleanup" onSelect={onCleanup}>
          {mergedCleanupOn(cleanup.settings, launch.projectPath) ? `Workspace deleted ${cleanup.settings.graceMinutes} min after a merge…` : "Workspace kept after a merge…"}
        </DropdownMenuItem>
      )}
    </>
  );
}

/** The same menu in the New Session box, over the launch the session starts with. */
export function LaunchAutoPrMenu({ launch, project, disabled, narrow }: { launch: ReturnType<typeof usePipelineLaunch>; project: Project | undefined; disabled?: boolean; narrow?: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const { value, settings } = launch;
  const on = automates(value);
  // Its own switch says whether it is on, as in an open chat: with both of these off it still opens a pull request and has it reviewed.
  const mode = { on };
  const unavailable = launch.unavailable ?? (!settings.enabled ? "Autopilot is off for this project." : null);
  const mergeLocked = launch.mergeUnavailable ?? (settings.requirePerson ? PERSON_MERGES : launch.trial ? IN_TRIAL : null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  return (
    <>
    <AutoPrMenu
      on={on}
      // It remembers what it turned off. A cloud session, where nothing merges by itself, has no run without resolving conflicts.
      onToggle={(next) => launch.change({ on: next, ...(next && launch.mergeUnavailable ? { resolveConflicts: true } : {}), ...(next && launch.trial && !value.trial ? { trial: true } : {}) })}
      unavailable={unavailable}
      resolve={{ on: value.resolveConflicts, onChange: (resolveConflicts) => launch.change({ resolveConflicts, ...mode }) }}
      merge={{ on: value.autoMerge, onChange: (autoMerge) => launch.change({ autoMerge, ...mode }), locked: mergeLocked }}
      note={on ? autoPrPromise(value.autoMerge && !mergeLocked, "firstCommit") : null}
      error={error}
      disabled={disabled}
      narrow={narrow}
      footer={unavailable ? undefined : <LaunchFooter launch={launch} on={on} project={project} disabled={disabled} onError={setError} onCleanup={() => setCleanupOpen(true)} />}
    />
    {cleanupOpen && (
      <Dialog open={cleanupOpen} onOpenChange={setCleanupOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>After a merge</DialogTitle></DialogHeader>
          <Suspense fallback={null}><MergedCleanupSettings /></Suspense>
        </DialogContent>
      </Dialog>
    )}
    </>
  );
}
