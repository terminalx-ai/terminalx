import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingAsk, Transcript } from "@/lib/transcript";
import {
  extractSecretRequestData,
  invokeCheckSecretProviderStatus,
  invokeRevokeSecretHandle,
  isSecretRequestAsk,
  validateSecretApproval,
} from "./secretRequests";
import { Chat } from "@/components/chat/Chat";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));

const RAW_SECRET_SENTINEL = "sk_live_SUPER_SECRET_NEVER_DISPLAY_998877";

function makeSecretAsk(overrides?: Partial<PendingAsk>): PendingAsk {
  return {
    requestId: "sec-req-1",
    toolUseId: "tu-sec-1",
    seq: 10,
    kind: "permission",
    toolName: "secret_request",
    title: "Deploy release",
    input: {
      opUri: "op://Engineering/StripeProd/api_key",
      envVar: "STRIPE_API_KEY",
      command: "pnpm deploy:prod",
      reason: "Authenticate release upload",
      requestingAgent: "release-bot",
      // Deliberately inject forbidden raw secret keys to ensure they are stripped.
      secret: RAW_SECRET_SENTINEL,
      value: RAW_SECRET_SENTINEL,
      rawSecret: RAW_SECRET_SENTINEL,
      plaintext: RAW_SECRET_SENTINEL,
    },
    options: [
      { id: "allow_once", label: "Allow once", kind: "allow_once" },
      { id: "deny", label: "Deny", kind: "deny" },
    ],
    ...overrides,
  };
}

function makeTranscript(pendingAsks: PendingAsk[]): Transcript {
  return {
    turns: [],
    pendingAsks,
    tasks: [],
    compacting: false,
    modelRequestOpen: false,
    authFailed: false,
  };
}

beforeEach(() => {
  mocks.invoke.mockReset();
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PRO-619 secretRequests helper & live Chat approval wiring", () => {
  it("extracts display-only metadata and strips all raw secret fields", () => {
    const ask = makeSecretAsk();
    expect(isSecretRequestAsk(ask)).toBe(true);

    const safe = extractSecretRequestData(ask);
    expect(safe).toEqual({
      requestId: "sec-req-1",
      opUri: "op://Engineering/StripeProd/api_key",
      envVar: "STRIPE_API_KEY",
      command: "pnpm deploy:prod",
      reason: "Authenticate release upload",
      requestingAgent: "release-bot",
    });
    expect(JSON.stringify(safe)).not.toContain(RAW_SECRET_SENTINEL);
  });

  it("renders SecretRequestCard in live Chat approval flow, validates via parse_op_secret_ref, and never renders raw secrets", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      if (cmd === "resolve_approved_secret_env") {
        return {
          handleId: "sec-handle-live-1",
          requestId: "sec-req-1",
          envVar: "STRIPE_API_KEY",
          opUri: "op://Engineering/StripeProd/api_key",
          provider: "1password-cli",
          expiresAtMs: Date.now() + 300_000,
          injectedIntoChildEnv: false,
        };
      }
      return undefined;
    });

    const onAnswerPermission = vi.fn();
    const ask = makeSecretAsk();

    const { container } = render(
      <Chat
        sessionId="sess-1"
        tabId="tab-1"
        transcript={makeTranscript([ask])}
        active
        live
        progressing={false}
        answering={false}
        stream={[]}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={vi.fn()}
        footer={null}
      />,
    );

    expect(screen.getByTestId("secret-request-approval")).toBeTruthy();
    expect(screen.getByText("1Password secret request")).toBeTruthy();
    expect(screen.getByText("op://Engineering/StripeProd/api_key")).toBeTruthy();
    // The env var is named in its detail row and in the disclosure.
    expect(screen.getAllByText("STRIPE_API_KEY")).toHaveLength(2);
    // Strict zero-leak assertion: raw secret value must never appear anywhere in the DOM.
    expect(container.textContent).not.toContain(RAW_SECRET_SENTINEL);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("parse_op_secret_ref", {
        uri: "op://Engineering/StripeProd/api_key",
      });
      expect(onAnswerPermission).toHaveBeenCalledWith(
        "sec-req-1",
        "allow_once",
        undefined,
        "sec-handle-live-1",
      );
    });
  });

  it("blocks approval when evaluate_dpop_scope_narrowing detects scope escalation", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      if (cmd === "evaluate_dpop_scope_narrowing") {
        return {
          allowed: false,
          strictSubset: false,
          grantedScopes: [],
          escalatedScopes: ["secrets:admin"],
          reason: "requested scopes escalate beyond parent token scopes",
        };
      }
      return undefined;
    });

    const onAnswerPermission = vi.fn();
    const ask = makeSecretAsk({
      input: {
        opUri: "op://Engineering/StripeProd/api_key",
        envVar: "STRIPE_API_KEY",
        command: "pnpm deploy:prod",
        reason: "Delegated sub-agent deploy",
        parentScopes: ["secrets:read"],
        requestedScopes: ["secrets:read", "secrets:admin"],
      },
    });

    render(
      <Chat
        sessionId="sess-1"
        tabId="tab-1"
        transcript={makeTranscript([ask])}
        active
        live
        progressing={false}
        answering={false}
        stream={[]}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={vi.fn()}
        footer={null}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("evaluate_dpop_scope_narrowing", {
        parentScopes: ["secrets:read"],
        requestedScopes: ["secrets:read", "secrets:admin"],
      });
      expect(screen.getByTestId("secret-request-validation-error").textContent).toContain(
        "escalate beyond parent token scopes",
      );
    });
    expect(onAnswerPermission).not.toHaveBeenCalled();

    // Direct helper check confirms allowed narrowing passes cleanly when handle is returned.
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      if (cmd === "evaluate_dpop_scope_narrowing") {
        return {
          allowed: true,
          strictSubset: true,
          grantedScopes: ["secrets:read"],
          escalatedScopes: [],
        };
      }
      if (cmd === "resolve_approved_secret_env") {
        return {
          handleId: "sec-handle-narrowed-1",
          requestId: "sec-req-1",
          envVar: "STRIPE_API_KEY",
          opUri: "op://Engineering/StripeProd/api_key",
          provider: "1password-cli",
          expiresAtMs: Date.now() + 300_000,
          injectedIntoChildEnv: false,
        };
      }
      return undefined;
    });
    const okResult = await validateSecretApproval(extractSecretRequestData(ask)!, {
      parentScopes: ["secrets:read", "repo:write"],
      requestedScopes: ["secrets:read"],
    });
    expect(okResult.ok).toBe(true);

    // Fails closed when resolve_approved_secret_env returns null/undefined.
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      return undefined;
    });
    const nullHandleResult = await validateSecretApproval(extractSecretRequestData(ask)!);
    expect(nullHandleResult.ok).toBe(false);
  });

  it("binds approved secrets via resolve_approved_secret_env without leaking raw values and exposes handle metadata", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      if (cmd === "resolve_approved_secret_env") {
        return {
          handleId: "sec-handle-abc123",
          requestId: "sec-req-1",
          envVar: "STRIPE_API_KEY",
          opUri: "op://Engineering/StripeProd/api_key",
          provider: "1password-cli",
          expiresAtMs: Date.now() + 300_000,
          injectedIntoChildEnv: true,
          // Deliberately attach forbidden raw secret property to prove frontend allowlisting strips it.
          secret: RAW_SECRET_SENTINEL,
        };
      }
      return undefined;
    });

    const onAnswerPermission = vi.fn();
    const ask = makeSecretAsk();
    const { container } = render(
      <Chat
        sessionId="sess-1"
        tabId="tab-1"
        transcript={makeTranscript([ask])}
        active
        live
        progressing={false}
        answering={false}
        stream={[]}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={vi.fn()}
        footer={null}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("resolve_approved_secret_env", {
        requestId: "sec-req-1",
        opUri: "op://Engineering/StripeProd/api_key",
        envVar: "STRIPE_API_KEY",
        command: "pnpm deploy:prod",
        reason: "Authenticate release upload",
        parentScopes: null,
        requestedScopes: null,
      });
      expect(onAnswerPermission).toHaveBeenCalledWith(
        "sec-req-1",
        "allow_once",
        undefined,
        "sec-handle-abc123",
      );
      const status = screen.getByTestId("secret-request-handle-status").textContent ?? "";
      expect(status).toContain("STRIPE_API_KEY");
      expect(status).toContain("sec-handle-abc123");
      expect(status).toContain("[REDACTED]");
      // Handle ownership was transferred to the backend; do NOT revoke prematurely.
      expect(mocks.invoke).not.toHaveBeenCalledWith("revoke_secret_handle", expect.anything());
    });
    expect(container.innerHTML).not.toContain(RAW_SECRET_SENTINEL);
    expect(container.textContent).not.toContain(RAW_SECRET_SENTINEL);
  });

  it("surfaces transient 1Password CLI errors with Retry and keeps Deny available", async () => {
    let attempts = 0;
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      if (cmd === "resolve_approved_secret_env") {
        attempts += 1;
        if (attempts === 1) {
          throw "secret provider `1password-cli` failed: 1Password CLI is signed out or locked.";
        }
        return {
          handleId: "sec-handle-retry-ok",
          requestId: "sec-req-1",
          envVar: "STRIPE_API_KEY",
          opUri: "op://Engineering/StripeProd/api_key",
          provider: "1password-cli",
          expiresAtMs: Date.now() + 300_000,
          injectedIntoChildEnv: false,
        };
      }
      return undefined;
    });

    const onAnswerPermission = vi.fn();
    render(
      <Chat
        sessionId="sess-1"
        tabId="tab-1"
        transcript={makeTranscript([makeSecretAsk()])}
        active
        live
        progressing={false}
        answering={false}
        stream={[]}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={vi.fn()}
        footer={null}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });

    await waitFor(() => {
      expect(screen.getByTestId("secret-request-validation-error").textContent).toContain(
        "signed out or locked",
      );
      expect(screen.getByTestId("secret-request-retry")).toBeTruthy();
      expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(onAnswerPermission).not.toHaveBeenCalled();

    // Clicking Retry after unlocking 1Password succeeds without wedging the approval card.
    await act(async () => {
      fireEvent.click(screen.getByTestId("secret-request-retry"));
    });

    await waitFor(() => {
      expect(onAnswerPermission).toHaveBeenCalledWith(
        "sec-req-1",
        "allow_once",
        undefined,
        "sec-handle-retry-ok",
      );
      expect(screen.getByTestId("secret-request-handle-status").textContent).toContain(
        "STRIPE_API_KEY",
      );
      expect(mocks.invoke).not.toHaveBeenCalledWith("revoke_secret_handle", expect.anything());
    });
  });

  it("allows Deny after a transient 1Password CLI error to unblock the agent", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "parse_op_secret_ref") {
        return { vault: "Engineering", item: "StripeProd", field: "api_key" };
      }
      if (cmd === "resolve_approved_secret_env") {
        throw "secret provider `1password-cli` failed: 1Password CLI (`op`) is not installed or not on PATH.";
      }
      return undefined;
    });

    const onAnswerPermission = vi.fn();
    render(
      <Chat
        sessionId="sess-1"
        tabId="tab-1"
        transcript={makeTranscript([makeSecretAsk()])}
        active
        live
        progressing={false}
        answering={false}
        stream={[]}
        onAnswerPermission={onAnswerPermission}
        onAnswerQuestions={vi.fn()}
        footer={null}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    });

    await waitFor(() => {
      expect(screen.getByTestId("secret-request-validation-error").textContent).toContain(
        "1Password CLI (`op`) is not installed",
      );
    });
    expect(onAnswerPermission).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    });
    expect(onAnswerPermission).toHaveBeenCalledWith("sec-req-1", "deny");
  });

  it("exposes typed IPC helpers for provider status and handle revocation", async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_secret_provider_status") {
        return { available: true, provider: "1password-cli", message: "op detected" };
      }
      if (cmd === "revoke_secret_handle") {
        return true;
      }
      return undefined;
    });

    const status = await invokeCheckSecretProviderStatus();
    expect(status.available).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("check_secret_provider_status");

    const revoked = await invokeRevokeSecretHandle("sec-handle-1");
    expect(revoked).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith("revoke_secret_handle", {
      handleId: "sec-handle-1",
    });
  });
});
