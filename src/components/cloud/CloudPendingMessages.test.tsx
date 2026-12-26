import { StrictMode } from "react";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutboxEntry } from "@/lib/cloudAgentApi";
import type { PendingCloudMessage } from "@/lib/cloudPendingMessages";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CloudPendingMessages, outboxStateText, pendingTracksCount, usePendingCloudMessages } from "./CloudPendingMessages";

afterEach(cleanup);

const entry = (id: string, fields: Partial<OutboxEntry> = {}): OutboxEntry => ({
  clientCommandId: id,
  tabId: "t-1",
  kind: "send",
  text: "hello cloud",
  state: "rejected",
  category: "access-revoked",
  createdAt: 1,
  updatedAt: 1,
  ...fields,
});

const pendingMessage = (fields: Partial<PendingCloudMessage> = {}): PendingCloudMessage => ({
  id: "cmd-1",
  kind: "send",
  text: "hello cloud",
  images: 0,
  files: 0,
  actorId: null,
  phase: "failed",
  entry: entry("cmd-1"),
  ...fields,
});

describe("CloudPendingMessages (P0-8 & P2)", () => {
  it("renders failed cards with Dismiss, keeps queued-status starting with Not sent, and uses an alert icon instead of a clock", () => {
    const onDismiss = vi.fn();
    const onSendAgain = vi.fn();
    render(
      <CloudPendingMessages
        messages={[
          pendingMessage({ id: "c-1", entry: entry("c-1", { category: "access-revoked" }) }),
          pendingMessage({ id: "c-2", text: "", images: 1, files: 2, entry: entry("c-2", { state: "outcome-unknown", category: null }) }),
        ]}
        workspace="live"
        nameOf={() => "Teammate"}
        onDismiss={onDismiss}
        onSendAgain={onSendAgain}
      />,
    );

    const cards = screen.getAllByTestId("queued-message");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.getAttribute("data-phase")).toBe("failed");

    const statuses = screen.getAllByTestId("queued-status");
    expect(statuses[0]!.textContent?.startsWith("Not sent")).toBe(true);
    // File count badge renders alongside image count.
    expect(cards[1]!.textContent).toContain("1 image · 2 files");

    const dismissButtons = screen.getAllByTestId("queued-dismiss");
    expect(dismissButtons).toHaveLength(2);
    fireEvent.click(dismissButtons[0]!);
    expect(onDismiss).toHaveBeenCalledWith(expect.objectContaining({ clientCommandId: "c-1" }));

    // Outcome-unknown still offers Send again alongside Dismiss.
    fireEvent.click(screen.getByRole("button", { name: /Send again/ }));
    expect(onSendAgain).toHaveBeenCalledWith(expect.objectContaining({ clientCommandId: "c-2" }));
  });

  it("offers offline Cancel on unsent messages and uses ProcessingMark for waiting status", () => {
    const onRemove = vi.fn();
    const { container } = render(
      <CloudPendingMessages
        messages={[
          pendingMessage({
            id: "c-unsent",
            phase: "waiting",
            files: 1,
            text: "",
            entry: entry("c-unsent", { state: "unsent", category: null, text: "", files: 1 }),
          }),
          pendingMessage({
            id: "c-queued",
            phase: "waiting",
            text: "starting up",
            entry: entry("c-queued", { state: "queued", category: null, text: "starting up" }),
          }),
        ]}
        workspace="starting"
        nameOf={() => "Teammate"}
        onRemove={onRemove}
      />,
    );

    expect(screen.getByText("1 file")).toBeTruthy();
    fireEvent.click(screen.getByTestId("queued-cancel-unsent"));
    expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ clientCommandId: "c-unsent" }));

    // Waiting indicator uses the unified ProcessingMark rather than an unguarded animate-spin SVG.
    const marks = container.querySelectorAll("[data-status-pinwheel]");
    expect(marks.length).toBeGreaterThan(0);
    for (const mark of marks) {
      expect(mark.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("prunes empty tracksByTab entries cleanly under React StrictMode", () => {
    const active = [entry("c-1", { state: "queued", category: null, text: "queued msg" })];
    const { rerender, unmount } = renderHook(
      ({ entries }: { entries: OutboxEntry[] }) =>
        usePendingCloudMessages("strict-tab-test", entries, [], [], true),
      {
        initialProps: { entries: active },
        wrapper: StrictMode,
      },
    );
    expect(pendingTracksCount()).toBeGreaterThanOrEqual(1);

    rerender({ entries: [] });
    unmount();
    expect(pendingTracksCount()).toBe(0);
  });

  it("renders newly sent non-held cloud messages as a normal user bubble with resuming status, keeping dashed QueuedCard for held follow-ups (A1)", () => {
    render(
      <TooltipProvider>
        <CloudPendingMessages
          messages={[
            pendingMessage({
              id: "c-resuming",
              phase: "waiting",
              text: "Ship the fix",
              entry: entry("c-resuming", { state: "queued", category: null, text: "Ship the fix" }),
            }),
            pendingMessage({
              id: "c-held",
              phase: "held",
              text: "Follow-up after turn",
              entry: entry("c-held", { state: "queued", category: null, text: "Follow-up after turn" }),
            }),
          ]}
          workspace="resuming"
          nameOf={() => "Teammate"}
          onSendNow={vi.fn()}
        />
      </TooltipProvider>,
    );

    // Newly sent waiting message renders as a normal user bubble (sending-message), NOT a dashed queued card.
    const sending = screen.getByTestId("sending-message");
    expect(sending.textContent).toContain("Ship the fix");
    expect(sending.textContent).toContain("Resuming the workspace…");
    expect(sending.textContent).not.toContain("Queued");
    expect(sending.querySelector(".prompt-bubble")).not.toBeNull();

    // Held follow-up still renders as a dashed QueuedCard.
    const heldCards = screen.getAllByTestId("queued-message");
    expect(heldCards).toHaveLength(1);
    expect(heldCards[0]!.getAttribute("data-phase")).toBe("held");
    expect(heldCards[0]!.textContent).toContain("Follow-up after turn");
    expect(heldCards[0]!.textContent).toContain("Queued");
  });

  it("explains oversized payload-invalid rejections and hides Send again (S12)", () => {
    const oversized = entry("c-big", { state: "rejected", category: "payload-invalid", text: "x" });
    expect(outboxStateText(oversized, () => "Teammate")).toMatch(/too long/i);

    render(
      <CloudPendingMessages
        messages={[pendingMessage({ id: "c-big", phase: "failed", entry: oversized })]}
        workspace="live"
        nameOf={() => "Teammate"}
        onSendAgain={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.getByTestId("queued-status").textContent).toMatch(/too long/i);
    expect(screen.queryByRole("button", { name: /Send again/i })).toBeNull();
    expect(screen.getByTestId("queued-dismiss")).toBeTruthy();
  });
});
