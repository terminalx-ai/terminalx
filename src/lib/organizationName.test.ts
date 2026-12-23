import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatus } from "@/lib/api";
import { botPlaces } from "@/lib/botChats";

const mocks = vi.hoisted(() => ({ status: null as unknown as AccountStatus }));
vi.mock("@/lib/account", async (original) => ({ ...(await original<typeof import("@/lib/account")>()), getAccount: () => ({ status: mocks.status, ready: true, busy: false }) }));

const { namedOrganizations, organizationAddress, organizationName } = await import("./organizationName");

const signedIn = (organizations: unknown[]) => ({ state: "signed-in", identity: null, expiresAt: null, lastError: null, organizations }) as unknown as AccountStatus;

beforeEach(() => {
  mocks.status = signedIn([
    { id: "org-1", name: "Demo", slug: "demo", role: "owner" },
    { id: "org-2", name: "Demo", slug: "demo-2", role: "member" },
    { id: "org-3", name: "Labs", slug: "labs", role: "member" },
    { id: "org-4", name: "Labs", role: "owner", isPersonal: true },
  ]);
});

describe("organization names in lists", () => {
  it("adds the address only where a name is shared, and never for the personal one", () => {
    expect(namedOrganizations(mocks.status)).toEqual([
      { id: "org-1", name: "Demo · demo" },
      { id: "org-2", name: "Demo · demo-2" },
      { id: "org-3", name: "Labs" },
      { id: "org-4", name: "Personal" },
    ]);
  });

  it("is empty while signed out, and leaves a name as it is before the account is read", () => {
    const org = mocks.status.organizations![0];
    mocks.status = { state: "signed-out" } as AccountStatus;
    expect(namedOrganizations(mocks.status)).toEqual([]);
    expect(organizationName(org)).toBe("Demo");
  });

  it("gives the address alone where a name is shared", () => {
    expect(mocks.status.organizations!.map(organizationAddress)).toEqual(["demo", "demo-2", null, null]);
  });

  it("names the places a bot works in", () => {
    expect(botPlaces({ worksIn: ["personal", "org-2", "gone"] }, namedOrganizations(mocks.status)).map((place) => place.name)).toEqual(["Personal", "Demo · demo-2", "gone"]);
  });
});
