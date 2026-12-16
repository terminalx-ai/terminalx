use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::*;

const ORG: &str = "org_1";
const WS: &str = "ws_1";
const USER: &str = "user_1";
const KEY_ID: &str = "key-aaaaaaaaaaaaaaaaaaaaaa";

/// The signed-in `(user, active organization)`, and the other member
/// Organizations reachable by membership (CS-18; empty on an older server).
struct Fixed(Mutex<Option<(String, String)>>, Mutex<Vec<String>>);

impl AccountSource for Fixed {
    fn context_in(&self, organization_id: &str) -> Result<Ctx, String> {
        let (user_id, active) = self.0.lock().unwrap().clone().ok_or("account_signed_out")?;
        if active != organization_id && !self.1.lock().unwrap().iter().any(|org| org == organization_id) {
            return Err("cloud_remote_organization_mismatch".into());
        }
        Ok(Ctx { user_id, organization_id: organization_id.into(), access_token: Zeroizing::new("token".into()) })
    }

    /// The page's account key is the user id here.
    fn account_key(&self) -> Option<String> {
        self.0.lock().unwrap().as_ref().map(|(user_id, _)| user_id.clone())
    }
}

fn kept(orgs: &[&str]) -> Option<KeptIdentity> {
    Some((USER.into(), orgs.iter().map(|org| org.to_string()).collect()))
}

type Handler = dyn Fn(&str, &str, Value) -> Option<(u16, Value)> + Send + Sync;

/// One request per connection. A handler answering `None` closes the
/// connection without a response, as a network drop after the request would.
fn serve(handler: Arc<Handler>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut parts = line.split_whitespace();
            let (method, target) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
            let mut length = 0;
            loop {
                let mut header = String::new();
                reader.read_line(&mut header).unwrap();
                if header.trim().is_empty() {
                    break;
                }
                if let Some((name, value)) = header.split_once(':') {
                    if name.eq_ignore_ascii_case("content-length") {
                        length = value.trim().parse().unwrap();
                    }
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let body = serde_json::from_slice(&body).unwrap_or(Value::Null);
            if let Some((status, reply)) = handler(&method, &target, body) {
                let bytes = reply.to_string();
                let _ = write!(stream, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{bytes}", bytes.len());
            }
        }
    });
    base
}

struct Fixture {
    client: CloudAgentClient,
    keys: Arc<MemoryKeys>,
    account: Arc<Fixed>,
    _dir: tempfile::TempDir,
}

fn fixture(base: &str) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let keys = Arc::new(MemoryKeys::default());
    let account = Arc::new(Fixed(Mutex::new(Some((USER.into(), ORG.into()))), Mutex::new(Vec::new())));
    let client = CloudAgentClient::with(account.clone(), keys.clone(), Url::parse(base).unwrap(), dir.path().join("cloud-agent"));
    Fixture { client, keys, account, _dir: dir }
}

fn key() -> [u8; 32] {
    [7u8; 32]
}

fn give_key(fixture: &Fixture) {
    fixture
        .client
        .store_keys(USER, ORG, WS, &json!({ "currentKeyId": KEY_ID, "keys": [{ "keyId": KEY_ID, "key": crypto::b64(&key()), "createdAt": 1 }] }))
        .unwrap();
}

fn commands_path() -> String {
    format!("/v1/desktop/orgs/{ORG}/cloud-workspaces/{WS}/agent-commands")
}

fn command_json(envelope: &Value, state: &str) -> Value {
    json!({ "clientCommandId": envelope["clientCommandId"], "tabId": envelope["tabId"], "kind": envelope["kind"], "sequence": 1, "state": state })
}

fn workspace_keys_live_under_the_app_service_or_a_debug_builds_own() {
    // Release builds, and debug builds given no service of their own.
    assert_eq!(key_service_name("com.terminalx.next.dev", None), "com.terminalx.next.dev.cloud-agent-keys");
    // Two development instances on one Mac: each keeps its keys apart.
    let alice = key_service_name("com.terminalx.next.dev", Some("dev.terminalx.alice"));
    let bob = key_service_name("com.terminalx.next.dev", Some("dev.terminalx.bob"));
    assert_eq!(alice, "dev.terminalx.alice.cloud-agent-keys");
    assert_eq!(bob, "dev.terminalx.bob.cloud-agent-keys");
    assert_ne!(alice, bob);
    // Never the account session's own service.
    assert_ne!(alice, "dev.terminalx.alice");
}

/// A key store that takes keys and then cannot be read (a locked Keychain, or one that refuses this build).
#[derive(Default)]
struct UnreadableKeys(MemoryKeys);

impl KeyStore for UnreadableKeys {
    fn put(&self, organization_id: &str, workspace_id: &str, key_id: &str, key: &[u8; crypto::KEY_LEN]) -> Result<()> {
        self.0.put(organization_id, workspace_id, key_id, key)
    }
    fn get(&self, _: &str, _: &str, _: &str) -> Result<Option<[u8; crypto::KEY_LEN]>> {
        Err(anyhow!("the keychain is locked"))
    }
    fn delete(&self, organization_id: &str, workspace_id: &str, key_id: &str) -> Result<()> {
        self.0.delete(organization_id, workspace_id, key_id)
    }
}

fn an_unreadable_key_store_is_reported_as_unavailable_not_as_a_missing_key() {
    let dir = tempfile::tempdir().unwrap();
    let account = Arc::new(Fixed(Mutex::new(Some((USER.into(), ORG.into()))), Mutex::new(Vec::new())));
    let base = serve(Arc::new(|_, _, _| Some((500, json!({})))));
    let client = CloudAgentClient::with(account, Arc::new(UnreadableKeys::default()), Url::parse(&base).unwrap(), dir.path().join("cloud-agent"));
    client
        .store_keys(USER, ORG, WS, &json!({ "currentKeyId": KEY_ID, "keys": [{ "keyId": KEY_ID, "key": crypto::b64(&key()), "createdAt": 1 }] }))
        .unwrap();
    // The workspace has a key; it just cannot be read. Connecting again would not fix that.
    assert_eq!(client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hi" }), true).unwrap_err(), "cloud_agent_key_store_unavailable");
    assert_eq!(client.has_key(ORG, WS).unwrap_err(), "cloud_agent_key_store_unavailable");
}

/// PRO-22: the outbox keeps how many images a message names, for its row and
/// for "Send again"; never the images or their ids.
fn an_outbox_entry_says_how_many_images_its_message_names() {
    // Every answer is lost: entries stay unsent, which is all this needs.
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "run the tests" }), true).unwrap();
    assert_eq!(entry.images, 0);
    assert!(serde_json::to_value(&entry).unwrap().get("images").is_none(), "a message without images says nothing about them");
    // A message that names images says how many, for the list and for "Send again"; never which.
    let with_images = json!({ "text": "", "images": [{ "id": "att-0001", "mediaType": "image/png" }, { "id": "att-0002", "mediaType": "image/png" }] });
    let pictured = fixture.client.enqueue(ORG, WS, "tab-1", "send", with_images, true).unwrap();
    assert_eq!(serde_json::to_value(&pictured).unwrap()["images"], 2);
    assert!(!serde_json::to_string(&pictured).unwrap().contains("att-0001"));
    assert_eq!(fixture.client.outbox(ORG, WS, None).unwrap().iter().map(|entry| entry.images).collect::<Vec<_>>(), vec![0, 2], "the count survives a reload");
    // Images alone are a message (the line above sent one); nothing at all is not, and a steer is always text.
    for (kind, payload) in [("send", json!({ "text": "" })), ("send", json!({ "text": " ", "images": [] })), ("steer", json!({ "text": "", "images": [{ "id": "att-0003" }] }))] {
        assert_eq!(fixture.client.enqueue(ORG, WS, "tab-1", kind, payload, true).unwrap_err(), "cloud_agent_request_invalid");
    }
}

/// #1329: files other than images are counted as images are, and files
/// alone are a message.
fn an_outbox_entry_says_how_many_files_its_message_names() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    give_key(&fixture);
    let plain = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hi" }), true).unwrap();
    assert!(serde_json::to_value(&plain).unwrap().get("files").is_none());
    let with_files = json!({ "text": "", "files": [{ "id": "att-0001", "name": "plan.md" }] });
    let filed = fixture.client.enqueue(ORG, WS, "tab-1", "send", with_files, true).unwrap();
    assert_eq!((filed.files, filed.images), (1, 0));
    assert!(!serde_json::to_string(&filed).unwrap().contains("plan.md"), "a count, never the names");
    assert_eq!(fixture.client.outbox(ORG, WS, None).unwrap().iter().map(|entry| entry.files).collect::<Vec<_>>(), vec![0, 1], "the count survives a reload");
    assert_eq!(fixture.client.enqueue(ORG, WS, "tab-1", "steer", json!({ "text": "", "files": [{ "id": "att-0002" }] }), true).unwrap_err(), "cloud_agent_request_invalid");
}

fn a_command_needs_a_workspace_key_first() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| Some((500, json!({}))))));
    let error = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hi" }), true).unwrap_err();
    assert_eq!(error, "cloud_agent_key_missing");
    assert!(!fixture.client.has_key(ORG, WS).unwrap());
    give_key(&fixture);
    assert!(fixture.client.has_key(ORG, WS).unwrap());
}

fn another_organization_is_refused() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    assert_eq!(fixture.client.outbox("org_2", WS, None).unwrap_err(), "cloud_remote_organization_mismatch");
    *fixture.account.0.lock().unwrap() = None;
    assert_eq!(fixture.client.outbox(ORG, WS, None).unwrap_err(), "account_signed_out");
}

fn a_lost_response_is_resent_with_the_same_bytes_and_never_re_encrypted() {
    let received: Arc<Mutex<Vec<Value>>> = Arc::default();
    let calls = Arc::new(AtomicUsize::new(0));
    let (log, count) = (received.clone(), calls.clone());
    let base = serve(Arc::new(move |method, path, body| {
        if path.ends_with("/status") {
            let stored: Vec<Value> = log.lock().unwrap().iter().take(1).map(|envelope| command_json(envelope, "queued")).collect();
            return Some((200, json!({ "commands": stored })));
        }
        assert_eq!((method, path), ("POST", commands_path().as_str()));
        let first = count.fetch_add(1, Ordering::SeqCst) == 0;
        let existing = !log.lock().unwrap().is_empty();
        log.lock().unwrap().push(body.clone());
        // The first request is stored, but its answer is lost.
        (!first).then(|| (if existing { 200 } else { 202 }, json!({ "command": command_json(&body, "queued"), "existing": existing, "wake": "queued" })))
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "run the tests", "model": "opus" }), true).unwrap();
    assert_eq!(entry.state, "unsent");
    assert_eq!(entry.error.as_deref(), Some("cloud_agent_command_pending_retry"));
    assert_eq!(entry.text.as_deref(), Some("run the tests"));

    let synced = fixture.client.outbox_sync(ORG, WS).unwrap();
    assert_eq!(synced.len(), 1);
    assert_eq!(synced[0].state, "queued");
    assert_eq!(synced[0].wake.as_deref(), Some("queued"));
    let received = received.lock().unwrap();
    assert_eq!(received.len(), 2);
    assert_eq!(received[0], received[1], "the resend is the same envelope, same iv and ciphertext");
    let envelope = &received[0];
    assert_eq!(envelope["clientCommandId"], json!(entry.client_command_id));
    assert!(uuid::Uuid::parse_str(&entry.client_command_id).is_ok());
    assert_eq!(entry.client_command_id, entry.client_command_id.to_lowercase());
    let aad = crypto::command_aad(ORG, WS, "tab-1", &entry.client_command_id, "send", KEY_ID);
    let plaintext = crypto::open(&key(), envelope["iv"].as_str().unwrap(), envelope["ciphertext"].as_str().unwrap(), &aad).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&plaintext).unwrap(), json!({ "v": 1, "text": "run the tests", "model": "opus" }));
    // Nothing secret in the stored view.
    let view = serde_json::to_value(&synced[0]).unwrap();
    assert!(view.get("ciphertext").is_none() && view.get("iv").is_none());
}

fn an_unsent_command_survives_a_restart_of_the_client() {
    let base = serve(Arc::new(|_, _, _| None));
    let fixture = fixture(&base);
    give_key(&fixture);
    fixture.client.enqueue(ORG, WS, "tab-1", "stop", json!({}), true).unwrap();
    let reopened = CloudAgentClient::with(fixture.account.clone(), fixture.keys.clone(), Url::parse(&base).unwrap(), fixture._dir.path().join("cloud-agent"));
    let outbox = reopened.outbox(ORG, WS, Some("tab-1")).unwrap();
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].state, "unsent");
}

fn a_conflict_or_refusal_settles_the_command_as_rejected() {
    let base = serve(Arc::new(|_, _, _| Some((409, json!({ "error": "cloud_workspace_agent_command_conflict" })))));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "steer", json!({ "text": "focus on the parser" }), true).unwrap();
    assert_eq!(entry.state, "rejected");
    assert_eq!(entry.category.as_deref(), Some("cloud_workspace_agent_command_conflict"));
    // A settled command is not resent.
    let synced = fixture.client.outbox_sync(ORG, WS).unwrap();
    assert_eq!(synced[0].state, "rejected");
}

fn a_rate_limit_keeps_the_command_for_a_resend_but_a_full_mailbox_is_final() {
    let full = Arc::new(Mutex::new(false));
    let seen = full.clone();
    let base = serve(Arc::new(move |_, _, _| {
        let error = if *seen.lock().unwrap() { "cloud_workspace_agent_mailbox_full" } else { "rate_limited" };
        Some((429, json!({ "error": error })))
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let limited = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "one" }), true).unwrap();
    assert_eq!(limited.state, "unsent", "a rate limit is not a refusal");
    for status in [408u16, 425, 401, 503] {
        assert!(retryable(status, "x"), "{status}");
    }
    assert!(!retryable(422, "cloud_workspace_request_invalid"));
    assert!(!retryable(409, "cloud_workspace_agent_command_conflict"));
    *full.lock().unwrap() = true;
    let refused = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "two" }), true).unwrap();
    assert_eq!((refused.state.as_str(), refused.category.as_deref()), ("rejected", Some("cloud_workspace_agent_mailbox_full")));
}

fn a_do_not_wake_command_is_posted_with_wake_false_and_dropped_when_the_workspace_is_stopped() {
    let received: Arc<Mutex<Vec<Value>>> = Arc::default();
    let running = Arc::new(Mutex::new(false));
    let (log, up) = (received.clone(), running.clone());
    let base = serve(Arc::new(move |method, path, body| {
        if path.ends_with("/agent-commands/status") {
            return Some((200, json!({ "commands": [] })));
        }
        assert_eq!((method, path), ("POST", commands_path().as_str()));
        log.lock().unwrap().push(body.clone());
        if body["wake"] == json!(false) && !*up.lock().unwrap() {
            return Some((409, json!({ "error": "cloud_workspace_stopped" })));
        }
        let wake = if *up.lock().unwrap() { "not-needed" } else { "queued" };
        Some((202, json!({ "command": command_json(&body, "queued"), "existing": false, "wake": wake })))
    }));
    let fixture = fixture(&base);
    give_key(&fixture);

    // Stopped: refused, and nothing is kept, so asking the person and sending again is a new command.
    assert_eq!(fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "are you up?" }), false).unwrap_err(), WORKSPACE_STOPPED);
    assert_eq!(received.lock().unwrap()[0]["wake"], json!(false));
    assert!(fixture.client.outbox(ORG, WS, None).unwrap().is_empty());
    assert!(fixture.client.outbox_sync(ORG, WS).unwrap().is_empty());
    assert_eq!(received.lock().unwrap().len(), 1, "nothing is resent");

    // The person agreed: the ordinary post, without the key an older API would reject,
    // and the very envelope that was refused (one command id, contract 11.2.1).
    let woke = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "are you up?" }), true).unwrap();
    assert_eq!((woke.state.as_str(), woke.wake.as_deref()), ("queued", Some("queued")));
    {
        let received = received.lock().unwrap();
        assert!(received[1].get("wake").is_none());
        let mut first = received[0].clone();
        first.as_object_mut().unwrap().remove("wake");
        assert_eq!(first, received[1], "same id, iv and ciphertext");
        assert_eq!(received[1]["clientCommandId"], json!(woke.client_command_id));
    }
    // A different message after a refusal is its own command.
    *running.lock().unwrap() = false;
    assert_eq!(fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "one" }), false).unwrap_err(), WORKSPACE_STOPPED);
    let other = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "two" }), true).unwrap();
    {
        let received = received.lock().unwrap();
        assert_ne!(received[2]["clientCommandId"], received[3]["clientCommandId"]);
        assert_eq!(received[3]["clientCommandId"], json!(other.client_command_id));
    }

    // Running: stored like any other.
    *running.lock().unwrap() = true;
    let stored = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hello" }), false).unwrap();
    assert_eq!((stored.state.as_str(), stored.wake.as_deref()), ("queued", Some("not-needed")));
    assert_eq!(received.lock().unwrap()[4]["wake"], json!(false));
}

fn a_do_not_wake_command_whose_answer_was_lost_is_resent_with_wake_false() {
    let received: Arc<Mutex<Vec<Value>>> = Arc::default();
    let log = received.clone();
    let base = serve(Arc::new(move |_, path, body| {
        if path.ends_with("/agent-commands/status") {
            return Some((200, json!({ "commands": [] })));
        }
        log.lock().unwrap().push(body.clone());
        // The first post gets no answer; by the resend the workspace has stopped.
        (log.lock().unwrap().len() > 1).then(|| (409, json!({ "error": "cloud_workspace_stopped" })))
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hi" }), false).unwrap();
    assert_eq!(entry.state, "unsent");
    let synced = fixture.client.outbox_sync(ORG, WS).unwrap();
    let received = received.lock().unwrap();
    assert_eq!(received.len(), 2);
    assert_eq!(received[1]["wake"], json!(false), "the resend cannot start the workspace either");
    assert_eq!((synced[0].state.as_str(), synced[0].category.as_deref()), ("rejected", Some("cloud_workspace_stopped")));
}

fn a_command_cancelled_before_the_api_has_it_is_never_posted_afterwards() {
    let posts = Arc::new(AtomicUsize::new(0));
    let counted = posts.clone();
    let base = serve(Arc::new(move |_, path, _| {
        if path.ends_with("/cancel") {
            return Some((404, json!({ "error": "cloud_workspace_agent_command_not_found" })));
        }
        if path.ends_with("/agent-commands") {
            counted.fetch_add(1, Ordering::SeqCst);
            // The first POST never gets an answer.
            return None;
        }
        Some((200, json!({ "commands": [] })))
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hi" }), true).unwrap();
    assert_eq!(entry.state, "unsent");
    assert_eq!(fixture.client.cancel(ORG, WS, &entry.client_command_id).unwrap().state, "cancelled");
    // A resend that took its snapshot before the cancel re-checks under the send lock.
    let dir = fixture.client.dir(&fixture.account.context_in(ORG).unwrap(), WS).unwrap();
    assert!(fixture.client.post_envelope(&fixture.account.context_in(ORG).unwrap(), WS, &dir, &entry.client_command_id).unwrap().is_none());
    fixture.client.outbox_sync(ORG, WS).unwrap();
    assert_eq!(posts.load(Ordering::SeqCst), 1, "only the original POST, never one after the cancel");
}

fn invalid_commands_are_refused_before_anything_is_stored() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    give_key(&fixture);
    for (kind, payload) in [
        ("send", json!({ "text": "  " })),
        ("permission-decision", json!({ "optionId": "allow" })),
        ("permission-decision", json!({ "requestId": "r1" })),
        // #1328: a held follow-up's change names it and a known op; an edit carries its text.
        ("follow-up", json!({ "op": "withdraw" })),
        ("follow-up", json!({ "op": "move", "followUpId": "c1" })),
        ("follow-up", json!({ "op": "edit", "followUpId": "c1" })),
        ("delete-everything", json!({})),
        ("send", json!("hi")),
    ] {
        assert_eq!(fixture.client.enqueue(ORG, WS, "tab-1", kind, payload, true).unwrap_err(), "cloud_agent_request_invalid");
    }
    assert_eq!(fixture.client.enqueue(ORG, WS, "../tab", "stop", json!({}), true).unwrap_err(), "cloud_agent_request_invalid");
    let big = "x".repeat(70 * 1024);
    assert_eq!(fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": big }), true).unwrap_err(), "cloud_agent_command_too_large");
    assert!(fixture.client.outbox(ORG, WS, None).unwrap().is_empty());
}

fn status_polling_settles_commands_and_decrypts_their_receipts() {
    let commands: Arc<Mutex<Vec<Value>>> = Arc::default();
    let stored = commands.clone();
    let base = serve(Arc::new(move |method, path, body| {
        if path == commands_path() {
            stored.lock().unwrap().push(body.clone());
            return Some((202, json!({ "command": command_json(&body, "queued"), "existing": false, "wake": "not-needed" })));
        }
        assert_eq!((method, path), ("POST", format!("{}/status", commands_path()).as_str()));
        let ids = body["clientCommandIds"].as_array().unwrap().clone();
        let settled: Vec<Value> = stored
            .lock()
            .unwrap()
            .iter()
            .filter(|envelope| ids.contains(&envelope["clientCommandId"]))
            .map(|envelope| {
                let id = envelope["clientCommandId"].as_str().unwrap();
                let aad = crypto::receipt_aad(ORG, WS, id, "applied", KEY_ID);
                let (iv, ciphertext) = crypto::seal(&key(), br#"{"v":1,"outcome":"applied","queued":true}"#, &aad).unwrap();
                let mut command = command_json(envelope, "applied");
                command["resultIv"] = json!(iv);
                command["resultCiphertext"] = json!(ciphertext);
                command
            })
            .collect();
        Some((200, json!({ "commands": settled })))
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "permission-decision", json!({ "requestId": "perm-7", "optionId": "allow" }), true).unwrap();
    assert_eq!(entry.state, "queued");
    assert_eq!(entry.request_id.as_deref(), Some("perm-7"));
    let synced = fixture.client.outbox_sync(ORG, WS).unwrap();
    assert_eq!(synced[0].state, "applied");
    assert_eq!(synced[0].outcome.as_deref(), Some("applied"));
    assert_eq!(synced[0].receipt.as_ref().unwrap()["queued"], json!(true));
    // A held follow-up's change travels the same way (#1328).
    let change = fixture.client.enqueue(ORG, WS, "tab-1", "follow-up", json!({ "op": "edit", "followUpId": "c1", "text": "edited" }), true).unwrap();
    assert_eq!((change.kind.as_str(), change.text.as_deref()), ("follow-up", Some("edited")));
    let synced = fixture.client.outbox_sync(ORG, WS).unwrap();
    assert!(synced.iter().any(|entry| entry.client_command_id == change.client_command_id && entry.state == "applied"));
}

fn checkpoint_for(tab_id: &str, sealed_for_tab: &str, epoch: u64, version: u64) -> Value {
    let projection = json!({ "v": 1, "tabId": tab_id, "events": [{ "seq": 1 }], "status": "idle" });
    let packed = crypto::gzip(projection.to_string().as_bytes()).unwrap();
    let iv = crypto::random_bytes::<12>();
    let aad = crypto::checkpoint_aad(ORG, WS, sealed_for_tab, epoch, version, 1, KEY_ID);
    let ciphertext = crypto::seal_raw(&key(), &iv, &packed, &aad).unwrap();
    json!({ "tabId": tab_id, "epoch": epoch, "version": version, "schemaVersion": 1, "keyId": KEY_ID,
            "iv": crypto::b64(&iv), "ciphertext": crypto::b64(&ciphertext), "sha256": crypto::sha256_hex(&ciphertext) })
}

fn checkpoints_are_verified_decrypted_and_only_taken_when_newer() {
    let base = serve(Arc::new(|method, path, _| {
        assert_eq!(method, "GET");
        let prefix = format!("/v1/desktop/orgs/{ORG}/cloud-workspaces/{WS}/transcript-checkpoints");
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let tab = path.strip_prefix(&format!("{prefix}/"));
        Some(match tab {
            None => (200, json!({ "checkpoints": [{ "tabId": "tab-1", "epoch": 3, "version": 9 }] })),
            Some("tab-1") if query.contains("afterVersion=9") => (200, json!({ "checkpoint": null })),
            // A server that ignores `after` is still not believed.
            Some("tab-1") => (200, json!({ "checkpoint": checkpoint_for("tab-1", "tab-1", 3, 9) })),
            Some("tab-hash") => {
                let mut checkpoint = checkpoint_for("tab-hash", "tab-hash", 1, 1);
                checkpoint["sha256"] = json!("00".repeat(32));
                (200, json!({ "checkpoint": checkpoint }))
            }
            // Sealed for another tab and moved here by the server: refused.
            Some("tab-moved") => (200, json!({ "checkpoint": checkpoint_for("tab-moved", "tab-other", 1, 1) })),
            Some(_) => (404, json!({ "error": "cloud_workspace_transcript_checkpoint_not_found" })),
        })
    }));
    let fixture = fixture(&base);
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-1", None).unwrap_err(), "cloud_agent_key_missing");
    give_key(&fixture);
    assert_eq!(fixture.client.checkpoints(ORG, WS).unwrap().len(), 1);
    let checkpoint = fixture.client.checkpoint(ORG, WS, "tab-1", None).unwrap().unwrap();
    assert_eq!((checkpoint.epoch, checkpoint.version), (3, 9));
    assert_eq!(checkpoint.projection["events"][0]["seq"], json!(1));
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-1", Some((3, 9))).unwrap(), None);
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-1", Some((3, 10))).unwrap(), None, "older than the cache");
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-1", Some((2, 50))).unwrap().unwrap().version, 9);
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-hash", None).unwrap_err(), "cloud_agent_checkpoint_hash_mismatch");
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-moved", None).unwrap_err(), "cloud_agent_checkpoint_decrypt_failed");
    assert_eq!(fixture.client.checkpoint(ORG, WS, "tab-none", None).unwrap(), None);
}

fn cancel_before_the_api_has_it_settles_locally() {
    let base = serve(Arc::new(|_, path, _| {
        if path.ends_with("/cancel") {
            return Some((404, json!({ "error": "cloud_workspace_agent_command_not_found" })));
        }
        None
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "hi" }), true).unwrap();
    let cancelled = fixture.client.cancel(ORG, WS, &entry.client_command_id).unwrap();
    assert_eq!(cancelled.state, "cancelled");
    // A settled command is never resent.
    assert_eq!(fixture.client.outbox_sync(ORG, WS).unwrap()[0].state, "cancelled");
}

fn the_cache_round_trips_and_is_bounded() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(json!({ "events": [1, 2], "unread": true }))).unwrap();
    fixture.client.cache_save(USER, ORG, WS, "tab-2", Some(json!({ "events": [] }))).unwrap();
    let loaded = fixture.client.cache_load(USER, ORG, WS).unwrap();
    assert_eq!(loaded["tabs"]["tab-1"]["unread"], json!(true));
    fixture.client.cache_save(USER, ORG, WS, "tab-2", None).unwrap();
    assert!(fixture.client.cache_load(USER, ORG, WS).unwrap()["tabs"].get("tab-2").is_none());
    let huge = json!({ "blob": "x".repeat(CACHE_ENTRY_LIMIT) });
    assert_eq!(fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(huge)).unwrap_err(), "cloud_agent_cache_too_large");
}

fn a_cache_save_made_for_one_account_never_lands_in_the_next_ones_cache() {
    const USER_2: &str = "user_2";
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    let cache_of = |user: &str| fixture._dir.path().join("cloud-agent").join(user).join(ORG).join(WS).join("cache.json");
    fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(json!({ "draft": "A's text" }))).unwrap();

    // The native side switches to user_2 before the page has cleared user_1's tabs.
    *fixture.account.0.lock().unwrap() = Some((USER_2.into(), ORG.into()));
    // A debounced save that fires in that gap, and a read for user_1, are refused.
    assert_eq!(fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(json!({ "draft": "A's text" }))).unwrap_err(), "cloud_agent_account_changed");
    assert_eq!(fixture.client.cache_load(USER, ORG, WS).unwrap_err(), "cloud_agent_account_changed");
    assert!(!cache_of(USER_2).exists());

    // One already in flight: past its checks, waiting on the lock, when the user changes back and forth.
    *fixture.account.0.lock().unwrap() = Some((USER.into(), ORG.into()));
    std::thread::scope(|scope| {
        let guard = fixture.client.lock.lock().unwrap();
        let save = scope.spawn(|| fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(json!({ "draft": "typed just before" }))));
        std::thread::sleep(std::time::Duration::from_millis(50));
        *fixture.account.0.lock().unwrap() = Some((USER_2.into(), ORG.into()));
        drop(guard);
        assert_eq!(save.join().unwrap().unwrap_err(), "cloud_agent_account_changed");
    });
    assert!(!cache_of(USER_2).exists());

    // user_2's own saves and reads work, and see nothing of user_1's.
    fixture.client.cache_save(USER_2, ORG, WS, "tab-1", Some(json!({ "events": [] }))).unwrap();
    let loaded = fixture.client.cache_load(USER_2, ORG, WS).unwrap();
    assert_eq!(loaded["tabs"]["tab-1"], json!({ "events": [] }));
    assert!(!std::fs::read_to_string(cache_of(USER_2)).unwrap().contains("A's text"));
    // Signed out: nobody's cache is read or written.
    *fixture.account.0.lock().unwrap() = None;
    assert!(fixture.client.cache_save(USER_2, ORG, WS, "tab-1", None).is_err());
}

fn keys_are_replaced_by_what_the_runtime_lists_and_must_name_the_current_one() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    give_key(&fixture);
    let invalid = fixture.client.store_keys(USER, ORG, WS, &json!({ "currentKeyId": "key-other", "keys": [{ "keyId": KEY_ID, "key": crypto::b64(&key()) }] }));
    assert!(invalid.is_err());
    let newer = "key-bbbbbbbbbbbbbbbbbbbbbb";
    fixture.client.store_keys(USER, ORG, WS, &json!({ "currentKeyId": newer, "keys": [{ "keyId": newer, "key": crypto::b64(&[9u8; 32]) }] })).unwrap();
    assert!(fixture.keys.get(ORG, WS, KEY_ID).unwrap().is_none(), "a key the runtime no longer lists is forgotten");
    assert!(fixture.keys.get(ORG, WS, newer).unwrap().is_some());
    // Keys for an identity that is no longer signed in are refused.
    assert!(fixture.client.store_keys("user_2", ORG, WS, &json!({ "keys": [] })).is_err());
}

fn an_identity_change_drops_the_previous_identitys_keys_outbox_and_cache() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    fixture.client.observe_identity(kept(&[ORG]));
    give_key(&fixture);
    fixture.client.enqueue(ORG, WS, "tab-1", "stop", json!({}), true).unwrap();
    fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(json!({}))).unwrap();
    // Unchanged or not yet loaded: nothing is dropped.
    fixture.client.observe_identity(kept(&[ORG]));
    assert!(fixture.keys.get(ORG, WS, KEY_ID).unwrap().is_some());

    fixture.client.observe_identity(kept(&["org_2"]));
    assert!(fixture.keys.get(ORG, WS, KEY_ID).unwrap().is_none());
    assert!(!fixture._dir.path().join("cloud-agent").join(USER).join(ORG).exists());
    assert!(fixture.client.outbox(ORG, WS, None).unwrap().is_empty());
}

const ORG_2: &str = "org_2";

/// Keys, one unsent command and a cached transcript in `org`.
fn fill(fixture: &Fixture, org: &str) {
    fixture
        .client
        .store_keys(USER, org, WS, &json!({ "currentKeyId": KEY_ID, "keys": [{ "keyId": KEY_ID, "key": crypto::b64(&key()), "createdAt": 1 }] }))
        .unwrap();
    fixture.client.enqueue(org, WS, "tab-1", "stop", json!({}), true).unwrap();
    fixture.client.cache_save(USER, org, WS, "tab-1", Some(json!({ "seen": org }))).unwrap();
}

fn kept_everything(fixture: &Fixture, org: &str) -> bool {
    fixture.keys.get(org, WS, KEY_ID).unwrap().is_some()
        && fixture.client.outbox(org, WS, None).unwrap().iter().filter(|entry| !TERMINAL_STATES.contains(&entry.state.as_str())).count() == 1
        && fixture.client.cache_load(USER, org, WS).unwrap()["tabs"].get("tab-1").is_some()
}

fn a_member_organization_is_reachable_without_being_the_active_one() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    // An older server: only the active Organization.
    assert_eq!(fixture.client.outbox(ORG_2, WS, None).unwrap_err(), "cloud_remote_organization_mismatch");
    // CS-18: by membership.
    fixture.account.1.lock().unwrap().push(ORG_2.into());
    assert!(fixture.client.outbox(ORG_2, WS, None).unwrap().is_empty());
    assert_eq!(fixture.client.outbox("org_other", WS, None).unwrap_err(), "cloud_remote_organization_mismatch");
}

fn changing_the_default_organization_keeps_both_organizations_cache_keys_and_unsent_outbox() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    fixture.account.1.lock().unwrap().push(ORG_2.into());
    fixture.client.observe_identity(kept(&[ORG, ORG_2]));
    fill(&fixture, ORG);
    fill(&fixture, ORG_2);

    // Another client makes org_2 the default. Every member Organization is
    // still kept, so the observed identity is unchanged and nothing is pruned.
    *fixture.account.0.lock().unwrap() = Some((USER.into(), ORG_2.into()));
    *fixture.account.1.lock().unwrap() = vec![ORG.into()];
    fixture.client.observe_identity(kept(&[ORG, ORG_2]));

    assert!(kept_everything(&fixture, ORG), "the previous default organization keeps its keys, outbox and cache");
    assert!(kept_everything(&fixture, ORG_2), "the new default organization keeps its keys, outbox and cache");
}

fn losing_a_membership_purges_only_that_organization() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    fixture.account.1.lock().unwrap().push(ORG_2.into());
    fixture.client.observe_identity(kept(&[ORG, ORG_2]));
    fill(&fixture, ORG);
    fill(&fixture, ORG_2);

    fixture.account.1.lock().unwrap().clear();
    fixture.client.observe_identity(kept(&[ORG]));

    assert!(kept_everything(&fixture, ORG), "the organization still a member is untouched");
    assert!(fixture.keys.get(ORG_2, WS, KEY_ID).unwrap().is_none(), "the left organization's keys are deleted");
    assert!(!fixture._dir.path().join("cloud-agent").join(USER).join(ORG_2).exists(), "its outbox and cache are deleted");
    // And it can no longer be reached.
    assert_eq!(fixture.client.outbox(ORG_2, WS, None).unwrap_err(), "cloud_remote_organization_mismatch");
}

fn a_call_that_began_before_a_membership_loss_never_recreates_the_purged_directory() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    fixture.account.1.lock().unwrap().push(ORG_2.into());
    fixture.client.observe_identity(kept(&[ORG, ORG_2]));
    fill(&fixture, ORG_2);
    // The call resolved its directory while org_2 was still reachable...
    let dir = fixture.client.dir(&fixture.account.context_in(ORG_2).unwrap(), WS).unwrap();
    // ...then the membership went and the purge ran.
    fixture.account.1.lock().unwrap().clear();
    fixture.client.observe_identity(kept(&[ORG]));
    assert!(!dir.exists());

    // Its late writes are refused under the purge's lock and create nothing.
    {
        let _guard = fixture.client.lock.lock().unwrap();
        assert!(fixture.client.save_outbox(&dir, &[]).is_err());
    }
    assert!(!dir.exists(), "the outbox write did not recreate the directory");
    assert!(!fixture._dir.path().join("cloud-agent").join(USER).join(ORG_2).exists());
    // A user change is refused the same way.
    *fixture.account.0.lock().unwrap() = Some(("user_2".into(), ORG.into()));
    let own = fixture._dir.path().join("cloud-agent").join(USER).join(ORG).join(WS);
    {
        let _guard = fixture.client.lock.lock().unwrap();
        assert!(fixture.client.save_outbox(&own, &[]).is_err());
    }
}

fn a_capability_flap_keeps_a_member_organizations_data_inactive() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    fixture.account.1.lock().unwrap().push(ORG_2.into());
    fixture.client.observe_identity(kept(&[ORG, ORG_2]));
    fill(&fixture, ORG_2);
    // The server stops authorizing by membership: org_2 is unreachable, but
    // the user is still a member, so its data is kept (CloudScope::kept_orgs).
    fixture.account.1.lock().unwrap().clear();
    fixture.client.observe_identity(kept(&[ORG, ORG_2]));
    assert!(fixture.keys.get(ORG_2, WS, KEY_ID).unwrap().is_some());
    assert!(fixture._dir.path().join("cloud-agent").join(USER).join(ORG_2).join(WS).join("outbox.json").exists());
    assert_eq!(fixture.client.outbox(ORG_2, WS, None).unwrap_err(), "cloud_remote_organization_mismatch");
    // The capability returns: everything is there again.
    fixture.account.1.lock().unwrap().push(ORG_2.into());
    assert!(kept_everything(&fixture, ORG_2));
}

fn settled_entries_are_pruned_to_the_newest_per_tab() {
    let entry = |id: usize, state: &str| Stored {
        client_command_id: format!("c{id}"),
        tab_id: "tab-1".into(),
        kind: "send".into(),
        key_id: KEY_ID.into(),
        iv: String::new(),
        ciphertext: String::new(),
        text: None,
        images: 0,
        files: 0,
        request_id: None,
        state: state.into(),
        wake: None,
        outcome: None,
        category: None,
        receipt: None,
        sequence: None,
        created_at: id as u64,
        updated_at: id as u64,
        error: None,
        no_wake: false,
    };
    let mut entries: Vec<Stored> = (0..30).map(|id| entry(id, "applied")).collect();
    entries.push(entry(100, "queued"));
    prune(&mut entries);
    assert_eq!(entries.iter().filter(|entry| entry.state == "applied").count(), SETTLED_KEPT_PER_TAB);
    assert!(entries.iter().any(|entry| entry.state == "queued"), "pending entries always stay");
    assert!(entries.iter().any(|entry| entry.client_command_id == "c29") && !entries.iter().any(|entry| entry.client_command_id == "c9" && entry.state == "applied"));
}

fn a_deleted_workspace_loses_its_outbox_cache_and_keys_and_only_its_own() {
    let fixture = fixture(&serve(Arc::new(|_, _, _| None)));
    give_key(&fixture);
    // Unsent: the API never answers.
    fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "not delivered" }), true).unwrap();
    fixture.client.cache_save(USER, ORG, WS, "tab-1", Some(json!({ "events": [] }))).unwrap();
    fixture.client.cache_save(USER, ORG, "ws_2", "tab-1", Some(json!({ "events": [] }))).unwrap();

    let purged = fixture.client.purge_workspace(ORG, WS).unwrap();
    assert_eq!(purged, Purged { removed: true, unsent_commands: 1, cached_tabs: 1 });
    assert!(fixture.keys.get(ORG, WS, KEY_ID).unwrap().is_none());
    assert!(fixture.client.outbox(ORG, WS, None).unwrap().is_empty());
    assert!(fixture.client.cache_load(USER, ORG, WS).unwrap()["tabs"].as_object().unwrap().is_empty());
    assert!(!fixture.client.has_key(ORG, WS).unwrap());
    // Another workspace keeps its cache, and purging again is a no-op.
    assert!(fixture.client.cache_load(USER, ORG, "ws_2").unwrap()["tabs"].get("tab-1").is_some());
    assert_eq!(fixture.client.purge_workspace(ORG, WS).unwrap(), Purged::default());
    // Only the signed-in organization's workspaces can be purged.
    assert_eq!(fixture.client.purge_workspace("org_2", WS).unwrap_err(), "cloud_remote_organization_mismatch");
}

// ---- the in-memory key cache (a wake no longer makes several Keychain calls at once) ----

type DuringGet = Box<dyn FnOnce() + Send>;

/// A key store that counts what reaches it, and can run something in the
/// middle of a read.
#[derive(Default)]
struct Counted {
    keys: MemoryKeys,
    puts: AtomicUsize,
    gets: AtomicUsize,
    deletes: AtomicUsize,
    during_get: Mutex<Option<DuringGet>>,
    /// Run when a delete has reached the store and the key is still there.
    before_delete: Mutex<Option<DuringGet>>,
}

impl KeyStore for Counted {
    fn put(&self, organization_id: &str, workspace_id: &str, key_id: &str, key: &[u8; crypto::KEY_LEN]) -> Result<()> {
        self.puts.fetch_add(1, Ordering::SeqCst);
        self.keys.put(organization_id, workspace_id, key_id, key)
    }
    fn get(&self, organization_id: &str, workspace_id: &str, key_id: &str) -> Result<Option<[u8; crypto::KEY_LEN]>> {
        self.gets.fetch_add(1, Ordering::SeqCst);
        let found = self.keys.get(organization_id, workspace_id, key_id);
        let during = self.during_get.lock().unwrap().take();
        if let Some(during) = during {
            during();
        }
        found
    }
    fn delete(&self, organization_id: &str, workspace_id: &str, key_id: &str) -> Result<()> {
        self.deletes.fetch_add(1, Ordering::SeqCst);
        let before = self.before_delete.lock().unwrap().take();
        if let Some(before) = before {
            before();
        }
        self.keys.delete(organization_id, workspace_id, key_id)
    }
}

fn counts(store: &Counted) -> (usize, usize, usize) {
    (store.puts.load(Ordering::SeqCst), store.gets.load(Ordering::SeqCst), store.deletes.load(Ordering::SeqCst))
}

fn a_key_is_read_from_the_store_once_and_written_only_when_it_changes() {
    let store = Arc::new(Counted::default());
    store.keys.put(ORG, WS, KEY_ID, &key()).unwrap();
    let cached = CachedKeys::new(store.clone());

    // A send, a checkpoint, a receipt: one read between them.
    for _ in 0..5 {
        assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), Some(key()));
    }
    assert_eq!(counts(&store), (0, 1, 0));
    // Every connect is answered with the key this Mac already has: no write.
    cached.put(ORG, WS, KEY_ID, &key()).unwrap();
    assert_eq!(counts(&store), (0, 1, 0));
    // A rotated key is written, and is the one held from then on.
    cached.put(ORG, WS, KEY_ID, &[9u8; 32]).unwrap();
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), Some([9u8; 32]));
    assert_eq!(store.keys.get(ORG, WS, KEY_ID).unwrap(), Some([9u8; 32]));
    assert_eq!(counts(&store), (1, 1, 0));
    // A missing key is asked for each time: it may arrive.
    assert_eq!(cached.get(ORG, WS, "key-other").unwrap(), None);
    assert_eq!(cached.get(ORG, WS, "key-other").unwrap(), None);
    assert_eq!(counts(&store), (1, 3, 0));
}

fn a_deleted_or_forgotten_key_does_not_stay_in_memory() {
    let store = Arc::new(Counted::default());
    let cached = Arc::new(CachedKeys::new(store.clone()));
    cached.put(ORG, WS, KEY_ID, &key()).unwrap();
    cached.delete(ORG, WS, KEY_ID).unwrap();
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), None, "gone from memory and from the store");

    // The identity changed: nothing is held, and what is still stored is read again.
    cached.put(ORG, WS, KEY_ID, &key()).unwrap();
    let reads = counts(&store).1;
    cached.forget();
    assert!(cached.held.lock().unwrap().keys.is_empty());
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), Some(key()));
    assert_eq!(counts(&store).1, reads + 1);

    // A key deleted while a read of it was under way is not kept by that read.
    cached.forget();
    let deleting = cached.clone();
    *store.during_get.lock().unwrap() = Some(Box::new(move || deleting.delete(ORG, WS, KEY_ID).unwrap()));
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), Some(key()), "the read itself was before the delete");
    assert!(cached.held.lock().unwrap().keys.is_empty());
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), None);
}

fn reconnecting_writes_no_key_again_and_checking_for_one_reads_none() {
    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(Counted::default());
    let account = Arc::new(Fixed(Mutex::new(Some((USER.into(), ORG.into()))), Mutex::new(Vec::new())));
    let client = CloudAgentClient::with(account, Arc::new(CachedKeys::new(store.clone())), Url::parse("http://127.0.0.1:9/").unwrap(), dir.path().join("cloud-agent"));
    let answer = json!({ "currentKeyId": KEY_ID, "keys": [{ "keyId": KEY_ID, "key": crypto::b64(&key()), "createdAt": 1 }] });
    // The first connect stores the key; each wake after it answers the same.
    for _ in 0..4 {
        client.store_keys(USER, ORG, WS, &answer).unwrap();
        assert!(client.has_key(ORG, WS).unwrap());
    }
    assert_eq!(counts(&store), (1, 0, 0), "one Keychain write, and no read");

    // Signing out drops the key from memory and from the store.
    client.observe_identity(kept(&[ORG]));
    client.observe_identity(None);
    assert_eq!(counts(&store).2, 1);
    assert_eq!(store.keys.get(ORG, WS, KEY_ID).unwrap(), None);
}

/// A checkpoint in flight at sign-out: its read lands after the delete has
/// dropped the held copy and before the Keychain item is gone.
fn a_read_that_lands_in_the_middle_of_a_delete_does_not_leave_the_key_in_memory() {
    let store = Arc::new(Counted::default());
    let cached = Arc::new(CachedKeys::new(store.clone()));
    cached.put(ORG, WS, KEY_ID, &key()).unwrap();
    let reading = cached.clone();
    *store.before_delete.lock().unwrap() = Some(Box::new(move || {
        assert_eq!(reading.get(ORG, WS, KEY_ID).unwrap(), Some(key()), "the item is still stored, so the read finds it");
        assert_eq!(reading.held.lock().unwrap().keys.len(), 1, "and holds it, for now");
    }));
    cached.delete(ORG, WS, KEY_ID).unwrap();
    assert!(cached.held.lock().unwrap().keys.is_empty(), "nothing of a deleted key stays in memory");
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), None);
    assert_eq!(counts(&store), (1, 2, 1));
}

fn a_held_key_is_not_copied_when_the_cache_grows() {
    assert_eq!(std::mem::size_of::<HeldKey>(), std::mem::size_of::<usize>(), "the map holds a pointer, not the key");
    let cached = CachedKeys::new(Arc::new(MemoryKeys::default()));
    cached.put(ORG, WS, KEY_ID, &key()).unwrap();
    let account = key_account(ORG, WS, KEY_ID);
    let place = |cached: &CachedKeys| cached.held.lock().unwrap().keys[&account].as_ptr();
    let before = place(&cached);
    // Enough keys to make the map reallocate several times.
    for n in 0..2_000 {
        cached.put(ORG, WS, &format!("key-{n}"), &[3u8; 32]).unwrap();
    }
    assert_eq!(place(&cached), before, "the key stayed where it was: no copy was left behind");
    assert_eq!(cached.get(ORG, WS, KEY_ID).unwrap(), Some(key()));
}

#[test]
fn cloud_agent_client_batch_1() {
    workspace_keys_live_under_the_app_service_or_a_debug_builds_own();
    an_unreadable_key_store_is_reported_as_unavailable_not_as_a_missing_key();
    an_outbox_entry_says_how_many_images_its_message_names();
    an_outbox_entry_says_how_many_files_its_message_names();
    a_command_needs_a_workspace_key_first();
    another_organization_is_refused();
    a_lost_response_is_resent_with_the_same_bytes_and_never_re_encrypted();
    an_unsent_command_survives_a_restart_of_the_client();
    a_conflict_or_refusal_settles_the_command_as_rejected();
}

#[test]
fn cloud_agent_client_batch_2() {
    a_rate_limit_keeps_the_command_for_a_resend_but_a_full_mailbox_is_final();
    a_do_not_wake_command_is_posted_with_wake_false_and_dropped_when_the_workspace_is_stopped();
    a_do_not_wake_command_whose_answer_was_lost_is_resent_with_wake_false();
    a_command_cancelled_before_the_api_has_it_is_never_posted_afterwards();
    invalid_commands_are_refused_before_anything_is_stored();
    status_polling_settles_commands_and_decrypts_their_receipts();
    checkpoints_are_verified_decrypted_and_only_taken_when_newer();
    cancel_before_the_api_has_it_settles_locally();
    the_cache_round_trips_and_is_bounded();
}

#[test]
fn cloud_agent_client_batch_3() {
    a_cache_save_made_for_one_account_never_lands_in_the_next_ones_cache();
    keys_are_replaced_by_what_the_runtime_lists_and_must_name_the_current_one();
    an_identity_change_drops_the_previous_identitys_keys_outbox_and_cache();
    a_member_organization_is_reachable_without_being_the_active_one();
    changing_the_default_organization_keeps_both_organizations_cache_keys_and_unsent_outbox();
    losing_a_membership_purges_only_that_organization();
    a_call_that_began_before_a_membership_loss_never_recreates_the_purged_directory();
    a_capability_flap_keeps_a_member_organizations_data_inactive();
    settled_entries_are_pruned_to_the_newest_per_tab();
}

fn permission_decision_preserves_optional_message_and_rejects_non_string() {
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    let stored = seen.clone();
    let base = serve(Arc::new(move |_, path, body| {
        if path == commands_path() {
            stored.lock().unwrap().push(body.clone());
            return Some((202, json!({ "command": command_json(&body, "queued"), "existing": false, "wake": "not-needed" })));
        }
        None
    }));
    let fixture = fixture(&base);
    give_key(&fixture);
    let entry = fixture
        .client
        .enqueue(ORG, WS, "tab-1", "permission-decision", json!({ "requestId": "plan-1", "optionId": "deny", "message": "Use Postgres instead" }), true)
        .unwrap();
    assert_eq!(entry.state, "queued");
    let posted = seen.lock().unwrap().pop().unwrap();
    let aad = crypto::command_aad(ORG, WS, "tab-1", &entry.client_command_id, "permission-decision", KEY_ID);
    let plain = crypto::open(&key(), posted["iv"].as_str().unwrap(), posted["ciphertext"].as_str().unwrap(), &aad).unwrap();
    let decoded: Value = serde_json::from_slice(&plain).unwrap();
    assert_eq!(decoded["requestId"], json!("plan-1"));
    assert_eq!(decoded["optionId"], json!("deny"));
    assert_eq!(decoded["message"], json!("Use Postgres instead"));
    assert_eq!(
        fixture
            .client
            .enqueue(ORG, WS, "tab-1", "permission-decision", json!({ "requestId": "plan-2", "optionId": "deny", "message": 42 }), true)
            .unwrap_err(),
        "cloud_agent_request_invalid"
    );
}

fn dismiss_removes_terminal_failed_entries_and_offline_cancel_settles_unsent_locally() {
    // Unreachable server: enqueue stores as unsent, offline cancel settles locally without failing.
    let offline = fixture(&"http://127.0.0.1:9".to_string());
    give_key(&offline);
    let unsent = offline.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "offline msg" }), true).unwrap();
    assert_eq!(unsent.state, "unsent");
    let cancelled = offline.client.cancel(ORG, WS, &unsent.client_command_id).unwrap();
    assert_eq!(cancelled.state, "cancelled");
    assert_eq!(cancelled.category.as_deref(), Some("cancelled-by-user"));

    // Terminal rejected entry can be dismissed locally; pending entry cannot be dismissed.
    let base = serve(Arc::new(|_, path, body| {
        if path == commands_path() {
            let text = body.get("clientCommandId").and_then(Value::as_str).unwrap_or("");
            if !text.is_empty() {
                return Some((409, json!({ "error": "lease-held" })));
            }
        }
        None
    }));
    let rejected_fixture = fixture(&base);
    give_key(&rejected_fixture);
    let rejected = rejected_fixture.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "refused" }), true).unwrap();
    assert_eq!(rejected.state, "rejected");
    let dismissed = rejected_fixture.client.dismiss(ORG, WS, &rejected.client_command_id).unwrap();
    assert_eq!(dismissed.client_command_id, rejected.client_command_id);
    assert!(rejected_fixture.client.outbox(ORG, WS, None).unwrap().is_empty());

    // Pending (unsent) entry is refused by dismiss.
    let still_unsent = offline.client.enqueue(ORG, WS, "tab-1", "send", json!({ "text": "keep" }), true).unwrap();
    assert_eq!(offline.client.dismiss(ORG, WS, &still_unsent.client_command_id).unwrap_err(), "cloud_agent_command_not_dismissable");
}

#[test]
fn cloud_agent_client_batch_4() {
    a_deleted_workspace_loses_its_outbox_cache_and_keys_and_only_its_own();
    a_key_is_read_from_the_store_once_and_written_only_when_it_changes();
    a_deleted_or_forgotten_key_does_not_stay_in_memory();
    reconnecting_writes_no_key_again_and_checking_for_one_reads_none();
    a_read_that_lands_in_the_middle_of_a_delete_does_not_leave_the_key_in_memory();
    a_held_key_is_not_copied_when_the_cache_grows();
    permission_decision_preserves_optional_message_and_rejects_non_string();
    dismiss_removes_terminal_failed_entries_and_offline_cancel_settles_unsent_locally();
}
