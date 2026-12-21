import { createContext, useContext, type ReactNode } from "react";
import { StyleSheet, Text, useWindowDimensions, View } from "react-native";
import {
  FOLDABLE_SPLIT_MIN_WIDTH,
  MIN_SPLIT_HEIGHT,
  useAdaptiveLayout,
  type ViewportFormFactor,
  type ViewportLayout,
  type ViewportLayoutOptions,
} from "./layout-breakpoints";
import { Button } from "./primitives";
import { useTheme } from "./theme";

export interface SplitPaneContextValue {
  /** True when rendered inside the detail column of an active split layout. */
  isEmbeddedInSplit: boolean;
  /** True when the master sidebar is currently collapsed in split mode. */
  sidebarCollapsed: boolean;
  /** Toggles the master sidebar visibility when supported by the host split layout. */
  onToggleSidebar?: () => void;
  /** Active viewport form factor ("phone" | "foldable" | "tablet" | "desktop"). */
  formFactor: ViewportFormFactor;
}

const DEFAULT_SPLIT_PANE: SplitPaneContextValue = {
  isEmbeddedInSplit: false,
  sidebarCollapsed: false,
  onToggleSidebar: undefined,
  formFactor: "phone",
};

export const SplitPaneContext = createContext<SplitPaneContextValue>(DEFAULT_SPLIT_PANE);

export function useSplitPane(): SplitPaneContextValue {
  return useContext(SplitPaneContext);
}

/**
 * App-level adaptive viewport hook with foldable (Pixel Fold, Z Fold, Surface Duo,
 * iPhone Duo) and tablet/iPad support enabled by default.
 *
 * Activates split view when `width >= 600` AND `height >= 480`, so narrow phone
 * landscape (~440pt tall) remains compact while unfolded foldables and tablets
 * switch cleanly into List + Detail.
 */
export function useAppViewportLayout(options: ViewportLayoutOptions = {}): ViewportLayout {
  const dimensions = useWindowDimensions();
  return useAdaptiveLayout(dimensions, {
    splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH,
    minSplitHeight: MIN_SPLIT_HEIGHT,
    ...options,
  });
}

export interface SplitDetailPlaceholderProps {
  title: string;
  detail: string;
  icon?: (color: string) => ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  testID?: string;
}

/**
 * Refined empty detail pane for split layouts when no list item is selected yet.
 */
export function SplitDetailPlaceholder({
  title,
  detail,
  icon,
  actionLabel,
  onAction,
  testID = "split-detail-placeholder",
}: SplitDetailPlaceholderProps) {
  const { palette } = useTheme();
  const split = useSplitPane();
  const showSidebarRecovery = split.isEmbeddedInSplit && split.sidebarCollapsed && Boolean(split.onToggleSidebar);
  return (
    <View testID={testID} style={[styles.placeholderRoot, { backgroundColor: palette.page }]}>
      <View style={[styles.placeholderCard, { backgroundColor: palette.card, borderColor: palette.border }]}>
        {icon ? (
          <View style={[styles.placeholderIcon, { backgroundColor: palette.raised, borderColor: palette.border }]}>
            {icon(palette.muted)}
          </View>
        ) : null}
        <Text style={[styles.placeholderTitle, { color: palette.ink }]}>{title}</Text>
        <Text style={[styles.placeholderDetail, { color: palette.muted }]}>{detail}</Text>
        {actionLabel && onAction ? (
          <View style={styles.placeholderAction}>
            <Button label={actionLabel} onPress={onAction} />
          </View>
        ) : null}
        {showSidebarRecovery ? (
          <View style={styles.placeholderAction}>
            <Button
              testID="split-placeholder-show-sidebar"
              label="Show sidebar"
              kind="secondary"
              onPress={split.onToggleSidebar!}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  placeholderRoot: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 32,
  },
  placeholderCard: {
    width: "100%",
    maxWidth: 400,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 28,
    paddingVertical: 32,
    alignItems: "center",
    gap: 10,
  },
  placeholderIcon: {
    width: 48,
    height: 48,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  placeholderTitle: {
    fontSize: 18,
    fontWeight: "600",
    letterSpacing: -0.3,
    textAlign: "center",
  },
  placeholderDetail: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  placeholderAction: {
    marginTop: 8,
    width: "100%",
  },
});
