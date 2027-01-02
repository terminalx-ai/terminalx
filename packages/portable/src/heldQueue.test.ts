import { describe, expect, it } from "vitest";
import type { AgentEvent, HeldQueue, Payload } from "./events";
import {
  EMPTY_HELD_QUEUE,
  enqueueHeldIdempotent,
  heldQueueFrom,
  limitTime,
  limitWaitText,
  markHeldDeliveryUncertain,
  reconcileHeldAfterCrash,
  resolveUncertainHeld,
  resumeHeldWithToken,
  UNCERTAIN_DELIVERY_MESSAGE,
} from "./heldQueue";

const event = (payload: Payload, seq = 1, promptRequestId?: string): AgentEvent => ({
  id: `e${seq}`,
  sessionId: "s",
  tabId: "t",
  harness: "claude",
  seq,
  ts: "2026-12-03T00:00:00Z",
  promptRequestId,
  payload,
});

describe("idempotent heldQueue with resume_token and uncertain delivery state", () => {
  it("deduplicates retried enqueues carrying the same clientCommandId or id", () => {
    const first = enqueueHeldIdempotent(EMPTY_HELD_QUEUE, {
      id: "h1",
      clientCommandId: "cmd-uuid-1",
      text: "Run tests",
      images: [],
    });
    expect(first.deduplicated).toBe(false);
    expect(first.queue.items).toHaveLength(1);
    expect(first.queue.items[0].deliveryState).toBe("queued");

    const dupByCommandId = enqueueHeldIdempotent(first.queue, {
      id: "h2-retry",
      clientCommandId: "cmd-uuid-1",
      text: "Run tests",
      images: [],
    });
    expect(dupByCommandId.deduplicated).toBe(true);
    expect(dupByCommandId.queue.items).toHaveLength(1);

    const distinct = enqueueHeldIdempotent(first.queue, {
      id: "h2",
      clientCommandId: "cmd-uuid-2",
      text: "Check lint",
      images: [],
    });
    expect(distinct.deduplicated).toBe(false);
    expect(distinct.queue.items.map((i) => i.id)).toEqual(["h1", "h2"]);
  });

  it("marks an interrupted in-flight delivery as uncertain on crash and blocks auto-resume", () => {
    const sending: HeldQueue = {
      items: [
        { id: "h1", clientCommandId: "cmd-1", text: "Deploy", images: [], deliveryState: "sending" },
        { id: "h2", clientCommandId: "cmd-2", text: "Notify", images: [], deliveryState: "queued" },
      ],
      paused: false,
      sending: "h1",
      next: "h1",
      error: null,
    };

    const recovered = reconcileHeldAfterCrash(sending, "tok-crash-1");
    expect(recovered.paused).toBe(true);
    expect(recovered.sending).toBeNull();
    expect(recovered.next).toBeNull();
    expect(recovered.uncertain).toBe("h1");
    expect(recovered.resumeToken).toBe("tok-crash-1");
    expect(recovered.error).toBe(UNCERTAIN_DELIVERY_MESSAGE);
    expect(recovered.items[0].deliveryState).toBe("uncertain");

    // Cannot resume while uncertain item is unresolved.
    expect(resumeHeldWithToken(recovered, "tok-crash-1")).toEqual({
      ok: false,
      reason: "uncertain_delivery",
    });

    // Discarding the uncertain item (agent already received it) prevents double-send.
    const discarded = resolveUncertainHeld(recovered, "h1", "discard", "tok-after-discard");
    expect(discarded.uncertain).toBeNull();
    expect(discarded.items.map((i) => i.id)).toEqual(["h2"]);

    // Wrong resume token is rejected idempotently.
    expect(resumeHeldWithToken(discarded, "tok-crash-1")).toEqual({
      ok: false,
      reason: "token_mismatch",
    });

    // Matching resume token unpauses cleanly.
    const resumed = resumeHeldWithToken(discarded, "tok-after-discard");
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.queue.paused).toBe(false);
      expect(resumed.queue.resumeToken).toBeNull();
    }
  });

  it("allows explicit retry resolution of an uncertain item", () => {
    const base: HeldQueue = {
      items: [{ id: "h1", text: "Build", images: [] }],
      paused: false,
      sending: "h1",
      next: null,
      error: null,
    };
    const uncertain = markHeldDeliveryUncertain(base, "h1", "tok-1");
    const retried = resolveUncertainHeld(uncertain, "h1", "retry", "tok-2");
    expect(retried.uncertain).toBeNull();
    expect(retried.items[0].deliveryState).toBe("queued");

    const resumed = resumeHeldWithToken(retried, "tok-2");
    expect(resumed.ok).toBe(true);
  });

  it("resolves an uncertain delivery automatically when a matching user_message arrives via promptRequestId", () => {
    const uncertain = markHeldDeliveryUncertain(
      {
        items: [
          { id: "h1", clientCommandId: "cmd-99", text: "Ship it", images: [] },
          { id: "h2", clientCommandId: "cmd-100", text: "Follow up", images: [] },
        ],
        paused: false,
        sending: "h1",
        next: null,
        error: null,
      },
      "h1",
      "tok-99",
    );

    const rebuilt = heldQueueFrom([
      event({ type: "held_queue", queue: uncertain }, 1),
      event({ type: "user_message", text: "Ship it (normalized)", queued: false }, 2, "cmd-99"),
    ]);

    expect(rebuilt.items.map((i) => i.id)).toEqual(["h2"]);
    expect(rebuilt.uncertain).toBeNull();
    expect(rebuilt.error).toBeNull();
  });

  it("uses the latest authoritative held_queue event while respecting snapshot seq cutoffs and subagent filtering", () => {
    const first: HeldQueue = {
      items: [{ id: "h1", text: "First", images: [] }],
      paused: false,
      sending: "h1",
      next: null,
      error: null,
    };
    const second: HeldQueue = {
      items: [{ id: "h2", text: "Second", images: [] }],
      paused: true,
      sending: null,
      next: null,
      error: null,
    };
    // Subagent held_queue after second is ignored; second wins over first.
    const result = heldQueueFrom([
      event({ type: "held_queue", queue: first }, 1),
      event({ type: "held_queue", queue: second }, 2),
      { ...event({ type: "held_queue", queue: EMPTY_HELD_QUEUE }, 3), subagent: { id: "child" } },
    ]);
    expect(result).toEqual(second);

    // Snapshot cutoff ignores earlier held_queue events and still clears a claimed item via later user_message.
    const withSnapshot = heldQueueFrom(
      [
        event({ type: "held_queue", queue: second }, 2),
        event({ type: "user_message", text: "First", queued: false }, 6),
      ],
      { seq: 5, held: first },
    );
    expect(withSnapshot.items).toEqual([]);
    expect(withSnapshot.sending).toBeNull();
  });
});

describe("a queue at the plan's limit", () => {
  const now = new Date(2026, 9, 12, 23, 41).getTime();
  const at = (day: number) => ({ waitsForLimit: { until: new Date(2026, 9, day, 2, 10).getTime() } });

  it("writes the time as the place does", () => {
    expect(limitTime(at(13).waitsForLimit.until, now, "en-US").replace(/\s/g, " ")).toBe("2:10 AM");
    expect(limitTime(at(13).waitsForLimit.until, now, "en-GB")).toBe("02:10");
  });

  it("names the time it goes out, and the day when that is not the next one", () => {
    expect(limitWaitText(at(13), now, "en-GB")).toBe("Goes out at 02:10, when the limit resets");
    expect(limitWaitText(at(16), now, "en-GB")).toMatch(/^Goes out at Fri,? 02:10, when the limit resets$/);
    expect(limitWaitText(at(16), now, "en-GB", true)).toBe("Goes out after the limit resets");
  });

  it("promises no time it does not know, and says nothing without a limit", () => {
    expect(limitWaitText({ waitsForLimit: {} }, now)).toBe("Paused by the usage limit. When it resets is not known.");
    // The reset stands right above it, so it is known: only this queue does not go on by itself.
    expect(limitWaitText({ waitsForLimit: {} }, now, undefined, true)).toBe("Paused by the usage limit.");
    expect(limitWaitText(EMPTY_HELD_QUEUE, now)).toBeNull();
  });
});
