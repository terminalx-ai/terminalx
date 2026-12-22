import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import {
  clearNewSessionOverview,
  consumeNewSessionOverview,
  migrateNewSessionOverview,
  onNewSessionOverview,
  prepareNewSessionOverview,
} from "./newSessionOverview";

beforeEach(() => {
  localStorage.clear();
  clearNewSessionOverview();
  setPrefs({ panelOpen: false });
});

afterEach(() => {
  clearNewSessionOverview();
});

describe("newSessionOverview", () => {
  it("closes an open right panel and arms one-shot auto-open for the new session", () => {
    setPrefs({ panelOpen: true });
    const listener = vi.fn();
    const unsub = onNewSessionOverview(listener);

    prepareNewSessionOverview("sess-new");

    expect(getPrefs().panelOpen).toBe(false);
    expect(listener).toHaveBeenCalledWith("sess-new");
    expect(consumeNewSessionOverview("sess-other")).toBe(false);
    expect(consumeNewSessionOverview("sess-new")).toBe(true);
    // One-shot: consuming a second time returns false.
    expect(consumeNewSessionOverview("sess-new")).toBe(false);

    unsub();
  });

  it("migrates an unconsumed optimistic session id to the real session id", () => {
    prepareNewSessionOverview("optimistic:1");
    migrateNewSessionOverview("optimistic:1", "real-sess-1");

    expect(consumeNewSessionOverview("optimistic:1")).toBe(false);
    expect(consumeNewSessionOverview("real-sess-1")).toBe(true);
  });

  it("does not re-arm reconciliation if the optimistic session already consumed it", () => {
    prepareNewSessionOverview("optimistic:2");
    expect(consumeNewSessionOverview("optimistic:2")).toBe(true);

    migrateNewSessionOverview("optimistic:2", "real-sess-2");
    expect(consumeNewSessionOverview("real-sess-2")).toBe(false);
  });

  it("clears the pending request on rollback", () => {
    prepareNewSessionOverview("optimistic:3");
    clearNewSessionOverview("optimistic:3");

    expect(consumeNewSessionOverview("optimistic:3")).toBe(false);
  });
});
