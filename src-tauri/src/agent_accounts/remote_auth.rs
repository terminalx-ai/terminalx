//! Desktop-side orchestration for zero-terminal paired SSH machine auth
//! (`auth-relay/1`):
//!
//! - **Path A**: binds a one-shot loopback callback listener (`127.0.0.1:0`)
//!   with a desktop-owned CSRF `state` swap (`StateSwapSession`), hands the
//!   rewritten authorize URL to the desktop browser, validates the returning
//!   callback (exact path, constant-time desktop `state`, RFC 9207 `iss`,
//!   single-use, TTL), restores the original remote `state`, and exposes ONLY
//!   the validated callback for E2EE RPC forwarding to the paired machine.
//! - **Path B (opt-in)**: reads local short-lived access material (strictly
//!   stripping all refresh tokens), seals it to the paired machine's X25519
//!   grant key using `cloud_grants::seal`, and returns the `SealedGrant`
//!   envelope to send over E2EE RPC.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::cloud_grants::SealedGrant;
use crate::remote::auth_relay::{
    bind_loopback_listener, handle_loopback_connection, mint_sealed_ephemeral_grant,
    strip_refresh_fields, RelayCli, RelayFlow, RelayStartResponse, StateSwapSession,
    ValidatedRelayCallback, DEFAULT_LENT_GRANT_TTL_SECS, DEFAULT_RELAY_TTL, MAX_RELAY_TTL,
};

/// Input to start the primary desktop half of a Path A OAuth callback relay.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeginDesktopRelayRequest {
    pub machine_id: String,
    pub remote_start: RelayStartResponse,
}

/// What the desktop UI uses to open the local browser (or show a device code).
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRelayStarted {
    pub relay_id: String,
    pub machine_id: String,
    pub attempt_id: String,
    pub cli: String,
    pub flow: RelayFlow,
    pub browser_authorize_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    pub expires_in_seconds: u64,
}

/// Live poll state for a desktop-side one-shot loopback relay listener.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "status")]
pub enum DesktopRelayPoll {
    Waiting,
    Ready { callback: ValidatedRelayCallback },
    Expired,
    Cancelled,
    Failed { message: String },
}

/// Input to opt-in Path B ephemeral grant minting on the primary desktop.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintEphemeralGrantRequest {
    /// Explicit opt-in guard: refuses to mint unless `true`.
    pub opt_in: bool,
    pub provider: String,
    pub workspace_id: String,
    pub runtime_generation: u64,
    pub recipient_public_key_b64: String,
    pub epoch: u64,
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub account_id: Option<String>,
    /// Optional explicit material override (used by tests and explicit callers).
    #[serde(default)]
    pub raw_material: Option<Value>,
}

struct DesktopRelayEntry {
    state: Arc<Mutex<DesktopRelayState>>,
    cancelled: Arc<std::sync::atomic::AtomicBool>,
}

struct DesktopRelayState {
    poll: DesktopRelayPoll,
    deadline: Instant,
}

static RELAYS: OnceLock<Mutex<HashMap<String, DesktopRelayEntry>>> = OnceLock::new();

fn relays() -> &'static Mutex<HashMap<String, DesktopRelayEntry>> {
    RELAYS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Begin the primary-desktop half of a paired-machine sign-in.
/// For `OauthLoopback`, binds a one-shot `127.0.0.1:0` callback listener and
/// performs CSRF `state` swapping before returning `browserAuthorizeUrl`.
pub fn begin_desktop_relay(request: BeginDesktopRelayRequest) -> Result<DesktopRelayStarted> {
    let machine_id = request.machine_id.trim();
    ensure!(!machine_id.is_empty(), "machineId is required");
    let remote = &request.remote_start;
    let cli = RelayCli::parse(&remote.cli)
        .with_context(|| format!("unsupported CLI {}", remote.cli))?;
    ensure!(
        cli.allowed_authorize_url(&remote.authorize_url),
        "remote authorize URL is not on an allowed host for {}",
        cli.label()
    );

    let ttl = Duration::from_secs(remote.expires_in_seconds.max(1)).min(MAX_RELAY_TTL);
    let relay_id = format!("desktop-relay-{}", uuid::Uuid::new_v4().simple());

    match remote.flow {
        RelayFlow::OauthLoopback => {
            let callback_path = remote
                .callback_path
                .as_deref()
                .context("remote start response missing callbackPath")?;
            let remote_state = remote
                .remote_state
                .as_deref()
                .context("remote start response missing remoteState")?;
            let (listener, local_port) = bind_loopback_listener()?;
            listener
                .set_nonblocking(true)
                .context("configure non-blocking one-shot loopback listener")?;

            let now = Instant::now();
            let mut session = StateSwapSession::new(
                remote.attempt_id.clone(),
                cli,
                &remote.authorize_url,
                callback_path,
                remote_state,
                local_port,
                ttl,
                now,
            )?;
            let browser_authorize_url = session.browser_authorize_url().to_string();
            let deadline = now + ttl;

            let state = Arc::new(Mutex::new(DesktopRelayState {
                poll: DesktopRelayPoll::Waiting,
                deadline,
            }));
            let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));

            {
                let mut map = relays().lock().unwrap_or_else(|e| e.into_inner());
                map.insert(
                    relay_id.clone(),
                    DesktopRelayEntry {
                        state: state.clone(),
                        cancelled: cancelled.clone(),
                    },
                );
            }

            let state_bg = state.clone();
            let cancelled_bg = cancelled.clone();
            std::thread::Builder::new()
                .name("tx-auth-relay-loopback".into())
                .spawn(move || {
                    loop {
                        if cancelled_bg.load(std::sync::atomic::Ordering::Relaxed) {
                            if let Ok(mut guard) = state_bg.lock() {
                                guard.poll = DesktopRelayPoll::Cancelled;
                            }
                            return;
                        }
                        let now = Instant::now();
                        if now >= deadline {
                            if let Ok(mut guard) = state_bg.lock() {
                                if guard.poll == DesktopRelayPoll::Waiting {
                                    guard.poll = DesktopRelayPoll::Expired;
                                }
                            }
                            return;
                        }
                        match listener.accept() {
                            Ok((mut stream, _addr)) => {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                                let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                                if let Ok(validated) =
                                    handle_loopback_connection(&mut stream, &mut session, Instant::now())
                                {
                                    if let Ok(mut guard) = state_bg.lock() {
                                        guard.poll = DesktopRelayPoll::Ready { callback: validated };
                                    }
                                    // Strictly one-shot: drop listener immediately after accepting one valid callback.
                                    return;
                                }
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                                std::thread::sleep(Duration::from_millis(50));
                            }
                            Err(_) => {
                                if let Ok(mut guard) = state_bg.lock() {
                                    guard.poll = DesktopRelayPoll::Failed {
                                        message: "Loopback callback listener stopped unexpectedly.".into(),
                                    };
                                }
                                return;
                            }
                        }
                    }
                })
                .context("spawn one-shot loopback callback listener")?;

            Ok(DesktopRelayStarted {
                relay_id,
                machine_id: machine_id.to_string(),
                attempt_id: remote.attempt_id.clone(),
                cli: cli.id().to_string(),
                flow: RelayFlow::OauthLoopback,
                browser_authorize_url,
                user_code: None,
                expires_in_seconds: ttl.as_secs(),
            })
        }
        RelayFlow::DeviceCode | RelayFlow::CodeExchange => {
            let state = Arc::new(Mutex::new(DesktopRelayState {
                poll: DesktopRelayPoll::Waiting,
                deadline: Instant::now() + ttl.min(DEFAULT_RELAY_TTL),
            }));
            let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
            relays().lock().unwrap_or_else(|e| e.into_inner()).insert(
                relay_id.clone(),
                DesktopRelayEntry { state, cancelled },
            );
            Ok(DesktopRelayStarted {
                relay_id,
                machine_id: machine_id.to_string(),
                attempt_id: remote.attempt_id.clone(),
                cli: cli.id().to_string(),
                flow: remote.flow,
                browser_authorize_url: remote.authorize_url.clone(),
                user_code: remote.user_code.clone(),
                expires_in_seconds: ttl.as_secs(),
            })
        }
    }
}

/// Poll an active desktop relay listener. Once `Ready`, `Expired`, `Cancelled`,
/// or `Failed` is returned, the entry is removed so a callback is handed out once.
pub fn poll_desktop_relay(relay_id: &str) -> Result<DesktopRelayPoll> {
    let mut map = relays().lock().unwrap_or_else(|e| e.into_inner());
    let Some(entry) = map.get(relay_id) else {
        return Ok(DesktopRelayPoll::Cancelled);
    };
    let poll = {
        let mut guard = entry.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.poll == DesktopRelayPoll::Waiting && Instant::now() >= guard.deadline {
            guard.poll = DesktopRelayPoll::Expired;
        }
        guard.poll.clone()
    };
    if !matches!(poll, DesktopRelayPoll::Waiting) {
        map.remove(relay_id);
    }
    Ok(poll)
}

/// Cancel an active desktop relay listener and close its loopback socket.
pub fn cancel_desktop_relay(relay_id: &str) -> Result<()> {
    let entry = relays().lock().unwrap_or_else(|e| e.into_inner()).remove(relay_id);
    if let Some(entry) = entry {
        entry
            .cancelled
            .store(true, std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut guard) = entry.state.lock() {
            guard.poll = DesktopRelayPoll::Cancelled;
        }
    }
    Ok(())
}

/// Opt-in Path B: mint a short-lived sealed ephemeral access-token grant from
/// the primary desktop's local credential (or explicit test material).
/// Refresh tokens are strictly stripped before sealing and never written to remote disk.
pub fn mint_ephemeral_grant(request: MintEphemeralGrantRequest) -> Result<SealedGrant> {
    ensure!(
        request.opt_in,
        "Ephemeral grant lending is opt-in and requires explicit user consent."
    );
    let provider = RelayCli::parse(&request.provider)
        .with_context(|| format!("unsupported grant provider {}", request.provider))?;
    let ttl_seconds = request.ttl_seconds.unwrap_or(DEFAULT_LENT_GRANT_TTL_SECS);
    let account_id = request
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(super::LOCAL);

    let material = match request.raw_material {
        Some(raw) => strip_refresh_fields(&raw),
        None => read_local_access_only_material(provider, account_id)?,
    };

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let credential_id = format!("desktop-{}-{}", provider.id(), account_id);

    mint_sealed_ephemeral_grant(
        &request.recipient_public_key_b64,
        &request.workspace_id,
        request.runtime_generation,
        provider,
        &credential_id,
        request.epoch,
        ttl_seconds,
        &material,
        now_ms,
    )
}

/// Read ONLY short-lived access material from the local desktop's credential
/// files for `provider`, strictly stripping any refresh token fields before
/// returning.
fn read_local_access_only_material(provider: RelayCli, account_id: &str) -> Result<Value> {
    let home = dirs::home_dir().context("could not resolve local home directory")?;
    let candidate_files: Vec<std::path::PathBuf> = match provider {
        RelayCli::Codex => {
            let mut paths = Vec::new();
            if account_id != super::LOCAL {
                if let Ok(Some(dir)) = super::directory("codex", account_id) {
                    paths.push(dir.join("auth.json"));
                }
            }
            paths.push(home.join(".codex").join("auth.json"));
            paths
        }
        RelayCli::Claude => {
            let mut paths = Vec::new();
            if account_id != super::LOCAL {
                if let Ok(Some(dir)) = super::directory("claude", account_id) {
                    paths.push(dir.join(".credentials.json"));
                }
            }
            paths.push(home.join(".claude").join(".credentials.json"));
            paths
        }
        RelayCli::Gemini | RelayCli::Antigravity => vec![
            home.join(".gemini").join("oauth_creds.json"),
            home.join(".config").join("antigravity-acp").join("oauth_creds.json"),
        ],
        RelayCli::OpenCode => vec![
            home.join(".local").join("share").join("opencode").join("auth.json"),
            home.join(".config").join("opencode").join("auth.json"),
        ],
        RelayCli::Copilot => vec![
            home.join(".config").join("github-copilot").join("hosts.json"),
        ],
        RelayCli::Kimi => vec![
            home.join(".kimi").join("credentials.json"),
        ],
    };

    for path in candidate_files {
        if let Ok(material) = read_stripped_json_file(&path) {
            return Ok(material);
        }
    }

    bail!(
        "No lendable short-lived access token found locally for {}. Use \"Sign in from this computer\" instead.",
        provider.label()
    )
}

fn read_stripped_json_file(path: &Path) -> Result<Value> {
    let raw_bytes = Zeroizing::new(std::fs::read(path)?);
    let parsed: Value = serde_json::from_slice(&raw_bytes)?;
    let stripped = strip_refresh_fields(&parsed);
    // Extract canonical access fields when present so only short-lived access material travels.
    if let Some(obj) = stripped.as_object() {
        if let Some(tokens) = obj.get("tokens").and_then(Value::as_object) {
            if let Some(at) = tokens.get("access_token").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let mut out = json!({ "accessToken": at });
                if let Some(id) = tokens.get("id_token").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    out["idToken"] = json!(id);
                }
                return Ok(out);
            }
        }
        if let Some(oauth) = obj.get("claudeAiOauth").and_then(Value::as_object) {
            if let Some(at) = oauth.get("accessToken").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                return Ok(json!({ "accessToken": at }));
            }
        }
        for field in ["accessToken", "access_token", "apiKey", "api_key", "OPENAI_API_KEY"] {
            if let Some(val) = obj.get(field).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                return Ok(json!({ "accessToken": val }));
            }
        }
    }
    Ok(stripped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::auth_relay::EphemeralGrantStore;

    #[test]
    fn mint_ephemeral_grant_requires_explicit_opt_in_and_strips_refresh_tokens() {
        let store = EphemeralGrantStore::new("ws-desktop-test".into(), 9, None);
        let key_info = store.key_info();

        let refused = mint_ephemeral_grant(MintEphemeralGrantRequest {
            opt_in: false,
            provider: "claude".into(),
            workspace_id: key_info.workspace_id.clone(),
            runtime_generation: key_info.runtime_generation,
            recipient_public_key_b64: key_info.grant_public_key_b64.clone(),
            epoch: 1,
            ttl_seconds: Some(300),
            account_id: None,
            raw_material: Some(json!({
                "accessToken": "acc_short_lived",
                "refreshToken": "ref_never_sent",
            })),
        });
        assert!(refused.is_err(), "opt_in=false must be rejected");

        let sealed = mint_ephemeral_grant(MintEphemeralGrantRequest {
            opt_in: true,
            provider: "claude".into(),
            workspace_id: key_info.workspace_id,
            runtime_generation: key_info.runtime_generation,
            recipient_public_key_b64: key_info.grant_public_key_b64,
            epoch: 1,
            ttl_seconds: Some(300),
            account_id: None,
            raw_material: Some(json!({
                "accessToken": "acc_short_lived",
                "refreshToken": "ref_never_sent",
                "nested": { "refresh_token": "nested_ref_never_sent" }
            })),
        })
        .expect("opt_in=true must seal stripped grant");

        assert_eq!(sealed.header.provider, "claude");
        assert_eq!(sealed.header.epoch, 1);
    }

    #[test]
    fn begin_poll_and_cancel_desktop_relay_loopback_session() {
        let remote_start = RelayStartResponse {
            attempt_id: "att-loopback-1".into(),
            cli: "claude".into(),
            flow: RelayFlow::OauthLoopback,
            authorize_url: "https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A44111%2Fcallback&state=remote_st_1".into(),
            callback_path: Some("/callback".into()),
            remote_state: Some("remote_st_1".into()),
            user_code: None,
            expires_in_seconds: 120,
        };
        let started = begin_desktop_relay(BeginDesktopRelayRequest {
            machine_id: "machine-ssh-1".into(),
            remote_start,
        })
        .expect("desktop relay should start");

        assert_eq!(started.cli, "claude");
        assert_eq!(started.flow, RelayFlow::OauthLoopback);
        // Rewritten URL must NOT carry the remote state and must target a local 127.0.0.1 callback port.
        assert!(!started.browser_authorize_url.contains("remote_st_1"));
        assert!(started.browser_authorize_url.contains("127.0.0.1"));

        // Simulate local browser redirect hitting the desktop one-shot listener.
        let parsed = url::Url::parse(&started.browser_authorize_url).unwrap();
        let desktop_state = parsed
            .query_pairs()
            .find(|(k, _)| k == "state")
            .map(|(_, v)| v.into_owned())
            .unwrap();
        let local_redirect = parsed
            .query_pairs()
            .find(|(k, _)| k == "redirect_uri")
            .map(|(_, v)| v.into_owned())
            .unwrap();

        let callback_url = format!("{local_redirect}?code=auth_code_xyz&state={desktop_state}");
        let resp = ureq::get(&callback_url).call().expect("one-shot callback must return 200");
        assert_eq!(resp.status(), 200);

        let deadline = Instant::now() + Duration::from_secs(3);
        let ready = loop {
            match poll_desktop_relay(&started.relay_id).unwrap() {
                DesktopRelayPoll::Ready { callback } => break callback,
                DesktopRelayPoll::Waiting if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                other => panic!("unexpected desktop relay poll status: {other:?}"),
            }
        };
        assert_eq!(ready.attempt_id, "att-loopback-1");
        assert_eq!(ready.callback_path, "/callback");
        assert_eq!(ready.restored_state.as_deref(), Some("remote_st_1"));
        assert!(ready.query.iter().any(|(k, v)| k == "code" && v == "auth_code_xyz"));
        assert!(ready.query.iter().any(|(k, v)| k == "state" && v == "remote_st_1"));
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn login_cli_catalog_maps_cleanly_to_auth_relay_cli() {
        for cli in crate::agent_accounts::login::LoginCli::ALL {
            let mapped = cli.to_relay_cli();
            assert_eq!(mapped.id(), cli.id());
        }
    }
}
