import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SecretRequestCard,
  isValidOpSecretUri,
  isValidTargetEnvVar,
  type SecretRequestCardData,
  type SecretRequestCardState,
} from "./SecretRequestCard";

afterEach(cleanup);

const baseRequest: SecretRequestCardData = Object.freeze({
  requestId: "sec-req-42",
  opUri: "op://Engineering/Stripe/API/secret_key",
  envVar: "STRIPE_API_KEY",
  command: "pnpm deploy:staging",
  reason: "Authenticate staging webhook registration",
  requestingAgent: "Claude Code",
});

function detail(label: string): HTMLElement {
  return screen.getByText(label, { selector: "dt" }).nextElementSibling as HTMLElement;
}

describe("SecretRequestCard", () => {
  it("renders op:// reference, target env var, command, reason, and Hidden from agent context badge", () => {
    render(
      <SecretRequestCard
        request={baseRequest}
        state="pending"
        onApprove={vi.fn()}
        onDeny={vi.fn()}
      />,
    );

    expect(detail("1Password reference").textContent).toBe(baseRequest.opUri);
    expect(detail("Target environment variable").textContent).toBe(baseRequest.envVar);
    expect(detail("Requesting command").textContent).toBe(baseRequest.command);
    expect(detail("Reason").textContent).toBe(baseRequest.reason);
    expect(detail("Requesting agent").textContent).toBe("Claude Code");
    expect(screen.getByTestId("secret-context-badge").textContent).toContain(
      "Hidden from agent context",
    );
    expect(screen.getByRole("status").textContent).toBe("Waiting for approval");
  });

  it("never renders or forwards raw secret values even if unsafely attached at runtime", () => {
    const leakedRaw = "sk_live_MUST_NEVER_APPEAR_IN_DOM_998877";
    const untrustedRequest = {
      ...baseRequest,
      secret: leakedRaw,
      value: leakedRaw,
      rawSecret: leakedRaw,
      plaintext: leakedRaw,
    } as unknown as SecretRequestCardData;

    const onDecision = vi.fn();
    const { container } = render(
      <SecretRequestCard
        request={untrustedRequest}
        state="pending"
        onDecision={onDecision}
      />,
    );

    expect(container.innerHTML).not.toContain(leakedRaw);
    expect(container.textContent).not.toContain(leakedRaw);

    fireEvent.click(screen.getByRole("button", { name: "Approve & Inject" }));
    expect(onDecision).toHaveBeenCalledTimes(1);
    const emitted = onDecision.mock.calls[0][0];
    expect(emitted).toEqual({
      kind: "approve",
      requestId: baseRequest.requestId,
      opUri: baseRequest.opUri,
      envVar: baseRequest.envVar,
    });
    expect(JSON.stringify(emitted)).not.toContain(leakedRaw);
  });

  it("fires approve and deny callbacks once and prevents duplicate re-entry", () => {
    const onApprove = vi.fn();
    const onDeny = vi.fn();
    const view = render(
      <SecretRequestCard
        request={baseRequest}
        state="pending"
        onApprove={onApprove}
        onDeny={onDeny}
      />,
    );

    const approveBtn = screen.getByRole("button", { name: "Approve & Inject" }) as HTMLButtonElement;
    const denyBtn = screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement;
    expect(approveBtn.getAttribute("type")).toBe("button");
    expect(denyBtn.getAttribute("type")).toBe("button");

    fireEvent.click(approveBtn);
    fireEvent.click(approveBtn);
    fireEvent.click(denyBtn);
    expect(onApprove).toHaveBeenCalledTimes(1);
    expect(onApprove).toHaveBeenCalledWith(baseRequest.requestId);
    expect(onDeny).not.toHaveBeenCalled();

    view.rerender(
      <SecretRequestCard
        request={{ ...baseRequest, requestId: "sec-req-43" }}
        state="pending"
        onApprove={onApprove}
        onDeny={onDeny}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onDeny).toHaveBeenCalledWith("sec-req-43");
  });

  it("disables Approve & Inject for malformed op:// URIs or protected env vars", () => {
    const onApprove = vi.fn();
    const view = render(
      <SecretRequestCard
        request={{ ...baseRequest, opUri: "https://example.com/secret" }}
        state="pending"
        onApprove={onApprove}
        onDeny={vi.fn()}
      />,
    );

    const approveBtn = screen.getByRole("button", { name: "Approve & Inject" }) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    expect(screen.getByText(/Invalid 1Password reference URI/)).toBeTruthy();

    view.rerender(
      <SecretRequestCard
        request={{ ...baseRequest, envVar: "LD_PRELOAD" }}
        state="pending"
        onApprove={onApprove}
        onDeny={vi.fn()}
      />,
    );
    expect((screen.getByRole("button", { name: "Approve & Inject" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/invalid or protected/i)).toBeTruthy();
  });

  it("exposes accessible landmarks, unique ids, non-pending states, and escapes untrusted control/bidi characters", () => {
    const unsafe = "deploy\x1b[31m\u202eevil";
    const { container } = render(
      <>
        <SecretRequestCard
          request={{ ...baseRequest, command: unsafe, reason: unsafe }}
          state="approved"
        />
        <SecretRequestCard
          request={{ ...baseRequest, requestId: "sec-req-2" }}
          state={"unknown" as SecretRequestCardState}
        />
      </>,
    );

    const regions = screen.getAllByRole("region");
    expect(regions).toHaveLength(2);
    const labelledBy = regions.map((r) => r.getAttribute("aria-labelledby"));
    expect(new Set(labelledBy).size).toBe(2);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getAllByRole("status").map((el) => el.textContent)).toEqual([
      "Approved — injected directly into child process",
      "Unavailable",
    ]);
    expect(container.textContent).not.toMatch(/[\x00-\x1f\u202e]/);
  });

  it("validates op:// URIs and env var names strictly", () => {
    expect(isValidOpSecretUri("op://Vault/Item/field")).toBe(true);
    expect(isValidOpSecretUri("op://Vault/Item/Section/field")).toBe(true);
    expect(isValidOpSecretUri("op://Vault/../field")).toBe(false);
    expect(isValidOpSecretUri("op://Vault/Item/field?x=1")).toBe(false);
    expect(isValidOpSecretUri("http://Vault/Item/field")).toBe(false);

    expect(isValidTargetEnvVar("OPENAI_API_KEY")).toBe(true);
    expect(isValidTargetEnvVar("DYLD_INSERT_LIBRARIES")).toBe(false);
    expect(isValidTargetEnvVar("PATH")).toBe(false);
    expect(isValidTargetEnvVar("123_INVALID")).toBe(false);
  });
});
