export type SkillSource = "personal" | "repo" | "plugin" | "bundled";

export interface DiscoveredSkill {
  name: string;
  description: string;
  dirPath: string;
  skillFilePath: string;
  source: SkillSource;
  sourceLabel: string;
  roots: string[];
  agents: string[];
  installId?: string;
  updatedAt: string;
  hasExecutables: boolean;
}

export interface SkillFile {
  path: string;
  name: string;
  isDir: boolean;
  executable: boolean;
}

export interface SkillDetail {
  markdown: string;
  files: SkillFile[];
  executableFiles: string[];
}

/** An agent a skill from a repository is installed for. */
export type SkillInstallAgent = "claude" | "codex";

export interface RepoSkillFile {
  /** Relative to the skill folder, `/`-separated. */
  path: string;
  bytes: number;
  executable: boolean;
}

export interface SkillInstallTarget {
  agent: SkillInstallAgent;
  /** The folder it lands in, `~`-relative. */
  path: string;
  /** A skill of that name is there already. */
  exists: boolean;
  /** Where the one there is backed up before it is replaced. */
  backup: string | null;
}

/** One skill folder found in a repository. */
export interface RepoSkill {
  /** The folder in the repository; empty for the root. */
  folder: string;
  name: string;
  description: string;
  files: RepoSkillFile[];
  totalBytes: number;
  hasExecutables: boolean;
  targets: SkillInstallTarget[];
  /** Why this folder cannot be installed, when it cannot. */
  problem: string | null;
}

export interface SkillInstallPreview {
  token: string;
  url: string;
  skills: RepoSkill[];
}

export interface SkillInstalled {
  path: string;
  backup: string | null;
}

export type SkillSyncState = "synced" | "missing" | "drifted";

export type InstalledSkillScope = "repo" | "personal";

export type SkillsSyncSubcommand = "experimental_install" | "install";

export interface SkillLockEntryStatus {
  name: string;
  source?: string;
  sourceType?: string;
  computedHash?: string;
  installedHash?: string;
  version?: string;
  path?: string;
  status: SkillSyncState;
  installedScope?: InstalledSkillScope;
  installedPath?: string;
  reason?: string;
}

export interface SkillsLockStatus {
  projectPath: string;
  lockfileExists: boolean;
  lockfilePath?: string;
  lockfileVersion?: string;
  parseError?: string;
  skills: SkillLockEntryStatus[];
  total: number;
  syncedCount: number;
  missingCount: number;
  driftedCount: number;
  autoSyncEnabled: boolean;
  trustRequired: boolean;
  recommendedSubcommand: SkillsSyncSubcommand;
}

export interface SkillsSyncResult {
  ok: boolean;
  subcommand: SkillsSyncSubcommand;
  command: string;
  exitCode?: number;
  stdout: string;
  stderr: string;
  status: SkillsLockStatus;
}
