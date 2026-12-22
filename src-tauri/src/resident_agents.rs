//! Resident Agents Engine: habits (cron), heartbeats (periodic wake + missed-beat detection),
//! scoped `/operator` capability policy, and `>= 80%` automatic context-window rotation (PRO-616).
//!
//! Adapted cleanly from MIT-licensed resident persona, inactivity-heartbeat, and bounded
//! context-rotation patterns, rewritten in pure Rust for TerminalX.
//!
//! Compiles cleanly in both the full desktop build (`desktop` feature) and the headless
//! `terminalx-serve` workspace build (`--no-default-features`).

use std::path::{Component, Path};
use std::str::FromStr;

use chrono::{DateTime, Duration, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};

/// Default context utilization threshold (`80%`) at which automatic rotation triggers.
pub const DEFAULT_CONTEXT_ROTATION_THRESHOLD: f64 = 0.80;
/// Default number of most-recent exchanges kept at fuller fidelity in a rotation handoff.
pub const DEFAULT_KEEP_RECENT_EXCHANGES: usize = 2;
/// Default number of earlier exchanges summarized into one-line bullets in a rotation handoff.
pub const DEFAULT_MAX_EARLIER_EXCHANGES: usize = 10;
/// Default hard character cap on the rotation handoff summary.
pub const DEFAULT_MAX_HANDOFF_CHARS: usize = 12_000;
/// Default heartbeat interval in minutes.
pub const DEFAULT_HEARTBEAT_INTERVAL_MINUTES: u32 = 30;
/// Default grace window (minutes) before a due heartbeat is classified as missed.
pub const DEFAULT_HEARTBEAT_GRACE_MINUTES: u32 = 5;
/// Default maximum backoff cap for consecutive quiet heartbeats (4 hours).
pub const DEFAULT_HEARTBEAT_MAX_BACKOFF_MINUTES: u32 = 240;
/// Hard ceiling on habit occurrences returned in a single query.
pub const MAX_HABIT_OCCURRENCES: usize = 50;

// ---------------------------------------------------------------------------
// 1. Scoped `/operator` Capability Policy
// ---------------------------------------------------------------------------

/// Capability policy restricting what a resident persona can do under `/operator`.
/// Destructive actions are denied by default (`deny_destructive: true`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorScope {
    /// Whether `/operator` app/tool access is enabled for this resident persona.
    pub enabled: bool,
    /// Allowlist of permitted tool names (e.g. `"read_file"`, `"git_status"`, `"search"`).
    /// Empty means no tools are permitted.
    #[serde(default)]
    pub allowed_tools: Vec<String>,
    /// Allowlist of repository-relative path prefixes (e.g. `"src/"`, `"docs/"`, `"."`).
    /// Path traversal (`..`) and absolute paths outside the repo are always denied.
    #[serde(default)]
    pub allowed_repo_paths: Vec<String>,
    /// Deny destructive tools, destructive file mutations, or destructive shell commands.
    /// Defaults to `true`.
    #[serde(default = "default_true")]
    pub deny_destructive: bool,
    /// Maximum concurrent background sessions this persona may launch.
    #[serde(default = "default_max_sessions")]
    pub max_concurrent_sessions: u32,
}

fn default_true() -> bool {
    true
}

fn default_max_sessions() -> u32 {
    2
}

impl Default for OperatorScope {
    fn default() -> Self {
        Self {
            enabled: false,
            allowed_tools: Vec::new(),
            allowed_repo_paths: Vec::new(),
            deny_destructive: true,
            max_concurrent_sessions: default_max_sessions(),
        }
    }
}

/// An action requested by a resident persona under `/operator`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum OperatorAction {
    ToolCall {
        tool: String,
        #[serde(default)]
        destructive: bool,
    },
    RepoPathAccess {
        path: String,
        #[serde(default)]
        write: bool,
        #[serde(default)]
        destructive: bool,
    },
    ShellCommand {
        command: String,
        #[serde(default)]
        destructive: bool,
    },
}

/// Policy evaluation result for an [`OperatorAction`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum OperatorPolicyDecision {
    Allowed,
    Denied { reason: String },
}

const DESTRUCTIVE_SHELL_PATTERNS: &[&str] = &[
    "rm -rf",
    "rm -fr",
    "git reset --hard",
    "git clean -fd",
    "git clean -xfd",
    "git push --force",
    "git push -f",
    "git branch -d",
    "drop table",
    "drop database",
    "mkfs",
    "dd if=",
];

pub(crate) fn normalize_relative_repo_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err("repository path cannot be empty".into());
    }
    let path = Path::new(&trimmed);
    if path.is_absolute() {
        return Err(format!("absolute path '{raw}' is outside repository scope"));
    }
    let mut parts: Vec<String> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if !s.is_empty() {
                    parts.push(s.into_owned());
                }
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path traversal is not permitted: '{raw}'"));
            }
        }
    }
    Ok(parts.join("/"))
}

fn path_matches_prefix(candidate: &str, allowed_prefix: &str) -> bool {
    if allowed_prefix.is_empty() || allowed_prefix == "." {
        return true;
    }
    let prefix = allowed_prefix.trim_end_matches('/');
    candidate == prefix || candidate.starts_with(&format!("{prefix}/"))
}

fn looks_destructive_shell(command: &str) -> bool {
    let lowered = command.to_lowercase();
    let collapsed = lowered.split_whitespace().collect::<Vec<_>>().join(" ");
    DESTRUCTIVE_SHELL_PATTERNS
        .iter()
        .any(|pattern| collapsed.contains(pattern))
}

impl OperatorScope {
    /// Evaluate whether `action` is permitted under this persona's `/operator` scope.
    ///
    /// Nothing calls this yet: residents are templates and do not run. Whatever
    /// makes them run must ask here before each action.
    pub fn evaluate(&self, action: &OperatorAction) -> OperatorPolicyDecision {
        if !self.enabled {
            return OperatorPolicyDecision::Denied {
                reason: "/operator scope is disabled for this resident persona".into(),
            };
        }

        match action {
            OperatorAction::ToolCall { tool, destructive } => {
                if *destructive && self.deny_destructive {
                    return OperatorPolicyDecision::Denied {
                        reason: format!(
                            "destructive tool call '{tool}' is blocked by deny_destructive policy"
                        ),
                    };
                }
                let normalized = tool.trim();
                let allowed = self
                    .allowed_tools
                    .iter()
                    .any(|entry| entry.eq_ignore_ascii_case(normalized));
                if allowed {
                    OperatorPolicyDecision::Allowed
                } else {
                    OperatorPolicyDecision::Denied {
                        reason: format!("tool '{normalized}' is not in allowed_tools"),
                    }
                }
            }
            OperatorAction::RepoPathAccess {
                path,
                write: _,
                destructive,
            } => {
                if *destructive && self.deny_destructive {
                    return OperatorPolicyDecision::Denied {
                        reason: format!(
                            "destructive file operation on '{path}' is blocked by deny_destructive policy"
                        ),
                    };
                }
                let normalized = match normalize_relative_repo_path(path) {
                    Ok(norm) => norm,
                    Err(reason) => return OperatorPolicyDecision::Denied { reason },
                };
                if self.allowed_repo_paths.is_empty() {
                    return OperatorPolicyDecision::Denied {
                        reason: "no allowed_repo_paths configured in operator scope".into(),
                    };
                }
                let permitted = self.allowed_repo_paths.iter().any(|allowed_raw| {
                    normalize_relative_repo_path(allowed_raw)
                        .map(|prefix| path_matches_prefix(&normalized, &prefix))
                        .unwrap_or(false)
                });
                if permitted {
                    OperatorPolicyDecision::Allowed
                } else {
                    OperatorPolicyDecision::Denied {
                        reason: format!(
                            "path '{normalized}' is outside allowed_repo_paths"
                        ),
                    }
                }
            }
            OperatorAction::ShellCommand {
                command,
                destructive,
            } => {
                if (*destructive || looks_destructive_shell(command)) && self.deny_destructive {
                    return OperatorPolicyDecision::Denied {
                        reason: "destructive shell command is blocked by deny_destructive policy"
                            .into(),
                    };
                }
                let shell_allowed = self
                    .allowed_tools
                    .iter()
                    .any(|entry| entry.eq_ignore_ascii_case("shell") || entry.eq_ignore_ascii_case("run_command"));
                if shell_allowed {
                    OperatorPolicyDecision::Allowed
                } else {
                    OperatorPolicyDecision::Denied {
                        reason: "shell execution tool is not permitted in allowed_tools".into(),
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Habits (Cron-Scheduled Tasks)
// ---------------------------------------------------------------------------

/// A cron-scheduled recurring habit owned by a resident persona.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HabitSchedule {
    pub id: String,
    pub name: String,
    /// Standard 5-field cron (`min hour dom month dow`, e.g. `"0 9 * * 1-5"`)
    /// or 6/7-field `cron` crate expression.
    pub cron_expression: String,
    /// IANA timezone name (e.g. `"UTC"`, `"America/New_York"`).
    #[serde(default = "default_timezone")]
    pub timezone: String,
    /// Prompt executed when this habit fires.
    pub prompt: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Stay quiet when the habit run finds nothing actionable to report.
    #[serde(default = "default_true")]
    pub quiet_if_nothing_to_report: bool,
    pub last_run_at: Option<DateTime<Utc>>,
}

fn default_timezone() -> String {
    "UTC".to_string()
}

/// A habit that has become due relative to a reference timestamp.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DueHabit {
    pub habit_id: String,
    pub habit_name: String,
    pub scheduled_for: DateTime<Utc>,
    pub missed_occurrences: u32,
}

fn unix_dow_token_to_name(token: &str) -> String {
    match token {
        "0" | "7" => "SUN".into(),
        "1" => "MON".into(),
        "2" => "TUE".into(),
        "3" => "WED".into(),
        "4" => "THU".into(),
        "5" => "FRI".into(),
        "6" => "SAT".into(),
        other => other.to_string(),
    }
}

/// Convert UNIX 5-field numeric day-of-week (`0`/`7`=Sun, `1`=Mon..`6`=Sat) into unambiguous
/// weekday names expected by the `cron` crate (`1`=Sun..`7`=Sat).
fn normalize_unix_dow_field(field: &str) -> String {
    field
        .split(',')
        .map(|part| {
            let (base, step) = match part.split_once('/') {
                Some((lhs, rhs)) => (lhs, Some(rhs)),
                None => (part, None),
            };
            let converted = if let Some((start, end)) = base.split_once('-') {
                format!(
                    "{}-{}",
                    unix_dow_token_to_name(start),
                    unix_dow_token_to_name(end)
                )
            } else {
                unix_dow_token_to_name(base)
            };
            match step {
                Some(s) => format!("{converted}/{s}"),
                None => converted,
            }
        })
        .collect::<Vec<_>>()
        .join(",")
}

/// Parse a 5-field (standard UNIX cron) or 6/7-field expression into a [`cron::Schedule`].
pub fn parse_habit_cron(expression: &str) -> Result<cron::Schedule, String> {
    let trimmed = expression.trim();
    if trimmed.is_empty() {
        return Err("cron expression cannot be empty".into());
    }
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    let normalized = match fields.len() {
        5 => {
            let dow = normalize_unix_dow_field(fields[4]);
            format!(
                "0 {} {} {} {} {}",
                fields[0], fields[1], fields[2], fields[3], dow
            )
        }
        6 | 7 => trimmed.to_string(),
        n => {
            return Err(format!(
                "cron expression must have 5, 6, or 7 fields (got {n})"
            ));
        }
    };
    cron::Schedule::from_str(&normalized)
        .map_err(|e| format!("invalid cron expression '{trimmed}': {e}"))
}

/// Parse an IANA timezone string, defaulting to `UTC` if blank.
pub fn parse_timezone(tz: &str) -> Result<Tz, String> {
    let trimmed = tz.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("utc") {
        return Ok(Tz::UTC);
    }
    Tz::from_str(trimmed).map_err(|e| format!("invalid timezone '{trimmed}': {e}"))
}

/// Compute the next `count` UTC firing timestamps for a habit cron schedule after `after`.
pub fn next_habit_occurrences(
    cron_expression: &str,
    timezone: &str,
    after: DateTime<Utc>,
    count: usize,
) -> Result<Vec<DateTime<Utc>>, String> {
    if count == 0 {
        return Ok(Vec::new());
    }
    let capped = count.min(MAX_HABIT_OCCURRENCES);
    let schedule = parse_habit_cron(cron_expression)?;
    let tz = parse_timezone(timezone)?;
    let localized = after.with_timezone(&tz);

    Ok(schedule
        .after(&localized)
        .take(capped)
        .map(|dt| dt.with_timezone(&Utc))
        .collect())
}

/// Evaluate which enabled habits on `persona` have at least one firing due at or before `now`.
///
/// Uses each habit's `last_run_at` cursor (or `now - 24h` if never run before) and counts
/// how many occurrences elapsed up to `now`.
pub fn due_habits(persona: &ResidentPersona, now: DateTime<Utc>) -> Result<Vec<DueHabit>, String> {
    let mut due = Vec::new();
    for habit in &persona.habits {
        if !habit.enabled {
            continue;
        }
        let schedule = parse_habit_cron(&habit.cron_expression)?;
        let tz = parse_timezone(&habit.timezone)?;
        let cursor = habit
            .last_run_at
            .unwrap_or_else(|| now - Duration::hours(24));
        if cursor >= now {
            continue;
        }
        let localized_cursor = cursor.with_timezone(&tz);
        let mut latest_due: Option<DateTime<Utc>> = None;
        let mut count: u32 = 0;

        for occurrence in schedule.after(&localized_cursor) {
            let utc_occ = occurrence.with_timezone(&Utc);
            if utc_occ > now {
                break;
            }
            latest_due = Some(utc_occ);
            count = count.saturating_add(1);
            if count >= 1_000 {
                break;
            }
        }

        if let Some(scheduled_for) = latest_due {
            due.push(DueHabit {
                habit_id: habit.id.clone(),
                habit_name: habit.name.clone(),
                scheduled_for,
                missed_occurrences: count.saturating_sub(1),
            });
        }
    }
    Ok(due)
}

// ---------------------------------------------------------------------------
// 3. Heartbeats (Periodic Wake Interval + Missed-Beat Detection)
// ---------------------------------------------------------------------------

/// Periodic heartbeat configuration & runtime cursor for a resident persona.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Base wake interval in minutes (0 disables heartbeats).
    #[serde(default = "default_heartbeat_interval")]
    pub interval_minutes: u32,
    /// Grace window in minutes past the scheduled beat before reporting missed beats.
    #[serde(default = "default_heartbeat_grace")]
    pub missed_beat_grace_minutes: u32,
    /// Upper cap (minutes) when consecutive quiet beats double the interval.
    #[serde(default = "default_heartbeat_max_backoff")]
    pub max_backoff_minutes: u32,
    /// Consecutive quiet heartbeats that reported nothing actionable.
    #[serde(default)]
    pub quiet_streak: u32,
    /// Timestamp of the last completed or skipped heartbeat.
    pub last_beat_at: Option<DateTime<Utc>>,
    /// Timestamp of the last user/session activity (resets quiet backoff when newer than `last_beat_at`).
    pub last_activity_at: Option<DateTime<Utc>>,
    /// Short bounded log of recent heartbeat reports to avoid duplicate proposals.
    #[serde(default)]
    pub recent_reports: Vec<String>,
}

fn default_heartbeat_interval() -> u32 {
    DEFAULT_HEARTBEAT_INTERVAL_MINUTES
}

fn default_heartbeat_grace() -> u32 {
    DEFAULT_HEARTBEAT_GRACE_MINUTES
}

fn default_heartbeat_max_backoff() -> u32 {
    DEFAULT_HEARTBEAT_MAX_BACKOFF_MINUTES
}

impl Default for HeartbeatConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            interval_minutes: DEFAULT_HEARTBEAT_INTERVAL_MINUTES,
            missed_beat_grace_minutes: DEFAULT_HEARTBEAT_GRACE_MINUTES,
            max_backoff_minutes: DEFAULT_HEARTBEAT_MAX_BACKOFF_MINUTES,
            quiet_streak: 0,
            last_beat_at: None,
            last_activity_at: None,
            recent_reports: Vec::new(),
        }
    }
}

/// Live heartbeat evaluation status including missed-beat detection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HeartbeatStatus {
    Disabled,
    Scheduled {
        next_beat_at: DateTime<Utc>,
        effective_interval_minutes: u32,
    },
    Due {
        overdue_by_seconds: i64,
        effective_interval_minutes: u32,
    },
    Missed {
        missed_beats: u32,
        overdue_by_seconds: i64,
        effective_interval_minutes: u32,
    },
}

/// Compute effective heartbeat interval in minutes, applying exponential backoff
/// after 3 consecutive quiet beats (reset whenever activity happened after the last beat).
pub fn effective_heartbeat_interval_minutes(cfg: &HeartbeatConfig) -> u32 {
    if !cfg.enabled || cfg.interval_minutes == 0 {
        return 0;
    }
    let streak = match (cfg.last_activity_at, cfg.last_beat_at) {
        (Some(activity), Some(beat)) if activity > beat => 0,
        _ => cfg.quiet_streak,
    };
    let base = cfg.interval_minutes as u64;
    if streak < 3 {
        return cfg.interval_minutes;
    }
    let shift = (streak - 2).min(4);
    let cap = (cfg.max_backoff_minutes as u64).max(base);
    (base << shift).min(cap) as u32
}

/// Evaluate whether a persona's heartbeat is disabled, scheduled, due, or has missed beats.
pub fn evaluate_heartbeat(cfg: &HeartbeatConfig, now: DateTime<Utc>) -> HeartbeatStatus {
    let effective_minutes = effective_heartbeat_interval_minutes(cfg);
    if effective_minutes == 0 {
        return HeartbeatStatus::Disabled;
    }

    let interval = Duration::minutes(effective_minutes as i64);
    let anchor = match (cfg.last_beat_at, cfg.last_activity_at) {
        (Some(beat), Some(act)) => beat.max(act),
        (Some(beat), None) => beat,
        (None, Some(act)) => act,
        (None, None) => {
            return HeartbeatStatus::Due {
                overdue_by_seconds: 0,
                effective_interval_minutes: effective_minutes,
            };
        }
    };

    let next_beat_at = anchor + interval;
    if now < next_beat_at {
        return HeartbeatStatus::Scheduled {
            next_beat_at,
            effective_interval_minutes: effective_minutes,
        };
    }

    let overdue = now.signed_duration_since(next_beat_at);
    let overdue_by_seconds = overdue.num_seconds().max(0);
    let grace_seconds = (cfg.missed_beat_grace_minutes as i64) * 60;

    if overdue_by_seconds > grace_seconds {
        let interval_seconds = (effective_minutes as i64) * 60;
        let missed_beats = ((overdue_by_seconds / interval_seconds).max(0) + 1) as u32;
        HeartbeatStatus::Missed {
            missed_beats,
            overdue_by_seconds,
            effective_interval_minutes: effective_minutes,
        }
    } else {
        HeartbeatStatus::Due {
            overdue_by_seconds,
            effective_interval_minutes: effective_minutes,
        }
    }
}

// ---------------------------------------------------------------------------
// 4. `>= 80%` Automatic Context-Window Rotation
// ---------------------------------------------------------------------------

/// Policy governing automatic context-window rotation and bounded handoff generation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextRotationPolicy {
    /// Utilization ratio in `(0.0, 1.0]` that triggers clean context rotation (default `0.80`).
    #[serde(default = "default_rotation_threshold")]
    pub threshold_ratio: f64,
    /// Number of most-recent user/assistant exchanges kept at higher detail.
    #[serde(default = "default_keep_recent_exchanges")]
    pub keep_recent_exchanges: usize,
    /// Number of earlier exchanges condensed into one-line bullets.
    #[serde(default = "default_max_earlier_exchanges")]
    pub max_earlier_exchanges: usize,
    /// Hard upper bound (in Unicode scalar values) on the generated handoff summary.
    #[serde(default = "default_max_handoff_chars")]
    pub max_handoff_chars: usize,
}

fn default_rotation_threshold() -> f64 {
    DEFAULT_CONTEXT_ROTATION_THRESHOLD
}
fn default_keep_recent_exchanges() -> usize {
    DEFAULT_KEEP_RECENT_EXCHANGES
}
fn default_max_earlier_exchanges() -> usize {
    DEFAULT_MAX_EARLIER_EXCHANGES
}
fn default_max_handoff_chars() -> usize {
    DEFAULT_MAX_HANDOFF_CHARS
}

impl Default for ContextRotationPolicy {
    fn default() -> Self {
        Self {
            threshold_ratio: DEFAULT_CONTEXT_ROTATION_THRESHOLD,
            keep_recent_exchanges: DEFAULT_KEEP_RECENT_EXCHANGES,
            max_earlier_exchanges: DEFAULT_MAX_EARLIER_EXCHANGES,
            max_handoff_chars: DEFAULT_MAX_HANDOFF_CHARS,
        }
    }
}

impl ContextRotationPolicy {
    /// Effective clamped threshold ratio in `(0.05, 1.0]`.
    pub fn effective_threshold(&self) -> f64 {
        if !self.threshold_ratio.is_finite() || self.threshold_ratio <= 0.0 {
            DEFAULT_CONTEXT_ROTATION_THRESHOLD
        } else {
            self.threshold_ratio.clamp(0.05, 1.0)
        }
    }
}

/// Snapshot of a resident persona session's token usage against its context window.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageSample {
    pub used_tokens: u64,
    pub max_context_tokens: u64,
    #[serde(default = "default_generation")]
    pub session_generation: u32,
}

fn default_generation() -> u32 {
    1
}

/// One user/assistant exchange summarized into a rotation handoff brief.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationExchange {
    pub user: String,
    pub assistant: String,
}

/// Outcome of evaluating whether a session must rotate its context window.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextRotationDecision {
    pub should_rotate: bool,
    pub utilization: f64,
    pub threshold_ratio: f64,
    pub remaining_tokens: u64,
    pub current_generation: u32,
    pub next_generation: u32,
    pub reason: String,
}

/// Bounded handoff envelope seeded into the freshly rotated session generation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationHandoff {
    pub persona_id: String,
    pub previous_generation: u32,
    pub next_generation: u32,
    pub utilization: f64,
    pub summary: String,
    pub preserved_habit_ids: Vec<String>,
    pub heartbeat_cursor: Option<DateTime<Utc>>,
    pub truncated: bool,
}

/// Evaluate whether `(used_tokens, max_context_tokens)` triggers automatic context rotation (`>= 80%` by default).
pub fn evaluate_context_rotation(
    sample: &ContextUsageSample,
    policy: &ContextRotationPolicy,
) -> ContextRotationDecision {
    let threshold = policy.effective_threshold();
    let current_gen = sample.session_generation.max(1);

    if sample.max_context_tokens == 0 {
        return ContextRotationDecision {
            should_rotate: false,
            utilization: 0.0,
            threshold_ratio: threshold,
            remaining_tokens: 0,
            current_generation: current_gen,
            next_generation: current_gen,
            reason: "max_context_tokens is 0; rotation skipped".into(),
        };
    }

    let raw_utilization = sample.used_tokens as f64 / sample.max_context_tokens as f64;
    let utilization = raw_utilization.clamp(0.0, 1.0);
    let remaining_tokens = sample.max_context_tokens.saturating_sub(sample.used_tokens);
    let should_rotate = raw_utilization >= threshold;
    let next_generation = if should_rotate {
        current_gen.saturating_add(1)
    } else {
        current_gen
    };

    let pct = (raw_utilization * 100.0).min(100.0);
    let thresh_pct = threshold * 100.0;
    let reason = if should_rotate {
        format!(
            "Context utilization {pct:.1}% reached rotation threshold ({thresh_pct:.0}%); rotate to generation {next_generation}."
        )
    } else {
        format!(
            "Context utilization {pct:.1}% is below rotation threshold ({thresh_pct:.0}%); keep generation {current_gen}."
        )
    };

    ContextRotationDecision {
        should_rotate,
        utilization,
        threshold_ratio: threshold,
        remaining_tokens,
        current_generation: current_gen,
        next_generation,
        reason,
    }
}

fn clip_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut iter = text.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    let truncated = iter.next().is_some();
    (collected, truncated)
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Build a bounded rotation handoff summary & advance session generation while preserving
/// the resident persona's habit IDs and heartbeat cursor continuity.
pub fn build_rotation_handoff(
    persona: &ResidentPersona,
    sample: &ContextUsageSample,
    exchanges: &[RotationExchange],
    policy: &ContextRotationPolicy,
) -> RotationHandoff {
    let decision = evaluate_context_rotation(sample, policy);
    let prev_gen = sample.session_generation.max(1);
    let next_gen = prev_gen.saturating_add(1);

    let keep_recent = policy.keep_recent_exchanges;
    let split = exchanges.len().saturating_sub(keep_recent);

    let earlier_lines: Vec<String> = exchanges[..split]
        .iter()
        .rev()
        .take(policy.max_earlier_exchanges)
        .rev()
        .map(|ex| {
            let line = format!(
                "- User: {} -> Assistant: {}",
                collapse_whitespace(&ex.user),
                collapse_whitespace(&ex.assistant)
            );
            clip_chars(&line, 280).0
        })
        .collect();

    let recent_blocks: Vec<String> = exchanges[split..]
        .iter()
        .map(|ex| {
            format!(
                "User: {}\nAssistant: {}",
                clip_chars(&ex.user, 1_500).0,
                clip_chars(&ex.assistant, 2_000).0
            )
        })
        .collect();

    let preserved_habit_ids: Vec<String> = persona
        .habits
        .iter()
        .filter(|h| h.enabled)
        .map(|h| h.id.clone())
        .collect();

    let mut sections = vec![format!(
        "Context rotated for resident persona '{}' ({}) from generation {} -> {} at {:.1}% utilization.",
        persona.name,
        persona.id,
        prev_gen,
        next_gen,
        decision.utilization * 100.0
    )];

    if !preserved_habit_ids.is_empty() {
        sections.push(format!(
            "Active habits preserved: {}",
            preserved_habit_ids.join(", ")
        ));
    }

    if let Some(beat) = persona.heartbeat.last_beat_at {
        sections.push(format!("Last heartbeat cursor: {}", beat.to_rfc3339()));
    }

    if !earlier_lines.is_empty() {
        sections.push(format!("Earlier exchanges:\n{}", earlier_lines.join("\n")));
    }

    if !recent_blocks.is_empty() {
        sections.push(format!("Recent exchanges:\n{}", recent_blocks.join("\n\n")));
    }

    let raw_summary = sections.join("\n\n");
    let max_chars = policy.max_handoff_chars.max(256);
    let (mut summary, truncated) = clip_chars(&raw_summary, max_chars);
    if truncated {
        let suffix = "... [truncated]";
        let keep = max_chars.saturating_sub(suffix.len());
        summary = format!("{}{suffix}", clip_chars(&raw_summary, keep).0);
    }

    RotationHandoff {
        persona_id: persona.id.clone(),
        previous_generation: prev_gen,
        next_generation: next_gen,
        utilization: decision.utilization,
        summary,
        preserved_habit_ids,
        heartbeat_cursor: persona.heartbeat.last_beat_at,
        truncated,
    }
}

// ---------------------------------------------------------------------------
// 5. Resident Persona Definition & Built-In Defaults
// ---------------------------------------------------------------------------

/// A long-lived TerminalX resident agent persona with cron habits, heartbeats,
/// scoped `/operator` permissions, and `>= 80%` automatic context rotation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResidentPersona {
    pub id: String,
    pub name: String,
    pub role: String,
    pub model: String,
    #[serde(default = "default_generation")]
    pub session_generation: u32,
    #[serde(default)]
    pub habits: Vec<HabitSchedule>,
    #[serde(default)]
    pub heartbeat: HeartbeatConfig,
    #[serde(default)]
    pub operator_scope: OperatorScope,
    #[serde(default)]
    pub rotation_policy: ContextRotationPolicy,
}

/// Built-in default resident personas shipped with TerminalX.
pub fn default_resident_personas() -> Vec<ResidentPersona> {
    vec![
        ResidentPersona {
            id: "repo-steward".into(),
            name: "Repo Steward".into(),
            role: "Maintains branch hygiene, triages stale PRs, and flags build regressions".into(),
            model: "claude-sonnet-4-6".into(),
            session_generation: 1,
            habits: vec![HabitSchedule {
                id: "daily-triage".into(),
                name: "Weekday Morning Triage".into(),
                cron_expression: "0 9 * * 1-5".into(),
                timezone: "UTC".into(),
                prompt: "Review open diffs, blocked swarm threads, and failing checks; report concise follow-ups.".into(),
                enabled: true,
                quiet_if_nothing_to_report: true,
                last_run_at: None,
            }],
            heartbeat: HeartbeatConfig {
                enabled: true,
                interval_minutes: DEFAULT_HEARTBEAT_INTERVAL_MINUTES,
                missed_beat_grace_minutes: DEFAULT_HEARTBEAT_GRACE_MINUTES,
                max_backoff_minutes: DEFAULT_HEARTBEAT_MAX_BACKOFF_MINUTES,
                quiet_streak: 0,
                last_beat_at: None,
                last_activity_at: None,
                recent_reports: Vec::new(),
            },
            operator_scope: OperatorScope {
                enabled: true,
                allowed_tools: vec![
                    "read_file".into(),
                    "search_code".into(),
                    "git_status".into(),
                    "git_diff".into(),
                ],
                allowed_repo_paths: vec!["src".into(), "src-tauri/src".into(), "docs".into()],
                deny_destructive: true,
                max_concurrent_sessions: 2,
            },
            rotation_policy: ContextRotationPolicy::default(),
        },
        ResidentPersona {
            id: "fleet-watchdog".into(),
            name: "Fleet Watchdog".into(),
            role: "Monitors SSH & Cloud VM fleet health and pending DAG decision gates".into(),
            model: "gpt-5.4-mini".into(),
            session_generation: 1,
            habits: vec![HabitSchedule {
                id: "hourly-fleet-audit".into(),
                name: "Hourly Fleet Audit".into(),
                cron_expression: "0 * * * *".into(),
                timezone: "UTC".into(),
                prompt: "Check remote machine routes, stale workers, and awaiting decision gates.".into(),
                enabled: true,
                quiet_if_nothing_to_report: true,
                last_run_at: None,
            }],
            heartbeat: HeartbeatConfig {
                enabled: true,
                interval_minutes: 15,
                missed_beat_grace_minutes: 5,
                max_backoff_minutes: 120,
                quiet_streak: 0,
                last_beat_at: None,
                last_activity_at: None,
                recent_reports: Vec::new(),
            },
            operator_scope: OperatorScope {
                enabled: true,
                allowed_tools: vec!["read_file".into(), "fleet_status".into(), "dag_status".into()],
                allowed_repo_paths: vec![".".into()],
                deny_destructive: true,
                max_concurrent_sessions: 1,
            },
            rotation_policy: ContextRotationPolicy::default(),
        },
    ]
}

// ---------------------------------------------------------------------------
// 6. Desktop Tauri IPC Commands (`#[cfg(feature = "desktop")]`)
// ---------------------------------------------------------------------------

#[cfg(feature = "desktop")]
pub mod commands {
    use chrono::{DateTime, Utc};

    use super::{
        default_resident_personas, evaluate_context_rotation, next_habit_occurrences as compute_next,
        ContextRotationDecision, ContextRotationPolicy, ContextUsageSample, ResidentPersona,
    };

    #[tauri::command]
    pub fn list_resident_personas() -> Vec<ResidentPersona> {
        default_resident_personas()
    }

    #[tauri::command]
    pub fn evaluate_resident_rotation(
        used_tokens: u64,
        max_context_tokens: u64,
        session_generation: Option<u32>,
        threshold_ratio: Option<f64>,
    ) -> ContextRotationDecision {
        let sample = ContextUsageSample {
            used_tokens,
            max_context_tokens,
            session_generation: session_generation.unwrap_or(1),
        };
        let mut policy = ContextRotationPolicy::default();
        if let Some(ratio) = threshold_ratio {
            policy.threshold_ratio = ratio;
        }
        evaluate_context_rotation(&sample, &policy)
    }

    #[tauri::command]
    pub fn next_habit_occurrences(
        cron_expression: String,
        timezone: Option<String>,
        after_rfc3339: Option<String>,
        count: Option<usize>,
    ) -> Result<Vec<String>, String> {
        let after = match after_rfc3339 {
            Some(raw) if !raw.trim().is_empty() => DateTime::parse_from_rfc3339(raw.trim())
                .map(|dt| dt.with_timezone(&Utc))
                .map_err(|e| format!("invalid RFC3339 timestamp '{raw}': {e}"))?,
            _ => Utc::now(),
        };
        let tz = timezone.unwrap_or_else(|| "UTC".to_string());
        let occurrences = compute_next(&cron_expression, &tz, after, count.unwrap_or(5))?;
        Ok(occurrences.into_iter().map(|dt| dt.to_rfc3339()).collect())
    }
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn cron_habits_compute_upcoming_occurrences_and_due_counts() {
        let after = Utc.with_ymd_and_hms(2026, 12, 3, 8, 30, 0).unwrap();
        let next = next_habit_occurrences("0 9 * * 1-5", "UTC", after, 3).unwrap();
        assert_eq!(next.len(), 3);
        assert_eq!(next[0], Utc.with_ymd_and_hms(2026, 12, 3, 9, 0, 0).unwrap());
        assert_eq!(next[1], Utc.with_ymd_and_hms(2026, 12, 4, 9, 0, 0).unwrap());
        // Dec 5-6 2026 is Sat-Sun, so next weekday is Monday Dec 7.
        assert_eq!(next[2], Utc.with_ymd_and_hms(2026, 12, 7, 9, 0, 0).unwrap());
        // Named weekday range produces the exact same weekday schedule.
        assert_eq!(
            next_habit_occurrences("0 9 * * MON-FRI", "UTC", after, 3).unwrap(),
            next
        );

        // Invalid cron is rejected cleanly.
        assert!(next_habit_occurrences("not a cron", "UTC", after, 2).is_err());

        // Due habit detection with missed occurrences.
        let mut persona = default_resident_personas().remove(0);
        persona.habits[0].cron_expression = "0 * * * *".into();
        persona.habits[0].last_run_at = Some(Utc.with_ymd_and_hms(2026, 12, 3, 8, 0, 0).unwrap());
        let now = Utc.with_ymd_and_hms(2026, 12, 3, 11, 5, 0).unwrap();
        let due = due_habits(&persona, now).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].habit_id, "daily-triage");
        assert_eq!(
            due[0].scheduled_for,
            Utc.with_ymd_and_hms(2026, 12, 3, 11, 0, 0).unwrap()
        );
        // 9:00, 10:00, 11:00 -> 3 occurrences, so 2 earlier missed before 11:00.
        assert_eq!(due[0].missed_occurrences, 2);
    }

    #[test]
    fn heartbeats_detect_scheduled_due_missed_and_quiet_backoff() {
        let base = Utc.with_ymd_and_hms(2026, 12, 3, 10, 0, 0).unwrap();
        let mut cfg = HeartbeatConfig {
            enabled: true,
            interval_minutes: 30,
            missed_beat_grace_minutes: 5,
            max_backoff_minutes: 240,
            quiet_streak: 0,
            last_beat_at: Some(base),
            last_activity_at: None,
            recent_reports: Vec::new(),
        };

        // 20 min later -> Scheduled
        let status_sched = evaluate_heartbeat(&cfg, base + Duration::minutes(20));
        assert!(matches!(
            status_sched,
            HeartbeatStatus::Scheduled {
                effective_interval_minutes: 30,
                ..
            }
        ));

        // 33 min later (within 5m grace) -> Due
        let status_due = evaluate_heartbeat(&cfg, base + Duration::minutes(33));
        assert_eq!(
            status_due,
            HeartbeatStatus::Due {
                overdue_by_seconds: 180,
                effective_interval_minutes: 30,
            }
        );

        // 98 min later (68 min past 30m beat -> missed 3 beats) -> Missed
        let status_missed = evaluate_heartbeat(&cfg, base + Duration::minutes(98));
        assert_eq!(
            status_missed,
            HeartbeatStatus::Missed {
                missed_beats: 3,
                overdue_by_seconds: 68 * 60,
                effective_interval_minutes: 30,
            }
        );

        // Quiet backoff doubles interval after 3 quiet beats (30 -> 60 -> 120 -> 240 cap)
        cfg.quiet_streak = 3;
        assert_eq!(effective_heartbeat_interval_minutes(&cfg), 60);
        cfg.quiet_streak = 4;
        assert_eq!(effective_heartbeat_interval_minutes(&cfg), 120);
        cfg.quiet_streak = 10;
        assert_eq!(effective_heartbeat_interval_minutes(&cfg), 240);

        // Newer user activity resets quiet backoff back to base interval.
        cfg.last_activity_at = Some(base + Duration::minutes(5));
        assert_eq!(effective_heartbeat_interval_minutes(&cfg), 30);

        // Disabled heartbeat
        cfg.enabled = false;
        assert_eq!(
            evaluate_heartbeat(&cfg, base + Duration::hours(5)),
            HeartbeatStatus::Disabled
        );
    }

    #[test]
    fn operator_scope_enforces_allowlists_path_traversal_and_deny_destructive_default() {
        let default_scope = OperatorScope::default();
        assert!(default_scope.deny_destructive);
        assert!(matches!(
            default_scope.evaluate(&OperatorAction::ToolCall {
                tool: "read_file".into(),
                destructive: false,
            }),
            OperatorPolicyDecision::Denied { .. }
        ));

        let scope = OperatorScope {
            enabled: true,
            allowed_tools: vec!["read_file".into(), "shell".into()],
            allowed_repo_paths: vec!["src".into(), "docs".into()],
            deny_destructive: true,
            max_concurrent_sessions: 2,
        };

        // Allowed tool + allowed repo path
        assert_eq!(
            scope.evaluate(&OperatorAction::ToolCall {
                tool: "read_file".into(),
                destructive: false,
            }),
            OperatorPolicyDecision::Allowed
        );
        assert_eq!(
            scope.evaluate(&OperatorAction::RepoPathAccess {
                path: "src/lib/taskDag.ts".into(),
                write: false,
                destructive: false,
            }),
            OperatorPolicyDecision::Allowed
        );

        // Disallowed tool
        assert!(matches!(
            scope.evaluate(&OperatorAction::ToolCall {
                tool: "delete_branch".into(),
                destructive: false,
            }),
            OperatorPolicyDecision::Denied { .. }
        ));

        // Destructive flag blocked even on allowed tool
        assert!(matches!(
            scope.evaluate(&OperatorAction::ToolCall {
                tool: "shell".into(),
                destructive: true,
            }),
            OperatorPolicyDecision::Denied { .. }
        ));

        // Destructive shell heuristic blocked even when flag is false
        assert!(matches!(
            scope.evaluate(&OperatorAction::ShellCommand {
                command: "git reset --hard HEAD~1".into(),
                destructive: false,
            }),
            OperatorPolicyDecision::Denied { .. }
        ));
        assert_eq!(
            scope.evaluate(&OperatorAction::ShellCommand {
                command: "git status -sb".into(),
                destructive: false,
            }),
            OperatorPolicyDecision::Allowed
        );

        // Path traversal & out-of-scope paths denied
        assert!(matches!(
            scope.evaluate(&OperatorAction::RepoPathAccess {
                path: "src/../../etc/passwd".into(),
                write: false,
                destructive: false,
            }),
            OperatorPolicyDecision::Denied { .. }
        ));
        assert!(matches!(
            scope.evaluate(&OperatorAction::RepoPathAccess {
                path: "Cargo.toml".into(),
                write: true,
                destructive: false,
            }),
            OperatorPolicyDecision::Denied { .. }
        ));
    }

    #[test]
    fn context_rotation_triggers_at_80_percent_and_builds_bounded_handoff() {
        let policy = ContextRotationPolicy::default();
        assert!((policy.threshold_ratio - 0.80).abs() < f64::EPSILON);

        // 79.9% -> stay on current generation
        let below = evaluate_context_rotation(
            &ContextUsageSample {
                used_tokens: 159_800,
                max_context_tokens: 200_000,
                session_generation: 2,
            },
            &policy,
        );
        assert!(!below.should_rotate);
        assert_eq!(below.current_generation, 2);
        assert_eq!(below.next_generation, 2);
        assert_eq!(below.remaining_tokens, 40_200);

        // Exactly 80.0% -> rotate cleanly to generation 3
        let at_threshold = evaluate_context_rotation(
            &ContextUsageSample {
                used_tokens: 160_000,
                max_context_tokens: 200_000,
                session_generation: 2,
            },
            &policy,
        );
        assert!(at_threshold.should_rotate);
        assert!((at_threshold.utilization - 0.80).abs() < f64::EPSILON);
        assert_eq!(at_threshold.next_generation, 3);

        // Zero max tokens handled safely
        let zero = evaluate_context_rotation(
            &ContextUsageSample {
                used_tokens: 100,
                max_context_tokens: 0,
                session_generation: 1,
            },
            &policy,
        );
        assert!(!zero.should_rotate);
        assert_eq!(zero.utilization, 0.0);

        // Bounded handoff preserves active habit IDs, heartbeat cursor, and enforces max_handoff_chars
        let mut persona = default_resident_personas().remove(0);
        let beat_time = Utc.with_ymd_and_hms(2026, 12, 3, 12, 0, 0).unwrap();
        persona.heartbeat.last_beat_at = Some(beat_time);

        let exchanges: Vec<RotationExchange> = (1..=6)
            .map(|i| RotationExchange {
                user: format!("Task step {i}: {}", "details ".repeat(40)),
                assistant: format!("Completed step {i}: {}", "summary ".repeat(40)),
            })
            .collect();

        let tight_policy = ContextRotationPolicy {
            max_handoff_chars: 600,
            ..ContextRotationPolicy::default()
        };
        let handoff = build_rotation_handoff(
            &persona,
            &ContextUsageSample {
                used_tokens: 170_000,
                max_context_tokens: 200_000,
                session_generation: 2,
            },
            &exchanges,
            &tight_policy,
        );

        assert_eq!(handoff.persona_id, "repo-steward");
        assert_eq!(handoff.previous_generation, 2);
        assert_eq!(handoff.next_generation, 3);
        assert_eq!(handoff.preserved_habit_ids, vec!["daily-triage".to_string()]);
        assert_eq!(handoff.heartbeat_cursor, Some(beat_time));
        assert!(handoff.truncated);
        assert!(handoff.summary.chars().count() <= 600);
        assert!(handoff.summary.contains("Repo Steward"));
    }

    #[test]
    fn serde_json_serialization_uses_camel_case() {
        let action = OperatorAction::RepoPathAccess {
            path: "src/lib/swarmBoard.ts".into(),
            write: true,
            destructive: false,
        };
        let json = serde_json::to_string(&action).unwrap();
        assert!(json.contains("\"kind\":\"repoPathAccess\""));
        assert!(json.contains("\"path\":\"src/lib/swarmBoard.ts\""));

        let status = HeartbeatStatus::Missed {
            missed_beats: 2,
            overdue_by_seconds: 3700,
            effective_interval_minutes: 30,
        };
        let status_json = serde_json::to_string(&status).unwrap();
        assert!(status_json.contains("\"missedBeats\":2"));
        assert!(status_json.contains("\"overdueBySeconds\":3700"));
        assert!(status_json.contains("\"effectiveIntervalMinutes\":30"));
    }
}
