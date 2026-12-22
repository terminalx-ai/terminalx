import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";

const appWindowMock = vi.hoisted(() => ({ compact: false }));
vi.mock("@/lib/appWindow", () => ({
  isCompactWindow: () => appWindowMock.compact,
}));

const {
  clearNewSessionOverview,
  consumeNewSessionOverview,
  migrateNewSessionOverview,
  onNewSessionOverview,
  prepareNewSessionOverview,
  rollbackNewSessionOverview,
} = await import("./newSessionOverview");

beforeEach(() => {
  localStorage.clear();
  appWindowMock.compact = false;
  clearNewSessionOverview();
  setPrefs({ panelOpen: false, zenMode: false });
});

afterEach(() => {
  appWindowMock.compact = false;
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

  it("restores panelOpen and clears armed state on optimistic rollback", () => {
    setPrefs({ panelOpen: true });
    prepareNewSessionOverview("optimistic:3");
    expect(getPrefs().panelOpen).toBe(false);

    rollbackNewSessionOverview("optimistic:3");

    expect(getPrefs().panelOpen).toBe(true);
    expect(consumeNewSessionOverview("optimistic:3")).toBe(false);
  });

  it("does not restore panelOpen on rollback if it was already closed", () => {
    setPrefs({ panelOpen: false });
    prepareNewSessionOverview("optimistic:4");
    rollbackNewSessionOverview("optimistic:4");

    expect(getPrefs().panelOpen).toBe(false);
    expect(consumeNewSessionOverview("optimistic:4")).toBe(false);
  });

  it("is a no-op in compact floating windows so shared prefs.panelOpen is never touched", () => {
    appWindowMock.compact = true;
    setPrefs({ panelOpen: true });

    prepareNewSessionOverview("floating-sess");

    expect(getPrefs().panelOpen).toBe(true);
    expect(consumeNewSessionOverview("floating-sess")).toBe(false);
  });

  it("closes panelOpen without arming stale overview state in Zen mode", () => {
    setPrefs({ panelOpen: true, zenMode: true });

    prepareNewSessionOverview("zen-sess");

    expect(getPrefs().panelOpen).toBe(false);
    expect(consumeNewSessionOverview("zen-sess")).toBe(false);
  });
});
