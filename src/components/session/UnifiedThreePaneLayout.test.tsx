import "@testing-library/dom";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return {
    Channel: class {},
    convertFileSrc: (path: string) => path,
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
const { getPrefs, setPrefs } = await import("@/lib/prefs");
const { branchSessionsAsTabs } = await import("@/lib/tabLayouts");
const { hasFileTabs, openFile, getEditors, dropEditors } = await import("@/lib/editors");
const { SessionView } = await import("./SessionView");
const { showMachineTabStrip } = await import("@/components/machines/MachineSession");

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

beforeEach(() => {
  localStorage.clear();
  backend.reset();
  dropEditors(() => true);
});

afterEach(() => {
  cleanup();
});

describe("Unified 3-pane Chat-first layout (Left = Sessions, Center = Chat only, Right = Tools)", () => {
  it("disables center tab strips and branch-tab folding even if legacy prefs were persisted", () => {
    setPrefs({ tabStrip: true, branchSessions: "tabs" });
    expect(branchSessionsAsTabs(getPrefs())).toBe(false);
    expect(hasFileTabs("local-session-1")).toBe(false);
    expect(showMachineTabStrip({ tabs: [tab("t1", 1), tab("t2", 2)] }, false)).toBe(false);
    expect(showMachineTabStrip({ tabs: [tab("t1", 1), tab("t2", 2)] }, true)).toBe(false);
  });

  it("renders zero center tab strip and zero center New tab button on Local PC even with multiple agent tabs", async () => {
    setPrefs({ tabStrip: true, branchSessions: "tabs", panelOpen: true, shortcuts: {} });
    backend.sessions = [
      sessionEntry("multi-local", FEATURE, [tab("t1", 1, { title: "First chat" }), tab("t2", 2, { title: "Second chat" })], {
        title: "Multi-tab local session",
        branch: "main",
      }),
    ];
    await bootSessions();
    await act(async () => {
      await refreshEverything();
    });
    const session = getSessionStore().sessions.find((entry) => entry.id === "multi-local")!;
    render(
      <TooltipProvider>
        <SessionView session={session} sidebarOpen onToggleSidebar={() => undefined} />
      </TooltipProvider>,
    );
    await flush();
    await flush();

    // Center column has zero tab bars or New tab buttons.
    expect(screen.queryByTestId("workspace-tab-strip")).toBeNull();
    expect(screen.queryByTestId("header-tab-actions")).toBeNull();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    expect(screen.getByTestId("composer")).toBeTruthy();

    // Right Sidebar Hub exposes Browser, Files, Changes, and Terminal.
    const hub = await screen.findByTestId("right-panel-new-tab-hub");
    expect(hub).toBeTruthy();
    expect(screen.getByTestId("hub-open-files")).toBeTruthy();
    expect(screen.getByTestId("hub-open-browser")).toBeTruthy();
    expect(screen.getByTestId("hub-open-terminal")).toBeTruthy();
    expect(screen.getByTestId("hub-open-changes")).toBeTruthy();
  });

  it("routes openFile into the Right Sidebar (placement: panel) instead of creating a center tab", () => {
    const id = openFile("local-s1", "/repo", "src/App.tsx");
    const entry = getEditors().editors.find((item) => item.id === id);
    expect(entry).toBeTruthy();
    expect(entry && "placement" in entry ? entry.placement : undefined).toBe("panel");
    expect(getPrefs().panelOpen).toBe(true);
  });
});
