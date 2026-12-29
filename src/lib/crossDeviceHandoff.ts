import { useSyncExternalStore } from "react";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { continuationPrompt } from "@terminalx/portable/continuation";
import { applyEvent } from "@/lib/agentEvents";
import { agent, api, invoke } from "@/lib/api";
import { findCloudWorkspace, getCloudCatalog } from "@/lib/cloudCatalog";
import {
  fetchFleetPlacementPreview,
  type FleetPlacementPreview,
} from "@/lib/fleetPlacement";
import { ThisComputer } from "@/lib/platform";
import {
  listTransferTargets,
  parseAntiClobberConflict,
  transferProject,
  type AntiClobberConflict,
  type TransferDestination,
  type TransferOutcome,
  type TransferProgress,
  type TransferSource,
  type TransferTarget,
} from "@/lib/projectTransfer";
import {
  selectCloudSession,
  selectSession,
  upsertSession,
} from "@/lib/sessions";
import { selectSessionTab } from "@/lib/terminal";
import {
  cloudSessionKey,
  machineSessionKey,
} from "@/types/target";

export type HandoffPhase =
  | "fencing"
  | "resolving"
  | "transferring"
  | "launching"
  | "done"
  | "conflict";

export type HandoffContextMode = "focused" | "full";

export interface HandoffProgress {
  phase: HandoffPhase;
  message: string;
  percent?: number;
  resolvedTarget?: string;
  resolvedLabel?: string;
}

interface HandoffSourceBase {
  sessionId: string;
  tabId: string;
  projectName: string;
  title?: string | null;
  branch?: string | null;
  currentAgent: string;
  currentModel?: string | null;
  currentEffort?: string | null;
  permissionMode?: string | null;
  /** Optional hook to stop the active source tab during fencing. */
  stopSourceTab?: () => Promise<void>;
}

export type HandoffSource =
  | (HandoffSourceBase & {
      kind: "local";
      path: string;
    })
  | (HandoffSourceBase & {
      kind: "machine";
      machineId: string;
      machineName: string;
      projectId?: string;
      client: WorkspaceRpcClient;
    })
  | (HandoffSourceBase & {
      kind: "cloud";
      orgId: string;
      workspaceId: string;
      workspaceName: string;
      client: WorkspaceRpcClient;
    });

export interface CrossDeviceHandoffOptions {
  source: HandoffSource;
  /** `"auto"` or explicit target token (`"local"`, `"machine:<id>"`, `"cloud:<org>:<ws>"`). */
  target: "auto" | string;
  /** Optional target provider/agent override. Null/undefined keeps the source's current agent. */
  targetAgent?: string | null;
  /** Optional target model override. Null/undefined keeps current model (or target agent default if switched). */
  targetModel?: string | null;
  /** Optional target effort override. */
  targetEffort?: string | null;
  /** `"focused"` (compact summary) or `"full"` (full scrubbed transcript + checkpoints). Defaults to `"focused"`. */
  contextMode?: HandoffContextMode;
  /** Explicit overwrite confirmation after an anti-clobber conflict. */
  forceOverwrite?: boolean;
  /** Fingerprint returned by the anti-clobber conflict, echoed back on overwrite retry. */
  expectedTargetFingerprint?: string | null;
  /** Pre-fetched placement preview to reuse when `target === "auto"`. */
  placementPreview?: FleetPlacementPreview | null;
  signal?: AbortSignal;
  onProgress?: (progress: HandoffProgress) => void;
}

export type CrossDeviceHandoffResult =
  | {
      status: "completed";
      targetToken: string;
      targetLabel: string;
      destinationKind: "local" | "machine" | "cloud";
      sessionId: string | null;
      tabId: string | null;
      projectName: string;
      worktreePath: string;
      branch: string | null;
      agent: string;
      model: string | null;
      effort: string | null;
      fencedSourceTabId: string;
      usedBackendCommand: boolean;
      conversationCarried: boolean;
      placementExplanation?: string;
    }
  | {
      status: "conflict";
      targetToken: string;
      targetLabel: string;
      conflict: AntiClobberConflict;
      fencedSourceTabId: string;
    };

// ---- Source tab fencing store (operation-owned) ----------------------------

const fencedTabs = new Map<string, string>();
/** Whose chat each lock is on, so that a lock kept on another machine is taken off there. */
const fencedSources = new Map<string, HandoffSource>();
/** Locks that stay: the chat runs on another device, or may. The others are of a move that is going on. */
const settledLocks = new Map<string, "moved" | "unsure">();
/** Locks only this window keeps, because the chat's computer is too old to keep one. */
const windowOnlyLocks = new Set<string>();
const fencedListeners = new Set<() => void>();
let fenceOpSeq = 0;

function notifyFencedListeners(): void {
  for (const listener of [...fencedListeners]) listener();
}

function nextFenceOpId(): string {
  fenceOpSeq += 1;
  return `fence-${Date.now()}-${fenceOpSeq}`;
}

/** Acquires an exclusive operation-owned fence on `tabId`, rejecting concurrent handoffs. */
function tryAcquireSourceTabFence(tabId: string): string {
  if (!tabId) throw new Error("Source tab ID is required for handoff fencing.");
  const lockedBy = fencedTabs.get(tabId);
  if (lockedBy && settledLocks.has(tabId)) throw new SourceChatLockedError(ALREADY_MOVED, lockedBy);
  if (lockedBy) {
    throw new Error("A cross-device handoff is already in progress for this tab.");
  }
  const opId = nextFenceOpId();
  fencedTabs.set(tabId, opId);
  notifyFencedListeners();
  return opId;
}

/** Marks a source tab as fenced so concurrent local/remote edits are blocked during handoff. */
export function fenceSourceTab(tabId: string): void {
  if (!tabId || fencedTabs.has(tabId)) return;
  fencedTabs.set(tabId, nextFenceOpId());
  notifyFencedListeners();
}

/** Releases a previously fenced source tab (optionally checking operation ownership). */
export function unfenceSourceTab(tabId: string, ownerOpId?: string): void {
  if (!tabId) return;
  const current = fencedTabs.get(tabId);
  if (!current) return;
  if (ownerOpId && current !== ownerOpId) return;
  fencedTabs.delete(tabId);
  fencedSources.delete(tabId);
  settledLocks.delete(tabId);
  windowOnlyLocks.delete(tabId);
  notifyFencedListeners();
}

/** The move of `tabId` is over and its lock stays, by the name `lockedBy` when its computer knows it by another. */
export function settleSourceLock(tabId: string, state: "moved" | "unsure", lockedBy?: string): void {
  if (!fencedTabs.has(tabId)) return;
  if (lockedBy) fencedTabs.set(tabId, lockedBy);
  settledLocks.set(tabId, state);
  notifyFencedListeners();
}

/** Whether a chat is being moved, runs on another device, or may; null when it is free. */
export function sourceLockState(tabId: string): "moving" | "moved" | "unsure" | null {
  return fencedTabs.has(tabId) ? settledLocks.get(tabId) ?? "moving" : null;
}

export function useSourceLockState(tabId: string) {
  return useSyncExternalStore(subscribeFencedTabs, () => sourceLockState(tabId), () => sourceLockState(tabId));
}

/** What to say of a chat whose lock stayed, and the lock's name; null while it is free or being moved. */
export function settledSourceLock(tabId: string): { message: string; lockedBy: string } | null {
  const lockedBy = fencedTabs.get(tabId);
  return lockedBy && settledLocks.has(tabId) ? { message: ALREADY_MOVED, lockedBy } : null;
}

/** Returns true while `tabId` is fenced for an active or pending cross-device handoff. */
export function isSourceTabFenced(tabId: string): boolean {
  return fencedTabs.has(tabId);
}

export function subscribeFencedTabs(listener: () => void): () => void {
  fencedListeners.add(listener);
  return () => {
    fencedListeners.delete(listener);
  };
}

/** Unfences the source tab when the user cancels out of an anti-clobber conflict prompt. */
export function cancelCrossDeviceHandoffConflict(tabId: string, sessionId?: string): void {
  const existingOpId = fencedTabs.get(tabId);
  const source = fencedSources.get(tabId);
  unfenceSourceTab(tabId);
  if (existingOpId && source) {
    void callBackendHandoffFence(source, "unfence", existingOpId);
  } else if (existingOpId && sessionId && typeof invoke === "function") {
    void invoke("sessions_handoff_fence", {
      sessionId,
      tabId,
      op: "unfence",
      handoffId: existingOpId,
    }).catch(() => undefined);
  }
}

const ALREADY_MOVED = "This chat was already moved to another device, or a move stopped half way. If it runs there, go on there: two copies working at once can undo each other.";

/** The source chat stays locked after this failure: `lockedBy` names the lock, for `unlockSourceChat`. */
export class SourceChatLockedError extends Error {
  constructor(message: string, readonly lockedBy: string) {
    super(message);
    this.name = "SourceChatLockedError";
  }
}

/** The lock a runtime refused a second move for: the id at the end of its words, or quoted in an older one's. */
function lockNamedIn(err: unknown): string | null {
  const text = err instanceof Error ? err.message : String(err);
  return /fenced by handoff '([^']+)'/.exec(text)?.[1] ?? /\[((?:fence|handoff)-[\w-]+)\]\s*$/.exec(text)?.[1] ?? null;
}

/**
 * Take the lock off a chat that was moved, or whose move stopped half way, because the person wants
 * to go on here. The other device keeps whatever it has.
 */
export async function unlockSourceChat(source: HandoffSource, lockedBy: string): Promise<void> {
  if (!windowOnlyLocks.has(source.tabId) && !(await callBackendHandoffFence(source, "unfence", lockedBy))) {
    throw new Error("This chat could not be unlocked, because its computer did not answer. Try again.");
  }
  unfenceSourceTab(source.tabId);
}

/** The agent certainly does not run on the other device. */
class NotStartedThereError extends Error {}

/** Take away the chat made on the other device when it cannot go on there: nobody would know of it. */
async function notStarted(client: WorkspaceRpcClient, created: { sessionId?: string | null; tabId?: string | null }, message: string): Promise<never> {
  if (created.sessionId && typeof client.closeAgentTab === "function") {
    try {
      await client.closeAgentTab(created.sessionId, created.tabId ?? undefined, true);
    } catch {
      /* It keeps an idle chat; the reason below matters more. */
    }
  }
  throw new NotStartedThereError(message);
}

// ---- Helpers ---------------------------------------------------------------

export function sourceTargetToken(source: HandoffSource): string {
  if (source.kind === "local") return "local";
  if (source.kind === "machine") return `machine:${source.machineId}`;
  return `cloud:${source.orgId}:${source.workspaceId}`;
}

export function sourceOriginLabel(source: HandoffSource): string {
  if (source.kind === "local") return ThisComputer;
  if (source.kind === "machine") return source.machineName;
  return source.workspaceName;
}

function toTransferSource(source: HandoffSource): TransferSource {
  if (source.kind === "local") {
    return {
      kind: "local",
      path: source.path,
      projectName: source.projectName,
      branch: source.branch,
      sessionId: source.sessionId,
      tabId: source.tabId,
    };
  }
  if (source.kind === "machine") {
    return {
      kind: "machine",
      machineId: source.machineId,
      machineName: source.machineName,
      projectId: source.projectId,
      projectName: source.projectName,
      branch: source.branch,
      sessionId: source.sessionId,
      tabId: source.tabId,
      client: source.client,
    };
  }
  return {
    kind: "cloud",
    orgId: source.orgId,
    workspaceId: source.workspaceId,
    workspaceName: source.workspaceName,
    projectName: source.projectName,
    branch: source.branch,
    sessionId: source.sessionId,
    tabId: source.tabId,
    client: source.client,
  };
}

function abortError(): Error {
  const err = new Error("Handoff cancelled.");
  err.name = "AbortError";
  return err;
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

async function stopActiveSourceTurn(source: HandoffSource): Promise<void> {
  if (source.stopSourceTab) {
    await source.stopSourceTab();
  } else if (source.kind === "local") {
    await agent.stop(source.sessionId, source.tabId);
    return;
  } else if (typeof source.client.closeAgentTab === "function") {
    await source.client.closeAgentTab(source.sessionId, source.tabId, false);
  }

  if (source.kind === "local") return;

  // For remote machine/cloud sources, confirm the tab is no longer actively executing
  // before transferring workspace state; fail closed on query errors or timeout.
  if (typeof source.client.listAgentTabs === "function") {
    const deadline = Date.now() + 6_000;
    while (true) {
      const tabs = await source.client.listAgentTabs();
      if (!Array.isArray(tabs)) {
        throw new Error("Could not verify that the remote source tab stopped before transfer.");
      }
      const current = tabs.find((t) => t.tabId === source.tabId && t.sessionId === source.sessionId);
      if (!current || current.status !== "in_progress") return;
      if (Date.now() >= deadline) {
        throw new Error("Remote source tab is still running after stop request; aborting handoff to prevent concurrent edits.");
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/**
 * Scrub credentials (PEM keys, provider tokens, Bearer/Basic headers, AWS keys,
 * and both JSON/escaped-JSON structured fields and unquoted key/value assignments)
 * before sending continuation prompts or session titles across devices or providers.
 */
export function scrubHandoffPromptText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|lin_api_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
      "[REDACTED_SECRET]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "Bearer [REDACTED_TOKEN]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, "Basic [REDACTED_TOKEN]")
    // Escaped JSON key-value pairs inside serialized strings: \"password\": \"...\"
    .replace(
      /(\\"[A-Za-z0-9_.-]*(?:secret|token|api[_-]?key|password|passwd|private[_-]?key|authorization|credential)[A-Za-z0-9_.-]*\\"\s*:\s*)\\"(?:[^"\\]|\\.)*\\"/gi,
      '$1\\"[REDACTED]\\"',
    )
    // JSON / structured double-quoted key-value pairs: "api_key": "...", "password": "...", "access_token": "..."
    .replace(
      /("(?:[A-Za-z0-9_.-]*(?:secret|token|api[_-]?key|password|passwd|private[_-]?key|authorization|credential))[A-Za-z0-9_.-]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"[REDACTED]"',
    )
    // Single-quoted structured key-value pairs
    .replace(
      /('(?:[A-Za-z0-9_.-]*(?:secret|token|api[_-]?key|password|passwd|private[_-]?key|authorization|credential))[A-Za-z0-9_.-]*'\s*:\s*)'(?:[^'\\]|\\.)*'/gi,
      "$1'[REDACTED]'",
    )
    // Unquoted / env-style key=value or key: value assignments (including AWS_SECRET_ACCESS_KEY=...)
    .replace(
      /(\b[A-Za-z0-9_.-]*(?:secret|token|api[_-]?key|password|passwd|private[_-]?key|credential)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\S+)/gi,
      "$1[REDACTED]",
    );
}

async function callBackendHandoffFence(
  source: HandoffSource,
  op: "tryFence" | "markHandedOff" | "markIndeterminate" | "unfence",
  handoffId: string,
  targetHostId?: string,
): Promise<boolean> {
  if (source.kind === "local") {
    if (typeof invoke !== "function") return false;
    try {
      await invoke("sessions_handoff_fence", {
        sessionId: source.sessionId,
        tabId: source.tabId,
        op,
        handoffId,
        ...(targetHostId ? { targetHostId } : {}),
      });
      return true;
    } catch (err) {
      if (isCommandUnavailableError(err)) return false;
      if (op === "tryFence") throw err;
      return false;
    }
  }

  // Remote machine / Cloud VM source: acquire authoritative fence on the source runtime.
  if (typeof source.client.handoffFence !== "function") return false;
  try {
    await source.client.handoffFence({
      sessionId: source.sessionId,
      tabId: source.tabId,
      op,
      handoffId,
      ...(targetHostId ? { targetHostId } : {}),
    });
    return true;
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err).toLowerCase();
    if (
      msg.includes("method_not_found") ||
      msg.includes("capability_not_granted") ||
      isCommandUnavailableError(err)
    ) {
      return false;
    }
    if (op === "tryFence") throw err;
    return false;
  }
}

const DEFINITIVE_PRE_LAUNCH_RPC_CODES = new Set([
  "capability_not_granted",
  "not_found",
  "invalid_params",
  "invalid_arguments",
  "forbidden",
  "method_not_found",
  "unsupported",
  "unauthorized",
]);

function isDefinitivePreLaunchRejection(err: unknown): boolean {
  if (err instanceof NotStartedThereError) return true;
  if (err && typeof err === "object" && "code" in err) {
    const code = String((err as { code?: unknown }).code ?? "").toLowerCase();
    if (DEFINITIVE_PRE_LAUNCH_RPC_CODES.has(code)) return true;
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return (
    msg.includes("capability_not_granted") ||
    msg.includes("not_found") ||
    msg.includes("invalid_params") ||
    msg.includes("forbidden") ||
    msg.includes("not available") ||
    msg.includes("not connected") ||
    msg.includes("does not expose") ||
    msg.includes("update required") ||
    msg.includes("wrong checkout")
  );
}

interface BackendHandoffResponse {
  status?: "completed" | "conflict";
  targetToken?: string;
  targetLabel?: string;
  destinationKind?: "local" | "machine" | "cloud";
  sessionId?: string | null;
  tabId?: string | null;
  projectName?: string;
  worktreePath?: string;
  branch?: string | null;
  agent?: string;
  model?: string | null;
  effort?: string | null;
  machineId?: string;
  projectId?: string;
  orgId?: string;
  workspaceId?: string;
  conversationCarried?: boolean;
  conflict?: AntiClobberConflict;
}

function isCommandUnavailableError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return (
    msg.includes("unknown command") ||
    msg.includes("command sessions_handoff_device not found") ||
    msg.includes("not found") ||
    msg.includes("unimplemented") ||
    msg.includes("not supported") ||
    msg.includes("__tauri__") ||
    msg.includes("tauri") ||
    msg.includes("not a function")
  );
}

function inferDestinationKind(targetToken: string): "local" | "machine" | "cloud" {
  if (targetToken === "local") return "local";
  if (targetToken.startsWith("cloud:")) return "cloud";
  return "machine";
}

function parseCloudToken(token: string): { orgId: string; workspaceId: string } | null {
  if (!token.startsWith("cloud:")) return null;
  const parts = token.slice("cloud:".length).split(":");
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  return { orgId: parts[0], workspaceId: parts[1] };
}

function parseMachineToken(token: string): string | null {
  if (!token.startsWith("machine:")) return null;
  const id = token.slice("machine:".length);
  return id || null;
}

function navigateToLaunchedSession(params: {
  destinationKind: "local" | "machine" | "cloud";
  targetToken: string;
  sessionId: string | null;
  tabId: string | null;
  projectId?: string | null;
}): void {
  const { destinationKind, targetToken, sessionId, tabId, projectId } = params;
  if (!sessionId) return;
  if (destinationKind === "local") {
    selectSession(sessionId);
    if (tabId) selectSessionTab(sessionId, { kind: "agent", id: tabId });
    return;
  }
  if (destinationKind === "machine") {
    const machineId = parseMachineToken(targetToken);
    if (machineId && projectId) {
      const key = machineSessionKey(machineId, projectId, sessionId);
      selectCloudSession(key);
      if (tabId) selectSessionTab(key, { kind: "agent", id: tabId });
    }
    return;
  }
  const cloud = parseCloudToken(targetToken);
  if (cloud) {
    const key = cloudSessionKey(cloud.orgId, cloud.workspaceId, sessionId);
    selectCloudSession(key);
    if (tabId) selectSessionTab(key, { kind: "agent", id: tabId });
  }
}

async function buildContinuationPromptForHandoff(
  source: HandoffSource,
  contextMode: HandoffContextMode,
  outcome: TransferOutcome,
): Promise<string | null> {
  try {
    const ctx =
      source.kind === "local"
        ? await agent.prepareContinuation(source.sessionId, source.tabId, contextMode === "focused")
        : await source.client.prepareContinuation(source.sessionId, source.tabId);
    const hasFull = Boolean(ctx.transcriptPath || ctx.conversation?.trim());
    const effectiveMode: HandoffContextMode =
      contextMode === "full" && hasFull ? "full" : "focused";
    const built = continuationPrompt(ctx, effectiveMode);
    if (built?.trim()) {
      const header = outcome.hasUncommitted
        ? `Continued from ${sourceOriginLabel(source)} with unpushed commits and uncommitted changes.`
        : `Continued from ${sourceOriginLabel(source)} with synced workspace state.`;
      return scrubHandoffPromptText(`${header}\n\n${built}`);
    }
  } catch {
    // Fall back to the prompt captured by transferProject if available.
  }
  const fallback = outcome.continuationPrompt?.trim() || null;
  return fallback ? scrubHandoffPromptText(fallback) : null;
}

async function launchDestinationSession(params: {
  source: HandoffSource;
  destination: TransferDestination;
  outcome: TransferOutcome;
  effectiveAgent: string;
  effectiveModel: string | null;
  effectiveEffort: string | null;
  prompt: string | null;
}): Promise<{ sessionId: string | null; tabId: string | null }> {
  const {
    source,
    destination,
    outcome,
    effectiveAgent,
    effectiveModel,
    effectiveEffort,
    prompt,
  } = params;
  const title = scrubHandoffPromptText(source.title?.trim() || outcome.projectName);
  // Older chats have none, or Claude's own word for asking every time, which a machine refuses.
  const mode = !source.permissionMode || source.permissionMode === "default" ? "manual" : source.permissionMode;

  if (destination.kind === "local") {
    const projectPath = outcome.localProjectPath;
    if (!projectPath) {
      throw new Error("Local handoff destination path was not returned after transfer.");
    }
    const created = await api.createSession({
      projectPath,
      cwd: outcome.worktreePath,
      title,
      useWorktree: false,
      onMain: true,
      tab: {
        harness: effectiveAgent,
        model: effectiveModel ?? "",
        effort: effectiveEffort,
        permissionMode: mode,
      },
    });
    if (!created?.id) {
      throw new Error("Failed to create continued session on local destination.");
    }
    upsertSession(created);
    selectSession(created.id);
    const firstTab = created.tabs?.[0] ?? null;
    if (!firstTab?.id) {
      throw new Error("Created local session did not include an active agent tab.");
    }
    selectSessionTab(created.id, { kind: "agent", id: firstTab.id });
    if (prompt) {
      const sent = await agent.send(created.id, firstTab.id, prompt, undefined, true);
      for (const ev of sent?.events ?? []) applyEvent(ev);
    }
    return { sessionId: created.id, tabId: firstTab.id };
  }

  if (destination.kind === "machine") {
    const projectId = outcome.machineProject?.projectId ?? destination.targetProjectId ?? null;
    if (!projectId || typeof destination.client.createAgentTab !== "function") {
      throw new Error("Destination machine does not expose remote session creation for this project.");
    }
    const launchInTransferredCheckout = Boolean(outcome.worktreePath);
    const supportsExplicitCwd =
      typeof destination.client.hasCapability !== "function" ||
      destination.client.hasCapability("session-cwd/1");
    const deferPromptForCwdCheck = launchInTransferredCheckout && !supportsExplicitCwd;
    const created = await destination.client.createAgentTab({
      agent: effectiveAgent,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      mode,
      title,
      ...(prompt && !deferPromptForCwdCheck ? { prompt } : {}),
      useWorktree: launchInTransferredCheckout ? false : !outcome.hasUncommitted,
      ...(launchInTransferredCheckout && supportsExplicitCwd ? { cwd: outcome.worktreePath } : {}),
      ...(outcome.branch ? { baseRef: outcome.branch } : {}),
      projectId,
    });
    if (created?.startError) await notStarted(destination.client, created, created.startError);
    if (!created?.sessionId) {
      throw new Error("Destination machine did not return a created session ID.");
    }
    if (deferPromptForCwdCheck) {
      const actualCwd = (created.session as { cwd?: string } | undefined)?.cwd;
      if (actualCwd && actualCwd !== outcome.worktreePath) {
        await notStarted(
          destination.client,
          created,
          `Destination runtime does not support explicit checkout routing (update required); refusing to send continuation prompt in wrong checkout (${actualCwd}).`,
        );
      }
      if (prompt && created.tabId && typeof destination.client.mutate === "function") {
        const requestId = `handoff-${crypto.randomUUID().replace(/-/g, "")}`;
        await destination.client.mutate("session.send", {
          sessionId: created.sessionId,
          tabId: created.tabId,
          text: prompt,
        }, requestId);
      }
    }
    const key = machineSessionKey(destination.machineId, projectId, created.sessionId);
    selectCloudSession(key);
    if (created.tabId) {
      selectSessionTab(key, { kind: "agent", id: created.tabId });
    }
    return { sessionId: created.sessionId, tabId: created.tabId ?? null };
  }

  // Cloud destination
  if (typeof destination.client.createAgentTab !== "function") {
    throw new Error("Destination cloud VM does not expose remote session creation.");
  }
  const cloudItem = findCloudWorkspace(getCloudCatalog(), destination.orgId, destination.workspaceId);
  const repoIdentity = cloudItem?.workspace.repositories?.[0]?.identity ?? undefined;
  const launchInTransferredCheckout = Boolean(outcome.worktreePath);
  const supportsExplicitCwd =
    typeof destination.client.hasCapability !== "function" ||
    destination.client.hasCapability("session-cwd/1");
  const deferPromptForCwdCheck = launchInTransferredCheckout && !supportsExplicitCwd;
  const created = await destination.client.createAgentTab({
    agent: effectiveAgent,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveEffort ? { effort: effectiveEffort } : {}),
    mode,
    title,
    ...(prompt && !deferPromptForCwdCheck ? { prompt } : {}),
    useWorktree: launchInTransferredCheckout ? false : !outcome.hasUncommitted,
    ...(launchInTransferredCheckout && supportsExplicitCwd ? { cwd: outcome.worktreePath } : {}),
    ...(outcome.branch ? { baseRef: outcome.branch } : {}),
    ...(repoIdentity ? { repositoryIdentity: repoIdentity } : {}),
  } as Parameters<typeof destination.client.createAgentTab>[0]);
  if (created?.startError) await notStarted(destination.client, created, created.startError);
  if (!created?.sessionId) {
    throw new Error("Destination cloud VM did not return a created session ID.");
  }
  if (deferPromptForCwdCheck) {
    const actualCwd = (created.session as { cwd?: string } | undefined)?.cwd;
    if (actualCwd && actualCwd !== outcome.worktreePath) {
      await notStarted(
        destination.client,
        created,
        `Destination cloud VM runtime does not support explicit checkout routing (update required); refusing to send continuation prompt in wrong checkout (${actualCwd}).`,
      );
    }
    if (prompt && created.tabId && typeof destination.client.mutate === "function") {
      const requestId = `handoff-${crypto.randomUUID().replace(/-/g, "")}`;
      await destination.client.mutate("session.send", {
        sessionId: created.sessionId,
        tabId: created.tabId,
        text: prompt,
      }, requestId);
    }
  }
  const key = cloudSessionKey(destination.orgId, destination.workspaceId, created.sessionId);
  selectCloudSession(key);
  if (created.tabId) {
    selectSessionTab(key, { kind: "agent", id: created.tabId });
  }
  return { sessionId: created.sessionId, tabId: created.tabId ?? null };
}

function mapTransferProgress(
  progress: TransferProgress,
  resolvedTarget: string,
  resolvedLabel: string,
): HandoffProgress {
  return {
    phase: "transferring",
    message: progress.message,
    percent: progress.percent,
    resolvedTarget,
    resolvedLabel,
  };
}

/**
 * 1-click live session handoff across Local, Paired Machines, and Cloud VMs:
 * 1. Fences the source tab (stops active turn & blocks concurrent edits).
 * 2. Resolves `"auto"` via live fleet placement telemetry.
 * 3. Uses backend `sessions_handoff_device` when available, or orchestrates
 *    `transferProject` (with `includeSessionArtifacts: true`, `includeConversation: true`,
 *    and anti-clobber conflict detection) + immediate destination live session launch.
 */
export async function continueSessionOnDevice(
  opts: CrossDeviceHandoffOptions,
): Promise<CrossDeviceHandoffResult> {
  const {
    source,
    contextMode = "focused",
    forceOverwrite = false,
    expectedTargetFingerprint = null,
    signal,
    onProgress,
  } = opts;

  const emit = (progress: HandoffProgress) => {
    onProgress?.(progress);
  };

  const switchedAgent = Boolean(opts.targetAgent && opts.targetAgent !== source.currentAgent);
  const effectiveAgent = opts.targetAgent?.trim() || source.currentAgent;
  const effectiveModel =
    opts.targetModel !== undefined
      ? opts.targetModel
      : switchedAgent
        ? null
        : (source.currentModel ?? null);
  const effectiveEffort =
    opts.targetEffort !== undefined
      ? opts.targetEffort
      : switchedAgent
        ? null
        : (source.currentEffort ?? null);

  let keepFenced = false;
  let ownsFence = false;
  let backendFenceAcquired = false;
  let fenceOpId: string | undefined;

  try {
    checkAborted(signal);

    // Step 1: Acquire exclusive source-tab fence & confirm stop of active turn
    emit({
      phase: "fencing",
      message: "Pausing source session and fencing edits…",
      percent: 8,
    });
    if (forceOverwrite && isSourceTabFenced(source.tabId)) {
      // Re-entry after an explicit anti-clobber conflict confirmation reuses the pending conflict fence.
      fenceOpId = fencedTabs.get(source.tabId);
      ownsFence = Boolean(fenceOpId);
      backendFenceAcquired = Boolean(fenceOpId);
    } else {
      fenceOpId = tryAcquireSourceTabFence(source.tabId);
      ownsFence = true;
      fencedSources.set(source.tabId, source);
      try {
        backendFenceAcquired = await callBackendHandoffFence(source, "tryFence", fenceOpId, opts.target);
      } catch (refused) {
        const lockedBy = lockNamedIn(refused);
        if (!lockedBy) throw refused;
        keepFenced = true;
        settleSourceLock(source.tabId, "unsure", lockedBy);
        throw new SourceChatLockedError(ALREADY_MOVED, lockedBy);
      }
      if (!backendFenceAcquired) windowOnlyLocks.add(source.tabId);
    }
    await stopActiveSourceTurn(source);
    checkAborted(signal);

    // Step 2: Resolve target device ("auto" -> fleet placement scorer)
    const ownToken = sourceTargetToken(source);
    let resolvedTargetToken = opts.target;
    let resolvedLabel = opts.target;
    let placementExplanation: string | undefined;

    if (opts.target === "auto") {
      emit({
        phase: "resolving",
        message: "Selecting best available device…",
        percent: 16,
      });
      const preview =
        opts.placementPreview &&
        opts.placementPreview.recommendedTarget &&
        opts.placementPreview.recommendedTarget !== ownToken
          ? opts.placementPreview
          : await fetchFleetPlacementPreview({
              requiredAgent: effectiveAgent,
              excludeTargets: [ownToken],
            });
      checkAborted(signal);
      if (!preview.recommendedTarget) {
        throw new Error(preview.explanation || "No eligible device is available for handoff.");
      }
      resolvedTargetToken = preview.recommendedTarget;
      const winner = preview.candidates.find(
        (candidate) =>
          candidate.targetToken === preview.recommendedTarget ||
          candidate.hostId === preview.recommendedHostId,
      );
      resolvedLabel = winner?.label ?? resolvedTargetToken;
      placementExplanation = preview.explanation;
    }

    const transferSource = toTransferSource(source);
    const availableTargets = listTransferTargets(transferSource);
    const matchedTarget: TransferTarget | undefined = availableTargets.find(
      (candidate) => candidate.id === resolvedTargetToken,
    );
    if (matchedTarget) {
      resolvedLabel = matchedTarget.name;
    }

    emit({
      phase: "resolving",
      message: `Preparing handoff to ${resolvedLabel}…`,
      percent: 20,
      resolvedTarget: resolvedTargetToken,
      resolvedLabel,
    });

    // Step 3: Attempt backend single-command handoff if available
    if (typeof invoke === "function") {
      try {
        const backendResult = await invoke<BackendHandoffResponse | null>(
          "sessions_handoff_device",
          {
            sessionId: source.sessionId,
            tabId: source.tabId,
            sourceTarget: ownToken,
            target: resolvedTargetToken,
            targetAgent: effectiveAgent,
            targetModel: effectiveModel,
            targetEffort: effectiveEffort,
            contextMode,
            includeSessionArtifacts: true,
            includeConversation: true,
            forceOverwrite,
            expectedTargetFingerprint,
          },
        );
        checkAborted(signal);
        if (backendResult && typeof backendResult === "object") {
          if (backendResult.status === "conflict" && backendResult.conflict) {
            keepFenced = true;
            emit({
              phase: "conflict",
              message: backendResult.conflict.reason,
              resolvedTarget: resolvedTargetToken,
              resolvedLabel,
            });
            return {
              status: "conflict",
              targetToken: backendResult.targetToken ?? resolvedTargetToken,
              targetLabel: backendResult.targetLabel ?? resolvedLabel,
              conflict: backendResult.conflict,
              fencedSourceTabId: source.tabId,
            };
          }
          if (backendResult.status === "completed" || backendResult.sessionId || backendResult.worktreePath) {
            const destinationKind =
              backendResult.destinationKind ?? inferDestinationKind(resolvedTargetToken);
            const finalTarget = backendResult.targetToken ?? resolvedTargetToken;
            const finalLabel = backendResult.targetLabel ?? resolvedLabel;
            navigateToLaunchedSession({
              destinationKind,
              targetToken: finalTarget,
              sessionId: backendResult.sessionId ?? null,
              tabId: backendResult.tabId ?? null,
              projectId: backendResult.projectId ?? matchedTarget?.existingProject?.projectId ?? null,
            });
            keepFenced = true;
            settleSourceLock(source.tabId, "moved");
            emit({
              phase: "done",
              message: `Continued session on ${finalLabel}`,
              percent: 100,
              resolvedTarget: finalTarget,
              resolvedLabel: finalLabel,
            });
            return {
              status: "completed",
              targetToken: finalTarget,
              targetLabel: finalLabel,
              destinationKind,
              sessionId: backendResult.sessionId ?? null,
              tabId: backendResult.tabId ?? null,
              projectName: backendResult.projectName ?? source.projectName,
              worktreePath: backendResult.worktreePath ?? "",
              branch: backendResult.branch ?? source.branch ?? null,
              agent: backendResult.agent ?? effectiveAgent,
              model: backendResult.model ?? effectiveModel,
              effort: backendResult.effort ?? effectiveEffort,
              fencedSourceTabId: source.tabId,
              usedBackendCommand: true,
              conversationCarried: backendResult.conversationCarried ?? true,
              ...(placementExplanation ? { placementExplanation } : {}),
            };
          }
        }
      } catch (err) {
        const conflict = parseAntiClobberConflict(err);
        if (conflict) {
          keepFenced = true;
          emit({
            phase: "conflict",
            message: conflict.reason,
            resolvedTarget: resolvedTargetToken,
            resolvedLabel,
          });
          return {
            status: "conflict",
            targetToken: resolvedTargetToken,
            targetLabel: resolvedLabel,
            conflict,
            fencedSourceTabId: source.tabId,
          };
        }
        if (!isCommandUnavailableError(err)) {
          throw err;
        }
        // Backend command not present: continue cleanly with client-orchestrated handoff.
      }
    }

    // Step 4: Client-orchestrated transfer + immediate destination launch
    if (!matchedTarget || !matchedTarget.available || !matchedTarget.destination) {
      throw new Error(
        matchedTarget?.reason || `Destination device "${resolvedLabel}" is not connected or does not support transfers.`,
      );
    }

    const destination: TransferDestination = {
      ...matchedTarget.destination,
      // Default to an isolated worktree when applying into an existing repository
      // so unrelated branches or unpushed commits are never displaced unless the user
      // explicitly confirmed an overwrite against the exact inspected fingerprint.
      createWorktree: !forceOverwrite,
      ...(forceOverwrite ? { forceOverwrite: true } : {}),
      ...(expectedTargetFingerprint !== null ? { expectedTargetFingerprint } : {}),
    };

    emit({
      phase: "transferring",
      message: `Transferring workspace & scrubbed session artifacts to ${resolvedLabel}…`,
      percent: 25,
      resolvedTarget: resolvedTargetToken,
      resolvedLabel,
    });

    let outcome: TransferOutcome;
    try {
      outcome = await transferProject({
        source: transferSource,
        destination,
        includeConversation: true,
        includeSessionArtifacts: contextMode === "full",
        skipHandoffNavigation: true,
        signal,
        onProgress: (progress) => {
          emit(mapTransferProgress(progress, resolvedTargetToken, resolvedLabel));
        },
      });
    } catch (err) {
      const conflict = parseAntiClobberConflict(err);
      if (conflict) {
        keepFenced = true;
        emit({
          phase: "conflict",
          message: conflict.reason,
          resolvedTarget: resolvedTargetToken,
          resolvedLabel,
        });
        return {
          status: "conflict",
          targetToken: resolvedTargetToken,
          targetLabel: resolvedLabel,
          conflict,
          fencedSourceTabId: source.tabId,
        };
      }
      throw err;
    }

    checkAborted(signal);

    // Step 5: Launch the continued live session on the destination device
    emit({
      phase: "launching",
      message: `Launching ${effectiveAgent} session on ${resolvedLabel}…`,
      percent: 92,
      resolvedTarget: resolvedTargetToken,
      resolvedLabel,
    });

    const prompt = await buildContinuationPromptForHandoff(source, contextMode, outcome);
    checkAborted(signal);
    let launched: { sessionId: string | null; tabId: string | null };
    try {
      launched = await launchDestinationSession({
        source,
        destination,
        outcome,
        effectiveAgent,
        effectiveModel,
        effectiveEffort,
        prompt,
      });
    } catch (launchErr) {
      if (!isDefinitivePreLaunchRejection(launchErr)) {
        if (backendFenceAcquired && fenceOpId) {
          await callBackendHandoffFence(source, "markIndeterminate", fenceOpId);
        }
        keepFenced = true;
        settleSourceLock(source.tabId, "unsure");
        const why = launchErr instanceof Error ? launchErr.message : String(launchErr);
        const message = `${resolvedLabel} did not say that the chat started, but may have started it. Look there first. This chat stays locked, so that two copies do not work at once. (${why})`;
        throw fenceOpId ? new SourceChatLockedError(message, fenceOpId) : new Error(message);
      }
      const why = launchErr instanceof Error ? launchErr.message : String(launchErr);
      // The copy stays: it can hold the only version of what was merged there.
      throw new Error(`${why.replace(/[.\s]*$/, ".")} The files were already copied to ${resolvedLabel}${outcome.worktreePath ? `, in ${outcome.worktreePath}` : ""}. You can go on in this chat.`);
    }

    keepFenced = true;
    settleSourceLock(source.tabId, "moved");
    if (backendFenceAcquired && fenceOpId) {
      await callBackendHandoffFence(source, "markHandedOff", fenceOpId);
    }
    emit({
      phase: "done",
      message: `Continued session on ${resolvedLabel}`,
      percent: 100,
      resolvedTarget: resolvedTargetToken,
      resolvedLabel,
    });

    return {
      status: "completed",
      targetToken: resolvedTargetToken,
      targetLabel: resolvedLabel,
      destinationKind: outcome.destinationKind,
      sessionId: launched.sessionId,
      tabId: launched.tabId,
      projectName: outcome.projectName,
      worktreePath: outcome.worktreePath,
      branch: outcome.branch,
      agent: effectiveAgent,
      model: effectiveModel,
      effort: effectiveEffort,
      fencedSourceTabId: source.tabId,
      usedBackendCommand: false,
      conversationCarried: Boolean(prompt || outcome.conversationCarried),
      ...(placementExplanation ? { placementExplanation } : {}),
    };
  } finally {
    if (ownsFence && !keepFenced && fenceOpId) {
      unfenceSourceTab(source.tabId, fenceOpId);
      if (backendFenceAcquired) {
        void callBackendHandoffFence(source, "unfence", fenceOpId);
      }
    }
  }
}
