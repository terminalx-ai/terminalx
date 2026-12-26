import { useSyncExternalStore } from "react";
import { autoPrRefusals, subscribeAutoPrRefusals } from "@/lib/autoPrChoices";
import { isGitlab } from "@/lib/forgeWords";
import { getIssuePipelines, pipelineForSession, pipelineLaunchDefaults, pipelineSettings } from "@/lib/issuePipeline";
import { automates, COMMAND, preparePipelineLaunch, type PipelineLaunch } from "@/lib/pipelineLaunch";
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

/** Said of a session on another repository's code, while the person has not turned it on there (`outside_code.rs` has the same rule). */
const OUTSIDE_CODE_WAITS = "Off. This session works on code from another repository, so Autopilot starts only once you turn Auto PR on here.";

/** How the note of a run begins that stopped because its folder is on another repository's code (`RUN_STOPPED` in outside_code.rs). */
const STOPPED_FOR_OUTSIDE_CODE = "Autopilot stopped because this folder is on code from ";

/** Why this run stopped and what to press, where it was not a person who stopped it; null otherwise. */
export function autoPrStoppedBecause(run: { stopped?: boolean; note?: string | null }): string | null {
  return run.stopped && run.note?.startsWith(STOPPED_FOR_OUTSIDE_CODE) ? run.note : null;
}

/** Why it is off where only a person turns it on and nobody has; null for any other session. */
export function autoPrLeftToPerson(session: Pick<SessionEntry, "autoPr" | "automation" | "outsideCode">): string | null {
  return session.outsideCode && session.autoPr?.on === undefined ? OUTSIDE_CODE_WAITS : autoPrLeftToAutomation(session);
}

/** Said of a session an automation made, while nobody chose otherwise there; null for any other (`auto_pr.rs` has the same rule). */
export function autoPrLeftToAutomation(session: Pick<SessionEntry, "autoPr" | "automation">): string | null {
  return session.automation && session.autoPr?.on === undefined ? "Off. This session's automation says what happens to its work." : null;
}

/**
 * What the next run of this session starts with: the person's choice here,
 * then the project's. The project's own folder is shared with whatever else is
 * done there, and an automation has its own word on what happens to its work:
 * for a session of either, only a person turns this on.
 */
export function autoPrLaunch(session: Pick<SessionEntry, "autoPr" | "automation" | "outsideCode"> & Partial<Pick<SessionEntry, "cwd" | "projectPath">>, project: Project | undefined): PipelineLaunch & { on: boolean } {
  const settings = pipelineSettings(project);
  const defaults = pipelineLaunchDefaults(settings, true);
  const chosen = session.autoPr ?? {};
  const autoMerge = !settings.requirePerson && !settings.trial && (chosen.autoMerge ?? defaults.autoMerge);
  const resolveConflicts = chosen.resolveConflicts ?? defaults.resolveConflicts;
  const trial = settings.trial ? { trial: true } : {};
  // A project that turned both off, and nobody turned one on here.
  const shared = !!session.cwd && session.cwd === session.projectPath;
  const on = chosen.on ?? (!shared && !autoPrLeftToPerson(session) && (automates({ autoMerge, resolveConflicts, ...trial }) || settings.requirePerson));
  return { on, autoMerge, resolveConflicts, ...trial, ...(defaults.fixChecks ? { fixChecks: true } : {}), standby: true };
}

export function useAutoPr(session: Pick<SessionEntry, "id" | "autoPr" | "automation" | "outsideCode"> & Partial<Pick<SessionEntry, "cwd" | "projectPath">>, project: Project | undefined): PipelineLaunch & { on: boolean; refused: string | null } {
  const refused = useSyncExternalStore(subscribeAutoPrRefusals, autoPrRefusals, autoPrRefusals);
  return { ...autoPrLaunch(session, project), refused: refused[session.id] ?? null };
}

/**
 * The message as it is sent, with a run started for its session where Auto PR
 * is on and there is none, and with its instructions where the agent in this
 * tab does not have them. Never in the way of the message: where a run cannot
 * start, the message goes as it was written and the menu says why. Answers at
 * once, not in a promise, when there is nothing to start: most messages.
 */
export function withAutoPr(input: { session: SessionEntry; tabId: string; project: Project | undefined; place: AutoPrPlace; text: string }): string | Promise<string> {
  const { session, tabId, project, text } = input;
  if (!text.trim() || COMMAND.test(text)) return text;
  const run = pipelineForSession(getIssuePipelines(), session.id)?.pipeline;
  if (run) {
    // At work already, or known to this tab.
    if (!run.standby || run.stopped || (run.author.tabId === tabId && run.told?.includes(tabId))) return text;
    return preparePipelineLaunch(session.id, tabId, text, { on: true, autoMerge: run.autoMerge, resolveConflicts: !!run.resolveConflicts, standby: true });
  }
  if (autoPrUnavailable(session, project, input.place)) return text;
  const launch = autoPrLaunch(session, project);
  if (!launch.on || autoPrRefusals()[session.id]) return text;
  // The runtime starts it with what the session has kept; this says only that there is something to ask it.
  return preparePipelineLaunch(session.id, tabId, text, launch);
}
