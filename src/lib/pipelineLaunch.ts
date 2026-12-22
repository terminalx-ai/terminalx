import { useState } from "react";
import { canFixChecks, pipelineSettings, pipelineLaunchDefaults, continuePipeline, startPipeline, setPipelineFixChecks, setPipelineResolveConflicts } from "@/lib/issuePipeline";
import type { IssuePipelineSettings } from "@/types/issuePipeline";

export interface PipelineLaunch {
  autoMerge: boolean;
  resolveConflicts: boolean;
  /** Start in Trial. Set only where the project is in it; automatic merge is then off. */
  trial?: boolean;
  /** Send failed checks to the author. It starts no run by itself, so `automates` does not ask for it. */
  fixChecks?: boolean;
}

/** Whether anything is switched on: a launch with everything off starts no run. */
export function automates(launch: PipelineLaunch | null | undefined): launch is PipelineLaunch {
  return !!launch && (launch.autoMerge || launch.resolveConflicts || !!launch.trial);
}

/**
 * Where the launch switches start until someone changes them: the project's
 * defaults for a session started from an issue (both on unless the project
 * turned them off, `pipelineLaunchDefaults`) or for any other session, or the
 * switches a pipeline the launch carries on already holds.
 */
export type PipelineLaunchStart = "issue" | "session" | PipelineLaunch;

export function usePipelineLaunch(projectPath: string | null, settings: IssuePipelineSettings, unavailable?: string, mergeUnavailable?: string, start: PipelineLaunchStart = "session") {
  const [choice, setChoice] = useState<{ projectPath: string | null; value: PipelineLaunch } | null>(null);
  const value = choice?.projectPath === projectPath ? choice.value : typeof start === "string" ? pipelineLaunchDefaults(settings, start === "issue") : start;
  // Offered to a new session of a project in Trial; held by a run already in it, which only a person's Leave Trial ends.
  const trial: "choice" | "held" | null = typeof start !== "string" ? (start.trial ? "held" : null) : settings.trial ? "choice" : null;
  return {
    projectPath, settings, unavailable, mergeUnavailable, trial,
    reset: () => setChoice(null),
    value: {
      autoMerge: settings.enabled && !unavailable && !mergeUnavailable && !settings.requirePerson && !trial && value.autoMerge,
      resolveConflicts: settings.enabled && !unavailable && value.resolveConflicts,
      ...(trial ? { trial: trial === "held" || (settings.enabled && !unavailable && !!value.trial) } : {}),
      // A cloud workspace, where nothing merges by itself, does not fix checks either.
      ...(canFixChecks(settings) && value.fixChecks !== undefined ? { fixChecks: settings.enabled && !unavailable && !mergeUnavailable && value.fixChecks } : {}),
    } satisfies PipelineLaunch as PipelineLaunch,
    change: (patch: Partial<PipelineLaunch>) => setChoice({ projectPath, value: { ...value, ...patch } }),
  };
}

export async function preparePipelineLaunch(sessionId: string, tabId: string, prompt: string, choice?: PipelineLaunch): Promise<string> {
  if (!automates(choice)) return prompt;
  const started = await startPipeline(sessionId, tabId, choice.autoMerge, ...(choice.trial === undefined ? [] : [choice.trial]));
  await setPipelineResolveConflicts(started.pipeline.id, choice.resolveConflicts);
  if (choice.fixChecks !== undefined && choice.fixChecks !== (started.pipeline.fixChecks ?? false)) await setPipelineFixChecks(started.pipeline.id, choice.fixChecks);
  return `${prompt}\n\n${started.authorBrief}`;
}

/** Unlike a new launch, explicit off choices may revoke an existing pipeline. */
export async function preparePipelineContinuation(sessionId: string, tabId: string, prompt: string, choice?: PipelineLaunch): Promise<string> {
  if (!choice) return prompt;
  const started = await continuePipeline(sessionId, tabId, choice);
  return started ? `${prompt}\n\n${started.authorBrief}` : prompt;
}

export { pipelineSettings };
