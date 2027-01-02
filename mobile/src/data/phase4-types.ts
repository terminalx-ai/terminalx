/**
 * Phase 4 Phone RPC Wire Contract Types (PRO-641, PRO-642, PRO-643).
 *
 * Strictly aligned 1:1 with `src-tauri/src/phone/phase4_*.rs` (`camelCase` and
 * `deny_unknown_fields` on every request payload). Zero raw host filesystem
 * paths, env var secrets, API keys, OAuth tokens, or raw OS PIDs ever cross
 * the wire.
 */

// ---------------------------------------------------------------------------
// PRO-641 — Artifacts (`artifacts: 1`)
// ---------------------------------------------------------------------------

export type ArtifactKind = "html" | "image" | "video" | "pdf" | "markdown" | "text" | "excalidraw";
export type TeamArtifactKind = "markdown" | "html" | "text";
export type ChatArtifactKind = "image" | "video" | "pdf" | "html" | "markdown" | "document" | "text";

export interface ChatArtifactItem {
  id: string;
  filename: string;
  title: string;
  kind: ChatArtifactKind;
  contentType: string;
  sizeBytes?: number | null;
  sender: "user" | "agent";
  tabId: string;
  tabTitle?: string | null;
  seq: number;
  createdAt: string;
  snippet?: string | null;
  previewPath: string;
}

export interface ArtifactVersionSummary {
  version: number;
  filename: string;
  relativePath: string;
  sizeBytes: number;
  contentType: string;
  createdAt: string;
  sourceTabId?: string;
  sourceTabTitle?: string;
}

export interface ArtifactSummary {
  id: string;
  slug: string;
  title: string;
  sessionId: string;
  kind: ArtifactKind;
  contentType: string;
  latestVersion: number;
  updatedAt: string;
  sourceTabId?: string;
  sourceTabTitle?: string;
  sourceSeq?: number;
  sourceSender?: "user" | "agent";
  versions: ArtifactVersionSummary[];
}

export interface ArtifactsListParams {
  sessionId: string;
}

export interface ArtifactsListResult {
  sessionId: string;
  artifacts: ArtifactSummary[];
  chatItems?: ChatArtifactItem[];
}

export interface ArtifactsGetParams {
  sessionId: string;
  slug: string;
  version?: number;
  chunked?: boolean;
  offset?: number;
  maxBytes?: number;
}

export interface ArtifactContent {
  sessionId: string;
  id: string;
  slug: string;
  title: string;
  version: number;
  latestVersion: number;
  kind: ArtifactKind;
  contentType: string;
  filename: string;
  relativePath: string;
  sizeBytes: number;
  createdAt: string;
  truncated: boolean;
  inlineLimitBytes: number;
  text: string | null;
  dataBase64: string | null;
  sandboxCsp: string | null;
  localUri?: string | null;
  stream?: import("./media-stream").MediaStream;
  downloading?: boolean;
  loadedBytes?: number;
}

export interface TeamArtifactVersionSummary {
  version: number;
  sizeBytes: number;
  note: string | null;
  createdAt: string;
}

export interface TeamArtifactSummary {
  id: string;
  slug: string;
  title: string;
  orgId: string;
  kind: TeamArtifactKind;
  contentType: string;
  latestVersion: number;
  isTemplate: boolean;
  authorName: string | null;
  updatedAt: string;
  versions: TeamArtifactVersionSummary[];
}

export interface TeamArtifactsListParams {
  orgId?: string;
  includeTemplates?: boolean;
}

export interface TeamArtifactsListResult {
  available: boolean;
  publishEnabled: boolean;
  orgId: string | null;
  reason: string | null;
  artifacts: TeamArtifactSummary[];
}

export interface TeamArtifactsGetParams {
  orgId?: string;
  artifactId: string;
  version?: number;
}

export interface TeamArtifactContent {
  id: string;
  slug: string;
  title: string;
  orgId: string;
  version: number;
  latestVersion: number;
  kind: TeamArtifactKind;
  contentType: string;
  isTemplate: boolean;
  sizeBytes: number;
  createdAt: string;
  note: string | null;
  truncated: boolean;
  inlineLimitBytes: number;
  text: string | null;
  sandboxCsp: string | null;
}

// ---------------------------------------------------------------------------
// PRO-641 — Customizations (`customizations: 1`)
// ---------------------------------------------------------------------------

export type SkillSource = "personal" | "repo" | "plugin" | "bundled";
export type PluginSource = "marketplace" | "claude";
export type McpTransportKind = "http" | "stdio" | "builtin";
export type McpAuthKind = "oauth" | "bearer" | "headers" | "none";
export type McpHealthStatus =
  | "connected"
  | "degraded"
  | "needs_auth"
  | "pending"
  | "disabled"
  | "unknown";
export type CustomizationKind = "skill" | "plugin" | "mcp";

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  sourceLabel: string;
  agents: string[];
  enabled: boolean;
  hasExecutables: boolean;
  estimatedTokens: number;
  updatedAt: string;
}

export interface PluginSummary {
  id: string;
  name: string;
  source: PluginSource;
  enabled: boolean;
  description: string | null;
  estimatedTokens: number;
}

export interface McpServerSummary {
  id: string;
  name: string;
  transport: McpTransportKind;
  targetDisplay: string;
  auth: McpAuthKind;
  enabled: boolean;
  builtIn: boolean;
  sharedByOrg: string | null;
  hasSecret: boolean;
  agents: {
    claudeCode: boolean;
    codex: boolean;
  };
  health: McpHealthStatus;
  toolCount: number | null;
  estimatedTokens: number;
  lastCheckedAt: string | null;
  error: string | null;
}

export interface CustomizationsTokenBudget {
  skillsTokens: number;
  pluginsTokens: number;
  mcpTokens: number;
  totalTokens: number;
  budgetLimitTokens: number;
}

export interface CustomizationsListParams {
  sessionId?: string;
  projectId?: string;
  refresh?: boolean;
}

export interface CustomizationsListResult {
  skills: SkillSummary[];
  plugins: PluginSummary[];
  mcpServers: McpServerSummary[];
  tokenBudget: CustomizationsTokenBudget;
}

export interface CustomizationsSetEnabledParams {
  kind: CustomizationKind;
  id: string;
  enabled: boolean;
}

export interface CustomizationsSetEnabledResult {
  kind: CustomizationKind;
  id: string;
  enabled: boolean;
  updated: boolean;
}

export interface McpProbeParams {
  id?: string;
  sessionId?: string;
  harness?: "claude" | "codex";
  forceRefresh?: boolean;
}

export interface McpProbeServerResult {
  id: string;
  name: string;
  health: McpHealthStatus;
  toolCount: number | null;
  transport: McpTransportKind | null;
  builtIn: boolean;
  error: string | null;
}

export interface McpProbeResult {
  checkedAt: string;
  source: string;
  servers: McpProbeServerResult[];
  probeError: string | null;
}

// ---------------------------------------------------------------------------
// PRO-641 — Host & Project Admin (`hostAdmin: 1`)
// ---------------------------------------------------------------------------

/** Optional patch for extended `mac.setSettings` (`null` clears default agent/model/effort). */
export interface MacSettingsPatch {
  nativeCodex?: boolean;
  defaultAgent?: string | null;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  dataPrivacyMode?: boolean;
}

export interface ProjectActionItem {
  id: string;
  name: string;
  icon: string;
  commandPreview: string;
  runAfterSetup: boolean;
  concurrent: boolean;
  hidden: boolean;
}

export interface ActionsListParams {
  sessionId?: string;
  projectId?: string;
}

export interface ActionsListResult {
  projectId: string;
  projectName: string;
  actions: ProjectActionItem[];
}

export interface ActionRunState {
  sessionId: string;
  actionId: string;
  name: string;
  runId: string;
  state: "running" | "exited";
  exitCode: number | null;
  started: string;
  ended: string | null;
}

export interface ActionsStatesParams {
  sessionId: string;
}

export interface ActionsStatesResult {
  sessionId: string;
  runs: ActionRunState[];
}

export interface ActionsRunParams {
  sessionId: string;
  actionId: string;
  restart?: boolean;
}

export interface ActionsRunResult {
  sessionId: string;
  started: boolean;
  run: ActionRunState;
}

export type SetupScriptStatus =
  | "none"
  | "pending"
  | "running"
  | "stopping"
  | "stopped"
  | "succeeded"
  | "failed";

export interface SetupStatusParams {
  sessionId: string;
}

export interface SetupRerunParams {
  sessionId: string;
}

export interface SetupStatusResult {
  sessionId: string;
  hasScript: boolean;
  scriptPreview: string | null;
  status: SetupScriptStatus;
  exitCode: number | null;
  error: string | null;
  hasPane: boolean;
  canRerun: boolean;
  logTail: string | null;
}

export type AgentAccountProvider = "claude" | "codex";
export type AccountAutoSwitchOrder = "mostRoom" | "inOrder";
export type AccountRateLimitStatus = "ok" | "near_limit" | "limited" | "unknown";

export interface AccountAutoSwitchConfig {
  offered: boolean;
  enabled: boolean;
  threshold: number;
  order: AccountAutoSwitchOrder;
  notifySwitch: boolean;
  notifyNoneLeft: boolean;
}

export interface HostAgentAccount {
  id: string;
  provider: AgentAccountProvider;
  kind: "subscription" | "apiKey";
  label: string;
  email: string | null;
  organization: string | null;
  plan: string | null;
  isDefault: boolean;
  isLocal: boolean;
  missing: boolean;
  autoSwitchIncluded: boolean;
  rateLimitStatus: AccountRateLimitStatus;
  highestUsedPercent: number | null;
  nextResetAt: number | null;
}

export interface HostAccountProviderGroup {
  provider: AgentAccountProvider;
  defaultAccountId: string;
  autoSwitch: AccountAutoSwitchConfig;
  accounts: HostAgentAccount[];
}

export interface AccountsListParams {
  provider?: AgentAccountProvider;
}

export interface AccountsListResult {
  providers: HostAccountProviderGroup[];
}

export interface AccountsSetDefaultParams {
  provider: AgentAccountProvider;
  accountId: string | null;
  projectId?: string;
}

export interface AccountsSetDefaultResult {
  provider: AgentAccountProvider;
  defaultAccountId: string;
  projectId: string | null;
}

export interface AccountsSetAutoSwitchParams {
  provider: AgentAccountProvider;
  enabled: boolean;
  threshold?: number;
  order?: AccountAutoSwitchOrder;
  notifySwitch?: boolean;
  notifyNoneLeft?: boolean;
  accountIds?: { id: string; use: boolean }[];
}

export interface AccountsSetAutoSwitchResult {
  provider: AgentAccountProvider;
  autoSwitch: AccountAutoSwitchConfig;
}

export interface PairedDeviceInfo {
  id: string;
  name: string;
  platform: "ios" | "android" | null;
  scope: "driver" | "viewer";
  provenance: "explicit" | "automatic";
  fingerprint: string | null;
  pairedAt: string;
  lastSeenAt: string | null;
  lastSeenTransport: "direct" | "relay" | null;
  isCurrent: boolean;
}

export interface DevicesListResult {
  currentDeviceId: string;
  devices: PairedDeviceInfo[];
}

export interface DevicesRevokeParams {
  deviceId: string;
}

export interface DevicesRevokeResult {
  deviceId: string;
  revoked: boolean;
}

export type UpdaterChannel = "stable" | "beta";
export type UpdaterState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "up_to_date"
  | "unsupported"
  | "error";

export interface UpdaterStatusParams {
  checkNow?: boolean;
  channel?: UpdaterChannel;
}

export interface UpdaterStatusResult {
  currentVersion: string;
  channel: UpdaterChannel;
  platform: "macos" | "linux" | "windows";
  supported: boolean;
  state: UpdaterState;
  availableVersion: string | null;
  updateId: string | null;
  lastCheckedAt: string | null;
  error: string | null;
}

export interface UpdaterInstallParams {
  updateId?: string;
  channel?: UpdaterChannel;
}

export interface UpdaterInstallResult {
  started: boolean;
  state: string;
  availableVersion: string | null;
  message: string;
}

// ---------------------------------------------------------------------------
// PRO-642 — Full-Duplex Voice Mode & Read Aloud TTS (`voiceDuplex: 1`)
// ---------------------------------------------------------------------------

export type HostVoiceState = "idle" | "listening" | "processing" | "speaking" | "interrupted";
export type VoiceVadMode = "hands_free" | "push_to_talk";
export type VoiceVadPhase = "silence" | "onset" | "speaking" | "hangover";

export interface VoiceStatusParams {
  sessionId?: string;
}

export interface VoiceStatusResult {
  available: boolean;
  active: boolean;
  state: HostVoiceState;
  voiceSessionId: string | null;
  sessionId: string | null;
  tabId: string | null;
  sampleRateHz: number;
  maxChunkBytes: number;
  vadReady: boolean;
  sttReady: boolean;
  ttsReady: boolean;
  supportedSampleRates: number[];
  sttEngines: string[];
  ttsEngines: string[];
}

export interface VoiceStartParams {
  sessionId: string;
  tabId?: string;
  sampleRateHz?: number;
  bargeInEnabled?: boolean;
  vadMode?: VoiceVadMode;
}

export interface VoiceStartResult {
  voiceSessionId: string;
  sessionId: string;
  tabId: string | null;
  state: "listening";
  sampleRateHz: number;
  vadMode: VoiceVadMode;
  bargeInEnabled: boolean;
  maxChunkBytes: number;
}

export interface VoiceStopParams {
  voiceSessionId?: string;
  sessionId?: string;
  flush?: boolean;
}

export interface VoiceStopResult {
  stopped: boolean;
  voiceSessionId: string | null;
  state: "idle";
  finalTranscript: string | null;
  durationMs: number;
}

export interface VoiceInterruptParams {
  voiceSessionId?: string;
  sessionId?: string;
  reason?: string;
}

export interface VoiceInterruptResult {
  interrupted: boolean;
  voiceSessionId: string | null;
  state: "interrupted";
}

export interface VoiceSendAudioChunkParams {
  voiceSessionId: string;
  seq: number;
  pcm16Base64: string;
  sampleRateHz?: number;
  isFinal?: boolean;
  agentSpeaking?: boolean;
}

export interface VoiceSendAudioChunkResult {
  voiceSessionId: string;
  seq: number;
  acceptedBytes: number;
  state: Exclude<HostVoiceState, "idle">;
  vadPhase: VoiceVadPhase;
  speechActive: boolean;
  bargeInDetected: boolean;
  utteranceEnded: boolean;
  rms: number;
  transcript: string | null;
}

export interface VoiceTtsSynthesizeParams {
  text: string;
  voiceId?: string;
  rate?: number;
  maxChunkChars?: number;
  preferAudio?: boolean;
}

export interface VoiceTtsChunk {
  index: number;
  text: string;
  startMs: number;
  durationMs: number;
}

export interface VoiceTtsSynthesizeResult {
  engine: "speech_chunks" | "kokoro" | string;
  fallbackMode: "device_tts" | "host_audio";
  spokenText: string;
  truncated: boolean;
  totalEstimatedDurationMs: number;
  chunks: VoiceTtsChunk[];
  audioMime: string | null;
  audioBase64: string | null;
  inlineLimitBytes: number;
}

// ---------------------------------------------------------------------------
// PRO-643 — Stats & Host Resources (`statsResources: 1`)
// ---------------------------------------------------------------------------

export interface StatsUsageParams {
  days?: number;
  refresh?: boolean;
}

export interface StatsDailyBucket {
  day: string;
  totalTokens: number;
  claudeTokens: number;
  codexTokens: number;
  /** What the day cost at list prices; absent from an older computer. */
  estimatedCostUsd?: number | null;
}

export interface StatsProviderBreakdown {
  id: string;
  label: string;
  enabled: boolean;
  hasData: boolean;
  lastModel: string | null;
  lastProject: string | null;
  totalTokens: number;
  sessions: number;
  activityCount: number;
  activityLabel: string;
  estimatedCostUsd: number | null;
  hasPartialCost: boolean;
  unpricedModels: string[];
}

export interface StatsUsageResult {
  totalTokens: number;
  estimatedCostUsd: number | null;
  hasPartialCost: boolean;
  activeDays: number;
  cacheShare: number | null;
  newInputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  reasoningTokens: number;
  rangeStart: string;
  rangeEnd: string;
  updatedAt: number;
  app?: Record<string, unknown>;
  daily: StatsDailyBucket[];
  providers: StatsProviderBreakdown[];
}

export interface StatusQuotasParams {
  refresh?: boolean;
}

export interface QuotaWindowInfo {
  agent: "claude" | "codex" | "antigravity" | string;
  key: string;
  label: string;
  usedPercent: number;
  resetsAt: number | null;
  windowMinutes: number | null;
  updatedAt: number;
  stale: boolean;
  source: string;
}

export interface AccountQuotaSummary {
  agent: AgentAccountProvider | string;
  accountId: string;
  label: string;
  windows: QuotaWindowInfo[];
  error: string | null;
  unavailable: boolean;
}

export interface CodexCreditsInfo {
  credits?: {
    hasCredits: boolean;
    unlimited: boolean;
    balance?: string;
  };
  resetCredits?: {
    availableCount: number;
    nextExpiresAt?: number;
  };
}

export interface QuotaRefreshMeta {
  lastSuccessAt: number | null;
  lastUpdatedAt?: number | null;
  retryAt: number | null;
  error: string | null;
}

export interface StatusQuotasResult {
  revision: number;
  windows: QuotaWindowInfo[];
  accounts: AccountQuotaSummary[];
  codex: CodexCreditsInfo | null;
  claude: QuotaRefreshMeta;
  codexRefresh: QuotaRefreshMeta;
}

export type HostProcessKind = "agent" | "shell" | "action" | "setup" | "stray";
export type HostProcessKillRule = "none" | "idle" | "confirm" | "stop";

export interface HostTrackedProcess {
  processId: string;
  kind: HostProcessKind;
  label: string;
  sessionId: string | null;
  sessionTitle: string | null;
  tabId: string | null;
  projectId: string | null;
  projectName: string | null;
  harness: string | null;
  orphaned: boolean;
  cpuPercent: number | null;
  memoryMb: number | null;
  childCount: number | null;
  killRule: HostProcessKillRule;
}

export interface StatusResourcesResult {
  sampledAt: number;
  totalCpuPercent: number | null;
  totalMemoryMb: number | null;
  host: {
    totalMemoryMb: number | null;
    availableMemoryMb: number | null;
    cores: number;
    /**
     * How busy the whole computer is, 0 to 100. Absent from an older computer, which only says what TerminalX and its
     * agents use (`totalCpuPercent`, in percent of one core).
     */
    cpuPercent?: number | null;
  };
  app: {
    mainCpuPercent: number | null;
    mainMemoryMb: number | null;
    webviewCpuPercent: number | null;
    webviewMemoryMb: number | null;
    webviewProcessCount: number;
  };
  processes: HostTrackedProcess[];
}

export interface StatusKillProcessParams {
  processId: string;
  confirmed?: boolean;
}

export interface StatusKillProcessResult {
  processId: string;
  killed: boolean;
  confirmation: string | null;
}

// ---------------------------------------------------------------------------
// PRO-643 — Previews & Visual Snapshots (`previewsSnapshots: 1`)
// ---------------------------------------------------------------------------

export type ForwardedPortSource =
  | "listening"
  | "workspace_block"
  | "preview_url"
  | "remote_proxy";

export interface ForwardedPortInfo {
  id: string;
  port: number;
  localPort: number;
  protocol: "http" | "tcp" | "socks5" | string;
  url: string;
  label: string;
  source: ForwardedPortSource;
  sessionId: string | null;
  state: "listening" | "assigned" | "active" | string;
  processName: string | null;
}

export interface PortsListParams {
  sessionId?: string;
}

export interface PortsListResult {
  sessionId: string | null;
  ports: ForwardedPortInfo[];
}

export type VisualSnapshotSource = "browser" | "simulator" | "local_vm";

export interface VisualSnapshotTarget {
  source: VisualSnapshotSource;
  targetId: string;
  label: string;
  hasFrame: boolean;
}

export interface VisualSnapshotParams {
  source?: "auto" | VisualSnapshotSource;
  targetId?: string;
  sessionId?: string;
  maxWidth?: number;
}

export interface VisualSnapshotResult {
  available: boolean;
  source: VisualSnapshotSource | null;
  targetId: string | null;
  label: string | null;
  mimeType: "image/jpeg" | "image/png" | null;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  capturedAt: string | null;
  truncated: boolean;
  inlineLimitBytes: number;
  dataBase64: string | null;
  availableTargets: VisualSnapshotTarget[];
  reason: string | null;
}
