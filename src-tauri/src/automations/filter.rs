//! Zero-LLM deterministic automation pre-filters and debounce/throttle tracking.
//!
//! Evaluates declarative JSON-path `when` rules (`$.pull_request.draft`,
//! `$.issue.labels[*].name`, `$.action`, etc.) against incoming webhook or
//! event payloads with **zero LLM calls** and **zero shell spawns**, plus a
//! deterministic [`DebounceThrottleTracker`] keyed by interpolated
//! `throttleKey` templates so duplicate webhook bursts never burn redundant
//! agent runs.

use std::collections::HashMap;
use std::io::Write;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::automations::Automation;

/// Maximum tracked throttle keys retained in memory before oldest entries are evicted.
const MAX_TRACKED_THROTTLE_KEYS: usize = 4096;
/// Maximum UTF-8 bytes expanded from a single `{{...}}` template segment.
pub const MAX_THROTTLE_SEGMENT_BYTES: usize = 256;
/// Maximum UTF-8 bytes retained in a rendered throttle template string.
pub const MAX_THROTTLE_RENDERED_BYTES: usize = 1024;
/// Maximum UTF-8 bytes returned as a diagnostic preview in `ThrottleDecision`.
pub const MAX_THROTTLE_PREVIEW_BYTES: usize = 128;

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

/// Truncate `input` to at most `max_bytes` bytes on a valid UTF-8 char boundary.
fn truncate_utf8(input: &str, max_bytes: usize) -> &str {
    if input.len() <= max_bytes {
        return input;
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    &input[..end]
}

/// Bounded writer that retains at most `limit` bytes without allocating more
/// than `limit` bytes even when serializing large JSON arrays or objects.
struct CappedWriter {
    buf: Vec<u8>,
    limit: usize,
}

impl CappedWriter {
    fn new(limit: usize) -> Self {
        Self {
            buf: Vec::with_capacity(limit.min(256)),
            limit,
        }
    }

    fn into_utf8_string(self) -> String {
        let mut end = self.buf.len();
        while end > 0 {
            if let Ok(valid) = std::str::from_utf8(&self.buf[..end]) {
                return valid.to_string();
            }
            // Strip at most 3 trailing bytes of a split multi-byte UTF-8 char.
            if self.buf.len() - end >= 3 {
                break;
            }
            end -= 1;
        }
        String::from_utf8_lossy(&self.buf).into_owned()
    }
}

impl Write for CappedWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let remaining = self.limit.saturating_sub(self.buf.len());
        if remaining > 0 {
            let take = remaining.min(data.len());
            self.buf.extend_from_slice(&data[..take]);
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn format_bounded_segment(value: &Value, max_bytes: usize) -> String {
    match value {
        Value::String(s) => truncate_utf8(s, max_bytes).to_string(),
        Value::Number(n) => {
            let text = n.to_string();
            truncate_utf8(&text, max_bytes).to_string()
        }
        Value::Bool(b) => (if *b { "true" } else { "false" }).to_string(),
        Value::Null => String::new(),
        other => {
            let mut writer = CappedWriter::new(max_bytes);
            let _ = serde_json::to_writer(&mut writer, other);
            let text = writer.into_utf8_string();
            truncate_utf8(&text, max_bytes).to_string()
        }
    }
}

/// Interpolate `{{$.path}}` or `{{path}}` placeholders in `template` using `payload`.
///
/// Each interpolated segment is bounded to [`MAX_THROTTLE_SEGMENT_BYTES`] (256 bytes)
/// and the full rendered string is bounded to [`MAX_THROTTLE_RENDERED_BYTES`] (1024 bytes)
/// so arbitrarily large webhook payloads can never cause unbounded key retention.
pub fn render_throttle_key(template: &str, payload: &Value) -> String {
    let mut out = String::with_capacity(template.len().min(MAX_THROTTLE_RENDERED_BYTES));
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        let literal = &rest[..open];
        let room = MAX_THROTTLE_RENDERED_BYTES.saturating_sub(out.len());
        if room == 0 {
            return out;
        }
        out.push_str(truncate_utf8(literal, room));
        if out.len() >= MAX_THROTTLE_RENDERED_BYTES {
            return out;
        }
        let after_open = &rest[open + 2..];
        let Some(close) = after_open.find("}}") else {
            let room = MAX_THROTTLE_RENDERED_BYTES.saturating_sub(out.len());
            out.push_str(truncate_utf8(&rest[open..], room));
            return out;
        };
        let expr = after_open[..close].trim();
        let extracted = extract_json_path(payload, expr);
        if let Some(first) = extracted.first() {
            let segment = format_bounded_segment(first, MAX_THROTTLE_SEGMENT_BYTES);
            let room = MAX_THROTTLE_RENDERED_BYTES.saturating_sub(out.len());
            out.push_str(truncate_utf8(&segment, room));
        }
        rest = &after_open[close + 2..];
    }
    let room = MAX_THROTTLE_RENDERED_BYTES.saturating_sub(out.len());
    out.push_str(truncate_utf8(rest, room));
    out
}

/// Fixed-size 64-char deterministic hex digest identifying one throttle bucket,
/// preventing unbounded memory retention from raw payload strings.
pub fn throttle_bucket_id(scope: &str, config: &ThrottleConfig, payload: &Value) -> String {
    let rendered = render_throttle_key(&config.throttle_key, payload);
    throttle_bucket_id_from_rendered(scope, &rendered)
}

fn throttle_bucket_id_from_rendered(scope: &str, rendered: &str) -> String {
    // 4-lane domain-separated 64-bit FNV-1a + SplitMix64 finalizer (256-bit deterministic
    // non-cryptographic bucket identifier for in-memory/persisted throttle map lookup).
    const SEEDS: [u64; 4] = [
        0xcbf2_9ce4_8422_2325,
        0xaf63_dc4c_8601_ec8c,
        0x8422_2325_cbf2_9ce4,
        0x1000_0000_01b3_55aa,
    ];
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut out = String::with_capacity(64);
    for (lane_idx, seed) in SEEDS.into_iter().enumerate() {
        let mut h = seed ^ ((lane_idx as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15));
        for &b in scope.as_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(PRIME);
        }
        h ^= 0xff;
        h = h.wrapping_mul(PRIME);
        for &b in rendered.as_bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(PRIME);
        }
        // SplitMix64 avalanche finalizer
        h ^= h >> 30;
        h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
        h ^= h >> 27;
        h = h.wrapping_mul(0x94d0_49bb_1331_11eb);
        h ^= h >> 31;
        out.push_str(&format!("{h:016x}"));
    }
    out
}

/// Bounded (<= 128 byte) diagnostic preview of a rendered throttle key.
pub fn throttle_key_preview(rendered: &str) -> String {
    truncate_utf8(rendered, MAX_THROTTLE_PREVIEW_BYTES).to_string()
}

#[derive(Debug, Clone, Default)]
struct BucketState {
    last_seen_ms: Option<u64>,
    last_allowed_ms: Option<u64>,
    /// Version identifier of the event currently being debounced.
    pending_event_version: Option<String>,
    /// Epoch-ms deadline after which the debounced event is eligible for delivery.
    deliver_after_ms: Option<u64>,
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

    #[cfg(test)]
    pub(crate) fn bucket_ids(&self) -> Vec<String> {
        let map = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        map.keys().cloned().collect()
    }

    /// Seed persisted pending debounce state (for example after a restart)
    /// without resetting an earlier deadline for the same event version.
    pub fn seed_pending_debounce(
        &self,
        scope: &str,
        config: &ThrottleConfig,
        payload: &Value,
        event_version: &str,
        first_seen_ms: u64,
        deliver_after_ms: u64,
    ) {
        let bucket_id = throttle_bucket_id(scope, config, payload);
        let mut map = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_TRACKED_THROTTLE_KEYS && !map.contains_key(&bucket_id) {
            if let Some(oldest_id) = map
                .iter()
                .min_by_key(|(_, st)| st.last_seen_ms.or(st.last_allowed_ms).unwrap_or(0))
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_id);
            }
        }
        let entry = map.entry(bucket_id).or_default();
        if entry.last_seen_ms.is_none()
            || entry.pending_event_version.as_deref() != Some(event_version)
        {
            entry.last_seen_ms = Some(first_seen_ms);
            entry.deliver_after_ms = Some(deliver_after_ms);
            entry.pending_event_version = Some(event_version.to_string());
        }
    }

    /// Evaluate and update debounce/cooldown state at wall-clock `now_ms`.
    ///
    /// When `event_version` is supplied and matches the version already waiting
    /// in the debounce bucket, rediscovering the exact same event version does
    /// NOT reset `last_seen_ms` or `deliver_after_ms`; only a genuinely newer
    /// event version resets the quiet window.
    pub fn evaluate_versioned_at(
        &self,
        scope: &str,
        config: &ThrottleConfig,
        payload: &Value,
        event_version: Option<&str>,
        now_ms: u64,
    ) -> ThrottleDecision {
        let rendered = render_throttle_key(&config.throttle_key, payload);
        let bucket_id = throttle_bucket_id_from_rendered(scope, &rendered);
        let preview = throttle_key_preview(&rendered);

        let mut map = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_TRACKED_THROTTLE_KEYS && !map.contains_key(&bucket_id) {
            // Evict the oldest bucket deterministically to bound memory.
            if let Some(oldest_id) = map
                .iter()
                .min_by_key(|(_, st)| st.last_seen_ms.or(st.last_allowed_ms).unwrap_or(0))
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_id);
            }
        }

        let entry = map.entry(bucket_id).or_default();

        if config.cooldown_ms > 0 {
            if let Some(last_allowed) = entry.last_allowed_ms {
                let elapsed = now_ms.saturating_sub(last_allowed);
                if elapsed < config.cooldown_ms {
                    return ThrottleDecision::Throttled {
                        key: preview,
                        retry_after_ms: config.cooldown_ms - elapsed,
                    };
                }
            }
        }

        if config.debounce_ms > 0 {
            match entry.last_seen_ms {
                None => {
                    entry.last_seen_ms = Some(now_ms);
                    entry.deliver_after_ms = Some(now_ms.saturating_add(config.debounce_ms));
                    entry.pending_event_version = event_version.map(str::to_string);
                    return ThrottleDecision::Debounced {
                        key: preview,
                        retry_after_ms: config.debounce_ms,
                    };
                }
                Some(last_seen) => {
                    let same_version = event_version.is_some()
                        && entry.pending_event_version.as_deref() == event_version;
                    let deliver_after = entry
                        .deliver_after_ms
                        .unwrap_or_else(|| last_seen.saturating_add(config.debounce_ms));
                    if same_version {
                        // Rediscovering the exact same event version must NEVER
                        // reset `last_seen_ms` or push back `deliver_after_ms`.
                        if now_ms < deliver_after {
                            return ThrottleDecision::Debounced {
                                key: preview,
                                retry_after_ms: deliver_after.saturating_sub(now_ms),
                            };
                        }
                        entry.last_seen_ms = None;
                        entry.deliver_after_ms = None;
                        entry.pending_event_version = None;
                    } else {
                        let quiet_elapsed = now_ms.saturating_sub(last_seen);
                        if quiet_elapsed < config.debounce_ms {
                            entry.last_seen_ms = Some(now_ms);
                            entry.deliver_after_ms =
                                Some(now_ms.saturating_add(config.debounce_ms));
                            entry.pending_event_version = event_version.map(str::to_string);
                            return ThrottleDecision::Debounced {
                                key: preview,
                                retry_after_ms: config.debounce_ms,
                            };
                        }
                        entry.last_seen_ms = None;
                        entry.deliver_after_ms = None;
                        entry.pending_event_version = None;
                    }
                }
            }
        }

        entry.last_allowed_ms = Some(now_ms);
        ThrottleDecision::Allow
    }

    /// Evaluate and update debounce/cooldown state at wall-clock `now_ms`.
    pub fn evaluate_at(
        &self,
        scope: &str,
        config: &ThrottleConfig,
        payload: &Value,
        now_ms: u64,
    ) -> ThrottleDecision {
        self.evaluate_versioned_at(scope, config, payload, None, now_ms)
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
    let config = serde_json::from_value::<ThrottleConfig>(raw.clone())
        .context("parse automation `throttle` configuration")?;
    if config.throttle_key.trim().is_empty() {
        bail!("automation `throttle.throttleKey` must not be empty");
    }
    Ok(Some(config))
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

    #[test]
    fn versioned_debounce_does_not_reset_on_rediscovery_of_same_version() {
        let tracker = DebounceThrottleTracker::new();
        let cfg = ThrottleConfig {
            throttle_key: "{{$.repo}}#{{$.number}}".into(),
            debounce_ms: 5_000,
            cooldown_ms: 0,
        };
        let payload = json!({ "repo": "acme/app", "number": 99 });

        // First discovery of v1 at t=10_000 -> deliver_after = 15_000.
        assert!(matches!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v1"), 10_000),
            ThrottleDecision::Debounced { retry_after_ms: 5_000, .. }
        ));

        // Rediscovering exact same v1 at t=13_000 must NOT reset deadline; remaining is 2_000ms.
        assert!(matches!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v1"), 13_000),
            ThrottleDecision::Debounced { retry_after_ms: 2_000, .. }
        ));

        // At t=15_000 (original deadline), v1 is delivered!
        assert_eq!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v1"), 15_000),
            ThrottleDecision::Allow
        );

        // Now start a new burst with v2 at t=20_000 -> deliver_after = 25_000.
        assert!(matches!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v2"), 20_000),
            ThrottleDecision::Debounced { retry_after_ms: 5_000, .. }
        ));
        // A genuinely newer version v3 at t=23_000 DOES reset the quiet window -> deliver_after = 28_000.
        assert!(matches!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v3"), 23_000),
            ThrottleDecision::Debounced { retry_after_ms: 5_000, .. }
        ));
        // At t=25_000, v3 is still waiting (3_000ms left).
        assert!(matches!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v3"), 25_000),
            ThrottleDecision::Debounced { retry_after_ms: 3_000, .. }
        ));
        // At t=28_000, v3 delivers.
        assert_eq!(
            tracker.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v3"), 28_000),
            ThrottleDecision::Allow
        );

        // Fresh tracker seeded from persisted state honors the original deadline.
        let restarted = DebounceThrottleTracker::new();
        restarted.seed_pending_debounce("auto-v", &cfg, &payload, "v4", 30_000, 35_000);
        assert!(matches!(
            restarted.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v4"), 34_000),
            ThrottleDecision::Debounced { retry_after_ms: 1_000, .. }
        ));
        assert_eq!(
            restarted.evaluate_versioned_at("auto-v", &cfg, &payload, Some("v4"), 35_000),
            ThrottleDecision::Allow
        );
    }

    #[test]
    fn throttle_keys_are_bounded_and_stored_as_fixed_sha256_bucket_ids() {
        let tracker = DebounceThrottleTracker::new();
        let huge = "A".repeat(100_000);
        let payload = json!({
            "huge": huge,
            "blob": { "nested": "B".repeat(50_000), "items": [1, 2, 3, 4, 5] }
        });

        let rendered_str = render_throttle_key("{{$.huge}}", &payload);
        assert_eq!(rendered_str.len(), MAX_THROTTLE_SEGMENT_BYTES);

        let rendered_obj = render_throttle_key("{{$.blob}}", &payload);
        assert!(rendered_obj.len() <= MAX_THROTTLE_SEGMENT_BYTES);

        let cfg = ThrottleConfig {
            throttle_key: "prefix-{{$.huge}}-{{$.blob}}".into(),
            debounce_ms: 0,
            cooldown_ms: 60_000,
        };
        assert_eq!(
            tracker.evaluate_at("auto-bounded", &cfg, &payload, 1_000),
            ThrottleDecision::Allow
        );

        let decision = tracker.evaluate_at("auto-bounded", &cfg, &payload, 2_000);
        match decision {
            ThrottleDecision::Throttled { key, .. } => {
                assert!(
                    key.len() <= MAX_THROTTLE_PREVIEW_BYTES,
                    "diagnostic preview must be <= {MAX_THROTTLE_PREVIEW_BYTES} bytes, got {}",
                    key.len()
                );
            }
            other => panic!("expected Throttled, got {other:?}"),
        }

        let ids = tracker.bucket_ids();
        assert_eq!(ids.len(), 1);
        assert_eq!(ids[0].len(), 64, "bucket key must be fixed 64-char SHA-256 hex digest");
        assert!(ids[0].chars().all(|c| c.is_ascii_hexdigit()));
    }
}
