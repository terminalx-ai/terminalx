import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ role: "owner" as string | null, openAgentLogins: vi.fn() }));
vi.mock("@/lib/account", () => ({
  useAccount: () => ({ status: { state: "signed-in", organizations: mocks.role ? [{ id: "org-1", role: mocks.role }] : [] } }),
}));
vi.mock("@/lib/settingsLinks", async (original) => ({ ...(await original<typeof import("@/lib/settingsLinks")>()), openAgentLogins: mocks.openAgentLogins }));

import { useCloudSignInAction } from "./CloudAgents";

const refused = { harness: "claude", signIn: { provider: "claude", state: "sign-in-required", reason: "provider-refused" } };
const expired = { harness: "claude", signIn: { provider: "claude", state: "connected-expired", reason: "token-expired" } };

describe("the way to sign in from a signed-out cloud turn's card", () => {
  beforeEach(() => {
    mocks.role = "owner";
    mocks.openAgentLogins.mockClear();
  });

  it("takes an owner or admin to the organization's agent logins, at the agent's sign-in when its login was refused", () => {
    const action = renderHook(() => useCloudSignInAction(refused, "org-1")).result.current;
    expect(action?.label).toBe("Sign in again");
    action?.onSignIn?.();
    expect(mocks.openAgentLogins).toHaveBeenCalledWith("org-1", "claude");

    mocks.role = "admin";
    const other = renderHook(() => useCloudSignInAction(expired, "org-1")).result.current;
    expect(other?.label).toBe("Open Agent logins");
    other?.onSignIn?.();
    expect(mocks.openAgentLogins).toHaveBeenLastCalledWith("org-1", null);
  });

  it("tells a member who can sign it in, with no button", () => {
    mocks.role = "member";
    const action = renderHook(() => useCloudSignInAction(refused, "org-1")).result.current;
    expect(action?.onSignIn).toBeUndefined();
    expect(action?.note).toBe("Ask an owner or admin to sign Claude Code in again, then retry.");
  });

  it("treats a role not known yet as not managing the logins, as the tab's notice does", () => {
    mocks.role = null;
    const action = renderHook(() => useCloudSignInAction(refused, "org-1")).result.current;
    expect(action?.onSignIn).toBeUndefined();
    expect(action?.note).toContain("Ask an owner or admin");
  });

  it("leaves a route or owners-only login to the tab's notice, which says where it is fixed", () => {
    for (const reason of ["route-shared-workspace", "shared-use-policy"]) {
      const info = { harness: "claude", signIn: { provider: "claude", state: "unavailable", reason } };
      expect(renderHook(() => useCloudSignInAction(info, "org-1")).result.current, reason).toBeUndefined();
    }
  });

  it("offers nothing when the tab's agent needs no sign-in", () => {
    expect(renderHook(() => useCloudSignInAction(null, "org-1")).result.current).toBeUndefined();
    expect(renderHook(() => useCloudSignInAction({ harness: "claude", signIn: null }, "org-1")).result.current).toBeUndefined();
  });
});
