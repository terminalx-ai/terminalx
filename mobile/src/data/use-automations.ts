/**
 * PRO-640: Unified non-UI data hook and pure helpers for Standalone Automations
 * (Local Mac via Phone RPC + Organization via Cloud REST API) and Resident Personas.
 *
 * Gracefully degrades when the local Mac is offline or omits `automations: 1` while
 * keeping Organization Cloud Schedules fully readable and manageable over REST.
 */
import * as Crypto from "expo-crypto";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { plainWords, repositoryRefusal, TICKET_EVENT } from "@terminalx/portable/ticketRuns";
import { CloudApiError, ORG_SCHEDULE_GITHUB_EVENTS } from "../cloud/api";
import type {
  CloudApi,
  CloudOrgSchedule,
  CloudOrgScheduleCreateInput,
  CloudOrgScheduleRun,
  CloudOrgScheduleTiming,
  CloudOrgScheduleUpdateInput,
} from "../cloud/api";
import type {
  AutomationRun,
  AutomationSchedule,
  DeviceScope,
  HostApi,
  PhoneAutomationInput,
  ResidentPersonaView,
  ResidentsMutationResult,
  ResidentsUpdateParams,
  RpcMutationResult,
  SanitizedAutomation,
} from "./host-api";

export const AUTOMATIONS_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer to manage local automations and resident personas from your phone.";
export const AUTOMATIONS_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot modify or trigger local automations.";
export const ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE =
  "Organization cloud schedules are not available for this account or server.";

export type AutomationSource = "local" | "organization";
export type AutomationScopeFilter = "all" | "local" | "organization";
export type AutomationStatusFilter = "all" | "enabled" | "paused";
export type AutomationTriggerKind = "schedule" | "cron" | "github" | "linear" | "jira" | "webhook";

export interface UnifiedAutomation {
  key: string;
  id: string;
  source: AutomationSource;
  name: string;
  enabled: boolean;
  triggerKind: AutomationTriggerKind;
  triggerLabel: string;
  agent: string;
  model: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastOutcome: string | null;
  pausedReason: string | null;
  projectName: string | null;
  orgId?: string;
  workspaceId?: string;
  local?: SanitizedAutomation;
  organization?: CloudOrgSchedule;
}

export interface UnifiedAutomationRun {
  key: string;
  runId: string;
  automationId: string;
  source: AutomationSource;
  status: string;
  trigger: string;
  scheduledFor: string | null;
  startedAt: string | null;
  endedAt: string | null;
  sessionId: string | null;
  tabId: string | null;
  error: string | null;
  local?: AutomationRun;
  organization?: CloudOrgScheduleRun;
}

export interface AutomationFilter {
  scope?: AutomationScopeFilter;
  status?: AutomationStatusFilter;
  trigger?: "all" | AutomationTriggerKind;
  search?: string;
}

const two = (n: number) => String(n).padStart(2, "0");

/** Formats a local `AutomationSchedule` into a concise mobile label. */
export function describeLocalSchedule(schedule: AutomationSchedule): string {
  if (schedule.kind === "cron") {
    const cron = schedule.cron?.trim() ?? "";
    const everyMinutes = cron.match(/^\*\/(\d+) \* \* \* \*$/);
    if (everyMinutes) return `Every ${everyMinutes[1]} min`;
    return cron ? `Cron (${cron})` : "Custom cron";
  }
  if (schedule.kind === "once") return "One-time";
  const at = `${two(schedule.hour ?? 9)}:${two(schedule.minute ?? 0)}`;
  switch (schedule.preset) {
    case "hourly":
      return schedule.minute ? `Hourly at :${two(schedule.minute)}` : "Hourly";
    case "daily":
      return `Daily at ${at}`;
    case "weekdays":
      return `Weekdays at ${at}`;
    case "weekly":
      return schedule.weekdays.length > 0 ? `Weekly (${schedule.weekdays.join(", ")}) at ${at}` : `Weekly at ${at}`;
    default:
      return "Scheduled";
  }
}

/** Formats an organization `CloudOrgScheduleTiming` into a concise mobile label. */
export function describeOrgScheduleTiming(timing: CloudOrgScheduleTiming): string {
  const at = `${two(timing.hour)}:${two(timing.minute)}`;
  switch (timing.preset) {
    case "hourly":
      return `Hourly at :${two(timing.minute)}`;
    case "daily":
      return `Daily at ${at}`;
    case "weekdays":
      return `Weekdays at ${at}`;
    case "weekly":
      return timing.weekdays.length > 0 ? `Weekly (${timing.weekdays.join(", ")}) at ${at}` : `Weekly at ${at}`;
  }
}

function isoFromMillis(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Normalizes a local Phone RPC `SanitizedAutomation` into the unified model. */
export function normalizeLocalAutomation(auto: SanitizedAutomation): UnifiedAutomation {
  let triggerKind: AutomationTriggerKind = auto.schedule.kind === "cron" ? "cron" : "schedule";
  let triggerLabel = describeLocalSchedule(auto.schedule);

  if (auto.issueTrigger) {
    triggerKind = "github";
    triggerLabel = `GitHub issue (${auto.issueTrigger.repo})`;
  } else if (auto.eventTrigger?.source.kind === "githubIssue") {
    triggerKind = "github";
    triggerLabel = `GitHub issue (${auto.eventTrigger.source.repo})`;
  } else if (auto.eventTrigger?.source.kind === "githubPullRequest") {
    triggerKind = "github";
    triggerLabel = `GitHub PR (${auto.eventTrigger.source.repo})`;
  } else if (auto.eventTrigger?.source.kind === "linearIssue") {
    triggerKind = "linear";
    triggerLabel = auto.eventTrigger.source.teamName
      ? `Linear (${auto.eventTrigger.source.teamName})`
      : "Linear issue";
  } else if (auto.eventTrigger?.source.kind === "jiraIssue") {
    triggerKind = "jira";
    triggerLabel = `Jira (${auto.eventTrigger.source.projectKey})`;
  }

  return {
    key: `local:${auto.id}`,
    id: auto.id,
    source: "local",
    name: auto.name,
    enabled: auto.enabled,
    triggerKind,
    triggerLabel,
    agent: auto.harness,
    model: auto.model || null,
    nextRunAt: auto.nextRunAt || null,
    lastRunAt: auto.lastRunAt ?? null,
    lastOutcome: auto.lastOutcome ?? null,
    pausedReason: auto.enabled ? null : "Paused",
    projectName: auto.projectName ?? null,
    local: auto,
  };
}

/** Tickets start this automation: many runs at once, each with a machine of its own. */
export function startedByTickets(schedule: Pick<CloudOrgSchedule, "githubTrigger"> | null | undefined): boolean {
  return schedule?.githubTrigger?.event === TICKET_EVENT;
}

/** An event this app has a name for; any other is a newer server's. */
export function knownGithubEvent(event: string): boolean {
  return (ORG_SCHEDULE_GITHUB_EVENTS as readonly string[]).includes(event);
}

/**
 * Whether this app's form can hold all there is to an automation. One it
 * would save with something missing is edited on a computer.
 */
export function editableHere(schedule: CloudOrgSchedule): boolean {
  return !schedule.partlyRead && (!schedule.githubTrigger || knownGithubEvent(schedule.githubTrigger.event));
}

/** What to say when a ticket could not be stopped: the server's reason, or that it was not reached. */
export function stopFailureText(cause: unknown): string {
  if (!(cause instanceof CloudApiError)) return errorMessage(cause);
  if (cause.refusal === "unreachable") return "The server could not be reached. The ticket may still be at work.";
  if (cause.code === "cloud_ticket_run_over") return "This run is already over.";
  if (cause.code === "organization_admin_required") return "Only an owner or admin of the organization can stop a ticket.";
  return `The server refused this (${cause.code}).`;
}

/** Normalizes a Cloud REST `CloudOrgSchedule` into the unified model. */
export function normalizeOrgSchedule(schedule: CloudOrgSchedule, orgId: string): UnifiedAutomation {
  let triggerKind: AutomationTriggerKind = "schedule";
  let triggerLabel = "Scheduled";
  if (schedule.partlyRead) {
    triggerLabel = "Set up in a newer version";
  } else if (startedByTickets(schedule)) {
    triggerKind = "github";
    triggerLabel = "A ticket is ready";
  } else if (schedule.githubTrigger) {
    const { event } = schedule.githubTrigger;
    triggerKind = "github";
    triggerLabel = `GitHub (${knownGithubEvent(event) ? event : plainWords(event)})`;
  } else if (schedule.webhookTrigger) {
    triggerKind = "webhook";
    triggerLabel = "Webhook";
  } else if (schedule.schedule) {
    triggerKind = "schedule";
    triggerLabel = describeOrgScheduleTiming(schedule.schedule);
  }

  return {
    key: `org:${orgId}:${schedule.id}`,
    id: schedule.id,
    source: "organization",
    name: schedule.name,
    enabled: schedule.state === "active",
    triggerKind,
    triggerLabel,
    agent: schedule.agent,
    model: schedule.model ?? null,
    nextRunAt: isoFromMillis(schedule.nextRunAt),
    lastRunAt: isoFromMillis(schedule.lastRunAt),
    lastOutcome: schedule.lastRun?.state ?? null,
    pausedReason: schedule.state === "paused" ? (schedule.pausedReason ?? "Paused") : null,
    projectName: null,
    orgId,
    workspaceId: schedule.workspaceId,
    organization: schedule,
  };
}

export function normalizeLocalAutomationRun(run: AutomationRun): UnifiedAutomationRun {
  return {
    key: `local:${run.runId}`,
    runId: run.runId,
    automationId: run.automationId,
    source: "local",
    status: run.status,
    trigger: run.trigger,
    scheduledFor: run.scheduledFor ?? null,
    startedAt: run.startedAt ?? null,
    endedAt: run.endedAt ?? null,
    sessionId: run.sessionId ?? null,
    tabId: run.tabId ?? null,
    error: run.error ?? null,
    local: run,
  };
}

export function normalizeOrgScheduleRun(
  automationId: string,
  run: CloudOrgScheduleRun,
): UnifiedAutomationRun {
  return {
    key: `org:${run.id}`,
    runId: run.id,
    automationId,
    source: "organization",
    status: run.state,
    trigger: run.trigger || "schedule",
    scheduledFor: isoFromMillis(run.scheduledFor),
    startedAt: isoFromMillis(run.startedAt),
    endedAt: isoFromMillis(run.finishedAt),
    sessionId: run.sessionId ?? null,
    tabId: run.tabId ?? null,
    error: run.category ?? null,
    organization: run,
  };
}

function runSortTimestamp(run: UnifiedAutomationRun): number | null {
  for (const candidate of [run.startedAt, run.scheduledFor, run.endedAt]) {
    if (!candidate) continue;
    const parsed = Date.parse(candidate);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Orders automation runs newest first: by descending `runNumber` for local runs,
 * otherwise by descending start/schedule timestamp. Keeps relative order on ties.
 */
export function sortAutomationRunsDescending(
  runs: readonly UnifiedAutomationRun[],
): UnifiedAutomationRun[] {
  return [...runs].sort((a, b) => {
    const aNum = a.local?.runNumber;
    const bNum = b.local?.runNumber;
    if (typeof aNum === "number" && typeof bNum === "number" && aNum !== bNum) {
      return bNum - aNum;
    }
    const aTime = runSortTimestamp(a);
    const bTime = runSortTimestamp(b);
    if (aTime !== null && bTime !== null && aTime !== bTime) {
      return bTime - aTime;
    }
    if (aTime !== null && bTime === null) return -1;
    if (aTime === null && bTime !== null) return 1;
    return 0;
  });
}

/** Merges local & organization automations, applies filters, and sorts deterministically by name then key. */
export function mergeAndFilterAutomations(params: {
  local: readonly SanitizedAutomation[];
  organization: readonly CloudOrgSchedule[];
  orgId?: string | null;
  filter?: AutomationFilter;
}): UnifiedAutomation[] {
  const { local, organization, orgId, filter = {} } = params;
  const scope = filter.scope ?? "all";
  const status = filter.status ?? "all";
  const trigger = filter.trigger ?? "all";
  const query = filter.search?.trim().toLowerCase() ?? "";

  const combined: UnifiedAutomation[] = [];
  if (scope !== "organization") {
    for (const item of local) combined.push(normalizeLocalAutomation(item));
  }
  if (scope !== "local" && orgId) {
    for (const item of organization) combined.push(normalizeOrgSchedule(item, orgId));
  }

  return combined
    .filter((item) => {
      if (status === "enabled" && !item.enabled) return false;
      if (status === "paused" && item.enabled) return false;
      if (trigger !== "all" && item.triggerKind !== trigger) return false;
      if (query) {
        const hay = `${item.name} ${item.triggerLabel} ${item.projectName ?? ""} ${item.agent}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface UseAutomationsOptions {
  hostApi?: HostApi | null;
  cloudApi?: CloudApi | null;
  orgId?: string | null;
  includeDuties?: boolean;
  filter?: AutomationFilter;
  /** Optional explicit override for org schedule capability (defaults to `cloudApi.managesOrgSchedules()`). */
  orgSupported?: boolean;
  enabled?: boolean;
  scope?: DeviceScope | null;
}

export interface UseAutomationsResult {
  localSupported: boolean;
  localOffline: boolean;
  orgSupported: boolean;
  canDriveLocal: boolean;
  loading: boolean;
  mutating: boolean;
  localError: string | null;
  orgError: string | null;
  localAutomations: SanitizedAutomation[];
  orgSchedules: CloudOrgSchedule[];
  automations: UnifiedAutomation[];
  residents: ResidentPersonaView[];
  refresh: () => Promise<void>;
  loadRunHistory: (item: UnifiedAutomation, limit?: number) => Promise<UnifiedAutomationRun[]>;
  toggleAutomation: (item: UnifiedAutomation, enabled: boolean) => Promise<RpcMutationResult<UnifiedAutomation>>;
  runAutomationNow: (
    item: UnifiedAutomation,
    idempotencyKey?: string,
  ) => Promise<RpcMutationResult<UnifiedAutomationRun>>;
  deleteAutomation: (item: UnifiedAutomation) => Promise<RpcMutationResult<{ id: string; deleted: true }>>;
  /** Stop one ticket's run of an organization's automation. */
  stopTicketRun: (item: UnifiedAutomation, runId: string) => Promise<RpcMutationResult<UnifiedAutomationRun>>;
  createLocalAutomation: (input: PhoneAutomationInput) => Promise<RpcMutationResult<UnifiedAutomation>>;
  updateLocalAutomation: (id: string, input: PhoneAutomationInput) => Promise<RpcMutationResult<UnifiedAutomation>>;
  createOrgAutomation: (input: CloudOrgScheduleCreateInput) => Promise<RpcMutationResult<UnifiedAutomation>>;
  updateOrgAutomation: (
    scheduleId: string,
    patch: CloudOrgScheduleUpdateInput,
  ) => Promise<RpcMutationResult<UnifiedAutomation>>;
  updateResident: (params: ResidentsUpdateParams) => Promise<RpcMutationResult<ResidentsMutationResult>>;
  setResidentEnabled: (id: string, enabled: boolean) => Promise<RpcMutationResult<ResidentsMutationResult>>;
}

/**
 * Unified Automations & Resident Personas hook.
 * Merges local Phone RPC automations and Cloud REST organization schedules so org automations
 * remain completely usable even when the local Mac is offline or unpaired.
 */
export function useAutomations(options: UseAutomationsOptions): UseAutomationsResult {
  const {
    hostApi = null,
    cloudApi = null,
    orgId = null,
    includeDuties = false,
    filter,
    orgSupported: orgSupportedProp,
    enabled = true,
    scope: scopeProp,
  } = options;

  const [localSupported, setLocalSupported] = useState(false);
  const [localOffline, setLocalOffline] = useState(hostApi === null);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(scopeProp ?? null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [orgError, setOrgError] = useState<string | null>(null);
  const [localAutomations, setLocalAutomations] = useState<SanitizedAutomation[]>([]);
  const [orgSchedules, setOrgSchedules] = useState<CloudOrgSchedule[]>([]);
  const [residents, setResidents] = useState<ResidentPersonaView[]>([]);

  const genRef = useRef(0);

  const effectiveScope = scopeProp !== undefined ? scopeProp : resolvedScope;
  const canDriveLocal = effectiveScope === "driver";
  const orgSupported = Boolean(
    cloudApi && orgId && (orgSupportedProp !== undefined ? orgSupportedProp : cloudApi.managesOrgSchedules()),
  );

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!enabled) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLocalError(null);
    setOrgError(null);

    const localTask = (async () => {
      if (!hostApi) {
        if (gen !== genRef.current) return;
        setLocalSupported(false);
        setLocalOffline(true);
        setLocalAutomations([]);
        setResidents([]);
        return;
      }
      try {
        const [hasCap, detectedScope] = await Promise.all([
          hostApi.hasAutomations(),
          scopeProp !== undefined ? Promise.resolve(scopeProp) : hostApi.deviceScope().catch(() => null),
        ]);
        if (gen !== genRef.current) return;
        setLocalOffline(false);
        setLocalSupported(hasCap);
        if (scopeProp === undefined) setResolvedScope(detectedScope);
        if (!hasCap) {
          setLocalAutomations([]);
          setResidents([]);
          return;
        }
        const [autoRes, residentsRes] = await Promise.all([
          hostApi.automationsList({ includeDuties }),
          hostApi.residentsList(),
        ]);
        if (gen !== genRef.current) return;
        setLocalAutomations(autoRes.automations);
        setResidents(residentsRes.residents);
      } catch (cause) {
        if (gen !== genRef.current) return;
        setLocalOffline(true);
        setLocalSupported(false);
        setLocalError(errorMessage(cause));
      }
    })();

    const orgTask = (async () => {
      if (!cloudApi || !orgId || !orgSupported) {
        if (gen !== genRef.current) return;
        setOrgSchedules([]);
        return;
      }
      try {
        const schedules = await cloudApi.listOrgSchedules(orgId);
        if (gen !== genRef.current) return;
        setOrgSchedules(schedules);
      } catch (cause) {
        if (gen !== genRef.current) return;
        setOrgError(errorMessage(cause));
      }
    })();

    await Promise.all([localTask, orgTask]);
    if (gen === genRef.current) setLoading(false);
  }, [enabled, hostApi, cloudApi, orgId, orgSupported, includeDuties, scopeProp]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!hostApi || !enabled) return;
    return hostApi.onFeaturesChanged(() => { void refresh(); });
  }, [hostApi, enabled, refresh]);

  const loadRunHistory = useCallback(
    async (item: UnifiedAutomation, limit = 50): Promise<UnifiedAutomationRun[]> => {
      if (item.source === "local") {
        if (!hostApi || !localSupported) return [];
        const res = await hostApi.automationsRuns({ id: item.id, limit });
        return sortAutomationRunsDescending(res.runs.map(normalizeLocalAutomationRun));
      }
      if (!cloudApi || !item.orgId || !orgSupported) return [];
      const runs = await cloudApi.listOrgScheduleRuns(item.orgId, item.id);
      const normalized = runs.map((run) => normalizeOrgScheduleRun(item.id, run));
      return startedByTickets(item.organization)
        ? normalized
        : sortAutomationRunsDescending(normalized);
    },
    [hostApi, localSupported, cloudApi, orgSupported],
  );

  const toggleAutomation = useCallback(
    async (item: UnifiedAutomation, nextEnabled: boolean): Promise<RpcMutationResult<UnifiedAutomation>> => {
      if (item.source === "local") {
        if (!hostApi || !localSupported) {
          return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
        }
        if (!canDriveLocal) {
          return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
        }
        setMutating(true);
        try {
          const res = await hostApi.automationsSetEnabled({ id: item.id, enabled: nextEnabled });
          if (!res.ok) return res;
          setLocalAutomations((prev) =>
            prev.map((entry) => (entry.id === res.value.automation.id ? res.value.automation : entry)),
          );
          return { ok: true, value: normalizeLocalAutomation(res.value.automation) };
        } catch (cause) {
          return { ok: false, message: errorMessage(cause) };
        } finally {
          setMutating(false);
        }
      }

      const targetOrgId = item.orgId ?? orgId;
      if (!cloudApi || !targetOrgId || !orgSupported) {
        return { ok: false, message: ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      setMutating(true);
      try {
        const updated = await cloudApi.setOrgScheduleEnabled(targetOrgId, item.id, nextEnabled);
        setOrgSchedules((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
        return { ok: true, value: normalizeOrgSchedule(updated, targetOrgId) };
      } catch (cause) {
        return { ok: false, message: (cause instanceof CloudApiError ? repositoryRefusal(cause.code) : null) ?? errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal, cloudApi, orgId, orgSupported],
  );

  const runAutomationNow = useCallback(
    async (
      item: UnifiedAutomation,
      idempotencyKey?: string,
    ): Promise<RpcMutationResult<UnifiedAutomationRun>> => {
      if (item.source === "local") {
        if (!hostApi || !localSupported) {
          return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
        }
        if (!canDriveLocal) {
          return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
        }
        setMutating(true);
        try {
          const res = await hostApi.automationsRunNow({ id: item.id });
          if (!res.ok) return res;
          return { ok: true, value: normalizeLocalAutomationRun(res.value.run) };
        } catch (cause) {
          return { ok: false, message: errorMessage(cause) };
        } finally {
          setMutating(false);
        }
      }

      const targetOrgId = item.orgId ?? orgId;
      if (!cloudApi || !targetOrgId || !orgSupported) {
        return { ok: false, message: ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      setMutating(true);
      try {
        const key = idempotencyKey ?? Crypto.randomUUID();
        const res = await cloudApi.runOrgScheduleNow(targetOrgId, item.id, key);
        setOrgSchedules((prev) =>
          prev.map((entry) => (entry.id === item.id ? { ...entry, lastRun: res.run } : entry)),
        );
        return { ok: true, value: normalizeOrgScheduleRun(item.id, res.run) };
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal, cloudApi, orgId, orgSupported],
  );

  const stopTicketRun = useCallback(
    async (item: UnifiedAutomation, runId: string): Promise<RpcMutationResult<UnifiedAutomationRun>> => {
      const targetOrgId = item.orgId ?? orgId;
      if (item.source !== "organization" || !cloudApi || !targetOrgId || !orgSupported) {
        return { ok: false, message: ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      setMutating(true);
      try {
        return { ok: true, value: normalizeOrgScheduleRun(item.id, await cloudApi.stopOrgScheduleRun(targetOrgId, item.id, runId)) };
      } catch (cause) {
        return { ok: false, message: stopFailureText(cause) };
      } finally {
        setMutating(false);
      }
    },
    [cloudApi, orgId, orgSupported],
  );

  const deleteAutomation = useCallback(
    async (item: UnifiedAutomation): Promise<RpcMutationResult<{ id: string; deleted: true }>> => {
      if (item.source === "local") {
        if (!hostApi || !localSupported) {
          return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
        }
        if (!canDriveLocal) {
          return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
        }
        setMutating(true);
        try {
          const res = await hostApi.automationsDelete({ id: item.id });
          if (!res.ok) return res;
          setLocalAutomations((prev) => prev.filter((entry) => entry.id !== item.id));
          return res;
        } catch (cause) {
          return { ok: false, message: errorMessage(cause) };
        } finally {
          setMutating(false);
        }
      }

      const targetOrgId = item.orgId ?? orgId;
      if (!cloudApi || !targetOrgId || !orgSupported) {
        return { ok: false, message: ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      setMutating(true);
      try {
        await cloudApi.deleteOrgSchedule(targetOrgId, item.id);
        setOrgSchedules((prev) => prev.filter((entry) => entry.id !== item.id));
        return { ok: true, value: { id: item.id, deleted: true } };
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal, cloudApi, orgId, orgSupported],
  );

  const createLocalAutomation = useCallback(
    async (input: PhoneAutomationInput): Promise<RpcMutationResult<UnifiedAutomation>> => {
      if (!hostApi || !localSupported) {
        return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDriveLocal) {
        return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      try {
        const res = await hostApi.automationsCreate({ input });
        if (!res.ok) return res;
        setLocalAutomations((prev) => [...prev, res.value.automation]);
        return { ok: true, value: normalizeLocalAutomation(res.value.automation) };
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal],
  );

  const updateLocalAutomation = useCallback(
    async (id: string, input: PhoneAutomationInput): Promise<RpcMutationResult<UnifiedAutomation>> => {
      if (!hostApi || !localSupported) {
        return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDriveLocal) {
        return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      try {
        const res = await hostApi.automationsUpdate({ id, input });
        if (!res.ok) return res;
        setLocalAutomations((prev) =>
          prev.map((entry) => (entry.id === res.value.automation.id ? res.value.automation : entry)),
        );
        return { ok: true, value: normalizeLocalAutomation(res.value.automation) };
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal],
  );

  const createOrgAutomation = useCallback(
    async (input: CloudOrgScheduleCreateInput): Promise<RpcMutationResult<UnifiedAutomation>> => {
      if (!cloudApi || !orgId || !orgSupported) {
        return { ok: false, message: ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      setMutating(true);
      try {
        const created = await cloudApi.createOrgSchedule(orgId, input);
        setOrgSchedules((prev) => [...prev, created]);
        return { ok: true, value: normalizeOrgSchedule(created, orgId) };
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [cloudApi, orgId, orgSupported],
  );

  const updateOrgAutomation = useCallback(
    async (
      scheduleId: string,
      patch: CloudOrgScheduleUpdateInput,
    ): Promise<RpcMutationResult<UnifiedAutomation>> => {
      if (!cloudApi || !orgId || !orgSupported) {
        return { ok: false, message: ORG_AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      setMutating(true);
      try {
        const updated = await cloudApi.updateOrgSchedule(orgId, scheduleId, patch);
        setOrgSchedules((prev) => prev.map((entry) => (entry.id === updated.id ? updated : entry)));
        return { ok: true, value: normalizeOrgSchedule(updated, orgId) };
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [cloudApi, orgId, orgSupported],
  );

  const updateResident = useCallback(
    async (params: ResidentsUpdateParams): Promise<RpcMutationResult<ResidentsMutationResult>> => {
      if (!hostApi || !localSupported) {
        return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDriveLocal) {
        return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      try {
        const res = await hostApi.residentsUpdate(params);
        if (res.ok) {
          setResidents((prev) =>
            prev.map((entry) => (entry.id === res.value.resident.id ? res.value.resident : entry)),
          );
        }
        return res;
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal],
  );

  const setResidentEnabled = useCallback(
    async (id: string, nextEnabled: boolean): Promise<RpcMutationResult<ResidentsMutationResult>> => {
      if (!hostApi || !localSupported) {
        return { ok: false, message: AUTOMATIONS_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDriveLocal) {
        return { ok: false, message: AUTOMATIONS_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      try {
        const res = await hostApi.residentsSetEnabled({ id, enabled: nextEnabled });
        if (res.ok) {
          setResidents((prev) =>
            prev.map((entry) => (entry.id === res.value.resident.id ? res.value.resident : entry)),
          );
        }
        return res;
      } catch (cause) {
        return { ok: false, message: errorMessage(cause) };
      } finally {
        setMutating(false);
      }
    },
    [hostApi, localSupported, canDriveLocal],
  );

  const automations = useMemo(
    () =>
      mergeAndFilterAutomations({
        local: localAutomations,
        organization: orgSchedules,
        orgId,
        filter,
      }),
    [localAutomations, orgSchedules, orgId, filter],
  );

  return {
    localSupported,
    localOffline,
    orgSupported,
    canDriveLocal,
    loading,
    mutating,
    localError,
    orgError,
    localAutomations,
    orgSchedules,
    automations,
    residents,
    refresh,
    loadRunHistory,
    toggleAutomation,
    runAutomationNow,
    deleteAutomation,
    stopTicketRun,
    createLocalAutomation,
    updateLocalAutomation,
    createOrgAutomation,
    updateOrgAutomation,
    updateResident,
    setResidentEnabled,
  };
}
