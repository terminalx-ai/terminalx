/**
 * Smart paste rules for composers (PRO-238):
 * - Long plain-text pastes (> 5,000 chars) become a session attachment.
 * - Images over 4.5 MB or 7,800 px on either side are re-encoded to JPEG before attaching.
 * - Cmd+Shift+V pastes copied Finder / OS files as `@path` mentions.
 * - HTML tables paste as clean tab-separated text (TSV).
 */

export const LONG_PASTE_THRESHOLD = 5_000;
export const IMAGE_REENCODE_BYTES = Math.floor(4.5 * 1024 * 1024);
export const IMAGE_MAX_DIMENSION = 7_800;

const REENCODABLE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface ReencodeMetadata {
  fromBytes: number;
  toBytes: number;
  width: number;
  height: number;
}

export interface ReencodeResult {
  file: File;
  reencoded?: ReencodeMetadata;
}

export interface ImageEncoder {
  decode: (file: File) => Promise<{ width: number; height: number; source: CanvasImageSource; close?: () => void }>;
  encodeJpeg: (source: CanvasImageSource, width: number, height: number, quality: number) => Promise<Blob | null>;
}

/** Format a byte count in MB with one decimal place (e.g. "11.8 MB"). */
export function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Label shown on a re-encoded image attachment card (screen 03.15). */
export function reencodedLabel(meta: ReencodeMetadata): string {
  return `re-encoded · ${(meta.fromBytes / (1024 * 1024)).toFixed(1)} → ${formatMb(meta.toBytes)}`;
}

/** Count lines in a text block (0 for empty string). */
export function countLines(text: string): number {
  return text.length === 0 ? 0 : text.split(/\r?\n/).length;
}

/** Label shown on a long-pasted text attachment card (e.g. "6,100 chars · 92 lines"). */
export function longPasteLabel(chars: number, lines?: number): string {
  const charPart = `${chars.toLocaleString("en-US")} chars`;
  if (lines == null) return charPart;
  return `${charPart} · ${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`;
}

/** Format one or more file paths as `@path` mentions (quoting paths containing whitespace). */
export function formatPathMentions(paths: readonly string[]): string {
  return paths
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((path) => `@${/\s/.test(path) ? JSON.stringify(path) : path}`)
    .join(" ");
}

/**
 * Convert an HTML snippet containing a `<table>` into tab-separated text.
 * Returns `null` when the HTML does not contain a non-empty table.
 */
export function htmlTableToTsv(html: string): string | null {
  if (!html || !/<table\b/i.test(html)) return null;
  if (typeof DOMParser === "undefined") return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const tables = Array.from(doc.querySelectorAll("table"));
  if (tables.length === 0) return null;

  const blocks: string[] = [];
  for (const table of tables) {
    // Skip nested inner tables already folded into their outer table.
    if (table.parentElement?.closest("table")) continue;
    const rows: string[] = [];
    for (const tr of Array.from(table.querySelectorAll("tr"))) {
      if (tr.closest("table") !== table) continue;
      const cells = Array.from(tr.children).filter((child) => child.tagName === "TD" || child.tagName === "TH");
      if (cells.length === 0) continue;
      const line = cells
        .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .join("\t");
      rows.push(line);
    }
    if (rows.length > 0) blocks.push(rows.join("\n"));
  }
  return blocks.length > 0 ? blocks.join("\n\n") : null;
}

/** Extract copied file paths from a clipboard DataTransfer when present (e.g. text/uri-list). */
export function extractClipboardPaths(data: Pick<DataTransfer, "getData"> | null | undefined): string[] {
  if (!data) return [];
  const uriList = data.getData("text/uri-list");
  if (!uriList) return [];
  const paths: string[] = [];
  for (const rawLine of uriList.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith("file://")) continue;
    try {
      const url = new URL(line);
      let decoded = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
      if (decoded) paths.push(decoded);
    } catch {
      /* ignore malformed URI */
    }
  }
  return paths;
}

/** Matches generated long-paste filenames: `pasted-text.txt`, `pasted-text-2.txt`, … */
export const PASTED_TEXT_FILE_RE = /^pasted-text(?:-(\d+))?\.txt$/;

export function isPastedTextFileName(name: string): boolean {
  return PASTED_TEXT_FILE_RE.test(name);
}

/** Friendly display title for a long-paste attachment: "Pasted text" or "Pasted text 2". */
export function pastedTextTitle(name: string): string {
  const match = PASTED_TEXT_FILE_RE.exec(name);
  if (!match) return name;
  return match[1] ? `Pasted text ${match[1]}` : "Pasted text";
}

/** Build a UTF-8 File for a long pasted text block. */
export function makeLongPasteFile(text: string, index = 1): File {
  const name = index <= 1 ? "pasted-text.txt" : `pasted-text-${index}.txt`;
  return new File([text], name, { type: "text/plain" });
}

function defaultImageEncoder(): ImageEncoder | null {
  if (typeof document === "undefined") return null;
  // Bail out when Canvas 2D is unavailable (e.g. jsdom without canvas).
  let hasCanvas2d = false;
  try {
    const probe = document.createElement("canvas");
    hasCanvas2d = typeof probe.getContext === "function" && probe.getContext("2d") !== null;
  } catch {
    hasCanvas2d = false;
  }
  if (!hasCanvas2d) return null;
  return {
    decode: async (file: File) => {
      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(file);
        return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
      }
      if (typeof Image === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        throw new Error("Image decoding is unavailable.");
      }
      const url = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("Could not decode image."));
          el.src = url;
        });
        return { width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, source: img };
      } finally {
        URL.revokeObjectURL?.(url);
      }
    },
    encodeJpeg: async (source, width, height, quality) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(source, 0, 0, width, height);
      return new Promise<Blob | null>((resolve) => {
        canvas.toBlob((blob) => resolve(blob), "image/jpeg", quality);
      });
    },
  };
}

function jpegFileName(originalName: string): string {
  const trimmed = originalName.trim() || "image.jpg";
  return /\.[a-z0-9]+$/i.test(trimmed) ? trimmed.replace(/\.[a-z0-9]+$/i, ".jpg") : `${trimmed}.jpg`;
}

/**
 * Re-encode an image to JPEG when it exceeds 4.5 MB or 7,800 px on either side.
 * Falls back to the original file if decoding or canvas encoding is unavailable
 * (for example in headless tests with synthetic non-image byte buffers).
 */
export async function reencodeImageIfNeeded(
  file: File,
  encoderOverride?: ImageEncoder | null,
): Promise<ReencodeResult> {
  if (!REENCODABLE_IMAGE_TYPES.has(file.type)) return { file };
  const encoder = encoderOverride === undefined ? defaultImageEncoder() : encoderOverride;
  if (!encoder) return { file };

  let decoded: { width: number; height: number; source: CanvasImageSource; close?: () => void };
  try {
    decoded = await encoder.decode(file);
  } catch {
    return { file };
  }

  try {
    const { width, height } = decoded;
    const tooWide = width > IMAGE_MAX_DIMENSION || height > IMAGE_MAX_DIMENSION;
    const tooLarge = file.size > IMAGE_REENCODE_BYTES;
    if (!tooWide && !tooLarge) return { file };

    let scale = 1;
    if (tooWide) {
      scale = Math.min(IMAGE_MAX_DIMENSION / width, IMAGE_MAX_DIMENSION / height);
    }
    const qualities = [0.88, 0.78, 0.68, 0.55, 0.42];
    let bestBlob: Blob | null = null;
    let bestWidth = Math.max(1, Math.round(width * scale));
    let bestHeight = Math.max(1, Math.round(height * scale));

    for (let pass = 0; pass < 3; pass++) {
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      for (const quality of qualities) {
        const blob = await encoder.encodeJpeg(decoded.source, targetW, targetH, quality);
        if (!blob) continue;
        bestBlob = blob;
        bestWidth = targetW;
        bestHeight = targetH;
        if (blob.size <= IMAGE_REENCODE_BYTES) {
          const out = new File([blob], jpegFileName(file.name), { type: "image/jpeg" });
          return {
            file: out,
            reencoded: { fromBytes: file.size, toBytes: out.size, width: bestWidth, height: bestHeight },
          };
        }
      }
      scale *= 0.75;
    }

    if (bestBlob && (bestBlob.size < file.size || tooWide)) {
      const out = new File([bestBlob], jpegFileName(file.name), { type: "image/jpeg" });
      return {
        file: out,
        reencoded: { fromBytes: file.size, toBytes: out.size, width: bestWidth, height: bestHeight },
      };
    }
    return { file };
  } finally {
    decoded.close?.();
  }
}
