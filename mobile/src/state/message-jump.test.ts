import { afterEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "@terminalx/portable/transcript";
import type { ConversationItem } from "@mobile/ui/conversation-items";
import {
  clearAllMessageJumps,
  consumeMessageJump,
  findRowKeyForEventSeq,
  peekMessageJump,
  requestMessageJump,
  subscribeMessageJump,
} from "./message-jump";

afterEach(() => {
  clearAllMessageJumps();
});

describe("message-jump store", () => {
  it("stores, peeks, and consumes pending jump targets keyed by sessionId", () => {
    const first = requestMessageJump({
      sessionId: "sess-1",
      tabId: "tab-a",
      seq: 42,
      label: "demo.mp4",
    });
    const other = requestMessageJump({
      sessionId: "sess-2",
      seq: 7,
    });

    expect(first.nonce).toBeGreaterThan(0);
    expect(other.nonce).toBeGreaterThan(first.nonce);
    expect(peekMessageJump("sess-1")).toEqual(first);
    expect(peekMessageJump("sess-2")).toEqual(other);
    expect(peekMessageJump("sess-missing")).toBeNull();

    const consumed = consumeMessageJump("sess-1");
    expect(consumed).toEqual(first);
    expect(peekMessageJump("sess-1")).toBeNull();
    expect(peekMessageJump("sess-2")).toEqual(other);
  });

  it("increments nonce when superseding a jump and protects newer requests via expectedNonce", () => {
    const oldJump = requestMessageJump({ sessionId: "sess-1", tabId: "tab-1", seq: 10 });
    const newJump = requestMessageJump({ sessionId: "sess-1", tabId: "tab-2", seq: 25 });

    expect(newJump.nonce).toBeGreaterThan(oldJump.nonce);
    expect(peekMessageJump("sess-1")).toEqual(newJump);

    // Attempting to consume with the stale nonce leaves the newer target intact.
    expect(consumeMessageJump("sess-1", oldJump.nonce)).toBeNull();
    expect(peekMessageJump("sess-1")).toEqual(newJump);

    // Matching nonce consumes cleanly.
    expect(consumeMessageJump("sess-1", newJump.nonce)).toEqual(newJump);
    expect(peekMessageJump("sess-1")).toBeNull();
  });

  it("notifies subscribers on request and consumption and stops after unsubscribe", () => {
    const listener = vi.fn();
    const unsub = subscribeMessageJump(listener);

    requestMessageJump({ sessionId: "sess-1", seq: 12 });
    expect(listener).toHaveBeenCalledTimes(1);

    consumeMessageJump("sess-1");
    expect(listener).toHaveBeenCalledTimes(2);

    // Consuming an empty session does not spuriously notify.
    consumeMessageJump("sess-1");
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
    requestMessageJump({ sessionId: "sess-1", seq: 99 });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("locates exact prompt, assistant markdown, media, and owning-turn rows for a target seq", () => {
    const turns: Turn[] = [
      {
        key: "t10",
        seq: 10,
        ts: "2026-12-27T10:00:00Z",
        prompt: { text: "Check screenshots", ts: "2026-12-27T10:00:00Z", seq: 10 },
        work: [
          { kind: "text", text: "Recorded video evidence", key: "a14", seq: 14 },
          { kind: "media", paths: ["out/demo.mp4"], key: "vcall1", seq: 15 },
        ],
        toolCount: 1,
        editedFiles: 0,
        live: false,
      },
    ];
    const items: ConversationItem[] = [
      {
        key: "prompt:10:0",
        kind: "turn",
        row: { key: "prompt:10:0", kind: "prompt", text: "Check screenshots", startsTurn: true },
      },
      {
        key: "a14:0",
        kind: "turn",
        row: {
          key: "a14:0",
          kind: "markdown",
          token: { type: "paragraph", raw: "Recorded video evidence", text: "Recorded video evidence" },
          startsTurn: false,
        },
      },
      {
        key: "vcall1",
        kind: "turn",
        row: {
          key: "vcall1",
          kind: "work",
          item: { kind: "media", paths: ["out/demo.mp4"], key: "vcall1", seq: 15 },
          startsTurn: false,
        },
      },
    ];

    expect(findRowKeyForEventSeq(items, turns, 10)).toBe("prompt:10:0");
    expect(findRowKeyForEventSeq(items, turns, 14)).toBe("a14:0");
    expect(findRowKeyForEventSeq(items, turns, 15)).toBe("vcall1");
    // Unmatched intermediate seq in the turn falls back cleanly to the turn's reply row.
    expect(findRowKeyForEventSeq(items, turns, 13)).toBe("a14:0");
  });
});
