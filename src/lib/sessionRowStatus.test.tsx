import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";

const rows = vi.hoisted(() => ({ read: vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { status: "idle" }]))) }));
vi.mock("./api", () => ({ api: { sessionRowStatuses: rows.read } }));
vi.mock("@/lib/sessions", () => ({ getSessions: () => ({ sessions: [] }), patchTab: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));

const { useSessionRowStatus } = await import("./sessionRowStatus");
const { applyEvent } = await import("./agentEvents");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };

it("reads the drawn rows again as soon as a session's background tasks change, not at the next 10 s poll", async () => {
  vi.useFakeTimers();
  renderHook(() => useSessionRowStatus([{ id: "bg-row", status: "idle" } as never]));
  await flush();
  expect(rows.read).toHaveBeenCalledTimes(1);

  const event: AgentEvent = { id: "e1", seq: 1, ts: "2026-12-11T10:00:00Z", sessionId: "bg-row", tabId: "tab", harness: "claude",
    payload: { type: "background_tasks_changed", tasks: [{ id: "b1", label: "npm test" }] } } as AgentEvent;
  act(() => applyEvent(event));
  await flush();
  expect(rows.read).toHaveBeenCalledTimes(2);

  // A session that is not drawn does not cost a read.
  act(() => applyEvent({ ...event, id: "e2", seq: 2, sessionId: "not-drawn" }));
  await flush();
  expect(rows.read).toHaveBeenCalledTimes(2);
});
