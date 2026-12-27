// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { MenuSheet, StateWord } from "./page";
import { stage } from "./testing/kit";

vi.mock("react-native", () => import("@mobile/ui/testing/native"));
vi.mock("@mobile/ui/theme", async (actual) => (await import("@mobile/ui/testing/kit")).boardTheme(await actual()));
vi.mock("lucide-react-native", async () => (await import("@mobile/ui/testing/kit")).namedIcons());
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

const page = stage();

it("closes before it acts, so a sheet the action opens is not mounted inside it", async () => {
  const calls: string[] = [];
  await page.show(<MenuSheet visible title="Session" onClose={() => calls.push("close")} groups={[{ id: "a", items: [{ id: "rename", label: "Rename", onPress: () => calls.push("rename") }] }]} />);
  await page.press(page.byId("menu-rename"));
  expect(calls).toEqual(["close", "rename"]);
});

it("does nothing for an item that cannot be used, leaves out empty groups, and ticks the one in use", async () => {
  const act = vi.fn();
  await page.show(<MenuSheet visible title="Show" onClose={act} groups={[
    { id: "none", title: "Nothing here", items: [false, null] },
    { id: "some", title: "Status", items: [{ id: "all", label: "All", selected: true, onPress: act }, { id: "off", label: "Off", disabled: true, onPress: act }] },
  ]} />);
  expect(page.byText("Nothing here")).toBeNull();
  expect(page.byText("Status")).not.toBeNull();
  expect(page.byId("menu-all")!.querySelector("[data-icon='Check']")).not.toBeNull();
  expect(page.byId("menu-off")!.querySelector("[data-icon='Check']")).toBeNull();
  await page.press(page.byId("menu-off"));
  expect(act).not.toHaveBeenCalled();
});

it("draws nothing while it is closed, and says a state in a word", async () => {
  await page.show(<><MenuSheet visible={false} title="Session" groups={[]} onClose={() => undefined} testID="sheet" /><StateWord tone="attention" testID="state">Needs you</StateWord></>);
  expect(page.byId("sheet")).toBeNull();
  expect(page.byId("state")!.textContent).toBe("Needs you");
});
