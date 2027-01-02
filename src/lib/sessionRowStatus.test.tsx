import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";

const sessionsStore = vi.hoisted(() => ({
  sessions: [] as { id: string; tabs: { id: string; status: "idle" | "in_progress" | "completed" | "waiting" }[] }[],
}));
const rows = vi.hoisted(() => ({
  read: vi.fn(
    async (ids: string[]): Promise<Record<string, { tabs: { status: "idle" | "in_progress" | "completed" | "waiting"; activity?: string | null }[] }>> =>
      Object.fromEntries(ids.map((id) => [id, { tabs: [{ status: "idle", activity: null }] }])),
  ),
}));
vi.mock("./api", () => ({ api: { sessionRowStatuses: rows.read, adoptAgentTitle: vi.fn() } }));
vi.mock("@/lib/sessions", () => ({
  getSessions: () => sessionsStore,
  patchTab: vi.fn((sessionId: string, tabId: string, patch: { status?: "idle" | "in_progress" | "completed" | "waiting" }) => {
    const s = sessionsStore.sessions.find((item) => item.id === sessionId);
    const t = s?.tabs.find((item) => item.id === tabId);
    if (t) Object.assign(t, patch);
  }),
  refreshWorkspaces: vi.fn(),
}));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));

const { useSessionRowStatus, syncSessionTabStatus } = await import("./sessionRowStatus");
const { applyEvent, setTabStatus } = await import("./agentEvents");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  rows.read.mockClear();
  sessionsStore.sessions = [];
});

const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };

it("reads the drawn rows again as soon as a session's background tasks change, not at the next 10 s poll", async () => {
  vi.useFakeTimers();
  renderHook(() => useSessionRowStatus([{ id: "bg-row", tabs: [{ status: "idle" }] } as never]));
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

it("drops the Working animation immediately when a session moves to idle instead of waiting for the 10 s poll", async () => {
  vi.useFakeTimers();
  sessionsStore.sessions = [{ id: "idle-row", tabs: [{ id: "t1", status: "in_progress" }] }];
  rows.read.mockResolvedValueOnce({
    "idle-row": { tabs: [{ status: "in_progress", activity: null }] },
  });
  const { result } = renderHook(() => useSessionRowStatus([{ id: "idle-row", tabs: [{ status: "in_progress" }] } as never]));
  await flush();
  expect(result.current.icon).toBe("working");

  // Transition to idle: the cached row status clears working synchronously (0 ms), before any poll returns.
  rows.read.mockResolvedValueOnce({
    "idle-row": { tabs: [{ status: "idle", activity: null }] },
  });
  act(() => setTabStatus("idle-row", "t1", "idle"));
  expect(result.current.icon).not.toBe("working");

  // And an authoritative refresh runs right away instead of waiting 10 s.
  await flush();
  expect(rows.read).toHaveBeenCalledTimes(2);
  expect(result.current.icon).not.toBe("working");
});

it("does not flash back to Working if an in-flight poll resolves with stale in_progress after moving to idle", async () => {
  vi.useFakeTimers();
  let resolveStale!: (value: Record<string, { tabs: { status: "idle" | "in_progress"; activity: null }[] }>) => void;
  rows.read
    .mockResolvedValueOnce({ "race-row": { tabs: [{ status: "in_progress", activity: null }] } })
    .mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve; }))
    .mockResolvedValueOnce({ "race-row": { tabs: [{ status: "idle", activity: null }] } });

  const { result } = renderHook(() => useSessionRowStatus([{ id: "race-row", tabs: [{ status: "in_progress" }] } as never]));
  await flush();
  expect(result.current.icon).toBe("working");

  // Kick off the 10 s poll while still in_progress.
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(rows.read).toHaveBeenCalledTimes(2);

  // Before the poll returns, the session moves to idle.
  act(() => syncSessionTabStatus("race-row", [{ status: "idle" }]));
  expect(result.current.icon).not.toBe("working");

  // Stale in-flight response resolves with in_progress — must NOT regress the row back to working.
  await act(async () => {
    resolveStale({ "race-row": { tabs: [{ status: "in_progress", activity: null }] } });
    await Promise.resolve();
  });
  expect(result.current.icon).not.toBe("working");

  // Follow-up authoritative poll runs immediately and keeps idle.
  await flush();
  expect(rows.read).toHaveBeenCalledTimes(3);
  expect(result.current.icon).not.toBe("working");
});

it("moves immediately from Needs attention to Running when resolved, then to Idle once done", async () => {
  vi.useFakeTimers();
  for (const activity of ["needs_permission", "needs_answer", "review_plan", "setup_failed"] as const) {
    sessionsStore.sessions = [{ id: "attn-row", tabs: [{ id: "t1", status: "waiting" }] }];
    rows.read.mockResolvedValueOnce({
      "attn-row": { tabs: [{ status: "waiting", activity }] },
    });
    const { result, unmount } = renderHook(() => useSessionRowStatus([{ id: "attn-row", tabs: [{ status: "waiting" }] } as never]));
    await flush();
    expect(result.current.id, activity).toBe(activity);

    // Resolving the attention prompt moves the tab to in_progress: attention activity clears at 0 ms.
    rows.read.mockResolvedValueOnce({
      "attn-row": { tabs: [{ status: "in_progress", activity: null }] },
    });
    act(() => setTabStatus("attn-row", "t1", "in_progress"));
    expect(result.current.icon, `${activity} -> working`).toBe("working");

    await flush();
    expect(result.current.icon, `${activity} -> polled working`).toBe("working");

    // Completing and reading the tab moves it cleanly to idle without reverting to Needs attention.
    rows.read.mockResolvedValueOnce({
      "attn-row": { tabs: [{ status: "completed", activity: null }] },
    });
    act(() => setTabStatus("attn-row", "t1", "completed"));
    expect(result.current.icon, `${activity} -> completed`).not.toBe("working");
    expect(result.current.icon, `${activity} -> completed`).not.toBe("approval");
    expect(result.current.icon, `${activity} -> completed`).not.toBe("attention");
    await flush();

    rows.read.mockResolvedValueOnce({
      "attn-row": { tabs: [{ status: "idle", activity: null }] },
    });
    act(() => setTabStatus("attn-row", "t1", "idle"));
    expect(result.current.icon, `${activity} -> idle`).not.toBe("working");
    expect(result.current.icon, `${activity} -> idle`).not.toBe("approval");
    expect(result.current.icon, `${activity} -> idle`).not.toBe("attention");

    await flush();
    unmount();
    rows.read.mockClear();
  }
});

it("tells a failed turn as soon as it ends, and drops it when it is read or the next one starts", async () => {
  vi.useFakeTimers();
  // The poll never answers here: what is shown is what the live status said.
  rows.read.mockResolvedValueOnce({ fails: { tabs: [{ status: "in_progress", activity: null }] } });
  sessionsStore.sessions = [{ id: "fails", tabs: [{ id: "t", status: "in_progress" }] }];
  const { result } = renderHook(() => useSessionRowStatus([{ id: "fails", tabs: [{ status: "in_progress" }] } as never]));
  await flush();
  rows.read.mockImplementation(() => new Promise(() => {}));
  act(() => setTabStatus("fails", "t", "completed", true));
  expect(result.current).toMatchObject({ id: "turn_failed", label: "Failed", color: "del" });
  act(() => setTabStatus("fails", "t", "idle"));
  expect(result.current.id).toBe("no_changes");
  act(() => setTabStatus("fails", "t", "in_progress"));
  act(() => setTabStatus("fails", "t", "completed", true));
  act(() => setTabStatus("fails", "t", "in_progress"));
  expect(result.current.id).toBe("working");
});

it("says Working while a chat goes on by itself, and that it needs the person once it asks", async () => {
  vi.useFakeTimers();
  sessionsStore.sessions = [{ id: "cut-row", tabs: [{ id: "t1", status: "in_progress" }] }];
  rows.read.mockResolvedValueOnce({ "cut-row": { tabs: [{ status: "in_progress", activity: null }] } });
  const { result } = renderHook(() => useSessionRowStatus([{ id: "cut-row", tabs: [{ status: "in_progress" }] } as never]));
  await flush();
  // The runtime's next answer does not come: what is shown is what the window made of the event.
  rows.read.mockReturnValue(new Promise(() => {}));
  act(() => setTabStatus("cut-row", "t1", "waiting", false, Date.now() + 10_000));
  expect(result.current.id).toBe("going_on");
  // The same status again, without the time: the runtime gave up.
  act(() => setTabStatus("cut-row", "t1", "waiting", false, null));
  expect(result.current.id).toBe("needs_attention");
});

it("reads a row nobody has told the facts of from its own tabs, a chat that goes on by itself too", () => {
  const row = (goesOnAt?: number) => renderHook(() => useSessionRowStatus([{ id: "cloud:new", tabs: [{ status: "waiting", goesOnAt }] } as never])).result.current.id;
  expect(row(Date.now() + 10_000)).toBe("going_on");
  expect(row()).not.toBe("going_on");
});

it("says Failed as soon as a turn that left its warning is known as failed", async () => {
  vi.useFakeTimers();
  sessionsStore.sessions = [{ id: "failed-row", tabs: [{ id: "t1", status: "in_progress" }] }];
  rows.read.mockResolvedValueOnce({ "failed-row": { tabs: [{ status: "in_progress", activity: null }] } });
  const { result } = renderHook(() => useSessionRowStatus([{ id: "failed-row", tabs: [{ status: "in_progress" }] } as never]));
  await flush();
  rows.read.mockReturnValue(new Promise(() => {}));
  // The warning comes first, the end of the turn just after it, both as `waiting`.
  act(() => setTabStatus("failed-row", "t1", "waiting"));
  act(() => setTabStatus("failed-row", "t1", "waiting", true));
  expect(result.current.id).toBe("turn_failed");
  // The warning told once more says nothing about the turn.
  act(() => setTabStatus("failed-row", "t1", "waiting"));
  expect(result.current.id).toBe("turn_failed");
  act(() => setTabStatus("failed-row", "t1", "waiting", false));
  expect(result.current.id).toBe("needs_attention");
});
