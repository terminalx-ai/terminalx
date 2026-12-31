import { useEffect, useSyncExternalStore } from "react";
import { modeLabel } from "@terminalx/portable/agentSettings";
import { TICKET_ENDS, liveTickets, outsideMergeText, plainWords, repositoryRefusal, type TicketCounts } from "@terminalx/portable/ticketRuns";
import { DEFAULT_AUTOPILOT, DEFAULT_TICKET_LIMITS, TICKET_CLEANUP, TICKET_EVENT, TICKET_MODE, TICKET_MODES, capText, labelFilterAt, limitsToSend, ticketCostLines, ticketLimitsShown, ticketSettingsErrors } from "@/lib/cloudTicketRuns";
import { api, type CloudSchedule, type CloudScheduleCreateInput, type CloudScheduleEstimate, type CloudScheduleRun, type CloudScheduleTiming, type CloudAutomationCreateInput, type CloudAutomationEstimateInput, type CloudScheduleGithubTrigger, type CloudSelectedRepository, type CloudAutopilotSettings, type CloudTicketLimits } from "@/lib/api";
import { joinNames } from "@/lib/projectSearch";

/**
 * Scheduled tasks of a cloud workspace (PRO-37, saas contract §24): what the
 * dialog says and checks, kept apart from how it is drawn.
 *
 * A scheduled task wakes its workspace at set times and sends one prompt to
 * an agent. The server keeps and runs it; only an organization's owners and
 * admins may make, pause, resume or delete one, and a private workspace's
 * schedules are its creator's alone.
 */

/**
 * The modes a scheduled agent may start in: the launch modes of
 * `PERMISSION_MODES`. The ids are listed here, not derived, so that nothing a
 * schedule offers changes when a mode is added there (a test holds the two
 * together); each name comes from that shared table.
 */
export const SCHEDULE_MODES: { id: string; label: string; hint: string }[] = [
  { id: "plan", label: modeLabel("plan"), hint: "Read and plan only; no edits or commands." },
  { id: "manual", label: modeLabel("manual"), hint: "Every edit and command waits for an approval. With nobody watching, the run stops at the first one." },
  { id: "auto", label: modeLabel("auto"), hint: "Routine actions are approved; risky ones ask." },
  { id: "acceptEdits", label: modeLabel("acceptEdits"), hint: "File edits go through; commands still ask." },
  { id: "bypassPermissions", label: modeLabel("bypassPermissions"), hint: "Runs every command and edit without asking." },
];
export const SCHEDULE_DEFAULT_MODE = "bypassPermissions";

/**
 * What the chosen mode means for a run nobody watches: an approval the
 * agent asks for has nobody to give it, so the run ends there.
 */
export function modeNote(mode: string, tickets = false): string {
  // A ticket's run does not end at a question: it goes to sleep with it until somebody answers.
  if (tickets) {
    const asks = "A ticket that has to ask goes to Needs you with the question, and its VM sleeps until you answer.";
    if (mode === "bypassPermissions") return `Full access runs edits and commands without asking inside the ticket's VM. ${asks}`;
    return mode === "acceptEdits" ? asks : `Auto approves routine actions, commits and tests among them. ${asks} A model without Auto stops at once and says so.`;
  }
  switch (mode) {
    case "bypassPermissions":
      return "Full access runs edits and commands without asking inside the VM.";
    case "manual":
      return "Ask every time stops at the agent's first edit or command: nobody is there to approve it, and the run ends as failed. Pick it only for a task that needs neither.";
    case "plan":
      return "Plan reads and plans only; the run ends with the plan and changes nothing.";
    case "acceptEdits":
      return "Accept edits lets file edits through. A command the agent has to ask for has nobody to approve it, and the run ends there as failed.";
    default:
      return "Auto approves routine actions. One it has to ask about has nobody to approve it, and the run ends there as failed.";
  }
}

export const SCHEDULE_LIMITS = { nameChars: 80, promptBytes: 32 * 1024, minRunMinutes: 5, maxRunMinutes: 240, defaultRunMinutes: 60 } as const;

export const WEEKDAYS = [
  { id: "mon", label: "Mon" },
  { id: "tue", label: "Tue" },
  { id: "wed", label: "Wed" },
  { id: "thu", label: "Thu" },
  { id: "fri", label: "Fri" },
  { id: "sat", label: "Sat" },
  { id: "sun", label: "Sun" },
] as const;

export const PRESETS: { value: CloudScheduleTiming["preset"]; label: string }[] = [
  { value: "hourly", label: "Hourly" },
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
];

const two = (value: number) => String(value).padStart(2, "0");

/** "Daily at 09:00 (Europe/Berlin)". */
export function describeTiming(timing: CloudScheduleTiming): string {
  const at = `${two(timing.hour)}:${two(timing.minute)} (${timing.timezone})`;
  switch (timing.preset) {
    case "hourly":
      return `Every hour at :${two(timing.minute)} (${timing.timezone})`;
    case "daily":
      return `Daily at ${at}`;
    case "weekdays":
      return `Monday to Friday at ${at}`;
    default: {
      const days = WEEKDAYS.filter((day) => timing.weekdays.includes(day.id)).map((day) => day.label);
      return `Weekly on ${days.join(", ") || "no day"} at ${at}`;
    }
  }
}

/** Money from the API's millionths of a currency unit: "$0.48", or "0.48 EUR" for a currency this machine cannot format. */
export function formatMicros(micros: number, currency: string): string {
  const amount = micros / 1_000_000;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: amount < 1 ? 4 : 2 }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}

/**
 * What a scheduled task can cost and occupy, as the lines shown before it is
 * saved and next to it afterwards. They are upper bounds: a run that ends
 * early costs less, and a workspace someone already has running costs
 * nothing extra.
 *
 * "Up to" is the server's word: its figure covers every minute it lets a
 * run keep the workspace on (`perRunMaxMinutes`: the wait for the workspace
 * to start and take the run, the time limit, and the grace after it). A
 * server that does not state those minutes priced the time limit alone,
 * which is not a bound, and is not called one.
 */
export function costLines(estimate: CloudScheduleEstimate, maxRunMinutes: number): string[] {
  const { currency } = estimate;
  const rate = `${formatMicros(estimate.hourlyMicros, currency)} an hour`;
  const bounded = typeof estimate.perRunMaxMinutes === "number" && estimate.perRunMaxMinutes >= maxRunMinutes;
  const upTo = bounded ? "up to" : "about";
  const lines = [
    bounded
      ? `Each run wakes this VM and can keep it on for up to ${estimate.perRunMaxMinutes} minutes (starting it, the ${maxRunMinutes}-minute limit, and ending the run): up to ${formatMicros(estimate.perRunMaxMicros, currency)} at ${rate}. The moment it takes to stop afterwards is not counted.`
      : `Each run wakes this VM and costs about ${formatMicros(estimate.perRunMaxMicros, currency)} (${maxRunMinutes} minutes at ${rate}). Starting and stopping the VM can add up to 25 minutes to a run, which is not in these figures.`,
  ];
  lines.push(
    estimate.keepsMachineRunning
      ? `The VM is left running after a run, so this can cost up to ${formatMicros(estimate.monthlyMaxMicros, currency)} a month (the machine on all month) unless someone stops it or it goes idle.`
      : `About ${estimate.monthlyRuns} ${estimate.monthlyRuns === 1 ? "run" : "runs"} a month: ${upTo} ${formatMicros(estimate.monthlyMaxMicros, currency)} a month.`,
  );
  lines.push(`At most ${estimate.maxRunsPerDay} runs in any 24 hours. A run holds one of the organization's running-VM slots while it runs.`);
  return lines;
}

const PAUSED: Record<string, string> = {
  "by-user": "Paused by a person.",
  "paused-all": "Paused with every other scheduled task of the organization.",
  "creator-not-manager": "Paused: the person it ran for is no longer an owner or admin.",
  "provider-disconnected": "Paused: the organization's compute provider is not connected.",
  "workspace-unavailable": "Paused: the VM is archived or deleted.",
  "workspace-private": "Paused: the VM became private and is not the task owner's.",
  "repeated-failures": "Paused after several runs in a row failed.",
  "needs-approval":
    "Paused: a run stopped at a permission request and nobody was there to answer it, so it was ended. It would stop there every time. Make the task again with a mode that asks less (Accept edits or Auto), or a prompt that needs no approval.",
  "cleanup-failed": "Paused: the VM a run started could not be stopped again. Check that it is not still running.",
  "prompt-forbidden": "Paused: its prompt would run as a command in the agent's CLI.",
  "provider-bills-asleep": "Paused: this VM's provider keeps charging for the machine after it is switched off, so ticket runs are not offered on it.",
};

/**
 * Why a paused task cannot be resumed as it is, or null when it can. The
 * server would refuse these, or pause the task again at its next run:
 * nobody is offered a Resume that would only be refused.
 */
export function resumeBlocked(schedule: Pick<CloudSchedule, "state" | "pausedReason">, runtimeSupported: boolean | null = null): string | null {
  if (schedule.state !== "paused") return null;
  switch (schedule.pausedReason) {
    case "workspace-unavailable":
      return "Its VM is archived or deleted, so it cannot run. Delete the task.";
    case "provider-disconnected":
      return "Connect the organization's compute provider first.";
    case "provider-bills-asleep":
      return ERRORS.cloud_ticket_provider_bills_asleep;
    case "prompt-forbidden":
      return "Its prompt would be refused again. Delete the task and make it with a different prompt.";
    case "needs-approval":
      return ERRORS.cloud_schedule_needs_approval;
    default:
      return runtimeSupported === false ? ERRORS.cloud_schedule_runtime_unsupported : null;
  }
}

/** Why a task is not running, or null for an active one. */
export function pausedText(schedule: Pick<CloudSchedule, "state" | "pausedReason"> & { pausedDetail?: unknown }): string | null {
  if (schedule.state !== "paused") return null;
  if (schedule.pausedReason === "merged-outside") return outsideMergeText(schedule.pausedDetail);
  return (schedule.pausedReason && PAUSED[schedule.pausedReason]) ?? "Paused.";
}

const RUN_STATE: Record<string, string> = {
  queued: "Waiting to start",
  "creating-workspace": "Creating VM",
  provisioning: "Starting the VM",
  working: "Running",
  completed: "Completed",
  succeeded: "Succeeded",
  running: "Running",
  failed: "Failed",
  skipped: "Skipped",
  canceled: "Canceled",
  expired: "Not started",
};

const RUN_CATEGORY: Record<string, string> = {
  "timed-out": "it ran past its time limit and was stopped",
  "previous-run-active": "the previous run was still going",
  missed: "its time had passed",
  "daily-cap": "24 runs had already started in 24 hours",
  "not-dispatched": "nothing picked it up in time",
  "schedule-paused": "the task was paused",
  "needs-approval": "the agent asked for an approval and nobody was there to give it; a mode that asks less (Accept edits or Auto) may let it finish",
  "agent-credential-required": "the agent has no login in this VM",
  "agent-unavailable": "the agent is not installed in this VM",
  "agent-start-failed": "the agent did not start",
  "agent-failed": "the agent reported an error",
  "agent-exited": "the agent exited",
  "project-unavailable": "the project folder is missing",
  "runtime-error": "the VM's runtime restarted or failed",
  "runtime-unsupported": "the VM's runtime cannot run scheduled tasks",
  canceled: "its turn was stopped",
  "shell-command-forbidden": "its prompt is a shell command",
  "slash-command-forbidden": "its prompt is a slash command",
  "file-mention-forbidden": "its prompt mentions a file outside the project",
  ...TICKET_ENDS,
};

const WEBHOOK_RUN_CATEGORY: Record<string, string> = {
  "webhook-payload-forbidden": "the webhook payload turned the prompt into a command or a forbidden file mention",
  "webhook-prompt-too-large": "the prompt exceeded 32 KiB after inserting the webhook payload",
};

/** "Failed: it ran past its time limit and was stopped". */
/** An unknown state from the server in sentence case: "cancel-requested" → "Cancel requested". */
function sentenceCase(word: string): string {
  const words = word.replace(/[-_]+/g, " ").trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Why a run ended, for a ticket's row, which has its phase beside it; null where the server gave no reason. */
export function runEndText(category: string | undefined | null): string | null {
  if (!category) return null;
  const words = Object.hasOwn(RUN_CATEGORY, category) ? RUN_CATEGORY[category]! : plainWords(category);
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

export function runText(run: Pick<CloudScheduleRun, "state" | "category">, webhookAvailable = false): string {
  const state = RUN_STATE[run.state] ?? sentenceCase(run.state);
  if (!run.category || run.state === "completed") return state;
  const webhookReason = webhookAvailable ? WEBHOOK_RUN_CATEGORY[run.category] : undefined;
  const unknown = plainWords(run.category);
  return `${state}: ${webhookReason ?? RUN_CATEGORY[run.category] ?? `${unknown.charAt(0).toLowerCase()}${unknown.slice(1)}`}`;
}

/** What started a run: "Schedule", "GitHub", "Started by hand". */
export function triggerText(trigger: string): string {
  const known: Record<string, string> = { schedule: "Schedule", manual: "Started by hand", webhook: "Webhook", github: "GitHub", linear: "Linear" };
  return Object.hasOwn(known, trigger) ? known[trigger]! : sentenceCase(trigger);
}

/** A time in the reader's own zone: "Oct 12, 09:00". */
export function whenText(at: number | undefined | null): string | null {
  if (!at) return null;
  return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const ERRORS: Record<string, string> = {
  organization_admin_required: "Only an owner or admin of the organization can manage scheduled tasks.",
  cloud_workspace_not_found: "That VM or scheduled task no longer exists, or is private to someone else.",
  cloud_provider_connection_required: "The organization's compute provider is not connected, so nothing could be started.",
  cloud_schedule_runtime_unsupported: "This VM's runtime cannot run scheduled tasks yet. Wake the VM once so it updates, then try again.",
  cloud_schedule_cleanup_pending: "A run of this task is still starting or stopping its VM. Pause the task, then delete it when the VM has stopped.",
  cloud_schedule_run_active: "This automation has a queued or running task. Wait for it to finish, then save again.",
  cloud_schedule_prompt_shell_command: "The prompt starts with “!”, which the agent's CLI would run as a shell command with nobody watching. Write it as a request instead.",
  cloud_schedule_prompt_slash_command: "The prompt starts with a slash command, which changes what the agent may do. Write it as a request instead.",
  cloud_schedule_prompt_file_mention: "The prompt mentions a file outside the project with “@”. Mention only files inside the project.",
  cloud_schedule_needs_approval:
    "Its runs would stop at the same permission request again, and its mode and prompt cannot be changed. Delete the task and make it again with a mode that asks less (Accept edits or Auto), or a prompt that needs no approval.",
  cloud_workspace_quota_exceeded: "There are already as many scheduled tasks as allowed (10 per VM, 50 per organization).",
  cloud_workspace_request_invalid: "The server did not accept those settings.",
  cloud_workspace_prompt_too_long: "The prompt is empty or longer than 32 KB.",
  cloud_workspace_unavailable: "The server could not be reached. Nothing was changed.",
  cloud_provisioning_paused: "New cloud VMs are paused for the organization, so nothing new starts.",
  cloud_ticket_agent_cannot_work: "This agent asks before it commits, so it cannot finish a ticket alone. Choose another agent.",
  cloud_ticket_mode_cannot_work: "In this mode no ticket can end in a pull request. Choose Full access or Auto.",
  cloud_ticket_cap_below_one_hour: "The daily cap is below one hour of this machine, so nothing could start. Raise it, or leave it blank for no cap.",
  cloud_ticket_daily_cap_reached: "This automation has started its number of tickets for 24 hours. Raise “Tickets per day”, or let it wait.",
  cloud_ticket_github_permission_missing: "The TerminalX GitHub App may not read the checks of this repository, so nothing can be verified. Accept its new permissions on GitHub, or choose “I merge”.",
  cloud_ticket_held: "Somebody else is working on this ticket, so it cannot start here now.",
  cloud_ticket_provider_bills_asleep: "This VM's provider keeps charging for the machine after it is switched off, so ticket runs are not offered on it.",
  cloud_ticket_label_required: "Name the label that starts a ticket. Without one, every new issue would start a VM.",
  cloud_ticket_run_over: "This run is already over.",
  cloud_ticket_running_limit_reached: "The organization has as many VMs running as it allows. Stop one, or raise the limit in Settings → Organizations → Compute.",
  cloud_ticket_runs_disabled: "Ticket runs are turned off on this server. A run that had started can still be stopped.",
  cloud_ticket_spend_cap_reached: "A spending cap is reached, so nothing new starts. An owner or admin can raise it.",
  cloud_schedule_estimate_not_supported: "This server cannot say yet what a scheduled task costs, so a new one cannot be saved here. Tasks that exist can still be paused, resumed and deleted.",
};

export function scheduleErrorMessage(code: string): string {
  if (code === "cloud_schedule_revision_conflict") return "Someone changed this automation. Close the form and reopen Edit to load the latest version.";
  return ERRORS[code] ?? `That did not work (${code}).`;
}

/**
 * What to say about a request that failed. A refusal this build has no words
 * for is still the server's answer: it is named as one, never as a server
 * that could not be reached.
 */
export function scheduleFailureMessage(error: unknown): string {
  const { code, refusedCode, repositories } = (error && typeof error === "object" ? error : {}) as { code?: unknown; refusedCode?: unknown; repositories?: unknown };
  const names = Array.isArray(repositories) && repositories.length ? joinNames(repositories.map(String)) : undefined;
  if (typeof refusedCode === "string" && refusedCode) return repositoryRefusal(refusedCode, names) ?? ERRORS[refusedCode] ?? `The server refused this (${refusedCode}).`;
  const name = code !== undefined ? String(code) : error instanceof Error ? error.message : String(error);
  return repositoryRefusal(name, names) ?? scheduleErrorMessage(name);
}

/** Two codes that say something else about tickets than about a schedule. */
const TICKET_WORDS: Record<string, string> = {
  cloud_workspace_quota_exceeded: "The organization has no room for another VM. Archive some, or raise the limit in Compute settings.",
  cloud_schedule_run_active: "Stop its tickets first: the trigger and the repository cannot change while tickets are queued or at work.",
};

/** `scheduleFailureMessage` for a ticket automation and its runs. */
export function ticketFailureMessage(error: unknown): string {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : null;
  return (typeof code === "string" && Object.hasOwn(TICKET_WORDS, code) ? TICKET_WORDS[code] : null) ?? scheduleFailureMessage(error);
}

export interface ScheduleForm {
  name: string;
  prompt: string;
  agent: string;
  model: string;
  effort: string;
  mode: string;
  preset: CloudScheduleTiming["preset"];
  /** "HH:MM", as a time input gives it. */
  time: string;
  weekdays: string[];
  timezone: string;
  maxRunMinutes: number;
  missedRunPolicy: "skip" | "run-once";
  completionPolicy: "suspend" | "keep";
}

export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** The zones offered in the form, the reader's own first; empty where the platform lists none. */
export function timezones(): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  try {
    return typeof supported === "function" ? supported.call(Intl, "timeZone") : [];
  } catch {
    return [];
  }
}

export function blankScheduleForm(): ScheduleForm {
  return {
    name: "",
    prompt: "",
    agent: "claude",
    model: "",
    effort: "",
    mode: SCHEDULE_DEFAULT_MODE,
    preset: "daily",
    time: "09:00",
    weekdays: ["mon"],
    timezone: localTimezone(),
    maxRunMinutes: SCHEDULE_LIMITS.defaultRunMinutes,
    missedRunPolicy: "skip",
    completionPolicy: "suspend",
  };
}

/** The form's times as the API takes them, or null while they are not a time. */
export function timingOf(form: Pick<ScheduleForm, "preset" | "time" | "weekdays" | "timezone">): CloudScheduleTiming | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(form.time);
  const hour = match ? Number(match[1]) : NaN;
  const minute = match ? Number(match[2]) : NaN;
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) || !form.timezone) return null;
  if (form.preset === "weekly" && form.weekdays.length === 0) return null;
  return { preset: form.preset, hour: form.preset === "hourly" ? 0 : hour, minute, weekdays: form.preset === "weekly" ? WEEKDAYS.map((day) => day.id).filter((day) => form.weekdays.includes(day)) : [], timezone: form.timezone };
}

/** Whether the run limit is one the server takes. */
export function validRunMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= SCHEDULE_LIMITS.minRunMinutes && minutes <= SCHEDULE_LIMITS.maxRunMinutes;
}

/** What is wrong with the form, by field; empty when it can be sent. Checked here so the person is told before anything is sent. */
export function scheduleFormErrors(form: ScheduleForm): Partial<Record<"name" | "prompt" | "time" | "weekdays" | "maxRunMinutes" | "mode", string>> {
  const errors: ReturnType<typeof scheduleFormErrors> = {};
  const name = form.name.trim();
  if (!name) errors.name = "Give the task a name.";
  else if ([...name].length > SCHEDULE_LIMITS.nameChars) errors.name = `At most ${SCHEDULE_LIMITS.nameChars} characters.`;
  const prompt = form.prompt;
  const first = prompt.trimStart();
  if (!prompt.trim()) errors.prompt = "Write what the agent should do.";
  else if (new TextEncoder().encode(prompt).length > SCHEDULE_LIMITS.promptBytes) errors.prompt = "The prompt is longer than 32 KB.";
  else if (first.startsWith("!")) errors.prompt = scheduleErrorMessage("cloud_schedule_prompt_shell_command");
  if (form.preset === "weekly" && form.weekdays.length === 0) errors.weekdays = "Pick at least one day.";
  else if (!timingOf(form)) errors.time = "Enter a time such as 09:00.";
  if (!validRunMinutes(form.maxRunMinutes)) errors.maxRunMinutes = `Between ${SCHEDULE_LIMITS.minRunMinutes} and ${SCHEDULE_LIMITS.maxRunMinutes} minutes.`;
  if (!SCHEDULE_MODES.some((mode) => mode.id === form.mode)) errors.mode = "Pick a permission mode.";
  return errors;
}

/** The create request for a form that has no errors; null otherwise. */
export function scheduleInput(form: ScheduleForm, workspaceId: string): CloudScheduleCreateInput | null {
  const schedule = timingOf(form);
  if (!schedule || Object.keys(scheduleFormErrors(form)).length > 0) return null;
  return {
    workspaceId,
    name: form.name.trim(),
    agent: form.agent,
    ...(form.model ? { model: form.model } : {}),
    ...(form.effort ? { effort: form.effort } : {}),
    mode: form.mode,
    prompt: form.prompt,
    schedule,
    missedRunPolicy: form.missedRunPolicy,
    completionPolicy: form.completionPolicy,
    maxRunMinutes: form.maxRunMinutes,
  };
}

/**
 * Whether scheduled tasks are offered to this person in an organization:
 * the server has them turned on and the person may manage them. Asked once
 * per organization, by reading the list, which wakes nothing; until the
 * answer is in, and after a refusal, nothing is offered.
 */
export type SchedulesOffer = "unknown" | "offered" | "not-offered";

const offers = new Map<string, { offer: SchedulesOffer; askedAt: number }>();
const listeners = new Set<() => void>();
/** A refusal is asked about again after this long: the feature may have been turned on, or the person made an admin. */
const RECHECK_MS = 10 * 60_000;

function setOffer(orgId: string, offer: SchedulesOffer, askedAt: number) {
  offers.set(orgId, { offer, askedAt });
  for (const listener of [...listeners]) listener();
}

export function schedulesOffer(orgId: string): SchedulesOffer {
  return offers.get(orgId)?.offer ?? "unknown";
}

export function probeSchedules(orgId: string, now = Date.now()): Promise<void> {
  const known = offers.get(orgId);
  if (known && (known.offer === "offered" || now - known.askedAt < RECHECK_MS)) return Promise.resolve();
  offers.set(orgId, { offer: known?.offer ?? "unknown", askedAt: now });
  return Promise.resolve()
    .then(() => api.cloudSchedules(null, orgId))
    .then(
      () => setOffer(orgId, "offered", now),
      () => setOffer(orgId, "not-offered", now),
    );
}

/**
 * A private workspace's tasks are its creator's alone, and the organization's
 * list does not say whose a workspace is. So for a private workspace the
 * server is asked about that workspace: an estimate, which reads and wakes
 * nothing and answers "not found" to an admin it is merely shared with.
 */
const PROBE_TIMING: CloudScheduleTiming = { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" };
const workspaceKey = (orgId: string, workspaceId: string) => `${orgId}\n${workspaceId}`;

export function probeWorkspaceSchedules(orgId: string, workspaceId: string, now = Date.now()): Promise<void> {
  const key = workspaceKey(orgId, workspaceId);
  const known = offers.get(key);
  if (known && (known.offer === "offered" || now - known.askedAt < RECHECK_MS)) return Promise.resolve();
  offers.set(key, { offer: known?.offer ?? "unknown", askedAt: now });
  return Promise.resolve()
    .then(() => api.cloudScheduleEstimate({ workspaceId, schedule: PROBE_TIMING, completionPolicy: "suspend", maxRunMinutes: SCHEDULE_LIMITS.defaultRunMinutes }, orgId))
    .then(
      () => setOffer(key, "offered", now),
      () => setOffer(key, "not-offered", now),
    );
}

export function resetSchedulesOffers() {
  offers.clear();
  for (const listener of [...listeners]) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * `schedulesOffer`, asked for when first needed. With a private workspace's
 * id, the offer also needs the server's word on that workspace.
 */
export function useSchedulesOffer(orgId: string, enabled = true, privateWorkspaceId: string | null = null): SchedulesOffer {
  const organization = useSyncExternalStore(
    subscribe,
    () => schedulesOffer(orgId),
    () => "unknown" as const,
  );
  const workspace = useSyncExternalStore(
    subscribe,
    () => (privateWorkspaceId ? schedulesOffer(workspaceKey(orgId, privateWorkspaceId)) : ("offered" as const)),
    () => "unknown" as const,
  );
  useEffect(() => {
    if (!enabled) return;
    void probeSchedules(orgId);
    if (privateWorkspaceId && organization === "offered") void probeWorkspaceSchedules(orgId, privateWorkspaceId);
  }, [orgId, enabled, privateWorkspaceId, organization]);
  return organization === "offered" ? workspace : organization;
}


export const AUTOMATION_HOLD = "Fresh-VM and GitHub automations are not enabled yet. Existing automations can still be read, paused and deleted.";
/** The events of the GitHub trigger; a ticket is a trigger of its own. */
export const GITHUB_EVENTS = [
  { value: "opened", label: "PR opened" },
  { value: "pushed", label: "PR or branch pushed" },
  { value: "merged", label: "PR merged" },
];
const pullRequestEvent = (event: string) => GITHUB_EVENTS.some(({ value }) => value === event);

export interface AutomationForm extends ScheduleForm {
  triggerKind: "timer" | "github" | "webhook" | "ticket";
  workspaceMode: "existing" | "fresh";
  archiveAfterDays: string;
  archiveOnPrMerge: boolean;
  githubTrigger: CloudScheduleGithubTrigger;
  /** The event a saved automation came with: one this build does not know may be saved again, not chosen anew. */
  savedEvent: string | null;
  /** As read from the server, or null where it sent none; shown through `autopilotShown`. */
  autopilot: CloudAutopilotSettings | null;
  ticketLimits: CloudTicketLimits | null;
  /** The automation's own daily cap, as typed. */
  ticketSpendCap: string;
  /** The saved ticket automation came without a word on archiving after days: a blank field then stays unsaid. */
  archiveUnsaid: boolean;
  /** The saved automation had ticket settings: another trigger must clear them. */
  hadTicketSettings: boolean;
}
export function blankAutomationForm(): AutomationForm {
  return { ...blankScheduleForm(), triggerKind: "timer", workspaceMode: "existing", archiveAfterDays: "", archiveOnPrMerge: false,
    githubTrigger: { repositoryId: "", event: "opened", filters: [], allowForkPullRequests: false },
    savedEvent: null, autopilot: DEFAULT_AUTOPILOT, ticketLimits: DEFAULT_TICKET_LIMITS, ticketSpendCap: "", archiveUnsaid: false, hadTicketSettings: false };
}

/** What the ticket trigger decides by itself. */
export type BeforeTickets = Pick<AutomationForm, "workspaceMode" | "completionPolicy" | "mode" | "agent" | "model" | "effort" | "archiveOnPrMerge" | "archiveAfterDays">;

/**
 * The form with another trigger. A ticket always gets a machine of its own,
 * which sleeps while it waits, and starts in Auto with an agent that can
 * finish it alone (`agents`, the server's list). `before` is what those were,
 * to give them back when the ticket trigger is left again.
 */
export function withTrigger(form: AutomationForm, kind: AutomationForm["triggerKind"], before?: BeforeTickets | null, agents: readonly string[] = []): AutomationForm {
  const { githubTrigger } = form;
  if (kind === "ticket") {
    const agent = agents.length === 0 || agents.includes(form.agent) ? {} : { agent: agents[0]!, model: "", effort: "" };
    return { ...form, ...agent, triggerKind: kind, mode: TICKET_MODE, workspaceMode: "fresh", completionPolicy: "suspend",
      archiveOnPrMerge: TICKET_CLEANUP.archiveOnPrMerge, archiveAfterDays: form.archiveAfterDays || TICKET_CLEANUP.archiveAfterDays, githubTrigger: { ...githubTrigger, event: TICKET_EVENT } };
  }
  return { ...form, triggerKind: kind, ...(form.triggerKind === "ticket" ? before : {}),
    githubTrigger: { ...githubTrigger, event: githubTrigger.event === TICKET_EVENT ? "opened" : githubTrigger.event } };
}

/** Whether this form's trigger takes the ticket settings: a ticket, or an event of a newer server that came with some. */
function takesTicketSettings(form: AutomationForm): boolean {
  if (form.triggerKind === "ticket") return true;
  return form.triggerKind === "github" && form.hadTicketSettings && !pullRequestEvent(form.githubTrigger.event);
}
export function automationFormFromConfiguration(input: CloudAutomationCreateInput, duplicate: boolean): AutomationForm {
  const defaults = blankAutomationForm();
  const { schedule, githubTrigger, webhookTrigger } = input;
  return {
    ...defaults,
    name: duplicate ? `${Array.from(input.name).slice(0, SCHEDULE_LIMITS.nameChars - 5).join("")} copy` : input.name,
    prompt: input.prompt,
    agent: input.agent,
    model: input.model ?? "",
    effort: input.effort ?? "",
    mode: input.mode,
    maxRunMinutes: input.maxRunMinutes,
    completionPolicy: input.completionPolicy,
    missedRunPolicy: input.missedRunPolicy,
    triggerKind: githubTrigger ? (githubTrigger.event === TICKET_EVENT ? "ticket" : "github") : webhookTrigger ? "webhook" : "timer",
    githubTrigger: githubTrigger ?? defaults.githubTrigger,
    savedEvent: duplicate ? null : githubTrigger?.event ?? null,
    // A copy merges nothing by itself until somebody says so for it too.
    autopilot: duplicate && input.autopilot ? { ...input.autopilot, merge: "person", ...(input.autopilot.mergeChangedTests ? { mergeChangedTests: false } : {}) } : input.autopilot ?? (githubTrigger?.event === TICKET_EVENT && !duplicate ? null : defaults.autopilot),
    ticketLimits: input.ticketLimits ?? (githubTrigger?.event === TICKET_EVENT && !duplicate ? null : defaults.ticketLimits),
    ticketSpendCap: capText(input.ticketLimits?.maxDailySpendMicros),
    archiveUnsaid: !duplicate && githubTrigger?.event === TICKET_EVENT && input.archiveAfterDays === undefined,
    hadTicketSettings: !duplicate && (input.autopilot != null || input.ticketLimits != null),
    workspaceMode: input.workspaceMode ?? "existing",
    archiveAfterDays: input.archiveAfterDays?.toString() ?? "",
    archiveOnPrMerge: input.archiveOnPrMerge ?? false,
    ...(schedule ? {
      preset: schedule.preset,
      time: [schedule.hour, schedule.minute].map((value) => String(value).padStart(2, "0")).join(":"),
      weekdays: schedule.weekdays,
      timezone: schedule.timezone,
    } : {}),
  };
}

export function validGithubValue(value: string): boolean {
  return value.trim().length > 0 && value.length <= 255 && !/[\x00-\x1f\x7f]/.test(value);
}
export function githubTriggerError(trigger: CloudScheduleGithubTrigger, repositories: CloudSelectedRepository[], savedEvent: string | null = null): string | null {
  if (!validGithubValue(trigger.repositoryId) || !repositories.some((repo) => repo.state === "accessible" && repo.id === trigger.repositoryId)) return "Choose an accessible repository with a repository ID.";
  if (!pullRequestEvent(trigger.event) && trigger.event !== TICKET_EVENT && trigger.event !== savedEvent) return "Choose one GitHub event.";
  if (trigger.event === TICKET_EVENT && !trigger.filters[labelFilterAt(trigger.filters)]?.value.trim()) return "Name the label that starts a ticket.";
  if (trigger.filters.length > 5) return "At most five filters are allowed.";
  if (trigger.filters.some((filter) => !["label", "author", "baseBranch"].includes(filter.field) || !["is", "is-not"].includes(filter.operator) || !validGithubValue(filter.value))) return "Each filter needs a nonblank value of at most 255 UTF-16 units without control characters.";
  return null;
}
export function automationFormErrors(form: AutomationForm, repositories: CloudSelectedRepository[]) {
  const errors: Record<string, string> = { ...scheduleFormErrors(form) };
  if (form.triggerKind !== "timer") {
    delete errors.time;
    delete errors.weekdays;
  }
  if (form.triggerKind === "github" || form.triggerKind === "ticket") {
    const error = githubTriggerError(form.githubTrigger, repositories, form.savedEvent);
    if (error) errors.githubTrigger = error;
  }
  if (form.triggerKind === "ticket") {
    Object.assign(errors, ticketSettingsErrors(form.autopilot, form.ticketSpendCap));
    if (!TICKET_MODES.includes(form.mode)) errors.mode = scheduleErrorMessage("cloud_ticket_mode_cannot_work");
  }
  if (form.workspaceMode === "fresh" && form.archiveAfterDays !== "" && (!/^\d+$/.test(form.archiveAfterDays) || !Number.isInteger(Number(form.archiveAfterDays)) || Number(form.archiveAfterDays) < 1 || Number(form.archiveAfterDays) > 365)) errors.cleanup = "Archive after must be a whole number from 1 to 365 days.";
  return errors;
}
/**
 * What an edit changes that tickets at work are bound to, or null. The server
 * refuses it while there are any (queued ones count too), so it is said with
 * the field and their number before anything is sent.
 */
export function heldByTickets(form: AutomationForm, saved: Pick<CloudAutomationCreateInput, "githubTrigger">, counts: TicketCounts | null): string | null {
  if (saved.githubTrigger?.event !== TICKET_EVENT) return null;
  const field = form.triggerKind !== "ticket" ? "trigger" : form.githubTrigger.repositoryId !== saved.githubTrigger.repositoryId ? "repository" : null;
  const live = liveTickets(counts);
  if (!field || !live) return null;
  return `Stop its ${live === 1 ? "ticket" : `${live} tickets`} first: the ${field} cannot change while ${live === 1 ? "it is" : "they are"} queued or at work.`;
}

/** Quote payload deliberately excludes prompt, identity, and create-only cleanup. */
export function automationEstimateInput(form: AutomationForm, workspaceId: string, repositories: CloudSelectedRepository[]): CloudAutomationEstimateInput | null {
  if (!validRunMinutes(form.maxRunMinutes)) return null;
  const base = { workspaceId, completionPolicy: form.completionPolicy, maxRunMinutes: form.maxRunMinutes,
    ...(form.workspaceMode === "fresh" ? { workspaceMode: "fresh" as const } : {}) };
  if (form.triggerKind === "github" || form.triggerKind === "ticket") {
    if (githubTriggerError(form.githubTrigger, repositories, form.savedEvent)) return null;
    return { ...base, githubTrigger: { repositoryId: form.githubTrigger.repositoryId, event: form.githubTrigger.event,
      filters: form.githubTrigger.filters.map((filter) => ({ field: filter.field, operator: filter.operator, value: filter.value.trim() })),
      allowForkPullRequests: form.githubTrigger.allowForkPullRequests ?? false } };
  }
  if (form.triggerKind === "webhook") return { ...base, webhookTrigger: {} };
  const schedule = timingOf(form);
  return schedule ? { ...base, schedule } : null;
}
export function automationInput(form: AutomationForm, workspaceId: string, repositories: CloudSelectedRepository[]): CloudAutomationCreateInput | null {
  const estimate = automationEstimateInput(form, workspaceId, repositories);
  if (!estimate || Object.keys(automationFormErrors(form, repositories)).length) return null;
  const workspace = form.workspaceMode === "fresh"
    ? { workspaceMode: "fresh" as const, ...(form.archiveAfterDays !== "" ? { archiveAfterDays: Number(form.archiveAfterDays) }
      // For tickets a blank is a choice, "never", and saying nothing would be the server's default.
      : form.triggerKind === "ticket" && !form.archiveUnsaid ? { archiveNever: true as const } : {}), archiveOnPrMerge: form.archiveOnPrMerge }
    : { workspaceMode: "existing" as const };
  // Neither is sent where neither was read or touched: the server then leaves both as they are.
  const tickets = takesTicketSettings(form)
    ? form.autopilot || form.ticketLimits || form.ticketSpendCap.trim() ? { autopilot: form.autopilot ?? DEFAULT_AUTOPILOT, ticketLimits: limitsToSend(form.ticketLimits, form.ticketSpendCap) } : {}
    : form.hadTicketSettings ? { autopilot: null, ticketLimits: null } : {};
  return { ...estimate, ...workspace, ...tickets, name: form.name.trim(), prompt: form.prompt, agent: form.agent, mode: form.mode,
    ...(form.model ? { model: form.model } : {}), ...(form.effort ? { effort: form.effort } : {}), missedRunPolicy: form.missedRunPolicy };
}
export function automationCostLines(estimate: CloudScheduleEstimate, maxRunMinutes: number, fresh: boolean, trigger: AutomationForm["triggerKind"], tickets?: { limits: CloudTicketLimits | null | undefined; spendCap: string; archiveOnPrMerge?: boolean | null }): string[] {
  // The server's monthly figure counts runs of one length; tickets are bounded by their own limits.
  if (trigger === "ticket") return ticketCostLines(estimate, ticketLimitsShown(tickets?.limits), tickets?.spendCap ?? "", tickets?.archiveOnPrMerge === true);
  const lines = costLines(estimate, maxRunMinutes);
  if (fresh) {
    lines[0] = `Each run creates a fresh VM. The quoted total is ${estimate.perRunMaxMinutes ?? "unknown"} minutes, including ${estimate.createPerRunMinutes ?? "an unspecified number of"} minutes for creation, starting, the ${maxRunMinutes}-minute run limit and reporting grace: ${formatMicros(estimate.perRunMaxMicros, estimate.currency)} per run. Creation is already included in that total.`;
    lines[1] = `${estimate.monthlyRuns} assumed runs a month: ${formatMicros(estimate.monthlyMaxMicros, estimate.currency)} a month.${estimate.keepsMachineRunning ? " Includes a machine-month for every fresh run left running." : ""}`;
  }
  if (trigger === "webhook") lines.push("Webhook estimate assumes up to 24 runs per day and 720 per month. There is no scheduled next run.");
  if (trigger === "github") lines.push("GitHub estimate assumption: 24 runs/day and 720/month, not a delivery forecast. There is no scheduled next run.");
  lines.push("Active compute only; storage and model tokens are excluded.");
  return lines;
}
