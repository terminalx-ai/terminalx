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
  customProfileIdForScope,
  defaultSecurityProfilesSettings,
  describeSessionSandboxPill,
  formatSandboxBackendHeadline,
  getOsSandboxStatusSnapshot,
  getSecurityProfilesSettingsSnapshot,
  isActiveSandboxProfile,
  osSandbox,
  prepareScopedProfileMutation,
  resetScopedProfileToPresetDefaults,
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
    expect(getOsSandboxStatusSnapshot()).toEqual(mockStatus);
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

  it("derives honest session sandbox pill state from profile and host os_sandbox_status", () => {
    const strict = builtinProfileById(PRESET_WORKSPACE_STRICT)!;
    const readyStatus: OsSandboxStatus = {
      platform: "macos",
      backend: "seatbelt",
      available: true,
      binaryPath: "/usr/bin/sandbox-exec",
      supportsNetworkIsolation: true,
      supportsFilesystemIsolation: true,
      supportsSeccomp: false,
      diagnostics: [],
    };
    const unavailableStatus: OsSandboxStatus = {
      platform: "linux",
      backend: "bwrap",
      available: false,
      supportsNetworkIsolation: false,
      supportsFilesystemIsolation: false,
      supportsSeccomp: false,
      diagnostics: ["bubblewrap (`bwrap`) binary was not found"],
    };

    const enforced = describeSessionSandboxPill(strict, readyStatus);
    expect(enforced.state).toBe("enforced");
    expect(enforced.dotTone).toBe("ok");
    expect(enforced.statusBadge).toBeNull();

    const blockedUnavailable = describeSessionSandboxPill(strict, unavailableStatus);
    expect(blockedUnavailable.state).toBe("unavailable-blocked");
    expect(blockedUnavailable.dotTone).toBe("error");
    expect(blockedUnavailable.statusBadge).toBe("Unavailable");
    expect(blockedUnavailable.tooltip).toContain("enforce blocked");
    expect(blockedUnavailable.tooltip).toContain("bwrap");

    const warnUnavailable = describeSessionSandboxPill(
      { ...strict, enforcement: "warn" },
      unavailableStatus,
    );
    expect(warnUnavailable.state).toBe("unavailable-warn");
    expect(warnUnavailable.dotTone).toBe("warn");
    expect(warnUnavailable.statusBadge).toBe("Unavailable");
    expect(warnUnavailable.tooltip).toContain("unsandboxed");

    const checking = describeSessionSandboxPill(strict, null);
    expect(checking.state).toBe("checking");
    expect(checking.dotTone).toBe("neutral");

    const allowlistEnforce = describeSessionSandboxPill(
      {
        ...builtinProfileById(PRESET_WORKSPACE_NETWORK)!,
        networkMode: "allowlist",
        enforcement: "enforce",
      },
      readyStatus,
    );
    expect(allowlistEnforce.state).toBe("blocked");
    expect(allowlistEnforce.dotTone).toBe("error");
    expect(allowlistEnforce.statusBadge).toBe("Blocked");
  });
});

describe("scope-isolated copy-on-write profiles and ref-counted resets", () => {
  it("derives valid, deterministic, non-colliding IDs per scope including same-basename repos", () => {
    const globalId = customProfileIdForScope(PRESET_WORKSPACE_NETWORK, null);
    const idA = customProfileIdForScope(PRESET_WORKSPACE_NETWORK, "/work/team-a/api");
    const idB = customProfileIdForScope(PRESET_WORKSPACE_NETWORK, "/work/team-b/api");

    expect(globalId).toBe("workspace-network-custom");
    expect(idA).not.toBe(globalId);
    expect(idB).not.toBe(globalId);
    expect(idA).not.toBe(idB);
    expect(idA).toBe(customProfileIdForScope(PRESET_WORKSPACE_NETWORK, "/work/team-a/api/"));

    for (const id of [globalId, idA, idB]) {
      expect(id.length).toBeLessThanOrEqual(64);
      expect(id).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/);
      expect(basePresetIdForProfile(id)).toBe(PRESET_WORKSPACE_NETWORK);
    }
  });

  it("isolates edits across projects and copy-on-writes shared custom profiles", () => {
    const initial: SecurityProfilesSettings = {
      defaultProfile: PRESET_WORKSPACE_NETWORK,
      enforcementOverride: "warn",
      profiles: [],
      projectProfiles: {},
    };
    const baseNet = builtinProfileById(PRESET_WORKSPACE_NETWORK)!;

    // Edit project A
    const editA = prepareScopedProfileMutation(
      initial,
      "/repos/project-a",
      baseNet,
      (draft) => ({ ...draft, writablePaths: [...draft.writablePaths, "~/.cache/a"] }),
    );
    const idA = editA.mutatedProfile.id;
    expect(editA.nextSettings.projectProfiles["/repos/project-a"]).toBe(idA);
    expect(editA.nextSettings.defaultProfile).toBe(PRESET_WORKSPACE_NETWORK);
    expect(editA.nextSettings.enforcementOverride).toBe("warn");

    // Edit project B starting from the same preset -> distinct ID, project A untouched
    const editB = prepareScopedProfileMutation(
      editA.nextSettings,
      "/repos/project-b",
      baseNet,
      (draft) => ({ ...draft, writablePaths: [...draft.writablePaths, "~/.cache/b"] }),
    );
    const idB = editB.mutatedProfile.id;
    expect(idB).not.toBe(idA);
    expect(editB.nextSettings.projectProfiles["/repos/project-a"]).toBe(idA);
    expect(editB.nextSettings.projectProfiles["/repos/project-b"]).toBe(idB);

    const profileA = editB.nextSettings.profiles.find((p) => p.id === idA)!;
    const profileB = editB.nextSettings.profiles.find((p) => p.id === idB)!;
    expect(profileA.writablePaths).toContain("~/.cache/a");
    expect(profileA.writablePaths).not.toContain("~/.cache/b");
    expect(profileB.writablePaths).toContain("~/.cache/b");
    expect(profileB.writablePaths).not.toContain("~/.cache/a");

    // Resetting project A leaves project B and global settings completely unchanged,
    // and deletes project A's unreferenced custom profile.
    const afterResetA = resetScopedProfileToPresetDefaults(
      editB.nextSettings,
      "/repos/project-a",
      profileA,
    );
    expect(afterResetA.defaultProfile).toBe(PRESET_WORKSPACE_NETWORK);
    expect(afterResetA.enforcementOverride).toBe("warn");
    expect(afterResetA.projectProfiles["/repos/project-a"]).toBe(PRESET_WORKSPACE_NETWORK);
    expect(afterResetA.projectProfiles["/repos/project-b"]).toBe(idB);
    expect(afterResetA.profiles.some((p) => p.id === idA)).toBe(false);
    expect(afterResetA.profiles.find((p) => p.id === idB)).toEqual(profileB);
  });

  it("keeps a legacy shared custom profile intact when another project still references it", () => {
    const shared: SecurityProfile = {
      ...builtinProfileById(PRESET_WORKSPACE_NETWORK)!,
      id: "workspace-network-custom",
      name: "Workspace + Network (Custom)",
      builtin: false,
      writablePaths: ["~/.cache/shared"],
    };
    const settings: SecurityProfilesSettings = {
      defaultProfile: PRESET_UNRESTRICTED,
      enforcementOverride: "warn",
      profiles: [shared],
      projectProfiles: {
        "/repos/a": shared.id,
        "/repos/b": shared.id,
      },
    };

    // Copy-on-write when editing project A on a shared custom profile
    const cow = prepareScopedProfileMutation(settings, "/repos/a", shared, (draft) => ({
      ...draft,
      writablePaths: [...draft.writablePaths, "~/.cache/only-a"],
    }));
    expect(cow.mutatedProfile.id).not.toBe(shared.id);
    expect(cow.nextSettings.projectProfiles["/repos/b"]).toBe(shared.id);
    expect(
      cow.nextSettings.profiles.find((p) => p.id === shared.id)!.writablePaths,
    ).toEqual(["~/.cache/shared"]);

    // Resetting project A on shared settings leaves shared profile alive for project B
    const resetA = resetScopedProfileToPresetDefaults(settings, "/repos/a", shared);
    expect(resetA.projectProfiles["/repos/a"]).toBe(PRESET_WORKSPACE_NETWORK);
    expect(resetA.projectProfiles["/repos/b"]).toBe(shared.id);
    expect(resetA.enforcementOverride).toBe("warn");
    expect(resetA.profiles.some((p) => p.id === shared.id)).toBe(true);

    // Once project B also resets, zero references remain -> shared profile is deleted
    const resetB = resetScopedProfileToPresetDefaults(resetA, "/repos/b", shared);
    expect(resetB.projectProfiles["/repos/b"]).toBe(PRESET_WORKSPACE_NETWORK);
    expect(resetB.profiles.some((p) => p.id === shared.id)).toBe(false);
  });
});
