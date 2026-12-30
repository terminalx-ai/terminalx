//! Headless integration tests for Bots → Fixes through `terminalx-serve`:
//! persistent store at `bot-fixes.json`, secret and local-path scrubbing,
//! deduplication/grouping, promotion to `needs_you`, state transitions,
//! unreadable newer-build record preservation, and runtime RPC wiring.
#![cfg(unix)]
mod common;

use common::agent::{add_settings, AgentWorld, Serve};
use serde_json::{json, Value};

fn start_serve(bots_enabled: bool) -> (AgentWorld, Serve) {
    let world = AgentWorld::new();
    std::fs::create_dir_all(&world.data).unwrap();
    add_settings(&world.data, json!({"experimental": {"bots": bots_enabled}}));
    let mut command = world.command();
    command.args(["--runtime-kind", "local"]);
    let serve = Serve::start(command, &world.data);
    (world, serve)
}

#[test]
fn logging_deduplicating_scrubbing_and_transitioning_bot_fixes_works_end_to_end() {
    let (world, serve) = start_serve(true);

    // 1. Log a fix and verify bot-fixes.json exists at store root beside bot-suggestions.
    let first = serve.control("bots.fixes.log", json!({
        "title": "Skip flaky webkit warm-up retry",
        "summary": "The first webkit launch stalls when the cache is cold.",
        "project": "terminalx",
        "bot": "Atlas",
        "minutes": 4
    }));
    let fix = &first["fix"];
    let id = fix["id"].as_str().expect("fix id").to_owned();
    assert_eq!(fix["title"], "Skip flaky webkit warm-up retry");
    assert_eq!(fix["summary"], "The first webkit launch stalls when the cache is cold.");
    assert_eq!(fix["project"], "terminalx");
    assert_eq!(fix["bots"], json!(["Atlas"]));
    assert_eq!(fix["occurrences"], 1);
    assert_eq!(fix["minutesLost"], 4);
    assert_eq!(fix["state"], "suggested");
    assert!(world.data.join("bot-fixes.json").is_file());

    // 2. Recurring log with different casing/spacing groups into the same fix and appends bot.
    let second = serve.control("bots.fixes.log", json!({
        "title": "  skip flaky   webkit warm-up retry. ",
        "summary": "The first webkit launch stalls when the cache is cold.",
        "project": "TerminalX",
        "bot": "Sentry",
        "minutes": 6
    }));
    assert_eq!(second["fix"]["id"], id);
    assert_eq!(second["fix"]["occurrences"], 2);
    assert_eq!(second["fix"]["bots"], json!(["Atlas", "Sentry"]));
    assert_eq!(second["fix"]["minutesLost"], 10);
    assert_eq!(second["fix"]["state"], "suggested");

    // 3. Third occurrence promotes to needs_you and does not duplicate an existing bot name.
    let third = serve.control("bots.fixes.log", json!({
        "title": "Skip flaky webkit warm-up retry",
        "summary": "The first webkit launch stalls when the cache is cold.",
        "project": "terminalx",
        "bot": "atlas",
        "minutes": 8
    }));
    assert_eq!(third["fix"]["id"], id);
    assert_eq!(third["fix"]["occurrences"], 3);
    assert_eq!(third["fix"]["bots"], json!(["Atlas", "Sentry"]));
    assert_eq!(third["fix"]["minutesLost"], 18);
    assert_eq!(third["fix"]["state"], "needs_you");

    // 4. Secret & local-path scrubbing plus diff file extraction.
    let diff = "\
diff --git a/src/lib/api.ts b/src/lib/api.ts
--- a/src/lib/api.ts
+++ b/src/lib/api.ts
@@ -1,2 +1,2 @@
-// /Users/alice/projects/terminalx/src/lib/api.ts token=ghp_abcdefghijklmnopqrstuvwxyz0123
+// ~/projects/terminalx/src/lib/api.ts
diff --git a/scripts/check.mjs b/scripts/check.mjs
+++ b/scripts/check.mjs
+const fallback = '/home/bob/work/cache';
";
    let scrubbed = serve.control("bots.fixes.log", json!({
        "title": "Scrub /Users/alice/work/config.json token ghp_abcdefghijklmnopqrstuvwxyz0123",
        "summary": "Fails reading /home/bob/.config/secret with api_key=supersecretvalue123.",
        "project": "/Users/alice/projects/terminalx",
        "bot": "Atlas",
        "diff": diff
    }))["fix"].clone();
    let scrubbed_id = scrubbed["id"].as_str().unwrap().to_owned();
    assert!(!scrubbed["title"].as_str().unwrap().contains("alice"));
    assert!(!scrubbed["title"].as_str().unwrap().contains("ghp_"));
    assert!(!scrubbed["summary"].as_str().unwrap().contains("bob"));
    assert!(!scrubbed["summary"].as_str().unwrap().contains("supersecretvalue123"));
    assert_eq!(scrubbed["project"], "~/projects/terminalx");
    assert_eq!(scrubbed["filesChanged"], json!(["src/lib/api.ts", "scripts/check.mjs"]));

    let raw_disk = std::fs::read_to_string(world.data.join("bot-fixes.json")).unwrap();
    assert!(!raw_disk.contains("ghp_abcdefghijklmnopqrstuvwxyz0123"));
    assert!(!raw_disk.contains("supersecretvalue123"));
    assert!(!raw_disk.contains("/Users/alice/"));
    assert!(!raw_disk.contains("/home/bob/"));

    // 5. Apply transitions needs_you -> in_review -> applied, and blocks further mutations.
    let in_review = serve.control("bots.fixes.apply", json!({
        "id": id,
        "prUrl": "https://github.com/acme/repo/pull/42"
    }))["fix"].clone();
    assert_eq!(in_review["state"], "in_review");
    assert_eq!(in_review["prUrl"], "https://github.com/acme/repo/pull/42");

    let applied = serve.control("bots.fixes.apply", json!({
        "id": id,
        "markApplied": true
    }))["fix"].clone();
    assert_eq!(applied["state"], "applied");
    assert_eq!(applied["prUrl"], "https://github.com/acme/repo/pull/42");
    assert_eq!(serve.try_control("bots.fixes.dismiss", json!({"id": id}))["ok"], false);
    assert_eq!(serve.try_control("bots.fixes.apply", json!({"id": id}))["ok"], false);

    // 6. Dismiss hides from default list but shows with --all.
    let dismissed = serve.control("bots.fixes.dismiss", json!({"id": scrubbed_id}))["fix"].clone();
    assert_eq!(dismissed["state"], "dismissed");
    let listed_default = serve.control("bots.fixes.list", json!({}));
    assert_eq!(listed_default["fixes"].as_array().unwrap().len(), 1);
    let listed_all = serve.control("bots.fixes.list", json!({"all": true}));
    assert_eq!(listed_all["fixes"].as_array().unwrap().len(), 2);

    // 7. Unreadable records from newer builds are preserved untouched.
    let store_path = world.data.join("bot-fixes.json");
    let mut stored: Value = serde_json::from_str(&std::fs::read_to_string(&store_path).unwrap()).unwrap();
    stored["fixes"].as_array_mut().unwrap().push(json!({"id": "future-1", "state": "auto_merged"}));
    stored["newerTopLevel"] = json!(true);
    std::fs::write(&store_path, stored.to_string()).unwrap();

    let listed_with_unreadable = serve.control("bots.fixes.list", json!({"all": true}));
    assert_eq!(listed_with_unreadable["unreadable"], 1);

    // 8. Validation refuses empty title/summary or multiline title.
    assert_eq!(serve.try_control("bots.fixes.log", json!({"title": "   ", "summary": "Valid."}))["ok"], false);
    assert_eq!(serve.try_control("bots.fixes.log", json!({"title": "Two\nlines", "summary": "Valid."}))["ok"], false);
}

#[test]
fn bot_fixes_commands_refuse_when_bots_switch_is_off() {
    let (_world, serve) = start_serve(false);
    let response = serve.try_control("bots.fixes.list", json!({}));
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["code"], "bots_off");
}
