import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AuthGrantApplyResult,
  AuthGrantKeyResult,
  AuthRelayCallbackParams,
  AuthRelayStartResult,
  SealedEphemeralGrant,
  WorkspaceRpcClient,
} from "@terminalx/portable/workspace";

const invoke = vi.fn();
const openExternalWebUrl = vi.fn(async () => undefined);

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl }));

const {
  clearPairedMachineUnauthenticated,
  getPairedMachineAuthAlerts,
  installRemoteAuthRelayBridge,
  isUnauthenticatedMachineError,
  lendEphemeralAccessGrant,
  reportPairedMachineUnauthenticated,
  resetPairedMachineAuthAlerts,
  revokeEphemeralAccessGrant,
  signInPairedMachineFromThisComputer,
} = await import("@/lib/remoteAuthRelay");
const { invokeRemoteAuthRelay } = await import("@/lib/recovery");

function mockClient(overrides: Partial<WorkspaceRpcClient> = {}): WorkspaceRpcClient {
  return {
    hasCapability: (cap: string) => cap === "auth-relay/1",
    authRelayStart: vi.fn(),
    authRelayCallback: vi.fn(),
    authRelayStatus: vi.fn(),
    authRelayCancel: vi.fn(async () => ({ attemptId: "att-1", cli: "claude", phase: "cancelled" })),
    authGrantKey: vi.fn(),
    authGrantApply: vi.fn(),
    authGrantRevoke: vi.fn(),
    ...overrides,
  } as unknown as WorkspaceRpcClient;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetPairedMachineAuthAlerts();
});

describe("remoteAuthRelay", () => {
  it("detects unauthenticated paired-machine errors and manages per-machine alerts", () => {
    expect(isUnauthenticatedMachineError("sign-in-required")).toBe(true);
    expect(isUnauthenticatedMachineError("HTTP 401 Unauthorized")).toBe(true);
    expect(isUnauthenticatedMachineError("Please log in to Claude Code")).toBe(true);
    expect(isUnauthenticatedMachineError("Network timeout")).toBe(false);

    expect(
      reportPairedMachineUnauthenticated({
        machineId: "m-ssh-1",
        machineName: "gpu-box",
        cli: "claude",
        reason: "sign-in-required",
      }),
    ).toBe(true);
    expect(getPairedMachineAuthAlerts("claude")).toHaveLength(1);
    expect(getPairedMachineAuthAlerts("codex")).toHaveLength(0);

    clearPairedMachineUnauthenticated("m-ssh-1", "claude");
    expect(getPairedMachineAuthAlerts()).toHaveLength(0);
  });

  it("runs Path A one-shot state-swapped OAuth relay and clears the unauthenticated alert", async () => {
    reportPairedMachineUnauthenticated({
      machineId: "m-ssh-1",
      machineName: "dev-linux",
      cli: "claude",
      reason: "sign-in-required",
    });

    const remoteStart: AuthRelayStartResult = {
      attemptId: "att-relay-1",
      cli: "claude",
      flow: "oauthLoopback",
      authorizeUrl: "https://claude.ai/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A44111%2Fcallback&state=remote-st",
      callbackPath: "/callback",
      remoteState: "remote-st",
      expiresInSeconds: 300,
    };
    const validatedCallback: AuthRelayCallbackParams = {
      attemptId: "att-relay-1",
      callbackPath: "/callback",
      query: [
        ["code", "auth-code-123"],
        ["state", "remote-st"],
      ],
      restoredState: "remote-st",
    };

    const client = mockClient({
      authRelayStart: vi.fn(async () => remoteStart),
      authRelayCallback: vi.fn(async () => ({ attemptId: "att-relay-1", phase: "completed" as const, statusCode: 200 })),
    });

    let pollCount = 0;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_accounts_remote_relay_begin") {
        return {
          relayId: "desktop-relay-1",
          machineId: "m-ssh-1",
          attemptId: "att-relay-1",
          cli: "claude",
          flow: "oauthLoopback",
          browserAuthorizeUrl: "https://claude.ai/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A55123%2Fcallback&state=desktop-st",
          expiresInSeconds: 300,
        };
      }
      if (cmd === "agent_accounts_remote_relay_poll") {
        pollCount++;
        return pollCount === 1 ? { status: "waiting" } : { status: "ready", callback: validatedCallback };
      }
      return null;
    });

    const phases: string[] = [];
    const outcome = await signInPairedMachineFromThisComputer(client, {
      machineId: "m-ssh-1",
      cli: "claude",
      pollIntervalMs: 1,
      sleep: async () => undefined,
      onProgress: (p) => phases.push(p.phase),
    });

    expect(outcome).toMatchObject({ status: "completed", machineId: "m-ssh-1", cli: "claude", attemptId: "att-relay-1" });
    expect(openExternalWebUrl).toHaveBeenCalledWith(
      "https://claude.ai/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A55123%2Fcallback&state=desktop-st",
    );
    expect(client.authRelayCallback).toHaveBeenCalledWith(validatedCallback);
    expect(phases).toEqual(["starting", "browser", "relaying", "completed"]);
    expect(getPairedMachineAuthAlerts("claude")).toHaveLength(0);
  });

  it("refuses Path A when the paired machine lacks auth-relay/1 capability", async () => {
    const client = mockClient({ hasCapability: () => false });
    await expect(
      signInPairedMachineFromThisComputer(client, { machineId: "m-old", cli: "claude" }),
    ).rejects.toThrow("auth-relay/1");
  });

  it("enforces explicit opt-in and tmpfs availability for Path B ephemeral grants", async () => {
    const client = mockClient();
    await expect(
      lendEphemeralAccessGrant(client, { machineId: "m-ssh-1", provider: "claude", optIn: false }),
    ).rejects.toThrow("explicit opt-in");

    const noTmpfsClient = mockClient({
      authGrantKey: vi.fn(async (): Promise<AuthGrantKeyResult> => ({
        v: 1,
        alg: "X25519-HKDF-SHA256/A256GCM-KW/A256GCM",
        workspaceId: "ws-1",
        runtimeGeneration: 3,
        grantPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        keyThumbprint: "tp",
        tmpfsAvailable: false,
        maxTtlSeconds: 3600,
      })),
    });
    await expect(
      lendEphemeralAccessGrant(noTmpfsClient, { machineId: "m-ssh-1", provider: "claude", optIn: true }),
    ).rejects.toThrow("tmpfs");
  });

  it("mints and applies a sealed ephemeral grant over E2EE RPC and supports revocation", async () => {
    reportPairedMachineUnauthenticated({
      machineId: "m-ssh-1",
      machineName: "dev-linux",
      cli: "codex",
      reason: "token expired",
    });

    const sealed: SealedEphemeralGrant = {
      v: 1,
      alg: "X25519-HKDF-SHA256/A256GCM-KW/A256GCM",
      header: {
        workspaceId: "ws-1",
        provider: "codex",
        credentialId: "desktop-codex-local",
        keyThumbprint: "tp-1",
        epoch: 100,
        runtimeGeneration: 4,
        grantId: "lent-1",
        issuedAt: 1000,
        expiresAt: 901000,
      },
      ephemeralPublicKey: "epk",
      wrapIv: "wiv",
      wrappedKey: "wk",
      iv: "iv",
      ciphertext: "ct",
      tag: "tag",
    };
    invoke
      .mockResolvedValueOnce({
        confirmationId: "confirm-1",
        machineId: "m-ssh-1",
        provider: "codex",
        expiresInSeconds: 120,
      })
      .mockResolvedValueOnce(sealed);

    const applied: AuthGrantApplyResult = {
      provider: "codex",
      credentialId: "desktop-codex-local",
      grantId: "lent-1",
      epoch: 100,
      expiresAt: 901000,
      tmpfsBacked: true,
    };
    const client = mockClient({
      authGrantKey: vi.fn(async () => ({
        v: 1,
        alg: "X25519-HKDF-SHA256/A256GCM-KW/A256GCM",
        workspaceId: "ws-1",
        runtimeGeneration: 4,
        grantPublicKeyB64: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
        keyThumbprint: "tp-1",
        tmpfsAvailable: true,
        maxTtlSeconds: 3600,
      })),
      authGrantApply: vi.fn(async () => applied),
      authGrantRevoke: vi.fn(async () => ({ provider: "codex" as const, revoked: true })),
    });

    const res = await lendEphemeralAccessGrant(client, {
      machineId: "m-ssh-1",
      provider: "codex",
      optIn: true,
      ttlSeconds: 600,
    });
    expect(res).toEqual(applied);
    expect(client.authGrantApply).toHaveBeenCalledWith(sealed);
    expect(getPairedMachineAuthAlerts("codex")).toHaveLength(0);

    const revoked = await revokeEphemeralAccessGrant(client, "codex");
    expect(revoked).toEqual({ provider: "codex", revoked: true });
  });

  it("bridges Track 2 mid-turn invokeRemoteAuthRelay into Track 1 auth-relay/1", async () => {
    const startRes: AuthRelayStartResult = {
      attemptId: "att-bridge-1",
      cli: "claude",
      flow: "oauthLoopback",
      authorizeUrl: "https://claude.ai/oauth/authorize?state=remote_s&redirect_uri=http%3A%2F%2F127.0.0.1%3A4411%2Fcb",
      callbackPath: "/cb",
      expiresInSeconds: 300,
    };
    const callback: AuthRelayCallbackParams = {
      attemptId: "att-bridge-1",
      callbackPath: "/cb",
      query: [["code", "ok_code"], ["state", "remote_s"]],
    };
    invoke
      .mockResolvedValueOnce({
        relayId: "relay-bridge-1",
        machineId: "m-ssh-bridge",
        attemptId: "att-bridge-1",
        cli: "claude",
        flow: "oauthLoopback",
        browserAuthorizeUrl: "https://claude.ai/oauth/authorize?state=desktop_s",
        expiresInSeconds: 300,
      })
      .mockResolvedValueOnce({ status: "ready", callback });

    const client = mockClient({
      authRelayStart: vi.fn(async () => startRes),
      authRelayCallback: vi.fn(async () => ({ attemptId: "att-bridge-1", phase: "completed" as const })),
    });

    const unregister = installRemoteAuthRelayBridge((id) => (id === "m-ssh-bridge" ? client : null));
    try {
      const result = await invokeRemoteAuthRelay({
        sessionId: "machine:m-ssh-bridge:s-1",
        harness: "claude",
        reason: "token_expired",
        errorText: "401 token expired",
      });
      expect(result).toEqual({ status: "authenticated" });
      expect(client.authRelayStart).toHaveBeenCalledWith({ cli: "claude" });
      expect(client.authRelayCallback).toHaveBeenCalledWith(callback);
    } finally {
      unregister();
    }
  });
});
