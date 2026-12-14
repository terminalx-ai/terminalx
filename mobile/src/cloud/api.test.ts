import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudApi, CloudApiError } from "./api";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

const sentHeaders: Headers[] = [];
afterEach(() => {
  for (const headers of sentHeaders.splice(0)) {
    expect(headers.get("X-TerminalX-Cloud-Workspace-Contract")).toBe("providers-v1");
    expect(headers.get("X-TerminalX-Cloud-Workspace-Providers")?.split(",")).toEqual(["described", "machine0", "box", "terminalx-cloud"]);
  }
});

function api(answers: (call: Call) => { status?: number; body?: unknown } | Promise<never>, token: string | null = "access-token") {
  const calls: Call[] = [];
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    sentHeaders.push(new Headers(init.headers));
    const call = { url, method: init.method ?? "GET", headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);
    const answer = await answers(call);
    const status = answer.status ?? 200;
    return { ok: status >= 200 && status < 300, status, text: async () => (answer.body === undefined ? "" : JSON.stringify(answer.body)) } as Response;
  });
  return { client: new CloudApi({ origin: "https://login.terminalx.ai", accessToken: async () => token, fetch: fetcher as never }), calls };
}

const workspace = (fields: Record<string, unknown> = {}) => ({ workspace: { id: "ws-1", orgId: "org-1", name: "fix-login", provider: "box", state: "ready", authority: "participate", you: { role: "driver", canApprove: false, canManageShares: false }, ...fields }, latestOperation: null });

describe("the phone's cloud API client", () => {
  it("lists an organization's workspaces with the account's token and the contract headers, and only reads", async () => {
    const { client, calls } = api(() => ({ body: { workspaces: [workspace()], tombstones: [{ id: "gone", orgId: "org-1", deletedAt: 1, expiresAt: 2 }], quota: { used: 1, limit: 2 } } }));
    const list = await client.workspaces("org-1");
    expect(list.workspaces[0].workspace).toMatchObject({ id: "ws-1", state: "ready", you: { role: "driver" } });
    expect(list.tombstones).toEqual([{ id: "gone", orgId: "org-1", deletedAt: 1, expiresAt: 2 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces" });
    expect(calls[0].headers).toMatchObject({
      authorization: "Bearer access-token",
      "X-TerminalX-Cloud-Workspace-Contract": "providers-v1",
      "X-TerminalX-Cloud-Workspace-Lifecycle": "archive-v1",
    });
  });

  it("lists and resumes a provider outside the fallback list and accepts its display label when supplied", async () => {
    const unfamiliar = workspace({ id: "ws-2", provider: "new-compute", providerDescriptor: { label: "New Compute" }, state: "suspended" });
    const unlabelled = workspace({ id: "ws-3", provider: "another-compute", providerDescriptor: { label: 42 } });
    const { client, calls } = api((call) => (call.url.endsWith("/resume") ? { status: 202, body: { workspace: unfamiliar.workspace, operation: { id: "op-1", state: "queued", action: "resume" } } } : { body: { workspaces: [workspace(), unfamiliar, unlabelled] } }));
    const list = await client.workspaces("org-1");
    expect(list.workspaces.map(({ workspace }) => [workspace.id, workspace.provider, workspace.providerDescriptor?.label])).toEqual([
      ["ws-1", "box", undefined],
      ["ws-2", "new-compute", "New Compute"],
      ["ws-3", "another-compute", undefined],
    ]);
    expect((await client.resume("org-1", "ws-2")).workspace.provider).toBe("new-compute");
    expect(calls[1]).toMatchObject({ method: "POST", url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-2/resume", body: {} });
  });

  it("refuses a list that names another organization's workspace", async () => {
    const { client } = api(() => ({ body: { workspaces: [workspace({ orgId: "org-2" })] } }));
    await expect(client.workspaces("org-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });

  it("reads the organizations and the role in each", async () => {
    const { client, calls } = api(() => ({ body: { cloud: { userId: "u" }, organizations: [{ orgId: "org-1", name: "Acme", role: "member" }], capabilities: { flags: {}, refreshedAt: 1 } } }));
    expect(await client.organizations()).toEqual([{ orgId: "org-1", name: "Acme", role: "member" }]);
    expect(calls[0]).toMatchObject({ method: "POST", url: "https://login.terminalx.ai/v1/desktop/auth/capabilities", body: {} });
  });

  it("opens with an attach ticket and never asks the provider to reconcile (which could resume compute)", async () => {
    const attachment = { id: "a1", workspaceId: "ws-1", state: "ready", authority: "participate", expiresAt: 9, pairingCode: "code", attachTicket: { v: 1, token: "jwt", expiresAt: 9, runtimeGeneration: 3, protocol: "terminalx-workspace-rpc/1" } };
    const { client, calls } = api(() => ({ status: 202, body: attachment }));
    expect(await client.open("org-1", "ws-1", "install-1")).toMatchObject({ state: "ready", pairingCode: "code", attachTicket: { runtimeGeneration: 3 } });
    await client.open("org-1", "ws-1", "install-1", { refreshPairing: true });
    expect(calls.map((call) => [call.url, call.body])).toEqual([
      ["https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/open?attachTicket=1", { clientInstallationId: "install-1" }],
      ["https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/open?attachTicket=1", { clientInstallationId: "install-1", refreshPairing: true }],
    ]);
    expect(calls.every((call) => !call.url.includes("reconcileProvider"))).toBe(true);
  });

  it("starts a stopped workspace with the mobile resume route, as only its managers may (#988)", async () => {
    // The shape the account service answers `POST /v1/mobile/orgs/:orgId/cloud-workspaces/:workspaceId/resume` with: 202, the workspace and its queued operation.
    const operation = { id: "op-1", workspaceId: "ws-1", type: "lifecycle", action: "resume", state: "queued", stage: null, cancelable: true, createdAt: 1, updatedAt: 1 };
    const { client, calls } = api(() => ({ status: 202, body: { workspace: workspace({ state: "resuming", you: { role: "manager", canApprove: true } }).workspace, operation } }));
    const answer = await client.resume("org-1", "ws-1");
    expect(answer.workspace).toMatchObject({ id: "ws-1", state: "resuming" });
    expect(answer.operation).toMatchObject({ id: "op-1", action: "resume", state: "queued" });
    expect(calls).toEqual([expect.objectContaining({ method: "POST", url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/resume", body: {} })]);

    // Someone who is not a manager is refused by the server, and told so in words by the screen.
    const refused = api(() => ({ status: 403, body: { error: "cloud_workspace_manager_required" } }));
    await expect(refused.client.resume("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_manager_required", status: 403 });
    // An answer about another workspace, or in a shape this app does not know, is not taken.
    const other = api(() => ({ status: 202, body: { workspace: workspace({ id: "ws-2" }).workspace, operation } }));
    await expect(other.client.resume("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
    const odd = api(() => ({ status: 202, body: { workspace: workspace().workspace } }));
    await expect(odd.client.resume("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });

  it("does not accept an attachment that claims runtime scope for a phone", async () => {
    const { client } = api(() => ({ status: 202, body: { id: "a1", workspaceId: "ws-1", state: "ready", authority: "manage", expiresAt: 9, pairingCode: "code" } }));
    await expect(client.open("org-1", "ws-1", "install-1")).rejects.toThrow();
  });

  it("queues an envelope as it is and reports what it did to the workspace's compute", async () => {
    const envelope = { v: 1 as const, clientCommandId: "c1", tabId: "t1", kind: "send" as const, keyId: "k1", iv: "iv", ciphertext: "ct" };
    const command = { clientCommandId: "c1", tabId: "t1", kind: "send", state: "queued", keyId: "k1", createdAt: 1, updatedAt: 1 };
    const { client, calls } = api(() => ({ status: 202, body: { command, existing: false, wake: "queued" } }));
    expect(await client.enqueue("org-1", "ws-1", envelope)).toEqual({ command, existing: false, wake: "queued" });
    expect(calls[0]).toMatchObject({ method: "POST", url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/agent-commands", body: envelope });
  });

  it("asks for command statuses 100 at a time", async () => {
    const { client, calls } = api((call) => ({ body: { commands: (call.body as { clientCommandIds: string[] }).clientCommandIds.map((clientCommandId) => ({ clientCommandId, tabId: "t", kind: "send", state: "applied", keyId: "k", createdAt: 1, updatedAt: 1 })) } }));
    const ids = Array.from({ length: 230 }, (_, index) => `c${index}`);
    expect(await client.commandStatuses("org-1", "ws-1", ids)).toHaveLength(230);
    expect(calls.map((call) => (call.body as { clientCommandIds: string[] }).clientCommandIds.length)).toEqual([100, 100, 30]);
  });

  it("lists and cancels commands through the same workspace contract", async () => {
    const command = { clientCommandId: "c1", tabId: "t1", kind: "send", state: "queued", keyId: "k1", createdAt: 1, updatedAt: 1 };
    const canceled = { ...command, state: "canceled" };
    const { client } = api(({ method }) => ({ body: method === "GET" ? { commands: [command] } : { command: canceled } }));
    expect(await client.commands("org-1", "ws-1", "t1")).toEqual([command]);
    expect(await client.cancelCommand("org-1", "ws-1", "c1")).toEqual(canceled);
  });

  it("reads a tab's checkpoint after a cursor, and none is not an error", async () => {
    const checkpoint = { tabId: "t1", epoch: 2, version: 5, schemaVersion: 1, keyId: "k1", sha256: "ab", iv: "iv", ciphertext: "ct" };
    const { client, calls } = api((call) => (call.url.endsWith("/transcript-checkpoints") ? { body: { checkpoints: [checkpoint] } } : call.url.includes("afterEpoch") ? { body: { checkpoint: null } } : call.url.endsWith("/missing") ? { status: 404, body: { error: "cloud_workspace_transcript_checkpoint_not_found" } } : { body: { checkpoint } }));
    expect(await client.checkpoint("org-1", "ws-1", "t1")).toEqual(checkpoint);
    expect(await client.checkpoint("org-1", "ws-1", "t1", { epoch: 2, version: 5 })).toBeNull();
    expect(await client.checkpoint("org-1", "ws-1", "missing")).toBeNull();
    expect(await client.checkpoints("org-1", "ws-1")).toMatchObject([{ tabId: "t1", epoch: 2, version: 5 }]);
    expect(calls[1].url).toBe("https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/transcript-checkpoints/t1?afterEpoch=2&afterVersion=5");
  });

  it("reads and changes shares, and treats an answer about someone else as invalid", async () => {
    const share = { userId: "u-alice", email: "alice@example.com", name: "Alice", role: "driver", canApprove: false, createdBy: "u-me", createdAt: 1, updatedAt: 1 };
    const { client, calls } = api((call) => (call.method === "GET" ? { body: { shares: [share], you: { role: "manager", canApprove: true, canManageShares: true } } } : call.method === "PUT" ? { body: { share: call.url.endsWith("u-bob") ? share : { ...share, role: "viewer" }, created: false } } : { body: { share } }));
    expect((await client.shares("org-1", "ws-1")).you).toEqual({ role: "manager", canApprove: true, canManageShares: true });
    expect(await client.putShare("org-1", "ws-1", "u-alice", { role: "viewer", canApprove: false })).toMatchObject({ userId: "u-alice", role: "viewer" });
    expect(calls[1]).toMatchObject({ method: "PUT", body: { v: 1, role: "viewer", canApprove: false } });
    await expect(client.putShare("org-1", "ws-1", "u-bob", { role: "viewer", canApprove: false })).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
    await client.revokeShare("org-1", "ws-1", "u-alice");
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/shares/u-alice" });
  });

  it("reads the organization's members", async () => {
    const { client, calls } = api(() => ({ body: { members: [{ userId: "u-alice", email: "alice@example.com", displayName: "Alice", role: "member" }, { userId: "u-bob", email: "bob@example.com", role: "admin" }], pendingInvites: [] } }));
    expect((await client.members("org-1")).map((member) => [member.userId, member.displayName ?? null])).toEqual([["u-alice", "Alice"], ["u-bob", null]]);
    expect(calls[0]).toMatchObject({ method: "GET", url: "https://login.terminalx.ai/v1/desktop/orgs/org-1/members" });
  });

  it("keeps the server's refusal code, and tells a workspace's answer from an unreachable service", async () => {
    const refused = api(() => ({ status: 404, body: { error: "cloud_workspace_not_found" } }));
    const error = await refused.client.open("org-1", "ws-1", "i").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).toMatchObject({ code: "cloud_workspace_not_found", status: 404, unreachable: false });

    const down = api(() => ({ status: 503, body: { error: "cloud_provider_unavailable" } }));
    await expect(down.client.workspaces("org-1")).rejects.toMatchObject({ code: "cloud_provider_unavailable", unreachable: true });

    const offline = api(() => Promise.reject(new Error("Network request failed")));
    await expect(offline.client.workspaces("org-1")).rejects.toMatchObject({ code: "cloud_workspace_unavailable", status: null, unreachable: true });

    // Anything that is not a plain code never reaches the screen as one.
    const odd = api(() => ({ status: 400, body: { error: "<b>bad</b>" } }));
    await expect(odd.client.workspaces("org-1")).rejects.toMatchObject({ code: "cloud_workspace_unavailable" });
  });

  it("reads the server's clock from its answers, for judging expiry on a phone whose clock is off", async () => {
    const calls: unknown[] = [];
    const serverTime = Date.now() - 90_000;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentHeaders.push(new Headers(init?.headers));
      calls.push(1);
      return { ok: true, status: 200, headers: { get: (name: string) => (name.toLowerCase() === "date" ? new Date(serverTime).toUTCString() : null) }, text: async () => JSON.stringify({ workspaces: [] }) } as unknown as Response;
    });
    const client = new CloudApi({ origin: "https://login.terminalx.ai", accessToken: async () => "t", fetch: fetcher as never });
    expect(Math.abs(client.serverNow() - Date.now())).toBeLessThan(50);
    await client.workspaces("org-1");
    expect(Math.abs(client.serverNow() - serverTime)).toBeLessThan(1_500);
  });

  it("deletes an organization with its own name on the account route, and only a matching answer is success (#1292)", async () => {
    const { client, calls } = api(() => ({ body: { organizationId: "org-1", deleted: true } }));
    await client.deleteOrganization("org-1", "Test organization");
    expect(calls).toEqual([expect.objectContaining({ method: "POST", url: "https://login.terminalx.ai/v1/desktop/orgs/org-1/delete", body: { confirmationName: "Test organization", deleteCloudResources: true } })]);
    expect(calls[0].headers).toMatchObject({ authorization: "Bearer access-token" });
    const queued = api(() => ({ status: 202, body: { organizationId: "org-1", pending: true, deleted: false } }));
    await expect(queued.client.deleteOrganization("org-1", "Test organization")).resolves.toBe("pending");
    for (const body of [{}, { organizationId: "org-1", deleted: true, pending: true }, { organizationId: "org-2", deleted: false, pending: true }, { organizationId: "org-2", deleted: true }, { organizationId: "org-1", deleted: false }, { organizationId: "org-1" }]) {
      await expect(api(() => ({ body })).client.deleteOrganization("org-1", "Test organization")).rejects.toMatchObject({ code: expect.stringMatching(/^organization_delete_outcome_unknown$|^cloud_workspace_invalid_response$/) });
    }
  });

  it("keeps a deletion refusal's code and only the known blockers", async () => {
    const blocked = api(() => ({ status: 409, body: { error: "organization_delete_blocked", cleanupPath: "https://evil.invalid", blockers: [{ code: "github_disconnect_required" }, { code: "server detail" }] } }));
    await expect(blocked.client.deleteOrganization("org-1", "Test organization")).rejects.toMatchObject({ code: "organization_delete_blocked", status: 409, blockers: ["github_disconnect_required"] });
    const wrong = api(() => ({ status: 422, body: { error: "organization_confirmation_invalid" } }));
    await expect(wrong.client.deleteOrganization("org-1", "x")).rejects.toMatchObject({ code: "organization_confirmation_invalid", blockers: [] });
  });

  it("reads the auth middleware's 401 unauthorized as an auth refusal, sent once (#1349)", async () => {
    const refused = api(() => ({ status: 401, body: { error: "unauthorized" } }));
    await expect(refused.client.deleteOrganization("org-1", "Test organization")).rejects.toMatchObject({ code: "invalid_access_token", status: 401 });
    expect(refused.calls).toHaveLength(1);
  });

  it("reads any other deletion failure as an unknown outcome, as the desktop does", async () => {
    for (const answer of [{ status: 409, body: { error: "organization_delete_unavailable" } }, { status: 409, body: { error: "account_context_changed" } }, { status: 500, body: { error: "internal" } }, { status: 403, body: { error: "unauthorized" } }]) {
      await expect(api(() => answer).client.deleteOrganization("org-1", "Test organization")).rejects.toMatchObject({ code: "organization_delete_outcome_unknown", status: answer.status });
    }
    await expect(api(() => Promise.reject(new Error("offline"))).client.deleteOrganization("org-1", "Test organization")).rejects.toMatchObject({ code: "organization_delete_outcome_unknown", status: null });
    const signedOut = api(() => ({ body: {} }), null);
    await expect(signedOut.client.deleteOrganization("org-1", "Test organization")).rejects.toMatchObject({ code: "account_signed_out" });
    expect(signedOut.calls).toEqual([]);
  });

  it("offers deletion from the phone only when the server says its route takes a phone's token", async () => {
    const older = api(() => ({ body: { organizations: [], capabilities: { flags: {} } } }));
    expect(older.client.deletesOrganizations()).toBe(false);
    await older.client.organizations();
    expect(older.client.deletesOrganizations()).toBe(false);
    const newer = api(() => ({ body: { organizations: [], capabilities: { flags: { "organizations.delete.mobile.v1": true } } } }));
    await newer.client.organizations();
    expect(newer.client.deletesOrganizations()).toBe(true);
  });

  it("reports an answer in an unknown shape as one code, whatever the call", async () => {
    const { client } = api(() => ({ status: 202, body: { id: "a1", state: "brand-new-state" } }));
    await expect(client.open("org-1", "ws-1", "i")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response", unreachable: false });
    const list = api(() => ({ body: { workspaces: "no" } }));
    await expect(list.client.workspaces("org-1")).rejects.toBeInstanceOf(CloudApiError);
  });

  it("sends nothing while signed out", async () => {
    const { client, calls } = api(() => ({ body: {} }), null);
    await expect(client.workspaces("org-1")).rejects.toMatchObject({ code: "account_signed_out" });
    expect(calls).toEqual([]);
  });

  it("posts wake: false only when asked, so an older server never sees the key", async () => {
    const envelope = { v: 1 as const, clientCommandId: "c1", tabId: "t1", kind: "send" as const, keyId: "k1", iv: "iv", ciphertext: "ct" };
    const command = { clientCommandId: "c1", tabId: "t1", kind: "send", state: "queued", keyId: "k1", createdAt: 1, updatedAt: 1 };
    const { client, calls } = api((call) => ((call.body as { wake?: boolean }).wake === false ? { status: 409, body: { error: "cloud_workspace_stopped" } } : { status: 202, body: { command, existing: false, wake: "queued" } }));
    await expect(client.enqueue("org-1", "ws-1", envelope, { wake: false })).rejects.toMatchObject({ code: "cloud_workspace_stopped", status: 409 });
    expect(calls[0].body).toEqual({ ...envelope, wake: false });
    await client.enqueue("org-1", "ws-1", envelope, { wake: true });
    await client.enqueue("org-1", "ws-1", envelope);
    expect(calls[1].body).toEqual(envelope);
    expect(calls[2].body).toEqual(envelope);
  });

  it("knows wake: false only from the server's capability flag, read once", async () => {
    const answer = (flags: Record<string, boolean>) => () => ({ body: { cloud: { userId: "u" }, organizations: [], capabilities: { flags, refreshedAt: 1 } } });
    const knows = api(answer({ "cloud.workspaces.agent-command-wake.v1": true }));
    expect(await knows.client.doNotWake()).toBe(true);
    expect(await knows.client.doNotWake()).toBe(true);
    expect(knows.calls).toHaveLength(1);
    const older = api(answer({ "relay.use": true }));
    expect(await older.client.doNotWake()).toBe(false);
    expect(older.calls).toHaveLength(1);
    // Unreachable: not known, so the caller falls back; it is asked again next time.
    let up = false;
    const flaky = api(() => (up ? answer({ "cloud.workspaces.agent-command-wake.v1": true })() : { status: 503, body: { error: "unavailable" } }));
    expect(await flaky.client.doNotWake()).toBe(false);
    up = true;
    expect(await flaky.client.doNotWake()).toBe(true);
  });
});

describe("why a resume got no usable answer (#1290)", () => {
  it("tells a timeout from a network failure, and an error body that is not the service's JSON from a code", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // No answer in 30 s: aborted, and said as a timeout (the server may still have acted on it).
      const fetcher = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
      const slow = new CloudApi({ origin: "https://login.terminalx.ai", accessToken: async () => "token", fetch: fetcher as never });
      const timedOut = slow.resume("org-1", "ws-1").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await timedOut).toMatchObject({ code: "cloud_workspace_unavailable", status: null, reason: "timeout", unreachable: true });
    } finally {
      vi.useRealTimers();
    }
    const offline = new CloudApi({ origin: "https://login.terminalx.ai", accessToken: async () => "token", fetch: (async () => { throw new TypeError("Network request failed"); }) as never });
    await expect(offline.resume("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_unavailable", status: null, reason: "network" });

    const html = new CloudApi({ origin: "https://login.terminalx.ai", accessToken: async () => "token", fetch: (async () => ({ ok: false, status: 502, text: async () => "<html>Bad gateway</html>" })) as never });
    await expect(html.resume("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_unavailable", status: 502, reason: "unreadable" });
    const coded = api(() => ({ status: 409, body: { error: "cloud_provider_state_conflict" } }));
    const refusal = await coded.client.resume("org-1", "ws-1").catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CloudApiError);
    expect(refusal).toMatchObject({ code: "cloud_provider_state_conflict", status: 409, reason: null });
  });

  it("says an answer it cannot parse as such, not as an error with no code", async () => {
    const { client } = api(() => ({ status: 202, body: { workspace: { id: "ws-1" }, operation: null } }));
    const error = await client.resume("org-1", "ws-1").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).toMatchObject({ code: "cloud_workspace_invalid_response" });
  });
});
