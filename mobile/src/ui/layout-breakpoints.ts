/**
 * PRO-643: Adaptive viewport breakpoint classification for iPad / Landscape
 * two-column master-detail layouts (`width >= 768`) vs phone compact layouts.
 *
 * Pure geometry helpers with zero React Native runtime import so Node/Vitest
 * suites and non-UI consumers can import it without mocking `react-native`.
 */
import { useMemo } from "react";

/** Minimum logical width (dp/pt) at which foldable phones (Pixel Fold, Z Fold, Surface Duo, iPhone Duo) activate split layout. */
export const FOLDABLE_SPLIT_MIN_WIDTH = 600;
/** Minimum logical height (dp/pt) for app split layout so narrow phone landscape (~440pt tall) stays compact. */
export const MIN_SPLIT_HEIGHT = 480;
/** Minimum logical width (dp/pt) at which the tablet two-column split layout activates. */
export const SPLIT_VIEW_MIN_WIDTH = 768;
/** Minimum logical width for the wide desktop-class three-pane / expanded split tier. */
export const WIDE_SPLIT_MIN_WIDTH = 1024;

export const FOLDABLE_MIN_SIDEBAR_WIDTH = 256;
export const FOLDABLE_MAX_SIDEBAR_WIDTH = 300;
export const FOLDABLE_MIN_DETAIL_WIDTH = 330;
export const MIN_SIDEBAR_WIDTH = 280;
export const MAX_SIDEBAR_WIDTH = 380;
export const DEFAULT_SIDEBAR_RATIO = 0.34;
export const MIN_DETAIL_WIDTH = 420;
export const SPLIT_DIVIDER_WIDTH = 1;
/** Comfortable max line/card width for centered unsplit hero, onboarding, and form screens on tablets/foldables. */
export const READING_MAX_WIDTH = 520;

export type ViewportLayoutMode = "compact" | "split";
export type ViewportSizeClass = "phone" | "tablet" | "desktop";
export type ViewportFormFactor = "phone" | "foldable" | "tablet" | "desktop";
export type ViewportOrientation = "portrait" | "landscape";

export interface SplitPaneGeometry {
  /** Logical width of the master / sessions sidebar column (0 in compact mode). */
  sidebarWidth: number;
  /** Logical width of the primary detail / chat / diff column. */
  detailWidth: number;
  /** Width of the vertical hairline divider between panes (0 in compact mode). */
  dividerWidth: number;
  /** True when the detail pane is wide enough for side-by-side diff or auxiliary drawer. */
  canShowAuxiliaryPane: boolean;
  /** Suggested auxiliary inspector / diff drawer width when `canShowAuxiliaryPane` is true. */
  auxiliaryWidth: number;
}

export interface ViewportLayout {
  width: number;
  height: number;
  mode: ViewportLayoutMode;
  sizeClass: ViewportSizeClass;
  formFactor: ViewportFormFactor;
  orientation: ViewportOrientation;
  isSplit: boolean;
  isCompact: boolean;
  isFoldable: boolean;
  readingMaxWidth: number;
  panes: SplitPaneGeometry;
}

export interface ViewportLayoutOptions {
  /** Override the split-view width threshold (defaults to `SPLIT_VIEW_MIN_WIDTH` = 768). */
  splitMinWidth?: number;
  /** Optional minimum viewport height required for split view (prevents cramped phone landscape splits). */
  minSplitHeight?: number;
  /** Preferred sidebar fraction of viewport width in split mode (defaults to 0.34). */
  sidebarRatio?: number;
  /** Optional user-collapsed sidebar override in split mode. */
  sidebarCollapsed?: boolean;
}

function sanitizeDimension(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

/**
 * Classifies a logical viewport `(width, height)` into `"compact"` or `"split"`
 * and computes master/detail pane widths for foldable phones (including iPhone Duo),
 * iPad, and Android tablet form factors.
 */
export function classifyViewportLayout(
  rawWidth: number,
  rawHeight: number,
  options: ViewportLayoutOptions = {},
): ViewportLayout {
  const width = sanitizeDimension(rawWidth);
  const height = sanitizeDimension(rawHeight);
  const splitMinWidth = Math.max(320, sanitizeDimension(options.splitMinWidth ?? SPLIT_VIEW_MIN_WIDTH));
  const minSplitHeight = sanitizeDimension(options.minSplitHeight ?? 0);
  const sidebarRatio =
    typeof options.sidebarRatio === "number" &&
    Number.isFinite(options.sidebarRatio) &&
    options.sidebarRatio > 0.15 &&
    options.sidebarRatio < 0.6
      ? options.sidebarRatio
      : DEFAULT_SIDEBAR_RATIO;

  const orientation: ViewportOrientation = width >= height && width > 0 ? "landscape" : "portrait";
  const meetsHeight = minSplitHeight === 0 || height >= minSplitHeight;
  const isSplit = width >= splitMinWidth && meetsHeight;
  const mode: ViewportLayoutMode = isSplit ? "split" : "compact";
  const isFoldable = isSplit && width < SPLIT_VIEW_MIN_WIDTH;
  const formFactor: ViewportFormFactor = !isSplit
    ? "phone"
    : width >= WIDE_SPLIT_MIN_WIDTH
      ? "desktop"
      : width >= SPLIT_VIEW_MIN_WIDTH
        ? "tablet"
        : "foldable";
  const sizeClass: ViewportSizeClass =
    width >= WIDE_SPLIT_MIN_WIDTH && meetsHeight
      ? "desktop"
      : isSplit
        ? "tablet"
        : "phone";
  const readingMaxWidth = width > 0 ? Math.min(width, READING_MAX_WIDTH) : READING_MAX_WIDTH;

  if (!isSplit) {
    return {
      width,
      height,
      mode,
      sizeClass,
      formFactor,
      orientation,
      isSplit: false,
      isCompact: true,
      isFoldable: false,
      readingMaxWidth,
      panes: {
        sidebarWidth: 0,
        detailWidth: width,
        dividerWidth: 0,
        canShowAuxiliaryPane: false,
        auxiliaryWidth: 0,
      },
    };
  }

  if (options.sidebarCollapsed) {
    const canShowAuxiliaryPane = width >= WIDE_SPLIT_MIN_WIDTH;
    return {
      width,
      height,
      mode,
      sizeClass,
      formFactor,
      orientation,
      isSplit: true,
      isCompact: false,
      isFoldable,
      readingMaxWidth,
      panes: {
        sidebarWidth: 0,
        detailWidth: width,
        dividerWidth: 0,
        canShowAuxiliaryPane,
        auxiliaryWidth: canShowAuxiliaryPane ? Math.min(400, Math.round(width * 0.34)) : 0,
      },
    };
  }

  const minSidebar = isFoldable ? FOLDABLE_MIN_SIDEBAR_WIDTH : MIN_SIDEBAR_WIDTH;
  const maxSidebar = isFoldable ? FOLDABLE_MAX_SIDEBAR_WIDTH : MAX_SIDEBAR_WIDTH;
  const minDetail = isFoldable ? FOLDABLE_MIN_DETAIL_WIDTH : MIN_DETAIL_WIDTH;
  const maxAllowedSidebar = Math.max(minSidebar, width - minDetail - SPLIT_DIVIDER_WIDTH);
  const preferredSidebar = Math.round(width * (isFoldable ? Math.max(sidebarRatio, 0.38) : sidebarRatio));
  const sidebarWidth = Math.max(
    minSidebar,
    Math.min(maxSidebar, maxAllowedSidebar, preferredSidebar),
  );
  const detailWidth = Math.max(0, width - sidebarWidth - SPLIT_DIVIDER_WIDTH);
  const canShowAuxiliaryPane = detailWidth >= 700;
  const auxiliaryWidth = canShowAuxiliaryPane ? Math.min(360, Math.round(detailWidth * 0.38)) : 0;

  return {
    width,
    height,
    mode,
    sizeClass,
    formFactor,
    orientation,
    isSplit: true,
    isCompact: false,
    isFoldable,
    readingMaxWidth,
    panes: {
      sidebarWidth,
      detailWidth,
      dividerWidth: SPLIT_DIVIDER_WIDTH,
      canShowAuxiliaryPane,
      auxiliaryWidth,
    },
  };
}

/**
 * React hook returning the memoized `ViewportLayout` for viewport dimensions
 * (pass the object from React Native's `useWindowDimensions()`).
 */
export function useAdaptiveLayout(
  dimensions: { width: number; height: number },
  options: ViewportLayoutOptions = {},
): ViewportLayout {
  const { width, height } = dimensions;
  const { splitMinWidth, minSplitHeight, sidebarRatio, sidebarCollapsed } = options;
  return useMemo(
    () => classifyViewportLayout(width, height, { splitMinWidth, minSplitHeight, sidebarRatio, sidebarCollapsed }),
    [width, height, splitMinWidth, minSplitHeight, sidebarRatio, sidebarCollapsed],
  );
}
