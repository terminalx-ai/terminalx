//! Which Codex models this account may actually run.
//!
//! The list is not ours to guess: it depends on the signed-in account, and
//! naming a model the account cannot use fails the turn outright with
//! `The '<id>' model is not supported when using Codex with a ChatGPT account`.
//! `codex app-server` answers `model/list` with the real set, so we ask it
//! through `appserver`, which runs a short-lived child and kills it as soon as
//! it has answered.
//!
//! The answer is cached for the life of the process (the account does not
//! change under us) and refreshed on demand when the model picker opens. Every
//! failure to ask — no `codex` on PATH, a hung child, a shape we do not
//! understand — falls back to a built-in list. An answer that names no models
//! is passed on as empty, so the picker can explain it, and is not cached.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use anyhow::Result;
use serde_json::{json, Value};

use crate::models::Model;

#[derive(Debug, Clone, PartialEq, Eq)]
struct AuthStamp {
    len: u64,
    modified: Option<SystemTime>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheKey {
    home: Option<PathBuf>,
    auth_stamp: Option<AuthStamp>,
}

#[derive(Clone)]
struct CachedModels {
    key: CacheKey,
    models: Vec<Model>,
}

enum FetchOutcome {
    Live(Vec<Model>),
    Empty,
    Failed,
}

/// The process-lifetime cache. One lives in `AppState` and is shared with the
/// session manager, so a tab starting and the picker opening agree on the list.
/// Keyed by `(codex_home, auth.json stamp)` so cloud grants arriving or rotating
/// on disk invalidate stale results.
#[derive(Default)]
pub struct Cache {
    models: Mutex<Option<CachedModels>>,
}

impl Cache {
    /// The account's models, fetching once and then reusing the answer.
    /// `refresh` forces a fresh read. A failure to ask yields the built-in
    /// list, with the reason logged. An answer that names no models is passed
    /// on as empty (the picker says so) and is not kept: the next read asks again.
    pub fn get(&self, refresh: bool) -> Vec<Model> {
        let home = default_codex_home();
        self.get_for(home.as_deref(), refresh)
    }

    /// The models available under a specific `CODEX_HOME` (or the default
    /// `~/.codex` when `None`).
    pub fn get_for(&self, codex_home: Option<&Path>, refresh: bool) -> Vec<Model> {
        self.get_with_home(codex_home, refresh, fetch_for)
    }

    fn get_with_home(&self, codex_home: Option<&Path>, refresh: bool, ask: impl FnOnce(Option<&Path>) -> Result<Vec<Model>>) -> Vec<Model> {
        match self.fetch_outcome(codex_home, refresh, ask) {
            FetchOutcome::Live(models) => models,
            FetchOutcome::Empty => Vec::new(),
            FetchOutcome::Failed => fallback(),
        }
    }

    #[cfg(test)]
    fn get_with(&self, refresh: bool, ask: impl FnOnce() -> Result<Vec<Model>>) -> Vec<Model> {
        self.get_with_home(None, refresh, |_| ask())
    }

    fn fetch_outcome(&self, codex_home: Option<&Path>, refresh: bool, ask: impl FnOnce(Option<&Path>) -> Result<Vec<Model>>) -> FetchOutcome {
        let key = cache_key(codex_home);
        if !refresh {
            let cached = self.models.lock().unwrap().clone();
            if let Some(entry) = cached.filter(|entry| entry.key == key) {
                return FetchOutcome::Live(entry.models);
            }
        }
        // The lock is not held across the fetch: it spawns a child and waits.
        let models = match ask(codex_home) {
            Ok(models) if !models.is_empty() => models,
            Ok(_) => {
                log::warn!("codex model/list named no usable models; not caching the empty answer");
                *self.models.lock().unwrap() = None;
                return FetchOutcome::Empty;
            }
            Err(e) => {
                log::warn!("could not read the Codex model list ({e:#}); using the built-in list");
                return FetchOutcome::Failed;
            }
        };
        *self.models.lock().unwrap() = Some(CachedModels { key, models: models.clone() });
        FetchOutcome::Live(models)
    }

    /// The model to run instead of `wanted`, when `wanted` is not one this
    /// account has. `None` means `wanted` is fine (or empty, which lets Codex
    /// pick for itself, or the live catalog could not be queried).
    pub fn substitute_for(&self, wanted: &str) -> Option<Model> {
        let home = default_codex_home();
        self.substitute_for_home(home.as_deref(), wanted)
    }

    /// Like [`Self::substitute_for`], querying `codex_home` so cloud grants and
    /// additional accounts check their own live `model/list`.
    pub fn substitute_for_home(&self, codex_home: Option<&Path>, wanted: &str) -> Option<Model> {
        self.substitute_for_with(codex_home, wanted, fetch_for)
    }

    fn substitute_for_with(&self, codex_home: Option<&Path>, wanted: &str, ask: impl FnOnce(Option<&Path>) -> Result<Vec<Model>>) -> Option<Model> {
        if wanted.is_empty() {
            return None;
        }
        // Only substitute against a live (or cached live) `model/list` answer:
        // a failed query falls back to a static list that can lag newer models
        // and must never downgrade a valid selection.
        let FetchOutcome::Live(models) = self.fetch_outcome(codex_home, false, ask) else {
            return None;
        };
        if models.iter().any(|m| m.id == wanted) {
            return None;
        }
        models.iter().find(|m| m.is_default).or_else(|| models.first()).cloned()
    }
}

fn default_codex_home() -> Option<PathBuf> {
    crate::cloud_grants::codex_home_dir()
}

fn cache_key(codex_home: Option<&Path>) -> CacheKey {
    let auth_path = codex_home
        .map(|dir| dir.join("auth.json"))
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex").join("auth.json")));
    let auth_stamp = auth_path.and_then(|path| fs::metadata(path).ok()).map(|meta| AuthStamp {
        len: meta.len(),
        modified: meta.modified().ok(),
    });
    CacheKey {
        home: codex_home.map(Path::to_path_buf),
        auth_stamp,
    }
}

/// Ask a throwaway `codex app-server` for the list using `codex_home` when
/// provided (a cloud grant's tmpfs dir or an added account's home), else the
/// default `~/.codex`.
fn fetch_for(codex_home: Option<&Path>) -> Result<Vec<Model>> {
    let where_ = super::appserver::Where {
        codex_home,
        cwd: None,
    };
    Ok(parse(&super::appserver::ask(where_, "model/list", json!({}))?))
}

/// A `model/list` result onto our own model shape. Hidden entries are the
/// CLI's own "do not offer this" flag, so they never reach the picker.
pub fn parse(result: &Value) -> Vec<Model> {
    let mut models: Vec<Model> = result["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| !m["hidden"].as_bool().unwrap_or(false))
        .filter_map(|m| {
            let id = m["id"].as_str().filter(|s| !s.is_empty())?.to_string();
            Some(Model {
                label: tidy_label(m["displayName"].as_str().unwrap_or(&id)),
                harness: "codex".into(),
                efforts: m["supportedReasoningEfforts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|e| e["reasoningEffort"].as_str().or_else(|| e.as_str()).map(String::from))
                    .collect(),
                default_effort: m["defaultReasoningEffort"].as_str().map(String::from),
                accepts_images: m["inputModalities"].as_array().map(|a| a.iter().any(|x| x.as_str() == Some("image"))).unwrap_or(false),
                is_default: m["isDefault"].as_bool().unwrap_or(false),
                // A named replacement is how the CLI says "this one is going away".
                upgrade: m["upgrade"].as_str().filter(|s| !s.is_empty()).map(String::from),
                description: m["description"].as_str().filter(|s| !s.is_empty()).map(String::from),
                alias: false,
                resolved: None,
                id,
            })
        })
        .collect();
    // Retiring models stay on the list — a session may still be on one — but
    // below the current ones. The sort is stable, so each group keeps the
    // CLI's own ordering.
    models.sort_by_key(|m| m.upgrade.is_some());
    models
}

/// `GPT-5.6-Sol` → `GPT-5.6 Sol`. The CLI hyphenates the variant onto the
/// version, which reads as one unbroken token in a menu; the hyphen inside the
/// version itself (`GPT-5.6`) has to stay.
pub fn tidy_label(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    chars
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let joins_a_word = *c == '-' && i > 0 && chars[i - 1].is_ascii_digit() && chars.get(i + 1).is_some_and(char::is_ascii_alphabetic);
            if joins_a_word {
                ' '
            } else {
                *c
            }
        })
        .collect()
}

/// A readable name for an id this account's list does not carry, the way
/// the picker names one (`prettyModelId` in `packages/portable`):
/// `gpt-6.2-astra` reads as `GPT-6.2 Astra`. A provider prefix is dropped.
pub fn readable_id(id: &str) -> String {
    let last = id.rsplit('/').next().unwrap_or(id);
    let last = match last.get(..3) {
        Some(head) if head.eq_ignore_ascii_case("gpt") => format!("GPT{}", &last[3..]),
        _ => last.to_string(),
    };
    let chars: Vec<char> = last.chars().collect();
    let mut out = String::with_capacity(last.len());
    for (i, c) in chars.iter().enumerate() {
        let prev = i.checked_sub(1).map(|j| chars[j]);
        if *c == '-' && prev.is_some_and(|p| p.is_ascii_digit()) && chars.get(i + 1).is_some_and(char::is_ascii_alphabetic) {
            out.push(' ');
        } else if c.is_ascii_lowercase() && !prev.is_some_and(|p| p.is_ascii_alphanumeric() || p == '_') {
            out.push(c.to_ascii_uppercase());
        } else {
            out.push(*c);
        }
    }
    out
}

/// The line a tab shows when its model is not on this account and `sub` runs
/// instead. Both are named for a person, never by their raw ids (#1580).
pub fn substitution_notice(wanted: &str, sub: &Model) -> String {
    format!("{} is not available on this account; using {}.", readable_id(wanted), sub.label)
}

/// What to offer when the CLI cannot be asked. Deliberately the models a
/// ChatGPT account could run when this was written — never a family alias like
/// `gpt-5.6`, which the API rejects outright.
pub fn fallback() -> Vec<Model> {
    let full = ["low", "medium", "high", "xhigh", "max"];
    let short = ["low", "medium", "high", "xhigh"];
    let m = |id: &str, label: &str, efforts: &[&str], default_effort: &str, is_default: bool| Model {
        id: id.into(),
        label: label.into(),
        harness: "codex".into(),
        efforts: efforts.iter().map(|e| e.to_string()).collect(),
        default_effort: Some(default_effort.into()),
        accepts_images: true,
        is_default,
        upgrade: None,
        description: None,
        alias: false,
        resolved: None,
    };
    vec![
        m("gpt-5.6-sol", "GPT-5.6 Sol", &full, "low", true),
        m("gpt-5.6-terra", "GPT-5.6 Terra", &full, "medium", false),
        m("gpt-5.6-luna", "GPT-5.6 Luna", &full, "medium", false),
        m("gpt-5.5", "GPT-5.5", &short, "medium", false),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A verbatim `model/list` result from codex-cli 0.152.
    const CAPTURE: &str = include_str!("fixtures/model_list.json");

    fn captured() -> Vec<Model> {
        parse(&serde_json::from_str::<Value>(CAPTURE).unwrap())
    }

    #[test]
    fn maps_the_captured_list() {
        let models = captured();
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        // Current models first, in the CLI's order; the two being retired last.
        assert_eq!(ids, vec!["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.4-mini"]);
        assert!(models.iter().all(|m| m.harness == "codex"));
    }

    #[test]
    fn sol_is_the_default_and_reaches_ultra() {
        let models = captured();
        let sol = models.iter().find(|m| m.id == "gpt-5.6-sol").unwrap();
        assert!(sol.is_default);
        assert!(models.iter().filter(|m| m.is_default).count() == 1);
        assert_eq!(sol.efforts, vec!["low", "medium", "high", "xhigh", "max", "ultra"]);
        assert_eq!(sol.default_effort.as_deref(), Some("low"));
        assert!(sol.accepts_images);
        assert_eq!(sol.upgrade, None);
        // gpt-5.5 stops short of the newer efforts.
        let older = models.iter().find(|m| m.id == "gpt-5.5").unwrap();
        assert_eq!(older.efforts, vec!["low", "medium", "high", "xhigh"]);
    }

    #[test]
    fn a_retiring_model_names_its_replacement() {
        let models = captured();
        let old = models.iter().find(|m| m.id == "gpt-5.4").unwrap();
        assert_eq!(old.upgrade.as_deref(), Some("gpt-5.6-terra"));
        assert_eq!(old.label, "GPT-5.4");
        // A text-only model is marked as such.
        let spark = models.iter().find(|m| m.id == "gpt-5.3-codex-spark").unwrap();
        assert!(!spark.accepts_images);
    }

    #[test]
    fn labels_lose_the_variant_hyphen_but_keep_the_version() {
        assert_eq!(tidy_label("GPT-5.6-Sol"), "GPT-5.6 Sol");
        assert_eq!(tidy_label("GPT-5.5"), "GPT-5.5");
        assert_eq!(tidy_label("GPT-5.4-Mini"), "GPT-5.4 Mini");
        assert_eq!(tidy_label("GPT-5.3-Codex-Spark"), "GPT-5.3 Codex-Spark");
        let models = captured();
        let labels: Vec<&str> = models.iter().map(|m| m.label.as_str()).collect();
        assert!(labels.contains(&"GPT-5.6 Sol") && labels.contains(&"GPT-5.6 Terra") && labels.contains(&"GPT-5.6 Luna"));
    }

    #[test]
    fn hidden_entries_and_nameless_ones_are_dropped() {
        let raw = json!({"data": [
            {"id": "gpt-shown", "displayName": "GPT-Shown", "hidden": false, "supportedReasoningEfforts": [{"reasoningEffort": "low"}], "inputModalities": ["text"]},
            {"id": "gpt-hidden", "displayName": "GPT-Hidden", "hidden": true, "supportedReasoningEfforts": [], "inputModalities": ["text"]},
            {"id": "", "displayName": "Nameless", "hidden": false}
        ]});
        let ids: Vec<String> = parse(&raw).into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec!["gpt-shown"]);
    }

    #[test]
    fn a_shape_we_do_not_understand_maps_to_nothing() {
        assert!(parse(&json!({})).is_empty());
        assert!(parse(&json!({"data": "nonsense"})).is_empty());
    }

    #[test]
    fn the_fallback_never_names_a_family_alias() {
        let models = fallback();
        assert!(models.iter().all(|m| m.id != "gpt-5.6" && m.id != "gpt-5.6-codex"));
        assert_eq!(models.iter().filter(|m| m.is_default).map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["gpt-5.6-sol"]);
        assert!(models.iter().all(|m| !m.efforts.is_empty() && m.default_effort.is_some()));
    }

    #[test]
    fn a_known_id_needs_no_substitute() {
        let cache = Cache {
            models: Mutex::new(Some(CachedModels {
                key: cache_key(None),
                models: fallback(),
            })),
        };
        assert!(cache.substitute_for_with(None, "gpt-5.6-sol", |_| panic!("cached")).is_none());
        assert!(cache.substitute_for_with(None, "", |_| panic!("empty")).is_none());
        let sub = cache.substitute_for_with(None, "gpt-5.6", |_| panic!("cached")).expect("a stale id is substituted");
        assert_eq!(sub.id, "gpt-5.6-sol");
    }

    #[test]
    fn failed_fetch_never_substitutes_newer_models() {
        let cache = Cache::default();
        assert!(cache.substitute_for_with(None, "gpt-6.3-astra", |_| Err(anyhow::anyhow!("no codex"))).is_none());
        assert!(cache.substitute_for_with(None, "gpt-6.3-astra", |_| Ok(Vec::new())).is_none());
    }

    #[test]
    fn cache_invalidates_when_codex_home_or_auth_changes() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        fs::write(dir_a.path().join("auth.json"), r#"{"tokens":{"access_token":"a"}}"#).unwrap();
        fs::write(dir_b.path().join("auth.json"), r#"{"tokens":{"access_token":"b"}}"#).unwrap();

        let cache = Cache::default();
        let mut calls = 0usize;
        let sol_only = vec![fallback().remove(0)];
        let astra = vec![Model { id: "gpt-6.3-astra".into(), label: "GPT-6.3 Astra".into(), ..fallback().remove(0) }];

        // First query under dir_a caches sol_only.
        let got = cache.get_with_home(Some(dir_a.path()), false, |home| {
            calls += 1;
            assert_eq!(home, Some(dir_a.path()));
            Ok(sol_only.clone())
        });
        assert_eq!(got[0].id, "gpt-5.6-sol");
        assert_eq!(calls, 1);

        // Same dir_a & unchanged auth.json hits cache.
        let got_cached = cache.get_with_home(Some(dir_a.path()), false, |_| panic!("should use cache"));
        assert_eq!(got_cached[0].id, "gpt-5.6-sol");

        // Switching to dir_b invalidates and fetches fresh models.
        let got_b = cache.get_with_home(Some(dir_b.path()), false, |home| {
            calls += 1;
            assert_eq!(home, Some(dir_b.path()));
            Ok(astra.clone())
        });
        assert_eq!(got_b[0].id, "gpt-6.3-astra");
        assert_eq!(calls, 2);

        // Rewriting dir_b's auth.json (different length) invalidates the cache.
        fs::write(dir_b.path().join("auth.json"), r#"{"tokens":{"access_token":"b-rotated-token"}}"#).unwrap();
        let got_rotated = cache.get_with_home(Some(dir_b.path()), false, |_| {
            calls += 1;
            Ok(sol_only.clone())
        });
        assert_eq!(got_rotated[0].id, "gpt-5.6-sol");
        assert_eq!(calls, 3);
    }

    #[test]
    fn substitute_for_home_replaces_inaccessible_model_using_live_list() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("auth.json"), r#"{"tokens":{"access_token":"cloud"}}"#).unwrap();
        let cache = Cache::default();
        let sub = cache
            .substitute_for_with(Some(dir.path()), "gpt-6.3-astra", |home| {
                assert_eq!(home, Some(dir.path()));
                Ok(captured())
            })
            .expect("gpt-6.3-astra is absent from captured live list");
        assert_eq!(sub.id, "gpt-5.6-sol");
        assert!(cache.substitute_for_with(Some(dir.path()), "gpt-5.6-sol", |_| panic!("cached")).is_none());
    }

    #[test]
    fn an_empty_answer_is_passed_on_and_not_kept() {
        let cache = Cache::default();
        assert!(cache.get_with(false, || Ok(Vec::new())).is_empty());
        assert!(cache.models.lock().unwrap().is_none(), "an empty answer is not final");
        // The next read asks again, and a real answer then sticks.
        let got = cache.get_with(false, || Ok(fallback()));
        assert_eq!(got.len(), fallback().len());
        assert!(cache.get_with(false, || panic!("cached")).len() == got.len());
        // A refresh that comes back empty clears what was kept.
        assert!(cache.get_with(true, || Ok(Vec::new())).is_empty());
        assert!(cache.models.lock().unwrap().is_none());
    }

    #[test]
    fn a_failed_ask_still_falls_back() {
        let cache = Cache::default();
        assert!(!cache.get_with(false, || Err(anyhow::anyhow!("no codex"))).is_empty());
    }

    #[test]
    fn a_missing_id_reads_like_a_label() {
        assert_eq!(readable_id("gpt-6.2-astra"), "GPT-6.2 Astra");
        assert_eq!(readable_id("gpt-5.5"), "GPT-5.5");
        assert_eq!(readable_id("gpt-5.3-codex-spark"), "GPT-5.3 Codex-Spark");
        assert_eq!(readable_id("openai/gpt-5.6-sol"), "GPT-5.6 Sol");
        assert_eq!(readable_id("o3"), "O3");
    }

    #[test]
    fn the_substitution_notice_names_both_models_for_a_person() {
        let sol = Model { label: "GPT-6.1 Sol".into(), ..fallback().remove(0) };
        assert_eq!(substitution_notice("gpt-6.2-astra", &sol), "GPT-6.2 Astra is not available on this account; using GPT-6.1 Sol.");
    }
}
