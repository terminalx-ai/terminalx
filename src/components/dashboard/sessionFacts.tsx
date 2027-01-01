import { goesOnByItself, tabNeedsPerson } from "@terminalx/portable/goesOn";
import type { ReactNode } from "react";
import { Cloud } from "@/icons";
import { MachineIcon } from "@/components/machines/connectionStatus";
import type { Tone } from "@/components/ui/page";
import type { SessionSummary } from "@/lib/api";
import type { CloudDashboardSession } from "@/lib/cloudDashboard";
import { bucketSessions, isUnread, sessionColumn, type DashboardSession } from "@/lib/dashboard";
import type { MachineDashboardSession } from "@/lib/machineDashboard";
import { isQuickChat, quickChatPlace } from "@/lib/quickChats";
import type { PairedMachine } from "@/types/machines";
import type { SessionEntry } from "@/types/session";
import type { PipelineSummary, PipelineTone } from "@terminalx/portable/pipelineSummary";
import { sessionStatus, statusText, type SessionStatusInput } from "@terminalx/portable/sessionStatus";
import { pipelineStatusText } from "./AutopilotCard";

/** What the Overview says of a session, the same on a row as on a card: its state, the one line on it, where its work is. */

export type OverviewSession = (SessionEntry | CloudDashboardSession | MachineDashboardSession) & { ownerId?: string | null; pipeline?: PipelineSummary | null };

export interface StateFact { tone: Tone; label: string; live: boolean }

const PIPELINE_TONE: Record<PipelineTone, Tone> = { add: "done", warning: "attention", info: "working", merged: "done", faint: "neutral", failed: "failed" };
const STATUS_TONE: Record<string, Tone> = { info: "working", add: "done", merged: "done", del: "failed", soft: "neutral", faint: "neutral" };
/** States that say nothing the place on the page has not said: "Working" under Working, "No changes" anywhere. */
const SAID_BY_PLACE = new Set(["needs_attention", "needs_permission", "needs_answer", "working", "not_started", "no_changes", "shares_branch"]);

const isCloud = (session: OverviewSession): session is CloudDashboardSession => (session as { kind?: string }).kind === "cloud";
const isMachine = (session: OverviewSession): session is MachineDashboardSession => (session as { kind?: string }).kind === "machine";

function statusOf(session: OverviewSession) {
  return sessionStatus((session.rowStatus ?? session) as SessionStatusInput);
}

/** The state in a word where it says more than the list the session is in, else null. */
export function stateFact(session: OverviewSession): StateFact | null {
  const { pipeline } = session;
  const waits = session.tabs.some((tab) => tabNeedsPerson(tab));
  const works = !waits && session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
  if (pipeline && !waits && !(works && pipeline.group === "needs")) {
    return { tone: PIPELINE_TONE[pipeline.headline.tone], label: pipelineStatusText(pipeline), live: pipeline.headline.tone === "info" };
  }
  const status = statusOf(session);
  if (SAID_BY_PLACE.has(status.id)) {
    if (isCloud(session) && session.stopped) return { tone: "neutral", label: "VM stopped", live: false };
    return sessionColumn(session) === "done" && isUnread(session) ? { tone: "done", label: "Finished", live: false } : null;
  }
  const live = status.label === "Working";
  // The model's own word ("Setting up", "Review plan") says more than the shared label, where they differ and no pull request is named.
  const label = status.pr ? statusText(status) : status.detail;
  return { tone: live ? "working" : status.color === "accent" ? "attention" : STATUS_TONE[status.color] ?? "neutral", label, live };
}

function waitingOnLabel(toolName: string): string {
  if (toolName === "AskUserQuestion" || toolName === "request_user_input") return "Has a question for you";
  if (toolName === "ExitPlanMode" || toolName === "exit_plan_mode") return "Has a plan for you to review";
  return `Wants to use ${toolName}`;
}

/** What a remote session's wait is about: its conversation is elsewhere, so only the kind of request is known here. */
export function remoteWait(session: CloudDashboardSession | MachineDashboardSession): string {
  const waiting = session.tabs.find((tab) => tabNeedsPerson(tab));
  if (isCloud(session)) {
    const cloudTab = waiting as CloudDashboardSession["tabs"][number] | undefined;
    return cloudTab?.failure ? "VM needs recovery" : cloudTab?.waitingOn ? waitingOnLabel(cloudTab.waitingOn) : "Waiting for your decision";
  }
  const machineTab = waiting as MachineDashboardSession["tabs"][number] | undefined;
  if (machineTab?.waitingOn) return waitingOnLabel(machineTab.waitingOn);
  const status = statusOf(session);
  if (WAITS[status.id]) return WAITS[status.id]!;
  return session.connected ? "Waiting for your decision" : "Last seen waiting for your decision";
}

/** Which tab waits when a session has more than one, so the reader knows where inside the session it needs them. */
export function waitingTabLabel(session: OverviewSession): string | null {
  if (session.tabs.length <= 1) return null;
  const index = session.tabs.findIndex((candidate) => tabNeedsPerson(candidate));
  if (index < 0) return null;
  const tab = session.tabs[index];
  const title = tab.title?.trim();
  if (title && title !== session.title.trim()) return title;
  return tab.harness ? `${tab.harness} tab ${index + 1}` : `Tab ${index + 1}`;
}

const WAITS: Record<string, string> = { needs_permission: "Asks for your permission", needs_answer: "Has a question for you", review_plan: "Has a plan for you to review", setup_failed: "Its setup failed" };
/** What a session waits for in general, where its own words cannot be read. */
export function waitFact(session: OverviewSession): string {
  return WAITS[statusOf(session).id] ?? stateFact(session)?.label ?? "Waiting for you";
}

/** The one line on a session: what it waits for, else what it said last, else what it was asked. Null for one with nothing said. */
export function sessionLine(session: OverviewSession, summary?: SessionSummary): string | null {
  const column = sessionColumn(session);
  const waits = session.tabs.some((tab) => tabNeedsPerson(tab));
  const working = !waits && session.tabs.some((tab) => tab.status === "in_progress" || goesOnByItself(tab));
  const pipelineNote = session.pipeline?.note && !(working && session.pipeline.group === "needs") ? session.pipeline.note : null;
  if (!waits && pipelineNote) return pipelineNote;
  if (isCloud(session) || isMachine(session)) return column === "needs" ? remoteWait(session) : null;
  if (column === "needs") return summary?.waitingOn ?? summary?.lastReply ?? null;
  return summary?.lastReply ?? summary?.lastPrompt ?? null;
}

/** Its own branch. A session in the project's own folder has none to name. */
export function branchFact(session: OverviewSession): string | null {
  if (session.worktreeRemoved) return null;
  if (isCloud(session) || isMachine(session)) return session.worktreeName || session.branch || null;
  if (isQuickChat(session)) return null;
  return session.worktreeName || (session.cwd !== session.projectPath ? session.branch : null) || null;
}

/** Where it runs, when that is not this computer in a project. */
export function placeFact(session: OverviewSession, machine: PairedMachine | null): { icon: ReactNode; label: string; title: string } | null {
  if (isCloud(session)) return { icon: <Cloud aria-hidden className="size-3 shrink-0" />, label: session.stopped ? "Cloud, asleep" : "Cloud", title: `Runs in the cloud VM ${session.workspaceName} (${session.orgName}), not on this computer` };
  if (isMachine(session)) return { icon: <MachineIcon machine={machine} className="size-3 shrink-0" />, label: session.connected ? session.machineName : `${session.machineName}, not connected`, title: session.connected ? `Runs on ${session.machineName}` : `${session.machineName} is not connected. This is what it said last.` };
  if (isQuickChat(session)) return { icon: null, label: quickChatPlace(session), title: session.cwd };
  return null;
}

/** How long a finished session stays with what is ready to review. After that it is history, and one press away. */
const REVIEW_FOR_MS = 7 * 24 * 60 * 60_000;
/** Work that only a person moves on, however old it is. */
const OPEN_WORK = new Set(["merge_conflict", "checks_failing", "in_merge_queue", "draft", "checks_running", "ready_to_merge", "open_pr"]);
const OWN_WORK = new Set(["uncommitted", "local_only"]);

/** Whether a finished session has something to look at: an answer not read yet, an open pull request, or changes nobody has committed or shared. */
export function readyToReview(session: DashboardSession & { rowStatus?: SessionStatusInput | null }, now: number): boolean {
  if (session.archived || sessionColumn(session) !== "done") return false;
  const { id } = sessionStatus((session.rowStatus ?? session) as SessionStatusInput);
  if (OPEN_WORK.has(id)) return true;
  if (id === "merged" || session.pipeline?.headline.tone === "merged") return false;
  const recent = now - Date.parse(session.lastMessageAt ?? session.modified) < REVIEW_FOR_MS;
  return recent && (isUnread(session) || OWN_WORK.has(id));
}

type Entry = { id: string; at: string; session: OverviewSession; ticket?: undefined };
/** Sessions in the order a person deals with them, for a page that has nothing but sessions. */
export function groupSessions(sessions: OverviewSession[], now: number): Record<"needs" | "working" | "review" | "rest" | "archived", Entry[]> {
  const buckets = bucketSessions(sessions as (OverviewSession & DashboardSession)[]);
  const entries = (list: OverviewSession[]) => list.map((session): Entry => ({ id: session.id, at: session.modified, session }));
  const review = buckets.done.filter((session) => readyToReview(session, now));
  return { needs: entries(buckets.needs), working: entries(buckets.working), review: entries(review), rest: entries([...buckets.done.filter((session) => !review.includes(session)), ...buckets["not-started"]]), archived: [] };
}
