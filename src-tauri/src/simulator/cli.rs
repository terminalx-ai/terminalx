//! CLI subcommands for `terminalx simulator ...` (iOS Simulators & Android Emulators).

use std::time::Duration;

use serde_json::{Map, Value};

use crate::cli::{invalid, Action, Tokens};
use crate::control::ControlError;

pub const HELP: &str = r#"  iOS & Android Simulators (rendered docked in TerminalX's Right Panel by default, or floating bottom-right):
  terminalx simulator status | list [--platform ios|android]
  terminalx simulator open|boot [--device ID|NAME] [--platform ios|android] [--presentation docked|floating] [--float|--dock|--panel] [--slot primary|secondary]
  terminalx simulator shutdown [--device ID|NAME] [--platform ios|android]
  terminalx simulator screenshot [--device ID|NAME] [--platform ios|android] [--path FILE]
  terminalx simulator tap --x N --y N [--device ID|NAME] [--platform ios|android]
  terminalx simulator swipe --x1 N --y1 N --x2 N --y2 N [--duration MS] [--device ID|NAME]
  terminalx simulator type --text TEXT [--device ID|NAME] | button --name home|back|recents|lock|enter|backspace
  terminalx simulator rotate [--orientation portrait|landscape] [--device ID|NAME]
  terminalx simulator open-url --url URL | install --path APP_OR_APK | launch --app ID | terminate --app ID
  terminalx simulator appearance --mode dark|light | logs [--lines N]"#;

const SIMULATOR_TIMEOUT: Duration = Duration::from_secs(90);

pub(crate) fn parse(tokens: &mut Tokens) -> Result<Action, ControlError> {
    let sub = tokens.required_front("simulator action")?;

    let mut params = Map::new();
    for (flag, key) in [("--device", "device"), ("--platform", "platform")] {
        if let Some(v) = tokens.option(flag)? {
            params.insert(key.into(), Value::String(v));
        }
    }

    let command = match sub.as_str() {
        "status" => "simulator.status",
        "list" => "simulator.list",
        "open" | "boot" => {
            if let Some(slot) = tokens.option("--slot")? {
                params.insert("slot".into(), Value::String(slot));
            }
            if let Some(pres) = tokens.option("--presentation")? {
                params.insert("presentation".into(), Value::String(pres));
            }
            if tokens.flag("--panel")? || tokens.flag("--dock")? || tokens.flag("--docked")? {
                params.insert("presentation".into(), Value::String("docked".into()));
            }
            if tokens.flag("--float")? || tokens.flag("--floating")? {
                params.insert("presentation".into(), Value::String("floating".into()));
            }
            if tokens.flag("--no-ui")? {
                params.insert("ui".into(), Value::Bool(false));
            }
            if sub == "open" { "simulator.open" } else { "simulator.boot" }
        }
        "shutdown" => "simulator.shutdown",
        "screenshot" => {
            if let Some(path) = tokens.option("--path")? {
                params.insert("path".into(), Value::String(path));
            }
            "simulator.screenshot"
        }
        "tap" => {
            let x = tokens.option("--x")?.ok_or_else(|| invalid("Missing --x"))?;
            let y = tokens.option("--y")?.ok_or_else(|| invalid("Missing --y"))?;
            params.insert("x".into(), Value::String(x));
            params.insert("y".into(), Value::String(y));
            "simulator.tap"
        }
        "swipe" => {
            for (flag, key) in [("--x1", "x1"), ("--y1", "y1"), ("--x2", "x2"), ("--y2", "y2")] {
                let v = tokens.option(flag)?.ok_or_else(|| invalid(&format!("Missing {flag}")))?;
                params.insert(key.into(), Value::String(v));
            }
            if let Some(d) = tokens.option("--duration")? {
                params.insert("durationMs".into(), Value::String(d));
            }
            "simulator.swipe"
        }
        "type" => {
            let text = tokens.option("--text")?.ok_or_else(|| invalid("Missing --text"))?;
            params.insert("text".into(), Value::String(text));
            "simulator.type"
        }
        "button" => {
            let name = tokens.option("--name")?.ok_or_else(|| invalid("Missing --name"))?;
            params.insert("button".into(), Value::String(name));
            "simulator.button"
        }
        "rotate" => {
            if let Some(o) = tokens.option("--orientation")? {
                params.insert("orientation".into(), Value::String(o));
            }
            "simulator.rotate"
        }
        "open-url" => {
            let url = tokens.option("--url")?.ok_or_else(|| invalid("Missing --url"))?;
            params.insert("url".into(), Value::String(url));
            "simulator.open_url"
        }
        "install" => {
            let path = tokens.option("--path")?.ok_or_else(|| invalid("Missing --path"))?;
            params.insert("path".into(), Value::String(path));
            "simulator.install"
        }
        "launch" => {
            let app = tokens.option("--app")?.ok_or_else(|| invalid("Missing --app"))?;
            params.insert("app".into(), Value::String(app));
            "simulator.launch"
        }
        "terminate" => {
            let app = tokens.option("--app")?.ok_or_else(|| invalid("Missing --app"))?;
            params.insert("app".into(), Value::String(app));
            "simulator.terminate"
        }
        "appearance" => {
            let mode = tokens.option("--mode")?.ok_or_else(|| invalid("Missing --mode (dark|light)"))?;
            params.insert("mode".into(), Value::String(mode));
            "simulator.appearance"
        }
        "logs" => {
            if let Some(lines) = tokens.option("--lines")? {
                params.insert("lines".into(), Value::String(lines));
            }
            "simulator.logs"
        }
        other => return Err(invalid(&format!("Unknown simulator subcommand '{other}'."))),
    };

    tokens.finish()?;
    Ok(Action::Rpc {
        command: command.into(),
        params: Value::Object(params),
        timeout: SIMULATOR_TIMEOUT,
    })
}

pub(crate) fn format(command: &str, result: &Value) -> Option<String> {
    if !command.starts_with("simulator.") {
        return None;
    }
    match command {
        "simulator.list" => {
            let devices = result.get("devices").and_then(Value::as_array)?;
            if devices.is_empty() {
                return Some("No iOS Simulators or Android Emulators found.".into());
            }
            let lines: Vec<String> = devices
                .iter()
                .map(|d| {
                    let plat = d["platform"].as_str().unwrap_or("?");
                    let state = d["state"].as_str().unwrap_or("?");
                    let name = d["name"].as_str().unwrap_or("?");
                    let os = d["osVersion"].as_str().unwrap_or("");
                    let id = d["id"].as_str().unwrap_or("");
                    format!("[{plat}] {name} ({os}) — {state}  ({id})")
                })
                .collect();
            Some(lines.join("\n"))
        }
        "simulator.screenshot" => {
            let path = result["path"].as_str().unwrap_or("");
            let w = result["width"].as_u64().unwrap_or(0);
            let h = result["height"].as_u64().unwrap_or(0);
            Some(format!("Saved simulator screenshot ({w}x{h}) to {path}"))
        }
        "simulator.logs" => Some(result["logs"].as_str().unwrap_or("").to_string()),
        _ => None,
    }
}
