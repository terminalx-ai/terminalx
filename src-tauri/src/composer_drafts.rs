//! Unsent composer text of local tabs, kept across a restart. One owner-only
//! file per tab, so two windows never overwrite each other's drafts. Only a tab
//! this computer's session index knows is kept: a cloud tab has its own cache.
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use anyhow::Result;

/// More than anyone types: a long paste is kept too.
const MAX_DRAFT_CHARS: usize = 1_000_000;
const MAX_DRAFTS: usize = 200;

fn folder() -> Result<PathBuf> {
    crate::store::ensure_dir(crate::store::root()?.join("composer-drafts"))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn local_tabs() -> Result<HashSet<String>> {
    Ok(crate::store::index::stored()?.iter().flat_map(|session| &session.tabs).map(|tab| tab.id.clone()).collect())
}

fn save(tab_id: &str, text: &str) -> Result<()> {
    if !valid_id(tab_id) {
        return Ok(());
    }
    let path = folder()?.join(format!("{tab_id}.json"));
    if text.is_empty() {
        return match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        };
    }
    if !local_tabs()?.contains(tab_id) {
        return Ok(());
    }
    // Said, not passed over: the window tells the person that this text is not saved.
    anyhow::ensure!(text.len() <= MAX_DRAFT_CHARS || text.chars().count() <= MAX_DRAFT_CHARS, "This text is too long to be saved");
    crate::store::write_json(&path, &text)
}

/// Every kept draft of a tab that still exists. Those of closed tabs are removed.
fn load() -> Result<HashMap<String, String>> {
    let tabs = local_tabs()?;
    let mut drafts = HashMap::new();
    for entry in std::fs::read_dir(folder()?)?.flatten() {
        let path = entry.path();
        if path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.contains(".corrupt.")) {
            continue;
        }
        let id = path.file_stem().and_then(|stem| stem.to_str()).filter(|id| valid_id(id)).map(str::to_owned);
        let Some(id) = id.filter(|id| tabs.contains(id) && path.extension().is_some_and(|ext| ext == "json")) else {
            let _ = std::fs::remove_file(&path);
            continue;
        };
        if drafts.len() < MAX_DRAFTS {
            if let Ok(Some(text)) = crate::store::read_json_opt_or_quarantine::<String>(&path) {
                drafts.insert(id, text);
            }
        }
    }
    Ok(drafts)
}

#[tauri::command]
pub async fn composer_drafts_load() -> Result<HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(|| load().map_err(|error| error.to_string())).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn composer_draft_save(tab_id: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save(&tab_id, &text).map_err(|error| error.to_string())).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_that_is_not_a_plain_id_never_becomes_a_path() {
        for id in ["", "../escape", "a/b", "a\\b", "C:", "a.b", &"x".repeat(129)] {
            assert!(!valid_id(id), "{id:?}");
        }
        assert!(valid_id("2f1c-tab_9"));
    }

    #[test]
    fn only_a_known_tabs_draft_is_kept_and_closing_it_lets_go() {
        let _home = crate::store::temp_home();
        save("not-a-local-tab", "private").unwrap();
        assert!(load().unwrap().is_empty(), "a cloud tab's or an issue's key is not kept");
        let stray = folder().unwrap().join("closed-tab.json");
        crate::store::write_json(&stray, &"left behind").unwrap();
        assert!(load().unwrap().is_empty());
        assert!(!stray.exists(), "a closed tab's draft is removed");
        save("../escape", "x").unwrap();
        assert!(!crate::store::root().unwrap().join("escape.json").exists());
    }

    #[test]
    fn a_long_draft_is_kept_whole_and_one_too_long_to_keep_is_an_error() {
        let _home = crate::store::temp_home();
        let session: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s1", "projectPath": "/p", "cwd": "/p", "title": "S1",
            "created": "2026-10-01T00:00:00Z", "modified": "2026-10-01T00:00:00Z",
            "tabs": [{"id": "tab-long", "harness": "claude", "created": "2026-10-01T00:00:00Z"}]
        }))
        .unwrap();
        crate::store::index::save(&[session]).unwrap();
        save("tab-long", "short").unwrap();
        let long = "x".repeat(64_001);
        save("tab-long", &long).unwrap();
        assert_eq!(load().unwrap()["tab-long"], long);
        let endless = "x".repeat(MAX_DRAFT_CHARS + 1);
        assert!(save("tab-long", &endless).is_err());
        // A cloud tab's draft has a cache of its own: nothing failed here.
        save("not-a-local-tab", &endless).unwrap();
    }

    #[test]
    fn corrupt_draft_and_corrupt_message_activity_do_not_block_healthy_drafts() {
        let _home = crate::store::temp_home();
        let session: crate::store::index::SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s1", "projectPath": "/p", "cwd": "/p", "title": "S1",
            "created": "2026-10-01T00:00:00Z", "modified": "2026-10-01T00:00:00Z",
            "tabs": [
                {"id": "tab-good", "harness": "claude", "created": "2026-10-01T00:00:00Z"},
                {"id": "tab-bad", "harness": "claude", "created": "2026-10-01T00:00:00Z"}
            ]
        }))
        .unwrap();
        crate::store::index::save(&[session]).unwrap();

        // Corrupt the session's message-activity.json with NUL bytes (exact Bug #1 symptom).
        let activity = crate::store::root().unwrap().join("sessions").join("s1").join("message-activity.json");
        std::fs::create_dir_all(activity.parent().unwrap()).unwrap();
        std::fs::write(&activity, [0u8; 16]).unwrap();

        // Save one healthy draft and one corrupt NUL-byte draft.
        save("tab-good", "unsent prompt").unwrap();
        let bad_draft = folder().unwrap().join("tab-bad.json");
        std::fs::write(&bad_draft, [0u8; 8]).unwrap();

        let loaded = load().unwrap();
        assert_eq!(loaded.get("tab-good").map(String::as_str), Some("unsent prompt"));
        assert!(!loaded.contains_key("tab-bad"));
        assert!(!bad_draft.exists(), "corrupt draft should be quarantined");

        // Reloading again must NOT delete the quarantined backup.
        let loaded_again = load().unwrap();
        assert_eq!(loaded_again.get("tab-good").map(String::as_str), Some("unsent prompt"));
        let backups: Vec<_> = std::fs::read_dir(folder().unwrap())
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|entry| {
                entry
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("tab-bad.json.corrupt.") && n.ends_with(".bak"))
            })
            .collect();
        assert_eq!(backups.len(), 1, "quarantined draft backup must be preserved across reloads");
        assert_eq!(std::fs::read(&backups[0]).unwrap(), vec![0u8; 8]);
    }
}
