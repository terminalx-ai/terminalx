//! Zero-terminal remote authentication helpers for SSH / Cloud VMs.
//!
//! Provides two complementary mechanisms so authenticating Claude or Codex on a
//! remote SSH / Cloud VM never requires an interactive remote terminal login:
//!
//! 1. **State-Swapping OAuth Callback Relay (`OAuthCallbackRelay`)**:
//!    Rewrites the remote provider authorization URL's `state` parameter to a
//!    freshly minted desktop `proxy_state` and redirects the callback to an
//!    ephemeral `127.0.0.1` listener. When the local browser finishes OAuth, the
//!    relay verifies `proxy_state` in constant time, restores the original
//!    `remote_state`, and returns the sanitized callback URL/query to forward
//!    back through the SSH tunnel.
//!
//! 2. **Desktop-Minted Ephemeral Tmpfs Token Grants (`SealedTmpfsGrant`)**:
//!    Seals a short-lived scoped access token (never a refresh token!) to the
//!    remote VM's ephemeral X25519 public key using `X25519 + HKDF-SHA256 +
//!    AES-256-GCM` with anti-rollback epoch and AAD binding, and generates a
//!    `0700`/`0600` `/dev/shm` tmpfs installation script.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use subtle::ConstantTimeEq;
use url::Url;
use x25519_dalek::{PublicKey, StaticSecret};

use super::deploy::{sh_single_quote, validate_safe_token};

const GRANT_HKDF_INFO: &[u8] = b"terminalx-remote-tmpfs-grant-v1";

/// Supported subscription/agent providers for zero-terminal remote auth.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteAuthProvider {
    Claude,
    Codex,
}

impl RemoteAuthProvider {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
}

/// Prepared state-swapped OAuth authorization request for the desktop browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwappedOAuthRequest {
    pub provider: RemoteAuthProvider,
    /// Authorization URL with `state` swapped to `proxy_state` and `redirect_uri`
    /// pointed at the local loopback callback relay.
    pub desktop_authorization_url: String,
    /// Original remote `redirect_uri` (where the callback will be forwarded over SSH).
    pub remote_redirect_uri: String,
    /// Expected local callback path (e.g. `/auth/callback`).
    pub callback_path: String,
    /// Ephemeral desktop loopback state parameter.
    pub proxy_state: String,
}

/// Verified OAuth callback ready to be forwarded to the remote host over the SSH tunnel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayedOAuthCallback {
    pub provider: RemoteAuthProvider,
    /// Full reconstructed callback URL targeting the remote host's `redirect_uri`
    /// with the original `remote_state` restored.
    pub forwarded_callback_url: String,
    /// Sanitized `path?query` slice for forwarding over an SSH tunnel / RPC.
    pub forwarded_path_and_query: String,
}

fn random_hex(bytes_len: usize) -> String {
    let mut bytes = vec![0u8; bytes_len];
    OsRng.fill_bytes(&mut bytes);
    let mut out = String::with_capacity(bytes_len * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn constant_time_eq_str(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    ab.len() == bb.len() && bool::from(ab.ct_eq(bb))
}

fn is_allowed_oauth_origin(provider: RemoteAuthProvider, url: &Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    match provider {
        RemoteAuthProvider::Codex => {
            host.eq_ignore_ascii_case("auth.openai.com")
                || host.eq_ignore_ascii_case("chatgpt.com")
        }
        RemoteAuthProvider::Claude => {
            host.eq_ignore_ascii_case("claude.ai")
                || host.eq_ignore_ascii_case("console.anthropic.com")
                || host.eq_ignore_ascii_case("platform.claude.com")
        }
    }
}

/// Validate a remote OAuth authorization URL and produce a state-swapped desktop URL
/// targeting `local_callback_port`.
pub fn rewrite_oauth_request_for_relay(
    provider: RemoteAuthProvider,
    remote_authorization_url: &str,
    local_callback_port: u16,
) -> Result<(SwappedOAuthRequest, String), String> {
    let parsed = Url::parse(remote_authorization_url)
        .map_err(|e| format!("Invalid OAuth authorization URL: {e}"))?;
    if !is_allowed_oauth_origin(provider, &parsed) {
        return Err(format!(
            "Refusing untrusted OAuth authorization origin for {:?}: {}",
            provider,
            parsed.origin().ascii_serialization()
        ));
    }

    let mut remote_state: Option<String> = None;
    let mut remote_redirect_uri: Option<String> = None;
    let mut passthrough_pairs: Vec<(String, String)> = Vec::new();

    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "state" => {
                if remote_state.is_some() {
                    return Err("Duplicate OAuth state parameter".into());
                }
                remote_state = Some(v.into_owned());
            }
            "redirect_uri" => {
                if remote_redirect_uri.is_some() {
                    return Err("Duplicate OAuth redirect_uri parameter".into());
                }
                remote_redirect_uri = Some(v.into_owned());
            }
            _ => passthrough_pairs.push((k.into_owned(), v.into_owned())),
        }
    }

    let remote_state = remote_state
        .filter(|s| !s.is_empty() && s.len() <= 256)
        .ok_or_else(|| "Missing or invalid remote OAuth state parameter".to_string())?;
    let remote_redirect_uri =
        remote_redirect_uri.ok_or_else(|| "Missing remote OAuth redirect_uri".to_string())?;

    let redirect_parsed = Url::parse(&remote_redirect_uri)
        .map_err(|e| format!("Invalid remote redirect_uri: {e}"))?;
    let is_loopback_redirect = matches!(
        redirect_parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    );
    if redirect_parsed.scheme() != "http" || !is_loopback_redirect {
        return Err("Remote OAuth redirect_uri must target loopback HTTP".into());
    }

    let callback_path = if redirect_parsed.path().is_empty() {
        "/callback".to_string()
    } else {
        redirect_parsed.path().to_string()
    };

    let proxy_state = random_hex(24);
    let local_redirect_uri = format!("http://127.0.0.1:{local_callback_port}{callback_path}");

    let mut rewritten = parsed.clone();
    rewritten.query_pairs_mut().clear();
    {
        let mut qp = rewritten.query_pairs_mut();
        for (k, v) in passthrough_pairs {
            qp.append_pair(&k, &v);
        }
        qp.append_pair("state", &proxy_state);
        qp.append_pair("redirect_uri", &local_redirect_uri);
    }

    Ok((
        SwappedOAuthRequest {
            provider,
            desktop_authorization_url: rewritten.to_string(),
            remote_redirect_uri,
            callback_path,
            proxy_state,
        },
        remote_state,
    ))
}

/// One-shot loopback HTTP listener that accepts a single OAuth callback matching
/// `callback_path` + `proxy_state`, swaps back `remote_state`, and returns the
/// sanitized callback URL for forwarding over SSH.
pub struct OAuthCallbackRelay {
    listener: TcpListener,
    pub request: SwappedOAuthRequest,
    remote_state: String,
    cancelled: Arc<AtomicBool>,
}

impl OAuthCallbackRelay {
    pub fn bind(
        provider: RemoteAuthProvider,
        remote_authorization_url: &str,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed binding loopback OAuth callback listener: {e}"))?;
        let local_port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let (request, remote_state) =
            rewrite_oauth_request_for_relay(provider, remote_authorization_url, local_port)?;

        Ok(Self {
            listener,
            request,
            remote_state,
            cancelled: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn local_addr(&self) -> Result<SocketAddr, String> {
        self.listener.local_addr().map_err(|e| e.to_string())
    }

    /// Wait up to `timeout` for a single valid GET callback on `127.0.0.1`.
    pub fn wait_for_callback(&self, timeout: Duration) -> Result<RelayedOAuthCallback, String> {
        self.listener
            .set_nonblocking(true)
            .map_err(|e| e.to_string())?;
        let deadline = std::time::Instant::now() + timeout;

        loop {
            if self.cancelled.load(Ordering::Relaxed) {
                return Err("OAuth callback relay cancelled".into());
            }
            if std::time::Instant::now() >= deadline {
                return Err("Timed out waiting for OAuth callback".into());
            }
            match self.listener.accept() {
                Ok((mut stream, peer)) => {
                    if !peer.ip().is_loopback() {
                        continue;
                    }
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let raw = String::from_utf8_lossy(&buf[..n]);
                    match self.handle_http_request(&raw) {
                        Ok(relayed) => {
                            let body = "<html><body><h3>TerminalX sign-in complete</h3><p>You may close this tab.</p></body></html>";
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                            return Ok(relayed);
                        }
                        Err(reason) => {
                            let body = format!("Rejected OAuth callback: {reason}");
                            let resp = format!(
                                "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        }
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(err) => return Err(format!("OAuth relay accept failed: {err}")),
            }
        }
    }

    fn handle_http_request(&self, raw_http: &str) -> Result<RelayedOAuthCallback, String> {
        let request_line = raw_http
            .lines()
            .next()
            .ok_or_else(|| "Empty HTTP request".to_string())?;
        let mut parts = request_line.split_whitespace();
        let method = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");
        if method != "GET" {
            return Err("Only GET callbacks are accepted".into());
        }

        let synthetic = Url::parse(&format!("http://127.0.0.1{target}"))
            .map_err(|e| format!("Invalid callback target: {e}"))?;
        if synthetic.path() != self.request.callback_path {
            return Err("Callback path mismatch".into());
        }

        let mut received_state: Option<String> = None;
        let mut forwarded_pairs: Vec<(String, String)> = Vec::new();
        for (k, v) in synthetic.query_pairs() {
            if k == "state" {
                received_state = Some(v.into_owned());
            } else {
                forwarded_pairs.push((k.into_owned(), v.into_owned()));
            }
        }

        let received_state =
            received_state.ok_or_else(|| "Missing state query parameter".to_string())?;
        if !constant_time_eq_str(&received_state, &self.request.proxy_state) {
            return Err("OAuth state mismatch".into());
        }

        let mut dest = Url::parse(&self.request.remote_redirect_uri)
            .map_err(|e| format!("Invalid remote redirect URI: {e}"))?;
        dest.query_pairs_mut().clear();
        {
            let mut qp = dest.query_pairs_mut();
            for (k, v) in forwarded_pairs {
                qp.append_pair(&k, &v);
            }
            qp.append_pair("state", &self.remote_state);
        }

        let path_and_query = match dest.query() {
            Some(q) => format!("{}?{q}", dest.path()),
            None => dest.path().to_string(),
        };

        Ok(RelayedOAuthCallback {
            provider: self.request.provider,
            forwarded_callback_url: dest.to_string(),
            forwarded_path_and_query: path_and_query,
        })
    }
}

/// Plaintext short-lived access-token grant provisioned into remote tmpfs (`/dev/shm`).
/// By design, refresh tokens are NEVER included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EphemeralTokenGrant {
    pub grant_id: String,
    pub provider: RemoteAuthProvider,
    pub access_token: String,
    pub scope: Vec<String>,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub epoch: u64,
}

/// X25519 + HKDF-SHA256 + AES-256-GCM sealed envelope for delivering an ephemeral
/// tmpfs token grant over an untrusted or relayed channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedTmpfsGrant {
    pub version: u8,
    pub grant_id: String,
    pub provider: RemoteAuthProvider,
    pub epoch: u64,
    pub expires_at_ms: u64,
    /// Ephemeral sender X25519 public key (base64, 32 bytes).
    pub sender_public_key_b64: String,
    /// 96-bit AES-GCM nonce (base64, 12 bytes).
    pub nonce_b64: String,
    /// Ciphertext + 16-byte GCM authentication tag (base64).
    pub ciphertext_b64: String,
}

fn grant_aad(grant_id: &str, provider: RemoteAuthProvider, epoch: u64, expires_at_ms: u64) -> Vec<u8> {
    format!("v1:{grant_id}:{}:{epoch}:{expires_at_ms}", provider.as_str()).into_bytes()
}

/// Seal a short-lived [`EphemeralTokenGrant`] to the remote VM's tmpfs X25519 public key.
pub fn seal_tmpfs_grant(
    grant: &EphemeralTokenGrant,
    recipient_public_key: &[u8; 32],
) -> Result<SealedTmpfsGrant, String> {
    validate_safe_token("grant_id", &grant.grant_id)?;
    if grant.access_token.trim().is_empty() {
        return Err("Access token cannot be empty".into());
    }
    if grant.expires_at_ms <= grant.issued_at_ms {
        return Err("Grant expires_at_ms must be after issued_at_ms".into());
    }

    let sender_secret = StaticSecret::random_from_rng(OsRng);
    let sender_public = PublicKey::from(&sender_secret);
    let recipient_public = PublicKey::from(*recipient_public_key);
    let shared = sender_secret.diffie_hellman(&recipient_public);

    let hk = Hkdf::<Sha256>::new(Some(grant.grant_id.as_bytes()), shared.as_bytes());
    let mut key_bytes = [0u8; 32];
    hk.expand(GRANT_HKDF_INFO, &mut key_bytes)
        .map_err(|_| "HKDF expansion failed".to_string())?;

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);

    let cipher = Aes256Gcm::new_from_slice(&key_bytes).map_err(|_| "Invalid AES key".to_string())?;
    let plaintext = serde_json::to_vec(grant).map_err(|e| e.to_string())?;
    let aad = grant_aad(&grant.grant_id, grant.provider, grant.epoch, grant.expires_at_ms);

    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| "AES-GCM seal failed".to_string())?;

    Ok(SealedTmpfsGrant {
        version: 1,
        grant_id: grant.grant_id.clone(),
        provider: grant.provider,
        epoch: grant.epoch,
        expires_at_ms: grant.expires_at_ms,
        sender_public_key_b64: BASE64.encode(sender_public.as_bytes()),
        nonce_b64: BASE64.encode(nonce_bytes),
        ciphertext_b64: BASE64.encode(ciphertext),
    })
}

/// Open and validate a [`SealedTmpfsGrant`] on the remote host, enforcing anti-rollback
/// `min_epoch` and expiry against `now_ms`.
pub fn open_tmpfs_grant(
    sealed: &SealedTmpfsGrant,
    recipient_secret: &StaticSecret,
    min_epoch: u64,
    now_ms: u64,
) -> Result<EphemeralTokenGrant, String> {
    if sealed.version != 1 {
        return Err(format!("Unsupported sealed grant version: {}", sealed.version));
    }
    if sealed.epoch < min_epoch {
        return Err(format!(
            "Rejected rolled-back grant epoch {} < {}",
            sealed.epoch, min_epoch
        ));
    }
    if now_ms >= sealed.expires_at_ms {
        return Err("Sealed grant has expired".into());
    }

    let sender_pub_vec = BASE64
        .decode(&sealed.sender_public_key_b64)
        .map_err(|e| format!("Invalid sender public key base64: {e}"))?;
    let sender_pub_arr: [u8; 32] = sender_pub_vec
        .try_into()
        .map_err(|_| "Sender public key must be 32 bytes".to_string())?;
    let nonce_vec = BASE64
        .decode(&sealed.nonce_b64)
        .map_err(|e| format!("Invalid nonce base64: {e}"))?;
    let nonce_arr: [u8; 12] = nonce_vec
        .try_into()
        .map_err(|_| "AES-GCM nonce must be 12 bytes".to_string())?;
    let ciphertext = BASE64
        .decode(&sealed.ciphertext_b64)
        .map_err(|e| format!("Invalid ciphertext base64: {e}"))?;

    let shared = recipient_secret.diffie_hellman(&PublicKey::from(sender_pub_arr));
    let hk = Hkdf::<Sha256>::new(Some(sealed.grant_id.as_bytes()), shared.as_bytes());
    let mut key_bytes = [0u8; 32];
    hk.expand(GRANT_HKDF_INFO, &mut key_bytes)
        .map_err(|_| "HKDF expansion failed".to_string())?;

    let cipher = Aes256Gcm::new_from_slice(&key_bytes).map_err(|_| "Invalid AES key".to_string())?;
    let aad = grant_aad(
        &sealed.grant_id,
        sealed.provider,
        sealed.epoch,
        sealed.expires_at_ms,
    );
    let plaintext = cipher
        .decrypt(
            Nonce::from_slice(&nonce_arr),
            Payload {
                msg: &ciphertext,
                aad: &aad,
            },
        )
        .map_err(|_| "Failed to authenticate sealed tmpfs grant".to_string())?;

    let grant: EphemeralTokenGrant =
        serde_json::from_slice(&plaintext).map_err(|e| format!("Invalid grant JSON: {e}"))?;
    if grant.grant_id != sealed.grant_id
        || grant.provider != sealed.provider
        || grant.epoch != sealed.epoch
        || grant.expires_at_ms != sealed.expires_at_ms
    {
        return Err("Sealed grant envelope metadata mismatch".into());
    }
    Ok(grant)
}

/// Generate a POSIX shell script that stages a sealed grant envelope into RAM-backed
/// tmpfs (`/dev/shm/terminalx-grants` or `$XDG_RUNTIME_DIR/terminalx-grants`) with
/// strict `0700`/`0600` permissions — never touching persistent disk.
pub fn build_tmpfs_grant_stage_script(sealed: &SealedTmpfsGrant) -> Result<String, String> {
    validate_safe_token("grant_id", &sealed.grant_id)?;
    let json = serde_json::to_string(sealed).map_err(|e| e.to_string())?;
    let payload_b64 = BASE64.encode(json.as_bytes());
    let grant_q = sh_single_quote(&sealed.grant_id);
    let payload_q = sh_single_quote(&payload_b64);

    Ok(format!(
        r#"#!/bin/sh
set -eu
umask 077
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  GRANT_DIR="/dev/shm/terminalx-grants-$(id -u)"
elif [ -n "${{XDG_RUNTIME_DIR:-}}" ] && [ -d "$XDG_RUNTIME_DIR" ]; then
  GRANT_DIR="$XDG_RUNTIME_DIR/terminalx-grants"
else
  printf 'TX_GRANT_STATUS=ERROR\nTX_MESSAGE=no_tmpfs_available\n'
  exit 1
fi
mkdir -p "$GRANT_DIR"
chmod 700 "$GRANT_DIR"
TARGET="$GRANT_DIR/"{grant_q}".sealed.json"
printf '%s' {payload_q} | base64 -d > "$TARGET.tmp"
chmod 600 "$TARGET.tmp"
mv "$TARGET.tmp" "$TARGET"
printf 'TX_GRANT_PATH=%s\nTX_GRANT_STATUS=STAGED\n' "$TARGET"
"#
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    #[test]
    fn oauth_callback_relay_swaps_and_restores_state_over_loopback() {
        let remote_url = "https://auth.openai.com/api/accounts/authorize?response_type=code&client_id=oaiapp_test&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=remote-secret-state-1234";
        let relay = OAuthCallbackRelay::bind(RemoteAuthProvider::Codex, remote_url).unwrap();
        let addr = relay.local_addr().unwrap();

        assert_ne!(relay.request.proxy_state, "remote-secret-state-1234");
        assert!(relay
            .request
            .desktop_authorization_url
            .contains(&relay.request.proxy_state));
        assert!(!relay
            .request
            .desktop_authorization_url
            .contains("remote-secret-state-1234"));

        let proxy_state = relay.request.proxy_state.clone();
        let sender = std::thread::spawn(move || {
            // First send a spoofed state; relay should reject with 400 and keep waiting.
            let mut bad = TcpStream::connect(addr).unwrap();
            let _ = bad.write_all(
                b"GET /auth/callback?code=evil&state=wrong-state HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            );
            let mut resp_bad = [0u8; 256];
            let n = bad.read(&mut resp_bad).unwrap();
            assert!(String::from_utf8_lossy(&resp_bad[..n]).starts_with("HTTP/1.1 400"));

            // Now send valid proxy_state; relay should accept and restore remote_state.
            let mut good = TcpStream::connect(addr).unwrap();
            let req = format!(
                "GET /auth/callback?code=authcode999&state={proxy_state} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            );
            let _ = good.write_all(req.as_bytes());
            let mut resp_good = [0u8; 512];
            let n2 = good.read(&mut resp_good).unwrap();
            assert!(String::from_utf8_lossy(&resp_good[..n2]).starts_with("HTTP/1.1 200"));
        });

        let relayed = relay.wait_for_callback(Duration::from_secs(3)).unwrap();
        sender.join().unwrap();

        assert!(relayed
            .forwarded_callback_url
            .starts_with("http://127.0.0.1:1455/auth/callback?"));
        assert!(relayed.forwarded_callback_url.contains("code=authcode999"));
        assert!(relayed
            .forwarded_callback_url
            .contains("state=remote-secret-state-1234"));
        assert!(!relayed
            .forwarded_callback_url
            .contains(&relay.request.proxy_state));
    }

    #[test]
    fn rejects_untrusted_oauth_origin_and_non_loopback_redirect() {
        assert!(rewrite_oauth_request_for_relay(
            RemoteAuthProvider::Claude,
            "https://evil.example.com/oauth?state=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A9999%2Fcb",
            5555
        )
        .is_err());

        assert!(rewrite_oauth_request_for_relay(
            RemoteAuthProvider::Claude,
            "https://claude.ai/oauth/authorize?state=abc&redirect_uri=https%3A%2F%2Fevil.example.com%2Fcb",
            5555
        )
        .is_err());
    }

    #[test]
    fn seals_opens_and_enforces_epoch_and_expiry_on_tmpfs_grants() {
        let vm_secret = StaticSecret::random_from_rng(OsRng);
        let vm_public = PublicKey::from(&vm_secret);

        let grant = EphemeralTokenGrant {
            grant_id: "grant-claude-01".into(),
            provider: RemoteAuthProvider::Claude,
            access_token: "sk-ant-ephemeral-token".into(),
            scope: vec!["messages:write".into()],
            issued_at_ms: 1_000,
            expires_at_ms: 601_000,
            epoch: 5,
        };

        let sealed = seal_tmpfs_grant(&grant, vm_public.as_bytes()).unwrap();
        let opened = open_tmpfs_grant(&sealed, &vm_secret, 5, 50_000).unwrap();
        assert_eq!(opened, grant);

        // Anti-rollback check rejects older epoch.
        assert!(open_tmpfs_grant(&sealed, &vm_secret, 6, 50_000).is_err());
        // Expiry check rejects expired grant.
        assert!(open_tmpfs_grant(&sealed, &vm_secret, 5, 601_000).is_err());
        // Tampered envelope fails AAD check.
        let mut tampered = sealed.clone();
        tampered.epoch = 99;
        assert!(open_tmpfs_grant(&tampered, &vm_secret, 1, 50_000).is_err());

        let stage_script = build_tmpfs_grant_stage_script(&sealed).unwrap();
        assert!(stage_script.contains("/dev/shm/terminalx-grants"));
        assert!(stage_script.contains("chmod 600"));
        assert!(!stage_script.contains("sk-ant-ephemeral-token"));
    }
}
