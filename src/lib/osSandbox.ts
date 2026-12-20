import { useEffect, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@/lib/api";

export type SandboxEnforcement = "off" | "warn" | "enforce";
export type NetworkMode = "allow" | "deny" | "allowlist";
export type SandboxBackend = "seatbelt" | "bwrap" | "none";

export const PRESET_UNRESTRICTED = "unrestricted" as const;
export const PRESET_WORKSPACE_NETWORK = "workspace-network" as const;
export const PRESET_WORKSPACE_STRICT = "workspace-strict" as const;

export type BuiltinPresetId =
  | typeof PRESET_UNRESTRICTED
  | typeof PRESET_WORKSPACE_NETWORK
  | typeof PRESET_WORKSPACE_STRICT;

export const BUILTIN_PRESET_IDS: readonly BuiltinPresetId[] = [
  PRESET_UNRESTRICTED,
  PRESET_WORKSPACE_NETWORK,
  PRESET_WORKSPACE_STRICT,
] as const;

export const DEFAULT_STRICT_DENIED_READ_PATHS: readonly string[] = [
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/Library/Keychains",
  "~/.config/gh",
  "~/.kube",
  "~/.docker/config.json",
  "~/.netrc",
  "~/.npmrc",
  "~/.pypirc",
  "~/.git-credentials",
];

export const DEFAULT_NETWORK_WRITABLE_CACHE_PATHS: readonly string[] = [
  "~/.cache",
  "~/Library/Caches",
];

export const ALLOWLIST_ENFORCE_UNSUPPORTED_NOTE =
  "OS-level domain allowlisting cannot be enforced without a local egress proxy (macOS Seatbelt and Linux bwrap do not filter sockets by DNS domain). Use Deny for kernel-enforced offline isolation, or switch enforcement to Warn for advisory pre-flight domain checks.";

export const ALLOWLIST_WARN_ADVISORY_NOTE =
  "Domain allowlisting is advisory-only at the OS sandbox layer (macOS Seatbelt and Linux bwrap do not filter sockets by DNS domain); only pre-flight domain checks apply until a local egress proxy is configured.";

export interface SecurityProfile {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  enforcement: SandboxEnforcement;
  confineWritesToWorkspace: boolean;
  writablePaths: string[];
  deniedReadPaths: string[];
  networkMode: NetworkMode;
  allowedDomains: string[];
  deniedDomains: string[];
  blockGitPush: boolean;
  allowedMcpServers?: string[] | null;
}

export interface SecurityProfileValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface SecurityProfilesSettings {
  defaultProfile: string;
  enforcementOverride?: SandboxEnforcement | null;
  profiles: SecurityProfile[];
  projectProfiles: Record<string, string>;
}

export interface OsSandboxStatus {
  platform: string;
  backend: SandboxBackend;
  available: boolean;
  binaryPath?: string | null;
  version?: string | null;
  supportsNetworkIsolation: boolean;
  supportsFilesystemIsolation: boolean;
  supportsSeccomp: boolean;
  diagnostics: string[];
}

export interface SecurityProfileCommandPreview {
  profileId: string;
  enforcement: SandboxEnforcement;
  backend: SandboxBackend;
  sandboxApplied: boolean;
  program: string;
  args: string[];
  seatbeltProfile?: string | null;
  bwrapArgs?: string[] | null;
  warnings: string[];
  blockedReason?: string | null;
}

export interface PreviewSecurityProfileCommandParams {
  profileId: string;
  workspaceDir: string;
  program: string;
  args: string[];
  customProfile?: SecurityProfile | null;
}

export const BUILTIN_SECURITY_PROFILES: readonly SecurityProfile[] = [
  {
    id: PRESET_UNRESTRICTED,
    name: "Unrestricted",
    description:
      "No OS sandbox restrictions applied. Preserves default local process permissions.",
    builtin: true,
    enforcement: "off",
    confineWritesToWorkspace: false,
    writablePaths: [],
    deniedReadPaths: [],
    networkMode: "allow",
    allowedDomains: [],
    deniedDomains: [],
    blockGitPush: false,
    allowedMcpServers: null,
  },
  {
    id: PRESET_WORKSPACE_NETWORK,
    name: "Workspace + Network",
    description:
      "Confines writes to the workspace, temp, and tool cache directories while allowing system/toolchain reads and network access.",
    builtin: true,
    enforcement: "enforce",
    confineWritesToWorkspace: true,
    writablePaths: [...DEFAULT_NETWORK_WRITABLE_CACHE_PATHS],
    deniedReadPaths: [],
    networkMode: "allow",
    allowedDomains: [],
    deniedDomains: [],
    blockGitPush: false,
    allowedMcpServers: null,
  },
  {
    id: PRESET_WORKSPACE_STRICT,
    name: "Workspace Strict (Offline)",
    description:
      "Confines writes to the workspace and scoped temp directory, denies all network access, blocks git push, and blocks reads of sensitive home credentials.",
    builtin: true,
    enforcement: "enforce",
    confineWritesToWorkspace: true,
    writablePaths: [],
    deniedReadPaths: [...DEFAULT_STRICT_DENIED_READ_PATHS],
    networkMode: "deny",
    allowedDomains: [],
    deniedDomains: [],
    blockGitPush: true,
    allowedMcpServers: null,
  },
];

export function cloneSecurityProfile(profile: SecurityProfile): SecurityProfile {
  return {
    ...profile,
    writablePaths: [...profile.writablePaths],
    deniedReadPaths: [...profile.deniedReadPaths],
    allowedDomains: [...profile.allowedDomains],
    deniedDomains: [...profile.deniedDomains],
    allowedMcpServers:
      profile.allowedMcpServers === undefined || profile.allowedMcpServers === null
        ? null
        : [...profile.allowedMcpServers],
  };
}

export function builtinProfileById(id: string): SecurityProfile | null {
  const found = BUILTIN_SECURITY_PROFILES.find((profile) => profile.id === id);
  return found ? cloneSecurityProfile(found) : null;
}

export function isBuiltinPresetId(id: string): id is BuiltinPresetId {
  return (BUILTIN_PRESET_IDS as readonly string[]).includes(id);
}

export function customProfileIdForPreset(presetId: BuiltinPresetId): string {
  return `${presetId}-custom`;
}

export function basePresetIdForProfile(profileId: string): BuiltinPresetId | null {
  if (isBuiltinPresetId(profileId)) return profileId;
  for (const presetId of BUILTIN_PRESET_IDS) {
    if (
      profileId === `${presetId}-custom` ||
      profileId.startsWith(`${presetId}-custom-`) ||
      profileId.startsWith(`${presetId}-p-`)
    ) {
      return presetId;
    }
  }
  return null;
}

const MAX_PROFILE_ID_LEN = 64;

function hashScopePath(rawPath: string): string {
  const norm = normalizePathForPrefix(rawPath);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4);
  return `${part1}${part2}`;
}

function slugifyScopeSegment(rawPath: string): string {
  const norm = normalizePathForPrefix(rawPath);
  const seg = norm.split("/").filter(Boolean).at(-1) ?? "";
  return seg
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/g, "");
}

function customDisplayNameForPreset(presetId: BuiltinPresetId): string {
  switch (presetId) {
    case PRESET_WORKSPACE_STRICT:
      return "Workspace Strict (Custom)";
    case PRESET_WORKSPACE_NETWORK:
      return "Workspace + Network (Custom)";
    case PRESET_UNRESTRICTED:
      return "Custom Profile";
  }
}

/** Returns true if `defaultProfile` or any `projectProfiles` entry references `profileId`. */
export function isProfileReferenced(
  settings: Pick<SecurityProfilesSettings, "defaultProfile" | "projectProfiles">,
  profileId: string,
): boolean {
  if (settings.defaultProfile === profileId) return true;
  return Object.values(settings.projectProfiles).some((assigned) => assigned === profileId);
}

/**
 * Returns true if any scope OTHER than `scopeProjectPath` (`null` for global
 * default, or a project path) references `profileId`.
 */
export function isProfileReferencedOutsideScope(
  settings: Pick<SecurityProfilesSettings, "defaultProfile" | "projectProfiles">,
  profileId: string,
  scopeProjectPath: string | null,
): boolean {
  if (scopeProjectPath !== null && settings.defaultProfile === profileId) {
    return true;
  }
  for (const [projPath, assigned] of Object.entries(settings.projectProfiles)) {
    if (projPath !== scopeProjectPath && assigned === profileId) {
      return true;
    }
  }
  return false;
}

function disambiguateProfileId(
  baseCandidate: string,
  scopeProjectPath: string | null,
  settings?: Pick<SecurityProfilesSettings, "defaultProfile" | "projectProfiles" | "profiles">,
): string {
  const isConflict = (candidate: string) => {
    if (isBuiltinPresetId(candidate)) return true;
    if (!settings) return false;
    return isProfileReferencedOutsideScope(settings, candidate, scopeProjectPath);
  };
  const trimmedBase = baseCandidate.slice(0, MAX_PROFILE_ID_LEN).replace(/-+$/g, "");
  if (!isConflict(trimmedBase)) return trimmedBase;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const tag = `-${suffix}`;
    const candidate = `${trimmedBase.slice(0, MAX_PROFILE_ID_LEN - tag.length).replace(/-+$/g, "")}${tag}`;
    if (!isConflict(candidate)) return candidate;
  }
  return trimmedBase;
}

/**
 * Derives a deterministic, valid (`[a-z0-9][a-z0-9_-]{0,63}`), scope-isolated
 * custom profile ID so editing one project never collides with or mutates
 * another project or the global default.
 */
export function customProfileIdForScope(
  presetId: BuiltinPresetId,
  scopeProjectPath: string | null,
  settings?: Pick<SecurityProfilesSettings, "defaultProfile" | "projectProfiles" | "profiles">,
): string {
  if (scopeProjectPath === null) {
    const primary = customProfileIdForPreset(presetId);
    if (!settings || !isProfileReferencedOutsideScope(settings, primary, null)) {
      return primary;
    }
    return disambiguateProfileId(`${presetId}-custom-global`, null, settings);
  }
  const hash = hashScopePath(scopeProjectPath);
  const slug = slugifyScopeSegment(scopeProjectPath);
  const candidate = slug ? `${presetId}-p-${slug}-${hash}` : `${presetId}-p-${hash}`;
  return disambiguateProfileId(candidate, scopeProjectPath, settings);
}

function deriveScopedCopyId(
  baseProfile: SecurityProfile,
  scopeProjectPath: string | null,
  settings: SecurityProfilesSettings,
): string {
  const presetId = basePresetIdForProfile(baseProfile.id);
  if (presetId) {
    return customProfileIdForScope(presetId, scopeProjectPath, settings);
  }
  const safePrefix =
    baseProfile.id
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 28)
      .replace(/[-_]+$/g, "") || "custom";
  if (scopeProjectPath === null) {
    return disambiguateProfileId(`${safePrefix}-global`, null, settings);
  }
  const hash = hashScopePath(scopeProjectPath);
  return disambiguateProfileId(`${safePrefix}-p-${hash}`, scopeProjectPath, settings);
}

/**
 * Prepares a copy-on-write policy mutation for the given scope (`null` = global
 * default, or a project path). Never mutates a built-in preset or a custom
 * profile referenced by any other scope.
 */
export function prepareScopedProfileMutation(
  settings: SecurityProfilesSettings,
  scopeProjectPath: string | null,
  activeProfile: SecurityProfile,
  mutate: (draft: SecurityProfile) => SecurityProfile,
): { nextSettings: SecurityProfilesSettings; mutatedProfile: SecurityProfile } {
  const assignedId =
    scopeProjectPath === null
      ? settings.defaultProfile
      : Object.prototype.hasOwnProperty.call(settings.projectProfiles, scopeProjectPath)
        ? settings.projectProfiles[scopeProjectPath]
        : null;

  const canEditInPlace =
    !activeProfile.builtin &&
    assignedId === activeProfile.id &&
    !isProfileReferencedOutsideScope(settings, activeProfile.id, scopeProjectPath);

  const targetPreset = basePresetIdForProfile(activeProfile.id) ?? PRESET_WORKSPACE_NETWORK;
  const targetId = canEditInPlace
    ? activeProfile.id
    : deriveScopedCopyId(activeProfile, scopeProjectPath, settings);
  const targetName = activeProfile.builtin
    ? customDisplayNameForPreset(targetPreset)
    : activeProfile.name;

  const candidateBase = cloneSecurityProfile(activeProfile);
  const mutatedProfile: SecurityProfile = {
    ...mutate(candidateBase),
    id: targetId,
    builtin: false,
    name: targetName,
  };

  const existingIdx = settings.profiles.findIndex((p) => p.id === mutatedProfile.id);
  const nextProfiles =
    existingIdx >= 0
      ? settings.profiles.map((p, idx) => (idx === existingIdx ? mutatedProfile : p))
      : [...settings.profiles, mutatedProfile];

  const nextSettings: SecurityProfilesSettings =
    scopeProjectPath === null
      ? {
          ...settings,
          defaultProfile: mutatedProfile.id,
          profiles: nextProfiles,
        }
      : {
          ...settings,
          profiles: nextProfiles,
          projectProfiles: {
            ...settings.projectProfiles,
            [scopeProjectPath]: mutatedProfile.id,
          },
        };

  return { nextSettings, mutatedProfile };
}

/**
 * Resets ONLY the selected scope's profile assignment to its base preset
 * defaults.
 * - For a project scope: updates only `projectProfiles[scopeProjectPath]`,
 *   never clears global `enforcementOverride` or remaps other projects.
 * - For the global scope: resets `defaultProfile` and clears
 *   `enforcementOverride`, never remapping any project assignments.
 * - Deletes the previously assigned custom profile ONLY when zero remaining
 *   assignments (`defaultProfile` or any `projectProfiles` entry) still
 *   reference it.
 */
export function resetScopedProfileToPresetDefaults(
  settings: SecurityProfilesSettings,
  scopeProjectPath: string | null,
  activeProfile: SecurityProfile,
): SecurityProfilesSettings {
  const targetPreset = basePresetIdForProfile(activeProfile.id) ?? PRESET_UNRESTRICTED;

  if (scopeProjectPath !== null) {
    if (!Object.prototype.hasOwnProperty.call(settings.projectProfiles, scopeProjectPath)) {
      return settings;
    }
    const previousId = settings.projectProfiles[scopeProjectPath];
    const nextProjects: Record<string, string> = {
      ...settings.projectProfiles,
      [scopeProjectPath]: targetPreset,
    };
    const nextProfiles =
      !isBuiltinPresetId(previousId) &&
      !isProfileReferenced(
        { defaultProfile: settings.defaultProfile, projectProfiles: nextProjects },
        previousId,
      )
        ? settings.profiles.filter((p) => p.id !== previousId)
        : [...settings.profiles];
    return {
      ...settings,
      profiles: nextProfiles,
      projectProfiles: nextProjects,
    };
  }

  const previousId = settings.defaultProfile;
  const nextDefault = targetPreset;
  const nextProjects = { ...settings.projectProfiles };
  const nextProfiles =
    !isBuiltinPresetId(previousId) &&
    !isProfileReferenced(
      { defaultProfile: nextDefault, projectProfiles: nextProjects },
      previousId,
    )
      ? settings.profiles.filter((p) => p.id !== previousId)
      : [...settings.profiles];

  return {
    ...settings,
    defaultProfile: nextDefault,
    enforcementOverride: null,
    profiles: nextProfiles,
    projectProfiles: nextProjects,
  };
}

export function defaultSecurityProfilesSettings(): SecurityProfilesSettings {
  return {
    defaultProfile: PRESET_UNRESTRICTED,
    enforcementOverride: null,
    profiles: [],
    projectProfiles: {},
  };
}

export function normalizeSecurityProfilesSettings(
  raw: Partial<SecurityProfilesSettings> | null | undefined,
): SecurityProfilesSettings {
  if (!raw || typeof raw !== "object") return defaultSecurityProfilesSettings();
  const enforcementOverride =
    raw.enforcementOverride === "off" ||
    raw.enforcementOverride === "warn" ||
    raw.enforcementOverride === "enforce"
      ? raw.enforcementOverride
      : null;
  return {
    defaultProfile:
      typeof raw.defaultProfile === "string" && raw.defaultProfile.trim()
        ? raw.defaultProfile.trim()
        : PRESET_UNRESTRICTED,
    enforcementOverride,
    profiles: Array.isArray(raw.profiles)
      ? raw.profiles.map((profile) => ({
          ...cloneSecurityProfile(profile),
          builtin: false,
        }))
      : [],
    projectProfiles:
      raw.projectProfiles && typeof raw.projectProfiles === "object"
        ? { ...raw.projectProfiles }
        : {},
  };
}

/** Returns built-in presets merged with user-defined custom profiles (ignoring builtin shadows). */
export function allSecurityProfiles(
  settings: SecurityProfilesSettings,
  catalogProfiles?: readonly SecurityProfile[],
): SecurityProfile[] {
  const builtins =
    catalogProfiles && catalogProfiles.some((p) => p.builtin)
      ? catalogProfiles.filter((p) => p.builtin).map(cloneSecurityProfile)
      : BUILTIN_SECURITY_PROFILES.map(cloneSecurityProfile);
  const seen = new Set(builtins.map((p) => p.id));
  const out = [...builtins];
  for (const custom of settings.profiles) {
    if (!custom.id || seen.has(custom.id)) continue;
    seen.add(custom.id);
    out.push({ ...cloneSecurityProfile(custom), builtin: false });
  }
  return out;
}

/** Resolves a profile by identifier and applies `enforcementOverride` when configured. */
export function resolveSecurityProfileById(
  settings: SecurityProfilesSettings,
  profileId: string,
  catalogProfiles?: readonly SecurityProfile[],
): SecurityProfile | null {
  const fromCatalog = catalogProfiles?.find((p) => p.builtin && p.id === profileId);
  const base = fromCatalog
    ? cloneSecurityProfile(fromCatalog)
    : builtinProfileById(profileId) ??
      (() => {
        const custom = settings.profiles.find(
          (p) => p.id === profileId && !isBuiltinPresetId(p.id),
        );
        return custom ? { ...cloneSecurityProfile(custom), builtin: false } : null;
      })();
  if (!base) return null;
  if (settings.enforcementOverride) {
    base.enforcement = settings.enforcementOverride;
  }
  return base;
}

function normalizePathForPrefix(rawPath: string): string {
  const forward = rawPath.replace(/\\/g, "/");
  if (forward === "/") return "/";
  return forward.replace(/\/+$/, "");
}

function isWorkspacePathWithin(workspacePath: string, projectPath: string): boolean {
  const ws = normalizePathForPrefix(workspacePath);
  const proj = normalizePathForPrefix(projectPath);
  if (!proj || !ws) return false;
  if (ws === proj) return true;
  if (proj === "/") return ws.startsWith("/");
  return ws.startsWith(`${proj}/`);
}

/**
 * Resolves the active `SecurityProfile` for a workspace path, matching Rust's
 * `SecurityProfilesSettings::resolve_for_workspace` semantics:
 * exact `projectProfiles` match -> longest matching path prefix -> `defaultProfile` -> `unrestricted`.
 */
export function resolveActiveSecurityProfileForWorkspace(
  settings: SecurityProfilesSettings | null | undefined,
  workspacePath?: string | null,
  catalogProfiles?: readonly SecurityProfile[],
): SecurityProfile {
  const normalized = normalizeSecurityProfilesSettings(settings);
  let selectedId = normalized.defaultProfile;

  if (workspacePath && workspacePath.trim()) {
    const rawWs = workspacePath.trim();
    if (Object.prototype.hasOwnProperty.call(normalized.projectProfiles, rawWs)) {
      selectedId = normalized.projectProfiles[rawWs];
    } else {
      let bestMatchPath = "";
      let bestMatchId: string | null = null;
      for (const [projectPath, profileId] of Object.entries(normalized.projectProfiles)) {
        if (!projectPath.trim()) continue;
        if (
          isWorkspacePathWithin(rawWs, projectPath) &&
          projectPath.length > bestMatchPath.length
        ) {
          bestMatchPath = projectPath;
          bestMatchId = profileId;
        }
      }
      if (bestMatchId) {
        selectedId = bestMatchId;
      }
    }
  }

  return (
    resolveSecurityProfileById(normalized, selectedId, catalogProfiles) ??
    resolveSecurityProfileById(normalized, PRESET_UNRESTRICTED, catalogProfiles) ??
    builtinProfileById(PRESET_UNRESTRICTED)!
  );
}

/**
 * Returns true only when a non-unrestricted sandbox profile is active and
 * enforcement is not `"off"`. Default `unrestricted` sessions return `false`.
 */
export function isActiveSandboxProfile(
  profile: SecurityProfile | null | undefined,
): profile is SecurityProfile {
  if (!profile) return false;
  if (profile.enforcement === "off") return false;
  if (profile.id === PRESET_UNRESTRICTED) return false;
  return true;
}

/** Matches Rust `SecurityProfile::requires_os_sandbox()`. */
export function profileRequiresOsSandbox(profile: SecurityProfile): boolean {
  return (
    profile.enforcement !== "off" &&
    (profile.confineWritesToWorkspace ||
      profile.deniedReadPaths.length > 0 ||
      profile.networkMode === "deny")
  );
}

/** Compact label shown in the session header `Sandbox: <name>` pill. */
export function compactSandboxLabel(profile: SecurityProfile): string {
  if (profile.id === PRESET_WORKSPACE_STRICT) return "Workspace Strict";
  if (profile.id === PRESET_WORKSPACE_NETWORK) return "Workspace + Network";
  if (profile.id === PRESET_UNRESTRICTED) return "Unrestricted";
  return profile.name.trim() || profile.id;
}

/** Human-readable runtime status headline for the host OS sandbox backend. */
export function formatSandboxBackendHeadline(status: OsSandboxStatus): string {
  if (status.backend === "seatbelt") {
    return status.available ? "macOS Seatbelt · Ready" : "macOS Seatbelt · Unavailable";
  }
  if (status.backend === "bwrap") {
    const label = status.supportsSeccomp ? "Linux bwrap + seccomp" : "Linux bwrap";
    return status.available ? `${label} · Ready` : `${label} · Unavailable`;
  }
  return `OS Sandbox (${status.platform}) · Unavailable`;
}

export type SessionSandboxPillState =
  | "enforced"
  | "warn"
  | "unavailable-blocked"
  | "unavailable-warn"
  | "blocked"
  | "checking";

export interface SessionSandboxPillInfo {
  state: SessionSandboxPillState;
  label: string;
  statusBadge: string | null;
  dotTone: "ok" | "warn" | "error" | "neutral";
  ariaLabel: string;
  tooltip: string;
}

/**
 * Computes an honest runtime presentation for the compact session header
 * `Sandbox: <name>` pill using both the active `SecurityProfile` and host
 * `os_sandbox_status()` availability so we never falsely claim kernel
 * enforcement when the host OS backend is unavailable or the profile fails
 * closed.
 */
export function describeSessionSandboxPill(
  profile: SecurityProfile,
  status: OsSandboxStatus | null,
): SessionSandboxPillInfo {
  const label = compactSandboxLabel(profile);

  if (profile.networkMode === "allowlist" && profile.enforcement === "enforce") {
    return {
      state: "blocked",
      label,
      statusBadge: "Blocked",
      dotTone: "error",
      ariaLabel: `Sandbox: ${label} (Blocked)`,
      tooltip: `Security profile: ${profile.name} (enforce blocked — OS-level domain allowlisting requires network: deny or warn mode) — click to adjust in Settings`,
    };
  }

  const needsOsBackend = profileRequiresOsSandbox(profile);

  if (needsOsBackend && status !== null && !status.available) {
    const reason =
      status.diagnostics[0] ?? `OS sandbox backend is unavailable on ${status.platform}`;
    if (profile.enforcement === "enforce") {
      return {
        state: "unavailable-blocked",
        label,
        statusBadge: "Unavailable",
        dotTone: "error",
        ariaLabel: `Sandbox: ${label} (Unavailable — blocked)`,
        tooltip: `Security profile: ${profile.name} (enforce blocked — ${reason}) — click to adjust in Settings`,
      };
    }
    return {
      state: "unavailable-warn",
      label,
      statusBadge: "Unavailable",
      dotTone: "warn",
      ariaLabel: `Sandbox: ${label} (Unavailable — warn only)`,
      tooltip: `Security profile: ${profile.name} (warn — OS sandbox unavailable: ${reason}; commands run unsandboxed) — click to adjust in Settings`,
    };
  }

  if (needsOsBackend && status === null) {
    return {
      state: "checking",
      label,
      statusBadge: null,
      dotTone: "neutral",
      ariaLabel: `Sandbox: ${label} (Checking runtime)`,
      tooltip: `Security profile: ${profile.name} (${profile.enforcement} — checking host OS sandbox availability) — click to adjust in Settings`,
    };
  }

  if (profile.enforcement === "warn") {
    const allowlistHint =
      profile.networkMode === "allowlist" ? " — domain allowlist is advisory-only" : "";
    return {
      state: "warn",
      label,
      statusBadge: null,
      dotTone: "warn",
      ariaLabel: `Sandbox: ${label}`,
      tooltip: `Security profile: ${profile.name} (warn${allowlistHint}) — click to adjust in Settings`,
    };
  }

  const backendHint = status ? ` · ${formatSandboxBackendHeadline(status)}` : "";
  return {
    state: "enforced",
    label,
    statusBadge: null,
    dotTone: "ok",
    ariaLabel: `Sandbox: ${label}`,
    tooltip: `Security profile: ${profile.name} (${profile.enforcement}${backendHint}) — click to adjust in Settings`,
  };
}

// ---------------------------------------------------------------------------
// Typed Tauri IPC Wrappers
// ---------------------------------------------------------------------------

export const osSandbox = {
  /** Queries host OS sandbox backend availability and supported isolation layers. */
  status: async (): Promise<OsSandboxStatus> => {
    const res = await invoke<OsSandboxStatus>("os_sandbox_status");
    if (res && typeof res === "object") {
      noteOsSandboxStatus(res);
    }
    return res;
  },

  /** Lists all built-in presets merged with configured custom profiles. */
  listProfiles: () => invoke<SecurityProfile[]>("list_security_profiles"),

  /** Validates a candidate security profile and returns structured errors/warnings. */
  validateProfile: (profile: SecurityProfile) =>
    invoke<SecurityProfileValidationResult>("validate_security_profile", { profile }),

  /** Generates a deterministic dry-run preview of how a command will be sandboxed. */
  previewCommand: (params: PreviewSecurityProfileCommandParams) =>
    invoke<SecurityProfileCommandPreview>("preview_security_profile_command", {
      profileId: params.profileId,
      workspaceDir: params.workspaceDir,
      program: params.program,
      args: params.args,
      customProfile: params.customProfile ?? null,
    }),

  /** Reads the persisted `securityProfiles` section from `settings.json`. */
  getSettings: () => invoke<SecurityProfilesSettings>("security_profiles_settings"),

  /** Validates and persists `securityProfiles` to `settings.json`. */
  saveSettings: async (settings: SecurityProfilesSettings): Promise<SecurityProfilesSettings> => {
    const saved = await invoke<SecurityProfilesSettings>("set_security_profiles_settings", {
      settings,
    });
    const normalized = normalizeSecurityProfilesSettings(saved);
    noteSecurityProfilesSettings(normalized);
    return normalized;
  },
};

// ---------------------------------------------------------------------------
// Reactive Store for Session Header Pill & Settings Synchronization
// ---------------------------------------------------------------------------

let currentSettings: SecurityProfilesSettings | null = null;
const listeners = new Set<() => void>();
let booted: Promise<void> | null = null;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function publish(next: SecurityProfilesSettings) {
  currentSettings = normalizeSecurityProfilesSettings(next);
  for (const listener of [...listeners]) listener();
}

function bootSecurityProfilesStore(): Promise<void> {
  return (booted ??= (async () => {
    try {
      await listen<SecurityProfilesSettings>("security_profiles_changed", (event) => {
        if (event.payload && typeof event.payload === "object") {
          publish(event.payload);
        }
      });
    } catch {
      // No event bus (e.g. unit tests / non-Tauri host).
    }
    try {
      const loaded = await osSandbox.getSettings();
      if (loaded && typeof loaded === "object") {
        publish(loaded);
      }
    } catch {
      booted = null;
    }
  })());
}

/** Updates the in-memory `securityProfiles` snapshot immediately across open views. */
export function noteSecurityProfilesSettings(next: SecurityProfilesSettings): void {
  publish(next);
}

/** Returns the latest known `securityProfiles` settings (`null` before initial load). */
export function getSecurityProfilesSettingsSnapshot(): SecurityProfilesSettings | null {
  return currentSettings;
}

/**
 * Subscribes to live `securityProfiles` settings.
 * Pass `wanted = false` for non-local/cloud views so no local IPC is fired.
 */
export function useSecurityProfilesSettings(wanted = true): SecurityProfilesSettings | null {
  useEffect(() => {
    if (wanted) void bootSecurityProfilesStore();
  }, [wanted]);
  return useSyncExternalStore(
    subscribe,
    () => currentSettings,
    () => currentSettings,
  );
}

/** Resets module store state between tests. */
export function resetSecurityProfilesStoreForTests(): void {
  currentSettings = null;
  booted = null;
  listeners.clear();
  currentSandboxStatus = null;
  statusBooted = null;
  statusListeners.clear();
}

// ---------------------------------------------------------------------------
// Reactive Store for Host OS Sandbox Availability (`os_sandbox_status`)
// ---------------------------------------------------------------------------

let currentSandboxStatus: OsSandboxStatus | null = null;
const statusListeners = new Set<() => void>();
let statusBooted: Promise<void> | null = null;

const subscribeSandboxStatus = (listener: () => void) => {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
};

function publishSandboxStatus(next: OsSandboxStatus) {
  currentSandboxStatus = next;
  for (const listener of [...statusListeners]) listener();
}

function bootOsSandboxStatusStore(): Promise<void> {
  return (statusBooted ??= (async () => {
    try {
      const loaded = await osSandbox.status();
      if (loaded && typeof loaded === "object") {
        publishSandboxStatus(loaded);
      }
    } catch {
      statusBooted = null;
    }
  })());
}

/** Updates the in-memory host `OsSandboxStatus` snapshot across open views. */
export function noteOsSandboxStatus(next: OsSandboxStatus): void {
  statusBooted = Promise.resolve();
  publishSandboxStatus(next);
}

/** Returns the latest known host `OsSandboxStatus` (`null` before initial probe). */
export function getOsSandboxStatusSnapshot(): OsSandboxStatus | null {
  return currentSandboxStatus;
}

/**
 * Subscribes to live host `os_sandbox_status()` availability.
 * Pass `wanted = false` when no active sandbox profile is shown so default
 * `unrestricted` sessions incur zero extra IPC.
 */
export function useOsSandboxStatus(wanted = true): OsSandboxStatus | null {
  useEffect(() => {
    if (wanted) void bootOsSandboxStatusStore();
  }, [wanted]);
  return useSyncExternalStore(
    subscribeSandboxStatus,
    () => currentSandboxStatus,
    () => currentSandboxStatus,
  );
}
