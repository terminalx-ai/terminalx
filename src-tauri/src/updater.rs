//! The app updater is a native network operation. Its plugin transport does
//! not use our HTTP agent, so admission spans the entire bounded transfer.
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use serde::Serialize;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

struct Found { id: String, update: tauri_plugin_updater::Update, privacy: crate::data_privacy::Ticket }
static FOUND: Mutex<Option<Found>> = Mutex::new(None);
/// An update downloaded and not yet installed: the window has a step to take
/// between the two on Windows, where installing ends this process.
static DOWNLOADED: Mutex<Option<(Found, Vec<u8>)>> = Mutex::new(None);

#[derive(Serialize)]
pub struct Available { id: String, version: String }

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all_fields = "camelCase")]
pub enum DownloadEvent {
    Started { content_length: Option<u64> },
    Progress { chunk_length: usize },
    Finished,
}

/// Canonical GitHub repository for signed desktop update manifests.
/// Never rely on the legacy `terminalx-ai/raccoon` rename redirect.
const CANONICAL_UPDATER_REPO: &str = "terminalx-ai/terminalx";

fn platform_feed_filename() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "latest-windows.json"
    }
    #[cfg(target_os = "linux")]
    {
        "latest-linux.json"
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        "latest.json"
    }
}

/// Resolve the canonical HTTPS update manifest endpoint for `channel`.
/// Static GitHub Releases ignore custom headers like `X-Raccoon-Channel`, so
/// channels must resolve to distinct feed paths on the canonical repository.
fn feed_endpoint(channel: &str) -> anyhow::Result<tauri::Url> {
    let feed = platform_feed_filename();
    let url = match channel {
        "stable" => format!("https://github.com/{CANONICAL_UPDATER_REPO}/releases/latest/download/{feed}"),
        "beta" => format!("https://github.com/{CANONICAL_UPDATER_REPO}/releases/download/beta/{feed}"),
        _ => anyhow::bail!("Unknown update channel"),
    };
    Ok(tauri::Url::parse(&url)?)
}

#[tauri::command]
pub async fn app_update_check(app: tauri::AppHandle, window: tauri::WebviewWindow, channel: String) -> Result<Option<Available>, String> {
    crate::commands::require_main_window(&window)?;
    let privacy = crate::data_privacy::Ticket::default();
    let result = async {
        let endpoint = feed_endpoint(&channel)?;
        let updater = app
            .updater_builder()
            .endpoints(vec![endpoint])?
            .timeout(crate::data_privacy::TRANSFER_TIMEOUT)
            .build()?;
        let (update, no_feed) = crate::data_privacy::transfer(&privacy, async {
            match updater.check().await {
                Ok(update) => Ok((update, false)),
                Err(error) if no_build_for_this_system(&error) => {
                    // The plugin says "no release" for any failed answer, not only a missing feed: kept visible in the log.
                    log::warn!("no update for this system in the feed: {error}");
                    Ok((None, true))
                }
                Err(error) => Err(error.into()),
            }
        }).await?;
        // A new check replaces whatever an earlier one found or downloaded.
        DOWNLOADED.lock().unwrap().take();
        let mut found = FOUND.lock().unwrap();
        *found = update.map(|update| Found { id: uuid::Uuid::new_v4().to_string(), update, privacy });
        // Not "you have the latest": nothing is known about newer versions.
        anyhow::ensure!(!no_feed, "{NO_UPDATE_FEED}");
        Ok::<_, anyhow::Error>(found.as_ref().map(|found| Available { id: found.id.clone(), version: found.update.version.clone() }))
    }.await;
    result.map_err(|error| format!("{error:#}"))
}

/// The answer of [`app_update_check`] when there is no update information for
/// this system. The page has the same word (`updateErrors.ts`).
const NO_UPDATE_FEED: &str = "no_update_feed";

/// Windows and Linux builds are published after the macOS one, and by a job of
/// their own: until then the feed has no entry for them, or no feed answers at
/// all. That is no error to show, and not the latest version either. On macOS
/// it stays an error.
fn no_build_for_this_system(error: &tauri_plugin_updater::Error) -> bool {
    !cfg!(target_os = "macos") && matches!(error, tauri_plugin_updater::Error::TargetsNotFound(_) | tauri_plugin_updater::Error::ReleaseNotFound)
}

/// Download the update found by [`app_update_check`]; [`app_update_apply`] installs it.
#[tauri::command]
pub async fn app_update_download(window: tauri::WebviewWindow, id: String, progress: tauri::ipc::Channel<DownloadEvent>) -> Result<(), String> {
    crate::commands::require_main_window(&window)?;
    let result = async {
        let found = {
            let mut found = FOUND.lock().unwrap();
            anyhow::ensure!(found.as_ref().is_some_and(|found| found.id == id), "Check for updates again before installing");
            found.take().unwrap()
        };
        DOWNLOADED.lock().unwrap().take();
        let finished = progress.clone();
        let mut began = false;
        let bytes = match crate::data_privacy::transfer(&found.privacy, async {
            Ok(found.update.download(|chunk_length, content_length| {
                if !began { let _ = progress.send(DownloadEvent::Started { content_length }); began = true; }
                let _ = progress.send(DownloadEvent::Progress { chunk_length });
            }, || { let _ = finished.send(DownloadEvent::Finished); }).await?)
        }).await {
            Ok(bytes) => bytes,
            Err(error) => {
                // Keep the found update available so "Try again" can restart the download (PRO-304).
                let mut slot = FOUND.lock().unwrap();
                if slot.is_none() {
                    *slot = Some(found);
                }
                return Err(error);
            }
        };
        *DOWNLOADED.lock().unwrap() = Some((found, bytes));
        Ok::<_, anyhow::Error>(())
    }.await;
    result.map_err(|error| format!("{error:#}"))
}

/// Install the update [`app_update_download`] downloaded. On Windows the
/// installer takes over and this process exits before the call returns.
#[tauri::command]
pub async fn app_update_apply(window: tauri::WebviewWindow, id: String) -> Result<(), String> {
    crate::commands::require_main_window(&window)?;
    let result = async {
        let (found, bytes) = {
            let mut downloaded = DOWNLOADED.lock().unwrap();
            anyhow::ensure!(downloaded.as_ref().is_some_and(|(found, _)| found.id == id), "Check for updates again before installing");
            downloaded.take().unwrap()
        };
        // Pause new account refreshes and flush any in-flight refresh or pending
        // Keychain save across `install(bytes)`: on Windows NSIS `/UPDATE` exits
        // without `RunEvent::Exit`, so holding `_account_pause` prevents a new
        // refresh from starting mid-install (and drops cleanly to resume on error).
        // Run before `found.privacy.enter()` so the guard is never held across `.await`.
        let account = window.state::<crate::AppState>().account.clone();
        let _account_pause = tokio::task::spawn_blocking(move || account.pause_refreshes_and_flush())
            .await
            .ok();
        // A transfer that activation drained is discarded, never installed
        // or revived after privacy is turned back off.
        let _privacy = found.privacy.enter()?;
        if let Err(error) = found.update.install(bytes) {
            // Keep the update record so "Try again" can retry the download/install (PRO-304).
            let mut slot = FOUND.lock().unwrap();
            if slot.is_none() {
                *slot = Some(found);
            }
            return Err(error.into());
        }
        Ok::<_, anyhow::Error>(())
    }.await;
    result.map_err(|error| format!("{error:#}"))
}

/// Resolve the installed `.app` bundle (on macOS) or executable path to reveal in the file manager.
pub(crate) fn app_bundle_for_reveal(exe: &Path) -> PathBuf {
    for ancestor in exe.ancestors() {
        if ancestor.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("app")) {
            return ancestor.to_path_buf();
        }
    }
    exe.to_path_buf()
}

/// Reveal the running TerminalX app bundle in Finder / the system file manager (PRO-304).
#[tauri::command]
pub fn reveal_app_in_finder(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    crate::commands::require_main_window(&window)?;
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let target = app_bundle_for_reveal(&exe);
    app.opener().reveal_item_in_dir(target).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use tauri_plugin_updater::Error;

    #[test]
    fn a_feed_without_this_system_is_no_update_off_macos_and_an_error_on_it() {
        let missing = [Error::TargetsNotFound(vec!["windows-x86_64".into()]), Error::ReleaseNotFound];
        for error in &missing {
            assert_eq!(super::no_build_for_this_system(error), !cfg!(target_os = "macos"), "{error}");
        }
        assert!(!super::no_build_for_this_system(&Error::Network("refused".into())));
    }

    #[test]
    fn updater_main_window_guard_rejects_floating_and_chat_windows() {
        assert!(crate::commands::require_main_window_label("main").is_ok());
        assert!(crate::commands::require_main_window_label("floating").is_err());
        assert!(crate::commands::require_main_window_label("chat-1234").is_err());
        assert!(crate::commands::require_main_window_label("").is_err());
    }

    #[test]
    fn feed_endpoints_target_canonical_terminalx_repo_with_per_channel_isolation() {
        let stable = super::feed_endpoint("stable").unwrap();
        let beta = super::feed_endpoint("beta").unwrap();
        assert_eq!(stable.scheme(), "https");
        assert_eq!(beta.scheme(), "https");
        assert!(stable.as_str().starts_with("https://github.com/terminalx-ai/terminalx/releases/latest/download/"));
        assert!(beta.as_str().starts_with("https://github.com/terminalx-ai/terminalx/releases/download/beta/"));
        assert!(!stable.as_str().contains("terminalx-ai/raccoon"));
        assert!(!beta.as_str().contains("terminalx-ai/raccoon"));
        assert_ne!(stable, beta);
        assert!(super::feed_endpoint("nightly").is_err());
        assert!(super::feed_endpoint("").is_err());
    }

    #[test]
    fn app_bundle_for_reveal_walks_up_to_macos_app_bundle() {
        use std::path::Path;
        assert_eq!(
            super::app_bundle_for_reveal(Path::new("/Applications/TerminalX.app/Contents/MacOS/TerminalX")),
            Path::new("/Applications/TerminalX.app")
        );
        assert_eq!(
            super::app_bundle_for_reveal(Path::new("/usr/local/bin/terminalx")),
            Path::new("/usr/local/bin/terminalx")
        );
    }
}
