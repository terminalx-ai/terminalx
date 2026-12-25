import { useSyncExternalStore } from "react";
import { autoPrRefusals, subscribeAutoPrRefusals } from "@/lib/autoPrChoices";
import { isGitlab } from "@/lib/forgeWords";
import { getIssuePipelines, pipelineForSession, pipelineLaunchDefaults, pipelineSettings } from "@/lib/issuePipeline";
import { automates, preparePipelineLaunch, withLateBrief, type PipelineLaunch } from "@/lib/pipelineLaunch";
import { isQuickChat } from "@/lib/quickChats";
import type { Project, SessionEntry } from "@/types/session";

/**
 * Auto PR in the chat box: Autopilot, on for every session a person works in
 * until they turn it off there. A session that has no run yet gets one with
 * the next message sent from its chat, so an old session joins when it is
 * used again and not all of them at once when the app starts.
 */

/** Where a session's branch stands, as the window knows it. */
export interface AutoPrPlace {
  isGit: boolean;
  forge?: Parameters<typeof isGitlab>[0];
}

type Asked = Pick<SessionEntry, "id" | "kind" | "cwd" | "projectPath" | "branch" | "worktreeRemoved" | "runWorker" | "bot" | "botStarted" | "botDuty" | "issue">;

/**
 * Why a session cannot have a run, in a few words, or null when it can. The
 * runtime decides again when a run starts; this is what the window knows
 * without asking it, so a session on the base branch is not refused message
 * after message.
 */
export function autoPrUnavailable(session: Asked, project: Project | undefined, place: AutoPrPlace): string | null {
  const { isGit, forge } = place;
  if (isQuickChat(session) || !project || !isGit) return "This chat has no Git branch to open a pull request from.";
  if (forge === "localOnly") return "This project has no GitHub remote to open a pull request on.";
  if (isGitlab(forge)) return "Auto PR works with GitHub pull requests for now.";
  if (session.worktreeRemoved) return "This session's worktree was removed.";
  if (session.runWorker) return "This session works for a run, which collects its branch.";
  if (session.bot || session.botStarted || session.botDuty) return "A bot's own rules say what happens to its work.";
  if (session.issue?.provider === "jira") return "Autopilot does not carry Jira issues.";
  if (!pipelineSettings(project).enabled) return "Autopilot is off for this project.";
  if (session.cwd === session.projectPath && (!session.branch || session.branch === "main" || session.branch === "master")) {
    return `You are working on ${session.branch ?? "the base branch"} itself. Start a session on its own branch to use Auto PR.`;
  }
  return null;
}

/** What the next run of this session starts with: the person's choice here, then the project's. */
export function autoPrLaunch(session: Pick<SessionEntry, "autoPr">, project: Project | undefined): PipelineLaunch & { on: boolean } {
  const settings = pipelineSettings(project);
  const defaults = pipelineLaunchDefaults(settings, true);
  const chosen = session.autoPr ?? {};
  const autoMerge = !settings.requirePerson && !settings.trial && (chosen.autoMerge ?? defaults.autoMerge);
  const resolveConflicts = chosen.resolveConflicts ?? defaults.resolveConflicts;
  const trial = settings.trial ? { trial: true } : {};
  // A project that turned both off, and nobody turned one on here.
  const on = chosen.on ?? (automates({ autoMerge, resolveConflicts, ...trial }) || settings.requirePerson);
  return { on, autoMerge, resolveConflicts, ...trial, ...(defaults.fixChecks ? { fixChecks: true } : {}), standby: true };
}

export function useAutoPr(session: Pick<SessionEntry, "id" | "autoPr">, project: Project | undefined): PipelineLaunch & { on: boolean; refused: string | null } {
  const refused = useSyncExternalStore(subscribeAutoPrRefusals, autoPrRefusals, autoPrRefusals);
  return { ...autoPrLaunch(session, project), refused: refused[session.id] ?? null };
}

/** A command for the agent's own CLI goes as it is. */
const COMMAND = /^\s*[/!]/;

/**
 * The message as it is sent, with a run started for its session where Auto PR
 * is on and there is none. Never in the way of the message: where a run cannot
 * start, the message goes as it was written and the menu says why. Answers at
 * once, not in a promise, when there is nothing to start: most messages.
 */
export function withAutoPr(input: { session: SessionEntry; tabId: string; project: Project | undefined; place: AutoPrPlace; text: string }): string | Promise<string> {
  const { session, tabId, project, text } = input;
  if (!text.trim() || COMMAND.test(text)) return text;
  if (pipelineForSession(getIssuePipelines(), session.id)) return withLateBrief(session.id, text);
  if (autoPrUnavailable(session, project, input.place)) return text;
  const { on, ...launch } = autoPrLaunch(session, project);
  if (!on || autoPrRefusals()[session.id]) return text;
  // With both switches off it still opens the pull request and has it reviewed.
  return preparePipelineLaunch(session.id, tabId, text, launch, true);
}
