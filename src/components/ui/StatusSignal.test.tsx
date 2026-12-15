import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { clearTabHeldCounts, noteTabHeldCount, syncSessionActivity, useSessionHeldCount } from "@/lib/idleUpdate";
import type { SessionEntry } from "@/types/session";
import { RowSignal, SignalLine } from "./StatusSignal";

afterEach(() => {
  cleanup();
  clearTabHeldCounts();
  syncSessionActivity([]);
});

describe("held follow-up counts per session", () => {
  it("adds up one session's tabs, not another session's, and drops a tab that empties", () => {
    const session = (id: string, tabs: string[]) => ({ id, tabs: tabs.map((tab) => ({ id: tab })) }) as unknown as SessionEntry;
    syncSessionActivity([session("s1", ["t1", "t2"]), session("s2", ["t3"])]);
    const { result } = renderHook(() => useSessionHeldCount("s1"));
    expect(result.current).toBe(0);
    act(() => noteTabHeldCount("t1", 2));
    act(() => noteTabHeldCount("t2", 1));
    act(() => noteTabHeldCount("t3", 5));
    expect(result.current).toBe(3);
    act(() => noteTabHeldCount("t1", 0));
    expect(result.current).toBe(1);
  });
});

describe("status signals on screen", () => {
  it("the chat line shows the mark and says the whole label", () => {
    render(<SignalLine signal={{ state: "queued", label: "1 follow-up queued", short: "1 queued" }} />);
    const line = screen.getByTestId("status-signal");
    expect(line.getAttribute("data-signal")).toBe("queued");
    expect(line.textContent).toBe("1 follow-up queued");
    expect(line.querySelector('[data-status-pinwheel="queued"]')?.getAttribute("aria-hidden")).toBe("true");
  });

  it("the sidebar row shows the short word and names the mark for screen readers", () => {
    render(<RowSignal signal={{ state: "offline", label: "Offline · reconnecting", short: "Offline" }} />);
    expect(screen.getByRole("img", { name: "Offline · reconnecting" }).getAttribute("data-status-pinwheel")).toBe("offline");
    expect(screen.getByText("Offline").getAttribute("data-row-meta")).toBe("signal");
  });

  it("renders nothing without a signal", () => {
    const { container } = render(<><SignalLine signal={null} /><RowSignal signal={null} /></>);
    expect(container.innerHTML).toBe("");
  });
});
