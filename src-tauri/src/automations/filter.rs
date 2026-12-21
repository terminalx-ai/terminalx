//! Zero-LLM deterministic automation pre-filters and debounce/throttle tracking.
//!
//! Evaluates declarative JSON-path `when` rules (`$.pull_request.draft`,
//! `$.issue.labels[*].name`, `$.action`, etc.) against incoming webhook or
//! event payloads with **zero LLM calls** and **zero shell spawns**, plus a
//! deterministic [`DebounceThrottleTracker`] keyed by interpolated
//! `throttleKey` templates so duplicate webhook bursts never burn redundant
//! agent runs.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::automations::Automation;

/// Maximum tracked throttle keys retained in memory before oldest entries are evicted.
const MAX_TRACKED_THROTTLE_KEYS: usize = 4096;

fn default_true() -> bool {
    true
}

/// Declarative zero-LLM filter AST evaluated against a JSON event payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum WhenFilter {
    /// True when at least one JSON-path match equals `value`.
    Eq { path: String, value: Value },
    /// True when no JSON-path match equals `value`.
    Neq { path: String, value: Value },
    /// True when a matched string contains substring `value`, or a matched array contains element `value`.
    Contains { path: String, value: Value },
    /// True when at least one matched string starts with `value`.
    Prefix { path: String, value: String },
    /// True when presence of a non-null match at `path` equals `expected` (default `true`).
    Exists {
        path: String,
        #[serde(default = "default_true")]
        expected: bool,
    },
    /// Logical conjunction of all child rules (empty list evaluates to `true`).
    All { rules: Vec<WhenFilter> },
    /// Logical disjunction of child rules (empty list evaluates to `false`).
    Any { rules: Vec<WhenFilter> },
    /// Logical negation of one child rule.
    Not { rule: Box<WhenFilter> },
}

impl WhenFilter {
    /// Evaluate this filter against `payload` deterministically with zero LLM calls.
    pub fn evaluate(&self, payload: &Value) -> bool {
        match self {
            Self::Eq { path, value } => {
                let matches = extract_json_path(payload, path);
                matches.contains(&value)
            }
            Self::Neq { path, value } => {
                let matches = extract_json_path(payload, path);
                matches.iter().all(|candidate| *candidate != value)
            }
            Self::Contains { path, value } => {
                let matches = extract_json_path(payload, path);
                matches.iter().any(|candidate| match (candidate, value) {
                    (Value::String(haystack), Value::String(needle)) => haystack.contains(needle.as_str()),
                    (Value::Array(items), needle) => items.iter().any(|item| item == needle),
                    _ => false,
                })
            }
            Self::Prefix { path, value } => {
                let matches = extract_json_path(payload, path);
                matches
                    .iter()
                    .any(|candidate| candidate.as_str().is_some_and(|s| s.starts_with(value.as_str())))
            }
            Self::Exists { path, expected } => {
                let matches = extract_json_path(payload, path);
                let present = matches.iter().any(|v| !v.is_null());
                present == *expected
            }
            Self::All { rules } => rules.iter().all(|rule| rule.evaluate(payload)),
            Self::Any { rules } => rules.iter().any(|rule| rule.evaluate(payload)),
            Self::Not { rule } => !rule.evaluate(payload),
        }
    }
}

/// Segment of a parsed JSON-path expression.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PathSegment {
    Key(String),
    Index(usize),
    Wildcard,
}

fn parse_json_path(raw: &str) -> Vec<PathSegment> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "$" {
        return Vec::new();
    }
    let rest = trimmed
        .strip_prefix("$.")
        .or_else(|| trimmed.strip_prefix('$'))
        .unwrap_or(trimmed);

    let mut segments = Vec::new();
    let bytes = rest.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        match bytes[i] {
            b'.' => {
                i += 1;
            }
            b'[' => {
                i += 1;
                if i >= bytes.len() {
                    break;
                }
                if bytes[i] == b'*' {
                    if let Some(close) = rest[i..].find(']') {
                        segments.push(PathSegment::Wildcard);
                        i += close + 1;
                    } else {
                        break;
                    }
                } else if bytes[i] == b'\'' || bytes[i] == b'"' {
                    let quote = bytes[i];
                    i += 1;
                    let start = i;
                    while i < bytes.len() && bytes[i] != quote {
                        i += 1;
                    }
                    let key = &rest[start..i];
                    if !key.is_empty() {
                        segments.push(PathSegment::Key(key.to_string()));
                    }
                    if i < bytes.len() && bytes[i] == quote {
                        i += 1;
                    }
                    if i < bytes.len() && bytes[i] == b']' {
                        i += 1;
                    }
                } else {
                    let start = i;
                    while i < bytes.len() && bytes[i] != b']' {
                        i += 1;
                    }
                    let inner = rest[start..i].trim();
                    if inner == "*" {
                        segments.push(PathSegment::Wildcard);
                    } else if let Ok(idx) = inner.parse::<usize>() {
                        segments.push(PathSegment::Index(idx));
                    } else if !inner.is_empty() {
                        segments.push(PathSegment::Key(inner.to_string()));
                    }
                    if i < bytes.len() && bytes[i] == b']' {
                        i += 1;
                    }
                }
            }
            _ => {
                let start = i;
                while i < bytes.len() && bytes[i] != b'.' && bytes[i] != b'[' {
                    i += 1;
                }
                let token = rest[start..i].trim();
                if token == "*" {
                    segments.push(PathSegment::Wildcard);
                } else if !token.is_empty() {
                    segments.push(PathSegment::Key(token.to_string()));
                }
            }
        }
    }

    segments
}

/// Traverse `payload` using a JSON-path expression such as `$.pull_request.draft`,
/// `$.issue.labels[*].name`, `$.commits[0].sha`, or `$.action`.
pub fn extract_json_path<'a>(payload: &'a Value, path: &str) -> Vec<&'a Value> {
    let segments = parse_json_path(path);
    let mut current: Vec<&'a Value> = vec![payload];

    for segment in segments {
        let mut next = Vec::new();
        for node in current {
            match (&segment, node) {
                (PathSegment::Key(key), Value::Object(map)) => {
                    if let Some(val) = map.get(key) {
                        next.push(val);
                    }
                }
                (PathSegment::Index(idx), Value::Array(items)) => {
                    if let Some(val) = items.get(*idx) {
                        next.push(val);
                    }
                }
                (PathSegment::Wildcard, Value::Array(items)) => {
                    next.extend(items.iter());
                }
                (PathSegment::Wildcard, Value::Object(map)) => {
                    next.extend(map.values());
                }
                _ => {}
            }
        }
        current = next;
        if current.is_empty() {
            break;
        }
    }

    current
}

/// Declarative debounce & cooldown configuration keyed by a template such as
/// `"{{$.repository.full_name}}#{{$.pull_request.number}}"` or `"{{repo}}#{{number}}"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThrottleConfig {
    /// Template interpolated against the event JSON payload to form the bucket key.
    pub throttle_key: String,
    /// Minimum quiet duration (ms) before a burst for the same key is allowed to fire.
    #[serde(default)]
    pub debounce_ms: u64,
    /// Minimum cooldown duration (ms) after an allowed run before the same key may fire again.
    #[serde(default)]
    pub cooldown_ms: u64,
}

/// Decision returned by [`DebounceThrottleTracker`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ThrottleDecision {
    Allow,
    Debounced { key: String, retry_after_ms: u64 },
    Throttled { key: String, retry_after_ms: u64 },
}

impl ThrottleDecision {
    pub fn is_allowed(&self) -> bool {
        matches!(self, Self::Allow)
    }
}

/// Interpolate `{{$.path}}` or `{{path}}` placeholders in `template` using `payload`.
pub fn render_throttle_key(template: &str, payload: &Value) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 2..];
        let Some(close) = after_open.find("}}") else {
            out.push_str(&rest[open..]);
            return out;
        };
        let expr = after_open[..close].trim();
        let extracted = extract_json_path(payload, expr);
        if let Some(first) = extracted.first() {
            match first {
                Value::String(s) => out.push_str(s),
                Value::Number(n) => out.push_str(&n.to_string()),
                Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                Value::Null => {}
                other => out.push_str(&other.to_string()),
            }
        }
        rest = &after_open[close + 2..];
    }
    out.push_str(rest);
    out
}

#[derive(Debug, Clone, Default)]
struct BucketState {
    last_seen_ms: Option<u64>,
    last_allowed_ms: Option<u64>,
}

/// Deterministic in-memory debounce and cooldown tracker preventing webhook
/// bursts from triggering redundant LLM automation runs.
#[derive(Debug, Default)]
pub struct DebounceThrottleTracker {
    buckets: Mutex<HashMap<String, BucketState>>,
}

impl DebounceThrottleTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Evaluate and update debounce/cooldown state at wall-clock `now_ms`.
    ///
    /// Semantics:
    /// 1. If `cooldown_ms > 0` and the key was allowed fewer than `cooldown_ms`
    ///    ago, returns [`ThrottleDecision::Throttled`].
    /// 2. If `debounce_ms > 0`:
    ///    - If no prior event was seen for this key (or the previous event was
    ///      fewer than `debounce_ms` ago), updates `last_seen_ms = now_ms` and
    ///      returns [`ThrottleDecision::Debounced`].
    ///    - Once `now_ms - last_seen_ms >= debounce_ms`, clears the debounce
    ///      burst, records `last_allowed_ms = now_ms`, and returns [`ThrottleDecision::Allow`].
    /// 3. Otherwise records `last_allowed_ms = now_ms` and returns [`ThrottleDecision::Allow`].
    pub fn evaluate_at(
        &self,
        scope: &str,
        config: &ThrottleConfig,
        payload: &Value,
        now_ms: u64,
    ) -> ThrottleDecision {
        let rendered = render_throttle_key(&config.throttle_key, payload);
        let bucket_key = if scope.is_empty() {
            rendered.clone()
        } else {
            format!("{scope}:{rendered}")
        };

        let mut map = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_TRACKED_THROTTLE_KEYS && !map.contains_key(&bucket_key) {
            // Evict the oldest bucket deterministically to bound memory.
            if let Some(oldest_key) = map
                .iter()
                .min_by_key(|(_, st)| st.last_seen_ms.or(st.last_allowed_ms).unwrap_or(0))
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }

        let entry = map.entry(bucket_key).or_default();

        if config.cooldown_ms > 0 {
            if let Some(last_allowed) = entry.last_allowed_ms {
                let elapsed = now_ms.saturating_sub(last_allowed);
                if elapsed < config.cooldown_ms {
                    return ThrottleDecision::Throttled {
                        key: rendered,
                        retry_after_ms: config.cooldown_ms - elapsed,
                    };
                }
            }
        }

        if config.debounce_ms > 0 {
            match entry.last_seen_ms {
                None => {
                    entry.last_seen_ms = Some(now_ms);
                    return ThrottleDecision::Debounced {
                        key: rendered,
                        retry_after_ms: config.debounce_ms,
                    };
                }
                Some(last_seen) => {
                    let quiet_elapsed = now_ms.saturating_sub(last_seen);
                    if quiet_elapsed < config.debounce_ms {
                        entry.last_seen_ms = Some(now_ms);
                        return ThrottleDecision::Debounced {
                            key: rendered,
                            retry_after_ms: config.debounce_ms,
                        };
                    }
                    entry.last_seen_ms = None;
                }
            }
        }

        entry.last_allowed_ms = Some(now_ms);
        ThrottleDecision::Allow
    }

    /// Convenience wrapper using the current system timestamp.
    #[allow(dead_code)]
    pub fn evaluate_now(
        &self,
        scope: &str,
        config: &ThrottleConfig,
        payload: &Value,
    ) -> ThrottleDecision {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.evaluate_at(scope, config, payload, now_ms)
    }
}

/// Process-wide tracker used by event automations when `throttle` is configured.
pub fn global_tracker() -> &'static DebounceThrottleTracker {
    static TRACKER: std::sync::OnceLock<DebounceThrottleTracker> = std::sync::OnceLock::new();
    TRACKER.get_or_init(DebounceThrottleTracker::new)
}

/// Read an optional declarative `when` filter from an automation's saved fields.
pub fn when_filter_from_automation(automation: &Automation) -> Result<Option<WhenFilter>> {
    let Some(raw) = automation.unknown.get("when") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    serde_json::from_value::<WhenFilter>(raw.clone())
        .context("parse automation declarative `when` filter")
        .map(Some)
}

/// Read an optional `throttle` configuration from an automation's saved fields.
pub fn throttle_config_from_automation(automation: &Automation) -> Result<Option<ThrottleConfig>> {
    let Some(raw) = automation.unknown.get("throttle") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    serde_json::from_value::<ThrottleConfig>(raw.clone())
        .context("parse automation `throttle` configuration")
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_path_and_when_operators_evaluate_without_llm() {
        let payload = json!({
            "action": "opened",
            "repository": { "full_name": "acme/terminalx" },
            "pull_request": {
                "number": 42,
                "draft": false,
                "title": "feat: add safety rails",
                "head": { "ref": "feat/safety-rails" }
            },
            "issue": {
                "labels": [
                    { "name": "security" },
                    { "name": "priority:high" }
                ]
            }
        });

        let filter = WhenFilter::All {
            rules: vec![
                WhenFilter::Eq {
                    path: "$.action".into(),
                    value: json!("opened"),
                },
                WhenFilter::Neq {
                    path: "$.pull_request.draft".into(),
                    value: json!(true),
                },
                WhenFilter::Eq {
                    path: "$.issue.labels[*].name".into(),
                    value: json!("security"),
                },
                WhenFilter::Prefix {
                    path: "$.pull_request.head.ref".into(),
                    value: "feat/".into(),
                },
                WhenFilter::Contains {
                    path: "$.pull_request.title".into(),
                    value: json!("safety"),
                },
                WhenFilter::Exists {
                    path: "$.pull_request.number".into(),
                    expected: true,
                },
                WhenFilter::Not {
                    rule: Box::new(WhenFilter::Any {
                        rules: vec![WhenFilter::Eq {
                            path: "$.issue.labels[*].name".into(),
                            value: json!("wip"),
                        }],
                    }),
                },
            ],
        };

        assert!(filter.evaluate(&payload));

        let draft_payload = json!({
            "action": "opened",
            "pull_request": { "draft": true, "title": "feat: safety", "head": { "ref": "feat/x" }, "number": 42 },
            "issue": { "labels": [{ "name": "security" }] }
        });
        assert!(!filter.evaluate(&draft_payload));
    }

    #[test]
    fn debounce_and_cooldown_tracker_suppresses_duplicate_webhook_bursts() {
        let tracker = DebounceThrottleTracker::new();
        let payload = json!({
            "repository": { "full_name": "acme/app" },
            "pull_request": { "number": 77 }
        });
        assert_eq!(
            render_throttle_key("{{$.repository.full_name}}#{{$.pull_request.number}}", &payload),
            "acme/app#77"
        );

        // Cooldown-only burst suppression.
        let cooldown_cfg = ThrottleConfig {
            throttle_key: "{{$.repository.full_name}}#{{$.pull_request.number}}".into(),
            debounce_ms: 0,
            cooldown_ms: 5_000,
        };
        assert_eq!(
            tracker.evaluate_at("auto-1", &cooldown_cfg, &payload, 1_000),
            ThrottleDecision::Allow
        );
        assert_eq!(
            tracker.evaluate_at("auto-1", &cooldown_cfg, &payload, 2_500),
            ThrottleDecision::Throttled {
                key: "acme/app#77".into(),
                retry_after_ms: 3_500,
            }
        );
        assert_eq!(
            tracker.evaluate_at("auto-1", &cooldown_cfg, &payload, 6_000),
            ThrottleDecision::Allow
        );

        // Debounce burst settling before firing.
        let debounce_cfg = ThrottleConfig {
            throttle_key: "{{$.repository.full_name}}#{{$.pull_request.number}}".into(),
            debounce_ms: 1_000,
            cooldown_ms: 2_000,
        };
        assert!(matches!(
            tracker.evaluate_at("auto-2", &debounce_cfg, &payload, 10_000),
            ThrottleDecision::Debounced { retry_after_ms: 1_000, .. }
        ));
        // Rapid follow-up resets quiet window.
        assert!(matches!(
            tracker.evaluate_at("auto-2", &debounce_cfg, &payload, 10_500),
            ThrottleDecision::Debounced { retry_after_ms: 1_000, .. }
        ));
        // Quiet window satisfied -> fires once.
        assert_eq!(
            tracker.evaluate_at("auto-2", &debounce_cfg, &payload, 11_600),
            ThrottleDecision::Allow
        );
        // Immediately within cooldown -> throttled.
        assert!(matches!(
            tracker.evaluate_at("auto-2", &debounce_cfg, &payload, 12_000),
            ThrottleDecision::Throttled { retry_after_ms: 1_600, .. }
        ));
    }
}
