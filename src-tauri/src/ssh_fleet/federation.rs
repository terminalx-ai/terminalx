//! Multi-route failover, host resource placement, and cross-machine thread handoff.
//!
//! Adapted from MIT-licensed route ranking, load-balancing, and handoff patterns
//! (t3code `routes.ts`, `load-balancing.ts`, `ThreadHandoff`), rewritten in pure Rust
//! and integrated with TerminalX's `cloud_resources` schema.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, Ipv4Addr};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::task::JoinSet;
use url::Url;

/// Maximum age (ms) of a resource telemetry sample eligible for load-balanced placement.
pub const MAX_RESOURCE_SAMPLE_AGE_MS: u64 = 15_000;
/// Maximum allowed clock skew (ms) into the future for a resource telemetry sample.
pub const MAX_RESOURCE_CLOCK_SKEW_MS: u64 = 5_000;
/// Hard CPU utilization cutoff (`>= 0.95` excludes host from placement).
pub const MAX_PLACEMENT_CPU_USAGE: f64 = 0.95;
/// Hard available memory ratio cutoff (`<= 0.05` excludes host from placement).
pub const MIN_PLACEMENT_MEM_AVAIL_RATIO: f64 = 0.05;
/// Maximum UTF-8 git diff patch size embedded in a cross-machine handoff envelope (4 MiB).
pub const MAX_HANDOFF_PATCH_BYTES: usize = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 1. Ranked Multi-Route Failover
// ---------------------------------------------------------------------------

/// Transport route tier ordered from lowest-overhead/most-direct to relay fallback.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RouteKind {
    Local,
    Direct,
    Lan,
    Tailscale,
    SshTunnel,
    Relay,
}

impl RouteKind {
    /// Numeric priority tier (lower is preferred).
    pub fn rank(self) -> u8 {
        match self {
            Self::Local => 0,
            Self::Direct => 1,
            Self::Lan => 2,
            Self::Tailscale => 3,
            Self::SshTunnel => 4,
            Self::Relay => 5,
        }
    }
}

/// Candidate connection route for reaching a machine/environment in the fleet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineRouteCandidate {
    pub route_id: String,
    pub kind: RouteKind,
    /// Endpoint URL or `host:port` (e.g. `http://127.0.0.1:6768`, `https://box.ts.net:6768`, `ssh://gpu-1`).
    pub endpoint: String,
    /// Whether this route was dynamically learned from a peer advertisement.
    #[serde(default)]
    pub learned: bool,
    /// Whether this route would send a bearer/pairing secret in cleartext HTTP outside loopback/tailscale.
    #[serde(default)]
    pub allows_cleartext_token: bool,
    /// Optional pre-measured latency (used when callers already probed or in deterministic tests).
    pub observed_latency_ms: Option<u64>,
    /// Optional pre-measured health signal.
    pub observed_healthy: Option<bool>,
}

/// Probe & ranking result for a single route candidate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankedMachineRoute {
    pub route_id: String,
    pub kind: RouteKind,
    pub endpoint: String,
    pub healthy: bool,
    pub latency_ms: Option<u64>,
    /// Composite score (higher is better; unhealthy/disallowed routes score `0.0`).
    pub score: f64,
    pub reason: String,
}

/// Classify a hostname or endpoint into a [`RouteKind`].
pub fn classify_endpoint_route_kind(endpoint: &str, tailscale_hint: bool) -> RouteKind {
    let trimmed = endpoint.trim();
    if trimmed.starts_with("ssh://") {
        return RouteKind::SshTunnel;
    }
    if trimmed.starts_with("relay://") || trimmed.contains(".relay.") {
        return RouteKind::Relay;
    }

    let host = Url::parse(trimmed)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| {
            trimmed
                .split(':')
                .next()
                .unwrap_or(trimmed)
                .to_string()
        });
    let host_lower = host.trim_matches(['[', ']']).to_ascii_lowercase();

    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower == "127.0.0.1"
        || host_lower == "::1"
    {
        return RouteKind::Local;
    }
    if tailscale_hint || host_lower.ends_with(".ts.net") {
        return RouteKind::Tailscale;
    }
    if host_lower.ends_with(".local") || host_lower.ends_with(".local.") {
        return RouteKind::Lan;
    }
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => classify_ipv4(v4),
            IpAddr::V6(v6) => {
                if v6.is_loopback() {
                    RouteKind::Local
                } else if let Some(v4) = v6.to_ipv4_mapped() {
                    classify_ipv4(v4)
                } else if v6.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0] {
                    // Tailscale IPv6 ULA prefix fd7a:115c:a1e0::/48
                    RouteKind::Tailscale
                } else if (v6.segments()[0] & 0xfe00) == 0xfc00
                    || (v6.segments()[0] & 0xffc0) == 0xfe80
                {
                    // fc00::/7 Unique Local Address or fe80::/10 link-local
                    RouteKind::Lan
                } else {
                    RouteKind::Direct
                }
            }
        };
    }

    RouteKind::Direct
}

fn classify_ipv4(ip: Ipv4Addr) -> RouteKind {
    let [a, b, ..] = ip.octets();
    if ip.is_loopback() {
        return RouteKind::Local;
    }
    // Tailscale CGNAT range 100.64.0.0/10
    if a == 100 && (64..=127).contains(&b) {
        return RouteKind::Tailscale;
    }
    if ip.is_private() || ip.is_link_local() {
        return RouteKind::Lan;
    }
    RouteKind::Direct
}

/// Returns `true` if a learned plain-HTTP route would leak credentials in cleartext
/// (plain HTTP is allowed only on loopback/local or Tailscale WireGuard transport
/// unless explicitly opted in).
pub fn route_violates_cleartext_policy(route: &MachineRouteCandidate) -> bool {
    if !route.learned || route.allows_cleartext_token {
        return false;
    }
    let is_plain_http = route
        .endpoint
        .trim()
        .to_ascii_lowercase()
        .starts_with("http://");
    is_plain_http && !matches!(route.kind, RouteKind::Local | RouteKind::Tailscale)
}

/// Deterministically score and rank routes from best to worst.
pub fn rank_routes(candidates: &[MachineRouteCandidate]) -> Vec<RankedMachineRoute> {
    let mut ranked: Vec<RankedMachineRoute> = candidates
        .iter()
        .map(|candidate| {
            if route_violates_cleartext_policy(candidate) {
                return RankedMachineRoute {
                    route_id: candidate.route_id.clone(),
                    kind: candidate.kind,
                    endpoint: candidate.endpoint.clone(),
                    healthy: false,
                    latency_ms: candidate.observed_latency_ms,
                    score: 0.0,
                    reason: "rejected: learned plain-HTTP route outside local/tailscale".into(),
                };
            }

            let healthy = candidate.observed_healthy.unwrap_or(true);
            if !healthy {
                return RankedMachineRoute {
                    route_id: candidate.route_id.clone(),
                    kind: candidate.kind,
                    endpoint: candidate.endpoint.clone(),
                    healthy: false,
                    latency_ms: candidate.observed_latency_ms,
                    score: 0.0,
                    reason: "unhealthy".into(),
                };
            }

            // Tier base score dominates so Local > Direct > Lan > Tailscale > SshTunnel > Relay,
            // while lower latency breaks ties and penalizes sluggish routes within a tier.
            let tier_base = f64::from(6 - candidate.kind.rank()) * 1000.0;
            let latency_ms = candidate.observed_latency_ms.unwrap_or(50);
            let latency_penalty = (latency_ms as f64).min(900.0);
            let score = (tier_base - latency_penalty).max(1.0);

            RankedMachineRoute {
                route_id: candidate.route_id.clone(),
                kind: candidate.kind,
                endpoint: candidate.endpoint.clone(),
                healthy: true,
                latency_ms: candidate.observed_latency_ms,
                score,
                reason: format!("tier={} latency={}ms", candidate.kind.rank(), latency_ms),
            }
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.healthy
            .cmp(&a.healthy)
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| a.kind.rank().cmp(&b.kind.rank()))
            .then_with(|| a.route_id.cmp(&b.route_id))
    });
    ranked
}

fn extract_tcp_probe_target(endpoint: &str) -> Option<(String, u16)> {
    if let Ok(url) = Url::parse(endpoint) {
        let host = url.host_str()?.to_string();
        let port = url.port_or_known_default().unwrap_or(6768);
        return Some((host, port));
    }
    let (host, port_str) = endpoint.rsplit_once(':')?;
    let port = port_str.parse::<u16>().ok()?;
    Some((host.trim_matches(['[', ']']).to_string(), port))
}

/// Probe all route candidates in parallel over TCP (when not pre-measured) and return
/// the ranked list sorted by health, route-kind priority, and measured latency.
pub async fn probe_and_rank_routes(
    candidates: Vec<MachineRouteCandidate>,
    probe_timeout_ms: u64,
    run_network_probes: bool,
) -> Vec<RankedMachineRoute> {
    if !run_network_probes {
        return rank_routes(&candidates);
    }

    let timeout = Duration::from_millis(probe_timeout_ms.clamp(100, 10_000));
    let mut set = JoinSet::new();

    for (idx, candidate) in candidates.into_iter().enumerate() {
        set.spawn(async move {
            if candidate.observed_healthy.is_some() && candidate.observed_latency_ms.is_some() {
                return (idx, candidate);
            }
            if route_violates_cleartext_policy(&candidate) {
                return (idx, candidate);
            }
            let Some((host, port)) = extract_tcp_probe_target(&candidate.endpoint) else {
                let mut updated = candidate;
                updated.observed_healthy = Some(false);
                return (idx, updated);
            };

            let start = Instant::now();
            let probe = tokio::time::timeout(timeout, TcpStream::connect((host.as_str(), port))).await;
            let mut updated = candidate;
            match probe {
                Ok(Ok(_stream)) => {
                    updated.observed_healthy = Some(true);
                    updated.observed_latency_ms = Some(start.elapsed().as_millis() as u64);
                }
                _ => {
                    updated.observed_healthy = Some(false);
                    updated.observed_latency_ms = Some(start.elapsed().as_millis() as u64);
                }
            }
            (idx, updated)
        });
    }

    let mut probed = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(item) = res {
            probed.push(item);
        }
    }
    probed.sort_by_key(|(idx, _)| *idx);
    let ordered: Vec<MachineRouteCandidate> = probed.into_iter().map(|(_, c)| c).collect();
    rank_routes(&ordered)
}

// ---------------------------------------------------------------------------
// 1b. Production Multi-Route Failover State Machine (Backoff, Flap & Promotion)
// ---------------------------------------------------------------------------

/// Timing and anti-flap thresholds for [`RouteFailoverTracker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailoverConfig {
    /// Initial per-route backoff after the first failure (ms).
    pub base_backoff_ms: u64,
    /// Upper bound on exponential per-route backoff (ms).
    pub max_backoff_ms: u64,
    /// If an active route fails within this window of becoming active, count it as a flap (ms).
    pub flap_window_ms: u64,
    /// Minimum stable uptime on a route before clearing its flap counter (ms).
    pub stable_hold_ms: u64,
    /// Base cooldown before promoting back to a route after a failure (ms).
    pub promotion_cooldown_ms: u64,
    /// Upper bound on exponential promotion cooldown after repeated flaps (ms).
    pub max_promotion_cooldown_ms: u64,
    /// Minimum interval between consecutive route promotions to prevent rapid oscillation (ms).
    pub min_promotion_interval_ms: u64,
}

impl Default for FailoverConfig {
    fn default() -> Self {
        Self {
            base_backoff_ms: 5_000,
            max_backoff_ms: 120_000,
            flap_window_ms: 15_000,
            stable_hold_ms: 30_000,
            promotion_cooldown_ms: 30_000,
            max_promotion_cooldown_ms: 300_000,
            min_promotion_interval_ms: 15_000,
        }
    }
}

/// Per-route health, backoff, and flap history tracked by [`RouteFailoverTracker`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteHealthRecord {
    pub consecutive_failures: u32,
    pub flap_count: u32,
    pub last_failure_ms: Option<u64>,
    pub backoff_until_ms: Option<u64>,
    pub promote_cooldown_until_ms: Option<u64>,
    pub last_success_ms: Option<u64>,
    pub last_latency_ms: Option<u64>,
    pub last_error: Option<String>,
}

impl RouteHealthRecord {
    pub fn is_in_backoff(&self, now_ms: u64) -> bool {
        self.backoff_until_ms.is_some_and(|until| now_ms < until)
    }

    pub fn is_in_promotion_cooldown(&self, now_ms: u64) -> bool {
        self.promote_cooldown_until_ms
            .is_some_and(|until| now_ms < until)
    }
}

/// Outcome of planning a dial round against [`RouteFailoverTracker`].
#[derive(Debug, Clone, PartialEq)]
pub enum DialPlan {
    /// One or more routes are healthy (not in backoff) and ready to dial in ranked order.
    Ready(Vec<RankedMachineRoute>),
    /// Every eligible route is currently in backoff; sleep until `wait_ms` before retrying.
    BackoffWait {
        wait_ms: u64,
        trying: Vec<RouteKind>,
    },
    /// No eligible routes exist for this machine.
    Empty,
}
/// Snapshot of active multi-route failover status surfaced in machine connection views.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteFailoverStatus {
    pub active_kind: RouteKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_kind: Option<RouteKind>,
    pub failed_over: bool,
    pub failover_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_kind: Option<RouteKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub backed_off_routes: usize,
}

/// Stateful per-machine multi-route failover controller backed by [`rank_routes`].
///
/// Tracks per-route exponential backoff, active-route flap counts, promotion cooldowns,
/// and observed latencies so production machine supervisors can fail over immediately
/// on error/timeout and promote back safely when higher-priority routes recover.
#[derive(Debug, Clone, Default)]
pub struct RouteFailoverTracker {
    config: FailoverConfig,
    routes: HashMap<String, RouteHealthRecord>,
    active_route_id: Option<String>,
    active_route_kind: Option<RouteKind>,
    active_since_ms: Option<u64>,
    failover_count: u32,
    last_failover_from: Option<RouteKind>,
    last_failover_reason: Option<String>,
    last_promotion_ms: Option<u64>,
}

impl RouteFailoverTracker {
    pub fn new(config: FailoverConfig) -> Self {
        Self {
            config,
            ..Self::default()
        }
    }

    pub fn config(&self) -> FailoverConfig {
        self.config
    }

    pub fn health(&self, route_id: &str) -> Option<&RouteHealthRecord> {
        self.routes.get(route_id)
    }

    pub fn active_route_id(&self) -> Option<&str> {
        self.active_route_id.as_deref()
    }

    pub fn active_route_kind(&self) -> Option<RouteKind> {
        self.active_route_kind
    }

    pub fn failover_count(&self) -> u32 {
        self.failover_count
    }

    /// Record a dial failure, disconnect, or heartbeat timeout on `route_id`.
    ///
    /// Computes exponential per-route backoff and applies flap-aware promotion cooldowns
    /// when a route drops shortly after becoming active.
    pub fn record_failure(
        &mut self,
        route_id: &str,
        kind: RouteKind,
        reason: impl Into<String>,
        now_ms: u64,
    ) {
        let reason = reason.into();
        let was_active = self.active_route_id.as_deref() == Some(route_id);
        let held_stable = was_active
            && self
                .active_since_ms
                .is_some_and(|since| now_ms.saturating_sub(since) >= self.config.stable_hold_ms);
        let flapped = was_active
            && self
                .active_since_ms
                .is_some_and(|since| now_ms.saturating_sub(since) < self.config.flap_window_ms);

        let entry = self.routes.entry(route_id.to_string()).or_default();
        if held_stable {
            entry.consecutive_failures = 0;
        }
        entry.consecutive_failures = entry.consecutive_failures.saturating_add(1);
        entry.last_failure_ms = Some(now_ms);
        entry.last_error = Some(reason.clone());

        let backoff_ms = if was_active && entry.consecutive_failures == 1 {
            // First drop on a previously working link backs off briefly so any healthy sibling
            // route fails over immediately, while subsequent unstable drops escalate exponentially.
            self.config.base_backoff_ms.min(1_000)
        } else {
            let shift = entry.consecutive_failures.saturating_sub(1).min(6);
            self.config
                .base_backoff_ms
                .saturating_mul(1u64 << shift)
                .min(self.config.max_backoff_ms)
        };
        entry.backoff_until_ms = Some(now_ms.saturating_add(backoff_ms));

        if flapped {
            entry.flap_count = entry.flap_count.saturating_add(1);
        }
        let flap_shift = entry.flap_count.min(4);
        let cooldown_ms = self
            .config
            .promotion_cooldown_ms
            .saturating_mul(1u64 << flap_shift)
            .min(self.config.max_promotion_cooldown_ms);
        let next_cooldown = now_ms.saturating_add(cooldown_ms);
        entry.promote_cooldown_until_ms = Some(
            entry
                .promote_cooldown_until_ms
                .map_or(next_cooldown, |existing| existing.max(next_cooldown)),
        );

        let record_failover_origin = was_active
            || self
                .last_failover_from
                .is_none_or(|prev| kind.rank() <= prev.rank());
        if record_failover_origin {
            self.last_failover_from = Some(kind);
            self.last_failover_reason = Some(reason);
        }

        if was_active {
            self.active_route_id = None;
            self.active_route_kind = None;
            self.active_since_ms = None;
        }
    }

    /// Record that `route_id` established a live connection (either initial connect,
    /// failover, or higher-priority route promotion).
    ///
    /// Dials refused while the machine was away are forgotten: it answers now. Links
    /// that dropped soon after connecting are not: `consecutive_failures` keeps as
    /// many as `flap_count` names, and both are retained until
    /// the connection stays alive past [`FailoverConfig::stable_hold_ms`] (via
    /// [`Self::mark_stable_if_held`] or [`Self::record_heartbeat_ok`]) so flapping
    /// endpoints still escalate backoff instead of hot-looping.
    pub fn record_success(
        &mut self,
        route_id: &str,
        kind: RouteKind,
        latency_ms: Option<u64>,
        is_promotion: bool,
        now_ms: u64,
    ) {
        let switched_from_prior = self
            .active_route_id
            .as_deref()
            .is_some_and(|prev| prev != route_id);
        let failed_over_from_higher = self
            .last_failover_from
            .is_some_and(|from| kind.rank() > from.rank());

        if !is_promotion && (switched_from_prior || failed_over_from_higher) {
            self.failover_count = self.failover_count.saturating_add(1);
        }

        let entry = self.routes.entry(route_id.to_string()).or_default();
        if self.config.stable_hold_ms == 0 {
            entry.consecutive_failures = 0;
            entry.flap_count = 0;
            entry.promote_cooldown_until_ms = None;
        }
        entry.consecutive_failures = entry.consecutive_failures.min(entry.flap_count);
        entry.backoff_until_ms = None;
        entry.last_success_ms = Some(now_ms);
        if latency_ms.is_some() {
            entry.last_latency_ms = latency_ms;
        }
        entry.last_error = None;

        if is_promotion {
            self.last_promotion_ms = Some(now_ms);
        }
        if self
            .last_failover_from
            .is_some_and(|from| kind.rank() <= from.rank())
        {
            self.last_failover_from = None;
            self.last_failover_reason = None;
        }

        self.active_route_id = Some(route_id.to_string());
        self.active_route_kind = Some(kind);
        self.active_since_ms = Some(now_ms);
    }

    /// Reset backoff failure and flap counters for `route_id` once it has remained
    /// actively connected for at least [`FailoverConfig::stable_hold_ms`].
    /// Returns `true` if the active route reached stability.
    pub fn mark_stable_if_held(&mut self, route_id: &str, now_ms: u64) -> bool {
        let stable = self.active_route_id.as_deref() == Some(route_id)
            && self
                .active_since_ms
                .is_some_and(|since| now_ms.saturating_sub(since) >= self.config.stable_hold_ms);
        if !stable {
            return false;
        }
        if let Some(entry) = self.routes.get_mut(route_id) {
            entry.consecutive_failures = 0;
            entry.backoff_until_ms = None;
            entry.flap_count = 0;
            entry.promote_cooldown_until_ms = None;
        }
        true
    }

    /// Record a healthy heartbeat on the active route and reset failure/flap state once
    /// it has remained stable for at least [`FailoverConfig::stable_hold_ms`].
    pub fn record_heartbeat_ok(
        &mut self,
        route_id: &str,
        latency_ms: Option<u64>,
        now_ms: u64,
    ) -> bool {
        let stable = self.mark_stable_if_held(route_id, now_ms);
        let entry = self.routes.entry(route_id.to_string()).or_default();
        entry.last_success_ms = Some(now_ms);
        if latency_ms.is_some() {
            entry.last_latency_ms = latency_ms;
        }
        stable
    }

    /// Return the earliest remaining backoff duration (ms) when every eligible candidate
    /// route is currently in backoff, or `None` when at least one route can be dialed now
    /// (or no eligible candidates exist).
    pub fn earliest_backoff_remaining_ms(
        &self,
        candidates: &[MachineRouteCandidate],
        now_ms: u64,
    ) -> Option<u64> {
        let mut earliest_remaining: Option<u64> = None;
        for candidate in candidates {
            if route_violates_cleartext_policy(candidate) {
                continue;
            }
            if candidate.observed_healthy == Some(false) {
                continue;
            }
            let remaining = self.routes.get(&candidate.route_id).and_then(|h| {
                h.backoff_until_ms
                    .filter(|&until| now_ms < until)
                    .map(|until| until.saturating_sub(now_ms))
            })?;
            earliest_remaining =
                Some(earliest_remaining.map_or(remaining, |best| best.min(remaining)));
        }
        earliest_remaining
    }

    /// Plan a dial round honoring active backoff deadlines:
    /// - Returns [`DialPlan::Ready`] with healthy ranked routes when at least one route is ready.
    /// - Returns [`DialPlan::BackoffWait`] with the earliest backoff expiry delay when all
    ///   eligible routes are currently backed off (preventing hot-loop reconnect storms).
    pub fn plan_dial(
        &self,
        candidates: &[MachineRouteCandidate],
        preferred_last_route_id: Option<&str>,
        now_ms: u64,
    ) -> DialPlan {
        if candidates.is_empty() {
            return DialPlan::Empty;
        }
        if let Some(wait_ms) = self.earliest_backoff_remaining_ms(candidates, now_ms) {
            let mut trying = Vec::new();
            for route in self.rank_for_dial(candidates, preferred_last_route_id, now_ms) {
                if !trying.contains(&route.kind) {
                    trying.push(route.kind);
                }
            }
            return DialPlan::BackoffWait {
                wait_ms: wait_ms.max(1),
                trying,
            };
        }
        let ranked = self.rank_for_dial(candidates, preferred_last_route_id, now_ms);
        if ranked.is_empty() {
            DialPlan::Empty
        } else {
            DialPlan::Ready(ranked)
        }
    }

    /// Clear active dial backoff windows (e.g. after wake, network interface change, or
    /// manual "Try again"), while preserving flap counts to prevent oscillation.
    pub fn clear_backoffs(&mut self) {
        for entry in self.routes.values_mut() {
            entry.backoff_until_ms = None;
            entry.consecutive_failures = 0;
        }
    }

    /// Clear dial backoff and non-flapping promotion cooldowns on a network change or wake,
    /// while strictly preserving promotion cooldowns on routes that recently flapped.
    pub fn clear_non_flapping_backoffs(&mut self) {
        for entry in self.routes.values_mut() {
            entry.backoff_until_ms = None;
            entry.consecutive_failures = 0;
            if entry.flap_count == 0 {
                entry.promote_cooldown_until_ms = None;
            }
        }
    }

    /// Clear the active route slot without recording a backoff penalty (used for transient
    /// disconnects on the lowest-priority fallback route).
    pub fn clear_active(&mut self) {
        self.active_route_id = None;
        self.active_route_kind = None;
        self.active_since_ms = None;
    }

    /// Rank candidate routes for a dial round using [`rank_routes`] as the single source of truth.
    ///
    /// - Healthy (non-backed-off) routes are always prioritized over backed-off routes.
    /// - If `preferred_last_route_id` is currently healthy (not backed off), it is promoted
    ///   to the front for fast reconnect on the last known-good route.
    /// - When at least one healthy route exists, backed-off routes are omitted so failover
    ///   happens immediately without burning timeouts on recently failed routes.
    /// - When every route is currently in backoff, all eligible candidates are returned
    ///   ordered by last-known-good, earliest backoff expiry, and [`rank_routes`] score so
    ///   recovery still makes forward progress.
    pub fn rank_for_dial(
        &self,
        candidates: &[MachineRouteCandidate],
        preferred_last_route_id: Option<&str>,
        now_ms: u64,
    ) -> Vec<RankedMachineRoute> {
        if candidates.is_empty() {
            return Vec::new();
        }

        let mut enriched: Vec<MachineRouteCandidate> = Vec::with_capacity(candidates.len());
        let mut backed_off_ids: HashMap<&str, u64> = HashMap::new();

        for candidate in candidates {
            let mut updated = candidate.clone();
            if let Some(health) = self.routes.get(&candidate.route_id) {
                if updated.observed_latency_ms.is_none() {
                    updated.observed_latency_ms = health.last_latency_ms;
                }
                if health.is_in_backoff(now_ms) {
                    updated.observed_healthy = Some(false);
                    if let Some(until) = health.backoff_until_ms {
                        backed_off_ids.insert(candidate.route_id.as_str(), until);
                    }
                }
            }
            enriched.push(updated);
        }

        let ranked = rank_routes(&enriched);
        let mut healthy: Vec<RankedMachineRoute> =
            ranked.iter().filter(|r| r.healthy).cloned().collect();

        if !healthy.is_empty() {
            if let Some(last_id) = preferred_last_route_id {
                if let Some(pos) = healthy.iter().position(|r| r.route_id == last_id) {
                    let preferred = healthy.remove(pos);
                    healthy.insert(0, preferred);
                }
            }
            return healthy;
        }

        // All routes are backed off (or explicitly unhealthy): rank base candidates without
        // backoff penalties, then sort by last-worked preference, earliest backoff expiry,
        // and base tier score, still excluding cleartext-policy violations.
        let mut fallback: Vec<RankedMachineRoute> = rank_routes(candidates)
            .into_iter()
            .filter(|r| !r.reason.starts_with("rejected:"))
            .collect();
        fallback.sort_by(|a, b| {
            let a_pref = preferred_last_route_id == Some(a.route_id.as_str());
            let b_pref = preferred_last_route_id == Some(b.route_id.as_str());
            let a_backoff = backed_off_ids.get(a.route_id.as_str()).copied().unwrap_or(0);
            let b_backoff = backed_off_ids.get(b.route_id.as_str()).copied().unwrap_or(0);
            b_pref
                .cmp(&a_pref)
                .then_with(|| a_backoff.cmp(&b_backoff))
                .then_with(|| b.score.total_cmp(&a.score))
                .then_with(|| a.kind.rank().cmp(&b.kind.rank()))
                .then_with(|| a.route_id.cmp(&b.route_id))
        });
        fallback
    }

    /// Return strictly higher-priority routes eligible for background recovery probing
    /// while connected on `active_kind`, respecting global promotion interval, per-route
    /// backoff, and flap promotion cooldowns.
    pub fn higher_priority_probe_candidates(
        &self,
        active_kind: RouteKind,
        candidates: &[MachineRouteCandidate],
        now_ms: u64,
        ignore_global_interval: bool,
    ) -> Vec<RankedMachineRoute> {
        if !ignore_global_interval {
            if let Some(last_promo) = self.last_promotion_ms {
                if now_ms.saturating_sub(last_promo) < self.config.min_promotion_interval_ms {
                    return Vec::new();
                }
            }
        }

        let eligible: Vec<MachineRouteCandidate> = candidates
            .iter()
            .filter(|c| c.kind.rank() < active_kind.rank())
            .filter(|c| {
                self.routes.get(&c.route_id).is_none_or(|health| {
                    !health.is_in_backoff(now_ms) && !health.is_in_promotion_cooldown(now_ms)
                })
            })
            .cloned()
            .collect();

        if eligible.is_empty() {
            return Vec::new();
        }

        rank_routes(&eligible)
            .into_iter()
            .filter(|r| r.healthy)
            .collect()
    }

    /// Summarize the current failover status against the configured `candidates`.
    pub fn status(
        &self,
        candidates: &[MachineRouteCandidate],
        now_ms: u64,
    ) -> Option<RouteFailoverStatus> {
        let active_kind = self.active_route_kind?;
        let preferred_kind = candidates
            .iter()
            .filter(|c| !route_violates_cleartext_policy(c))
            .map(|c| c.kind)
            .min_by_key(|k| k.rank());
        let failed_over = preferred_kind.is_some_and(|pref| active_kind.rank() > pref.rank())
            || self
                .last_failover_from
                .is_some_and(|from| active_kind.rank() > from.rank());
        let backed_off_routes = candidates
            .iter()
            .filter(|c| {
                self.routes
                    .get(&c.route_id)
                    .is_some_and(|h| h.is_in_backoff(now_ms))
            })
            .count();

        Some(RouteFailoverStatus {
            active_kind,
            preferred_kind,
            failed_over,
            failover_count: self.failover_count,
            from_kind: if failed_over {
                self.last_failover_from.or(preferred_kind)
            } else {
                None
            },
            reason: if failed_over {
                self.last_failover_reason.clone()
            } else {
                None
            },
            backed_off_routes,
        })
    }
}

// ---------------------------------------------------------------------------
// 2. Host Resource Scorer (CPU/RAM Load Placement using `cloud_resources`)
// ---------------------------------------------------------------------------

/// Machine resource snapshot aligned with `crate::cloud_resources::observe`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostResourceSnapshot {
    pub cpu_cores: u32,
    /// CPU utilization in `[0.0, 1.0]`, or `None` if not yet sampled.
    pub cpu_usage: Option<f64>,
    pub memory_total_bytes: u64,
    pub memory_available_bytes: u64,
    pub storage_available_bytes: Option<u64>,
    pub observed_at_ms: u64,
}

impl HostResourceSnapshot {
    /// Parse a JSON value emitted by `crate::cloud_resources::observe`.
    pub fn from_cloud_resources_value(value: &serde_json::Value) -> Option<Self> {
        let cpu = value.get("cpu")?;
        let memory = value.get("memory")?;
        let cpu_cores = cpu.get("cores")?.as_u64()? as u32;
        let cpu_usage = cpu.get("usage").and_then(|v| v.as_f64());
        let memory_total_bytes = memory.get("totalBytes")?.as_u64()?;
        let memory_available_bytes = memory.get("availableBytes")?.as_u64()?;
        let storage_available_bytes = value
            .get("storage")
            .and_then(|s| s.get("availableBytes"))
            .and_then(|v| v.as_u64());
        let observed_at_ms = value.get("observedAt")?.as_u64()?;

        Some(Self {
            cpu_cores,
            cpu_usage,
            memory_total_bytes,
            memory_available_bytes,
            storage_available_bytes,
            observed_at_ms,
        })
    }
}

/// Candidate host in a multi-instance fleet for workload/session placement.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetHostCandidate {
    pub host_id: String,
    pub label: String,
    pub connected: bool,
    /// Relative placement preference weight (default `1.0`).
    #[serde(default = "default_weight")]
    pub weight: f64,
    /// Client receipt timestamp (ms) to avoid comparing skewed clocks across machines.
    pub received_at_ms: Option<u64>,
    pub resources: Option<HostResourceSnapshot>,
    /// Minimum free disk bytes required if specified.
    pub min_storage_bytes: Option<u64>,
}

fn default_weight() -> f64 {
    1.0
}

/// Placement score & eligibility explanation for a fleet host.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoredFleetHost {
    pub host_id: String,
    pub label: String,
    pub eligible: bool,
    pub score: f64,
    pub rejection_reason: Option<String>,
}

/// Selection outcome across a fleet of hosts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetPlacementDecision {
    pub selected_host_id: Option<String>,
    pub ranked_hosts: Vec<ScoredFleetHost>,
}

/// Score all candidate hosts and pick the healthiest machine using
/// `weight * cpu_cores * (1.0 - cpu_usage) * (memory_available / memory_total)`.
pub fn select_fleet_host(
    candidates: &[FleetHostCandidate],
    now_ms: u64,
) -> FleetPlacementDecision {
    let mut ranked: Vec<ScoredFleetHost> = candidates
        .iter()
        .map(|candidate| score_single_host(candidate, now_ms))
        .collect();

    ranked.sort_by(|a, b| {
        b.eligible
            .cmp(&a.eligible)
            .then_with(|| b.score.total_cmp(&a.score))
            .then_with(|| a.host_id.cmp(&b.host_id))
    });

    let selected_host_id = ranked
        .first()
        .filter(|h| h.eligible && h.score > 0.0)
        .map(|h| h.host_id.clone());

    FleetPlacementDecision {
        selected_host_id,
        ranked_hosts: ranked,
    }
}

fn score_single_host(candidate: &FleetHostCandidate, now_ms: u64) -> ScoredFleetHost {
    let reject = |reason: &str| ScoredFleetHost {
        host_id: candidate.host_id.clone(),
        label: candidate.label.clone(),
        eligible: false,
        score: 0.0,
        rejection_reason: Some(reason.to_string()),
    };

    if !candidate.connected {
        return reject("host disconnected");
    }
    if !candidate.weight.is_finite() || candidate.weight <= 0.0 {
        return reject("invalid weight");
    }
    let Some(res) = candidate.resources.as_ref() else {
        return reject("missing resource telemetry");
    };

    let sampled_at = candidate.received_at_ms.unwrap_or(res.observed_at_ms);
    if now_ms.saturating_sub(sampled_at) > MAX_RESOURCE_SAMPLE_AGE_MS {
        return reject("stale resource telemetry (>15s)");
    }
    if sampled_at > now_ms.saturating_add(MAX_RESOURCE_CLOCK_SKEW_MS) {
        return reject("resource telemetry timestamp too far in future");
    }
    if res.cpu_cores == 0 || res.memory_total_bytes == 0 {
        return reject("zero cpu cores or memory total");
    }
    let Some(cpu_usage) = res.cpu_usage else {
        return reject("cpu usage not yet sampled");
    };
    if !cpu_usage.is_finite() || !(0.0..=1.0).contains(&cpu_usage) {
        return reject("invalid cpu usage reading");
    }
    if cpu_usage >= MAX_PLACEMENT_CPU_USAGE {
        return reject("cpu saturated (>=95%)");
    }

    let mem_avail_ratio =
        (res.memory_available_bytes as f64) / (res.memory_total_bytes as f64);
    if mem_avail_ratio <= MIN_PLACEMENT_MEM_AVAIL_RATIO {
        return reject("memory exhausted (<=5% available)");
    }
    if let (Some(min_disk), Some(avail_disk)) =
        (candidate.min_storage_bytes, res.storage_available_bytes)
    {
        if avail_disk < min_disk {
            return reject("insufficient storage space");
        }
    }

    let score =
        candidate.weight * f64::from(res.cpu_cores) * (1.0 - cpu_usage) * mem_avail_ratio;
    ScoredFleetHost {
        host_id: candidate.host_id.clone(),
        label: candidate.label.clone(),
        eligible: true,
        score,
        rejection_reason: None,
    }
}

// ---------------------------------------------------------------------------
// 3. Cross-Machine `ThreadHandoff` Payload & State Serializer
// ---------------------------------------------------------------------------

/// Cursor pointing to the exact point in a conversation transcript being transferred.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptCursor {
    pub session_id: String,
    pub tab_id: String,
    pub last_turn_index: u64,
    pub last_message_id: Option<String>,
    pub byte_offset: u64,
    /// Optional concise summary digest for cross-provider / cold-resume continuity.
    pub summary_digest: Option<String>,
}

/// Git repository & working-tree state captured for cross-machine handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTransferState {
    pub repo_url: Option<String>,
    pub branch: String,
    pub base_commit: String,
    pub head_commit: String,
    pub ahead_commits: u32,
    /// Unified diff patch of uncommitted staged + unstaged edits.
    pub dirty_patch: Option<String>,
    /// Relative paths of untracked files that should be carried over or flagged.
    #[serde(default)]
    pub untracked_files: Vec<String>,
    pub worktree_relative_path: Option<String>,
}

/// Source or destination endpoint of a cross-machine handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffEndpoint {
    pub machine_id: String,
    pub environment_id: String,
    pub workspace_path: String,
    pub provider: String,
    pub model: Option<String>,
}

/// Input parameters for constructing a signed/checksummed cross-machine `ThreadHandoff`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareThreadHandoffRequest {
    pub origin: HandoffEndpoint,
    pub target: HandoffEndpoint,
    pub cursor: TranscriptCursor,
    pub git: GitTransferState,
    pub epoch: u64,
    /// Time-to-live in milliseconds (defaults to 15 minutes).
    pub ttl_ms: Option<u64>,
    #[serde(default)]
    pub metadata: BTreeMap<String, String>,
}

/// Portable, integrity-checked cross-machine `ThreadHandoff` envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHandoffPayload {
    pub version: u8,
    pub handoff_id: String,
    pub epoch: u64,
    pub created_at_ms: u64,
    pub expires_at_ms: u64,
    pub origin: HandoffEndpoint,
    pub target: HandoffEndpoint,
    pub cursor: TranscriptCursor,
    pub git: GitTransferState,
    pub metadata: BTreeMap<String, String>,
    /// Hex SHA-256 checksum over the canonical payload (excluding `checksum_sha256` itself).
    pub checksum_sha256: String,
}

fn compute_handoff_checksum(payload: &ThreadHandoffPayload) -> Result<String, String> {
    let mut clone = payload.clone();
    clone.checksum_sha256.clear();
    let canonical = serde_json::to_vec(&clone).map_err(|e| e.to_string())?;
    let digest = Sha256::digest(&canonical);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Build and checksum a [`ThreadHandoffPayload`] ready to transmit to a peer machine.
pub fn prepare_thread_handoff(
    req: PrepareThreadHandoffRequest,
    now_ms: u64,
) -> Result<ThreadHandoffPayload, String> {
    if req.origin.machine_id.trim().is_empty() || req.target.machine_id.trim().is_empty() {
        return Err("Handoff origin and target machine IDs are required".into());
    }
    if req.cursor.session_id.trim().is_empty() {
        return Err("Transcript cursor sessionId is required".into());
    }
    if req.git.branch.trim().is_empty() || req.git.head_commit.trim().is_empty() {
        return Err("Git branch and headCommit are required for handoff".into());
    }
    if let Some(patch) = req.git.dirty_patch.as_deref() {
        if patch.len() > MAX_HANDOFF_PATCH_BYTES {
            return Err(format!(
                "Dirty patch size {} exceeds {} byte handoff budget",
                patch.len(),
                MAX_HANDOFF_PATCH_BYTES
            ));
        }
    }

    let ttl = req.ttl_ms.unwrap_or(15 * 60 * 1000).max(1_000);
    let mut payload = ThreadHandoffPayload {
        version: 1,
        handoff_id: uuid::Uuid::new_v4().to_string(),
        epoch: req.epoch,
        created_at_ms: now_ms,
        expires_at_ms: now_ms.saturating_add(ttl),
        origin: req.origin,
        target: req.target,
        cursor: req.cursor,
        git: req.git,
        metadata: req.metadata,
        checksum_sha256: String::new(),
    };
    payload.checksum_sha256 = compute_handoff_checksum(&payload)?;
    Ok(payload)
}

/// Serialize a [`ThreadHandoffPayload`] to JSON after validating integrity.
pub fn serialize_thread_handoff(payload: &ThreadHandoffPayload) -> Result<String, String> {
    validate_thread_handoff(payload, payload.created_at_ms)?;
    serde_json::to_string(payload).map_err(|e| format!("Failed serializing handoff: {e}"))
}

/// Deserialize and verify integrity & expiry of a [`ThreadHandoffPayload`].
pub fn deserialize_thread_handoff(json: &str, now_ms: u64) -> Result<ThreadHandoffPayload, String> {
    let payload: ThreadHandoffPayload =
        serde_json::from_str(json).map_err(|e| format!("Invalid handoff JSON: {e}"))?;
    validate_thread_handoff(&payload, now_ms)?;
    Ok(payload)
}

/// Verify version, SHA-256 checksum, patch budget, and expiration of a handoff envelope.
pub fn validate_thread_handoff(payload: &ThreadHandoffPayload, now_ms: u64) -> Result<(), String> {
    if payload.version != 1 {
        return Err(format!("Unsupported handoff schema version: {}", payload.version));
    }
    if now_ms >= payload.expires_at_ms {
        return Err("Thread handoff envelope has expired".into());
    }
    if let Some(patch) = payload.git.dirty_patch.as_deref() {
        if patch.len() > MAX_HANDOFF_PATCH_BYTES {
            return Err("Thread handoff patch exceeds maximum budget".into());
        }
    }
    let expected = compute_handoff_checksum(payload)?;
    if payload.checksum_sha256 != expected {
        return Err("Thread handoff checksum mismatch (payload corrupted or tampered)".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::net::TcpListener;

    #[test]
    fn classifies_all_six_route_kinds() {
        assert_eq!(
            classify_endpoint_route_kind("http://127.0.0.1:6768", false),
            RouteKind::Local
        );
        assert_eq!(
            classify_endpoint_route_kind("https://203.0.113.10:6768", false),
            RouteKind::Direct
        );
        assert_eq!(
            classify_endpoint_route_kind("http://192.168.1.50:6768", false),
            RouteKind::Lan
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://mac-mini.local:6768/machine/1", false),
            RouteKind::Lan
        );
        assert_eq!(
            classify_endpoint_route_kind("http://100.101.102.103:6768", false),
            RouteKind::Tailscale
        );
        assert_eq!(
            classify_endpoint_route_kind("https://gpu.tail123.ts.net", false),
            RouteKind::Tailscale
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[::1]:6768/machine/1", false),
            RouteKind::Local
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[fd7a:115c:a1e0::1]:6768/machine/1", false),
            RouteKind::Tailscale
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[fd7a:115c:beef::1]:6768/machine/1", false),
            RouteKind::Lan
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[fd12:3456::1]:6768/machine/1", false),
            RouteKind::Lan
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[fe80::1]:6768/machine/1", false),
            RouteKind::Lan
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[::ffff:100.64.0.2]:6768/machine/1", false),
            RouteKind::Tailscale
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[::ffff:192.168.1.5]:6768/machine/1", false),
            RouteKind::Lan
        );
        assert_eq!(
            classify_endpoint_route_kind("ws://[2001:db8::1]:6768/machine/1", false),
            RouteKind::Direct
        );
        assert_eq!(
            classify_endpoint_route_kind("ssh://gpu-a100", false),
            RouteKind::SshTunnel
        );
        assert_eq!(
            classify_endpoint_route_kind("relay://e2ee-us-east", false),
            RouteKind::Relay
        );
    }

    #[test]
    fn ranks_routes_by_health_tier_latency_and_cleartext_policy() {
        let candidates = vec![
            MachineRouteCandidate {
                route_id: "relay".into(),
                kind: RouteKind::Relay,
                endpoint: "relay://us-east".into(),
                learned: false,
                allows_cleartext_token: false,
                observed_latency_ms: Some(12),
                observed_healthy: Some(true),
            },
            MachineRouteCandidate {
                route_id: "lan-learned-http".into(),
                kind: RouteKind::Lan,
                endpoint: "http://192.168.1.20:6768".into(),
                learned: true,
                allows_cleartext_token: false,
                observed_latency_ms: Some(2),
                observed_healthy: Some(true),
            },
            MachineRouteCandidate {
                route_id: "tailscale".into(),
                kind: RouteKind::Tailscale,
                endpoint: "http://100.80.10.2:6768".into(),
                learned: true,
                allows_cleartext_token: false,
                observed_latency_ms: Some(18),
                observed_healthy: Some(true),
            },
            MachineRouteCandidate {
                route_id: "ssh".into(),
                kind: RouteKind::SshTunnel,
                endpoint: "ssh://gpu-1".into(),
                learned: false,
                allows_cleartext_token: false,
                observed_latency_ms: Some(25),
                observed_healthy: Some(true),
            },
            MachineRouteCandidate {
                route_id: "direct-down".into(),
                kind: RouteKind::Direct,
                endpoint: "https://203.0.113.5:6768".into(),
                learned: false,
                allows_cleartext_token: false,
                observed_latency_ms: Some(5),
                observed_healthy: Some(false),
            },
            MachineRouteCandidate {
                route_id: "local".into(),
                kind: RouteKind::Local,
                endpoint: "http://127.0.0.1:6768".into(),
                learned: false,
                allows_cleartext_token: false,
                observed_latency_ms: Some(1),
                observed_healthy: Some(true),
            },
        ];

        let ranked = rank_routes(&candidates);
        let ids: Vec<&str> = ranked.iter().map(|r| r.route_id.as_str()).collect();
        assert_eq!(ids[0], "local");
        assert_eq!(ids[1], "tailscale");
        assert_eq!(ids[2], "ssh");
        assert_eq!(ids[3], "relay");
        // Both direct-down and cleartext-rejected lan-learned-http are marked unhealthy at the end.
        assert!(!ranked[4].healthy);
        assert!(!ranked[5].healthy);
    }

    #[tokio::test]
    async fn probes_routes_in_parallel_and_prefers_reachable_listener() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let accept_task = tokio::spawn(async move {
            let _ = listener.accept().await;
        });

        // Closed port on loopback + reachable port on loopback.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let ranked = probe_and_rank_routes(
            vec![
                MachineRouteCandidate {
                    route_id: "closed".into(),
                    kind: RouteKind::Local,
                    endpoint: format!("http://127.0.0.1:{closed_port}"),
                    learned: false,
                    allows_cleartext_token: false,
                    observed_latency_ms: None,
                    observed_healthy: None,
                },
                MachineRouteCandidate {
                    route_id: "open".into(),
                    kind: RouteKind::Direct,
                    endpoint: format!("http://127.0.0.1:{port}"),
                    learned: false,
                    allows_cleartext_token: false,
                    observed_latency_ms: None,
                    observed_healthy: None,
                },
            ],
            1_000,
            true,
        )
        .await;

        let _ = accept_task.await;
        assert_eq!(ranked[0].route_id, "open");
        assert!(ranked[0].healthy);
        assert_eq!(ranked[1].route_id, "closed");
        assert!(!ranked[1].healthy);
    }

    #[test]
    fn load_balancer_ingests_cloud_resources_and_selects_healthiest_host() {
        let now_ms = 100_000;
        let cloud_json = json!({
            "v": 1,
            "memory": { "totalBytes": 64_000_000_000u64, "availableBytes": 48_000_000_000u64 },
            "storage": { "totalBytes": 500_000_000_000u64, "availableBytes": 300_000_000_000u64 },
            "cpu": { "cores": 16, "usage": 0.25 },
            "observedAt": 98_000u64
        });
        let parsed = HostResourceSnapshot::from_cloud_resources_value(&cloud_json).unwrap();
        assert_eq!(parsed.cpu_cores, 16);

        let decision = select_fleet_host(
            &[
                FleetHostCandidate {
                    host_id: "hot-box".into(),
                    label: "Hot Box".into(),
                    connected: true,
                    weight: 1.0,
                    received_at_ms: Some(99_000),
                    resources: Some(HostResourceSnapshot {
                        cpu_cores: 32,
                        cpu_usage: Some(0.96), // excluded >= 95%
                        memory_total_bytes: 64_000,
                        memory_available_bytes: 60_000,
                        storage_available_bytes: None,
                        observed_at_ms: 99_000,
                    }),
                    min_storage_bytes: None,
                },
                FleetHostCandidate {
                    host_id: "stale-box".into(),
                    label: "Stale".into(),
                    connected: true,
                    weight: 1.0,
                    received_at_ms: Some(70_000), // >15s old
                    resources: Some(parsed.clone()),
                    min_storage_bytes: None,
                },
                FleetHostCandidate {
                    host_id: "healthy-gpu".into(),
                    label: "Healthy GPU".into(),
                    connected: true,
                    weight: 1.5,
                    received_at_ms: Some(99_500),
                    resources: Some(parsed),
                    min_storage_bytes: Some(10_000_000_000),
                },
                FleetHostCandidate {
                    host_id: "small-box".into(),
                    label: "Small".into(),
                    connected: true,
                    weight: 1.0,
                    received_at_ms: Some(99_500),
                    resources: Some(HostResourceSnapshot {
                        cpu_cores: 4,
                        cpu_usage: Some(0.20),
                        memory_total_bytes: 8_000,
                        memory_available_bytes: 4_000,
                        storage_available_bytes: None,
                        observed_at_ms: 99_500,
                    }),
                    min_storage_bytes: None,
                },
            ],
            now_ms,
        );

        assert_eq!(decision.selected_host_id.as_deref(), Some("healthy-gpu"));
        assert!(decision.ranked_hosts[0].eligible);
        assert!(decision.ranked_hosts[1].eligible);
        assert!(!decision.ranked_hosts[2].eligible);
        assert!(!decision.ranked_hosts[3].eligible);
    }

    #[test]
    fn thread_handoff_serializes_verifies_checksum_and_rejects_tamper() {
        let now_ms = 500_000;
        let payload = prepare_thread_handoff(
            PrepareThreadHandoffRequest {
                origin: HandoffEndpoint {
                    machine_id: "mac-local".into(),
                    environment_id: "local".into(),
                    workspace_path: "/Users/dev/code/app".into(),
                    provider: "claude".into(),
                    model: Some("claude-sonnet-4-5".into()),
                },
                target: HandoffEndpoint {
                    machine_id: "ssh-gpu-a100".into(),
                    environment_id: "ssh:gpu-a100".into(),
                    workspace_path: "/home/ubuntu/app".into(),
                    provider: "claude".into(),
                    model: Some("claude-sonnet-4-5".into()),
                },
                cursor: TranscriptCursor {
                    session_id: "sess-123".into(),
                    tab_id: "tab-1".into(),
                    last_turn_index: 14,
                    last_message_id: Some("msg-99".into()),
                    byte_offset: 48_192,
                    summary_digest: Some("Refactored SSH fleet broker".into()),
                },
                git: GitTransferState {
                    repo_url: Some("git@github.com:org/app.git".into()),
                    branch: "feat/ssh-fleet".into(),
                    base_commit: "abc1234".into(),
                    head_commit: "def5678".into(),
                    ahead_commits: 2,
                    dirty_patch: Some("diff --git a/a.rs b/a.rs\n+fn hi() {}\n".into()),
                    untracked_files: vec!["notes.md".into()],
                    worktree_relative_path: Some("worktrees/feat".into()),
                },
                epoch: 3,
                ttl_ms: Some(60_000),
                metadata: BTreeMap::from([("ticket".into(), "PRO-608".into())]),
            },
            now_ms,
        )
        .unwrap();

        let encoded = serialize_thread_handoff(&payload).unwrap();
        let decoded = deserialize_thread_handoff(&encoded, now_ms + 1_000).unwrap();
        assert_eq!(decoded, payload);

        // Expired handoff rejected.
        assert!(deserialize_thread_handoff(&encoded, now_ms + 60_000).is_err());

        // Tampered patch rejected by SHA-256 checksum.
        let tampered = encoded.replace("feat/ssh-fleet", "feat/evil-branch");
        assert!(deserialize_thread_handoff(&tampered, now_ms + 1_000).is_err());
    }

    #[test]
    fn failover_tracker_backs_off_failed_primary_and_ranks_secondary_then_tertiary() {
        let candidates = vec![
            MachineRouteCandidate {
                route_id: "lan".into(),
                kind: RouteKind::Lan,
                endpoint: "ws://192.168.1.20:6768/machine/1".into(),
                learned: false,
                allows_cleartext_token: true,
                observed_latency_ms: None,
                observed_healthy: None,
            },
            MachineRouteCandidate {
                route_id: "tailscale".into(),
                kind: RouteKind::Tailscale,
                endpoint: "ws://100.64.0.2:6768/machine/1".into(),
                learned: false,
                allows_cleartext_token: true,
                observed_latency_ms: None,
                observed_healthy: None,
            },
            MachineRouteCandidate {
                route_id: "ssh".into(),
                kind: RouteKind::SshTunnel,
                endpoint: "ssh://ubuntu@gpu:22/6768".into(),
                learned: false,
                allows_cleartext_token: true,
                observed_latency_ms: None,
                observed_healthy: None,
            },
            MachineRouteCandidate {
                route_id: "relay".into(),
                kind: RouteKind::Relay,
                endpoint: "relay://terminalx-relay".into(),
                learned: false,
                allows_cleartext_token: true,
                observed_latency_ms: None,
                observed_healthy: None,
            },
        ];

        let mut tracker = RouteFailoverTracker::new(FailoverConfig {
            base_backoff_ms: 5_000,
            max_backoff_ms: 40_000,
            ..FailoverConfig::default()
        });

        let initial: Vec<String> = tracker
            .rank_for_dial(&candidates, None, 1_000)
            .into_iter()
            .map(|r| r.route_id)
            .collect();
        assert_eq!(initial, vec!["lan", "tailscale", "ssh", "relay"]);

        // Primary LAN fails -> enters 5s backoff; next dial skips LAN and tries Tailscale first.
        tracker.record_failure("lan", RouteKind::Lan, "timed out", 1_000);
        assert_eq!(tracker.health("lan").unwrap().backoff_until_ms, Some(6_000));
        let after_lan_fail: Vec<String> = tracker
            .rank_for_dial(&candidates, Some("lan"), 1_500)
            .into_iter()
            .map(|r| r.route_id)
            .collect();
        assert_eq!(after_lan_fail, vec!["tailscale", "ssh", "relay"]);

        // Secondary Tailscale also fails -> tertiary SSH tunnel is tried next.
        tracker.record_failure("tailscale", RouteKind::Tailscale, "refused", 1_600);
        let after_ts_fail: Vec<String> = tracker
            .rank_for_dial(&candidates, Some("lan"), 1_700)
            .into_iter()
            .map(|r| r.route_id)
            .collect();
        assert_eq!(after_ts_fail, vec!["ssh", "relay"]);

        // SSH tunnel succeeds -> failover status surfaces fallback from LAN with 2 backed-off routes.
        tracker.record_success("ssh", RouteKind::SshTunnel, Some(19), false, 1_800);
        let status = tracker.status(&candidates, 1_900).unwrap();
        assert_eq!(status.active_kind, RouteKind::SshTunnel);
        assert_eq!(status.preferred_kind, Some(RouteKind::Lan));
        assert!(status.failed_over);
        assert_eq!(status.failover_count, 1);
        assert_eq!(status.from_kind, Some(RouteKind::Lan));
        assert_eq!(status.backed_off_routes, 2);

        // Exponential backoff doubles on repeated failures and clamps at max_backoff_ms.
        tracker.record_failure("lan", RouteKind::Lan, "still down", 6_500);
        assert_eq!(tracker.health("lan").unwrap().backoff_until_ms, Some(16_500)); // +10s
        tracker.record_failure("lan", RouteKind::Lan, "still down", 17_000);
        assert_eq!(tracker.health("lan").unwrap().backoff_until_ms, Some(37_000)); // +20s

        // If every route enters backoff simultaneously, fallback ordering still produces candidates.
        tracker.record_failure("ssh", RouteKind::SshTunnel, "ssh closed", 2_000);
        tracker.record_failure("relay", RouteKind::Relay, "relay down", 2_100);
        let all_backed_off: Vec<String> = tracker
            .rank_for_dial(&candidates, Some("ssh"), 2_200)
            .into_iter()
            .map(|r| r.route_id)
            .collect();
        assert_eq!(all_backed_off.len(), 4);
        assert_eq!(all_backed_off[0], "ssh", "preferred last-worked route tried first when all routes are backed off");
    }

    #[test]
    fn failover_tracker_enforces_flap_protection_cooldown_and_recovers_after_stable_hold() {
        let candidates = vec![
            MachineRouteCandidate {
                route_id: "lan".into(),
                kind: RouteKind::Lan,
                endpoint: "ws://192.168.1.20:6768/machine/1".into(),
                learned: false,
                allows_cleartext_token: true,
                observed_latency_ms: None,
                observed_healthy: None,
            },
            MachineRouteCandidate {
                route_id: "tailscale".into(),
                kind: RouteKind::Tailscale,
                endpoint: "ws://100.64.0.2:6768/machine/1".into(),
                learned: false,
                allows_cleartext_token: true,
                observed_latency_ms: None,
                observed_healthy: None,
            },
        ];

        let mut tracker = RouteFailoverTracker::new(FailoverConfig {
            base_backoff_ms: 5_000,
            max_backoff_ms: 60_000,
            flap_window_ms: 15_000,
            stable_hold_ms: 30_000,
            promotion_cooldown_ms: 20_000,
            max_promotion_cooldown_ms: 160_000,
            min_promotion_interval_ms: 10_000,
        });

        // LAN connects then immediately drops after 2s (< flap_window_ms) -> flap_count = 1.
        tracker.record_success("lan", RouteKind::Lan, Some(3), false, 1_000);
        tracker.record_failure("lan", RouteKind::Lan, "reset", 3_000);
        let lan_health = tracker.health("lan").unwrap();
        assert_eq!(lan_health.flap_count, 1);
        // Cooldown = 20_000 * 2^1 = 40_000 -> until 43_000.
        assert_eq!(lan_health.promote_cooldown_until_ms, Some(43_000));

        // Fail over to Tailscale.
        tracker.record_success("tailscale", RouteKind::Tailscale, Some(14), false, 3_200);

        // Even after LAN's 5s dial backoff expires (t = 10_000) and non-flapping backoffs clear,
        // flap cooldown blocks premature promotion back to LAN.
        tracker.clear_non_flapping_backoffs();
        assert!(
            tracker
                .higher_priority_probe_candidates(RouteKind::Tailscale, &candidates, 10_000, false)
                .is_empty(),
            "flapping LAN must remain in promotion cooldown"
        );

        // Once cooldown elapses (t = 43_500), LAN becomes eligible for promotion again.
        let eligible =
            tracker.higher_priority_probe_candidates(RouteKind::Tailscale, &candidates, 43_500, false);
        assert_eq!(eligible.len(), 1);
        assert_eq!(eligible[0].route_id, "lan");

        // Promote back to LAN: failover status clears.
        tracker.record_success("lan", RouteKind::Lan, Some(2), true, 44_000);
        let promoted_status = tracker.status(&candidates, 44_100).unwrap();
        assert!(!promoted_status.failed_over);
        assert_eq!(promoted_status.active_kind, RouteKind::Lan);

        // Staying stably connected past stable_hold_ms resets flap_count on heartbeat OK.
        assert!(tracker.record_heartbeat_ok("lan", Some(2), 75_000));
        assert_eq!(tracker.health("lan").unwrap().flap_count, 0);
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 0);
        assert_eq!(tracker.health("lan").unwrap().promote_cooldown_until_ms, None);
    }

    /// A machine that was away and refused many dials is not an endpoint that
    /// flaps: once it answers, the next drop is retried soon.
    #[test]
    fn dials_refused_while_a_machine_was_away_do_not_delay_the_retry_after_it_answers() {
        let mut tracker = RouteFailoverTracker::new(FailoverConfig::default());
        for at in 0..6 {
            tracker.record_failure("lan", RouteKind::Lan, "refused", at * 1_000);
        }
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 6);
        tracker.record_success("lan", RouteKind::Lan, Some(2), false, 200_000);
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 0);
        tracker.record_failure("lan", RouteKind::Lan, "reset", 201_000);
        assert_eq!(tracker.health("lan").unwrap().backoff_until_ms, Some(202_000));
        // The drop itself came soon, so it counts against the next link.
        tracker.record_success("lan", RouteKind::Lan, Some(2), false, 202_000);
        tracker.record_failure("lan", RouteKind::Lan, "reset", 203_000);
        assert_eq!(tracker.health("lan").unwrap().backoff_until_ms, Some(213_000));
    }

    #[test]
    fn flapping_endpoint_escalates_backoff_and_honors_earliest_deadline_until_stable() {
        let candidates = vec![MachineRouteCandidate {
            route_id: "lan".into(),
            kind: RouteKind::Lan,
            endpoint: "ws://192.168.1.20:6768/machine/1".into(),
            learned: false,
            allows_cleartext_token: true,
            observed_latency_ms: None,
            observed_healthy: None,
        }];

        let mut tracker = RouteFailoverTracker::new(FailoverConfig {
            base_backoff_ms: 5_000,
            max_backoff_ms: 40_000,
            flap_window_ms: 15_000,
            stable_hold_ms: 30_000,
            promotion_cooldown_ms: 20_000,
            max_promotion_cooldown_ms: 160_000,
            min_promotion_interval_ms: 10_000,
        });

        // Flap #1: connects at t=1_000, drops 100ms later (< stable_hold_ms).
        tracker.record_success("lan", RouteKind::Lan, Some(2), false, 1_000);
        tracker.record_failure("lan", RouteKind::Lan, "reset", 1_100);
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 1);
        assert_eq!(tracker.health("lan").unwrap().flap_count, 1);
        assert_eq!(
            tracker.plan_dial(&candidates, Some("lan"), 1_200),
            DialPlan::BackoffWait {
                wait_ms: 900,
                trying: vec![RouteKind::Lan],
            }
        );

        // Flap #2: reconnects after backoff expires (t=2_200) -> consecutive_failures NOT reset yet!
        tracker.record_success("lan", RouteKind::Lan, Some(2), false, 2_200);
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 1);
        tracker.record_failure("lan", RouteKind::Lan, "reset", 2_300);
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 2);
        assert_eq!(tracker.health("lan").unwrap().flap_count, 2);
        // Backoff escalated to base_backoff_ms * 2^(2-1) = 10_000ms (until 12_300).
        assert_eq!(
            tracker.plan_dial(&candidates, Some("lan"), 2_400),
            DialPlan::BackoffWait {
                wait_ms: 9_900,
                trying: vec![RouteKind::Lan],
            }
        );

        // Flap #3: reconnects at t=12_400, drops 50ms later -> escalates to 20_000ms.
        tracker.record_success("lan", RouteKind::Lan, Some(2), false, 12_400);
        tracker.record_failure("lan", RouteKind::Lan, "reset", 12_450);
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 3);
        assert_eq!(
            tracker.earliest_backoff_remaining_ms(&candidates, 12_500),
            Some(19_950)
        );

        // Stable recovery: connects at t=33_000 and stays up past stable_hold_ms (30_000ms).
        tracker.record_success("lan", RouteKind::Lan, Some(2), false, 33_000);
        assert!(!tracker.mark_stable_if_held("lan", 50_000));
        assert!(tracker.mark_stable_if_held("lan", 63_000));
        assert_eq!(tracker.health("lan").unwrap().consecutive_failures, 0);
        assert_eq!(tracker.health("lan").unwrap().flap_count, 0);
    }
}
