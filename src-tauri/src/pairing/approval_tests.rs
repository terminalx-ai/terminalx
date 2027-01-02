//! PRO-314 (docs/PAIRING-APPROVAL.md): a QR pairing waits for approval on the
//! Mac, devices carry fingerprints and connection paths, a disconnect keeps
//! the pairing, and the Mac stays awake only while a phone is connected.
//!
//! Phones here run the real v2 handshake over an in-memory WebSocket against
//! `handle_e2ee_socket`; secrets live in an in-memory store. A runtime stub
//! accepts registration so approved phones can complete authentication.
use super::crypto::{E2eeClientHandshake, E2eeSession};
use base64::{engine::general_purpose, Engine as _};
use super::*;
use crate::keychain::testing::MemorySecrets;
use serde_json::json;
use std::time::Duration;
use tokio::io::DuplexStream;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::protocol::Role;

const PENDING: &str = "pending-phone";
const PENDING_TOKEN: &str = "pending-credential";
const PHONE: [u8; 32] = [0x21; 32];
const OTHER_PHONE: [u8; 32] = [0x42; 32];

struct Fixture {
    manager: Arc<PairingManager>,
    store: MemorySecrets,
    host: HostKeypair,
    _home: crate::store::TempHome,
}

#[derive(Default)]
struct ApprovalOwner(crate::local_runtime::client::Build);

impl crate::phone::Owner for ApprovalOwner {
    fn attachment(&self) -> Result<crate::local_runtime::client::AttachmentIdentity> {
        Ok(crate::local_runtime::client::AttachmentIdentity {
            epoch: "test-epoch".into(),
            lease: "test-lease".into(),
        })
    }
    fn mobile(&self, _: &crate::local_runtime::mobile::Actor, method: &str, _: serde_json::Value) -> Result<serde_json::Value> {
        assert!(matches!(method, "register" | "check" | "close"), "{method}");
        Ok(serde_json::Value::Null)
    }
    fn build(&self) -> &crate::local_runtime::client::Build { &self.0 }
    fn disconnect(&self) {}
}

fn manager(ttl_ms: i64) -> (Arc<PairingManager>, MemorySecrets, crate::store::TempHome) {
    manager_on(ttl_ms, direct::PORT)
}

/// A manager whose own phone listener, once started, takes `port`.
fn manager_on(ttl_ms: i64, port: u16) -> (Arc<PairingManager>, MemorySecrets, crate::store::TempHome) {
    let home = crate::store::temp_home();
    let store = MemorySecrets::default();
    let mut manager = PairingManager::new(Arc::new(AccountManager::default()));
    manager.direct_port = port;
    manager.secrets = PairingSecrets::with_store(Arc::new(store.clone()));
    manager.approval_ttl_ms = ttl_ms;
    manager.secrets.configure("test.terminalx.pairing-approval").unwrap();
    manager.set_phone_owner_for_test(Arc::new(ApprovalOwner::default()));
    (Arc::new(manager), store, home)
}

#[cfg(target_os = "macos")]
#[test]
fn consent_key_distinguishes_missing_storage_entry_and_denied_read() {
    use crate::keychain::testing::Call;
    use ring::signature::KeyPair as _;

    let (manager, store, _home) = manager(1_000);
    let Err(missing) = manager.consent_key(false) else {
        panic!("a missing key must fail closed");
    };
    assert!(missing.to_string().contains("missing from Keychain"));
    assert!(missing.to_string().contains("Settings → Updates and devices → Machines and SSH"));

    let created = manager.consent_key(true).unwrap();
    let read = manager.consent_key(false).unwrap();
    assert_eq!(read.public_key().as_ref(), created.public_key().as_ref());

    store.fail_reads(true);
    let Err(denied) = manager.consent_key(false) else {
        panic!("a denied read must fail closed");
    };
    assert!(denied.to_string().contains("Unlock your login Keychain"));
    assert!(!format!("{denied:#}").contains("the store refused the read"));

    assert!(matches!(store.calls().as_slice(), [Call::Get, Call::Get, Call::Set(_), Call::Get, Call::Get]));
    store.fail_reads(false);
    assert!(manager.consent_key(false).is_ok(), "retry reads the key again");
}

fn entry(id: &str, token: &str) -> DeviceEntry {
    DeviceEntry {
        id: id.into(),
        label: "TerminalX Mobile".into(),
        platform: "mobile".into(),
        token: token_hash(token),
        scope: DeviceScope::Driver,
        provenance: DeviceProvenance::Explicit,
        bound_user_id: None,
        binding_generation: 0,
        public_key: String::new(),
        created_at: Utc::now().to_rfc3339(),
        last_seen_at: None,
        revoked_at: None,
        installation_id: None,
        created_request_id: None,
        fingerprint: None,
        approved_at: None,
        connection: None,
        last_seen_transport: None,
        push_public_key: None,
        notifications_enabled: None,
        notification_filter: None,
        let_in_by: None,
    }
}

/// What `generate_pairing` leaves behind once its code is shown.
fn fixture(ttl_ms: i64) -> Fixture {
    let (manager, store, home) = manager(ttl_ms);
    let mut settings = crate::store::settings::load();
    settings.pairing.remote_control = Some(true);
    crate::store::settings::save(&settings).unwrap();
    let host = manager.host_key(true).unwrap();
    manager.secrets.save_device_token(PENDING, PENDING_TOKEN).unwrap();
    manager.registry.add(entry(PENDING, PENDING_TOKEN)).unwrap();
    {
        let mut inner = manager.inner.lock().unwrap();
        inner.active_pairing = Some(PairingCode {
            pairing_url: "terminalx://pair?code=fixture".into(),
            expires_at: Utc::now().timestamp_millis() + OFFER_TTL_MS,
            connection_mode: PairingConnectionMode::Automatic,
            direct_available: true,
            transport: PairingTransport::Relay,
        });
        inner.pending_pairing_device = Some(PENDING.into());
    }
    Fixture { manager, store, host, _home: home }
}

struct Phone {
    socket: WebSocketStream<DuplexStream>,
    session: E2eeSession,
    key_b64: String,
    server: JoinHandle<Result<()>>,
}

/// One candidate of a phone with the long-lived key `secret`, through
/// `e2ee_auth` with `token`.
async fn connect(manager: &Arc<PairingManager>, host: &HostKeypair, secret: [u8; 32], relay: bool, token: &str, expected: Option<&str>) -> Phone {
    let (host_io, phone_io) = tokio::io::duplex(64 * 1024);
    let host_socket = WebSocketStream::from_raw_socket(host_io, Role::Server, Some(pairing_websocket_config())).await;
    let mut socket = WebSocketStream::from_raw_socket(phone_io, Role::Client, Some(pairing_websocket_config())).await;
    let relay_host_id = relay.then(|| host.host_id());
    let context = match &relay_host_id {
        Some(relay_host_id) => PairingConnectionContext::Relay {
            relay_host_id: relay_host_id.clone(),
            credential_kind: "invite".into(),
            basis_conn_id: "conn-1".into(),
        },
        None => PairingConnectionContext::Direct { direct_auth_id: "direct-1".into(), forwarded_id: None },
    };
    let (server_manager, expected) = (manager.clone(), expected.map(str::to_string));
    let server = tokio::spawn(async move { server_manager.handle_e2ee_socket(host_socket, context, expected, None).await.map(drop) });
    let (session, key_b64) = handshake(&mut socket, host, secret, relay_host_id.as_deref(), token).await;
    Phone { socket, session, key_b64, server }
}

/// The phone's side of the v2 handshake on `socket`, through `e2ee_auth`
/// with `token`: its session and its public key.
async fn handshake<S>(socket: &mut WebSocketStream<S>, host: &HostKeypair, secret: [u8; 32], relay_host_id: Option<&str>, token: &str) -> (E2eeSession, String)
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let transport = if relay_host_id.is_some() { "relay" } else { "direct" };
    let handshake = E2eeClientHandshake::with_secret(secret, &host.public_key_b64(), transport, relay_host_id).unwrap();
    let key_b64 = handshake.hello().client_public_key_b64.clone();
    socket.send(Message::Text(serde_json::to_string(handshake.hello()).unwrap().into())).await.unwrap();
    let ready = socket.next().await.unwrap().unwrap().into_text().unwrap();
    let mut session = handshake.accept_ready(&ready).unwrap();
    let auth = json!({ "type": "e2ee_auth", "v": 2, "transcriptHashB64": session.transcript_hash_b64, "deviceToken": token });
    let frame = session.seal(auth.to_string().as_bytes(), PayloadKind::Text).unwrap();
    socket.send(Message::Text(general_purpose::STANDARD.encode(frame).into())).await.unwrap();
    (session, key_b64)
}

async fn connect_pending(fixture: &Fixture, secret: [u8; 32], relay: bool) -> Phone {
    connect(&fixture.manager, &fixture.host, secret, relay, PENDING_TOKEN, relay.then_some(PENDING)).await
}

/// The phone's next message: `true` for `e2ee_authenticated`, `false` when
/// the Mac closed the connection instead.
async fn authenticated(phone: &mut Phone) -> bool {
    answer(phone).await == Answer::Authenticated
}

#[derive(Debug, PartialEq)]
enum Answer {
    Authenticated,
    /// The Mac's own refusal, with its reason.
    Refused(String),
    Closed,
}

async fn answer(phone: &mut Phone) -> Answer {
    let next = tokio::time::timeout(Duration::from_secs(5), phone.socket.next()).await.expect("the Mac answered the phone");
    match next {
        Some(Ok(Message::Text(text))) => {
            let frame = general_purpose::STANDARD.decode(text.as_bytes()).unwrap();
            let message: serde_json::Value = serde_json::from_slice(&phone.session.open(&frame, PayloadKind::Text).unwrap()).unwrap();
            match message["type"].as_str() {
                Some("e2ee_authenticated") => {
                    assert_eq!(message["transcriptHashB64"], phone.session.transcript_hash_b64.as_str());
                    Answer::Authenticated
                }
                Some("pairing_refused") => {
                    assert_eq!(message["v"], 1, "{message}");
                    Answer::Refused(message["reason"].as_str().unwrap().to_string())
                }
                _ => panic!("unexpected message before authentication: {message}"),
            }
        }
        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => Answer::Closed,
        Some(Ok(other)) => panic!("unexpected frame before authentication: {other:?}"),
    }
}

/// Nothing reaches the phone for a while: it is still waiting.
async fn still_waiting(phone: &mut Phone) {
    assert!(tokio::time::timeout(Duration::from_millis(300), phone.socket.next()).await.is_err(), "the phone was answered before approval");
}

async fn eventually(what: &str, mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
}

async fn pending_request(manager: &PairingManager) -> PairingApprovalRequest {
    eventually("a pending approval", || manager.status().pending_approval.is_some()).await;
    manager.status().pending_approval.unwrap()
}

fn saved(manager: &PairingManager, id: &str) -> Option<DeviceEntry> {
    manager.registry.list().unwrap().into_iter().find(|device| device.id == id)
}

/// No device, no Keychain token, no code: nothing of the pairing is left.
fn nothing_left(fixture: &Fixture) {
    assert!(fixture.manager.registry.list().unwrap().is_empty());
    let service = fixture.manager.secrets.service_name().unwrap();
    assert_eq!(fixture.store.stored(service, &format!("device-{PENDING}")), None);
    let status = fixture.manager.status();
    assert!(status.pending_approval.is_none());
    assert!(status.active_pairing.is_none());
    assert!(status.devices.is_empty());
    assert!(fixture.manager.inner.lock().unwrap().pending_pairing_device.is_none());
}

#[tokio::test]
async fn approval_holds_both_racing_connections_then_releases_them_together() {
    let fixture = fixture(APPROVAL_TTL_MS);
    let mut direct = connect_pending(&fixture, PHONE, false).await;
    let request = pending_request(&fixture.manager).await;
    let expected = fingerprint::fingerprint_b64(fixture.host.public(), &direct.key_b64, &token_hash(PENDING_TOKEN)).unwrap();
    assert_eq!((request.device_id.as_str(), request.fingerprint.as_str(), request.transport), (PENDING, expected.as_str(), PairingTransport::Direct));
    assert_eq!(request.expires_at - request.requested_at, APPROVAL_TTL_MS);
    // The phone's Relay candidate, with the same key, waits on the same request.
    let mut relay = connect_pending(&fixture, PHONE, true).await;
    still_waiting(&mut direct).await;
    still_waiting(&mut relay).await;
    assert_eq!(fixture.manager.status().pending_approval, Some(request.clone()));
    let waiting = saved(&fixture.manager, PENDING).unwrap();
    assert_eq!((waiting.approved_at.as_deref(), waiting.last_seen_at.as_deref()), (None, None));
    assert!(fixture.manager.status().devices.is_empty());

    // The code's own expiry does not cut the pending approval short.
    fixture.manager.inner.lock().unwrap().active_pairing.as_mut().unwrap().expires_at = Utc::now().timestamp_millis() - 1;
    assert_eq!(fixture.manager.status().pending_approval, Some(request.clone()));
    assert!(saved(&fixture.manager, PENDING).is_some());

    assert!(fixture.manager.approve_pairing("another-request").is_err());
    let status = fixture.manager.approve_pairing(&request.request_id).unwrap();
    assert!(status.pending_approval.is_none());
    // Pinned to the compared key before any candidate goes on.
    let approved = saved(&fixture.manager, PENDING).unwrap();
    assert_eq!((approved.public_key.as_str(), approved.approved_at.is_some()), (direct.key_b64.as_str(), true));
    assert!(authenticated(&mut direct).await);
    assert!(authenticated(&mut relay).await);

    let device = saved(&fixture.manager, PENDING).unwrap();
    assert!(device.approved_at.is_some());
    assert_eq!(device.fingerprint.as_deref(), Some(expected.as_str()));
    assert_eq!(device.public_key, direct.key_b64);
    assert!(device.last_seen_at.is_some());
    assert!(device.last_seen_transport.is_some());
    let status = fixture.manager.status();
    assert!(status.active_pairing.is_none());
    assert_eq!(status.devices.iter().map(|device| device.id.as_str()).collect::<Vec<_>>(), [PENDING]);
    for mut phone in [direct, relay] {
        phone.socket.close(None).await.unwrap();
        phone.server.await.unwrap().unwrap();
    }
}

/// A candidate that looked the device up just before the approval reaches the
/// gate with that stale entry after it, even after the first candidate claimed
/// the code: it goes on, and no second request is opened.
#[tokio::test]
async fn a_candidate_that_looked_up_the_device_before_approval_still_goes_on() {
    let fixture = fixture(APPROVAL_TTL_MS);
    let stale = saved(&fixture.manager, PENDING).unwrap();
    let mut direct = connect_pending(&fixture, PHONE, false).await;
    let request = pending_request(&fixture.manager).await;
    fixture.manager.approve_pairing(&request.request_id).unwrap();
    assert!(authenticated(&mut direct).await);
    assert!(fixture.manager.inner.lock().unwrap().pending_pairing_device.is_none(), "the first candidate claimed the code");

    let (host_io, _phone_io) = tokio::io::duplex(1024);
    let mut late = WebSocketStream::from_raw_socket(host_io, Role::Server, None).await;
    let fingerprint = fingerprint::fingerprint_b64(fixture.host.public(), &direct.key_b64, &token_hash(PENDING_TOKEN)).unwrap();
    tokio::time::timeout(
        Duration::from_secs(1),
        fixture.manager.await_approval(&mut late, &stale, &direct.key_b64, &fingerprint, PairingTransport::Relay),
    )
    .await
    .expect("not held again")
    .map(|refused| assert_eq!(refused, None))
    .unwrap();
    assert!(fixture.manager.status().pending_approval.is_none());
}

#[tokio::test]
async fn a_second_phone_key_while_one_is_pending_is_refused_and_closed() {
    let fixture = fixture(APPROVAL_TTL_MS);
    let mut first = connect_pending(&fixture, PHONE, false).await;
    let request = pending_request(&fixture.manager).await;
    let mut other = connect_pending(&fixture, OTHER_PHONE, true).await;
    assert_eq!(answer(&mut other).await, Answer::Refused("another-phone".into()));
    let refused = other.server.await.unwrap().unwrap_err();
    assert!(format!("{refused:#}").contains("another-phone"), "{refused:#}");
    // The first phone's request is untouched.
    assert_eq!(fixture.manager.status().pending_approval, Some(request.clone()));
    still_waiting(&mut first).await;
    fixture.manager.approve_pairing(&request.request_id).unwrap();
    assert!(authenticated(&mut first).await);
    let device = saved(&fixture.manager, PENDING).unwrap();
    assert_eq!(device.public_key, first.key_b64);
}

#[tokio::test]
async fn decline_leaves_no_device_token_or_code() {
    let fixture = fixture(APPROVAL_TTL_MS);
    let service = fixture.manager.secrets.service_name().unwrap().to_string();
    assert!(fixture.store.stored(&service, &format!("device-{PENDING}")).is_some());
    let mut direct = connect_pending(&fixture, PHONE, false).await;
    let request = pending_request(&fixture.manager).await;
    let mut relay = connect_pending(&fixture, PHONE, true).await;
    still_waiting(&mut relay).await;

    assert!(fixture.manager.decline_pairing("another-request").is_err());
    let status = fixture.manager.decline_pairing(&request.request_id).unwrap();
    assert!(status.pending_approval.is_none() && status.active_pairing.is_none());
    // Each candidate is told in so many words, not just closed.
    assert_eq!(answer(&mut direct).await, Answer::Refused("not-approved".into()));
    assert_eq!(answer(&mut relay).await, Answer::Refused("not-approved".into()));
    for phone in [direct, relay] {
        let error = phone.server.await.unwrap().unwrap_err();
        assert!(format!("{error:#}").contains("not-approved"), "{error:#}");
    }
    nothing_left(&fixture);
    // The credential authenticates nothing any more.
    let mut again = connect_pending(&fixture, PHONE, false).await;
    assert_eq!(answer(&mut again).await, Answer::Closed);
    assert!(fixture.manager.decline_pairing(&request.request_id).is_err());
}

/// A credential the Mac does not hold is refused with 4401 on both legs, not
/// dropped: the phone tells it from a network failure and stops using that
/// pairing's diagnostics (#1315).
#[tokio::test]
async fn an_unknown_credential_is_closed_as_refused_on_both_legs() {
    let fixture = fixture(APPROVAL_TTL_MS);
    for relay in [false, true] {
        let mut phone = connect(&fixture.manager, &fixture.host, PHONE, relay, "revoked-or-unknown-token", None).await;
        let next = tokio::time::timeout(Duration::from_secs(5), phone.socket.next()).await.expect("the Mac answered the phone");
        let Some(Ok(Message::Close(Some(frame)))) = next else { panic!("relay={relay}: expected a close frame, got {next:?}") };
        assert_eq!(u16::from(frame.code), crate::phone::CREDENTIAL_REFUSED, "relay={relay}");
        let error = phone.server.await.unwrap().unwrap_err();
        assert!(format!("{error:#}").contains("credential was refused"), "{error:#}");
    }
}

#[tokio::test]
async fn an_approval_nobody_answers_times_out_and_leaves_no_device_token_or_code() {
    let fixture = fixture(300);
    let mut phone = connect_pending(&fixture, PHONE, true).await;
    let request = pending_request(&fixture.manager).await;
    assert_eq!(request.transport, PairingTransport::Relay);
    assert_eq!(answer(&mut phone).await, Answer::Refused("not-approved".into()));
    // The request and the code go at once; the device and its token right after.
    eventually("the approval to time out", || fixture.manager.status().pending_approval.is_none()).await;
    assert!(fixture.manager.status().active_pairing.is_none());
    let service = fixture.manager.secrets.service_name().unwrap().to_string();
    eventually("the device and its token to be discarded", || {
        fixture.manager.registry.list().unwrap().is_empty()
            && fixture.store.stored(&service, &format!("device-{PENDING}")).is_none()
    })
    .await;
    nothing_left(&fixture);
    assert!(fixture.manager.approve_pairing(&request.request_id).is_err());
}

#[tokio::test]
async fn no_new_approval_starts_once_the_code_expired() {
    let fixture = fixture(APPROVAL_TTL_MS);
    fixture.manager.inner.lock().unwrap().active_pairing.as_mut().unwrap().expires_at = Utc::now().timestamp_millis() - 1;
    let mut phone = connect_pending(&fixture, PHONE, false).await;
    assert_eq!(answer(&mut phone).await, Answer::Refused("code-inactive".into()));
    let error = phone.server.await.unwrap().unwrap_err();
    assert!(format!("{error:#}").contains("code-inactive"), "{error:#}");
    assert!(fixture.manager.inner.lock().unwrap().pending_approval.is_none());
}

#[tokio::test]
async fn phones_that_connected_before_are_not_held() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    let legacy_key = general_purpose::STANDARD.encode(HostKeypair::from_secret(PHONE).public());
    manager.registry.add(DeviceEntry { last_seen_at: Some(Utc::now().to_rfc3339()), public_key: legacy_key.clone(), ..entry("legacy", "legacy-credential") }).unwrap();
    manager.registry.add(DeviceEntry { last_seen_at: Some(Utc::now().to_rfc3339()), ..account_entry("automatic", "automatic-credential") }).unwrap();

    // Its fingerprint comes from the key it already connected with.
    let expected = fingerprint::fingerprint_b64(host.public(), &legacy_key, &token_hash("legacy-credential")).unwrap();
    let listed = manager.status().devices.into_iter().find(|device| device.id == "legacy").unwrap();
    assert_eq!((listed.fingerprint.as_deref(), listed.approved_at.as_deref()), (Some(expected.as_str()), None));

    let mut legacy = connect(&manager, &host, PHONE, false, "legacy-credential", None).await;
    assert_eq!(legacy.key_b64, legacy_key);
    assert!(authenticated(&mut legacy).await);
    let mut automatic = connect(&manager, &host, OTHER_PHONE, true, "automatic-credential", Some("automatic")).await;
    assert!(authenticated(&mut automatic).await);
    assert!(manager.status().pending_approval.is_none());

    let legacy = saved(&manager, "legacy").unwrap();
    assert_eq!((legacy.fingerprint.as_deref(), legacy.last_seen_transport), (Some(expected.as_str()), Some(PairingTransport::Direct)));
    let automatic = saved(&manager, "automatic").unwrap();
    assert_eq!(automatic.last_seen_transport, Some(PairingTransport::Relay));
    assert!(automatic.fingerprint.is_some() && automatic.approved_at.is_none());

    // An unclaimed QR device whose code is no longer active is refused.
    manager.registry.add(entry("stray", "stray-credential")).unwrap();
    let mut stray = connect(&manager, &host, PHONE, false, "stray-credential", None).await;
    assert!(!authenticated(&mut stray).await);
}

/// What `build_automatic_offer` leaves behind for a phone signed in to the account.
fn account_entry(id: &str, token: &str) -> DeviceEntry {
    DeviceEntry { provenance: DeviceProvenance::Automatic, bound_user_id: Some("user".into()), ..entry(id, token) }
}

/// The phone `secret`, through the account, on a pairing of its own.
async fn from_account(manager: &Arc<PairingManager>, host: &HostKeypair, secret: [u8; 32], id: &str) -> Phone {
    manager.registry.add(account_entry(id, id)).unwrap();
    connect(manager, host, secret, true, id, Some(id)).await
}

#[tokio::test]
async fn a_new_phone_of_the_account_is_asked_about_and_comes_back_without_a_question() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    let mut phone = from_account(&manager, &host, PHONE, "new").await;
    let request = pending_request(&manager).await;
    let expected = fingerprint::fingerprint_b64(host.public(), &phone.key_b64, &token_hash("new")).unwrap();
    assert_eq!((request.device_id.as_str(), request.from_account, request.fingerprint.as_str()), ("new", true, expected.as_str()));
    still_waiting(&mut phone).await;
    // Its other connection waits on the same question; another phone on the same pairing is refused.
    let mut direct = connect(&manager, &host, PHONE, false, "new", None).await;
    still_waiting(&mut direct).await;
    let mut other = connect(&manager, &host, OTHER_PHONE, true, "new", Some("new")).await;
    assert_eq!(answer(&mut other).await, Answer::Refused("another-phone".into()));

    manager.approve_pairing(&request.request_id).unwrap();
    assert!(authenticated(&mut phone).await);
    assert!(authenticated(&mut direct).await);
    assert!(saved(&manager, "new").unwrap().approved_at.is_some());

    // It lost its credential and signs in again: the same key, a new pairing.
    let approved_at = saved(&manager, "new").unwrap().approved_at.clone();
    let mut again = from_account(&manager, &host, PHONE, "again").await;
    assert!(authenticated(&mut again).await);
    assert!(manager.status().pending_approval.is_none());
    assert_eq!(saved(&manager, "again").unwrap().approved_at, approved_at, "a returning approved phone keeps its approval");
    // The key of somebody else's phone is not that one's.
    let mut stranger = from_account(&manager, &host, OTHER_PHONE, "stranger").await;
    let request = pending_request(&manager).await;
    assert_eq!(request.device_id, "stranger");
    manager.decline_pairing(&request.request_id).unwrap();
    assert_eq!(answer(&mut stranger).await, Answer::Refused("not-approved".into()));
    assert!(saved(&manager, "stranger").is_none());

    // Taken out here, it is asked about again, whatever other pairing it still has.
    manager.registry.revoke("new").unwrap();
    let mut revoked = from_account(&manager, &host, PHONE, "revoked").await;
    assert_eq!(pending_request(&manager).await.device_id, "revoked");
    still_waiting(&mut revoked).await;
}

#[tokio::test]
async fn returning_legacy_explicit_phone_gets_approval_while_unapproved_account_phone_stays_unapproved() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    let seen = "2026-10-01T00:00:00Z".to_string();
    let legacy_auto_key = general_purpose::STANDARD.encode(HostKeypair::from_secret(PHONE).public());
    let legacy_qr_key = general_purpose::STANDARD.encode(HostKeypair::from_secret(OTHER_PHONE).public());
    manager.registry.add(DeviceEntry {
        public_key: legacy_auto_key,
        last_seen_at: Some(seen.clone()),
        ..account_entry("legacy-auto", "legacy-auto")
    }).unwrap();
    manager.registry.add(DeviceEntry {
        public_key: legacy_qr_key,
        last_seen_at: Some(seen.clone()),
        ..entry("legacy-qr", "legacy-qr")
    }).unwrap();

    // A legacy unapproved account phone still recovers without blocking, but stays unapproved for one-time review.
    let mut auto_recovered = from_account(&manager, &host, PHONE, "auto-recovered").await;
    assert!(authenticated(&mut auto_recovered).await);
    assert!(saved(&manager, "auto-recovered").unwrap().approved_at.is_none());

    // A legacy QR-paired phone was let in by a person on this computer, so recovering via account carries approval.
    let mut qr_recovered = from_account(&manager, &host, OTHER_PHONE, "qr-recovered").await;
    assert!(authenticated(&mut qr_recovered).await);
    assert_eq!(saved(&manager, "qr-recovered").unwrap().approved_at.as_deref(), Some(seen.as_str()));
}

#[tokio::test]
async fn a_key_let_in_for_another_account_is_asked_about() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    let key = general_purpose::STANDARD.encode(HostKeypair::from_secret(PHONE).public());
    let known = |id: &str| DeviceEntry { public_key: key.clone(), last_seen_at: Some(Utc::now().to_rfc3339()), ..account_entry(id, id) };
    manager.registry.add(DeviceEntry { bound_user_id: Some("somebody-else".into()), ..known("theirs") }).unwrap();
    manager.registry.add(DeviceEntry { scope: DeviceScope::Viewer, ..known("viewer") }).unwrap();
    let mut phone = from_account(&manager, &host, PHONE, "new").await;
    assert_eq!(pending_request(&manager).await.device_id, "new");
    still_waiting(&mut phone).await;
}

#[tokio::test]
async fn no_phone_of_the_account_is_asked_about_while_a_code_is_shown() {
    let fixture = fixture(APPROVAL_TTL_MS);
    let mut phone = from_account(&fixture.manager, &fixture.host, OTHER_PHONE, "new").await;
    assert_eq!(answer(&mut phone).await, Answer::Refused("another-phone".into()));
    assert!(fixture.manager.status().pending_approval.is_none());
    // The code still waits for the phone that scans it.
    let mut scanned = connect_pending(&fixture, PHONE, true).await;
    let request = pending_request(&fixture.manager).await;
    assert_eq!((request.device_id.as_str(), request.from_account), (PENDING, false));
    fixture.manager.approve_pairing(&request.request_id).unwrap();
    assert!(authenticated(&mut scanned).await);
}

#[tokio::test]
async fn three_phones_of_the_account_not_let_in_and_no_other_is_asked_about_for_an_hour() {
    let fixture = fixture(APPROVAL_TTL_MS);
    let (manager, host) = (&fixture.manager, &fixture.host);
    let code = manager.inner.lock().unwrap().active_pairing.take().unwrap();
    for (id, key) in [("one", 0x51), ("two", 0x52), ("three", 0x53)] {
        let mut phone = from_account(manager, host, [key; 32], id).await;
        manager.decline_pairing(&pending_request(manager).await.request_id).unwrap();
        assert_eq!(answer(&mut phone).await, Answer::Refused("not-approved".into()));
        // The one just declined does not use up the next question.
        let mut again = from_account(manager, host, [key; 32], &format!("{id}-again")).await;
        assert_eq!(answer(&mut again).await, Answer::Refused("not-approved".into()));
        assert!(manager.status().pending_approval.is_none());
    }
    let mut fourth = from_account(manager, host, OTHER_PHONE, "four").await;
    assert_eq!(answer(&mut fourth).await, Answer::Refused("not-approved".into()));
    assert!(manager.status().pending_approval.is_none());
    // A scanned code is asked about all the same, and is not counted.
    manager.inner.lock().unwrap().active_pairing = Some(code);
    let mut scanned = connect_pending(&fixture, PHONE, true).await;
    manager.decline_pairing(&pending_request(manager).await.request_id).unwrap();
    assert_eq!(answer(&mut scanned).await, Answer::Refused("not-approved".into()));
    assert_eq!(manager.inner.lock().unwrap().account_refusals.len(), ACCOUNT_REFUSALS);
    // The first of them an hour old, the next phone is asked about.
    manager.inner.lock().unwrap().account_refusals[0].at -= ACCOUNT_REFUSALS_WITHIN_MS;
    let mut later = from_account(manager, host, OTHER_PHONE, "later").await;
    assert_eq!(pending_request(manager).await.device_id, "later");
    still_waiting(&mut later).await;
}

#[tokio::test]
async fn a_phone_of_the_account_nobody_answers_for_is_not_let_in_and_counts() {
    let (manager, _store, _home) = manager(300);
    let host = manager.host_key(true).unwrap();
    let mut phone = from_account(&manager, &host, PHONE, "new").await;
    assert_eq!(answer(&mut phone).await, Answer::Refused("not-approved".into()));
    eventually("its pairing to be discarded", || saved(&manager, "new").is_none()).await;
    assert_eq!(manager.inner.lock().unwrap().account_refusals.len(), 1);
    // Nobody said no to it: it may ask again.
    let _again = from_account(&manager, &host, PHONE, "again").await;
    assert_eq!(pending_request(&manager).await.device_id, "again");
}

/// The id of the assertion the manager holds for connected phones, as the
/// power module lists it.
fn held_assertion(manager: &PairingManager) -> Option<crate::power::Held> {
    let serial = manager.keep_awake.lock().unwrap().assertion.as_ref().map(crate::power::Assertion::serial)?;
    crate::power::held().into_iter().find(|held| held.serial == serial)
}

fn claimed(manager: &PairingManager, id: &str) {
    manager
        .registry
        .add(DeviceEntry { last_seen_at: Some(Utc::now().to_rfc3339()), approved_at: Some(Utc::now().to_rfc3339()), ..entry(id, id) })
        .unwrap();
}

#[test]
fn disconnect_tells_the_phone_closes_its_connections_and_keeps_the_pairing() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    claimed(&manager, "phone");
    claimed(&manager, "tablet");
    assert!(manager.status().keep_awake, "keep awake is on by default");
    assert!(held_assertion(&manager).is_none());

    let (direct, mut direct_signal) = manager.track_connection("phone", PairingTransport::Direct);
    let (relay, mut relay_signal) = manager.track_connection("phone", PairingTransport::Relay);
    let (tablet, mut tablet_signal) = manager.track_connection("tablet", PairingTransport::Direct);
    let status = manager.status();
    let phone = status.devices.iter().find(|device| device.id == "phone").unwrap();
    // The most recent live connection wins.
    assert_eq!(phone.connection.as_ref().map(|connection| connection.transport), Some(PairingTransport::Relay));
    assert!(phone.connection.as_ref().is_some_and(|connection| DateTime::parse_from_rfc3339(&connection.since).is_ok()));
    let held = held_assertion(&manager).expect("a connected phone keeps the Mac awake");
    assert_eq!(held.reason, crate::power::PHONE_CONNECTED);
    #[cfg(target_os = "macos")]
    assert!(held.id.is_some_and(|id| id != 0), "IOPMAssertionCreateWithName returned no id");

    let status = manager.disconnect_device("phone").unwrap();
    assert_eq!(direct_signal.try_recv(), Ok(ConnectionSignal::Disconnect));
    assert_eq!(relay_signal.try_recv(), Ok(ConnectionSignal::Disconnect));
    assert!(tablet_signal.try_recv().is_err());
    let phone = status.devices.iter().find(|device| device.id == "phone").expect("the pairing is kept");
    assert!(phone.connection.is_none());
    assert!(saved(&manager, "phone").is_some());
    // The tablet is still connected, so the Mac stays awake for it.
    assert_eq!(held_assertion(&manager).map(|held| held.serial), Some(held.serial));
    drop((direct, relay));

    drop(tablet);
    assert!(held_assertion(&manager).is_none());
    assert!(!crate::power::held().iter().any(|listed| listed.serial == held.serial), "released after the last connection");
    assert!(manager.status().devices.iter().all(|device| device.connection.is_none()));
    assert!(manager.disconnect_device("never-paired").is_err());
    assert_eq!(
        disconnected_notification(),
        json!({ "method": "pairing.disconnected", "params": { "reason": "disconnected-on-mac" } })
    );
}

#[test]
fn keep_awake_is_persisted_and_held_only_while_on_and_connected() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    claimed(&manager, "phone");
    assert!(crate::store::settings::load().pairing.keep_awake);

    let status = manager.set_keep_awake(false).unwrap();
    assert!(!status.keep_awake);
    assert!(!crate::store::settings::load().pairing.keep_awake);
    let (connection, _signal) = manager.track_connection("phone", PairingTransport::Relay);
    assert!(held_assertion(&manager).is_none(), "off: no assertion while connected");

    assert!(manager.set_keep_awake(true).unwrap().keep_awake);
    assert!(crate::store::settings::load().pairing.keep_awake);
    let held = held_assertion(&manager).expect("on and connected: held");
    #[cfg(target_os = "macos")]
    assert!(held.id.is_some());
    manager.set_keep_awake(false).unwrap();
    assert!(!crate::power::held().iter().any(|listed| listed.serial == held.serial), "turning it off releases it");
    manager.set_keep_awake(true).unwrap();
    assert!(held_assertion(&manager).is_some());

    // A settings file edited by hand is followed.
    let mut settings = crate::store::settings::load();
    settings.pairing.keep_awake = false;
    crate::store::settings::save(&settings).unwrap();
    manager.reload_keep_awake();
    assert!(!manager.status().keep_awake);
    assert!(held_assertion(&manager).is_none());
    manager.set_keep_awake(true).unwrap();

    drop(connection);
    assert!(held_assertion(&manager).is_none(), "released when the last connection closes");
    // Revoking cancels the connection and releases the assertion as well.
    let (_revoked, mut signal) = manager.track_connection("phone", PairingTransport::Direct);
    assert!(held_assertion(&manager).is_some());
    manager.cancel_connections("phone");
    // As refused, so the phone knows its pairing is gone (#1315).
    assert_eq!(signal.try_recv(), Ok(ConnectionSignal::Revoke));
    assert!(held_assertion(&manager).is_none());
}

#[test]
fn device_describe_stores_a_clean_name_for_drivers_only() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    claimed(&manager, "phone");
    let device = saved(&manager, "phone").unwrap();
    assert!(allowed_method(DeviceScope::Driver, "device.describe"));
    assert!(!allowed_method(DeviceScope::Viewer, "device.describe"));

    let described = manager.describe_device(&device, Some(&json!({ "label": "  Paresh\u{2019}s\u{0007} iPhone\u{200B} ", "platform": "ios" })));
    assert_eq!(described.unwrap(), json!({ "ok": true }));
    let saved_device = saved(&manager, "phone").unwrap();
    assert_eq!((saved_device.label.as_str(), saved_device.platform.as_str()), ("Paresh\u{2019}s iPhone", "ios"));
    manager.describe_device(&device, Some(&json!({ "label": "p".repeat(100), "platform": "android" }))).unwrap();
    assert_eq!(saved(&manager, "phone").unwrap().label.chars().count(), 64);

    for refused in [
        json!({ "label": " \u{0007} ", "platform": "ios" }),
        json!({ "label": "Phone", "platform": "windows" }),
        json!({ "label": "Phone" }),
        json!({ "label": "Phone", "platform": "ios", "extra": true }),
    ] {
        assert!(manager.describe_device(&device, Some(&refused)).is_err(), "{refused}");
    }
    assert_eq!(saved(&manager, "phone").unwrap().platform, "android");
}

#[test]
fn status_and_devices_serialise_to_the_typescript_shapes() {
    let device = DeviceEntry {
        fingerprint: Some("1177\u{00B7}11ED".into()),
        approved_at: Some("2026-11-12T10:00:00+00:00".into()),
        connection: Some(PairedDeviceConnection { transport: PairingTransport::Relay, since: "2026-11-12T10:01:00+00:00".into() }),
        last_seen_transport: Some(PairingTransport::Direct),
        last_seen_at: Some("2026-11-12T10:01:00+00:00".into()),
        public_key: "key".into(),
        ..entry("phone", "token")
    };
    let value = serde_json::to_value(&device).unwrap();
    for key in ["fingerprint", "approvedAt", "connection", "lastSeenTransport", "publicKey", "createdAt", "lastSeenAt", "bindingGeneration"] {
        assert!(value.get(key).is_some(), "{key} in {value}");
    }
    assert_eq!(value["fingerprint"], "1177\u{00B7}11ED");
    assert_eq!(value["connection"], json!({ "transport": "relay", "since": "2026-11-12T10:01:00+00:00" }));
    assert_eq!(value["lastSeenTransport"], "direct");
    // The new fields are optional, as in TypeScript, and a saved file never carries a connection.
    let bare = serde_json::to_value(entry("phone", "token")).unwrap();
    for key in ["fingerprint", "approvedAt", "connection", "lastSeenTransport"] {
        assert!(bare.get(key).is_none(), "{key} in {bare}");
    }
    let read: DeviceEntry = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(read.connection, None);
    assert_eq!((read.fingerprint, read.last_seen_transport), (device.fingerprint.clone(), device.last_seen_transport));

    let status = PairingStatus {
        devices: vec![device],
        pending_approval: Some(PairingApprovalRequest {
            request_id: "request".into(),
            device_id: "phone".into(),
            fingerprint: "1177\u{00B7}11ED".into(),
            transport: PairingTransport::Direct,
            from_account: false,
            requested_at: 1,
            expires_at: 1 + APPROVAL_TTL_MS,
        }),
        keep_awake: true,
        ..PairingStatus::default()
    };
    let value = serde_json::to_value(&status).unwrap();
    let mut keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "accountListing",
            "activePairing",
            "autoApproveAccountDevices",
            "devices",
            "guestsMayApprovePermissions",
            "host",
            "keepAwake",
            "lastError",
            "pendingApproval",
            "relay",
            "remoteControl",
        ]
    );
    // Tagged by `state`, as src/types/pairing.ts reads it (PRO-598).
    assert_eq!(value["accountListing"], json!({ "state": "off" }));
    let refused = serde_json::to_value(super::AccountListing::Refused { reason: "Why".into() }).unwrap();
    assert_eq!(refused, json!({ "state": "refused", "reason": "Why" }));
    assert_eq!(
        value["pendingApproval"],
        json!({ "requestId": "request", "deviceId": "phone", "fingerprint": "1177\u{00B7}11ED", "transport": "direct", "fromAccount": false, "requestedAt": 1, "expiresAt": 120_001 })
    );
    assert_eq!(value["keepAwake"], true);
    assert_eq!(serde_json::to_value(PairingStatus::default()).unwrap()["pendingApproval"], serde_json::Value::Null);
}

/// A caller of the window's own listener whose source address is `peer`: the
/// listener's handler for one accepted socket, over an in-memory stream, as
/// no test can call from a public address. The phone's end, after its
/// WebSocket upgrade, and the handler's task.
async fn caller_from(manager: &Arc<PairingManager>, peer: &str) -> (WebSocketStream<DuplexStream>, JoinHandle<()>) {
    let (mut host_io, phone_io) = tokio::io::duplex(64 * 1024);
    let (manager, peer) = (manager.clone(), peer.parse().unwrap());
    let served = tokio::spawn(async move { manager.serve_direct_caller(&mut host_io, peer).await });
    let (socket, _) = tokio_tungstenite::client_async_with_config("ws://mac.test/", phone_io, Some(pairing_websocket_config())).await.expect("the listener answers the upgrade");
    (socket, served)
}

/// The phone's first sealed message after `e2ee_auth` is `e2ee_authenticated`.
async fn logged_in<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>, session: &mut E2eeSession) {
    let text = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.expect("the Mac answered the phone").unwrap().unwrap().into_text().unwrap();
    let frame = general_purpose::STANDARD.decode(text.as_bytes()).unwrap();
    let message: serde_json::Value = serde_json::from_slice(&session.open(&frame, PayloadKind::Text).unwrap()).unwrap();
    assert_eq!(message["type"], "e2ee_authenticated", "{message}");
}

/// Whether the Mac closes `socket` within `wait`; anything else it sends meanwhile is read past.
async fn closed_within<S: AsyncRead + AsyncWrite + Unpin>(socket: &mut WebSocketStream<S>, wait: Duration) -> bool {
    tokio::time::timeout(wait, async {
        while let Some(Ok(message)) = socket.next().await {
            if message.is_close() {
                return;
            }
        }
    })
    .await
    .is_ok()
}

/// Stops the manager, and so closes its listener, when the test ends.
struct Listening(Arc<PairingManager>);

impl Drop for Listening {
    fn drop(&mut self) {
        self.0.stop();
    }
}

/// PRO-495: with the listen choice unchanged, turning public callers off
/// closes the connections from public addresses that are already open on the
/// window's own listener, within one settings check: a logged-in phone and a
/// socket still in its handshake. A phone from a private address stays, the
/// listener does not move, and a public caller that arrives after is not
/// served. The runtime's listener does the same
/// (`machine_host::security_tests::withdrawing_public_callers_closes_the_ones_already_in_and_late_handshakes_are_refused`).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn turning_public_callers_off_closes_the_open_ones_on_the_windows_listener() {
    use crate::listen::Listen;
    let ip = |address: &str| -> std::net::IpAddr { address.parse().unwrap() };
    let reserved = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = reserved.local_addr().unwrap().port();
    drop(reserved);
    let (manager, _store, _home) = manager_on(APPROVAL_TTL_MS, port);
    let host = manager.host_key(true).unwrap();
    claimed(&manager, "far");
    claimed(&manager, "near");
    // Every interface, public callers answered: the window binds the port itself (no runtime owns it).
    crate::listen::choose(Listen::All, true).unwrap();
    manager.ensure_direct_listener().unwrap();
    let _listening = Listening(manager.clone());
    let bound = manager.window_listening();
    assert_eq!(bound, [format!("0.0.0.0:{port}")]);

    // A paired phone logged in from a public address, another from this
    // computer over the real listener, and a public caller mid-handshake.
    let (mut far, far_served) = caller_from(&manager, "203.0.113.7:50000").await;
    let (mut far_session, _) = handshake(&mut far, &host, PHONE, None, "far").await;
    logged_in(&mut far, &mut far_session).await;
    let (mut near, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}")).await.expect("the window's listener takes a phone");
    let (mut near_session, _) = handshake(&mut near, &host, OTHER_PHONE, None, "near").await;
    logged_in(&mut near, &mut near_session).await;
    let (mut handshaking, handshaking_served) = caller_from(&manager, "198.51.100.9:50000").await;
    let connected = |manager: &PairingManager| {
        let mut ids: Vec<String> = manager.connections.lock().unwrap().keys().cloned().collect();
        ids.sort();
        ids
    };
    assert_eq!(connected(&manager), ["far", "near"]);
    assert_eq!(manager.direct_callers.sources(), [ip("127.0.0.1"), ip("198.51.100.9"), ip("203.0.113.7")]);

    // A check while they are answered closes nobody.
    let check = |manager: &Arc<PairingManager>| {
        let manager = manager.clone();
        async move { tokio::task::spawn_blocking(move || manager.listen_setting_changed()).await.unwrap() }
    };
    check(&manager).await;
    assert!(!closed_within(&mut far, Duration::from_millis(300)).await, "a public caller stays while public callers are answered");
    assert_eq!(connected(&manager), ["far", "near"]);

    // Turned off, the listen choice the same: one check closes them.
    crate::listen::choose(Listen::All, false).unwrap();
    check(&manager).await;
    assert!(closed_within(&mut far, Duration::from_secs(5)).await, "the phone from a public address is closed");
    assert!(closed_within(&mut handshaking, Duration::from_secs(5)).await, "and the public caller still in its handshake");
    tokio::time::timeout(Duration::from_secs(5), async { far_served.await.unwrap(); handshaking_served.await.unwrap(); }).await.expect("their handlers ended");
    eventually("the public phone's connection to leave the status", || connected(&manager) == ["near"]).await;
    assert_eq!(manager.direct_callers.sources(), [ip("127.0.0.1")]);
    assert!(!closed_within(&mut near, Duration::from_millis(300)).await, "the phone from a private address stays connected");
    let status = manager.status();
    let device = |id: &str| status.devices.iter().find(|device| device.id == id).unwrap();
    assert!(device("near").connection.is_some() && device("far").connection.is_none(), "the pairing stays, the connection does not");
    // The listener did not move: the same addresses, the same accept task.
    assert_eq!(manager.window_listening(), bound);
    assert!(manager.inner.lock().unwrap().direct_accept.as_ref().is_some_and(|accept| !accept.inner().is_finished()));

    // A public caller the listener admitted just before the change is not served after it.
    let (mut host_io, phone_io) = tokio::io::duplex(64 * 1024);
    tokio::time::timeout(Duration::from_secs(5), manager.serve_direct_caller(&mut host_io, "203.0.113.7:50001".parse().unwrap())).await.expect("refused without reading");
    drop(host_io);
    assert!(tokio_tungstenite::client_async_with_config("ws://mac.test/", phone_io, Some(pairing_websocket_config())).await.is_err(), "its upgrade is never answered");
    // And a later check, nothing having changed, leaves the private phone alone.
    check(&manager).await;
    assert!(!closed_within(&mut near, Duration::from_millis(300)).await);
    assert_eq!(connected(&manager), ["near"]);

    // Allowed again: public callers are served again.
    crate::listen::choose(Listen::All, true).unwrap();
    check(&manager).await;
    let (_back, _served) = caller_from(&manager, "203.0.113.7:50002").await;
    assert_eq!(manager.direct_callers.sources(), [ip("127.0.0.1"), ip("203.0.113.7")]);
}

#[test]
fn remote_control_defaults_by_paired_devices_and_guests_setting_persists() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);

    // No paired phones yet -> Allow remote control defaults off; guests may approve defaults off.
    let status = manager.status();
    assert!(!status.remote_control);
    assert!(!status.guests_may_approve_permissions);

    // Adding an existing paired phone makes the unset remoteControl default on.
    claimed(&manager, "existing-phone");
    assert!(manager.status().remote_control);

    // Guests may approve permissions persists through settings.json.
    let updated = manager.set_guests_may_approve_permissions(true).unwrap();
    assert!(updated.guests_may_approve_permissions);
    assert!(crate::store::settings::load().pairing.guests_may_approve_permissions);
    let updated = manager.set_guests_may_approve_permissions(false).unwrap();
    assert!(!updated.guests_may_approve_permissions);
    assert!(!crate::store::settings::load().pairing.guests_may_approve_permissions);

    assert!(!status.auto_approve_account_devices);
    let updated = manager.set_auto_approve_account_devices(true).unwrap();
    assert!(updated.auto_approve_account_devices);
    assert!(crate::store::settings::load().pairing.auto_approve_account_devices);
    let updated = manager.set_auto_approve_account_devices(false).unwrap();
    assert!(!updated.auto_approve_account_devices);
    assert!(!crate::store::settings::load().pairing.auto_approve_account_devices);
}

fn test_account_context(user_id: &str) -> crate::account::AccountContext {
    crate::account::AccountContext {
        access_token: "test-access-token".into(),
        user_id: user_id.into(),
        email: "dev@example.com".into(),
        display_name: "Dev".into(),
        profile_id: "local-default".into(),
        organization_id: "org-1".into(),
        relay_entitled: true,
        generation: 1,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn auto_approve_account_devices_admits_matching_account_phone_without_prompt() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    manager.set_remote_control(true).await.unwrap();
    manager.set_auto_approve_account_devices(true).unwrap();
    manager.account.set_context_for_test(Some(test_account_context("user-1")));
    crate::phone::registry::save_account_mirror(&crate::pairing::model::AccountMirror {
        user_id: "user-1".into(),
        email: "dev@example.com".into(),
        display_name: "Dev".into(),
        host_display_name: Some("Work PC".into()),
        binding_generation: 1,
    })
    .unwrap();

    // A new phone signed in to the same account connects with zero approval prompt.
    let mut matching = account_entry("auto-same-account", "auto-same-account");
    matching.bound_user_id = Some("user-1".into());
    matching.binding_generation = 1;
    manager.registry.add(matching).unwrap();

    let mut phone = connect(&manager, &host, OTHER_PHONE, true, "auto-same-account", Some("auto-same-account")).await;
    assert!(authenticated(&mut phone).await, "same-account phone should be auto-approved");
    assert!(manager.status().pending_approval.is_none());
    let auto_saved = saved(&manager, "auto-same-account").expect("auto-approved device persisted");
    assert!(auto_saved.approved_at.is_some());
    assert!(auto_saved.let_in_by.as_ref().is_some_and(|by| by.automatic));

    // A phone claiming a different account is NOT auto-approved.
    let mut other_user = account_entry("auto-other-user", "auto-other-user");
    other_user.bound_user_id = Some("user-2".into());
    other_user.binding_generation = 1;
    manager.registry.add(other_user).unwrap();
    let _waiting = connect(&manager, &host, PHONE, true, "auto-other-user", Some("auto-other-user")).await;
    let pending = pending_request(&manager).await;
    assert_eq!(pending.device_id, "auto-other-user");
    manager.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn auto_approve_requires_live_signed_in_context() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    manager.set_remote_control(true).await.unwrap();
    manager.set_auto_approve_account_devices(true).unwrap();
    // Residual account mirror with NO live signed-in account context must NOT auto-approve.
    crate::phone::registry::save_account_mirror(&crate::pairing::model::AccountMirror {
        user_id: "user-1".into(),
        email: "dev@example.com".into(),
        display_name: "Dev".into(),
        host_display_name: Some("Work PC".into()),
        binding_generation: 1,
    })
    .unwrap();

    let mut matching = account_entry("residual-mirror-phone", "residual-mirror-phone");
    matching.bound_user_id = Some("user-1".into());
    matching.binding_generation = 1;
    manager.registry.add(matching).unwrap();

    let _waiting = connect(&manager, &host, OTHER_PHONE, true, "residual-mirror-phone", Some("residual-mirror-phone")).await;
    let pending = pending_request(&manager).await;
    assert_eq!(pending.device_id, "residual-mirror-phone");
    manager.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn turning_off_auto_approve_revokes_auto_devices_only_and_requires_manual_approval() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    manager.set_remote_control(true).await.unwrap();
    manager.set_auto_approve_account_devices(true).unwrap();
    manager.account.set_context_for_test(Some(test_account_context("user-1")));
    crate::phone::registry::save_account_mirror(&crate::pairing::model::AccountMirror {
        user_id: "user-1".into(),
        email: "dev@example.com".into(),
        display_name: "Dev".into(),
        host_display_name: Some("Work PC".into()),
        binding_generation: 1,
    })
    .unwrap();

    // 1. An explicit QR-paired device (must survive turning auto-approve OFF).
    claimed(&manager, "qr-phone");

    // 2. A manually-approved same-account device (automatic: false, must survive turning auto-approve OFF).
    let mut manual_account = account_entry("manual-account-phone", "manual-account-phone");
    manual_account.bound_user_id = Some("user-1".into());
    manual_account.binding_generation = 1;
    manager.registry.add(manual_account).unwrap();
    manager.registry.approve("manual-account-phone", "1111·2222·3333·4444", "manual-key").unwrap();

    // 3. An auto-approved same-account phone with a live connection.
    let mut auto_account = account_entry("auto-phone", "auto-phone");
    auto_account.bound_user_id = Some("user-1".into());
    auto_account.binding_generation = 1;
    manager.registry.add(auto_account).unwrap();
    let mut live_auto = connect(&manager, &host, OTHER_PHONE, true, "auto-phone", Some("auto-phone")).await;
    assert!(authenticated(&mut live_auto).await, "auto phone authenticates while toggle is ON");
    eventually("auto phone is connected", || manager.connections.lock().unwrap().contains_key("auto-phone")).await;

    // Turning auto-approve OFF immediately revokes/disconnects the auto-approved phone only.
    let status = manager.set_auto_approve_account_devices(false).unwrap();
    assert!(!status.auto_approve_account_devices);
    assert!(saved(&manager, "auto-phone").is_none(), "auto-approved device is removed");
    assert!(saved(&manager, "qr-phone").is_some(), "explicit QR device stays paired");
    assert!(saved(&manager, "manual-account-phone").is_some(), "manually approved account device stays paired");
    assert!(closed_within(&mut live_auto.socket, Duration::from_secs(5)).await, "live auto-approved socket closes immediately");
    eventually("auto phone connection removed", || !manager.connections.lock().unwrap().contains_key("auto-phone")).await;

    // A fresh grant for that same phone while auto-approve is OFF must wait for manual approval (not admit_known or auto-approve).
    let mut retry_account = account_entry("auto-phone-retry", "auto-phone-retry");
    retry_account.bound_user_id = Some("user-1".into());
    retry_account.binding_generation = 1;
    manager.registry.add(retry_account).unwrap();
    let _waiting = connect(&manager, &host, OTHER_PHONE, true, "auto-phone-retry", Some("auto-phone-retry")).await;
    let pending = pending_request(&manager).await;
    assert_eq!(pending.device_id, "auto-phone-retry");
    manager.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn remote_control_off_disconnects_phones_and_refuses_connections_and_codes() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    claimed(&manager, "phone");
    assert!(manager.remote_control_enabled());

    // Live connection succeeds while remote control is on.
    let mut live = connect(&manager, &host, PHONE, false, "phone", None).await;
    logged_in(&mut live.socket, &mut live.session).await;
    eventually("phone is connected", || manager.connections.lock().unwrap().contains_key("phone")).await;

    // Turning remote control off disconnects the phone, keeps the pairing, and persists.
    let status = manager.set_remote_control_with_timeout(false, Duration::from_millis(50)).await.unwrap();
    assert!(!status.remote_control);
    assert_eq!(crate::store::settings::load().pairing.remote_control, Some(false));
    assert!(status.devices.iter().any(|d| d.id == "phone"), "turning remote control off keeps pairings");
    assert!(closed_within(&mut live.socket, Duration::from_secs(5)).await, "live phone connection closes");
    eventually("connection removed from status", || manager.connections.lock().unwrap().is_empty()).await;

    // While off, pairing codes (Relay and LAN) cannot be created.
    let local_err = manager.generate_pairing(PairingConnectionMode::LocalOnly).await.unwrap_err();
    assert!(local_err.to_string().contains("Turn on remote control first."), "{local_err:#}");
    let auto_err = manager.generate_pairing(PairingConnectionMode::Automatic).await.unwrap_err();
    assert!(auto_err.to_string().contains("Turn on remote control first."), "{auto_err:#}");

    // While off, direct callers and incoming E2EE sockets are refused before authenticating.
    let (mut host_io, phone_io) = tokio::io::duplex(64 * 1024);
    tokio::time::timeout(Duration::from_secs(5), manager.serve_direct_caller(&mut host_io, "127.0.0.1:50010".parse().unwrap()))
        .await
        .expect("direct caller refused immediately");
    drop(host_io);
    assert!(tokio_tungstenite::client_async_with_config("ws://mac.test/", phone_io, Some(pairing_websocket_config())).await.is_err());

    let (host_io, phone_io) = tokio::io::duplex(64 * 1024);
    let host_socket = WebSocketStream::from_raw_socket(host_io, Role::Server, Some(pairing_websocket_config())).await;
    let _phone_socket = WebSocketStream::from_raw_socket(phone_io, Role::Client, Some(pairing_websocket_config())).await;
    let err = manager
        .handle_e2ee_socket(
            host_socket,
            PairingConnectionContext::Direct { direct_auth_id: "direct-refused".into(), forwarded_id: None },
            None,
            None,
        )
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Remote control is turned off."), "{err:#}");

    // Turning remote control back on allows the already-paired phone to reconnect without re-pairing.
    let status = manager.set_remote_control_with_timeout(true, Duration::from_millis(50)).await.unwrap();
    assert!(status.remote_control);
    let mut reconnected = connect(&manager, &host, PHONE, false, "phone", None).await;
    logged_in(&mut reconnected.socket, &mut reconnected.session).await;
    eventually("phone reconnected", || manager.connections.lock().unwrap().contains_key("phone")).await;
    manager.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn phone_keep_awake_requires_live_connection_and_ac_power() {
    let (manager, _store, _home) = manager(APPROVAL_TTL_MS);
    let host = manager.host_key(true).unwrap();
    claimed(&manager, "phone");

    let ac = crate::power::PowerReading { on_ac_power: true, battery_percent: Some(80) };
    let battery = crate::power::PowerReading { on_ac_power: false, battery_percent: Some(80) };
    let held_by_manager = |m: &PairingManager| m.keep_awake.lock().unwrap().assertion.is_some();

    // No phone connected -> never held, even on AC power.
    manager.refresh_keep_awake_with_reading(ac);
    assert!(!held_by_manager(&manager));

    // Phone connects -> held on AC power.
    let mut live = connect(&manager, &host, PHONE, false, "phone", None).await;
    logged_in(&mut live.socket, &mut live.session).await;
    eventually("phone is connected", || manager.connections.lock().unwrap().contains_key("phone")).await;
    manager.refresh_keep_awake_with_reading(ac);
    assert!(held_by_manager(&manager), "keep-awake holds while phone is connected on AC power");

    // Unplugged onto battery -> released immediately.
    manager.refresh_keep_awake_with_reading(battery);
    assert!(!held_by_manager(&manager), "keep-awake releases on battery power");

    // Plugged back in -> held again.
    manager.refresh_keep_awake_with_reading(ac);
    assert!(held_by_manager(&manager), "keep-awake resumes when plugged back in");

    // Setting turned off -> released even on AC power.
    manager.set_keep_awake(false).unwrap();
    manager.refresh_keep_awake_with_reading(ac);
    assert!(!held_by_manager(&manager));

    // Setting turned back on, then phone disconnects -> released.
    manager.set_keep_awake(true).unwrap();
    manager.refresh_keep_awake_with_reading(ac);
    assert!(held_by_manager(&manager));
    manager.disconnect_device("phone").unwrap();
    manager.refresh_keep_awake_with_reading(ac);
    assert!(!held_by_manager(&manager), "keep-awake releases once no phone is connected");
    manager.stop();
}
