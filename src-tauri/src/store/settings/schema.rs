//! What each user setting accepts beyond its JSON type, in one table. The file
//! validator (`file::validate`) checks a settings file against it and
//! [`user_schema`] writes it into the published JSON schema, so an editor's
//! schema cannot say something the app does not enforce (PRO-140).
//!
//! The JSON type of every key comes from the same place for both: the settings
//! template (`file::TEMPLATE`, the defaults of [`super::Settings`]) and its
//! user-defined maps (`file::DYNAMIC_MAPS`). A key here is a dotted path in
//! that template, with `*` for one entry of a user-defined map.
use std::path::Path;

use anyhow::Result;
use serde_json::{Map, Value};

use super::file::DYNAMIC_MAPS;

/// The user file's own `$schema`: the copy kept beside it in `$TERMINALX_HOME`.
pub const USER_SCHEMA_REFERENCE: &str = "./schemas/settings.schema.json";
/// Where the user schema is kept, relative to `$TERMINALX_HOME`.
pub const USER_SCHEMA_PATH: &str = "schemas/settings.schema.json";
/// A repository file's `$schema`: the schema published with the source.
pub const REPOSITORY_SCHEMA_REFERENCE: &str = "https://raw.githubusercontent.com/terminalx-ai/terminalx/main/schemas/repository-settings.schema.json";

/// The schema this build was made with; a test keeps it equal to [`user_schema`].
pub const BUNDLED_USER_SCHEMA: &str = include_str!("../../../../schemas/settings.schema.json");

pub(crate) enum Rule {
    /// A string, one of these.
    OneOf(&'static [&'static str]),
    /// A string from these, or null.
    OneOfOrNull(&'static [&'static str]),
    /// A whole number, one of these.
    Intervals(&'static [u32]),
    /// A whole number from `min` to `max`.
    Whole { min: u32, max: u32 },
    /// A whole number from `min` to `max`, or null.
    WholeOrNull { min: u32, max: u32 },
    /// A finite floating-point or integer number in `min..=max`.
    NumberRange { min: f64, max: f64 },
    /// A number above 0 and at most `max`, or `"none"` (any case) for No limit.
    Cap { max: f64 },
    /// A string, or null for turned off.
    StringOrNull,
    /// A string or null; the schema lists the words this build knows. Any
    /// other string is still accepted, and read as the safest of them
    /// (`machines.listen`: a mistyped word opens no port), where refusing it
    /// would fall back to the previous or default value instead.
    /// The words are read by the schema generator only, which the tests run.
    KnownWords(#[cfg_attr(not(test), allow(dead_code))] &'static [&'static str]),
    /// True, false, or null for not answered.
    BoolOrNull,
    /// Fixed remote -> local port mappings (PRO-189).
    FixedPortMappings,
    /// The ACP agents a person added (`super::CustomAgent`): each an object of
    /// strings, with `args` a list of strings and `env` an object of strings.
    CustomAgents,
    /// Ordered fallback agents (`super::AgentFailoverTarget`): each an object
    /// with `harness` string and optional `model` / `effort`.
    FailoverChain,
    /// User-defined OS sandbox security profiles (`crate::os_sandbox::SecurityProfile`).
    SecurityProfiles,
    /// User-defined Lead + Sidekick dual-model loadout profiles (`crate::structured_chat::sidekick::DualModelLoadoutProfile`).
    DualModelLoadoutProfiles,
}

pub(crate) struct Constraint {
    pub key: &'static str,
    pub rule: Rule,
    /// What the file's error says when the value breaks the rule. Never the value.
    pub why: &'static str,
}

const fn one_of(key: &'static str, choices: &'static [&'static str]) -> Constraint {
    Constraint { key, rule: Rule::OneOf(choices), why: "unknown option" }
}
const fn one_of_or_null(key: &'static str, choices: &'static [&'static str]) -> Constraint {
    Constraint { key, rule: Rule::OneOfOrNull(choices), why: "unknown option" }
}
const fn intervals(key: &'static str, values: &'static [u32]) -> Constraint {
    Constraint { key, rule: Rule::Intervals(values), why: "choose one of the supported intervals" }
}
const fn whole(key: &'static str, min: u32, max: u32, why: &'static str) -> Constraint {
    Constraint { key, rule: Rule::Whole { min, max }, why }
}
const fn whole_or_null(key: &'static str, min: u32, max: u32, why: &'static str) -> Constraint {
    Constraint { key, rule: Rule::WholeOrNull { min, max }, why }
}
const fn cap(key: &'static str, max: f64, why: &'static str) -> Constraint {
    Constraint { key, rule: Rule::Cap { max }, why }
}

const PIECES: &str = "expected a number of pieces from 1 to 50";
const DIFF_LINES: &str = "expected a number of changed lines from 1 to 100000";
const WORKERS: &str = "expected a number of workers from 1 to 50";
const DOLLARS: &str = "expected dollars above 0, at most 10000, or \"none\" for no limit";
const TRIES: &str = "expected a number of tries from 1 to 6";
const CEILING: &str = "expected one of low, medium, high, xhigh or max";
const PERCENT: &str = "expected a percentage above 0, at most 100, or \"none\" for no limit";

pub(crate) const CONSTRAINTS: &[Constraint] = &[
    one_of("removeWorkspaceBehavior", &super::REMOVE_WORKSPACE_BEHAVIORS),
    one_of("statusBar.percent", &["used", "remaining"]),
    one_of("statusBar.usageMode", &["detailed", "compact"]),
    one_of("preferences.linkBrowser", &["terminalx", "system", "ask"]),
    one_of("preferences.branchSessions", &["tabs", "sidebar"]),
    one_of("preferences.updateChannel", &["stable", "beta"]),
    one_of("preferences.sendKey", &["enter", "mod+enter"]),
    one_of("preferences.completionSound", &["none", "soft-chime", "two-tone", "glass-tap", "typewriter-bell", "shutter-click", "raccoon-chirp", "bubble-pop", "wood-block"]),
    one_of("preferences.island", &["everything", "sessionName", "nothing", "off"]),
    one_of("preferences.fontScale", &["sm", "md", "lg"]),
    whole("preferences.appZoom", 50, 300, "expected a zoom percentage from 50 to 300"),
    one_of("preferences.codeFont", &["geist-mono", "ia-writer-mono", "custom"]),
    one_of("preferences.codeTheme", &["den", "catppuccin-mocha", "dracula", "nord", "tokyo-night", "gruvbox-dark", "solarized-dark", "catppuccin-latte", "github-light"]),
    one_of("preferences.markdownStyle", &["default", "tufte"]),
    whole("preferences.terminalFontSize", 10, 20, "expected a terminal font size from 10 to 20"),
    one_of("preferences.transcriptLayout", &["wide", "chat"]),
    one_of("preferences.sidebarLayout", &["simple", "list", "status"]),
    one_of("preferences.organizationDisplay", &["all", "one"]),
    one_of("preferences.theme", &["den", "slate", "moss", "ember"]),
    one_of("preferences.mode", &["system", "light", "dark"]),
    one_of("preferences.accent", &["default", "amber", "blue", "emerald", "coral", "violet", "teal", "rose"]),
    one_of("preferences.colourVision", &["default", "red-green", "blue-yellow"]),
    one_of("preferences.contrast", &["default", "low", "strong"]),
    one_of("preferences.openPrIn", &["github", "linear", "graphite"]),
    one_of("preferences.aiEditorModel", &["claude:haiku", "claude:sonnet"]),
    one_of("preferences.englishVariant", &["system", "en-US", "en-GB"]),
    one_of("preferences.onboardingStatus", &["pending", "completed", "dismissed"]),
    one_of("orchestrator.workerMode", &super::WORKER_MODES),
    one_of("orchestrator.projects.*.workerMode", &super::WORKER_MODES),
    intervals("agents.idleStopMinutes", &super::IDLE_STOP_MINUTES),
    one_of("agents.claudeOutputStyle", &super::CLAUDE_OUTPUT_STYLES),
    one_of("agents.codexPersonality", &super::CODEX_PERSONALITIES),
    one_of("agents.failover.contextMode", &super::FAILOVER_CONTEXT_MODES),
    whole(
        "agents.failover.maxHops",
        super::MIN_FAILOVER_MAX_HOPS,
        super::MAX_FAILOVER_MAX_HOPS,
        "expected a maximum switch count from 1 to 10",
    ),
    Constraint {
        key: "agents.failover.chain",
        rule: Rule::FailoverChain,
        why: "expected a list of fallback agents, each with a harness and optional model and effort",
    },
    intervals("conversations.archiveIdleDays", &super::ARCHIVE_IDLE_DAYS),
    intervals("mergedCleanup.graceMinutes", &super::GRACE_MINUTES),
    intervals("mergedCleanup.staleGraceHours", &super::STALE_GRACE_HOURS),
    intervals("statusBar.usageRefreshMinutes", &super::USAGE_REFRESH_MINUTES),
    whole("orchestrator.pieceLimit", 1, super::MAX_PIECE_LIMIT, PIECES),
    whole("orchestrator.projects.*.pieceLimit", 1, super::MAX_PIECE_LIMIT, PIECES),
    whole("orchestrator.reviewDiffLines", 1, super::MAX_REVIEW_DIFF_LINES, DIFF_LINES),
    whole("orchestrator.projects.*.reviewDiffLines", 1, super::MAX_REVIEW_DIFF_LINES, DIFF_LINES),
    // PRO-280: a run's limits. The budget and the window level take fractions; the counts do not.
    whole("orchestrator.workersPerRun", 1, super::MAX_WORKERS, WORKERS),
    whole("orchestrator.workersAtOnce", 1, super::MAX_WORKERS, WORKERS),
    whole("orchestrator.stallMinutes", 1, super::MAX_STALL_MINUTES, "expected minutes from 1 to 240"),
    // PRO-362: how many tries a piece gets and the effort escalation stops at.
    whole("orchestrator.triesPerPiece", 1, super::MAX_TRIES_PER_PIECE, TRIES),
    whole("orchestrator.projects.*.triesPerPiece", 1, super::MAX_TRIES_PER_PIECE, TRIES),
    Constraint { key: "orchestrator.effortCeiling", rule: Rule::OneOf(&crate::orchestration::routing::EFFORTS), why: CEILING },
    Constraint { key: "orchestrator.projects.*.effortCeiling", rule: Rule::OneOf(&crate::orchestration::routing::EFFORTS), why: CEILING },
    // PRO-335: a budget or the window level may also be "none", No limit.
    cap("orchestrator.budgetDollars", super::MAX_BUDGET_DOLLARS, DOLLARS),
    cap("orchestrator.projects.*.budgetDollars", super::MAX_BUDGET_DOLLARS, DOLLARS),
    cap("orchestrator.budgetPoints", 100.0, PERCENT),
    cap("orchestrator.projects.*.budgetPoints", 100.0, PERCENT),
    cap("orchestrator.windowCeiling", 100.0, PERCENT),
    cap("orchestrator.projects.*.windowCeiling", 100.0, PERCENT),
    // PRO-624: Swarm Mode defaults.
    Constraint { key: "orchestrator.swarmCoordinatorAgent", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.swarmCoordinatorModel", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.swarmCoordinatorEffort", rule: Rule::OneOfOrNull(&crate::orchestration::routing::EFFORTS), why: CEILING },
    Constraint { key: "orchestrator.swarmWorkerAgent", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.swarmWorkerModel", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.swarmWorkerEffort", rule: Rule::OneOfOrNull(&crate::orchestration::routing::EFFORTS), why: CEILING },
    one_of("orchestrator.swarmWorkspaceMode", &super::SWARM_WORKSPACE_MODES),
    whole(
        "orchestrator.swarmMaxMembers",
        super::MIN_SWARM_MAX_MEMBERS,
        super::MAX_SWARM_MAX_MEMBERS,
        "expected a number of swarm members from 2 to 16",
    ),
    Constraint { key: "orchestrator.swarmEnabledByDefault", rule: Rule::BoolOrNull, why: "expected true or false" },
    whole_or_null("orchestrator.swarmDefaultWorkers", 1, super::MAX_SWARM_DEFAULT_WORKERS, "expected a number of swarm workers from 1 to 15"),
    Constraint { key: "orchestrator.swarmDefaultTarget", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.projects.*.swarmEnabledByDefault", rule: Rule::BoolOrNull, why: "expected true or false" },
    whole_or_null("orchestrator.projects.*.swarmDefaultWorkers", 1, super::MAX_SWARM_DEFAULT_WORKERS, "expected a number of swarm workers from 1 to 15"),
    Constraint { key: "orchestrator.projects.*.swarmCoordinatorAgent", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.projects.*.swarmCoordinatorModel", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.projects.*.swarmCoordinatorEffort", rule: Rule::OneOfOrNull(&crate::orchestration::routing::EFFORTS), why: CEILING },
    Constraint { key: "orchestrator.projects.*.swarmWorkerAgent", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.projects.*.swarmWorkerModel", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "orchestrator.projects.*.swarmWorkerEffort", rule: Rule::OneOfOrNull(&crate::orchestration::routing::EFFORTS), why: CEILING },
    one_of_or_null("orchestrator.projects.*.swarmWorkspaceMode", &super::SWARM_WORKSPACE_MODES),
    whole_or_null(
        "orchestrator.projects.*.swarmMaxMembers",
        super::MIN_SWARM_MAX_MEMBERS,
        super::MAX_SWARM_MAX_MEMBERS,
        "expected a number of swarm members from 2 to 16",
    ),
    Constraint { key: "orchestrator.projects.*.swarmDefaultTarget", rule: Rule::StringOrNull, why: "expected a string or null" },
    whole("floating.retentionDays", 0, super::MAX_RETENTION_DAYS, "expected days from 0 to 3650"),
    // Turned off is written as null, and null is not "use the default".
    Constraint { key: "floating.shortcut", rule: Rule::StringOrNull, why: "expected a string" },
    Constraint { key: "island.shortcut", rule: Rule::StringOrNull, why: "expected a string" },
    // PRO-487: where a machine listens, and whether public callers are answered. Unset until someone chooses.
    Constraint { key: "machines.listen", rule: Rule::KnownWords(&["relay", "tailscale", "lan", "all"]), why: "expected one of relay, tailscale, lan or all" },
    Constraint { key: "machines.allowPublic", rule: Rule::BoolOrNull, why: "expected true or false" },
    Constraint { key: "pairing.remoteControl", rule: Rule::BoolOrNull, why: "expected true or false" },
    // PRO-189: cloud workspace port forwarding settings.
    one_of("portForwarding.strategy", &super::PORT_FORWARDING_STRATEGIES),
    whole("portForwarding.rangeFrom", 1, 65535, "expected a port from 1 to 65535"),
    whole("portForwarding.rangeTo", 1, 65535, "expected a port from 1 to 65535"),
    Constraint {
        key: "portForwarding.fixedMappings",
        rule: Rule::FixedPortMappings,
        why: "expected fixed port mappings with ports from 1 to 65535 and no duplicates",
    },
    Constraint { key: "agents.custom", rule: Rule::CustomAgents, why: "expected a list of agents, each with a name, a command, a list of args and an env object of strings" },
    whole(
        "terminal.scrollbackMb",
        super::MIN_TERMINAL_SCROLLBACK_MB,
        super::MAX_TERMINAL_SCROLLBACK_MB,
        "expected a scrollback size in MB from 1 to 64",
    ),
    // Executor (`executor.sh`) opt-in MCP Gateway settings.
    one_of("mcpGateway.mode", &super::MCP_GATEWAY_MODES),
    Constraint { key: "mcpGateway.defaultProfile", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "mcpGateway.projectProfiles.*.enabled", rule: Rule::BoolOrNull, why: "expected true or false" },
    Constraint { key: "mcpGateway.projectProfiles.*.profile", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "mcpGateway.projectProfiles.*.endpointUrl", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "mcpGateway.accountProfiles.*.enabled", rule: Rule::BoolOrNull, why: "expected true or false" },
    Constraint { key: "mcpGateway.accountProfiles.*.profile", rule: Rule::StringOrNull, why: "expected a string or null" },
    Constraint { key: "mcpGateway.accountProfiles.*.endpointUrl", rule: Rule::StringOrNull, why: "expected a string or null" },
    // Opt-in External MCP HTTP + OAuth 2.1 server settings (default: off, read-only, local only).
    whole(
        "externalMcp.port",
        super::MIN_EXTERNAL_MCP_PORT as u32,
        super::MAX_EXTERNAL_MCP_PORT as u32,
        "expected a port from 1024 to 65535",
    ),
    Constraint { key: "externalMcp.publicUrl", rule: Rule::StringOrNull, why: "expected a string or null" },
    // Local OS-level sandboxing and declarative security profiles (default: unrestricted / off).
    one_of_or_null("securityProfiles.enforcementOverride", &crate::os_sandbox::ENFORCEMENT_MODES),
    Constraint {
        key: "securityProfiles.profiles",
        rule: Rule::SecurityProfiles,
        why: "expected a list of valid custom security profiles",
    },
    // Lead + Sidekick dual-model loadout routing settings (default: enabled = false).
    Constraint {
        key: "dualModelLoadouts.activeProfileId",
        rule: Rule::StringOrNull,
        why: "expected a string or null",
    },
    whole(
        "dualModelLoadouts.rules.maxSummaryChars",
        crate::structured_chat::sidekick::MIN_MAX_SUMMARY_CHARS as u32,
        crate::structured_chat::sidekick::MAX_MAX_SUMMARY_CHARS as u32,
        "expected a summary length limit from 512 to 32000 characters",
    ),
    whole(
        "dualModelLoadouts.rules.maxSidekickTurns",
        crate::structured_chat::sidekick::MIN_MAX_SIDEKICK_TURNS,
        crate::structured_chat::sidekick::MAX_MAX_SIDEKICK_TURNS,
        "expected a sidekick turn limit from 1 to 16",
    ),
    Constraint {
        key: "dualModelLoadouts.profiles",
        rule: Rule::DualModelLoadoutProfiles,
        why: "expected a list of valid Lead + Sidekick dual-model loadout profiles",
    },
    // Portfolio quota pacing & agent sidebar control settings.
    Constraint {
        key: "portfolio.quotaReservePercent",
        rule: Rule::NumberRange {
            min: super::MIN_PORTFOLIO_QUOTA_RESERVE_PERCENT,
            max: super::MAX_PORTFOLIO_QUOTA_RESERVE_PERCENT,
        },
        why: "expected a quota reserve percentage from 0 to 50",
    },
    one_of("portfolio.agentSidebarControl", &super::PORTFOLIO_AGENT_SIDEBAR_CONTROLS),
];

pub(crate) fn constraint(key: &str) -> Option<&'static Constraint> {
    CONSTRAINTS.iter().find(|constraint| constraint.key == key)
}

/// The schema path of `name` inside the object at `pattern`: a user-defined
/// map's entries are all `*`.
pub(crate) fn child(pattern: &str, name: &str) -> String {
    if DYNAMIC_MAPS.contains_key(pattern) { format!("{pattern}.*") }
    else if pattern.is_empty() { name.to_owned() }
    else { format!("{pattern}.{name}") }
}

impl Rule {
    pub(crate) fn accepts(&self, value: &Value) -> bool {
        match self {
            Rule::OneOf(choices) => value.as_str().is_some_and(|text| choices.contains(&text)),
            Rule::OneOfOrNull(choices) => value.is_null() || value.as_str().is_some_and(|text| choices.contains(&text)),
            Rule::Intervals(values) => value.as_u64().is_some_and(|n| values.iter().any(|v| u64::from(*v) == n)),
            Rule::Whole { min, max } => value.as_u64().is_some_and(|n| (u64::from(*min)..=u64::from(*max)).contains(&n)),
            Rule::WholeOrNull { min, max } => value.is_null() || value.as_u64().is_some_and(|n| (u64::from(*min)..=u64::from(*max)).contains(&n)),
            Rule::NumberRange { min, max } => value.as_f64().is_some_and(|n| n.is_finite() && n >= *min && n <= *max),
            Rule::Cap { max } => super::Cap::from_value(value).is_some_and(|cap| cap.at().is_none_or(|v| v.is_finite() && v > 0.0 && v <= *max)),
            Rule::StringOrNull | Rule::KnownWords(_) => value.is_string() || value.is_null(),
            Rule::BoolOrNull => value.is_boolean() || value.is_null(),
            Rule::FixedPortMappings => {
                let Some(items) = value.as_array() else { return false };
                let mut remotes = std::collections::HashSet::new();
                let mut locals = std::collections::HashSet::new();
                for item in items {
                    let Some(obj) = item.as_object() else { return false };
                    if obj.keys().any(|k| !matches!(k.as_str(), "remotePort" | "localPort" | "note")) {
                        return false;
                    }
                    let Some(remote) = obj.get("remotePort").and_then(Value::as_u64).filter(|p| (1..=65535).contains(p)) else {
                        return false;
                    };
                    let Some(local) = obj.get("localPort").and_then(Value::as_u64).filter(|p| (1..=65535).contains(p)) else {
                        return false;
                    };
                    if let Some(note) = obj.get("note") {
                        if !note.is_string() {
                            return false;
                        }
                    }
                    if !remotes.insert(remote) || !locals.insert(local) {
                        return false;
                    }
                }
                true
            }
            Rule::CustomAgents => value.as_array().is_some_and(|items| items.iter().all(|item| item.as_object().is_some_and(|agent| agent.iter().all(|(key, field)| match key.as_str() {
                "id" | "name" | "command" => field.is_string(),
                // Written by earlier development builds, and not read.
                "approved" => true,
                "args" => field.as_array().is_some_and(|args| args.iter().all(Value::is_string)),
                "env" => field.as_object().is_some_and(|env| env.values().all(Value::is_string)),
                _ => false,
            })))),
            Rule::FailoverChain => value.as_array().is_some_and(|items| {
                items.iter().all(|item| {
                    item.as_object().is_some_and(|target| {
                        target.get("harness").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
                            && target.iter().all(|(key, field)| match key.as_str() {
                                "harness" | "model" => field.is_string(),
                                "effort" => field.is_string() || field.is_null(),
                                _ => false,
                            })
                    })
                })
            }),
            Rule::SecurityProfiles => value.as_array().is_some_and(|items| {
                let mut seen = std::collections::HashSet::new();
                items.iter().all(|item| {
                    let Some(obj) = item.as_object() else { return false };
                    if obj.keys().any(|k| {
                        !matches!(
                            k.as_str(),
                            "id"
                                | "name"
                                | "description"
                                | "builtin"
                                | "enforcement"
                                | "confineWritesToWorkspace"
                                | "writablePaths"
                                | "deniedReadPaths"
                                | "networkMode"
                                | "allowedDomains"
                                | "deniedDomains"
                                | "blockGitPush"
                                | "allowedMcpServers"
                        )
                    }) {
                        return false;
                    }
                    let Ok(profile) = serde_json::from_value::<crate::os_sandbox::SecurityProfile>(item.clone()) else {
                        return false;
                    };
                    seen.insert(profile.id.clone()) && profile.validate_custom().valid
                })
            }),
            Rule::DualModelLoadoutProfiles => {
                crate::structured_chat::sidekick::validate_profiles_json(value)
            }
        }
    }
}

/// Keep `$TERMINALX_HOME/schemas/settings.schema.json` this build's schema, so
/// the user file's `$schema` describes what this build accepts. It is written
/// only when its bytes differ: an editor watching it is not woken for nothing.
pub fn install_user_schema(home: &Path) -> Result<()> {
    let path = home.join(USER_SCHEMA_PATH);
    if std::fs::read(&path).is_ok_and(|bytes| bytes == BUNDLED_USER_SCHEMA.as_bytes()) { return Ok(()); }
    if let Some(parent) = path.parent() { std::fs::create_dir_all(parent)?; }
    crate::store::write_atomic(&path, BUNDLED_USER_SCHEMA.as_bytes())
}

/// The `$schema` the app writes into a file it saves, unless the person wrote one.
pub(crate) fn add_reference(document: &mut Map<String, Value>, reference: &str) {
    if !document.contains_key("$schema") { document.insert("$schema".into(), Value::String(reference.into())); }
}

/// Writes [`CONSTRAINTS`] and the template into the published schema. Only the
/// tests run it: they compare its output with the committed file, which is
/// what the app bundles and installs.
#[cfg(test)]
pub(crate) mod generator {
    use super::*;
    use std::collections::BTreeMap;
    use serde_json::json;
    use super::super::file::TEMPLATE;

    pub(crate) const DESCRIPTIONS: &str = include_str!("../../../../schemas/settings-descriptions.json");

    impl Rule {
        pub(crate) fn schema(&self) -> Value {
            match self {
                Rule::OneOf(choices) => json!({"type": "string", "enum": choices}),
                Rule::OneOfOrNull(choices) => {
                    let mut list: Vec<Value> = choices.iter().map(|s| json!(s)).collect();
                    list.push(Value::Null);
                    json!({"type": ["string", "null"], "enum": list})
                }
                Rule::Intervals(values) => json!({"type": "integer", "enum": values}),
                Rule::Whole { min, max } => json!({"type": "integer", "minimum": min, "maximum": max}),
                Rule::WholeOrNull { min, max } => json!({"type": ["integer", "null"], "minimum": min, "maximum": max}),
                Rule::NumberRange { min, max } => json!({"type": "number", "minimum": min, "maximum": max}),
                Rule::Cap { max } => json!({"anyOf": [
                    {"type": "number", "exclusiveMinimum": 0, "maximum": max},
                    {"type": "string", "pattern": "^\\s*[Nn][Oo][Nn][Ee]\\s*$", "description": "No limit."},
                ]}),
                Rule::StringOrNull => json!({"type": ["string", "null"]}),
                Rule::KnownWords(words) => {
                    let mut choices: Vec<Value> = words.iter().map(|word| json!(word)).collect();
                    choices.push(Value::Null);
                    json!({"type": ["string", "null"], "enum": choices})
                }
                Rule::BoolOrNull => json!({"type": ["boolean", "null"]}),
                Rule::FixedPortMappings => json!({
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["remotePort", "localPort"],
                        "additionalProperties": false,
                        "properties": {
                            "remotePort": {"type": "integer", "minimum": 1, "maximum": 65535},
                            "localPort": {"type": "integer", "minimum": 1, "maximum": 65535},
                            "note": {"type": "string"}
                        }
                    }
                }),
                Rule::CustomAgents => json!({
                    "type": "array",
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "id": {"type": "string"},
                            "name": {"type": "string"},
                            "command": {"type": "string"},
                            "args": {"type": "array", "items": {"type": "string"}},
                            "env": {"type": "object", "additionalProperties": {"type": "string"}},
                            "approved": {"description": "Not read: approvals are kept outside this file."}
                        }
                    }
                }),
                Rule::FailoverChain => json!({
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["harness"],
                        "additionalProperties": false,
                        "properties": {
                            "harness": {"type": "string"},
                            "model": {"type": "string"},
                            "effort": {"type": ["string", "null"]}
                        }
                    }
                }),
                Rule::SecurityProfiles => json!({
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["id", "name"],
                        "additionalProperties": false,
                        "properties": {
                            "id": {"type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,63}$"},
                            "name": {"type": "string", "minLength": 1, "maxLength": 120},
                            "description": {"type": "string"},
                            "builtin": {"type": "boolean"},
                            "enforcement": {"type": "string", "enum": crate::os_sandbox::ENFORCEMENT_MODES},
                            "confineWritesToWorkspace": {"type": "boolean"},
                            "writablePaths": {"type": "array", "items": {"type": "string"}},
                            "deniedReadPaths": {"type": "array", "items": {"type": "string"}},
                            "networkMode": {"type": "string", "enum": crate::os_sandbox::NETWORK_MODES},
                            "allowedDomains": {"type": "array", "items": {"type": "string"}},
                            "deniedDomains": {"type": "array", "items": {"type": "string"}},
                            "blockGitPush": {"type": "boolean"},
                            "allowedMcpServers": {"type": ["array", "null"], "items": {"type": "string"}}
                        }
                    }
                }),
                Rule::DualModelLoadoutProfiles => {
                    let role_schema = json!({
                        "type": "object",
                        "required": ["harness", "model"],
                        "additionalProperties": false,
                        "properties": {
                            "harness": {"type": "string", "minLength": 1, "maxLength": 64},
                            "model": {"type": "string", "minLength": 1, "maxLength": 200},
                            "effort": {"type": ["string", "null"], "enum": ["low", "medium", "high", "xhigh", "max", null]},
                            "routeProvider": {"type": ["string", "null"], "enum": ["native", "ollama", "openrouter", null]},
                            "baseUrl": {"type": ["string", "null"]}
                        }
                    });
                    json!({
                        "type": "array",
                        "maxItems": crate::structured_chat::sidekick::MAX_DUAL_MODEL_PROFILES,
                        "items": {
                            "type": "object",
                            "required": ["id", "name", "lead", "sidekick"],
                            "additionalProperties": false,
                            "properties": {
                                "id": {"type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,63}$"},
                                "name": {"type": "string", "minLength": 1, "maxLength": 120},
                                "description": {"type": "string", "maxLength": 512},
                                "lead": role_schema.clone(),
                                "sidekick": role_schema,
                                "rules": {
                                    "type": "object",
                                    "additionalProperties": false,
                                    "properties": {
                                        "delegateRepoSearch": {"type": "boolean"},
                                        "delegateLogParsing": {"type": "boolean"},
                                        "delegateTestLoops": {"type": "boolean"},
                                        "delegateDiffSummaries": {"type": "boolean"},
                                        "maxSummaryChars": {
                                            "type": "integer",
                                            "minimum": crate::structured_chat::sidekick::MIN_MAX_SUMMARY_CHARS,
                                            "maximum": crate::structured_chat::sidekick::MAX_MAX_SUMMARY_CHARS
                                        },
                                        "maxSidekickTurns": {
                                            "type": "integer",
                                            "minimum": crate::structured_chat::sidekick::MIN_MAX_SIDEKICK_TURNS,
                                            "maximum": crate::structured_chat::sidekick::MAX_MAX_SIDEKICK_TURNS
                                        },
                                        "readOnlySidekick": {"type": "boolean"}
                                    }
                                }
                            }
                        }
                    })
                }
            }
        }
    }

    /// The JSON type a template value stands for, as `file::validate` reads it.
    fn type_schema(expected: &Value) -> Value {
        match expected {
            Value::Array(_) => json!({"type": "array", "items": {"type": "string"}}),
            Value::Bool(_) => json!({"type": "boolean"}),
            Value::String(_) => json!({"type": "string"}),
            Value::Number(_) => json!({"type": "integer", "minimum": 0, "maximum": u32::MAX}),
            // An optional string the defaults leave unset (a credential, a device, a name).
            Value::Null => json!({"type": ["string", "null"]}),
            Value::Object(_) => json!({"type": "object"}),
        }
    }

    /// `orchestration::routing` reads its own rows (tier and effort per kind and
    /// agent); the defaults leave the table empty, so it is not in the template.
    fn routing() -> Value {
        json!({
            "type": "object",
            "description": "Changed rows of the orchestration routing table: which tier and effort a kind of piece starts on, per agent.",
            "additionalProperties": {"type": "object", "additionalProperties": {"type": "object"}},
        })
    }

    fn node(expected: &Value, pattern: &str, descriptions: &BTreeMap<String, String>) -> Value {
        let mut schema = if let Some(constraint) = constraint(pattern) {
            constraint.rule.schema()
        } else if let Some(entry) = DYNAMIC_MAPS.get(pattern) {
            json!({"type": "object", "additionalProperties": node(entry, &format!("{pattern}.*"), descriptions)})
        } else if let Value::Object(properties) = expected {
            let mut children: Map<String, Value> = properties.iter()
                .map(|(name, kind)| (name.clone(), node(kind, &child(pattern, name), descriptions)))
                .collect();
            if pattern == "orchestrator" || pattern == "orchestrator.projects.*" {
                let mut table = routing();
                if let Some(description) = descriptions.get(&child(pattern, "routing")) { table["description"] = Value::String(description.clone()); }
                children.insert("routing".into(), table);
            }
            if pattern.is_empty() {
                children.insert("$schema".into(), json!({"type": "string", "description": "The JSON schema editors check this file against."}));
            }
            json!({"type": "object", "properties": children, "additionalProperties": false})
        } else {
            type_schema(expected)
        };
        if let Some(description) = descriptions.get(pattern) {
            schema["description"] = Value::String(description.clone());
        }
        schema
    }

    /// The schema of `$TERMINALX_HOME/settings.json`, from the settings template,
    /// [`CONSTRAINTS`] and `schemas/settings-descriptions.json` (each key's
    /// Settings row). Keys this build does not know are allowed in the file and
    /// kept, but an editor flags them: this build ignores them.
    pub fn user_schema() -> Value {
        let descriptions: BTreeMap<String, String> = serde_json::from_str(DESCRIPTIONS).expect("bundled settings descriptions");
        let mut schema = node(&TEMPLATE, "", &descriptions);
        let object = schema.as_object_mut().expect("the template is an object");
        let mut head = Map::new();
        head.insert("$schema".into(), json!("https://json-schema.org/draft/2020-12/schema"));
        head.insert("title".into(), json!("TerminalX user settings"));
        head.insert("description".into(), json!("$TERMINALX_HOME/settings.json (default ~/.raccoon/settings.json). A missing key inherits its default; repository and managed settings are layered above this file."));
        head.append(object);
        Value::Object(head)
    }

    /// The text a schema file holds: pretty JSON and a final newline.
    pub fn text(schema: &Value) -> String {
        format!("{}\n", serde_json::to_string_pretty(schema).expect("schema JSON"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::generator::{text, user_schema, DESCRIPTIONS};
    use super::super::file::TEMPLATE;
    use serde_json::json;
    use std::collections::BTreeMap;

    fn schema_at<'a>(schema: &'a Value, path: &[&str]) -> &'a Value {
        path.iter().fold(schema, |node, name| if *name == "*" { &node["additionalProperties"] } else { &node["properties"][name] })
    }

    /// The committed schemas are the generated ones. After changing the
    /// settings template, a constraint, the layered registry or a description,
    /// regenerate them: `TERMINALX_WRITE_SCHEMAS=1 cargo t --lib store::settings::schema`.
    #[test]
    fn committed_schemas_are_the_generated_ones() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
        for (file, schema) in [
            ("schemas/settings.schema.json", user_schema()),
            ("schemas/repository-settings.schema.json", crate::store::configuration::repository_schema()),
        ] {
            let generated = text(&schema);
            let path = root.join(file);
            if std::env::var_os("TERMINALX_WRITE_SCHEMAS").is_some() { std::fs::write(&path, &generated).unwrap(); }
            let committed = std::fs::read_to_string(&path).unwrap_or_default();
            assert!(committed == generated, "{file} is stale: run `TERMINALX_WRITE_SCHEMAS=1 cargo t --lib store::settings::schema` in src-tauri and commit the result");
        }
        if std::env::var_os("TERMINALX_WRITE_SCHEMAS").is_none() {
            assert_eq!(BUNDLED_USER_SCHEMA, text(&user_schema()), "rebuild after regenerating: the bundled copy is compiled in");
        }
    }

    #[test]
    fn every_constraint_names_a_key_of_the_template_and_reaches_the_schema() {
        let schema = user_schema();
        for constraint in CONSTRAINTS {
            let path: Vec<&str> = constraint.key.split('.').collect();
            let node = schema_at(&schema, &path);
            assert_eq!(node, &{
                let mut expected = constraint.rule.schema();
                if let Some(description) = node.get("description") { expected["description"] = description.clone(); }
                expected
            }, "{}", constraint.key);
        }
        assert_eq!(schema_at(&schema, &["preferences", "theme"])["enum"], json!(["den", "slate", "moss", "ember"]));
        // Each key's description is its Settings row's, from settings-descriptions.json.
        let descriptions: BTreeMap<String, String> = serde_json::from_str(DESCRIPTIONS).unwrap();
        for (key, description) in &descriptions {
            let path: Vec<&str> = match key.strip_prefix("preferences.shortcuts.") {
                Some(_) => continue, // one row per shortcut action, all entries of one map
                None => key.split('.').collect(),
            };
            assert_eq!(schema_at(&schema, &path)["description"], description.as_str(), "{key}");
        }
    }

    #[test]
    fn the_validator_refuses_what_the_schema_forbids() {
        let schema = user_schema();
        // An enum: the schema's choices are the validator's.
        let choices = schema_at(&schema, &["preferences", "mode"])["enum"].as_array().unwrap().clone();
        for choice in &choices { super::super::file::check(&json!({"preferences": {"mode": choice}})).unwrap(); }
        assert!(super::super::file::check(&json!({"preferences": {"mode": "sepia"}})).unwrap_err().to_string().contains("preferences.mode"));
        let onboarding_choices = schema_at(&schema, &["preferences", "onboardingStatus"])["enum"].as_array().unwrap().clone();
        assert_eq!(onboarding_choices, vec![json!("pending"), json!("completed"), json!("dismissed")]);
        for choice in &onboarding_choices {
            super::super::file::check(&json!({"preferences": {"onboardingStatus": choice}})).unwrap();
        }
        assert!(super::super::file::check(&json!({"preferences": {"onboardingStatus": "skipped"}})).unwrap_err().to_string().contains("preferences.onboardingStatus"));
        // A range: both bounds are in, one past each is out.
        let limit = schema_at(&schema, &["orchestrator", "pieceLimit"]);
        let (min, max) = (limit["minimum"].as_u64().unwrap(), limit["maximum"].as_u64().unwrap());
        for ok in [min, max] { super::super::file::check(&json!({"orchestrator": {"pieceLimit": ok}})).unwrap(); }
        for bad in [min - 1, max + 1] {
            assert!(super::super::file::check(&json!({"orchestrator": {"pieceLimit": bad}})).unwrap_err().to_string().contains("orchestrator.pieceLimit"));
        }
        let project = schema_at(&schema, &["orchestrator", "projects", "*", "pieceLimit"]);
        assert_eq!((&project["minimum"], &project["maximum"]), (&limit["minimum"], &limit["maximum"]), "a project's piece limit has the app-wide bounds");
        assert!(super::super::file::check(&json!({"orchestrator": {"projects": {"/repo": {"pieceLimit": 0}}}})).is_err());
        // An interval set.
        let minutes = schema_at(&schema, &["agents", "idleStopMinutes"])["enum"].as_array().unwrap().clone();
        for ok in &minutes { super::super::file::check(&json!({"agents": {"idleStopMinutes": ok}})).unwrap(); }
        assert!(super::super::file::check(&json!({"agents": {"idleStopMinutes": 7}})).is_err());
        // A type: boolean, a list of strings, and a cap that may be "none".
        assert_eq!(schema_at(&schema, &["notifications"])["type"], "boolean");
        assert!(super::super::file::check(&json!({"notifications": "yes"})).is_err());
        assert_eq!(schema_at(&schema, &["extraBinDirs"]), &json!({"type": "array", "items": {"type": "string"}}));
        assert!(super::super::file::check(&json!({"extraBinDirs": [1]})).is_err());
        super::super::file::check(&json!({"orchestrator": {"budgetDollars": "none", "windowCeiling": 100}})).unwrap();
        assert!(super::super::file::check(&json!({"orchestrator": {"windowCeiling": 0}})).is_err());
        assert_eq!(schema_at(&schema, &["floating", "shortcut"])["type"], json!(["string", "null"]));
        // PRO-487: where a machine listens. The schema lists the choices; the file is not refused for
        // another word (it reads as "relay", which opens no port), only for another type.
        assert_eq!(schema_at(&schema, &["machines", "listen"])["enum"], json!(["relay", "tailscale", "lan", "all", null]));
        for ok in [json!("lan"), json!("everywhere"), Value::Null] { super::super::file::check(&json!({"machines": {"listen": ok}})).unwrap(); }
        assert!(super::super::file::check(&json!({"machines": {"listen": 4}})).unwrap_err().to_string().contains("machines.listen"));
        assert_eq!(schema_at(&schema, &["machines", "allowPublic"])["type"], json!(["boolean", "null"]));
        for ok in [json!(true), json!(false), Value::Null] { super::super::file::check(&json!({"machines": {"allowPublic": ok}})).unwrap(); }
        assert!(super::super::file::check(&json!({"machines": {"allowPublic": "yes"}})).unwrap_err().to_string().contains("machines.allowPublic"));
        // The defaults are valid, and every key of them is described by the schema.
        super::super::file::check(&TEMPLATE).unwrap();
        for name in TEMPLATE.as_object().unwrap().keys() { assert!(schema["properties"].get(name).is_some(), "{name}"); }
        assert!(schema["properties"]["orchestrator"]["properties"].get("routing").is_some());
    }

    #[test]
    fn the_user_schema_is_kept_current_and_written_only_when_it_differs() {
        let home = tempfile::tempdir().unwrap();
        install_user_schema(home.path()).unwrap();
        let path = home.path().join(USER_SCHEMA_PATH);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), BUNDLED_USER_SCHEMA);
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        install_user_schema(home.path()).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), modified, "same bytes: not rewritten");
        std::fs::write(&path, "{}").unwrap();
        install_user_schema(home.path()).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), BUNDLED_USER_SCHEMA);
    }
}
