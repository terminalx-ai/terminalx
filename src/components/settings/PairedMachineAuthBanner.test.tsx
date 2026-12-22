import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";

const { invoke, openExternalWebUrl } = vi.hoisted(() => ({
  invoke: vi.fn(),
  openExternalWebUrl: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));
vi.mock("@/lib/externalUrl", () => ({ openExternalWebUrl }));
vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);

import { PairedMachineAuthBanner } from "./PairedMachineAuthBanner";
import {
  reportPairedMachineUnauthenticated,
  resetPairedMachineAuthAlerts,
} from "@/lib/remoteAuthRelay";

beforeEach(() => {
  vi.clearAllMocks();
  resetPairedMachineAuthAlerts();
});

afterEach(() => {
  cleanup();
});

describe("PairedMachineAuthBanner", () => {
  it("renders nothing when no paired machine reports an unauthenticated error", () => {
    const { container } = render(<PairedMachineAuthBanner harness="claude" agentName="Claude Code" />);
    expect(container.firstChild).toBeNull();
  });

  it("shows 1-click 'Sign in from this computer' and completes Path A relay", async () => {
    reportPairedMachineUnauthenticated({
      machineId: "m-gpu-1",
      machineName: "gpu-dev-01",
      cli: "claude",
      reason: "Sign-in expired on paired machine.",
    });

    const client = {
      hasCapability: (cap: string) => cap === "auth-relay/1",
      authRelayStart: vi.fn(async () => ({
        attemptId: "att-ui-1",
        cli: "claude",
        flow: "oauthLoopback",
        authorizeUrl: "https://claude.ai/oauth/authorize?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A44111%2Fcallback&state=rmt",
        callbackPath: "/callback",
        remoteState: "rmt",
        expiresInSeconds: 300,
      })),
      authRelayCallback: vi.fn(async () => ({
        attemptId: "att-ui-1",
        phase: "completed",
        statusCode: 200,
      })),
      authRelayCancel: vi.fn(async () => ({ attemptId: "att-ui-1", cli: "claude", phase: "cancelled" })),
    } as unknown as WorkspaceRpcClient;

    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "agent_accounts_remote_relay_begin") {
        return {
          relayId: "rel-ui-1",
          machineId: "m-gpu-1",
          attemptId: "att-ui-1",
          cli: "claude",
          flow: "oauthLoopback",
          browserAuthorizeUrl: "https://claude.ai/oauth/authorize?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A51222%2Fcallback&state=dsk",
          expiresInSeconds: 300,
        };
      }
      if (cmd === "agent_accounts_remote_relay_poll") {
        return {
          status: "ready",
          callback: {
            attemptId: "att-ui-1",
            callbackPath: "/callback",
            query: [
              ["code", "ok-code"],
              ["state", "rmt"],
            ],
            restoredState: "rmt",
          },
        };
      }
      return null;
    });

    const onAuthenticated = vi.fn();
    render(
      <PairedMachineAuthBanner
        harness="claude"
        agentName="Claude Code"
        resolveClient={() => client}
        onAuthenticated={onAuthenticated}
      />,
    );

    expect(screen.getByText(/gpu-dev-01 needs Claude Code sign-in/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign in from this computer" }));

    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith("m-gpu-1"));
    expect(openExternalWebUrl).toHaveBeenCalledTimes(1);
    expect(client.authRelayCallback).toHaveBeenCalledTimes(1);
  });

  it("requires explicit confirmation before lending an opt-in ephemeral access token", async () => {
    reportPairedMachineUnauthenticated({
      machineId: "m-gpu-2",
      machineName: "build-box",
      cli: "codex",
      reason: "Unauthorized (401)",
    });

    const client = {
      hasCapability: (cap: string) => cap === "auth-relay/1",
      authGrantKey: vi.fn(async () => ({
        v: 1,
        alg: "X25519-HKDF-SHA256/A256GCM-KW/A256GCM",
        workspaceId: "ws-2",
        runtimeGeneration: 2,
        grantPublicKeyB64: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        keyThumbprint: "tp",
        tmpfsAvailable: true,
        maxTtlSeconds: 3600,
      })),
      authGrantApply: vi.fn(async () => ({
        provider: "codex",
        credentialId: "desktop-codex-local",
        grantId: "lent-ui-1",
        epoch: 1,
        expiresAt: 999999,
        tmpfsBacked: true,
      })),
    } as unknown as WorkspaceRpcClient;

    invoke
      .mockResolvedValueOnce({
        confirmationId: "confirm-ui-1",
        machineId: "m-gpu-2",
        provider: "codex",
        expiresInSeconds: 120,
      })
      .mockResolvedValueOnce({
      v: 1,
      alg: "X25519-HKDF-SHA256/A256GCM-KW/A256GCM",
      header: {
        workspaceId: "ws-2",
        provider: "codex",
        credentialId: "desktop-codex-local",
        keyThumbprint: "tp",
        epoch: 1,
        runtimeGeneration: 2,
        grantId: "lent-ui-1",
        issuedAt: 1,
        expiresAt: 999999,
      },
      ephemeralPublicKey: "e",
      wrapIv: "w",
      wrappedKey: "wk",
      iv: "i",
      ciphertext: "c",
      tag: "t",
    });

    const onAuthenticated = vi.fn();
    render(
      <PairedMachineAuthBanner
        harness="codex"
        agentName="Codex"
        resolveClient={() => client}
        onAuthenticated={onAuthenticated}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Lend temporary token" }));
    expect(client.authGrantKey).not.toHaveBeenCalled();
    expect(
      screen.getByText(/access token, ID token, and account ID.*Refresh tokens and permanent API keys are never sent/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm temporary token" }));
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith("m-gpu-2"));
    expect(client.authGrantApply).toHaveBeenCalledTimes(1);
  });

  it("resets busy state and restores retry/lend/dismiss controls when remote sign-in fails", async () => {
    reportPairedMachineUnauthenticated({
      machineId: "m-gpu-fail",
      machineName: "fail-box",
      cli: "claude",
      reason: "Unauthorized (401)",
    });
    const client = {
      hasCapability: vi.fn(() => true),
      authRelayStart: vi.fn().mockRejectedValue(new Error("Remote runtime unreachable")),
      authRelayCancel: vi.fn().mockResolvedValue({}),
    } as unknown as WorkspaceRpcClient;

    render(
      <PairedMachineAuthBanner
        harness="claude"
        agentName="Claude Code"
        resolveClient={() => client}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Sign in from this computer" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Remote runtime unreachable");
    });
    expect(screen.getByRole("button", { name: "Sign in from this computer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Lend temporary token" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  });
});
