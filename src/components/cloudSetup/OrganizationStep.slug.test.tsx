import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import { api } from "@/lib/api";
import { OrganizationStep } from "./OrganizationStep";

const mocks = vi.hoisted(() => ({
  status: null as unknown as AccountStatus,
  refreshAccount: vi.fn(),
}));

vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: mocks.status }),
  refreshAccount: mocks.refreshAccount,
}));

vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      organizationCreate: vi.fn(),
      organizationSlugAvailability: vi.fn(),
    },
  };
});

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  mocks.status = {
    state: "signed-in",
    identity: { name: "Owner", email: "owner@example.test", organization: null },
    organizations: [],
    context: { scope: "account", revision: "rev-1" },
    expiresAt: null,
    lastError: null,
  };
  mocks.refreshAccount.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("OrganizationStep Organization ID field (PRO-163)", () => {
  it("shows Organization ID field with live validation, availability check, and submits custom Organization ID", async () => {
    vi.mocked(api.organizationSlugAvailability).mockResolvedValue({
      slug: "acme-labs",
      available: true,
      reason: "available",
    });
    vi.mocked(api.organizationCreate).mockResolvedValue({
      id: "org-1",
      name: "Acme Labs",
      slug: "acme-labs",
      role: "owner",
      selected: true,
    });

    const onCreated = vi.fn();
    render(
      <OrganizationStep
        accountEmail="owner@example.test"
        contextRevision="rev-1"
        creation={null}
        onRecord={vi.fn()}
        onCreated={onCreated}
      />,
    );

    fireEvent.change(screen.getByLabelText("Organization name"), { target: { value: "Acme Labs" } });
    const idInput = screen.getByLabelText("Organization ID") as HTMLInputElement;
    expect(idInput.placeholder).toBe("acme-labs");

    // Too short slug disables create
    fireEvent.change(idInput, { target: { value: "ab" } });
    expect((screen.getByRole("button", { name: "Create organization" }) as HTMLButtonElement).disabled).toBe(true);

    // Valid available slug shows Available and submits custom slug
    fireEvent.change(idInput, { target: { value: "acme-labs" } });
    await screen.findByText("Available");
    expect(api.organizationSlugAvailability).toHaveBeenCalledWith("acme-labs");

    fireEvent.click(screen.getByRole("button", { name: "Create organization" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("org-1"));
    expect(api.organizationCreate).toHaveBeenCalledWith("Acme Labs", expect.any(String), "acme-labs");
  });

  it("debounces slug availability checks by 300ms and preserves autoFocus on Organization name", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.organizationSlugAvailability).mockResolvedValue({
        slug: "acme-team",
        available: true,
        reason: "available",
      });
      render(
        <OrganizationStep
          accountEmail="owner@example.test"
          contextRevision="rev-1"
          creation={null}
          onRecord={vi.fn()}
          onCreated={vi.fn()}
        />,
      );
      const nameInput = screen.getByLabelText("Organization name");
      expect(document.activeElement).toBe(nameInput);

      const idInput = screen.getByLabelText("Organization ID");
      fireEvent.change(idInput, { target: { value: "acm" } });
      vi.advanceTimersByTime(150);
      fireEvent.change(idInput, { target: { value: "acme" } });
      vi.advanceTimersByTime(150);
      fireEvent.change(idInput, { target: { value: "acme-team" } });
      expect(api.organizationSlugAvailability).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(300);
      expect(api.organizationSlugAvailability).toHaveBeenCalledTimes(1);
      expect(api.organizationSlugAvailability).toHaveBeenCalledWith("acme-team");
    } finally {
      vi.useRealTimers();
    }
  });
});
