import { describe, expect, it } from "vitest";
import {
  addRegionAnnotation,
  clamp01,
  deleteRegionAnnotation,
  formatImageAnnotationsPrompt,
  formatRegionCoordinates,
  injectImageAnnotationsIntoComposer,
  isValidRegionRect,
  moveRegionAnnotation,
  normalizedToPixelRect,
  normalizeRect,
  normalizeRectFromPoints,
  pixelToNormalizedPoint,
  reorderRegionAnnotation,
  serializeImageAnnotations,
  updateRegionAnnotation,
} from "./imageAnnotations";
import { getDraft, setDraft } from "@/lib/drafts";

describe("imageAnnotations normalized (0..1) coordinate model", () => {
  it("clamps and normalizes coordinates cleanly regardless of drag direction or out-of-bounds input", () => {
    expect(clamp01(-0.5)).toBe(0);
    expect(clamp01(1.8)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);

    // Dragging from bottom-right to top-left normalizes properly.
    const rect = normalizeRectFromPoints({ x: 0.75, y: 0.8 }, { x: 0.25, y: 0.2 });
    expect(rect).toEqual({ x: 0.25, y: 0.2, width: 0.5, height: 0.6 });
    expect(isValidRegionRect(rect)).toBe(true);

    // Tiny accidental click fails minimum size check.
    expect(isValidRegionRect({ x: 0.1, y: 0.1, width: 0.002, height: 0.002 })).toBe(false);

    // Overflowing rect gets clamped inside [0, 1].
    expect(normalizeRect({ x: 0.8, y: 0.9, width: 0.5, height: 0.3 })).toEqual({
      x: 0.8,
      y: 0.9,
      width: 0.2,
      height: 0.1,
    });
  });

  it("maps pointer pixels to normalized space and scales cleanly across DPI/zoom levels", () => {
    const pt = pixelToNormalizedPoint(150, 100, { left: 50, top: 50, width: 400, height: 200 });
    expect(pt).toEqual({ x: 0.25, y: 0.25 });

    const rect = { x: 0.1, y: 0.2, width: 0.5, height: 0.25 };
    // 1x vs 2x Retina display scaling produces exact proportional pixel rects.
    expect(normalizedToPixelRect(rect, 800, 600)).toEqual({
      x: 80,
      y: 120,
      width: 400,
      height: 150,
    });
    expect(normalizedToPixelRect(rect, 1600, 1200)).toEqual({
      x: 160,
      y: 240,
      width: 800,
      height: 300,
    });
  });

  it("adds, updates, deletes, and reorders pins while keeping 1..N numbering contiguous", () => {
    let list = addRegionAnnotation(
      [],
      { rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, label: "Header", note: "Fix spacing" },
      { id: "r1", now: 100 },
    );
    list = addRegionAnnotation(
      list,
      { rect: { x: 0.5, y: 0.4, width: 0.3, height: 0.2 }, label: "CTA", note: "Increase contrast" },
      { id: "r2", now: 200 },
    );
    list = addRegionAnnotation(
      list,
      { rect: { x: 0.2, y: 0.7, width: 0.4, height: 0.15 }, note: "Align footer" },
      { id: "r3", now: 300 },
    );

    expect(list.map((a) => [a.id, a.index])).toEqual([
      ["r1", 1],
      ["r2", 2],
      ["r3", 3],
    ]);

    // Move r3 up -> becomes #2, r2 becomes #3.
    list = moveRegionAnnotation(list, "r3", "up");
    expect(list.map((a) => [a.id, a.index])).toEqual([
      ["r1", 1],
      ["r3", 2],
      ["r2", 3],
    ]);

    // Reorder index 2 to 0 -> r2 becomes #1.
    list = reorderRegionAnnotation(list, 2, 0);
    expect(list.map((a) => [a.id, a.index])).toEqual([
      ["r2", 1],
      ["r1", 2],
      ["r3", 3],
    ]);

    // Update note & label.
    list = updateRegionAnnotation(list, "r3", { label: "Footer", note: "Align left" }, 400);
    expect(list[2]).toMatchObject({ id: "r3", label: "Footer", note: "Align left", updatedAt: 400 });

    // Delete middle item -> remaining items re-indexed 1..2.
    list = deleteRegionAnnotation(list, "r1");
    expect(list.map((a) => [a.id, a.index])).toEqual([
      ["r2", 1],
      ["r3", 2],
    ]);
  });

  it("serializes structured coordinates and notes into prompt context and injects into composer", () => {
    const list = addRegionAnnotation(
      addRegionAnnotation(
        [],
        { rect: { x: 0.1, y: 0.2, width: 0.3, height: 0.25 }, label: "Navbar", note: "Shrink height" },
        { id: "a1", now: 1 },
      ),
      { rect: { x: 0.6, y: 0.5, width: 0.2, height: 0.1 }, note: "Fix typo in label" },
      { id: "a2", now: 2 },
    );

    expect(formatRegionCoordinates(list[0].rect, { width: 1000, height: 800 })).toBe(
      "x=10.0%, y=20.0%, w=30.0%, h=25.0% (100,160 300x200px)",
    );

    const prompt = serializeImageAnnotations(list, {
      imageId: "screenshot.png",
      imageLabel: "Settings screen",
      naturalWidth: 1000,
      naturalHeight: 800,
    });
    expect(prompt).toContain("Image annotations for `Settings screen` (1000x800px):");
    expect(prompt).toContain(
      "- **Region #1 (Navbar)** [x=10.0%, y=20.0%, w=30.0%, h=25.0% (100,160 300x200px)]: Shrink height",
    );
    expect(prompt).toContain(
      "- **Region #2** [x=60.0%, y=50.0%, w=20.0%, h=10.0% (600,400 200x80px)]: Fix typo in label",
    );

    setDraft("tab-img-test", "");
    const injected = injectImageAnnotationsIntoComposer("tab-img-test", {
      imageId: "screenshot.png",
      annotations: list,
    });
    expect(injected).toBe(
      formatImageAnnotationsPrompt({ imageId: "screenshot.png", annotations: list }),
    );
    expect(getDraft("tab-img-test")).toBe(injected);
  });
});
