//! Unified pure-Rust structured provider trait, event stream, and stdio transport.
//!
//! Usable in both the desktop `raccoon` app and the headless `terminalx-serve`
//! runtime with zero WebView/GUI dependencies.
//!
//! Portions of the stdio write-timeout and process isolation design are adapted
//! from MonoCode (MIT License) and t3code ProviderAdapterV2 (MIT License).

use std::collections::BTreeMap;
use std::collections::HashMap;
#[cfg(not(unix))]
use std::io::{BufRead, BufReader};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::Condvar;
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::structured_chat::runtime_request::{RuntimeRequest, RuntimeRequestResolution};

/// Default write deadline on a provider child's stdin pipe so a wedged child
/// cannot deadlock a worker thread.
pub const STDIN_WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Maximum stderr tail kept in memory per provider child for diagnostics.
pub const STDERR_TAIL_BYTES: usize = 16 * 1024;

/// Supported structured providers across Tier-1 native protocols, first-party
/// ACP dialects, and generic ACP Registry / custom local ACP commands.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Claude,
    Codex,
    ClaudeCloud,
    CodexCloud,
    Antigravity,
    OpenCode,
    Pi,
    Omp,
    Cursor,
    Grok,
    Gemini,
    Copilot,
    Kiro,
    Hermes,
    Goose,
    Cline,
    Devin,
    Kimi,
    Kilo,
    Qwen,
    Droid,
    Auggie,
    MiMo,
    CodeBuddy,
    Dsh,
    Fx,
    Acp(String),
}

impl ProviderKind {
    /// All built-in structured providers (excluding arbitrary custom `Acp(String)`).
    pub fn built_ins() -> Vec<Self> {
        vec![
            Self::Claude,
            Self::Codex,
            Self::ClaudeCloud,
            Self::CodexCloud,
            Self::Antigravity,
            Self::OpenCode,
            Self::Pi,
            Self::Omp,
            Self::Cursor,
            Self::Grok,
            Self::Gemini,
            Self::Copilot,
            Self::Kiro,
            Self::Hermes,
            Self::Goose,
            Self::Cline,
            Self::Devin,
            Self::Kimi,
            Self::Kilo,
            Self::Qwen,
            Self::Droid,
            Self::Auggie,
            Self::MiMo,
            Self::CodeBuddy,
            Self::Dsh,
            Self::Fx,
        ]
    }

    /// Parse a Raccoon harness identifier into a structured provider kind.
    pub fn from_harness(harness: &str) -> Self {
        match harness.trim().to_ascii_lowercase().as_str() {
            "claude" | "claude-code" => Self::Claude,
            "codex" => Self::Codex,
            "claude-cloud" | "claude_cloud" => Self::ClaudeCloud,
            "codex-cloud" | "codex_cloud" => Self::CodexCloud,
            "antigravity" | "agy" => Self::Antigravity,
            "opencode" | "open-code" | "opencode2" => Self::OpenCode,
            "pi" | "pi-coding-agent" => Self::Pi,
            "omp" => Self::Omp,
            "cursor" | "cursor-agent" => Self::Cursor,
            "grok" | "grok-build" => Self::Grok,
            "gemini" | "gemini-cli" => Self::Gemini,
            "copilot" | "github-copilot" => Self::Copilot,
            "kiro" | "kiro-cli" => Self::Kiro,
            "hermes" | "hermes-agent" => Self::Hermes,
            "goose" => Self::Goose,
            "cline" => Self::Cline,
            "devin" => Self::Devin,
            "kimi" | "kimi-cli" => Self::Kimi,
            "kilo" | "kilocode" => Self::Kilo,
            "qwen" | "qwen-code" => Self::Qwen,
            "droid" | "factory-droid" => Self::Droid,
            "auggie" | "augment" => Self::Auggie,
            "mimo" => Self::MiMo,
            "codebuddy" => Self::CodeBuddy,
            "dsh" => Self::Dsh,
            "fx" => Self::Fx,
            other => Self::Acp(other.to_string()),
        }
    }

    /// Canonical lowercase provider identifier.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::ClaudeCloud => "claude-cloud",
            Self::CodexCloud => "codex-cloud",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Omp => "omp",
            Self::Cursor => "cursor",
            Self::Grok => "grok",
            Self::Gemini => "gemini",
            Self::Copilot => "copilot",
            Self::Kiro => "kiro",
            Self::Hermes => "hermes",
            Self::Goose => "goose",
            Self::Cline => "cline",
            Self::Devin => "devin",
            Self::Kimi => "kimi",
            Self::Kilo => "kilo",
            Self::Qwen => "qwen",
            Self::Droid => "droid",
            Self::Auggie => "auggie",
            Self::MiMo => "mimo",
            Self::CodeBuddy => "codebuddy",
            Self::Dsh => "dsh",
            Self::Fx => "fx",
            Self::Acp(name) => name.as_str(),
        }
    }

    /// Human-readable display label.
    pub fn display_name(&self) -> &str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::ClaudeCloud => "Claude Code (Cloud)",
            Self::CodexCloud => "Codex (Cloud)",
            Self::Antigravity => "Antigravity",
            Self::OpenCode => "OpenCode",
            Self::Pi => "Pi",
            Self::Omp => "omp",
            Self::Cursor => "Cursor",
            Self::Grok => "Grok Build",
            Self::Gemini => "Gemini CLI",
            Self::Copilot => "GitHub Copilot",
            Self::Kiro => "Kiro",
            Self::Hermes => "Hermes Agent",
            Self::Goose => "Goose",
            Self::Cline => "Cline",
            Self::Devin => "Devin",
            Self::Kimi => "Kimi",
            Self::Kilo => "Kilo Code",
            Self::Qwen => "Qwen Code",
            Self::Droid => "Droid",
            Self::Auggie => "Auggie",
            Self::MiMo => "MiMo",
            Self::CodeBuddy => "CodeBuddy",
            Self::Dsh => "dsh",
            Self::Fx => "fx",
            Self::Acp(name) => name.as_str(),
        }
    }

    /// Default executable name for this provider.
    pub fn default_binary(&self) -> &str {
        match self {
            Self::Claude | Self::ClaudeCloud => "claude",
            Self::Codex | Self::CodexCloud => "codex",
            Self::Antigravity => "agy",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Omp => "omp",
            Self::Cursor => "cursor-agent",
            Self::Grok => "grok",
            Self::Gemini => "gemini",
            Self::Copilot => "copilot",
            Self::Kiro => "kiro-cli",
            Self::Hermes => "hermes",
            Self::Goose => "goose",
            Self::Cline => "cline",
            Self::Devin => "devin",
            Self::Kimi => "kimi",
            Self::Kilo => "kilo",
            Self::Qwen => "qwen",
            Self::Droid => "droid",
            Self::Auggie => "auggie",
            Self::MiMo => "mimo",
            Self::CodeBuddy => "codebuddy",
            Self::Dsh => "dsh",
            Self::Fx => "fx",
            Self::Acp(name) => name.as_str(),
        }
    }

    /// Whether this provider runs on the shared dialect-driven ACP engine.
    pub fn is_acp(&self) -> bool {
        !matches!(
            self,
            Self::Claude | Self::Codex | Self::ClaudeCloud | Self::CodexCloud | Self::Pi
        )
    }
}

/// Optional custom gateway / OpenRouter / Anthropic-or-OpenAI-compatible route
/// override applied per session or provider instance.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomRouteConfig {
    /// Logical gateway identifier, e.g. `"openrouter"`, `"litellm"`, `"bedrock"`, `"vertex"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    /// Base URL injected as `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` (e.g. `https://openrouter.ai/api/v1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// API key injected into provider-specific key env vars (`OPENROUTER_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Optional model override for this route.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Dynamically discovered model entry reported by an ACP / Pi / OpenCode harness.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredModel {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,
    #[serde(default)]
    pub is_default: bool,
}

/// Lifecycle state of a provider-managed subagent / Swarm worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubagentState {
    Working,
    Idle,
    Completed,
    Failed,
    Stopped,
}

/// Resolve an agent CLI binary for structured stdio execution.
///
/// Honors an explicit absolute/path override, otherwise resolves via
/// [`crate::binpath::resolve`] (which checks Settings -> Agents -> Executable,
/// common install directories, and the user's login shell) before falling back
/// to the bare binary name.
pub fn resolve_command_binary(override_binary: Option<&PathBuf>, default_binary: &str) -> PathBuf {
    if let Some(path) = override_binary {
        if path.is_absolute() || path.components().count() > 1 {
            return path.clone();
        }
        let name = path.to_string_lossy();
        return crate::binpath::resolve(&name).unwrap_or_else(|| path.clone());
    }
    crate::binpath::resolve(default_binary).unwrap_or_else(|| PathBuf::from(default_binary))
}

/// Apply the user's login-shell `PATH` to a structured stdio command so GUI
/// launches (macOS `.app` inheriting launchd's `/usr/bin:/bin:...`) can execute
/// scripts with `#!/usr/bin/env node` (e.g. Codex, Pi, Gemini CLI) and sibling
/// tools like `git` and `gh`.
///
/// If `resolved_binary` lives in a directory (e.g. `~/.nvm/versions/node/.../bin`),
/// that directory is prepended to `PATH` so `#!/usr/bin/env node` resolves the
/// matching runtime installed alongside the CLI.
/// Sentinel value stored in [`StructuredSessionConfig::env`] to instruct structured
/// command builders to explicitly call `Command::env_remove(key)` so inherited
/// parent-process credentials are stripped rather than leaked to child processes.
/// Uses NUL bytes, which POSIX forbids in real environment variable values.
pub const ENV_UNSET_SENTINEL: &str = "\0__TX_ENV_UNSET__\0";

/// Apply [`StructuredSessionConfig::env`] to `cmd`, stripping any key mapped to
/// [`ENV_UNSET_SENTINEL`] via `Command::env_remove` and setting all other keys.
pub fn apply_config_env(cmd: &mut Command, env: &BTreeMap<String, String>) {
    for (k, v) in env {
        if v == ENV_UNSET_SENTINEL {
            cmd.env_remove(k);
        } else {
            cmd.env(k, v);
        }
    }
}

/// The directories of `base_path` with the agent program's own in front, but
/// behind `priority`: that one holds wrappers of programs which may lie beside
/// the agent's, as the `gh` of a cloud workspace does.
fn with_agents_dir(base_path: &str, resolved_binary: &Path, priority: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(base_path)
        .filter(|p| !p.as_os_str().is_empty())
        .collect();
    if let Some(parent) = resolved_binary.parent().filter(|p| !p.as_os_str().is_empty()) {
        let at = usize::from(priority.is_some() && dirs.first().map(PathBuf::as_path) == priority);
        if dirs[..dirs.len().min(at + 1)].iter().all(|dir| dir != parent) {
            dirs.retain(|dir| dir != parent);
            dirs.insert(at, parent.to_path_buf());
        }
    }
    dirs
}

pub fn apply_login_path(
    cmd: &mut Command,
    resolved_binary: &Path,
    explicit_env: &BTreeMap<String, String>,
) {
    let base_path = explicit_env
        .get("PATH")
        .filter(|v| v.as_str() != ENV_UNSET_SENTINEL)
        .cloned()
        .unwrap_or_else(crate::binpath::login_path);
    let dirs = with_agents_dir(&base_path, resolved_binary, crate::binpath::priority_dir());
    if let Ok(joined) = std::env::join_paths(&dirs) {
        cmd.env("PATH", joined);
    } else if !base_path.is_empty() {
        cmd.env("PATH", base_path);
    }
}

/// Apply a [`CustomRouteConfig`] (OpenRouter / LiteLLM / custom gateway) onto a
/// spawned provider command according to its [`ProviderKind`].
pub fn apply_custom_route_env(
    command: &mut Command,
    provider: &ProviderKind,
    route: &CustomRouteConfig,
) {
    let base_url = route
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let api_key = route
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let is_openrouter = route
        .provider_id
        .as_deref()
        .is_some_and(|p| p.eq_ignore_ascii_case("openrouter"))
        || base_url.is_some_and(|u| u.contains("openrouter.ai"));

    if is_openrouter {
        if let Some(key) = api_key {
            command.env("OPENROUTER_API_KEY", key);
        }
    }

    match provider {
        ProviderKind::Claude => {
            if let Some(url) = base_url {
                command.env("ANTHROPIC_BASE_URL", url);
            } else if is_openrouter {
                command.env("ANTHROPIC_BASE_URL", "https://openrouter.ai/api");
            }
            if let Some(key) = api_key {
                command.env("ANTHROPIC_AUTH_TOKEN", key);
                command.env("ANTHROPIC_API_KEY", "");
            }
        }
        ProviderKind::Codex => {
            if let Some(url) = base_url {
                command.env("OPENAI_BASE_URL", url);
                command.env("OPENAI_API_BASE", url);
            } else if is_openrouter {
                command.env("OPENAI_BASE_URL", "https://openrouter.ai/api/v1");
                command.env("OPENAI_API_BASE", "https://openrouter.ai/api/v1");
            }
            if let Some(key) = api_key {
                command.env("OPENAI_API_KEY", key);
            }
        }
        _ => {
            if let Some(url) = base_url {
                command.env("OPENAI_BASE_URL", url);
                command.env("OPENAI_API_BASE", url);
            }
            if let Some(key) = api_key {
                command.env("OPENAI_API_KEY", key);
                if is_openrouter {
                    command.env("OPENROUTER_API_KEY", key);
                }
            }
        }
    }
}

/// Optional local Ollama / OpenAI-compatible endpoint override.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaOverrideConfig {
    /// Base host URL, e.g. `http://127.0.0.1:11434`.
    pub host: String,
    /// Optional API key injected as `OPENAI_API_KEY` (defaults to `"ollama"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Optional model name override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// Launch configuration for a structured chat session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredSessionConfig {
    pub session_id: String,
    pub tab_id: String,
    pub provider: ProviderKind,
    pub cwd: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_session_id: Option<String>,
    /// Parent conversation id to fork from (`--resume <parent> --fork-session --session-id <new>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fork_from: Option<String>,
    /// Logical account slot key used for pool partitioning (e.g. `"local"` or account id).
    #[serde(default = "default_account_key")]
    pub account_key: String,
    /// Additional environment variables injected into the structured child.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Extra CLI arguments appended before transport-specific flags.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_args: Vec<String>,
    /// Optional local Ollama endpoint override for ACP / OpenCode / Gemini / Pi.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ollama: Option<OllamaOverrideConfig>,
    /// Optional custom gateway / OpenRouter / Anthropic-or-OpenAI-compatible route override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_route: Option<CustomRouteConfig>,
    /// Optional explicit auth method (e.g. Antigravity `oauth-personal` | `oauth-business` | `gemini-api-key` | `agent-platform`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_method: Option<String>,
    /// Optional API key for key-based auth methods (never persisted in plain settings JSON).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Optional GCP project for Antigravity Gemini Enterprise / Agent Platform (Vertex AI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gcp_project: Option<String>,
    /// Optional GCP location for Antigravity Gemini Enterprise / Agent Platform (Vertex AI).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gcp_location: Option<String>,
    /// Optional system prompt instructions appended via dialect metadata when supported.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt_append: Option<String>,
    /// Optional MCP server definitions forwarded in ACP `session/new`, `session/load`,
    /// and `session/resume` requests.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_servers: Vec<Value>,
}

fn default_account_key() -> String {
    "local".to_string()
}

/// Returns `true` if an environment variable name looks like it may carry an
/// API key, bearer token, secret, or credential that must never be serialized
/// to disk in handover state (excluding TerminalX's own internal non-provider
/// control/hook tokens, which are never persisted in `HandoverSessionConfig`).
pub fn is_secret_like_env_key(key: &str) -> bool {
    if key == crate::hooks::TOKEN_ENV || key == crate::hooks::CONTROL_TOKEN_ENV {
        return false;
    }
    let upper = key.trim().to_ascii_uppercase();
    if upper.is_empty() {
        return false;
    }
    upper.contains("API_KEY")
        || upper.contains("APIKEY")
        || upper.contains("SECRET")
        || upper.contains("PASSWORD")
        || upper.contains("PASSWD")
        || upper.contains("PRIVATE_KEY")
        || upper.contains("CREDENTIAL")
        || upper.contains("BEARER")
        || upper.contains("AUTHORIZATION")
        || upper.contains("AUTH_TOKEN")
        || upper.contains("ACCESS_TOKEN")
        || upper.contains("REFRESH_TOKEN")
        || upper.contains("OAUTH_TOKEN")
        || upper.contains("SESSION_TOKEN")
        || upper.ends_with("_TOKEN")
        || upper.ends_with("_KEY")
        || upper == "TOKEN"
}

fn json_value_has_secret_like_fields(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let lower = k.to_ascii_lowercase();
                if lower == "headers" {
                    if let Some(headers) = v.as_object() {
                        for (hk, hv) in headers {
                            let hlower = hk.to_ascii_lowercase();
                            let non_empty = hv
                                .as_str()
                                .map(|s| !s.trim().is_empty())
                                .unwrap_or(!hv.is_null());
                            if non_empty
                                && (hlower == "authorization"
                                    || hlower.contains("api-key")
                                    || hlower.contains("apikey")
                                    || hlower.contains("token")
                                    || hlower.contains("secret")
                                    || hlower.contains("auth"))
                            {
                                return true;
                            }
                        }
                    }
                } else if lower == "env" {
                    if let Some(env_map) = v.as_object() {
                        for (ek, ev) in env_map {
                            let non_empty = ev
                                .as_str()
                                .map(|s| !s.trim().is_empty())
                                .unwrap_or(!ev.is_null());
                            if non_empty && is_secret_like_env_key(ek) {
                                return true;
                            }
                        }
                    } else if let Some(env_arr) = v.as_array() {
                        for item in env_arr {
                            if let Some(name) = item.get("name").and_then(Value::as_str) {
                                let non_empty = item
                                    .get("value")
                                    .and_then(Value::as_str)
                                    .is_some_and(|s| !s.trim().is_empty());
                                if non_empty && is_secret_like_env_key(name) {
                                    return true;
                                }
                            }
                        }
                    }
                } else if is_secret_like_env_key(k) {
                    let non_empty = v
                        .as_str()
                        .map(|s| !s.trim().is_empty())
                        .unwrap_or(false);
                    if non_empty {
                        return true;
                    }
                } else if json_value_has_secret_like_fields(v) {
                    return true;
                }
            }
            false
        }
        Value::Array(items) => items.iter().any(json_value_has_secret_like_fields),
        _ => false,
    }
}

/// Returns `true` when `config` carries explicit credential-bearing fields
/// (API keys, secret-like environment variables, custom route keys, or MCP
/// server auth headers/secrets) that cannot safely be persisted or
/// reconstructed across Unix `exec()` handover without writing secrets to disk.
pub fn has_explicit_credential_config(config: &StructuredSessionConfig) -> bool {
    if config
        .api_key
        .as_deref()
        .is_some_and(|k| !k.trim().is_empty())
    {
        return true;
    }
    if config
        .custom_route
        .as_ref()
        .is_some_and(|r| r.api_key.as_deref().is_some_and(|k| !k.trim().is_empty()))
    {
        return true;
    }
    if config.ollama.as_ref().is_some_and(|o| {
        o.api_key
            .as_deref()
            .is_some_and(|k| !k.trim().is_empty() && !k.trim().eq_ignore_ascii_case("ollama"))
    }) {
        return true;
    }
    if config
        .env
        .iter()
        .any(|(k, v)| !v.trim().is_empty() && is_secret_like_env_key(k))
    {
        return true;
    }
    if config
        .mcp_servers
        .iter()
        .any(json_value_has_secret_like_fields)
    {
        return true;
    }
    if !config.extra_args.is_empty() {
        return true;
    }
    false
}

/// Returns `true` when `config` is safe to hand over across Unix `exec()`
/// without persisting or losing explicit credentials.
pub fn is_handover_eligible(config: &StructuredSessionConfig) -> bool {
    !has_explicit_credential_config(config)
}

/// Wrap a structured provider [`Command`] with the active OS sandbox security
/// profile for `cwd`, returning the wrapped command and its RAII
/// [`crate::os_sandbox::SandboxGuard`] (which MUST be retained for the child's
/// lifetime so temporary Seatbelt `.sb` files and Linux seccomp pipes stay valid).
pub fn wrap_command_with_os_sandbox(
    cwd: &Path,
    command: Command,
    label: &str,
) -> anyhow::Result<(Command, Option<crate::os_sandbox::SandboxGuard>)> {
    let profile = crate::os_sandbox::resolve_active_profile_for_workspace(cwd);
    let ctx = crate::os_sandbox::SandboxLaunchContext::new(cwd.to_path_buf());
    let wrapped = crate::os_sandbox::wrap_std_command(command, &profile, &ctx)
        .map_err(|err| anyhow::anyhow!("OS sandbox blocked {label} session launch: {err}"))?;
    Ok(wrapped.into_parts())
}

/// Lifecycle state of an active or finished tool invocation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallStatus {
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled,
}

/// Terminal disposition of a completed turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StructuredTurnStatus {
    Completed,
    Interrupted,
    Failed,
}

/// Token & context usage reported by a structured provider.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_used: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

/// Unified event vocabulary emitted by every structured stdio provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum StructuredEvent {
    /// Real-time assistant text token delta.
    TokenDelta {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
    },
    /// Committed assistant text block (e.g. mid-turn narration flushed before a
    /// tool call or a finalized answer segment).
    AssistantMessage {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
    },
    /// Real-time reasoning / thinking delta.
    ThinkingDelta {
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        block_id: Option<String>,
    },
    /// Tool invocation started or updated.
    ToolUse {
        call_id: String,
        name: String,
        input: Value,
        status: ToolCallStatus,
    },
    /// Final result of a tool invocation.
    ToolResult {
        call_id: String,
        output: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
    },
    /// Provider notification for work that can outlive its parent turn.
    BackgroundTask {
        task_id: String,
        tool_use_id: Option<String>,
        running: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_file: Option<String>,
    },
    /// Unpersisted live stdout/stderr chunk for a running command tool.
    CommandOutputDelta {
        call_id: String,
        chunk: String,
    },
    /// Approval, user question, or secret prompt requiring a structured reply.
    RuntimeRequest {
        request: RuntimeRequest,
    },
    /// A pending runtime request was resolved or cancelled by the provider.
    RuntimeRequestResolved {
        request_id: String,
        reason: Option<String>,
    },
    /// Turn began executing on the provider.
    TurnStarted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_session_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
    },
    /// Turn finished cleanly or via structured interruption.
    TurnCompleted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        status: StructuredTurnStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        final_text: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<StructuredUsage>,
    },
    /// Turn failed with an error.
    TurnFailed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        message: String,
        recoverable: bool,
    },
    /// The provider process ended. `code` is its exit code, or `None` when a
    /// signal ended it before it could set one.
    ProviderExited {
        code: Option<i32>,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        stderr: String,
    },
    /// Authentication expired, logged out, or repeated 401 retry loop tripped.
    AuthRequired {
        provider: String,
        message: String,
        retry_attempts: u32,
    },
    /// Non-fatal informational status update (e.g. compaction, reconnect).
    Status {
        text: String,
    },
    /// Provider-managed subagent / Swarm worker status or nested activity update.
    SubagentUpdate {
        child_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        state: SubagentState,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// What a sub-agent did that the call `parent` of the turn started: a tool it
    /// called, or that tool's result. The main agent's chat takes neither for its own.
    OfSubagent {
        parent: String,
        event: Box<StructuredEvent>,
    },
    /// Dynamically advertised models, thinking levels, and session modes from the provider.
    ConfigOptionsUpdated {
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        models: Vec<DiscoveredModel>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_model: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        thinking_levels: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        current_thinking: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        modes: Vec<String>,
    },
    /// Provider-advertised slash commands / skills.
    SlashCommandsUpdated {
        commands: Vec<String>,
    },
    /// Provider-side transient retry notice (e.g. Antigravity empty-output retry).
    RetryNotice {
        cause: String,
    },
}

/// Capabilities exposed by a structured provider driver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderCapabilities {
    pub provider: String,
    pub transport: String,
    pub token_streaming: bool,
    pub thinking_streaming: bool,
    pub structured_approvals: bool,
    pub structured_questions: bool,
    pub structured_cancel: bool,
    pub pooled_server: bool,
    pub ollama_override: bool,
    pub uses_pty: bool,
    #[serde(default)]
    pub supports_steering: bool,
    #[serde(default)]
    pub supports_thinking_levels: bool,
    #[serde(default)]
    pub supports_elicitation_forms: bool,
    #[serde(default)]
    pub supports_subagents: bool,
    #[serde(default)]
    pub supports_reactive_wakeups: bool,
    #[serde(default)]
    pub supports_dynamic_models: bool,
    #[serde(default)]
    pub supports_openrouter: bool,
}

/// User-supplied decision for a pending approval or question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum StructuredDecision {
    AllowOnce,
    AllowSession,
    Deny {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Answers {
        answers: HashMap<String, String>,
    },
}

impl From<StructuredDecision> for RuntimeRequestResolution {
    fn from(value: StructuredDecision) -> Self {
        match value {
            StructuredDecision::AllowOnce => Self::AllowOnce,
            StructuredDecision::AllowSession => Self::AllowSession,
            StructuredDecision::Deny { message } => Self::Deny { message },
            StructuredDecision::Answers { answers } => Self::Answers { answers },
        }
    }
}

/// Image attachment passed along with a structured prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PromptImage {
    pub media_type: String,
    /// Base64-encoded image bytes.
    pub data: String,
    /// Local archived path under `$TERMINALX_HOME/attachments/...` for providers
    /// that read local image files or fall back to file paths.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

/// Core trait implemented by every structured stdio provider driver.
pub trait StructuredProvider: Send + Sync {
    /// Which provider this driver serves.
    fn kind(&self) -> ProviderKind;

    /// Static/runtime capability metadata for UI & RPC introspection.
    fn capabilities(&self) -> ProviderCapabilities;

    /// Send a user prompt on an active structured session.
    fn send_prompt(&self, prompt: &str) -> anyhow::Result<()>;

    /// Send a user prompt along with image attachments on an active structured session.
    fn send_prompt_with_images(&self, prompt: &str, images: &[PromptImage]) -> anyhow::Result<()> {
        let _ = images;
        self.send_prompt(prompt)
    }

    /// Send a user prompt that requires live Portfolio Manager authorization
    /// verified atomically under `lock_portfolio_delivery()` right up to the
    /// physical wire write (including any deferred initialization/queue flush).
    fn send_portfolio_manager_prompt_with_images(
        &self,
        session_id: &str,
        tab_id: &str,
        prompt: &str,
        images: &[PromptImage],
    ) -> anyhow::Result<()> {
        let _delivery = crate::store::workstreams::lock_portfolio_delivery()?;
        crate::store::workstreams::verify_live_portfolio_manager_tab_locked(session_id, tab_id)?;
        self.send_prompt_with_images(prompt, images)
    }

    /// Deliver an approval or question resolution over the live structured wire.
    fn respond_request(
        &self,
        request_id: &str,
        resolution: &RuntimeRequestResolution,
    ) -> anyhow::Result<()>;

    /// Cancel the currently running turn cleanly without PTY keystroke stuffing.
    fn cancel_turn(&self) -> anyhow::Result<bool>;

    /// Immediately signal any in-flight guarded stdin writes to cancel without
    /// acquiring protocol locks, so Stop can fence writers before publishing Abort.
    fn cancel_pending_writes(&self) {}

    /// Attach or clear an ephemeral lent-grant binding `(provider, grant_id)` so
    /// every physical stdin write attempt synchronously verifies grant liveness.
    fn set_lent_grant(&self, _grant: Option<(String, String)>) {}

    /// Gracefully shut down or release the underlying structured process/lease.
    fn close(&self) -> anyhow::Result<()>;

    /// Synchronously terminate and reap the underlying process for clean
    /// runtime shutdown with zero orphan processes.
    fn close_sync(&self, _grace: Duration) -> anyhow::Result<()> {
        self.close()
    }

    /// Update the active permission mode live without restarting the child process.
    fn set_permission_mode(&self, _mode: &str) -> anyhow::Result<()> {
        Ok(())
    }

    /// Update the active model live without restarting the child process.
    fn set_model(&self, _model: &str) -> anyhow::Result<()> {
        Ok(())
    }

    /// Update the active reasoning effort / thinking level live without
    /// restarting the child process.
    fn set_effort(&self, _effort: Option<&str>) -> anyhow::Result<()> {
        Ok(())
    }

    /// Current provider-assigned session/thread identifier if established.
    fn provider_session_id(&self) -> Option<String>;

    /// Whether the underlying process/transport is still alive.
    fn is_alive(&self) -> bool;

    /// Underlying child OS process ID, if backed by a live local child process.
    fn child_pid(&self) -> Option<u32> {
        None
    }

    /// Freeze this live provider driver and export its inherited Unix pipes +
    /// protocol snapshot for in-place `exec()` handover.
    #[cfg(unix)]
    fn freeze_for_handover(
        &self,
        _within: Duration,
    ) -> anyhow::Result<crate::structured_chat::handover::FrozenProviderDriver> {
        anyhow::bail!(
            "structured provider {} does not support exec handover",
            self.kind().as_str()
        )
    }

    /// Resume pipe I/O after a handover is cancelled or `exec()` fails.
    #[cfg(unix)]
    fn thaw_after_handover(&self) {}

    /// Release the initial pause gate on a newly adopted provider driver once
    /// listeners, sessions, and pending request tables have been installed.
    #[cfg(unix)]
    fn resume_adopted(&self) {
        self.thaw_after_handover();
    }

    /// The provider acknowledged a prompt for this tab and still owes a result.
    /// An open connection or a locally queued prompt alone cannot confirm this.
    fn has_confirmed_turn(&self) -> bool {
        false
    }

    /// End, as completed, a turn the agent reopened by itself and has left
    /// idle. Only for a protocol that marks no end to such a turn; `false`
    /// when a prompt or question is outstanding, or the provider ends its own.
    /// The end arrives as an event, off this thread.
    fn end_idle_turn(&self) -> bool {
        false
    }
}

/// Return `true` when `mode` requests full bypass / auto-approve permissions
/// under any frontend or provider spelling.
pub fn is_bypass_permission_mode(mode: &str) -> bool {
    matches!(
        mode.trim().to_ascii_lowercase().as_str(),
        "bypasspermissions"
            | "bypass"
            | "bypass_permissions"
            | "bypass-permissions"
            | "full-access"
            | "full_access"
            | "full"
            | "yolo"
            | "turbo"
    )
}

/// Return `true` when `mode` requests automatic approval of read/search/edit/write
/// operations while still asking for command execution.
pub fn is_accept_edits_permission_mode(mode: &str) -> bool {
    matches!(
        mode.trim().to_ascii_lowercase().as_str(),
        "acceptedits"
            | "accept-edits"
            | "accept_edits"
            | "auto-accept-edits"
            | "auto_accept_edits"
            | "auto_edit"
            | "auto-edit"
            | "autoedit"
    )
}

/// Return `true` when `mode` requests read-only / planning permissions.
pub fn is_plan_permission_mode(mode: &str) -> bool {
    matches!(
        mode.trim().to_ascii_lowercase().as_str(),
        "plan" | "readonly" | "read_only" | "read-only"
    )
}

/// Compute the non-duplicate suffix when a provider sends a full snapshot after
/// streaming incremental deltas (adapted from MonoCode MIT).
pub fn snapshot_remainder<'a>(already_emitted: &str, snapshot: &'a str) -> &'a str {
    if already_emitted.is_empty() {
        return snapshot;
    }
    if let Some(rest) = snapshot.strip_prefix(already_emitted) {
        return rest;
    }
    if already_emitted.ends_with(snapshot) || snapshot.len() <= already_emitted.len() {
        return "";
    }
    snapshot
}

/// Classify whether an error text indicates an authentication failure.
pub fn looks_like_auth_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("401")
        || lower.contains("unauthorized")
        || lower.contains("authentication_error")
        || lower.contains("authentication_failed")
        || lower.contains("invalid api key")
        || lower.contains("invalid_api_key")
        || lower.contains("not logged in")
        || lower.contains("please run /login")
        || lower.contains("claude auth login")
        || lower.contains("codex login")
        || lower.contains("token expired")
        || lower.contains("oauth token")
        || lower.contains("unauthenticated")
        || lower.contains("subscription_required")
        || lower.contains("api key not valid")
        || lower.contains("no browser is available here")
        || lower.contains("authentication required")
}

/// Write a single newline-delimited JSON frame to a `Write` sink.
pub fn write_ndjson_frame(out: &mut impl Write, frame: &Value) -> std::io::Result<()> {
    let mut bytes = serde_json::to_vec(frame)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    bytes.push(b'\n');
    out.write_all(&bytes)?;
    out.flush()
}

pub struct WriteRequest {
    bytes: Vec<u8>,
    reply: mpsc::Sender<std::io::Result<()>>,
    /// When set, the stdin writer thread itself acquires `lock_portfolio_delivery()`
    /// and verifies `verify_live_portfolio_manager_tab_locked` right before writing.
    portfolio_manager_target: Option<(String, String)>,
    /// Set by the caller on timeout so queued requests are dropped without writing.
    cancelled: Arc<AtomicBool>,
    /// Optional per-driver cancellation flag (e.g. a pooled Codex driver's close
    /// signal, set BEFORE acquiring the driver's protocol mutex) checked on every
    /// nonblocking write attempt alongside `cancelled` and child `retired`.
    driver_cancelled: Option<Arc<AtomicBool>>,
    /// Optional ephemeral lent grant `(provider, grant_id)` whose liveness must
    /// be synchronously verified under the delivery fence before every write attempt.
    lent_grant: Option<(String, String)>,
}

/// Stdin handle backed by a dedicated writer thread with a bounded write
/// deadline so a wedged child pipe never deadlocks callers.
#[derive(Clone)]
pub struct TimeoutStdin {
    sender: Arc<Mutex<Option<mpsc::Sender<WriteRequest>>>>,
    closed: Arc<AtomicBool>,
    lent_grant: Arc<Mutex<Option<(String, String)>>>,
    timeout: Duration,
}

impl TimeoutStdin {
    pub fn new(sender: mpsc::Sender<WriteRequest>, timeout: Duration) -> Self {
        Self::new_with_closed(sender, timeout, Arc::new(AtomicBool::new(false)))
    }

    fn new_with_closed(
        sender: mpsc::Sender<WriteRequest>,
        timeout: Duration,
        closed: Arc<AtomicBool>,
    ) -> Self {
        Self {
            sender: Arc::new(Mutex::new(Some(sender))),
            closed,
            lent_grant: Arc::new(Mutex::new(None)),
            timeout,
        }
    }

    pub fn set_lent_grant(&self, grant: Option<(String, String)>) {
        *self.lent_grant.lock().unwrap_or_else(|e| e.into_inner()) = grant;
    }

    pub fn write_json(&self, frame: &Value) -> std::io::Result<()> {
        self.write_json_guarded(frame, None)
    }

    /// Serialize `frame` and write it nonblockingly under the in-process
    /// delivery fence, cancelling immediately if stdin is closed/retired or
    /// times out so Stop fences ordinary prompts before publishing `Aborted`.
    pub fn write_json_cancellable(&self, frame: &Value) -> std::io::Result<()> {
        self.write_json_guarded_with_cancel(frame, None, Some(Arc::clone(&self.closed)))
    }

    /// Serialize `frame` and write it on the stdin writer thread, optionally
    /// enforcing live Portfolio Manager verification under `lock_portfolio_delivery()`
    /// inside the writer thread itself (and cancelling if the caller times out).
    pub fn write_json_guarded(
        &self,
        frame: &Value,
        portfolio_manager_target: Option<(&str, &str)>,
    ) -> std::io::Result<()> {
        self.write_json_guarded_with_cancel(frame, portfolio_manager_target, None)
    }

    pub fn write_json_guarded_with_cancel(
        &self,
        frame: &Value,
        portfolio_manager_target: Option<(&str, &str)>,
        driver_cancelled: Option<Arc<AtomicBool>>,
    ) -> std::io::Result<()> {
        let mut bytes = serde_json::to_vec(frame)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        bytes.push(b'\n');
        self.write_bytes_guarded_with_cancel(bytes, portfolio_manager_target, driver_cancelled)
    }

    pub fn write_bytes(&self, bytes: Vec<u8>) -> std::io::Result<()> {
        self.write_bytes_guarded_with_cancel(bytes, None, None)
    }

    pub fn write_bytes_guarded(
        &self,
        bytes: Vec<u8>,
        portfolio_manager_target: Option<(&str, &str)>,
    ) -> std::io::Result<()> {
        self.write_bytes_guarded_with_cancel(bytes, portfolio_manager_target, None)
    }

    pub fn write_bytes_guarded_with_cancel(
        &self,
        bytes: Vec<u8>,
        portfolio_manager_target: Option<(&str, &str)>,
        driver_cancelled: Option<Arc<AtomicBool>>,
    ) -> std::io::Result<()> {
        let tx = self
            .sender
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Provider stdin closed")
            })?;
        let (reply_tx, reply_rx) = mpsc::channel();
        let cancelled = Arc::new(AtomicBool::new(false));
        let lent_grant = self
            .lent_grant
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        tx.send(WriteRequest {
            bytes,
            reply: reply_tx,
            portfolio_manager_target: portfolio_manager_target
                .map(|(sid, tid)| (sid.to_string(), tid.to_string())),
            cancelled: Arc::clone(&cancelled),
            driver_cancelled,
            lent_grant,
        })
        .map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::BrokenPipe, "Provider stdin closed")
        })?;
        match reply_rx.recv_timeout(self.timeout) {
            Ok(res) => res,
            Err(err) => {
                cancelled.store(true, Ordering::Release);
                Err(std::io::Error::new(
                    if err == mpsc::RecvTimeoutError::Timeout {
                        std::io::ErrorKind::TimedOut
                    } else {
                        std::io::ErrorKind::BrokenPipe
                    },
                    "Provider stdin write timed out or closed",
                ))
            }
        }
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.sender.lock().unwrap_or_else(|e| e.into_inner()).take();
    }
}

#[cfg(unix)]
struct NonblockingGuard {
    fd: std::os::unix::io::RawFd,
}

#[cfg(unix)]
impl Drop for NonblockingGuard {
    fn drop(&mut self) {
        let _ = set_nonblocking(self.fd, false);
    }
}

/// Write `bytes` to a Unix stdin pipe using nonblocking `write(2)` syscalls,
/// acquiring `lock_portfolio_delivery()` + `verify_live_portfolio_manager_locked`
/// ONLY around each individual nonblocking write attempt (never across sleeps
/// or blocked pipe waits). Returns `(result, non_fatal_refusal)`.
///
/// - If cancelled or authorization is revoked before any byte is written
///   (`offset == 0`), returns `non_fatal_refusal = true` so the pipe stays open.
/// - If cancelled or authorization is revoked after a partial write (`offset > 0`),
///   returns `non_fatal_refusal = false` so the writer thread breaks and closes
///   stdin immediately, safely retiring the partial frame.
#[cfg(any(unix, windows))]
struct GuardedWriteOpts<'a> {
    portfolio_manager_target: Option<(&'a str, &'a str)>,
    lent_grant: Option<(&'a str, &'a str)>,
    cancelled: &'a AtomicBool,
    driver_cancelled: Option<&'a AtomicBool>,
    retired: &'a AtomicBool,
    timeout: Duration,
}

#[cfg(unix)]
fn write_guarded_nonblocking(
    file: &mut std::fs::File,
    bytes: &[u8],
    opts: &GuardedWriteOpts<'_>,
) -> (std::io::Result<()>, bool) {
    use std::os::unix::io::AsRawFd;

    let fd = file.as_raw_fd();
    if let Err(err) = set_nonblocking(fd, true) {
        return (Err(err), true);
    }
    let _restore = NonblockingGuard { fd };
    let deadline = Instant::now() + opts.timeout;
    let mut offset = 0usize;
    let is_cancelled = || {
        opts.cancelled.load(Ordering::Acquire)
            || opts.driver_cancelled.is_some_and(|flag| flag.load(Ordering::Acquire))
            || opts.retired.load(Ordering::Acquire)
            || Instant::now() >= deadline
    };
    let grant_revoked = || {
        opts.lent_grant.is_some_and(|(provider, grant_id)| {
            !crate::remote::auth_relay::is_lent_grant_active_fast(provider, grant_id)
        })
    };

    while offset < bytes.len() {
        if is_cancelled() {
            return (
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Provider stdin write timed out, cancelled, or retired before completion",
                )),
                offset == 0,
            );
        }
        if grant_revoked() {
            return (
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Temporary lent credential has expired or been revoked",
                )),
                offset == 0,
            );
        }
        let step = if let Some((session_id, tab_id)) = opts.portfolio_manager_target {
            let pm = crate::store::workstreams::lock_portfolio_delivery().and_then(|guard| {
                crate::store::workstreams::verify_live_portfolio_manager_tab_locked(
                    session_id, tab_id,
                )?;
                Ok(guard)
            });
            match pm {
                Ok(_pm_guard) => {
                    let _write_fence = crate::store::workstreams::lock_in_proc_delivery();
                    if grant_revoked() {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "Temporary lent credential has expired or been revoked",
                        ))
                    } else if is_cancelled() {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "Provider stdin write timed out, cancelled, or retired before completion",
                        ))
                    } else {
                        file.write(&bytes[offset..])
                    }
                }
                Err(err) => Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    err.to_string(),
                )),
            }
        } else {
            let _delivery_fence = crate::store::workstreams::lock_in_proc_delivery();
            if grant_revoked() {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Temporary lent credential has expired or been revoked",
                ))
            } else if is_cancelled() {
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Provider stdin write timed out, cancelled, or retired before completion",
                ))
            } else {
                file.write(&bytes[offset..])
            }
        };
        match step {
            Ok(0) => {
                return (
                    Err(std::io::Error::new(
                        std::io::ErrorKind::WriteZero,
                        "Provider stdin closed during guarded write",
                    )),
                    false,
                );
            }
            Ok(n) => {
                offset += n;
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::TimedOut
                ) =>
            {
                return (Err(err), offset == 0);
            }
            Err(err) => return (Err(err), false),
        }
    }
    (Ok(()), false)
}

/// Windows counterpart to [`write_guarded_nonblocking`]: uses `PIPE_NOWAIT`
/// via [`crate::harness::host::try_write_pipe_nowait`] with per-attempt
/// Portfolio Manager verification, bounded deadline/cancellation checks, and
/// safe partial-frame retirement (`non_fatal_refusal = offset == 0`).
///
/// The pipe stays in no-wait mode. Windows refuses to change a pipe's mode
/// while the child has input it has not read (`ERROR_PIPE_BUSY`), so putting
/// it back after each frame failed the next one sent to a child that was still
/// starting. Every write to this pipe is therefore a no-wait one:
/// [`write_plain_nonblocking_windows`] is the one without these checks.
#[cfg(windows)]
fn write_guarded_nonblocking_windows(
    stdin: &std::process::ChildStdin,
    bytes: &[u8],
    opts: &GuardedWriteOpts<'_>,
) -> (std::io::Result<()>, bool) {
    let deadline = Instant::now() + opts.timeout;
    let mut offset = 0usize;
    let is_cancelled = || {
        opts.cancelled.load(Ordering::Acquire)
            || opts.driver_cancelled.is_some_and(|flag| flag.load(Ordering::Acquire))
            || opts.retired.load(Ordering::Acquire)
            || Instant::now() >= deadline
    };
    let grant_revoked = || {
        opts.lent_grant.is_some_and(|(provider, grant_id)| {
            !crate::remote::auth_relay::is_lent_grant_active_fast(provider, grant_id)
        })
    };
    let is_aborted = || grant_revoked() || is_cancelled();

    while offset < bytes.len() {
        if is_cancelled() {
            return (
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Provider stdin write timed out, cancelled, or retired before completion",
                )),
                offset == 0,
            );
        }
        if grant_revoked() {
            return (
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Temporary lent credential has expired or been revoked",
                )),
                offset == 0,
            );
        }
        let step = if let Some((session_id, tab_id)) = opts.portfolio_manager_target {
            let pm = crate::store::workstreams::lock_portfolio_delivery().and_then(|guard| {
                crate::store::workstreams::verify_live_portfolio_manager_tab_locked(
                    session_id, tab_id,
                )?;
                Ok(guard)
            });
            match pm {
                Ok(_pm_guard) => {
                    let _write_fence = crate::store::workstreams::lock_in_proc_delivery();
                    if grant_revoked() {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "Temporary lent credential has expired or been revoked",
                        ))
                    } else if is_cancelled() {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "Provider stdin write timed out, cancelled, or retired before completion",
                        ))
                    } else {
                        crate::harness::host::try_write_pipe_nowait_cancellable(
                            stdin,
                            &bytes[offset..],
                            is_aborted,
                        )
                    }
                }
                Err(err) => Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    err.to_string(),
                )),
            }
        } else {
            let _delivery_fence = crate::store::workstreams::lock_in_proc_delivery();
            if grant_revoked() {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Temporary lent credential has expired or been revoked",
                ))
            } else if is_cancelled() {
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Provider stdin write timed out, cancelled, or retired before completion",
                ))
            } else {
                crate::harness::host::try_write_pipe_nowait_cancellable(
                    stdin,
                    &bytes[offset..],
                    is_aborted,
                )
            }
        };
        match step {
            Ok(0) => {
                return (
                    Err(std::io::Error::new(
                        std::io::ErrorKind::WriteZero,
                        "Provider stdin closed during guarded write",
                    )),
                    false,
                );
            }
            Ok(n) => {
                offset += n;
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::TimedOut
                ) =>
            {
                return (Err(err), offset == 0);
            }
            Err(err) => return (Err(err), false),
        }
    }
    (Ok(()), false)
}

/// Write a frame that needs no delivery check, waiting for the child to make
/// room for it. It takes no delivery fence: its callers may hold one. A frame
/// whose caller gave up is dropped only while none of it is written, so what
/// the child reads is never cut in the middle.
#[cfg(windows)]
fn write_plain_nonblocking_windows(
    stdin: &std::process::ChildStdin,
    bytes: &[u8],
    cancelled: &AtomicBool,
    retired: &AtomicBool,
) -> (std::io::Result<()>, bool) {
    let mut offset = 0usize;
    while offset < bytes.len() {
        if retired.load(Ordering::Acquire) || (offset == 0 && cancelled.load(Ordering::Acquire)) {
            return (
                Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "Provider stdin write cancelled or retired before completion",
                )),
                offset == 0,
            );
        }
        match crate::harness::host::try_write_pipe_nowait(stdin, &bytes[offset..]) {
            Ok(n) => offset += n,
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) => return (Err(err), false),
        }
    }
    (Ok(()), false)
}

/// Spawn a child process with retry on Unix `ETXTBSY`.
#[cfg(unix)]
pub fn spawn_command_resilient(command: &mut Command) -> std::io::Result<Child> {
    const ATTEMPTS: u32 = 5;
    for attempt in 1..ATTEMPTS {
        match command.spawn() {
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => {
                thread::sleep(Duration::from_millis(25 * attempt as u64));
            }
            settled => return settled,
        }
    }
    command.spawn()
}

#[cfg(not(unix))]
pub fn spawn_command_resilient(command: &mut Command) -> std::io::Result<Child> {
    command.spawn()
}

/// Freeze gate pausing stdin writes, stdout/stderr pipe reads, and child
/// reaping while a live structured child's pipe FDs are duplicated for `exec()`.
#[cfg(unix)]
#[derive(Default)]
struct StdioHold {
    state: Mutex<StdioHoldState>,
    changed: Condvar,
}

#[cfg(unix)]
#[derive(Default)]
struct StdioHoldState {
    frozen: bool,
    active_ops: usize,
}

#[cfg(unix)]
struct StdioOpGuard<'a>(&'a StdioHold);

#[cfg(unix)]
impl Drop for StdioOpGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.active_ops = guard.active_ops.saturating_sub(1);
        if guard.active_ops == 0 {
            self.0.changed.notify_all();
        }
    }
}

#[cfg(unix)]
impl StdioHold {
    fn new_frozen() -> Self {
        Self {
            state: Mutex::new(StdioHoldState {
                frozen: true,
                active_ops: 0,
            }),
            changed: Condvar::new(),
        }
    }

    fn try_enter(&self) -> Option<StdioOpGuard<'_>> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.frozen {
            return None;
        }
        guard.active_ops += 1;
        Some(StdioOpGuard(self))
    }

    fn wait_thawed(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while guard.frozen {
            guard = self.changed.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }

    fn freeze_and_wait(&self, deadline: Instant) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.frozen = true;
        while guard.active_ops > 0 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                guard.frozen = false;
                self.changed.notify_all();
                return false;
            }
            guard = self
                .changed
                .wait_timeout(guard, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        true
    }

    fn thaw(&self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.frozen = false;
        self.changed.notify_all();
    }
}

/// Duplicated pipe descriptors and in-flight partial buffers captured from a
/// live structured child during Unix `exec()` handover preparation.
#[cfg(unix)]
pub struct FrozenStdioPipes {
    pub pid: u32,
    pub stdin: OwnedFd,
    pub stdout: OwnedFd,
    pub stderr: OwnedFd,
    pub pending_stdout: Vec<u8>,
    pub stderr_tail: Vec<u8>,
}

/// Inherited pipe descriptors handed to [`StdioChild::adopt`] after `exec()`.
#[cfg(unix)]
pub struct AdoptedStdioPipes {
    pub pid: u32,
    pub stdin: OwnedFd,
    pub stdout: OwnedFd,
    pub stderr: OwnedFd,
    pub pending_stdout: Vec<u8>,
    pub stderr_tail: Vec<u8>,
}

/// Completion summary produced by a forward-compatible `drain_only` pipe drain.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DrainOutcome {
    pub pid: u32,
    pub exit_code: Option<i32>,
    pub stdout_bytes: usize,
    pub stderr_bytes: usize,
}

/// Handle to a background `drain_only` child whose inherited pipes are being
/// drained cleanly to EOF and reaped without sending any termination signal.
#[cfg(unix)]
#[derive(Clone)]
pub struct DrainOnlyHandle {
    pub pid: u32,
    state: Arc<(Mutex<Option<DrainOutcome>>, Condvar)>,
}

#[cfg(unix)]
impl DrainOnlyHandle {
    /// Returns `true` while the child is still running or draining to EOF.
    pub fn is_active(&self) -> bool {
        self.state
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none()
    }

    /// Snapshot outcome once finished, without blocking.
    pub fn outcome(&self) -> Option<DrainOutcome> {
        self.state
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// Block up to `timeout` waiting for the drained child to finish and be reaped.
    pub fn wait_timeout(&self, timeout: Duration) -> Option<DrainOutcome> {
        let deadline = Instant::now() + timeout;
        let mut guard = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        while guard.is_none() {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            guard = self
                .state
                .1
                .wait_timeout(guard, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        guard.clone()
    }
}

/// Drain an inherited structured child's stdout and stderr pipes cleanly to
/// EOF and reap it via `waitpid` without sending any kill signal.
///
/// Used by forward-compatible `drain_only` fallback mode when an unknown or
/// newer handover record schema is encountered after `exec()`.
#[cfg(unix)]
pub fn spawn_drain_only<F>(
    pid: u32,
    stdin: OwnedFd,
    stdout: OwnedFd,
    stderr: OwnedFd,
    on_done: F,
) -> anyhow::Result<DrainOnlyHandle>
where
    F: FnOnce(&DrainOutcome) + Send + 'static,
{
    // Close stdin cleanly (no signal) so a child awaiting further input exits
    // after completing its active turn, while stdout/stderr drain to EOF.
    drop(stdin);
    let _ = set_nonblocking(stdout.as_raw_fd(), false);
    let _ = set_nonblocking(stderr.as_raw_fd(), false);

    let state: Arc<(Mutex<Option<DrainOutcome>>, Condvar)> =
        Arc::new((Mutex::new(None), Condvar::new()));
    let state_done = Arc::clone(&state);

    thread::Builder::new()
        .name(format!("tx-structured-drain-{pid}"))
        .spawn(move || {
            let mut out_file = std::fs::File::from(stdout);
            let mut err_file = std::fs::File::from(stderr);
            let err_thread = thread::Builder::new()
                .name(format!("tx-structured-drain-err-{pid}"))
                .spawn(move || drain_file_to_eof(&mut err_file));
            let stdout_bytes = drain_file_to_eof(&mut out_file);
            let stderr_bytes = err_thread
                .ok()
                .and_then(|handle| handle.join().ok())
                .unwrap_or(0);
            let exit_code = reap_adopted_pid(pid);
            let outcome = DrainOutcome {
                pid,
                exit_code,
                stdout_bytes,
                stderr_bytes,
            };
            on_done(&outcome);
            let (lock, cvar) = &*state_done;
            *lock.lock().unwrap_or_else(|e| e.into_inner()) = Some(outcome);
            cvar.notify_all();
        })?;

    Ok(DrainOnlyHandle { pid, state })
}

#[cfg(unix)]
fn drain_file_to_eof(file: &mut std::fs::File) -> usize {
    let mut total = 0usize;
    let mut buf = [0u8; 8192];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => total = total.saturating_add(n),
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    total
}

#[cfg(unix)]
fn set_nonblocking(fd: RawFd, nonblocking: bool) -> std::io::Result<()> {
    // SAFETY: F_GETFL/F_SETFL operate strictly on the open descriptor's status flags.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let next = if nonblocking {
            flags | libc::O_NONBLOCK
        } else {
            flags & !libc::O_NONBLOCK
        };
        if libc::fcntl(fd, libc::F_SETFL, next) < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(unix)]
fn poll_readable(fd: RawFd) -> std::io::Result<()> {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        // SAFETY: `pfd` is a valid stack-allocated pollfd for 1 descriptor.
        let rc = unsafe { libc::poll(&mut pfd, 1, -1) };
        if rc >= 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.kind() != std::io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

#[cfg(unix)]
fn wait_exited_unreaped(pid: u32) {
    #[allow(clippy::unnecessary_cast)]
    let id = pid as libc::id_t;
    loop {
        // SAFETY: zeroed siginfo_t is valid; WNOWAIT leaves child waitable.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        if unsafe { libc::waitid(libc::P_PID, id, &mut info, libc::WEXITED | libc::WNOWAIT) } == 0
        {
            return;
        }
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return;
        }
    }
}

#[cfg(unix)]
fn adopted_pid_alive(pid: u32) -> bool {
    #[allow(clippy::unnecessary_cast)]
    let id = pid as libc::id_t;
    loop {
        // SAFETY: zeroed siginfo_t is valid; WNOHANG | WNOWAIT queries state without reaping.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::waitid(
                libc::P_PID,
                id,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if rc == 0 {
            // SAFETY: waitid initialized the siginfo union's child fields.
            // `si_pid() == 0` indicates the child has not transitioned to exited yet.
            return unsafe { info.si_pid() } == 0;
        }
        if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return false;
    }
}

#[cfg(unix)]
fn reap_adopted_pid(pid: u32) -> Option<i32> {
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return None;
    };
    loop {
        let mut status: libc::c_int = 0;
        // SAFETY: waitpid reaps this process's own child `raw_pid`.
        let rc = unsafe { libc::waitpid(raw_pid, &mut status, 0) };
        if rc == raw_pid {
            return if libc::WIFEXITED(status) {
                Some(libc::WEXITSTATUS(status))
            } else if libc::WIFSIGNALED(status) {
                Some(128 + libc::WTERMSIG(status))
            } else {
                None
            };
        }
        if rc < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return None;
    }
}

#[cfg(unix)]
fn try_reap_adopted_pid(pid: u32) -> Option<Option<i32>> {
    let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
        return Some(None);
    };
    loop {
        let mut status: libc::c_int = 0;
        // SAFETY: WNOHANG non-blockingly checks/reaps this process's own child.
        let rc = unsafe { libc::waitpid(raw_pid, &mut status, libc::WNOHANG) };
        if rc == 0 {
            return None;
        }
        if rc == raw_pid {
            return Some(if libc::WIFEXITED(status) {
                Some(libc::WEXITSTATUS(status))
            } else if libc::WIFSIGNALED(status) {
                Some(128 + libc::WTERMSIG(status))
            } else {
                None
            });
        }
        if rc < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
            continue;
        }
        return Some(None);
    }
}

/// Extract an exit code from a process `ExitStatus`, mapping Unix termination
/// signals (including SIGKILL / OOM kill) to the conventional `128 + signal`.
fn exit_status_code(status: std::process::ExitStatus) -> Option<i32> {
    if let Some(code) = status.code() {
        return Some(code);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return Some(128 + sig);
        }
    }
    None
}

/// Resolve the exit code reported to `on_exit`: app-initiated retirement reports
/// `None` (no provider error), while an unretired exit with no OS code still
/// reports a non-zero sentinel so any open turn ends as failed instead of hanging.
pub(crate) fn resolved_exit_code(retired: bool, raw_code: Option<i32>) -> Option<i32> {
    if retired {
        None
    } else {
        raw_code.or(Some(-1))
    }
}

enum ChildOwner {
    Spawned(Child),
    #[cfg(unix)]
    Adopted {
        pid: u32,
        reaped: bool,
        exit_code: Option<i32>,
    },
}

impl ChildOwner {
    fn is_alive(&mut self) -> bool {
        match self {
            Self::Spawned(child) => matches!(child.try_wait(), Ok(None)),
            #[cfg(unix)]
            Self::Adopted { pid, reaped, .. } => !*reaped && adopted_pid_alive(*pid),
        }
    }

    fn try_reap(&mut self) -> bool {
        match self {
            Self::Spawned(child) => matches!(child.try_wait(), Ok(Some(_))),
            #[cfg(unix)]
            Self::Adopted {
                pid,
                reaped,
                exit_code,
            } => {
                if *reaped {
                    return true;
                }
                if let Some(code) = try_reap_adopted_pid(*pid) {
                    *reaped = true;
                    *exit_code = code;
                    true
                } else {
                    false
                }
            }
        }
    }

    fn wait_code(&mut self) -> Option<i32> {
        match self {
            Self::Spawned(child) => child.wait().ok().and_then(exit_status_code),
            #[cfg(unix)]
            Self::Adopted {
                pid,
                reaped,
                exit_code,
            } => {
                if *reaped {
                    return *exit_code;
                }
                let code = reap_adopted_pid(*pid);
                *reaped = true;
                *exit_code = code;
                code
            }
        }
    }

    fn kill_and_wait(&mut self) {
        match self {
            Self::Spawned(child) => {
                let _ = child.kill();
                let _ = child.wait();
            }
            #[cfg(unix)]
            Self::Adopted {
                pid,
                reaped,
                exit_code,
            } => {
                if !*reaped {
                    let _ = unsafe { libc::kill(*pid as libc::pid_t, libc::SIGKILL) };
                    let code = reap_adopted_pid(*pid);
                    *reaped = true;
                    *exit_code = code;
                }
            }
        }
    }
}

/// Scoped RAII guard ensuring a newly spawned or adopted child process is
/// cleanly killed and reaped if stdio setup (nonblocking fcntl or reader/writer
/// thread creation) fails mid-initialization. Disarmed only after all required
/// threads have spawned successfully.
struct InitCleanupGuard {
    pid: u32,
    child: Arc<Mutex<ChildOwner>>,
    #[cfg(unix)]
    hold: Arc<StdioHold>,
    armed: bool,
}

impl InitCleanupGuard {
    #[cfg(unix)]
    fn new(pid: u32, child: Arc<Mutex<ChildOwner>>, hold: Arc<StdioHold>) -> Self {
        Self {
            pid,
            child,
            hold,
            armed: true,
        }
    }

    #[cfg(not(unix))]
    fn new(pid: u32, child: Arc<Mutex<ChildOwner>>) -> Self {
        Self {
            pid,
            child,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for InitCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        #[cfg(unix)]
        self.hold.thaw();
        reap_child_process(
            &self.child,
            self.pid,
            Duration::from_millis(50),
            Duration::from_millis(200),
        );
    }
}

/// Managed stdio child process with non-blocking NDJSON stdout line channel,
/// bounded stderr tail, and timeout-protected stdin writer.
pub struct StdioChild {
    pub pid: u32,
    pub stdin: TimeoutStdin,
    pub stderr_tail: Arc<Mutex<Vec<u8>>>,
    child: Arc<Mutex<ChildOwner>>,
    /// Set once the app closes the child itself (`retire`, `retire_sync`):
    /// its exit is then not the agent failing, whatever code the operating
    /// system gives the ended process (Windows always gives 1).
    retired: Arc<AtomicBool>,
    /// Retained OS sandbox RAII resources (Seatbelt `.sb` profile / Linux
    /// seccomp pipe) kept alive for the full lifetime of this child handle.
    _sandbox_guard: Option<crate::os_sandbox::SandboxGuard>,
    #[cfg(unix)]
    hold: Arc<StdioHold>,
    #[cfg(unix)]
    stdin_file: Arc<Mutex<Option<std::fs::File>>>,
    #[cfg(unix)]
    stdout_file: Arc<Mutex<Option<std::fs::File>>>,
    #[cfg(unix)]
    stderr_file: Arc<Mutex<Option<std::fs::File>>>,
    #[cfg(unix)]
    pending_stdout: Arc<Mutex<Vec<u8>>>,
    #[cfg(unix)]
    stdout_eof: Arc<AtomicBool>,
}

impl StdioChild {
    /// Spawn `command` with piped stdin/stdout/stderr and deliver stdout lines
    /// to `on_line`, calling `on_exit` when stdout reaches EOF.
    pub fn spawn<F, E>(
        command: &mut Command,
        on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        Self::spawn_with_guard(command, None, on_line, on_exit)
    }

    /// Spawn `command` with piped stdio while retaining `sandbox_guard` inside
    /// the returned [`StdioChild`] for the child's lifetime.
    pub fn spawn_with_guard<F, E>(
        command: &mut Command,
        sandbox_guard: Option<crate::os_sandbox::SandboxGuard>,
        on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        Self::spawn_inner(command, sandbox_guard, false, on_line, on_exit)
    }

    /// Variant of [`Self::spawn_with_guard`] that starts reader/writer I/O
    /// behind a closed gate on Unix until [`Self::resume_io`] is called, so
    /// callers can populate `stdin_slot` or listener tables before any stdout
    /// frame is dispatched.
    pub fn spawn_paused_with_guard<F, E>(
        command: &mut Command,
        sandbox_guard: Option<crate::os_sandbox::SandboxGuard>,
        on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        Self::spawn_inner(command, sandbox_guard, true, on_line, on_exit)
    }

    fn spawn_inner<F, E>(
        command: &mut Command,
        mut sandbox_guard: Option<crate::os_sandbox::SandboxGuard>,
        start_paused: bool,
        on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Reset any blocked signal mask inherited from the parent runtime
            // so child processes never hang with blocked SIGCHLD/SIGINT, and
            // place the child in its own process group so teardown reaps both
            // the child and any helper processes it spawned.
            unsafe {
                command.pre_exec(|| {
                    let mut empty: libc::sigset_t = std::mem::zeroed();
                    libc::sigemptyset(&mut empty);
                    libc::sigprocmask(libc::SIG_SETMASK, &empty, std::ptr::null_mut());
                    let _ = libc::setpgid(0, 0);
                    Ok(())
                });
            }
        }

        let mut child = spawn_command_resilient(command)
            .with_context(|| format!("spawn {}", command.get_program().to_string_lossy()))?;
        if let Some(ref mut guard) = sandbox_guard {
            guard.on_child_spawned();
        }
        let pid = child.id();
        #[cfg(unix)]
        crate::agents_left::started(pid);
        let (raw_stdin, raw_stdout, raw_stderr) =
            match (child.stdin.take(), child.stdout.take(), child.stderr.take()) {
                (Some(i), Some(o), Some(e)) => (i, o, e),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    anyhow::bail!("failed to capture provider stdio handles");
                }
            };

        #[cfg(unix)]
        {
            Self::start_unix(
                pid,
                ChildOwner::Spawned(child),
                std::fs::File::from(OwnedFd::from(raw_stdin)),
                std::fs::File::from(OwnedFd::from(raw_stdout)),
                std::fs::File::from(OwnedFd::from(raw_stderr)),
                Vec::new(),
                Vec::new(),
                sandbox_guard,
                start_paused,
                on_line,
                on_exit,
            )
        }
        #[cfg(not(unix))]
        {
            let _ = start_paused;
            Self::start_non_unix(
                pid,
                child,
                raw_stdin,
                raw_stdout,
                raw_stderr,
                sandbox_guard,
                on_line,
                on_exit,
            )
        }
    }

    /// Re-attach to a live structured child whose pipe descriptors survived
    /// an in-place Unix `exec()` handover.
    #[cfg(unix)]
    pub fn adopt<F, E>(
        pipes: AdoptedStdioPipes,
        on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        Self::start_unix(
            pipes.pid,
            ChildOwner::Adopted {
                pid: pipes.pid,
                reaped: false,
                exit_code: None,
            },
            std::fs::File::from(pipes.stdin),
            std::fs::File::from(pipes.stdout),
            std::fs::File::from(pipes.stderr),
            pipes.pending_stdout,
            pipes.stderr_tail,
            None,
            false,
            on_line,
            on_exit,
        )
    }

    /// Re-attach to a live structured child behind a closed I/O gate so the
    /// caller can finish installing `stdin_slot`, listeners, sessions, and
    /// pending request tables before calling [`Self::resume_io`].
    #[cfg(unix)]
    pub fn adopt_paused<F, E>(
        pipes: AdoptedStdioPipes,
        on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        Self::start_unix(
            pipes.pid,
            ChildOwner::Adopted {
                pid: pipes.pid,
                reaped: false,
                exit_code: None,
            },
            std::fs::File::from(pipes.stdin),
            std::fs::File::from(pipes.stdout),
            std::fs::File::from(pipes.stderr),
            pipes.pending_stdout,
            pipes.stderr_tail,
            None,
            true,
            on_line,
            on_exit,
        )
    }

    /// Open the initial pause gate installed by [`Self::adopt_paused`] or
    /// [`Self::spawn_paused_with_guard`] so buffered frames and live pipe I/O
    /// begin flowing.
    pub fn resume_io(&self) {
        #[cfg(unix)]
        self.hold.thaw();
    }

    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    fn start_unix<F, E>(
        pid: u32,
        owner: ChildOwner,
        stdin_handle: std::fs::File,
        stdout_handle: std::fs::File,
        stderr_handle: std::fs::File,
        initial_pending_stdout: Vec<u8>,
        initial_stderr_tail: Vec<u8>,
        sandbox_guard: Option<crate::os_sandbox::SandboxGuard>,
        start_paused: bool,
        mut on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let hold = Arc::new(if start_paused {
            StdioHold::new_frozen()
        } else {
            StdioHold::default()
        });
        let child_arc = Arc::new(Mutex::new(owner));
        let mut cleanup_guard = InitCleanupGuard::new(pid, Arc::clone(&child_arc), Arc::clone(&hold));

        let _ = set_nonblocking(stdin_handle.as_raw_fd(), false);
        set_nonblocking(stdout_handle.as_raw_fd(), true)
            .context("set structured stdout nonblocking")?;
        set_nonblocking(stderr_handle.as_raw_fd(), true)
            .context("set structured stderr nonblocking")?;

        let stdout_raw_fd = stdout_handle.as_raw_fd();
        let stderr_raw_fd = stderr_handle.as_raw_fd();

        let stdin_file = Arc::new(Mutex::new(Some(stdin_handle)));
        let stdout_file = Arc::new(Mutex::new(Some(stdout_handle)));
        let stderr_file = Arc::new(Mutex::new(Some(stderr_handle)));
        let pending_stdout = Arc::new(Mutex::new(initial_pending_stdout));
        let stderr_tail = Arc::new(Mutex::new(initial_stderr_tail));
        let stdout_eof = Arc::new(AtomicBool::new(false));
        let retired = Arc::new(AtomicBool::new(false));

        let (write_tx, write_rx) = mpsc::channel::<WriteRequest>();
        {
            let hold_stdin = Arc::clone(&hold);
            let stdin_slot = Arc::clone(&stdin_file);
            let retired_for_writer = Arc::clone(&retired);
            thread::Builder::new()
                .name(format!("tx-structured-stdin-{pid}"))
                .spawn(move || {
                    while let Ok(req) = write_rx.recv() {
                        let op = loop {
                            if let Some(op) = hold_stdin.try_enter() {
                                break op;
                            }
                            hold_stdin.wait_thawed();
                        };
                        let mut non_fatal_refusal = false;
                        let res = if req.cancelled.load(Ordering::Acquire)
                            || req.driver_cancelled.as_deref().is_some_and(|flag| flag.load(Ordering::Acquire))
                            || retired_for_writer.load(Ordering::Acquire)
                        {
                            non_fatal_refusal = true;
                            Err(std::io::Error::new(
                                std::io::ErrorKind::TimedOut,
                                "Provider stdin write cancelled or retired before delivery",
                            ))
                        } else {
                            let mut guard = stdin_slot.lock().unwrap_or_else(|e| e.into_inner());
                            match guard.as_mut() {
                                Some(file) => {
                                    if req.portfolio_manager_target.is_some()
                                        || req.driver_cancelled.is_some()
                                        || req.lent_grant.is_some()
                                    {
                                        let pm_target = req
                                            .portfolio_manager_target
                                            .as_ref()
                                            .map(|(s, t)| (s.as_str(), t.as_str()));
                                        let lent_grant = req
                                            .lent_grant
                                            .as_ref()
                                            .map(|(p, g)| (p.as_str(), g.as_str()));
                                        let opts = GuardedWriteOpts {
                                            portfolio_manager_target: pm_target,
                                            lent_grant,
                                            cancelled: &req.cancelled,
                                            driver_cancelled: req.driver_cancelled.as_deref(),
                                            retired: &retired_for_writer,
                                            timeout: STDIN_WRITE_TIMEOUT,
                                        };
                                        let (res, non_fatal) =
                                            write_guarded_nonblocking(file, &req.bytes, &opts);
                                        non_fatal_refusal = non_fatal;
                                        res
                                    } else {
                                        file.write_all(&req.bytes).and_then(|_| file.flush())
                                    }
                                }
                                None => Err(std::io::Error::new(
                                    std::io::ErrorKind::BrokenPipe,
                                    "Provider stdin closed",
                                )),
                            }
                        };
                        drop(op);
                        let failed = res.is_err() && !non_fatal_refusal;
                        let _ = req.reply.send(res);
                        if failed {
                            break;
                        }
                    }
                    // Close the write end of stdin promptly when the channel drops.
                    let _ = stdin_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                })?;
        }

        {
            let hold_stderr = Arc::clone(&hold);
            let stderr_slot = Arc::clone(&stderr_file);
            let stderr_tail_writer = Arc::clone(&stderr_tail);
            thread::Builder::new()
                .name(format!("tx-structured-stderr-{pid}"))
                .spawn(move || {
                    let mut buf = [0u8; 4096];
                    loop {
                        let op = match hold_stderr.try_enter() {
                            Some(op) => op,
                            None => {
                                hold_stderr.wait_thawed();
                                continue;
                            }
                        };
                        let read_res = {
                            let mut guard = stderr_slot.lock().unwrap_or_else(|e| e.into_inner());
                            match guard.as_mut() {
                                Some(file) => file.read(&mut buf),
                                None => Ok(0),
                            }
                        };
                        match read_res {
                            Ok(0) => {
                                drop(op);
                                break;
                            }
                            Ok(n) => {
                                let mut tail =
                                    stderr_tail_writer.lock().unwrap_or_else(|e| e.into_inner());
                                tail.extend_from_slice(&buf[..n]);
                                let excess = tail.len().saturating_sub(STDERR_TAIL_BYTES);
                                if excess > 0 {
                                    tail.drain(..excess);
                                }
                                drop(op);
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {
                                drop(op);
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                                drop(op);
                                if poll_readable(stderr_raw_fd).is_err() {
                                    break;
                                }
                            }
                            Err(_) => {
                                drop(op);
                                break;
                            }
                        }
                    }
                    hold_stderr.wait_thawed();
                    let _ = stderr_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                })?;
        }

        {
            let hold_stdout = Arc::clone(&hold);
            let stdout_slot = Arc::clone(&stdout_file);
            let pending_for_reader = Arc::clone(&pending_stdout);
            let eof_flag = Arc::clone(&stdout_eof);
            let child_for_reader = Arc::clone(&child_arc);
            let tail_for_exit = Arc::clone(&stderr_tail);
            let retired_for_exit = Arc::clone(&retired);
            thread::Builder::new()
                .name(format!("tx-structured-stdout-{pid}"))
                .spawn(move || {
                    // Scan only newly appended bytes for newlines and shift `pending`
                    // once per read batch to avoid O(L^2) rescans on multi-MiB frames.
                    let drain_complete_lines = |pending: &mut Vec<u8>, scan_from: usize| -> Vec<String> {
                        let mut lines = Vec::new();
                        let mut line_start = 0usize;
                        let mut search_from = scan_from.min(pending.len());
                        while let Some(rel) = pending[search_from..].iter().position(|&b| b == b'\n') {
                            let nl = search_from + rel;
                            let slice = &pending[line_start..nl];
                            let trimmed_end = if slice.last() == Some(&b'\r') {
                                slice.len() - 1
                            } else {
                                slice.len()
                            };
                            if trimmed_end > 0 {
                                let line = String::from_utf8_lossy(&slice[..trimmed_end])
                                    .trim_end_matches(['\r', '\n'])
                                    .to_string();
                                if !line.is_empty() {
                                    lines.push(line);
                                }
                            }
                            line_start = nl + 1;
                            search_from = line_start;
                        }
                        if line_start > 0 {
                            pending.drain(..line_start);
                        }
                        lines
                    };

                    // Flush any complete lines carried in `initial_pending_stdout` first.
                    {
                        let op = loop {
                            if let Some(op) = hold_stdout.try_enter() {
                                break op;
                            }
                            hold_stdout.wait_thawed();
                        };
                        let initial_lines = {
                            let mut pending =
                                pending_for_reader.lock().unwrap_or_else(|e| e.into_inner());
                            drain_complete_lines(&mut pending, 0)
                        };
                        for line in initial_lines {
                            on_line(line);
                        }
                        drop(op);
                    }

                    let mut buf = [0u8; 8192];
                    loop {
                        let op = match hold_stdout.try_enter() {
                            Some(op) => op,
                            None => {
                                hold_stdout.wait_thawed();
                                continue;
                            }
                        };
                        let read_res = {
                            let mut guard = stdout_slot.lock().unwrap_or_else(|e| e.into_inner());
                            match guard.as_mut() {
                                Some(file) => file.read(&mut buf),
                                None => Ok(0),
                            }
                        };
                        match read_res {
                            Ok(0) => {
                                let trailing = {
                                    let mut pending = pending_for_reader
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if pending.is_empty() {
                                        None
                                    } else {
                                        let raw = std::mem::take(&mut *pending);
                                        let line = String::from_utf8_lossy(&raw)
                                            .trim_end_matches(['\r', '\n'])
                                            .to_string();
                                        (!line.is_empty()).then_some(line)
                                    }
                                };
                                if let Some(line) = trailing {
                                    on_line(line);
                                }
                                eof_flag.store(true, Ordering::SeqCst);
                                drop(op);
                                break;
                            }
                            Ok(n) => {
                                let lines = {
                                    let mut pending = pending_for_reader
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    let scan_from = pending.len();
                                    pending.extend_from_slice(&buf[..n]);
                                    drain_complete_lines(&mut pending, scan_from)
                                };
                                for line in lines {
                                    on_line(line);
                                }
                                drop(op);
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {
                                drop(op);
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                                drop(op);
                                if poll_readable(stdout_raw_fd).is_err() {
                                    eof_flag.store(true, Ordering::SeqCst);
                                    break;
                                }
                            }
                            Err(_) => {
                                eof_flag.store(true, Ordering::SeqCst);
                                drop(op);
                                break;
                            }
                        }
                    }

                    // Leave exited child unreaped while frozen for handover so
                    // the replacement runtime reaps it cleanly after `exec()`.
                    wait_exited_unreaped(pid);
                    hold_stdout.wait_thawed();
                    let _ = stdout_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                    let raw_code = child_for_reader
                        .lock()
                        .ok()
                        .and_then(|mut c| c.wait_code());
                    // Closed by the app: reported with no code so `on_exit` does not
                    // treat it as a provider failure. Any unretired exit (including a
                    // signal kill such as SIGKILL / OOM kill) reports a non-zero code.
                    let exit_code = resolved_exit_code(
                        retired_for_exit.load(Ordering::SeqCst),
                        raw_code,
                    );
                    let stderr_text = {
                        let tail = tail_for_exit.lock().unwrap_or_else(|e| e.into_inner());
                        String::from_utf8_lossy(&tail).trim().to_string()
                    };
                    on_exit(exit_code, stderr_text);
                })?;
        }

        cleanup_guard.disarm();

        Ok(Self {
            pid,
            stdin: TimeoutStdin::new_with_closed(write_tx, STDIN_WRITE_TIMEOUT, Arc::clone(&retired)),
            stderr_tail,
            child: child_arc,
            retired,
            _sandbox_guard: sandbox_guard,
            hold,
            stdin_file,
            stdout_file,
            stderr_file,
            pending_stdout,
            stdout_eof,
        })
    }

    #[cfg(all(test, unix))]
    fn start_unix_with_simulated_thread_spawn_error(
        pid: u32,
        owner: ChildOwner,
        stdin_handle: std::fs::File,
        stdout_handle: std::fs::File,
        stderr_handle: std::fs::File,
        simulate_failure: bool,
    ) -> anyhow::Result<Self> {
        let hold = Arc::new(StdioHold::default());
        let child_arc = Arc::new(Mutex::new(owner));
        let mut cleanup_guard =
            InitCleanupGuard::new(pid, Arc::clone(&child_arc), Arc::clone(&hold));

        let _ = set_nonblocking(stdin_handle.as_raw_fd(), false);
        set_nonblocking(stdout_handle.as_raw_fd(), true)
            .context("set structured stdout nonblocking")?;
        set_nonblocking(stderr_handle.as_raw_fd(), true)
            .context("set structured stderr nonblocking")?;

        let stdin_file = Arc::new(Mutex::new(Some(stdin_handle)));
        let _stdout_file = Arc::new(Mutex::new(Some(stdout_handle)));
        let _stderr_file = Arc::new(Mutex::new(Some(stderr_handle)));
        let (_write_tx, write_rx) = mpsc::channel::<WriteRequest>();
        {
            let hold_stdin = Arc::clone(&hold);
            let stdin_slot = Arc::clone(&stdin_file);
            thread::Builder::new()
                .name(format!("tx-structured-stdin-test-{pid}"))
                .spawn(move || {
                    while let Ok(req) = write_rx.recv() {
                        let op = loop {
                            if let Some(op) = hold_stdin.try_enter() {
                                break op;
                            }
                            hold_stdin.wait_thawed();
                        };
                        let res = {
                            let mut guard = stdin_slot.lock().unwrap_or_else(|e| e.into_inner());
                            match guard.as_mut() {
                                Some(file) => file.write_all(&req.bytes).and_then(|_| file.flush()),
                                None => Err(std::io::Error::new(
                                    std::io::ErrorKind::BrokenPipe,
                                    "Provider stdin closed",
                                )),
                            }
                        };
                        drop(op);
                        let _ = req.reply.send(res);
                    }
                    let _ = stdin_slot.lock().unwrap_or_else(|e| e.into_inner()).take();
                })?;
        }

        // Simulate stdout/stderr thread spawn failure before `cleanup_guard.disarm()`.
        if simulate_failure {
            anyhow::bail!("simulated thread spawn failure");
        }
        cleanup_guard.disarm();
        anyhow::bail!("unexpected non-failing test call")
    }

    #[cfg(not(unix))]
    #[allow(clippy::too_many_arguments)]
    fn start_non_unix<F, E>(
        pid: u32,
        child: Child,
        #[cfg_attr(windows, allow(unused_mut))] mut raw_stdin: std::process::ChildStdin,
        raw_stdout: std::process::ChildStdout,
        raw_stderr: std::process::ChildStderr,
        sandbox_guard: Option<crate::os_sandbox::SandboxGuard>,
        mut on_line: F,
        on_exit: E,
    ) -> anyhow::Result<Self>
    where
        F: FnMut(String) + Send + 'static,
        E: FnOnce(Option<i32>, String) + Send + 'static,
    {
        let child_arc = Arc::new(Mutex::new(ChildOwner::Spawned(child)));
        let mut cleanup_guard = InitCleanupGuard::new(pid, Arc::clone(&child_arc));
        let retired = Arc::new(AtomicBool::new(false));
        let retired_for_writer = Arc::clone(&retired);
        let (write_tx, write_rx) = mpsc::channel::<WriteRequest>();
        thread::Builder::new()
            .name(format!("tx-structured-stdin-{pid}"))
            .spawn(move || {
                while let Ok(req) = write_rx.recv() {
                    let (res, non_fatal_refusal) = if req.cancelled.load(Ordering::Acquire)
                        || req.driver_cancelled.as_deref().is_some_and(|flag| flag.load(Ordering::Acquire))
                        || retired_for_writer.load(Ordering::Acquire)
                    {
                        (
                            Err(std::io::Error::new(
                                std::io::ErrorKind::TimedOut,
                                "Provider stdin write cancelled or retired before delivery",
                            )),
                            true,
                        )
                    } else {
                        if req.portfolio_manager_target.is_some()
                            || req.driver_cancelled.is_some()
                            || req.lent_grant.is_some()
                        {
                            let pm_target = req
                                .portfolio_manager_target
                                .as_ref()
                                .map(|(s, t)| (s.as_str(), t.as_str()));
                            let lent_grant = req
                                .lent_grant
                                .as_ref()
                                .map(|(p, g)| (p.as_str(), g.as_str()));
                            #[cfg(windows)]
                            {
                                let opts = GuardedWriteOpts {
                                    portfolio_manager_target: pm_target,
                                    lent_grant,
                                    cancelled: &req.cancelled,
                                    driver_cancelled: req.driver_cancelled.as_deref(),
                                    retired: &retired_for_writer,
                                    timeout: STDIN_WRITE_TIMEOUT,
                                };
                                write_guarded_nonblocking_windows(&raw_stdin, &req.bytes, &opts)
                            }
                            #[cfg(not(windows))]
                            {
                                if pm_target.is_some() || lent_grant.is_some() {
                                    (
                                        Err(std::io::Error::new(
                                            std::io::ErrorKind::Unsupported,
                                            "Nonblocking guarded stdin is not available on this platform",
                                        )),
                                        true,
                                    )
                                } else {
                                    (raw_stdin.write_all(&req.bytes).and_then(|_| raw_stdin.flush()), false)
                                }
                            }
                        } else {
                            #[cfg(windows)]
                            {
                                write_plain_nonblocking_windows(
                                    &raw_stdin,
                                    &req.bytes,
                                    &req.cancelled,
                                    &retired_for_writer,
                                )
                            }
                            #[cfg(not(windows))]
                            {
                                (raw_stdin.write_all(&req.bytes).and_then(|_| raw_stdin.flush()), false)
                            }
                        }
                    };
                    let failed = res.is_err() && !non_fatal_refusal;
                    let _ = req.reply.send(res);
                    if failed {
                        break;
                    }
                }
            })?;

        let stderr_tail = Arc::new(Mutex::new(Vec::new()));
        let stderr_tail_writer = Arc::clone(&stderr_tail);
        thread::Builder::new()
            .name(format!("tx-structured-stderr-{pid}"))
            .spawn(move || {
                let mut reader = BufReader::new(raw_stderr);
                let mut buf = [0u8; 4096];
                while let Ok(n) = reader.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let mut tail = stderr_tail_writer.lock().unwrap_or_else(|e| e.into_inner());
                    tail.extend_from_slice(&buf[..n]);
                    let excess = tail.len().saturating_sub(STDERR_TAIL_BYTES);
                    if excess > 0 {
                        tail.drain(..excess);
                    }
                }
            })?;

        let child_for_reader = Arc::clone(&child_arc);
        let tail_for_exit = Arc::clone(&stderr_tail);
        let retired_for_exit = Arc::clone(&retired);
        thread::Builder::new()
            .name(format!("tx-structured-stdout-{pid}"))
            .spawn(move || {
                let mut reader = BufReader::new(raw_stdout);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf) {
                        Ok(0) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf)
                                .trim_end_matches(['\r', '\n'])
                                .to_string();
                            if !line.is_empty() {
                                on_line(line);
                            }
                        }
                        Err(_) => break,
                    }
                }
                let raw_code = child_for_reader
                    .lock()
                    .ok()
                    .and_then(|mut c| c.wait_code());
                // Closed by the app: reported with no code so `on_exit` does not
                // treat it as a provider failure. Any unretired exit (including a
                // signal kill such as SIGKILL / OOM kill) reports a non-zero code.
                let exit_code = resolved_exit_code(
                    retired_for_exit.load(Ordering::SeqCst),
                    raw_code,
                );
                let stderr_text = {
                    let tail = tail_for_exit.lock().unwrap_or_else(|e| e.into_inner());
                    String::from_utf8_lossy(&tail).trim().to_string()
                };
                on_exit(exit_code, stderr_text);
            })?;

        cleanup_guard.disarm();

        Ok(Self {
            pid,
            stdin: TimeoutStdin::new_with_closed(write_tx, STDIN_WRITE_TIMEOUT, Arc::clone(&retired)),
            stderr_tail,
            child: child_arc,
            retired,
            _sandbox_guard: sandbox_guard,
        })
    }

    /// Freeze stdin/stdout/stderr pipe I/O and duplicate the raw pipe FDs for
    /// Unix `exec()` handover without losing any unread or partial bytes.
    #[cfg(unix)]
    pub fn freeze_for_handover(&self, within: Duration) -> anyhow::Result<FrozenStdioPipes> {
        let deadline = Instant::now() + within;
        if !self.hold.freeze_and_wait(deadline) {
            anyhow::bail!("structured child {} did not pause pipe I/O in time", self.pid);
        }
        let result = (|| -> anyhow::Result<FrozenStdioPipes> {
            if self.stdout_eof.load(Ordering::SeqCst) || !self.is_alive() {
                anyhow::bail!("structured child {} is no longer alive", self.pid);
            }
            let stdin = self
                .stdin_file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .context("structured child stdin is already closed")?
                .try_clone()
                .context("duplicate structured child stdin")?
                .into();
            let stdout = self
                .stdout_file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .context("structured child stdout is already closed")?
                .try_clone()
                .context("duplicate structured child stdout")?
                .into();
            let stderr = self
                .stderr_file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .context("structured child stderr is already closed")?
                .try_clone()
                .context("duplicate structured child stderr")?
                .into();
            let pending_stdout = self
                .pending_stdout
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            let stderr_tail = self
                .stderr_tail
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            Ok(FrozenStdioPipes {
                pid: self.pid,
                stdin,
                stdout,
                stderr,
                pending_stdout,
                stderr_tail,
            })
        })();
        if result.is_err() {
            self.hold.thaw();
        }
        result
    }

    /// Resume pipe I/O after a handover is cancelled or `exec()` fails.
    #[cfg(unix)]
    pub fn thaw_after_handover(&self) {
        self.hold.thaw();
    }

    /// Send a graceful `SIGINT` on Unix to cancel an active turn if protocol
    /// interrupt is unsupported or unresponsive.
    pub fn send_interrupt_signal(&self) -> bool {
        #[cfg(unix)]
        {
            unsafe { libc::kill(self.pid as libc::pid_t, libc::SIGINT) == 0 }
        }
        #[cfg(not(unix))]
        {
            let _ = self;
            false
        }
    }

    /// Check whether the child process is still running.
    pub fn is_alive(&self) -> bool {
        let Ok(mut guard) = self.child.try_lock() else {
            return true;
        };
        guard.is_alive()
    }

    /// Gracefully retire the child: close stdin first, then wait briefly, then
    /// SIGTERM / SIGKILL the process group on a background thread so callers
    /// never stall.
    pub fn retire(&self) {
        self.retired.store(true, Ordering::SeqCst);
        #[cfg(unix)]
        self.hold.thaw();
        self.stdin.close();
        let child = Arc::clone(&self.child);
        let pid = self.pid;
        let _ = thread::Builder::new()
            .name(format!("tx-structured-retire-{pid}"))
            .spawn(move || {
                reap_child_process(&child, pid, Duration::from_millis(600), Duration::from_millis(800));
            });
    }

    /// Synchronously terminate and reap the child process (and its process
    /// group on Unix) within `grace`, guaranteeing zero orphan processes on
    /// runtime shutdown.
    pub fn retire_sync(&self, grace: Duration) {
        self.retired.store(true, Ordering::SeqCst);
        #[cfg(unix)]
        self.hold.thaw();
        self.stdin.close();
        let eof_grace = (grace / 3).min(Duration::from_millis(150));
        let term_grace = grace.saturating_sub(eof_grace);
        reap_child_process(&self.child, self.pid, eof_grace, term_grace);
    }
}

fn reap_child_process(
    child: &Arc<Mutex<ChildOwner>>,
    pid: u32,
    eof_grace: Duration,
    term_grace: Duration,
) {
    let poll = Duration::from_millis(10);
    let exited = |child: &Arc<Mutex<ChildOwner>>| -> bool {
        if let Ok(mut guard) = child.try_lock() {
            guard.try_reap()
        } else {
            false
        }
    };

    let eof_deadline = std::time::Instant::now() + eof_grace;
    while std::time::Instant::now() < eof_deadline {
        if exited(child) {
            return;
        }
        thread::sleep(poll);
    }

    // Without Unix process groups there is no polite SIGTERM step: the
    // `Child::kill` below ends the process directly.
    #[cfg(not(unix))]
    let _ = (pid, term_grace);

    #[cfg(unix)]
    {
        let pgid = -(pid as libc::pid_t);
        unsafe {
            // Signal the entire isolated process group first, then the pid itself.
            libc::kill(pgid, libc::SIGTERM);
            libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
        let term_deadline = std::time::Instant::now() + term_grace;
        while std::time::Instant::now() < term_deadline {
            if exited(child) {
                return;
            }
            thread::sleep(poll);
        }
        unsafe {
            libc::kill(pgid, libc::SIGKILL);
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }

    if let Ok(mut guard) = child.try_lock() {
        guard.kill_and_wait();
    }
}

#[cfg(test)]
mod path_resolution_tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_agents_folder_comes_first_but_for_the_wrappers() {
        let path = |base: &str, binary: &str, priority: Option<&str>| {
            std::env::join_paths(with_agents_dir(base, Path::new(binary), priority.map(Path::new))).unwrap().into_string().unwrap()
        };
        let shims = "/data/github-auth/bin";
        // The real `gh` lies beside the agent on a cloud workspace.
        assert_eq!(path("/data/github-auth/bin:/usr/bin:/usr/local/bin", "/usr/local/bin/claude", Some(shims)), "/data/github-auth/bin:/usr/local/bin:/usr/bin");
        assert_eq!(path("/data/github-auth/bin:/usr/local/bin:/usr/bin", "/usr/local/bin/claude", Some(shims)), "/data/github-auth/bin:/usr/local/bin:/usr/bin");
        // As before where there are none, or a PATH of its own leaves them out.
        assert_eq!(path("/usr/bin:/opt/agent", "/opt/agent/claude", None), "/opt/agent:/usr/bin");
        assert_eq!(path("/opt/agent:/usr/bin", "/opt/agent/claude", None), "/opt/agent:/usr/bin");
        assert_eq!(path("/usr/bin", "/usr/local/bin/claude", Some(shims)), "/usr/local/bin:/usr/bin");
        assert_eq!(path("", "/opt/agent/claude", None), "/opt/agent");
        assert_eq!(path("/usr/bin", "claude", None), "/usr/bin");
    }
    use crate::structured_chat::{
        acp::build_acp_command, claude_stdio::build_claude_command,
        codex_pool::build_codex_app_server_command, pi_rpc::build_pi_command,
    };

    fn command_path_env(cmd: &Command) -> String {
        cmd.get_envs()
            .find(|(k, _)| *k == std::ffi::OsStr::new("PATH"))
            .and_then(|(_, v)| v)
            .map(|v| v.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    #[test]
    fn structured_commands_prepend_binary_dir_and_login_path() {
        let nvm_bin = PathBuf::from("/Users/dev/.nvm/versions/node/v24.20.0/bin");
        let make_cfg = |provider: ProviderKind, bin_name: &str| StructuredSessionConfig {
            session_id: "s1".into(),
            tab_id: "t1".into(),
            provider,
            cwd: PathBuf::from("/tmp"),
            binary: Some(nvm_bin.join(bin_name)),
            model: None,
            effort: None,
            permission_mode: None,
            provider_session_id: None,
            fork_from: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        };

        for (label, cmd) in [
            ("codex", build_codex_app_server_command(&make_cfg(ProviderKind::Codex, "codex"))),
            ("claude", build_claude_command(&make_cfg(ProviderKind::Claude, "claude"))),
            ("pi", build_pi_command(&make_cfg(ProviderKind::Pi, "pi"))),
            ("acp", build_acp_command(&make_cfg(ProviderKind::Antigravity, "agy"))),
        ] {
            let path_val = command_path_env(&cmd);
            let entries: Vec<PathBuf> = std::env::split_paths(&path_val).collect();
            assert_eq!(
                entries.first().map(PathBuf::as_path),
                Some(nvm_bin.as_path()),
                "{label} command must prepend resolved binary parent dir to PATH (got {path_val:?})"
            );
            assert!(
                entries.len() > 1,
                "{label} command must retain login PATH entries alongside binary parent dir"
            );
        }
    }
}

#[cfg(test)]
mod retire_tests {
    use super::*;
    use std::sync::mpsc;

    /// A child that runs until something ends it, writing a line now and then.
    fn long_running() -> Command {
        #[cfg(windows)]
        {
            let mut command = Command::new(crate::binpath::system_tool("ping").expect("ping.exe is in System32"));
            command.args(["-n", "60", "127.0.0.1"]);
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = Command::new("sleep");
            command.arg("60");
            command
        }
    }

    /// A child that fails by itself with exit code 1.
    fn fails_with_one() -> Command {
        #[cfg(windows)]
        {
            let mut command = Command::new(crate::binpath::system_tool("cmd").expect("cmd.exe is in System32"));
            command.args(["/d", "/c", "exit 1"]);
            command
        }
        #[cfg(not(windows))]
        {
            let mut command = Command::new("sh");
            command.args(["-c", "exit 1"]);
            command
        }
    }

    fn spawn(mut command: Command) -> (StdioChild, mpsc::Receiver<Option<i32>>) {
        let (tx, rx) = mpsc::channel();
        let child = StdioChild::spawn(&mut command, |_| {}, move |code, _| {
            let _ = tx.send(code);
        })
        .expect("spawn the test child");
        (child, rx)
    }

    /// A child that reads nothing for a while, as an agent does while it loads
    /// a long conversation, then says the length and start of each line it gets.
    #[cfg(windows)]
    fn slow_reader(wait_ms: u32, lines: usize) -> (StdioChild, mpsc::Receiver<String>) {
        let mut command = Command::new(crate::binpath::system_tool("powershell").unwrap_or_else(|| "powershell.exe".into()));
        command.args(["-NoProfile", "-Command"]).arg(format!(
            "Start-Sleep -Milliseconds {wait_ms}; for ($i = 0; $i -lt {lines}; $i++) {{ $l = [Console]::In.ReadLine(); \"$($l.Length) $($l.Substring(0, [Math]::Min(12, $l.Length)))\" }}"
        ));
        let (tx, rx) = mpsc::channel();
        let child = StdioChild::spawn(&mut command, move |line| { let _ = tx.send(line); }, |_, _| {}).expect("spawn the slow reader");
        (child, rx)
    }

    /// "All pipe instances are busy. (os error 231)": a message sent while the
    /// agent had not read the one before was refused, not queued.
    #[cfg(windows)]
    #[test]
    fn messages_reach_a_windows_child_that_has_not_read_the_ones_before() {
        let (child, lines) = slow_reader(3000, 4);
        let frame = |n: usize| serde_json::json!({ "frame": n });
        // Both kinds of write, in both orders, while it reads nothing.
        child.stdin.write_json_cancellable(&frame(1)).expect("the first message");
        child.stdin.write_json_cancellable(&frame(2)).expect("a second one before the first is read");
        child.stdin.write_json(&frame(3)).expect("a plain one");
        child.stdin.write_json_cancellable(&frame(4)).expect("a checked one after a plain one");
        let got: Vec<String> = (0..4).map(|_| lines.recv_timeout(Duration::from_secs(20)).expect("a line")).collect();
        assert_eq!(got.iter().map(|line| line.trim_end()).collect::<Vec<_>>(), (1..5).map(|n| format!("11 {{\"frame\":{n}}}")).collect::<Vec<_>>());
        child.retire();
    }

    /// Far more than the pipe holds: the writer waits for room, and the frame
    /// arrives whole, with the next one after it.
    #[cfg(windows)]
    #[test]
    fn a_long_plain_message_reaches_a_slow_windows_child_whole() {
        let (child, lines) = slow_reader(1500, 2);
        let long = serde_json::json!({ "text": "x".repeat(1024 * 1024) });
        child.stdin.write_json(&long).expect("a long message");
        child.stdin.write_json_cancellable(&serde_json::json!({ "after": true })).expect("the next one");
        let next = || lines.recv_timeout(Duration::from_secs(20)).expect("a line");
        assert_eq!(next().trim_end(), format!("{} {{\"text\":\"xxx", 1024 * 1024 + 11));
        assert_eq!(next().trim_end(), "14 {\"after\":tru");
        child.retire();
    }

    /// The app closing an agent (runtime stop, restart, update) is not the
    /// agent failing: whatever code the operating system gives the ended
    /// process, its exit reports none, like a signal on unix.
    #[test]
    fn a_child_the_app_retires_reports_no_exit_code() {
        let (child, exited) = spawn(long_running());
        child.retire_sync(Duration::from_millis(300));
        assert_eq!(exited.recv_timeout(Duration::from_secs(15)).expect("the child exits"), None);
    }

    #[test]
    fn a_child_the_app_retires_in_the_background_reports_no_exit_code() {
        let (child, exited) = spawn(long_running());
        child.retire();
        assert_eq!(exited.recv_timeout(Duration::from_secs(15)).expect("the child exits"), None);
    }

    /// A real failure keeps its code, so the chat still says the agent failed.
    #[test]
    fn a_child_that_fails_by_itself_keeps_its_exit_code() {
        let (_child, exited) = spawn(fails_with_one());
        assert_eq!(exited.recv_timeout(Duration::from_secs(15)).expect("the child exits"), Some(1));
    }

    /// Finding #10: if stdio initialization fails after spawning the child
    /// (e.g. nonblocking setup or reader thread spawn fails), the scoped RAII
    /// cleanup guard must kill and reap the child process immediately so no
    /// unreaped child or zombie is left behind.
    #[cfg(unix)]
    #[test]
    fn partial_stdio_init_failure_kills_and_reaps_child_via_raii_guard() {
        use std::os::fd::OwnedFd;

        let mut cmd = Command::new("sleep");
        cmd.arg("60")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn sleep child");
        let pid = child.id();
        let stdin_file = std::fs::File::from(OwnedFd::from(child.stdin.take().unwrap()));
        let stdout_file = std::fs::File::from(OwnedFd::from(child.stdout.take().unwrap()));
        let stderr_file = std::fs::File::from(OwnedFd::from(child.stderr.take().unwrap()));

        let result = StdioChild::start_unix_with_simulated_thread_spawn_error(
            pid,
            ChildOwner::Spawned(child),
            stdin_file,
            stdout_file,
            stderr_file,
            true,
        );
        assert!(result.is_err(), "simulated thread spawn failure must return Err");

        // Verify the child was both killed AND reaped (ESRCH on kill(pid, 0)
        // and ECHILD on waitpid).
        let kill_rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
        assert_eq!(
            kill_rc, -1,
            "child pid {pid} must not remain alive or zombie after init failure"
        );
        let mut status: libc::c_int = 0;
        let wait_rc = unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) };
        assert_eq!(
            wait_rc, -1,
            "child pid {pid} must already be reaped by InitCleanupGuard"
        );
    }
}
