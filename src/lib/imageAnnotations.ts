/**
 * Normalized (0..1 coordinate space) image / screenshot region annotation model.
 * Coordinates scale cleanly across DPI, responsive viewports, and zoom levels,
 * and serialize deterministically into structured prompt context for agents.
 */

import { getDraft, notifyDraftInjected, setDraft } from "@/lib/drafts";

export interface NormalizedPoint {
  /** Horizontal coordinate in [0, 1] from the image's left edge. */
  readonly x: number;
  /** Vertical coordinate in [0, 1] from the image's top edge. */
  readonly y: number;
}

export interface NormalizedRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ImageRegionAnnotation {
  readonly id: string;
  /** 1-based sequential callout pin number (kept contiguous after delete/reorder). */
  readonly index: number;
  readonly rect: NormalizedRect;
  readonly label?: string;
  readonly note: string;
  readonly color: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ImageRegionAnnotationInput {
  readonly rect: NormalizedRect;
  readonly note?: string;
  readonly label?: string;
  readonly color?: string;
}

export interface ImageAnnotationDocument {
  readonly imageId: string;
  readonly imageLabel?: string;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
  readonly annotations: readonly ImageRegionAnnotation[];
}

export const REGION_ANNOTATION_COLORS = [
  "#f59e0b", // amber
  "#3b82f6", // blue
  "#10b981", // emerald
  "#ec4899", // pink
  "#8b5cf6", // violet
  "#ef4444", // red
] as const;

export const MIN_REGION_SIZE = 0.01;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

/** Rounds normalized coordinates to 4 decimal places for deterministic output. */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Clamps a rect strictly inside the unit square `[0, 1] x [0, 1]`. */
export function normalizeRect(rect: NormalizedRect): NormalizedRect {
  const x1 = clamp01(rect.x);
  const y1 = clamp01(rect.y);
  const x2 = clamp01(rect.x + Math.max(0, rect.width));
  const y2 = clamp01(rect.y + Math.max(0, rect.height));
  return {
    x: round4(x1),
    y: round4(y1),
    width: round4(Math.max(0, x2 - x1)),
    height: round4(Math.max(0, y2 - y1)),
  };
}

/**
 * Builds a normalized rectangle from any two opposite drag corners, handling
 * drags in any direction and clamping out-of-bounds pointers to `[0, 1]`.
 */
export function normalizeRectFromPoints(
  start: NormalizedPoint,
  end: NormalizedPoint,
): NormalizedRect {
  const sx = clamp01(start.x);
  const sy = clamp01(start.y);
  const ex = clamp01(end.x);
  const ey = clamp01(end.y);
  const x = Math.min(sx, ex);
  const y = Math.min(sy, ey);
  const width = Math.abs(ex - sx);
  const height = Math.abs(ey - sy);
  return {
    x: round4(x),
    y: round4(y),
    width: round4(width),
    height: round4(height),
  };
}

export function isValidRegionRect(
  rect: NormalizedRect,
  minSize = MIN_REGION_SIZE,
): boolean {
  return rect.width >= minSize && rect.height >= minSize;
}

/** Converts viewport pointer coordinates relative to an image box into `[0, 1]` space. */
export function pixelToNormalizedPoint(
  clientX: number,
  clientY: number,
  bounds: { left: number; top: number; width: number; height: number },
): NormalizedPoint {
  if (bounds.width <= 0 || bounds.height <= 0) return { x: 0, y: 0 };
  return {
    x: round4(clamp01((clientX - bounds.left) / bounds.width)),
    y: round4(clamp01((clientY - bounds.top) / bounds.height)),
  };
}

/** Projects a normalized `[0, 1]` rect into pixel space at any DPI or zoom factor. */
export function normalizedToPixelRect(
  rect: NormalizedRect,
  width: number,
  height: number,
): PixelRect {
  const safeW = Math.max(0, width);
  const safeH = Math.max(0, height);
  return {
    x: Math.round(rect.x * safeW),
    y: Math.round(rect.y * safeH),
    width: Math.round(rect.width * safeW),
    height: Math.round(rect.height * safeH),
  };
}

/** Ensures 1-based contiguous pin numbering (`1..N`) after delete or reorder. */
export function reindexRegionAnnotations(
  annotations: readonly ImageRegionAnnotation[],
): ImageRegionAnnotation[] {
  return annotations.map((item, idx) =>
    item.index === idx + 1 ? item : { ...item, index: idx + 1 },
  );
}

let annotationSeq = 0;

export function addRegionAnnotation(
  annotations: readonly ImageRegionAnnotation[],
  input: ImageRegionAnnotationInput,
  options: { id?: string; now?: number } = {},
): ImageRegionAnnotation[] {
  const now = options.now ?? Date.now();
  const nextIndex = annotations.length + 1;
  const color =
    input.color ??
    REGION_ANNOTATION_COLORS[(nextIndex - 1) % REGION_ANNOTATION_COLORS.length];
  const created: ImageRegionAnnotation = {
    id: options.id ?? `region-${now}-${++annotationSeq}`,
    index: nextIndex,
    rect: normalizeRect(input.rect),
    label: input.label?.trim() || undefined,
    note: input.note?.trim() ?? "",
    color,
    createdAt: now,
    updatedAt: now,
  };
  return reindexRegionAnnotations([...annotations, created]);
}

export function updateRegionAnnotation(
  annotations: readonly ImageRegionAnnotation[],
  id: string,
  patch: Partial<Pick<ImageRegionAnnotation, "note" | "label" | "rect" | "color">>,
  now = Date.now(),
): ImageRegionAnnotation[] {
  return annotations.map((item) => {
    if (item.id !== id) return item;
    return {
      ...item,
      ...(patch.note !== undefined ? { note: patch.note } : {}),
      ...(patch.label !== undefined ? { label: patch.label.trim() || undefined } : {}),
      ...(patch.rect !== undefined ? { rect: normalizeRect(patch.rect) } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      updatedAt: now,
    };
  });
}

export function deleteRegionAnnotation(
  annotations: readonly ImageRegionAnnotation[],
  id: string,
): ImageRegionAnnotation[] {
  const next = annotations.filter((item) => item.id !== id);
  return next.length === annotations.length ? [...annotations] : reindexRegionAnnotations(next);
}

export function reorderRegionAnnotation(
  annotations: readonly ImageRegionAnnotation[],
  fromIndex: number,
  toIndex: number,
): ImageRegionAnnotation[] {
  if (
    fromIndex < 0 ||
    fromIndex >= annotations.length ||
    toIndex < 0 ||
    toIndex >= annotations.length ||
    fromIndex === toIndex
  ) {
    return [...annotations];
  }
  const next = [...annotations];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return reindexRegionAnnotations(next);
}

export function moveRegionAnnotation(
  annotations: readonly ImageRegionAnnotation[],
  id: string,
  direction: "up" | "down",
): ImageRegionAnnotation[] {
  const idx = annotations.findIndex((item) => item.id === id);
  if (idx < 0) return [...annotations];
  const target = direction === "up" ? idx - 1 : idx + 1;
  return reorderRegionAnnotation(annotations, idx, target);
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** Formats normalized coordinates (and pixel bounds when image size is known). */
export function formatRegionCoordinates(
  rect: NormalizedRect,
  naturalSize?: { width: number; height: number },
): string {
  const norm = `x=${pct(rect.x)}, y=${pct(rect.y)}, w=${pct(rect.width)}, h=${pct(rect.height)}`;
  if (naturalSize && naturalSize.width > 0 && naturalSize.height > 0) {
    const px = normalizedToPixelRect(rect, naturalSize.width, naturalSize.height);
    return `${norm} (${px.x},${px.y} ${px.width}x${px.height}px)`;
  }
  return norm;
}

/**
 * Serializes an image annotation document into structured markdown prompt
 * context for an agent, including normalized coordinates, pixel bounds (when
 * available), labels, and per-region notes.
 */
export function formatImageAnnotationsPrompt(doc: ImageAnnotationDocument): string {
  if (doc.annotations.length === 0) return "";
  const label = doc.imageLabel?.trim() || doc.imageId;
  const hasSize =
    typeof doc.naturalWidth === "number" &&
    doc.naturalWidth > 0 &&
    typeof doc.naturalHeight === "number" &&
    doc.naturalHeight > 0;
  const sizeSuffix = hasSize ? ` (${doc.naturalWidth}x${doc.naturalHeight}px)` : "";
  const naturalSize = hasSize
    ? { width: doc.naturalWidth!, height: doc.naturalHeight! }
    : undefined;

  const header = `Image annotations for \`${label}\`${sizeSuffix}:`;
  const lines = reindexRegionAnnotations(doc.annotations).map((ann) => {
    const title = ann.label ? `Region #${ann.index} (${ann.label})` : `Region #${ann.index}`;
    const coords = formatRegionCoordinates(ann.rect, naturalSize);
    const note = ann.note.trim() || "(no note)";
    return `- **${title}** [${coords}]: ${note}`;
  });

  return `${header}\n${lines.join("\n")}`;
}

export function serializeImageAnnotations(
  annotations: readonly ImageRegionAnnotation[],
  options: {
    imageId?: string;
    imageLabel?: string;
    naturalWidth?: number;
    naturalHeight?: number;
  } = {},
): string {
  return formatImageAnnotationsPrompt({
    imageId: options.imageId ?? "screenshot",
    imageLabel: options.imageLabel,
    naturalWidth: options.naturalWidth,
    naturalHeight: options.naturalHeight,
    annotations,
  });
}

/** Appends serialized image annotations into the active tab's composer draft. */
export function injectImageAnnotationsIntoComposer(
  tabId: string,
  doc: ImageAnnotationDocument,
): string {
  const prompt = formatImageAnnotationsPrompt(doc);
  if (!prompt) return "";
  const existing = getDraft(tabId);
  const combined = existing.trim() ? `${existing.trimEnd()}\n\n${prompt}` : prompt;
  setDraft(tabId, combined);
  notifyDraftInjected(tabId);
  return prompt;
}
