import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";

// Organizations may share a name: the new-session form names them as the sidebar does, with their short address.

const org = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, role: "owner", cloud: { enabled: true, flags: {} }, ...extra });
const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus, projectKey: "cloud:org-b:github.com/acme/api" }));

// Whole, not over the real module: that one loads the naming rule before this mock is in place.
vi.mock("@/lib/account", () => {
  const account = () => ({ status: mocks.status, ready: true, busy: false });
  return { useAccount: account, getAccount: account, subscribeAccount: () => () => {}, refreshAccount: vi.fn(async () => undefined), refreshAccountRoles: vi.fn(async () => undefined), noteListedOrgRole: vi.fn() };
});
vi.mock("@/lib/sessions", async (original) => ({
  ...(await original<typeof import("@/lib/sessions")>()),
  useSessionStore: () => ({ cloudSessionPreset: { projectKey: mocks.projectKey } }),
}));

const { useCloudDraft, useCloudProjectChoices } = await import("./CloudNewSession");

mocks.status = {
  state: "signed-in",
  identity: { name: "A", email: "a@example.com", organization: "Demo", organizationId: "org-a" },
  expiresAt: null,
  lastError: null,
  multiOrg: true,
  organizations: [org("org-a", "Demo", { slug: "demo" }), org("org-b", "Demo", { slug: "demo-2" }), org("org-000003", "Demo"), org("org-d", "Labs", { slug: "labs" }), org("org-p", "Demo", { isPersonal: true })],
} as unknown as AccountStatus;

describe("the new-session form's organization names", () => {
  it("tells organizations with the same name apart, and leaves the others as they are", () => {
    const { result } = renderHook(() => useCloudProjectChoices());
    expect(result.current.map((choice) => choice.orgName)).toEqual(["Demo · demo", "Demo · 000003", "Demo · demo-2", "Labs", "Personal"]);
  });

  it("names the chosen organization the same way", () => {
    const { result } = renderHook(() => useCloudDraft());
    expect(result.current?.orgName).toBe("Demo · demo-2");
  });
});
