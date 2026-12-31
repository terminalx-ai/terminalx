// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import RootLayout from "../app/_layout";

// The clock and battery were dark on a dark page under a system header: iOS asks the screen on top for their
// colour, and no screen named one.
const seen = vi.hoisted(() => ({ scheme: "dark" as "dark" | "light", theme: "Den", bar: null as unknown, screenOptions: null as Record<string, unknown> | null, screens: {} as Record<string, Record<string, unknown> | undefined> }));
const Through = vi.hoisted(() => ({ children }: { children?: ReactNode }) => children);
vi.mock("react-native-gesture-handler", () => ({}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() }, Platform: { OS: "ios" }, Settings: { get: () => undefined }, useColorScheme: () => seen.scheme }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: Through }));
vi.mock("expo-status-bar", () => ({ StatusBar: ({ style }: { style: string }) => { seen.bar = style; return null; } }));
vi.mock("expo-notifications", () => ({ useLastNotificationResponse: () => null }));
vi.mock("expo-router", () => {
  const Stack = ({ children, screenOptions }: { children?: ReactNode; screenOptions: Record<string, unknown> }) => { seen.screenOptions = screenOptions; return <>{children}</>; };
  Stack.Screen = function Screen({ name, options }: { name: string; options?: Record<string, unknown> }) { seen.screens[name] = options; return null; };
  const router = { push: vi.fn(), navigate: vi.fn(), back: vi.fn(), replace: vi.fn(), dismissTo: vi.fn(), canGoBack: () => false };
  return { Stack, usePathname: () => "/", useRootNavigationState: () => ({ key: "root" }), useRouter: () => router };
});
vi.mock("@mobile/account/confirmed-deletion", () => ({ useSettleConfirmedDeletion: () => undefined }));
vi.mock("@mobile/cloud/CloudProvider", () => ({ CloudProvider: Through, useCloudCatalog: () => null }));
vi.mock("@mobile/notification-actions", () => ({ answer: vi.fn(), intentOf: () => null }));
vi.mock("@mobile/notifications/dismissal", () => ({ dismissDeliveredNotificationsForSession: vi.fn() }));
vi.mock("@mobile/notifications/native-data", () => ({ readNativeNotificationData: () => null }));
vi.mock("@mobile/state/AppProvider", () => ({ AppProvider: Through, useApp: () => ({ ready: true, session: null, hosts: [], accessCode: null }) }));
vi.mock("@mobile/ui/RowActionSheetHost", () => ({ RowActionSheetHost: () => null }));
vi.mock("@mobile/ui/text-size", () => ({ TextSizeProvider: Through, textSizeScreenLayout: undefined }));
vi.mock("@mobile/ui/theme", async (actual) => {
  const { themePalette } = await actual<typeof import("@mobile/ui/theme")>();
  return { ThemeProvider: Through, useTheme: () => ({ name: seen.theme, palette: themePalette(seen.theme as "Den", seen.scheme) }) };
});

let root: Root;
const show = (scheme: "dark" | "light", theme: string) => act(async () => { seen.scheme = scheme; seen.theme = theme; root.render(<RootLayout />); });
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  seen.screens = {};
  root = createRoot(document.createElement("div"));
});
afterEach(async () => { await act(async () => root.unmount()); });

it.each([
  ["dark", "Den", "light"],
  ["light", "Den", "dark"],
  // Ember's page is dark in both appearances.
  ["light", "Ember", "light"],
] as const)("tells every screen the status bar's colour in %s with %s", async (scheme, theme, style) => {
  await show(scheme, theme);
  expect(seen.screenOptions?.statusBarStyle).toBe(style);
  expect(seen.bar).toBe(style);
  // No page, the full-screen one included, says another.
  expect(Object.keys(seen.screens)).toContain("access-code");
  expect(Object.values(seen.screens).filter((options) => options && "statusBarStyle" in options)).toEqual([]);
});

it("changes the status bar's colour with the appearance while the app is open", async () => {
  await show("dark", "Den");
  await show("light", "Den");
  expect(seen.screenOptions?.statusBarStyle).toBe("dark");
  await show("dark", "Den");
  expect(seen.screenOptions?.statusBarStyle).toBe("light");
});
