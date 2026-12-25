import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  release: vi.fn(),
  antigravityStatus: vi.fn(),
  antigravityStartSignIn: vi.fn(),
  antigravityCompleteSignIn: vi.fn(),
  antigravityCancelSignIn: vi.fn(),
  antigravitySignOut: vi.fn(),
}));

vi.mock("@/lib/cloudConnections", () => ({
  retainCloudConnection: vi.fn(async () => ({ release: mocks.release })),
  waitCloudConnected: vi.fn(async () => ({
    hasCapability: (cap: string) => cap === "antigravity-login/1",
    antigravityStatus: mocks.antigravityStatus,
    antigravityStartSignIn: mocks.antigravityStartSignIn,
    antigravityCompleteSignIn: mocks.antigravityCompleteSignIn,
    antigravityCancelSignIn: mocks.antigravityCancelSignIn,
    antigravitySignOut: mocks.antigravitySignOut,
  })),
}));

vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: vi.fn(async () => undefined),
}));

import { CloudAntigravitySignInDialog } from "./CloudAntigravitySignInDialog";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CloudAntigravitySignInDialog (A3)", () => {
  it("invokes target.onSignedIn once when sign-in completes", async () => {
    mocks.antigravityStatus.mockResolvedValue({
      cliAvailable: true,
      signedIn: false,
      signIn: { phase: "idle" },
    });
    mocks.antigravityStartSignIn.mockResolvedValue({
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test",
    });
    mocks.antigravityCompleteSignIn.mockResolvedValue({
      phase: "signed_in",
      flowId: "flow-1",
    });

    const onSignedIn = vi.fn();
    render(
      <CloudAntigravitySignInDialog
        target={{ orgId: "org-1", workspaceId: "ws-1", name: "Demo VM", onSignedIn }}
        onClose={vi.fn()}
      />,
    );

    const startBtn = await screen.findByRole("button", { name: "Sign in with Google" });
    fireEvent.click(startBtn);

    const input = await screen.findByLabelText("Antigravity verification code");
    fireEvent.change(input, { target: { value: "auth-code-123" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete sign-in" }));

    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1));
  });
});
