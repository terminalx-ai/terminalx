//! Runtime-owned phones: real relay data sockets and the shared phone RPC.
use super::*;
use crate::local_runtime::mobile::model::{
    AccountMirror, DeviceEntry, DeviceProvenance, DeviceScope,
};
use crate::phone::registry::{save_account_mirror, DeviceRegistry};
use crate::relay_e2ee::{token_hash, E2eeClientHandshake, E2eeSession, PayloadKind};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

type Socket = WebSocketStream<tokio::net::TcpStream>;
struct Rig {
    host: Arc<MachineHost>,
    phones: Arc<phones::Phones>,
    #[cfg(feature = "desktop")]
    sessions: crate::session::SessionManager,
    relay: Arc<crate::remote::host::RelayHost>,
    commands: mpsc::UnboundedReceiver<Value>,
    cell: tokio::net::TcpListener,
    lifetime: Arc<crate::local_runtime::Lifetime>,
    sink: Arc<crate::sink::BroadcastSink>,
    key: HostKeypair,
    _data: tempfile::TempDir,
    _home: crate::store::TempHome,
}

impl Rig {
    async fn new() -> Self {
        Self::with_keys(None).await
    }

    async fn with_keys(keys: Option<(key::KeyStore, u16)>) -> Self {
        let home = crate::store::temp_home();
        let data = tempfile::tempdir().unwrap();
        let sink = Arc::new(crate::sink::BroadcastSink::new(64));
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sessions = crate::session::SessionManager::new(
            sink.clone(),
            Arc::new(crate::sink::NoObserver),
            Arc::new(crate::harness::host::Host::new()),
            terminals.clone(),
            Arc::default(),
            Arc::default(),
            crate::hooks::prepare_control().unwrap(),
        );
        let key = HostKeypair::from_secret([9; 32]);
        let rpc = WorkspaceRpc::machine(
            crate::remote::machine::Identity {
                machine_id: key.host_id(),
                has_window: false,
            },
            11,
            sink.clone(),
            terminals,
            None,
        )
        .unwrap();
        let lifetime = crate::local_runtime::Lifetime::new(Duration::from_secs(60));
        let host = if let Some((keys, port)) = keys {
            MachineHost::new(data.path().into(), keys, sink.clone(), Rpc::Ready(rpc.clone()), Some(lifetime.clone()), port, false)
        } else {
            let host = MachineHost::idle_for_test(data.path(), rpc.clone(), key.clone());
            host.state.lock().unwrap().enabled = true;
            host
        };
        let phones = phones::Phones::new(sessions.clone(), sink.clone(), lifetime.clone(), || {}).unwrap();
        host.phones.set(phones.clone()).ok().unwrap();
        let cell = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (relay, commands) = crate::remote::host::RelayHost::phone_test_registration(
            rpc,
            format!("http://{}", cell.local_addr().unwrap()),
            [9; 32],
        );
        relay.set_routes(host.clone());
        host.use_relay(&relay);
        Self {
            host,
            phones,
            #[cfg(feature = "desktop")]
            sessions,
            relay,
            commands,
            cell,
            lifetime,
            sink,
            key,
            _data: data,
            _home: home,
        }
    }

    fn pair(&self, id: &str, token: &str, automatic: bool, approved: bool) {
        DeviceRegistry
            .add(DeviceEntry {
                id: id.into(),
                label: "Phone".into(),
                platform: "ios".into(),
                token: token_hash(token),
                scope: DeviceScope::Driver,
                provenance: if automatic {
                    DeviceProvenance::Automatic
                } else {
                    DeviceProvenance::Explicit
                },
                bound_user_id: automatic.then(|| "owner".into()),
                binding_generation: if automatic { 5 } else { 0 },
                public_key: String::new(),
                created_at: chrono::Utc::now().to_rfc3339(),
                last_seen_at: approved.then(|| chrono::Utc::now().to_rfc3339()),
                revoked_at: None,
                installation_id: automatic.then(|| "installation".into()),
                created_request_id: automatic.then(|| "grant".into()),
                fingerprint: None,
                approved_at: None,
                connection: None,
                last_seen_transport: None,
                push_public_key: None,
                notifications_enabled: None,
                notification_filter: None,
                let_in_by: None,
            })
            .unwrap();
    }

    fn open(&self, id: &str, kind: &str) {
        self.relay.phone_test_forward(wire::RelayConnection {
            conn_id: uuid::Uuid::new_v4().simple().to_string(),
            conn_ticket: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([4; 32]),
            kind: kind.into(),
            relay_device_id: id.into(),
            attach_deadline_ms: 5000,
        });
    }

    async fn socket(&self) -> Socket {
        let (stream, _) = tokio::time::timeout(Duration::from_secs(5), self.cell.accept())
            .await
            .unwrap()
            .unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        let auth: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(auth["type"], "host-data-auth");
        assert_eq!(
            auth["generation"], 37,
            "relay generation is separate from account generation 5 and runtime generation 11"
        );
        socket
    }

    async fn connect(&self, id: &str, token: &str, kind: &str, secret: [u8; 32]) -> Phone {
        self.open(id, kind);
        let socket = self.socket().await;
        let handshake = E2eeClientHandshake::with_secret(
            secret,
            &self.key.public_key_b64(),
            "relay",
            Some(&self.key.host_id()),
        )
        .unwrap();
        Phone::authenticate(socket, handshake, token).await
    }

    async fn command(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(5), self.commands.recv())
            .await
            .unwrap()
            .unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_runtime_applies_account_revocations_to_direct_phones() {
    use crate::machine_account::{self, tests::{service_with_hook, session_body}, Api};

    let rig = Rig::new().await;
    let host_id = rig.key.host_id();
    let account = AccountMirror {
        user_id: "owner".into(), email: "owner@example.com".into(),
        display_name: "Owner".into(), host_display_name: None, binding_generation: 5,
    };
    save_account_mirror(&account).unwrap();
    rig.phones.tick(now_ms());
    rig.pair("phone", "token", true, true);
    let mut session = session_body();
    session["cloud"]["userId"] = json!("owner");
    machine_account::save(&rig.host.data_dir, &serde_json::from_value(session).unwrap()).unwrap();
    // Computer operation keeps the account copy after the last phone goes.
    let mut settings = crate::store::settings::load();
    settings.machines.allow_operating = true;
    crate::store::settings::save(&settings).unwrap();
    // The poll and direct listener must work without either desktop or Relay.
    assert!(!rig.host.window_available());
    rig.relay.stop();
    {
        let mut state = rig.host.state.lock().unwrap();
        state.enabled = false;
        state.desktop_phones = true;
    }
    let rpc = match &*rig.host.rpc.lock().unwrap() {
        Rpc::Ready(rpc) => rpc.clone(),
        _ => unreachable!(),
    };
    let listener = direct::listen_everywhere(rig.host.clone(), rpc, 0).unwrap();
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], listener.address.port()));
    rig.host.state.lock().unwrap().listeners = vec![listener];
    let connect = || async {
        let stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let (socket, _) = tokio_tungstenite::client_async(format!("ws://{address}/"), stream).await.unwrap();
        let handshake = E2eeClientHandshake::with_secret([7; 32], &rig.key.public_key_b64(), "direct", None).unwrap();
        Phone::authenticate(socket, handshake, "token").await
    };

    let revoked = json!({"revocations": [{
            "revocationId": "revoke-1", "userId": "owner", "hostId": host_id,
            "clientInstallationId": "installation", "grantRequestId": "grant",
            "bindingGeneration": 5,
    }]});
    let (retried, retry) = tokio::sync::oneshot::channel();
    let (later_acked, later_ack) = tokio::sync::oneshot::channel();
    let mut retried = Some(retried);
    let mut later_acked = Some(later_acked);
    let mut acknowledgements = 0;
    let mut later = revoked.clone();
    later["revocations"][0]["revocationId"] = json!("revoke-2");
    let (base, seen, handle) = service_with_hook(vec![
        (200, json!({"revocations": []})),
        (200, revoked.clone()),
        (500, json!({})),
        (200, revoked),
        (200, json!({})),
        (200, later),
        (200, json!({})),
    ], move |path| {
        if path.ends_with("/acknowledge") {
            acknowledgements += 1;
            if acknowledgements == 2 { retried.take().unwrap().send(()).unwrap(); }
            if acknowledgements == 3 { later_acked.take().unwrap().send(()).unwrap(); }
        }
    });
    let authority = rig.phones.watch_account_revocations();
    assert!(connect().await.read().await.is_none(), "admission requires an account check");
    let poller = tokio::spawn(phone_revocations::watch(Arc::downgrade(&rig.host), authority.clone(), Arc::new(Api::new(&base))));
    let entry = DeviceRegistry.find_by_token("token", Some(5)).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while authority.check(&entry).is_err() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    let mut phone = connect().await;
    phone.authenticated().await;
    assert_eq!(phone.call("sessions.summaries", json!({})).await["ok"], true);
    authority.hint();
    assert!(phone.read().await.is_none(), "revocation closes the active phone");
    assert!(DeviceRegistry.find_by_token("token", Some(5)).unwrap().is_none());
    assert!(connect().await.read().await.is_none(), "the saved token cannot reconnect");
    authority.hint();
    tokio::time::timeout(Duration::from_secs(5), retry).await.expect("retry after the last phone was revoked").unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !authority.retired_binding_is_settled() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    authority.hint();
    tokio::time::timeout(Duration::from_secs(5), later_ack).await.expect("a hint rechecks a settled binding").unwrap();
    poller.abort();
    handle.join().unwrap();
    let seen = seen.lock().unwrap();
    let root = format!("/v1/desktop/host-account-bindings/{host_id}/revocations");
    assert_eq!(seen[0], (format!("{root}?bindingGeneration=5"), Value::Null, Some("Bearer access-1".into())));
    assert_eq!(seen[1], seen[0]);
    assert_eq!(seen[2], (format!("{root}/revoke-1/acknowledge"), json!({"bindingGeneration": 5}), Some("Bearer access-1".into())));
    assert_eq!(seen[3], seen[0]);
    assert_eq!(seen[4], seen[2]);
    assert_eq!(seen[5], seen[0]);
    assert_eq!(seen[6].0, format!("{root}/revoke-2/acknowledge"));
    assert!(machine_account::load(&rig.host.data_dir).unwrap().is_some(), "computer operation still needs the account copy");
}

/// Revoke the only account-paired phone through a detached poll, with an
/// approved explicit phone paired too when `other_phone`. Whether the
/// runtime's account copy is still there once the binding settled.
async fn account_copy_after_last_revocation(other_phone: bool) -> bool {
    use crate::machine_account::{self, tests::{service_with_hook, session_body}, Api};

    let rig = Rig::new().await;
    let host_id = rig.key.host_id();
    save_account_mirror(&AccountMirror {
        user_id: "owner".into(), email: "owner@example.com".into(),
        display_name: "Owner".into(), host_display_name: None, binding_generation: 5,
    }).unwrap();
    rig.phones.tick(now_ms());
    rig.pair("phone", "token", true, true);
    if other_phone {
        rig.pair("other", "other-token", false, true);
    }
    let mut session = session_body();
    session["cloud"]["userId"] = json!("owner");
    machine_account::save(&rig.host.data_dir, &serde_json::from_value(session).unwrap()).unwrap();
    assert!(!rig.host.window_available() && rig.host.phone_route().is_none());
    assert!(!crate::store::settings::load().machines.allow_operating);

    let (acked, ack) = tokio::sync::oneshot::channel();
    let mut acked = Some(acked);
    let (base, seen, handle) = service_with_hook(vec![
        (200, json!({"revocations": [{
            "revocationId": "revoke-1", "userId": "owner", "hostId": host_id,
            "clientInstallationId": "installation", "grantRequestId": "grant",
            "bindingGeneration": 5,
        }]})),
        (200, json!({})),
    ], move |path| {
        if path.ends_with("/acknowledge") {
            acked.take().unwrap().send(()).unwrap();
        }
    });
    let authority = rig.phones.watch_account_revocations();
    let poller = tokio::spawn(phone_revocations::watch(Arc::downgrade(&rig.host), authority.clone(), Arc::new(Api::new(&base))));
    tokio::time::timeout(Duration::from_secs(5), ack).await.expect("the revocation is acknowledged").unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !authority.retired_binding_is_settled() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("the retired binding settles after one round");
    let saved = machine_account::load(&rig.host.data_dir).unwrap();
    poller.abort();
    handle.join().unwrap();
    assert_eq!(seen.lock().unwrap().len(), 2, "one fetch and one acknowledgement");
    assert!(DeviceRegistry.find_by_token("token", Some(5)).unwrap().is_none(), "the account phone is revoked");
    if let Some(saved) = &saved {
        assert_eq!((saved.access_token.as_str(), saved.refresh_token.as_str()), ("access-1", "refresh-1"), "a kept copy is unchanged");
    }
    saved.is_some()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_last_phone_revocation_removes_the_runtime_account_tokens() {
    assert!(!account_copy_after_last_revocation(false).await, "no phone or computer operation needs the access and refresh tokens");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_revocation_keeps_the_account_tokens_another_phone_needs() {
    assert!(account_copy_after_last_revocation(true).await, "an approved phone still needs the account copy");
}

#[cfg(feature = "desktop")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn detached_poll_fences_a_phone_admitted_by_the_window_before_acknowledging() {
    use crate::keychain::{testing::MemorySecrets, SecretStore};
    use crate::local_runtime::{client::{AttachmentIdentity, Build}, mobile::{self, Actor}};
    use crate::machine_account::{self, tests::{service_with_hook, session_body}, Api};
    use crate::phone::Owner;

    // Use the real session owner's mobile registry for the window lease.
    struct CheckBarrier {
        first_connection: String,
        entered: tokio::sync::oneshot::Sender<()>,
        release: std::sync::mpsc::Receiver<()>,
    }
    struct WindowOwner {
        sessions: crate::session::SessionManager,
        lifetime: Arc<crate::local_runtime::Lifetime>,
        identity: AttachmentIdentity,
        build: Build,
        connection: Mutex<Option<(Actor, String)>>,
        before_output: Mutex<Option<CheckBarrier>>,
    }
    impl Owner for WindowOwner {
        fn attachment(&self) -> Result<AttachmentIdentity> { Ok(self.identity.clone()) }
        fn build(&self) -> &Build { &self.build }
        fn disconnect(&self) { self.lifetime.release(&self.identity.lease); }
        fn mobile(&self, actor: &Actor, method: &str, mut params: Value) -> Result<Value> {
            params["actor"] = serde_json::to_value(actor)?;
            let result = mobile::execute(&self.sessions, &self.lifetime, method, params.clone())?;
            if method == "register" {
                *self.connection.lock().unwrap() = Some((actor.clone(), params["connection"].as_str().unwrap().into()));
            }
            if method == "check" {
                let latest = self.connection.lock().unwrap().as_ref().is_some_and(|(_, id)| params["connection"] == *id);
                let barrier = {
                    let mut barrier = self.before_output.lock().unwrap();
                    if latest && barrier.as_ref().is_some_and(|barrier| params["connection"] != barrier.first_connection) {
                        barrier.take()
                    } else {
                        None
                    }
                };
                if let Some(barrier) = barrier {
                    barrier.entered.send(()).unwrap();
                    barrier.release.recv_timeout(Duration::from_secs(5)).unwrap();
                }
            }
            Ok(result)
        }
    }

    let rig = Rig::new().await;
    let host_id = rig.key.host_id();
    save_account_mirror(&AccountMirror {
        user_id: "owner".into(), email: "owner@example.com".into(), display_name: "Owner".into(),
        host_display_name: None, binding_generation: 5,
    }).unwrap();
    rig.pair("phone", "token", true, true);
    rig.pair("unrelated", "other-token", false, true);
    let mut session = session_body();
    session["cloud"]["userId"] = json!("owner");
    machine_account::save(&rig.host.data_dir, &serde_json::from_value(session).unwrap()).unwrap();
    let entry = serde_json::from_value(json!({
        "id": "takeover", "projectPath": "/repo", "cwd": "/repo", "title": "Review",
        "created": "2026-01-01", "modified": "2026-01-01",
        "tabs": [{"id": "tab", "harness": "claude", "permissionMode": "manual", "created": "2026-01-01"}],
    })).unwrap();
    crate::store::index::save(&[entry]).unwrap();

    let rpc = match &*rig.host.rpc.lock().unwrap() {
        Rpc::Ready(rpc) => rpc.clone(),
        _ => unreachable!(),
    };
    let listener = direct::listen_everywhere(rig.host.clone(), rpc, 0).unwrap();
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], listener.address.port()));
    rig.host.state.lock().unwrap().listeners = vec![listener];
    let key = &rig.key;
    let connect = |token: &'static str| async move {
        let stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let (socket, _) = tokio_tungstenite::client_async(format!("ws://{address}/"), stream).await.unwrap();
        let handshake = E2eeClientHandshake::with_secret([7; 32], &key.public_key_b64(), "direct", None).unwrap();
        Phone::authenticate(socket, handshake, token).await
    };

    let (poll_started, polling) = tokio::sync::oneshot::channel();
    let (reply_to_poll, poll_reply) = std::sync::mpsc::channel();
    let (ack_started, acknowledging) = tokio::sync::oneshot::channel();
    let (reply_to_ack, ack_reply) = std::sync::mpsc::channel();
    let (fence_check, check_at_ack) = std::sync::mpsc::channel::<Box<dyn FnOnce() + Send>>();
    let (mut poll_started, mut ack_started) = (Some(poll_started), Some(ack_started));
    let (base, seen, service) = service_with_hook(vec![
        (200, json!({"revocations": [{
            "revocationId": "revoke-1", "userId": "owner", "hostId": host_id,
            "clientInstallationId": "installation", "grantRequestId": "grant",
            "bindingGeneration": 5,
        }]})),
        (200, json!({})),
    ], move |path| {
        if path.ends_with("/acknowledge") {
            check_at_ack.recv_timeout(Duration::from_secs(5)).unwrap()();
            ack_started.take().unwrap().send(()).unwrap();
            ack_reply.recv_timeout(Duration::from_secs(5)).unwrap();
        } else {
            poll_started.take().unwrap().send(()).unwrap();
            poll_reply.recv_timeout(Duration::from_secs(5)).unwrap();
        }
    });
    let authority = rig.phones.watch_account_revocations();
    let poller = tokio::spawn(phone_revocations::watch(Arc::downgrade(&rig.host), authority, Arc::new(Api::new(&base))));
    tokio::time::timeout(Duration::from_secs(5), polling).await.unwrap().unwrap();

    let owner = Arc::new(WindowOwner {
        sessions: rig.sessions.clone(),
        lifetime: rig.lifetime.clone(),
        identity: AttachmentIdentity { epoch: rig.lifetime.epoch().into(), lease: rig.lifetime.hold().unwrap() },
        build: Build { version: None, mobile: Default::default(), handover: None },
        connection: Mutex::new(None),
        before_output: Mutex::new(None),
    });
    let route_path = rig._data.path().join("takeover.sock");
    let route = tokio::net::UnixListener::bind(&route_path).unwrap();
    rig.host.register_phone_route(PhoneRoute {
        attachment: rig.lifetime.attachment(&owner.identity.epoch, &owner.identity.lease).unwrap(),
        lease: owner.identity.lease.clone(), socket: route_path,
        device_scoped: true,
    }).unwrap();
    let secrets = Arc::new(MemorySecrets::default());
    secrets.set("test.revocation-takeover.pairing", "host-e2ee-key", rig.key.secret()).unwrap();
    let window = crate::pairing::PairingManager::with_secrets_for_test("test.revocation-takeover", secrets);
    window.set_phone_owner_for_test(owner.clone());
    let route_task = tokio::spawn(async move {
        loop {
            let (stream, _) = route.accept().await.unwrap();
            let window = window.clone();
            tokio::spawn(async move { let _ = window.routed_phone(stream).await; });
        }
    });
    let mut healthy = connect("other-token").await;
    healthy.authenticated().await;
    let mut phone = connect("token").await;
    phone.authenticated().await;
    assert_eq!(phone.call("sessions.summaries", json!({})).await["result"]["sessions"][0]["id"], "takeover");
    let (actor, connection) = owner.connection.lock().unwrap().clone().unwrap();
    let permit = rig.sessions.mobile.permit(&actor, &connection, "takeover", "tab").unwrap();
    assert!(permit.valid());
    let approval = json!({
        "connection": connection, "sessionId": "takeover", "tabId": "tab",
        "requestId": "test-approval", "optionId": "allow",
    });
    let (checked, checking) = tokio::sync::oneshot::channel();
    let (send_output, output) = std::sync::mpsc::channel();
    *owner.before_output.lock().unwrap() = Some(CheckBarrier {
        first_connection: connection, entered: checked, release: output,
    });
    let mut checked_before_revoke = connect("token").await;
    tokio::time::timeout(Duration::from_secs(5), checking).await.unwrap().unwrap();
    fence_check.send(Box::new(move || {
        assert!(DeviceRegistry.find_by_token("token", Some(5)).unwrap().is_none());
        assert!(!permit.valid(), "work queued by the window grant must lose its permit");
        for method in ["check", "permission"] {
            let error = owner.mobile(&actor, method, approval.clone()).unwrap_err();
            assert!(error.to_string().contains("revoked"), "{method}: {error:#}");
        }
    })).ok().unwrap();
    reply_to_poll.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), acknowledging).await.unwrap().unwrap();

    send_output.send(()).unwrap();
    assert!(checked_before_revoke.read().await.is_none(), "a pre-revocation grant check cannot authenticate afterward");
    assert!(phone.read().await.is_none(), "an idle revoked phone closes without sending another request");
    assert!(connect("token").await.read().await.is_none(), "a revoked credential cannot reconnect");
    for _ in 0..2 {
        assert!(!rig.phones.revoke("phone").unwrap(), "retry a persisted revocation");
        assert_eq!(healthy.call("sessions.summaries", json!({})).await["ok"], true);
    }
    reply_to_ack.send(()).unwrap();
    service.join().unwrap();
    assert_eq!(seen.lock().unwrap()[1].0, format!("/v1/desktop/host-account-bindings/{host_id}/revocations/revoke-1/acknowledge"));
    poller.abort();
    route_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn refusing_a_relay_invite_still_creates_a_nearby_phone_code() {
    let rig = Rig::new().await;
    let mut control = rig.relay.phone_test_hold_control();
    let phones = rig.phones.clone();
    let key = rig.key.clone();
    let epoch = *phones.stopped().borrow();
    let creating = tokio::task::spawn_blocking(move || phones.create_code(&key, Some(6768), epoch));
    let (invite, reply) = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(pending) = control.take() { break pending; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert_eq!(invite["type"], "invite-create");
    reply.send(Ok(json!({"type":"control-error", "reqId":invite["reqId"]}))).unwrap();
    let offer = decode_offer(&creating.await.unwrap().unwrap().link);
    assert!(offer.relay.is_none());
    assert!(offer.direct_endpoints.iter().any(|endpoint| endpoint.ends_with(":6768")));
    assert_ne!(offer.paired_device_id, invite["relayDeviceId"].as_str().unwrap());
    let (cleanup, _) = control.take().expect("retire the possibly issued invite");
    assert_eq!(cleanup["relayDeviceId"], invite["relayDeviceId"]);
    assert!(DeviceRegistry.find_by_token(&offer.device_token, None).unwrap().is_some());
}
impl Drop for Rig {
    fn drop(&mut self) {
        self.host.stop_serving();
        self.relay.stop();
    }
}
struct Phone {
    socket: Socket,
    session: E2eeSession,
}
impl Phone {
    async fn authenticate(mut socket: Socket, handshake: E2eeClientHandshake, token: &str) -> Self {
        socket
            .send(Message::Text(
                serde_json::to_string(handshake.hello()).unwrap().into(),
            ))
            .await
            .unwrap();
        let ready = socket.next().await.unwrap().unwrap().into_text().unwrap();
        let mut session = handshake.accept_ready(&ready).unwrap();
        let auth = json!({"type":"e2ee_auth", "v":2, "transcriptHashB64":session.transcript_hash_b64, "deviceToken":token});
        socket
            .send(Message::Text(
                STANDARD
                    .encode(
                        session
                            .seal(auth.to_string().as_bytes(), PayloadKind::Text)
                            .unwrap(),
                    )
                    .into(),
            ))
            .await
            .unwrap();
        Self { socket, session }
    }
    async fn read(&mut self) -> Option<Value> {
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(5), self.socket.next())
                .await
                .expect("phone response");
            match frame {
                Some(Ok(Message::Text(text))) => {
                    return Some(
                        serde_json::from_slice(
                            &self
                                .session
                                .open(
                                    &STANDARD.decode(text.as_bytes()).unwrap(),
                                    PayloadKind::Text,
                                )
                                .unwrap(),
                        )
                        .unwrap(),
                    )
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                _ => return None,
            }
        }
    }
    async fn authenticated(&mut self) {
        assert_eq!(self.read().await.unwrap()["type"], "e2ee_authenticated");
    }
    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.send(method, params).await;
        loop {
            let reply = self.read().await.unwrap();
            if reply["id"] == "req" {
                return reply;
            }
        }
    }
    async fn send(&mut self, method: &str, params: Value) {
        let request = json!({"id":"req", "method":method, "params":params});
        self.socket
            .send(Message::Text(
                STANDARD
                    .encode(
                        self.session
                            .seal(request.to_string().as_bytes(), PayloadKind::Text)
                            .unwrap(),
                    )
                    .into(),
            ))
            .await
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn headless_phone_relay_authenticates_provisions_and_reconnects() {
    let mut rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    let mut phone = rig.connect("phone", "token", "invite", [7; 32]).await;
    phone.authenticated().await;
    let hash = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([5; 32]);
    let reply = phone
        .call(
            "pairing.provisionRelay",
            json!({"reqId":"install", "newResumeTokenHash":hash}),
        )
        .await;
    assert_eq!(reply["result"]["currentVersion"], 1, "{reply}");
    rig.sink.emit_raw(
        "session_updated",
        serde_json::value::RawValue::from_string("{}".into()).unwrap(),
    );
    assert_eq!(phone.read().await.unwrap()["method"], "sessions.changed");
    let install = rig.command().await;
    assert_eq!(install["relayDeviceId"], "phone");
    assert_eq!(install["authorization"]["mode"], "relay-basis");
    drop(phone);
    let mut resumed = rig.connect("phone", "token", "resume", [7; 32]).await;
    resumed.authenticated().await;
    let reply = resumed
        .call(
            "pairing.getEndpoints",
            json!({"resumeConfirmReqId":"confirm", "installReqId":"status"}),
        )
        .await;
    assert_eq!(reply["result"]["relay"]["relayHostId"], rig.key.host_id());
    assert_eq!(
        rig.command().await["type"],
        "device-credential-install-status"
    );
    assert_eq!(rig.command().await["type"], "device-resume-confirm");
    let denied = resumed
        .call(
            "pairing.provisionRelay",
            json!({"reqId":"again", "newResumeTokenHash":hash}),
        )
        .await;
    assert!(denied.get("error").is_some());
    rig.phones.revoke("phone").unwrap();
    assert_eq!(rig.command().await["type"], "device-revoke");
    assert!(resumed.read().await.is_none());
    let mut revoked = rig.connect("phone", "token", "resume", [7; 32]).await;
    assert!(revoked.read().await.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_registration_alone_never_admits_a_phone_or_another_identity() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    for (id, token, key) in [
        ("phone", "wrong", [7; 32]),
        ("other", "token", [7; 32]),
        ("missing", "missing", [7; 32]),
    ] {
        let mut phone = rig.connect(id, token, "resume", key).await;
        assert!(phone.read().await.is_none());
    }
    let mut valid = rig.connect("phone", "token", "resume", [7; 32]).await;
    valid.authenticated().await;
    let mut impostor = rig.connect("phone", "token", "resume", [8; 32]).await;
    assert!(
        impostor.read().await.is_none(),
        "the pinned phone key is required"
    );
    rig.pair("unapproved", "new", false, false);
    let mut pending = rig.connect("unapproved", "new", "invite", [7; 32]).await;
    assert_eq!(pending.read().await.unwrap()["type"], "pairing_refused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn account_generation_changes_fence_automatic_relay_phones() {
    account_change_fences_automatic_relay_phones("owner", 6).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn same_generation_account_switch_fences_automatic_relay_phones() {
    account_change_fences_automatic_relay_phones("another", 5).await;
}

async fn account_change_fences_automatic_relay_phones(next_user: &str, next_generation: u64) {
    let mut rig = Rig::new().await;
    let mut mirror = AccountMirror {
        user_id: "owner".into(),
        email: "a@b".into(),
        display_name: "Owner".into(),
        host_display_name: None,
        binding_generation: 5,
    };
    save_account_mirror(&mirror).unwrap();
    rig.phones.tick(now_ms());
    rig.pair("phone", "token", true, true);
    rig.open("phone", "resume");
    let mut pre_auth = rig.socket().await;
    let mut phone = rig.connect("phone", "token", "resume", [7; 32]).await;
    phone.authenticated().await;
    assert_eq!(phone.call("host.describe", json!({})).await["ok"], true);
    // A profile update is not a new account binding.
    let stopped = rig.phones.stopped();
    let epoch = *stopped.borrow();
    mirror.display_name = "Updated name".into();
    save_account_mirror(&mirror).unwrap();
    rig.phones.tick(now_ms());
    assert_eq!(*stopped.borrow(), epoch);
    assert_eq!(phone.call("host.describe", json!({})).await["ok"], true);
    mirror.binding_generation = next_generation;
    mirror.user_id = next_user.into();
    save_account_mirror(&mirror).unwrap();
    rig.phones.tick(now_ms());
    assert_ne!(*stopped.borrow(), epoch, "a changed user or generation must fence in-flight admission");
    assert!(phone.read().await.is_none());
    assert!(tokio::time::timeout(Duration::from_secs(5), pre_auth.next()).await.unwrap()
        .is_none_or(|frame| frame.is_err() || matches!(frame, Ok(Message::Close(_)))));
    let revoked = rig.command().await;
    assert_eq!(revoked["type"], "device-revoke");
    assert_eq!(revoked["relayDeviceId"], "phone");
    let mut stale = rig.connect("phone", "token", "resume", [7; 32]).await;
    assert!(stale.read().await.is_none());
    // QR pairings survive account changes and sign-out; automatic credentials
    // remain tied to their original user and generation.
    rig.pair("explicit", "qr", false, true);
    let mut explicit = rig.connect("explicit", "qr", "resume", [8; 32]).await;
    explicit.authenticated().await;
    std::fs::remove_file(crate::store::root().unwrap().join("account.json")).unwrap();
    rig.phones.tick(now_ms());
    let mut signed_out = rig.connect("phone", "token", "resume", [7; 32]).await;
    assert!(signed_out.read().await.is_none());
    let mut explicit = rig.connect("explicit", "qr", "resume", [8; 32]).await;
    explicit.authenticated().await;
    assert_eq!(explicit.call("host.describe", json!({})).await["ok"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn admission_rechecks_account_when_tick_ran_before_the_phone_was_tracked() {
    let rig = Rig::new().await;
    let mirror = AccountMirror {
        user_id: "owner".into(), email: "a@b".into(), display_name: "Owner".into(),
        host_display_name: None, binding_generation: 5,
    };
    save_account_mirror(&mirror).unwrap();
    rig.phones.tick(now_ms());
    rig.pair("phone", "token", true, true);
    DeviceRegistry.touch("phone", "phone-key", "fingerprint", crate::local_runtime::mobile::model::PairingTransport::Relay).unwrap();
    // This is the snapshot held after token authentication and key pinning.
    let authenticated = DeviceRegistry.find_by_token("token", Some(5)).unwrap().unwrap();
    let stopped = rig.phones.stopped();
    for changed in [
        Some(AccountMirror { binding_generation: 6, ..mirror.clone() }),
        Some(AccountMirror { user_id: "another".into(), ..mirror.clone() }),
        None,
    ] {
        // Each case starts with a valid binding and a fresh admission epoch.
        save_account_mirror(&mirror).unwrap();
        rig.phones.tick(now_ms());
        let epoch = *stopped.borrow();
        match changed {
            Some(changed) => save_account_mirror(&changed).unwrap(),
            None => std::fs::remove_file(crate::store::root().unwrap().join("account.json")).unwrap(),
        }
        // The tick cannot cancel a phone that has not yet been tracked. An
        // admission using its earlier snapshot must reject it without another tick.
        rig.phones.tick(now_ms());
        assert!(rig.phones.status().connected.is_empty());
        assert!(rig.phones.admit(&authenticated, "phone-key", epoch).is_err());
        assert!(rig.phones.status().connected.is_empty(), "failed admission must untrack itself");
        // Also try the current epoch: this must fail on the fresh account
        // read, not merely because the tick invalidated the earlier epoch.
        let current_epoch = *stopped.borrow();
        let error = rig.phones.admit(&authenticated, "phone-key", current_epoch).err().expect("stale credential admitted");
        assert!(error.to_string().contains("account changed during admission"), "{error:#}");
        assert!(rig.phones.status().connected.is_empty(), "account rejection must remove the tracked connection");
    }
    std::fs::write(crate::store::root().unwrap().join("account.json"), "invalid").unwrap();
    rig.phones.tick(now_ms());
    let current_epoch = *stopped.borrow();
    assert!(rig.phones.admit(&authenticated, "phone-key", current_epoch).is_err());
    assert!(rig.phones.status().connected.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn admission_rechecks_a_revocation_that_preceded_tracking() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    DeviceRegistry.touch("phone", "phone-key", "fingerprint", crate::local_runtime::mobile::model::PairingTransport::Relay).unwrap();
    let authenticated = DeviceRegistry.find_by_token("token", None).unwrap().unwrap();
    let stopped = rig.phones.stopped();
    let epoch = *stopped.borrow();
    rig.phones.revoke("phone").unwrap();
    assert!(rig.phones.admit(&authenticated, "phone-key", epoch).is_err());
    assert!(rig.phones.status().connected.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_phone_forgets_itself_after_acknowledging_and_cannot_reconnect() {
    let mut rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    let mut phone = rig.connect("phone", "token", "resume", [7; 32]).await;
    phone.authenticated().await;
    let reply = phone.call("pairing.forget", json!({})).await;
    assert_eq!(reply["result"]["forgotten"], true);
    assert!(phone.read().await.is_none());
    assert_eq!(rig.command().await["type"], "device-revoke");
    let mut stale = rig.connect("phone", "token", "resume", [7; 32]).await;
    assert!(stale.read().await.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn window_takeover_fences_pre_auth_and_routes_until_its_lease_ends() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    rig.open("phone", "resume");
    let mut pre_auth = rig.socket().await;
    let mut active = rig.connect("phone", "token", "resume", [7; 32]).await;
    active.authenticated().await;
    assert_eq!(active.call("host.describe", json!({})).await["ok"], true);
    let path = rig._data.path().join("window.sock");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    let lease = rig.lifetime.hold().unwrap();
    rig.host
        .register_phone_route(PhoneRoute {
            attachment: rig
                .lifetime
                .attachment(rig.lifetime.epoch(), &lease)
                .unwrap(),
            lease: lease.clone(),
            socket: path,
            device_scoped: false,
        })
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(5), pre_auth.next())
            .await
            .unwrap()
            .is_none_or(|frame| frame.is_err() || matches!(frame, Ok(Message::Close(_))))
    );
    assert!(active.read().await.is_none());
    rig.open("phone", "resume");
    let (mut window, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    let mut bytes = Vec::new();
    use tokio::io::AsyncReadExt;
    loop {
        let byte = window.read_u8().await.unwrap();
        bytes.push(byte);
        if byte == b'\n' { break; }
    }
    assert!(String::from_utf8(bytes).unwrap().contains("relayDeviceId"));
    rig.lifetime.release(&lease);
    let mut runtime = rig.connect("phone", "token", "resume", [7; 32]).await;
    runtime.authenticated().await;
    rig.host.stop_serving();
    assert!(runtime.read().await.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn retiring_the_relay_cancels_idle_and_pre_auth_phone_connections() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    let mut phone = rig.connect("phone", "token", "resume", [7; 32]).await;
    phone.authenticated().await;
    rig.open("phone", "resume");
    let mut pre_auth = rig.socket().await;
    assert_eq!(phone.call("host.describe", json!({})).await["ok"], true);
    rig.relay.phone_test_retire();
    assert!(phone.read().await.is_none());
    assert!(
        tokio::time::timeout(Duration::from_secs(5), pre_auth.next())
            .await
            .unwrap()
            .is_none_or(|frame| frame.is_err() || matches!(frame, Ok(Message::Close(_))))
    );
}

#[cfg(feature = "desktop")]
struct WindowPhoneOwner {
    build: crate::local_runtime::client::Build,
}

#[cfg(feature = "desktop")]
impl crate::phone::Owner for WindowPhoneOwner {
    fn attachment(&self) -> Result<crate::local_runtime::client::AttachmentIdentity> {
        Ok(crate::local_runtime::client::AttachmentIdentity { epoch: "test-epoch".into(), lease: "test-lease".into() })
    }
    fn mobile(&self, _: &crate::local_runtime::mobile::Actor, _: &str, _: Value) -> Result<Value> { Ok(json!({})) }
    fn build(&self) -> &crate::local_runtime::client::Build { &self.build }
    fn disconnect(&self) {}
}

#[cfg(feature = "desktop")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn window_paired_phone_reconnects_after_detach_with_computer_operation_off() {
    use crate::keychain::{testing::MemorySecrets, SecretStore};
    use crate::local_runtime::mobile::model::{PairingConnectionMode, PairingOffer};
    use std::os::unix::fs::PermissionsExt;

    async fn direct_phone(port: u16, offer: &PairingOffer) -> Phone {
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (socket, _) = tokio_tungstenite::client_async(format!("ws://127.0.0.1:{port}/"), tcp).await.unwrap();
        let handshake = E2eeClientHandshake::with_secret([7; 32], &offer.public_key_b64, "direct", None).unwrap();
        Phone::authenticate(socket, handshake, &offer.device_token).await
    }

    let secrets = Arc::new(MemorySecrets::default());
    let keys = key::KeyStore::at(key::Location::Keychain { service: "test.handoff.machine-host".into() }, secrets.clone());
    let window_port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let rig = Rig::with_keys(Some((keys, window_port))).await;
    secrets.set("test.handoff.pairing", "host-e2ee-key", rig.key.secret()).unwrap();
    let mut window = crate::pairing::PairingManager::with_secrets_for_test("test.handoff", secrets.clone());
    window.set_phone_port_for_test(window_port);
    window.set_phone_owner_for_test(Arc::new(WindowPhoneOwner { build: crate::local_runtime::client::Build {
        version: None, mobile: Default::default(), handover: None,
    }}));
    let lease = rig.lifetime.hold().unwrap();
    let epoch = rig.lifetime.epoch();
    assert_eq!(rig.host.status().host_key, HostKeyState::Needed);
    // PRO-303: phone pairing requires remote control enabled in settings when no phones are paired yet.
    let mut settings = crate::store::settings::load();
    settings.pairing.remote_control = Some(true);
    crate::store::settings::save(&settings).unwrap();
    let created = window.generate_pairing(PairingConnectionMode::LocalOnly).await.unwrap();
    let offer = decode_offer(&created.active_pairing.unwrap().pairing_url);
    let mut phone = direct_phone(window_port, &offer).await;
    let pending = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(pending) = window.status().pending_approval { break pending; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    window.approve_pairing(&pending.request_id).unwrap();
    phone.authenticated().await;
    assert!(crate::phone::registry::has_paired_phone().unwrap());

    rig.host.execute(wire::ADOPT_KEY, json!({
        "epoch": epoch, "lease": lease,
        "secretB64": STANDARD.encode(secrets.stored("test.handoff.pairing", "host-e2ee-key").unwrap()),
    })).unwrap();
    assert_eq!(secrets.stored("test.handoff.machine-host", "host-e2ee-key").unwrap(), rig.key.secret());
    window.stop();
    rig.lifetime.release(&lease);
    assert!(phone.read().await.is_none());
    let status = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            rig.host.clone().reconcile(false).await;
            let status = rig.host.status();
            if status.listening.is_some() { break status; }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.unwrap();
    assert!(rig.host.keeps_runtime());
    assert!(!status.enabled, "the computer-operation switch stays off");
    assert!(status.phones.hosting);
    assert_eq!(status.listening.unwrap().parse::<std::net::SocketAddr>().unwrap().port(), window_port);

    let window = crate::pairing::PairingManager::with_secrets_for_test("test.handoff", secrets);
    window.set_phone_owner_for_test(Arc::new(WindowPhoneOwner { build: crate::local_runtime::client::Build {
        version: None, mobile: Default::default(), handover: None,
    }}));
    let lease = rig.lifetime.hold().unwrap();
    let run = rig._data.path().join("run");
    std::fs::create_dir(&run).unwrap();
    let path = run.join("w");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    rig.host.execute(wire::PHONE_ROUTE, json!({"epoch": epoch, "lease": lease, "socket": path})).unwrap();
    let route = tokio::spawn({
        let window = window.clone();
        async move {
            let (stream, _) = listener.accept().await.unwrap();
            window.routed_phone(stream).await.unwrap();
        }
    });
    let mut forwarded = direct_phone(window_port, &offer).await;
    forwarded.authenticated().await;
    assert!(rig.phones.status().connected.is_empty(), "the window served this connection");
    window.stop();
    rig.lifetime.release(&lease);
    assert!(forwarded.read().await.is_none());
    route.await.unwrap();
    rig.host.clone().reconcile(false).await;
    assert!(!rig.host.status().phone_route);

    let session: crate::store::index::SessionEntry = serde_json::from_value(json!({
        "id": "window-session", "projectPath": "/repo", "cwd": "/repo", "title": "Review",
        "created": "2026-01-01", "modified": "2026-01-01",
    })).unwrap();
    crate::store::index::save(&[session]).unwrap();
    let mut reconnected = direct_phone(window_port, &offer).await;
    reconnected.authenticated().await;
    let summaries = reconnected.call("sessions.summaries", json!({})).await;
    assert_eq!(summaries["result"]["sessions"][0]["id"], "window-session");
    assert_eq!(reconnected.call("rpc.hello", json!({})).await["ok"], false);

    let mut remote = rig.connect(&offer.paired_device_id, &offer.device_token, "resume", [7; 32]).await;
    remote.authenticated().await;
    assert_eq!(remote.call("sessions.summaries", json!({})).await["ok"], true);
}

fn decode_offer(link: &str) -> crate::local_runtime::mobile::model::PairingOffer {
    let url = url::Url::parse(link).unwrap();
    let code = url.query_pairs().find(|(key, _)| key == "code").unwrap().1;
    serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(code.as_bytes()).unwrap()).unwrap()
}

#[cfg(feature = "desktop")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forwarded_relay_retirement_cancels_only_its_own_window_legs() {
    use crate::keychain::SecretStore;
    use crate::local_runtime::client::Build;
    let mut rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    rig.pair("replacement", "replacement-token", false, true);
    let path = rig._data.path().join("window-relay.sock");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    let lease = rig.lifetime.hold().unwrap();
    rig.host.register_phone_route(PhoneRoute {
        attachment: rig.lifetime.attachment(rig.lifetime.epoch(), &lease).unwrap(),
        lease,
        socket: path,
        device_scoped: false,
    }).unwrap();
    let secrets = Arc::new(crate::keychain::testing::MemorySecrets::default());
    secrets.set("test.forwarded-relay.pairing", "host-e2ee-key", rig.key.secret()).unwrap();
    let manager = crate::pairing::PairingManager::with_secrets_for_test("test.forwarded-relay", secrets);
    manager.set_phone_owner_for_test(Arc::new(WindowPhoneOwner { build: Build {
        version: None, mobile: Default::default(), handover: None,
    }}));
    let window = tokio::spawn(async move {
        loop {
            let (route, _) = listener.accept().await.unwrap();
            let manager = manager.clone();
            tokio::spawn(async move {
                let _ = manager.routed_phone(route).await;
            });
        }
    });
    let mut old = rig.connect("phone", "token", "resume", [7; 32]).await;
    old.authenticated().await;
    assert_eq!(old.call("host.describe", json!({})).await["ok"], true);
    rig.open("phone", "resume");
    let mut pending = rig.socket().await;

    let rpc = match &*rig.host.rpc.lock().unwrap() { Rpc::Ready(rpc) => rpc.clone(), _ => unreachable!() };
    let (replacement, _commands) = crate::remote::host::RelayHost::phone_test_registration(
        rpc, format!("http://{}", rig.cell.local_addr().unwrap()), [9; 32]);
    replacement.set_routes(rig.host.clone());
    rig.host.use_relay(&replacement);
    let original = std::mem::replace(&mut rig.relay, replacement);
    let mut current = rig.connect("replacement", "replacement-token", "resume", [8; 32]).await;
    current.authenticated().await;
    original.phone_test_retire();
    assert!(old.read().await.is_none());
    assert!(tokio::time::timeout(Duration::from_secs(5), pending.next()).await.unwrap()
        .is_none_or(|frame| frame.is_err() || matches!(frame, Ok(Message::Close(_)))));
    assert_eq!(current.call("host.describe", json!({})).await["ok"], true);
    window.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_phone_waits_for_approval_and_keeps_its_identity_after_reconnect() {
    let mut rig = Rig::new().await;
    let created: wire::CreatedPhoneCode = serde_json::from_value(rig.host.phone_code().unwrap()).unwrap();
    let offer = decode_offer(&created.link);
    let invite = offer.relay.as_ref().expect("terminal QR carries a Relay invite");
    assert_eq!(invite.relay_host_id, rig.key.host_id());
    assert_eq!(created.expires_at, invite.invite_expires_at);
    assert!(offer.direct_endpoints.is_empty(), "the server has no direct listener");
    let minted = rig.command().await;
    assert_eq!(minted["type"], "invite-create");
    assert_eq!(minted["relayDeviceId"], offer.paired_device_id);
    let mut phone = rig
        .connect(
            &offer.paired_device_id,
            &offer.device_token,
            "invite",
            [7; 32],
        )
        .await;
    let deadline = Instant::now() + Duration::from_secs(5);
    let pending = loop {
        assert!(Instant::now() < deadline, "the phone must request approval");
        if let Some(pending) = rig.phones.status().pending {
            break pending;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert!(rig.phones.status().connected.is_empty());
    rig.phones.approve(&pending.request_id).unwrap();
    phone.authenticated().await;
    let installed = phone.call("pairing.provisionRelay", json!({
        "reqId": "pairing-install", "newResumeTokenHash": crate::relay_e2ee::random_token(),
    })).await;
    assert_eq!(installed["ok"], true, "{installed}");
    let install = rig.command().await;
    assert_eq!(install["authorization"]["mode"], "relay-basis");
    assert_eq!(install["relayDeviceId"], offer.paired_device_id);
    drop(phone);
    let mut resumed = rig
        .connect(
            &offer.paired_device_id,
            &offer.device_token,
            "resume",
            [7; 32],
        )
        .await;
    resumed.authenticated().await;
    assert_eq!(DeviceRegistry.list().unwrap()[0].id, offer.paired_device_id);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disabling_the_machine_fences_pre_auth_and_new_relay_admission() {
    let rig = Rig::new().await;
    rig.open("phone", "resume");
    let mut pre_auth = rig.socket().await;
    rig.host.state.lock().unwrap().enabled = false;
    rig.host.stop_serving();
    assert!(
        tokio::time::timeout(Duration::from_secs(5), pre_auth.next())
            .await
            .unwrap()
            .is_none_or(|frame| frame.is_err() || matches!(frame, Ok(Message::Close(_))))
    );
    let (_, cancel) = mpsc::unbounded_channel();
    assert!(!crate::remote::host::MachineRoutes::forward_phone(
        &*rig.host,
        wire::Forwarded::Direct { peer: None },
        cancel
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn authenticated_direct_phone_can_provision_the_runtime_relay() {
    let mut rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    let rpc = match &*rig.host.rpc.lock().unwrap() {
        Rpc::Ready(rpc) => rpc.clone(),
        _ => unreachable!(),
    };
    let listener = direct::listen_everywhere(rig.host.clone(), rpc, 0).unwrap();
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], listener.address.port()));
    rig.host.state.lock().unwrap().listeners = vec![listener];
    let stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let (mut socket, _) = tokio_tungstenite::client_async(format!("ws://{address}/"), stream)
        .await
        .unwrap();
    let handshake =
        E2eeClientHandshake::with_secret([7; 32], &rig.key.public_key_b64(), "direct", None)
            .unwrap();
    socket
        .send(Message::Text(
            serde_json::to_string(handshake.hello()).unwrap().into(),
        ))
        .await
        .unwrap();
    let ready = socket.next().await.unwrap().unwrap().into_text().unwrap();
    let mut session = handshake.accept_ready(&ready).unwrap();
    let auth = json!({"type":"e2ee_auth", "v":2, "transcriptHashB64":session.transcript_hash_b64, "deviceToken":"token"});
    socket
        .send(Message::Text(
            STANDARD
                .encode(
                    session
                        .seal(auth.to_string().as_bytes(), PayloadKind::Text)
                        .unwrap(),
                )
                .into(),
        ))
        .await
        .unwrap();
    let mut phone = Phone { socket, session };
    phone.authenticated().await;
    let reply = phone.call("pairing.provisionRelay", json!({"reqId":"install", "newResumeTokenHash":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([5;32])})).await;
    assert_eq!(reply["ok"], true, "{reply}");
    let install = rig.command().await;
    assert_eq!(install["authorization"]["mode"], "authenticated-direct");
    assert_eq!(install["relayDeviceId"], "phone");
    assert!(install["authorization"]["directAuthId"]
        .as_str()
        .is_some_and(crate::remote::host::valid_opaque_id));
}

/// The phone's next close frame: its code, or `None` when the socket ended without one.
async fn close_code(phone: &mut Phone) -> Option<u16> {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), phone.socket.next()).await.expect("the Mac closed the phone") {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(frame))) => return frame.map(|frame| u16::from(frame.code)),
            other => panic!("expected a close frame, got {other:?}"),
        }
    }
}

/// The window makes a pairing for a new phone of the account before anybody was
/// asked, and asks when it connects. With the window closed nobody can be.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_phone_of_the_account_is_refused_while_the_window_is_closed() {
    let rig = Rig::new().await;
    save_account_mirror(&AccountMirror { user_id: "owner".into(), email: "a@b".into(), display_name: "Owner".into(), host_display_name: None, binding_generation: 5 }).unwrap();
    rig.phones.tick(now_ms());
    let refused = |answer: Option<Value>| {
        let answer = answer.expect("told why");
        assert_eq!((&answer["type"], &answer["reason"]), (&json!("pairing_refused"), &json!("not-approved")), "{answer}");
    };
    rig.pair("new", "new", true, false);
    for _ in 0..2 {
        refused(rig.connect("new", "new", "invite", [7; 32]).await.read().await);
        let saved = DeviceRegistry.list().unwrap().into_iter().find(|device| device.id == "new").unwrap();
        assert!(saved.last_seen_at.is_none() && saved.public_key.is_empty(), "a refusal must not make it an old phone");
    }

    // One in use stays, and comes back with its key on a new pairing.
    rig.pair("used", "used", true, true);
    rig.connect("used", "used", "resume", [8; 32]).await.authenticated().await;
    rig.pair("again", "again", true, false);
    rig.connect("again", "again", "invite", [8; 32]).await.authenticated().await;

    // Taken out, its key lets nothing in any more.
    DeviceRegistry.revoke("used").unwrap();
    rig.pair("after", "after", true, false);
    refused(rig.connect("after", "after", "invite", [8; 32]).await.read().await);
}

/// #1315: the runtime closes a phone whose credential it refuses with 4401,
/// at authentication and when the phone is revoked while connected, so the
/// phone tells a revocation from a dropped connection.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn direct_phones_are_closed_as_refused_when_their_credential_is_refused_or_revoked() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    let rpc = match &*rig.host.rpc.lock().unwrap() {
        Rpc::Ready(rpc) => rpc.clone(),
        _ => unreachable!(),
    };
    let listener = direct::listen_everywhere(rig.host.clone(), rpc, 0).unwrap();
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], listener.address.port()));
    rig.host.state.lock().unwrap().listeners = vec![listener];
    let connect = |token: &'static str| {
        let key = rig.key.public_key_b64();
        async move {
            let stream = tokio::net::TcpStream::connect(address).await.unwrap();
            let (socket, _) = tokio_tungstenite::client_async(format!("ws://{address}/"), stream).await.unwrap();
            let handshake = E2eeClientHandshake::with_secret([7; 32], &key, "direct", None).unwrap();
            Phone::authenticate(socket, handshake, token).await
        }
    };

    let mut unknown = connect("not-a-paired-token").await;
    assert_eq!(close_code(&mut unknown).await, Some(crate::phone::CREDENTIAL_REFUSED), "an unknown credential");

    let mut phone = connect("token").await;
    phone.authenticated().await;
    let phones = rig.phones.clone();
    assert!(tokio::task::spawn_blocking(move || phones.revoke("phone")).await.unwrap().unwrap());
    assert_eq!(close_code(&mut phone).await, Some(crate::phone::CREDENTIAL_REFUSED), "revoked while connected");

    let mut again = connect("token").await;
    assert_eq!(close_code(&mut again).await, Some(crate::phone::CREDENTIAL_REFUSED), "the revoked credential afterwards");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn signed_out_and_unreadable_accounts_do_not_admit_automatic_relay_credentials() {
    let rig = Rig::new().await;
    rig.pair("automatic", "auto", true, true);
    rig.pair("explicit", "qr", false, true);
    let mut signed_out = rig.connect("automatic", "auto", "resume", [7; 32]).await;
    assert!(signed_out.read().await.is_none());
    let mut explicit = rig.connect("explicit", "qr", "resume", [7; 32]).await;
    explicit.authenticated().await;
    std::fs::write(
        crate::store::root().unwrap().join("account.json"),
        "invalid",
    )
    .unwrap();
    let mut unknown = rig.connect("automatic", "auto", "resume", [7; 32]).await;
    assert!(unknown.read().await.is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stale_relay_assignments_are_rejected_before_opening_the_data_leg() {
    let rig = Rig::new().await;
    let stopped = rig.phones.stopped();
    let epoch = *stopped.borrow();
    let forwarded = wire::Forwarded::Relay {
        cell_url: format!("http://{}", rig.cell.local_addr().unwrap()),
        relay_host_id: rig.key.host_id(),
        generation: 36,
        connection: wire::RelayConnection {
            conn_id: "connection".into(),
            conn_ticket: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([4; 32]),
            kind: "resume".into(),
            relay_device_id: "phone".into(),
            attach_deadline_ms: 5000,
        },
    };
    let error = rig
        .phones
        .clone()
        .serve_relay(rig.key.clone(), forwarded, Some(6768), epoch)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("stale host assignment"));
}

async fn wait_disconnected(rig: &Rig) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !rig.phones.status().connected.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("phone disconnect must release its tracking guard");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn disconnected_automatic_phones_lose_relay_credentials_on_account_changes() {
    for next in [Some(("another", 5)), Some(("owner", 6)), None] {
        let mut rig = Rig::new().await;
        let mut mirror = AccountMirror {
            user_id: "owner".into(), email: "a@b".into(), display_name: "Owner".into(),
            host_display_name: None, binding_generation: 5,
        };
        save_account_mirror(&mirror).unwrap();
        rig.phones.tick(now_ms());
        rig.pair("phone", "token", true, true);
        let mut phone = rig.connect("phone", "token", "resume", [7; 32]).await;
        phone.authenticated().await;
        drop(phone);
        wait_disconnected(&rig).await;
        match next {
            Some((user, generation)) => {
                mirror.user_id = user.into();
                mirror.binding_generation = generation;
                save_account_mirror(&mirror).unwrap();
            }
            None => std::fs::remove_file(crate::store::root().unwrap().join("account.json")).unwrap(),
        }
        rig.phones.tick(now_ms());
        let revoked = rig.command().await;
        assert_eq!(revoked["type"], "device-revoke");
        assert_eq!(revoked["relayDeviceId"], "phone");
        let mut stale = rig.connect("phone", "token", "resume", [7; 32]).await;
        assert!(stale.read().await.is_none());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn externally_removed_disconnected_phones_lose_relay_credentials() {
    for delete_record in [false, true] {
        let mut rig = Rig::new().await;
        rig.pair("phone", "token", false, true);
        let mut phone = rig.connect("phone", "token", "resume", [7; 32]).await;
        phone.authenticated().await;
        drop(phone);
        wait_disconnected(&rig).await;
        if delete_record {
            crate::store::write_json(&crate::store::root().unwrap().join("devices.json"), &json!({"devices":[]})).unwrap();
        } else {
            DeviceRegistry.revoke("phone").unwrap();
        }
        rig.phones.tick(now_ms());
        let revoked = rig.command().await;
        assert_eq!(revoked["type"], "device-revoke");
        assert_eq!(revoked["relayDeviceId"], "phone");
        let mut stale = rig.connect("phone", "token", "resume", [7; 32]).await;
        assert!(stale.read().await.is_none());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn removal_without_a_phone_socket_is_retained_until_relay_control_returns() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    // Registry discovery is independent of whether this runtime served a socket.
    rig.phones.tick(now_ms());
    rig.relay.phone_test_retire();
    DeviceRegistry.revoke("phone").unwrap();
    rig.phones.tick(now_ms());
    let rpc = match &*rig.host.rpc.lock().unwrap() {
        Rpc::Ready(rpc) => rpc.clone(),
        _ => unreachable!(),
    };
    let (relay, mut commands) = crate::remote::host::RelayHost::phone_test_registration(
        rpc, format!("http://{}", rig.cell.local_addr().unwrap()), [9; 32],
    );
    rig.host.use_relay(&relay);
    rig.phones.tick(now_ms());
    let revoked = tokio::time::timeout(Duration::from_secs(5), commands.recv()).await.unwrap().unwrap();
    assert_eq!(revoked["type"], "device-revoke");
    assert_eq!(revoked["relayDeviceId"], "phone");
    relay.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_revocations_retry_control_loss_before_send_or_acknowledgment() {
    for sent_before_loss in [false, true] {
        let rig = Rig::new().await;
        rig.pair("phone", "token", false, true);
        rig.phones.tick(now_ms());
        let mut control = rig.relay.phone_test_hold_control();
        DeviceRegistry.revoke("phone").unwrap();
        rig.phones.tick(now_ms());
        // The first queue accepted the command. It can disappear before the
        // control loop reads it, or after send but before its reply arrives.
        let old_reply = if sent_before_loss {
            let (request, reply) = control.take().expect("initial revocation");
            assert_eq!(request["type"], "device-revoke");
            assert_eq!(request["relayDeviceId"], "phone");
            rig.phones.tick(now_ms());
            assert!(control.take().is_none(), "do not duplicate an outstanding request on a live registration");
            Some(reply)
        } else { None };
        drop(control);
        let mut replacement = rig.relay.phone_test_hold_control();
        rig.phones.tick(now_ms());
        let (retried, reply) = replacement.take().expect("unacknowledged revocation must survive control loss");
        assert_eq!(retried["type"], "device-revoke");
        assert_eq!(retried["relayDeviceId"], "phone");
        drop(old_reply);
        // An error is not an acknowledgment; keep retrying the removal.
        reply.send(Ok(json!({"type":"control-error", "reqId":retried["reqId"]}))).unwrap();
        rig.phones.tick(now_ms());
        let (retried, reply) = replacement.take().expect("a refusal must not discard the revocation");
        reply.send(Ok(json!({"type":"device-revoked", "reqId":retried["reqId"]}))).unwrap();
        rig.phones.tick(now_ms());
        rig.phones.tick(now_ms());
        assert!(replacement.take().is_none(), "only an acknowledged revocation leaves the retry set");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_revocations_survive_restart_before_send_or_acknowledgment() {
    for sent_before_restart in [false, true] {
        let rig = Rig::new().await;
        rig.pair("phone", "token", false, true);
        rig.phones.tick(now_ms());
        let mut control = rig.relay.phone_test_hold_control();
        DeviceRegistry.revoke("phone").unwrap();
        rig.phones.tick(now_ms());
        let old_reply = if sent_before_restart {
            let (_, reply) = control.take().expect("initial revocation");
            Some(reply)
        } else { None };
        // Fresh Phones loads only the journal and registry, not the old
        // pending map, response receivers, or known-device cache.
        let restarted = rig.phones.restart_for_test(rig.sink.clone());
        drop(control);
        let mut control = rig.relay.phone_test_hold_control();
        restarted.use_relay(&rig.relay);
        restarted.tick(now_ms());
        let (request, reply) = control.take().expect("restart must recover unacknowledged revocation");
        assert_eq!(request["type"], "device-revoke");
        assert_eq!(request["relayDeviceId"], "phone");
        drop(old_reply);
        let journal = crate::store::root().unwrap().join("phone-relay-cleanup.json");
        let saved: Value = crate::store::read_json(&journal).unwrap().unwrap();
        assert_eq!(saved["pending"], json!(["phone"]), "queue acceptance must not clear durable intent");
        reply.send(Ok(json!({"type":"device-revoked", "reqId":request["reqId"]}))).unwrap();
        restarted.tick(now_ms());
        let saved: Value = crate::store::read_json(&journal).unwrap().unwrap();
        assert_eq!(saved["pending"], json!([]));
        let acknowledged = restarted.restart_for_test(rig.sink.clone());
        acknowledged.use_relay(&rig.relay);
        acknowledged.tick(now_ms());
        assert!(control.take().is_none(), "acknowledged cleanup must stay complete after restart");
        acknowledged.stop();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_recovers_external_deletion_before_a_cleanup_tick_and_offline_pending_work() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    rig.phones.tick(now_ms());
    // Delete the complete record while the service is stopped. The known
    // identity must survive independently of both sockets and devices.json.
    rig.phones.stop();
    crate::store::write_json(&crate::store::root().unwrap().join("devices.json"), &json!({"devices":[]})).unwrap();
    let offline = rig.phones.restart_for_test(rig.sink.clone());
    offline.tick(now_ms());
    // Restart again before any relay registration exists: durable pending work
    // must not depend on a previous control queue or its lifetime.
    let restarted = offline.restart_for_test(rig.sink.clone());
    let mut control = rig.relay.phone_test_hold_control();
    restarted.use_relay(&rig.relay);
    restarted.tick(now_ms());
    let (request, reply) = control.take().expect("removed identity must survive both restarts");
    assert_eq!(request["relayDeviceId"], "phone");
    reply.send(Ok(json!({"type":"device-revoked", "reqId":request["reqId"]}))).unwrap();
    restarted.tick(now_ms());
    restarted.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn restart_completes_durable_revocation_intent_before_phone_admission() {
    let rig = Rig::new().await;
    rig.pair("phone", "token", false, true);
    // Simulate process death between the write-ahead intent and the registry
    // mutation. The old token must not become usable after its relay ack.
    crate::store::write_json(&crate::store::root().unwrap().join("phone-relay-cleanup.json"),
        &json!({"known":["phone"], "pending":["phone"]})).unwrap();
    let restarted = rig.phones.restart_for_test(rig.sink.clone());
    assert!(DeviceRegistry.find_by_token("token", None).unwrap().is_none());
    let mut control = rig.relay.phone_test_hold_control();
    restarted.use_relay(&rig.relay);
    restarted.tick(now_ms());
    let (request, reply) = control.take().expect("write-ahead intent must still reach the relay");
    reply.send(Ok(json!({"type":"device-revoked", "reqId":request["reqId"]}))).unwrap();
    restarted.tick(now_ms());
    assert!(DeviceRegistry.find_by_token("token", None).unwrap().is_none());
    restarted.stop();
}

/// A paired computer's connection to the machine, as `machine/11` sees it.
struct Desk {
    rpc: Arc<WorkspaceRpc>,
    peer: Arc<crate::remote::server::Peer>,
    _notifications: crate::remote::server::Notifications,
}

impl Desk {
    /// A connection of `device_id` with `authority`; nothing says here that
    /// it was ever paired.
    async fn caller(rig: &Rig, device_id: &str, authority: crate::remote::protocol::Authority) -> (Self, Value) {
        let rpc = match &*rig.host.rpc.lock().unwrap() {
            Rpc::Ready(rpc) => rpc.clone(),
            _ => panic!("served"),
        };
        let (peer, notifications) = crate::remote::server::Peer::new(device_id.into(), authority);
        let desk = Self { rpc, peer, _notifications: notifications };
        let hello = desk.call("rpc.hello", json!({ "protocol": "terminalx-workspace-rpc/1", "want": ["machine/1", "machine/11"], "client": { "app": "terminalx-desktop" } })).await;
        (desk, hello)
    }

    async fn paired(rig: &Rig, id: &str) -> Self {
        rig.host.registry().put(registry::PairedComputer {
            id: id.into(),
            token_hash: registry::token_hash(id),
            label: format!("{id}'s Mac"),
            platform: Some("macos".into()),
            client_public_key_b64: None,
            fingerprint: None,
            approved_at: chrono::Utc::now().timestamp_millis(),
            last_seen_at: None,
            relay_device_id: None,
            next_token_hash: None,
            disconnected_at: None,
            other: Default::default(),
        }).unwrap();
        Self::again(rig, id).await
    }

    /// Another connection of the computer `id`.
    async fn again(rig: &Rig, id: &str) -> Self {
        let (desk, hello) = Self::caller(rig, id, crate::remote::protocol::Authority::Manage).await;
        assert!(hello["result"]["capabilities"].as_array().unwrap().contains(&json!("machine/11")), "{hello}");
        desk
    }

    async fn call(&self, method: &str, params: Value) -> Value {
        self.rpc.handle(&self.peer, &json!({ "id": "req", "method": method, "params": params })).await
    }

    async fn code(&self) -> (String, crate::local_runtime::mobile::model::PairingOffer) {
        let made = self.call("machine.phoneCode", json!({})).await;
        assert_eq!(made["ok"], true, "{made}");
        (made["result"]["codeId"].as_str().unwrap().into(), decode_offer(made["result"]["link"].as_str().unwrap()))
    }

    /// What the page shows once a phone used the code.
    async fn asking(&self, code_id: &str) -> Value {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let status = self.call("machine.phoneStatus", json!({ "codeId": code_id })).await;
            if status["result"]["state"] == "asking" {
                return status["result"].clone();
            }
            assert_eq!(status["result"]["state"], "waiting", "{status}");
            assert!(Instant::now() < deadline, "the phone must ask");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

fn refused_with(answer: &Value) -> &str {
    answer["error"]["code"].as_str().unwrap_or("not refused")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_person_at_a_paired_computer_lets_a_phone_in_by_the_fingerprint_they_saw() {
    let rig = Rig::new().await;
    let desk = Desk::paired(&rig, "desk").await;
    let (code_id, offer) = desk.code().await;
    assert_eq!(offer.paired_device_id, code_id);
    let mut phone = rig.connect(&offer.paired_device_id, &offer.device_token, "invite", [7; 32]).await;
    let asking = desk.asking(&code_id).await;
    let (request_id, fingerprint) = (asking["requestId"].clone(), asking["fingerprint"].clone());
    assert!(fingerprint.as_str().is_some_and(|shown| !shown.is_empty()));

    // Allow counts for this code, this request and this fingerprint only.
    for (what, answer) in [
        ("another fingerprint", json!({ "codeId": code_id, "requestId": request_id, "fingerprint": "0000·0000·0000·0000" })),
        ("another request", json!({ "codeId": code_id, "requestId": "other", "fingerprint": fingerprint })),
        ("another code", json!({ "codeId": "other", "requestId": request_id, "fingerprint": fingerprint })),
    ] {
        assert_eq!(refused_with(&desk.call("machine.phoneAllow", answer).await), "not_found", "{what}");
    }
    let unsaid = desk.call("machine.phoneAllow", json!({ "codeId": code_id, "requestId": request_id })).await;
    assert_eq!(refused_with(&unsaid), "invalid_params", "an answer that does not say what was seen is none");
    assert!(DeviceRegistry.list().unwrap()[0].approved_at.is_none());

    let allowed = desk.call("machine.phoneAllow", json!({ "codeId": code_id, "requestId": request_id, "fingerprint": fingerprint })).await;
    assert_eq!(allowed["result"]["allowed"], true, "{allowed}");
    phone.authenticated().await;
    let saved = DeviceRegistry.list().unwrap().remove(0);
    let by = saved.let_in_by.expect("the machine keeps which computer let it in");
    assert_eq!((by.computer_id.as_deref(), by.computer.as_deref()), (Some("desk"), Some("desk's Mac")));
    let entries = rig.host.activity().recent().unwrap();
    let noted = entries.iter().find(|entry| entry.kind == activity::Kind::PhoneLetIn).expect("the activity log says so");
    assert_eq!(noted.computer.as_deref(), Some("desk's Mac"));
    assert!(!serde_json::to_string(&entries).unwrap().contains(&offer.device_token), "never the code");
    // Spent: nothing is left to allow.
    let status = desk.call("machine.phoneStatus", json!({ "codeId": code_id })).await;
    assert_eq!(status["result"], json!({ "state": "ended" }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_a_computer_this_machine_paired_may_let_a_phone_in() {
    use crate::remote::protocol::Authority;
    let rig = Rig::new().await;
    let desk = Desk::paired(&rig, "desk").await;
    let (code_id, offer) = desk.code().await;
    let _phone = rig.connect(&offer.paired_device_id, &offer.device_token, "invite", [7; 32]).await;
    let asking = desk.asking(&code_id).await;
    let answer = json!({ "codeId": code_id, "requestId": asking["requestId"], "fingerprint": asking["fingerprint"] });
    rig.pair("paired-phone", "phone-token", false, true);

    // Each says of itself that it is the desktop app; the machine's own record says otherwise.
    for (who, authority) in [("paired-phone", Authority::Manage), ("a-stranger", Authority::Manage), ("desk", Authority::Participate)] {
        let (caller, _) = Desk::caller(&rig, who, authority).await;
        for method in crate::remote::machine::PHONE_PAIRING {
            let refused = caller.call(method, answer.clone()).await;
            assert_eq!(refused["ok"], false, "{who} {method}: {refused}");
        }
    }
    // Neither another computer, nor another connection of the same one, nor
    // this machine's own terminal answers for a code it did not make.
    let other = Desk::paired(&rig, "other").await;
    let again = Desk::again(&rig, "desk").await;
    for (who, caller) in [("another computer", &other), ("another connection", &again)] {
        assert_eq!(refused_with(&caller.call("machine.phoneAllow", answer.clone()).await), "not_found", "{who}");
        assert_eq!(caller.call("machine.phoneStatus", answer.clone()).await["result"]["state"], "ended", "{who}");
        caller.call("machine.phoneDecline", answer.clone()).await;
    }
    assert!(rig.phones.approve(asking["requestId"].as_str().unwrap()).is_err());
    // Nor does the runtime's own socket, which a process here can reach, know any of these calls.
    for method in crate::remote::machine::PHONE_PAIRING {
        assert_eq!(rig.host.execute(method, answer.clone()).unwrap_err().code, "unsupported", "{method}");
    }
    assert_eq!(desk.asking(&code_id).await["requestId"], asking["requestId"], "it still waits for the person who made it");
    assert!(DeviceRegistry.list().unwrap().iter().all(|device| device.id != code_id || device.approved_at.is_none()));

    // Disconnected by the person here: its connection may outlive that a moment, its rights do not.
    rig.host.disconnect("desk").unwrap();
    assert_eq!(refused_with(&desk.call("machine.phoneAllow", answer).await), "forbidden");
    assert_eq!(refused_with(&desk.call("machine.phoneCode", json!({})).await), "forbidden");
    assert!(rig.phones.status().code.is_none(), "its code went with it");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_computers_phone_code_ends_with_its_connection_its_removal_and_decline() {
    let rig = Rig::new().await;
    for how in ["connection", "removal", "decline"] {
        let desk = Desk::paired(&rig, "desk").await;
        let (code_id, offer) = desk.code().await;
        let mut phone = rig.connect(&offer.paired_device_id, &offer.device_token, "invite", [7; 32]).await;
        desk.asking(&code_id).await;
        match how {
            "connection" => desk.rpc.disconnect(&desk.peer),
            "removal" => assert!(rig.host.revoke("desk").unwrap()),
            _ => assert_eq!(desk.call("machine.phoneDecline", json!({ "codeId": code_id })).await["ok"], true),
        }
        let refused = phone.read().await.expect("the phone is told");
        assert_eq!(refused["type"], "pairing_refused", "{how}: {refused}");
        let deadline = Instant::now() + Duration::from_secs(5);
        while !DeviceRegistry.list().unwrap().is_empty() {
            assert!(Instant::now() < deadline, "{how}: the unused phone stays behind");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(rig.phones.status().code.is_none(), "{how}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_computer_never_ends_anothers_phone_code_and_cannot_make_codes_without_end() {
    let rig = Rig::new().await;
    let (desk, other) = (Desk::paired(&rig, "desk").await, Desk::paired(&rig, "other").await);
    rig.host.phone_code().unwrap();
    assert_eq!(refused_with(&desk.call("machine.phoneCode", json!({})).await), "busy", "the person at the machine is pairing");
    // The person at the machine goes first the other way round.
    rig.phones.stop();
    let (first, _) = desk.code().await;
    assert_eq!(refused_with(&other.call("machine.phoneCode", json!({})).await), "busy", "another computer is pairing");
    let (second, _) = desk.code().await;
    assert_ne!(first, second, "its own is made new");
    assert_eq!(desk.call("machine.phoneStatus", json!({ "codeId": first })).await["result"]["state"], "ended");
    rig.host.phone_code().unwrap();
    assert_eq!(desk.call("machine.phoneStatus", json!({ "codeId": second })).await["result"]["state"], "ended");

    rig.phones.stop();
    let mut made = 2;
    while desk.call("machine.phoneCode", json!({})).await["ok"] == true {
        made += 1;
        assert!(made <= 10, "no end to it");
    }
    assert_eq!(made, 10);
    assert_eq!(refused_with(&desk.call("machine.phoneCode", json!({})).await), "busy");
    rig.host.phone_code().expect("the person at the machine still can");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_computer_sees_where_each_phone_came_from_and_puts_out_only_its_own() {
    use crate::local_runtime::mobile::model::LetInBy;
    let rig = Rig::new().await;
    let desk = Desk::paired(&rig, "desk").await;
    let (code_id, offer) = desk.code().await;
    let mut phone = rig.connect(&offer.paired_device_id, &offer.device_token, "invite", [7; 32]).await;
    let asking = desk.asking(&code_id).await;
    let allowed = desk.call("machine.phoneAllow", json!({ "codeId": code_id, "requestId": asking["requestId"], "fingerprint": asking["fingerprint"] })).await;
    assert_eq!(allowed["ok"], true, "{allowed}");
    phone.authenticated().await;
    // One from before origins were kept, one let in here, one from another computer.
    let _other = Desk::paired(&rig, "other").await;
    rig.pair("older", "older-token", false, true);
    for (id, by) in [("here", LetInBy::default()), ("theirs", LetInBy { computer_id: Some("other".into()), computer: Some("Studio".into()), ..LetInBy::default() })] {
        rig.pair(id, &format!("{id}-token"), false, true);
        DeviceRegistry.approve_from(id, "0000", "key", by).unwrap();
    }
    let listed = desk.call("machine.phones", json!({})).await;
    let mut from: Vec<(String, String, Value)> = listed["result"]["phones"].as_array().unwrap().iter()
        .map(|phone| (phone["id"].as_str().unwrap().into(), phone["from"].as_str().unwrap().into(), phone["computer"].clone())).collect();
    from.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(from, vec![
        ("theirs".into(), "computer".into(), json!("Studio")),
        ("here".into(), "here".into(), Value::Null),
        ("older".into(), "unknown".into(), Value::Null),
        (code_id.clone(), "you".into(), Value::Null),
    ]);
    for id in ["theirs", "here", "older"] {
        assert_eq!(refused_with(&desk.call("machine.phoneRemove", json!({ "id": id })).await), "forbidden", "{id}");
    }
    // The computer they came from is gone: any paired computer may end its phones now.
    let listed_from = async |desk: &Desk, id: &str| {
        let listed = desk.call("machine.phones", json!({})).await;
        listed["result"]["phones"].as_array().unwrap().iter().find(|phone| phone["id"] == id).map(|phone| (phone["from"].clone(), phone["computer"].clone()))
    };
    assert!(rig.host.revoke("other").unwrap());
    assert_eq!(listed_from(&desk, "theirs").await, Some((json!("gone"), json!("Studio"))));
    assert_eq!(desk.call("machine.phoneRemove", json!({ "id": "theirs" })).await["result"]["removed"], true);
    let other = Desk::paired(&rig, "stranger").await;
    assert_eq!(refused_with(&other.call("machine.phoneRemove", json!({ "id": code_id })).await), "forbidden");
    assert_eq!(DeviceRegistry.list().unwrap().len(), 3, "nothing else went");

    // Removing the computer alone leaves its phone; the phone goes when asked for.
    assert_eq!(desk.call("machine.phoneRemove", json!({ "id": code_id })).await["result"]["removed"], true);
    while phone.read().await.is_some() {}
    assert!(DeviceRegistry.list().unwrap().iter().all(|device| device.id != code_id));
    assert!(rig.host.activity().recent().unwrap().iter().any(|entry| entry.kind == activity::Kind::PhoneRemoved));
    assert_eq!(desk.call("machine.phoneRemove", json!({ "id": code_id })).await["result"]["removed"], false, "gone already");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_computer_is_told_why_instead_of_given_a_code_no_phone_can_use() {
    let rig = Rig::new().await;
    let maker = || Some(phones::Maker { computer_id: "desk".into(), computer: "Desk".into(), connection: 1 });
    let epoch = *rig.phones.stopped().borrow();
    // No relay, and a listener on itself only.
    rig.relay.stop();
    let before = crate::listen::remembered();
    crate::listen::remember(crate::listen::Plan { choice: crate::listen::Listen::Loopback, ..before });
    let (phones, key) = (rig.phones.clone(), rig.key.clone());
    let made = tokio::task::spawn_blocking(move || phones.create_code_for(&key, Some(6768), epoch, maker())).await.unwrap();
    crate::listen::remember(before);
    let refused = made.unwrap_err();
    assert_eq!(refused.code, "no_address");
    assert!(refused.message.contains("listens to itself only"), "{}", refused.message);
    assert!(DeviceRegistry.list().unwrap().is_empty() && rig.phones.status().code.is_none(), "nothing is left behind");
}

#[test]
fn a_loopback_address_is_none_a_phone_can_use() {
    for (endpoint, usable) in [("ws://127.0.0.1:0", false), ("ws://127.0.0.1:6768", false), ("ws://[::1]:6768", false), ("ws://localhost:6768", false), ("nonsense", false), ("ws://192.168.1.20:6768", true), ("ws://100.93.49.78:6768", true), ("ws://build-mac.local:6768", true)] {
        assert_eq!(phones::beyond_this_machine(endpoint), usable, "{endpoint}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_code_made_while_its_connection_ends_does_not_stay() {
    let rig = Rig::new().await;
    let desk = Desk::paired(&rig, "desk").await;
    // The end was told already when the code comes to be: only the call itself can still see it.
    desk.rpc.disconnect(&desk.peer);
    let _ = desk.call("machine.phoneCode", json!({})).await;
    assert!(rig.phones.status().code.is_none(), "nobody is there to answer for it");
    assert!(DeviceRegistry.list().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unswept_expired_code_or_pending_approval_does_not_block_a_computer_from_making_a_code() {
    let rig = Rig::new().await;
    let (desk, other) = (Desk::paired(&rig, "desk").await, Desk::paired(&rig, "other").await);

    // Local terminal code expires before tick() runs: a paired computer can proceed without busy.
    rig.host.phone_code().unwrap();
    let expired_local_id = DeviceRegistry.list().unwrap()[0].id.clone();
    rig.phones.expire_code_for_test(false);
    let (code_id, offer) = desk.code().await;
    assert_ne!(code_id, expired_local_id);
    assert!(DeviceRegistry.list().unwrap().iter().all(|device| device.id != expired_local_id));

    // A pending approval on desk's code expires before tick() runs: another computer can proceed.
    let mut phone = rig.connect(&offer.paired_device_id, &offer.device_token, "invite", [7; 32]).await;
    desk.asking(&code_id).await;
    rig.phones.expire_code_for_test(true);
    let (other_code_id, _) = other.code().await;
    assert_ne!(other_code_id, code_id);
    let refused = phone.read().await.expect("the expired pending phone is told");
    assert_eq!(refused["type"], "pairing_refused", "{refused}");
    assert!(DeviceRegistry.list().unwrap().iter().all(|device| device.id != code_id));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn runtime_returning_approved_account_phone_carries_approval() {
    let rig = Rig::new().await;
    save_account_mirror(&AccountMirror {
        user_id: "owner".into(),
        email: "owner@example.com".into(),
        display_name: "Owner".into(),
        host_display_name: None,
        binding_generation: 5,
    })
    .unwrap();
    rig.phones.tick(now_ms());

    // First pairing was explicitly approved for this phone key.
    let phone_secret = [0x33; 32];
    let phone_key = base64::engine::general_purpose::STANDARD.encode(HostKeypair::from_secret(phone_secret).public());
    rig.pair("approved-phone", "approved-token", true, true);
    DeviceRegistry.approve("approved-phone", "0000·0000", &phone_key).unwrap();
    let original_approved_at = DeviceRegistry.list().unwrap().into_iter().find(|d| d.id == "approved-phone").unwrap().approved_at;
    assert!(original_approved_at.is_some());

    // The same phone recovers its credential through the account (unclaimed automatic entry).
    rig.pair("recovered-phone", "recovered-token", true, false);
    let mut phone = rig.connect("recovered-phone", "recovered-token", "invite", phone_secret).await;
    phone.authenticated().await;
    let recovered = DeviceRegistry.list().unwrap().into_iter().find(|d| d.id == "recovered-phone").unwrap();
    assert_eq!(recovered.approved_at, original_approved_at);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn machine_phone_remove_defers_to_open_window_even_without_phone_route() {
    use crate::local_runtime::mobile::model::LetInBy;

    let tmp_keys = tempfile::tempdir().unwrap();
    let keys = key::KeyStore::for_runtime(tmp_keys.path());
    let rig = Rig::with_keys(Some((keys, 0))).await;
    {
        let mut state = rig.host.state.lock().unwrap();
        state.enabled = true;
        state.keypair = Some(rig.key.clone());
    }
    let rpc = match &*rig.host.rpc.lock().unwrap() {
        Rpc::Ready(rpc) => rpc.clone(),
        _ => unreachable!(),
    };
    rpc.set_machine_access(Arc::new(HostAccess::new(&rig.host)));

    // Register an attached desktop window with no direct phone_route (Relay-only listening mode).
    let endpoint = crate::hooks::prepare_control().unwrap();
    let _window_socket = std::os::unix::net::UnixListener::bind(&endpoint.socket).unwrap();
    std::fs::set_permissions(&endpoint.socket, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
    let lease = rig.lifetime.hold().unwrap();
    let epoch = rig.lifetime.epoch().to_string();
    let params = json!({
        "epoch": epoch,
        "lease": lease,
        "socket": endpoint.socket,
        "token": endpoint.token,
    });
    rig.lifetime.window.register(&rig.lifetime, params).unwrap();
    assert!(rig.host.window_available());
    assert!(rig.host.phone_route().is_none());

    let desk = Desk::paired(&rig, "desk").await;
    rig.pair("mine", "mine-token", false, true);
    DeviceRegistry.approve_from("mine", "0000", "key", LetInBy { computer_id: Some("desk".into()), computer: Some("Desk".into()), ..LetInBy::default() }).unwrap();

    let answer = desk.call("machine.phoneRemove", json!({ "id": "mine" })).await;
    assert_eq!(refused_with(&answer), "window_takes_phones", "{answer}");
    let revoke_err = rig.host.execute(wire::PHONE_REVOKE, json!({ "epoch": epoch, "lease": lease, "id": "mine" })).unwrap_err();
    assert_eq!(revoke_err.code, "window_takes_phones");
    assert!(DeviceRegistry.list().unwrap().iter().any(|device| device.id == "mine"), "the phone stays for the window to revoke");
}
