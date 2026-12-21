/**
 * Provider-agnostic model favorites and 5-slot keyboard loadouts (`1..5`) (PRO-611).
 *
 * 5-slot keyboard loadout ergonomics inspired by Orca's unified model preferences (MIT License).
 *
 * Each loadout slot stores `{ provider, model, effort, label }` and is persisted cleanly
 * in `localStorage` (with an automatic in-memory fallback), independent of any specific
 * agent provider so users can mix Claude, Codex, OpenCode, Cursor, Gemini, Ollama, etc.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import { EFFORT_LABEL, prettyModelId } from "@/lib/models";

export const MODEL_LOADOUTS_STORAGE_KEY = "terminalx:model-loadouts:v1";
export const LOADOUT_SLOT_COUNT = 5;
export const LOADOUT_SLOT_INDICES = [1, 2, 3, 4, 5] as const;

export type LoadoutSlotIndex = (typeof LOADOUT_SLOT_INDICES)[number];

export type SidekickRouteProvider = "native" | "ollama" | "openrouter";

export interface SidekickPairingMetadata {
  provider: string;
  model: string;
  effort?: string | null;
  label?: string;
  routeProvider?: SidekickRouteProvider;
  baseUrl?: string | null;
}

export interface ModelLoadoutSlot {
  provider: string;
  model: string;
  effort: string | null;
  label: string;
  /** Optional Sidekick sub-model paired with this Lead slot for dual-model delegation. */
  sidekick?: SidekickPairingMetadata | null;
}

export type DelegationTaskKind =
  | "repoSearch"
  | "logAnalysis"
  | "testRun"
  | "diffSummary"
  | "architectureOrEdit";

export type DelegationRoute = "lead" | "sidekick";

export interface ModelRoleConfig {
  harness: string;
  model: string;
  effort?: string | null;
  routeProvider?: SidekickRouteProvider | null;
  baseUrl?: string | null;
}

export interface SidekickRoutingRules {
  delegateRepoSearch: boolean;
  delegateLogParsing: boolean;
  delegateTestLoops: boolean;
  delegateDiffSummaries: boolean;
  maxSummaryChars: number;
  maxSidekickTurns: number;
  readOnlySidekick: boolean;
}

export interface DualModelLoadoutProfile {
  id: string;
  name: string;
  description?: string;
  lead: ModelRoleConfig;
  sidekick: ModelRoleConfig;
  rules: SidekickRoutingRules;
}

export interface DualModelLoadoutSettings {
  enabled: boolean;
  activeProfileId?: string | null;
  rules: SidekickRoutingRules;
  profiles: DualModelLoadoutProfile[];
}

export interface DelegationDecision {
  route: DelegationRoute;
  requestedTaskKind: DelegationTaskKind;
  effectiveTaskKind: DelegationTaskKind;
  reason: string;
  confidence: number;
  readOnlyEnforced: boolean;
  maxSummaryChars: number;
  maxSidekickTurns: number;
}

export interface SidekickExecutionPlan {
  decision: DelegationDecision;
  profileId: string;
  profileName: string;
  lead: ModelRoleConfig;
  sidekick: ModelRoleConfig;
  workspaceDir?: string | null;
  systemFraming: string;
  promptEnvelope: string;
  maxSummaryChars: number;
  maxSidekickTurns: number;
  readOnlyEnforced: boolean;
}

export interface SidekickSavingsSnapshot {
  delegatedTurns: number;
  leadTurns: number;
  rawInputBytesOffloaded: number;
  compactSummaryBytesReturned: number;
  estimatedLeadTokensSaved: number;
  compressionRatio: number;
}

export interface CompactedSidekickOutput {
  summary: string;
  truncated: boolean;
  rawBytes: number;
  summaryBytes: number;
  preservedCitations: number;
  preservedErrorLines: number;
  estimatedLeadTokensSaved: number;
}

export interface SidekickDelegationFinding {
  location: string;
  detail: string;
}

export interface SidekickDelegationCompletedEvent {
  tabId: string;
  profileId: string;
  profileName: string;
  taskKind: DelegationTaskKind;
  sidekickHarness: string;
  sidekickModel: string;
  sidekickRouteProvider?: SidekickRouteProvider | null;
  turnNumber: number;
  readOnlyEnforced: boolean;
  summaryHeadline: string;
  compacted: CompactedSidekickOutput;
  rawTokens: number;
  summaryTokens: number;
  durationMs: number;
  findings: SidekickDelegationFinding[];
  stats: SidekickSavingsSnapshot;
}

export interface SidekickExecutionOutcome {
  plan: SidekickExecutionPlan;
  delegation?: SidekickDelegationCompletedEvent | null;
}

export interface FavoriteModelEntry {
  provider: string;
  model: string;
  label?: string;
  addedAt: string;
}

export interface UnifiedModelChoice {
  provider: string;
  model: string;
  label: string;
  efforts?: readonly string[];
  defaultEffort?: string | null;
  description?: string | null;
}

export interface UnifiedModelSource {
  id: string;
  isDefault?: boolean;
  harness?: string | null;
  label?: string | null;
  efforts?: readonly string[];
  defaultEffort?: string | null;
  description?: string | null;
}

export interface BuildUnifiedModelChoicesOptions {
  /** Optional allowlist of available provider/harness IDs (`currentHarness` is always retained). */
  availableHarnesses?: readonly string[] | null;
  /** Currently active harness/provider ID; its models are placed first. */
  currentHarness?: string | null;
  /** Currently active model ID; synthesized if absent from the catalog. */
  currentModel?: string | null;
  /** Display label fallback when synthesizing `currentModel`. */
  currentModelLabel?: string | null;
}

export interface LoadoutApplyCallbacks {
  onSelectProvider?: (provider: string) => void;
  onSelectModel: (model: string) => void;
  onSelectEffort?: (effort: string | null) => void;
  onApplySlot?: (slot: ModelLoadoutSlot, slotNumber: LoadoutSlotIndex) => void;
}

interface PersistedLoadoutsPayload {
  version: 1;
  slots: (ModelLoadoutSlot | null)[];
  favorites: FavoriteModelEntry[];
}

const EMPTY_SLOTS: readonly (ModelLoadoutSlot | null)[] = Object.freeze([null, null, null, null, null]);
const EMPTY_FAVORITES: readonly FavoriteModelEntry[] = Object.freeze([]);

let currentSlots: readonly (ModelLoadoutSlot | null)[] = EMPTY_SLOTS;
let currentFavorites: readonly FavoriteModelEntry[] = EMPTY_FAVORITES;
let hydrated = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    /* ignore SecurityError / unavailable storage */
  }
  return null;
}

function normalizeProvider(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSidekickRouteProvider(raw: unknown): SidekickRouteProvider | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "native" || trimmed === "ollama" || trimmed === "openrouter") {
    return trimmed;
  }
  return undefined;
}

function sanitizeSidekickMetadata(raw: unknown): SidekickPairingMetadata | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const provider = normalizeProvider(record.provider);
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : null;
  if (!provider || !model) return undefined;
  const effort = typeof record.effort === "string" && record.effort.trim() ? record.effort.trim() : null;
  const label =
    typeof record.label === "string" && record.label.trim() ? record.label.trim() : prettyModelId(model);
  const routeProvider = normalizeSidekickRouteProvider(record.routeProvider);
  const baseUrl =
    typeof record.baseUrl === "string" && record.baseUrl.trim() ? record.baseUrl.trim() : undefined;
  return {
    provider,
    model,
    effort,
    label,
    ...(routeProvider ? { routeProvider } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

function sanitizeSlot(raw: unknown): ModelLoadoutSlot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const provider = normalizeProvider(record.provider);
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : null;
  if (!provider || !model) return null;
  const effort = typeof record.effort === "string" && record.effort.trim() ? record.effort.trim() : null;
  const label =
    typeof record.label === "string" && record.label.trim() ? record.label.trim() : prettyModelId(model);
  const sidekick = sanitizeSidekickMetadata(record.sidekick);
  return sidekick ? { provider, model, effort, label, sidekick } : { provider, model, effort, label };
}

function sanitizeFavorite(raw: unknown): FavoriteModelEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const provider = normalizeProvider(record.provider);
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : null;
  if (!provider || !model) return null;
  const label = typeof record.label === "string" && record.label.trim() ? record.label.trim() : undefined;
  const addedAt = typeof record.addedAt === "string" ? record.addedAt : new Date(0).toISOString();
  return { provider, model, ...(label ? { label } : {}), addedAt };
}

function favoriteKey(provider: string, model: string): string {
  return `${provider.trim().toLowerCase()}::${model.trim()}`;
}

function hydrateIfNeeded(): void {
  if (hydrated) return;
  hydrated = true;
  reloadModelLoadoutsFromStorage(false);
}

/** Re-read persisted slots and favorites from `localStorage`. */
export function reloadModelLoadoutsFromStorage(emit = true): void {
  hydrated = true;
  const storage = getLocalStorage();
  let nextSlots: (ModelLoadoutSlot | null)[] = [null, null, null, null, null];
  let nextFavorites: FavoriteModelEntry[] = [];

  if (storage) {
    try {
      const raw = storage.getItem(MODEL_LOADOUTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedLoadoutsPayload> | null;
        if (parsed && typeof parsed === "object" && parsed.version === 1) {
          if (Array.isArray(parsed.slots)) {
            nextSlots = Array.from({ length: LOADOUT_SLOT_COUNT }, (_, idx) => sanitizeSlot(parsed.slots?.[idx]));
          }
          if (Array.isArray(parsed.favorites)) {
            const seen = new Set<string>();
            nextFavorites = [];
            for (const item of parsed.favorites) {
              const clean = sanitizeFavorite(item);
              if (!clean) continue;
              const key = favoriteKey(clean.provider, clean.model);
              if (seen.has(key)) continue;
              seen.add(key);
              nextFavorites.push(clean);
            }
          }
        }
      }
    } catch {
      /* corrupt storage payload: fall back to clean defaults */
    }
  }

  currentSlots = Object.freeze(nextSlots);
  currentFavorites = Object.freeze(nextFavorites);
  if (emit) notify();
}

function persistState(): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;
  const payload: PersistedLoadoutsPayload = {
    version: 1,
    slots: [...currentSlots],
    favorites: [...currentFavorites],
  };
  try {
    storage.setItem(MODEL_LOADOUTS_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function isValidLoadoutSlotIndex(value: number): value is LoadoutSlotIndex {
  return Number.isInteger(value) && value >= 1 && value <= LOADOUT_SLOT_COUNT;
}

/** Return all 5 loadout slots (`[slot1, slot2, slot3, slot4, slot5]`). */
export function getModelLoadoutSlots(): readonly (ModelLoadoutSlot | null)[] {
  hydrateIfNeeded();
  return currentSlots;
}

/** Read a single 1-based loadout slot (`1..5`). */
export function getModelLoadoutSlot(slot: LoadoutSlotIndex): ModelLoadoutSlot | null {
  hydrateIfNeeded();
  if (!isValidLoadoutSlotIndex(slot)) return null;
  return currentSlots[slot - 1] ?? null;
}

/** Assign or clear a 1-based loadout slot (`1..5`) and persist. */
export function setModelLoadoutSlot(slot: LoadoutSlotIndex, entry: ModelLoadoutSlot | null): void {
  hydrateIfNeeded();
  if (!isValidLoadoutSlotIndex(slot)) return;
  const clean = entry ? sanitizeSlot(entry) : null;
  if (entry && !clean) return;
  const next = [...currentSlots];
  next[slot - 1] = clean;
  currentSlots = Object.freeze(next);
  persistState();
  notify();
}

/** Clear a 1-based loadout slot (`1..5`). */
export function clearModelLoadoutSlot(slot: LoadoutSlotIndex): void {
  setModelLoadoutSlot(slot, null);
}

/** Assign into the first empty slot (`1..5`); returns the slot number or `null` if all 5 are filled. */
export function assignNextEmptyLoadoutSlot(entry: ModelLoadoutSlot): LoadoutSlotIndex | null {
  hydrateIfNeeded();
  const emptyIndex = currentSlots.findIndex((item) => item === null);
  if (emptyIndex === -1) return null;
  const slotNumber = (emptyIndex + 1) as LoadoutSlotIndex;
  setModelLoadoutSlot(slotNumber, entry);
  return slotNumber;
}

/** Move a loadout slot from `fromSlot` (`1..5`) to `toSlot` (`1..5`). */
export function moveModelLoadoutSlot(fromSlot: LoadoutSlotIndex, toSlot: LoadoutSlotIndex): void {
  hydrateIfNeeded();
  if (fromSlot === toSlot || !isValidLoadoutSlotIndex(fromSlot) || !isValidLoadoutSlotIndex(toSlot)) return;
  const next = [...currentSlots];
  const [moved] = next.splice(fromSlot - 1, 1);
  next.splice(toSlot - 1, 0, moved);
  currentSlots = Object.freeze(next);
  persistState();
  notify();
}

/** Return the 1-based slot number matching `{ provider, model, effort }`, or `null`. */
export function findLoadoutSlotFor(
  provider: string,
  model: string,
  effort?: string | null,
): LoadoutSlotIndex | null {
  hydrateIfNeeded();
  const normProvider = provider.trim().toLowerCase();
  const normEffort = effort ?? null;
  const idx = currentSlots.findIndex(
    (slot) =>
      slot !== null &&
      slot.provider === normProvider &&
      slot.model === model &&
      (effort === undefined || slot.effort === normEffort),
  );
  return idx === -1 ? null : ((idx + 1) as LoadoutSlotIndex);
}

/** Return all provider-agnostic favorite models. */
export function getFavoriteModels(): readonly FavoriteModelEntry[] {
  hydrateIfNeeded();
  return currentFavorites;
}

/** Check whether `(provider, model)` is starred as a favorite. */
export function isFavoriteModel(provider: string, model: string): boolean {
  hydrateIfNeeded();
  const target = favoriteKey(provider, model);
  return currentFavorites.some((fav) => favoriteKey(fav.provider, fav.model) === target);
}

/** Toggle a provider-agnostic model favorite; returns `true` if now favorited, `false` if removed. */
export function toggleFavoriteModel(entry: { provider: string; model: string; label?: string }): boolean {
  hydrateIfNeeded();
  const provider = normalizeProvider(entry.provider);
  const model = entry.model.trim();
  if (!provider || !model) return false;
  const target = favoriteKey(provider, model);
  const exists = currentFavorites.some((fav) => favoriteKey(fav.provider, fav.model) === target);
  if (exists) {
    currentFavorites = Object.freeze(
      currentFavorites.filter((fav) => favoriteKey(fav.provider, fav.model) !== target),
    );
    persistState();
    notify();
    return false;
  }
  const added: FavoriteModelEntry = {
    provider,
    model,
    ...(entry.label?.trim() ? { label: entry.label.trim() } : {}),
    addedAt: new Date().toISOString(),
  };
  currentFavorites = Object.freeze([added, ...currentFavorites]);
  persistState();
  notify();
  return true;
}

/**
 * Apply a 1-based loadout slot (`1..5`) via callbacks.
 * Returns the applied `ModelLoadoutSlot`, or `null` if that slot is empty.
 */
export function applyModelLoadoutSlot(
  slot: LoadoutSlotIndex,
  callbacks: LoadoutApplyCallbacks,
): ModelLoadoutSlot | null {
  const entry = getModelLoadoutSlot(slot);
  if (!entry) return null;
  if (callbacks.onApplySlot) {
    callbacks.onApplySlot(entry, slot);
    return entry;
  }
  callbacks.onSelectProvider?.(entry.provider);
  callbacks.onSelectModel(entry.model);
  if (callbacks.onSelectEffort) {
    callbacks.onSelectEffort(entry.effort);
  }
  return entry;
}

/**
 * Parse a keyboard event into a loadout slot number (`1..5`).
 * - `"bare"` mode: plain `1`..`5` with no modifiers (for focused model picker lists).
 * - `"chord"` mode: `Alt+1..5` or `Ctrl+Cmd+1..5` (global/composer quick-apply hotkeys).
 */
export function parseLoadoutHotkey(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mode: "bare" | "chord" = "chord",
): LoadoutSlotIndex | null {
  const digitFromKey = /^[1-5]$/.test(event.key) ? Number(event.key) : null;
  const digitFromCode = /^Digit([1-5])$/.exec(event.code ?? "")?.[1];
  const slotNum = digitFromKey ?? (digitFromCode ? Number(digitFromCode) : null);
  if (!slotNum || !isValidLoadoutSlotIndex(slotNum)) return null;

  if (mode === "bare") {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
    return slotNum;
  }

  // Chord mode: Alt+1..5 (without Ctrl/Meta/Shift) OR Ctrl+Meta+1..5 (without Alt/Shift).
  const isAltOnly = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  const isCtrlMeta = event.ctrlKey && event.metaKey && !event.altKey && !event.shiftKey;
  if (isAltOnly || isCtrlMeta) return slotNum;
  return null;
}

/** Human-readable provider display name. */
export function providerDisplayName(provider: string): string {
  switch (provider.toLowerCase()) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return "Cursor";
    case "gemini":
      return "Gemini";
    case "ollama":
      return "Ollama";
    default:
      return provider.charAt(0).toUpperCase() + provider.slice(1);
  }
}

/** Format a compact single-line summary for a loadout slot (e.g. "Claude · Opus 5.5 · High"). */
export function formatLoadoutSummary(slot: ModelLoadoutSlot): string {
  const parts = [providerDisplayName(slot.provider), slot.label || prettyModelId(slot.model)];
  if (slot.effort) parts.push(EFFORT_LABEL[slot.effort] ?? slot.effort);
  const leadSummary = parts.join(" · ");
  if (!slot.sidekick) return leadSummary;
  const skParts = [
    providerDisplayName(slot.sidekick.provider),
    slot.sidekick.label || prettyModelId(slot.sidekick.model),
  ];
  if (slot.sidekick.effort) skParts.push(EFFORT_LABEL[slot.sidekick.effort] ?? slot.sidekick.effort);
  return `${leadSummary} + Sidekick (${skParts.join(" · ")})`;
}

export const DEFAULT_SIDEKICK_ROUTING_RULES: Readonly<SidekickRoutingRules> = Object.freeze({
  delegateRepoSearch: true,
  delegateLogParsing: true,
  delegateTestLoops: true,
  delegateDiffSummaries: true,
  maxSummaryChars: 4000,
  maxSidekickTurns: 4,
  readOnlySidekick: true,
});

export const DEFAULT_DUAL_MODEL_LOADOUT_SETTINGS: Readonly<DualModelLoadoutSettings> = Object.freeze({
  enabled: false,
  activeProfileId: null,
  rules: DEFAULT_SIDEKICK_ROUTING_RULES,
  profiles: [],
});

/** Built-in Lead + Sidekick dual-model loadout presets matching the Rust engine defaults. */
export const BUILTIN_DUAL_MODEL_PRESETS: readonly DualModelLoadoutProfile[] = Object.freeze([
  {
    id: "frontier-fast",
    name: "Frontier Lead + Fast Sidekick",
    description:
      "Pairs a high-reasoning Lead model with a fast cloud Sidekick for search, logs, tests, and diffs.",
    lead: {
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      routeProvider: "native",
    },
    sidekick: {
      harness: "claude",
      model: "claude-haiku-5-5",
      effort: "low",
      routeProvider: "native",
    },
    rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES },
  },
  {
    id: "frontier-local-ollama",
    name: "Frontier Lead + Local Ollama Sidekick",
    description:
      "Keeps architecture and edits on a frontier Lead while offloading noisy exploration to a local Ollama model at zero API quota cost.",
    lead: {
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      routeProvider: "native",
    },
    sidekick: {
      harness: "ollama",
      model: "qwen2.5-coder:14b",
      effort: null,
      routeProvider: "ollama",
      baseUrl: "http://127.0.0.1:11434",
    },
    rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES },
  },
  {
    id: "codex-fast",
    name: "Codex Lead + Fast Sidekick",
    description:
      "Pairs a flagship Codex Lead model with a lightweight mini Sidekick for high-throughput triage.",
    lead: {
      harness: "codex",
      model: "gpt-5.4",
      effort: "high",
      routeProvider: "native",
    },
    sidekick: {
      harness: "codex",
      model: "gpt-5.4-mini",
      effort: "low",
      routeProvider: "native",
    },
    rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES },
  },
  {
    id: "frontier-openrouter-fast",
    name: "Frontier Lead + OpenRouter Fast Sidekick",
    description:
      "Pairs a frontier Lead with a low-latency OpenRouter Sidekick route for repository search and log digestion.",
    lead: {
      harness: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      routeProvider: "native",
    },
    sidekick: {
      harness: "opencode",
      model: "google/gemini-2.5-flash",
      effort: null,
      routeProvider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
    },
    rules: { ...DEFAULT_SIDEKICK_ROUTING_RULES },
  },
]);

/** Return cloned built-in Lead + Sidekick presets. */
export function getBuiltinDualModelPresets(): DualModelLoadoutProfile[] {
  return BUILTIN_DUAL_MODEL_PRESETS.map((preset) => ({
    ...preset,
    lead: { ...preset.lead },
    sidekick: { ...preset.sidekick },
    rules: { ...preset.rules },
  }));
}

/** Convert a Lead + Sidekick preset into a 5-slot `ModelLoadoutSlot` with paired Sidekick metadata. */
export function toModelLoadoutSlot(profile: DualModelLoadoutProfile): ModelLoadoutSlot {
  return {
    provider: profile.lead.harness.trim().toLowerCase(),
    model: profile.lead.model.trim(),
    effort: profile.lead.effort ?? null,
    label: prettyModelId(profile.lead.model),
    sidekick: {
      provider: profile.sidekick.harness.trim().toLowerCase(),
      model: profile.sidekick.model.trim(),
      effort: profile.sidekick.effort ?? null,
      label: prettyModelId(profile.sidekick.model),
      ...(profile.sidekick.routeProvider ? { routeProvider: profile.sidekick.routeProvider } : {}),
      ...(profile.sidekick.baseUrl ? { baseUrl: profile.sidekick.baseUrl } : {}),
    },
  };
}

/** Read current Lead + Sidekick dual-model loadout settings from the Rust runtime. */
export function getSidekickSettings(): Promise<DualModelLoadoutSettings> {
  return invoke<DualModelLoadoutSettings>("sidekick_get_settings");
}

/** Validate and save Lead + Sidekick dual-model loadout settings (main window only). */
export function setSidekickSettings(
  settings: DualModelLoadoutSettings,
): Promise<DualModelLoadoutSettings> {
  return invoke<DualModelLoadoutSettings>("sidekick_set_settings", { settings });
}

/** Ask the Rust classifier and coordinator for a Lead vs Sidekick delegation plan. */
export function planSidekickDelegation(
  taskKind: DelegationTaskKind,
  prompt: string,
  workspaceDir?: string | null,
): Promise<SidekickExecutionPlan> {
  return invoke<SidekickExecutionPlan>("sidekick_plan_delegation", {
    taskKind,
    prompt,
    workspaceDir: workspaceDir ?? null,
  });
}

/** Fetch global Lead + Sidekick token/quota savings telemetry. */
export function getSidekickStats(): Promise<SidekickSavingsSnapshot> {
  return invoke<SidekickSavingsSnapshot>("sidekick_stats");
}

/** Run an isolated Lead + Sidekick delegation turn through the Rust engine. */
export function runSidekickDelegation(params: {
  sessionId: string;
  tabId: string;
  taskKind: DelegationTaskKind;
  prompt: string;
  workspaceDir?: string | null;
}): Promise<SidekickExecutionOutcome> {
  return invoke<SidekickExecutionOutcome>("sidekick_run_delegation", {
    sessionId: params.sessionId,
    tabId: params.tabId,
    taskKind: params.taskKind,
    prompt: params.prompt,
    workspaceDir: params.workspaceDir ?? null,
  });
}

/**
 * Resolve the effective Sidekick routing rules matching `DualModelLoadoutSettings::effective_rules`
 * in Rust: when an active custom profile is selected, that custom profile's `rules` govern
 * execution; otherwise top-level `settings.rules` apply.
 */
export function resolveEffectiveSidekickRules(
  settings: DualModelLoadoutSettings,
): SidekickRoutingRules {
  const id = settings.activeProfileId?.trim();
  if (id && Array.isArray(settings.profiles)) {
    const custom = settings.profiles.find((profile) => profile.id === id);
    if (custom) {
      return {
        ...DEFAULT_SIDEKICK_ROUTING_RULES,
        ...custom.rules,
      };
    }
  }
  return {
    ...DEFAULT_SIDEKICK_ROUTING_RULES,
    ...settings.rules,
  };
}

/**
 * Update the effective Sidekick routing rules: when an active custom profile is selected,
 * updates THAT custom profile's `rules` without mutating top-level `settings.rules`.
 */
export function updateEffectiveSidekickRules(
  settings: DualModelLoadoutSettings,
  updater: (current: SidekickRoutingRules) => SidekickRoutingRules,
): DualModelLoadoutSettings {
  const id = settings.activeProfileId?.trim();
  const profiles = Array.isArray(settings.profiles) ? settings.profiles : [];
  const customIdx = id ? profiles.findIndex((profile) => profile.id === id) : -1;
  if (customIdx !== -1) {
    const target = profiles[customIdx]!;
    const currentRules: SidekickRoutingRules = {
      ...DEFAULT_SIDEKICK_ROUTING_RULES,
      ...target.rules,
    };
    return {
      ...settings,
      profiles: profiles.map((profile, idx) =>
        idx === customIdx ? { ...profile, rules: updater(currentRules) } : profile,
      ),
    };
  }
  const currentRules: SidekickRoutingRules = {
    ...DEFAULT_SIDEKICK_ROUTING_RULES,
    ...settings.rules,
  };
  return {
    ...settings,
    rules: updater(currentRules),
  };
}

/** Runtime type guard for `"sidekick_delegation_completed"` Tauri events. */
export function isValidSidekickDelegationEvent(
  raw: unknown,
): raw is SidekickDelegationCompletedEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const candidate = raw as Partial<SidekickDelegationCompletedEvent>;
  return (
    typeof candidate.tabId === "string" &&
    typeof candidate.sidekickModel === "string" &&
    typeof candidate.summaryHeadline === "string" &&
    candidate.compacted !== null &&
    typeof candidate.compacted === "object" &&
    typeof candidate.compacted.summary === "string" &&
    typeof candidate.compacted.estimatedLeadTokensSaved === "number"
  );
}

/**
 * Subscribe to `"sidekick_delegation_completed"` events emitted by the Rust runtime.
 * Safely degrades to a no-op outside a Tauri WebView runtime.
 */
export function onSidekickDelegationCompleted(
  handler: (event: SidekickDelegationCompletedEvent) => void,
): () => void {
  let cancelled = false;
  let unlisten: (() => void) | null = null;
  try {
    void Promise.resolve(
      listen<SidekickDelegationCompletedEvent>("sidekick_delegation_completed", (evt) => {
        if (!cancelled && isValidSidekickDelegationEvent(evt?.payload)) {
          handler(evt.payload);
        }
      }),
    )
      .then((fn) => {
        if (cancelled) {
          if (typeof fn === "function") fn();
        } else if (typeof fn === "function") {
          unlisten = fn;
        }
      })
      .catch(() => {
        /* ignore outside Tauri runtime */
      });
  } catch {
    /* ignore outside Tauri runtime */
  }
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

/** Transparent token estimator matching the Rust engine (`ceil(chars / 4)`). */
export function estimateTokensFromChars(charCount: number): number {
  if (!Number.isFinite(charCount) || charCount <= 0) return 0;
  return Math.ceil(charCount / 4);
}

/** Compute a normalized `SidekickSavingsSnapshot` from raw counters. */
export function calculateSidekickSavings(input: {
  delegatedTurns: number;
  leadTurns: number;
  rawInputBytesOffloaded: number;
  compactSummaryBytesReturned: number;
}): SidekickSavingsSnapshot {
  const delegatedTurns = Math.max(0, Math.floor(input.delegatedTurns));
  const leadTurns = Math.max(0, Math.floor(input.leadTurns));
  const rawInputBytesOffloaded = Math.max(0, Math.floor(input.rawInputBytesOffloaded));
  const compactSummaryBytesReturned = Math.max(0, Math.floor(input.compactSummaryBytesReturned));
  const savedBytes = Math.max(0, rawInputBytesOffloaded - compactSummaryBytesReturned);
  const estimatedLeadTokensSaved = estimateTokensFromChars(savedBytes);
  const compressionRatio =
    rawInputBytesOffloaded === 0
      ? 1.0
      : compactSummaryBytesReturned === 0
        ? rawInputBytesOffloaded
        : Math.round((rawInputBytesOffloaded / compactSummaryBytesReturned) * 100) / 100;
  return {
    delegatedTurns,
    leadTurns,
    rawInputBytesOffloaded,
    compactSummaryBytesReturned,
    estimatedLeadTokensSaved,
    compressionRatio,
  };
}

/** Fraction (`0..1`) of total turns handled by the Sidekick. */
export function calculateDelegationRate(
  snapshot: Pick<SidekickSavingsSnapshot, "delegatedTurns" | "leadTurns">,
): number {
  const total = Math.max(0, snapshot.delegatedTurns) + Math.max(0, snapshot.leadTurns);
  if (total === 0) return 0;
  return Math.max(0, snapshot.delegatedTurns) / total;
}

/** Percentage (`0..100`) of raw offloaded bytes removed before returning to the Lead context. */
export function calculateByteReductionPercent(
  snapshot: Pick<
    SidekickSavingsSnapshot,
    "rawInputBytesOffloaded" | "compactSummaryBytesReturned"
  >,
): number {
  if (snapshot.rawInputBytesOffloaded <= 0) return 0;
  const saved = Math.max(
    0,
    snapshot.rawInputBytesOffloaded - Math.max(0, snapshot.compactSummaryBytesReturned),
  );
  return Math.round((saved / snapshot.rawInputBytesOffloaded) * 1000) / 10;
}

/** Format a compact single-line summary of Lead + Sidekick savings telemetry. */
export function formatSidekickSavingsSummary(snapshot: SidekickSavingsSnapshot): string {
  const totalTurns = Math.max(0, snapshot.delegatedTurns) + Math.max(0, snapshot.leadTurns);
  const tokenLabel =
    snapshot.estimatedLeadTokensSaved >= 1000
      ? `~${(snapshot.estimatedLeadTokensSaved / 1000).toFixed(1)}k`
      : `~${snapshot.estimatedLeadTokensSaved}`;
  return `${snapshot.delegatedTurns}/${totalTurns} delegated · ${tokenLabel} lead tokens saved · ${snapshot.compressionRatio.toFixed(1)}x compression`;
}

/**
 * Aggregate cross-provider `ModelInfo` entries into deduplicated `UnifiedModelChoice[]`
 * suitable for `ModelLoadoutsPicker`, ordering the current provider's models first while
 * keeping other available providers selectable for cross-provider loadouts.
 */
export function buildUnifiedModelChoices(
  models: readonly UnifiedModelSource[],
  options: BuildUnifiedModelChoicesOptions = {},
): UnifiedModelChoice[] {
  const currentProvider = normalizeProvider(options.currentHarness);
  const allowedProviders =
    options.availableHarnesses !== undefined && options.availableHarnesses !== null
      ? new Set(
          options.availableHarnesses
            .map((harness) => normalizeProvider(harness))
            .filter((harness): harness is string => harness !== null),
        )
      : null;
  if (allowedProviders && allowedProviders.size === 0) {
    return [];
  }

  const seen = new Set<string>();
  const currentGroup: UnifiedModelChoice[] = [];
  const otherGroup: UnifiedModelChoice[] = [];

  for (const model of models) {
    const provider = normalizeProvider(model.harness) ?? currentProvider;
    const modelId = typeof model.id === "string" ? model.id.trim() : "";
    // Some agents (Pi, unconfigured OpenCode, ACP) advertise only their
    // own Default. An empty id tells the runtime to use that agent's model.
    if (!provider || (!modelId && !(model.id === "" && model.isDefault))) continue;
    if (allowedProviders && !allowedProviders.has(provider) && provider !== currentProvider) {
      continue;
    }
    const key = favoriteKey(provider, modelId);
    if (seen.has(key)) continue;
    seen.add(key);

    const choice: UnifiedModelChoice = {
      provider,
      model: modelId,
      label: model.label?.trim() || prettyModelId(modelId),
      efforts: model.efforts,
      defaultEffort: model.defaultEffort ?? null,
      description: model.description ?? null,
    };
    if (currentProvider && provider === currentProvider) {
      currentGroup.push(choice);
    } else {
      otherGroup.push(choice);
    }
  }

  const currentModelId = options.currentModel?.trim() ?? "";
  if (currentProvider && currentModelId) {
    const key = favoriteKey(currentProvider, currentModelId);
    if (!seen.has(key)) {
      currentGroup.unshift({
        provider: currentProvider,
        model: currentModelId,
        label: options.currentModelLabel?.trim() || prettyModelId(currentModelId),
      });
    }
  }

  return [...currentGroup, ...otherGroup];
}

/**
 * Filter unified provider-agnostic model choices by query, keeping favorites sorted first.
 */
export function filterUnifiedModels(
  models: readonly UnifiedModelChoice[],
  query: string,
  favorites: readonly FavoriteModelEntry[] = getFavoriteModels(),
): UnifiedModelChoice[] {
  const needle = query.trim().toLowerCase();
  const favSet = new Set(favorites.map((fav) => favoriteKey(fav.provider, fav.model)));
  const matched = needle
    ? models.filter((choice) => {
        const hay = `${choice.provider} ${providerDisplayName(choice.provider)} ${choice.model} ${choice.label} ${choice.description ?? ""}`.toLowerCase();
        return hay.includes(needle);
      })
    : [...models];

  return matched.sort((a, b) => {
    const aFav = favSet.has(favoriteKey(a.provider, a.model)) ? 0 : 1;
    const bFav = favSet.has(favoriteKey(b.provider, b.model)) ? 0 : 1;
    if (aFav !== bFav) return aFav - bFav;
    return 0;
  });
}

export function subscribeModelLoadouts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useModelLoadoutSlots(): readonly (ModelLoadoutSlot | null)[] {
  return useSyncExternalStore(subscribeModelLoadouts, getModelLoadoutSlots, () => EMPTY_SLOTS);
}

export function useFavoriteModels(): readonly FavoriteModelEntry[] {
  return useSyncExternalStore(subscribeModelLoadouts, getFavoriteModels, () => EMPTY_FAVORITES);
}

/** Reset module state (and optionally `localStorage`) between unit tests. */
export function resetModelLoadoutsForTest(clearStorage = true): void {
  currentSlots = EMPTY_SLOTS;
  currentFavorites = EMPTY_FAVORITES;
  hydrated = true;
  if (clearStorage) {
    try {
      getLocalStorage()?.removeItem(MODEL_LOADOUTS_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
  notify();
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== MODEL_LOADOUTS_STORAGE_KEY && event.key !== null) return;
    reloadModelLoadoutsFromStorage(true);
  });
}
