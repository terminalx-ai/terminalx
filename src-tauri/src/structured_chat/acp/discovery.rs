//! On-demand, cached dynamic model & thinking-level discovery for ACP harnesses
//! (Antigravity `agy acp`, OpenCode, Cursor, Grok, Gemini CLI, Copilot, etc.).
//!
//! Discovery runs on explicit refresh, and for a signed-in Antigravity when
//! the pickers read their list ([`read_for_pickers`]). It opens a disposable temp folder, performs
//! `initialize -> [authenticate] -> session/new`, extracts `configOptions`
//! (`model` + `thought_level`) via the harness's [`AcpDialect`], and retires
//! the child process immediately.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::structured_chat::acp::protocol::AcpProtocol;
use crate::structured_chat::acp::{build_acp_command, resolve_provider_binary};
use crate::structured_chat::provider::{
    DiscoveredModel, ProviderKind, StdioChild, StructuredEvent, StructuredSessionConfig,
};

const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(15);
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
/// How long the pickers' list waits for Antigravity. A read takes two to three
/// seconds; one that takes longer must not hold back the other agents' models.
const PICKER_WAIT: Duration = Duration::from_secs(5);
/// How long a failed read is left alone before a picker asks again.
const PICKER_RETRY: Duration = Duration::from_secs(60);

type BinaryStamp = Option<(PathBuf, u64)>;

struct CachedDiscovery {
    models: Vec<DiscoveredModel>,
    fetched_at: Instant,
    binary_stamp: BinaryStamp,
}

static DISCOVERY_CACHE: OnceLock<Mutex<HashMap<String, CachedDiscovery>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, CachedDiscovery>> {
    DISCOVERY_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn binary_stamp(provider: &ProviderKind) -> BinaryStamp {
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

/// One read at a time for all pickers, none of which waits longer than it can
/// afford: a slow read goes on in the background and the next list has it.
#[derive(Default)]
struct PickerRead {
    state: Mutex<PickerReadState>,
    done: Condvar,
}

#[derive(Default)]
struct PickerReadState {
    asking: bool,
    /// When a read last failed, and the CLI that failed it.
    failed: Option<(Instant, BinaryStamp)>,
}

impl PickerRead {
    /// Run `ask` unless one is running or the same CLI has just failed, and
    /// wait up to `wait` for the answer. `ask` says whether it got one.
    fn read(self: &Arc<Self>, stamp: BinaryStamp, wait: Duration, ask: impl FnOnce() -> bool + Send + 'static) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.asking {
            if state.failed.as_ref().is_some_and(|(at, by)| *by == stamp && at.elapsed() < PICKER_RETRY) {
                return;
            }
            state.asking = true;
            let shared = Arc::clone(self);
            let spawned = std::thread::Builder::new().name("tx-model-discovery".into()).spawn(move || {
                // A panic counts as a failure: nothing may leave `asking` set.
                let answered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(ask)).unwrap_or(false);
                let mut state = shared.state.lock().unwrap_or_else(|e| e.into_inner());
                state.asking = false;
                state.failed = (!answered).then(|| (Instant::now(), stamp));
                shared.done.notify_all();
            });
            if spawned.is_err() {
                state.asking = false;
                return;
            }
        }
        let _ = self.done.wait_timeout_while(state, wait, |state| state.asking);
    }
}

/// Bring [`cached_models`] up to date for Antigravity before the pickers' list
/// is drawn. Without this the list showed the built-in models, and their
/// built-in effort levels, until someone pressed Refresh in Settings.
///
/// Only a signed-in `agy` is asked: `authenticate` on a signed-out one would
/// open a browser that nobody asked for.
pub fn read_for_pickers() {
    // Tests do not run the CLI installed on the machine.
    if cfg!(test) {
        return;
    }
    if !crate::harness::visible_with("antigravity", &crate::store::settings::load_arc().experimental) {
        return;
    }
    let provider = ProviderKind::Antigravity;
    let Some(stamp) = binary_stamp(&provider) else { return };
    let stamp = Some(stamp);
    if fresh_models(provider.as_str(), &stamp).is_some() {
        return;
    }
    use crate::agent_accounts::antigravity_login::{has_saved_oauth_credentials, load_auth_config, AntigravityAuthMethod};
    let auth = load_auth_config("local");
    let signed_in = match auth.auth_method {
        AntigravityAuthMethod::GeminiApiKey | AntigravityAuthMethod::AgentPlatform => auth.has_api_key,
        AntigravityAuthMethod::OauthPersonal | AntigravityAuthMethod::OauthBusiness => has_saved_oauth_credentials("local"),
    };
    if !signed_in {
        return;
    }
    static READ: OnceLock<Arc<PickerRead>> = OnceLock::new();
    READ.get_or_init(Default::default).read(stamp, PICKER_WAIT, move || {
        match discover_acp_models(&provider, Some("local"), Some(auth.auth_method.as_str()), None, false) {
            Ok(models) => !models.is_empty(),
            Err(e) => {
                log::warn!("could not read the Antigravity model list ({e:#})");
                false
            }
        }
    });
}

/// The models `stamp`'s CLI gave less than [`CACHE_TTL`] ago.
fn fresh_models(key: &str, stamp: &BinaryStamp) -> Option<Vec<DiscoveredModel>> {
    let guard = cache().lock().unwrap_or_else(|e| e.into_inner());
    guard
        .get(key)
        .filter(|entry| entry.fetched_at.elapsed() < CACHE_TTL && entry.binary_stamp == *stamp)
        .map(|entry| entry.models.clone())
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
        if let Some(models) = fresh_models(&key, &stamp) {
            return Ok(models);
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn stamp(written: u64) -> BinaryStamp {
        Some((PathBuf::from("/bin/agy"), written))
    }

    #[test]
    fn a_slow_model_read_does_not_hold_the_pickers_back_and_is_not_started_twice() {
        let read = Arc::new(PickerRead::default());
        let asked = Arc::new(AtomicUsize::new(0));
        let (release, held) = mpsc::channel::<()>();
        let count = Arc::clone(&asked);
        read.read(stamp(1), Duration::from_millis(20), move || {
            count.fetch_add(1, Ordering::SeqCst);
            held.recv().is_ok()
        });
        // Back before the answer is in. A second picker waits for the same read.
        let count = Arc::clone(&asked);
        read.read(stamp(1), Duration::from_millis(20), move || {
            count.fetch_add(1, Ordering::SeqCst);
            true
        });
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert!(read.state.lock().unwrap().asking);
        release.send(()).unwrap();
        let state = read.state.lock().unwrap();
        let (state, waited) = read.done.wait_timeout_while(state, Duration::from_secs(5), |state| state.asking).unwrap();
        assert!(!waited.timed_out() && state.failed.is_none());
    }

    /// Against the CLI installed and signed in here:
    /// `cargo test asks_the_installed_antigravity -- --ignored --nocapture`.
    #[test]
    #[ignore = "spawns the installed agy CLI"]
    fn asks_the_installed_antigravity() {
        let models = discover_acp_models(&ProviderKind::Antigravity, Some("local"), None, None, true).expect("agy answers");
        for m in &models {
            println!("{:32} {:24} {:?} default={:?} current={}", m.id, m.label, m.efforts, m.default_effort, m.is_default);
        }
        assert!(models.iter().any(|m| !m.efforts.is_empty()));
    }

    #[test]
    fn a_failed_model_read_is_left_alone_until_the_cli_changes() {
        let read = Arc::new(PickerRead::default());
        let asked = Arc::new(AtomicUsize::new(0));
        let ask = |written: u64, answers: bool| {
            let count = Arc::clone(&asked);
            read.read(stamp(written), Duration::from_secs(5), move || {
                count.fetch_add(1, Ordering::SeqCst);
                answers
            });
            asked.load(Ordering::SeqCst)
        };
        assert_eq!(ask(1, false), 1);
        assert_eq!(ask(1, true), 1, "the same CLI is not asked again at once");
        assert_eq!(ask(2, true), 2, "an updated CLI is");
        assert_eq!(ask(2, true), 3, "a read that worked leaves nothing in the way");
    }
}
