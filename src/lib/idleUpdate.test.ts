// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearTabHeldCounts,
  hasWorkingTabs,
  isAppIdleForUpdate,
  noteTabHeldCount,
  sessionHeldCount,
  subscribeIdleActivity,
  syncSessionActivity,
  totalHeldMessageCount,
  useSessionHeldCount,
  workingTabsOf,
} from "./idleUpdate";
import type { SessionEntry, TabStatus } from "@/types/session";

const makeSession = (
  id: string,
  tabs: Array<{ id: string; status?: TabStatus; harness?: string }>,
  extra: Partial<SessionEntry> = {},
): SessionEntry =>
  ({
    id,
    title: id,
    projectPath: "/repos/app",
    cwd: "/repos/app",
    created: "2026-01-01T00:00:00Z",
    modified: "2026-01-01T00:00:00Z",
    pinned: false,
    archived: false,
    worktreeRemoved: false,
    tabs: tabs.map((tab) => ({
      id: tab.id,
      harness: tab.harness ?? "claude",
      model: "",
      permissionMode: "auto",
      status: tab.status ?? "idle",
      created: "2026-01-01T00:00:00Z",
      modified: "2026-01-01T00:00:00Z",
    })),
    ...extra,
  }) as SessionEntry;

afterEach(() => {
  cleanup();
  clearTabHeldCounts();
  syncSessionActivity([]);
});

describe("idleUpdate", () => {
  it("skips global idle notifications when held counts are empty and working state did not change", () => {
    const idleA = [makeSession("s1", [{ id: "t1", status: "idle" }]), makeSession("s2", [{ id: "t2", status: "completed" }])];
    syncSessionActivity(idleA);

    const listener = vi.fn();
    const unsubscribe = subscribeIdleActivity(listener);
    try {
      // Status remains idle across updates: no notification needed.
      syncSessionActivity([makeSession("s1", [{ id: "t1", status: "completed" }]), makeSession("s2", [{ id: "t2", status: "idle" }])]);
      expect(listener).not.toHaveBeenCalled();

      // Transitioning to in_progress notifies global listeners once.
      syncSessionActivity([makeSession("s1", [{ id: "t1", status: "in_progress" }]), makeSession("s2", [{ id: "t2", status: "idle" }])]);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(hasWorkingTabs()).toBe(true);
      expect(isAppIdleForUpdate()).toBe(false);

      // Another sync with the same working harness count does not re-notify.
      syncSessionActivity([
        makeSession("s1", [{ id: "t1", status: "in_progress" }], { title: "Renamed" }),
        makeSession("s2", [{ id: "t2", status: "idle" }]),
      ]);
      expect(listener).toHaveBeenCalledTimes(1);

      // Changing a harness's waiting count notifies even while another harness is still in_progress.
      syncSessionActivity([
        makeSession("s1", [{ id: "t1", status: "in_progress", harness: "claude" }]),
        makeSession("s2", [{ id: "t2", status: "waiting", harness: "codex" }]),
      ]);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(workingTabsOf("claude")).toBe(1);
      expect(workingTabsOf("codex")).toBe(1);

      // Returning to idle notifies again.
      syncSessionActivity([makeSession("s1", [{ id: "t1", status: "idle" }]), makeSession("s2", [{ id: "t2", status: "idle" }])]);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(hasWorkingTabs()).toBe(false);
      expect(isAppIdleForUpdate()).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it("isolates useSessionHeldCount updates per session without re-rendering unrelated sessions", () => {
    const sessions = [
      makeSession("s1", [{ id: "t1", status: "idle" }, { id: "t2", status: "idle" }]),
      makeSession("s2", [{ id: "t3", status: "idle" }]),
    ];
    syncSessionActivity(sessions);

    let s1Renders = 0;
    let s2Renders = 0;
    const h1 = renderHook(() => {
      s1Renders++;
      return useSessionHeldCount("s1");
    });
    const h2 = renderHook(() => {
      s2Renders++;
      return useSessionHeldCount("s2");
    });
    expect(h1.result.current).toBe(0);
    expect(h2.result.current).toBe(0);
    s1Renders = 0;
    s2Renders = 0;

    // Status-only session updates never re-render held-count hooks.
    act(() => {
      syncSessionActivity([
        makeSession("s1", [{ id: "t1", status: "in_progress" }, { id: "t2", status: "idle" }]),
        makeSession("s2", [{ id: "t3", status: "waiting" }]),
      ]);
    });
    expect(s1Renders).toBe(0);
    expect(s2Renders).toBe(0);

    // Updating held count on s1 only re-renders s1, never s2.
    act(() => noteTabHeldCount("t1", 2));
    expect(h1.result.current).toBe(2);
    expect(h2.result.current).toBe(0);
    expect(s1Renders).toBe(1);
    expect(s2Renders).toBe(0);
    expect(totalHeldMessageCount()).toBe(2);

    act(() => noteTabHeldCount("t2", 1));
    expect(h1.result.current).toBe(3);
    expect(s1Renders).toBe(2);
    expect(s2Renders).toBe(0);

    act(() => clearTabHeldCounts());
    expect(h1.result.current).toBe(0);
    expect(h2.result.current).toBe(0);
    expect(s2Renders).toBe(0);
  });

  it("tracks held counts accurately when tabs are added or removed while counts are active", () => {
    // Held count noted before the tab appears in tracked sessions.
    noteTabHeldCount("t-early", 2);
    expect(sessionHeldCount("s1")).toBe(0);

    const { result } = renderHook(() => useSessionHeldCount("s1"));
    expect(result.current).toBe(0);

    // Once the session containing t-early arrives, the hook updates immediately.
    act(() => {
      syncSessionActivity([makeSession("s1", [{ id: "t-early" }, { id: "t-other" }])]);
    });
    expect(result.current).toBe(2);
    expect(sessionHeldCount("s1")).toBe(2);

    // Closing t-early drops s1's held count back to 0 even if heldCounts still holds the key briefly.
    act(() => {
      syncSessionActivity([makeSession("s1", [{ id: "t-other" }])]);
    });
    expect(result.current).toBe(0);
    expect(sessionHeldCount("s1")).toBe(0);

    // Explicit custom sessions array still works accurately.
    expect(sessionHeldCount("s1", [makeSession("s1", [{ id: "t-early" }])])).toBe(2);
  });
});
