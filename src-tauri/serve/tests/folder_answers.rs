//! The answers a runtime gives to Claude Code's folder question for a
//! ticket's run on this computer (`harness::claude::trust::ticket`): one no
//! turn needs any more is taken back, and a runtime that is stopped in the
//! ordinary way leaves none behind.

#![cfg(unix)]

mod common;

use common::agent::{wait_until, AgentWorld, Serve};
use serde_json::{json, Value};

/// Stopped for good a moment after an answer was given, by `systemctl stop` or
/// before an uninstall. No later start would take it back, and a plain
/// `claude` in that worktree would run the hooks of its branch.
#[test]
fn a_runtime_that_is_stopped_leaves_no_folder_answered() {
    let world = AgentWorld::new();
    let (config, given) = (world.home.join(".claude/.claude.json"), world.data.join("ticket-folders.json"));
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    let accepted = json!({ "hasTrustDialogAccepted": true });
    let read = |path: &std::path::Path| -> Value { serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap() };
    // Whole at once, as the CLI and the runtime write them.
    let write = |path: &std::path::Path, value: Value| {
        std::fs::write(path.with_extension("new"), value.to_string()).unwrap();
        std::fs::rename(path.with_extension("new"), path).unwrap();
    };
    let give = |answers: &[(&str, &str)]| {
        let mut projects = json!({ "/by/the/person": accepted });
        for (folder, _) in answers {
            projects[folder] = accepted.clone();
        }
        write(&config, json!({ "projects": projects }));
        let answers: Vec<Value> = answers.iter().map(|(folder, at)| json!({ "config": config, "folder": folder, "tabs": [["session", "author"]], "at": at })).collect();
        write(&given, json!({ "answers": answers }));
    };
    give(&[]);
    let serve = Serve::start(world.machine_command(), &world.data);
    // One of a turn that is long over goes at its next look. The second time
    // it is well past its start, and hears that it is to stop.
    for _ in 0..2 {
        give(&[("/worktree/of/an/old/ticket", "2026-10-18T00:00:00Z")]);
        // Its own list is written last.
        wait_until("the old answer to be taken back", || (read(&given)["answers"] == json!([])).then_some(()));
        assert_eq!(read(&config)["projects"], json!({ "/by/the/person": accepted }));
    }

    let now = std::process::Command::new("date").args(["-u", "+%Y-%m-%dT%H:%M:%SZ"]).output().unwrap().stdout;
    give(&[("/worktree/of/a/ticket", String::from_utf8(now).unwrap().trim())]);
    // SIGTERM, and the runtime's own end.
    drop(serve);

    assert_eq!(read(&config)["projects"], json!({ "/by/the/person": accepted }));
    assert_eq!(read(&given)["answers"], json!([]));
}
