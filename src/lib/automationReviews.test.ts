import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AutomationPendingReview,
  AutomationReviewPendingEvent,
  PendingReviewEvent,
  TaintAssessment,
} from "./automationReviews";
// The program's own list, read from its source.
import outsideWork from "../../src-tauri/src/outside_work.rs?raw";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
  invoke: invokeMock,
  workspaceConnection: vi.fn(async () => null),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: listenMock,
}));

const {
  AGENTS_HELD_TO_OWN_TOOLS,
  AUTOMATION_REVIEWS_CAPABILITY,
  AUTOMATION_REVIEW_PENDING_EVENT,
  approvePendingReview,
  filterAndSortPendingReviews,
  formatExecutionGate,
  formatPendingReviewLoadErrors,
  formatTaintProvenance,
  formatTaintTag,
  formatTriggerSourceKind,
  formatTriggerTrust,
  groupPendingReviewsByAutomation,
  isAutomationReviewsCapabilityError,
  isRemoteAutomationReviewsSupported,
  isStaleVersionConflictError,
  isUnapprovedPendingReview,
  listPendingReviews,
  listPendingReviewsForAutomations,
  onAutomationReviewPending,
  pendingReviewSubject,
  pendingReviewVersionKey,
  rejectPendingReview,
  sanitizePayloadPreview,
  sanitizeUntrustedText,
} = await import("./automationReviews");
const {
  WorkspaceRpcClient,
  WorkspaceRpcClientError,
  createRemoteWorkspaceTransport,
} = await import("./unifiedWorkspace");

function makeAssessment(overrides: Partial<TaintAssessment> = {}): TaintAssessment {
  return {
    trust: "untrusted",
    gate: "reviewBeforeSend",
    requiresReview: true,
    provenance: {
      trust: "untrusted",
      sourceKind: "github_pull_request",
      actor: "external-contributor",
      origin: "acme/repo#42",
      tags: ["taint:untrusted", "origin:github_pull_request", "fork:true", "actor:external-contributor"],
      reason: "Fork pull request originates outside the repository's write boundary.",
    },
    ...overrides,
  };
}

function makeReview(overrides: Partial<PendingReviewEvent> = {}): PendingReviewEvent {
  return {
    reviewId: "pr:42",
    subject: "PR #42: Add experimental parser",
    version: "sha-v1",
    record: [["pr:42", "sha-v1"]],
    assessment: makeAssessment(),
    payloadSummary: JSON.stringify({ pr: 42, title: "Add experimental parser", author: "external-contributor" }),
    queuedAt: "2026-12-21T12:00:00Z",
    eventAt: "2026-12-21T11:59:30Z",
    approved: false,
    approvedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
});

describe("automationReviews IPC client", () => {
  it("lists pending reviews with exact camelCase command args", async () => {
    const reviews = [makeReview()];
    invokeMock.mockResolvedValueOnce(reviews);

    const result = await listPendingReviews({ automationId: "auto-1" });

    expect(invokeMock).toHaveBeenCalledWith("automation_list_pending_reviews", {
      automationId: "auto-1",
    });
    expect(result).toEqual(reviews);
  });

  it("returns empty array without IPC call when automationId is blank", async () => {
    const result = await listPendingReviews("   ");
    expect(result).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("approves pending review strictly forwarding expectedVersion", async () => {
    const approved = makeReview({ approved: true, approvedAt: "2026-12-21T12:05:00Z" });
    invokeMock.mockResolvedValueOnce(approved);

    const result = await approvePendingReview({
      automationId: "auto-1",
      reviewId: "pr:42",
      expectedVersion: "sha-v1",
    });

    expect(invokeMock).toHaveBeenCalledWith("automation_approve_pending_review", {
      automationId: "auto-1",
      reviewId: "pr:42",
      expectedVersion: "sha-v1",
    });
    expect(result.approved).toBe(true);
  });

  it("rejects approval when expectedVersion is empty", async () => {
    await expect(
      approvePendingReview({
        automationId: "auto-1",
        reviewId: "pr:42",
        expectedVersion: "   ",
      }),
    ).rejects.toThrow(/expectedVersion is required/i);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("rejects pending review strictly forwarding expectedVersion", async () => {
    invokeMock.mockResolvedValueOnce(true);

    const result = await rejectPendingReview({
      automationId: "auto-1",
      reviewId: "pr:42",
      expectedVersion: "sha-v1",
    });

    expect(invokeMock).toHaveBeenCalledWith("automation_reject_pending_review", {
      automationId: "auto-1",
      reviewId: "pr:42",
      expectedVersion: "sha-v1",
    });
    expect(result).toBe(true);
  });

  it("refuses rejection when expectedVersion is blank", async () => {
    await expect(
      rejectPendingReview({
        automationId: "auto-1",
        reviewId: "pr:42",
        expectedVersion: "   ",
      }),
    ).rejects.toThrow(/expectedVersion is required/i);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("returns structured items and per-automation errors without discarding queue failures", async () => {
    invokeMock.mockImplementation(async (_cmd: string, args: { automationId: string }) => {
      if (args.automationId === "auto-1") {
        return [
          makeReview({ reviewId: "pr:1", queuedAt: "2026-12-21T10:00:00Z", approved: false }),
          makeReview({ reviewId: "pr:2", queuedAt: "2026-12-21T11:00:00Z", approved: true }),
        ];
      }
      if (args.automationId === "auto-2") {
        throw new Error("temporary failure");
      }
      return [makeReview({ reviewId: "issue:9", queuedAt: "2026-12-21T12:30:00Z", approved: false })];
    });

    const result = await listPendingReviewsForAutomations([
      { id: "auto-1", name: "PR Triage" },
      { id: "auto-2", name: "Broken Source" },
      { id: "auto-3", name: "Issue Triage" },
    ]);

    expect(result.items.map((item) => `${item.automationId}:${item.review.reviewId}`)).toEqual([
      "auto-3:issue:9",
      "auto-1:pr:1",
    ]);
    expect(result.errors).toEqual([
      {
        automationId: "auto-2",
        automationName: "Broken Source",
        message: "temporary failure",
        tauriUnavailable: false,
      },
    ]);
    expect(formatPendingReviewLoadErrors(result.errors)).toContain("Broken Source");
    expect(formatPendingReviewLoadErrors(result.errors)).toContain("temporary failure");
  });

  it("builds version-scoped review keys from automationId, reviewId, and version", () => {
    expect(pendingReviewVersionKey("auto-1", "pr:42", "sha-v2")).toBe("auto-1:pr:42:sha-v2");
  });

  it("detects stale-version conflict errors from approve and reject backend commands", () => {
    expect(
      isStaleVersionConflictError(
        new Error("Pending review 'pr:42' version changed since inspection; refresh and re-approve."),
      ),
    ).toBe(true);
    expect(
      isStaleVersionConflictError(
        new Error("Pending review 'pr:42' version changed since inspection; refresh and re-review before rejecting."),
      ),
    ).toBe(true);
    expect(isStaleVersionConflictError("expected_version is required")).toBe(true);
    expect(isStaleVersionConflictError(new Error("network offline"))).toBe(false);
  });
});

describe("onAutomationReviewPending subscription", () => {
  it("subscribes to automation_review_pending, forwards payloads, and unsubscribes cleanly", async () => {
    const holder: { handler: ((event: { payload: AutomationReviewPendingEvent }) => void) | null } = {
      handler: null,
    };
    const stopMock = vi.fn();
    listenMock.mockImplementation(async (_event: string, cb: (event: { payload: AutomationReviewPendingEvent }) => void) => {
      holder.handler = cb;
      return stopMock;
    });

    const received: AutomationReviewPendingEvent[] = [];
    const unsubscribe = onAutomationReviewPending((payload) => received.push(payload));

    expect(listenMock).toHaveBeenCalledWith(AUTOMATION_REVIEW_PENDING_EVENT, expect.any(Function));
    await Promise.resolve();

    const samplePayload: AutomationReviewPendingEvent = {
      automationId: "auto-1",
      reviewId: "pr:42",
      subject: "PR #42",
      taint: makeAssessment(),
    };
    holder.handler?.({ payload: samplePayload });
    expect(received).toEqual([samplePayload]);

    unsubscribe();
    expect(stopMock).toHaveBeenCalledTimes(1);

    holder.handler?.({ payload: samplePayload });
    expect(received).toHaveLength(1);
  });

  it("cleans up immediately when unsubscribed before listen resolves", async () => {
    const deferred: { resolve: ((stop: () => void) => void) | null } = { resolve: null };
    const stopMock = vi.fn();
    listenMock.mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const unsubscribe = onAutomationReviewPending(() => {});
    unsubscribe();
    deferred.resolve?.(stopMock);
    await Promise.resolve();
    await Promise.resolve();

    expect(stopMock).toHaveBeenCalledTimes(1);
  });

  it("falls back safely when listen throws synchronously or rejects outside Tauri", async () => {
    listenMock.mockImplementationOnce(() => {
      throw new TypeError("Cannot read properties of undefined (reading 'transformCallback')");
    });
    const stopSync = onAutomationReviewPending(() => {});
    expect(() => stopSync()).not.toThrow();

    listenMock.mockRejectedValueOnce(new Error("no Tauri runtime"));
    const stopAsync = onAutomationReviewPending(() => {});
    await Promise.resolve();
    expect(() => stopAsync()).not.toThrow();
  });
});

describe("queue filtering, sorting, and grouping helpers", () => {
  it("filters approved entries, deduplicates by automationId+reviewId, and sorts newest first", () => {
    const items: AutomationPendingReview[] = [
      {
        automationId: "auto-a",
        automationName: "Alpha",
        review: makeReview({ reviewId: "r-1", queuedAt: "2026-12-21T09:00:00Z", version: "v1" }),
      },
      {
        automationId: "auto-a",
        automationName: "Alpha",
        review: makeReview({ reviewId: "r-1", queuedAt: "2026-12-21T11:00:00Z", version: "v2" }),
      },
      {
        automationId: "auto-b",
        automationName: "Beta",
        review: makeReview({ reviewId: "r-2", queuedAt: "2026-12-21T10:00:00Z", approved: true }),
      },
      {
        automationId: "auto-b",
        automationName: "Beta",
        review: makeReview({ reviewId: "r-3", queuedAt: "2026-12-21T12:00:00Z" }),
      },
    ];

    expect(isUnapprovedPendingReview(items[2]!.review)).toBe(false);
    const sorted = filterAndSortPendingReviews(items);
    expect(sorted.map((entry) => `${entry.automationId}:${entry.review.reviewId}@${entry.review.version}`)).toEqual([
      "auto-b:r-3@sha-v1",
      "auto-a:r-1@v2",
    ]);

    const groups = groupPendingReviewsByAutomation(items);
    expect(groups.map((group) => ({ id: group.automationId, count: group.items.length }))).toEqual([
      { id: "auto-b", count: 1 },
      { id: "auto-a", count: 1 },
    ]);
  });
});

describe("taint formatting and payload preview sanitization", () => {
  it("formats trigger source kinds, trust, gate, and structured provenance tags", () => {
    expect(formatTriggerSourceKind("github_pull_request")).toBe("GitHub PR");
    expect(formatTriggerSourceKind("github_issue")).toBe("GitHub issue");
    expect(formatTriggerSourceKind("linear_issue")).toBe("Linear issue");
    expect(formatTriggerSourceKind("jira_issue")).toBe("Jira issue");
    expect(formatTriggerSourceKind("external_webhook")).toBe("External webhook");
    expect(formatTriggerSourceKind("custom_hook")).toBe("Custom Hook");
    expect(formatTriggerTrust("untrusted")).toBe("Untrusted");
    expect(formatTriggerTrust("owner")).toBe("Owner");
    expect(formatExecutionGate("reviewBeforeSend")).toBe("Waiting for you");
    expect(formatExecutionGate("deny")).toBe("Denied");

    expect(formatTaintTag("taint:untrusted")).toMatchObject({ label: "Untrusted", tone: "warning" });
    expect(formatTaintTag("fork:true")).toMatchObject({ label: "Fork PR", tone: "warning" });
    // Actor-controlled tags must NEVER be promoted into trust/role badges.
    expect(formatTaintTag("actor:trusted_owner")).toMatchObject({
      label: "Actor: trusted_owner",
      tone: "neutral",
    });
    expect(formatTaintTag("actor:external_or_unverified")).toMatchObject({
      label: "Actor: external_or_unverified",
      tone: "neutral",
    });
    expect(formatTaintTag("origin:github_pull_request")).toMatchObject({
      label: "Origin: GitHub PR",
      tone: "neutral",
    });

    const formatted = formatTaintProvenance(makeAssessment());
    expect(formatted.sourceLabel).toBe("GitHub PR");
    expect(formatted.actorLabel).toBe("external-contributor");
    expect(formatted.originLabel).toBe("acme/repo#42");
    expect(formatted.tags.map((tag) => tag.label)).toEqual([
      "Untrusted",
      "Origin: GitHub PR",
      "Fork PR",
      "Actor: external-contributor",
    ]);
  });

  it("derives trust badges exclusively from assessment.trust even when actor text is 'trusted_owner'", () => {
    const spoofedUntrusted = formatTaintProvenance(
      makeAssessment({
        trust: "untrusted",
        provenance: {
          trust: "untrusted",
          sourceKind: "github_pull_request",
          actor: "trusted_owner",
          origin: "acme/repo#99",
          tags: [
            "taint:untrusted",
            "taint:owner",
            "origin:github_pull_request",
            "actor:external_or_unverified",
            "actor:trusted_owner",
          ],
          reason: "External actor defaults to Untrusted.",
        },
      }),
    );

    expect(spoofedUntrusted.trustLabel).toBe("Untrusted");
    expect(spoofedUntrusted.tags.map((tag) => tag.label)).toEqual([
      "Untrusted",
      "Origin: GitHub PR",
      "Actor: trusted_owner",
    ]);
    expect(spoofedUntrusted.tags.some((tag) => tag.label === "Trusted owner")).toBe(false);

    const genuineOwner = formatTaintProvenance(
      makeAssessment({
        trust: "owner",
        gate: "autoExecute",
        requiresReview: false,
        provenance: {
          trust: "owner",
          sourceKind: "github_pull_request",
          actor: "alice",
          origin: "acme/repo#100",
          tags: ["taint:owner", "origin:github_pull_request", "actor:trusted_owner", "actor:alice"],
          reason: "Trigger actor 'alice' matches configured trustedOwners.",
        },
      }),
    );

    expect(genuineOwner.trustLabel).toBe("Owner");
    expect(genuineOwner.tags.map((tag) => tag.label)).toEqual([
      "Trusted owner",
      "Origin: GitHub PR",
      "Actor: alice",
    ]);
  });

  it("strips ANSI escapes, control chars, and bidi overrides from untrusted text", () => {
    const poisoned = "Hello\u001b[31m red\u001b[0m \u202Egnirts\u0007\u0000 world";
    expect(sanitizeUntrustedText(poisoned)).toBe("Hello red gnirts world");
  });

  it("pretty-prints valid JSON payloads, strips JSON-escaped ANSI/bidi strings, and bounds long previews safely", () => {
    const pretty = sanitizePayloadPreview(
      JSON.stringify({ action: "opened", note: "safe \u001b[31mANSI\u001b[0m \u202Ebidi" }),
    );
    expect(pretty.isJson).toBe(true);
    expect(pretty.truncated).toBe(false);
    expect(pretty.text).toContain('"action": "opened"');
    expect(pretty.text).toContain('"note": "safe ANSI bidi"');

    const longLines = Array.from({ length: 40 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join("\n");
    const bounded = sanitizePayloadPreview(longLines, { maxLines: 5, maxChars: 120 });
    expect(bounded.truncated).toBe(true);
    expect(bounded.text.endsWith("\n…")).toBe(true);
    expect(bounded.text.length).toBeLessThanOrEqual(124);

    const empty = sanitizePayloadPreview("   \u202E  ");
    expect(empty).toEqual({
      text: "(empty payload)",
      truncated: false,
      originalLength: 0,
      isJson: false,
    });
  });
});

describe("automationReviews unified local/remote parity", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  function makeRemoteClient(
    capabilities: readonly string[],
    handler: (method: string, params: Record<string, unknown>) => unknown,
  ) {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const client = new WorkspaceRpcClient(
      createRemoteWorkspaceTransport({
        target: { kind: "cloud", organizationId: "org-1", workspaceId: "ws-auto" },
        hasCapability: (cap) => capabilities.includes(cap),
        request: async (method, params) => {
          const payload = (params ?? {}) as Record<string, unknown>;
          calls.push({ method, params: payload });
          return handler(method, payload) as never;
        },
        subscribe: () => () => {},
      }),
    );
    return { client, calls };
  }

  it("routes list, approve, and reject over WorkspaceRpcClient with expectedVersion when automation-reviews/1 is advertised", async () => {
    const sample = makeReview({ reviewId: "pr:77", version: "sha-v3" });
    const { client, calls } = makeRemoteClient([AUTOMATION_REVIEWS_CAPABILITY], (method, params) => {
      if (method === "automations.pendingReviews.list") {
        return { automationId: params.automationId, reviews: [sample] };
      }
      if (method === "automations.pendingReviews.approve") {
        return { review: { ...sample, approved: true } };
      }
      if (method === "automations.pendingReviews.reject") {
        return { rejected: true };
      }
      return {};
    });

    expect(await isRemoteAutomationReviewsSupported({ client })).toBe(true);

    const listed = await listPendingReviews({ automationId: "auto-remote" }, { client });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.reviewId).toBe("pr:77");

    const batch = await listPendingReviewsForAutomations(
      [{ id: "auto-remote", name: "Remote Guard" }],
      { client },
    );
    expect(batch.errors).toEqual([]);
    expect(batch.items).toHaveLength(1);

    const approved = await approvePendingReview(
      { automationId: "auto-remote", reviewId: "pr:77", expectedVersion: "sha-v3" },
      { client },
    );
    expect(approved.approved).toBe(true);

    const rejected = await rejectPendingReview(
      { automationId: "auto-remote", reviewId: "pr:77", expectedVersion: "sha-v3" },
      { client },
    );
    expect(rejected).toBe(true);

    expect(invokeMock).not.toHaveBeenCalled();
    expect(calls.map((c) => c.method)).toEqual([
      "automations.pendingReviews.list",
      "automations.pendingReviews.list",
      "automations.pendingReviews.approve",
      "automations.pendingReviews.reject",
    ]);
    expect(calls[2]?.params).toMatchObject({
      automationId: "auto-remote",
      reviewId: "pr:77",
      expectedVersion: "sha-v3",
    });
    expect(typeof calls[2]?.params.clientRequestId).toBe("string");
    await client.close();
  });

  it("recognizes remote conflict errors and degrades gracefully when automation-reviews/1 is absent", async () => {
    const conflictErr = new WorkspaceRpcClientError(
      "conflict",
      "Pending review changed",
      "automations.pendingReviews.approve",
    );
    expect(isStaleVersionConflictError(conflictErr)).toBe(true);

    const { client } = makeRemoteClient(["session/1"], () => ({}));
    expect(await isRemoteAutomationReviewsSupported({ client })).toBe(false);

    // Batch list returns empty queue gracefully on older remote runtimes.
    const batch = await listPendingReviewsForAutomations(
      [{ id: "auto-old", name: "Old Runtime Guard" }],
      { client },
    );
    expect(batch).toEqual({ items: [], errors: [] });

    // Direct approve/reject fail closed with capability_not_granted.
    let caught: unknown;
    try {
      await approvePendingReview(
        { automationId: "auto-old", reviewId: "pr:1", expectedVersion: "v1" },
        { client },
      );
    } catch (err) {
      caught = err;
    }
    expect(isAutomationReviewsCapabilityError(caught)).toBe(true);
    expect(invokeMock).not.toHaveBeenCalled();
    await client.close();
  });
});

describe("what a held event is about", () => {
  const subject = (payload: unknown, key = "ghissue:12") =>
    pendingReviewSubject({ subject: key, reviewId: key, payloadSummary: typeof payload === "string" ? payload : JSON.stringify(payload) });

  it("names the ticket or pull request by its number and title, with its page", () => {
    expect(subject({ issue: { identifier: "#12", number: 12, title: "Add due dates to tasks", url: "https://github.com/acme/widgets/issues/12", author: { login: "octo-guest" } } }))
      .toEqual({ title: "#12 Add due dates to tasks", url: "https://github.com/acme/widgets/issues/12", author: "octo-guest" });
    expect(subject({ issue: { identifier: "ENG-4", title: "Slow list", url: "https://linear.app/acme/issue/ENG-4" } }, "linear:9f").title).toBe("ENG-4 Slow list");
    // A pull request's event has an issue part without a page of its own.
    expect(subject({ pull_request: { number: 7, title: "Faster list", url: "https://github.com/acme/widgets/pull/7" }, issue: { number: 7, title: "Faster list" } }, "pr:7"))
      .toEqual({ title: "#7 Faster list", url: "https://github.com/acme/widgets/pull/7", author: null });
  });

  it("spells out the engine's key where the event cannot be read, and links only to web pages", () => {
    expect(subject('{"issue":{"title":"Cut sho...')).toEqual({ title: "GitHub issue #12", url: null, author: null });
    expect(subject({ number: 1 }, "pr:7").title).toBe("Pull request #7");
    expect(subject({}, "PR #108: External webhook parser tweak").title).toBe("PR #108: External webhook parser tweak");
    expect(subject({ issue: { identifier: "#12", title: "Click \u202Eme\u001b[31m", url: "javascript:alert(1)" } })).toEqual({ title: "#12 Click me", url: null, author: null });
  });
});

it("names the same agents as the program does for those it can hold to their own tools", () => {
  const list = /const AGENTS: \[&str; \d+\] = \[([^\]]*)\]/.exec(outsideWork)?.[1] ?? "";
  expect(AGENTS_HELD_TO_OWN_TOOLS).toEqual([...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]));
  expect(AGENTS_HELD_TO_OWN_TOOLS.length).toBeGreaterThan(0);
});
