export type RepositoryPromptKey =
  | "general"
  | "review"
  | "createPr"
  | "fixChecks"
  | "resolveConflicts"
  | "branchNames";

export interface RepositoryPrompts {
  general?: string | null;
  review?: string | null;
  createPr?: string | null;
  fixChecks?: string | null;
  resolveConflicts?: string | null;
  branchNames?: string | null;
}

/** Local choices; repository files are resolved by Rust without overwriting this layer. */
export interface RepositorySettings {
  filesToCopy: string[];
  /** Per-project override for where new worktrees go; absent inherits global worktreeDir. */
  worktreeDir?: string | null;
  /** Default base branch/ref for new workspaces in this repository (PRO-181). */
  defaultBaseBranch?: string | null;
  /** Preferred Git remote for this repository (PRO-181). */
  remote?: string | null;
  /** Repository-level general and Git action prompts (PRO-181). */
  prompts?: RepositoryPrompts;
}

export interface RepositoryFilesPreview {
  rootPath: string;
  workspacesPath: string;
  fromIncludeFile: boolean;
  error?: string | null;
  warning?: string | null;
  /** How many ignored files the patterns were checked against; absent from an older runtime. */
  ignoredChecked?: number;
  patterns: { pattern: string; matches: string[]; omitted?: number; error: string | null; /** Why a valid pattern matched nothing; null when it matched. */ reason?: string | null }[];
}

export interface WorktreeCopyReport {
  copiedCount: number;
  copiedBytes: number;
  /** First copied path, for the 'Copied … and N other files' step. */
  firstCopied?: string | null;
  skippedCount: number;
  warnings: { path: string; reason: string }[];
  skipped: { path: string; reason: string }[];
  error: string | null;
}
