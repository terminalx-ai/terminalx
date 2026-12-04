//! Multi-route failover, host resource placement, and cross-machine thread handoff.
//!
//! Adapted from MIT-licensed route ranking, load-balancing, and handoff patterns
//! (t3code `routes.ts`, `load-balancing.ts`, `ThreadHandoff`), rewritten in pure Rust
//! and integrated with TerminalX's `cloud_resources` schema.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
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
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => classify_ipv4(v4),
            IpAddr::V6(v6) => {
                if v6.is_loopback() {
                    RouteKind::Local
                } else if (v6.segments()[0] & 0xfe00) == 0xfc00 {
                    // fc00::/7 Unique Local Address (Tailscale uses fd7a:115c:a1e0::/48)
                    if v6.segments()[0] == 0xfd7a && v6.segments()[1] == 0x115c {
                        RouteKind::Tailscale
                    } else {
                        RouteKind::Lan
                    }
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
            classify_endpoint_route_kind("http://100.101.102.103:6768", false),
            RouteKind::Tailscale
        );
        assert_eq!(
            classify_endpoint_route_kind("https://gpu.tail123.ts.net", false),
            RouteKind::Tailscale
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
}
