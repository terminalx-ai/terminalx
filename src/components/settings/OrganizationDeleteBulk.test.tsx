import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus, OrganizationSummary } from "@/lib/api";
import { OrganizationDeleteBulk } from "./OrganizationDeleteBulk";

const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus, remove: vi.fn(), privacy: false }));
vi.mock("@/lib/account", () => ({ useAccount: () => ({ status: mocks.status }), getAccount: () => ({ status: mocks.status }), deleteOrganization: mocks.remove, refreshAccount: vi.fn(async () => {}) }));
vi.mock("@/lib/dataPrivacy", () => ({ useDataPrivacy: () => ({ enabled: mocks.privacy }), privacyEnabled: () => mocks.privacy }));
vi.mock("@/lib/organizationVisibility", () => ({ organizationName: (org: OrganizationSummary) => org.isPersonal ? "Personal" : org.name }));
vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { organizationConsoleOpen: vi.fn() } }));
vi.mock("@/lib/desktopOrganizations", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/desktopOrganizations")>(), refreshDesktopOrganizations: vi.fn(async () => {}) }));
const org = (id: string, overrides: Partial<OrganizationSummary> = {}): OrganizationSummary => ({ id, name: id, role: "owner", isPersonal: false, ...overrides });
const start = () => {
  fireEvent.click(screen.getByRole("button", { name: "Delete organizations…" }));
  fireEvent.click(screen.getByRole("button", { name: "Select all eligible" }));
  fireEvent.click(screen.getByRole("button", { name: "Review selected organizations" }));
};
const confirm = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
  fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: `Delete ${name} permanently` }));
};
beforeEach(() => {
  mocks.privacy = false;
  mocks.status = { state: "signed-in", identity: { email: "test@example.invalid", name: "Test", organization: "A" },
    context: { account: "test-account", revision: "r1", scope: "test" }, expiresAt: null, lastError: null, organizations: [org("A"), org("B")] };
  mocks.remove.mockReset().mockImplementation(async ({ organizationId }) => {
    mocks.status = { ...mocks.status, context: { ...mocks.status.context!, revision: "r2" }, organizations: mocks.status.organizations!.filter((item) => item.id !== organizationId) };
  });
});
afterEach(cleanup);

describe("desktop bulk organization deletion", () => {
  it("requires each exact name and uses refreshed context for the next deletion", async () => {
    render(<OrganizationDeleteBulk />); start();
    fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
    fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: "a" } });
    expect(screen.getByRole("button", { name: "Delete A permanently" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete A permanently" }));
    await waitFor(() => expect(screen.getByText("A: Deleted")).toBeTruthy());
    expect(mocks.remove).toHaveBeenCalledExactlyOnceWith({ organizationId: "A", contextRevision: "r1", confirmationName: "A" });
    expect(screen.queryByLabelText("Organization name to delete")).toBeNull();
    confirm("B");
    await waitFor(() => expect(screen.getByText("B: Deleted")).toBeTruthy());
    expect(mocks.remove).toHaveBeenLastCalledWith({ organizationId: "B", contextRevision: "r2", confirmationName: "B" });
  });

  it("reports pending cleanup separately and asks for the next name", async () => {
    mocks.remove.mockRejectedValueOnce({ code: "organization_delete_pending" });
    render(<OrganizationDeleteBulk />); start(); confirm("A");
    await screen.findByText(/A: Deletion requested/);
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    confirm("B");
    await screen.findByText("B: Deleted");
  });

  it("allows admins and disables personal, member and required-SSO organizations", () => {
    mocks.status.organizations!.push(org("Personal", { isPersonal: true }), org("Admin", { role: "admin" }), org("Member", { role: "member" }),
      org("SSO", { sso: { enabled: true, required: true, canBypass: false, providerName: "Test", connectionId: "test", protocol: "saml" } }));
    render(<OrganizationDeleteBulk />);
    fireEvent.click(screen.getByRole("button", { name: "Delete organizations…" }));
    expect(screen.getByLabelText("Select Admin for deletion").hasAttribute("disabled")).toBe(false);
    for (const name of ["Personal", "Member", "SSO"]) expect(screen.getByLabelText(`Select ${name} for deletion`).hasAttribute("disabled")).toBe(true);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("reports partial failure, permits skipping it, and cancels remaining work without sending", async () => {
    mocks.status.organizations!.push(org("C"));
    mocks.remove.mockRejectedValueOnce({ code: "organization_delete_blocked" });
    render(<OrganizationDeleteBulk />); start(); confirm("A");
    await waitFor(() => expect(screen.getByRole("list", { name: "Organization deletion results" }).textContent).toContain("Finish cloud cleanup"));
    expect(mocks.remove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Skip A" }));
    confirm("B");
    await waitFor(() => expect(screen.getByText("B: Deleted")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Cancel remaining deletions" }));
    expect(screen.getByText("C: Cancelled")).toBeTruthy();
    expect(mocks.remove).toHaveBeenCalledTimes(2);
  });

  it("cancels a typed confirmation without sending or retaining it", () => {
    render(<OrganizationDeleteBulk />); start();
    fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
    fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: "A" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel remaining deletions" }));
    expect(mocks.remove).not.toHaveBeenCalled();
    start();
    fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
    expect((screen.getByLabelText("Organization name to delete") as HTMLInputElement).value).toBe("");
  });

  it("stops on an unknown result without sending the rest", async () => {
    mocks.remove.mockRejectedValueOnce(new Error("network"));
    render(<OrganizationDeleteBulk />); start(); confirm("A");
    await waitFor(() => expect(screen.getByRole("list").textContent).toContain("may have completed"));
    expect(screen.queryByRole("button", { name: "Skip B" })).toBeNull();
    expect(screen.getByRole("button", { name: "Select all eligible" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Refresh account before continuing" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Select all eligible" }).hasAttribute("disabled")).toBe(false));
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });

  it("discards in-flight outcomes and the queue after an account change", async () => {
    let settle!: () => void;
    mocks.remove.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
    const view = render(<OrganizationDeleteBulk />); start(); confirm("A");
    expect(screen.getByRole("button", { name: "Cancel remaining deletions" }).hasAttribute("disabled")).toBe(true);
    mocks.status = { ...mocks.status, context: { account: "different", scope: "other", revision: "other" } };
    view.rerender(<OrganizationDeleteBulk />);
    await act(async () => settle());
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByLabelText("Organization name to delete")).toBeNull();
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });

  it("invalidates a confirmation on refresh and hides everything in privacy mode", () => {
    const view = render(<OrganizationDeleteBulk />); start();
    fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
    mocks.status = { ...mocks.status, context: { ...mocks.status.context!, revision: "refreshed" } };
    view.rerender(<OrganizationDeleteBulk />);
    expect(screen.queryByLabelText("Organization name to delete")).toBeNull();
    mocks.privacy = true; view.rerender(<OrganizationDeleteBulk />);
    expect(screen.queryByRole("region")).toBeNull();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it.each(["role", "personal", "sso"])("revokes an already typed confirmation when %s protection changes", (protection) => {
    const view = render(<OrganizationDeleteBulk />); start();
    fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
    fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: "A" } });
    const changed = { ...mocks.status.organizations![0] };
    if (protection === "role") changed.role = "member";
    if (protection === "personal") changed.isPersonal = true;
    if (protection === "sso") changed.sso = { enabled: true, required: true, providerName: "Test", connectionId: "test", protocol: "saml" };
    mocks.status = { ...mocks.status, organizations: [changed, mocks.status.organizations![1]] };
    view.rerender(<OrganizationDeleteBulk />);
    expect(screen.queryByRole("button", { name: "Delete A permanently" })).toBeNull();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Skip A" })).toBeTruthy();
  });

  it("rechecks the native account snapshot before sending even before React rerenders", async () => {
    render(<OrganizationDeleteBulk />); start();
    fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
    fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: "A" } });
    mocks.status = { ...mocks.status, context: { ...mocks.status.context!, account: "other" } };
    fireEvent.click(screen.getByRole("button", { name: "Delete A permanently" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("account or organization changed"));
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});
