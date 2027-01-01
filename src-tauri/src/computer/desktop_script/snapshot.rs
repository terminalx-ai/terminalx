use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::super::ComputerError;
use serde_json::{json, Value};

const TTL: Duration = Duration::from_secs(120);
const CAPACITY: usize = 32;

/// Cached snapshot metadata and O(1) element index map. Never retains
/// `screenshotPngBase64` or `treeLines` so `remember` avoids cloning ~1.2 MB
/// base64 screenshots and `current()` returns a zero-clone `Arc`.
#[derive(Debug)]
pub struct CachedSnapshot {
    pub app: Value,
    pub window_id: Value,
    pub window_index: Value,
    pub window_bounds: Option<Value>,
    elements: HashMap<u64, Value>,
}

impl CachedSnapshot {
    #[allow(dead_code)]
    pub fn from_borrowed(snapshot: &Value) -> Self {
        let elements = snapshot
            .get("elements")
            .and_then(Value::as_array)
            .map(|items| {
                let mut map = HashMap::with_capacity(items.len());
                for item in items {
                    if let Some(idx) = item.get("index").and_then(Value::as_u64) {
                        map.insert(idx, item.clone());
                    }
                }
                map
            })
            .unwrap_or_default();
        Self {
            app: snapshot.get("app").cloned().unwrap_or(Value::Null),
            window_id: snapshot.get("windowId").cloned().unwrap_or(Value::Null),
            window_index: snapshot.get("windowIndex").cloned().unwrap_or(Value::Null),
            window_bounds: snapshot
                .get("windowBounds")
                .filter(|v| !v.is_null())
                .cloned(),
            elements,
        }
    }

    pub fn from_owned(mut snapshot: Value) -> Self {
        let Some(obj) = snapshot.as_object_mut() else {
            return Self {
                app: Value::Null,
                window_id: Value::Null,
                window_index: Value::Null,
                window_bounds: None,
                elements: HashMap::new(),
            };
        };
        obj.remove("screenshotPngBase64");
        obj.remove("treeLines");
        let app = obj.remove("app").unwrap_or(Value::Null);
        let window_id = obj.remove("windowId").unwrap_or(Value::Null);
        let window_index = obj.remove("windowIndex").unwrap_or(Value::Null);
        let window_bounds = obj.remove("windowBounds").filter(|v| !v.is_null());
        let elements = match obj.remove("elements") {
            Some(Value::Array(items)) => {
                let mut map = HashMap::with_capacity(items.len());
                for item in items {
                    if let Some(idx) = item.get("index").and_then(Value::as_u64) {
                        map.insert(idx, item);
                    }
                }
                map
            }
            _ => HashMap::new(),
        };
        Self {
            app,
            window_id,
            window_index,
            window_bounds,
            elements,
        }
    }

    pub fn window_bounds(&self) -> Option<&Value> {
        self.window_bounds.as_ref()
    }

    pub fn window_id(&self) -> &Value {
        &self.window_id
    }

    pub fn window_index(&self) -> &Value {
        &self.window_index
    }

    pub fn field(&self, name: &str) -> Option<&Value> {
        match name {
            "windowId" => Some(&self.window_id),
            "windowIndex" => Some(&self.window_index),
            "windowBounds" => self.window_bounds.as_ref(),
            "app" => Some(&self.app),
            _ => None,
        }
    }

    pub fn element_by_index(&self, index: u64) -> Option<&Value> {
        self.elements.get(&index)
    }
}

struct Entry {
    snapshot: Arc<CachedSnapshot>,
    keys: HashSet<String>,
    created: Instant,
}

#[derive(Default)]
pub struct SnapshotStore {
    entries: VecDeque<Entry>,
}

fn namespace(params: &Value) -> String {
    if let Some(session) = params["session"].as_str() {
        return format!("session:{session}");
    }
    if let Some(worktree) = params["worktree"].as_str() {
        return format!("worktree:{worktree}");
    }
    "default".into()
}

fn key(params: &Value, app: &str, target: &str, value: &Value) -> String {
    // Structured keys prevent selectors containing delimiters from colliding.
    // Window indexes are per app, never global across unrelated apps.
    json!([namespace(params), app.to_lowercase(), target, value]).to_string()
}

fn aliases_from_app(query: &str, app: &Value) -> HashSet<String> {
    let mut names = HashSet::from([query.to_owned()]);
    for field in ["name", "bundleId", "bundleIdentifier"] {
        if let Some(name) = app[field].as_str().filter(|s| !s.is_empty()) {
            names.insert(name.into());
        }
    }
    if let Some(pid) = app["pid"].as_u64().filter(|pid| *pid > 0) {
        names.insert(format!("pid:{pid}"));
        names.insert(pid.to_string());
    }
    names
}

impl SnapshotStore {
    pub fn clear(&mut self) {
        self.entries.clear();
    }

    fn prune(&mut self, now: Instant) {
        while self
            .entries
            .front()
            .is_some_and(|entry| now.duration_since(entry.created) > TTL)
            || self.entries.len() > CAPACITY
        {
            self.entries.pop_front();
        }
    }

    #[allow(dead_code)]
    pub fn remember(&mut self, query: &str, snapshot: &Value, params: &Value) {
        self.remember_at(query, snapshot, params, Instant::now());
    }

    pub fn remember_owned(&mut self, query: &str, snapshot: Value, params: &Value) {
        self.remember_cached_at(query, CachedSnapshot::from_owned(snapshot), params, Instant::now());
    }

    #[allow(dead_code)]
    fn remember_at(&mut self, query: &str, snapshot: &Value, params: &Value, now: Instant) {
        self.remember_cached_at(query, CachedSnapshot::from_borrowed(snapshot), params, now);
    }

    fn remember_cached_at(
        &mut self,
        query: &str,
        cached: CachedSnapshot,
        params: &Value,
        now: Instant,
    ) {
        let mut keys = HashSet::new();
        for alias in aliases_from_app(query, &cached.app) {
            keys.insert(key(params, &alias, "app", &Value::Null));
            for (target, snapshot_val) in [
                ("windowId", &cached.window_id),
                ("windowIndex", &cached.window_index),
            ] {
                let value = if target == "windowIndex" && params[target].is_number() {
                    &params[target]
                } else {
                    snapshot_val
                };
                if value.is_number() {
                    keys.insert(key(params, &alias, target, value));
                }
            }
        }
        // Retire reused aliases from older entries. They must never reappear
        // when the newest snapshot expires or its window target is evicted.
        for entry in &mut self.entries {
            entry.keys.retain(|key| !keys.contains(key));
        }
        self.entries.retain(|entry| !entry.keys.is_empty());
        self.entries.push_back(Entry {
            snapshot: Arc::new(cached),
            keys,
            created: now,
        });
        self.prune(now);
    }

    pub fn current(&mut self, app: &str, params: &Value) -> Option<Arc<CachedSnapshot>> {
        self.current_at(app, params, Instant::now())
    }

    fn current_at(
        &mut self,
        app: &str,
        params: &Value,
        now: Instant,
    ) -> Option<Arc<CachedSnapshot>> {
        self.prune(now);
        let (target, value) = if params["windowId"].is_number() {
            ("windowId", &params["windowId"])
        } else if params["windowIndex"].is_number() {
            ("windowIndex", &params["windowIndex"])
        } else {
            ("app", &Value::Null)
        };
        let key = key(params, app, target, value);
        self.entries
            .iter()
            .rev()
            .find(|entry| entry.keys.contains(&key))
            .map(|entry| Arc::clone(&entry.snapshot))
    }

    pub fn forget_window_target(
        &mut self,
        query: &str,
        params: &Value,
        current: Option<&CachedSnapshot>,
    ) {
        let names = aliases_from_app(query, current.map_or(&Value::Null, |c| &c.app));
        let mut stale = HashSet::new();
        for app in names {
            for (target, current_val) in [
                ("windowId", current.map_or(&Value::Null, |c| &c.window_id)),
                (
                    "windowIndex",
                    current.map_or(&Value::Null, |c| &c.window_index),
                ),
            ] {
                // Forget both representations of the stale window, including
                // cached implicit targets, so no alias can revive its indexes.
                for value in [&params[target], current_val] {
                    if value.is_number() {
                        stale.insert(key(params, &app, target, value));
                    }
                }
            }
            stale.insert(key(params, &app, "app", &Value::Null));
        }
        for entry in &mut self.entries {
            entry.keys.retain(|key| !stale.contains(key));
        }
        self.entries.retain(|entry| !entry.keys.is_empty());
    }
}

pub fn element(
    snapshot: Option<&CachedSnapshot>,
    index: Option<&Value>,
) -> Result<Option<Value>, ComputerError> {
    let Some(index) = index.filter(|index| !index.is_null()) else {
        return Ok(None);
    };
    index
        .as_u64()
        .and_then(|idx| snapshot.and_then(|s| s.element_by_index(idx)))
        .cloned()
        .map(Some)
        .ok_or_else(|| {
            ComputerError::new(
                "element_not_found",
                format!("element {index} is not in the current cached snapshot; run get-app-state again and use a fresh element index"),
            )
        })
}

pub fn normalize_app(app: &Value) -> Result<Value, ComputerError> {
    if !app.is_object() {
        return Err(ComputerError::accessibility(
            "desktop provider returned no app",
        ));
    }
    Ok(
        json!({"name": app["name"], "bundleId": app.get("bundleId").filter(|v| !v.is_null()).unwrap_or(&app["bundleIdentifier"]), "pid": app["pid"]}),
    )
}

fn sanitize(text: &str) -> String {
    text.replace(['\n', '\r'], " ")
}
fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite() && *n > 0.0)
}

pub fn render(snapshot: &Value, no_screenshot: bool) -> Result<Value, ComputerError> {
    let app = normalize_app(&snapshot["app"])?;
    let app_ref = app["bundleId"]
        .as_str()
        .or_else(|| app["name"].as_str())
        .unwrap_or_default();
    let name = app["name"].as_str().unwrap_or_default();
    let title = snapshot["windowTitle"].as_str().unwrap_or(name);
    let mut lines = vec![
        format!("App={app_ref} (pid {})", app["pid"]),
        format!("Window: \"{}\", App: {}.", sanitize(title), sanitize(name)),
        String::new(),
    ];
    if let Some(tree) = snapshot["treeLines"].as_array() {
        lines.extend(tree.iter().filter_map(Value::as_str).map(str::to_owned));
    }
    if let Some(selected) = snapshot["selectedText"].as_str().filter(|s| !s.is_empty()) {
        lines.extend([
            String::new(),
            format!("Selected text: [{}]", sanitize(selected)),
        ]);
    } else if let Some(focused) = snapshot["focusedSummary"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        lines.extend([
            String::new(),
            format!("The focused UI element is {}.", sanitize(focused)),
        ]);
    }
    let bounds = &snapshot["windowBounds"];
    let elements = snapshot["elements"].as_array();
    let focused_id = &snapshot["focusedElementId"];
    let focused = if focused_id.is_null() {
        Value::Null
    } else {
        elements
            .and_then(|items| items.iter().find(|e| &e["index"] == focused_id))
            .map(|e| e["index"].clone())
            .unwrap_or(Value::Null)
    };
    let window_ref = if snapshot["windowId"].is_number() {
        snapshot["windowId"].to_string()
    } else if snapshot["windowIndex"].is_number() {
        format!("window-index:{}", snapshot["windowIndex"])
    } else {
        "window".into()
    };
    let id = snapshot["snapshotId"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{app_ref}:{}:{window_ref}", app["pid"]));
    let screenshot = if no_screenshot {
        Value::Null
    } else {
        snapshot["screenshotPngBase64"].as_str().filter(|s| !s.is_empty()).map(|data| json!({
            "data": data, "format": "png",
            "width": number(&snapshot["screenshotWidth"]).unwrap_or_else(|| number(&bounds["width"]).unwrap_or(1.0)).round().max(1.0),
            "height": number(&snapshot["screenshotHeight"]).unwrap_or_else(|| number(&bounds["height"]).unwrap_or(1.0)).round().max(1.0),
            "scale": number(&snapshot["screenshotScale"]).unwrap_or(1.0)
        })).unwrap_or(Value::Null)
    };
    let status = if !screenshot.is_null() {
        json!({"state": "captured", "metadata": {"engine": "unknown", "windowId": snapshot["windowId"]}})
    } else if no_screenshot {
        json!({"state": "skipped", "reason": "no_screenshot_flag"})
    } else {
        json!({"state": "failed", "code": "screenshot_failed", "message": snapshot["screenshotError"]["message"].as_str().unwrap_or("desktop provider returned no image; check desktop capture support or pass --no-screenshot to inspect accessibility state only.")})
    };
    Ok(json!({
        "snapshot": {
            "id": id, "app": app, "window": {
                "title": title, "id": snapshot["windowId"], "index": snapshot["windowIndex"],
                "x": bounds["x"].as_f64().map(f64::round), "y": bounds["y"].as_f64().map(f64::round),
                "width": bounds["width"].as_f64().unwrap_or(0.0).round().max(0.0),
                "height": bounds["height"].as_f64().unwrap_or(0.0).round().max(0.0),
                "isMinimized": null, "isOffscreen": null, "screenIndex": null
            },
            "coordinateSpace": snapshot["coordinateSpace"].as_str().unwrap_or("window"),
            "treeText": lines.join("\n"), "elementCount": elements.map_or(0, Vec::len), "focusedElementId": focused,
            "truncation": {"truncated": snapshot["truncation"]["truncated"] == true,
                "maxDepthReached": snapshot["truncation"]["maxDepthReached"] == true,
                "maxDepth": snapshot["truncation"]["maxDepth"], "maxNodes": snapshot["truncation"]["maxNodes"]}
        },
        "screenshot": screenshot, "screenshotStatus": status
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn state(name: &str, pid: u64, window: u64) -> Value {
        json!({"app": {"name": name, "pid": pid}, "windowId": window, "windowIndex": 0,
            "screenshotPngBase64": "large", "elements": [{"index": 7, "runtimeId": [pid, 2]}]})
    }

    #[test]
    fn aliases_are_case_insensitive_and_window_indexes_stay_with_the_app_and_session() {
        let mut store = SnapshotStore::default();
        store.remember(
            "editor",
            &state("Text Editor", 11, 100),
            &json!({"session": "a"}),
        );
        store.remember("other", &state("Other", 22, 200), &json!({"session": "a"}));
        for alias in ["EDITOR", "Text Editor", "pid:11", "11"] {
            let cached = store
                .current(alias, &json!({"session": "a", "windowIndex": 0}))
                .unwrap();
            assert_eq!(cached.app["pid"], 11);
            assert!(cached.field("screenshotPngBase64").is_none());
            assert_eq!(
                element(Some(&cached), Some(&json!(7))).unwrap().unwrap()["runtimeId"],
                json!([11, 2])
            );
        }
        assert!(store.current("editor", &json!({"session": "b"})).is_none());
        assert!(store.current("editor", &json!({})).is_none());
        assert!(store
            .current("editor", &json!({"session": "a", "windowId": 200}))
            .is_none());
    }

    #[test]
    fn ttl_capacity_and_reused_aliases_do_not_revive_old_elements() {
        let mut store = SnapshotStore::default();
        let now = Instant::now();
        store.remember_at("editor", &state("Text Editor", 11, 100), &json!({}), now);
        let later = now + Duration::from_secs(60);
        let mut fresh = state("Text Editor", 11, 100);
        fresh["elements"] = json!([{ "index": 99 }]);
        store.remember_at("editor", &fresh, &json!({}), later);
        let cached = store
            .current_at("editor", &json!({}), now + TTL + Duration::from_secs(1))
            .unwrap();
        assert_eq!(
            element(Some(&cached), Some(&json!(7))).unwrap_err().code,
            "element_not_found"
        );
        assert!(store
            .current_at("editor", &json!({}), later + TTL + Duration::from_secs(1))
            .is_none());
        for i in 1..=33 {
            store.remember_at(
                &format!("app{i}"),
                &state(&format!("App{i}"), i, i),
                &json!({}),
                now,
            );
        }
        assert_eq!(store.entries.len(), CAPACITY);
        assert!(store.current_at("app1", &json!({}), now).is_none());
        assert!(store.current_at("app33", &json!({}), now).is_some());
    }

    #[test]
    fn window_changed_forgets_all_stale_aliases_without_affecting_other_windows() {
        let mut store = SnapshotStore::default();
        let current = state("Editor", 11, 100);
        store.remember("editor", &current, &json!({"windowId": 100}));
        let current_cached = store.current("editor", &json!({"windowId": 100})).unwrap();
        let mut other = current.clone();
        other["windowId"] = json!(200);
        other["windowIndex"] = json!(1);
        store.remember("editor", &other, &json!({"windowId": 200}));
        store.forget_window_target(
            "editor",
            &json!({"windowId": 100}),
            Some(current_cached.as_ref()),
        );
        for alias in ["editor", "pid:11"] {
            assert!(store.current(alias, &json!({"windowId": 100})).is_none());
            assert!(store.current(alias, &json!({"windowIndex": 0})).is_none());
            assert_eq!(
                store.current(alias, &json!({"windowId": 200}))
                    .unwrap()
                    .window_id,
                200
            );
        }
    }

    #[test]
    fn renders_sparse_tree_scaled_screenshot_and_explicit_capture_failures() {
        let mut snapshot = state("Editor", 11, 100);
        snapshot["windowBounds"] = json!({"x": 3, "y": 4, "width": 2000, "height": 1000});
        snapshot["screenshotWidth"] = json!(1000);
        snapshot["screenshotHeight"] = json!(500);
        snapshot["screenshotScale"] = json!(0.5);
        snapshot["treeLines"] = json!(["7 entry Text", "  99 button Save"]);
        snapshot["focusedElementId"] = json!(99);
        let result = render(&snapshot, false).unwrap();
        assert!(result["snapshot"]["treeText"]
            .as_str()
            .unwrap()
            .ends_with("7 entry Text\n  99 button Save"));
        assert_eq!(result["snapshot"]["elementCount"], 1);
        assert!(result["snapshot"]["focusedElementId"].is_null());
        assert_eq!(result["screenshot"]["scale"], 0.5);
        assert_eq!(result["screenshot"]["width"].as_f64(), Some(1000.0));
        assert!(result["snapshot"].get("elements").is_none());
        let skipped = render(&snapshot, true).unwrap();
        assert!(skipped["screenshot"].is_null());
        assert_eq!(skipped["screenshotStatus"]["state"], "skipped");
        snapshot["screenshotPngBase64"] = Value::Null;
        snapshot["screenshotError"] = json!({"message": "Wayland screenshots are unsupported"});
        assert_eq!(
            render(&snapshot, false).unwrap()["screenshotStatus"]["message"],
            "Wayland screenshots are unsupported"
        );
    }

    #[test]
    fn zero_clone_arc_and_o1_hashmap_lookup_drops_screenshot_and_preserves_all_elements() {
        let mut store = SnapshotStore::default();
        let elements: Vec<Value> = (0..1200u64)
            .map(|i| json!({"index": i, "runtimeId": [1, i], "name": format!("Item {i}")}))
            .collect();
        let snapshot = json!({
            "app": {"name": "Browser", "pid": 4242},
            "windowId": 99,
            "windowIndex": 0,
            "windowBounds": {"x": 0, "y": 0, "width": 1280, "height": 800},
            "screenshotPngBase64": "A".repeat(1_200_000),
            "treeLines": (0..1200).map(|i| format!("{i} button Item {i}")).collect::<Vec<_>>(),
            "elements": elements,
        });
        store.remember_owned("browser", snapshot, &json!({}));

        let c1 = store.current("browser", &json!({})).unwrap();
        let c2 = store.current("pid:4242", &json!({})).unwrap();
        assert!(Arc::ptr_eq(&c1, &c2), "current() must share Arc without cloning");
        assert!(c1.field("screenshotPngBase64").is_none());
        assert_eq!(
            element(Some(&c1), Some(&json!(0))).unwrap().unwrap()["name"],
            "Item 0"
        );
        assert_eq!(
            element(Some(&c1), Some(&json!(599))).unwrap().unwrap()["name"],
            "Item 599"
        );
        assert_eq!(
            element(Some(&c1), Some(&json!(1199))).unwrap().unwrap()["name"],
            "Item 1199"
        );
        assert_eq!(
            element(Some(&c1), Some(&json!(1200))).unwrap_err().code,
            "element_not_found"
        );
    }

    #[test]
    #[ignore]
    fn bench_snapshot_remember_and_element_lookup() {
        let elements: Vec<Value> = (0..1200u64)
            .map(|i| {
                json!({
                    "index": i,
                    "runtimeId": [0, i],
                    "automationId": format!("id-{i}"),
                    "name": format!("Item {i}"),
                    "controlType": "button",
                    "localizedControlType": "button",
                    "className": "Chromium",
                    "value": "",
                    "isSelected": false,
                    "nativeWindowHandle": 0,
                    "frame": {"x": 10.0, "y": i as f64, "width": 80.0, "height": 20.0},
                    "actions": ["click"],
                })
            })
            .collect();
        let snapshot = json!({
            "app": {"name": "Browser", "pid": 4242},
            "windowId": 99,
            "windowIndex": 0,
            "windowBounds": {"x": 0, "y": 0, "width": 1280, "height": 800},
            "screenshotPngBase64": "A".repeat(1_200_000),
            "treeLines": (0..1200).map(|i| format!("{i} button Item {i}")).collect::<Vec<_>>(),
            "elements": elements,
        });
        let params = json!({});

        // 1. BEFORE remember: full Value::clone() including 1.2 MB screenshot before remove()
        let remember_iters = 50u32;
        let t0 = Instant::now();
        for _ in 0..remember_iters {
            let mut old_cached = snapshot.clone();
            old_cached.as_object_mut().unwrap().remove("screenshotPngBase64");
            std::hint::black_box(&old_cached);
        }
        let before_remember_us = t0.elapsed().as_micros() as f64 / remember_iters as f64;

        // 2. AFTER remember (borrowed - skips screenshot & treeLines) and remember_owned (moves elements)
        let mut store = SnapshotStore::default();
        let t1 = Instant::now();
        for _ in 0..remember_iters {
            store.remember("browser", &snapshot, &params);
        }
        let after_remember_borrowed_us = t1.elapsed().as_micros() as f64 / remember_iters as f64;

        // Pre-clone inputs outside the timed loop so remember_owned measures only move+index cost
        let owned_inputs: Vec<Value> = (0..remember_iters).map(|_| snapshot.clone()).collect();
        let t1b = Instant::now();
        for owned in owned_inputs {
            store.remember_owned("browser", owned, &params);
        }
        let after_remember_owned_us = t1b.elapsed().as_micros() as f64 / remember_iters as f64;

        // 3. BEFORE current() + element(1199): clone cached Value (1200 elements + treeLines) + O(N) linear scan
        let mut legacy_cached = snapshot.clone();
        legacy_cached.as_object_mut().unwrap().remove("screenshotPngBase64");
        let lookup_iters = 500u32;
        let target = json!(1199);
        let t2 = Instant::now();
        for _ in 0..lookup_iters {
            let cloned = legacy_cached.clone();
            let found = cloned["elements"]
                .as_array()
                .and_then(|arr| arr.iter().find(|e| &e["index"] == &target))
                .cloned();
            assert!(found.is_some());
            std::hint::black_box(found);
        }
        let before_lookup_us = t2.elapsed().as_micros() as f64 / lookup_iters as f64;

        // 4. AFTER current() + element(1199): O(1) Arc clone + O(1) HashMap lookup
        let t3 = Instant::now();
        for _ in 0..lookup_iters {
            let cur = store.current("browser", &params);
            let found = element(cur.as_deref(), Some(&target)).unwrap();
            assert!(found.is_some());
            std::hint::black_box(found);
        }
        let after_lookup_us = t3.elapsed().as_micros() as f64 / lookup_iters as f64;

        println!(
            "BENCH_SNAPSHOT remember_before_us={:.1} remember_borrowed_after_us={:.1} remember_owned_after_us={:.1} remember_owned_speedup={:.1}x lookup_before_us={:.1} lookup_after_us={:.2} lookup_speedup={:.1}x",
            before_remember_us,
            after_remember_borrowed_us,
            after_remember_owned_us,
            before_remember_us / after_remember_owned_us.max(0.1),
            before_lookup_us,
            after_lookup_us,
            before_lookup_us / after_lookup_us.max(0.01),
        );
    }
}
