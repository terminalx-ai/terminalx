//! macOS Full Disk Access probe and System Settings helper (PRO-151).

use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;

use serde::Serialize;

pub const FULL_DISK_ACCESS_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";
pub const OPEN_SETTINGS_FAILED: &str =
    "Couldn’t open System Settings. Open Privacy & Security › Full Disk Access and turn on TerminalX.";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FullDiskAccessStatus {
    pub supported: bool,
    /// `"granted"`, `"not-granted"`, or `"unsupported"` off macOS.
    pub status: String,
}

/// Probe whether this process can read a TCC-protected file.
pub fn probe_path(path: &Path) -> &'static str {
    match std::fs::File::open(path) {
        Ok(_) => "granted",
        Err(_) => "not-granted",
    }
}

/// Protected macOS paths gated by Full Disk Access.
#[cfg(target_os = "macos")]
fn protected_candidates(home: &Path) -> [PathBuf; 2] {
    [
        home.join("Library/Application Support/com.apple.TCC/TCC.db"),
        home.join("Library/Safari/Bookmarks.plist"),
    ]
}

/// Probe Full Disk Access status on the current system.
pub fn status() -> FullDiskAccessStatus {
    #[cfg(target_os = "macos")]
    {
        let granted = dirs::home_dir().is_some_and(|home| {
            protected_candidates(&home)
                .iter()
                .any(|candidate| probe_path(candidate) == "granted")
        });
        FullDiskAccessStatus {
            supported: true,
            status: if granted { "granted".into() } else { "not-granted".into() },
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        FullDiskAccessStatus {
            supported: false,
            status: "unsupported".into(),
        }
    }
}

/// Open macOS System Settings directly at Privacy & Security › Full Disk Access.
pub fn open_system_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/usr/bin/open")
            .arg(FULL_DISK_ACCESS_URL)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|_| OPEN_SETTINGS_FAILED.to_string())?;
        if output.success() {
            Ok(())
        } else {
            Err(OPEN_SETTINGS_FAILED.to_string())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(OPEN_SETTINGS_FAILED.to_string())
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn full_disk_access_status() -> Result<FullDiskAccessStatus, String> {
    tauri::async_runtime::spawn_blocking(status)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn open_full_disk_access_settings(window: tauri::WebviewWindow) -> Result<(), String> {
    crate::commands::require_main_window(&window)?;
    tauri::async_runtime::spawn_blocking(open_system_settings)
        .await
        .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_path_reports_granted_when_readable_and_not_granted_otherwise() {
        let dir = tempfile::tempdir().unwrap();
        let readable = dir.path().join("TCC.db");
        std::fs::write(&readable, b"ok").unwrap();
        assert_eq!(probe_path(&readable), "granted");

        let missing = dir.path().join("missing.db");
        assert_eq!(probe_path(&missing), "not-granted");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let locked = dir.path().join("locked.db");
            std::fs::write(&locked, b"secret").unwrap();
            std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
            if unsafe { libc::geteuid() } != 0 {
                assert_eq!(probe_path(&locked), "not-granted");
            }
            let _ = std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600));
        }
    }
}
