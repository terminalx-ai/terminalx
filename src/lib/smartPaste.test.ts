import { describe, expect, it, vi } from "vitest";
import {
  extractClipboardPaths,
  formatPathMentions,
  htmlTableToTsv,
  IMAGE_MAX_DIMENSION,
  IMAGE_REENCODE_BYTES,
  LONG_PASTE_THRESHOLD,
  longPasteLabel,
  makeLongPasteFile,
  reencodeImageIfNeeded,
  reencodedLabel,
  type ImageEncoder,
} from "./smartPaste";

describe("smartPaste (PRO-238)", () => {
  it("converts HTML tables into tab-separated text", () => {
    const html = `
      <div>
        <table>
          <thead><tr><th>Name</th><th>Latency</th><th>Status</th></tr></thead>
          <tbody>
            <tr><td>  api-gateway </td><td>12 ms</td><td>OK</td></tr>
            <tr><td>worker-1</td><td>48\n  ms</td><td>Warn</td></tr>
          </tbody>
        </table>
      </div>
    `;
    expect(htmlTableToTsv(html)).toBe("Name\tLatency\tStatus\napi-gateway\t12 ms\tOK\nworker-1\t48 ms\tWarn");
  });

  it("returns null for non-table HTML", () => {
    expect(htmlTableToTsv("<p>Hello <b>world</b></p>")).toBeNull();
    expect(htmlTableToTsv("")).toBeNull();
  });

  it("formats copied file paths as @path mentions, quoting paths with spaces", () => {
    expect(formatPathMentions(["/Users/me/app/src/main.rs", "/Users/me/My Notes/plan.md"])).toBe(
      '@/Users/me/app/src/main.rs @"/Users/me/My Notes/plan.md"',
    );
  });

  it("extracts file:// URIs from clipboard text/uri-list", () => {
    const data = {
      getData: (type: string) =>
        type === "text/uri-list" ? "# comment\nfile:///Users/me/foo.ts\nfile:///Users/me/My%20File.md\n" : "",
    };
    expect(extractClipboardPaths(data)).toEqual(["/Users/me/foo.ts", "/Users/me/My File.md"]);
  });

  it("re-encodes images larger than 4.5 MB to JPEG under the threshold", async () => {
    const bigBytes = new Uint8Array(12 * 1024 * 1024);
    const bigPng = new File([bigBytes], "screenshot.png", { type: "image/png" });
    const encodeJpeg = vi.fn(async (_src: CanvasImageSource, _w: number, _h: number, quality: number) => {
      const targetSize = quality > 0.8 ? 5 * 1024 * 1024 : 3_900_000;
      return new Blob([new Uint8Array(targetSize)], { type: "image/jpeg" });
    });
    const encoder: ImageEncoder = {
      decode: vi.fn(async () => ({ width: 3200, height: 1800, source: {} as CanvasImageSource })),
      encodeJpeg,
    };

    const result = await reencodeImageIfNeeded(bigPng, encoder);
    expect(result.file.type).toBe("image/jpeg");
    expect(result.file.name).toBe("screenshot.jpg");
    expect(result.file.size).toBeLessThanOrEqual(IMAGE_REENCODE_BYTES);
    expect(result.reencoded).toEqual({
      fromBytes: bigPng.size,
      toBytes: 3_900_000,
      width: 3200,
      height: 1800,
    });
    expect(reencodedLabel(result.reencoded!)).toContain("re-encoded · 12.0 → 3.7 MB");
  });

  it("scales down and re-encodes images wider or taller than 7,800 px", async () => {
    const tallPng = new File([new Uint8Array(200_000)], "tall.png", { type: "image/png" });
    const encodeJpeg = vi.fn(async (_src: CanvasImageSource, width: number, height: number) => {
      expect(width).toBeLessThanOrEqual(IMAGE_MAX_DIMENSION);
      expect(height).toBeLessThanOrEqual(IMAGE_MAX_DIMENSION);
      return new Blob([new Uint8Array(120_000)], { type: "image/jpeg" });
    });
    const encoder: ImageEncoder = {
      decode: vi.fn(async () => ({ width: 4000, height: 10_000, source: {} as CanvasImageSource })),
      encodeJpeg,
    };

    const result = await reencodeImageIfNeeded(tallPng, encoder);
    expect(result.file.type).toBe("image/jpeg");
    expect(result.reencoded?.height).toBe(IMAGE_MAX_DIMENSION);
    expect(result.reencoded?.width).toBe(Math.round(4000 * (IMAGE_MAX_DIMENSION / 10_000)));
  });

  it("leaves small images within dimensions untouched", async () => {
    const smallPng = new File([new Uint8Array(1024)], "icon.png", { type: "image/png" });
    const encodeJpeg = vi.fn();
    const encoder: ImageEncoder = {
      decode: vi.fn(async () => ({ width: 400, height: 400, source: {} as CanvasImageSource })),
      encodeJpeg,
    };

    const result = await reencodeImageIfNeeded(smallPng, encoder);
    expect(result.file).toBe(smallPng);
    expect(result.reencoded).toBeUndefined();
    expect(encodeJpeg).not.toHaveBeenCalled();
  });

  it("builds long-paste attachment files and readable status labels", () => {
    const text = "x".repeat(LONG_PASTE_THRESHOLD + 1);
    const file = makeLongPasteFile(text, 1);
    expect(file.name).toBe("pasted-text.txt");
    expect(file.type).toBe("text/plain");
    expect(makeLongPasteFile(text, 2).name).toBe("pasted-text-2.txt");
    expect(longPasteLabel(20_000)).toBe("Pasted 20,000 characters → file");
  });
});
