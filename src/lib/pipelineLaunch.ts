import { useState } from "react";
import { errorMessage } from "@/lib/api";
import { canFixChecks, pipelineSettings, pipelineLaunchDefaults, continuePipeline, startPipeline, setPipelineFixChecks, setPipelineResolveConflicts } from "@/lib/issuePipeline";
// After the pipelines, which load the account before the session store does.
import { chooseAutoPr, noteAutoPrRefused } from "@/lib/autoPrChoices";
import type { IssuePipelineSettings } from "@/types/issuePipeline";

export interface PipelineLaunch {
  autoMerge: boolean;
  resolveConflicts: boolean;
  /** Start in Trial. Set only where the project is in it; automatic merge is then off. */
  trial?: boolean;
  /** Send failed checks to the author. It starts no run by itself, so `automates` does not ask for it. */
  fixChecks?: boolean;
  /** On by default rather than asked for: the run waits for a commit before it does or says anything. */
  standby?: boolean;
}

/** Whether anything is switched on: a launch with everything off starts no run. */
export function automates(launch: PipelineLaunch | null | undefined): launch is PipelineLaunch {
  return !!launch && (launch.autoMerge || launch.resolveConflicts || !!launch.trial);
}

/**
 * Where the launch switches start until someone changes them. On, unless the
 * project turned them off, for a session a person starts (`"session"`) or
 * starts from an issue (`"issue"`); off for work nobody is at (`"unattended"`:
 * an automation on something other than a ticket); or the switches a pipeline
 * the launch carries on already holds.
 */
export type PipelineLaunchStart = "issue" | "session" | "unattended" | PipelineLaunch;

export function usePipelineLaunch(projectPath: string | null, settings: IssuePipelineSettings, unavailable?: string, mergeUnavailable?: string, start: PipelineLaunchStart = "session") {
  const [choice, setChoice] = useState<{ projectPath: string | null; value: PipelineLaunch } | null>(null);
  const value = choice?.projectPath === projectPath ? choice.value : typeof start === "string" ? pipelineLaunchDefaults(settings, start !== "unattended") : start;
  // Offered to a new session of a project in Trial; held by a run already in it, which only a person's Leave Trial ends.
  const trial: "choice" | "held" | null = typeof start !== "string" ? (start.trial ? "held" : null) : settings.trial ? "choice" : null;
  return {
    projectPath, settings, unavailable, mergeUnavailable, trial,
    /** Whether someone set a switch here, rather than leaving them where they start. */
    chosen: choice?.projectPath === projectPath && choice !== null,
    reset: () => setChoice(null),
    value: {
      autoMerge: settings.enabled && !unavailable && !mergeUnavailable && !settings.requirePerson && !trial && value.autoMerge,
      resolveConflicts: settings.enabled && !unavailable && value.resolveConflicts,
      ...(trial ? { trial: trial === "held" || (settings.enabled && !unavailable && !!value.trial) } : {}),
      ...(start === "session" && settings.enabled && !unavailable ? { standby: true } : {}),
      // A cloud workspace, where nothing merges by itself, does not fix checks either.
      ...(canFixChecks(settings) && value.fixChecks !== undefined ? { fixChecks: settings.enabled && !unavailable && !mergeUnavailable && value.fixChecks } : {}),
    } satisfies PipelineLaunch as PipelineLaunch,
    change: (patch: Partial<PipelineLaunch>) => setChoice({ projectPath, value: { ...value, ...patch } }),
  };
}

/**
 * The prompt a session's run starts with. A run that is only on by default
 * (`standby`) is never in the way of the message: where it cannot start, or
 * not soon, the message goes as it was written, and the chat box says why or
 * the next message carries the instructions. One switched off here stays off
 * for the session. `always` starts one with both switches
 * off too, which opens a pull request and has it reviewed.
 */
export async function preparePipelineLaunch(sessionId: string, tabId: string, prompt: string, choice?: PipelineLaunch, always = false): Promise<string> {
  if (!choice) return prompt;
  const { standby } = choice;
  if (!always && !automates(choice)) {
    // Kept for the session; a choice that could not be kept is no reason to hold its message.
    if (standby) void chooseAutoPr(sessionId, { on: false }).catch(() => undefined);
    return prompt;
  }
  const start = async () => {
    // One request for all of it: the message waits for this.
    const started = await startPipeline(sessionId, tabId, choice.autoMerge, {
      ...(choice.trial === undefined ? {} : { trial: choice.trial }),
      resolveConflicts: choice.resolveConflicts,
      ...(choice.fixChecks === undefined ? {} : { fixChecks: choice.fixChecks }),
      ...(standby ? { standby: true } : {}),
    });
    // A runtime from before it took them all at once keeps the project's own.
    if (!!started.pipeline.resolveConflicts !== choice.resolveConflicts) await setPipelineResolveConflicts(started.pipeline.id, choice.resolveConflicts);
    if (choice.fixChecks !== undefined && choice.fixChecks !== (started.pipeline.fixChecks ?? false)) await setPipelineFixChecks(started.pipeline.id, choice.fixChecks);
    return started.authorBrief;
  };
  if (!standby) return `${prompt}\n\n${await start()}`;
  const refused = (cause: unknown): null => {
    noteAutoPrRefused(sessionId, errorMessage(cause));
    return null;
  };
  const starting = start().catch(refused);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const brief = await Promise.race([starting, new Promise<"late">((resolve) => { timer = setTimeout(resolve, STANDBY_WAIT_MS, "late"); })]);
  clearTimeout(timer);
  if (brief !== "late") return brief === null ? prompt : `${prompt}\n\n${brief}`;
  void starting.then((text) => { if (text !== null) lateBriefs.set(sessionId, text); });
  return prompt;
}

/** How long a message waits for a run nobody asked for. Git on a large or busy checkout can take longer than a person should. */
export const STANDBY_WAIT_MS = 1_500;

/** What an agent still has to be told of a run that started after its message had gone. */
const lateBriefs = new Map<string, string>();

/** The message with the instructions of a run that came too late for the one before it, once. */
export function withLateBrief(sessionId: string, prompt: string): string {
  const brief = lateBriefs.get(sessionId);
  if (brief === undefined) return prompt;
  lateBriefs.delete(sessionId);
  return `${prompt}\n\n${brief}`;
}

/** Unlike a new launch, explicit off choices may revoke an existing pipeline. */
export async function preparePipelineContinuation(sessionId: string, tabId: string, prompt: string, choice?: PipelineLaunch): Promise<string> {
  if (!choice) return prompt;
  // Only a new run stands by; this one is there already.
  const { standby: _standby, ...options } = choice;
  const started = await continuePipeline(sessionId, tabId, options);
  return started ? `${prompt}\n\n${started.authorBrief}` : prompt;
}

export { pipelineSettings };
