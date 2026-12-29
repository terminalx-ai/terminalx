// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { GlassIconButton } from "./glass";
import { Button } from "./primitives";
import { resetReduceMotionStoreForTests } from "./Spinner";
import { stage } from "./testing/kit";

const motion = vi.hoisted(() => ({ reduced: false, changed: (_value: boolean) => {} }));
vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  return { ...native,
    Pressable: (props: Parameters<typeof native.Pressable>[0]) => <native.Pressable {...props} style={typeof props.style === "function" ? props.style({ pressed: true }) : props.style} />,
    AccessibilityInfo: { ...native.AccessibilityInfo,
      isReduceMotionEnabled: async () => motion.reduced,
      addEventListener: (event: string, callback: (value: boolean) => void) => {
        if (event === "reduceMotionChanged") motion.changed = callback;
        return { remove: () => {} };
      },
    },
  };
});
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("expo-glass-effect", () => ({ GlassView: () => null, isLiquidGlassAvailable: () => false }));
vi.mock("./tab-bar-inset", () => ({ useInTabs: () => false, useTabBarInset: () => 0 }));

const page = stage();
beforeEach(() => { resetReduceMotionStoreForTests(); motion.reduced = false; motion.changed = () => {}; });

it("keeps a pressed button still when Reduce Motion is enabled and still performs its action", async () => {
  motion.reduced = true;
  const pressed = vi.fn();
  await page.show(<Button testID="save" label="Save" kind="secondary" onPress={pressed} />);
  expect(page.styleOf(page.byId("save")).transform).toEqual([{ scale: 1 }]);
  await page.press(page.byId("save"));
  expect(pressed).toHaveBeenCalledOnce();
});

it("responds when Reduce Motion changes while the button stays mounted", async () => {
  await page.show(<Button testID="save" label="Save" kind="secondary" />);
  const pressedColor = page.styleOf(page.byId("save")).backgroundColor;
  expect(page.styleOf(page.byId("save")).transform).toEqual([{ scale: 0.97 }]);
  await act(async () => motion.changed(true));
  expect(page.styleOf(page.byId("save")).transform).toEqual([{ scale: 1 }]);
  expect(page.styleOf(page.byId("save")).backgroundColor).toBe(pressedColor);
  await act(async () => motion.changed(false));
  expect(page.styleOf(page.byId("save")).transform).toEqual([{ scale: 0.97 }]);
});

it("keeps a pressed icon button still when Reduce Motion is enabled, and still shows the press", async () => {
  await page.show(<GlassIconButton testID="menu" label="Menu" icon={null} onPress={() => undefined} />);
  expect(page.styleOf(page.byId("menu")).transform).toEqual([{ scale: 0.94 }]);
  await act(async () => motion.changed(true));
  expect(page.styleOf(page.byId("menu")).transform).toEqual([{ scale: 1 }]);
  expect(page.styleOf(page.byId("menu")).opacity).toBeLessThan(1);
});
