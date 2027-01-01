//! `swarm/1` remote RPC tests: capability negotiation, fail-closed authority
//! and collaboration checks, workspace scoping, idempotency, `swarm.event`
//! broadcasts, and persisted sticky configuration.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::pty::Terminals;
use crate::sink::{BroadcastSink, EventSink};
use crate::store::index::AgentTransport;
use crate::swarm_board::{SwarmManager, SWARM_BOARD_EVENT};
use crate::swarm_host::{SpawnWorkerTabRequest, SwarmHost, SwarmSessionDriver, TabMeta};

use super::machine;
use super::protocol::{Authority, PROTOCOL, SWARM, SWARM_EVENT};
use super::server::{Notifications, Peer, WorkspaceRpc};

#[derive(Default)]
struct MockDriverState {
    next_tab: u64,
    created_tabs: Vec<SpawnWorkerTabRequest>,
    sent_prompts: Vec<(String, String, String)>,
    cancelled: Vec<(String, String)>,
    busy: HashMap<(String, String), bool>,
}

struct MockSwarmDriver {
    root: PathBuf,
    state: Mutex<MockDriverState>,
}

impl MockSwarmDriver {
    fn new(root: PathBuf) -> Self {
        Self {
            root,
            state: Mutex::new(MockDriverState::default()),
        }
    }

    fn created_count(&self) -> usize {
        self.state.lock().unwrap().created_tabs.len()
    }

    fn cancelled_tabs(&self) -> Vec<(String, String)> {
        self.state.lock().unwrap().cancelled.clone()
    }
}

impl SwarmSessionDriver for MockSwarmDriver {
    fn tab_meta(&self, session_id: &str, tab_id: &str) -> anyhow::Result<TabMeta> {
        Ok(TabMeta {
            session_id: session_id.to_string(),
            tab_id: tab_id.to_string(),
            harness: "claude".to_string(),
            model: "sonnet".to_string(),
            cwd: self.root.to_string_lossy().into_owned(),
            permission_mode: Some("manual".to_string()),
            transport: AgentTransport::StructuredStdio,
            title: Some("Swarm Session".to_string()),
        })
    }

    fn create_worker_tab(&self, req: &SpawnWorkerTabRequest) -> anyhow::Result<String> {
        let mut st = self.state.lock().unwrap();
        st.next_tab += 1;
        let tab_id = format!("tab-worker-{}", st.next_tab);
        st.created_tabs.push(req.clone());
        Ok(tab_id)
    }

    fn send_prompt(&self, session_id: &str, tab_id: &str, prompt: String) -> anyhow::Result<()> {
        self.state
            .lock()
            .unwrap()
            .sent_prompts
            .push((session_id.to_string(), tab_id.to_string(), prompt));
        Ok(())
    }

    fn cancel_turn(&self, session_id: &str, tab_id: &str) -> anyhow::Result<()> {
        let mut st = self.state.lock().unwrap();
        st.cancelled.push((session_id.to_string(), tab_id.to_string()));
        st.busy.insert((session_id.to_string(), tab_id.to_string()), false);
        Ok(())
    }

    fn is_tab_busy(&self, session_id: &str, tab_id: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .busy
            .get(&(session_id.to_string(), tab_id.to_string()))
            .copied()
            .unwrap_or(false)
    }
}

struct Fixture {
    _home: crate::store::TempHome,
    _dir: tempfile::TempDir,
    root: PathBuf,
    other_root: PathBuf,
    rpc: Arc<WorkspaceRpc>,
    host: Arc<SwarmHost>,
    driver: Arc<MockSwarmDriver>,
    terminals: Arc<Terminals>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.terminals.kill_all();
    }
}

fn fixture() -> Fixture {
    let home = crate::store::temp_home();
    let dir = tempfile::tempdir().unwrap();
    let base = crate::paths::canonicalize(dir.path()).unwrap();
    let root = base.join("workspace");
    let other_root = base.join("other-workspace");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&other_root).unwrap();

    let sink = Arc::new(BroadcastSink::new(128));
    let event_sink: Arc<dyn EventSink> = sink.clone();
    let terminals = Arc::new(Terminals::new());
    let rpc = WorkspaceRpc::new(&root, 7, event_sink.clone(), terminals.clone(), None).unwrap();

    let manager = Arc::new(SwarmManager::with_root(base.join("swarms")).unwrap());
    let forward_sink = event_sink.clone();
    manager.set_event_sink(move |event| {
        forward_sink.emit(SWARM_BOARD_EVENT, &event);
    });
    let driver = Arc::new(MockSwarmDriver::new(root.clone()));
    let host = Arc::new(SwarmHost::new(manager, driver.clone()));
    rpc.set_swarm_host_for_tests(host.clone());

    Fixture {
        _home: home,
        _dir: dir,
        root,
        other_root,
        rpc,
        host,
        driver,
        terminals,
    }
}

async fn call(
    rpc: &Arc<WorkspaceRpc>,
    peer: &Arc<Peer>,
    method: &str,
    params: Value,
) -> Result<Value, (String, String)> {
    let response = rpc
        .handle(peer, &json!({ "id": "swarm-1", "method": method, "params": params }))
        .await;
    if response["ok"] == true {
        Ok(response["result"].clone())
    } else {
        Err((
            response["error"]["code"].as_str().unwrap().to_string(),
            response["error"]["message"].as_str().unwrap().to_string(),
        ))
    }
}

fn err_code(result: Result<Value, (String, String)>) -> String {
    result.expect_err("expected RPC error").0
}

async fn hello_peer(
    rpc: &Arc<WorkspaceRpc>,
    device_id: &str,
    authority: Authority,
    user_id: Option<&str>,
    want: &[&str],
) -> (Arc<Peer>, Notifications) {
    let (peer, events) =
        Peer::for_user(device_id.into(), authority, user_id.map(str::to_string));
    call(
        rpc,
        &peer,
        "rpc.hello",
        json!({ "protocol": PROTOCOL, "want": want }),
    )
    .await
    .unwrap();
    (peer, events)
}

async fn recv_swarm_event(events: &mut Notifications) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let frame = tokio::time::timeout_at(deadline, events.recv())
            .await
            .expect("timed out waiting for swarm.event")
            .expect("notifications closed");
        if frame["event"] == SWARM_EVENT {
            return frame["params"].clone();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn swarm_1_gates_handshake_capability_and_fail_closed_roles() {
    let f = fixture();
    let (no_hello, _) = Peer::for_user("no-hello".into(), Authority::Manage, Some("owner".into()));
    assert_eq!(
        err_code(call(&f.rpc, &no_hello, "swarm.list", json!({})).await),
        "hello_required"
    );

    let (without_cap, _) =
        hello_peer(&f.rpc, "no-swarm-cap", Authority::Manage, Some("owner"), &["fs/1"]).await;
    assert_eq!(
        err_code(call(&f.rpc, &without_cap, "swarm.list", json!({})).await),
        "capability_not_granted"
    );

    // Before collaboration member list arrives, a Participate peer is refused everything.
    let (participant, _) =
        hello_peer(&f.rpc, "part-1", Authority::Participate, Some("alice"), &[SWARM]).await;
    assert_eq!(
        err_code(call(&f.rpc, &participant, "swarm.list", json!({})).await),
        "forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &participant,
                "swarm.getSticky",
                json!({ "scopeKey": "sess-1" })
            )
            .await
        ),
        "forbidden"
    );

    // Install collaboration members: viewer, driver, manager, and omit bob (None).
    f.rpc.set_collaboration(Some(
        serde_json::from_value(json!({
            "v": 1,
            "members": [
                { "userId": "owner", "role": "manager" },
                { "userId": "driver-u", "role": "driver" },
                { "userId": "alice", "role": "viewer" }
            ]
        }))
        .unwrap(),
    ));

    let (outsider, _) =
        hello_peer(&f.rpc, "outsider", Authority::Participate, Some("bob"), &[SWARM]).await;
    assert_eq!(
        err_code(call(&f.rpc, &outsider, "swarm.list", json!({})).await),
        "forbidden"
    );

    // Seed one swarm owned by this workspace via the manager.
    let (manager, _) =
        hello_peer(&f.rpc, "mgr", Authority::Manage, Some("owner"), &[SWARM]).await;
    let created = call(
        &f.rpc,
        &manager,
        "swarm.create",
        json!({
            "title": "Auth Test",
            "goal": "Check roles",
            "clientRequestId": "swarm-create-0001"
        }),
    )
    .await
    .unwrap();
    let swarm_id = created["snapshot"]["swarmId"].as_str().unwrap().to_string();

    // Viewer: read-only methods succeed; mutating methods (including postMessage) fail closed.
    assert_eq!(
        call(&f.rpc, &participant, "swarm.list", json!({}))
            .await
            .unwrap()["swarms"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        call(
            &f.rpc,
            &participant,
            "swarm.getSnapshot",
            json!({ "swarmId": swarm_id })
        )
        .await
        .unwrap()["snapshot"]["swarmId"],
        swarm_id
    );
    // A board that is longer than a frame comes in pieces, newest first.
    for n in 0..12 {
        call(&f.rpc, &manager, "swarm.postMessage", json!({
            "swarmId": swarm_id, "text": format!("{n} {}", "a".repeat(60_000)), "clientRequestId": format!("swarm-long-{n:04}")
        })).await.unwrap();
    }
    let (mut before, mut seen) = (Value::Null, Vec::new());
    loop {
        let page = call(&f.rpc, &participant, "swarm.getSnapshot", json!({ "swarmId": swarm_id, "before": before })).await.unwrap();
        assert!(page.to_string().len() < 640 * 1024, "{} bytes", page.to_string().len());
        let seqs: Vec<u64> = page["snapshot"]["messages"].as_array().unwrap().iter().map(|m| m["seq"].as_u64().unwrap()).collect();
        before = json!(seqs[0]);
        seen.splice(0..0, seqs);
        if page["snapshot"]["earlierMessages"].as_u64().unwrap_or(0) == 0 { break; }
    }
    assert!(seen.len() >= 12 && seen.windows(2).all(|pair| pair[1] == pair[0] + 1), "each of them once: {seen:?}");
    assert!(call(
        &f.rpc,
        &participant,
        "swarm.getSticky",
        json!({ "scopeKey": "sess-1" })
    )
    .await
    .is_ok());

    for (method, params) in [
        (
            "swarm.create",
            json!({ "title": "X", "goal": "Y", "clientRequestId": "req-00001" }),
        ),
        (
            "swarm.postMessage",
            json!({ "swarmId": swarm_id, "text": "hi", "clientRequestId": "req-00002" }),
        ),
        (
            "swarm.addWorker",
            json!({ "swarmId": swarm_id, "name": "w1", "brief": "do", "clientRequestId": "req-00003" }),
        ),
        (
            "swarm.killWorker",
            json!({ "swarmId": swarm_id, "name": "w1", "clientRequestId": "req-00004" }),
        ),
        (
            "swarm.setSticky",
            json!({ "scopeKey": "sess-1", "enabled": true, "clientRequestId": "req-00005" }),
        ),
    ] {
        assert_eq!(
            err_code(call(&f.rpc, &participant, method, params).await),
            "forbidden",
            "viewer must not call {method}"
        );
    }

    // Driver: can postMessage, still cannot create/addWorker/killWorker/setSticky.
    let (driver_peer, _) =
        hello_peer(&f.rpc, "drv-1", Authority::Participate, Some("driver-u"), &[SWARM]).await;
    let posted = call(
        &f.rpc,
        &driver_peer,
        "swarm.postMessage",
        json!({
            "swarmId": swarm_id,
            "author": "driver-u",
            "text": "status update",
            "clientRequestId": "driver-post-0001"
        }),
    )
    .await
    .unwrap();
    assert_eq!(posted["message"]["text"], "status update");
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &driver_peer,
                "swarm.addWorker",
                json!({ "swarmId": swarm_id, "name": "w2", "brief": "work", "clientRequestId": "drv-add-1" })
            )
            .await
        ),
        "forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &driver_peer,
                "swarm.setSticky",
                json!({ "scopeKey": "sess-1", "enabled": true, "clientRequestId": "drv-sticky-1" })
            )
            .await
        ),
        "forbidden"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn swarm_1_lifecycle_idempotency_and_events() {
    let f = fixture();
    let (manager, mut mgr_events) =
        hello_peer(&f.rpc, "mgr-life", Authority::Manage, None, &[SWARM]).await;
    let (other_cap, mut other_events) =
        hello_peer(&f.rpc, "other-cap", Authority::Manage, None, &["fs/1"]).await;

    // Missing clientRequestId on mutating call fails with invalid_params.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.create",
                json!({ "title": "A", "goal": "B" })
            )
            .await
        ),
        "invalid_params"
    );

    // Create swarm + replay with same clientRequestId.
    let create_req = json!({
        "title": "Batch A1",
        "goal": "Implement remote swarm RPCs",
        "coordinatorModel": "opus",
        "clientRequestId": "create-req-0001"
    });
    let created = call(&f.rpc, &manager, "swarm.create", create_req.clone())
        .await
        .unwrap();
    let swarm_id = created["snapshot"]["swarmId"].as_str().unwrap().to_string();
    assert_eq!(created["snapshot"]["title"], "Batch A1");

    let replayed = call(&f.rpc, &manager, "swarm.create", create_req)
        .await
        .unwrap();
    assert_eq!(created, replayed);
    assert_eq!(
        call(&f.rpc, &manager, "swarm.list", json!({}))
            .await
            .unwrap()["swarms"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let ev_created = recv_swarm_event(&mut mgr_events).await;
    assert_eq!(ev_created["swarmId"], swarm_id);
    assert_eq!(ev_created["event"]["kind"], "swarmCreated");

    // Add worker + replay idempotency.
    let add_req = json!({
        "swarmId": swarm_id,
        "name": "worker-1",
        "brief": "Build protocol",
        "role": "implementer",
        "clientRequestId": "add-req-0001"
    });
    let added = call(&f.rpc, &manager, "swarm.addWorker", add_req.clone())
        .await
        .unwrap();
    assert_eq!(added["member"]["name"], "worker-1");
    let add_replay = call(&f.rpc, &manager, "swarm.addWorker", add_req)
        .await
        .unwrap();
    assert_eq!(added, add_replay);
    assert_eq!(f.driver.created_count(), 0); // No session bound yet.

    let ev_added = recv_swarm_event(&mut mgr_events).await;
    assert_eq!(ev_added["event"]["kind"], "memberAdded");
    let ev_brief = recv_swarm_event(&mut mgr_events).await;
    assert_eq!(ev_brief["event"]["kind"], "messagePosted");
    assert_eq!(ev_brief["event"]["message"]["seq"], 1);

    // Post message + replay idempotency.
    let post_req = json!({
        "swarmId": swarm_id,
        "author": "coordinator",
        "text": "@worker-1 start now",
        "clientRequestId": "post-req-0001"
    });
    let posted = call(&f.rpc, &manager, "swarm.postMessage", post_req.clone())
        .await
        .unwrap();
    // `swarm.addWorker` already posted the initial brief as seq 1.
    assert_eq!(posted["message"]["seq"], 2);
    assert_eq!(posted["message"]["mentions"], json!(["worker-1"]));
    let post_replay = call(&f.rpc, &manager, "swarm.postMessage", post_req)
        .await
        .unwrap();
    assert_eq!(posted, post_replay);

    let ev_posted = recv_swarm_event(&mut mgr_events).await;
    assert_eq!(ev_posted["event"]["kind"], "messagePosted");
    assert_eq!(ev_posted["event"]["message"]["seq"], 2);

    // Cannot kill coordinator.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.killWorker",
                json!({ "swarmId": swarm_id, "name": "coordinator", "clientRequestId": "kill-coord-1" })
            )
            .await
        ),
        "invalid_params"
    );

    // Kill worker + replay idempotency.
    let kill_req = json!({
        "swarmId": swarm_id,
        "name": "worker-1",
        "clientRequestId": "kill-req-0001"
    });
    let killed = call(&f.rpc, &manager, "swarm.killWorker", kill_req.clone())
        .await
        .unwrap();
    assert_eq!(killed["member"]["state"], "killed");
    assert_eq!(killed, call(&f.rpc, &manager, "swarm.killWorker", kill_req).await.unwrap());
    assert!(f.driver.cancelled_tabs().is_empty());

    let ev_killed = recv_swarm_event(&mut mgr_events).await;
    assert_eq!(ev_killed["event"]["kind"], "memberKilled");

    // Peer without `swarm/1` never receives `swarm.event`.
    assert!(
        tokio::time::timeout(Duration::from_millis(50), other_events.recv())
            .await
            .is_err(),
        "peer without swarm/1 must not receive swarm.event"
    );
    let _ = other_cap;
}

#[tokio::test(flavor = "multi_thread")]
async fn swarm_1_enforces_workspace_scoping_and_rejects_foreign_swarms() {
    let f = fixture();
    let (manager, mut mgr_events) =
        hello_peer(&f.rpc, "mgr-scope", Authority::Manage, None, &[SWARM]).await;

    // Create a foreign swarm rooted outside this workspace.
    let foreign = f
        .host
        .manager()
        .create_swarm(
            "Foreign Swarm",
            "Should not leak",
            f.other_root.to_string_lossy().into_owned(),
        )
        .unwrap();

    // Foreign swarm is excluded from list, rejected by getSnapshot/postMessage/addWorker/killWorker,
    // and never leaks swarm.event to this workspace's peer.
    let listed = call(&f.rpc, &manager, "swarm.list", json!({})).await.unwrap();
    assert_eq!(listed["swarms"].as_array().unwrap().len(), 0);
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.getSnapshot",
                json!({ "swarmId": foreign.swarm_id })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.postMessage",
                json!({
                    "swarmId": foreign.swarm_id,
                    "text": "leak?",
                    "clientRequestId": "foreign-post-1"
                })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.addWorker",
                json!({
                    "swarmId": foreign.swarm_id,
                    "name": "w1",
                    "brief": "x",
                    "clientRequestId": "foreign-add-1"
                })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.killWorker",
                json!({
                    "swarmId": foreign.swarm_id,
                    "name": "w1",
                    "clientRequestId": "foreign-kill-1"
                })
            )
            .await
        ),
        "not_found"
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), mgr_events.recv())
            .await
            .is_err(),
        "foreign swarm event must not broadcast to this workspace"
    );

    // `swarm.create` rejects path traversal or outside rootDir.
    for bad_root in ["../other-workspace", f.other_root.to_str().unwrap()] {
        assert_eq!(
            err_code(
                call(
                    &f.rpc,
                    &manager,
                    "swarm.create",
                    json!({
                        "title": "Escape",
                        "goal": "Fail",
                        "rootDir": bad_root,
                        "clientRequestId": format!("escape-{}", bad_root.len())
                    })
                )
                .await
            ),
            "path_forbidden"
        );
    }

    // `swarm.addWorker` rejects escaping, nonexistent, and outside-workspace cwds (including symlinks).
    let local = call(
        &f.rpc,
        &manager,
        "swarm.create",
        json!({
            "title": "Local",
            "goal": "Check worker cwd",
            "clientRequestId": "local-create-1"
        }),
    )
    .await
    .unwrap();
    let local_id = local["snapshot"]["swarmId"].as_str().unwrap();
    #[cfg(unix)]
    let bad_cwds = {
        std::os::unix::fs::symlink(&f.other_root, f.root.join("escape-link")).unwrap();
        vec![
            "../escape".to_string(),
            f.other_root.to_string_lossy().into_owned(),
            f.root.join("escape-link").to_string_lossy().into_owned(),
        ]
    };
    #[cfg(not(unix))]
    let bad_cwds = vec![
        "../escape".to_string(),
        f.other_root.to_string_lossy().into_owned(),
    ];
    for (idx, bad_cwd) in bad_cwds.into_iter().enumerate() {
        assert_eq!(
            err_code(
                call(
                    &f.rpc,
                    &manager,
                    "swarm.addWorker",
                    json!({
                        "swarmId": local_id,
                        "name": format!("w{idx}"),
                        "brief": "run",
                        "cwd": bad_cwd,
                        "clientRequestId": format!("bad-cwd-{idx}")
                    })
                )
                .await
            ),
            "path_forbidden"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn swarm_1_persists_and_validates_sticky_config() {
    let f = fixture();
    let (manager, mut mgr_events) =
        hello_peer(&f.rpc, "mgr-sticky", Authority::Manage, None, &[SWARM]).await;
    let scope_key = format!("new-session:project:{}", f.root.display());
    let foreign_project_scope = format!("new-session:project:{}", f.other_root.display());

    // Cross-workspace sticky scopes must fail closed.
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.getSticky",
                json!({ "scopeKey": foreign_project_scope })
            )
            .await
        ),
        "path_forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.setSticky",
                json!({
                    "scopeKey": format!("project:{}", f.other_root.display()),
                    "enabled": true,
                    "clientRequestId": "sticky-foreign-proj"
                })
            )
            .await
        ),
        "path_forbidden"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.getSticky",
                json!({ "scopeKey": "session:foreign-session" })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.getSticky",
                json!({ "scopeKey": "new-session:machine:mach-1" })
            )
            .await
        ),
        "forbidden"
    );

    let initial = call(
        &f.rpc,
        &manager,
        "swarm.getSticky",
        json!({ "scopeKey": scope_key }),
    )
    .await
    .unwrap();
    assert_eq!(initial["config"], json!({}));

    assert_eq!(
        err_code(
            call(
                &f.rpc,
                &manager,
                "swarm.setSticky",
                json!({
                    "scopeKey": scope_key,
                    "workers": 99,
                    "clientRequestId": "sticky-bad-1"
                })
            )
            .await
        ),
        "invalid_params"
    );

    let set = call(
        &f.rpc,
        &manager,
        "swarm.setSticky",
        json!({
            "scopeKey": scope_key,
            "config": {
                "enabled": true,
                "workers": 4,
                "coordinatorModel": "opus",
                "workerModel": "sonnet",
                "workspaceMode": "branch",
                "machineTarget": { "kind": "cloud-vm", "hostId": "ws-1" }
            },
            "clientRequestId": "sticky-set-1"
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        set["config"],
        json!({
            "enabled": true,
            "workers": 4,
            "coordinatorModel": "opus",
            "workerModel": "sonnet",
            "workspaceMode": "branch",
            "machineTarget": { "kind": "cloud-vm", "hostId": "ws-1" }
        })
    );

    let ev = recv_swarm_event(&mut mgr_events).await;
    assert_eq!(ev["event"]["kind"], "stickyUpdated");
    assert_eq!(ev["scopeKey"], scope_key);

    let fetched = call(
        &f.rpc,
        &manager,
        "swarm.getSticky",
        json!({ "scopeKey": scope_key }),
    )
    .await
    .unwrap();
    assert_eq!(fetched["config"], set["config"]);

    // Patch clearing one field + resetting all fields.
    let patched = call(
        &f.rpc,
        &manager,
        "swarm.setSticky",
        json!({
            "scopeKey": scope_key,
            "workers": null,
            "clientRequestId": "sticky-set-2"
        }),
    )
    .await
    .unwrap();
    assert!(patched["config"].get("workers").is_none());
    assert_eq!(patched["config"]["enabled"], true);

    let reset = call(
        &f.rpc,
        &manager,
        "swarm.setSticky",
        json!({
            "scopeKey": scope_key,
            "reset": true,
            "clientRequestId": "sticky-reset-1"
        }),
    )
    .await
    .unwrap();
    assert_eq!(reset["config"], json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn swarm_1_works_on_machine_runtime_and_scopes_by_project() {
    let _home = crate::store::temp_home();
    let dir = tempfile::tempdir().unwrap();
    let base = crate::paths::canonicalize(dir.path()).unwrap();
    let proj_a = base.join("proj-a");
    let proj_b = base.join("proj-b");
    let proj_c = base.join("proj-c");
    std::fs::create_dir_all(&proj_a).unwrap();
    std::fs::create_dir_all(&proj_b).unwrap();
    std::fs::create_dir_all(&proj_c).unwrap();
    let proj_a_path = crate::store::projects::add(&proj_a.to_string_lossy()).unwrap().path;
    let proj_c_path = crate::store::projects::add(&proj_c.to_string_lossy()).unwrap().path;
    let proj_a_id = machine::project_id(&proj_a_path);
    let proj_b_id = machine::project_id(&proj_b.to_string_lossy());
    let proj_c_id = machine::project_id(&proj_c_path);

    let sink: Arc<dyn EventSink> = Arc::new(BroadcastSink::new(64));
    let terminals = Arc::new(Terminals::new());
    let rpc = WorkspaceRpc::machine(
        machine::Identity {
            machine_id: "mach-swarm-test".into(),
            has_window: false,
        },
        1,
        sink.clone(),
        terminals.clone(),
        None,
    )
    .unwrap();
    let manager = Arc::new(SwarmManager::with_root(base.join("swarms")).unwrap());
    let driver = Arc::new(MockSwarmDriver::new(proj_a.clone()));
    let host = Arc::new(SwarmHost::new(manager.clone(), driver));
    rpc.set_swarm_host_for_tests(host);

    // Seed one swarm in unregistered proj_b and one via RPC in registered proj_a.
    let unowned = manager
        .create_swarm("Unregistered", "Skip", proj_b.to_string_lossy().into_owned())
        .unwrap();

    let (peer, _) = hello_peer(
        &rpc,
        "mach-mgr",
        Authority::Manage,
        None,
        &[machine::MACHINE, SWARM],
    )
    .await;

    let created = call(
        &rpc,
        &peer,
        "swarm.create",
        json!({
            "title": "Machine Swarm",
            "goal": "Run on project A",
            "projectId": proj_a_id,
            "clientRequestId": "mach-create-1"
        }),
    )
    .await
    .unwrap();
    let swarm_id = created["snapshot"]["swarmId"].as_str().unwrap().to_string();

    let listed = call(&rpc, &peer, "swarm.list", json!({})).await.unwrap();
    let ids: Vec<&str> = listed["swarms"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["swarmId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![swarm_id.as_str()]);

    assert_eq!(
        err_code(
            call(
                &rpc,
                &peer,
                "swarm.getSnapshot",
                json!({ "swarmId": unowned.swarm_id })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &rpc,
                &peer,
                "swarm.getSnapshot",
                json!({ "swarmId": swarm_id, "projectId": proj_b_id })
            )
            .await
        ),
        "not_found"
    );
    assert_eq!(
        err_code(
            call(
                &rpc,
                &peer,
                "swarm.getSnapshot",
                json!({ "swarmId": swarm_id, "projectId": proj_c_id })
            )
            .await
        ),
        "invalid_params"
    );

    terminals.kill_all();
}
