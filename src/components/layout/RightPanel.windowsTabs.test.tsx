import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));

// The tab row on Windows shares its width with the window's own buttons.
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), windows: true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/lib/platform", async (original) => ({ ...(await original<object>()), get isWindows() { return mocks.windows; } }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/changes/PrPanel", () => ({ PrPanel: () => null }));
vi.mock("@/components/changes/BranchPanel", () => ({ BranchPanel: () => null }));
vi.mock("@/components/files/FileTree", () => ({ FileTree: () => null }));

const { setPrefs } = await import("@/lib/prefs");
const { RightPanel } = await import("./RightPanel");

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1600 });
  mocks.windows = true;
  mocks.invoke.mockImplementation(async (command: string) => (command === "work_status" ? { isRepo: false } : null));
});
afterEach(() => { cleanup(); localStorage.clear(); });

const label = () => screen.queryByText("Folder", { selector: "[data-panel-target]" });
function open(width: number) {
  act(() => setPrefs({ panelWidth: width }));
  render(<RightPanel cwd="/notes" isGit={false} />);
}

it("gives the label's room to the tabs at the usual width, and shows it again with room to spare", () => {
  open(400);
  // No tab open yet: nothing else needs the room.
  expect(label()).toBeTruthy();
  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(label()).toBeNull();
  act(() => setPrefs({ panelWidth: 640 }));
  expect(label()).toBeTruthy();
});

it("keeps the label beside the tabs where the row is not crowded by window buttons", () => {
  mocks.windows = false;
  open(400);
  fireEvent.click(screen.getByTestId("hub-open-files"));
  expect(label()).toBeTruthy();
});
