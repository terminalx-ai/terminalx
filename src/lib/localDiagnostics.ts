import { invoke } from "@tauri-apps/api/core";

export interface LocalAppInfo {
  version: string;
  build: string;
  identifier: string;
}

export interface LocalOsInfo {
  platform: string;
  version: string;
  arch: string;
}

export interface LocalPathsInfo {
  terminalxHome: string;
  worktreeDir: string;
  logsDir: string;
}

export interface ControlSocketInfo {
  path: string;
  state: "listening" | "not-running" | "missing" | string;
  detail?: string;
}

export interface AgentDiagnostic {
  id: string;
  name: string;
  binary: string;
  status: "found" | "not found" | string;
  path: string | null;
  version: string | null;
  customExecutable: boolean;
  installHint: string;
}

export interface LogErrorEntry {
  source: string;
  level: "error" | "warn" | string;
  message: string;
}

export interface HealthFixAction {
  label: string;
  kind: "open-system-settings" | "open-settings" | "open-logs" | "run-checks" | string;
  target?: string;
}

export interface HealthCheckItem {
  id: string;
  label: string;
  status: "ok" | "warn" | "error" | "info" | string;
  summary: string;
  detail?: string;
  fixAction?: HealthFixAction;
}

export interface HealthCheckGroup {
  id: string;
  title: string;
  checks: HealthCheckItem[];
}

export interface LocalDiagnosticsReport {
  collectedAt: number;
  elapsedMs: number;
  app: LocalAppInfo;
  os: LocalOsInfo;
  paths: LocalPathsInfo;
  controlSocket: ControlSocketInfo;
  agents: AgentDiagnostic[];
  recentErrors: LogErrorEntry[];
  healthChecks: HealthCheckGroup[];
  environment: Record<string, string>;
}

export interface FeedbackAttachment {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface FeedbackSubmission {
  message: string;
  includeLogs: boolean;
  attachments: FeedbackAttachment[];
}

export interface FeedbackResult {
  submitted: boolean;
  fallbackUrl?: string;
}

export const MAX_FEEDBACK_ATTACHMENTS = 5;

const OPEN_SEND_FEEDBACK = "terminalx:open-send-feedback";

export function openSendFeedback(): void {
  window.dispatchEvent(new Event(OPEN_SEND_FEEDBACK));
}

export function onOpenSendFeedback(listener: () => void): () => void {
  window.addEventListener(OPEN_SEND_FEEDBACK, listener);
  return () => window.removeEventListener(OPEN_SEND_FEEDBACK, listener);
}

export function getLocalDiagnosticsReport(): Promise<LocalDiagnosticsReport> {
  return invoke<LocalDiagnosticsReport>("local_diagnostics_report");
}

export function getRedactedDiagnosticsJson(): Promise<string> {
  return invoke<string>("local_diagnostics_export_json");
}

export function saveRedactedDiagnosticsJson(path: string): Promise<void> {
  return invoke<void>("local_diagnostics_save_export", { path });
}

export function openLogsFolder(): Promise<string> {
  return invoke<string>("local_diagnostics_open_logs_folder");
}

export function openFullDiskAccessSettings(): Promise<void> {
  return invoke<void>("open_full_disk_access_settings");
}

export function sendLocalFeedback(submission: FeedbackSubmission): Promise<FeedbackResult> {
  return invoke<FeedbackResult>("local_diagnostics_send_feedback", { submission });
}
