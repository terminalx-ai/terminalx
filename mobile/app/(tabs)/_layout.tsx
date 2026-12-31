import { NativeTabs } from "expo-router/unstable-native-tabs";
import { Platform, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { InTabs, TabBarInset, tabBarHeight } from "@mobile/ui/tab-bar-inset";
import { useTheme } from "@mobile/ui/theme";
import { useApp } from "@mobile/state/AppProvider";
import { useBotsOffered } from "@mobile/state/bots";

// The system tab bar, Liquid Glass on iOS 26 and later. Outline marks throughout, the filled ones
// standing too heavy in the bar; no badge, which drew a dot even with nothing waiting. Keeping the
// bar to at most five tabs prevents iOS from collapsing trailing items into a "More" (...) screen;
// starting a new session lives on the Sessions header's + button instead. Android draws a Material
// bar: Material Symbols for the marks, all labels shown where they fit, in the theme's colours.
export default function TabLayout() {
  const { palette } = useTheme();
  const insets = useSafeAreaInsets();
  const app = useApp();
  // Bots only while the connected computer offers them, which it does with Bots on (PRO-479): otherwise the bar is as it was.
  const bots = useBotsOffered(app.api, app.activeHost?.id) === true;
  // On narrow Android screens a scaled label can be wider than its slot.
  // Keep all four or five names visible. Limit only the native bar to
  // the room for its longest word, leaving the pages at full scale.
  const { width, fontScale } = useWindowDimensions();
  const tabWidth = width / (bots ? 5 : 4);
  const fontSize = Math.min(12, Math.max(12, (tabWidth - 12) / 5) / fontScale);
  // On iOS the bar floats over the content: a tab's last row scrolls clear of it.
  return <InTabs.Provider value={true}><TabBarInset.Provider value={tabBarHeight(insets.bottom)}><NativeTabs
    tintColor={palette.ink}
    minimizeBehavior="onScrollDown"
    labelVisibilityMode="labeled"
    backgroundColor={Platform.OS === "android" ? palette.card : undefined}
    iconColor={Platform.OS === "android" ? { default: palette.muted, selected: palette.ink } : undefined}
    labelStyle={Platform.OS === "android" ? { default: { color: palette.muted, fontSize }, selected: { color: palette.ink, fontSize } } : undefined}
    indicatorColor={Platform.OS === "android" ? palette.selected : undefined}
  >
    <NativeTabs.Trigger name="index" testID="machines-tab">
      <NativeTabs.Trigger.Icon sf="laptopcomputer" md="computer" />
      <NativeTabs.Trigger.Label>Machines</NativeTabs.Trigger.Label>
    </NativeTabs.Trigger>
    <NativeTabs.Trigger name="sessions" testID="sessions-tab">
      <NativeTabs.Trigger.Icon sf="rectangle.stack" md="stacks" />
      <NativeTabs.Trigger.Label>Sessions</NativeTabs.Trigger.Label>
    </NativeTabs.Trigger>
    <NativeTabs.Trigger name="bots" hidden={!bots} testID="bots-tab">
      <NativeTabs.Trigger.Icon sf="person.2.badge.gearshape" md="smart_toy" />
      <NativeTabs.Trigger.Label>Bots</NativeTabs.Trigger.Label>
    </NativeTabs.Trigger>
    <NativeTabs.Trigger name="cloud">
      <NativeTabs.Trigger.Icon sf="cloud" md="cloud" />
      <NativeTabs.Trigger.Label>Cloud</NativeTabs.Trigger.Label>
    </NativeTabs.Trigger>
    <NativeTabs.Trigger name="settings">
      <NativeTabs.Trigger.Icon sf="gearshape" md="settings" />
      <NativeTabs.Trigger.Label>Settings</NativeTabs.Trigger.Label>
    </NativeTabs.Trigger>
  </NativeTabs></TabBarInset.Provider></InTabs.Provider>;
}
