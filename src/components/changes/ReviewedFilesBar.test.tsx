import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileReviewedToggle, ReviewedFilesBar } from "./ReviewedFilesBar";

afterEach(cleanup);

describe("ReviewedFilesBar & FileReviewedToggle", () => {
  it("renders progress metrics, progressbar ARIA values, stale count, and actions", () => {
    const onMarkAll = vi.fn();
    const onResetAll = vi.fn();

    render(
      <ReviewedFilesBar
        progress={{ reviewedCount: 2, staleCount: 1, totalCount: 4, percent: 50 }}
        onMarkAll={onMarkAll}
        onResetAll={onResetAll}
      />,
    );

    expect(screen.getByText("2 / 4 reviewed")).toBeTruthy();
    expect(screen.getByText("(50%)")).toBeTruthy();
    const bar = screen.getByRole("progressbar", { name: "Reviewed files progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("2");
    expect(bar.getAttribute("aria-valuemax")).toBe("4");
    expect(screen.getByTestId("reviewed-stale-summary").textContent).toContain(
      "1 changed since review",
    );

    fireEvent.click(screen.getByRole("button", { name: "Mark all reviewed" }));
    expect(onMarkAll).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(onResetAll).toHaveBeenCalledTimes(1);
  });

  it("hides Mark all button when 100% reviewed", () => {
    render(
      <ReviewedFilesBar
        progress={{ reviewedCount: 3, staleCount: 0, totalCount: 3, percent: 100 }}
        onMarkAll={() => {}}
        onResetAll={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: "Mark all reviewed" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();
  });

  it("displays stale-hash reset badge and toggles per-file reviewed checkbox", () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <FileReviewedToggle
        path="src/app.ts"
        status={{
          status: "stale",
          reviewed: false,
          stale: true,
          reviewedHash: "old-hash",
          reviewedAt: 1000,
        }}
        onToggle={onToggle}
      />,
    );

    expect(screen.getByTestId("stale-badge-src/app.ts").textContent).toContain(
      "Modified since review",
    );
    const checkbox = screen.getByRole("checkbox", { name: "Mark src/app.ts as reviewed" });
    expect(checkbox).toHaveProperty("checked", false);

    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <FileReviewedToggle
        path="src/app.ts"
        status={{
          status: "reviewed",
          reviewed: true,
          stale: false,
          reviewedHash: "new-hash",
          reviewedAt: 2000,
        }}
        onToggle={onToggle}
      />,
    );
    expect(screen.queryByTestId("stale-badge-src/app.ts")).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Mark src/app.ts as reviewed" })).toHaveProperty(
      "checked",
      true,
    );
  });

  it("renders interactive All / Unreviewed / Stale filter controls when onFilterChange is provided", () => {
    const onFilterChange = vi.fn();
    render(
      <ReviewedFilesBar
        progress={{ reviewedCount: 1, staleCount: 1, totalCount: 3, percent: 33 }}
        filter="all"
        onFilterChange={onFilterChange}
      />,
    );

    expect(screen.getByTestId("reviewed-filter-all").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("reviewed-filter-unreviewed").textContent).toContain("Unreviewed (2)");
    expect(screen.getByTestId("reviewed-filter-stale").textContent).toContain("Stale (1)");

    fireEvent.click(screen.getByTestId("reviewed-filter-unreviewed"));
    expect(onFilterChange).toHaveBeenCalledWith("unreviewed");

    fireEvent.click(screen.getByTestId("reviewed-filter-stale"));
    expect(onFilterChange).toHaveBeenCalledWith("stale");
  });
});
