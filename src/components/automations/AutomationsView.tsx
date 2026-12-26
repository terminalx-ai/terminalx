import { useEffect, useMemo, useRef, useState } from "react";
import { openOverlays, overlayOrPopoverOpen } from "@/lib/hotkeys";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { confirmInApp } from "@/lib/confirm";
import { copyText } from "@/lib/clipboard";
import { openExternalWebUrl } from "@/lib/externalUrl";
import {
  ArrowLeft,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleDot,
  Clock3,
  Cloud,
  Copy,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  MessageSquare,
  Monitor,
  EllipsisVertical,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  Trash2,
  TriangleAlert,
  X,
} from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { AutomationPendingReviewsPanel, useAutomationPendingReviews } from "./AutomationPendingReviewsPanel";
import { formatPendingReviewLoadErrors, isRefusedItsAgent, type AutomationReviewsRemoteOptions } from "@/lib/automationReviews";
import { OrganizationAutomationsList } from "./OrganizationAutomationsList";
import { ResidentPersonasSection } from "./ResidentPersonasSection";
import { AutomationEditor, type AutomationEditorPrefill } from "@/components/automations/AutomationEditor";
import { AutomationStarterDialog, AutomationStarters, type StarterKind } from "@/components/automations/AutomationStarters";
import { openSchedulesDialog } from "@/components/cloud/CloudSchedulesDialog";
import { shownOnAutomations } from "@/lib/botDuties";
import { useBotStore } from "@/lib/bots";
import { eventTriggerSentence } from "@/components/automations/AutomationSourceFields";
import { agentName } from "@terminalx/portable/agentMarks";
import { Markdown } from "@/components/chat/Markdown";
import { Button } from "@/components/ui/button";
import { ProcessingMark, StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { Segmented, Switch } from "@/components/ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { OnyxSelect } from "@/components/ui/select";
import { WithTooltip } from "@/components/ui/tooltip";
import { signIn, useAccount } from "@/lib/account";
import { agent, errorMessage } from "@/lib/api";
import { describeSchedule, nextWallTime, relativeNext } from "@/lib/automationSchedule";
import { deleteAutomationDraft, useAutomationDrafts, type AutomationDraft } from "@/lib/automationDrafts";
import {
  deleteAutomation,
  loadAutomationRuns,
  refreshAutomations,
  runAutomationNow,
  updateAutomation,
  useAutomationStore,
} from "@/lib/automations";
import { automationInput } from "@/lib/automationInput";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { machineTickets, setMachineAutomationEnabled, useMachineAutomations } from "@/lib/machineAutomations";
import { useMachineConnections } from "@/lib/machineConnections";
import { openMachineSession } from "@/lib/machineDashboard";
import { parseMachineKey } from "@/types/target";
import { cn } from "@/lib/cn";
import { PERMISSION_MODES } from "@/lib/models";
import { ThisComputer } from "@/lib/platform";
import { openNewSessionWithPrompt, selectSession, useSessionStore } from "@/lib/sessions";
import { ago, formatDuration, relativeTime } from "@/lib/time";
import type { Automation, AutomationRun, AutomationRunStatus, PullRequestEvent } from "@/types/automations";

type StatusFilter = "all" | "active" | "paused";
type TriggerFilter = "all" | "schedule" | "issues" | "linear" | "pullRequests";
type RunFilter = "all" | "active" | "failed" | "completed";

const STATUS_LABEL: Record<AutomationRunStatus, string> = {
  pending: "Starting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
  timedOut: "Timed out",
  skippedPrecheck: "Nothing new",
  skippedMissed: "Missed",
  skippedUnavailable: "Unavailable",
};

function statusDotClass(status: AutomationRunStatus | null | undefined, waiting = false): string {
  if (waiting) return "bg-warning";
  if (status === "completed") return "bg-add";
  // A first check that found nothing to do is a quiet success, not a warning.
  if (status === "skippedPrecheck") return "bg-faint";
  if (status === "failed" || status === "timedOut") return "bg-destructive";
  if (status?.startsWith("skipped") || status === "cancelled") return "bg-warning";
  return "bg-faint";
}

/** A run's status mark: the working pinwheel while it is starting or running, a still dot once it has settled. */
function StatusDot({ status, waiting = false }: { status: AutomationRunStatus | null | undefined; waiting?: boolean }) {
  if (!waiting && (status === "pending" || status === "running")) return <StatusPinwheel state="working" decorative className="size-3" />;
  return <span aria-hidden className={cn("size-1.5 rounded-full", statusDotClass(status, waiting))} />;
}

/** A run's session, here or on the machine the run is on. */
function openRunSession(sessionId: string) {
  if (parseMachineKey(sessionId)) openMachineSession(sessionId);
  else selectSession(sessionId);
}

/** A run's outcome as a list shows it. */
interface Outcome {
  label: string;
  tone: string;
  status: AutomationRunStatus | null;
  waiting?: boolean;
}

function OutcomePill({ outcome }: { outcome: Outcome }) {
  return (
    <span className={cn("tx-status-pill text-2xs", outcome.tone)}>
      <StatusDot status={outcome.status} waiting={outcome.waiting} />
      {outcome.label}
    </span>
  );
}

function statusPillTone(status: AutomationRunStatus | null | undefined, waiting = false): string {
  if (waiting) return "tx-pill-waiting";
  if (status === "completed") return "tx-pill-success";
  if (status === "skippedPrecheck") return "tx-pill-neutral";
  if (status === "pending" || status === "running") return "tx-pill-working";
  if (status === "failed" || status === "timedOut") return "tx-pill-error";
  if (status?.startsWith("skipped") || status === "cancelled") return "tx-pill-waiting";
  return "tx-pill-neutral";
}

const PR_EVENT_LABEL: Record<PullRequestEvent, string> = {
  opened: "Opened",
  pushed: "Pushed",
  updated: "Updated",
  closed: "Closed",
  reviewRequested: "Review requested",
  checkFailed: "Check failed",
};
const TRIGGER_LABEL: Partial<Record<AutomationRun["trigger"], string>> = {
  linearIssue: "Linear issue",
  jiraIssue: "Jira issue",
  pullRequest: "Pull request",
};

function projectBasename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function automationTriggerKind(automation: Automation): Exclude<TriggerFilter, "all"> {
  if (automation.issueTrigger || automation.eventTrigger?.source.kind === "githubIssue" || automation.eventTrigger?.source.kind === "jiraIssue") return "issues";
  if (automation.eventTrigger?.source.kind === "linearIssue") return "linear";
  if (automation.eventTrigger) return "pullRequests";
  return "schedule";
}

function triggerBadgeMeta(automation: Automation): { label: string; Icon: typeof CalendarClock } {
  if (automation.eventTrigger?.source.kind === "jiraIssue") return { label: "Jira", Icon: CircleDot };
  const kind = automationTriggerKind(automation);
  if (kind === "issues") return { label: "GitHub issues", Icon: CircleDot };
  if (kind === "linear") return { label: "Linear", Icon: CircleDot };
  if (kind === "pullRequests") return { label: "GitHub PR", Icon: GitPullRequest };
  if (automation.schedule.kind === "once") return { label: "One-time", Icon: CalendarClock };
  return { label: "Schedule", Icon: CalendarClock };
}

function formatAutomationNext(automation: Automation, nowMs?: number): string {
  if (!automation.enabled) {
    return automation.schedule.kind === "once" && automation.lastRunAt ? "Finished" : "Paused";
  }
  const rel = relativeNext(automation.nextRunAt, nowMs);
  if (rel) return `Next ${rel}`;
  return "Scheduled";
}

function formatScheduleDetail(automation: Automation, nowMs?: number): string {
  const desc = describeSchedule(automation.schedule);
  if (!automation.enabled) return desc;
  if (automation.schedule.kind === "once") {
    const rel = relativeNext(automation.nextRunAt, nowMs);
    return rel ? `${desc} (${rel})` : desc;
  }
  const wall = nextWallTime(automation.nextRunAt, automation.schedule.timezone);
  const rel = relativeNext(automation.nextRunAt, nowMs);
  if (wall && rel) return `${desc}, next ${wall} (${rel})`;
  if (wall) return `${desc}, next ${wall}`;
  if (rel) return `${desc}, next ${rel}`;
  return desc;
}

function issueTriggerSentence(automation: Automation): string | null {
  if (automation.eventTrigger) return eventTriggerSentence(automation.eventTrigger);
  const trigger = automation.issueTrigger;
  if (!trigger) return null;
  return `GitHub: ${trigger.query} in ${trigger.repo}, checked every ${trigger.pollIntervalMinutes} min`;
}

function permissionLabel(mode: string): string {
  return PERMISSION_MODES.find((entry) => entry.id === mode)?.label ?? mode;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

function needsAttention(
  automation: Automation,
  pollState?: { lastPollError?: string | null; notice?: string | null },
  pendingReviewCount = 0,
): boolean {
  return (
    automation.lastOutcome === "failed" ||
    automation.lastOutcome === "timedOut" ||
    Boolean(pollState?.lastPollError) ||
    Boolean(pollState?.notice) ||
    isRefusedItsAgent(automation) ||
    pendingReviewCount > 0
  );
}

/** One full workspace surface at a time: list, selected automation, or editor. */
export function AutomationsView({
  initialAutomationId = null,
  organizationId,
  remoteTarget,
}: {
  initialAutomationId?: string | null;
  organizationId?: string;
  remoteTarget?: AutomationReviewsRemoteOptions;
}) {
  const store = useAutomationStore();
  const botStore = useBotStore();
  // A bot's duties are listed on its bot's Duties tab (PRO-471); one whose bot was deleted is listed here.
  // Those of paired machines stand among them (`@/lib/machineAutomations`): each says where it runs.
  const machines = useMachineAutomations().machines;
  const paired = useMachineConnections().machines;
  const owned = [...store.automations.filter((automation) => shownOnAutomations(automation, botStore)), ...Object.values(machines).flatMap((entry) => entry.automations)];
  const automationStore = {
    ...store,
    automations: owned,
    runs: Object.assign({ ...store.runs }, ...Object.values(machines).map((entry) => entry.runs)) as typeof store.runs,
    issueStates: Object.assign({ ...store.issueStates }, ...Object.values(machines).map((entry) => entry.issueStates)) as typeof store.issueStates,
  };
  /** The machine an automation runs on; null for this computer's. */
  const placeOf = (automation: Automation) => {
    if (!automation.machine) return null;
    const { machineId } = automation.machine;
    const entry = machines[machineId];
    const tickets = machineTickets(entry, automation.id);
    return { name: paired.find((machine) => machine.machineId === machineId)?.name ?? "Machine", live: entry?.source === "live", syncedAt: entry?.syncedAt ?? null, ...tickets };
  };
  /** How the last run stands: a ticket's goes on with Autopilot after its first turn, and a machine that is away is not known to run anything. */
  const outcomeOf = (automation: Automation): Outcome | null => {
    const place = placeOf(automation);
    if (place?.needsYou) return { label: place.needsYou === 1 ? "1 needs you" : `${place.needsYou} need you`, tone: statusPillTone(null, true), status: null, waiting: true };
    if (place?.live && place.working) return { label: "Autopilot at work", tone: statusPillTone("running"), status: "running" };
    const status = automation.lastOutcome;
    if (!status) return null;
    if (place && !place.live && (status === "running" || status === "pending")) return { label: "Was running", tone: statusPillTone(null), status: null };
    return { label: STATUS_LABEL[status], tone: statusPillTone(status), status };
  };
  const heard = (place: { name: string; syncedAt: number | null }) => (place.syncedAt ? `Last heard from ${place.name} ${ago(place.syncedAt)}` : `${place.name} has not answered yet`);
  const projectNameOf = (automation: Automation) => automation.machine?.projectName ?? sessionStore.projects.find((project) => project.path === automation.projectPath)?.name ?? projectBasename(automation.projectPath);
  const awayFrom = (automation: Automation) => placeOf(automation)?.live === false;
  const lastRunOf = (automation: Automation) => {
    const outcome = outcomeOf(automation);
    return outcome ? { label: outcome.label, at: automation.lastRunAt ? relativeTime(automation.lastRunAt) : undefined, tone: outcome.tone } : undefined;
  };
  const sessionStore = useSessionStore();
  const catalog = useCloudCatalog();
  const account = useAccount();
  const [selectedId, setSelectedId] = useState(initialAutomationId);
  const [editing, setEditing] = useState<Automation | null | undefined>(undefined);
  const [duplicating, setDuplicating] = useState<Automation | null>(null);
  const [editingDraft, setEditingDraft] = useState<AutomationDraft | null>(null);
  /** The one-sentence form that is open, and what the whole editor starts from after its "All settings". */
  const [starter, setStarter] = useState<StarterKind | null>(null);
  const [prefill, setPrefill] = useState<AutomationEditorPrefill | null>(null);
  const drafts = useAutomationDrafts();
  const [expandedRun, setExpandedRun] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [listVersion, setListVersion] = useState(0);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [triggerFilter, setTriggerFilter] = useState<TriggerFilter>("all");
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [runFilter, setRunFilter] = useState<RunFilter>("all");
  const [promptOpen, setPromptOpen] = useState(true);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setSelectedId(initialAutomationId);
    setExpandedRun(null);
    setRunFilter("all");
  }, [initialAutomationId]);

  const selected = automationStore.automations.find((automation) => automation.id === selectedId) ?? null;
  const runs = selected ? (automationStore.runs[selected.id] ?? []) : [];
  const activeRun = runs.find((entry) => entry.status === "running" || entry.status === "pending") ?? null;
  const hasLiveRun = activeRun !== null;

  // Include ALL loaded automations (including bot duties) so held untrusted bot-duty
  // events always surface in the Approval Queue UI.
  const pendingReviews = useAutomationPendingReviews(store.automations, {
    remote: remoteTarget,
    onMutated: async (automationId) => {
      await refreshAutomations().catch(() => {});
      if (selectedId === automationId) {
        await loadAutomationRuns(automationId).catch(() => {});
      }
    },
  });

  const agentOf = (automationId: string) => {
    const id = store.automations.find((automation) => automation.id === automationId)?.harness;
    return id ? { id, name: sessionStore.harnesses.find((harness) => harness.id === id)?.name ?? agentName(id) } : null;
  };

  const pendingReviewCountByAutomation = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const entry of pendingReviews.items) {
      counts[entry.automationId] = (counts[entry.automationId] ?? 0) + 1;
    }
    return counts;
  }, [pendingReviews.items]);

  const selectedPendingReviews = useMemo(
    () => (selected ? pendingReviews.items.filter((entry) => entry.automationId === selected.id) : []),
    [pendingReviews.items, selected],
  );

  const selectedPendingLoadError = useMemo(() => {
    if (!selected) return null;
    const scoped = pendingReviews.loadErrors.filter(
      (entry) => entry.automationId === selected.id || entry.automationId === "*",
    );
    return formatPendingReviewLoadErrors(scoped);
  }, [pendingReviews.loadErrors, selected]);

  // Live-ticking relative/elapsed timers: 1s while viewing an active run, 30s otherwise.
  useEffect(() => {
    const intervalMs = selected && hasLiveRun ? 1_000 : 30_000;
    const timer = window.setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [selected?.id, hasLiveRun]);

  const orgCloudWorkspaces = useMemo(() => {
    if (!organizationId) return [];
    const org = catalog.orgs[organizationId];
    if (!org) return [];
    return org.workspaces
      .map((entry) => entry.workspace)
      .filter((ws) => ws.state !== "destroyed" && ws.you?.role !== "none")
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [catalog.orgs, organizationId]);

  const filteredRuns = useMemo(() => {
    if (runFilter === "all") return runs;
    if (runFilter === "active") return runs.filter((entry) => entry.status === "running" || entry.status === "pending");
    if (runFilter === "failed") return runs.filter((entry) => entry.status === "failed" || entry.status === "timedOut");
    return runs.filter((entry) => entry.status === "completed");
  }, [runs, runFilter]);

  const attentionCount = useMemo(
    () =>
      automationStore.automations.filter((automation) =>
        needsAttention(
          automation,
          automationStore.issueStates[automation.id],
          pendingReviewCountByAutomation[automation.id] ?? 0,
        ),
      ).length,
    [automationStore.automations, automationStore.issueStates, pendingReviewCountByAutomation],
  );

  const filteredAutomations = useMemo(() => {
    const query = search.trim().toLowerCase();
    return automationStore.automations.filter((automation) => {
      if (statusFilter === "active" && !automation.enabled) return false;
      if (statusFilter === "paused" && automation.enabled) return false;
      if (triggerFilter !== "all" && automationTriggerKind(automation) !== triggerFilter) return false;
      if (
        attentionOnly &&
        !needsAttention(
          automation,
          automationStore.issueStates[automation.id],
          pendingReviewCountByAutomation[automation.id] ?? 0,
        )
      ) return false;
      if (!query) return true;
      const projectName = `${projectNameOf(automation)} ${placeOf(automation)?.name ?? ""}`;
      const triggerText = issueTriggerSentence(automation) ?? describeSchedule(automation.schedule);
      const haystack = `${automation.name} ${automation.prompt} ${triggerText} ${projectName}`.toLowerCase();
      return haystack.includes(query);
    });
  }, [automationStore.automations, automationStore.issueStates, pendingReviewCountByAutomation, search, statusFilter, triggerFilter, attentionOnly, sessionStore.projects]);

  const groups = useMemo(() => {
    const map = new Map<string, Automation[]>();
    for (const automation of filteredAutomations) {
      const values = map.get(automation.projectPath) ?? [];
      values.push(automation);
      map.set(automation.projectPath, values);
    }
    return [...map.entries()].map(([path, automations]) => ({
      path,
      name: [projectNameOf(automations[0]!), placeOf(automations[0]!)?.name].filter(Boolean).join(" · "),
      automations: automations.sort((a, b) => a.name.localeCompare(b.name)),
    }));
  }, [filteredAutomations, sessionStore.projects, machines, paired]);

  const activeCount = useMemo(() => automationStore.automations.filter((item) => item.enabled).length, [automationStore.automations]);
  const pausedCount = automationStore.automations.length - activeCount;
  const hasActiveFilters = search.trim().length > 0 || statusFilter !== "all" || triggerFilter !== "all" || attentionOnly;

  useEffect(() => {
    if (selected && !awayFrom(selected)) void loadAutomationRuns(selected.id).catch((cause) => setError(errorMessage(cause)));
  }, [selected?.id]);

  // Keyboard shortcuts: `/` focuses search in list; `Escape` returns from detail to list when no modal/menu is open.
  useEffect(() => {
    let overlayOpenOnCapture = false;
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        overlayOpenOnCapture = overlayOrPopoverOpen();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || editing !== undefined || duplicating !== null) return;
      if (event.key === "Escape") {
        if (overlayOpenOnCapture || overlayOrPopoverOpen()) {
          overlayOpenOnCapture = false;
          return;
        }
        if (selected && !isEditableTarget(event.target)) {
          event.preventDefault();
          setSelectedId(null);
          setExpandedRun(null);
          return;
        }
      }
      if (openOverlays().length > 0) return;
      if (event.key === "/" && !selected && !organizationId && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableTarget(event.target)) {
        if (searchInputRef.current) {
          event.preventDefault();
          searchInputRef.current.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [editing, duplicating, selected, organizationId]);

  const refresh = async () => {
    setRefreshing(true);
    setListVersion((version) => version + 1);
    setError(null);
    try {
      await Promise.all([refreshAutomations(), pendingReviews.refresh()]);
      if (selected && !awayFrom(selected)) await loadAutomationRuns(selected.id);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRefreshing(false);
    }
  };

  const stopActiveRun = async (run: AutomationRun) => {
    if (!run.sessionId || stoppingRunId === run.runId) return;
    const session = sessionStore.sessions.find((entry) => entry.id === run.sessionId);
    const tabId = run.tabId ?? session?.tabs?.[0]?.id ?? null;
    if (!tabId) {
      setError("This run does not have an active tab to stop.");
      return;
    }
    setStoppingRunId(run.runId);
    setError(null);
    try {
      await agent.stop(run.sessionId, tabId);
      await Promise.all([
        selected ? loadAutomationRuns(selected.id) : Promise.resolve(),
        refreshAutomations(),
      ]);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStoppingRunId(null);
    }
  };

  const runAutomation = async (automation: Automation, openDetail = false) => {
    if (runningId) return;
    setRunningId(automation.id);
    setError(null);
    try {
      const run = await runAutomationNow(automation.id);
      if (openDetail) setSelectedId(automation.id);
      setExpandedRun(run.runId);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRunningId(null);
    }
  };

  const toggleAutomationEnabled = async (automation: Automation, enabled: boolean) => {
    // A one-time run whose time has gone would only turn itself off again: ask for a new time instead.
    if (enabled && automation.schedule.kind === "once" && !(Date.parse(automation.schedule.dtstart) > Date.now())) {
      setSelectedId(automation.id);
      setEditing({ ...automation, enabled: true });
      return;
    }
    setTogglingId(automation.id);
    setError(null);
    try {
      // Of a machine's, only the switch is sent, so nothing changed there meanwhile is undone.
      if (automation.machine) await setMachineAutomationEnabled(automation.id, enabled);
      else await updateAutomation(automation.id, { ...automationInput(automation), enabled });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setTogglingId(null);
    }
  };

  const removeAutomation = async (automation: Automation) => {
    const yes = await confirmInApp({
      title: `Delete “${automation.name}”?`,
      body: "Its run history is removed, but its sessions and worktrees stay available for inspection.",
      action: "Delete",
      destructive: true,
    });
    if (!yes) return;
    try {
      await deleteAutomation(automation.id);
      if (selectedId === automation.id) {
        setSelectedId(null);
        setExpandedRun(null);
      }
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const copyPrompt = async (prompt: string) => {
    try {
      await copyText(prompt);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const openDuplicate = (automation: Automation) => {
    setEditing(undefined);
    setDuplicating(automation);
  };

  const handleCreateWithPrompt = () => {
    openNewSessionWithPrompt(
      "Help me create a new automation. Ask me what should run, how often (or on which repository event), and write the schedule and instructions for me.",
    );
  };

  const handleSetupRemoteInChat = () => {
    openNewSessionWithPrompt(
      "Help me set up or update a remote automation. Ask me what should run, when it should trigger, and which workspace or repository to target, then configure the schedule for me.",
    );
  };

  if (editing !== undefined || duplicating !== null || editingDraft !== null) {
    return (
      <AutomationEditor
        open
        presentation="inline"
        automation={duplicating || editingDraft ? null : (editing ?? null)}
        duplicateFrom={duplicating}
        draft={editingDraft}
        prefill={prefill ?? undefined}
        cloudPlaces={organizationId ? orgCloudWorkspaces.map((ws) => ({ id: `cloud:${ws.id}`, name: `Cloud · ${ws.name.trim() || ws.id}`, open: () => openSchedulesDialog({ orgId: organizationId, workspaceId: ws.id, name: ws.name.trim() || "Cloud workspace" }) })) : []}
        onOpenChange={(open) => {
          if (!open) {
            setEditing(undefined);
            setDuplicating(null);
            setEditingDraft(null);
            setPrefill(null);
          }
        }}
        onSaved={(automation) => {
          setSelectedId(automation.id);
          setEditing(undefined);
          setDuplicating(null);
          setEditingDraft(null);
          setPrefill(null);
        }}
      />
    );
  }

  if (selected) {
    const { Icon: TriggerIcon, label: triggerKindLabel } = triggerBadgeMeta(selected);
    const projectLabel = projectNameOf(selected);
    const place = placeOf(selected);
    // Away, it goes on there; what this computer shows is what the machine last said.
    const away = !!place && !place.live;
    const harnessName = sessionStore.harnesses.find((harness) => harness.id === selected.harness)?.name ?? selected.harness;
    const isRunningNow = runningId === selected.id;
    const pollState = automationStore.issueStates[selected.id];

    return (
      <div className="automation-workspace flex h-full min-h-0 min-w-0 flex-col">
        <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin px-6 pt-6 pb-10">
          <div className="mx-auto flex w-full max-w-4xl flex-col">
            <header className="shrink-0 border-b border-hairline pb-5">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-[min(100%,18rem)] flex-1 items-center gap-2.5">
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0 rounded-full"
                aria-label="Back to automations"
                onClick={() => {
                  setSelectedId(null);
                  setExpandedRun(null);
                  setRunFilter("all");
                }}
              >
                <ArrowLeft /> Automations
              </Button>
              <div className="h-5 w-px shrink-0 bg-hairline" />
              <div className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-hairline bg-well/80">
                <TriggerIcon className="size-4 text-muted-foreground" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <h1 title={selected.name} className="truncate text-base font-semibold tracking-tight text-foreground">{selected.name}</h1>
                  <Switch
                    size="sm"
                    checked={selected.enabled}
                    disabled={togglingId === selected.id || away}
                    onCheckedChange={(value) => void toggleAutomationEnabled(selected, value)}
                    aria-label={selected.enabled ? "Disable automation" : "Enable automation"}
                  />
                  {!selected.enabled && <span className="tx-status-pill tx-pill-neutral shrink-0 text-2xs">Paused</span>}
                </div>
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <FolderGit2 className="size-3 shrink-0 text-faint" />
                  <span className="truncate">{projectLabel}</span>
                  {place && (
                    <>
                      <span aria-hidden className="text-faint">·</span>
                      <Monitor className="size-3 shrink-0 text-faint" />
                      <span className="truncate" data-testid="automation-place">{place.name}</span>
                    </>
                  )}
                  <span aria-hidden className="text-faint">·</span>
                  <span className="shrink-0 text-faint">{triggerKindLabel}</span>
                  {selected.runTimeoutMinutes != null && (
                    <>
                      <span aria-hidden className="text-faint">·</span>
                      <span data-testid="automation-timeout-meta" className="shrink-0 text-faint">
                        Timeout {selected.runTimeoutMinutes}m
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <WithTooltip label="Refresh runs">
                <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label="Refresh runs" onClick={() => void refresh()}>
                  {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
                </Button>
              </WithTooltip>
              <WithTooltip label="Duplicate automation">
                <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label="Duplicate automation" disabled={away} onClick={() => openDuplicate(selected)}>
                  <Copy />
                </Button>
              </WithTooltip>
              <Button variant="ghost" size="sm" className="rounded-full" disabled={away} onClick={() => setEditing(selected)}>
                <Pencil /> Edit
              </Button>
              <WithTooltip label="Delete automation">
                <Button variant="ghost" size="icon-sm" className="rounded-full hover:text-destructive" aria-label="Delete automation" disabled={away} onClick={() => void removeAutomation(selected)}>
                  <Trash2 />
                </Button>
              </WithTooltip>
              {activeRun?.sessionId && !place && (
                <Button
                  variant="destructive"
                  size="sm"
                  className="rounded-full px-3.5"
                  data-testid="stop-active-run"
                  disabled={stoppingRunId === activeRun.runId}
                  onClick={() => void stopActiveRun(activeRun)}
                >
                  {stoppingRunId === activeRun.runId ? <ProcessingMark size="icon" tone="current" decorative /> : <Square className="size-3" />} Stop run
                </Button>
              )}
              <Button variant="accent" size="sm" className="rounded-full px-3.5" disabled={isRunningNow || away} onClick={() => void runAutomation(selected)}>
                {isRunningNow ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Run now
              </Button>
            </div>
          </div>

          {error && <DismissibleError message={error} onDismiss={() => setError(null)} className="mt-3" />}
          {place && away && (
            <p role="note" className="mt-3 rounded-xl border border-hairline bg-well/80 px-3.5 py-2.5 text-xs text-muted-foreground">
              {place.name} is not connected. {heard(place)}. The automation goes on there. {selected.prompt ? `What shows here is from the last connection; it can be changed once ${place.name} is back.` : `Its instructions show, and it can be changed, once ${place.name} is back.`}
            </p>
          )}

          {isRefusedItsAgent(selected) && (
            <div role="note" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline bg-well/80 px-3.5 py-2.5 text-xs text-foreground">
              <CircleAlert aria-hidden className="size-3.5 shrink-0 text-warning" />
              <span className="min-w-0 flex-1 basis-60 break-words">
                {agentOf(selected.id)?.name} is not started on tickets, so every run ends at once. Only Claude Code, Codex, Gemini and Antigravity work on tickets by themselves: TerminalX can hold them to their own tools there.
              </span>
              <Button variant="secondary" size="sm" className="rounded-full" onClick={() => setEditing(selected)}>Choose another agent</Button>
            </div>
          )}

          <AutomationPendingReviewsPanel
            items={selectedPendingReviews}
            refreshing={pendingReviews.refreshing}
            error={pendingReviews.error}
            loadError={selectedPendingLoadError}
            busyByKey={pendingReviews.busyByKey}
            busyByAutomationId={pendingReviews.busyByAutomationId}
            updatedVersionKeys={pendingReviews.updatedVersionKeys}
            agentOf={agentOf}
            scopedAutomationId={selected.id}
            onApprove={(item) => void pendingReviews.approve(item)}
            onReject={(item) => void pendingReviews.reject(item)}
            onRefresh={() => void pendingReviews.refresh()}
            onDismissError={pendingReviews.dismissError}
            className="mt-4"
          />

          <div className="automation-summary-grid mt-4 grid min-w-0 gap-3">
            <details
              open={promptOpen}
              onToggle={(event) => setPromptOpen(event.currentTarget.open)}
              className="min-w-0 rounded-xl border border-hairline bg-well/80 px-4 py-3"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-2xs font-semibold uppercase tracking-wide text-muted-foreground outline-none focus-visible:text-foreground [&::-webkit-details-marker]:hidden">
                <span className="inline-flex items-center gap-1.5">
                  {promptOpen ? <ChevronDown className="size-3.5 text-faint" /> : <ChevronRight className="size-3.5 text-faint" />}
                  Prompt
                </span>
                <button
                  type="button"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void copyPrompt(selected.prompt);
                  }}
                  aria-label="Copy prompt"
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium normal-case tracking-normal text-faint outline-none transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                >
                  {copiedPrompt ? <><Check className="size-3 text-add" /> Copied</> : <><Copy className="size-3" /> Copy</>}
                </button>
              </summary>
              <p className="mt-2 max-h-28 overflow-y-auto whitespace-pre-wrap break-words pr-2 text-sm leading-relaxed text-foreground scrollbar-thin">
                {selected.prompt || (place && away ? `Shows once ${place.name} is connected.` : null)}
              </p>
            </details>

            <div className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2.5 rounded-xl border border-hairline bg-card/80 px-4 py-3 text-xs">
              <SummaryItem label="Agent" value={selected.model ? `${harnessName} · ${selected.model}` : harnessName} />
              <SummaryItem label="Permissions" value={permissionLabel(selected.mode)} />
              <SummaryItem
                label="Workspace"
                value={selected.workspace === "newWorktree"
                  ? (selected.baseRef ? `New worktree (${selected.baseRef})` : "New worktree per run")
                  : (selected.reuseSession ? "Existing session (reused)" : "Existing session")}
              />
              <SummaryItem label="First check" value={selected.precheck ? `On (${selected.precheck.timeoutSeconds}s)` : "Off"} />
              <div className="col-span-2 flex min-w-0 items-start gap-2 border-t border-hairline pt-2.5 text-muted-foreground">
                {selected.issueTrigger || selected.eventTrigger ? <TriggerIcon className="mt-0.5 size-3.5 shrink-0 text-faint" /> : <Clock3 className="mt-0.5 size-3.5 shrink-0 text-faint" />}
                <div className="min-w-0 flex-1">
                  {(() => {
                    const detailSchedule = selected.issueTrigger || selected.eventTrigger
                      ? (issueTriggerSentence(selected) ?? "")
                      : formatScheduleDetail(selected, nowMs);
                    return (
                      <div className="truncate text-foreground" title={detailSchedule}>
                        {detailSchedule}
                      </div>
                    );
                  })()}
                  <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-2xs text-faint">
                    <span className="truncate">
                      {selected.issueTrigger || selected.eventTrigger
                        ? `Up to ${(selected.eventTrigger ?? selected.issueTrigger)!.maxRunsPerTick} new runs per tick`
                        : selected.schedule.timezone}
                    </span>
                    {selected.runTimeoutMinutes != null && (
                      <span
                        data-testid="automation-timeout-pill"
                        className="inline-flex shrink-0 items-center rounded-full border border-hairline bg-well px-2 py-0.5 font-medium text-muted-foreground"
                      >
                        Timeout {selected.runTimeoutMinutes}m
                      </span>
                    )}
                  </div>
                  {(selected.issueTrigger || selected.eventTrigger) && pollState?.lastPollError && (
                    <div className="mt-1.5 line-clamp-2 rounded-lg border border-destructive/30 bg-destructive/10 px-2 py-1 text-2xs text-destructive">
                      {pollState.lastPollError}
                    </div>
                  )}
                  {(selected.issueTrigger || selected.eventTrigger) && pollState?.notice && (
                    <div className="mt-1.5 line-clamp-2 rounded-lg border border-hairline bg-well/80 px-2 py-1 text-2xs text-muted-foreground">
                      {pollState.notice}
                    </div>
                  )}
                  {!selected.issueTrigger && !selected.eventTrigger && selected.schedule.kind === "cron" && (
                    <code className="mt-1 inline-block max-w-full truncate rounded-md border border-hairline bg-well px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                      {selected.schedule.cron}
                    </code>
                  )}
                </div>
              </div>
            </div>
          </div>
            </header>

            <section className="flex min-w-0 flex-col pt-5">
              <div className="mb-2.5 flex shrink-0 flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Run history</h2>
                  <span className="tx-status-pill tx-pill-neutral text-2xs tabular-nums">
                    {filteredRuns.length === runs.length
                      ? (away && !runs.length ? "Not connected" : `${runs.length} run${runs.length === 1 ? "" : "s"}`)
                      : `${filteredRuns.length} of ${runs.length}`}
                  </span>
                </div>
                {runs.length > 0 && (
                  <Segmented<RunFilter>
                    aria-label="Filter runs by status"
                    value={runFilter}
                    onChange={setRunFilter}
                    options={[
                      { value: "all", label: "All" },
                      { value: "active", label: "In progress" },
                      { value: "failed", label: "Errors" },
                      { value: "completed", label: "Done" },
                    ]}
                  />
                )}
              </div>
              <div className="overflow-x-auto rounded-xl border border-hairline bg-card/60 scrollbar-thin">
                <RunTable
                  runs={filteredRuns}
                  totalCount={runs.length}
                  emptyText={place && away ? `Its runs show once ${place.name} is connected.` : "No runs yet. Run it now to create an ordinary session."}
                  nowMs={nowMs}
                  loading={!!automationStore.loadingRuns[selected.id]}
                  expandedRun={expandedRun}
                  stoppingRunId={stoppingRunId}
                  onStopRun={(run) => void stopActiveRun(run)}
                  onExpandedRunChange={setExpandedRun}
                  onResetFilter={() => setRunFilter("all")}
                />
              </div>
            </section>
          </div>
        </div>
      </div>
    );
  }

  const isSignedOut = !organizationId && account.status.state !== "signed-in";
  const none = automationStore.automations.length === 0;
  const starters = <AutomationStarters heading={none ? "Start with one of these" : "Set up another"} onChoose={setStarter} />;

  return (
    <div className="automation-workspace flex h-full min-h-0 min-w-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin px-6 pt-6 pb-10">
        <div className="mx-auto flex w-full max-w-4xl flex-col">
          <header className="mb-5 flex shrink-0 flex-wrap items-center justify-between gap-3">
            <div className="min-w-[min(100%,14rem)] flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-foreground">Automations</h1>
                {!organizationId && automationStore.loaded && automationStore.automations.length > 0 && (
                  <span className="tx-status-pill tx-pill-neutral whitespace-nowrap text-2xs tabular-nums">
                    {activeCount} active{pausedCount > 0 ? ` · ${pausedCount} paused` : ""}
                  </span>
                )}
              </div>
            </div>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              {(organizationId || automationStore.automations.length > 0) && (
                <WithTooltip label="Refresh">
                  <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label="Refresh automations" onClick={() => void refresh()}>
                    {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
                  </Button>
                </WithTooltip>
              )}
              <Button variant="secondary" size="default" className="rounded-full px-3.5" onClick={handleCreateWithPrompt}>
                <Sparkles className="size-3.5" /> Create with Prompt
              </Button>
              {organizationId && orgCloudWorkspaces.length > 0 ? (
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button variant="secondary" size="default" className="rounded-full px-3.5">
                      <Plus className="size-3.5" /> New <ChevronDown className="size-3.5 text-faint" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    <DropdownMenuItem onSelect={() => setEditing(null)}>
                      <Monitor className="size-3.5 text-muted-foreground" />
                      <span>On {ThisComputer.toLowerCase()}</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-2xs text-faint">Cloud workspace</DropdownMenuLabel>
                    {orgCloudWorkspaces.map((ws) => (
                      <DropdownMenuItem
                        key={ws.id}
                        onSelect={() => openSchedulesDialog({ orgId: organizationId, workspaceId: ws.id, name: ws.name.trim() || "Cloud workspace" })}
                      >
                        <Cloud className="size-3.5 text-muted-foreground" />
                        <span className="truncate">{ws.name.trim() || ws.id}</span>
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <Button variant="secondary" size="default" className="rounded-full px-3.5" onClick={() => setEditing(null)}>
                  <Plus className="size-3.5" /> New
                </Button>
              )}
            </div>
          </header>

          {error && <DismissibleError message={error} onDismiss={() => setError(null)} className="mb-4" />}
          <AutomationPendingReviewsPanel
            items={pendingReviews.items}
            refreshing={pendingReviews.refreshing}
            error={pendingReviews.error}
            loadError={pendingReviews.loadError}
            busyByKey={pendingReviews.busyByKey}
            busyByAutomationId={pendingReviews.busyByAutomationId}
            updatedVersionKeys={pendingReviews.updatedVersionKeys}
            agentOf={agentOf}
            onApprove={(item) => void pendingReviews.approve(item)}
            onReject={(item) => void pendingReviews.reject(item)}
            onRefresh={() => void pendingReviews.refresh()}
            onDismissError={pendingReviews.dismissError}
            onSelectAutomation={(automationId) => {
              if (owned.some((automation) => automation.id === automationId)) {
                setSelectedId(automationId);
                setExpandedRun(null);
              }
            }}
            className="mb-4"
          />
          {organizationId ? (<>
            <OrganizationAutomationsList
              organizationId={organizationId}
              listVersion={listVersion}
              locals={owned.map((automation) => ({
                id: automation.id,
                name: automation.name,
                trigger: issueTriggerSentence(automation) ?? describeSchedule(automation.schedule),
                paused: !automation.enabled,
                lastRun: lastRunOf(automation),
                place: placeOf(automation)?.name,
                ...(awayFrom(automation) ? {} : {
                  onRunNow: () => void runAutomation(automation, true),
                  onEdit: () => setEditing(automation),
                  onDuplicate: () => openDuplicate(automation),
                  onToggleEnabled: () => void toggleAutomationEnabled(automation, !automation.enabled),
                  onDelete: () => void removeAutomation(automation),
                }),
              }))}
              localLoading={!automationStore.loaded}
              onSelectLocal={setSelectedId}
            />
            <div className="mt-6">{starters}</div>
          </>) : (
            <div className="space-y-4">
            {isSignedOut && (
              <div
                data-testid="automations-connect-banner"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-hairline bg-card/50 px-4 py-2.5"
              >
                <div className="flex min-w-[min(100%,14rem)] flex-1 items-center gap-2.5 text-xs text-foreground">
                  <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
                  <span className="min-w-0">Connect an account so the agent can run automations while you’re offline.</span>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  className="shrink-0 rounded-full px-3.5"
                  disabled={account.status.state === "signing-in"}
                  onClick={() => void signIn()}
                >
                  {account.status.state === "signing-in" ? "Connecting…" : "Connect"}
                </Button>
              </div>
            )}

            <div
              data-testid="automations-chat-setup-card"
              className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-hairline bg-card/60 px-4 py-3.5"
            >
              <div className="flex min-w-[min(100%,17rem)] flex-1 items-center gap-3.5">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/15 text-accent">
                  <Sparkles aria-hidden className="size-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">Set up or change a remote automation in chat</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    Describe what should run and when — the agent will ask any follow-up questions and configure the schedule for you.
                  </p>
                </div>
              </div>
              <Button variant="accent" size="default" className="shrink-0 rounded-full px-4" onClick={handleSetupRemoteInChat}>
                <MessageSquare className="size-3.5" /> Set up in chat
              </Button>
            </div>

            {drafts.length > 0 && (
              <section className="pt-1" data-testid="automation-drafts-section" aria-label="Saved drafts">
                <div className="mb-2 flex items-center justify-between px-1">
                  <h2 className="text-xs font-medium text-muted-foreground">Drafts ({drafts.length})</h2>
                </div>
                <div className="divide-y divide-hairline overflow-hidden rounded-2xl border border-hairline bg-card/50">
                  {drafts.map((draft) => (
                    <div
                      key={draft.id}
                      data-testid="automation-draft-row"
                      className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-surface-hover/60"
                    >
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-3 text-left"
                        onClick={() => setEditingDraft(draft)}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">{draft.title}</span>
                            <span className="tx-status-pill tx-pill-neutral shrink-0 text-2xs">Draft</span>
                          </div>
                          <p className="mt-0.5 truncate text-xs text-muted-foreground">
                            {draft.input.prompt.trim() || "Incomplete draft"} · Saved {relativeTime(draft.updatedAt)}
                          </p>
                        </div>
                      </button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Delete draft ${draft.title}`}
                        className="shrink-0 rounded-full text-muted-foreground hover:text-destructive"
                        onClick={() => deleteAutomationDraft(draft.id)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {!automationStore.loaded ? (
              <div className="flex items-center gap-2 px-1 py-6 text-sm text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-4" /> Reading automations…
              </div>
            ) : automationStore.automations.length === 0 ? (
              <div className="space-y-6 pt-6" data-testid="automations-empty-state">
                <div className="space-y-1.5">
                  <h2 className="text-base font-medium text-foreground">No automations yet</h2>
                  <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
                    An automation starts an agent for a ticket, on a pull request, or on a schedule, like a morning summary of yesterday’s changes. Runs show up here.
                  </p>
                </div>
                {starters}
              </div>
            ) : (
              <div className="pt-2">
                <div className="mb-5 flex flex-wrap items-center gap-2.5">
                  <div className="relative min-w-48 flex-1">
                    <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
                    <input
                      ref={searchInputRef}
                      type="search"
                      aria-label="Search automations"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && search) {
                          event.stopPropagation();
                          setSearch("");
                        }
                      }}
                      placeholder="Search automations… (/)"
                      {...NO_AUTOCORRECT_INPUT_PROPS}
                      className="h-8 w-full rounded-full border border-hairline bg-well pl-8 pr-8 text-xs text-foreground placeholder:text-placeholder outline-none transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20"
                    />
                    {search && (
                      <button
                        type="button"
                        aria-label="Clear search"
                        onClick={() => setSearch("")}
                        className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full text-faint transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </div>
                  <Segmented<StatusFilter>
                    aria-label="Filter automations by status"
                    className="h-8"
                    value={statusFilter}
                    onChange={setStatusFilter}
                    options={[
                      { value: "all", label: "All" },
                      { value: "active", label: "Active" },
                      { value: "paused", label: "Paused" },
                    ]}
                  />
                  <OnyxSelect
                    aria-label="Filter automations by trigger"
                    variant="compact"
                    value={triggerFilter}
                    onValueChange={(next) => setTriggerFilter(next as TriggerFilter)}
                    options={[
                      { value: "all", label: "All triggers" },
                      { value: "schedule", label: "Scheduled" },
                      { value: "issues", label: "GitHub issues" },
                      { value: "linear", label: "Linear issues" },
                      { value: "pullRequests", label: "GitHub PRs" },
                    ]}
                  />
                  <button
                    type="button"
                    aria-pressed={attentionOnly}
                    data-testid="automations-needs-attention-filter"
                    onClick={() => setAttentionOnly((current) => !current)}
                    className={cn(
                      "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium outline-none transition-colors focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20",
                      attentionOnly
                        ? "border-destructive/40 bg-destructive/15 text-destructive"
                        : attentionCount > 0
                          ? "border-hairline bg-well text-foreground hover:border-hairline-strong hover:bg-surface-hover"
                          : "border-hairline bg-well text-muted-foreground hover:border-hairline-strong hover:bg-surface-hover hover:text-foreground",
                    )}
                  >
                    <CircleAlert aria-hidden className={cn("size-3.5", attentionOnly || attentionCount > 0 ? "text-destructive" : "text-faint")} />
                    <span>Needs attention</span>
                    {attentionCount > 0 && (
                      <span
                        data-testid="automations-needs-attention-count"
                        className="rounded-full bg-destructive/15 px-1.5 py-0.5 text-2xs font-semibold leading-none tabular-nums text-destructive"
                      >
                        {attentionCount}
                      </span>
                    )}
                  </button>
                </div>

                {groups.length === 0 ? (
                  <div className="flex min-h-40 flex-col items-center justify-center gap-2.5 rounded-2xl border border-hairline bg-card/40 px-6 py-8 text-center">
                    <p className="text-sm font-medium text-foreground">No matching automations</p>
                    <p className="text-xs text-muted-foreground">Try adjusting your search or filter criteria.</p>
                    {hasActiveFilters && (
                      <Button
                        variant="secondary"
                        size="sm"
                        className="mt-1 rounded-full"
                        onClick={() => {
                          setSearch("");
                          setStatusFilter("all");
                          setTriggerFilter("all");
                          setAttentionOnly(false);
                        }}
                      >
                        Clear filters
                      </Button>
                    )}
                  </div>
                ) : (
                  groups.map((group) => (
                    <section key={group.path} className="mb-6 last:mb-0">
                      <div className="mb-2 flex items-center gap-1.5 px-1 text-2xs font-semibold uppercase tracking-wide text-faint">
                        <FolderGit2 className="size-3.5 shrink-0" />
                        <span className="truncate">{group.name}</span>
                        <span className="font-normal normal-case tabular-nums">· {group.automations.length}</span>
                      </div>
                      <div className="flex flex-col gap-2">
                        {group.automations.map((automation) => {
                          const cardPlace = placeOf(automation);
                          const cardAway = !!cardPlace && !cardPlace.live;
                          const triggerSentence = issueTriggerSentence(automation) ?? describeSchedule(automation.schedule);
                          const { label: triggerLabel, Icon: TriggerIcon } = triggerBadgeMeta(automation);
                          const pollState = automationStore.issueStates[automation.id];
                          const timingText = cardAway ? "Not connected" : automation.issueTrigger || automation.eventTrigger
                            ? (pollState?.lastPolledAt ? `Checked ${relativeTime(pollState.lastPolledAt)}` : "Waiting for check")
                            : formatAutomationNext(automation, nowMs);
                          const showSubtitle = triggerSentence.trim().length > 0
                            && triggerSentence.trim().toLowerCase() !== triggerLabel.trim().toLowerCase();
                          const isBusy = runningId === automation.id;
                          const outcome = outcomeOf(automation);

                          return (
                            <div
                              key={automation.id}
                              data-automation-card={automation.id}
                              className={cn(
                                "group/card relative flex w-full min-w-0 items-center rounded-xl border transition-colors",
                                automation.enabled
                                  ? "border-hairline bg-card/80 hover:border-hairline-strong hover:bg-surface-hover"
                                  : "border-hairline bg-well/50 hover:border-hairline-strong hover:bg-surface-hover",
                              )}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedId(automation.id);
                                  setExpandedRun(null);
                                }}
                                className="flex min-w-0 flex-1 items-center gap-3.5 rounded-l-xl px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                              >
                                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline bg-well/80">
                                  <AgentMark id={automation.harness} className="size-4 shrink-0" />
                                </div>
                                <div className="min-w-0 flex-1">
                                  <div className="flex min-w-0 items-center gap-2">
                                    <span title={automation.name} className={cn("truncate text-sm font-medium", automation.enabled ? "text-foreground" : "text-muted-foreground")}>
                                      {automation.name}
                                    </span>
                                    {!automation.enabled && (
                                      <span className="tx-status-pill tx-pill-neutral shrink-0 text-2xs">Paused</span>
                                    )}
                                    <span className="hidden shrink-0 items-center gap-1 rounded-full border border-hairline bg-well/80 px-2 py-0.5 text-2xs text-muted-foreground @[620px]:inline-flex">
                                      <TriggerIcon className="size-2.5 text-faint" />
                                      {triggerLabel}
                                    </span>
                                  </div>
                                  {showSubtitle && (
                                    <div title={triggerSentence} className="mt-0.5 truncate text-xs text-muted-foreground">
                                      {triggerSentence}
                                    </div>
                                  )}
                                  {/* Narrow container metadata row: keeps outcome pill & timing reachable below 620px */}
                                  <div className="mt-1.5 flex flex-wrap items-center gap-2 @[620px]:hidden">
                                    {outcome && <OutcomePill outcome={outcome} />}
                                    <span className="text-2xs tabular-nums text-faint">{timingText}</span>
                                  </div>
                                  {cardPlace && cardAway && <div className="mt-1 truncate text-2xs text-faint">{heard(cardPlace)}. It goes on there.</div>}
                                  {pollState?.lastPollError && (
                                    <div className="mt-1 flex items-center gap-1 truncate text-2xs text-destructive">
                                      <CircleAlert className="size-3 shrink-0" />
                                      <span className="truncate">{pollState.lastPollError}</span>
                                    </div>
                                  )}
                                  {isRefusedItsAgent(automation) && (
                                    <div className="mt-1 flex items-center gap-1 text-2xs text-foreground">
                                      <CircleAlert aria-hidden className="size-3 shrink-0 text-warning" />
                                      <span className="min-w-0 break-words">{agentOf(automation.id)?.name} is not started on tickets. Choose another agent.</span>
                                    </div>
                                  )}
                                  {!pollState?.lastPollError && pollState?.notice && (
                                    <div className="mt-1 truncate text-2xs text-faint">{pollState.notice}</div>
                                  )}
                                </div>
                              </button>

                              {/* Right metadata + zero-shift hover/focus quick actions (wide) & overflow menu (narrow) */}
                              <div className="flex shrink-0 items-center gap-2 pr-3.5">
                                <div className="relative hidden min-w-32 items-center justify-end @[620px]:flex">
                                  <div className="flex flex-col items-end gap-1 text-right transition-opacity group-hover/card:opacity-0 group-focus-within/card:opacity-0">
                                    <span className="whitespace-nowrap text-2xs tabular-nums text-muted-foreground">{timingText}</span>
                                    {outcome && <OutcomePill outcome={outcome} />}
                                  </div>
                                  <div
                                    role="group"
                                    aria-label={`Actions for ${automation.name}`}
                                    className="pointer-events-none absolute right-0 top-1/2 flex -translate-y-1/2 items-center gap-1 opacity-0 transition-opacity group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100"
                                  >
                                    <WithTooltip label="Run now">
                                      <Button
                                        variant="secondary"
                                        size="icon-xs"
                                        aria-label="Run now"
                                        disabled={isBusy || cardAway}
                                        onClick={() => void runAutomation(automation, true)}
                                      >
                                        {isBusy ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />}
                                      </Button>
                                    </WithTooltip>
                                    <WithTooltip label="Edit">
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        aria-label="Edit"
                                        disabled={cardAway}
                                        onClick={() => setEditing(automation)}
                                      >
                                        <Pencil />
                                      </Button>
                                    </WithTooltip>
                                    <WithTooltip label="Duplicate">
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        aria-label="Duplicate"
                                        disabled={cardAway}
                                        onClick={() => openDuplicate(automation)}
                                      >
                                        <Copy />
                                      </Button>
                                    </WithTooltip>
                                    <WithTooltip label="Delete">
                                      <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="hover:text-destructive"
                                        aria-label="Delete"
                                        disabled={cardAway}
                                        onClick={() => void removeAutomation(automation)}
                                      >
                                        <Trash2 />
                                      </Button>
                                    </WithTooltip>
                                  </div>
                                </div>

                                {/* Narrow container overflow menu so Run/Edit/Duplicate/Delete stay reachable below 620px */}
                                <div className="@[620px]:hidden">
                                  <DropdownMenu modal={false}>
                                    <DropdownMenuTrigger asChild>
                                      <Button variant="ghost" size="icon-xs" aria-label="More actions" data-testid={`narrow-actions-${automation.id}`}>
                                        <EllipsisVertical />
                                      </Button>
                                    </DropdownMenuTrigger>
                                    <DropdownMenuContent align="end">
                                      <DropdownMenuItem disabled={isBusy} onSelect={() => void runAutomation(automation, true)}>Run now</DropdownMenuItem>
                                      <DropdownMenuItem onSelect={() => setEditing(automation)}>Edit</DropdownMenuItem>
                                      <DropdownMenuItem onSelect={() => openDuplicate(automation)}>Duplicate</DropdownMenuItem>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => void removeAutomation(automation)}>Delete</DropdownMenuItem>
                                    </DropdownMenuContent>
                                  </DropdownMenu>
                                </div>

                                <Switch
                                  size="sm"
                                  checked={automation.enabled}
                                  disabled={togglingId === automation.id || cardAway}
                                  aria-label={automation.enabled ? `Pause ${automation.name}` : `Resume ${automation.name}`}
                                  onCheckedChange={(value) => void toggleAutomationEnabled(automation, value)}
                                />
                                <ChevronRight aria-hidden className="size-4 shrink-0 text-faint transition-transform group-hover/card:translate-x-0.5" />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            )}
            {automationStore.loaded && automationStore.automations.length > 0 && (
              <ResidentPersonasSection />
            )}
            {automationStore.loaded && !none && <div className="pt-4">{starters}</div>}
            </div>
          )}
        </div>
      </div>
      {starter && (
        <AutomationStarterDialog
          kind={starter}
          automations={owned}
          onOpenChange={(open) => !open && setStarter(null)}
          onSaved={(automation) => setSelectedId(automation.id)}
          onAllSettings={(input) => {
            setStarter(null);
            setPrefill({ projectPath: input.projectPath, repo: "", query: "", input });
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function DismissibleError({ message, onDismiss, className }: { message: string; onDismiss: () => void; className?: string }) {
  return (
    <div role="alert" className={cn("flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive", className)}>
      <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      <button
        type="button"
        aria-label="Dismiss error"
        onClick={onDismiss}
        className="shrink-0 rounded-full p-0.5 text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

function SummaryItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="text-2xs font-medium uppercase tracking-wide text-faint">{label}</div>
      <div title={value} className="truncate text-xs text-foreground">{value}</div>
    </div>
  );
}

function RunTable({
  runs,
  totalCount,
  emptyText,
  nowMs,
  loading,
  expandedRun,
  stoppingRunId,
  onStopRun,
  onExpandedRunChange,
  onResetFilter,
}: {
  runs: AutomationRun[];
  totalCount: number;
  emptyText: string;
  nowMs: number;
  loading: boolean;
  expandedRun: string | null;
  stoppingRunId: string | null;
  onStopRun: (run: AutomationRun) => void;
  onExpandedRunChange: (id: string | null) => void;
  onResetFilter: () => void;
}) {
  const sessionStore = useSessionStore();
  return (
    <table aria-label="Automation runs" className="automation-table w-full min-w-[42rem] table-fixed border-collapse text-left text-xs">
      <colgroup>
        <col className="automation-column-run w-[11%]" />
        <col className="automation-column-trigger w-[24%]" />
        <col className="automation-column-status w-[15%]" />
        <col className="automation-column-timing w-[15%]" />
        <col className="automation-column-workspace w-[20%]" />
        <col className="automation-column-result w-[15%]" />
      </colgroup>
      <thead className="sticky top-0 z-10 bg-popover">
        <tr className="border-b border-hairline text-2xs font-medium uppercase tracking-wide text-faint">
          <th scope="col" className="px-3 py-2.5">Run</th>
          <th scope="col" className="px-3 py-2.5">Trigger or issue</th>
          <th scope="col" className="px-3 py-2.5">Status</th>
          <th scope="col" className="automation-column-timing px-3 py-2.5">Timing</th>
          <th scope="col" className="automation-column-workspace px-3 py-2.5">Worktree or session</th>
          <th scope="col" className="automation-column-result px-3 py-2.5">Result or PR</th>
        </tr>
      </thead>
      <tbody>
        {runs.length === 0 && (
          <tr>
            <td colSpan={6} className="h-36 px-4 text-center text-xs text-muted-foreground">
              {loading ? (
                <span className="inline-flex items-center gap-2"><ProcessingMark tone="current" decorative className="size-3.5" /> Reading history…</span>
              ) : totalCount > 0 ? (
                <div className="flex flex-col items-center gap-2">
                  <span>No runs match the selected status filter.</span>
                  <Button variant="secondary" size="xs" onClick={onResetFilter}>Show all runs</Button>
                </div>
              ) : (
                emptyText
              )}
            </td>
          </tr>
        )}
        {runs.map((run) => {
          const expanded = expandedRun === run.runId;
          const start = run.startedAt ? Date.parse(run.startedAt) : NaN;
          const end = run.endedAt ? Date.parse(run.endedAt) : nowMs;
          const duration = Number.isFinite(start) ? formatDuration(Math.max(0, end - start)) : null;
          const session = sessionStore.sessions.find((value) => value.id === run.sessionId);
          const waiting = (run.status === "running" || run.status === "pending") && session?.tabs?.find((tab) => tab.id === run.tabId)?.status === "waiting";
          return (
            <RunTableRows
              key={run.runId}
              run={run}
              waiting={waiting}
              expanded={expanded}
              duration={duration}
              sessionTitle={session?.title ?? null}
              sessionArchived={!!session?.archived}
              stopping={stoppingRunId === run.runId}
              onStop={() => onStopRun(run)}
              onToggle={() => onExpandedRunChange(expanded ? null : run.runId)}
            />
          );
        })}
      </tbody>
    </table>
  );
}

function RunTableRows({
  run,
  waiting,
  expanded,
  duration,
  sessionTitle,
  sessionArchived,
  stopping,
  onStop,
  onToggle,
}: {
  run: AutomationRun;
  waiting: boolean;
  expanded: boolean;
  duration: string | null;
  sessionTitle: string | null;
  sessionArchived: boolean;
  stopping: boolean;
  onStop: () => void;
  onToggle: () => void;
}) {
  const repeated = run.repeatCount > 1 ? `${run.repeatCount}× · ${relativeTime(run.lastRepeatAt ?? run.endedAt ?? "")}` : null;
  const statusText = waiting ? "Waiting" : STATUS_LABEL[run.status];
  return (
    <>
      <tr
        onClick={onToggle}
        className={cn(
          "cursor-pointer border-b border-hairline align-top transition-colors hover:bg-surface-hover",
          expanded && "bg-selected/25",
        )}
      >
        <td className="px-3 py-2.5">
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`${expanded ? "Collapse" : "Expand"} run ${run.runNumber}`}
            onClick={(event) => {
              event.stopPropagation();
              onToggle();
            }}
            className="flex items-center gap-1.5 rounded-md px-1 py-0.5 -ml-1 font-medium text-foreground outline-none transition-colors hover:bg-veil-raised focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {expanded ? <ChevronDown className="size-3.5 text-faint" /> : <ChevronRight className="size-3.5 text-faint" />}
            <span className="tabular-nums">#{run.runNumber}</span>
          </button>
          {repeated && <div className="mt-0.5 pl-5 text-2xs text-faint">{repeated}</div>}
        </td>
        <td className="px-3 py-2.5">
          {run.issue ? (
            <button
              type="button"
              title={`${run.issue.identifier} ${run.issue.title}`}
              onClick={(event) => {
                event.stopPropagation();
                void openExternalWebUrl(run.issue!.url);
              }}
              className="flex max-w-full items-start gap-1 rounded text-left text-info outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="shrink-0 font-mono">{run.issue.identifier}</span>
              <span className="truncate text-muted-foreground">{run.issue.title}</span>
              <ExternalLink className="mt-0.5 size-3 shrink-0" />
            </button>
          ) : run.pullRequest ? (
            <button
              type="button"
              title={`#${run.pullRequest.number} ${PR_EVENT_LABEL[run.pullRequest.event]} · ${run.pullRequest.title}`}
              onClick={(event) => {
                event.stopPropagation();
                void openExternalWebUrl(run.pullRequest!.url);
              }}
              className="flex max-w-full items-start gap-1 rounded text-left text-info outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              <span className="shrink-0 font-mono">#{run.pullRequest.number}</span>
              <span className="truncate text-muted-foreground">{PR_EVENT_LABEL[run.pullRequest.event]} · {run.pullRequest.title}</span>
              <ExternalLink className="mt-0.5 size-3 shrink-0" />
            </button>
          ) : (
            <span className="capitalize text-muted-foreground">{TRIGGER_LABEL[run.trigger] ?? run.trigger}</span>
          )}
        </td>
        <td className="px-3 py-2.5">
          <span className={cn("tx-status-pill whitespace-nowrap text-2xs", statusPillTone(run.status, waiting))}>
            <StatusDot status={run.status} waiting={waiting} />
            {statusText}
          </span>
        </td>
        <td className="automation-column-timing px-3 py-2.5 text-muted-foreground">
          <div className="truncate">{relativeTime(run.startedAt ?? run.endedAt ?? "")}</div>
          <div className="text-2xs tabular-nums text-faint">{duration ?? "—"}</div>
        </td>
        <td className="automation-column-workspace px-3 py-2.5">
          {sessionArchived && <div className="mb-0.5 text-2xs text-faint">Archived</div>}
          {run.worktreeName ? (
            <span title={run.worktreeName} className="flex min-w-0 items-center gap-1.5">
              <GitBranch className="size-3 shrink-0 text-faint" />
              <span className="truncate font-mono text-2xs text-foreground">{run.worktreeName}</span>
            </span>
          ) : run.sessionId ? (
            <span title={sessionTitle ?? "Session"} className="block truncate text-muted-foreground">{sessionTitle ?? "Session"}</span>
          ) : (
            <span className="text-faint">—</span>
          )}
        </td>
        <td className="automation-column-result px-3 py-2.5">
          {run.reported?.prUrl ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                void openExternalWebUrl(run.reported!.prUrl!);
              }}
              className="inline-flex items-center gap-1 rounded text-info outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Open PR <ExternalLink className="size-3" />
            </button>
          ) : run.error && run.status !== "skippedPrecheck" ? (
            <span className="font-medium text-destructive">Error</span>
          ) : run.status === "skippedPrecheck" && run.precheck ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={(event) => {
                event.stopPropagation();
                onToggle();
              }}
              className="rounded text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              Check output
            </button>
          ) : run.finalMessage ? (
            <span className="text-muted-foreground">Output</span>
          ) : (run.status === "running" || run.status === "pending") && run.sessionId ? (
            <Button
              variant="destructive"
              size="xs"
              className="rounded-full"
              disabled={stopping}
              onClick={(event) => {
                event.stopPropagation();
                onStop();
              }}
            >
              {stopping ? <ProcessingMark size="icon" tone="current" decorative /> : <Square className="size-2.5" />} Stop
            </Button>
          ) : (
            <span className="text-faint">—</span>
          )}
          {run.changedFiles != null && (
            <div className="text-2xs tabular-nums text-faint">
              {run.changedFiles} file{run.changedFiles === 1 ? "" : "s"} changed
            </div>
          )}
        </td>
      </tr>
      {expanded && (
        <tr className="border-b border-hairline bg-well/60">
          <td colSpan={6} className="px-4 py-3.5">
            <RunDetails run={run} />
          </td>
        </tr>
      )}
    </>
  );
}

function RunDetails({ run }: { run: AutomationRun }) {
  const usageParts = run.usage
    ? [
        run.usage.model,
        run.usage.inputTokens != null ? `${run.usage.inputTokens.toLocaleString()} in` : null,
        run.usage.outputTokens != null ? `${run.usage.outputTokens.toLocaleString()} out` : null,
      ].filter(Boolean)
    : [];

  return (
    <div className="min-w-0">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {run.sessionId && (
          <Button variant="secondary" size="xs" onClick={() => openRunSession(run.sessionId!)}>
            Open run session
          </Button>
        )}
        {run.reported?.comment && (
          <button
            type="button"
            onClick={() => void openExternalWebUrl(run.reported!.comment!)}
            className="rounded text-2xs text-info outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            View comment
          </button>
        )}
        {run.reported?.prUrl && (
          <button
            type="button"
            onClick={() => void openExternalWebUrl(run.reported!.prUrl!)}
            className="rounded text-2xs text-info outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            Open pull request
          </button>
        )}
        {(run.reported?.labels?.length ?? 0) > 0 && (
          <span className="text-2xs text-faint">Labels: {run.reported!.labels!.join(", ")}</span>
        )}
        {usageParts.length > 0 && (
          <span className="ml-auto text-2xs tabular-nums text-faint">{usageParts.join(" · ")}</span>
        )}
      </div>
      {run.status === "skippedPrecheck" ? (
        <div className="text-xs text-muted-foreground">{run.error ?? "Nothing new: the first check printed nothing, so no session started and no model was called."}</div>
      ) : run.finalMessage ? (
        <div>
          <div className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-faint">Output snapshot</div>
          <Markdown text={run.finalMessage} webLinksOnly remoteImages={false} />
        </div>
      ) : run.error ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs leading-relaxed text-destructive">{run.error}</div>
      ) : (
        <div className="text-xs text-muted-foreground">
          {run.status === "running" || run.status === "pending" ? "The agent is still working." : "This run did not produce an assistant message."}
        </div>
      )}
      {run.precheck && <PrecheckDetails run={run} />}
      {run.ticketNote && <div className="mt-2 text-2xs text-muted-foreground">{run.ticketNote}</div>}
      {run.tickets && <RunTickets tickets={run.tickets} />}
      {run.finalMessage && run.error && <div className="mt-2 text-2xs text-destructive">{run.error}</div>}
    </div>
  );
}

/** The tickets a run opened for what it found, and what became of the rest. */
function RunTickets({ tickets }: { tickets: NonNullable<AutomationRun["tickets"]> }) {
  return (
    <div data-testid="run-tickets" className="mt-3 text-xs">
      <p className="text-muted-foreground">{tickets.note}</p>
      {tickets.opened.length > 0 && (
        <ul className="mt-1.5 flex flex-col gap-1">
          {tickets.opened.map((ticket) => (
            <li key={ticket.url}>
              <button type="button" className="text-left text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/40" onClick={() => void openExternalWebUrl(ticket.url)}>
                <span className="text-muted-foreground">{ticket.identifier}</span> {ticket.title}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!!tickets.kept?.length && (
        <div role="note" className="mt-2 rounded-lg border border-hairline bg-well/80 px-2.5 py-2">
          <p className="flex items-start gap-1.5 text-foreground">
            <CircleAlert aria-hidden className="mt-0.5 size-3 shrink-0 text-warning" />
            <span className="min-w-0 break-words">Kept from GitHub, because it may be about security and others can read a ticket. The run's reply says more.</span>
          </p>
          <ul className="mt-1.5 flex flex-col gap-1 pl-4.5 text-muted-foreground">
            {tickets.kept.map((title) => <li key={title} className="break-words">{title}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

function PrecheckDetails({ run }: { run: AutomationRun }) {
  const precheck = run.precheck!;
  const facts = [
    precheck.exitCode != null ? `exit ${precheck.exitCode}` : precheck.timedOut ? "timed out" : null,
    formatDuration(precheck.durationMs),
    precheck.truncated ? "output cut short" : null,
  ].filter(Boolean).join(" · ");
  return (
    <div className="mt-3 border-t border-hairline pt-3">
      <div className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-faint">First check · {facts}</div>
      {precheck.stdoutTail.trim() ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-background/60 px-2.5 py-2 font-mono text-2xs text-foreground scrollbar-thin">
          {precheck.stdoutTail}
        </pre>
      ) : (
        <div className="text-2xs text-faint">It printed nothing.</div>
      )}
      {precheck.stderrTail && (
        <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline bg-background/40 px-2.5 py-2 font-mono text-2xs text-muted-foreground scrollbar-thin">
          {precheck.stderrTail}
        </pre>
      )}
    </div>
  );
}
