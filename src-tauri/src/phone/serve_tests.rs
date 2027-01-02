//! `serve_connection` on a busy Mac (#1282): a phone whose Mac has agents at
//! work, and a request that takes a while, stays connected.
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::DuplexStream;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role};
use tokio_tungstenite::{tungstenite::Message, WebSocketStream};

use super::*;
use crate::local_runtime::mobile::model::{DeviceEntry, DeviceProvenance, DeviceScope};
use crate::relay_e2ee::{begin_e2ee_session, E2eeClientHandshake, E2eeHello, HostKeypair};

struct StandInOwner {
    build: Build,
    /// Whether the terminal's one delta was handed out.
    delta: std::sync::atomic::AtomicBool,
    permit: Arc<PermitGate>,
}

/// Holds the next connection check the test arms it for, as a slow runtime
/// holds the check an output permit makes.
#[derive(Default)]
struct PermitGate {
    armed: std::sync::atomic::AtomicBool,
    entered: tokio::sync::Notify,
    open: std::sync::Mutex<bool>,
    opened: std::sync::Condvar,
}

impl PermitGate {
    fn hold(&self) {
        if self.armed.swap(false, std::sync::atomic::Ordering::SeqCst) {
            self.entered.notify_one();
            let open = self.open.lock().unwrap();
            drop(self.opened.wait_while(open, |open| !*open).unwrap());
        }
    }

    fn release(&self) {
        *self.open.lock().unwrap() = true;
        self.opened.notify_all();
    }
}

impl Owner for StandInOwner {
    fn attachment(&self) -> Result<AttachmentIdentity> {
        Ok(AttachmentIdentity { epoch: "epoch".into(), lease: "lease".into() })
    }
    fn mobile(&self, _: &Actor, method: &str, _: serde_json::Value) -> Result<serde_json::Value> {
        if method == "check" {
            self.permit.hold();
        }
        Ok(match method {
            // A terminal subscription opens with its scrollback snapshot …
            "observe" => json!({ "subscriptionId": "terminal", "snapshot": "scrollback" }),
            // … and its first poll already has a delta for it.
            "output" if !self.delta.swap(true, std::sync::atomic::Ordering::SeqCst) => {
                json!([{ "subscriptionId": "terminal", "text": "delta" }])
            }
            "output" => json!([]),
            _ => json!({}),
        })
    }
    fn build(&self) -> &Build {
        &self.build
    }
    fn disconnect(&self) {}
}

fn device() -> DeviceEntry {
    DeviceEntry {
        id: "phone".into(),
        label: "Phone".into(),
        platform: "ios".into(),
        token: crate::relay_e2ee::token_hash("token"),
        scope: DeviceScope::Driver,
        provenance: DeviceProvenance::Explicit,
        bound_user_id: None,
        binding_generation: 0,
        public_key: String::new(),
        created_at: chrono::Utc::now().to_rfc3339(),
        last_seen_at: Some(chrono::Utc::now().to_rfc3339()),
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

struct Phone {
    socket: WebSocketStream<DuplexStream>,
    session: E2eeSession,
}

impl Phone {
    async fn request(&mut self, id: &str, method: &str) {
        self.request_with(id, method, json!({})).await;
    }

    async fn request_with(&mut self, id: &str, method: &str, params: Value) {
        let request = json!({ "id": id, "method": method, "params": params });
        let frame = self.session.seal(request.to_string().as_bytes(), PayloadKind::Text).unwrap();
        self.socket.send(Message::Text(STANDARD.encode(frame).into())).await.unwrap();
    }

    /// The next message, or `None` once the Mac closed the connection.
    async fn read(&mut self) -> Option<Value> {
        loop {
            match tokio::time::timeout(Duration::from_secs(10), self.socket.next()).await.expect("a message from the Mac")? {
                Ok(Message::Text(text)) => {
                    let plaintext = self.session.open(&STANDARD.decode(text.as_bytes()).unwrap(), PayloadKind::Text).unwrap();
                    return Some(serde_json::from_slice(&plaintext).unwrap());
                }
                Ok(Message::Ping(_) | Message::Pong(_)) => continue,
                _ => return None,
            }
        }
    }
}

/// A request the test holds unanswered: `entered` once the Mac is answering
/// it, and its answer only after `release`.
#[derive(Default)]
struct Held {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

/// A served connection, its phone end, and what the test drives it with.
struct Served {
    phone: Phone,
    /// The phone host serving this connection.
    host: Arc<PhoneHost>,
    /// The sink agents' events go through.
    sink: Arc<crate::sink::BroadcastSink>,
    server: tokio::task::JoinHandle<Result<Ended>>,
    /// The host's signals, as `PairingManager::disconnect_device` sends them.
    signals: mpsc::UnboundedSender<ConnectionSignal>,
    connection: Arc<rpc::MobileConnection>,
    held: Arc<Held>,
    /// The connection check the test may hold.
    permit: Arc<PermitGate>,
    _home: crate::store::TempHome,
}

async fn served(slow: Duration) -> Served {
    let home = crate::store::temp_home();
    registry::DeviceRegistry.add(device()).unwrap();
    let host = Arc::new(PhoneHost::new(|| 0));
    let sink = Arc::new(crate::sink::BroadcastSink::new(64));
    host.configure(sink.clone()).unwrap();
    let permit = Arc::new(PermitGate::default());
    host.set_owner(Some(Arc::new(StandInOwner { build: Build::default(), delta: Default::default(), permit: permit.clone() })));

    let keypair = HostKeypair::from_secret([3; 32]);
    let handshake = E2eeClientHandshake::with_secret([4; 32], &keypair.public_key_b64(), "direct", None).unwrap();
    let hello: E2eeHello = serde_json::from_value(serde_json::to_value(handshake.hello()).unwrap()).unwrap();
    let (ready, mut session) = begin_e2ee_session(&keypair, hello, "direct", None).unwrap();
    let phone_session = handshake.accept_ready(&serde_json::to_string(&ready).unwrap()).unwrap();

    let (mac_end, phone_end) = tokio::io::duplex(1 << 20);
    let mut socket = WebSocketStream::from_raw_socket(mac_end, Role::Server, None).await;
    let phone = WebSocketStream::from_raw_socket(phone_end, Role::Client, None).await;
    let (outbound, inbound) = mpsc::channel(OUTBOUND_QUEUE);
    let connection = Arc::new(rpc::MobileConnection::open(&host, &device(), outbound, wire::Transport::Direct, None).await.unwrap());
    let (signals_tx, signals) = mpsc::unbounded_channel();
    let held = Arc::new(Held::default());
    let server = {
        let (host, connection, signals_tx, held) = (host.clone(), connection.clone(), signals_tx.clone(), held.clone());
        tokio::spawn(async move {
            serve_connection(&mut socket, &mut session, &host, &connection, inbound, signals, |request| {
                let (signals_tx, held) = (signals_tx.clone(), held.clone());
                let (host, connection) = (host.clone(), connection.clone());
                async move {
                    if request["method"] == "terminal.subscribe" {
                        let response = rpc::off_runtime(move || {
                            let id = request["id"].as_str().unwrap_or_default().to_string();
                            Ok(match rpc::dispatch(&host, &connection, &request, &device()).expect("a phone method") {
                                Ok(result) => rpc::success_response(&id, result),
                                Err(error) => error_response(&id, &error),
                            })
                        })
                        .await
                        .unwrap();
                        // Its first poll ran meanwhile: the delta was queued before this reply.
                        tokio::time::sleep(slow).await;
                        return response;
                    }
                    let method = request["method"].as_str().unwrap_or_default().to_string();
                    if method == "session.markRead" || method.starts_with("fs.") || method.starts_with("git.") {
                        let dev = device();
                        if !allowed_method(dev.scope, &method) {
                            return static_rpc_response(&request, dev.scope);
                        }
                        return rpc::off_runtime(move || {
                            let id = request_id(&request);
                            Ok(match rpc::dispatch(&host, &connection, &request, &dev) {
                                Some(Ok(result)) => rpc::success_response(&id, result),
                                Some(Err(error)) => error_response(&id, &error),
                                None => static_rpc_response(&request, dev.scope),
                            })
                        })
                        .await
                        .unwrap();
                    }
                    if request["method"] == "slow" {
                        tokio::time::sleep(slow).await;
                    }
                    if request["params"]["held"] == true {
                        held.entered.notify_one();
                        held.release.notified().await;
                    }
                    // As `pairing.forget` does: the connection is cancelled before its reply is sent.
                    if request["method"] == "pairing.forget" && request["params"]["held"] != true {
                        signals_tx.send(ConnectionSignal::Cancel).unwrap();
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    // As revoking the phone on the Mac does (#1315).
                    if request["method"] == "revoke" {
                        signals_tx.send(ConnectionSignal::Revoke).unwrap();
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    json!({ "id": request["id"], "ok": true, "result": {} })
                }
            })
            .await
        })
    };
    Served { phone: Phone { socket: phone, session: phone_session }, host, sink, server, signals: signals_tx, connection, held, permit, _home: home }
}

fn agent_event(seq: u64) -> Value {
    json!({
        "id": format!("event-{seq}"), "sessionId": "session", "tabId": "tab", "harness": "claude",
        "seq": seq, "ts": "2026-11-19T00:00:00Z",
        "payload": { "type": "assistant_text", "text": "working" },
    })
}

/// The cause of #1282's short sessions: outbound broadcasts and invalidations
/// must keep draining while a slow request is answered, and repeated
/// invalidations from agent events must collapse instead of flooding the queue.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_stays_connected_to_a_busy_mac_through_a_slow_request() {
    let Served { mut phone, host, sink, server, _home, .. } = served(Duration::from_secs(2)).await;
    phone.request("slow", "slow").await;
    // Never more than a quarter of the queue ahead of the phone: a pause of a
    // slow machine must not overflow it, which rightly closes the connection.
    let (was_read, reads) = std::sync::mpsc::channel();
    let mobile = host.mobile.clone();
    let emitter = std::thread::spawn(move || {
        for seq in 0..1500 {
            if seq >= OUTBOUND_QUEUE as u64 / 4 && reads.recv().is_err() {
                return;
            }
            mobile.broadcast_for_test(json!({ "method": "chat.changed", "params": { "worktreeId": "session", "seq": seq } }));
            sink.emit_raw("agent_event", serde_json::value::to_raw_value(&agent_event(seq)).unwrap());
        }
    });
    let (mut broadcasts, mut changed, mut answered) = (0, 0, false);
    while broadcasts < 1500 || !answered {
        let Some(message) = phone.read().await else {
            panic!("the Mac closed the phone's connection: {:?}", server.await);
        };
        match message["method"].as_str() {
            Some("chat.changed") => {
                broadcasts += 1;
                let _ = was_read.send(());
            }
            Some("session.event") => panic!("unsubscribed agent_event must not broadcast dead session.event frames"),
            Some("sessions.changed") => changed += 1,
            _ if message["id"] == "slow" => {
                assert_eq!(message["ok"], true);
                assert!(broadcasts > OUTBOUND_QUEUE, "the queue drained while the request was answered, {broadcasts} read");
                answered = true;
            }
            _ => {}
        }
    }
    emitter.join().unwrap();
    assert!(changed >= 1, "the phone was told its sessions changed");
    assert!(changed < 1500, "repeated invalidations were collapsed, {changed} sent");
    // The connection still answers.
    phone.request("after", "status.get").await;
    while phone.read().await.expect("still connected")["id"] != "after" {}
    phone.socket.close(Some(CloseFrame { code: 4000.into(), reason: "".into() })).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended, Ended { reason: EndReason::PhoneClosed, close_code: Some(4000) });
}

/// #1282: a close frame says who ended the session. The phone app closes with
/// its own code, which the relay passes through; the relay closes with its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_frame_records_who_ended_the_session() {
    for (code, expected) in [
        (Some(4000), EndReason::PhoneClosed),
        (Some(1000), EndReason::PhoneClosed),
        (Some(4001), EndReason::ProbeTimeout),
        (Some(4002), EndReason::PhoneFailed),
        (Some(4408), EndReason::RelayClosed),
        (Some(4413), EndReason::RelayClosed),
        (Some(4101), EndReason::RelayClosed),
        (Some(1001), EndReason::Unknown),
        (None, EndReason::Unknown),
    ] {
        let Served { mut phone, server, _home: home, .. } = served(Duration::ZERO).await;
        phone.request("first", "status.get").await;
        while phone.read().await.expect("connected")["id"] != "first" {}
        phone.socket.close(code.map(|code| CloseFrame { code: code.into(), reason: "".into() })).await.unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
        assert_eq!(ended, Ended { reason: expected, close_code: code }, "close code {code:?}");
        drop(home);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn requests_are_still_answered_in_the_order_they_came() {
    let Served { mut phone, server, _home, .. } = served(Duration::from_millis(300)).await;
    phone.request("first", "slow").await;
    phone.request("second", "sessions.summaries").await;
    phone.request("third", "slow").await;
    let mut order = Vec::new();
    while order.len() < 3 {
        let message = phone.read().await.unwrap();
        if let Some(id) = message["id"].as_str() {
            order.push(id.to_string());
        }
    }
    assert_eq!(order, ["first", "second", "third"]);
    drop(phone);
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended.reason, EndReason::StreamEnded);
}

/// The exact fault a served connection ended with, if it was one of ours.
fn fault(error: &anyhow::Error) -> Option<Fault> {
    error.downcast_ref::<Fault>().copied()
}

/// A phone whose queue filled while the Mac could not send to it ends as
/// fallen behind, and the diagnostics say so (#1334). The Mac's connection
/// check is held, so the serve loop drains nothing while more than a queue's
/// worth of events arrive; once it is released the loop sees the overflow
/// before any write could reach its deadline.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_that_stops_reading_is_recorded_as_fallen_behind() {
    let Served { phone, host, server, connection, permit, _home, .. } = served(Duration::ZERO).await;
    permit.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    // One broadcast wakes the loop's output path, if its connection check has
    // not already come round; either check holds the loop.
    host.mobile.broadcast_for_test(json!({ "method": "chat.changed", "params": { "worktreeId": "session", "seq": 0 } }));
    tokio::time::timeout(Duration::from_secs(5), permit.entered.notified()).await.expect("the serve loop is held in its connection check");
    for seq in 1..=OUTBOUND_QUEUE as u64 + 1 {
        host.mobile.broadcast_for_test(json!({ "method": "chat.changed", "params": { "worktreeId": "session", "seq": seq } }));
    }
    // The queue overflowed while nothing was sent.
    let overflow = connection.check_buffer().err().as_ref().and_then(fault);
    permit.release();
    assert_eq!(overflow, Some(Fault::FellBehind));
    let error = tokio::time::timeout(Duration::from_secs(10), server).await.unwrap().unwrap().unwrap_err();
    assert_eq!(fault(&error), Some(Fault::FellBehind), "{error:#}");
    assert!(!error.chain().any(|cause| cause.is::<tokio::time::error::Elapsed>()), "{error:#}");
    // The relay diagnostics are the desktop app's; the serve runtime has none.
    #[cfg(feature = "desktop")]
    assert_eq!(crate::pairing::phone_session_category(error), "fell-behind");
    drop(phone);
}

/// A phone that stops reading while its queue still has room ends when a
/// write reaches its deadline, recorded as a timeout and not as fallen
/// behind (#1334): fewer events than the queue holds, each large enough
/// that together they fill the socket the phone never reads.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_the_phone_never_reads_is_recorded_as_a_timeout() {
    let Served { phone, host, server, connection, _home, .. } = served(Duration::ZERO).await;
    let payload = "x".repeat(64 * 1024);
    let events = 48;
    assert!(events < OUTBOUND_QUEUE, "the queue never overflows");
    for seq in 0..events as u64 {
        host.mobile.broadcast_for_test(json!({ "method": "chat.changed", "params": { "worktreeId": "session", "seq": seq, "blob": payload } }));
    }
    // The write deadline is 5 s; the phone stays connected and unread until then.
    let error = tokio::time::timeout(Duration::from_secs(15), server).await.unwrap().unwrap().unwrap_err();
    assert!(error.chain().any(|cause| cause.is::<tokio::time::error::Elapsed>()), "{error:#}");
    assert_eq!(fault(&error), None, "{error:#}");
    assert_ne!(connection.check_buffer().err().as_ref().and_then(fault), Some(Fault::FellBehind), "the queue never overflowed");
    // The relay diagnostics are the desktop app's; the serve runtime has none.
    #[cfg(feature = "desktop")]
    assert_eq!(crate::pairing::phone_session_category(error), "timeout");
    drop(phone);
}

/// The forget acknowledgement reaches the phone although answering it
/// cancelled the connection, and the request after it is not answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reply_goes_out_before_a_signal_that_came_while_it_was_answered() {
    for _ in 0..20 {
        let Served { mut phone, server, _home, .. } = served(Duration::ZERO).await;
        phone.request("forget", "pairing.forget").await;
        phone.request("after", "status.get").await;
        let reply = phone.read().await.expect("the acknowledgement");
        assert_eq!(reply["id"], "forget");
        assert!(phone.read().await.is_none(), "nothing after the cancellation");
        let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
        assert_eq!(ended.reason, EndReason::Cancelled);
    }
}

/// The close frame after the replies: its code, or `None` when the socket ended without one.
async fn close_code(phone: &mut Phone) -> Option<u16> {
    loop {
        match tokio::time::timeout(Duration::from_secs(10), phone.socket.next()).await.expect("the Mac closed the phone") {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(frame))) => return frame.map(|frame| u16::from(frame.code)),
            other => panic!("expected a close frame, got {other:?}"),
        }
    }
}

/// #1315: a revoked phone is closed as refused (4401), so it stops using that
/// pairing; any other cancellation closes it with no such code.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_revoked_phone_is_closed_as_refused_and_a_cancelled_one_is_not() {
    for (id, method, expected) in [("revoke", "revoke", Some(crate::phone::CREDENTIAL_REFUSED)), ("forget", "pairing.forget", None)] {
        let Served { mut phone, server, _home, .. } = served(Duration::ZERO).await;
        phone.request(id, method).await;
        assert_eq!(phone.read().await.expect("the reply")["id"], id);
        let code = close_code(&mut phone).await;
        assert_eq!(code.filter(|code| *code == crate::phone::CREDENTIAL_REFUSED), expected, "{method}: closed with {code:?}");
        let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
        assert_eq!(ended.reason, EndReason::Cancelled);
    }
}

/// What a Mac with agents at work sends a phone after the Mac disconnects
/// it: agent events raising `sessions.changed`, outbound broadcasts, and an
/// invalidation raised directly.
fn emit_after_disconnect(served: &Served) {
    for seq in 0..50 {
        served.sink.emit_raw("agent_event", serde_json::value::to_raw_value(&agent_event(seq)).unwrap());
        served.host.mobile.broadcast_for_test(json!({ "method": "chat.changed", "params": { "worktreeId": "session", "seq": seq } }));
    }
    served.connection.invalidations().raise(Invalidation::Settings);
}

/// Disconnected on the Mac while a request is still answered (#1332): the
/// phone is told at once, before the request completes, and none of the
/// broadcasts or invalidations raised after the Mac disconnected it
/// reach the phone. The request in flight is dropped with the connection;
/// a reply already answered is withheld by the test after this one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disconnect_on_the_mac_fences_output_while_a_request_is_answered() {
    for _ in 0..20 {
        let mut served = served(Duration::ZERO).await;
        served.phone.request_with("held", "session.tail", json!({ "held": true })).await;
        served.phone.request("after", "sessions.summaries").await;
        tokio::time::timeout(Duration::from_secs(5), served.held.entered.notified()).await.expect("the request is being answered");
        served.signals.send(ConnectionSignal::Disconnect).unwrap();
        emit_after_disconnect(&served);

        // The request is still held: the disconnect did not wait for it.
        assert_eq!(served.phone.read().await.expect("the disconnect notice"), disconnected_notification());
        assert_eq!(served.phone.read().await, None, "nothing after the disconnect notice");
        let ended = tokio::time::timeout(Duration::from_secs(5), &mut served.server).await.unwrap().unwrap().unwrap();
        assert_eq!(ended.reason, EndReason::DisconnectedOnMac);
        served.held.release.notify_one();
    }
}

/// A reply already answered but waiting for its output permit when the Mac
/// disconnects the phone is withheld (#1332): the permit's check is held
/// until after the disconnect, and the phone reads only the disconnect notice.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disconnect_while_a_reply_waits_for_its_permit_withholds_the_reply() {
    for _ in 0..20 {
        let mut served = served(Duration::ZERO).await;
        served.phone.request_with("held", "session.tail", json!({ "held": true })).await;
        tokio::time::timeout(Duration::from_secs(5), served.held.entered.notified()).await.expect("the request is being answered");
        // The next check is the reply's permit, unless the grant check's
        // tick takes it first; either way the Mac waits on the runtime there.
        served.permit.armed.store(true, std::sync::atomic::Ordering::SeqCst);
        served.held.release.notify_one();
        tokio::time::timeout(Duration::from_secs(5), served.permit.entered.notified()).await.expect("a check is held");
        served.signals.send(ConnectionSignal::Disconnect).unwrap();
        emit_after_disconnect(&served);
        served.permit.release();

        assert_eq!(served.phone.read().await.expect("the disconnect notice"), disconnected_notification());
        assert_eq!(served.phone.read().await, None, "no reply after the disconnect notice");
        let ended = tokio::time::timeout(Duration::from_secs(5), &mut served.server).await.unwrap().unwrap().unwrap();
        assert_eq!(ended.reason, EndReason::DisconnectedOnMac);
    }
}

/// A `pairing.forget` already being answered when the Mac disconnects the
/// phone still has its acknowledgement delivered; nothing else raised after
/// the disconnect follows it, and the request after it is not answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forget_in_flight_is_acknowledged_but_nothing_else_after_a_disconnect() {
    for _ in 0..20 {
        let mut served = served(Duration::ZERO).await;
        served.phone.request_with("forget", "pairing.forget", json!({ "held": true })).await;
        served.phone.request("after", "status.get").await;
        tokio::time::timeout(Duration::from_secs(5), served.held.entered.notified()).await.expect("the forget is being answered");
        served.signals.send(ConnectionSignal::Disconnect).unwrap();
        emit_after_disconnect(&served);
        // Time for anything unfenced to reach the phone before the forget completes.
        tokio::time::sleep(Duration::from_millis(100)).await;
        served.held.release.notify_one();

        let reply = served.phone.read().await.expect("the acknowledgement");
        assert_eq!(reply["id"], "forget");
        assert_eq!(reply["ok"], true);
        assert_eq!(served.phone.read().await.expect("the disconnect notice"), disconnected_notification());
        assert_eq!(served.phone.read().await, None, "nothing after the disconnect notice");
        let ended = tokio::time::timeout(Duration::from_secs(5), &mut served.server).await.unwrap().unwrap().unwrap();
        assert_eq!(ended.reason, EndReason::DisconnectedOnMac);
    }
}

/// #1333: a terminal subscription's first poll can find a delta before its
/// reply, with the scrollback snapshot, is sent. The phone resets its screen
/// to the snapshot, so a delta ahead of it would be lost.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_subscription_reply_comes_before_its_first_stream_item() {
    let Served { mut phone, server, _home, .. } = served(Duration::from_millis(600)).await;
    let params = json!({ "worktreeId": "session", "tabId": "tab", "attachMode": "observe", "client": {}, "capabilities": {} });
    phone.request_with("subscribe", "terminal.subscribe", params).await;
    let mut order = Vec::new();
    while order.len() < 2 {
        let message = phone.read().await.expect("still connected");
        if message["id"] == "subscribe" {
            assert_eq!(message["ok"], true, "{message}");
            order.push(match message["result"]["type"].as_str() { Some(kind) => kind.to_string(), None => "reply".into() });
        }
    }
    assert_eq!(order, ["reply", "data"]);
    // Live traffic was not held behind it: the connection still answers.
    phone.request("after", "status.get").await;
    while phone.read().await.expect("still connected")["id"] != "after" {}
    drop(phone);
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended.reason, EndReason::StreamEnded);
}

#[test]
fn invalidations_collapse_and_come_in_a_fixed_order() {
    let invalidations = Invalidations::default();
    for _ in 0..100 {
        invalidations.raise(Invalidation::Sessions);
    }
    invalidations.raise(Invalidation::Capabilities);
    assert_eq!(
        invalidations.take(),
        [json!({ "method": "sync.capabilitiesChanged" }), json!({ "method": "sessions.changed" })]
    );
    assert!(invalidations.take().is_empty());
}

/// PRO-609: a paired phone opening the Changes / Files modal over an E2EE
/// WebSocket connection receives real git diffs and directory listings, and
/// path escapes are rejected with `path_forbidden`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn paired_phone_can_browse_files_and_changes_over_e2ee_connection() {
    let Served { mut phone, server, _home, .. } = served(Duration::ZERO).await;
    let workspace = tempfile::tempdir().unwrap();
    let repo_dir = workspace.path().join("checkout");
    std::fs::create_dir_all(&repo_dir).unwrap();
    let run = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .current_dir(&repo_dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "tester@example.com")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "tester@example.com")
            .output()
            .unwrap();
        assert!(output.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&output.stderr));
    };
    run(&["init", "-b", "main"]);
    std::fs::write(repo_dir.join("app.ts"), "export const v = 1;\n").unwrap();
    run(&["add", "-A"]);
    run(&["commit", "-m", "init"]);
    std::fs::write(repo_dir.join("app.ts"), "export const v = 2;\n").unwrap();
    std::fs::write(workspace.path().join("outside.txt"), "nope").unwrap();

    let entry: crate::store::index::SessionEntry = serde_json::from_value(json!({
        "id": "s-mobile",
        "projectPath": repo_dir.to_string_lossy(),
        "cwd": repo_dir.to_string_lossy(),
        "worktreeName": "auto-rust-cleanup",
        "branch": "main",
        "title": "Mobile changes",
        "created": "2026-01-01T00:00:00Z",
        "modified": "2026-01-01T00:00:00Z",
        "tabs": [{ "id": "t-mobile", "harness": "claude", "created": "2026-01-01T00:00:00Z" }],
    }))
    .unwrap();
    crate::store::index::save(&[entry]).unwrap();

    // Exact sequence issued by SessionScreen + SessionChangesModal (no sessionId in fs.*/git.*).
    phone.request_with("1", "session.markRead", json!({ "sessionId": "s-mobile", "tabId": "t-mobile" })).await;
    assert_eq!(phone.read().await.unwrap()["ok"], true);

    phone.request_with("2", "git.repositories", json!({ "preferredRepo": "auto-rust-cleanup" })).await;
    let repos = phone.read().await.unwrap();
    assert_eq!(repos["ok"], true, "{repos}");
    assert_eq!(repos["result"]["repositories"][0]["repo"], ".");

    phone.request_with("3", "git.workingChanges", json!({ "repo": "." })).await;
    let working = phone.read().await.unwrap();
    assert_eq!(working["ok"], true, "{working}");
    assert_eq!(working["result"]["files"][0]["path"], "app.ts");
    let head = working["result"]["head"].as_str().unwrap().to_string();

    phone.request_with("4", "git.fileContents", json!({ "repo": ".", "path": "app.ts", "base": head })).await;
    let diff = phone.read().await.unwrap();
    assert_eq!(diff["ok"], true, "{diff}");
    assert_eq!(diff["result"]["before"], "export const v = 1;\n");
    assert_eq!(diff["result"]["after"], "export const v = 2;\n");

    phone.request_with("5", "fs.list", json!({ "path": "" })).await;
    let listing = phone.read().await.unwrap();
    assert_eq!(listing["ok"], true, "{listing}");
    assert!(listing["result"]["entries"].as_array().unwrap().iter().any(|e| e["name"] == "app.ts"));

    phone.request_with("6", "fs.read", json!({ "path": "app.ts" })).await;
    let file = phone.read().await.unwrap();
    assert_eq!(file["ok"], true, "{file}");
    assert_eq!(file["result"]["text"], "export const v = 2;\n");

    phone.request_with("7", "fs.read", json!({ "path": "../outside.txt" })).await;
    let escape = phone.read().await.unwrap();
    assert_eq!(escape["ok"], false, "{escape}");
    assert_eq!(escape["error"]["code"], "path_forbidden");

    // Phase 2 (PRO-634): Driver may call `git.push`, but force push on default/protected
    // branch `main` is strictly forbidden over E2EE.
    phone.request_with("8", "git.push", json!({ "repo": ".", "force": true })).await;
    let pushed = phone.read().await.unwrap();
    assert_eq!(pushed["ok"], false, "{pushed}");
    assert_eq!(pushed["error"]["code"], "forbidden");

    drop(phone);
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended.reason, EndReason::StreamEnded);
}

fn question_event(seq: u64, request_id: &str) -> Value {
    json!({
        "id": format!("event-{seq}"),
        "sessionId": "session",
        "tabId": "tab",
        "harness": "claude",
        "seq": seq,
        "ts": "2026-11-19T00:00:00Z",
        "payload": {
            "type": "questions_asked",
            "requestId": request_id,
            "toolUseId": "tool-1",
            "questions": [{
                "question": "Continue with deployment?",
                "options": [{ "label": "Yes" }, { "label": "No" }]
            }]
        }
    })
}

/// High-rate agent delta bursts must not flood `OUTBOUND_QUEUE` with dead
/// `session.event` frames or disconnect a paired phone with `Fault::FellBehind`,
/// while real coalesced invalidations (`sessions.changed`) and actionable
/// notifications (`notifications.event`) still deliver cleanly.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn high_rate_agent_delta_burst_does_not_overflow_outbound_queue_or_drop_notifications() {
    let Served { mut phone, sink, server, connection, permit, _home, .. } = served(Duration::ZERO).await;
    // Hold the serve loop's next output permit so nothing drains while the burst lands:
    // if unsubscribed `session.event` frames were queued, 600 deltas would immediately
    // overflow `OUTBOUND_QUEUE = 128` and trip `Fault::FellBehind`.
    permit.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    sink.emit_raw("agent_event", serde_json::value::to_raw_value(&agent_event(0)).unwrap());
    tokio::time::timeout(Duration::from_secs(5), permit.entered.notified())
        .await
        .expect("serve loop paused in output permit");

    for seq in 1..=600u64 {
        sink.emit_raw("agent_event", serde_json::value::to_raw_value(&agent_event(seq)).unwrap());
    }
    sink.emit_raw("agent_event", serde_json::value::to_raw_value(&question_event(601, "req-ask-1")).unwrap());

    let buffer_state = connection.check_buffer();
    permit.release();
    assert!(
        buffer_state.is_ok(),
        "600 unsubscribed agent deltas overflowed OUTBOUND_QUEUE: {buffer_state:?}"
    );

    // Verify zero `session.event` frames arrive, while `sessions.changed` and
    // `notifications.event` deliver and the connection still answers RPCs.
    phone.request("after", "status.get").await;
    let mut dead_session_events = 0usize;
    let mut dead_bytes = 0usize;
    let mut sessions_changed = 0usize;
    let mut notifications = 0usize;
    loop {
        let Some(message) = phone.read().await else {
            panic!("the Mac closed the phone's connection: {:?}", server.await);
        };
        match message["method"].as_str() {
            Some("session.event") => {
                dead_session_events += 1;
                dead_bytes += message.to_string().len();
            }
            Some("sessions.changed") => sessions_changed += 1,
            Some("notifications.event") => {
                assert_eq!(message["params"]["kind"], "question");
                assert_eq!(message["params"]["body"], "Continue with deployment?");
                notifications += 1;
            }
            _ if message["id"] == "after" => {
                assert_eq!(message["ok"], true);
                break;
            }
            _ => {}
        }
    }
    assert_eq!(dead_session_events, 0, "sent {dead_session_events} dead session.event frames ({dead_bytes} bytes)");
    assert!(sessions_changed >= 1, "expected coalesced sessions.changed invalidation");
    assert!(sessions_changed < 20, "expected coalesced sessions.changed, got {sessions_changed}");
    assert_eq!(notifications, 1, "expected real question notification to deliver cleanly");

    phone.socket.close(Some(CloseFrame { code: 4000.into(), reason: "".into() })).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended, Ended { reason: EndReason::PhoneClosed, close_code: Some(4000) });
}

/// While a slow blocking RPC is running in `answering`, lightweight read-only
/// liveness/identity probes (`pairing.getEndpoints`, `status.get`, `host.describe`)
/// bypass the serial queue and respond immediately instead of starving past
/// the mobile client's 1,500 ms `probeTimeout`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn liveness_probes_bypass_slow_answering_rpc_without_blocking() {
    let Served { mut phone, server, held, _home, .. } = served(Duration::ZERO).await;
    phone.request_with("slow-rpc", "sessions.summaries", json!({ "held": true })).await;
    tokio::time::timeout(Duration::from_secs(5), held.entered.notified())
        .await
        .expect("slow RPC entered answering");

    let started = std::time::Instant::now();
    phone.request("probe-endpoints", "pairing.getEndpoints").await;
    phone.request("probe-status", "status.get").await;
    phone.request("probe-describe", "host.describe").await;

    let mut seen = std::collections::HashSet::new();
    while seen.len() < 3 {
        let reply = tokio::time::timeout(Duration::from_millis(500), phone.read())
            .await
            .expect("liveness probe blocked behind slow RPC in answering")
            .expect("connection stayed open");
        let id = reply["id"].as_str().expect("probe reply id");
        assert_eq!(reply["ok"], true, "{reply}");
        assert_ne!(id, "slow-rpc", "slow RPC must still be held");
        seen.insert(id.to_string());
    }
    let elapsed = started.elapsed();
    assert_eq!(seen.len(), 3);
    assert!(
        elapsed < Duration::from_millis(200),
        "expected fast-lane probes to finish well under 200ms while slow RPC is blocked, took {elapsed:?}"
    );

    held.release.notify_one();
    let slow_reply = phone.read().await.expect("slow RPC reply");
    assert_eq!(slow_reply["id"], "slow-rpc");
    assert_eq!(slow_reply["ok"], true);

    phone.socket.close(Some(CloseFrame { code: 4000.into(), reason: "".into() })).await.unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended, Ended { reason: EndReason::PhoneClosed, close_code: Some(4000) });
}

/// Fast-lane probes never disturb an in-flight subscription's `opening` stream
/// ordering fence (#1333), stay bounded under a burst exceeding `FAST_LANE_LIMIT`,
/// and queue behind `pairing.forget` once self-unpairing is in flight.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fast_lane_probes_preserve_stream_ordering_and_respect_cap_and_forget_fence() {
    // 1. Concurrent probe during `terminal.subscribe` must not disturb reply-before-data ordering (#1333).
    let Served { mut phone, server, _home, .. } = served(Duration::from_millis(400)).await;
    let params = json!({ "worktreeId": "session", "tabId": "tab", "attachMode": "observe", "client": {}, "capabilities": {} });
    phone.request_with("subscribe", "terminal.subscribe", params).await;
    phone.request("probe-during-sub", "pairing.getEndpoints").await;

    let mut sub_order = Vec::new();
    let mut probe_answered_before_sub = false;
    while sub_order.len() < 2 {
        let message = phone.read().await.expect("still connected");
        if message["id"] == "probe-during-sub" {
            assert_eq!(message["ok"], true);
            probe_answered_before_sub = sub_order.is_empty();
        } else if message["id"] == "subscribe" {
            assert_eq!(message["ok"], true, "{message}");
            sub_order.push(match message["result"]["type"].as_str() {
                Some(kind) => kind.to_string(),
                None => "reply".into(),
            });
        }
    }
    assert!(probe_answered_before_sub, "probe should answer while terminal.subscribe is still running");
    assert_eq!(sub_order, ["reply", "data"], "probe must not disturb terminal.subscribe opening fence");

    // 2. A burst exceeding FAST_LANE_LIMIT drains cleanly without dropping or rejecting.
    let burst = FAST_LANE_LIMIT + 6;
    for idx in 0..burst {
        phone.request(&format!("burst-{idx}"), "pairing.getEndpoints").await;
    }
    let mut burst_seen = 0usize;
    while burst_seen < burst {
        let message = phone.read().await.expect("still connected");
        if message["id"].as_str().is_some_and(|id| id.starts_with("burst-")) {
            assert_eq!(message["ok"], true);
            burst_seen += 1;
        }
    }

    // 3. Once `pairing.forget` is sent, a subsequent probe queues behind it and does not jump ahead.
    phone.request("forget", "pairing.forget").await;
    phone.request("after-forget", "pairing.getEndpoints").await;
    let reply = phone.read().await.expect("forget acknowledgement");
    assert_eq!(reply["id"], "forget");
    assert_eq!(reply["ok"], true);
    assert!(phone.read().await.is_none(), "no probe reply after pairing.forget cancellation");
    let ended = tokio::time::timeout(Duration::from_secs(5), server).await.unwrap().unwrap().unwrap();
    assert_eq!(ended.reason, EndReason::Cancelled);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "a measurement, not a check"]
async fn phone_rpc_probe_and_burst_bench() {
    // Normal: 15 deltas/sec over 1 s on an idle host.
    {
        let Served { mut phone, sink, server, connection, _home, .. } = served(Duration::ZERO).await;
        for seq in 0..15u64 {
            sink.emit_raw("agent_event", serde_json::value::to_raw_value(&agent_event(seq)).unwrap());
            tokio::time::sleep(Duration::from_millis(66)).await;
        }
        let started = std::time::Instant::now();
        phone.request("normal-probe", "pairing.getEndpoints").await;
        let (mut dead_events, mut dead_bytes, mut wire_bytes) = (0usize, 0usize, 0usize);
        loop {
            let msg = phone.read().await.expect("normal connection stayed open");
            let len = msg.to_string().len();
            wire_bytes += len;
            if msg["method"] == "session.event" {
                dead_events += 1;
                dead_bytes += len;
            }
            if msg["id"] == "normal-probe" {
                break;
            }
        }
        let probe_ms = started.elapsed().as_secs_f64() * 1000.0;
        let overflowed = connection.check_buffer().is_err();
        eprintln!(
            "[bench:NORMAL] 15 deltas/s idle host: probe={probe_ms:.2}ms overflowed={overflowed} dead_session_events={dead_events} dead_bytes={dead_bytes} total_plaintext_bytes={wire_bytes}"
        );
        phone.socket.close(Some(CloseFrame { code: 4000.into(), reason: "".into() })).await.unwrap();
        let _ = server.await;
    }

    // Bad: 500 deltas/sec burst + slow 3,000 ms RPC blocking `answering` + 1,500 ms `probeTimeout`.
    {
        let Served { mut phone, sink, server, connection, _home, .. } = served(Duration::from_secs(3)).await;
        phone.request("slow-3s", "slow").await;
        tokio::time::sleep(Duration::from_millis(20)).await;

        let emitter = std::thread::spawn(move || {
            for seq in 0..500u64 {
                sink.emit_raw("agent_event", serde_json::value::to_raw_value(&agent_event(seq)).unwrap());
                std::thread::sleep(Duration::from_millis(2));
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;

        let started = std::time::Instant::now();
        phone.request("bad-probe", "pairing.getEndpoints").await;
        let (mut dead_events, mut dead_bytes, mut wire_bytes, mut probe_ms) = (0usize, 0usize, 0usize, None);
        let mut slow_done = false;
        while probe_ms.is_none() || !slow_done {
            let msg = tokio::time::timeout(Duration::from_secs(5), phone.read())
                .await
                .expect("message within 5s")
                .expect("bad connection stayed open");
            let len = msg.to_string().len();
            wire_bytes += len;
            if msg["method"] == "session.event" {
                dead_events += 1;
                dead_bytes += len;
            }
            if msg["id"] == "bad-probe" {
                probe_ms = Some(started.elapsed().as_secs_f64() * 1000.0);
            }
            if msg["id"] == "slow-3s" {
                slow_done = true;
            }
        }
        emitter.join().unwrap();
        let probe_ms = probe_ms.unwrap();
        let overflowed = connection.check_buffer().is_err();
        let probe_timed_out = probe_ms > 1500.0;
        eprintln!(
            "[bench:BAD] 500 deltas/s + 3s slow RPC: probe={probe_ms:.2}ms probe_timeout_1500ms={probe_timed_out} overflowed={overflowed} dead_session_events={dead_events} dead_bytes={dead_bytes} total_plaintext_bytes={wire_bytes}"
        );
        phone.socket.close(Some(CloseFrame { code: 4000.into(), reason: "".into() })).await.unwrap();
        let _ = server.await;
    }
}
