//! The island: what the sessions are doing, beside the notch of a Mac.
//!
//! The main window decides what it says (`src/lib/island.ts`), by the rules its own pages follow, and sends a whole
//! `View` at each change. Here it is drawn without a web view, and what the reader does on it goes back to that window
//! as an `Action`. Other systems have no such place: there the commands answer `false` and nothing else happens.

// The parts that decide are plain Rust, so that every system tests them; only macOS uses them.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::collections::HashMap;

use tauri::AppHandle;

mod layout;
#[cfg(target_os = "macos")]
mod mac;
mod model;
mod shape;
mod state;

use model::View;

/// The reader did something on the island: a `model::Action`, to the main window.
#[cfg(target_os = "macos")]
const ACTION_EVENT: &str = "island_action";
/// Twenty points at three times their size, for every agent there is.
const MOST_ICONS: usize = 64;
const LARGEST_ICON: usize = 64 * 1024;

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
}
