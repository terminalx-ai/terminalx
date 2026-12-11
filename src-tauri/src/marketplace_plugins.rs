#![cfg_attr(not(feature = "desktop"), allow(dead_code))]
//! Persistent state for Marketplace plugins (added & disabled plugin IDs).
//!
//! Stored atomically in `<store::root()>/marketplace-plugins.json` so enabled
//! and disabled plugin choices survive across sessions, restarts, and webview
//! storage resets rather than living only in `window.localStorage`.

use std::collections::HashSet;
use std::path::Path;

use anyhow::Result;
use serde::{Deserialize, Serialize};

const STATE_FILE: &str = "marketplace-plugins.json";

#[cfg(feature = "desktop")]
type CmdResult<T> = std::result::Result<T, String>;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MarketplacePluginState {
    #[serde(default)]
    pub added: Vec<String>,
    #[serde(default)]
    pub disabled: Vec<String>,
}

fn sanitize_ids(ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(ids.len());
    for raw in ids {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

impl MarketplacePluginState {
    pub fn normalized(&self) -> Self {
        Self {
            added: sanitize_ids(&self.added),
            disabled: sanitize_ids(&self.disabled),
        }
    }
}

pub fn load_in(dir: &Path) -> Result<MarketplacePluginState> {
    let path = dir.join(STATE_FILE);
    let loaded = crate::store::read_json::<MarketplacePluginState>(&path)?.unwrap_or_default();
    Ok(loaded.normalized())
}

pub fn save_in(dir: &Path, state: &MarketplacePluginState) -> Result<MarketplacePluginState> {
    crate::store::ensure_dir(dir.to_path_buf())?;
    let normalized = state.normalized();
    let path = dir.join(STATE_FILE);
    crate::store::write_json(&path, &normalized)?;
    Ok(normalized)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn marketplace_plugins_get() -> CmdResult<MarketplacePluginState> {
    let dir = crate::store::root().map_err(|error| error.to_string())?;
    load_in(&dir).map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn marketplace_plugins_set(
    added: Vec<String>,
    disabled: Vec<String>,
) -> CmdResult<MarketplacePluginState> {
    let dir = crate::store::root().map_err(|error| error.to_string())?;
    save_in(&dir, &MarketplacePluginState { added, disabled }).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_returns_empty_state() {
        let dir = tempfile::tempdir().unwrap();
        let state = load_in(dir.path()).unwrap();
        assert_eq!(state, MarketplacePluginState::default());
    }

    #[test]
    fn saves_deduplicates_and_reloads_marketplace_plugin_state() {
        let dir = tempfile::tempdir().unwrap();
        let saved = save_in(
            dir.path(),
            &MarketplacePluginState {
                added: vec![
                    " google-docs ".into(),
                    "gmail".into(),
                    "google-docs".into(),
                    "".into(),
                    "bad\nname".into(),
                ],
                disabled: vec!["gmail".into(), "gmail".into()],
            },
        )
        .unwrap();

        assert_eq!(saved.added, vec!["google-docs", "gmail"]);
        assert_eq!(saved.disabled, vec!["gmail"]);

        let reloaded = load_in(dir.path()).unwrap();
        assert_eq!(reloaded, saved);
        assert!(dir.path().join(STATE_FILE).is_file());
    }
}
