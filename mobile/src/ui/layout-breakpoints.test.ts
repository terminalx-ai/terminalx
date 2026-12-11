import { describe, expect, it } from "vitest";
import {
  classifyViewportLayout,
  MAX_SIDEBAR_WIDTH,
  MIN_DETAIL_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SPLIT_DIVIDER_WIDTH,
  SPLIT_VIEW_MIN_WIDTH,
} from "./layout-breakpoints";

describe("PRO-643: classifyViewportLayout", () => {
  it("classifies phone portrait and landscape viewports below 768pt as compact", () => {
    const iphonePortrait = classifyViewportLayout(390, 844);
    expect(iphonePortrait).toMatchObject({
      mode: "compact",
      sizeClass: "phone",
      orientation: "portrait",
      isSplit: false,
      isCompact: true,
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
});
