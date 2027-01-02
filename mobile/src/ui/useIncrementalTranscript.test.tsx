// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isStrictEventAppend, mergeAgentEvents, type AgentEvent } from "@terminalx/portable/events";
import { TranscriptReducer, type Transcript } from "@terminalx/portable/transcript";
import { richTurnRows } from "./transcript-rows";
import { useIncrementalTranscript } from "./useIncrementalTranscript";

const makeEvent = (seq: number, payload: AgentEvent["payload"]): AgentEvent => ({
  id: `e-${seq}`,
  sessionId: "s1",
  tabId: "t1",
  harness: "claude",
  seq,
  ts: "2026-11-01T00:00:00Z",
  payload,
});

describe("useIncrementalTranscript (P-13, P-45)", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("reuses committed Turn references when appending new events and rebuilds on prepend", async () => {
    let latest: Transcript | null = null;
    function Probe({ events, live, continuity }: { events: readonly AgentEvent[]; live: boolean; continuity: boolean }) {
      latest = useIncrementalTranscript(events, live, continuity);
      return null;
    }

    const turn1 = mergeAgentEvents([], [
      makeEvent(10, { type: "user_message", text: "First prompt", queued: false }),
      makeEvent(11, { type: "assistant_text", text: "First answer" }),
      makeEvent(12, { type: "turn_completed", status: "ok", authFailed: false }),
    ]);

    await act(async () => root.render(<Probe events={turn1} live={true} continuity={true} />));
    expect(latest!.turns).toHaveLength(1);
    const firstTurnRef = latest!.turns[0];

    const turn2 = mergeAgentEvents(turn1, [
      makeEvent(13, { type: "user_message", text: "Second prompt", queued: false }),
      makeEvent(14, { type: "assistant_text", text: "Streaming reply" }),
    ]);
    await act(async () => root.render(<Probe events={turn2} live={true} continuity={true} />));
    expect(latest!.turns).toHaveLength(2);
    // Committed turn 1 keeps the exact same object identity so memoized TurnCard/turnRows skip work.
    expect(latest!.turns[0]).toBe(firstTurnRef);

    // Prepending earlier history rebuilds cleanly in sequence order.
    const withEarlier = mergeAgentEvents(turn2, [
      makeEvent(1, { type: "user_message", text: "Earlier prompt", queued: false }),
      makeEvent(2, { type: "turn_completed", status: "ok", authFailed: false, finalText: "Earlier reply" }),
    ]);
    await act(async () => root.render(<Probe events={withEarlier} live={true} continuity={true} />));
    expect(latest!.turns).toHaveLength(3);
    expect(latest!.turns[0].prompt?.text).toBe("Earlier prompt");
    expect(latest!.turns[1].prompt?.text).toBe("First prompt");
    expect(latest!.turns[2].prompt?.text).toBe("Second prompt");
  });

  it("maintains 100% incremental reduction and richTurnRowsCache WeakMap hits across sliding-500 streaming ticks", async () => {
    let latest: Transcript | null = null;
    function Probe({ events, live, continuity }: { events: readonly AgentEvent[]; live: boolean; continuity: boolean }) {
      latest = useIncrementalTranscript(events, live, continuity);
      return null;
    }

    const turnEvent = (seq: number): AgentEvent => {
      const step = (seq - 1) % 4;
      const turnIdx = Math.floor((seq - 1) / 4);
      if (step === 0) return makeEvent(seq, { type: "user_message", text: `Prompt ${turnIdx}`, queued: false });
      if (step === 1) return makeEvent(seq, { type: "reasoning", text: `Thinking ${turnIdx}` });
      if (step === 2) return makeEvent(seq, { type: "assistant_text", text: `Reply ${turnIdx}` });
      return makeEvent(seq, { type: "turn_completed", status: "ok", finalText: `Reply ${turnIdx}`, authFailed: false });
    };

    // Start with 2,500 events (simulating Load Earlier history).
    let events = mergeAgentEvents([], Array.from({ length: 2500 }, (_, i) => turnEvent(i + 1)));
    await act(async () => root.render(<Probe events={events} live={true} continuity={true} />));
    const initialTurns = latest!.turns;
    expect(initialTurns.length).toBeGreaterThan(500);
    const cachedRowsByTurnKey = new Map(initialTurns.map((t) => [t.key, richTurnRows(t)]));

    const pushSpy = vi.spyOn(TranscriptReducer.prototype, "push");
    try {
      // Stream 20 ticks using watchTranscript's sliding 500-event window merged into ChatPane's history.
      for (let tick = 1; tick <= 20; tick++) {
        const incoming = events.slice(-499).concat([turnEvent(2500 + tick)]);
        const next = mergeAgentEvents(events, incoming);
        expect(isStrictEventAppend(events, next)).toBe(true);
        events = next;
        await act(async () => root.render(<Probe events={events} live={true} continuity={true} />));

        // Only the 1 newly appended event was pushed per tick (never a 2,500-event replay).
        expect(pushSpy).toHaveBeenCalledTimes(tick);

        // Every committed turn from the initial history keeps both its Turn reference and richTurnRows WeakMap entry.
        for (let i = 0; i < initialTurns.length; i++) {
          expect(latest!.turns[i]).toBe(initialTurns[i]);
          expect(richTurnRows(latest!.turns[i])).toBe(cachedRowsByTurnKey.get(initialTurns[i].key));
        }
      }
    } finally {
      pushSpy.mockRestore();
    }
  });

  it("preserves completed ToolCall and WorkItem references within a live turn while keeping earlier snapshots immutable", async () => {
    let latest: Transcript | null = null;
    function Probe({ events, live, continuity }: { events: readonly AgentEvent[]; live: boolean; continuity: boolean }) {
      latest = useIncrementalTranscript(events, live, continuity);
      return null;
    }

    let events = mergeAgentEvents([], [
      makeEvent(1, { type: "user_message", text: "Inspect repo", queued: false }),
      makeEvent(2, { type: "tool_call_started", callId: "c1", name: "Read", toolType: "file_read", input: { file_path: "a.ts" } }),
      makeEvent(3, { type: "tool_call_completed", callId: "c1", result: { text: "ok", isError: false } }),
      makeEvent(4, { type: "tool_call_started", callId: "c2", name: "Bash", toolType: "shell", input: { command: "ls" } }),
    ]);
    await act(async () => root.render(<Probe events={events} live={true} continuity={true} />));

    const firstSnap = latest!;
    const completedItemBefore = firstSnap.turns[0].work[0];
    const runningItemBefore = firstSnap.turns[0].work[1];
    expect(completedItemBefore.kind).toBe("tool");
    expect(runningItemBefore.kind).toBe("tool");
    expect(runningItemBefore.kind === "tool" && runningItemBefore.call.result).toBeUndefined();

    events = mergeAgentEvents(events, [
      makeEvent(5, { type: "tool_call_completed", callId: "c2", result: { text: "done", isError: false } }),
      makeEvent(6, { type: "tool_call_started", callId: "c3", name: "Edit", toolType: "file_edit", input: { file_path: "b.ts" } }),
    ]);
    await act(async () => root.render(<Probe events={events} live={true} continuity={true} />));

    // Completed tool item keeps its exact object identity; previously running snapshot item stays immutable.
    expect(latest!.turns[0].work[0]).toBe(completedItemBefore);
    expect(runningItemBefore.kind === "tool" && runningItemBefore.call.result).toBeUndefined();
    const updatedSecond = latest!.turns[0].work[1];
    expect(updatedSecond.kind === "tool" && updatedSecond.call.result?.text).toBe("done");
  });
});
