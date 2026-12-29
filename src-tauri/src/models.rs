//! The model list per harness, one source for ids, labels, efforts and
//! defaults.
//!
//! Claude and Codex are read from their CLIs: which models an account may
//! run, and what a family alias like `opus` runs today, is decided there and
//! not by us (see `harness::claude::models` and `harness::codex::models`).
//! Antigravity is read from `agy acp` when it is signed in (see
//! `structured_chat::acp::discovery::read_for_pickers`). All are spliced in by
//! the `list_models` command. The Claude and Antigravity entries here are only
//! what is offered when the CLI cannot be asked.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub id: String,
    pub label: String,
    pub harness: String,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
    pub accepts_images: bool,
    pub is_default: bool,
    /// The model that replaces this one, when the provider says it is being
    /// retired. Still offered, but marked as on its way out.
    pub upgrade: Option<String>,
    /// The provider's own one-line description, when it gives one.
    pub description: Option<String>,
    /// A family alias (`opus`): a session on it follows the latest release
    /// instead of staying on one version.
    #[serde(default)]
    pub alias: bool,
    /// The full model id an alias runs now, as the CLI on this machine
    /// reports it. `None` for a pinned version, and for an alias when the CLI
    /// could not be asked: we do not guess.
    #[serde(default)]
    pub resolved: Option<String>,
}

fn m(harness: &str, id: &str, label: &str, efforts: &[&str], default_effort: Option<&str>, is_default: bool) -> Model {
    Model {
        id: id.into(),
        label: label.into(),
        harness: harness.into(),
        efforts: efforts.iter().map(|e| e.to_string()).collect(),
        default_effort: default_effort.map(String::from),
        accepts_images: true,
        is_default,
        upgrade: None,
        description: None,
        alias: false,
        resolved: None,
    }
}

/// What each Claude alias ran when this list was written, read from the CLI
/// itself (claude 2.1.358) rather than assumed. Used only when the CLI cannot
/// be asked: the versions are offered pinned under their own ids, which stay
/// true whatever the aliases move to, and the aliases are offered without a
/// version. A new release means changing the id here and adding its price in
/// `stats::pricing`; tests fail until both are done.
pub const CLAUDE_ALIASES: &[(&str, &str)] = &[
    ("fable", "claude-fable-5-2"),
    ("opus", "claude-opus-5-6"),
    ("sonnet", "claude-sonnet-5-6"),
    ("haiku", "claude-haiku-5-5"),
];

/// `claude-opus-5-5` → `Opus 5.5`, `claude-haiku-4-5-20251001` → `Haiku 4.5`:
/// how a full Claude model id reads in a menu. `None` for anything that is not
/// shaped like one.
pub fn claude_label(id: &str) -> Option<String> {
    let mut parts = id.strip_prefix("claude-")?.split('-');
    let family = parts.next().filter(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_alphabetic()))?;
    // A date stamp is not part of the version.
    let version: Vec<&str> = parts.take_while(|p| p.len() <= 2 && p.chars().all(|c| c.is_ascii_digit())).collect();
    if version.is_empty() {
        return None;
    }
    let mut name = family.to_string();
    name[..1].make_ascii_uppercase();
    Some(format!("{name} {}", version.join(".")))
}

/// `opus` → `Opus`: how a family alias reads. The version it runs is kept
/// apart, in `resolved`.
pub fn family_label(alias: &str) -> String {
    let mut name = alias.to_string();
    if let Some(first) = name.get_mut(..1) {
        first.make_ascii_uppercase();
    }
    name
}

/// The Claude models to offer when the CLI cannot be asked: each alias with no
/// claim about what it runs, then the versions known when this was written,
/// pinned.
pub fn claude_fallback() -> Vec<Model> {
    let efforts = ["low", "medium", "high", "xhigh", "max"];
    let mut out: Vec<Model> = CLAUDE_ALIASES
        .iter()
        .map(|(alias, _)| Model { alias: true, ..m("claude", alias, &family_label(alias), &efforts, Some("high"), *alias == "opus") })
        .collect();
    out.extend(CLAUDE_ALIASES.iter().map(|(_, runs)| {
        m("claude", runs, &claude_label(runs).unwrap_or_else(|| runs.to_string()), &efforts, Some("high"), false)
    }));
    out
}

/// Every model we know statically, hidden harnesses included. Codex is absent
/// by design.
pub fn catalog() -> Vec<Model> {
    let mut out = claude_fallback();
    let agy_efforts = ["low", "medium", "high", "xhigh"];
    out.extend([
        // Google Antigravity, as `agy` 1.6.1 lists its Gemini models: only until this machine's own `agy acp` has answered.
        m("antigravity", "gemini-4-neon", "Gemini 4 Neon", &agy_efforts, Some("high"), true),
        m("antigravity", "gemini-4-carbon", "Gemini 4 Carbon", &agy_efforts[..3], Some("high"), false),
        m("antigravity", "gemini-helium", "Gemini Helium", &agy_efforts, Some("high"), false),
        m("antigravity", "gemini-4-hydrogen", "Gemini 4 Hydrogen", &agy_efforts, Some("high"), false),
        // Cursor
        m("cursor", "auto", "Auto", &[], None, true),
        m("cursor", "sonnet-4.5", "Sonnet 4.5", &[], None, false),
        m("cursor", "sonnet-4.5-thinking", "Sonnet 4.5 Thinking", &[], None, false),
        m("cursor", "opus-4.5", "Opus 4.5", &[], None, false),
        m("cursor", "gpt-5", "GPT-5", &[], None, false),
        // OpenCode (OpenRouter + 235+ providers; live configured models spliced in `offered`)
        m("opencode", "", "Default", &[], None, true),
        m("opencode", "openrouter/deepseek/deepseek-v4", "DeepSeek V4 (OpenRouter)", &[], None, false),
        m("opencode", "anthropic/claude-sonnet-4-5", "Claude Sonnet 4.5", &[], None, false),
        m("opencode", "anthropic/claude-opus-4-5", "Claude Opus 4.5", &[], None, false),
        m("opencode", "openai/gpt-5", "GPT-5", &[], None, false),
        // Pi & omp (OpenRouter + multi-provider)
        m("pi", "", "Default", &["low", "medium", "high"], None, true),
        m("omp", "", "Default", &["low", "medium", "high"], None, true),
        // Grok Build
        m("grok", "grok-4", "Grok 4", &["low", "medium", "high"], Some("high"), true),
        m("grok", "grok-code-fast-1", "Grok Code Fast 1", &[], None, false),
        // Gemini CLI
        m("gemini", "gemini-2.5-pro", "Gemini 2.5 Pro", &["low", "medium", "high"], Some("high"), true),
        m("gemini", "gemini-2.5-flash", "Gemini 2.5 Flash", &[], None, false),
        // Tier-1 ACP harnesses (live models discovered dynamically via ACP `configOptions`)
        m("copilot", "", "Default", &[], None, true),
        m("kiro", "", "Default", &[], None, true),
        m("hermes", "", "Default", &["low", "medium", "high"], None, true),
        m("goose", "", "Default", &[], None, true),
        m("cline", "", "Default", &["low", "medium", "high"], None, true),
        m("devin", "", "Default", &["low", "medium", "high"], None, true),
        m("kimi", "", "Default", &["low", "medium", "high"], None, true),
        m("kilo", "", "Default", &["low", "medium", "high"], None, true),
        m("qwen", "", "Default", &["low", "medium", "high"], None, true),
        m("droid", "", "Default", &["low", "medium", "high"], None, true),
        m("auggie", "", "Default", &[], None, true),
        m("mimo", "", "Default", &["low", "medium", "high"], None, true),
        m("codebuddy", "", "Default", &[], None, true),
        m("dsh", "", "Default", &["low", "medium", "high"], None, true),
        m("fx", "", "Default", &["low", "medium", "high"], None, true),
    ]);
    out
}

fn from_discovered(harness: &str, items: Vec<crate::structured_chat::provider::DiscoveredModel>) -> Vec<Model> {
    // The first stands in only when the agent names no current model.
    let named = items.iter().any(|d| d.is_default);
    items
        .into_iter()
        .enumerate()
        .map(|(idx, d)| Model {
            id: d.id,
            label: d.label,
            harness: harness.to_string(),
            efforts: d.efforts,
            default_effort: d.default_effort,
            accepts_images: true,
            is_default: d.is_default || (!named && idx == 0),
            upgrade: None,
            description: d.description,
            alias: false,
            resolved: None,
        })
        .collect()
}

/// The list the pickers see: Claude's models first, then Codex, then Antigravity
/// (live discovered models when cached, otherwise fallback), OpenCode (with
/// OpenRouter & configured providers), and all other Multi-harness providers.
pub fn offered(claude: Vec<Model>, codex: Vec<Model>) -> Vec<Model> {
    let mut out = if claude.is_empty() { claude_fallback() } else { claude };
    out.extend(codex);

    let agy_live = crate::structured_chat::acp::cached_models(
        &crate::structured_chat::provider::ProviderKind::Antigravity,
    );
    let has_agy_live = !agy_live.is_empty();
    if has_agy_live {
        out.extend(from_discovered("antigravity", agy_live));
    }

    out.extend(catalog().into_iter().filter(|m| {
        m.harness != "claude"
            && m.harness != "opencode"
            && !(has_agy_live && m.harness == "antigravity")
    }));
    let experimental = crate::store::settings::load().experimental;
    if crate::harness::visible_with("opencode", &experimental) {
        let oc_live = crate::structured_chat::acp::cached_models(
            &crate::structured_chat::provider::ProviderKind::OpenCode,
        );
        out.extend(opencode(crate::harness::opencode::manage::picker_models(), oc_live));
    }
    out.retain(|m| crate::harness::visible_with(&m.harness, &experimental));
    out
}

/// OpenCode's picker (PRO-157): merges user-configured models from Settings →
/// Agents with live ACP-discovered models when cached (deduped cleanly,
/// enriching matching configured models with discovered effort levels). With
/// neither available there is one Default entry, leaving the choice to OpenCode.
fn opencode(
    added: Vec<crate::harness::opencode::manage::PickerModel>,
    live: Vec<crate::structured_chat::provider::DiscoveredModel>,
) -> Vec<Model> {
    if added.is_empty() && live.is_empty() {
        return vec![m("opencode", "", "Default", &[], None, true)];
    }
    let live_by_id: std::collections::HashMap<
        &str,
        &crate::structured_chat::provider::DiscoveredModel,
    > = live.iter().map(|d| (d.id.as_str(), d)).collect();
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for model in added {
        if !seen.insert(model.id.clone()) {
            continue;
        }
        let discovered = live_by_id.get(model.id.as_str()).copied();
        let is_default = out.is_empty();
        out.push(Model {
            description: Some(model.provider_name),
            efforts: discovered.map(|d| d.efforts.clone()).unwrap_or_default(),
            default_effort: discovered.and_then(|d| d.default_effort.clone()),
            ..m("opencode", &model.id, &model.name, &[], None, is_default)
        });
    }
    let live_has_default = out.is_empty() && live.iter().any(|d| d.is_default);
    let mut has_default = !out.is_empty();
    for d in live {
        if !seen.insert(d.id.clone()) {
            continue;
        }
        let is_default = !has_default && (d.is_default || !live_has_default);
        if is_default {
            has_default = true;
        }
        out.push(Model {
            id: d.id,
            label: d.label,
            harness: "opencode".to_string(),
            efforts: d.efforts,
            default_effort: d.default_effort,
            accepts_images: true,
            is_default,
            upgrade: None,
            description: d.description,
            alias: false,
            resolved: None,
        });
    }
    out
}

/// [`offered`], asking each agent in turn: for a phone's picker, which the
/// runtime answers off the desktop's thread pool. `refresh` re-reads both lists.
pub fn list(codex: &crate::harness::codex::models::Cache, refresh: bool) -> Vec<Model> {
    crate::structured_chat::acp::read_for_pickers();
    offered(crate::harness::claude::models::get(refresh), codex.get(refresh))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_built_in_claude_list_offers_each_alias_and_each_version_pinned() {
        let claude = claude_fallback();
        let (aliases, pinned): (Vec<&Model>, Vec<&Model>) = claude.iter().partition(|m| m.alias);
        // The ids stored on existing tabs are still offered.
        assert_eq!(aliases.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["fable", "opus", "sonnet", "haiku"]);
        assert_eq!(aliases.iter().map(|m| m.label.as_str()).collect::<Vec<_>>(), vec!["Fable", "Opus", "Sonnet", "Haiku"]);
        // Without the CLI, an alias makes no claim about its version.
        assert!(aliases.iter().all(|m| m.resolved.is_none()));
        assert_eq!(claude.iter().filter(|m| m.is_default).map(|m| m.id.as_str()).collect::<Vec<_>>(), vec!["opus"]);
        // Each pinned entry is named after its own id, so the two cannot disagree.
        for (model, (alias, runs)) in pinned.iter().zip(CLAUDE_ALIASES) {
            assert_eq!(model.id, *runs);
            assert_eq!(Some(model.label.clone()), claude_label(runs));
            assert!(runs.contains(alias), "{runs} is not a {alias} model");
        }
        // What the menu reads today. A release changes this line and the table together.
        assert_eq!(pinned.iter().map(|m| m.label.as_str()).collect::<Vec<_>>(), vec!["Fable 5.2", "Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    }

    #[test]
    fn a_full_claude_id_reads_as_family_and_version() {
        assert_eq!(claude_label("claude-opus-5-5").as_deref(), Some("Opus 5.5"));
        assert_eq!(claude_label("claude-opus-5").as_deref(), Some("Opus 5"));
        assert_eq!(claude_label("claude-haiku-4-5-20251001").as_deref(), Some("Haiku 4.5"));
        assert_eq!(claude_label("opus"), None);
        assert_eq!(claude_label("gpt-5.6-sol"), None);
    }

    #[test]
    fn opencode_offers_the_models_added_in_settings() {
        use crate::harness::opencode::manage::PickerModel;
        use crate::structured_chat::provider::DiscoveredModel;

        let none = opencode(Vec::new(), Vec::new());
        assert_eq!(none.iter().map(|m| (m.id.as_str(), m.is_default)).collect::<Vec<_>>(), vec![("", true)]);

        let added = opencode(
            vec![
                PickerModel { id: "openrouter/deepseek/deepseek-v4".into(), provider: "openrouter".into(), provider_name: "OpenRouter".into(), model: "deepseek/deepseek-v4".into(), name: "DeepSeek V4".into() },
                PickerModel { id: "anthropic/claude-opus-4-5".into(), provider: "anthropic".into(), provider_name: "Anthropic".into(), model: "claude-opus-4-5".into(), name: "Claude Opus 4.5".into() },
            ],
            Vec::new(),
        );
        assert_eq!(added.iter().map(|m| (m.id.as_str(), m.label.as_str(), m.is_default)).collect::<Vec<_>>(),
            vec![("openrouter/deepseek/deepseek-v4", "DeepSeek V4", true), ("anthropic/claude-opus-4-5", "Claude Opus 4.5", false)]);
        assert_eq!(added[1].description.as_deref(), Some("Anthropic"));
        assert!(added.iter().all(|m| m.harness == "opencode"));

        // Merging live ACP models dedupes by ID, enriches matching configured models with efforts,
        // and appends newly discovered live models without duplicates.
        let merged = opencode(
            vec![
                PickerModel { id: "anthropic/claude-opus-4-5".into(), provider: "anthropic".into(), provider_name: "Anthropic".into(), model: "claude-opus-4-5".into(), name: "Claude Opus 4.5".into() },
            ],
            vec![
                DiscoveredModel {
                    id: "anthropic/claude-opus-4-5".into(),
                    label: "Claude Opus 4.5 (Live)".into(),
                    description: None,
                    efforts: vec!["low".into(), "medium".into(), "high".into()],
                    default_effort: Some("high".into()),
                    is_default: true,
                },
                DiscoveredModel {
                    id: "local-vllm/qwen2.5-coder-32b".into(),
                    label: "Qwen 2.5 Coder 32B".into(),
                    description: Some("Local vLLM".into()),
                    efforts: vec![],
                    default_effort: None,
                    is_default: false,
                },
            ],
        );
        assert_eq!(
            merged.iter().map(|m| (m.id.as_str(), m.label.as_str(), m.is_default)).collect::<Vec<_>>(),
            vec![
                ("anthropic/claude-opus-4-5", "Claude Opus 4.5", true),
                ("local-vllm/qwen2.5-coder-32b", "Qwen 2.5 Coder 32B", false),
            ]
        );
        assert_eq!(merged[0].efforts, vec!["low", "medium", "high"]);
        assert_eq!(merged[0].default_effort.as_deref(), Some("high"));
        assert_eq!(merged[0].description.as_deref(), Some("Anthropic"));
        assert_eq!(merged[1].description.as_deref(), Some("Local vLLM"));

        // Live ACP models alone (when no settings whitelist exists) are offered directly.
        let live_only = opencode(
            Vec::new(),
            vec![
                DiscoveredModel { id: "openai/gpt-5".into(), label: "GPT-5".into(), description: None, efforts: vec!["medium".into(), "high".into()], default_effort: Some("medium".into()), is_default: false },
                DiscoveredModel { id: "anthropic/claude-sonnet-4-5".into(), label: "Claude Sonnet 4.5".into(), description: None, efforts: vec![], default_effort: None, is_default: true },
            ],
        );
        assert_eq!(
            live_only.iter().map(|m| (m.id.as_str(), m.is_default)).collect::<Vec<_>>(),
            vec![("openai/gpt-5", false), ("anthropic/claude-sonnet-4-5", true)]
        );
    }

    #[test]
    fn multi_harness_catalog_includes_antigravity_neon_and_all_primary_harnesses() {
        let offered = offered(Vec::new(), vec![m("codex", "gpt-5.6-codex", "GPT-5.6 Codex", &[], None, true)]);
        assert_eq!(offered.first().map(|m| m.harness.as_str()), Some("claude"));
        assert!(offered.iter().any(|m| m.harness == "codex"));
        assert!(offered.iter().any(|m| m.harness == "antigravity" && m.id == "gemini-4-neon"));
        assert!(offered.iter().any(|m| m.harness == "opencode"));
        assert!(offered.iter().any(|m| m.harness == "cursor"));
        assert!(offered.iter().any(|m| m.harness == "pi"));
        assert!(offered.iter().any(|m| m.harness == "grok"));
        assert!(offered.iter().any(|m| m.harness == "gemini"));
        assert!(offered.iter().any(|m| m.harness == "copilot"));
    }

    #[test]
    fn an_empty_codex_answer_stays_empty_while_claude_keeps_its_fallback() {
        let offered = offered(Vec::new(), Vec::new());
        assert!(offered.iter().all(|m| m.harness != "codex"), "no Codex model is invented");
        assert!(offered.iter().any(|m| m.harness == "claude"));
    }
}
