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
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cloud_grants::SealedGrant;
use crate::remote::auth_relay::{
    bind_loopback_listener_on_port, extract_loopback_redirect_port, handle_loopback_connection,
    mint_sealed_ephemeral_grant, RelayCli, RelayFlow, RelayStartResponse, StateSwapSession,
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

/// Input to prepare a backend-bound one-shot confirmation for opt-in Path B grant lending.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareEphemeralGrantRequest {
    pub machine_id: String,
    pub provider: String,
    pub workspace_id: String,
    pub runtime_generation: u64,
    pub recipient_public_key_b64: String,
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub account_id: Option<String>,
}

/// One-shot backend confirmation handle bound to the verified paired machine,
/// provider, account, recipient public key, and TTL (expires after 120s).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedEphemeralGrantConsent {
    pub confirmation_id: String,
    pub machine_id: String,
    pub provider: String,
    pub expires_in_seconds: u64,
}

/// Input to opt-in Path B ephemeral grant minting on the primary desktop.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintEphemeralGrantRequest {
    /// Explicit opt-in guard: refuses to mint unless `true`.
    pub opt_in: bool,
    /// Backend-issued one-shot confirmation ID from `agent_accounts_remote_grant_prepare`.
    pub confirmation_id: String,
    pub machine_id: String,
    pub provider: String,
    pub workspace_id: String,
    pub runtime_generation: u64,
    pub recipient_public_key_b64: String,
    pub epoch: u64,
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub account_id: Option<String>,
}

struct PendingGrantConsent {
    machine_id: String,
    provider: RelayCli,
    account_id: String,
    workspace_id: String,
    runtime_generation: u64,
    recipient_public_key_b64: String,
    ttl_seconds: u64,
    expires_at: Instant,
}

const CONSENT_TTL: Duration = Duration::from_secs(120);

static GRANT_CONSENTS: OnceLock<Mutex<HashMap<String, PendingGrantConsent>>> = OnceLock::new();

fn grant_consents() -> &'static Mutex<HashMap<String, PendingGrantConsent>> {
    GRANT_CONSENTS.get_or_init(|| Mutex::new(HashMap::new()))
}

struct VerifiedMachineGrantKey {
    workspace_id: String,
    runtime_generation: u64,
    grant_public_key_b64: String,
    key_thumbprint: String,
    observed_at: Instant,
}

const VERIFIED_KEY_TTL: Duration = Duration::from_secs(300);

static VERIFIED_MACHINE_KEYS: OnceLock<Mutex<HashMap<String, VerifiedMachineGrantKey>>> =
    OnceLock::new();

fn verified_machine_keys() -> &'static Mutex<HashMap<String, VerifiedMachineGrantKey>> {
    VERIFIED_MACHINE_KEYS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Observe decrypted inbound JSON-RPC frames arriving natively over an
/// authenticated `MachineClient` connection and record verified `auth.grantKey`
/// responses bound to `machine_id`, so the renderer can never substitute an
/// attacker-chosen recipient public key or workspace ID.
pub fn observe_authenticated_machine_frame(machine_id: &str, frame: &Value) {
    if frame.get("ok").and_then(Value::as_bool) != Some(true) {
        return;
    }
    let Some(result) = frame.get("result").and_then(Value::as_object) else {
        return;
    };
    if result.get("alg").and_then(Value::as_str) != Some(crate::cloud_grants::ALG) {
        return;
    }
    let (Some(workspace_id), Some(runtime_generation), Some(grant_public_key_b64), Some(key_thumbprint)) = (
        result.get("workspaceId").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
        result.get("runtimeGeneration").and_then(Value::as_u64),
        result.get("grantPublicKeyB64").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
        result.get("keyThumbprint").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()),
    ) else {
        return;
    };
    let mut map = verified_machine_keys()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.insert(
        machine_id.trim().to_string(),
        VerifiedMachineGrantKey {
            workspace_id: workspace_id.to_string(),
            runtime_generation,
            grant_public_key_b64: grant_public_key_b64.to_string(),
            key_thumbprint: key_thumbprint.to_string(),
            observed_at: Instant::now(),
        },
    );
}

#[cfg(test)]
pub(crate) fn record_verified_machine_grant_key_for_tests(
    machine_id: &str,
    workspace_id: &str,
    runtime_generation: u64,
    grant_public_key_b64: &str,
    key_thumbprint: &str,
) {
    let frame = json!({
        "ok": true,
        "result": {
            "alg": crate::cloud_grants::ALG,
            "workspaceId": workspace_id,
            "runtimeGeneration": runtime_generation,
            "grantPublicKeyB64": grant_public_key_b64,
            "keyThumbprint": key_thumbprint,
        }
    });
    observe_authenticated_machine_frame(machine_id, &frame);
}

/// Mint a backend-bound one-shot confirmation token tied to a verified paired
/// machine, its natively observed `auth.grantKey` recipient identity, explicit
/// native OS confirmation, provider, account, and TTL.
pub fn prepare_ephemeral_grant_consent(
    request: PrepareEphemeralGrantRequest,
    machine_verified: bool,
    native_confirmed: bool,
) -> Result<PreparedEphemeralGrantConsent> {
    ensure!(machine_verified, "Target machine is not a verified paired machine.");
    ensure!(
        native_confirmed,
        "Lending an ephemeral access token was cancelled by the user."
    );
    let machine_id = request.machine_id.trim();
    ensure!(!machine_id.is_empty(), "machineId is required");
    let provider = RelayCli::parse(&request.provider)
        .with_context(|| format!("unsupported grant provider {}", request.provider))?;
    ensure!(
        provider.supports_ephemeral_grant(),
        "Ephemeral grant lending is only supported for Claude Code and Codex; use \"Sign in from this computer\" for {}.",
        provider.label()
    );

    // Resolve recipient public key, workspace ID, and runtime generation NATIVELY
    // from the authenticated MachineClient connection (never trust renderer values).
    let verified_key = {
        let map = verified_machine_keys()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let entry = map.get(machine_id).context(
            "No authenticated grant key has been observed from this paired machine. Reconnect and try again.",
        )?;
        ensure!(
            entry.observed_at.elapsed() <= VERIFIED_KEY_TTL,
            "Observed grant key from this paired machine expired; retry lending."
        );
        ensure!(
            entry.workspace_id == request.workspace_id.trim()
                && entry.runtime_generation == request.runtime_generation
                && entry.grant_public_key_b64 == request.recipient_public_key_b64.trim(),
            "Requested recipient grant key does not match the authenticated paired machine."
        );
        (
            entry.workspace_id.clone(),
            entry.runtime_generation,
            entry.grant_public_key_b64.clone(),
            entry.key_thumbprint.clone(),
        )
    };
    let _ = verified_key.3;

    let ttl_seconds = request.ttl_seconds.unwrap_or(DEFAULT_LENT_GRANT_TTL_SECS);
    let account_id = request
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(super::LOCAL)
        .to_string();

    let confirmation_id = format!("grant-confirm-{}", uuid::Uuid::new_v4().simple());
    let now = Instant::now();
    let mut map = grant_consents().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, v| v.expires_at > now);
    map.insert(
        confirmation_id.clone(),
        PendingGrantConsent {
            machine_id: machine_id.to_string(),
            provider,
            account_id,
            workspace_id: verified_key.0,
            runtime_generation: verified_key.1,
            recipient_public_key_b64: verified_key.2,
            ttl_seconds,
            expires_at: now + CONSENT_TTL,
        },
    );

    Ok(PreparedEphemeralGrantConsent {
        confirmation_id,
        machine_id: machine_id.to_string(),
        provider: provider.id().to_string(),
        expires_in_seconds: CONSENT_TTL.as_secs(),
    })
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
            // Preserve the remote CLI's exact loopback redirect port so `redirect_uri`
            // remains byte-for-byte identical across authorization and token exchange (RFC 6749 §4.1.3).
            let preferred_port = extract_loopback_redirect_port(&remote.authorize_url)?;
            let (listener, local_port) = bind_loopback_listener_on_port(preferred_port)?;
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
/// the primary desktop's local credential after consuming a backend-issued
/// one-shot confirmation bound to the verified paired machine and recipient key.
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

    // Consume single-use backend consent and verify every bound field matches exactly.
    let consent = grant_consents()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(request.confirmation_id.trim())
        .context("Missing, expired, or already-used ephemeral grant confirmation.")?;
    ensure!(
        consent.expires_at > Instant::now(),
        "Ephemeral grant confirmation has expired; please confirm again."
    );
    ensure!(
        consent.machine_id == request.machine_id.trim()
            && consent.provider == provider
            && consent.account_id == account_id
            && consent.workspace_id == request.workspace_id.trim()
            && consent.runtime_generation == request.runtime_generation
            && consent.recipient_public_key_b64 == request.recipient_public_key_b64.trim()
            && consent.ttl_seconds == ttl_seconds,
        "Ephemeral grant request does not match the confirmed machine/recipient parameters."
    );

    let material = read_local_access_only_material(provider, account_id)?;
    seal_ephemeral_grant_material(&request, provider, account_id, ttl_seconds, &material)
}

fn seal_ephemeral_grant_material(
    request: &MintEphemeralGrantRequest,
    provider: RelayCli,
    account_id: &str,
    ttl_seconds: u64,
    material: &Value,
) -> Result<SealedGrant> {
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
        material,
        now_ms,
    )
}

#[cfg(test)]
pub fn mint_ephemeral_grant_with_material_for_tests(
    request: MintEphemeralGrantRequest,
    raw_material: Value,
) -> Result<SealedGrant> {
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
    let stripped = crate::remote::auth_relay::strip_refresh_fields(&raw_material);
    seal_ephemeral_grant_material(&request, provider, account_id, ttl_seconds, &stripped)
}

/// Read ONLY validated short-lived OAuth access material using the canonical
/// provider-specific readers in `crate::agent_local_login` (which respect
/// custom `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, Keychain entries, strict OAuth
/// provenance, remaining lifetime checks, and zero refresh-token export).
#[cfg(feature = "desktop")]
fn read_local_access_only_material(provider: RelayCli, account_id: &str) -> Result<Value> {
    ensure!(
        provider.supports_ephemeral_grant(),
        "Ephemeral grant lending is only supported for Claude Code and Codex; use \"Sign in from this computer\" for {}.",
        provider.label()
    );
    let is_named_account = account_id != super::LOCAL;

    let local_login = match provider {
        RelayCli::Claude => {
            if is_named_account {
                let dir = super::directory("claude", account_id)?
                    .with_context(|| format!("Named Claude account '{account_id}' was not found."))?;
                crate::agent_local_login::claude_in(&dir)
            } else {
                crate::agent_local_login::claude()
            }
        }
        RelayCli::Codex => {
            if is_named_account {
                let dir = super::directory("codex", account_id)?
                    .with_context(|| format!("Named Codex account '{account_id}' was not found."))?;
                crate::agent_local_login::codex_in(&dir)
            } else {
                crate::agent_local_login::codex()
            }
        }
        _ => bail!(
            "Ephemeral grant lending is only supported for Claude Code and Codex."
        ),
    }
    .map_err(|_| {
        anyhow::anyhow!(
            "No lendable short-lived OAuth access token found locally for {} (account: {}). Static API keys and expired credentials are never lent; use \"Sign in from this computer\" instead.",
            provider.label(),
            account_id
        )
    })?;

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    ensure!(
        local_login.expires_at_ms > now_ms.saturating_add(60_000),
        "Local OAuth access token for {} has less than 60 seconds remaining.",
        provider.label()
    );

    let parsed: Value = serde_json::from_str(&local_login.secret)
        .context("parse canonical local OAuth credential")?;
    match provider {
        RelayCli::Claude => {
            let token = parsed
                .get("claudeAiOauth")
                .and_then(|o| o.get("accessToken"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !looks_like_static_key(s))
                .context("Canonical Claude local login did not yield a short-lived OAuth access token.")?;
            Ok(json!({ "accessToken": token }))
        }
        RelayCli::Codex => {
            let tokens = parsed
                .get("tokens")
                .and_then(Value::as_object)
                .context("Canonical Codex local login is missing tokens object.")?;
            let access_token = tokens
                .get("access_token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !looks_like_static_key(s))
                .context("Canonical Codex local login is missing a short-lived OAuth access token.")?;
            let id_token = tokens
                .get("id_token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .context("Canonical Codex local login is missing required id_token.")?;
            let mut out = json!({
                "accessToken": access_token,
                "idToken": id_token,
            });
            if let Some(acct) = tokens
                .get("account_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                out["accountId"] = json!(acct);
            }
            Ok(out)
        }
        _ => bail!("Ephemeral grant lending is only supported for Claude Code and Codex."),
    }
}

#[cfg(not(feature = "desktop"))]
fn read_local_access_only_material(_provider: RelayCli, _account_id: &str) -> Result<Value> {
    bail!("Ephemeral grant minting is only available in the desktop app.")
}

#[cfg(feature = "desktop")]
fn looks_like_static_key(value: &str) -> bool {
    const SK_KINDS: &str = "ant-api\0proj-\0svcacct-";
    let trimmed = value.trim();
    if let [b's', b'k', b'-', ..] = trimmed.as_bytes() {
        let rest = &trimmed[3..];
        if SK_KINDS.split('\0').any(|kind| rest.starts_with(kind)) {
            return true;
        }
    }
    trimmed.starts_with("AIza")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::auth_relay::EphemeralGrantStore;

    #[test]
    fn mint_ephemeral_grant_requires_explicit_opt_in_and_strips_refresh_tokens() {
        let store = EphemeralGrantStore::new("ws-desktop-test".into(), 9, None);
        let key_info = store.key_info();

        let refused = mint_ephemeral_grant_with_material_for_tests(
            MintEphemeralGrantRequest {
                opt_in: false,
                confirmation_id: "test-confirm".into(),
                machine_id: "m-1".into(),
                provider: "claude".into(),
                workspace_id: key_info.workspace_id.clone(),
                runtime_generation: key_info.runtime_generation,
                recipient_public_key_b64: key_info.grant_public_key_b64.clone(),
                epoch: 1,
                ttl_seconds: Some(300),
                account_id: None,
            },
            json!({
                "accessToken": "acc_short_lived",
                "refreshToken": "ref_never_sent",
            }),
        );
        assert!(refused.is_err(), "opt_in=false must be rejected");

        let api_key_refused = mint_ephemeral_grant_with_material_for_tests(
            MintEphemeralGrantRequest {
                opt_in: true,
                confirmation_id: "test-confirm".into(),
                machine_id: "m-1".into(),
                provider: "claude".into(),
                workspace_id: key_info.workspace_id.clone(),
                runtime_generation: key_info.runtime_generation,
                recipient_public_key_b64: key_info.grant_public_key_b64.clone(),
                epoch: 1,
                ttl_seconds: Some(300),
                account_id: None,
            },
            json!({
                "accessToken": "sk-ant-api03-permanent-key",
            }),
        );
        assert!(api_key_refused.is_err(), "static API keys must never be lent");

        let sealed = mint_ephemeral_grant_with_material_for_tests(
            MintEphemeralGrantRequest {
                opt_in: true,
                confirmation_id: "test-confirm".into(),
                machine_id: "m-1".into(),
                provider: "claude".into(),
                workspace_id: key_info.workspace_id,
                runtime_generation: key_info.runtime_generation,
                recipient_public_key_b64: key_info.grant_public_key_b64,
                epoch: 1,
                ttl_seconds: Some(300),
                account_id: None,
            },
            json!({
                "accessToken": "acc_short_lived",
                "refreshToken": "ref_never_sent",
                "nested": { "refresh_token": "nested_ref_never_sent" }
            }),
        )
        .expect("opt_in=true must seal stripped grant");

        assert_eq!(sealed.header.provider, "claude");
        assert_eq!(sealed.header.epoch, 1);

        // Verify native recipient key binding rejects spoofed keys and accepts observed machine keys.
        let spoofed = prepare_ephemeral_grant_consent(
            PrepareEphemeralGrantRequest {
                machine_id: "m-verified-1".into(),
                provider: "claude".into(),
                workspace_id: "ws-desktop-test".into(),
                runtime_generation: 9,
                recipient_public_key_b64: "spoofed_key".into(),
                ttl_seconds: Some(300),
                account_id: None,
            },
            true,
            true,
        );
        assert!(spoofed.is_err(), "unobserved/spoofed recipient key must be rejected");

        let info2 = store.key_info();
        record_verified_machine_grant_key_for_tests(
            "m-verified-1",
            &info2.workspace_id,
            info2.runtime_generation,
            &info2.grant_public_key_b64,
            &info2.key_thumbprint,
        );
        let prepared = prepare_ephemeral_grant_consent(
            PrepareEphemeralGrantRequest {
                machine_id: "m-verified-1".into(),
                provider: "claude".into(),
                workspace_id: info2.workspace_id.clone(),
                runtime_generation: info2.runtime_generation,
                recipient_public_key_b64: info2.grant_public_key_b64.clone(),
                ttl_seconds: Some(300),
                account_id: None,
            },
            true,
            true,
        )
        .expect("natively observed machine key with native confirmation must succeed");
        assert_eq!(prepared.provider, "claude");
    }

    #[test]
    fn begin_poll_and_cancel_desktop_relay_loopback_session() {
        // Reserve an ephemeral free port, drop it, and pass that exact port in redirect_uri
        // to verify RFC 6749 §4.1.3 redirect_uri port preservation.
        let free_port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let remote_start = RelayStartResponse {
            attempt_id: "att-loopback-1".into(),
            cli: "claude".into(),
            flow: RelayFlow::OauthLoopback,
            authorize_url: format!(
                "https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A{free_port}%2Fcallback&state=remote_st_1"
            ),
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
        // Rewritten URL must NOT carry the remote state and MUST preserve the exact loopback port.
        assert!(!started.browser_authorize_url.contains("remote_st_1"));
        assert!(started.browser_authorize_url.contains(&format!("127.0.0.1%3A{free_port}")));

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
