// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AccountScreen from "../app/account";

const mocks = vi.hoisted(() => ({ snapshot: {} as any, catalog: {} as any, user: {} as any, push: vi.fn(), unwatch: vi.fn() }));
vi.mock("@mobile/cloud/CloudProvider", () => ({ useCloudCatalog: () => mocks.catalog, useCatalogSnapshot: () => mocks.snapshot }));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({ session: mocks.user ? { user: mocks.user } : null, signOut: vi.fn() }) }));
vi.mock("expo-router", async () => {
  const { useEffect } = await import("react");
  return { useRouter: () => ({ push: mocks.push, back: vi.fn() }), useFocusEffect: (run: () => void) => useEffect(run, [run]) };
});
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: {} }) }));
vi.mock("react-native", () => {
  const View = ({ children }: any) => <div>{children}</div>;
  return { View, KeyboardAvoidingView: View, ScrollView: View, Platform: { OS: "ios" }, Alert: { alert: vi.fn() }, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: ({ children, accessibilityRole }: any) => <span role={accessibilityRole}>{children}</span>,
    Pressable: ({ children, onPress, accessibilityLabel, accessibilityRole, accessibilityState, disabled }: any) => <button role={accessibilityRole ?? "button"} aria-label={accessibilityLabel} aria-checked={accessibilityState?.checked} disabled={disabled} onClick={onPress}>{children}</button> };
});
vi.mock("@mobile/ui/TextField", () => ({ TextField: ({ accessibilityLabel, value, onChangeText, disabled }: any) => <input aria-label={accessibilityLabel} value={value} disabled={disabled} onChange={(event) => onChangeText(event.currentTarget.value)} /> }));
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled }: any) => <button aria-label={label} disabled={!!disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>, SectionTitle: ({ children }: any) => <h2>{children}</h2>,
}));

const alpha = { orgId: "alpha", name: "Alpha", role: "owner", isPersonal: false };
const beta = { orgId: "beta", name: "Beta", role: "owner", isPersonal: false };
let root: Root;
let host: HTMLDivElement;
const show = () => act(async () => { root.render(<AccountScreen />); });
const button = (label: string) => host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
const click = (label: string) => act(async () => { button(label)!.click(); });
const type = (name: string, value: string) => act(async () => {
  const input = host.querySelector(`input[aria-label="Organization name to delete: ${name}"]`) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const review = async () => { await click("Select organizations"); await click("Select Alpha"); await click("Select Beta"); await click("Review deletion (2)"); };

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.user = { userId: "user-1", email: "one@example.test" };
  mocks.snapshot = { organizations: [alpha, beta].map((organization) => ({ organization })), saved: false, loading: false, error: null, deletesOrganizations: true };
  mocks.unwatch.mockReset();
  mocks.catalog = { refresh: vi.fn(async () => {}), watch: vi.fn(() => mocks.unwatch), getSnapshot: () => mocks.snapshot,
    deleteOrganization: vi.fn(async (id: string) => { mocks.snapshot = { ...mocks.snapshot, organizations: mocks.snapshot.organizations.filter((entry: any) => entry.organization.orgId !== id) }; }) };
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("always shows membership discovery with loading, empty, error and refresh states", async () => {
  mocks.snapshot.organizations = [];
  mocks.snapshot.loading = true;
  await show();
  expect(host.textContent).toContain("Organizations");
  expect(host.textContent).toContain("Loading organizations");
  expect(mocks.catalog.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.catalog.watch).toHaveBeenCalledTimes(1);
  mocks.snapshot = { ...mocks.snapshot, loading: false };
  await show();
  expect(host.textContent).toContain("No organizations are listed for this account");
  mocks.snapshot = { ...mocks.snapshot, error: "unauthorized" };
  await show();
  expect(host.querySelector('[role="alert"]')!.textContent).toContain("Could not refresh organizations");
  await click("Refresh organizations");
  expect(mocks.catalog.refresh).toHaveBeenCalledTimes(2);
});

it("excludes members and personal organizations from selection", async () => {
  mocks.snapshot.organizations.push(...[{ ...alpha, orgId: "member", name: "Member org", role: "member" }, { ...alpha, orgId: "personal", name: "Personal", isPersonal: true }].map((organization) => ({ organization })));
  await show();
  expect(host.textContent).toContain("Member org");
  expect(host.textContent).toContain("Personal");
  await click("Select organizations");
  expect(host.querySelectorAll('[role="checkbox"]')).toHaveLength(2);
  expect(button("Select Member org")).toBeNull();
  expect(button("Select Personal")).toBeNull();
});

it("requires each name, sends exact names once and reports bulk success", async () => {
  await show(); await review();
  await type("Alpha", "Alpha");
  expect(button("Delete 2 organizations permanently")!.disabled).toBe(true);
  await type("Beta", "beta");
  expect(button("Delete 2 organizations permanently")!.disabled).toBe(true);
  await type("Beta", " Beta ");
  await click("Delete 2 organizations permanently");
  expect(mocks.catalog.deleteOrganization.mock.calls).toEqual([["alpha", "Alpha"], ["beta", "Beta"]]);
  expect(host.textContent).toContain("Deleted 2 of 2 organizations.");
  expect(mocks.catalog.refresh).toHaveBeenCalledTimes(2);
});

it("reports pending cleanup for an admin separately from completed deletions", async () => {
  mocks.snapshot.organizations[0].organization = { ...alpha, role: "admin" };
  mocks.catalog.deleteOrganization.mockResolvedValueOnce("pending");
  await show(); await review(); await type("Alpha", "Alpha"); await type("Beta", "Beta");
  await click("Delete 2 organizations permanently");
  expect(host.textContent).toContain("Deleted 1 of 2 organizations. Cloud cleanup pending for Alpha.");
  expect(button("Review deletion (0)")!.disabled).toBe(true);
});

it("cancels typed confirmations without sending any deletion", async () => {
  await show(); await review(); await type("Alpha", "Alpha"); await type("Beta", "Beta");
  await click("Cancel selection");
  expect(host.querySelector("input")).toBeNull();
  expect(mocks.catalog.deleteOrganization).not.toHaveBeenCalled();
});

it("invalidates typed names when a selected organization is renamed", async () => {
  await show(); await review(); await type("Alpha", "Alpha"); await type("Beta", "Beta");
  mocks.snapshot = { ...mocks.snapshot, organizations: [{ organization: { ...alpha, name: "Renamed" } }, { organization: beta }] };
  await show();
  expect(button("Delete 2 organizations permanently")!.disabled).toBe(true);
  expect(host.textContent).toContain("Organizations changed");
  await click("Delete 2 organizations permanently");
  expect(mocks.catalog.deleteOrganization).not.toHaveBeenCalled();
});

it("does not display memberships or deletion controls while signed out", async () => {
  mocks.user = null;
  await show();
  expect(host.textContent).toContain("Not signed in");
  expect(host.textContent).not.toContain("Alpha");
  expect(button("Select organizations")).toBeNull();
});

it.each([{ saved: true }, { deletesOrganizations: false }, { error: "offline" }])("does not authorize deletion from unavailable or saved capabilities: %j", async (change) => {
  Object.assign(mocks.snapshot, change);
  await show();
  expect(button("Select organizations")).toBeNull();
  expect(host.textContent).toContain("Alpha");
});

it("reports partial refusal, refreshes and requires fresh confirmation to retry", async () => {
  mocks.catalog.deleteOrganization.mockRejectedValueOnce({ code: "organization_delete_blocked", blockers: ["cloud_cleanup_required", "private server detail"] });
  await show(); await review(); await type("Alpha", "Alpha"); await type("Beta", "Beta");
  await click("Delete 2 organizations permanently");
  expect(host.textContent).toContain("Deleted 1 of 2 organizations.");
  expect(host.textContent).toContain("Finish cloud cleanup");
  expect(host.textContent).not.toContain("private server detail");
  expect(mocks.catalog.deleteOrganization).toHaveBeenCalledTimes(2);
  expect(host.querySelector("input")).toBeNull();
  await click("Review deletion (1)");
  expect(button("Delete 1 organization permanently")!.disabled).toBe(true);
});

it("stops the remaining batch and discards confirmations when accounts change", async () => {
  let finish!: () => void;
  mocks.catalog.deleteOrganization.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const oldCatalog = mocks.catalog;
  await show(); await review(); await type("Alpha", "Alpha"); await type("Beta", "Beta");
  await click("Delete 2 organizations permanently");
  mocks.user = { userId: "user-2", email: "two@example.test" };
  mocks.catalog = { ...oldCatalog, deleteOrganization: vi.fn(), refresh: vi.fn(async () => {}) };
  await show();
  await act(async () => finish());
  expect(oldCatalog.deleteOrganization).toHaveBeenCalledTimes(1);
  expect(mocks.catalog.deleteOrganization).not.toHaveBeenCalled();
  expect(host.querySelector("input")).toBeNull();
  expect(host.textContent).not.toContain("Deleted 1");
});

it("hides a previous account's catalog before provider teardown completes", async () => {
  await show(); await review();
  mocks.user = { userId: "user-2", email: "two@example.test" };
  await show();
  expect(host.textContent).not.toContain("Alpha");
  expect(host.querySelector("input")).toBeNull();
  expect(button("Select organizations")).toBeNull();
  expect(mocks.unwatch).toHaveBeenCalled();
  expect(mocks.catalog.deleteOrganization).not.toHaveBeenCalled();
});

it("rechecks ownership between items and never deletes a renamed or revoked selection", async () => {
  mocks.catalog.deleteOrganization.mockImplementationOnce(async () => {
    mocks.snapshot.organizations = [{ organization: { ...beta, role: "member" } }];
  });
  await show(); await review(); await type("Alpha", "Alpha"); await type("Beta", "Beta");
  await click("Delete 2 organizations permanently");
  expect(mocks.catalog.deleteOrganization).toHaveBeenCalledExactlyOnceWith("alpha", "Alpha");
  expect(host.textContent).toContain("Your account or organization changed");
});
