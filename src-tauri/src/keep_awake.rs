//! Keep this Mac awake while agents are working, releasing below 10% battery (PRO-151).
//!
//! Shares [`crate::power::Assertion`] with connected-phone keep-awake (`pairing::PairingManager`).
//! Reports combined assertion state so the status bar shows "Keeping awake" whenever any
//! TerminalX assertion is held.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use serde::Serialize;

use crate::power::{self, Assertion, PowerReading, AGENTS_WORKING};

pub const KEEP_AWAKE_EVENT: &str = "keep_awake_changed";
const BATTERY_POLL_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeStatus {
    pub supported: bool,
    pub agents_enabled: bool,
    /// True when at least one TerminalX keep-awake assertion is currently held (agents or phone).
    pub holding: bool,
    /// Human-readable reasons for every held assertion.
    pub reasons: Vec<String>,
    pub on_ac_power: bool,
    pub battery_percent: Option<u8>,
}

#[derive(Default)]
struct State {
    enabled: Option<bool>,
    agents_working: bool,
    assertion: Option<Assertion>,
    last_reading: Option<PowerReading>,
}

pub struct AgentKeepAwake {
    state: Mutex<State>,
    supported: bool,
    stopped: AtomicBool,
}

impl Default for AgentKeepAwake {
    fn default() -> Self {
        Self::new(cfg!(target_os = "macos"))
    }
}

impl AgentKeepAwake {
    pub fn new(supported: bool) -> Self {
        Self {
            state: Mutex::new(State::default()),
            supported,
            stopped: AtomicBool::new(false),
        }
    }

    pub fn is_supported(&self) -> bool {
        self.supported
    }

    fn enabled(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        *state.enabled.get_or_insert_with(|| crate::store::settings::load().agents.keep_awake)
    }

    pub fn status(&self) -> KeepAwakeStatus {
        let reading = self.state.lock().unwrap().last_reading.unwrap_or_else(power::current_reading);
        self.build_status(reading)
    }

    fn build_status(&self, reading: PowerReading) -> KeepAwakeStatus {
        let agents_enabled = self.enabled();
        let held = power::held();
        let reasons: Vec<String> = held.iter().map(|entry| entry.reason.text().to_owned()).collect();
        KeepAwakeStatus {
            supported: self.supported,
            agents_enabled,
            holding: !reasons.is_empty(),
            reasons,
            on_ac_power: reading.on_ac_power,
            battery_percent: reading.battery_percent,
        }
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<KeepAwakeStatus> {
        let mut settings = crate::store::settings::load();
        settings.agents.keep_awake = enabled;
        crate::store::settings::save(&settings)?;
        self.state.lock().unwrap().enabled = Some(enabled);
        Ok(self.reconcile(power::current_reading()))
    }

    pub fn reload_settings(&self) -> KeepAwakeStatus {
        self.state.lock().unwrap().enabled = Some(crate::store::settings::load().agents.keep_awake);
        self.reconcile(power::current_reading())
    }

    pub fn set_agents_working(&self, working: bool) -> KeepAwakeStatus {
        self.state.lock().unwrap().agents_working = working;
        self.reconcile(power::current_reading())
    }

    /// Reconcile the agent keep-awake assertion against `reading`.
    /// Holds [`AGENTS_WORKING`] iff supported, enabled, at least one agent tab is working,
    /// and battery is not below 10%.
    pub fn reconcile(&self, reading: PowerReading) -> KeepAwakeStatus {
        let enabled = self.enabled();
        let mut state = self.state.lock().unwrap();
        state.last_reading = Some(reading);
        let wanted = self.supported
            && !self.stopped.load(Ordering::SeqCst)
            && enabled
            && state.agents_working
            && reading.allows_agent_keep_awake();
        if !wanted {
            state.assertion = None;
        } else if state.assertion.is_none() {
            match Assertion::hold(AGENTS_WORKING) {
                Ok(assertion) => state.assertion = Some(assertion),
                Err(error) => log::warn!("could not keep this Mac awake while agents work: {error:#}"),
            }
        }
        drop(state);
        self.build_status(reading)
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.state.lock().unwrap().assertion = None;
    }

    /// Background monitor that periodically checks battery/AC status and drops assertions
    /// if battery falls below 10% (or if a laptop switches off AC power for phone keep-awake).
    #[cfg(feature = "desktop")]
    pub fn start_monitor(self: &Arc<Self>, app: tauri::AppHandle) {
        use tauri::{Emitter, Manager};
        if !self.supported {
            return;
        }
        let weak = Arc::downgrade(self);
        let _ = std::thread::Builder::new()
            .name("keep-awake-power-monitor".into())
            .spawn(move || {
                let mut last: Option<KeepAwakeStatus> = None;
                loop {
                    std::thread::sleep(BATTERY_POLL_INTERVAL);
                    let Some(manager) = weak.upgrade() else { break };
                    if manager.stopped.load(Ordering::SeqCst) {
                        break;
                    }
                    let reading = power::current_reading();
                    app.state::<crate::AppState>().pairing.refresh_keep_awake_with_reading(reading);
                    let current = manager.reconcile(reading);
                    if last.as_ref() != Some(&current) {
                        let _ = app.emit(KEEP_AWAKE_EVENT, &current);
                        last = Some(current);
                    }
                }
            });
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn keep_awake_status(state: tauri::State<'_, crate::AppState>) -> KeepAwakeStatus {
    state.keep_awake.status()
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn set_keep_awake_agents(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, crate::AppState>,
    enabled: bool,
) -> Result<KeepAwakeStatus, String> {
    use tauri::Emitter;
    crate::commands::require_main_window(&window)?;
    let manager = state.keep_awake.clone();
    let status = tauri::async_runtime::spawn_blocking(move || manager.set_enabled(enabled))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    let _ = app.emit(KEEP_AWAKE_EVENT, &status);
    let _ = app.emit("settings_file_changed", ());
    Ok(status)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn set_agents_working(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::AppState>,
    working: bool,
) -> KeepAwakeStatus {
    use tauri::Emitter;
    let status = state.keep_awake.set_agents_working(working);
    let _ = app.emit(KEEP_AWAKE_EVENT, &status);
    status
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent_assertion_held(manager: &AgentKeepAwake) -> bool {
        let serial = manager.state.lock().unwrap().assertion.as_ref().map(Assertion::serial);
        serial.is_some_and(|s| power::held().iter().any(|h| h.serial == s && h.reason == AGENTS_WORKING))
    }

    #[test]
    fn holds_while_agents_work_and_releases_when_done_or_below_ten_percent_battery() {
        let _home = crate::store::temp_home();
        let manager = AgentKeepAwake::new(true);

        // Idle: no assertion held even when enabled.
        let status = manager.reconcile(PowerReading { on_ac_power: true, battery_percent: Some(80) });
        assert!(status.agents_enabled);
        assert!(!agent_assertion_held(&manager));

        // Agent starts working on AC -> assertion held.
        let status = manager.set_agents_working(true);
        assert!(agent_assertion_held(&manager));
        assert!(status.holding);
        assert!(status.reasons.iter().any(|r| r == AGENTS_WORKING.text()));

        // Battery at 15% on battery -> still held.
        manager.reconcile(PowerReading { on_ac_power: false, battery_percent: Some(15) });
        assert!(agent_assertion_held(&manager));

        // Battery drops below 10% -> assertion released immediately.
        manager.reconcile(PowerReading { on_ac_power: false, battery_percent: Some(9) });
        assert!(!agent_assertion_held(&manager));

        // Plugged back in while still at 9% -> assertion re-acquired on AC power.
        manager.reconcile(PowerReading { on_ac_power: true, battery_percent: Some(9) });
        assert!(agent_assertion_held(&manager));

        // Turn finishes -> assertion released.
        manager.set_agents_working(false);
        assert!(!agent_assertion_held(&manager));
    }

    #[test]
    fn disabling_keep_awake_persists_and_releases_active_assertion() {
        let _home = crate::store::temp_home();
        let manager = AgentKeepAwake::new(true);
        manager.set_agents_working(true);
        assert!(agent_assertion_held(&manager));

        let status = manager.set_enabled(false).unwrap();
        assert!(!status.agents_enabled);
        assert!(!crate::store::settings::load().agents.keep_awake);
        assert!(!agent_assertion_held(&manager));

        let status = manager.set_enabled(true).unwrap();
        assert!(status.agents_enabled);
        assert!(crate::store::settings::load().agents.keep_awake);
        assert!(agent_assertion_held(&manager));
    }

    #[test]
    fn unsupported_platforms_never_hold_an_assertion() {
        let _home = crate::store::temp_home();
        let manager = AgentKeepAwake::new(false);
        let status = manager.set_agents_working(true);
        assert!(!status.supported);
        assert!(!agent_assertion_held(&manager));
    }
}
