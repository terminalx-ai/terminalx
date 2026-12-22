import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileList, sumChanges } from "./FileList";
import type { ChangedFile } from "@/types/session";

afterEach(cleanup);

const FILES: ChangedFile[] = [
  { path: "src/components/RightPanel.tsx", status: "modified", additions: 24, deletions: 6 },
  { path: "src/lib/prefs.ts", status: "added", additions: 12, deletions: 0 },
  { path: "docs/old.md", status: "deleted", additions: 0, deletions: 8 },
];

describe("FileList", () => {
  it("renders empty message when files list is empty", () => {
    render(<FileList files={[]} selected={null} onSelect={() => {}} empty="Nothing changed." />);
    expect(screen.getByText("Nothing changed.")).toBeTruthy();
  });

  it("renders zero-shift overlayTrailing actions invisible at rest with click-through scrim and inset focus ring clearance", () => {
    const onSelect = vi.fn();
    const { container } = render(
      <FileList
        files={FILES}
        selected="src/components/RightPanel.tsx"
        onSelect={onSelect}
        empty="Empty"
        overlayTrailing={(file) => (
          <button type="button" aria-label={`Discard ${file.path}`}>
            Discard
          </button>
        )}
      />,
    );

    const overlays = container.querySelectorAll<HTMLElement>("[data-file-row-actions]");
    expect(overlays.length).toBe(3);

    const first = overlays[0];
    expect(first.className).toContain("absolute");
    expect(first.className).toContain("pointer-events-none");
    expect(first.className).toContain("invisible");
    expect(first.className).toContain("group-hover:visible");
    expect(first.className).toContain("group-hover:[&>*]:pointer-events-auto");
    expect(first.className).toContain("inset-y-0.5");
    expect(first.className).toContain("right-0.5");
    expect(first.className).toContain("from-selected");

    const second = overlays[1];
    expect(second.className).toContain("from-raised");

    fireEvent.click(screen.getByRole("button", { name: /^Added\s*prefs\.ts/ }));
    expect(onSelect).toHaveBeenCalledWith("src/lib/prefs.ts");
  });

  it("supports collapsible folder tree mode and sums additions/deletions accurately", () => {
    render(
      <FileList
        files={FILES}
        selected={null}
        onSelect={() => {}}
        empty="Empty"
        folders
      />,
    );

    const srcFolder = screen.getByRole("button", { name: "Folder src" });
    expect(srcFolder.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("RightPanel.tsx")).toBeTruthy();

    fireEvent.click(srcFolder);
    expect(srcFolder.getAttribute("aria-expanded")).toBe("false");
    // Folded files ease away but stay in the page, out of reach.
    expect(screen.getByText("RightPanel.tsx").closest("[inert][aria-hidden='true']")).not.toBeNull();

    expect(sumChanges(FILES)).toEqual({ additions: 36, deletions: 14 });
  });
});
