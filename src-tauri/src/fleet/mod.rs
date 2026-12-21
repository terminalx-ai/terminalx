//! Fleet Load-Balanced Placement, Cross-Device Swarm Relay & Live Session Handoff (Phase 4).
//!
//! Pure-Rust backend compatible with both the Desktop app (`desktop` feature) and
//! headless `terminalx-serve` (`--no-default-features`):
//! - [`placement`]: deterministic telemetry-driven fleet placement scorer consuming
//!   `lifecycle.resources` snapshots (`cpu`, `memory`, `observedAt`) and route quality.
//! - [`swarm_relay`]: cross-device Swarm worker dispatcher and turn-completion relay
//!   over `machine.*` (paired/SSH) and `cloud.*` (Cloud VM) RPC transports.
//! - [`handoff`]: 1-click live cross-device session handoff orchestrating source-tab
//!   fencing, fingerprinted workspace + scrubbed session-artifact transfer with fail-closed
//!   anti-clobber protection, and automatic destination continuation.

pub mod handoff;
pub mod placement;
pub mod swarm_relay;

#[cfg(test)]
mod tests;

pub use handoff::{
    apply_transfer_payload_to_path, build_continuation_prompt, DestinationSessionLaunchRequest,
    DestinationSessionLaunchResult, DeviceHandoffRequest, DeviceHandoffResult, FenceState,
    HandoffApplyOutcome, HandoffArtifactPaths, HandoffContextMode, HandoffDestinationDriver,
    HandoffStatus, HandoffTransferPayload, ResolvedHandoffTarget, SessionFence,
    SessionFenceRegistry, SessionHandoffEngine,
};
pub use placement::{
    apply_lifecycle_resources, choose_best_fleet_host, local_candidate_from_resources,
    FleetHostCandidate, FleetHostEvaluation, FleetHostKind, FleetPlacementPreview, FleetRouteKind,
    MAX_CPU_USAGE, MIN_FREE_MEM_RATIO, TELEMETRY_STALE_AFTER_MS,
};
pub use swarm_relay::{
    FleetSwarmRelay, InMemoryMultiHostTransport, ProductionHostRpcTransport, RelayedTurnResult,
    RemoteBoardContext, RemoteHostRpcTransport, RemoteRpcTargetKind, RemoteWorkerBinding,
    RemoteWorkerRoute, RemoteWorkerSpawnInput, SimulatedRemoteTab,
};
