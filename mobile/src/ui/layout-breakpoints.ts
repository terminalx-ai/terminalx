/**
 * PRO-643: Adaptive viewport breakpoint classification for iPad / Landscape
 * two-column master-detail layouts (`width >= 768`) vs phone compact layouts.
 *
 * Pure geometry helpers with zero React Native runtime import so Node/Vitest
 * suites and non-UI consumers can import it without mocking `react-native`.
 */
import { useMemo } from "react";

/** Minimum logical width (dp/pt) at which the two-column split layout activates. */
export const SPLIT_VIEW_MIN_WIDTH = 768;
/** Minimum logical width for the wide desktop-class three-pane / expanded split tier. */
export const WIDE_SPLIT_MIN_WIDTH = 1024;

export const MIN_SIDEBAR_WIDTH = 280;
export const MAX_SIDEBAR_WIDTH = 380;
export const DEFAULT_SIDEBAR_RATIO = 0.34;
export const MIN_DETAIL_WIDTH = 420;
export const SPLIT_DIVIDER_WIDTH = 1;

export type ViewportLayoutMode = "compact" | "split";
export type ViewportSizeClass = "phone" | "tablet" | "desktop";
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
  orientation: ViewportOrientation;
  isSplit: boolean;
  isCompact: boolean;
  panes: SplitPaneGeometry;
}

export interface ViewportLayoutOptions {
  /** Override the split-view width threshold (defaults to `SPLIT_VIEW_MIN_WIDTH` = 768). */
  splitMinWidth?: number;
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
 * and computes master/detail pane widths for iPad and landscape form factors.
 */
export function classifyViewportLayout(
  rawWidth: number,
  rawHeight: number,
  options: ViewportLayoutOptions = {},
): ViewportLayout {
  const width = sanitizeDimension(rawWidth);
  const height = sanitizeDimension(rawHeight);
  const splitMinWidth = Math.max(320, sanitizeDimension(options.splitMinWidth ?? SPLIT_VIEW_MIN_WIDTH));
  const sidebarRatio =
    typeof options.sidebarRatio === "number" &&
    Number.isFinite(options.sidebarRatio) &&
    options.sidebarRatio > 0.15 &&
    options.sidebarRatio < 0.6
      ? options.sidebarRatio
      : DEFAULT_SIDEBAR_RATIO;

  const orientation: ViewportOrientation = width >= height && width > 0 ? "landscape" : "portrait";
  const sizeClass: ViewportSizeClass =
    width >= WIDE_SPLIT_MIN_WIDTH ? "desktop" : width >= splitMinWidth ? "tablet" : "phone";
  const isSplit = width >= splitMinWidth;
  const mode: ViewportLayoutMode = isSplit ? "split" : "compact";

  if (!isSplit) {
    return {
      width,
      height,
      mode,
      sizeClass,
      orientation,
      isSplit: false,
      isCompact: true,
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
      orientation,
      isSplit: true,
      isCompact: false,
      panes: {
        sidebarWidth: 0,
        detailWidth: width,
        dividerWidth: 0,
        canShowAuxiliaryPane,
        auxiliaryWidth: canShowAuxiliaryPane ? Math.min(400, Math.round(width * 0.34)) : 0,
      },
    };
  }

  const maxAllowedSidebar = Math.max(MIN_SIDEBAR_WIDTH, width - MIN_DETAIL_WIDTH - SPLIT_DIVIDER_WIDTH);
  const preferredSidebar = Math.round(width * sidebarRatio);
  const sidebarWidth = Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, maxAllowedSidebar, preferredSidebar),
  );
  const detailWidth = Math.max(0, width - sidebarWidth - SPLIT_DIVIDER_WIDTH);
  const canShowAuxiliaryPane = detailWidth >= 700;
  const auxiliaryWidth = canShowAuxiliaryPane ? Math.min(360, Math.round(detailWidth * 0.38)) : 0;

  return {
    width,
    height,
    mode,
    sizeClass,
    orientation,
    isSplit: true,
    isCompact: false,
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
  const { splitMinWidth, sidebarRatio, sidebarCollapsed } = options;
  return useMemo(
    () => classifyViewportLayout(width, height, { splitMinWidth, sidebarRatio, sidebarCollapsed }),
    [width, height, splitMinWidth, sidebarRatio, sidebarCollapsed],
  );
}
