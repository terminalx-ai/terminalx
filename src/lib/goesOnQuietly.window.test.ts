import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, Payload } from "@/types/events";
import type { SessionEntry } from "@/types/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []), convertFileSrc: (path: string) => path, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { applyEvent, setTabStatus } from "./agentEvents";
import { dismissNotice, useNotices } from "./notify";
import { patchTab, upsertSession } from "./sessions";

/** From what the runtime tells the window to the card in its corner, for a chat that is not on the screen. */
let seq = 0;
const session = (id: string) => ({ id, projectPath: "/repo", cwd: "/repo", title: "Work", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
  tabs: [{ id: `${id}-t`, harness: "claude", model: "", permissionMode: "default", status: "in_progress", created: "", modified: "" }] }) as SessionEntry;
const cards = () => { const { result, unmount } = renderHook(() => useNotices()); const seen = result.current.map((notice) => notice.title); unmount(); return seen; };
const tells = (id: string, payload: Payload) => applyEvent({ id: `e${++seq}`, seq, sessionId: id, tabId: `${id}-t`, harness: "claude", ts: new Date().toISOString(), payload } as AgentEvent);
let id = "";

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  window.dispatchEvent(new Event("focus"));
  vi.useFakeTimers();
  id = `s${++seq}`;
  upsertSession(session(id));
  tells(id, { type: "user_message", text: "Mend it", queued: false } as Payload);
});
afterEach(() => {
  const { result } = renderHook(() => useNotices());
  for (const notice of result.current) dismissNotice(notice.id);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const cutOff = () => {
  tells(id, { type: "turn_completed", status: "error", detail: "API Error: Connection error." } as Payload);
  tells(id, { type: "recovery", kind: "disconnected" } as Payload);
};

describe("the card for a chat that waits", () => {
  it("comes at once for a question", () => {
    tells(id, { type: "questions_asked", requestId: "q", toolUseId: "u", questions: [] } as Payload);
    setTabStatus(id, `${id}-t`, "waiting");
    expect(cards()).toHaveLength(1);
  });

  it("comes at once for what asking again does not mend", () => {
    tells(id, { type: "recovery", kind: "signed_out" } as Payload);
    expect(cards()).toHaveLength(1);
  });

  it("does not come for a turn that was cut off and goes on by itself", async () => {
    cutOff();
    patchTab(id, `${id}-t`, { goesOnAt: Date.now() + 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    setTabStatus(id, `${id}-t`, "in_progress");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cards()).toEqual([]);
  });

  it("says that a turn failed, and not that the chat needs an answer", async () => {
    // It ends as completed, as a structured chat does.
    tells(id, { type: "turn_completed", status: "error", finalText: "boom" } as Payload);
    setTabStatus(id, `${id}-t`, "completed", true);
    expect(cards()).toEqual(["TerminalX — Agent hit a problem"]);
  });

  it("says it too where the failed chat waits and its tab says so a moment later", async () => {
    tells(id, { type: "recovery", kind: "failed" } as Payload);
    expect(cards()).toEqual([]);
    patchTab(id, `${id}-t`, { turnFailed: true });
    await vi.advanceTimersByTimeAsync(3_100);
    expect(cards()).toEqual(["TerminalX — Agent hit a problem"]);
  });

  it("leaves a turn that ended well to the row and its sound", () => {
    setTabStatus(id, `${id}-t`, "completed");
    expect(cards()).toEqual([]);
  });

  it("comes a moment later for one that does not go on, and when it gave up", async () => {
    cutOff();
    expect(cards()).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(cards()).toHaveLength(1);
  });
});
