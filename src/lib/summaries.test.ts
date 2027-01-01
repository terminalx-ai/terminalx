import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type SessionSummary } from "@/lib/api";
import type { SessionEntry } from "@/types/session";
import {
  clearSummariesCache,
  MAX_SUMMARIES_CACHE,
  MAX_SUMMARIES_CACHE_CEILING,
  summaryCacheCapacity,
  useSessionSummaries,
} from "./summaries";

const AT = "2027-01-01T00:00:00.000Z";

function makeSession(id: string, modified = AT, status: SessionEntry["tabs"][number]["status"] = "idle"): SessionEntry {
  return {
    id,
    title: id,
    projectPath: "/repos/app",
    cwd: "/repos/app",
    worktreeRemoved: false,
    created: AT,
    modified,
    archived: false,
    pinned: false,
    tabs: [{ id: `${id}-tab`, harness: "claude", status, created: AT, modified, model: "", permissionMode: "auto" }],
  };
}

function makeSummary(id: string, modified = AT): SessionSummary {
  return {
    sessionId: id,
    tabId: `${id}-tab`,
    lastPrompt: `Prompt for ${id}`,
    lastReply: `Reply for ${id}`,
    waitingOn: null,
    updatedAt: modified,
  };
}

describe("useSessionSummaries", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clearSummariesCache();
    fetchSpy = vi.spyOn(api, "sessionSummaries");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps more than 250 sessions cached with zero evictions and refetches only the one session whose modified timestamp changed", async () => {
    const sessions = Array.from({ length: 260 }, (_, index) => makeSession(`over250-${index}`));
    fetchSpy.mockImplementation(async (ids?: string[]) =>
      (ids ?? []).filter((_, index) => index % 5 !== 0).map((id) => makeSummary(id)),
    );

    const { result, rerender } = renderHook(
      ({ list }) => useSessionSummaries(list, true),
      { initialProps: { list: sessions } },
    );

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(fetchSpy.mock.calls[0]?.[0]).toHaveLength(260);
    await waitFor(() => expect(result.current.get("over250-1")?.lastReply).toBe("Reply for over250-1"));
    // The top session (index 0) had no returned summary, so its empty placeholder must also stay cached.
    expect(result.current.get("over250-0")).toBeDefined();

    // Mutate only a single session's modified timestamp.
    const nextModified = "2027-01-01T00:05:00.000Z";
    const updated = sessions.map((session, index) => (index === 0 ? { ...session, modified: nextModified } : session));
    fetchSpy.mockResolvedValueOnce([makeSummary("over250-0", nextModified)]);

    await act(async () => {
      rerender({ list: updated });
    });

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    // Only the single changed session should be re-fetched — zero redundant evictions of the other 259.
    expect(fetchSpy.mock.calls[1]?.[0]).toEqual(["over250-0"]);
    await waitFor(() => expect(result.current.get("over250-0")?.lastReply).toBe("Reply for over250-0"));
    expect(result.current.get("over250-1")?.lastReply).toBe("Reply for over250-1");
    expect(result.current.get("over250-259")?.lastReply).toBe("Reply for over250-259");
  });

  it("handles 3,000 sessions without cache eviction thrash and refetches only 1 on a single update", async () => {
    const sessions = Array.from({ length: 3_000 }, (_, index) => makeSession(`big-${index}`));
    fetchSpy.mockImplementation(async (ids?: string[]) =>
      (ids ?? []).slice(0, 2_500).map((id) => makeSummary(id)),
    );

    const { result, rerender } = renderHook(
      ({ list }) => useSessionSummaries(list, true),
      { initialProps: { list: sessions } },
    );

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(fetchSpy.mock.calls[0]?.[0]).toHaveLength(3_000);
    await waitFor(() => expect(result.current.get("big-0")?.lastReply).toBe("Reply for big-0"));
    expect(result.current.get("big-2999")).toBeDefined();

    const nextModified = "2027-01-01T00:10:00.000Z";
    const updated = sessions.map((session, index) => (index === 1_500 ? { ...session, modified: nextModified } : session));
    fetchSpy.mockResolvedValueOnce([makeSummary("big-1500", nextModified)]);

    await act(async () => {
      rerender({ list: updated });
    });

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(fetchSpy.mock.calls[1]?.[0]).toEqual(["big-1500"]);
  });

  it("preserves actively wanted sessions when pruning older non-wanted entries back to the base cache cap", async () => {
    const firstBatch = Array.from({ length: 240 }, (_, index) => makeSession(`old-${index}`));
    fetchSpy.mockImplementation(async (ids?: string[]) => (ids ?? []).map((id) => makeSummary(id)));

    const { result, rerender } = renderHook(
      ({ list }) => useSessionSummaries(list, true),
      { initialProps: { list: firstBatch } },
    );
    await waitFor(() => expect(result.current.get("old-0")?.lastReply).toBe("Reply for old-0"));

    // Keep the oldest session (`old-0`) plus 5 brand new sessions; pruning to MAX_SUMMARIES_CACHE must retain `old-0`.
    const secondBatch = [firstBatch[0]!, ...Array.from({ length: 5 }, (_, index) => makeSession(`new-${index}`))];
    await act(async () => {
      rerender({ list: secondBatch });
    });

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(fetchSpy.mock.calls[1]?.[0]).toEqual(["new-0", "new-1", "new-2", "new-3", "new-4"]);
    await waitFor(() => expect(result.current.get("new-4")?.lastReply).toBe("Reply for new-4"));
    // Active wanted session `old-0` stays cached while stale non-wanted entries (`old-1..`) were evicted.
    expect(result.current.get("old-0")?.lastReply).toBe("Reply for old-0");
    expect(result.current.get("old-1")).toBeUndefined();
  });

  it("refetches a session when its folded tab status changes without modifying its timestamp", async () => {
    const initial = [makeSession("status-1", AT, "in_progress")];
    fetchSpy.mockResolvedValueOnce([makeSummary("status-1")]);

    const { rerender } = renderHook(({ list }) => useSessionSummaries(list, true), { initialProps: { list: initial } });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));

    fetchSpy.mockResolvedValueOnce([{ ...makeSummary("status-1"), waitingOn: "Allow Bash?" }]);
    await act(async () => {
      rerender({ list: [makeSession("status-1", AT, "waiting")] });
    });

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(fetchSpy.mock.calls[1]?.[0]).toEqual(["status-1"]);
  });

  it("scales cache capacity cleanly between the base cap and ceiling", () => {
    expect(summaryCacheCapacity(0)).toBe(MAX_SUMMARIES_CACHE);
    expect(summaryCacheCapacity(150)).toBe(MAX_SUMMARIES_CACHE);
    expect(summaryCacheCapacity(250)).toBe(250);
    expect(summaryCacheCapacity(3_000)).toBe(3_000);
    expect(summaryCacheCapacity(10_000)).toBe(MAX_SUMMARIES_CACHE_CEILING);
  });
});
