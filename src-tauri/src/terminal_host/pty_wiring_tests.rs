//! Live PTY lifecycle tests verifying `AlacrittyEmulator` feed hooks and
//! automatic AES-256-GCM double-buffered encrypted snapshot persistence/restore.

use std::fs;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::pty::{PaneSpec, Terminals};
use crate::sink::BroadcastSink;
use crate::terminal_host::snapshots::{SnapshotKey, SnapshotSlot, TerminalSnapshotStore};

fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if pred() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    pred()
}

#[test]
fn shell_pty_persists_encrypted_snapshot_on_detach_and_close_and_restores_on_reopen() {
    let snap_dir = tempfile::tempdir().expect("snapshot tempdir");
    let initial_dir = tempfile::tempdir().expect("initial cwd tempdir");
    let moved_dir = tempfile::tempdir().expect("moved cwd tempdir");
    let store =
        TerminalSnapshotStore::new(snap_dir.path(), SnapshotKey::generate()).expect("store");

    let terminals = Terminals::new();
    terminals.set_snapshot_store(store.clone());

    let sink = Arc::new(BroadcastSink::new(16));
    let pane_id = "sess-snap-wire:1";
    let initial_cwd = initial_dir.path().to_string_lossy().to_string();
    // As a file URI names it: with `/`, and one before a Windows drive.
    let moved_cwd = moved_dir.path().to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
    let moved_uri = format!("file://localhost/{}", moved_cwd.trim_start_matches('/'));

    // 1. Spawn a live shell pane and verify AlacrittyEmulator tracks live output + feed hook.
    terminals
        .spawn(
            sink.clone(),
            pane_id,
            PaneSpec {
                cwd: &initial_cwd,
                cols: 80,
                rows: 24,
                command: Some("printf 'live-pty-marker\\r\\n'; sleep 30"),
                env: &[],
            },
        )
        .expect("spawn initial shell");

    assert!(
        wait_until(Duration::from_secs(5), || {
            terminals
                .emulator_visible_projection(pane_id)
                .is_some_and(|proj| proj.lines.iter().any(|l| l.contains("live-pty-marker")))
        }),
        "expected AlacrittyEmulator to observe live PTY output"
    );

    // Feed an OSC 7 CWD update and title directly via the emulator feed hook.
    let osc_payload = format!(
        "\x1b]7;{moved_uri}\x07\x1b]2;Wired Shell\x07secret-snapshot-token\r\n"
    );
    assert!(terminals.feed_emulator(pane_id, osc_payload.as_bytes()));

    let proj = terminals
        .emulator_visible_projection(pane_id)
        .expect("visible projection");
    assert_eq!(proj.cwd.as_deref(), Some(moved_cwd.as_str()));
    assert_eq!(proj.title.as_deref(), Some("Wired Shell"));
    assert!(proj
        .lines
        .iter()
        .any(|l| l.contains("secret-snapshot-token")));

    // 2. Attach then detach the view -> triggers automatic encrypted snapshot persistence (gen 1).
    terminals.attach("main", pane_id, "tok-1", Box::new(|_| true));
    terminals.detach(pane_id, "tok-1");

    let after_detach = terminals
        .load_shell_snapshot(pane_id)
        .expect("load after detach")
        .expect("snapshot saved on detach");
    assert_eq!(after_detach.payload.generation, 1);
    assert_eq!(after_detach.payload.cwd.as_deref(), Some(moved_cwd.as_str()));
    assert_eq!(after_detach.payload.title.as_deref(), Some("Wired Shell"));
    assert!(after_detach
        .payload
        .screen_lines
        .iter()
        .any(|l| l.contains("secret-snapshot-token")));

    // Confirm encrypted ciphertext on disk does NOT contain plaintext tokens.
    let (slot_a, slot_b) = store.slot_paths("sess-snap-wire", pane_id).unwrap();
    let detach_path = match after_detach.slot {
        SnapshotSlot::A => &slot_a,
        SnapshotSlot::B => &slot_b,
    };
    let raw_bytes = fs::read(detach_path).expect("read encrypted slot");
    assert!(!raw_bytes
        .windows(b"secret-snapshot-token".len())
        .any(|w| w == b"secret-snapshot-token"));

    // 3. Feed another marker and close/kill the shell pane -> triggers generation 2 on alternate slot.
    assert!(terminals.feed_emulator(pane_id, b"before-close-marker\r\n"));
    terminals.kill(pane_id);

    let after_close = terminals
        .load_shell_snapshot(pane_id)
        .expect("load after close")
        .expect("snapshot saved on close");
    assert_eq!(after_close.payload.generation, 2);
    assert_ne!(after_close.slot, after_detach.slot);
    assert!(after_close
        .payload
        .screen_lines
        .iter()
        .any(|l| l.contains("before-close-marker")));

    // 4. Reopen the same shell pane ID -> automatically restores encrypted scrollback AND cwd.
    terminals
        .spawn(
            sink,
            pane_id,
            PaneSpec {
                cwd: &initial_cwd,
                cols: 80,
                rows: 24,
                command: None,
                env: &[],
            },
        )
        .expect("reopen shell pane");

    let reopened_shell = terminals.shell(pane_id).expect("reopened shell metadata");
    assert_eq!(reopened_shell.cwd, moved_cwd);

    let restored_output = String::from_utf8_lossy(
        &terminals
            .read_output(pane_id)
            .expect("restored scrollback bytes"),
    )
    .to_string();
    assert!(
        restored_output.contains("before-close-marker"),
        "expected reopened scrollback to include persisted output, got: {restored_output:?}"
    );
    assert!(
        restored_output.contains("secret-snapshot-token"),
        "expected reopened scrollback to include earlier marker, got: {restored_output:?}"
    );

    let reopened_snap = terminals
        .emulator_snapshot(pane_id, Some(100))
        .expect("emulator snapshot after reopen");
    assert_eq!(reopened_snap.cwd.as_deref(), Some(moved_cwd.as_str()));

    terminals.kill(pane_id);
    assert!(terminals.delete_shell_snapshot(pane_id).unwrap());
    assert!(terminals.load_shell_snapshot(pane_id).unwrap().is_none());
}

#[test]
fn non_shell_panes_do_not_persist_shell_snapshots() {
    let snap_dir = tempfile::tempdir().expect("snapshot tempdir");
    let cwd_dir = tempfile::tempdir().expect("cwd tempdir");
    let store =
        TerminalSnapshotStore::new(snap_dir.path(), SnapshotKey::generate()).expect("store");

    let terminals = Terminals::new();
    terminals.set_snapshot_store(store);

    let sink = Arc::new(BroadcastSink::new(16));
    let pane_id = "tab:agent-tab-1";
    let cwd = cwd_dir.path().to_string_lossy().to_string();

    terminals
        .spawn(
            sink,
            pane_id,
            PaneSpec {
                cwd: &cwd,
                cols: 80,
                rows: 24,
                command: Some("printf 'agent-pane\\r\\n'; sleep 10"),
                env: &[],
            },
        )
        .expect("spawn agent pane");

    assert!(!terminals.feed_emulator(pane_id, b"ignored"));
    assert!(terminals.save_shell_snapshot(pane_id).unwrap().is_none());
    terminals.kill(pane_id);
    assert!(terminals.load_shell_snapshot(pane_id).unwrap().is_none());
}
