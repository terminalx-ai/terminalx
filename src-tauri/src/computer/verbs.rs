//! Deterministic zero-LLM local verb dispatcher for common fast-path desktop
//! commands (`focus_app`, `scroll_window`, `show_labels`, `pause`, `stop`).

use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::policy::ComputerExecutionMode;
use super::{ComputerError, ComputerService};

/// Scroll direction accepted by [`LocalVerb::ScrollWindow`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

impl ScrollDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Up => "up",
            Self::Down => "down",
            Self::Left => "left",
            Self::Right => "right",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "up" => Some(Self::Up),
            "down" => Some(Self::Down),
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            _ => None,
        }
    }
}

/// Supported zero-LLM local verbs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "verb", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum LocalVerb {
    FocusApp {
        app: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_index: Option<i64>,
    },
    ScrollWindow {
        app: String,
        direction: ScrollDirection,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pages: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        element_index: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        x: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        y: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_index: Option<i64>,
    },
    ShowLabels {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        app: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window_index: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
    },
    Pause {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Stop {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

impl LocalVerb {
    pub fn name(&self) -> &'static str {
        match self {
            Self::FocusApp { .. } => "focus_app",
            Self::ScrollWindow { .. } => "scroll_window",
            Self::ShowLabels { .. } => "show_labels",
            Self::Pause { .. } => "pause",
            Self::Stop { .. } => "stop",
        }
    }

    /// Construct a [`LocalVerb`] from structured control/RPC parameters.
    pub fn from_params(verb_name: &str, params: &Value) -> Result<Self, ComputerError> {
        let norm = verb_name.trim().to_ascii_lowercase().replace('-', "_");
        let opt_str = |snake: &str, camel: &str| {
            params
                .get(snake)
                .or_else(|| params.get(camel))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let opt_i64 = |snake: &str, camel: &str| {
            params
                .get(snake)
                .or_else(|| params.get(camel))
                .and_then(Value::as_i64)
        };
        match norm.as_str() {
            "focus_app" | "focusapp" => {
                let app = opt_str("app", "app")
                    .ok_or_else(|| ComputerError::invalid("focus_app requires a non-empty 'app'"))?;
                Ok(Self::FocusApp {
                    app,
                    window_id: opt_str("window_id", "windowId"),
                    window_index: opt_i64("window_index", "windowIndex"),
                })
            }
            "scroll_window" | "scrollwindow" => {
                let app = opt_str("app", "app").ok_or_else(|| {
                    ComputerError::invalid("scroll_window requires a non-empty 'app'")
                })?;
                let dir_raw = opt_str("direction", "direction").ok_or_else(|| {
                    ComputerError::invalid("scroll_window requires 'direction' (up|down|left|right)")
                })?;
                let direction = ScrollDirection::parse(&dir_raw).ok_or_else(|| {
                    ComputerError::invalid("scroll_window direction must be up, down, left, or right")
                })?;
                Ok(Self::ScrollWindow {
                    app,
                    direction,
                    pages: params.get("pages").and_then(Value::as_f64),
                    element_index: opt_i64("element_index", "elementIndex"),
                    x: params.get("x").and_then(Value::as_f64),
                    y: params.get("y").and_then(Value::as_f64),
                    window_id: opt_str("window_id", "windowId"),
                    window_index: opt_i64("window_index", "windowIndex"),
                })
            }
            "show_labels" | "showlabels" => Ok(Self::ShowLabels {
                app: opt_str("app", "app"),
                window_id: opt_str("window_id", "windowId"),
                window_index: opt_i64("window_index", "windowIndex"),
                ttl_ms: params
                    .get("ttl_ms")
                    .or_else(|| params.get("ttlMs"))
                    .and_then(Value::as_u64),
            }),
            "pause" => Ok(Self::Pause {
                reason: opt_str("reason", "reason"),
            }),
            "stop" | "abort" => Ok(Self::Stop {
                reason: opt_str("reason", "reason"),
            }),
            other => Err(ComputerError::invalid(format!(
                "unknown local verb '{other}'; expected focus_app, scroll_window, show_labels, pause, or stop"
            ))),
        }
    }
}

/// Deterministic natural-command matcher for zero-LLM fast-path utterances
/// (e.g. `"stop"`, `"pause"`, `"show labels"`, `"focus Safari"`, `"scroll down in Chrome"`).
pub fn parse_local_verb(utterance: &str) -> Option<LocalVerb> {
    let trimmed = utterance.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(lower.as_str(), "stop" | "halt" | "abort" | "cancel" | "stop now") {
        return Some(LocalVerb::Stop {
            reason: Some(format!("Local command: '{trimmed}'")),
        });
    }
    if matches!(lower.as_str(), "pause" | "hold on" | "wait" | "pause now") {
        return Some(LocalVerb::Pause {
            reason: Some(format!("Local command: '{trimmed}'")),
        });
    }
    if matches!(lower.as_str(), "show labels" | "show numbers" | "labels") {
        return Some(LocalVerb::ShowLabels {
            app: None,
            window_id: None,
            window_index: None,
            ttl_ms: Some(5_000),
        });
    }
    if let Some(rest) = strip_prefix_ci(trimmed, "show labels in ")
        .or_else(|| strip_prefix_ci(trimmed, "show labels on "))
    {
        let app = rest.trim();
        if !app.is_empty() {
            return Some(LocalVerb::ShowLabels {
                app: Some(app.to_string()),
                window_id: None,
                window_index: None,
                ttl_ms: Some(5_000),
            });
        }
    }
    if let Some(rest) = strip_prefix_ci(trimmed, "focus ")
        .or_else(|| strip_prefix_ci(trimmed, "switch to "))
    {
        let app = rest.trim();
        if !app.is_empty() {
            return Some(LocalVerb::FocusApp {
                app: app.to_string(),
                window_id: None,
                window_index: None,
            });
        }
    }
    if let Some(rest) = strip_prefix_ci(trimmed, "scroll ") {
        let mut parts = rest.split_whitespace();
        let dir = ScrollDirection::parse(parts.next()?)?;
        let remainder: Vec<&str> = parts.collect();
        // Expect `"scroll <dir> in <App>"` so target app is unambiguous.
        if let Some(in_idx) = remainder.iter().position(|w| w.eq_ignore_ascii_case("in")) {
            let app = remainder[in_idx + 1..].join(" ");
            let pages = remainder[..in_idx]
                .first()
                .and_then(|tok| tok.parse::<f64>().ok())
                .filter(|n| n.is_finite() && *n > 0.0);
            if !app.trim().is_empty() {
                return Some(LocalVerb::ScrollWindow {
                    app: app.trim().to_string(),
                    direction: dir,
                    pages,
                    element_index: Some(0),
                    x: None,
                    y: None,
                    window_id: None,
                    window_index: None,
                });
            }
        }
    }
    None
}

fn strip_prefix_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    if text.len() < prefix.len() {
        return None;
    }
    let head = text.get(..prefix.len())?;
    if head.eq_ignore_ascii_case(prefix) {
        Some(&text[prefix.len()..])
    } else {
        None
    }
}

/// Structured output returned by every local verb invocation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalVerbResult {
    pub verb: String,
    pub executed: bool,
    pub latency_ms: u64,
    pub status: String,
    pub detail: Value,
}

/// Execute a deterministic zero-LLM local verb against [`ComputerService`].
pub fn dispatch_verb(
    service: &ComputerService,
    verb: LocalVerb,
    request_id: &str,
) -> Result<LocalVerbResult, ComputerError> {
    let started = Instant::now();
    let verb_name = verb.name().to_string();

    match verb {
        LocalVerb::Stop { reason } => {
            let msg = reason.unwrap_or_else(|| "Stopped via local verb".into());
            service.abort(msg);
            let status = service.killswitch().status();
            Ok(LocalVerbResult {
                verb: verb_name,
                executed: true,
                latency_ms: started.elapsed().as_millis() as u64,
                status: "aborted".into(),
                detail: serde_json::to_value(status).unwrap_or_else(|_| json!({ "aborted": true })),
            })
        }
        LocalVerb::Pause { reason } => {
            let msg = reason.unwrap_or_else(|| "Paused via local verb".into());
            service.pause(msg);
            let status = service.killswitch().status();
            Ok(LocalVerbResult {
                verb: verb_name,
                executed: true,
                latency_ms: started.elapsed().as_millis() as u64,
                status: "paused".into(),
                detail: serde_json::to_value(status).unwrap_or_else(|_| json!({ "paused": true })),
            })
        }
        LocalVerb::ShowLabels {
            app,
            window_id,
            window_index,
            ttl_ms,
        } => {
            let ttl = ttl_ms.unwrap_or(5_000);
            if let Some(app_name) = app {
                let mut params = serde_json::Map::new();
                params.insert("app".into(), json!(app_name));
                params.insert("noScreenshot".into(), json!(true));
                if let Some(wid) = window_id {
                    params.insert("windowId".into(), json!(wid));
                }
                if let Some(widx) = window_index {
                    params.insert("windowIndex".into(), json!(widx));
                }
                let snapshot = service.call("getAppState", Value::Object(params), request_id)?;
                let labels = extract_som_labels(&snapshot, ttl);
                let _ = service.call(
                    "annotate",
                    json!({
                        "annotations": labels,
                        "ttlMs": ttl,
                        "clear": true
                    }),
                    request_id,
                );
                Ok(LocalVerbResult {
                    verb: verb_name,
                    executed: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status: "labels_displayed".into(),
                    detail: json!({
                        "showLabels": true,
                        "ttlMs": ttl,
                        "count": labels.len(),
                        "labels": labels,
                    }),
                })
            } else {
                Ok(LocalVerbResult {
                    verb: verb_name,
                    executed: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status: "labels_requested".into(),
                    detail: json!({
                        "showLabels": true,
                        "ttlMs": ttl,
                        "count": 0,
                        "labels": [],
                    }),
                })
            }
        }
        LocalVerb::FocusApp {
            app,
            window_id,
            window_index,
        } => {
            if service.killswitch().is_aborted() {
                return Err(ComputerError::new(
                    "killswitch_aborted",
                    "Computer use is aborted; reset the killswitch before focusing apps.",
                ));
            }
            if service.killswitch().is_paused() {
                return Err(ComputerError::new(
                    "killswitch_paused",
                    "Computer use is paused; resume before focusing apps.",
                ));
            }
            let mode = service.execution_mode();
            if mode == ComputerExecutionMode::DryRun {
                return Ok(LocalVerbResult {
                    verb: verb_name,
                    executed: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    status: "dry_run_preview".into(),
                    detail: json!({
                        "dryRun": true,
                        "app": app,
                        "windowId": window_id,
                        "windowIndex": window_index,
                    }),
                });
            }
            if mode == ComputerExecutionMode::Background {
                return Err(ComputerError::new(
                    "background_mode_violation",
                    "focus_app steals foreground focus and is disallowed in Background mode.",
                ));
            }
            let mut params = serde_json::Map::new();
            params.insert("app".into(), json!(app));
            params.insert("restoreWindow".into(), json!(true));
            params.insert("noScreenshot".into(), json!(true));
            if let Some(wid) = window_id {
                params.insert("windowId".into(), json!(wid));
            }
            if let Some(widx) = window_index {
                params.insert("windowIndex".into(), json!(widx));
            }
            let state = service.call("getAppState", Value::Object(params), request_id)?;
            Ok(LocalVerbResult {
                verb: verb_name,
                executed: true,
                latency_ms: started.elapsed().as_millis() as u64,
                status: "focused".into(),
                detail: state,
            })
        }
        LocalVerb::ScrollWindow {
            app,
            direction,
            pages,
            element_index,
            x,
            y,
            window_id,
            window_index,
        } => {
            let mut params = serde_json::Map::new();
            params.insert("app".into(), json!(app));
            params.insert("direction".into(), json!(direction.as_str()));
            if let Some(p) = pages {
                params.insert("pages".into(), json!(p));
            }
            if let Some(idx) = element_index {
                params.insert("elementIndex".into(), json!(idx));
            } else if let (Some(cx), Some(cy)) = (x, y) {
                params.insert("x".into(), json!(cx));
                params.insert("y".into(), json!(cy));
            } else {
                // Default to root element index 0 for deterministic AX scroll.
                params.insert("elementIndex".into(), json!(0));
            }
            if let Some(wid) = window_id {
                params.insert("windowId".into(), json!(wid));
            }
            if let Some(widx) = window_index {
                params.insert("windowIndex".into(), json!(widx));
            }
            let result = service.call("scroll", Value::Object(params), request_id)?;
            let is_dry_run = result.get("dryRun").and_then(Value::as_bool).unwrap_or(false);
            Ok(LocalVerbResult {
                verb: verb_name,
                executed: !is_dry_run,
                latency_ms: started.elapsed().as_millis() as u64,
                status: if is_dry_run {
                    "dry_run_preview".into()
                } else {
                    "scrolled".into()
                },
                detail: result,
            })
        }
    }
}

/// Extract numbered Set-of-Mark badge overlays from an app snapshot's element list.
fn extract_som_labels(snapshot: &Value, ttl_ms: u64) -> Vec<Value> {
    let elements = snapshot
        .get("elements")
        .or_else(|| snapshot.get("snapshot").and_then(|s| s.get("elements")))
        .and_then(Value::as_array);
    let Some(elements) = elements else {
        return Vec::new();
    };
    elements
        .iter()
        .filter_map(|el| {
            let index = el.get("index").and_then(Value::as_i64)?;
            let frame = el.get("frame").or_else(|| el.get("bounds"))?;
            let x = frame.get("x").and_then(Value::as_f64)?;
            let y = frame.get("y").and_then(Value::as_f64)?;
            let width = frame.get("width").and_then(Value::as_f64).unwrap_or(0.0);
            let height = frame.get("height").and_then(Value::as_f64).unwrap_or(0.0);
            let label = el
                .get("title")
                .or_else(|| el.get("label"))
                .or_else(|| el.get("role"))
                .and_then(Value::as_str)
                .unwrap_or("");
            Some(json!({
                "kind": "badge",
                "number": index,
                "label": label,
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "ttlMs": ttl_ms,
            }))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::computer::{ActionMethod, ComputerProvider};

    struct MockProvider {
        calls: std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>>,
    }

    impl ComputerProvider for MockProvider {
        fn capabilities(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "supports": { "safety": {} } }))
        }
        fn list_apps(&mut self) -> Result<Value, ComputerError> {
            Ok(json!({ "apps": [] }))
        }
        fn list_windows(&mut self, _params: Value) -> Result<Value, ComputerError> {
            Ok(json!({ "windows": [] }))
        }
        fn snapshot(&mut self, params: Value) -> Result<Value, ComputerError> {
            self.calls.lock().unwrap().push(("getAppState".into(), params));
            Ok(json!({
                "app": { "name": "Safari" },
                "elements": [
                    { "index": 1, "role": "AXButton", "title": "Back", "frame": { "x": 12.0, "y": 40.0, "width": 28.0, "height": 28.0 } },
                    { "index": 2, "role": "AXTextField", "title": "Address", "frame": { "x": 80.0, "y": 40.0, "width": 400.0, "height": 28.0 } }
                ]
            }))
        }
        fn action(&mut self, method: ActionMethod, params: Value) -> Result<Value, ComputerError> {
            self.calls.lock().unwrap().push((method.wire().into(), params));
            Ok(json!({
                "action": { "path": "accessibility", "verification": { "state": "verified" } }
            }))
        }
        fn shutdown(&mut self) {}
    }

    #[test]
    fn parses_deterministic_local_verbs_from_text_and_params() {
        assert!(matches!(parse_local_verb("stop"), Some(LocalVerb::Stop { .. })));
        assert!(matches!(parse_local_verb("PAUSE"), Some(LocalVerb::Pause { .. })));
        assert!(matches!(parse_local_verb("show labels"), Some(LocalVerb::ShowLabels { app: None, .. })));
        assert_eq!(
            parse_local_verb("focus Safari"),
            Some(LocalVerb::FocusApp {
                app: "Safari".into(),
                window_id: None,
                window_index: None,
            })
        );
        assert_eq!(
            parse_local_verb("scroll down 2 in Chrome"),
            Some(LocalVerb::ScrollWindow {
                app: "Chrome".into(),
                direction: ScrollDirection::Down,
                pages: Some(2.0),
                element_index: Some(0),
                x: None,
                y: None,
                window_id: None,
                window_index: None,
            })
        );
        assert_eq!(parse_local_verb("write a poem about rust"), None);

        let parsed = LocalVerb::from_params(
            "scroll_window",
            &json!({ "app": "Safari", "direction": "up", "pages": 1.5, "elementIndex": 3 }),
        )
        .unwrap();
        assert_eq!(parsed.name(), "scroll_window");
    }

    #[test]
    fn dispatches_all_five_local_verbs_deterministically() {
        let dir = tempfile::tempdir().unwrap();
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let provider = Box::new(MockProvider { calls: calls.clone() });
        let service = ComputerService::with_test_provider(provider, dir.path().to_path_buf());

        // 1. focus_app
        let focus = dispatch_verb(
            &service,
            LocalVerb::FocusApp {
                app: "Safari".into(),
                window_id: None,
                window_index: None,
            },
            "req-1",
        )
        .unwrap();
        assert_eq!(focus.verb, "focus_app");
        assert!(focus.executed);
        assert_eq!(focus.status, "focused");

        // 2. scroll_window
        let scroll = dispatch_verb(
            &service,
            LocalVerb::ScrollWindow {
                app: "Safari".into(),
                direction: ScrollDirection::Down,
                pages: Some(1.0),
                element_index: Some(1),
                x: None,
                y: None,
                window_id: None,
                window_index: None,
            },
            "req-2",
        )
        .unwrap();
        assert_eq!(scroll.verb, "scroll_window");
        assert!(scroll.executed);
        assert_eq!(scroll.status, "scrolled");

        // 3. show_labels extracts SoM badges
        let labels = dispatch_verb(
            &service,
            LocalVerb::ShowLabels {
                app: Some("Safari".into()),
                window_id: None,
                window_index: None,
                ttl_ms: Some(3000),
            },
            "req-3",
        )
        .unwrap();
        assert_eq!(labels.verb, "show_labels");
        assert_eq!(labels.status, "labels_displayed");
        assert_eq!(labels.detail["count"], 2);
        assert_eq!(service.latest_annotations().len(), 2);

        // 4. pause
        let paused = dispatch_verb(&service, LocalVerb::Pause { reason: None }, "req-4").unwrap();
        assert_eq!(paused.status, "paused");
        assert!(service.killswitch().is_paused());

        // 5. stop
        let stopped = dispatch_verb(&service, LocalVerb::Stop { reason: Some("done".into()) }, "req-5").unwrap();
        assert_eq!(stopped.status, "aborted");
        assert!(service.killswitch().is_aborted());
    }
}
