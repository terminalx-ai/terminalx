import { refreshRosterFlags } from "@/test/rosterFlags";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import { organizationMembers, type OrganizationRoster } from "@/lib/organizationMembers";
import { resetPeople } from "@/lib/cloudPeople";
import { OrganizationMembers } from "./OrganizationMembers";

vi.mock("@/lib/organizationMembers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organizationMembers")>()),
  organizationMembers: {
    list: vi.fn(),
    invite: vi.fn(),
    revokeInvite: vi.fn(),
    updateRole: vi.fn(),
    remove: vi.fn(),
  },
}));

vi.mock("@/lib/account", async () => (await import("@/test/rosterFlags")).rosterFlagAccountMock);

const privacy = vi.hoisted(() => ({ ready: true, enabled: false, managed: false }));
vi.mock("@/lib/dataPrivacy", async (original) => ({
  ...await original<typeof import("@/lib/dataPrivacy")>(),
  useDataPrivacy: () => privacy,
}));

const api = vi.mocked(organizationMembers);

const roster = (overrides: Partial<OrganizationRoster> = {}): OrganizationRoster => ({
  members: [
    { userId: "owner-1", email: "owner@example.com", displayName: "Olive Owner", role: "owner" },
    { userId: "admin-1", email: "admin@example.com", role: "admin" },
    { userId: "member-1", email: "member@example.com", role: "member" },
  ],
  pendingInvites: [
    { email: "pending@example.com", role: "member", createdAt: 1, expiresAt: Date.now() + 86_400_000, status: "pending" },
    { email: "stale@example.com", role: "admin", createdAt: 1, expiresAt: 2, status: "expired" },
  ],
  viewerRole: "admin",
  canManageMembers: true,
  contextRevision: "rev-1",
  ...overrides,
});

const renderAs = async (email = "admin@example.com", contextRevision = "account-1") => {
  const view = render(<OrganizationMembers accountEmail={email} contextRevision={contextRevision} />);
  await screen.findByRole("list", { name: "Organization members" });
  return view;
};

beforeEach(() => {
  vi.resetAllMocks();
  privacy.enabled = false;
  refreshRosterFlags();
  api.list.mockResolvedValue(roster());
});
afterEach(() => { cleanup(); resetPeople(); });

it("lists members and pending invitations with their status", async () => {
  await renderAs();
  const members = screen.getByRole("list", { name: "Organization members" });
  expect(within(members).getByText("Olive Owner")).toBeTruthy();
  expect(within(members).getByText("(you)")).toBeTruthy();
  const invites = screen.getByRole("list", { name: "Pending invitations" });
  expect(within(invites).getByRole("listitem", { name: "pending@example.com" }).textContent).toContain("Pending");
  expect(within(invites).getByRole("listitem", { name: "stale@example.com" }).textContent).toContain("Expired");
});

it("shows only the server-projected Teams seat usage", async () => {
  const props = { accountEmail: "admin@example.com", contextRevision: "account-1" };
  const page = <OrganizationMembers {...props} plan={{
    plan: "teams", seatsUsed: 4, memberLimit: 7, upgradeTarget: "plans",
    catalog: { teams: { currency: "USD", unitAmountMinor: 2300, interval: "month", memberLimit: 7 } },
  }} />;
  const view = render(page);
  await screen.findByText("4 of 7 seats used on Teams");
  expect(screen.getByText("1 pending invite takes a seat when accepted")).toBeTruthy();
  privacy.enabled = true;
  view.rerender(<OrganizationMembers {...page.props} />);
  expect(screen.queryByText(/seats used on Teams/)).toBeNull();
});

it("shows a clear message when the organization has reached its member limit", async () => {
  api.invite.mockRejectedValue({ status: 409, code: "organization_member_limit_reached" });
  await renderAs();
  fireEvent.change(screen.getByRole("textbox", { name: "Invite email" }), { target: { value: "new@example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Invite" }));
  await screen.findByText("This organization has reached its member limit.");
});

it("never offers controls for the owner or the viewer's own row", async () => {
  await renderAs();
  expect(screen.queryByRole("combobox", { name: "Role for owner@example.com" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Remove owner@example.com" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Role for admin@example.com" })).toBeNull();
  expect(screen.getByRole("combobox", { name: "Role for member@example.com" })).toBeTruthy();
});

it("is read-only for an ordinary member", async () => {
  api.list.mockResolvedValue(roster({ viewerRole: "member", canManageMembers: false }));
  await renderAs("member@example.com");
  expect(screen.getByText("Only owners and admins can invite or manage members.")).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "Invite email" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: /Role for/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /Revoke invite/ })).toBeNull();
});

it("validates the address and refuses an existing member before sending", async () => {
  await renderAs();
  const input = screen.getByRole("textbox", { name: "Invite email" });
  const submit = screen.getByRole("button", { name: "Invite" }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: "not-an-email" } });
  expect(screen.getByText("Enter a valid email address.")).toBeTruthy();
  expect(submit.disabled).toBe(true);
  fireEvent.change(input, { target: { value: "MEMBER@example.com" } });
  expect(screen.getByText("That person is already a member.")).toBeTruthy();
  expect(submit.disabled).toBe(true);
  expect(api.invite).not.toHaveBeenCalled();
});

it("invites with the chosen role and the roster's context revision, then shows the link", async () => {
  api.invite.mockResolvedValue(
    roster({
      contextRevision: "rev-2",
      invite: { email: "new@example.com", role: "admin", inviteUrl: "https://console.test/invite/abc", emailSent: false, deduplicated: false },
    }),
  );
  await renderAs();
  fireEvent.change(screen.getByRole("textbox", { name: "Invite email" }), { target: { value: " new@example.com " } });
  fireEvent.change(screen.getByRole("combobox", { name: "Invite role" }), { target: { value: "admin" } });
  fireEvent.click(screen.getByRole("button", { name: "Invite" }));
  await screen.findByText("https://console.test/invite/abc");
  expect(api.invite).toHaveBeenCalledWith("new@example.com", "admin", "rev-1");
  expect(screen.getByRole("status").textContent).toContain("could not be sent");
  expect((screen.getByRole("textbox", { name: "Invite email" }) as HTMLInputElement).value).toBe("");
});

it("resends and revokes pending invitations", async () => {
  api.invite.mockResolvedValue(
    roster({ invite: { email: "stale@example.com", role: "admin", emailSent: true, deduplicated: false } }),
  );
  api.revokeInvite.mockResolvedValue(roster({ pendingInvites: [] }));
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Resend invite to stale@example.com" }));
  await screen.findByText("Invite emailed to stale@example.com.");
  expect(api.invite).toHaveBeenCalledWith("stale@example.com", "admin", "rev-1");

  fireEvent.click(screen.getByRole("button", { name: "Revoke invite to pending@example.com" }));
  await waitFor(() => expect(screen.queryByRole("list", { name: "Pending invitations" })).toBeNull());
  expect(api.revokeInvite).toHaveBeenCalledWith("pending@example.com", "rev-1");
});

it("explains a rate-limited resend and re-reads the roster", async () => {
  api.invite.mockRejectedValue({ code: "invite_recently_sent", status: 429, retryAfterSeconds: 42 });
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Resend invite to pending@example.com" }));
  await screen.findByText("An invite was just sent to that address. Try again in 42 seconds.");
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  // The refusal stays visible after the re-read and the controls unlock.
  expect(screen.getByText("An invite was just sent to that address. Try again in 42 seconds.")).toBeTruthy();
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Resend invite to pending@example.com" }) as HTMLButtonElement).disabled).toBe(false),
  );
});

it("allows only one administrative action at a time", async () => {
  let finish!: (value: OrganizationRoster) => void;
  api.revokeInvite.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Revoke invite to pending@example.com" }));
  fireEvent.click(screen.getByRole("button", { name: "Revoke invite to pending@example.com" }));
  expect((screen.getByRole("button", { name: "Resend invite to stale@example.com" }) as HTMLButtonElement).disabled).toBe(true);
  expect(api.revokeInvite).toHaveBeenCalledTimes(1);
  finish(roster());
  await waitFor(() => expect((screen.getByRole("button", { name: "Resend invite to stale@example.com" }) as HTMLButtonElement).disabled).toBe(false));
});

it("changes a role and surfaces a server refusal", async () => {
  api.updateRole.mockResolvedValueOnce(
    roster({ members: roster().members.map((m) => (m.userId === "member-1" ? { ...m, role: "admin" } : m)) }),
  );
  await renderAs();
  fireEvent.change(screen.getByRole("combobox", { name: "Role for member@example.com" }), { target: { value: "admin" } });
  await waitFor(() =>
    expect((screen.getByRole("combobox", { name: "Role for member@example.com" }) as HTMLSelectElement).value).toBe("admin"),
  );
  expect(api.updateRole).toHaveBeenCalledWith("member-1", "admin", "rev-1");

  api.updateRole.mockRejectedValueOnce({ code: "forbidden", status: 403, retryAfterSeconds: null });
  fireEvent.change(screen.getByRole("combobox", { name: "Role for member@example.com" }), { target: { value: "member" } });
  await screen.findByText("Only organization owners and admins can manage members.");
});

it.each([
  [{ code: "organization_requires_pro", status: 402, retryAfterSeconds: null }, "Inviting and changing roles requires TerminalX Pro."],
  [{ code: "forbidden", status: 403, retryAfterSeconds: null }, "Only organization owners and admins can manage members."],
  [new Error("network"), "TerminalX could not reach the account service. Try again."],
])("puts the role select back to the server's value when a change is refused (%#)", async (refusal, message) => {
  let refuse!: (reason: unknown) => void;
  api.updateRole.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
  await renderAs();
  const select = () => screen.getByRole("combobox", { name: "Role for member@example.com" }) as HTMLSelectElement;
  fireEvent.change(select(), { target: { value: "admin" } });
  // While it saves, the select shows what was asked for.
  await waitFor(() => expect(select().disabled).toBe(true));
  expect(select().value).toBe("admin");

  refuse(refusal);
  await screen.findByText(message);
  // Refused: the role shown is the one the server still holds, not the one asked for.
  await waitFor(() => expect(select().disabled).toBe(false));
  expect(select().value).toBe("member");
  // And the next attempt starts from it.
  api.updateRole.mockResolvedValueOnce(roster({ members: roster().members.map((m) => (m.userId === "member-1" ? { ...m, role: "admin" } : m)) }));
  fireEvent.change(select(), { target: { value: "admin" } });
  await waitFor(() => expect(api.updateRole).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(select().disabled).toBe(false));
  expect(select().value).toBe("admin");
});

it("retries a roster read that could not reach the service once, quietly, before showing an error", async () => {
  api.list.mockReset();
  api.list.mockRejectedValueOnce({ code: "organization_members_unavailable", status: null, retryAfterSeconds: null }).mockResolvedValue(roster());
  render(<OrganizationMembers accountEmail="admin@example.com" contextRevision="account-1" />);
  // Still loading while it waits to ask again: no error and no Retry button.
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(1));
  expect(screen.getByText("Loading members…")).toBeTruthy();
  expect(screen.queryByText(/could not reach the account service/)).toBeNull();
  await screen.findByRole("list", { name: "Organization members" }, { timeout: 3000 });
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/could not reach the account service/)).toBeNull();
});

it("shows the error with Retry when the second read fails too, and a refusal with a reason at once", async () => {
  api.list.mockReset();
  api.list.mockRejectedValue({ code: "organization_members_unavailable", status: null, retryAfterSeconds: null });
  const view = render(<OrganizationMembers accountEmail="admin@example.com" contextRevision="account-1" />);
  await screen.findByText("TerminalX could not reach the account service. Try again.", {}, { timeout: 3000 });
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  view.unmount();

  // A refusal that names its reason is not asked twice.
  api.list.mockReset();
  api.list.mockRejectedValue({ code: "account_signed_out", status: null, retryAfterSeconds: null });
  render(<OrganizationMembers accountEmail="admin@example.com" contextRevision="account-2" />);
  await screen.findByText("Sign in to manage organization members.");
  expect(api.list).toHaveBeenCalledTimes(1);
});

it("removes a member only after confirmation", async () => {
  api.remove.mockResolvedValue(roster({ members: roster().members.filter((m) => m.userId !== "member-1") }));
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Remove member@example.com" }));
  expect(api.remove).not.toHaveBeenCalled();
  expect(screen.getByText(/loses access to this organization immediately/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() => expect(screen.queryByRole("listitem", { name: "member@example.com" })).toBeNull());
  expect(api.remove).toHaveBeenCalledWith("member-1", "rev-1");
});

it("reloads for a new account context and ignores the previous context's late result", async () => {
  let late!: (value: OrganizationRoster) => void;
  api.list.mockReturnValueOnce(new Promise((resolve) => (late = resolve)));
  api.list.mockResolvedValueOnce(roster({ contextRevision: "rev-b", members: [{ userId: "b", email: "b@example.com", role: "owner" }] }));
  const view = render(<OrganizationMembers accountEmail="admin@example.com" contextRevision="account-a" />);
  view.rerender(<OrganizationMembers accountEmail="admin@example.com" contextRevision="account-b" />);
  await screen.findByRole("listitem", { name: "b@example.com" });
  late(roster());
  await Promise.resolve();
  expect(screen.queryByRole("listitem", { name: "member@example.com" })).toBeNull();
});

it("hides invite and resend when the organization cannot invite, but keeps revoke", async () => {
  api.list.mockResolvedValue(roster({ canInvite: false }));
  await renderAs();
  expect(screen.queryByRole("textbox", { name: "Invite email" })).toBeNull();
  expect(screen.getByText("This organization cannot invite members.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Resend invite/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Revoke invite to pending@example.com" })).toBeTruthy();
});

it("stops offering a link once its invite is revoked", async () => {
  api.invite.mockResolvedValue(
    roster({
      invite: { email: "pending@example.com", role: "member", inviteUrl: "https://console.test/invite/old", emailSent: false, deduplicated: false },
    }),
  );
  api.revokeInvite.mockResolvedValue(roster({ pendingInvites: [] }));
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Resend invite to pending@example.com" }));
  await screen.findByText("https://console.test/invite/old");
  fireEvent.click(screen.getByRole("button", { name: "Revoke invite to pending@example.com" }));
  await waitFor(() => expect(screen.queryByText("https://console.test/invite/old")).toBeNull());
});

it("keeps a mutation result when an older refresh finishes after it", async () => {
  let stale!: (value: OrganizationRoster) => void;
  await renderAs();
  api.list.mockReturnValueOnce(new Promise((resolve) => (stale = resolve)));
  api.remove.mockResolvedValue(roster({ members: roster().members.filter((m) => m.userId !== "member-1") }));
  fireEvent.click(screen.getByRole("button", { name: "Refresh members" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove member@example.com" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await waitFor(() => expect(screen.queryByRole("listitem", { name: "member@example.com" })).toBeNull());
  stale(roster());
  await Promise.resolve();
  await Promise.resolve();
  expect(screen.queryByRole("listitem", { name: "member@example.com" })).toBeNull();
  expect((screen.getByRole("button", { name: "Refresh members" }) as HTMLButtonElement).disabled).toBe(false);
});

it("says the outcome is unknown when a sent change loses its response", async () => {
  api.remove.mockRejectedValue({ code: "organization_members_outcome_unknown", status: null, retryAfterSeconds: null });
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Remove member@example.com" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  await screen.findByText(/may or may not have been applied/);
});

it("opens the shared profile from an avatar and the row menu, and copies user info with a toast", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "View profile: Olive Owner" }));
  const profile = await screen.findByRole("dialog", { name: "Profile of Olive Owner" });
  expect(within(profile).getByText("owner@example.com")).toBeTruthy();
  fireEvent.keyDown(profile, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Olive Owner" }), { key: "ArrowDown" });
  openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Copy user info" }));
  await screen.findByText("User info copied.");
  expect(writeText).toHaveBeenCalledWith("Name: Olive Owner\nEmail: owner@example.com\nUser ID: owner-1");
  openMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "View profile" }));
  expect(await screen.findByRole("dialog", { name: "Profile of Olive Owner" })).toBeTruthy();
});

it("reports a failed clipboard write without a success toast", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  await renderAs();
  fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Olive Owner" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Copy user info" }));
  await screen.findByText("Could not copy user info. Try again.");
  expect(screen.queryByText("User info copied.")).toBeNull();
});

it("keeps the existing members controls without profile or copy surfaces while the flag is absent", async () => {
  refreshRosterFlags([]);
  await renderAs();
  expect(screen.queryByRole("button", { name: /View profile|Actions for/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Remove member@example.com" })).toBeTruthy();
  cleanup();
  await renderAs();
  expect(api.list).toHaveBeenCalledTimes(2);
});

it("unmounts an open profile and row actions on an account refresh kill", async () => {
  await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "View profile: Olive Owner" }));
  await screen.findByRole("dialog", { name: "Profile of Olive Owner" });
  act(() => refreshRosterFlags([]));
  await screen.findByRole("list", { name: "Organization members" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: /View profile|Actions for/ })).toBeNull();
});

it("reconciles a successful removal after Members closes", async () => {
  const { readOrganizationRoster } = await import("@/lib/organizationRoster");
  let finish!: (value: OrganizationRoster) => void;
  api.remove.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const view = await renderAs();
  fireEvent.click(screen.getByRole("button", { name: "Remove member@example.com" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
  view.unmount();
  await act(async () => finish(roster({ members: roster().members.filter((member) => member.userId !== "member-1") })));
  expect((await readOrganizationRoster("org-1")).members.some((member) => member.userId === "member-1")).toBe(false);
  expect(api.list).toHaveBeenCalledTimes(1);
});

it.each(["older-first", "newer-first"])("ignores a retired Members read after an event refresh (%s)", async (order) => {
  const { invalidateOrganizationRoster } = await import("@/lib/organizationRoster");
  let older!: (value: OrganizationRoster) => void;
  let newer!: (value: OrganizationRoster) => void;
  api.list.mockReturnValueOnce(new Promise((resolve) => { older = resolve; }));
  api.list.mockReturnValueOnce(new Promise((resolve) => { newer = resolve; }));
  render(<OrganizationMembers organizationId="org-1" accountEmail="admin@example.com" contextRevision="account-1" />);
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(1));
  act(() => invalidateOrganizationRoster("org-1"));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  await act(async () => {
    if (order === "older-first") { older(roster()); await Promise.resolve(); newer(roster()); }
    else { newer(roster()); await Promise.resolve(); older(roster()); }
  });
  await screen.findByRole("list", { name: "Organization members" });
  expect(screen.queryByText("Your account or organization changed. The list has been refreshed.")).toBeNull();
});
