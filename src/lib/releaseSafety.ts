/**
 * Frontend Release Safety, Canary Rollout & UI Hang Watchdog Helpers (PRO-618).
 *
 * Mirrors `src-tauri/src/release_hardening.rs` for instant client-side evaluation,
 * typed Tauri IPC invocation, org policy badge projection, and bounded main-thread
 * UI hang detection (`createUiHangWatchdog`).
 */
import { invoke } from "@tauri-apps/api/core";

export type ReleaseChannel = "stable" | "beta";

export const CANARY_BASIS_POINTS_SCALE = 10_000;
export const DEFAULT_CANARY_BPS = 500; // 5.00%
export const DEFAULT_POST_PUBLISH_COOLDOWN_HOURS = 24;
export const DEFAULT_POST_INSTALL_COOLDOWN_HOURS = 24;

export interface FreezeWindow {
  id: string;
  startAt: string; // ISO-8601 UTC
  endAt: string; // ISO-8601 UTC
  reason?: string | null;
}

export interface OrgUpdatePolicy {
  pinnedVersion?: string | null;
  minVersion?: string | null;
  maxVersion?: string | null;
  freezeWindows?: FreezeWindow[];
  allowedChannels?: ReleaseChannel[];
  canaryPercentageBps?: number | null;
  postPublishCooldownHours?: number | null;
}

export interface RolloutEvaluationRequest {
  installId: string;
  currentVersion: string;
  currentChannel: ReleaseChannel;
  targetVersion: string;
  targetChannel: ReleaseChannel;
  publishedAt: string;
  now?: string;
  lastUpdatedAt?: string | null;
  manualCheck?: boolean;
  urgentSecurityFix?: boolean;
  allowDowngradeWithReset?: boolean;
  orgPolicy?: OrgUpdatePolicy | null;
}

export type RolloutDecision =
  | {
      decision: "eligible";
      reason: string;
      inCanaryCohort: boolean;
      downgradeResetWarning?: string | null;
    }
  | {
      decision: "upToDate";
      reason: string;
    }
  | {
      decision: "deferredByCanaryCooldown";
      cooldownEndsAt: string;
      reason: string;
    }
  | {
      decision: "deferredByInstallCooldown";
      cooldownEndsAt: string;
      reason: string;
    }
  | {
      decision: "blockedByDowngradeGuard";
      resetWarning: string;
    }
  | {
      decision: "blockedByOrgPolicy";
      code: string;
      reason: string;
    };

export interface RolloutEvaluationResult {
  eligible: boolean;
  canaryBucket: number;
  canaryThresholdBps: number;
  cooldownHours: number;
  cooldownEndsAt: string;
  outcome: RolloutDecision;
}

export interface SignatureEnvelope {
  sha256Hex: string;
  ed25519PublicKey: string;
  ed25519SignatureBase64: string;
  keyId?: string | null;
}

export interface PersistedRestartState {
  token: string;
  previousVersion: string;
  targetVersion: string;
  targetChannel: ReleaseChannel;
  sha256Hex: string;
  requestedByDevice: string;
  activeTurnsAtApply: number;
  forcedAfterDrainTimeout: boolean;
  persistedAt: string;
}

export type RemoteUpdatePhase =
  | { phase: "idle" }
  | {
      phase: "prepared";
      token: string;
      previousVersion: string;
      targetVersion: string;
      targetChannel: ReleaseChannel;
      sha256Hex: string;
      requestedByDevice: string;
      preparedAt: string;
    }
  | {
      phase: "draining";
      token: string;
      previousVersion: string;
      targetVersion: string;
      targetChannel: ReleaseChannel;
      sha256Hex: string;
      requestedByDevice: string;
      activeTurns: number;
      drainDeadline: string;
    }
  | {
      phase: "readyToApply";
      token: string;
      targetVersion: string;
      restartStatePath?: string | null;
      persistedState: PersistedRestartState;
      committedAt: string;
    }
  | {
      phase: "rejected";
      reason: string;
    };

export interface RemoteUpdatePlanRequest {
  prepare: {
    rollout: RolloutEvaluationRequest;
    requestedByDevice: string;
    payloadBytes: number[];
    signature: SignatureEnvelope;
    trustedPublicKeys?: string[];
  };
  activeTurns?: number;
  drainTimeoutSeconds?: number;
  forceAfterTimeout?: boolean;
  applyImmediately?: boolean;
}

export interface RemoteUpdatePlanResponse {
  prepared: RemoteUpdatePhase;
  applied?: RemoteUpdatePhase | null;
}

export interface DowngradeWarning {
  isDowngrade: boolean;
  blocked: boolean;
  fromChannel: ReleaseChannel;
  toChannel: ReleaseChannel;
  currentVersion: string;
  targetVersion: string;
  resetWarning: string | null;
}

export type OrgPolicyBadgeTone = "neutral" | "accent" | "warning" | "danger";

export interface OrgPolicyBadge {
  id: string;
  kind: "pin" | "bounds" | "freeze" | "channel";
  label: string;
  detail: string;
  tone: OrgPolicyBadgeTone;
}

export interface CanaryEligibilitySummary {
  eligible: boolean;
  bucket: number;
  thresholdBps: number;
  canaryPercent: number;
  inCanaryCohort: boolean;
  cooldownEndsAt: string;
  cooldownRemainingMs: number;
  stage: "canary" | "cooldown" | "generalAvailability" | "bypassed";
  reason: string;
}

// ---------------------------------------------------------------------------
// Pure Synchronous SHA-256 (FIPS 180-4) for Exact Rust Parity
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const totalLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(data);
  buf[data.length] = 0x80;

  const view = new DataView(buf.buffer);
  const hiBits = Math.floor(bitLen / 0x1_0000_0000);
  const loBits = bitLen >>> 0;
  view.setUint32(totalLen - 8, hiBits, false);
  view.setUint32(totalLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

const UTF8 = new TextEncoder();

export function normalizeVersion(raw: string): string {
  const trimmed = (typeof raw === "string" ? raw : raw == null ? "" : String(raw)).trim();
  return trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
}

/**
 * Deterministic SHA-256 canary bucket (`0..10_000` basis points), bit-for-bit identical
 * to Rust `release_hardening::canary_bucket(install_id, version)`.
 */
export function computeCanaryBucket(installId: string, version: string): number {
  const cleanInstallId = (typeof installId === "string" ? installId : installId == null ? "" : String(installId)).trim();
  const payload = UTF8.encode(
    `terminalx-canary-v1\0${cleanInstallId}\0${normalizeVersion(version)}`,
  );
  const digest = sha256Bytes(payload);
  const sample = new DataView(digest.buffer).getUint32(0, false);
  return sample % CANARY_BASIS_POINTS_SCALE;
}

// ---------------------------------------------------------------------------
// SemVer Comparison, Canary Eligibility & Downgrade Guard
// ---------------------------------------------------------------------------

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(raw: string): ParsedSemver | null {
  const clean = normalizeVersion(raw).split("+")[0];
  const [core, pre] = clean.split("-", 2);
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: pre ? pre.split(".") : [],
  };
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return normalizeVersion(aRaw).localeCompare(normalizeVersion(bRaw));
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const left = aPre[i];
    const right = bPre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) {
      const diff = Number(left) - Number(right);
      if (diff !== 0) return diff;
    } else if (leftNum !== rightNum) {
      return leftNum ? -1 : 1;
    } else {
      const diff = left.localeCompare(right);
      if (diff !== 0) return diff;
    }
  }
  return 0;
}

/**
 * Evaluate deterministic 5% SHA-256 canary eligibility and 24h post-publish cooldown.
 */
export function evaluateCanaryEligibility(params: {
  installId: string;
  targetVersion: string;
  targetChannel: ReleaseChannel;
  publishedAt: string | Date;
  now?: string | Date;
  canaryThresholdBps?: number;
  cooldownHours?: number;
  manualCheck?: boolean;
  urgentSecurityFix?: boolean;
}): CanaryEligibilitySummary {
  const thresholdBps = Math.max(
    0,
    Math.min(CANARY_BASIS_POINTS_SCALE, params.canaryThresholdBps ?? DEFAULT_CANARY_BPS),
  );
  const cooldownHours = Math.max(0, params.cooldownHours ?? DEFAULT_POST_PUBLISH_COOLDOWN_HOURS);
  const publishedMs = new Date(params.publishedAt).getTime();
  const nowMs = params.now ? new Date(params.now).getTime() : Date.now();
  const cooldownEndsMs = publishedMs + cooldownHours * 3_600_000;
  const cooldownRemainingMs = Math.max(0, cooldownEndsMs - nowMs);
  const bucket = computeCanaryBucket(params.installId, params.targetVersion);
  const inCanaryCohort = bucket < thresholdBps;
  const canaryPercent = thresholdBps / 100;
  const cooldownEndsAt = new Date(cooldownEndsMs).toISOString();

  if (params.urgentSecurityFix) {
    return {
      eligible: true,
      bucket,
      thresholdBps,
      canaryPercent,
      inCanaryCohort,
      cooldownEndsAt,
      cooldownRemainingMs,
      stage: "bypassed",
      reason: "Urgent security update bypasses canary and cooldown windows.",
    };
  }
  if (params.manualCheck) {
    return {
      eligible: true,
      bucket,
      thresholdBps,
      canaryPercent,
      inCanaryCohort,
      cooldownEndsAt,
      cooldownRemainingMs,
      stage: "bypassed",
      reason: "Manual update check bypasses staged rollout cooldown.",
    };
  }
  if (params.targetChannel === "beta") {
    return {
      eligible: true,
      bucket,
      thresholdBps,
      canaryPercent,
      inCanaryCohort,
      cooldownEndsAt,
      cooldownRemainingMs,
      stage: "bypassed",
      reason: "Beta channel receives prereleases immediately.",
    };
  }
  if (cooldownRemainingMs > 0) {
    if (inCanaryCohort) {
      return {
        eligible: true,
        bucket,
        thresholdBps,
        canaryPercent,
        inCanaryCohort: true,
        cooldownEndsAt,
        cooldownRemainingMs,
        stage: "canary",
        reason: `Selected in deterministic ${canaryPercent.toFixed(1)}% canary cohort (bucket ${bucket}/${thresholdBps}).`,
      };
    }
    return {
      eligible: false,
      bucket,
      thresholdBps,
      canaryPercent,
      inCanaryCohort: false,
      cooldownEndsAt,
      cooldownRemainingMs,
      stage: "cooldown",
      reason: `Waiting for ${cooldownHours}h post-publish cooldown (bucket ${bucket} >= ${thresholdBps}).`,
    };
  }

  return {
    eligible: true,
    bucket,
    thresholdBps,
    canaryPercent,
    inCanaryCohort,
    cooldownEndsAt,
    cooldownRemainingMs: 0,
    stage: "generalAvailability",
    reason: "Post-publish cooldown elapsed; release is generally available.",
  };
}

/**
 * Guard against accidental `beta -> stable` or SemVer downgrades unless the user
 * explicitly confirms the local state reset warning.
 */
export function evaluateChannelDowngrade(params: {
  currentVersion: string;
  fromChannel: ReleaseChannel;
  targetVersion: string;
  toChannel: ReleaseChannel;
  allowDowngradeWithReset?: boolean;
}): DowngradeWarning {
  const current = normalizeVersion(params.currentVersion);
  const target = normalizeVersion(params.targetVersion);
  const isDowngrade = compareSemver(target, current) < 0;

  if (!isDowngrade) {
    return {
      isDowngrade: false,
      blocked: false,
      fromChannel: params.fromChannel,
      toChannel: params.toChannel,
      currentVersion: current,
      targetVersion: target,
      resetWarning: null,
    };
  }

  const resetWarning =
    params.fromChannel === "beta" && params.toChannel === "stable"
      ? `Switching from Beta (${current}) to Stable (${target}) is a downgrade and may require resetting local workspace caches and state schemas.`
      : `Installing ${target} over ${current} is a downgrade and may require resetting local TerminalX state.`;

  return {
    isDowngrade: true,
    blocked: !params.allowDowngradeWithReset,
    fromChannel: params.fromChannel,
    toChannel: params.toChannel,
    currentVersion: current,
    targetVersion: target,
    resetWarning,
  };
}

/**
 * Build concise, accessible badge descriptors for any active org team update policy.
 */
export function buildOrgPolicyBadges(
  policy: OrgUpdatePolicy | null | undefined,
  now: Date | string = new Date(),
): OrgPolicyBadge[] {
  if (!policy) return [];
  const badges: OrgPolicyBadge[] = [];
  const nowMs = new Date(now).getTime();

  if (policy.pinnedVersion) {
    const pinned = normalizeVersion(policy.pinnedVersion);
    badges.push({
      id: "org-pin",
      kind: "pin",
      label: `Pinned to v${pinned}`,
      detail: `Your organization pins TerminalX to version ${pinned}.`,
      tone: "accent",
    });
  }

  if (policy.minVersion || policy.maxVersion) {
    const min = policy.minVersion ? `v${normalizeVersion(policy.minVersion)}` : null;
    const max = policy.maxVersion ? `v${normalizeVersion(policy.maxVersion)}` : null;
    const rangeLabel = min && max ? `${min} – ${max}` : min ? `>= ${min}` : `<= ${max}`;
    badges.push({
      id: "org-bounds",
      kind: "bounds",
      label: `Allowed ${rangeLabel}`,
      detail: `Organization policy bounds desktop builds to ${rangeLabel}.`,
      tone: "neutral",
    });
  }

  if (policy.allowedChannels && policy.allowedChannels.length > 0 && policy.allowedChannels.length < 2) {
    const only = policy.allowedChannels[0];
    badges.push({
      id: "org-channel",
      kind: "channel",
      label: `${only === "stable" ? "Stable" : "Beta"} only`,
      detail: `Organization policy restricts updates to the ${only} channel.`,
      tone: "warning",
    });
  }

  for (const window of policy.freezeWindows ?? []) {
    const startMs = new Date(window.startAt).getTime();
    const endMs = new Date(window.endAt).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) continue;
    if (nowMs >= startMs && nowMs < endMs) {
      badges.push({
        id: `org-freeze-${window.id}`,
        kind: "freeze",
        label: "Update freeze active",
        detail: window.reason
          ? `${window.reason} (until ${new Date(endMs).toUTCString()})`
          : `Updates are frozen until ${new Date(endMs).toUTCString()}.`,
        tone: "danger",
      });
    }
  }

  return badges;
}

export function formatRemainingDuration(ms: number): string {
  const clamped = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) return `${minutes}m`;
  return `${clamped}s`;
}

// ---------------------------------------------------------------------------
// Typed Tauri IPC Wrappers
// ---------------------------------------------------------------------------

export async function invokeEvaluateReleaseRollout(
  request: RolloutEvaluationRequest,
): Promise<RolloutEvaluationResult> {
  return invoke<RolloutEvaluationResult>("evaluate_release_rollout", { request });
}

export async function invokePlanRemoteUpdate(
  request: RemoteUpdatePlanRequest,
): Promise<RemoteUpdatePlanResponse> {
  return invoke<RemoteUpdatePlanResponse>("plan_remote_update", { request });
}

// ---------------------------------------------------------------------------
// Bounded UI Main-Thread Hang Watchdog (rAF + Timer Stall Detector)
// ---------------------------------------------------------------------------

export interface UiHangEvent {
  detectedAtMs: number;
  lastHeartbeatMs: number;
  stallDurationMs: number;
  source: "raf" | "timer";
}

export interface UiHangWatchdogSnapshot {
  running: boolean;
  healthy: boolean;
  totalDetected: number;
  recentEvents: UiHangEvent[];
  lastHeartbeatMs: number | null;
}

export interface UiHangWatchdogOptions {
  /** Poll interval for checking main-thread heartbeats (default 1000ms). */
  pollIntervalMs?: number;
  /** Threshold after which a missed heartbeat is recorded as a UI hang (default 5000ms). */
  stallThresholdMs?: number;
  /** Minimum cooldown between consecutive hang reports (default 60000ms). */
  cooldownMs?: number;
  /** Maximum hang events retained in the bounded ring buffer (default 20). */
  maxEvents?: number;
  /** Optional clock override for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
  /** Optional callback fired whenever a new hang event is recorded. */
  onHang?: (event: UiHangEvent) => void;
}

export interface UiHangWatchdog {
  start(): void;
  stop(): void;
  recordHeartbeat(nowMs?: number): void;
  poll(nowMs?: number): UiHangEvent | null;
  getEvents(): UiHangEvent[];
  getSnapshot(): UiHangWatchdogSnapshot;
  subscribe(listener: () => void): () => void;
}

export function createUiHangWatchdog(options: UiHangWatchdogOptions = {}): UiHangWatchdog {
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 1_000);
  const stallThresholdMs = Math.max(50, options.stallThresholdMs ?? 5_000);
  const cooldownMs = Math.max(0, options.cooldownMs ?? 60_000);
  const maxEvents = Math.max(1, options.maxEvents ?? 20);
  const nowFn = options.now ?? (() => Date.now());

  let running = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let lastHeartbeatMs: number | null = null;
  let lastPolledMs: number | null = null;
  let lastReportedMs: number | null = null;
  let reportedForCurrentStall = false;
  let totalDetected = 0;
  const ring: UiHangEvent[] = [];
  const listeners = new Set<() => void>();
  let snapshot: UiHangWatchdogSnapshot = {
    running: false,
    healthy: true,
    totalDetected: 0,
    recentEvents: [],
    lastHeartbeatMs: null,
  };

  const publish = () => {
    snapshot = {
      running,
      healthy: !reportedForCurrentStall,
      totalDetected,
      recentEvents: [...ring],
      lastHeartbeatMs,
    };
    for (const listener of listeners) listener();
  };

  const recordHeartbeat = (nowMs = nowFn()) => {
    lastHeartbeatMs = nowMs;
    if (reportedForCurrentStall) {
      reportedForCurrentStall = false;
      publish();
    }
  };

  const poll = (nowMs = nowFn()): UiHangEvent | null => {
    const isSystemWakeGap =
      lastPolledMs !== null && nowMs - lastPolledMs > pollIntervalMs * 3;
    lastPolledMs = nowMs;

    if (lastHeartbeatMs === null) {
      lastHeartbeatMs = nowMs;
      return null;
    }

    if (isSystemWakeGap) {
      // Laptop sleep / background tab throttle: grant one cycle to resume before alerting.
      lastHeartbeatMs = nowMs;
      reportedForCurrentStall = false;
      return null;
    }

    const stallDurationMs = Math.max(0, nowMs - lastHeartbeatMs);
    if (stallDurationMs < stallThresholdMs) {
      return null;
    }
    if (reportedForCurrentStall) {
      return null;
    }
    if (lastReportedMs !== null && nowMs - lastReportedMs < cooldownMs) {
      return null;
    }

    lastReportedMs = nowMs;
    reportedForCurrentStall = true;
    totalDetected += 1;

    const event: UiHangEvent = {
      detectedAtMs: nowMs,
      lastHeartbeatMs,
      stallDurationMs,
      source: typeof requestAnimationFrame === "function" ? "raf" : "timer",
    };

    if (ring.length >= maxEvents) {
      ring.shift();
    }
    ring.push(event);
    publish();
    options.onHang?.(event);
    return event;
  };

  const scheduleRaf = () => {
    if (!running || typeof requestAnimationFrame !== "function") return;
    rafId = requestAnimationFrame(() => {
      if (!running) return;
      recordHeartbeat();
      scheduleRaf();
    });
  };

  const start = () => {
    if (running) return;
    running = true;
    const t = nowFn();
    lastHeartbeatMs = t;
    lastPolledMs = t;
    reportedForCurrentStall = false;
    scheduleRaf();
    timerId = setInterval(() => {
      poll();
    }, pollIntervalMs);
    publish();
  };

  const stop = () => {
    if (!running) return;
    running = false;
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
    publish();
  };

  return {
    start,
    stop,
    recordHeartbeat,
    poll,
    getEvents: () => [...ring],
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
