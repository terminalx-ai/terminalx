//! A paired phone starting sessions, changing this Mac's settings and pinning
//! sessions and cloud projects (#1403). Each
//! case runs in a child of its own: stand-in agent CLIs go first on the
//! lookup path, which a process fixes once.
#[cfg(unix)]
use super::*;
#[cfg(unix)]
use crate::{harness::host::Host, pty, session::SessionManager, sink, store};
#[cfg(unix)]
use serde_json::json;
use std::time::{Duration, Instant};

const CASE: &str = "TERMINALX_TEST_PHONE_CREATE_CASE";

#[test]
fn a_phone_starts_sessions_and_changes_settings_as_the_desktop_does() {
    for case in ["create", "settings", "refused", "pins", "lifecycle", "shells_and_tools"] {
        let dir = tempfile::tempdir().unwrap();
        let log = std::fs::File::create(dir.path().join("child.log")).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "local_runtime::mobile::create_tests::phone_create_child", "--nocapture"])
            .env(CASE, case).env("TERMINALX_HOME", dir.path().join("store"))
            .stdin(std::process::Stdio::null()).stdout(log.try_clone().unwrap()).stderr(log)
            .spawn().unwrap();
        let until = Instant::now() + Duration::from_secs(60);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() { break status; }
            if Instant::now() >= until {
                child.kill().unwrap(); child.wait().unwrap();
                panic!("{case}: phone session creation exceeded its deadline");
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(status.success(), "{case}: {}", std::fs::read_to_string(dir.path().join("child.log")).unwrap());
    }
}

#[cfg(unix)]
fn git(dir: &std::path::Path, args: &[&str]) {
    let status = std::process::Command::new("git").args(args).current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Fixture").env("GIT_AUTHOR_EMAIL", "fixture@example.invalid")
        .env("GIT_COMMITTER_NAME", "Fixture").env("GIT_COMMITTER_EMAIL", "fixture@example.invalid")
        .status().unwrap();
    assert!(status.success(), "git {args:?}");
}

#[cfg(unix)]
#[test]
fn phone_create_child() {
    use std::os::unix::fs::PermissionsExt;
    let Ok(case) = std::env::var(CASE) else { return };
    let _home = store::temp_home();
    let root = store::root().unwrap();
    // Installed agents, as far as this Mac can tell: no turn ever runs here.
    let bin = root.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for agent in ["codex", "claude"] {
        std::fs::write(bin.join(agent), "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(bin.join(agent), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(crate::binpath::set_priority_dir(&bin));
    store::write_json(&root.join("devices.json"), &json!({"devices":[
        {"id":"driver","label":"Phone","platform":"test","token":"fixture-hash","scope":"driver","provenance":"explicit","bindingGeneration":0,"createdAt":store::index::now()},
        {"id":"viewer","label":"Tablet","platform":"test","token":"fixture-hash-2","scope":"viewer","provenance":"explicit","bindingGeneration":0,"createdAt":store::index::now()},
    ]})).unwrap();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
    let repo = store::projects::add(repo.to_str().unwrap()).unwrap();
    let folder = root.join("notes");
    std::fs::create_dir_all(&folder).unwrap();
    let folder = store::projects::add(folder.to_str().unwrap()).unwrap();
    assert_eq!(folder.kind, store::projects::ProjectKind::Folder);

    let broadcast = Arc::new(sink::BroadcastSink::new(256));
    let mut events = broadcast.subscribe();
    let manager = SessionManager::new(broadcast, Arc::new(sink::NoObserver),
        Arc::new(Host::new()), Arc::new(pty::Terminals::new()), Arc::new(Default::default()),
        Arc::new(Default::default()), crate::hooks::prepare_control().unwrap());
    let lifetime = Lifetime::new(Duration::from_secs(60));
    let lease = lifetime.command("runtime.attach", json!({"protocol":1})).unwrap();
    let actor = json!({"epoch":lease["epoch"],"lease":lease["lease"],"generation":1,"userId":null});
    let owner: Actor = serde_json::from_value(actor.clone()).unwrap();
    manager.mobile.register(&lifetime, owner.clone(), "phone", "driver").unwrap();
    manager.mobile.register(&lifetime, owner.clone(), "tablet", "viewer").unwrap();
    let call = |connection: &str, method: &str, mut params: Value| {
        params["actor"] = actor.clone();
        params["connection"] = json!(connection);
        execute(&manager, &lifetime, method, params)
    };
    let tab_of = |created: &Value| {
        let session = store::index::get(created["sessionId"].as_str().unwrap()).unwrap();
        let tab = session.tab(created["tabId"].as_str().unwrap()).unwrap().clone();
        (session, tab)
    };

    match case.as_str() {
        "create" => {
            // A quick chat, titled by the request in its prompt until the agent names it.
            let quick = call("phone", "create", json!({"quick":true,"agent":"codex","model":"gpt-5","effort":"high","mode":"auto","prompt":"What is a monad?\nIn one line."})).unwrap();
            let (session, tab) = tab_of(&quick);
            assert!(session.is_quick());
            assert_eq!(session.title, "What is a monad");
            assert_eq!((tab.harness.as_str(), tab.model.as_str(), tab.effort.as_deref(), tab.permission_mode.as_str()), ("codex", "gpt-5", Some("high"), "auto"));
            assert_eq!(tab.transport, store::index::AgentTransport::Pty, "Native Codex is off");
            assert_eq!(quick["native"], false);
            std::fs::write(store::quick::dir(&session.id).unwrap().join("notes.md"), "scratch").unwrap();
            let review = call("phone", "deletePreflight", json!({"sessionId": session.id})).unwrap();
            assert_eq!(review["scratchFiles"], 1);
            assert_eq!(review["isWorktree"], false);

            // A worktree of a Git project, named for the work as the desktop names one.
            let worktree = call("phone", "create", json!({"projectId":store::projects::public_id(&repo.path),"useWorktree":true,"agent":"claude","prompt":"Please fix the login redirect"})).unwrap();
            let (session, tab) = tab_of(&worktree);
            assert_eq!(session.project_path, repo.path);
            assert_eq!(session.worktree_name.as_deref(), Some("fix-login-redirect"));
            assert_ne!(session.cwd, repo.path);
            assert_eq!(tab.harness, "claude");

            // On the project's own checkout.
            let on_main = call("phone", "create", json!({"projectId":store::projects::public_id(&repo.path),"agent":"claude","prompt":"Look around"})).unwrap();
            assert_eq!(tab_of(&on_main).0.cwd, repo.path);
            let folder_session = call("phone", "create", json!({"projectId":store::projects::public_id(&folder.path),"agent":"claude","prompt":"Tidy"})).unwrap();
            assert_eq!(tab_of(&folder_session).0.cwd, folder.path);

            // Settings → Experimental → Native Codex reaches the phone's Codex
            // sessions as it reaches the desktop's, Ask every time excepted.
            let mut settings = store::settings::load();
            settings.experimental.native_codex = true;
            store::settings::save(&settings).unwrap();
            let native = call("phone", "create", json!({"quick":true,"agent":"codex","prompt":"Hi"})).unwrap();
            assert_eq!(tab_of(&native).1.transport, store::index::AgentTransport::ExperimentalCodexStdio);
            assert_eq!(native["native"], true);
            let asks = call("phone", "create", json!({"quick":true,"agent":"codex","mode":"manual","prompt":"Hi"})).unwrap();
            assert_eq!(tab_of(&asks).1.transport, store::index::AgentTransport::Pty);
            let claude = call("phone", "create", json!({"quick":true,"agent":"claude","prompt":"Hi"})).unwrap();
            assert_eq!(tab_of(&claude).1.transport, store::index::AgentTransport::Pty);

            // The account the phone chose (#980) is the one the first tab asks for,
            // in a quick chat and in a project; none chosen names none, as before accounts.
            assert_eq!(features()["sessionAccounts"], 1);
            let work = "0123456789abcdef";
            let on_work = call("phone", "create", json!({"quick":true,"agent":"claude","account":work,"prompt":"Hi"})).unwrap();
            assert_eq!(crate::session_ops::tab_account(&tab_of(&on_work).1), Some(work));
            let project_on_work = call("phone", "create", json!({"projectId":store::projects::public_id(&repo.path),"agent":"claude","account":work,"prompt":"Look around"})).unwrap();
            assert_eq!(crate::session_ops::tab_account(&tab_of(&project_on_work).1), Some(work));
            assert_eq!(crate::session_ops::tab_account(&tab_of(&claude).1), None);
            let blank = call("phone", "create", json!({"quick":true,"agent":"claude","account":"","prompt":"Hi"})).unwrap();
            assert_eq!(crate::session_ops::tab_account(&tab_of(&blank).1), None);
        }
        "settings" => {
            // A desktop-only switch the phone neither shows nor changes (PRO-273).
            let mut desktop = store::settings::load();
            desktop.experimental.session_cost = false;
            // Saved on where Bots cannot run, as a settings file copied from a Mac would be.
            desktop.experimental.bots = true;
            store::settings::save(&desktop).unwrap();
            let expected = |native_codex: bool| json!({
                "nativeCodex": native_codex,
                "defaultAgent": null,
                "defaultModel": null,
                "defaultEffort": null,
                "dataPrivacyMode": false,
                "dataPrivacyManaged": false,
            });
            assert_eq!(call("tablet", "settings", json!({})).unwrap(), expected(false));
            assert_eq!(call("phone", "setSettings", json!({"nativeCodex":true})).unwrap(), expected(true));
            assert!(store::settings::load().experimental.native_codex);
            assert!(!store::settings::load().experimental.session_cost, "the phone's change leaves the desktop's other switches as they were");
            // The desktop's Settings → Experimental follows it while open: its
            // every switch, of which the phone changed this one.
            let published = std::iter::from_fn(|| events.try_recv().ok()).find(|published| &*published.event == "experimental_settings_changed").unwrap();
            let published: Value = serde_json::from_str(&published.payload).unwrap();
            assert_eq!((&published["nativeCodex"], &published["showSessionCost"]), (&json!(true), &json!(false)));
            assert_eq!(published["bots"], json!(crate::bots::SUPPORTED), "a switch this computer cannot run is published as off");
            assert_eq!(call("tablet", "settings", json!({})).unwrap(), expected(true));
            assert!(call("phone", "setSettings", json!({"nativeCodex":"yes"})).is_err());
        }
        "refused" => {
            let read_only = |result: Result<Value>| result.unwrap_err().to_string();
            assert!(read_only(call("tablet", "create", json!({"quick":true,"agent":"codex","prompt":"Hi"}))).contains("read-only"));
            assert!(read_only(call("tablet", "setSettings", json!({"nativeCodex":true}))).contains("read-only"));
            assert!(!store::settings::load().experimental.native_codex);
            let refused = |params: Value| call("phone", "create", params).unwrap_err().to_string();
            assert!(refused(json!({"projectId":store::projects::public_id(&folder.path),"useWorktree":true,"agent":"claude","prompt":"Tidy"})).contains("not a Git repository"));
            assert!(refused(json!({"projectId":"no-such-project","agent":"claude","prompt":"Hi"})).contains(&crate::platform_profile::localize("no longer on this Mac")));
            assert!(refused(json!({"projectId":repo.path,"agent":"claude","prompt":"Hi"})).contains(&crate::platform_profile::localize("no longer on this Mac")), "a path is not an id");
            assert!(refused(json!({"agent":"claude","prompt":"Hi"})).contains("Choose a project or a quick chat"));
            assert!(refused(json!({"quick":true,"projectId":store::projects::public_id(&repo.path),"agent":"claude","prompt":"Hi"})).contains("Choose a project or a quick chat"));
            assert!(refused(json!({"quick":true,"agent":"nobody","prompt":"Hi"})).contains(&crate::platform_profile::localize("not an agent this Mac offers")));
            assert!(refused(json!({"quick":true,"agent":"claude","mode":"yolo","prompt":"Hi"})).contains("Unknown permission mode"));
            assert!(refused(json!({"quick":true,"agent":"claude","account":"../../elsewhere","prompt":"Hi"})).contains("not an agent account id"));
            // An archived project is not offered, so it cannot be named.
            let archived = store::projects::update(&folder.path, store::projects::ProjectPatch { archived: Some(true), ..Default::default() }).unwrap();
            assert!(archived.archived);
            assert!(refused(json!({"projectId":store::projects::public_id(&archived.path),"agent":"claude","prompt":"Hi"})).contains(&crate::platform_profile::localize("no longer on this Mac")));
            // A revoked phone starts nothing.
            let before = store::index::load().unwrap().len();
            manager.mobile.revoke_device(&owner, "driver").unwrap();
            assert!(call("phone", "create", json!({"quick":true,"agent":"claude","prompt":"Hi"})).is_err());
            assert!(call("phone", "setSettings", json!({"nativeCodex":true})).is_err());
            assert_eq!(store::index::load().unwrap().len(), before);
            assert!(!store::settings::load().experimental.native_codex);
        }
        "pins" => {
            // Pinned from the phone as from the sidebar: the windows and other phones hear of it at once.
            let session: store::index::SessionEntry = serde_json::from_value(json!({
                "id":"pin-me", "projectPath":repo.path, "cwd":repo.path, "title":"Pin me", "created":"2026-01-01", "modified":"2026-01-01"
            })).unwrap();
            store::index::save(&[session]).unwrap();
            assert_eq!(features()["pin"], 1);
            let updated = |events: &mut tokio::sync::broadcast::Receiver<sink::Published>| std::iter::from_fn(|| events.try_recv().ok())
                .filter(|published| &*published.event == "session_updated")
                .map(|published| serde_json::from_str::<Value>(&published.payload).unwrap())
                .last();
            assert_eq!(call("phone", "pin", json!({"sessionId":"pin-me","pinned":true})).unwrap(), json!({"sessionId":"pin-me","pinned":true}));
            assert!(store::index::get("pin-me").unwrap().pinned);
            assert_eq!(updated(&mut events).unwrap()["pinned"], true);
            // A phone that may only watch pins nothing.
            let read_only = |result: Result<Value>| result.unwrap_err().to_string();
            assert!(read_only(call("tablet", "pin", json!({"sessionId":"pin-me","pinned":false}))).contains("read-only"));
            assert!(store::index::get("pin-me").unwrap().pinned);
            assert!(updated(&mut events).is_none());
            assert_eq!(call("phone", "pin", json!({"sessionId":"pin-me","pinned":false})).unwrap()["pinned"], false);
            assert!(!store::index::get("pin-me").unwrap().pinned);
            // A session that has gone, said in words the phone shows.
            assert!(call("phone", "pin", json!({"sessionId":"gone","pinned":true})).unwrap_err().to_string().contains(&crate::platform_profile::localize("no longer on this Mac")));
            assert!(call("phone", "pin", json!({"sessionId":"pin-me","pinned":"yes"})).is_err());

            // A cloud project, kept where the sidebar reads it.
            let pins = call("phone", "cloudPin", json!({"orgId":"org-1","identity":"github.com/acme/web","pinned":true})).unwrap();
            assert_eq!(pins, json!({"orgs":{"org-1":["github.com/acme/web"]}}));
            assert_eq!(store::cloud_pins::load().unwrap().orgs["org-1"], ["github.com/acme/web"]);
            let announced = std::iter::from_fn(|| events.try_recv().ok()).find(|published| &*published.event == store::cloud_pins::CHANGED).unwrap();
            assert_eq!(serde_json::from_str::<Value>(&announced.payload).unwrap()["orgs"]["org-1"], json!(["github.com/acme/web"]));
            assert!(read_only(call("tablet", "cloudPin", json!({"orgId":"org-1","identity":"github.com/acme/web","pinned":false}))).contains("read-only"));
            assert!(call("phone", "cloudPin", json!({"orgId":"org-1","identity":"","pinned":true})).is_err());
            assert_eq!(call("phone", "cloudPin", json!({"orgId":"org-1","identity":"github.com/acme/web","pinned":false})).unwrap(), json!({"orgs":{}}));

            // A revoked phone pins nothing.
            manager.mobile.revoke_device(&owner, "driver").unwrap();
            assert!(call("phone", "pin", json!({"sessionId":"pin-me","pinned":true})).is_err());
            assert!(call("phone", "cloudPin", json!({"orgId":"org-1","identity":"github.com/acme/web","pinned":true})).is_err());
            assert!(!store::index::get("pin-me").unwrap().pinned);
            assert!(store::cloud_pins::load().unwrap().orgs.is_empty());
        }
        "lifecycle" => {
            assert_eq!(features()["sessionLifecycle"], 1);
            let repo_id = store::projects::public_id(&repo.path);
            let read_only = |result: Result<Value>| result.unwrap_err().to_string();

            // PRO-629: create with `baseRef` and `checkoutBranch` on Git worktrees.
            git(std::path::Path::new(&repo.path), &["branch", "release/v1"]);
            git(std::path::Path::new(&repo.path), &["branch", "feat/existing"]);
            let from_base = call("phone", "create", json!({
                "projectId": repo_id, "useWorktree": true, "baseRef": "release/v1", "agent": "claude", "prompt": "Base ref task"
            })).unwrap();
            let (base_session, _) = tab_of(&from_base);
            assert_eq!(base_session.project_path, repo.path);
            assert!(base_session.worktree_name.is_some());

            let checked_out = call("phone", "create", json!({
                "projectId": repo_id, "useWorktree": true, "checkoutBranch": "feat/existing", "agent": "claude", "prompt": "Existing branch task"
            })).unwrap();
            let (co_session, _) = tab_of(&checked_out);
            assert_eq!(co_session.branch.as_deref(), Some("feat/existing"));

            // Conflicting or unsafe git targets refused.
            assert!(call("phone", "create", json!({
                "projectId": repo_id, "useWorktree": true, "baseRef": "main", "checkoutBranch": "feat/existing", "agent": "claude", "prompt": "Bad"
            })).is_err());
            assert!(call("phone", "create", json!({
                "projectId": repo_id, "useWorktree": true, "baseRef": "--upload-pack=evil", "agent": "claude", "prompt": "Bad"
            })).is_err());
            assert!(call("phone", "create", json!({
                "quick": true, "baseRef": "main", "agent": "claude", "prompt": "Bad"
            })).is_err());

            // Rename, status, archive, tab add/rename/close/reopen.
            let sid = base_session.id.clone();
            let tid = from_base["tabId"].as_str().unwrap().to_string();

            // Viewer is strictly refused on every lifecycle mutation.
            for (method, payload) in [
                ("renameSession", json!({"sessionId": sid, "title": "Nope"})),
                ("setStatus", json!({"sessionId": sid, "manualStatus": "in_review"})),
                ("setArchived", json!({"sessionId": sid, "archived": true})),
                ("deletePreflight", json!({"sessionId": sid})),
                ("deleteSession", json!({"sessionId": sid})),
                ("renameTab", json!({"sessionId": sid, "tabId": tid, "title": "Nope"})),
                ("reopenTab", json!({"sessionId": sid})),
                ("addTab", json!({"sessionId": sid, "harness": "claude"})),
            ] {
                assert!(read_only(call("tablet", method, payload)).contains("read-only"), "{method} must refuse viewer");
            }

            assert_eq!(call("phone", "renameSession", json!({"sessionId": sid, "title": "Renamed Session"})).unwrap()["title"], "Renamed Session");
            assert_eq!(store::index::get(&sid).unwrap().title, "Renamed Session");

            assert_eq!(call("phone", "setStatus", json!({"sessionId": sid, "manualStatus": "in_review"})).unwrap()["manualStatus"], "in_review");
            assert_eq!(store::index::get(&sid).unwrap().manual_status, Some(store::index::ManualStatus::InReview));
            assert!(call("phone", "setStatus", json!({"sessionId": sid, "manualStatus": null})).unwrap()["manualStatus"].is_null());
            assert_eq!(store::index::get(&sid).unwrap().manual_status, None);

            assert_eq!(call("phone", "setArchived", json!({"sessionId": sid, "archived": true})).unwrap()["archived"], true);
            assert!(store::index::get(&sid).unwrap().archived);
            assert_eq!(call("phone", "setArchived", json!({"sessionId": sid, "archived": false})).unwrap()["archived"], false);

            let added = call("phone", "addTab", json!({"sessionId": sid, "harness": "claude", "model": "sonnet", "permissionMode": "manual"})).unwrap();
            let added_id = added["tab"]["id"].as_str().unwrap().to_string();
            assert_eq!(added["tab"]["harness"], "claude");
            assert_eq!(call("phone", "renameTab", json!({"sessionId": sid, "tabId": added_id, "title": "Spec Review"})).unwrap()["title"], "Spec Review");
            // Give the tab a provider session id so closeTab keeps it reopenable.
            store::index::update_tab(&sid, &added_id, |t| {
                t.provider_session_id = Some("00000000-0000-0000-0000-000000000042".into());
                Ok(())
            }).unwrap();
            call("phone", "closeTab", json!({"sessionId": sid, "tabId": added_id})).unwrap();
            assert!(store::index::get(&sid).unwrap().tab(&added_id).is_none());
            let reopened = call("phone", "reopenTab", json!({"sessionId": sid})).unwrap();
            assert_eq!(reopened["tab"]["id"], added_id);
            assert!(store::index::get(&sid).unwrap().tab(&added_id).is_some());

            // deletePreflight on clean vs dirty+unpushed worktree, and guarded deleteSession.
            let clean = call("phone", "deletePreflight", json!({"sessionId": sid})).unwrap();
            assert_eq!(clean["isWorktree"], true);
            assert_eq!(clean["dirtyFiles"], 0);
            assert_eq!(clean["unpushedCommits"], 0);
            assert!(clean["openPrUrl"].is_null());

            let wt_dir = std::path::PathBuf::from(&base_session.cwd);
            std::fs::write(wt_dir.join("committed.txt"), "one\n").unwrap();
            git(&wt_dir, &["add", "committed.txt"]);
            git(&wt_dir, &["commit", "-q", "-m", "unpushed change"]);
            std::fs::write(wt_dir.join("dirty.txt"), "untracked\n").unwrap();

            let dirty = call("phone", "deletePreflight", json!({"sessionId": sid})).unwrap();
            assert_eq!(dirty["isWorktree"], true);
            assert_eq!(dirty["dirtyFiles"], 1);
            assert_eq!(dirty["unpushedCommits"], 1);

            // Guarded delete refuses without confirmDirty, succeeds with confirmDirty: true.
            assert!(call("phone", "deleteSession", json!({"sessionId": sid})).unwrap_err().to_string().contains("confirmDirty"));
            assert!(store::index::get(&sid).is_ok());
            assert_eq!(call("phone", "deleteSession", json!({"sessionId": sid, "confirmDirty": true})).unwrap()["deleted"], true);
            assert!(store::index::get(&sid).is_err());
        }
        "shells_and_tools" => {
            assert_eq!(features()["shellTerminals"], 1);
            assert_eq!(features()["composerExtras"], 1);
            assert_eq!(features()["transcriptTools"], 1);
            let read_only = |result: Result<Value>| result.unwrap_err().to_string();

            let s1 = call("phone", "create", json!({"projectId": store::projects::public_id(&repo.path), "agent": "claude", "prompt": "Shell one"})).unwrap();
            let s2 = call("phone", "create", json!({"projectId": store::projects::public_id(&folder.path), "agent": "claude", "prompt": "Shell two"})).unwrap();
            let sid1 = s1["sessionId"].as_str().unwrap().to_string();
            let tid1 = s1["tabId"].as_str().unwrap().to_string();
            let sid2 = s2["sessionId"].as_str().unwrap().to_string();

            // Viewer can list shells and checkpoints, but cannot spawn/resize/rename/kill or mutate queue/checkpoints.
            assert_eq!(call("tablet", "ptyList", json!({"sessionId": sid1})).unwrap()["tabs"], json!([]));
            assert_eq!(call("tablet", "checkpoints", json!({"sessionId": sid1, "tabId": tid1})).unwrap()["checkpoints"], json!([]));
            for (method, payload) in [
                ("ptySpawn", json!({"sessionId": sid1})),
                ("ptyResize", json!({"sessionId": sid1, "tabId": "shell-1", "cols": 80, "rows": 24})),
                ("ptyRename", json!({"sessionId": sid1, "tabId": "shell-1", "title": "No"})),
                ("ptyKill", json!({"sessionId": sid1, "tabId": "shell-1"})),
                ("setFastMode", json!({"sessionId": sid1, "tabId": tid1, "enabled": true})),
                ("cancelQueued", json!({"sessionId": sid1, "tabId": tid1, "itemId": "x"})),
                ("editQueued", json!({"sessionId": sid1, "tabId": tid1, "itemId": "x", "text": "y"})),
                ("sendQueuedNow", json!({"sessionId": sid1, "tabId": tid1, "itemId": "x"})),
                ("keepTurn", json!({"sessionId": sid1, "tabId": tid1, "seq": 1})),
                ("undoTurn", json!({"sessionId": sid1, "tabId": tid1, "seq": 1})),
                ("restoreUndo", json!({"sessionId": sid1, "tabId": tid1, "seq": 1})),
                ("previewReset", json!({"sessionId": sid1, "tabId": tid1, "endSeq": 1})),
                ("resetChat", json!({"sessionId": sid1, "tabId": tid1})),
                ("fork", json!({"sessionId": sid1, "tabId": tid1, "into": "tab"})),
            ] {
                assert!(read_only(call("tablet", method, payload)).contains("read-only"), "{method} must refuse viewer");
            }

            // Spawn standalone shell in s1: never returns `cwd`, obeys bounds.
            assert!(call("phone", "ptySpawn", json!({"sessionId": sid1, "cols": 10, "rows": 24})).is_err());
            assert!(call("phone", "ptySpawn", json!({"sessionId": sid1, "cols": 80, "rows": 200})).is_err());
            let spawned = call("phone", "ptySpawn", json!({"sessionId": sid1, "title": "Build", "cols": 90, "rows": 30})).unwrap();
            let shell_tab_id = spawned["tab"]["tabId"].as_str().unwrap().to_string();
            assert_eq!(spawned["tab"]["title"], "Build");
            assert_eq!(spawned["tab"]["cols"], 90);
            assert_eq!(spawned["tab"]["rows"], 30);
            assert_eq!(spawned["tab"]["running"], true);
            assert!(spawned["tab"].get("cwd").is_none());
            assert!(!spawned.to_string().contains(&repo.path), "ptySpawn leaked host path");

            // Viewer sees the shell in s1, never in s2, and never sees `cwd`.
            let list1 = call("tablet", "ptyList", json!({"sessionId": sid1})).unwrap();
            assert_eq!(list1["tabs"].as_array().unwrap().len(), 1);
            assert_eq!(list1["tabs"][0]["tabId"], shell_tab_id);
            assert!(list1["tabs"][0].get("cwd").is_none());
            assert!(!list1.to_string().contains(&repo.path), "ptyList leaked host path");
            assert_eq!(call("tablet", "ptyList", json!({"sessionId": sid2})).unwrap()["tabs"], json!([]));

            // Resize standalone shell: enforces bounds, works directly on standalone shell.
            assert!(call("phone", "ptyResize", json!({"sessionId": sid1, "tabId": shell_tab_id, "cols": 19, "rows": 24})).is_err());
            assert!(call("phone", "ptyResize", json!({"sessionId": sid1, "tabId": shell_tab_id, "cols": 301, "rows": 24})).is_err());
            assert!(call("phone", "ptyResize", json!({"sessionId": sid1, "tabId": shell_tab_id, "cols": 80, "rows": 4})).is_err());
            assert!(call("phone", "ptyResize", json!({"sessionId": sid1, "tabId": shell_tab_id, "cols": 80, "rows": 121})).is_err());
            let resized = call("phone", "ptyResize", json!({"sessionId": sid1, "tabId": shell_tab_id, "cols": 64, "rows": 28})).unwrap();
            assert_eq!((&resized["cols"], &resized["rows"]), (&json!(64), &json!(28)));

            // Shared agent PTY resize is refused unless holding steerLease or allowSharedResize: true.
            assert!(
                call("phone", "ptyResize", json!({"sessionId": sid1, "tabId": tid1, "cols": 80, "rows": 24}))
                    .unwrap_err()
                    .to_string()
                    .contains("steer lease")
            );

            // Rename and cross-session isolation.
            assert!(call("phone", "ptyRename", json!({"sessionId": sid2, "tabId": shell_tab_id, "title": "Hijack"})).is_err());
            assert!(call("phone", "ptyKill", json!({"sessionId": sid2, "tabId": shell_tab_id})).is_err());
            let renamed = call("phone", "ptyRename", json!({"sessionId": sid1, "tabId": shell_tab_id, "title": "Server"})).unwrap();
            assert_eq!(renamed["title"], "Server");
            assert_eq!(call("tablet", "ptyList", json!({"sessionId": sid1})).unwrap()["tabs"][0]["title"], "Server");

            // Kill cleans up the standalone shell so the final `panes().is_empty()` check holds.
            assert_eq!(call("phone", "ptyKill", json!({"sessionId": sid1, "tabId": shell_tab_id})).unwrap()["killed"], true);

            // Queue edit & cancel on a queued phone follow-up.
            let pending = Pending {
                queue_id: None,
                session: sid1.clone(),
                tab: tid1.clone(),
                agent: "Original".into(),
                display: "Original".into(),
                images: Vec::new(),
                permit: manager.mobile.permit(&owner, "phone", &sid1, &tid1).unwrap(),
                message: None,
            };
            manager.mobile.enqueue(pending).unwrap();
            let waiting = manager.mobile.waiting(&sid1, &tid1);
            assert_eq!(waiting.len(), 1);
            let qid = waiting[0].id.to_string();
            let edited = call("phone", "editQueued", json!({"sessionId": sid1, "tabId": tid1, "itemId": qid, "text": "Updated prompt"})).unwrap();
            assert_eq!(edited["edited"], true);
            assert_eq!(edited["queue"]["phone"][0]["text"], "Updated prompt");
            let cancelled = call("phone", "cancelQueued", json!({"sessionId": sid1, "tabId": tid1, "itemId": qid})).unwrap();
            assert_eq!(cancelled["cancelled"], true);
            assert!(cancelled["queue"]["phone"].as_array().unwrap().is_empty());
        }
        _ => unreachable!(),
    }
    assert!(manager.terminals().panes().is_empty(), "creating a session starts no agent");
    lifetime.command("runtime.detach", lease).unwrap();
}
