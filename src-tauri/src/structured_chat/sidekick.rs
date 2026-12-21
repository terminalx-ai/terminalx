//! Lead + Sidekick Dual-Model Loadout Engine for TerminalX.
//!
//! Pure-Rust task classifier, isolated sidekick delegation coordinator,
//! deterministic summary compactor, and token/quota savings telemetry shared by
//! both the desktop application and headless `terminalx-serve`.
//!
//! Design invariants:
//! - Default `DualModelLoadoutSettings::default()` has `enabled: false`, so
//!   existing single-model sessions incur zero behavioral change or regression.
//! - Architecture decisions and final code edits ALWAYS remain on the Lead model.
//! - Sidekick exploration, log analysis, test loops, and diff summaries default
//!   to read-only enforcement (`read_only_sidekick: true`) and compact their
//!   output into citation-anchored summaries bounded by `max_summary_chars`.
//! - Never logs `session_id`, prompts, or credentials to `log::*`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use url::Url;

use crate::structured_chat::provider::{
    CustomRouteConfig, OllamaOverrideConfig, ProviderKind, StructuredSessionConfig,
};

/// Default wall-clock timeout for a single isolated Sidekick delegation turn.
pub const DEFAULT_SIDEKICK_TIMEOUT: Duration = Duration::from_secs(45);

/// Default maximum characters retained in a compacted sidekick summary.
pub const DEFAULT_MAX_SUMMARY_CHARS: usize = 4_000;
/// Minimum allowed value for `rules.maxSummaryChars`.
pub const MIN_MAX_SUMMARY_CHARS: usize = 512;
/// Maximum allowed value for `rules.maxSummaryChars`.
pub const MAX_MAX_SUMMARY_CHARS: usize = 32_000;

/// Default maximum sidekick turns permitted per session delegation cycle.
pub const DEFAULT_MAX_SIDEKICK_TURNS: u32 = 4;
/// Minimum allowed value for `rules.maxSidekickTurns`.
pub const MIN_MAX_SIDEKICK_TURNS: u32 = 1;
/// Maximum allowed value for `rules.maxSidekickTurns`.
pub const MAX_MAX_SIDEKICK_TURNS: u32 = 16;

/// Default global concurrency cap for simultaneously active sidekick turns.
pub const DEFAULT_MAX_CONCURRENT_SIDEKICK_TURNS: usize = 4;

/// Maximum custom dual-model profiles allowed in `settings.json`.
pub const MAX_DUAL_MODEL_PROFILES: usize = 32;
/// Maximum length of a profile identifier.
pub const MAX_PROFILE_ID_LEN: usize = 64;
/// Maximum length of a profile display name.
pub const MAX_PROFILE_NAME_LEN: usize = 120;
/// Maximum length of a profile description.
pub const MAX_PROFILE_DESCRIPTION_LEN: usize = 512;

/// Valid reasoning effort identifiers accepted by Lead + Sidekick configs.
pub const VALID_EFFORTS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];
/// Valid sidekick route providers.
pub const SIDEKICK_ROUTE_PROVIDERS: [&str; 3] = ["native", "ollama", "openrouter"];

/// Built-in preset IDs in canonical display order.
pub const PRESET_FRONTIER_FAST: &str = "frontier-fast";
pub const PRESET_FRONTIER_LOCAL_OLLAMA: &str = "frontier-local-ollama";
pub const PRESET_CODEX_FAST: &str = "codex-fast";
pub const PRESET_FRONTIER_OPENROUTER_FAST: &str = "frontier-openrouter-fast";

pub const BUILTIN_DUAL_MODEL_PRESET_IDS: [&str; 4] = [
    PRESET_FRONTIER_FAST,
    PRESET_FRONTIER_LOCAL_OLLAMA,
    PRESET_CODEX_FAST,
    PRESET_FRONTIER_OPENROUTER_FAST,
];

/// Model role specification for either the Lead or Sidekick half of a
/// Dual-Model Loadout profile.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelRoleConfig {
    /// Harness / provider identifier (e.g. `"claude"`, `"codex"`, `"opencode"`, `"gemini"`, `"ollama"`).
    pub harness: String,
    /// Model identifier understood by `harness`.
    pub model: String,
    /// Optional reasoning effort (`"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Optional explicit sidekick route (`"native"`, `"ollama"`, or `"openrouter"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub route_provider: Option<String>,
    /// Optional HTTP(S) base URL for Ollama or OpenRouter routes (never embeds credentials).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
}

/// Declarative routing rules controlling which subtasks can be offloaded from
/// the Lead model to the Sidekick model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SidekickRoutingRules {
    /// Offload repository search / symbol discovery to the Sidekick (default `true`).
    pub delegate_repo_search: bool,
    /// Offload verbose log / stack-trace parsing to the Sidekick (default `true`).
    pub delegate_log_parsing: bool,
    /// Offload test execution & failure triage loops to the Sidekick (default `true`).
    pub delegate_test_loops: bool,
    /// Offload large git diff summarization to the Sidekick (default `true`).
    pub delegate_diff_summaries: bool,
    /// Maximum characters in the compacted summary returned to the Lead (512..=32000, default 4000).
    #[serde(deserialize_with = "deserialize_max_summary_chars")]
    pub max_summary_chars: usize,
    /// Maximum delegated Sidekick turns per session cycle (1..=16, default 4).
    #[serde(deserialize_with = "deserialize_max_sidekick_turns")]
    pub max_sidekick_turns: u32,
    /// Enforce strictly read-only exploration/test safety on the Sidekick (default `true`).
    pub read_only_sidekick: bool,
}

fn deserialize_max_summary_chars<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<usize, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let parsed = raw
        .as_u64()
        .and_then(|v| usize::try_from(v).ok())
        .filter(|v| (MIN_MAX_SUMMARY_CHARS..=MAX_MAX_SUMMARY_CHARS).contains(v));
    Ok(parsed.unwrap_or(DEFAULT_MAX_SUMMARY_CHARS))
}

fn deserialize_max_sidekick_turns<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<u32, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let parsed = raw
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| (MIN_MAX_SIDEKICK_TURNS..=MAX_MAX_SIDEKICK_TURNS).contains(v));
    Ok(parsed.unwrap_or(DEFAULT_MAX_SIDEKICK_TURNS))
}

impl Default for SidekickRoutingRules {
    fn default() -> Self {
        Self {
            delegate_repo_search: true,
            delegate_log_parsing: true,
            delegate_test_loops: true,
            delegate_diff_summaries: true,
            max_summary_chars: DEFAULT_MAX_SUMMARY_CHARS,
            max_sidekick_turns: DEFAULT_MAX_SIDEKICK_TURNS,
            read_only_sidekick: true,
        }
    }
}

/// Named Lead + Sidekick Dual-Model Loadout profile.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DualModelLoadoutProfile {
    /// Stable lowercase slug identifier (`^[a-z0-9][a-z0-9_-]{0,63}$`).
    pub id: String,
    /// Human-readable display name.
    pub name: String,
    /// Optional concise description of when to use this pairing.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub description: String,
    /// Frontier Lead model configuration responsible for architecture & final edits.
    pub lead: ModelRoleConfig,
    /// Fast, low-cost Sidekick model configuration responsible for search, logs, tests & diffs.
    pub sidekick: ModelRoleConfig,
    /// Per-profile declarative delegation rules.
    pub rules: SidekickRoutingRules,
}

/// Top-level `dualModelLoadouts` section persisted in `settings.json`.
///
/// Defaults to `enabled: false` so existing single-model sessions are completely
/// unaffected until explicitly opted in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DualModelLoadoutSettings {
    /// Opt-in global enable flag (default `false`).
    pub enabled: bool,
    /// Active profile id (matches a custom profile in `profiles` or a built-in preset).
    #[serde(
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_trimmed_string"
    )]
    pub active_profile_id: Option<String>,
    /// Global fallback routing rules applied when no profile overrides them.
    pub rules: SidekickRoutingRules,
    /// User-defined Lead + Sidekick loadout profiles.
    pub profiles: Vec<DualModelLoadoutProfile>,
}

fn deserialize_optional_trimmed_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(deserializer)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned))
}

/// Built-in Lead + Sidekick presets shipped with TerminalX.
pub fn builtin_dual_model_profiles() -> Vec<DualModelLoadoutProfile> {
    vec![
        DualModelLoadoutProfile {
            id: PRESET_FRONTIER_FAST.into(),
            name: "Frontier Lead + Fast Sidekick".into(),
            description: "Pairs a high-reasoning Lead model with a fast cloud Sidekick for search, logs, tests, and diffs.".into(),
            lead: ModelRoleConfig {
                harness: "claude".into(),
                model: "claude-opus-5-5".into(),
                effort: Some("high".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            sidekick: ModelRoleConfig {
                harness: "claude".into(),
                model: "claude-haiku-5-5".into(),
                effort: Some("low".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            rules: SidekickRoutingRules::default(),
        },
        DualModelLoadoutProfile {
            id: PRESET_FRONTIER_LOCAL_OLLAMA.into(),
            name: "Frontier Lead + Local Ollama Sidekick".into(),
            description: "Keeps architecture and edits on a frontier Lead while offloading noisy exploration to a local Ollama model at zero API quota cost.".into(),
            lead: ModelRoleConfig {
                harness: "claude".into(),
                model: "claude-opus-5-5".into(),
                effort: Some("high".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            sidekick: ModelRoleConfig {
                harness: "ollama".into(),
                model: "qwen2.5-coder:14b".into(),
                effort: None,
                route_provider: Some("ollama".into()),
                base_url: Some("http://127.0.0.1:11434".into()),
            },
            rules: SidekickRoutingRules::default(),
        },
        DualModelLoadoutProfile {
            id: PRESET_CODEX_FAST.into(),
            name: "Codex Lead + Fast Sidekick".into(),
            description: "Pairs a flagship Codex Lead model with a lightweight mini Sidekick for high-throughput triage.".into(),
            lead: ModelRoleConfig {
                harness: "codex".into(),
                model: "gpt-5.4".into(),
                effort: Some("high".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            sidekick: ModelRoleConfig {
                harness: "codex".into(),
                model: "gpt-5.4-mini".into(),
                effort: Some("low".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            rules: SidekickRoutingRules::default(),
        },
        DualModelLoadoutProfile {
            id: PRESET_FRONTIER_OPENROUTER_FAST.into(),
            name: "Frontier Lead + OpenRouter Fast Sidekick".into(),
            description: "Pairs a frontier Lead with a low-latency OpenRouter Sidekick route for repository search and log digestion.".into(),
            lead: ModelRoleConfig {
                harness: "claude".into(),
                model: "claude-opus-5-5".into(),
                effort: Some("high".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            sidekick: ModelRoleConfig {
                harness: "opencode".into(),
                model: "google/gemini-2.5-flash".into(),
                effort: None,
                route_provider: Some("openrouter".into()),
                base_url: Some("https://openrouter.ai/api/v1".into()),
            },
            rules: SidekickRoutingRules::default(),
        },
    ]
}

impl DualModelLoadoutSettings {
    /// Resolve the active [`DualModelLoadoutProfile`] (checking user-defined
    /// `profiles` first, then built-in presets, falling back to
    /// [`PRESET_FRONTIER_FAST`]).
    pub fn resolve_active_profile(&self) -> DualModelLoadoutProfile {
        let target_id = self
            .active_profile_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty());

        if let Some(id) = target_id {
            if let Some(custom) = self.profiles.iter().find(|p| p.id == id) {
                return custom.clone();
            }
            if let Some(builtin) = builtin_dual_model_profiles().into_iter().find(|p| p.id == id) {
                return builtin;
            }
        }

        if let Some(first_custom) = self.profiles.first() {
            return first_custom.clone();
        }

        let mut fallback = builtin_dual_model_profiles()
            .into_iter()
            .next()
            .expect("at least one built-in dual-model profile");
        fallback.rules = self.rules.clone();
        fallback
    }

    /// Resolve effective routing rules for the current settings:
    /// if a custom profile is explicitly active, uses that profile's rules;
    /// otherwise uses the top-level `self.rules` (clamped safely to bounds).
    pub fn effective_rules(&self) -> SidekickRoutingRules {
        let mut rules = if let Some(id) = self
            .active_profile_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            if let Some(custom) = self.profiles.iter().find(|p| p.id == id) {
                custom.rules.clone()
            } else {
                self.rules.clone()
            }
        } else {
            self.rules.clone()
        };
        rules.max_summary_chars = rules
            .max_summary_chars
            .clamp(MIN_MAX_SUMMARY_CHARS, MAX_MAX_SUMMARY_CHARS);
        rules.max_sidekick_turns = rules
            .max_sidekick_turns
            .clamp(MIN_MAX_SIDEKICK_TURNS, MAX_MAX_SIDEKICK_TURNS);
        rules
    }
}

/// Check whether `id` is a valid lowercase profile identifier slug.
pub fn is_valid_profile_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_PROFILE_ID_LEN {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

fn validate_role_config(role: &ModelRoleConfig, role_label: &str) -> Result<(), String> {
    let harness = role.harness.trim();
    if harness.is_empty() || harness.len() > 64 {
        return Err(format!("{role_label}.harness must be a non-empty string up to 64 characters"));
    }
    let model = role.model.trim();
    if model.is_empty() || model.len() > 200 {
        return Err(format!("{role_label}.model must be a non-empty string up to 200 characters"));
    }
    if let Some(effort) = role.effort.as_deref() {
        let trimmed = effort.trim();
        if !trimmed.is_empty() && !VALID_EFFORTS.contains(&trimmed) {
            return Err(format!(
                "{role_label}.effort must be one of {}",
                VALID_EFFORTS.join(", ")
            ));
        }
    }
    let route_provider = role
        .route_provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(rp) = route_provider {
        if !SIDEKICK_ROUTE_PROVIDERS.contains(&rp) {
            return Err(format!(
                "{role_label}.routeProvider must be one of {}",
                SIDEKICK_ROUTE_PROVIDERS.join(", ")
            ));
        }
    }
    if let Some(raw_url) = role.base_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let parsed = Url::parse(raw_url)
            .map_err(|_| format!("{role_label}.baseUrl must be a valid http:// or https:// URL"))?;
        let scheme = parsed.scheme();
        if scheme != "http" && scheme != "https" {
            return Err(format!(
                "{role_label}.baseUrl must use http:// or https://"
            ));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(format!(
                "{role_label}.baseUrl must not embed credentials"
            ));
        }
        if route_provider == Some("openrouter") && scheme != "https" {
            return Err(format!(
                "{role_label}.baseUrl for openrouter route must use https://"
            ));
        }
    }
    Ok(())
}

/// Validate [`SidekickRoutingRules`] bounds.
pub fn validate_routing_rules(rules: &SidekickRoutingRules, prefix: &str) -> Result<(), String> {
    if !(MIN_MAX_SUMMARY_CHARS..=MAX_MAX_SUMMARY_CHARS).contains(&rules.max_summary_chars) {
        return Err(format!(
            "{prefix}maxSummaryChars must be between {MIN_MAX_SUMMARY_CHARS} and {MAX_MAX_SUMMARY_CHARS}"
        ));
    }
    if !(MIN_MAX_SIDEKICK_TURNS..=MAX_MAX_SIDEKICK_TURNS).contains(&rules.max_sidekick_turns) {
        return Err(format!(
            "{prefix}maxSidekickTurns must be between {MIN_MAX_SIDEKICK_TURNS} and {MAX_MAX_SIDEKICK_TURNS}"
        ));
    }
    Ok(())
}

/// Validate a single [`DualModelLoadoutProfile`].
pub fn validate_dual_model_profile(profile: &DualModelLoadoutProfile) -> Result<(), String> {
    if !is_valid_profile_id(&profile.id) {
        return Err("profile id must match ^[a-z0-9][a-z0-9_-]{0,63}$".into());
    }
    let name = profile.name.trim();
    if name.is_empty() || name.len() > MAX_PROFILE_NAME_LEN {
        return Err(format!(
            "profile name must be non-empty and at most {MAX_PROFILE_NAME_LEN} characters"
        ));
    }
    if profile.description.len() > MAX_PROFILE_DESCRIPTION_LEN {
        return Err(format!(
            "profile description must be at most {MAX_PROFILE_DESCRIPTION_LEN} characters"
        ));
    }
    validate_role_config(&profile.lead, "lead")?;
    validate_role_config(&profile.sidekick, "sidekick")?;
    validate_routing_rules(&profile.rules, "rules.")?;
    Ok(())
}

/// Normalize and strictly validate [`DualModelLoadoutSettings`] before saving.
pub fn normalize_and_validate_settings(
    mut settings: DualModelLoadoutSettings,
) -> Result<DualModelLoadoutSettings, String> {
    validate_routing_rules(&settings.rules, "rules.")?;
    if settings.profiles.len() > MAX_DUAL_MODEL_PROFILES {
        return Err(format!(
            "at most {MAX_DUAL_MODEL_PROFILES} dual-model loadout profiles are supported"
        ));
    }

    let mut seen_ids = BTreeSet::new();
    for profile in &mut settings.profiles {
        profile.id = profile.id.trim().to_ascii_lowercase();
        profile.name = profile.name.trim().to_string();
        profile.description = profile.description.trim().to_string();
        normalize_role(&mut profile.lead);
        normalize_role(&mut profile.sidekick);
        validate_dual_model_profile(profile)?;
        if !seen_ids.insert(profile.id.clone()) {
            return Err(format!("duplicate dual-model profile id `{}`", profile.id));
        }
    }

    settings.active_profile_id = settings
        .active_profile_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_ascii_lowercase);

    if let Some(active) = settings.active_profile_id.as_deref() {
        let known = seen_ids.contains(active)
            || BUILTIN_DUAL_MODEL_PRESET_IDS.contains(&active);
        if !known {
            return Err(format!("unknown active dual-model profile id `{active}`"));
        }
    }

    Ok(settings)
}

fn normalize_role(role: &mut ModelRoleConfig) {
    role.harness = role.harness.trim().to_ascii_lowercase();
    role.model = role.model.trim().to_string();
    role.effort = role
        .effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    role.route_provider = role
        .route_provider
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    role.base_url = role
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
}

/// Strict IPC deserialization mirror of [`SidekickRoutingRules`].
///
/// Unlike [`SidekickRoutingRules`] (which gracefully normalizes corrupt or
/// legacy persisted values when loading `settings.json`), this type preserves
/// raw numeric inputs without silent fallback so `sidekick_set_settings`
/// explicitly rejects invalid bounds such as `maxSidekickTurns: 0` or
/// `maxSummaryChars: 10`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StrictSidekickRoutingRules {
    delegate_repo_search: bool,
    delegate_log_parsing: bool,
    delegate_test_loops: bool,
    delegate_diff_summaries: bool,
    max_summary_chars: usize,
    max_sidekick_turns: u32,
    read_only_sidekick: bool,
}

impl Default for StrictSidekickRoutingRules {
    fn default() -> Self {
        Self {
            delegate_repo_search: true,
            delegate_log_parsing: true,
            delegate_test_loops: true,
            delegate_diff_summaries: true,
            max_summary_chars: DEFAULT_MAX_SUMMARY_CHARS,
            max_sidekick_turns: DEFAULT_MAX_SIDEKICK_TURNS,
            read_only_sidekick: true,
        }
    }
}

impl From<StrictSidekickRoutingRules> for SidekickRoutingRules {
    fn from(strict: StrictSidekickRoutingRules) -> Self {
        Self {
            delegate_repo_search: strict.delegate_repo_search,
            delegate_log_parsing: strict.delegate_log_parsing,
            delegate_test_loops: strict.delegate_test_loops,
            delegate_diff_summaries: strict.delegate_diff_summaries,
            max_summary_chars: strict.max_summary_chars,
            max_sidekick_turns: strict.max_sidekick_turns,
            read_only_sidekick: strict.read_only_sidekick,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StrictDualModelLoadoutProfile {
    id: String,
    name: String,
    description: String,
    lead: ModelRoleConfig,
    sidekick: ModelRoleConfig,
    rules: StrictSidekickRoutingRules,
}

impl From<StrictDualModelLoadoutProfile> for DualModelLoadoutProfile {
    fn from(strict: StrictDualModelLoadoutProfile) -> Self {
        Self {
            id: strict.id,
            name: strict.name,
            description: strict.description,
            lead: strict.lead,
            sidekick: strict.sidekick,
            rules: strict.rules.into(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct StrictDualModelLoadoutSettings {
    enabled: bool,
    active_profile_id: Option<String>,
    rules: StrictSidekickRoutingRules,
    profiles: Vec<StrictDualModelLoadoutProfile>,
}

impl From<StrictDualModelLoadoutSettings> for DualModelLoadoutSettings {
    fn from(strict: StrictDualModelLoadoutSettings) -> Self {
        Self {
            enabled: strict.enabled,
            active_profile_id: strict.active_profile_id,
            rules: strict.rules.into(),
            profiles: strict.profiles.into_iter().map(Into::into).collect(),
        }
    }
}

/// Strictly deserialize and validate IPC settings writes without silently
/// falling back to defaults on invalid or out-of-range numeric limits.
pub fn parse_and_validate_settings_json(
    value: serde_json::Value,
) -> Result<DualModelLoadoutSettings, String> {
    if !value.is_object() {
        return Err("dual-model loadout settings must be a JSON object".into());
    }
    let strict: StrictDualModelLoadoutSettings = serde_json::from_value(value)
        .map_err(|err| format!("invalid dual-model loadout settings: {err}"))?;
    normalize_and_validate_settings(strict.into())
}

/// Schema validator hook for `dualModelLoadouts.profiles` in `settings.json`.
pub(crate) fn validate_profiles_json(value: &serde_json::Value) -> bool {
    let Some(items) = value.as_array() else {
        return false;
    };
    if items.len() > MAX_DUAL_MODEL_PROFILES {
        return false;
    }
    let mut seen = HashSet::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            return false;
        };
        if obj.keys().any(|k| {
            !matches!(
                k.as_str(),
                "id" | "name" | "description" | "lead" | "sidekick" | "rules"
            )
        }) {
            return false;
        }
        for role_key in ["lead", "sidekick"] {
            let Some(role_obj) = obj.get(role_key).and_then(serde_json::Value::as_object) else {
                return false;
            };
            if role_obj.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "harness" | "model" | "effort" | "routeProvider" | "baseUrl"
                )
            }) {
                return false;
            }
        }
        if let Some(rules_val) = obj.get("rules") {
            let Some(rules_obj) = rules_val.as_object() else {
                return false;
            };
            if rules_obj.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "delegateRepoSearch"
                        | "delegateLogParsing"
                        | "delegateTestLoops"
                        | "delegateDiffSummaries"
                        | "maxSummaryChars"
                        | "maxSidekickTurns"
                        | "readOnlySidekick"
                )
            }) {
                return false;
            }
            if let Some(max_chars) = rules_obj.get("maxSummaryChars") {
                if !max_chars.as_u64().is_some_and(|n| {
                    (MIN_MAX_SUMMARY_CHARS as u64..=MAX_MAX_SUMMARY_CHARS as u64).contains(&n)
                }) {
                    return false;
                }
            }
            if let Some(max_turns) = rules_obj.get("maxSidekickTurns") {
                if !max_turns.as_u64().is_some_and(|n| {
                    (u64::from(MIN_MAX_SIDEKICK_TURNS)..=u64::from(MAX_MAX_SIDEKICK_TURNS))
                        .contains(&n)
                }) {
                    return false;
                }
            }
        }
        let Ok(profile) = serde_json::from_value::<DualModelLoadoutProfile>(item.clone()) else {
            return false;
        };
        if validate_dual_model_profile(&profile).is_err() || !seen.insert(profile.id) {
            return false;
        }
    }
    true
}

/// Kind of subtask evaluated by the deterministic Lead + Sidekick classifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DelegationTaskKind {
    /// Repository search, symbol lookup, call-site discovery, or file inventory.
    RepoSearch,
    /// Log digestion, crash stack-trace extraction, or build error parsing.
    LogAnalysis,
    /// Running test suites and extracting failing assertions / reproduction commands.
    TestRun,
    /// Summarizing git diffs, changed hunks, and impacted files.
    DiffSummary,
    /// Architecture design, planning, code edits, refactors, or final implementation.
    ArchitectureOrEdit,
}

impl DelegationTaskKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RepoSearch => "repoSearch",
            Self::LogAnalysis => "logAnalysis",
            Self::TestRun => "testRun",
            Self::DiffSummary => "diffSummary",
            Self::ArchitectureOrEdit => "architectureOrEdit",
        }
    }
}

impl fmt::Display for DelegationTaskKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Selected execution tier for a subtask.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DelegationRoute {
    Lead,
    Sidekick,
}

/// Deterministic output of [`classify_delegation_task`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationDecision {
    pub route: DelegationRoute,
    pub requested_task_kind: DelegationTaskKind,
    pub effective_task_kind: DelegationTaskKind,
    pub reason: String,
    pub confidence: f32,
    pub read_only_enforced: bool,
    pub max_summary_chars: usize,
    pub max_sidekick_turns: u32,
}

/// Detect whether a prompt explicitly asks to perform code edits, refactors,
/// architectural design, or mutating repository/git actions — even if the
/// caller tagged the task with a read-only [`DelegationTaskKind`].
fn prompt_requests_edit_or_architecture(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    let trimmed = lower.trim();
    if trimmed.is_empty() {
        return false;
    }

    // Leading read-only discovery phrasing protects queries such as
    // "find where OAuth is implemented" or "summarize the diff for refactored auth".
    let starts_read_only = [
        "find ",
        "search ",
        "locate ",
        "grep ",
        "list ",
        "summarize ",
        "summarise ",
        "analyze ",
        "analyse ",
        "inspect ",
        "parse ",
        "explain ",
        "show ",
        "check ",
        "run tests",
        "run the tests",
        "run cargo test",
        "run vitest",
        "run pytest",
        "run jest",
    ]
    .iter()
    .any(|prefix| trimmed.starts_with(prefix));

    // Unconditional mutation/edit commands that should NEVER be delegated even if
    // combined with a read-only opener.
    let hard_mutation_markers = [
        "apply patch",
        "apply the fix",
        "fix the failing",
        "fix this bug",
        "fix the bug",
        "edit the file",
        "modify the file",
        "write the code",
        "update the implementation",
        "git commit",
        "git push",
        "open a pull request",
        "create a pr",
        "deploy to production",
        "delete the files",
        "rewrite the module",
        "refactor the ",
        "redesign the ",
        "architect the ",
    ];
    if hard_mutation_markers.iter().any(|m| trimmed.contains(m)) {
        return true;
    }

    if starts_read_only {
        return false;
    }

    // Imperative edit/architecture openers.
    let imperative_edit_prefixes = [
        "implement ",
        "refactor ",
        "edit ",
        "modify ",
        "rewrite ",
        "write ",
        "create ",
        "add ",
        "remove ",
        "delete ",
        "patch ",
        "fix ",
        "migrate ",
        "design ",
        "architect ",
        "build ",
    ];
    imperative_edit_prefixes
        .iter()
        .any(|prefix| trimmed.starts_with(prefix))
}

fn prompt_matches_task_signals(kind: DelegationTaskKind, prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    match kind {
        DelegationTaskKind::RepoSearch => [
            "find", "search", "grep", "rg", "where", "locate", "symbol", "definition",
            "reference", "callers", "list files", "map the repo", "discover",
        ]
        .iter()
        .any(|kw| lower.contains(kw)),
        DelegationTaskKind::LogAnalysis => [
            "log", "stack trace", "traceback", "panic", "stderr", "error", "warning",
            "crash", "ci failure", "build output", "compile error",
        ]
        .iter()
        .any(|kw| lower.contains(kw)),
        DelegationTaskKind::TestRun => [
            "test", "vitest", "jest", "pytest", "cargo test", "rspec", "go test",
            "mocha", "assertion", "failing spec", "test suite",
        ]
        .iter()
        .any(|kw| lower.contains(kw)),
        DelegationTaskKind::DiffSummary => [
            "diff", "git diff", "changes", "hunk", "patch", "commit", "pr summary",
            "changed files", "stat",
        ]
        .iter()
        .any(|kw| lower.contains(kw)),
        DelegationTaskKind::ArchitectureOrEdit => false,
    }
}

/// Deterministic classifier deciding whether a subtask should be delegated to
/// the Sidekick or stay on the Lead model.
///
/// Guarantees:
/// 1. When `settings.enabled == false`, always routes to `Lead`.
/// 2. `ArchitectureOrEdit` tasks (and prompts requesting code edits or
///    architectural changes) ALWAYS stay on `Lead`.
/// 3. Each delegatable task kind obeys its corresponding boolean rule in
///    [`SidekickRoutingRules`].
pub fn classify_delegation_task(
    kind: DelegationTaskKind,
    prompt: &str,
    settings: &DualModelLoadoutSettings,
) -> DelegationDecision {
    let rules = settings.effective_rules();

    if !settings.enabled {
        return DelegationDecision {
            route: DelegationRoute::Lead,
            requested_task_kind: kind,
            effective_task_kind: kind,
            reason: "Dual-model loadout routing is disabled; keeping task on Lead".into(),
            confidence: 1.0,
            read_only_enforced: rules.read_only_sidekick,
            max_summary_chars: rules.max_summary_chars,
            max_sidekick_turns: rules.max_sidekick_turns,
        };
    }

    if kind == DelegationTaskKind::ArchitectureOrEdit {
        return DelegationDecision {
            route: DelegationRoute::Lead,
            requested_task_kind: kind,
            effective_task_kind: DelegationTaskKind::ArchitectureOrEdit,
            reason: "Architecture and code edit tasks always stay on the Lead model".into(),
            confidence: 1.0,
            read_only_enforced: rules.read_only_sidekick,
            max_summary_chars: rules.max_summary_chars,
            max_sidekick_turns: rules.max_sidekick_turns,
        };
    }

    if prompt_requests_edit_or_architecture(prompt) {
        return DelegationDecision {
            route: DelegationRoute::Lead,
            requested_task_kind: kind,
            effective_task_kind: DelegationTaskKind::ArchitectureOrEdit,
            reason: "Prompt requests code edits, fixes, or architectural changes; keeping on Lead"
                .into(),
            confidence: 0.94,
            read_only_enforced: rules.read_only_sidekick,
            max_summary_chars: rules.max_summary_chars,
            max_sidekick_turns: rules.max_sidekick_turns,
        };
    }

    let allowed = match kind {
        DelegationTaskKind::RepoSearch => rules.delegate_repo_search,
        DelegationTaskKind::LogAnalysis => rules.delegate_log_parsing,
        DelegationTaskKind::TestRun => rules.delegate_test_loops,
        DelegationTaskKind::DiffSummary => rules.delegate_diff_summaries,
        DelegationTaskKind::ArchitectureOrEdit => false,
    };

    if !allowed {
        return DelegationDecision {
            route: DelegationRoute::Lead,
            requested_task_kind: kind,
            effective_task_kind: kind,
            reason: format!(
                "Delegation for `{kind}` is disabled by active loadout routing rules"
            ),
            confidence: 1.0,
            read_only_enforced: rules.read_only_sidekick,
            max_summary_chars: rules.max_summary_chars,
            max_sidekick_turns: rules.max_sidekick_turns,
        };
    }

    let strong_signal = prompt_matches_task_signals(kind, prompt);
    let confidence = if strong_signal { 0.95 } else { 0.85 };
    let reason = match kind {
        DelegationTaskKind::RepoSearch => {
            "Offloading read-only repository search to Sidekick to preserve Lead context"
        }
        DelegationTaskKind::LogAnalysis => {
            "Offloading raw log and error parsing to Sidekick for compact distillation"
        }
        DelegationTaskKind::TestRun => {
            "Offloading test loop execution and failure triage to Sidekick"
        }
        DelegationTaskKind::DiffSummary => {
            "Offloading diff inspection and summarization to Sidekick"
        }
        DelegationTaskKind::ArchitectureOrEdit => unreachable!(),
    };

    DelegationDecision {
        route: DelegationRoute::Sidekick,
        requested_task_kind: kind,
        effective_task_kind: kind,
        reason: reason.into(),
        confidence,
        read_only_enforced: rules.read_only_sidekick,
        max_summary_chars: rules.max_summary_chars,
        max_sidekick_turns: rules.max_sidekick_turns,
    }
}

/// Conservatively infer a [`DelegationTaskKind`] from a free-form user prompt.
///
/// Slash commands, empty prompts, and any prompt requesting code edits,
/// refactors, or architectural decisions ALWAYS map to
/// [`DelegationTaskKind::ArchitectureOrEdit`] so they stay on the Lead model.
pub fn infer_delegation_task_kind(prompt: &str) -> DelegationTaskKind {
    let trimmed = prompt.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return DelegationTaskKind::ArchitectureOrEdit;
    }
    if prompt_requests_edit_or_architecture(trimmed) {
        return DelegationTaskKind::ArchitectureOrEdit;
    }
    let lower = trimmed.to_ascii_lowercase();
    if [
        "git diff",
        "summarize diff",
        "summarize the diff",
        "summarise diff",
        "summarise the diff",
        "pr summary",
        "changed files",
        "diff summary",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return DelegationTaskKind::DiffSummary;
    }
    if [
        "run tests",
        "run the tests",
        "run cargo test",
        "run vitest",
        "run pytest",
        "run jest",
        "cargo test",
        "go test",
        "test suite",
        "failing spec",
        "failing test",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return DelegationTaskKind::TestRun;
    }
    if [
        "stack trace",
        "traceback",
        "panic",
        "stderr",
        "ci failure",
        "build output",
        "compile error",
        "analyze log",
        "analyse log",
        "parse log",
        "error log",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return DelegationTaskKind::LogAnalysis;
    }
    if [
        "find ",
        "search ",
        "locate ",
        "grep ",
        "rg ",
        "where is",
        "where are",
        "list files",
        "callers",
        "references",
        "map the repo",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
    {
        return DelegationTaskKind::RepoSearch;
    }
    DelegationTaskKind::ArchitectureOrEdit
}

/// Complete isolated execution plan returned when planning a delegation turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidekickExecutionPlan {
    pub decision: DelegationDecision,
    pub profile_id: String,
    pub profile_name: String,
    pub lead: ModelRoleConfig,
    pub sidekick: ModelRoleConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_dir: Option<String>,
    /// System framing injected for the Sidekick (empty when routed to Lead).
    pub system_framing: String,
    /// Structured prompt envelope ready for dispatch.
    pub prompt_envelope: String,
    pub max_summary_chars: usize,
    pub max_sidekick_turns: u32,
    pub read_only_enforced: bool,
}

/// Build structured system framing and prompt envelope for an isolated Sidekick
/// turn (or direct pass-through when routed to Lead).
pub fn build_sidekick_prompt_envelope(
    decision: &DelegationDecision,
    prompt: &str,
    workspace_dir: Option<&str>,
) -> (String, String) {
    let trimmed_prompt = prompt.trim();
    if decision.route == DelegationRoute::Lead {
        return (String::new(), trimmed_prompt.to_string());
    }

    let safety_clause = if decision.read_only_enforced {
        "STRICT READ-ONLY MODE: Do NOT modify, create, or delete files, and do NOT run mutating git commands (commit, push, reset, checkout). Only inspect files, search, parse logs, or run read-only verification/tests."
    } else {
        "ISOLATED SIDEKICK MODE: Stay strictly scoped to the delegated subtask and report back concisely to the Lead."
    };

    let task_directive = match decision.effective_task_kind {
        DelegationTaskKind::RepoSearch => {
            "Locate exact file paths, line numbers, symbol definitions, and call sites."
        }
        DelegationTaskKind::LogAnalysis => {
            "Extract root-cause error lines, exit codes, failing frames, and exact file:line citations."
        }
        DelegationTaskKind::TestRun => {
            "Run the requested test target, capture exit status, and list failing test names with assertion lines and file:line citations."
        }
        DelegationTaskKind::DiffSummary => {
            "Summarize changed files, key behavioral hunks, and potential risk lines with file:line citations."
        }
        DelegationTaskKind::ArchitectureOrEdit => {
            "Return concise factual findings only."
        }
    };

    let system_framing = format!(
        "You are the TerminalX Sidekick sub-model assisting a Lead model.\n\
         {safety_clause}\n\
         Subtask focus ({kind}): {task_directive}\n\
         Budget: at most {turns} turn(s); final summary MUST fit within {max_chars} characters.\n\
         Output contract: Emit a compact, citation-anchored summary using `path/to/file:line` references, bulleted key findings, exit codes, and exact failing test/error lines. Omit verbose raw output.",
        kind = decision.effective_task_kind,
        turns = decision.max_sidekick_turns,
        max_chars = decision.max_summary_chars,
    );

    let workspace_line = workspace_dir
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|dir| format!("Workspace: {dir}\n"))
        .unwrap_or_default();

    let prompt_envelope = format!(
        "[TerminalX Sidekick Delegation]\n\
         TaskKind: {kind}\n\
         ReadOnly: {ro}\n\
         MaxSummaryChars: {max_chars}\n\
         MaxTurns: {turns}\n\
         {workspace_line}\n\
         Request:\n\
         {trimmed_prompt}",
        kind = decision.effective_task_kind,
        ro = decision.read_only_enforced,
        max_chars = decision.max_summary_chars,
        turns = decision.max_sidekick_turns,
    );

    (system_framing, prompt_envelope)
}

/// Transparent token estimator using the standard 4-chars-per-token rule of thumb.
pub fn estimate_tokens_from_chars(char_count: usize) -> u64 {
    if char_count == 0 {
        return 0;
    }
    (char_count as u64).div_ceil(4)
}

/// Result of deterministic sidekick output compaction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactedSidekickOutput {
    pub summary: String,
    pub truncated: bool,
    pub raw_bytes: usize,
    pub summary_bytes: usize,
    pub preserved_citations: usize,
    pub preserved_error_lines: usize,
    pub estimated_lead_tokens_saved: u64,
}

fn is_error_or_status_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    [
        "error:",
        "error[e",
        "fatal:",
        "panicked at",
        "assertion",
        "failed",
        "fail ",
        "failures:",
        "exit code",
        "exited with",
        "test result:",
        "exception",
        "traceback",
        "✗",
        "× ",
        "ts2",
        "ts7",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn contains_file_line_citation(line: &str) -> bool {
    if line.starts_with("--- ") || line.starts_with("+++ ") || line.starts_with("@@ ") {
        return true;
    }
    // Look for `<path>.<ext>:<digits>` (e.g. `src/lib.rs:42`, `app/foo.ts:12:4`).
    // Operate directly on raw UTF-8 bytes so backward lookbehind never slices
    // across a multi-byte UTF-8 character boundary.
    let bytes = line.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b':' && idx >= 3 && idx + 1 < bytes.len() && bytes[idx + 1].is_ascii_digit() {
            // Walk backward to check there is a dot extension before ':' within 12 bytes.
            let start = idx.saturating_sub(12);
            let before = &bytes[start..idx];
            if before.contains(&b'.')
                && !before.ends_with(b".")
                && !before.ends_with(b"http")
                && !before.ends_with(b"https")
            {
                return true;
            }
        }
    }
    false
}

fn is_heading_or_bullet(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("# ")
        || trimmed.starts_with("## ")
        || trimmed.starts_with("### ")
        || trimmed.starts_with("- ")
        || trimmed.starts_with("* ")
}

/// Safely truncate a UTF-8 string to at most `max_chars` Unicode scalar values.
fn truncate_utf8_chars(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    match input.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => input[..byte_idx].to_string(),
        None => input.to_string(),
    }
}

/// Deterministic UTF-8-safe compactor enforcing `max_summary_chars`.
///
/// Prioritizes exit codes, failing test/error lines, `file:line` citations,
/// and summary headings/tail lines while dropping verbose noise so the Lead
/// model receives concise, high-signal facts instead of tens of kilobytes of
/// raw grep or test output.
pub fn compact_sidekick_output(raw: &str, max_summary_chars: usize) -> CompactedSidekickOutput {
    let limit = max_summary_chars.max(16);
    let raw_bytes = raw.len();
    let raw_chars = raw.chars().count();

    let count_citations = |text: &str| {
        text.lines()
            .filter(|l| contains_file_line_citation(l))
            .count()
    };
    let count_errors = |text: &str| text.lines().filter(|l| is_error_or_status_line(l)).count();

    if raw_chars <= limit {
        return CompactedSidekickOutput {
            summary: raw.to_string(),
            truncated: false,
            raw_bytes,
            summary_bytes: raw.len(),
            preserved_citations: count_citations(raw),
            preserved_error_lines: count_errors(raw),
            estimated_lead_tokens_saved: 0,
        };
    }

    // Deduplicate adjacent identical lines and assign priority tiers:
    // 0 = error/exit/test-result lines, 1 = file:line citations & diff headers,
    // 2 = headings/bullets & final tail lines, 3 = general lines.
    let raw_lines: Vec<&str> = raw.lines().collect();
    let total_lines = raw_lines.len();
    let tail_start = total_lines.saturating_sub(6);

    struct Candidate<'a> {
        index: usize,
        priority: u8,
        text: &'a str,
    }

    let mut candidates: Vec<Candidate<'_>> = Vec::with_capacity(total_lines);
    let mut prev_trimmed: Option<&str> = None;
    for (idx, line) in raw_lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if prev_trimmed == Some(trimmed) {
            continue;
        }
        prev_trimmed = Some(trimmed);

        let priority = if is_error_or_status_line(trimmed) {
            0
        } else if contains_file_line_citation(trimmed) {
            1
        } else if is_heading_or_bullet(trimmed) || idx >= tail_start {
            2
        } else {
            3
        };
        candidates.push(Candidate {
            index: idx,
            priority,
            text: line.trim_end(),
        });
    }

    // Reserve space for the truncation footer so final length never exceeds `limit`.
    let max_footer_reserve = 72usize.min(limit / 3);
    let body_budget = limit.saturating_sub(max_footer_reserve);

    // Greedily pick lines by priority tier, then re-sort selected lines by
    // original line order so the summary reads coherently.
    let mut selected_indices: Vec<usize> = Vec::new();
    let mut used_chars = 0usize;
    let max_line_chars = (body_budget / 2).clamp(48, 320);

    for tier in 0u8..=3u8 {
        for (cand_pos, cand) in candidates.iter().enumerate() {
            if cand.priority != tier {
                continue;
            }
            let line_chars = cand.text.chars().count().min(max_line_chars);
            let needed = if selected_indices.is_empty() {
                line_chars
            } else {
                line_chars + 1
            };
            if used_chars + needed > body_budget {
                continue;
            }
            selected_indices.push(cand_pos);
            used_chars += needed;
        }
    }

    selected_indices.sort_unstable_by_key(|&pos| candidates[pos].index);

    let mut body = String::new();
    for (i, pos) in selected_indices.iter().enumerate() {
        if i > 0 {
            body.push('\n');
        }
        let line = candidates[*pos].text;
        if line.chars().count() > max_line_chars {
            let mut clipped = truncate_utf8_chars(line, max_line_chars.saturating_sub(3));
            clipped.push_str("...");
            body.push_str(&clipped);
        } else {
            body.push_str(line);
        }
    }

    if body.is_empty() {
        // Fallback for single giant line without newlines.
        body = truncate_utf8_chars(raw, body_budget);
    }

    let body_chars = body.chars().count();
    let omitted_chars = raw_chars.saturating_sub(body_chars);
    let footer = format!("\n[... compacted: {omitted_chars} chars omitted ...]");

    let summary = if body_chars + footer.chars().count() <= limit {
        format!("{body}{footer}")
    } else {
        let keep = limit.saturating_sub(footer.chars().count());
        if keep >= 8 {
            format!("{}{}", truncate_utf8_chars(&body, keep), footer)
        } else {
            truncate_utf8_chars(&body, limit)
        }
    };

    debug_assert!(summary.chars().count() <= limit);

    let summary_chars = summary.chars().count();
    let summary_bytes = summary.len();
    let saved_chars = raw_chars.saturating_sub(summary_chars);

    CompactedSidekickOutput {
        preserved_citations: count_citations(&summary),
        preserved_error_lines: count_errors(&summary),
        summary,
        truncated: true,
        raw_bytes,
        summary_bytes,
        estimated_lead_tokens_saved: estimate_tokens_from_chars(saved_chars),
    }
}

/// Runtime options controlling a single isolated Sidekick execution.
#[derive(Debug, Clone)]
pub struct SidekickExecutionOptions {
    /// Maximum wall-clock duration before cancelling and shutting down the Sidekick driver.
    pub timeout: Duration,
    /// Optional executable binary override (primarily for tests or custom CLI paths).
    pub binary_override: Option<PathBuf>,
}

impl Default for SidekickExecutionOptions {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_SIDEKICK_TIMEOUT,
            binary_override: None,
        }
    }
}

/// Structured `file:line` finding extracted from a compacted Sidekick summary
/// for rendering in `SidekickDelegationStrip`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidekickDelegationFinding {
    pub location: String,
    pub detail: String,
}

/// Event payload emitted on `"sidekick_delegation_completed"` after an isolated
/// Sidekick turn finishes and its output has been compacted.
///
/// Intentionally omits `session_id`, raw prompts, raw uncompacted output, and
/// credentials.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidekickDelegationCompletedEvent {
    pub tab_id: String,
    pub profile_id: String,
    pub profile_name: String,
    pub task_kind: DelegationTaskKind,
    pub sidekick_harness: String,
    pub sidekick_model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidekick_route_provider: Option<String>,
    pub turn_number: u32,
    pub read_only_enforced: bool,
    pub summary_headline: String,
    pub compacted: CompactedSidekickOutput,
    pub raw_tokens: u64,
    pub summary_tokens: u64,
    pub duration_ms: u64,
    pub findings: Vec<SidekickDelegationFinding>,
    pub stats: SidekickSavingsSnapshot,
}

/// Result returned by [`crate::structured_chat::StructuredChatEngine::execute_sidekick_subtask`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidekickExecutionOutcome {
    /// Execution plan produced by the classifier and active profile.
    pub plan: SidekickExecutionPlan,
    /// Present when the task actually ran on an isolated Sidekick driver;
    /// `None` when the classifier kept the task on the Lead model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation: Option<SidekickDelegationCompletedEvent>,
}

/// Build an isolated [`StructuredSessionConfig`] for a single Sidekick turn.
///
/// Enforces read-only `"plan"` permission mode whenever `plan.read_only_enforced`
/// is `true`, isolates `tab_id` from the Lead session, and wires local Ollama or
/// OpenRouter route settings when configured on the Sidekick profile.
pub fn build_sidekick_session_config(
    plan: &SidekickExecutionPlan,
    session_id: &str,
    tab_id: &str,
    cwd: PathBuf,
    turn_number: u32,
    binary_override: Option<PathBuf>,
) -> StructuredSessionConfig {
    let harness_lower = plan.sidekick.harness.trim().to_ascii_lowercase();
    let route_lower = plan
        .sidekick
        .route_provider
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase);
    let is_ollama = harness_lower == "ollama" || route_lower.as_deref() == Some("ollama");
    let is_openrouter = route_lower.as_deref() == Some("openrouter");

    let provider = if harness_lower == "ollama" {
        ProviderKind::OpenCode
    } else {
        ProviderKind::from_harness(&harness_lower)
    };

    let model = (!plan.sidekick.model.trim().is_empty()).then(|| plan.sidekick.model.clone());
    let ollama = if is_ollama {
        Some(OllamaOverrideConfig {
            host: plan
                .sidekick
                .base_url
                .clone()
                .unwrap_or_else(|| "http://127.0.0.1:11434".to_string()),
            api_key: None,
            model: model.clone(),
        })
    } else {
        None
    };
    let custom_route = if is_openrouter {
        Some(CustomRouteConfig {
            provider_id: Some("openrouter".to_string()),
            base_url: plan.sidekick.base_url.clone(),
            api_key: None,
            model: model.clone(),
        })
    } else if !is_ollama && plan.sidekick.base_url.is_some() {
        Some(CustomRouteConfig {
            provider_id: plan.sidekick.route_provider.clone(),
            base_url: plan.sidekick.base_url.clone(),
            api_key: None,
            model: model.clone(),
        })
    } else {
        None
    };

    let permission_mode = if plan.read_only_enforced {
        Some("plan".to_string())
    } else {
        Some("default".to_string())
    };

    StructuredSessionConfig {
        session_id: session_id.to_string(),
        tab_id: format!("{tab_id}-sidekick-{turn_number}"),
        provider,
        cwd,
        binary: binary_override,
        model,
        effort: plan.sidekick.effort.clone(),
        permission_mode,
        provider_session_id: None,
        fork_from: None,
        account_key: "local".to_string(),
        env: BTreeMap::new(),
        extra_args: Vec::new(),
        ollama,
        custom_route,
        auth_method: None,
        api_key: None,
        gcp_project: None,
        gcp_location: None,
        system_prompt_append: (!plan.system_framing.is_empty())
            .then(|| plan.system_framing.clone()),
        mcp_servers: Vec::new(),
    }
}

/// Extract up to `max_findings` structured `file:line` findings from a
/// compacted Sidekick summary without risking any UTF-8 boundary panic.
pub fn extract_sidekick_findings(
    summary: &str,
    max_findings: usize,
) -> Vec<SidekickDelegationFinding> {
    if max_findings == 0 {
        return Vec::new();
    }
    let mut findings = Vec::new();
    let mut seen_locations = HashSet::new();
    for raw_line in summary.lines() {
        if findings.len() >= max_findings {
            break;
        }
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || !contains_file_line_citation(trimmed) {
            continue;
        }
        let Some(raw_token) = trimmed
            .split_whitespace()
            .find(|tok| contains_file_line_citation(tok))
        else {
            continue;
        };
        let location = raw_token
            .trim_matches(|c: char| {
                matches!(c, '`' | '\'' | '"' | '(' | ')' | '[' | ']' | ',' | ';')
            })
            .trim_end_matches(':')
            .to_string();
        if location.is_empty() || !seen_locations.insert(location.clone()) {
            continue;
        }
        let detail_raw = trimmed
            .replacen(raw_token, "", 1)
            .trim()
            .trim_start_matches([':', '-', '—', '–', '|'])
            .trim()
            .to_string();
        let detail = if detail_raw.is_empty() {
            truncate_utf8_chars(trimmed, 140)
        } else {
            truncate_utf8_chars(&detail_raw, 140)
        };
        findings.push(SidekickDelegationFinding { location, detail });
    }
    findings
}

fn format_compact_bytes(bytes: usize) -> String {
    if bytes >= 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

/// Build a concise human-readable headline for `SidekickDelegationStrip`.
pub fn format_sidekick_headline(
    task_kind: DelegationTaskKind,
    summary_bytes: usize,
    citations: usize,
) -> String {
    let size = format_compact_bytes(summary_bytes);
    let verb = match task_kind {
        DelegationTaskKind::RepoSearch => "searched repo",
        DelegationTaskKind::LogAnalysis => "analyzed logs",
        DelegationTaskKind::TestRun => "ran test triage",
        DelegationTaskKind::DiffSummary => "summarized diff",
        DelegationTaskKind::ArchitectureOrEdit => "distilled context",
    };
    if citations > 0 {
        let noun = if citations == 1 {
            "citation"
        } else {
            "citations"
        };
        format!("{verb} ({citations} {noun}) → {size} summary")
    } else {
        format!("{verb} → {size} summary")
    }
}

/// Append a completed compacted Sidekick summary to the original user prompt
/// before forwarding to the Lead model.
pub fn format_lead_handoff_prompt(
    original_prompt: &str,
    delegation: &SidekickDelegationCompletedEvent,
) -> String {
    format!(
        "{original_prompt}\n\n\
         [TerminalX Sidekick Summary ({model}, task={kind}, readOnly={ro})]\n\
         {summary}\n\
         [End Sidekick Summary]",
        model = delegation.sidekick_model,
        kind = delegation.task_kind,
        ro = delegation.read_only_enforced,
        summary = delegation.compacted.summary,
    )
}

#[cfg(feature = "desktop")]
static DESKTOP_APP_HANDLE: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

#[cfg(feature = "desktop")]
static DESKTOP_SIDEKICK_TRACKER: std::sync::OnceLock<SidekickSavingsTracker> =
    std::sync::OnceLock::new();

#[cfg(feature = "desktop")]
pub(crate) fn register_desktop_app_handle(app: &tauri::AppHandle) {
    let _ = DESKTOP_APP_HANDLE.set(app.clone());
}

#[cfg(feature = "desktop")]
fn desktop_tracker() -> &'static SidekickSavingsTracker {
    DESKTOP_SIDEKICK_TRACKER.get_or_init(SidekickSavingsTracker::new)
}

pub(crate) fn record_desktop_delegated_turn(
    session_key: Option<&str>,
    raw_bytes: usize,
    compact_summary_bytes: usize,
    raw_chars: usize,
    compact_summary_chars: usize,
) {
    #[cfg(all(feature = "desktop", not(test)))]
    {
        desktop_tracker().record_delegated_turn(
            session_key,
            raw_bytes,
            compact_summary_bytes,
            raw_chars,
            compact_summary_chars,
        );
    }
    #[cfg(not(all(feature = "desktop", not(test))))]
    {
        let _ = (
            session_key,
            raw_bytes,
            compact_summary_bytes,
            raw_chars,
            compact_summary_chars,
        );
    }
}

pub(crate) fn record_desktop_lead_turn(session_key: Option<&str>) {
    #[cfg(all(feature = "desktop", not(test)))]
    {
        desktop_tracker().record_lead_turn(session_key);
    }
    #[cfg(not(all(feature = "desktop", not(test))))]
    {
        let _ = session_key;
    }
}

pub(crate) fn emit_sidekick_delegation_completed(event: &SidekickDelegationCompletedEvent) {
    #[cfg(all(feature = "desktop", not(test)))]
    {
        use tauri::Emitter;
        if let Some(app) = DESKTOP_APP_HANDLE.get() {
            let _ = app.emit("sidekick_delegation_completed", event);
        }
    }
    #[cfg(not(all(feature = "desktop", not(test))))]
    {
        let _ = event;
    }
}

/// Snapshot of Lead + Sidekick delegation and quota savings telemetry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidekickSavingsSnapshot {
    pub delegated_turns: u64,
    pub lead_turns: u64,
    pub raw_input_bytes_offloaded: u64,
    pub compact_summary_bytes_returned: u64,
    pub estimated_lead_tokens_saved: u64,
    /// Compression ratio (`raw_input_bytes_offloaded / compact_summary_bytes_returned`).
    /// Defaults to `1.0` when no bytes have been offloaded yet.
    pub compression_ratio: f64,
}

impl Default for SidekickSavingsSnapshot {
    fn default() -> Self {
        Self {
            delegated_turns: 0,
            lead_turns: 0,
            raw_input_bytes_offloaded: 0,
            compact_summary_bytes_returned: 0,
            estimated_lead_tokens_saved: 0,
            compression_ratio: 1.0,
        }
    }
}

#[derive(Debug, Clone, Default)]
struct SavingsCounters {
    delegated_turns: u64,
    lead_turns: u64,
    raw_input_bytes_offloaded: u64,
    compact_summary_bytes_returned: u64,
    estimated_lead_tokens_saved: u64,
}

impl SavingsCounters {
    fn snapshot(&self) -> SidekickSavingsSnapshot {
        let compression_ratio = if self.raw_input_bytes_offloaded == 0 {
            1.0
        } else if self.compact_summary_bytes_returned == 0 {
            self.raw_input_bytes_offloaded as f64
        } else {
            let ratio =
                self.raw_input_bytes_offloaded as f64 / self.compact_summary_bytes_returned as f64;
            (ratio * 100.0).round() / 100.0
        };
        SidekickSavingsSnapshot {
            delegated_turns: self.delegated_turns,
            lead_turns: self.lead_turns,
            raw_input_bytes_offloaded: self.raw_input_bytes_offloaded,
            compact_summary_bytes_returned: self.compact_summary_bytes_returned,
            estimated_lead_tokens_saved: self.estimated_lead_tokens_saved,
            compression_ratio,
        }
    }
}

/// Thread-safe global + per-session Lead + Sidekick savings tracker.
#[derive(Debug, Default)]
pub struct SidekickSavingsTracker {
    global: Mutex<SavingsCounters>,
    sessions: Mutex<HashMap<String, SavingsCounters>>,
}

impl SidekickSavingsTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a completed delegated Sidekick turn and its compacted output.
    pub fn record_delegated_turn(
        &self,
        session_key: Option<&str>,
        raw_bytes: usize,
        compact_summary_bytes: usize,
        raw_chars: usize,
        compact_summary_chars: usize,
    ) {
        let tokens_saved = estimate_tokens_from_chars(raw_chars.saturating_sub(compact_summary_chars));
        let apply = |c: &mut SavingsCounters| {
            c.delegated_turns = c.delegated_turns.saturating_add(1);
            c.raw_input_bytes_offloaded = c
                .raw_input_bytes_offloaded
                .saturating_add(raw_bytes as u64);
            c.compact_summary_bytes_returned = c
                .compact_summary_bytes_returned
                .saturating_add(compact_summary_bytes as u64);
            c.estimated_lead_tokens_saved = c
                .estimated_lead_tokens_saved
                .saturating_add(tokens_saved);
        };

        {
            let mut global = self.global.lock().unwrap_or_else(|e| e.into_inner());
            apply(&mut global);
        }
        if let Some(key) = session_key.filter(|k| !k.is_empty()) {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            apply(sessions.entry(key.to_string()).or_default());
        }
    }

    /// Record a turn handled directly by the Lead model.
    pub fn record_lead_turn(&self, session_key: Option<&str>) {
        {
            let mut global = self.global.lock().unwrap_or_else(|e| e.into_inner());
            global.lead_turns = global.lead_turns.saturating_add(1);
        }
        if let Some(key) = session_key.filter(|k| !k.is_empty()) {
            let mut sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let entry = sessions.entry(key.to_string()).or_default();
            entry.lead_turns = entry.lead_turns.saturating_add(1);
        }
    }

    /// Return the global telemetry snapshot.
    pub fn snapshot(&self) -> SidekickSavingsSnapshot {
        self.global
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot()
    }

    /// Return the telemetry snapshot for a single session, if tracked.
    pub fn session_snapshot(&self, session_key: &str) -> Option<SidekickSavingsSnapshot> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_key)
            .map(SavingsCounters::snapshot)
    }

    /// Remove per-session counters when a session closes (global totals persist).
    pub fn clear_session(&self, session_key: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_key);
    }
}

/// Error returned when a Sidekick delegation turn cannot start due to bounds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SidekickLimitError {
    /// Global concurrent sidekick turn capacity is currently saturated.
    ConcurrencyLimitReached { limit: usize },
    /// Per-session `maxSidekickTurns` budget has been exhausted.
    SessionTurnBudgetExhausted { used: u32, max_turns: u32 },
}

impl fmt::Display for SidekickLimitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ConcurrencyLimitReached { limit } => {
                write!(f, "concurrent sidekick turn limit reached ({limit})")
            }
            Self::SessionTurnBudgetExhausted { used, max_turns } => {
                write!(
                    f,
                    "session sidekick turn budget exhausted ({used}/{max_turns})"
                )
            }
        }
    }
}

impl std::error::Error for SidekickLimitError {}

/// RAII lease representing one in-flight isolated Sidekick turn.
/// Releases the concurrency slot automatically on drop.
#[derive(Debug)]
pub struct SidekickTurnPermit {
    active: Arc<AtomicUsize>,
    turn_number: u32,
}

impl SidekickTurnPermit {
    /// 1-based sidekick turn index granted to this session.
    pub fn turn_number(&self) -> u32 {
        self.turn_number
    }
}

impl Drop for SidekickTurnPermit {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Isolated coordinator managing bounded concurrent Sidekick turns,
/// delegation planning, output compaction, and savings telemetry.
#[derive(Debug)]
pub struct SidekickCoordinator {
    max_concurrent_turns: usize,
    active_turns: Arc<AtomicUsize>,
    session_turn_counts: Mutex<HashMap<String, u32>>,
    tracker: Arc<SidekickSavingsTracker>,
}

impl Default for SidekickCoordinator {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_CONCURRENT_SIDEKICK_TURNS)
    }
}

impl SidekickCoordinator {
    pub fn new(max_concurrent_turns: usize) -> Self {
        Self {
            max_concurrent_turns: max_concurrent_turns.max(1),
            active_turns: Arc::new(AtomicUsize::new(0)),
            session_turn_counts: Mutex::new(HashMap::new()),
            tracker: Arc::new(SidekickSavingsTracker::new()),
        }
    }

    pub fn tracker(&self) -> &Arc<SidekickSavingsTracker> {
        &self.tracker
    }

    pub fn active_sidekick_turns(&self) -> usize {
        self.active_turns.load(Ordering::Acquire)
    }

    pub fn session_turns_used(&self, session_key: &str) -> u32 {
        self.session_turn_counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_key)
            .copied()
            .unwrap_or(0)
    }

    /// Build a full [`SidekickExecutionPlan`] combining deterministic task
    /// classification, resolved Lead/Sidekick profile configs, and structured
    /// read-only prompt framing.
    pub fn plan_delegation(
        &self,
        task_kind: DelegationTaskKind,
        prompt: &str,
        workspace_dir: Option<&str>,
        settings: &DualModelLoadoutSettings,
    ) -> SidekickExecutionPlan {
        let decision = classify_delegation_task(task_kind, prompt, settings);
        let profile = settings.resolve_active_profile();
        let (system_framing, prompt_envelope) =
            build_sidekick_prompt_envelope(&decision, prompt, workspace_dir);

        SidekickExecutionPlan {
            max_summary_chars: decision.max_summary_chars,
            max_sidekick_turns: decision.max_sidekick_turns,
            read_only_enforced: decision.read_only_enforced,
            decision,
            profile_id: profile.id,
            profile_name: profile.name,
            lead: profile.lead,
            sidekick: profile.sidekick,
            workspace_dir: workspace_dir
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            system_framing,
            prompt_envelope,
        }
    }

    /// Acquire a bounded concurrency permit and consume one turn from
    /// `session_key`'s `max_turns` budget.
    pub fn try_acquire(
        &self,
        session_key: &str,
        max_turns: u32,
    ) -> Result<SidekickTurnPermit, SidekickLimitError> {
        self.try_begin_sidekick_turn(session_key, max_turns)
    }

    /// Acquire a bounded concurrency permit and consume one turn from
    /// `session_key`'s `max_turns` budget.
    pub fn try_begin_sidekick_turn(
        &self,
        session_key: &str,
        max_turns: u32,
    ) -> Result<SidekickTurnPermit, SidekickLimitError> {
        let bounded_max = max_turns.clamp(MIN_MAX_SIDEKICK_TURNS, MAX_MAX_SIDEKICK_TURNS);

        // Atomically reserve a concurrency slot.
        let mut current = self.active_turns.load(Ordering::Acquire);
        loop {
            if current >= self.max_concurrent_turns {
                return Err(SidekickLimitError::ConcurrencyLimitReached {
                    limit: self.max_concurrent_turns,
                });
            }
            match self.active_turns.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(observed) => current = observed,
            }
        }

        // Check and increment the per-session turn budget.
        let turn_number = {
            let mut counts = self
                .session_turn_counts
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let used = counts.entry(session_key.to_string()).or_insert(0);
            if *used >= bounded_max {
                self.active_turns.fetch_sub(1, Ordering::AcqRel);
                return Err(SidekickLimitError::SessionTurnBudgetExhausted {
                    used: *used,
                    max_turns: bounded_max,
                });
            }
            *used += 1;
            *used
        };

        Ok(SidekickTurnPermit {
            active: Arc::clone(&self.active_turns),
            turn_number,
        })
    }

    /// Compact raw Sidekick output to `max_summary_chars` and record telemetry
    /// in [`SidekickSavingsTracker`].
    pub fn record_completion(
        &self,
        session_key: Option<&str>,
        raw_output: &str,
        max_summary_chars: usize,
    ) -> CompactedSidekickOutput {
        self.complete_delegated_turn(session_key, raw_output, max_summary_chars)
    }

    /// Compact raw Sidekick output to `max_summary_chars` and record telemetry
    /// in [`SidekickSavingsTracker`].
    pub fn complete_delegated_turn(
        &self,
        session_key: Option<&str>,
        raw_output: &str,
        max_summary_chars: usize,
    ) -> CompactedSidekickOutput {
        let bounded = max_summary_chars.clamp(MIN_MAX_SUMMARY_CHARS, MAX_MAX_SUMMARY_CHARS);
        let raw_chars = raw_output.chars().count();
        let compacted = compact_sidekick_output(raw_output, bounded);
        let compact_chars = compacted.summary.chars().count();
        self.tracker.record_delegated_turn(
            session_key,
            compacted.raw_bytes,
            compacted.summary_bytes,
            raw_chars,
            compact_chars,
        );
        compacted
    }

    /// Record a turn handled directly on the Lead model.
    pub fn record_lead_turn(&self, session_key: Option<&str>) {
        self.tracker.record_lead_turn(session_key);
    }

    /// Clear per-session turn budget and per-session counters on session stop.
    pub fn reset_session(&self, session_key: &str) {
        self.session_turn_counts
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_key);
        self.tracker.clear_session(session_key);
    }

    /// Return the global [`SidekickSavingsSnapshot`].
    pub fn stats(&self) -> SidekickSavingsSnapshot {
        self.tracker.snapshot()
    }

    /// Return the per-session [`SidekickSavingsSnapshot`], if tracked.
    pub fn session_stats(&self, session_key: &str) -> Option<SidekickSavingsSnapshot> {
        self.tracker.session_snapshot(session_key)
    }
}

/// Return the current `dualModelLoadouts` settings from `settings.json`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn sidekick_get_settings(app: tauri::AppHandle) -> DualModelLoadoutSettings {
    register_desktop_app_handle(&app);
    crate::store::settings::load().dual_model_loadouts
}

/// Validate and persist `dualModelLoadouts` settings to `settings.json`.
/// Enforces main-window-only access and strict schema validation without
/// silently falling back to defaults on invalid numeric bounds.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn sidekick_set_settings(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    settings: serde_json::Value,
) -> Result<DualModelLoadoutSettings, String> {
    use tauri::Emitter;
    crate::commands::require_main_window(&window)?;
    register_desktop_app_handle(&app);
    let normalized = parse_and_validate_settings_json(settings)?;
    let mut all = crate::store::settings::load();
    all.dual_model_loadouts = normalized;
    crate::store::settings::save(&all).map_err(|e| format!("{e:#}"))?;
    let _ = app.emit("sidekick_settings_changed", &all.dual_model_loadouts);
    Ok(all.dual_model_loadouts)
}

/// Plan a Lead + Sidekick delegation turn for `(task_kind, prompt, workspace_dir)`.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn sidekick_plan_delegation(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    task_kind: DelegationTaskKind,
    prompt: String,
    workspace_dir: Option<String>,
) -> Result<SidekickExecutionPlan, String> {
    register_desktop_app_handle(&app);
    let settings = crate::store::settings::load().dual_model_loadouts;
    Ok(state.structured_chat.plan_sidekick_delegation(
        task_kind,
        &prompt,
        workspace_dir.as_deref(),
        &settings,
    ))
}

/// Execute an isolated Lead + Sidekick delegation turn when dual-model loadouts
/// are enabled and the classifier routes `task_kind` to the Sidekick.
#[cfg(feature = "desktop")]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn sidekick_run_delegation(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    session_id: String,
    tab_id: String,
    task_kind: DelegationTaskKind,
    prompt: String,
    workspace_dir: Option<String>,
) -> Result<SidekickExecutionOutcome, String> {
    crate::commands::require_main_window(&window)?;
    register_desktop_app_handle(&app);
    let settings = crate::store::settings::load().dual_model_loadouts;
    let engine = Arc::clone(&state.structured_chat);
    let cwd = workspace_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    tauri::async_runtime::spawn_blocking(move || {
        engine
            .execute_sidekick_subtask(
                &session_id,
                &tab_id,
                task_kind,
                &prompt,
                cwd,
                &settings,
                SidekickExecutionOptions::default(),
            )
            .map_err(|err| format!("{err:#}"))
    })
    .await
    .map_err(|err| format!("sidekick task join error: {err}"))?
}

/// Return global Lead + Sidekick token/quota savings telemetry.
#[cfg(feature = "desktop")]
#[tauri::command]
pub fn sidekick_stats(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
) -> SidekickSavingsSnapshot {
    register_desktop_app_handle(&app);
    let engine_stats = state.structured_chat.sidekick_stats();
    if engine_stats.delegated_turns > 0 || engine_stats.lead_turns > 0 {
        engine_stats
    } else {
        desktop_tracker().snapshot()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enabled_settings() -> DualModelLoadoutSettings {
        DualModelLoadoutSettings {
            enabled: true,
            active_profile_id: Some(PRESET_FRONTIER_FAST.into()),
            rules: SidekickRoutingRules::default(),
            profiles: Vec::new(),
        }
    }

    #[test]
    fn default_settings_are_disabled_with_safe_rules() {
        let def = DualModelLoadoutSettings::default();
        assert!(!def.enabled);
        assert_eq!(def.active_profile_id, None);
        assert!(def.rules.delegate_repo_search);
        assert!(def.rules.delegate_log_parsing);
        assert!(def.rules.delegate_test_loops);
        assert!(def.rules.delegate_diff_summaries);
        assert_eq!(def.rules.max_summary_chars, DEFAULT_MAX_SUMMARY_CHARS);
        assert_eq!(def.rules.max_sidekick_turns, DEFAULT_MAX_SIDEKICK_TURNS);
        assert!(def.rules.read_only_sidekick);
        assert!(def.profiles.is_empty());

        // Partial/empty JSON backward-compatibility.
        let parsed: DualModelLoadoutSettings = serde_json::from_str("{}").unwrap();
        assert_eq!(parsed, def);
    }

    #[test]
    fn settings_validation_rejects_out_of_bounds_duplicates_and_credential_urls() {
        let mut bad_summary = DualModelLoadoutSettings::default();
        bad_summary.rules.max_summary_chars = 100;
        assert!(normalize_and_validate_settings(bad_summary).is_err());

        let mut bad_turns = DualModelLoadoutSettings::default();
        bad_turns.rules.max_sidekick_turns = 32;
        assert!(normalize_and_validate_settings(bad_turns).is_err());

        let mut dup = DualModelLoadoutSettings::default();
        let profile = DualModelLoadoutProfile {
            id: "my-pair".into(),
            name: "My Pair".into(),
            description: "Custom pairing".into(),
            lead: ModelRoleConfig {
                harness: "claude".into(),
                model: "claude-opus-5-5".into(),
                effort: Some("high".into()),
                route_provider: Some("native".into()),
                base_url: None,
            },
            sidekick: ModelRoleConfig {
                harness: "ollama".into(),
                model: "qwen2.5-coder:14b".into(),
                effort: None,
                route_provider: Some("ollama".into()),
                base_url: Some("http://127.0.0.1:11434".into()),
            },
            rules: SidekickRoutingRules::default(),
        };
        dup.profiles = vec![profile.clone(), profile.clone()];
        assert!(
            normalize_and_validate_settings(dup)
                .unwrap_err()
                .contains("duplicate")
        );

        let mut cred_url = DualModelLoadoutSettings::default();
        let mut bad_profile = profile.clone();
        bad_profile.sidekick.base_url = Some("https://user:secret@openrouter.ai/api/v1".into());
        bad_profile.sidekick.route_provider = Some("openrouter".into());
        cred_url.profiles = vec![bad_profile];
        assert!(
            normalize_and_validate_settings(cred_url)
                .unwrap_err()
                .contains("credentials")
        );

        let mut http_openrouter = DualModelLoadoutSettings::default();
        let mut bad_or = profile.clone();
        bad_or.sidekick.route_provider = Some("openrouter".into());
        bad_or.sidekick.base_url = Some("http://openrouter.ai/api/v1".into());
        http_openrouter.profiles = vec![bad_or];
        assert!(
            normalize_and_validate_settings(http_openrouter)
                .unwrap_err()
                .contains("https://")
        );

        let valid = DualModelLoadoutSettings {
            enabled: true,
            active_profile_id: Some("my-pair".into()),
            profiles: vec![profile],
            ..Default::default()
        };
        let normalized = normalize_and_validate_settings(valid).unwrap();
        assert_eq!(normalized.active_profile_id.as_deref(), Some("my-pair"));
        assert_eq!(normalized.resolve_active_profile().id, "my-pair");
    }

    #[test]
    fn classifier_respects_disabled_flag_rules_and_keeps_edits_on_lead() {
        // Disabled -> always Lead.
        let disabled = DualModelLoadoutSettings::default();
        let d0 = classify_delegation_task(
            DelegationTaskKind::RepoSearch,
            "Find all usages of SidekickCoordinator",
            &disabled,
        );
        assert_eq!(d0.route, DelegationRoute::Lead);

        let settings = enabled_settings();

        // Delegatable tasks route to Sidekick.
        let d_search = classify_delegation_task(
            DelegationTaskKind::RepoSearch,
            "Find where OAuth login is implemented in src-tauri",
            &settings,
        );
        assert_eq!(d_search.route, DelegationRoute::Sidekick);
        assert!(d_search.read_only_enforced);
        assert!(d_search.confidence >= 0.9);

        let d_logs = classify_delegation_task(
            DelegationTaskKind::LogAnalysis,
            "Analyze the CI panic stack trace from stderr",
            &settings,
        );
        assert_eq!(d_logs.route, DelegationRoute::Sidekick);

        let d_tests = classify_delegation_task(
            DelegationTaskKind::TestRun,
            "Run cargo test for structured_chat and report failing assertions",
            &settings,
        );
        assert_eq!(d_tests.route, DelegationRoute::Sidekick);

        let d_diff = classify_delegation_task(
            DelegationTaskKind::DiffSummary,
            "Summarize git diff for the refactored settings parser",
            &settings,
        );
        assert_eq!(d_diff.route, DelegationRoute::Sidekick);

        // Architecture / final code edits ALWAYS stay on Lead.
        let d_arch = classify_delegation_task(
            DelegationTaskKind::ArchitectureOrEdit,
            "Design the new dual-model routing architecture",
            &settings,
        );
        assert_eq!(d_arch.route, DelegationRoute::Lead);

        // Prompt asking to edit/fix code even when tagged TestRun stays on Lead.
        let d_fix = classify_delegation_task(
            DelegationTaskKind::TestRun,
            "Run tests and fix the failing authentication handler",
            &settings,
        );
        assert_eq!(d_fix.route, DelegationRoute::Lead);
        assert_eq!(d_fix.effective_task_kind, DelegationTaskKind::ArchitectureOrEdit);

        let d_imperative = classify_delegation_task(
            DelegationTaskKind::RepoSearch,
            "Refactor the storage engine and rewrite all callers",
            &settings,
        );
        assert_eq!(d_imperative.route, DelegationRoute::Lead);

        // Disabling a specific rule routes that kind back to Lead.
        let mut no_diff = settings.clone();
        no_diff.rules.delegate_diff_summaries = false;
        let d_no_diff = classify_delegation_task(
            DelegationTaskKind::DiffSummary,
            "Summarize git diff",
            &no_diff,
        );
        assert_eq!(d_no_diff.route, DelegationRoute::Lead);
    }

    #[test]
    fn summary_compactor_preserves_citations_and_errors_and_is_utf8_safe() {
        // Build ~50 KB of noisy test/grep log containing critical citations, errors, and emoji/CJK.
        let mut raw = String::new();
        raw.push_str("# Test execution log\n");
        for i in 0..700 {
            raw.push_str(&format!(
                "info: scanning noisy build artifact chunk {i} — 日本語ログ 🚀 verbose diagnostic line padding padding padding\n"
            ));
        }
        raw.push_str("src-tauri/src/structured_chat/sidekick.rs:142: assertion `left == right` failed\n");
        raw.push_str("error[E0308]: mismatched types in src/lib/modelLoadouts.ts:88\n");
        raw.push_str("test result: FAILED. 41 passed; 1 failed; exit code 101\n");
        assert!(raw.len() > 50_000);

        let compacted = compact_sidekick_output(&raw, 1_200);
        assert!(compacted.truncated);
        assert!(compacted.summary.chars().count() <= 1_200);
        assert!(compacted.summary.contains("src-tauri/src/structured_chat/sidekick.rs:142"));
        assert!(compacted.summary.contains("error[E0308]"));
        assert!(compacted.summary.contains("test result: FAILED"));
        assert!(compacted.preserved_citations >= 1);
        assert!(compacted.preserved_error_lines >= 2);
        assert!(compacted.estimated_lead_tokens_saved > 10_000);

        // Multi-byte single-line stress test with small limit: never panics.
        let emoji_wall = "🔥🦀日本語テスト".repeat(200);
        let small = compact_sidekick_output(&emoji_wall, 64);
        assert!(small.truncated);
        assert!(small.summary.chars().count() <= 64);
    }

    #[test]
    fn coordinator_enforces_concurrency_and_session_budgets_and_tracks_savings() {
        let coord = SidekickCoordinator::new(2);
        let settings = enabled_settings();

        let plan = coord.plan_delegation(
            DelegationTaskKind::RepoSearch,
            "Search for all Tauri commands in src-tauri/src/lib.rs",
            Some("/repo/terminalx"),
            &settings,
        );
        assert_eq!(plan.decision.route, DelegationRoute::Sidekick);
        assert!(plan.system_framing.contains("STRICT READ-ONLY MODE"));
        assert!(plan.prompt_envelope.contains("Workspace: /repo/terminalx"));
        assert_eq!(plan.profile_id, PRESET_FRONTIER_FAST);

        // Acquire two concurrent permits; third fails with ConcurrencyLimitReached.
        let p1 = coord.try_begin_sidekick_turn("sess-a:tab-1", 2).unwrap();
        assert_eq!(p1.turn_number(), 1);
        let p2 = coord.try_begin_sidekick_turn("sess-a:tab-1", 2).unwrap();
        assert_eq!(p2.turn_number(), 2);
        assert_eq!(coord.active_sidekick_turns(), 2);

        let err_conc = coord.try_begin_sidekick_turn("sess-b:tab-1", 2).unwrap_err();
        assert_eq!(err_conc, SidekickLimitError::ConcurrencyLimitReached { limit: 2 });

        // Drop permits -> concurrency frees up, but sess-a turn budget (2/2) is exhausted.
        drop(p1);
        drop(p2);
        assert_eq!(coord.active_sidekick_turns(), 0);
        let err_budget = coord.try_begin_sidekick_turn("sess-a:tab-1", 2).unwrap_err();
        assert_eq!(
            err_budget,
            SidekickLimitError::SessionTurnBudgetExhausted {
                used: 2,
                max_turns: 2
            }
        );

        // Complete a delegated turn with 20 KB output and record a Lead turn.
        let big_log = "noisy grep match line\n".repeat(1_000)
            + "src/auth.rs:55: error: invalid token\nexit code 1\n";
        let compacted = coord.complete_delegated_turn(Some("sess-a:tab-1"), &big_log, 1_000);
        assert!(compacted.truncated);
        coord.record_lead_turn(Some("sess-a:tab-1"));

        let stats = coord.stats();
        assert_eq!(stats.delegated_turns, 1);
        assert_eq!(stats.lead_turns, 1);
        assert_eq!(stats.raw_input_bytes_offloaded, big_log.len() as u64);
        assert_eq!(stats.compact_summary_bytes_returned, compacted.summary_bytes as u64);
        assert!(stats.estimated_lead_tokens_saved > 4_000);
        assert!(stats.compression_ratio > 15.0);

        let sess_stats = coord.session_stats("sess-a:tab-1").unwrap();
        assert_eq!(sess_stats.delegated_turns, 1);

        // Resetting session clears its budget & per-session stats while preserving global stats.
        coord.reset_session("sess-a:tab-1");
        assert!(coord.session_stats("sess-a:tab-1").is_none());
        assert_eq!(coord.session_turns_used("sess-a:tab-1"), 0);
        assert_eq!(coord.stats().delegated_turns, 1);
    }

    #[test]
    fn compactor_handles_multibyte_utf8_near_colons_without_panicking() {
        // Exact repro from P0 #8: 'é' is 2 bytes so idx - 12 lands on byte index 1 (inside 'é').
        let repro = compact_sidekick_output("éabcdefgh.rs:7", 4_000);
        assert!(!repro.truncated);
        assert_eq!(repro.summary, "éabcdefgh.rs:7");
        assert_eq!(repro.preserved_citations, 1);

        // Multi-byte emoji, accented letters, and CJK characters at every offset before `.ext:line`.
        let tricky_inputs = [
            "éabcdefgh.rs:7: unused variable",
            "🚀日本語/テスト.rs:42: assertion failed",
            "🔥a.ts:1",
            "ééééééa.py:99: ValueError",
            "中文路径/模块.tsx:128: error: type mismatch",
            "prefix 🚀🦀éé.go:55 suffix 日本語",
        ];
        for input in tricky_inputs {
            for limit in [16usize, 24, 48, 64, 4_000] {
                let compacted = compact_sidekick_output(input, limit);
                assert!(compacted.summary.chars().count() <= limit);
                let _ = extract_sidekick_findings(&compacted.summary, 4);
            }
        }

        // Large noisy log with multi-byte citation lines preserves the exact citation without panic.
        let mut noisy = String::new();
        for i in 0..300 {
            noisy.push_str(&format!("noise line {i} 日本語🚀 padding padding padding\n"));
        }
        noisy.push_str("éabcdefgh.rs:7: exact root cause\n");
        noisy.push_str("🚀日本語/mod.ts:42: secondary hit\n");
        let compacted = compact_sidekick_output(&noisy, 400);
        assert!(compacted.truncated);
        assert!(compacted.summary.chars().count() <= 400);
        assert!(compacted.summary.contains("éabcdefgh.rs:7"));
        let findings = extract_sidekick_findings(&compacted.summary, 4);
        assert!(findings.iter().any(|f| f.location == "éabcdefgh.rs:7"));
    }

    #[test]
    fn strict_ipc_parser_rejects_invalid_numeric_limits_while_legacy_loader_falls_back() {
        // Legacy persisted settings.json deserialization still gracefully normalizes invalid limits.
        let legacy: DualModelLoadoutSettings = serde_json::from_str(
            r#"{"enabled":true,"rules":{"maxSidekickTurns":0,"maxSummaryChars":10}}"#,
        )
        .unwrap();
        assert_eq!(legacy.rules.max_sidekick_turns, DEFAULT_MAX_SIDEKICK_TURNS);
        assert_eq!(legacy.rules.max_summary_chars, DEFAULT_MAX_SUMMARY_CHARS);

        // Strict IPC write parser MUST reject out-of-range or invalid numeric limits.
        let zero_turns = serde_json::json!({
            "enabled": true,
            "rules": { "maxSidekickTurns": 0 }
        });
        assert!(
            parse_and_validate_settings_json(zero_turns)
                .unwrap_err()
                .contains("maxSidekickTurns")
        );

        let too_many_turns = serde_json::json!({
            "enabled": true,
            "rules": { "maxSidekickTurns": 17 }
        });
        assert!(
            parse_and_validate_settings_json(too_many_turns)
                .unwrap_err()
                .contains("maxSidekickTurns")
        );

        let tiny_summary = serde_json::json!({
            "enabled": true,
            "rules": { "maxSummaryChars": 10 }
        });
        assert!(
            parse_and_validate_settings_json(tiny_summary)
                .unwrap_err()
                .contains("maxSummaryChars")
        );

        let huge_summary = serde_json::json!({
            "enabled": true,
            "rules": { "maxSummaryChars": 50000 }
        });
        assert!(
            parse_and_validate_settings_json(huge_summary)
                .unwrap_err()
                .contains("maxSummaryChars")
        );

        let non_numeric = serde_json::json!({
            "enabled": true,
            "rules": { "maxSidekickTurns": "4" }
        });
        assert!(parse_and_validate_settings_json(non_numeric).is_err());

        let negative_turns = serde_json::json!({
            "enabled": true,
            "rules": { "maxSidekickTurns": -1 }
        });
        assert!(parse_and_validate_settings_json(negative_turns).is_err());

        // Per-profile invalid numeric bounds are also strictly rejected.
        let bad_profile_rules = serde_json::json!({
            "enabled": true,
            "activeProfileId": "custom-1",
            "profiles": [{
                "id": "custom-1",
                "name": "Custom",
                "lead": { "harness": "claude", "model": "claude-opus-5-5" },
                "sidekick": { "harness": "claude", "model": "claude-haiku-5-5" },
                "rules": { "maxSidekickTurns": 0, "maxSummaryChars": 10 }
            }]
        });
        assert!(parse_and_validate_settings_json(bad_profile_rules).is_err());

        // Valid IPC write succeeds cleanly.
        let valid_ipc = serde_json::json!({
            "enabled": true,
            "activeProfileId": "frontier-fast",
            "rules": {
                "maxSidekickTurns": 6,
                "maxSummaryChars": 2048,
                "readOnlySidekick": true
            }
        });
        let parsed = parse_and_validate_settings_json(valid_ipc).unwrap();
        assert!(parsed.enabled);
        assert_eq!(parsed.rules.max_sidekick_turns, 6);
        assert_eq!(parsed.rules.max_summary_chars, 2048);
    }

    #[test]
    fn infer_task_kind_and_build_sidekick_config_enforce_read_only_and_routes() {
        assert_eq!(
            infer_delegation_task_kind("Find all callers of send_prompt_with_images"),
            DelegationTaskKind::RepoSearch
        );
        assert_eq!(
            infer_delegation_task_kind("Analyze the CI panic stack trace from stderr"),
            DelegationTaskKind::LogAnalysis
        );
        assert_eq!(
            infer_delegation_task_kind("Run cargo test for structured_chat"),
            DelegationTaskKind::TestRun
        );
        assert_eq!(
            infer_delegation_task_kind("Summarize git diff for settings.rs"),
            DelegationTaskKind::DiffSummary
        );
        assert_eq!(
            infer_delegation_task_kind("Refactor the authentication middleware and fix the bug"),
            DelegationTaskKind::ArchitectureOrEdit
        );
        assert_eq!(
            infer_delegation_task_kind("/compact"),
            DelegationTaskKind::ArchitectureOrEdit
        );

        let coord = SidekickCoordinator::default();
        let mut settings = enabled_settings();
        settings.active_profile_id = Some(PRESET_FRONTIER_LOCAL_OLLAMA.into());
        let plan = coord.plan_delegation(
            DelegationTaskKind::RepoSearch,
            "Find all Tauri commands",
            Some("/repo"),
            &settings,
        );
        let cfg = build_sidekick_session_config(
            &plan,
            "sess-1",
            "tab-1",
            PathBuf::from("/repo"),
            1,
            None,
        );
        assert_eq!(cfg.provider, ProviderKind::OpenCode);
        assert_eq!(cfg.permission_mode.as_deref(), Some("plan"));
        assert_eq!(cfg.tab_id, "tab-1-sidekick-1");
        assert!(cfg.ollama.is_some());
        assert_eq!(
            cfg.ollama.as_ref().unwrap().host,
            "http://127.0.0.1:11434"
        );
        assert!(cfg.system_prompt_append.as_deref().unwrap_or("").contains("STRICT READ-ONLY MODE"));
    }
}
