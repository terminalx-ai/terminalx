import { useEffect, useMemo, useState } from "react";
import { overlayOrPopoverOpen } from "@/lib/hotkeys";
import { confirmInApp } from "@/lib/confirm";
import { copyText } from "@/lib/clipboard";
import {
  CalendarClock,
  ChevronDown,
  CircleDot,
  Cloud,
  EllipsisVertical,
  FilePen,
  GitPullRequest,
  Monitor,
  Plus,
  RefreshCw,
  Trash2,
} from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { AutomationPendingReviewsPanel, useAutomationPendingReviews } from "./AutomationPendingReviewsPanel";
import { formatPendingReviewLoadErrors, isRefusedItsAgent, type AutomationReviewsRemoteOptions } from "@/lib/automationReviews";
import { OrganizationAutomationsList } from "./OrganizationAutomationsList";
import { ResidentPersonasSection } from "./ResidentPersonasSection";
import { AutomationDescribe } from "./AutomationDescribe";
import { AutomationList, type AutomationRowModel } from "./AutomationList";
import { EarlierRuns, LastRun, NoRuns, type RunFilter } from "./AutomationRuns";
import { endedBadly, waitsInQueue } from "@/lib/automationOutcome";
import { didNotWork, isLive, mayNotHaveWorked, RUN_LABEL, runTone } from "./automationState";
import { AutomationEditor, type AutomationEditorPrefill } from "@/components/automations/AutomationEditor";
import { AutomationStarterDialog, AutomationStarters, type StarterKind } from "@/components/automations/AutomationStarters";
import { openSchedulesDialog } from "@/components/cloud/CloudSchedulesDialog";
import { shownOnAutomations } from "@/lib/botDuties";
import { useBotStore } from "@/lib/bots";
import { eventTriggerSentence } from "@/components/automations/AutomationSourceFields";
import { agentName } from "@terminalx/portable/agentMarks";
import { Button } from "@/components/ui/button";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Switch } from "@/components/ui/controls";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { CopySwap } from "@/components/ui/CopySwap";
import { Facts, Notice, Page, PageHeader, Row, Rows, Section, StateWord, type Tone } from "@/components/ui/page";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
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
import { PERMISSION_MODES } from "@/lib/models";
import { thisComputer } from "@/lib/platform";
import { useSessionStore } from "@/lib/sessions";
import { ago } from "@/lib/time";
import type { Automation, AutomationRun, AutomationRunStatus } from "@/types/automations";

/** How the last run stands, as a list says it. */
interface Outcome {
  label: string;
  tone: Tone;
  status: AutomationRunStatus | null;
  waiting?: boolean;
}

function projectBasename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function automationTriggerKind(automation: Automation): AutomationRowModel["kind"] {
  if (automation.issueTrigger || automation.eventTrigger?.source.kind === "githubIssue" || automation.eventTrigger?.source.kind === "jiraIssue") return "issues";
  if (automation.eventTrigger?.source.kind === "linearIssue") return "linear";
  if (automation.eventTrigger) return "pullRequests";
  return "schedule";
}

function triggerIcon(automation: Automation): typeof CalendarClock {
  const kind = automationTriggerKind(automation);
  return kind === "schedule" ? CalendarClock : kind === "pullRequests" ? GitPullRequest : CircleDot;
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
    if (place?.needsYou) return { label: place.needsYou === 1 ? "1 needs you" : `${place.needsYou} need you`, tone: "attention", status: null, waiting: true };
    if (place?.live && place.working) return { label: "Autopilot at work", tone: "working", status: "running" };
    const status = automation.lastOutcome;
    if (!status) return null;
    if (place && !place.live && isLive(status)) return { label: "Was running", tone: "neutral", status: null };
    return { label: RUN_LABEL[status], tone: runTone(status), status };
  };
  const heard = (place: { name: string; syncedAt: number | null }) => (place.syncedAt ? `Last heard from ${place.name} ${ago(place.syncedAt)}` : `${place.name} has not answered yet`);
  const projectNameOf = (automation: Automation) => automation.machine?.projectName ?? sessionStore.projects.find((project) => project.path === automation.projectPath)?.name ?? projectBasename(automation.projectPath);
  const whereOf = (automation: Automation) => [projectNameOf(automation), placeOf(automation)?.name].filter(Boolean).join(" on ");
  const awayFrom = (automation: Automation) => placeOf(automation)?.live === false;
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
  const [runFilter, setRunFilter] = useState<RunFilter>("all");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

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

  const openCloudSchedules = (ws: { id: string; name: string }) => {
    if (!organizationId) return;
    openSchedulesDialog({ orgId: organizationId, workspaceId: ws.id, name: ws.name.trim() || "Cloud VM", onChanged: () => setListVersion((version) => version + 1) });
  };
  const orgCloudWorkspaces = useMemo(() => {
    if (!organizationId) return [];
    const org = catalog.orgs[organizationId];
    if (!org) return [];
    return org.workspaces
      .map((entry) => entry.workspace)
      .filter((ws) => ws.state !== "destroyed" && ws.you?.role !== "none")
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [catalog.orgs, organizationId]);

  // Why a run failed is the first thing asked of it, so the list says it without being opened.
  const failing = owned.filter((automation) => automation.id !== selectedId && mayNotHaveWorked(automation.lastOutcome) && !awayFrom(automation)).slice(0, 6);
  const failingKey = failing.map((automation) => `${automation.id}@${automation.lastRunAt ?? ""}`).join(" ");
  useEffect(() => {
    for (const automation of failing) void loadAutomationRuns(automation.id).catch(() => {});
  }, [failingKey]);

  useEffect(() => {
    if (selected && !awayFrom(selected)) void loadAutomationRuns(selected.id).catch((cause) => setError(errorMessage(cause)));
  }, [selected?.id]);

  // Escape returns from an automation to the list, when nothing that Escape closes is open over it.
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
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [editing, duplicating, selected]);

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
      // Its message still waits behind someone else's turn there: that goes on, and the message is taken back.
      if (waitsInQueue(run)) {
        if (!run.continued?.item) throw new Error("Its message waits in the session. Open the session and delete it from the queue there.");
        await agent.changeHeldQueue(run.sessionId, tabId, { type: "delete", id: run.continued.item });
      } else {
        await agent.stop(run.sessionId, tabId);
      }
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

  if (editing !== undefined || duplicating !== null || editingDraft !== null) {
    return (
      <AutomationEditor
        open
        presentation="inline"
        automation={duplicating || editingDraft ? null : (editing ?? null)}
        duplicateFrom={duplicating}
        draft={editingDraft}
        prefill={prefill ?? undefined}
        cloudPlaces={organizationId ? orgCloudWorkspaces.map((ws) => ({ id: `cloud:${ws.id}`, name: `Cloud · ${ws.name.trim() || ws.id}`, open: () => openCloudSchedules(ws) })) : []}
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

  const openEditor = (automation: Automation) => setEditing(automation);
  const backToList = () => {
    setSelectedId(null);
    setExpandedRun(null);
    setRunFilter("all");
  };
  const reviews = (scoped: string | null) => (
    <AutomationPendingReviewsPanel
      items={scoped ? selectedPendingReviews : pendingReviews.items}
      refreshing={pendingReviews.refreshing}
      error={pendingReviews.error}
      loadError={scoped ? selectedPendingLoadError : pendingReviews.loadError}
      busyByKey={pendingReviews.busyByKey}
      busyByAutomationId={pendingReviews.busyByAutomationId}
      updatedVersionKeys={pendingReviews.updatedVersionKeys}
      agentOf={agentOf}
      scopedAutomationId={scoped}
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
    />
  );
  // Said below, with what to do, when it is why the list could not be read.
  const failure = error && error !== store.error && <Notice tone="failed" onDismiss={() => setError(null)}><span className="break-words text-foreground">{error}</span></Notice>;

  if (selected) {
    const place = placeOf(selected);
    // Away, it goes on there; what this computer shows is what the machine last said.
    const away = !!place && !place.live;
    const harnessName = sessionStore.harnesses.find((harness) => harness.id === selected.harness)?.name ?? selected.harness;
    const pollState = automationStore.issueStates[selected.id];
    const watches = !!(selected.issueTrigger || selected.eventTrigger);
    const [last, ...earlier] = runs;
    const stoppable = activeRun?.sessionId && !place ? activeRun : null;
    const TriggerIcon = triggerIcon(selected);

    return (
      <Page>
        <PageHeader
          back={{ label: "Automations", onBack: backToList }}
          title={selected.name}
          accessory={!selected.enabled && <StateWord tone="neutral">{offWord(selected)}</StateWord>}
          lead={
            <span className="flex items-start gap-2">
              <TriggerIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-faint" />
              <span className="min-w-0"><span>{issueTriggerSentence(selected) ?? formatScheduleDetail(selected, nowMs)}</span><span> · {whereOf(selected)}</span></span>
            </span>
          }
          actions={<>
            <label className="me-1 flex h-8 items-center gap-2 text-body text-muted-foreground">
              {selected.enabled ? "On" : "Off"}
              <Switch
                checked={selected.enabled}
                disabled={togglingId === selected.id || away}
                onCheckedChange={(value) => void toggleAutomationEnabled(selected, value)}
                aria-label={selected.enabled ? "Disable automation" : "Enable automation"}
              />
            </label>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="More actions"><EllipsisVertical /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {stoppable && <DropdownMenuItem disabled={runningId === selected.id} onSelect={() => void runAutomation(selected)}>Run once more now</DropdownMenuItem>}
                {!away && <DropdownMenuItem onSelect={() => openDuplicate(selected)}>Duplicate</DropdownMenuItem>}
                <DropdownMenuItem disabled={refreshing} onSelect={() => void refresh()}>Refresh</DropdownMenuItem>
                {!away && <><DropdownMenuSeparator /><DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => void removeAutomation(selected)}>Delete</DropdownMenuItem></>}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button variant="secondary" disabled={away} onClick={() => openEditor(selected)}>Edit</Button>
            {stoppable
              ? <Button variant="secondary" data-testid="stop-active-run" busy={stoppingRunId === stoppable.runId} onClick={() => void stopActiveRun(stoppable)}>Stop run</Button>
              : <Button variant="accent" busy={runningId === selected.id} disabled={away} onClick={() => void runAutomation(selected)}>Run now</Button>}
          </>}
        />

        {failure}
        {place && away && (
          <Notice title={`${place.name} is not connected`}>
            {heard(place)}. The automation goes on there. {selected.prompt ? `What shows here is from the last connection; it can be changed once ${place.name} is back.` : `Its instructions show, and it can be changed, once ${place.name} is back.`}
          </Notice>
        )}
        {isRefusedItsAgent(selected) && (
          <Notice tone="attention" action={<Button variant="secondary" size="sm" onClick={() => openEditor(selected)}>Choose another agent</Button>}>
            {agentOf(selected.id)?.name} is not started on tickets, so every run ends at once. Only Claude Code, Codex, Gemini and Antigravity work on tickets by themselves: TerminalX can hold them to their own tools there.
          </Notice>
        )}
        {watches && pollState?.lastPollError && <Notice tone="failed" title="The last look did not work"><span className="break-words">{pollState.lastPollError}</span></Notice>}
        {watches && pollState?.notice && <Notice tone="attention"><span className="break-words">{pollState.notice}</span></Notice>}
        {reviews(selected.id)}

        <div role="region" aria-label="Automation runs" className="contents">
          {last
            ? <LastRun run={last} nowMs={nowMs} busy={runningId === selected.id} onRunAgain={away ? undefined : () => void runAutomation(selected)} />
            : <NoRuns loading={!!automationStore.loadingRuns[selected.id]}>{place && away ? `Its runs show once ${place.name} is connected.` : watches ? "It has not started anything yet." : "It has not run yet. Run it now to see what it does."}</NoRuns>}
        </div>

        <Section
          title="What it does"
          actions={selected.prompt && (
            <Button variant="ghost" size="xs" onClick={() => void copyPrompt(selected.prompt)}><CopySwap copied={copiedPrompt} /> {copiedPrompt ? "Copied" : "Copy instructions"}</Button>
          )}
        >
          <Instructions key={selected.id} text={selected.prompt || (place && away ? `Shows once ${place.name} is connected.` : "")} />
          <Facts
            className="mt-5"
            facts={[
              { label: "Agent", value: selected.model ? `${harnessName}, ${selected.model}` : harnessName },
              { label: "Permissions", value: permissionLabel(selected.mode) },
              {
                label: "Works in",
                value: selected.workspace === "newWorktree"
                  ? (selected.baseRef ? `A new worktree each run, from ${selected.baseRef}` : "A new worktree each run")
                  : (selected.reuseSession ? "The same conversation each run" : "An existing session"),
              },
              !watches && selected.schedule.kind === "cron" && { label: "Cron", value: <code className="font-mono text-code">{selected.schedule.cron}</code> },
              !watches && { label: "Time zone", value: selected.schedule.timezone },
              watches && { label: "At once", value: `Up to ${(selected.eventTrigger ?? selected.issueTrigger)!.maxRunsPerTick} new runs each time it looks` },
              selected.precheck && { label: "First check", value: <><code className="font-mono text-code">{selected.precheck.command}</code> <span className="text-muted-foreground">runs first; nothing starts when it prints nothing</span></> },
              selected.runTimeoutMinutes != null && { label: "Time limit", value: <span data-testid="automation-timeout">{selected.runTimeoutMinutes} minutes</span> },
            ]}
          />
        </Section>

        <EarlierRuns runs={earlier} nowMs={nowMs} expandedRun={expandedRun} onExpandedRunChange={setExpandedRun} filter={runFilter} onFilter={setRunFilter} stoppingRunId={stoppingRunId} onStop={place ? undefined : (run) => void stopActiveRun(run)} />
      </Page>
    );
  }

  const none = automationStore.automations.length === 0;
  const isSignedOut = !organizationId && account.status.state !== "signed-in";
  const rows = automationStore.automations.map((automation): AutomationRowModel => {
    const place = placeOf(automation);
    const away = !!place && !place.live;
    const outcome = outcomeOf(automation);
    const pollState = automationStore.issueStates[automation.id];
    const watches = !!(automation.issueTrigger || automation.eventTrigger);
    const refused = isRefusedItsAgent(automation);
    const off = automation.enabled ? null : offWord(automation);
    const lastEnded = automationStore.runs[automation.id]?.find((run) => mayNotHaveWorked(run.status));
    const failed = (didNotWork(automation.lastOutcome) || (mayNotHaveWorked(automation.lastOutcome) && !!lastEnded && endedBadly(lastEnded))) && !outcome?.waiting;
    // One that was switched off is dealt with. One that ran its only time and failed is not.
    const attention = off !== "Paused" && (failed || !!outcome?.waiting || !!pollState?.lastPollError || !!pollState?.notice || refused);
    const why = refused
      ? `${agentOf(automation.id)?.name ?? agentName(automation.harness)} is not started on tickets. Choose another agent.`
      : pollState?.lastPollError ?? pollState?.notice ?? (failed ? automationStore.runs[automation.id]?.find(endedBadly)?.error : null);
    const next = off ? off : away ? "Not connected" : watches
      ? (pollState?.lastPolledAt ? `Looked ${ago(Date.parse(pollState.lastPolledAt), nowMs)}` : "Waiting for its first look")
      : (relativeNext(automation.nextRunAt, nowMs) ? `Next ${relativeNext(automation.nextRunAt, nowMs)}` : "Scheduled");
    const lastAt = automation.lastRunAt ? Date.parse(automation.lastRunAt) : NaN;
    const live = isLive(outcome?.status);
    return {
      key: automation.id,
      name: automation.name,
      lead: <AgentMark id={automation.harness} className="size-4" />,
      note: `${issueTriggerSentence(automation) ?? describeSchedule(automation.schedule)} · ${whereOf(automation)}`,
      state: outcome && { label: !live && !outcome.waiting && Number.isFinite(lastAt) ? `${outcome.label} ${ago(lastAt, nowMs)}` : outcome.label, tone: outcome.tone, live },
      meta: next,
      off,
      attention,
      detail: attention && why
        ? <p className={cn("line-clamp-2 break-words ps-7 text-body", failed || pollState?.lastPollError ? "text-destructive" : "text-muted-foreground")}>{why}</p>
        : place && away ? <p className="ps-7 text-support text-faint">{heard(place)}. It goes on there.</p> : undefined,
      kind: automationTriggerKind(automation),
      where: "local",
      order: live ? 0 : watches ? Number.MAX_SAFE_INTEGER : Date.parse(automation.nextRunAt) || Number.MAX_SAFE_INTEGER,
      busy: runningId === automation.id,
      onOpen: () => {
        setSelectedId(automation.id);
        setExpandedRun(null);
      },
      ...(away ? {} : {
        mend: refused ? { label: "Choose another agent", onPress: () => openEditor(automation) } : failed ? { label: "Run again", onPress: () => void runAutomation(automation, true) } : undefined,
        onRunNow: () => void runAutomation(automation, true),
        onEdit: () => openEditor(automation),
        onDuplicate: () => openDuplicate(automation),
        onToggle: togglingId === automation.id ? undefined : () => void toggleAutomationEnabled(automation, !automation.enabled),
        onDelete: () => void removeAutomation(automation),
      }),
    };
  });
  const starters = <AutomationStarters onChoose={setStarter} />;
  // Not known is not none: made again, every automation would run twice once the list is back.
  const nothingYet = !store.error && (
    <section aria-label="Examples" data-testid="automations-empty-state">
      <h2 className="text-body font-medium text-foreground">Nothing runs by itself yet</h2>
      <p className="mt-1 mb-3 max-w-[60ch] text-body text-muted-foreground">Say above what you want done and when, or start from one of these. What each run did shows up here.</p>
      {starters}
    </section>
  );
  const refreshButton = (
    <WithTooltip label="Refresh">
      <Button variant="ghost" size="icon-xs" aria-label="Refresh automations" onClick={() => void refresh()}>
        {refreshing ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
      </Button>
    </WithTooltip>
  );

  return (
    <Page>
      <PageHeader
        title="Automations"
        lead={standing(rows, !!organizationId) ?? "Agents that start by themselves, and how their last run went."}
        actions={organizationId && orgCloudWorkspaces.length > 0 ? (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button variant="secondary"><Plus aria-hidden /> New automation <ChevronDown aria-hidden className="text-faint" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem onSelect={() => setEditing(null)}><Monitor aria-hidden className="size-4 text-muted-foreground" /> On {thisComputer} or a paired machine</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>In a cloud VM</DropdownMenuLabel>
              {orgCloudWorkspaces.map((ws) => (
                <DropdownMenuItem key={ws.id} onSelect={() => openCloudSchedules(ws)}>
                  <Cloud aria-hidden className="size-4 text-muted-foreground" /><span className="truncate">{ws.name.trim() || ws.id}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : <Button variant="secondary" onClick={() => setEditing(null)}><Plus aria-hidden /> New automation</Button>}
      >
        <AutomationDescribe
          onReview={(sentence) => {
            setPrefill({ projectPath: "", repo: "", query: "", said: sentence });
            setEditing(null);
          }}
        />
      </PageHeader>

      {failure}
      {store.error && (
        <div data-testid="automations-unreadable">
          <Notice tone="failed" title={`The automations on ${thisComputer} cannot be read`} action={<Button variant="secondary" size="sm" busy={refreshing} onClick={() => void refresh()}>Try again</Button>}>
            <span className="break-words">{store.error}</span>
          </Notice>
        </div>
      )}
      {reviews(null)}

      {drafts.length > 0 && (
        <Section title="Drafts" count={drafts.length} data-testid="automation-drafts-section">
          <Rows label="Drafts">
            {drafts.map((draft) => (
              <Row
                key={draft.id}
                data-testid="automation-draft-row"
                lead={<FilePen aria-hidden />}
                title={draft.title}
                note={draft.input.prompt.trim() || "Not finished yet"}
                meta={`Saved ${ago(Date.parse(draft.updatedAt), nowMs)}`}
                onOpen={() => setEditingDraft(draft)}
                actions={<Button variant="ghost" size="icon-xs" aria-label={`Delete draft ${draft.title}`} onClick={() => deleteAutomationDraft(draft.id)}><Trash2 /></Button>}
              />
            ))}
          </Rows>
        </Section>
      )}

      {organizationId ? (
        <OrganizationAutomationsList organizationId={organizationId} listVersion={listVersion} locals={rows} localLoading={!automationStore.loaded} actions={refreshButton} empty={nothingYet} />
      ) : !automationStore.loaded ? (
        <p role="status" className="flex items-center gap-2 text-body text-muted-foreground"><ProcessingMark tone="current" decorative className="size-4" /> Reading automations…</p>
      ) : none ? nothingYet : <AutomationList rows={rows} actions={refreshButton} />}

      {isSignedOut && (
        <div data-testid="automations-connect-banner">
          <Notice action={<Button variant="secondary" size="sm" busy={account.status.state === "signing-in"} onClick={() => void signIn()}>Connect an account</Button>}>
            These run while this computer is awake. With an account, the cloud can run them while it is not.
          </Notice>
        </div>
      )}
      {automationStore.loaded && !none && (
        <div className="flex flex-col gap-3">
          <Section fold title="Examples" note="Work on tickets, look for upkeep, prepare a project">{starters}</Section>
          <ResidentPersonasSection />
        </div>
      )}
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
    </Page>
  );
}

const offWord = (automation: Automation) => (automation.schedule.kind === "once" && automation.lastRunAt ? "Finished" as const : "Paused" as const);

/** The page's question, answered in one line: how many run by themselves, and whether the last runs worked. */
function standing(rows: AutomationRowModel[], cloudToo: boolean): string | null {
  // An organization's page lists the cloud's too, which are read apart: this speaks only of what it has counted.
  if (cloudToo) {
    const here = standing(rows, false)?.replace(" Nothing went wrong last time.", "");
    return here ? `On ${thisComputer} and paired machines: ${here.charAt(0).toLowerCase()}${here.slice(1)}` : null;
  }
  if (rows.length === 0) return null;
  const on = rows.filter((row) => !row.off).length;
  const look = rows.filter((row) => row.attention).length;
  const running = on === 0 ? "Nothing runs by itself now." : `${on} ${on === 1 ? "runs" : "run"} by ${on === 1 ? "itself" : "themselves"}.`;
  if (look > 0) return `${running} ${look} ${look === 1 ? "needs" : "need"} a look.`;
  return on > 0 && rows.some((row) => !row.off && row.state) ? `${running} Nothing went wrong last time.` : running;
}

/** The instructions, their start first when they are long. */
function Instructions({ text }: { text: string }) {
  const long = text.length > 420 || text.split("\n").length > 6;
  const [open, setOpen] = useState(false);
  return (
    <div>
      <p className={cn("max-w-[72ch] whitespace-pre-wrap break-words text-body leading-relaxed text-foreground", long && !open && "line-clamp-5")}>{text}</p>
      {long && <Button variant="ghost" size="sm" className="-ms-2.5 mt-1" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all of it"}</Button>}
    </div>
  );
}
