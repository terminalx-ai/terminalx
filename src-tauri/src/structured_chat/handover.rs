//! In-place Unix `exec()` handover for live structured stdio agents.
//!
//! Exports adoptable live structured provider handles (child PID, raw stdio
//! pipe FDs, `ProviderRelaySpool` cursor & unacknowledged events, pending
//! runtime requests, and protocol state) across runtime replacement, and
//! re-attaches them cleanly on startup.
//!
//! Security invariant: structured sessions carrying injected credential
//! redaction snapshots or active credential handles are never eligible for
//! handover and remain in `unadoptable()` so redaction state is never lost.
//!
//! Forward compatibility: if a newer or unknown structured-agent record version
//! or payload schema is encountered after `exec()`, the decoder never kills the
//! child mid-turn — it transitions that child into `drain_only` mode, draining
//! its inherited stdio pipes to EOF and reaping it safely.

#[cfg(unix)]
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::os::fd::{OwnedFd, RawFd};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(unix)]
use crate::structured_chat::acp::AcpProtocolSnapshot;
#[cfg(unix)]
use crate::structured_chat::claude_stdio::ClaudeParserSnapshot;
#[cfg(unix)]
use crate::structured_chat::codex_pool::{CodexPoolKey, CodexProtocolSnapshot, CodexServerSnapshot};
#[cfg(unix)]
use crate::structured_chat::pi_rpc::PiProtocolSnapshot;
#[cfg(unix)]
use crate::structured_chat::provider::{DrainOnlyHandle, FrozenStdioPipes, StructuredSessionConfig};
#[cfg(unix)]
use crate::structured_chat::relay_spool::SpoolHandoverSnapshot;
#[cfg(unix)]
use crate::structured_chat::runtime_request::RuntimeRequest;

/// Current structured-agent handover envelope schema version written by this build.
pub const STRUCTURED_RECORD_VERSION: u32 = 1;

#[cfg(unix)]
mod base64_bytes {
    use base64::Engine as _;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(value: &[u8], serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(value))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<u8>, D::Error> {
        let encoded = String::deserialize(deserializer)?;
        base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(serde::de::Error::custom)
    }
}

/// Inherited Unix stdio pipe descriptors for a live structured agent child.
#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredPipeFds {
    pub pid: u32,
    pub stdin_fd: RawFd,
    pub stdout_fd: RawFd,
    pub stderr_fd: RawFd,
}

/// Forward-compatible handover envelope for a pooled `codex app-server` child.
///
/// The top-level fields (`version`, `server_id`, `pipes`) are fixed across
/// versions so an older runtime encountering a newer schema can still extract
/// the inherited pipe FDs and enter `drain_only` mode without killing the child.
#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredCodexServerEnvelope {
    pub version: u32,
    pub server_id: u64,
    pub pipes: StructuredPipeFds,
    #[serde(default)]
    pub payload: Value,
}

/// Version 1 payload for a pooled `codex app-server` child.
#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredCodexServerPayloadV1 {
    pub server: CodexServerSnapshot,
    #[serde(default, with = "base64_bytes")]
    pub pending_stdout: Vec<u8>,
    #[serde(default, with = "base64_bytes")]
    pub stderr_tail: Vec<u8>,
}

/// Forward-compatible handover envelope for a live structured chat session.
///
/// The top-level fields (`version`, `session_id`, `tab_id`, `session_key`,
/// `provider`, `pipes`) remain stable across versions so an unrecognized
/// `version` or `payload` falls back cleanly to `drain_only` mode instead of
/// failing deserialization or terminating an in-flight turn.
#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredAgentEnvelope {
    pub version: u32,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub tab_id: String,
    #[serde(default)]
    pub session_key: String,
    #[serde(default)]
    pub provider: String,
    /// Present for dedicated-process structured agents (Claude, Pi, ACP) and
    /// any standalone future provider. `None` when multiplexed on a pooled
    /// Codex server listed in `structured_codex_servers`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pipes: Option<StructuredPipeFds>,
    #[serde(default)]
    pub payload: Value,
}

/// Version 1 payload for a live structured chat session.
#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredAgentPayloadV1 {
    pub config: StructuredSessionConfig,
    pub spool: SpoolHandoverSnapshot,
    #[serde(default)]
    pub pending_requests: Vec<RuntimeRequest>,
    #[serde(default)]
    pub active_turn: bool,
    #[serde(default, with = "base64_bytes")]
    pub pending_stdout: Vec<u8>,
    #[serde(default, with = "base64_bytes")]
    pub stderr_tail: Vec<u8>,
    pub driver: StructuredDriverPayloadV1,
}

/// Provider-specific version 1 protocol state carried in [`StructuredAgentPayloadV1`].
#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StructuredDriverPayloadV1 {
    Claude {
        parser: Box<ClaudeParserSnapshot>,
    },
    Pi {
        protocol: PiProtocolSnapshot,
    },
    Acp {
        protocol: Box<AcpProtocolSnapshot>,
    },
    PooledCodex {
        server_id: u64,
        pool_key: CodexPoolKey,
        protocol: Box<CodexProtocolSnapshot>,
    },
}

/// Result of decoding a [`StructuredCodexServerEnvelope`].
#[cfg(unix)]
#[derive(Debug)]
pub enum DecodedCodexServer {
    V1(Box<StructuredCodexServerPayloadV1>),
    DrainOnly { reason: String },
}

/// Decode a pooled Codex server envelope with forward-compatible `drain_only` fallback.
#[cfg(unix)]
pub fn decode_codex_server_envelope(
    envelope: &StructuredCodexServerEnvelope,
) -> DecodedCodexServer {
    if envelope.version != STRUCTURED_RECORD_VERSION {
        return DecodedCodexServer::DrainOnly {
            reason: format!(
                "unsupported structured codex server handover version {} (supported: {})",
                envelope.version, STRUCTURED_RECORD_VERSION
            ),
        };
    }
    match serde_json::from_value::<StructuredCodexServerPayloadV1>(envelope.payload.clone()) {
        Ok(payload) => DecodedCodexServer::V1(Box::new(payload)),
        Err(err) => DecodedCodexServer::DrainOnly {
            reason: format!("incompatible structured codex server handover payload: {err}"),
        },
    }
}

/// Result of decoding a [`StructuredAgentEnvelope`].
#[cfg(unix)]
#[derive(Debug)]
pub enum DecodedStructuredAgent {
    V1(Box<StructuredAgentPayloadV1>),
    DrainOnly { reason: String },
}

/// Decode a structured agent envelope with forward-compatible `drain_only` fallback.
#[cfg(unix)]
pub fn decode_agent_envelope(envelope: &StructuredAgentEnvelope) -> DecodedStructuredAgent {
    if envelope.version != STRUCTURED_RECORD_VERSION {
        return DecodedStructuredAgent::DrainOnly {
            reason: format!(
                "unsupported structured agent handover version {} (supported: {})",
                envelope.version, STRUCTURED_RECORD_VERSION
            ),
        };
    }
    match serde_json::from_value::<StructuredAgentPayloadV1>(envelope.payload.clone()) {
        Ok(payload) => DecodedStructuredAgent::V1(Box::new(payload)),
        Err(err) => DecodedStructuredAgent::DrainOnly {
            reason: format!("incompatible structured agent handover payload: {err}"),
        },
    }
}

/// Returns whether a structured agent envelope can be fully adopted (as opposed
/// to falling back to `drain_only` mode), given the set of adoptable pooled
/// Codex server IDs.
#[cfg(unix)]
pub fn is_envelope_adoptable(
    envelope: &StructuredAgentEnvelope,
    adoptable_codex_servers: &HashSet<u64>,
) -> bool {
    match decode_agent_envelope(envelope) {
        DecodedStructuredAgent::V1(payload) => match &payload.driver {
            StructuredDriverPayloadV1::PooledCodex { server_id, .. } => {
                adoptable_codex_servers.contains(server_id)
            }
            StructuredDriverPayloadV1::Claude { .. }
            | StructuredDriverPayloadV1::Pi { .. }
            | StructuredDriverPayloadV1::Acp { .. } => envelope.pipes.is_some(),
        },
        DecodedStructuredAgent::DrainOnly { .. } => false,
    }
}

/// Frozen live driver handles captured from [`crate::structured_chat::provider::StructuredProvider::freeze_for_handover`].
#[cfg(unix)]
pub enum FrozenProviderDriver {
    Claude {
        pipes: FrozenStdioPipes,
        parser: Box<ClaudeParserSnapshot>,
    },
    Pi {
        pipes: FrozenStdioPipes,
        protocol: PiProtocolSnapshot,
    },
    Acp {
        pipes: FrozenStdioPipes,
        protocol: Box<AcpProtocolSnapshot>,
    },
    PooledCodex {
        server_id: u64,
        pool_key: CodexPoolKey,
        protocol: Box<CodexProtocolSnapshot>,
    },
}

/// One frozen pooled Codex server captured during handover preparation.
#[cfg(unix)]
pub struct FrozenCodexServer {
    pub server_id: u64,
    pub pipes: FrozenStdioPipes,
    pub snapshot: CodexServerSnapshot,
}

/// One frozen structured chat session captured during handover preparation.
#[cfg(unix)]
pub struct FrozenStructuredSession {
    pub session_id: String,
    pub tab_id: String,
    pub session_key: String,
    pub provider: String,
    pub config: StructuredSessionConfig,
    pub spool: SpoolHandoverSnapshot,
    pub pending_requests: Vec<RuntimeRequest>,
    pub active_turn: bool,
    pub driver: FrozenProviderDriver,
}

/// Complete set of frozen live structured agents and pooled servers ready for
/// serialization into the runtime handover record.
#[cfg(unix)]
#[derive(Default)]
pub struct FrozenStructuredRuntime {
    pub codex_servers: Vec<FrozenCodexServer>,
    pub sessions: Vec<FrozenStructuredSession>,
}

#[cfg(unix)]
impl FrozenStructuredRuntime {
    /// Convert owned pipe descriptors into serializable envelopes, passing each
    /// [`OwnedFd`] to `keep` so `O_CLOEXEC` is cleared atomically only right
    /// before `exec()`.
    pub fn into_envelopes(
        self,
        mut keep: impl FnMut(OwnedFd) -> RawFd,
    ) -> anyhow::Result<(
        Vec<StructuredCodexServerEnvelope>,
        Vec<StructuredAgentEnvelope>,
    )> {
        let mut servers = Vec::with_capacity(self.codex_servers.len());
        for srv in self.codex_servers {
            let pipes = StructuredPipeFds {
                pid: srv.pipes.pid,
                stdin_fd: keep(srv.pipes.stdin),
                stdout_fd: keep(srv.pipes.stdout),
                stderr_fd: keep(srv.pipes.stderr),
            };
            let payload = serde_json::to_value(StructuredCodexServerPayloadV1 {
                server: srv.snapshot,
                pending_stdout: srv.pipes.pending_stdout,
                stderr_tail: srv.pipes.stderr_tail,
            })?;
            servers.push(StructuredCodexServerEnvelope {
                version: STRUCTURED_RECORD_VERSION,
                server_id: srv.server_id,
                pipes,
                payload,
            });
        }

        let mut sessions = Vec::with_capacity(self.sessions.len());
        for sess in self.sessions {
            let (pipes, pending_stdout, stderr_tail, driver) = match sess.driver {
                FrozenProviderDriver::Claude { pipes, parser } => (
                    Some(StructuredPipeFds {
                        pid: pipes.pid,
                        stdin_fd: keep(pipes.stdin),
                        stdout_fd: keep(pipes.stdout),
                        stderr_fd: keep(pipes.stderr),
                    }),
                    pipes.pending_stdout,
                    pipes.stderr_tail,
                    StructuredDriverPayloadV1::Claude { parser },
                ),
                FrozenProviderDriver::Pi { pipes, protocol } => (
                    Some(StructuredPipeFds {
                        pid: pipes.pid,
                        stdin_fd: keep(pipes.stdin),
                        stdout_fd: keep(pipes.stdout),
                        stderr_fd: keep(pipes.stderr),
                    }),
                    pipes.pending_stdout,
                    pipes.stderr_tail,
                    StructuredDriverPayloadV1::Pi { protocol },
                ),
                FrozenProviderDriver::Acp { pipes, protocol } => (
                    Some(StructuredPipeFds {
                        pid: pipes.pid,
                        stdin_fd: keep(pipes.stdin),
                        stdout_fd: keep(pipes.stdout),
                        stderr_fd: keep(pipes.stderr),
                    }),
                    pipes.pending_stdout,
                    pipes.stderr_tail,
                    StructuredDriverPayloadV1::Acp { protocol },
                ),
                FrozenProviderDriver::PooledCodex {
                    server_id,
                    pool_key,
                    protocol,
                } => (
                    None,
                    Vec::new(),
                    Vec::new(),
                    StructuredDriverPayloadV1::PooledCodex {
                        server_id,
                        pool_key,
                        protocol,
                    },
                ),
            };
            let payload = serde_json::to_value(StructuredAgentPayloadV1 {
                config: sess.config,
                spool: sess.spool,
                pending_requests: sess.pending_requests,
                active_turn: sess.active_turn,
                pending_stdout,
                stderr_tail,
                driver,
            })?;
            sessions.push(StructuredAgentEnvelope {
                version: STRUCTURED_RECORD_VERSION,
                session_id: sess.session_id,
                tab_id: sess.tab_id,
                session_key: sess.session_key,
                provider: sess.provider,
                pipes,
                payload,
            });
        }

        Ok((servers, sessions))
    }
}

/// Summary returned after adopting handed-over structured agents on startup.
#[cfg(unix)]
#[derive(Default)]
pub struct StructuredAdoptionReport {
    /// Session keys (`session_id:tab_id`) fully re-attached to live drivers.
    pub adopted_sessions: HashSet<String>,
    /// Session keys whose inherited child pipes entered forward-compatible `drain_only` mode.
    pub drained_sessions: HashMap<String, DrainOnlyHandle>,
    /// Pooled Codex servers that entered forward-compatible `drain_only` mode.
    pub drained_servers: Vec<DrainOnlyHandle>,
}

/// Safe non-Unix capability marker: Windows does not support POSIX `exec()` FD inheritance.
#[cfg(not(unix))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredHandoverSupport {
    pub supported: bool,
    pub record_version: u32,
}

#[cfg(not(unix))]
pub fn structured_handover_support() -> StructuredHandoverSupport {
    StructuredHandoverSupport {
        supported: false,
        record_version: STRUCTURED_RECORD_VERSION,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use serde_json::json;

    use crate::enterprise_secrets::{
        current_unix_ms, ApprovedSecretHandleStore, ChildEnvInjection, RedactedSecret,
    };
    use crate::structured_chat::provider::{ProviderKind, StructuredEvent, StructuredSessionConfig};
    use crate::structured_chat::StructuredChatEngine;

    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn write_exec_script(dir: &tempfile::TempDir, name: &str, body: &str) -> PathBuf {
        let path = dir.path().join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn base_config(
        session_id: &str,
        tab_id: &str,
        provider: ProviderKind,
        cwd: PathBuf,
        binary: PathBuf,
    ) -> StructuredSessionConfig {
        StructuredSessionConfig {
            session_id: session_id.into(),
            tab_id: tab_id.into(),
            provider,
            cwd,
            binary: Some(binary),
            model: None,
            effort: None,
            permission_mode: Some("default".into()),
            provider_session_id: None,
            account_key: "local".into(),
            env: BTreeMap::new(),
            extra_args: Vec::new(),
            ollama: None,
            custom_route: None,
            auth_method: None,
            api_key: None,
            gcp_project: None,
            gcp_location: None,
            system_prompt_append: None,
            mcp_servers: Vec::new(),
        }
    }

    #[test]
    fn structured_agent_handover_preserves_real_child_fds_and_replays_spool_without_loss() {
        let dir = tempfile::tempdir().unwrap();
        let gate = dir.path().join("release_mid_turn");
        let script = write_exec_script(
            &dir,
            "fake-claude",
            &format!(
                r#"printf '%s\n' '{{"type":"system","subtype":"init","session_id":"cl-handover-1","model":"test-model"}}'
printf '%s\n' '{{"type":"stream_event","event":{{"type":"message_start"}}}}'
printf '%s\n' '{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":"before-1 "}}}}}}'
printf '%s\n' '{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":"before-2 "}}}}}}'
while [ ! -f "{gate}" ]; do sleep 0.02; done
printf '%s\n' '{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":"during-handover "}}}}}}'
printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"result":"done-1"}}'
while IFS= read -r line; do
  printf '%s\n' '{{"type":"stream_event","event":{{"type":"message_start"}}}}'
  printf '%s\n' '{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":"post-handover-reply"}}}}}}'
  printf '%s\n' '{{"type":"result","subtype":"success","is_error":false,"result":"done-2"}}'
  exit 0
done"#,
                gate = gate.display()
            ),
        );

        let old_engine = StructuredChatEngine::new();
        let cfg = base_config(
            "sess-1",
            "tab-1",
            ProviderKind::Claude,
            dir.path().to_path_buf(),
            script,
        );
        old_engine.start_session(cfg, None).unwrap();

        wait_for("pre-handover deltas to arrive in spool", || {
            old_engine
                .replay_events("sess-1", "tab-1", 0, None)
                .events
                .iter()
                .any(|e| matches!(&e.event, StructuredEvent::TokenDelta { text, .. } if text == "before-2 "))
        });

        let original_pids = old_engine.live_pids();
        assert_eq!(original_pids.len(), 1);
        let child_pid = original_pids[0];

        // Ack the first event (TurnStarted), leaving before-1 and before-2 unacked in spool.
        let pre_replay = old_engine.replay_events("sess-1", "tab-1", 0, Some(1));
        let pre_head = pre_replay.head_seq;
        assert!(pre_head >= 3);

        // Freeze and serialize handover envelopes.
        let frozen = old_engine
            .freeze_for_handover(Duration::from_secs(5))
            .expect("freeze structured agent");
        let mut owned_fds: HashMap<RawFd, OwnedFd> = HashMap::new();
        let (srv_envs, agent_envs) = frozen
            .into_envelopes(|fd| {
                let raw = fd.as_raw_fd();
                owned_fds.insert(raw, fd);
                raw
            })
            .unwrap();
        assert!(srv_envs.is_empty());
        assert_eq!(agent_envs.len(), 1);
        assert_eq!(agent_envs[0].version, STRUCTURED_RECORD_VERSION);

        let serialized = serde_json::to_string(&agent_envs).unwrap();
        let deserialized: Vec<StructuredAgentEnvelope> = serde_json::from_str(&serialized).unwrap();

        // Trigger output from the child WHILE frozen — old_engine must not consume it.
        std::fs::write(&gate, b"go").unwrap();
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(
            old_engine.replay_events("sess-1", "tab-1", 0, None).head_seq,
            pre_head,
            "frozen old engine must not read bytes while handing over"
        );

        // Adopt into a brand new engine.
        let new_engine = StructuredChatEngine::new();
        let observed = Arc::new(Mutex::new(Vec::<StructuredEvent>::new()));
        let observed_cb = Arc::clone(&observed);
        let report = new_engine
            .adopt_from_handover(
                srv_envs,
                deserialized,
                |fd| {
                    owned_fds
                        .remove(&fd)
                        .ok_or_else(|| anyhow::anyhow!("missing fd {fd}"))
                },
                |_sid, _tid| {
                    let sink = Arc::clone(&observed_cb);
                    Some(Arc::new(move |spooled| {
                        sink.lock().unwrap().push(spooled.event.clone());
                    }))
                },
            )
            .unwrap();
        assert!(report.adopted_sessions.contains("sess-1:tab-1"));
        assert!(report.drained_sessions.is_empty());
        assert_eq!(new_engine.live_pids(), vec![child_pid]);

        wait_for("in-flight during-handover delta and completion", || {
            new_engine
                .replay_events("sess-1", "tab-1", 1, None)
                .events
                .iter()
                .any(|e| matches!(&e.event, StructuredEvent::TurnCompleted { .. }))
        });

        let replay = new_engine.replay_events("sess-1", "tab-1", 1, None);
        assert!(!replay.gap_detected);
        let deltas: Vec<String> = replay
            .events
            .iter()
            .filter_map(|e| match &e.event {
                StructuredEvent::TokenDelta { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(deltas, vec!["before-1 ", "before-2 ", "during-handover "]);

        // Send a second prompt over the inherited stdin pipe to the SAME child process.
        new_engine
            .send_prompt("sess-1", "tab-1", "follow up after handover")
            .unwrap();
        wait_for("post-handover reply over inherited stdin", || {
            observed
                .lock()
                .unwrap()
                .iter()
                .any(|ev| matches!(ev, StructuredEvent::TokenDelta { text, .. } if text == "post-handover-reply"))
        });

        wait_for("adopted child to exit cleanly after second turn", || {
            !new_engine.is_alive("sess-1", "tab-1")
        });
        // In a real exec() the old runtime threads vanish with the old process image.
        std::mem::forget(old_engine);
    }

    #[test]
    fn structured_agent_handover_preserves_pooled_codex_server_across_exec() {
        let dir = tempfile::tempdir().unwrap();
        let script = write_exec_script(
            &dir,
            "fake-codex",
            r#"while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\n' '{"id":1,"result":{"serverInfo":{"name":"fake-codex"}}}'
      ;;
    *'"method":"thread/start"'*)
      req_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"id":%s,"result":{"thread":{"id":"th-handover-1"},"model":"codex-test"}}\n' "$req_id"
      ;;
    *'"method":"turn/start"'*)
      req_id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"id":%s,"result":{"turn":{"id":"turn-after-exec"}}}\n' "$req_id"
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"th-handover-1","turn":{"id":"turn-after-exec"}}}'
      printf '%s\n' '{"method":"item/agentMessage/delta","params":{"threadId":"th-handover-1","itemId":"m1","delta":"codex-survived"}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"th-handover-1","turn":{"id":"turn-after-exec","status":"completed"}}}'
      exit 0
      ;;
  esac
done"#,
        );

        let old_engine = StructuredChatEngine::new();
        let cfg = base_config(
            "sess-codex",
            "tab-codex",
            ProviderKind::Codex,
            dir.path().to_path_buf(),
            script,
        );
        old_engine.start_session(cfg, None).unwrap();

        wait_for("codex thread to open before handover", || {
            old_engine
                .replay_events("sess-codex", "tab-codex", 0, None)
                .events
                .iter()
                .any(|e| matches!(&e.event, StructuredEvent::TurnStarted { provider_session_id: Some(id), .. } if id == "th-handover-1"))
        });

        let pids = old_engine.live_pids();
        assert_eq!(pids.len(), 1);
        let server_pid = pids[0];

        let frozen = old_engine
            .freeze_for_handover(Duration::from_secs(5))
            .expect("freeze pooled codex server");
        let mut owned_fds: HashMap<RawFd, OwnedFd> = HashMap::new();
        let (srv_envs, agent_envs) = frozen
            .into_envelopes(|fd| {
                let raw = fd.as_raw_fd();
                owned_fds.insert(raw, fd);
                raw
            })
            .unwrap();
        assert_eq!(srv_envs.len(), 1);
        assert_eq!(agent_envs.len(), 1);
        assert!(agent_envs[0].pipes.is_none());

        let srv_wire = serde_json::to_string(&srv_envs).unwrap();
        let agent_wire = serde_json::to_string(&agent_envs).unwrap();
        let srv_decoded: Vec<StructuredCodexServerEnvelope> =
            serde_json::from_str(&srv_wire).unwrap();
        let agent_decoded: Vec<StructuredAgentEnvelope> =
            serde_json::from_str(&agent_wire).unwrap();

        let new_engine = StructuredChatEngine::new();
        let report = new_engine
            .adopt_from_handover(
                srv_decoded,
                agent_decoded,
                |fd| {
                    owned_fds
                        .remove(&fd)
                        .ok_or_else(|| anyhow::anyhow!("missing fd {fd}"))
                },
                |_sid, _tid| None,
            )
            .unwrap();
        assert!(report.adopted_sessions.contains("sess-codex:tab-codex"));
        assert_eq!(new_engine.live_pids(), vec![server_pid]);

        new_engine
            .send_prompt("sess-codex", "tab-codex", "hello after exec")
            .unwrap();
        wait_for("codex response over adopted pooled server", || {
            new_engine
                .replay_events("sess-codex", "tab-codex", 0, None)
                .events
                .iter()
                .any(|e| matches!(&e.event, StructuredEvent::TokenDelta { text, .. } if text == "codex-survived"))
        });
        wait_for("codex server exit", || {
            !new_engine.is_alive("sess-codex", "tab-codex")
        });
        std::mem::forget(old_engine);
    }

    #[test]
    fn forward_compatible_drain_only_drains_unknown_version_child_to_eof_without_killing_it() {
        let dir = tempfile::tempdir().unwrap();
        let script = write_exec_script(
            &dir,
            "future-agent",
            r#"echo "future-stdout-line-1"
echo "future-stderr-line-1" >&2
sleep 0.08
echo "future-stdout-line-2"
exit 42"#,
        );

        let mut child = std::process::Command::new(&script)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let stdin_fd: OwnedFd = child.stdin.take().unwrap().into();
        let stdout_fd: OwnedFd = child.stdout.take().unwrap().into();
        let stderr_fd: OwnedFd = child.stderr.take().unwrap().into();
        // Detach `std::process::Child` so `drain_only` is the sole reaper (as after exec()).
        std::mem::forget(child);

        let mut owned_fds: HashMap<RawFd, OwnedFd> = HashMap::new();
        let stdin_raw = stdin_fd.as_raw_fd();
        let stdout_raw = stdout_fd.as_raw_fd();
        let stderr_raw = stderr_fd.as_raw_fd();
        owned_fds.insert(stdin_raw, stdin_fd);
        owned_fds.insert(stdout_raw, stdout_fd);
        owned_fds.insert(stderr_raw, stderr_fd);

        let future_envelope = StructuredAgentEnvelope {
            version: 999,
            session_id: "sess-future".into(),
            tab_id: "tab-future".into(),
            session_key: "sess-future:tab-future".into(),
            provider: "future-provider".into(),
            pipes: Some(StructuredPipeFds {
                pid,
                stdin_fd: stdin_raw,
                stdout_fd: stdout_raw,
                stderr_fd: stderr_raw,
            }),
            payload: json!({ "unknownFutureField": [1, 2, 3] }),
        };

        assert!(matches!(
            decode_agent_envelope(&future_envelope),
            DecodedStructuredAgent::DrainOnly { .. }
        ));
        assert!(!is_envelope_adoptable(&future_envelope, &HashSet::new()));

        // Incompatible payload under current version also falls back to drain_only.
        let bad_payload = StructuredAgentEnvelope {
            version: STRUCTURED_RECORD_VERSION,
            payload: json!({ "incompatible": true }),
            ..future_envelope.clone()
        };
        assert!(matches!(
            decode_agent_envelope(&bad_payload),
            DecodedStructuredAgent::DrainOnly { .. }
        ));

        let engine = StructuredChatEngine::new();
        let report = engine
            .adopt_from_handover(
                Vec::new(),
                vec![future_envelope],
                |fd| {
                    owned_fds
                        .remove(&fd)
                        .ok_or_else(|| anyhow::anyhow!("missing fd {fd}"))
                },
                |_sid, _tid| None,
            )
            .unwrap();

        assert!(report.adopted_sessions.is_empty());
        let handle = report
            .drained_sessions
            .get("sess-future:tab-future")
            .expect("unknown version enters drain_only mode");
        let outcome = handle
            .wait_timeout(Duration::from_secs(10))
            .expect("drain_only finishes and reaps child");
        assert_eq!(outcome.pid, pid);
        assert_eq!(
            outcome.exit_code,
            Some(42),
            "child must finish its turn naturally without being killed"
        );
        assert!(outcome.stdout_bytes > 0);
        assert!(outcome.stderr_bytes > 0);
        assert_eq!(engine.active_drain_count(), 0);
    }

    #[test]
    fn credential_bearing_structured_session_is_excluded_from_handover() {
        let dir = tempfile::tempdir().unwrap();
        let script = write_exec_script(
            &dir,
            "guarded-agent",
            r#"printf '%s\n' '{"type":"system","subtype":"init","session_id":"cl-sec-1"}'
sleep 30"#,
        );

        let store = Arc::new(ApprovedSecretHandleStore::new());
        let mut inj = ChildEnvInjection::new();
        inj.insert("API_TOKEN", RedactedSecret::new("super-sensitive-value-999"))
            .unwrap();
        let now = current_unix_ms();
        let meta = store.store_injection(
            "req-cred-1",
            "op://Vault/Item/credential",
            "API_TOKEN",
            "test-provider",
            inj,
            now,
            60_000,
        );
        store
            .bind_handle_to_scope(
                &meta.handle_id,
                "req-cred-1",
                "sess-guarded",
                Some("tab-guarded"),
                now,
            )
            .unwrap();

        let engine = StructuredChatEngine::with_secret_handles(Arc::clone(&store));
        assert!(engine.session_has_redaction_guard("sess-guarded", "tab-guarded"));
        assert!(!engine.session_has_redaction_guard("sess-plain", "tab-plain"));

        let cfg = base_config(
            "sess-guarded",
            "tab-guarded",
            ProviderKind::Claude,
            dir.path().to_path_buf(),
            script,
        );
        engine
            .start_session_with_secret_handles(cfg, vec![meta.handle_id], None)
            .unwrap();

        // Even after revoking active store handles, the running child retains
        // its injected env vars and in-memory redaction snapshot guard.
        store.revoke_all();
        assert!(engine.session_has_redaction_guard("sess-guarded", "tab-guarded"));

        let err = engine
            .freeze_for_handover(Duration::from_secs(2))
            .err()
            .expect("credential-scoped structured session must be refused by freeze_for_handover");
        assert!(
            err.to_string().contains("cannot be handed over"),
            "unexpected error: {err:#}"
        );

        engine.shutdown_all();
    }
}
