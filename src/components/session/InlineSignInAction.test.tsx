import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineSignInAction, type InlineSignInState } from "./InlineSignInAction";
import { RecoveryBanner } from "./RecoveryBanner";

const writeText = vi.fn(async () => {});

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  cleanup();
});

describe("InlineSignInAction (PRO-610)", () => {
  it("renders browser OAuth live status with copyable URL, open button, and cancel action", async () => {
    const onOpenPage = vi.fn();
    const onCancel = vi.fn();
    const state: InlineSignInState = {
      phase: "waiting",
      agentName: "Claude Code",
      started: {
        attemptId: "att-claude-1",
        agent: "claude",
        accountId: "local",
        again: true,
        flow: "browser",
        verificationUrl: "https://claude.ai/oauth/authorize?code=true&state=abc",
        expiresInSeconds: 930,
      },
      onOpenPage,
      onCancel,
    };

    render(<InlineSignInAction state={state} />);
    expect(screen.getByTestId("inline-signin-status").textContent).toContain("Finish signing in to Claude Code in your browser.");
    expect(screen.getByTestId("inline-signin-url").textContent).toBe("https://claude.ai/oauth/authorize?code=true&state=abc");

    fireEvent.click(screen.getByRole("button", { name: "Copy sign-in link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?code=true&state=abc"));
    expect(await screen.findByRole("button", { name: "Copied link" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open sign-in page again" }));
    expect(onOpenPage).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("renders device-code OAuth with copyable code and verification URL for Codex", async () => {
    const onOpenPage = vi.fn();
    const state: InlineSignInState = {
      phase: "waiting",
      agentName: "Codex",
      started: {
        attemptId: "att-codex-1",
        agent: "codex",
        accountId: "local",
        again: true,
        flow: "deviceCode",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "WXYZ-5678",
        expiresInSeconds: 900,
      },
      onOpenPage,
    };

    render(<InlineSignInAction state={state} />);
    expect(screen.getByTestId("inline-signin-status").textContent).toContain("Enter this one-time code at auth.openai.com.");
    expect(screen.getByTestId("inline-signin-code").textContent).toBe("WXYZ-5678");
    expect(screen.getByTestId("inline-signin-url").textContent).toBe("https://auth.openai.com/codex/device");

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("WXYZ-5678"));
    expect(await screen.findByRole("button", { name: "Copied code" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open sign-in page" }));
    expect(onOpenPage).toHaveBeenCalledOnce();
  });

  it("shows signed-in confirmation and error states cleanly inside RecoveryBanner", () => {
    const baseProps = {
      kind: "signed_out" as const,
      waiting: false,
      asks: [],
      busy: false,
      models: [],
      onPermission: vi.fn(),
      onQuestions: vi.fn(),
      onRetry: vi.fn(),
      onStop: vi.fn(),
      onSignIn: vi.fn(),
    };
    const { rerender } = render(
      <RecoveryBanner
        {...baseProps}
        inlineSignIn={{ phase: "signed_in", agentName: "Claude Code", started: null }}
      />,
    );
    expect(screen.getByTestId("inline-signin-status").textContent).toBe("Signed in. Send again.");

    rerender(
      <RecoveryBanner
        {...baseProps}
        inlineSignIn={{ phase: "expired", agentName: "Claude Code", started: null, error: "Claude Code sign-in expired. Click Sign in to start again." }}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("Claude Code sign-in expired.");
  });
});
