import type { ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import {
  useAdaptiveLayout,
  type ViewportLayout,
  type ViewportLayoutOptions,
} from "@mobile/ui/layout-breakpoints";
import { useTheme } from "@mobile/ui/theme";

export interface AdaptiveSplitLayoutProps {
  /** Primary master/sidebar column (e.g. sessions list). */
  master: ReactNode;
  /** Detail column shown beside master when `width >= 768`. */
  detail: ReactNode;
  /** Optional placeholder shown in the detail column when split and `hasSelection` is false. */
  emptyDetail?: ReactNode;
  /** Whether a detail item is selected (defaults to true). */
  hasSelection?: boolean;
  /** Optional auxiliary third pane shown when the detail column has room (`canShowAuxiliaryPane`). */
  auxiliary?: ReactNode;
  /** Which column to display in compact (`width < 768`) viewports (defaults to `"master"`). */
  compactPane?: "master" | "detail";
  /** Collapse the sidebar even in split mode. */
  sidebarCollapsed?: boolean;
  /** Optional breakpoint tuning overrides. */
  options?: ViewportLayoutOptions;
  /** Explicit dimensions override (useful for previews and deterministic tests). */
  dimensions?: { width: number; height: number };
  /** Optional callback receiving the computed `ViewportLayout`. */
  renderHeader?(layout: ViewportLayout): ReactNode;
  testID?: string;
}

/**
 * PRO-643 Reusable iPad & Landscape two-column Master–Detail wrapper
 * (`width >= 768`, Superdesign 43.04).
 */
export function AdaptiveSplitLayout({
  master,
  detail,
  emptyDetail,
  hasSelection = true,
  auxiliary,
  compactPane = "master",
  sidebarCollapsed = false,
  options,
  dimensions,
  renderHeader,
  testID = "adaptive-split-layout",
}: AdaptiveSplitLayoutProps) {
  const windowDims = useWindowDimensions();
  const { palette } = useTheme();
  const dims = dimensions ?? windowDims;
  const layout = useAdaptiveLayout(dims, { ...options, sidebarCollapsed });

  const activeDetail = hasSelection ? detail : (emptyDetail ?? detail);

  if (layout.isCompact) {
    return (
      <View
        testID={testID}
        accessibilityLabel="Compact single-column layout"
        style={[styles.root, { backgroundColor: palette.page }]}
      >
        {renderHeader?.(layout)}
        <View testID={`${testID}-compact-${compactPane}`} style={styles.flex}>
          {compactPane === "detail" ? activeDetail : master}
        </View>
      </View>
    );
  }

  return (
    <View
      testID={testID}
      accessibilityLabel="Split two-column layout"
      style={[styles.root, { backgroundColor: palette.page }]}
    >
      {renderHeader?.(layout)}
      <View style={styles.splitRow}>
        {layout.panes.sidebarWidth > 0 ? (
          <>
            <View
              testID={`${testID}-master`}
              style={[styles.master, { width: layout.panes.sidebarWidth }]}
            >
              {master}
            </View>
            <View
              testID={`${testID}-divider`}
              style={{
                width: layout.panes.dividerWidth,
                backgroundColor: palette.border,
              }}
            />
          </>
        ) : null}

        <View testID={`${testID}-detail`} style={styles.detail}>
          {activeDetail}
        </View>

        {auxiliary && layout.panes.canShowAuxiliaryPane && layout.panes.auxiliaryWidth > 0 ? (
          <>
            <View
              style={{
                width: layout.panes.dividerWidth,
                backgroundColor: palette.border,
              }}
            />
            <View
              testID={`${testID}-auxiliary`}
              style={[styles.auxiliary, { width: layout.panes.auxiliaryWidth }]}
            >
              {auxiliary}
            </View>
          </>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  splitRow: { flex: 1, flexDirection: "row", minHeight: 0 },
  master: { flexShrink: 0, minHeight: 0 },
  detail: { flex: 1, minWidth: 0, minHeight: 0 },
  auxiliary: { flexShrink: 0, minHeight: 0 },
});
