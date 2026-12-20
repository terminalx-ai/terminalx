import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRESET_UNRESTRICTED,
  PRESET_WORKSPACE_NETWORK,
  PRESET_WORKSPACE_STRICT,
  noteSecurityProfilesSettings,
  resetSecurityProfilesStoreForTests,
} from "@/lib/osSandbox";

const openRowMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/settingsLinks", async (original) => ({
  ...(await original<typeof import("@/lib/settingsLinks")>()),
  openSettingRow: openRowMock,
}));

vi.mock("@tauri-apps/api/core", async () => {
  const { backend } = await import("@/test/tabsBackend");
  return {
    Channel: class {},
    convertFileSrc: (path: string) => path,
    invoke: async (command: string, args: Record<string, unknown> = {}) => {
      if (command === "repo_mirror_status") return { source: null, root: "/repo", active: false, error: null };
      if (command === "work_status") return { isRepo: true, dirty: false, branch: "main", upstream: null, ahead: 0, behind: 0, defaultBranch: "origin/main", aheadOfBase: 0, head: "abc" };
      if (command === "branch_step_refresh") return null;
      if (command === "external_apps_list") return [];
      if (command === "security_profiles_settings") {
        return {
          defaultProfile: PRESET_UNRESTRICTED,
          enforcementOverride: null,
          profiles: [],
          projectProfiles: {},
        };
      }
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
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { noteExperimentalSettings, resetExperimentalSettingsForTests } = await import("@/lib/experimentalSettings");

const flush = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

async function renderLocalSession() {
  backend.sessions = [
    sessionEntry("sandbox-test", FEATURE, [tab("t1", 1)], {
      title: "Webhook retries",
      branch: "feat/webhook-retries",
      worktreeName: "webhook-retries",
    }),
  ];
  await bootSessions();
  await act(async () => {
    await refreshEverything();
  });
  const session = getSessionStore().sessions.find((entry) => entry.id === "sandbox-test")!;
  render(
    <TooltipProvider>
      <SessionView session={session} sidebarOpen onToggleSidebar={() => undefined} />
    </TooltipProvider>,
  );
  await flush();
}

beforeEach(() => {
  localStorage.clear();
  backend.reset();
  backend.pages = [];
  openRowMock.mockReset();
  resetSecurityProfilesStoreForTests();
  noteExperimentalSettings({ nativeCodex: false });
  setPrefs({ tabStrip: false, panelOpen: false, zenMode: false, shortcuts: {} });
});

afterEach(() => {
  cleanup();
  resetExperimentalSettingsForTests();
  resetSecurityProfilesStoreForTests();
});

describe("SessionView compact Sandbox pill", () => {
  it("renders zero extra sandbox elements when the active profile is unrestricted", async () => {
    await renderLocalSession();
    expect(screen.queryByTestId("session-sandbox-pill")).toBeNull();
  });

  it("renders Sandbox pill when a non-unrestricted profile is active and opens Security & Sandbox settings on click", async () => {
    await renderLocalSession();

    act(() => {
      noteSecurityProfilesSettings({
        defaultProfile: PRESET_WORKSPACE_STRICT,
        enforcementOverride: null,
        profiles: [],
        projectProfiles: {},
      });
    });

    const pill = await screen.findByTestId("session-sandbox-pill");
    expect(pill.textContent).toContain("Sandbox:");
    expect(pill.textContent).toContain("Workspace Strict");

    fireEvent.click(pill);
    expect(openRowMock).toHaveBeenCalledWith("securitySandbox.profile");
  });

  it("hides the Sandbox pill when enforcement override is set to off", async () => {
    await renderLocalSession();

    act(() => {
      noteSecurityProfilesSettings({
        defaultProfile: PRESET_WORKSPACE_NETWORK,
        enforcementOverride: "off",
        profiles: [],
        projectProfiles: {},
      });
    });
    await flush();

    expect(screen.queryByTestId("session-sandbox-pill")).toBeNull();
  });
});
