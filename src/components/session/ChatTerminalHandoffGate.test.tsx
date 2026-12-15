import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteExperimentalSettings, resetExperimentalSettingsForTests } from "@/lib/experimentalSettings";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return {
    Channel: class {},
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "repo_mirror_status") return { source: null, root: "/repo", active: false, error: null };
      if (command === "work_status") return { isRepo: true, dirty: false, branch: "main", upstream: null, ahead: 0, behind: 0, defaultBranch: "origin/main", aheadOfBase: 0, head: "abc" };
      if (command === "experimental_settings") return { nativeCodex: false, experimentalChatTerminalHandoff: false, experimentalLegacyPtyAgent: false };
      return backend.invoke(command, args);
    },
  };
});
vi.mock("@tauri-apps/api/event", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return { listen: backend.listen };
});
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(async () => true), message: vi.fn(async () => undefined), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => undefined), openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ isPermissionGranted: async () => true, requestPermission: async () => "granted", sendNotification: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: async () => undefined, label: "main" }) }));
vi.mock("@/lib/account", () => {
  const account = { status: { state: "signed-out", identity: null, expiresAt: null, lastError: null, organizations: [] } };
  return { useAccount: () => account, getAccount: () => account, subscribeAccount: () => () => undefined, refreshAccount: vi.fn() };
});
vi.mock("@/lib/theme", () => ({ useTheme: () => ({ resolvedMode: "dark" }) }));
vi.mock("@/lib/mobileDriver", () => ({ useMobileDrivenTabs: () => new Set<string>() }));
vi.mock("@/lib/models", async (original) => ({ ...(await original<typeof import("@/lib/models")>()), useModels: () => [], loadModels: vi.fn() }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: ({ id }: { id: string }) => <div data-testid="xterm">{id}</div>, createTerminal: () => undefined }));
vi.mock("@/components/browser/BrowserView", () => ({ BrowserView: () => <div data-testid="browser-view" /> }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/chat/Composer", () => ({ Composer: () => <div data-testid="composer" /> }));

const { backend, FEATURE, session: sessionEntry, tab } = await import("@/test/tabsBackend");
const { bootSessions, refreshEverything, getSessionStore } = await import("@/lib/sessions");
const { setPrefs } = await import("@/lib/prefs");
const { SessionView } = await import("./SessionView");
const { TerminalViewSwitch } = await import("./WorkspacePanes");

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
const openMenu = (element: HTMLElement) => fireEvent.pointerDown(element, { button: 0, ctrlKey: false, pointerType: "mouse" });

async function renderSession(tabStrip = false) {
  setPrefs({ tabStrip, panelOpen: false, shortcuts: {} });
  backend.sessions = [sessionEntry("gate-s1", FEATURE, [tab("t1", 1)], { title: "Structured chat", branch: "main" })];
  await bootSessions();
  await act(async () => { await refreshEverything(); });
  const session = getSessionStore().sessions.find((entry) => entry.id === "gate-s1")!;
  render(<TooltipProvider><SessionView session={session} sidebarOpen onToggleSidebar={() => undefined} /></TooltipProvider>);
  await flush();
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  backend.reset();
  resetExperimentalSettingsForTests();
});

afterEach(() => {
  cleanup();
  resetExperimentalSettingsForTests();
});

describe("PRO-606: Settings → Experimental gate for Chat↔Terminal handoff", () => {
  it("hides Chat↔Terminal handoff toggle in header, tab strip, and session menu by default", async () => {
    await renderSession(false);

    // Header button is hidden when Experimental flag is OFF (default).
    expect(screen.queryByRole("button", { name: "Show terminal view" })).toBeNull();
    expect(screen.queryByTestId("strip-terminal-view")).toBeNull();

    // Session menu omits the "Open in terminal view" row when OFF.
    openMenu(screen.getByTestId("session-menu-trigger"));
    await flush();
    const menu = screen.getByTestId("session-menu");
    expect(menu.querySelector('[data-row="terminal-view"]')).toBeNull();
  });

  it("shows Chat↔Terminal handoff toggle in header and session menu when Experimental is toggled ON", async () => {
    await renderSession(false);
    expect(screen.queryByRole("button", { name: "Show terminal view" })).toBeNull();

    act(() => {
      noteExperimentalSettings({
        nativeCodex: false,
        experimentalChatTerminalHandoff: true,
        experimentalLegacyPtyAgent: false,
      });
    });

    await waitFor(() => expect(screen.getByRole("button", { name: "Show terminal view" })).toBeTruthy());

    openMenu(screen.getByTestId("session-menu-trigger"));
    await flush();
    const menu = screen.getByTestId("session-menu");
    expect(menu.querySelector('[data-row="terminal-view"]')).not.toBeNull();
  });

  it("never renders a center tab strip even if legacy tabStrip pref is set, and gates the header switch uniformly", async () => {
    await renderSession(true);
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();
    expect(screen.queryByTestId("strip-terminal-view")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show terminal view" })).toBeNull();

    // Toggling Experimental ON reveals the header switch immediately without bringing back a center tab strip.
    act(() => {
      noteExperimentalSettings({
        nativeCodex: false,
        experimentalChatTerminalHandoff: true,
      });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Show terminal view" })).toBeTruthy());
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();

    // Toggling Experimental back OFF hides it again.
    act(() => {
      noteExperimentalSettings({
        nativeCodex: false,
        experimentalChatTerminalHandoff: false,
      });
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Show terminal view" })).toBeNull());
  });

  it("gates remote/cloud TerminalViewSwitch uniformly when Experimental is OFF and reveals it when ON", async () => {
    const s = sessionEntry("gate-cloud", FEATURE, [tab("ct1", 1)], { title: "Cloud chat", branch: "main" });
    const onToggle = vi.fn();
    render(<TerminalViewSwitch session={s} tab={s.tabs[0]} onToggle={onToggle} />);
    expect(screen.queryByTestId("strip-terminal-view")).toBeNull();

    act(() => {
      noteExperimentalSettings({
        nativeCodex: false,
        experimentalChatTerminalHandoff: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId("strip-terminal-view")).toBeTruthy());

    act(() => {
      noteExperimentalSettings({
        nativeCodex: false,
        experimentalChatTerminalHandoff: false,
      });
    });
    await waitFor(() => expect(screen.queryByTestId("strip-terminal-view")).toBeNull());
  });
});
