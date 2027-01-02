//! The island: what the sessions are doing, beside the notch of a Mac.
//!
//! The main window decides what it says (`src/lib/island.ts`), by the rules its own pages follow, and sends a whole
//! `View` at each change. Here it is drawn without a web view, and what the reader does on it goes back to that window
//! as an `Action`. Other systems have no such place: there the commands answer `false` and nothing else happens.

// The parts that decide are plain Rust, so that every system tests them; only macOS uses them.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::collections::HashMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};

use crate::store::settings::{self, IslandSettings};

mod layout;
#[cfg(target_os = "macos")]
mod mac;
mod model;
mod shape;
mod state;

use model::View;

/// Emitted whenever the island's system-wide shortcut settings or registration status changes.
pub const STATUS_EVENT: &str = "island_status";
/// The reader did something on the island: a `model::Action`, to the main window.
#[cfg(target_os = "macos")]
const ACTION_EVENT: &str = "island_action";
/// Twenty points at three times their size, for every agent there is.
const MOST_ICONS: usize = 64;
const LARGEST_ICON: usize = 64 * 1024;

#[derive(Default)]
pub struct IslandShortcut {
    registered: Mutex<Option<Shortcut>>,
    shortcut_error: Mutex<Option<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandStatus {
    #[serde(flatten)]
    pub settings: IslandSettings,
    pub shortcut_error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandPatch {
    pub shortcut: Option<String>,
}

fn shortcut_of(binding: &str) -> Result<Shortcut, String> {
    crate::floating::accelerator(binding)?
        .parse::<Shortcut>()
        .map_err(|error| format!("The system does not accept this shortcut: {error}"))
}

pub fn status(app: &AppHandle) -> IslandStatus {
    IslandStatus {
        settings: settings::load().island,
        shortcut_error: app.state::<IslandShortcut>().shortcut_error.lock().unwrap().clone(),
    }
}

fn announce(app: &AppHandle) -> IslandStatus {
    let status = status(app);
    let _ = app.emit(STATUS_EVENT, &status);
    status
}

fn island_preference(all: &settings::Settings) -> Option<&str> {
    all.preferences.get("island").and_then(|value| value.as_str())
}

fn shortcut_to_register(all: &settings::Settings) -> Option<String> {
    if island_preference(all) == Some("off") {
        return None;
    }
    all.island.shortcut.clone().filter(|binding| !binding.trim().is_empty())
}

/// Register the island's system-wide toggle shortcut on macOS while the island is enabled.
pub fn register_shortcut(app: &AppHandle) {
    let state = app.state::<IslandShortcut>();
    let mut registered = state.registered.lock().unwrap();
    if let Some(old) = registered.take() {
        let _ = app.global_shortcut().unregister(old);
    }
    #[cfg(target_os = "macos")]
    let error = match shortcut_to_register(&settings::load()) {
        None => None,
        Some(binding) => match shortcut_of(&binding) {
            Err(problem) => Some(problem),
            Ok(shortcut) => match app.global_shortcut().register(shortcut) {
                Ok(()) => {
                    *registered = Some(shortcut);
                    None
                }
                Err(error) => Some(format!(
                    "{binding} could not be registered; another app may already use it ({error}). Choose different keys, or turn the shortcut off."
                )),
            },
        },
    };
    #[cfg(not(target_os = "macos"))]
    let error: Option<String> = None;
    if let Some(error) = &error {
        log::warn!("island shortcut: {error}");
    }
    *state.shortcut_error.lock().unwrap() = error;
}

/// Whether a pressed global shortcut is the island's toggle shortcut.
pub fn is_toggle_shortcut(app: &AppHandle, shortcut: &Shortcut) -> bool {
    app.state::<IslandShortcut>().registered.lock().unwrap().as_ref() == Some(shortcut)
}

/// Open or close the island from its system-wide shortcut, respecting the island's visibility setting.
pub fn toggle(app: &AppHandle) {
    let all = settings::load();
    let mode = island_preference(&all);
    if mode == Some("off") {
        return;
    }
    let allow_empty_list = mode != Some("nothing");
    #[cfg(target_os = "macos")]
    {
        if let Err(error) = on_island(app, move |island| island.toggle_keyboard(allow_empty_list)) {
            log::warn!("toggle the island: {error}");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, allow_empty_list);
}

pub fn update(app: &AppHandle, patch: IslandPatch) -> Result<IslandStatus, String> {
    let mut all = settings::load();
    let before = all.island.clone();
    if let Some(shortcut) = patch.shortcut {
        let shortcut = shortcut.trim().to_lowercase();
        if shortcut.is_empty() {
            all.island.shortcut = None;
        } else {
            shortcut_of(&shortcut)?;
            all.island.shortcut = Some(shortcut);
        }
    }
    settings::save(&all).map_err(|error| format!("{error:#}"))?;
    if all.island.shortcut != before.shortcut {
        register_shortcut(app);
    }
    Ok(announce(app))
}

/// Re-register the island shortcut when settings.json changes on disk.
pub fn reload_settings(app: &AppHandle) {
    register_shortcut(app);
    announce(app);
}

#[tauri::command]
pub fn island_status(app: AppHandle) -> IslandStatus {
    status(&app)
}

#[tauri::command]
pub fn set_island_settings(app: AppHandle, window: WebviewWindow, patch: IslandPatch) -> Result<IslandStatus, String> {
    if window.label() != "main" {
        return Err("Only the main TerminalX window can change island shortcut settings.".into());
    }
    update(&app, patch)
}

#[cfg(target_os = "macos")]
fn on_island(app: &AppHandle, act: impl FnOnce(&mac::Island) + Send + 'static) -> Result<(), String> {
    use std::cell::RefCell;
    thread_local! {
        static ISLAND: RefCell<Option<std::rc::Rc<mac::Island>>> = const { RefCell::new(None) };
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let Some(mtm) = objc2::MainThreadMarker::new() else { return };
        // Held outside the cell while it is used: what it does may come back here.
        let island = ISLAND.with(|slot| {
            slot.borrow_mut()
                .get_or_insert_with(|| {
                    std::rc::Rc::new(mac::Island::new(
                        mtm,
                        Box::new(move |action| {
                            use tauri::Emitter;
                            // Told before the app comes forward: the window forgets a request once the reader is back
                            // in it, and this one still has to be opened.
                            if let Err(error) = handle.emit_to("main", ACTION_EVENT, &action) {
                                log::warn!("tell the window what was pressed on the island: {error}");
                            }
                            if action.opens_the_app() {
                                crate::account::focus_main_window(&handle);
                            }
                        }),
                    ))
                })
                .clone()
        });
        act(&island);
    })
    .map_err(|error| error.to_string())
}

/// Show `view`, or put the island away with an empty one. Answers whether this system has an island.
/// The main window's alone, as `is_main_window_only_command` says.
#[tauri::command]
pub fn island_show(app: AppHandle, view: View) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        on_island(&app, move |island| island.tell(view))?;
        Ok(true)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, view);
        Ok(false)
    }
}

/// The agents' marks as PNG in base64, drawn by the window from the app's own icons.
#[tauri::command]
pub fn island_icons(app: AppHandle, icons: HashMap<String, String>) -> Result<(), String> {
    let icons = decode(icons)?;
    #[cfg(target_os = "macos")]
    on_island(&app, move |island| island.set_icons(&icons))?;
    #[cfg(not(target_os = "macos"))]
    let _ = (app, icons);
    Ok(())
}

fn decode(icons: HashMap<String, String>) -> Result<HashMap<String, Vec<u8>>, String> {
    use base64::Engine as _;
    if icons.len() > MOST_ICONS {
        return Err("Too many agent icons.".into());
    }
    icons
        .into_iter()
        .map(|(agent, png)| {
            let bytes = base64::engine::general_purpose::STANDARD.decode(png).map_err(|error| format!("The icon of {agent} cannot be read: {error}"))?;
            if bytes.len() > LARGEST_ICON || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err(format!("The icon of {agent} is not a small PNG."));
            }
            Ok((agent, bytes))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_small_png_pictures_become_icons() {
        use base64::Engine as _;
        let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
        let one = |bytes: &[u8]| decode(HashMap::from([("claude".to_string(), encode(bytes))]));
        let png = b"\x89PNG\r\n\x1a\nrest";
        assert_eq!(one(png).unwrap()["claude"], png);
        assert!(one(b"<svg/>").is_err());
        let mut large = png.to_vec();
        large.resize(LARGEST_ICON + 1, 0);
        assert!(one(&large).is_err());
        assert!(decode(HashMap::from([("claude".to_string(), "not base64!".to_string())])).is_err());
    }

    #[test]
    fn shortcut_registration_is_suppressed_while_the_island_is_off() {
        let mut all = settings::Settings::default();
        assert_eq!(shortcut_to_register(&all).as_deref(), Some("alt+shift+i"));
        all.preferences.insert("island".into(), serde_json::json!("off"));
        assert_eq!(shortcut_to_register(&all), None);
        all.preferences.insert("island".into(), serde_json::json!("everything"));
        assert_eq!(shortcut_to_register(&all).as_deref(), Some("alt+shift+i"));
    }
}
