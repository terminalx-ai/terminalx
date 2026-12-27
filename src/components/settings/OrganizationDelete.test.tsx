import { useLayoutEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrganizationDelete } from "./OrganizationDelete";
import type { OrganizationSummary } from "@/lib/api";

const consoleOpen = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/api", () => ({ api: { organizationConsoleOpen: consoleOpen } }));
const copyText = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("@/lib/clipboard", () => ({ copyText }));

const organization: OrganizationSummary = { id: "org-test", name: "Test organization", role: "owner", isPersonal: false };
const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const typeName = (name = organization.name) => fireEvent.change(screen.getByLabelText("Organization name to delete"), { target: { value: name } });
const open = () => fireEvent.click(screen.getByRole("button", { name: "Delete organization…" }));
const confirm = () => screen.getByRole("button", { name: `Delete ${organization.name} permanently` }) as HTMLButtonElement;
afterEach(cleanup);

describe("OrganizationDelete", () => {
  it("protects personal organizations even when the caller omits a restriction", () => {
    render(<OrganizationDelete organization={{ ...organization, isPersonal: true }} contextRevision="r1" remove={vi.fn()} onDeleted={vi.fn()} />);
    expect(screen.getByText("Personal organizations cannot be deleted.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
  it.each(["member", "unknown"])("offers no deletion to %s", (role) => {
    const remove = vi.fn();
    render(<OrganizationDelete organization={{ ...organization, role }} contextRevision="r1" remove={remove} onDeleted={vi.fn()} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it("lets an admin request cleanup without reporting a completed deletion", async () => {
    const remove = vi.fn().mockRejectedValue({ code: "organization_delete_pending" });
    const onDeleted = vi.fn();
    render(<OrganizationDelete organization={{ ...organization, role: "admin" }} contextRevision="r1" remove={remove} onDeleted={onDeleted} />);
    open(); typeName(); fireEvent.click(confirm());
    expect((await screen.findByRole("status")).textContent).toContain("Cloud cleanup");
    expect(screen.queryByRole("button")).toBeNull();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("requires the exact named test organization and sends its captured organization/context only once", async () => {
    const sent = deferred();
    const remove = vi.fn(() => sent.promise);
    const onDeleted = vi.fn();
    render(<OrganizationDelete organization={organization} contextRevision="r1" remove={remove} onDeleted={onDeleted} />);
    open();
    expect(confirm().disabled).toBe(true);
    typeName("test organization");
    expect(confirm().disabled).toBe(true);
    typeName();
    fireEvent.click(confirm());
    fireEvent.click(confirm());
    expect(remove).toHaveBeenCalledExactlyOnceWith({ organizationId: "org-test", contextRevision: "r1", confirmationName: "Test organization" });
    expect(onDeleted).not.toHaveBeenCalled();
    await act(async () => sent.resolve());
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it("shows the name selectable, copies it in one click, and a pasted copy with stray spaces enables deletion of the exact name", async () => {
    const remove = vi.fn(async () => {});
    render(<OrganizationDelete organization={organization} contextRevision="r1" remove={remove} onDeleted={vi.fn()} />);
    open();
    const name = screen.getByTestId("organization-delete-name");
    expect(name.textContent).toBe(organization.name);
    expect(name.className).toContain("select-text");
    fireEvent.click(screen.getByRole("button", { name: "Copy name" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledExactlyOnceWith(organization.name));
    expect(await screen.findByText("Copied")).toBeTruthy();
    typeName(`  ${organization.name} `);
    expect(confirm().disabled).toBe(false);
    fireEvent.click(confirm());
    // The server compares exactly: the organization's own name is sent, never the typed text.
    expect(remove).toHaveBeenCalledExactlyOnceWith({ organizationId: "org-test", contextRevision: "r1", confirmationName: "Test organization" });
  });

  it("explains a failed copy without blocking typing", async () => {
    copyText.mockRejectedValueOnce(new Error("denied"));
    render(<OrganizationDelete organization={organization} contextRevision="r1" remove={vi.fn()} onDeleted={vi.fn()} />);
    open();
    fireEvent.click(screen.getByRole("button", { name: "Copy name" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not copy the name");
    typeName();
    expect(confirm().disabled).toBe(false);
  });

  it("cancel spends the typed name without sending", () => {
    const remove = vi.fn();
    render(<OrganizationDelete organization={organization} contextRevision="r1" remove={remove} onDeleted={vi.fn()} />);
    open(); typeName();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    open();
    expect(confirm().disabled).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  it("shows backend cleanup guidance, retains the exact name, and never retries a refusal automatically", async () => {
    const remove = vi.fn().mockRejectedValue({ code: "organization_delete_blocked" });
    const onDeleted = vi.fn();
    render(<OrganizationDelete organization={organization} contextRevision="r1" remove={remove} onDeleted={onDeleted} />);
    open(); typeName(); fireEvent.click(confirm());
    expect((await screen.findByRole("alert")).textContent).toContain("Finish cloud cleanup");
    expect(onDeleted).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Organization name to delete") as HTMLInputElement).value).toBe(organization.name);
    expect(remove).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Open Test organization cleanup settings" }));
    await waitFor(() => expect(consoleOpen).toHaveBeenCalledWith("org-test"));
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("hides cleanup settings button on non-cleanup auth errors like invalid_access_token", async () => {
    const remove = vi.fn().mockRejectedValue({ code: "invalid_access_token" });
    render(<OrganizationDelete organization={organization} contextRevision="r1" remove={remove} onDeleted={vi.fn()} />);
    open(); typeName(); fireEvent.click(confirm());
    expect((await screen.findByRole("alert")).textContent).toContain("Refresh your account");
    expect(screen.queryByRole("button", { name: "Open Test organization cleanup settings" })).toBeNull();
  });

  it("invalidates an unsent confirmation when the account context changes", () => {
    const remove = vi.fn(); const onDeleted = vi.fn();
    const view = (revision: string) => <OrganizationDelete organization={organization} contextRevision={revision} remove={remove} onDeleted={onDeleted} />;
    const { rerender } = render(view("r1"));
    open(); typeName(); rerender(view("r2"));
    expect(screen.queryByLabelText("Organization name to delete")).toBeNull();
    open(); expect(confirm().disabled).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)("does not let a late %s navigate or display an old error in another organization", async (settle) => {
    const sent = deferred(); const remove = vi.fn(() => sent.promise); const onDeleted = vi.fn();
    const view = (org: OrganizationSummary) => <OrganizationDelete organization={org} contextRevision="r1" remove={remove} onDeleted={onDeleted} />;
    const { rerender } = render(view(organization));
    open(); typeName(); fireEvent.click(confirm());
    rerender(view({ ...organization, id: "org-b", name: "Beta" }));
    await act(async () => { if (settle === "resolve") sent.resolve(); else sent.reject(new Error("Old failure")); });
    expect(onDeleted).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    open();
    expect(screen.getByTestId("organization-delete-name").textContent).toBe("Beta");
  });

  it("keeps a press made the moment it appears", () => {
    // After it is on the page and before its effects have run: where a press lands when the app is busy.
    const PressedAtOnce = () => {
      useLayoutEffect(() => { open(); }, []);
      return <OrganizationDelete organization={organization} contextRevision="r1" remove={vi.fn()} onDeleted={vi.fn()} />;
    };
    render(<PressedAtOnce />);
    expect(screen.getByLabelText("Organization name to delete")).toBeTruthy();
  });

  it("revoking the owner role removes the confirmation", () => {
    const remove = vi.fn(); const onDeleted = vi.fn();
    const view = (role: string) => <OrganizationDelete organization={{ ...organization, role }} contextRevision="r1" remove={remove} onDeleted={onDeleted} />;
    const { rerender } = render(view("owner")); open(); typeName(); rerender(view("admin"));
    expect(screen.queryByLabelText("Organization name to delete")).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it("renders the eligibility restriction instead of a destructive button", async () => {
    render(<OrganizationDelete organization={{ ...organization, isPersonal: true }} contextRevision="r1" unavailableReason="Personal organizations cannot be deleted." remove={vi.fn()} onDeleted={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("Personal organizations cannot be deleted.")).toBeTruthy());
    expect(screen.queryByRole("button")).toBeNull();
  });
});
