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
  syncSessionActivityDelta,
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

  it("updates activity and held counts incrementally via syncSessionActivityDelta across all transitions", () => {
    const s1 = makeSession("s1", [{ id: "t1", status: "idle", harness: "claude" }]);
    const s2 = makeSession("s2", [{ id: "t2", status: "idle", harness: "codex" }]);
    let current = [s1, s2];
    syncSessionActivity(current);

    const globalListener = vi.fn();
    const unsubGlobal = subscribeIdleActivity(globalListener);
    try {
      // No-op duplicate update does not notify.
      const sameCopy = [s1, s2];
      syncSessionActivityDelta(sameCopy, s1, s1, current);
      current = sameCopy;
      expect(globalListener).not.toHaveBeenCalled();

      // Transition to working via tab status notifies once.
      const s1Working = makeSession("s1", [{ id: "t1", status: "in_progress", harness: "claude" }]);
      let next = [s1Working, s2];
      syncSessionActivityDelta(next, s1, s1Working, current);
      current = next;
      expect(globalListener).toHaveBeenCalledTimes(1);
      expect(hasWorkingTabs()).toBe(true);
      expect(workingTabsOf("claude")).toBe(1);
      expect(isAppIdleForUpdate()).toBe(false);

      // Same activity with renamed title does not re-notify.
      const s1Renamed = { ...s1Working, title: "Renamed" };
      next = [s1Renamed, s2];
      syncSessionActivityDelta(next, s1Working, s1Renamed, current);
      current = next;
      expect(globalListener).toHaveBeenCalledTimes(1);

      // Archiving a working session removes its working and harness contributions.
      const s1Archived = { ...s1Renamed, archived: true };
      next = [s1Archived, s2];
      syncSessionActivityDelta(next, s1Renamed, s1Archived, current);
      current = next;
      expect(globalListener).toHaveBeenCalledTimes(2);
      expect(hasWorkingTabs()).toBe(false);
      expect(workingTabsOf("claude")).toBe(0);
      expect(isAppIdleForUpdate()).toBe(true);

      // rowStatus setting_up marks app working without affecting harness counts.
      const s2SettingUp = makeSession("s2", [{ id: "t2", status: "idle", harness: "codex" }], {
        rowStatus: { tabs: [{ status: "idle", activity: "setting_up" }] },
      });
      next = [s1Archived, s2SettingUp];
      syncSessionActivityDelta(next, s2, s2SettingUp, current);
      current = next;
      expect(globalListener).toHaveBeenCalledTimes(3);
      expect(hasWorkingTabs()).toBe(true);
      expect(workingTabsOf("codex")).toBe(0);

      // Clearing rowStatus returns to idle.
      next = [s1Archived, s2];
      syncSessionActivityDelta(next, s2SettingUp, s2, current);
      current = next;
      expect(globalListener).toHaveBeenCalledTimes(4);
      expect(hasWorkingTabs()).toBe(false);

      // Held counts track tab additions, removals, and session deletion incrementally.
      noteTabHeldCount("t-held", 3);
      expect(sessionHeldCount("s2")).toBe(0);
      const s2WithHeld = makeSession("s2", [
        { id: "t2", status: "idle", harness: "codex" },
        { id: "t-held", status: "waiting", harness: "codex" },
      ]);
      next = [s1Archived, s2WithHeld];
      syncSessionActivityDelta(next, s2, s2WithHeld, current);
      current = next;
      expect(sessionHeldCount("s2")).toBe(3);
      expect(workingTabsOf("codex")).toBe(1);
      expect(hasWorkingTabs()).toBe(false);

      // Dropping the held tab lowers s2's held count back to 0.
      const s2WithoutHeld = makeSession("s2", [{ id: "t2", status: "idle", harness: "codex" }]);
      next = [s1Archived, s2WithoutHeld];
      syncSessionActivityDelta(next, s2WithHeld, s2WithoutHeld, current);
      current = next;
      expect(sessionHeldCount("s2")).toBe(0);
      expect(workingTabsOf("codex")).toBe(0);

      // Out-of-band syncSessionActivity mismatch triggers an automatic full resync fallback.
      syncSessionActivity([]);
      const s3 = makeSession("s3", [{ id: "t3", status: "in_progress", harness: "gemini" }]);
      next = [s1Archived, s2WithoutHeld, s3];
      syncSessionActivityDelta(next, undefined, s3, current);
      expect(hasWorkingTabs()).toBe(true);
      expect(workingTabsOf("gemini")).toBe(1);
    } finally {
      unsubGlobal();
    }
  });

  it("matches full syncSessionActivity across a randomized stateful sequence of mutations", () => {
    const harnesses = ["claude", "codex", "gemini"] as const;
    const statuses: TabStatus[] = ["idle", "in_progress", "waiting", "completed"];
    const rowActivities = [undefined, "setting_up", "background"] as const;

    // Deterministic PRNG (mulberry32) so failures are 100% reproducible.
    let seed = 0x10a1beef;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];

    let sessions: SessionEntry[] = [];
    const heldReference = new Map<string, number>();
    let nextTabId = 1;
    let nextSessionId = 1;
    const knownTabIds: string[] = [];

    const makeRandomTab = () => {
      const id = `tab-${nextTabId++}`;
      knownTabIds.push(id);
      return { id, status: pick(statuses), harness: pick(harnesses) };
    };

    const makeRandomRowStatus = (tabIds: string[]): SessionEntry["rowStatus"] => {
      if (tabIds.length === 0 || rand() < 0.7) return undefined;
      return {
        tabs: tabIds.map(() => ({
          status: rand() < 0.25 ? "in_progress" : "idle",
          activity: pick(rowActivities),
        })),
      };
    };

    const assertParity = () => {
      // Compute reference values via explicit custom-array full scans (bypassing cached delta state).
      const snapshot = sessions.slice();
      expect(hasWorkingTabs()).toBe(hasWorkingTabs(snapshot));
      expect(isAppIdleForUpdate()).toBe(isAppIdleForUpdate(snapshot));
      for (const h of harnesses) {
        expect(workingTabsOf(h)).toBe(workingTabsOf(h, snapshot));
      }
      let expectedTotalHeld = 0;
      for (const count of heldReference.values()) expectedTotalHeld += count;
      expect(totalHeldMessageCount()).toBe(expectedTotalHeld);
      for (const s of sessions) {
        expect(sessionHeldCount(s.id)).toBe(sessionHeldCount(s.id, snapshot));
      }
    };

    syncSessionActivity(sessions);

    for (let step = 0; step < 400; step++) {
      const op = rand();
      if (sessions.length === 0 || (op < 0.16 && sessions.length < 15)) {
        // Insert new session via delta.
        const tabCount = Math.floor(rand() * 3);
        const tabs = Array.from({ length: tabCount }, () => makeRandomTab());
        const added = makeSession(`s-${nextSessionId++}`, tabs, {
          archived: rand() < 0.2,
          rowStatus: makeRandomRowStatus(tabs.map((t) => t.id)),
        });
        const prev = sessions;
        sessions = [...sessions, added];
        syncSessionActivityDelta(sessions, undefined, added, prev);
      } else if (op < 0.55) {
        // Mutate an existing session (status, harness, archived, rowStatus, add/remove tab, or duplicate no-op).
        const idx = Math.floor(rand() * sessions.length);
        const prevSession = sessions[idx];
        let nextSession: SessionEntry;
        if (rand() < 0.1) {
          nextSession = prevSession;
        } else {
          let nextTabs = prevSession.tabs.slice();
          if (rand() < 0.3 && nextTabs.length > 0) {
            // Remove a tab.
            nextTabs.splice(Math.floor(rand() * nextTabs.length), 1);
          }
          if (rand() < 0.35 && nextTabs.length < 4) {
            // Add a tab (occasionally reuse a tab id that already has a held count).
            const reuseId = knownTabIds.length > 0 && rand() < 0.2 ? pick(knownTabIds) : null;
            const inUse = reuseId != null && sessions.some((s) => s.tabs.some((t) => t.id === reuseId));
            const newTab = reuseId && !inUse
              ? { id: reuseId, status: pick(statuses), harness: pick(harnesses) }
              : makeRandomTab();
            nextTabs.push({
              id: newTab.id,
              harness: newTab.harness,
              model: "",
              permissionMode: "auto",
              status: newTab.status,
              created: "2026-01-01T00:00:00Z",
              modified: "2026-01-01T00:00:00Z",
            });
          }
          if (nextTabs.length > 0 && rand() < 0.7) {
            // Patch a tab's status or harness.
            const tIdx = Math.floor(rand() * nextTabs.length);
            nextTabs = nextTabs.slice();
            nextTabs[tIdx] = {
              ...nextTabs[tIdx],
              status: pick(statuses),
              harness: rand() < 0.25 ? pick(harnesses) : nextTabs[tIdx].harness,
            };
          }
          nextSession = {
            ...prevSession,
            archived: rand() < 0.25 ? !prevSession.archived : prevSession.archived,
            tabs: nextTabs,
            rowStatus: rand() < 0.3 ? makeRandomRowStatus(nextTabs.map((t) => t.id)) : prevSession.rowStatus,
          };
        }
        const prev = sessions;
        sessions = sessions.slice();
        sessions[idx] = nextSession;
        syncSessionActivityDelta(sessions, prevSession, nextSession, prev);
      } else if (op < 0.70) {
        // Delete one session via delta or full sync.
        const idx = Math.floor(rand() * sessions.length);
        const removed = sessions[idx];
        const prev = sessions;
        sessions = sessions.filter((_, i) => i !== idx);
        if (rand() < 0.5) syncSessionActivityDelta(sessions, removed, undefined, prev);
        else syncSessionActivity(sessions);
      } else if (op < 0.90) {
        // Mutate held count on a known or not-yet-seen tab.
        const tabId = knownTabIds.length > 0 && rand() < 0.85 ? pick(knownTabIds) : `tab-early-${step}`;
        const count = rand() < 0.35 ? 0 : 1 + Math.floor(rand() * 4);
        noteTabHeldCount(tabId, count);
        if (count === 0) heldReference.delete(tabId);
        else heldReference.set(tabId, count);
      } else if (op < 0.95) {
        // Clear all held counts.
        clearTabHeldCounts();
        heldReference.clear();
      } else {
        // Bulk full sync.
        syncSessionActivity(sessions);
      }
      assertParity();
    }
  });
});
