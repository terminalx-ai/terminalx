import { beforeEach, describe, expect, it } from "vitest";
import { hasHeldHandoffs, holdHandoff, pendingHandoff, pruneHandoffs, resetPendingHandoffs } from "./pendingHandoffs";

describe("a switch's history held for a tab", () => {
  beforeEach(() => resetPendingHandoffs());

  it("is let go once its tab is gone, and kept while it exists", () => {
    holdHandoff("open", "history A");
    holdHandoff("closed", "history B");
    pruneHandoffs(new Set(["open", "unrelated"]));
    expect(pendingHandoff("open")).toBe("history A");
    expect(pendingHandoff("closed")).toBeUndefined();
    pruneHandoffs(new Set());
    expect(hasHeldHandoffs()).toBe(false);
  });

  it("is kept across a restart, and read again when another window changes it", () => {
    holdHandoff("tab", "history");
    expect(JSON.parse(localStorage.getItem("terminalx.pendingHandoffs") ?? "{}")).toEqual({ tab: "history" });
    localStorage.setItem("terminalx.pendingHandoffs", JSON.stringify({ tab: "newer history" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "terminalx.pendingHandoffs" }));
    expect(pendingHandoff("tab")).toBe("newer history");
  });
});
