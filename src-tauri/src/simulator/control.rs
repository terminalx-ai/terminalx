//! Control API handlers for `simulator.*` commands (CLI and built-in MCP server).

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::control::ControlError;

use super::{
    device_key, devices, Platform, SimulatorDevice, SimulatorError, SimulatorRuntime,
    SimulatorUiEvent, UI_EVENT,
};

fn recovery_for(code: &str) -> Option<String> {
    let msg = match code {
        "simulator_not_found" => "Run `terminalx simulator list --json` to see available iOS Simulators and Android Emulators.",
        "simulator_not_booted" => "Run `terminalx simulator open --device <id>` first to boot the device.",
        "simulator_unavailable" => "Install Xcode (macOS) for iOS Simulators or Android SDK Platform-Tools/Emulator for Android.",
        "simulator_input_failed" => "Ensure the device is booted. For headless iOS taps without Accessibility, install `axe` (`brew install cameroncooke/axe/axe`).",
        _ => return None,
    };
    Some(msg.into())
}

impl From<SimulatorError> for ControlError {
    fn from(err: SimulatorError) -> Self {
        ControlError::new(&err.code, err.message, recovery_for(&err.code))
    }
}

fn opt_str<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn opt_platform(params: &Value) -> Result<Option<Platform>, ControlError> {
    let Some(raw) = opt_str(params, "platform") else {
        return Ok(None);
    };
    Platform::parse(raw)
        .map(Some)
        .ok_or_else(|| ControlError::invalid(format!("platform must be 'ios' or 'android', got '{raw}'.")))
}

fn opt_f64(params: &Value, key: &str) -> Option<f64> {
    params
        .get(key)
        .and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok())))
}

fn require_f64(params: &Value, key: &str) -> Result<f64, ControlError> {
    opt_f64(params, key).ok_or_else(|| ControlError::invalid(format!("Missing numeric argument '{key}'.")))
}

fn resolve_target(params: &Value) -> Result<SimulatorDevice, ControlError> {
    let platform = opt_platform(params)?;
    let selector = opt_str(params, "device").or_else(|| opt_str(params, "deviceId"));
    devices::resolve_device(selector, platform).map_err(ControlError::from)
}

pub fn handle(rt: &Arc<SimulatorRuntime>, command: &str, params: Value) -> Result<Value, ControlError> {
    let verb = command.strip_prefix("simulator.").unwrap_or(command);
    match verb {
        "status" => Ok(serde_json::to_value(rt.status()).unwrap_or(Value::Null)),
        "list" => {
            let platform = opt_platform(&params)?;
            let devices = devices::list_devices(platform);
            let status = rt.status();
            Ok(json!({
                "devices": devices,
                "status": status,
            }))
        }
        "open" | "boot" => {
            let target = resolve_target(&params)?;
            let booted = devices::boot_device(target.platform, &target.id)?;
            let show_ui = params.get("ui").and_then(Value::as_bool).unwrap_or(true);
            let slot = opt_str(&params, "slot").unwrap_or("primary").to_string();
            let raw_presentation = opt_str(&params, "presentation").map(|s| s.to_ascii_lowercase());
            let presentation = match raw_presentation.as_deref() {
                Some("floating") | Some("float") => "floating".to_string(),
                Some("panel") | Some("dock") | Some("docked") => "docked".to_string(),
                // Duo (`slot: "secondary"`) floats side-by-side; otherwise default to docked in the Right Panel.
                _ if slot == "secondary" => "floating".to_string(),
                _ => "docked".to_string(),
            };
            if show_ui {
                rt.emit(
                    UI_EVENT,
                    SimulatorUiEvent {
                        action: "open".into(),
                        platform: booted.platform,
                        device_id: booted.id.clone(),
                        name: Some(booted.name.clone()),
                        slot: slot.clone(),
                        presentation: presentation.clone(),
                    },
                );
            }
            let _ = rt.streams.start(rt.clone(), booted.platform, &booted.id);
            Ok(json!({
                "device": booted,
                "slot": slot,
                "presentation": presentation,
                "streaming": true,
            }))
        }
        "shutdown" => {
            let target = resolve_target(&params)?;
            let key = device_key(target.platform, &target.id);
            rt.streams.stop(&key);
            devices::shutdown_device(target.platform, &target.id)?;
            rt.emit(
                UI_EVENT,
                SimulatorUiEvent {
                    action: "close".into(),
                    platform: target.platform,
                    device_id: target.id.clone(),
                    name: Some(target.name.clone()),
                    slot: "primary".into(),
                    presentation: "floating".into(),
                },
            );
            Ok(json!({
                "shutdown": true,
                "device": target,
            }))
        }
        "screenshot" => {
            let target = resolve_target(&params)?;
            if !target.booted {
                return Err(SimulatorError::new(
                    "simulator_not_booted",
                    format!("Device '{}' is not booted.", target.name),
                )
                .into());
            }
            let out = opt_str(&params, "path").map(PathBuf::from);
            let (saved, width, height) = rt.streams.save_screenshot(target.platform, &target.id, out.as_deref())?;
            Ok(json!({
                "path": saved.to_string_lossy(),
                "width": width,
                "height": height,
                "device": target,
            }))
        }
        "tap" => {
            let target = resolve_target(&params)?;
            let x = require_f64(&params, "x")?;
            let y = require_f64(&params, "y")?;
            let key = device_key(target.platform, &target.id);
            rt.streams.bump_activity(&key);
            devices::tap(target.platform, &target.id, x, y)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id, "x": x, "y": y }))
        }
        "swipe" => {
            let target = resolve_target(&params)?;
            let x1 = require_f64(&params, "x1")?;
            let y1 = require_f64(&params, "y1")?;
            let x2 = require_f64(&params, "x2")?;
            let y2 = require_f64(&params, "y2")?;
            let duration_ms = opt_f64(&params, "durationMs")
                .or_else(|| opt_f64(&params, "duration"))
                .map(|v| v as u32)
                .unwrap_or(280);
            let key = device_key(target.platform, &target.id);
            rt.streams.bump_activity(&key);
            devices::swipe(target.platform, &target.id, x1, y1, x2, y2, duration_ms)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id }))
        }
        "type" => {
            let target = resolve_target(&params)?;
            let text = opt_str(&params, "text").ok_or_else(|| ControlError::invalid("Missing 'text'."))?;
            let key = device_key(target.platform, &target.id);
            rt.streams.bump_activity(&key);
            devices::type_text(target.platform, &target.id, text)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id }))
        }
        "button" => {
            let target = resolve_target(&params)?;
            let button = opt_str(&params, "button")
                .or_else(|| opt_str(&params, "name"))
                .ok_or_else(|| ControlError::invalid("Missing 'button' name."))?;
            let key = device_key(target.platform, &target.id);
            rt.streams.bump_activity(&key);
            devices::press_button(target.platform, &target.id, button)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id, "button": button }))
        }
        "rotate" => {
            let target = resolve_target(&params)?;
            let orientation = opt_str(&params, "orientation");
            let key = device_key(target.platform, &target.id);
            rt.streams.bump_activity(&key);
            devices::rotate(target.platform, &target.id, orientation)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id }))
        }
        "open_url" => {
            let target = resolve_target(&params)?;
            let url = opt_str(&params, "url").ok_or_else(|| ControlError::invalid("Missing 'url'."))?;
            let key = device_key(target.platform, &target.id);
            devices::open_url(target.platform, &target.id, url)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id, "url": url }))
        }
        "install" => {
            let target = resolve_target(&params)?;
            let path = opt_str(&params, "path").ok_or_else(|| ControlError::invalid("Missing 'path'."))?;
            devices::install_app(target.platform, &target.id, path)?;
            Ok(json!({ "ok": true, "device": target.id, "path": path }))
        }
        "launch" => {
            let target = resolve_target(&params)?;
            let app = opt_str(&params, "app")
                .or_else(|| opt_str(&params, "appId"))
                .ok_or_else(|| ControlError::invalid("Missing 'app' bundle/package id."))?;
            let key = device_key(target.platform, &target.id);
            devices::launch_app(target.platform, &target.id, app)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id, "app": app }))
        }
        "terminate" => {
            let target = resolve_target(&params)?;
            let app = opt_str(&params, "app")
                .or_else(|| opt_str(&params, "appId"))
                .ok_or_else(|| ControlError::invalid("Missing 'app' bundle/package id."))?;
            devices::terminate_app(target.platform, &target.id, app)?;
            Ok(json!({ "ok": true, "device": target.id, "app": app }))
        }
        "appearance" => {
            let target = resolve_target(&params)?;
            let mode = opt_str(&params, "mode").ok_or_else(|| ControlError::invalid("Missing 'mode' (dark|light)."))?;
            let key = device_key(target.platform, &target.id);
            devices::set_appearance(target.platform, &target.id, mode)?;
            rt.streams.bump_activity(&key);
            Ok(json!({ "ok": true, "device": target.id, "mode": mode }))
        }
        "logs" => {
            let target = resolve_target(&params)?;
            let lines = opt_f64(&params, "lines").map(|n| n as usize).unwrap_or(100);
            let logs = devices::read_logs(target.platform, &target.id, lines)?;
            Ok(json!({ "device": target.id, "logs": logs }))
        }
        other => Err(ControlError::invalid(format!("Unknown simulator command '{other}'."))),
    }
}
