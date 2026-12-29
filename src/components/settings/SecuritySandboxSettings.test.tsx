import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { openFold } from "@/test/settingsFold";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_SECURITY_PROFILES,
  PRESET_UNRESTRICTED,
  PRESET_WORKSPACE_NETWORK,
  PRESET_WORKSPACE_STRICT,
  builtinProfileById,
  customProfileIdForScope,
  type OsSandboxStatus,
  type SecurityProfile,
  type SecurityProfileCommandPreview,
  type SecurityProfileValidationResult,
  type SecurityProfilesSettings,
} from "@/lib/osSandbox";
import type { Project } from "@/types/session";

const mocks = vi.hoisted(() => ({
  status: vi.fn<() => Promise<OsSandboxStatus>>(),
  listProfiles: vi.fn<() => Promise<SecurityProfile[]>>(),
  validateProfile: vi.fn<(profile: SecurityProfile) => Promise<SecurityProfileValidationResult>>(),
  previewCommand: vi.fn<() => Promise<SecurityProfileCommandPreview>>(),
  getSettings: vi.fn<() => Promise<SecurityProfilesSettings>>(),
  saveSettings: vi.fn<(settings: SecurityProfilesSettings) => Promise<SecurityProfilesSettings>>(),
  projects: [] as Project[],
}));

vi.mock("@/lib/osSandbox", async (original) => {
  const actual = await original<typeof import("@/lib/osSandbox")>();
  return {
    ...actual,
    osSandbox: {
      status: mocks.status,
      listProfiles: mocks.listProfiles,
      validateProfile: mocks.validateProfile,
      previewCommand: mocks.previewCommand,
      getSettings: mocks.getSettings,
      saveSettings: mocks.saveSettings,
    },
  };
});

vi.mock("@/lib/settingsFile", () => ({
  useSettingsFile: () => ({ error: null, file: null, revision: 0, saveFailure: null }),
  createSettingsFile: vi.fn(async () => {}),
}));

vi.mock("@/lib/sessions", async (original) => {
  const actual = await original<typeof import("@/lib/sessions")>();
  return {
    ...actual,
    useSessionStore: () => ({ ...actual.useSessionStore(), projects: mocks.projects }),
  };
});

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

const { SecuritySandboxSettings } = await import("./SecuritySandboxSettings");

const readySeatbeltStatus: OsSandboxStatus = {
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

const defaultSettings: SecurityProfilesSettings = {
  defaultProfile: PRESET_WORKSPACE_NETWORK,
  enforcementOverride: null,
  profiles: [],
  projectProfiles: {},
};

beforeEach(() => {
  mocks.projects = [
    { path: "/repos/payments-api", name: "payments-api", kind: "git" },
    { path: "/repos/console-web", name: "console-web", kind: "git" },
  ];
  mocks.status.mockReset().mockResolvedValue(readySeatbeltStatus);
  mocks.listProfiles.mockReset().mockResolvedValue([...BUILTIN_SECURITY_PROFILES]);
  mocks.validateProfile.mockReset().mockResolvedValue({
    valid: true,
    errors: [],
    warnings: [],
  });
  mocks.previewCommand.mockReset().mockResolvedValue({
    profileId: PRESET_WORKSPACE_NETWORK,
    enforcement: "enforce",
    backend: "seatbelt",
    sandboxApplied: true,
    program: "/usr/bin/sandbox-exec",
    args: ["-f", "<scoped-0600-profile.sb>", "--", "git", "status"],
    warnings: [],
  });
  mocks.getSettings.mockReset().mockResolvedValue(structuredClone(defaultSettings));
  mocks.saveSettings.mockReset().mockImplementation(async (next) => structuredClone(next));
});

afterEach(() => {
  cleanup();
});

describe("SecuritySandboxSettings", () => {
  it("renders runtime status strip, 3 preset cards, enforcement control, and zero native <select>", async () => {
    const { container } = render(<SecuritySandboxSettings />);

    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    // Zero native <select> elements anywhere in the panel (uses OnyxSelect).
    expect(container.querySelectorAll("select")).toHaveLength(0);

    // 3 selectable built-in preset cards.
    const strictCard = screen.getByTestId(`sandbox-preset-${PRESET_WORKSPACE_STRICT}`);
    const networkCard = screen.getByTestId(`sandbox-preset-${PRESET_WORKSPACE_NETWORK}`);
    const unrestrictedCard = screen.getByTestId(`sandbox-preset-${PRESET_UNRESTRICTED}`);
    expect(strictCard.getAttribute("aria-checked")).toBe("false");
    expect(networkCard.getAttribute("aria-checked")).toBe("true");
    expect(unrestrictedCard.getAttribute("aria-checked")).toBe("false");

    // Enforcement segmented control reflects active profile enforcement.
    const enforcementGroup = screen.getByRole("radiogroup", { name: "How strictly" });
    expect(within(enforcementGroup).getByRole("radio", { name: "Enforce" }).getAttribute("aria-checked")).toBe("true");
  });

  it("renders unavailable runtime diagnostic explanation when host backend is missing", async () => {
    mocks.status.mockResolvedValueOnce({
      platform: "linux",
      backend: "bwrap",
      available: false,
      binaryPath: null,
      version: null,
      supportsNetworkIsolation: false,
      supportsFilesystemIsolation: false,
      supportsSeccomp: false,
      diagnostics: ["Install bubblewrap (`bwrap`) to enable Linux OS sandboxing."],
    });

    render(<SecuritySandboxSettings />);

    await screen.findByText("Linux bwrap · Unavailable");
    expect(screen.getByText("Unavailable")).toBeTruthy();
    expect(
      screen.getByText("Install bubblewrap (`bwrap`) to enable Linux OS sandboxing."),
    ).toBeTruthy();
  });

  it("verifies runtime and shows how a command would run, without claiming that one ran", async () => {
    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    const preview = await screen.findByTestId("sandbox-runtime-preview");
    expect(preview.textContent).toContain("A command would run inside seatbelt");
    expect(preview.textContent).not.toMatch(/\bran\b/);
    expect(preview.textContent).toContain("/usr/bin/sandbox-exec");
    expect(mocks.previewCommand).toHaveBeenCalledTimes(1);
  });

  it("says what Enforce and Warn do on a computer that cannot keep the limits", async () => {
    mocks.status.mockResolvedValue({ ...readySeatbeltStatus, platform: "windows", backend: "none", available: false, binaryPath: null, supportsNetworkIsolation: false, supportsFilesystemIsolation: false, diagnostics: ["No sandbox here."] });
    mocks.previewCommand.mockResolvedValue({ profileId: PRESET_WORKSPACE_NETWORK, enforcement: "enforce", backend: "none", sandboxApplied: false, program: "git", args: ["status"], warnings: [], blockedReason: "No sandbox here." });
    render(<SecuritySandboxSettings />);
    await screen.findByText("This computer cannot keep these limits, so a chat that needs them does not start.");
    expect(screen.queryByText("What crosses a limit is stopped.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect((await screen.findByTestId("sandbox-runtime-preview")).textContent).toContain("A command would not start");
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "How strictly" })).getByRole("radio", { name: "Warn" }));
    await screen.findByText("This computer cannot keep these limits, so chats run without them.");
  });

  it("does not say that Warn lets through what the system still stops", async () => {
    mocks.getSettings.mockResolvedValue({ ...structuredClone(defaultSettings), enforcementOverride: "warn" });
    render(<SecuritySandboxSettings />);
    await screen.findByText("Chats are held to the same limits, but where one cannot be kept, work goes on anyway.");
    expect(screen.queryByText(/you are told/)).toBeNull();
  });

  it("switches presets and enforcement mode and persists via set_security_profiles_settings", async () => {
    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    fireEvent.click(screen.getByTestId(`sandbox-preset-${PRESET_WORKSPACE_STRICT}`));
    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ defaultProfile: PRESET_WORKSPACE_STRICT }),
      ),
    );
    expect(
      screen.getByTestId(`sandbox-preset-${PRESET_WORKSPACE_STRICT}`).getAttribute("aria-checked"),
    ).toBe("true");

    const enforcementGroup = screen.getByRole("radiogroup", { name: "How strictly" });
    fireEvent.click(within(enforcementGroup).getByRole("radio", { name: "Warn" }));
    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultProfile: PRESET_WORKSPACE_STRICT,
          enforcementOverride: "warn",
        }),
      ),
    );
  });

  it("says of each check what it stops, only logs, or leaves out, under every strictness", async () => {
    const shown = async (enforcementOverride: SecurityProfilesSettings["enforcementOverride"]) => {
      mocks.getSettings.mockResolvedValue({ ...structuredClone(defaultSettings), enforcementOverride });
      const { container } = render(<SecuritySandboxSettings />);
      await screen.findByText("macOS Seatbelt · Ready");
      openFold("Exact rules");
      const text = container.textContent!;
      cleanup();
      return text;
    };
    const enforced = await shown("enforce");
    expect(enforced).toContain("An agent can still push from its own shell.");
    expect(enforced).toContain("Servers you added, or in an agent’s own settings, are not checked.");
    const warned = await shown("warn");
    expect(warned.match(/Nothing is stopped\./g)).toHaveLength(2);
    expect(warned).not.toMatch(/Stops a push|Refuses a server/);
    const off = await shown("off");
    expect(off.match(/Not checked while How strictly is Off\./g)).toHaveLength(2);
    for (const text of [enforced, warned, off]) {
      expect(text).not.toMatch(/No git push|Agents cannot push|just the ones you name|nowhere else/);
      expect(text).toContain("in this project and in temporary folders");
      expect(text).toContain("temporary folders and tool caches");
    }
  });

  it("adds and removes writable paths, denied paths, network domains, and toggles guards with validation", async () => {
    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    // Add a writable path chip
    fireEvent.click(screen.getByRole("button", { name: "Add path" }));
    const writableInput = screen.getByRole("textbox", { name: "Add writable path" });
    fireEvent.change(writableInput, { target: { value: "~/.cache/cargo" } });
    fireEvent.keyDown(writableInput, { key: "Enter" });

    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultProfile: "workspace-network-custom",
          profiles: [
            expect.objectContaining({
              id: "workspace-network-custom",
              writablePaths: expect.arrayContaining(["~/.cache/cargo"]),
            }),
          ],
        }),
      ),
    );
    expect(screen.getByText("~/.cache/cargo")).toBeTruthy();

    // Add a denied sensitive path
    fireEvent.click(screen.getByRole("button", { name: "Deny path" }));
    const denyPathInput = screen.getByRole("textbox", { name: "Add denied sensitive path" });
    fireEvent.change(denyPathInput, { target: { value: "~/.ssh" } });
    fireEvent.keyDown(denyPathInput, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("~/.ssh")).toBeTruthy());

    // Switch network mode to Allowlist and add an allowed domain
    const networkGroup = screen.getByRole("radiogroup", { name: "Network mode" });
    fireEvent.click(within(networkGroup).getByRole("radio", { name: "Allowlist" }));
    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          profiles: [
            expect.objectContaining({ networkMode: "allowlist" }),
          ],
        }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Allow domain" }));
    const domainInput = screen.getByRole("textbox", { name: "Add allowed domain" });
    fireEvent.change(domainInput, { target: { value: "crates.io" } });
    fireEvent.keyDown(domainInput, { key: "Enter" });
    await waitFor(() => expect(screen.getByText("crates.io")).toBeTruthy());

    // Toggle Git Push Guard and MCP Server Allowlist
    fireEvent.click(screen.getByRole("switch", { name: "Check for git push" }));
    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          profiles: [expect.objectContaining({ blockGitPush: true })],
        }),
      ),
    );

    fireEvent.click(screen.getByRole("switch", { name: "Check MCP servers agents add" }));
    await screen.findByRole("button", { name: "Allow server" });

    // Reset to preset defaults
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultProfile: PRESET_WORKSPACE_NETWORK,
          profiles: [],
        }),
      ),
    );
  });

  it("surfaces live validate_security_profile errors and blocks invalid persistence", async () => {
    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    mocks.validateProfile.mockResolvedValueOnce({
      valid: false,
      errors: ["writablePaths[2]: path entry must not contain `..` traversal segments"],
      warnings: [],
    });

    fireEvent.click(screen.getByRole("button", { name: "Add path" }));
    const input = screen.getByRole("textbox", { name: "Add writable path" });
    fireEvent.change(input, { target: { value: "../etc" } });
    fireEvent.keyDown(input, { key: "Enter" });

    const errorBanner = await screen.findByTestId("sandbox-error-banner");
    expect(errorBanner.textContent).toContain("traversal segments");
    expect(mocks.saveSettings).not.toHaveBeenCalled();
  });

  it("editing project A leaves project B completely unchanged, and resetting project A preserves project B and global settings", async () => {
    mocks.getSettings.mockResolvedValueOnce({
      defaultProfile: PRESET_WORKSPACE_NETWORK,
      enforcementOverride: "warn",
      profiles: [],
      projectProfiles: {},
    });

    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    const scopeButton = screen.getByRole("combobox", { name: "Security profile scope" });

    // Switch scope to Project A (/repos/payments-api)
    fireEvent.click(scopeButton);
    fireEvent.click(await screen.findByRole("option", { name: /payments-api/i }));

    // Add a writable path for Project A
    fireEvent.click(screen.getByRole("button", { name: "Add path" }));
    const inputA = screen.getByRole("textbox", { name: "Add writable path" });
    fireEvent.change(inputA, { target: { value: "~/.cache/payments" } });
    fireEvent.keyDown(inputA, { key: "Enter" });

    const expectedIdA = customProfileIdForScope(
      PRESET_WORKSPACE_NETWORK,
      "/repos/payments-api",
    );
    await waitFor(() =>
      expect(mocks.saveSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultProfile: PRESET_WORKSPACE_NETWORK,
          enforcementOverride: "warn",
          projectProfiles: { "/repos/payments-api": expectedIdA },
          profiles: [
            expect.objectContaining({
              id: expectedIdA,
              writablePaths: expect.arrayContaining(["~/.cache/payments"]),
            }),
          ],
        }),
      ),
    );

    // Switch scope to Project B (/repos/console-web)
    fireEvent.click(scopeButton);
    fireEvent.click(await screen.findByRole("option", { name: /console-web/i }));

    // Add a different writable path for Project B
    fireEvent.click(screen.getByRole("button", { name: "Add path" }));
    const inputB = screen.getByRole("textbox", { name: "Add writable path" });
    fireEvent.change(inputB, { target: { value: "~/.cache/console" } });
    fireEvent.keyDown(inputB, { key: "Enter" });

    const expectedIdB = customProfileIdForScope(
      PRESET_WORKSPACE_NETWORK,
      "/repos/console-web",
    );
    expect(expectedIdB).not.toBe(expectedIdA);

    await waitFor(() => {
      const lastCall = mocks.saveSettings.mock.calls.at(-1)?.[0];
      expect(lastCall?.defaultProfile).toBe(PRESET_WORKSPACE_NETWORK);
      expect(lastCall?.enforcementOverride).toBe("warn");
      expect(lastCall?.projectProfiles).toEqual({
        "/repos/payments-api": expectedIdA,
        "/repos/console-web": expectedIdB,
      });
      const profA = lastCall?.profiles.find((p) => p.id === expectedIdA);
      const profB = lastCall?.profiles.find((p) => p.id === expectedIdB);
      expect(profA?.writablePaths).toContain("~/.cache/payments");
      expect(profA?.writablePaths).not.toContain("~/.cache/console");
      expect(profB?.writablePaths).toContain("~/.cache/console");
      expect(profB?.writablePaths).not.toContain("~/.cache/payments");
    });

    // Switch back to Project A and click "Reset"
    fireEvent.click(scopeButton);
    fireEvent.click(await screen.findByRole("option", { name: /payments-api/i }));
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));

    await waitFor(() => {
      const lastCall = mocks.saveSettings.mock.calls.at(-1)?.[0];
      // Global settings and enforcementOverride remain untouched!
      expect(lastCall?.defaultProfile).toBe(PRESET_WORKSPACE_NETWORK);
      expect(lastCall?.enforcementOverride).toBe("warn");
      // Project A reset to base preset; Project B completely untouched!
      expect(lastCall?.projectProfiles).toEqual({
        "/repos/payments-api": PRESET_WORKSPACE_NETWORK,
        "/repos/console-web": expectedIdB,
      });
      // Unreferenced Project A custom profile deleted; Project B custom profile preserved!
      expect(lastCall?.profiles.some((p) => p.id === expectedIdA)).toBe(false);
      expect(lastCall?.profiles.find((p) => p.id === expectedIdB)?.writablePaths).toContain(
        "~/.cache/console",
      );
    });
  });

  it("preserves a shared custom profile when resetting project A if project B still references it", async () => {
    const sharedProfile: SecurityProfile = {
      ...builtinProfileById(PRESET_WORKSPACE_NETWORK)!,
      id: "workspace-network-custom",
      name: "Workspace + network (custom)",
      builtin: false,
      writablePaths: ["~/.cache/shared"],
    };
    mocks.getSettings.mockResolvedValueOnce({
      defaultProfile: PRESET_UNRESTRICTED,
      enforcementOverride: "warn",
      profiles: [sharedProfile],
      projectProfiles: {
        "/repos/payments-api": sharedProfile.id,
        "/repos/console-web": sharedProfile.id,
      },
    });

    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    const scopeButton = screen.getByRole("combobox", { name: "Security profile scope" });
    fireEvent.click(scopeButton);
    fireEvent.click(await screen.findByRole("option", { name: /payments-api/i }));

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));

    await waitFor(() => {
      const lastCall = mocks.saveSettings.mock.calls.at(-1)?.[0];
      expect(lastCall?.defaultProfile).toBe(PRESET_UNRESTRICTED);
      expect(lastCall?.enforcementOverride).toBe("warn");
      expect(lastCall?.projectProfiles).toEqual({
        "/repos/payments-api": PRESET_WORKSPACE_NETWORK,
        "/repos/console-web": sharedProfile.id,
      });
      expect(lastCall?.profiles.some((p) => p.id === sharedProfile.id)).toBe(true);
    });
  });

  it("surfaces allowlist advisory warning in warn mode and fails closed in enforce mode", async () => {
    const allowlistWarnProfile: SecurityProfile = {
      ...builtinProfileById(PRESET_WORKSPACE_NETWORK)!,
      id: "workspace-network-custom",
      name: "Workspace + network (custom)",
      builtin: false,
      enforcement: "warn",
      networkMode: "allowlist",
      allowedDomains: ["crates.io"],
    };
    mocks.getSettings.mockResolvedValueOnce({
      defaultProfile: allowlistWarnProfile.id,
      enforcementOverride: "warn",
      profiles: [allowlistWarnProfile],
      projectProfiles: {},
    });

    render(<SecuritySandboxSettings />);
    await screen.findByText("macOS Seatbelt · Ready");
    openFold("Exact rules");

    const diag = await screen.findByTestId("sandbox-allowlist-diagnostic");
    expect(diag.textContent).toContain("advisory-only");
  });
});
