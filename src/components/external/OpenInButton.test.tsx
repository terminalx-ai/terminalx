import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";

vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));

const { invoke, revealItemInDir, copyText } = vi.hoisted(() => ({
  invoke: vi.fn(),
  revealItemInDir: vi.fn(),
  copyText: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir }));
vi.mock("@/lib/clipboard", () => ({ copyText }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));

const { resetExternalAppsForTest } = await import("@/lib/externalApps");
const { OpenInSplitButton } = await import("./OpenInButton");

const APPS = [
  { id: "cursor", name: "Cursor", category: "editor", bundleId: "com.todesktop.230313mzl4w4u92", icon: null, supportsLine: true },
  { id: "vscode", name: "VS Code", category: "editor", bundleId: "com.microsoft.VSCode", icon: null, supportsLine: true },
];

beforeEach(() => {
  localStorage.clear();
  setPrefs({ defaultExternalApp: "cursor", recentExternalApps: ["cursor", "vscode"] });
  resetExternalAppsForTest();
  invoke.mockReset();
  revealItemInDir.mockReset();
  copyText.mockReset();
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "external_apps_list") return APPS;
    if (cmd === "external_apps_open") return undefined;
    throw new Error(cmd);
  });
  revealItemInDir.mockResolvedValue(undefined);
  copyText.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("OpenInSplitButton (PRO-247)", () => {
  it("opens in default app on left button click and shows MRU apps, Finder, and Copy path in menu", async () => {
    render(<OpenInSplitButton path="/repo/src/slug.ts" line={51} title="slug.ts" />);

    const defaultBtn = await screen.findByRole("button", { name: "Open in Cursor" });
    fireEvent.click(defaultBtn);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("external_apps_open", {
        appId: "cursor",
        path: "/repo/src/slug.ts",
        line: 51,
        col: null,
      }),
    );

    const trigger = screen.getByTestId("open-in-menu-trigger");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);

    expect(await screen.findByText("Open at line 51 in")).toBeTruthy();
    expect(screen.getByTestId("open-in-app-cursor")).toBeTruthy();
    expect(screen.getByTestId("open-in-app-vscode")).toBeTruthy();
    expect(screen.getByTestId("open-in-finder")).toBeTruthy();
    expect(screen.getByTestId("open-in-copy-path")).toBeTruthy();

    fireEvent.click(screen.getByTestId("open-in-app-vscode"));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("external_apps_open", {
        appId: "vscode",
        path: "/repo/src/slug.ts",
        line: 51,
        col: null,
      }),
    );
  });
});
