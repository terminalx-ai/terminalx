//! Deterministic Fleet Telemetry Scorer & Load-Balanced Host Placement.
//!
//! Consumes the `lifecycle.resources` JSON structure emitted by
//! [`crate::cloud_resources::observe`] (`cpu.cores`, `cpu.usage`,
//! `memory.totalBytes`, `memory.availableBytes`, `observedAt`) together with
//! route quality, active turn load, and available coding-agent capabilities to
//! rank and select the optimal execution host for `"auto"` placement.
//!
//! Wire types use camelCase JSON (and kebab-case for route/host enums) aligned
//! with the frontend `src/lib/fleetPlacement.ts` contract.

use std::cmp::Ordering;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::swarm_board::{SwarmMachineKind, SwarmMachineTarget};

/// Maximum telemetry age before a host is treated as stale and rejected (30 s).
pub const TELEMETRY_STALE_AFTER_MS: u64 = 30_000;
/// Maximum CPU busy fraction (`0.0..=1.0`) before a host is rejected as overloaded.
pub const MAX_CPU_USAGE: f64 = 0.95;
/// Minimum free RAM ratio (`mem_available_bytes / mem_total_bytes`) required for eligibility.
pub const MIN_FREE_MEM_RATIO: f64 = 0.05;
/// Bytes per GiB used when converting available memory into score units.
pub const BYTES_PER_GIB: f64 = 1024.0 * 1024.0 * 1024.0;

const SCORE_TIE_EPSILON: f64 = 1e-9;

fn default_weight() -> f64 {
    1.0
}

fn deserialize_null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_null_default_weight<'de, D>(deserializer: D) -> std::result::Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<f64>::deserialize(deserializer)?.unwrap_or_else(default_weight))
}

/// Network transport route class connecting this coordinator to a fleet host.
///
/// Ordered from lowest latency / highest locality (`Loopback`) to highest
/// overhead (`Relay`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FleetRouteKind {
    #[default]
    Loopback,
    Lan,
    Tailnet,
    SshTunnel,
    Relay,
}

impl FleetRouteKind {
    /// Deterministic route preference bonus (`loopback > lan > tailnet > ssh-tunnel > relay`).
    pub fn preference_bonus(self) -> f64 {
        match self {
            Self::Loopback => 1.35,
            Self::Lan => 1.25,
            Self::Tailnet => 1.15,
            Self::SshTunnel => 1.05,
            Self::Relay => 1.00,
        }
    }

    /// Deterministic ordinal rank used for tie-breaking (`loopback < lan < tailnet < ssh-tunnel < relay`).
    pub fn route_rank(self) -> u8 {
        match self {
            Self::Loopback => 0,
            Self::Lan => 1,
            Self::Tailnet => 2,
            Self::SshTunnel => 3,
            Self::Relay => 4,
        }
    }
}

/// Execution host category across the TerminalX device fleet.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FleetHostKind {
    #[default]
    Local,
    Machine,
    Ssh,
    CloudVm,
}

impl FleetHostKind {
    /// Canonical lowercase string representation (`"local" | "machine" | "ssh" | "cloud-vm"`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Machine => "machine",
            Self::Ssh => "ssh",
            Self::CloudVm => "cloud-vm",
        }
    }
}

/// Snapshot of a candidate host's live health, resources, route, and agent capabilities.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetHostCandidate {
    pub host_id: String,
    /// Structured target selector (`local`, `machine:<id>`, `ssh:<host>`, `cloud:<org>:<ws>`).
    pub target_token: String,
    #[serde(default)]
    pub kind: FleetHostKind,
    pub label: String,
    pub online: bool,
    #[serde(default)]
    pub route: FleetRouteKind,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub cores: u32,
    /// Busy CPU fraction in `[0.0, 1.0]`; none while it is not known, as at a device's first reading.
    #[serde(default)]
    pub cpu_usage: Option<f64>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub mem_total_bytes: u64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub mem_available_bytes: u64,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub active_turns: u32,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub available_agents: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<u64>,
    #[serde(default = "default_weight", deserialize_with = "deserialize_null_default_weight")]
    pub weight: f64,
}

impl FleetHostCandidate {
    /// Convert this candidate into a [`SwarmMachineTarget`] suitable for Swarm dispatch.
    pub fn to_swarm_machine_target(&self) -> SwarmMachineTarget {
        let label = (!self.label.trim().is_empty()).then(|| self.label.clone());
        match self.kind {
            FleetHostKind::Local => SwarmMachineTarget {
                kind: SwarmMachineKind::Local,
                host_id: "local".to_string(),
                label,
            },
            FleetHostKind::CloudVm => SwarmMachineTarget {
                kind: SwarmMachineKind::CloudVm,
                host_id: if self.target_token.trim().is_empty() {
                    self.host_id.clone()
                } else {
                    self.target_token
                        .trim()
                        .strip_prefix("cloud-vm:")
                        .unwrap_or(self.target_token.trim())
                        .to_string()
                },
                label,
            },
            FleetHostKind::Machine => SwarmMachineTarget {
                kind: SwarmMachineKind::Machine,
                host_id: self
                    .target_token
                    .trim()
                    .strip_prefix("machine:")
                    .filter(|s| !s.is_empty())
                    .unwrap_or(self.host_id.trim())
                    .to_string(),
                label,
            },
            FleetHostKind::Ssh => SwarmMachineTarget {
                kind: SwarmMachineKind::Ssh,
                host_id: self
                    .target_token
                    .trim()
                    .strip_prefix("ssh:")
                    .filter(|s| !s.is_empty())
                    .unwrap_or(self.host_id.trim())
                    .to_string(),
                label,
            },
        }
    }
}

/// Evaluation outcome for one [`FleetHostCandidate`], flattening candidate fields
/// to match the frontend `FleetHostTelemetry` JSON shape.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetHostEvaluation {
    #[serde(flatten)]
    pub candidate: FleetHostCandidate,
    pub eligible: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
    pub explanation: String,
}

/// Complete ranked placement preview across all inspected fleet hosts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FleetPlacementPreview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended_host_id: Option<String>,
    pub explanation: String,
    pub candidates: Vec<FleetHostEvaluation>,
    pub computed_at_ms: u64,
}

/// Populate CPU, memory, and timestamp telemetry on `candidate` from a
/// `lifecycle.resources` JSON object (as produced by [`crate::cloud_resources::observe`]).
///
/// Expected shape:
/// `{"v":1,"cpu":{"cores":N,"usage":0.0..1.0|null},"memory":{"totalBytes":N,"availableBytes":N}|null,"observedAt":<ms>}`.
pub fn apply_lifecycle_resources(candidate: &mut FleetHostCandidate, resources: &Value) {
    if let Some(cpu) = resources.get("cpu").and_then(Value::as_object) {
        if let Some(cores) = cpu.get("cores").and_then(Value::as_u64) {
            candidate.cores = u32::try_from(cores).unwrap_or(u32::MAX);
        }
        if let Some(usage) = cpu.get("usage").and_then(Value::as_f64) {
            candidate.cpu_usage = Some(usage.clamp(0.0, 1.0));
        } else if cpu.get("usage").is_some_and(Value::is_null) {
            // `cloud_resources::observe` returns `usage: null` on the first reading
            // before a delta tick exists. It counts as idle, and is not shown as 0%.
            candidate.cpu_usage = None;
        }
    }

    if let Some(mem) = resources.get("memory").and_then(Value::as_object) {
        if let Some(total) = mem.get("totalBytes").and_then(Value::as_u64) {
            candidate.mem_total_bytes = total;
        }
        if let Some(avail) = mem.get("availableBytes").and_then(Value::as_u64) {
            candidate.mem_available_bytes = avail;
        }
    }

    if let Some(observed) = resources.get("observedAt").and_then(Value::as_u64) {
        candidate.observed_at_ms = Some(observed);
    } else if let Some(observed) = resources.get("observedAt").and_then(Value::as_i64) {
        if observed > 0 {
            candidate.observed_at_ms = Some(observed as u64);
        }
    }
}

/// Build a local [`FleetHostCandidate`] directly from [`crate::cloud_resources::observe`].
pub fn local_candidate_from_resources(
    root: &Path,
    label: impl Into<String>,
    active_turns: u32,
    available_agents: Vec<String>,
) -> FleetHostCandidate {
    let observed = crate::cloud_resources::observe(root);
    let mut candidate = FleetHostCandidate {
        host_id: "local".to_string(),
        target_token: "local".to_string(),
        kind: FleetHostKind::Local,
        label: label.into(),
        online: true,
        route: FleetRouteKind::Loopback,
        cores: 0,
        cpu_usage: None,
        mem_total_bytes: 0,
        mem_available_bytes: 0,
        active_turns,
        available_agents,
        observed_at_ms: None,
        weight: 1.0,
    };
    apply_lifecycle_resources(&mut candidate, &observed);
    candidate
}

fn host_supports_agent(candidate: &FleetHostCandidate, required_agent: &str) -> bool {
    let wanted = required_agent.trim();
    if wanted.is_empty() {
        return true;
    }
    candidate
        .available_agents
        .iter()
        .any(|agent| agent.trim().eq_ignore_ascii_case(wanted))
}

fn evaluate_candidate(
    candidate: &FleetHostCandidate,
    now_ms: u64,
    required_agent: Option<&str>,
) -> FleetHostEvaluation {
    let reject = |reason: String| FleetHostEvaluation {
        candidate: candidate.clone(),
        eligible: false,
        rejection_reason: Some(reason.clone()),
        score: None,
        explanation: reason,
    };

    if !candidate.online {
        return reject("It is offline".to_string());
    }

    let Some(observed_at) = candidate.observed_at_ms else {
        return reject("It did not say how busy it is".to_string());
    };

    let age_ms = now_ms.saturating_sub(observed_at);
    if age_ms > TELEMETRY_STALE_AFTER_MS {
        return reject(format!("It was last heard from {} seconds ago", age_ms / 1000));
    }

    if let Some(req) = required_agent.map(str::trim).filter(|s| !s.is_empty()) {
        if !host_supports_agent(candidate, req) {
            return reject(format!("{req} is not available there"));
        }
    }

    if candidate.cores == 0 {
        return reject("It did not say how busy it is".to_string());
    }

    let cpu_usage = candidate.cpu_usage.unwrap_or(0.0);
    if !cpu_usage.is_finite() || !(0.0..MAX_CPU_USAGE).contains(&cpu_usage)
    {
        return reject(format!(
            "Its processor is full ({:.0}%)",
            (cpu_usage * 100.0).clamp(0.0, 100.0)
        ));
    }

    if candidate.mem_total_bytes == 0 {
        let why = "It did not say how much memory it has";
        // The computer in front of the person works without the figure. It comes after every device that gives one.
        if candidate.kind == FleetHostKind::Local {
            return FleetHostEvaluation {
                candidate: candidate.clone(),
                eligible: true,
                rejection_reason: None,
                score: Some(0.0),
                explanation: why.to_string(),
            };
        }
        return reject(why.to_string());
    }

    let free_mem_ratio = (candidate.mem_available_bytes as f64) / (candidate.mem_total_bytes as f64);
    if !free_mem_ratio.is_finite() || free_mem_ratio <= MIN_FREE_MEM_RATIO {
        return reject(format!(
            "Its memory is full ({:.0}% free)",
            (free_mem_ratio * 100.0).clamp(0.0, 100.0)
        ));
    }

    if !candidate.weight.is_finite() || candidate.weight <= 0.0 {
        return reject("Host placement weight must be positive".to_string());
    }

    let avail_mem_gb = (candidate.mem_available_bytes as f64) / BYTES_PER_GIB;
    let route_bonus = candidate.route.preference_bonus();
    let concurrency_divisor = 1.0 + (candidate.active_turns as f64) * 0.25;
    let score = candidate.weight
        * (candidate.cores as f64)
        * (1.0 - cpu_usage)
        * avail_mem_gb
        * route_bonus
        / concurrency_divisor;

    if !score.is_finite() || score <= 0.0 {
        return reject("Host produced non-positive placement score".to_string());
    }

    let busy = candidate.cpu_usage.map(|usage| format!("{:.0}% CPU, ", usage * 100.0)).unwrap_or_default();
    let working = if candidate.active_turns > 0 { format!(", {} at work", candidate.active_turns) } else { String::new() };
    let explanation = format!("{} cores, {busy}{avail_mem_gb:.1} GB memory free{working}", candidate.cores);

    FleetHostEvaluation {
        candidate: candidate.clone(),
        eligible: true,
        rejection_reason: None,
        score: Some(score),
        explanation,
    }
}

fn compare_evaluations(a: &FleetHostEvaluation, b: &FleetHostEvaluation) -> Ordering {
    match (a.eligible, b.eligible) {
        (true, false) => return Ordering::Less,
        (false, true) => return Ordering::Greater,
        (true, true) => {
            let sa = a.score.unwrap_or(0.0);
            let sb = b.score.unwrap_or(0.0);
            if (sa - sb).abs() > SCORE_TIE_EPSILON {
                return sb.partial_cmp(&sa).unwrap_or(Ordering::Equal);
            }
        }
        (false, false) => {}
    }

    a.candidate
        .route
        .route_rank()
        .cmp(&b.candidate.route.route_rank())
        .then_with(|| a.candidate.host_id.cmp(&b.candidate.host_id))
        .then_with(|| a.candidate.target_token.cmp(&b.candidate.target_token))
}

/// Score, filter, and deterministically rank fleet host candidates for `"auto"` placement.
///
/// Rejection rules:
/// - offline hosts
/// - missing or stale telemetry (`now_ms.saturating_sub(observed_at_ms) > 30_000`)
/// - hosts other than this computer that do not say how much memory they have
/// - overloaded hosts (`cpu_usage >= 0.95` or `mem_available_bytes / mem_total_bytes <= 0.05`)
/// - missing `required_agent` (case-insensitive match against `available_agents`)
///
/// Formula for eligible hosts:
/// `weight * cores * (1.0 - cpu_usage) * avail_mem_gb * route_bonus / (1.0 + active_turns * 0.25)`
/// with deterministic tie-breaking by route rank (`loopback < lan < tailnet < ssh-tunnel < relay`)
/// and then `host_id`.
pub fn choose_best_fleet_host(
    candidates: &[FleetHostCandidate],
    now_ms: u64,
    required_agent: Option<&str>,
) -> FleetPlacementPreview {
    let mut evaluated: Vec<FleetHostEvaluation> = candidates
        .iter()
        .map(|candidate| evaluate_candidate(candidate, now_ms, required_agent))
        .collect();

    evaluated.sort_by(compare_evaluations);

    if let Some(best) = evaluated.first().filter(|e| e.eligible) {
        let explanation = format!(
            "Selected {} ({}) — {}",
            best.candidate.label, best.candidate.target_token, best.explanation
        );
        FleetPlacementPreview {
            recommended_target: Some(best.candidate.target_token.clone()),
            recommended_host_id: Some(best.candidate.host_id.clone()),
            explanation,
            candidates: evaluated,
            computed_at_ms: now_ms,
        }
    } else {
        let explanation = if evaluated.is_empty() {
            "No device is known.".to_string()
        } else {
            let agent = required_agent.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("an agent");
            // Why, for each: that is what tells the person which one to open or free.
            let why: Vec<String> = evaluated
                .iter()
                .map(|host| format!("{}: {}", host.candidate.label, host.explanation))
                .collect();
            format!("No device can run {agent} now. {}.", why.join(". "))
        };
        FleetPlacementPreview {
            recommended_target: None,
            recommended_host_id: None,
            explanation,
            candidates: evaluated,
            computed_at_ms: now_ms,
        }
    }
}
