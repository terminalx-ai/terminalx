import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { onPanelFile, resetPanelTabs, showPanelFile, showPanelTab, takePanelFile, takePanelTab } from "./panelTab";

beforeEach(() => {
  resetPanelTabs();
  setPrefs({ panelOpen: false });
});
afterEach(() => resetPanelTabs());

describe("showPanelFile", () => {
  it("opens the panel and keeps the file for a panel drawn later, once", () => {
    showPanelFile("file-1");
    expect(getPrefs().panelOpen).toBe(true);
    expect(takePanelFile()).toBe("file-1");
    expect(takePanelFile()).toBeNull();
  });

  it("tells a panel already on screen at once", () => {
    const listener = vi.fn();
    const stop = onPanelFile(listener);
    showPanelFile("file-2");
    expect(listener).toHaveBeenCalledExactlyOnceWith("file-2");
    stop();
    showPanelFile("file-3");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("wins over an earlier core tab request, and a later tab request wins over it", () => {
    showPanelTab("changes");
    showPanelFile("file-4");
    expect(takePanelTab()).toBeNull();
    expect(takePanelFile()).toBe("file-4");
    showPanelFile("file-5");
    showPanelTab("browser");
    expect(takePanelFile()).toBeNull();
    expect(takePanelTab()).toBe("browser");
  });
});
