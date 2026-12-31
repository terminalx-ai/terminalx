use super::*;
use serde_json::json;
use std::fs;
use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant};

const T: i64 = 1_700_000_000_000;

#[test]
fn another_runtime_cannot_overwrite_the_profile() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    c.record_pr("https://github.com/o/r/pull/1", T).unwrap();
    assert!(Collector::open(dir.path().into(), T).is_err());
    assert_eq!(
        read_snapshot(&dir.path().join(FILE))
            .unwrap()
            .unwrap()
            .prs
            .len(),
        1
    );
    drop(c);
    assert_eq!(
        Collector::open(dir.path().into(), T)
            .unwrap()
            .summary()
            .prs_created,
        1
    );
}

fn tick(
    c: &mut Collector,
    key: &str,
    state: TabStatus,
    source: Source,
    clock: Instant,
    ms: u64,
) -> bool {
    c.transition(
        key,
        state,
        source,
        T + ms as i64,
        clock + Duration::from_millis(ms),
    )
    .unwrap()
}

#[test]
fn repeated_cycles_waits_duplicates_and_replayed_completion() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    let clock = Instant::now();
    assert!(tick(
        &mut c,
        "claude",
        TabStatus::InProgress,
        Source::Live,
        clock,
        0
    ));
    for i in 1..25 {
        assert!(!tick(
            &mut c,
            "claude",
            TabStatus::InProgress,
            Source::Live,
            clock,
            i
        ));
    }
    tick(
        &mut c,
        "claude",
        TabStatus::InProgress,
        Source::Replay,
        clock,
        50,
    );
    tick(
        &mut c,
        "claude",
        TabStatus::Waiting,
        Source::Live,
        clock,
        100,
    );
    tick(
        &mut c,
        "claude",
        TabStatus::InProgress,
        Source::Live,
        clock,
        1000,
    );
    tick(
        &mut c,
        "claude",
        TabStatus::Completed,
        Source::Replay,
        clock,
        1200,
    );
    tick(
        &mut c,
        "claude",
        TabStatus::Completed,
        Source::Live,
        clock,
        5000,
    );
    tick(
        &mut c,
        "claude",
        TabStatus::InProgress,
        Source::Live,
        clock,
        6000,
    );
    tick(&mut c, "claude", TabStatus::Idle, Source::Live, clock, 6100);
    assert_eq!(c.summary().agents_spawned, 3);
    assert_eq!(c.summary().agent_time_ms, 400);
}

#[test]
fn cold_replay_never_opens_or_rearms_timing() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    let clock = Instant::now();
    tick(
        &mut c,
        "codex",
        TabStatus::InProgress,
        Source::Replay,
        clock,
        0,
    );
    tick(
        &mut c,
        "codex",
        TabStatus::InProgress,
        Source::Live,
        clock,
        100,
    );
    tick(
        &mut c,
        "codex",
        TabStatus::Completed,
        Source::Replay,
        clock,
        500,
    );
    assert_eq!(c.summary().agents_spawned, 0);
    assert_eq!(c.summary().agent_time_ms, 0);
    tick(
        &mut c,
        "codex",
        TabStatus::InProgress,
        Source::Live,
        clock,
        1000,
    );
    c.shutdown(T + 1300, clock + Duration::from_millis(1300))
        .unwrap();
    c.shutdown(T + 5000, clock + Duration::from_millis(5000))
        .unwrap();
    assert!(!tick(
        &mut c,
        "late-hook",
        TabStatus::InProgress,
        Source::Live,
        clock,
        6000
    ));
    assert_eq!(c.summary().agents_spawned, 1);
    assert_eq!(c.summary().agent_time_ms, 300);
}

#[test]
fn wall_clock_changes_do_not_change_work_duration() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    let clock = Instant::now();
    c.transition("s/t", TabStatus::InProgress, Source::Live, T, clock)
        .unwrap();
    c.transition(
        "s/t",
        TabStatus::Idle,
        Source::Live,
        T - 10_000,
        clock + Duration::from_millis(100),
    )
    .unwrap();
    assert_eq!(c.summary().agent_time_ms, 100);
}

#[test]
fn pruning_deletion_restart_and_pr_rediscovery_preserve_totals() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    let clock = Instant::now();
    tick(&mut c, "s/t", TabStatus::InProgress, Source::Live, clock, 0);
    tick(&mut c, "s/t", TabStatus::Idle, Source::Live, clock, 250);
    c.record_pr(
        "https://GitHub.com/Owner/Repo/pull/17?tab=files#review",
        T + 300,
    )
    .unwrap();
    let original = c.summary();
    // Detailed history retention is separate from all aggregate fields/IDs.
    for i in 0..MAX_EVENTS + 10 {
        c.data.remember(ActivityEvent {
            id: i.to_string(),
            at: T + 1000,
            kind: "diagnostic".into(),
            key: "s/t".into(),
            duration_ms: 0,
        });
    }
    assert_eq!(c.data.events.len(), MAX_EVENTS);
    c.save().unwrap();
    fs::create_dir_all(dir.path().join("sessions/s")).unwrap();
    fs::remove_dir_all(dir.path().join("sessions")).unwrap();
    drop(c);
    let mut c = Collector::open(dir.path().into(), T + 10_000).unwrap();
    c.record_pr("http://github.com/owner/repo/pull/017/", T + 20_000)
        .unwrap();
    assert_eq!(c.summary().agents_spawned, original.agents_spawned);
    assert_eq!(c.summary().agent_time_ms, 250);
    assert_eq!(c.summary().prs_created, 1);
    assert_eq!(c.summary().tracking_since, original.tracking_since);
}

#[test]
fn abrupt_restart_retains_start_without_counting_downtime() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    tick(
        &mut c,
        "s/t",
        TabStatus::InProgress,
        Source::Live,
        Instant::now(),
        0,
    );
    drop(c); // no shutdown/stop boundary
    let mut c = Collector::open(dir.path().into(), T + 86_400_000).unwrap();
    tick(
        &mut c,
        "s/t",
        TabStatus::Completed,
        Source::Replay,
        Instant::now(),
        86_400_000,
    );
    assert_eq!(c.summary().agents_spawned, 1);
    assert_eq!(c.summary().agent_time_ms, 0);
}

#[test]
fn unreadable_snapshots_are_preserved_and_valid_backup_is_used() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    c.record_pr("https://github.com/o/r/pull/1", T).unwrap();
    // The backup holds what was last saved for certain, as when the runtime stops.
    c.save_durable().unwrap();
    drop(c);
    fs::write(dir.path().join(FILE), "{broken").unwrap();
    let c = Collector::open(dir.path().into(), T).unwrap();
    assert_eq!(c.summary().prs_created, 1);
    assert!(c.summary().accounting_error.is_some());
    drop(c);
    // Unreadable, but not for good: a newer version wrote the other one. Nothing is touched.
    let newer = r#"{"schemaVersion":99}"#;
    fs::write(dir.path().join(FILE), "{broken").unwrap();
    fs::write(dir.path().join(BACKUP), newer).unwrap();
    assert!(Collector::open(dir.path().into(), T).is_err());
    assert_eq!(fs::read_to_string(dir.path().join(FILE)).unwrap(), "{broken");
    assert_eq!(fs::read_to_string(dir.path().join(BACKUP)).unwrap(), newer);
}

#[test]
fn a_crash_that_empties_both_snapshots_does_not_stop_the_counting_for_good() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    drop(Collector::open(root.into(), T).unwrap());
    let zeros = vec![0u8; 64];
    fs::write(root.join(FILE), &zeros).unwrap();
    fs::write(root.join(BACKUP), &zeros).unwrap();
    pending::keep(root, &ActivityEvent::work(START, "s/t", T + 1100, 0), Some(T + 1000)).unwrap();

    let c = Collector::open(root.into(), T + 5000).unwrap();
    assert_eq!(c.summary().agents_spawned, 1, "what was kept aside meanwhile counts");
    assert_eq!(c.summary().accounting_error.as_deref(), Some(STARTED_ANEW));
    drop(c);
    let kept: Vec<_> = fs::read_dir(root).unwrap().map(|entry| entry.unwrap())
        .filter(|entry| entry.file_name().to_string_lossy().contains(".corrupt.")).collect();
    assert_eq!(kept.len(), 2, "nothing is deleted");
    assert!(kept.iter().all(|entry| fs::read(entry.path()).unwrap() == zeros));

    let c = Collector::open(root.into(), T + 6000).unwrap();
    assert_eq!((c.summary().agents_spawned, c.summary().accounting_error), (1, None), "said once");
}

#[test]
fn the_backup_is_always_a_snapshot_that_reached_the_disk() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let prs = |file: &str| read_snapshot(&root.join(file)).unwrap().map(|data| data.prs.len());
    let mut c = Collector::open(root.into(), T).unwrap();
    for number in 1..=3 {
        c.record_pr(&format!("https://github.com/o/r/pull/{number}"), T).unwrap();
        // The three may still be on their way to the disk; the one from the start is not.
        assert_eq!((prs(FILE), prs(BACKUP)), (Some(number), Some(0)));
    }
    // Now and then a save waits for the disk, and the next backup is that one.
    c.durable_at = Instant::now().checked_sub(DURABLE_EVERY).unwrap();
    c.record_pr("https://github.com/o/r/pull/4", T).unwrap();
    c.record_pr("https://github.com/o/r/pull/5", T).unwrap();
    assert_eq!((prs(FILE), prs(BACKUP)), (Some(5), Some(4)));
    drop(c);

    // The crash of the computer: what was written without a sync is gone.
    fs::write(root.join(FILE), vec![0u8; 64]).unwrap();
    assert_eq!(Collector::open(root.into(), T).unwrap().summary().prs_created, 4);
}

#[test]
fn missing_primary_and_older_backup_never_replace_newer_totals() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    c.record_pr("https://github.com/o/r/pull/1", T).unwrap();
    let older = fs::read(dir.path().join(BACKUP)).unwrap();
    c.record_pr("https://github.com/o/r/pull/2", T + 1).unwrap();
    fs::write(dir.path().join(BACKUP), older).unwrap();
    drop(c);
    let c = Collector::open(dir.path().into(), T).unwrap();
    assert_eq!(c.summary().prs_created, 2);
    drop(c);
    fs::remove_file(dir.path().join(FILE)).unwrap();
    let c = Collector::open(dir.path().into(), T).unwrap();
    assert_eq!(c.summary().prs_created, 2);
    assert!(c.summary().accounting_error.is_some());
}

#[test]
fn failed_write_keeps_memory_and_retries_on_rediscovery() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    c.record_pr("https://github.com/o/r/pull/1", T).unwrap();
    fs::remove_file(dir.path().join(FILE)).unwrap();
    fs::create_dir(dir.path().join(FILE)).unwrap();
    assert!(c.record_pr("https://github.com/o/r/pull/2", T).is_err());
    assert_eq!(c.summary().prs_created, 2);
    assert!(c.summary().accounting_error.is_some());
    assert_eq!(
        read_snapshot(&dir.path().join(BACKUP))
            .unwrap()
            .unwrap()
            .prs
            .len(),
        0,
        "the last one that is on the disk for certain"
    );
    fs::remove_dir(dir.path().join(FILE)).unwrap();
    c.record_pr("https://github.com/o/r/pull/2", T).unwrap();
    drop(c);
    assert_eq!(
        Collector::open(dir.path().into(), T)
            .unwrap()
            .summary()
            .prs_created,
        2
    );
}

fn log(path: &Path, rows: &[(i64, serde_json::Value)]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let text = rows.iter().enumerate().map(|(i, (at, payload))| {
        json!({"id":format!("event-{i}"),"sessionId":"s","tabId":"t","harness":"claude","seq":i+1,
            "ts":chrono::DateTime::from_timestamp_millis(*at).unwrap().to_rfc3339(),"payload":payload}).to_string()
    }).collect::<Vec<_>>().join("\n");
    fs::write(path, text + "\n").unwrap();
}

#[test]
fn recovery_uses_work_evidence_waits_and_stable_ids_even_without_index() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("sessions/s/t.jsonl");
    log(
        &file,
        &[
            (
                T,
                json!({"type":"turn_started","providerSessionId":"identity-only"}),
            ),
            (T + 100, json!({"type":"user_message","text":"work"})),
            (T + 110, json!({"type":"assistant_text","text":"working"})),
            (
                T + 200,
                json!({"type":"questions_asked","requestId":"q","toolUseId":"q","questions":[]}),
            ),
            (
                T + 1000,
                json!({"type":"permission_decided","requestId":"q","allowed":true,"label":"Answered"}),
            ),
            (T + 1050, json!({"type":"assistant_text","text":"resumed"})),
            (
                T + 1200,
                json!({"type":"turn_completed","status":"ok","durationMs":1100}),
            ),
            (
                T + 2000,
                json!({"type":"user_message","text":"failed to send"}),
            ),
            (T + 2010, json!({"type":"turn_completed","status":"error"})),
        ],
    );
    // Copied logs with the same event identities cannot recover twice.
    fs::copy(&file, dir.path().join("sessions/s/copy.jsonl")).unwrap();
    let mut c = Collector::open(dir.path().into(), T + 3000).unwrap();
    assert_eq!(c.summary().agents_spawned, 2);
    assert_eq!(c.summary().agent_time_ms, 300);
    assert_eq!(c.data.first_activity_at, Some(T + 100));
    c.data.recovery_version = 0;
    c.recover();
    assert_eq!(c.summary().agents_spawned, 2);
    assert_eq!(c.summary().agent_time_ms, 300);
}

#[test]
fn recovery_retry_preserves_live_activity_and_reports_corrupt_old_prs() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("stats-prs.json"), "bad").unwrap();
    let mut c = Collector::open(dir.path().into(), T).unwrap();
    assert!(c
        .summary()
        .accounting_error
        .as_deref()
        .unwrap()
        .contains("stats-prs.json"));
    assert_eq!(c.data.recovery_version, 0);
    tick(
        &mut c,
        "s/t",
        TabStatus::InProgress,
        Source::Live,
        Instant::now(),
        100,
    );
    log(
        &dir.path().join("sessions/s/t.jsonl"),
        &[
            (T + 100, json!({"type":"user_message","text":"live work"})),
            (T + 200, json!({"type":"turn_completed","status":"ok"})),
        ],
    );
    fs::write(
        dir.path().join("stats-prs.json"),
        r#"{"urls":["https://github.com/o/r/pull/1"]}"#,
    )
    .unwrap();
    c.record_pr("https://github.com/o/r/pull/1", T + 300)
        .unwrap();
    c.recover();
    assert_eq!(c.data.recovery_version, 1);
    assert_eq!(c.summary().agents_spawned, 1);
    assert_eq!(c.summary().prs_created, 1);
    drop(c);
    let c = Collector::open(dir.path().into(), T + 500).unwrap();
    assert_eq!(c.summary().agents_spawned, 1);
    assert_eq!(c.summary().prs_created, 1);
}

#[test]
fn concurrent_live_events_and_pr_discovery_share_atomic_aggregate_updates() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let barrier = Arc::new(Barrier::new(12));
    let workers = (0..12)
        .map(|i| {
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                let key = format!("s/{i}");
                assert!(transition(&key, TabStatus::InProgress, Source::Live).is_some());
                assert!(transition(&key, TabStatus::InProgress, Source::Live).is_none());
                record_pr("https://github.com/o/r/pull/9").unwrap();
                assert!(transition(&key, TabStatus::Completed, Source::Live).is_none());
            })
        })
        .collect::<Vec<_>>();
    for worker in workers {
        worker.join().unwrap();
    }
    shutdown().unwrap();
    let data = read_snapshot(&crate::store::root().unwrap().join(FILE))
        .unwrap()
        .unwrap();
    assert_eq!(data.agents_spawned, 12);
    assert_eq!(data.prs.len(), 1);
}

#[test]
fn in_flight_save_cannot_overtake_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let c = Arc::new(Mutex::new(Collector::open(dir.path().into(), T).unwrap()));
    let clock = Instant::now();
    // Hold the actual atomic-write facility at its entry, while the activity
    // owner is already processing a start. Quit must join that owner.
    let write_gate = crate::store::write_lock_for(&dir.path().join(FILE)).lock().unwrap();
    let (entered, wait) = std::sync::mpsc::channel();
    let start = {
        let c = c.clone();
        std::thread::spawn(move || {
            let mut c = c.lock().unwrap();
            entered.send(()).unwrap();
            tick(&mut c, "s/t", TabStatus::InProgress, Source::Live, clock, 0);
        })
    };
    wait.recv_timeout(Duration::from_secs(2)).unwrap();
    let quit = {
        let c = c.clone();
        std::thread::spawn(move || {
            c.lock()
                .unwrap()
                .shutdown(T + 1000, clock + Duration::from_millis(1000))
                .unwrap()
        })
    };
    drop(write_gate);
    start.join().unwrap();
    quit.join().unwrap();
    let data = read_snapshot(&dir.path().join(FILE)).unwrap().unwrap();
    assert_eq!(data.agents_spawned, 1);
    assert_eq!(data.agent_time_ms, 1000);
    assert_eq!(
        read_snapshot(&dir.path().join(BACKUP))
            .unwrap()
            .unwrap()
            .generation,
        data.generation
    );
}

#[test]
fn repeated_concurrent_summary_requests_reuse_the_runtime_owner() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    record_pr("https://github.com/example/synthetic/pull/1").unwrap();
    let barrier = Arc::new(Barrier::new(8));
    let workers: Vec<_> = (0..8)
        .map(|_| {
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                for _ in 0..20 {
                    assert_eq!(summary().unwrap().prs_created, 1);
                }
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap();
    }
    shutdown().unwrap();
    // Late callbacks reuse the stopped owner and cannot append new work.
    record_pr("https://github.com/example/synthetic/pull/2").unwrap();
    assert_eq!(summary().unwrap().prs_created, 1);
    shutdown().unwrap();
}

#[test]
#[cfg(unix)]
fn equivalent_root_paths_reuse_the_owner() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let root = crate::store::root().unwrap();
    let alias_dir = tempfile::tempdir().unwrap();
    let alias = alias_dir.path().join("alias");
    std::os::unix::fs::symlink(&root, &alias).unwrap();
    record_pr("https://github.com/example/synthetic/pull/1").unwrap();
    std::env::set_var("TERMINALX_HOME", &alias);
    let result = summary();
    std::env::set_var("TERMINALX_HOME", &root);
    assert_eq!(result.unwrap().prs_created, 1);
}

// Spawn this test in a separate process to exercise real runtime ownership and
// OS lease release on abrupt exit. Only synthetic data in a temp dir is used.
#[test]
fn runtime_owner_child() {
    let Some(root) = std::env::var_os("ACTIVITY_TEST_CHILD_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    let mut owner = Collector::open(root.clone(), T).unwrap();
    owner
        .record_pr("https://github.com/example/synthetic/pull/1", T)
        .unwrap();
    fs::write(root.join("ready"), "ready").unwrap();
    // Until killed, or until the test that started it is gone with its root.
    while root.exists() {
        std::thread::sleep(Duration::from_millis(20));
    }
}

// --- #767: only the runtime writes activity history ---------------------

/// Start one of this file's `*_child` tests as another process for `root`.
pub(crate) fn spawn_child(test: &str, root: &Path, envs: &[(&str, String)]) -> std::process::Child {
    std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("store::activity::tests::{test}"), "--nocapture"])
        .env(child_var(test), root)
        .envs(envs.iter().map(|(name, value)| (*name, value)))
        .spawn()
        .unwrap()
}

fn child_var(test: &str) -> &'static str {
    match test {
        "runtime_owner_child" => "ACTIVITY_TEST_CHILD_ROOT",
        "runtime_child" => "ACTIVITY_TEST_RUNTIME_ROOT",
        "app_child" => "ACTIVITY_TEST_APP_ROOT",
        _ => panic!("no child test {test}"),
    }
}

/// Wait for `marker` from `child`, failing as soon as it exits instead.
pub(crate) fn wait_for(marker: &Path, child: &mut std::process::Child) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !marker.exists() {
        if Instant::now() > deadline || child.try_wait().unwrap().is_some() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("child did not reach {}", marker.display());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Tell a child that waits for `marker` to finish, and check it passed.
pub(crate) fn finish(marker: &Path, mut child: std::process::Child) {
    fs::write(marker, "").unwrap();
    assert!(child.wait().unwrap().success(), "the child's own checks failed");
}

/// Whether any descriptor, in any process, holds the writer lease now.
pub(crate) fn lease_held(root: &Path) -> bool {
    let file = fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(root.join(LOCK)).unwrap();
    match file.try_lock() {
        Ok(()) => false,
        Err(fs::TryLockError::WouldBlock) => true,
        Err(fs::TryLockError::Error(error)) => panic!("lock activity history: {error}"),
    }
}

/// Whether this process opened history for `root`. OWNER is shared by every
/// test in the binary, so an owner another test left for its own root is
/// not this test's.
fn owns(root: &Path) -> bool {
    OWNER.lock().unwrap().as_ref().is_some_and(|owner| owner.root == root)
}

/// When this runtime last looked up who holds the lease for `root`.
fn holder_found(root: &Path) -> Option<Instant> {
    match OWNER.lock().unwrap().as_ref().map(|owner| (&owner.root, &owner.store)) {
        Some((known, Store::Aside(Aside { why: Some(Unavailable::Held { found, .. }), .. }))) if known == root => Some(*found),
        _ => None,
    }
}

fn is_writer(root: &Path) -> bool {
    OWNER.lock().unwrap().as_ref().is_some_and(|owner| owner.root == root && matches!(owner.store, Store::Writer(_)))
}

/// End this process's part, as a runtime's exit does: the lease is let go.
fn exit_runtime() {
    shutdown().unwrap();
    OWNER.lock().unwrap().take();
}

fn wait_until(what: &str, done: impl Fn() -> bool) -> Duration {
    let started = Instant::now();
    while !done() {
        assert!(started.elapsed() < Duration::from_secs(10), "timed out waiting until {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
    started.elapsed()
}

/// A process that holds the lease without being this runtime: an older app
/// that still opens it, another runtime, a command. It is killed when this
/// is dropped, so a failing test leaves no holder running.
struct Holding(std::process::Child);

impl Holding {
    fn pid(&self) -> u32 {
        self.0.id()
    }

    /// The holder exits, letting go of the lease.
    fn exit(&mut self) {
        let _ = self.0.kill();
        self.0.wait().unwrap();
    }
}

impl Drop for Holding {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn hold_lease_elsewhere(root: &Path) -> Holding {
    let mut holder = spawn_child("runtime_owner_child", root, &[]);
    wait_for(&root.join("ready"), &mut holder);
    Holding(holder)
}

fn turn(key: &str, run: Duration) {
    assert!(transition(key, TabStatus::InProgress, Source::Live).is_some());
    std::thread::sleep(run);
    assert!(transition(key, TabStatus::Completed, Source::Live).is_none());
}

/// A runtime, as a child process: it claims the writer role, runs
/// `ACTIVITY_TEST_TURNS` turns, says so, and quits when told.
#[test]
fn runtime_child() {
    let Some(root) = std::env::var_os("ACTIVITY_TEST_RUNTIME_ROOT") else {
        return;
    };
    std::env::set_var("TERMINALX_HOME", &root);
    let root = PathBuf::from(root);
    let _runtime = writer_for_test();
    claim();
    let turns: usize = std::env::var("ACTIVITY_TEST_TURNS").map_or(0, |turns| turns.parse().unwrap());
    for n in 0..turns {
        turn(&format!("runtime/{n}"), Duration::ZERO);
    }
    fs::write(root.join("runtime-ready"), "").unwrap();
    wait_until("the runtime is told to quit", || root.join("runtime-quit").exists());
    shutdown().unwrap();
}

/// The app, as a child process: everything it does with activity history
/// while it runs beside a runtime, then quits when told.
#[test]
fn app_child() {
    let Some(root) = std::env::var_os("ACTIVITY_TEST_APP_ROOT") else {
        return;
    };
    std::env::set_var("TERMINALX_HOME", &root);
    let root = PathBuf::from(root);
    let _app = app_for_test();
    // The star reminder at launch, Stats without a runtime, a PR it found.
    let saved = saved_summary(&root).unwrap().unwrap_or_default();
    summary().unwrap();
    record_pr("https://github.com/example/synthetic/pull/5").unwrap();
    assert_eq!(transition("app/tab", TabStatus::InProgress, Source::Live), None);
    report_error("app-side message".into());
    shutdown().unwrap();
    assert!(!owns(&root), "the app never opens the writer");
    assert!(lease_held(&root), "the runtime holds the lease while the app runs");
    // Existence is the parent's readiness barrier: publish the count only
    // after all bytes are written, rather than exposing an empty new file.
    fs::write(root.join("app-ready.tmp"), saved.agents_spawned.to_string()).unwrap();
    fs::rename(root.join("app-ready.tmp"), root.join("app-ready")).unwrap();
    wait_until("the app is told to quit", || root.join("app-quit").exists());
    assert!(lease_held(&root), "the runtime still holds the lease as the app quits");
}

#[test]
fn the_app_leaves_the_lease_to_the_runtime_it_starts() {
    let _home = crate::store::temp_home();
    let _app = app_for_test();
    let root = root().unwrap();
    // Launching with no runtime: the reminder's and Stats' reads, a PR.
    assert!(saved_summary(&root).unwrap().is_none());
    assert_eq!(summary().unwrap().agents_spawned, 0);
    record_pr("https://github.com/example/synthetic/pull/3").unwrap();
    record_pr("https://github.com/Example/Synthetic/pull/3/").unwrap();
    assert_eq!(transition("app/tab", TabStatus::InProgress, Source::Live), None);
    assert!(!owns(&root), "the app never opens the writer");
    assert!(!lease_held(&root));
    assert_eq!(saved_summary(&root).unwrap().unwrap().prs_created, 1, "the PR is kept for the runtime, once");

    // Once the app starts the runtime, it holds the lease and records a turn.
    let mut runtime = spawn_child("runtime_child", &root, &[("ACTIVITY_TEST_TURNS", "1".into())]);
    wait_for(&root.join("runtime-ready"), &mut runtime);
    assert!(lease_held(&root), "the runtime holds stats-activity.lock");
    let saved = saved_summary(&root).unwrap().unwrap();
    assert_eq!((saved.agents_spawned, saved.prs_created), (1, 1));
    assert_eq!(fs::read_dir(root.join("stats-activity-pending")).unwrap().count(), 0, "the runtime counted what the app kept");
    finish(&root.join("runtime-quit"), runtime);
    assert!(!lease_held(&root));
    assert!(!owns(&root));
}

#[test]
fn relaunching_the_app_leaves_the_lease_with_the_runtime_and_every_turn_counted() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let root = root().unwrap();
    claim();
    turn("s/before", Duration::ZERO);
    for launch in 0..2 {
        let _ = fs::remove_file(root.join("app-ready"));
        let _ = fs::remove_file(root.join("app-quit"));
        let mut app = spawn_child("app_child", &root, &[]);
        wait_for(&root.join("app-ready"), &mut app);
        // The app read the runtime's count from what it published.
        assert_eq!(fs::read_to_string(root.join("app-ready")).unwrap(), (1 + 2 * launch).to_string());
        turn(&format!("s/during-{launch}"), Duration::ZERO);
        assert!(is_writer(&root));
        finish(&root.join("app-quit"), app);
        turn(&format!("s/after-{launch}"), Duration::ZERO);
        assert!(is_writer(&root), "the runtime keeps the lease throughout");
    }
    let summary = summary().unwrap();
    assert_eq!(summary.agents_spawned, 5);
    assert_eq!(summary.prs_created, 1, "the app's PR, counted by the runtime");
    assert_eq!(summary.accounting_error, None);
    exit_runtime();
}

#[test]
fn the_runtime_takes_the_lease_once_its_holder_exits_without_a_transition() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let root = root().unwrap();
    let mut holder = hold_lease_elsewhere(&root);
    claim();
    assert!(!is_writer(&root));
    let before = fs::read(root.join(FILE)).unwrap();
    // Stats meanwhile: current counters and a notice, never a write.
    for _ in 0..3 {
        let summary = summary().unwrap();
        assert_eq!(summary.prs_created, 1);
        assert!(summary.accounting_error.unwrap().contains(&format!("(pid {})", holder.pid())));
    }
    assert_eq!(fs::read(root.join(FILE)).unwrap(), before);
    holder.exit();
    let took = wait_until("the runtime holds the lease", || is_writer(&root));
    assert!(took < Duration::from_secs(5), "took {took:?}");
    assert!(lease_held(&root));
    let summary = summary().unwrap();
    assert_eq!((summary.prs_created, summary.accounting_error), (1, None));
    // A later runtime reads the same history.
    exit_runtime();
    assert_eq!(super::summary().unwrap().prs_created, 1);
    exit_runtime();
}

#[test]
fn a_held_lease_is_reported_once_and_names_its_holder() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    crate::test_log::capture();
    let root = root().unwrap();
    let mut holder = hold_lease_elsewhere(&root);
    let named = format!("pid {}", holder.pid());
    let failures = crate::test_log::logged("record agent activity").len();
    claim();
    let found = holder_found(&root).expect("the holder was looked up");
    for n in 0..50 {
        let key = format!("s/{}", n % 5);
        assert!(transition(&key, TabStatus::InProgress, Source::Live).is_some());
        assert!(transition(&key, TabStatus::Completed, Source::Live).is_none());
    }
    record_pr("https://github.com/example/synthetic/pull/2").unwrap();
    let store = std::sync::Arc::new(crate::stats::StatsUsageStore::default());
    let views: Vec<_> = (0..3).map(|_| store.read(summary).unwrap()).collect();
    // A holder that is still running is named again without looking through
    // every process under the owner's lock on each read.
    assert_eq!(holder_found(&root), Some(found));
    holder.exit();
    let logged = crate::test_log::logged(&named);
    assert_eq!(logged.len(), 1, "one line for the episode: {logged:?}");
    assert!(logged[0].1.contains(&format!("A TerminalX command ({named}) is holding activity history")));
    assert_eq!(crate::test_log::logged("record agent activity").len(), failures);
    for view in views {
        // One notice, with the current counters: nothing failed to read.
        assert_eq!(view.activity_error, None);
        let activity = view.activity.unwrap();
        assert_eq!((activity.agents_spawned, activity.prs_created), (50, 2));
        let notice = activity.accounting_error.unwrap();
        assert!(notice.contains(&named), "{notice}");
        assert!(!notice.contains("Retry"), "Retry cannot help: {notice}");
    }
    wait_until("the runtime holds the lease", || is_writer(&root));
    exit_runtime();
}

#[test]
fn work_kept_aside_is_counted_once_after_the_runtime_takes_the_lease() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let root = root().unwrap();
    let mut holder = hold_lease_elsewhere(&root);
    claim();
    // A whole turn, and one that is still running at the takeover.
    turn("s/done", Duration::from_millis(30));
    assert!(transition("s/running", TabStatus::InProgress, Source::Live).is_some());
    record_pr("https://github.com/example/synthetic/pull/2").unwrap();
    record_pr("https://github.com/example/synthetic/pull/2").unwrap();
    // The waiting runtime's counters already include what it kept aside.
    let waiting = summary().unwrap();
    assert_eq!((waiting.agents_spawned, waiting.prs_created), (2, 2));
    holder.exit();
    wait_until("the runtime holds the lease", || is_writer(&root));
    assert!(transition("s/running", TabStatus::InProgress, Source::Live).is_none(), "not a new start");
    std::thread::sleep(Duration::from_millis(30));
    assert!(transition("s/running", TabStatus::Completed, Source::Live).is_none());
    let counted = summary().unwrap();
    assert_eq!((counted.agents_spawned, counted.prs_created), (2, 2));
    // Both turns' whole durations, including the part before the takeover.
    assert!(counted.agent_time_ms >= 60, "{}", counted.agent_time_ms);
    assert_eq!(fs::read_dir(root.join("stats-activity-pending")).unwrap().count(), 0);
    // A restart does not count any of it again.
    exit_runtime();
    let again = summary().unwrap();
    assert_eq!((again.agents_spawned, again.prs_created, again.agent_time_ms), (2, 2, counted.agent_time_ms));
    exit_runtime();
}

#[test]
fn a_crash_between_counting_and_removing_a_kept_record_does_not_count_it_twice() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let start = ActivityEvent::work(START, "s/t", T, 0);
    pending::keep(root, &start, Some(T)).unwrap();
    let kept = pending::list(root).unwrap().kept.pop().unwrap();
    let copy = fs::read(&kept.path).unwrap();
    let first = Collector::open(root.into(), T).unwrap();
    assert_eq!(first.data.agents_spawned, 1);
    assert!(!kept.path.exists(), "counted, then removed");
    // The process dies before another save; the record's file survives.
    drop(first);
    fs::write(&kept.path, copy).unwrap();
    let second = Collector::open(root.into(), T).unwrap();
    assert_eq!(second.data.agents_spawned, 1);
    assert!(!kept.path.exists());
    drop(second);
    let third = Collector::open(root.into(), T).unwrap();
    assert_eq!(third.data.agents_spawned, 1);
    assert!(third.data.imported.is_empty(), "nothing left to remember");
}

#[test]
fn the_app_keeps_only_prs_history_does_not_have() {
    let _home = crate::store::temp_home();
    let root = root().unwrap();
    {
        let _runtime = writer_for_test();
        record_pr("https://github.com/example/synthetic/pull/1").unwrap();
        exit_runtime();
    }
    let _app = app_for_test();
    record_pr("https://github.com/example/synthetic/pull/1").unwrap();
    assert!(!root.join("stats-activity-pending").exists(), "counted already");
    assert!(record_pr("not a pull request").is_err());
    record_pr("https://github.com/example/synthetic/pull/2").unwrap();
    assert_eq!(pending::list(&root).unwrap().kept.len(), 1);
    assert_eq!(saved_summary(&root).unwrap().unwrap().prs_created, 2);
}

#[cfg(unix)]
#[test]
fn a_failure_to_keep_work_aside_is_logged_once_for_the_episode() {
    use std::os::unix::fs::PermissionsExt;
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    crate::test_log::capture();
    let root = root().unwrap();
    let mut holder = hold_lease_elsewhere(&root);
    let folder = root.join("stats-activity-pending");
    fs::create_dir(&folder).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o500)).unwrap();
    claim();
    for n in 0..10 {
        transition(&format!("s/{n}"), TabStatus::InProgress, Source::Live);
        transition(&format!("s/{n}"), TabStatus::Completed, Source::Live);
    }
    record_pr("https://github.com/example/synthetic/pull/4").unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
    let logged = crate::test_log::logged(&folder.display().to_string());
    assert_eq!(logged.len(), 1, "one line for the episode: {logged:?}");
    assert!(logged[0].1.contains("keep activity aside in"), "{logged:?}");
    // Once records can be kept again, a new failure is a new episode.
    turn("s/after", Duration::ZERO);
    assert_eq!(pending::list(&root).unwrap().kept.len(), 2);
    holder.exit();
    wait_until("the runtime holds the lease", || is_writer(&root));
    exit_runtime();
}

#[test]
fn work_kept_aside_after_a_failed_open_is_not_recovered_from_the_logs_too() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let root = root().unwrap();
    // A newer version wrote the history: the runtime keeps its work aside.
    for file in [FILE, BACKUP] {
        fs::write(root.join(file), r#"{"schemaVersion":99}"#).unwrap();
    }
    claim();
    assert!(summary().is_err());
    let at = now_ms();
    transition("s/t", TabStatus::InProgress, Source::Live);
    transition("s/t", TabStatus::Completed, Source::Live);
    // The same turn in the tab's event log, as the session writes it.
    log(
        &root.join("sessions/s/t.jsonl"),
        &[
            (at, json!({"type":"user_message","text":"work"})),
            (at + 10, json!({"type":"assistant_text","text":"working"})),
            (at + 20, json!({"type":"turn_completed","status":"ok"})),
        ],
    );
    assert_eq!(pending::list(&root).unwrap().kept.len(), 2);
    // With those files gone, Retry opens a new history.
    for file in [FILE, BACKUP] {
        fs::remove_file(root.join(file)).unwrap();
    }
    let counted = summary().unwrap();
    assert_eq!(counted.agents_spawned, 1, "counted from its record only");
    exit_runtime();
    assert_eq!(super::summary().unwrap().agents_spawned, 1);
    exit_runtime();
}

#[test]
fn a_new_history_recovers_logs_only_from_before_another_runtime_kept_work() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // A runtime that claimed at T + 1000 could not open history, kept one
    // turn aside and exited.
    pending::keep(root, &ActivityEvent::work(START, "s/t", T + 1100, 0), Some(T + 1000)).unwrap();
    pending::keep(root, &ActivityEvent::work(STOP, "s/t", T + 1300, 200), Some(T + 1000)).unwrap();
    // The tab's log holds that turn, and one from before that runtime.
    log(
        &root.join("sessions/s/t.jsonl"),
        &[
            (T + 100, json!({"type":"user_message","text":"earlier"})),
            (T + 110, json!({"type":"assistant_text","text":"working"})),
            (T + 200, json!({"type":"turn_completed","status":"ok"})),
            (T + 1090, json!({"type":"user_message","text":"kept"})),
            (T + 1110, json!({"type":"assistant_text","text":"working"})),
            (T + 1300, json!({"type":"turn_completed","status":"ok"})),
        ],
    );
    let c = Collector::open(root.into(), T + 5000).unwrap();
    assert_eq!(c.data.recovery_before, T + 1000);
    assert_eq!(c.summary().agents_spawned, 2, "the earlier turn from the log, the kept one from its records");
    assert_eq!(c.summary().agent_time_ms, 100 + 200);
}

/// #765: a runtime handed over execs the one that replaces it, in the same
/// process. Nothing in its memory survives the exec, and the lease goes with
/// its descriptor; the files stay. With the tab states it hands over, the
/// runtime that takes over goes on counting where it left off: a turn under
/// way is no new start when it is seen under way again, and when it ends it
/// counts the time it ran before the handover too. A tab that was waiting
/// starts its work afresh once answered, as it would have without the swap.
#[test]
fn a_handover_carries_each_tabs_state_so_work_under_way_is_counted_once_and_whole() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    let root = root().unwrap();
    claim();
    assert_eq!(transition("s/working", TabStatus::InProgress, Source::Live), Some(1));
    assert_eq!(transition("s/asking", TabStatus::InProgress, Source::Live), Some(2));
    assert_eq!(transition("s/asking", TabStatus::Waiting, Source::Live), None);
    let ran = Duration::from_millis(120);
    std::thread::sleep(ran);
    let carried = carried();
    assert_eq!(carried.len(), 2);
    let working = carried.iter().find(|tab| tab.key == "s/working").unwrap();
    assert_eq!(working.state, TabStatus::InProgress);
    assert!(working.opened.is_some_and(|(_, ago)| ago >= ran.as_millis() as u64), "{working:?}");
    assert_eq!(carried.iter().find(|tab| tab.key == "s/asking").unwrap().opened, None, "waiting is no work under way");
    let before = summary().unwrap();

    // The exec: no shutdown, and nothing closed.
    OWNER.lock().unwrap().take();
    assert!(!lease_held(&root), "the lease went with the old runtime's descriptor");
    claim();
    assert!(is_writer(&root));
    carry_on(carried);
    assert_eq!(summary().unwrap().agents_spawned, before.agents_spawned, "taking over counts nothing");

    // The turn under way is seen under way again, and then ends.
    assert_eq!(transition("s/working", TabStatus::InProgress, Source::Live), None, "no new start");
    assert_eq!(transition("s/working", TabStatus::Idle, Source::Live), None);
    let after = summary().unwrap();
    assert_eq!(after.agents_spawned, 2);
    assert!(after.agent_time_ms - before.agent_time_ms >= ran.as_millis() as u64,
        "the time it ran before the handover counts: {} ms", after.agent_time_ms - before.agent_time_ms);
    // The waiting tab is answered: its work starts again, as without a swap.
    assert_eq!(transition("s/asking", TabStatus::InProgress, Source::Live), Some(3));
    exit_runtime();
}

#[test]
fn repeated_handovers_count_the_time_between_capture_and_adoption() {
    let clock = Instant::now();
    let at = |ms| clock + Duration::from_millis(ms);
    let mut tabs = Tabs::default();
    assert_eq!(tabs.step("s/working", TabStatus::InProgress, Source::Live, T, clock).unwrap().kind, START);

    // The same agent keeps working while the old runtime serializes its
    // record and the replacement starts, twice. Move both clocks instead
    // of sleeping so the exact missing intervals are independent of load.
    for (capture, adopt) in [(100, 5000), (5100, 9000)] {
        let record = serde_json::to_vec(&tabs.carried(at(capture), Some(capture))).unwrap();
        tabs = Tabs::default();
        tabs.carry_on(serde_json::from_slice(&record).unwrap(), at(adopt), Some(adopt));
        assert!(tabs.step("s/working", TabStatus::InProgress, Source::Live, T + adopt as i64, at(adopt)).is_none(),
            "an adopted turn is not another start");
    }

    let ended = tabs.step("s/working", TabStatus::Idle, Source::Live, T + 10_000, at(10_000)).unwrap();
    assert_eq!(ended.kind, STOP);
    assert_eq!(ended.duration_ms, 10_000, "work during both handovers must count too");
}

#[cfg(unix)]
#[test]
fn a_handover_counts_the_delay_before_the_replacement_claims_activity() {
    let _home = crate::store::temp_home();
    let _runtime = writer_for_test();
    claim();
    assert_eq!(transition("s/working", TabStatus::InProgress, Source::Live), Some(1));
    let record = carried();
    assert!(record[0].captured_monotonic_ms.is_some(), "capture uses the OS monotonic clock");
    let record = serde_json::to_vec(&record).unwrap();

    // The agent keeps working while no runtime owns activity history.
    OWNER.lock().unwrap().take();
    let during = Duration::from_millis(160);
    std::thread::sleep(during);
    claim();
    carry_on(serde_json::from_slice(&record).unwrap());
    assert_eq!(transition("s/working", TabStatus::InProgress, Source::Live), None);
    transition("s/working", TabStatus::Idle, Source::Live);
    let counted = summary().unwrap();
    assert_eq!(counted.agents_spawned, 1);
    assert!(counted.agent_time_ms >= during.as_millis() as u64,
        "work during the handover counts: {} ms", counted.agent_time_ms);
    exit_runtime();
}

#[test]
fn an_older_activity_record_keeps_the_elapsed_work_it_carried() {
    let record: Vec<CarriedTab> = serde_json::from_value(json!([
        { "key": "s/working", "state": TabStatus::InProgress, "opened": [T, 120] }
    ])).unwrap();
    assert!(record[0].captured_monotonic_ms.is_none());
    let clock = Instant::now() + Duration::from_secs(1);
    let mut tabs = Tabs::default();
    tabs.carry_on(record, clock, Some(1000));
    assert!(tabs.step("s/working", TabStatus::InProgress, Source::Live, T + 1000, clock).is_none());
    let ended = tabs.step("s/working", TabStatus::Idle, Source::Live, T + 1080, clock + Duration::from_millis(80)).unwrap();
    assert_eq!(ended.duration_ms, 200, "the old record's elapsed work and the work after adoption count");
}
