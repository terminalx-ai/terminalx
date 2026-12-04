//! Usage & quota readers for Google Antigravity (`agy usage` in private `HOME`
//! + `SSH_CONNECTION`) and OpenRouter (`GET /api/v1/key` credit balance).

use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::structured_chat::acp::dialects::antigravity::default_antigravity_profile_dir;
use crate::structured_chat::acp::resolve_provider_binary;
use crate::structured_chat::provider::ProviderKind;

const AGY_USAGE_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityAllowance {
    pub label: String,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<String>,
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
    account_key: String,
    fetched_at: Instant,
    snapshot: AntigravityUsageSnapshot,
}

static AGY_CACHE: OnceLock<Mutex<Option<CachedAgyUsage>>> = OnceLock::new();

/// Parse `agy usage` textual or JSON output into structured allowances.
pub fn parse_antigravity_usage_output(raw: &str) -> Vec<AntigravityAllowance> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(json) = serde_json::from_str::<Value>(trimmed) {
        if let Some(arr) = json.as_array().or_else(|| json["allowances"].as_array()) {
            let mut out = Vec::new();
            for item in arr {
                let label = item["label"]
                    .as_str()
                    .or_else(|| item["model"].as_str())
                    .or_else(|| item["bucket"].as_str())
                    .unwrap_or("Antigravity")
                    .to_string();
                if let Some(pct) = item["usedPercent"]
                    .as_f64()
                    .or_else(|| item["used_percent"].as_f64())
                {
                    out.push(AntigravityAllowance {
                        label,
                        used_percent: pct.clamp(0.0, 100.0),
                        reset_at: item["resetAt"]
                            .as_str()
                            .or_else(|| item["reset_at"].as_str())
                            .map(str::to_owned),
                    });
                }
            }
            if !out.is_empty() {
                return out;
            }
        }
    }

    // Text fallback: parse lines like `Gemini 4 Neon: 34% used (resets in 2h)`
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
                let reset_at = rhs[pct_idx + 1..]
                    .find("reset")
                    .map(|idx| rhs[pct_idx + 1 + idx..].trim_matches(|c| c == ')' || c == ' ').to_string());
                out.push(AntigravityAllowance {
                    label: label.to_string(),
                    used_percent: pct.clamp(0.0, 100.0),
                    reset_at,
                });
            }
        }
    }
    out
}

/// Probe `agy usage` (cached 5 minutes because `agy` unpacks its runtime on each
/// launch). Note: `agy usage` ignores `GEMINI_HOME`, so isolated accounts pass
/// a private `HOME`/`USERPROFILE` + `SSH_CONNECTION`.
pub fn fetch_antigravity_usage(account_key: &str, force_refresh: bool) -> AntigravityUsageSnapshot {
    let key = if account_key.trim().is_empty() {
        "local"
    } else {
        account_key.trim()
    };
    let cache = AGY_CACHE.get_or_init(|| Mutex::new(None));
    if !force_refresh {
        if let Some(entry) = cache.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if entry.account_key == key && entry.fetched_at.elapsed() < AGY_USAGE_CACHE_TTL {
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

    let mut cmd = Command::new(binary);
    cmd.arg("usage")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("AGY_ACP_FORCE_FILE_STORAGE", "1");

    if key != "local" {
        let profile = default_antigravity_profile_dir(key);
        cmd.env("HOME", &profile)
            .env("USERPROFILE", &profile)
            .env("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0");
    }

    let snapshot = match cmd.output() {
        Ok(out) if out.status.success() => {
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let allowances = parse_antigravity_usage_output(&stdout);
            AntigravityUsageSnapshot {
                available: true,
                raw_output: (!stdout.is_empty()).then_some(stdout),
                allowances,
                error: None,
            }
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            AntigravityUsageSnapshot {
                available: false,
                error: Some(if stderr.is_empty() {
                    "Could not read Antigravity usage. Check your sign-in.".into()
                } else {
                    stderr
                }),
                ..Default::default()
            }
        }
        Err(e) => AntigravityUsageSnapshot {
            available: false,
            error: Some(format!("Failed to launch `agy usage`: {e}")),
            ..Default::default()
        },
    };

    *cache.lock().unwrap_or_else(|e| e.into_inner()) = Some(CachedAgyUsage {
        account_key: key.to_string(),
        fetched_at: Instant::now(),
        snapshot: snapshot.clone(),
    });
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

    #[test]
    fn parses_text_and_json_antigravity_usage() {
        let parsed = parse_antigravity_usage_output(
            "Gemini 4 Neon: 42.5% used (resets in 3h)\nClaude / GPT: 15% used",
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].label, "Gemini 4 Neon");
        assert!((parsed[0].used_percent - 42.5).abs() < 0.01);
        assert_eq!(parsed[1].label, "Claude / GPT");
        assert!((parsed[1].used_percent - 15.0).abs() < 0.01);

        let json_parsed = parse_antigravity_usage_output(
            r#"{"allowances":[{"label":"Gemini 4 Neon","usedPercent":20,"resetAt":"2026-12-05T00:00:00Z"}]}"#,
        );
        assert_eq!(json_parsed.len(), 1);
        assert_eq!(json_parsed[0].reset_at.as_deref(), Some("2026-12-05T00:00:00Z"));
    }
}
