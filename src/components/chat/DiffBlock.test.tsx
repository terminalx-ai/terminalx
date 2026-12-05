import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffBlock, UnifiedBlock } from "./DiffBlock";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(cleanup);

describe("DiffBlock and UnifiedBlock interactive folding", () => {
  it("folds DiffBlock past maxLines and toggles between Show all N lines and Show fewer lines", () => {
    const oldText = Array.from({ length: 30 }, (_, i) => `old line ${i + 1}`).join("\n");
    const newText = Array.from({ length: 30 }, (_, i) => `new line ${i + 1}`).join("\n");

    render(<DiffBlock path="src/app.ts" oldText={oldText} newText={newText} maxLines={12} />);

    const block = screen.getByTestId("diff-block");
    expect(block.querySelectorAll("[data-diff-line]")).toHaveLength(12);

    const toggle = screen.getByTestId("diff-toggle-lines");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("Show all 60 lines");
    expect(toggle.className).toContain("focus-visible:ring-inset");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Show fewer lines");
    expect(block.querySelectorAll("[data-diff-line]")).toHaveLength(60);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("Show all 60 lines");
    expect(block.querySelectorAll("[data-diff-line]")).toHaveLength(12);
  });

  it("omits the fold toggle in DiffBlock when lines fit within maxLines", () => {
    render(<DiffBlock path="src/small.ts" oldText={"a\nb"} newText={"a\nc"} maxLines={10} />);
    expect(screen.queryByTestId("diff-toggle-lines")).toBeNull();
    expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(3);
  });

  it("folds UnifiedBlock past maxLines and toggles cleanly while preserving hunk numbering", () => {
    const unified = [
      "@@ -1,2 +1,12 @@",
      " keep",
      "-gone",
      ...Array.from({ length: 11 }, (_, i) => `+added ${i + 1}`),
    ].join("\n");

    render(<UnifiedBlock path="src/patch.ts" unified={unified} maxLines={6} />);

    const block = screen.getByTestId("diff-block");
    expect(block.querySelectorAll("[data-diff-line]")).toHaveLength(6);

    const toggle = screen.getByTestId("diff-toggle-lines");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("Show all 13 lines");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Show fewer lines");
    expect(block.querySelectorAll("[data-diff-line]")).toHaveLength(13);

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(block.querySelectorAll("[data-diff-line]")).toHaveLength(6);
  });

  it("omits the fold toggle in UnifiedBlock when lines fit within maxLines", () => {
    render(<UnifiedBlock path="src/tiny.ts" unified={"@@ -1,1 +1,1 @@\n-old\n+new"} maxLines={10} />);
    expect(screen.queryByTestId("diff-toggle-lines")).toBeNull();
    expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(2);
  });
});
