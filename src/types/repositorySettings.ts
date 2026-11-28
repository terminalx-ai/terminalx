/** Local choices; repository files are resolved by Rust without overwriting this layer. */
export interface RepositorySettings {
  filesToCopy: string[];
  /** Per-project override for where new worktrees go; absent inherits global worktreeDir. */
  worktreeDir?: string | null;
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
