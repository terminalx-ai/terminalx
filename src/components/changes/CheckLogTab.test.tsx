import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as AnsiLogModule from "./AnsiLog";
import { CHECK_LOG_ROW_HEIGHT, CHECK_LOG_VIRTUALIZE_THRESHOLD, CheckLogTab } from "./CheckLogTab";
import type { CheckLogEditorEntry } from "@/lib/editors";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeEntry(summary: string): CheckLogEditorEntry {
  return {
    id: "check-log-test",
    sessionId: "sess-1",
    root: "/tmp/repo",
    workspaceRoot: "/tmp/repo",
    rel: "https://github.com/org/repo/actions/runs/10/job/20",
    name: "CI · log",
    kind: "checkLog",
    dirty: false,
    viewMode: "source",
    cloud: true,
    failures: 1,
    check: {
      prUrl: "https://github.com/org/repo/pull/1",
      prNumber: 1,
      name: "CI",
      url: "https://github.com/org/repo/actions/runs/10/job/20",
      state: "FAILURE",
      runId: 10,
      jobId: 20,
      summary,
    },
  };
}

function makeLargeAnsiLog(totalLines: number, matchLines: readonly number[]): string {
  const matchSet = new Set(matchLines);
  const rows: string[] = [];
  for (let i = 0; i < totalLines; i++) {
    if (matchSet.has(i)) {
      rows.push(
        `ci\tRun tests\t2026-11-16T10:00:01Z ##[error]\x1b[31;1mFAIL\x1b[0m line-${i} AssertionError: mismatch`,
      );
    } else {
      rows.push(
        `ci\tRun tests\t2026-11-16T10:00:01Z \x1b[32mPASS\x1b[0m step-${i} compiled ok`,
      );
    }
  }
  return rows.join("\n") + "\n";
}

function renderLogTab(summary: string) {
  return render(
    <TooltipProvider>
      <CheckLogTab entry={makeEntry(summary)} visible />
    </TooltipProvider>,
  );
}

describe("CheckLogTab virtualization and ANSI caching", () => {
  it("renders small logs completely without virtualization", () => {
    const summary = makeLargeAnsiLog(25, [4, 19]);
    const { container } = renderLogTab(summary);
    expect(container.querySelectorAll("[data-line]")).toHaveLength(25);
    expect(container.querySelector('[data-line="0"]')).not.toBeNull();
    expect(container.querySelector('[data-line="24"]')).not.toBeNull();
  });

  it("virtualizes 5,000-line logs to a bounded DOM window even when jsdom clientHeight is 0", () => {
    const summary = makeLargeAnsiLog(5_000, [10, 2_500, 4_990]);
    const { container } = renderLogTab(summary);

    const renderedRows = container.querySelectorAll("[data-line]");
    expect(renderedRows.length).toBeGreaterThan(20);
    expect(renderedRows.length).toBeLessThan(CHECK_LOG_VIRTUALIZE_THRESHOLD);
    expect(container.querySelector('[data-line="0"]')).not.toBeNull();
    expect(container.querySelector('[data-line="4990"]')).toBeNull();

    // Scrolling updates the mounted viewport window to show lines around the scroll offset.
    const body = screen.getByTestId("check-log-body");
    body.scrollTop = 2_500 * CHECK_LOG_ROW_HEIGHT;
    fireEvent.scroll(body);
    expect(container.querySelector('[data-line="2500"]')).not.toBeNull();
    expect(container.querySelector('[data-line="0"]')).toBeNull();
  });

  it("caches ansiSpans across Find keystrokes and avoids plainLog re-parsing on query changes", () => {
    const ansiSpy = vi.spyOn(AnsiLogModule, "ansiSpans");
    const plainSpy = vi.spyOn(AnsiLogModule, "plainLog");
    const summary = makeLargeAnsiLog(5_000, [5, 15, 25]);
    const { container } = renderLogTab(summary);

    // Initial mount parses ONLY the visible window, not all 5,000 lines.
    const initialAnsiCalls = ansiSpy.mock.calls.length;
    expect(initialAnsiCalls).toBeGreaterThan(0);
    expect(initialAnsiCalls).toBeLessThan(120);

    ansiSpy.mockClear();
    plainSpy.mockClear();

    // Typing Find queries matching lines already in the visible window triggers zero ansiSpans or plainLog calls.
    const input = screen.getByLabelText("Find in log");
    for (const q of ["a", "as", "ass", "asse", "asser", "assert", "assertion", "assertionerror", "zzzz_no_match"]) {
      fireEvent.change(input, { target: { value: q } });
    }
    expect(ansiSpy).not.toHaveBeenCalled();
    expect(plainSpy).not.toHaveBeenCalled();
    expect(screen.getByText("0")).toBeTruthy();
    expect(container.querySelectorAll("[data-line]").length).toBeLessThan(CHECK_LOG_VIRTUALIZE_THRESHOLD);
  });

  it("navigates Find matches across offscreen virtualized lines with Enter, Shift+Enter wrap, and Escape", () => {
    const summary = makeLargeAnsiLog(5_000, [10, 2_500, 4_990]);
    const { container } = renderLogTab(summary);
    const input = screen.getByLabelText("Find in log");

    fireEvent.change(input, { target: { value: "assertionerror" } });
    expect(screen.getByText("1/3")).toBeTruthy();
    const firstMatch = container.querySelector('[data-line="10"]');
    expect(firstMatch).not.toBeNull();
    expect(firstMatch?.className).toContain("bg-warning/15");
    expect(firstMatch?.querySelector("mark")?.textContent?.toLowerCase()).toBe("assertionerror");

    // Enter jumps to offscreen match at line 2,500 and mounts it in the viewport.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("2/3")).toBeTruthy();
    const secondMatch = container.querySelector('[data-line="2500"]');
    expect(secondMatch).not.toBeNull();
    expect(secondMatch?.className).toContain("bg-warning/15");

    // Enter jumps to offscreen match at line 4,990 near the end of the log.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("3/3")).toBeTruthy();
    const thirdMatch = container.querySelector('[data-line="4990"]');
    expect(thirdMatch).not.toBeNull();
    expect(thirdMatch?.className).toContain("bg-warning/15");

    // Enter wraps back to 1/3 (line 10).
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText("1/3")).toBeTruthy();
    expect(container.querySelector('[data-line="10"]')?.className).toContain("bg-warning/15");

    // Shift+Enter wraps backwards to 3/3 (line 4,990).
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(container.querySelector('[data-line="4990"]')?.className).toContain("bg-warning/15");

    // Escape clears Find query and removes highlight marks.
    fireEvent.keyDown(input, { key: "Escape" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(container.querySelectorAll("mark")).toHaveLength(0);
  });

  it("exposes the check log tab as an accessible region and scales virtual row height at large font scale", () => {
    const previousScale = document.documentElement.dataset.fontScale;
    document.documentElement.dataset.fontScale = "lg";
    try {
      const summary = makeLargeAnsiLog(5_000, [10]);
      const { container } = renderLogTab(summary);
      const tab = screen.getByTestId("check-log-tab");
      expect(tab.getAttribute("role")).toBe("region");
      const pre = container.querySelector("pre") as HTMLElement;
      const lineHeight = Number.parseFloat(pre.style.lineHeight);
      expect(lineHeight).toBeGreaterThan(CHECK_LOG_ROW_HEIGHT);
      const firstRow = container.querySelector('[data-line="0"]') as HTMLElement;
      expect(Number.parseFloat(firstRow.style.height)).toBe(lineHeight);
    } finally {
      if (previousScale === undefined) delete document.documentElement.dataset.fontScale;
      else document.documentElement.dataset.fontScale = previousScale;
    }
  });
});
