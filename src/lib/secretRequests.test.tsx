import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingAsk, Transcript } from "@/lib/transcript";
import {
  extractSecretRequestData,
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
    expect(screen.getByText("1Password Secret Injection")).toBeTruthy();
    expect(screen.getByText("op://Engineering/StripeProd/api_key")).toBeTruthy();
    expect(screen.getByText("STRIPE_API_KEY")).toBeTruthy();
    // Strict zero-leak assertion: raw secret value must never appear anywhere in the DOM.
    expect(container.textContent).not.toContain(RAW_SECRET_SENTINEL);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve & Inject" }));
    });

    await waitFor(() => {
      expect(mocks.invoke).toHaveBeenCalledWith("parse_op_secret_ref", {
        uri: "op://Engineering/StripeProd/api_key",
      });
      expect(onAnswerPermission).toHaveBeenCalledWith("sec-req-1", "allow_once");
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
      fireEvent.click(screen.getByRole("button", { name: "Approve & Inject" }));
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

    // Direct helper check confirms allowed narrowing passes cleanly.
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
      return undefined;
    });
    const okResult = await validateSecretApproval(extractSecretRequestData(ask)!, {
      parentScopes: ["secrets:read", "repo:write"],
      requestedScopes: ["secrets:read"],
    });
    expect(okResult.ok).toBe(true);
  });
});
