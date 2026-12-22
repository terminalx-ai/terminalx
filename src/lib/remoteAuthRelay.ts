import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type {
  AuthGrantApplyResult,
  AuthGrantRevokeResult,
  AuthRelayCallbackParams,
  AuthRelayCli,
  AuthRelayFlow,
  AuthRelayStartResult,
  SealedEphemeralGrant,
  WorkspaceRpcClient,
} from "@terminalx/portable/workspace";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { liveMachineClient } from "@/lib/machineCatalog";
import { registerRemoteAuthRelay, type RemoteAuthRelayResult } from "@/lib/recovery";
import { parseMachineKey } from "@/types/target";

/**
 * Zero-terminal subscription auth for paired SSH machines (`auth-relay/1`).
 *
 * - **Path A**: One-shot state-swapped OAuth callback relay over the existing
 *   E2EE `WorkspaceRpcClient` channel (never exposes remote localhost ports).
 * - **Path B (opt-in)**: Ephemeral short-lived access-token grant lending into
 *   remote `/dev/shm` / `0700` tmpfs (strictly strips refresh tokens).
 */

export const REMOTE_AUTH_RELAY_CLIS: readonly AuthRelayCli[] = [
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "opencode",
  "copilot",
  "kimi",
];

export function isRemoteAuthRelayCli(value: string): value is AuthRelayCli {
  return (REMOTE_AUTH_RELAY_CLIS as readonly string[]).includes(value);
}

/** Detect unauthenticated / expired-login errors reported by a paired machine. */
const UNAUTH_PATTERNS = [
  /\bsign[_\s-]?in[_\s-]?required\b/i,
  /\bsigned[_\s-]?out\b/i,
  /\bauth[_\s-]?failed\b/i,
  /\bunauthenticated\b/i,
  /\bunauthorized\b/i,
  /\bnot logged in\b/i,
  /\bnot authenticated\b/i,
  /\bplease log ?in\b/i,
  /\bsession expired\b/i,
  /\btoken expired\b/i,
  /\b401\b/,
];

export function isUnauthenticatedMachineError(message: string | null | undefined): boolean {
  if (!message) return false;
  return UNAUTH_PATTERNS.some((pattern) => pattern.test(message));
}

// ------------------------------------------------ Paired-machine alert store

export interface PairedMachineAuthAlert {
  machineId: string;
  machineName: string;
  cli: AuthRelayCli;
  reason: string;
  reportedAt: number;
}

let alerts: PairedMachineAuthAlert[] = [];
const listeners = new Set<() => void>();

function notify() {
  for (const listener of [...listeners]) listener();
}

export function subscribePairedMachineAuthAlerts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPairedMachineAuthAlerts(cli?: string): PairedMachineAuthAlert[] {
  if (!cli) return alerts;
  return alerts.filter((alert) => alert.cli === cli);
}

export function usePairedMachineAuthAlerts(cli?: string): PairedMachineAuthAlert[] {
  const all = useSyncExternalStore(subscribePairedMachineAuthAlerts, () => alerts, () => alerts);
  return cli ? all.filter((alert) => alert.cli === cli) : all;
}

/** Record an unauthenticated error reported by a paired machine for `cli`. */
export function reportPairedMachineUnauthenticated(alert: {
  machineId: string;
  machineName: string;
  cli: string;
  reason: string;
  reportedAt?: number;
}): boolean {
  if (!isRemoteAuthRelayCli(alert.cli)) return false;
  const next: PairedMachineAuthAlert = {
    machineId: alert.machineId,
    machineName: alert.machineName,
    cli: alert.cli,
    reason: alert.reason.trim() || "Sign in required on this paired machine.",
    reportedAt: alert.reportedAt ?? Date.now(),
  };
  const rest = alerts.filter((entry) => !(entry.machineId === next.machineId && entry.cli === next.cli));
  alerts = [next, ...rest];
  notify();
  return true;
}

export function clearPairedMachineUnauthenticated(machineId: string, cli: string): void {
  const next = alerts.filter((entry) => !(entry.machineId === machineId && entry.cli === cli));
  if (next.length === alerts.length) return;
  alerts = next;
  notify();
}

export function resetPairedMachineAuthAlerts(): void {
  if (!alerts.length) return;
  alerts = [];
  notify();
}

// ------------------------------------------------ Tauri desktop bridge types

export interface DesktopRelayStarted {
  relayId: string;
  machineId: string;
  attemptId: string;
  cli: AuthRelayCli;
  flow: AuthRelayFlow;
  browserAuthorizeUrl: string;
  userCode?: string | null;
  expiresInSeconds: number;
}

export type DesktopRelayPoll =
  | { status: "waiting" }
  | { status: "ready"; callback: AuthRelayCallbackParams }
  | { status: "expired" }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

export type RemoteSignInProgress =
  | { phase: "starting" }
  | { phase: "browser"; authorizeUrl: string; flow: AuthRelayFlow; userCode?: string | null; attemptId: string }
  | { phase: "relaying"; attemptId: string }
  | { phase: "completed"; attemptId: string }
  | { phase: "cancelled" }
  | { phase: "failed"; message: string };

export interface SignInPairedMachineOptions {
  machineId: string;
  cli: AuthRelayCli;
  accountId?: string;
  signal?: AbortSignal;
  pollIntervalMs?: number;
  onProgress?: (progress: RemoteSignInProgress) => void;
  openBrowser?: (url: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
}

export interface SignInPairedMachineOutcome {
  status: "completed" | "cancelled" | "expired" | "codeExchangePending";
  machineId: string;
  cli: AuthRelayCli;
  attemptId: string;
  authorizeUrl?: string;
  userCode?: string | null;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sleepWithAbort(ms: number, signal: AbortSignal | undefined, sleep: (ms: number) => Promise<void>): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void sleep(ms).then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

const codeExchangeStates = new Map<string, string>();

async function waitForRemoteRelayCompletion(
  client: WorkspaceRpcClient,
  attemptId: string,
  options: { signal?: AbortSignal; pollMs: number; sleep: (ms: number) => Promise<void> },
): Promise<"completed" | "expired" | "cancelled"> {
  for (;;) {
    if (options.signal?.aborted) {
      await client.authRelayCancel(attemptId).catch(() => undefined);
      return "cancelled";
    }
    const status = await client.authRelayStatus({ attemptId });
    if (status.phase === "completed") return "completed";
    if (status.phase === "expired") return "expired";
    if (status.phase === "cancelled") return "cancelled";
    if (status.phase === "failed") {
      throw new Error(status.error ?? "Remote sign-in failed.");
    }
    await sleepWithAbort(options.pollMs, options.signal, options.sleep);
  }
}

// ------------------------------------------------ Path A: State-swapped relay

/**
 * 1-click **"Sign in from this computer"** (Path A):
 * Starts headless CLI login on the paired machine over E2EE RPC, swaps the
 * CSRF `state` into a desktop-owned one-shot loopback listener, opens the
 * browser locally, validates the returning callback, restores the original
 * remote `state`, and relays ONLY the validated callback back over E2EE RPC.
 */
export async function signInPairedMachineFromThisComputer(
  client: WorkspaceRpcClient,
  options: SignInPairedMachineOptions,
): Promise<SignInPairedMachineOutcome> {
  if (!client.hasCapability("auth-relay/1")) {
    throw new Error("This paired machine needs a newer TerminalX runtime for zero-terminal sign-in (auth-relay/1).");
  }

  const pollMs = options.pollIntervalMs ?? 300;
  const openBrowser = options.openBrowser ?? ((url: string) => openExternalWebUrl(url));
  const sleep = options.sleep ?? defaultSleep;

  options.onProgress?.({ phase: "starting" });

  let remoteStart: AuthRelayStartResult;
  try {
    remoteStart = await client.authRelayStart({
      cli: options.cli,
      ...(options.accountId ? { accountId: options.accountId } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.onProgress?.({ phase: "failed", message });
    throw error;
  }

  let desktop: DesktopRelayStarted;
  try {
    desktop = await invoke<DesktopRelayStarted>("agent_accounts_remote_relay_begin", {
      request: { machineId: options.machineId, remoteStart },
    });
  } catch (error) {
    await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    options.onProgress?.({ phase: "failed", message });
    throw error;
  }

  options.onProgress?.({
    phase: "browser",
    authorizeUrl: desktop.browserAuthorizeUrl,
    flow: desktop.flow,
    userCode: desktop.userCode ?? null,
    attemptId: remoteStart.attemptId,
  });

  try {
    await openBrowser(desktop.browserAuthorizeUrl);
  } catch (error) {
    await Promise.allSettled([
      invoke("agent_accounts_remote_relay_cancel", { relayId: desktop.relayId }),
      client.authRelayCancel(remoteStart.attemptId),
    ]);
    const message = error instanceof Error ? error.message : String(error);
    options.onProgress?.({ phase: "failed", message });
    throw error;
  }

  // Code-exchange flow (e.g. Antigravity official website code paste): retain attempt-bound
  // remoteState so `completePairedMachineCodeExchange` can satisfy server state validation.
  if (desktop.flow === "codeExchange") {
    if (remoteStart.remoteState) {
      codeExchangeStates.set(remoteStart.attemptId, remoteStart.remoteState);
    }
    return {
      status: "codeExchangePending",
      machineId: options.machineId,
      cli: options.cli,
      attemptId: remoteStart.attemptId,
      authorizeUrl: desktop.browserAuthorizeUrl,
    };
  }

  // Device-code flow: poll remote `auth.relayStatus` until completed/expired/cancelled.
  if (desktop.flow === "deviceCode") {
    try {
      for (;;) {
        if (options.signal?.aborted) {
          await Promise.allSettled([
            invoke("agent_accounts_remote_relay_cancel", { relayId: desktop.relayId }),
            client.authRelayCancel(remoteStart.attemptId),
          ]);
          options.onProgress?.({ phase: "cancelled" });
          return { status: "cancelled", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
        }
        const status = await client.authRelayStatus({ attemptId: remoteStart.attemptId });
        if (status.phase === "completed") {
          await invoke("agent_accounts_remote_relay_cancel", { relayId: desktop.relayId }).catch(() => undefined);
          clearPairedMachineUnauthenticated(options.machineId, options.cli);
          options.onProgress?.({ phase: "completed", attemptId: remoteStart.attemptId });
          return { status: "completed", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
        }
        if (status.phase === "expired") {
          await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
          options.onProgress?.({ phase: "failed", message: "Remote sign-in expired." });
          return { status: "expired", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
        }
        if (status.phase === "cancelled") {
          options.onProgress?.({ phase: "cancelled" });
          return { status: "cancelled", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
        }
        if (status.phase === "failed") {
          const message = status.error ?? "Remote sign-in failed.";
          await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
          options.onProgress?.({ phase: "failed", message });
          throw new Error(message);
        }
        await sleepWithAbort(pollMs, options.signal, sleep);
      }
    } finally {
      await invoke("agent_accounts_remote_relay_cancel", { relayId: desktop.relayId }).catch(() => undefined);
    }
  }

  // OAuth loopback flow: wait for desktop one-shot listener to validate callback & restore remote state.
  try {
    for (;;) {
      if (options.signal?.aborted) {
        await Promise.allSettled([
          invoke("agent_accounts_remote_relay_cancel", { relayId: desktop.relayId }),
          client.authRelayCancel(remoteStart.attemptId),
        ]);
        options.onProgress?.({ phase: "cancelled" });
        return { status: "cancelled", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
      }

      const poll = await invoke<DesktopRelayPoll>("agent_accounts_remote_relay_poll", {
        relayId: desktop.relayId,
      });
      if (poll.status === "ready") {
        options.onProgress?.({ phase: "relaying", attemptId: remoteStart.attemptId });
        const relayed = await client.authRelayCallback(poll.callback);
        if (relayed.phase === "failed") {
          const message = "Paired machine rejected the relayed sign-in callback.";
          await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
          options.onProgress?.({ phase: "failed", message });
          throw new Error(message);
        }
        if (relayed.phase === "relaying") {
          const finalStatus = await waitForRemoteRelayCompletion(client, remoteStart.attemptId, {
            signal: options.signal,
            pollMs,
            sleep,
          });
          if (finalStatus === "cancelled") {
            options.onProgress?.({ phase: "cancelled" });
            return { status: "cancelled", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
          }
          if (finalStatus === "expired") {
            await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
            options.onProgress?.({ phase: "failed", message: "Remote sign-in expired." });
            return { status: "expired", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
          }
        }
        clearPairedMachineUnauthenticated(options.machineId, options.cli);
        options.onProgress?.({ phase: "completed", attemptId: remoteStart.attemptId });
        return { status: "completed", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
      }
      if (poll.status === "expired") {
        await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
        options.onProgress?.({ phase: "failed", message: "Remote sign-in expired." });
        return { status: "expired", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
      }
      if (poll.status === "cancelled") {
        await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
        options.onProgress?.({ phase: "cancelled" });
        return { status: "cancelled", machineId: options.machineId, cli: options.cli, attemptId: remoteStart.attemptId };
      }
      if (poll.status === "failed") {
        await client.authRelayCancel(remoteStart.attemptId).catch(() => undefined);
        options.onProgress?.({ phase: "failed", message: poll.message });
        throw new Error(poll.message);
      }
      await sleepWithAbort(pollMs, options.signal, sleep);
    }
  } catch (error) {
    await Promise.allSettled([
      invoke("agent_accounts_remote_relay_cancel", { relayId: desktop.relayId }),
      client.authRelayCancel(remoteStart.attemptId),
    ]);
    const message = error instanceof Error ? error.message : String(error);
    options.onProgress?.({ phase: "failed", message });
    throw error;
  }
}

/** Complete a `codeExchange` relay (e.g. Antigravity website code paste) over E2EE RPC. */
export async function completePairedMachineCodeExchange(
  client: WorkspaceRpcClient,
  params: {
    machineId: string;
    cli: AuthRelayCli;
    attemptId: string;
    exchangeResponse: string;
    remoteState?: string;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    sleep?: (ms: number) => Promise<void>;
  },
) {
  if (!client.hasCapability("auth-relay/1")) {
    throw new Error("This paired machine does not support auth-relay/1.");
  }
  const boundState = params.remoteState ?? codeExchangeStates.get(params.attemptId);
  const result = await client.authRelayCallback({
    attemptId: params.attemptId,
    callbackPath: "/oauth-callback",
    query: boundState ? [["state", boundState]] : [],
    ...(boundState ? { restoredState: boundState } : {}),
    exchangeResponse: params.exchangeResponse.trim(),
  });
  codeExchangeStates.delete(params.attemptId);
  if (result.phase === "failed") {
    throw new Error("Paired machine rejected the sign-in code.");
  }
  if (result.phase === "relaying") {
    const finalStatus = await waitForRemoteRelayCompletion(client, params.attemptId, {
      signal: params.signal,
      pollMs: params.pollIntervalMs ?? 300,
      sleep: params.sleep ?? defaultSleep,
    });
    if (finalStatus !== "completed") {
      return { ...result, phase: finalStatus };
    }
  }
  clearPairedMachineUnauthenticated(params.machineId, params.cli);
  return { ...result, phase: "completed" as const };
}

// ------------------------------------------------ Path B: Opt-in ephemeral grant

const grantEpochs = new Map<string, number>();

function nextGrantEpoch(machineId: string, provider: AuthRelayCli): number {
  const key = `${machineId}:${provider}`;
  const next = Math.max((grantEpochs.get(key) ?? 0) + 1, Math.floor(Date.now() / 1000));
  grantEpochs.set(key, next);
  return next;
}

export interface LendEphemeralGrantOptions {
  machineId: string;
  provider: AuthRelayCli;
  /** Explicit opt-in required: refuses to mint or send unless `true`. */
  optIn: boolean;
  ttlSeconds?: number;
  accountId?: string;
}

/**
 * Opt-in Path B: mint a short-lived sealed access-token grant on this computer
 * (strictly stripping refresh tokens) and apply it into the paired machine's
 * `/dev/shm` / `0700` tmpfs over E2EE RPC.
 */
export async function lendEphemeralAccessGrant(
  client: WorkspaceRpcClient,
  options: LendEphemeralGrantOptions,
): Promise<AuthGrantApplyResult> {
  if (options.optIn !== true) {
    throw new Error("Lending an ephemeral access token requires explicit opt-in.");
  }
  if (!client.hasCapability("auth-relay/1")) {
    throw new Error("This paired machine needs a newer TerminalX runtime for ephemeral grants (auth-relay/1).");
  }
  const keyInfo = await client.authGrantKey();
  if (!keyInfo.tmpfsAvailable) {
    throw new Error("This paired machine has no private tmpfs (/dev/shm or XDG_RUNTIME_DIR) available; refusing persistent disk storage.");
  }
  const ttlSeconds = Math.min(options.ttlSeconds ?? 900, keyInfo.maxTtlSeconds);
  const epoch = nextGrantEpoch(options.machineId, options.provider);

  const prepared = await invoke<{ confirmationId: string }>("agent_accounts_remote_grant_prepare", {
    request: {
      machineId: options.machineId,
      provider: options.provider,
      workspaceId: keyInfo.workspaceId,
      runtimeGeneration: keyInfo.runtimeGeneration,
      recipientPublicKeyB64: keyInfo.grantPublicKeyB64,
      ttlSeconds,
      ...(options.accountId ? { accountId: options.accountId } : {}),
    },
  });

  const sealed = await invoke<SealedEphemeralGrant>("agent_accounts_remote_grant_mint", {
    request: {
      optIn: true,
      confirmationId: prepared.confirmationId,
      machineId: options.machineId,
      provider: options.provider,
      workspaceId: keyInfo.workspaceId,
      runtimeGeneration: keyInfo.runtimeGeneration,
      recipientPublicKeyB64: keyInfo.grantPublicKeyB64,
      epoch,
      ttlSeconds,
      ...(options.accountId ? { accountId: options.accountId } : {}),
    },
  });

  const applied = await client.authGrantApply(sealed);
  clearPairedMachineUnauthenticated(options.machineId, options.provider);
  return applied;
}

export async function revokeEphemeralAccessGrant(
  client: WorkspaceRpcClient,
  provider: AuthRelayCli,
): Promise<AuthGrantRevokeResult> {
  if (!client.hasCapability("auth-relay/1")) {
    throw new Error("This paired machine does not support auth-relay/1.");
  }
  return client.authGrantRevoke(provider);
}

/**
 * Connect Track 1's `auth-relay/1` zero-terminal sign-in flow into Track 2's
 * mid-turn inline re-auth recovery hook (`registerRemoteAuthRelay`), so 401 /
 * expired-token failures on paired SSH machines recover in 1 click without
 * losing chat context.
 */
export function installRemoteAuthRelayBridge(
  resolveClient: (machineId: string) => WorkspaceRpcClient | null = liveMachineClient,
): () => void {
  return registerRemoteAuthRelay(async (request): Promise<RemoteAuthRelayResult> => {
    const machineId = request.machineId ?? parseMachineKey(request.sessionId)?.machineId ?? null;
    if (!machineId) {
      return { status: "failed", message: "No paired machine target found for remote sign-in." };
    }
    if (!isRemoteAuthRelayCli(request.harness)) {
      return { status: "failed", message: `Remote auth relay does not support ${request.harness}.` };
    }
    const client = resolveClient(machineId);
    if (!client) {
      return { status: "failed", message: "Paired machine is not connected right now." };
    }
    try {
      const outcome = await signInPairedMachineFromThisComputer(client, {
        machineId,
        cli: request.harness,
        signal: request.signal,
        onProgress: (progress) => {
          if (progress.phase === "browser") {
            request.onProgress?.({
              attemptId: progress.attemptId,
              verificationUrl: progress.authorizeUrl,
              userCode: progress.userCode ?? undefined,
              message: progress.userCode
                ? "Enter this verification code in your browser to finish remote sign-in."
                : "Finish signing in in your browser to resume this remote turn.",
            });
          } else if (progress.phase === "relaying") {
            request.onProgress?.({
              attemptId: progress.attemptId,
              message: "Relaying verified sign-in callback to remote machine…",
            });
          }
        },
      });
      if (outcome.status === "completed") {
        return { status: "authenticated" };
      }
      if (outcome.status === "codeExchangePending") {
        return {
          status: "pending",
          attemptId: outcome.attemptId,
          verificationUrl: outcome.authorizeUrl,
          userCode: outcome.userCode ?? undefined,
        };
      }
      if (outcome.status === "cancelled") {
        return { status: "cancelled" };
      }
      return { status: "failed", message: "Remote sign-in expired. Please try again." };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: "failed", message };
    }
  });
}
