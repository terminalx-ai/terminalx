import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import { OrganizationsTabState } from "./OrganizationsTabState";
const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus, ready: true, refresh: vi.fn() }));
vi.mock("@/lib/account", () => ({ useAccount: () => ({ status: mocks.status, ready: mocks.ready, busy: false }), refreshAccount: mocks.refresh }));
vi.mock("@/lib/desktopOrganizations", () => ({ refreshDesktopOrganizations: mocks.refresh }));
beforeEach(() => {
  mocks.ready = true;
  mocks.status = { state: "signed-in", identity: null, expiresAt: null, lastError: null };
  mocks.refresh.mockReset().mockResolvedValue(undefined);
});
afterEach(cleanup);
it("distinguishes a missing membership response from an authoritative empty list", () => {
  const view = render(<OrganizationsTabState />);
  expect(screen.getByRole("status").textContent).toBe("Loading organizations…");
  mocks.status.organizations = [];
  view.rerender(<OrganizationsTabState />);
  expect(screen.getByRole("status").textContent).toBe("You do not belong to any organizations yet.");
});
it("offers retry when discovery fails, including a rejected refresh", async () => {
  mocks.status.lastError = "private transport detail";
  mocks.refresh.mockRejectedValueOnce(new Error("network"));
  render(<OrganizationsTabState />);
  expect(screen.getByRole("alert").textContent).toContain("Could not refresh your organizations");
  expect(screen.queryByText("private transport detail")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh organizations" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh organizations" }).hasAttribute("disabled")).toBe(false));
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
});
