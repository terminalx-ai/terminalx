//! 7-day reset-aware quota pace engine and hourly per-workstream burn attribution.
//!
//! Persists a lightweight rolling 7-day ring buffer of usage snapshots under
//! `$TERMINALX_HOME/usage-pace-history.json` (atomic temp-file write + rename)
//! fed directly from existing usage polls (`usage.rs` and `usage/accounts.rs`)
//! with zero additional network requests.
//!
//! ## Pace Math
//! For each `(agent, account_id, window_key)`:
//! - `left_pct = (100.0 - used_percent).clamp(0.0, 100.0)`
//! - `budget_pct_per_hr = (left_pct - reserve_pct).max(0.0) / hours_to_reset.max(0.1)`
//! - `burn_pct_per_hr` sums positive `used_percent` deltas over the selected range
//!   (`6h` / `24h` / `7d`), skipping reset-rollover intervals (where `resets_at`
//!   advanced or `used_percent` dropped).
//! - **Laptop sleep-gap handling:** An interval longer than `SLEEP_GAP_MS` (20 min)
//!   with zero or minimal burn (`delta <= SLEEP_MINIMAL_DELTA`, 0.2%) is treated as
//!   an idle/sleep gap and excluded from the active elapsed denominator so overnight
//!   sleep does not artificially dilute the active burn pace. Conversely, an interval
//!   longer than `SLEEP_GAP_MS` that *does* contain meaningful burn (`delta > 0.2%`)
//!   retains its clipped wall-clock overlap in the denominator (bounded by the range)
//!   so waking up after a gap never causes a division-by-tiny-dt spike.
//! - `x_budget = burn_pct_per_hr / budget_pct_per_hr` (`None` when exhausted or
//!   burning while remaining headroom above reserve is zero).
//! - `empty_in_hours = left_pct / burn_pct_per_hr` when `burn_pct_per_hr > 0.0`.
//!
//! ## Attribution & 100% Reconciliation
//! Hourly observed burn on each provider account's primary quota window is
//! distributed across local sections (workstreams) and unsectioned project
//! threads (`"Other threads in <project>"`) using cost-weighted transcript
//! activity (falling back to weighted tokens when a model is unpriced). Any
//! observed burn without matching local transcript activity is rolled up into
//! `"Other projects"` so `sum(pct_of_burn) == 100.0` (within floating-point
//! epsilon) whenever total burn > 0.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use super::{UsageWindow, RESET_TOLERANCE_MS};
use crate::agent_accounts::LOCAL;
use crate::session_usage::{self, AgentHomes};
use crate::store::index::{self, local_sections, SessionEntry};

/// Event emitted whenever new quota-pace samples are recorded.
pub const EVENT: &str = "quota_pace_updated";

const HISTORY_FILE: &str = "usage-pace-history.json";
const HISTORY_SCHEMA_VERSION: u32 = 1;

/// Maximum samples retained per `(agent, account_id, window_key)` series
/// (7 days at 5-minute cadence = 7 * 24 * 12 = 2,016).
pub const MAX_SAMPLES_PER_WINDOW: usize = 2_016;
const HOUR_MS: i64 = 3_600_000;
const RETENTION_MS: i64 = 7 * 24 * HOUR_MS;
const SAMPLE_CADENCE_MS: i64 = 5 * 60_000;
const SAMPLE_DELTA_THRESHOLD: f64 = 0.2;

/// Intervals longer than 20 minutes with <= 0.2% delta are treated as laptop
/// sleep / offline gaps and excluded from the active burn denominator.
const SLEEP_GAP_MS: i64 = 20 * 60_000;
const SLEEP_MINIMAL_DELTA: f64 = 0.2;
/// Floor on the active denominator (5 minutes) so a single brief burst cannot
/// produce an unrealistic instantaneous burn rate.
const MIN_BURN_DENOMINATOR_HOURS: f64 = 5.0 / 60.0;

const ATTRIBUTION_SPARK_HOURS: usize = 6;

static HISTORY_CACHE: LazyLock<Mutex<Option<(PathBuf, UsagePaceHistory)>>> =
    LazyLock::new(|| Mutex::new(None));

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
pub enum QuotaPaceRange {
    #[serde(rename = "6h")]
    #[default]
    SixHours,
    #[serde(rename = "24h")]
    TwentyFourHours,
    #[serde(rename = "7d")]
    SevenDays,
}

impl QuotaPaceRange {
    pub fn parse(raw: Option<&str>) -> Result<Self> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None | Some("6h") => Ok(Self::SixHours),
            Some("24h") => Ok(Self::TwentyFourHours),
            Some("7d") => Ok(Self::SevenDays),
            Some(other) => anyhow::bail!("Unsupported quota pace range '{other}'; expected 6h, 24h, or 7d."),
        }
    }

    pub fn duration_ms(self) -> i64 {
        match self {
            Self::SixHours => 6 * HOUR_MS,
            Self::TwentyFourHours => 24 * HOUR_MS,
            Self::SevenDays => 7 * 24 * HOUR_MS,
        }
    }

    pub fn bucket_count(self) -> usize {
        match self {
            Self::SixHours => 12,
            Self::TwentyFourHours => 24,
            Self::SevenDays => 28,
        }
    }

    pub fn hours(self) -> usize {
        match self {
            Self::SixHours => 6,
            Self::TwentyFourHours => 24,
            Self::SevenDays => 168,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuotaPaceStatus {
    Exhausted,
    Over,
    OnPace,
    Headroom,
    Idle,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsagePaceSample {
    pub ts: i64,
    pub used_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowSeries {
    pub agent: String,
    pub account_id: String,
    #[serde(default)]
    pub account_label: String,
    pub window_key: String,
    #[serde(default)]
    pub window_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_minutes: Option<u32>,
    #[serde(default)]
    pub samples: Vec<UsagePaceSample>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsagePaceHistory {
    pub schema_version: u32,
    #[serde(default)]
    pub series: BTreeMap<String, WindowSeries>,
}

impl Default for UsagePaceHistory {
    fn default() -> Self {
        Self {
            schema_version: HISTORY_SCHEMA_VERSION,
            series: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSparkPoint {
    pub ts: i64,
    pub x_budget: Option<f64>,
    pub burn_pct_per_hr: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindowPace {
    pub agent: String,
    pub provider_label: String,
    pub account_id: String,
    pub account_label: String,
    pub window_key: String,
    pub window_label: String,
    pub used_percent: f64,
    pub left_pct: f64,
    pub resets_at: Option<i64>,
    pub hours_to_reset: Option<f64>,
    pub burn_pct_per_hr: f64,
    pub budget_pct_per_hr: Option<f64>,
    pub x_budget: Option<f64>,
    pub empty_in_hours: Option<f64>,
    pub empty_before_reset: bool,
    pub status: QuotaPaceStatus,
    pub updated_at: i64,
    pub sample_count: usize,
    pub sparkline: Vec<QuotaSparkPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkstreamAttributionRow {
    pub id: String,
    pub section_id: Option<String>,
    pub section_index: Option<usize>,
    pub label: String,
    pub is_unassigned: bool,
    pub project_path: Option<String>,
    pub agent: String,
    pub provider_label: String,
    pub account_id: String,
    pub account_label: String,
    pub model_effort: String,
    pub last_hour_pct_per_hr: f64,
    pub six_hour_avg_pct_per_hr: f64,
    pub range_burn_pct: f64,
    pub x_provider_budget: Option<f64>,
    pub pct_of_burn: f64,
    pub estimated_cost_usd: Option<f64>,
    pub total_tokens: u64,
    pub hourly_bars: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaPaceSnapshot {
    pub generated_at: i64,
    pub range: QuotaPaceRange,
    pub reserve_pct: f64,
    pub windows: Vec<QuotaWindowPace>,
    pub attribution: Vec<WorkstreamAttributionRow>,
    pub over_budget_count: usize,
}

/// One live usage observation supplied by existing usage polls.
#[derive(Debug, Clone)]
pub struct LiveWindowObservation {
    pub agent: String,
    pub account_id: String,
    pub account_label: String,
    pub window: UsageWindow,
}

/// Pre-normalized turn/request usage input used by attribution calculation
/// (and directly by unit tests).
#[derive(Debug, Clone, PartialEq)]
pub struct AttributionUsagePoint {
    pub timestamp_ms: i64,
    pub section_id: Option<String>,
    pub section_index: Option<usize>,
    pub section_name: Option<String>,
    pub project_path: Option<String>,
    pub agent: String,
    pub account_id: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: Option<f64>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

fn join_key(parts: &[&str]) -> String {
    let total_len: usize = parts.iter().map(|p| p.len()).sum::<usize>() + parts.len().saturating_sub(1) * 2;
    let mut out = String::with_capacity(total_len);
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            out.push_str("::");
        }
        out.push_str(part);
    }
    out
}

pub fn series_key(agent: &str, account_id: &str, window_key: &str) -> String {
    join_key(&[agent, account_id, window_key])
}

fn resets_at_changed(previous: Option<i64>, next: Option<i64>) -> bool {
    match (previous, next) {
        (None, None) => false,
        (Some(a), Some(b)) => a.abs_diff(b) > RESET_TOLERANCE_MS.unsigned_abs(),
        _ => true,
    }
}

fn is_reset_rollover(prev: &UsagePaceSample, curr: &UsagePaceSample) -> bool {
    let reset_advanced = prev
        .resets_at
        .zip(curr.resets_at)
        .is_some_and(|(a, b)| b > a.saturating_add(RESET_TOLERANCE_MS));
    let percent_dropped = curr.used_percent + 1e-6 < prev.used_percent;
    reset_advanced || percent_dropped
}

fn is_sleep_gap(dt_ms: i64, delta_pct: f64) -> bool {
    dt_ms > SLEEP_GAP_MS && delta_pct <= SLEEP_MINIMAL_DELTA
}

impl UsagePaceHistory {
    /// Drop all samples older than the 7-day retention cutoff across every series
    /// and remove series with no remaining samples.
    pub fn prune_expired(&mut self, now: i64) {
        let cutoff = now.saturating_sub(RETENTION_MS);
        self.series.retain(|_, entry| {
            entry.samples.retain(|sample| sample.ts >= cutoff);
            !entry.samples.is_empty()
        });
    }

    /// Record a usage sample for `(agent, account_id, window_key)` according to
    /// the cadence/delta/reset rule. Returns `true` if a new point was appended.
    #[allow(clippy::too_many_arguments)]
    pub fn record_sample(
        &mut self,
        agent: &str,
        account_id: &str,
        account_label: &str,
        window_key: &str,
        window_label: &str,
        window_minutes: Option<u32>,
        ts: i64,
        used_percent: f64,
        resets_at: Option<i64>,
    ) -> bool {
        if !used_percent.is_finite() {
            return false;
        }
        self.prune_expired(ts);
        let used_percent = used_percent.clamp(0.0, 100.0);
        let key = series_key(agent, account_id, window_key);
        let entry = self.series.entry(key).or_insert_with(|| WindowSeries {
            agent: agent.to_string(),
            account_id: account_id.to_string(),
            account_label: account_label.to_string(),
            window_key: window_key.to_string(),
            window_label: window_label.to_string(),
            window_minutes,
            samples: Vec::new(),
        });

        if !account_label.is_empty() {
            entry.account_label = account_label.to_string();
        }
        if !window_label.is_empty() {
            entry.window_label = window_label.to_string();
        }
        if window_minutes.is_some() {
            entry.window_minutes = window_minutes;
        }

        let cutoff = ts.saturating_sub(RETENTION_MS);
        entry.samples.retain(|sample| sample.ts >= cutoff);

        let should_record = match entry.samples.last() {
            None => true,
            Some(last) => {
                if ts < last.ts {
                    false
                } else {
                    ts.saturating_sub(last.ts) >= SAMPLE_CADENCE_MS
                        || (used_percent - last.used_percent).abs() >= SAMPLE_DELTA_THRESHOLD
                        || resets_at_changed(last.resets_at, resets_at)
                }
            }
        };

        if !should_record {
            return false;
        }

        entry.samples.push(UsagePaceSample {
            ts,
            used_percent,
            resets_at,
        });

        if entry.samples.len() > MAX_SAMPLES_PER_WINDOW {
            let overflow = entry.samples.len() - MAX_SAMPLES_PER_WINDOW;
            entry.samples.drain(..overflow);
        }

        true
    }

    pub fn record_windows(
        &mut self,
        account_id: &str,
        account_label: &str,
        windows: &[UsageWindow],
    ) -> bool {
        let mut recorded = false;
        for window in windows {
            recorded |= self.record_sample(
                &window.agent,
                account_id,
                account_label,
                &window.key,
                &window.label,
                window.window_minutes,
                window.updated_at,
                f64::from(window.used_percent),
                window.resets_at,
            );
        }
        recorded
    }
}

/// Path to `$TERMINALX_HOME/usage-pace-history.json`. Under `cfg(test)`, only
/// resolves when `TERMINALX_HOME` / `RACCOON_HOME` is explicitly set so tests
/// never mutate the developer's real home directory.
pub fn history_path() -> Option<PathBuf> {
    #[cfg(test)]
    {
        let home = crate::store::state_home_env()?;
        Some(PathBuf::from(home).join(HISTORY_FILE))
    }
    #[cfg(not(test))]
    {
        crate::store::root().ok().map(|root| root.join(HISTORY_FILE))
    }
}

pub fn load_history_from(path: &Path) -> Result<UsagePaceHistory> {
    match std::fs::read_to_string(path) {
        Ok(raw) => {
            let parsed: UsagePaceHistory =
                serde_json::from_str(&raw).context("parse usage pace history")?;
            Ok(parsed)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(UsagePaceHistory::default()),
        Err(error) => Err(error).context("read usage pace history"),
    }
}

pub fn save_history_to(path: &Path, history: &UsagePaceHistory) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).context("create usage pace history directory")?;
    }
    let bytes = serde_json::to_vec(history).context("serialize usage pace history")?;
    crate::store::write_atomic(path, &bytes).context("persist usage pace history atomically")
}

/// Clear persisted pace samples for a single `(agent, account_id)` when a local
/// account identity switches so samples from the previous account are never
/// attributed as quota burn on the new account.
pub fn reset_account_series(agent: &str, account_id: &str) {
    let Some(path) = history_path() else {
        return;
    };
    let prefix = format!("{agent}::{account_id}::");
    let mut cache = HISTORY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let history = match cache.as_mut() {
        Some((cached_path, history)) if *cached_path == path => history,
        _ => {
            let loaded = load_history_from(&path).unwrap_or_default();
            *cache = Some((path.clone(), loaded));
            &mut cache.as_mut().unwrap().1
        }
    };
    let before = history.series.len();
    history.series.retain(|key, _| !key.starts_with(&prefix));
    if history.series.len() != before {
        let _ = save_history_to(&path, history);
    }
}

/// Record windows from an existing usage poll into the persistent 7-day ring
/// buffer. Returns `true` when at least one new sample was recorded.
pub fn record_poll_windows(
    account_id: &str,
    account_label: &str,
    windows: &[UsageWindow],
) -> bool {
    if windows.is_empty() || !crate::store::settings::load().experimental.portfolio {
        return false;
    }
    let Some(path) = history_path() else {
        return false;
    };
    let mut cache = HISTORY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let history = match cache.as_mut() {
        Some((cached_path, history)) if *cached_path == path => history,
        _ => {
            let loaded = load_history_from(&path).unwrap_or_default();
            *cache = Some((path.clone(), loaded));
            &mut cache.as_mut().unwrap().1
        }
    };
    let recorded = history.record_windows(account_id, account_label, windows);
    if recorded {
        if let Err(_error) = save_history_to(&path, history) {
            log::warn!("quota pace history write failed");
        }
    }
    recorded
}

/// Load the current 7-day history from disk (or cache if already warm for the
/// same `$TERMINALX_HOME`).
pub fn load_history() -> UsagePaceHistory {
    let Some(path) = history_path() else {
        return UsagePaceHistory::default();
    };
    let mut cache = HISTORY_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((cached_path, history)) = cache.as_ref() {
        if *cached_path == path {
            return history.clone();
        }
    }
    let loaded = load_history_from(&path).unwrap_or_default();
    *cache = Some((path, loaded.clone()));
    loaded
}

fn provider_display_label(agent: &str, window_label: &str) -> String {
    match agent {
        "claude" => "Claude Code".to_string(),
        "codex" => "Codex".to_string(),
        "antigravity" => {
            let lower = window_label.to_ascii_lowercase();
            if lower.contains("gemini") {
                "Gemini (agy)".to_string()
            } else if lower.contains("claude") || lower.contains("gpt") {
                "Claude / GPT (agy)".to_string()
            } else {
                "Antigravity".to_string()
            }
        }
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => "Unknown".to_string(),
            }
        }
    }
}

fn default_account_label(agent: &str, account_id: &str, raw_label: &str) -> String {
    let trimmed = raw_label.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    if agent == "antigravity" {
        return "Antigravity pool".to_string();
    }
    if account_id == LOCAL {
        return "Local".to_string();
    }
    "Subscription".to_string()
}

/// Compute reset-aware pace metrics and sparkline buckets for a single window series.
pub fn compute_window_pace(
    series: &WindowSeries,
    live_window: Option<&UsageWindow>,
    range: QuotaPaceRange,
    reserve_pct: f64,
    now: i64,
) -> Option<QuotaWindowPace> {
    if live_window.is_some_and(|w| w.stale) {
        return None;
    }
    let reserve_pct = reserve_pct.clamp(0.0, 50.0);
    let cutoff = now.saturating_sub(RETENTION_MS);
    let mut samples: Vec<UsagePaceSample> = series
        .samples
        .iter()
        .filter(|s| s.ts >= cutoff)
        .cloned()
        .collect();
    if let Some(live) = live_window {
        let live_used = f64::from(live.used_percent).clamp(0.0, 100.0);
        let should_append = samples
            .last()
            .is_none_or(|last| live.updated_at > last.ts);
        if should_append && live_used.is_finite() {
            samples.push(UsagePaceSample {
                ts: live.updated_at,
                used_percent: live_used,
                resets_at: live.resets_at,
            });
        }
    }
    samples.sort_by_key(|s| s.ts);
    let latest = samples.last()?;
    // An observation whose quota window already reset in the past is expired and
    // must not remain Exhausted/Over indefinitely until a fresh post-reset poll arrives.
    if latest.resets_at.is_some_and(|reset| reset <= now) {
        return None;
    }

    let used_percent = latest.used_percent.clamp(0.0, 100.0);
    let left_pct = (100.0 - used_percent).clamp(0.0, 100.0);
    let resets_at = latest.resets_at;
    let hours_to_reset = resets_at.map(|reset| ((reset - now).max(0) as f64) / (HOUR_MS as f64));
    let budget_pct_per_hr =
        hours_to_reset.map(|hours| (left_pct - reserve_pct).max(0.0) / hours.max(0.1));

    let range_ms = range.duration_ms();
    let window_start = now.saturating_sub(range_ms);
    let bucket_count = range.bucket_count();
    let bucket_ms = range_ms / (bucket_count as i64);
    let bucket_hours = (bucket_ms as f64) / (HOUR_MS as f64);
    let mut bucket_deltas = vec![0.0_f64; bucket_count];

    let mut total_burn_pct = 0.0_f64;
    let mut active_ms = 0_i64;

    for pair in samples.windows(2) {
        let (prev, curr) = (&pair[0], &pair[1]);
        if curr.ts <= window_start || prev.ts >= now {
            continue;
        }
        let dt_ms = curr.ts.saturating_sub(prev.ts);
        if dt_ms <= 0 || is_reset_rollover(prev, curr) {
            continue;
        }
        let delta_pct = (curr.used_percent - prev.used_percent).max(0.0);
        if is_sleep_gap(dt_ms, delta_pct) {
            continue;
        }

        let clip_start = prev.ts.max(window_start);
        let clip_end = curr.ts.min(now);
        let overlap_ms = clip_end.saturating_sub(clip_start);
        if overlap_ms <= 0 {
            continue;
        }

        let clipped_delta = delta_pct * ((overlap_ms as f64) / (dt_ms as f64));
        total_burn_pct += clipped_delta;
        active_ms = active_ms.saturating_add(overlap_ms);

        if delta_pct > 0.0 {
            for (idx, slot) in bucket_deltas.iter_mut().enumerate() {
                let b_start = window_start + (idx as i64) * bucket_ms;
                let b_end = b_start + bucket_ms;
                let b_overlap = clip_end.min(b_end).saturating_sub(clip_start.max(b_start));
                if b_overlap > 0 {
                    *slot += delta_pct * ((b_overlap as f64) / (dt_ms as f64));
                }
            }
        }
    }

    let burn_pct_per_hr = if total_burn_pct <= 0.0 || active_ms <= 0 {
        0.0
    } else {
        let active_hours = ((active_ms as f64) / (HOUR_MS as f64)).max(MIN_BURN_DENOMINATOR_HOURS);
        total_burn_pct / active_hours
    };

    let empty_in_hours = (burn_pct_per_hr > 0.0).then(|| left_pct / burn_pct_per_hr);
    let empty_before_reset =
        empty_in_hours.is_some_and(|empty| hours_to_reset.is_some_and(|reset| empty < reset));

    let (x_budget, status) = if left_pct <= 0.0 {
        (None, QuotaPaceStatus::Exhausted)
    } else {
        match budget_pct_per_hr {
            Some(budget) if budget > 0.0 => {
                let x = burn_pct_per_hr / budget;
                let status = if x > 1.0 || empty_before_reset {
                    QuotaPaceStatus::Over
                } else if burn_pct_per_hr == 0.0 || x >= 0.85 {
                    QuotaPaceStatus::OnPace
                } else {
                    QuotaPaceStatus::Headroom
                };
                (Some(x), status)
            }
            Some(_) => {
                if burn_pct_per_hr > 0.0 {
                    (None, QuotaPaceStatus::Over)
                } else {
                    (Some(0.0), QuotaPaceStatus::OnPace)
                }
            }
            None => (None, QuotaPaceStatus::Idle),
        }
    };

    let sparkline: Vec<QuotaSparkPoint> = bucket_deltas
        .into_iter()
        .enumerate()
        .map(|(idx, delta)| {
            let ts = window_start + ((idx as i64) + 1) * bucket_ms;
            let b_burn = delta / bucket_hours;
            let b_x = match budget_pct_per_hr {
                Some(b) if b > 0.0 => Some(b_burn / b),
                Some(_) if b_burn == 0.0 => Some(0.0),
                _ => None,
            };
            QuotaSparkPoint {
                ts,
                x_budget: b_x,
                burn_pct_per_hr: b_burn,
            }
        })
        .collect();

    let window_label = live_window
        .map(|w| w.label.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&series.window_label)
        .to_string();
    let provider_label = provider_display_label(&series.agent, &window_label);
    let account_label = default_account_label(&series.agent, &series.account_id, &series.account_label);

    Some(QuotaWindowPace {
        agent: series.agent.clone(),
        provider_label,
        account_id: series.account_id.clone(),
        account_label,
        window_key: series.window_key.clone(),
        window_label,
        used_percent,
        left_pct,
        resets_at,
        hours_to_reset,
        burn_pct_per_hr,
        budget_pct_per_hr,
        x_budget,
        empty_in_hours,
        empty_before_reset,
        status,
        updated_at: latest.ts,
        sample_count: samples.len(),
        sparkline,
    })
}

/// Extract observed burn `%` per UTC hour epoch (`ts.div_euclid(HOUR_MS)`) for a
/// window series across `[start_ms, now]`, using the same reset-rollover &
/// sleep-gap rules as `compute_window_pace`.
/// Map a timestamp `ts <= now` into a rolling 1-hour bucket index anchored at `now`:
/// bucket `0` is `[now - 1h, now]`, bucket `1` is `[now - 2h, now - 1h]`, etc.
fn rolling_hour_age(ts: i64, now: i64) -> i64 {
    now.saturating_sub(1).saturating_sub(ts).div_euclid(HOUR_MS)
}

/// Partition observed burn across rolling 1-hour buckets anchored at `now`
/// (`key = 0` is `[now - 1h, now]`, `key = 1` is `[now - 2h, now - 1h]`, ...).
fn hourly_observed_burns(
    series: &WindowSeries,
    live_window: Option<&UsageWindow>,
    start_ms: i64,
    now: i64,
) -> BTreeMap<i64, f64> {
    let mut samples = series.samples.clone();
    if let Some(live) = live_window {
        let live_used = f64::from(live.used_percent).clamp(0.0, 100.0);
        if samples.last().is_none_or(|last| live.updated_at > last.ts) && live_used.is_finite() {
            samples.push(UsagePaceSample {
                ts: live.updated_at,
                used_percent: live_used,
                resets_at: live.resets_at,
            });
        }
    }
    samples.sort_by_key(|s| s.ts);

    let mut per_hour = BTreeMap::<i64, f64>::new();
    for pair in samples.windows(2) {
        let (prev, curr) = (&pair[0], &pair[1]);
        if curr.ts <= start_ms || prev.ts >= now {
            continue;
        }
        let dt_ms = curr.ts.saturating_sub(prev.ts);
        if dt_ms <= 0 || is_reset_rollover(prev, curr) {
            continue;
        }
        let delta_pct = (curr.used_percent - prev.used_percent).max(0.0);
        if delta_pct <= 0.0 || is_sleep_gap(dt_ms, delta_pct) {
            continue;
        }
        let clip_start = prev.ts.max(start_ms);
        let clip_end = curr.ts.min(now);
        if clip_end <= clip_start {
            continue;
        }
        let newest_age = rolling_hour_age(clip_end.saturating_sub(1), now).max(0);
        let oldest_age = rolling_hour_age(clip_start, now).max(newest_age);
        for age in newest_age..=oldest_age {
            let b_end = now.saturating_sub(age * HOUR_MS);
            let b_start = b_end.saturating_sub(HOUR_MS);
            let overlap = clip_end.min(b_end).saturating_sub(clip_start.max(b_start));
            if overlap > 0 {
                let share = delta_pct * ((overlap as f64) / (dt_ms as f64));
                *per_hour.entry(age).or_insert(0.0) += share;
            }
        }
    }
    per_hour
}

fn is_weekly_window(series: &WindowSeries) -> bool {
    series.window_key == "seven_day"
        || series.window_key == "weekly"
        || series.window_minutes == Some(10_080)
        || series.window_label.to_ascii_lowercase().contains("7d")
        || series.window_label.to_ascii_lowercase().contains("weekly")
}

fn select_primary_windows<'a>(
    all_series: &'a BTreeMap<String, (WindowSeries, Option<UsageWindow>)>,
) -> BTreeMap<(String, String), &'a (WindowSeries, Option<UsageWindow>)> {
    let mut best: BTreeMap<(String, String), &'a (WindowSeries, Option<UsageWindow>)> =
        BTreeMap::new();
    for entry in all_series.values() {
        let key = (entry.0.agent.clone(), entry.0.account_id.clone());
        let replace = match best.get(&key) {
            None => true,
            Some(current) => {
                let cand_weekly = is_weekly_window(&entry.0);
                let curr_weekly = is_weekly_window(&current.0);
                if cand_weekly != curr_weekly {
                    cand_weekly
                } else {
                    let cand_mins = entry.0.window_minutes.unwrap_or(0);
                    let curr_mins = current.0.window_minutes.unwrap_or(0);
                    cand_mins > curr_mins
                        || (cand_mins == curr_mins && entry.0.window_key < current.0.window_key)
                }
            }
        };
        if replace {
            best.insert(key, entry);
        }
    }
    best
}

fn short_model_name(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.contains("opus") {
        "Opus".into()
    } else if lower.contains("sonnet") {
        "Sonnet".into()
    } else if lower.contains("haiku") {
        "Haiku".into()
    } else if lower.contains("fable") {
        "Fable".into()
    } else if lower.contains("astra") {
        "Astra".into()
    } else if lower.contains("sol") {
        "Sol".into()
    } else if lower.contains("terra") {
        "Terra".into()
    } else if lower.contains("luna") {
        "Luna".into()
    } else if lower.contains("gemini") {
        "Gemini".into()
    } else {
        raw.trim().to_string()
    }
}

fn short_effort_badge(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "low" => Some("L"),
        "medium" => Some("M"),
        "high" => Some("H"),
        "xhigh" => Some("XH"),
        "max" => Some("Max"),
        _ => None,
    }
}

fn format_model_effort(model: Option<&str>, effort: Option<&str>) -> String {
    let model_part = model
        .map(short_model_name)
        .filter(|s| !s.is_empty());
    let effort_part = effort.and_then(short_effort_badge);
    match (model_part, effort_part) {
        (Some(m), Some(e)) => format!("{m} · {e}"),
        (Some(m), None) => m,
        (None, Some(e)) => e.to_string(),
        (None, None) => "—".to_string(),
    }
}

fn project_basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
        .to_string()
}

fn token_weight(point: &AttributionUsagePoint) -> f64 {
    let weighted = (point.input_tokens as f64)
        + 5.0 * (point.output_tokens as f64)
        + 1.25 * (point.cache_write_tokens as f64)
        + 0.1 * (point.cache_read_tokens as f64);
    if weighted > 0.0 {
        weighted
    } else {
        let total = point
            .input_tokens
            .saturating_add(point.output_tokens)
            .saturating_add(point.cache_read_tokens)
            .saturating_add(point.cache_write_tokens);
        (total.max(1)) as f64
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum GroupKey {
    Section {
        section_id: String,
    },
    UnassignedProject {
        project_path: String,
    },
    OtherProjects,
}

#[derive(Debug, Clone)]
struct GroupMeta {
    section_id: Option<String>,
    section_index: Option<usize>,
    label: String,
    is_unassigned: bool,
    project_path: Option<String>,
}

#[derive(Default)]
struct HourGroupBucket {
    cost_usd: f64,
    has_cost: bool,
    weighted_tokens: f64,
    total_tokens: u64,
    model_effort_weights: BTreeMap<String, f64>,
}

impl HourGroupBucket {
    fn add(&mut self, point: &AttributionUsagePoint) {
        let tw = token_weight(point);
        self.weighted_tokens += tw;
        self.total_tokens = self
            .total_tokens
            .saturating_add(point.input_tokens)
            .saturating_add(point.output_tokens)
            .saturating_add(point.cache_read_tokens)
            .saturating_add(point.cache_write_tokens);
        let me_weight = match point.cost_usd {
            Some(c) if c.is_finite() && c > 0.0 => {
                self.cost_usd += c;
                self.has_cost = true;
                c
            }
            Some(c) if c.is_finite() => {
                let _ = c;
                self.has_cost = true;
                tw
            }
            _ => tw,
        };
        let label = format_model_effort(point.model.as_deref(), point.effort.as_deref());
        *self.model_effort_weights.entry(label).or_insert(0.0) += me_weight;
    }
}

struct RowAccumulator {
    meta: GroupMeta,
    provider_label: String,
    account_label: String,
    budget_pct_per_hr: Option<f64>,
    hourly_bars: [f64; ATTRIBUTION_SPARK_HOURS],
    range_burn_pct: f64,
    cost_usd: f64,
    has_cost: bool,
    total_tokens: u64,
    model_effort_weights: BTreeMap<String, f64>,
}

/// Compute reconciled hourly per-workstream attribution rows.
///
/// Reconciles 100% of observed primary-window burn for every `(agent, account_id)`:
/// attributed section rows + `"Other threads in <project>"` + `"Other projects"`,
/// so `sum(pct_of_burn) == 100.0` within floating-point epsilon whenever total
/// observed burn > 0.
pub fn compute_attribution(
    all_series: &BTreeMap<String, (WindowSeries, Option<UsageWindow>)>,
    window_paces: &[QuotaWindowPace],
    usage_points: &[AttributionUsagePoint],
    range: QuotaPaceRange,
    now: i64,
) -> Vec<WorkstreamAttributionRow> {
    let primary_windows = select_primary_windows(all_series);
    if primary_windows.is_empty() {
        return Vec::new();
    }

    let range_ms = range.duration_ms();
    let spark_ms = (ATTRIBUTION_SPARK_HOURS as i64) * HOUR_MS;
    let lookback_ms = range_ms.max(spark_ms);
    let range_start = now.saturating_sub(range_ms);
    let spark_start = now.saturating_sub(spark_ms);
    let lookback_start = now.saturating_sub(lookback_ms);

    let range_max_age = (range_ms / HOUR_MS).saturating_sub(1).max(0);

    let pace_by_window: HashMap<(&str, &str, &str), &QuotaWindowPace> = window_paces
        .iter()
        .map(|w| ((w.agent.as_str(), w.account_id.as_str(), w.window_key.as_str()), w))
        .collect();

    // Index usage points by rolling hour age (0 = [now - 1h, now], 1 = [now - 2h, now - 1h], ...)
    let mut group_metas: BTreeMap<GroupKey, GroupMeta> = BTreeMap::new();
    let mut by_hour: BTreeMap<(i64, String, String), BTreeMap<GroupKey, HourGroupBucket>> =
        BTreeMap::new();

    for point in usage_points {
        if point.timestamp_ms < lookback_start || point.timestamp_ms > now {
            continue;
        }
        let hour_age = rolling_hour_age(point.timestamp_ms, now).max(0);
        let (group_key, meta) = if let Some(section_id) = point.section_id.as_ref() {
            let label = point
                .section_name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Workstream".to_string());
            (
                GroupKey::Section {
                    section_id: section_id.clone(),
                },
                GroupMeta {
                    section_id: Some(section_id.clone()),
                    section_index: point.section_index,
                    label,
                    is_unassigned: false,
                    project_path: point.project_path.clone(),
                },
            )
        } else if let Some(project_path) = point
            .project_path
            .as_ref()
            .filter(|p| !p.trim().is_empty())
        {
            let name = project_basename(project_path);
            (
                GroupKey::UnassignedProject {
                    project_path: project_path.clone(),
                },
                GroupMeta {
                    section_id: None,
                    section_index: None,
                    label: format!("Other threads in {name}"),
                    is_unassigned: true,
                    project_path: Some(project_path.clone()),
                },
            )
        } else {
            (
                GroupKey::OtherProjects,
                GroupMeta {
                    section_id: None,
                    section_index: None,
                    label: "Other projects".to_string(),
                    is_unassigned: true,
                    project_path: None,
                },
            )
        };
        group_metas.entry(group_key.clone()).or_insert(meta);
        by_hour
            .entry((hour_age, point.agent.clone(), point.account_id.clone()))
            .or_default()
            .entry(group_key)
            .or_default()
            .add(point);
    }

    let mut rows: BTreeMap<(GroupKey, String, String), RowAccumulator> = BTreeMap::new();

    for ((agent, account_id), (series, live_window)) in primary_windows {
        let pace = pace_by_window.get(&(
            agent.as_str(),
            account_id.as_str(),
            series.window_key.as_str(),
        ));
        let provider_label = pace
            .map(|p| p.provider_label.clone())
            .unwrap_or_else(|| provider_display_label(&agent, &series.window_label));
        let account_label = pace
            .map(|p| p.account_label.clone())
            .unwrap_or_else(|| default_account_label(&agent, &account_id, &series.account_label));
        let budget_pct_per_hr = pace.and_then(|p| p.budget_pct_per_hr);

        let range_hours_map = hourly_observed_burns(series, live_window.as_ref(), range_start, now);
        let spark_hours_map = hourly_observed_burns(series, live_window.as_ref(), spark_start, now);

        let mut all_hours = std::collections::BTreeSet::new();
        all_hours.extend(range_hours_map.keys().copied());
        all_hours.extend(spark_hours_map.keys().copied());

        for hour_age in all_hours {
            let range_obs = range_hours_map.get(&hour_age).copied().unwrap_or(0.0);
            let spark_obs = spark_hours_map.get(&hour_age).copied().unwrap_or(0.0);
            if range_obs <= 0.0 && spark_obs <= 0.0 {
                continue;
            }
            let spark_idx = if hour_age >= 0 && (hour_age as usize) < ATTRIBUTION_SPARK_HOURS {
                Some(ATTRIBUTION_SPARK_HOURS - 1 - (hour_age as usize))
            } else {
                None
            };
            let in_range = hour_age >= 0 && hour_age <= range_max_age;

            let hour_groups = by_hour.get(&(hour_age, agent.clone(), account_id.clone()));

            // Compute normalized weights (cost-weighted with token-weight fallback).
            let mut weights: Vec<(&GroupKey, f64, &HourGroupBucket)> = Vec::new();
            if let Some(groups) = hour_groups {
                let total_priced_cost: f64 = groups
                    .values()
                    .filter(|g| g.has_cost && g.cost_usd > 0.0)
                    .map(|g| g.cost_usd)
                    .sum();
                let priced_weighted_tokens: f64 = groups
                    .values()
                    .filter(|g| g.has_cost && g.cost_usd > 0.0)
                    .map(|g| g.weighted_tokens)
                    .sum();
                let cost_per_wt = if total_priced_cost > 0.0 && priced_weighted_tokens > 0.0 {
                    Some(total_priced_cost / priced_weighted_tokens)
                } else {
                    None
                };

                for (gkey, bucket) in groups {
                    let w = if total_priced_cost > 0.0 {
                        if bucket.has_cost && bucket.cost_usd > 0.0 {
                            bucket.cost_usd
                        } else if let Some(rate) = cost_per_wt {
                            bucket.weighted_tokens * rate
                        } else {
                            bucket.weighted_tokens
                        }
                    } else {
                        bucket.weighted_tokens
                    };
                    if w > 0.0 {
                        weights.push((gkey, w, bucket));
                    }
                }
            }

            let weight_sum: f64 = weights.iter().map(|(_, w, _)| *w).sum();

            if weight_sum > 0.0 {
                for (gkey, w, bucket) in weights {
                    let share = w / weight_sum;
                    let meta = group_metas.get(gkey).cloned().unwrap_or(GroupMeta {
                        section_id: None,
                        section_index: None,
                        label: "Other projects".to_string(),
                        is_unassigned: true,
                        project_path: None,
                    });
                    let row = rows
                        .entry((gkey.clone(), agent.clone(), account_id.clone()))
                        .or_insert_with(|| RowAccumulator {
                            meta,
                            provider_label: provider_label.clone(),
                            account_label: account_label.clone(),
                            budget_pct_per_hr,
                            hourly_bars: [0.0; ATTRIBUTION_SPARK_HOURS],
                            range_burn_pct: 0.0,
                            cost_usd: 0.0,
                            has_cost: false,
                            total_tokens: 0,
                            model_effort_weights: BTreeMap::new(),
                        });
                    if in_range {
                        row.range_burn_pct += range_obs * share;
                    }
                    if let Some(idx) = spark_idx {
                        row.hourly_bars[idx] += spark_obs * share;
                    }
                    if bucket.has_cost {
                        row.cost_usd += bucket.cost_usd;
                        row.has_cost = true;
                    }
                    row.total_tokens = row.total_tokens.saturating_add(bucket.total_tokens);
                    for (me, mw) in &bucket.model_effort_weights {
                        *row.model_effort_weights.entry(me.clone()).or_insert(0.0) += mw;
                    }
                }
            } else {
                // Reconcile 100% of unexplained burn into "Other projects".
                let gkey = GroupKey::OtherProjects;
                let meta = GroupMeta {
                    section_id: None,
                    section_index: None,
                    label: "Other projects".to_string(),
                    is_unassigned: true,
                    project_path: None,
                };
                let row = rows
                    .entry((gkey, agent.clone(), account_id.clone()))
                    .or_insert_with(|| RowAccumulator {
                        meta,
                        provider_label: provider_label.clone(),
                        account_label: account_label.clone(),
                        budget_pct_per_hr,
                        hourly_bars: [0.0; ATTRIBUTION_SPARK_HOURS],
                        range_burn_pct: 0.0,
                        cost_usd: 0.0,
                        has_cost: false,
                        total_tokens: 0,
                        model_effort_weights: BTreeMap::new(),
                    });
                if in_range {
                    row.range_burn_pct += range_obs;
                }
                if let Some(idx) = spark_idx {
                    row.hourly_bars[idx] += spark_obs;
                }
            }
        }
    }

    let total_burn: f64 = rows.values().map(|r| r.range_burn_pct).sum();
    let mut out: Vec<WorkstreamAttributionRow> = rows
        .into_iter()
        .map(|((gkey, agent, account_id), acc)| {
            let id = match &gkey {
                GroupKey::Section { section_id } => {
                    join_key(&["section", section_id, &agent, &account_id])
                }
                GroupKey::UnassignedProject { project_path } => {
                    join_key(&["project", project_path, &agent, &account_id])
                }
                GroupKey::OtherProjects => join_key(&["other", &agent, &account_id]),
            };
            let last_hour_pct_per_hr = acc.hourly_bars[ATTRIBUTION_SPARK_HOURS - 1];
            let six_hour_avg_pct_per_hr =
                acc.hourly_bars.iter().sum::<f64>() / (ATTRIBUTION_SPARK_HOURS as f64);
            let x_provider_budget = acc
                .budget_pct_per_hr
                .filter(|b| *b > 0.0)
                .map(|b| last_hour_pct_per_hr / b);
            let pct_of_burn = if total_burn > 0.0 {
                (acc.range_burn_pct / total_burn) * 100.0
            } else {
                0.0
            };
            let model_effort = acc
                .model_effort_weights
                .into_iter()
                .max_by(|a, b| a.1.total_cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
                .map(|(label, _)| label)
                .unwrap_or_else(|| "—".to_string());

            WorkstreamAttributionRow {
                id,
                section_id: acc.meta.section_id,
                section_index: acc.meta.section_index,
                label: acc.meta.label,
                is_unassigned: acc.meta.is_unassigned,
                project_path: acc.meta.project_path,
                agent,
                provider_label: acc.provider_label,
                account_id,
                account_label: acc.account_label,
                model_effort,
                last_hour_pct_per_hr,
                six_hour_avg_pct_per_hr,
                range_burn_pct: acc.range_burn_pct,
                x_provider_budget,
                pct_of_burn,
                estimated_cost_usd: acc.has_cost.then_some(acc.cost_usd),
                total_tokens: acc.total_tokens,
                hourly_bars: acc.hourly_bars.to_vec(),
            }
        })
        .collect();

    out.sort_by(|a, b| {
        b.last_hour_pct_per_hr
            .total_cmp(&a.last_hour_pct_per_hr)
            .then_with(|| b.range_burn_pct.total_cmp(&a.range_burn_pct))
            .then_with(|| a.label.cmp(&b.label))
    });
    out
}

/// Generous slack subtracted from `since_ms` when prefiltering non-running tabs
/// by `modified` timestamps so clock skew or delayed flushes never drop activity.
const ATTRIBUTION_MODIFIED_SLACK_MS: i64 = 24 * HOUR_MS;

fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    chrono::DateTime::parse_from_rfc3339(trimmed)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

/// Conservative prefilter before touching disk for transcript attribution.
/// Never skips active/running/waiting tabs or tabs with missing/unparseable
/// timestamps; skips idle/completed tabs only when all recorded timestamps
/// predate `since_ms` by more than `ATTRIBUTION_MODIFIED_SLACK_MS`.
fn tab_may_have_activity_since(
    session: &SessionEntry,
    tab: &index::TabEntry,
    since_ms: i64,
) -> bool {
    if since_ms <= 0 {
        return true;
    }
    if matches!(tab.status, index::TabStatus::InProgress | index::TabStatus::Waiting) {
        return true;
    }
    let cutoff = since_ms.saturating_sub(ATTRIBUTION_MODIFIED_SLACK_MS);
    let mut saw_timestamp = false;
    for raw in [
        tab.modified.as_str(),
        session.modified.as_str(),
        tab.usage.as_ref().map(|u| u.updated.as_str()).unwrap_or(""),
    ] {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        match parse_rfc3339_ms(trimmed) {
            Some(ms) => {
                saw_timestamp = true;
                if ms >= cutoff {
                    return true;
                }
            }
            None => return true,
        }
    }
    !saw_timestamp
}

/// Collect local turn/session attribution points from `local_sections::load()`
/// and `index::stored()`, reading transcript deltas via `session_usage::read_tab_requests_since`
/// with fallback to persisted `TabUsage` snapshots when transcripts are unavailable.
pub fn collect_local_attribution_points(since_ms: i64) -> Vec<AttributionUsagePoint> {
    let sessions = match index::stored() {
        Ok(sessions) => sessions,
        Err(_error) => {
            log::debug!("quota pace attribution could not load session index");
            return Vec::new();
        }
    };
    let sections = local_sections::load().map(|state| state.sections).unwrap_or_default();
    collect_attribution_points_from(&sessions, &sections, since_ms, |cwd, tab, cutoff| {
        session_usage::read_tab_requests_since(cwd, tab, &AgentHomes(tab), cutoff)
    })
}

pub(crate) fn collect_attribution_points_from<F>(
    sessions: &[SessionEntry],
    sections: &[local_sections::LocalSection],
    since_ms: i64,
    mut read_requests: F,
) -> Vec<AttributionUsagePoint>
where
    F: FnMut(&str, &index::TabEntry, i64) -> Vec<session_usage::TimedTabRequest>,
{
    let mut section_by_session: HashMap<&str, (usize, &str, &str)> = HashMap::new();
    for (idx, section) in sections.iter().enumerate() {
        for sid in &section.sessions {
            section_by_session.insert(sid.as_str(), (idx + 1, section.id.as_str(), section.name.as_str()));
        }
    }

    let mut out = Vec::new();
    for session in sessions {
        let mut section: Option<(usize, &str, &str)> = None;
        let mut project_path: Option<Option<String>> = None;

        for tab in &session.tabs {
            if tab.is_terminal() || !tab_may_have_activity_since(session, tab, since_ms) {
                continue;
            }
            let account_id = crate::session_ops::tab_running_account(tab)
                .unwrap_or(LOCAL)
                .to_string();
            let cwd = tab.effective_cwd(&session.cwd);
            let requests = read_requests(cwd, tab, since_ms);
            if requests.is_empty() {
                continue;
            }
            if section.is_none() {
                section = section_by_session.get(session.id.as_str()).copied();
            }
            let proj = project_path.get_or_insert_with(|| session.project().map(str::to_string));
            for req in requests {
                // Only attribute verified timestamped requests within the lookback window;
                // never attribute cumulative lifetime `TabUsage` to a single recent hour.
                out.push(AttributionUsagePoint {
                    timestamp_ms: req.timestamp_ms,
                    section_id: section.map(|(_, id, _)| id.to_string()),
                    section_index: section.map(|(i, _, _)| i),
                    section_name: section.map(|(_, _, name)| name.to_string()),
                    project_path: proj.clone(),
                    agent: req.harness,
                    account_id: account_id.clone(),
                    model: req.model.or_else(|| (!tab.model.is_empty()).then(|| tab.model.clone())),
                    effort: tab.effort.clone(),
                    input_tokens: req.input_tokens,
                    output_tokens: req.output_tokens,
                    cache_read_tokens: req.cache_read_tokens,
                    cache_write_tokens: req.cache_write_tokens,
                    cost_usd: req.cost_usd,
                });
            }
        }
    }
    out
}

/// Build a full [`QuotaPaceSnapshot`] from `history`, optional live observations,
/// attribution usage points, `range`, `reserve_pct`, and `now`.
#[cfg(test)]
pub fn build_snapshot(
    history: &UsagePaceHistory,
    live: &[LiveWindowObservation],
    usage_points: &[AttributionUsagePoint],
    range: QuotaPaceRange,
    reserve_pct: f64,
    now: i64,
) -> QuotaPaceSnapshot {
    build_snapshot_inner(history, live, usage_points, range, reserve_pct, now, !live.is_empty())
}

fn build_snapshot_inner(
    history: &UsagePaceHistory,
    live: &[LiveWindowObservation],
    usage_points: &[AttributionUsagePoint],
    range: QuotaPaceRange,
    reserve_pct: f64,
    now: i64,
    live_authoritative: bool,
) -> QuotaPaceSnapshot {
    let reserve_pct = reserve_pct.clamp(0.0, 50.0);
    let mut pruned = history.clone();
    pruned.prune_expired(now);

    let mut merged: BTreeMap<String, (WindowSeries, Option<UsageWindow>)> = BTreeMap::new();
    if live_authoritative {
        for obs in live {
            if obs.window.stale {
                continue;
            }
            let key = series_key(&obs.agent, &obs.account_id, &obs.window.key);
            let mut series = pruned.series.get(&key).cloned().unwrap_or_else(|| WindowSeries {
                agent: obs.agent.clone(),
                account_id: obs.account_id.clone(),
                account_label: obs.account_label.clone(),
                window_key: obs.window.key.clone(),
                window_label: obs.window.label.clone(),
                window_minutes: obs.window.window_minutes,
                samples: Vec::new(),
            });
            if !obs.account_label.is_empty() {
                series.account_label = obs.account_label.clone();
            }
            if !obs.window.label.is_empty() {
                series.window_label = obs.window.label.clone();
            }
            if obs.window.window_minutes.is_some() {
                series.window_minutes = obs.window.window_minutes;
            }
            merged.insert(key, (series, Some(obs.window.clone())));
        }
    } else {
        for (k, s) in &pruned.series {
            merged.insert(k.clone(), (s.clone(), None));
        }
    }

    let mut windows: Vec<QuotaWindowPace> = merged
        .values()
        .filter_map(|(series, live_window)| {
            compute_window_pace(series, live_window.as_ref(), range, reserve_pct, now)
        })
        .collect();

    windows.sort_by(|a, b| {
        let status_rank = |s: QuotaPaceStatus| match s {
            QuotaPaceStatus::Exhausted => 0,
            QuotaPaceStatus::Over => 1,
            QuotaPaceStatus::OnPace => 2,
            QuotaPaceStatus::Headroom => 3,
            QuotaPaceStatus::Idle => 4,
        };
        status_rank(a.status)
            .cmp(&status_rank(b.status))
            .then_with(|| {
                b.x_budget
                    .unwrap_or(-1.0)
                    .total_cmp(&a.x_budget.unwrap_or(-1.0))
            })
            .then_with(|| a.agent.cmp(&b.agent))
            .then_with(|| a.account_id.cmp(&b.account_id))
            .then_with(|| a.window_key.cmp(&b.window_key))
    });

    let over_budget_count = windows
        .iter()
        .filter(|w| matches!(w.status, QuotaPaceStatus::Over | QuotaPaceStatus::Exhausted))
        .count();

    let attribution = compute_attribution(&merged, &windows, usage_points, range, now);

    QuotaPaceSnapshot {
        generated_at: now,
        range,
        reserve_pct,
        windows,
        attribution,
        over_budget_count,
    }
}

/// Build a live snapshot using persisted history, live `UsageSnapshot` windows,
/// local session/section attribution, and `portfolio.quotaReservePercent` from settings.
pub fn snapshot_from_live(
    usage_snapshot: &super::UsageSnapshot,
    range: QuotaPaceRange,
) -> QuotaPaceSnapshot {
    let now = now_ms();
    let reserve_pct = crate::store::settings::load().portfolio.quota_reserve_percent;
    let history = load_history();

    let mut live = Vec::new();
    let mut covered_local: HashMap<(&str, &str), ()> = HashMap::new();
    for account in &usage_snapshot.accounts {
        for window in &account.usage.windows {
            if account.usage.account_id == LOCAL {
                covered_local.insert((account.agent.as_str(), window.key.as_str()), ());
            }
            live.push(LiveWindowObservation {
                agent: account.agent.clone(),
                account_id: account.usage.account_id.clone(),
                account_label: account.usage.label.clone(),
                window: window.clone(),
            });
        }
    }
    for window in &usage_snapshot.windows {
        if covered_local.contains_key(&(window.agent.as_str(), window.key.as_str())) {
            continue;
        }
        let account_label = default_account_label(&window.agent, LOCAL, "");
        live.push(LiveWindowObservation {
            agent: window.agent.clone(),
            account_id: LOCAL.to_string(),
            account_label,
            window: window.clone(),
        });
    }

    let lookback_ms = range
        .duration_ms()
        .max((ATTRIBUTION_SPARK_HOURS as i64) * HOUR_MS);
    let usage_points = collect_local_attribution_points(now.saturating_sub(lookback_ms));
    build_snapshot_inner(&history, &live, &usage_points, range, reserve_pct, now, true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_788_000_000_000;
    const MIN: i64 = 60_000;

    fn make_series(
        agent: &str,
        account_id: &str,
        window_key: &str,
        window_label: &str,
        samples: Vec<(i64, f64, Option<i64>)>,
    ) -> WindowSeries {
        WindowSeries {
            agent: agent.into(),
            account_id: account_id.into(),
            account_label: "Personal".into(),
            window_key: window_key.into(),
            window_label: window_label.into(),
            window_minutes: Some(10_080),
            samples: samples
                .into_iter()
                .map(|(ts, used_percent, resets_at)| UsagePaceSample {
                    ts,
                    used_percent,
                    resets_at,
                })
                .collect(),
        }
    }

    #[test]
    fn ring_buffer_enforces_cadence_delta_reset_retention_cap_and_atomic_persistence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(HISTORY_FILE);
        let mut history = UsagePaceHistory::default();

        let reset1 = Some(NOW + 72 * HOUR_MS);
        let reset2 = Some(NOW + 168 * HOUR_MS);

        // First sample always recorded.
        assert!(history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10_080), NOW, 10.0, reset1));
        // 1 min later, delta < 0.2%, same reset -> skipped.
        assert!(!history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10_080), NOW + MIN, 10.1, reset1));
        // 2 min later, delta >= 0.2% -> recorded immediately.
        assert!(history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10_080), NOW + 2 * MIN, 10.3, reset1));
        // 3 min later (1 min after last), same percent, resets_at changed -> recorded immediately.
        assert!(history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10_080), NOW + 3 * MIN, 10.3, reset2));
        // 8 min later (5 min after last), same percent & reset -> recorded by 5-min cadence.
        assert!(history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10_080), NOW + 8 * MIN, 10.3, reset2));
        // Out-of-order older timestamp -> ignored.
        assert!(!history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10_080), NOW + 4 * MIN, 99.0, reset2));

        let key = series_key("claude", "local", "seven_day");
        assert_eq!(history.series[&key].samples.len(), 4);

        // Atomic write + round-trip reload.
        save_history_to(&path, &history).unwrap();
        let reloaded = load_history_from(&path).unwrap();
        assert_eq!(reloaded, history);

        // Ring buffer caps at MAX_SAMPLES_PER_WINDOW (2,016) and prunes > 7d old samples.
        let mut capped = UsagePaceHistory::default();
        let start = NOW;
        for i in 0..2_500_i64 {
            let ts = start + i * SAMPLE_CADENCE_MS;
            capped.record_sample("codex", "local", "Local", "weekly", "weekly", Some(10_080), ts, (i % 100) as f64, Some(ts + 48 * HOUR_MS));
        }
        let codex_key = series_key("codex", "local", "weekly");
        assert!(capped.series[&codex_key].samples.len() <= MAX_SAMPLES_PER_WINDOW);
        let latest_ts = capped.series[&codex_key].samples.last().unwrap().ts;
        let earliest_ts = capped.series[&codex_key].samples.first().unwrap().ts;
        assert!(latest_ts - earliest_ts <= RETENTION_MS);
    }

    #[test]
    fn pace_math_computes_budget_burn_x_budget_empty_in_and_sparkline_buckets() {
        // Steady 2%/h burn over 6h: used goes 20% -> 32% (left = 68%).
        // Resets in 100h, reserve = 5%: budget = (68 - 5) / 100 = 0.63 %/h.
        // x_budget = 2.0 / 0.63 = 3.1746x -> status = Over, empty_in = 68 / 2 = 34h < 100h.
        let reset = Some(NOW + 100 * HOUR_MS);
        let mut samples = Vec::new();
        for step in 0..=72_i64 {
            let ts = NOW - 6 * HOUR_MS + step * 5 * MIN;
            let used = 20.0 + (step as f64) * (12.0 / 72.0);
            samples.push((ts, used, reset));
        }
        let series = make_series("claude", "local", "seven_day", "7d", samples);

        let pace_6h = compute_window_pace(&series, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert!((pace_6h.left_pct - 68.0).abs() < 1e-6);
        assert!((pace_6h.budget_pct_per_hr.unwrap() - 0.63).abs() < 1e-6);
        assert!((pace_6h.burn_pct_per_hr - 2.0).abs() < 1e-6);
        assert!((pace_6h.x_budget.unwrap() - (2.0 / 0.63)).abs() < 1e-4);
        assert!((pace_6h.empty_in_hours.unwrap() - 34.0).abs() < 1e-4);
        assert!(pace_6h.empty_before_reset);
        assert_eq!(pace_6h.status, QuotaPaceStatus::Over);
        assert_eq!(pace_6h.sparkline.len(), 12);
        for pt in &pace_6h.sparkline {
            assert!((pt.burn_pct_per_hr - 2.0).abs() < 1e-4);
            assert!((pt.x_budget.unwrap() - (2.0 / 0.63)).abs() < 1e-4);
        }

        // Verify bucket counts for 24h (24) and 7d (28).
        let pace_24h = compute_window_pace(&series, None, QuotaPaceRange::TwentyFourHours, 5.0, NOW).unwrap();
        assert_eq!(pace_24h.sparkline.len(), 24);
        let pace_7d = compute_window_pace(&series, None, QuotaPaceRange::SevenDays, 5.0, NOW).unwrap();
        assert_eq!(pace_7d.sparkline.len(), 28);
    }

    #[test]
    fn pace_math_skips_reset_rollovers_without_negative_burn_or_spikes() {
        let reset_old = Some(NOW - 3 * HOUR_MS);
        let reset_new = Some(NOW + 165 * HOUR_MS);
        // Active burn: 2%/h for 2h before reset (+4%), reset drop 84% -> 0% skipped,
        // then 2%/h for 2h after reset (+4%). Total burn = 8% over 4 active hours = 2.0%/h.
        let series = make_series(
            "claude",
            "local",
            "seven_day",
            "7d",
            vec![
                (NOW - 5 * HOUR_MS, 80.0, reset_old),
                (NOW - 4 * HOUR_MS, 82.0, reset_old),
                (NOW - 3 * HOUR_MS, 84.0, reset_old),
                // Reset rollover (resets_at advanced & used dropped)
                (NOW - 2 * HOUR_MS, 0.0, reset_new),
                (NOW - HOUR_MS, 2.0, reset_new),
                (NOW, 4.0, reset_new),
            ],
        );

        let pace = compute_window_pace(&series, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert!((pace.burn_pct_per_hr - 2.0).abs() < 1e-6);
        assert!(pace.sparkline.iter().all(|p| p.burn_pct_per_hr >= 0.0));
    }

    #[test]
    fn pace_math_excludes_zero_burn_laptop_sleep_gaps_and_does_not_blow_up_on_burn_across_gap() {
        let reset = Some(NOW + 100 * HOUR_MS);

        // Case 1: 1h active (+2%), 3h laptop sleep (+0%), 1h active (+2%).
        // Sleep gap is excluded from active denominator -> burn = 4% / 2h = 2.0%/h exact.
        let sleep_zero = make_series(
            "claude",
            "local",
            "seven_day",
            "7d",
            vec![
                (NOW - 5 * HOUR_MS, 10.0, reset),
                (NOW - 4 * HOUR_MS, 12.0, reset),
                // 3-hour sleep gap (> 20 min, delta = 0.0 <= 0.2)
                (NOW - HOUR_MS, 12.0, reset),
                (NOW, 14.0, reset),
            ],
        );
        let pace_sleep = compute_window_pace(&sleep_zero, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert!((pace_sleep.burn_pct_per_hr - 2.0).abs() < 1e-6);

        // Case 2: 3h gap with real burn (+3%): keeps wall-clock denominator (3h) -> 1.0%/h, no spike!
        let sleep_with_burn = make_series(
            "codex",
            "local",
            "weekly",
            "weekly",
            vec![
                (NOW - 3 * HOUR_MS, 20.0, reset),
                (NOW, 23.0, reset),
            ],
        );
        let pace_burn = compute_window_pace(&sleep_with_burn, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert!((pace_burn.burn_pct_per_hr - 1.0).abs() < 1e-6);

        // Case 3: Pure sleep with zero burn -> 0.0%/h.
        let pure_sleep = make_series(
            "codex",
            "local",
            "weekly",
            "weekly",
            vec![
                (NOW - 4 * HOUR_MS, 20.0, reset),
                (NOW, 20.0, reset),
            ],
        );
        let pace_idle = compute_window_pace(&pure_sleep, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert_eq!(pace_idle.burn_pct_per_hr, 0.0);
        assert_eq!(pace_idle.status, QuotaPaceStatus::OnPace);
    }

    #[test]
    fn pace_math_handles_exhausted_and_zero_budget_edge_cases() {
        let reset = Some(NOW + 20 * HOUR_MS);

        // Exhausted (left == 0)
        let exhausted = make_series(
            "claude",
            "local",
            "seven_day",
            "7d",
            vec![(NOW - HOUR_MS, 98.0, reset), (NOW, 100.0, reset)],
        );
        let p_ex = compute_window_pace(&exhausted, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert_eq!(p_ex.left_pct, 0.0);
        assert_eq!(p_ex.budget_pct_per_hr, Some(0.0));
        assert_eq!(p_ex.x_budget, None);
        assert_eq!(p_ex.status, QuotaPaceStatus::Exhausted);

        // Inside reserve (left == 3% <= reserve 5%) while actively burning -> Over with x_budget = None.
        let into_reserve = make_series(
            "claude",
            "local",
            "seven_day",
            "7d",
            vec![(NOW - HOUR_MS, 95.0, reset), (NOW, 97.0, reset)],
        );
        let p_over = compute_window_pace(&into_reserve, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert_eq!(p_over.budget_pct_per_hr, Some(0.0));
        assert_eq!(p_over.x_budget, None);
        assert_eq!(p_over.status, QuotaPaceStatus::Over);

        // Inside reserve (left == 3% <= reserve 5%) with zero burn -> OnPace with x_budget = Some(0.0).
        let quiet_reserve = make_series(
            "claude",
            "local",
            "seven_day",
            "7d",
            vec![(NOW - 10 * MIN, 97.0, reset), (NOW, 97.0, reset)],
        );
        let p_quiet = compute_window_pace(&quiet_reserve, None, QuotaPaceRange::SixHours, 5.0, NOW).unwrap();
        assert_eq!(p_quiet.budget_pct_per_hr, Some(0.0));
        assert_eq!(p_quiet.x_budget, Some(0.0));
        assert_eq!(p_quiet.status, QuotaPaceStatus::OnPace);
    }

    #[test]
    fn attribution_reconciles_100_percent_with_cost_weighting_token_fallback_and_unassigned_rollup() {
        let reset = Some(NOW + 100 * HOUR_MS);
        let mut history = UsagePaceHistory::default();

        // Claude burns 4% in hour -1 (aligned to UTC hour boundaries for clean verification).
        let hour_end = (NOW / HOUR_MS) * HOUR_MS;
        let h_minus_1_start = hour_end - HOUR_MS;
        let h_minus_2_start = hour_end - 2 * HOUR_MS;

        // Claude: +4% in [h_minus_1_start, hour_end], +2% in [h_minus_2_start, h_minus_1_start]
        history.record_sample("claude", "local", "Personal", "seven_day", "7d", Some(10_080), h_minus_2_start, 10.0, reset);
        history.record_sample("claude", "local", "Personal", "seven_day", "7d", Some(10_080), h_minus_1_start, 12.0, reset);
        history.record_sample("claude", "local", "Personal", "seven_day", "7d", Some(10_080), hour_end, 16.0, reset);

        // Codex: +2% in [h_minus_1_start, hour_end] with unpriced tokens -> token fallback
        history.record_sample("codex", "local", "Work", "weekly", "weekly", Some(10_080), h_minus_1_start, 20.0, reset);
        history.record_sample("codex", "local", "Work", "weekly", "weekly", Some(10_080), hour_end, 22.0, reset);

        // Usage points:
        // - In h-1 for Claude: Section 1 ($3) + Unsectioned project ($1) -> 75% / 25% of 4% = 3% and 1%
        // - In h-2 for Claude: NO local usage points -> 100% of 2% rolls into "Other projects"
        // - In h-1 for Codex: Section 2 (unpriced, 1000 output tokens) -> 100% of 2%
        let usage_points = vec![
            AttributionUsagePoint {
                timestamp_ms: h_minus_1_start + 15 * MIN,
                section_id: Some("sec-1".into()),
                section_index: Some(1),
                section_name: Some("Schema v3".into()),
                project_path: Some("/code/app".into()),
                agent: "claude".into(),
                account_id: "local".into(),
                model: Some("claude-sonnet-4-6".into()),
                effort: Some("medium".into()),
                input_tokens: 1000,
                output_tokens: 500,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: Some(3.0),
            },
            AttributionUsagePoint {
                timestamp_ms: h_minus_1_start + 30 * MIN,
                section_id: None,
                section_index: None,
                section_name: None,
                project_path: Some("/code/terminalx-app".into()),
                agent: "claude".into(),
                account_id: "local".into(),
                model: Some("claude-opus-4-6".into()),
                effort: Some("high".into()),
                input_tokens: 500,
                output_tokens: 200,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: Some(1.0),
            },
            AttributionUsagePoint {
                timestamp_ms: h_minus_1_start + 20 * MIN,
                section_id: Some("sec-2".into()),
                section_index: Some(2),
                section_name: Some("Evals".into()),
                project_path: Some("/code/evals".into()),
                agent: "codex".into(),
                account_id: "local".into(),
                model: Some("gpt-5.3-spark".into()),
                effort: Some("high".into()),
                input_tokens: 0,
                output_tokens: 1000,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: None, // unpriced -> token-weight fallback
            },
        ];

        let snapshot = build_snapshot(
            &history,
            &[],
            &usage_points,
            QuotaPaceRange::SixHours,
            5.0,
            hour_end,
        );

        assert_eq!(snapshot.attribution.len(), 4);
        let pct_sum: f64 = snapshot.attribution.iter().map(|r| r.pct_of_burn).sum();
        assert!((pct_sum - 100.0).abs() < 1e-6);

        let burn_sum: f64 = snapshot.attribution.iter().map(|r| r.range_burn_pct).sum();
        assert!((burn_sum - 8.0).abs() < 1e-6);

        for row in &snapshot.attribution {
            assert_eq!(row.hourly_bars.len(), 6);
        }

        let sec1 = snapshot.attribution.iter().find(|r| r.section_id.as_deref() == Some("sec-1")).unwrap();
        assert!((sec1.range_burn_pct - 3.0).abs() < 1e-6);
        assert_eq!(sec1.model_effort, "Sonnet · M");

        let unsectioned = snapshot.attribution.iter().find(|r| r.label == "Other threads in terminalx-app").unwrap();
        assert!((unsectioned.range_burn_pct - 1.0).abs() < 1e-6);
        assert!(unsectioned.is_unassigned);

        let other = snapshot.attribution.iter().find(|r| r.label == "Other projects").unwrap();
        assert!((other.range_burn_pct - 2.0).abs() < 1e-6);
        assert!(other.is_unassigned);

        let sec2 = snapshot.attribution.iter().find(|r| r.section_id.as_deref() == Some("sec-2")).unwrap();
        assert!((sec2.range_burn_pct - 2.0).abs() < 1e-6);
        assert_eq!(sec2.estimated_cost_usd, None);
    }

    #[test]
    fn local_sections_and_index_feed_attribution_collection_without_charging_cumulative_tab_usage() {
        let _home = crate::store::temp_home();
        let ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(NOW - 10 * MIN)
            .unwrap()
            .to_rfc3339();
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "sess-alpha",
            "projectPath": "/work/repo-a",
            "cwd": "/work/repo-a",
            "title": "Alpha",
            "created": ts,
            "modified": ts,
            "archived": false,
            "tabs": [{
                "id": "tab-1",
                "harness": "claude",
                "model": "claude-sonnet-4-6",
                "effort": "high",
                "created": ts,
                "modified": ts,
                "usage": {
                    "updated": ts,
                    "models": [{
                        "model": "claude-sonnet-4-6",
                        "inputTokens": 120000,
                        "outputTokens": 40000,
                        "cacheReadTokens": 0,
                        "cacheWriteTokens": 0,
                        "costUsd": 42.0
                    }]
                }
            }]
        }))
        .unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let sections = local_sections::edit(local_sections::SectionEdit::Create {
            name: "Translation waves".into(),
            emoji: None,
            session_ids: vec!["sess-alpha".into()],
        })
        .unwrap()
        .sections;

        // Without verified timestamped transcript requests, cumulative lifetime TabUsage is NOT charged to the last hour.
        let fallback_points = collect_local_attribution_points(NOW - HOUR_MS);
        assert!(fallback_points.is_empty());

        // Verified timestamped transcript requests map cleanly onto section + project metadata.
        let points = collect_attribution_points_from(&[entry], &sections, NOW - HOUR_MS, |_, _, _| {
            vec![session_usage::TimedTabRequest {
                timestamp_ms: NOW - 15 * MIN,
                harness: "claude".into(),
                model: Some("claude-sonnet-4-6".into()),
                input_tokens: 1200,
                output_tokens: 400,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: Some(0.42),
            }]
        });
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].section_name.as_deref(), Some("Translation waves"));
        assert_eq!(points[0].section_index, Some(1));
        assert_eq!(points[0].agent, "claude");
        assert_eq!(points[0].cost_usd, Some(0.42));
    }

    #[test]
    fn expired_or_removed_accounts_do_not_remain_exhausted_in_live_snapshot() {
        let mut history = UsagePaceHistory::default();
        // Removed account at 100% used, plus an already-reset window whose resets_at is in the past.
        history.record_sample("claude", "removed-acct", "Old", "seven_day", "7d", Some(10080), NOW - 2 * HOUR_MS, 100.0, Some(NOW + 24 * HOUR_MS));
        history.record_sample("codex", "local", "Local", "seven_day", "7d", Some(10080), NOW - 2 * HOUR_MS, 100.0, Some(NOW - 5 * MIN));

        let active_window = LiveWindowObservation {
            agent: "claude".into(),
            account_id: "active-acct".into(),
            account_label: "Active".into(),
            window: UsageWindow {
                agent: "claude".into(),
                key: "seven_day".into(),
                label: "7d".into(),
                used_percent: 25.0,
                resets_at: Some(NOW + 48 * HOUR_MS),
                window_minutes: Some(10080),
                updated_at: NOW,
                stale: false,
                source: "oauth".into(),
                endpoint_running: true,
            },
        };
        let stale_window = LiveWindowObservation {
            agent: "codex".into(),
            account_id: "stale-acct".into(),
            account_label: "Stale".into(),
            window: UsageWindow {
                agent: "codex".into(),
                key: "seven_day".into(),
                label: "7d".into(),
                used_percent: 100.0,
                resets_at: Some(NOW + 12 * HOUR_MS),
                window_minutes: Some(10080),
                updated_at: NOW - 30 * MIN,
                stale: true,
                source: "oauth".into(),
                endpoint_running: false,
            },
        };

        let snap = build_snapshot(&history, &[active_window, stale_window], &[], QuotaPaceRange::SixHours, 5.0, NOW);
        assert_eq!(snap.windows.len(), 1);
        assert_eq!(snap.windows[0].account_id, "active-acct");
        assert_eq!(snap.over_budget_count, 0);
    }

    #[test]
    fn rolling_one_hour_attribution_captures_full_trailing_hour_at_five_past_the_hour() {
        // 12:05 UTC: a sample span from 11:15 to 12:05 is inside the trailing 60 minutes [11:05, 12:05].
        let now_1205 = (NOW / HOUR_MS) * HOUR_MS + 5 * MIN;
        let mut history = UsagePaceHistory::default();
        history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10080), now_1205 - 50 * MIN, 10.0, Some(now_1205 + 48 * HOUR_MS));
        history.record_sample("claude", "local", "Local", "seven_day", "7d", Some(10080), now_1205, 16.0, Some(now_1205 + 48 * HOUR_MS));

        let points = vec![AttributionUsagePoint {
            timestamp_ms: now_1205 - 20 * MIN, // 11:45 — previous calendar hour, but inside rolling last hour!
            section_id: Some("sec-1".into()),
            section_index: Some(1),
            section_name: Some("Schema v3".into()),
            project_path: Some("/repo".into()),
            agent: "claude".into(),
            account_id: "local".into(),
            model: Some("claude-sonnet-4-6".into()),
            effort: Some("high".into()),
            input_tokens: 1000,
            output_tokens: 500,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            cost_usd: Some(0.5),
        }];
        let snap = build_snapshot(&history, &[], &points, QuotaPaceRange::SixHours, 5.0, now_1205);
        let row = snap.attribution.iter().find(|r| r.section_id.as_deref() == Some("sec-1")).unwrap();
        // Entire 6.0% burn in [11:15, 12:05] belongs to the trailing 60-min bucket (hourly_bars[5]).
        assert!((row.last_hour_pct_per_hr - 6.0).abs() < 1e-6);
        assert!((row.six_hour_avg_pct_per_hr - 1.0).abs() < 1e-6);
    }

    #[test]
    fn attribution_prefilter_keeps_active_recent_and_unparseable_tabs_while_skipping_ancient_archived_sessions() {
        let since_ms = NOW - 6 * HOUR_MS;
        let recent_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(NOW - 30 * MIN)
            .unwrap()
            .to_rfc3339();
        let within_slack_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(since_ms - 12 * HOUR_MS)
            .unwrap()
            .to_rfc3339();
        let ancient_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(since_ms - 48 * HOUR_MS)
            .unwrap()
            .to_rfc3339();

        let make_session = |id: &str, sess_mod: &str, tab_id: &str, tab_mod: &str, status: &str, archived: bool| -> SessionEntry {
            serde_json::from_value(json!({
                "id": id,
                "projectPath": "/work/repo",
                "cwd": "/work/repo",
                "title": id,
                "created": ancient_ts,
                "modified": sess_mod,
                "archived": archived,
                "tabs": [{
                    "id": tab_id,
                    "harness": "claude",
                    "model": "claude-sonnet-4-6",
                    "status": status,
                    "created": ancient_ts,
                    "modified": tab_mod
                }]
            }))
            .unwrap()
        };

        let sessions = vec![
            // Ancient archived idle session -> skipped before touching disk.
            make_session("s-ancient-idle", &ancient_ts, "t-ancient-idle", &ancient_ts, "idle", true),
            // Ancient completed session -> skipped before touching disk.
            make_session("s-ancient-done", &ancient_ts, "t-ancient-done", &ancient_ts, "completed", true),
            // Ancient modified timestamp, but tab is actively in_progress -> MUST NOT be skipped.
            make_session("s-active-running", &ancient_ts, "t-running", &ancient_ts, "in_progress", false),
            // Ancient modified timestamp, but tab is waiting -> MUST NOT be skipped.
            make_session("s-active-waiting", &ancient_ts, "t-waiting", &ancient_ts, "waiting", false),
            // Recent idle tab -> included.
            make_session("s-recent", &recent_ts, "t-recent", &recent_ts, "idle", false),
            // Within 24h clock/flush slack -> included.
            make_session("s-slack", &within_slack_ts, "t-slack", &within_slack_ts, "idle", true),
            // Unparseable timestamp -> conservatively included.
            make_session("s-unparseable", "not-a-timestamp", "t-unparseable", "", "idle", true),
        ];

        let mut inspected = Vec::new();
        let _ = collect_attribution_points_from(&sessions, &[], since_ms, |_, tab, _| {
            inspected.push(tab.id.clone());
            Vec::new()
        });

        assert_eq!(
            inspected,
            vec!["t-running", "t-waiting", "t-recent", "t-slack", "t-unparseable"]
        );
    }

    #[test]
    #[ignore]
    fn bench_quota_pace_attribution_end_to_end() {
        fn run_case(
            label: &str,
            num_sessions: usize,
            days_history: usize,
            recent_sessions: usize,
            user_root_pct: usize,
            lines_per_recent: usize,
        ) {
            let _home = crate::store::temp_home();
            let root = crate::store::root().unwrap();
            let managed_codex = root.join("codex");
            let user_codex = root.join("test-user-home").join(".codex");
            let claude_proj_root = crate::agent_data::claude_projects_root().unwrap();
            let cwd = "/bench/workspace";
            let claude_dir = claude_proj_root.join(crate::harness::claude::transcript::encoded_cwd(cwd));
            std::fs::create_dir_all(&claude_dir).unwrap();

            // Point CODEX_HOME to the isolated temp dir so we never touch the user's real ~/.codex.
            let prev_codex_home = std::env::var_os("CODEX_HOME");
            std::env::set_var("CODEX_HOME", &user_codex);

            let mut managed_days = Vec::with_capacity(days_history);
            let mut user_days = Vec::with_capacity(days_history);
            for d in 0..days_history {
                let year = 2026 - (d / 336);
                let month = (d / 28) % 12 + 1;
                let day = (d % 28) + 1;
                let rel = format!("sessions/{year:04}/{month:02}/{day:02}");
                let md = managed_codex.join(&rel);
                let ud = user_codex.join(&rel);
                std::fs::create_dir_all(&md).unwrap();
                std::fs::create_dir_all(&ud).unwrap();
                managed_days.push(md);
                user_days.push(ud);
            }

            let now_ms = now_ms();
            let since_ms = now_ms - 6 * HOUR_MS;
            let recent_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now_ms - 5 * MIN)
                .unwrap()
                .to_rfc3339();
            let old_ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now_ms - 60 * 24 * HOUR_MS)
                .unwrap()
                .to_rfc3339();

            let mut claude_recent_body = String::new();
            let mut codex_recent_body = String::from("{\"type\":\"session_meta\",\"payload\":{\"id\":\"bench\",\"cwd\":\"/bench/workspace\"}}\n{\"type\":\"turn_context\",\"payload\":{\"cwd\":\"/bench/workspace\",\"model\":\"gpt-5.3-codex\"}}\n");
            let mut cum_in = 0u64;
            let mut cum_out = 0u64;
            for l in 0..lines_per_recent {
                let ts = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(
                    now_ms - ((lines_per_recent - l) as i64) * 30_000,
                )
                .unwrap()
                .to_rfc3339();
                claude_recent_body.push_str(&format!(
                    "{{\"type\":\"assistant\",\"uuid\":\"u-{l:04}\",\"requestId\":\"r-{l:04}\",\"sessionId\":\"s\",\"timestamp\":\"{ts}\",\"message\":{{\"id\":\"m-{l:04}\",\"model\":\"claude-sonnet-4-6\",\"usage\":{{\"input_tokens\":1000,\"output_tokens\":250,\"cache_read_input_tokens\":5000,\"cache_creation_input_tokens\":100}}}}}}\n"
                ));
                cum_in += 1000;
                cum_out += 250;
                codex_recent_body.push_str(&format!(
                    "{{\"type\":\"event_msg\",\"timestamp\":\"{ts}\",\"payload\":{{\"type\":\"token_count\",\"info\":{{\"total_token_usage\":{{\"input_tokens\":{cum_in},\"cached_input_tokens\":0,\"output_tokens\":{cum_out},\"reasoning_output_tokens\":0,\"total_tokens\":{}}},\"last_token_usage\":{{\"input_tokens\":1000,\"cached_input_tokens\":0,\"output_tokens\":250,\"reasoning_output_tokens\":0,\"total_tokens\":1250}}}}}}}}\n",
                    cum_in + cum_out
                ));
            }
            let old_claude_body = format!(
                "{{\"type\":\"assistant\",\"uuid\":\"u-old\",\"requestId\":\"r-old\",\"sessionId\":\"s\",\"timestamp\":\"{old_ts}\",\"message\":{{\"id\":\"m-old\",\"model\":\"claude-sonnet-4-6\",\"usage\":{{\"input_tokens\":500,\"output_tokens\":100}}}}}}\n"
            );
            let old_codex_body = "{\"type\":\"session_meta\",\"payload\":{\"id\":\"old\"}}\n";

            let mut entries = Vec::with_capacity(num_sessions);
            for i in 0..num_sessions {
                let sid = format!("bench-sess-{i:05}");
                let sdir = root.join("sessions").join(&sid);
                std::fs::create_dir_all(&sdir).unwrap();
                std::fs::write(
                    sdir.join("message-activity.json"),
                    b"{\"lastMessageAt\":\"2026-10-01T00:00:00Z\",\"tabs\":{}}",
                )
                .unwrap();

                let is_codex = i % 2 == 0;
                let recent = i < recent_sessions;
                let pid = format!("019a0000-0000-7000-8000-{i:012}");
                let ts = if recent { &recent_ts } else { &old_ts };
                if is_codex {
                    let day_idx = if recent { 0 } else { (i / 2) % days_history };
                    let in_user = (i / 2) % 100 < user_root_pct;
                    let dir = if in_user { &user_days[day_idx] } else { &managed_days[day_idx] };
                    let fpath = dir.join(format!("rollout-2026-12-30T10-00-00-{pid}.jsonl"));
                    std::fs::write(&fpath, if recent { codex_recent_body.as_bytes() } else { old_codex_body.as_bytes() }).unwrap();
                } else {
                    let fpath = claude_dir.join(format!("{pid}.jsonl"));
                    std::fs::write(&fpath, if recent { claude_recent_body.as_bytes() } else { old_claude_body.as_bytes() }).unwrap();
                }

                let entry: SessionEntry = serde_json::from_value(json!({
                    "id": sid,
                    "projectPath": cwd,
                    "cwd": cwd,
                    "title": format!("Session {i}"),
                    "created": ts,
                    "modified": ts,
                    "archived": !recent,
                    "tabs": [{
                        "id": format!("tab-{i:05}"),
                        "harness": if is_codex { "codex" } else { "claude" },
                        "providerSessionId": pid,
                        "model": if is_codex { "gpt-5.3-codex" } else { "claude-sonnet-4-6" },
                        "status": "idle",
                        "created": ts,
                        "modified": ts
                    }]
                }))
                .unwrap();
                entries.push(entry);
            }
            index::save(&entries).unwrap();

            // Wait >25ms so directory & file stamps settle just like steady-state disk state.
            std::thread::sleep(std::time::Duration::from_millis(30));

            let t_cold = std::time::Instant::now();
            let pts_cold = collect_local_attribution_points(since_ms);
            let cold_ms = t_cold.elapsed().as_secs_f64() * 1000.0;

            let t_warm = std::time::Instant::now();
            let pts_warm = collect_local_attribution_points(since_ms);
            let warm_ms = t_warm.elapsed().as_secs_f64() * 1000.0;

            let t_burst = std::time::Instant::now();
            for _ in 0..6 {
                let _ = collect_local_attribution_points(since_ms);
            }
            let burst_6x_ms = t_burst.elapsed().as_secs_f64() * 1000.0;

            assert_eq!(pts_cold.len(), pts_warm.len());
            eprintln!(
                "[BENCH {label}] sessions={num_sessions} days={days_history} recent={recent_sessions} user_root={user_root_pct}% lines={lines_per_recent} | points={} | cold={cold_ms:.2}ms | warm_1x={warm_ms:.2}ms | burst_6x={burst_6x_ms:.2}ms",
                pts_warm.len()
            );

            match prev_codex_home {
                Some(v) => std::env::set_var("CODEX_HOME", v),
                None => std::env::remove_var("CODEX_HOME"),
            }
        }

        run_case("NORMAL_60", 60, 30, 10, 20, 50);
        run_case("BAD_3000", 3000, 180, 50, 20, 200);
    }
}
