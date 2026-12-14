/**
 * PRO-638: Non-UI data hooks and pure helpers for Full Bots Authoring & Management.
 *
 * Strictly gated on `sync.capabilities.botsManage === 1` and Driver scope for mutations.
 * Supports optimistic conflict detection (`code === "conflict"`) for Role, Memory, and Team Brief editors,
 * Duties CRUD + upcoming schedule timeline, Backlog item actions, Handoffs, Spend, Chat Apps, and Quiet Hours.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dutyWhen, type BotDuty } from "./bots";
import type {
  Bot,
  BotQuietHours,
  BotRoleTemplate,
  BotSuggestion,
  BotsBriefResult,
  BotsChatAppUpdateParams,
  BotsChatAppsResult,
  BotsCreateParams,
  BotsCreateResult,
  BotsDeleteResult,
  BotsDutyDeleteResult,
  BotsDutyMutationResult,
  BotsDutyRunNowResult,
  BotsHandoffActionParams,
  BotsHandoffActionResult,
  BotsHandoffsResult,
  BotsItemDeliveryResult,
  BotsItemStopResult,
  BotsMemoryResult,
  BotsMoveResult,
  BotsQuietHoursResult,
  BotsResumeAllResult,
  BotsSpendResult,
  BotsSuggestionsResult,
  BotsUpdateResult,
  BotsWriteMemoryParams,
  BotsWriteMemoryResult,
  BotsWriteRoleResult,
  DeviceScope,
  HostApi,
  PhoneDutyInput,
  RpcMutationResult,
  SanitizedDuty,
} from "./host-api";

export const BOTS_MANAGE_UNAVAILABLE_MESSAGE =
  "Update TerminalX on this computer and turn on Bots to manage bots from your phone.";
export const BOTS_MANAGE_FORBIDDEN_MESSAGE =
  "This paired device is view-only and cannot create, edit, or run bot actions.";
export const BOTS_CONFLICT_MESSAGE =
  "This document changed on your computer since you opened it. Reload the latest version before saving.";

const QUIET_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether a mutation refusal indicates an optimistic concurrency conflict (`expectedHash`/`expectedMtimeMs`/`ifModified`). */
export function isOptimisticConflict<T>(result: RpcMutationResult<T>): boolean {
  return !result.ok && result.code === "conflict";
}

/** Validates local wall-time `HH:MM` quiet hours (returns an error message or `null` when valid). */
export function validateQuietHours(quietHours: BotQuietHours | null): string | null {
  if (quietHours === null) return null;
  const from = quietHours.from.trim();
  const to = quietHours.to.trim();
  if (!QUIET_TIME_RE.test(from) || !QUIET_TIME_RE.test(to)) {
    return "Enter quiet hours in 24-hour HH:MM format (e.g. 22:00 to 07:00).";
  }
  if (from === to) {
    return "Quiet hours start and end times must be different.";
  }
  return null;
}

/** Formats USD spend cleanly for mobile cards. */
export function formatSpendUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export interface UpcomingDutyEntry {
  dutyId: string;
  name: string;
  botId: string | null;
  nextRunAt: string;
  nextRunMs: number;
  inMs: number;
  isOverdue: boolean;
  scheduleSummary: string;
  lastOutcome: string | null;
}

/**
 * Builds a chronologically sorted upcoming duties schedule timeline from `BotDuty` or `SanitizedDuty` entries.
 * Disabled duties and entries with unparseable `nextRunAt` timestamps are excluded.
 */
export function buildUpcomingDutiesTimeline(
  duties: readonly (BotDuty | SanitizedDuty)[],
  nowMs = Date.now(),
  limit = 50,
): UpcomingDutyEntry[] {
  const entries: UpcomingDutyEntry[] = [];
  for (const duty of duties) {
    if (!duty.enabled) continue;
    const nextRunMs = Date.parse(duty.nextRunAt);
    if (!Number.isFinite(nextRunMs)) continue;
    const hasEvents = "events" in duty
      ? Boolean(duty.events)
      : Boolean(duty.eventTrigger || duty.issueTrigger);
    const botDutyLike: BotDuty = {
      id: duty.id,
      name: duty.name,
      enabled: duty.enabled,
      schedule: duty.schedule,
      events: hasEvents,
      nextRunAt: duty.nextRunAt,
      lastRunAt: duty.lastRunAt,
      lastOutcome: duty.lastOutcome,
    };
    entries.push({
      dutyId: duty.id,
      name: duty.name,
      botId: "bot" in duty ? duty.bot?.id ?? null : null,
      nextRunAt: duty.nextRunAt,
      nextRunMs,
      inMs: nextRunMs - nowMs,
      isOverdue: nextRunMs <= nowMs,
      scheduleSummary: dutyWhen(botDutyLike),
      lastOutcome: duty.lastOutcome ?? null,
    });
  }
  entries.sort((a, b) => a.nextRunMs - b.nextRunMs || a.name.localeCompare(b.name));
  return entries.slice(0, Math.max(0, limit));
}

/** Counts pending/undelivered handoff traffic for badge display. */
export function countPendingHandoffs(result: BotsHandoffsResult | null): {
  openHandoffs: number;
  waitingMessages: number;
  undelivered: number;
} {
  if (!result) return { openHandoffs: 0, waitingMessages: 0, undelivered: 0 };
  const closed = new Set(["answered", "failed", "stopped"]);
  const openHandoffs = result.handoffs.filter((h) => !closed.has(h.state)).length;
  return {
    openHandoffs,
    waitingMessages: result.waitingMessages,
    undelivered: result.undelivered.length,
  };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface UseBotsFleetManageOptions {
  api: HostApi | null;
  enabled?: boolean;
  scope?: DeviceScope | null;
}

export interface UseBotsFleetManageResult {
  supported: boolean;
  canDrive: boolean;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  templates: BotRoleTemplate[];
  brief: BotsBriefResult | null;
  briefConflict: boolean;
  handoffs: BotsHandoffsResult | null;
  spend: BotsSpendResult | null;
  refresh: () => Promise<void>;
  clearBriefConflict: () => void;
  createBot: (params: BotsCreateParams) => Promise<RpcMutationResult<BotsCreateResult>>;
  updateBot: (id: string, patch: BotsUpdateParamsPatch) => Promise<RpcMutationResult<BotsUpdateResult>>;
  deleteBot: (id: string) => Promise<RpcMutationResult<BotsDeleteResult>>;
  moveBot: (id: string, destination: string) => Promise<RpcMutationResult<BotsMoveResult>>;
  resumeAll: () => Promise<RpcMutationResult<BotsResumeAllResult>>;
  writeBrief: (
    text: string,
    options?: { expectedHash?: string; expectedMtimeMs?: number; force?: boolean },
  ) => Promise<RpcMutationResult<BotsBriefResult>>;
  handoffAction: (params: BotsHandoffActionParams) => Promise<RpcMutationResult<BotsHandoffActionResult>>;
}

type BotsUpdateParamsPatch = Parameters<HostApi["botsUpdate"]>[0]["patch"];

/** Fleet-level bots authoring & management hook (templates, hire/edit/move/delete, resumeAll, team brief, fleet handoffs & spend). */
export function useBotsFleetManage(options: UseBotsFleetManageOptions): UseBotsFleetManageResult {
  const { api, enabled = true, scope: scopeProp } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(scopeProp ?? null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [templates, setTemplates] = useState<BotRoleTemplate[]>([]);
  const [brief, setBrief] = useState<BotsBriefResult | null>(null);
  const [briefConflict, setBriefConflict] = useState(false);
  const [handoffs, setHandoffs] = useState<BotsHandoffsResult | null>(null);
  const [spend, setSpend] = useState<BotsSpendResult | null>(null);

  const briefRef = useRef<BotsBriefResult | null>(null);
  briefRef.current = brief;
  const genRef = useRef(0);

  const effectiveScope = scopeProp !== undefined ? scopeProp : resolvedScope;
  const canDrive = effectiveScope === "driver";

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!api || !enabled) {
      setSupported(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [hasCap, detectedScope] = await Promise.all([
        api.hasBotsManage(),
        scopeProp !== undefined ? Promise.resolve(scopeProp) : api.deviceScope().catch(() => null),
      ]);
      if (gen !== genRef.current) return;
      setSupported(hasCap);
      if (scopeProp === undefined) setResolvedScope(detectedScope);
      if (!hasCap) {
        setTemplates([]);
        setBrief(null);
        setHandoffs(null);
        setSpend(null);
        return;
      }
      const [tplRes, briefRes, handoffsRes, spendRes] = await Promise.all([
        api.botsTemplates(),
        api.botsBrief(),
        api.botsHandoffs(),
        api.botsSpend(),
      ]);
      if (gen !== genRef.current) return;
      setTemplates(tplRes.templates);
      setBrief(briefRes);
      setBriefConflict(false);
      setHandoffs(handoffsRes);
      setSpend(spendRes);
    } catch (cause) {
      if (gen !== genRef.current) return;
      setError(errorMessage(cause));
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [api, enabled, scopeProp]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!api || !enabled) return;
    const unsubBots = api.onBotsChanged(() => { void refresh(); });
    const unsubFeatures = api.onFeaturesChanged(() => { void refresh(); });
    return () => {
      unsubBots();
      unsubFeatures();
    };
  }, [api, enabled, refresh]);

  const guardMutation = useCallback(
    async <T,>(run: (host: HostApi) => Promise<RpcMutationResult<T>>): Promise<RpcMutationResult<T>> => {
      if (!api || !supported) {
        return { ok: false, message: BOTS_MANAGE_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        return { ok: false, message: BOTS_MANAGE_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      setError(null);
      try {
        return await run(api);
      } catch (cause) {
        const message = errorMessage(cause);
        setError(message);
        return { ok: false, message };
      } finally {
        setMutating(false);
      }
    },
    [api, supported, canDrive],
  );

  const createBot = useCallback(
    (params: BotsCreateParams) => guardMutation((host) => host.botsCreate(params)),
    [guardMutation],
  );

  const updateBot = useCallback(
    (id: string, patch: BotsUpdateParamsPatch) => guardMutation((host) => host.botsUpdate({ id, patch })),
    [guardMutation],
  );

  const deleteBot = useCallback(
    (id: string) => guardMutation((host) => host.botsDelete({ id })),
    [guardMutation],
  );

  const moveBot = useCallback(
    (id: string, destination: string) => guardMutation((host) => host.botsMove({ id, destination })),
    [guardMutation],
  );

  const resumeAll = useCallback(
    () => guardMutation((host) => host.botsResumeAll()),
    [guardMutation],
  );

  const writeBrief = useCallback(
    async (
      text: string,
      opts: { expectedHash?: string; expectedMtimeMs?: number; force?: boolean } = {},
    ): Promise<RpcMutationResult<BotsBriefResult>> => {
      const current = briefRef.current;
      const expectedHash = opts.force ? undefined : (opts.expectedHash ?? current?.hash);
      const expectedMtimeMs = opts.force
        ? undefined
        : (opts.expectedMtimeMs ?? (current?.mtimeMs ?? undefined));
      const res = await guardMutation((host) =>
        host.botsWriteBrief({ text, expectedHash, expectedMtimeMs }),
      );
      if (res.ok) {
        setBrief(res.value);
        setBriefConflict(false);
      } else if (isOptimisticConflict(res)) {
        setBriefConflict(true);
      }
      return res;
    },
    [guardMutation],
  );

  const handoffAction = useCallback(
    async (params: BotsHandoffActionParams): Promise<RpcMutationResult<BotsHandoffActionResult>> => {
      const res = await guardMutation((host) => host.botsHandoffAction(params));
      if (res.ok) void refresh();
      return res;
    },
    [guardMutation, refresh],
  );

  const clearBriefConflict = useCallback(() => setBriefConflict(false), []);

  return {
    supported,
    canDrive,
    loading,
    mutating,
    error,
    templates,
    brief,
    briefConflict,
    handoffs,
    spend,
    refresh,
    clearBriefConflict,
    createBot,
    updateBot,
    deleteBot,
    moveBot,
    resumeAll,
    writeBrief,
    handoffAction,
  };
}

export interface UseBotManageDetailOptions {
  api: HostApi | null;
  botId: string | null;
  duties?: readonly (BotDuty | SanitizedDuty)[];
  enabled?: boolean;
  scope?: DeviceScope | null;
}

export interface UseBotManageDetailResult {
  supported: boolean;
  canDrive: boolean;
  loading: boolean;
  mutating: boolean;
  error: string | null;
  suggestions: BotSuggestion[];
  suggestionsResult: BotsSuggestionsResult | null;
  memory: BotsMemoryResult | null;
  roleConflict: boolean;
  memoryConflict: boolean;
  handoffs: BotsHandoffsResult | null;
  spend: BotsSpendResult | null;
  chatApps: BotsChatAppsResult | null;
  quietHours: BotQuietHours | null;
  upcomingDuties: UpcomingDutyEntry[];
  refresh: () => Promise<void>;
  clearRoleConflict: () => void;
  clearMemoryConflict: () => void;
  writeRole: (
    text: string,
    options?: { expectedHash?: string; expectedMtimeMs?: number; force?: boolean },
  ) => Promise<RpcMutationResult<BotsWriteRoleResult>>;
  writeMemory: (
    params: Omit<BotsWriteMemoryParams, "id"> & { force?: boolean },
  ) => Promise<RpcMutationResult<BotsWriteMemoryResult>>;
  dutyCreate: (input: PhoneDutyInput) => Promise<RpcMutationResult<BotsDutyMutationResult>>;
  dutyUpdate: (dutyId: string, input: PhoneDutyInput) => Promise<RpcMutationResult<BotsDutyMutationResult>>;
  dutyDelete: (dutyId: string) => Promise<RpcMutationResult<BotsDutyDeleteResult>>;
  dutyToggle: (dutyId: string, enabled: boolean) => Promise<RpcMutationResult<BotsDutyMutationResult>>;
  dutyRunNow: (dutyId: string) => Promise<RpcMutationResult<BotsDutyRunNowResult>>;
  itemGive: (title: string, options?: { summary?: string; start?: boolean }) => Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  itemComment: (number: number, text: string) => Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  itemStop: (number: number) => Promise<RpcMutationResult<BotsItemStopResult>>;
  itemResend: (number: number) => Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  itemReopen: (number: number) => Promise<RpcMutationResult<BotsItemDeliveryResult>>;
  handoffAction: (params: BotsHandoffActionParams) => Promise<RpcMutationResult<BotsHandoffActionResult>>;
  chatAppUpdate: (params: BotsChatAppUpdateParams) => Promise<RpcMutationResult<BotsChatAppsResult>>;
  setQuietHours: (quietHours: BotQuietHours | null) => Promise<RpcMutationResult<BotsQuietHoursResult>>;
}

/** Per-bot authoring & management hook (Role/Memory editors, Duties CRUD, Items, Handoffs, Spend, Chat Apps, Quiet Hours). */
export function useBotManageDetail(options: UseBotManageDetailOptions): UseBotManageDetailResult {
  const { api, botId, duties = [], enabled = true, scope: scopeProp } = options;
  const [supported, setSupported] = useState(false);
  const [resolvedScope, setResolvedScope] = useState<DeviceScope | null>(scopeProp ?? null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestionsResult, setSuggestionsResult] = useState<BotsSuggestionsResult | null>(null);
  const [memory, setMemory] = useState<BotsMemoryResult | null>(null);
  const [roleConflict, setRoleConflict] = useState(false);
  const [memoryConflict, setMemoryConflict] = useState(false);
  const [handoffs, setHandoffs] = useState<BotsHandoffsResult | null>(null);
  const [spend, setSpend] = useState<BotsSpendResult | null>(null);
  const [chatApps, setChatApps] = useState<BotsChatAppsResult | null>(null);
  const [quietHours, setQuietHoursState] = useState<BotQuietHours | null>(null);

  const memoryRef = useRef<BotsMemoryResult | null>(null);
  memoryRef.current = memory;
  const genRef = useRef(0);

  const effectiveScope = scopeProp !== undefined ? scopeProp : resolvedScope;
  const canDrive = effectiveScope === "driver";

  const refresh = useCallback(async () => {
    const gen = ++genRef.current;
    if (!api || !botId || !enabled) {
      setSupported(false);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [hasCap, detectedScope] = await Promise.all([
        api.hasBotsManage(),
        scopeProp !== undefined ? Promise.resolve(scopeProp) : api.deviceScope().catch(() => null),
      ]);
      if (gen !== genRef.current) return;
      setSupported(hasCap);
      if (scopeProp === undefined) setResolvedScope(detectedScope);
      if (!hasCap) {
        setSuggestionsResult(null);
        setMemory(null);
        setHandoffs(null);
        setSpend(null);
        setChatApps(null);
        setQuietHoursState(null);
        return;
      }
      const [sugRes, memRes, handoffsRes, spendRes, chatRes, qhRes] = await Promise.all([
        api.botsSuggestions({ id: botId }),
        api.botsMemory({ id: botId }),
        api.botsHandoffs({ id: botId }),
        api.botsSpend({ id: botId }),
        api.botsChatApps({ id: botId }),
        api.botsQuietHours({ id: botId }),
      ]);
      if (gen !== genRef.current) return;
      setSuggestionsResult(sugRes);
      setMemory(memRes);
      setRoleConflict(false);
      setMemoryConflict(false);
      setHandoffs(handoffsRes);
      setSpend(spendRes);
      setChatApps(chatRes);
      setQuietHoursState(qhRes.quietHours);
    } catch (cause) {
      if (gen !== genRef.current) return;
      setError(errorMessage(cause));
    } finally {
      if (gen === genRef.current) setLoading(false);
    }
  }, [api, botId, enabled, scopeProp]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!api || !botId || !enabled) return;
    const unsubBots = api.onBotsChanged(() => { void refresh(); });
    const unsubFeatures = api.onFeaturesChanged(() => { void refresh(); });
    return () => {
      unsubBots();
      unsubFeatures();
    };
  }, [api, botId, enabled, refresh]);

  const guardMutation = useCallback(
    async <T,>(run: (host: HostApi, id: string) => Promise<RpcMutationResult<T>>): Promise<RpcMutationResult<T>> => {
      if (!api || !botId || !supported) {
        return { ok: false, message: BOTS_MANAGE_UNAVAILABLE_MESSAGE, code: "unsupported" };
      }
      if (!canDrive) {
        return { ok: false, message: BOTS_MANAGE_FORBIDDEN_MESSAGE, code: "forbidden" };
      }
      setMutating(true);
      setError(null);
      try {
        return await run(api, botId);
      } catch (cause) {
        const message = errorMessage(cause);
        setError(message);
        return { ok: false, message };
      } finally {
        setMutating(false);
      }
    },
    [api, botId, supported, canDrive],
  );

  const writeRole = useCallback(
    async (
      text: string,
      opts: { expectedHash?: string; expectedMtimeMs?: number; force?: boolean } = {},
    ): Promise<RpcMutationResult<BotsWriteRoleResult>> => {
      const currentRole = memoryRef.current?.role;
      const expectedHash = opts.force ? undefined : (opts.expectedHash ?? currentRole?.hash);
      const expectedMtimeMs = opts.force
        ? undefined
        : (opts.expectedMtimeMs ?? (currentRole?.mtimeMs ?? undefined));
      const res = await guardMutation((host, id) =>
        host.botsWriteRole({ id, text, expectedHash, expectedMtimeMs }),
      );
      if (res.ok) {
        setRoleConflict(false);
        setMemory((prev) =>
          prev
            ? {
                ...prev,
                role: {
                  ...prev.role,
                  text,
                  hash: res.value.hash,
                  mtimeMs: res.value.mtimeMs,
                },
              }
            : prev,
        );
      } else if (isOptimisticConflict(res)) {
        setRoleConflict(true);
      }
      return res;
    },
    [guardMutation],
  );

  const writeMemory = useCallback(
    async (
      params: Omit<BotsWriteMemoryParams, "id"> & { force?: boolean },
    ): Promise<RpcMutationResult<BotsWriteMemoryResult>> => {
      const { force, ...rest } = params;
      const targetPlaceKey = rest.place ?? memoryRef.current?.memory.workingPlace;
      const matchedPlace = memoryRef.current?.memory.places.find((p) => p.key === targetPlaceKey);
      const expectedHash = force ? undefined : (rest.expectedHash ?? matchedPlace?.hash);
      const expectedMtimeMs = force
        ? undefined
        : (rest.expectedMtimeMs ?? (matchedPlace?.mtimeMs ?? undefined));
      const res = await guardMutation((host, id) =>
        host.botsWriteMemory({ ...rest, id, expectedHash, expectedMtimeMs }),
      );
      if (res.ok) {
        setMemoryConflict(false);
        setMemory((prev) =>
          prev
            ? {
                ...prev,
                changes: res.value.changes,
                memory: {
                  ...prev.memory,
                  places: prev.memory.places.map((p) =>
                    p.key === res.value.place
                      ? {
                          ...p,
                          text: res.value.text,
                          hash: res.value.hash,
                          mtimeMs: res.value.mtimeMs,
                          lines: res.value.text.length ? res.value.text.split("\n") : [],
                        }
                      : p,
                  ),
                },
              }
            : prev,
        );
      } else if (isOptimisticConflict(res)) {
        setMemoryConflict(true);
      }
      return res;
    },
    [guardMutation],
  );

  const dutyCreate = useCallback(
    (input: PhoneDutyInput) => guardMutation((host, id) => host.botsDutyCreate({ id, input })),
    [guardMutation],
  );

  const dutyUpdate = useCallback(
    (dutyId: string, input: PhoneDutyInput) =>
      guardMutation((host, id) => host.botsDutyUpdate({ id, dutyId, input })),
    [guardMutation],
  );

  const dutyDelete = useCallback(
    (dutyId: string) => guardMutation((host, id) => host.botsDutyDelete({ id, dutyId })),
    [guardMutation],
  );

  const dutyToggle = useCallback(
    (dutyId: string, nextEnabled: boolean) =>
      guardMutation((host, id) => host.botsDutyToggle({ id, dutyId, enabled: nextEnabled })),
    [guardMutation],
  );

  const dutyRunNow = useCallback(
    (dutyId: string) => guardMutation((host, id) => host.botsDutyRunNow({ id, dutyId })),
    [guardMutation],
  );

  const itemGive = useCallback(
    (title: string, opts: { summary?: string; start?: boolean } = {}) =>
      guardMutation((host, id) =>
        host.botsItemGive({ id, title, summary: opts.summary, start: opts.start }),
      ),
    [guardMutation],
  );

  const itemComment = useCallback(
    (number: number, text: string) =>
      guardMutation((host, id) => host.botsItemComment({ id, number, text })),
    [guardMutation],
  );

  const itemStop = useCallback(
    (number: number) => guardMutation((host, id) => host.botsItemStop({ id, number })),
    [guardMutation],
  );

  const itemResend = useCallback(
    (number: number) => guardMutation((host, id) => host.botsItemResend({ id, number })),
    [guardMutation],
  );

  const itemReopen = useCallback(
    (number: number) => guardMutation((host, id) => host.botsItemReopen({ id, number })),
    [guardMutation],
  );

  const handoffAction = useCallback(
    async (params: BotsHandoffActionParams): Promise<RpcMutationResult<BotsHandoffActionResult>> => {
      const res = await guardMutation((host) => host.botsHandoffAction(params));
      if (res.ok) void refresh();
      return res;
    },
    [guardMutation, refresh],
  );

  const chatAppUpdate = useCallback(
    async (params: BotsChatAppUpdateParams): Promise<RpcMutationResult<BotsChatAppsResult>> => {
      const res = await guardMutation((host) => host.botsChatAppUpdate(params));
      if (res.ok) setChatApps(res.value);
      return res;
    },
    [guardMutation],
  );

  const setQuietHours = useCallback(
    async (next: BotQuietHours | null): Promise<RpcMutationResult<BotsQuietHoursResult>> => {
      const validationError = validateQuietHours(next);
      if (validationError) {
        return { ok: false, message: validationError, code: "invalid_params" };
      }
      const res = await guardMutation((host, id) => host.botsSetQuietHours({ id, quietHours: next }));
      if (res.ok) setQuietHoursState(res.value.quietHours);
      return res;
    },
    [guardMutation],
  );

  const upcomingDuties = useMemo(() => buildUpcomingDutiesTimeline(duties), [duties]);
  const clearRoleConflict = useCallback(() => setRoleConflict(false), []);
  const clearMemoryConflict = useCallback(() => setMemoryConflict(false), []);

  return {
    supported,
    canDrive,
    loading,
    mutating,
    error,
    suggestions: suggestionsResult?.suggestions ?? [],
    suggestionsResult,
    memory,
    roleConflict,
    memoryConflict,
    handoffs,
    spend,
    chatApps,
    quietHours,
    upcomingDuties,
    refresh,
    clearRoleConflict,
    clearMemoryConflict,
    writeRole,
    writeMemory,
    dutyCreate,
    dutyUpdate,
    dutyDelete,
    dutyToggle,
    dutyRunNow,
    itemGive,
    itemComment,
    itemStop,
    itemResend,
    itemReopen,
    handoffAction,
    chatAppUpdate,
    setQuietHours,
  };
}

export type { Bot };
