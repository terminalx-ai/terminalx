import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
  invoke: invokeMock,
}));

import {
  BUILTIN_SECURITY_PROFILES,
  PRESET_UNRESTRICTED,
  PRESET_WORKSPACE_NETWORK,
  PRESET_WORKSPACE_STRICT,
  allSecurityProfiles,
  basePresetIdForProfile,
  builtinProfileById,
  compactSandboxLabel,
  defaultSecurityProfilesSettings,
  formatSandboxBackendHeadline,
  getSecurityProfilesSettingsSnapshot,
  isActiveSandboxProfile,
  osSandbox,
  resetSecurityProfilesStoreForTests,
  resolveActiveSecurityProfileForWorkspace,
  type OsSandboxStatus,
  type SecurityProfile,
  type SecurityProfilesSettings,
} from "./osSandbox";

beforeEach(() => {
  invokeMock.mockReset();
  resetSecurityProfilesStoreForTests();
});

describe("osSandbox IPC wrappers", () => {
  it("invokes os_sandbox_status", async () => {
    const mockStatus: OsSandboxStatus = {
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
    invokeMock.mockResolvedValueOnce(mockStatus);

    const result = await osSandbox.status();
    expect(invokeMock).toHaveBeenCalledWith("os_sandbox_status");
    expect(result).toEqual(mockStatus);
  });

  it("invokes list_security_profiles", async () => {
    invokeMock.mockResolvedValueOnce(BUILTIN_SECURITY_PROFILES);

    const profiles = await osSandbox.listProfiles();
    expect(invokeMock).toHaveBeenCalledWith("list_security_profiles");
    expect(profiles).toHaveLength(3);
  });

  it("invokes validate_security_profile with the candidate profile", async () => {
    const profile = builtinProfileById(PRESET_WORKSPACE_NETWORK)!;
    invokeMock.mockResolvedValueOnce({ valid: true, errors: [], warnings: [] });

    const validation = await osSandbox.validateProfile(profile);
    expect(invokeMock).toHaveBeenCalledWith("validate_security_profile", { profile });
    expect(validation).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it("invokes preview_security_profile_command with explicit arguments", async () => {
    const custom = builtinProfileById(PRESET_WORKSPACE_STRICT)!;
    invokeMock.mockResolvedValueOnce({
      profileId: PRESET_WORKSPACE_STRICT,
      enforcement: "enforce",
      backend: "seatbelt",
      sandboxApplied: true,
      program: "/usr/bin/sandbox-exec",
      args: ["-f", "<scoped-0600-profile.sb>", "--", "git", "status"],
      warnings: [],
    });

    const preview = await osSandbox.previewCommand({
      profileId: PRESET_WORKSPACE_STRICT,
      workspaceDir: "/repos/app",
      program: "git",
      args: ["status"],
      customProfile: custom,
    });
    expect(invokeMock).toHaveBeenCalledWith("preview_security_profile_command", {
      profileId: PRESET_WORKSPACE_STRICT,
      workspaceDir: "/repos/app",
      program: "git",
      args: ["status"],
      customProfile: custom,
    });
    expect(preview.sandboxApplied).toBe(true);
  });

  it("reads and persists securityProfiles settings and updates reactive snapshot", async () => {
    const next: SecurityProfilesSettings = {
      defaultProfile: PRESET_WORKSPACE_NETWORK,
      enforcementOverride: "enforce",
      profiles: [],
      projectProfiles: { "/repos/payments": PRESET_WORKSPACE_STRICT },
    };
    invokeMock.mockResolvedValueOnce(next);

    const saved = await osSandbox.saveSettings(next);
    expect(invokeMock).toHaveBeenCalledWith("set_security_profiles_settings", {
      settings: next,
    });
    expect(saved).toEqual(next);
    expect(getSecurityProfilesSettingsSnapshot()).toEqual(next);
  });
});

describe("resolveActiveSecurityProfileForWorkspace", () => {
  const customProfile: SecurityProfile = {
    id: "payments-locked",
    name: "Payments Locked",
    description: "Custom locked profile for payments",
    builtin: false,
    enforcement: "enforce",
    confineWritesToWorkspace: true,
    writablePaths: ["~/.cache/cargo"],
    deniedReadPaths: ["~/.ssh", "~/.aws"],
    networkMode: "allowlist",
    allowedDomains: ["crates.io"],
    deniedDomains: ["169.254.169.254"],
    blockGitPush: true,
    allowedMcpServers: ["github"],
  };

  it("defaults to unrestricted when settings are absent or default", () => {
    const resolved = resolveActiveSecurityProfileForWorkspace(null, "/repos/app");
    expect(resolved.id).toBe(PRESET_UNRESTRICTED);
    expect(resolved.enforcement).toBe("off");
    expect(isActiveSandboxProfile(resolved)).toBe(false);
  });

  it("resolves exact match, longest path prefix, and avoids sibling prefix collisions", () => {
    const settings: SecurityProfilesSettings = {
      defaultProfile: PRESET_UNRESTRICTED,
      enforcementOverride: null,
      profiles: [customProfile],
      projectProfiles: {
        "/repos": PRESET_WORKSPACE_NETWORK,
        "/repos/payments": "payments-locked",
      },
    };

    // Exact match
    expect(
      resolveActiveSecurityProfileForWorkspace(settings, "/repos/payments").id,
    ).toBe("payments-locked");

    // Nested worktree under /repos/payments matches longest prefix
    expect(
      resolveActiveSecurityProfileForWorkspace(
        settings,
        "/repos/payments/.raccoon/worktrees/feat-1",
      ).id,
    ).toBe("payments-locked");

    // Sibling /repos/payments-v2 must NOT match /repos/payments; falls back to /repos
    expect(
      resolveActiveSecurityProfileForWorkspace(settings, "/repos/payments-v2").id,
    ).toBe(PRESET_WORKSPACE_NETWORK);

    // Outside /repos falls back to defaultProfile
    expect(
      resolveActiveSecurityProfileForWorkspace(settings, "/other/repo").id,
    ).toBe(PRESET_UNRESTRICTED);
  });

  it("applies global enforcementOverride onto resolved profiles", () => {
    const settings: SecurityProfilesSettings = {
      defaultProfile: PRESET_WORKSPACE_STRICT,
      enforcementOverride: "warn",
      profiles: [],
      projectProfiles: {},
    };

    const resolved = resolveActiveSecurityProfileForWorkspace(settings, "/repos/app");
    expect(resolved.id).toBe(PRESET_WORKSPACE_STRICT);
    expect(resolved.enforcement).toBe("warn");
    expect(isActiveSandboxProfile(resolved)).toBe(true);
  });

  it("falls back to unrestricted when a referenced profile id does not exist", () => {
    const settings: SecurityProfilesSettings = {
      defaultProfile: "deleted-custom",
      enforcementOverride: null,
      profiles: [],
      projectProfiles: {},
    };
    const resolved = resolveActiveSecurityProfileForWorkspace(settings, "/repos/app");
    expect(resolved.id).toBe(PRESET_UNRESTRICTED);
  });

  it("never allows a custom profile to shadow a built-in preset id", () => {
    const shadowAttempt: SecurityProfile = {
      ...customProfile,
      id: PRESET_WORKSPACE_STRICT,
      name: "Shadowed Strict",
      blockGitPush: false,
    };
    const settings: SecurityProfilesSettings = {
      ...defaultSecurityProfilesSettings(),
      defaultProfile: PRESET_WORKSPACE_STRICT,
      profiles: [shadowAttempt],
    };

    const list = allSecurityProfiles(settings);
    expect(list.filter((p) => p.id === PRESET_WORKSPACE_STRICT)).toHaveLength(1);
    const resolved = resolveActiveSecurityProfileForWorkspace(settings, "/repos/app");
    expect(resolved.builtin).toBe(true);
    expect(resolved.blockGitPush).toBe(true);
  });
});

describe("sandbox presentation & helper predicates", () => {
  it("reports active sandbox state only for non-unrestricted profiles with enforcement != off", () => {
    const unrestricted = builtinProfileById(PRESET_UNRESTRICTED)!;
    expect(isActiveSandboxProfile(null)).toBe(false);
    expect(isActiveSandboxProfile(unrestricted)).toBe(false);
    expect(isActiveSandboxProfile({ ...unrestricted, enforcement: "enforce" })).toBe(false);

    const strict = builtinProfileById(PRESET_WORKSPACE_STRICT)!;
    expect(isActiveSandboxProfile(strict)).toBe(true);
    expect(isActiveSandboxProfile({ ...strict, enforcement: "warn" })).toBe(true);
    expect(isActiveSandboxProfile({ ...strict, enforcement: "off" })).toBe(false);
  });

  it("formats compact pill labels and backend headlines cleanly", () => {
    expect(compactSandboxLabel(builtinProfileById(PRESET_WORKSPACE_STRICT)!)).toBe(
      "Workspace Strict",
    );
    expect(compactSandboxLabel(builtinProfileById(PRESET_WORKSPACE_NETWORK)!)).toBe(
      "Workspace + Network",
    );
    expect(basePresetIdForProfile("workspace-network-custom")).toBe(
      PRESET_WORKSPACE_NETWORK,
    );

    expect(
      formatSandboxBackendHeadline({
        platform: "macos",
        backend: "seatbelt",
        available: true,
        supportsNetworkIsolation: true,
        supportsFilesystemIsolation: true,
        supportsSeccomp: false,
        diagnostics: [],
      }),
    ).toBe("macOS Seatbelt · Ready");

    expect(
      formatSandboxBackendHeadline({
        platform: "linux",
        backend: "bwrap",
        available: true,
        supportsNetworkIsolation: true,
        supportsFilesystemIsolation: true,
        supportsSeccomp: true,
        diagnostics: [],
      }),
    ).toBe("Linux bwrap + seccomp · Ready");

    expect(
      formatSandboxBackendHeadline({
        platform: "linux",
        backend: "bwrap",
        available: false,
        supportsNetworkIsolation: false,
        supportsFilesystemIsolation: false,
        supportsSeccomp: false,
        diagnostics: ["bwrap not found"],
      }),
    ).toBe("Linux bwrap · Unavailable");
  });
});
