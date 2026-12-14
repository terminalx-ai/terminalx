import { describe, expect, it } from "vitest";
import {
  CloudApi,
  MAX_ARCHIVE_RETENTION_DAYS,
  WORKSPACE_ARCHIVE_CAPABILITY,
  WORKSPACE_SETTINGS_CAPABILITY,
  WORKSPACE_SNAPSHOTS_CAPABILITY,
} from "./api";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Answer = { status?: number; body?: unknown };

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
    client: new CloudApi({ origin: "https://login.terminalx.ai", accessToken: async () => token, fetch: fetcher as never }),
    calls,
  };
}

const lifecycle = (overrides: { state?: string; action?: string; id?: string; orgId?: string; opWorkspaceId?: string } = {}) => ({
  workspace: {
    id: overrides.id ?? "ws-1",
    orgId: overrides.orgId ?? "org-1",
    name: "fix-login",
    provider: "box",
    state: overrides.state ?? "archived",
  },
  operation: {
    id: "op-1",
    workspaceId: overrides.opWorkspaceId ?? overrides.id ?? "ws-1",
    type: "lifecycle",
    action: overrides.action ?? "archive",
    state: "queued",
    stage: null,
    cancelable: false,
    createdAt: 100,
    updatedAt: 100,
  },
});

describe("mobile cloud workspace archive, post-launch settings, and snapshots API (PRO-632)", () => {
  it("gates archive, settings patch, and snapshots behind server capability flags so older servers degrade gracefully", async () => {
    const older = api(() => ({ body: { organizations: [], capabilities: { flags: {} } } }));
    expect(older.client.archivesWorkspaces()).toBe(false);
    expect(older.client.updatesWorkspaceSettings()).toBe(false);
    expect(older.client.listsWorkspaceSnapshots()).toBe(false);
    await older.client.organizations();
    expect(older.client.archivesWorkspaces()).toBe(false);
    expect(older.client.updatesWorkspaceSettings()).toBe(false);
    expect(older.client.listsWorkspaceSnapshots()).toBe(false);

    const newer = api(() => ({
      body: {
        organizations: [],
        capabilities: {
          flags: {
            [WORKSPACE_ARCHIVE_CAPABILITY]: true,
            [WORKSPACE_SETTINGS_CAPABILITY]: true,
            [WORKSPACE_SNAPSHOTS_CAPABILITY]: true,
          },
        },
      },
    }));
    await newer.client.organizations();
    expect(newer.client.archivesWorkspaces()).toBe(true);
    expect(newer.client.updatesWorkspaceSettings()).toBe(true);
    expect(newer.client.listsWorkspaceSnapshots()).toBe(true);
  });

  it("archives and unarchives workspaces with retention validation and cross-workspace checks", async () => {
    const { client, calls } = api((call) => {
      if (call.url.endsWith("/archive")) return { status: 202, body: lifecycle({ state: "archived", action: "archive" }) };
      if (call.url.endsWith("/unarchive")) return { status: 200, body: lifecycle({ state: "suspended", action: "unarchive" }) };
      return { status: 404, body: { error: "cloud_workspace_not_found" } };
    });

    const archived = await client.archiveWorkspace("org-1", "ws-1", { force: true, retentionDays: 30 });
    expect(archived.workspace.state).toBe("archived");
    expect(calls[0]).toMatchObject({
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/archive",
      method: "POST",
      body: { force: true, retentionDays: 30 },
    });

    const unarchived = await client.unarchiveWorkspace("org-1", "ws-1");
    expect(unarchived.workspace.state).toBe("suspended");
    expect(calls[1]).toMatchObject({
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/unarchive",
      method: "POST",
      body: {},
    });

    // Invalid retentionDays are refused locally before sending.
    for (const bad of [0, -1, 1.5, MAX_ARCHIVE_RETENTION_DAYS + 1]) {
      await expect(client.archiveWorkspace("org-1", "ws-1", { retentionDays: bad })).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });
    }
    expect(calls).toHaveLength(2);

    // Response for another workspace is rejected as invalid_response.
    const wrong = api(() => ({ body: lifecycle({ id: "ws-other" }) }));
    await expect(wrong.client.archiveWorkspace("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
    await expect(wrong.client.unarchiveWorkspace("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });

  it("reads idle suspend config and patches post-launch settings (idle timeout and machine class)", async () => {
    const { client, calls } = api((call) => {
      if (call.method === "GET" && call.url.endsWith("/idle-suspend")) {
        return {
          body: {
            workspaceId: "ws-1",
            idleSuspendMinutes: 30,
            allowedIdleSuspendMinutes: [0, 15, 30, 60],
            maxIdleSuspendMinutes: 120,
          },
        };
      }
      if (call.method === "PATCH" && call.url.endsWith("/settings")) {
        const body = call.body as { idleSuspendMinutes?: number; machineClassId?: string };
        return {
          body: {
            workspace: {
              id: "ws-1",
              orgId: "org-1",
              name: "fix-login",
              provider: "box",
              state: "ready",
              ...(body.idleSuspendMinutes !== undefined ? { idleSuspendMinutes: body.idleSuspendMinutes } : {}),
              ...(body.machineClassId !== undefined ? { machineClassId: body.machineClassId } : {}),
            },
            ...(body.machineClassId ? { operation: lifecycle({ state: "ready", action: "resize" }).operation } : {}),
          },
        };
      }
      return { status: 404, body: { error: "cloud_workspace_not_found" } };
    });

    const idle = await client.idleSuspend("org-1", "ws-1");
    expect(idle).toEqual({
      workspaceId: "ws-1",
      idleSuspendMinutes: 30,
      allowedIdleSuspendMinutes: [0, 15, 30, 60],
      maxIdleSuspendMinutes: 120,
    });

    const updatedIdle = await client.patchWorkspaceSettings("org-1", "ws-1", { idleSuspendMinutes: 60 });
    expect(updatedIdle.workspace.idleSuspendMinutes).toBe(60);
    expect(calls[1]).toMatchObject({
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/settings",
      method: "PATCH",
      body: { idleSuspendMinutes: 60 },
    });

    const resized = await client.patchWorkspaceSettings("org-1", "ws-1", {
      machineClassId: "large-8c",
      quoteId: "q-123",
      confirmProviderSpend: true,
    });
    expect(resized.workspace.machineClassId).toBe("large-8c");
    expect(resized.operation?.id).toBe("op-1");

    // Local validation rejects empty patches, negative/non-integer timeouts, and blank machineClassId.
    await expect(client.patchWorkspaceSettings("org-1", "ws-1", {})).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });
    await expect(client.patchWorkspaceSettings("org-1", "ws-1", { idleSuspendMinutes: -5 })).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });
    await expect(client.patchWorkspaceSettings("org-1", "ws-1", { idleSuspendMinutes: 12.5 })).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });
    await expect(client.patchWorkspaceSettings("org-1", "ws-1", { machineClassId: "   " })).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });
    expect(calls).toHaveLength(3);

    // Mismatched idleSuspendMinutes in server answer is rejected.
    const mismatch = api(() => ({
      body: {
        workspace: { id: "ws-1", orgId: "org-1", name: "fix-login", provider: "box", state: "ready", idleSuspendMinutes: 15 },
      },
    }));
    await expect(mismatch.client.patchWorkspaceSettings("org-1", "ws-1", { idleSuspendMinutes: 60 })).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });

  it("lists workspace snapshots and rejects snapshots belonging to another workspace", async () => {
    const { client, calls } = api(() => ({
      body: {
        snapshots: [
          { id: "snap-1", workspaceId: "ws-1", label: "Before refactor", state: "ready", kind: "manual", sizeBytes: 1024 * 1024, createdAt: 1000, expiresAt: 2000 },
          { id: "snap-2", state: "creating", createdAt: 1500 },
        ],
      },
    }));
    const list = await client.snapshots("org-1", "ws-1");
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ id: "snap-1", label: "Before refactor", state: "ready" });
    expect(calls[0]).toMatchObject({
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-workspaces/ws-1/snapshots",
      method: "GET",
    });

    const wrong = api(() => ({
      body: { snapshots: [{ id: "snap-9", workspaceId: "ws-other", state: "ready", createdAt: 1000 }] },
    }));
    await expect(wrong.client.snapshots("org-1", "ws-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });
});
