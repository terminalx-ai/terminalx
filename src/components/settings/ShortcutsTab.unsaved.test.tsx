import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingsFileStatus } from "@/lib/settingsFile";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
  listeners: new Map<string, () => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, listener: () => void) => {
    mocks.listeners.set(name, listener);
    return () => mocks.listeners.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setTheme: vi.fn() }) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: mocks.revealItemInDir }));
vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd>{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span>{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));

let file: SettingsFileStatus;
let readOnly: boolean;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  mocks.invoke.mockReset();
  mocks.revealItemInDir.mockClear();
  mocks.listeners.clear();
  readOnly = true;
  file = {
    path: "/Users/dev/.raccoon/settings.json",
    displayPath: "~/.raccoon/settings.json",
    exists: true,
    error: null,
    problem: null,
    setKeys: [],
    preferences: { shortcuts: {} },
  };
  mocks.invoke.mockImplementation(async (command: string, args?: { patch?: Record<string, unknown> }) => {
    if (command === "settings_file_status") return structuredClone(file);
    if (command === "update_user_preferences") {
      if (readOnly) {
        throw "~/.raccoon/settings.json is read-only — allow writing to it before saving settings.";
      }
      file.preferences = { ...file.preferences, ...(args?.patch ?? {}) };
      return structuredClone(file);
    }
    return structuredClone(file);
  });
});

afterEach(cleanup);

describe("PRO-302 keep unsaved shortcut and offer Try again when settings.json is read-only", () => {
  it("keeps new keys as not saved, keeps old keys working, persists across unmount/remount, and succeeds on Try again", async () => {
    const settingsFile = await import("@/lib/settingsFile");
    const hotkeys = await import("@/lib/hotkeys");
    const shortcuts = await import("@/lib/shortcuts");
    const { ShortcutsTab } = await import("./ShortcutsTab");
    const { ShortcutSaveToasts } = await import("./ShortcutSaveToasts");

    await settingsFile.bootSettingsFile();

    const sidebarHandler = vi.fn();
    const unbind = hotkeys.registerShortcut("app.toggleSidebar", sidebarHandler);

    const view = render(
      <>
        <ShortcutsTab />
        <ShortcutSaveToasts />
      </>,
    );

    const row = () => document.querySelector<HTMLElement>('[data-shortcut="app.toggleSidebar"]')!;
    fireEvent.click(within(row()).getAllByRole("button", { name: /Change$/ })[0]);
    const editor = screen.getByTestId("shortcut-editor");
    fireEvent.keyDown(within(editor).getByRole("button", { name: /^New keys for/ }), {
      key: "V",
      code: "KeyV",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    // Row stays visible with "not saved", "Still works: Ctrl+B", inline alert, and group heading count.
    await waitFor(() => expect(row().dataset.unsavedShortcut).toBe("true"));
    expect(row().textContent).toContain("Ctrl+Shift+V");
    expect(row().textContent).toContain("not saved");
    expect(row().textContent).toContain("Still works: Ctrl+B");
    expect(screen.getByTestId("unsaved-shortcut-alert-app.toggleSidebar").textContent).toContain("Couldn't save the shortcut");
    expect(screen.getByTestId("unsaved-shortcut-alert-app.toggleSidebar").textContent).toContain("read-only");
    expect(screen.getByTestId("shortcut-group-unsaved-App").textContent).toContain("1 not saved");

    // Toast shows with Try again and Reveal action.
    const toast = screen.getByTestId("shortcut-save-toast");
    expect(toast.textContent).toContain("Couldn't save the shortcut");
    expect(within(toast).getByRole("button", { name: "Try again" })).toBeTruthy();

    // Old keys STILL work while new keys do not.
    fireEvent.keyDown(document.body, { key: "b", code: "KeyB", ctrlKey: true });
    expect(sidebarHandler).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: "V", code: "KeyV", ctrlKey: true, shiftKey: true });
    expect(sidebarHandler).toHaveBeenCalledTimes(1);

    // Reveal settings.json calls revealItemInDir with the settings path.
    fireEvent.click(within(row()).getByRole("button", { name: "Reveal settings.json" }));
    await waitFor(() => expect(mocks.revealItemInDir).toHaveBeenCalledWith(file.path));

    // Leaving and returning to the page keeps the unsaved keys.
    view.unmount();
    render(
      <>
        <ShortcutsTab />
        <ShortcutSaveToasts />
      </>,
    );
    expect(row().dataset.unsavedShortcut).toBe("true");
    expect(row().textContent).toContain("Ctrl+Shift+V");
    expect(screen.getByTestId("shortcut-group-unsaved-App").textContent).toContain("1 not saved");

    // Make settings.json writable and click Try again.
    readOnly = false;
    fireEvent.click(within(row()).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(row().dataset.unsavedShortcut).toBeUndefined());
    expect(screen.queryByTestId("shortcut-group-unsaved-App")).toBeNull();
    expect(screen.queryByTestId("shortcut-save-toast")).toBeNull();
    expect(shortcuts.bindingsOf("app.toggleSidebar")).toEqual(["mod+shift+v"]);

    // New keys now work!
    fireEvent.keyDown(document.body, { key: "V", code: "KeyV", ctrlKey: true, shiftKey: true });
    expect(sidebarHandler).toHaveBeenCalledTimes(2);
    unbind();
  });

  it("drops unsaved keys and restores the row when Cancel is clicked", async () => {
    const settingsFile = await import("@/lib/settingsFile");
    const { ShortcutsTab } = await import("./ShortcutsTab");
    await settingsFile.bootSettingsFile();

    render(<ShortcutsTab />);
    const row = () => document.querySelector<HTMLElement>('[data-shortcut="app.toggleSidebar"]')!;
    fireEvent.click(within(row()).getAllByRole("button", { name: /Change$/ })[0]);
    const editor = screen.getByTestId("shortcut-editor");
    fireEvent.keyDown(within(editor).getByRole("button", { name: /^New keys for/ }), {
      key: "V",
      code: "KeyV",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.click(within(editor).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(row().dataset.unsavedShortcut).toBe("true"));
    fireEvent.click(within(row()).getByRole("button", { name: "Cancel" }));
    expect(row().dataset.unsavedShortcut).toBeUndefined();
    expect(screen.queryByTestId("shortcut-group-unsaved-App")).toBeNull();
  });
});
