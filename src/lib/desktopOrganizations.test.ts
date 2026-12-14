import { beforeEach, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import { desktopOrganizationDeleteReason, refreshDesktopOrganizations } from "./desktopOrganizations";

const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus, privacy: false, roles: vi.fn(), snapshot: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { accountRefreshRoles: mocks.roles } }));
vi.mock("@/lib/account", () => ({ getAccount: () => ({ status: mocks.status }), refreshAccount: mocks.snapshot }));
vi.mock("@/lib/dataPrivacy", () => ({ privacyEnabled: () => mocks.privacy }));
beforeEach(() => {
  mocks.privacy = false;
  mocks.status = { state: "signed-in", context: { account: "test-account", scope: "s", revision: "r1" }, identity: null, expiresAt: null, lastError: null, organizations: [] };
  mocks.roles.mockReset().mockResolvedValue({ fresh: true, status: mocks.status });
  mocks.snapshot.mockReset().mockResolvedValue(undefined);
});
it("forces a server membership refresh before reloading the native snapshot", async () => {
  await refreshDesktopOrganizations();
  expect(mocks.roles).toHaveBeenCalledExactlyOnceWith(true);
  expect(mocks.snapshot).toHaveBeenCalledTimes(1);
  expect(mocks.roles.mock.invocationCallOrder[0]).toBeLessThan(mocks.snapshot.mock.invocationCallOrder[0]);
});
it("does not report success when native roles refresh kept stale memberships", async () => {
  mocks.roles.mockResolvedValueOnce({ fresh: false, status: mocks.status });
  await expect(refreshDesktopOrganizations()).rejects.toThrow("Could not refresh organizations");
  expect(mocks.snapshot).not.toHaveBeenCalled();
});
it("fences an account change during server discovery", async () => {
  mocks.roles.mockImplementationOnce(async () => {
    const original = mocks.status;
    mocks.status = { ...original, context: { ...original.context!, account: "other" } };
    return { fresh: true, status: original };
  });
  await expect(refreshDesktopOrganizations()).rejects.toThrow();
  expect(mocks.snapshot).not.toHaveBeenCalled();
});
it("does not request discovery in privacy mode", async () => {
  mocks.privacy = true;
  await expect(refreshDesktopOrganizations()).rejects.toThrow();
  expect(mocks.roles).not.toHaveBeenCalled();
});
it("blocks deletion without a known account context or with an account error", () => {
  const owned = { id: "a", name: "A", role: "owner" };
  expect(desktopOrganizationDeleteReason(mocks.status, owned)).toBeUndefined();
  expect(desktopOrganizationDeleteReason({ ...mocks.status, context: null }, owned)).toContain("Refresh");
  expect(desktopOrganizationDeleteReason({ ...mocks.status, lastError: "offline" }, owned)).toContain("Refresh");
});
