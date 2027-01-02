//! Bounded terminal tails for an orderly idle-owner exit. This is history,
//! never evidence that a PID or a command survived a runtime restart.
use std::collections::HashSet;
use std::path::Path;
use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};

pub(crate) const TOTAL_BYTES: usize = crate::pty::MAX_TOTAL_SCROLLBACK_BYTES;
const MAX_PANE_BYTES: usize = crate::pty::MAX_SCROLLBACK_BYTES;
const MAX_PANE_BASE64_BYTES: usize = MAX_PANE_BYTES.div_ceil(3) * 4;
const FILE_BYTES: u64 = 384 * 1024 * 1024;
const MAX_PANES: usize = 4096;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct History {
    pub id: String,
    pub cwd: String,
    pub created: String,
    pub title: Option<String>,
    pub renamed: bool,
    #[serde(default)]
    pub docked: Option<bool>,
    #[serde(with = "bytes")]
    pub data: Vec<u8>,
}

mod bytes {
    use super::*;
    pub fn serialize<S: serde::Serializer>(value: &[u8], serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(value))
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Vec<u8>, D::Error> {
        let value = String::deserialize(deserializer)?;
        if value.len() > MAX_PANE_BASE64_BYTES { return Err(serde::de::Error::custom("terminal tail is too large")); }
        base64::engine::general_purpose::STANDARD.decode(value).map_err(serde::de::Error::custom)
    }
}

fn path(root: &Path) -> std::path::PathBuf { root.join("run/pty-history.json") }

pub(crate) fn save(root: &Path, terminals: &crate::pty::Terminals) -> Result<()> {
    let history = terminals.history(TOTAL_BYTES);
    validate(&history)?;
    let bytes = serde_json::to_vec(&history)?;
    if bytes.len() as u64 > FILE_BYTES { bail!("terminal history exceeds the snapshot limit"); }
    let path = path(root);
    let parent = path.parent().context("terminal history directory is missing")?;
    crate::store::write_atomic(&path, &bytes)?;
    // A directory cannot be opened to sync on Windows; NTFS journals the rename.
    #[cfg(unix)]
    std::fs::File::open(parent)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = parent;
    Ok(())
}

fn validate(history: &[History]) -> Result<()> {
    if history.len() > MAX_PANES || history.iter().map(|pane| pane.data.len()).sum::<usize>() > TOTAL_BYTES {
        bail!("terminal history exceeds its bounds");
    }
    let mut ids = HashSet::new();
    for pane in history {
        if pane.id.is_empty() || pane.id.len() > 256 || pane.cwd.len() > 16384 || pane.created.len() > 128
            || pane.title.as_ref().is_some_and(|title| title.len() > 16384)
            || pane.data.len() > MAX_PANE_BYTES || !ids.insert(&pane.id) {
            bail!("invalid terminal history entry");
        }
    }
    Ok(())
}

/// Consume only a private regular snapshot. Removing it after import prevents
/// a later owner crash from resurrecting terminal tabs explicitly closed since
/// this snapshot. Crash recovery remains interruption, not false live output.
pub(crate) fn restore(root: &Path, terminals: &crate::pty::Terminals) -> Result<()> {
    use std::io::Read;
    let path = path(root);
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let file = match std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error).context("open retained terminal history"),
        };
        let metadata = file.metadata()?;
        // SAFETY: geteuid has no preconditions.
        if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0
            || metadata.nlink() != 1 || metadata.len() > FILE_BYTES {
            bail!("retained terminal history is not a private bounded file");
        }
        file
    };
    // A link, another account's file, one with two names: refused alike.
    #[cfg(windows)]
    let file = {
        if !path.exists() && std::fs::symlink_metadata(&path).is_err() { return Ok(()); }
        let file = crate::private_fs::open_file(&path, "retained terminal history")
            .context("retained terminal history is not a private bounded file")?;
        if file.metadata()?.len() > FILE_BYTES { bail!("retained terminal history is not a private bounded file"); }
        file
    };
    let mut bytes = Vec::new();
    file.take(FILE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > FILE_BYTES { bail!("terminal history changed beyond its size limit"); }
    if bytes.is_empty() {
        crate::store::quarantine_corrupt_file(&path, "0-byte empty terminal history");
        return Ok(());
    }
    let mut history: Vec<History> = match serde_json::from_slice(&bytes) {
        Ok(history) => history,
        Err(error) => {
            crate::store::quarantine_corrupt_file(&path, &error.to_string());
            return Ok(());
        }
    };
    if let Err(error) = validate(&history) {
        crate::store::quarantine_corrupt_file(&path, &format!("{error:#}"));
        return Ok(());
    }
    if !history.is_empty() {
        let sessions = crate::store::index::stored()?;
        let tab_ids: HashSet<&str> = if history.iter().any(|pane| pane.id.starts_with("tab:")) {
            sessions.iter().flat_map(|session| session.tabs.iter().map(|entry| entry.id.as_str())).collect()
        } else {
            HashSet::new()
        };
        history.retain(|pane| {
            if let Some(tab) = pane.id.strip_prefix("tab:") {
                tab_ids.contains(tab)
            } else {
                crate::pty::shell_session(&pane.id).is_some_and(|id| sessions.by_id(id).is_some())
            }
        });
    }
    terminals.restore_history(history);
    std::fs::remove_file(path)?;
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn retained_bytes_are_bounded_and_never_restore_a_pid() {
        let terminals = crate::pty::Terminals::new();
        terminals.set_scrollback_limits(512 * 1024, 32 * 1024 * 1024);
        terminals.restore_history((0..100).map(|n| History { id: format!("fixture:{n}"), cwd: "/fixture".into(),
            created: "now".into(), title: None, renamed: false, docked: None, data: vec![b'x'; 512 * 1024] }).collect());
        let history = terminals.history(32 * 1024 * 1024);
        assert_eq!(history.len(),100);
        assert!(history.iter().map(|pane| pane.data.len()).sum::<usize>() <= 32 * 1024 * 1024);
        assert!(history.iter().all(|pane| pane.data.len() <= 512 * 1024));
        assert!(terminals.panes().iter().all(|pane| pane.pid.is_none() && !pane.running));
        assert!(terminals.shells().iter().all(|pane| pane.exited));
        terminals.kill("fixture:0");
        assert!(terminals.read_output("fixture:0").is_none());
    }

    #[test]
    fn twenty_mb_setting_keeps_full_twenty_mb_across_replay_save_and_restore() {
        let twenty_mb = 20 * 1024 * 1024;
        let terminals = crate::pty::Terminals::new();
        terminals.set_scrollback_limits(twenty_mb, TOTAL_BYTES);
        let mut payload = vec![b'a'; twenty_mb];
        payload[0..6].copy_from_slice(b"START\n");
        payload[twenty_mb - 4..].copy_from_slice(b"END\n");
        terminals.restore_history(vec![History {
            id: "session:big".into(),
            cwd: "/fixture".into(),
            created: "now".into(),
            title: Some("Big build".into()),
            renamed: true,
            docked: None,
            data: payload,
        }]);
        let saved = terminals.history(TOTAL_BYTES);
        assert_eq!(saved.len(), 1);
        assert!(saved[0].data.len() >= twenty_mb - 4096, "retained {} bytes", saved[0].data.len());
        assert!(saved[0].data.ends_with(b"END\n"));
        validate(&saved).unwrap();
        let encoded = serde_json::to_vec(&saved).unwrap();
        let decoded: Vec<History> = serde_json::from_slice(&encoded).unwrap();
        validate(&decoded).unwrap();
        assert_eq!(decoded[0].data.len(), saved[0].data.len());
    }

    #[test]
    fn restored_shell_titles_survive_rename_and_another_pane_closing() {
        let terminals = crate::pty::Terminals::new();
        terminals.restore_history(["session:one", "session:two"].into_iter().map(|id| History {
            id: id.into(), cwd: "/fixture".into(), created: "now".into(), title: Some("original".into()),
            renamed: false, docked: None, data: b"retained output".to_vec(),
        }).collect());
        terminals.rename("session:one", "renamed after restore");
        terminals.set_docked("session:one", true).unwrap();
        terminals.kill("session:two");
        let shell = terminals.shell("session:one").unwrap();
        assert_eq!(shell.title.as_deref(), Some("renamed after restore"));
        assert!(shell.renamed && shell.exited);
        let history = terminals.history(TOTAL_BYTES);
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].title, shell.title);
        assert!(history[0].renamed);
        assert_eq!(history[0].docked, Some(true));
        let restored = crate::pty::Terminals::new();
        restored.restore_history(history.clone());
        assert_eq!(restored.shell("session:one").unwrap().docked, Some(true));
        restored.set_docked("session:one", false).unwrap();
        assert_eq!(restored.history(TOTAL_BYTES)[0].docked, Some(false));
        let output = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = output.clone();
        terminals.attach("fixture", "session:one", "fixture-view", Box::new(move |bytes| {
            observed.lock().unwrap().extend_from_slice(bytes); true
        }));
        assert_eq!(*output.lock().unwrap(), b"retained output");
    }

    #[test]
    fn restore_refuses_symlinks_public_files_and_oversized_snapshots() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join("run")).unwrap();
        let external = home.path().join("external");
        std::fs::write(&external,b"[]").unwrap();
        std::os::unix::fs::symlink(&external,path(home.path())).unwrap();
        let terminals = crate::pty::Terminals::new();
        assert!(restore(home.path(),&terminals).is_err());
        assert_eq!(std::fs::read(&external).unwrap(),b"[]");
        std::fs::remove_file(path(home.path())).unwrap();
        use std::os::unix::ffi::OsStrExt;
        let fifo = std::ffi::CString::new(path(home.path()).as_os_str().as_bytes()).unwrap();
        // SAFETY: fifo is a valid NUL-terminated path inside this private fixture.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert!(restore(home.path(), &terminals).is_err(), "a FIFO must be refused without waiting for a writer");
        std::fs::remove_file(path(home.path())).unwrap();
        std::fs::write(path(home.path()),b"[]").unwrap();
        std::fs::set_permissions(path(home.path()),std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(restore(home.path(),&terminals).is_err());
        std::fs::set_permissions(path(home.path()),std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::OpenOptions::new().write(true).open(path(home.path())).unwrap().set_len(FILE_BYTES+1).unwrap();
        assert!(restore(home.path(),&terminals).is_err());
    }
}

#[cfg(test)]
mod corruption_tests {
    use super::*;

    #[test]
    fn restore_quarantines_corrupt_zero_nul_and_truncated_snapshots() {
        let _home = crate::store::temp_home();
        let root = crate::store::root().unwrap();
        let run_dir = root.join("run");
        crate::store::ensure_dir(run_dir.clone()).unwrap();
        let terminals = crate::pty::Terminals::new();
        let cases: &[(&str, &[u8])] = &[
            ("zero", b""),
            ("nul", &[0u8; 32]),
            ("truncated", b"[{\"id\":\"session:one\""),
            ("malformed", b"not json"),
        ];
        for (label, payload) in cases {
            let snap = path(&root);
            // Write via write_atomic so the file has owner-only permissions on Windows and Unix.
            crate::store::write_atomic(&snap, payload).unwrap();
            restore(&root, &terminals).unwrap();
            assert!(!snap.exists(), "{label}: corrupt pty-history.json should be quarantined");
            let backups: Vec<_> = std::fs::read_dir(&run_dir)
                .unwrap()
                .flatten()
                .map(|e| e.path())
                .filter(|entry| {
                    entry
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("pty-history.json.corrupt.") && n.ends_with(".bak"))
                })
                .collect();
            assert!(
                backups.iter().any(|b| std::fs::read(b).unwrap() == *payload),
                "{label}: quarantined backup must preserve exact bytes"
            );
        }
    }

    #[test]
    fn restore_prunes_orphaned_panes_using_stored_index_without_copying_sessions() {
        let _home = crate::store::temp_home();
        let root = crate::store::root().unwrap();
        let run_dir = root.join("run");
        crate::store::ensure_dir(run_dir).unwrap();
        let sessions: Vec<crate::store::index::SessionEntry> = serde_json::from_value(serde_json::json!([
            {
                "id": "sess-live", "projectPath": "/repo", "cwd": "/repo", "title": "Live",
                "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z",
                "tabs": [{ "id": "tab-live", "harness": "claude", "created": "2026-01-01T00:00:00Z" }]
            }
        ])).unwrap();
        crate::store::index::save(&sessions).unwrap();

        let history = vec![
            History { id: "tab:tab-live".into(), cwd: "/repo".into(), created: "now".into(), title: None, renamed: false, docked: None, data: b"keep-tab".to_vec() },
            History { id: "tab:tab-gone".into(), cwd: "/repo".into(), created: "now".into(), title: None, renamed: false, docked: None, data: b"drop-tab".to_vec() },
            History { id: "sess-live:1".into(), cwd: "/repo".into(), created: "now".into(), title: Some("shell".into()), renamed: false, docked: None, data: b"keep-shell".to_vec() },
            History { id: "sess-gone:1".into(), cwd: "/repo".into(), created: "now".into(), title: Some("gone".into()), renamed: false, docked: None, data: b"drop-shell".to_vec() },
        ];
        crate::store::write_atomic(&path(&root), &serde_json::to_vec(&history).unwrap()).unwrap();

        crate::store::index::TEST_COPIES.with(|copies| copies.set(0));
        let terminals = crate::pty::Terminals::new();
        restore(&root, &terminals).unwrap();
        assert_eq!(crate::store::index::TEST_COPIES.with(std::cell::Cell::get), 0, "restore should read stored index without cloning sessions");
        assert!(!path(&root).exists());
        let restored: Vec<String> = terminals.history(TOTAL_BYTES).into_iter().map(|pane| pane.id).collect();
        assert!(restored.contains(&"tab:tab-live".to_string()));
        assert!(restored.contains(&"sess-live:1".to_string()));
        assert!(!restored.contains(&"tab:tab-gone".to_string()));
        assert!(!restored.contains(&"sess-gone:1".to_string()));
    }
}
