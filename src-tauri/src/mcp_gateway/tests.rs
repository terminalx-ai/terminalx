use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::mcp_gateway::approval::{
    AdditionDecision, ApprovalError, PendingAdditionProposal, PendingAdditionStatus,
    PendingAdditionStore, DEFAULT_MIN_ARM_MS,
};
use crate::mcp_gateway::pool::{
    OAuthTokenProvider, UpstreamHttpClient, UpstreamHttpResponse, UpstreamMcpPool,
    UpstreamServerSpec, UpstreamTransport,
};
use crate::mcp_gateway::security::{
    validate_host_header, validate_origin_headers, SecurityError, SessionTokenAuthority,
};
use crate::mcp_gateway::{register_workspace_rpc_handlers, LoopbackMcpGateway};
use crate::workspace_rpc_uds::{RpcRequestFrame, WorkspaceRpcDispatcher};

// ------------------------------------------------------------------ security tests

#[test]
fn hmac_session_tokens_verify_constant_time_reject_tamper_expiry_and_revocation() {
    let auth = SessionTokenAuthority::from_test_key([7u8; 32]);
    let t0 = 1_700_000_000_000u64;
    let issued = auth.issue_session_token("sess-alpha", 60_000, t0).unwrap();

    let header = format!("Bearer {}", issued.bearer_token);
    let verified = auth
        .verify_authorization_header(Some(&header), t0 + 1_000)
        .unwrap();
    assert_eq!(verified.session_id, "sess-alpha");
    assert_eq!(verified.token_id, issued.token_id);

    // Tampered signature byte is rejected.
    let mut tampered = issued.bearer_token.clone();
    let last = tampered.pop().unwrap();
    tampered.push(if last == 'A' { 'B' } else { 'A' });
    assert_eq!(
        auth.verify_token(&tampered, t0 + 1_000),
        Err(SecurityError::InvalidBearerToken)
    );

    // Missing or malformed Authorization header is rejected.
    assert_eq!(
        auth.verify_authorization_header(None, t0 + 1_000),
        Err(SecurityError::MissingBearerToken)
    );
    assert_eq!(
        auth.verify_authorization_header(Some("Basic dXNlcjpwYXNz"), t0 + 1_000),
        Err(SecurityError::MissingBearerToken)
    );

    // Expiry rejects cleanly.
    assert_eq!(
        auth.verify_token(&issued.bearer_token, t0 + 60_000),
        Err(SecurityError::ExpiredBearerToken)
    );

    // Revocation immediately invalidates an otherwise unexpired token.
    let issued2 = auth.issue_session_token("sess-beta", 60_000, t0).unwrap();
    assert_eq!(auth.revoke_session("sess-beta"), 1);
    assert_eq!(
        auth.verify_token(&issued2.bearer_token, t0 + 1_000),
        Err(SecurityError::RevokedBearerToken)
    );
}

#[test]
fn strict_host_and_origin_validation_blocks_dns_rebinding_and_browser_csrf() {
    let port = 49_152;
    // Allowed loopback hosts on exact port
    assert!(validate_host_header(Some("127.0.0.1:49152"), port).is_ok());
    assert!(validate_host_header(Some("[::1]:49152"), port).is_ok());
    assert!(validate_host_header(Some("localhost:49152"), port).is_ok());

    // Blocked DNS rebinding / mismatched ports / malformed hosts
    for bad_host in [
        None,
        Some(""),
        Some("127.0.0.1"),
        Some("127.0.0.1:49153"),
        Some("127.0.0.1.evil.test:49152"),
        Some("evil.localhost:49152"),
        Some("attacker.example:49152"),
        Some("0.0.0.0:49152"),
        Some("127.0.0.1@evil.com:49152"),
    ] {
        assert_eq!(
            validate_host_header(bad_host, port),
            Err(SecurityError::ForbiddenHost),
            "host {bad_host:?} must be rejected"
        );
    }

    // Native clients (no Origin, no Sec-Fetch-Site) are allowed.
    assert!(validate_origin_headers(None, None).is_ok());
    assert!(validate_origin_headers(None, Some("none")).is_ok());

    // Any browser Origin or cross-site/same-origin browser fetch is rejected.
    assert_eq!(
        validate_origin_headers(Some("https://evil.example"), None),
        Err(SecurityError::CrossOriginRejected)
    );
    assert_eq!(
        validate_origin_headers(Some("http://localhost:3000"), None),
        Err(SecurityError::CrossOriginRejected)
    );
    assert_eq!(
        validate_origin_headers(Some("null"), None),
        Err(SecurityError::CrossOriginRejected)
    );
    assert_eq!(
        validate_origin_headers(None, Some("cross-site")),
        Err(SecurityError::CrossOriginRejected)
    );
    assert_eq!(
        validate_origin_headers(None, Some("same-site")),
        Err(SecurityError::CrossOriginRejected)
    );
}

// ------------------------------------------------------------------ approval state machine tests

#[test]
fn pending_addition_enforces_400ms_min_arm_delay_and_allows_immediate_reject() {
    let store = PendingAdditionStore::default();
    assert_eq!(store.min_arm_ms(), DEFAULT_MIN_ARM_MS);
    assert_eq!(store.min_arm_ms(), 400);

    let t0 = 10_000u64;
    let pending = store
        .propose(
            PendingAdditionProposal {
                name: "github".into(),
                transport_kind: "http".into(),
                target: "https://mcp.github.example/v1".into(),
                requested_by_session: Some("sess-1".into()),
                source: Some("workspace-config".into()),
                ..Default::default()
            },
            t0,
        )
        .unwrap();
    assert_eq!(pending.status, PendingAdditionStatus::Pending);
    assert_eq!(pending.armed_at_ms, t0 + 400);
    assert_eq!(pending.remaining_arm_ms, 400);

    // Clickjacking attempt at t0 + 0ms and t0 + 399ms fails closed without consuming entry.
    assert_eq!(
        store.decide(&pending.approval_id, AdditionDecision::Approve, t0),
        Err(ApprovalError::ArmingDelayNotElapsed {
            remaining_ms: 400,
            min_arm_ms: 400,
        })
    );
    assert_eq!(
        store.decide(&pending.approval_id, AdditionDecision::Approve, t0 + 399),
        Err(ApprovalError::ArmingDelayNotElapsed {
            remaining_ms: 1,
            min_arm_ms: 400,
        })
    );
    assert_eq!(store.list_pending(t0 + 399).len(), 1);

    // At exactly t0 + 400ms approval succeeds!
    let approved = store
        .decide(&pending.approval_id, AdditionDecision::Approve, t0 + 400)
        .unwrap();
    assert_eq!(approved.status, PendingAdditionStatus::Approved);
    assert_eq!(approved.remaining_arm_ms, 0);

    // Replay on an already-resolved addition is rejected.
    assert_eq!(
        store.decide(&pending.approval_id, AdditionDecision::Approve, t0 + 500),
        Err(ApprovalError::AlreadyResolved(PendingAdditionStatus::Approved))
    );

    // Rejection is allowed immediately at t0 + 0ms.
    let second = store
        .propose(
            PendingAdditionProposal {
                name: "untrusted".into(),
                transport_kind: "stdio".into(),
                target: "npx untrusted-mcp".into(),
                requested_by_session: None,
                source: None,
                ..Default::default()
            },
            t0,
        )
        .unwrap();
    let rejected = store
        .decide(&second.approval_id, AdditionDecision::Reject, t0)
        .unwrap();
    assert_eq!(rejected.status, PendingAdditionStatus::Rejected);
}

// ------------------------------------------------------------------ shared pool & OAuth refresh tests

struct MockOAuth {
    tokens: Mutex<Vec<String>>,
    force_refreshes: AtomicUsize,
}

impl OAuthTokenProvider for MockOAuth {
    fn resolve_token(
        &self,
        _registry_id: &str,
        _destination_url: &str,
        force_refresh: bool,
    ) -> Result<Option<String>> {
        let mut guard = self.tokens.lock().unwrap();
        if force_refresh {
            self.force_refreshes.fetch_add(1, Ordering::SeqCst);
            if guard.len() > 1 {
                guard.remove(0);
            }
        }
        Ok(guard.first().cloned())
    }
}

type CapturedHttpCall = (String, Vec<(String, String)>);

struct MockHttp {
    calls: Mutex<Vec<CapturedHttpCall>>,
}

impl UpstreamHttpClient for MockHttp {
    fn post_json(
        &self,
        url: &str,
        headers: &[(String, String)],
        _body: &[u8],
    ) -> Result<UpstreamHttpResponse> {
        self.calls
            .lock()
            .unwrap()
            .push((url.to_string(), headers.to_vec()));
        let auth = headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("authorization"))
            .map(|(_, v)| v.as_str());
        if auth == Some("Bearer stale-token") {
            return Ok(UpstreamHttpResponse {
                status: 401,
                content_type: Some("application/json".into()),
                body: br#"{"error":"expired"}"#.to_vec(),
            });
        }
        Ok(UpstreamHttpResponse {
            status: 200,
            content_type: Some("text/event-stream".into()),
            body: b"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"tools\":[\"search\"]}}\n\n"
                .to_vec(),
        })
    }
}

#[test]
fn pooled_http_sse_upstream_performs_centralized_oauth_refresh_on_401() {
    let oauth = Arc::new(MockOAuth {
        tokens: Mutex::new(vec!["stale-token".into(), "fresh-token".into()]),
        force_refreshes: AtomicUsize::new(0),
    });
    let http = Arc::new(MockHttp {
        calls: Mutex::new(Vec::new()),
    });
    let pool = UpstreamMcpPool::new(Duration::from_secs(30), http.clone(), oauth.clone());

    pool.register_server(UpstreamServerSpec {
        server_id: "linear".into(),
        name: "Linear".into(),
        transport: UpstreamTransport::Sse {
            url: "https://mcp.linear.example/sse".into(),
            headers: BTreeMap::new(),
        },
        registry_server_id: Some("local/linear-1".into()),
    })
    .unwrap();

    let reply = pool
        .forward_json_rpc(
            "linear",
            "sess-1",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            Instant::now(),
        )
        .unwrap();
    assert_eq!(reply["result"]["tools"][0], "search");
    assert_eq!(oauth.force_refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(pool.stats().oauth_refresh_retries, 1);
    assert_eq!(http.calls.lock().unwrap().len(), 2);
}

#[cfg(unix)]
#[test]
fn pooled_stdio_upstream_multiplexes_two_sessions_on_single_process_and_reaps_when_idle() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("mock-mcp-stdio.sh");
    std::fs::write(
        &script,
        r#"#!/bin/sh
while IFS= read -r line; do
  req_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  printf '{"jsonrpc":"2.0","id":%s,"result":{"pid":%s}}\n' "$req_id" "$$"
done
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let pool = UpstreamMcpPool::new(
        Duration::from_secs(10),
        Arc::new(MockHttp {
            calls: Mutex::new(Vec::new()),
        }),
        Arc::new(MockOAuth {
            tokens: Mutex::new(Vec::new()),
            force_refreshes: AtomicUsize::new(0),
        }),
    );

    pool.register_server(UpstreamServerSpec {
        server_id: "echo-stdio".into(),
        name: "Echo Stdio".into(),
        transport: UpstreamTransport::Stdio {
            command: script.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        },
        registry_server_id: None,
    })
    .unwrap();

    let t0 = Instant::now();
    let r1 = pool
        .forward_json_rpc(
            "echo-stdio",
            "sess-a",
            json!({ "jsonrpc": "2.0", "id": "client-a-1", "method": "ping" }),
            t0,
        )
        .unwrap();
    let r2 = pool
        .forward_json_rpc(
            "echo-stdio",
            "sess-b",
            json!({ "jsonrpc": "2.0", "id": "client-b-1", "method": "ping" }),
            t0 + Duration::from_secs(1),
        )
        .unwrap();

    // Both sessions received their original client IDs back AND hit the exact same PID!
    assert_eq!(r1["id"], "client-a-1");
    assert_eq!(r2["id"], "client-b-1");
    assert_eq!(r1["result"]["pid"], r2["result"]["pid"]);
    assert_eq!(pool.stats().stdio_spawns, 1);
    assert_eq!(pool.stats().total_session_leases, 2);

    let pid = r1["result"]["pid"].as_u64().unwrap() as i32;

    // Release sess-a -> refcount drops to 1, still alive and NOT reaped.
    assert_eq!(pool.release("echo-stdio", "sess-a", t0 + Duration::from_secs(2)), 1);
    assert_eq!(pool.reap_idle_at(t0 + Duration::from_secs(20)), 0);

    // Release sess-b -> refcount hits 0; after 10s idle TTL, reaped cleanly.
    assert_eq!(pool.release("echo-stdio", "sess-b", t0 + Duration::from_secs(21)), 0);
    assert_eq!(pool.reap_idle_at(t0 + Duration::from_secs(30)), 0);
    assert_eq!(pool.reap_idle_at(t0 + Duration::from_secs(31)), 1);
    assert_eq!(pool.stats().live_stdio_processes, 0);

    let alive = unsafe { libc::kill(pid, 0) == 0 };
    assert!(!alive, "reaped pooled stdio process {pid} must not leak");
}

// ------------------------------------------------------------------ live loopback HTTP gateway + RPC tests

async fn send_raw_http(addr: std::net::SocketAddr, raw_request: &str) -> (u16, String) {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    stream.write_all(raw_request.as_bytes()).await.unwrap();
    stream.flush().await.unwrap();
    let mut buf = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(3), stream.read_to_end(&mut buf)).await;
    let response = String::from_utf8_lossy(&buf).into_owned();
    let status_code = response
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(0);
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default();
    (status_code, body)
}

#[tokio::test]
async fn live_loopback_gateway_enforces_host_origin_bearer_and_proxies_mcp_rpc() {
    let http = Arc::new(MockHttp {
        calls: Mutex::new(Vec::new()),
    });
    let oauth = Arc::new(MockOAuth {
        tokens: Mutex::new(vec!["valid-tok".into()]),
        force_refreshes: AtomicUsize::new(0),
    });
    let pool = Arc::new(UpstreamMcpPool::new(Duration::from_secs(30), http, oauth));
    pool.register_server(UpstreamServerSpec {
        server_id: "docs".into(),
        name: "Docs".into(),
        transport: UpstreamTransport::Http {
            url: "https://mcp.docs.example".into(),
            headers: BTreeMap::new(),
        },
        registry_server_id: Some("local/docs".into()),
    })
    .unwrap();

    let gateway = Arc::new(LoopbackMcpGateway::with_components(
        Arc::new(SessionTokenAuthority::new_random()),
        pool,
        Arc::new(PendingAdditionStore::default()),
    ));
    let addr = gateway.start().await.unwrap();
    assert!(addr.ip().is_loopback());

    let issued = gateway.issue_session_token("sess-live", None).unwrap();
    let port = addr.port();

    // 1. DNS-rebinding Host header -> 403 Forbidden
    let (status, _) = send_raw_http(
        addr,
        &format!(
            "GET /health HTTP/1.1\r\nHost: evil.example:{port}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            issued.bearer_token
        ),
    )
    .await;
    assert_eq!(status, 403);

    // 2. Cross-origin browser Origin header -> 403 Forbidden
    let (status, _) = send_raw_http(
        addr,
        &format!(
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.example\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            issued.bearer_token
        ),
    )
    .await;
    assert_eq!(status, 403);

    // 3. Missing bearer token -> 401 Unauthorized
    let (status, _) = send_raw_http(
        addr,
        &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    )
    .await;
    assert_eq!(status, 401);

    // 4. Valid loopback Host + no Origin + valid HMAC bearer token -> 200 OK & proxied JSON-RPC
    let payload = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
    let (status, body) = send_raw_http(
        addr,
        &format!(
            "POST /mcp/docs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            issued.bearer_token,
            payload.len(),
            payload
        ),
    )
    .await;
    assert_eq!(status, 200, "body: {body}");
    let parsed: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(parsed["result"]["tools"][0], "search");

    // 5. Workspace RPC dispatcher integration (propose + premature approve rejected by 400ms guard)
    let dispatcher = WorkspaceRpcDispatcher::with_defaults("ws-mcp-test");
    register_workspace_rpc_handlers(&dispatcher, Arc::clone(&gateway));

    let propose = dispatcher.dispatch(RpcRequestFrame {
        id: "rpc-1".into(),
        method: "mcpGateway.proposeAddition".into(),
        params: json!({
            "name": "sentry",
            "transportKind": "http",
            "target": "https://mcp.sentry.example",
        }),
        client_request_id: None,
    });
    assert!(propose.ok);
    let approval_id = propose.result.unwrap()["approvalId"]
        .as_str()
        .unwrap()
        .to_string();

    let premature = dispatcher.dispatch(RpcRequestFrame {
        id: "rpc-2".into(),
        method: "mcpGateway.decideAddition".into(),
        params: json!({
            "approvalId": approval_id,
            "decision": "approve",
        }),
        client_request_id: None,
    });
    assert!(!premature.ok);
    assert_eq!(
        premature.error.as_ref().unwrap().code,
        "arming_delay_not_elapsed"
    );

    gateway.shutdown();
}

// ------------------------------------------------------------------ regression tests (#2, #13, #14, #15, #16, #26, #27)

#[tokio::test]
async fn mcp_gateway_enforces_os_sandbox_mcp_allowlist_at_propose_register_and_dispatch() {
    use crate::os_sandbox::{SandboxEnforcement, SecurityProfile};

    let active_profile = Arc::new(Mutex::new({
        let mut p = SecurityProfile::workspace_network();
        p.enforcement = SandboxEnforcement::Enforce;
        p.allowed_mcp_servers = Some(vec!["allowed-docs".into()]);
        p
    }));
    let resolver_profile = Arc::clone(&active_profile);
    let resolver = Arc::new(move |_dir: Option<&std::path::Path>| {
        resolver_profile.lock().unwrap().clone()
    });

    let http = Arc::new(MockHttp {
        calls: Mutex::new(Vec::new()),
    });
    let oauth = Arc::new(MockOAuth {
        tokens: Mutex::new(vec!["valid-tok".into()]),
        force_refreshes: AtomicUsize::new(0),
    });
    let pool = Arc::new(UpstreamMcpPool::with_security_profile_resolver(
        Duration::from_secs(30),
        http,
        oauth,
        resolver,
    ));
    let gateway = Arc::new(LoopbackMcpGateway::with_components(
        Arc::new(SessionTokenAuthority::new_random()),
        pool,
        Arc::new(PendingAdditionStore::default()),
    ));

    // 1. Disallowed server rejected at propose_addition under Enforce.
    let denied_propose = gateway
        .propose_addition(PendingAdditionProposal {
            name: "blocked-mcp".into(),
            transport_kind: "http".into(),
            target: "https://mcp.blocked.example".into(),
            ..Default::default()
        })
        .unwrap_err();
    assert_eq!(denied_propose.code(), "mcp_server_policy_denied");
    assert!(denied_propose.to_string().starts_with("mcp_server_policy_denied:"));

    // 2. Disallowed server rejected at register_upstream under Enforce.
    let denied_register = gateway
        .register_upstream(UpstreamServerSpec {
            server_id: "blocked-mcp".into(),
            name: "blocked-mcp".into(),
            transport: UpstreamTransport::Http {
                url: "https://mcp.blocked.example".into(),
                headers: BTreeMap::new(),
            },
            registry_server_id: None,
        })
        .unwrap_err();
    assert!(denied_register.to_string().contains("mcp_server_policy_denied"));

    // 3. Allowed server registers and dispatches cleanly.
    gateway
        .register_upstream(UpstreamServerSpec {
            server_id: "allowed-docs".into(),
            name: "allowed-docs".into(),
            transport: UpstreamTransport::Http {
                url: "https://mcp.allowed.example".into(),
                headers: BTreeMap::new(),
            },
            registry_server_id: None,
        })
        .unwrap();

    let addr = gateway.start().await.unwrap();
    let issued = gateway.issue_session_token("sess-policy", None).unwrap();
    let port = addr.port();
    let payload = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;

    let (status, _) = send_raw_http(
        addr,
        &format!(
            "POST /mcp/allowed-docs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            issued.bearer_token,
            payload.len(),
            payload
        ),
    )
    .await;
    assert_eq!(status, 200);

    // 4. Tightening the active security profile blocks dispatch to previously-registered server (403).
    active_profile.lock().unwrap().allowed_mcp_servers = Some(vec!["other-only".into()]);
    let (status_denied, body_denied) = send_raw_http(
        addr,
        &format!(
            "POST /mcp/allowed-docs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            issued.bearer_token,
            payload.len(),
            payload
        ),
    )
    .await;
    assert_eq!(status_denied, 403, "body: {body_denied}");
    let parsed: Value = serde_json::from_str(&body_denied).unwrap();
    assert_eq!(parsed["error"]["code"], "mcp_server_policy_denied");

    // 5. Switching enforcement to Warn allows dispatch with diagnostic warning.
    active_profile.lock().unwrap().enforcement = SandboxEnforcement::Warn;
    let (status_warn, _) = send_raw_http(
        addr,
        &format!(
            "POST /mcp/allowed-docs HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            issued.bearer_token,
            payload.len(),
            payload
        ),
    )
    .await;
    assert_eq!(status_warn, 200);

    gateway.shutdown();
}

#[tokio::test]
async fn approved_pending_addition_auto_registers_and_becomes_immediately_usable() {
    let http = Arc::new(MockHttp {
        calls: Mutex::new(Vec::new()),
    });
    let oauth = Arc::new(MockOAuth {
        tokens: Mutex::new(Vec::new()),
        force_refreshes: AtomicUsize::new(0),
    });
    let pool = Arc::new(UpstreamMcpPool::new(Duration::from_secs(30), http, oauth));
    let gateway = Arc::new(LoopbackMcpGateway::with_components(
        Arc::new(SessionTokenAuthority::new_random()),
        pool,
        Arc::new(PendingAdditionStore::default()),
    ));

    let view = gateway
        .propose_addition(PendingAdditionProposal {
            name: "stripe".into(),
            transport_kind: "http".into(),
            target: "https://mcp.stripe.example/v1".into(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(view.server_id, "stripe");
    assert!(!gateway.pool().has_server("stripe"));

    // Approve once the 400ms arming delay has elapsed.
    let approved = gateway
        .decide_addition_at(&view.approval_id, AdditionDecision::Approve, view.armed_at_ms)
        .unwrap();
    assert_eq!(approved.status, PendingAdditionStatus::Approved);
    assert!(gateway.pool().has_server("stripe"));

    // Gateway immediately proxies requests to the newly approved upstream!
    let addr = gateway.start().await.unwrap();
    let issued = gateway.issue_session_token("sess-approved", None).unwrap();
    let port = addr.port();
    let payload = r#"{"jsonrpc":"2.0","id":7,"method":"tools/list"}"#;
    let (status, body) = send_raw_http(
        addr,
        &format!(
            "POST /mcp/stripe HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            issued.bearer_token,
            payload.len(),
            payload
        ),
    )
    .await;
    assert_eq!(status, 200, "body: {body}");
    let parsed: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(parsed["id"], 7);
    assert_eq!(parsed["result"]["tools"][0], "search");

    // register_configured_upstreams skips existing IDs without clobbering.
    let added = gateway.register_configured_upstreams(vec![
        UpstreamServerSpec {
            server_id: "stripe".into(),
            name: "stripe".into(),
            transport: UpstreamTransport::Http {
                url: "https://other.example".into(),
                headers: BTreeMap::new(),
            },
            registry_server_id: None,
        },
        UpstreamServerSpec {
            server_id: "notion".into(),
            name: "notion".into(),
            transport: UpstreamTransport::Http {
                url: "https://mcp.notion.example".into(),
                headers: BTreeMap::new(),
            },
            registry_server_id: None,
        },
    ]);
    assert_eq!(added, 1);
    assert!(gateway.pool().has_server("notion"));

    gateway.shutdown();
}

#[test]
fn approval_error_prefixes_and_terminal_record_pruning_and_cap() {
    let store = PendingAdditionStore::with_limits(400, 1_000, 2_000, 64);
    let t0 = 10_000u64;

    // 1. Machine-readable error prefixes for not_armed_yet, proposal_expired, proposal_already_resolved, proposal_not_found.
    let p1 = store
        .propose(
            PendingAdditionProposal {
                name: "srv-expire".into(),
                transport_kind: "http".into(),
                target: "https://mcp.expire.example".into(),
                ..Default::default()
            },
            t0,
        )
        .unwrap();

    let not_armed = store
        .decide(&p1.approval_id, AdditionDecision::Approve, t0 + 100)
        .unwrap_err();
    assert!(not_armed.to_string().starts_with("not_armed_yet:"));

    let expired = store
        .decide(&p1.approval_id, AdditionDecision::Reject, t0 + 1_500)
        .unwrap_err();
    assert_eq!(expired, ApprovalError::Expired);
    assert_eq!(expired.code(), "proposal_expired");
    assert!(expired.to_string().starts_with("proposal_expired:"));

    let missing = store
        .decide("mcp-add-does-not-exist", AdditionDecision::Reject, t0 + 1_500)
        .unwrap_err();
    assert_eq!(missing.code(), "proposal_not_found");
    assert!(missing.to_string().starts_with("proposal_not_found:"));

    let p2 = store
        .propose(
            PendingAdditionProposal {
                name: "srv-done".into(),
                transport_kind: "http".into(),
                target: "https://mcp.done.example".into(),
                ..Default::default()
            },
            t0 + 1_500,
        )
        .unwrap();
    store
        .decide(&p2.approval_id, AdditionDecision::Reject, t0 + 1_500)
        .unwrap();
    let already = store
        .decide(&p2.approval_id, AdditionDecision::Reject, t0 + 1_600)
        .unwrap_err();
    assert_eq!(already.code(), "proposal_already_resolved");
    assert!(already.to_string().starts_with("proposal_already_resolved:"));

    // 2. Past retention window (resolved_retention_ms = 2_000), terminal records are pruned.
    let pruned = store.prune(t0 + 4_000);
    assert!(pruned >= 2);
    assert_eq!(store.total_record_count(), 0);

    // 3. Hard total record cap bounds memory even within the retention window.
    let base = t0 + 5_000;
    for i in 0..80 {
        let p = store
            .propose(
                PendingAdditionProposal {
                    name: format!("srv-{i}"),
                    transport_kind: "http".into(),
                    target: format!("https://mcp.s{i}.example"),
                    ..Default::default()
                },
                base + i as u64,
            )
            .unwrap();
        store
            .decide(&p.approval_id, AdditionDecision::Reject, base + i as u64)
            .unwrap();
    }
    assert!(
        store.total_record_count() <= 64,
        "total records {} must stay <= hard cap 64",
        store.total_record_count()
    );
}

#[test]
fn failed_spawn_and_connect_roll_back_leases_and_cleanup_reaps_expired_sessions() {
    struct FailingHttp;
    impl UpstreamHttpClient for FailingHttp {
        fn post_json(
            &self,
            _url: &str,
            _headers: &[(String, String)],
            _body: &[u8],
        ) -> Result<UpstreamHttpResponse> {
            anyhow::bail!("connection refused")
        }
    }

    let pool = Arc::new(UpstreamMcpPool::new(
        Duration::from_secs(5),
        Arc::new(FailingHttp),
        Arc::new(MockOAuth {
            tokens: Mutex::new(Vec::new()),
            force_refreshes: AtomicUsize::new(0),
        }),
    ));

    // 1. Failing stdio spawn rolls back session lease.
    pool.register_server(UpstreamServerSpec {
        server_id: "broken-stdio".into(),
        name: "Broken Stdio".into(),
        transport: UpstreamTransport::Stdio {
            command: "/nonexistent/terminalx-mcp-binary-that-does-not-exist".into(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        },
        registry_server_id: None,
    })
    .unwrap();

    let t0 = Instant::now();
    assert!(pool.acquire("broken-stdio", "sess-1", t0).is_err());
    assert_eq!(pool.stats().total_session_leases, 0);

    // 2. Failing initial HTTP connect rolls back session lease.
    pool.register_server(UpstreamServerSpec {
        server_id: "broken-http".into(),
        name: "Broken HTTP".into(),
        transport: UpstreamTransport::Http {
            url: "https://mcp.down.example".into(),
            headers: BTreeMap::new(),
        },
        registry_server_id: None,
    })
    .unwrap();
    assert!(pool
        .forward_json_rpc(
            "broken-http",
            "sess-2",
            json!({"jsonrpc":"2.0","id":1,"method":"ping"}),
            t0
        )
        .is_err());
    assert_eq!(pool.stats().total_session_leases, 0);

    // 3. reap_expired_tokens only returns sessions with zero remaining active tokens
    //    and run_cleanup_tick releases their leases!
    let auth = Arc::new(SessionTokenAuthority::from_test_key([9u8; 32]));
    let gateway = LoopbackMcpGateway::with_components(
        Arc::clone(&auth),
        Arc::clone(&pool),
        Arc::new(PendingAdditionStore::default()),
    );

    let now_ms = 1_000_000u64;
    let _tok_a1 = auth.issue_session_token("sess-a", 1_000, now_ms).unwrap();
    let _tok_a2 = auth.issue_session_token("sess-a", 5_000, now_ms).unwrap();
    let _tok_b = auth.issue_session_token("sess-b", 1_000, now_ms).unwrap();

    // Manually acquire leases on broken-http for sess-a and sess-b.
    pool.acquire("broken-http", "sess-a", t0).unwrap();
    pool.acquire("broken-http", "sess-b", t0).unwrap();
    assert_eq!(pool.stats().total_session_leases, 2);

    // At now_ms + 1_000: sess-b's only token expired (lease released!), while sess-a still has tok_a2.
    let (released, _) = gateway.run_cleanup_tick(now_ms + 1_000, t0 + Duration::from_secs(1));
    assert_eq!(released, 1);
    assert_eq!(pool.stats().total_session_leases, 1);

    // At now_ms + 5_000: sess-a's second token expires -> lease released!
    let (released2, _) = gateway.run_cleanup_tick(now_ms + 5_000, t0 + Duration::from_secs(5));
    assert_eq!(released2, 1);
    assert_eq!(pool.stats().total_session_leases, 0);
}

#[cfg(unix)]
#[test]
fn pooled_stdio_isolates_cancellations_by_session_and_rewrites_request_id() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let log_file = dir.path().join("upstream-seen.log");
    let script = dir.path().join("mock-cancel-mcp.sh");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
LOG="{}"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$LOG"
  case "$line" in
    *'"method":"slow_op"'*)
      req_id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      # Wait until a matching cancellation for this wire req_id arrives
      while IFS= read -r next; do
        printf '%s\n' "$next" >> "$LOG"
        case "$next" in
          *'"method":"notifications/cancelled"'*'"requestId":'"$req_id"*)
            printf '{{"jsonrpc":"2.0","id":%s,"result":{{"cancelledWireId":%s}}}}\n' "$req_id" "$req_id"
            break
            ;;
        esac
      done
      ;;
  esac
done
"#,
            log_file.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let pool = Arc::new(UpstreamMcpPool::new(
        Duration::from_secs(30),
        Arc::new(MockHttp {
            calls: Mutex::new(Vec::new()),
        }),
        Arc::new(MockOAuth {
            tokens: Mutex::new(Vec::new()),
            force_refreshes: AtomicUsize::new(0),
        }),
    ));
    pool.register_server(UpstreamServerSpec {
        server_id: "cancel-stdio".into(),
        name: "Cancel Stdio".into(),
        transport: UpstreamTransport::Stdio {
            command: script.to_string_lossy().into_owned(),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        },
        registry_server_id: None,
    })
    .unwrap();

    let pool_bg = Arc::clone(&pool);
    let slow_handle = std::thread::spawn(move || {
        pool_bg
            .forward_json_rpc(
                "cancel-stdio",
                "sess-a",
                json!({ "jsonrpc": "2.0", "id": "client-req-1", "method": "slow_op" }),
                Instant::now(),
            )
            .unwrap()
    });

    // Wait until slow_op is written to the upstream log.
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if std::fs::read_to_string(&log_file)
            .unwrap_or_default()
            .contains("slow_op")
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }

    // Cross-session cancellation from sess-b (trying both client ID and guessed wire ID 1) MUST be dropped!
    pool.forward_json_rpc(
        "cancel-stdio",
        "sess-b",
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": "client-req-1", "reason": "hijack-client-id" }
        }),
        Instant::now(),
    )
    .unwrap();
    pool.forward_json_rpc(
        "cancel-stdio",
        "sess-b",
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": 1, "reason": "hijack-wire-id" }
        }),
        Instant::now(),
    )
    .unwrap();

    std::thread::sleep(Duration::from_millis(50));
    let seen_before = std::fs::read_to_string(&log_file).unwrap_or_default();
    assert!(
        !seen_before.contains("notifications/cancelled"),
        "cross-session cancellation must never reach upstream: {seen_before}"
    );

    // Legitimate cancellation from sess-a is rewritten to wire ID 1 and unblocks slow_op!
    pool.forward_json_rpc(
        "cancel-stdio",
        "sess-a",
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": "client-req-1", "reason": "owner-cancel" }
        }),
        Instant::now(),
    )
    .unwrap();

    let reply = slow_handle.join().unwrap();
    assert_eq!(reply["id"], "client-req-1");
    assert_eq!(reply["result"]["cancelledWireId"], 1);

    // After completion, in-flight mapping is cleaned up so repeat cancel is dropped.
    let seen_after_complete = std::fs::read_to_string(&log_file).unwrap_or_default();
    let cancel_count_before = seen_after_complete
        .matches("notifications/cancelled")
        .count();
    pool.forward_json_rpc(
        "cancel-stdio",
        "sess-a",
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/cancelled",
            "params": { "requestId": "client-req-1", "reason": "post-completion" }
        }),
        Instant::now(),
    )
    .unwrap();
    std::thread::sleep(Duration::from_millis(30));
    let seen_final = std::fs::read_to_string(&log_file).unwrap_or_default();
    assert_eq!(
        seen_final.matches("notifications/cancelled").count(),
        cancel_count_before
    );

    pool.shutdown_sync(Duration::from_millis(200));
}

#[test]
fn bodyless_http_202_204_and_empty_200_notification_responses_succeed() {
    struct StatusMockHttp {
        responses: Mutex<Vec<UpstreamHttpResponse>>,
        bodies: Mutex<Vec<Value>>,
    }

    impl UpstreamHttpClient for StatusMockHttp {
        fn post_json(
            &self,
            _url: &str,
            _headers: &[(String, String)],
            body: &[u8],
        ) -> Result<UpstreamHttpResponse> {
            if let Ok(v) = serde_json::from_slice::<Value>(body) {
                self.bodies.lock().unwrap().push(v);
            }
            Ok(self.responses.lock().unwrap().remove(0))
        }
    }

    let http = Arc::new(StatusMockHttp {
        responses: Mutex::new(vec![
            UpstreamHttpResponse {
                status: 202,
                content_type: None,
                body: Vec::new(),
            },
            UpstreamHttpResponse {
                status: 204,
                content_type: None,
                body: Vec::new(),
            },
            UpstreamHttpResponse {
                status: 200,
                content_type: Some("application/json".into()),
                body: b"   \n".to_vec(),
            },
            UpstreamHttpResponse {
                status: 200,
                content_type: Some("application/json".into()),
                body: Vec::new(),
            },
        ]),
        bodies: Mutex::new(Vec::new()),
    });

    let pool = UpstreamMcpPool::new(
        Duration::from_secs(30),
        http.clone(),
        Arc::new(MockOAuth {
            tokens: Mutex::new(Vec::new()),
            force_refreshes: AtomicUsize::new(0),
        }),
    );
    pool.register_server(UpstreamServerSpec {
        server_id: "notif-http".into(),
        name: "Notif HTTP".into(),
        transport: UpstreamTransport::Http {
            url: "https://mcp.notif.example".into(),
            headers: BTreeMap::new(),
        },
        registry_server_id: None,
    })
    .unwrap();

    // Notifications (no `id`) receiving 202, 204, or empty 200 succeed cleanly.
    for _ in 0..3 {
        let ack = pool
            .forward_json_rpc(
                "notif-http",
                "sess-n",
                json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
                Instant::now(),
            )
            .unwrap();
        assert_eq!(ack["jsonrpc"], "2.0");
        assert!(ack["result"].is_null());
    }

    // A normal JSON-RPC request (with `id`) receiving an empty 200 body still errors.
    let err = pool
        .forward_json_rpc(
            "notif-http",
            "sess-n",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }),
            Instant::now(),
        )
        .unwrap_err();
    assert!(err.to_string().contains("no JSON-RPC payload"));

    // Cross-session / unknown HTTP notifications/cancelled is dropped before hitting HTTP client.
    let calls_before = http.bodies.lock().unwrap().len();
    let dropped = pool
        .forward_json_rpc(
            "notif-http",
            "sess-other",
            json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": 1 }
            }),
            Instant::now(),
        )
        .unwrap();
    assert!(dropped["result"].is_null());
    assert_eq!(http.bodies.lock().unwrap().len(), calls_before);
}
