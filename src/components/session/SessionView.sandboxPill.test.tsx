import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRESET_UNRESTRICTED,
  PRESET_WORKSPACE_NETWORK,
  PRESET_WORKSPACE_STRICT,
  builtinProfileById,
  noteOsSandboxStatus,
  noteSecurityProfilesSettings,
  resetSecurityProfilesStoreForTests,
  type OsSandboxStatus,
} from "@/lib/osSandbox";

const openRowMock = vi.hoisted(() => vi.fn());
const mockSandboxStatus = vi.hoisted(() => ({
  current: {
    platform: "macos",
    backend: "seatbelt",
    available: true,
    binaryPath: "/usr/bin/sandbox-exec",
    version: null,
    supportsNetworkIsolation: true,
    supportsFilesystemIsolation: true,
    supportsSeccomp: false,
    diagnostics: [],
  } as OsSandboxStatus,
}));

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
      if (command === "os_sandbox_status") return mockSandboxStatus.current;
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
  mockSandboxStatus.current = {
    platform: "macos",
    backend: "seatbelt",
    available: true,
    binaryPath: "/usr/bin/sandbox-exec",
    version: null,
    supportsNetworkIsolation: true,
    supportsFilesystemIsolation: true,
    supportsSeccomp: false,
    diagnostics: [],
  };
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
    await waitFor(() =>
      expect(pill.getAttribute("data-sandbox-state")).toBe("enforced"),
    );
    expect(pill.textContent).toContain("Sandbox:");
    expect(pill.textContent).toContain("Workspace Strict");
    expect(screen.queryByTestId("session-sandbox-pill-status")).toBeNull();

    fireEvent.click(pill);
    expect(openRowMock).toHaveBeenCalledWith("securitySandbox.profile");
  });

  it("indicates unavailable/blocked state honestly when enforcement is enforce and host backend is unavailable", async () => {
    mockSandboxStatus.current = {
      platform: "linux",
      backend: "bwrap",
      available: false,
      binaryPath: null,
      version: null,
      supportsNetworkIsolation: false,
      supportsFilesystemIsolation: false,
      supportsSeccomp: false,
      diagnostics: ["bubblewrap (`bwrap`) binary was not found"],
    };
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
    await waitFor(() =>
      expect(pill.getAttribute("data-sandbox-state")).toBe("unavailable-blocked"),
    );
    expect(pill.getAttribute("aria-label")).toContain("Unavailable");
    expect(screen.getByTestId("session-sandbox-pill-status").textContent).toContain("Unavailable");
  });

  it("indicates unavailable warn state when enforcement is warn and host backend is unavailable", async () => {
    await renderLocalSession();

    act(() => {
      noteOsSandboxStatus({
        platform: "windows",
        backend: "none",
        available: false,
        binaryPath: null,
        version: null,
        supportsNetworkIsolation: false,
        supportsFilesystemIsolation: false,
        supportsSeccomp: false,
        diagnostics: ["local OS sandboxing is not implemented on `windows`"],
      });
      noteSecurityProfilesSettings({
        defaultProfile: PRESET_WORKSPACE_STRICT,
        enforcementOverride: "warn",
        profiles: [],
        projectProfiles: {},
      });
    });

    const pill = await screen.findByTestId("session-sandbox-pill");
    await waitFor(() =>
      expect(pill.getAttribute("data-sandbox-state")).toBe("unavailable-warn"),
    );
    expect(screen.getByTestId("session-sandbox-pill-status").textContent).toContain("Unavailable");
  });

  it("indicates blocked state when enforce mode uses networkMode allowlist", async () => {
    await renderLocalSession();

    act(() => {
      noteSecurityProfilesSettings({
        defaultProfile: "allowlist-custom",
        enforcementOverride: "enforce",
        profiles: [
          {
            ...builtinProfileById(PRESET_WORKSPACE_NETWORK)!,
            id: "allowlist-custom",
            name: "Allowlist Custom",
            builtin: false,
            networkMode: "allowlist",
            allowedDomains: ["crates.io"],
          },
        ],
        projectProfiles: {},
      });
    });

    const pill = await screen.findByTestId("session-sandbox-pill");
    await waitFor(() =>
      expect(pill.getAttribute("data-sandbox-state")).toBe("blocked"),
    );
    expect(screen.getByTestId("session-sandbox-pill-status").textContent).toContain("Blocked");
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
