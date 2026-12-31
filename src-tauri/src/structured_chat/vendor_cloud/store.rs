//! Durable per-tab state for vendor-hosted cloud threads.
//!
//! A TerminalX chat tab exists before its first message, while the vendor's
//! cloud assigns a thread or session identifier only once the first prompt is
//! delivered. Persisting `(thread_id, read_to, unsettled, stopped_start)` per
//! tab lets reopened chats continue the same cloud session without duplicating
//! replies.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

/// Persisted cursor and continuity state for one vendor cloud chat tab.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorCloudThread {
    /// Cloud thread or session identifier assigned by the vendor CLI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    /// Last event cursor already delivered into the chat transcript (Claude Cloud).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_to: Option<String>,
    /// Set from prompt send until the vendor confirms the turn finished.
    #[serde(default)]
    pub unsettled: bool,
    /// First prompt saved when the user stopped before a cloud session ID came
    /// back, so the next message carries it as non-binding context.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_start: Option<String>,
}

/// Format a message that follows a start stopped before the vendor returned a
/// session identifier, marking the earlier prompt strictly as context.
pub fn with_stopped_start_context(stopped: &str, message: &str) -> String {
    format!(
        "I stopped my earlier message before you answered. It is here for context only, so don't start on it unless I ask for it below:\n\n{stopped}\n\nMy message now:\n\n{message}"
    )
}

fn sanitize_segment(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

/// Atomic file-backed store for [`VendorCloudThread`] records.
#[derive(Debug, Clone)]
pub struct VendorCloudThreadStore {
    dir: PathBuf,
}

impl VendorCloudThreadStore {
    /// Default store directory under TerminalX's data root (`<root>/vendor-cloud`).
    pub fn default_store() -> Option<Self> {
        crate::store::root()
            .ok()
            .map(|root| Self::in_dir(root.join("vendor-cloud")))
    }

    /// Store rooted at an explicit directory (used in tests and isolated runtimes).
    pub fn in_dir(dir: PathBuf) -> Self {
        Self { dir }
    }

    fn path_for(&self, session_id: &str, tab_id: &str) -> PathBuf {
        let filename = format!(
            "{}--{}.json",
            sanitize_segment(session_id),
            sanitize_segment(tab_id)
        );
        self.dir.join(filename)
    }

    /// Load persisted state for `(session_id, tab_id)`, returning `Ok(None)` if
    /// no state file exists yet.
    pub fn read(&self, session_id: &str, tab_id: &str) -> Result<Option<VendorCloudThread>> {
        let path = self.path_for(session_id, tab_id);
        match fs::read_to_string(&path) {
            Ok(text) => {
                let parsed: VendorCloudThread = serde_json::from_str(&text)
                    .with_context(|| format!("parse vendor cloud state {}", path.display()))?;
                Ok(Some(parsed))
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err).with_context(|| format!("read {}", path.display())),
        }
    }

    /// Atomically persist `state` for `(session_id, tab_id)`.
    pub fn write(&self, session_id: &str, tab_id: &str, state: &VendorCloudThread) -> Result<()> {
        fs::create_dir_all(&self.dir)
            .with_context(|| format!("create {}", self.dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700));
        }
        let path = self.path_for(session_id, tab_id);
        let tmp = temp_path(&path);
        let bytes = serde_json::to_vec(state).context("serialize vendor cloud state")?;
        write_private_file(&tmp, &bytes)?;
        fs::rename(&tmp, &path)
            .with_context(|| format!("rename {} to {}", tmp.display(), path.display()))?;
        Ok(())
    }
}

fn temp_path(path: &Path) -> PathBuf {
    let mut name = path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    name.push(format!(".{}.{}.tmp", std::process::id(), uuid::Uuid::new_v4()));
    path.with_file_name(name)
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .with_context(|| format!("open {}", path.display()))?;
        file.write_all(bytes)
            .with_context(|| format!("write {}", path.display()))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::write(path, bytes).with_context(|| format!("write {}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_store_round_trips_and_sanitizes_identifiers() {
        let dir = tempfile::tempdir().unwrap();
        let store = VendorCloudThreadStore::in_dir(dir.path().to_path_buf());
        assert_eq!(store.read("s1", "t1").unwrap(), None);

        let record = VendorCloudThread {
            thread_id: Some("session_abc1234567".to_string()),
            read_to: Some("evt_99".to_string()),
            unsettled: true,
            stopped_start: Some("first try".to_string()),
        };
        store.write("s1/../evil", "t1/a", &record).unwrap();
        let loaded = store.read("s1/../evil", "t1/a").unwrap().unwrap();
        assert_eq!(loaded, record);
    }

    #[test]
    fn stopped_start_context_marks_previous_prompt_as_context_only() {
        let combined = with_stopped_start_context("Run full test suite", "Only check auth.rs");
        assert!(combined.contains("context only"));
        assert!(combined.contains("Run full test suite"));
        assert!(combined.contains("Only check auth.rs"));
    }
}
