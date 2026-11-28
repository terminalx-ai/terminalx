import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { invoke: backend.invoke, Channel: class {} };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ message: vi.fn(), open: vi.fn() }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
vi.mock("@/lib/confirm", () => ({ confirmInApp: vi.fn(async () => true), chooseInApp: vi.fn(async () => "action") }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => undefined), openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: async () => true, requestPermission: async () => "granted", sendNotification: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: async () => undefined, label: "main" }) }));
vi.mock("@/components/editor/DiffEditorPane", () => ({ DiffEditorPane: () => <div>Review diff</div> }));
vi.mock("@/components/changes/PrPanel", () => ({ PrPanel: () => <div>Review PR</div> }));
vi.mock("@/components/changes/ConflictView", () => ({ ConflictView: () => <div>Review conflict</div> }));

import { backend, FEATURE } from "@/test/tabsBackend";
import { TabsHarness } from "@/test/TabsHarness";
import { bootSessions, refreshSessions, selectSession } from "@/lib/sessions";
import { bootBrowser, refreshBrowserPages } from "@/lib/browser";
import { dropSessionTerminals, openTerminal, setSelectedAgent } from "@/lib/terminal";
import { resetTabLayouts } from "@/lib/tabLayouts";
import { setPrefs } from "@/lib/prefs";

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const pressModT = (target: Element) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "t", code: "KeyT" });
  act(() => void target.dispatchEvent(event));
};

beforeEach(async () => {
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  setPrefs({ shortcuts: {}, newTabPresets: [], defaultNewTab: "" });
  backend.reset();
  await bootSessions();
  await refreshSessions();
  dropSessionTerminals(["a", "b", "other"]);
  await bootBrowser();
  await refreshBrowserPages();
  resetTabLayouts();
  await openTerminal("a", FEATURE);
  selectSession("a");
  setSelectedAgent("a", "a1");
  backend.calls = [];
});

afterEach(() => {
  cleanup();
});

describe("TabStrip new-tab presets and Default for new tabs (PRO-192)", () => {
  it("lists saved presets under Presets in the + menu and launches the preset command in a new terminal tab", async () => {
    setPrefs({
      newTabPresets: [{ id: "logs", name: "Tail logs", command: "tail -f app.log" }],
      defaultNewTab: "",
    });
    render(<TabsHarness />);

    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    expect(await screen.findByText("Presets")).toBeTruthy();
    const presetItem = screen.getByRole("menuitem", { name: "Tail logs" });
    expect(presetItem.textContent).toContain("tail -f app.log");

    fireEvent.click(presetItem);
    await flush();
    expect(backend.callsOf("pty_spawn").at(-1)).toMatchObject({
      cwd: FEATURE,
      title: "Tail logs",
      command: "tail -f app.log",
    });
  });

  it("applies a preset default to both ⌘T and primary + click while keeping the menu button available", async () => {
    setPrefs({
      newTabPresets: [{ id: "repl", name: "Node REPL", command: "node" }],
      defaultNewTab: "preset:repl",
    });
    render(<TabsHarness />);

    // Primary + click starts the preset directly.
    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    await flush();
    expect(backend.callsOf("pty_spawn").at(-1)).toMatchObject({
      cwd: FEATURE,
      title: "Node REPL",
      command: "node",
    });

    // ⌘T also starts the preset directly.
    backend.calls = [];
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    pressModT(composer);
    await flush();
    expect(backend.callsOf("pty_spawn").at(-1)).toMatchObject({
      cwd: FEATURE,
      title: "Node REPL",
      command: "node",
    });

    // The adjacent menu button still opens the full menu with Presets.
    fireEvent.click(screen.getByRole("button", { name: "New tab menu" }));
    expect(await screen.findByText("Presets")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Node REPL" })).toBeTruthy();
  });

  it("applies plain Terminal and installed agent defaults to ⌘T and primary + click", async () => {
    setPrefs({ defaultNewTab: "terminal" });
    const view = render(<TabsHarness />);

    fireEvent.click(screen.getByRole("button", { name: "New tab" }));
    await flush();
    expect(backend.callsOf("pty_spawn").at(-1)).toMatchObject({ cwd: FEATURE });
    expect(backend.callsOf("pty_spawn").at(-1)?.command).toBeNull();

    // Switch default to Codex agent and trigger via ⌘T.
    act(() => setPrefs({ defaultNewTab: "agent:codex" }));
    backend.calls = [];
    const composer = screen.getByRole("textbox", { name: "Composer" });
    composer.focus();
    pressModT(composer);
    await flush();
    expect(backend.callsOf("add_tab").at(-1)).toMatchObject({
      sessionId: "a",
      tab: expect.objectContaining({ harness: "codex" }),
    });
    view.unmount();
  });
});
