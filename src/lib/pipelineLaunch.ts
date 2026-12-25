import { useState } from "react";
import { errorMessage } from "@/lib/api";
import { actOnPipeline, canFixChecks, pipelineSettings, pipelineLaunchDefaults, continuePipeline, startPipeline, setPipelineFixChecks, setPipelineResolveConflicts } from "@/lib/issuePipeline";
// After the pipelines, which load the account before the session store does.
import { chooseAutoPr, noteAutoPrRefused } from "@/lib/autoPrChoices";
import type { IssuePipelineSettings } from "@/types/issuePipeline";
import type { AutoPrChoice } from "@/types/session";

export interface PipelineLaunch {
  autoMerge: boolean;
  resolveConflicts: boolean;
  /** Start in Trial. Set only where the project is in it; automatic merge is then off. */
  trial?: boolean;
  /** Send failed checks to the author. It starts no run by itself, so `automates` does not ask for it. */
  fixChecks?: boolean;
  /** On by default rather than asked for: the run waits for new work before it does or says anything. */
  standby?: boolean;
  /** The whole mode, where it has a switch of its own (Auto PR): on with both switches off, it opens a pull request and has it reviewed. */
  on?: boolean;
  /** What a person changed here, kept for the session: its later messages follow it too. */
  kept?: AutoPrChoice;
}

/** Whether anything is switched on: a launch with everything off starts no run. */
export function automates(launch: PipelineLaunch | null | undefined): launch is PipelineLaunch {
  return !!launch && (launch.on ?? (launch.autoMerge || launch.resolveConflicts || !!launch.trial));
}

/**
 * Where the launch switches start until someone changes them. On, unless the
 * project turned them off, for a session a person starts (`"session"`) or
 * starts from an issue (`"issue"`); off for work nobody is at (`"unattended"`:
 * an automation on something other than a ticket); or the switches a pipeline
 * the launch carries on already holds.
 */
export type PipelineLaunchStart = "issue" | "session" | "unattended" | PipelineLaunch;

/** `own`: what a person chose before for the session this is about, which goes before the project's. */
export function usePipelineLaunch(projectPath: string | null, settings: IssuePipelineSettings, unavailable?: string, mergeUnavailable?: string, start: PipelineLaunchStart = "session", own?: AutoPrChoice) {
  const [choice, setChoice] = useState<{ projectPath: string | null; patch: Partial<PipelineLaunch>; kept: AutoPrChoice } | null>(null);
  const made = choice?.projectPath === projectPath ? choice : null;
  const defaults = typeof start === "string" ? pipelineLaunchDefaults(settings, start !== "unattended") : start;
  const value: PipelineLaunch = { ...defaults, autoMerge: own?.autoMerge ?? defaults.autoMerge, resolveConflicts: own?.resolveConflicts ?? defaults.resolveConflicts, ...made?.patch };
  // Offered to a new session of a project in Trial; held by a run already in it, which only a person's Leave Trial ends.
  const trial: "choice" | "held" | null = typeof start !== "string" ? (start.trial ? "held" : null) : settings.trial ? "choice" : null;
  const usable = settings.enabled && !unavailable;
  const switches = {
    autoMerge: usable && !mergeUnavailable && !settings.requirePerson && !trial && value.autoMerge,
    resolveConflicts: usable && value.resolveConflicts,
    ...(trial ? { trial: trial === "held" || (usable && !!value.trial) } : {}),
  };
  const standby = start === "session" && usable;
  // Untouched, a project where a person merges still has its pull requests opened and reviewed.
  const on = value.on ?? (made ? automates(switches) : own?.on ?? (automates(switches) || settings.requirePerson));
  return {
    projectPath, settings, unavailable, mergeUnavailable, trial,
    /** Whether someone set a switch here, rather than leaving them where they start. */
    chosen: made !== null,
    reset: () => setChoice(null),
    value: {
      ...switches,
      ...(standby ? { standby: true, on } : {}),
      ...(made && Object.keys(made.kept).length > 0 ? { kept: made.kept } : {}),
      // A cloud workspace, where nothing merges by itself, does not fix checks either.
      ...(canFixChecks(settings) && value.fixChecks !== undefined ? { fixChecks: usable && !mergeUnavailable && value.fixChecks } : {}),
    } satisfies PipelineLaunch as PipelineLaunch,
    /** Without `on`, the mode follows the switches: with all of them off nothing starts. */
    change: ({ kept, standby: _standby, on: mode, ...patch }: Partial<PipelineLaunch>) => {
      const touched = { ...made?.patch, ...patch, on: mode };
      const { autoMerge, resolveConflicts } = patch;
      const said: AutoPrChoice = kept ?? {
        ...(autoMerge === undefined ? {} : { autoMerge }),
        ...(resolveConflicts === undefined ? {} : { resolveConflicts }),
        ...(mode !== undefined ? { on: mode } : autoMerge === undefined && resolveConflicts === undefined ? {} : { on: automates({ ...value, ...touched }) }),
      };
      setChoice({ projectPath, patch: touched, kept: { ...made?.kept, ...said } });
    },
  };
}

/** A command for the agent's own CLI goes as it is: with anything behind it, it is not one. */
export const COMMAND = /^\s*[/!]/;

const OLD_RUNTIME = "TerminalX's background runtime is older than this window. Auto PR starts once it has been replaced.";

/**
 * The prompt a session's run starts with. A run that is only on by default
 * (`standby`) is never in the way of the message: where it cannot start, or
 * not soon, the message goes as it was written, and the chat box says why. An
 * agent that did not get the instructions shows it in its reply, and its next
 * message carries them (`IssuePipeline.briefDue`). What a person switched here
 * is kept for the session first, so that no later message goes back on it.
 */
export async function preparePipelineLaunch(sessionId: string, tabId: string, prompt: string, choice?: PipelineLaunch): Promise<string> {
  if (!choice) return prompt;
  const { standby } = choice;
  if (standby && choice.kept) {
    try { await chooseAutoPr(sessionId, choice.kept); }
    catch (cause) {
      // Starting with less than the person said is safe; what they turned off must not come back with the next message.
      noteAutoPrRefused(sessionId, `Your choice could not be saved: ${errorMessage(cause)}`);
      return prompt;
    }
  }
  if (!automates(choice)) return prompt;
  if (standby && COMMAND.test(prompt)) return prompt;
  const start = async () => {
    // One request for all of it: the message waits for this.
    const started = await startPipeline(sessionId, tabId, choice.autoMerge, {
      ...(choice.trial === undefined ? {} : { trial: choice.trial }),
      resolveConflicts: choice.resolveConflicts,
      ...(choice.fixChecks === undefined ? {} : { fixChecks: choice.fixChecks }),
      ...(standby ? { standby: true } : {}),
    });
    const { pipeline, authorBrief } = started;
    if (standby) {
      // A runtime from before standby started a run that asks for a report at every turn and stops for a person: not what was meant.
      if (authorBrief !== null && !pipeline.standby && !pipeline.issue) {
        await actOnPipeline(pipeline.id, "stop");
        throw new Error(OLD_RUNTIME);
      }
      return authorBrief;
    }
    // A runtime from before it took them all at once keeps the project's own.
    if (!!pipeline.resolveConflicts !== choice.resolveConflicts) await setPipelineResolveConflicts(pipeline.id, choice.resolveConflicts);
    if (choice.fixChecks !== undefined && choice.fixChecks !== (pipeline.fixChecks ?? false)) await setPipelineFixChecks(pipeline.id, choice.fixChecks);
    return authorBrief;
  };
  const told = (brief: string | null) => (brief === null ? prompt : `${prompt}\n\n${brief}`);
  if (!standby) return told(await start());
  const starting = start().catch((cause: unknown) => {
    noteAutoPrRefused(sessionId, errorMessage(cause));
    return null;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const brief = await Promise.race([starting, new Promise<null>((resolve) => { timer = setTimeout(resolve, STANDBY_WAIT_MS, null); })]);
  clearTimeout(timer);
  return told(brief);
}

/** How long a message waits for a run nobody asked for. Git on a large or busy checkout can take longer than a person should. */
export const STANDBY_WAIT_MS = 1_500;

/** Unlike a new launch, explicit off choices may revoke an existing pipeline. */
export async function preparePipelineContinuation(sessionId: string, tabId: string, prompt: string, choice?: PipelineLaunch): Promise<string> {
  if (!choice) return prompt;
  // This one is there already: only a new run stands by.
  const { standby: _standby, on: _on, kept: _kept, ...options } = choice;
  const started = await continuePipeline(sessionId, tabId, options);
  return started?.authorBrief ? `${prompt}\n\n${started.authorBrief}` : prompt;
}

export { pipelineSettings };
