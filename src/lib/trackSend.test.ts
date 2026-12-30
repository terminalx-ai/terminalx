import { beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
const heard = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { heard.set(name, handler); return () => {}; }) }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));

import { applyEvent, getTabLog, setTabStatus, subscribeAgentEvents } from "@/lib/agentEvents";
import { getSessions, upsertSession } from "@/lib/sessions";
import { trackSend } from "@/lib/trackSend";
import type { SessionEntry } from "@/types/session";

let id: string, tabId: string;
const event = (seq: number, payload: AgentEvent["payload"]): AgentEvent => ({ id: `${id}-${seq}`, sessionId: id, tabId, harness: "claude", seq, ts: "2026-11-09T09:00:00Z", payload });
const prompt = (seq = 1) => event(seq, { type: "user_message", text: "Run the tests", queued: false });
const status = () => getSessions().sessions.find((s) => s.id === id)!.tabs[0].status;

beforeEach(() => {
  id = `send-${Math.random().toString(36).slice(2)}`;
  tabId = `${id}-tab`;
  const session: SessionEntry = { id, projectPath: "/workspace", cwd: "/workspace", title: "Send", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: tabId, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "" }] };
  upsertSession(session);
});

it("shows the answer's message and the tab as working when the answer comes first", () => {
  const settle = trackSend(id, tabId);
  settle({ queued: false, events: [prompt()] });
  expect(status()).toBe("in_progress");
  expect(getTabLog(id, tabId).events.map((e) => e.seq)).toEqual([1]);
  setTabStatus(id, tabId, "waiting");
  expect(status()).toBe("waiting");
});

it.each(["waiting", "idle", "completed"] as const)("leaves a tab %s that was reported so before the answer", (reported) => {
  const settle = trackSend(id, tabId);
  setTabStatus(id, tabId, "in_progress");
  applyEvent(prompt());
  setTabStatus(id, tabId, reported);
  settle({ queued: false, events: [prompt()] });
  expect(status()).toBe(reported);
  expect(getTabLog(id, tabId).events).toHaveLength(1);
});

it("leaves a tab waiting whose turn failed within the answer itself", () => {
  trackSend(id, tabId)({ queued: false, events: [prompt(), event(2, { type: "recovery", kind: "failed" })] });
  expect(status()).toBe("waiting");
});

it("does not take a queued message for a turn", () => {
  trackSend(id, tabId)({ queued: true, events: [] });
  expect(status()).toBe("idle");
});

it("judges each of two sends by what came after its own start", () => {
  const first = trackSend(id, tabId);
  setTabStatus(id, tabId, "in_progress");
  setTabStatus(id, tabId, "completed");
  const second = trackSend(id, tabId);
  first({ queued: false, events: [prompt()] });
  expect(status()).toBe("completed");
  second({ queued: false, events: [prompt(2)] });
  expect(status()).toBe("in_progress");
});

it("does not count what another tab reported", () => {
  const settle = trackSend(id, tabId);
  setTabStatus(id, "another-tab", "waiting");
  settle({ queued: false, events: [prompt()] });
  expect(status()).toBe("in_progress");
});

it("counts a status that came only with the session's own update, and not one it already knew", async () => {
  await subscribeAgentEvents();
  const updated = (next: SessionEntry["tabs"][number]["status"]) => {
    const session = getSessions().sessions.find((s) => s.id === id)!;
    const payload = { ...session, tabs: [{ ...session.tabs[0], status: next }] };
    upsertSession(payload);
    heard.get("session_updated")!({ payload });
  };
  setTabStatus(id, tabId, "idle");
  const renamed = trackSend(id, tabId);
  updated("idle");
  renamed({ queued: false, events: [prompt()] });
  expect(status()).toBe("in_progress");

  const asked = trackSend(id, tabId);
  updated("waiting");
  asked({ queued: false, events: [prompt(2)] });
  expect(status()).toBe("waiting");
});
