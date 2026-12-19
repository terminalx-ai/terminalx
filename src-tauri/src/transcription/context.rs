//! Ephemeral per-recording context. Never read secret/ignored files or provider logs.
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, atomic::{AtomicBool, Ordering}};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};

use super::personalization::{self, Personalization};

static SYMBOL_DECL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^[ \t]*(?:(?:pub(?:\([^)]*\))?|export(?:\s+default)?|declare|abstract|final|static|override|open|internal|private|public|async|unsafe|const|let)\s+){0,4}(?:fn|struct|enum|trait|type|mod|function|class|interface|protocol|actor|def|func|fun)\s+([A-Za-z_][A-Za-z0-9_]{4,63})\b",
    )
    .unwrap()
});

static TS_CONST_DECL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?m)^[ \t]*export\s+(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]{4,63})\b",
    )
    .unwrap()
});

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ContextRequest {
    pub target: String,
    pub window: Option<String>,
    pub project: Option<String>,
    pub remote: bool,
    pub sensitive: bool,
    pub coding: bool,
    pub project_terms: Vec<String>,
    pub project_symbols: Vec<String>,
    pub session: Vec<String>,
    pub terminal: Vec<String>,
    pub composer: String,
}

#[derive(Clone, Default)]
pub struct RunContext {
    pub data: Personalization,
    pub project: Option<String>,
    pub window: Option<String>,
    pub bias: Vec<String>,
    pub repair_terms: Vec<String>,
    pub target: String,
    pub suppressed: bool,
    pub cancelled: Arc<AtomicBool>,
}

fn sanitize_window_label(label: Option<&str>) -> Option<String> {
    let trimmed = label?.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    Some(trimmed.to_string())
}

impl RunContext {
    pub fn prepare(request: ContextRequest) -> Self {
        Self::from_data(personalization::load().unwrap_or_default(), request)
    }

    fn from_data(mut data: Personalization, request: ContextRequest) -> Self {
        let window = sanitize_window_label(request.window.as_deref());
        let suppressed = request.sensitive
            || data.options.sensitive_targets.contains(&request.target)
            || personalization::is_sensitive(&request.composer)
            || request
                .terminal
                .iter()
                .any(|s| personalization::is_sensitive(s));
        if suppressed {
            return Self {
                window,
                target: request.target,
                suppressed: true,
                ..Self::default()
            };
        }
        if !request.coding {
            data.options.code = false;
        }
        let mut sources = Vec::new();
        let mut repair_terms = Vec::new();
        if data.options.context && (!request.remote || data.options.remote_context) {
            // Unstructured drafts/terminal screens can contain pasted ignored-file
            // contents. They may promote already known names, never introduce
            // arbitrary new words into a prompt. File names, harvested symbols,
            // and named tools are supplied separately with strict secret filtering.
            let mut trusted = Vec::new();
            for (enabled, source) in [
                (data.options.session, &request.session),
                (data.options.project && data.options.project_symbols, &request.project_symbols),
                (data.options.project, &request.project_terms),
            ] {
                if enabled {
                    trusted.extend(
                        source
                            .iter()
                            .take(128)
                            .filter(|s| s.len() <= 512 && !personalization::is_sensitive(s))
                            .cloned(),
                    );
                }
            }
            if data.options.identifier_repair {
                let mut seen_repair = HashSet::new();
                for term in request
                    .project_symbols
                    .iter()
                    .take(128)
                    .filter(|_| data.options.project && data.options.project_symbols)
                    .chain(
                        request
                            .project_terms
                            .iter()
                            .take(128)
                            .filter(|_| data.options.project),
                    )
                {
                    if term.len() <= 256
                        && !personalization::is_sensitive(term)
                        && seen_repair.insert(term.to_ascii_lowercase())
                    {
                        repair_terms.push(term.clone());
                    }
                }
            }
            let mut known: HashSet<String> =
                trusted.iter().map(|s| s.to_lowercase()).collect();
            for term in trusted
                .iter()
                .chain(personalization::compile(&data, request.project.as_deref(), &[]).iter())
            {
                known.insert(term.to_lowercase());
                if let Some(name) = Path::new(term).file_name().and_then(|s| s.to_str()) {
                    known.insert(name.to_lowercase());
                }
                if let Some(stem) = Path::new(term).file_stem().and_then(|s| s.to_str()) {
                    known.insert(stem.to_lowercase());
                }
            }
            let mut nearby = Vec::new();
            if data.options.composer {
                nearby.push(request.composer.clone());
            }
            if data.options.terminal {
                nearby.extend(request.terminal.iter().take(128).cloned());
            }
            sources.extend(
                personalization::compile(&data, request.project.as_deref(), &nearby)
                    .into_iter()
                    .filter(|term| known.contains(&term.to_lowercase())),
            );
            sources.extend(trusted);
        }
        let bias = personalization::compile(&data, request.project.as_deref(), &sources);
        Self {
            data,
            project: request.project,
            window,
            bias,
            repair_terms,
            target: request.target,
            suppressed: false,
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn cancel(&self) { self.cancelled.store(true, Ordering::Relaxed); }
    pub fn is_cancelled(&self) -> bool { self.cancelled.load(Ordering::Relaxed) }

    pub fn finalize(&self, raw: &str, engine: &str, noise: &super::noise::NoiseResult) -> String {
        let bias = if engine == "apple" || engine.starts_with("whisper-") { &self.bias[..] } else { &[] };
        let repair = if self.data.options.identifier_repair { &self.repair_terms[..] } else { &[] };
        noise.apply(personalization::process_with_repair(raw, &self.data, self.project.as_deref(), bias, repair))
    }

    pub fn process(&self, raw: &str, app: &AppHandle, engine: &str, diagnostic: bool) -> String {
        let status = if self.data.options.noise_guard { super::noise::NoiseStatus::Unsupported }
            else { super::noise::NoiseStatus::Disabled };
        self.process_with_noise(raw, app, engine, diagnostic, &super::noise::NoiseResult::new(status))
    }

    pub fn process_with_noise(&self, raw: &str, app: &AppHandle, engine: &str, diagnostic: bool,
        noise: &super::noise::NoiseResult) -> String {
        let bias = if engine == "apple" || engine.starts_with("whisper-") { &self.bias[..] } else { &[] };
        let diagnostic_terms = if !bias.is_empty() {
            bias
        } else if self.data.options.identifier_repair {
            &self.repair_terms[..self.repair_terms.len().min(32)]
        } else {
            &[]
        };
        let final_text = self.finalize(raw, engine, noise);
        if diagnostic && self.target == "transcription-test" && !self.suppressed && !self.is_cancelled() {
            #[derive(Clone, Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Diagnostic<'a> {
                target: &'a str,
                raw: &'a str,
                final_text: &'a str,
                bias_terms: &'a [String],
                engine: &'a str,
                noise: &'a super::noise::NoiseResult,
            }
            let _ = app.emit("transcription_diagnostic", Diagnostic {
                target: &self.target, raw, final_text: &final_text, bias_terms: diagnostic_terms, engine, noise,
            });
        }
        final_text
    }

}

/// Called ahead of recording, off the UI thread. Names only, no file contents,
/// no symlinks, hidden files, ignored entries or unbounded repository walk.
pub fn project_terms(root: &Path) -> Vec<String> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(40);
    let mut terms = Vec::new();
    for entry in ignore::WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(6))
        .filter_entry(|e| {
            !matches!(
                e.file_name().to_str(),
                Some("node_modules" | "target" | ".git" | ".raccoon")
            )
        })
        .build()
        .flatten()
    {
        if terms.len() >= 128 || std::time::Instant::now() >= deadline {
            break;
        }
        if entry
            .file_type()
            .is_some_and(|t| t.is_file() && !t.is_symlink())
        {
            if let Ok(path) = entry.path().strip_prefix(root) {
                let name = path.to_string_lossy().to_string();
                if !personalization::is_sensitive(&name) {
                    terms.push(name);
                }
            }
        }
    }
    terms.sort();
    terms
}

const SYMBOL_WALK_BUDGET: Duration = Duration::from_millis(50);
const SYMBOL_MAX_CANDIDATE_FILES: usize = 128;
const SYMBOL_MAX_FILES_READ: usize = 32;
const SYMBOL_MAX_BYTES_PER_FILE: usize = 16_384;
const SYMBOL_MAX_TOTAL_BYTES: usize = 262_144;
const SYMBOL_MAX_RESULTS: usize = 128;

fn is_harvestable_source_file(rel_path: &Path) -> bool {
    let rel_str = rel_path.to_string_lossy();
    let lower = rel_str.to_ascii_lowercase();
    if personalization::is_sensitive(&rel_str)
        || [
            ".env",
            "secret",
            "credential",
            "password",
            "passwd",
            "token",
            "private",
            "keychain",
            "id_rsa",
            ".pem",
            ".key",
            ".p12",
            ".pfx",
        ]
        .iter()
        .any(|marker| lower.contains(marker))
    {
        return false;
    }
    rel_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "swift" | "kt"
                    | "java" | "c" | "cc" | "cpp" | "h" | "hpp" | "rb" | "cs"
            )
        })
}

fn is_valid_harvested_symbol(ident: &str) -> bool {
    if !(5..=64).contains(&ident.len()) || personalization::is_sensitive(ident) {
        return false;
    }
    let lower = ident.to_ascii_lowercase();
    if ["secret", "password", "passwd", "token", "apikey", "api_key", "credential", "private_key"]
        .iter()
        .any(|s| lower.contains(s))
    {
        return false;
    }
    // Skip SCREAMING_SNAKE_CASE constants to avoid env-var-like names or shouting into prose.
    if ident.chars().all(|c| !c.is_ascii_lowercase()) {
        return false;
    }
    let tokens = personalization::split_identifier_tokens(ident);
    if tokens.len() < 2 {
        return false;
    }
    tokens.iter().filter(|t| t.len() >= 2).count() >= 2
}

fn extract_symbols_from_source(source: &str, out: &mut Vec<String>, seen: &mut HashSet<String>) {
    for line in source.lines() {
        if out.len() >= SYMBOL_MAX_RESULTS {
            break;
        }
        if line.len() > 512 || personalization::is_sensitive(line) {
            continue;
        }
        for regex in [&*SYMBOL_DECL_RE, &*TS_CONST_DECL_RE] {
            for captures in regex.captures_iter(line) {
                if out.len() >= SYMBOL_MAX_RESULTS {
                    return;
                }
                if let Some(m) = captures.get(1) {
                    let ident = m.as_str();
                    if is_valid_harvested_symbol(ident) && seen.insert(ident.to_ascii_lowercase()) {
                        out.push(ident.to_string());
                    }
                }
            }
        }
    }
}

/// Bounded, gitignore-respecting, secret-filtered code symbol harvester.
/// Extracts common exported/defined PascalCase, camelCase, and snake_case
/// identifiers from recently touched/root source files within strict time
/// and byte budgets; never reads `.env`, hidden, ignored, symlinked, or
/// secret-named files.
pub fn project_symbols(root: &Path) -> Vec<String> {
    let deadline = Instant::now() + SYMBOL_WALK_BUDGET;
    let mut files: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in ignore::WalkBuilder::new(root)
        .hidden(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(6))
        .filter_entry(|e| {
            !matches!(
                e.file_name().to_str(),
                Some(
                    "node_modules"
                        | "target"
                        | ".git"
                        | ".raccoon"
                        | "dist"
                        | "build"
                        | ".next"
                        | "vendor"
                        | "__pycache__"
                        | "gen"
                )
            )
        })
        .build()
        .flatten()
    {
        if files.len() >= SYMBOL_MAX_CANDIDATE_FILES || Instant::now() >= deadline {
            break;
        }
        if entry
            .file_type()
            .is_some_and(|t| t.is_file() && !t.is_symlink())
        {
            if let Ok(rel) = entry.path().strip_prefix(root) {
                if is_harvestable_source_file(rel) {
                    let modified = entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .unwrap_or(SystemTime::UNIX_EPOCH);
                    files.push((modified, entry.path().to_path_buf()));
                }
            }
        }
    }
    // Prioritize recently touched files first, with deterministic path tie-breaking.
    files.sort_by(|(a_time, a_path), (b_time, b_path)| {
        b_time.cmp(a_time).then_with(|| a_path.cmp(b_path))
    });

    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    let mut total_bytes = 0usize;
    let mut buf = Vec::with_capacity(SYMBOL_MAX_BYTES_PER_FILE);
    for (_, path) in files.into_iter().take(SYMBOL_MAX_FILES_READ) {
        if symbols.len() >= SYMBOL_MAX_RESULTS
            || total_bytes >= SYMBOL_MAX_TOTAL_BYTES
            || Instant::now() >= deadline
        {
            break;
        }
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let remaining = (SYMBOL_MAX_TOTAL_BYTES - total_bytes).min(SYMBOL_MAX_BYTES_PER_FILE);
        buf.clear();
        if file.take(remaining as u64).read_to_end(&mut buf).is_err() {
            continue;
        }
        total_bytes += buf.len();
        if buf.contains(&0) {
            continue;
        }
        if let Ok(text) = std::str::from_utf8(&buf) {
            extract_symbols_from_source(text, &mut symbols, &mut seen);
        }
    }
    symbols
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_source_remote_and_sensitive_gates_apply_before_compilation() {
        let mut data = Personalization::default();
        data.options.context = true;
        data.options.project = true;
        data.options.composer = true;
        let request = ContextRequest {
            target: "tab".into(),
            coding: true,
            project_terms: vec!["DictationEngine.rs".into()],
            session: vec!["UnselectedSessionTerm".into()],
            ..Default::default()
        };
        assert!(RunContext::from_data(data.clone(), request.clone())
            .bias
            .contains(&"DictationEngine.rs".into()));
        assert!(!RunContext::from_data(data.clone(), request.clone())
            .bias
            .contains(&"UnselectedSessionTerm".into()));
        let remote = ContextRequest {
            remote: true,
            ..request.clone()
        };
        assert!(RunContext::from_data(data.clone(), remote.clone())
            .bias
            .is_empty());
        data.options.remote_context = true;
        assert!(!RunContext::from_data(data.clone(), remote).bias.is_empty());
        data.options.sensitive_targets.push("tab".into());
        assert!(RunContext::from_data(data.clone(), request.clone())
            .bias
            .is_empty());
        data.options.sensitive_targets.clear();
        let password = ContextRequest {
            composer: "Password: invented-value".into(),
            ..request
        };
        assert!(RunContext::from_data(data, password).suppressed);
    }

    #[test]
    fn filtering_precedes_source_truncation_and_all_off_has_no_hints() {
        let request = ContextRequest {
            coding: true,
            project_terms: vec![format!(
                "PrivateMarker {} password: hidden",
                " ".repeat(600)
            )],
            ..Default::default()
        };
        assert!(
            RunContext::from_data(Personalization::default(), request.clone())
                .bias
                .is_empty()
        );
        let mut data = Personalization::default();
        data.options.context = true;
        data.options.project = true;
        assert!(RunContext::from_data(data, request).bias.is_empty());
    }

    #[test]
    fn pasted_unlabelled_private_content_cannot_introduce_bias_terms() {
        let mut data = Personalization::default();
        data.options.context = true;
        data.options.project = true;
        data.options.composer = true;
        data.options.terminal = true;
        let request = ContextRequest {
            project_terms: vec!["src/DictationEngine.rs".into()],
            composer: "Open DictationEngine and PrivateMarker".into(),
            terminal: vec!["UnlabelledPrivateValue".into()],
            ..Default::default()
        };
        let run = RunContext::from_data(data, request);
        assert!(run.bias.contains(&"DictationEngine".into()));
        assert!(!run.bias.iter().any(|term| term.contains("Private")));
    }

    #[test]
    fn project_context_never_reads_ignored_or_hidden_contents() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(dir.path().join(".env"), "PRIVATE_SENTINEL").unwrap();
        std::fs::write(dir.path().join("ignored.txt"), "IGNORED_SENTINEL").unwrap();
        std::fs::write(dir.path().join("DictationEngine.rs"), "CONTENT_SENTINEL").unwrap();
        assert_eq!(project_terms(dir.path()), vec!["DictationEngine.rs"]);
    }
    #[test]
    fn formatted_stream_contract_uses_production_processing() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../../src/lib/__fixtures__/dictation-formatting.json"
        )).unwrap();
        for case in cases.as_array().unwrap() {
            let data: Personalization = serde_json::from_value(case["data"].clone()).unwrap();
            let run = RunContext::from_data(data, ContextRequest { coding: true, ..Default::default() });
            let noise = super::super::noise::NoiseResult::new(super::super::noise::NoiseStatus::Disabled);
            // Includes the R1 closing-marker + new-suffix contract consumed by
            // the real frontend edit/deletion regression, not just a bare identifier.
            assert_eq!(case["raw"].as_array().unwrap().len(), case["text"].as_array().unwrap().len());
            for (raw, expected) in case["raw"].as_array().unwrap().iter().zip(case["text"].as_array().unwrap()) {
                assert_eq!(run.finalize(raw.as_str().unwrap(), "apple", &noise), expected.as_str().unwrap(), "{}", case["name"]);
            }
        }
    }

    #[test]
    fn common_finalizer_snippets_replacements_scope_boundaries_and_off() {
        use super::super::{catalog::MODELS, noise::{NoiseResult, NoiseStatus}};
        use personalization::{Entry, Kind};
        let mut data = Personalization::default();
        data.options.snippets = true;
        data.options.replacements = true;
        data.entries = vec![
            Entry { id: "snippet".into(), kind: Kind::Snippet, heard: "insert status".into(),
                written: "ready for review".into(), sounds_like: vec![], project: Some("/project".into()) },
            Entry { id: "replacement".into(), kind: Kind::Replacement, heard: "ready".into(),
                written: "done".into(), sounds_like: vec![], project: None },
        ];
        let noise = NoiseResult::new(NoiseStatus::Disabled);
        for engine in MODELS.iter().map(|m| m.id).chain(std::iter::once("apple")) {
            let mut run = RunContext { data: data.clone(), project: Some("/project".into()), ..Default::default() };
            assert_eq!(run.finalize("insert status; ready", engine, &noise), "ready for review; done", "{engine}");
            assert_eq!(run.finalize("insert statuses; already", engine, &noise), "insert statuses; already", "{engine}");
            for project in [None, Some("/other".into())] {
                run.project = project;
                assert_eq!(run.finalize("insert status; ready", engine, &noise), "insert status; done", "{engine}");
            }
            run.project = Some("/project".into());
            run.data.options.snippets = false;
            assert_eq!(run.finalize("insert status; ready", engine, &noise), "insert status; done", "{engine}");
            run.data.options.replacements = false;
            let raw = "  insert status; ready!\n";
            assert_eq!(run.finalize(raw, engine, &noise), raw, "{engine}");
        }
    }

    #[test]
    fn project_symbols_harvests_code_identifiers_and_skips_secrets_and_ignored() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "ignored/\n").unwrap();
        std::fs::create_dir(dir.path().join("ignored")).unwrap();
        std::fs::write(
            dir.path().join("ignored/HiddenModule.ts"),
            "export class HiddenIgnoredSymbol {}\n",
        )
        .unwrap();
        std::fs::write(dir.path().join(".env"), "export const SecretEnvSymbol = 1;\n").unwrap();
        std::fs::write(
            dir.path().join("secrets.ts"),
            "export class SecretFileClass {}\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("SessionManager.ts"),
            "export class SessionManager {}\nexport function useDictationInto() {}\nexport const API_KEY = 'sk-123456';\nexport const token_secret_helper = 1;\n",
        )
        .unwrap();
        std::fs::write(
            dir.path().join("dictation_core.rs"),
            "pub struct DictationEngine;\npub fn project_terms() {}\nfn run() {}\n",
        )
        .unwrap();

        let symbols = project_symbols(dir.path());
        assert!(symbols.contains(&"SessionManager".to_string()), "{symbols:?}");
        assert!(symbols.contains(&"useDictationInto".to_string()), "{symbols:?}");
        assert!(symbols.contains(&"DictationEngine".to_string()), "{symbols:?}");
        assert!(symbols.contains(&"project_terms".to_string()), "{symbols:?}");
        assert!(!symbols.iter().any(|s| s.contains("HiddenIgnored")));
        assert!(!symbols.iter().any(|s| s.contains("Secret")));
        assert!(!symbols.iter().any(|s| s.contains("API_KEY")));
        assert!(!symbols.iter().any(|s| s.contains("token")));
        assert!(!symbols.iter().any(|s| s == "run"));
    }

    #[test]
    fn streaming_models_use_opt_in_identifier_repair_and_preserve_window_label() {
        use super::super::noise::{NoiseResult, NoiseStatus};
        let mut data = Personalization::default();
        data.options.context = true;
        data.options.project = true;
        data.options.project_symbols = true;
        data.options.identifier_repair = true;

        let request = ContextRequest {
            target: "tab-1".into(),
            window: Some("floating".into()),
            coding: true,
            project_terms: vec!["skills-lock.json".into(), "src/components/chat/Dictation.tsx".into()],
            project_symbols: vec!["SessionManager".into()],
            ..Default::default()
        };
        let run = RunContext::from_data(data.clone(), request.clone());
        assert_eq!(run.window.as_deref(), Some("floating"));
        assert!(run.bias.contains(&"SessionManager".into()));
        let noise = NoiseResult::new(NoiseStatus::Disabled);

        for engine in ["parakeet-unified-en-0.6b", "nemotron-3.5-asr-streaming-0.6b", "whisper-small", "apple"] {
            assert_eq!(
                run.finalize("check the session manager and skills lock", engine, &noise),
                "check the SessionManager and skills-lock.json",
                "{engine}"
            );
        }

        // Turning identifier_repair off leaves streaming output untouched.
        data.options.identifier_repair = false;
        let run_off = RunContext::from_data(data.clone(), request.clone());
        assert_eq!(
            run_off.finalize("check the session manager and skills lock", "parakeet-unified-en-0.6b", &noise),
            "check the session manager and skills lock"
        );

        // Suppressed sensitive surface still keeps its sanitized window label for event routing.
        let sensitive = RunContext::from_data(data, ContextRequest { sensitive: true, ..request });
        assert!(sensitive.suppressed);
        assert_eq!(sensitive.window.as_deref(), Some("floating"));
        assert!(sensitive.repair_terms.is_empty());
    }

}
