import { automates, usePipelineLaunch, pipelineSettings } from "@/lib/pipelineLaunch";
import { ThisComputer } from "@/lib/platform";
import { checkoutReservation, inTrial, pipelineForSession, useIssuePipelines } from "@/lib/issuePipeline";
import { issuePipelines } from "@/lib/api";
import type { IssuePipeline } from "@/types/issuePipeline";
import { continuationWorkspaces, containingWorkspace, continuationDefaultProject, type ContainingWorkspace } from "@/lib/continuation-destination";
import { useSessionStore } from "@/lib/sessions";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { GitBranch } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { agent, api, errorMessage, onPromptDelivery, type DeliveryStage } from "@/lib/api";
import { continuationPrompt, launchContinuation, launchContinuationInDestination, moveChatToProject, type PromptAttachments, type ContextMode, type ContinuationContext, type Launched, type ProjectDestination } from "@/lib/continuation";
import { loadModels, useModels } from "@/lib/models";
import { usePrefs } from "@/lib/prefs";
import { handoffStart, launchSettingsOf, useSessionAgent, type LaunchSettings } from "@/lib/useSessionAgent";
import { SessionAgentControls } from "./SessionAgentControls";
import { PipelineLaunchControls } from "./PipelineLaunchControls";
import { HandoffScene } from "./HandoffScene";
import { Fold } from "@/components/ui/Fold";
import { machineConnection, useMachineConnections } from "@/lib/machineConnections";
import { machineWhereRow } from "@/lib/machineNewSession";
import { openMachineDraft } from "./MachineNewSession";
import type { HarnessInfo, Project, SessionEntry, TabEntry } from "@/types/session";

/**
 * A new agent conversation with the context of an existing one, launched with
 * the same settings controls as New Session. Without `into` it is Continue in
 * New Session: a tab in the source workspace, or a session in the chosen project. With it, a chat
 * moves into a project: a new session starts there, and the chat is archived
 * once it has. The settings are this launch's own: what is picked here is not
 * saved as a preference.
 *
 * Mounted afresh for each opening: no stale selection, mode, or errors. The
 * source stays pinned even when creation selects the destination underneath.
 * Once the destination exists the reader may leave while it starts; a failure
 * after that goes to `onLateError`, if given, rather than nowhere.
 *
 * While the handoff is delivered the dialog says where it has got to, as the
 * new tab tells it. A handoff the agent has not taken but holds in its input
 * is one Enter from sent, and the dialog offers that Enter. Whenever the agent
 * does take it, even after the dialog said it could not confirm it, the
 * dialog closes as it would have on success (#662).
 */
/** An automation pipeline still bound to this session (as its author or reviewer): one that has not merged, and that carries something. */
function pipelineBound(pipelines: readonly IssuePipeline[], sessionId: string): boolean {
  const found = pipelineForSession([...pipelines], sessionId);
  if (!found || found.pipeline.state === "merged") return false;
  // A pipeline holding a checkout reservation or past Work is bound even if an older build left `standby` set.
  return !found.pipeline.standby || found.pipeline.stage !== "work" || !!found.pipeline.resolution || !!found.pipeline.checkingLocally;
}

/** Where "Continue in New Session" starts in the chat's own place: its project and checkout, or (for a quick chat) none. */
function hereTarget(session: SessionEntry, context: ContinuationContext): ProjectDestination | null {
  return session.kind === "quick" || !session.projectPath ? null : { projectPath: session.projectPath, worktree: false, cwd: context.cwd };
}

/**
 * The folder a quick chat continued as a new one opens in. A quick chat's own scratch
 * folder belongs to it and is deleted with it, so the new chat only shares a folder the
 * chat was pointed at; otherwise it gets a scratch folder of its own.
 */
function hereQuickCwd(session: SessionEntry, context: ContinuationContext): string | undefined {
  if (session.kind === "quick") return session.projectPath && session.cwd !== session.projectPath ? context.cwd : undefined;
  return session.projectPath ? undefined : context.cwd;
}

/**
 * A new session takes no automation over from this one: it starts the automation
 * switched on in the dialog, and nothing when every switch is off (an off only
 * revokes a pipeline that is still running, which continues in place instead).
 */
function withoutPipeline(settings: LaunchSettings): LaunchSettings {
  const { pipeline, ...rest } = settings;
  // Auto PR switched off is carried too: the session's own messages follow it.
  return pipeline?.standby || automates(pipeline) ? { ...rest, pipeline } : rest;
}

/** Every message can be handed over: the source's transcript, the conversation written out, or its record in the history. */
const fullAvailable = (context: ContinuationContext | null | undefined) =>
  !!context && (!!context.transcriptPath || !!context.conversation?.trim() || !!context.history?.some((item) => item.current));

export function ContinuationDialog({ session, source, into, initialHarness, initialModel, initialEffort, reviewPrompt, attachments, retry = false, onClose, onLateError, onDelivered }: {
  session: SessionEntry; source: TabEntry; onClose: () => void;
  /** The new session took the handoff, just before the dialog closes: where it went (#815). */
  onDelivered?: (to: { sessionId: string; tabId: string }) => void;
  into?: { project: Project; worktree: boolean };
  /** The installed counterpart selected by a handoff entry point. */
  initialHarness?: string;
  /** Preselect this model for `initialHarness` (P6 cross-agent switch). */
  initialModel?: string;
  /** Preselect this effort for `initialHarness` (P6 cross-agent switch). */
  initialEffort?: string | null;
  /** A finished turn's review starts immediately, without taking over its pipeline. */
  reviewPrompt?: string;
  /** `reviewPrompt` is a failed turn's prompt, retried as it was in a new tab: the tab's own mode, not Plan (PRO-378). */
  retry?: boolean;
  attachments?: PromptAttachments;
  onLateError?: (error: string) => void;
}) {
  const hasPrompt = reviewPrompt !== undefined;
  const [context, setContext] = useState<ContinuationContext | null>(null);
  const [providers, setProviders] = useState<HarnessInfo[]>([]);
  const [mode, setMode] = useState<ContextMode>("focused");
  const [worktree, setWorktree] = useState(into?.worktree ?? false);
  // When the current checkout is reserved (e.g. conflict resolution), default
  // same-project handoff to a fresh worktree so the user can continue now.
  const [reservedNewWorktree, setReservedNewWorktree] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [delivering, setDelivering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [destination, setDestination] = useState<Launched>();
  // The prompt went, or may have: nothing is left to retry, only the destination to open.
  const [sent, setSent] = useState(false);
  // How far the handoff has got; "delivered" closes the dialog instead.
  const [progress, setProgress] = useState<Exclude<DeliveryStage, "delivered"> | null>(null);
  // The handoff the agent holds in its input, for the Enter that sends it.
  const [inInput, setInInput] = useState<{ seq: number; pressed: boolean } | null>(null);
  const [pressing, setPressing] = useState(false);
  const startingRef = useRef(false);
  const autoStarted = useRef(false);
  const preparedPrompt = useRef<string | undefined>(undefined);
  const active = useRef(true);
  const [chosen, setChosen] = useState<LaunchSettings | null>(null);
  // Runs on (PRO-348): this Mac, or a paired machine. A machine gets the new-session form with the handoff in it.
  const connections = useMachineConnections();
  const [runsOn, setRunsOn] = useState<string | null>(null);
  const runsOnShown = !into && !hasPrompt && connections.machines.length > 0;
  const onMachine = runsOnShown && runsOn ? machineConnection(connections, runsOn) : null;
  const models = useModels();
  const prefs = usePrefs();
  // Until the reader changes something, the source conversation's own settings, as valid as they can be made.
  const value = chosen ?? (loading ? null : handoffStart(
    {
      ...launchSettingsOf(source),
      ...(initialHarness && (initialModel || initialEffort !== undefined)
        ? {
            harness: initialHarness,
            model: initialModel || (initialHarness === source.harness ? launchSettingsOf(source).model : ""),
            effort: initialEffort ?? null,
          }
        : {}),
      ...(hasPrompt && !retry ? { permissionMode: "plan" } : {}),
    },
    initialHarness ? providers.filter((provider) => provider.id === initialHarness) : providers, models, prefs,
  ));
  const store = useSessionStore();
  const [projectChoice, setProjectChoice] = useState<string | null | undefined>(undefined);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const projects = into ? [into.project] : store.projects.filter((project) => !project.archived);
  // Only a quick chat's automatic default needs discovery across projects.
  // Explicit destinations query that project alone; staying here needs no lookup.
  const inferProject = !into && !hasPrompt && session.kind === "quick" && projectChoice === undefined;
  const explicitProject = into?.project.path ?? (projectChoice !== undefined ? projectChoice : session.kind === "quick" ? null : session.projectPath ?? null);
  const staysHere = !into && (hasPrompt || (session.kind === "quick" ? explicitProject === null : explicitProject === (session.projectPath ?? null)));
  const discoveryProjects = hasPrompt ? [] : inferProject ? projects : staysHere || !explicitProject ? [] : projects.filter((project) => project.path === explicitProject);
  const needsDiscovery = discoveryProjects.length > 0;
  const workspaceKey = JSON.stringify([inferProject, discoveryProjects.map((project) => [project.path, project.kind]), context?.cwd, attempt, workspaceRevision]);
  const [workspaceState, setWorkspaceState] = useState<{ key: string; workspaces: ContainingWorkspace[]; error?: string }>();
  useEffect(() => {
    if (!context || !needsDiscovery) return;
    let canceled = false;
    void continuationWorkspaces(discoveryProjects).then(
      (workspaces) => { if (!canceled) setWorkspaceState({ key: workspaceKey, workspaces }); },
      (e) => { if (!canceled) setWorkspaceState({ key: workspaceKey, workspaces: [], error: `Could not resolve project workspaces: ${errorMessage(e)}` }); },
    );
    return () => { canceled = true; };
  }, [workspaceKey, needsDiscovery]); // eslint-disable-line react-hooks/exhaustive-deps
  const discoveryReady = !needsDiscovery || (workspaceState?.key === workspaceKey && !workspaceState.error);
  const workspaces = workspaceState?.key === workspaceKey ? workspaceState.workspaces : [];
  const selectedProject = inferProject ? continuationDefaultProject(session, context?.cwd ?? session.cwd, workspaces) : explicitProject;
  const staysInProject = !into && (hasPrompt || (session.kind === "quick" ? selectedProject === null : selectedProject === (session.projectPath ?? null)));
  const project = into?.project ?? store.projects.find((project) => project.path === selectedProject);
  const pipelines = useIssuePipelines();
  // Continuing in this chat's own project starts a real new session beside it, in the same
  // workspace, so this chat stays its own row. Only the runtime knows for sure whether an
  // automation pipeline is bound to this session; when one is (or that cannot be told), the
  // conversation continues in place and the pipeline is handed on as before (#700), so the
  // automation never runs for a session nobody is in.
  const checkBound = staysInProject && !hasPrompt;
  const boundKey = checkBound ? session.id : "";
  const [boundAnswer, setBoundAnswer] = useState<{ key: string; bound: boolean; pipelines?: IssuePipeline[] } | null>(null);
  useEffect(() => {
    if (!boundKey) return;
    let canceled = false;
    // Every check starts unanswered: an earlier answer never stands in for this one.
    setBoundAnswer(null);
    void issuePipelines.list().then(
      // An answer that is not a list says nothing: treat the pipeline as bound and continue in place.
      (listed) => {
        if (!canceled) {
          setBoundAnswer(Array.isArray(listed)
            ? { key: boundKey, bound: pipelineBound(listed, session.id), pipelines: listed }
            : { key: boundKey, bound: true });
        }
      },
      () => { if (!canceled) setBoundAnswer({ key: boundKey, bound: true }); },
    );
    return () => { canceled = true; };
  }, [boundKey, session.id]);
  // Deduplicate by pipeline id so live store updates (such as a reservation
  // clearing while the dialog is open) supersede the one-shot list snapshot.
  const mergedPipelines = new Map<string, IssuePipeline>();
  if (boundAnswer?.key === boundKey && boundAnswer.pipelines) {
    for (const item of boundAnswer.pipelines) mergedPipelines.set(item.id, item);
  }
  for (const item of pipelines) {
    const snap = mergedPipelines.get(item.id);
    if (!snap || item.modified >= snap.modified) mergedPipelines.set(item.id, item);
  }
  const allPipelines = [...mergedPipelines.values()];
  const reservation = staysInProject && !onMachine
    ? checkoutReservation(allPipelines, store.sessions ?? [], { id: session.id, cwd: context?.cwd ?? session.cwd })
    : null;
  const isGit = project?.kind !== "folder";
  const canForkWorktreeHere = !!reservation && staysInProject && !hasPrompt && !onMachine && !!project && isGit;
  const forkWorktreeHere = canForkWorktreeHere && (reservedNewWorktree ?? true);
  const sameSession = staysInProject && !forkWorktreeHere;
  const checkoutBlocked = !!reservation && sameSession;
  const destinationReady = !!destination || (discoveryReady && (sameSession || selectedProject === null || !!project));
  const matchingWorkspace = !forkWorktreeHere && project && context ? containingWorkspace(workspaces, context.cwd, project.path) : undefined;
  const target = project
    ? {
        projectPath: project.path,
        worktree: forkWorktreeHere || (!matchingWorkspace && project.kind !== "folder" && worktree),
        ...(matchingWorkspace ? { cwd: context!.cwd } : {}),
      }
    : null;
  const launchedPlan = useRef<{ sameSession: boolean; newSessionHere: boolean; target: ProjectDestination | null; settings: LaunchSettings } | undefined>(undefined);
  // Continuing here hands this session's pipeline to the new conversation, and
  // an off sent with it is a revocation: the switches start as the pipeline
  // holds them, so leaving them alone changes nothing (#700). A merged one is
  // history and is not handed on; with none, they start at the project's
  // defaults for a session, as automation is not what is being started here.
  const held = sameSession ? pipelineForSession(pipelines, session.id) : null;
  // One on standby is nobody's yet: this session goes on with its own Auto PR.
  const carried = held?.role === "author" && !held.pipeline.standby && held.pipeline.state !== "merged" ? { autoMerge: held.pipeline.autoMerge, resolveConflicts: held.pipeline.resolveConflicts ?? false, ...(inTrial(held.pipeline) ? { trial: true } : {}) } : "session";
  const bound = boundAnswer?.key === boundKey ? boundAnswer.bound : null;
  const newSessionHere = checkBound && sameSession && bound === false && !pipelineBound(pipelines, session.id);
  // Start waits until the runtime has said whether a pipeline is bound here.
  const startReady = destinationReady && (!checkBound || bound !== null) && !checkoutBlocked;
  const pipelineLaunch = usePipelineLaunch(project?.path ?? null, pipelineSettings(project), !project || (!sameSession && (matchingWorkspace ? matchingWorkspace.isMain : !(forkWorktreeHere || worktree))) ? "Choose a worktree branch to automate this session." : undefined, undefined, carried, sameSession ? session.autoPr : undefined);
  // The destination's own default account applies (#980) unless the source conversation ran on one, which carries over.
  const accountProject = sameSession ? (session.kind === "quick" ? null : session.projectPath ?? null) : project?.path ?? null;
  const selection = useSessionAgent(providers, true, null, value ? { value, onChange: setChosen } : undefined, undefined, accountProject);
  const settings = value && selection.harness
    ? { harness: selection.harness.id, model: selection.modelId, effort: selection.effort, permissionMode: selection.mode, ...(selection.accountId ? { account: selection.accountId } : {}), ...(!hasPrompt && (sameSession || pipelineLaunch.value.standby || automates(pipelineLaunch.value)) ? { pipeline: pipelineLaunch.value } : {}) }
    : null;

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const close = () => {
    if (!active.current) return;
    active.current = false;
    onClose();
  };
  // Where the handoff went, told once it is delivered.
  const launched = useRef<Launched | undefined>(undefined);
  const delivered = () => {
    if (active.current && launched.current) onDelivered?.({ sessionId: launched.current.sessionId, tabId: launched.current.tab.id });
    close();
  };

  useEffect(() => {
    if (!destination) return;
    let stop: (() => void) | undefined;
    let gone = false;
    void onPromptDelivery(destination.sessionId, destination.tab.id, (stage) => {
      if (stage === "delivered") delivered();
      else setProgress(stage);
    }).then((unlisten) => {
      if (gone) unlisten();
      else stop = unlisten;
    });
    return () => {
      gone = true;
      stop?.();
    };
    // `close` reads refs only; the subscription follows the destination.
  }, [destination]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let canceled = false;
    setLoading(true);
    setError(null);
    setContext(null);
    setProviders([]);
    // The model list too, so the source's model is checked against it before anything can start.
    // A turn review needs only that turn's saved content; no full-history export.
    const prepare = hasPrompt ? Promise.resolve<ContinuationContext>({
      sessionId: session.id, tabId: source.id, title: source.title || session.title,
      cwd: session.cwd, provider: source.harness, providerSessionId: source.providerSessionId ?? null,
      sourceActive: false, transcriptPath: null, fullUnavailableReason: null,
      lastPrompt: null, lastUpdate: null, partialCapture: null,
    }) : agent.prepareContinuation(session.id, source.id);
    Promise.allSettled([prepare, api.listHarnesses(), loadModels()]).then(([prepared, detected]) => {
      if (canceled) return;
      const errors: string[] = [];
      if (prepared.status === "fulfilled") setContext(prepared.value);
      else errors.push(`Could not prepare context: ${errorMessage(prepared.reason)}`);
      if (detected.status === "fulfilled") {
        setProviders(detected.value);
        if (!detected.value.some((p) => p.available)) errors.push("No installed, available providers were found. Install Claude Code or Codex, then retry.");
        else if (initialHarness && !detected.value.some((p) => p.id === initialHarness && p.available)) errors.push("The other agent is no longer installed or available. Retry after installing it.");
      } else errors.push(`Could not detect providers: ${errorMessage(detected.reason)}`);
      setError(errors.join(" ") || null);
      setLoading(false);
    });
    return () => { canceled = true; };
  }, [session.id, source.id, attempt, initialHarness, reviewPrompt]);

  /**
   * Hand off to a machine: the context is read again for another computer (no
   * path of this Mac in it), and the new-session form opens on the machine
   * with it as the prompt. The session starts there when Create is pressed.
   */
  const continueOnMachine = async () => {
    if (!onMachine?.machine || startingRef.current) return;
    const name = onMachine.machine.name;
    startingRef.current = true;
    setStarting(true);
    setError(null);
    try {
      const portable = await agent.prepareContinuation(session.id, source.id, true);
      // A runtime older than this app still names its transcript: nothing of it could be read there.
      if (portable.transcriptPath || portable.history?.length) throw new Error(`${ThisComputer}'s runtime is older than the app. Quit and reopen TerminalX to hand off to another machine.`);
      const prompt = continuationPrompt(portable, "focused").replace(
        "Inspect the current workspace, including git status and relevant files. Workspace files are authoritative when they differ from the history. This is the same shared workspace, branch, and uncommitted changes; subsequent edits affect it as usual.",
        `This is a new session on another computer, ${name}, in a new worktree of its project there. Inspect the current working directory before continuing. Files the history mentions are on the other computer; do not assume they are present here.`,
      );
      openMachineDraft(onMachine.machine.machineId, { prompt });
      close();
    } catch (e) {
      if (active.current) setError(errorMessage(e));
    } finally {
      startingRef.current = false;
      if (active.current) setStarting(false);
    }
  };

  const start = async () => {
    if (onMachine) return continueOnMachine();
    if (loading || startingRef.current || !context || !settings || sent || !startReady) return;
    startingRef.current = true;
    const plan = launchedPlan.current ?? { sameSession: !!sameSession, newSessionHere, target, settings };
    setStarting(true);
    setDelivering(false);
    setProgress(null);
    setError(null);
    try {
      let prompt = preparedPrompt.current ?? reviewPrompt ?? continuationPrompt(context, mode, into && !matchingWorkspace ? into.project.path : undefined);
      // A new quick chat that cannot share this chat's own scratch folder is a new destination too.
      const freshFolder = newSessionHere && hereTarget(session, context) === null && hereQuickCwd(session, context) === undefined;
      if (!preparedPrompt.current && !hasPrompt && !into && ((!sameSession && !matchingWorkspace) || freshFolder)) {
        prompt = prompt.replace("Inspect the current workspace, including git status and relevant files. Workspace files are authoritative when they differ from the history. This is the same shared workspace, branch, and uncommitted changes; subsequent edits affect it as usual.",
          `This is a new destination ${project ? `in the project at ${project.path}` : "in a quick chat"}. Inspect the current working directory before continuing. Files mentioned in the historical source may be in a different workspace; do not assume they are present here.`);
      }
      preparedPrompt.current = prompt;
      const created = (made: Launched) => {
        launchedPlan.current = plan;
        launched.current = made;
        if (active.current) setDestination(made);
      };
      const confirming = () => { if (active.current) setDelivering(true); };
      const result = into
        ? await moveChatToProject({ id: session.id, title: source.title?.trim() || session.title }, plan.target!, plan.settings, prompt, created, destination, confirming)
        : !plan.sameSession
          ? await launchContinuationInDestination(context, plan.target, plan.settings, prompt, created, destination, confirming)
        : plan.newSessionHere
          ? await launchContinuationInDestination(context, hereTarget(session, context), withoutPipeline(plan.settings), prompt, created, destination, confirming, hereQuickCwd(session, context))
        : hasPrompt
          ? await launchContinuation(context, plan.settings, prompt, created, destination, confirming, "review", ...(attachments ? [attachments] : []))
          : await launchContinuation(context, plan.settings, prompt, created, destination, confirming);
      if (!active.current) {
        if (result.stage !== "delivered" && result.stage !== "ready") onLateError?.(result.error);
        return;
      }
      // Opened and waiting for the reader's first message counts as done: there is nothing more to send.
      if (result.stage === "delivered" || result.stage === "ready") delivered();
      else if (result.stage === "input") {
        setSent(true);
        setInInput({ seq: result.seq, pressed: false });
      } else {
        setError(result.error);
        setSent(result.stage !== "launch");
        if (!result.launched) preparedPrompt.current = undefined;
      }
    } catch (e) {
      if (active.current) setError(errorMessage(e));
      else onLateError?.(errorMessage(e));
    } finally {
      startingRef.current = false;
      if (active.current) setStarting(false);
    }
  };
  const readyReview = hasPrompt && !loading && !error && !!settings && !checkoutBlocked;
  useEffect(() => {
    if (!active.current || !readyReview || autoStarted.current) return;
    autoStarted.current = true;
    void start();
    // Only the transition to a prepared review schedules a launch. Later
    // settings/delivery renders must not schedule another; retries are explicit.
  }, [readyReview]); // eslint-disable-line react-hooks/exhaustive-deps
  const pressEnter = async () => {
    if (!destination || !inInput || pressing) return;
    setPressing(true);
    setError(null);
    try {
      const pressed = await agent.submitWaiting(destination.sessionId, destination.tab.id, inInput.seq);
      if (!active.current) return;
      if (pressed) setInInput({ ...inInput, pressed: true });
      else {
        setInInput(null);
        setError("The handoff is no longer waiting in the new session's input. Open it to check its chat and terminal.");
      }
    } catch (e) {
      if (active.current) setError(errorMessage(e));
    } finally {
      if (active.current) setPressing(false);
    }
  };
  const agentName = providers.find((p) => p.id === settings?.harness)?.name ?? "the agent";
  const delivery = {
    input_occupied: `Holding off: ${agentName}'s input box already has text in it. Send or clear that text in its terminal, and the handoff follows…`,
    body_written: `Typing the handoff into ${agentName}…`,
    submit_written: `Waiting for ${agentName} to take the handoff…`,
    nudged: `Pressed Enter again: ${agentName} had not taken the handoff yet…`,
    stalled: `Holding off: ${agentName} is not reading its input…`,
  }[progress ?? "body_written"];
  const canClose = !starting || !!destination;
  const locked = starting || !!destination;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && canClose) close(); }}>
      <DialogContent width="max-w-[34rem]" className="max-h-[calc(100vh-2rem)] overflow-y-auto p-6" showClose={canClose} onEscapeKeyDown={(e) => e.stopPropagation()}>
        {/* Destination, agent and context stay in view; Autopilot is folded away. */}
        <HandoffScene className="mb-8 mt-6" />
        <DialogHeader>
          <DialogTitle className="text-base font-semibold">{hasPrompt ? (retry ? "Retry in a new tab" : "Second opinion") : into ? "Link to a Project" : "Continue in New Session"}</DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            {hasPrompt && retry ? `Sends the failed turn's prompt to ${agentName} again, in a new tab in this workspace.` : hasPrompt ? `Share the selected turn's prompt, answer and recorded file diffs with ${agentName} for review in a new tab in this workspace.` : into
              ? `Opens a new session in ${into.project.name} that carries over this chat's context. This chat is archived once it starts.`
              : "Opens a new conversation that carries over this chat's context, so the agent picks up where it left off. This chat stays open."}
          </DialogDescription>
        </DialogHeader>
        {hasPrompt && !loading && settings && <p role="status" className="mt-4 text-xs text-muted-foreground" data-testid="review-settings">
          {agentName} · {selection.model?.label ?? (settings.model || "Agent default")}{retry ? "" : " · Plan (read-only)"}
        </p>}
        {runsOnShown && <label className="mt-4 flex flex-col gap-2 text-xs font-medium">
          Runs on
          <select aria-label="Runs on" data-testid="handoff-runs-on" className="h-8 rounded-md border bg-background px-2 text-xs" disabled={locked} value={runsOn ?? ""} onChange={(event) => setRunsOn(event.target.value || null)}>
            <option value="">{ThisComputer}</option>
            {connections.machines.map((machine) => {
              const { state } = machineConnection(connections, machine.machineId);
              const row = machineWhereRow({ state, machine, running: null, freeBytes: null, agents: null, projects: null, wantedProject: null });
              return <option key={machine.machineId} value={machine.machineId} disabled={!row.enabled}>{machine.name}{row.enabled ? "" : ` · ${row.detail}`}</option>;
            })}
          </select>
        </label>}
        {onMachine && <p className="mt-4 text-xs text-muted-foreground" data-testid="handoff-on-machine">
          Opens the new-session form on {onMachine.machine?.name ?? "the machine"} with this handoff as its prompt, carrying the recent conversation. Choose the project, branch and agent there; nothing starts until you press Create.
        </p>}
        {!onMachine && !into && !hasPrompt && <label className="mt-4 flex flex-col gap-2 text-xs font-medium">
          Project
          <select aria-label="Project" className="h-8 rounded-md border bg-background px-2 text-xs" disabled={locked} value={inferProject && !discoveryReady ? "__resolving__" : selectedProject ?? ""} onChange={(event) => { setProjectChoice(event.target.value || null); setWorkspaceRevision((n) => n + 1); setWorktree(false); }}>
            {inferProject && !discoveryReady && <option disabled value="__resolving__">Choose a project or wait for workspace discovery</option>}
            <option value="">No project (quick chat)</option>
            {selectedProject && !projects.some((project) => project.path === selectedProject) && <option value={selectedProject}>{selectedProject}</option>}
            {projects.map((project) => <option key={project.path} value={project.path}>{project.name}</option>)}
          </select>
        </label>}
        {!onMachine && !hasPrompt && project && !sameSession && matchingWorkspace && <p className="mt-4 text-xs text-muted-foreground">In the existing workspace: {context?.cwd}</p>}
        {!onMachine && !hasPrompt && discoveryReady && project && !sameSession && !matchingWorkspace && !canForkWorktreeHere && (isGit ? (
          <label className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
            <Switch size="sm" checked={worktree} onCheckedChange={setWorktree} disabled={locked} aria-label="Start on a new branch in a worktree" />
            <span className="flex items-center gap-1"><GitBranch className="size-3.5" />{worktree ? "On a new branch (worktree)" : "In its main checkout, shared with its other conversations"}</span>
          </label>
        ) : <p className="mt-4 text-xs text-muted-foreground">In the folder · no Git</p>)}
        {reservation && (
          <div role="status" data-testid="continuation-checkout-reserved" className="mt-4 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5 text-xs text-foreground">
            <p className="font-medium">
              {reservation.kind === "conflict" ? "This checkout is reserved for conflict resolution." : "TerminalX is running checks on this checkout."}
            </p>
            <p className="mt-1 text-muted-foreground">
              {canForkWorktreeHere
                ? forkWorktreeHere
                  ? reservation.kind === "conflict"
                    ? "Starting on a new branch (worktree) lets you continue now without waiting for the resolver."
                    : "Starting on a new branch (worktree) lets you continue now without waiting for checks to finish."
                  : reservation.kind === "conflict"
                    ? "Wait for the resolver to finish before starting a turn in this checkout, or switch on a new branch (worktree) below."
                    : "Wait for checks to finish before starting a turn in this checkout, or switch on a new branch (worktree) below."
                : reservation.kind === "conflict"
                  ? "Wait for the resolver to finish before starting another turn in this checkout."
                  : "Wait for checks to finish before starting another turn in this checkout."}
            </p>
            {canForkWorktreeHere && (
              <label className="mt-2.5 flex items-center gap-2 text-xs text-foreground">
                <Switch
                  size="sm"
                  checked={forkWorktreeHere}
                  onCheckedChange={setReservedNewWorktree}
                  disabled={locked}
                  aria-label="Start on a new branch in a worktree"
                />
                <span className="flex items-center gap-1"><GitBranch className="size-3.5" />On a new branch (worktree)</span>
              </label>
            )}
          </div>
        )}
        {/* While it reads the context, the same rows with placeholders where the pills will be: the dialog opens at
            its final height and nothing moves when they arrive. */}
        {loading && hasPrompt ? <p role="status" className="mt-5 flex items-center gap-2 text-xs text-faint"><ProcessingMark tone="current" decorative className="size-3" />{retry ? "Preparing the retry…" : "Preparing the review…"}</p> : loading ? <div className="mt-5 flex flex-col gap-2" data-testid="continuation-loading">
          <span className="flex items-center gap-2 text-xs font-medium text-foreground">Agent<span role="status" className="flex items-center gap-1.5 font-normal text-faint"><ProcessingMark tone="current" decorative className="size-3" />Preparing context…</span></span>
          <div className="flex gap-1.5" aria-hidden>
            {/* In proportion to the pills they stand for (agent, model, effort, permissions), not fixed widths. */}
            {[8, 6, 4, 10].map((grow) => <span key={grow} className="h-8 basis-0 animate-pulse-soft rounded-md bg-secondary" style={{ flexGrow: grow }} />)}
          </div>
          <span className="mt-4 mb-2 text-xs font-medium text-foreground">Context</span>
          <div className="h-8 animate-pulse-soft rounded-md bg-veil-raised" aria-hidden />
          <p className="text-xs text-faint" aria-hidden>&nbsp;</p>
          <span className="mt-3 h-0" aria-hidden />
        </div> : !hasPrompt && !onMachine && <>
          {/* Two rows of the same make: a label, then controls across the full width at one height, so the
              pills and the context switch line up edge to edge. */}
          <div role="group" aria-label="New session settings" className="mt-5 flex flex-col gap-2">
            <span className="text-xs font-medium text-foreground">Agent</span>
            <div className="flex min-w-0 flex-nowrap items-center gap-1.5">
              <SessionAgentControls selection={selection} disabled={locked} fill />
            </div>
          </div>
          <fieldset disabled={locked} className="mt-4 flex flex-col gap-2">
            <legend className="mb-2 text-xs font-medium text-foreground">Context</legend>
            <div className="grid h-8 grid-cols-2 gap-0.5 rounded-md bg-veil-raised p-0.5 text-xs">
              <Choice name="continuation-mode" checked={mode === "focused"} onChange={() => setMode("focused")} label="Recent context" />
              <Choice name="continuation-mode" checked={mode === "full"} disabled={!fullAvailable(context)} onChange={() => setMode("full")} label="Full transcript" />
            </div>
            <p id="full-context-help" className="text-xs text-faint">
              {mode === "focused"
                ? "Recent status and the workspace; older history is read only when needed."
                : "Hands over the whole conversation, every message: uses more context."}
              {!fullAvailable(context) && <> <span>{context?.fullUnavailableReason ?? "The full transcript is not available."}</span></>}
              {context?.partialCapture && !context?.conversation?.trim() && " Older content is left out."}
            </p>
          </fieldset>
          {/* The one setting left to fold away, so the fold is named for it rather than "More settings". */}
          {project?.kind !== "folder" && project && (
            <Fold label="Autopilot" className="mt-3" testId="continuation-autopilot">
              <div className="pt-2 pb-1">
                <PipelineLaunchControls launch={pipelineLaunch} disabled={locked} plain />
              </div>
            </Fold>
          )}
        </>}
        {starting && delivering && <p role="status" className="mt-4 text-sm text-muted-foreground">{progress ? delivery : `Waiting for ${agentName} to start…`} You can open it to follow progress; do not send the handoff again.</p>}
        {inInput && <p role="status" className="mt-4 text-sm">{inInput.pressed
          ? `Pressed Enter. Waiting for ${agentName} to take the handoff… If nothing happens, open the new session and check its terminal.`
          : `The handoff is in ${agentName}'s input but has not been sent yet. Press Enter to send it.`}</p>}
        {!discoveryReady && !(workspaceState?.key === workspaceKey && workspaceState.error) && <p role="status" className="mt-4 text-xs text-muted-foreground">Checking project workspaces…</p>}
        {needsDiscovery && workspaceState?.key === workspaceKey && workspaceState.error && <p role="alert" className="mt-4 text-sm text-destructive">{workspaceState.error} <Button variant="secondary" onClick={() => setWorkspaceRevision((n) => n + 1)}>Retry</Button></p>}
        {error && <p role="alert" className="mt-4 text-sm text-destructive">{error}</p>}
        <DialogFooter className="mt-6">
          <Button variant="ghost" disabled={!canClose} onClick={close}>{destination ? "Open New Session" : "Cancel"}</Button>
          {!loading && (!context || !settings) && <Button variant="secondary" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>}
          {inInput && <Button disabled={pressing} onClick={() => void pressEnter()}>{pressing ? <><ProcessingMark tone="current" decorative className="size-4" />Pressing Enter…</> : inInput.pressed ? "Press Enter Again" : "Press Enter"}</Button>}
          {!sent && onMachine && <Button disabled={starting || !onMachine.machine} onClick={() => void continueOnMachine()} data-testid="handoff-continue-on-machine">{starting ? <><ProcessingMark tone="current" decorative className="size-4" />Preparing…</> : `Continue on ${onMachine.machine?.name ?? "the machine"}`}</Button>}
          {!sent && !onMachine && <Button disabled={loading || starting || !context || !settings || !startReady} onClick={() => void start()}>{starting ? <><ProcessingMark tone="current" decorative className="size-4" />{delivering ? "Confirming delivery…" : "Starting…"}</> : destination ? "Retry Start" : into ? "Link and Start" : "Start New Session"}</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** One side of a two-way choice drawn as a segmented control; a real radio underneath. */
function Choice({ name, checked, disabled, onChange, label }: { name: string; checked: boolean; disabled?: boolean; onChange: () => void; label: string }) {
  return (
    <label className={cn("flex cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/40", checked && "bg-card text-foreground shadow-sm", disabled && "cursor-not-allowed opacity-50")}>
      <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onChange} aria-describedby="full-context-help" className="sr-only" />
      {label}
    </label>
  );
}
