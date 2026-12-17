//! The TerminalX account of a headless machine (PRO-353): signed in with a
//! device code (RFC 8628), since a server has no browser, and kept in a file
//! in the runtime's data directory, since it has no Keychain either.
//!
//! The server side is terminalx-saas `apps/api/docs/machine-relay-access.md`,
//! "Device-code sign-in for a headless machine". The grant ends in the same
//! desktop Cloud Session the desktop's browser sign-in issues; the runtime
//! registers with the relay from it (PRO-368, `remote::account_link`).
//!
//! On a desktop the window keeps the same file while "Let other computers
//! operate this Mac" is on (`account.rs`, "The runtime's copy"), so its
//! runtime registers with the window closed too. Refresh tokens rotate, and
//! the account service ends the whole session when a superseded one is
//! presented again, so whoever refreshes does it under [`locked`] and writes
//! the result here before anyone else can read the file.
//!
//! Nothing here prints or logs the device code, the access token or the
//! refresh token. The user code is meant for the person and is shown.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub(crate) mod directory;

const API_BASE_URL: &str = "https://login.terminalx.ai";
/// Debug builds only, as for the desktop (`account.rs`): an HTTPS origin or a
/// loopback HTTP one, e.g. a local terminalx-saas stack.
const DEV_API_BASE_URL_ENV: &str = "TERMINALX_DEV_API_BASE_URL";
const DEVICE_CODE_PATH: &str = "/v1/desktop/auth/device/code";
const DEVICE_TOKEN_PATH: &str = "/v1/desktop/auth/device/token";
const LOGOUT_PATH: &str = "/v1/desktop/auth/logout";
const REFRESH_PATH: &str = "/v1/desktop/auth/refresh";
const RELAY_SESSION_PATH: &str = "/v1/desktop/machine-host/relay-session";
/// The cross-process lock beside the session file.
const LOCK: &str = "session.lock";
/// A refresh holds the lock across one request, which may take
/// [`REQUEST_TIMEOUT`].
const LOCK_WAIT: Duration = Duration::from_secs(45);
const CLIENT_ID: &str = "terminalx-desktop";
const LOCAL_PROFILE_ID: &str = "local-default";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// RFC 8628 §3.5: `slow_down` adds five seconds to the interval.
const SLOW_DOWN_STEP: Duration = Duration::from_secs(5);
/// The server's interval is honoured, but never below one second.
const MIN_INTERVAL: Duration = Duration::from_secs(1);

/// The account service origin: production, or in a debug build
/// [`DEV_API_BASE_URL_ENV`] when it is an HTTPS or loopback HTTP origin.
pub fn api_base_url() -> String {
    dev_origin(cfg!(debug_assertions), std::env::var(DEV_API_BASE_URL_ENV).ok().as_deref()).unwrap_or_else(|| API_BASE_URL.to_string())
}

fn dev_origin(debug_build: bool, value: Option<&str>) -> Option<String> {
    if !debug_build {
        return None;
    }
    let url = url::Url::parse(value?.trim()).ok()?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    let allowed = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    if !allowed || url.path() != "/" || url.query().is_some() || !url.username().is_empty() {
        log::warn!("ignoring {DEV_API_BASE_URL_ENV}: expected an HTTPS or loopback HTTP origin");
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// `<data dir>/account/session.json`, mode 0600 in a 0700 folder.
pub fn session_path(data_dir: &Path) -> PathBuf {
    data_dir.join("account").join("session.json")
}

/// Who the session belongs to, as the server names them.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub cloud_profile_id: String,
    pub user_id: String,
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

/// A desktop Cloud Session (the body of `POST /v1/desktop/auth/session`).
/// Fields this module does not read (organizations, capabilities) are kept
/// as the server sent them, for the runtime that registers with the relay.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: i64,
    pub cloud: Identity,
    /// Set by the background runtime when it rotates the shared refresh token
    /// while no window is attached, so desktop adoption and cleanup know the
    /// Keychain has not yet persisted this rotation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rotated_by_runtime: bool,
    #[serde(flatten)]
    pub rest: Map<String, Value>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session").field("expires_at", &self.expires_at).field("cloud", &self.cloud).finish_non_exhaustive()
    }
}

impl Session {
    fn validated(mut self) -> Result<Self> {
        self.access_token = self.access_token.trim().into();
        self.refresh_token = self.refresh_token.trim().into();
        self.cloud.email = self.cloud.email.trim().into();
        if self.access_token.is_empty()
            || self.refresh_token.is_empty()
            || self.expires_at <= 0
            || self.cloud.cloud_profile_id.trim().is_empty()
            || self.cloud.user_id.trim().is_empty()
            || self.cloud.email.is_empty()
        {
            bail!("the account service returned an incomplete session");
        }
        Ok(self)
    }

    /// The person, for messages: their name and email, or the email.
    pub fn who(&self) -> String {
        match self.cloud.display_name.as_deref().map(str::trim).filter(|name| !name.is_empty()) {
            Some(name) => format!("{name} ({})", self.cloud.email),
            None => self.cloud.email.clone(),
        }
    }
}

/// Run `work` holding the session lock, which every reader that may refresh
/// and every writer takes, in the window and the runtime alike. Blocking.
pub fn locked<T>(data_dir: &Path, work: impl FnOnce() -> Result<T>) -> Result<T> {
    let dir = data_dir.join("account");
    crate::machine_host::private_dir(&dir)?;
    crate::store::transaction::run(&dir.join(LOCK), LOCK_WAIT, work)
}

/// Hold the cross-process session lock until the returned file is dropped.
/// Used by handover and shutdown barriers so an in-flight token rotation
/// finishes saving before the process execs or exits. Blocking.
pub fn acquire_lock(data_dir: &Path, wait: Duration) -> Result<std::fs::File> {
    let dir = data_dir.join("account");
    crate::machine_host::private_dir(&dir)?;
    crate::store::transaction::write_lock(&dir.join(LOCK), wait)
}

/// The session family a refresh token belongs to: the account service mints
/// them as `drt_<family>.<secret>`, and a rotation keeps the family.
pub fn family(refresh_token: &str) -> Option<&str> {
    refresh_token.split_once('.').map(|(family, _)| family).filter(|family| family.len() > 4)
}

/// Whether a session whose refresh token is `held` and that expires at
/// `held_expires_at` was rotated since into `other`: same family, another
/// token, and either a later expiry or an explicit runtime rotation with an
/// equal expiry. Only then may `other` replace it; an older copy put back
/// would present a superseded token and end the session.
pub fn rotated(held: &str, held_expires_at: i64, other: &Session) -> bool {
    family(held).is_some()
        && family(held) == family(&other.refresh_token)
        && other.refresh_token != held
        && (other.expires_at > held_expires_at || (other.rotated_by_runtime && other.expires_at == held_expires_at))
}

/// The saved session, if this machine is signed in.
pub fn load(data_dir: &Path) -> Result<Option<Session>> {
    load_from(&session_path(data_dir))
}

fn load_from(path: &Path) -> Result<Option<Session>> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let session: Session = serde_json::from_slice(&bytes).with_context(|| format!("{} is not a session this version can read", path.display()))?;
    Ok(Some(session))
}

/// Keep `session`, replacing any other in one rename. The file is created
/// 0600, so the tokens are never readable by another user, even briefly.
pub fn save(data_dir: &Path, session: &Session) -> Result<()> {
    save_to(&session_path(data_dir), session)
}

fn save_to(path: &Path, session: &Session) -> Result<()> {
    let dir = path.parent().expect("the session file is in a folder");
    crate::machine_host::private_dir(dir)?;
    let temporary = dir.join(format!(".session.{}.json", std::process::id()));
    let _ = std::fs::remove_file(&temporary);
    let write = || -> Result<()> {
        #[cfg(windows)]
        let mut file = crate::win::fs::create_new_private(&temporary)?;
        #[cfg(not(windows))]
        let mut file = {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            options.open(&temporary)?
        };
        file.write_all(&serde_json::to_vec_pretty(session)?)?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)?;
        Ok(())
    };
    write().inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
    .with_context(|| format!("save {}", path.display()))
}

/// Forget the saved session if it is still the one whose refresh token is
/// `refresh_token`: one that a rotation or a new sign-in replaced stays.
/// Call it holding [`locked`]. Whether it removed one.
pub fn remove_if_current(data_dir: &Path, refresh_token: &str) -> Result<bool> {
    match load(data_dir) {
        Ok(Some(session)) if session.refresh_token == refresh_token => remove(data_dir),
        Ok(_) => Ok(false),
        // Unreadable: nothing anyone can use, so nothing to keep.
        Err(_) => remove(data_dir),
    }
}

/// Forget the saved session. Whether there was one.
pub fn remove(data_dir: &Path) -> Result<bool> {
    let path = session_path(data_dir);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("remove {}", path.display())),
    }
}

/// What `device/code` answers. `device_code` is a credential: it is sent back
/// to the token endpoint and nowhere else.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAuthorization {
    device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    #[serde(default)]
    pub verification_uri_complete: Option<String>,
    pub expires_in: u64,
    pub interval: u64,
}

impl std::fmt::Debug for DeviceAuthorization {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceAuthorization").field("user_code", &self.user_code).field("verification_uri", &self.verification_uri).finish_non_exhaustive()
    }
}

/// How a device-code sign-in ended without a session.
#[derive(Debug, PartialEq, Eq)]
pub enum Refused {
    /// The person denied it in the console.
    Denied,
    /// Nobody approved it in time.
    Expired,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Refused::Denied => "the sign-in was denied",
            Refused::Expired => "the code expired before anyone approved it",
        })
    }
}

impl std::error::Error for Refused {}

/// The account service ended the session (a refresh was refused): someone
/// must sign in again.
#[derive(Debug)]
pub struct SessionEnded;

impl std::fmt::Display for SessionEnded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the account session ended; sign in again")
    }
}

impl std::error::Error for SessionEnded {}

/// How the account service refused a machine relay session.
#[derive(Debug, PartialEq, Eq)]
pub enum RelaySessionRefused {
    /// `409 machine_runtime_superseded`: a newer runtime process started for
    /// this machine, so this one must stop serving.
    Superseded,
    /// `401`: the access token is not (or no longer) current.
    Unauthorized,
    /// `409 host_binding_owner_conflict`: another account binds this machine.
    OwnerConflict,
}

impl std::fmt::Display for RelaySessionRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            RelaySessionRefused::Superseded => "a newer runtime process serves this machine",
            RelaySessionRefused::Unauthorized => "the account service did not accept the access token",
            RelaySessionRefused::OwnerConflict => "another account has bound this machine",
        })
    }
}

impl std::error::Error for RelaySessionRefused {}

/// What `POST /v1/desktop/machine-host/relay-session` answers.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelaySessionGrant {
    pub relay_token: String,
    pub expires_at: i64,
    pub runtime_generation: u64,
    pub director_url: String,
}

impl std::fmt::Debug for RelaySessionGrant {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelaySessionGrant").field("expires_at", &self.expires_at).field("runtime_generation", &self.runtime_generation).finish_non_exhaustive()
    }
}

/// The account service at one origin.
pub struct Api {
    base: String,
    agent: ureq::Agent,
}

/// An error answer from the account service: its status and `error` code.
#[derive(Debug)]
struct Answered {
    status: u16,
    code: String,
}

impl Api {
    pub fn new(base: &str) -> Self {
        Self {
            base: base.trim_end_matches('/').to_string(),
            // Calls here are infrequent (relay session / token refresh), so
            // pooling idle connections across sleep or network changes leaves
            // half-open sockets that hang for REQUEST_TIMEOUT.
            agent: crate::data_privacy::http_agent()
                .timeout(REQUEST_TIMEOUT)
                .timeout_connect(Duration::from_secs(10))
                .max_idle_connections(0)
                .redirects(0)
                .build(),
        }
    }

    #[cfg_attr(not(unix), allow(dead_code))]
    fn build_path(segments: &[&str], query: &[(&str, String)]) -> Result<String> {
        let mut url = url::Url::parse("https://placeholder.invalid")?;
        {
            let mut path_segments = url.path_segments_mut().map_err(|_| anyhow!("invalid account API URL"))?;
            path_segments.extend(segments.iter().copied());
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in query {
                pairs.append_pair(k, v);
            }
        }
        let mut out = url.path().to_string();
        if let Some(q) = url.query() {
            out.push('?');
            out.push_str(q);
        }
        Ok(out)
    }

    #[cfg(unix)]
    pub(crate) fn phone_revocations(&self, session: &Session, host_id: &str, generation: u64) -> Result<Vec<crate::local_runtime::mobile::model::AccountPairingRevocation>> {
        #[derive(Deserialize)]
        struct Pending {
            revocations: Vec<crate::local_runtime::mobile::model::AccountPairingRevocation>,
        }
        anyhow::ensure!(crate::remote::host::valid_opaque_id(host_id), "invalid host id");
        let path = Self::build_path(
            &["v1", "desktop", "host-account-bindings", host_id, "revocations"],
            &[("bindingGeneration", generation.to_string())],
        )?;
        let answer = self.request_with_body("GET", &path, None, Some(&session.access_token), Duration::from_secs(10))?;
        match answer {
            Ok(body) => Ok(serde_json::from_value::<Pending>(body).context("decode pending phone revocations")?.revocations),
            Err(Answered { status, .. }) => bail!("phone revocation poll returned HTTP {status}"),
        }
    }

    #[cfg(unix)]
    pub(crate) fn acknowledge_phone_revocation(&self, session: &Session, host_id: &str, generation: u64, revocation_id: &str) -> Result<()> {
        anyhow::ensure!(crate::remote::host::valid_opaque_id(host_id), "invalid host id");
        anyhow::ensure!(crate::remote::host::valid_opaque_id(revocation_id), "invalid revocation id");
        let path = Self::build_path(
            &["v1", "desktop", "host-account-bindings", host_id, "revocations", revocation_id, "acknowledge"],
            &[],
        )?;
        let answer = self.request("POST", &path, json!({"bindingGeneration": generation}), Some(&session.access_token), Duration::from_secs(10))?;
        match answer {
            Ok(_) => Ok(()),
            Err(Answered { status, .. }) => bail!("phone revocation acknowledgement returned HTTP {status}"),
        }
    }

    fn post(&self, path: &str, body: Value, bearer: Option<&str>) -> Result<std::result::Result<Value, Answered>> {
        self.request("POST", path, body, bearer, REQUEST_TIMEOUT)
    }

    fn request(&self, method: &str, path: &str, body: Value, bearer: Option<&str>, timeout: Duration) -> Result<std::result::Result<Value, Answered>> {
        self.request_with_body(method, path, Some(body), bearer, timeout)
    }

    fn request_with_body(&self, method: &str, path: &str, body: Option<Value>, bearer: Option<&str>, timeout: Duration) -> Result<std::result::Result<Value, Answered>> {
        let mut request = self.agent.request(method, &format!("{}{path}", self.base)).timeout(timeout).set("content-type", "application/json");
        if let Some(token) = bearer {
            request = request.set("authorization", &format!("Bearer {token}"));
        }
        let answer = match body {
            Some(body) => request.send_json(body),
            None => request.call(),
        };
        match answer {
            Ok(response) => Ok(Ok(response.into_json().map_err(|_| anyhow!("the account service sent an unreadable answer"))?)),
            Err(ureq::Error::Status(status, response)) => {
                let code = response.into_json::<Value>().ok().and_then(|body| body["error"].as_str().map(str::to_string)).unwrap_or_default();
                Ok(Err(Answered { status, code }))
            }
            // The transport error names the address and the cause, never the body.
            Err(ureq::Error::Transport(error)) => Err(anyhow!("cannot reach the account service at {}: {error}", self.base)),
        }
    }

    /// Ask for a device code naming this machine.
    pub fn device_code(&self, label: &str, platform: &str) -> Result<DeviceAuthorization> {
        let body = json!({ "clientId": CLIENT_ID, "localProfileId": LOCAL_PROFILE_ID, "deviceLabel": label, "platform": platform });
        match self.post(DEVICE_CODE_PATH, body, None)? {
            Ok(value) => {
                let authorization: DeviceAuthorization = serde_json::from_value(value).map_err(|_| anyhow!("the account service sent an unreadable device code"))?;
                if authorization.device_code.is_empty() || authorization.user_code.is_empty() || authorization.verification_uri.is_empty() {
                    bail!("the account service sent an incomplete device code");
                }
                Ok(authorization)
            }
            Err(Answered { code, .. }) if code == "rate_limited" => bail!("too many sign-in requests from this network; wait a minute and try again"),
            Err(Answered { code, .. }) if code == "device_authorization_unavailable" => bail!("the account service does not offer device sign-in right now"),
            Err(Answered { status, code }) => bail!("the account service refused a device code ({status} {code})"),
        }
    }

    /// Poll until the person approves or denies `authorization`, or it
    /// expires. `sleep` waits between polls (tests pass one that does not).
    pub fn wait_for_session(&self, authorization: &DeviceAuthorization, mut sleep: impl FnMut(Duration)) -> Result<Session> {
        let mut interval = Duration::from_secs(authorization.interval).max(MIN_INTERVAL);
        let deadline = std::time::Instant::now() + Duration::from_secs(authorization.expires_in.max(1));
        let body = json!({ "clientId": CLIENT_ID, "deviceCode": authorization.device_code });
        loop {
            sleep(interval);
            if std::time::Instant::now() >= deadline {
                return Err(Refused::Expired.into());
            }
            match self.post(DEVICE_TOKEN_PATH, body.clone(), None) {
                Ok(Ok(value)) => {
                    let session: Session = serde_json::from_value(value).map_err(|_| anyhow!("the account service sent an unreadable session"))?;
                    return session.validated();
                }
                Ok(Err(Answered { code, .. })) if code == "authorization_pending" => {}
                Ok(Err(Answered { code, .. })) if code == "slow_down" => interval += SLOW_DOWN_STEP,
                Ok(Err(Answered { code, .. })) if code == "access_denied" => return Err(Refused::Denied.into()),
                Ok(Err(Answered { code, .. })) if code == "expired_token" => return Err(Refused::Expired.into()),
                Ok(Err(Answered { code, .. })) if code == "invalid_grant" => bail!("the account service no longer knows this code; run the sign-in again"),
                Ok(Err(Answered { status, code })) if status >= 500 || status == 429 => log::warn!("device sign-in: the account service answered {status} {code}; asking again"),
                Ok(Err(Answered { status, code })) => bail!("the account service refused the sign-in ({status} {code})"),
                // A network blip while someone approves: ask again until the code expires.
                Err(error) => log::warn!("device sign-in: {error:#}; asking again"),
            }
        }
    }

    /// Rotate `session`'s tokens. [`SessionEnded`] when the account service
    /// explicitly refuses the refresh token. Unstructured proxy/WAF/restart
    /// 400/401/403 answers stay transient so the saved session is not deleted.
    /// Call it holding [`locked`], and save the answer before releasing it.
    pub fn refresh(&self, session: &Session) -> Result<Session> {
        match self.post(REFRESH_PATH, json!({ "refreshToken": session.refresh_token }), None)? {
            Ok(value) => {
                let refreshed: Session = serde_json::from_value(value).map_err(|_| anyhow!("the account service sent an unreadable session"))?;
                refreshed.validated()
            }
            Err(Answered { status, code }) if is_terminal_refresh_refusal(status, &code) => Err(SessionEnded.into()),
            Err(Answered { status, code }) => bail!("the account service refused to refresh the session ({status} {code})"),
        }
    }

    /// A relay token for this machine's host key (terminalx-saas
    /// `machine-relay-access.md`, "Machine relay session"). With no
    /// `runtime_generation` the server starts a new one; with one, it
    /// refreshes it. Refusals that change what the runtime does are
    /// [`RelaySessionRefused`].
    pub fn relay_session(&self, access_token: &str, relay_host_id: &str, host_public_key_b64: &str, runtime_generation: Option<u64>) -> Result<RelaySessionGrant> {
        let mut body = json!({ "relayHostId": relay_host_id, "hostPublicKeyB64": host_public_key_b64 });
        if let Some(generation) = runtime_generation {
            body["runtimeGeneration"] = json!(generation);
        }
        match self.post(RELAY_SESSION_PATH, body, Some(access_token))? {
            Ok(value) => {
                let grant: RelaySessionGrant = serde_json::from_value(value).map_err(|_| anyhow!("the account service sent an unreadable relay session"))?;
                if grant.relay_token.is_empty() || grant.runtime_generation == 0 || grant.director_url.is_empty() {
                    bail!("the account service sent an incomplete relay session");
                }
                Ok(grant)
            }
            Err(Answered { status: 409, code }) if code == "machine_runtime_superseded" => Err(RelaySessionRefused::Superseded.into()),
            Err(Answered { status: 409, code }) if code == "host_binding_owner_conflict" => Err(RelaySessionRefused::OwnerConflict.into()),
            Err(Answered { status: 401, .. }) => Err(RelaySessionRefused::Unauthorized.into()),
            Err(Answered { status, code }) => bail!("the account service refused a relay session ({status} {code})"),
        }
    }

    /// End `session` at the account service. An unknown or expired session is
    /// already ended.
    pub fn logout(&self, session: &Session) -> Result<()> {
        match self.post(LOGOUT_PATH, json!({ "refreshToken": session.refresh_token }), Some(&session.access_token))? {
            Ok(_) => Ok(()),
            Err(Answered { status: 401 | 404, .. }) => Ok(()),
            Err(Answered { status, code }) => bail!("the account service refused to sign out ({status} {code})"),
        }
    }
}

pub(crate) fn is_terminal_refresh_refusal(status: u16, code: &str) -> bool {
    (status == 401
        && matches!(
            code,
            "invalid_grant"
                | "invalid_refresh_token"
                | "invalid_session"
                | "session_revoked"
                | "session_expired"
                | "token_revoked"
                | "access_revoked"
        ))
        || (status == 403 && code == "SSO_REQUIRED")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Read;
    use std::sync::{Arc, Mutex};

    /// What the service was sent: path, body and authorization.
    pub(crate) type Seen = Arc<Mutex<Vec<(String, Value, Option<String>)>>>;

    /// A loopback account service answering each request with the next of
    /// `answers` (status, body), recording what it was sent.
    pub(crate) fn service(answers: Vec<(u16, Value)>) -> (String, Seen, std::thread::JoinHandle<()>) {
        service_with_hook(answers, |_| {})
    }

    pub(crate) fn service_with_hook(
        answers: Vec<(u16, Value)>,
        before_reply: impl FnMut(&str) + Send + 'static,
    ) -> (String, Seen, std::thread::JoinHandle<()>) {
        let mut before_reply = before_reply;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = seen.clone();
        let handle = std::thread::spawn(move || {
            for (status, body) in answers {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                let head_end = loop {
                    let read = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..read]);
                    if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        break end + 4;
                    }
                };
                let head = String::from_utf8_lossy(&request[..head_end]).to_string();
                let length: usize = head
                    .lines()
                    .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").map(|value| value.trim().parse().unwrap()))
                    .unwrap_or(0);
                while request.len() < head_end + length {
                    let read = stream.read(&mut buffer).unwrap();
                    request.extend_from_slice(&buffer[..read]);
                }
                let path = head.split_whitespace().nth(1).unwrap().to_string();
                let bearer = head.lines().find_map(|line| line.to_ascii_lowercase().starts_with("authorization:").then(|| line[14..].trim().to_string()));
                let request_body = if length == 0 { Value::Null } else { serde_json::from_slice(&request[head_end..]).unwrap() };
                record.lock().unwrap().push((path.clone(), request_body, bearer));
                before_reply(&path);
                let text = body.to_string();
                let reason = if status == 200 { "OK" } else { "Bad Request" };
                write!(stream, "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len()).unwrap();
            }
        });
        (base, seen, handle)
    }

    pub(crate) fn session_body() -> Value {
        json!({
            "accessToken": "access-1",
            "refreshToken": "refresh-1",
            "expiresAt": 1_900_000_000_000_i64,
            "cloud": { "cloudProfileId": "cp1", "userId": "u1", "email": "person@example.com", "displayName": "A Person", "linkedAt": 1 },
            "organizations": [{ "orgId": "o1", "name": "Org", "role": "owner" }],
            "capabilities": { "flags": {}, "refreshedAt": 1 },
        })
    }

    fn authorization(interval: u64) -> Value {
        json!({ "deviceCode": "device-secret", "userCode": "BCDF-GHJK", "verificationUri": "https://console.example/device", "verificationUriComplete": "https://console.example/device?code=BCDF-GHJK", "expiresIn": 600, "interval": interval })
    }

    #[test]
    fn headless_host_binding_registers_heartbeats_and_rebinds_after_sign_out() {
        let (base, seen, handle) = service(vec![(201, json!({})), (200, json!({})), (200, json!({})), (201, json!({}))]);
        let api = Api::new(&base);
        let data = tempfile::tempdir().unwrap();
        let session: Session = serde_json::from_value(session_body()).unwrap();
        let key = crate::relay_e2ee::HostKeypair::from_secret([42; 32]);
        save(data.path(), &session).unwrap();
        let mut binding = None;
        directory::refresh(&api, &session, data.path(), &key, &mut binding).unwrap();
        directory::refresh(&api, &session, data.path(), &key, &mut binding).unwrap();
        assert!(directory::sign_out(&api, data.path(), false).unwrap().is_some());
        assert!(load(data.path()).unwrap().is_none());
        save(data.path(), &session).unwrap();
        directory::refresh(&api, &session, data.path(), &key, &mut binding).unwrap();
        handle.join().unwrap();

        let seen = seen.lock().unwrap();
        let root = "/v1/desktop/host-account-bindings";
        let host_id = key.host_id();
        assert_eq!(seen[0].0, root);
        assert_eq!(seen[0].1["hostId"], host_id);
        assert_eq!(seen[0].1["hostPublicKeyB64"], key.public_key_b64());
        assert_eq!(seen[0].1["capabilities"], json!(["headless-phone-pairing.v1"]));
        assert_eq!(seen[0].1["bindingGeneration"], 1);
        assert_eq!(seen[1].0, format!("{root}/{host_id}/heartbeat"));
        assert_eq!(seen[1].1, json!({"bindingGeneration": 1, "reachability": "live"}));
        assert_eq!(seen[2].0, format!("{root}/{host_id}"));
        assert_eq!(seen[2].1, json!({"bindingGeneration": 2, "reason": "host-sign-out"}));
        assert_eq!(seen[3].0, root);
        assert_eq!(seen[3].1["bindingGeneration"], 3);
        assert!(seen.iter().all(|(_, _, bearer)| bearer.as_deref() == Some("Bearer access-1")));
    }

    #[test]
    fn failed_unbind_can_be_retried_as_the_former_account() {
        let (base, seen, handle) = service(vec![
            (201, json!({})), (503, json!({})),
            (200, json!({})), (503, json!({})), (200, json!({})),
        ]);
        let api = Api::new(&base);
        let data = tempfile::tempdir().unwrap();
        let session: Session = serde_json::from_value(session_body()).unwrap();
        let key = crate::relay_e2ee::HostKeypair::from_secret([42; 32]);
        save(data.path(), &session).unwrap();
        let mut binding = None;
        directory::refresh(&api, &session, data.path(), &key, &mut binding).unwrap();
        assert!(directory::sign_out(&api, data.path(), false).is_err());
        assert!(load(data.path()).unwrap().is_none());
        assert!(directory::ensure_no_pending_sign_out(data.path()).is_err());
        assert!(directory::sign_out(&api, data.path(), false).unwrap().is_some());
        directory::ensure_no_pending_sign_out(data.path()).unwrap();
        let mut new_owner = session;
        new_owner.access_token = "new-account-token".into();
        new_owner.cloud.user_id = "new-account".into();
        save(data.path(), &new_owner).unwrap();
        // The new owner's register can succeed remotely before its reply is
        // lost. Its logout must advance past that attempt's generation.
        assert!(directory::refresh(&api, &new_owner, data.path(), &key, &mut binding).is_err());
        assert!(directory::sign_out(&api, data.path(), false).unwrap().is_some());
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        let generations: Vec<_> = seen.iter().map(|(_, body, _)| body["bindingGeneration"].as_u64().unwrap()).collect();
        assert_eq!(generations, [1, 2, 2, 3, 4]);
        assert_eq!(seen[1], seen[2]);
        assert_eq!(seen[2].2.as_deref(), Some("Bearer access-1"));
        assert_eq!(seen[3].2.as_deref(), Some("Bearer new-account-token"));
        assert_eq!(seen[4].2, seen[3].2);
    }

    #[test]
    fn sign_out_refreshes_an_expired_session_before_unbinding() {
        let mut renewed = session_body();
        renewed["accessToken"] = json!("fresh-access");
        renewed["refreshToken"] = json!("fresh-refresh");
        let (base, seen, handle) = service(vec![(201, json!({})), (503, json!({})), (200, renewed), (503, json!({})), (200, json!({})), (200, json!({}))]);
        let api = Api::new(&base);
        let data = tempfile::tempdir().unwrap();
        let mut session: Session = serde_json::from_value(session_body()).unwrap();
        let key = crate::relay_e2ee::HostKeypair::from_secret([42; 32]);
        save(data.path(), &session).unwrap();
        directory::refresh(&api, &session, data.path(), &key, &mut None).unwrap();
        session.expires_at = 1;
        save(data.path(), &session).unwrap();

        assert!(directory::sign_out(&api, data.path(), false).is_err(), "temporary refresh failure");
        assert!(load(data.path()).unwrap().is_none());
        assert!(directory::sign_out(&api, data.path(), false).is_err(), "temporary unbind failure");
        let signed_out = directory::sign_out(&api, data.path(), false).unwrap().unwrap().session;
        assert!(load(data.path()).unwrap().is_none());
        api.logout(&signed_out).unwrap();
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen[1], (REFRESH_PATH.into(), json!({"refreshToken": "refresh-1"}), None));
        assert_eq!(seen[1], seen[2]);
        assert_eq!(seen[3].0, format!("/v1/desktop/host-account-bindings/{}", key.host_id()));
        assert_eq!(seen[3].1["bindingGeneration"], 2);
        assert_eq!(seen[3].2.as_deref(), Some("Bearer fresh-access"));
        assert_eq!(seen[3], seen[4]);
        assert_eq!(seen[5], (LOGOUT_PATH.into(), json!({"refreshToken": "fresh-refresh"}), Some("Bearer fresh-access".into())));
    }

    /// A signed-in, registered machine whose session the service has ended.
    /// `expires_at` says whether the access token still looks current here.
    fn ended_session(base: &str, expires_at: Option<i64>) -> (Api, tempfile::TempDir) {
        let api = Api::new(base);
        let data = tempfile::tempdir().unwrap();
        let mut session: Session = serde_json::from_value(session_body()).unwrap();
        let key = crate::relay_e2ee::HostKeypair::from_secret([42; 32]);
        save(data.path(), &session).unwrap();
        directory::refresh(&api, &session, data.path(), &key, &mut None).unwrap();
        if let Some(expires_at) = expires_at {
            session.expires_at = expires_at;
            save(data.path(), &session).unwrap();
        }
        (api, data)
    }

    fn ended(result: Result<Option<directory::SignedOut>>) -> bool {
        result.err().is_some_and(|error| error.is::<SessionEnded>())
    }

    #[test]
    fn an_expired_session_ends_logout_until_it_is_forgotten_and_the_next_sign_in_knows_the_machine_stayed_bound() {
        let refused = || (401, json!({ "error": "invalid_refresh_token" }));
        let (base, seen, handle) = service(vec![(201, json!({})), refused(), refused(), refused(), (201, json!({}))]);
        let (api, data) = ended_session(&base, Some(1));

        assert!(ended(directory::sign_out(&api, data.path(), false)));
        assert!(ended(directory::sign_out(&api, data.path(), false)), "a retry meets the same refusal");
        assert!(load(data.path()).unwrap().is_none());
        assert!(directory::ensure_no_pending_sign_out(data.path()).is_err(), "nothing was cleared without being asked");
        assert_eq!(directory::left_bound_to(data.path()).unwrap(), None);

        let signed_out = directory::sign_out(&api, data.path(), true).unwrap().unwrap();
        assert!(signed_out.left_bound);
        directory::ensure_no_pending_sign_out(data.path()).unwrap();
        assert_eq!(directory::left_bound_to(data.path()).unwrap().as_deref(), Some("A Person (person@example.com)"));
        assert!(directory::sign_out(&api, data.path(), true).unwrap().is_none());

        // The next sign-in registers; an accepted registration owns the binding again.
        let session: Session = serde_json::from_value(session_body()).unwrap();
        let key = crate::relay_e2ee::HostKeypair::from_secret([42; 32]);
        save(data.path(), &session).unwrap();
        directory::refresh(&api, &session, data.path(), &key, &mut None).unwrap();
        assert_eq!(directory::left_bound_to(data.path()).unwrap(), None);
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        assert!(seen[1..4].iter().all(|request| *request == (REFRESH_PATH.into(), json!({"refreshToken": "refresh-1"}), None)));
        assert_eq!(seen[4].1["bindingGeneration"], 1, "no unbind was attempted, so the generation did not move");
    }

    #[test]
    fn a_revoked_session_that_looks_current_ends_logout_the_same_way() {
        let (base, seen, handle) = service(vec![
            (201, json!({})),
            (401, json!({ "error": "invalid_session" })), (401, json!({ "error": "invalid_refresh_token" })),
            (401, json!({ "error": "invalid_session" })), (401, json!({ "error": "invalid_refresh_token" })),
            (201, json!({})),
        ]);
        let (api, data) = ended_session(&base, None);

        assert!(ended(directory::sign_out(&api, data.path(), false)));
        assert!(directory::ensure_no_pending_sign_out(data.path()).is_err());
        assert!(directory::sign_out(&api, data.path(), true).unwrap().unwrap().left_bound);
        directory::ensure_no_pending_sign_out(data.path()).unwrap();
        assert!(directory::left_bound_to(data.path()).unwrap().is_some());

        let session: Session = serde_json::from_value(session_body()).unwrap();
        let key = crate::relay_e2ee::HostKeypair::from_secret([42; 32]);
        save(data.path(), &session).unwrap();
        directory::refresh(&api, &session, data.path(), &key, &mut None).unwrap();
        assert_eq!(directory::left_bound_to(data.path()).unwrap(), None);
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        let unbind = format!("/v1/desktop/host-account-bindings/{}", key.host_id());
        assert_eq!(seen[1].0, unbind);
        assert_eq!(seen[2].0, REFRESH_PATH);
        assert_eq!(seen[3], seen[1], "the retry repeats the same unbind generation");
        assert_eq!(seen[5].1["bindingGeneration"], 3, "the registration passes the unbind that may have landed");
    }

    #[test]
    fn a_revoked_access_token_is_renewed_and_forgetting_never_skips_a_transient_failure() {
        let mut renewed = session_body();
        renewed["accessToken"] = json!("fresh-access");
        renewed["refreshToken"] = json!("fresh-refresh");
        let (base, seen, handle) = service(vec![
            (201, json!({})),
            (401, json!({ "error": "invalid_session" })), (200, renewed), (503, json!({})),
            (200, json!({})),
        ]);
        let (api, data) = ended_session(&base, None);

        let error = directory::sign_out(&api, data.path(), true).err().unwrap();
        assert!(!error.is::<SessionEnded>(), "a 503 is retried, not forgotten");
        assert!(directory::ensure_no_pending_sign_out(data.path()).is_err());
        let signed_out = directory::sign_out(&api, data.path(), true).unwrap().unwrap();
        assert!(!signed_out.left_bound);
        assert_eq!(signed_out.session.refresh_token, "fresh-refresh", "the renewed session was kept for the retry");
        assert_eq!(directory::left_bound_to(data.path()).unwrap(), None);
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen[3].2.as_deref(), Some("Bearer fresh-access"));
        assert_eq!(seen[4], seen[3]);
    }

    #[test]
    fn a_device_code_sign_in_waits_for_approval_and_slows_down_when_told() {
        let (base, seen, handle) = service(vec![
            (200, authorization(5)),
            (400, json!({ "error": "authorization_pending" })),
            (400, json!({ "error": "slow_down" })),
            (200, session_body()),
        ]);
        let api = Api::new(&base);
        let code = api.device_code("dev-server", "linux").unwrap();
        assert_eq!(code.user_code, "BCDF-GHJK");
        assert!(!format!("{code:?}").contains("device-secret"), "the device code is never printed");
        let mut waits = Vec::new();
        let session = api.wait_for_session(&code, |wait| waits.push(wait)).unwrap();
        handle.join().unwrap();
        assert_eq!(waits, [Duration::from_secs(5), Duration::from_secs(5), Duration::from_secs(10)]);
        assert_eq!(session.who(), "A Person (person@example.com)");
        assert!(!format!("{session:?}").contains("access-1") && !format!("{session:?}").contains("refresh-1"));
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, DEVICE_CODE_PATH);
        assert_eq!(seen[0].1, json!({ "clientId": CLIENT_ID, "localProfileId": LOCAL_PROFILE_ID, "deviceLabel": "dev-server", "platform": "linux" }));
        assert!(seen[1..].iter().all(|(path, body, bearer)| path == DEVICE_TOKEN_PATH && *body == json!({ "clientId": CLIENT_ID, "deviceCode": "device-secret" }) && bearer.is_none()));
    }

    #[test]
    fn a_denied_or_expired_code_ends_the_sign_in() {
        for (error, refused) in [("access_denied", Refused::Denied), ("expired_token", Refused::Expired)] {
            let (base, _, handle) = service(vec![(200, authorization(1)), (400, json!({ "error": error }))]);
            let api = Api::new(&base);
            let code = api.device_code("dev-server", "linux").unwrap();
            let result = api.wait_for_session(&code, |_| {});
            handle.join().unwrap();
            assert_eq!(result.unwrap_err().downcast::<Refused>().unwrap(), refused);
        }
    }

    #[test]
    fn an_incomplete_session_is_refused() {
        let mut body = session_body();
        body["refreshToken"] = json!(" ");
        let (base, _, handle) = service(vec![(200, authorization(1)), (200, body)]);
        let api = Api::new(&base);
        let code = api.device_code("dev-server", "linux").unwrap();
        assert!(api.wait_for_session(&code, |_| {}).is_err());
        handle.join().unwrap();
    }

    #[test]
    fn the_session_file_is_private_and_keeps_what_it_does_not_read() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).unwrap().is_none());
        let session: Session = serde_json::from_value(session_body()).unwrap();
        save(dir.path(), &session).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = session_path(dir.path());
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        let saved: Value = serde_json::from_slice(&std::fs::read(session_path(dir.path())).unwrap()).unwrap();
        assert_eq!(saved, session_body(), "organizations, capabilities and linkedAt are kept for the relay registration");
        assert_eq!(load(dir.path()).unwrap().unwrap().cloud.email, "person@example.com");
        assert!(remove(dir.path()).unwrap());
        assert!(!remove(dir.path()).unwrap());
    }

    #[test]
    fn logout_sends_the_refresh_token_with_the_access_token() {
        let (base, seen, handle) = service(vec![(200, json!({})), (401, json!({ "error": "invalid_session" }))]);
        let api = Api::new(&base);
        let session: Session = serde_json::from_value(session_body()).unwrap();
        api.logout(&session).unwrap();
        api.logout(&session).unwrap();
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, LOGOUT_PATH);
        assert_eq!(seen[0].1, json!({ "refreshToken": "refresh-1" }));
        assert_eq!(seen[0].2.as_deref(), Some("Bearer access-1"));
    }

    #[test]
    fn a_refresh_rotates_the_session_and_a_refused_one_ends_it() {
        let mut rotated = session_body();
        rotated["accessToken"] = json!("access-2");
        rotated["refreshToken"] = json!("refresh-2");
        let (base, seen, handle) = service(vec![
            (200, rotated),
            (403, json!({})),
            (401, json!({})),
            (401, json!({ "error": "invalid_refresh_token" })),
        ]);
        let api = Api::new(&base);
        let session: Session = serde_json::from_value(session_body()).unwrap();
        assert_eq!(api.refresh(&session).unwrap().refresh_token, "refresh-2");
        assert!(!api.refresh(&session).unwrap_err().is::<SessionEnded>(), "unstructured 403 must stay transient");
        assert!(!api.refresh(&session).unwrap_err().is::<SessionEnded>(), "unstructured 401 must stay transient");
        assert!(api.refresh(&session).unwrap_err().is::<SessionEnded>());
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, REFRESH_PATH);
        assert_eq!(seen[0].1, json!({ "refreshToken": "refresh-1" }));
        assert_eq!(seen[0].2, None, "a refresh sends no access token");
    }

    #[test]
    fn a_relay_session_starts_a_generation_then_refreshes_it_and_stops_when_superseded() {
        let grant = json!({ "relayToken": "relay-jwt", "expiresAt": 1_900_000_000_000_i64, "runtimeGeneration": 5, "directorUrl": "https://relay.example" });
        let (base, seen, handle) = service(vec![
            (200, grant.clone()),
            (200, grant),
            (409, json!({ "error": "machine_runtime_superseded" })),
            (409, json!({ "error": "host_binding_owner_conflict" })),
            (401, json!({ "error": "unauthorized" })),
        ]);
        let api = Api::new(&base);
        let started = api.relay_session("access-1", "host-id", "key", None).unwrap();
        assert_eq!(started.runtime_generation, 5);
        assert!(!format!("{started:?}").contains("relay-jwt"), "the relay token is never printed");
        api.relay_session("access-1", "host-id", "key", Some(5)).unwrap();
        let refused = |result: Result<RelaySessionGrant>| result.unwrap_err().downcast::<RelaySessionRefused>().unwrap();
        assert_eq!(refused(api.relay_session("access-1", "host-id", "key", Some(5))), RelaySessionRefused::Superseded);
        assert_eq!(refused(api.relay_session("access-1", "host-id", "key", Some(5))), RelaySessionRefused::OwnerConflict);
        assert_eq!(refused(api.relay_session("access-1", "host-id", "key", Some(5))), RelaySessionRefused::Unauthorized);
        handle.join().unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen[0].0, RELAY_SESSION_PATH);
        assert_eq!(seen[0].1, json!({ "relayHostId": "host-id", "hostPublicKeyB64": "key" }), "a process starts without a generation");
        assert_eq!(seen[1].1, json!({ "relayHostId": "host-id", "hostPublicKeyB64": "key", "runtimeGeneration": 5 }), "and refreshes with its own");
        assert_eq!(seen[0].2.as_deref(), Some("Bearer access-1"));
    }

    #[test]
    fn only_a_later_rotation_of_the_same_session_replaces_it() {
        let held: Session = serde_json::from_value(json!({
            "accessToken": "dat_family-a.one", "refreshToken": "drt_family-a.one", "expiresAt": 100,
            "cloud": { "cloudProfileId": "cp1", "userId": "u1", "email": "person@example.com" },
        }))
        .unwrap();
        let with = |refresh: &str, expires_at: i64| {
            let mut other = held.clone();
            other.refresh_token = refresh.into();
            other.expires_at = expires_at;
            other
        };
        assert!(rotated(&held.refresh_token, held.expires_at, &with("drt_family-a.two", 200)));
        assert!(!rotated(&held.refresh_token, held.expires_at, &with("drt_family-a.two", 100)), "unmarked equal-expiry copy is not treated as a rotation");
        let mut runtime_equal = with("drt_family-a.two", 100);
        runtime_equal.rotated_by_runtime = true;
        assert!(rotated(&held.refresh_token, held.expires_at, &runtime_equal), "runtime-marked rotation with equal expiry is adopted");
        let mut runtime_older = with("drt_family-a.two", 50);
        runtime_older.rotated_by_runtime = true;
        assert!(!rotated(&held.refresh_token, held.expires_at, &runtime_older), "rollback to an earlier expiry is still rejected");
        assert!(!rotated(&held.refresh_token, held.expires_at, &with("drt_family-a.two", 50)), "an older copy never goes back");
        assert!(!rotated(&held.refresh_token, held.expires_at, &with("drt_family-b.two", 200)), "another sign-in is not a rotation");
        assert!(!rotated(&held.refresh_token, held.expires_at, &held), "the same token is not a rotation");
        assert!(!rotated("opaque", 1, &with("opaque2", 200)), "tokens with no family are never matched");
    }

    #[test]
    fn acquire_lock_serializes_with_other_lock_holders_until_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let held = acquire_lock(dir.path(), Duration::from_secs(1)).unwrap();
        assert!(acquire_lock(dir.path(), Duration::from_millis(30)).is_err(), "contended acquire_lock times out while held");
        let path = dir.path().to_path_buf();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            drop(held);
        });
        let value = locked(&path, || Ok(42)).unwrap();
        releaser.join().unwrap();
        assert_eq!(value, 42);
    }

    #[test]
    fn a_session_is_removed_only_while_it_is_still_the_saved_one() {
        let dir = tempfile::tempdir().unwrap();
        let session: Session = serde_json::from_value(session_body()).unwrap();
        save(dir.path(), &session).unwrap();
        locked(dir.path(), || {
            assert!(!remove_if_current(dir.path(), "refresh-0")?, "a replaced session stays");
            assert!(remove_if_current(dir.path(), "refresh-1")?);
            Ok(())
        })
        .unwrap();
        assert!(load(dir.path()).unwrap().is_none());
    }

    #[test]
    fn only_a_debug_build_takes_another_origin() {
        assert_eq!(dev_origin(false, Some("http://127.0.0.1:42220")), None);
        assert_eq!(dev_origin(true, Some("http://127.0.0.1:42220")).as_deref(), Some("http://127.0.0.1:42220"));
        assert_eq!(dev_origin(true, Some("http://example.com")), None);
        assert_eq!(dev_origin(true, Some("https://api.example.com/v1")), None);
    }

    #[cfg(unix)]
    #[test]
    fn phone_revocation_api_rejects_traversal_and_query_ids_before_network() {
        let api = Api::new("http://127.0.0.1:1");
        let session: Session = serde_json::from_value(session_body()).unwrap();
        for bad in ["../other", "a/b", "id?extra=1", "id#frag", ""] {
            assert!(api.phone_revocations(&session, bad, 1).is_err(), "host_id {bad:?}");
            assert!(api.acknowledge_phone_revocation(&session, "host_1", 1, bad).is_err(), "revocation_id {bad:?}");
        }
        assert_eq!(
            Api::build_path(&["v1", "desktop", "host-account-bindings", "host_1", "revocations"], &[("bindingGeneration", "4".into())]).unwrap(),
            "/v1/desktop/host-account-bindings/host_1/revocations?bindingGeneration=4"
        );
    }

    #[test]
    fn relay_session_grant_ignores_unknown_future_fields() {
        let grant: RelaySessionGrant = serde_json::from_value(json!({
            "relayToken": "relay-jwt",
            "expiresAt": 1_900_000_000_000_i64,
            "runtimeGeneration": 7,
            "directorUrl": "https://relay.example",
            "futureRegion": "us-east-1"
        }))
        .unwrap();
        assert_eq!(grant.runtime_generation, 7);
    }

    #[test]
    fn refresh_treats_raw_html_401_and_403_from_proxies_as_transient() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            for status in [401_u16, 403_u16] {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut buf = [0_u8; 4096];
                let _ = stream.read(&mut buf);
                let body = "<html><body>Proxy restart</body></html>";
                write!(
                    stream,
                    "HTTP/1.1 {status} Error\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let api = Api::new(&base);
        let session: Session = serde_json::from_value(session_body()).unwrap();
        assert!(!api.refresh(&session).unwrap_err().is::<SessionEnded>(), "HTML 401 must stay transient");
        assert!(!api.refresh(&session).unwrap_err().is::<SessionEnded>(), "HTML 403 must stay transient");
        handle.join().unwrap();
    }
}
