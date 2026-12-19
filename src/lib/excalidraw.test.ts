import { describe, expect, it } from "vitest";
import {
  isSafeExcalidrawImageDataUrl,
  parseExcalidrawDocument,
  renderExcalidrawSvg,
  sanitizeCssColor,
} from "./excalidraw";

const SAMPLE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("excalidraw parser and safe SVG scene builder", () => {
  it("parses all supported element types, computes viewBox, and ignores deleted elements", () => {
    const doc = {
      type: "excalidraw",
      version: 2,
      appState: { viewBackgroundColor: "#fafafa" },
      files: {
        "img-1": { id: "img-1", mimeType: "image/png", dataURL: SAMPLE_PNG_DATA_URL },
      },
      elements: [
        {
          id: "frame-1",
          type: "frame",
          x: 0,
          y: 0,
          width: 480,
          height: 300,
          name: "Architecture",
        },
        {
          id: "rect-1",
          type: "rectangle",
          x: 20,
          y: 30,
          width: 120,
          height: 60,
          strokeColor: "#1e1e1e",
          backgroundColor: "#a5d8ff",
          fillStyle: "solid",
          strokeWidth: 2,
          roundness: { type: 3 },
        },
        {
          id: "ell-1",
          type: "ellipse",
          x: 180,
          y: 30,
          width: 100,
          height: 60,
          strokeColor: "#2f9e44",
          backgroundColor: "#b2f2bb",
          fillStyle: "hachure",
        },
        {
          id: "dia-1",
          type: "diamond",
          x: 320,
          y: 20,
          width: 90,
          height: 80,
          strokeColor: "#e8590c",
          backgroundColor: "#ffd8a8",
          fillStyle: "solid",
        },
        {
          id: "line-1",
          type: "line",
          x: 20,
          y: 130,
          points: [
            [0, 0],
            [120, 0],
          ],
          strokeStyle: "dashed",
        },
        {
          id: "arrow-1",
          type: "arrow",
          x: 140,
          y: 60,
          points: [
            [0, 0],
            [40, 0],
          ],
          startArrowhead: "dot",
          endArrowhead: "triangle",
        },
        {
          id: "draw-1",
          type: "freedraw",
          x: 20,
          y: 160,
          points: [
            [0, 0],
            [15, 10],
            [35, -5],
          ],
        },
        {
          id: "text-1",
          type: "text",
          x: 30,
          y: 45,
          width: 100,
          height: 40,
          text: "Line 1\nLine 2 <script>alert(1)</script>",
          fontSize: 16,
          textAlign: "center",
          verticalAlign: "middle",
        },
        {
          id: "image-1",
          type: "image",
          x: 200,
          y: 140,
          width: 80,
          height: 80,
          fileId: "img-1",
        },
        {
          id: "deleted-rect",
          type: "rectangle",
          x: 9999,
          y: 9999,
          width: 50,
          height: 50,
          isDeleted: true,
        },
      ],
    };

    const result = parseExcalidrawDocument(JSON.stringify(doc));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { scene } = result;
    expect(scene.isEmpty).toBe(false);
    expect(scene.elementCount).toBe(9);
    expect(scene.deletedCount).toBe(1);
    expect(scene.backgroundColor).toBe("#fafafa");
    expect(scene.nodes.map((n) => n.kind)).toEqual([
      "frame",
      "rectangle",
      "ellipse",
      "diamond",
      "line",
      "arrow",
      "freedraw",
      "text",
      "image",
    ]);

    // Deleted element at x=9999 must not blow up the computed viewBox
    expect(scene.viewBox.width).toBeLessThan(1000);
    expect(scene.viewBox.height).toBeLessThan(1000);

    // Multiline text splits cleanly
    const textNode = scene.nodes.find((n) => n.kind === "text");
    expect(textNode && textNode.kind === "text" && textNode.lines).toEqual([
      "Line 1",
      "Line 2 <script>alert(1)</script>",
    ]);

    // Arrowheads generated
    const arrowNode = scene.nodes.find((n) => n.kind === "arrow");
    expect(arrowNode && arrowNode.kind === "arrow" && arrowNode.startHead?.kind).toBe("circle");
    expect(arrowNode && arrowNode.kind === "arrow" && arrowNode.endHead?.kind).toBe("path");

    // Serialized SVG strictly escapes raw HTML/script tags
    const svg = renderExcalidrawSvg(scene);
    expect(svg).toContain("<svg");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(svg).toContain(SAMPLE_PNG_DATA_URL);
  });

  it("blocks unsafe image URIs (SVG, javascript:, external http/https) and unsafe colors", () => {
    expect(isSafeExcalidrawImageDataUrl(SAMPLE_PNG_DATA_URL)).toBe(true);
    expect(isSafeExcalidrawImageDataUrl("data:image/jpeg;base64,/9j/4AAQ")).toBe(true);
    expect(isSafeExcalidrawImageDataUrl("data:image/webp;base64,UklGR")).toBe(true);
    expect(isSafeExcalidrawImageDataUrl("data:image/gif;base64,R0lGODlh")).toBe(true);

    for (const unsafe of [
      "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+",
      "data:text/html;base64,PHNjcmlwdD48L3NjcmlwdD4=",
      "javascript:alert(1)",
      "https://evil.example/tracker.png",
      "http://127.0.0.1:8080/leak.png",
      "file:///etc/passwd",
      "",
    ]) {
      expect(isSafeExcalidrawImageDataUrl(unsafe)).toBe(false);
    }

    expect(sanitizeCssColor("url(https://evil.example)", "#000")).toBe("#000");
    expect(sanitizeCssColor('red" onload="alert(1)', "#000")).toBe("#000");
    expect(sanitizeCssColor("#1e293b", "#000")).toBe("#1e293b");
    expect(sanitizeCssColor("rgba(10, 20, 30, 0.5)", "#000")).toBe("rgba(10, 20, 30, 0.5)");

    const res = parseExcalidrawDocument(
      JSON.stringify({
        type: "excalidraw",
        version: 2,
        files: {
          bad: { id: "bad", dataURL: "https://evil.example/pixel.png" },
          svgxss: {
            id: "svgxss",
            dataURL: "data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=",
          },
        },
        elements: [
          { id: "i1", type: "image", x: 0, y: 0, width: 50, height: 50, fileId: "bad" },
          { id: "i2", type: "image", x: 60, y: 0, width: 50, height: 50, fileId: "svgxss" },
        ],
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    for (const node of res.scene.nodes) {
      expect(node.kind).toBe("image");
      if (node.kind === "image") {
        expect(node.safe).toBe(false);
        expect(node.href).toBeNull();
      }
    }
    const svg = renderExcalidrawSvg(res.scene);
    expect(svg).not.toContain("evil.example");
    expect(svg).not.toContain("image/svg+xml");
  });

  it("handles malformed JSON, non-excalidraw JSON, and empty diagrams gracefully", () => {
    expect(parseExcalidrawDocument("")).toMatchObject({ ok: false });
    expect(parseExcalidrawDocument("{broken json")).toMatchObject({ ok: false });
    expect(parseExcalidrawDocument(JSON.stringify({ type: "other", elements: [] }))).toMatchObject({
      ok: false,
    });
    expect(parseExcalidrawDocument(JSON.stringify({ type: "excalidraw" }))).toMatchObject({
      ok: false,
    });

    const empty = parseExcalidrawDocument(
      JSON.stringify({ type: "excalidraw", version: 2, elements: [] }),
    );
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      expect(empty.scene.isEmpty).toBe(true);
      expect(empty.scene.elementCount).toBe(0);
      expect(empty.scene.viewBox.width).toBeGreaterThan(0);
    }
  });
});
