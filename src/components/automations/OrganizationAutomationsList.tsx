import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AutomationList, type AutomationRowModel } from "./AutomationList";
import { useAutomationFence, useAutomationScope } from "@/components/cloud/CloudAutomationScope";
import { OrganizationAutomationEditor, openSchedulesDialog, type OrganizationAutomationDraft } from "@/components/cloud/CloudSchedulesDialog";
import { WebhookSecretDialog } from "@/components/cloud/WebhookDetails";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { Notice, type Tone } from "@/components/ui/page";
import { InlineError, NoAccessNote, SkeletonRows } from "@/components/ui/SurfaceState";
import { Cloud, EllipsisVertical } from "@/icons";
import { useMinute } from "@/lib/statusTime";
import { ago } from "@/lib/time";
import { relativeNext } from "@/lib/automationSchedule";
import { api, type CloudAutomationDto, type CloudScheduleRun } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { findCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { describeTiming, runText, scheduleFailureMessage } from "@/lib/cloudSchedules";
import { confirmInApp } from "@/lib/confirm";
import { consoleUrl } from "@/lib/consoleUrl";
import { showError } from "@/lib/errorToasts";
import { useTicketRefresh } from "@/lib/ticketRefresh";
import { COMPUTE_ONLY, TICKET_EVENT, ticketCapReached, ticketCounts, ticketCountsText, ticketSpend, ticketSpendText, ticketsMayChange } from "@terminalx/portable/ticketRuns";

interface Props {
  organizationId: string;
  listVersion: number;
  /** This computer's and its paired machines' automations. */
  locals: AutomationRowModel[];
  localLoading: boolean;
  /** At the end of the first heading, or above the empty list. */
  actions?: ReactNode;
  /** Stands in for the list while there is nothing in it. */
  empty: ReactNode;
}

export function OrganizationAutomationsList(props: Props) {
  // Not the dialog's own scope: the list has to go on working after a dialog over it was opened and closed.
  const { stamp, allowed } = useAutomationScope("account");
  return <ScopedList key={JSON.stringify([stamp, props.organizationId, allowed])} {...props} cloudAllowed={allowed} />;
}

const startedByTickets = (row: CloudAutomationDto) => row.githubTrigger?.event === TICKET_EVENT;

/** A ticket automation's tickets and spend, for the place of a last run: it has many runs at once. */
function ticketLines(row: CloudAutomationDto) {
  const counts = ticketCounts(row.tickets);
  const spend = ticketSpend(row.spend);
  if (!startedByTickets(row) || (!counts && !spend)) return undefined;
  return { counts: counts && ticketCountsText(counts), needsYou: Boolean(counts?.needsYou), spend: spend && ticketSpendText(spend), capped: spend !== null && ticketCapReached(spend) };
}

function cloudTrigger(row: CloudAutomationDto): string {
  if (startedByTickets(row)) return "A ticket is ready";
  if (row.githubTrigger) return "GitHub";
  if (row.webhookTrigger) return "Webhook";
  return row.schedule ? describeTiming(row.schedule) : "";
}

function cloudKind(row: CloudAutomationDto): AutomationRowModel["kind"] {
  if (startedByTickets(row)) return "issues";
  if (row.githubTrigger) return "pullRequests";
  return row.webhookTrigger ? "webhook" : "schedule";
}

const cloudFailed = (state: CloudScheduleRun["state"]) => state === "failed" || state === "timed-out";
const cloudLive = (state: CloudScheduleRun["state"]) => state === "queued" || state === "creating-workspace" || state === "starting" || state === "working";

function cloudRunTone(state: CloudScheduleRun["state"]): Tone {
  if (state === "completed") return "done";
  if (cloudFailed(state)) return "failed";
  if (cloudLive(state)) return "working";
  return state === "skipped" ? "attention" : "neutral";
}

function ScopedList({ organizationId, listVersion, locals, localLoading, actions, empty, cloudAllowed }: Props & { cloudAllowed: boolean }) {
  useMinute();
  const [cloud, setCloud] = useState<CloudAutomationDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [pausingAll, setPausingAll] = useState(false);
  const capture = useAutomationFence("account");
  const catalog = useCloudCatalog();

  useEffect(() => {
    if (!cloudAllowed) return;
    const current = capture();
    setLoaded(false);
    setFailed(false);
    setCloud([]);
    let active = true;
    void api.cloudAutomations(null, organizationId).then(({ schedules }) => {
      if (active && current()) {
        setCloud(schedules);
        setLoaded(true);
      }
    }, () => {
      if (active && current()) setFailed(true);
    });
    return () => { active = false; };
  }, [capture, cloudAllowed, organizationId, listVersion, refreshVersion]);
  const lookAgain = useCallback(async () => {
    const current = capture();
    try {
      const { schedules } = await api.cloudAutomations(null, organizationId);
      if (current()) setCloud(schedules);
    } catch {
      /* what was read last stays; the next look tries again */
    }
  }, [capture, organizationId]);
  useTicketRefresh(cloudAllowed && loaded && cloud.some(ticketsMayChange), lookAgain);

  const [running, setRunning] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);
  const attempts = useRef(new Map<string, string>());
  const runNow = async (row: CloudAutomationDto) => {
    const current = capture();
    if (inFlight.current || !current()) return;
    inFlight.current = true;
    setRunning(row.id);
    try {
      const confirmed = await confirmInApp({
        title: `Run “${row.name}” now?`,
        body: "This run can start billed cloud compute.",
        action: "Run now",
      });
      if (!confirmed || !current()) return;
      const key = attempts.current.get(row.id) ?? crypto.randomUUID();
      attempts.current.set(row.id, key);
      setNotice(null);
      const receipt = await api.cloudAutomationRunNow(organizationId, row.id, key, true);
      if (!current()) return;
      attempts.current.delete(row.id);
      setCloud((rows) => rows.map((entry) => entry.id === row.id ? { ...entry, lastRun: receipt.run } : entry));
      setNotice(receipt.duplicate ? "The run was already requested." : "Automation run requested.");
    } catch (error) {
      if (current()) showError("Could not run the automation", error);
    } finally {
      inFlight.current = false;
      if (current()) setRunning(null);
    }
  };

  const pauseAllCloud = async () => {
    const current = capture();
    if (pausingAll || !current()) return;
    const yes = await confirmInApp({
      title: "Pause every cloud automation?",
      body: "All of the organization's cloud automations stop starting by themselves, other people's too. Each one is resumed on its own.",
      action: "Pause all",
      destructive: true,
    });
    if (!yes || !current()) return;
    setPausingAll(true);
    setEditError(null);
    setNotice(null);
    try {
      const { paused } = await api.cloudSchedulesPauseAll(organizationId);
      if (!current()) return;
      setNotice(paused === 0
        ? "No cloud automation of the organization was active."
        : `Paused ${paused} cloud automation${paused === 1 ? "" : "s"} in the organization.`);
      setRefreshVersion((version) => version + 1);
    } catch (error) {
      if (current()) setEditError(scheduleFailureMessage(error));
    } finally {
      if (current()) setPausingAll(false);
    }
  };

  const [draft, setDraft] = useState<OrganizationAutomationDraft | null>(null);
  const [opening, setOpening] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const beginDraft = async (row: CloudAutomationDto, kind: OrganizationAutomationDraft["kind"]) => {
    const current = capture();
    if (inFlight.current || !current()) return;
    inFlight.current = true;
    setOpening(true);
    setEditError(null);
    try {
      const editable = await api.cloudAutomationEdit(organizationId, row.id);
      if (current()) setDraft({ ...editable, kind });
    } catch (error) {
      if (current()) setEditError(scheduleFailureMessage(error));
    } finally {
      inFlight.current = false;
      if (current()) setOpening(false);
    }
  };
  const copyLink = async (link: string) => {
    const current = capture();
    if (!current()) return;
    setEditError(null);
    try {
      await copyText(link);
      if (current()) setNotice("Automation link copied.");
    } catch {
      if (current()) setEditError("Could not copy the automation link.");
    }
  };
  const saveDraft = (schedule: CloudAutomationDto, secret?: string) => {
    setCloud((rows) => rows.some((row) => row.id === schedule.id)
      ? rows.map((row) => row.id === schedule.id ? schedule : row)
      : [...rows, schedule]);
    if (draft?.kind === "duplicate") setRefreshVersion((version) => version + 1);
    setNotice(draft?.kind === "edit" ? "Automation saved." : "Automation duplicated.");
    setDraft(null);
    setCreatedSecret(secret ?? null);
  };

  const loading = localLoading || (cloudAllowed && !loaded && !failed);
  const rows = useMemo<AutomationRowModel[]>(() => [
    ...locals,
    ...cloud.map((row): AutomationRowModel => {
      const workspace = findCloudWorkspace(catalog, organizationId, row.workspaceId)?.workspace.name.trim();
      const tickets = ticketLines(row);
      const editable = Number.isSafeInteger(row.updatedAt);
      const url = consoleUrl(row.consoleUrl);
      const paused = row.state === "paused";
      const last = row.lastRun;
      const live = !tickets && !!last && cloudLive(last.state);
      return {
        key: `cloud:${row.id}`,
        name: row.name,
        lead: <Cloud aria-label="Cloud" />,
        note: [cloudTrigger(row), workspace, row.creator?.displayName?.trim() && `by ${row.creator.displayName.trim()}`].filter(Boolean).join(" · "),
        // The newest of many runs would misreport one that works on tickets.
        state: tickets
          ? tickets.capped ? { label: "Daily cap reached", tone: "attention" } : tickets.counts ? { label: tickets.counts, tone: tickets.needsYou ? "attention" : "neutral" } : null
          : last ? { label: live ? runText(last) : `${runText(last)} ${ago(last.startedAt ?? last.scheduledFor)}`, tone: cloudRunTone(last.state), live } : null,
        meta: !tickets && !paused && row.nextRunAt ? `Next ${relativeNext(new Date(row.nextRunAt).toISOString())}` : undefined,
        detail: tickets && (tickets.spend || (tickets.capped && tickets.counts))
          ? <p className="ps-7 text-support text-muted-foreground tabular-nums" data-testid="automation-tickets">{[tickets.capped && tickets.counts, tickets.spend].filter(Boolean).join(" · ")}</p>
          : undefined,
        off: paused ? "Paused" : null,
        attention: !paused && (tickets ? tickets.needsYou || tickets.capped : !!last && cloudFailed(last.state)),
        kind: cloudKind(row),
        where: "cloud",
        order: live ? 0 : 1,
        busy: running === row.id,
        onOpen: () => {
          if (capture()()) openSchedulesDialog({ orgId: organizationId, workspaceId: row.workspaceId, name: workspace || "Cloud VM", onChanged: () => setRefreshVersion((version) => version + 1) });
        },
        // Without a ticket there is nothing for such an automation to run on.
        onRunNow: row.state === "active" && !startedByTickets(row) && running === null ? () => void runNow(row) : undefined,
        onEdit: editable && !opening ? () => void beginDraft(row, "edit") : undefined,
        onDuplicate: editable && !opening ? () => void beginDraft(row, "duplicate") : undefined,
        onCopyLink: url ? () => void copyLink(url) : undefined,
      };
    }),
  ], [locals, cloud, organizationId, catalog, running, opening]);
  const hasActiveCloud = cloudAllowed && cloud.some((row) => row.state === "active");

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {draft && <OrganizationAutomationEditor orgId={organizationId} draft={draft} onClose={() => setDraft(null)} onSaved={saveDraft} />}
      {createdSecret && <WebhookSecretDialog secret={createdSecret} onClose={() => setCreatedSecret(null)} />}
      {editError && <Notice tone="failed" onDismiss={() => setEditError(null)}><span className="break-words text-foreground">{editError}</span></Notice>}
      {notice && <Notice onDismiss={() => setNotice(null)}><span className="text-foreground">{notice}</span></Notice>}
      {cloudAllowed && failed && (
        <InlineError retry={{ label: "Try again", onAction: () => setRefreshVersion((version) => version + 1) }}>Couldn’t load cloud automations.</InlineError>
      )}
      {loading && <p role="status" className="sr-only">Reading automations…</p>}
      {rows.length === 0 && actions && <div className="flex items-center justify-end gap-1">{actions}</div>}
      {rows.length > 0 && (
        <AutomationList
          rows={rows}
          actions={<>
            {actions}
            {hasActiveCloud && (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-xs" aria-label="More for all automations" disabled={pausingAll}><EllipsisVertical /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => void pauseAllCloud()}>Pause all cloud automations…</DropdownMenuItem></DropdownMenuContent>
              </DropdownMenu>
            )}
          </>}
        />
      )}
      {rows.some((row) => row.where === "cloud" && row.detail) && <p className="text-support text-muted-foreground">What tickets cost here: {COMPUTE_ONLY.charAt(0).toLowerCase()}{COMPUTE_ONLY.slice(1)}</p>}
      {loading && <SkeletonRows rows={rows.length ? 1 : 4} />}
      {!cloudAllowed && <NoAccessNote>Cloud automations unavailable.</NoAccessNote>}
      {rows.length === 0 && !loading && !failed && empty}
    </div>
  );
}
