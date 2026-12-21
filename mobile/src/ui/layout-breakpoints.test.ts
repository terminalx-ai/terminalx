import { describe, expect, it } from "vitest";
import {
  classifyViewportLayout,
  FOLDABLE_MAX_SIDEBAR_WIDTH,
  FOLDABLE_MIN_SIDEBAR_WIDTH,
  FOLDABLE_SPLIT_MIN_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_DETAIL_WIDTH,
  MIN_SIDEBAR_WIDTH,
  MIN_SPLIT_HEIGHT,
  SPLIT_DIVIDER_WIDTH,
  SPLIT_VIEW_MIN_WIDTH,
} from "./layout-breakpoints";

describe("PRO-643: classifyViewportLayout", () => {
  it("classifies phone portrait and landscape viewports below 768pt as compact", () => {
    const iphonePortrait = classifyViewportLayout(390, 844);
    expect(iphonePortrait).toMatchObject({
      mode: "compact",
      sizeClass: "phone",
      formFactor: "phone",
      orientation: "portrait",
      isSplit: false,
      isCompact: true,
      isFoldable: false,
      panes: {
        sidebarWidth: 0,
        detailWidth: 390,
        dividerWidth: 0,
        canShowAuxiliaryPane: false,
        auxiliaryWidth: 0,
      },
    });

    const justBelowThreshold = classifyViewportLayout(SPLIT_VIEW_MIN_WIDTH - 1, 600);
    expect(justBelowThreshold.mode).toBe("compact");
    expect(justBelowThreshold.orientation).toBe("landscape");
    expect(justBelowThreshold.panes.sidebarWidth).toBe(0);
  });

  it("activates two-column split layout at width >= 768 with bounded sidebar and detail widths", () => {
    const ipadPortrait = classifyViewportLayout(768, 1024);
    expect(ipadPortrait.mode).toBe("split");
    expect(ipadPortrait.sizeClass).toBe("tablet");
    expect(ipadPortrait.formFactor).toBe("tablet");
    expect(ipadPortrait.orientation).toBe("portrait");
    expect(ipadPortrait.isSplit).toBe(true);
    expect(ipadPortrait.panes.sidebarWidth).toBeGreaterThanOrEqual(MIN_SIDEBAR_WIDTH);
    expect(ipadPortrait.panes.detailWidth).toBeGreaterThanOrEqual(MIN_DETAIL_WIDTH);
    expect(
      ipadPortrait.panes.sidebarWidth + ipadPortrait.panes.detailWidth + ipadPortrait.panes.dividerWidth,
    ).toBe(768);
    expect(ipadPortrait.panes.dividerWidth).toBe(SPLIT_DIVIDER_WIDTH);

    const ipadProLandscape = classifyViewportLayout(1366, 1024);
    expect(ipadProLandscape.mode).toBe("split");
    expect(ipadProLandscape.sizeClass).toBe("desktop");
    expect(ipadProLandscape.formFactor).toBe("desktop");
    expect(ipadProLandscape.orientation).toBe("landscape");
    expect(ipadProLandscape.panes.sidebarWidth).toBe(MAX_SIDEBAR_WIDTH);
    expect(ipadProLandscape.panes.detailWidth).toBe(1366 - MAX_SIDEBAR_WIDTH - SPLIT_DIVIDER_WIDTH);
    expect(ipadProLandscape.panes.canShowAuxiliaryPane).toBe(true);
    expect(ipadProLandscape.panes.auxiliaryWidth).toBeGreaterThan(0);
  });

  it("supports collapsed sidebar and handles invalid/negative dimensions safely", () => {
    const collapsed = classifyViewportLayout(1180, 820, { sidebarCollapsed: true });
    expect(collapsed.mode).toBe("split");
    expect(collapsed.panes.sidebarWidth).toBe(0);
    expect(collapsed.panes.detailWidth).toBe(1180);
    expect(collapsed.panes.canShowAuxiliaryPane).toBe(true);

    const invalid = classifyViewportLayout(Number.NaN, -100);
    expect(invalid.mode).toBe("compact");
    expect(invalid.width).toBe(0);
    expect(invalid.height).toBe(0);
  });

  it("activates foldable split for unfolded iPhone Duo, Pixel Fold, Z Fold, and Surface Duo while keeping narrow phone landscape compact", () => {
    const appOpts = { splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT };

    // iPhone 17 Pro Max portrait & landscape stay compact (landscape height 440 < 480)
    const iphone17Portrait = classifyViewportLayout(440, 956, appOpts);
    expect(iphone17Portrait.isCompact).toBe(true);
    expect(iphone17Portrait.formFactor).toBe("phone");

    const iphone17Landscape = classifyViewportLayout(956, 440, appOpts);
    expect(iphone17Landscape.isCompact).toBe(true);
    expect(iphone17Landscape.formFactor).toBe("phone");

    // iPhone Duo cover screen (folded) stays compact; inner unfolded display enters split
    const iphoneDuoFolded = classifyViewportLayout(380, 820, appOpts);
    expect(iphoneDuoFolded.isCompact).toBe(true);
    expect(iphoneDuoFolded.formFactor).toBe("phone");

    const iphoneDuoUnfolded = classifyViewportLayout(720, 780, appOpts);
    expect(iphoneDuoUnfolded.isSplit).toBe(true);
    expect(iphoneDuoUnfolded.isFoldable).toBe(true);
    expect(iphoneDuoUnfolded.formFactor).toBe("foldable");
    expect(iphoneDuoUnfolded.panes.sidebarWidth).toBeGreaterThanOrEqual(FOLDABLE_MIN_SIDEBAR_WIDTH);
    expect(iphoneDuoUnfolded.panes.sidebarWidth).toBeLessThanOrEqual(FOLDABLE_MAX_SIDEBAR_WIDTH);
    expect(
      iphoneDuoUnfolded.panes.sidebarWidth + iphoneDuoUnfolded.panes.detailWidth + iphoneDuoUnfolded.panes.dividerWidth,
    ).toBe(720);

    // Galaxy Z Fold / Pixel Fold unfolded (674x841) enters foldable split
    const zFoldUnfolded = classifyViewportLayout(674, 841, appOpts);
    expect(zFoldUnfolded.isSplit).toBe(true);
    expect(zFoldUnfolded.formFactor).toBe("foldable");

    // iPad Pro 11-inch M5 portrait (834x1194) and Pixel Tablet landscape (1280x800)
    const ipadProPortrait = classifyViewportLayout(834, 1194, appOpts);
    expect(ipadProPortrait.isSplit).toBe(true);
    expect(ipadProPortrait.formFactor).toBe("tablet");

    const pixelTablet = classifyViewportLayout(1280, 800, appOpts);
    expect(pixelTablet.isSplit).toBe(true);
    expect(pixelTablet.formFactor).toBe("desktop");
    expect(pixelTablet.panes.canShowAuxiliaryPane).toBe(true);
  });
});
