import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
vi.mock("@/lib/sessions", () => ({ getSessions: () => ({ sessions: [] }), patchTab: vi.fn(), refreshSessionRowSoon: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
import { applyEvent, dropTabLog, getTabLog } from "./agentEvents";

let seq = 0;
const say = (payload: Payload) => {
  seq += 1;
  const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  applyEvent({ seq, ts, id: `e${seq}`, sessionId: "cutoff", tabId: "tab", harness: "codex", payload } as AgentEvent);
};
const text = (messageId: string, words: string) => say({ type: "delta", delta: "text_delta", block: { messageId, index: 0 }, text: words });
const shown = () => getTabLog("cutoff", "tab").stream.map((block) => block.text);

afterEach(() => { dropTabLog("cutoff", "tab"); seq = 0; });

// Native Codex records every message as queued, so the message alone does not say that a new turn begins.
it("does not show a cut-off turn's unfinished answer under the message that goes on from it", () => {
  say({ type: "user_message", queued: true, text: "Count" });
  text("before", "One. Two.");
  say({ type: "recovery", kind: "disconnected" });
  expect(shown()).toEqual(["One. Two."]); // still there to read until the chat goes on
  say({ type: "user_message", queued: true, text: "Go on" });
  say({ type: "recovery", kind: null });
  text("after", "One.");
  expect(shown()).toEqual(["One."]);
});

it("keeps an answer that goes on growing after a cut-off was reported by mistake", () => {
  say({ type: "user_message", queued: true, text: "Count" });
  text("running", "One.");
  say({ type: "recovery", kind: "disconnected" });
  text("running", " Two.");
  say({ type: "recovery", kind: null });
  expect(shown()).toEqual(["One. Two."]);
});

it("keeps what streams when a message is added to a running turn or a warning is taken back", () => {
  say({ type: "user_message", queued: true, text: "Count" });
  text("running", "One.");
  say({ type: "user_message", queued: true, text: "In words, please" });
  say({ type: "recovery", kind: "timeout" });
  text("running", " Two.");
  say({ type: "recovery", kind: null });
  expect(shown()).toEqual(["One. Two."]);
});
