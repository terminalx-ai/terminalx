import { phase2Ready } from "@/lib/phase2Readiness";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CalendarClock, ChevronDown, ChevronRight, CircleAlert, ExternalLink, Pause, Play, Plus, Trash2, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented } from "@/components/ui/controls";
import { OnyxSelect, OnyxTimePicker, OnyxTimezonePicker } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import {
  AUTOMATION_INPUT,
  AUTOMATION_LABEL,
  AUTOMATION_TEXTAREA,
  AUTOMATION_WARNING_NOTE,
  BoundedNumberInput,
} from "@/components/automations/automationFormStyles";
import { api, type CloudAutomationDto, type CloudScheduleRun, type CloudScheduleWebhookTrigger, type CloudSelectedRepository, type CloudScheduleQuote } from "@/lib/api";
import {
  PRESETS,
  SCHEDULE_LIMITS,
  SCHEDULE_MODES,
  WEEKDAYS,
  blankAutomationForm,
  AUTOMATION_HOLD,
  automationFormErrors,
  automationFormFromConfiguration,
  automationInput,
  automationEstimateInput,
  automationCostLines,
  heldByTickets,
  describeTiming,
  modeNote,
  pausedText,
  resumeBlocked,
  runText,
  scheduleErrorMessage,
  scheduleFailureMessage,
  ticketFailureMessage,
  timezones,
  whenText,
  withTrigger,
  type AutomationForm,
  type BeforeTickets,
} from "@/lib/cloudSchedules";
import { useTicketRefresh } from "@/lib/ticketRefresh";
import { ACCEPT_EDITS_WARNING, NO_TICKET_AGENT, TICKET_AGENT_LIMIT, TICKET_EVENT, TICKET_HOLD, TICKET_MODES, branchProtectionNote, capBelowHour, capText, knowsChangedTests, providerHold, providerUnknown, ticketAgentLimits, ticketCleanupLines, ticketLimitsShown } from "@/lib/cloudTicketRuns";
import { useCloudProviderDescriptors } from "@/lib/cloudProviders";
import { getAccount, subscribeAccount } from "@/lib/account";
import { featureFlags, useFeatureFlag } from "@/lib/featureFlags";
import { managesOrganization } from "@/lib/multiOrg";
import { WebhookSecretDialog, WebhookDetails, WebhookPayloadHint } from "./WebhookDetails";
import { GithubTriggerEditor } from "./GithubTriggerEditor";
import { CloudAutomationTriggerPicker } from "./CloudAutomationTriggerPicker";
import { TicketTriggerEditor } from "./TicketTriggerEditor";
import { TicketAutopilotSettings, TicketLimitFields, TicketReach } from "./TicketRunSettings";
import { TicketAutomationSummary, TicketRunRow, WebLink } from "./TicketRuns";
import { COMPUTE_ONLY, deleteTicketsWarning, outsideMerge, pausedTicketsNotice, ticketActive, ticketCounts, ticketRun, ticketSpend, ticketsMayChange, waitingFirst, withheldText } from "@terminalx/portable/ticketRuns";
import { retireAutomationTargetScope, useAutomationFence, useAutomationScope } from "./CloudAutomationScope";
import { openCloudSession } from "@/lib/cloudDashboard";
import { findCloudWorkspace, liveCloudOrgIds, relistCloudCatalog, useCloudCatalog } from "@/lib/cloudCatalog";
import { cloudSessionKey, cloudWorkspaceKey } from "@/types/target";
import { offeredOn, useModels } from "@/lib/models";
import { AgentModelField } from "@/components/models/AgentModelField";
import { usePromptTextProps } from "@/lib/autocorrect";
import { cn } from "@/lib/cn";

/**
 * A cloud workspace's scheduled tasks (PRO-37): the list, with what each
 * costs and how its last run went; pause, resume and delete; a form for a
 * new one, which shows the cost before anything is saved; and the
 * organization's "pause all".
 *
 * Everything that starts billed compute by itself is said to do so and is
 * confirmed where it is asked for: creating a task, resuming one. Opening
 * the dialog and asking for an estimate wake nothing.
 *
 * "Pause all" is the emergency stop: it stays reachable while the list
 * cannot be read and while the form is open.
 */

const SCHEDULE_AGENTS = [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity" },
];

/** How long the form rests before its cost is asked for again. Exported for its test, which lets exactly this pass. */
export const ESTIMATE_DELAY_MS = 400;

const NO_AGENTS: string[] = [];

export interface SchedulesTarget {
  orgId: string;
  workspaceId: string;
  name: string;
}

type Confirming = { kind: "resume" | "delete"; id: string } | { kind: "pause-all" } | null;

function cloudRunPillTone(state: CloudScheduleRun["state"]): string {
  if (state === "completed") return "tx-pill-success";
  if (state === "failed" || state === "timed-out") return "tx-pill-error";
  if (state === "queued" || state === "creating-workspace" || state === "starting" || state === "working") return "tx-pill-working";
  if (state === "skipped" || state === "cancelled") return "tx-pill-waiting";
  return "tx-pill-neutral";
}

export function CloudSchedulesDialog(props: SchedulesTarget & { onClose: () => void }) {
  const { stamp, allowed } = useAutomationScope();
  if (!allowed) {
    return (
      <Dialog open onOpenChange={(open) => !open && props.onClose()}>
        <DialogContent className="rounded-[24px] border border-hairline-strong bg-popover shadow-elevated">
          <DialogTitle>Cloud automations unavailable</DialogTitle>
          <DialogDescription>Sign in and turn off data privacy mode to view cloud automations.</DialogDescription>
        </DialogContent>
      </Dialog>
    );
  }
  return <ScopedSchedulesDialog key={JSON.stringify([stamp, props.orgId, props.workspaceId])} {...props} />;
}

function ScopedSchedulesDialog({ orgId, workspaceId, name, onClose }: SchedulesTarget & { onClose: () => void }) {
  const capture = useAutomationFence();
  const listRequest = useRef(0);
  const status = useSyncExternalStore(subscribeAccount, () => getAccount().status);
  const flagEnabled = useFeatureFlag(featureFlags.organizationSetup, orgId);
  const readiness = {
    fresh: phase2Ready(status, orgId, "freshWorkspace"),
    github: phase2Ready(status, orgId, "githubTrigger"),
    webhook: phase2Ready(status, orgId, "webhookTrigger"),
    tickets: phase2Ready(status, orgId, "ticketRuns"),
  };
  const ticketAgents = status.ticketAgents?.[orgId] ?? NO_AGENTS;
  const ticketsAvailable = readiness.tickets && readiness.fresh && readiness.github && ticketAgents.length > 0;
  const webhookAvailable = readiness.webhook && flagEnabled && managesOrganization(status, orgId) === true;
  const scheduleHeld = (schedule: CloudAutomationDto) =>
    (schedule.workspaceMode === "fresh" && !readiness.fresh)
    || (!!schedule.githubTrigger && !readiness.github)
    || (!!schedule.webhookTrigger && !readiness.webhook);
  const holdOf = (schedule: CloudAutomationDto) =>
    scheduleHeld(schedule) ? AUTOMATION_HOLD
      : schedule.githubTrigger?.event === TICKET_EVENT && !readiness.tickets ? TICKET_HOLD
        : null;
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [schedules, setSchedules] = useState<CloudAutomationDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(async (quiet: boolean) => {
    const current = capture();
    const request = ++listRequest.current;
    try {
      const result = await api.cloudAutomations(workspaceId, orgId);
      if (!current() || request !== listRequest.current) return;
      setSchedules(result.schedules);
      setLoadError(null);
    } catch (e) {
      // Nobody asked for a quiet look: what was read last stays, and the next one tries again.
      if (quiet || !current() || request !== listRequest.current) return;
      setLoadError(scheduleFailureMessage(e));
    }
  }, [orgId, workspaceId, capture]);
  const reload = useCallback(() => load(false), [load]);
  const lookAgain = useCallback(() => load(true), [load]);
  useEffect(() => { void reload(); }, [reload]);
  // Not while a change is on its way: its own answer reads the list again.
  useTicketRefresh(busy === null && (schedules?.some(ticketsMayChange) ?? false), lookAgain);

  /** One change at a time; the list is read again after it, whatever became of it. */
  const act = async (key: string, work: () => Promise<string | null>) => {
    const current = capture();
    if (!current()) return;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      const message = await work();
      if (!current()) return;
      setNotice(message);
      setConfirming(null);
    } catch (e) {
      if (current()) setError(scheduleFailureMessage(e));
    } finally {
      if (current()) { setBusy(null); await reload(); }
    }
  };

  const pause = (schedule: CloudAutomationDto) => act(schedule.id, async () => (await api.cloudAutomationSetActive(schedule.id, false, orgId), pausedTicketsNotice(ticketCounts(schedule.tickets))));
  const resume = (schedule: CloudAutomationDto) => {
    if (holdOf(schedule)) return;
    return act(schedule.id, async () => (await api.cloudAutomationSetActive(schedule.id, true, orgId), null));
  };
  const remove = (schedule: CloudAutomationDto) => act(schedule.id, async () => (await api.cloudScheduleDelete(schedule.id, orgId), null));
  const pauseAll = () =>
    act("pause-all", async () => {
      const { paused } = await api.cloudSchedulesPauseAll(orgId);
      return paused === 0 ? "No scheduled task of the organization was active." : `Paused ${paused} scheduled ${paused === 1 ? "task" : "tasks"} in the organization. Resume each one by hand.`;
    });

  const [confirmClose, setConfirmClose] = useState(false);
  const [formDirty, setFormDirty] = useState(false);
  const active = schedules?.filter((schedule) => schedule.state === "active").length ?? 0;

  const requestClose = () => {
    if (creating && formDirty) setConfirmClose(true);
    else onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) requestClose(); }}>
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[44rem]"
        overlayClassName="bg-black/50 backdrop-blur-[2px]"
        className="@container max-h-[min(48rem,calc(100dvh-2rem))] gap-0 overflow-hidden rounded-[24px] border border-hairline-strong bg-popover p-0 text-popover-foreground shadow-elevated"
        data-testid="cloud-schedules-dialog"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-hairline px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="truncate text-base font-semibold tracking-tight text-foreground">
                Scheduled tasks for {name}
              </DialogTitle>
              {active > 0 && (
                <span className="tx-status-pill tx-pill-success shrink-0 text-2xs tabular-nums">
                  {active} active here
                </span>
              )}
            </div>
            <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
              An automation sends one prompt to an agent on {webhookAvailable ? `a timer, ${ticketsAvailable ? "ticket, " : ""}GitHub event or webhook` : ticketsAvailable ? "a timer, ticket or GitHub event" : "a timer or GitHub event"}, using this workspace or a fresh workspace, with nobody watching. Each run starts billed compute by itself. Only
              owners and admins of the organization can make, pause, resume or delete one.
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0 rounded-full"
            aria-label="Close"
            onClick={requestClose}
          >
            <X />
          </Button>
        </header>

        <DialogScrollArea
          aria-label="Workspace scheduled tasks"
          className="mr-0 min-h-0 flex-1 rounded-none px-5 py-4 pr-5"
        >
          <div className="flex min-w-0 flex-col gap-3 text-xs">
            {/* First, above a list of any length: "Pause all" is the emergency stop. */}
            <div className="flex flex-wrap items-center gap-2">
              {schedules && !creating && (
                <Button variant="accent" size="sm" className="rounded-full px-3.5" onClick={() => setCreating(true)} disabled={busy !== null}>
                  <Plus /> New scheduled task
                </Button>
              )}
              {confirming?.kind === "pause-all" ? (
                <span
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground"
                  data-testid="cloud-schedules-pause-all-confirm"
                >
                  <span className="min-w-0 flex-1">Pause every scheduled task in the organization, including ones on other workspaces? Nothing new starts; each is resumed by hand.</span>
                  <Button size="xs" variant="destructive" disabled={busy !== null} onClick={() => void pauseAll()}>
                    Pause all
                  </Button>
                  <Button size="xs" variant="ghost" onClick={() => setConfirming(null)}>
                    Cancel
                  </Button>
                </span>
              ) : (
                <Button size="sm" variant="outline" className="rounded-full" disabled={busy !== null} onClick={() => setConfirming({ kind: "pause-all" })}>
                  <Pause /> Pause all in the organization…
                </Button>
              )}
            </div>

            {(!readiness.fresh || !readiness.github) && (
              <p role="note" className={`${AUTOMATION_WARNING_NOTE} col-span-1`}>
                {AUTOMATION_HOLD}
              </p>
            )}
            {error && (
              <p className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
                <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">{error}</span>
              </p>
            )}
            {notice && (
              <p className="rounded-xl border border-hairline bg-well/80 px-3 py-2 text-xs text-muted-foreground">
                {notice}
              </p>
            )}
            {confirmClose && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs"
                role="alert"
                data-testid="cloud-schedules-discard-confirm"
              >
                <span className="min-w-0 flex-1 font-medium text-foreground">You have an unsaved scheduled task. Discard it and close?</span>
                <Button size="xs" variant="destructive" onClick={() => { setConfirmClose(false); onClose(); }}>
                  Discard &amp; close
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setConfirmClose(false)}>
                  Keep editing
                </Button>
              </div>
            )}

            {/* The form opens where its button was, not under the list. */}
            {creating && (
              <NewScheduleForm
                orgId={orgId}
                workspaceId={workspaceId}
                freshAvailable={readiness.fresh}
                githubAvailable={readiness.github}
                webhookAvailable={webhookAvailable}
                ticketsAvailable={ticketsAvailable}
                ticketAgents={ticketAgents}
                onDirtyChange={setFormDirty}
                onCancel={() => {
                  setCreating(false);
                  setFormDirty(false);
                }}
                onCreated={(secret) => {
                  if (webhookAvailable && secret) setCreatedSecret(secret);
                  setCreating(false);
                  setFormDirty(false);
                  void reload();
                }}
              />
            )}
            {webhookAvailable && createdSecret && <WebhookSecretDialog secret={createdSecret} onClose={() => setCreatedSecret(null)} />}
            {!schedules && !loadError && (
              <div className="flex items-center gap-2 py-4 text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-4" /> Reading scheduled tasks…
              </div>
            )}
            {loadError && (
              <p
                role="alert"
                className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-destructive"
                data-testid="cloud-schedules-load-error"
              >
                <span className="min-w-0 flex-1">Could not load the scheduled tasks. {loadError}</span>
                <Button size="xs" variant="outline" onClick={() => void reload()}>Try again</Button>
              </p>
            )}
            {schedules && schedules.length === 0 && !creating && (
              <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-hairline bg-card/40 px-4 py-8 text-center">
                <CalendarClock className="size-5 text-faint" />
                <p className="text-muted-foreground">This workspace has no scheduled tasks.</p>
              </div>
            )}
            {schedules && schedules.length > 0 && (
              <ul className="flex flex-col gap-2.5" data-testid="cloud-schedules-list">
                {schedules.map((schedule) => (
                  <ScheduleRow
                    key={schedule.id}
                    schedule={schedule}
                    orgId={orgId}
                    busy={busy !== null}
                    webhookAvailable={webhookAvailable}
                    resumeBlocked={holdOf(schedule) ?? resumeBlocked(schedule)}
                    confirming={confirming && "id" in confirming && confirming.id === schedule.id ? confirming.kind : null}
                    onPause={() => void pause(schedule)}
                    onAskResume={() => setConfirming({ kind: "resume", id: schedule.id })}
                    onResume={() => void resume(schedule)}
                    onAskDelete={() => setConfirming({ kind: "delete", id: schedule.id })}
                    onDelete={() => void remove(schedule)}
                    onCancel={() => setConfirming(null)}
                    onChanged={() => void reload()}
                    onLeave={requestClose}
                  />
                ))}
              </ul>
            )}
            {/* Once for all the figures of the page; the form has it beside its own. */}
            {!creating && schedules?.some((schedule) => ticketSpend(schedule.spend)) && (
              <p data-testid="ticket-cost-note" className="px-1 text-2xs text-muted-foreground">What tickets cost here: {COMPUTE_ONLY.charAt(0).toLowerCase()}{COMPUTE_ONLY.slice(1)}</p>
            )}
          </div>
        </DialogScrollArea>
      </DialogContent>
    </Dialog>
  );
}

function ScheduleRow({
  orgId,
  schedule,
  busy,
  resumeBlocked: blocked,
  webhookAvailable,
  confirming,
  onPause,
  onAskResume,
  onResume,
  onAskDelete,
  onDelete,
  onCancel,
  onChanged,
  onLeave,
}: {
  orgId: string;
  schedule: CloudAutomationDto;
  busy: boolean;
  webhookAvailable: boolean;
  /** Why Resume would only be refused, or null. */
  resumeBlocked: string | null;
  confirming: "resume" | "delete" | null;
  onPause: () => void;
  onAskResume: () => void;
  onResume: () => void;
  onAskDelete: () => void;
  onDelete: () => void;
  onCancel: () => void;
  /** A run was stopped or started: the counts beside it are old. */
  onChanged: () => void;
  /** A run's workspace was opened, which happens behind this dialog. */
  onLeave: () => void;
}) {
  const [showRuns, setShowRuns] = useState(false);
  const paused = pausedText(schedule);
  const outside = schedule.state === "paused" && schedule.pausedReason === "merged-outside" ? outsideMerge(schedule.pausedDetail) : null;
  const [showWebhook, setShowWebhook] = useState(false);
  const [rotatedTrigger, setRotatedTrigger] = useState<CloudScheduleWebhookTrigger | null>(null);
  const webhook = webhookAvailable ? schedule.webhookTrigger : null;
  const latestWebhook = rotatedTrigger && webhook && (rotatedTrigger.secretUpdatedAt ?? 0) >= (webhook.secretUpdatedAt ?? 0) ? rotatedTrigger : webhook;
  const tickets = schedule.githubTrigger?.event === TICKET_EVENT;
  const triggerKind = webhook ? "webhook" : tickets ? "ticket" : schedule.githubTrigger ? "github" : "timer";
  const next = schedule.githubTrigger || webhook ? null : whenText(schedule.nextRunAt);
  const last = schedule.lastRun;
  return (
    <li
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border border-hairline px-4 py-3 transition-colors hover:border-hairline-strong",
        paused ? "bg-well/40" : "bg-card/80",
      )}
      data-testid={`cloud-schedule-${schedule.id}`}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-well/80">
            <CalendarClock className="size-3.5 text-muted-foreground" />
          </div>
          <span className="min-w-0 truncate text-sm font-medium text-foreground" title={schedule.name}>
            {schedule.name}
          </span>
          <span className={cn("tx-status-pill shrink-0 text-2xs", paused ? "tx-pill-neutral" : "tx-pill-success")}>
            {paused ? "Paused" : "Active"}
          </span>
        </div>
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {paused ? (
            <Button size="xs" variant="secondary" disabled={busy || blocked !== null} title={blocked ?? undefined} onClick={onAskResume}>
              <Play /> Resume…
            </Button>
          ) : (
            <Button size="xs" variant="ghost" disabled={busy} onClick={onPause}>
              <Pause /> Pause
            </Button>
          )}
          <Button size="icon-xs" variant="ghost" className="hover:text-destructive" disabled={busy} onClick={onAskDelete} aria-label={`Delete ${schedule.name}`}>
            <Trash2 />
          </Button>
        </span>
      </div>

      <p className="text-xs text-muted-foreground">
        {tickets ? "A ticket is ready" : schedule.githubTrigger ? `GitHub · ${schedule.githubTrigger.event} · ${schedule.githubTrigger.repositoryId}` : webhook ? "Webhook" : schedule.schedule ? describeTiming(schedule.schedule) : "Trigger unavailable"} · {tickets ? "A VM per ticket" : schedule.workspaceMode === "fresh" ? "New workspace per run" : "Existing workspace"} · {schedule.agent}
        {schedule.mode ? ` · ${SCHEDULE_MODES.find((mode) => mode.id === schedule.mode)?.label ?? schedule.mode}` : ""}{tickets ? "" : ` · stops after ${schedule.maxRunMinutes} minutes`}
      </p>

      {schedule.githubTrigger && (
        <p className="text-2xs text-muted-foreground">
          {schedule.githubTrigger.filters.map((filter) => `${filter.field} ${filter.operator} ${filter.value}`).join(" AND ") || "No filters"}.{tickets ? "" : ` Allow pull requests from forks: ${schedule.githubTrigger.allowForkPullRequests ? "Yes" : "No"}.`}
        </p>
      )}
      {schedule.workspaceMode === "fresh" && (schedule.archiveAfterDays || schedule.archiveOnPrMerge) && (
        <p className="text-2xs text-muted-foreground">
          {schedule.archiveAfterDays ? `Archive after ${schedule.archiveAfterDays} days. ` : ""}
          {schedule.archiveOnPrMerge ? "Archive when the PR merges." : ""}
        </p>
      )}
      {paused && (
        <p className={cn("text-2xs font-medium", outside ? "rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-foreground" : "text-muted-foreground")}>
          {paused}
          {outside?.at ? ` It was seen ${whenText(outside.at)}.` : ""}
          {outside?.url && <> <WebLink url={outside.url} label={`Open commit ${outside.commit ?? ""} on GitHub`.replace("  ", " ")}>Open the commit</WebLink></>}
        </p>
      )}
      {blocked && (
        <p className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-2xs text-muted-foreground" data-testid="cloud-schedule-resume-blocked">
          It cannot be resumed: {blocked}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
        {next && !paused && <span>Next run {next}.</span>}
        {/* A ticket automation has many runs at once: their counts say more than the newest one. */}
        {!(tickets && schedule.tickets) && (
          <span>
            {last ? `Last run ${whenText(last.scheduledFor)}: ${runText(last, webhookAvailable)}.` : "It has not run yet."}
          </span>
        )}
      </div>
      <TicketAutomationSummary automation={schedule} />

      <CostLines folded={tickets}>
        {automationCostLines(schedule.estimate, schedule.maxRunMinutes, schedule.workspaceMode === "fresh", triggerKind, { limits: schedule.ticketLimits, spendCap: capText(schedule.ticketLimits?.maxDailySpendMicros), archiveOnPrMerge: schedule.archiveOnPrMerge })
          .filter((line) => line !== COMPUTE_ONLY || !tickets)
          .map((line) => (
            <li key={line}>{line}</li>
          ))}
      </CostLines>

      <div className="flex flex-wrap items-center gap-1.5 border-t border-hairline pt-2">
        <Button size="xs" variant="ghost" aria-expanded={showRuns} onClick={() => setShowRuns((value) => !value)}>
          {showRuns ? <ChevronDown /> : <ChevronRight />}
          {tickets ? (showRuns ? "Hide tickets" : "Show tickets") : showRuns ? "Hide runs" : "Show runs"}
        </Button>
        {webhook && (
          <Button size="xs" variant="ghost" aria-expanded={showWebhook} onClick={() => setShowWebhook((value) => !value)}>
            {showWebhook ? <ChevronDown /> : <ChevronRight />}
            {showWebhook ? "Hide webhook details" : "Show webhook details"}
          </Button>
        )}
      </div>

      {webhook && showWebhook && latestWebhook && (
        <WebhookDetails trigger={latestWebhook} orgId={orgId} scheduleId={schedule.id} disabled={busy} onRotated={setRotatedTrigger} />
      )}
      {showRuns && <CloudAutomationRuns schedule={schedule} orgId={orgId} webhookAvailable={webhookAvailable} onChanged={onChanged} onLeave={onLeave} />}

      {confirming === "resume" && !blocked && (
        <p className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground" data-testid="cloud-schedule-resume-confirm">
          <span className="min-w-0 flex-1">Resuming starts billed compute by itself again on matching triggers, and the task then runs under your account.</span>
          <Button size="xs" variant="accent" disabled={busy} onClick={onResume}>
            Resume
          </Button>
          <Button size="xs" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </p>
      )}
      {confirming === "delete" && (
        <p className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-foreground" data-testid="cloud-schedule-delete-confirm">
          <span className="min-w-0 flex-1">
            {tickets
              ? `Delete this automation, its prompt and its tickets' history? ${deleteTicketsWarning(ticketCounts(schedule.tickets)) ?? ""}`.trim()
              : "Delete this task, its prompt and its run history? Pending workspace cleanup may prevent deletion."}
          </span>
          <Button size="xs" variant="destructive" disabled={busy} onClick={onDelete}>
            Delete
          </Button>
          <Button size="xs" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </p>
      )}
    </li>
  );
}

/** What a task may cost, as the lines of a box. A ticket automation's row has its real spend, so there they are its folded limits. */
function CostLines({ folded, children }: { folded: boolean; children: React.ReactNode }) {
  const lines = <ul className="space-y-0.5 rounded-lg border border-hairline bg-well/60 px-3 py-2 text-2xs leading-relaxed text-faint">{children}</ul>;
  if (!folded) return lines;
  return (
    <details data-testid="ticket-limits" className="group">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded text-2xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-3 transition-transform group-open:rotate-90" /> Limits
      </summary>
      <div className="mt-1.5">{lines}</div>
    </details>
  );
}

function allocatedRunWorkspaceId(schedule: CloudAutomationDto, run: CloudScheduleRun): string | null {
  if (schedule.workspaceMode === "fresh" && run.workspaceId === schedule.workspaceId) return null;
  return run.workspaceId || null;
}

function CloudAutomationRuns({ schedule, orgId, webhookAvailable, onChanged, onLeave }: { schedule: CloudAutomationDto; orgId: string; webhookAvailable: boolean; onChanged: () => void; onLeave: () => void }) {
  const capture = useAutomationFence();
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof api.cloudAutomation>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const catalog = useCloudCatalog();
  const [catalogRelisted, setCatalogRelisted] = useState(false);
  const { status } = getAccount();
  const org = catalog.orgs[orgId];
  const [catalogAtOpen] = useState(() => ({ at: Date.now(), workspaces: org?.workspaces }));
  // A context change can retain the previous rows. A fresh list can share its
  // request timestamp with the panel opening, but it publishes new rows.
  const canUseCatalog = catalogRelisted && org?.source === "live" && !org.error
    && org.requestedAt != null && org.requestedAt >= catalogAtOpen.at && org.workspaces !== catalogAtOpen.workspaces
    && catalog.owner === status.identity?.email && catalog.revision === (status.context?.revision ?? null)
    && liveCloudOrgIds(status).includes(orgId);
  useEffect(() => {
    const current = capture();
    let stale = false;
    api.cloudAutomation(schedule.id, orgId).then((answer) => {
      if (!current() || stale) return;
      setDetail(answer);
      if (answer.schedule.workspaceMode === "fresh" && answer.runs.some((run) => allocatedRunWorkspaceId(answer.schedule, run))) {
        void relistCloudCatalog(orgId).then(() => {
          if (current() && !stale) setCatalogRelisted(true);
        }, () => undefined);
      }
    }, (e: unknown) => { if (current() && !stale) setError(scheduleFailureMessage(e)); });
    return () => { stale = true; };
  }, [schedule.id, orgId, capture]);

  const live = detail?.runs.some((run) => { const ticket = ticketRun(run); return ticket !== null && ticketActive(ticket); }) ?? false;
  // Two looks may cross, a slow one and the next: only the newest counts, so nobody sees a ticket go back a step.
  const looks = useRef(0);
  const readAgain = useCallback(async () => {
    const current = capture();
    const look = ++looks.current;
    try {
      const answer = await api.cloudAutomation(schedule.id, orgId);
      if (current() && look === looks.current) setDetail(answer);
    } catch {
      /* what was read last stays; the next look tries again */
    }
  }, [schedule.id, orgId, capture]);
  // Also before the first ticket: "No ticket has started yet" must not stand there while one is at work.
  useTicketRefresh(live || ticketsMayChange(schedule), readAgain);

  /** Stop or start one ticket, then read the rows again: the answer is about one run, and a free place starts another. */
  const act = async (work: () => Promise<CloudScheduleRun>) => {
    const current = capture();
    if (acting || !current()) return;
    setActing(true);
    setActionError(null);
    try {
      const changed = await work();
      if (!current()) return;
      setDetail((before) => before && { ...before, runs: before.runs.map((run) => (run.id === changed.id ? changed : run)) });
      onChanged();
    } catch (e) {
      if (current()) setActionError(ticketFailureMessage(e));
    } finally {
      if (current()) {
        setActing(false);
        await readAgain();
      }
    }
  };

  if (error) {
    return (
      <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-2xs text-destructive">
        Could not read runs. {error}
      </p>
    );
  }
  if (!detail) {
    return (
      <p className="flex items-center gap-1.5 px-1 py-1 text-2xs text-muted-foreground">
        <ProcessingMark tone="current" decorative className="size-3" /> Reading runs…
      </p>
    );
  }
  const ofTickets = detail.schedule.githubTrigger?.event === TICKET_EVENT;
  const spend = ticketSpend(detail.schedule.spend) ?? (detail.schedule.estimate.currency ? { currency: detail.schedule.estimate.currency, mixed: false } : null);
  const branchNote = ofTickets ? branchProtectionNote(detail.schedule.defaultBranchProtected) : null;
  const withheld = ofTickets ? withheldText(detail.schedule.withheld) : null;
  return (
    <>
    {actionError && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-2xs text-destructive">{actionError}</p>}
    {branchNote && <p data-testid="branch-protection-note" className="rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-2xs text-foreground">{branchNote}</p>}
    {withheld && <p className="px-1 text-2xs leading-relaxed text-muted-foreground wrap-anywhere">{withheld}</p>}
    <ul aria-label={ofTickets ? "Tickets" : "Runs"} className="flex flex-col gap-1.5">
      {detail.runs.length === 0 && (
        <li className="rounded-lg border border-dashed border-hairline px-3 py-2 text-2xs text-muted-foreground">{ofTickets ? "No ticket has started yet." : "No runs yet."}</li>
      )}
      {(ofTickets ? waitingFirst(detail.runs, ticketRun) : detail.runs).map((run) => {
        const workspaceId = allocatedRunWorkspaceId(detail.schedule, run);
        const freshWorkspaceId = detail.schedule.workspaceMode === "fresh" ? workspaceId : null;
        const workspace = freshWorkspaceId && canUseCatalog ? findCloudWorkspace(catalog, orgId, freshWorkspaceId)?.workspace : null;
        const workspaceName = workspace?.orgId === orgId && workspace.you?.role !== "none" && workspace.state !== "destroyed" ? workspace.name.trim() : "";
        const trigger = webhookAvailable && run.trigger === "webhook" ? "Webhook"
          : webhookAvailable && run.trigger === "manual" ? "Manual" : run.trigger;
        const ticket = ticketRun(run);
        const open = workspaceId
          ? () => {
            openCloudSession(run.sessionId ? cloudSessionKey(orgId, workspaceId, run.sessionId) : cloudWorkspaceKey(orgId, workspaceId), run.tabId);
            onLeave();
          }
          : null;
        const place = (
          <>
            {run.workBranch && <p className="font-mono text-faint">Branch: {run.workBranch}</p>}
            {run.archivedAt ? (
              <p className="text-faint">Archived {whenText(run.archivedAt)}</p>
            ) : run.archiveAt && !ticket ? (
              <p className="text-faint">Archive due {whenText(run.archiveAt)}; archival not observed.</p>
            ) : null}
          </>
        );
        if (ticket) {
          return (
            <TicketRunRow
              key={run.id}
              run={run}
              ticket={ticket}
              spend={spend}
              busy={acting}
              onStop={() => act(() => api.cloudAutomationRunStop(orgId, schedule.id, run.id))}
              onStartNow={() => act(() => api.cloudAutomationRunStartNow(orgId, schedule.id, run.id))}
              onOpen={open}
            >
              {place}
            </TicketRunRow>
          );
        }
        return (
          <li
            key={run.id}
            data-testid={`automation-run-${run.id}`}
            className="flex min-w-0 flex-col gap-1 rounded-lg border border-hairline bg-well/50 px-3 py-2 text-2xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 font-medium text-foreground">
                {whenText(run.scheduledFor)} ·{" "}
                <span className={cn("tx-status-pill align-middle text-2xs", cloudRunPillTone(run.state))}>
                  {runText(run, webhookAvailable)}
                </span>{" "}
                · {trigger}
              </p>
              {open ? (
                <Button size="xs" variant="secondary" onClick={open}>
                  Open run workspace <ExternalLink />
                </Button>
              ) : (
                <p className="text-faint">Run workspace not allocated.</p>
              )}
            </div>
            {freshWorkspaceId && (
              <p className="wrap-anywhere text-muted-foreground">
                {workspaceName ? `Workspace ${workspaceName}` : `Workspace ID ${freshWorkspaceId}`}
              </p>
            )}
            {place}
          </li>
        );
      })}
    </ul>
    </>
  );
}

export interface OrganizationAutomationDraft {
  kind: "edit" | "duplicate";
  schedule: CloudAutomationDto & { updatedAt: number };
  configuration: Parameters<typeof automationFormFromConfiguration>[0];
}

export function OrganizationAutomationEditor({ orgId, draft, onClose, onSaved }: {
  orgId: string;
  draft: OrganizationAutomationDraft;
  onClose: () => void;
  onSaved: (schedule: CloudAutomationDto, secret?: string) => void;
}) {
  const status = useSyncExternalStore(subscribeAccount, () => getAccount().status);
  const flagEnabled = useFeatureFlag(featureFlags.organizationSetup, orgId);
  const [formDirty, setFormDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const title = draft.kind === "edit" ? "Edit automation" : "Duplicate automation";
  if (!phase2Ready(status, orgId, "organizationAutomations")) return null;

  const requestClose = () => {
    if (formDirty) setConfirmClose(true);
    else onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) requestClose(); }}>
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[44rem]"
        overlayClassName="bg-black/50 backdrop-blur-[2px]"
        data-testid="organization-automation-editor"
        onEscapeKeyDown={(event) => {
          if (formDirty) {
            event.preventDefault();
            setConfirmClose(true);
          }
        }}
        onPointerDownOutside={(event) => {
          if (formDirty) {
            event.preventDefault();
            setConfirmClose(true);
          }
        }}
        className="@container max-h-[min(48rem,calc(100dvh-2rem))] gap-0 overflow-hidden rounded-[24px] border border-hairline-strong bg-popover p-0 text-popover-foreground shadow-elevated"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-hairline px-5 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <DialogTitle className="truncate text-base font-semibold tracking-tight text-foreground">{title}</DialogTitle>
              {formDirty && <span className="tx-status-pill tx-pill-waiting shrink-0 text-2xs">Unsaved</span>}
            </div>
            <DialogDescription className="mt-0.5 text-xs text-muted-foreground">
              Review the settings and confirm provider spend before saving.
            </DialogDescription>
          </div>
          <Button variant="ghost" size="icon-sm" className="shrink-0 rounded-full" aria-label="Close" onClick={requestClose}>
            <X />
          </Button>
        </header>

        <DialogScrollArea
          aria-label={title}
          className="mr-0 min-h-0 flex-1 rounded-none px-5 py-4 pr-5"
        >
          {confirmClose && (
            <div
              className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs"
              role="alert"
              data-testid="cloud-schedules-discard-confirm"
            >
              <span className="min-w-0 flex-1 font-medium text-foreground">Discard your unsaved changes and close?</span>
              <Button size="xs" variant="destructive" onClick={() => { setConfirmClose(false); onClose(); }}>
                Discard &amp; close
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setConfirmClose(false)}>
                Keep editing
              </Button>
            </div>
          )}
          <NewScheduleForm
            orgId={orgId}
            workspaceId={draft.configuration.workspaceId}
            freshAvailable={phase2Ready(status, orgId, "freshWorkspace")}
            githubAvailable={phase2Ready(status, orgId, "githubTrigger")}
            webhookAvailable={phase2Ready(status, orgId, "webhookTrigger") && flagEnabled && managesOrganization(status, orgId) === true}
            ticketsAvailable={phase2Ready(status, orgId, "ticketRuns") && phase2Ready(status, orgId, "freshWorkspace") && phase2Ready(status, orgId, "githubTrigger") && Boolean(status.ticketAgents?.[orgId]?.length)}
            ticketAgents={status.ticketAgents?.[orgId] ?? NO_AGENTS}
            initialDraft={draft}
            onDirtyChange={setFormDirty}
            onCancel={requestClose}
            onCreated={(secret, schedule) => {
              setFormDirty(false);
              onSaved(schedule, secret);
            }}
          />
        </DialogScrollArea>
      </DialogContent>
    </Dialog>
  );
}

function NewScheduleForm({ orgId, workspaceId, freshAvailable, githubAvailable, webhookAvailable, ticketsAvailable, ticketAgents, initialDraft, onDirtyChange, onCancel, onCreated }: {
  orgId: string;
  workspaceId: string;
  freshAvailable: boolean;
  githubAvailable: boolean;
  webhookAvailable: boolean;
  ticketsAvailable: boolean;
  /** The agents the server lets work on tickets; the others are shown and cannot be chosen for them. */
  ticketAgents: readonly string[];
  initialDraft?: OrganizationAutomationDraft;
  onDirtyChange?: (dirty: boolean) => void;
  onCancel: () => void;
  onCreated: (secret: string | undefined, schedule: CloudAutomationDto) => void;
}) {
  const capture = useAutomationFence();
  const [form, setForm] = useState<AutomationForm>(() => initialDraft
    ? automationFormFromConfiguration(initialDraft.configuration, initialDraft.kind === "duplicate")
    : blankAutomationForm());
  const baselineRef = useRef<string>(JSON.stringify(form));
  const [maxRunText, setMaxRunText] = useState(() => String(form.maxRunMinutes));
  const [repositories, setRepositories] = useState<CloudSelectedRepository[]>([]);
  const [repositoryError, setRepositoryError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [estimateAttempt, setEstimateAttempt] = useState(0);

  useEffect(() => {
    const dirty = initialDraft
      ? JSON.stringify(form) !== baselineRef.current
      : Boolean(form.name.trim() || form.prompt.trim());
    onDirtyChange?.(dirty);
  }, [form, initialDraft, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const tickets = form.triggerKind === "ticket";
  const readsRepositories = form.triggerKind === "github" || tickets;
  const ticketsReady = phase2Ready(getAccount().status, orgId, "ticketRuns") && freshAvailable && githubAvailable;

  useEffect(() => {
    if (!readsRepositories || !githubAvailable) return;
    const current = capture();
    let stale = false;
    setRepositories([]);
    setRepositoryError(null);
    api.cloudWorkspaceRepositories(orgId).then((answer) => {
      if (current() && !stale) setRepositories(answer.repositories);
    }, (error: unknown) => { if (current() && !stale) setRepositoryError(scheduleFailureMessage(error)); });
    return () => { stale = true; };
  }, [orgId, readsRepositories, githubAvailable, capture]);

  const textProps = usePromptTextProps();
  const [touched, setTouched] = useState(false);
  // The settings whose cost was agreed to, not a bare tick: an agreement
  // holds only for the cost it was given for.
  const [agreedKey, setAgreedKey] = useState<string | null>(null);
  // The answer, with the settings it was asked for. Only an answer for the
  // settings on screen is shown or agreed to: while another is on its way
  // (or never comes) there is no cost, no tick and no save.
  const [answered, setAnswered] = useState<{ key: string; quote: CloudScheduleQuote } | null>(null);
  const [quoteError, setQuoteError] = useState<{ key: string; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const savingNow = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const models = offeredOn(useModels(), false);
  const zones = useMemo(() => {
    const listed = timezones();
    return listed.includes(form.timezone) || listed.length === 0 ? listed : [form.timezone, ...listed];
    // The zone list is the platform's; only the form's own zone can be missing from it.
  }, [form.timezone]);
  const update = <K extends keyof AutomationForm>(key: K, value: AutomationForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    if (!["name", "prompt", "agent", "model", "effort", "mode", "missedRunPolicy", "autopilot"].includes(key)) {
      setRevision((value) => value + 1);
      setAgreedKey(null);
    }
  };
  // What the ticket trigger replaced, given back when it is left again.
  const beforeTickets = useRef<BeforeTickets | null>(null);
  const chooseTrigger = (kind: AutomationForm["triggerKind"]) => {
    if (kind === form.triggerKind) return;
    if (kind === "ticket") {
      const { workspaceMode, completionPolicy, mode, agent, model, effort, archiveOnPrMerge, archiveAfterDays } = form;
      beforeTickets.current = { workspaceMode, completionPolicy, mode, agent, model, effort, archiveOnPrMerge, archiveAfterDays };
    }
    setForm((current) => withTrigger(current, kind, beforeTickets.current, ticketAgents));
    setRevision((value) => value + 1);
    setAgreedKey(null);
  };
  const errors = automationFormErrors(form, repositories);
  // The price of the machine does not change with the form: the last one read holds while another quote is on its way.
  const price = answered?.quote.estimate ?? initialDraft?.schedule.estimate;
  // What the server said about the branch was said of the saved repository.
  const sameRepository = form.githubTrigger.repositoryId === initialDraft?.configuration.githubTrigger?.repositoryId;
  const lowCap = form.triggerKind === "ticket" ? capBelowHour(form.ticketSpendCap, price) : null;
  if (lowCap) errors.spendCap = lowCap;
  const agents = tickets && ticketsAvailable
    ? SCHEDULE_AGENTS.map((agent) => (ticketAgents.includes(agent.id) ? agent : { ...agent, disabled: true, hint: TICKET_AGENT_LIMIT }))
    : SCHEDULE_AGENTS;
  const agentLimits = ticketAgentLimits(agents.filter((agent) => "disabled" in agent).map((agent) => agent.name));
  const agentHeld = tickets && ticketsAvailable && !ticketAgents.includes(form.agent);
  const modes = tickets ? SCHEDULE_MODES.filter((mode) => TICKET_MODES.includes(mode.id) || mode.id === form.mode) : SCHEDULE_MODES;
  const shown = touched ? errors : {};

  // Every ticket's VM is made from this workspace, on its provider.
  const provider = findCloudWorkspace(useCloudCatalog(), orgId, workspaceId)?.workspace.provider;
  const descriptor = useCloudProviderDescriptors().get(provider ?? "");
  const billsAsleep = providerHold(descriptor);
  const billingUnknown = tickets ? providerUnknown(descriptor) : null;
  const held = (form.workspaceMode === "fresh" && !freshAvailable)
    || (form.triggerKind === "github" && !githubAvailable)
    || (form.triggerKind === "webhook" && !webhookAvailable)
    || (tickets && (!ticketsAvailable || billsAsleep !== null));
  const holdText = tickets && ticketsAvailable && billsAsleep ? billsAsleep
    : tickets && ticketsReady && ticketAgents.length === 0 ? NO_TICKET_AGENT
      : tickets && freshAvailable && githubAvailable ? TICKET_HOLD : AUTOMATION_HOLD;
  const estimateInput = automationEstimateInput(form, workspaceId, repositories);
  const estimateKey = estimateInput ? JSON.stringify(estimateInput) : null;
  // Revision prevents A → B → A from reviving a previous quote/agreement.
  const quoteKey = estimateKey && !held ? JSON.stringify([estimateKey, revision]) : null;
  useEffect(() => {
    if (!estimateKey || !quoteKey) return;
    const current = capture();
    let stale = false;
    const timer = setTimeout(() => {
      if (!current()) return;
      api.cloudAutomationEstimate(JSON.parse(estimateKey), orgId).then(
        (answer) => {
          if (!current() || stale) return;
          setAnswered({ key: quoteKey, quote: answer });
          setQuoteError(null);
        },
        (e: unknown) => {
          if (!current() || stale) return;
          setAnswered(null);
          setQuoteError({ key: quoteKey, message: scheduleFailureMessage(e) });
        },
      );
    }, ESTIMATE_DELAY_MS);
    return () => { stale = true; clearTimeout(timer); };
  }, [orgId, workspaceId, estimateKey, quoteKey, estimateAttempt, capture]);
  const quote = answered && answered.key === quoteKey ? answered.quote : null;
  const failed = quoteError && quoteError.key === quoteKey ? quoteError.message : null;

  const unsupported = quote?.supported === false;
  // What a create would be refused for whatever the form says: said with
  // the cost, before anyone agrees to it.
  const refusal = quote?.refusal ?? null;
  const bound = initialDraft?.kind === "edit" ? heldByTickets(form, initialDraft.configuration, ticketCounts(initialDraft.schedule.tickets)) : null;
  const agreeable = !held && !bound && !agentHeld && !(tickets && errors.mode) && !errors.cleanup && !errors.spendCap && quote !== null && !unsupported && !refusal;
  const consent = tickets
    ? "I understand every matching ticket starts a VM and billed compute by itself, with nobody watching, within the limits and at the cost shown above."
    : "I understand this task starts the workspace and billed compute by itself, with nobody watching, at the cost shown above.";
  // A changed cost has not been agreed to.
  const confirmed = agreeable && agreedKey !== null && agreedKey === quoteKey;
  const save = async () => {
    setTouched(true);
    const current = capture();
    const input = automationInput(form, workspaceId, repositories);
    if (!current() || savingNow.current || !input || !confirmed || !agreeable) return;
    savingNow.current = true;
    setSaving(true);
    setError(null);
    try {
      if (initialDraft?.kind === "edit") {
        const { id, updatedAt } = initialDraft.schedule;
        const result = await api.cloudAutomationPatch(orgId, id, input, updatedAt);
        if (current()) onCreated(undefined, result);
      } else {
        const result = await api.cloudAutomationCreate(input, orgId);
        if (current()) onCreated(input.webhookTrigger ? result.webhookSecret : undefined, result);
      }
    } catch (e) {
      if (current()) setError(initialDraft?.kind === "edit" && initialDraft.configuration.githubTrigger?.event === TICKET_EVENT ? ticketFailureMessage(e) : scheduleFailureMessage(e));
    } finally {
      savingNow.current = false;
      if (current()) setSaving(false);
    }
  };

  return (
    <form
      className="flex min-w-0 flex-col gap-3.5 rounded-xl border border-hairline bg-card/60 p-4 text-xs"
      data-testid="cloud-schedule-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {!initialDraft && <p className="text-sm font-semibold tracking-tight text-foreground">New scheduled task</p>}

      <div className="flex min-w-0 flex-col gap-1">
        <label className={AUTOMATION_LABEL}>
          Name
          <input
            aria-label="Name"
            className={AUTOMATION_INPUT}
            maxLength={SCHEDULE_LIMITS.nameChars}
            placeholder="Nightly triage"
            value={form.name}
            onChange={(event) => update("name", event.target.value)}
          />
        </label>
        {shown.name && <span className="text-2xs text-destructive">{shown.name}</span>}
      </div>

      <div className="flex min-w-0 flex-col gap-1">
        <label className={AUTOMATION_LABEL}>
          Prompt
          <textarea
            aria-label="Prompt"
            {...textProps}
            rows={4}
            className={AUTOMATION_TEXTAREA}
            placeholder="What should the agent do each time? It cannot be a slash command or a “!” shell command."
            value={form.prompt}
            onChange={(event) => update("prompt", event.target.value)}
          />
        </label>
        {shown.prompt && <span className="text-2xs text-destructive">{shown.prompt}</span>}
      </div>

      <div className="grid grid-cols-1 gap-3 @[420px]:grid-cols-2">
        <div className={cn(AUTOMATION_LABEL, "col-span-full")}>
          <span>Agent and model</span>
          {/* The shared model picker. A scheduled run stores no Fast, so none is offered here. */}
          <AgentModelField
            testIdPrefix="cloud-schedule-agent"
            value={{ agent: form.agent, model: form.model, effort: form.effort }}
            onChange={(next) => setForm((current) => ({ ...current, agent: next.agent, model: next.model, effort: next.effort }))}
            agents={agents}
            models={models}
            defaultModelLabel="Default"
            effortOnModel="reset"
          />
        </div>
        {agentLimits && (
          <p data-testid="ticket-agent-limit" className={cn("col-span-full text-2xs leading-relaxed", agentHeld ? "text-destructive" : "text-muted-foreground")}>
            {agentLimits}
          </p>
        )}
        <div className={AUTOMATION_LABEL}>
          <span>Permissions</span>
          <OnyxSelect
            aria-label="Permission mode"
            value={form.mode}
            onValueChange={(mode) => update("mode", mode)}
            options={modes.map((mode) => ({ value: mode.id, label: mode.label, title: mode.hint }))}
          />
        </div>
        <p className="col-span-full text-2xs leading-relaxed text-faint" data-testid="cloud-schedule-mode-note">
          Nobody watches a scheduled run, so it cannot bypass permissions. {modeNote(form.mode, tickets)}
        </p>
        {tickets && form.mode === "acceptEdits" && <p role="note" className={`${AUTOMATION_WARNING_NOTE} col-span-full`}>{ACCEPT_EDITS_WARNING}</p>}
        {tickets && errors.mode && <p role="alert" className="col-span-full text-2xs text-destructive">{errors.mode}</p>}
      </div>

      <div className={AUTOMATION_LABEL}>
        <span>Workspace</span>
        {tickets ? (
          <p className="text-xs font-normal text-muted-foreground">Every ticket gets a VM of its own, made from this workspace. It sleeps while the ticket waits.{billsAsleep && <span role="alert" data-testid="ticket-provider-hold" className="mt-1.5 block rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-foreground">{billsAsleep}</span>}{billingUnknown && <span className="block">{billingUnknown}</span>}</p>
        ) : (
          <OnyxSelect
            aria-label="Workspace mode"
            value={form.workspaceMode}
            onValueChange={(workspaceMode) => update("workspaceMode", workspaceMode as AutomationForm["workspaceMode"])}
            options={[
              { value: "existing", label: "Existing workspace" },
              { value: "fresh", label: "New workspace per run" },
            ]}
          />
        )}
      </div>

      {form.workspaceMode === "fresh" && (
        <fieldset className="flex flex-col gap-2.5 rounded-xl border border-hairline bg-well/60 p-3">
          <legend className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">Cleanup</legend>
          <label className={AUTOMATION_LABEL}>
            Archive after days (optional)
            <input
              aria-label="Archive after days"
              type="number"
              min={1}
              max={365}
              step={1}
              className={AUTOMATION_INPUT}
              placeholder="Optional (1–365)"
              value={form.archiveAfterDays}
              onChange={(e) => update("archiveAfterDays", e.target.value)}
            />
          </label>
          <Checkbox
            label={tickets ? "Archive when the pull request is merged or closed" : "Archive when the PR merges"}
            checked={form.archiveOnPrMerge}
            onChange={(checked) => update("archiveOnPrMerge", checked)}
            className="items-start text-foreground [&>span]:mt-0.5"
          >
            <span>{tickets ? "Archive when the pull request is merged or closed" : "Archive when the PR merges"}</span>
          </Checkbox>
          {tickets && (
            <ul data-testid="ticket-cleanup" className="space-y-0.5 text-2xs leading-relaxed text-muted-foreground">
              {ticketCleanupLines(form.archiveOnPrMerge, form.archiveAfterDays).map((line) => <li key={line}>{line}</li>)}
            </ul>
          )}
          {errors.cleanup && <p role="status" className="text-2xs text-destructive">{errors.cleanup}</p>}
        </fieldset>
      )}

      <CloudAutomationTriggerPicker
        value={form.triggerKind}
        onChange={chooseTrigger}
        githubAvailable={githubAvailable}
        webhookAvailable={webhookAvailable}
        ticketsAvailable={ticketsAvailable}
      />

      {readsRepositories && githubAvailable && repositoryError && (
        <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          Could not read repositories. {repositoryError}
        </p>
      )}
      {form.triggerKind === "github" && githubAvailable && (
        <GithubTriggerEditor value={form.githubTrigger} repositories={repositories} savedEvent={form.savedEvent} onChange={(value) => update("githubTrigger", value)} />
      )}
      {tickets && ticketsAvailable && (
        <>
          <TicketTriggerEditor value={form.githubTrigger} repositories={repositories} error={shown.githubTrigger ?? null} onChange={(value) => update("githubTrigger", value)} />
          <TicketReach isProtected={sameRepository ? initialDraft?.schedule.defaultBranchProtected : undefined} withheld={withheldText(initialDraft?.schedule.withheld)} />
          <TicketAutopilotSettings value={form.autopilot} changedTestsKnown={knowsChangedTests(initialDraft?.configuration.autopilot)} errors={errors} onChange={(value) => update("autopilot", value)} />
          <TicketLimitFields
            value={form.ticketLimits}
            spendCap={form.ticketSpendCap}
            currency={quote?.estimate.currency ?? initialDraft?.schedule.spend?.currency ?? initialDraft?.schedule.estimate.currency ?? null}
            errors={errors}
            onChange={(value) => update("ticketLimits", value)}
            onSpendCap={(typed) => update("ticketSpendCap", typed)}
          />
        </>
      )}

      {webhookAvailable && form.triggerKind === "webhook" && <WebhookPayloadHint />}

      {form.triggerKind === "timer" && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-hairline bg-well/60 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-foreground">Runs</span>
            <Segmented aria-label="How often" value={form.preset} onChange={(value) => update("preset", value)} options={PRESETS} />
          </div>
          <div className="grid grid-cols-1 gap-3 @[420px]:grid-cols-2">
            <div className={AUTOMATION_LABEL}>
              <span>{form.preset === "hourly" ? "At minute" : "At time"}</span>
              {form.preset === "hourly" ? (
                <BoundedNumberInput
                  aria-label="Minute"
                  min={0}
                  max={59}
                  value={Number(form.time.split(":")[1] ?? 0)}
                  onChange={(minute) => update("time", `00:${String(minute).padStart(2, "0")}`)}
                />
              ) : (
                <OnyxTimePicker
                  aria-label="Time"
                  variant="field"
                  value={form.time}
                  onChange={(time) => update("time", time)}
                />
              )}
            </div>
            {/* Hourly too: "at minute 30" is another moment in a zone half an hour off. */}
            <div className={AUTOMATION_LABEL}>
              <span>Time zone</span>
              {zones.length > 0 ? (
                <OnyxTimezonePicker
                  aria-label="Time zone"
                  variant="field"
                  value={form.timezone}
                  zones={zones}
                  onChange={(timezone) => update("timezone", timezone)}
                />
              ) : (
                <input aria-label="Time zone" className={AUTOMATION_INPUT} value={form.timezone} onChange={(event) => update("timezone", event.target.value)} />
              )}
            </div>
          </div>
          {form.preset === "weekly" && (
            <div className="flex flex-wrap items-center gap-3 pt-0.5" role="group" aria-label="Days">
              {WEEKDAYS.map((day) => (
                <Checkbox
                  key={day.id}
                  label={day.label}
                  checked={form.weekdays.includes(day.id)}
                  onChange={(checked) => update("weekdays", checked ? [...form.weekdays, day.id] : form.weekdays.filter((id) => id !== day.id))}
                  className="text-foreground"
                >
                  {day.label}
                </Checkbox>
              ))}
            </div>
          )}
          {(shown.time || shown.weekdays) && <span className="text-2xs text-destructive">{shown.time ?? shown.weekdays}</span>}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 @[480px]:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1">
          <label className={AUTOMATION_LABEL}>
            {tickets ? "First turn at most (min)" : "Stop a run after (min)"}
            <input
              aria-label="Time limit in minutes"
              type="number"
              min={SCHEDULE_LIMITS.minRunMinutes}
              max={SCHEDULE_LIMITS.maxRunMinutes}
              className={AUTOMATION_INPUT}
              value={maxRunText}
              onChange={(event) => {
                const raw = event.target.value;
                setMaxRunText(raw);
                if (raw.trim() === "") return;
                const parsed = Number(raw);
                if (Number.isFinite(parsed)) update("maxRunMinutes", parsed);
              }}
              onBlur={() => {
                if (maxRunText.trim() === "" || !Number.isFinite(Number(maxRunText))) {
                  setMaxRunText(String(form.maxRunMinutes));
                }
              }}
            />
          </label>
          {tickets && !errors.maxRunMinutes && <span className="text-2xs text-muted-foreground">Until Autopilot takes over. Then the awake minutes above count.</span>}
          {errors.maxRunMinutes && <span className="text-2xs text-destructive">{errors.maxRunMinutes}</span>}
        </div>
        {!tickets && <div className={AUTOMATION_LABEL}>
          <span>After a run</span>
          <OnyxSelect
            aria-label="After a run"
            value={form.completionPolicy}
            onValueChange={(completionPolicy) => update("completionPolicy", completionPolicy as AutomationForm["completionPolicy"])}
            options={[
              { value: "suspend", label: "Stop the workspace again" },
              { value: "keep", label: "Leave it running" },
            ]}
          />
        </div>}
        {form.triggerKind === "timer" && (
          <div className={AUTOMATION_LABEL}>
            <span>A missed run</span>
            <OnyxSelect
              aria-label="A missed run"
              value={form.missedRunPolicy}
              onValueChange={(missedRunPolicy) => update("missedRunPolicy", missedRunPolicy as AutomationForm["missedRunPolicy"])}
              options={[
                { value: "skip", label: "Is skipped" },
                { value: "run-once", label: "Runs once, late" },
              ]}
            />
          </div>
        )}
      </div>

      <div className="rounded-xl border border-hairline bg-well/60 px-3.5 py-2.5" data-testid="cloud-schedule-cost">
        <p className="font-medium text-foreground">What it costs</p>
        {held ? (
          <p className="mt-1 text-2xs text-muted-foreground">{holdText}</p>
        ) : quote ? (
          <ul className="mt-1 space-y-0.5 text-2xs leading-relaxed text-muted-foreground">
            {automationCostLines(quote.estimate, form.maxRunMinutes, form.workspaceMode === "fresh", form.triggerKind, { limits: ticketLimitsShown(form.ticketLimits), spendCap: form.ticketSpendCap, archiveOnPrMerge: form.archiveOnPrMerge }).map((line) => (
              <li key={line}>{line}</li>
            ))}
            {form.triggerKind === "timer" && quote.nextRunAt && <li>First run {whenText(quote.nextRunAt)} (your time).</li>}
          </ul>
        ) : failed ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <p className="text-2xs text-destructive" role="alert">The cost could not be read, so the task cannot be saved yet. {failed}</p>
            <Button type="button" size="xs" variant="outline" onClick={() => { setQuoteError(null); setEstimateAttempt((n) => n + 1); }}>
              Try again
            </Button>
          </div>
        ) : estimateInput ? (
          <p className="mt-1 flex items-center gap-1.5 text-2xs text-muted-foreground">
            <ProcessingMark tone="current" decorative className="size-3" /> Reading the cost…
          </p>
        ) : (
          <p className="mt-1 text-2xs text-muted-foreground">{tickets ? "Choose a repository and name the label to see the cost." : "Set when it runs and its time limit to see the cost."}</p>
        )}
        {refusal && (
          <p className="mt-1.5 text-2xs text-destructive" data-testid="cloud-schedule-refusal">
            It cannot be saved now: {scheduleErrorMessage(refusal)}
          </p>
        )}
        {unsupported && (
          <p className="mt-1.5 text-2xs text-destructive" data-testid="cloud-schedule-unsupported">
            {scheduleErrorMessage("cloud_schedule_runtime_unsupported")}
          </p>
        )}
      </div>

      {bound && (
        <p role="alert" data-testid="ticket-bound" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground">{bound}</p>
      )}

      {touched && Object.entries(errors).filter(([field]) => (field === "githubTrigger" && !tickets) || field === "cleanup").map(([field, message]) => (
        <p key={field} role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {message}
        </p>
      ))}

      <Checkbox
        label={consent}
        checked={confirmed}
        disabled={!agreeable}
        onChange={(checked) => setAgreedKey(checked && agreeable ? quoteKey : null)}
        className="items-start text-foreground [&>span]:mt-0.5"
      >
        <span className="leading-relaxed">{consent}</span>
      </Checkbox>

      {error && (
        <p className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-hairline pt-3">
        <Button type="button" size="sm" variant="ghost" className="rounded-full px-4" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" variant="accent" size="sm" className="rounded-full px-4" disabled={saving || !confirmed || !agreeable}>
          {saving ? <ProcessingMark size="icon" tone="current" decorative /> : <CalendarClock />} {initialDraft?.kind === "edit" ? "Save changes" : tickets ? "Create automation" : "Create scheduled task"}
        </Button>
      </div>
    </form>
  );
}

let schedulesTarget: SchedulesTarget | null = null;
const schedulesListeners = new Set<() => void>();
const __subscribe_schedulesListeners = (listener: () => void) => { schedulesListeners.add(listener); return () => { schedulesListeners.delete(listener); }; };

export function openSchedulesDialog(target: SchedulesTarget | null) {
  if (schedulesTarget?.orgId !== target?.orgId || schedulesTarget?.workspaceId !== target?.workspaceId) {
    retireAutomationTargetScope();
  }
  // A reused A object after batched A -> B -> A still needs a new store snapshot.
  schedulesTarget = target ? { ...target } : null;
  for (const listener of [...schedulesListeners]) listener();
}

/** Mounted once (AppShell): the scheduled tasks dialog for `openSchedulesDialog`. */
export function CloudSchedulesDialogHost() {
  const target = useSyncExternalStore(
    __subscribe_schedulesListeners,
    () => schedulesTarget,
    () => null,
  );
  if (!target) return null;
  return <CloudSchedulesDialog key={`${target.orgId}:${target.workspaceId}`} {...target} onClose={() => openSchedulesDialog(null)} />;
}
