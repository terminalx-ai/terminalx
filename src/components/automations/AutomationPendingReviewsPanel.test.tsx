import type { ReactNode } from "react";
import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AutomationPendingReview,
  AutomationReviewPendingEvent,
  PendingReviewEvent,
} from "@/lib/automationReviews";

const { openExternalWebUrl } = vi.hoisted(() => ({ openExternalWebUrl: vi.fn(async () => undefined) }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/externalUrl", async (original) => ({ ...(await original<typeof import("@/lib/externalUrl")>()), openExternalWebUrl }));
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
      loadError={queue.loadError}
      busyByKey={queue.busyByKey}
      busyByAutomationId={queue.busyByAutomationId}
      updatedVersionKeys={queue.updatedVersionKeys}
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

  it("names a held ticket by its title, not by the engine's key, and opens it", () => {
    const review = makeReview({ reviewId: "ghissue:12", subject: "ghissue:12", payloadSummary: JSON.stringify({ issue: { identifier: "#12", title: "Add due dates to tasks", url: "https://github.com/acme/widgets/issues/12", author: { login: "octo-guest" } } }), assessment: { ...makeReview().assessment, provenance: { ...makeReview().assessment.provenance, actor: null } } });
    render(<AutomationPendingReviewsPanel items={[makeItem({ review })]} onApprove={vi.fn()} onReject={vi.fn()} />);
    const card = within(screen.getByTestId("pending-review-card"));
    expect(card.getByRole("heading").textContent).toBe("#12 Add due dates to tasks");
    expect(card.queryByText(/ghissue/)).toBeNull();
    expect(card.getByText("by octo-guest")).toBeTruthy();
    expect(card.getByRole("button", { name: "Approve and run #12 Add due dates to tasks" })).toBeTruthy();
    expect(screen.getByText(/nothing starts until you approve it/)).toBeTruthy();
    expect(screen.queryByText(/ReviewBeforeSend/)).toBeNull();
    fireEvent.click(card.getByRole("button", { name: "Open #12 Add due dates to tasks in the browser" }));
    expect(openExternalWebUrl).toHaveBeenCalledWith("https://github.com/acme/widgets/issues/12");
  });

  it("says before the approval that an agent keeps its tools, unless it can be held to its own", () => {
    const panel = (id: string, name: string) => (
      <AutomationPendingReviewsPanel items={[makeItem()]} agentOf={(automationId) => (automationId === "auto-1" ? { id, name } : null)} onApprove={vi.fn()} onReject={vi.fn()} />
    );
    const line = "OpenCode keeps all its tools and connections in this run.";
    const { rerender } = render(panel("opencode", "OpenCode"));
    expect(screen.getByText(line)).toBeTruthy();
    // Heard with the button itself, not only seen above it.
    const approve = screen.getByRole("button", { name: /^Approve and run/ });
    expect(document.getElementById(approve.getAttribute("aria-describedby")!)?.textContent).toBe(line);
    for (const [id, name] of [["claude", "Claude Code"], ["codex", "Codex"], ["gemini", "Gemini"], ["antigravity", "Antigravity"]]) {
      rerender(panel(id!, name!));
      expect(screen.queryByTestId("pending-review-keeps-tools")).toBeNull();
      expect(screen.getByRole("button", { name: /^Approve and run/ }).hasAttribute("aria-describedby")).toBe(false);
    }
  });

  it("says what waits, whose it is and why, and shows the sanitized payload on request", () => {
    const onSelectAutomation = vi.fn();
    render(
      <AutomationPendingReviewsPanel
        items={[makeItem()]}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onSelectAutomation={onSelectAutomation}
      />,
    );

    expect(screen.getByRole("region", { name: "Waiting for your approval" })).toBeTruthy();
    expect(screen.getByTestId("pending-reviews-count").textContent).toBe("1");

    const card = screen.getByTestId("pending-review-card");
    expect(within(card).getByText("PR Security Triage")).toBeTruthy();
    expect(within(card).getByText("PR #108: External webhook parser tweak")).toBeTruthy();
    expect(within(card).getByText("GitHub PR")).toBeTruthy();
    expect(within(card).getByText("by fork-author")).toBeTruthy();
    expect(within(card).getByText("acme/terminalx#108")).toBeTruthy();
    expect(within(card).getByText("Fork PR")).toBeTruthy();
    expect(within(card).getByText(/Fork pull request originates outside/)).toBeTruthy();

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
  });

  it("shows the first few of a long queue and the rest on request", () => {
    const items = Array.from({ length: 7 }, (_, index) => makeItem({ review: makeReview({ reviewId: `pr:${index}`, subject: `PR #${index}`, version: "v1" }) }));
    render(<AutomationPendingReviewsPanel items={items} onApprove={vi.fn()} onReject={vi.fn()} />);
    expect(screen.getByTestId("pending-reviews-count").textContent).toBe("7");
    expect(screen.getAllByTestId("pending-review-card")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    expect(screen.getAllByTestId("pending-review-card")).toHaveLength(7);
  });

  it("disables sibling reviews of the SAME automation while a decision is in flight, without disabling unrelated automations", () => {
    const first = makeItem({
      automationId: "auto-1",
      review: makeReview({ reviewId: "pr:1", version: "v1", subject: "PR #1", queuedAt: "2026-12-21T12:03:00Z" }),
    });
    const sameAutoSibling = makeItem({
      automationId: "auto-1",
      review: makeReview({ reviewId: "pr:2", version: "v1", subject: "PR #2", queuedAt: "2026-12-21T12:02:00Z" }),
    });
    const otherAuto = makeItem({
      automationId: "auto-2",
      automationName: "Issue Triage",
      review: makeReview({ reviewId: "issue:3", version: "v1", subject: "Issue #3", queuedAt: "2026-12-21T12:01:00Z" }),
    });

    render(
      <AutomationPendingReviewsPanel
        items={[first, sameAutoSibling, otherAuto]}
        busyByKey={{ "auto-1:pr:1:v1": "approving" }}
        busyByAutomationId={{ "auto-1": "approving" }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    const cards = screen.getAllByTestId("pending-review-card");
    expect(cards).toHaveLength(3);

    const firstApprove = within(cards[0]!).getByRole("button", { name: /Approve and run PR #1/i });
    const firstReject = within(cards[0]!).getByRole("button", { name: /Reject PR #1/i });
    expect((firstApprove as HTMLButtonElement).disabled).toBe(true);
    expect((firstReject as HTMLButtonElement).disabled).toBe(true);
    expect(firstApprove.getAttribute("aria-busy")).toBe("true");

    // Sibling pending review on the SAME automation MUST also be disabled while auto-1 mutates.
    const siblingApprove = within(cards[1]!).getByRole("button", { name: /Approve and run PR #2/i });
    const siblingReject = within(cards[1]!).getByRole("button", { name: /Reject PR #2/i });
    expect((siblingApprove as HTMLButtonElement).disabled).toBe(true);
    expect((siblingReject as HTMLButtonElement).disabled).toBe(true);

    // Unrelated automation remains enabled.
    const otherApprove = within(cards[2]!).getByRole("button", { name: /Approve and run Issue #3/i });
    expect((otherApprove as HTMLButtonElement).disabled).toBe(false);
  });

  it("renders actor named trusted_owner as Untrusted without misleading Trusted owner badge", () => {
    const spoofed = makeItem({
      review: makeReview({
        assessment: {
          trust: "untrusted",
          gate: "reviewBeforeSend",
          requiresReview: true,
          provenance: {
            trust: "untrusted",
            sourceKind: "github_pull_request",
            actor: "trusted_owner",
            origin: "acme/repo#55",
            tags: ["taint:untrusted", "origin:github_pull_request", "actor:external_or_unverified", "actor:trusted_owner"],
            reason: "External actor defaults to Untrusted.",
          },
        },
      }),
    });

    render(<AutomationPendingReviewsPanel items={[spoofed]} onApprove={vi.fn()} onReject={vi.fn()} />);

    const card = screen.getByTestId("pending-review-card");
    expect(within(card).getByText("Untrusted")).toBeTruthy();
    expect(within(card).getByText("Actor: trusted_owner")).toBeTruthy();
    expect(within(card).queryByText("Trusted owner")).toBeNull();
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
    expect(screen.getByRole("button", { name: /Approve and run PR #108/i }).getAttribute("aria-busy")).toBe("true");

    deferred.resolve?.(makeReview({ reviewId: "pr:108", version: "sha-108-v1", approved: true }));

    await waitFor(() => {
      expect(screen.queryByText("PR #108")).toBeNull();
    });
    // PR #109 MUST remain queued (no accidental auto-approval).
    expect(screen.getByText("PR #109")).toBeTruthy();
    expect(onMutated).toHaveBeenCalledWith("auto-1");

    // Reject PR #109 -> strictly forwards expectedVersion, queue empties and panel disappears completely.
    fireEvent.click(screen.getByRole("button", { name: /Reject PR #109/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("automation_reject_pending_review", {
        automationId: "auto-1",
        reviewId: "pr:109",
        expectedVersion: "sha-109-v1",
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

  it("remounts card and collapses payload inspection when a live refresh replaces an event version", async () => {
    let queued: PendingReviewEvent[] = [
      makeReview({
        reviewId: "pr:300",
        version: "sha-v1",
        subject: "PR #300: Safe initial commit",
        payloadSummary: JSON.stringify({ note: "v1-safe-body" }),
      }),
    ];

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "automation_list_pending_reviews") return [...queued];
      return [];
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "PR Triage" }]} />);

    expect(await screen.findByText("PR #300: Safe initial commit")).toBeTruthy();
    const cardV1 = screen.getByTestId("pending-review-card");
    expect(cardV1.getAttribute("data-review-version")).toBe("sha-v1");

    // Expand payload preview and focus the Approve button on v1.
    fireEvent.click(within(cardV1).getByTestId("pending-review-payload-toggle"));
    expect(screen.getByTestId("pending-review-payload-preview").textContent).toContain("v1-safe-body");
    const approveBtnV1 = within(cardV1).getByRole("button", { name: /Approve and run PR #300/i });
    approveBtnV1.focus();
    expect(document.activeElement).toBe(approveBtnV1);

    // Live replacement event arrives with same reviewId but newer version sha-v2.
    queued = [
      makeReview({
        reviewId: "pr:300",
        version: "sha-v2",
        subject: "PR #300: Force-pushed malicious commit",
        payloadSummary: JSON.stringify({ note: "v2-updated-body" }),
      }),
    ];
    capturedListeners.get("automation_review_pending")?.({
      payload: {
        automationId: "auto-1",
        reviewId: "pr:300",
        subject: "PR #300: Force-pushed malicious commit",
        taint: queued[0]!.assessment,
      },
    });

    expect(await screen.findByText("PR #300: Force-pushed malicious commit")).toBeTruthy();
    const cardV2 = screen.getByTestId("pending-review-card");
    expect(cardV2.getAttribute("data-review-version")).toBe("sha-v2");
    // Previous expansion MUST collapse, focus MUST reset, and Updated badge MUST appear.
    expect(screen.queryByTestId("pending-review-payload-preview")).toBeNull();
    expect(document.activeElement).not.toBe(approveBtnV1);
    expect(within(cardV2).getByTestId("pending-review-version-updated")).toBeTruthy();
  });

  it("handles reject returning false and reject version-mismatch errors explicitly with conflict feedback", async () => {
    let currentVersion = "sha-r1";
    let rejectMode: "version_conflict" | "returns_false" = "version_conflict";

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "automation_list_pending_reviews") {
        if (rejectMode === "returns_false" && currentVersion === "gone") return [];
        return [
          makeReview({
            reviewId: "pr:400",
            version: currentVersion,
            subject: `PR #400 (${currentVersion})`,
          }),
        ];
      }
      if (cmd === "automation_reject_pending_review") {
        if (rejectMode === "version_conflict") {
          currentVersion = "sha-r2";
          throw new Error(
            "Pending review 'pr:400' version changed since inspection; refresh and re-review before rejecting.",
          );
        }
        currentVersion = "gone";
        return false;
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "PR Triage" }]} />);
    expect(await screen.findByText("PR #400 (sha-r1)")).toBeTruthy();

    // 1. Version mismatch on reject -> conflict alert + refreshes to sha-r2.
    fireEvent.click(screen.getByRole("button", { name: /Reject PR #400 \(sha-r1\)/i }));
    const conflictAlert = await screen.findByTestId("pending-reviews-error");
    expect(conflictAlert.textContent).toMatch(/changed since it was loaded/i);
    expect(await screen.findByText("PR #400 (sha-r2)")).toBeTruthy();

    // 2. Backend returns false -> explicit conflict alert (NOT silently swallowed as success) and panel stays visible!
    rejectMode = "returns_false";
    fireEvent.click(screen.getByRole("button", { name: /Reject PR #400 \(sha-r2\)/i }));
    const missingAlert = await screen.findByTestId("pending-reviews-error");
    expect(missingAlert.textContent).toMatch(/no longer pending/i);
    expect(screen.getByTestId("automation-pending-reviews-panel")).toBeTruthy();
  });

  it("surfaces queue load failures with Retry instead of hiding the panel as an empty queue", async () => {
    let shouldFail = true;

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "automation_list_pending_reviews") {
        if (shouldFail) throw new Error("source store unreadable");
        return [makeReview({ reviewId: "pr:500", subject: "PR #500 recovered" })];
      }
      return [];
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "PR Triage" }]} />);

    // Panel MUST remain visible with explicit failure alert + Retry button.
    const loadErrorBanner = await screen.findByTestId("pending-reviews-load-error");
    expect(loadErrorBanner.textContent).toContain("PR Triage");
    expect(loadErrorBanner.textContent).toContain("source store unreadable");

    // Clicking Retry recovers the queue and clears the load error.
    shouldFail = false;
    fireEvent.click(within(loadErrorBanner).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("PR #500 recovered")).toBeTruthy();
    expect(screen.queryByTestId("pending-reviews-load-error")).toBeNull();
  });

  it("clears the manual refresh spinner when a background refresh supersedes it", async () => {
    const pendingResolvers: Array<(value: PendingReviewEvent[]) => void> = [];
    let callCount = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "automation_list_pending_reviews") {
        callCount += 1;
        if (callCount === 1) {
          return [makeReview({ reviewId: "pr:600", subject: "PR #600" })];
        }
        return new Promise<PendingReviewEvent[]>((resolve) => {
          pendingResolvers.push(resolve);
        });
      }
      return [];
    });

    render(<HookHarness automations={[{ id: "auto-1", name: "PR Triage" }]} />);
    expect(await screen.findByText("PR #600")).toBeTruthy();

    const refreshButton = screen.getByRole("button", { name: "Refresh pending reviews" }) as HTMLButtonElement;
    expect(refreshButton.disabled).toBe(false);

    // 1. User starts a manual refresh (callCount = 2 -> spinner turns ON).
    fireEvent.click(refreshButton);
    await waitFor(() => expect(refreshButton.disabled).toBe(true));

    // 2. While manual refresh is in flight, a background automation_review_pending event arrives (callCount = 3).
    capturedListeners.get("automation_review_pending")?.({
      payload: {
        automationId: "auto-1",
        reviewId: "pr:600",
        subject: "PR #600",
        taint: makeReview().assessment,
      },
    });
    await waitFor(() => expect(pendingResolvers.length).toBe(2));

    // 3. Earlier manual request resolves first, then superseding background request resolves.
    pendingResolvers[0]!([makeReview({ reviewId: "pr:600", subject: "PR #600" })]);
    pendingResolvers[1]!([makeReview({ reviewId: "pr:600", subject: "PR #600" })]);

    // Spinner MUST clear cleanly (never stuck disabled!).
    await waitFor(() => expect(refreshButton.disabled).toBe(false));
  });
});
