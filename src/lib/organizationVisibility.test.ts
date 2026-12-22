import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus, CloudWorkspaceListItem } from "@/lib/api";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { ONLY_THIS_MAC, organizationName, organizationRunningCount, organizationSwitchTargets, organizationVisibility, reconcileOrganizationPrefs, setOrganizationHidden } from "./organizationVisibility";
import { getCloudCatalog } from "@/lib/cloudCatalog";

const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus, ask: vi.fn() }));
vi.mock("@/lib/account", () => ({ getAccount: () => ({ status: mocks.status }), subscribeAccount: () => () => {}, useAccount: () => ({ status: mocks.status }) }));
vi.mock("@/lib/confirm", () => ({ confirmInApp: mocks.ask }));

const org = (id: string, name: string) => ({ id, name, role: "admin", isPersonal: false, cloud: { enabled: true, flags: {} } });
const account: AccountStatus = { state: "signed-in", identity: { name: "Ada", email: "ada@example.com", organization: "Beta", organizationId: "b" }, expiresAt: null, lastError: null, multiOrg: true, organizations: [org("a", "Acme"), org("b", "Beta"), org("c", "Gamma")] };
const ids = (orgs: { id: string }[]) => orgs.map((org) => org.id);

beforeEach(() => {
  mocks.status = account;
  mocks.ask.mockReset().mockResolvedValue(true);
  setPrefs({ organizationDisplay: "all", hiddenOrganizations: [], selectedOrganization: null });
});

describe("organization visibility", () => {
  it("defaults to every organization, default first; ignores unknown hidden ids", () => {
    expect(ids(organizationVisibility(account, getPrefs()).orgs)).toEqual(["b", "a", "c"]);
    setPrefs({ hiddenOrganizations: ["b", "left"] });
    const visibility = organizationVisibility(account, getPrefs());
    expect(ids(visibility.orgs)).toEqual(["a", "c"]);
    expect(ids(visibility.hidden)).toEqual(["b"]);
    expect(visibility.defaultOrg).toBe("b");
  });

  it("shows exactly one, defaulting to the default org, and ignores hide choices until All returns", () => {
    setPrefs({ hiddenOrganizations: ["b", "a"], organizationDisplay: "one" });
    expect(ids(organizationVisibility(account, getPrefs()).orgs)).toEqual(["b"]);
    setPrefs({ selectedOrganization: "a" });
    expect(ids(organizationVisibility(account, getPrefs()).orgs)).toEqual(["a"]);
    setPrefs({ organizationDisplay: "all" });
    expect(ids(organizationVisibility(account, getPrefs()).orgs)).toEqual(["c"]);
    expect(getPrefs().hiddenOrganizations).toEqual(["b", "a"]);
  });

  it.each(["all"] as const)("temporarily reveals the selected hidden session in %s without changing preferences", (organizationDisplay) => {
    setPrefs({ hiddenOrganizations: ["a"], selectedOrganization: "b", organizationDisplay });
    const before = getPrefs();
    const revealed = organizationVisibility(account, before, "cloud:a:ws:session");
    expect(revealed.visibleIds.has("a")).toBe(true);
    expect(revealed.temporaryOrganization).toBe("a");
    expect(organizationVisibility(account, before, "local-session").visibleIds.has("a")).toBe(false);
    expect(getPrefs()).toBe(before);
  });

  it("keeps Only this Mac across roster refreshes and suppresses temporary organization sections", () => {
    setPrefs({ organizationDisplay: "one", selectedOrganization: ONLY_THIS_MAC, hiddenOrganizations: ["c"] });
    reconcileOrganizationPrefs(account);
    const visibility = organizationVisibility(account, getPrefs(), "cloud:a:ws:session");
    expect(visibility.orgs).toEqual([]);
    expect(visibility.temporaryOrganization).toBeNull();
    expect(visibility.selectedOrganization).toBe(ONLY_THIS_MAC);
    expect(getPrefs().selectedOrganization).toBe(ONLY_THIS_MAC);
    expect(ids(organizationVisibility(account, getPrefs()).orgs)).toEqual([]);

    setPrefs({ organizationDisplay: "all" });
    expect(ids(organizationVisibility(account, getPrefs()).orgs)).toEqual(["b", "a"]);
  });

  it("orders the default organization first, Only this Mac second, then all other memberships", () => {
    const status = { ...account, organizations: [...account.organizations!, { id: "none", name: "Community", role: "member" }] };
    expect(ids(organizationSwitchTargets(status))).toEqual(["b", ONLY_THIS_MAC, "a", "none", "c"]);
    setPrefs({ organizationDisplay: "one", selectedOrganization: "none" });
    reconcileOrganizationPrefs(status);
    expect(getPrefs().selectedOrganization).toBe("none");
    expect(organizationVisibility(status, getPrefs()).selectedOrganization).toBe("none");
    expect(ids(organizationVisibility(status, getPrefs(), "cloud:b:ws:session").orgs)).toEqual(["none"]);
  });

  it("lists every membership without cloud enablement, readiness or workspaces, and allows hiding it", async () => {
    mocks.status = { ...account, organizations: [
      { id: "no-cloud", name: "No cloud", role: "owner" },
      { id: "disabled", name: "Disabled", role: "member", cloud: { enabled: false, flags: {} } },
    ] };
    const visible = organizationVisibility(mocks.status, getPrefs());
    expect(ids(visible.all)).toEqual(["disabled", "no-cloud"]);
    expect(ids(visible.orgs)).toEqual(["disabled", "no-cloud"]);
    expect(visible.live.size).toBe(0);
    expect(await setOrganizationHidden("no-cloud", true)).toBe(true);
    expect(ids(organizationVisibility(mocks.status, getPrefs()).orgs)).toEqual(["disabled"]);
    setPrefs({ organizationDisplay: "one", selectedOrganization: "no-cloud" });
    expect(ids(organizationVisibility(mocks.status, getPrefs(), "cloud:disabled:ws:session").orgs)).toEqual(["no-cloud"]);
  });

  it("shows new memberships in All and preserves a chosen organization in One", () => {
    const joined = { ...account, organizations: [...account.organizations!, org("d", "Delta")] };
    expect(organizationVisibility(joined, getPrefs()).visibleIds.has("d")).toBe(true);
    setPrefs({ organizationDisplay: "one", selectedOrganization: "a" });
    reconcileOrganizationPrefs(joined);
    expect(ids(organizationVisibility(joined, getPrefs()).orgs)).toEqual(["a"]);
  });

  it("prunes departed memberships and saves a valid One-mode fallback", () => {
    setPrefs({ hiddenOrganizations: ["a", "left"], organizationDisplay: "one", selectedOrganization: "left" });
    reconcileOrganizationPrefs(account);
    expect(getPrefs()).toMatchObject({ hiddenOrganizations: ["a"], selectedOrganization: "b" });
    expect(JSON.parse(localStorage.getItem("raccoon.prefs")!)).toMatchObject({ hiddenOrganizations: ["a"], selectedOrganization: "b" });
    reconcileOrganizationPrefs({ ...account, state: "signed-out", organizations: undefined });
    expect(getPrefs().hiddenOrganizations).toEqual(["a"]);
  });

  it("keeps explicit preferences while membership discovery has an error", () => {
    setPrefs({ hiddenOrganizations: ["a"], organizationDisplay: "one", selectedOrganization: "a" });
    reconcileOrganizationPrefs({ ...account, organizations: [], lastError: "offline" });
    expect(getPrefs()).toMatchObject({ hiddenOrganizations: ["a"], selectedOrganization: "a" });
    const partial = { ...account, organizations: [account.organizations![1]], lastError: "offline" };
    expect(organizationVisibility(partial, getPrefs()).orgs).toEqual([]);
    expect(organizationVisibility(partial, getPrefs()).selectedOrganization).toBe("a");
  });

  it("keeps an initialized One selection when the default later changes", () => {
    setPrefs({ organizationDisplay: "one" });
    reconcileOrganizationPrefs(account);
    reconcileOrganizationPrefs({ ...account, identity: { ...account.identity!, organizationId: "c" } });
    expect(getPrefs().selectedOrganization).toBe("b");
  });

  it("cannot hide Local or a non-member and never changes the default organization", async () => {
    expect(await setOrganizationHidden("local", true)).toBe(false);
    expect(await setOrganizationHidden("left", true)).toBe(false);
    expect(await setOrganizationHidden("b", true)).toBe(true);
    expect(mocks.status.identity?.organizationId).toBe("b");
    expect(mocks.ask).not.toHaveBeenCalled();
    expect(await setOrganizationHidden("b", false)).toBe(true);
    expect(getPrefs().hiddenOrganizations).toEqual([]);
  });
});

describe("running workspace counts", () => {
  it("counts running, provisioning, and attention-required machines, excluding stopped and archived machines", () => {
    const catalog = getCloudCatalog();
    const workspaces = ["ready", "provisioning", "attention-required", "suspended", "archived"].map((state, id) => ({ workspace: { id: String(id), state }, latestOperation: null })) as CloudWorkspaceListItem[];
    const orgCatalog = { orgId: "a", workspaces, repositories: null, repositoriesAt: null, quota: null, fetchedAt: 1, source: "live" as const, error: null, sessions: {} };
    expect(organizationRunningCount("a", { ...catalog, orgs: { a: orgCatalog } })).toBe(3);
    const quota = { used: 9, limit: 10, running: { used: 5, limit: 10 } };
    expect(organizationRunningCount("a", { ...catalog, orgs: { a: { ...orgCatalog, quota } } })).toBe(5);
    // With no running limit (PRO-371) the server still says how many run.
    expect(organizationRunningCount("a", { ...catalog, orgs: { a: { ...orgCatalog, quota: { used: 5, running: { used: 5 }, total: { used: 9 } } } } })).toBe(5);
  });
});

describe("organizations with the same name", () => {
  it("are told apart by their address; a name of its own stays as it is", () => {
    const twins = [{ ...org("org-000001", "Demo"), slug: "demo" }, { ...org("org-000002", "Demo"), slug: "demo-2" }, org("org-000003", "Demo"), org("c", "Gamma")];
    mocks.status = { ...account, organizations: twins } as AccountStatus;
    expect(twins.map(organizationName)).toEqual(["Demo · demo", "Demo · demo-2", "Demo · 000003", "Gamma"]);
  });
});
