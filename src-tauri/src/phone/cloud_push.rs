//! Metadata-only + E2EE cloud push notification emitter (`POST /v1/desktop/push/notify`).
//!
//! Privacy / E2EE invariant: never sends plaintext notification `title`, `body`,
//! `session_title`, question text, or local filesystem paths to the SaaS API or
//! APNs/FCM. Plaintext routing metadata (`hostId`, `relayHostId`, `sessionId`,
//! optional `paneKey`, granular `eventKind`, and sanitized short `hostLabel`)
//! provides safe fallback banners; when paired devices have registered a
//! Curve25519 push public key over the E2EE channel, desktop encrypts the rich
//! notification preview per device using X25519 + HKDF-SHA256 + AES-256-GCM so
//! only the recipient phone's Notification Service Extension can decrypt it.

use std::collections::BTreeMap;
use std::io::Read as _;
use std::sync::OnceLock;
use std::time::Duration;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{engine::general_purpose, Engine as _};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret};
use zeroize::Zeroize;

const PUSH_NOTIFY_PATH: &str = "/v1/desktop/push/notify";
const PUSH_NOTIFY_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ID_LEN: usize = 128;
const MAX_HOST_LABEL_LEN: usize = 40;
const MAX_TITLE_CHARS: usize = 160;
const MAX_BODY_CHARS: usize = 360;
const MAX_SESSION_TITLE_CHARS: usize = 120;
const MAX_ENCRYPTED_RECIPIENTS: usize = 20;
const MAX_EXCLUDED_DEVICES: usize = 50;
const PUSH_E2EE_VERSION: u8 = 1;
const PUSH_E2EE_INFO: &[u8] = b"terminalx-push-e2ee/v1";

fn push_agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        crate::data_privacy::http_agent()
            .timeout_connect(PUSH_NOTIFY_TIMEOUT)
            .timeout_read(PUSH_NOTIFY_TIMEOUT)
            .timeout_write(PUSH_NOTIFY_TIMEOUT)
            .redirects(0)
            .build()
    })
}

fn discard_response_body(response: ureq::Response) {
    let _ = std::io::copy(&mut response.into_reader().take(64 * 1024), &mut std::io::sink());
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CloudPushEventKind {
    Approval,
    Question,
    Finished,
    Failed,
    UsageLimit,
    PrChecksFailed,
    PrMerged,
    Alert,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CloudPushEvent {
    pub(crate) kind: CloudPushEventKind,
    /// Original mobile wire notice kind name (e.g. `"bot_question"`, `"run_approval_gate"`,
    /// `"approval"`, `"finished"`) used when evaluating persisted per-device filters.
    pub(crate) notice_kind_name: &'static str,
    /// Whether this notice waits on the user (`needsMe` session override).
    pub(crate) needs_me: bool,
    /// Whether this notice is global (not scoped to a single session's `Only` filter).
    pub(crate) global_scope: bool,
    pub(crate) session_id: Option<String>,
    pub(crate) tab_id: Option<String>,
    /// Rich notification title (encrypted per-device; never sent in plaintext).
    pub(crate) title: String,
    /// Rich notification body (encrypted per-device; never sent in plaintext).
    pub(crate) body: String,
    /// Optional session title (encrypted per-device; never sent in plaintext).
    pub(crate) session_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EncryptedPushPlaintext {
    pub(crate) v: u8,
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) kind: CloudPushEventKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) session_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) machine_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CloudPushNotifyPayload {
    pub(crate) host_id: String,
    pub(crate) relay_host_id: String,
    pub(crate) session_id: String,
    pub(crate) event_kind: CloudPushEventKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) pane_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) host_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) encrypted_payloads: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) exclude_device_ids: Option<Vec<String>>,
}

pub(crate) fn is_safe_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_ID_LEN
        && !value.contains("::")
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

pub(crate) fn decode_curve25519_public_key(raw_b64: &str) -> Option<[u8; 32]> {
    let bytes = general_purpose::STANDARD.decode(raw_b64.trim()).ok()?;
    let key: [u8; 32] = bytes.try_into().ok()?;
    // Reject all-zero low-order public key.
    if key.iter().all(|&b| b == 0) {
        return None;
    }
    Some(key)
}

fn hash_opaque_id(raw: &str) -> String {
    let digest = Sha256::digest(raw.as_bytes());
    let mut out = String::with_capacity(5 + 24);
    out.push_str("sess_");
    for byte in &digest[..12] {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn truncate_clean(raw: &str, max_chars: usize) -> String {
    let mut cleaned = String::new();
    let mut last_was_space = false;
    for ch in raw.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !cleaned.is_empty() && !last_was_space {
                cleaned.push(' ');
                last_was_space = true;
            }
        } else {
            cleaned.push(ch);
            last_was_space = false;
        }
        if cleaned.chars().count() >= max_chars {
            break;
        }
    }
    cleaned.trim().to_string()
}

fn sanitize_host_label(raw: Option<&str>) -> Option<String> {
    let cleaned = truncate_clean(raw?, MAX_HOST_LABEL_LEN);
    if cleaned.is_empty() { None } else { Some(cleaned) }
}

/// Encrypts `plaintext` for `recipient_public_key_b64` using ephemeral X25519 +
/// HKDF-SHA256 + AES-256-GCM. Wire format (base64):
/// `[version: 1 byte = 0x01] || [ephemeral_pub: 32 bytes] || [nonce: 12 bytes] || [ciphertext + 16-byte tag]`
pub(crate) fn encrypt_push_envelope(
    recipient_public_key_b64: &str,
    plaintext: &EncryptedPushPlaintext,
) -> Option<String> {
    let recipient_bytes = decode_curve25519_public_key(recipient_public_key_b64)?;
    let recipient_pk = X25519PublicKey::from(recipient_bytes);

    let mut eph_secret_bytes = [0u8; 32];
    OsRng.fill_bytes(&mut eph_secret_bytes);
    let eph_secret = StaticSecret::from(eph_secret_bytes);
    eph_secret_bytes.zeroize();
    let eph_pk = X25519PublicKey::from(&eph_secret);

    let shared = eph_secret.diffie_hellman(&recipient_pk);
    if !shared.was_contributory() {
        return None;
    }

    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(eph_pk.as_bytes());
    salt[32..].copy_from_slice(recipient_pk.as_bytes());

    let hk = Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes());
    let mut aes_key = [0u8; 32];
    hk.expand(PUSH_E2EE_INFO, &mut aes_key).ok()?;

    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);

    let json_bytes = serde_json::to_vec(plaintext).ok()?;
    let cipher = Aes256Gcm::new((&aes_key).into());
    aes_key.zeroize();

    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &json_bytes,
                aad: PUSH_E2EE_INFO,
            },
        )
        .ok()?;

    let mut wire = Vec::with_capacity(1 + 32 + 12 + ciphertext.len());
    wire.push(PUSH_E2EE_VERSION);
    wire.extend_from_slice(eph_pk.as_bytes());
    wire.extend_from_slice(&nonce_bytes);
    wire.extend_from_slice(&ciphertext);

    let encoded = general_purpose::STANDARD.encode(wire);
    // Guard against APNs payload bloat (backend cap is 2048 chars).
    if encoded.len() > 2048 {
        return None;
    }
    Some(encoded)
}

pub(crate) fn build_push_payload(
    relay_host_id: &str,
    host_label: Option<&str>,
    event: &CloudPushEvent,
    recipients: &[(String, String)],
    excluded_device_ids: &[String],
) -> CloudPushNotifyPayload {
    let (session_id, routable_session) = match event.session_id.as_deref().map(str::trim) {
        Some(id) if is_safe_opaque_id(id) => (id.to_string(), true),
        Some(id) if !id.is_empty() => (hash_opaque_id(id), false),
        _ => ("desktop-session".to_string(), false),
    };
    // Only attach `pane_key` when `session_id` is a real routable session id;
    // otherwise mobile falls back cleanly to `openHost`.
    let pane_key = if routable_session {
        event
            .tab_id
            .as_deref()
            .map(str::trim)
            .filter(|id| is_safe_opaque_id(id))
            .map(str::to_string)
    } else {
        None
    };

    let sanitized_host = sanitize_host_label(host_label);
    let encrypted_payloads = if !recipients.is_empty()
        && (!event.title.trim().is_empty() || !event.body.trim().is_empty())
    {
        let plaintext = EncryptedPushPlaintext {
            v: PUSH_E2EE_VERSION,
            title: truncate_clean(&event.title, MAX_TITLE_CHARS),
            body: truncate_clean(&event.body, MAX_BODY_CHARS),
            kind: event.kind,
            session_title: event
                .session_title
                .as_deref()
                .map(|s| truncate_clean(s, MAX_SESSION_TITLE_CHARS))
                .filter(|s| !s.is_empty()),
            machine_name: sanitized_host.clone(),
        };
        let mut map = BTreeMap::new();
        for (relay_device_id, push_pk) in recipients.iter().take(MAX_ENCRYPTED_RECIPIENTS) {
            if !is_safe_opaque_id(relay_device_id) {
                continue;
            }
            if let Some(envelope) = encrypt_push_envelope(push_pk, &plaintext) {
                map.insert(relay_device_id.clone(), envelope);
            }
        }
        if map.is_empty() { None } else { Some(map) }
    } else {
        None
    };

    let mut exclude_list = Vec::new();
    let mut seen_excluded = std::collections::HashSet::new();
    for relay_device_id in excluded_device_ids.iter().take(MAX_EXCLUDED_DEVICES) {
        let trimmed = relay_device_id.trim();
        if is_safe_opaque_id(trimmed) && seen_excluded.insert(trimmed.to_string()) {
            exclude_list.push(trimmed.to_string());
        }
    }
    let exclude_device_ids = if exclude_list.is_empty() { None } else { Some(exclude_list) };

    CloudPushNotifyPayload {
        host_id: relay_host_id.to_string(),
        relay_host_id: relay_host_id.to_string(),
        session_id,
        event_kind: event.kind,
        pane_key,
        host_label: sanitized_host,
        encrypted_payloads,
        exclude_device_ids,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CloudPushOutcome {
    Sent,
    Unauthorized,
    RateLimited,
    HttpStatus(u16),
    TransportError,
}

pub(crate) fn send_push_notify(
    api_base_url: &str,
    access_token: &str,
    payload: &CloudPushNotifyPayload,
) -> CloudPushOutcome {
    let url = format!("{}{}", api_base_url.trim_end_matches('/'), PUSH_NOTIFY_PATH);
    let body = match serde_json::to_value(payload) {
        Ok(body) => body,
        Err(_) => return CloudPushOutcome::TransportError,
    };
    match push_agent()
        .post(&url)
        .timeout(PUSH_NOTIFY_TIMEOUT)
        .set("Authorization", &format!("Bearer {access_token}"))
        .send_json(body)
    {
        Ok(response) => {
            discard_response_body(response);
            CloudPushOutcome::Sent
        }
        Err(ureq::Error::Status(status, response)) => {
            discard_response_body(response);
            match status {
                401 => {
                    log::debug!("cloud push notify rejected with HTTP 401 (will retry after token refresh)");
                    CloudPushOutcome::Unauthorized
                }
                429 => {
                    log::warn!("cloud push notify rate limited (HTTP 429)");
                    CloudPushOutcome::RateLimited
                }
                other => {
                    log::warn!("cloud push notify failed with HTTP {other}");
                    CloudPushOutcome::HttpStatus(other)
                }
            }
        }
        Err(ureq::Error::Transport(err)) => {
            log::warn!("cloud push notify transport error: {}", err.kind());
            CloudPushOutcome::TransportError
        }
    }
}

/// Sends a metadata-only push notification and retries once with a refreshed
/// access token when the API rejects the current bearer token with HTTP 401.
/// When `allow_unfiltered_fallback` is true and an older server rejects
/// `excludeDeviceIds` with HTTP 400, retries once without `excludeDeviceIds`
/// for zero-downtime rollout compatibility.
pub(crate) fn send_push_notify_with_retry(
    api_base_url: &str,
    access_token: &str,
    payload: &CloudPushNotifyPayload,
    allow_unfiltered_fallback: bool,
    refresh_token: impl FnOnce() -> Option<String>,
) -> CloudPushOutcome {
    let mut active_token = access_token.to_string();
    let mut outcome = send_push_notify(api_base_url, &active_token, payload);
    if outcome == CloudPushOutcome::Unauthorized {
        if let Some(refreshed) = refresh_token() {
            if refreshed != active_token {
                active_token = refreshed;
                outcome = send_push_notify(api_base_url, &active_token, payload);
            }
        }
    }
    if allow_unfiltered_fallback
        && outcome == CloudPushOutcome::HttpStatus(400)
        && payload.exclude_device_ids.is_some()
    {
        log::debug!("cloud push notify returned HTTP 400 with excludeDeviceIds; retrying without excludeDeviceIds for older server compatibility");
        let mut fallback = payload.clone();
        fallback.exclude_device_ids = None;
        return send_push_notify(api_base_url, &active_token, &fallback);
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn decrypt_push_envelope(
        recipient_secret: &[u8; 32],
        envelope_b64: &str,
    ) -> EncryptedPushPlaintext {
        let wire = general_purpose::STANDARD.decode(envelope_b64).unwrap();
        assert_eq!(wire[0], PUSH_E2EE_VERSION);
        let eph_pk_bytes: [u8; 32] = wire[1..33].try_into().unwrap();
        let nonce_bytes: [u8; 12] = wire[33..45].try_into().unwrap();
        let ciphertext = &wire[45..];

        let secret = StaticSecret::from(*recipient_secret);
        let recipient_pk = X25519PublicKey::from(&secret);
        let eph_pk = X25519PublicKey::from(eph_pk_bytes);
        let shared = secret.diffie_hellman(&eph_pk);
        assert!(shared.was_contributory());

        let mut salt = [0u8; 64];
        salt[..32].copy_from_slice(eph_pk.as_bytes());
        salt[32..].copy_from_slice(recipient_pk.as_bytes());
        let hk = Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes());
        let mut aes_key = [0u8; 32];
        hk.expand(PUSH_E2EE_INFO, &mut aes_key).unwrap();

        let cipher = Aes256Gcm::new((&aes_key).into());
        let plaintext = cipher
            .decrypt(
                Nonce::from_slice(&nonce_bytes),
                Payload {
                    msg: ciphertext,
                    aad: PUSH_E2EE_INFO,
                },
            )
            .unwrap();
        serde_json::from_slice(&plaintext).unwrap()
    }

    #[test]
    fn builds_metadata_only_payload_and_hashes_paths() {
        let payload = build_push_payload(
            "host_1234567890ab",
            Some("MacBook\nPro\t16"),
            &CloudPushEvent {
                kind: CloudPushEventKind::Approval,
                notice_kind_name: "approval",
                needs_me: true,
                global_scope: false,
                session_id: Some("sess-42".into()),
                tab_id: Some("tab-1".into()),
                title: "Secret session needs approval".into(),
                body: "Run: rm -rf /tmp/test".into(),
                session_title: Some("Secret session".into()),
            },
            &[],
            &[],
        );
        assert_eq!(payload.host_id, "host_1234567890ab");
        assert_eq!(payload.relay_host_id, "host_1234567890ab");
        assert_eq!(payload.session_id, "sess-42");
        assert_eq!(payload.pane_key.as_deref(), Some("tab-1"));
        assert_eq!(payload.event_kind, CloudPushEventKind::Approval);
        assert_eq!(payload.host_label.as_deref(), Some("MacBook Pro 16"));
        assert!(payload.encrypted_payloads.is_none());
        assert!(payload.exclude_device_ids.is_none());
        let serialized = serde_json::to_string(&payload).unwrap();
        assert!(!serialized.contains("Secret session"));
        assert!(!serialized.contains("rm -rf"));

        // Hashed session_id clears pane_key even when tab_id is opaque so mobile
        // falls back to `openHost` rather than routing to `/session/sess_...`.
        let hashed = build_push_payload(
            "host_1234567890ab",
            Some("   \n\t  "),
            &CloudPushEvent {
                kind: CloudPushEventKind::Question,
                notice_kind_name: "question",
                needs_me: true,
                global_scope: false,
                session_id: Some("repo::/Users/alice/secret-project".into()),
                tab_id: Some("tab-1".into()),
                title: "Question".into(),
                body: "Which branch?".into(),
                session_title: None,
            },
            &[],
            &[],
        );
        assert!(hashed.session_id.starts_with("sess_"));
        assert_eq!(hashed.session_id.len(), 29);
        assert!(hashed.pane_key.is_none());
        assert!(hashed.host_label.is_none());
        let json = serde_json::to_string(&hashed).unwrap();
        assert!(!json.contains("alice"));
        assert!(!json.contains("secret-project"));

        // Empty session_id falls back to desktop-session and omits pane_key;
        // UTF-8 host_label truncates safely at 40 chars.
        let fallback = build_push_payload(
            "host_1234567890ab",
            Some(&"é".repeat(60)),
            &CloudPushEvent {
                kind: CloudPushEventKind::Finished,
                notice_kind_name: "finished",
                needs_me: false,
                global_scope: false,
                session_id: None,
                tab_id: Some("tab-2".into()),
                title: "Done".into(),
                body: "All checks passed.".into(),
                session_title: None,
            },
            &[],
            &["dev-muted-1".into(), "dev-muted-1".into(), "../bad".into()],
        );
        assert_eq!(fallback.session_id, "desktop-session");
        assert!(fallback.pane_key.is_none());
        assert_eq!(fallback.event_kind, CloudPushEventKind::Finished);
        assert_eq!(fallback.host_label.as_deref().map(|s| s.chars().count()), Some(40));
        assert_eq!(fallback.exclude_device_ids, Some(vec!["dev-muted-1".into()]));
    }

    #[test]
    fn encrypts_rich_notification_preview_per_device_without_leaking_plaintext() {
        let secret_a = [7u8; 32];
        let pk_a = X25519PublicKey::from(&StaticSecret::from(secret_a));
        let pk_a_b64 = general_purpose::STANDARD.encode(pk_a.as_bytes());

        let payload = build_push_payload(
            "host_1234567890ab",
            Some("Paresh's MacBook Pro"),
            &CloudPushEvent {
                kind: CloudPushEventKind::Finished,
                notice_kind_name: "finished",
                needs_me: false,
                global_scope: false,
                session_id: Some("sess-42".into()),
                tab_id: Some("tab-1".into()),
                title: "Fix Apple Push finished".into(),
                body: "PR #435 deployed and verified on iPhone.".into(),
                session_title: Some("Fix Apple Push".into()),
            },
            &[("dev-ios-1".into(), pk_a_b64.clone())],
            &[],
        );

        let serialized = serde_json::to_string(&payload).unwrap();
        assert!(!serialized.contains("Fix Apple Push"));
        assert!(!serialized.contains("PR #435"));
        assert!(serialized.contains("\"eventKind\":\"finished\""));

        let envelopes = payload.encrypted_payloads.as_ref().unwrap();
        let envelope = envelopes.get("dev-ios-1").unwrap();
        let decrypted = decrypt_push_envelope(&secret_a, envelope);
        assert_eq!(decrypted.v, 1);
        assert_eq!(decrypted.title, "Fix Apple Push finished");
        assert_eq!(decrypted.body, "PR #435 deployed and verified on iPhone.");
        assert_eq!(decrypted.kind, CloudPushEventKind::Finished);
        assert_eq!(decrypted.session_title.as_deref(), Some("Fix Apple Push"));
        assert_eq!(decrypted.machine_name.as_deref(), Some("Paresh's MacBook Pro"));

        // Cross-language golden vector encrypted by Apple CryptoKit (`PushCryptoCore.swift`)
        // for `secret_a = [7u8; 32]`: proves byte-for-byte X25519 + HKDF-SHA256 + AES-256-GCM interop.
        assert_eq!(pk_a_b64, "E75P6uryBMf9M1j8nAByGIHRdCeBKCJ+xnTzf3/pe20=");
        let swift_vector = "AVfbSzWfI65eFG5OJRIFZwRyJQY0jBUMFHU9DJM9BNQhAwMDAwMDAwMDAwMDV9ZA/bFBAi8dD+iBXTCELKGEX5cNaddMuTJexAl6BQgTnBspAsTSTyCeayPQSiRr7Pa0OwEFOFw7qB9O0/NmGxh3B/JgrUOqkDabXUMDm2nIGWoavLGyMP9XhevlJ6nl9aYmL5o6B8UijIDLgjRDY0krmfT18AM48u93J5BkCRCzRJkMRsntlc1J5+lC4A==";
        let cross_decrypted = decrypt_push_envelope(&secret_a, swift_vector);
        assert_eq!(cross_decrypted.v, 1);
        assert_eq!(cross_decrypted.title, "Build succeeded");
        assert_eq!(cross_decrypted.body, "Ready for TestFlight");
        assert_eq!(cross_decrypted.kind, CloudPushEventKind::Finished);
        assert_eq!(cross_decrypted.session_title.as_deref(), Some("Release"));
        assert_eq!(cross_decrypted.machine_name.as_deref(), Some("Mac"));
    }

    #[test]
    fn posts_bearer_authenticated_metadata_to_desktop_push_notify() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_bytes = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                if n == 0 {
                    break;
                }
                req_bytes.extend_from_slice(&buf[..n]);
                if let Some(sep) = req_bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let headers = String::from_utf8_lossy(&req_bytes[..sep]);
                    let content_len = headers
                        .lines()
                        .find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.eq_ignore_ascii_case("content-length")
                                .then(|| v.trim().parse::<usize>().ok())
                                .flatten()
                        })
                        .unwrap_or(0);
                    if req_bytes.len() >= sep + 4 + content_len {
                        break;
                    }
                }
            }
            let req = String::from_utf8_lossy(&req_bytes).to_string();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{\"sent\":1}")
                .unwrap();
            req
        });

        let payload = build_push_payload(
            "host_1234567890ab",
            Some("Work Mac"),
            &CloudPushEvent {
                kind: CloudPushEventKind::Question,
                notice_kind_name: "question",
                needs_me: true,
                global_scope: false,
                session_id: Some("sess-99".into()),
                tab_id: Some("tab-3".into()),
                title: "Refactor needs your answer".into(),
                body: "Deploy now?".into(),
                session_title: Some("Refactor".into()),
            },
            &[],
            &[],
        );
        let outcome = send_push_notify(&format!("http://{addr}"), "desktop-access-tok", &payload);
        assert_eq!(outcome, CloudPushOutcome::Sent);

        let captured = server.join().unwrap();
        assert!(captured.starts_with("POST /v1/desktop/push/notify HTTP/1.1"));
        assert!(captured.contains("Authorization: Bearer desktop-access-tok"));
        assert!(captured.contains("\"eventKind\":\"question\""));
        assert!(captured.contains("\"sessionId\":\"sess-99\""));
        assert!(captured.contains("\"paneKey\":\"tab-3\""));
    }

    #[test]
    fn classifies_non_2xx_push_notify_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for response in [
                b"HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".as_slice(),
                b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".as_slice(),
                b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".as_slice(),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut req_bytes = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = stream.read(&mut buf).unwrap();
                    if n == 0 {
                        break;
                    }
                    req_bytes.extend_from_slice(&buf[..n]);
                    if let Some(sep) = req_bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&req_bytes[..sep]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if req_bytes.len() >= sep + 4 + content_len {
                            break;
                        }
                    }
                }
                stream.write_all(response).unwrap();
            }
        });

        let payload = build_push_payload(
            "host_1234567890ab",
            None,
            &CloudPushEvent {
                kind: CloudPushEventKind::Alert,
                notice_kind_name: "alert",
                needs_me: false,
                global_scope: false,
                session_id: Some("sess-1".into()),
                tab_id: None,
                title: "Alert".into(),
                body: "Body".into(),
                session_title: None,
            },
            &[],
            &[],
        );
        assert_eq!(
            send_push_notify(&format!("http://{addr}"), "tok", &payload),
            CloudPushOutcome::RateLimited
        );
        assert_eq!(
            send_push_notify(&format!("http://{addr}"), "tok", &payload),
            CloudPushOutcome::Unauthorized
        );
        assert_eq!(
            send_push_notify(&format!("http://{addr}"), "tok", &payload),
            CloudPushOutcome::HttpStatus(503)
        );
        server.join().unwrap();
    }

    #[test]
    fn retries_without_exclude_device_ids_when_older_server_returns_400() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let mut captured = Vec::new();
            for response in [
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 42\r\n\r\n{\"error\":\"unexpected_push_payload_field\"}".as_slice(),
                b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 10\r\n\r\n{\"sent\":1}".as_slice(),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut req_bytes = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let n = stream.read(&mut buf).unwrap();
                    if n == 0 {
                        break;
                    }
                    req_bytes.extend_from_slice(&buf[..n]);
                    if let Some(sep) = req_bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&req_bytes[..sep]);
                        let content_len = headers
                            .lines()
                            .find_map(|line| {
                                let (k, v) = line.split_once(':')?;
                                k.eq_ignore_ascii_case("content-length")
                                    .then(|| v.trim().parse::<usize>().ok())
                                    .flatten()
                            })
                            .unwrap_or(0);
                        if req_bytes.len() >= sep + 4 + content_len {
                            break;
                        }
                    }
                }
                captured.push(String::from_utf8_lossy(&req_bytes).to_string());
                stream.write_all(response).unwrap();
            }
            captured
        });

        let payload = build_push_payload(
            "host_1234567890ab",
            Some("Work Mac"),
            &CloudPushEvent {
                kind: CloudPushEventKind::Finished,
                notice_kind_name: "finished",
                needs_me: false,
                global_scope: false,
                session_id: Some("sess-1".into()),
                tab_id: None,
                title: "Done".into(),
                body: "Body".into(),
                session_title: None,
            },
            &[],
            &["dev-excluded-1".into()],
        );
        let outcome = send_push_notify_with_retry(&format!("http://{addr}"), "tok", &payload, true, || None);
        assert_eq!(outcome, CloudPushOutcome::Sent);
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].contains("\"excludeDeviceIds\":[\"dev-excluded-1\"]"));
        assert!(!requests[1].contains("excludeDeviceIds"));
    }

    #[test]
    fn mobile_push_settings_respects_master_and_per_kind_switches() {
        let mut settings = crate::store::settings::MobilePushSettings::default();
        assert!(settings.allows_kind(CloudPushEventKind::Approval));
        assert!(settings.allows_kind(CloudPushEventKind::Question));
        assert!(settings.allows_kind(CloudPushEventKind::Finished));
        assert!(settings.allows_kind(CloudPushEventKind::Failed));
        assert!(settings.allows_kind(CloudPushEventKind::PrChecksFailed));
        assert!(!settings.allows_kind(CloudPushEventKind::UsageLimit));
        assert!(!settings.allows_kind(CloudPushEventKind::PrMerged));

        settings.finished = false;
        assert!(!settings.allows_kind(CloudPushEventKind::Finished));
        assert!(settings.allows_kind(CloudPushEventKind::Approval));

        settings.enabled = false;
        assert!(!settings.allows_kind(CloudPushEventKind::Approval));
        assert!(!settings.allows_kind(CloudPushEventKind::Alert));
    }
}
