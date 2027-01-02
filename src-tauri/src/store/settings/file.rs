//! The user layer only. Layering (managed, repository and user) is resolved by
//! `store::configuration`; do not invent a second resolver here.
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};

use super::{schema, Settings};

static FILES: LazyLock<Mutex<HashMap<PathBuf, FileState>>> = LazyLock::new(Default::default);

struct FileState {
    good: Arc<Settings>,
    // Preserve fields this version does not understand when a control saves.
    source: Option<Value>,
    error: Option<String>,
    problem: Option<Problem>,
    // None = never loaded; Some(None) = NotFound; Some(Some(stamp)) = loaded from this file stamp.
    stamp: Option<Option<crate::store::FileStamp>>,
}

impl Default for FileState {
    fn default() -> Self {
        Self {
            good: Arc::new(Settings::default()),
            source: None,
            error: None,
            problem: None,
            stamp: None,
        }
    }
}

#[cfg(test)]
thread_local! {
    static TEST_REFRESH_READS: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// What a problem in a settings file does to the values it holds
/// (`SettingsFileEffect` in src/types/settingsSources.ts).
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Effect {
    /// User file: the last good value of each invalid entry stays in effect.
    LastGood,
    /// A key this build does not know, or a repository file may not set, is ignored.
    IgnoredKey,
    /// A malformed shared repository file: none of its values apply.
    FileIgnored,
    /// A malformed local repository file or managed policy: launches that resolve it are refused.
    Blocked,
}

/// One error in one settings file: its dotted key, 1-based line and the
/// parser's or validator's own words. Never a value: the user file holds the
/// Linear credential, and repository files hold environment values.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub key: Option<String>,
    pub line: Option<usize>,
    pub message: String,
    pub effect: Effect,
}

/// A file error, kept structured until it is shown. Its text is the legacy
/// "<key>, line <n>: <why>" that `Status::error` still carries.
#[derive(Debug)]
struct Invalid { key: Option<String>, line: Option<usize>, why: String, text: String }
impl std::fmt::Display for Invalid {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result { formatter.write_str(&self.text) }
}
impl std::error::Error for Invalid {}

/// serde_json's own words for a syntax error, without its "at line L column C".
pub(crate) fn parser_words(error: &serde_json::Error) -> String {
    let text = error.to_string();
    let suffix = format!(" at line {} column {}", error.line(), error.column());
    text.strip_suffix(&suffix).unwrap_or(&text).to_owned()
}

fn invalid_json(error: &serde_json::Error) -> anyhow::Error {
    anyhow::Error::new(Invalid { key: None, line: Some(error.line()), why: parser_words(error), text: format!("settings, line {}: invalid JSON", error.line()) })
}

/// Safe to send to windows. Never serialize Settings itself into an event:
/// it also contains the Linear credential.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    path: String,
    pub(crate) display_path: String,
    pub(crate) exists: bool,
    error: Option<String>,
    pub(crate) problem: Option<Problem>,
    /// Dotted keys the file sets itself, never their values.
    pub(crate) set_keys: Vec<String>,
    preferences: BTreeMap<String, Value>,
}

impl Status {
    /// The user file's absolute path.
    pub(crate) fn path(&self) -> &str { &self.path }
}

/// `path` with the home directory written as "~".
pub fn display_path(path: &Path) -> String {
    match dirs::home_dir().and_then(|home| path.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) if rest.as_os_str().is_empty() => "~".into(),
        Some(rest) => format!("~/{}", rest.to_string_lossy()),
        None => path.to_string_lossy().into(),
    }
}

static PREFERENCE_DEFAULTS: LazyLock<Value> = LazyLock::new(||
    serde_json::from_str(include_str!("../../../../src/lib/userPreferenceDefaults.json")).expect("bundled preference defaults")
);

/// Every key of the user file and its JSON type, from the defaults. With
/// `schema::CONSTRAINTS` it is all `validate` and the published schema know.
pub(super) static TEMPLATE: LazyLock<Value> = LazyLock::new(|| {
    let mut value = serde_json::to_value(Settings::default()).expect("settings defaults");
    for key in ["linearApiKey", "linearViewer", "machineName"] {
        value[key] = Value::Null;
    }
    // Optional keys the defaults leave unset (PRO-487). They must be in the
    // template: a key that is not is kept from the file as one this build
    // does not know, so a changed choice would never reach the disk.
    for key in ["listen", "allowPublic"] {
        value["machines"][key] = Value::Null;
    }
    value["pairing"]["remoteControl"] = Value::Null;
    value["orchestrator"]["swarmCoordinatorAgent"] = Value::Null;
    value["orchestrator"]["swarmCoordinatorModel"] = Value::Null;
    value["orchestrator"]["swarmCoordinatorEffort"] = Value::Null;
    value["orchestrator"]["swarmWorkerAgent"] = Value::Null;
    value["orchestrator"]["swarmWorkerModel"] = Value::Null;
    value["orchestrator"]["swarmWorkerEffort"] = Value::Null;
    value["orchestrator"]["swarmDefaultWorkers"] = Value::Null;
    value["orchestrator"]["swarmDefaultTarget"] = Value::Null;
    value["mcpGateway"]["defaultProfile"] = Value::Null;
    value["externalMcp"]["publicUrl"] = Value::Null;
    value["securityProfiles"]["enforcementOverride"] = Value::Null;
    value["dualModelLoadouts"]["activeProfileId"] = Value::Null;
    value["preferences"] = PREFERENCE_DEFAULTS.clone();
    value
});

// These object keys are user-defined, rather than settings field names.
pub(super) static DYNAMIC_MAPS: LazyLock<BTreeMap<&str, Value>> = LazyLock::new(|| BTreeMap::from([
    ("agents.executables", Value::String(String::new())),
    ("mergedCleanup.projects", Value::Bool(false)),
    ("orchestrator.projects", serde_json::json!({"requireApproval": false, "pieceLimit": 0, "workerMode": "", "reviewDiffLines": 0, "triesPerPiece": 0, "effortCeiling": "", "budgetDollars": 0.5, "budgetPoints": 0.5, "windowCeiling": 0.5, "swarmEnabledByDefault": false, "swarmDefaultWorkers": 0, "swarmCoordinatorAgent": "", "swarmCoordinatorModel": "", "swarmCoordinatorEffort": "", "swarmWorkerAgent": "", "swarmWorkerModel": "", "swarmWorkerEffort": "", "swarmWorkspaceMode": "", "swarmMaxMembers": 0, "swarmDefaultTarget": ""})),
    ("mcpGateway.projectProfiles", serde_json::json!({"enabled": false, "profile": "", "endpointUrl": ""})),
    ("mcpGateway.accountProfiles", serde_json::json!({"enabled": false, "profile": "", "endpointUrl": ""})),
    ("securityProfiles.projectProfiles", Value::String(String::new())),
    ("preferences.shortcuts", serde_json::json!([""])),
]));

/// Retain duplicate members so an ambiguous field cannot silently become a
/// new permission choice while valid fields elsewhere in the file are loaded.
struct Members<'a>(BTreeMap<String, Vec<&'a RawValue>>);
impl<'de> Deserialize<'de> for Members<'de> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Members<'de>;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result { formatter.write_str("an object") }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
                let mut members = BTreeMap::<String, Vec<&RawValue>>::new();
                while let Some((key, value)) = map.next_entry()? { members.entry(key).or_default().push(value); }
                Ok(Members(members))
            }
        }
        deserializer.deserialize_map(Visitor)
    }
}

fn line_of(source: &str, raw: &RawValue) -> usize {
    source[..raw.get().as_ptr() as usize - source.as_ptr() as usize].bytes().filter(|byte| *byte == b'\n').count() + 1
}

/// The 1-based line of each top-level member's value, first occurrence of
/// each name, in file order; None when the source is not a JSON object.
pub(crate) fn member_lines(source: &str) -> Option<Vec<(String, usize)>> {
    let Members(members) = serde_json::from_str(source).ok()?;
    let mut lines: Vec<(String, usize)> = members.into_iter().map(|(name, raws)| (name, line_of(source, raws[0]))).collect();
    lines.sort_by_key(|(_, line)| *line);
    Some(lines)
}

fn invalid(source: &str, raw: &RawValue, key: &str, why: &str, file_lines: bool) -> anyhow::Error {
    let name = if key.is_empty() { "settings" } else { key };
    let line = file_lines.then(|| line_of(source, raw));
    let text = match line {
        Some(line) => format!("{name}, line {line}: {why}"),
        None => format!("Cannot save settings: {name}: {why}"),
    };
    anyhow::Error::new(Invalid { key: (!key.is_empty()).then(|| key.to_owned()), line, why: why.to_owned(), text })
}

/// RawValue borrows the original input, so diagnostics use the actual value's
/// line even for repeated keys in different objects or escaped JSON key names.
/// `key` is the dotted key as the file spells it; `pattern` is its schema path,
/// with `*` for an entry of a user-defined map, as `schema::CONSTRAINTS` names it.
fn validate(source: &str, raw: &RawValue, expected: &Value, key: &str, pattern: &str, file_lines: bool) -> Result<()> {
    let value: Value = serde_json::from_str(raw.get())?;
    let error = |why: &str| invalid(source, raw, key, why, file_lines);
    if let Some(constraint) = schema::constraint(pattern) {
        return if constraint.rule.accepts(&value) { Ok(()) } else { Err(error(constraint.why)) };
    }
    match expected {
        Value::Object(properties) => {
            let Members(members): Members = serde_json::from_str(raw.get()).map_err(|_| error("expected an object"))?;
            for (name, members) in members {
                let path = if key.is_empty() { name.clone() } else { format!("{key}.{name}") };
                let Some(kind) = DYNAMIC_MAPS.get(pattern).or_else(|| properties.get(&name)) else {
                    // Future fields and editor metadata (including $schema)
                    // are inert to this build, and survive subsequent writes.
                    continue;
                };
                if members.len() > 1 { return Err(invalid(source, members[1], &path, "duplicate setting", file_lines)); }
                validate(source, members[0], kind, &path, &schema::child(pattern, &name), file_lines)?;
            }
        }
        Value::Array(_) => {
            if !value.as_array().is_some_and(|items| items.iter().all(Value::is_string)) {
                return Err(error("expected a list of strings"));
            }
        }
        Value::Bool(_) if !value.is_boolean() => return Err(error("expected true or false")),
        Value::String(_) if !value.is_string() => return Err(error("expected a string")),
        Value::Number(_) if !value.as_u64().is_some_and(|n| n <= u64::from(u32::MAX)) => return Err(error("expected a non-negative integer")),
        Value::Null if !value.is_null() && !value.is_string() => return Err(error("expected a string or null")),
        _ => {}
    }
    Ok(())
}

/// Single-pass JSON deserializer that builds a `Value` while detecting whether
/// any object contains duplicate keys.
struct CheckedValue {
    value: Value,
    has_duplicate_keys: bool,
}

impl<'de> Deserialize<'de> for CheckedValue {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = CheckedValue;
            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("any valid JSON value")
            }
            fn visit_bool<E>(self, v: bool) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::Bool(v), has_duplicate_keys: false })
            }
            fn visit_i64<E>(self, v: i64) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::from(v), has_duplicate_keys: false })
            }
            fn visit_u64<E>(self, v: u64) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::from(v), has_duplicate_keys: false })
            }
            fn visit_f64<E>(self, v: f64) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::from(v), has_duplicate_keys: false })
            }
            fn visit_str<E: serde::de::Error>(self, v: &str) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::String(v.to_owned()), has_duplicate_keys: false })
            }
            fn visit_string<E>(self, v: String) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::String(v), has_duplicate_keys: false })
            }
            fn visit_none<E>(self) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::Null, has_duplicate_keys: false })
            }
            fn visit_unit<E>(self) -> std::result::Result<Self::Value, E> {
                Ok(CheckedValue { value: Value::Null, has_duplicate_keys: false })
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> std::result::Result<Self::Value, A::Error> {
                let mut items = Vec::with_capacity(seq.size_hint().unwrap_or(0));
                let mut has_duplicate_keys = false;
                while let Some(item) = seq.next_element::<CheckedValue>()? {
                    has_duplicate_keys |= item.has_duplicate_keys;
                    items.push(item.value);
                }
                Ok(CheckedValue { value: Value::Array(items), has_duplicate_keys })
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> std::result::Result<Self::Value, A::Error> {
                let mut obj = serde_json::Map::new();
                let mut has_duplicate_keys = false;
                while let Some((key, item)) = map.next_entry::<String, CheckedValue>()? {
                    has_duplicate_keys |= item.has_duplicate_keys;
                    if obj.insert(key, item.value).is_some() {
                        has_duplicate_keys = true;
                    }
                }
                Ok(CheckedValue { value: Value::Object(obj), has_duplicate_keys })
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

/// Fast in-memory schema check against `TEMPLATE` with zero re-parsing.
fn validate_value(value: &Value, expected: &Value, pattern: &str) -> bool {
    if let Some(constraint) = schema::constraint(pattern) {
        return constraint.rule.accepts(value);
    }
    match expected {
        Value::Object(properties) => value.as_object().is_some_and(|obj| {
            obj.iter().all(|(name, child)| {
                let Some(kind) = DYNAMIC_MAPS.get(pattern).or_else(|| properties.get(name)) else {
                    return true;
                };
                validate_value(child, kind, &schema::child(pattern, name))
            })
        }),
        Value::Array(_) => value.as_array().is_some_and(|items| items.iter().all(Value::is_string)),
        Value::Bool(_) => value.is_boolean(),
        Value::String(_) => value.is_string(),
        Value::Number(_) => value.as_u64().is_some_and(|n| n <= u64::from(u32::MAX)),
        Value::Null => value.is_null() || value.is_string(),
    }
}

#[cfg(test)]
fn parse(source: &str) -> Result<Settings> { parse_with_source(source, true).1 }

/// Whether a whole settings document is valid, with the error a file would show.
#[cfg(test)]
pub(super) fn check(document: &Value) -> Result<()> { parse(&serde_json::to_string(document)?).map(drop) }

fn parse_with_source(source: &str, file_lines: bool) -> (Option<Value>, Result<Settings>) {
    let checked: CheckedValue = match serde_json::from_str(source) {
        Ok(checked) => checked,
        Err(error) => return (None, Err(invalid_json(&error))),
    };
    let source_obj = checked.value.is_object().then(|| checked.value.clone());
    if !checked.has_duplicate_keys && validate_value(&checked.value, &TEMPLATE, "") {
        if let Ok(mut settings) = serde_json::from_value::<Settings>(checked.value) {
            settings.preferences.retain(|key, _| PREFERENCE_DEFAULTS.get(key).is_some());
            return (source_obj, Ok(settings));
        }
    }
    (source_obj, parse_input_slow(source, file_lines))
}

fn parse_input_slow(source: &str, file_lines: bool) -> Result<Settings> {
    let raw: &RawValue = serde_json::from_str(source).map_err(|error| invalid_json(&error))?;
    validate(source, raw, &TEMPLATE, "", "", file_lines)?;
    let mut settings: Settings = serde_json::from_str(source).map_err(|error| {
        let message = error.to_string();
        let key = message.strip_prefix("duplicate field `").and_then(|tail| tail.split_once('`')).map(|(key, _)| key);
        let name = key.unwrap_or("settings");
        let why = "invalid or duplicate setting";
        let (line, text) = if file_lines { (Some(error.line()), format!("{name}, line {}: {why}", error.line())) }
            else { (None, format!("Cannot save settings: {name}: {why}")) };
        anyhow::Error::new(Invalid { key: key.map(str::to_owned), line, why: why.into(), text })
    })?;
    // Unknown preferences are preserved in the source, not sent to webviews.
    settings.preferences.retain(|key, _| PREFERENCE_DEFAULTS.get(key).is_some());
    Ok(settings)
}

fn validate_and_build(document: &Value, file_lines: bool) -> Result<Settings> {
    if validate_value(document, &TEMPLATE, "") {
        if let Ok(mut settings) = serde_json::from_value::<Settings>(document.clone()) {
            settings.preferences.retain(|key, _| PREFERENCE_DEFAULTS.get(key).is_some());
            return Ok(settings);
        }
    }
    parse_input_slow(&serde_json::to_string(document)?, file_lines)
}

/// Recover each known field independently. One invalid leaf must not discard
/// credentials, permission choices, or valid siblings on a cold start. Missing
/// keys still inherit defaults; only an invalid field uses its previous value.
fn recover(source: &str, raw: &RawValue, expected: &Value, previous: Option<&Value>, key: &str, pattern: &str) -> Value {
    if let (Value::Object(properties), Ok(Members(members))) = (expected, serde_json::from_str::<Members>(raw.get())) {
        let mut values = serde_json::Map::new();
        for (name, members) in members {
            let path = if key.is_empty() { name.clone() } else { format!("{key}.{name}") };
            let child = schema::child(pattern, &name);
            let map_value = DYNAMIC_MAPS.get(pattern);
            if let Some(kind) = map_value.or_else(|| properties.get(&name)) {
                let previous = previous.and_then(|value| value.get(&name));
                if map_value.is_some() && previous.is_none()
                    && (members.len() > 1 || validate(source, members[0], kind, &path, &child, true).is_err()) { continue; }
                let value = if members.len() > 1 { previous.unwrap_or(kind).clone() }
                    else { recover(source, members[0], kind, previous, &path, &child) };
                values.insert(name, value);
            }
        }
        return Value::Object(values);
    }
    if validate(source, raw, expected, key, pattern, true).is_ok() {
        serde_json::from_str(raw.get()).expect("validated JSON value")
    } else {
        previous.unwrap_or(expected).clone()
    }
}

fn refresh_if_changed(path: &Path, state: &mut FileState) {
    if let Ok(current) = crate::store::file_stamp(path) {
        if state.stamp == Some(current) {
            return;
        }
    }
    refresh(path, state);
}

fn refresh(path: &Path, state: &mut FileState) {
    #[cfg(test)]
    TEST_REFRESH_READS.with(|count| count.set(count.get() + 1));
    let stamp = crate::store::file_stamp(path).ok();
    match std::fs::read_to_string(path) {
        Ok(source) => {
            let (parsed_source, result) = parse_with_source(&source, true);
            state.source = parsed_source;
            match result {
                Ok(good) => { state.good = Arc::new(good); state.error = None; state.problem = None; }
                Err(error) => {
                    if state.source.is_some() {
                        let previous = serde_json::to_value(&*state.good).expect("settings values");
                        let raw = serde_json::from_str::<&RawValue>(&source).expect("parsed source");
                        let recovered = recover(&source, raw, &TEMPLATE, Some(&previous), "", "");
                        let good = serde_json::from_value(recovered);
                        debug_assert!(good.is_ok(), "validated recovery must match the Settings type");
                        if let Ok(good) = good { state.good = Arc::new(good); }
                    }
                    state.problem = Some(match error.downcast_ref::<Invalid>() {
                        Some(invalid) => Problem { key: invalid.key.clone(), line: invalid.line, message: invalid.why.clone(), effect: Effect::LastGood },
                        None => Problem { key: None, line: None, message: "could not read the settings".into(), effect: Effect::LastGood },
                    });
                    state.error = Some(error.to_string());
                }
            }
            state.stamp = stamp;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            *state = FileState { stamp: Some(None), ..FileState::default() };
        }
        Err(_) => {
            state.source = None;
            state.error = Some("settings, line 1: could not read the file".into());
            state.problem = Some(Problem { key: None, line: None, message: "could not read the file".into(), effect: Effect::LastGood });
            state.stamp = None;
        }
    }
}

/// The dotted keys a settings document sets: each leaf, list or user-defined
/// map of the template that it names. Unknown keys and `$schema` are not settings.
fn set_keys(source: &Value, expected: &Value, key: &str, pattern: &str, keys: &mut Vec<String>) {
    let (Some(source), Some(properties)) = (source.as_object(), expected.as_object()) else { return };
    for (name, value) in source {
        let Some(kind) = properties.get(name) else { continue };
        let path = if key.is_empty() { name.clone() } else { format!("{key}.{name}") };
        let child = schema::child(pattern, name);
        if kind.is_object() && value.is_object() && !DYNAMIC_MAPS.contains_key(child.as_str()) {
            set_keys(value, kind, &path, &child, keys);
        } else {
            keys.push(path);
        }
    }
}

/// Saves refuse a file with an error rather than overwrite the person's edit.
fn refuse_while_invalid(path: &Path, state: &FileState) -> Result<()> {
    let Some(error) = &state.error else { return Ok(()) };
    let line = state.problem.as_ref().and_then(|problem| problem.line).map(|line| format!(" on line {line}")).unwrap_or_default();
    bail!("Can't save: {} has an error{line}. Fix it in the file first ({error}).", display_path(path))
}

/// Settings serializes only fields understood by this build. Carry the others
/// forward at every object level, without restoring deleted dynamic map keys.
fn preserve_unknown(next: &mut Value, source: &Value, expected: &Value, key: &str) {
    if DYNAMIC_MAPS.contains_key(key) { return; }
    if let (Some(next), Some(source), Some(properties)) = (next.as_object_mut(), source.as_object(), expected.as_object()) {
        for (name, value) in source {
            if let Some(kind) = properties.get(name) {
                if let Some(child) = next.get_mut(name) {
                    let path = if key.is_empty() { name.clone() } else { format!("{key}.{name}") };
                    preserve_unknown(child, value, kind, &path);
                }
            } else {
                next.insert(name.clone(), value.clone());
            }
        }
    }
}

fn status_at(path: &Path, state: &FileState) -> Status {
    let mut keys = Vec::new();
    if let Some(source) = &state.source { set_keys(source, &TEMPLATE, "", "", &mut keys); }
    Status {
        path: path.to_string_lossy().into(), display_path: display_path(path), exists: path.exists(),
        error: state.error.clone(), problem: state.problem.clone(), set_keys: keys,
        preferences: state.good.preferences.clone(),
    }
}

fn load_arc_at(path: &Path) -> Arc<Settings> {
    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let state = files.entry(path.to_path_buf()).or_default();
    refresh_if_changed(path, state);
    Arc::clone(&state.good)
}

#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub(crate) fn load_arc_in(root: &Path) -> Arc<Settings> {
    load_arc_at(&root.join("settings.json"))
}

pub(crate) fn load_arc() -> Arc<Settings> {
    let Ok(path) = super::file_path() else { return Arc::new(Settings::default()) };
    load_arc_at(&path)
}

pub(super) fn load() -> Settings {
    (*load_arc()).clone()
}

/// Read `experimental.portfolio` directly from disk under `settings.lock`,
/// bypassing mtime/size stamp caching and watcher latency so external edits or
/// concurrent saves/resets that disable Portfolio take effect immediately.
pub(crate) fn portfolio_enabled_fresh() -> Result<bool> {
    let path = super::file_path()?;
    let _lock = crate::store::transaction::write_lock(&path.with_extension("lock"), Duration::from_secs(5))?;
    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let state = files.entry(path.clone()).or_default();
    refresh(&path, state);
    if state.error.is_some() {
        anyhow::bail!("Settings file could not be verified; refusing guarded Portfolio request.");
    }
    Ok(state.good.experimental.portfolio)
}

/// Side-effect-free disk-backed read of `portfolio.agentSidebarControl` under
/// `settings.lock`, failing closed if the settings file is unreadable/invalid.
pub(crate) fn agent_sidebar_control_fresh() -> Result<String> {
    let path = super::file_path()?;
    let _lock = crate::store::transaction::write_lock(&path.with_extension("lock"), Duration::from_secs(5))?;
    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let state = files.entry(path.clone()).or_default();
    refresh(&path, state);
    if state.error.is_some() {
        anyhow::bail!("Settings file could not be verified.");
    }
    Ok(state.good.portfolio.agent_sidebar_control.clone())
}

/// Side-effect-free disk-backed read of `preferences.allowSessionsToMergePrs`
/// under `settings.lock`, defaulting to `true` when absent and failing closed
/// (`false`) when the settings file exists but cannot be parsed or read.
pub(crate) fn allow_sessions_to_merge_prs_fresh() -> bool {
    let Ok(path) = super::file_path() else { return false };
    allow_sessions_to_merge_prs_at(&path)
}

pub(crate) fn allow_sessions_to_merge_prs_at(path: &Path) -> bool {
    let Ok(_lock) = crate::store::transaction::write_lock(&path.with_extension("lock"), Duration::from_secs(5)) else { return false };
    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let state = files.entry(path.to_owned()).or_default();
    refresh(path, state);
    if state.error.is_some() {
        return false;
    }
    state
        .good
        .preferences
        .get("allowSessionsToMergePrs")
        .and_then(|value| value.as_bool())
        .unwrap_or(true)
}

/// True when the last read user settings file still had `experimental.orchestratorRuns: true`,
/// so `store::settings::load()` can persist the forced-off migration (`false`) back to disk once.
pub(super) fn has_enabled_orchestrator_runs() -> bool {
    let Ok(path) = super::file_path() else { return false };
    let files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    files
        .get(&path)
        .and_then(|state| state.source.as_ref())
        .and_then(|source| source.get("experimental"))
        .and_then(|exp| exp.get("orchestratorRuns"))
        .and_then(Value::as_bool)
        == Some(true)
}

fn write(path: &Path, state: &mut FileState, settings: &Settings) -> Result<()> {
    write_without(path, state, settings, &[])
}

/// `absent` top-level keys are left out of the file so they inherit from the
/// layers below the user layer (defaults) rather than pinning today's value.
/// Counts this process's settings writes, so a cached reading (`bots::enabled_cached`) knows to read again.
pub(crate) static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn write_without(path: &Path, state: &mut FileState, settings: &Settings, absent: &[&str]) -> Result<()> {
    WRITES.fetch_add(1, std::sync::atomic::Ordering::Release);
    refuse_while_invalid(path, state)?;
    let mut next = serde_json::to_value(settings)?;
    if let Some(object) = next.as_object_mut() { for key in absent { object.remove(*key); } }
    let good = validate_and_build(&next, false)?;
    if let Some(source) = &state.source { preserve_unknown(&mut next, source, &TEMPLATE, ""); }
    if let Some(object) = next.as_object_mut() { schema::add_reference(object, schema::USER_SCHEMA_REFERENCE); }
    write_document(path, &next)?;
    state.good = Arc::new(good);
    state.source = Some(next);
    state.stamp = crate::store::file_stamp(path).ok();
    Ok(())
}

fn readonly_error(path: &Path) -> anyhow::Error {
    anyhow::anyhow!(
        "{} is read-only — allow writing to it before saving settings.",
        display_path(path)
    )
}

fn is_readonly_io_error(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(unix)]
    if matches!(error.raw_os_error(), Some(13 | 1 | 30)) {
        // EACCES (13), EPERM (1, e.g. macOS UF_IMMUTABLE / Finder Locked), EROFS (30)
        return true;
    }
    false
}

/// The user file is private: it can hold the Linear credential.
fn write_document(path: &Path, document: &Value) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(document)?;
    // Respect a read-only or Finder-locked settings file instead of silently
    // changing its permissions or replacing it via atomic rename (PRO-302).
    if path.exists() {
        if let Ok(meta) = std::fs::metadata(path) {
            if meta.permissions().readonly() {
                return Err(readonly_error(path));
            }
        }
        if let Err(error) = std::fs::OpenOptions::new().write(true).open(path) {
            if is_readonly_io_error(&error) {
                return Err(readonly_error(path));
            }
        }
    }
    // Tighten before making the temporary copy too, not after exposing a
    // credential in a file whose old permissions may have been too broad.
    #[cfg(unix)]
    if path.exists() {
        use std::os::unix::fs::PermissionsExt;
        if let Err(error) = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)) {
            if is_readonly_io_error(&error) {
                return Err(readonly_error(path));
            }
            return Err(error.into());
        }
    }
    crate::store::write_atomic(path, &bytes).map_err(|error| {
        if error
            .chain()
            .filter_map(|cause| cause.downcast_ref::<std::io::Error>())
            .any(is_readonly_io_error)
        {
            readonly_error(path)
        } else {
            error
        }
    })
}

pub(super) fn save(settings: &Settings) -> Result<()> {
    let path = super::file_path()?;
    // Serialize the actual settings-file commit (never Keychain I/O) against
    // Portfolio Manager delivery verification.
    let _delivery = crate::store::workstreams::lock_portfolio_delivery()?;
    crate::store::transaction::run(&path.with_extension("lock"), Duration::from_secs(5), || {
        let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
        let state = files.entry(path.clone()).or_default();
        refresh(&path, state);
        // Existing native controls save a whole Settings snapshot. They do
        // not edit preferences, and must not undo a window's newer choices.
        let mut next = settings.clone();
        next.preferences = state.good.preferences.clone();
        next.preferences_migrated = state.good.preferences_migrated;
        // Layered keys this snapshot did not change keep what is on disk now:
        // another window may have written or reset them through the layered
        // configuration writer since this snapshot was loaded.
        let mut absent = Vec::new();
        if let Some((prefix, directory, remove_behavior)) = &settings.loaded_configuration {
            let on_disk = |key: &str| state.source.as_ref().and_then(|source| source.get(key)).is_some();
            if prefix == &settings.branch_prefix {
                if on_disk("branchPrefix") { next.branch_prefix = state.good.branch_prefix.clone(); } else { absent.push("branchPrefix"); }
            }
            if directory == &settings.worktree_dir {
                if on_disk("worktreeDir") { next.worktree_dir = state.good.worktree_dir.clone(); } else { absent.push("worktreeDir"); }
            }
            if remove_behavior == &settings.remove_workspace_behavior {
                if on_disk("removeWorkspaceBehavior") { next.remove_workspace_behavior = state.good.remove_workspace_behavior.clone(); } else { absent.push("removeWorkspaceBehavior"); }
            }
        }
        write_without(&path, state, &next, &absent)
    })
}

pub fn status() -> Result<Status> {
    Ok(status_of(&super::file_path()?))
}

/// The status of the user file at `path`, read now.
pub(crate) fn status_of(path: &Path) -> Status {
    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let state = files.entry(path.to_owned()).or_default();
    refresh_if_changed(path, state);
    status_at(path, state)
}

/// How many top-level keys the defaults have, for the Settings files view.
pub(crate) fn default_keys() -> usize {
    TEMPLATE.as_object().map_or(0, serde_json::Map::len)
}

#[cfg(any(feature = "desktop", test))]
fn change_preferences(path: &Path, patch: BTreeMap<String, Value>, migrate: bool, create: bool) -> Result<Status> {
    crate::store::transaction::run(&path.with_extension("lock"), Duration::from_secs(5), || {
        change_preferences_locked(path, patch, migrate, create)
    })
}

#[cfg(any(feature = "desktop", test))]
fn change_preferences_locked(path: &Path, patch: BTreeMap<String, Value>, migrate: bool, create: bool) -> Result<Status> {
    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
    let state = files.entry(path.to_owned()).or_default();
    refresh(path, state);
    refuse_while_invalid(path, state)?;
    let mut next = (*state.good).clone();
    if migrate && next.preferences_migrated { return Ok(status_at(path, state)); }
    // Nothing to migrate on a fresh installation: let General offer Create.
    if migrate && patch.is_empty() && !path.exists() { return Ok(status_at(path, state)); }
    for (key, value) in patch {
        if migrate {
            next.preferences.entry(key).or_insert(value);
        } else {
            next.preferences.insert(key, value);
        }
    }
    next.preferences_migrated |= migrate;
    if create && path.exists() { return Ok(status_at(path, state)); }
    write(path, state, &next)?;
    Ok(status_at(path, state))
}

/// The path a dotted key names in the template: a key of it, a user-defined
/// map, or one entry of a map (whose own name may contain dots, as shortcut
/// actions such as "session.stop" do).
fn key_path(key: &str) -> Option<Vec<String>> {
    let mut path = Vec::new();
    let (mut expected, mut pattern, mut rest) = (&*TEMPLATE, String::new(), key);
    loop {
        if DYNAMIC_MAPS.contains_key(pattern.as_str()) {
            if !rest.is_empty() { path.push(rest.to_owned()); }
            return Some(path);
        }
        let (name, tail) = rest.split_once('.').unwrap_or((rest, ""));
        expected = expected.as_object()?.get(name)?;
        pattern = schema::child(&pattern, name);
        path.push(name.to_owned());
        if tail.is_empty() { return Some(path); }
        rest = tail;
    }
}

/// Remove `path` from `document`, and each object it leaves empty.
fn remove(document: &mut Value, path: &[String]) -> bool {
    let Some((name, rest)) = path.split_first() else { return false };
    let Some(object) = document.as_object_mut() else { return false };
    if rest.is_empty() { return object.remove(name).is_some(); }
    let Some(child) = object.get_mut(name) else { return false };
    let removed = remove(child, rest);
    if removed && child.as_object().is_some_and(serde_json::Map::is_empty) { object.remove(name); }
    removed
}

/// Take one dotted key out of the user file, so it inherits the layers below
/// it (the defaults). Every other byte of meaning, unknown keys included, stays.
fn reset(path: &Path, key: &str) -> Result<Status> {
    let segments = key_path(key).filter(|segments| !segments.is_empty()).ok_or_else(|| anyhow::anyhow!("Unknown setting: {}", key.chars().filter(|c| !c.is_control()).take(200).collect::<String>()))?;
    let _delivery = crate::store::workstreams::lock_portfolio_delivery()?;
    crate::store::transaction::run(&path.with_extension("lock"), Duration::from_secs(5), || {
        let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
        let state = files.entry(path.to_owned()).or_default();
        refresh(path, state);
        refuse_while_invalid(path, state)?;
        let Some(mut document) = state.source.clone() else { return Ok(status_at(path, state)) };
        if remove(&mut document, &segments) {
            if let Some(object) = document.as_object_mut() { schema::add_reference(object, schema::USER_SCHEMA_REFERENCE); }
            let good = validate_and_build(&document, true)?;
            write_document(path, &document)?;
            state.good = Arc::new(good);
            state.source = Some(document);
            state.stamp = crate::store::file_stamp(path).ok();
        }
        Ok(status_at(path, state))
    })
}

/// How long a changed settings file must hold still before the change is reported.
const SETTLE: Duration = Duration::from_millis(50);
/// Slow fallback poll interval used only if OS file watching cannot attach.
const FALLBACK_POLL: Duration = Duration::from_secs(2);

/// What a changed file settles to: `first` read again after each `wait` until two reads
/// agree, at most ten times. `None` when `wait` says to stop.
fn settled<T: PartialEq>(first: T, mut read: impl FnMut() -> T, mut wait: impl FnMut() -> bool) -> Option<T> {
    let mut current = first;
    for _ in 0..10 {
        if !wait() { return None; }
        let again = read();
        if again == current { break; }
        current = again;
    }
    Some(current)
}

enum WatchMsg {
    Event,
    Stop,
}

fn wait_settle(rx: &mpsc::Receiver<WatchMsg>, duration: Duration) -> bool {
    let deadline = std::time::Instant::now() + duration;
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return true;
        }
        match rx.recv_timeout(remaining) {
            Ok(WatchMsg::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => return false,
            Ok(WatchMsg::Event) => continue,
            Err(mpsc::RecvTimeoutError::Timeout) => return true,
        }
    }
}

/// Watches the user settings file via OS filesystem notifications (`notify`),
/// falling back to a slow poll only if the OS watcher cannot be initialized.
/// No event payload contains values; consumers ask for their own safe view.
pub struct Watcher {
    stop: mpsc::Sender<WatchMsg>,
    thread: Option<std::thread::JoinHandle<()>>,
    /// How often it looked at the file.
    #[cfg(test)]
    looks: Arc<std::sync::atomic::AtomicUsize>,
}

impl Watcher {
    fn at(path: PathBuf, changed: impl Fn() + Send + 'static) -> Result<Self> {
        use notify::{Event, RecursiveMode, Watcher as NotifyWatcher};

        let (tx, rx) = mpsc::channel::<WatchMsg>();
        let mut previous = std::fs::read(&path).map_err(|error| error.kind());
        {
            let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
            refresh(&path, files.entry(path.clone()).or_default());
        }

        let target_name = path.file_name().map(|n| n.to_os_string());
        let tx_events = tx.clone();
        let mut os_watcher = crate::file_changes::watcher(move |res: notify::Result<Event>| {
            let relevant = match res {
                Ok(event) => {
                    event.need_rescan()
                        || event.paths.is_empty()
                        || target_name.as_ref().is_none_or(|name| {
                            event.paths.iter().any(|p| p.file_name() == Some(name.as_os_str()))
                        })
                }
                Err(_) => true,
            };
            if relevant {
                let _ = tx_events.send(WatchMsg::Event);
            }
        }).ok();

        let mut watching_os = false;
        if let Some(watcher) = os_watcher.as_mut() {
            if let Some(parent) = path.parent() {
                if watcher.watch(parent, RecursiveMode::NonRecursive).is_ok() {
                    watching_os = true;
                }
            }
            if let Ok(meta) = std::fs::symlink_metadata(&path) {
                if meta.file_type().is_symlink() {
                    if let Ok(canonical) = std::fs::canonicalize(&path) {
                        if let Some(target_parent) = canonical.parent() {
                            if Some(target_parent) != path.parent() {
                                let _ = watcher.watch(target_parent, RecursiveMode::NonRecursive);
                            }
                        }
                    }
                }
            }
        }

        #[cfg(test)]
        let looks = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        #[cfg(test)]
        let looked = looks.clone();
        let thread = std::thread::Builder::new().name("settings-file".into()).spawn(move || {
            // Keep the OS watcher alive for the lifetime of this thread.
            let _watcher = os_watcher;
            loop {
                let is_symlink = std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink());
                let wait = if watching_os && !is_symlink {
                    match rx.recv() {
                        Ok(WatchMsg::Event) => true,
                        Ok(WatchMsg::Stop) | Err(_) => return,
                    }
                } else {
                    match rx.recv_timeout(FALLBACK_POLL) {
                        Ok(WatchMsg::Event) | Err(mpsc::RecvTimeoutError::Timeout) => true,
                        Ok(WatchMsg::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => return,
                    }
                };
                if !wait {
                    return;
                }
                // Drain burst events already queued before reading.
                while let Ok(msg) = rx.try_recv() {
                    if matches!(msg, WatchMsg::Stop) {
                        return;
                    }
                }
                #[cfg(test)]
                looked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let current = std::fs::read(&path).map_err(|error| error.kind());
                if current == previous { continue; }
                // A save in place truncates before it writes: a read between the two sees an
                // empty or partial file. Report the change once the file holds still.
                let read = || std::fs::read(&path).map_err(|error| error.kind());
                let Some(current) = settled(current, read, || wait_settle(&rx, SETTLE)) else { return };
                if current == previous { continue; }
                previous = current;
                {
                    let mut files = FILES.lock().unwrap_or_else(|e| e.into_inner());
                    refresh(&path, files.entry(path.clone()).or_default());
                }
                changed();
            }
        })?;
        Ok(Self {
            stop: tx,
            thread: Some(thread),
            #[cfg(test)]
            looks,
        })
    }

    pub fn start(sink: Arc<dyn crate::sink::EventSink>) -> Result<Self> {
        // The user file's `$schema` names this copy; keep it this build's.
        match crate::store::root() {
            Ok(home) => if let Err(error) = schema::install_user_schema(&home) { log::warn!("Could not update the settings schema: {error}"); },
            Err(error) => log::warn!("Could not update the settings schema: {error}"),
        }
        Self::at(super::file_path()?, move || sink.emit("settings_file_changed", &()))
    }
}

impl Drop for Watcher {
    fn drop(&mut self) {
        let _ = self.stop.send(WatchMsg::Stop);
        if let Some(thread) = self.thread.take() { let _ = thread.join(); }
    }
}

#[cfg(feature = "desktop")]
pub fn install(app: &tauri::AppHandle) -> Result<()> {
    use tauri::{Emitter, Manager};
    let handle = app.clone();
    let applied = Arc::new(Mutex::new(super::load()));
    crate::sink::EventSink::listen(app, "settings_file_changed", Box::new(move |_| {
        let ui = handle.clone();
        let applied = applied.clone();
        // Native menu/shortcut calls belong on the UI thread. Never block
        // the watcher waiting for it (including while the app is exiting).
        let _ = handle.run_on_main_thread(move || {
            let settings = super::load();
            crate::status::set_menu_checked(&ui, settings.status_bar.visible);
            let _ = ui.emit(crate::status::SETTINGS_EVENT, &settings.status_bar);
            let _ = ui.emit("notifications_setting_changed", settings.notifications);
            let _ = ui.emit("mobile_push_settings_changed", &settings.mobile_push);
            let keep_awake = ui.state::<crate::AppState>().keep_awake.reload_settings();
            let _ = ui.emit(crate::keep_awake::KEEP_AWAKE_EVENT, &keep_awake);
            let _ = ui.emit("experimental_settings_changed", &settings.experimental.clone().supported_only());
            let _ = ui.emit("merged_cleanup_settings", &settings.merged_cleanup);
            let _ = ui.emit("security_profiles_changed", &settings.security_profiles);
            let (floating_changed, island_changed, claims_changed, portfolio_changed) = {
                let mut before = applied.lock().unwrap_or_else(|e| e.into_inner());
                let floating_changed = settings.floating != before.floating;
                let island_changed = settings.island != before.island
                    || settings.preferences.get("island") != before.preferences.get("island");
                let claims_changed = settings.work_status != before.work_status || settings.machine_name != before.machine_name;
                let portfolio_changed = settings.portfolio != before.portfolio;
                *before = settings;
                (floating_changed, island_changed, claims_changed, portfolio_changed)
            };
            if floating_changed { crate::floating::reload_settings(&ui); }
            if island_changed { crate::island::reload_settings(&ui); }
            if claims_changed { ui.state::<crate::AppState>().work_claims.nudge(); }
            if portfolio_changed {
                let _ = ui.emit(crate::status::usage::pace::EVENT, serde_json::json!({ "reason": "settings" }));
            }
        });
    }));
    app.manage(Watcher::start(Arc::new(app.clone()))?);
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn settings_file_status() -> Result<Status, String> {
    status().map_err(|e| e.to_string())
}

#[cfg(any(feature = "desktop", test))]
#[cfg_attr(feature = "desktop", tauri::command)]
pub fn update_user_preferences(patch: BTreeMap<String, Value>, migrate: bool) -> Result<Status, String> {
    (|| change_preferences(&super::file_path()?, patch, migrate, false))().map_err(|e| e.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn create_settings_file() -> Result<Status, String> {
    (|| change_preferences(&super::file_path()?, BTreeMap::new(), false, true))().map_err(|e| e.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub fn reset_user_setting(key: String) -> Result<Status, String> {
    (|| reset(&super::file_path()?, &key))().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn patch(value: Value) -> BTreeMap<String, Value> { serde_json::from_value(value).unwrap() }

    #[test]
    fn validates_types_options_and_the_exact_nested_line() {
        for (source, key) in [
            (r#"{"preferences":{"sounds":"secret-value"}}"#, "preferences.sounds"),
            (r#"{"preferences":{"fontScale":"huge"}}"#, "preferences.fontScale"),
            (r#"{"agents":{"idleStopMinutes":1}}"#, "agents.idleStopMinutes"),
            (r#"{"statusBar":{"percent":"all"}}"#, "statusBar.percent"),
            (r#"{"notifications":null}"#, "notifications"),
            (r#"{"diagnostics":{"recoveryIncidents":"yes"}}"#, "diagnostics.recoveryIncidents"),
            (r#"{"preferences":{"shortcuts":{"session.stop":"escape"}}}"#, "preferences.shortcuts.session.stop"),
            (r#"{"floating":{"retentionDays":3651}}"#, "floating.retentionDays"),
        ] {
            let error = parse(source).unwrap_err().to_string();
            assert!(error.contains(key) && error.contains("line 1"), "{error}");
            assert!(!error.contains("secret-value"));
        }
        let source = "{\n  \"preferences\": {\n    \"mode\": \"dark\",\n    \"sounds\": 4\n  }\n}";
        assert_eq!(parse(source).unwrap_err().to_string(), "preferences.sounds, line 4: expected true or false");
        let escaped = "{\n  \"preferences\": {\n    \"sou\\u006eds\": 4\n  }\n}";
        assert!(parse(escaped).unwrap_err().to_string().contains("preferences.sounds, line 3"));
        assert!(parse("{\n").unwrap_err().to_string().contains("line 2: invalid JSON"));
        assert!(parse("[]").is_err());
        assert!(parse("null").is_err());
        assert!(parse("{\"notifications\":true,\n\"notifications\":false}").unwrap_err().to_string().contains("notifications, line 2"));
    }

    #[test]
    fn accepts_current_defaults_optional_strings_and_dynamic_maps() {
        parse(&serde_json::to_string(&Settings::default()).unwrap()).unwrap();
        let settings = parse(r#"{"floating":{"shortcut":null},"linearApiKey":"secret","mergedCleanup":{"projects":{"/repo":true}},"preferences":{"shortcuts":{"session.stop":["mod+."]},"mode":"dark"}}"#).unwrap();
        assert!(settings.floating.shortcut.is_none());
        assert!(settings.merged_cleanup.enabled_for("/repo"));
        assert_eq!(settings.preferences["mode"], "dark");
    }

    #[test]
    fn a_budget_or_the_window_level_at_no_limit_is_saved_and_read_back_through_the_file() {
        use crate::store::settings::Cap;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        // A hand-edited "none", app-wide and for a project, is a valid file (PRO-335).
        std::fs::write(&path, json!({"orchestrator": {"budgetDollars": "none", "projects": {"/repo": {"budgetPoints": "none", "windowCeiling": 70}}}}).to_string()).unwrap();
        let mut state = FileState::default();
        refresh(&path, &mut state);
        assert!(state.error.is_none(), "{:?}", state.error);
        assert_eq!(state.good.orchestrator.budget_dollars, Cap::NoLimit);
        assert_eq!(state.good.orchestrator.for_project("/repo").budget_points, Cap::NoLimit);

        // Saving No limit for the window level, and reading the file again, keeps every "none".
        let mut next = (*state.good).clone();
        next.orchestrator.window_ceiling = Cap::NoLimit;
        write(&path, &mut state, &next).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!((&saved["orchestrator"]["budgetDollars"], &saved["orchestrator"]["windowCeiling"]), (&json!("none"), &json!("none")));
        assert_eq!(saved["orchestrator"]["projects"]["/repo"], json!({"budgetPoints": "none", "windowCeiling": 70.0}));
        let mut reread = FileState::default();
        refresh(&path, &mut reread);
        assert!(reread.error.is_none(), "{:?}", reread.error);
        assert_eq!(reread.good.orchestrator, next.orchestrator);

        // Any other word, or null, is still refused with the key.
        for bad in [json!("unlimited"), Value::Null, json!(0)] {
            let error = parse(&json!({"orchestrator": {"windowCeiling": bad}}).to_string()).unwrap_err().to_string();
            assert!(error.contains("orchestrator.windowCeiling") && error.contains("\"none\""), "{error}");
        }
        assert!(parse(&json!({"orchestrator": {"projects": {"/repo": {"budgetDollars": "lots"}}}}).to_string()).unwrap_err().to_string().contains("budgetDollars"));
    }

    #[test]
    fn read_only_settings_file_returns_a_distinct_readable_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{"preferences":{"shortcuts":{}}}"#).unwrap();

        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&path, perms).unwrap();

        let err = change_preferences(
            &path,
            patch(json!({"shortcuts": {"app.toggleSidebar": ["mod+shift+v"]}})),
            false,
            false,
        )
        .err()
        .expect("expected read-only error")
        .to_string();
        assert!(err.to_lowercase().contains("read-only"), "expected read-only error, got: {err}");
        assert!(err.contains("settings.json"), "expected file name in error, got: {err}");

        // The read-only file must stay intact on disk.
        let untouched: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(untouched["preferences"]["shortcuts"], json!({}));

        // Once writable again, retrying the exact same write succeeds.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        // Clearing the read-only flag is how Windows makes the file writable;
        // the lint warns about what the same call does on Unix.
        #[cfg(not(unix))]
        #[allow(clippy::permissions_set_readonly_false)]
        {
            let mut writable = std::fs::metadata(&path).unwrap().permissions();
            writable.set_readonly(false);
            std::fs::set_permissions(&path, writable).unwrap();
        }

        let updated = change_preferences(
            &path,
            patch(json!({"shortcuts": {"app.toggleSidebar": ["mod+shift+v"]}})),
            false,
            false,
        )
        .unwrap();
        assert_eq!(
            updated.preferences["shortcuts"],
            json!({"app.toggleSidebar": ["mod+shift+v"]})
        );
    }

    #[test]
    fn the_tries_per_piece_and_the_effort_ceiling_are_checked_with_their_key() {
        let settings = parse(&json!({"orchestrator": {"triesPerPiece": 6, "effortCeiling": "max", "projects": {"/repo": {"triesPerPiece": 1, "effortCeiling": "low"}}}}).to_string()).unwrap();
        assert_eq!((settings.orchestrator.tries_per_piece, settings.orchestrator.effort_ceiling.as_str()), (6, "max"));
        let repo = settings.orchestrator.for_project("/repo");
        assert_eq!((repo.tries_per_piece, repo.effort_ceiling.as_str()), (1, "low"));
        for bad in [json!(0), json!(7), json!("3"), Value::Null] {
            let error = parse(&json!({"orchestrator": {"triesPerPiece": bad}}).to_string()).unwrap_err().to_string();
            assert!(error.contains("orchestrator.triesPerPiece") && error.contains("1 to 6"), "{error}");
            let error = parse(&json!({"orchestrator": {"projects": {"/repo": {"triesPerPiece": bad}}}}).to_string()).unwrap_err().to_string();
            assert!(error.contains("triesPerPiece") && error.contains("1 to 6"), "{error}");
        }
        for bad in [json!("High"), json!("none"), json!(3), Value::Null] {
            let error = parse(&json!({"orchestrator": {"effortCeiling": bad}}).to_string()).unwrap_err().to_string();
            assert!(error.contains("orchestrator.effortCeiling") && error.contains("xhigh"), "{error}");
            let error = parse(&json!({"orchestrator": {"projects": {"/repo": {"effortCeiling": bad}}}}).to_string()).unwrap_err().to_string();
            assert!(error.contains("effortCeiling") && error.contains("xhigh"), "{error}");
        }
    }

    #[test]
    fn status_grouping_is_a_valid_default_sidebar_layout() {
        let settings = parse(r#"{"preferences":{"sidebarLayout":"status"}}"#).unwrap();
        assert_eq!(settings.preferences["sidebarLayout"], "status");
        assert!(parse(r#"{"preferences":{"sidebarLayout":"unknown"}}"#).is_err());
    }

    #[test]
    fn a_cold_start_keeps_known_values_and_preserves_future_keys_on_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let source = json!({
            "$schema": "https://example.test/settings.schema.json", "future": {"enabled": true},
            "linearApiKey": "private-key", "agents": {"readOnlyCommands": false, "future": 42},
            "diagnostics": {"recoveryIncidents": false},
            "mergedCleanup": {"enabled": true, "graceMinutes": 30, "projects": {"/repo": true}},
            "floating": {"shortcut": "alt+space", "alwaysOnTop": false, "retentionDays": 7},
            "preferences": {"sounds": false, "theme": "moss", "future": "preserve-me"}
        });
        std::fs::write(&path, source.to_string()).unwrap();
        let mut state = FileState::default();
        refresh(&path, &mut state);
        assert!(state.error.is_none());
        assert_eq!(state.good.linear_api_key.as_deref(), Some("private-key"));
        assert!(!state.good.agents.read_only_commands);
        assert!(!state.good.diagnostics.recovery_incidents);
        assert!(state.good.merged_cleanup.enabled);
        assert_eq!(state.good.merged_cleanup.grace_minutes, 30);
        assert_eq!(state.good.floating.shortcut.as_deref(), Some("alt+space"));
        assert!(!state.good.floating.always_on_top);
        assert_eq!(state.good.floating.retention_days, 7);
        assert_eq!(state.good.preferences["sounds"], false);
        assert_eq!(state.good.preferences["theme"], "moss");
        assert!(!serde_json::to_string(&status_at(&path, &state)).unwrap().contains("preserve-me"));

        let mut next = (*state.good).clone();
        next.notifications = false;
        next.linear_api_key = None; // Clearing a known optional field must still work.
        next.merged_cleanup.projects.clear();
        write(&path, &mut state, &next).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["$schema"], source["$schema"]);
        assert_eq!(saved["future"], source["future"]);
        assert_eq!(saved["agents"]["future"], 42);
        assert_eq!(saved["preferences"]["future"], "preserve-me");
        assert!(saved.get("linearApiKey").is_none());
        assert_eq!(saved["mergedCleanup"]["projects"], json!({}));
        assert_eq!(saved["notifications"], false);
        assert_eq!(saved["diagnostics"]["recoveryIncidents"], false);
    }

    #[test]
    fn a_cold_start_with_one_invalid_value_keeps_credentials_permissions_and_valid_siblings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let source = "{\n\"linearApiKey\":\"private-key\",\n\"agents\":{\"readOnlyCommands\":false,\"idleStopMinutes\":1},\n\"mergedCleanup\":{\"enabled\":true,\"graceMinutes\":30},\n\"floating\":{\"shortcut\":\"alt+space\",\"retentionDays\":7},\n\"preferences\":{\"theme\":\"moss\",\"sounds\":false}\n}";
        std::fs::write(&path, source).unwrap();
        let mut state = FileState::default();
        refresh(&path, &mut state);
        assert!(state.error.as_deref().unwrap().contains("agents.idleStopMinutes, line 3"));
        assert_eq!(state.good.linear_api_key.as_deref(), Some("private-key"));
        assert!(!state.good.agents.read_only_commands);
        assert_eq!(state.good.agents.idle_stop_minutes, Settings::default().agents.idle_stop_minutes);
        assert!(state.good.merged_cleanup.enabled);
        assert_eq!(state.good.merged_cleanup.grace_minutes, 30);
        assert_eq!(state.good.floating.shortcut.as_deref(), Some("alt+space"));
        assert_eq!(state.good.floating.retention_days, 7);
        assert_eq!(state.good.preferences["theme"], "moss");
        assert_eq!(state.good.preferences["sounds"], false);

        // A later invalid preference only retains that preference, while valid edits apply.
        std::fs::write(&path, source.replace("\"sounds\":false", "\"sounds\":\"invalid\"").replace("\"theme\":\"moss\"", "\"theme\":\"slate\"")).unwrap();
        refresh(&path, &mut state);
        assert_eq!(state.good.preferences["sounds"], false);
        assert_eq!(state.good.preferences["theme"], "slate");
        assert!(!state.good.agents.read_only_commands);
    }

    #[test]
    fn a_cold_start_with_an_invalid_preference_keeps_the_rest_and_uses_its_default() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{"linearApiKey":"private-key","agents":{"readOnlyCommands":false},"preferences":{"sounds":"invalid","theme":"moss"}}"#).unwrap();
        let mut state = FileState::default();
        refresh(&path, &mut state);
        assert!(state.error.as_deref().unwrap().contains("preferences.sounds"));
        assert_eq!(state.good.preferences["sounds"], PREFERENCE_DEFAULTS["sounds"]);
        assert_eq!(state.good.preferences["theme"], "moss");
        assert_eq!(state.good.linear_api_key.as_deref(), Some("private-key"));
        assert!(!state.good.agents.read_only_commands);
    }

    #[test]
    fn future_quit_behaviors_keep_the_existing_lenient_policy() {
        let settings = parse(r#"{"quitBehavior":"future-policy","agents":{"readOnlyCommands":false}}"#).unwrap();
        assert_eq!(settings.quit_behavior, Some(super::super::QuitBehavior::KeepRunning));
        assert!(!settings.agents.read_only_commands);
    }

    #[test]
    fn duplicate_fields_on_a_cold_start_use_defaults_without_resetting_valid_siblings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{"linearApiKey":"private-key","agents":{"readOnlyCommands":false,"readOnlyCommands":true},"notifications":false,"preferences":{"theme":"moss"}}"#).unwrap();
        let mut state = FileState::default();
        refresh(&path, &mut state);
        assert!(state.error.as_deref().unwrap().contains("agents.readOnlyCommands"));
        assert_eq!(state.good.agents.read_only_commands, Settings::default().agents.read_only_commands);
        assert_eq!(state.good.linear_api_key.as_deref(), Some("private-key"));
        assert!(!state.good.notifications);
        assert_eq!(state.good.preferences["theme"], "moss");
    }

    #[test]
    fn duplicate_fields_and_invalid_map_entries_do_not_replace_other_choices() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let mut state = FileState::default();
        std::fs::write(&path, r#"{"agents":{"readOnlyCommands":false},"preferences":{"theme":"moss"}}"#).unwrap();
        refresh(&path, &mut state);
        std::fs::write(&path, r#"{"agents":{"readOnlyCommands":false,"readOnlyCommands":true},"preferences":{"theme":"slate","shortcuts":{"bad":"invalid","valid":["mod+."]}}}"#).unwrap();
        refresh(&path, &mut state);
        assert!(!state.good.agents.read_only_commands);
        assert_eq!(state.good.preferences["theme"], "slate");
        assert_eq!(state.good.preferences["shortcuts"], json!({"valid":["mod+."]}));
        assert!(state.error.as_deref().unwrap().contains("agents.readOnlyCommands"));
    }

    #[test]
    fn bad_window_or_migration_patches_have_no_fictional_file_line() {
        for migrate in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("settings.json");
            std::fs::write(&path, "{}").unwrap();
            let error = change_preferences(&path, patch(json!({"fontScale":"invalid"})), migrate, false).err().unwrap().to_string();
            assert_eq!(error, "Cannot save settings: preferences.fontScale: unknown option");
            assert_eq!(std::fs::read_to_string(path).unwrap(), "{}");
        }
    }

    #[test]
    fn migration_preserves_choices_and_credentials_and_runs_only_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{"linearApiKey":"private-key","notifications":false,"preferences":{"sounds":true}}"#).unwrap();
        let first = change_preferences(&path, patch(json!({"sounds":false,"fontScale":"lg","shortcuts":{"session.stop":["mod+."]}})), true, false).unwrap();
        assert_eq!(first.preferences["sounds"], true, "existing file wins");
        assert_eq!(first.preferences["fontScale"], "lg");
        assert!(!serde_json::to_string(&first).unwrap().contains("private-key"));
        let saved = parse(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(saved.preferences_migrated);
        assert_eq!(saved.linear_api_key.as_deref(), Some("private-key"));
        assert!(!saved.notifications);
        let again = change_preferences(&path, patch(json!({"fontScale":"sm","sounds":false})), true, false).unwrap();
        assert_eq!(again.preferences, first.preferences);
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn no_legacy_choices_leaves_create_available_and_create_never_overwrites() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert!(!change_preferences(&path, BTreeMap::new(), true, false).unwrap().exists);
        assert!(change_preferences(&path, BTreeMap::new(), false, true).unwrap().exists);
        std::fs::write(&path, r#"{"notifications":false}"#).unwrap();
        change_preferences(&path, BTreeMap::new(), false, true).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"notifications":false}"#);
    }

    #[test]
    fn invalid_edits_retain_the_last_good_settings_and_cannot_be_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        change_preferences(&path, patch(json!({"sounds":false})), true, false).unwrap();
        let invalid = r#"{"preferences":{"sounds":"no"}}"#;
        std::fs::write(&path, invalid).unwrap();
        assert!(change_preferences(&path, patch(json!({"sounds":true})), false, false).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
        let files = FILES.lock().unwrap();
        let held = files.get(&path).unwrap();
        assert_eq!(held.good.preferences["sounds"], false);
        assert!(held.error.as_deref().unwrap().contains("preferences.sounds"));
    }

    #[test]
    fn two_windows_merge_their_patches_instead_of_overwriting_each_other() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let barrier = Arc::new(std::sync::Barrier::new(3));
        let threads: Vec<_> = [json!({"sounds":false}), json!({"fontScale":"lg"})].into_iter().map(|value| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                change_preferences(&path, patch(value), false, false).unwrap();
            })
        }).collect();
        barrier.wait();
        for thread in threads { thread.join().unwrap(); }
        let saved = parse(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(saved.preferences["sounds"], false);
        assert_eq!(saved.preferences["fontScale"], "lg");
    }

    /// A read between a save's truncation and its write sees an empty file: the change is
    /// what the file holds once two reads agree, not that (CI, ubuntu: two events for one edit).
    #[test]
    fn a_change_is_what_the_file_settles_to() {
        let mut reads = vec![b"{\"a\"".to_vec(), b"{}".to_vec()].into_iter();
        let mut waits = 0;
        // Empty, then partial, then whole, then whole again: it settles on the whole file.
        let whole = settled(Vec::new(), || reads.next().unwrap_or_else(|| b"{}".to_vec()), || { waits += 1; true });
        assert_eq!((whole.as_deref(), waits), (Some(&b"{}"[..]), 3));
        // Already still: one more read confirms it.
        let mut waits = 0;
        assert_eq!(settled(5, || 5, || { waits += 1; true }), Some(5));
        assert_eq!(waits, 1);
        // Never still: it gives up after ten reads with the last.
        let mut n = 0;
        assert_eq!(settled(0, || { n += 1; n }, || true), Some(10));
        // Stopped while waiting: nothing is reported.
        assert_eq!(settled(1, || 1, || false), None);
    }

    #[test]
    fn watches_creation_replacement_invalid_edits_recovery_and_deletion_within_a_second() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let (send, receive) = mpsc::channel();
        let _watcher = Watcher::at(path.clone(), move || { send.send(()).unwrap(); }).unwrap();
        let wait = || receive.recv_timeout(Duration::from_secs(1)).expect("settings did not reload within one second");
        std::fs::write(&path, r#"{"notifications":false}"#).unwrap();
        wait();
        assert!(!FILES.lock().unwrap()[&path].good.notifications);
        let replacement = dir.path().join("editor.tmp");
        std::fs::write(&replacement, r#"{"notifications":true}"#).unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        wait();
        assert!(FILES.lock().unwrap()[&path].good.notifications);
        std::fs::write(&path, r#"{"notifications":"wrong"}"#).unwrap();
        wait();
        assert!(FILES.lock().unwrap()[&path].good.notifications);
        assert!(FILES.lock().unwrap()[&path].error.is_some());
        assert!(receive.recv_timeout(Duration::from_millis(250)).is_err(), "one event per edit");
        std::fs::write(&path, r#"{"notifications":false}"#).unwrap();
        wait();
        assert!(FILES.lock().unwrap()[&path].error.is_none());
        std::fs::remove_file(&path).unwrap();
        wait();
        assert!(FILES.lock().unwrap()[&path].good.notifications);
    }

    /// Its own look is a read too: were that an event, one read by anybody
    /// would keep it looking for as long as it runs.
    #[test]
    fn a_settings_file_that_is_only_read_wakes_nobody() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "{}").unwrap();
        let (send, receive) = mpsc::channel();
        let watcher = Watcher::at(path.clone(), move || { send.send(()).unwrap(); }).unwrap();
        let looks = || watcher.looks.load(std::sync::atomic::Ordering::SeqCst);
        // It comes to rest by itself, after the file's creation and after a change.
        let at_rest = || (0..20).any(|_| {
            let before = looks();
            std::thread::sleep(Duration::from_millis(300));
            looks() == before
        });
        assert!(at_rest(), "{} looks and no end", looks());
        let before = looks();
        for _ in 0..20 { std::fs::read(&path).unwrap(); }
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(looks(), before, "nothing changed");
        std::fs::write(&path, r#"{"notifications":false}"#).unwrap();
        receive.recv_timeout(Duration::from_secs(5)).expect("a change is seen");
        assert!(looks() > before);
        assert!(at_rest(), "{} looks and no end", looks());
    }

    #[test]
    fn a_problem_names_the_key_and_line_and_no_status_carries_a_value() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "{\n  \"linearApiKey\": \"private-key\",\n  \"preferences\": {\n    \"sounds\": \"secret-value\"\n  }\n}").unwrap();
        let status = status_of(&path);
        assert_eq!(status.problem, Some(Problem { key: Some("preferences.sounds".into()), line: Some(4), message: "expected true or false".into(), effect: Effect::LastGood }));
        assert_eq!(status.error.as_deref(), Some("preferences.sounds, line 4: expected true or false"), "the legacy text stays");
        let wire = serde_json::to_string(&status).unwrap();
        assert!(!wire.contains("private-key") && !wire.contains("secret-value"), "{wire}");
        assert!(wire.contains("\"setKeys\":[\"linearApiKey\",\"preferences.sounds\"]"), "{wire}");

        // Malformed JSON: no key, the parser's line and its own words.
        std::fs::write(&path, "{\n  \"notifications\": true,\n}").unwrap();
        let status = status_of(&path);
        let problem = status.problem.clone().unwrap();
        assert_eq!((problem.key, problem.line, problem.effect), (None, Some(3), Effect::LastGood));
        assert!(!problem.message.is_empty() && !problem.message.contains("line"), "{}", problem.message);
        assert_eq!(status.error.as_deref(), Some("settings, line 3: invalid JSON"));
        assert!(status.set_keys.is_empty());

        // A duplicate key points at its second occurrence.
        std::fs::write(&path, "{\"notifications\":true,\n\"notifications\":false}").unwrap();
        assert_eq!(status_of(&path).problem.unwrap().key.as_deref(), Some("notifications"));

        // Fixed: no problem, and the keys the file sets.
        std::fs::write(&path, json!({
            "$schema": "./schemas/settings.schema.json", "future": {"x": 1}, "linearApiKey": "private-key",
            "agents": {"idleStopMinutes": 30}, "orchestrator": {"projects": {"/repo": {"pieceLimit": 3}}},
            "preferences": {"theme": "moss", "shortcuts": {"session.stop": ["mod+."]}},
        }).to_string()).unwrap();
        let status = status_of(&path);
        assert!(status.problem.is_none() && status.error.is_none());
        assert_eq!(status.set_keys, ["agents.idleStopMinutes", "linearApiKey", "orchestrator.projects", "preferences.shortcuts", "preferences.theme"]);
        assert!(!serde_json::to_string(&status).unwrap().contains("private-key"));
    }

    #[test]
    fn display_paths_write_the_home_directory_as_a_tilde() {
        let home = dirs::home_dir().unwrap();
        assert_eq!(display_path(&home.join(".raccoon/settings.json")), "~/.raccoon/settings.json");
        assert_eq!(display_path(&home), "~");
        assert_eq!(display_path(Path::new("/etc/terminalx/managed-settings.json")), "/etc/terminalx/managed-settings.json");
    }

    #[test]
    fn reset_removes_one_key_so_it_inherits_its_default_and_keeps_everything_else() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert!(!reset(&path, "agents.idleStopMinutes").unwrap().exists, "nothing to reset is no file");
        std::fs::write(&path, json!({
            "$schema": "https://example.test/mine.json", "future": 1, "linearApiKey": "private-key",
            "agents": {"idleStopMinutes": 30, "readOnlyCommands": false},
            "preferences": {"theme": "moss", "shortcuts": {"session.stop": ["mod+."]}},
        }).to_string()).unwrap();
        let status = reset(&path, "agents.idleStopMinutes").unwrap();
        assert!(!status.set_keys.contains(&"agents.idleStopMinutes".to_string()));
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["agents"], json!({"readOnlyCommands": false}));
        assert_eq!((&saved["$schema"], &saved["future"], &saved["linearApiKey"]), (&json!("https://example.test/mine.json"), &json!(1), &json!("private-key")));
        assert_eq!(FILES.lock().unwrap()[&path].good.agents.idle_stop_minutes, Settings::default().agents.idle_stop_minutes);
        assert!(!serde_json::to_string(&status).unwrap().contains("private-key"));

        // A map entry whose own name has dots, then the objects it leaves empty.
        reset(&path, "preferences.shortcuts.session.stop").unwrap();
        let status = reset(&path, "preferences.theme").unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(saved.get("preferences").is_none(), "{saved}");
        assert!(!status.preferences.contains_key("theme"), "the window shows the default");
        assert!(reset(&path, "agents.nothingLikeThis").is_err());
        assert!(reset(&path, "").is_err());
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn reset_and_every_save_refuse_while_the_file_has_an_error() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let invalid = "{\n  \"agents\": {\n    \"idleStopMinutes\": 1\n  }\n}";
        std::fs::write(&path, invalid).unwrap();
        let expected = format!("Can't save: {} has an error on line 3", display_path(&path));
        let error = reset(&path, "agents.idleStopMinutes").err().unwrap().to_string();
        assert!(error.starts_with(&expected), "{error}");
        let error = change_preferences(&path, patch(json!({"sounds": true})), false, false).err().unwrap().to_string();
        assert!(error.starts_with(&expected), "{error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), invalid);
    }

    #[test]
    fn saves_add_the_bundled_schema_reference_unless_the_person_wrote_one() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        change_preferences(&path, BTreeMap::new(), false, true).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["$schema"], schema::USER_SCHEMA_REFERENCE);
        assert!(status_of(&path).problem.is_none(), "$schema is not an error");
        std::fs::write(&path, r#"{"$schema":"https://example.test/mine.json","notifications":false}"#).unwrap();
        change_preferences(&path, patch(json!({"sounds": false})), false, false).unwrap();
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["$schema"], "https://example.test/mine.json");
        assert_eq!(saved["notifications"], false);
    }

    #[test]
    fn load_arc_serves_cached_settings_until_file_changes() {
        let _home = crate::store::temp_home();
        let path = super::super::file_path().unwrap();
        std::fs::write(&path, r#"{"notifications":false}"#).unwrap();

        TEST_REFRESH_READS.with(|c| c.set(0));
        let first = load_arc();
        assert!(!first.notifications);
        assert_eq!(TEST_REFRESH_READS.with(|c| c.get()), 1);

        for _ in 0..50 {
            let cached = load_arc();
            assert!(Arc::ptr_eq(&first, &cached), "unchanged settings must return the same Arc");
        }
        assert_eq!(TEST_REFRESH_READS.with(|c| c.get()), 1, "cache hits must not re-read settings.json");

        // Writing a new file invalidates the stamp and refreshes once.
        crate::store::write_atomic(&path, br#"{"notifications":true}"#).unwrap();
        let second = load_arc();
        assert!(second.notifications);
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(TEST_REFRESH_READS.with(|c| c.get()), 2);
    }

    #[test]
    fn onboarding_status_preference_persists_validates_and_resets() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let status = change_preferences(&path, patch(json!({"onboardingStatus": "completed"})), false, false).unwrap();
        assert!(status.problem.is_none());
        assert_eq!(status.preferences.get("onboardingStatus"), Some(&json!("completed")));
        assert!(status.set_keys.contains(&"preferences.onboardingStatus".to_string()));

        let dismissed = change_preferences(&path, patch(json!({"onboardingStatus": "dismissed"})), false, false).unwrap();
        assert_eq!(dismissed.preferences.get("onboardingStatus"), Some(&json!("dismissed")));

        let invalid = change_preferences(&path, patch(json!({"onboardingStatus": "invalid-state"})), false, false);
        assert!(invalid.is_err());

        let reset_status = reset(&path, "preferences.onboardingStatus").unwrap();
        assert!(!reset_status.preferences.contains_key("onboardingStatus"));
    }
}
