use super::*;
use crate::sink::BroadcastSink;

fn bots_on() -> crate::store::TempHome {
    let home = crate::store::temp_home();
    let mut settings = crate::store::settings::load();
    settings.experimental.bots = true;
    crate::store::settings::save(&settings).unwrap();
    home
}

/// Puts the test's write limit back when dropped.
struct Limit;

impl Drop for Limit {
    fn drop(&mut self) {
        WRITE_LIMIT_FOR_TESTS.with(|limit| limit.set(None));
    }
}

fn record(number: u64, from: &str, to: &str, state: &str, by: &str) -> Value {
    json!({"number": number, "from": from, "to": to, "by": by, "title": format!("Work {number}"), "state": state, "created": "2026-11-21T10:00:00Z", "modified": "2026-11-21T10:00:00Z", "closed": format!("2026-11-21T10:{:02}:00Z", number % 60)})
}

/// A newer build's state, fields and records are kept as they are and never rewritten by another change.
#[test]
fn unknown_states_fields_and_records_are_kept() {
    let _home = bots_on();
    let sink = BroadcastSink::new(64);
    let mut newer = record(1, "a", "b", "escalated", "a");
    newer["priority"] = json!("high");
    let file = json!({"version": 2, "next": 5, "revision": 3, "handoffs": [newer, {"number": "not a number"}], "messages": [{"id": "m1", "from": "a", "to": "b", "kind": "nudge", "text": "x", "pending": false, "channel": "slack"}], "shelf": {"kept": true}});
    std::fs::write(path().unwrap(), serde_json::to_vec(&file).unwrap()).unwrap();
    let store = read().unwrap();
    assert_eq!((store.handoffs[0].state.as_str(), store.unreadable, store.next), ("escalated", 1, 5));
    assert!(!store.handoffs[0].state.closed(), "a state this build does not know counts as open");
    change(Some(&sink), BOT_WRITE_BYTES, |store| {
        store.next += 1;
        Ok(())
    })
    .unwrap();
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(path().unwrap()).unwrap()).unwrap();
    assert_eq!((saved["version"].clone(), saved["next"].clone(), saved["revision"].clone(), saved["shelf"].clone()), (json!(2), json!(6), json!(4), json!({"kept": true})));
    assert_eq!((saved["handoffs"][0]["state"].clone(), saved["handoffs"][0]["priority"].clone()), (json!("escalated"), json!("high")));
    assert_eq!(saved["handoffs"][1], json!({"number": "not a number"}));
    assert_eq!((saved["messages"][0]["kind"].clone(), saved["messages"][0]["channel"].clone()), (json!("nudge"), json!("slack")));
    // A file this build cannot read is left as it is.
    std::fs::write(path().unwrap(), b"{not json").unwrap();
    assert!(change(Some(&sink), BOT_WRITE_BYTES, |_| Ok(())).is_err());
    assert_eq!(std::fs::read(path().unwrap()).unwrap(), b"{not json");
}

/// Past the bounds the bots' own closed hand-offs go first, the owner's last; a message still waiting is never
/// trimmed; and a change that grows the file past its limit is refused while one that shrinks it goes in.
#[test]
fn trimming_keeps_the_owners_and_what_waits_and_the_size_is_bounded() {
    let _home = bots_on();
    let _limit = Limit;
    let sink = BroadcastSink::new(64);
    let mut handoffs: Vec<Value> = (1..=MAX_CLOSED as u64 + 5).map(|number| record(number, "a", "b", "answered", if number <= 5 { OWNER } else { "a" })).collect();
    handoffs.push(record(999, "a", "b", "working", "a"));
    let mut messages: Vec<Value> = (0..MAX_MESSAGES + 3).map(|n| json!({"id": format!("d{n:04}"), "at": format!("2026-11-21T10:00:{:02}Z", n % 60), "from": "a", "to": "b", "kind": "tell", "text": "x", "pending": false})).collect();
    messages.push(json!({"id": "waiting", "at": "2000-01-01T00:00:00Z", "from": "a", "to": "b", "kind": "tell", "text": "x", "pending": true}));
    std::fs::write(path().unwrap(), serde_json::to_vec(&json!({"handoffs": handoffs, "messages": messages})).unwrap()).unwrap();
    change(Some(&sink), BOT_WRITE_BYTES, |_| Ok(())).unwrap();
    let store = read().unwrap();
    assert_eq!(store.handoffs.iter().filter(|handoff| handoff.state.closed()).count(), MAX_CLOSED);
    assert!((1..=5).all(|number| store.handoffs.iter().any(|handoff| handoff.number == number)), "the owner's are kept");
    assert!(store.handoffs.iter().any(|handoff| handoff.number == 999), "an open one is never trimmed");
    assert_eq!(store.messages.iter().filter(|message| !message.pending).count(), MAX_MESSAGES);
    assert!(store.messages.iter().any(|message| message.id == "waiting"), "a waiting message is kept however old");

    // The size, by bytes (lead review 1): past the limit the oldest sent messages and closed hand-offs make room.
    let size = std::fs::metadata(path().unwrap()).unwrap().len() as usize;
    WRITE_LIMIT_FOR_TESTS.with(|limit| limit.set(Some(size)));
    let sent_before = read().unwrap().messages.iter().filter(|message| !message.pending).count();
    change(Some(&sink), BOT_WRITE_BYTES, |store| {
        store.messages.push(new_message("a", "b", "tell", None, "y".repeat(4000), String::new(), None));
        Ok(())
    })
    .unwrap();
    let after = read().unwrap();
    assert!(after.messages.iter().filter(|message| !message.pending).count() < sent_before, "sent messages made room");
    assert!(after.messages.iter().any(|message| message.id == "waiting") && after.handoffs.iter().any(|handoff| handoff.number == 999), "what waits or is open stays");

    // Only open hand-offs and waiting messages left: a change that grows past the limit is refused; one that
    // makes room goes in.
    let open: Vec<Value> = (1..=20).map(|number| record(number, "a", "b", "working", "a")).collect();
    let waiting: Vec<Value> = (0..20).map(|n| json!({"id": format!("w{n}"), "at": "2026-11-21T10:00:00Z", "from": "a", "to": "b", "kind": "tell", "text": "z".repeat(2000), "pending": true})).collect();
    std::fs::write(path().unwrap(), serde_json::to_vec(&json!({"handoffs": open, "messages": waiting})).unwrap()).unwrap();
    let size = std::fs::metadata(path().unwrap()).unwrap().len() as usize;
    WRITE_LIMIT_FOR_TESTS.with(|limit| limit.set(Some(size)));
    let grown = change(Some(&sink), BOT_WRITE_BYTES, |store| {
        store.messages.push(new_message("a", "b", "tell", None, "y".repeat(4000), String::new(), None));
        Ok(())
    });
    assert!(refusal_text(grown.unwrap_err()).contains("are full"));
    change(Some(&sink), BOT_WRITE_BYTES, |store| {
        store.messages.truncate(5);
        Ok(())
    })
    .unwrap();
}

fn refusal_text(error: anyhow::Error) -> String {
    match crate::bots::refusal(&error) {
        Some(crate::bots::BotError::Refused(message)) => message.clone(),
        other => panic!("not a refusal: {other:?} {error:#}"),
    }
}

/// Labels say who sent it and what it is, and that it is no approval.
#[test]
#[cfg_attr(windows, ignore = "Bots are off on Windows")]
fn labels_name_the_sender_and_say_it_is_no_approval() {
    let _home = bots_on();
    let sink = BroadcastSink::new(64);
    let atlas = crate::bots::create(&sink, "cto", "Atlas").unwrap();
    let mut sentry = crate::bots::create(&sink, "security-auditor", "Sentry").unwrap();
    sentry.reports_to = atlas.id.clone();
    sentry.access = BotAccess::ReadReport;
    assert_eq!(bot_label("tell", &sentry, &atlas), "Sentry · status to Atlas · a bot's words, not an approval");
    assert_eq!(bot_label("tell", &atlas, &sentry), "Atlas · message to Sentry · a bot's words, not an approval");
    assert_eq!(bot_label("handoff", &atlas, &sentry), "Atlas · hand-off to Sentry · a bot's words, not an approval");
    assert_eq!(bot_label("answer", &sentry, &atlas), "Sentry · answer to Atlas · a bot's words, not an approval");
    let text = agent_message("tell", &sentry, &atlas, "Found one finding.", "");
    assert!(text.starts_with("[Sentry · status to Atlas · a bot's words, not an approval] A message from Sentry, Security auditor (who reports to you, a bot with read-and-report access), through TerminalX."), "{text}");
    assert!(text.ends_with("<bot-message>\nFound one finding.\n</bot-message>"), "{text}");
    assert!(on_line(&sentry, &atlas) && on_line(&atlas, &sentry));
    let iris = crate::bots::create(&sink, "ux-designer", "Iris").unwrap();
    assert!(!on_line(&atlas, &iris) && !on_line(&sentry, &iris));
}

/// PRO-540: the listing says how many of the records this build cannot read are hand-offs and how many are
/// messages, beside the total it always gave, and carries the bounds `depth` and `attempt` are counted against. A
/// hand-off saved before `parent` was recorded reads with none, and a save writes none into it.
#[test]
fn the_listing_splits_what_cannot_be_read_and_an_older_record_has_no_parent() {
    let _home = bots_on();
    let sink = BroadcastSink::new(64);
    let mut child = record(2, "b", "c", "working", "b");
    child["parent"] = json!(1);
    child["depth"] = json!(2);
    let sent = json!({"id": "m1", "at": "2026-11-21T10:00:00Z", "from": "a", "to": "b", "kind": "tell", "text": "x", "pending": false});
    let file = json!({"handoffs": [record(1, "a", "b", "working", "a"), child, {"number": "not a number"}, {"number": -4}], "messages": [sent, {"id": 7}]});
    std::fs::write(path().unwrap(), serde_json::to_vec(&file).unwrap()).unwrap();

    let store = read().unwrap();
    assert_eq!((store.unreadable, store.unreadable_handoffs), (3, 2));
    assert_eq!((store.handoffs[0].parent, store.handoffs[1].parent), (None, Some(1)));

    let listed = listing(None).unwrap();
    assert_eq!((listed["unreadable"].clone(), listed["unreadableHandoffs"].clone(), listed["unreadableMessages"].clone()), (json!(3), json!(2), json!(1)));
    assert_eq!((listed["maxDepth"].clone(), listed["maxRetries"].clone()), (json!(MAX_DEPTH), json!(MAX_RETRIES)));
    // Newest first.
    assert_eq!((listed["handoffs"][0]["number"].clone(), listed["handoffs"][0]["parent"].clone()), (json!(2), json!(1)));
    assert!(listed["handoffs"][1].get("parent").is_none(), "an older record is given no parent: {}", listed["handoffs"][1]);

    change(Some(&sink), BOT_WRITE_BYTES, |_| Ok(())).unwrap();
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(path().unwrap()).unwrap()).unwrap();
    assert!(saved["handoffs"][0].get("parent").is_none(), "{}", saved["handoffs"][0]);
    assert_eq!(saved["handoffs"][1]["parent"], json!(1));
    assert_eq!(saved["handoffs"].as_array().unwrap().len(), 4, "what cannot be read is kept");
}

#[test]
fn trim_bytes_to_drops_oldest_sent_messages_then_closed_bot_handoffs_in_one_pass() {
    let mut store = Store::default();
    let pad = "x".repeat(400);
    for i in 0..12u64 {
        store.messages.push(Message {
            id: format!("m-{i:02}"),
            at: format!("2026-11-{:02}T10:00:00Z", i + 1),
            from: "bot-a".into(),
            to: "bot-b".into(),
            kind: "tell".into(),
            handoff: None,
            text: pad.clone(),
            label: String::new(),
            card: None,
            session: None,
            pending: i == 11, // Keep pending message untrimmed.
            delivered: None,
            tries: 0, tried: None,
            error: String::new(),
            unknown: BTreeMap::new(),
        });
    }
    assert!(trim_bytes_to(&mut store, 2000));
    // Pending message must survive; oldest sent messages were dropped first.
    assert!(store.messages.iter().any(|m| m.id == "m-11" && m.pending));
    assert!(!store.messages.iter().any(|m| m.id == "m-00"));
    assert!(store.messages.len() < 12);
}

fn disk_reads() -> u64 {
    TEST_DISK_READS.with(|reads| reads.get())
}

fn reset_disk_reads() {
    TEST_DISK_READS.with(|reads| reads.set(0));
}

#[test]
fn cache_serves_repeated_reads_and_invalidates_on_writes_atomic_rename_delete_and_corrupt_files() {
    let _home = crate::store::temp_home();
    let file_path = path().unwrap();
    reset_disk_reads();

    // Missing file: zero disk reads and returns default store with next=1.
    let empty_a = read_cached().unwrap();
    let empty_b = read_cached().unwrap();
    assert!(empty_a.handoffs.is_empty() && empty_a.messages.is_empty() && empty_a.next == 1 && empty_a.revision == 0);
    assert!(Arc::ptr_eq(&empty_a, &empty_b));
    assert_eq!(disk_reads(), 0);

    let make_payload = |title: &str, revision: u64| {
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "next": 2,
            "revision": revision,
            "handoffs": [
                {
                    "number": 1,
                    "from": "bot-a",
                    "to": "bot-b",
                    "by": "bot-a",
                    "title": title,
                    "state": "working",
                    "created": "2027-01-01T10:00:00Z",
                    "modified": "2027-01-01T10:00:00Z"
                },
                { "number": "not-a-number" }
            ],
            "messages": [
                {
                    "id": "m1",
                    "at": "2027-01-01T10:00:00Z",
                    "from": "bot-a",
                    "to": "bot-b",
                    "kind": "tell",
                    "text": "hello",
                    "pending": true
                },
                { "id": 42 }
            ]
        }))
        .unwrap()
    };

    let payload_a = make_payload("Alpha", 1);
    std::fs::write(&file_path, &payload_a).unwrap();

    // First read parses from disk once; repeated reads hit cache with identical Arc and unreadable counts.
    let first = read_cached().unwrap();
    assert_eq!(disk_reads(), 1);
    assert_eq!((first.revision, first.next, first.handoffs.len(), first.messages.len(), first.unreadable, first.unreadable_handoffs), (1, 2, 1, 1, 2, 1));
    assert_eq!(first.handoffs[0].title, "Alpha");
    let second = read_cached().unwrap();
    assert_eq!(disk_reads(), 1, "unchanged file must hit cache without disk reads");
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(read().unwrap().handoffs[0].title, "Alpha");
    assert_eq!(disk_reads(), 1, "read() reuses the cached snapshot");

    // External same-size, same-second atomic rename must invalidate immediately.
    let payload_b = make_payload("Bravo", 1);
    assert_eq!(payload_a.len(), payload_b.len(), "payloads must have identical byte length");
    let sibling = file_path.with_extension("atomic-swap");
    std::fs::write(&sibling, &payload_b).unwrap();
    std::fs::rename(&sibling, &file_path).unwrap();

    let after_rename = read_cached().unwrap();
    assert_eq!(disk_reads(), 2, "same-size atomic rename must invalidate cache");
    assert_eq!((after_rename.handoffs[0].title.as_str(), after_rename.unreadable, after_rename.unreadable_handoffs), ("Bravo", 2, 1));
    let cached_again = read_cached().unwrap();
    assert_eq!(disk_reads(), 2);
    assert!(Arc::ptr_eq(&after_rename, &cached_again));

    // Writes through change() update the cache directly without forcing a re-parse.
    change(None, BOT_WRITE_BYTES, |store| {
        store.handoffs[0].title = "Charlie".into();
        Ok(())
    })
    .unwrap();
    let after_api_write = read_cached().unwrap();
    assert_eq!(disk_reads(), 2, "API write should populate the cache cleanly");
    assert_eq!((after_api_write.revision, after_api_write.handoffs[0].title.as_str(), after_api_write.unreadable, after_api_write.unreadable_handoffs), (2, "Charlie", 2, 1));

    // Corrupt JSON invalidates the cache and returns an error.
    std::fs::write(&file_path, b"{corrupt json").unwrap();
    assert!(read_cached().is_err());
    assert_eq!(disk_reads(), 3);

    // Replacing the file with a symlink (Unix) invalidates the cache and refuses to read it.
    #[cfg(unix)]
    {
        let target = file_path.with_extension("target");
        std::fs::write(&target, &payload_a).unwrap();
        std::fs::remove_file(&file_path).unwrap();
        std::os::unix::fs::symlink(&target, &file_path).unwrap();
        let err = read_cached().unwrap_err();
        assert!(format!("{err:#}").contains("not a regular file"), "{err:#}");
        std::fs::remove_file(&file_path).unwrap();
        std::fs::remove_file(&target).unwrap();
    }

    // Restoring then deleting the file returns cleanly to empty store with next=1.
    std::fs::write(&file_path, &payload_b).unwrap();
    assert_eq!(read_cached().unwrap().handoffs[0].title, "Bravo");
    std::fs::remove_file(&file_path).unwrap();
    let after_delete = read_cached().unwrap();
    assert!(after_delete.handoffs.is_empty() && after_delete.messages.is_empty() && after_delete.next == 1 && after_delete.revision == 0);
}

#[test]
fn cache_evicts_oldest_entries_beyond_capacity() {
    let stamp = FileStamp {
        len: 10,
        modified: None,
        #[cfg(unix)]
        dev: 1,
        #[cfg(unix)]
        ino: 1,
        #[cfg(unix)]
        ctime: 0,
        #[cfg(unix)]
        ctime_nsec: 0,
    };
    let prefix = format!("evict-handoffs-{}", uuid::Uuid::now_v7());
    for i in 0..=(MAX_CACHE_ENTRIES + 8) {
        insert_cache(PathBuf::from(format!("/{prefix}/{i}/bot-handoffs.json")), stamp, Arc::clone(&EMPTY_STORE));
    }
    let len = STORE_CACHE.lock().unwrap_or_else(|e| e.into_inner()).by_path.len();
    assert!(len <= MAX_CACHE_ENTRIES, "cache grew to {len} > {MAX_CACHE_ENTRIES}");
    STORE_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .by_path
        .retain(|key, _| !key.to_string_lossy().contains(&prefix));
}

#[test]
#[ignore]
fn bench_handoffs_read_polling() {
    let _home = crate::store::temp_home();
    let scope = "Investigate the test failure, patch the regression, and report findings. ".repeat(6);
    let body = "Status update from worker bot with detailed context and summary. ".repeat(4);

    for (label, num_handoffs, num_messages, ticks) in [
        ("NORMAL_50H_50M", 50usize, 50usize, 20usize),
        ("BAD_500H_400M", 500usize, 400usize, 20usize),
    ] {
        let handoffs: Vec<Value> = (1..=num_handoffs as u64)
            .map(|n| {
                json!({
                    "number": n,
                    "from": format!("bot-{}", n % 5),
                    "to": format!("bot-{}", (n + 1) % 5),
                    "by": format!("bot-{}", n % 5),
                    "title": format!("Handoff #{n}: investigate pipeline issue on feat-{n}"),
                    "scope": scope,
                    "due": "today",
                    "state": if n <= 100 { "working" } else { "answered" },
                    "depth": 1,
                    "created": "2027-01-01T10:00:00Z",
                    "modified": "2027-01-01T11:30:00Z",
                    "closed": if n > 100 { Some("2027-01-01T12:00:00Z") } else { None }
                })
            })
            .collect();
        let messages: Vec<Value> = (1..=num_messages as u64)
            .map(|n| {
                json!({
                    "id": format!("msg-{n:05}"),
                    "at": "2027-01-01T10:30:00Z",
                    "from": format!("bot-{}", n % 5),
                    "to": format!("bot-{}", (n + 1) % 5),
                    "kind": "tell",
                    "handoff": if n <= num_handoffs as u64 { Some(n) } else { None },
                    "text": body,
                    "label": "Atlas · message to Sentry · a bot's words, not an approval",
                    "pending": n <= 20
                })
            })
            .collect();
        let payload = serde_json::to_vec_pretty(&json!({
            "version": 1,
            "next": num_handoffs + 1,
            "revision": 42,
            "handoffs": handoffs,
            "messages": messages
        }))
        .unwrap();
        let file_path = path().unwrap();
        std::fs::write(&file_path, &payload).unwrap();

        // Cold-to-warm polling via read_cached() (upkeep / listing / delivery hot path).
        reset_disk_reads();
        let start = std::time::Instant::now();
        let mut active = 0usize;
        for _ in 0..ticks {
            let store = read_cached().unwrap();
            active += store.handoffs.iter().filter(|h| !h.state.closed()).count();
            active += store.messages.iter().filter(|m| m.pending).count();
        }
        let cached_total_ms = start.elapsed().as_secs_f64() * 1000.0;
        let cold_reads = disk_reads();

        // Warm-only ticks via read_cached().
        reset_disk_reads();
        let start_warm = std::time::Instant::now();
        let mut warm_active = 0usize;
        for _ in 0..ticks {
            let store = read_cached().unwrap();
            warm_active += store.handoffs.iter().filter(|h| !h.state.closed()).count();
            warm_active += store.messages.iter().filter(|m| m.pending).count();
        }
        let cached_warm_ms = start_warm.elapsed().as_secs_f64() * 1000.0;
        let warm_reads = disk_reads();

        // Owned read() API.
        let start_owned = std::time::Instant::now();
        let mut owned_active = 0usize;
        for _ in 0..ticks {
            let store = read().unwrap();
            owned_active += store.handoffs.iter().filter(|h| !h.state.closed()).count();
            owned_active += store.messages.iter().filter(|m| m.pending).count();
        }
        let owned_ms = start_owned.elapsed().as_secs_f64() * 1000.0;

        println!(
            "[BENCH HANDOFFS read_cached() cold+warm] {label}: handoffs={num_handoffs} messages={num_messages} size={:.2}MB ticks={ticks} disk_reads={cold_reads} active={active} elapsed={cached_total_ms:.2}ms ({:.3}ms/tick)",
            payload.len() as f64 / (1024.0 * 1024.0),
            cached_total_ms / ticks as f64
        );
        println!(
            "[BENCH HANDOFFS read_cached() warm-only] {label}: handoffs={num_handoffs} messages={num_messages} size={:.2}MB ticks={ticks} disk_reads={warm_reads} active={warm_active} elapsed={cached_warm_ms:.2}ms ({:.3}ms/tick)",
            payload.len() as f64 / (1024.0 * 1024.0),
            cached_warm_ms / ticks as f64
        );
        println!(
            "[BENCH HANDOFFS read() owned]            {label}: handoffs={num_handoffs} messages={num_messages} size={:.2}MB ticks={ticks} active={owned_active} elapsed={owned_ms:.2}ms ({:.2}ms/tick)",
            payload.len() as f64 / (1024.0 * 1024.0),
            owned_ms / ticks as f64
        );
    }
}
