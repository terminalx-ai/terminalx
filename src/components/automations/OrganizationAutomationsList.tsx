import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAutomationFence, useAutomationScope } from "@/components/cloud/CloudAutomationScope";
import { OrganizationAutomationEditor, openSchedulesDialog, type OrganizationAutomationDraft } from "@/components/cloud/CloudSchedulesDialog";
import { Segmented } from "@/components/ui/controls";
import { api, type CloudAutomationDto, type CloudScheduleRun } from "@/lib/api";
import { findCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { describeTiming, runText, scheduleFailureMessage, whenText } from "@/lib/cloudSchedules";
import { COMPUTE_ONLY, TICKET_EVENT, ticketCapReached, ticketCounts, ticketCountsText, ticketSpend, ticketSpendText, ticketsMayChange } from "@terminalx/portable/ticketRuns";
import { useTicketRefresh } from "@/lib/ticketRefresh";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { CalendarClock, CircleAlert, Cloud, Monitor, EllipsisVertical, Pause, Search, X } from "@/icons";
import { InlineError, NoAccessNote, SkeletonRows, SurfaceState } from "@/components/ui/SurfaceState";
import { confirmInApp } from "@/lib/confirm";
import { WebhookSecretDialog } from "@/components/cloud/WebhookDetails";
import { copyText } from "@/lib/clipboard";
import { consoleUrl } from "@/lib/consoleUrl";
import { showError } from "@/lib/errorToasts";
import { cn } from "@/lib/cn";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";

import { ThisComputer } from "@/lib/platform";
type Scope = "all" | "local" | "cloud";
type StatusFilter = "all" | "active" | "paused";

export interface LocalRow {
  id: string;
  name: string;
  trigger: string;
  paused: boolean;
  /** The paired machine it runs on; absent for this computer's. */
  place?: string;
  lastRun?: { label: string; at?: string; tone?: string };
  onRunNow?: () => void;
  onEdit?: () => void;
  onDuplicate?: () => void;
  onToggleEnabled?: () => void;
  onDelete?: () => void;
}

interface Props {
  organizationId: string;
  listVersion: number;
  locals: LocalRow[];
  localLoading: boolean;
  onSelectLocal: (id: string) => void;
}

export function OrganizationAutomationsList(props: Props) {
  const { stamp, allowed } = useAutomationScope();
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
  return row.schedule ? describeTiming(row.schedule) : "—";
}

function cloudRunTone(state: CloudScheduleRun["state"]): string {
  if (state === "completed") return "tx-pill-success";
  if (state === "failed" || state === "timed-out") return "tx-pill-error";
  if (state === "queued" || state === "creating-workspace" || state === "starting" || state === "working") return "tx-pill-working";
  if (state === "skipped" || state === "cancelled") return "tx-pill-waiting";
  return "tx-pill-neutral";
}

function ScopedList({ organizationId, listVersion, locals, localLoading, onSelectLocal, cloudAllowed }: Props & { cloudAllowed: boolean }) {
  const [scope, setScope] = useState<Scope>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const [cloud, setCloud] = useState<CloudAutomationDto[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [confirmPauseAll, setConfirmPauseAll] = useState(false);
  const [pausingAll, setPausingAll] = useState(false);
  const capture = useAutomationFence();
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
    setPausingAll(true);
    setEditError(null);
    setNotice(null);
    try {
      const { paused } = await api.cloudSchedulesPauseAll(organizationId);
      if (!current()) return;
      setConfirmPauseAll(false);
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

  const displayLocal = scope !== "cloud";
  const displayCloud = scope !== "local";
  const loading = (displayLocal && localLoading) || (displayCloud && cloudAllowed && !loaded && !failed);
  const allRows = useMemo(() => [
    ...(displayLocal ? locals.map((row) => ({
      key: `local:${row.id}`,
      name: row.name,
      paused: row.paused,
      trigger: row.trigger,
      by: row.place ?? ThisComputer,
      source: row.place ?? ThisComputer,
      workspaceName: undefined as string | undefined,
      tickets: undefined as ReturnType<typeof ticketLines>,
      latestRun: row.lastRun
        ? { label: row.lastRun.label, at: row.lastRun.at ?? "", tone: row.lastRun.tone ?? "tx-pill-neutral" }
        : undefined,
      run: row.onRunNow,
      edit: row.onEdit,
      duplicate: row.onDuplicate,
      toggleEnabled: row.onToggleEnabled,
      remove: row.onDelete,
      link: undefined as (() => void) | undefined,
      open: () => onSelectLocal(row.id),
    })) : []),
    ...(displayCloud ? cloud.map((row) => {
      const resolvedName = findCloudWorkspace(catalog, organizationId, row.workspaceId)?.workspace.name.trim() || "Cloud workspace";
      return {
        key: `cloud:${row.id}`,
        name: row.name,
        paused: row.state === "paused",
        trigger: cloudTrigger(row),
        by: row.creator?.displayName?.trim() || "—",
        source: "Cloud",
        workspaceName: resolvedName !== "Cloud workspace" ? resolvedName : undefined,
        tickets: ticketLines(row),
        latestRun: row.lastRun
          ? {
              label: runText(row.lastRun),
              at: whenText(row.lastRun.startedAt ?? row.lastRun.scheduledFor),
              tone: cloudRunTone(row.lastRun.state),
            }
          : undefined,
        edit: Number.isSafeInteger(row.updatedAt) ? () => void beginDraft(row, "edit") : undefined,
        duplicate: Number.isSafeInteger(row.updatedAt) ? () => void beginDraft(row, "duplicate") : undefined,
        toggleEnabled: undefined as (() => void) | undefined,
        remove: undefined as (() => void) | undefined,
        link: (() => {
          const url = consoleUrl(row.consoleUrl);
          return url ? () => void copyLink(url) : undefined;
        })(),
        // Without a ticket there is nothing for such an automation to run on.
        run: row.state === "active" && !startedByTickets(row) ? () => void runNow(row) : undefined,
        open: () => {
          if (capture()()) openSchedulesDialog({ orgId: organizationId, workspaceId: row.workspaceId, name: resolvedName });
        },
      };
    }) : []),
  ].sort((a, b) => a.name.localeCompare(b.name)), [displayLocal, displayCloud, locals, cloud, organizationId, catalog]);

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return allRows.filter((row) => {
      if (statusFilter === "active" && row.paused) return false;
      if (statusFilter === "paused" && !row.paused) return false;
      if (!query) return true;
      return `${row.name} ${row.trigger} ${row.by} ${row.source} ${row.workspaceName ?? ""}`.toLowerCase().includes(query);
    });
  }, [allRows, search, statusFilter]);

  const hasFilters = search.trim().length > 0 || statusFilter !== "all";
  const hasActiveCloud = cloudAllowed && cloud.some((row) => row.state === "active");

  return (
    <div className="w-full min-w-0">
      <div className="mx-auto w-full max-w-4xl">
        <div className="flex flex-wrap items-center gap-2.5">
          <Segmented<Scope> aria-label="Automation scope" className="h-8" value={scope} onChange={setScope} options={[
            { value: "all", label: "All" },
            { value: "local", label: ThisComputer },
            { value: "cloud", label: "Cloud" },
          ]} />
          <div className="relative min-w-44 flex-1">
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <input
              type="search"
              aria-label="Search organization automations"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && search) {
                  event.stopPropagation();
                  setSearch("");
                }
              }}
              placeholder="Search automations…"
              {...NO_AUTOCORRECT_INPUT_PROPS}
              className="h-8 w-full rounded-full border border-hairline bg-well pl-8 pr-8 text-xs text-foreground placeholder:text-placeholder outline-none transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear organization search"
                onClick={() => setSearch("")}
                className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
          <Segmented<StatusFilter>
            aria-label="Filter organization automations by status"
            className="h-8"
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: "all", label: "All" },
              { value: "active", label: "Active" },
              { value: "paused", label: "Paused" },
            ]}
          />
          {displayCloud && hasActiveCloud && !confirmPauseAll && (
            <Button
              size="sm"
              variant="outline"
              className="h-8 rounded-full"
              disabled={pausingAll}
              onClick={() => setConfirmPauseAll(true)}
            >
              <Pause /> Pause all in org…
            </Button>
          )}
        </div>

        {confirmPauseAll && (
          <div
            role="alert"
            data-testid="org-pause-all-confirm"
            className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-foreground"
          >
            <span className="min-w-0 flex-1">Pause every active cloud automation in this organization? Each one must be resumed manually.</span>
            <Button size="xs" variant="destructive" disabled={pausingAll} onClick={() => void pauseAllCloud()}>
              {pausingAll ? "Pausing…" : "Pause all"}
            </Button>
            <Button size="xs" variant="ghost" disabled={pausingAll} onClick={() => setConfirmPauseAll(false)}>
              Cancel
            </Button>
          </div>
        )}

        {draft && <OrganizationAutomationEditor orgId={organizationId} draft={draft} onClose={() => setDraft(null)} onSaved={saveDraft} />}
        {createdSecret && <WebhookSecretDialog secret={createdSecret} onClose={() => setCreatedSecret(null)} />}
        {editError && (
          <div role="alert" className="mt-3 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
            <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{editError}</span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setEditError(null)}
              className="shrink-0 rounded-full p-0.5 text-destructive/80 hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        {notice && (
          <div role="status" className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-hairline bg-well/80 px-3.5 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1">{notice}</span>
            <button
              type="button"
              aria-label="Dismiss notice"
              onClick={() => setNotice(null)}
              className="shrink-0 rounded-full p-0.5 text-faint hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}
        {displayCloud && !cloudAllowed && <NoAccessNote className="mt-3">Cloud automations unavailable.</NoAccessNote>}
        {displayCloud && cloudAllowed && failed && (
          <InlineError
            className="mt-3"
            retry={{ label: "Try again", onAction: () => setRefreshVersion((version) => version + 1) }}
          >
            Couldn’t load cloud automations.
          </InlineError>
        )}
        {loading && <p role="status" className="sr-only">Reading automations…</p>}
        {rows.length > 0 && (
          <div className="mt-4 overflow-x-auto rounded-xl border border-hairline bg-card/70 scrollbar-thin">
            <table className="w-full min-w-[36rem] table-fixed border-collapse text-left text-xs">
              <thead className="bg-card">
                <tr className="border-b border-hairline text-2xs uppercase tracking-wide text-faint">
                  <th scope="col" className="w-[36%] px-3 py-2.5 font-medium">Automation</th>
                  <th scope="col" className="w-[23%] px-3 py-2.5 font-medium">Trigger</th>
                  <th scope="col" className="w-[23%] px-3 py-2.5 font-medium">Last run</th>
                  <th scope="col" className="w-[13%] px-3 py-2.5 font-medium">By</th>
                  <th scope="col" className="w-11 px-2 py-2.5"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const Where = row.source === "Cloud" ? Cloud : Monitor;
                  const actions = row.run || row.edit || row.duplicate || row.toggleEnabled || row.remove || row.link;
                  return (
                    <tr
                      key={row.key}
                      className={cn(
                        "border-b border-hairline transition-colors last:border-b-0 hover:bg-surface-hover",
                        row.paused && "bg-well/40 text-muted-foreground",
                      )}
                    >
                      <td className="px-3 py-2.5">
                        <span className="flex min-w-0 items-center gap-2">
                          <Where className="size-3.5 shrink-0 text-faint" aria-label={row.source} />
                          <span className="min-w-0 flex-1">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <button
                                type="button"
                                title={row.name}
                                className={cn(
                                  "min-w-0 truncate rounded text-left font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40",
                                  row.paused ? "text-muted-foreground" : "text-foreground",
                                )}
                                onClick={row.open}
                              >
                                {row.name}
                              </button>
                              {row.paused && <span className="tx-status-pill tx-pill-neutral shrink-0 text-2xs">Paused</span>}
                            </span>
                            {row.workspaceName && (
                              <span className="block truncate text-2xs text-faint">{row.workspaceName}</span>
                            )}
                          </span>
                        </span>
                      </td>
                      <td title={row.trigger} className="truncate px-3 py-2.5 text-muted-foreground">{row.trigger}</td>
                      <td className="px-3 py-2.5 text-muted-foreground">
                        {row.tickets ? (
                          <span className="flex min-w-0 flex-col gap-0.5" data-testid="automation-tickets">
                            {row.tickets.counts && <span className={cn(row.tickets.needsYou && "font-medium text-foreground")}>{row.tickets.counts}</span>}
                            {row.tickets.spend && <span className="text-2xs tabular-nums">{row.tickets.spend}</span>}
                            {row.tickets.capped && <span className="tx-status-pill tx-pill-waiting self-start text-2xs">Daily cap reached</span>}
                          </span>
                        ) : row.latestRun ? (
                          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className={cn("tx-status-pill shrink-0 text-2xs", row.latestRun.tone)}>{row.latestRun.label}</span>
                            {row.latestRun.at && <span className="truncate text-2xs text-faint">· {row.latestRun.at}</span>}
                          </span>
                        ) : (
                          <span className="text-faint">—</span>
                        )}
                      </td>
                      <td title={row.by} className="truncate px-3 py-2.5 text-muted-foreground">{row.by}</td>
                      <td className="px-2 py-2.5">
                        {/* The same height with or without a menu, so every row lines up. */}
                        <span className="flex h-6 items-center justify-end">
                          {actions && (
                            <DropdownMenu modal={false}>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon-xs" aria-label={`Actions for ${row.name}`}>
                                  <EllipsisVertical />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {row.run && <DropdownMenuItem disabled={running !== null} onSelect={row.run}>Run now</DropdownMenuItem>}
                                {row.edit && <DropdownMenuItem disabled={opening || running !== null} onSelect={row.edit}>Edit</DropdownMenuItem>}
                                {row.duplicate && <DropdownMenuItem disabled={opening || running !== null} onSelect={row.duplicate}>Duplicate</DropdownMenuItem>}
                                {row.toggleEnabled && <DropdownMenuItem onSelect={row.toggleEnabled}>{row.paused ? "Resume" : "Pause"}</DropdownMenuItem>}
                                {row.link && <DropdownMenuItem onSelect={row.link}>Copy link</DropdownMenuItem>}
                                {row.remove && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={row.remove}>Delete</DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {rows.some((row) => row.tickets?.spend) && <p className="mt-2 px-1 text-2xs text-muted-foreground">What tickets cost here: {COMPUTE_ONLY.charAt(0).toLowerCase()}{COMPUTE_ONLY.slice(1)}</p>}
        {loading && <SkeletonRows rows={rows.length ? 1 : 4} className="mt-2" />}
        {rows.length === 0 && !loading && hasFilters && allRows.length > 0 && (
          <div className="mt-4 flex min-h-40 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-hairline bg-card/40 px-6 py-8 text-center">
            <p className="text-sm font-medium text-foreground">No matching automations</p>
            <p className="text-xs text-muted-foreground">Try clearing your search or status filter.</p>
            <Button
              variant="secondary"
              size="sm"
              className="mt-1 rounded-full"
              onClick={() => {
                setSearch("");
                setStatusFilter("all");
              }}
            >
              Clear filters
            </Button>
          </div>
        )}
        {allRows.length === 0 && (!displayLocal || !localLoading) && (!displayCloud || loaded) && (
          <SurfaceState
            status="empty"
            icon={CalendarClock}
            title="No automations yet"
            description="Run an agent on a schedule, on a GitHub event or from a webhook."
          />
        )}
      </div>
    </div>
  );
}
