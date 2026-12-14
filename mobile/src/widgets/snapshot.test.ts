import { describe, expect, it } from "vitest";
import type { UnifiedDashboardItem } from "../state/unified-dashboard";
import { buildWidgetSnapshot, serializeWidgetSnapshot } from "./snapshot";

function makeItem(overrides: Partial<UnifiedDashboardItem>): UnifiedDashboardItem {
  return {
    key: "host:h1:s1",
    lane: "working",
    urgency: 20,
    title: "Secret Production Fix",
    name: "fix/prod-billing-leak",
    branch: "fix/prod-billing-leak",
    project: "secret-billing-repo",
    origin: {
      kind: "host",
      hostId: "h1",
      hostName: "Paresh MacBook Pro",
      machineIcon: "laptop",
      isForeground: true,
      connectionStage: "connected",
      platform: "macos",
      headless: false,
    },
    statusLabel: "Running terraform apply on prod-db",
    mark: "working",
    needsYou: false,
    time: 1_795_000_000_000,
    archived: false,
    issueRef: "PRO-643",
    prNumber: 42,
    hostRow: {
      hostId: "h1",
      sessionId: "sess-1",
      tabId: "tab-1",
      row: {} as never,
      status: {} as never,
      manualStatus: null,
    },
    ...overrides,
  };
}

describe("PRO-643: WidgetKit / Android Glance snapshot builder & privacy redaction", () => {
  const items: UnifiedDashboardItem[] = [
    makeItem({
      key: "host:h1:done",
      lane: "done",
      name: "old-cleanup",
      statusLabel: "Completed",
      time: 100,
    }),
    makeItem({
      key: "host:h1:needs",
      lane: "needs_you",
      urgency: 1,
      name: "fix/stripe-webhook",
      statusLabel: "Approve bash: rm -rf tmp/prod",
      needsYou: true,
      time: 300,
    }),
    makeItem({
      key: "cloud:org1:ws1",
      lane: "working",
      urgency: 10,
      name: "cloud-runner",
      project: "api",
      origin: {
        kind: "cloud",
        orgId: "org-1",
        orgName: "Acme Corp",
        workspaceId: "ws-1",
        provider: "hetzner",
        providerLabel: "Hetzner Cloud",
        cloudState: "ready",
        isStopped: false,
        requiresWakeConfirmation: false,
      },
      hostRow: undefined,
      cloudItem: { orgId: "org-1", workspaceId: "ws-1", item: {} as never },
      statusLabel: "Editing secrets.ts",
      time: 200,
    }),
    makeItem({
      key: "host:h1:archived",
      lane: "needs_you",
      archived: true,
      name: "archived-item",
    }),
  ];

  it("prioritizes needs_you -> working -> in_review -> done, excludes archived, and builds full detail for 'everything'", () => {
    const snap = buildWidgetSnapshot(items, { privacyMode: "everything", nowMs: 5000 });
    expect(snap.redacted).toBe(false);
    expect(snap.privacyMode).toBe("everything");
    expect(snap.counts).toEqual({ needsYou: 1, working: 1, inReview: 0, done: 1, active: 2, total: 3 });
    expect(snap.headline).toBe("1 session needs you");
    expect(snap.entries.map((e) => e.lane)).toEqual(["needs_you", "working", "done"]);
    expect(snap.entries[0]).toMatchObject({
      title: "fix/stripe-webhook",
      subtitle: "Paresh MacBook Pro · secret-billing-repo",
      statusLabel: "Approve bash: rm -rf tmp/prod",
      deepLink: "terminalx://session/sess-1?tabId=tab-1",
    });
    expect(snap.entries[1]!.deepLink).toBe("terminalx://cloud/ws-1?orgId=org-1");
  });

  it("redacts host, project, and specific command/status details in 'sessionName' mode", () => {
    const snap = buildWidgetSnapshot(items, { privacyMode: "sessionName", nowMs: 5000 });
    expect(snap.redacted).toBe(true);
    const serialized = JSON.stringify(snap);
    expect(snap.entries[0]).toMatchObject({
      title: "fix/stripe-webhook",
      subtitle: null,
      statusLabel: "Needs attention",
    });
    expect(serialized).not.toContain("Paresh MacBook Pro");
    expect(serialized).not.toContain("secret-billing-repo");
    expect(serialized).not.toContain("rm -rf");
    expect(serialized).not.toContain("Acme Corp");
    expect(serialized).not.toContain("secrets.ts");
  });

  it("redacts session titles, IDs, hosts, projects, and details completely in 'nothing' mode", () => {
    const snap = buildWidgetSnapshot(items, { privacyMode: "nothing", nowMs: 5000 });
    expect(snap.redacted).toBe(true);
    expect(snap.counts.needsYou).toBe(1);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("fix/stripe-webhook");
    expect(serialized).not.toContain("cloud-runner");
    expect(serialized).not.toContain("sess-1");
    expect(serialized).not.toContain("ws-1");
    expect(serialized).not.toContain("Paresh");
    expect(serialized).not.toContain("Acme Corp");
    expect(serialized).not.toContain("rm -rf");
    expect(snap.entries[0]).toMatchObject({
      id: "redacted-1",
      title: "Agent needs attention",
      subtitle: null,
      deepLink: "terminalx://sessions",
      updatedAtMs: 0,
    });
  });

  it("enforces maxEntries and byte cap when serializing", () => {
    const snap = buildWidgetSnapshot(items, { privacyMode: "everything", maxEntries: 2 });
    expect(snap.entries).toHaveLength(2);
    const compactJson = serializeWidgetSnapshot(snap, 600);
    expect(new TextEncoder().encode(compactJson).length).toBeLessThanOrEqual(600);
  });
});
