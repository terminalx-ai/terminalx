import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingAsk } from "@/lib/transcript";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import { SecretRequestApproval } from "./SecretRequestApproval";

const ask: PendingAsk = {
  seq: 1, kind: "permission", requestId: "sec-1", toolUseId: "call-1", toolName: "secret_request",
  input: { opUri: "op://Engineering/Stripe/api_key", envVar: "STRIPE_API_KEY", command: "pnpm deploy", reason: "Deploy" },
  options: [{ id: "allow", kind: "allow_once", label: "Allow" }, { id: "deny", kind: "deny", label: "Deny" }],
};

afterEach(() => {
  cleanup();
  invoke.mockReset();
});

describe("SecretRequestApproval (live handle handoff)", () => {
  it("explains isolated child-env injection and automatic output scrubbing before approving", () => {
    render(<SecretRequestApproval ask={ask} onAnswer={vi.fn()} />);
    expect(screen.getByText("1Password secret request")).toBeTruthy();
    expect(screen.getByText(/injects/i)).toBeTruthy();
    expect(screen.getByText(/\[REDACTED\]/)).toBeTruthy();
  });

  it("hands off only the opaque handleId on approval without prematurely revoking it", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "parse_op_secret_ref") return { vault: "Engineering", item: "Stripe", field: "api_key" };
      if (command === "resolve_approved_secret_env") {
        return {
          handleId: "h-1",
          requestId: "sec-1",
          envVar: "STRIPE_API_KEY",
          opUri: "op://Engineering/Stripe/api_key",
          provider: "1password-cli",
          expiresAtMs: Date.now() + 60_000,
          injectedIntoChildEnv: false,
        };
      }
      if (command === "revoke_secret_handle") return true;
      return null;
    });
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    render(<SecretRequestApproval ask={ask} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith("allow", "h-1"));
    const status = await screen.findByTestId("secret-request-handle-status");
    expect(status.textContent).toContain("STRIPE_API_KEY");
    expect(status.textContent).toContain("h-1");
    expect(status.textContent).toContain("[REDACTED]");
    // Must NOT immediately revoke after a successful handoff to the backend.
    expect(invoke).not.toHaveBeenCalledWith("revoke_secret_handle", expect.anything());
  });

  it("revokes the handle immediately and stays retryable when onAnswer rejects", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "parse_op_secret_ref") return { vault: "Engineering", item: "Stripe", field: "api_key" };
      if (command === "resolve_approved_secret_env") {
        return {
          handleId: "h-fail-1",
          requestId: "sec-1",
          envVar: "STRIPE_API_KEY",
          opUri: "op://Engineering/Stripe/api_key",
          provider: "1password-cli",
          expiresAtMs: Date.now() + 60_000,
          injectedIntoChildEnv: false,
        };
      }
      if (command === "revoke_secret_handle") return true;
      return null;
    });
    const onAnswer = vi.fn().mockRejectedValueOnce(new Error("runtime disconnected"));
    render(<SecretRequestApproval ask={ask} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("revoke_secret_handle", { handleId: "h-fail-1" });
      expect(screen.getByTestId("secret-request-validation-error").textContent).toContain(
        "runtime disconnected",
      );
      expect(screen.getByTestId("secret-request-retry")).toBeTruthy();
    });
  });

  it("revokes the resolved handle if unmounted before approval completes", async () => {
    let resolveHandle!: (val: unknown) => void;
    invoke.mockImplementation((command: string) => {
      if (command === "parse_op_secret_ref") {
        return Promise.resolve({ vault: "Engineering", item: "Stripe", field: "api_key" });
      }
      if (command === "resolve_approved_secret_env") {
        return new Promise((res) => {
          resolveHandle = res;
        });
      }
      if (command === "revoke_secret_handle") return Promise.resolve(true);
      return Promise.resolve(null);
    });
    const onAnswer = vi.fn();
    const { unmount } = render(<SecretRequestApproval ask={ask} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(resolveHandle).toBeDefined());
    unmount();
    resolveHandle({
      handleId: "h-orphan-1",
      requestId: "sec-1",
      envVar: "STRIPE_API_KEY",
      opUri: "op://Engineering/Stripe/api_key",
      provider: "1password-cli",
      expiresAtMs: Date.now() + 60_000,
      injectedIntoChildEnv: false,
    });
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("revoke_secret_handle", { handleId: "h-orphan-1" });
    });
    expect(onAnswer).not.toHaveBeenCalled();
  });
});
