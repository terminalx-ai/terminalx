//! Tests for the persistent bot fixes store: atomic persistence beside
//! `bot-suggestions`, secret and local-path scrubbing, deduplication/grouping,
//! promotion to `needs_you`, state transitions, and forward compatibility.

use serde_json::json;

use super::*;
use crate::sink::BroadcastSink;

fn input(title: &str, summary: &str) -> LogInput {
    LogInput {
        title: title.into(),
        summary: summary.into(),
        project: Some("terminalx".into()),
        bot: Some("Atlas".into()),
        minutes_lost: Some(5),
        ..Default::default()
    }
}

#[test]
fn logging_a_fix_persists_to_bot_fixes_json_and_emits_changed_event() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);
    let mut events = sink.subscribe();

    let created = log(&sink, input("Cache cargo target in worktrees", "Fresh worktrees rebuild every crate from scratch.")).unwrap();
    assert_eq!(created.title, "Cache cargo target in worktrees");
    assert_eq!(created.summary, "Fresh worktrees rebuild every crate from scratch.");
    assert_eq!(created.project.as_deref(), Some("terminalx"));
    assert_eq!(created.bots, vec!["Atlas"]);
    assert_eq!(created.occurrences, 1);
    assert_eq!(created.minutes_lost, Some(5));
    assert_eq!(created.state, BotFixState::Suggested);

    // Stored at root beside `bot-suggestions`.
    assert!(crate::store::root().unwrap().join(FILE_NAME).is_file());
    let listed = listing().unwrap();
    assert_eq!(listed.revision, 1);
    assert_eq!(listed.fixes.len(), 1);
    assert_eq!(listed.fixes[0].id, created.id);

    let announced: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
        .filter(|published| &*published.event == EVENT)
        .collect();
    assert_eq!(announced.len(), 1);
}

#[test]
fn recurring_logs_deduplicate_increment_occurrences_append_bots_and_promote_to_needs_you() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);

    let first = log(&sink, LogInput {
        title: "Skip flaky webkit warm-up retry".into(),
        summary: "The first webkit launch stalls when the cache is cold.".into(),
        project: Some("terminalx".into()),
        bot: Some("Atlas".into()),
        minutes_lost: Some(4),
        ..Default::default()
    }).unwrap();
    assert_eq!(first.occurrences, 1);
    assert_eq!(first.state, BotFixState::Suggested);

    // Matching title (different case/spacing) + same project groups into the same fix.
    let second = log(&sink, LogInput {
        title: "  skip flaky   webkit warm-up retry. ".into(),
        summary: "The first webkit launch stalls when the cache is cold.".into(),
        project: Some("TerminalX".into()),
        bot: Some("Sentry".into()),
        minutes_lost: Some(6),
        ..Default::default()
    }).unwrap();
    assert_eq!(second.id, first.id);
    assert_eq!(second.occurrences, 2);
    assert_eq!(second.bots, vec!["Atlas", "Sentry"]);
    assert_eq!(second.minutes_lost, Some(10));
    assert_eq!(second.state, BotFixState::Suggested);

    // Logging again by the same bot does not duplicate the bot entry, and 3rd occurrence promotes to needs_you.
    let third = log(&sink, LogInput {
        title: "Skip flaky webkit warm-up retry".into(),
        summary: "The first webkit launch stalls when the cache is cold.".into(),
        project: Some("terminalx".into()),
        bot: Some("atlas".into()),
        minutes_lost: Some(8),
        ..Default::default()
    }).unwrap();
    assert_eq!(third.id, first.id);
    assert_eq!(third.occurrences, 3);
    assert_eq!(third.bots, vec!["Atlas", "Sentry"]);
    assert_eq!(third.minutes_lost, Some(18));
    assert_eq!(third.state, BotFixState::NeedsYou);

    // Different project stays a separate fix.
    let other_project = log(&sink, LogInput {
        title: "Skip flaky webkit warm-up retry".into(),
        summary: "The first webkit launch stalls when the cache is cold.".into(),
        project: Some("mobile".into()),
        bot: Some("Atlas".into()),
        ..Default::default()
    }).unwrap();
    assert_ne!(other_project.id, first.id);
    assert_eq!(listing().unwrap().fixes.len(), 2);
}

#[test]
fn secrets_and_local_home_paths_are_scrubbed_before_persistence() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);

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

    let saved = log(&sink, LogInput {
        title: "Scrub /Users/alice/work/config.json token ghp_abcdefghijklmnopqrstuvwxyz0123".into(),
        summary: "Fails reading /home/bob/.config/secret with api_key=supersecretvalue123.".into(),
        project: Some("/Users/alice/projects/terminalx".into()),
        bot: Some("Atlas".into()),
        diff_preview: Some(diff.into()),
        ..Default::default()
    }).unwrap();

    assert!(!saved.title.contains("alice"), "title scrubbed home path: {}", saved.title);
    assert!(!saved.title.contains("ghp_"), "title scrubbed token: {}", saved.title);
    assert!(!saved.summary.contains("bob"), "summary scrubbed home path: {}", saved.summary);
    assert!(!saved.summary.contains("supersecretvalue123"), "summary scrubbed api_key: {}", saved.summary);
    assert_eq!(saved.project.as_deref(), Some("~/projects/terminalx"));
    assert_eq!(saved.files_changed, vec!["src/lib/api.ts", "scripts/check.mjs"]);

    let raw = std::fs::read_to_string(path().unwrap()).unwrap();
    assert!(!raw.contains("ghp_abcdefghijklmnopqrstuvwxyz0123"), "raw file must not contain secret");
    assert!(!raw.contains("supersecretvalue123"), "raw file must not contain secret");
    assert!(!raw.contains("/Users/alice/"), "raw file must not contain macOS user path");
    assert!(!raw.contains("/home/bob/"), "raw file must not contain Linux user path");
}

#[test]
fn apply_and_dismiss_enforce_state_transitions_and_relogging_after_close_creates_new_fix() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);

    let fix = log(&sink, input("Pin pnpm store path", "Offline worktrees miss the shared pnpm cache.")).unwrap();
    let in_review = apply(&sink, &fix.id, Some("https://github.com/acme/repo/pull/42"), false).unwrap();
    assert_eq!(in_review.state, BotFixState::InReview);
    assert_eq!(in_review.pr_url.as_deref(), Some("https://github.com/acme/repo/pull/42"));

    let applied = apply(&sink, &fix.id, None, true).unwrap();
    assert_eq!(applied.state, BotFixState::Applied);
    assert_eq!(applied.pr_url.as_deref(), Some("https://github.com/acme/repo/pull/42"));

    // Cannot dismiss or re-apply an already applied fix.
    assert!(dismiss(&sink, &fix.id).is_err());
    assert!(apply(&sink, &fix.id, None, false).is_err());

    // Logging the same issue after it was applied creates a fresh fix rather than reopening the closed one.
    let again = log(&sink, input("Pin pnpm store path", "Offline worktrees miss the shared pnpm cache.")).unwrap();
    assert_ne!(again.id, fix.id);
    assert_eq!(again.state, BotFixState::Suggested);

    let dismissed = dismiss(&sink, &again.id).unwrap();
    assert_eq!(dismissed.state, BotFixState::Dismissed);
    assert!(dismiss(&sink, &again.id).is_err());
    assert!(apply(&sink, &again.id, None, false).is_err());
}

#[test]
fn unreadable_records_from_newer_builds_are_preserved_untouched() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);

    let fix = log(&sink, input("Warm test database", "Integration tests time out on first boot.")).unwrap();
    let file_path = path().unwrap();
    let mut stored: Value = serde_json::from_str(&std::fs::read_to_string(&file_path).unwrap()).unwrap();
    stored["fixes"].as_array_mut().unwrap().push(json!({"id": "future-1", "state": "auto_merged"}));
    stored["fixes"][0]["extraField"] = json!("kept");
    stored["newerTopLevel"] = json!(true);
    std::fs::write(&file_path, stored.to_string()).unwrap();

    let listed = listing().unwrap();
    assert_eq!(listed.fixes.len(), 1);
    assert_eq!(listed.unreadable, 1);

    dismiss(&sink, &fix.id).unwrap();
    let after: Value = serde_json::from_str(&std::fs::read_to_string(&file_path).unwrap()).unwrap();
    assert_eq!(after["newerTopLevel"], true);
    assert_eq!(after["fixes"][0]["extraField"], "kept");
    assert!(after["fixes"].as_array().unwrap().iter().any(|entry| entry["id"] == "future-1"));
}

#[test]
fn empty_title_or_summary_is_refused() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);

    assert!(log(&sink, input("   ", "Some summary.")).is_err());
    assert!(log(&sink, input("Valid title", "   ")).is_err());
    assert!(log(&sink, input("Two\nlines", "Valid summary.")).is_err());
}

#[test]
fn logging_directly_as_closed_state_is_refused_and_base64_bearer_and_url_creds_are_scrubbed() {
    let _home = crate::store::temp_home();
    let sink = BroadcastSink::new(64);

    assert!(log(&sink, LogInput { state: Some(BotFixState::Applied), ..input("Skip review", "Cannot log applied.") }).is_err());
    assert!(log(&sink, LogInput { state: Some(BotFixState::Dismissed), ..input("Skip review", "Cannot log dismissed.") }).is_err());

    let saved = log(&sink, LogInput {
        title: "Proxy auth failed for https://alice:s3cr3tPass@registry.example.com/pkg".into(),
        summary: "Header Authorization: Bearer abcDEF0123+/=456789~ failed.".into(),
        ..input("t", "s")
    }).unwrap();
    assert!(!saved.title.contains("s3cr3tPass"), "URL password leaked: {}", saved.title);
    assert!(saved.title.contains("https://[redacted]@registry.example.com/pkg"), "{}", saved.title);
    assert!(!saved.summary.contains("abcDEF0123+/=456789~"), "Base64 bearer leaked: {}", saved.summary);
    assert!(saved.summary.contains("Bearer [redacted]"), "{}", saved.summary);
}
