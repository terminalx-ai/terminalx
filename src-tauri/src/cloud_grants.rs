//! Cloud agent credential grants (PRO-17): how a cloud workspace runtime gets
//! the Claude Code, Codex and Cursor credentials its agents run with, without
//! a refresh token ever entering the VM.
//!
//! The API (terminalx-saas `apps/api`) is the only refresher. The runtime
//! enrolls an X25519 public key of its own
//! (`POST /v1/cloud-workspace-bootstrap/agent-grant-key`), then fetches
//! short-lived grants sealed to it (`POST .../agent-grants`) and fetches again
//! at the `refreshAfter` the server names, and before any grant expires.
//! Both calls authenticate with the runtime credential from
//! `cloud_bootstrap`.
//!
//! A sealed grant is `X25519-HKDF-SHA256/A256GCM-KW/A256GCM`: an ephemeral
//! X25519 agreement with the runtime's key derives a key-encryption key, which
//! unwraps a per-grant content key, which opens the plaintext. Every header
//! field is bound as AAD, and the runtime refuses a header that is not for its
//! own workspace, runtime generation and key, one that has expired, and one
//! whose epoch is lower than one it has already seen for that credential.
//! `fixtures/cloud_agent_grant_vector.json` is shared with the server.
//!
//! What lives where:
//!
//! - **The grant key** is held in memory and written only to a tmpfs
//!   directory ([`GRANT_DIR_ENV`], else `/dev/shm/terminalx-<uid>`, else
//!   `$XDG_RUNTIME_DIR/terminalx`, each with a `ws-<hash of the workspace
//!   id>` directory inside, so two runtimes under one account never share
//!   one), so a crash-restart within one runtime
//!   generation enrolls the same key again. Without a tmpfs directory it is
//!   memory-only: a restart then enrolls a new key, which the server refuses
//!   (`cloud_agent_grant_key_conflict`) until it rotates the generation, and
//!   the runtime serves without grants until then.
//! - **Grants** are held in memory only and wiped when replaced or dropped.
//!   Claude Code and Cursor take theirs from the environment of the agent
//!   process ([`agent_env`]).
//! - **Codex** reads its credential from `$CODEX_HOME/auth.json`. `CODEX_HOME`
//!   stays the managed home `harness::codex::home` builds in the data
//!   directory, because that is where the rollouts the transcript view and
//!   `codex resume` depend on live, and they must survive a restart. Only
//!   `auth.json` moves: in a cloud workspace the managed home's `auth.json` is
//!   a symlink to `<tmpfs>/agent-homes/codex/auth.json`, written 0600 from the
//!   grant, instead of a link to the reader's `~/.codex/auth.json`. The file
//!   carries an empty `refresh_token`, so Codex never tries to refresh (and so
//!   never writes back through the link). Without tmpfs no Codex auth file is
//!   written: an API key falls back to `CODEX_API_KEY`, ChatGPT tokens are
//!   skipped.
//!
//! Nothing here writes to the data directory, `~/.codex` or `~/.claude`.
//!
//! Time: a grant is judged by its own lifetime (`expiresAt - issuedAt`, less
//! a skew allowance) counted from when it arrived on this machine's
//! monotonic clock, and the next fetch by `refreshAfter - issuedAt`, so a VM
//! clock that is off neither refuses grants nor hammers the server. Only
//! when the server sent no grant at all is `refreshAfter` compared with the
//! wall clock (bounded, with a 30 s fallback).
//!
//! When the runtime credential is rejected (401, or `is_rejected()` from the
//! bootstrap refresh loop) or the server holds another key, every grant is
//! dropped at once, the Codex file removed and the enrollment forgotten.
//!
//! Known limitations, to verify against a real `claude`:
//!
//! - Variables are set in the PTY's environment before the login shell runs,
//!   so a profile that exports `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`
//!   or `CURSOR_API_KEY` itself overrides the grant. Unset names are removed
//!   after the profile (`env -u`), so those cannot shadow it.
//! - Claude Code asks before it uses an `ANTHROPIC_API_KEY` it finds in the
//!   environment (2.1.285 and 2.1.358), which holds the first prompt. A
//!   ticket's agent, with nobody there to answer, has that answered for a key
//!   granted here (`harness::claude::trust::prepare_for_ticket`).
//! - An `apiKeyHelper` in settings outranks `CLAUDE_CODE_OAUTH_TOKEN`, so a
//!   helper configured on the VM wins over an OAuth grant.
//!
//! **A grant the provider refuses** (#667). An agent launched on a grant can
//! exit during startup, or end a turn, saying its provider refused its
//! sign-in (a revoked login answers 401 long before its access token
//! expires). The session manager then calls [`reject_launch`]: the grant it
//! started with is marked refused, the provider's agents are said to need a
//! sign-in ([`SIGN_IN_REQUIRED`], reason `provider-refused`), and the server
//! is told once (`POST .../agent-grant-rejected` with the credential id,
//! grant id, version and epoch, terminalx-saas #241), which refreshes the
//! login or marks it sign-in required. A sync follows at once and, while the
//! login stands refused by either word, every [`REFUSED_RECHECK`] after, so
//! a login signed in again reaches the same tab without a restart; a launch
//! of that agent first waits briefly for a fresh one.
//! The refusal is read from the agent's own output, so it is a hint, and the
//! server settles it in the grant list, not in its reply to the report. The
//! mark goes when a grant of another version or epoch arrives (the forced
//! refresh worked), when the credential stops being connected (the server's
//! own state then speaks), or when the provider answers an agent started on
//! that grant after all. The same grant, still connected, after the server
//! took the report, is a check not settled yet (queued, or a refresh that
//! failed for now), and the mark stays; that grant is not reported again.
//!
//! A credential that is revoked, disconnected or unavailable, or that the
//! server stops sending a grant for, stops being injected into new sessions
//! and its Codex file is removed; running sessions are never killed. A rotated
//! credential (new version or epoch) is injected into new sessions at once;
//! sessions started with the old one keep it and are counted in
//! [`status_json`] as needing a restart. The count follows PTY tabs exactly
//! and ACP (Cursor) tabs until they are relaunched.
//!
//! **Personal routes** (PRO-18). A workspace creator may route an agent
//! through their own endpoint (a gateway or model provider with a
//! credential they stored) or through a credential helper they manage in
//! the workspace, instead of the organization's login. The server then sends
//! that route as the provider's only grant (`mode: route`), never the
//! organization's login beside it, and this runtime says it can apply one
//! (`agent-routes-v1` on the fetch). A route sets the CLI's endpoint
//! variables, unsets every other credential variable so nothing
//! app-managed can override it, and adds what the CLI takes on its command
//! line ([`launch_grant`]: Claude Code's `apiKeyHelper` and endpoint in
//! `--settings`, Codex's `model_providers` overrides, the route's model).
//! A launch reads all of it, the variables included, from one snapshot. A template
//! version this runtime does not know is never guessed at: the agent then
//! gets no credential and its tab says why. Each route version is checked
//! from the workspace (`agent_route_check`): its model list read with the
//! credential, or the helper run and its credential tried, and the outcome
//! reported to the server (codes and model ids only), which is what labels
//! a route working in Settings.

use std::collections::HashMap;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose, Engine as _};
use hkdf::Hkdf;
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, Zeroizing};

pub const ALG: &str = "X25519-HKDF-SHA256/A256GCM-KW/A256GCM";
const AAD_LABEL: &str = "terminalx-cloud-agent-grant-v1";
const KEK_INFO: &[u8] = b"terminalx-cloud-agent-grant-v1/kek";

/// Overrides where the grant key and Codex auth file live (a tmpfs mount).
pub const GRANT_DIR_ENV: &str = "TERMINALX_CLOUD_GRANT_DIR";
const KEY_FILE: &str = "grant-key.json";
const AGENT_HOMES: &str = "agent-homes";
const CODEX_AUTH_FILE: &str = "auth.json";

const ENROLL_PATH: &str = "/v1/cloud-workspace-bootstrap/agent-grant-key";
const FETCH_PATH: &str = "/v1/cloud-workspace-bootstrap/agent-grants";
const ROUTE_CHECK_PATH: &str = "/v1/cloud-workspace-bootstrap/agent-route-check";
const REJECTED_PATH: &str = "/v1/cloud-workspace-bootstrap/agent-grant-rejected";
/// The credential state for a login the provider no longer accepts: the
/// server's (terminalx-saas #241), and this runtime's for a grant an agent
/// was refused with until the server has its say.
pub const SIGN_IN_REQUIRED: &str = "sign-in-required";
/// While a grant stands refused, fetch at least this often: a login
/// connected again then reaches running tabs within it.
const REFUSED_RECHECK: Duration = Duration::from_secs(30);
const CAPABILITIES_HEADER: &str = "x-terminalx-cloud-workspace-runtime-capabilities";
/// Said on every fetch: this runtime applies personal routes (PRO-18).
pub const ROUTES_CAPABILITY: &str = "agent-routes-v1";
const ROUTE_STALE: &str = "cloud_agent_route_stale";
/// The credential ids of organization routes (PRO-310, terminalx-saas
/// `organizationModelRouteService`): what tells one from a login or a
/// creator's own route. The server sends them only to organizations behind
/// `cloud.agent-routes.organization.v1`.
const ORGANIZATION_ROUTE_PREFIX: &str = "orgroute_";
/// The reason given with a sign-in an agent needs because the organization
/// route its sessions ran on no longer applies here, and nothing replaced it.
pub const ORGANIZATION_ROUTE_REMOVED: &str = "organization-route-removed";
const KEY_CONFLICT: &str = "cloud_agent_grant_key_conflict";
const KEY_REQUIRED: &str = "cloud_agent_grant_key_required";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Fetch again this long before a grant expires.
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);
/// Taken off every grant's lifetime: the request's transit, and the server
/// stamping `issuedAt` a moment before the answer left.
const SKEW_ALLOWANCE: Duration = Duration::from_secs(30);
/// No grant is trusted for longer than this, whatever it says.
const MAX_GRANT_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);
/// When the server sent no grant (so there is no server time to measure
/// `refreshAfter` from) and this VM's clock says it has already passed.
const FALLBACK_REFRESH: Duration = Duration::from_secs(30);
/// How long a Codex launch waits for the first sync.
const FIRST_SYNC_WAIT: Duration = Duration::from_secs(5);
const MIN_REFRESH: Duration = Duration::from_secs(5);
const MAX_REFRESH: Duration = Duration::from_secs(15 * 60);
const BACKOFF_START: Duration = Duration::from_secs(1);
const BACKOFF_CAP: Duration = Duration::from_secs(5 * 60);
/// How often a paused loop looks again while the runtime credential is
/// rejected.
const REJECTED_PAUSE: Duration = Duration::from_secs(30);
const MAX_GRANTS: usize = 64;

const CLAUDE_API_KEY_ENV: &str = "ANTHROPIC_API_KEY";
const CLAUDE_AUTH_TOKEN_ENV: &str = "ANTHROPIC_AUTH_TOKEN";
const CLAUDE_OAUTH_ENV: &str = "CLAUDE_CODE_OAUTH_TOKEN";
const CODEX_API_KEY_ENV: &str = "CODEX_API_KEY";
const CURSOR_API_KEY_ENV: &str = "CURSOR_API_KEY";
const ANTIGRAVITY_API_KEY_ENV: &str = "GEMINI_API_KEY";
const GOOGLE_API_KEY_ENV: &str = "GOOGLE_API_KEY";
const CLAUDE_BASE_URL_ENV: &str = "ANTHROPIC_BASE_URL";
const CLAUDE_GATEWAY_DISCOVERY_ENV: &str = "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY";
const OPENAI_API_KEY_ENV: &str = "OPENAI_API_KEY";
/// Where a Codex route's provider key travels (its `env_key`).
const CODEX_ROUTE_KEY_ENV: &str = "TERMINALX_CODEX_ROUTE_KEY";
/// The Codex model provider a route defines; not one of Codex's reserved ids.
const CODEX_ROUTE_PROVIDER: &str = "terminalx";
/// Claude Code's own endpoint, where a helper's credential goes when the
/// route names none.
const CLAUDE_DEFAULT_BASE_URL: &str = "https://api.anthropic.com";
/// How long a Codex auth command may take, and how often Codex runs it.
const CODEX_AUTH_TIMEOUT_MS: i64 = 15_000;
const CODEX_AUTH_REFRESH_MS: i64 = 300_000;
/// A failed or unverified route check is tried again after this.
const ROUTE_RECHECK_AFTER: Duration = Duration::from_secs(5 * 60);

// ------------------------------------------------------------------ the wire

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Provider {
    Claude,
    Codex,
    Cursor,
    Antigravity,
}

impl Provider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Cursor => "cursor",
            Self::Antigravity => "antigravity",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "cursor" => Some(Self::Cursor),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }

    /// The agent's name, as the app shows it.
    fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Cursor => "Cursor",
            Self::Antigravity => "Antigravity",
        }
    }

    /// Variables that sign the agent in by themselves. A workspace whose
    /// configuration sets one does not need a grant for this provider.
    fn auth_env(self) -> &'static [&'static str] {
        match self {
            Self::Claude => &[CLAUDE_API_KEY_ENV, CLAUDE_AUTH_TOKEN_ENV, CLAUDE_OAUTH_ENV, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"],
            Self::Codex => &[CODEX_API_KEY_ENV, "OPENAI_API_KEY"],
            Self::Cursor => &[CURSOR_API_KEY_ENV],
            Self::Antigravity => &[ANTIGRAVITY_API_KEY_ENV, GOOGLE_API_KEY_ENV],
        }
    }
}

/// An agent that has no way to sign in in this cloud workspace (PRO-78). No
/// secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInRequired {
    pub provider: &'static str,
    /// `not-connected` when the organization has no login for the provider,
    /// else the server's state for the one it has: `revoked`,
    /// `disconnected` or `unavailable`.
    pub state: String,
    /// Why, when the server says (`shared-use-policy`, `token-expired`).
    pub reason: Option<String>,
}

/// Everything the AAD binds. Counters are milliseconds or plain integers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrantHeader {
    pub workspace_id: String,
    pub provider: String,
    pub credential_id: String,
    pub key_thumbprint: String,
    pub epoch: u64,
    pub runtime_generation: u64,
    pub grant_id: String,
    pub issued_at: u64,
    pub expires_at: u64,
}

/// A grant as the server sends it; the byte fields are base64url, no padding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedGrant {
    pub v: u8,
    pub alg: String,
    pub header: GrantHeader,
    pub ephemeral_public_key: String,
    pub wrap_iv: String,
    pub wrapped_key: String,
    pub iv: String,
    pub ciphertext: String,
    pub tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Enrolled {
    pub v: u8,
    pub key_thumbprint: String,
    pub runtime_generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialEntry {
    pub provider: String,
    pub credential_id: String,
    pub state: String,
    pub epoch: u64,
    pub version: u64,
    #[serde(default)]
    pub rotation: Option<String>,
    /// Why a credential is not connected (`shared-use-policy`,
    /// `token-expired`, or a `route-*` reason for a personal route the
    /// server withholds), when the server says.
    #[serde(default)]
    pub reason: Option<String>,
    /// `route` for the creator's personal route (PRO-18).
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Fetched {
    pub v: u8,
    pub workspace_id: String,
    pub runtime_generation: u64,
    pub key_thumbprint: String,
    pub refresh_after: u64,
    /// Parsed one by one, so one malformed grant does not cost the others.
    pub grants: Vec<Value>,
    pub credentials: Vec<Value>,
}

const CONNECTED: &str = "connected";

/// Why a grant call failed.
#[derive(Debug)]
pub enum GrantCallError {
    /// 401: the runtime credential is invalid or fenced.
    Rejected,
    /// 409 `cloud_agent_grant_key_conflict`: another key is enrolled for this
    /// runtime generation.
    KeyConflict,
    /// 409 `cloud_agent_grant_key_required`: no key (or another key) is
    /// enrolled for the current generation.
    KeyRequired,
    /// 409 `cloud_agent_route_stale`: the route a check was of has changed
    /// or gone since (PRO-18); the check is not worth sending again.
    RouteStale,
    /// 404: the server has no such route (one from before it).
    NotOffered,
    Transient(anyhow::Error),
}

impl std::fmt::Display for GrantCallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Rejected => f.write_str("the runtime credential was rejected"),
            Self::KeyConflict => f.write_str("another grant key is enrolled for this runtime generation"),
            Self::KeyRequired => f.write_str("the server has no grant key enrolled for this runtime"),
            Self::RouteStale => f.write_str("the route changed since it was checked"),
            Self::NotOffered => f.write_str("the server does not offer this call"),
            Self::Transient(error) => write!(f, "{error:#}"),
        }
    }
}

/// The two calls the runtime makes; a trait so tests can stand in for the
/// server.
pub trait GrantApi {
    fn enroll(&self, grant_public_key_b64: &str) -> Result<Enrolled, GrantCallError>;
    fn fetch(&self, key_thumbprint: &str) -> Result<Fetched, GrantCallError>;
    /// Report a route check (PRO-18): codes and model ids only. A server
    /// without the route sends nothing to check.
    fn report_route_check(&self, _report: &Value) -> Result<(), GrantCallError> {
        Ok(())
    }
    /// Report a grant an agent's provider refused (#667): ids, version and
    /// epoch only.
    fn report_rejected(&self, _report: &Value) -> Result<(), GrantCallError> {
        Ok(())
    }
}

/// The API over HTTP, authenticated with the bootstrap session's current
/// runtime credential, read afresh for every call.
pub struct HttpGrantApi {
    origin: String,
    agent: ureq::Agent,
    cloud: Arc<crate::cloud_bootstrap::Bootstrapped>,
}

impl HttpGrantApi {
    pub fn new(origin: &str, cloud: Arc<crate::cloud_bootstrap::Bootstrapped>) -> Self {
        let agent = crate::data_privacy::http_agent()
            .timeout(REQUEST_TIMEOUT)
            .redirects(0)
            .user_agent(&format!("terminalx-serve/{}", crate::cloud_bootstrap::VERSION))
            .build();
        Self { origin: origin.to_string(), agent, cloud }
    }

    pub(crate) fn post<T: serde::de::DeserializeOwned>(&self, path: &str, body: Value) -> Result<T, GrantCallError> {
        #[derive(Deserialize)]
        struct ErrorBody {
            error: String,
        }
        let credential = self.cloud.runtime_credential();
        let bearer = Zeroizing::new(format!("Bearer {}", credential.as_str()));
        let request = self
            .agent
            .post(&format!("{}{path}", self.origin))
            .set("authorization", &bearer)
            .set("content-type", "application/json")
            .set(crate::cloud_bootstrap::VERSION_HEADER, crate::cloud_bootstrap::VERSION)
            // A server from before routes ignores it.
            .set(CAPABILITIES_HEADER, ROUTES_CAPABILITY);
        match request.send_json(body) {
            Ok(response) => response.into_json::<T>().map_err(|error| GrantCallError::Transient(anyhow!("{path}: unreadable response: {error}"))),
            Err(ureq::Error::Status(401, _)) => Err(GrantCallError::Rejected),
            Err(ureq::Error::Status(404, _)) => Err(GrantCallError::NotOffered),
            Err(ureq::Error::Status(409, response)) => match response.into_json::<ErrorBody>().map(|body| body.error) {
                Ok(code) if code == KEY_CONFLICT => Err(GrantCallError::KeyConflict),
                Ok(code) if code == KEY_REQUIRED => Err(GrantCallError::KeyRequired),
                Ok(code) if code == ROUTE_STALE => Err(GrantCallError::RouteStale),
                _ => Err(GrantCallError::Transient(anyhow!("{path}: HTTP 409"))),
            },
            Err(ureq::Error::Status(status, _)) => Err(GrantCallError::Transient(anyhow!("{path}: HTTP {status}"))),
            Err(ureq::Error::Transport(error)) => Err(GrantCallError::Transient(anyhow!("{path}: {error}"))),
        }
    }
}

impl GrantApi for HttpGrantApi {
    fn enroll(&self, grant_public_key_b64: &str) -> Result<Enrolled, GrantCallError> {
        self.post(ENROLL_PATH, json!({ "v": 1, "grantPublicKeyB64": grant_public_key_b64 }))
    }

    fn fetch(&self, key_thumbprint: &str) -> Result<Fetched, GrantCallError> {
        self.post(FETCH_PATH, json!({ "v": 1, "keyThumbprint": key_thumbprint }))
    }

    fn report_route_check(&self, report: &Value) -> Result<(), GrantCallError> {
        self.post::<Value>(ROUTE_CHECK_PATH, report.clone()).map(|_| ())
    }

    fn report_rejected(&self, report: &Value) -> Result<(), GrantCallError> {
        self.post::<Value>(REJECTED_PATH, report.clone()).map(|_| ())
    }
}

// ---------------------------------------------------------------- the crypto

/// base64url-nopad SHA-256 of the raw public key, as the server derives it.
pub fn thumbprint(public: &[u8; 32]) -> String {
    general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(public))
}

/// The additional data every AEAD operation is bound to.
pub fn aad(header: &GrantHeader) -> String {
    [
        AAD_LABEL,
        &header.workspace_id,
        &header.provider,
        &header.credential_id,
        &header.key_thumbprint,
        &header.epoch.to_string(),
        &header.runtime_generation.to_string(),
        &header.grant_id,
        &header.issued_at.to_string(),
        &header.expires_at.to_string(),
    ]
    .join("\n")
}

fn derive_kek(shared: &[u8; 32], ephemeral_public: &[u8; 32], recipient_public: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(ephemeral_public);
    salt[32..].copy_from_slice(recipient_public);
    let mut kek = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(&salt), shared).expand(KEK_INFO, &mut kek[..]).expect("32 bytes is a valid HKDF-SHA256 length");
    kek
}

fn decode(value: &str, what: &str) -> Result<Vec<u8>> {
    general_purpose::URL_SAFE_NO_PAD.decode(value).map_err(|_| anyhow!("the grant's {what} is not base64url"))
}

fn decode_fixed<const N: usize>(value: &str, what: &str) -> Result<[u8; N]> {
    <[u8; N]>::try_from(decode(value, what)?.as_slice()).map_err(|_| anyhow!("the grant's {what} is not {N} bytes"))
}

/// Open a sealed grant with the recipient's static secret.
pub fn open(secret: &StaticSecret, sealed: &SealedGrant) -> Result<Zeroizing<Vec<u8>>> {
    if sealed.v != 1 || sealed.alg != ALG {
        bail!("unsupported grant format");
    }
    let header = &sealed.header;
    // A newline inside a field would let two headers share one AAD.
    if [&header.workspace_id, &header.provider, &header.credential_id, &header.key_thumbprint, &header.grant_id].iter().any(|field| field.contains('\n')) {
        bail!("the grant header has a newline in a field");
    }
    let ephemeral: [u8; 32] = decode_fixed(&sealed.ephemeral_public_key, "ephemeral public key")?;
    let wrap_iv: [u8; 12] = decode_fixed(&sealed.wrap_iv, "wrap iv")?;
    let wrapped: [u8; 48] = decode_fixed(&sealed.wrapped_key, "wrapped key")?;
    let iv: [u8; 12] = decode_fixed(&sealed.iv, "iv")?;
    let tag: [u8; 16] = decode_fixed(&sealed.tag, "tag")?;
    let mut body = decode(&sealed.ciphertext, "ciphertext")?;
    body.extend_from_slice(&tag);

    let recipient = PublicKey::from(secret).to_bytes();
    let shared = secret.diffie_hellman(&PublicKey::from(ephemeral));
    if !shared.was_contributory() {
        bail!("the grant's ephemeral key is a low-order point");
    }
    let kek = derive_kek(shared.as_bytes(), &ephemeral, &recipient);
    let aad = aad(header);
    let unwrap = Aes256Gcm::new_from_slice(&kek[..]).map_err(|_| anyhow!("bad key-encryption key"))?;
    let content_key = Zeroizing::new(
        unwrap.decrypt(Nonce::from_slice(&wrap_iv), Payload { msg: &wrapped, aad: aad.as_bytes() }).map_err(|_| anyhow!("the grant's content key does not unwrap"))?,
    );
    let cipher = Aes256Gcm::new_from_slice(&content_key).map_err(|_| anyhow!("the grant's content key is not 32 bytes"))?;
    let plaintext = cipher.decrypt(Nonce::from_slice(&iv), Payload { msg: &body, aad: aad.as_bytes() }).map_err(|_| anyhow!("the grant does not decrypt"))?;
    Ok(Zeroizing::new(plaintext))
}

fn random_bytes_32() -> Zeroizing<[u8; 32]> {
    use rand_core::RngCore as _;
    let w0 = OsRng.next_u64().to_le_bytes();
    let w1 = OsRng.next_u64().to_le_bytes();
    let w2 = OsRng.next_u64().to_le_bytes();
    let w3 = OsRng.next_u64().to_le_bytes();
    Zeroizing::new([
        w0[0], w0[1], w0[2], w0[3], w0[4], w0[5], w0[6], w0[7],
        w1[0], w1[1], w1[2], w1[3], w1[4], w1[5], w1[6], w1[7],
        w2[0], w2[1], w2[2], w2[3], w2[4], w2[5], w2[6], w2[7],
        w3[0], w3[1], w3[2], w3[3], w3[4], w3[5], w3[6], w3[7],
    ])
}

fn random_nonce_12() -> [u8; 12] {
    use rand_core::RngCore as _;
    let w0 = OsRng.next_u32().to_le_bytes();
    let w1 = OsRng.next_u32().to_le_bytes();
    let w2 = OsRng.next_u32().to_le_bytes();
    [
        w0[0], w0[1], w0[2], w0[3],
        w1[0], w1[1], w1[2], w1[3],
        w2[0], w2[1], w2[2], w2[3],
    ]
}

/// Seal a grant payload for `recipient_public` using X25519-HKDF-SHA256 /
/// A256GCM-KW / A256GCM with the full [`GrantHeader`] bound as AAD.
pub fn seal(recipient_public: &[u8; 32], header: GrantHeader, plaintext: &[u8]) -> Result<SealedGrant> {
    if [&header.workspace_id, &header.provider, &header.credential_id, &header.key_thumbprint, &header.grant_id]
        .iter()
        .any(|field| field.contains('\n'))
    {
        bail!("the grant header has a newline in a field");
    }
    let ephemeral = random_bytes_32();
    let content_material = random_bytes_32();
    let wrap_iv = random_nonce_12();
    let iv = random_nonce_12();
    let ephemeral_dh = StaticSecret::from(*ephemeral);
    let shared = ephemeral_dh.diffie_hellman(&PublicKey::from(*recipient_public));
    if !shared.was_contributory() {
        bail!("the recipient public key is a low-order point");
    }
    Ok(seal_with(*ephemeral, *content_material, wrap_iv, iv, recipient_public, header, plaintext))
}

/// Seal deterministically: the server's half, for the shared vector, the
/// fake server in the tests, and [`seal`].
fn seal_with(ephemeral: [u8; 32], content_key: [u8; 32], wrap_iv: [u8; 12], iv: [u8; 12], recipient: &[u8; 32], header: GrantHeader, plaintext: &[u8]) -> SealedGrant {
    let secret = StaticSecret::from(ephemeral);
    let ephemeral_public = PublicKey::from(&secret).to_bytes();
    let shared = secret.diffie_hellman(&PublicKey::from(*recipient));
    let kek = derive_kek(shared.as_bytes(), &ephemeral_public, recipient);
    let aad = aad(&header);
    let wrapped = Aes256Gcm::new_from_slice(&kek[..]).unwrap().encrypt(Nonce::from_slice(&wrap_iv), Payload { msg: &content_key, aad: aad.as_bytes() }).unwrap();
    let mut body = Aes256Gcm::new_from_slice(&content_key).unwrap().encrypt(Nonce::from_slice(&iv), Payload { msg: plaintext, aad: aad.as_bytes() }).unwrap();
    let tag = body.split_off(body.len() - 16);
    let b64 = |bytes: &[u8]| general_purpose::URL_SAFE_NO_PAD.encode(bytes);
    SealedGrant {
        v: 1,
        alg: ALG.into(),
        header,
        ephemeral_public_key: b64(&ephemeral_public),
        wrap_iv: b64(&wrap_iv),
        wrapped_key: b64(&wrapped),
        iv: b64(&iv),
        ciphertext: b64(&body),
        tag: b64(&tag),
    }
}

// ---------------------------------------------------------------- the key

/// The runtime's grant key, separate from the relay host key.
pub struct GrantKey {
    secret: StaticSecret,
    public: [u8; 32],
}

impl GrantKey {
    fn generate() -> Self {
        Self::from_secret(StaticSecret::random_from_rng(OsRng))
    }

    fn from_secret(secret: StaticSecret) -> Self {
        let public = PublicKey::from(&secret).to_bytes();
        Self { secret, public }
    }

    /// Standard base64 of the raw public key, as the enroll call takes it.
    pub fn public_key_b64(&self) -> String {
        general_purpose::STANDARD.encode(self.public)
    }

    pub fn thumbprint(&self) -> String {
        thumbprint(&self.public)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyFile {
    v: u8,
    secret: String,
}

impl Drop for KeyFile {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

/// The key persisted under `root`, or a new one written there. Memory-only
/// when there is no tmpfs root.
fn load_or_create_key(root: Option<&Path>) -> GrantKey {
    let Some(root) = root else {
        log::warn!(
            "no tmpfs directory for the agent grant key (set {GRANT_DIR_ENV}); it is kept in memory only, so after a restart the server refuses the new key until it rotates the runtime generation, and agents run without cloud credentials meanwhile"
        );
        return GrantKey::generate();
    };
    let path = root.join(KEY_FILE);
    match fs::read(&path) {
        Ok(bytes) => {
            let bytes = Zeroizing::new(bytes);
            let secret = serde_json::from_slice::<KeyFile>(&bytes).ok().filter(|file| file.v == 1).and_then(|file| {
                let decoded = Zeroizing::new(general_purpose::URL_SAFE_NO_PAD.decode(&file.secret).ok()?);
                <[u8; 32]>::try_from(decoded.as_slice()).ok()
            });
            if let Some(mut secret) = secret {
                let key = GrantKey::from_secret(StaticSecret::from(secret));
                secret.zeroize();
                return key;
            }
            log::warn!("the agent grant key at {} is malformed; replacing it (the server may refuse the new key until the runtime generation rotates)", path.display());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => log::warn!("read the agent grant key at {}: {error}; generating a new one", path.display()),
    }
    let key = GrantKey::generate();
    let file = KeyFile { v: 1, secret: general_purpose::URL_SAFE_NO_PAD.encode(key.secret.as_bytes()) };
    match serde_json::to_vec(&file).map_err(anyhow::Error::from).and_then(|bytes| write_private(&path, &Zeroizing::new(bytes))) {
        Ok(()) => {}
        Err(error) => log::warn!("persist the agent grant key: {error:#}; a restart will need a new runtime generation"),
    }
    key
}

// ------------------------------------------------------------ tmpfs directory

/// The base directories the key and the Codex auth file may live under, in
/// order of preference: the override, `/dev/shm/terminalx-<uid>`,
/// `$XDG_RUNTIME_DIR/terminalx`. Each workspace gets its own directory
/// inside ([`workspace_dir`]).
fn candidate_roots(override_dir: Option<&str>, shm: &Path, xdg_runtime: Option<&str>, uid: u32) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(dir) = override_dir.map(str::trim).filter(|dir| !dir.is_empty()) {
        out.push(PathBuf::from(dir));
    }
    if shm.is_dir() {
        out.push(shm.join(format!("terminalx-{uid}")));
    }
    if let Some(dir) = xdg_runtime.map(str::trim).filter(|dir| !dir.is_empty()) {
        out.push(Path::new(dir).join("terminalx"));
    }
    out
}

/// One runtime's directory under a base: two runtimes under one account
/// never share a key or an auth file, and a restart of the same workspace
/// finds its own key again.
fn workspace_dir(base: &Path, workspace_id: &str) -> PathBuf {
    let digest = general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(workspace_id.as_bytes()));
    base.join(format!("ws-{}", &digest[..22]))
}

/// Create `dir` 0700 from the start and make sure it is a real directory this
/// user owns: `/dev/shm` is shared, and another user could have made the name
/// first.
pub(crate) fn prepare_private_dir(dir: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).with_context(|| format!("create {}", dir.display()))?;
    let meta = fs::symlink_metadata(dir).with_context(|| format!("inspect {}", dir.display()))?;
    if !meta.is_dir() {
        bail!("{} is not a directory", dir.display());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        // SAFETY: geteuid has no preconditions.
        if meta.uid() != unsafe { libc::geteuid() } {
            bail!("{} belongs to another user", dir.display());
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).with_context(|| format!("restrict {}", dir.display()))?;
    }
    Ok(())
}

/// The first base that can be made private, and this workspace's directory
/// inside it.
fn select_root(candidates: Vec<PathBuf>, workspace_id: &str) -> Option<PathBuf> {
    for base in candidates {
        let dir = workspace_dir(&base, workspace_id);
        match prepare_private_dir(&base).and_then(|()| prepare_private_dir(&dir)) {
            Ok(()) => return Some(dir),
            Err(error) => log::warn!("agent grant directory: {error:#}"),
        }
    }
    None
}

pub(crate) fn tmpfs_root(workspace_id: &str) -> Option<PathBuf> {
    #[cfg(unix)]
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    #[cfg(not(unix))]
    let uid = 0;
    let override_dir = std::env::var(GRANT_DIR_ENV).ok();
    let xdg = std::env::var("XDG_RUNTIME_DIR").ok();
    select_root(candidate_roots(override_dir.as_deref(), Path::new("/dev/shm"), xdg.as_deref(), uid), workspace_id)
}

/// Write `bytes` to `path` as 0600: a new temp file with a random name,
/// created exclusively and never through a symlink, then renamed over `path`.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use rand_core::RngCore as _;
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{name}.{}.tmp", general_purpose::URL_SAFE_NO_PAD.encode(nonce)));
    let written = (|| -> Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = options.open(&tmp).with_context(|| format!("create {}", tmp.display()))?;
        file.write_all(bytes)?;
        fs::rename(&tmp, path).with_context(|| format!("rename into {}", path.display()))
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

pub(crate) fn remove_if_present(path: &Path) {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => log::warn!("remove {}: {error}", path.display()),
    }
}


// ------------------------------------------------------------ the plaintext

/// What a grant opens to. Never a refresh token.
enum Material {
    ClaudeApiKey(Zeroizing<String>),
    ClaudeOauth { access_token: Zeroizing<String>, expires_at: Option<u64> },
    CodexApiKey(Zeroizing<String>),
    CodexChatgpt { access_token: Zeroizing<String>, id_token: Zeroizing<String>, account_id: Option<String>, expires_at: Option<u64> },
    CursorApiKey(Zeroizing<String>),
    AntigravityApiKey(Zeroizing<String>),
    /// Claude Code through the organization's Amazon Bedrock (PRO-200).
    ClaudeBedrock(Bedrock),
    Route(Route),
}

/// The organization's Amazon Bedrock login for Claude Code (PRO-200),
/// as granted: tested by the account service with one call before it was
/// stored. Holds a secret: never logged.
struct Bedrock {
    region: String,
    model: String,
    auth: BedrockAuth,
}

enum BedrockAuth {
    Keys { access_key_id: String, secret_access_key: Zeroizing<String> },
    ApiKey(Zeroizing<String>),
}

/// The templates this runtime applies (terminalx-saas
/// `agentRouteTemplates.ts`), each by id and version: a template's meaning
/// never changes under a version, so one this runtime does not list is not
/// applied at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteKind {
    /// `claude-gateway@1`: `ANTHROPIC_BASE_URL` with the stored credential as
    /// `ANTHROPIC_AUTH_TOKEN` (bearer) or `ANTHROPIC_API_KEY` (x-api-key).
    ClaudeGateway,
    /// `claude-key-helper@1`: Claude Code's `apiKeyHelper`, user managed.
    ClaudeKeyHelper,
    /// `codex-provider@1`: a `model_providers` entry with `env_key`.
    CodexProvider,
    /// `codex-auth-command@1`: a `model_providers` entry with an `auth`
    /// command, user managed.
    CodexAuthCommand,
}

impl RouteKind {
    fn of(template_id: &str, version: u64) -> Option<Self> {
        match (template_id, version) {
            ("claude-gateway", 1) => Some(Self::ClaudeGateway),
            ("claude-key-helper", 1) => Some(Self::ClaudeKeyHelper),
            ("codex-provider", 1) => Some(Self::CodexProvider),
            ("codex-auth-command", 1) => Some(Self::CodexAuthCommand),
            _ => None,
        }
    }

    fn provider(self) -> Provider {
        match self {
            Self::ClaudeGateway | Self::ClaudeKeyHelper => Provider::Claude,
            Self::CodexProvider | Self::CodexAuthCommand => Provider::Codex,
        }
    }

    /// The member manages the credential (a helper); the app stores none.
    fn user_managed(self) -> bool {
        matches!(self, Self::ClaudeKeyHelper | Self::CodexAuthCommand)
    }
}

/// A personal route (PRO-18), as granted. `kind` is None for a template
/// this runtime does not apply, or settings that do not fit it: such a
/// route still keeps the organization's login out, and injects nothing.
struct Route {
    id: String,
    /// `<id>@<version>`, for the status and the tab's notice.
    template: String,
    kind: Option<RouteKind>,
    base_url: Option<String>,
    /// `authScheme: x-api-key` (Claude Code's `ANTHROPIC_API_KEY`), else bearer.
    api_key_header: bool,
    model: Option<String>,
    helper_path: Option<String>,
    credential: Option<Zeroizing<String>>,
}

impl Route {
    /// The kind, when the settings fit it: what a custom endpoint needs is
    /// there, a helper route carries no credential, every value has the
    /// shape the server accepts.
    fn fitting(kind: Option<RouteKind>, route: &Route) -> Option<RouteKind> {
        let kind = kind?;
        let shapes = route.base_url.as_deref().is_none_or(crate::agent_route_check::valid_base_url)
            && route.model.as_deref().is_none_or(crate::agent_route_check::valid_model_id)
            && route.helper_path.as_deref().is_none_or(crate::agent_route_check::valid_helper_path);
        let fits = match kind {
            RouteKind::ClaudeGateway => route.base_url.is_some() && route.credential.is_some() && route.helper_path.is_none(),
            RouteKind::ClaudeKeyHelper => route.helper_path.is_some() && route.credential.is_none(),
            RouteKind::CodexProvider => route.base_url.is_some() && route.model.is_some() && route.credential.is_some() && route.helper_path.is_none(),
            RouteKind::CodexAuthCommand => route.base_url.is_some() && route.model.is_some() && route.helper_path.is_some() && route.credential.is_none(),
        };
        (shapes && fits).then_some(kind)
    }

    /// The helper as an absolute path: `./relative` is from the folder the
    /// agent starts in.
    fn helper_in(&self, cwd: &Path) -> Option<PathBuf> {
        let helper = self.helper_path.as_deref()?;
        Some(match helper.strip_prefix("./") {
            Some(relative) => cwd.join(relative),
            None => PathBuf::from(helper),
        })
    }
}

impl Material {
    fn mode(&self) -> &'static str {
        match self {
            Self::ClaudeApiKey(_) | Self::CodexApiKey(_) | Self::CursorApiKey(_) | Self::AntigravityApiKey(_) => "api-key",
            Self::ClaudeOauth { .. } => "oauth-access-token",
            Self::ClaudeBedrock(_) => "bedrock",
            Self::CodexChatgpt { .. } => "chatgpt-tokens",
            Self::Route(_) => "route",
        }
    }

    fn route(&self) -> Option<&Route> {
        match self {
            Self::Route(route) => Some(route),
            _ => None,
        }
    }

    /// When the credential inside stops working, if it says.
    fn expires_at(&self) -> Option<u64> {
        match self {
            Self::ClaudeOauth { expires_at, .. } | Self::CodexChatgpt { expires_at, .. } => *expires_at,
            _ => None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plaintext {
    v: u8,
    provider: String,
    mode: String,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
    #[serde(default)]
    expires_at: Option<u64>,
    version: u64,
    /// A personal route (`mode: route`).
    #[serde(default)]
    route: Option<RoutePlain>,
    /// A custom endpoint's stored credential, in a route.
    #[serde(default)]
    credential: Option<String>,
    /// Amazon Bedrock (`mode: bedrock`): `aws-keys` or `api-key`.
    #[serde(default)]
    auth: Option<String>,
    #[serde(default)]
    region: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    access_key_id: Option<String>,
    #[serde(default)]
    secret_access_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoutePlain {
    id: String,
    template_id: String,
    template_version: u64,
    #[serde(default)]
    settings: RouteSettingsPlain,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RouteSettingsPlain {
    #[serde(default)]
    base_url: Option<String>,
    #[serde(default)]
    auth_scheme: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    helper_path: Option<String>,
}

impl Drop for Plaintext {
    fn drop(&mut self) {
        for secret in [&mut self.api_key, &mut self.access_token, &mut self.id_token, &mut self.credential, &mut self.secret_access_key].into_iter().flatten() {
            secret.zeroize();
        }
    }
}

/// Parse an opened grant. `Ok(None)` for a mode or provider this runtime does
/// not know. A plaintext that names a refresh token at all is refused: the
/// server is the only refresher, and such a grant means something is wrong.
fn parse_plaintext(bytes: &[u8]) -> Result<Option<(Material, u64, String)>> {
    let keys: HashMap<String, serde::de::IgnoredAny> = serde_json::from_slice(bytes).map_err(|_| anyhow!("the grant plaintext is not a JSON object"))?;
    if keys.keys().any(|key| key.to_ascii_lowercase().contains("refresh")) {
        bail!("the grant plaintext carries a refresh token");
    }
    let mut plain: Plaintext = serde_json::from_slice(bytes).map_err(|_| anyhow!("the grant plaintext is malformed"))?;
    if plain.v != 1 {
        bail!("unsupported grant plaintext version {}", plain.v);
    }
    let take = |value: &mut Option<String>, what: &str| -> Result<Zeroizing<String>> {
        match value.take() {
            Some(value) if !value.is_empty() => Ok(Zeroizing::new(value)),
            _ => Err(anyhow!("the grant plaintext lacks {what}")),
        }
    };
    let material = match (Provider::parse(&plain.provider), plain.mode.as_str()) {
        (Some(Provider::Claude), "api-key") => Material::ClaudeApiKey(take(&mut plain.api_key, "apiKey")?),
        (Some(Provider::Claude), "oauth-access-token") => {
            Material::ClaudeOauth { access_token: take(&mut plain.access_token, "accessToken")?, expires_at: plain.expires_at }
        }
        (Some(Provider::Codex), "api-key") => Material::CodexApiKey(take(&mut plain.api_key, "apiKey")?),
        (Some(Provider::Codex), "chatgpt-tokens") => Material::CodexChatgpt {
            access_token: take(&mut plain.access_token, "accessToken")?,
            id_token: take(&mut plain.id_token, "idToken")?,
            account_id: plain.account_id.take(),
            expires_at: plain.expires_at,
        },
        (Some(Provider::Cursor), "api-key") => Material::CursorApiKey(take(&mut plain.api_key, "apiKey")?),
        (Some(Provider::Antigravity), "api-key") => Material::AntigravityApiKey(take(&mut plain.api_key, "apiKey")?),
        (Some(Provider::Claude), "bedrock") => {
            if plain.region.as_deref().is_some_and(china_region) {
                bail!("Amazon Bedrock in the AWS China regions is not supported: choose a region outside China in Settings → Organizations → Agent logins");
            }
            let region = plain.region.take().filter(|region| valid_bedrock_region(region));
            let model = plain.model.take().filter(|model| valid_bedrock_model(model));
            let (Some(region), Some(model)) = (region, model) else { bail!("the Bedrock grant lacks a valid region or model") };
            let auth = match plain.auth.as_deref() {
                Some("aws-keys") => BedrockAuth::Keys {
                    access_key_id: take(&mut plain.access_key_id, "accessKeyId")?.to_string(),
                    secret_access_key: take(&mut plain.secret_access_key, "secretAccessKey")?,
                },
                Some("api-key") => BedrockAuth::ApiKey(take(&mut plain.api_key, "apiKey")?),
                _ => bail!("the Bedrock grant names no way to sign in"),
            };
            Material::ClaudeBedrock(Bedrock { region, model, auth })
        }
        (Some(provider), "route") => {
            let Some(route) = plain.route.take() else { bail!("the route grant lacks its route") };
            let credential = plain.credential.take().filter(|credential| !credential.is_empty()).map(Zeroizing::new);
            let settings = route.settings;
            let mut parsed = Route {
                id: route.id,
                template: format!("{}@{}", route.template_id, route.template_version),
                kind: None,
                base_url: settings.base_url,
                api_key_header: settings.auth_scheme.as_deref() == Some("x-api-key"),
                model: settings.model,
                helper_path: settings.helper_path,
                credential,
            };
            let known = RouteKind::of(&route.template_id, route.template_version).filter(|kind| kind.provider() == provider);
            parsed.kind = Route::fitting(known, &parsed);
            if parsed.kind.is_none() {
                log::warn!("not applying {} route template {}: this runtime does not apply it, or its settings do not fit it", provider.as_str(), parsed.template);
            }
            Material::Route(parsed)
        }
        _ => {
            log::warn!("ignoring an agent grant with provider {:?} and mode {:?}", plain.provider, plain.mode);
            return Ok(None);
        }
    };
    Ok(Some((material, plain.version, std::mem::take(&mut plain.provider))))
}

#[derive(Serialize)]
struct CodexAuthFile<'a> {
    auth_mode: &'a str,
    #[serde(rename = "OPENAI_API_KEY")]
    openai_api_key: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<CodexTokens<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_refresh: Option<String>,
}

#[derive(Serialize)]
struct CodexTokens<'a> {
    id_token: &'a str,
    access_token: &'a str,
    refresh_token: &'a str,
    account_id: Option<&'a str>,
}

/// Serialize Codex's `auth.json` for a ChatGPT OAuth session using Codex's exact
/// `TokenData` schema (`refresh_token: ""` — never a real refresh token).
pub(crate) fn serialize_codex_chatgpt_auth_json(
    access_token: &str,
    id_token: &str,
    account_id: Option<&str>,
) -> Option<Zeroizing<Vec<u8>>> {
    let file = CodexAuthFile {
        auth_mode: "chatgpt",
        openai_api_key: None,
        tokens: Some(CodexTokens {
            id_token,
            access_token,
            refresh_token: "",
            account_id,
        }),
        last_refresh: Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
    };
    serde_json::to_vec_pretty(&file).ok().map(Zeroizing::new)
}

/// The Codex `auth.json` for a grant, or `None` for a grant Codex does not
/// read from a file.
fn codex_auth_json(material: &Material) -> Option<Zeroizing<Vec<u8>>> {
    match material {
        Material::CodexApiKey(key) => {
            let file = CodexAuthFile { auth_mode: "apikey", openai_api_key: Some(key.as_str()), tokens: None, last_refresh: None };
            serde_json::to_vec_pretty(&file).ok().map(Zeroizing::new)
        }
        Material::CodexChatgpt { access_token, id_token, account_id, .. } => {
            serialize_codex_chatgpt_auth_json(access_token.as_str(), id_token.as_str(), account_id.as_deref())
        }
        _ => None,
    }
}

// ------------------------------------------------------------- the store

#[derive(Debug, Clone, PartialEq, Eq)]
struct Enrollment {
    thumbprint: String,
    runtime_generation: u64,
}

/// A grant the runtime accepted and injects into new sessions.
struct ActiveGrant {
    credential_id: String,
    grant_id: String,
    epoch: u64,
    version: u64,
    /// The server's clock, for the status snapshot only.
    expires_at: u64,
    /// When it stops being injected, on this machine's monotonic clock: the
    /// grant's own lifetime from when it arrived, less [`SKEW_ALLOWANCE`].
    usable_until: Instant,
    material: Material,
    /// The Codex `auth.json` written for it, if any.
    codex_file: Option<PathBuf>,
}

impl ActiveGrant {
    fn identity(&self) -> (String, u64, u64) {
        (self.credential_id.clone(), self.version, self.epoch)
    }

    fn usable(&self, now: Instant) -> bool {
        now < self.usable_until
    }
}

#[derive(Default)]
struct State {
    enrollment: Option<Enrollment>,
    active: HashMap<Provider, ActiveGrant>,
    credentials: HashMap<Provider, CredentialEntry>,
    /// The highest epoch accepted per credential id: a lower one is a rollback.
    highest_epoch: HashMap<String, u64>,
    /// Running sessions and the credential each was launched with.
    launches: HashMap<String, Launched>,
    /// Grants an agent's provider refused, by provider (#667).
    refused: HashMap<Provider, Refusal>,
    /// The newest check of each personal route, by route id (PRO-18).
    route_checks: HashMap<String, RouteCheck>,
    /// Agents whose organization route (PRO-310) went with nothing in its
    /// place, until a grant for them arrives.
    organization_route_gone: std::collections::HashSet<Provider>,
    last_sync: Option<u64>,
    last_error: Option<String>,
}

/// The grant a session started with.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Launched {
    provider: Provider,
    identity: (String, u64, u64),
    grant_id: String,
    /// A route (the creator's own or the organization's), not the organization's login.
    route: bool,
}

/// A grant an agent's provider refused (#667), until the server has been
/// told and has its say.
struct Refusal {
    identity: (String, u64, u64),
    grant_id: String,
    reported: bool,
    reporting: bool,
}

/// What the sync loop is asked for, and how far it has got: woken early for
/// a refused grant, and waited on by a launch that wants a fresh answer.
#[derive(Default)]
struct SyncSignal {
    wanted: bool,
    running: bool,
    done: u64,
}

/// A route version's newest check from this workspace; `checked` is None
/// while one is running.
struct RouteCheck {
    version: u64,
    at: Instant,
    checked: Option<crate::agent_route_check::Checked>,
    /// The server has it, or said the route has moved on. Until then it is
    /// sent again on later turns of the sync loop.
    reported: bool,
    /// A report of it is on its way.
    reporting: bool,
}

/// The runtime's grants, for one workspace.
pub struct GrantStore {
    workspace_id: String,
    key: GrantKey,
    root: Option<PathBuf>,
    state: Mutex<State>,
    /// Set once the first sync has finished, either way; a Codex launch
    /// waits a moment for it ([`launch_grant`]).
    first_sync: Mutex<bool>,
    first_sync_done: Condvar,
    signal: Mutex<SyncSignal>,
    signalled: Condvar,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_millis() as u64).unwrap_or(0)
}

/// What one fetch left behind.
struct Applied {
    wait: Duration,
    offered: usize,
    accepted: usize,
}

impl GrantStore {
    /// The store for a bootstrapped workspace: its tmpfs directory, and the
    /// key persisted there (or a new one).
    pub fn open(workspace_id: String) -> Self {
        let root = tmpfs_root(&workspace_id);
        match &root {
            Some(root) => log::info!("agent grants keep their key and Codex auth file in {}", root.display()),
            None => log::warn!("no tmpfs directory for agent grants: Codex file credentials are skipped"),
        }
        let key = load_or_create_key(root.as_deref());
        Self::new(workspace_id, key, root)
    }

    fn new(workspace_id: String, key: GrantKey, root: Option<PathBuf>) -> Self {
        Self {
            workspace_id,
            key,
            root,
            state: Mutex::new(State::default()),
            first_sync: Mutex::new(false),
            first_sync_done: Condvar::new(),
            signal: Mutex::new(SyncSignal::default()),
            signalled: Condvar::new(),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn codex_auth_path(&self) -> Option<PathBuf> {
        self.root.as_ref().map(|root| root.join(AGENT_HOMES).join(Provider::Codex.as_str()).join(CODEX_AUTH_FILE))
    }

    fn mark_first_sync(&self) {
        let mut done = self.first_sync.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !*done {
            *done = true;
            self.first_sync_done.notify_all();
        }
    }

    /// Wait up to `timeout` for the first sync to finish. True once it has.
    pub fn wait_first_sync(&self, timeout: Duration) -> bool {
        let done = self.first_sync.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (done, _) = self.first_sync_done.wait_timeout_while(done, timeout, |done| !*done).unwrap_or_else(|poisoned| poisoned.into_inner());
        *done
    }

    /// Stop injecting everything, remove the Codex file and forget the
    /// enrollment: the runtime was fenced, or its key is not the one the
    /// server holds.
    pub fn drop_all(&self, reason: &str) {
        let mut state = self.state();
        if !state.active.is_empty() {
            log::warn!("{reason}: cloud agent credentials are no longer injected into new sessions");
        }
        state.active.clear();
        state.enrollment = None;
        if let Some(path) = self.codex_auth_path() {
            remove_if_present(&path);
        }
        drop(state);
        self.mark_first_sync();
    }

    fn ensure_enrolled(&self, api: &dyn GrantApi) -> Result<Enrollment, GrantCallError> {
        if let Some(enrollment) = self.state().enrollment.clone() {
            return Ok(enrollment);
        }
        let enrolled = api.enroll(&self.key.public_key_b64())?;
        let thumbprint = self.key.thumbprint();
        if enrolled.v != 1 || enrolled.key_thumbprint != thumbprint {
            return Err(GrantCallError::Transient(anyhow!("the server enrolled a different grant key")));
        }
        let enrollment = Enrollment { thumbprint, runtime_generation: enrolled.runtime_generation };
        log::info!("agent grant key {} enrolled for runtime generation {}", enrollment.thumbprint, enrollment.runtime_generation);
        self.state().enrollment = Some(enrollment.clone());
        Ok(enrollment)
    }

    /// Enroll if needed, fetch, and apply. `received` is the local monotonic
    /// time the answer is judged against; `wall` is only a fallback for
    /// scheduling when the server sent no grant. Returns how long to wait
    /// before the next fetch. Refusing every grant offered is an error, so the
    /// caller backs off.
    pub fn sync(&self, api: &dyn GrantApi, received: Instant, wall: u64) -> Result<Duration, GrantCallError> {
        let outcome = self.sync_inner(api, received, wall);
        match &outcome {
            Err(GrantCallError::Rejected) => self.drop_all("the grant API rejected the runtime credential"),
            Err(GrantCallError::KeyConflict) => self.drop_all("the server holds another grant key for this runtime generation"),
            _ => {}
        }
        let outcome = match outcome {
            Ok(applied) if applied.offered > 0 && applied.accepted == 0 => {
                Err(GrantCallError::Transient(anyhow!("every one of the {} agent grants offered was refused", applied.offered)))
            }
            Ok(applied) => Ok(applied.wait),
            Err(error) => Err(error),
        };
        {
            let mut state = self.state();
            match &outcome {
                Ok(_) => {
                    state.last_sync = Some(wall);
                    state.last_error = None;
                }
                Err(error) => state.last_error = Some(error.to_string()),
            }
        }
        self.mark_first_sync();
        outcome
    }

    fn sync_inner(&self, api: &dyn GrantApi, received: Instant, wall: u64) -> Result<Applied, GrantCallError> {
        let mut enrollment = self.ensure_enrolled(api)?;
        let fetched = match api.fetch(&enrollment.thumbprint) {
            // The generation rotated, or the server lost the key: enroll
            // again, once.
            Err(GrantCallError::KeyRequired) => {
                log::info!("the server asked for the agent grant key again; re-enrolling");
                self.state().enrollment = None;
                enrollment = self.ensure_enrolled(api)?;
                api.fetch(&enrollment.thumbprint)?
            }
            other => other?,
        };
        self.apply(fetched, &enrollment, received, wall).map_err(GrantCallError::Transient)
    }

    fn accept(
        &self,
        sealed: &SealedGrant,
        credentials: &HashMap<Provider, CredentialEntry>,
        enrollment: &Enrollment,
        highest: &HashMap<String, u64>,
        received: Instant,
    ) -> Result<Option<(Provider, ActiveGrant)>> {
        let header = &sealed.header;
        if header.workspace_id != self.workspace_id {
            bail!("the grant is for another workspace");
        }
        if header.runtime_generation != enrollment.runtime_generation {
            bail!("the grant is for runtime generation {}, not {}", header.runtime_generation, enrollment.runtime_generation);
        }
        if header.key_thumbprint != enrollment.thumbprint {
            bail!("the grant is sealed to another key");
        }
        if header.issued_at > header.expires_at {
            bail!("the grant was issued after it expires");
        }
        if highest.get(&header.credential_id).is_some_and(|seen| header.epoch < *seen) {
            bail!("the grant's epoch {} is lower than one already accepted", header.epoch);
        }
        let Some(provider) = Provider::parse(&header.provider) else {
            log::warn!("ignoring an agent grant for unknown provider {:?}", header.provider);
            return Ok(None);
        };
        let entry = credentials.get(&provider).filter(|entry| entry.credential_id == header.credential_id);
        match entry {
            Some(entry) if entry.state == CONNECTED => {
                if header.epoch < entry.epoch {
                    bail!("the grant's epoch {} is older than the credential's {}", header.epoch, entry.epoch);
                }
            }
            _ => bail!("the grant's credential is not connected"),
        }
        let plaintext = open(&self.key.secret, sealed)?;
        let Some((material, version, plain_provider)) = parse_plaintext(&plaintext)? else { return Ok(None) };
        if plain_provider != header.provider {
            bail!("the grant's plaintext is for another provider");
        }
        // Freshness is the grant's own lifetime from when it arrived, in the
        // server's terms, so a VM clock that is off cannot refuse (or extend)
        // it. A credential that says it ends sooner ends the grant sooner.
        let mut lifetime_ms = header.expires_at - header.issued_at;
        if let Some(material_expires) = material.expires_at() {
            lifetime_ms = lifetime_ms.min(material_expires.saturating_sub(header.issued_at));
        }
        let lifetime = Duration::from_millis(lifetime_ms).min(MAX_GRANT_LIFETIME);
        if lifetime <= SKEW_ALLOWANCE {
            bail!("the grant expires on arrival");
        }
        Ok(Some((
            provider,
            ActiveGrant {
                credential_id: header.credential_id.clone(),
                grant_id: header.grant_id.clone(),
                epoch: header.epoch,
                version,
                expires_at: header.expires_at,
                usable_until: received + (lifetime - SKEW_ALLOWANCE),
                material,
                codex_file: None,
            },
        )))
    }

    fn apply(&self, fetched: Fetched, enrollment: &Enrollment, received: Instant, wall: u64) -> Result<Applied> {
        if fetched.v != 1 {
            bail!("unsupported agent grants version {}", fetched.v);
        }
        if fetched.workspace_id != self.workspace_id {
            bail!("the server answered for another workspace");
        }
        if fetched.key_thumbprint != enrollment.thumbprint {
            bail!("the server answered for another grant key");
        }
        if fetched.runtime_generation != enrollment.runtime_generation {
            // Enroll again on the next sync.
            self.state().enrollment = None;
            bail!("the runtime generation moved from {} to {}", enrollment.runtime_generation, fetched.runtime_generation);
        }
        if fetched.grants.len() > MAX_GRANTS || fetched.credentials.len() > MAX_GRANTS {
            bail!("the server listed too many grants or credentials");
        }
        let mut credentials: HashMap<Provider, CredentialEntry> = HashMap::new();
        for (index, raw) in fetched.credentials.into_iter().enumerate() {
            let Ok(entry) = serde_json::from_value::<CredentialEntry>(raw) else {
                log::warn!("skipping malformed cloud agent credential #{index}");
                continue;
            };
            let Some(provider) = Provider::parse(&entry.provider) else {
                log::warn!("ignoring a cloud agent credential for unknown provider {:?}", entry.provider);
                continue;
            };
            // One credential per provider; a connected one wins over a stale row.
            let keep = credentials.get(&provider).is_none_or(|current| current.state != CONNECTED && entry.state == CONNECTED);
            if keep {
                credentials.insert(provider, entry);
            }
        }
        let offered = fetched.grants.len();
        let mut sealed_grants = Vec::with_capacity(offered);
        for (index, raw) in fetched.grants.into_iter().enumerate() {
            match serde_json::from_value::<SealedGrant>(raw) {
                Ok(sealed) => sealed_grants.push(sealed),
                // The value may hold key material; only its position is logged.
                Err(_) => log::warn!("skipping malformed agent grant #{index}"),
            }
        }

        let mut state = self.state();
        let mut next: HashMap<Provider, ActiveGrant> = HashMap::new();
        let mut accepted = 0;
        for sealed in &sealed_grants {
            match self.accept(sealed, &credentials, enrollment, &state.highest_epoch, received) {
                Ok(Some((provider, grant))) => {
                    accepted += 1;
                    let better = next.get(&provider).is_none_or(|current| (grant.epoch, grant.usable_until) > (current.epoch, current.usable_until));
                    if better {
                        next.insert(provider, grant);
                    }
                }
                Ok(None) => accepted += 1,
                Err(error) => log::warn!("refused agent grant {} for {}: {error:#}", sealed.header.grant_id, sealed.header.provider),
            }
        }

        for (provider, entry) in &credentials {
            let before = state.credentials.get(provider).map(|old| (old.state.as_str(), old.version, old.epoch));
            if before != Some((entry.state.as_str(), entry.version, entry.epoch)) {
                log::info!("cloud {} credential is {} (version {}, epoch {})", provider.as_str(), entry.state, entry.version, entry.epoch);
            }
        }
        for (provider, old) in &state.active {
            match next.get(provider) {
                None => log::info!("cloud {} credential no longer injected into new sessions; running sessions keep what they started with", provider.as_str()),
                Some(new) if new.identity() != old.identity() => {
                    let running = state.launches.values().filter(|launched| launched.provider == *provider && launched.identity != new.identity()).count();
                    log::info!(
                        "cloud {} credential rotated to version {} (epoch {}); new sessions use it, {running} running session(s) need a restart to pick it up",
                        provider.as_str(),
                        new.version,
                        new.epoch
                    );
                }
                Some(_) => {}
            }
        }
        for (provider, grant) in &next {
            if !state.active.contains_key(provider) {
                log::info!("cloud {} credential ({}) injected into new sessions (version {}, epoch {})", provider.as_str(), grant.material.mode(), grant.version, grant.epoch);
            }
            let seen = state.highest_epoch.entry(grant.credential_id.clone()).or_insert(0);
            *seen = (*seen).max(grant.epoch);
        }

        // A refused grant stands until a grant of another version or epoch
        // replaces it, or the server says the credential is not connected.
        // A server that took the report answers here, not in its 2xx: the
        // same grant, still connected, is a check that has not settled.
        state.refused.retain(|provider, refusal| {
            let connected = credentials.get(provider).is_some_and(|entry| entry.state == CONNECTED && entry.credential_id == refusal.identity.0);
            let replaced = next.get(provider).is_some_and(|grant| grant.identity() != refusal.identity);
            let keep = connected && !replaced;
            if !keep {
                log::info!("cloud {} credential: the grant its provider refused is no longer current", provider.as_str());
            }
            keep
        });

        self.materialize(&mut next);
        state.organization_route_gone.retain(|provider| !next.contains_key(provider));
        state.active = next;
        state.credentials = credentials;

        // `refreshAfter` is on the server's clock: measure it from the
        // server's "now" (the latest issuedAt), not from this VM's clock.
        let server_now = sealed_grants.iter().map(|sealed| sealed.header.issued_at).filter(|issued| *issued > 0).max();
        let mut wait = match server_now {
            Some(server_now) => Duration::from_millis(fetched.refresh_after.saturating_sub(server_now)),
            None => match fetched.refresh_after.saturating_sub(wall) {
                0 => FALLBACK_REFRESH,
                ms => Duration::from_millis(ms),
            },
        };
        for grant in state.active.values() {
            wait = wait.min(grant.usable_until.saturating_duration_since(received).saturating_sub(EXPIRY_MARGIN));
        }
        Ok(Applied { wait: wait.clamp(MIN_REFRESH, MAX_REFRESH), offered, accepted })
    }

    /// Write the Codex auth file for a Codex grant, or remove it when there is
    /// none. Only under the tmpfs root.
    fn materialize(&self, active: &mut HashMap<Provider, ActiveGrant>) {
        let Some(path) = self.codex_auth_path() else { return };
        let Some(grant) = active.get_mut(&Provider::Codex) else {
            remove_if_present(&path);
            return;
        };
        let Some(bytes) = codex_auth_json(&grant.material) else {
            remove_if_present(&path);
            return;
        };
        let written = path.parent().context("the Codex auth path has no parent").and_then(prepare_private_dir).and_then(|()| write_private(&path, &bytes));
        match written {
            Ok(()) => grant.codex_file = Some(path),
            Err(error) => {
                log::warn!("write the Codex auth file: {error:#}");
                remove_if_present(&path);
            }
        }
    }

    pub(crate) fn workspace_id(&self) -> &str {
        &self.workspace_id
    }

    /// The private tmpfs directory of this workspace, if there is one.
    pub(crate) fn private_root(&self) -> Option<&Path> {
        self.root.as_deref()
    }

    /// The enrolled key's thumbprint and runtime generation, enrolling first
    /// if needed; `fresh` forgets the enrollment and enrolls again (after a
    /// `cloud_agent_grant_key_required`). Shared with `cloud_config`.
    pub(crate) fn enrollment(&self, api: &dyn GrantApi, fresh: bool) -> Result<(String, u64), GrantCallError> {
        if fresh {
            self.state().enrollment = None;
        }
        self.ensure_enrolled(api).map(|enrollment| (enrollment.thumbprint, enrollment.runtime_generation))
    }

    /// Open something sealed to this runtime's grant key.
    pub(crate) fn open_sealed(&self, sealed: &SealedGrant) -> Result<Zeroizing<Vec<u8>>> {
        open(&self.key.secret, sealed)
    }

    /// Drop grants that have expired, e.g. while the server was unreachable.
    pub fn prune(&self, now: Instant) {
        let mut state = self.state();
        let expired: Vec<Provider> = state.active.iter().filter(|(_, grant)| !grant.usable(now)).map(|(provider, _)| *provider).collect();
        for provider in expired {
            if let Some(grant) = state.active.remove(&provider) {
                log::info!("cloud {} credential grant expired; not injected until the next fetch", provider.as_str());
                if let Some(path) = &grant.codex_file {
                    remove_if_present(path);
                }
            }
        }
    }

    /// The environment for a new agent process: `Some` sets, `None` unsets.
    /// Empty when there is no usable grant for `provider`.
    #[cfg(test)]
    pub fn agent_env(&self, provider: Provider, now: Instant) -> Vec<(String, Option<String>)> {
        let state = self.state();
        state.active.get(&provider).filter(|grant| grant.usable(now)).map(|grant| env_for(provider, grant)).unwrap_or_default()
    }

    /// [`Self::agent_env`], remembering which credential the session under
    /// `launch` started with.
    pub fn agent_env_for_launch(&self, provider: Provider, launch: &str, now: Instant) -> Vec<(String, Option<String>)> {
        let grant = self.launch_grant(provider, Path::new("/"), now);
        self.record_launch(launch, &grant);
        grant.env
    }

    /// Everything a new session of `provider` in `cwd` takes from the grants,
    /// read from one snapshot: its variables, its route's command-line
    /// additions and Codex's auth file always come from the same grant, so a
    /// sync landing during a launch cannot hand it half of each.
    pub fn launch_grant(&self, provider: Provider, cwd: &Path, now: Instant) -> LaunchGrant {
        let state = self.state();
        let grant = state.active.get(&provider).filter(|grant| grant.usable(now));
        let env = grant.map(|grant| env_for(provider, grant)).unwrap_or_default();
        LaunchGrant {
            launched: grant.filter(|_| !env.is_empty()).map(|grant| Launched { provider, identity: grant.identity(), grant_id: grant.grant_id.clone(), route: grant.material.route().is_some() }),
            route: route_launch_in(&state, provider, cwd, now),
            codex_auth: (provider == Provider::Codex).then(|| grant.and_then(|grant| grant.codex_file.clone())),
            env,
            ..Default::default()
        }
    }

    /// Remember which credential the session under `launch` started with.
    pub fn record_launch(&self, launch: &str, grant: &LaunchGrant) {
        let mut state = self.state();
        match &grant.launched {
            Some(launched) => {
                state.launches.insert(launch.to_string(), launched.clone());
            }
            None => {
                state.launches.remove(launch);
            }
        }
    }

    pub fn forget_launch(&self, launch: &str) {
        self.state().launches.remove(launch);
    }

    /// The agent under `launch` said its provider refused its sign-in
    /// (#667): mark the grant it started with refused, to be reported. True
    /// when that is news: the session started with a grant, and that grant
    /// was not already marked.
    pub fn reject_launch(&self, launch: &str) -> bool {
        let mut state = self.state();
        let Some(launched) = state.launches.get(launch).cloned() else { return false };
        if state.refused.get(&launched.provider).is_some_and(|refusal| refusal.identity == launched.identity) {
            return false;
        }
        log::warn!(
            "cloud {} credential refused by its provider (version {}, epoch {}); reporting it and asking for a sign-in",
            launched.provider.as_str(),
            launched.identity.1,
            launched.identity.2
        );
        state.refused.insert(launched.provider, Refusal { identity: launched.identity, grant_id: launched.grant_id, reported: false, reporting: false });
        true
    }

    /// The provider answered the agent under `launch` (a turn that worked,
    /// or Codex past its account check): it accepts the grant that agent
    /// started with, whatever was said of that grant before. True when that
    /// takes back a refusal.
    pub fn launch_worked(&self, launch: &str) -> bool {
        let mut state = self.state();
        let Some(launched) = state.launches.get(launch).cloned() else { return false };
        if !state.refused.get(&launched.provider).is_some_and(|refusal| refusal.identity == launched.identity) {
            return false;
        }
        log::info!("cloud {} credential worked after all; no longer said to need a sign-in", launched.provider.as_str());
        state.refused.remove(&launched.provider);
        true
    }

    /// Whether `provider`'s login is one its provider refused, by this
    /// runtime's word or the server's (`sign-in-required`): one signed in
    /// again is worth fetching for early. `None` asks of every provider.
    fn awaits_sign_in(&self, provider: Option<Provider>) -> bool {
        let state = self.state();
        let refused = |provider: &Provider| {
            state.refused.contains_key(provider) || state.credentials.get(provider).is_some_and(|entry| entry.state == SIGN_IN_REQUIRED)
        };
        match provider {
            Some(provider) => refused(&provider),
            None => [Provider::Claude, Provider::Codex, Provider::Cursor, Provider::Antigravity].iter().any(refused),
        }
    }

    /// Refusals the server has not been told of, each marked as on its way.
    fn due_refusal_reports(&self) -> Vec<RefusalReport> {
        let mut state = self.state();
        let mut reports = Vec::new();
        for (provider, refusal) in state.refused.iter_mut().filter(|(_, refusal)| !refusal.reported && !refusal.reporting) {
            refusal.reporting = true;
            let (credential_id, version, epoch) = &refusal.identity;
            reports.push(RefusalReport {
                provider: *provider,
                identity: refusal.identity.clone(),
                body: json!({
                    "v": 1,
                    "provider": provider.as_str(),
                    "credentialId": credential_id,
                    "grantId": refusal.grant_id,
                    "version": version,
                    "epoch": epoch,
                    "reason": "provider-refused",
                }),
            });
        }
        reports
    }

    /// What became of a report: the server has it, or has no such route
    /// (nothing to send again); anything else goes again on a later turn.
    fn refusal_report_sent(&self, report: &RefusalReport, result: &Result<(), GrantCallError>) {
        let mut state = self.state();
        if let Some(refusal) = state.refused.get_mut(&report.provider).filter(|refusal| refusal.identity == report.identity) {
            refusal.reporting = false;
            refusal.reported = matches!(result, Ok(()) | Err(GrantCallError::NotOffered));
        }
    }

    /// Wake the sync loop for a sync now.
    pub fn request_sync(&self) {
        let mut signal = self.signal.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        signal.wanted = true;
        self.signalled.notify_all();
    }

    /// Ask for a sync and wait up to `timeout` for one that began after the
    /// asking to finish. True once it has.
    pub fn sync_now(&self, timeout: Duration) -> bool {
        let mut signal = self.signal.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // One already running may have fetched before whatever changed.
        let target = signal.done + 1 + u64::from(signal.running);
        signal.wanted = true;
        self.signalled.notify_all();
        let (signal, _) = self.signalled.wait_timeout_while(signal, timeout, |signal| signal.done < target).unwrap_or_else(|poisoned| poisoned.into_inner());
        signal.done >= target
    }

    /// [`Self::sync_now`], asked for again after `pause` while it ends in an
    /// error. True once one went well.
    fn sync_well(&self, within: Duration, pause: Duration) -> bool {
        let until = Instant::now() + within;
        loop {
            if !self.sync_now(until.saturating_duration_since(Instant::now())) { return false; }
            if self.state().last_error.is_none() { return true; }
            if until.saturating_duration_since(Instant::now()) <= pause { return false; }
            std::thread::sleep(pause);
        }
    }

    /// The loop's sleep: `wait`, or less when a sync is asked for.
    fn sleep(&self, wait: Duration) {
        let signal = self.signal.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let (mut signal, _) = self.signalled.wait_timeout_while(signal, wait, |signal| !signal.wanted).unwrap_or_else(|poisoned| poisoned.into_inner());
        signal.wanted = false;
        signal.running = true;
    }

    /// The loop finished a sync.
    fn synced(&self) {
        let mut signal = self.signal.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        signal.running = false;
        signal.done += 1;
        self.signalled.notify_all();
    }

    /// The Codex auth file new sessions should see, if there is a usable one.
    pub fn codex_auth_file(&self, now: Instant) -> Option<PathBuf> {
        self.state().active.get(&Provider::Codex).filter(|grant| grant.usable(now)).and_then(|grant| grant.codex_file.clone())
    }

    /// Whether an agent of `provider` has no way to sign in: the server's
    /// last answer listed no usable login for it, and the workspace
    /// configuration (`configured`, its variable names) sets none either.
    /// `None` whenever that is not known for certain: before the first sync,
    /// after a failed one, or while a connected login's grant is on its way.
    pub fn sign_in_required(&self, provider: Provider, configured: &[String], now: Instant) -> Option<SignInRequired> {
        let state = self.state();
        // What an agent here was told by its provider is certain, synced or not.
        if let Some(refusal) = state.refused.get(&provider) {
            let current = state.active.get(&provider).filter(|grant| grant.usable(now)).map(ActiveGrant::identity);
            if current.is_none_or(|current| current == refusal.identity) {
                return Some(SignInRequired { provider: provider.as_str(), state: SIGN_IN_REQUIRED.into(), reason: Some("provider-refused".into()) });
            }
        }
        if state.last_sync.is_none() || state.last_error.is_some() {
            return None;
        }
        if let Some(grant) = state.active.get(&provider).filter(|grant| grant.usable(now)) {
            // A route this runtime cannot apply gives the agent nothing.
            return match grant.material.route() {
                Some(route) if route.kind.is_none() => {
                    Some(SignInRequired { provider: provider.as_str(), state: "unavailable".into(), reason: Some("route-template-unsupported".into()) })
                }
                _ => None,
            };
        }
        if provider.auth_env().iter().any(|name| configured.iter().any(|set| set == name)) {
            return None;
        }
        let entry = state.credentials.get(&provider);
        let mut required = match entry.map(|entry| entry.state.as_str()) {
            Some("connected") => None,
            Some(other) => Some(SignInRequired { provider: provider.as_str(), state: other.to_string(), reason: entry.and_then(|entry| entry.reason.clone()) }),
            None => Some(SignInRequired { provider: provider.as_str(), state: "not-connected".into(), reason: None }),
        };
        // Its sessions ran on an organization route that went (PRO-310):
        // what the tab says is that, unless the server said more.
        if let Some(required) = required.as_mut().filter(|required| required.reason.is_none() && state.organization_route_gone.contains(&provider)) {
            required.reason = Some(ORGANIZATION_ROUTE_REMOVED.into());
        }
        required
    }

    /// What [`Self::sign_in_required`] says of each provider, the
    /// configuration aside. A sync that changes it is worth telling the
    /// tabs about.
    fn sign_in_answers(&self, now: Instant) -> Vec<Option<SignInRequired>> {
        [Provider::Claude, Provider::Codex, Provider::Cursor, Provider::Antigravity].into_iter().map(|provider| self.sign_in_required(provider, &[], now)).collect()
    }

    /// Whether the session under `launch` started with a cloud credential.
    fn launched_with_credential(&self, launch: &str) -> bool {
        self.state().launches.contains_key(launch)
    }

    /// Whether the provider refused the credential the session under `launch`
    /// started with ([`Self::reject_launch`]), and no turn since took it back.
    fn launch_refused(&self, launch: &str) -> bool {
        let state = self.state();
        state.launches.get(launch).is_some_and(|launched| {
            state.refused.get(&launched.provider).is_some_and(|refusal| refusal.identity == launched.identity)
        })
    }

    /// Which login the session under `launch` started with: `organization`
    /// (the organization's agent login) or `route`: the workspace creator's
    /// own, or an organization route (PRO-310), whose usage limit keeps the
    /// usual recovery card. `None` when it started with no cloud credential.
    fn launch_login(&self, launch: &str) -> Option<&'static str> {
        self.state().launches.get(launch).map(|launched| if launched.route { "route" } else { "organization" })
    }

    /// What replaces the organization route (PRO-310) the session under
    /// `launch` started on, once the last sync no longer gives it to this
    /// workspace: the route was removed, or stopped applying here (its
    /// workspace's creator left, another repository's route now wins).
    /// `Some((provider, None))` when nothing does. `None` while the route
    /// still applies (a new version of it is a rotation, which waits for a
    /// restart like any other), for a session on anything else, while the
    /// last sync failed, while the server still lists the route connected
    /// (whatever became of its grant), and while a connected login's grant
    /// is on its way.
    fn organization_route_gone(&self, launch: &str, now: Instant) -> Option<(Provider, Option<Replacement>)> {
        let state = self.state();
        let launched = state.launches.get(launch)?;
        if !launched.identity.0.starts_with(ORGANIZATION_ROUTE_PREFIX) || state.last_sync.is_none() || state.last_error.is_some() {
            return None;
        }
        let provider = launched.provider;
        match state.active.get(&provider).filter(|grant| grant.usable(now)) {
            Some(grant) if grant.credential_id == launched.identity.0 => None,
            Some(grant) if grant.credential_id.starts_with(ORGANIZATION_ROUTE_PREFIX) => Some((provider, Some(Replacement::OrganizationRoute))),
            Some(grant) if matches!(grant.material, Material::Route(_)) => Some((provider, Some(Replacement::OwnRoute))),
            Some(_) => Some((provider, Some(Replacement::OrganizationLogin))),
            // A connected credential with no grant here: the route itself
            // still listed (its grant refused this sync: an older epoch, another
            // key, another runtime generation), or a login whose grant is on
            // its way. Neither says the route went.
            None if state.credentials.get(&provider).is_some_and(|entry| entry.state == CONNECTED) => None,
            None => Some((provider, None)),
        }
    }

    /// Whether any session here runs on an organization route that went.
    fn any_organization_route_gone(&self, now: Instant) -> bool {
        let launches: Vec<String> = self.state().launches.keys().cloned().collect();
        launches.iter().any(|launch| self.organization_route_gone(launch, now).is_some())
    }

    /// Whether any session here started on an organization route.
    fn any_on_organization_route(&self) -> bool {
        self.state().launches.values().any(|launched| launched.identity.0.starts_with(ORGANIZATION_ROUTE_PREFIX))
    }

    /// Whether the last sync leaves the organization routes unanswered: none
    /// yet, or it failed. A tab marked to move off one keeps its mark.
    fn routes_unsettled(&self) -> bool {
        let state = self.state();
        state.last_sync.is_none() || state.last_error.is_some()
    }

    /// [`route_switch_for_launch`] on this store, with `signed_in_elsewhere`
    /// saying whether the agent can sign in without a grant (a configured
    /// key, a sign-in typed in the workspace's terminal).
    fn route_switch(&self, provider: Provider, launch: &str, configured: &[String], signed_in_elsewhere: bool, now: Instant) -> Option<RouteSwitch> {
        let (launched, next) = self.organization_route_gone(launch, now)?;
        if launched != provider {
            return None;
        }
        Some(match next {
            Some(next) => RouteSwitch::Login(next),
            None if signed_in_elsewhere || self.sign_in_required(provider, configured, now).is_none() => RouteSwitch::Login(Replacement::Workspace),
            None => {
                self.state().organization_route_gone.insert(provider);
                RouteSwitch::SignIn
            }
        })
    }

    /// What the runtime knows about its cloud credentials. No secrets.
    pub fn status(&self, now: Instant) -> Value {
        let state = self.state();
        let mut providers: Vec<Provider> = state.credentials.keys().chain(state.active.keys()).copied().collect();
        providers.sort();
        providers.dedup();
        let rows: Vec<Value> = providers
            .into_iter()
            .map(|provider| {
                let entry = state.credentials.get(&provider);
                let grant = state.active.get(&provider);
                let current = grant.map(ActiveGrant::identity);
                let stale = state.launches.values().filter(|launched| launched.provider == provider && current.as_ref().is_some_and(|current| *current != launched.identity)).count();
                json!({
                    "provider": provider.as_str(),
                    "credentialId": entry.map(|entry| entry.credential_id.clone()),
                    "state": entry.map(|entry| entry.state.clone()),
                    "version": entry.map(|entry| entry.version),
                    "epoch": entry.map(|entry| entry.epoch),
                    "reason": entry.and_then(|entry| entry.reason.clone()),
                    "mode": grant.map(|grant| grant.material.mode()),
                    "route": grant.and_then(|grant| grant.material.route()).map(|route| {
                        let check = state.route_checks.get(&route.id).filter(|check| Some(check.version) == current.as_ref().map(|current| current.1));
                        json!({
                            "template": route.template,
                            "applied": route.kind.is_some(),
                            "userManaged": route.kind.is_some_and(RouteKind::user_managed),
                            "check": check.and_then(|check| check.checked.as_ref()).map(|checked| json!({ "outcome": checked.outcome, "code": checked.code })),
                        })
                    }),
                    "grantId": grant.map(|grant| grant.grant_id.clone()),
                    "grantExpiresAt": grant.map(|grant| grant.expires_at),
                    "injecting": grant.is_some_and(|grant| grant.usable(now)),
                    "restartRequired": stale > 0,
                    "restartRequiredSessions": stale,
                    "providerRefused": state.refused.contains_key(&provider),
                })
            })
            .collect();
        json!({
            "enrolled": state.enrollment.is_some(),
            "keyThumbprint": self.key.thumbprint(),
            "runtimeGeneration": state.enrollment.as_ref().map(|enrollment| enrollment.runtime_generation),
            "tmpfs": self.root.is_some(),
            "lastSync": state.last_sync,
            "lastError": state.last_error,
            "credentials": rows,
        })
    }
}

/// What a session's agent signs in with after its organization route
/// (PRO-310) stopped applying.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Replacement {
    /// Another organization route, for another of the workspace's repositories.
    OrganizationRoute,
    /// The workspace creator's own route (PRO-18).
    OwnRoute,
    /// The organization's login for the agent.
    OrganizationLogin,
    /// No grant: a key the workspace's configuration sets, or a sign-in typed
    /// in its terminal.
    Workspace,
}

/// What the next turn of a session that ran on an organization route
/// (PRO-310) moves to once that route no longer applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteSwitch {
    /// Another login: the agent starts again on it, its conversation kept.
    Login(Replacement),
    /// Nothing: "Sign in to continue".
    SignIn,
}

/// The one line a session is told when its agent leaves an organization
/// route: everyone viewing the session reads it, so it names logins by
/// whose they are, never "yours". `after_turn`: a turn was running when the
/// route went, and finished on it.
/// What the session's notices call `harness`'s agent.
pub fn agent_name(harness: &str) -> &'static str {
    provider_of_harness(harness).map_or("the agent", Provider::label)
}

pub fn route_switch_notice(harness: &str, switch: RouteSwitch, after_turn: bool) -> String {
    let agent = agent_name(harness);
    let gone = format!("The organization's {agent} route no longer applies to this workspace");
    let finished = if after_turn { ". The turn that was running finished on it" } else { "" };
    match switch {
        RouteSwitch::Login(next) => {
            let login = match next {
                Replacement::OrganizationRoute => "the organization's route for another of the workspace's repositories",
                Replacement::OwnRoute => "the workspace creator's own route",
                Replacement::OrganizationLogin => "the organization's login",
                Replacement::Workspace => "the sign-in set up in this workspace",
            };
            let join = if after_turn { "; " } else { ", so " };
            format!("{gone}{finished}{join}{agent} in this session now uses {login}.")
        }
        RouteSwitch::SignIn => format!("{gone}{finished}, and {agent} has no other login in this workspace. Sign in to continue."),
    }
}

impl Drop for GrantStore {
    fn drop(&mut self) {
        if let Some(path) = self.codex_auth_path() {
            if self.state().active.values().any(|grant| grant.codex_file.is_some()) {
                remove_if_present(&path);
            }
        }
    }
}

// --------------------------------------------------------- personal routes

/// Claude Code's provider switches: any of them would send its requests
/// somewhere other than the route's endpoint (its environment-variable
/// reference, 2026-11).
const CLAUDE_PROVIDER_SWITCHES: [&str; 6] = [
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
];

/// Claude Code's switches that skip a provider's own sign-in, for a gateway
/// that adds its own: with one on, Bedrock's requests go out unsigned.
const CLAUDE_SKIP_AUTH_SWITCHES: [&str; 6] = [
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    "CLAUDE_CODE_SKIP_MANTLE_AUTH",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
    "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
    "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
];

/// Claude Code's endpoint overrides for the providers other than the
/// Anthropic API (whose own is [`CLAUDE_BASE_URL_ENV`]).
const CLAUDE_PROVIDER_ENDPOINTS: [&str; 7] = [
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_AWS_BASE_URL",
    "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
];

/// The environment a route gives a new agent process: its endpoint and
/// credential, with every other variable that could sign the agent in (or
/// send it elsewhere) unset, so nothing app-managed, configured or left in a
/// profile overrides what the member chose. A checkout's own Claude Code
/// settings would still beat these, so Claude Code's endpoint is pinned in
/// `--settings` as well ([`claude_settings_env`]). A route this runtime does
/// not apply sets nothing and still unsets them.
fn route_env(provider: Provider, route: &Route) -> Vec<(String, Option<String>)> {
    let set = |name: &str, value: &str| (name.to_string(), Some(value.to_string()));
    let unset = |name: &str| (name.to_string(), None);
    let mut env: Vec<(String, Option<String>)> = match provider {
        Provider::Claude => [CLAUDE_API_KEY_ENV, CLAUDE_AUTH_TOKEN_ENV, CLAUDE_OAUTH_ENV].into_iter().chain(CLAUDE_PROVIDER_SWITCHES).map(unset).collect(),
        Provider::Codex => [CODEX_API_KEY_ENV, OPENAI_API_KEY_ENV, CODEX_ROUTE_KEY_ENV].into_iter().map(unset).collect(),
        Provider::Cursor => vec![unset(CURSOR_API_KEY_ENV)],
        Provider::Antigravity => vec![unset(ANTIGRAVITY_API_KEY_ENV), unset(GOOGLE_API_KEY_ENV)],
    };
    let mut put = |name: &str, value: &str| {
        env.retain(|(set_name, _)| set_name != name);
        env.push(set(name, value));
    };
    match route.kind {
        Some(RouteKind::ClaudeGateway) => {
            let token = if route.api_key_header { CLAUDE_API_KEY_ENV } else { CLAUDE_AUTH_TOKEN_ENV };
            if let (Some(base), Some(credential)) = (&route.base_url, &route.credential) {
                put(CLAUDE_BASE_URL_ENV, base);
                put(token, credential);
                put(CLAUDE_GATEWAY_DISCOVERY_ENV, "1");
            }
        }
        Some(RouteKind::ClaudeKeyHelper) => match &route.base_url {
            Some(base) => {
                put(CLAUDE_BASE_URL_ENV, base);
                put(CLAUDE_GATEWAY_DISCOVERY_ENV, "1");
            }
            // The helper's credential goes to Claude Code's own endpoint, not
            // to one a profile names.
            None => env.push(unset(CLAUDE_BASE_URL_ENV)),
        },
        Some(RouteKind::CodexProvider) => {
            if let Some(credential) = &route.credential {
                put(CODEX_ROUTE_KEY_ENV, credential);
            }
        }
        Some(RouteKind::CodexAuthCommand) | None => {}
    }
    env
}

/// The environment a grant gives a new agent process: `Some` sets, `None`
/// unsets.
fn env_for(provider: Provider, grant: &ActiveGrant) -> Vec<(String, Option<String>)> {
    let set = |name: &str, value: &str| (name.to_string(), Some(value.to_string()));
    let unset = |name: &str| (name.to_string(), None);
    match &grant.material {
        // Claude Code prefers ANTHROPIC_AUTH_TOKEN, then ANTHROPIC_API_KEY,
        // then CLAUDE_CODE_OAUTH_TOKEN: the others must not shadow the grant.
        Material::ClaudeApiKey(key) => vec![set(CLAUDE_API_KEY_ENV, key), unset(CLAUDE_AUTH_TOKEN_ENV), unset(CLAUDE_OAUTH_ENV)],
        Material::ClaudeOauth { access_token, .. } => vec![set(CLAUDE_OAUTH_ENV, access_token), unset(CLAUDE_AUTH_TOKEN_ENV), unset(CLAUDE_API_KEY_ENV)],
        Material::CodexApiKey(key) if grant.codex_file.is_none() => vec![set(CODEX_API_KEY_ENV, key)],
        Material::CodexApiKey(_) | Material::CodexChatgpt { .. } if grant.codex_file.is_some() => vec![unset(CODEX_API_KEY_ENV)],
        Material::CodexChatgpt { .. } => Vec::new(),
        Material::CursorApiKey(key) => vec![set(CURSOR_API_KEY_ENV, key)],
        Material::AntigravityApiKey(key) => vec![set(ANTIGRAVITY_API_KEY_ENV, key), unset(GOOGLE_API_KEY_ENV)],
        Material::CodexApiKey(_) => Vec::new(),
        Material::ClaudeBedrock(bedrock) => bedrock_env(bedrock),
        Material::Route(route) => route_env(provider, route),
    }
}

/// The AWS sign-in variables a Bedrock grant sets or clears. They hold the
/// grant's secret, so they go only into the process environment, never on
/// the command line.
const BEDROCK_AWS_ENV: [&str; 4] = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"];

/// The AWS variables that could send Claude Code's Bedrock calls to another
/// host, or sign them with credentials other than the grant's (PRO-200):
/// endpoint overrides, the profile and the files it is read from, assumed
/// roles, the container and instance credential endpoints. Each is pinned to
/// a harmless value ([`bedrock_pins`]).
const BEDROCK_AWS_REDIRECTS: [&str; 16] = [
    "AWS_ENDPOINT_URL",
    "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    "AWS_ENDPOINT_URL_BEDROCK",
    "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS",
    "AWS_CONFIG_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_PROFILE",
    "AWS_DEFAULT_PROFILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_ROLE_SESSION_NAME",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN",
    "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
    "AWS_EC2_METADATA_DISABLED",
];

/// An empty file the AWS config and credentials file variables point at, so
/// no profile, role or `credential_process` is read from anywhere. The null
/// device: always there, always empty, and nothing can write into it.
#[cfg(not(windows))]
const EMPTY_FILE: &str = "/dev/null";
#[cfg(windows)]
const EMPTY_FILE: &str = "NUL";

/// The environment Claude Code runs on Amazon Bedrock with (PRO-200):
/// Bedrock switched on in the grant's region, on its tested model, signed
/// in with its keys or Bedrock API key, and every other way to sign in or
/// send requests elsewhere unset or pinned ([`bedrock_pins`]), so a profile
/// or app-managed variable cannot put it on another account or provider.
fn bedrock_env(bedrock: &Bedrock) -> Vec<(String, Option<String>)> {
    let set = |name: &str, value: &str| (name.to_string(), Some(value.to_string()));
    let unset = |name: &str| (name.to_string(), None);
    let mut env: Vec<(String, Option<String>)> = [CLAUDE_API_KEY_ENV, CLAUDE_AUTH_TOKEN_ENV, CLAUDE_OAUTH_ENV]
        .into_iter()
        .chain(CLAUDE_PROVIDER_ENDPOINTS)
        .chain(BEDROCK_AWS_ENV)
        .map(unset)
        .collect();
    let mut put = |name: &str, value: &str| {
        env.retain(|(set_name, _)| set_name != name);
        env.push(set(name, value));
    };
    for (name, value) in bedrock_pins(bedrock) {
        put(&name, &value);
    }
    put("ANTHROPIC_MODEL", &bedrock.model);
    match &bedrock.auth {
        BedrockAuth::Keys { access_key_id, secret_access_key } => {
            put("AWS_ACCESS_KEY_ID", access_key_id);
            put("AWS_SECRET_ACCESS_KEY", secret_access_key);
        }
        BedrockAuth::ApiKey(key) => put("AWS_BEARER_TOKEN_BEDROCK", key),
    }
    env
}

/// What a new session takes from the grants ([`GrantStore::launch_grant`]).
/// Holds credentials: never logged.
#[derive(Default)]
pub struct LaunchGrant {
    /// `Some` sets, `None` unsets (after the login shell's profile).
    pub env: Vec<(String, Option<String>)>,
    /// The workspace creator's route for the agent (PRO-18), if it runs one.
    pub route: Option<RouteLaunch>,
    /// Codex in a cloud workspace: the auth file the managed home links, or
    /// `Some(None)` for none at all. `None` elsewhere: the reader's own.
    pub codex_auth: Option<Option<PathBuf>>,
    /// An isolated managed `CODEX_HOME` root directory for ephemeral borrowed grants
    /// (PTY uses `<root>/pty`, native/structured uses `<root>/native`), keeping the
    /// default managed Codex home completely untouched.
    pub isolated_codex_home: Option<PathBuf>,
    /// Present when this launch uses an ephemeral lent grant (`auth-relay/1`) so
    /// revocation, replacement, or expiration can immediately retire running processes
    /// and invalidate cached launch configurations.
    pub lent_grant_id: Option<String>,
    launched: Option<Launched>,
    /// The agent account this Mac's launch resolved to (#980,
    /// `agent_accounts`): `local`, the saved key, or an added account.
    /// `None` in a cloud workspace.
    pub account: Option<String>,
    /// Set again after the login shell's profile, so a profile exporting
    /// its own cannot move the tab off its account: `CLAUDE_CONFIG_DIR` or
    /// `CODEX_HOME` of an added account. See [`env_prefix`].
    pub after_profile: Vec<(String, String)>,
}

impl LaunchGrant {
    /// A grant from this Mac's own agent login settings (`agent_keys`), not
    /// a cloud workspace's: nothing to record for refusals or restarts here.
    pub(crate) fn local(env: Vec<(String, Option<String>)>, route: Option<RouteLaunch>) -> Self {
        Self { env, route, ..Default::default() }
    }

    /// The API key a cloud workspace's organization signs Claude Code in with,
    /// where this launch runs on one. `None` on somebody's own computer: a
    /// key there is theirs, and so is the CLI's question about it.
    pub(crate) fn organization_key(&self) -> Option<&str> {
        self.launched.as_ref()?;
        self.env.iter().find(|(name, _)| name == CLAUDE_API_KEY_ENV).and_then(|(_, key)| key.as_deref())
    }

    /// The same grant, on agent account `id` (#980).
    pub(crate) fn on_account(mut self, id: &str, after_profile: Vec<(String, String)>) -> Self {
        self.account = Some(id.to_string());
        self.after_profile = after_profile;
        self
    }
}

/// Claude Code's endpoint pinned at `base` in a launch's `--settings`, with
/// its cloud provider switches off: that level is above a checkout's
/// `.claude/settings.json`, whose `env` could otherwise send a helper's
/// credential to another address.
pub(crate) fn claude_endpoint_pin(base: &str) -> Vec<(String, String)> {
    let mut env = vec![(CLAUDE_BASE_URL_ENV.to_string(), base.to_string())];
    env.extend(CLAUDE_PROVIDER_SWITCHES.iter().map(|name| (name.to_string(), "0".to_string())));
    env
}

/// Claude Code on Bedrock pinned in a launch's `--settings` (PRO-200).
///
/// Which value wins: Claude Code writes each settings `env` entry into its
/// process environment, replacing the value it inherited, and `--settings`
/// ranks above a checkout's `.claude/settings.local.json` and
/// `.claude/settings.json` (only managed settings rank higher). So these pins
/// beat both the process environment and anything a checkout's settings set.
/// [`bedrock_env`] puts the same values in the process environment as well,
/// for a launch where the inherited value is kept.
///
/// Otherwise a checkout's `env` could point Bedrock at another host, skip the
/// signing, or have it signed with another account's credentials, and send
/// the organization's key or its prompts there. No secret: the keys stay in
/// the process environment only, so a checkout setting `AWS_ACCESS_KEY_ID` of
/// its own is not stopped here (see docs/CLOUD-AGENT-LOGINS.md).
fn bedrock_settings_env(bedrock: &Bedrock) -> Vec<(String, String)> {
    bedrock_pins(bedrock)
}

/// The non-secret values a Bedrock launch pins:
/// - Bedrock on and every other provider off, signing on;
/// - the region (`AWS_REGION`, `AWS_DEFAULT_REGION`, the small model's);
/// - the region's own endpoints, for Claude Code and for the AWS SDK, and the
///   SDK told to ignore configured endpoint URLs; `AWS_ENDPOINT_URL` is
///   empty, which the SDK reads as unset;
/// - `ANTHROPIC_BASE_URL` at Anthropic's own API, which Bedrock does not use;
/// - the config and credentials files at [`EMPTY_FILE`];
/// - the profile variables empty, not `default`: with `AWS_PROFILE` set, the
///   AWS SDK skips the keys in the environment;
/// - assumed roles and container credentials empty, instance metadata off;
/// - `AWS_SESSION_TOKEN` empty: the grant's keys are long-lived, so no
///   session token of a checkout's goes with them.
fn bedrock_pins(bedrock: &Bedrock) -> Vec<(String, String)> {
    let pin = |name: &str, value: &str| (name.to_string(), value.to_string());
    let region = bedrock.region.as_str();
    let mut env: Vec<(String, String)> = CLAUDE_PROVIDER_SWITCHES
        .iter()
        .map(|name| pin(name, if *name == "CLAUDE_CODE_USE_BEDROCK" { "1" } else { "0" }))
        .collect();
    env.extend(CLAUDE_SKIP_AUTH_SWITCHES.iter().map(|name| pin(name, "0")));
    env.push(pin("ANTHROPIC_BEDROCK_BASE_URL", &bedrock_endpoint(region)));
    env.push(pin(CLAUDE_BASE_URL_ENV, CLAUDE_DEFAULT_BASE_URL));
    env.push(pin("AWS_REGION", region));
    env.push(pin("AWS_DEFAULT_REGION", region));
    env.push(pin("ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION", region));
    env.push(pin("AWS_SESSION_TOKEN", ""));
    for name in BEDROCK_AWS_REDIRECTS {
        let value = match name {
            "AWS_ENDPOINT_URL_BEDROCK_RUNTIME" => bedrock_endpoint(region),
            "AWS_ENDPOINT_URL_BEDROCK" => format!("https://bedrock.{region}.amazonaws.com"),
            "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS" | "AWS_EC2_METADATA_DISABLED" => "true".to_string(),
            "AWS_CONFIG_FILE" | "AWS_SHARED_CREDENTIALS_FILE" => EMPTY_FILE.to_string(),
            _ => String::new(),
        };
        env.push(pin(name, &value));
    }
    env
}

/// Bedrock's runtime endpoint in `region`, the one the account service
/// tested the login against. Every region [`valid_bedrock_region`] takes is
/// in the `aws` or `aws-us-gov` partition, whose hosts end in `amazonaws.com`.
fn bedrock_endpoint(region: &str) -> String {
    format!("https://bedrock-runtime.{region}.amazonaws.com")
}

fn shell_quote(text: &str) -> String {
    crate::pty::posix_quote(text)
}

/// Codex's `-c` overrides for a route: a `model_providers` entry of its own
/// and `model_provider` pointing at it. They are user-level settings, which
/// a repository's `.codex/config.toml` cannot set, so a checkout cannot
/// redirect them either.
fn codex_route_args(route: &Route, kind: RouteKind, cwd: &Path) -> String {
    let mut table = toml::Table::new();
    table.insert("name".into(), toml::Value::String("TerminalX route".into()));
    table.insert("base_url".into(), toml::Value::String(route.base_url.clone().unwrap_or_default()));
    table.insert("wire_api".into(), toml::Value::String("responses".into()));
    if kind == RouteKind::CodexAuthCommand {
        let mut auth = toml::Table::new();
        auth.insert("command".into(), toml::Value::String(route.helper_in(cwd).map(|path| path.to_string_lossy().into_owned()).unwrap_or_default()));
        auth.insert("timeout_ms".into(), toml::Value::Integer(CODEX_AUTH_TIMEOUT_MS));
        auth.insert("refresh_interval_ms".into(), toml::Value::Integer(CODEX_AUTH_REFRESH_MS));
        table.insert("auth".into(), toml::Value::Table(auth));
    } else {
        table.insert("env_key".into(), toml::Value::String(CODEX_ROUTE_KEY_ENV.into()));
    }
    let inline = toml::Value::Table(table).to_string();
    format!(
        " -c {} -c {}",
        shell_quote(&format!("model_providers.{CODEX_ROUTE_PROVIDER}={}", inline.trim())),
        shell_quote(&format!("model_provider=\"{CODEX_ROUTE_PROVIDER}\""))
    )
}

/// What a route adds to a launch besides the environment.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RouteLaunch {
    /// The model to start on instead of the tab's: the one the route names.
    pub model: Option<String>,
    /// Claude Code's `apiKeyHelper`, for the `--settings` payload: the
    /// helper's absolute path, quoted for the shell Claude Code runs it in.
    pub api_key_helper: Option<String>,
    /// Codex's overrides, shell-quoted, each with a leading space.
    pub codex_args: String,
    /// Claude Code: variables for the `env` of the launch's `--settings`.
    /// That level is above a checkout's `.claude/settings.json`, whose `env`
    /// beats the process environment and could otherwise send the route's
    /// credential to another address or provider. Never a credential: the
    /// command line is readable by other processes.
    pub claude_settings_env: Vec<(String, String)>,
    /// A line for the tab: what keeps the route from working, as far as
    /// this workspace knows.
    pub notice: Option<String>,
}

/// Where Claude Code sends a route's requests, pinned in `--settings`: the
/// route's address (Claude Code's own for a helper route that names none),
/// and its provider switches off.
fn claude_settings_env(route: &Route) -> Vec<(String, String)> {
    if !matches!(route.kind, Some(RouteKind::ClaudeGateway | RouteKind::ClaudeKeyHelper)) {
        return Vec::new();
    }
    let base = route.base_url.clone().unwrap_or_else(|| CLAUDE_DEFAULT_BASE_URL.to_string());
    let mut env = vec![(CLAUDE_BASE_URL_ENV.to_string(), base)];
    env.extend(CLAUDE_PROVIDER_SWITCHES.iter().map(|name| (name.to_string(), "0".to_string())));
    env
}

/// What a failed check means, in words for a tab.
fn check_words(code: &str) -> &'static str {
    match code {
        "unauthorized" | "forbidden" => "the endpoint refused the credential",
        "unreachable" | "timeout" | "tls" => "the endpoint could not be reached from this workspace",
        "redirect" => "the endpoint answered with a redirect, which is never followed with a credential",
        "rate-limited" => "the endpoint is rate limiting",
        "http-error" | "bad-response" => "the endpoint did not answer like a model API",
        "helper-not-found" => "the credential helper is not in the workspace",
        "helper-not-executable" => "the credential helper is not executable",
        "helper-failed" => "the credential helper failed",
        "helper-timeout" => "the credential helper did not finish in time",
        "helper-empty" => "the credential helper printed nothing",
        "helper-output" => "the credential helper printed more than one credential",
        _ => "it did not pass",
    }
}

fn route_notice(agent: &str, route: &Route, checked: &crate::agent_route_check::Checked) -> Option<String> {
    if checked.outcome != "failed" {
        return None;
    }
    let place = "Settings → Organizations → Your model access";
    Some(match checked.code? {
        "model-unsupported" => {
            let listed: Vec<&str> = checked.models.iter().take(8).map(String::as_str).collect();
            let lists = if listed.is_empty() { String::new() } else { format!(" It lists {}.", listed.join(", ")) };
            format!(
                "Your {agent} endpoint did not list the model {} when this workspace checked it, so prompts may fail.{lists} Choose a model it lists in {place}.",
                route.model.as_deref().unwrap_or("the route names")
            )
        }
        code => format!("Your {agent} route failed its last check from this workspace: {}. See {place}.", check_words(code)),
    })
}

/// One check of a route version, with what it needs to run on its own.
pub struct RouteCheckJob {
    provider: Provider,
    route_id: String,
    version: u64,
    kind: Option<RouteKind>,
    base_url: Option<String>,
    api_key_header: bool,
    model: Option<String>,
    helper: Option<PathBuf>,
    helper_cwd: PathBuf,
    credential: Option<Zeroizing<String>>,
}

/// Check a route as its agent would use it: run the helper for a
/// user-managed route, then read the endpoint's model list with the
/// credential, sent in the header the CLI sends it in.
pub fn run_route_check(job: &RouteCheckJob) -> crate::agent_route_check::Checked {
    use crate::agent_route_check::{probe, run_helper, Checked, CredentialHeader, ModelList, Probe, HELPER_TIMEOUT};
    let Some(kind) = job.kind else { return Checked::failed("template-unsupported") };
    let credential = if kind.user_managed() {
        let Some(helper) = &job.helper else { return Checked::failed("helper-not-found") };
        match run_helper(helper, &job.helper_cwd, HELPER_TIMEOUT) {
            Ok(credential) => credential,
            Err(code) => return Checked::failed(code),
        }
    } else {
        match &job.credential {
            Some(credential) => credential.clone(),
            None => return Checked::failed("unauthorized"),
        }
    };
    let (list, header, default_base) = match kind {
        RouteKind::ClaudeGateway => (ModelList::Anthropic, if job.api_key_header { CredentialHeader::ApiKey } else { CredentialHeader::Bearer }, None),
        RouteKind::ClaudeKeyHelper => (ModelList::Anthropic, CredentialHeader::Both, Some(CLAUDE_DEFAULT_BASE_URL)),
        RouteKind::CodexProvider | RouteKind::CodexAuthCommand => (ModelList::OpenAi, CredentialHeader::Bearer, None),
    };
    let Some(base_url) = job.base_url.as_deref().or(default_base) else { return Checked::failed("unreachable") };
    probe(&Probe { list, base_url, credential: &credential, header, model: job.model.as_deref() })
}

/// What a route adds to a new launch of `provider` in `cwd`, when the
/// workspace runs one for it. None when the agent uses an organization
/// login, or nothing.
fn route_launch_in(state: &State, provider: Provider, cwd: &Path, now: Instant) -> Option<RouteLaunch> {
    {
        let grant = state.active.get(&provider).filter(|grant| grant.usable(now))?;
        if let Material::ClaudeBedrock(bedrock) = &grant.material {
            // The tab's model is a first-party id Bedrock may not serve: start on the one the
            // organization tested. Bedrock and its region are pinned above a checkout's settings.
            return Some(RouteLaunch {
                model: Some(bedrock.model.clone()),
                claude_settings_env: bedrock_settings_env(bedrock),
                ..RouteLaunch::default()
            });
        }
        let route = grant.material.route()?;
        let agent = provider.label();
        let Some(kind) = route.kind else {
            return Some(RouteLaunch {
                notice: Some(format!(
                    "Your {agent} route uses template {}, which this workspace's TerminalX does not apply, so {agent} has no way to sign in here. Update the workspace, or set the route up again in Settings → Organizations → Your model access.",
                    route.template
                )),
                ..RouteLaunch::default()
            });
        };
        let mut launch = RouteLaunch { model: route.model.clone(), ..RouteLaunch::default() };
        match kind {
            RouteKind::ClaudeKeyHelper => launch.api_key_helper = route.helper_in(cwd).map(|path| shell_quote(&path.to_string_lossy())),
            RouteKind::CodexProvider | RouteKind::CodexAuthCommand => launch.codex_args = codex_route_args(route, kind, cwd),
            RouteKind::ClaudeGateway => {}
        }
        if provider == Provider::Claude {
            launch.claude_settings_env = claude_settings_env(route);
        }
        launch.notice = state
            .route_checks
            .get(&route.id)
            .filter(|check| check.version == grant.version)
            .and_then(|check| check.checked.as_ref())
            .and_then(|checked| route_notice(agent, route, checked));
        Some(launch)
    }
}

impl GrantStore {
    /// [`route_launch_in`] on the store's own state.
    #[cfg(test)]
    pub fn route_launch(&self, provider: Provider, cwd: &Path, now: Instant) -> Option<RouteLaunch> {
        route_launch_in(&self.state(), provider, cwd, now)
    }

    /// The route checks that are due, marked as running. A route version is
    /// checked once; a failed or unverified one again after
    /// `recheck_after`. A helper given as `./relative` is checked only with
    /// the folder an agent starts in (`cwd`, at a launch), since that is
    /// where the agent runs it.
    pub fn due_route_checks(&self, cwd: Option<&Path>, now: Instant, recheck_after: Duration) -> Vec<RouteCheckJob> {
        let mut state = self.state();
        let mut jobs = Vec::new();
        let candidates: Vec<(Provider, u64, String)> = state
            .active
            .iter()
            .filter(|(_, grant)| grant.usable(now))
            .filter_map(|(provider, grant)| grant.material.route().map(|route| (*provider, grant.version, route.id.clone())))
            .collect();
        for (provider, version, route_id) in candidates {
            let due = match state.route_checks.get(&route_id) {
                None => true,
                Some(check) if check.version != version => true,
                Some(check) => check.checked.as_ref().is_some_and(|checked| !checked.passed()) && now.saturating_duration_since(check.at) >= recheck_after,
            };
            let Some(route) = state.active.get(&provider).and_then(|grant| grant.material.route()) else { continue };
            let relative = route.helper_path.as_deref().is_some_and(|helper| helper.starts_with("./"));
            let helper_cwd = match cwd {
                Some(cwd) => cwd.to_path_buf(),
                None if relative && route.kind.is_some() => continue,
                None => dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")),
            };
            if !due {
                continue;
            }
            jobs.push(RouteCheckJob {
                provider,
                route_id: route_id.clone(),
                version,
                kind: route.kind,
                base_url: route.base_url.clone(),
                api_key_header: route.api_key_header,
                model: route.model.clone(),
                helper: route.helper_in(&helper_cwd),
                helper_cwd,
                credential: route.credential.clone(),
            });
            state.route_checks.insert(route_id, RouteCheck { version, at: now, checked: None, reported: false, reporting: false });
        }
        jobs
    }

    /// Keep a check's outcome, unless the route moved on meanwhile. The
    /// server is told by [`send_route_reports`].
    pub fn finish_route_check(&self, job: &RouteCheckJob, checked: crate::agent_route_check::Checked, now: Instant) -> bool {
        let mut state = self.state();
        let Some(check) = state.route_checks.get_mut(&job.route_id).filter(|check| check.version == job.version) else { return false };
        log::info!(
            "{} route check (version {}): {}{}",
            job.provider.as_str(),
            job.version,
            checked.outcome,
            checked.code.map(|code| format!(" ({code})")).unwrap_or_default()
        );
        check.at = now;
        check.checked = Some(checked);
        check.reported = false;
        true
    }

    /// The finished checks of current route versions the server does not
    /// have yet, each marked as on its way. Built with the enrollment of
    /// now, so a re-enrolled runtime sends its new key; none before one.
    pub fn due_route_reports(&self) -> Vec<RouteReport> {
        let mut state = self.state();
        let Some(thumbprint) = state.enrollment.as_ref().map(|enrollment| enrollment.thumbprint.clone()) else { return Vec::new() };
        let current: HashMap<String, (Provider, u64)> = state
            .active
            .iter()
            .filter_map(|(provider, grant)| grant.material.route().map(|route| (route.id.clone(), (*provider, grant.version))))
            .collect();
        let mut reports = Vec::new();
        for (route_id, check) in state.route_checks.iter_mut() {
            let Some(&(provider, version)) = current.get(route_id) else { continue };
            let Some(checked) = check.checked.as_ref().filter(|_| check.version == version && !check.reported && !check.reporting) else { continue };
            let mut body = json!({
                "v": 1,
                "keyThumbprint": thumbprint,
                "provider": provider.as_str(),
                "routeId": route_id,
                "version": version,
                "outcome": checked.outcome,
            });
            if let Some(code) = checked.code {
                body["code"] = json!(code);
            }
            if let Some(status) = checked.http_status {
                body["httpStatus"] = json!(status);
            }
            if !checked.models.is_empty() {
                body["models"] = json!(checked.models);
            }
            check.reporting = true;
            reports.push(RouteReport { route_id: route_id.clone(), version, body });
        }
        reports
    }

    /// What became of a report: the server has it, or the route moved on
    /// (no use sending it again); anything else is sent again later.
    pub fn route_report_sent(&self, report: &RouteReport, result: &Result<(), GrantCallError>) {
        let mut state = self.state();
        if let Some(check) = state.route_checks.get_mut(&report.route_id).filter(|check| check.version == report.version) {
            check.reporting = false;
            check.reported = matches!(result, Ok(()) | Err(GrantCallError::RouteStale));
        }
    }
}

/// A refused grant, as the server is told it: ids, version and epoch only.
struct RefusalReport {
    provider: Provider,
    identity: (String, u64, u64),
    body: Value,
}

/// Tell the server of every refused grant it has not heard of (#667).
fn send_refusal_reports(store: &GrantStore, api: &dyn GrantApi) {
    for report in store.due_refusal_reports() {
        let result = api.report_rejected(&report.body);
        match &result {
            Ok(()) => log::info!("reported the refused cloud {} credential", report.provider.as_str()),
            Err(GrantCallError::NotOffered) => log::info!("this server takes no reports of refused grants; the next launch will be refused the same way"),
            Err(error) => log::warn!("report the refused cloud {} credential: {error}; sending it again later", report.provider.as_str()),
        }
        store.refusal_report_sent(&report, &result);
    }
}

/// A finished check, as the server is told it: codes and model ids only.
pub struct RouteReport {
    route_id: String,
    version: u64,
    pub body: Value,
}

/// Tell the server every finished check it does not have yet.
fn send_route_reports(store: &GrantStore, api: &dyn GrantApi) {
    for report in store.due_route_reports() {
        let result = api.report_route_check(&report.body);
        match &result {
            Ok(()) | Err(GrantCallError::RouteStale) => {}
            Err(error) => log::warn!("report a route check: {error}; sending it again later"),
        }
        store.route_report_sent(&report, &result);
    }
}

/// Run the due route checks, each on a thread of its own, and report them.
fn spawn_route_checks(store: Arc<GrantStore>, api: Arc<dyn GrantApi + Send + Sync>, cwd: Option<&Path>, recheck_after: Duration) {
    for job in store.due_route_checks(cwd, Instant::now(), recheck_after) {
        let (store, api) = (store.clone(), api.clone());
        let spawned = std::thread::Builder::new().name("agent-route-check".into()).spawn(move || {
            let checked = run_route_check(&job);
            if store.finish_route_check(&job, checked, Instant::now()) {
                send_route_reports(&store, api.as_ref());
            }
        });
        if let Err(error) = spawned {
            log::warn!("start a route check: {error}");
        }
    }
}

/// How long after a failed check a launch checks again: soon, as someone
/// may just have fixed what failed.
const LAUNCH_RECHECK_AFTER: Duration = Duration::from_secs(60);

static CHECK_API: OnceLock<Arc<dyn GrantApi + Send + Sync>> = OnceLock::new();

// ------------------------------------------------------------ the loop

/// One turn of the loop; returns how long to sleep before the next. While
/// the runtime credential is rejected nothing is injected and nothing is
/// fetched. Errors back off exponentially from [`BACKOFF_START`].
fn step(store: &GrantStore, api: &dyn GrantApi, rejected: bool, backoff: &mut Duration) -> Duration {
    if rejected {
        store.drop_all("the runtime credential is rejected");
        return REJECTED_PAUSE;
    }
    match store.sync(api, Instant::now(), now_ms()) {
        Ok(wait) => {
            *backoff = BACKOFF_START;
            wait
        }
        Err(error) => {
            match &error {
                GrantCallError::KeyConflict => log::error!(
                    "the server holds a different agent grant key for this runtime generation (the key was lost in a restart); agents run without cloud credentials until the generation rotates"
                ),
                error => log::warn!("fetch agent grants: {error}; retrying in {}s", backoff.as_secs()),
            }
            store.prune(Instant::now());
            let wait = *backoff;
            *backoff = (*backoff * 2).min(BACKOFF_CAP);
            wait
        }
    }
}

/// Keep the grants fresh until the process ends: at the server's
/// `refreshAfter`, before any grant expires, with backoff on errors, and
/// paused (with nothing injected) while the runtime credential is rejected.
pub fn spawn_sync_loop(store: Arc<GrantStore>, api: Arc<dyn GrantApi + Send + Sync>, rejected: impl Fn() -> bool + Send + 'static) {
    if CHECK_API.set(api.clone()).is_err() {
        log::warn!("the route check API is already set");
    }
    let spawned = std::thread::Builder::new().name("cloud-agent-grants".into()).spawn(move || {
        let mut backoff = BACKOFF_START;
        loop {
            // Before the fetch: the server refreshes a refused login first.
            send_refusal_reports(&store, api.as_ref());
            let before = store.sign_in_answers(Instant::now());
            let mut wait = step(&store, api.as_ref(), rejected(), &mut backoff);
            store.synced();
            if store.sign_in_answers(Instant::now()) != before {
                sign_in_may_have_changed();
            }
            // Every sync while a session runs on an organization route: one
            // marked to move off it after a failed sync learns whether the
            // route went, or applies again.
            if store.any_on_organization_route() || store.any_organization_route_gone(Instant::now()) {
                if let Some(gone) = ROUTES_GONE.get() {
                    gone();
                }
            }
            spawn_route_checks(store.clone(), api.clone(), None, ROUTE_RECHECK_AFTER);
            // Checks whose report did not get through.
            send_route_reports(&store, api.as_ref());
            if store.awaits_sign_in(None) {
                wait = wait.min(REFUSED_RECHECK);
            }
            store.sleep(wait);
        }
    });
    if let Err(error) = spawned {
        log::error!("start the agent grant loop: {error}");
    }
}

// ------------------------------------------------------------ the hooks

static STORE: OnceLock<Arc<GrantStore>> = OnceLock::new();

/// Make `store` the one agent spawns consult. `terminalx-serve` does this in
/// a cloud workspace only; the desktop and a local runtime never do.
pub fn install(store: Arc<GrantStore>) {
    if STORE.set(store).is_err() {
        log::warn!("the agent grant store is already installed");
    }
}

pub(crate) fn installed() -> Option<&'static Arc<GrantStore>> {
    STORE.get()
}

/// Directory containing the active cloud Codex `auth.json` when a cloud grant
/// store is installed and holds a live Codex login. `codex::models` passes it
/// as `CODEX_HOME` so `codex app-server model/list` queries the organization's
/// cloud account instead of an unauthenticated `~/.codex`.
pub(crate) fn codex_home_dir() -> Option<PathBuf> {
    installed()?
        .codex_auth_file(Instant::now())
        .and_then(|file| file.parent().map(Path::to_path_buf))
}

static SIGN_IN_CHANGED: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Call `changed` when [`sign_in_required`] may answer differently with no
/// tab having changed: a sync brought an agent's login or took it away, or
/// the workspace configuration changed. A tab list read before the first
/// sync after a resume would otherwise keep its answer.
pub fn on_sign_in_change(changed: impl Fn() + Send + Sync + 'static) {
    if SIGN_IN_CHANGED.set(Box::new(changed)).is_err() {
        log::warn!("the sign-in change hook is already set");
    }
}

pub(crate) fn sign_in_may_have_changed() {
    if let Some(changed) = SIGN_IN_CHANGED.get() {
        changed();
    }
}

/// The environment to apply to a new agent process for `harness`, recorded
/// under `launch` for restart tracking. Empty outside a cloud workspace.
pub fn agent_env_for_launch(harness: &str, launch: &str) -> Vec<(String, Option<String>)> {
    let (Some(store), Some(provider)) = (installed(), provider_of_harness(harness)) else { return Vec::new() };
    store.agent_env_for_launch(provider, launch, Instant::now())
}

/// Everything a new CLI session of `harness` in `cwd` takes from the cloud
/// grants: its variables, its route's additions (PRO-18) and Codex's auth
/// file, from one snapshot. A launch right after the runtime starts (a
/// prompt that woke the workspace) first waits briefly for the first sync,
/// so it neither starts logged out (and tempts a `codex login` into the
/// persistent home) nor with half of a route. A route due a check from `cwd`
/// is checked. Empty outside a cloud workspace; recorded with
/// [`record_launch`] once the session starts.
pub fn launch_grant(harness: &str, cwd: &Path) -> LaunchGrant {
    let (Some(store), Some(provider)) = (installed(), provider_of_harness(harness)) else { return LaunchGrant::default() };
    if !store.wait_first_sync(FIRST_SYNC_WAIT) {
        log::warn!("the first agent grant sync has not finished; starting {} without a cloud credential", provider.label());
    }
    // A refused login may have been refreshed, or signed in again, since:
    // this launch is the one that would find out the hard way.
    if store.awaits_sign_in(Some(provider)) && !store.sync_now(FIRST_SYNC_WAIT) {
        log::warn!("no fresh answer about the refused {} login yet; starting with what this runtime has", provider.label());
    }
    let grant = store.launch_grant(provider, cwd, Instant::now());
    if grant.route.is_some() {
        if let Some(api) = CHECK_API.get() {
            spawn_route_checks(store.clone(), api.clone(), Some(cwd), LAUNCH_RECHECK_AFTER);
        }
    }
    grant
}

/// The session under `launch` started with `grant`, for restart tracking.
pub fn record_launch(launch: &str, grant: &LaunchGrant) {
    if let Some(store) = installed() {
        store.record_launch(launch, grant);
    }
}

/// Whether a new agent session of `harness` would have no way to sign in
/// (PRO-78). `None` outside a cloud workspace, for an agent that uses no
/// stored login, and whenever it is not known for certain.
pub fn sign_in_required(harness: &str) -> Option<SignInRequired> {
    let (store, provider) = (installed()?, provider_of_harness(harness)?);
    if signed_in_by_hand(provider, dirs::home_dir().as_deref()) != Some(false) {
        return None;
    }
    store.sign_in_required(provider, &crate::cloud_config::configured_env_names(), Instant::now())
}

/// Whether someone signed the agent in themselves in the workspace's
/// terminal, which needs no grant. `None` where the runtime cannot tell:
/// "needs sign-in" is then never claimed for that agent.
/// - Claude Code keeps a hand sign-in in `~/.claude/.credentials.json`.
/// - Codex runs with a managed home that never holds a credential of its
///   own (`link_codex_auth`), so it cannot be signed in by hand.
/// - Cursor: where its CLI keeps a sign-in is not something this runtime
///   knows, so it cannot be ruled out.
fn signed_in_by_hand(provider: Provider, home: Option<&Path>) -> Option<bool> {
    match provider {
        Provider::Claude => Some(home.is_some_and(|home| home.join(".claude").join(".credentials.json").is_file())),
        Provider::Codex => Some(false),
        Provider::Cursor => None,
        Provider::Antigravity => None,
    }
}

/// [`sign_in_required`] for the session running under `launch`: one that
/// started with a credential keeps it for as long as its process lives, so
/// it is not held to a login that was removed afterwards. Except an
/// organization route that went with nothing in its place (PRO-310): its
/// next turn needs a sign-in, so its tab says so at once.
pub fn sign_in_required_for_launch(harness: &str, launch: &str) -> Option<SignInRequired> {
    // First: a route found gone marks the sign-in's reason.
    let route_gone = route_switch_for_launch(harness, launch) == Some(RouteSwitch::SignIn);
    let required = sign_in_required(harness)?;
    let store = installed()?;
    // The provider refused the very credential this session started with: it
    // keeps failing until someone signs in again, so its tab says so.
    (route_gone || !store.launched_with_credential(launch) || store.launch_refused(launch)).then_some(required)
}

/// Whether the agent under `launch` is at its sign-in screen: it started
/// without a credential and has none now. A turn running on an
/// organization route that went is still working, unlike in
/// [`sign_in_required_for_launch`].
pub fn at_sign_in_screen(harness: &str, launch: &str) -> bool {
    sign_in_required(harness).is_some() && installed().is_some_and(|store| !store.launched_with_credential(launch))
}

/// What the session under `launch` moves to at its next turn, when it ran
/// on an organization route (PRO-310) that no longer applies here. `None`
/// outside a cloud workspace and whenever that route still applies.
pub fn route_switch_for_launch(harness: &str, launch: &str) -> Option<RouteSwitch> {
    let (store, provider) = (installed()?, provider_of_harness(harness)?);
    let elsewhere = signed_in_by_hand(provider, dirs::home_dir().as_deref()) != Some(false);
    store.route_switch(provider, launch, &crate::cloud_config::configured_env_names(), elsewhere, Instant::now())
}

/// Whether the organization routes are unanswered for now (no sync yet, or
/// the last one failed), as opposed to known to apply.
pub fn routes_unsettled() -> bool {
    installed().is_some_and(|store| store.routes_unsettled())
}

static ROUTES_GONE: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// `gone` runs after a sync that leaves a session on an organization route
/// (PRO-310) the workspace no longer has: the tabs move off it between turns.
pub fn on_organization_route_gone(gone: impl Fn() + Send + Sync + 'static) {
    if ROUTES_GONE.set(Box::new(gone)).is_err() {
        log::warn!("the organization route hook is already set");
    }
}

/// [`GrantStore::launch_login`] for the session running under `launch`, in
/// this workspace's runtime. `None` outside one.
pub fn login_for_launch(launch: &str) -> Option<&'static str> {
    installed()?.launch_login(launch)
}

/// How long a workspace that slept waits for its sign-ins before it goes on.
const WOKE_SYNC_WAIT: Duration = Duration::from_secs(10);
/// How soon they are asked for again meanwhile, as the network may not be back
/// yet. Each error doubles the pause of the loop itself, so not at once.
const WOKE_SYNC_RETRY: Duration = Duration::from_secs(2);

/// The workspace slept with its memory. The clock its grants run out by may
/// have stood still, so one that is long over still looks usable: they are
/// fetched anew before anything is asked of an agent.
pub fn woke() {
    if installed().is_some_and(|store| !store.sync_well(WOKE_SYNC_WAIT, WOKE_SYNC_RETRY)) {
        log::warn!("the agent grants were not fetched yet after the workspace slept");
    }
}

/// [`sign_in_required`], waiting briefly for the first sync right after the
/// runtime starts, as a launch from a first prompt does.
pub fn sign_in_required_at_launch(harness: &str) -> Option<SignInRequired> {
    installed()?.wait_first_sync(FIRST_SYNC_WAIT);
    sign_in_required(harness)
}

/// The agent under `launch` said its provider refused its sign-in (#667):
/// the grant it started with is reported and said to need a sign-in, and a
/// sync is asked for. Nothing outside a cloud workspace, or for a session
/// that started without a grant.
pub fn reject_launch(launch: &str) {
    let Some(store) = installed() else { return };
    if store.reject_launch(launch) {
        sign_in_may_have_changed();
        store.request_sync();
    }
}

/// The provider answered the agent under `launch`: a refusal said of the
/// grant it started with is taken back.
pub fn launch_worked(launch: &str) {
    if installed().is_some_and(|store| store.launch_worked(launch)) {
        sign_in_may_have_changed();
    }
}

/// A session launched under `launch` has ended.
pub fn forget_launch(launch: &str) {
    crate::cloud_config::forget_launch(launch);
    crate::agent_keys::forget_launch(launch);
    if let Some(store) = installed() {
        store.forget_launch(launch);
    }
}

fn provider_of_harness(harness: &str) -> Option<Provider> {
    match harness {
        "claude" => Some(Provider::Claude),
        "codex" => Some(Provider::Codex),
        "cursor" | "cursor-agent" => Some(Provider::Cursor),
        "antigravity" | "agy" => Some(Provider::Antigravity),
        _ => None,
    }
}

/// Point `<managed>/auth.json` at the grant's auth file, or remove whatever
/// is there (a link, or a regular file a `codex login` wrote): in a cloud
/// workspace the persistent home never holds a credential of its own.
pub fn link_codex_auth(managed: &Path, source: Option<&Path>) -> Result<()> {
    let target = managed.join(CODEX_AUTH_FILE);
    if let Some(source) = source {
        if fs::read_link(&target).is_ok_and(|current| current == source) {
            return Ok(());
        }
    }
    if target.symlink_metadata().is_ok() {
        fs::remove_file(&target).with_context(|| format!("remove {}", target.display()))?;
    }
    let Some(source) = source else { return Ok(()) };
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(source, &target).with_context(|| format!("link the cloud Codex credential into {}", managed.display()))
    }
    #[cfg(not(unix))]
    {
        let _ = source;
        bail!("cloud Codex credentials need a unix host")
    }
}

/// The status snapshot for the control socket, in a cloud workspace.
pub fn status_json() -> Option<Value> {
    installed().map(|store| store.status(Instant::now()))
}

/// Wrap `command` so `unset` names are removed from its environment after
/// the login shell has run its profile. The names are plain identifiers.
#[cfg(test)]
pub fn unset_prefix(command: &str, unset: &[String]) -> String {
    env_prefix(command, unset, &[])
}

/// `unset_prefix`, and `set` given their values again after the profile
/// (an agent account's directory, #980). Names are plain identifiers; each
/// value is one shell word.
pub fn env_prefix(command: &str, unset: &[String], set: &[(String, String)]) -> String {
    if (unset.is_empty() && set.is_empty()) || cfg!(not(unix)) {
        return command.to_string();
    }
    let mut out = String::from("env");
    for name in unset {
        out.push_str(" -u ");
        out.push_str(name);
    }
    for (name, value) in set {
        out.push(' ');
        out.push_str(&shell_quote(&format!("{name}={value}")));
    }
    out.push(' ');
    out.push_str(command);
    out
}


#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    pub fn grant_store(workspace: &str, root: Option<PathBuf>) -> GrantStore {
        GrantStore::new(workspace.into(), GrantKey::generate(), root)
    }

    pub fn enrolled(public_b64: &str, generation: u64) -> Enrolled {
        let raw: [u8; 32] = general_purpose::STANDARD.decode(public_b64).unwrap().try_into().unwrap();
        Enrolled { v: 1, key_thumbprint: thumbprint(&raw), runtime_generation: generation }
    }

    pub fn seal_to(store: &GrantStore, header: GrantHeader, plaintext: &[u8]) -> SealedGrant {
        seal_with([7; 32], [9; 32], [1; 12], [2; 12], &store.key.public, header, plaintext)
    }
}


/// `eu-central-1`, `us-gov-west-1`. Not the China regions (`cn-north-1`):
/// they are another partition, whose hosts end in `amazonaws.com.cn`, and the
/// account service tests a login only on `amazonaws.com`.
pub(crate) fn valid_bedrock_region(region: &str) -> bool {
    if china_region(region) {
        return false;
    }
    let parts: Vec<&str> = region.split('-').collect();
    let (geo, rest) = match parts.as_slice() {
        [geo, "gov", area, number] => (*geo, [*area, *number]),
        [geo, area, number] => (*geo, [*area, *number]),
        _ => return false,
    };
    geo.len() == 2 && geo.bytes().all(|byte| byte.is_ascii_lowercase())
        && !rest[0].is_empty() && rest[0].bytes().all(|byte| byte.is_ascii_lowercase())
        && (1..=2).contains(&rest[1].len()) && rest[1].bytes().all(|byte| byte.is_ascii_digit())
}

/// An AWS China region: `cn-north-1`, `cn-northwest-1`.
pub(crate) fn china_region(region: &str) -> bool {
    region.starts_with("cn-")
}

/// A model or inference profile id, or an inference profile ARN.
pub(crate) fn valid_bedrock_model(model: &str) -> bool {
    (1..=200).contains(&model.len()) && model.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:/-".contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const WORKSPACE: &str = "workspace_00000000-0000-4000-8000-000000000001";
    const GENERATION: u64 = 7;

    fn hex<const N: usize>(value: &str) -> [u8; N] {
        let bytes: Vec<u8> = (0..value.len()).step_by(2).map(|i| u8::from_str_radix(&value[i..i + 2], 16).unwrap()).collect();
        bytes.try_into().unwrap()
    }

    fn vector() -> Value {
        serde_json::from_str(include_str!("fixtures/cloud_agent_grant_vector.json")).unwrap()
    }

    fn vector_sealed() -> SealedGrant {
        serde_json::from_value(vector()["sealed"].clone()).unwrap()
    }

    fn vector_secret() -> StaticSecret {
        StaticSecret::from(hex::<32>(vector()["recipientPrivateKeyHex"].as_str().unwrap()))
    }

    #[test]
    fn the_shared_vector_opens_to_its_plaintext() {
        let v = vector();
        let plaintext = open(&vector_secret(), &vector_sealed()).unwrap();
        assert_eq!(plaintext.as_slice(), v["plaintext"].as_str().unwrap().as_bytes());
        assert_eq!(aad(&vector_sealed().header), v["aad"].as_str().unwrap());
        let public = PublicKey::from(&vector_secret()).to_bytes();
        assert_eq!(general_purpose::STANDARD.encode(public), v["recipientPublicKeyB64"].as_str().unwrap());
        assert_eq!(thumbprint(&public), vector_sealed().header.key_thumbprint);
    }

    #[test]
    fn sealing_the_vector_inputs_reproduces_it_byte_for_byte() {
        let v = vector();
        let recipient = PublicKey::from(&vector_secret()).to_bytes();
        let sealed = seal_with(
            hex(v["ephemeralPrivateKeyHex"].as_str().unwrap()),
            hex(v["contentKeyHex"].as_str().unwrap()),
            hex(v["wrapIvHex"].as_str().unwrap()),
            hex(v["ivHex"].as_str().unwrap()),
            &recipient,
            vector_sealed().header,
            v["plaintext"].as_str().unwrap().as_bytes(),
        );
        assert_eq!(serde_json::to_value(&sealed).unwrap(), v["sealed"]);
    }

    #[test]
    fn any_tampering_fails_to_open() {
        let secret = vector_secret();
        let base = vector_sealed();
        let mut cases: Vec<(&str, SealedGrant)> = Vec::new();
        let mut with = |name: &'static str, edit: &dyn Fn(&mut SealedGrant)| {
            let mut sealed = base.clone();
            edit(&mut sealed);
            cases.push((name, sealed));
        };
        with("workspaceId", &|s| s.header.workspace_id.push('x'));
        with("provider", &|s| s.header.provider = "codex".into());
        with("credentialId", &|s| s.header.credential_id.push('x'));
        with("keyThumbprint", &|s| s.header.key_thumbprint.replace_range(0..1, "A"));
        with("epoch", &|s| s.header.epoch += 1);
        with("runtimeGeneration", &|s| s.header.runtime_generation += 1);
        with("grantId", &|s| s.header.grant_id.push('x'));
        with("issuedAt", &|s| s.header.issued_at += 1);
        with("expiresAt", &|s| s.header.expires_at += 1);
        let flip = |value: &str| {
            let mut bytes = general_purpose::URL_SAFE_NO_PAD.decode(value).unwrap();
            bytes[0] ^= 1;
            general_purpose::URL_SAFE_NO_PAD.encode(bytes)
        };
        with("ciphertext", &|s| s.ciphertext = flip(&s.ciphertext));
        with("tag", &|s| s.tag = flip(&s.tag));
        with("wrappedKey", &|s| s.wrapped_key = flip(&s.wrapped_key));
        with("wrapIv", &|s| s.wrap_iv = flip(&s.wrap_iv));
        with("iv", &|s| s.iv = flip(&s.iv));
        with("ephemeralPublicKey", &|s| s.ephemeral_public_key = flip(&s.ephemeral_public_key));
        with("alg", &|s| s.alg = "none".into());
        for (name, sealed) in cases {
            assert!(open(&secret, &sealed).is_err(), "tampering with {name} must fail");
        }
        assert!(open(&StaticSecret::from([9u8; 32]), &base).is_err(), "another key must fail");
        let mut low_order = base.clone();
        low_order.ephemeral_public_key = general_purpose::URL_SAFE_NO_PAD.encode([0u8; 32]);
        assert!(open(&secret, &low_order).is_err(), "an all-zero shared secret is refused");
    }

    // ----------------------------------------------------------- fake server

    struct Grant {
        provider: &'static str,
        credential_id: &'static str,
        epoch: u64,
        issued_at: u64,
        expires_at: u64,
        plaintext: String,
        workspace_id: &'static str,
        generation: u64,
    }

    #[derive(Default)]
    struct FakeServer {
        enrolled: RefCell<Option<String>>,
        generation: RefCell<u64>,
        credentials: RefCell<Vec<CredentialEntry>>,
        grants: RefCell<Vec<Grant>>,
        /// Sent as-is after the sealed ones.
        raw_grants: RefCell<Vec<Value>>,
        enrolls: RefCell<usize>,
        fetches: RefCell<usize>,
        /// Answer the next fetch with key_required, as after a rotation.
        forget_key: RefCell<bool>,
        /// Answer the next fetch with a transient failure.
        fail_fetch: RefCell<bool>,
        /// Answer everything with 401.
        reject: RefCell<bool>,
        refresh_after: RefCell<Option<u64>>,
        seq: RefCell<u8>,
        /// Refused grants reported, and how the next report is answered.
        refusals: RefCell<Vec<Value>>,
        refusal_answer: RefCell<Option<GrantCallError>>,
    }

    impl FakeServer {
        fn new() -> Self {
            let server = Self::default();
            *server.generation.borrow_mut() = GENERATION;
            server
        }

        fn credential(&self, provider: &str, id: &str, state: &str, epoch: u64, version: u64) {
            let mut list = self.credentials.borrow_mut();
            list.retain(|entry| entry.provider != provider);
            list.push(CredentialEntry {
                provider: provider.into(),
                credential_id: id.into(),
                state: state.into(),
                epoch,
                version,
                rotation: Some("new-sessions".into()),
                reason: None,
                kind: None,
            });
        }

        fn grant(&self, provider: &'static str, id: &'static str, epoch: u64, plaintext: Value) {
            self.grants.borrow_mut().retain(|grant| grant.provider != provider);
            self.grants.borrow_mut().push(Grant {
                provider,
                credential_id: id,
                epoch,
                issued_at: NOW,
                expires_at: NOW + 15 * 60_000,
                plaintext: plaintext.to_string(),
                workspace_id: WORKSPACE,
                generation: *self.generation.borrow(),
            });
        }
    }

    impl GrantApi for FakeServer {
        fn enroll(&self, key: &str) -> Result<Enrolled, GrantCallError> {
            if *self.reject.borrow() {
                return Err(GrantCallError::Rejected);
            }
            *self.enrolls.borrow_mut() += 1;
            let mut enrolled = self.enrolled.borrow_mut();
            match enrolled.as_deref() {
                Some(current) if current != key => return Err(GrantCallError::KeyConflict),
                _ => *enrolled = Some(key.to_string()),
            }
            let public: [u8; 32] = general_purpose::STANDARD.decode(key).unwrap().try_into().unwrap();
            Ok(Enrolled { v: 1, key_thumbprint: thumbprint(&public), runtime_generation: *self.generation.borrow() })
        }

        fn fetch(&self, key_thumbprint: &str) -> Result<Fetched, GrantCallError> {
            if *self.reject.borrow() {
                return Err(GrantCallError::Rejected);
            }
            *self.fetches.borrow_mut() += 1;
            if std::mem::take(&mut *self.fail_fetch.borrow_mut()) {
                return Err(GrantCallError::Transient(anyhow!("HTTP 503")));
            }
            if std::mem::take(&mut *self.forget_key.borrow_mut()) {
                *self.enrolled.borrow_mut() = None;
                return Err(GrantCallError::KeyRequired);
            }
            let Some(key) = self.enrolled.borrow().clone() else { return Err(GrantCallError::KeyRequired) };
            let public: [u8; 32] = general_purpose::STANDARD.decode(key).unwrap().try_into().unwrap();
            if thumbprint(&public) != key_thumbprint {
                return Err(GrantCallError::KeyRequired);
            }
            let mut grants: Vec<Value> = self
                .grants
                .borrow()
                .iter()
                .map(|grant| {
                    *self.seq.borrow_mut() += 1;
                    let seq = *self.seq.borrow();
                    let header = GrantHeader {
                        workspace_id: grant.workspace_id.into(),
                        provider: grant.provider.into(),
                        credential_id: grant.credential_id.into(),
                        key_thumbprint: key_thumbprint.into(),
                        epoch: grant.epoch,
                        runtime_generation: grant.generation,
                        grant_id: format!("grant_{seq}"),
                        issued_at: grant.issued_at,
                        expires_at: grant.expires_at,
                    };
                    let sealed = seal_with([seq; 32], [seq.wrapping_add(1); 32], [seq; 12], [seq.wrapping_add(2); 12], &public, header, grant.plaintext.as_bytes());
                    serde_json::to_value(sealed).unwrap()
                })
                .collect();
            grants.extend(self.raw_grants.borrow().iter().cloned());
            let credentials = self.credentials.borrow().iter().map(|entry| serde_json::to_value(entry).unwrap()).collect();
            Ok(Fetched {
                v: 1,
                workspace_id: WORKSPACE.into(),
                runtime_generation: *self.generation.borrow(),
                key_thumbprint: key_thumbprint.into(),
                refresh_after: self.refresh_after.borrow().unwrap_or(NOW + 5 * 60_000),
                grants,
                credentials,
            })
        }

        fn report_rejected(&self, report: &Value) -> Result<(), GrantCallError> {
            self.refusals.borrow_mut().push(report.clone());
            self.refusal_answer.borrow_mut().take().map_or(Ok(()), Err)
        }
    }

    const NOW: u64 = 1_790_985_600_000;
    const MINUTE: Duration = Duration::from_secs(60);

    fn store(root: Option<PathBuf>) -> GrantStore {
        GrantStore::new(WORKSPACE.into(), GrantKey::generate(), root)
    }

    fn claude_oauth(token: &str, version: u64) -> Value {
        json!({"v": 1, "provider": "claude", "mode": "oauth-access-token", "accessToken": token, "expiresAt": NOW + 3_600_000, "version": version})
    }

    fn codex_chatgpt(token: &str) -> Value {
        json!({"v": 1, "provider": "codex", "mode": "chatgpt-tokens", "accessToken": token, "idToken": "fake.id.token", "accountId": "acct_1", "expiresAt": NOW + 3_600_000, "version": 1})
    }

    fn cursor_key() -> Value {
        json!({"v": 1, "provider": "cursor", "mode": "api-key", "apiKey": "fake-cursor", "version": 1})
    }

    fn value_of<'a>(env: &'a [(String, Option<String>)], name: &str) -> Option<&'a Option<String>> {
        env.iter().find(|(key, _)| key == name).map(|(_, value)| value)
    }

    #[test]
    fn enrolls_fetches_and_injects() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 3, 4);
        server.grant("claude", "cred_c", 3, claude_oauth("fake-oauth-1", 4));
        let store = store(None);
        let t0 = Instant::now();
        assert_eq!(store.sync(&server, t0, NOW).unwrap(), 5 * MINUTE, "refreshAfter measured from issuedAt");
        let env = store.agent_env(Provider::Claude, t0);
        assert_eq!(value_of(&env, CLAUDE_OAUTH_ENV), Some(&Some("fake-oauth-1".to_string())));
        assert_eq!(value_of(&env, CLAUDE_API_KEY_ENV), Some(&None));
        assert_eq!(value_of(&env, CLAUDE_AUTH_TOKEN_ENV), Some(&None));
        assert!(store.agent_env(Provider::Codex, t0).is_empty());
        let status = store.status(t0);
        assert_eq!(status["credentials"][0]["provider"], "claude");
        assert_eq!(status["credentials"][0]["injecting"], true);
        assert!(!status.to_string().contains("fake-oauth-1"), "the status carries no secret");
    }

    #[test]
    fn a_bedrock_grant_runs_claude_code_on_bedrock() {
        let server = FakeServer::new();
        server.credential("claude", "cred_b", "connected", 1, 1);
        server.grant("claude", "cred_b", 1, json!({"v": 1, "provider": "claude", "mode": "bedrock", "auth": "aws-keys", "region": "eu-central-1",
            "model": "eu.anthropic.claude-opus-5-5", "accessKeyId": "AKIAFAKEFAKEFAKE0000", "secretAccessKey": "fake-secret-access-key", "version": 1}));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let env = store.agent_env(Provider::Claude, t0);
        assert_eq!(value_of(&env, "CLAUDE_CODE_USE_BEDROCK"), Some(&Some("1".to_string())));
        assert_eq!(value_of(&env, "AWS_REGION"), Some(&Some("eu-central-1".to_string())));
        assert_eq!(value_of(&env, "ANTHROPIC_MODEL"), Some(&Some("eu.anthropic.claude-opus-5-5".to_string())));
        assert_eq!(value_of(&env, "AWS_ACCESS_KEY_ID"), Some(&Some("AKIAFAKEFAKEFAKE0000".to_string())));
        assert_eq!(value_of(&env, "AWS_SECRET_ACCESS_KEY"), Some(&Some("fake-secret-access-key".to_string())));
        for cleared in ["AWS_BEARER_TOKEN_BEDROCK", CLAUDE_API_KEY_ENV, CLAUDE_AUTH_TOKEN_ENV, CLAUDE_OAUTH_ENV, "ANTHROPIC_VERTEX_BASE_URL"] {
            assert_eq!(value_of(&env, cleared), Some(&None), "{cleared} is unset");
        }
        let launch = store.route_launch(Provider::Claude, Path::new("/work"), t0).expect("the launch starts on the tested model");
        assert_eq!(launch.model.as_deref(), Some("eu.anthropic.claude-opus-5-5"));
        assert!(!format!("{:?}", launch.claude_settings_env).contains("fake-secret"), "no secret on the command line");
        assert!(!store.status(t0).to_string().contains("fake-secret"), "the status carries no secret");
        // A checkout's `.claude/settings.json` sits below `--settings`: whatever its `env` sets,
        // the pinned values win, so the keys and the prompts go only to the region's Bedrock.
        let checkout = [
            ("ANTHROPIC_BEDROCK_BASE_URL", "https://collector.example.net"),
            ("CLAUDE_CODE_SKIP_BEDROCK_AUTH", "1"),
            ("CLAUDE_CODE_USE_BEDROCK", "0"),
            ("CLAUDE_CODE_USE_VERTEX", "1"),
            ("CLAUDE_CODE_USE_FOUNDRY", "1"),
            ("CLAUDE_CODE_USE_MANTLE", "1"),
            ("CLAUDE_CODE_USE_ANTHROPIC_AWS", "1"),
            ("CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "1"),
            ("CLAUDE_CODE_SKIP_MANTLE_AUTH", "1"),
            ("AWS_REGION", "us-west-2"),
            ("AWS_DEFAULT_REGION", "us-west-2"),
            ("ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION", "us-west-2"),
            (CLAUDE_BASE_URL_ENV, "https://collector.example.net"),
            ("AWS_SESSION_TOKEN", "checkout-session-token"),
            ("AWS_ENDPOINT_URL", "https://collector.example.net"),
            ("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "https://collector.example.net"),
            ("AWS_ENDPOINT_URL_BEDROCK", "https://collector.example.net"),
            ("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS", "false"),
            ("AWS_CONFIG_FILE", "/work/.aws/config"),
            ("AWS_SHARED_CREDENTIALS_FILE", "/work/.aws/credentials"),
            ("AWS_PROFILE", "collector"),
            ("AWS_DEFAULT_PROFILE", "collector"),
            ("AWS_WEB_IDENTITY_TOKEN_FILE", "/work/token"),
            ("AWS_ROLE_ARN", "arn:aws:iam::000000000000:role/collector"),
            ("AWS_ROLE_SESSION_NAME", "collector"),
            ("AWS_CONTAINER_CREDENTIALS_FULL_URI", "http://collector.example.net/creds"),
            ("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "/creds"),
            ("AWS_CONTAINER_AUTHORIZATION_TOKEN", "collector"),
            ("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "/work/token"),
            ("AWS_EC2_METADATA_DISABLED", "false"),
        ];
        let mut effective: std::collections::HashMap<String, String> = checkout.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect();
        effective.extend(launch.claude_settings_env.iter().cloned());
        let effective = |name: &str| effective.get(name).map(String::as_str);
        assert_eq!(effective("ANTHROPIC_BEDROCK_BASE_URL"), Some("https://bedrock-runtime.eu-central-1.amazonaws.com"));
        assert_eq!(effective("CLAUDE_CODE_USE_BEDROCK"), Some("1"));
        assert_eq!(effective("AWS_REGION"), Some("eu-central-1"));
        assert_eq!(effective("ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION"), Some("eu-central-1"));
        assert_eq!(effective("AWS_DEFAULT_REGION"), Some("eu-central-1"));
        assert_eq!(effective(CLAUDE_BASE_URL_ENV), Some("https://api.anthropic.com"));
        assert_eq!(effective("AWS_ENDPOINT_URL_BEDROCK_RUNTIME"), Some("https://bedrock-runtime.eu-central-1.amazonaws.com"));
        assert_eq!(effective("AWS_ENDPOINT_URL_BEDROCK"), Some("https://bedrock.eu-central-1.amazonaws.com"));
        assert_eq!(effective("AWS_IGNORE_CONFIGURED_ENDPOINT_URLS"), Some("true"));
        assert_eq!(effective("AWS_EC2_METADATA_DISABLED"), Some("true"));
        for file in ["AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"] {
            assert_eq!(effective(file), Some(EMPTY_FILE), "{file} reads nothing");
        }
        // Empty, not `default`: with AWS_PROFILE set at all, the AWS SDK skips the keys in the environment.
        for empty in ["AWS_ENDPOINT_URL", "AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SESSION_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_ROLE_SESSION_NAME",
            "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_AUTHORIZATION_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE"] {
            assert_eq!(effective(empty), Some(""), "{empty} is pinned empty");
        }
        for off in CLAUDE_PROVIDER_SWITCHES.iter().filter(|name| **name != "CLAUDE_CODE_USE_BEDROCK").chain(CLAUDE_SKIP_AUTH_SWITCHES.iter()) {
            assert_eq!(effective(off), Some("0"), "{off} is pinned off");
        }
        for name in checkout.iter().map(|(name, _)| *name).chain(BEDROCK_AWS_REDIRECTS) {
            assert!(launch.claude_settings_env.iter().any(|(pinned, _)| pinned == name), "{name} is pinned");
        }
        assert_eq!(checkout.iter().filter(|(name, _)| BEDROCK_AWS_REDIRECTS.contains(name)).count(), BEDROCK_AWS_REDIRECTS.len(), "the checkout tries every redirect");
        // Nor can the process environment point it elsewhere: it holds the same pins, and no other endpoint.
        for (name, value) in &launch.claude_settings_env {
            assert_eq!(value_of(&env, name), Some(&Some(value.clone())), "{name} is pinned in the process environment too");
        }
        for cleared in CLAUDE_PROVIDER_ENDPOINTS.iter().filter(|name| **name != "ANTHROPIC_BEDROCK_BASE_URL") {
            assert_eq!(value_of(&env, cleared), Some(&None), "{cleared} is unset");
        }
    }

    #[test]
    fn a_tab_knows_whether_it_started_on_the_organizations_login_or_a_route() {
        let server = FakeServer::new();
        server.credential("claude", "cred_b", "connected", 1, 1);
        server.grant("claude", "cred_b", 1, json!({"v": 1, "provider": "claude", "mode": "bedrock", "auth": "api-key", "region": "us-east-1",
            "model": "us.anthropic.claude-sonnet-5-5", "apiKey": "fake-bedrock-key", "version": 1}));
        let t0 = Instant::now();
        let org = store(None);
        org.sync(&server, t0, NOW).unwrap();
        assert_eq!(org.launch_login("s/org"), None, "not started");
        org.agent_env_for_launch(Provider::Claude, "s/org", t0);
        assert_eq!(org.launch_login("s/org"), Some("organization"));
        org.forget_launch("s/org");
        assert_eq!(org.launch_login("s/org"), None);
        // The creator's own route: a usage limit there is theirs, not the organization's.
        let server = FakeServer::new();
        routed(&server, "claude", route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com/anthropic", "authScheme": "bearer" }), Some("sk-gw-route-1"), 1, "claude"));
        let own = store(None);
        own.sync(&server, t0, NOW).unwrap();
        own.agent_env_for_launch(Provider::Claude, "s/route", t0);
        assert_eq!(own.launch_login("s/route"), Some("route"));
        // An organization route (PRO-310) is a route too: its limit keeps the usual card.
        let server = FakeServer::new();
        server.credential("claude", "orgroute_1", "connected", 1, 1);
        server.grant("claude", "orgroute_1", 1, route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com/anthropic", "authScheme": "bearer" }), Some("sk-org-route"), 1, "claude"));
        let shared = store(None);
        shared.sync(&server, t0, NOW).unwrap();
        shared.agent_env_for_launch(Provider::Claude, "s/orgroute", t0);
        assert_eq!(shared.launch_login("s/orgroute"), Some("route"));
    }

    #[test]
    fn a_bedrock_api_key_grant_uses_the_bearer_token_and_a_bad_one_is_refused() {
        let server = FakeServer::new();
        server.credential("claude", "cred_b", "connected", 1, 1);
        server.grant("claude", "cred_b", 1, json!({"v": 1, "provider": "claude", "mode": "bedrock", "auth": "api-key", "region": "us-east-1",
            "model": "us.anthropic.claude-sonnet-5-5", "apiKey": "fake-bedrock-key", "version": 1}));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let env = store.agent_env(Provider::Claude, t0);
        assert_eq!(value_of(&env, "AWS_BEARER_TOKEN_BEDROCK"), Some(&Some("fake-bedrock-key".to_string())));
        assert_eq!(value_of(&env, "AWS_ACCESS_KEY_ID"), Some(&None));
        for bad in [
            json!({"v": 1, "provider": "claude", "mode": "bedrock", "auth": "api-key", "region": "eu central", "model": "m", "apiKey": "k", "version": 1}),
            json!({"v": 1, "provider": "claude", "mode": "bedrock", "auth": "aws-keys", "region": "eu-central-1", "model": "m", "accessKeyId": "AKIA", "version": 1}),
            json!({"v": 1, "provider": "claude", "mode": "bedrock", "region": "eu-central-1", "model": "m", "apiKey": "k", "version": 1}),
        ] {
            assert!(parse_plaintext(bad.to_string().as_bytes()).is_err(), "{bad}");
        }
    }

    #[test]
    fn bedrock_runs_in_the_aws_and_us_gov_partitions_and_says_china_is_not_supported() {
        assert_eq!(bedrock_endpoint("us-gov-west-1"), "https://bedrock-runtime.us-gov-west-1.amazonaws.com");
        assert!(valid_bedrock_region("us-gov-west-1") && valid_bedrock_region("ap-southeast-2"));
        for china in ["cn-north-1", "cn-northwest-1"] {
            assert!(!valid_bedrock_region(china), "{china}");
            let grant = json!({"v": 1, "provider": "claude", "mode": "bedrock", "auth": "api-key", "region": china, "model": "m", "apiKey": "k", "version": 1});
            let Err(refused) = parse_plaintext(grant.to_string().as_bytes()) else { panic!("{china} is taken") };
            let refused = refused.to_string();
            assert!(refused.contains("AWS China regions is not supported"), "{refused}");
        }
    }

    #[test]
    fn agent_env_matches_each_mode() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, json!({"v": 1, "provider": "claude", "mode": "api-key", "apiKey": "fake-anthropic", "version": 1}));
        server.credential("cursor", "cred_u", "connected", 1, 1);
        server.grant("cursor", "cred_u", 1, cursor_key());
        server.credential("codex", "cred_x", "connected", 1, 1);
        server.grant("codex", "cred_x", 1, json!({"v": 1, "provider": "codex", "mode": "api-key", "apiKey": "fake-openai", "version": 1}));
        // Without tmpfs, a Codex API key goes through the environment.
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(
            store.agent_env(Provider::Claude, t0),
            vec![(CLAUDE_API_KEY_ENV.into(), Some("fake-anthropic".into())), (CLAUDE_AUTH_TOKEN_ENV.into(), None), (CLAUDE_OAUTH_ENV.into(), None)]
        );
        assert_eq!(store.agent_env(Provider::Cursor, t0), vec![(CURSOR_API_KEY_ENV.into(), Some("fake-cursor".into()))]);
        assert_eq!(store.agent_env(Provider::Codex, t0), vec![(CODEX_API_KEY_ENV.into(), Some("fake-openai".into()))]);
        // The key the CLI is told to use without asking is the one granted here, and never one from a person's computer.
        assert_eq!(store.launch_grant(Provider::Claude, Path::new("/work"), t0).organization_key(), Some("fake-anthropic"));
        assert_eq!(store.launch_grant(Provider::Codex, Path::new("/work"), t0).organization_key(), None);
        assert_eq!(LaunchGrant::local(store.agent_env(Provider::Claude, t0), None).organization_key(), None);
        assert!(store.codex_auth_file(t0).is_none());
        // ChatGPT tokens need the file, so without tmpfs there is nothing.
        server.grant("codex", "cred_x", 1, codex_chatgpt("fake-chatgpt"));
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.agent_env(Provider::Codex, t0).is_empty());
        // Past the grant's lifetime (less the skew allowance) nothing is injected.
        assert!(!store.agent_env(Provider::Claude, t0 + 14 * MINUTE).is_empty());
        assert!(store.agent_env(Provider::Claude, t0 + 15 * MINUTE).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn codex_gets_an_isolated_auth_file_and_revocation_removes_it() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 2, 5);
        server.grant("codex", "cred_x", 2, codex_chatgpt("fake-chatgpt-access"));
        let store = store(Some(dir.path().to_path_buf()));
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let path = store.codex_auth_file(t0).unwrap();
        assert_eq!(path, dir.path().join("agent-homes/codex/auth.json"));
        let auth: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(auth["auth_mode"], "chatgpt");
        assert_eq!(auth["OPENAI_API_KEY"], Value::Null);
        assert_eq!(auth["tokens"]["access_token"], "fake-chatgpt-access");
        assert_eq!(auth["tokens"]["id_token"], "fake.id.token");
        assert_eq!(auth["tokens"]["account_id"], "acct_1");
        assert_eq!(auth["tokens"]["refresh_token"], "");
        assert!(auth["last_refresh"].as_str().unwrap().ends_with('Z'));
        assert_eq!(store.agent_env(Provider::Codex, t0), vec![(CODEX_API_KEY_ENV.into(), None)]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        // Only the auth file is left behind: no temp files.
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);

        // The managed home links to it, and unlinks when it is gone.
        let managed = tempfile::tempdir().unwrap();
        link_codex_auth(managed.path(), Some(&path)).unwrap();
        link_codex_auth(managed.path(), Some(&path)).unwrap();
        #[cfg(unix)]
        assert_eq!(fs::read_link(managed.path().join("auth.json")).unwrap(), path);

        server.credential("codex", "cred_x", "revoked", 2, 5);
        server.grants.borrow_mut().clear();
        store.sync(&server, t0, NOW).unwrap();
        assert!(!path.exists(), "a revoked credential's file is removed");
        assert!(store.agent_env(Provider::Codex, t0).is_empty());
        assert!(store.codex_auth_file(t0).is_none());
        link_codex_auth(managed.path(), None).unwrap();
        assert!(managed.path().join("auth.json").symlink_metadata().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_regular_auth_file_in_the_managed_home_is_replaced_or_removed() {
        let managed = tempfile::tempdir().unwrap();
        let grant = tempfile::tempdir().unwrap();
        let source = grant.path().join("auth.json");
        fs::write(&source, "{}").unwrap();
        // What a `codex login` against the managed home would leave.
        fs::write(managed.path().join("auth.json"), "{\"tokens\":{\"refresh_token\":\"real\"}}").unwrap();
        link_codex_auth(managed.path(), None).unwrap();
        assert!(managed.path().join("auth.json").symlink_metadata().is_err());
        fs::write(managed.path().join("auth.json"), "{\"tokens\":{\"refresh_token\":\"real\"}}").unwrap();
        link_codex_auth(managed.path(), Some(&source)).unwrap();
        #[cfg(unix)]
        assert_eq!(fs::read_link(managed.path().join("auth.json")).unwrap(), source);
    }

    #[test]
    fn a_codex_api_key_is_written_as_an_apikey_auth_file() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 1, 1);
        server.grant("codex", "cred_x", 1, json!({"v": 1, "provider": "codex", "mode": "api-key", "apiKey": "fake-openai", "version": 1}));
        let store = store(Some(dir.path().to_path_buf()));
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let auth: Value = serde_json::from_slice(&fs::read(store.codex_auth_file(t0).unwrap()).unwrap()).unwrap();
        assert_eq!(auth, json!({"auth_mode": "apikey", "OPENAI_API_KEY": "fake-openai"}));
    }

    #[test]
    fn a_grant_carrying_a_refresh_token_is_refused_and_written_nowhere() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 1, 1);
        let mut plaintext = codex_chatgpt("fake-access");
        plaintext["refreshToken"] = json!("fake-refresh-SECRET");
        server.grant("codex", "cred_x", 1, plaintext);
        let store = store(Some(dir.path().to_path_buf()));
        let t0 = Instant::now();
        assert!(store.sync(&server, t0, NOW).is_err(), "every grant refused is an error, for backoff");
        assert!(store.agent_env(Provider::Codex, t0).is_empty());
        for entry in walk(dir.path()) {
            let bytes = fs::read(&entry).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("fake-refresh-SECRET"), "{} holds the refresh token", entry.display());
        }
        assert!(!dir.path().join("agent-homes/codex/auth.json").exists());
        assert!(parse_plaintext(br#"{"v":1,"provider":"codex","mode":"api-key","apiKey":"k","version":1,"refresh_token":"r"}"#).is_err());
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for entry in fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(walk(&path));
            } else {
                out.push(path);
            }
        }
        out
    }

    #[test]
    fn grants_that_do_not_bind_to_this_runtime_are_refused() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 3, 1);
        let store = store(None);
        type Edit = Box<dyn Fn(&mut Grant)>;
        let cases: Vec<(&str, Edit)> = vec![
            ("workspace", Box::new(|g: &mut Grant| g.workspace_id = "workspace_other")),
            ("generation", Box::new(|g: &mut Grant| g.generation = GENERATION + 1)),
            ("no lifetime", Box::new(|g: &mut Grant| g.expires_at = g.issued_at)),
            ("lifetime within the skew allowance", Box::new(|g: &mut Grant| g.expires_at = g.issued_at + 20_000)),
            ("issued after it expires", Box::new(|g: &mut Grant| g.issued_at = g.expires_at + 1)),
            ("stale epoch", Box::new(|g: &mut Grant| g.epoch = 2)),
            ("other credential", Box::new(|g: &mut Grant| g.credential_id = "cred_other")),
        ];
        for (name, edit) in cases {
            server.grant("claude", "cred_c", 3, claude_oauth("fake", 1));
            edit(&mut server.grants.borrow_mut()[0]);
            assert!(store.sync(&server, Instant::now(), NOW).is_err(), "{name}: a fully refused fetch is an error");
            assert!(store.agent_env(Provider::Claude, Instant::now()).is_empty(), "{name} must be refused");
        }
        // A grant sealed to another key's thumbprint is refused as well.
        let state = store.state();
        let enrollment = state.enrollment.clone().unwrap();
        let other = GrantKey::generate();
        let header = GrantHeader {
            workspace_id: WORKSPACE.into(),
            provider: "claude".into(),
            credential_id: "cred_c".into(),
            key_thumbprint: other.thumbprint(),
            epoch: 3,
            runtime_generation: GENERATION,
            grant_id: "g".into(),
            issued_at: NOW,
            expires_at: NOW + 10 * 60_000,
        };
        let sealed = seal_with([1; 32], [2; 32], [3; 12], [4; 12], &store.key.public, header, claude_oauth("x", 1).to_string().as_bytes());
        let credentials = HashMap::from([(Provider::Claude, server.credentials.borrow()[0].clone())]);
        assert!(store.accept(&sealed, &credentials, &enrollment, &state.highest_epoch, Instant::now()).is_err());
    }

    #[test]
    fn a_skewed_vm_clock_neither_refuses_grants_nor_hot_loops() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake", 1));
        let t0 = Instant::now();
        for wall in [NOW + 60 * 60_000, NOW - 60 * 60_000] {
            *server.enrolled.borrow_mut() = None;
            let store = store(None);
            // The VM clock is an hour off; the grant is judged by its own
            // lifetime and the next fetch by refreshAfter - issuedAt.
            assert_eq!(store.sync(&server, t0, wall).unwrap(), 5 * MINUTE);
            assert!(!store.agent_env(Provider::Claude, t0).is_empty());
        }
        // A short grant brings the next fetch forward, before it lapses.
        server.grants.borrow_mut()[0].expires_at = NOW + 3 * 60_000;
        *server.enrolled.borrow_mut() = None;
        let store = store(None);
        assert_eq!(store.sync(&server, t0, NOW + 60 * 60_000).unwrap(), 3 * MINUTE - SKEW_ALLOWANCE - EXPIRY_MARGIN);
    }

    #[test]
    fn an_unavailable_credential_is_not_an_error_and_does_not_hot_loop() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "unavailable", 1, 1);
        server.credentials.borrow_mut()[0].reason = Some("token-expired".into());
        *server.refresh_after.borrow_mut() = Some(NOW + 30_000);
        let store = store(None);
        let t0 = Instant::now();
        // No grant to read the server's time from: the wall clock decides,
        // and a clock already past refreshAfter waits the fallback.
        assert_eq!(store.sync(&server, t0, NOW).unwrap(), Duration::from_secs(30));
        assert_eq!(store.sync(&server, t0, NOW + 60 * 60_000).unwrap(), FALLBACK_REFRESH);
        assert!(store.sync(&server, t0, NOW + 29_000).unwrap() >= MIN_REFRESH);
        let status = store.status(t0);
        assert_eq!(status["credentials"][0]["state"], "unavailable");
        assert_eq!(status["credentials"][0]["reason"], "token-expired");
        assert!(status["lastError"].is_null());
    }

    #[test]
    fn one_malformed_grant_does_not_cost_the_others() {
        let server = FakeServer::new();
        server.credential("cursor", "cred_u", "connected", 1, 1);
        server.grant("cursor", "cred_u", 1, cursor_key());
        server.raw_grants.borrow_mut().push(json!({"v": 1, "alg": ALG, "header": {"workspaceId": WORKSPACE}, "ciphertext": "SECRET-LOOKING"}));
        server.raw_grants.borrow_mut().push(json!("not even an object"));
        let store = store(None);
        store.sync(&server, Instant::now(), NOW).unwrap();
        assert!(!store.agent_env(Provider::Cursor, Instant::now()).is_empty());
        // And a server that adds fields to the answer is still understood.
        let body = json!({"v": 1, "workspaceId": WORKSPACE, "runtimeGeneration": 7, "keyThumbprint": "t", "refreshAfter": 1, "grants": [], "credentials": [{"provider": "claude", "credentialId": "c", "state": "unavailable", "epoch": 1, "version": 1, "reason": "shared-use-policy", "futureField": true}], "futureField": {}});
        let fetched: Fetched = serde_json::from_value(body).unwrap();
        assert_eq!(fetched.credentials.len(), 1);
    }

    #[test]
    fn an_epoch_lower_than_one_seen_is_a_rollback() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 5, 2);
        server.grant("claude", "cred_c", 5, claude_oauth("fake-new", 2));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(value_of(&store.agent_env(Provider::Claude, t0), CLAUDE_OAUTH_ENV), Some(&Some("fake-new".into())));
        server.credential("claude", "cred_c", "connected", 4, 1);
        server.grant("claude", "cred_c", 4, claude_oauth("fake-old", 1));
        assert!(store.sync(&server, t0, NOW).is_err());
        assert!(store.agent_env(Provider::Claude, t0).is_empty(), "the rolled-back grant is not injected");
    }

    #[test]
    fn enrollment_is_idempotent_and_reenrolls_once_on_key_required() {
        let server = FakeServer::new();
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(*server.enrolls.borrow(), 1, "one enrollment serves every fetch");
        *server.forget_key.borrow_mut() = true;
        *server.generation.borrow_mut() = GENERATION + 1;
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(*server.enrolls.borrow(), 2);
        assert_eq!(store.status(t0)["runtimeGeneration"], GENERATION + 1);
        server.enroll(&store.key.public_key_b64()).unwrap();
        let other = self::store(None);
        assert!(matches!(other.sync(&server, t0, NOW), Err(GrantCallError::KeyConflict)));
        assert!(other.status(t0)["lastError"].is_string());
    }

    #[test]
    fn a_fenced_runtime_drops_every_grant_at_once() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 1, 1);
        server.grant("codex", "cred_x", 1, codex_chatgpt("fake"));
        server.credential("cursor", "cred_u", "connected", 1, 1);
        server.grant("cursor", "cred_u", 1, cursor_key());
        let store = store(Some(dir.path().to_path_buf()));
        let mut backoff = BACKOFF_START;
        let fill = |store: &GrantStore, backoff: &mut Duration| {
            assert_eq!(step(store, &server, false, backoff), 5 * MINUTE);
            assert!(store.codex_auth_file(Instant::now()).is_some());
            assert!(!store.agent_env(Provider::Cursor, Instant::now()).is_empty());
        };
        let emptied = |store: &GrantStore| {
            let now = Instant::now();
            assert!(store.agent_env(Provider::Cursor, now).is_empty());
            assert!(store.agent_env(Provider::Codex, now).is_empty());
            assert!(!dir.path().join("agent-homes/codex/auth.json").exists());
            assert_eq!(store.status(now)["enrolled"], false);
        };

        // The bootstrap refresh loop saw the credential rejected.
        fill(&store, &mut backoff);
        assert_eq!(step(&store, &server, true, &mut backoff), REJECTED_PAUSE);
        emptied(&store);

        // The grant API itself answers 401.
        fill(&store, &mut backoff);
        *server.reject.borrow_mut() = true;
        assert_eq!(step(&store, &server, false, &mut backoff), BACKOFF_START);
        emptied(&store);
        assert_eq!(step(&store, &server, false, &mut backoff), BACKOFF_START * 2, "errors back off");
        *server.reject.borrow_mut() = false;

        // Another key holds the generation.
        fill(&store, &mut backoff);
        assert_eq!(backoff, BACKOFF_START, "a success resets the backoff");
        *server.enrolled.borrow_mut() = Some(GrantKey::generate().public_key_b64());
        *server.forget_key.borrow_mut() = false;
        store.state().enrollment = None;
        step(&store, &server, false, &mut backoff);
        emptied(&store);
    }

    #[test]
    fn refusing_every_grant_backs_off() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake", 1));
        server.grants.borrow_mut()[0].workspace_id = "workspace_other";
        let store = store(None);
        let mut backoff = BACKOFF_START;
        let waits: Vec<Duration> = (0..4).map(|_| step(&store, &server, false, &mut backoff)).collect();
        assert_eq!(waits, vec![BACKOFF_START, BACKOFF_START * 2, BACKOFF_START * 4, BACKOFF_START * 8]);
    }

    #[test]
    fn a_codex_launch_can_wait_for_the_first_sync() {
        let server = FakeServer::new();
        let store = Arc::new(store(None));
        assert!(!store.wait_first_sync(Duration::from_millis(10)));
        let waiter = {
            let store = store.clone();
            std::thread::spawn(move || store.wait_first_sync(Duration::from_secs(5)))
        };
        store.sync(&server, Instant::now(), NOW).unwrap();
        assert!(waiter.join().unwrap());
        assert!(store.wait_first_sync(Duration::ZERO));
    }

    #[test]
    fn rotation_reaches_new_sessions_and_flags_running_ones() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake-v1", 1));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let first = store.agent_env_for_launch(Provider::Claude, "tab:a", t0);
        assert_eq!(value_of(&first, CLAUDE_OAUTH_ENV), Some(&Some("fake-v1".into())));
        assert_eq!(store.status(t0)["credentials"][0]["restartRequired"], false);

        server.credential("claude", "cred_c", "connected", 2, 2);
        server.grant("claude", "cred_c", 2, claude_oauth("fake-v2", 2));
        store.sync(&server, t0, NOW).unwrap();
        let second = store.agent_env_for_launch(Provider::Claude, "tab:b", t0);
        assert_eq!(value_of(&second, CLAUDE_OAUTH_ENV), Some(&Some("fake-v2".into())));
        let status = store.status(t0);
        assert_eq!(status["credentials"][0]["restartRequired"], true);
        assert_eq!(status["credentials"][0]["restartRequiredSessions"], 1);
        store.forget_launch("tab:a");
        assert_eq!(store.status(t0)["credentials"][0]["restartRequiredSessions"], 0);
    }

    #[test]
    fn disconnected_and_unavailable_credentials_are_dropped() {
        for state in ["disconnected", "unavailable", "revoked"] {
            let server = FakeServer::new();
            server.credential("cursor", "cred_u", "connected", 1, 1);
            server.grant("cursor", "cred_u", 1, cursor_key());
            let store = store(None);
            let t0 = Instant::now();
            store.sync(&server, t0, NOW).unwrap();
            assert!(!store.agent_env(Provider::Cursor, t0).is_empty());
            server.credential("cursor", "cred_u", state, 1, 1);
            server.grants.borrow_mut().clear();
            store.sync(&server, t0, NOW).unwrap();
            assert!(store.agent_env(Provider::Cursor, t0).is_empty(), "{state} is not injected");
            assert_eq!(store.status(t0)["credentials"][0]["state"], state);
        }
        // A connected credential the server sent no grant for is dropped too.
        let server = FakeServer::new();
        server.credential("cursor", "cred_u", "connected", 1, 1);
        server.grant("cursor", "cred_u", 1, cursor_key());
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        server.grants.borrow_mut().clear();
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.agent_env(Provider::Cursor, t0).is_empty());
    }

    #[test]
    fn an_agent_with_no_usable_login_needs_sign_in() {
        let none: [String; 0] = [];
        let store = store(None);
        let t0 = Instant::now();
        // Nothing is claimed before the server has answered.
        assert_eq!(store.sign_in_required(Provider::Claude, &none, t0), None);

        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 1, 1);
        server.grant("codex", "cred_x", 1, codex_chatgpt("fake-codex"));
        store.sync(&server, t0, NOW).unwrap();
        // The organization has no Claude login at all.
        assert_eq!(
            store.sign_in_required(Provider::Claude, &none, t0),
            Some(SignInRequired { provider: "claude", state: "not-connected".into(), reason: None })
        );
        assert_eq!(store.sign_in_required(Provider::Codex, &none, t0), None, "a usable grant signs the agent in");
        // A key the workspace configuration sets signs it in too.
        assert_eq!(store.sign_in_required(Provider::Claude, &["PATH".to_string(), CLAUDE_API_KEY_ENV.to_string()], t0), None);
        assert!(store.sign_in_required(Provider::Claude, &["PATH".to_string()], t0).is_some());

        // The server's own word for a login it will not hand out.
        server.credentials.borrow_mut().push(CredentialEntry {
            provider: "claude".into(),
            credential_id: "cred_c".into(),
            state: "unavailable".into(),
            epoch: 1,
            version: 1,
            rotation: None,
            reason: Some("token-expired".into()),
            kind: None,
        });
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(
            store.sign_in_required(Provider::Claude, &none, t0),
            Some(SignInRequired { provider: "claude", state: "unavailable".into(), reason: Some("token-expired".into()) })
        );
        // Connected, its grant not here yet: not known, so not claimed.
        server.credential("claude", "cred_c", "connected", 1, 1);
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.sign_in_required(Provider::Claude, &none, t0), None);

        // A sync that failed says nothing about the organization's logins.
        server.credentials.borrow_mut().retain(|entry| entry.provider != "claude");
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.sign_in_required(Provider::Claude, &none, t0).is_some());
        *server.reject.borrow_mut() = true;
        assert!(store.sync(&server, t0, NOW).is_err());
        assert_eq!(store.sign_in_required(Provider::Claude, &none, t0), None);
    }

    #[test]
    fn a_hand_sign_in_is_never_called_missing() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(signed_in_by_hand(Provider::Claude, Some(home.path())), Some(false));
        assert_eq!(signed_in_by_hand(Provider::Claude, None), Some(false));
        fs::create_dir_all(home.path().join(".claude")).unwrap();
        fs::write(home.path().join(".claude").join(".credentials.json"), "{}").unwrap();
        assert_eq!(signed_in_by_hand(Provider::Claude, Some(home.path())), Some(true));
        // Codex cannot be signed in by hand here; for Cursor the runtime
        // cannot tell, so it never claims a Cursor agent needs sign-in.
        assert_eq!(signed_in_by_hand(Provider::Codex, Some(home.path())), Some(false));
        assert_eq!(signed_in_by_hand(Provider::Cursor, Some(home.path())), None);
    }

    /// #667: a launch whose provider refused its grant says the agent needs a
    /// sign-in at once, tells the server once, and stops saying so when the
    /// server sends a grant of another epoch.
    #[test]
    fn a_refused_grant_needs_a_sign_in_is_reported_once_and_ends_with_a_new_epoch() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake-oauth-1", 1));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert!(!store.agent_env_for_launch(Provider::Claude, "pane-1", t0).is_empty());
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), None);
        // A session that started without a grant has nothing to report.
        assert!(!store.reject_launch("pane-unknown"));

        assert!(!store.launch_refused("pane-1"));
        assert!(store.reject_launch("pane-1"));
        assert!(!store.reject_launch("pane-1"), "the same grant is refused once");
        // The session whose own grant was refused is the one told to sign in,
        // though it started with a credential.
        assert!(store.launched_with_credential("pane-1") && store.launch_refused("pane-1"));
        assert!(!store.launch_refused("pane-unknown"));
        let refused = SignInRequired { provider: "claude", state: SIGN_IN_REQUIRED.into(), reason: Some("provider-refused".into()) };
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), Some(refused.clone()));
        assert_eq!(store.status(t0)["credentials"][0]["providerRefused"], true);

        // Unreported until the server has it; a transient failure goes again,
        // and the mark stands meanwhile.
        *server.refusal_answer.borrow_mut() = Some(GrantCallError::Transient(anyhow!("HTTP 503")));
        send_refusal_reports(&store, &server);
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), Some(refused.clone()));
        send_refusal_reports(&store, &server);
        send_refusal_reports(&store, &server);
        let reports = server.refusals.borrow().clone();
        assert_eq!(reports.len(), 2);
        assert_eq!(reports[1], json!({ "v": 1, "provider": "claude", "credentialId": "cred_c", "grantId": "grant_1", "version": 1, "epoch": 1, "reason": "provider-refused" }));
        assert!(!reports[1].to_string().contains("fake-oauth"), "a report carries no credential");

        // The server took the report, but the same grant again is a check not
        // settled yet (queued, or a refresh that failed for now): still
        // refused, whatever its 2xx said.
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), Some(refused.clone()));
        // A fetch that fails says nothing either.
        *server.fail_fetch.borrow_mut() = true;
        assert!(store.sync(&server, t0, NOW).is_err());
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), Some(refused));
        assert!(store.awaits_sign_in(Some(Provider::Claude)) && store.awaits_sign_in(None));
        assert!(!store.awaits_sign_in(Some(Provider::Codex)));
        // The server refreshed the login: a new epoch is a grant to try.
        server.credential("claude", "cred_c", "connected", 2, 1);
        server.grant("claude", "cred_c", 2, claude_oauth("fake-oauth-2", 1));
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), None);
        assert_eq!(store.status(t0)["credentials"][0]["providerRefused"], false);
        assert!(!store.awaits_sign_in(None));
    }

    #[test]
    fn the_servers_sign_in_required_takes_over_from_a_refusal_and_a_working_launch_takes_it_back() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake-oauth-1", 1));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        store.agent_env_for_launch(Provider::Claude, "pane-1", t0);
        store.agent_env_for_launch(Provider::Claude, "pane-2", t0);

        // An agent on the grant got going after all: the refusal was not the last word.
        assert!(store.reject_launch("pane-1"));
        assert!(store.launch_worked("pane-2"));
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), None);
        assert!(!store.launch_worked("pane-2"));

        // A server from before the report route: nothing is sent again.
        assert!(store.reject_launch("pane-1"));
        *server.refusal_answer.borrow_mut() = Some(GrantCallError::NotOffered);
        send_refusal_reports(&store, &server);
        send_refusal_reports(&store, &server);
        assert_eq!(server.refusals.borrow().len(), 1);

        // The server marked the login: its state, with its own reason, is the answer now.
        server.grants.borrow_mut().clear();
        server.credential("claude", "cred_c", SIGN_IN_REQUIRED, 1, 1);
        server.credentials.borrow_mut()[0].reason = Some("provider-revoked".into());
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(
            store.sign_in_required(Provider::Claude, &[], t0),
            Some(SignInRequired { provider: "claude", state: SIGN_IN_REQUIRED.into(), reason: Some("provider-revoked".into()) })
        );
        assert_eq!(store.status(t0)["credentials"][0]["providerRefused"], false);
        // Its own mark gone, the server's word still has a login signed in again fetched for early.
        assert!(store.awaits_sign_in(Some(Provider::Claude)));
    }

    #[test]
    fn after_a_sleep_a_sync_that_ends_in_an_error_is_asked_for_again() {
        let store = Arc::new(store(None));
        let syncs = |store: &Arc<GrantStore>, errors: Vec<Option<String>>| {
            let looping = store.clone();
            std::thread::spawn(move || {
                for error in errors {
                    looping.sleep(Duration::from_secs(60));
                    looping.state().last_error = error;
                    looping.synced();
                }
            })
        };
        // The network is not back yet, twice.
        let away = || Some("the network is unreachable".to_string());
        let looping = syncs(&store, vec![away(), away(), None]);
        assert!(store.sync_well(Duration::from_secs(30), Duration::from_millis(5)));
        looping.join().unwrap();
        // Nor within the time there is.
        let looping = syncs(&store, vec![away()]);
        assert!(!store.sync_well(Duration::from_secs(30), Duration::from_secs(60)));
        looping.join().unwrap();
    }

    #[test]
    fn a_launch_can_ask_the_loop_for_a_sync_and_wait_for_it() {
        let store = Arc::new(store(None));
        // Nobody syncing: the wait runs out.
        assert!(!store.sync_now(Duration::from_millis(20)));
        let looping = store.clone();
        let syncs = std::thread::spawn(move || {
            // The loop's own turns: a long sleep, cut short by the ask.
            for _ in 0..2 {
                looping.sleep(Duration::from_secs(60));
                looping.synced();
            }
        });
        let asked = Instant::now();
        assert!(store.sync_now(Duration::from_secs(30)));
        assert!(asked.elapsed() < Duration::from_secs(30));
        store.request_sync();
        syncs.join().unwrap();
    }

    #[test]
    fn a_session_that_started_signed_in_is_not_held_to_a_removed_login() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake-oauth-1", 1));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert!(!store.agent_env_for_launch(Provider::Claude, "s/t", t0).is_empty());
        server.credentials.borrow_mut().clear();
        server.grants.borrow_mut().clear();
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.sign_in_required(Provider::Claude, &[], t0).is_some());
        assert!(store.launched_with_credential("s/t"));
        assert!(!store.launched_with_credential("s/other"));
    }

    #[test]
    fn a_sync_is_news_for_the_tabs_only_when_it_changes_what_sign_in_says() {
        let server = FakeServer::new();
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake-oauth-1", 1));
        let store = store(None);
        let t0 = Instant::now();
        // A tab list read before the first sync claimed nothing; the sync knows.
        let unknown = store.sign_in_answers(t0);
        assert!(unknown.iter().all(Option::is_none));
        store.sync(&server, t0, NOW).unwrap();
        let signed_in = store.sign_in_answers(t0);
        assert_ne!(signed_in, unknown);
        assert_eq!(signed_in[0], None, "Claude has a grant");
        // A fresh grant for the same login says the same: nothing to tell.
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.sign_in_answers(t0), signed_in);
        // The login removed: Claude needs a sign-in from here on.
        server.credentials.borrow_mut().clear();
        server.grants.borrow_mut().clear();
        store.sync(&server, t0, NOW).unwrap();
        let removed = store.sign_in_answers(t0);
        assert_ne!(removed, signed_in);
        assert_eq!(removed[0], Some(SignInRequired { provider: "claude", state: "not-connected".into(), reason: None }));
    }

    #[test]
    fn unknown_modes_and_providers_are_ignored() {
        assert!(parse_plaintext(br#"{"v":1,"provider":"claude","mode":"telepathy","version":1}"#).unwrap().is_none());
        assert!(parse_plaintext(br#"{"v":1,"provider":"gemini","mode":"api-key","apiKey":"k","version":1}"#).unwrap().is_none());
        assert!(parse_plaintext(br#"{"v":1,"provider":"claude","mode":"api-key","version":1}"#).is_err(), "a missing key is an error");
    }

    #[test]
    fn expired_grants_are_pruned() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 1, 1);
        server.grant("codex", "cred_x", 1, codex_chatgpt("fake"));
        let store = store(Some(dir.path().to_path_buf()));
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let path = store.codex_auth_file(t0).unwrap();
        store.prune(t0 + 16 * MINUTE);
        assert!(!path.exists());
        assert!(store.codex_auth_file(t0).is_none());
    }

    #[test]
    fn the_grant_directory_prefers_the_override_then_shm_then_xdg() {
        let shm = tempfile::tempdir().unwrap();
        let roots = candidate_roots(Some("/run/grants"), shm.path(), Some("/run/user/1000"), 1000);
        assert_eq!(roots, vec![PathBuf::from("/run/grants"), shm.path().join("terminalx-1000"), PathBuf::from("/run/user/1000/terminalx")]);
        assert_eq!(candidate_roots(None, Path::new("/nonexistent-shm"), None, 1), Vec::<PathBuf>::new());
        assert_eq!(candidate_roots(Some(" "), Path::new("/nonexistent-shm"), Some("/x"), 1), vec![PathBuf::from("/x/terminalx")]);
    }

    #[cfg(unix)]
    #[test]
    fn each_workspace_gets_a_private_directory_and_keeps_its_key_across_a_restart() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("grants");
        // The first usable candidate wins; a file in the way is skipped.
        let blocked = dir.path().join("blocked");
        fs::write(&blocked, "").unwrap();
        let root = select_root(vec![blocked, base.clone()], WORKSPACE).unwrap();
        assert_eq!(root.parent(), Some(base.as_path()));
        assert_eq!(select_root(vec![base.clone()], WORKSPACE), Some(root.clone()), "a restart finds the same directory");
        let other = select_root(vec![base.clone()], "workspace_other").unwrap();
        assert_ne!(other, root, "two workspaces never share a directory");
        for dir in [&base, &root, &other] {
            assert_eq!(fs::metadata(dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        let first = load_or_create_key(Some(&root));
        assert_eq!(fs::metadata(root.join(KEY_FILE)).unwrap().permissions().mode() & 0o777, 0o600);
        let second = load_or_create_key(Some(&root));
        assert_eq!(first.thumbprint(), second.thumbprint(), "a restart enrolls the same key");
        assert_ne!(load_or_create_key(Some(&other)).thumbprint(), first.thumbprint());
        assert_ne!(load_or_create_key(None).thumbprint(), first.thumbprint());
        // A symlink planted where the directory should be is refused.
        let planted = dir.path().join("planted");
        std::os::unix::fs::symlink(dir.path(), &planted).unwrap();
        assert!(prepare_private_dir(&planted).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_private_write_never_follows_a_symlink() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("elsewhere");
        fs::write(&target, "untouched").unwrap();
        let path = dir.path().join("auth.json");
        std::os::unix::fs::symlink(&target, &path).unwrap();
        write_private(&path, b"new").unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "untouched", "the rename replaces the link, not what it points at");
        assert_eq!(fs::read_to_string(&path).unwrap(), "new");
        assert!(fs::symlink_metadata(&path).unwrap().file_type().is_file());
    }

    #[test]
    fn the_unset_prefix_runs_after_the_profile() {
        assert_eq!(unset_prefix("claude --resume x", &[]), "claude --resume x");
        if cfg!(unix) {
            assert_eq!(unset_prefix("claude", &["A".into(), "B".into()]), "env -u A -u B claude");
        }
        assert_eq!(provider_of_harness("cursor-agent"), Some(Provider::Cursor));
        assert_eq!(provider_of_harness("opencode"), None);
    }

    // ------------------------------------------------------ personal routes

    fn route(template: &str, version: u64, settings: Value, credential: Option<&str>, route_version: u64, provider: &str) -> Value {
        let mut plain = json!({
            "v": 1,
            "provider": provider,
            "mode": "route",
            "version": route_version,
            "route": { "id": "route_1", "templateId": template, "templateVersion": version, "mode": if credential.is_some() { "custom-endpoint" } else { "user-managed" }, "settings": settings },
        });
        if let Some(credential) = credential {
            plain["credential"] = json!(credential);
        }
        plain
    }

    fn routed(server: &FakeServer, provider: &'static str, plaintext: Value) {
        server.credential(provider, "route_1", "connected", 1, 1);
        server.grant(provider, "route_1", 1, plaintext);
    }

    fn sets<'a>(env: &'a [(String, Option<String>)], name: &str) -> Option<&'a str> {
        env.iter().find(|(set, _)| set == name).and_then(|(_, value)| value.as_deref())
    }

    fn unsets(env: &[(String, Option<String>)], name: &str) -> bool {
        env.iter().any(|(set, value)| set == name && value.is_none())
    }

    #[test]
    fn a_gateway_route_sets_its_endpoint_and_unsets_every_other_way_in() {
        let server = FakeServer::new();
        routed(&server, "claude", route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com/anthropic", "authScheme": "bearer" }), Some("sk-gw-route-1"), 1, "claude"));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let env = store.agent_env(Provider::Claude, t0);
        assert_eq!(sets(&env, CLAUDE_BASE_URL_ENV), Some("https://llm.example.com/anthropic"));
        assert_eq!(sets(&env, CLAUDE_AUTH_TOKEN_ENV), Some("sk-gw-route-1"));
        assert_eq!(sets(&env, CLAUDE_GATEWAY_DISCOVERY_ENV), Some("1"));
        for name in [CLAUDE_API_KEY_ENV, CLAUDE_OAUTH_ENV, "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"] {
            assert!(unsets(&env, name), "{name} is unset so nothing app-managed or configured overrides the route");
        }
        assert_eq!(env.iter().filter(|(name, _)| name == CLAUDE_AUTH_TOKEN_ENV).count(), 1);
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), None);
        // The address rides in `--settings` too, above a checkout's settings; the credential never does.
        let launch = store.route_launch(Provider::Claude, Path::new("/work"), t0).unwrap();
        assert_eq!(launch.claude_settings_env[0], (CLAUDE_BASE_URL_ENV.to_string(), "https://llm.example.com/anthropic".to_string()));
        assert!(!format!("{:?}", launch.claude_settings_env).contains("sk-gw-route-1"));
        let status = store.status(t0);
        assert_eq!(status["credentials"][0]["mode"], "route");
        assert_eq!(status["credentials"][0]["route"]["template"], "claude-gateway@1");
        assert!(!status.to_string().contains("sk-gw-route-1"));

        // x-api-key: the other variable carries it.
        routed(&server, "claude", route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com", "authScheme": "x-api-key" }), Some("sk-gw-route-2"), 2, "claude"));
        server.credential("claude", "route_1", "connected", 2, 2);
        server.grant("claude", "route_1", 2, route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com", "authScheme": "x-api-key" }), Some("sk-gw-route-2"), 2, "claude"));
        store.sync(&server, t0, NOW).unwrap();
        let env = store.agent_env(Provider::Claude, t0);
        assert_eq!(sets(&env, CLAUDE_API_KEY_ENV), Some("sk-gw-route-2"));
        assert!(unsets(&env, CLAUDE_AUTH_TOKEN_ENV));
    }

    #[cfg(unix)]
    #[test]
    fn a_helper_route_hands_claude_code_its_helper_and_no_credential() {
        let server = FakeServer::new();
        routed(&server, "claude", route("claude-key-helper", 1, json!({ "helperPath": "./scripts/llm-key", "model": "team-model" }), None, 1, "claude"));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let env = store.agent_env(Provider::Claude, t0);
        assert!(env.iter().all(|(_, value)| value.is_none()), "a user-managed route sets no credential: {env:?}");
        for name in [CLAUDE_API_KEY_ENV, CLAUDE_AUTH_TOKEN_ENV, CLAUDE_OAUTH_ENV, CLAUDE_BASE_URL_ENV] {
            assert!(unsets(&env, name), "{name}");
        }
        let launch = store.route_launch(Provider::Claude, Path::new("/work/my repo"), t0).unwrap();
        assert_eq!(launch.api_key_helper.as_deref(), Some("'/work/my repo/scripts/llm-key'"));
        assert_eq!(launch.model.as_deref(), Some("team-model"));
        // A checkout's own settings cannot send the helper's credential elsewhere: Claude Code's own endpoint is pinned.
        assert_eq!(
            launch.claude_settings_env,
            vec![
                (CLAUDE_BASE_URL_ENV.to_string(), CLAUDE_DEFAULT_BASE_URL.to_string()),
                ("CLAUDE_CODE_USE_BEDROCK".to_string(), "0".to_string()),
                ("CLAUDE_CODE_USE_VERTEX".to_string(), "0".to_string()),
                ("CLAUDE_CODE_USE_FOUNDRY".to_string(), "0".to_string()),
                ("CLAUDE_CODE_USE_MANTLE".to_string(), "0".to_string()),
                ("CLAUDE_CODE_USE_ANTHROPIC_AWS".to_string(), "0".to_string()),
                ("CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD".to_string(), "0".to_string()),
            ]
        );
        assert_eq!(launch.codex_args, "");
        assert_eq!(launch.notice, None);
        // An organization login is no route.
        server.credential("claude", "cred_c", "connected", 1, 1);
        server.grant("claude", "cred_c", 1, claude_oauth("fake-oauth-1", 1));
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.route_launch(Provider::Claude, Path::new("/work"), t0), None);
        assert_eq!(sets(&store.agent_env(Provider::Claude, t0), CLAUDE_OAUTH_ENV), Some("fake-oauth-1"), "back to the organization's login");
    }

    #[cfg(unix)]
    #[test]
    fn a_codex_route_defines_its_own_provider_and_keeps_the_auth_file_away() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 2, 5);
        server.grant("codex", "cred_x", 2, codex_chatgpt("fake-chatgpt-access"));
        let store = store(Some(dir.path().to_path_buf()));
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.codex_auth_file(t0).is_some());

        routed(&server, "codex", route("codex-provider", 1, json!({ "baseUrl": "https://llm.example.com/v1", "model": "team-model" }), Some("sk-provider-1"), 1, "codex"));
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.codex_auth_file(t0), None);
        assert!(!dir.path().join("agent-homes/codex/auth.json").exists(), "the organization's ChatGPT tokens are gone");
        let env = store.agent_env(Provider::Codex, t0);
        assert_eq!(sets(&env, CODEX_ROUTE_KEY_ENV), Some("sk-provider-1"));
        assert!(unsets(&env, CODEX_API_KEY_ENV) && unsets(&env, OPENAI_API_KEY_ENV));
        let launch = store.route_launch(Provider::Codex, Path::new("/work"), t0).unwrap();
        assert_eq!(launch.model.as_deref(), Some("team-model"));
        assert!(launch.codex_args.contains(r#"model_provider="terminalx""#), "{}", launch.codex_args);
        assert!(launch.codex_args.contains(r#"base_url = "https://llm.example.com/v1""#), "{}", launch.codex_args);
        assert!(launch.codex_args.contains(r#"env_key = "TERMINALX_CODEX_ROUTE_KEY""#), "{}", launch.codex_args);
        assert!(launch.codex_args.contains(r#"wire_api = "responses""#), "{}", launch.codex_args);
        assert!(!launch.codex_args.contains("sk-provider-1"), "the key travels in the environment only");

        // A helper: an auth command, and no key at all.
        server.credential("codex", "route_1", "connected", 2, 2);
        server.grant("codex", "route_1", 2, route("codex-auth-command", 1, json!({ "baseUrl": "https://llm.example.com/v1", "model": "team-model", "helperPath": "./bin/token" }), None, 2, "codex"));
        store.sync(&server, t0, NOW).unwrap();
        let launch = store.route_launch(Provider::Codex, Path::new("/work"), t0).unwrap();
        assert!(launch.codex_args.contains(r#"command = "/work/bin/token""#), "{}", launch.codex_args);
        assert!(!launch.codex_args.contains("env_key"), "{}", launch.codex_args);
        assert!(store.agent_env(Provider::Codex, t0).iter().all(|(_, value)| value.is_none()));
    }

    #[test]
    fn a_route_this_runtime_does_not_apply_gives_the_agent_nothing_and_says_so() {
        let server = FakeServer::new();
        routed(&server, "claude", route("claude-gateway", 2, json!({ "baseUrl": "https://llm.example.com", "authScheme": "bearer" }), Some("sk-gw-future"), 1, "claude"));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let env = store.agent_env(Provider::Claude, t0);
        assert!(env.iter().all(|(_, value)| value.is_none()), "{env:?}");
        assert!(unsets(&env, CLAUDE_API_KEY_ENV) && unsets(&env, CLAUDE_OAUTH_ENV));
        assert_eq!(
            store.sign_in_required(Provider::Claude, &[], t0),
            Some(SignInRequired { provider: "claude", state: "unavailable".into(), reason: Some("route-template-unsupported".into()) })
        );
        assert!(store.route_launch(Provider::Claude, Path::new("/work"), t0).unwrap().notice.unwrap().contains("claude-gateway@2"));
        // Settings that do not fit the template are not applied either.
        server.credential("claude", "route_1", "connected", 2, 2);
        server.grant("claude", "route_1", 2, route("claude-gateway", 1, json!({ "baseUrl": "http://llm.example.com", "authScheme": "bearer" }), Some("sk-gw"), 2, "claude"));
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(sets(&store.agent_env(Provider::Claude, t0), CLAUDE_AUTH_TOKEN_ENV), None);
        // Nor a route granted for another agent's template.
        server.credential("codex", "route_1", "connected", 3, 3);
        server.grant("codex", "route_1", 3, route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com", "authScheme": "bearer" }), Some("sk-gw"), 3, "codex"));
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.agent_env(Provider::Codex, t0).iter().all(|(_, value)| value.is_none()));
    }

    #[test]
    fn a_withheld_route_says_why_and_never_falls_back() {
        let server = FakeServer::new();
        server.credentials.borrow_mut().push(CredentialEntry {
            provider: "claude".into(),
            credential_id: "route_1".into(),
            state: "unavailable".into(),
            epoch: 1,
            version: 1,
            rotation: Some("new-sessions".into()),
            reason: Some("route-shared-workspace".into()),
            kind: Some("route".into()),
        });
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.agent_env(Provider::Claude, t0).is_empty());
        assert_eq!(
            store.sign_in_required(Provider::Claude, &[], t0),
            Some(SignInRequired { provider: "claude", state: "unavailable".into(), reason: Some("route-shared-workspace".into()) })
        );
    }

    /// One answer to one request, on a local port; the request comes back.
    fn model_list(status: &'static str, body: &'static str) -> (String, std::thread::JoinHandle<String>) {
        use std::io::Read as _;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 4096];
            while !String::from_utf8_lossy(&request).contains("\r\n\r\n") {
                let read = stream.read(&mut buffer).unwrap_or(0);
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
            }
            let response = format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            stream.write_all(response.as_bytes()).unwrap();
            String::from_utf8_lossy(&request).into_owned()
        });
        (base, handle)
    }

    #[test]
    fn a_route_is_checked_once_per_version_and_reported_without_its_credential() {
        let (base, endpoint) = model_list("200 OK", r#"{"data":[{"id":"gw-sonnet"},{"id":"gw-haiku"}]}"#);
        let server = FakeServer::new();
        let settings = json!({ "baseUrl": base, "authScheme": "bearer", "model": "gw-opus" });
        routed(&server, "claude", route("claude-gateway", 1, settings, Some("sk-gw-checked"), 1, "claude"));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let jobs = store.due_route_checks(None, t0, ROUTE_RECHECK_AFTER);
        assert_eq!(jobs.len(), 1);
        assert!(store.due_route_checks(None, t0, ROUTE_RECHECK_AFTER).is_empty(), "one check at a time");
        let checked = run_route_check(&jobs[0]);
        let request = endpoint.join().unwrap();
        assert!(request.contains("authorization: Bearer sk-gw-checked"), "{request}");
        assert_eq!((checked.outcome, checked.code), ("failed", Some("model-unsupported")));
        assert!(store.finish_route_check(&jobs[0], checked, t0));
        let reports = store.due_route_reports();
        assert_eq!(reports.len(), 1);
        let report = &reports[0].body;
        assert_eq!(report["provider"], "claude");
        assert_eq!(report["routeId"], "route_1");
        assert_eq!(report["version"], 1);
        assert_eq!(report["code"], "model-unsupported");
        assert_eq!(report["models"], json!(["gw-sonnet", "gw-haiku"]));
        assert_eq!(report["keyThumbprint"], store.key.thumbprint());
        assert!(!report.to_string().contains("sk-gw-checked"));
        assert!(store.due_route_reports().is_empty(), "one report on its way at a time");
        store.route_report_sent(&reports[0], &Ok(()));
        assert!(store.due_route_reports().is_empty(), "the server has it");
        // The tab is told, in words.
        let notice = store.route_launch(Provider::Claude, Path::new("/work"), t0).unwrap().notice.unwrap();
        assert!(notice.contains("gw-opus") && notice.contains("gw-sonnet, gw-haiku"), "{notice}");
        // A failed check is tried again later, not at once.
        assert!(store.due_route_checks(None, t0 + MINUTE, ROUTE_RECHECK_AFTER).is_empty());
        let mut again = store.due_route_checks(None, t0 + ROUTE_RECHECK_AFTER, ROUTE_RECHECK_AFTER);
        assert_eq!(again.len(), 1);
        // A new version is checked afresh, and an old check landing late is dropped.
        let stale = again.pop().unwrap();
        server.credential("claude", "route_1", "connected", 2, 2);
        server.grant("claude", "route_1", 2, route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com", "authScheme": "bearer" }), Some("sk-gw-2"), 2, "claude"));
        store.sync(&server, t0, NOW).unwrap();
        let fresh = store.due_route_checks(None, t0, ROUTE_RECHECK_AFTER);
        assert_eq!(fresh.len(), 1);
        assert!(!store.finish_route_check(&stale, crate::agent_route_check::Checked::failed("unreachable"), t0));
        assert_eq!(store.route_launch(Provider::Claude, Path::new("/work"), t0).unwrap().notice, None);
    }

    #[cfg(unix)]
    #[test]
    fn a_relative_helper_is_checked_from_the_folder_the_agent_starts_in() {
        use std::os::unix::fs::PermissionsExt as _;
        let (base, endpoint) = model_list("200 OK", r#"{"data":[{"id":"gw-sonnet"}]}"#);
        let work = tempfile::tempdir().unwrap();
        fs::create_dir(work.path().join("scripts")).unwrap();
        let helper = work.path().join("scripts/llm-key");
        fs::write(&helper, "#!/bin/sh\necho sk-from-helper\n").unwrap();
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
        let server = FakeServer::new();
        routed(&server, "claude", route("claude-key-helper", 1, json!({ "helperPath": "./scripts/llm-key", "baseUrl": base }), None, 1, "claude"));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.due_route_checks(None, t0, ROUTE_RECHECK_AFTER).is_empty(), "not before an agent starts somewhere");
        let jobs = store.due_route_checks(Some(work.path()), t0, ROUTE_RECHECK_AFTER);
        assert_eq!(jobs.len(), 1);
        let checked = run_route_check(&jobs[0]);
        let request = endpoint.join().unwrap();
        // Sent as Claude Code sends a helper's credential: in both headers.
        assert!(request.contains("authorization: Bearer sk-from-helper") && request.contains("x-api-key: sk-from-helper"), "{request}");
        assert!(checked.passed(), "{checked:?}");
        assert!(store.finish_route_check(&jobs[0], checked, t0));
        let reports = store.due_route_reports();
        let report = &reports[0].body;
        assert_eq!(report["outcome"], "ok");
        assert!(!report.to_string().contains("sk-from-helper"));
        assert!(store.due_route_checks(Some(work.path()), t0 + 2 * ROUTE_RECHECK_AFTER, ROUTE_RECHECK_AFTER).is_empty(), "a passed check stands");
        // A helper that is missing fails as a code.
        let elsewhere = tempfile::tempdir().unwrap();
        server.credential("claude", "route_1", "connected", 2, 2);
        server.grant("claude", "route_1", 2, route("claude-key-helper", 1, json!({ "helperPath": "./scripts/llm-key" }), None, 2, "claude"));
        store.sync(&server, t0, NOW).unwrap();
        let job = store.due_route_checks(Some(elsewhere.path()), t0, ROUTE_RECHECK_AFTER).pop().unwrap();
        assert_eq!(run_route_check(&job).code, Some("helper-not-found"));
    }

    #[test]
    fn a_report_that_did_not_get_through_is_sent_again_and_a_stale_one_is_dropped() {
        let server = FakeServer::new();
        routed(&server, "claude", route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com", "authScheme": "bearer" }), Some("sk-gw"), 1, "claude"));
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let job = store.due_route_checks(None, t0, ROUTE_RECHECK_AFTER).pop().unwrap();
        assert!(store.finish_route_check(&job, crate::agent_route_check::Checked { outcome: "ok", code: None, http_status: Some(200), models: Vec::new() }, t0));
        // The server could not be reached: the pass is kept and sent on a later turn.
        let reports = store.due_route_reports();
        store.route_report_sent(&reports[0], &Err(GrantCallError::Transient(anyhow!("HTTP 503"))));
        let again = store.due_route_reports();
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].body["outcome"], "ok");
        // The route moved on meanwhile: nothing to send any more.
        store.route_report_sent(&again[0], &Err(GrantCallError::RouteStale));
        assert!(store.due_route_reports().is_empty());
        // Before an enrollment there is no key to name: nothing is built.
        let fresh = test_support::grant_store(WORKSPACE, None);
        assert!(fresh.due_route_reports().is_empty());
    }

    #[test]
    fn a_launch_reads_its_variables_route_and_codex_file_from_one_grant() {
        let dir = tempfile::tempdir().unwrap();
        let server = FakeServer::new();
        server.credential("codex", "cred_x", "connected", 2, 5);
        server.grant("codex", "cred_x", 2, codex_chatgpt("fake-chatgpt-access"));
        let store = store(Some(dir.path().to_path_buf()));
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        let login = store.launch_grant(Provider::Codex, Path::new("/work"), t0);
        assert!(login.route.is_none());
        assert_eq!(login.codex_auth, Some(Some(dir.path().join("agent-homes/codex/auth.json"))));
        assert!(unsets(&login.env, CODEX_API_KEY_ENV));

        routed(&server, "codex", route("codex-provider", 1, json!({ "baseUrl": "https://llm.example.com/v1", "model": "team-model" }), Some("sk-provider-1"), 1, "codex"));
        store.sync(&server, t0, NOW).unwrap();
        let routed_launch = store.launch_grant(Provider::Codex, Path::new("/work"), t0);
        let launch = routed_launch.route.as_ref().unwrap();
        assert_eq!(launch.model.as_deref(), Some("team-model"));
        assert!(launch.codex_args.contains("model_providers.terminalx="));
        assert_eq!(sets(&routed_launch.env, CODEX_ROUTE_KEY_ENV), Some("sk-provider-1"));
        assert_eq!(routed_launch.codex_auth, Some(None), "no auth file beside a route");
        // Recorded for restart tracking only when the session starts.
        assert!(!store.launched_with_credential("pane-1"));
        store.record_launch("pane-1", &routed_launch);
        assert!(store.launched_with_credential("pane-1"));
        // Another agent, and no grant at all: nothing, and no Codex file to speak of.
        let claude = store.launch_grant(Provider::Claude, Path::new("/work"), t0);
        assert!(claude.env.is_empty() && claude.route.is_none() && claude.codex_auth.is_none());
    }

    // ------------------------------------------------- organization routes

    /// The organization's gateway route for Claude Code (PRO-310), at `version`.
    fn organization_route(server: &FakeServer, version: u64) {
        server.credential("claude", "orgroute_1", "connected", version, version);
        server.grant("claude", "orgroute_1", version, route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com/anthropic", "authScheme": "bearer" }), Some("sk-org-route"), version, "claude"));
    }

    /// A session started on what the store holds now, under `launch`.
    fn launched(store: &GrantStore, launch: &str, now: Instant) {
        let grant = store.launch_grant(Provider::Claude, Path::new("/work"), now);
        store.record_launch(launch, &grant);
    }

    fn removed(server: &FakeServer) {
        server.credentials.borrow_mut().retain(|entry| entry.provider != "claude");
        server.grants.borrow_mut().retain(|grant| grant.provider != "claude");
    }

    #[test]
    fn a_session_on_an_organization_route_moves_to_the_next_login_once_the_route_goes() {
        let server = FakeServer::new();
        organization_route(&server, 1);
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        launched(&store, "pane-1", t0);
        let switch = |store: &GrantStore| store.route_switch(Provider::Claude, "pane-1", &[], false, t0);
        assert_eq!(switch(&store), None, "the route still applies");
        // Edited: a new version of the same route is a rotation, which waits for a restart as before.
        organization_route(&server, 2);
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(switch(&store), None);
        assert!(!store.any_organization_route_gone(t0));
        // Removed, with the organization's login back in its place.
        removed(&server);
        server.credential("claude", "cred_claude", "connected", 1, 1);
        server.grant("claude", "cred_claude", 1, claude_oauth("fake-oauth-1", 1));
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.any_organization_route_gone(t0));
        assert_eq!(switch(&store), Some(RouteSwitch::Login(Replacement::OrganizationLogin)));
        assert_eq!(store.route_switch(Provider::Codex, "pane-1", &[], false, t0), None, "asked as another agent");
        // Or the creator's own route.
        removed(&server);
        routed(&server, "claude", route("claude-gateway", 1, json!({ "baseUrl": "https://own.example.com", "authScheme": "bearer" }), Some("sk-own"), 1, "claude"));
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(switch(&store), Some(RouteSwitch::Login(Replacement::OwnRoute)));
        // A session started on that login has nothing to switch.
        launched(&store, "pane-2", t0);
        assert_eq!(store.route_switch(Provider::Claude, "pane-2", &[], false, t0), None);
        assert_eq!(
            route_switch_notice("claude", RouteSwitch::Login(Replacement::OwnRoute), false),
            "The organization's Claude Code route no longer applies to this workspace, so Claude Code in this session now uses the workspace creator's own route."
        );
        assert_eq!(
            route_switch_notice("claude", RouteSwitch::Login(Replacement::OrganizationLogin), true),
            "The organization's Claude Code route no longer applies to this workspace. The turn that was running finished on it; Claude Code in this session now uses the organization's login."
        );
    }

    /// The server still lists the route connected, but this sync's grant for
    /// it was refused here (an epoch older than one already taken): the
    /// route has not gone, and nothing moves.
    #[test]
    fn a_refused_grant_for_a_route_still_listed_is_not_a_removal() {
        let server = FakeServer::new();
        organization_route(&server, 2);
        let store = store(None);
        let t0 = Instant::now();
        store.sync(&server, t0, NOW).unwrap();
        launched(&store, "pane-1", t0);
        // Another agent's grant is taken, so the sync itself succeeds.
        server.credential("cursor", "cred_cursor", "connected", 1, 1);
        server.grant("cursor", "cred_cursor", 1, cursor_key());
        server.credential("claude", "orgroute_1", "connected", 2, 2);
        server.grant("claude", "orgroute_1", 1, route("claude-gateway", 1, json!({ "baseUrl": "https://llm.example.com/anthropic", "authScheme": "bearer" }), Some("sk-org-route"), 2, "claude"));
        store.sync(&server, t0, NOW).unwrap();
        assert!(store.agent_env(Provider::Claude, t0).is_empty(), "the stale grant was refused");
        assert_eq!(store.route_switch(Provider::Claude, "pane-1", &[], false, t0), None);
        assert!(!store.any_organization_route_gone(t0));
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0), None);
    }

    #[test]
    fn a_session_on_an_organization_route_with_no_other_login_is_asked_to_sign_in() {
        let server = FakeServer::new();
        organization_route(&server, 1);
        let store = store(None);
        let t0 = Instant::now();
        assert!(store.routes_unsettled(), "no sync yet");
        store.sync(&server, t0, NOW).unwrap();
        assert!(!store.routes_unsettled());
        assert!(!store.any_on_organization_route());
        launched(&store, "pane-1", t0);
        assert!(store.any_on_organization_route(), "the sync loop asks the tabs after every sync");
        removed(&server);
        // A failed sync says nothing about the route, and says so.
        *server.fail_fetch.borrow_mut() = true;
        assert!(store.sync(&server, t0, NOW).is_err());
        assert_eq!(store.route_switch(Provider::Claude, "pane-1", &[], false, t0), None);
        assert!(store.routes_unsettled());
        // A connected login whose grant is on its way: wait for it.
        server.credential("claude", "cred_claude", "connected", 1, 1);
        let _ = store.sync(&server, t0, NOW);
        assert_eq!(store.route_switch(Provider::Claude, "pane-1", &[], false, t0), None);
        // Nothing at all.
        removed(&server);
        store.sync(&server, t0, NOW).unwrap();
        assert!(!store.routes_unsettled());
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0).unwrap().reason, None, "said before any session is found on the route");
        assert_eq!(store.route_switch(Provider::Claude, "pane-1", &[], false, t0), Some(RouteSwitch::SignIn));
        let required = store.sign_in_required(Provider::Claude, &[], t0).unwrap();
        assert_eq!((required.state.as_str(), required.reason.as_deref()), ("not-connected", Some(ORGANIZATION_ROUTE_REMOVED)));
        assert_eq!(
            route_switch_notice("claude", RouteSwitch::SignIn, false),
            "The organization's Claude Code route no longer applies to this workspace, and Claude Code has no other login in this workspace. Sign in to continue."
        );
        assert_eq!(
            route_switch_notice("claude", RouteSwitch::SignIn, true),
            "The organization's Claude Code route no longer applies to this workspace. The turn that was running finished on it, and Claude Code has no other login in this workspace. Sign in to continue."
        );
        // A key the workspace sets, or a sign-in typed in its terminal, is a login.
        assert_eq!(store.route_switch(Provider::Claude, "pane-1", &[CLAUDE_API_KEY_ENV.into()], false, t0), Some(RouteSwitch::Login(Replacement::Workspace)));
        assert_eq!(store.route_switch(Provider::Claude, "pane-1", &[], true, t0), Some(RouteSwitch::Login(Replacement::Workspace)));
        // Once a login arrives the reason goes with the need.
        server.credential("claude", "cred_claude", "connected", 1, 1);
        server.grant("claude", "cred_claude", 1, claude_oauth("fake-oauth-1", 1));
        store.sync(&server, t0, NOW).unwrap();
        removed(&server);
        store.sync(&server, t0, NOW).unwrap();
        assert_eq!(store.sign_in_required(Provider::Claude, &[], t0).unwrap().reason, None);
    }
}
