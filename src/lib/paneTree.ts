/**
 * Immutable binary split-anything pane tree for TerminalX workbench layouts.
 *
 * Supports arbitrary nested horizontal/vertical splits of any pane kind
 * (`chat`, `terminal`, `diff`, `editor`, `browser`, `preview`), drag-resize
 * ratio clamping, directional focus navigation (`left` / `right` / `up` / `down`),
 * pane swapping, zoom/maximize toggling, close-with-sibling-promotion, and
 * versioned JSON serialization/validation.
 *
 * Directional geometry selection is adapted from MIT-licensed work
 * (Copyright (c) 2026 Nick, MIT License).
 */

export const PANE_KINDS = [
  "chat",
  "terminal",
  "diff",
  "editor",
  "browser",
  "preview",
] as const;

export type PaneKind = (typeof PANE_KINDS)[number];

/**
 * Split axis for a binary split node:
 * - `"horizontal"`: `first` on the left, `second` on the right (vertical divider).
 * - `"vertical"`: `first` on top, `second` on the bottom (horizontal divider).
 */
export type SplitDirection = "horizontal" | "vertical";

export type FocusDirection = "left" | "right" | "up" | "down";

export interface PaneLeafNode {
  readonly type: "leaf";
  readonly id: string;
  readonly kind: PaneKind;
  readonly title?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface PaneSplitNode {
  readonly type: "split";
  readonly id: string;
  readonly direction: SplitDirection;
  /** Fraction [MIN_SPLIT_RATIO..MAX_SPLIT_RATIO] allocated to `first`. */
  readonly ratio: number;
  readonly first: PaneNode;
  readonly second: PaneNode;
}

export type PaneNode = PaneLeafNode | PaneSplitNode;

export interface PaneTreeState {
  readonly root: PaneNode;
  readonly focusedPaneId: string;
  readonly zoomedPaneId: string | null;
}

export interface PaneRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PositionedPaneLeaf {
  readonly leaf: PaneLeafNode;
  readonly rect: PaneRect;
}

export interface SplitBounds {
  readonly minRatio?: number;
  readonly maxRatio?: number;
}

export interface SplitPaneOptions {
  /** Place the new pane before or after the target pane (default: `"after"`). */
  readonly position?: "before" | "after";
  /** Initial split ratio for `first` (default: `0.5`). */
  readonly ratio?: number;
  /** Explicit split node ID (default: generated UUID / deterministic fallback). */
  readonly splitId?: string;
  /** Focus the newly inserted pane (default: `true`). */
  readonly focusNew?: boolean;
}

export const MIN_SPLIT_RATIO = 0.1;
export const MAX_SPLIT_RATIO = 0.9;
export const DEFAULT_SPLIT_RATIO = 0.5;
export const PANE_TREE_SCHEMA_VERSION = 1;
const MAX_TREE_DEPTH = 32;

const VALID_PANE_KINDS: ReadonlySet<string> = new Set(PANE_KINDS);

function generateId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Clamp a split ratio into `[minRatio, maxRatio]`, falling back to `0.5` for non-finite inputs. */
export function clampSplitRatio(ratio: number, bounds?: SplitBounds): number {
  const rawMin = bounds?.minRatio ?? MIN_SPLIT_RATIO;
  const rawMax = bounds?.maxRatio ?? MAX_SPLIT_RATIO;
  const min = Number.isFinite(rawMin) ? Math.max(0.05, Math.min(0.49, rawMin)) : MIN_SPLIT_RATIO;
  const max = Number.isFinite(rawMax) ? Math.min(0.95, Math.max(0.51, rawMax)) : MAX_SPLIT_RATIO;
  if (!Number.isFinite(ratio)) {
    return DEFAULT_SPLIT_RATIO;
  }
  return Math.min(max, Math.max(min, ratio));
}

/** Construct an immutable leaf pane node. */
export function createPaneLeaf(
  id: string,
  kind: PaneKind,
  options?: { title?: string; payload?: Record<string, unknown> },
): PaneLeafNode {
  return {
    type: "leaf",
    id,
    kind,
    ...(options?.title !== undefined ? { title: options.title } : {}),
    ...(options?.payload !== undefined ? { payload: { ...options.payload } } : {}),
  };
}

/** Construct an initial single-pane tree state. */
export function createPaneTree(initialLeaf: PaneLeafNode): PaneTreeState {
  return {
    root: initialLeaf,
    focusedPaneId: initialLeaf.id,
    zoomedPaneId: null,
  };
}

/** Return all leaves in pre-order (left/top first). */
export function getPaneLeaves(node: PaneNode): PaneLeafNode[] {
  if (node.type === "leaf") return [node];
  return [...getPaneLeaves(node.first), ...getPaneLeaves(node.second)];
}

/** Return all leaf IDs in pre-order. */
export function getPaneLeafIds(node: PaneNode): string[] {
  if (node.type === "leaf") return [node.id];
  return [...getPaneLeafIds(node.first), ...getPaneLeafIds(node.second)];
}

/** Count total leaves in the tree. */
export function countPaneLeaves(node: PaneNode): number {
  if (node.type === "leaf") return 1;
  return countPaneLeaves(node.first) + countPaneLeaves(node.second);
}

/** Return the first (leftmost/topmost) leaf ID in a subtree. */
export function firstPaneLeafId(node: PaneNode): string {
  return node.type === "leaf" ? node.id : firstPaneLeafId(node.first);
}

/** Find a leaf by ID anywhere in the tree. */
export function findPaneLeaf(node: PaneNode, paneId: string): PaneLeafNode | null {
  if (node.type === "leaf") {
    return node.id === paneId ? node : null;
  }
  return findPaneLeaf(node.first, paneId) ?? findPaneLeaf(node.second, paneId);
}

/** Find a split node by ID anywhere in the tree. */
export function findSplitNode(node: PaneNode, splitId: string): PaneSplitNode | null {
  if (node.type === "leaf") return null;
  if (node.id === splitId) return node;
  return findSplitNode(node.first, splitId) ?? findSplitNode(node.second, splitId);
}

/**
 * Split `targetPaneId` along `direction`, inserting `newPane` as its sibling.
 * Returns the original `state` unchanged if `targetPaneId` does not exist or `newPane.id`
 * already exists in the tree.
 */
export function splitPane(
  state: PaneTreeState,
  targetPaneId: string,
  direction: SplitDirection,
  newPane: PaneLeafNode,
  options?: SplitPaneOptions,
): PaneTreeState {
  if (findPaneLeaf(state.root, newPane.id)) {
    return state;
  }
  const position = options?.position ?? "after";
  const ratio = clampSplitRatio(options?.ratio ?? DEFAULT_SPLIT_RATIO);
  const splitId = options?.splitId ?? generateId("split");
  const focusNew = options?.focusNew ?? true;

  let inserted = false;
  const replace = (node: PaneNode): PaneNode => {
    if (node.type === "leaf") {
      if (node.id !== targetPaneId) return node;
      inserted = true;
      return {
        type: "split",
        id: splitId,
        direction,
        ratio,
        first: position === "before" ? newPane : node,
        second: position === "before" ? node : newPane,
      };
    }
    const nextFirst = replace(node.first);
    const nextSecond = nextFirst === node.first ? replace(node.second) : node.second;
    if (nextFirst === node.first && nextSecond === node.second) {
      return node;
    }
    return {
      ...node,
      first: nextFirst,
      second: nextSecond,
    };
  };

  const nextRoot = replace(state.root);
  if (!inserted) return state;

  return {
    root: nextRoot,
    focusedPaneId: focusNew ? newPane.id : state.focusedPaneId,
    zoomedPaneId: null,
  };
}

/** Update the ratio of a split node, clamped to valid bounds. */
export function resizeSplit(
  state: PaneTreeState,
  splitId: string,
  ratio: number,
  bounds?: SplitBounds,
): PaneTreeState {
  const clamped = clampSplitRatio(ratio, bounds);
  let changed = false;

  const update = (node: PaneNode): PaneNode => {
    if (node.type === "leaf") return node;
    if (node.id === splitId) {
      if (Math.abs(node.ratio - clamped) < 1e-9) return node;
      changed = true;
      return { ...node, ratio: clamped };
    }
    const nextFirst = update(node.first);
    const nextSecond = update(node.second);
    if (nextFirst === node.first && nextSecond === node.second) {
      return node;
    }
    return { ...node, first: nextFirst, second: nextSecond };
  };

  const nextRoot = update(state.root);
  return changed ? { ...state, root: nextRoot } : state;
}

function findSiblingFallbackLeafId(node: PaneNode, targetId: string): string | null {
  if (node.type === "leaf") return null;
  if (node.first.type === "leaf" && node.first.id === targetId) {
    return firstPaneLeafId(node.second);
  }
  if (node.second.type === "leaf" && node.second.id === targetId) {
    return firstPaneLeafId(node.first);
  }
  return (
    findSiblingFallbackLeafId(node.first, targetId) ??
    findSiblingFallbackLeafId(node.second, targetId)
  );
}

function removeLeafPromoteSibling(node: PaneNode, paneId: string): PaneNode | null {
  if (node.type === "leaf") {
    return node.id === paneId ? null : node;
  }
  const nextFirst = removeLeafPromoteSibling(node.first, paneId);
  if (nextFirst === null) {
    return node.second;
  }
  const nextSecond = removeLeafPromoteSibling(node.second, paneId);
  if (nextSecond === null) {
    return nextFirst;
  }
  if (nextFirst === node.first && nextSecond === node.second) {
    return node;
  }
  return {
    ...node,
    first: nextFirst,
    second: nextSecond,
  };
}

/**
 * Close a pane leaf and promote its sibling subtree in place of the parent split.
 *
 * Returns `null` when closing the last remaining leaf in the tree.
 * Returns `state` unchanged when `paneId` is not present.
 */
export function closePane(state: PaneTreeState, paneId: string): PaneTreeState | null {
  if (!findPaneLeaf(state.root, paneId)) {
    return state;
  }
  const siblingFocus = findSiblingFallbackLeafId(state.root, paneId);
  const nextRoot = removeLeafPromoteSibling(state.root, paneId);
  if (nextRoot === null) {
    return null;
  }

  const nextFocused =
    state.focusedPaneId === paneId
      ? (siblingFocus ?? firstPaneLeafId(nextRoot))
      : state.focusedPaneId;

  const remainingLeaves = countPaneLeaves(nextRoot);
  const nextZoomed =
    remainingLeaves <= 1 || state.zoomedPaneId === paneId
      ? null
      : state.zoomedPaneId;

  return {
    root: nextRoot,
    focusedPaneId: nextFocused,
    zoomedPaneId: nextZoomed,
  };
}

/**
 * Swap two leaves anywhere in the tree while preserving split structure, ratios,
 * and focus/zoom identities.
 */
export function swapPanes(
  state: PaneTreeState,
  paneIdA: string,
  paneIdB: string,
): PaneTreeState {
  if (paneIdA === paneIdB) return state;
  const leafA = findPaneLeaf(state.root, paneIdA);
  const leafB = findPaneLeaf(state.root, paneIdB);
  if (!leafA || !leafB) return state;

  const swap = (node: PaneNode): PaneNode => {
    if (node.type === "leaf") {
      if (node.id === paneIdA) return leafB;
      if (node.id === paneIdB) return leafA;
      return node;
    }
    const nextFirst = swap(node.first);
    const nextSecond = swap(node.second);
    if (nextFirst === node.first && nextSecond === node.second) {
      return node;
    }
    return { ...node, first: nextFirst, second: nextSecond };
  };

  return {
    ...state,
    root: swap(state.root),
  };
}

/** Focus an existing pane leaf. Focusing a different pane while zoomed exits zoom. */
export function focusPane(state: PaneTreeState, paneId: string): PaneTreeState {
  if (!findPaneLeaf(state.root, paneId)) {
    return state;
  }
  const nextZoomed =
    state.zoomedPaneId && state.zoomedPaneId !== paneId ? null : state.zoomedPaneId;
  if (state.focusedPaneId === paneId && state.zoomedPaneId === nextZoomed) {
    return state;
  }
  return {
    ...state,
    focusedPaneId: paneId,
    zoomedPaneId: nextZoomed,
  };
}

/**
 * Toggle maximize/zoom for `paneId` (defaulting to the currently focused pane).
 * If only one pane exists, zoom remains `null`.
 */
export function toggleZoomPane(state: PaneTreeState, paneId?: string): PaneTreeState {
  const targetId = paneId ?? state.focusedPaneId;
  if (!findPaneLeaf(state.root, targetId)) {
    return state;
  }
  if (countPaneLeaves(state.root) <= 1) {
    return state.zoomedPaneId === null ? state : { ...state, zoomedPaneId: null };
  }
  if (state.zoomedPaneId === targetId) {
    return { ...state, zoomedPaneId: null };
  }
  return {
    ...state,
    focusedPaneId: targetId,
    zoomedPaneId: targetId,
  };
}

/** Compute normalized `[0..1]` bounding rectangles for every leaf in the tree. */
export function computePaneRects(
  node: PaneNode,
  rect: PaneRect = { x: 0, y: 0, width: 1, height: 1 },
): PositionedPaneLeaf[] {
  if (node.type === "leaf") {
    return [{ leaf: node, rect }];
  }
  const ratio = clampSplitRatio(node.ratio);
  if (node.direction === "horizontal") {
    const firstWidth = rect.width * ratio;
    return [
      ...computePaneRects(node.first, {
        x: rect.x,
        y: rect.y,
        width: firstWidth,
        height: rect.height,
      }),
      ...computePaneRects(node.second, {
        x: rect.x + firstWidth,
        y: rect.y,
        width: rect.width - firstWidth,
        height: rect.height,
      }),
    ];
  }
  const firstHeight = rect.height * ratio;
  return [
    ...computePaneRects(node.first, {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: firstHeight,
    }),
    ...computePaneRects(node.second, {
      x: rect.x,
      y: rect.y + firstHeight,
      width: rect.width,
      height: rect.height - firstHeight,
    }),
  ];
}

function rangeOverlap(a0: number, a1: number, b0: number, b1: number): number {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/**
 * Find the geometrically adjacent pane leaf in `direction` (`left`/`right`/`up`/`down`),
 * preferring panes that overlap on the perpendicular axis and have the smallest edge gap.
 */
export function findDirectionalNeighbor(
  root: PaneNode,
  fromPaneId: string,
  direction: FocusDirection,
): string | null {
  const positioned = computePaneRects(root);
  const current = positioned.find((entry) => entry.leaf.id === fromPaneId);
  if (!current) return null;

  const c = current.rect;
  const eps = 1e-6;
  let best: { id: string; hit: number; gap: number; overlap: number } | null = null;

  for (const candidate of positioned) {
    if (candidate.leaf.id === fromPaneId) continue;
    const r = candidate.rect;
    let gap = Number.POSITIVE_INFINITY;
    let overlap = 0;

    if (direction === "left" && r.x + r.width <= c.x + eps) {
      gap = Math.max(0, c.x - (r.x + r.width));
      overlap = rangeOverlap(c.y, c.y + c.height, r.y, r.y + r.height);
    } else if (direction === "right" && r.x >= c.x + c.width - eps) {
      gap = Math.max(0, r.x - (c.x + c.width));
      overlap = rangeOverlap(c.y, c.y + c.height, r.y, r.y + r.height);
    } else if (direction === "up" && r.y + r.height <= c.y + eps) {
      gap = Math.max(0, c.y - (r.y + r.height));
      overlap = rangeOverlap(c.x, c.x + c.width, r.x, r.x + r.width);
    } else if (direction === "down" && r.y >= c.y + c.height - eps) {
      gap = Math.max(0, r.y - (c.y + c.height));
      overlap = rangeOverlap(c.x, c.x + c.width, r.x, r.x + r.width);
    } else {
      continue;
    }

    const hit = overlap > eps ? 0 : 1;
    if (
      !best ||
      hit < best.hit ||
      (hit === best.hit && gap < best.gap - eps) ||
      (hit === best.hit && Math.abs(gap - best.gap) <= eps && overlap > best.overlap)
    ) {
      best = { id: candidate.leaf.id, hit, gap, overlap };
    }
  }

  return best?.id ?? null;
}

/** Move focus to the adjacent pane in `direction` (`left`/`right`/`up`/`down`). */
export function focusInDirection(
  state: PaneTreeState,
  direction: FocusDirection,
): PaneTreeState {
  const neighborId = findDirectionalNeighbor(state.root, state.focusedPaneId, direction);
  if (!neighborId) return state;
  return focusPane(state, neighborId);
}

interface SerializedPaneTreeEnvelope {
  readonly version: typeof PANE_TREE_SCHEMA_VERSION;
  readonly root: PaneNode;
  readonly focusedPaneId: string;
  readonly zoomedPaneId: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate and normalize an untrusted JSON value into a safe immutable `PaneNode`. */
export function validatePaneNode(
  value: unknown,
  seenLeafIds: Set<string> = new Set(),
  seenSplitIds: Set<string> = new Set(),
  depth = 0,
): PaneNode | null {
  if (depth > MAX_TREE_DEPTH || !isPlainRecord(value)) {
    return null;
  }
  const { type, id } = value;
  if (typeof id !== "string" || id.trim().length === 0 || id.length > 256) {
    return null;
  }

  if (type === "leaf") {
    const kind = value.kind;
    if (typeof kind !== "string" || !VALID_PANE_KINDS.has(kind)) {
      return null;
    }
    if (seenLeafIds.has(id)) {
      return null;
    }
    seenLeafIds.add(id);

    const title = typeof value.title === "string" ? value.title : undefined;
    const payload = isPlainRecord(value.payload) ? { ...value.payload } : undefined;
    return createPaneLeaf(id, kind as PaneKind, { title, payload });
  }

  if (type === "split") {
    const direction = value.direction;
    if (direction !== "horizontal" && direction !== "vertical") {
      return null;
    }
    if (typeof value.ratio !== "number" || !Number.isFinite(value.ratio)) {
      return null;
    }
    if (seenSplitIds.has(id)) {
      return null;
    }
    seenSplitIds.add(id);

    const first = validatePaneNode(value.first, seenLeafIds, seenSplitIds, depth + 1);
    const second = validatePaneNode(value.second, seenLeafIds, seenSplitIds, depth + 1);
    if (!first || !second) {
      return null;
    }
    return {
      type: "split",
      id,
      direction,
      ratio: clampSplitRatio(value.ratio),
      first,
      second,
    };
  }

  return null;
}

/** Serialize a `PaneTreeState` to a versioned JSON string. */
export function serializePaneTree(state: PaneTreeState): string {
  const envelope: SerializedPaneTreeEnvelope = {
    version: PANE_TREE_SCHEMA_VERSION,
    root: state.root,
    focusedPaneId: state.focusedPaneId,
    zoomedPaneId: state.zoomedPaneId,
  };
  return JSON.stringify(envelope);
}

/** Parse and validate a serialized `PaneTreeState` JSON string, returning `null` if invalid. */
export function deserializePaneTree(json: string): PaneTreeState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.version !== PANE_TREE_SCHEMA_VERSION) {
    return null;
  }
  const root = validatePaneNode(parsed.root);
  if (!root) {
    return null;
  }
  const focusedRaw = typeof parsed.focusedPaneId === "string" ? parsed.focusedPaneId : "";
  const focusedPaneId = findPaneLeaf(root, focusedRaw) ? focusedRaw : firstPaneLeafId(root);
  const zoomedRaw = typeof parsed.zoomedPaneId === "string" ? parsed.zoomedPaneId : null;
  const zoomedPaneId =
    countPaneLeaves(root) > 1 && zoomedRaw && findPaneLeaf(root, zoomedRaw)
      ? zoomedRaw
      : null;

  return {
    root,
    focusedPaneId,
    zoomedPaneId,
  };
}
