import { describe, expect, it } from "vitest";
import {
  CloudApi,
  ORG_MEMBERS_MANAGE_CAPABILITY,
  ORG_OWNERSHIP_TRANSFER_CAPABILITY,
  PROVIDER_DISCLOSURE_VERSION,
  type CloudProvider,
  type CloudProviderCredentialField,
} from "./api";
import {
  buildProviderConnectPayload,
  buildProviderDisconnectPlan,
  isValidDisconnectDisposition,
  MAX_PROVIDER_FIELD_BYTES,
  validateProviderFields,
} from "./provider-fields";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Answer = { status?: number; body?: unknown };

const ORIGIN = "https://login.terminalx.ai";

function api(answers: (call: Call) => Answer | Promise<Answer>, token: string | null = "access-token") {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const call = {
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    const answer = await answers(call);
    const status = answer.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (answer.body === undefined ? "" : JSON.stringify(answer.body)),
    } as Response;
  };
  return {
    client: new CloudApi({
      origin: ORIGIN,
      accessToken: async () => token,
      fetch: fetcher as never,
    }),
    calls,
  };
}

describe("PRO-643: Org member & ownership admin REST endpoints", () => {
  it("probes managesOrgMembers() and transfersOrgOwnership() from capabilities.flags", async () => {
    const older = api(() => ({
      body: { organizations: [], capabilities: { flags: {} } },
    }));
    expect(older.client.managesOrgMembers()).toBe(false);
    expect(older.client.transfersOrgOwnership()).toBe(false);
    await older.client.organizations();
    expect(older.client.managesOrgMembers()).toBe(false);
    expect(older.client.transfersOrgOwnership()).toBe(false);

    const newer = api(() => ({
      body: {
        organizations: [],
        capabilities: {
          flags: {
            [ORG_MEMBERS_MANAGE_CAPABILITY]: true,
            [ORG_OWNERSHIP_TRANSFER_CAPABILITY]: true,
          },
        },
      },
    }));
    await newer.client.organizations();
    expect(newer.client.managesOrgMembers()).toBe(true);
    expect(newer.client.transfersOrgOwnership()).toBe(true);
  });

  it("lists, invites, updates roles, removes members, and transfers ownership", async () => {
    const { client, calls } = api((call) => {
      if (call.method === "GET" && call.url.endsWith("/members")) {
        return {
          body: {
            members: [
              { userId: "u-1", email: "owner@example.com", displayName: "Owner", role: "owner", joinedAt: 1000 },
              { userId: "u-2", email: "dev@example.com", displayName: "Dev", role: "member", joinedAt: 2000 },
            ],
          },
        };
      }
      if (call.method === "POST" && call.url.endsWith("/members/invitations")) {
        return {
          status: 201,
          body: {
            invitation: {
              id: "inv-1",
              email: "new@example.com",
              role: "admin",
              status: "pending",
              invitedAt: 3000,
            },
          },
        };
      }
      if (call.method === "PATCH" && call.url.endsWith("/members/u-2")) {
        return {
          body: {
            member: { userId: "u-2", email: "dev@example.com", displayName: "Dev", role: "admin" },
          },
        };
      }
      if (call.method === "DELETE" && call.url.endsWith("/members/u-2")) {
        return { status: 204 };
      }
      if (call.method === "POST" && call.url.endsWith("/transfer-ownership")) {
        return {
          body: {
            organizationId: "org-1",
            previousOwnerUserId: "u-1",
            newOwnerUserId: "u-2",
            transferred: true,
          },
        };
      }
      return { status: 404, body: { error: "not_found" } };
    });

    const members = await client.listOrgMembers("org-1");
    expect(members).toHaveLength(2);
    expect(members[0]!.role).toBe("owner");

    const invite = await client.inviteOrgMember("org-1", { email: "  NEW@example.com ", role: "admin" });
    expect(invite).toMatchObject({ id: "inv-1", email: "new@example.com", role: "admin", status: "pending" });
    expect(calls[1]!.body).toEqual({ email: "new@example.com", role: "admin" });

    const updated = await client.updateOrgMemberRole("org-1", "u-2", "admin");
    expect(updated).toMatchObject({ userId: "u-2", role: "admin" });

    await expect(client.removeOrgMember("org-1", "u-2")).resolves.toBeUndefined();

    const transfer = await client.transferOrgOwnership("org-1", {
      targetUserId: "u-2",
      confirmationName: "  Northwind ",
    });
    expect(transfer).toMatchObject({ organizationId: "org-1", newOwnerUserId: "u-2", transferred: true });
    expect(calls[4]!.body).toEqual({ targetUserId: "u-2", confirmationName: "Northwind" });
  });

  it("validates org admin inputs locally and rejects mismatched server responses", async () => {
    const { client, calls } = api(() => ({
      body: { organizationId: "other-org", newOwnerUserId: "u-2", transferred: true },
    }));

    await expect(client.inviteOrgMember("org-1", { email: "not-an-email", role: "member" })).rejects.toMatchObject({
      code: "cloud_workspace_request_invalid",
    });
    await expect(
      client.inviteOrgMember("org-1", { email: "a@b.com", role: "owner" as never }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid" });
    await expect(client.updateOrgMemberRole("org-1", "", "admin")).rejects.toMatchObject({
      code: "cloud_workspace_request_invalid",
    });
    await expect(client.removeOrgMember("org-1", "  ")).rejects.toMatchObject({
      code: "cloud_workspace_request_invalid",
    });
    await expect(
      client.transferOrgOwnership("org-1", { targetUserId: "u-2", confirmationName: "  " }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid" });
    expect(calls).toHaveLength(0);

    // Mismatched orgId in response
    await expect(
      client.transferOrgOwnership("org-1", { targetUserId: "u-2", confirmationName: "Northwind" }),
    ).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });

  it("maps org admin server refusal codes to CloudRefusal categories", async () => {
    const refused = (code: string, status: number) =>
      api(() => ({ status, body: { error: code } })).client.removeOrgMember("org-1", "u-2");
    await expect(refused("organization_owner_required", 403)).rejects.toMatchObject({ refusal: "admin-required" });
    await expect(refused("organization_member_not_found", 404)).rejects.toMatchObject({ refusal: "not-found" });
    await expect(refused("organization_cannot_remove_owner", 409)).rejects.toMatchObject({ refusal: "policy-denied" });
  });
});

describe("PRO-643: Multi-field compute provider validation & guided disconnect", () => {
  const multiFields: CloudProviderCredentialField[] = [
    { name: "accountId", kind: "text", label: "Account ID" },
    { name: "apiToken", kind: "secret", label: "API Token", helpUrl: "https://example.com/tokens" },
  ];

  it("validates multi-field provider schemas, trims text fields, preserves secrets, and drops unknown keys", () => {
    const invalid = validateProviderFields(multiFields, { accountId: "   ", apiToken: "" });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.accountId).toBe("Enter Account ID.");
    expect(invalid.errors.apiToken).toBe("Enter API Token.");

    const ok = validateProviderFields(multiFields, {
      accountId: "  acct_42  ",
      apiToken: "tok_secret_value ",
      injectedField: "ignored",
    });
    expect(ok.valid).toBe(true);
    expect(ok.isMultiField).toBe(true);
    expect(ok.values).toEqual({ accountId: "acct_42", apiToken: "tok_secret_value " });
    expect(ok.secrets).toEqual(["tok_secret_value "]);
    expect(ok.errors).toEqual({});

    const nulInvalid = validateProviderFields(multiFields, { accountId: "acct_42", apiToken: "bad\u0000tok" });
    expect(nulInvalid.valid).toBe(false);
    expect(nulInvalid.errors.apiToken).toContain("invalid character");

    const huge = validateProviderFields(multiFields, {
      accountId: "acct_42",
      apiToken: "x".repeat(MAX_PROVIDER_FIELD_BYTES + 1),
    });
    expect(huge.valid).toBe(false);
    expect(huge.errors.apiToken).toContain("too long");
  });

  it("connects multi-field providers via { credentials } and redacts echoed secrets", async () => {
    const payload = buildProviderConnectPayload(multiFields, {
      accountId: "acct_42",
      apiToken: "secret_token_9999",
    });
    expect(payload).toEqual({
      mode: "multi",
      credentials: { accountId: "acct_42", apiToken: "secret_token_9999" },
      secrets: ["secret_token_9999"],
    });

    const { client, calls } = api(() => ({
      body: {
        provider: "aws",
        state: "connected",
        canManage: true,
        credentialFingerprint: "sha256:abcd",
        connectedAt: 1000,
      },
    }));
    const conn = await client.connectProviderFields(
      "org-1",
      "aws",
      multiFields,
      { accountId: " acct_42 ", apiToken: "secret_token_9999" },
      { providerBilling: true, organizationUse: true },
    );
    expect(conn.state).toBe("connected");
    expect(calls[0]!.body).toEqual({
      credentials: { accountId: "acct_42", apiToken: "secret_token_9999" },
      disclosure: {
        version: PROVIDER_DISCLOSURE_VERSION,
        providerBillingAccepted: true,
        organizationUseAccepted: true,
      },
    });

    // Echoed secret must be scrubbed to cloud_workspace_unavailable (unreadable)
    const leaky = api(() => ({ status: 400, body: { error: "secret_token_9999" } }));
    await expect(
      leaky.client.connectProviderFields(
        "org-1",
        "aws",
        multiFields,
        { accountId: "acct_42", apiToken: "secret_token_9999" },
        { providerBilling: true, organizationUse: true },
      ),
    ).rejects.toMatchObject({ code: "cloud_workspace_unavailable", reason: "unreadable" });
  });

  it("fetches providerConnection and sends guided disconnect disposition", async () => {
    const { client, calls } = api((call) => {
      if (call.method === "GET") {
        return {
          body: {
            provider: "hetzner",
            state: "connected",
            canManage: true,
            resources: [
              {
                id: "ws-1",
                name: "dev-box",
                state: "ready",
                kind: "workspace",
                cleanupRequired: true,
                currency: "EUR",
                activeHourlyMicros: 11_300,
                suspendedMonthlyMicros: 500_000,
                releaseDisposition: "archived",
                operationState: null,
              },
            ],
          },
        };
      }
      return {
        body: { provider: "hetzner", state: "not-connected", canManage: true, disconnectDisposition: "archive" },
      };
    });

    const detail = await client.providerConnection("org-1", "hetzner");
    expect(detail.resources).toHaveLength(1);

    const providerStub = {
      displayName: "Hetzner Cloud",
      capabilities: { releaseDisposition: "archived" },
      descriptor: { label: "Hetzner Cloud", allowedRetentionDays: [7, 30] },
    } as unknown as CloudProvider;

    const plan = buildProviderDisconnectPlan(providerStub, detail);
    expect(plan.dispositionRequired).toBe(true);
    expect(plan.resourceCount).toBe(1);
    expect(plan.cleanupRequiredCount).toBe(1);
    expect(plan.supportsArchive).toBe(true);
    expect(plan.activeHourlyMicrosTotal).toBe(11_300);
    expect(plan.options.map((o) => o.id)).toEqual(["retain", "archive", "destroy"]);
    expect(isValidDisconnectDisposition("archive")).toBe(true);
    expect(isValidDisconnectDisposition("bogus")).toBe(false);

    await client.disconnectProvider("org-1", "hetzner", { disposition: "archive" });
    expect(calls[1]!.body).toEqual({ disposition: "archive" });

    // Default call without options still sends `{}` for backward compatibility
    await client.disconnectProvider("org-1", "hetzner");
    expect(calls[2]!.body).toEqual({});
  });
});
