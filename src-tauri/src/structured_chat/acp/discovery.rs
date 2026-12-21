//! On-demand, cached dynamic model & thinking-level discovery for ACP harnesses
//! (Antigravity `agy acp`, OpenCode, Cursor, Grok, Gemini CLI, Copilot, etc.).
//!
//! Discovery runs only on explicit refresh or when the picker opens (never
//! during cold app boot), opens a disposable temp folder, performs
//! `initialize -> [authenticate] -> session/new`, extracts `configOptions`
//! (`model` + `thought_level`) via the harness's [`AcpDialect`], and retires
//! the child process immediately.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::structured_chat::acp::protocol::AcpProtocol;
use crate::structured_chat::acp::{build_acp_command, resolve_provider_binary};
use crate::structured_chat::provider::{
    DiscoveredModel, ProviderKind, StdioChild, StructuredEvent, StructuredSessionConfig,
};

const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);

struct CachedDiscovery {
    models: Vec<DiscoveredModel>,
    fetched_at: Instant,
    binary_stamp: Option<(PathBuf, u64)>,
}

static DISCOVERY_CACHE: OnceLock<Mutex<HashMap<String, CachedDiscovery>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, CachedDiscovery>> {
    DISCOVERY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn binary_stamp(provider: &ProviderKind) -> Option<(PathBuf, u64)> {
    let path = resolve_provider_binary(provider, None)?;
    let meta = std::fs::metadata(&path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some((path, mtime))
}

/// Return cached discovered models without spawning a child process.
pub fn cached_models(provider: &ProviderKind) -> Vec<DiscoveredModel> {
    let key = provider.as_str();
    let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.get(key).map(|c| c.models.clone()).unwrap_or_default()
}

/// Invalidate cached discovery for a provider (called after sign-in/sign-out or
/// auth config changes).
pub fn invalidate_cache(provider: &ProviderKind) {
    let mut guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(provider.as_str());
}

/// Discover live models & thinking levels from an ACP harness (or return a
/// fresh cached snapshot unless `force_refresh` is true).
pub fn discover_acp_models(
    provider: &ProviderKind,
    account_key: Option<&str>,
    auth_method: Option<&str>,
    api_key: Option<&str>,
    force_refresh: bool,
) -> anyhow::Result<Vec<DiscoveredModel>> {
    let stamp = binary_stamp(provider);
    let key = provider.as_str().to_string();

    if !force_refresh {
        let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get(&key) {
            if entry.fetched_at.elapsed() < CACHE_TTL && entry.binary_stamp == stamp {
                return Ok(entry.models.clone());
            }
        }
    }

    let Some((binary_path, _)) = stamp.clone() else {
        return Ok(Vec::new());
    };

    let tmp = tempfile::tempdir()?;
    let cfg = StructuredSessionConfig {
        session_id: "discovery".into(),
        tab_id: key.clone(),
        provider: provider.clone(),
        cwd: tmp.path().to_path_buf(),
        binary: Some(binary_path),
        model: None,
        effort: None,
        permission_mode: Some("default".into()),
        provider_session_id: None,
        fork_from: None,
        account_key: account_key.unwrap_or("local").to_string(),
        env: Default::default(),
        extra_args: Vec::new(),
        ollama: None,
        custom_route: None,
        auth_method: auth_method.map(str::to_owned),
        api_key: api_key.map(str::to_owned),
        gcp_project: None,
        gcp_location: None,
        system_prompt_append: None,
        mcp_servers: Vec::new(),
    };

    let models = run_acp_discovery_probe(&cfg, DISCOVERY_TIMEOUT)?;
    if !models.is_empty() {
        let mut guard = cache().lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(
            key,
            CachedDiscovery {
                models: models.clone(),
                fetched_at: Instant::now(),
                binary_stamp: stamp,
            },
        );
    }
    Ok(models)
}

/// Run a single short-lived ACP `initialize -> [authenticate] -> session/new`
/// probe against `config` and return any discovered models.
pub fn run_acp_discovery_probe(
    config: &StructuredSessionConfig,
    timeout: Duration,
) -> anyhow::Result<Vec<DiscoveredModel>> {
    let protocol = std::sync::Arc::new(Mutex::new(AcpProtocol::new(config)));
    let (done_tx, done_rx) = mpsc::channel::<Result<Vec<DiscoveredModel>, String>>();
    let done_tx = std::sync::Arc::new(Mutex::new(Some(done_tx)));
    let stdin_slot: std::sync::Arc<Mutex<Option<crate::structured_chat::provider::TimeoutStdin>>> =
        std::sync::Arc::new(Mutex::new(None));

    let cmd = build_acp_command(config);
    let (mut cmd, sandbox_guard) =
        crate::structured_chat::provider::wrap_command_with_os_sandbox(
            &config.cwd,
            cmd,
            config.provider.as_str(),
        )?;
    let proto_reader = std::sync::Arc::clone(&protocol);
    let stdin_reader = std::sync::Arc::clone(&stdin_slot);
    let tx_reader = std::sync::Arc::clone(&done_tx);
    let tx_exit = std::sync::Arc::clone(&done_tx);

    let child = StdioChild::spawn_paused_with_guard(
        &mut cmd,
        sandbox_guard,
        move |line| {
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                return;
            };
            let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
            let parsed = {
                let mut p = proto_reader.lock().unwrap_or_else(|e| e.into_inner());
                p.parse_frame(&value, now_ms)
            };
            if !parsed.outbound_frames.is_empty() {
                if let Some(stdin) = stdin_reader
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                {
                    for frame in parsed.outbound_frames {
                        let _ = stdin.write_json(&frame);
                    }
                }
            }
            for ev in parsed.events {
                match ev {
                    StructuredEvent::ConfigOptionsUpdated { models, .. } => {
                        if let Some(tx) = tx_reader.lock().unwrap_or_else(|e| e.into_inner()).take()
                        {
                            let _ = tx.send(Ok(models));
                        }
                    }
                    StructuredEvent::TurnStarted { .. } => {
                        let models = proto_reader
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .discovered_models()
                            .to_vec();
                        if let Some(tx) = tx_reader.lock().unwrap_or_else(|e| e.into_inner()).take()
                        {
                            let _ = tx.send(Ok(models));
                        }
                    }
                    StructuredEvent::AuthRequired { message, .. }
                    | StructuredEvent::TurnFailed { message, .. } => {
                        if let Some(tx) = tx_reader.lock().unwrap_or_else(|e| e.into_inner()).take()
                        {
                            let _ = tx.send(Err(message));
                        }
                    }
                    _ => {}
                }
            }
        },
        move |_code, stderr| {
            if let Some(tx) = tx_exit.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = tx.send(Err(if stderr.is_empty() {
                    "ACP discovery process exited before reporting models".to_string()
                } else {
                    stderr
                }));
            }
        },
    )?;

    *stdin_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(child.stdin.clone());
    child.resume_io();
    let init = protocol
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .build_initialize();
    child.stdin.write_json(&init)?;

    let result = match done_rx.recv_timeout(timeout) {
        Ok(Ok(models)) => Ok(models),
        Ok(Err(msg)) => Err(anyhow::anyhow!(msg)),
        Err(_) => Err(anyhow::anyhow!("ACP model discovery timed out")),
    };
    child.retire();
    result
}
