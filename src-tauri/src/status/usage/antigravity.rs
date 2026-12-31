//! Usage & quota readers for Google Antigravity (official `agy usage --json`
//! with automatic fallback to `agy --print /usage --output-format json`) and
//! OpenRouter (`GET /api/v1/key` credit balance).

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::agent_accounts::antigravity_login::{load_auth_config, AntigravityAuthMethod};
use crate::structured_chat::acp::dialects::antigravity::default_antigravity_profile_dir;
use crate::structured_chat::acp::resolve_provider_binary;
use crate::structured_chat::provider::ProviderKind;

const AGY_USAGE_CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const AGY_USAGE_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityUsageSnapshot {
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_output: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowances: Vec<AntigravityAllowance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAllowance {
    pub label: String,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRouterUsageSnapshot {
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_remaining_usd: Option<f64>,
    #[serde(default)]
    pub is_free_tier: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct CachedAgyUsage {
    fetched_at: Instant,
    snapshot: AntigravityUsageSnapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AgyUsageMode {
    /// `agy usage --json` (`agy >= 1.5.22`)
    SubcommandJson,
    /// `agy --print /usage --output-format json` (`agy 1.5.17+`, 0 turns, 0 tokens)
    PrintSlashJson,
}

static AGY_CACHE: OnceLock<Mutex<HashMap<String, CachedAgyUsage>>> = OnceLock::new();
static AGY_MODE_CACHE: OnceLock<Mutex<HashMap<PathBuf, AgyUsageMode>>> = OnceLock::new();

fn round_percent(value: f64) -> f64 {
    ((value * 100.0).round() / 100.0).clamp(0.0, 100.0)
}

fn used_percent_from_remaining_fraction(remaining_fraction: f64) -> f64 {
    round_percent((1.0 - remaining_fraction) * 100.0)
}

/// Parse an RFC 3339 timestamp or epoch seconds string. Epoch `<= 0` (such as
/// `"1970-01-01T00:00:00Z"` reported for untouched quota buckets) is treated as
/// no reset deadline yet (`(None, None)`).
fn parse_reset_time(raw: Option<&str>) -> (Option<String>, Option<i64>) {
    let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return (None, None);
    };
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
        let ms = dt.timestamp_millis();
        if ms <= 0 {
            return (None, None);
        }
        return (Some(s.to_string()), Some(ms));
    }
    if let Ok(secs) = s.parse::<i64>() {
        if secs <= 0 {
            return (None, None);
        }
        if let Some(ms) = secs.checked_mul(1000) {
            let formatted = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
                .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
                .unwrap_or_else(|| s.to_string());
            return (Some(formatted), Some(ms));
        }
    }
    (Some(s.to_string()), None)
}

fn clean_group_name(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower == "gemini models" || lower == "gemini" {
        return "Gemini".to_string();
    }
    if lower == "claude and gpt models"
        || lower == "claude & gpt models"
        || lower == "claude and gpt"
    {
        return "Claude & GPT".to_string();
    }
    let stripped = if lower.ends_with(" models") {
        trimmed[..trimmed.len() - " models".len()].trim()
    } else {
        trimmed
    };
    stripped.replace(" and ", " & ")
}

fn infer_window_kind(
    window_field: Option<&str>,
    bucket_name: Option<&str>,
    bucket_id: Option<&str>,
) -> Option<String> {
    let classify = |s: &str| -> Option<String> {
        let lower = s.trim().to_ascii_lowercase();
        if lower == "5h"
            || lower.contains("5h")
            || lower.contains("five hour")
            || lower.contains("five-hour")
            || lower.contains("5 hour")
            || lower.contains("5-hour")
        {
            Some("5h".to_string())
        } else if lower == "weekly"
            || lower.contains("weekly")
            || lower.contains("7d")
            || lower.contains("seven day")
            || lower.contains("7 day")
        {
            Some("weekly".to_string())
        } else {
            None
        }
    };

    if let Some(w) = window_field.map(str::trim).filter(|s| !s.is_empty()) {
        return classify(w).or_else(|| Some(w.to_ascii_lowercase()));
    }
    bucket_name
        .and_then(classify)
        .or_else(|| bucket_id.and_then(classify))
}

fn strip_limit_remaining(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    for suffix in ["limit remaining", "remaining", "limit"] {
        let lower = s.to_ascii_lowercase();
        if lower.ends_with(suffix) {
            s = s[..s.len() - suffix.len()].trim().to_string();
        }
    }
    s
}

fn clean_bucket_window_label(window: Option<&str>, bucket_name: Option<&str>) -> String {
    if let Some(w) = window {
        match w.to_ascii_lowercase().as_str() {
            "5h" => return "5h".to_string(),
            "weekly" => return "Weekly".to_string(),
            _ => {}
        }
    }
    if let Some(name) = bucket_name {
        let lower = name.to_ascii_lowercase();
        if lower.contains("five hour") || lower.contains("5h") || lower.contains("5-hour") {
            return "5h".to_string();
        }
        if lower.contains("weekly") || lower.contains("seven day") || lower.contains("7d") {
            return "Weekly".to_string();
        }
        let cleaned = strip_limit_remaining(name);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    window.unwrap_or("").trim().to_string()
}

fn format_bucket_label(
    group_name: Option<&str>,
    window: Option<&str>,
    bucket_name: Option<&str>,
) -> String {
    let group_part = group_name.map(clean_group_name).filter(|s| !s.is_empty());
    let win_part = clean_bucket_window_label(window, bucket_name);
    match (group_part, win_part.is_empty()) {
        (Some(g), false) => format!("{g} · {win_part}"),
        (Some(g), true) => g,
        (None, false) => win_part,
        (None, true) => "Antigravity".to_string(),
    }
}

fn slugify(raw: &str) -> String {
    let mut slug = String::new();
    let mut sep = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            if sep && !slug.is_empty() {
                slug.push('-');
            }
            slug.push(ch.to_ascii_lowercase());
            sep = false;
        } else {
            sep = true;
        }
    }
    if slug.is_empty() {
        "antigravity".to_string()
    } else {
        slug
    }
}

fn extract_json_value(trimmed: &str) -> Option<Value> {
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if start < end {
        serde_json::from_str::<Value>(&trimmed[start..=end]).ok()
    } else {
        None
    }
}

fn parse_groups_array(groups: &[Value]) -> Vec<AntigravityAllowance> {
    let mut out = Vec::new();
    for group in groups {
        let group_name = group["name"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let Some(buckets) = group["buckets"].as_array() else {
            continue;
        };
        for bucket in buckets {
            let id = bucket["id"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let bucket_name = bucket["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let window = infer_window_kind(bucket["window"].as_str(), bucket_name, id.as_deref());

            let used_percent = if let Some(rem) = bucket["remaining_fraction"]
                .as_f64()
                .or_else(|| bucket["remainingFraction"].as_f64())
            {
                used_percent_from_remaining_fraction(rem)
            } else if let Some(pct) = bucket["usedPercent"]
                .as_f64()
                .or_else(|| bucket["used_percent"].as_f64())
            {
                round_percent(pct)
            } else {
                continue;
            };

            let reset_raw = bucket["reset_time"]
                .as_str()
                .or_else(|| bucket["resetTime"].as_str())
                .or_else(|| bucket["reset_at"].as_str())
                .or_else(|| bucket["resetAt"].as_str());
            let (reset_at, resets_at_ms) = parse_reset_time(reset_raw);
            let label = format_bucket_label(group_name, window.as_deref(), bucket_name);

            out.push(AntigravityAllowance {
                label,
                used_percent,
                reset_at,
                id,
                group: group_name.map(str::to_owned),
                window,
                resets_at_ms,
            });
        }
    }
    out
}

fn parse_tsv_usage(raw: &str) -> Vec<AntigravityAllowance> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let cols: Vec<&str> = line.split('\t').map(str::trim).collect();
        if cols.len() < 3 {
            continue;
        }
        let group_raw = cols[0];
        let bucket_name = cols[1];
        let pct_col = cols[2];
        if group_raw.is_empty() || bucket_name.is_empty() {
            continue;
        }
        let Some(pct_idx) = pct_col.find('%') else {
            continue;
        };
        let num_str = pct_col[..pct_idx].trim();
        let Ok(pct) = num_str.parse::<f64>() else {
            continue;
        };
        let is_remaining = bucket_name.to_ascii_lowercase().contains("remaining");
        let used_percent = if is_remaining {
            round_percent(100.0 - pct)
        } else {
            round_percent(pct)
        };
        let reset_raw = cols.get(3).copied();
        let (reset_at, resets_at_ms) = parse_reset_time(reset_raw);
        let window = infer_window_kind(None, Some(bucket_name), None);
        let label = format_bucket_label(Some(group_raw), window.as_deref(), Some(bucket_name));
        let id = Some(slugify(&label));

        out.push(AntigravityAllowance {
            label,
            used_percent,
            reset_at,
            id,
            group: Some(group_raw.to_string()),
            window,
            resets_at_ms,
        });
    }
    out
}

/// Parse official `agy` JSON envelope (`agy usage --json` / `agy --print /usage --output-format json`),
/// legacy `allowances[]` JSON, `agy` TSV text, or `Label: 42% used` text output.
pub fn parse_antigravity_usage_output(raw: &str) -> Vec<AntigravityAllowance> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    if let Some(json) = extract_json_value(trimmed) {
        // 1. Official `agy` JSON envelope (`command.data.groups`, `data.groups`, or `groups`).
        let groups = json
            .pointer("/command/data/groups")
            .and_then(Value::as_array)
            .or_else(|| json.pointer("/data/groups").and_then(Value::as_array))
            .or_else(|| json.get("groups").and_then(Value::as_array));
        if let Some(groups) = groups {
            let parsed = parse_groups_array(groups);
            if !parsed.is_empty() {
                return parsed;
            }
        }

        // 2. Backward-compatible `allowances[]` / root JSON array.
        if let Some(arr) = json.as_array().or_else(|| json["allowances"].as_array()) {
            let mut out = Vec::new();
            for item in arr {
                let label = item["label"]
                    .as_str()
                    .or_else(|| item["model"].as_str())
                    .or_else(|| item["bucket"].as_str())
                    .unwrap_or("Antigravity")
                    .to_string();
                let used_percent = if let Some(pct) = item["usedPercent"]
                    .as_f64()
                    .or_else(|| item["used_percent"].as_f64())
                {
                    round_percent(pct)
                } else if let Some(rem) = item["remaining_fraction"]
                    .as_f64()
                    .or_else(|| item["remainingFraction"].as_f64())
                {
                    used_percent_from_remaining_fraction(rem)
                } else {
                    continue;
                };
                let reset_raw = item["resetAt"]
                    .as_str()
                    .or_else(|| item["reset_at"].as_str())
                    .or_else(|| item["reset_time"].as_str())
                    .or_else(|| item["resetTime"].as_str());
                let (reset_at, parsed_ms) = parse_reset_time(reset_raw);
                let resets_at_ms = item["resetsAtMs"]
                    .as_i64()
                    .or_else(|| item["resets_at_ms"].as_i64())
                    .filter(|ms| *ms > 0)
                    .or(parsed_ms);
                let id = item["id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let group = item["group"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                let window = infer_window_kind(item["window"].as_str(), Some(&label), id.as_deref());

                out.push(AntigravityAllowance {
                    label,
                    used_percent,
                    reset_at,
                    id,
                    group,
                    window,
                    resets_at_ms,
                });
            }
            if !out.is_empty() {
                return out;
            }
        }

        // 3. Envelope with TSV inside `response` when `groups` is absent.
        if let Some(response) = json["response"].as_str() {
            let tsv = parse_tsv_usage(response);
            if !tsv.is_empty() {
                return tsv;
            }
        }
    }

    // 4. `agy` TSV text format (`Group\tLabel\t83%\t2026-12-12T21:51:22Z`).
    let tsv = parse_tsv_usage(trimmed);
    if !tsv.is_empty() {
        return tsv;
    }

    // 5. Legacy text fallback: lines like `Gemini 4 Neon: 34% used (resets in 2h)`.
    let mut out = Vec::new();
    for line in trimmed.lines() {
        let line = line.trim();
        let Some((lhs, rhs)) = line.split_once(':') else {
            continue;
        };
        let label = lhs.trim();
        if label.is_empty() {
            continue;
        }
        if let Some(pct_idx) = rhs.find('%') {
            let num_str: String = rhs[..pct_idx]
                .chars()
                .rev()
                .take_while(|c| c.is_ascii_digit() || *c == '.')
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if let Ok(pct) = num_str.parse::<f64>() {
                let rhs_lower = rhs.to_ascii_lowercase();
                let used_percent = if rhs_lower.contains("remaining") && !rhs_lower.contains("used") {
                    round_percent(100.0 - pct)
                } else {
                    round_percent(pct)
                };
                let tail = &rhs[pct_idx + 1..];
                // Prefer a bare RFC 3339 timestamp anywhere in the trailing text (e.g.
                // `17% used 2026-12-12T21:51:22Z` or `(resets 2026-12-07T08:26:19Z)`),
                // falling back to free-form `reset...` text like `resets in 3h`.
                let bare_rfc3339 = tail.split_whitespace().find_map(|tok| {
                    let clean = tok.trim_matches(|c: char| matches!(c, '(' | ')' | ',' | ';' | '.'));
                    chrono::DateTime::parse_from_rfc3339(clean)
                        .ok()
                        .map(|_| clean.to_string())
                });
                let reset_raw = bare_rfc3339.or_else(|| {
                    tail.find("reset").map(|idx| {
                        tail[idx..]
                            .trim_matches(|c| c == ')' || c == ' ')
                            .to_string()
                    })
                });
                let (reset_at, resets_at_ms) = parse_reset_time(reset_raw.as_deref());
                let window = infer_window_kind(None, Some(label), None);
                out.push(AntigravityAllowance {
                    label: label.to_string(),
                    used_percent,
                    reset_at,
                    id: None,
                    group: None,
                    window,
                    resets_at_ms,
                });
            }
        }
    }
    out
}

/// Convert an `AntigravityUsageSnapshot` into `UsageWindow` entries for TerminalX's
/// shared `UsageStore` / `UsageSnapshot`.
pub fn to_usage_windows(
    snapshot: &AntigravityUsageSnapshot,
    updated_at: i64,
) -> Vec<super::UsageWindow> {
    snapshot
        .allowances
        .iter()
        .map(|allowance| {
            let key = allowance
                .id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| slugify(&allowance.label));
            let window_kind = infer_window_kind(
                allowance.window.as_deref(),
                Some(&allowance.label),
                Some(&key),
            );
            let window_minutes = match window_kind.as_deref() {
                Some("5h") => Some(300),
                Some("weekly") => Some(10_080),
                _ => None,
            };
            let resets_at = allowance
                .resets_at_ms
                .filter(|ms| *ms > 0)
                .or_else(|| parse_reset_time(allowance.reset_at.as_deref()).1);
            super::UsageWindow {
                agent: "antigravity".into(),
                key,
                label: allowance.label.clone(),
                used_percent: (allowance.used_percent as f32).clamp(0.0, 100.0),
                resets_at,
                window_minutes,
                updated_at,
                stale: false,
                source: "agy_cli".into(),
                endpoint_running: false,
            }
        })
        .collect()
}

/// Returns true when the local Antigravity CLI is installed and configured for
/// Google OAuth sign-in (subscription quota does not apply to API-key auth).
pub fn should_probe_local_usage() -> bool {
    if resolve_provider_binary(&ProviderKind::Antigravity, None).is_none() {
        return false;
    }
    let cfg = load_auth_config("local");
    !matches!(
        cfg.auth_method,
        AntigravityAuthMethod::GeminiApiKey | AntigravityAuthMethod::AgentPlatform
    )
}

fn is_unsupported_usage_subcommand(stderr: &str, stdout: &str) -> bool {
    let combined = format!("{stderr}\n{stdout}").to_ascii_lowercase();
    [
        "unrecognized",
        "unexpected argument",
        "unknown command",
        "unknown subcommand",
        "unknown option",
        "unknown flag",
        "invalid subcommand",
        "invalid option",
        "not defined",
        "no such command",
        "doesn't exist",
        "flag provided",
    ]
    .iter()
    .any(|needle| combined.contains(needle))
}

fn extract_envelope_error(raw: &str) -> Option<String> {
    let json = extract_json_value(raw.trim())?;
    let status = json["status"].as_str()?;
    if status.eq_ignore_ascii_case("SUCCESS") || status.eq_ignore_ascii_case("OK") {
        return None;
    }
    let detail = json["error"]
        .as_str()
        .or_else(|| json["message"].as_str())
        .or_else(|| json["response"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    Some(
        detail
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Antigravity CLI returned status {status}.")),
    )
}

enum CommandExecError {
    Spawn(std::io::Error),
    TimedOut,
}

fn run_command_with_timeout(
    cmd: &mut Command,
    timeout: Duration,
) -> Result<Output, CommandExecError> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(CommandExecError::Spawn)?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err(CommandExecError::TimedOut);
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(CommandExecError::Spawn(e));
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    let stderr = stderr_handle.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn stage_isolated_usage_home(profile: &Path) -> PathBuf {
    let _cred_guard = crate::agent_accounts::antigravity_login::profile_credential_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let usage_home = profile.join("usage-home");
    let cli_dir = usage_home.join(".gemini").join("antigravity-cli");
    let _ = std::fs::create_dir_all(&cli_dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&usage_home, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::set_permissions(&cli_dir, std::fs::Permissions::from_mode(0o700));
    }
    let src_token = profile
        .join("antigravity-acp")
        .join("antigravity-oauth-token");
    let dst_token = cli_dir.join("antigravity-oauth-token");
    if src_token.is_file() {
        if std::fs::copy(&src_token, &dst_token).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ =
                    std::fs::set_permissions(&dst_token, std::fs::Permissions::from_mode(0o600));
            }
        }
    } else {
        let _ = std::fs::remove_file(&dst_token);
    }
    usage_home
}

fn build_agy_usage_command(binary: &Path, key: &str, mode: AgyUsageMode) -> Command {
    let mut cmd = crate::binpath::command_for(binary);
    match mode {
        AgyUsageMode::SubcommandJson => {
            cmd.args(["usage", "--json"]);
        }
        AgyUsageMode::PrintSlashJson => {
            cmd.args(["--print", "/usage", "--output-format", "json"]);
        }
    }
    cmd.env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    if key != "local" {
        let profile = default_antigravity_profile_dir(key);
        let usage_home = stage_isolated_usage_home(&profile);
        cmd.env("HOME", &usage_home)
            .env("USERPROFILE", &usage_home)
            .env("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0")
            .env("AGY_ACP_FORCE_FILE_STORAGE", "1");
    }
    cmd
}

fn snapshot_from_output(out: Output) -> AntigravityUsageSnapshot {
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if out.status.success() {
        if let Some(err) = extract_envelope_error(&stdout) {
            return AntigravityUsageSnapshot {
                available: false,
                raw_output: (!stdout.is_empty()).then_some(stdout),
                allowances: Vec::new(),
                error: Some(err),
            };
        }
        let allowances = parse_antigravity_usage_output(&stdout);
        AntigravityUsageSnapshot {
            available: true,
            raw_output: (!stdout.is_empty()).then_some(stdout),
            allowances,
            error: None,
        }
    } else {
        AntigravityUsageSnapshot {
            available: false,
            error: Some(if !stderr.is_empty() {
                stderr
            } else if let Some(err) = extract_envelope_error(&stdout) {
                err
            } else {
                "Could not read Antigravity usage. Check your sign-in.".into()
            }),
            ..Default::default()
        }
    }
}

/// Probe official `agy` CLI usage (cached 5 minutes per account key).
/// Tries `agy usage --json` (`agy >= 1.5.22`) first and automatically falls back
/// to `agy --print /usage --output-format json` (`agy 1.5.17+`, 0 turns / 0 tokens),
/// caching the working mode per binary path.
pub fn fetch_antigravity_usage(account_key: &str, force_refresh: bool) -> AntigravityUsageSnapshot {
    let key = if account_key.trim().is_empty() {
        "local"
    } else {
        account_key.trim()
    };

    let auth_cfg = load_auth_config(key);
    if matches!(
        auth_cfg.auth_method,
        AntigravityAuthMethod::GeminiApiKey | AntigravityAuthMethod::AgentPlatform
    ) {
        return AntigravityUsageSnapshot {
            available: false,
            error: Some(
                "Subscription quota is only available for Google OAuth sign-ins (not API key auth)."
                    .into(),
            ),
            ..Default::default()
        };
    }

    let cache = AGY_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if !force_refresh {
        if let Some(entry) = cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(key)
        {
            if entry.fetched_at.elapsed() < AGY_USAGE_CACHE_TTL {
                return entry.snapshot.clone();
            }
        }
    }

    let Some(binary) = resolve_provider_binary(&ProviderKind::Antigravity, None) else {
        return AntigravityUsageSnapshot {
            available: false,
            error: Some("Antigravity CLI (`agy`) is not installed.".into()),
            ..Default::default()
        };
    };

    let mode_cache = AGY_MODE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let preferred_mode = mode_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&binary)
        .copied()
        .unwrap_or(AgyUsageMode::SubcommandJson);

    let mut cmd = build_agy_usage_command(&binary, key, preferred_mode);
    let snapshot = match run_command_with_timeout(&mut cmd, AGY_USAGE_TIMEOUT) {
        Ok(out) => {
            if !out.status.success() && preferred_mode == AgyUsageMode::SubcommandJson {
                let stderr = String::from_utf8_lossy(&out.stderr);
                let stdout = String::from_utf8_lossy(&out.stdout);
                if is_unsupported_usage_subcommand(&stderr, &stdout) {
                    let mut fallback =
                        build_agy_usage_command(&binary, key, AgyUsageMode::PrintSlashJson);
                    match run_command_with_timeout(&mut fallback, AGY_USAGE_TIMEOUT) {
                        Ok(fb_out) => {
                            let fb_snap = snapshot_from_output(fb_out);
                            if fb_snap.available {
                                mode_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .insert(binary.clone(), AgyUsageMode::PrintSlashJson);
                            }
                            fb_snap
                        }
                        Err(CommandExecError::TimedOut) => AntigravityUsageSnapshot {
                            available: false,
                            error: Some("Antigravity usage command timed out.".into()),
                            ..Default::default()
                        },
                        Err(CommandExecError::Spawn(e)) => AntigravityUsageSnapshot {
                            available: false,
                            error: Some(format!("Failed to launch `agy`: {e}")),
                            ..Default::default()
                        },
                    }
                } else {
                    snapshot_from_output(out)
                }
            } else {
                let snap = snapshot_from_output(out);
                if snap.available {
                    mode_cache
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(binary.clone(), preferred_mode);
                }
                snap
            }
        }
        Err(CommandExecError::TimedOut) => AntigravityUsageSnapshot {
            available: false,
            error: Some("Antigravity usage command timed out.".into()),
            ..Default::default()
        },
        Err(CommandExecError::Spawn(e)) => AntigravityUsageSnapshot {
            available: false,
            error: Some(format!("Failed to launch `agy`: {e}")),
            ..Default::default()
        },
    };

    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(
        key.to_string(),
        CachedAgyUsage {
            fetched_at: Instant::now(),
            snapshot: snapshot.clone(),
        },
    );
    snapshot
}

/// Read the active OpenRouter API key (from OpenCode's auth file or
/// `OPENROUTER_API_KEY` env var) and fetch credit usage from `/api/v1/key`.
pub fn fetch_openrouter_usage(
    explicit_key: Option<&str>,
    base_url: Option<&str>,
) -> OpenRouterUsageSnapshot {
    let key = explicit_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(read_opencode_openrouter_key)
        .or_else(|| {
            std::env::var("OPENROUTER_API_KEY")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let Some(api_key) = key else {
        return OpenRouterUsageSnapshot {
            connected: false,
            ..Default::default()
        };
    };

    let endpoint = format!(
        "{}/key",
        base_url
            .unwrap_or("https://openrouter.ai/api/v1")
            .trim_end_matches('/')
    );

    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(8))
        .build();
    match agent
        .get(&endpoint)
        .set("Authorization", &format!("Bearer {api_key}"))
        .call()
    {
        Ok(resp) => match resp.into_json::<Value>() {
            Ok(body) => {
                let data = body.get("data").unwrap_or(&body);
                OpenRouterUsageSnapshot {
                    connected: true,
                    label: data["label"].as_str().map(str::to_owned),
                    usage_usd: data["usage"].as_f64(),
                    limit_usd: data["limit"].as_f64(),
                    limit_remaining_usd: data["limit_remaining"].as_f64(),
                    is_free_tier: data["is_free_tier"].as_bool().unwrap_or(false),
                    error: None,
                }
            }
            Err(e) => OpenRouterUsageSnapshot {
                connected: true,
                error: Some(format!("Invalid OpenRouter usage response: {e}")),
                ..Default::default()
            },
        },
        Err(e) => OpenRouterUsageSnapshot {
            connected: true,
            error: Some(format!("Could not reach OpenRouter: {e}")),
            ..Default::default()
        },
    }
}

fn read_opencode_openrouter_key() -> Option<String> {
    let home = dirs::home_dir()?;
    for candidate in [
        home.join(".local/share/opencode/auth.json"),
        home.join(".config/opencode/auth.json"),
    ] {
        if let Ok(raw) = std::fs::read_to_string(&candidate) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if let Some(k) = val["openrouter"]["key"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(k.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIVE_ENVELOPE: &str = r#"{
      "conversation_id": "",
      "status": "SUCCESS",
      "response": "Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-12T21:51:22Z\nGemini Models\tFive Hour Limit Remaining\t97%\t2026-12-07T08:26:19Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
      "duration_seconds": 0,
      "num_turns": 0,
      "usage": { "input_tokens": 0, "output_tokens": 0, "thinking_tokens": 0, "cache_read_tokens": 0, "total_tokens": 0 },
      "command": {
        "name": "usage",
        "data": {
          "groups": [
            {
              "name": "Gemini Models",
              "buckets": [
                {
                  "id": "gemini-weekly",
                  "name": "Weekly Limit Remaining",
                  "window": "weekly",
                  "remaining_fraction": 0.83,
                  "reset_time": "2026-12-12T21:51:22Z"
                },
                {
                  "id": "gemini-5h",
                  "name": "Five Hour Limit Remaining",
                  "window": "5h",
                  "remaining_fraction": 0.97,
                  "reset_time": "2026-12-07T08:26:19Z"
                }
              ]
            },
            {
              "name": "Claude and GPT models",
              "buckets": [
                {
                  "id": "3p-weekly",
                  "name": "Weekly Limit Remaining",
                  "window": "weekly",
                  "remaining_fraction": 1.0,
                  "reset_time": "1970-01-01T00:00:00Z"
                },
                {
                  "id": "3p-5h",
                  "name": "Five Hour Limit Remaining",
                  "window": "5h",
                  "remaining_fraction": 1.0,
                  "reset_time": "1970-01-01T00:00:00Z"
                }
              ]
            }
          ]
        }
      }
    }"#;

    #[test]
    fn parses_official_agy_json_envelope_and_ignores_epoch_zero() {
        let parsed = parse_antigravity_usage_output(LIVE_ENVELOPE);
        assert_eq!(parsed.len(), 4);

        assert_eq!(parsed[0].id.as_deref(), Some("gemini-weekly"));
        assert_eq!(parsed[0].group.as_deref(), Some("Gemini Models"));
        assert_eq!(parsed[0].window.as_deref(), Some("weekly"));
        assert_eq!(parsed[0].label, "Gemini · Weekly");
        assert!((parsed[0].used_percent - 17.0).abs() < 0.01);
        assert_eq!(parsed[0].reset_at.as_deref(), Some("2026-12-12T21:51:22Z"));
        assert_eq!(
            parsed[0].resets_at_ms,
            Some(
                chrono::DateTime::parse_from_rfc3339("2026-12-12T21:51:22Z")
                    .unwrap()
                    .timestamp_millis()
            )
        );

        assert_eq!(parsed[1].id.as_deref(), Some("gemini-5h"));
        assert_eq!(parsed[1].window.as_deref(), Some("5h"));
        assert_eq!(parsed[1].label, "Gemini · 5h");
        assert!((parsed[1].used_percent - 3.0).abs() < 0.01);
        assert_eq!(parsed[1].reset_at.as_deref(), Some("2026-12-07T08:26:19Z"));
        assert!(parsed[1].resets_at_ms.is_some());

        // Untouched buckets report 1970-01-01T00:00:00Z -> must become None (not expired!).
        assert_eq!(parsed[2].id.as_deref(), Some("3p-weekly"));
        assert_eq!(parsed[2].group.as_deref(), Some("Claude and GPT models"));
        assert_eq!(parsed[2].window.as_deref(), Some("weekly"));
        assert_eq!(parsed[2].label, "Claude & GPT · Weekly");
        assert_eq!(parsed[2].used_percent, 0.0);
        assert_eq!(parsed[2].reset_at, None);
        assert_eq!(parsed[2].resets_at_ms, None);

        assert_eq!(parsed[3].id.as_deref(), Some("3p-5h"));
        assert_eq!(parsed[3].label, "Claude & GPT · 5h");
        assert_eq!(parsed[3].used_percent, 0.0);
        assert_eq!(parsed[3].reset_at, None);
        assert_eq!(parsed[3].resets_at_ms, None);
    }

    #[test]
    fn parses_agy_tsv_fallback_with_remaining_inversion_and_epoch_zero() {
        let tsv = "\
Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-12T21:51:22Z
Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-07T08:26:19Z
Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z
Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z
";
        let parsed = parse_antigravity_usage_output(tsv);
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].label, "Gemini · Weekly");
        assert!((parsed[0].used_percent - 17.0).abs() < 0.01);
        assert_eq!(parsed[0].window.as_deref(), Some("weekly"));
        assert!(parsed[0].resets_at_ms.is_some());

        assert_eq!(parsed[1].label, "Gemini · 5h");
        assert!((parsed[1].used_percent - 3.0).abs() < 0.01);
        assert_eq!(parsed[1].window.as_deref(), Some("5h"));

        assert_eq!(parsed[2].label, "Claude & GPT · Weekly");
        assert_eq!(parsed[2].used_percent, 0.0);
        assert_eq!(parsed[2].reset_at, None);
        assert_eq!(parsed[2].resets_at_ms, None);

        assert_eq!(parsed[3].label, "Claude & GPT · 5h");
        assert_eq!(parsed[3].used_percent, 0.0);
        assert_eq!(parsed[3].reset_at, None);
        assert_eq!(parsed[3].resets_at_ms, None);
    }

    /// P3: when the envelope has no `command.data.groups`, the bare reset
    /// timestamps in the `response` TSV must still become reset deadlines.
    #[test]
    fn parses_bare_reset_timestamps_from_envelope_response_without_groups() {
        let envelope = r#"{
      "conversation_id": "",
      "status": "SUCCESS",
      "response": "Gemini Models\tWeekly Limit Remaining\t83%\t2026-12-12T21:51:22Z\nGemini Models\tFive Hour Limit Remaining\t97%\t2026-12-07T08:26:19Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
      "duration_seconds": 0,
      "num_turns": 0
    }"#;
        let parsed = parse_antigravity_usage_output(envelope);
        assert_eq!(parsed.len(), 4);

        let weekly_ms = chrono::DateTime::parse_from_rfc3339("2026-12-12T21:51:22Z")
            .unwrap()
            .timestamp_millis();
        let five_hour_ms = chrono::DateTime::parse_from_rfc3339("2026-12-07T08:26:19Z")
            .unwrap()
            .timestamp_millis();

        assert_eq!(parsed[0].label, "Gemini · Weekly");
        assert_eq!(parsed[0].reset_at.as_deref(), Some("2026-12-12T21:51:22Z"));
        assert_eq!(parsed[0].resets_at_ms, Some(weekly_ms));
        assert_eq!(parsed[1].label, "Gemini · 5h");
        assert_eq!(parsed[1].reset_at.as_deref(), Some("2026-12-07T08:26:19Z"));
        assert_eq!(parsed[1].resets_at_ms, Some(five_hour_ms));
        assert_eq!(parsed[2].resets_at_ms, None);
        assert_eq!(parsed[3].resets_at_ms, None);

        let windows = to_usage_windows(
            &AntigravityUsageSnapshot {
                available: true,
                raw_output: None,
                allowances: parsed,
                error: None,
            },
            1_796_631_900_000,
        );
        assert_eq!(windows[0].resets_at, Some(weekly_ms));
        assert_eq!(windows[1].resets_at, Some(five_hour_ms));
    }

    /// P3: Windows `agy` output ends lines with CRLF; the bare reset in the
    /// last column must still parse (no stray `\r` breaking RFC 3339).
    #[test]
    fn parses_bare_reset_timestamps_from_crlf_tsv() {
        let tsv = "Gemini Models\tWeekly Limit Remaining\t26%\t2026-12-14T04:12:37Z\r\n\
Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-11T10:05:00Z\r\n";
        let parsed = parse_antigravity_usage_output(tsv);
        assert_eq!(parsed.len(), 2);
        assert!((parsed[0].used_percent - 74.0).abs() < 0.01);
        assert_eq!(parsed[0].reset_at.as_deref(), Some("2026-12-14T04:12:37Z"));
        assert_eq!(
            parsed[0].resets_at_ms,
            Some(
                chrono::DateTime::parse_from_rfc3339("2026-12-14T04:12:37Z")
                    .unwrap()
                    .timestamp_millis()
            )
        );
        assert_eq!(parsed[1].reset_at.as_deref(), Some("2026-12-11T10:05:00Z"));
        assert!(parsed[1].resets_at_ms.is_some());
    }

    /// P3: the line-text fallback used to keep only the words after "reset",
    /// so a bare RFC 3339 reset (or one after "resets") never became a deadline.
    #[test]
    fn parses_bare_reset_timestamps_in_line_text_fallback() {
        let weekly_ms = chrono::DateTime::parse_from_rfc3339("2026-12-12T21:51:22Z")
            .unwrap()
            .timestamp_millis();
        let parsed = parse_antigravity_usage_output(
            "Gemini Models Weekly: 17% used 2026-12-12T21:51:22Z\n\
Gemini Models Five Hour: 3% used (resets 2026-12-07T08:26:19Z)\n\
Claude and GPT models Weekly: 0% used 1970-01-01T00:00:00Z\n\
Gemini 4 Neon: 42.5% used (resets in 3h)",
        );
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].reset_at.as_deref(), Some("2026-12-12T21:51:22Z"));
        assert_eq!(parsed[0].resets_at_ms, Some(weekly_ms));
        assert_eq!(parsed[1].reset_at.as_deref(), Some("2026-12-07T08:26:19Z"));
        assert!(parsed[1].resets_at_ms.is_some());
        assert_eq!(parsed[2].reset_at, None);
        assert_eq!(parsed[2].resets_at_ms, None);
        assert_eq!(parsed[3].reset_at.as_deref(), Some("resets in 3h"));
        assert_eq!(parsed[3].resets_at_ms, None);
    }

    #[test]
    fn parses_agy_usage_text_rows_as_remaining_with_utc_reset_times() {
        // The shape `agy usage` prints: group, limit name, percent remaining, RFC 3339 UTC reset.
        let text = "Gemini Models\tWeekly Limit Remaining\t9%\t2026-12-14T06:30:00Z\n\
Claude and GPT models\tFive Hour Limit Remaining\t64%\t2026-12-11T13:05:00Z\n";
        let parsed = parse_tsv_usage(text);
        assert_eq!(parsed.len(), 2);

        assert_eq!(parsed[0].group.as_deref(), Some("Gemini Models"));
        assert_eq!(parsed[0].label, "Gemini · Weekly");
        assert_eq!(parsed[0].window.as_deref(), Some("weekly"));
        assert!((parsed[0].used_percent - 91.0).abs() < 0.01);
        assert_eq!(parsed[0].reset_at.as_deref(), Some("2026-12-14T06:30:00Z"));
        assert_eq!(parsed[0].resets_at_ms, Some(chrono::DateTime::parse_from_rfc3339("2026-12-14T06:30:00Z").unwrap().timestamp_millis()));

        assert_eq!(parsed[1].group.as_deref(), Some("Claude and GPT models"));
        assert_eq!(parsed[1].label, "Claude & GPT · 5h");
        assert_eq!(parsed[1].window.as_deref(), Some("5h"));
        assert!((parsed[1].used_percent - 36.0).abs() < 0.01);
        assert_eq!(parsed[1].resets_at_ms, Some(chrono::DateTime::parse_from_rfc3339("2026-12-11T13:05:00Z").unwrap().timestamp_millis()));
    }

    #[test]
    fn parses_legacy_text_and_allowances_json_antigravity_usage() {
        let parsed = parse_antigravity_usage_output(
            "Gemini 4 Neon: 42.5% used (resets in 3h)\nClaude / GPT: 15% used",
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].label, "Gemini 4 Neon");
        assert!((parsed[0].used_percent - 42.5).abs() < 0.01);
        assert_eq!(parsed[0].reset_at.as_deref(), Some("resets in 3h"));
        assert_eq!(parsed[1].label, "Claude / GPT");
        assert!((parsed[1].used_percent - 15.0).abs() < 0.01);

        let json_parsed = parse_antigravity_usage_output(
            r#"{"allowances":[{"label":"Gemini 4 Neon","usedPercent":20,"resetAt":"2026-12-05T00:00:00Z"}]}"#,
        );
        assert_eq!(json_parsed.len(), 1);
        assert_eq!(
            json_parsed[0].reset_at.as_deref(),
            Some("2026-12-05T00:00:00Z")
        );
        assert!(json_parsed[0].resets_at_ms.is_some());
    }

    #[test]
    fn maps_allowances_to_usage_windows() {
        let snapshot = AntigravityUsageSnapshot {
            available: true,
            raw_output: None,
            allowances: parse_antigravity_usage_output(LIVE_ENVELOPE),
            error: None,
        };
        let windows = to_usage_windows(&snapshot, 1_796_631_900_000);
        assert_eq!(windows.len(), 4);

        assert_eq!(windows[0].agent, "antigravity");
        assert_eq!(windows[0].key, "gemini-weekly");
        assert_eq!(windows[0].label, "Gemini · Weekly");
        assert_eq!(windows[0].used_percent, 17.0);
        assert_eq!(windows[0].window_minutes, Some(10_080));
        assert!(windows[0].resets_at.is_some());
        assert_eq!(windows[0].source, "agy_cli");
        assert!(!windows[0].stale);

        assert_eq!(windows[1].key, "gemini-5h");
        assert_eq!(windows[1].label, "Gemini · 5h");
        assert_eq!(windows[1].used_percent, 3.0);
        assert_eq!(windows[1].window_minutes, Some(300));

        assert_eq!(windows[2].key, "3p-weekly");
        assert_eq!(windows[2].window_minutes, Some(10_080));
        assert_eq!(windows[2].used_percent, 0.0);
        assert_eq!(windows[2].resets_at, None);

        assert_eq!(windows[3].key, "3p-5h");
        assert_eq!(windows[3].window_minutes, Some(300));
        assert_eq!(windows[3].resets_at, None);
    }

    #[test]
    fn detects_unsupported_usage_subcommand_errors() {
        assert!(is_unsupported_usage_subcommand(
            "error: unrecognized subcommand 'usage'",
            ""
        ));
        assert!(is_unsupported_usage_subcommand(
            "error: unexpected argument 'usage' found",
            ""
        ));
        assert!(is_unsupported_usage_subcommand(
            "Unknown command: usage",
            ""
        ));
        assert!(!is_unsupported_usage_subcommand(
            "Authentication required. Run `agy acp --login`.",
            ""
        ));
    }

    #[test]
    fn stages_isolated_usage_home_and_copies_oauth_token() {
        let dir = tempfile::tempdir().unwrap();
        let acp_dir = dir.path().join("antigravity-acp");
        std::fs::create_dir_all(&acp_dir).unwrap();
        std::fs::write(acp_dir.join("antigravity-oauth-token"), "tok-test").unwrap();

        let usage_home = stage_isolated_usage_home(dir.path());
        let copied = usage_home
            .join(".gemini")
            .join("antigravity-cli")
            .join("antigravity-oauth-token");
        assert_eq!(std::fs::read_to_string(&copied).unwrap(), "tok-test");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&copied).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
}
