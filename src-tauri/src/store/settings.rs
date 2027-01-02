//! User settings shared by the runtime and every window.

pub mod file;
pub mod schema;

use std::path::PathBuf;

use anyhow::Result;
use serde::{Deserialize, Serialize};

use crate::orchestration::routing::{Overrides as RoutingOverrides, Table as RoutingTable};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// User-facing webview preferences. Missing keys inherit app defaults.
    pub preferences: std::collections::BTreeMap<String, serde_json::Value>,
    /// The first window copied the legacy localStorage choices successfully.
    pub preferences_migrated: bool,
    // Keep layered keys written/reset by another window while an unrelated
    // settings control holds a previously loaded snapshot. Not persisted.
    #[serde(skip)]
    pub(crate) loaded_configuration: Option<(String, String, String)>,
    /// Where new worktrees go, relative to the project root.
    pub worktree_dir: String,
    /// Branch prefix for session worktrees.
    pub branch_prefix: String,
    /// Default branch-deletion choice in the workspace removal dialog: "ask", "keep", or "delete".
    pub remove_workspace_behavior: String,
    /// Extra directories to search for agent binaries.
    pub extra_bin_dirs: Vec<String>,
    pub notifications: bool,
    /// Which notifications this Mac is allowed to send as APNs/FCM mobile pushes.
    pub mobile_push: MobilePushSettings,
    /// None means the reader has not answered the first-quit choice yet.
    /// The effective default keeps work running; stopping requires an explicit choice.
    pub quit_behavior: Option<QuitBehavior>,
    /// Personal API key for Linear; the file is kept owner-readable only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linear_api_key: Option<String>,
    /// Who the key belonged to when it was saved, for the settings row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linear_viewer: Option<String>,
    /// Dictation engine: "apple" for the system recogniser, or a catalog id.
    pub transcription_model: String,
    /// Microphone by name, or the system default when unset.
    pub transcription_input_device: Option<String>,
    /// Drop system output to zero while recording so playback stays out of the text.
    pub transcription_mute: bool,
    /// Bottom-chrome visibility and presentation. Unlike ordinary webview
    /// preferences this also drives the native View menu, so it lives here.
    pub status_bar: StatusBarSettings,
    /// The floating chat window. The system-wide shortcut is registered, and
    /// the window made, by the Rust side, so these live here.
    pub floating: FloatingSettings,
    /// The island beside the notch on macOS (`island`): its system-wide
    /// shortcut is registered by the Rust side, so it lives here.
    pub island: IslandSettings,
    /// Removing a workspace once its pull request has merged. The Rust side
    /// does the removing, and reads for itself which projects it is on for.
    pub merged_cleanup: MergedCleanupSettings,
    /// What this Mac says about the issues its sessions work on (#441,
    /// `work_claims.rs`). The Rust side publishes it, so it lives here.
    pub work_status: WorkStatusSettings,
    /// This Mac's name as the user typed it in Settings → Account (#686).
    /// None follows the computer's own name (`pairing::MachineName`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_name: Option<String>,
    /// When an agent nobody is using is stopped (`idle_agents.rs`). The
    /// runtime that owns the agents reads it for itself.
    pub agents: AgentSettings,
    /// When a finished conversation is archived (`session_archive.rs`). The
    /// runtime that knows what each session is doing reads it for itself.
    pub conversations: ConversationSettings,
    /// Settings → Experimental. Tabs are made by the Rust side, which reads
    /// these when it makes one, so they live here.
    pub experimental: ExperimentalSettings,
    /// What the runtime keeps about the warnings tabs raise (#815,
    /// `recovery_log.rs`). The runtime writes it, so it reads this itself.
    pub diagnostics: DiagnosticsSettings,
    /// The limits of an orchestration run (`orchestration`): the runtime that
    /// starts the workers reads them when a plan is stored and started.
    pub orchestrator: OrchestratorSettings,
    /// Paired phones (PRO-314). The Rust side holds the power assertion, so
    /// it reads these for itself.
    pub pairing: PairingSettings,
    /// Operating this computer from another one (PRO-338). The runtime opens
    /// its listener and relay registration only while this says so.
    pub machines: MachinesSettings,
    /// Cloud workspace port forwarding preferences (PRO-189).
    pub port_forwarding: PortForwardingSettings,
    /// Terminal scrollback and PTY limits (PRO-192). The runtime reads these
    /// directly so scrollback bounds apply across panes and restart replay.
    pub terminal: TerminalSettings,
    /// Opt-in Executor (`executor.sh`) MCP Gateway settings. Off by default;
    /// auth tokens live strictly in the OS Keychain, never in settings.json.
    pub mcp_gateway: McpGatewaySettings,
    /// Opt-in External MCP HTTP + OAuth 2.1 server settings. Off by default;
    /// bearer tokens and OAuth state live strictly outside settings.json.
    pub external_mcp: ExternalMcpSettings,
    /// Opt-in local OS-level sandboxing (macOS Seatbelt, Linux bwrap + seccomp)
    /// and declarative security profiles. Defaults to `unrestricted` (`off`).
    pub security_profiles: crate::os_sandbox::SecurityProfilesSettings,
    /// Opt-in Lead + Sidekick dual-model loadout routing settings.
    /// Defaults to `enabled: false` for zero regression on existing sessions.
    pub dual_model_loadouts: crate::structured_chat::sidekick::DualModelLoadoutSettings,
    /// Portfolio quota pacing and sidebar control preferences.
    pub portfolio: PortfolioSettings,
}

pub const DEFAULT_PORTFOLIO_QUOTA_RESERVE_PERCENT: f64 = 5.0;
pub const MIN_PORTFOLIO_QUOTA_RESERVE_PERCENT: f64 = 0.0;
pub const MAX_PORTFOLIO_QUOTA_RESERVE_PERCENT: f64 = 50.0;
pub const PORTFOLIO_AGENT_SIDEBAR_CONTROLS: [&str; 2] = ["scoped", "off"];
pub const DEFAULT_PORTFOLIO_AGENT_SIDEBAR_CONTROL: &str = "scoped";

/// Portfolio quota pacing and agent sidebar control preferences.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PortfolioSettings {
    /// Percentage of each quota window reserved at reset when computing hourly budget (0..=50, default 5).
    #[serde(deserialize_with = "portfolio_quota_reserve_percent")]
    pub quota_reserve_percent: f64,
    /// Whether agents may organize sidebar workstreams ("scoped" or "off", default "scoped").
    #[serde(deserialize_with = "portfolio_agent_sidebar_control")]
    pub agent_sidebar_control: String,
}

fn portfolio_quota_reserve_percent<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<f64, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?
        .as_f64()
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(MIN_PORTFOLIO_QUOTA_RESERVE_PERCENT, MAX_PORTFOLIO_QUOTA_RESERVE_PERCENT))
        .unwrap_or(DEFAULT_PORTFOLIO_QUOTA_RESERVE_PERCENT);
    Ok(value)
}

fn portfolio_agent_sidebar_control<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<String, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let value = raw
        .as_str()
        .map(str::trim)
        .unwrap_or(DEFAULT_PORTFOLIO_AGENT_SIDEBAR_CONTROL);
    Ok(if PORTFOLIO_AGENT_SIDEBAR_CONTROLS.contains(&value) {
        value
    } else {
        DEFAULT_PORTFOLIO_AGENT_SIDEBAR_CONTROL
    }
    .to_string())
}

impl Default for PortfolioSettings {
    fn default() -> Self {
        Self {
            quota_reserve_percent: DEFAULT_PORTFOLIO_QUOTA_RESERVE_PERCENT,
            agent_sidebar_control: DEFAULT_PORTFOLIO_AGENT_SIDEBAR_CONTROL.into(),
        }
    }
}

/// Which notifications this Mac is allowed to push to mobile devices via APNs/FCM.
/// Evaluated before calling `/v1/desktop/push/notify` so disabled kinds never leave
/// this Mac or count against APNs rate limits.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MobilePushSettings {
    /// Master switch for mobile push notifications from this Mac.
    pub enabled: bool,
    /// Agent asks a question (including bot questions).
    pub question: bool,
    /// Agent or orchestrator run needs approval.
    pub approval: bool,
    /// Agent finishes its turn.
    pub finished: bool,
    /// Agent fails or stops on an error.
    pub failed: bool,
    /// Agent reaches a usage limit.
    pub usage_limit: bool,
    /// Pull request checks fail.
    pub pr_checks_failed: bool,
    /// Pull request is merged.
    pub pr_merged: bool,
}

impl Default for MobilePushSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            question: true,
            approval: true,
            finished: true,
            failed: true,
            usage_limit: false,
            pr_checks_failed: true,
            pr_merged: false,
        }
    }
}

impl MobilePushSettings {
    pub(crate) fn allows_kind(&self, kind: crate::phone::cloud_push::CloudPushEventKind) -> bool {
        if !self.enabled {
            return false;
        }
        use crate::phone::cloud_push::CloudPushEventKind;
        match kind {
            CloudPushEventKind::Approval => self.approval,
            CloudPushEventKind::Question => self.question,
            CloudPushEventKind::Finished => self.finished,
            CloudPushEventKind::Failed => self.failed,
            CloudPushEventKind::UsageLimit => self.usage_limit,
            CloudPushEventKind::PrChecksFailed => self.pr_checks_failed,
            CloudPushEventKind::PrMerged => self.pr_merged,
            CloudPushEventKind::Alert => true,
        }
    }
}

pub const MCP_GATEWAY_MODES: [&str; 3] = ["local", "self_hosted", "cloud"];
pub const DEFAULT_MCP_GATEWAY_MODE: &str = "local";
pub const DEFAULT_MCP_GATEWAY_ENDPOINT_URL: &str = "http://127.0.0.1:4788/mcp";
pub const DEFAULT_MCP_GATEWAY_SERVER_NAME: &str = "executor";

/// Per-project or per-account opt-in override for the Executor MCP Gateway.
/// Contains no secrets; auth tokens are stored in the OS Keychain by profile.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct McpGatewayProfileOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_trimmed_string")]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_trimmed_string")]
    pub endpoint_url: Option<String>,
}

impl McpGatewayProfileOverride {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Opt-in Executor (`executor.sh`) MCP Gateway settings (off by default).
/// Auth tokens are never persisted here; they live in the OS Keychain.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct McpGatewaySettings {
    /// Opt-in global enable flag (default `false`).
    pub enabled: bool,
    /// Deployment mode: `"local"`, `"self_hosted"`, or `"cloud"`.
    #[serde(deserialize_with = "mcp_gateway_mode")]
    pub mode: String,
    /// Gateway MCP HTTP endpoint URL (e.g. `http://127.0.0.1:4788/mcp` for local, `https://...` for self-hosted/cloud).
    pub endpoint_url: String,
    /// MCP server alias exposed to harnesses (default `"executor"`).
    pub server_name: String,
    /// Optional default Executor profile name.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_trimmed_string")]
    pub default_profile: Option<String>,
    /// Per-project overrides keyed by project path.
    pub project_profiles: std::collections::BTreeMap<String, McpGatewayProfileOverride>,
    /// Per-account overrides keyed by account id/email.
    pub account_profiles: std::collections::BTreeMap<String, McpGatewayProfileOverride>,
}

fn mcp_gateway_mode<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let value = raw.as_str().map(str::trim).unwrap_or(DEFAULT_MCP_GATEWAY_MODE);
    Ok(if MCP_GATEWAY_MODES.contains(&value) { value } else { DEFAULT_MCP_GATEWAY_MODE }.to_string())
}

fn optional_trimmed_string<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned))
}

impl Default for McpGatewaySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: DEFAULT_MCP_GATEWAY_MODE.into(),
            endpoint_url: DEFAULT_MCP_GATEWAY_ENDPOINT_URL.into(),
            server_name: DEFAULT_MCP_GATEWAY_SERVER_NAME.into(),
            default_profile: None,
            project_profiles: std::collections::BTreeMap::new(),
            account_profiles: std::collections::BTreeMap::new(),
        }
    }
}

pub const DEFAULT_EXTERNAL_MCP_PORT: u16 = 7742;
pub const MIN_EXTERNAL_MCP_PORT: u16 = 1024;
pub const MAX_EXTERNAL_MCP_PORT: u16 = 65535;

/// Opt-in External MCP Streamable HTTP + OAuth 2.1 server settings (off by default).
/// Never stores bearer tokens or OAuth credentials.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalMcpSettings {
    /// Automatically run the loopback Streamable HTTP + OAuth 2.1 MCP server (default `false`).
    pub enabled: bool,
    /// Loopback TCP port (`127.0.0.1:<port>`, 1024–65535, default `7742`).
    #[serde(deserialize_with = "external_mcp_port")]
    pub port: u16,
    /// Restrict external clients to read-only tools and resources (default `true`).
    pub read_only: bool,
    /// Allow external clients to operate paired remote machines (default `false`).
    pub allow_paired_machines: bool,
    /// Allow external clients to access Cloud workspaces (default `false`).
    pub allow_cloud: bool,
    /// What of that the fixed token may use.
    pub token: ExternalMcpTokenAccess,
    /// Optional custom HTTPS public URL (e.g. Cloudflare Tunnel or Tailscale Funnel)
    /// advertised in OAuth 2.1 discovery metadata for remote agents like ChatGPT or Grok.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_trimmed_string")]
    pub public_url: Option<String>,
}

/// The fixed token's own share of what is allowed. An app that is let in with more than was allowed until then raises
/// the limit for itself only, so the token is held here at what it had. It is saved together with that limit.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalMcpTokenAccess {
    pub work: bool,
    pub machines: bool,
    pub cloud: bool,
}

impl Default for ExternalMcpTokenAccess {
    fn default() -> Self {
        Self { work: true, machines: true, cloud: true }
    }
}

fn external_mcp_port<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u16, D::Error> {
    let port = serde_json::Value::deserialize(deserializer)?
        .as_u64()
        .and_then(|v| u16::try_from(v).ok());
    Ok(port
        .filter(|p| *p >= MIN_EXTERNAL_MCP_PORT)
        .unwrap_or(DEFAULT_EXTERNAL_MCP_PORT))
}

impl Default for ExternalMcpSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_EXTERNAL_MCP_PORT,
            read_only: true,
            allow_paired_machines: false,
            allow_cloud: false,
            token: ExternalMcpTokenAccess::default(),
            public_url: None,
        }
    }
}

impl ExternalMcpSettings {
    pub fn policy(&self) -> crate::mcp_policy::ExternalMcpPolicy {
        crate::mcp_policy::ExternalMcpPolicy {
            read_only: self.read_only,
            allow_paired_machines: self.allow_paired_machines,
            allow_cloud: self.allow_cloud,
        }
    }
}

pub const PORT_FORWARDING_STRATEGIES: [&str; 2] = ["same", "range"];
pub const DEFAULT_PORT_FORWARDING_STRATEGY: &str = "same";
pub const DEFAULT_PORT_FORWARDING_RANGE_FROM: u16 = 20000;
pub const DEFAULT_PORT_FORWARDING_RANGE_TO: u16 = 29999;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FixedPortMapping {
    pub remote_port: u16,
    pub local_port: u16,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PortForwardingSettings {
    /// `"same"` (try remote port, fall back to range) or `"range"` (always from range).
    pub strategy: String,
    /// Inclusive lower bound of the local port range (1..=65535).
    pub range_from: u16,
    /// Inclusive upper bound of the local port range (1..=65535).
    pub range_to: u16,
    /// Forwarding a second cloud workspace stops the first after confirmation.
    pub one_workspace_at_a_time: bool,
    /// Pinned remote-to-local port mappings.
    pub fixed_mappings: Vec<FixedPortMapping>,
}

impl Default for PortForwardingSettings {
    fn default() -> Self {
        Self {
            strategy: DEFAULT_PORT_FORWARDING_STRATEGY.into(),
            range_from: DEFAULT_PORT_FORWARDING_RANGE_FROM,
            range_to: DEFAULT_PORT_FORWARDING_RANGE_TO,
            one_workspace_at_a_time: true,
            fixed_mappings: Vec::new(),
        }
    }
}

/// Other computers that operate this one (docs/MACHINES.md decisions 4 and 9).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MachinesSettings {
    /// "Let other computers operate this Mac": off until the person turns it
    /// on. Off, the runtime opens no listener and registers nothing.
    pub allow_operating: bool,
    /// Where TCP 6768 listens while something hosts (PRO-487,
    /// `crate::listen`): the runtime's listener and the window's phone
    /// listener both follow it. Absent until the person chooses: an install
    /// that listened before the setting existed keeps every interface.
    #[serde(deserialize_with = "crate::listen::lenient", skip_serializing_if = "Option::is_none")]
    pub listen: Option<crate::listen::Listen>,
    /// Whether callers from public addresses are answered. Absent until the
    /// person answers; until then they are refused.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_public: Option<bool>,
    /// "Keep it up to date": a server installs a newer signed version by
    /// itself when nothing there would be cut short. A new server is set up
    /// with it on; absent, its person has not been asked.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_up_to_date: Option<bool>,
}

/// Paired phones and this Mac (docs/PAIRING-APPROVAL.md, PRO-303).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct PairingSettings {
    /// Allow paired phones to control this Mac (PRO-303).
    /// Absent until chosen: defaults on if paired phones already exist, off otherwise.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_control: Option<bool>,
    /// Keep this Mac from idle sleep while a phone is connected on AC power.
    pub keep_awake: bool,
    /// Default for "Guests may approve permissions" when sharing a session (PRO-303).
    pub guests_may_approve_permissions: bool,
    /// Automatically approve phones signed in to the same TerminalX account without a local prompt.
    pub auto_approve_account_devices: bool,
}

impl Default for PairingSettings {
    fn default() -> Self {
        Self {
            remote_control: None,
            keep_awake: true,
            guests_may_approve_permissions: false,
            auto_approve_account_devices: false,
        }
    }
}

/// What a lead's run of workers may do without asking (PRO-274), and how much
/// of the machine and the person's usage it may take (PRO-280). Each has an
/// app-wide value; the ones a project can answer for itself are in
/// [`ProjectOrchestratorSettings`], by the project's path.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OrchestratorSettings {
    /// A new run waits for a person to approve its plan before any worker starts.
    pub require_approval: bool,
    /// The most pieces a plan may have; a larger one is refused.
    #[serde(deserialize_with = "piece_limit")]
    pub piece_limit: u32,
    /// The permission mode of a worker whose piece names none.
    #[serde(deserialize_with = "worker_mode")]
    pub worker_mode: String,
    /// Workers of one run in a turn at once; the rest of its ready pieces queue.
    #[serde(deserialize_with = "workers_per_run")]
    pub workers_per_run: u32,
    /// Workers in a turn at once across every run of this app. Sessions a
    /// person starts by hand are never counted, queued or refused.
    #[serde(deserialize_with = "workers_at_once")]
    pub workers_at_once: u32,
    /// What a run of workers on an API key may spend, in dollars, before it
    /// starts nothing new and asks the person.
    #[serde(deserialize_with = "budget_dollars")]
    pub budget_dollars: Cap,
    /// Percentage points of a subscription usage window one run may use.
    #[serde(deserialize_with = "budget_points")]
    pub budget_points: Cap,
    /// A run starts nothing new once a window it draws on is this full,
    /// whoever filled it. Off, a run may use the whole window.
    #[serde(deserialize_with = "window_ceiling")]
    pub window_ceiling: Cap,
    /// A worker in a turn with no tool call or file change for this long,
    /// while its agent sits idle and no command of its is running, is stalled.
    #[serde(deserialize_with = "stall_minutes")]
    pub stall_minutes: u32,
    /// A result whose diff is over this many changed lines is read by a
    /// verifier even when its commands pass (PRO-278, `orchestration::verify`).
    #[serde(deserialize_with = "review_diff_lines")]
    pub review_diff_lines: u32,
    /// The tries a piece gets, the first included, before it is blocked and
    /// goes back to the lead (`orchestration::ladder`). A run keeps the value
    /// it was made with.
    #[serde(deserialize_with = "tries_per_piece")]
    pub tries_per_piece: u32,
    /// Escalation raises a piece's effort no higher than this, one of
    /// `orchestration::routing::EFFORTS`. A run keeps the value it was made with.
    #[serde(deserialize_with = "effort_ceiling")]
    pub effort_ceiling: String,
    /// What a run decides on its own when a stop needs no person's judgment
    /// (#1004), each on unless a person turned it off. App-wide: read when the
    /// stop comes, so turning one off holds for runs already under way.
    /// A verifier that gives no verdict is asked again, twice, and then the
    /// lead reviews the diff itself.
    #[serde(deserialize_with = "switch_on")]
    pub reask_verifier: bool,
    /// A done-check that fails is run on the base: a failure that is already
    /// there is not the piece's, and the piece is accepted.
    #[serde(deserialize_with = "switch_on")]
    pub accept_base_failures: bool,
    /// A piece whose ladder has no model left above it goes to the lead.
    #[serde(deserialize_with = "switch_on")]
    pub lead_when_ladder_ends: bool,
    /// A run paused on its points of a usage window goes on when it resets.
    #[serde(deserialize_with = "switch_on")]
    pub resume_after_reset: bool,
    /// The run's own lead may take a blocked piece over with `terminalx runs
    /// take-over`, also in a run a person approved: it changes where the piece
    /// is finished, not its goal or what else the plan holds. On unless a
    /// person turned it off; app-wide, read when the lead asks. Leaving a
    /// piece out and widening its files stay the person's.
    #[serde(deserialize_with = "switch_on")]
    pub lead_takes_over: bool,
    /// The rows of the routing table a person changed (PRO-275): which tier
    /// and effort a kind of piece starts on, per agent. A row that is not
    /// here is the built-in one (`orchestration::routing::default_route`).
    #[serde(skip_serializing_if = "RoutingOverrides::is_empty")]
    pub routing: RoutingOverrides,
    /// Optional default agent/harness for a swarm coordinator; absent/null
    /// inherits the active tab's harness.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_agent")]
    pub swarm_coordinator_agent: Option<String>,
    /// Optional default model for a swarm coordinator (PRO-624); absent/null
    /// inherits the active tab's model.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_model")]
    pub swarm_coordinator_model: Option<String>,
    /// Optional default reasoning effort for a swarm coordinator (`low|medium|high|xhigh|max`).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_effort")]
    pub swarm_coordinator_effort: Option<String>,
    /// Optional default agent/harness for spawned swarm workers; absent/null
    /// inherits the coordinator's harness.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_agent")]
    pub swarm_worker_agent: Option<String>,
    /// Optional default model for spawned swarm workers (PRO-624); absent/null
    /// inherits the coordinator's model.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_model")]
    pub swarm_worker_model: Option<String>,
    /// Optional default reasoning effort for spawned swarm workers (`low|medium|high|xhigh|max`).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_effort")]
    pub swarm_worker_effort: Option<String>,
    /// Default workspace mode for spawned swarm workers (`inherit`, `share`, or `branch`).
    #[serde(deserialize_with = "swarm_workspace_mode")]
    pub swarm_workspace_mode: String,
    /// Maximum number of live members (coordinator + workers) in one swarm (2..=16, default 6).
    #[serde(deserialize_with = "swarm_max_members")]
    pub swarm_max_members: u32,
    /// Whether consecutive tasks / new chats default to Swarm mode at app scope (PRO-624).
    #[serde(default, deserialize_with = "switch_off")]
    pub swarm_enabled_by_default: bool,
    /// Optional default worker count (`1..=15`) when launching swarms without `--workers`.
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "project_swarm_default_workers")]
    pub swarm_default_workers: Option<u32>,
    /// Optional default machine target token (`auto`, `local`, `machine:<id>`, `ssh:<host>`, `cloud:<org>:<ws>`, `cloud-vm:<id>`).
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_target")]
    pub swarm_default_target: Option<String>,
    /// One project's own answers, by its path. A project without one, or
    /// without a value for a setting, follows the app-wide value.
    pub projects: std::collections::BTreeMap<String, ProjectOrchestratorSettings>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedSwarmDefaults {
    pub enabled_by_default: bool,
    pub default_workers: Option<u32>,
    pub coordinator_agent: Option<String>,
    pub coordinator_model: Option<String>,
    pub coordinator_effort: Option<String>,
    pub worker_agent: Option<String>,
    pub worker_model: Option<String>,
    pub worker_effort: Option<String>,
    pub workspace_mode: String,
    pub max_members: u32,
    pub default_target: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectOrchestratorSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_approval: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_piece_limit")]
    pub piece_limit: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_worker_mode")]
    pub worker_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_budget_dollars")]
    pub budget_dollars: Option<Cap>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_budget_points")]
    pub budget_points: Option<Cap>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_window_ceiling")]
    pub window_ceiling: Option<Cap>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_review_diff_lines")]
    pub review_diff_lines: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_tries_per_piece")]
    pub tries_per_piece: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_effort_ceiling")]
    pub effort_ceiling: Option<String>,
    /// The project's own rows of the routing table; the rest follow the app's.
    #[serde(skip_serializing_if = "RoutingOverrides::is_empty")]
    pub routing: RoutingOverrides,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub swarm_enabled_by_default: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_swarm_default_workers")]
    pub swarm_default_workers: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_agent")]
    pub swarm_coordinator_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_model")]
    pub swarm_coordinator_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_effort")]
    pub swarm_coordinator_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_agent")]
    pub swarm_worker_agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_model")]
    pub swarm_worker_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_effort")]
    pub swarm_worker_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_swarm_workspace_mode")]
    pub swarm_workspace_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "project_swarm_max_members")]
    pub swarm_max_members: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "optional_swarm_target")]
    pub swarm_default_target: Option<String>,
}

impl ProjectOrchestratorSettings {
    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// The settings in force for one project.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OrchestratorLimits {
    pub require_approval: bool,
    pub piece_limit: u32,
    pub worker_mode: String,
    pub workers_per_run: u32,
    pub workers_at_once: u32,
    pub budget_dollars: Cap,
    pub budget_points: Cap,
    pub window_ceiling: Cap,
    pub stall_minutes: u32,
    pub review_diff_lines: u32,
    pub tries_per_piece: u32,
    pub effort_ceiling: String,
    /// What a run decides on its own (#1004): the app's switches.
    pub auto: AutoDecide,
    /// The app's `lead_takes_over` switch.
    pub lead_takes_over: bool,
    /// The routing table in force: every kind, every agent.
    pub routing: RoutingTable,
}

/// The stops a run gets past by itself, because each has one clear and safe
/// next step (#1004). Off, the run waits for the person there, as it did
/// before. Scope changes, the app-wide window level, and a check that fails
/// only with the piece's change are never among them.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutoDecide {
    pub reask_verifier: bool,
    pub accept_base_failures: bool,
    pub lead_when_ladder_ends: bool,
    pub resume_after_reset: bool,
}

impl Default for AutoDecide {
    fn default() -> Self {
        Self { reask_verifier: true, accept_base_failures: true, lead_when_ladder_ends: true, resume_after_reset: true }
    }
}

/// A switch a file holds as anything but `false` is on: only a person's Off turns one off.
fn switch_on<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<bool, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?.as_bool().unwrap_or(true))
}

/// A switch that defaults off unless explicitly `true`.
fn switch_off<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<bool, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?.as_bool().unwrap_or(false))
}

/// Eight: a lead can still read eight reports and hold eight briefs apart;
/// past that a plan is usually a small task cut too fine.
pub const DEFAULT_PIECE_LIMIT: u32 = 8;
/// The most the setting accepts. A plan this size is already beyond what one
/// lead can check; the bound keeps a mistyped value from meaning "no limit".
pub const MAX_PIECE_LIMIT: u32 = 50;
/// The modes a worker may start in: the ones a new session may.
pub const WORKER_MODES: [&str; 5] = ["plan", "manual", "auto", "acceptEdits", "bypassPermissions"];
/// Bypass: a run is not held up by permission cards. What a card would have
/// caught is refused by deny rules instead (`orchestration::guard`).
pub const DEFAULT_WORKER_MODE: &str = "bypassPermissions";

/// Four workers of one run, eight across the app: each has a worktree, an
/// agent and often a build, and past that every one of them slows down.
pub const DEFAULT_WORKERS_PER_RUN: u32 = 4;
pub const DEFAULT_WORKERS_AT_ONCE: u32 = 8;
/// The most either worker limit takes; a mistyped value must not mean "no limit".
pub const MAX_WORKERS: u32 = 50;
/// Three to five times what a typical run costs at API prices; tightened from real numbers later.
pub const DEFAULT_BUDGET_DOLLARS: f64 = 15.0;
pub const MAX_BUDGET_DOLLARS: f64 = 10_000.0;
/// Decided for PRO-280: a quarter of a window per run, and no new work past 85%.
pub const DEFAULT_BUDGET_POINTS: f64 = 25.0;
pub const DEFAULT_WINDOW_CEILING: f64 = 85.0;
pub const DEFAULT_STALL_MINUTES: u32 = 10;

/// A run budget or the window level, which a person may turn off (PRO-335).
/// Stored as its number, or as `"none"` for No limit, so a settings file
/// written before it loads unchanged; a plan may also write No limit as `null`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cap {
    At(f64),
    NoLimit,
}

impl Cap {
    /// The bound, or `None` for No limit.
    pub fn at(self) -> Option<f64> {
        match self {
            Cap::At(value) => Some(value),
            Cap::NoLimit => None,
        }
    }

    /// No limit, or a bound `valid` takes.
    pub fn valid(self, valid: fn(f64) -> bool) -> bool {
        self.at().is_none_or(valid)
    }

    /// `"none"` (any case) is No limit; a number is a bound, checked by the reader.
    fn from_value(value: &serde_json::Value) -> Option<Self> {
        match value {
            serde_json::Value::String(text) if text.trim().eq_ignore_ascii_case("none") => Some(Cap::NoLimit),
            _ => value.as_f64().map(Cap::At),
        }
    }
}

impl Serialize for Cap {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Cap::At(value) => serializer.serialize_f64(*value),
            Cap::NoLimit => serializer.serialize_str("none"),
        }
    }
}

impl<'de> Deserialize<'de> for Cap {
    /// A number or `"none"`. `null` is refused: a value lost on the way (`JSON.stringify(NaN)`
    /// is `null`) must not lift a limit. Only a plan's budget reads `null` as No limit.
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        Cap::from_value(&value).ok_or_else(|| serde::de::Error::custom(format!("{value} is not a number or \"none\"")))
    }
}
pub const MAX_STALL_MINUTES: u32 = 240;

/// Swarm defaults and bounds (PRO-624).
pub const SWARM_WORKSPACE_MODES: [&str; 3] = ["inherit", "share", "branch"];
pub const DEFAULT_SWARM_WORKSPACE_MODE: &str = "inherit";
pub const SWARM_EFFORTS: [&str; 5] = crate::orchestration::routing::EFFORTS;
pub const MIN_SWARM_MAX_MEMBERS: u32 = 2;
pub const MAX_SWARM_MAX_MEMBERS: u32 = 16;
pub const MAX_SWARM_DEFAULT_WORKERS: u32 = MAX_SWARM_MAX_MEMBERS - 1;
pub const DEFAULT_SWARM_MAX_MEMBERS: u32 = 6;

pub fn valid_swarm_max_members(value: u32) -> bool {
    (MIN_SWARM_MAX_MEMBERS..=MAX_SWARM_MAX_MEMBERS).contains(&value)
}

pub fn valid_swarm_default_workers(value: u32) -> bool {
    (1..=MAX_SWARM_DEFAULT_WORKERS).contains(&value)
}

pub fn valid_swarm_effort(raw: &str) -> bool {
    SWARM_EFFORTS.contains(&raw.trim())
}

pub fn valid_swarm_default_target(raw: &str) -> bool {
    crate::swarm_board::parse_machine_target_token(raw).is_ok()
}

/// A limit typed in Settings or a hand-edited file, when it is one.
pub fn valid_workers(value: u32) -> bool {
    (1..=MAX_WORKERS).contains(&value)
}
pub fn valid_dollars(value: f64) -> bool {
    value.is_finite() && value > 0.0 && value <= MAX_BUDGET_DOLLARS
}
/// Points and a window level are percentages of a window.
pub fn valid_percent(value: f64) -> bool {
    value.is_finite() && value > 0.0 && value <= 100.0
}
pub fn valid_stall_minutes(value: u32) -> bool {
    (1..=MAX_STALL_MINUTES).contains(&value)
}

fn read_u32(value: &serde_json::Value, valid: fn(u32) -> bool) -> Option<u32> {
    value.as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| valid(*n))
}
/// A file's `null` is no value: only `"none"` turns a budget off there.
fn read_cap(value: &serde_json::Value, valid: fn(f64) -> bool) -> Option<Cap> {
    Cap::from_value(value).filter(|cap| cap.valid(valid))
}

/// A damaged app-wide value is the default; a project's damaged value is no value.
macro_rules! bounded {
    ($name:ident, $ty:ty, $read:ident, $valid:ident, $default:expr) => {
        fn $name<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<$ty, D::Error> {
            Ok($read(&serde_json::Value::deserialize(deserializer)?, $valid).unwrap_or($default))
        }
    };
    ($name:ident, $ty:ty, $read:ident, $valid:ident) => {
        fn $name<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<$ty>, D::Error> {
            Ok($read(&serde_json::Value::deserialize(deserializer)?, $valid))
        }
    };
}
bounded!(workers_per_run, u32, read_u32, valid_workers, DEFAULT_WORKERS_PER_RUN);
bounded!(workers_at_once, u32, read_u32, valid_workers, DEFAULT_WORKERS_AT_ONCE);
bounded!(budget_dollars, Cap, read_cap, valid_dollars, Cap::At(DEFAULT_BUDGET_DOLLARS));
bounded!(budget_points, Cap, read_cap, valid_percent, Cap::At(DEFAULT_BUDGET_POINTS));
bounded!(window_ceiling, Cap, read_cap, valid_percent, Cap::At(DEFAULT_WINDOW_CEILING));
bounded!(stall_minutes, u32, read_u32, valid_stall_minutes, DEFAULT_STALL_MINUTES);
bounded!(project_budget_dollars, Cap, read_cap, valid_dollars);
bounded!(project_budget_points, Cap, read_cap, valid_percent);
bounded!(project_window_ceiling, Cap, read_cap, valid_percent);

fn valid_piece_limit(value: &serde_json::Value) -> Option<u32> {
    value.as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| (1..=MAX_PIECE_LIMIT).contains(n))
}

pub use crate::orchestration::verify::{DEFAULT_REVIEW_DIFF_LINES, MAX_REVIEW_DIFF_LINES};

fn valid_review_diff_lines(value: &serde_json::Value) -> Option<u32> {
    value.as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| (1..=MAX_REVIEW_DIFF_LINES).contains(n))
}

fn review_diff_lines<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    Ok(valid_review_diff_lines(&serde_json::Value::deserialize(deserializer)?).unwrap_or(DEFAULT_REVIEW_DIFF_LINES))
}

fn project_review_diff_lines<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<u32>, D::Error> {
    Ok(valid_review_diff_lines(&serde_json::Value::deserialize(deserializer)?))
}

pub use crate::orchestration::ladder::{valid_ceiling as valid_effort_ceiling, valid_tries as valid_tries_per_piece, DEFAULT_EFFORT_CEILING, DEFAULT_TRIES_PER_PIECE, MAX_TRIES_PER_PIECE};

bounded!(tries_per_piece, u32, read_u32, valid_tries_per_piece, DEFAULT_TRIES_PER_PIECE);
bounded!(project_tries_per_piece, u32, read_u32, valid_tries_per_piece);

fn read_effort_ceiling(value: &serde_json::Value) -> Option<String> {
    value.as_str().filter(|effort| valid_effort_ceiling(effort)).map(str::to_owned)
}

fn effort_ceiling<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    Ok(read_effort_ceiling(&serde_json::Value::deserialize(deserializer)?).unwrap_or_else(|| DEFAULT_EFFORT_CEILING.into()))
}

fn project_effort_ceiling<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(read_effort_ceiling(&serde_json::Value::deserialize(deserializer)?))
}

fn valid_worker_mode(value: &serde_json::Value) -> Option<String> {
    value.as_str().filter(|mode| WORKER_MODES.contains(mode)).map(str::to_owned)
}

/// A hand-edited or damaged value falls back to the default rather than
/// letting through a plan of a size nobody chose.
fn piece_limit<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    Ok(valid_piece_limit(&serde_json::Value::deserialize(deserializer)?).unwrap_or(DEFAULT_PIECE_LIMIT))
}

fn worker_mode<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    Ok(valid_worker_mode(&serde_json::Value::deserialize(deserializer)?).unwrap_or_else(|| DEFAULT_WORKER_MODE.into()))
}

/// A project's damaged value is no value: the project follows the app-wide one.
fn project_piece_limit<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<u32>, D::Error> {
    Ok(valid_piece_limit(&serde_json::Value::deserialize(deserializer)?))
}

fn project_worker_mode<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(valid_worker_mode(&serde_json::Value::deserialize(deserializer)?))
}

fn optional_swarm_agent<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
        .map(str::to_owned))
}

fn optional_swarm_model<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned))
}

fn optional_swarm_effort<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .map(str::trim)
        .filter(|s| valid_swarm_effort(s))
        .map(str::to_owned))
}

fn optional_swarm_target<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .map(str::trim)
        .filter(|s| valid_swarm_default_target(s))
        .map(str::to_owned))
}

fn swarm_workspace_mode<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    let val = serde_json::Value::deserialize(deserializer)?;
    Ok(val
        .as_str()
        .filter(|mode| SWARM_WORKSPACE_MODES.contains(mode))
        .unwrap_or(DEFAULT_SWARM_WORKSPACE_MODE)
        .to_owned())
}

fn project_swarm_workspace_mode<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .filter(|mode| SWARM_WORKSPACE_MODES.contains(mode))
        .map(str::to_owned))
}

bounded!(swarm_max_members, u32, read_u32, valid_swarm_max_members, DEFAULT_SWARM_MAX_MEMBERS);
bounded!(project_swarm_max_members, u32, read_u32, valid_swarm_max_members);
bounded!(project_swarm_default_workers, u32, read_u32, valid_swarm_default_workers);

impl Default for OrchestratorSettings {
    fn default() -> Self {
        Self {
            require_approval: true,
            piece_limit: DEFAULT_PIECE_LIMIT,
            worker_mode: DEFAULT_WORKER_MODE.into(),
            workers_per_run: DEFAULT_WORKERS_PER_RUN,
            workers_at_once: DEFAULT_WORKERS_AT_ONCE,
            budget_dollars: Cap::At(DEFAULT_BUDGET_DOLLARS),
            budget_points: Cap::At(DEFAULT_BUDGET_POINTS),
            window_ceiling: Cap::At(DEFAULT_WINDOW_CEILING),
            stall_minutes: DEFAULT_STALL_MINUTES,
            review_diff_lines: DEFAULT_REVIEW_DIFF_LINES,
            tries_per_piece: DEFAULT_TRIES_PER_PIECE,
            effort_ceiling: DEFAULT_EFFORT_CEILING.into(),
            reask_verifier: true,
            accept_base_failures: true,
            lead_when_ladder_ends: true,
            resume_after_reset: true,
            lead_takes_over: true,
            routing: Default::default(),
            swarm_coordinator_agent: None,
            swarm_coordinator_model: None,
            swarm_coordinator_effort: None,
            swarm_worker_agent: None,
            swarm_worker_model: None,
            swarm_worker_effort: None,
            swarm_workspace_mode: DEFAULT_SWARM_WORKSPACE_MODE.into(),
            swarm_max_members: DEFAULT_SWARM_MAX_MEMBERS,
            swarm_enabled_by_default: false,
            swarm_default_workers: None,
            swarm_default_target: None,
            projects: Default::default(),
        }
    }
}

impl OrchestratorSettings {
    /// Resolve Swarm defaults for `project_path` (project override -> global default).
    pub fn resolved_swarm_for_project(&self, project_path: Option<&str>) -> ResolvedSwarmDefaults {
        let project = project_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|path| {
                self.projects.get(path).or_else(|| {
                    let norm = path.replace('\\', "/").trim_end_matches('/').to_string();
                    self.projects
                        .iter()
                        .find(|(k, _)| k.replace('\\', "/").trim_end_matches('/').eq_ignore_ascii_case(&norm))
                        .map(|(_, v)| v)
                })
            });
        let coord_agent_overridden = project
            .and_then(|p| p.swarm_coordinator_agent.as_deref())
            .is_some_and(|pa| {
                self.swarm_coordinator_agent
                    .as_deref()
                    .is_none_or(|ga| !ga.eq_ignore_ascii_case(pa))
            });
        let worker_agent_overridden = project
            .and_then(|p| p.swarm_worker_agent.as_deref())
            .is_some_and(|pa| {
                self.swarm_worker_agent
                    .as_deref()
                    .is_none_or(|ga| !ga.eq_ignore_ascii_case(pa))
            });
        ResolvedSwarmDefaults {
            enabled_by_default: project
                .and_then(|p| p.swarm_enabled_by_default)
                .unwrap_or(self.swarm_enabled_by_default),
            default_workers: project
                .and_then(|p| p.swarm_default_workers)
                .or(self.swarm_default_workers),
            coordinator_agent: project
                .and_then(|p| p.swarm_coordinator_agent.clone())
                .or_else(|| self.swarm_coordinator_agent.clone()),
            coordinator_model: project
                .and_then(|p| p.swarm_coordinator_model.clone())
                .or_else(|| (!coord_agent_overridden).then(|| self.swarm_coordinator_model.clone()).flatten()),
            coordinator_effort: project
                .and_then(|p| p.swarm_coordinator_effort.clone())
                .or_else(|| (!coord_agent_overridden).then(|| self.swarm_coordinator_effort.clone()).flatten()),
            worker_agent: project
                .and_then(|p| p.swarm_worker_agent.clone())
                .or_else(|| self.swarm_worker_agent.clone()),
            worker_model: project
                .and_then(|p| p.swarm_worker_model.clone())
                .or_else(|| (!worker_agent_overridden).then(|| self.swarm_worker_model.clone()).flatten()),
            worker_effort: project
                .and_then(|p| p.swarm_worker_effort.clone())
                .or_else(|| (!worker_agent_overridden).then(|| self.swarm_worker_effort.clone()).flatten()),
            workspace_mode: project
                .and_then(|p| p.swarm_workspace_mode.clone())
                .unwrap_or_else(|| self.swarm_workspace_mode.clone()),
            max_members: project
                .and_then(|p| p.swarm_max_members)
                .unwrap_or(self.swarm_max_members),
            default_target: project
                .and_then(|p| p.swarm_default_target.clone())
                .or_else(|| self.swarm_default_target.clone()),
        }
    }

    /// What holds for the project at `path`: its own answer where it gave one.
    pub fn for_project(&self, path: &str) -> OrchestratorLimits {
        let project = self.projects.get(path);
        OrchestratorLimits {
            require_approval: project.and_then(|p| p.require_approval).unwrap_or(self.require_approval),
            piece_limit: project.and_then(|p| p.piece_limit).unwrap_or(self.piece_limit),
            worker_mode: project.and_then(|p| p.worker_mode.clone()).unwrap_or_else(|| self.worker_mode.clone()),
            workers_per_run: self.workers_per_run,
            workers_at_once: self.workers_at_once,
            budget_dollars: project.and_then(|p| p.budget_dollars).unwrap_or(self.budget_dollars),
            budget_points: project.and_then(|p| p.budget_points).unwrap_or(self.budget_points),
            window_ceiling: project.and_then(|p| p.window_ceiling).unwrap_or(self.window_ceiling),
            stall_minutes: self.stall_minutes,
            review_diff_lines: project.and_then(|p| p.review_diff_lines).unwrap_or(self.review_diff_lines),
            tries_per_piece: project.and_then(|p| p.tries_per_piece).unwrap_or(self.tries_per_piece),
            effort_ceiling: project.and_then(|p| p.effort_ceiling.clone()).unwrap_or_else(|| self.effort_ceiling.clone()),
            auto: AutoDecide { reask_verifier: self.reask_verifier, accept_base_failures: self.accept_base_failures, lead_when_ladder_ends: self.lead_when_ladder_ends, resume_after_reset: self.resume_after_reset },
            lead_takes_over: self.lead_takes_over,
            routing: RoutingTable::resolved(&self.routing, project.map(|p| &p.routing)),
        }
    }
}

/// Private evidence kept on this Mac only, for reports the reader makes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnosticsSettings {
    /// Record when a tab's warning was raised, shown, acted on and cleared:
    /// labels, counts and times, never a message, code or a path.
    pub recovery_incidents: bool,
}

impl Default for DiagnosticsSettings {
    fn default() -> Self {
        Self { recovery_incidents: true }
    }
}

/// Bounds for configurable per-pane terminal scrollback (PRO-192).
pub const MIN_TERMINAL_SCROLLBACK_MB: u32 = 1;
pub const MAX_TERMINAL_SCROLLBACK_MB: u32 = 64;
pub const DEFAULT_TERMINAL_SCROLLBACK_MB: u32 = 10;

/// Terminal scrollback settings read by the PTY layer and replay persistence (PRO-192).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalSettings {
    /// Per-pane scrollback size in MB (1–64, default 10).
    #[serde(deserialize_with = "terminal_scrollback_mb")]
    pub scrollback_mb: u32,
}

fn terminal_scrollback_mb<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let mb = serde_json::Value::deserialize(deserializer)?
        .as_u64()
        .and_then(|value| u32::try_from(value).ok());
    Ok(mb
        .map(|value| value.clamp(MIN_TERMINAL_SCROLLBACK_MB, MAX_TERMINAL_SCROLLBACK_MB))
        .unwrap_or(DEFAULT_TERMINAL_SCROLLBACK_MB))
}

impl TerminalSettings {
    pub fn scrollback_bytes(&self) -> usize {
        self.scrollback_mb.clamp(MIN_TERMINAL_SCROLLBACK_MB, MAX_TERMINAL_SCROLLBACK_MB) as usize * 1024 * 1024
    }
}

impl Default for TerminalSettings {
    fn default() -> Self {
        Self {
            scrollback_mb: DEFAULT_TERMINAL_SCROLLBACK_MB,
        }
    }
}

/// Agents the app started that sit idle are stopped after a while (#696),
/// and their next message starts them again on the same conversation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentSettings {
    /// Skip Ask mode's card for built-in read-only discovery commands.
    pub read_only_commands: bool,
    /// Keep this Mac awake while an agent turn is running, releasing below 10% battery (PRO-151).
    pub keep_awake: bool,
    /// Minutes an agent may sit idle before it is stopped; 0 never stops one
    /// for that alone.
    #[serde(deserialize_with = "idle_stop_minutes")]
    pub idle_stop_minutes: u32,
    /// Output style passed to new Claude Code chats via `--settings` `outputStyle` (PRO-219).
    #[serde(deserialize_with = "claude_output_style")]
    pub claude_output_style: String,
    /// Personality passed to Codex chats via `-c personality=...` (PRO-219).
    #[serde(deserialize_with = "codex_personality")]
    pub codex_personality: String,
    /// The CLI each agent runs as, by harness id, when the person chose one
    /// in Settings → Agents (PRO-157). An agent with no entry is looked up on
    /// the PATH (`binpath`). Each path was checked with `--version` when it
    /// was chosen; one that is gone since is not stood in for.
    pub executables: std::collections::BTreeMap<String, String>,
    /// Agents the person added in Settings → Agents that speak ACP, as
    /// Cursor's does, each run from its own program. Offered while
    /// Settings → Experimental → Custom ACP agents is on.
    pub custom: Vec<CustomAgent>,
    /// Automatic cross-agent failover when an agent hits its usage limit:
    /// hands off the session's conversation context to the next available
    /// agent in the same session and resumes from the last checkpoint.
    pub failover: AgentFailoverSettings,
}

/// One target in the automatic cross-agent failover chain.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentFailoverTarget {
    /// Target harness id (`claude`, `codex`, `antigravity`, `opencode`, `gemini`, `acp:...`, ...).
    pub harness: String,
    /// Optional model id override; empty uses the agent's default model.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    /// Optional reasoning effort override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// Automatic cross-agent failover settings (`settings.json#agents.failover`).
/// Off by default; runs inside the runtime so tabs fail over even with the
/// desktop window closed or unfocused.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentFailoverSettings {
    /// Switch to the next available agent automatically on quota / usage limit.
    pub enabled: bool,
    /// Ordered priority list of fallback agents to fail over onto.
    pub chain: Vec<AgentFailoverTarget>,
    /// Context handed off to the next agent: `"full"` (default) or `"focused"`.
    #[serde(deserialize_with = "failover_context_mode")]
    pub context_mode: String,
    /// Notify when a session fails over automatically or runs out of fallback agents.
    pub notify: bool,
    /// Maximum automatic agent switches per session within the rolling cooldown window.
    #[serde(deserialize_with = "failover_max_hops")]
    pub max_hops: u32,
}

pub const FAILOVER_CONTEXT_MODES: [&str; 2] = ["full", "focused"];
pub const DEFAULT_FAILOVER_CONTEXT_MODE: &str = "full";
pub const MIN_FAILOVER_MAX_HOPS: u32 = 1;
pub const MAX_FAILOVER_MAX_HOPS: u32 = 10;
pub const DEFAULT_FAILOVER_MAX_HOPS: u32 = 4;

fn failover_context_mode<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let value = raw.as_str().map(str::trim).unwrap_or(DEFAULT_FAILOVER_CONTEXT_MODE);
    Ok(if FAILOVER_CONTEXT_MODES.contains(&value) { value } else { DEFAULT_FAILOVER_CONTEXT_MODE }.to_string())
}

fn failover_max_hops<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?
        .as_u64()
        .and_then(|v| u32::try_from(v).ok());
    Ok(raw
        .filter(|v| (MIN_FAILOVER_MAX_HOPS..=MAX_FAILOVER_MAX_HOPS).contains(v))
        .unwrap_or(DEFAULT_FAILOVER_MAX_HOPS))
}

impl Default for AgentFailoverSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            chain: Vec::new(),
            context_mode: DEFAULT_FAILOVER_CONTEXT_MODE.to_string(),
            notify: true,
            max_hops: DEFAULT_FAILOVER_MAX_HOPS,
        }
    }
}

impl AgentFailoverSettings {
    /// Normalize and validate failover settings submitted by Settings UI or RPC.
    pub fn normalized(mut self) -> anyhow::Result<Self> {
        let mode = self.context_mode.trim().to_ascii_lowercase();
        anyhow::ensure!(
            FAILOVER_CONTEXT_MODES.contains(&mode.as_str()),
            "Context mode must be \"full\" or \"focused\"."
        );
        self.context_mode = mode;
        anyhow::ensure!(
            (MIN_FAILOVER_MAX_HOPS..=MAX_FAILOVER_MAX_HOPS).contains(&self.max_hops),
            "Maximum switches per session must be between {MIN_FAILOVER_MAX_HOPS} and {MAX_FAILOVER_MAX_HOPS}."
        );
        let mut seen = std::collections::HashSet::new();
        let mut cleaned = Vec::with_capacity(self.chain.len());
        for mut target in self.chain {
            target.harness = target.harness.trim().to_string();
            target.model = target.model.trim().to_string();
            target.effort = target.effort.map(|e| e.trim().to_string()).filter(|e| !e.is_empty());
            if target.harness.is_empty() {
                continue;
            }
            // Deduplicate by (harness, model) so a user can optionally list
            // distinct models or simply distinct harnesses cleanly.
            let key = (target.harness.to_ascii_lowercase(), target.model.to_ascii_lowercase());
            if seen.insert(key) {
                cleaned.push(target);
            }
        }
        self.chain = cleaned;
        Ok(self)
    }
}

/// An agent the person added: the program that speaks ACP and what it is
/// given. Whether the person approved it is not kept here but in an
/// app-owned file (`harness::custom`), so editing this file never approves one.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomAgent {
    /// `acp:` and a slug of the name.
    pub id: String,
    pub name: String,
    /// The program's absolute path.
    pub command: String,
    pub args: Vec<String>,
    pub env: std::collections::BTreeMap<String, String>,
}

/// The idle limits the settings control offers; 0 is "never".
pub const IDLE_STOP_MINUTES: [u32; 7] = [0, 30, 60, 120, 240, 480, 1440];
/// Output styles offered for Claude Code chats (PRO-219, design 09.21).
pub const CLAUDE_OUTPUT_STYLES: [&str; 5] = ["default", "proactive", "concise", "explanatory", "learning"];
/// Personalities offered for Codex chats (PRO-219, design 09.21).
pub const CODEX_PERSONALITIES: [&str; 3] = ["pragmatic", "friendly", "none"];
/// An hour: by then a model's prompt cache has gone cold, so resuming the
/// conversation costs what keeping the agent up would have saved nothing on.
const DEFAULT_IDLE_STOP_MINUTES: u32 = 60;
const DEFAULT_CLAUDE_OUTPUT_STYLE: &str = "default";
const DEFAULT_CODEX_PERSONALITY: &str = "pragmatic";

/// Map the stored Claude output style key to the `--settings` `outputStyle` value.
/// Returns `None` for `"default"` so Claude uses its own default style.
pub fn claude_output_style_setting_value(style: &str) -> Option<&'static str> {
    match style.trim().to_ascii_lowercase().as_str() {
        "proactive" => Some("Proactive"),
        "concise" => Some("Concise"),
        "explanatory" => Some("Explanatory"),
        "learning" => Some("Learning"),
        _ => None,
    }
}

/// A hand-edited or damaged value falls back to the default rather than
/// stopping agents at a pace nobody chose.
fn idle_stop_minutes<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let minutes = serde_json::Value::deserialize(deserializer)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(minutes.filter(|value| IDLE_STOP_MINUTES.contains(value)).unwrap_or(DEFAULT_IDLE_STOP_MINUTES))
}

fn claude_output_style<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let value = raw.as_str().map(str::trim).unwrap_or(DEFAULT_CLAUDE_OUTPUT_STYLE);
    Ok(if CLAUDE_OUTPUT_STYLES.contains(&value) { value } else { DEFAULT_CLAUDE_OUTPUT_STYLE }.to_string())
}

fn codex_personality<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<String, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let value = raw.as_str().map(str::trim).unwrap_or(DEFAULT_CODEX_PERSONALITY);
    Ok(if CODEX_PERSONALITIES.contains(&value) { value } else { DEFAULT_CODEX_PERSONALITY }.to_string())
}

impl Default for AgentSettings {
    fn default() -> Self {
        Self {
            idle_stop_minutes: DEFAULT_IDLE_STOP_MINUTES,
            read_only_commands: true,
            keep_awake: true,
            claude_output_style: DEFAULT_CLAUDE_OUTPUT_STYLE.to_string(),
            codex_personality: DEFAULT_CODEX_PERSONALITY.to_string(),
            executables: Default::default(),
            custom: Vec::new(),
            failover: AgentFailoverSettings::default(),
        }
    }
}

impl AgentSettings {
    /// How long an agent may sit idle, or `None` when it may for ever.
    pub fn idle_limit(&self) -> Option<std::time::Duration> {
        (self.idle_stop_minutes > 0).then(|| std::time::Duration::from_secs(u64::from(self.idle_stop_minutes) * 60))
    }
}

/// Conversations nobody has written in for a while are archived (#718): out
/// of the sidebar's list, under its Show archived, and back at their next
/// message.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ConversationSettings {
    /// Days a conversation may go without a message before it is archived;
    /// 0 never archives one by itself.
    #[serde(deserialize_with = "archive_idle_days")]
    pub archive_idle_days: u32,
}

/// The idle limits the settings control offers; 0 is "never".
pub const ARCHIVE_IDLE_DAYS: [u32; 6] = [0, 1, 3, 7, 14, 30];
/// A week: on 2026-11-01, 57 of 89 sessions were finished, idle for 2 to 58
/// days (median 7), and nothing had taken any of them out of the list.
const DEFAULT_ARCHIVE_IDLE_DAYS: u32 = 7;

/// A hand-edited or damaged value falls back to the default rather than
/// archiving at a pace nobody chose.
fn archive_idle_days<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let days = serde_json::Value::deserialize(deserializer)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(days.filter(|value| ARCHIVE_IDLE_DAYS.contains(value)).unwrap_or(DEFAULT_ARCHIVE_IDLE_DAYS))
}

impl Default for ConversationSettings {
    fn default() -> Self {
        Self { archive_idle_days: DEFAULT_ARCHIVE_IDLE_DAYS }
    }
}

impl ConversationSettings {
    /// How long a conversation may go without a message, or `None` when it
    /// is never archived for that.
    pub fn archive_after(&self) -> Option<chrono::Duration> {
        (self.archive_idle_days > 0).then(|| chrono::Duration::days(i64::from(self.archive_idle_days)))
    }
}

fn default_agent_tools_mcp() -> bool {
    true
}

fn default_computer_use_own_app() -> bool {
    true
}

fn default_true() -> bool {
    true
}

fn default_bots() -> bool {
    crate::bots::SUPPORTED
}

/// Orchestration runs are temporarily hidden and forced off for all users
/// (including existing settings files that previously saved `true`) until
/// the UX is redesigned. Still validates that the JSON value is a boolean.
fn deserialize_disabled_bool<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<bool, D::Error> {
    let _ = bool::deserialize(deserializer)?;
    Ok(false)
}

/// Features that are experimental. Most start off; `agent_tools_mcp` defaults on
/// so new Claude Code and Codex tabs get TerminalX's built-in MCP tools (PRO-229).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExperimentalSettings {
    /// New Codex conversations a person starts go through Codex's app server
    /// (#644) where it can serve them (`session_ops::select_non_pty_structured_or_native_codex`).
    pub native_codex: bool,
    /// The session header shows the session's estimated cost, with its
    /// tokens by model in a popover (PRO-273). The totals are recorded and
    /// `terminalx sessions usage` answers either way. On unless turned off:
    /// files from when it was off for everybody say `sessionCost: false`
    /// without anybody having chosen it, so the choice has a name of its own.
    #[serde(rename = "showSessionCost")]
    pub session_cost: bool,
    /// Show orchestration runs in the app (PRO-274): a session's Run view,
    /// with the plan to approve, and Settings → Runs. Temporarily
    /// forced off for all users (including existing settings files that saved
    /// `true`) and hidden from Settings → Experimental until UX is redesigned.
    /// The `terminalx runs` commands work either way.
    #[serde(default, deserialize_with = "deserialize_disabled_bool")]
    pub orchestrator_runs: bool,
    /// Local VM tasks and chosen computers (PRO-114): Settings → Local VMs,
    /// a tab's computer choice and its Local VM task cards. Off, every agent
    /// gets the Local VM's tools while it runs, as before, and a choice kept
    /// from while it was on is not read. `terminalx vm` works either way.
    pub local_vm_tasks: bool,
    /// Agents the person adds in Settings → Agents that speak ACP, each run
    /// from a program they choose and approve. Off, none is offered and a tab
    /// on one does not start.
    pub custom_agents: bool,
    /// Jira Cloud as a read-only issue tracker beside GitHub and Linear: the
    /// Issues page lists a Jira project's issues and a session can start from
    /// one. Off, Jira is not offered and its issues are not read.
    pub jira: bool,
    /// GitLab merge requests in the side panel for a project whose remote is
    /// on GitLab. Off, such a project offers local merges only, as before.
    pub gitlab: bool,
    /// Bots (PRO-459): AI employees with standing roles. Defaults on for Unix
    /// (macOS/Linux); off on Windows where bot access cannot be isolated yet.
    /// Off, the app shows nothing of them, its bot commands refuse, and
    /// `terminalx bots` says the feature is off.
    #[serde(default = "default_bots")]
    pub bots: bool,
    /// Matrix working indicator (PRO-172): animated status grid for working
    /// sessions in the sidebar and Overview, still under reduced motion.
    pub matrix_working_indicator: bool,
    /// Expose TerminalX's built-in tools over MCP (`raccoon mcp`)
    /// to new Claude Code and Codex tabs (PRO-229). Enabled by default.
    #[serde(default = "default_agent_tools_mcp")]
    pub agent_tools_mcp: bool,
    /// Add four tools to the built-in MCP server that start, prompt, rename and
    /// archive sessions (`mcp_server::SESSION_TOOLS`), for new tabs. Off by
    /// default; the agent's permission mode still decides whether they run.
    pub agent_session_tools_mcp: bool,
    /// Graphite stacks (PRO-259): detect `gt` stacks in the active local workspace
    /// and run `gt stack sync`. Cloud workspaces are unaffected. When off, TerminalX
    /// never runs `gt`.
    pub graphite_stacks: bool,
    /// Chat↔Terminal (`--resume`) handoff view toggle (PRO-606): default OFF
    /// in Phase 1 so Chat runs over structured stdio without exposing agent PTY
    /// handoff controls. Normal workspace shell terminals remain unaffected.
    #[serde(alias = "chatTerminalHandoff")]
    pub experimental_chat_terminal_handoff: bool,
    /// Allow Computer Use to observe and operate TerminalX's own windows.
    /// Enabled by default; turning it off restores own-app protection.
    #[serde(default = "default_computer_use_own_app")]
    pub computer_use_own_app: bool,
    /// Legacy PTY-first agent mode (PRO-606): default OFF in Phase 1. When off,
    /// new Claude/Codex/ACP Chat sessions route through structured stdio.
    #[serde(alias = "legacyPtyAgent")]
    pub experimental_legacy_pty_agent: bool,
    /// Fetch and branch new worktrees from the latest remote default branch
    /// (such as `origin/main`) to reduce merge conflicts. Enabled by default;
    /// falls back to the local branch when offline or when no remote exists.
    #[serde(default = "default_true")]
    pub worktree_from_remote_main: bool,
    /// Show Claude and GPT usage limits reported by Antigravity in the status
    /// bar, usage popover, and Antigravity settings. Off by default; Gemini
    /// limits stay visible.
    pub antigravity_claude_gpt_limits: bool,
    /// Enable the Portfolio Control Room, compact workstream sidebar,
    /// structured workstream reports, and live quota pace engine. Off by default.
    pub portfolio: bool,
}

impl Default for ExperimentalSettings {
    fn default() -> Self {
        Self {
            native_codex: false,
            session_cost: true,
            orchestrator_runs: false,
            local_vm_tasks: false,
            custom_agents: false,
            // Jira is enabled by default for full read/write ticket support.
            jira: true,
            gitlab: false,
            bots: default_bots(),
            matrix_working_indicator: false,
            agent_tools_mcp: true,
            agent_session_tools_mcp: false,
            graphite_stacks: false,
            experimental_chat_terminal_handoff: false,
            computer_use_own_app: true,
            experimental_legacy_pty_agent: false,
            worktree_from_remote_main: true,
            antigravity_claude_gpt_limits: false,
            portfolio: false,
        }
    }
}

/// Local VM tasks run their guests on a Mac with Apple silicon, or on 64-bit
/// Linux (x86_64 or arm64): the platforms `local_vm::guest` installs for.
pub(crate) const LOCAL_VM_TASKS_SUPPORTED: bool = cfg!(any(all(target_os = "macos", target_arch = "aarch64"), all(target_os = "linux", any(target_arch = "aarch64", target_arch = "x86_64"))));
/// Why Local VM tasks are off where they cannot run.
pub(crate) const LOCAL_VM_TASKS_UNSUPPORTED: &str = "Local VM tasks need a Mac with Apple silicon, or Linux.";

impl ExperimentalSettings {
    /// A switch saved on where its feature cannot run (a settings file copied
    /// from a Mac) reads as off, so nothing offers what would only fail. The
    /// desktop and the local runtime both read and publish switches this way.
    pub(crate) fn supported_only(mut self) -> Self {
        // Orchestration runs are temporarily hidden and forced off for all users.
        self.orchestrator_runs = false;
        if !LOCAL_VM_TASKS_SUPPORTED {
            self.local_vm_tasks = false;
        }
        if !crate::bots::SUPPORTED {
            self.bots = false;
        }
        self
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum QuitBehavior {
    StopAll,
    // An unknown future value must never become permission to stop work.
    #[default]
    #[serde(other)]
    KeepRunning,
}

/// Who sees which issues this person's sessions are working on. Their own
/// other machines always do, once signed in on both.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkStatusSettings {
    /// Teammates in an organization that connected the repository see it too.
    pub share_with_team: bool,
}

impl Default for WorkStatusSettings {
    fn default() -> Self {
        Self { share_with_team: true }
    }
}

/// Whether a workspace is removed by itself once its pull request has merged
/// (`merged_cleanup.rs`). Off unless the reader turns it on.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MergedCleanupSettings {
    /// The default for every project.
    pub enabled: bool,
    /// One project's own answer, by its key: the path of a project on this
    /// computer, or a cloud workspace's `cloud:<organization>:<workspace>`.
    /// A project without one follows the default.
    pub projects: std::collections::BTreeMap<String, bool>,
    /// Delete the conversations of the sessions in the workspace too. Off:
    /// they are kept and filed under the project.
    pub delete_conversations: bool,
    /// Minutes between the merge being seen (or the last thing done in the
    /// workspace, if later) and the removal.
    #[serde(deserialize_with = "grace_minutes")]
    pub grace_minutes: u32,
    /// Also remove clean, inactive managed worktrees with no pull request
    /// whose HEAD is already an ancestor of the remote default branch.
    pub clean_stale_no_pr: bool,
    /// Hours an unarchived no-PR zero-diff worktree must sit idle before
    /// automatic removal.
    #[serde(deserialize_with = "stale_grace_hours")]
    pub stale_grace_hours: u32,
}

/// The grace periods the settings control offers.
pub const GRACE_MINUTES: [u32; 4] = [5, 10, 30, 60];
const DEFAULT_GRACE_MINUTES: u32 = 10;
/// The idle windows offered for no-PR zero-diff worktrees, in hours.
pub const STALE_GRACE_HOURS: [u32; 5] = [1, 6, 24, 72, 168];
const DEFAULT_STALE_GRACE_HOURS: u32 = 24;

/// A hand-edited or damaged value falls back to the default rather than
/// removing a workspace sooner than anyone chose.
fn grace_minutes<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let minutes = serde_json::Value::deserialize(deserializer)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(minutes.filter(|value| GRACE_MINUTES.contains(value)).unwrap_or(DEFAULT_GRACE_MINUTES))
}

fn stale_grace_hours<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let hours = serde_json::Value::deserialize(deserializer)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(hours.filter(|value| STALE_GRACE_HOURS.contains(value)).unwrap_or(DEFAULT_STALE_GRACE_HOURS))
}

impl Default for MergedCleanupSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            projects: Default::default(),
            delete_conversations: false,
            grace_minutes: DEFAULT_GRACE_MINUTES,
            clean_stale_no_pr: true,
            stale_grace_hours: DEFAULT_STALE_GRACE_HOURS,
        }
    }
}

impl MergedCleanupSettings {
    /// Whether it is on for the project with this key.
    pub fn enabled_for(&self, key: &str) -> bool {
        self.projects.get(key).copied().unwrap_or(self.enabled)
    }
}

/// The longest an idle quick chat may be set to be kept, short of for ever.
pub const MAX_RETENTION_DAYS: u32 = 3650;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct FloatingSettings {
    /// The system-wide shortcut that shows and hides the window, written as
    /// the app writes bindings (`alt+shift+space`). `None` is turned off.
    pub shortcut: Option<String>,
    /// The window stays above other apps' windows.
    pub always_on_top: bool,
    /// How many days a quick chat nobody touches is kept before it and its
    /// scratch directory are deleted; 0 keeps them until deleted by hand.
    pub retention_days: u32,
}

impl Default for FloatingSettings {
    fn default() -> Self {
        Self { shortcut: Some("alt+shift+space".into()), always_on_top: true, retention_days: 30 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct IslandSettings {
    /// The system-wide shortcut that opens and closes the island on macOS,
    /// written as the app writes bindings (`alt+shift+i`). `None` is turned off.
    pub shortcut: Option<String>,
}

impl Default for IslandSettings {
    fn default() -> Self {
        Self { shortcut: Some("alt+shift+i".into()) }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StatusPercent {
    Used,
    Remaining,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum StatusUsageMode {
    Detailed,
    Compact,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct StatusBarSettings {
    pub visible: bool,
    pub usage: bool,
    pub resources: bool,
    pub percent: StatusPercent,
    pub usage_mode: StatusUsageMode,
    /// Minutes between automatic provider usage refreshes; 0 turns the timer
    /// off and leaves focus, manual and reset-boundary refreshes in place.
    #[serde(deserialize_with = "usage_refresh_minutes")]
    pub usage_refresh_minutes: u32,
}

/// The intervals the settings control offers; 0 is "off".
pub const USAGE_REFRESH_MINUTES: [u32; 5] = [0, 1, 2, 5, 15];
const DEFAULT_USAGE_REFRESH_MINUTES: u32 = 1;

/// A hand-edited or damaged value falls back to the default rather than
/// polling a provider at a cadence nobody chose.
fn usage_refresh_minutes<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<u32, D::Error> {
    let minutes = serde_json::Value::deserialize(deserializer)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(minutes.filter(|value| USAGE_REFRESH_MINUTES.contains(value)).unwrap_or(DEFAULT_USAGE_REFRESH_MINUTES))
}

impl StatusBarSettings {
    /// The automatic refresh cadence, or `None` when the timer is off or
    /// nothing shows usage; returning to the app must not fetch at that
    /// cadence for an indicator that is hidden.
    pub fn usage_refresh_ms(&self) -> Option<i64> {
        (self.visible && self.usage && self.usage_refresh_minutes > 0).then(|| i64::from(self.usage_refresh_minutes) * 60_000)
    }
}

impl Default for StatusBarSettings {
    fn default() -> Self {
        Self {
            visible: true,
            usage: true,
            resources: true,
            percent: StatusPercent::Used,
            usage_mode: StatusUsageMode::Detailed,
            usage_refresh_minutes: DEFAULT_USAGE_REFRESH_MINUTES,
        }
    }
}

/// Default choice in the workspace removal dialog (PRO-202).
pub const REMOVE_WORKSPACE_BEHAVIORS: [&str; 3] = ["ask", "keep", "delete"];
pub const DEFAULT_REMOVE_WORKSPACE_BEHAVIOR: &str = "ask";

impl Default for Settings {
    fn default() -> Self {
        Self {
            preferences: Default::default(),
            preferences_migrated: false,
            loaded_configuration: None,
            worktree_dir: ".raccoon/worktrees".into(),
            branch_prefix: "raccoon/".into(),
            remove_workspace_behavior: DEFAULT_REMOVE_WORKSPACE_BEHAVIOR.into(),
            extra_bin_dirs: Vec::new(),
            notifications: true,
            mobile_push: MobilePushSettings::default(),
            quit_behavior: None,
            linear_api_key: None,
            linear_viewer: None,
            transcription_model: "apple".into(),
            transcription_input_device: None,
            transcription_mute: false,
            status_bar: StatusBarSettings::default(),
            floating: FloatingSettings::default(),
            island: IslandSettings::default(),
            merged_cleanup: MergedCleanupSettings::default(),
            work_status: WorkStatusSettings::default(),
            machine_name: None,
            agents: AgentSettings::default(),
            conversations: ConversationSettings::default(),
            experimental: ExperimentalSettings::default(),
            diagnostics: DiagnosticsSettings::default(),
            orchestrator: OrchestratorSettings::default(),
            pairing: PairingSettings::default(),
            machines: MachinesSettings::default(),
            port_forwarding: PortForwardingSettings::default(),
            terminal: TerminalSettings::default(),
            mcp_gateway: McpGatewaySettings::default(),
            external_mcp: ExternalMcpSettings::default(),
            security_profiles: crate::os_sandbox::SecurityProfilesSettings::default(),
            dual_model_loadouts: crate::structured_chat::sidekick::DualModelLoadoutSettings::default(),
            portfolio: PortfolioSettings::default(),
        }
    }
}

pub(super) fn file_path() -> Result<PathBuf> {
    Ok(super::root()?.join("settings.json"))
}

/// How many times this process wrote the settings (PRO-468: cached readings).
pub(crate) fn writes() -> u64 {
    file::WRITES.load(std::sync::atomic::Ordering::Acquire)
}

impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Settings")
            .field("preferences", &self.preferences)
            .field("preferences_migrated", &self.preferences_migrated)
            .field("loaded_configuration", &self.loaded_configuration)
            .field("worktree_dir", &self.worktree_dir)
            .field("branch_prefix", &self.branch_prefix)
            .field("remove_workspace_behavior", &self.remove_workspace_behavior)
            .field("extra_bin_dirs", &self.extra_bin_dirs)
            .field("notifications", &self.notifications)
            .field("mobile_push", &self.mobile_push)
            .field("quit_behavior", &self.quit_behavior)
            .field("linear_api_key", &self.linear_api_key.as_ref().map(|_| "[REDACTED]"))
            .field("linear_viewer", &self.linear_viewer)
            .field("transcription_model", &self.transcription_model)
            .field("transcription_input_device", &self.transcription_input_device)
            .field("transcription_mute", &self.transcription_mute)
            .field("status_bar", &self.status_bar)
            .field("floating", &self.floating)
            .field("island", &self.island)
            .field("merged_cleanup", &self.merged_cleanup)
            .field("work_status", &self.work_status)
            .field("machine_name", &self.machine_name)
            .field("agents", &self.agents)
            .field("conversations", &self.conversations)
            .field("experimental", &self.experimental)
            .field("diagnostics", &self.diagnostics)
            .field("orchestrator", &self.orchestrator)
            .field("pairing", &self.pairing)
            .field("machines", &self.machines)
            .field("port_forwarding", &self.port_forwarding)
            .field("terminal", &self.terminal)
            .field("mcp_gateway", &self.mcp_gateway)
            .field("external_mcp", &self.external_mcp)
            .field("security_profiles", &self.security_profiles)
            .field("dual_model_loadouts", &self.dual_model_loadouts)
            .field("portfolio", &self.portfolio)
            .finish()
    }
}

const LINEAR_SECRET_SERVICE: &str = "com.terminalx.next.integrations";
const LINEAR_SECRET_ACCOUNT: &str = "linear-api-key";

#[cfg(any(test, target_os = "macos", windows, all(target_os = "linux", feature = "desktop")))]
fn load_linear_key_with_secrets(
    settings: &mut Settings,
    secrets: &dyn crate::keychain::SecretStore,
    persist_scrubbed: impl FnOnce(&Settings) -> Result<()>,
) {
    if let Some(legacy) = settings.linear_api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        if secrets.set(LINEAR_SECRET_SERVICE, LINEAR_SECRET_ACCOUNT, legacy.as_bytes()).is_ok() {
            let mut scrubbed = settings.clone();
            scrubbed.linear_api_key = None;
            let _ = persist_scrubbed(&scrubbed);
        }
        return;
    }
    if let Ok(Some(bytes)) = secrets.get(LINEAR_SECRET_SERVICE, LINEAR_SECRET_ACCOUNT) {
        if let Ok(key) = String::from_utf8(bytes) {
            if !key.trim().is_empty() {
                settings.linear_api_key = Some(key);
            }
        }
    }
}

#[cfg(any(test, target_os = "macos", windows, all(target_os = "linux", feature = "desktop")))]
fn save_linear_key_with_secrets(
    settings: &Settings,
    secrets: &dyn crate::keychain::SecretStore,
    persist: impl FnOnce(&Settings) -> Result<()>,
) -> Result<()> {
    match settings.linear_api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        Some(key) => {
            secrets.set(LINEAR_SECRET_SERVICE, LINEAR_SECRET_ACCOUNT, key.as_bytes())?;
            let mut scrubbed = settings.clone();
            scrubbed.linear_api_key = None;
            persist(&scrubbed)
        }
        None => {
            let _ = secrets.delete(LINEAR_SECRET_SERVICE, LINEAR_SECRET_ACCOUNT);
            persist(settings)
        }
    }
}

#[cfg(all(not(test), any(target_os = "macos", windows, all(target_os = "linux", feature = "desktop"))))]
static LINEAR_KEY_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<Option<String>>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

/// Zero-clone access to the current settings file (without triggering OS Keychain IPC).
/// Prefer this on hot paths that only read non-secret fields (e.g. terminal scrollback limits).
pub fn load_arc() -> std::sync::Arc<Settings> {
    file::load_arc()
}

/// Zero-clone access to `<root>/settings.json`, scoped to an explicit data directory.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub(crate) fn load_arc_in(root: &std::path::Path) -> std::sync::Arc<Settings> {
    file::load_arc_in(root)
}

/// Fresh side-effect-free disk-backed check of `experimental.portfolio` under `settings.lock`.
pub(crate) fn portfolio_enabled_fresh() -> Result<bool> {
    file::portfolio_enabled_fresh()
}

/// Fresh side-effect-free disk-backed read of `portfolio.agentSidebarControl` under `settings.lock`.
pub(crate) fn agent_sidebar_control_fresh() -> Result<String> {
    file::agent_sidebar_control_fresh()
}

/// Fresh side-effect-free disk-backed read of `preferences.allowSessionsToMergePrs`
/// under `settings.lock`, failing closed (`false`) if settings.json cannot be verified.
pub(crate) fn allow_sessions_to_merge_prs_fresh() -> bool {
    file::allow_sessions_to_merge_prs_fresh()
}

pub fn load() -> Settings {
    let mut settings = file::load();
    settings.experimental.orchestrator_runs = false;
    if file::has_enabled_orchestrator_runs() {
        let _ = file::save(&settings);
    }
    #[cfg(all(not(test), any(target_os = "macos", windows, all(target_os = "linux", feature = "desktop"))))]
    {
        if settings.linear_api_key.is_some() {
            // Migrate a plaintext key on disk into the OS Keychain and refresh cache.
            load_linear_key_with_secrets(&mut settings, &crate::keychain::Keychain, file::save);
            *LINEAR_KEY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(settings.linear_api_key.clone());
        } else {
            let cached = LINEAR_KEY_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clone();
            match cached {
                Some(key) => settings.linear_api_key = key,
                None => {
                    load_linear_key_with_secrets(&mut settings, &crate::keychain::Keychain, file::save);
                    *LINEAR_KEY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(settings.linear_api_key.clone());
                }
            }
        }
    }
    settings.loaded_configuration = Some((
        settings.branch_prefix.clone(),
        settings.worktree_dir.clone(),
        settings.remove_workspace_behavior.clone(),
    ));
    settings
}

pub fn save(s: &Settings) -> Result<()> {
    #[cfg(all(not(test), any(target_os = "macos", windows, all(target_os = "linux", feature = "desktop"))))]
    {
        let res = save_linear_key_with_secrets(s, &crate::keychain::Keychain, file::save);
        if res.is_ok() {
            let normalized = s.linear_api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()).map(str::to_string);
            *LINEAR_KEY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = Some(normalized);
        } else {
            *LINEAR_KEY_CACHE.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        res
    }
    #[cfg(not(all(not(test), any(target_os = "macos", windows, all(target_os = "linux", feature = "desktop")))))]
    file::save(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quit_keeps_work_by_default_and_only_an_explicit_choice_stops_it() {
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert_eq!(legacy.quit_behavior, None, "first quit must still offer the choice");
        assert_eq!(legacy.quit_behavior.unwrap_or_default(), QuitBehavior::KeepRunning);
        assert!(!legacy.notifications);
        for (wire, expected) in [("keepRunning", QuitBehavior::KeepRunning), ("stopAll", QuitBehavior::StopAll)] {
            let chosen: Settings = serde_json::from_value(serde_json::json!({"quitBehavior":wire})).unwrap();
            assert_eq!(chosen.quit_behavior, Some(expected));
            let saved = serde_json::to_value(&chosen).unwrap();
            assert_eq!(saved["quitBehavior"], wire);
            assert_eq!(serde_json::from_value::<Settings>(saved).unwrap().quit_behavior, Some(expected));
        }
        let future: Settings = serde_json::from_str(r#"{"quitBehavior":"new-policy"}"#).unwrap();
        assert_eq!(future.quit_behavior, Some(QuitBehavior::KeepRunning));
    }

    #[test]
    fn the_lead_may_take_blocked_pieces_over_unless_a_person_turned_it_off() {
        // A file from before the switch lets the lead.
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(legacy.orchestrator.lead_takes_over && legacy.orchestrator.for_project("/repo").lead_takes_over);
        // Off is a person's `false`, for the whole app; anything else in the file is on.
        let off: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {"leadTakesOver": false}})).unwrap();
        assert!(!off.orchestrator.for_project("/repo").lead_takes_over);
        assert_eq!(serde_json::to_value(&off.orchestrator).unwrap()["leadTakesOver"], serde_json::json!(false));
        for odd in [serde_json::json!(null), serde_json::json!("no"), serde_json::json!(0)] {
            let read: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {"leadTakesOver": odd}})).unwrap();
            assert!(read.orchestrator.lead_takes_over, "{odd}");
        }
    }

    #[test]
    fn experimental_features_stay_off_until_turned_on() {
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(!legacy.experimental.native_codex);
        let on: Settings = serde_json::from_value(serde_json::json!({"experimental":{"nativeCodex":true}})).unwrap();
        assert!(on.experimental.native_codex);
        assert_eq!(serde_json::to_value(&on).unwrap()["experimental"], serde_json::json!({"nativeCodex":true,"showSessionCost":true,"orchestratorRuns":false,"localVmTasks":false,"customAgents":false,"jira":true,"gitlab":false,"bots":crate::bots::SUPPORTED,"matrixWorkingIndicator":false,"agentToolsMcp":true,"agentSessionToolsMcp":false,"graphiteStacks":false,"experimentalChatTerminalHandoff":false,"computerUseOwnApp":true,"experimentalLegacyPtyAgent":false,"worktreeFromRemoteMain":true,"antigravityClaudeGptLimits":false,"portfolio":false}));
        assert!(!legacy.experimental.portfolio, "portfolio starts off by default");
        let portfolio_on: Settings = serde_json::from_value(serde_json::json!({"experimental":{"portfolio":true}})).unwrap();
        assert!(portfolio_on.experimental.portfolio && !portfolio_on.experimental.native_codex);
        assert!(legacy.experimental.computer_use_own_app, "computerUseOwnApp defaults on");
        let own_app_off: Settings = serde_json::from_value(serde_json::json!({"experimental":{"computerUseOwnApp":false}})).unwrap();
        assert!(!own_app_off.experimental.computer_use_own_app);
        assert!(ExperimentalSettings::default().worktree_from_remote_main, "worktreeFromRemoteMain defaults on");
        assert!(legacy.experimental.worktree_from_remote_main, "missing worktreeFromRemoteMain deserializes as true");
        let worktree_remote_off: Settings = serde_json::from_value(serde_json::json!({"experimental":{"worktreeFromRemoteMain":false}})).unwrap();
        assert!(!worktree_remote_off.experimental.worktree_from_remote_main);
        assert!(!legacy.experimental.graphite_stacks);
        let stacks_on: Settings = serde_json::from_value(serde_json::json!({"experimental":{"graphiteStacks":true}})).unwrap();
        assert!(stacks_on.experimental.graphite_stacks && !stacks_on.experimental.native_codex);
        assert!(legacy.experimental.agent_tools_mcp);
        let mcp_off: Settings = serde_json::from_value(serde_json::json!({"experimental":{"agentToolsMcp":false}})).unwrap();
        assert!(!mcp_off.experimental.agent_tools_mcp);
        assert!(!legacy.experimental.agent_session_tools_mcp, "the session tools start off");
        let session_tools: Settings = serde_json::from_value(serde_json::json!({"experimental":{"agentSessionToolsMcp":true}})).unwrap();
        assert!(session_tools.experimental.agent_session_tools_mcp && session_tools.experimental.agent_tools_mcp);
        assert!(!legacy.experimental.matrix_working_indicator);
        let matrix: Settings = serde_json::from_value(serde_json::json!({"experimental":{"matrixWorkingIndicator":true}})).unwrap();
        assert!(matrix.experimental.matrix_working_indicator && !matrix.experimental.native_codex);
        assert_eq!(legacy.experimental.bots, crate::bots::SUPPORTED, "bots defaults on where supported");
        let bots_off: Settings = serde_json::from_value(serde_json::json!({"experimental":{"bots":false}})).unwrap();
        assert!(!bots_off.experimental.bots);
        let bots: Settings = serde_json::from_value(serde_json::json!({"experimental":{"bots":true}})).unwrap();
        assert!(bots.experimental.bots && !bots.experimental.orchestrator_runs && !bots.experimental.native_codex);
        assert!(legacy.experimental.session_cost, "the cost of a session shows unless turned off");
        // Written down for everybody while it was off by default: nobody's choice.
        let before: Settings = serde_json::from_value(serde_json::json!({"experimental":{"sessionCost":false,"opencode":true,"cursor":false}})).unwrap();
        assert!(before.experimental.session_cost && !before.experimental.native_codex);
        let off: Settings = serde_json::from_value(serde_json::json!({"experimental":{"showSessionCost":false}})).unwrap();
        assert!(!off.experimental.session_cost);
        assert_eq!(serde_json::to_value(&off).unwrap()["experimental"]["showSessionCost"], serde_json::json!(false));
        assert!(!legacy.experimental.orchestrator_runs);
        let runs: Settings = serde_json::from_value(serde_json::json!({"experimental":{"orchestratorRuns":true}})).unwrap();
        assert!(!runs.experimental.orchestrator_runs && !runs.experimental.native_codex, "orchestratorRuns is forced off even when previously saved true");
        let mut forced = runs.experimental.clone();
        forced.orchestrator_runs = true;
        assert!(!forced.supported_only().orchestrator_runs, "supported_only also forces orchestratorRuns off");
        assert!(!legacy.experimental.local_vm_tasks);
        let vms: Settings = serde_json::from_value(serde_json::json!({"experimental":{"localVmTasks":true}})).unwrap();
        assert!(vms.experimental.local_vm_tasks && !vms.experimental.orchestrator_runs);
        // Machines left Experimental (PRO-360): a settings file that still has the switch reads, and drops it on save.
        let machines: Settings = serde_json::from_value(serde_json::json!({"experimental":{"machines":true,"localVmTasks":true}})).unwrap();
        assert!(machines.experimental.local_vm_tasks);
        assert!(serde_json::to_value(&machines).unwrap()["experimental"].get("machines").is_none());
    }

    #[test]
    fn a_run_decides_its_routine_stops_by_itself_unless_a_person_turned_a_switch_off() {
        // A file from before #1004 has every switch on.
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert_eq!(legacy.orchestrator.for_project("/repo").auto, AutoDecide::default());
        assert!(AutoDecide::default().reask_verifier && AutoDecide::default().accept_base_failures && AutoDecide::default().lead_when_ladder_ends && AutoDecide::default().resume_after_reset);
        // Off is a person's `false`, for the whole app; anything else in the file is on.
        let set: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {"reaskVerifier": false, "acceptBaseFailures": "no", "leadWhenLadderEnds": null, "resumeAfterReset": false}})).unwrap();
        let auto = set.orchestrator.for_project("/repo").auto;
        assert_eq!(auto, AutoDecide { reask_verifier: false, accept_base_failures: true, lead_when_ladder_ends: true, resume_after_reset: false });
        let written = serde_json::to_value(&set.orchestrator).unwrap();
        assert_eq!((written["reaskVerifier"].clone(), written["resumeAfterReset"].clone(), written["acceptBaseFailures"].clone()), (serde_json::json!(false), serde_json::json!(false), serde_json::json!(true)));
    }

    #[test]
    fn a_run_takes_four_workers_eight_in_the_app_and_its_budget_unless_a_project_says_otherwise() {
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        let limits = legacy.orchestrator.for_project("/repo");
        assert_eq!((limits.workers_per_run, limits.workers_at_once, limits.stall_minutes), (4, 8, 10));
        assert_eq!((limits.budget_dollars, limits.budget_points, limits.window_ceiling), (Cap::At(15.0), Cap::At(25.0), Cap::At(85.0)));

        // A project answers for its budget; the worker limits and the stall time are the app's.
        let set: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "workersPerRun": 2, "workersAtOnce": 5, "budgetPoints": 30, "windowCeiling": 90.5, "stallMinutes": 20,
            "projects": {"/repo": {"budgetDollars": 4.5, "windowCeiling": 70}},
        }})).unwrap();
        let repo = set.orchestrator.for_project("/repo");
        assert_eq!((repo.workers_per_run, repo.workers_at_once, repo.stall_minutes), (2, 5, 20));
        assert_eq!((repo.budget_dollars, repo.budget_points, repo.window_ceiling), (Cap::At(4.5), Cap::At(30.0), Cap::At(70.0)));
        let other = set.orchestrator.for_project("/other");
        assert_eq!((other.budget_dollars, other.window_ceiling), (Cap::At(15.0), Cap::At(90.5)));
        let written = serde_json::to_value(&set).unwrap();
        assert_eq!(written["orchestrator"]["projects"]["/repo"], serde_json::json!({"budgetDollars": 4.5, "windowCeiling": 70.0}));

        // A value nobody could have meant is the default, never "no limit".
        let damaged: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "workersPerRun": 0, "workersAtOnce": 5000, "budgetDollars": -1, "budgetPoints": 150, "windowCeiling": "high", "stallMinutes": 0,
            "projects": {"/repo": {"budgetPoints": 0}},
        }})).unwrap();
        let limits = damaged.orchestrator.for_project("/repo");
        assert_eq!((limits.workers_per_run, limits.workers_at_once, limits.stall_minutes), (4, 8, 10));
        assert_eq!((limits.budget_dollars, limits.budget_points, limits.window_ceiling), (Cap::At(15.0), Cap::At(25.0), Cap::At(85.0)));
        assert!(damaged.orchestrator.projects["/repo"].is_empty());
    }

    #[test]
    fn a_piece_gets_three_tries_never_past_high_unless_the_app_or_a_project_says_otherwise() {
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        let limits = legacy.orchestrator.for_project("/repo");
        assert_eq!((limits.tries_per_piece, limits.effort_ceiling.as_str()), (3, "high"));

        let set: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "triesPerPiece": 5, "effortCeiling": "xhigh",
            "projects": {"/repo": {"triesPerPiece": 1}, "/other": {"effortCeiling": "medium"}},
        }})).unwrap();
        let repo = set.orchestrator.for_project("/repo");
        assert_eq!((repo.tries_per_piece, repo.effort_ceiling.as_str()), (1, "xhigh"), "a key the project leaves out follows the app");
        let other = set.orchestrator.for_project("/other");
        assert_eq!((other.tries_per_piece, other.effort_ceiling.as_str()), (5, "medium"));
        assert_eq!(set.orchestrator.for_project("/elsewhere").tries_per_piece, 5);
        let written = serde_json::to_value(&set).unwrap();
        assert_eq!((&written["orchestrator"]["triesPerPiece"], &written["orchestrator"]["effortCeiling"]), (&serde_json::json!(5), &serde_json::json!("xhigh")));
        assert_eq!(written["orchestrator"]["projects"]["/repo"], serde_json::json!({"triesPerPiece": 1}));
        assert_eq!(written["orchestrator"]["projects"]["/other"], serde_json::json!({"effortCeiling": "medium"}));
        assert_eq!(serde_json::from_value::<Settings>(written).unwrap().orchestrator, set.orchestrator);

        // Every bound and every level is taken; past them a value is the default, and a project's is no value.
        for tries in 1..=6 {
            let settings: OrchestratorSettings = serde_json::from_value(serde_json::json!({"triesPerPiece": tries})).unwrap();
            assert_eq!(settings.tries_per_piece, tries);
        }
        for effort in crate::orchestration::routing::EFFORTS {
            let settings: OrchestratorSettings = serde_json::from_value(serde_json::json!({"effortCeiling": effort})).unwrap();
            assert_eq!(settings.effort_ceiling, effort);
        }
        for (tries, effort) in [(serde_json::json!(0), serde_json::json!("none")), (serde_json::json!(7), serde_json::json!("High")), (serde_json::json!(2.5), serde_json::json!(3)), (serde_json::json!("3"), serde_json::Value::Null)] {
            let damaged: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
                "triesPerPiece": tries, "effortCeiling": effort,
                "projects": {"/repo": {"triesPerPiece": tries, "effortCeiling": effort}},
            }})).unwrap();
            let limits = damaged.orchestrator.for_project("/repo");
            assert_eq!((limits.tries_per_piece, limits.effort_ceiling.as_str()), (3, "high"), "{tries} and {effort}");
            assert!(damaged.orchestrator.projects["/repo"].is_empty());
        }
    }

    #[test]
    fn a_budget_or_the_window_level_may_be_no_limit_app_wide_or_for_one_project() {
        // A file written before PRO-335 loads, and is written back, as it was.
        let old = serde_json::json!({"budgetDollars": 15.0, "budgetPoints": 25.0, "windowCeiling": 85.0});
        let loaded: OrchestratorSettings = serde_json::from_value(old.clone()).unwrap();
        let written = serde_json::to_value(&loaded).unwrap();
        for key in ["budgetDollars", "budgetPoints", "windowCeiling"] {
            assert_eq!(written[key], old[key], "{key}");
        }

        let set: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "budgetDollars": "none", "windowCeiling": "None",
            "projects": {"/repo": {"budgetPoints": "none", "budgetDollars": 30}, "/nulls": {"budgetDollars": null}},
        }})).unwrap();
        let app = set.orchestrator.for_project("/other");
        assert_eq!((app.budget_dollars, app.budget_points, app.window_ceiling), (Cap::NoLimit, Cap::At(25.0), Cap::NoLimit));
        let repo = set.orchestrator.for_project("/repo");
        assert_eq!((repo.budget_dollars, repo.budget_points, repo.window_ceiling), (Cap::At(30.0), Cap::NoLimit, Cap::NoLimit));
        // A project's `null` is no value of its own: only "none" turns a budget off.
        assert_eq!(set.orchestrator.for_project("/nulls").budget_dollars, Cap::NoLimit);
        assert!(set.orchestrator.projects["/nulls"].is_empty());
        let written = serde_json::to_value(&set).unwrap();
        assert_eq!((written["orchestrator"]["budgetDollars"].clone(), written["orchestrator"]["windowCeiling"].clone()), (serde_json::json!("none"), serde_json::json!("none")));
        assert_eq!(written["orchestrator"]["projects"]["/repo"], serde_json::json!({"budgetDollars": 30.0, "budgetPoints": "none"}));

        // App-wide, `null` or any other word is damage: the default, never No limit.
        let damaged: OrchestratorSettings = serde_json::from_value(serde_json::json!({"budgetDollars": null, "budgetPoints": "unlimited"})).unwrap();
        assert_eq!((damaged.budget_dollars, damaged.budget_points), (Cap::At(15.0), Cap::At(25.0)));
    }

    #[test]
    fn a_run_asks_first_takes_eight_pieces_and_runs_workers_in_bypass_unless_a_project_says_otherwise() {
        // A settings file written before the settings existed.
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert_eq!(legacy.orchestrator, OrchestratorSettings::default());
        let limits = legacy.orchestrator.for_project("/repo");
        assert_eq!((limits.require_approval, limits.piece_limit, limits.worker_mode.as_str()), (true, 8, "bypassPermissions"));

        // A project answers for itself, one setting at a time; the rest follow the app.
        let set: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "pieceLimit": 12, "workerMode": "acceptEdits",
            "projects": {"/repo": {"requireApproval": false, "pieceLimit": 3}, "/other": {"workerMode": "manual"}},
        }})).unwrap();
        let repo = set.orchestrator.for_project("/repo");
        assert_eq!((repo.require_approval, repo.piece_limit, repo.worker_mode.as_str()), (false, 3, "acceptEdits"));
        let other = set.orchestrator.for_project("/other");
        assert_eq!((other.require_approval, other.piece_limit, other.worker_mode.as_str()), (true, 12, "manual"));
        let unnamed = set.orchestrator.for_project("/elsewhere");
        assert_eq!((unnamed.require_approval, unnamed.piece_limit, unnamed.worker_mode.as_str()), (true, 12, "acceptEdits"));
        let written = serde_json::to_value(&set).unwrap();
        assert_eq!(written["orchestrator"]["projects"]["/repo"], serde_json::json!({"requireApproval": false, "pieceLimit": 3}));
        assert_eq!(serde_json::from_value::<Settings>(written).unwrap().orchestrator, set.orchestrator);

        // A damaged value is the default, and a project's damaged value is no value.
        let damaged: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "pieceLimit": 0, "workerMode": "yolo", "projects": {"/repo": {"pieceLimit": 900, "workerMode": 7}},
        }})).unwrap();
        assert_eq!((damaged.orchestrator.piece_limit, damaged.orchestrator.worker_mode.as_str()), (8, "bypassPermissions"));
        assert!(damaged.orchestrator.projects["/repo"].is_empty());
    }

    #[test]
    fn the_routing_table_is_the_built_in_one_until_a_row_is_changed_for_the_app_or_a_project() {
        use crate::orchestration::routing::{Route, Tier};
        let route = |tier, effort: Option<&str>| Route { tier, effort: effort.map(str::to_owned) };
        // Nothing stored: the built-in table, and nothing written for it.
        let legacy: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert_eq!(legacy.orchestrator.for_project("/repo").routing, RoutingTable::default());
        assert!(serde_json::to_value(&legacy).unwrap()["orchestrator"].get("routing").is_none());

        let set: Settings = serde_json::from_value(serde_json::json!({"orchestrator": {
            "routing": {"code": {"claude": {"tier": "mid", "effort": "high"}}},
            "projects": {"/repo": {"routing": {"code": {"claude": {"tier": "top"}}, "search": {"codex": {"tier": "mid", "effort": "low"}}}}},
        }})).unwrap();
        let repo = set.orchestrator.for_project("/repo").routing;
        assert_eq!(repo.route("code", "claude"), Some(&route(Tier::Top, None)));
        assert_eq!(repo.route("search", "codex"), Some(&route(Tier::Mid, Some("low"))));
        assert_eq!(repo.route("code", "codex"), Some(&route(Tier::Large, Some("medium"))));
        // Another project follows the app's row, then the built-in ones.
        let other = set.orchestrator.for_project("/other").routing;
        assert_eq!(other.route("code", "claude"), Some(&route(Tier::Mid, Some("high"))));
        assert_eq!(other.route("search", "codex"), Some(&route(Tier::Small, None)));
        // Only the changed rows are written, and they read back the same.
        let written = serde_json::to_value(&set).unwrap();
        assert_eq!(written["orchestrator"]["routing"], serde_json::json!({"code": {"claude": {"tier": "mid", "effort": "high"}}}));
        assert_eq!(serde_json::from_value::<Settings>(written).unwrap().orchestrator, set.orchestrator);
        // A project with a routing row of its own is not "following the app in everything".
        assert!(!set.orchestrator.projects["/repo"].is_empty());
    }

    #[test]
    fn the_floating_window_defaults_on_and_a_shortcut_turned_off_stays_off() {
        let settings: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.floating, FloatingSettings::default());
        assert_eq!(settings.floating.shortcut.as_deref(), Some("alt+shift+space"));
        assert!(settings.floating.always_on_top);
        assert_eq!(settings.floating.retention_days, 30);

        // Turned off is written as null, and null is not "use the default".
        let off: Settings = serde_json::from_str(r#"{"floating":{"shortcut":null,"retentionDays":0}}"#).unwrap();
        assert_eq!(off.floating.shortcut, None);
        assert_eq!(off.floating.retention_days, 0);
        assert!(off.floating.always_on_top);
        let written = serde_json::to_value(&off).unwrap();
        assert!(written["floating"]["shortcut"].is_null());
        assert_eq!(serde_json::from_value::<Settings>(written).unwrap().floating, off.floating);
    }

    #[test]
    fn removing_merged_workspaces_is_off_until_turned_on_and_a_project_can_answer_for_itself() {
        // A settings file written before the setting existed.
        let older: Settings = serde_json::from_str(r#"{"notifications":true}"#).unwrap();
        assert_eq!(older.merged_cleanup, MergedCleanupSettings::default());
        assert!(!older.merged_cleanup.enabled && !older.merged_cleanup.delete_conversations);
        assert_eq!(older.merged_cleanup.grace_minutes, 10);
        assert!(older.merged_cleanup.clean_stale_no_pr);
        assert_eq!(older.merged_cleanup.stale_grace_hours, 24);
        assert!(!older.merged_cleanup.enabled_for("/repos/app"));

        let chosen: Settings = serde_json::from_str(r#"{"mergedCleanup":{"enabled":true,"projects":{"/repos/kept":false},"graceMinutes":30}}"#).unwrap();
        assert!(chosen.merged_cleanup.enabled_for("/repos/app"));
        assert!(!chosen.merged_cleanup.enabled_for("/repos/kept"));
        assert_eq!(chosen.merged_cleanup.grace_minutes, 30);
        let written = serde_json::to_value(&chosen).unwrap();
        assert_eq!(serde_json::from_value::<Settings>(written).unwrap().merged_cleanup, chosen.merged_cleanup);

        // On for one project only, with the default left off.
        let one: Settings = serde_json::from_str(r#"{"mergedCleanup":{"projects":{"/repos/app":true}}}"#).unwrap();
        assert!(one.merged_cleanup.enabled_for("/repos/app") && !one.merged_cleanup.enabled_for("/repos/other"));

        for invalid in ["0", "1", "-10", "7.5", "\"10\"", "null", "99999999999"] {
            let damaged: Settings = serde_json::from_str(&format!(r#"{{"mergedCleanup":{{"graceMinutes":{invalid}}}}}"#)).unwrap();
            assert_eq!(damaged.merged_cleanup.grace_minutes, 10, "{invalid}");
        }
    }

    #[test]
    fn read_only_commands_default_on_and_an_explicit_opt_out_round_trips() {
        assert!(serde_json::from_str::<Settings>(r#"{"agents":{"idleStopMinutes":30}}"#).unwrap().agents.read_only_commands);
        let chosen: Settings = serde_json::from_str(r#"{"agents":{"readOnlyCommands":false}}"#).unwrap();
        assert!(!chosen.agents.read_only_commands);
        assert!(!serde_json::from_value::<Settings>(serde_json::to_value(chosen).unwrap()).unwrap().agents.read_only_commands);
    }

    #[test]
    fn idle_agents_stop_after_an_hour_unless_another_offered_limit_is_chosen() {
        let read = |raw: &str| serde_json::from_str::<Settings>(raw).unwrap().agents;
        // A settings file written before the limit existed.
        let older = read(r#"{"notifications":true}"#);
        assert_eq!(older.idle_stop_minutes, 60);
        assert_eq!(older.idle_limit(), Some(std::time::Duration::from_secs(3600)));

        for minutes in IDLE_STOP_MINUTES {
            let chosen = read(&format!(r#"{{"agents":{{"idleStopMinutes":{minutes}}}}}"#));
            assert_eq!(chosen.idle_stop_minutes, minutes);
            let written = serde_json::to_value(&Settings { agents: chosen.clone(), ..Settings::default() }).unwrap();
            assert_eq!(serde_json::from_value::<Settings>(written).unwrap().agents, chosen);
        }
        assert_eq!(read(r#"{"agents":{"idleStopMinutes":0}}"#).idle_limit(), None);
        assert_eq!(read(r#"{"agents":{"idleStopMinutes":240}}"#).idle_limit(), Some(std::time::Duration::from_secs(4 * 3600)));

        for invalid in ["1", "-30", "59.5", "\"60\"", "null", "99999999999"] {
            assert_eq!(read(&format!(r#"{{"agents":{{"idleStopMinutes":{invalid}}}}}"#)).idle_stop_minutes, 60, "{invalid}");
        }
    }

    #[test]
    fn idle_conversations_are_archived_after_a_week_unless_another_offered_limit_is_chosen() {
        let read = |raw: &str| serde_json::from_str::<Settings>(raw).unwrap().conversations;
        // A settings file written before the limit existed.
        let older = read(r#"{"notifications":true}"#);
        assert_eq!(older.archive_idle_days, 7);
        assert_eq!(older.archive_after(), Some(chrono::Duration::days(7)));

        for days in ARCHIVE_IDLE_DAYS {
            let chosen = read(&format!(r#"{{"conversations":{{"archiveIdleDays":{days}}}}}"#));
            assert_eq!(chosen.archive_idle_days, days);
            let written = serde_json::to_value(&Settings { conversations: chosen.clone(), ..Settings::default() }).unwrap();
            assert_eq!(serde_json::from_value::<Settings>(written).unwrap().conversations, chosen);
        }
        assert_eq!(read(r#"{"conversations":{"archiveIdleDays":0}}"#).archive_after(), None, "Never");
        assert_eq!(read(r#"{"conversations":{"archiveIdleDays":30}}"#).archive_after(), Some(chrono::Duration::days(30)));

        for invalid in ["2", "-7", "7.5", "\"7\"", "null", "99999999999"] {
            assert_eq!(read(&format!(r#"{{"conversations":{{"archiveIdleDays":{invalid}}}}}"#)).archive_idle_days, 7, "{invalid}");
        }
    }

    #[test]
    fn status_bar_defaults_on_and_used() {
        let settings: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(settings.status_bar, StatusBarSettings::default());
        assert!(settings.status_bar.visible);
        assert_eq!(settings.status_bar.percent, StatusPercent::Used);
    }

    #[test]
    fn usage_refresh_defaults_to_a_minute_and_keeps_only_offered_intervals() {
        let read = |raw: &str| serde_json::from_str::<Settings>(raw).unwrap().status_bar;
        // A settings file written before the interval existed.
        let older = read(r#"{"statusBar":{"visible":false}}"#);
        assert!(!older.visible);
        assert_eq!(older.usage_refresh_minutes, 1);
        // Chosen, but with the bar hidden there is nothing to keep fresh.
        assert_eq!(older.usage_refresh_ms(), None);
        assert_eq!(read(r#"{"statusBar":{"usage":false}}"#).usage_refresh_ms(), None);
        assert_eq!(read("{}").usage_refresh_ms(), Some(60_000));

        for minutes in USAGE_REFRESH_MINUTES {
            let chosen = read(&format!(r#"{{"statusBar":{{"usageRefreshMinutes":{minutes}}}}}"#));
            assert_eq!(chosen.usage_refresh_minutes, minutes);
            let written = serde_json::to_value(&Settings { status_bar: chosen.clone(), ..Settings::default() }).unwrap();
            assert_eq!(serde_json::from_value::<Settings>(written).unwrap().status_bar, chosen);
        }
        assert_eq!(read(r#"{"statusBar":{"usageRefreshMinutes":0}}"#).usage_refresh_ms(), None);
        assert_eq!(read(r#"{"statusBar":{"usageRefreshMinutes":5}}"#).usage_refresh_ms(), Some(300_000));

        for invalid in ["3", "-1", "0.5", "\"1\"", "null", "99999999999"] {
            let damaged = read(&format!(r#"{{"statusBar":{{"usageRefreshMinutes":{invalid}}}}}"#));
            assert_eq!(damaged.usage_refresh_minutes, 1, "{invalid}");
        }
    }

    #[test]
    fn settings_debug_redacts_linear_api_key_and_routes_through_secret_store() {
        let settings = Settings {
            linear_api_key: Some("lin_api_super_secret_token_9999".into()),
            ..Settings::default()
        };
        let debug_text = format!("{settings:?}");
        assert!(!debug_text.contains("lin_api_super_secret_token_9999"), "Debug leaked secret: {debug_text}");
        assert!(debug_text.contains("[REDACTED]"), "Debug should mark redacted secret: {debug_text}");

        let secrets = crate::keychain::testing::MemorySecrets::default();
        let mut persisted: Option<Settings> = None;
        save_linear_key_with_secrets(&settings, &secrets, |scrubbed| {
            persisted = Some(scrubbed.clone());
            Ok(())
        })
        .unwrap();
        assert_eq!(persisted.as_ref().unwrap().linear_api_key, None, "plaintext key must be scrubbed from settings file");

        let mut loaded = persisted.unwrap();
        load_linear_key_with_secrets(&mut loaded, &secrets, |_| Ok(()));
        assert_eq!(loaded.linear_api_key.as_deref(), Some("lin_api_super_secret_token_9999"));

        // Legacy plaintext migration scrubs disk copy and moves secret to vault.
        let mut legacy = Settings {
            linear_api_key: Some("lin_api_legacy_key".into()),
            ..Settings::default()
        };
        let mut scrubbed_on_load: Option<Settings> = None;
        load_linear_key_with_secrets(&mut legacy, &secrets, |s| {
            scrubbed_on_load = Some(s.clone());
            Ok(())
        });
        assert_eq!(scrubbed_on_load.unwrap().linear_api_key, None);
        assert_eq!(
            crate::keychain::SecretStore::get(&secrets, LINEAR_SECRET_SERVICE, LINEAR_SECRET_ACCOUNT).unwrap().as_deref(),
            Some(b"lin_api_legacy_key".as_slice())
        );
    }

    #[test]
    fn notifications_flag_defaults_on_and_persists_through_settings_file() {
        let _home = crate::store::temp_home();
        assert!(load().notifications, "desktop notifications default on");

        let mut settings = load();
        settings.notifications = false;
        save(&settings).unwrap();
        assert!(!load().notifications, "turning desktop notifications off persists immediately");

        let mut reenabled = load();
        reenabled.notifications = true;
        save(&reenabled).unwrap();
        assert!(load().notifications, "turning desktop notifications back on persists immediately");
    }

    #[test]
    fn swarm_orchestrator_defaults_validate_bounds_and_round_trip() {
        let def = OrchestratorSettings::default();
        assert_eq!(def.swarm_coordinator_model, None);
        assert_eq!(def.swarm_worker_model, None);
        assert_eq!(def.swarm_workspace_mode, "inherit");
        assert_eq!(def.swarm_max_members, 6);

        let parsed: OrchestratorSettings = serde_json::from_value(serde_json::json!({
            "swarmCoordinatorModel": "  custom-coord  ",
            "swarmWorkerModel": "   ",
            "swarmWorkspaceMode": "branch",
            "swarmMaxMembers": 12
        }))
        .unwrap();
        assert_eq!(parsed.swarm_coordinator_model.as_deref(), Some("custom-coord"));
        assert_eq!(parsed.swarm_worker_model, None);
        assert_eq!(parsed.swarm_workspace_mode, "branch");
        assert_eq!(parsed.swarm_max_members, 12);

        let written = serde_json::to_value(&parsed).unwrap();
        assert_eq!(written["swarmCoordinatorModel"], "custom-coord");
        assert!(written.get("swarmWorkerModel").is_none());
        assert_eq!(written["swarmWorkspaceMode"], "branch");
        assert_eq!(written["swarmMaxMembers"], 12);

        // Out-of-bounds or invalid values fall back to safe defaults.
        for bad_max in [0, 1, 17, 999] {
            let damaged: OrchestratorSettings = serde_json::from_value(serde_json::json!({
                "swarmMaxMembers": bad_max,
                "swarmWorkspaceMode": "invalid-mode"
            }))
            .unwrap();
            assert_eq!(damaged.swarm_max_members, DEFAULT_SWARM_MAX_MEMBERS);
            assert_eq!(damaged.swarm_workspace_mode, DEFAULT_SWARM_WORKSPACE_MODE);
        }
    }

    #[test]
    fn project_and_global_swarm_defaults_persist_and_resolve() {
        let mut parsed: OrchestratorSettings = serde_json::from_value(serde_json::json!({
            "swarmEnabledByDefault": true,
            "swarmDefaultWorkers": 3,
            "swarmDefaultTarget": "local",
            "swarmCoordinatorModel": "global-coord",
            "swarmWorkerModel": "global-worker",
            "swarmWorkspaceMode": "branch",
            "swarmMaxMembers": 8,
            "projects": {
                "/repo/a": {
                    "swarmEnabledByDefault": false,
                    "swarmDefaultWorkers": 5,
                    "swarmCoordinatorModel": "project-coord",
                    "swarmWorkerModel": "project-worker",
                    "swarmWorkspaceMode": "share",
                    "swarmMaxMembers": 10,
                    "swarmDefaultTarget": "ssh:gpu-1"
                }
            }
        }))
        .unwrap();

        assert!(parsed.swarm_enabled_by_default);
        assert_eq!(parsed.swarm_default_workers, Some(3));
        let proj = parsed.projects.get("/repo/a").unwrap();
        assert_eq!(proj.swarm_enabled_by_default, Some(false));
        assert_eq!(proj.swarm_default_workers, Some(5));
        assert_eq!(proj.swarm_coordinator_model.as_deref(), Some("project-coord"));
        assert_eq!(proj.swarm_worker_model.as_deref(), Some("project-worker"));
        assert_eq!(proj.swarm_workspace_mode.as_deref(), Some("share"));
        assert_eq!(proj.swarm_max_members, Some(10));
        assert_eq!(proj.swarm_default_target.as_deref(), Some("ssh:gpu-1"));

        let resolved_a = parsed.resolved_swarm_for_project(Some("/repo/a"));
        assert!(!resolved_a.enabled_by_default);
        assert_eq!(resolved_a.default_workers, Some(5));
        assert_eq!(resolved_a.coordinator_model.as_deref(), Some("project-coord"));
        assert_eq!(resolved_a.worker_model.as_deref(), Some("project-worker"));
        assert_eq!(resolved_a.workspace_mode, "share");
        assert_eq!(resolved_a.max_members, 10);
        assert_eq!(resolved_a.default_target.as_deref(), Some("ssh:gpu-1"));

        let resolved_other = parsed.resolved_swarm_for_project(Some("/repo/other"));
        assert!(resolved_other.enabled_by_default);
        assert_eq!(resolved_other.default_workers, Some(3));
        assert_eq!(resolved_other.coordinator_model.as_deref(), Some("global-coord"));
        assert_eq!(resolved_other.workspace_mode, "branch");
        assert_eq!(resolved_other.max_members, 8);
        assert_eq!(resolved_other.default_target.as_deref(), Some("local"));

        assert!(valid_swarm_default_target("local"));
        assert!(valid_swarm_default_target("ssh:gpu-1"));
        assert!(valid_swarm_default_target("cloud-vm:ws-1"));
        assert!(!valid_swarm_default_target("ssh:"));
        assert!(!valid_swarm_default_target("invalid"));
        assert!(!valid_swarm_default_workers(16));
        assert!(valid_swarm_default_workers(15));

        parsed.projects.clear();
        assert!(parsed.swarm_enabled_by_default);
    }

    #[test]
    fn existing_orchestrator_runs_true_is_migrated_to_false_on_load() {
        let _home = crate::store::temp_home();
        let path = file_path().unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            serde_json::to_string_pretty(&serde_json::json!({
                "experimental": {
                    "orchestratorRuns": true,
                    "nativeCodex": true
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let loaded = load();
        assert!(!loaded.experimental.orchestrator_runs, "orchestratorRuns must evaluate to false on load");
        assert!(loaded.experimental.native_codex, "other experimental switches must be preserved");

        let on_disk: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(on_disk["experimental"]["orchestratorRuns"], serde_json::json!(false));
        assert_eq!(on_disk["experimental"]["nativeCodex"], serde_json::json!(true));
    }

    #[test]
    fn structured_swarm_agent_effort_and_target_settings_round_trip_and_validate() {
        let _home = crate::store::temp_home();

        for ok_target in [
            "auto",
            "local",
            "local:dev",
            "machine:mac-studio",
            "ssh:gpu-1",
            "cloud:acme:ws-42",
            "cloud-vm:vm-1",
        ] {
            assert!(valid_swarm_default_target(ok_target), "should accept {ok_target}");
        }
        for bad_target in ["", "machine:", "ssh:", "cloud:only-org", "cloud-vm:", "bogus"] {
            assert!(!valid_swarm_default_target(bad_target), "should reject {bad_target}");
        }
        for ok_effort in ["low", "medium", "high", "xhigh", "max"] {
            assert!(valid_swarm_effort(ok_effort), "should accept {ok_effort}");
        }
        for bad_effort in ["", "ultra", "HIGH", "none"] {
            assert!(!valid_swarm_effort(bad_effort), "should reject {bad_effort}");
        }

        // Persist global + project structured swarm agent/effort/target settings to disk.
        let mut settings = load();
        settings.orchestrator.swarm_coordinator_agent = Some("claude".into());
        settings.orchestrator.swarm_coordinator_model = Some("claude-opus-4-6".into());
        settings.orchestrator.swarm_coordinator_effort = Some("high".into());
        settings.orchestrator.swarm_worker_agent = Some("codex".into());
        settings.orchestrator.swarm_worker_model = Some("gpt-5.4".into());
        settings.orchestrator.swarm_worker_effort = Some("medium".into());
        settings.orchestrator.swarm_default_target = Some("auto".into());
        settings.orchestrator.projects.insert(
            "/repo/hetero".into(),
            ProjectOrchestratorSettings {
                swarm_coordinator_agent: Some("antigravity".into()),
                swarm_coordinator_effort: Some("max".into()),
                swarm_worker_agent: Some("claude".into()),
                swarm_worker_effort: Some("xhigh".into()),
                swarm_default_target: Some("cloud:acme:ws-9".into()),
                ..Default::default()
            },
        );
        save(&settings).unwrap();

        let reloaded = load();
        let global_resolved = reloaded.orchestrator.resolved_swarm_for_project(Some("/repo/other"));
        assert_eq!(global_resolved.coordinator_agent.as_deref(), Some("claude"));
        assert_eq!(global_resolved.coordinator_model.as_deref(), Some("claude-opus-4-6"));
        assert_eq!(global_resolved.coordinator_effort.as_deref(), Some("high"));
        assert_eq!(global_resolved.worker_agent.as_deref(), Some("codex"));
        assert_eq!(global_resolved.worker_model.as_deref(), Some("gpt-5.4"));
        assert_eq!(global_resolved.worker_effort.as_deref(), Some("medium"));
        assert_eq!(global_resolved.default_target.as_deref(), Some("auto"));

        let proj_resolved = reloaded.orchestrator.resolved_swarm_for_project(Some("/repo/hetero"));
        assert_eq!(proj_resolved.coordinator_agent.as_deref(), Some("antigravity"));
        // Switching project agent away from global provider must NOT inherit incompatible global model.
        assert_eq!(proj_resolved.coordinator_model, None);
        assert_eq!(proj_resolved.coordinator_effort.as_deref(), Some("max"));
        assert_eq!(proj_resolved.worker_agent.as_deref(), Some("claude"));
        assert_eq!(proj_resolved.worker_model, None);
        assert_eq!(proj_resolved.worker_effort.as_deref(), Some("xhigh"));
        assert_eq!(proj_resolved.default_target.as_deref(), Some("cloud:acme:ws-9"));

        // Schema/file validation rejects invalid effort levels on both global and project keys.
        assert!(file::check(&serde_json::json!({
            "orchestrator": { "swarmCoordinatorEffort": "turbo" }
        }))
        .is_err());
        assert!(file::check(&serde_json::json!({
            "orchestrator": { "swarmWorkerEffort": "invalid" }
        }))
        .is_err());
        assert!(file::check(&serde_json::json!({
            "orchestrator": { "projects": { "/repo/a": { "swarmWorkerEffort": "mega" } } }
        }))
        .is_err());
        file::check(&serde_json::json!({
            "orchestrator": {
                "swarmCoordinatorAgent": "claude",
                "swarmCoordinatorEffort": "high",
                "swarmWorkerAgent": "antigravity",
                "swarmWorkerEffort": "xhigh",
                "swarmDefaultTarget": "machine:mac-studio",
                "projects": {
                    "/repo/a": {
                        "swarmCoordinatorAgent": null,
                        "swarmCoordinatorEffort": null,
                        "swarmWorkerAgent": "codex",
                        "swarmWorkerEffort": "max"
                    }
                }
            }
        }))
        .unwrap();
    }

    #[test]
    fn portfolio_settings_defaults_clamp_and_validate() {
        let defaults = Settings::default();
        assert_eq!(defaults.portfolio.quota_reserve_percent, 5.0);
        assert_eq!(defaults.portfolio.agent_sidebar_control, "scoped");

        let parsed: Settings = serde_json::from_str(
            r#"{"portfolio":{"quotaReservePercent":12.5,"agentSidebarControl":"off"}}"#,
        )
        .unwrap();
        assert_eq!(parsed.portfolio.quota_reserve_percent, 12.5);
        assert_eq!(parsed.portfolio.agent_sidebar_control, "off");

        // Clamping & fallback on out-of-range/unknown values during serde load.
        let clamped: Settings = serde_json::from_str(
            r#"{"portfolio":{"quotaReservePercent":99.0,"agentSidebarControl":"invalid"}}"#,
        )
        .unwrap();
        assert_eq!(clamped.portfolio.quota_reserve_percent, 50.0);
        assert_eq!(clamped.portfolio.agent_sidebar_control, "scoped");

        // Schema/file validation accepts valid values and refuses invalid ones.
        file::check(&serde_json::json!({
            "portfolio": { "quotaReservePercent": 0, "agentSidebarControl": "scoped" }
        }))
        .unwrap();
        file::check(&serde_json::json!({
            "portfolio": { "quotaReservePercent": 50.0, "agentSidebarControl": "off" }
        }))
        .unwrap();
        assert!(file::check(&serde_json::json!({
            "portfolio": { "quotaReservePercent": -1 }
        }))
        .is_err());
        assert!(file::check(&serde_json::json!({
            "portfolio": { "quotaReservePercent": 50.5 }
        }))
        .is_err());
        assert!(file::check(&serde_json::json!({
            "portfolio": { "agentSidebarControl": "all" }
        }))
        .is_err());
    }
}
