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

describe("SecretRequestApproval (preview: no injection yet)", () => {
  it("says before approving that the secret is not passed to the agent's command yet", () => {
    render(<SecretRequestApproval ask={ask} onAnswer={vi.fn()} />);
    expect(screen.getByText(/1Password secret request · Preview/)).toBeTruthy();
    expect(screen.getByText(/doesn't pass secrets to agent commands yet/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Inject/ })).toBeNull();
    expect(screen.queryByText(/injected directly/)).toBeNull();
  });

  it("after approval, never claims the secret was injected, and discards the unused value", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "parse_op_secret_ref") return { vault: "Engineering", item: "Stripe", field: "api_key" };
      if (command === "resolve_approved_secret_env") return { handleId: "h-1", requestId: "sec-1", envVar: "STRIPE_API_KEY", opUri: "op://Engineering/Stripe/api_key", provider: "1password-cli", expiresAtMs: 1, injectedIntoChildEnv: false };
      if (command === "revoke_secret_handle") return true;
      return null;
    });
    const onAnswer = vi.fn();
    render(<SecretRequestApproval ask={ask} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith("allow"));
    const status = await screen.findByTestId("secret-request-handle-status");
    expect(status.textContent).toContain("was not passed to the agent's command");
    expect(status.textContent).not.toMatch(/Bound to|injected into|isolated child/i);
    expect(invoke).toHaveBeenCalledWith("revoke_secret_handle", { handleId: "h-1" });
  });
});
