import { expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import { changeRange } from "./changes";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
it("uses the pinned pair for queued and autonomous turns instead of a preceding prompt baseline", () => {
  const payloads: Payload[] = [
    { type: "user_message", text: "First", baseline: "old-base", queued: false },
    { type: "turn_completed", status: "ok", head: "old-end", authFailed: false },
    { type: "turn_started", startedBy: "Scheduled task" },
    { type: "turn_checkpoint", seq: 3, base: "auto-base", head: "auto-end" },
    { type: "turn_completed", status: "ok", head: "auto-end", authFailed: false },
  ];
  const events = payloads.map((payload, seq) => ({ id: `e${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "", payload })) as AgentEvent[];
  expect(changeRange(events)).toEqual({ base: "auto-base", head: "auto-end" });
});

it("handles fallbackBase, queued prompts, and out-of-order completion seqs identically when scanning backwards", () => {
  const mk = (seq: number, payload: Payload): AgentEvent => ({
    id: `c-${seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "", payload,
  });
  expect(changeRange([], "fallback")).toEqual({ base: "fallback", head: null });
  expect(changeRange([], null)).toBeNull();

  // Queued user_message does not reset base; out-of-order turn_completed with seq <= baseSeq is ignored
  // while an earlier valid completion with seq > baseSeq still sets head.
  const events: AgentEvent[] = [
    mk(10, { type: "user_message", text: "Start", baseline: "base-10", queued: false }),
    mk(11, { type: "user_message", text: "Queued", baseline: "queued-base", queued: true }),
    mk(12, { type: "turn_completed", status: "ok", head: "head-12", authFailed: false }),
    mk(5, { type: "turn_completed", status: "ok", head: "stale-head", authFailed: false }),
  ];
  expect(changeRange(events)).toEqual({ base: "base-10", head: "head-12" });

  // Checkpoint with stale trailing completion keeps the checkpoint's own head.
  expect(changeRange([
    mk(20, { type: "turn_checkpoint", seq: 20, base: "cp-base", head: "cp-head" }),
    mk(15, { type: "turn_completed", status: "ok", head: "older-head", authFailed: false }),
  ])).toEqual({ base: "cp-base", head: "cp-head" });
});
