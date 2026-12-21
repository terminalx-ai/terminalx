import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AutomationPendingReview,
  AutomationReviewPendingEvent,
  PendingReviewEvent,
} from "@/lib/automationReviews";

vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);

const { invokeMock, listenMock, capturedListeners } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenMock: vi.fn(),
  capturedListeners: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  invoke: invokeMock,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: listenMock,
}));

const { AutomationPendingReviewsPanel, useAutomationPendingReviews } = await import(
  "./AutomationPendingReviewsPanel"
);

function makeReview(overrides: Partial<PendingReviewEvent> = {}): PendingReviewEvent {
  return {
    reviewId: "pr:108",
    subject: "PR #108: External webhook parser tweak",
    version: "v-108-a",
    record: [["pr:108", "v-108-a"]],
    assessment: {
      trust: "untrusted",
      gate: "reviewBeforeSend",
      requiresReview: true,
      provenance: {
        trust: "untrusted",
        sourceKind: "github_pull_request",
        actor: "fork-author",
        origin: "acme/terminalx#108",
        tags: ["taint:untrusted", "origin:github_pull_request", "fork:true", "actor:fork-author"],
        reason: "Fork pull request originates outside the repository's write boundary.",
      },
    },
    payloadSummary: JSON.stringify({
      number: 108,
      title: "External webhook parser tweak",
      note: "Check \u001b[31mANSI\u001b[0m and \u202Ebidi",
    }),
    queuedAt: "2026-12-21T12:00:00Z",
    eventAt: "2026-12-21T11:59:00Z",
    approved: false,
    approvedAt: null,
    ...overrides,
  };
}

function makeItem(overrides: Partial<AutomationPendingReview> = {}): AutomationPendingReview {
  return {
    automationId: "auto-1",
    automationName: "PR Security Triage",
    review: makeReview(),
    ...overrides,
  };
}

function HookHarness({
  automations,
  onMutated,
}: {
  automations: { id: string; name: string }[];
  onMutated?: (automationId: string) => void;
}) {
  const queue = useAutomationPendingReviews(automations, { onMutated });
  return (
    <AutomationPendingReviewsPanel
      items={queue.items}
      refreshing={queue.refreshing}
      error={queue.error}
      busyByKey={queue.busyByKey}
      onApprove={(item) => void queue.approve(item)}
      onReject={(item) => void queue.reject(item)}
      onRefresh={() => void queue.refresh()}
      onDismissError={queue.dismissError}
    />
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  listenMock.mockReset();
  capturedListeners.clear();
  listenMock.mockImplementation(
    async (event: string, cb: (payload: { payload: unknown }) => void) => {
      capturedListeners.set(event, cb);
      return () => {
        capturedListeners.delete(event);
      };
    },
  );
});

afterEach(cleanup);

describe("AutomationPendingReviewsPanel", () => {
  it("renders nothing when 0 unapproved reviews exist (including already-approved records)", () => {
    const { container, rerender } = render(
      <AutomationPendingReviewsPanel items={[]} onApprove={vi.fn()} onReject={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <AutomationPendingReviewsPanel
        items={[makeItem({ review: makeReview({ approved: true }) })]}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders amber approval queue metadata, taint tags, collapsible sanitized payload, and toggle controls", () => {
    const onSelectAutomation = vi.fn();
    render(
      <AutomationPendingReviewsPanel
        items={[makeItem()]}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectAutomation={onSelectAutomation}
      />,
    );

    const panel = screen.getByTestId("automation-pending-reviews-panel");
    expect(panel.className).toContain("border-warning");
    expect(screen.getByTestId("pending-reviews-count").textContent).toContain("1 event awaiting review");

    const card = screen.getByTestId("pending-review-card");
    expect(within(card).getByText("PR Security Triage")).toBeTruthy();
    expect(within(card).getByText("PR #108: External webhook parser tweak")).toBeTruthy();
    expect(within(card).getByText("GitHub PR")).toBeTruthy();
    expect(within(card).getByText("Review before send")).toBeTruthy();
    expect(within(card).getByText("fork-author")).toBeTruthy();
    expect(within(card).getByText("acme/terminalx#108")).toBeTruthy();
    expect(within(card).getByText("Fork PR")).toBeTruthy();
    expect(within(card).getByText(/Fork pull request originates outside/)).toBeTruthy();
    expect(within(card).getByText(/Queued/)).toBeTruthy();

    // Payload preview starts collapsed and sanitizes ANSI + bidi overrides when opened.
    expect(screen.queryByTestId("pending-review-payload-preview")).toBeNull();
    fireEvent.click(within(card).getByTestId("pending-review-payload-toggle"));
    const preview = within(card).getByTestId("pending-review-payload-preview");
    expect(preview.textContent).toContain('"number": 108');
    expect(preview.textContent).toContain("Check ANSI and bidi");
    expect(preview.textContent).not.toContain("\u001b");
    expect(preview.textContent).not.toContain("\u202E");

    // Clicking automation name routes selection callback.
    fireEvent.click(within(card).getByRole("button", { name: "PR Security Triage" }));
    expect(onSelectAutomation).toHaveBeenCalledWith("auto-1");

    // Collapse & re-expand the review queue list.
    fireEvent.click(screen.getByTestId("pending-reviews-toggle"));
    expect(screen.queryByTestId("pending-reviews-list")).toBeNull();
    fireEvent.click(screen.getByTestId("pending-reviews-toggle"));
    expect(screen.getByTestId("pending-reviews-list")).toBeTruthy();
  });

  it("shows per-item busy state without disabling unrelated items", () => {
    const first = makeItem({
      automationId: "auto-1",
      review: makeReview({ reviewId: "pr:1", subject: "PR #1", queuedAt: "2026-12-21T12:02:00Z" }),
    });
    const second = makeItem({
      automationId: "auto-2",
      automationName: "Issue Triage",
      review: makeReview({ reviewId: "issue:2", subject: "Issue #2", queuedAt: "2026-12-21T12:01:00Z" }),
    });

    render(
      <AutomationPendingReviewsPanel
        items={[first, second]}
        busyByKey={{ "auto-1:pr:1": "approving" }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    const cards = screen.getAllByTestId("pending-review-card");
    expect(cards).toHaveLength(2);

    const firstApprove = within(cards[0]!).getByRole("button", { name: /Approve and run PR #1/i });
    const firstReject = within(cards[0]!).getByRole("button", { name: /Reject PR #1/i });
    expect((firstApprove as HTMLButtonElement).disabled).toBe(true);
    expect((firstReject as HTMLButtonElement).disabled).toBe(true);
    expect(firstApprove.textContent).toContain("Approving…");

    const secondApprove = within(cards[1]!).getByRole("button", { name: /Approve and run Issue #2/i });
    expect((secondApprove as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("useAutomationPendingReviews integration", () => {
  it("approves with strict expectedVersion, supports reject, and never auto-approves other items", async () => {
    const queueByAutomation: Record<string, PendingReviewEvent[]> = {
      "auto-1": [
        makeReview({ reviewId: "pr:108", version: "sha-108-v1", subject: "PR #108", queuedAt: "2026-12-21T12:02:00Z" }),
        makeReview({ reviewId: "pr:109", version: "sha-109-v1", subject: "PR #109", queuedAt: "2026-12-21T12:01:00Z" }),
      ],
    };

    const deferred: { resolve: ((value: PendingReviewEvent) => void) | null } = { resolve: null };
    const onMutated = vi.fn();

    invokeMock.mockImplementation(async (cmd: string, args: Record<string, string>) => {
      if (cmd === "automation_list_pending_reviews") {
        return [...(queueByAutomation[args.automationId] ?? [])];
      }
      if (cmd === "automation_approve_pending_review") {
        return new Promise<PendingReviewEvent>((resolve) => {
          deferred.resolve = (approved) => {
            queueByAutomation[args.automationId] = (queueByAutomation[args.automationId] ?? []).map((item) =>
              item.reviewId === args.reviewId ? approved : item,
            );
            resolve(approved);
          };
        });
      }
      if (cmd === "automation_reject_pending_review") {
        queueByAutomation[args.automationId] = (queueByAutomation[args.automationId] ?? []).filter(
          (item) => item.reviewId !== args.reviewId,
        );
        return true;
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "PR Triage" }]} onMutated={onMutated} />);

    expect(await screen.findByText("PR #108")).toBeTruthy();
    expect(screen.getByText("PR #109")).toBeTruthy();

    // Explicit Approve & Run on PR #108 strictly passes expectedVersion: "sha-108-v1".
    fireEvent.click(screen.getByRole("button", { name: /Approve and run PR #108/i }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("automation_approve_pending_review", {
        automationId: "auto-1",
        reviewId: "pr:108",
        expectedVersion: "sha-108-v1",
      });
    });

    // In-flight loading state shown while waiting on backend.
    expect(screen.getByRole("button", { name: /Approve and run PR #108/i }).textContent).toContain("Approving…");

    deferred.resolve?.(makeReview({ reviewId: "pr:108", version: "sha-108-v1", approved: true }));

    await waitFor(() => {
      expect(screen.queryByText("PR #108")).toBeNull();
    });
    // PR #109 MUST remain queued (no accidental auto-approval).
    expect(screen.getByText("PR #109")).toBeTruthy();
    expect(onMutated).toHaveBeenCalledWith("auto-1");

    // Reject PR #109 -> queue empties and panel disappears completely.
    fireEvent.click(screen.getByRole("button", { name: /Reject PR #109/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("automation_reject_pending_review", {
        automationId: "auto-1",
        reviewId: "pr:109",
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("automation-pending-reviews-panel")).toBeNull();
    });
  });

  it("handles stale-version conflict by showing clear feedback and auto-refreshing the new version", async () => {
    let currentVersion = "sha-v1";
    let currentSubject = "PR #200: Original title";

    invokeMock.mockImplementation(async (cmd: string, args: Record<string, string>) => {
      if (cmd === "automation_list_pending_reviews") {
        return [makeReview({ reviewId: "pr:200", version: currentVersion, subject: currentSubject })];
      }
      if (cmd === "automation_approve_pending_review") {
        if (args.expectedVersion !== "sha-v2") {
          currentVersion = "sha-v2";
          currentSubject = "PR #200: Updated force-push title";
          throw new Error(
            "Pending review 'pr:200' version changed since inspection; refresh and re-approve.",
          );
        }
        return makeReview({ reviewId: "pr:200", version: "sha-v2", subject: currentSubject, approved: true });
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "PR Triage" }]} />);

    expect(await screen.findByText("PR #200: Original title")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Approve and run PR #200: Original title/i }));

    // Conflict alert shown + auto-refreshed to updated subject/version.
    const alert = await screen.findByTestId("pending-reviews-error");
    expect(alert.textContent).toMatch(/changed since it was loaded/i);
    expect(await screen.findByText("PR #200: Updated force-push title")).toBeTruthy();

    // Re-approving now sends the refreshed expectedVersion ("sha-v2").
    fireEvent.click(screen.getByRole("button", { name: /Approve and run PR #200: Updated force-push title/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("automation_approve_pending_review", {
        automationId: "auto-1",
        reviewId: "pr:200",
        expectedVersion: "sha-v2",
      });
    });
  });

  it("refreshes immediately when an automation_review_pending Tauri event arrives", async () => {
    let queued: PendingReviewEvent[] = [];

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "automation_list_pending_reviews") return [...queued];
      return [];
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "Webhook Triage" }]} />);

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalledWith("automation_review_pending", expect.any(Function));
    });
    expect(screen.queryByTestId("automation-pending-reviews-panel")).toBeNull();

    queued = [
      makeReview({
        reviewId: "webhook:77",
        subject: "External webhook payload #77",
        version: "wh-v1",
        assessment: {
          trust: "untrusted",
          gate: "reviewBeforeSend",
          requiresReview: true,
          provenance: {
            trust: "untrusted",
            sourceKind: "webhook",
            actor: null,
            origin: "https://hooks.example.test/deploy",
            tags: ["taint:untrusted", "origin:external_webhook"],
            reason: "External webhook payload is untrusted by default.",
          },
        },
      }),
    ];

    const payload: AutomationReviewPendingEvent = {
      automationId: "auto-1",
      reviewId: "webhook:77",
      subject: "External webhook payload #77",
      taint: queued[0]!.assessment,
    };
    capturedListeners.get("automation_review_pending")?.({ payload });

    expect(await screen.findByText("External webhook payload #77")).toBeTruthy();
    expect(screen.getByText("Webhook")).toBeTruthy();
    expect(screen.getByText("https://hooks.example.test/deploy")).toBeTruthy();
  });
});
