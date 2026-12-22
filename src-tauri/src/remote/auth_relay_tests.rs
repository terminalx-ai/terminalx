use std::io::Write;
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::*;
use crate::cloud_grants::{self, GrantHeader};
use crate::relay_e2ee::{begin_e2ee_session, E2eeClientHandshake, E2eeSession, HostKeypair, PayloadKind};
use crate::remote::protocol::{self, Authority, AUTH_RELAY, PROTOCOL};
use crate::remote::server::{Peer, WorkspaceRpc};
use crate::sink::BroadcastSink;
use crate::pty::Terminals;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Deterministic mock CLI launcher that binds a private remote loopback
/// HTTP listener on `127.0.0.1:0` and records the exact request path + query
/// delivered to it by `AuthRelayService`.
struct MockLoopbackCliLauncher {
    received_target: Arc<Mutex<Option<String>>>,
    remote_state: String,
    callback_path: String,
    phase: Arc<Mutex<RelayPhase>>,
}

struct MockCliHandle {
    phase: Arc<Mutex<RelayPhase>>,
}

impl RemoteCliHandle for MockCliHandle {
    fn phase(&self) -> RelayPhase {
        *self.phase.lock().unwrap()
    }

    fn cancel(&self) {
        *self.phase.lock().unwrap() = RelayPhase::Cancelled;
    }
}

impl RemoteCliLauncher for MockLoopbackCliLauncher {
    fn launch(&self, cli: RelayCli, _account_id: Option<&str>) -> Result<LaunchedRemoteCli> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(false)?;

        let received = self.received_target.clone();
        let phase_bg = self.phase.clone();
        std::thread::spawn(move || {
            let _ = listener.set_nonblocking(false);
            if let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                if let Ok((_method, target)) = read_http_request_line(&mut stream) {
                    *received.lock().unwrap() = Some(target);
                    *phase_bg.lock().unwrap() = RelayPhase::Completed;
                    let body = "ok";
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
            }
        });

        let host = cli.allowed_hosts()[0];
        let encoded_redirect = url::form_urlencoded::byte_serialize(
            format!("http://127.0.0.1:{port}{}", self.callback_path).as_bytes(),
        )
        .collect::<String>();
        let authorize_url = format!(
            "https://{host}/oauth/authorize?response_type=code&client_id=test-client&redirect_uri={encoded_redirect}&state={}",
            self.remote_state
        );

        Ok(LaunchedRemoteCli {
            flow: RelayFlow::OauthLoopback,
            authorize_url,
            local_port: Some(port),
            callback_path: Some(self.callback_path.clone()),
            remote_state: Some(self.remote_state.clone()),
            user_code: None,
            antigravity_flow_id: None,
            handle: Some(Box::new(MockCliHandle {
                phase: self.phase.clone(),
            })),
        })
    }
}

/// Encrypted client-to-server RPC helper exercising real `relay_e2ee` framing
/// over a mock `WorkspaceRpc` (`RemoteServer`).
struct MockE2eeRemoteClient {
    rpc: Arc<WorkspaceRpc>,
    peer: Arc<Peer>,
    client_e2ee: E2eeSession,
    host_e2ee: E2eeSession,
}

impl MockE2eeRemoteClient {
    async fn connect(rpc: Arc<WorkspaceRpc>, authority: Authority, want: &[&str]) -> Self {
        let host_kp = HostKeypair::generate();
        let host_id = host_kp.host_id();
        let client_hs = E2eeClientHandshake::new(&host_kp.public_key_b64(), "relay", Some(&host_id))
            .expect("client E2EE handshake must init");
        let (ready, host_e2ee) =
            begin_e2ee_session(&host_kp, client_hs.hello().clone(), "relay", Some(&host_id))
                .expect("host E2EE handshake must succeed");
        let ready_json = serde_json::to_string(&ready).unwrap();
        let client_e2ee = client_hs
            .accept_ready(&ready_json)
            .expect("client must accept host E2EE ready");

        let (peer, _events) = Peer::new("desktop-e2ee-test".into(), authority);
        let mut client = Self {
            rpc,
            peer,
            client_e2ee,
            host_e2ee,
        };
        let hello = client
            .call(
                "rpc.hello",
                json!({ "protocol": PROTOCOL, "want": want }),
            )
            .await
            .expect("rpc.hello over E2EE must succeed");
        assert!(hello["capabilities"].is_array());
        client
    }

    async fn call(&mut self, method: &str, params: Value) -> std::result::Result<Value, (String, String)> {
        let req_bytes = serde_json::to_vec(&json!({
            "id": "e2ee-req-1",
            "method": method,
            "params": params,
        }))
        .unwrap();
        // Desktop seals request over E2EE channel.
        let sealed_req = self.client_e2ee.seal(&req_bytes, PayloadKind::Text).unwrap();
        // Remote server opens E2EE frame and dispatches through WorkspaceRpc.
        let opened_req = self.host_e2ee.open(&sealed_req, PayloadKind::Text).unwrap();
        let req_val: Value = serde_json::from_slice(&opened_req).unwrap();
        let resp_val = self.rpc.handle(&self.peer, &req_val).await;
        // Remote server seals response over E2EE channel.
        let resp_bytes = serde_json::to_vec(&resp_val).unwrap();
        let sealed_resp = self.host_e2ee.seal(&resp_bytes, PayloadKind::Text).unwrap();
        // Desktop opens E2EE response frame.
        let opened_resp = self.client_e2ee.open(&sealed_resp, PayloadKind::Text).unwrap();
        let decoded: Value = serde_json::from_slice(&opened_resp).unwrap();
        if decoded["ok"] == true {
            Ok(decoded["result"].clone())
        } else {
            Err((
                decoded["error"]["code"].as_str().unwrap_or("internal").to_string(),
                decoded["error"]["message"].as_str().unwrap_or("").to_string(),
            ))
        }
    }
}

#[test]
fn supports_all_seven_clis_and_enforces_https_host_allowlist() {
    for cli in RelayCli::ALL {
        assert_eq!(RelayCli::parse(cli.id()), Some(cli));
        let host = cli.allowed_hosts()[0];
        let ok_url = format!("https://{host}/oauth/authorize?response_type=code&state=s1");
        assert!(cli.allowed_authorize_url(&ok_url));
        // Reject HTTP, embedded creds, fragments, and non-allowlisted hosts.
        assert!(!cli.allowed_authorize_url(&format!("http://{host}/oauth/authorize")));
        assert!(!cli.allowed_authorize_url(&format!("https://user:pass@{host}/oauth/authorize")));
        assert!(!cli.allowed_authorize_url(&format!("https://{host}/oauth/authorize#frag")));
        assert!(!cli.allowed_authorize_url("https://evil.example/oauth/authorize"));
    }
    assert_eq!(RelayCli::ALL.len(), 7);
}

#[test]
fn state_swap_rejects_csrf_mismatch_wrong_path_bad_issuer_expired_and_replay() {
    let start = Instant::now();
    let raw_url = "https://claude.ai/oauth/authorize?response_type=code&client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Foauth%2Fcallback&state=remote_origin_state";
    let mut session = StateSwapSession::new(
        "attempt-1".into(),
        RelayCli::Claude,
        raw_url,
        "/oauth/callback",
        "remote_origin_state",
        51234,
        Duration::from_secs(60),
        start,
    )
    .expect("state-swap session must initialize");

    // Browser URL must use desktop-owned state and desktop's local port, NEVER remote state or port.
    let browser_url = session.browser_authorize_url().to_string();
    assert!(!browser_url.contains("remote_origin_state"));
    assert!(!browser_url.contains("41234"));
    assert!(browser_url.contains("51234"));
    let desktop_state = session.desktop_state().to_string();
    assert_ne!(desktop_state, "remote_origin_state");

    // 1. Non-GET method rejected.
    assert_eq!(
        session.verify_callback("POST", &format!("/oauth/callback?code=c1&state={desktop_state}"), start),
        Err(CallbackRejection::InvalidMethod)
    );

    // 2. Wrong callback path rejected.
    assert_eq!(
        session.verify_callback("GET", &format!("/wrong?code=c1&state={desktop_state}"), start),
        Err(CallbackRejection::WrongPath)
    );
    assert_eq!(
        session.verify_callback("GET", &format!("/oauth/callback/extra?code=c1&state={desktop_state}"), start),
        Err(CallbackRejection::WrongPath)
    );

    // 3. CSRF state mismatch rejected (wrong state, remote state instead of desktop state, missing state).
    assert_eq!(
        session.verify_callback("GET", "/oauth/callback?code=c1&state=wrong_state", start),
        Err(CallbackRejection::CsrfStateMismatch)
    );
    assert_eq!(
        session.verify_callback("GET", "/oauth/callback?code=c1&state=remote_origin_state", start),
        Err(CallbackRejection::CsrfStateMismatch)
    );
    assert_eq!(
        session.verify_callback("GET", "/oauth/callback?code=c1", start),
        Err(CallbackRejection::CsrfStateMismatch)
    );

    // 4. Invalid RFC 9207 issuer rejected.
    assert_eq!(
        session.verify_callback(
            "GET",
            &format!("/oauth/callback?code=c1&state={desktop_state}&iss=https%3A%2F%2Fevil.example"),
            start
        ),
        Err(CallbackRejection::InvalidIssuer)
    );

    // 5. Expired callback rejected when past TTL.
    assert_eq!(
        session.verify_callback(
            "GET",
            &format!("/oauth/callback?code=c1&state={desktop_state}"),
            start + Duration::from_secs(61)
        ),
        Err(CallbackRejection::Expired)
    );

    // 6. Valid callback within TTL accepted, restoring original remote state.
    let validated = session
        .verify_callback(
            "GET",
            &format!("/oauth/callback?code=valid_code_123&state={desktop_state}&iss=https%3A%2F%2Fclaude.ai"),
            start + Duration::from_secs(5),
        )
        .expect("valid callback must be accepted");
    assert_eq!(validated.attempt_id, "attempt-1");
    assert_eq!(validated.callback_path, "/oauth/callback");
    assert_eq!(validated.restored_state.as_deref(), Some("remote_origin_state"));
    assert!(validated.query.iter().any(|(k, v)| k == "code" && v == "valid_code_123"));
    assert!(validated.query.iter().any(|(k, v)| k == "state" && v == "remote_origin_state"));
    assert!(!validated.query.iter().any(|(_, v)| v == &desktop_state));

    // 7. Replayed callback strictly rejected (single-use).
    assert_eq!(
        session.verify_callback(
            "GET",
            &format!("/oauth/callback?code=valid_code_123&state={desktop_state}"),
            start + Duration::from_secs(6)
        ),
        Err(CallbackRejection::Replayed)
    );
}

#[test]
fn ephemeral_tmpfs_grant_strips_refresh_tokens_and_enforces_anti_rollback_epoch() {
    let tmp = tempfile::tempdir().unwrap();
    let store = EphemeralGrantStore::new("ws-ssh-pair-1".into(), 42, Some(tmp.path().to_path_buf()));
    let info = store.key_info();
    assert_eq!(info.v, 1);
    assert_eq!(info.alg, cloud_grants::ALG);
    assert!(info.tmpfs_available);

    let now = now_ms();
    // Mint with refresh fields intentionally present in raw_material — mint must strip them!
    let sealed_v1 = mint_sealed_ephemeral_grant(
        &info.grant_public_key_b64,
        &info.workspace_id,
        info.runtime_generation,
        RelayCli::Claude,
        "cred-desktop-local",
        1,
        300,
        &json!({
            "accessToken": "acc_ephemeral_1",
            "refreshToken": "ref_long_lived_must_never_reach_remote",
            "nested": {
                "refresh_token": "nested_ref_must_never_reach_remote",
                "CLAUDE_CODE_OAUTH_REFRESH_TOKEN": "env_ref_must_never_reach_remote"
            }
        }),
        now,
    )
    .expect("sealed ephemeral grant must mint");

    let applied = store
        .apply_sealed_grant(&sealed_v1, now + 1000)
        .expect("epoch 1 Claude grant must apply in memory");
    assert_eq!(applied.provider, "claude");
    assert_eq!(applied.epoch, 1);
    // Claude ephemeral grants stay strictly in zeroized memory with zero files on disk/tmpfs.
    assert!(!applied.tmpfs_backed);
    assert!(store.active_tmpfs_path(RelayCli::Claude).is_none());

    // Anti-rollback: replaying epoch 1 must be rejected!
    let replay_err = store
        .apply_sealed_grant(&sealed_v1, now + 2000)
        .expect_err("replayed epoch 1 must be rejected");
    assert_eq!(replay_err.code, "conflict");

    // Epoch 2 succeeds and replaces epoch 1 cleanly.
    let sealed_v2 = mint_sealed_ephemeral_grant(
        &info.grant_public_key_b64,
        &info.workspace_id,
        info.runtime_generation,
        RelayCli::Claude,
        "cred-desktop-local",
        2,
        300,
        &json!({ "accessToken": "acc_ephemeral_2" }),
        now + 2000,
    )
    .unwrap();
    let applied_v2 = store.apply_sealed_grant(&sealed_v2, now + 3000).unwrap();
    assert_eq!(applied_v2.epoch, 2);

    // Anti-rollback: older epoch 1 after epoch 2 is strictly rejected!
    let rollback_err = store
        .apply_sealed_grant(&sealed_v1, now + 4000)
        .expect_err("rollback from epoch 2 to epoch 1 must be rejected");
    assert_eq!(rollback_err.code, "conflict");

    // Defense-in-depth: a hand-sealed grant carrying a refresh_token is rejected on apply!
    let recipient_raw = general_purpose::STANDARD.decode(&info.grant_public_key_b64).unwrap();
    let recipient_bytes: [u8; 32] = recipient_raw.try_into().unwrap();
    let bad_header = GrantHeader {
        workspace_id: info.workspace_id.clone(),
        provider: "claude".into(),
        credential_id: "cred-desktop-local".into(),
        key_thumbprint: info.key_thumbprint.clone(),
        epoch: 3,
        runtime_generation: info.runtime_generation,
        grant_id: "lent-bad-refresh".into(),
        issued_at: now + 4000,
        expires_at: now + 304_000,
    };
    let bad_plaintext = serde_json::to_vec(&json!({
        "v": 1,
        "provider": "claude",
        "material": { "accessToken": "acc_ok", "refresh_token": "forbidden_refresh" }
    }))
    .unwrap();
    let bad_sealed = cloud_grants::seal(&recipient_bytes, bad_header, &bad_plaintext).unwrap();
    let bad_err = store
        .apply_sealed_grant(&bad_sealed, now + 5000)
        .expect_err("grant containing refresh_token must be rejected");
    assert_eq!(bad_err.code, "invalid_params");

    // Revoke drops zeroized in-memory bytes.
    assert!(store.active_material_len(RelayCli::Claude).is_some());
    let revoked = store.revoke(RelayCli::Claude);
    assert!(revoked.revoked);
    assert!(store.active_material_len(RelayCli::Claude).is_none());

    // Codex grant requires id_token, writes Codex TokenData auth.json with empty refresh_token
    // into an immutable per-grant tmpfs file, and allocates an isolated managed CODEX_HOME.
    let missing_id_tok = mint_sealed_ephemeral_grant(
        &info.grant_public_key_b64,
        &info.workspace_id,
        info.runtime_generation,
        RelayCli::Codex,
        "cred-codex-local",
        1,
        300,
        &json!({ "accessToken": "acc_codex_only" }),
        now + 5000,
    )
    .unwrap();
    let missing_id_err = store
        .apply_sealed_grant(&missing_id_tok, now + 5500)
        .expect_err("Codex grant without idToken must be rejected");
    assert_eq!(missing_id_err.code, "invalid_params");

    let codex_v1 = mint_sealed_ephemeral_grant(
        &info.grant_public_key_b64,
        &info.workspace_id,
        info.runtime_generation,
        RelayCli::Codex,
        "cred-codex-local",
        1,
        300,
        &json!({
            "accessToken": "acc_codex_v1",
            "idToken": "id_codex_v1",
            "accountId": "acct_codex_1",
            "refreshToken": "ref_never_sent"
        }),
        now + 5000,
    )
    .unwrap();
    let codex_applied = store.apply_sealed_grant(&codex_v1, now + 5500).unwrap();
    assert!(codex_applied.tmpfs_backed);
    let codex_path = store.active_tmpfs_path(RelayCli::Codex).expect("Codex tmpfs path must exist");
    assert!(codex_path.starts_with(tmp.path()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file_mode = std::fs::metadata(&codex_path).unwrap().permissions().mode() & 0o777;
        let dir_mode = std::fs::metadata(codex_path.parent().unwrap()).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600);
        assert_eq!(dir_mode, 0o700);
    }
    let codex_disk: Value = serde_json::from_str(&std::fs::read_to_string(&codex_path).unwrap()).unwrap();
    assert_eq!(codex_disk["auth_mode"], "chatgpt");
    assert_eq!(codex_disk["tokens"]["access_token"], "acc_codex_v1");
    assert_eq!(codex_disk["tokens"]["id_token"], "id_codex_v1");
    assert_eq!(codex_disk["tokens"]["refresh_token"], "");
    assert_eq!(codex_disk["tokens"]["account_id"], "acct_codex_1");
    let lg = store.launch_grant_for("codex", None, now + 5600).expect("Codex launch grant");
    assert!(lg.isolated_codex_home.is_some());
    assert!(store.revoke(RelayCli::Codex).revoked);
    assert!(!codex_path.exists());

    // Without tmpfs available, Codex apply refuses persistent disk fallback.
    store.set_tmpfs_override(None, true);
    let sealed_v4 = mint_sealed_ephemeral_grant(
        &info.grant_public_key_b64,
        &info.workspace_id,
        info.runtime_generation,
        RelayCli::Codex,
        "cred-codex-local",
        2,
        300,
        &json!({ "accessToken": "acc_codex_only", "idToken": "id_codex_v2" }),
        now + 5000,
    )
    .unwrap();
    let no_tmpfs_err = store
        .apply_sealed_grant(&sealed_v4, now + 6000)
        .expect_err("must refuse when no tmpfs directory is available");
    assert_eq!(no_tmpfs_err.code, "unavailable");
}

#[test]
fn parses_ansi_colored_production_codex_device_code_prompt() {
    const COLORED_PROMPT: &str = "\nWelcome to Codex [v\u{1b}[90m0.153.4\u{1b}[0m]\n\u{1b}[90mOpenAI's command-line coding agent\u{1b}[0m\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   \u{1b}[94mhttps://auth.openai.com/codex/device\u{1b}[0m\n\n2. Enter this one-time code \u{1b}[90m(expires in 15 minutes)\u{1b}[0m\n   \u{1b}[94mWXYZ-12345\u{1b}[0m\n\n";
    let mut url = None;
    let mut code = None;
    for line in COLORED_PROMPT.lines() {
        if let Some(u) = extract_allowed_url(RelayCli::Codex, line) {
            url.get_or_insert(u);
        }
        if let Some(c) = extract_device_code(line) {
            code.get_or_insert(c);
        }
    }
    assert_eq!(url.as_deref(), Some("https://auth.openai.com/codex/device"));
    assert_eq!(code.as_deref(), Some("WXYZ-12345"));
}

#[tokio::test(flavor = "multi_thread")]
async fn e2ee_round_trip_auth_relay_and_ephemeral_grant_on_mock_remote_server() {
    let dir = tempfile::tempdir().unwrap();
    let root = crate::paths::canonicalize(dir.path()).unwrap().join("workspace");
    std::fs::create_dir(&root).unwrap();
    let tmpfs_dir = tempfile::tempdir().unwrap();

    let terminals = Arc::new(Terminals::new());
    let sink = Arc::new(BroadcastSink::new(64));
    let rpc = WorkspaceRpc::new(&root, 11, sink, terminals.clone(), None).unwrap();

    let received_target: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let mock_phase = Arc::new(Mutex::new(RelayPhase::Waiting));
    let launcher = Arc::new(MockLoopbackCliLauncher {
        received_target: received_target.clone(),
        remote_state: "remote_e2ee_state_777".into(),
        callback_path: "/oauth2/callback".into(),
        phase: mock_phase.clone(),
    });
    rpc.auth_relay.configure_for_tests(
        launcher,
        Duration::from_secs(120),
        Some(tmpfs_dir.path().to_path_buf()),
    );

    // 1. Participant authority cannot invoke auth-relay/1 methods.
    let mut participant = MockE2eeRemoteClient::connect(rpc.clone(), Authority::Participate, &[AUTH_RELAY]).await;
    let forbidden = participant
        .call("auth.relayStart", json!({ "cli": "claude" }))
        .await
        .expect_err("participate peer must be forbidden");
    assert_eq!(forbidden.0, "forbidden");

    // 2. Manager without auth-relay/1 negotiated gets capability_not_granted.
    let mut old_client = MockE2eeRemoteClient::connect(rpc.clone(), Authority::Manage, &["session/1"]).await;
    let not_granted = old_client
        .call("auth.relayStart", json!({ "cli": "claude" }))
        .await
        .expect_err("un-negotiated capability must fail");
    assert_eq!(not_granted.0, "capability_not_granted");

    // 3. Full E2EE Path A round-trip: remote auth.relayStart -> desktop state-swap loopback -> E2EE auth.relayCallback -> remote private loopback!
    let mut manager = MockE2eeRemoteClient::connect(rpc.clone(), Authority::Manage, &[AUTH_RELAY]).await;
    let start_val = manager
        .call("auth.relayStart", json!({ "cli": "claude" }))
        .await
        .expect("auth.relayStart must succeed over E2EE");
    let remote_start: RelayStartResponse = serde_json::from_value(start_val).unwrap();
    assert_eq!(remote_start.cli, "claude");
    assert_eq!(remote_start.flow, RelayFlow::OauthLoopback);
    assert_eq!(remote_start.callback_path.as_deref(), Some("/oauth2/callback"));
    assert_eq!(remote_start.remote_state.as_deref(), Some("remote_e2ee_state_777"));

    // Primary desktop binds its own one-shot loopback listener and swaps CSRF state.
    let (desktop_listener, desktop_port) = bind_loopback_listener().unwrap();
    let mut swap = StateSwapSession::new(
        remote_start.attempt_id.clone(),
        RelayCli::Claude,
        &remote_start.authorize_url,
        remote_start.callback_path.as_deref().unwrap(),
        remote_start.remote_state.as_deref().unwrap(),
        desktop_port,
        Duration::from_secs(60),
        Instant::now(),
    )
    .unwrap();
    let desktop_state = swap.desktop_state().to_string();

    // Serve desktop one-shot listener on a helper thread and simulate browser redirect.
    let desktop_handle = std::thread::spawn(move || {
        let (mut stream, _) = desktop_listener.accept().unwrap();
        handle_loopback_connection(&mut stream, &mut swap, Instant::now())
    });
    let browser_cb = format!("http://127.0.0.1:{desktop_port}/oauth2/callback?code=e2ee_code_999&state={desktop_state}");
    let resp = ureq::get(&browser_cb).call().unwrap();
    assert_eq!(resp.status(), 200);
    let validated = desktop_handle.join().unwrap().expect("desktop callback must validate");

    // Wrong callback path or wrong state on remote auth.relayCallback must be rejected before consumption.
    let mut bad_path = validated.clone();
    bad_path.callback_path = "/tampered".into();
    let err_path = manager
        .call("auth.relayCallback", serde_json::to_value(&bad_path).unwrap())
        .await
        .expect_err("wrong callback path must be rejected remotely");
    assert_eq!(err_path.0, "invalid_params");

    let mut bad_state = validated.clone();
    bad_state.restored_state = Some(desktop_state.clone());
    let err_state = manager
        .call("auth.relayCallback", serde_json::to_value(&bad_state).unwrap())
        .await
        .expect_err("wrong state must be rejected remotely");
    assert_eq!(err_state.0, "auth_failed");

    // Send ONLY the validated callback with restored remote_state over E2EE channel.
    let cb_res_val = manager
        .call("auth.relayCallback", serde_json::to_value(&validated).unwrap())
        .await
        .expect("validated callback must succeed over E2EE");
    let cb_res: RelayCallbackResult = serde_json::from_value(cb_res_val).unwrap();
    // With a live remote CLI handle, callback delivery stays `Relaying` until `auth.relayStatus` observes CLI completion.
    assert_eq!(cb_res.phase, RelayPhase::Relaying);
    assert_eq!(cb_res.status_code, Some(200));

    let done_status: RelayStatusResponse = serde_json::from_value(
        manager
            .call("auth.relayStatus", json!({ "attemptId": remote_start.attempt_id }))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(done_status.phase, RelayPhase::Completed);

    // Verify remote private loopback CLI received the exact code and original remote state (never desktop_state).
    let delivered = received_target.lock().unwrap().clone().expect("remote CLI must receive callback");
    assert!(delivered.starts_with("/oauth2/callback?"));
    assert!(delivered.contains("code=e2ee_code_999"));
    assert!(delivered.contains("state=remote_e2ee_state_777"));
    assert!(!delivered.contains(&desktop_state));

    // Replaying the same callback over E2EE must be rejected.
    let replay = manager
        .call("auth.relayCallback", serde_json::to_value(&validated).unwrap())
        .await
        .expect_err("replayed callback must be rejected");
    assert_eq!(replay.0, "conflict");

    // 4. Full E2EE Path B round-trip: auth.grantKey -> mint stripped sealed grant -> auth.grantApply -> anti-rollback -> auth.grantRevoke.
    let key_val = manager
        .call("auth.grantKey", json!({}))
        .await
        .expect("auth.grantKey must succeed over E2EE");
    let key_info: AuthGrantKeyInfo = serde_json::from_value(key_val).unwrap();
    assert!(key_info.tmpfs_available);

    let now = now_ms();
    let sealed = mint_sealed_ephemeral_grant(
        &key_info.grant_public_key_b64,
        &key_info.workspace_id,
        key_info.runtime_generation,
        RelayCli::Codex,
        "cred-e2ee-codex",
        1,
        300,
        &json!({
            "accessToken": "codex_ephemeral_access",
            "idToken": "codex_ephemeral_id_token",
            "accountId": "acct_e2ee_codex",
            "refreshToken": "codex_refresh_stripped"
        }),
        now,
    )
    .unwrap();

    let applied_val = manager
        .call("auth.grantApply", json!({ "grant": sealed }))
        .await
        .expect("auth.grantApply must succeed over E2EE");
    let applied: AppliedGrantSummary = serde_json::from_value(applied_val).unwrap();
    assert_eq!(applied.provider, "codex");
    assert_eq!(applied.epoch, 1);
    assert!(applied.tmpfs_backed);

    let tmpfs_file = rpc.auth_relay.grant_store().active_tmpfs_path(RelayCli::Codex).unwrap();
    let disk = std::fs::read_to_string(&tmpfs_file).unwrap();
    let disk_json: Value = serde_json::from_str(&disk).unwrap();
    assert_eq!(disk_json["auth_mode"], "chatgpt");
    assert_eq!(disk_json["tokens"]["access_token"], "codex_ephemeral_access");
    assert_eq!(disk_json["tokens"]["id_token"], "codex_ephemeral_id_token");
    assert_eq!(disk_json["tokens"]["refresh_token"], "");
    assert_eq!(disk_json["tokens"]["account_id"], "acct_e2ee_codex");
    assert!(!disk.contains("codex_refresh_stripped"));

    // Revoke over E2EE deletes tmpfs file.
    let revoked_val = manager
        .call("auth.grantRevoke", json!({ "provider": "codex" }))
        .await
        .expect("auth.grantRevoke must succeed over E2EE");
    let revoked: RevokedGrantSummary = serde_json::from_value(revoked_val).unwrap();
    assert!(revoked.revoked);
    assert!(!tmpfs_file.exists());

    // Protocol verification: auth-relay/1 is served on both workspace and machine modes.
    assert!(protocol::served(true).contains(&AUTH_RELAY));
    assert!(protocol::served(false).contains(&AUTH_RELAY));

    terminals.kill_all();
}
