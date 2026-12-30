/**
 * Wire types for `Set up <repo>` (`src-tauri/src/repo_setup.rs`).
 * Keep field names in sync with the camelCase Rust structs.
 */

export type RepoSetupStepStatus = "done" | "now" | "later" | "failed";

export type RepoSetupCheckTone = "done" | "attention" | "neutral" | "working" | "failed";

export type RepoSetupCheckKind = "startApp" | "runTests" | "signIn" | "secret";

export interface RepoSetupCheck {
  id: string;
  kind: RepoSetupCheckKind;
  label: string;
  detail: string;
  status: string;
  tone: RepoSetupCheckTone;
  note?: string | null;
  envKey?: string | null;
  ready: boolean;
  passedCount?: number | null;
}

export interface RepoSetupGithubState {
  connected: boolean;
  repo?: string | null;
  ghInstalled: boolean;
  ghAuthenticated: boolean;
  summary: string;
}

export interface RepoSetupWorkSourceState {
  connected: boolean;
  sources: string[];
  summary: string;
}

export interface RepoSetupStep {
  id: string;
  title: string;
  summary: string;
  state: RepoSetupStepStatus;
}

export interface RepoSetupReport {
  projectName: string;
  projectPath: string;
  defaultBranch?: string | null;
  lead: string;
  github: RepoSetupGithubState;
  workSource: RepoSetupWorkSourceState;
  checks: RepoSetupCheck[];
  missingSecretsCount: number;
  steps: RepoSetupStep[];
  agentsMdSection: string;
  agentsMdDiff: string;
  agentsMdExists: boolean;
  verifyJson: string;
  verifyJsonDiff: string;
  setupPrompt: string;
  statusCommand: string;
}

export interface RepoSetupApplyResult {
  writtenPaths: string[];
  report: RepoSetupReport;
}
