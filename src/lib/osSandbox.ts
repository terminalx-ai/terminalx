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
    if (profileId === customProfileIdForPreset(presetId)) return presetId;
  }
  return null;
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

// ---------------------------------------------------------------------------
// Typed Tauri IPC Wrappers
// ---------------------------------------------------------------------------

export const osSandbox = {
  /** Queries host OS sandbox backend availability and supported isolation layers. */
  status: () => invoke<OsSandboxStatus>("os_sandbox_status"),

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
}
