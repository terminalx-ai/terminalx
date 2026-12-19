/**
 * Lightweight, zero-dependency, read-only Excalidraw JSON parser & safe SVG scene builder.
 *
 * Security invariants:
 * - Strictly validates `type === "excalidraw"` and `elements[]`.
 * - Strictly sanitizes CSS colors and numeric coordinates.
 * - Allows embedded images ONLY via `data:image/(png|jpeg|webp|gif);base64,...` URIs.
 * - Never emits `<script>`, `<foreignObject>`, raw HTML, `javascript:`, or external fetches.
 */

export type ExcalidrawArrowhead =
  | "arrow"
  | "triangle"
  | "bar"
  | "dot"
  | "diamond"
  | null;

export interface ExcalidrawViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExcalidrawArrowheadGeometry {
  kind: "path" | "circle";
  d?: string;
  cx?: number;
  cy?: number;
  r?: number;
  filled: boolean;
}

export interface ExcalidrawBaseNode {
  id: string;
  opacity: number;
  transform?: string;
}

export interface ExcalidrawRectNode extends ExcalidrawBaseNode {
  kind: "rectangle";
  x: number;
  y: number;
  width: number;
  height: number;
  rx: number;
  stroke: string;
  fill: string;
  fillOpacity: number;
  strokeWidth: number;
  strokeDasharray?: string;
}

export interface ExcalidrawEllipseNode extends ExcalidrawBaseNode {
  kind: "ellipse";
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  stroke: string;
  fill: string;
  fillOpacity: number;
  strokeWidth: number;
  strokeDasharray?: string;
}

export interface ExcalidrawDiamondNode extends ExcalidrawBaseNode {
  kind: "diamond";
  points: string;
  stroke: string;
  fill: string;
  fillOpacity: number;
  strokeWidth: number;
  strokeDasharray?: string;
}

export interface ExcalidrawLineNode extends ExcalidrawBaseNode {
  kind: "line";
  d: string;
  stroke: string;
  fill: string;
  fillOpacity: number;
  strokeWidth: number;
  strokeDasharray?: string;
}

export interface ExcalidrawArrowNode extends ExcalidrawBaseNode {
  kind: "arrow";
  d: string;
  startHead?: ExcalidrawArrowheadGeometry;
  endHead?: ExcalidrawArrowheadGeometry;
  stroke: string;
  strokeWidth: number;
  strokeDasharray?: string;
}

export interface ExcalidrawFreedrawNode extends ExcalidrawBaseNode {
  kind: "freedraw";
  d: string;
  stroke: string;
  strokeWidth: number;
}

export interface ExcalidrawTextNode extends ExcalidrawBaseNode {
  kind: "text";
  x: number;
  y: number;
  lines: string[];
  fontSize: number;
  lineHeightPx: number;
  fontFamily: string;
  textAnchor: "start" | "middle" | "end";
  fill: string;
}

export interface ExcalidrawFrameNode extends ExcalidrawBaseNode {
  kind: "frame";
  x: number;
  y: number;
  width: number;
  height: number;
  name: string;
  stroke: string;
}

export interface ExcalidrawImageNode extends ExcalidrawBaseNode {
  kind: "image";
  x: number;
  y: number;
  width: number;
  height: number;
  href: string | null;
  safe: boolean;
}

export type ExcalidrawRenderNode =
  | ExcalidrawRectNode
  | ExcalidrawEllipseNode
  | ExcalidrawDiamondNode
  | ExcalidrawLineNode
  | ExcalidrawArrowNode
  | ExcalidrawFreedrawNode
  | ExcalidrawTextNode
  | ExcalidrawFrameNode
  | ExcalidrawImageNode;

export interface ExcalidrawScene {
  version: number;
  backgroundColor: string;
  viewBox: ExcalidrawViewBox;
  nodes: ExcalidrawRenderNode[];
  elementCount: number;
  deletedCount: number;
  unsupportedCount: number;
  isEmpty: boolean;
}

export type ExcalidrawParseResult =
  | { ok: true; scene: ExcalidrawScene }
  | { ok: false; error: string };

const SAFE_HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SAFE_RGB_COLOR =
  /^rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i;
const SAFE_HSL_COLOR =
  /^hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i;
const SAFE_NAMED_COLOR = /^[a-z]{3,24}$/i;
const SAFE_DATA_IMAGE_URL =
  /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;

const DEFAULT_EMPTY_VIEWBOX: ExcalidrawViewBox = {
  x: 0,
  y: 0,
  width: 400,
  height: 240,
};

const MAX_ELEMENTS = 10_000;
const SCENE_PADDING = 24;

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Validate a CSS color value strictly so malformed styles can never be injected. */
export function sanitizeCssColor(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase();
  if (lower === "transparent" || lower === "none") return lower;
  if (
    SAFE_HEX_COLOR.test(trimmed) ||
    SAFE_RGB_COLOR.test(trimmed) ||
    SAFE_HSL_COLOR.test(trimmed) ||
    SAFE_NAMED_COLOR.test(trimmed)
  ) {
    return trimmed;
  }
  return fallback;
}

/**
 * Strictly allow ONLY raster base64 data URIs (`png`, `jpeg`, `webp`, `gif`).
 * Rejects `image/svg+xml`, `text/html`, `javascript:`, `http(s):`, `blob:`, etc.
 */
export function isSafeExcalidrawImageDataUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 20 * 1024 * 1024) return false;
  return SAFE_DATA_IMAGE_URL.test(trimmed);
}

function fontFamilyFor(value: unknown): string {
  switch (value) {
    case 1:
    case 4:
    case 5:
      return '"Segoe Print", "Bradley Hand", "Chalkboard SE", ui-rounded, sans-serif';
    case 3:
      return 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
    case 2:
    default:
      return 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  }
}

function dashArrayFor(strokeStyle: unknown, strokeWidth: number): string | undefined {
  if (strokeStyle === "dashed") {
    return `${round(Math.max(6, strokeWidth * 4))} ${round(Math.max(4, strokeWidth * 2.5))}`;
  }
  if (strokeStyle === "dotted") {
    return `${round(Math.max(1.5, strokeWidth))} ${round(Math.max(4, strokeWidth * 2.5))}`;
  }
  return undefined;
}

function fillOpacityFor(fillStyle: unknown, backgroundColor: string): number {
  if (backgroundColor === "transparent" || backgroundColor === "none") return 0;
  switch (fillStyle) {
    case "solid":
      return 1;
    case "cross-hatch":
      return 0.42;
    case "hachure":
    case "zigzag":
      return 0.28;
    default:
      return 0.85;
  }
}

function rotationTransform(angle: number, cx: number, cy: number): string | undefined {
  if (!Number.isFinite(angle) || Math.abs(angle) < 1e-6) return undefined;
  const deg = round((angle * 180) / Math.PI);
  return `rotate(${deg} ${round(cx)} ${round(cy)})`;
}

function parsePoints(raw: unknown): Array<[number, number]> {
  if (!Array.isArray(raw)) return [];
  const points: Array<[number, number]> = [];
  for (const pt of raw) {
    if (
      Array.isArray(pt) &&
      pt.length >= 2 &&
      typeof pt[0] === "number" &&
      typeof pt[1] === "number" &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1])
    ) {
      points.push([pt[0], pt[1]]);
    }
  }
  return points;
}

function buildPolylinePath(
  originX: number,
  originY: number,
  points: Array<[number, number]>,
  close = false,
): string {
  if (points.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < points.length; i++) {
    const px = round(originX + points[i][0]);
    const py = round(originY + points[i][1]);
    parts.push(`${i === 0 ? "M" : "L"}${px} ${py}`);
  }
  if (close) parts.push("Z");
  return parts.join(" ");
}

function buildSmoothFreedrawPath(
  originX: number,
  originY: number,
  points: Array<[number, number]>,
): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    const x = round(originX + points[0][0]);
    const y = round(originY + points[0][1]);
    return `M${x} ${y} L${round(x + 0.1)} ${y}`;
  }
  const firstX = round(originX + points[0][0]);
  const firstY = round(originY + points[0][1]);
  const parts: string[] = [`M${firstX} ${firstY}`];
  for (let i = 1; i < points.length - 1; i++) {
    const cx = originX + points[i][0];
    const cy = originY + points[i][1];
    const nx = (cx + originX + points[i + 1][0]) / 2;
    const ny = (cy + originY + points[i + 1][1]) / 2;
    parts.push(`Q${round(cx)} ${round(cy)} ${round(nx)} ${round(ny)}`);
  }
  const last = points[points.length - 1];
  parts.push(`L${round(originX + last[0])} ${round(originY + last[1])}`);
  return parts.join(" ");
}

function normalizeArrowhead(raw: unknown, fallback: ExcalidrawArrowhead): ExcalidrawArrowhead {
  if (raw === undefined) return fallback;
  if (raw === null || raw === "none") return null;
  if (
    raw === "arrow" ||
    raw === "triangle" ||
    raw === "bar" ||
    raw === "dot" ||
    raw === "diamond"
  ) {
    return raw;
  }
  if (typeof raw === "string" && raw.includes("triangle")) return "triangle";
  if (typeof raw === "string" && raw.includes("diamond")) return "diamond";
  if (typeof raw === "string" && raw.includes("circle")) return "dot";
  return "arrow";
}

function buildArrowheadGeometry(
  head: ExcalidrawArrowhead,
  tipX: number,
  tipY: number,
  fromX: number,
  fromY: number,
  strokeWidth: number,
): ExcalidrawArrowheadGeometry | undefined {
  if (!head) return undefined;
  const dx = tipX - fromX;
  const dy = tipY - fromY;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return undefined;
  const angle = Math.atan2(dy, dx);
  const size = Math.max(10, strokeWidth * 5.5);

  if (head === "dot") {
    return {
      kind: "circle",
      cx: round(tipX),
      cy: round(tipY),
      r: round(Math.max(3.5, strokeWidth * 2)),
      filled: true,
    };
  }

  if (head === "bar") {
    const perp = angle + Math.PI / 2;
    const half = size * 0.55;
    const x1 = round(tipX + Math.cos(perp) * half);
    const y1 = round(tipY + Math.sin(perp) * half);
    const x2 = round(tipX - Math.cos(perp) * half);
    const y2 = round(tipY - Math.sin(perp) * half);
    return { kind: "path", d: `M${x1} ${y1} L${x2} ${y2}`, filled: false };
  }

  if (head === "diamond") {
    const backX = tipX - Math.cos(angle) * size * 1.1;
    const backY = tipY - Math.sin(angle) * size * 1.1;
    const midX = (tipX + backX) / 2;
    const midY = (tipY + backY) / 2;
    const perp = angle + Math.PI / 2;
    const half = size * 0.45;
    const lx = round(midX + Math.cos(perp) * half);
    const ly = round(midY + Math.sin(perp) * half);
    const rx = round(midX - Math.cos(perp) * half);
    const ry = round(midY - Math.sin(perp) * half);
    return {
      kind: "path",
      d: `M${round(tipX)} ${round(tipY)} L${lx} ${ly} L${round(backX)} ${round(backY)} L${rx} ${ry} Z`,
      filled: true,
    };
  }

  const spread = Math.PI / 6;
  const leftX = round(tipX - Math.cos(angle - spread) * size);
  const leftY = round(tipY - Math.sin(angle - spread) * size);
  const rightX = round(tipX - Math.cos(angle + spread) * size);
  const rightY = round(tipY - Math.sin(angle + spread) * size);

  if (head === "triangle") {
    return {
      kind: "path",
      d: `M${round(tipX)} ${round(tipY)} L${leftX} ${leftY} L${rightX} ${rightY} Z`,
      filled: true,
    };
  }

  return {
    kind: "path",
    d: `M${leftX} ${leftY} L${round(tipX)} ${round(tipY)} L${rightX} ${rightY}`,
    filled: false,
  };
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  initialized: boolean;
}

function expandBounds(bounds: Bounds, x1: number, y1: number, x2: number, y2: number, pad = 0) {
  const loX = Math.min(x1, x2) - pad;
  const loY = Math.min(y1, y2) - pad;
  const hiX = Math.max(x1, x2) + pad;
  const hiY = Math.max(y1, y2) + pad;
  if (!bounds.initialized) {
    bounds.minX = loX;
    bounds.minY = loY;
    bounds.maxX = hiX;
    bounds.maxY = hiY;
    bounds.initialized = true;
  } else {
    bounds.minX = Math.min(bounds.minX, loX);
    bounds.minY = Math.min(bounds.minY, loY);
    bounds.maxX = Math.max(bounds.maxX, hiX);
    bounds.maxY = Math.max(bounds.maxY, hiY);
  }
}

function expandRotatedBox(
  bounds: Bounds,
  x: number,
  y: number,
  width: number,
  height: number,
  angle: number,
  pad = 0,
) {
  if (!Number.isFinite(angle) || Math.abs(angle) < 1e-6) {
    expandBounds(bounds, x, y, x + width, y + height, pad);
    return;
  }
  const cx = x + width / 2;
  const cy = y + height / 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const corners: Array<[number, number]> = [
    [x, y],
    [x + width, y],
    [x + width, y + height],
    [x, y + height],
  ];
  for (const [px, py] of corners) {
    const rx = cx + (px - cx) * cos - (py - cy) * sin;
    const ry = cy + (px - cx) * sin + (py - cy) * cos;
    expandBounds(bounds, rx, ry, rx, ry, pad);
  }
}

/**
 * Parse and validate an Excalidraw JSON string into a safe renderable [`ExcalidrawScene`].
 */
export function parseExcalidrawDocument(raw: string): ExcalidrawParseResult {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, error: "Excalidraw file is empty." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid Excalidraw JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Excalidraw document must be a JSON object." };
  }

  const doc = parsed as Record<string, unknown>;
  if (doc.type !== "excalidraw") {
    return {
      ok: false,
      error: `Unsupported diagram format (expected type "excalidraw").`,
    };
  }
  if (!Array.isArray(doc.elements)) {
    return {
      ok: false,
      error: 'Excalidraw document is missing an "elements" array.',
    };
  }

  const appState =
    doc.appState && typeof doc.appState === "object" && !Array.isArray(doc.appState)
      ? (doc.appState as Record<string, unknown>)
      : {};
  const files =
    doc.files && typeof doc.files === "object" && !Array.isArray(doc.files)
      ? (doc.files as Record<string, unknown>)
      : {};

  const backgroundColor = sanitizeCssColor(appState.viewBackgroundColor, "#ffffff");
  const version = finiteNumber(doc.version, 2);

  const bounds: Bounds = {
    minX: 0,
    minY: 0,
    maxX: 0,
    maxY: 0,
    initialized: false,
  };

  const nodes: ExcalidrawRenderNode[] = [];
  let deletedCount = 0;
  let unsupportedCount = 0;

  const limit = Math.min(doc.elements.length, MAX_ELEMENTS);
  for (let idx = 0; idx < limit; idx++) {
    const rawEl = doc.elements[idx];
    if (!rawEl || typeof rawEl !== "object" || Array.isArray(rawEl)) {
      unsupportedCount += 1;
      continue;
    }
    const el = rawEl as Record<string, unknown>;
    if (el.isDeleted === true) {
      deletedCount += 1;
      continue;
    }

    const type = typeof el.type === "string" ? el.type : "";
    const id =
      typeof el.id === "string" && el.id.trim().length > 0
        ? el.id.trim()
        : `el-${idx}`;
    const rawX = finiteNumber(el.x, 0);
    const rawY = finiteNumber(el.y, 0);
    const rawW = finiteNumber(el.width, 0);
    const rawH = finiteNumber(el.height, 0);
    const x = rawW < 0 ? rawX + rawW : rawX;
    const y = rawH < 0 ? rawY + rawH : rawY;
    const width = Math.abs(rawW);
    const height = Math.abs(rawH);
    const angle = finiteNumber(el.angle, 0);
    const opacity = round(clamp(finiteNumber(el.opacity, 100), 0, 100) / 100);
    const stroke = sanitizeCssColor(el.strokeColor, "#1e1e1e");
    const fill = sanitizeCssColor(el.backgroundColor, "transparent");
    const fillOpacity = fillOpacityFor(el.fillStyle, fill);
    const strokeWidth = round(clamp(finiteNumber(el.strokeWidth, 2), 0.5, 24));
    const strokeDasharray = dashArrayFor(el.strokeStyle, strokeWidth);

    switch (type) {
      case "rectangle": {
        const hasRoundness =
          el.roundness !== null && el.roundness !== undefined && el.roundness !== false;
        const rx = hasRoundness
          ? round(Math.min(width, height) * 0.14)
          : 0;
        const transform = rotationTransform(angle, x + width / 2, y + height / 2);
        nodes.push({
          kind: "rectangle",
          id,
          x: round(x),
          y: round(y),
          width: round(width),
          height: round(height),
          rx,
          stroke,
          fill: fillOpacity > 0 ? fill : "none",
          fillOpacity,
          strokeWidth,
          strokeDasharray,
          opacity,
          transform,
        });
        expandRotatedBox(bounds, x, y, width, height, angle, strokeWidth);
        break;
      }

      case "ellipse": {
        const cx = x + width / 2;
        const cy = y + height / 2;
        const rx = width / 2;
        const ry = height / 2;
        const transform = rotationTransform(angle, cx, cy);
        nodes.push({
          kind: "ellipse",
          id,
          cx: round(cx),
          cy: round(cy),
          rx: round(rx),
          ry: round(ry),
          stroke,
          fill: fillOpacity > 0 ? fill : "none",
          fillOpacity,
          strokeWidth,
          strokeDasharray,
          opacity,
          transform,
        });
        expandRotatedBox(bounds, x, y, width, height, angle, strokeWidth);
        break;
      }

      case "diamond": {
        const cx = x + width / 2;
        const cy = y + height / 2;
        const pts = [
          `${round(cx)},${round(y)}`,
          `${round(x + width)},${round(cy)}`,
          `${round(cx)},${round(y + height)}`,
          `${round(x)},${round(cy)}`,
        ].join(" ");
        const transform = rotationTransform(angle, cx, cy);
        nodes.push({
          kind: "diamond",
          id,
          points: pts,
          stroke,
          fill: fillOpacity > 0 ? fill : "none",
          fillOpacity,
          strokeWidth,
          strokeDasharray,
          opacity,
          transform,
        });
        expandRotatedBox(bounds, x, y, width, height, angle, strokeWidth);
        break;
      }

      case "line": {
        const points = parsePoints(el.points);
        if (points.length < 2) {
          unsupportedCount += 1;
          break;
        }
        const first = points[0];
        const last = points[points.length - 1];
        const isClosed =
          points.length >= 3 &&
          Math.hypot(last[0] - first[0], last[1] - first[1]) < 1;
        const pBounds: Bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, initialized: false };
        for (const [dx, dy] of points) {
          expandBounds(pBounds, rawX + dx, rawY + dy, rawX + dx, rawY + dy);
        }
        const cx = (pBounds.minX + pBounds.maxX) / 2;
        const cy = (pBounds.minY + pBounds.maxY) / 2;
        const transform = rotationTransform(angle, cx, cy);
        nodes.push({
          kind: "line",
          id,
          d: buildPolylinePath(rawX, rawY, points, isClosed),
          stroke,
          fill: isClosed && fillOpacity > 0 ? fill : "none",
          fillOpacity: isClosed ? fillOpacity : 0,
          strokeWidth,
          strokeDasharray,
          opacity,
          transform,
        });
        expandRotatedBox(
          bounds,
          pBounds.minX,
          pBounds.minY,
          pBounds.maxX - pBounds.minX,
          pBounds.maxY - pBounds.minY,
          angle,
          strokeWidth,
        );
        break;
      }

      case "arrow": {
        const points = parsePoints(el.points);
        if (points.length < 2) {
          unsupportedCount += 1;
          break;
        }
        const pBounds: Bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, initialized: false };
        for (const [dx, dy] of points) {
          expandBounds(pBounds, rawX + dx, rawY + dy, rawX + dx, rawY + dy);
        }
        const cx = (pBounds.minX + pBounds.maxX) / 2;
        const cy = (pBounds.minY + pBounds.maxY) / 2;
        const transform = rotationTransform(angle, cx, cy);

        const startKind = normalizeArrowhead(el.startArrowhead, null);
        const endKind = normalizeArrowhead(el.endArrowhead, "arrow");

        const p0 = points[0];
        const p1 = points[1];
        const pPrev = points[points.length - 2];
        const pLast = points[points.length - 1];

        const startHead = buildArrowheadGeometry(
          startKind,
          rawX + p0[0],
          rawY + p0[1],
          rawX + p1[0],
          rawY + p1[1],
          strokeWidth,
        );
        const endHead = buildArrowheadGeometry(
          endKind,
          rawX + pLast[0],
          rawY + pLast[1],
          rawX + pPrev[0],
          rawY + pPrev[1],
          strokeWidth,
        );

        nodes.push({
          kind: "arrow",
          id,
          d: buildPolylinePath(rawX, rawY, points, false),
          startHead,
          endHead,
          stroke,
          strokeWidth,
          strokeDasharray,
          opacity,
          transform,
        });
        expandRotatedBox(
          bounds,
          pBounds.minX,
          pBounds.minY,
          pBounds.maxX - pBounds.minX,
          pBounds.maxY - pBounds.minY,
          angle,
          Math.max(12, strokeWidth * 6),
        );
        break;
      }

      case "freedraw": {
        const points = parsePoints(el.points);
        if (points.length === 0) {
          unsupportedCount += 1;
          break;
        }
        const pBounds: Bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, initialized: false };
        for (const [dx, dy] of points) {
          expandBounds(pBounds, rawX + dx, rawY + dy, rawX + dx, rawY + dy);
        }
        const cx = (pBounds.minX + pBounds.maxX) / 2;
        const cy = (pBounds.minY + pBounds.maxY) / 2;
        const transform = rotationTransform(angle, cx, cy);
        nodes.push({
          kind: "freedraw",
          id,
          d: buildSmoothFreedrawPath(rawX, rawY, points),
          stroke,
          strokeWidth,
          opacity,
          transform,
        });
        expandRotatedBox(
          bounds,
          pBounds.minX,
          pBounds.minY,
          pBounds.maxX - pBounds.minX,
          pBounds.maxY - pBounds.minY,
          angle,
          strokeWidth,
        );
        break;
      }

      case "text": {
        const rawText = typeof el.text === "string" ? el.text : "";
        const lines = rawText.replace(/\r\n/g, "\n").split("\n");
        const fontSize = round(clamp(finiteNumber(el.fontSize, 20), 6, 200));
        const lineHeightRatio = clamp(finiteNumber(el.lineHeight, 1.25), 0.8, 3);
        const lineHeightPx = round(fontSize * lineHeightRatio);
        const textAlign =
          el.textAlign === "center" || el.textAlign === "right" ? el.textAlign : "left";
        const verticalAlign =
          el.verticalAlign === "middle" || el.verticalAlign === "bottom"
            ? el.verticalAlign
            : "top";

        const maxLineLen = Math.max(1, ...lines.map((l) => l.length));
        const estWidth = width > 0 ? width : maxLineLen * fontSize * 0.6;
        const totalTextHeight = lines.length * lineHeightPx;
        const estHeight = height > 0 ? height : totalTextHeight;

        const textAnchor: "start" | "middle" | "end" =
          textAlign === "center" ? "middle" : textAlign === "right" ? "end" : "start";
        const anchorX =
          textAlign === "center"
            ? x + estWidth / 2
            : textAlign === "right"
              ? x + estWidth
              : x;

        let startY: number;
        if (verticalAlign === "middle") {
          startY = y + (estHeight - totalTextHeight) / 2 + fontSize * 0.88;
        } else if (verticalAlign === "bottom") {
          startY = y + estHeight - totalTextHeight + fontSize * 0.88;
        } else {
          startY = y + fontSize * 0.88;
        }

        const transform = rotationTransform(angle, x + estWidth / 2, y + estHeight / 2);
        nodes.push({
          kind: "text",
          id,
          x: round(anchorX),
          y: round(startY),
          lines,
          fontSize,
          lineHeightPx,
          fontFamily: fontFamilyFor(el.fontFamily),
          textAnchor,
          fill: stroke,
          opacity,
          transform,
        });
        expandRotatedBox(bounds, x, y, estWidth, estHeight, angle, 4);
        break;
      }

      case "frame": {
        const name =
          typeof el.name === "string" && el.name.trim().length > 0
            ? el.name.trim()
            : "Frame";
        const transform = rotationTransform(angle, x + width / 2, y + height / 2);
        nodes.push({
          kind: "frame",
          id,
          x: round(x),
          y: round(y),
          width: round(width),
          height: round(height),
          name,
          stroke: sanitizeCssColor(el.strokeColor, "#8a8a8a"),
          opacity,
          transform,
        });
        expandRotatedBox(bounds, x, y - 20, width, height + 20, angle, 4);
        break;
      }

      case "image": {
        const fileId = typeof el.fileId === "string" ? el.fileId : "";
        const fileEntry =
          fileId && files[fileId] && typeof files[fileId] === "object"
            ? (files[fileId] as Record<string, unknown>)
            : null;
        const rawUrl = fileEntry?.dataURL;
        const safe = isSafeExcalidrawImageDataUrl(rawUrl);
        const transform = rotationTransform(angle, x + width / 2, y + height / 2);
        nodes.push({
          kind: "image",
          id,
          x: round(x),
          y: round(y),
          width: round(width),
          height: round(height),
          href: safe ? rawUrl.trim() : null,
          safe,
          opacity,
          transform,
        });
        expandRotatedBox(bounds, x, y, width, height, angle, 2);
        break;
      }

      default:
        unsupportedCount += 1;
        break;
    }
  }

  const viewBox: ExcalidrawViewBox = bounds.initialized
    ? {
        x: round(bounds.minX - SCENE_PADDING),
        y: round(bounds.minY - SCENE_PADDING),
        width: round(Math.max(40, bounds.maxX - bounds.minX + SCENE_PADDING * 2)),
        height: round(Math.max(40, bounds.maxY - bounds.minY + SCENE_PADDING * 2)),
      }
    : DEFAULT_EMPTY_VIEWBOX;

  return {
    ok: true,
    scene: {
      version,
      backgroundColor,
      viewBox,
      nodes,
      elementCount: nodes.length,
      deletedCount,
      unsupportedCount,
      isEmpty: nodes.length === 0,
    },
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function serializeArrowhead(
  head: ExcalidrawArrowheadGeometry | undefined,
  stroke: string,
  strokeWidth: number,
): string {
  if (!head) return "";
  if (head.kind === "circle") {
    return `<circle cx="${head.cx}" cy="${head.cy}" r="${head.r}" fill="${escapeXml(stroke)}" stroke="none" />`;
  }
  const fill = head.filled ? escapeXml(stroke) : "none";
  return `<path d="${escapeXml(head.d ?? "")}" fill="${fill}" stroke="${escapeXml(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" />`;
}

/**
 * Serialize a parsed [`ExcalidrawScene`] into a standalone, strictly XML-escaped
 * read-only SVG string (zero `<script>`, zero `on*` handlers, zero external URLs).
 */
export function renderExcalidrawSvg(
  scene: ExcalidrawScene,
  options?: { background?: string },
): string {
  const { x, y, width, height } = scene.viewBox;
  const bg = sanitizeCssColor(options?.background ?? scene.backgroundColor, "#ffffff");
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${width} ${height}" width="${width}" height="${height}" role="img">`,
  ];

  if (bg !== "transparent" && bg !== "none") {
    parts.push(
      `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${escapeXml(bg)}" />`,
    );
  }

  for (const node of scene.nodes) {
    const transformAttr = node.transform ? ` transform="${escapeXml(node.transform)}"` : "";
    const opacityAttr = node.opacity < 1 ? ` opacity="${node.opacity}"` : "";

    switch (node.kind) {
      case "rectangle": {
        const dash = node.strokeDasharray ? ` stroke-dasharray="${escapeXml(node.strokeDasharray)}"` : "";
        const fillOp = node.fill !== "none" && node.fillOpacity < 1 ? ` fill-opacity="${node.fillOpacity}"` : "";
        parts.push(
          `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="${node.rx}" ry="${node.rx}" fill="${escapeXml(node.fill)}"${fillOp} stroke="${escapeXml(node.stroke)}" stroke-width="${node.strokeWidth}"${dash}${opacityAttr}${transformAttr} />`,
        );
        break;
      }
      case "ellipse": {
        const dash = node.strokeDasharray ? ` stroke-dasharray="${escapeXml(node.strokeDasharray)}"` : "";
        const fillOp = node.fill !== "none" && node.fillOpacity < 1 ? ` fill-opacity="${node.fillOpacity}"` : "";
        parts.push(
          `<ellipse cx="${node.cx}" cy="${node.cy}" rx="${node.rx}" ry="${node.ry}" fill="${escapeXml(node.fill)}"${fillOp} stroke="${escapeXml(node.stroke)}" stroke-width="${node.strokeWidth}"${dash}${opacityAttr}${transformAttr} />`,
        );
        break;
      }
      case "diamond": {
        const dash = node.strokeDasharray ? ` stroke-dasharray="${escapeXml(node.strokeDasharray)}"` : "";
        const fillOp = node.fill !== "none" && node.fillOpacity < 1 ? ` fill-opacity="${node.fillOpacity}"` : "";
        parts.push(
          `<polygon points="${escapeXml(node.points)}" fill="${escapeXml(node.fill)}"${fillOp} stroke="${escapeXml(node.stroke)}" stroke-width="${node.strokeWidth}" stroke-linejoin="round"${dash}${opacityAttr}${transformAttr} />`,
        );
        break;
      }
      case "line": {
        const dash = node.strokeDasharray ? ` stroke-dasharray="${escapeXml(node.strokeDasharray)}"` : "";
        const fillOp = node.fill !== "none" && node.fillOpacity < 1 ? ` fill-opacity="${node.fillOpacity}"` : "";
        parts.push(
          `<path d="${escapeXml(node.d)}" fill="${escapeXml(node.fill)}"${fillOp} stroke="${escapeXml(node.stroke)}" stroke-width="${node.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dash}${opacityAttr}${transformAttr} />`,
        );
        break;
      }
      case "arrow": {
        const dash = node.strokeDasharray ? ` stroke-dasharray="${escapeXml(node.strokeDasharray)}"` : "";
        parts.push(
          `<g${opacityAttr}${transformAttr}><path d="${escapeXml(node.d)}" fill="none" stroke="${escapeXml(node.stroke)}" stroke-width="${node.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dash} />${serializeArrowhead(node.startHead, node.stroke, node.strokeWidth)}${serializeArrowhead(node.endHead, node.stroke, node.strokeWidth)}</g>`,
        );
        break;
      }
      case "freedraw": {
        parts.push(
          `<path d="${escapeXml(node.d)}" fill="none" stroke="${escapeXml(node.stroke)}" stroke-width="${node.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${opacityAttr}${transformAttr} />`,
        );
        break;
      }
      case "text": {
        const tspans = node.lines
          .map(
            (line, idx) =>
              `<tspan x="${node.x}" y="${round(node.y + idx * node.lineHeightPx)}">${escapeXml(line || " ")}</tspan>`,
          )
          .join("");
        parts.push(
          `<text x="${node.x}" y="${node.y}" fill="${escapeXml(node.fill)}" font-size="${node.fontSize}" font-family="${escapeXml(node.fontFamily)}" text-anchor="${node.textAnchor}" xml:space="preserve"${opacityAttr}${transformAttr}>${tspans}</text>`,
        );
        break;
      }
      case "frame": {
        parts.push(
          `<g${opacityAttr}${transformAttr}><text x="${node.x}" y="${round(node.y - 6)}" fill="${escapeXml(node.stroke)}" font-size="12" font-family="ui-sans-serif, system-ui, sans-serif">${escapeXml(node.name)}</text><rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="6" fill="none" stroke="${escapeXml(node.stroke)}" stroke-width="1.5" stroke-dasharray="6 4" /></g>`,
        );
        break;
      }
      case "image": {
        if (node.safe && node.href) {
          parts.push(
            `<image x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" href="${escapeXml(node.href)}" preserveAspectRatio="xMidYMid meet"${opacityAttr}${transformAttr} />`,
          );
        } else {
          parts.push(
            `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="4" fill="none" stroke="#999999" stroke-width="1.5" stroke-dasharray="4 4"${opacityAttr}${transformAttr} />`,
          );
        }
        break;
      }
    }
  }

  parts.push("</svg>");
  return parts.join("");
}
