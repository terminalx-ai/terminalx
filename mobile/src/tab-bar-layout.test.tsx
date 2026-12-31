// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The tab bar on each system: at most five tabs even with Bots on (so neither iOS nor Android overflows
// into a "More" screen or crashes), leaving New session to the + button on the Sessions screen. iOS keeps
// its SF Symbols; Android needs Material Symbols for its marks and shows every label.
const mocks = vi.hoisted(() => ({ os: "android", bots: false, fontScale: 1, tabs: undefined as any }));
vi.mock("react-native", () => ({ useWindowDimensions: () => ({ width: 360, fontScale: mocks.fontScale }), Platform: { get OS() { return mocks.os; } } }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 48, left: 0, right: 0 }) }));
vi.mock("@mobile/ui/theme", () => ({ useTheme: () => ({ palette: { ink: "#ink", muted: "#muted", card: "#card", selected: "#selected" } }) }));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({ api: {}, activeHost: { id: "h" } }) }));
vi.mock("@mobile/state/bots", () => ({ useBotsOffered: () => mocks.bots }));
vi.mock("expo-router/unstable-native-tabs", () => {
  const NativeTabs = (props: any) => { mocks.tabs = props; return <nav>{props.children}</nav>; };
  NativeTabs.Trigger = function Trigger({ name, hidden, children }: any) { return hidden ? null : <section data-name={name}>{children}</section>; };
  (NativeTabs.Trigger as any).Icon = function Icon({ sf, md }: any) { return <i data-sf={sf} data-md={md} />; };
  (NativeTabs.Trigger as any).Label = function Label({ children }: { children?: ReactNode }) { return <b>{children}</b>; };
  return { NativeTabs };
});
const { default: TabLayout } = await import("../app/(tabs)/_layout");

let root: Root;
let container: HTMLDivElement;
const show = () => act(async () => { root.render(<TabLayout />); });
const shown = () => [...container.querySelectorAll("section")].map((tab) => tab.dataset.name);

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(mocks, { os: "android", bots: false, fontScale: 1, tabs: undefined });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it("leaves the text size to the tab pages, which NativeTabs' props cannot carry (PRO-601)", async () => {
  await show();
  expect(mocks.tabs.screenLayout).toBeUndefined();
});

describe("on Android", () => {
  it("gives every tab a Material Symbol and a visible label at default size, in the theme's colours", async () => {
    await show();
    for (const icon of container.querySelectorAll("i")) expect(icon.getAttribute("data-md")).toBeTruthy();
    expect(mocks.tabs.labelVisibilityMode).toBe("labeled");
    expect(mocks.tabs.backgroundColor).toBe("#card");
    expect(mocks.tabs.iconColor).toEqual({ default: "#muted", selected: "#ink" });
  });

  it("keeps the bar to five items with Bots on, leaving New session to the Sessions page", async () => {
    mocks.bots = true;
    await show();
    expect(shown()).toEqual(["index", "sessions", "bots", "cloud", "settings"]);
  });
});

describe("on iOS", () => {
  it("keeps the bar to five items with Bots on (no New session tab) and uses SF Symbols", async () => {
    mocks.os = "ios";
    mocks.bots = true;
    await show();
    expect(shown()).toEqual(["index", "sessions", "bots", "cloud", "settings"]);
    for (const icon of container.querySelectorAll("i")) expect(icon.getAttribute("data-sf")).toBeTruthy();
    expect(mocks.tabs.backgroundColor).toBeUndefined();
  });
});

it("keeps the tab labels visible at the largest Android text size without losing any tab name", async () => {
  mocks.fontScale = 2;
  await show();
  expect(mocks.tabs.labelVisibilityMode).toBe("labeled");
  expect(mocks.tabs.labelStyle.selected.fontSize * mocks.fontScale).toBeCloseTo(15.6);
  expect([...container.querySelectorAll("b")].map((label) => label.textContent)).toEqual(["Machines", "Sessions", "Cloud", "Settings"]);
});
