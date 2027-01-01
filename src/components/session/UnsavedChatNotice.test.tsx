import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import { noteUnsaved, UNSAVED_HOLDS_MS } from "@/lib/unsavedChats";
import { UnsavedChatNotice } from "./UnsavedChatNotice";

const said = (state: { waiting: boolean; full?: boolean; cut?: boolean }, tabId = "t"): AgentEvent => ({
  id: crypto.randomUUID(), sessionId: "s", tabId, harness: "claude", seq: 1, ts: "2026-12-31T00:00:00Z",
  payload: { type: "delta", delta: "unsaved", full: false, cut: false, ...state },
});
const say = (...args: Parameters<typeof said>) => act(() => void noteUnsaved(said(...args)));
const notice = () => screen.queryByTestId("chat-unsaved")?.textContent ?? null;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  say({ waiting: false });
  cleanup();
  vi.useRealTimers();
});

it("says that a chat can't be saved, and why, until it is", () => {
  render(<UnsavedChatNotice sessionId="s" tabId="t" />);
  expect(notice()).toBeNull();
  say({ waiting: true, full: true });
  expect(notice()).toBe("This chat can't be saved right now.Free some disk space and keep TerminalX open. What is missing is saved as soon as there is room.");
  say({ waiting: true });
  expect(notice()).toBe("This chat can't be saved right now.TerminalX keeps trying. Keep it open until this message is gone.");
  say({ waiting: true, full: true, cut: true });
  expect(notice()).toContain("as soon as there is room. Some of it can no longer be kept.");
  say({ waiting: false }, "another");
  expect(notice()).not.toBeNull();
  say({ waiting: false });
  expect(notice()).toBeNull();
});

it("holds while the runtime says it again, and goes when the runtime is silent", () => {
  render(<UnsavedChatNotice sessionId="s" tabId="t" />);
  say({ waiting: true });
  act(() => void vi.advanceTimersByTime(UNSAVED_HOLDS_MS - 1));
  say({ waiting: true });
  act(() => void vi.advanceTimersByTime(UNSAVED_HOLDS_MS - 1));
  expect(notice()).not.toBeNull();
  act(() => void vi.advanceTimersByTime(1));
  expect(notice()).toBeNull();
});
