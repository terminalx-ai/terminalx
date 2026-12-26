import { describe, expect, it } from "vitest";
import {
  CloudApi,
  CloudApiError,
  ORG_SCHEDULES_CAPABILITY,
  ORG_SCHEDULES_MOBILE_CAPABILITY,
  ORG_SCHEDULE_LIMITS,
} from "./api";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Answer = { status?: number; body?: unknown };

function makeApi(answers: (call: Call) => Answer | Promise<Answer>, token: string | null = "access-token") {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: (init.headers ?? {}) as Record<string, string>,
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
      origin: "https://login.terminalx.ai",
      accessToken: async () => token,
      fetch: fetcher as never,
    }),
    calls,
  };
}

const sampleSchedule = (overrides: Record<string, unknown> = {}) => ({
  id: "sched-1",
  updatedAt: 1700000000000,
  consoleUrl: "https://app.terminalx.ai/orgs/org-1/automations/sched-1",
  workspaceId: "ws-1",
  name: "Nightly CI Triage",
  createdBy: "usr-1",
  creator: { userId: "usr-1", displayName: "Ada" },
  agent: "claude",
  model: "claude-sonnet-4-6",
  effort: "medium",
  mode: "acceptEdits",
  promptBytes: 42,
  schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" },
  workspaceMode: "existing",
  archiveOnPrMerge: false,
  missedRunPolicy: "skip",
  completionPolicy: "suspend",
  maxRunMinutes: 60,
  state: "active",
  nextRunAt: 1700086400000,
  lastRunAt: 1699990000000,
  ...overrides,
});

const sampleRun = (overrides: Record<string, unknown> = {}) => ({
  id: "run-1",
  scheduledFor: 1699990000000,
  trigger: "schedule",
  workspaceId: "ws-1",
  state: "completed",
  sessionId: "sess-1",
  tabId: "tab-1",
  startedAt: 1699990005000,
  finishedAt: 1699990065000,
  ...overrides,
});

describe("mobile organization cloud schedules REST API (PRO-640)", () => {
  it("gates org schedules behind server capability flags so older servers degrade gracefully", async () => {
    const older = makeApi(() => ({ body: { organizations: [], capabilities: { flags: {} } } }));
    expect(older.client.managesOrgSchedules()).toBe(false);
    await older.client.organizations();
    expect(older.client.managesOrgSchedules()).toBe(false);

    const orgFlag = makeApi(() => ({
      body: {
        organizations: [],
        capabilities: { flags: { [ORG_SCHEDULES_CAPABILITY]: true } },
      },
    }));
    await orgFlag.client.organizations();
    expect(orgFlag.client.managesOrgSchedules()).toBe(true);

    const mobileFlag = makeApi(() => ({
      body: {
        organizations: [],
        capabilities: { flags: { [ORG_SCHEDULES_MOBILE_CAPABILITY]: true } },
      },
    }));
    await mobileFlag.client.organizations();
    expect(mobileFlag.client.managesOrgSchedules()).toBe(true);
  });

  it("lists org schedules (all or by workspaceId) and rejects mismatched workspace responses", async () => {
    const { client, calls } = makeApi(() => ({
      body: {
        schedules: [
          sampleSchedule({
            id: "sched-1",
            workspaceId: "ws-1",
            webhookTrigger: { url: "https://hooks.terminalx.ai/abc", secret: "must-be-stripped" },
          }),
        ],
      },
    }));

    const all = await client.listOrgSchedules("org-1");
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe("sched-1");
    expect("secret" in (all[0]!.webhookTrigger ?? {})).toBe(false);
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules",
    });

    const filtered = await client.listOrgSchedules("org-1", { workspaceId: "ws-1" });
    expect(filtered).toHaveLength(1);
    expect(calls[1]?.url).toBe("https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules?workspaceId=ws-1");

    await expect(client.listOrgSchedules("org-1", { workspaceId: "   " })).rejects.toMatchObject({
      code: "cloud_workspace_request_invalid",
      status: 422,
    });

    await expect(client.listOrgSchedules("org-1", { workspaceId: "ws-other" })).rejects.toMatchObject({
      code: "cloud_workspace_invalid_response",
    });
  });

  it("creates org schedules and validates non-bypass mode, prompt/name bounds, and trigger exclusivity", async () => {
    const { client, calls } = makeApi((call) => ({
      status: 201,
      body: { schedule: sampleSchedule({ name: (call.body as { name: string }).name }) },
    }));

    const created = await client.createOrgSchedule("org-1", {
      workspaceId: "ws-1",
      name: "  Daily Digest  ",
      agent: "claude",
      model: "claude-sonnet-4-6",
      mode: "acceptEdits",
      prompt: "Summarize overnight failures.",
      schedule: { preset: "daily", hour: 8, minute: 30, weekdays: [], timezone: "America/Los_Angeles" },
      maxRunMinutes: 45,
      confirmProviderSpend: true,
    });
    expect(created.name).toBe("Daily Digest");
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules",
      body: expect.objectContaining({
        workspaceId: "ws-1",
        name: "Daily Digest",
        mode: "acceptEdits",
        maxRunMinutes: 45,
        confirmProviderSpend: true,
      }),
    });

    // Rejects unknown mode alias locally before sending.
    await expect(
      client.createOrgSchedule("org-1", {
        workspaceId: "ws-1",
        name: "Unsafe",
        agent: "claude",
        mode: "bypass" as never,
        prompt: "Do stuff",
        schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" },
        confirmProviderSpend: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });

    // Accepts explicit bypassPermissions mode.
    await expect(
      client.createOrgSchedule("org-1", {
        workspaceId: "ws-1",
        name: "Bypass allowed",
        agent: "claude",
        mode: "bypassPermissions",
        prompt: "Do stuff",
        schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" },
        confirmProviderSpend: true,
      }),
    ).resolves.toMatchObject({ id: "sched-1" });

    // Rejects empty/oversized prompt, overly long name, missing trigger, or dual triggers.
    await expect(
      client.createOrgSchedule("org-1", {
        workspaceId: "ws-1",
        name: "Empty prompt",
        agent: "claude",
        mode: "plan",
        prompt: "   ",
        schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" },
        confirmProviderSpend: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_prompt_too_long", status: 422 });

    await expect(
      client.createOrgSchedule("org-1", {
        workspaceId: "ws-1",
        name: "a".repeat(ORG_SCHEDULE_LIMITS.nameChars + 1),
        agent: "claude",
        mode: "plan",
        prompt: "Valid prompt",
        schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" },
        confirmProviderSpend: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });

    await expect(
      client.createOrgSchedule("org-1", {
        workspaceId: "ws-1",
        name: "No trigger",
        agent: "claude",
        mode: "plan",
        prompt: "Valid prompt",
        confirmProviderSpend: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });

    await expect(
      client.createOrgSchedule("org-1", {
        workspaceId: "ws-1",
        name: "Both triggers",
        agent: "claude",
        mode: "plan",
        prompt: "Valid prompt",
        schedule: { preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: "UTC" },
        webhookTrigger: {},
        confirmProviderSpend: true,
      }),
    ).rejects.toMatchObject({ code: "cloud_workspace_request_invalid", status: 422 });

    expect(calls).toHaveLength(2);
  });

  it("updates, toggles enabled, deletes, runs now with idempotency key, and lists runs", async () => {
    const { client, calls } = makeApi((call) => {
      if (call.method === "PATCH" && call.url.endsWith("/cloud-schedules/sched-1")) {
        return { body: { schedule: sampleSchedule({ name: "Renamed", updatedAt: 1700000001000 }) } };
      }
      if (call.method === "POST" && call.url.endsWith("/cloud-schedules/sched-1/pause")) {
        return { body: { schedule: sampleSchedule({ state: "paused", pausedReason: "by-user" }) } };
      }
      if (call.method === "POST" && call.url.endsWith("/cloud-schedules/sched-1/resume")) {
        return { body: { schedule: sampleSchedule({ state: "active", pausedReason: null }) } };
      }
      if (call.method === "POST" && call.url.endsWith("/cloud-schedules/sched-1/run-now")) {
        return { status: 202, body: { run: sampleRun({ state: "queued" }), duplicate: false } };
      }
      if (call.method === "GET" && call.url.endsWith("/cloud-schedules/sched-1")) {
        return { body: { schedule: sampleSchedule(), runs: [sampleRun(), sampleRun({ id: "run-2", state: "failed" })] } };
      }
      if (call.method === "DELETE" && call.url.endsWith("/cloud-schedules/sched-1")) {
        return { status: 204 };
      }
      return { status: 404, body: { error: "cloud_schedule_not_found" } };
    });

    const updated = await client.updateOrgSchedule("org-1", "sched-1", {
      name: "Renamed",
      expectedUpdatedAt: 1700000000000,
      confirmProviderSpend: true,
    });
    expect(updated.name).toBe("Renamed");
    expect(calls[0]).toMatchObject({
      method: "PATCH",
      body: { name: "Renamed", expectedUpdatedAt: 1700000000000, confirmProviderSpend: true },
    });

    // Empty patch refused locally.
    await expect(client.updateOrgSchedule("org-1", "sched-1", {})).rejects.toMatchObject({
      code: "cloud_workspace_request_invalid",
      status: 422,
    });

    const paused = await client.setOrgScheduleEnabled("org-1", "sched-1", false);
    expect(paused.state).toBe("paused");
    expect(calls[1]).toMatchObject({
      method: "POST",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules/sched-1/pause",
      body: {},
    });

    const resumed = await client.setOrgScheduleEnabled("org-1", "sched-1", true);
    expect(resumed.state).toBe("active");
    expect(calls[2]).toMatchObject({
      method: "POST",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules/sched-1/resume",
      body: { confirmProviderSpend: true },
    });

    const receipt = await client.runOrgScheduleNow("org-1", "sched-1", "idem-key-1");
    expect(receipt).toMatchObject({ duplicate: false, run: { id: "run-1", state: "queued" } });
    expect(calls[3]).toMatchObject({
      method: "POST",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules/sched-1/run-now",
      headers: expect.objectContaining({ "Idempotency-Key": "idem-key-1" }),
      body: { confirmProviderSpend: true },
    });

    // Rejects invalid idempotency key locally.
    await expect(client.runOrgScheduleNow("org-1", "sched-1", "")).rejects.toMatchObject({
      code: "cloud_workspace_request_invalid",
      status: 422,
    });

    const runs = await client.listOrgScheduleRuns("org-1", "sched-1");
    expect(runs.map((r) => r.id)).toEqual(["run-1", "run-2"]);

    await client.deleteOrgSchedule("org-1", "sched-1");
    expect(calls.at(-1)).toMatchObject({
      method: "DELETE",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules/sched-1",
    });
  });

  it("maps schedule refusal codes to structured CloudRefusal categories", async () => {
    const conflict = makeApi(() => ({ status: 409, body: { error: "cloud_schedule_revision_conflict" } }));
    const err = await conflict.client.updateOrgSchedule("org-1", "sched-1", { name: "X" }).catch((e) => e);
    expect(err).toBeInstanceOf(CloudApiError);
    expect((err as CloudApiError).refusal).toBe("workspace-busy");

    const needsApproval = makeApi(() => ({ status: 422, body: { error: "cloud_schedule_needs_approval" } }));
    const err2 = await needsApproval.client.setOrgScheduleEnabled("org-1", "sched-1", true).catch((e) => e);
    expect((err2 as CloudApiError).refusal).toBe("policy-denied");
  });

  it("reads schedule configuration.prompt from GET /cloud-schedules/:id/edit", async () => {
    const { client, calls } = makeApi(() => ({
      status: 200,
      body: {
        schedule: sampleSchedule({ id: "sched-1", updatedAt: 1700000000999 }),
        configuration: { prompt: "Inspect nightly alerts", mode: "auto" },
      },
    }));
    const result = await client.readOrgScheduleForEdit("org-1", "sched-1");
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules/sched-1/edit",
    });
    expect(result.schedule.id).toBe("sched-1");
    expect(result.schedule.updatedAt).toBe(1700000000999);
    expect(result.prompt).toBe("Inspect nightly alerts");
  });

  it("lists automations whose event, filter or shape a newer server added, and hides none of them", async () => {
    const github = (event: string, field = "label") => sampleSchedule({ id: `sched-${event}-${field}`, schedule: null, githubTrigger: { repositoryId: "row-1", event, filters: [{ field, operator: "is", value: "ready" }] } });
    const { client, calls } = makeApi(() => ({
      body: {
        schedules: [
          sampleSchedule(),
          github("issueReady"),
          github("issueAssigned", "milestone"),
          // Nothing this app can read but who it is and whether it runs.
          { id: "sched-odd", workspaceId: "ws-1", name: "Later", agent: "claude", state: "active", schedule: { preset: "fortnightly", minute: "?" }, estimate: "soon" },
        ],
      },
    }));
    const listed = await client.listOrgSchedules("org-1");
    expect(listed.map((each) => [each.id, each.githubTrigger?.event ?? null, each.partlyRead ?? false])).toEqual([
      ["sched-1", null, false],
      ["sched-issueReady-label", "issueReady", false],
      ["sched-issueAssigned-milestone", "issueAssigned", false],
      ["sched-odd", null, true],
    ]);
    // Without this the server leaves ticket automations out.
    expect(calls[0]!.headers["X-TerminalX-Cloud-Ticket-Runs"]).toBe("v1");
  });

  it("still refuses a list with a row that names no automation", async () => {
    const { client } = makeApi(() => ({ body: { schedules: [sampleSchedule(), { name: "?" }] } }));
    await expect(client.listOrgSchedules("org-1")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
  });

  it("keeps what a ticket's run says, whatever shape a newer server gives it, and stops it", async () => {
    const ticket = { issue: { number: 12, title: "Fix the build", url: "https://github.com/acme/app/issues/12" }, phase: "asleep", needs: "person", note: "Which port?", awakeSeconds: 60, costMicros: 2_000 };
    const { client, calls } = makeApi((call) => call.method === "POST"
      ? { body: { run: sampleRun({ state: "canceled", ...ticket, phase: "ended" }) } }
      : { body: { schedule: sampleSchedule(), runs: [sampleRun({ state: "working", ...ticket }), sampleRun({ id: "run-2", state: "working", phase: { code: 3 }, awakeSeconds: "long" })] } });
    const runs = await client.listOrgScheduleRuns("org-1", "sched-1");
    expect(runs[0]).toMatchObject(ticket);
    expect(runs[1]).toMatchObject({ id: "run-2", phase: { code: 3 } });
    expect((await client.stopOrgScheduleRun("org-1", "sched-1", "run-1")).phase).toBe("ended");
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: "https://login.terminalx.ai/v1/mobile/orgs/org-1/cloud-schedules/sched-1/runs/run-1/stop", body: {} });
    // Another run's answer is not this one's.
    await expect(client.stopOrgScheduleRun("org-1", "sched-1", "run-9")).rejects.toMatchObject({ code: "cloud_workspace_invalid_response" });
    await expect(client.stopOrgScheduleRun("org-1", "sched-1", " ")).rejects.toMatchObject({ code: "cloud_workspace_request_invalid" });
  });
});
