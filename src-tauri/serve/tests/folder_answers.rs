//! The answers a runtime gives to Claude Code's folder question for a
//! ticket's run on this computer (`harness::claude::trust::ticket`): one that
//! is stopped in the ordinary way leaves none behind.

#![cfg(unix)]

mod common;

use common::agent::{AgentWorld, Serve};
use serde_json::{json, Value};

/// Stopped for good a second after an answer was given, by `systemctl stop` or
/// before an uninstall. No later start would take it back, and a plain
/// `claude` in that worktree would run the hooks of its branch.
#[test]
fn a_runtime_that_is_stopped_leaves_no_folder_answered() {
    let world = AgentWorld::new();
    let config = world.home.join(".claude/.claude.json");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    let accepted = json!({ "hasTrustDialogAccepted": true });
    std::fs::write(&config, json!({ "projects": { "/by/the/person": accepted, "/worktree/of/a/ticket": accepted } }).to_string()).unwrap();
    let serve = Serve::start(world.machine_command(), &world.data);
    let now = std::process::Command::new("date").args(["-u", "+%Y-%m-%dT%H:%M:%SZ"]).output().unwrap().stdout;
    let now = String::from_utf8(now).unwrap().trim().to_string();
    let given = json!({ "answers": [{ "config": config, "folder": "/worktree/of/a/ticket", "tabs": [["session", "author"]], "at": now }] });
    std::fs::write(world.data.join("ticket-folders.json"), given.to_string()).unwrap();

    // SIGTERM, and the runtime's own end.
    drop(serve);

    let read = |path: &std::path::Path| -> Value { serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap() };
    assert_eq!(read(&config)["projects"], json!({ "/by/the/person": accepted }));
    assert_eq!(read(&world.data.join("ticket-folders.json"))["answers"], json!([]));
}
