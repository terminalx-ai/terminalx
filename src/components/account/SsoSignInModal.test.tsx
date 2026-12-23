import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus, OrganizationSummary } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  signInWithSso: vi.fn(),
  cancelSignIn: vi.fn(),
  signOut: vi.fn(),
  signIn: vi.fn(),
  status: {
    state: "signed-in",
    identity: { name: "Alex", email: "alex@acme.com", organization: "Acme", organizationId: "org-acme", authMethod: "firebase" },
    expiresAt: null,
    lastError: null,
  } as AccountStatus,
  busy: false,
}));

vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.status, busy: mocks.busy, ready: true }),
  getAccount: () => ({ status: mocks.status, busy: mocks.busy, ready: true }),
  signInWithSso: mocks.signInWithSso,
  cancelSignIn: mocks.cancelSignIn,
  signOut: mocks.signOut,
  signIn: mocks.signIn,
}));

const { SsoSignInModal } = await import("./SsoSignInModal");

const acmeOrg = (required = false): OrganizationSummary => ({
  id: "org-acme",
  name: "Acme",
  role: "member",
  sso: {
    enabled: true,
    required,
    providerName: "Okta",
    connectionId: "conn-okta-1",
    protocol: "saml",
    canBypass: false,
  },
});

describe("SsoSignInModal (PRO-124 / PRO-126)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.status = {
      state: "signed-in",
      identity: { name: "Alex", email: "alex@acme.com", organization: "Acme", organizationId: "org-acme", authMethod: "firebase" },
      expiresAt: null,
      lastError: null,
    };
    mocks.signInWithSso.mockResolvedValue(undefined);
    mocks.cancelSignIn.mockResolvedValue(undefined);
    mocks.signOut.mockResolvedValue(undefined);
    mocks.signIn.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  it("opens provider-named modal, transitions to browser waiting state with countdown timer, and supports Open browser again / Cancel", async () => {
    const onClose = vi.fn();
    render(<SsoSignInModal organization={acmeOrg(false)} onClose={onClose} />);

    expect(screen.getByText("Sign in to Acme")).toBeTruthy();
    const continueBtn = screen.getByRole("button", { name: /Continue with Okta/i });
    await act(async () => {
      fireEvent.click(continueBtn);
    });

    expect(mocks.signInWithSso).toHaveBeenCalledWith("org-acme", "conn-okta-1");
    expect(screen.getByText("Finish signing in in your browser")).toBeTruthy();
    expect(screen.getByTestId("sso-wait-timer").textContent).toBe("5:00");

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByTestId("sso-wait-timer").textContent).toBe("4:57");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Open browser again/i }));
    });
    expect(mocks.signInWithSso).toHaveBeenCalledTimes(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    expect(mocks.cancelSignIn).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows required copy when organization requires SSO and renders provider error banner on failure", async () => {
    mocks.status = {
      ...mocks.status,
      lastError: "Okta: User is not assigned to TerminalX",
    };
    render(<SsoSignInModal organization={acmeOrg(true)} onClose={() => {}} />);

    expect(screen.getByText("Acme requires single sign-on")).toBeTruthy();
    expect(screen.getByText(/Required by an admin/i)).toBeTruthy();
    expect(screen.getByTestId("sso-provider-error").textContent).toContain("Okta: User is not assigned to TerminalX");
  });

  it("supports switching accounts with Use another account", async () => {
    const onClose = vi.fn();
    render(<SsoSignInModal organization={acmeOrg(false)} onClose={onClose} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Use another account/i }));
    });

    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.signIn).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
