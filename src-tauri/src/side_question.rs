//! Ephemeral side-question runner: answers a quick read-only question using a
//! one-shot provider CLI run without mutating or polluting the active session
//! transcript, workspace files, or persisted history.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

const MAX_QUESTION_CHARS: usize = 8_000;
const MAX_CONTEXT_CHARS: usize = 16_000;
const MAX_ANSWER_CHARS: usize = 60_000;
const MAX_MODEL_LEN: usize = 128;
const TIMEOUT: Duration = Duration::from_secs(60);

const DEFAULT_CLAUDE_MODEL: &str = "haiku";
const DEFAULT_CODEX_MODEL: &str = "gpt-5-mini";

/// One line, without shell metacharacters, so it passes safely through Windows `.cmd` launchers.
const SYSTEM_PROMPT: &str = "You are answering a quick ephemeral side question for the user. Answer concisely and directly using the provided read-only session context. Never claim to modify files, run commands, or take over the main task. If the context does not contain enough information, say so briefly.";

static RUNNING: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Mutex::default);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SideQuestionProvider {
    Claude,
    Codex,
}

impl SideQuestionProvider {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }

    pub fn default_model(self) -> &'static str {
        match self {
            Self::Claude => DEFAULT_CLAUDE_MODEL,
            Self::Codex => DEFAULT_CODEX_MODEL,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SideQuestionRequest {
    pub question: String,
    #[serde(default)]
    pub context_summary: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub tab_id: Option<String>,
    #[serde(default)]
    pub request_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SideQuestionResponse {
    pub answer: String,
    pub harness: String,
    pub model: String,
    pub duration_ms: u64,
}

struct CancelGuard {
    request_id: String,
    cancel: Arc<AtomicBool>,
}

impl CancelGuard {
    fn register(request_id: String, cancel: Arc<AtomicBool>) -> Self {
        RUNNING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(request_id.clone(), cancel.clone());
        Self { request_id, cancel }
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let mut running = RUNNING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if running
            .get(&self.request_id)
            .is_some_and(|existing| Arc::ptr_eq(existing, &self.cancel))
        {
            running.remove(&self.request_id);
        }
    }
}

/// Resolve the strict provider for a requested harness without cross-provider fallback.
pub fn provider_for_harness(harness: Option<&str>) -> Result<SideQuestionProvider, String> {
    let Some(raw) = harness.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("Choose a Claude Code or Codex tab to ask a side question.".into());
    };
    match raw.to_ascii_lowercase().as_str() {
        "claude" => Ok(SideQuestionProvider::Claude),
        "codex" => Ok(SideQuestionProvider::Codex),
        _ => Err("Side questions work in Claude Code and Codex tabs for now.".into()),
    }
}

fn strip_context_suffix(model: &str) -> &str {
    model
        .strip_suffix("[1m]")
        .or_else(|| model.strip_suffix("[1M]"))
        .unwrap_or(model)
}

fn is_safe_model_token(model: &str) -> bool {
    !model.is_empty()
        && !model.starts_with('-')
        && model.len() <= MAX_MODEL_LEN
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'/'))
}

fn model_matches_provider(provider: SideQuestionProvider, model: &str) -> bool {
    if model.starts_with('-') {
        return false;
    }
    let lower = model.to_ascii_lowercase();
    match provider {
        SideQuestionProvider::Claude => {
            lower == "haiku"
                || lower == "sonnet"
                || lower == "opus"
                || lower.starts_with("claude-")
        }
        SideQuestionProvider::Codex => {
            lower.starts_with("gpt-")
                || lower.starts_with("o1")
                || lower.starts_with("o3")
                || lower.starts_with("o4")
                || lower.contains("codex")
        }
    }
}

/// Choose a safe, provider-compatible model, falling back to a fast lightweight default.
pub fn resolve_model(provider: SideQuestionProvider, requested: Option<&str>) -> String {
    let Some(raw) = requested.map(str::trim).filter(|s| !s.is_empty()) else {
        return provider.default_model().to_string();
    };
    let candidate = strip_context_suffix(raw);
    if is_safe_model_token(candidate) && model_matches_provider(provider, candidate) {
        candidate.to_string()
    } else {
        provider.default_model().to_string()
    }
}

/// Truncate `text` safely at a Unicode scalar value boundary.
pub fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return (trimmed.to_string(), false);
    }
    let clipped: String = trimmed.chars().take(max_chars).collect();
    (clipped.trim_end().to_string(), true)
}

/// Build the stdin prompt containing optional read-only workspace metadata,
/// bounded session context, and the ephemeral side question.
pub fn build_prompt(
    question: &str,
    context_summary: Option<&str>,
    cwd: Option<&str>,
    marker: &str,
) -> String {
    let mut sections = Vec::new();
    sections.push(format!(
        "Answer the side question concisely and directly. Do not claim to edit files or run commands.\n\
         The session context and question are delimited with marker {marker}."
    ));

    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let (safe_dir, _) = truncate_chars(dir, 512);
        let single_line = safe_dir.replace(['\r', '\n'], " ");
        sections.push(format!("Workspace directory (read-only reference): {single_line}"));
    }

    if let Some(ctx) = context_summary.map(str::trim).filter(|s| !s.is_empty()) {
        let (bounded, truncated) = truncate_chars(ctx, MAX_CONTEXT_CHARS);
        let note = if truncated {
            "\n[context truncated]"
        } else {
            ""
        };
        sections.push(format!(
            "BEGIN-CONTEXT-{marker}\n{bounded}{note}\nEND-CONTEXT-{marker}"
        ));
    }

    sections.push(format!(
        "BEGIN-QUESTION-{marker}\n{}\nEND-QUESTION-{marker}",
        question.trim()
    ));

    sections.join("\n\n")
}

/// CLI arguments for one-shot read-only Claude execution (no tools, no MCP, no saved session).
pub fn claude_arguments(model: &str) -> Vec<String> {
    vec![
        "-p".into(),
        "--safe-mode".into(),
        "--tools".into(),
        String::new(),
        "--strict-mcp-config".into(),
        "--no-session-persistence".into(),
        "--output-format".into(),
        "text".into(),
        "--model".into(),
        model.into(),
        "--system-prompt".into(),
        SYSTEM_PROMPT.into(),
        "--disable-slash-commands".into(),
    ]
}

/// CLI arguments for one-shot read-only Codex execution (read-only sandbox, ephemeral).
pub fn codex_arguments(model: &str) -> Vec<String> {
    vec![
        "exec".into(),
        "--model".into(),
        model.into(),
        "--sandbox".into(),
        "read-only".into(),
        "--skip-git-repo-check".into(),
        "--ephemeral".into(),
        "--ignore-user-config".into(),
        "-".into(),
    ]
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' && matches!(chars.peek(), Some('[')) {
            chars.next();
            for next in chars.by_ref() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

/// Clean and bound the raw CLI stdout answer.
pub fn normalize_answer(raw: &str) -> Option<String> {
    let cleaned = strip_ansi(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (bounded, truncated) = truncate_chars(trimmed, MAX_ANSWER_CHARS);
    if truncated {
        Some(format!("{bounded}…"))
    } else {
        Some(bounded)
    }
}

fn signed_out(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "not logged in",
        "please log in",
        "sign in",
        "unauthorized",
        "authentication required",
        "invalid api key",
        "login required",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn validate_request(req: &SideQuestionRequest) -> Result<(), String> {
    let question = req.question.trim();
    if question.is_empty() {
        return Err("Type a side question first.".into());
    }
    if question.chars().count() > MAX_QUESTION_CHARS {
        return Err(format!(
            "Side question is too long (over {MAX_QUESTION_CHARS} characters)."
        ));
    }
    if let Some(id) = req.request_id.as_deref() {
        if id.is_empty() || id.len() > 128 {
            return Err("Invalid side question request ID.".into());
        }
    }
    Ok(())
}

type EnvOverlay = Vec<(String, Option<String>)>;

struct ResolvedAccount {
    provider: SideQuestionProvider,
    cwd: String,
    env: EnvOverlay,
}

impl std::fmt::Debug for ResolvedAccount {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResolvedAccount")
            .field("provider", &self.provider)
            .field("cwd", &self.cwd)
            .field("env_len", &self.env.len())
            .finish()
    }
}

fn resolve_provider_program(provider: SideQuestionProvider) -> Result<PathBuf, String> {
    crate::binpath::resolve(provider.as_str()).ok_or_else(|| {
        format!(
            "{} could not start. Check that its CLI is installed.",
            provider.display_name()
        )
    })
}

fn resolve_launch_env(
    provider: SideQuestionProvider,
    grant_result: anyhow::Result<crate::cloud_grants::LaunchGrant>,
) -> Result<EnvOverlay, String> {
    let grant = grant_result
        .map_err(|_| format!("{}'s sign-in could not be read.", provider.display_name()))?;
    // A workspace's route is for its own sessions: a side question must not bypass it.
    if grant.route.is_some() {
        return Err("Side questions aren't available for a routed workspace.".into());
    }
    Ok(grant.env)
}

fn account_env_for(
    session_id: Option<&str>,
    tab_id: Option<&str>,
    requested_harness: Option<&str>,
) -> Result<ResolvedAccount, String> {
    let (Some(sid), Some(tid)) = (
        session_id.map(str::trim).filter(|s| !s.is_empty()),
        tab_id.map(str::trim).filter(|s| !s.is_empty()),
    ) else {
        return Err("Side questions work in local tabs for now.".into());
    };
    let entry =
        crate::store::index::get(sid).map_err(|_| "This chat is no longer available.".to_string())?;
    let tab = entry
        .tabs
        .iter()
        .find(|t| t.id == tid)
        .ok_or_else(|| "This tab is no longer available.".to_string())?;
    let provider = provider_for_harness(Some(&tab.harness))?;
    if let Some(requested) = requested_harness.map(str::trim).filter(|s| !s.is_empty()) {
        if !requested.eq_ignore_ascii_case(provider.as_str()) {
            return Err("Side question provider does not match this tab.".into());
        }
    }
    let choice = crate::agent_keys::Choice {
        account: crate::session_ops::tab_account(tab),
        project: crate::session_ops::project_key(&entry),
    };
    // Always derive the grant cwd from the indexed session entry, never caller-supplied `req.cwd`.
    let grant_result =
        crate::agent_keys::launch_grant_on(provider.as_str(), Path::new(&entry.cwd), choice);
    let env = resolve_launch_env(provider, grant_result)?;
    Ok(ResolvedAccount {
        provider,
        cwd: entry.cwd,
        env,
    })
}

fn run_with_program(
    provider: SideQuestionProvider,
    program: &Path,
    model: &str,
    env: Vec<(String, Option<String>)>,
    req: &SideQuestionRequest,
    timeout: Duration,
    cancel: &AtomicBool,
) -> Result<SideQuestionResponse, String> {
    let started = Instant::now();
    let marker = uuid::Uuid::new_v4().simple().to_string();
    let folder =
        tempfile::tempdir().map_err(|_| "Could not create an isolated working folder.".to_string())?;
    let mut command = Command::new(program);
    let args = match provider {
        SideQuestionProvider::Claude => claude_arguments(model),
        SideQuestionProvider::Codex => codex_arguments(model),
    };
    command
        .args(args)
        .current_dir(folder.path())
        .env("PATH", crate::binpath::login_path());
    for (name, value) in env {
        match value {
            Some(v) => command.env(name, v),
            None => command.env_remove(name),
        };
    }
    let stdin_prompt = build_prompt(
        &req.question,
        req.context_summary.as_deref(),
        req.cwd.as_deref(),
        &marker,
    );
    let provider_name = provider.display_name();
    let output =
        crate::git::output_feeding_until(command, stdin_prompt.into_bytes(), timeout, cancel)
            .map_err(|error| match error {
                crate::git::RunError::TimedOut => format!(
                    "Side question timed out after {}s. Try a shorter question or try again.",
                    timeout.as_secs()
                ),
                crate::git::RunError::Spawn(err)
                    if err.kind() == std::io::ErrorKind::Interrupted =>
                {
                    "Side question cancelled.".to_string()
                }
                crate::git::RunError::Failed(message) if signed_out(&message) => {
                    format!("{provider_name} is signed out. Sign in, then try again.")
                }
                crate::git::RunError::Failed(message) => {
                    let detail = message.lines().map(str::trim).find(|l| !l.is_empty());
                    match detail {
                        Some(line) if line.len() <= 160 => {
                            format!("{provider_name} could not answer: {line}")
                        }
                        _ => format!("{provider_name} could not answer this side question. Try again."),
                    }
                }
                _ => format!("{provider_name} could not start. Check that its CLI is installed."),
            })?;

    let answer =
        normalize_answer(&output).ok_or_else(|| "No answer was returned. Try again.".to_string())?;
    Ok(SideQuestionResponse {
        answer,
        harness: provider.as_str().to_string(),
        model: model.to_string(),
        duration_ms: started.elapsed().as_millis().min(u64::MAX as u128) as u64,
    })
}

fn execute_side_question_with<FEnv, FProg, FRun>(
    req: &SideQuestionRequest,
    cancel: &AtomicBool,
    resolve_env: FEnv,
    resolve_program: FProg,
    runner: FRun,
) -> Result<SideQuestionResponse, String>
where
    FEnv: FnOnce() -> Result<ResolvedAccount, String>,
    FProg: FnOnce(SideQuestionProvider) -> Result<PathBuf, String>,
    FRun: FnOnce(
        SideQuestionProvider,
        &Path,
        &str,
        EnvOverlay,
        &SideQuestionRequest,
        Duration,
        &AtomicBool,
    ) -> Result<SideQuestionResponse, String>,
{
    validate_request(req)?;
    if cancel.load(Ordering::SeqCst) {
        return Err("Side question cancelled.".into());
    }
    let account = resolve_env()?;
    if cancel.load(Ordering::SeqCst) {
        return Err("Side question cancelled.".into());
    }
    let program = resolve_program(account.provider)?;
    if cancel.load(Ordering::SeqCst) {
        return Err("Side question cancelled.".into());
    }
    let model = resolve_model(account.provider, req.model.as_deref());
    let mut scoped_req = req.clone();
    scoped_req.cwd = Some(account.cwd).filter(|s| !s.trim().is_empty());
    runner(
        account.provider,
        &program,
        &model,
        account.env,
        &scoped_req,
        TIMEOUT,
        cancel,
    )
}

fn execute_side_question(
    req: &SideQuestionRequest,
    cancel: &AtomicBool,
) -> Result<SideQuestionResponse, String> {
    execute_side_question_with(
        req,
        cancel,
        || {
            account_env_for(
                req.session_id.as_deref(),
                req.tab_id.as_deref(),
                req.harness.as_deref(),
            )
        },
        resolve_provider_program,
        run_with_program,
    )
}

/// Blocking entrypoint for remote workspace RPCs (`ai-assist/1`) that run
/// strictly on the workspace host rather than routing through a local client.
pub fn ask_side_question_blocking(
    request: &SideQuestionRequest,
) -> Result<SideQuestionResponse, String> {
    validate_request(request)?;
    let request_id = request
        .request_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = Arc::new(AtomicBool::new(false));
    let _guard = CancelGuard::register(request_id, cancel.clone());
    execute_side_question(request, &cancel)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn ask_side_question(
    request: SideQuestionRequest,
) -> Result<SideQuestionResponse, String> {
    validate_request(&request)?;
    let request_id = request
        .request_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = Arc::new(AtomicBool::new(false));
    // Register cancellation synchronously before `spawn_blocking` and any PATH/keychain I/O
    // so an immediate `cancel_side_question` call cannot miss the RUNNING registry.
    let guard = CancelGuard::register(request_id, cancel.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        execute_side_question(&request, &cancel)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn cancel_side_question(request_id: String) {
    if let Some(cancel) = RUNNING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(&request_id)
    {
        cancel.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_args_are_strictly_read_only_and_ephemeral() {
        let args = claude_arguments("haiku");
        let tools_idx = args.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(args[tools_idx + 1], "");
        for flag in [
            "-p",
            "--safe-mode",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--disable-slash-commands",
        ] {
            assert!(args.iter().any(|a| a == flag), "missing {flag}");
        }
        assert!(
            !SYSTEM_PROMPT.contains(['"', '%', '&', '|', '<', '>', '^', '!', '\n']),
            "system prompt must stay safe through .cmd launchers"
        );
    }

    #[test]
    fn codex_args_are_strictly_read_only_and_ephemeral() {
        let args = codex_arguments("gpt-5-mini");
        assert_eq!(args.first().map(String::as_str), Some("exec"));
        assert_eq!(args.last().map(String::as_str), Some("-"));
        let sandbox_idx = args.iter().position(|a| a == "--sandbox").unwrap();
        assert_eq!(args[sandbox_idx + 1], "read-only");
        assert!(args.iter().any(|a| a == "--ephemeral"));
        assert!(args.iter().any(|a| a == "--ignore-user-config"));
    }

    #[test]
    fn provider_for_harness_is_strict_without_cross_provider_fallback() {
        assert_eq!(provider_for_harness(Some("codex")), Ok(SideQuestionProvider::Codex));
        assert_eq!(provider_for_harness(Some("claude")), Ok(SideQuestionProvider::Claude));
        assert_eq!(provider_for_harness(Some("  Claude ")), Ok(SideQuestionProvider::Claude));
        assert!(provider_for_harness(None).is_err());
        assert!(provider_for_harness(Some("")).is_err());
        assert!(provider_for_harness(Some("opencode")).is_err());
        assert!(provider_for_harness(Some("cursor")).is_err());
    }

    #[test]
    fn model_resolution_validates_provider_sanitizes_leading_dash_and_strips_1m_suffix() {
        assert_eq!(resolve_model(SideQuestionProvider::Claude, None), "haiku");
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("claude-sonnet-4-6")),
            "claude-sonnet-4-6"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("claude-opus-4-6[1m]")),
            "claude-opus-4-6"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("sonnet[1M]")),
            "sonnet"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("[1m]")),
            "haiku"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("gpt-5.4")),
            "haiku"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("haiku; rm -rf /")),
            "haiku"
        );

        assert_eq!(resolve_model(SideQuestionProvider::Codex, None), "gpt-5-mini");
        assert_eq!(
            resolve_model(SideQuestionProvider::Codex, Some("gpt-5.4")),
            "gpt-5.4"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Codex, Some("gpt-5.3-codex")),
            "gpt-5.3-codex"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Codex, Some("--codex")),
            "gpt-5-mini"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Codex, Some("-codex-exec")),
            "gpt-5-mini"
        );
        assert_eq!(
            resolve_model(SideQuestionProvider::Codex, Some("claude-opus-4-6")),
            "gpt-5-mini"
        );
    }

    #[test]
    fn prompt_frames_context_cwd_and_question_with_utf8_truncation() {
        let emoji_ctx = "🚀".repeat(MAX_CONTEXT_CHARS + 50);
        let prompt = build_prompt(
            "Why did reconnect fire twice?",
            Some(&emoji_ctx),
            Some("/repo/app\ninjected"),
            "m123",
        );
        assert!(prompt.contains("Workspace directory (read-only reference): /repo/app injected"));
        assert!(prompt.contains("BEGIN-CONTEXT-m123\n"));
        assert!(prompt.contains("[context truncated]\nEND-CONTEXT-m123"));
        assert!(prompt.contains("BEGIN-QUESTION-m123\nWhy did reconnect fire twice?\nEND-QUESTION-m123"));
    }

    #[test]
    fn request_validation_rejects_empty_and_oversized_questions() {
        let empty = SideQuestionRequest {
            question: "   \n ".into(),
            context_summary: None,
            cwd: None,
            harness: None,
            model: None,
            session_id: None,
            tab_id: None,
            request_id: None,
        };
        assert!(validate_request(&empty).is_err());

        let huge = SideQuestionRequest {
            question: "a".repeat(MAX_QUESTION_CHARS + 1),
            ..empty.clone()
        };
        assert!(validate_request(&huge).is_err());

        let ok = SideQuestionRequest {
            question: "What does this hook do?".into(),
            ..empty
        };
        assert!(validate_request(&ok).is_ok());
    }

    #[test]
    fn normalize_answer_strips_ansi_and_rejects_blank() {
        assert_eq!(normalize_answer("   \n\t "), None);
        assert_eq!(
            normalize_answer("\x1b[32mUse AbortController.\x1b[0m\n").as_deref(),
            Some("Use AbortController.")
        );
    }

    #[test]
    fn cancel_guard_registers_flips_and_cleans_up() {
        let id = format!("test-cancel-{}", uuid::Uuid::new_v4());
        let flag = Arc::new(AtomicBool::new(false));
        {
            let _guard = CancelGuard::register(id.clone(), flag.clone());
            cancel_side_question(id.clone());
            assert!(flag.load(Ordering::SeqCst));
        }
        assert!(
            !RUNNING
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .contains_key(&id)
        );
    }

    #[test]
    fn response_serializes_with_camel_case_fields() {
        let resp = SideQuestionResponse {
            answer: "Use a single listener.".into(),
            harness: "claude".into(),
            model: "haiku".into(),
            duration_ms: 420,
        };
        let json = serde_json::to_value(&resp).unwrap();
        assert_eq!(json["answer"], "Use a single listener.");
        assert_eq!(json["harness"], "claude");
        assert_eq!(json["model"], "haiku");
        assert_eq!(json["durationMs"], 420);
    }

    #[test]
    fn signed_out_detects_auth_errors() {
        assert!(signed_out("Error: Not logged in. Please log in first."));
        assert!(signed_out("401 Unauthorized"));
        assert!(!signed_out("Syntax error in file"));
    }

    #[test]
    fn run_with_program_captures_answer_and_respects_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        #[cfg(windows)]
        let script = {
            let p = dir.path().join("mock_cli.cmd");
            std::fs::write(&p, "@echo off\r\necho Use AbortController on unmount.\r\n").unwrap();
            p
        };
        #[cfg(not(windows))]
        let script = {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.path().join("mock_cli.sh");
            std::fs::write(&p, "#!/bin/sh\necho 'Use AbortController on unmount.'\n").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };

        let req = SideQuestionRequest {
            question: "How should I guard reconnects?".into(),
            context_summary: Some("User: Fix double reconnect".into()),
            cwd: Some("/tmp/repo".into()),
            harness: Some("claude".into()),
            model: Some("haiku".into()),
            session_id: None,
            tab_id: None,
            request_id: Some("req-subproc-1".into()),
        };

        let cancel = AtomicBool::new(false);
        let res = run_with_program(
            SideQuestionProvider::Claude,
            &script,
            "haiku",
            Vec::new(),
            &req,
            Duration::from_secs(10),
            &cancel,
        )
        .expect("mock CLI should succeed");
        assert_eq!(res.answer, "Use AbortController on unmount.");
        assert_eq!(res.harness, "claude");
        assert_eq!(res.model, "haiku");

        let pre_cancelled = AtomicBool::new(true);
        let cancelled_err = run_with_program(
            SideQuestionProvider::Claude,
            &script,
            "haiku",
            Vec::new(),
            &req,
            Duration::from_secs(10),
            &pre_cancelled,
        )
        .unwrap_err();
        assert_eq!(cancelled_err, "Side question cancelled.");
    }

    #[test]
    fn resolve_launch_env_fails_closed_on_routed_workspace_and_grant_errors() {
        let mut routed = crate::cloud_grants::LaunchGrant::default();
        routed.route = Some(crate::cloud_grants::RouteLaunch::default());
        let routed_err = resolve_launch_env(SideQuestionProvider::Claude, Ok(routed)).unwrap_err();
        assert_eq!(routed_err, "Side questions aren't available for a routed workspace.");

        let grant_err = resolve_launch_env(
            SideQuestionProvider::Codex,
            Err(anyhow::anyhow!("keychain locked")),
        )
        .unwrap_err();
        assert_eq!(grant_err, "Codex's sign-in could not be read.");

        let mut ok_grant = crate::cloud_grants::LaunchGrant::default();
        ok_grant.env = vec![("ANTHROPIC_API_KEY".into(), Some("sk-test".into()))];
        let env = resolve_launch_env(SideQuestionProvider::Claude, Ok(ok_grant)).unwrap();
        assert_eq!(env, vec![("ANTHROPIC_API_KEY".into(), Some("sk-test".into()))]);
    }

    #[test]
    fn account_env_for_rejects_missing_session_or_tab() {
        assert_eq!(
            account_env_for(None, None, Some("claude")).unwrap_err(),
            "Side questions work in local tabs for now."
        );
        assert_eq!(
            account_env_for(Some("sess-1"), None, Some("claude")).unwrap_err(),
            "Side questions work in local tabs for now."
        );
        assert_eq!(
            account_env_for(None, Some("tab-1"), Some("claude")).unwrap_err(),
            "Side questions work in local tabs for now."
        );
    }

    #[test]
    fn execute_side_question_aborts_before_io_when_cancelled_early() {
        let req = SideQuestionRequest {
            question: "Quick question?".into(),
            context_summary: None,
            cwd: Some("/caller/untrusted".into()),
            harness: Some("claude".into()),
            model: Some("haiku".into()),
            session_id: Some("sess-1".into()),
            tab_id: Some("tab-1".into()),
            request_id: Some("req-early-cancel".into()),
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let _guard = CancelGuard::register("req-early-cancel".into(), cancel.clone());
        // Cancel fires before `execute_side_question_with` even starts resolving PATH/env.
        cancel_side_question("req-early-cancel".into());

        let err = execute_side_question_with(
            &req,
            &cancel,
            || panic!("resolve_env must not run after early cancel"),
            |_| panic!("resolve_program must not run after early cancel"),
            |_, _, _, _, _, _, _| panic!("runner must not execute after early cancel"),
        )
        .unwrap_err();
        assert_eq!(err, "Side question cancelled.");
    }

    #[test]
    fn execute_side_question_uses_indexed_session_cwd_not_caller_cwd() {
        let req = SideQuestionRequest {
            question: "Quick question?".into(),
            context_summary: None,
            cwd: Some("/caller/untrusted".into()),
            harness: Some("claude".into()),
            model: Some("claude-sonnet-4-6[1m]".into()),
            session_id: Some("sess-1".into()),
            tab_id: Some("tab-1".into()),
            request_id: Some("req-cwd-check".into()),
        };
        let cancel = AtomicBool::new(false);
        let resp = execute_side_question_with(
            &req,
            &cancel,
            || {
                Ok(ResolvedAccount {
                    provider: SideQuestionProvider::Claude,
                    cwd: "/indexed/repo".into(),
                    env: Vec::new(),
                })
            },
            |_| Ok(PathBuf::from("/usr/local/bin/claude")),
            |provider, _prog, model, _env, scoped_req, _timeout, _cancel| {
                assert_eq!(provider, SideQuestionProvider::Claude);
                assert_eq!(model, "claude-sonnet-4-6");
                assert_eq!(scoped_req.cwd.as_deref(), Some("/indexed/repo"));
                Ok(SideQuestionResponse {
                    answer: "Scoped cleanly.".into(),
                    harness: provider.as_str().into(),
                    model: model.into(),
                    duration_ms: 5,
                })
            },
        )
        .unwrap();
        assert_eq!(resp.answer, "Scoped cleanly.");
    }

    #[test]
    fn cancel_guard_drop_does_not_remove_newer_entry_with_same_id() {
        let id = format!("test-dup-{}", uuid::Uuid::new_v4());
        let first_flag = Arc::new(AtomicBool::new(false));
        let second_flag = Arc::new(AtomicBool::new(false));
        let first_guard = CancelGuard::register(id.clone(), first_flag);
        let second_guard = CancelGuard::register(id.clone(), second_flag.clone());
        drop(first_guard);
        cancel_side_question(id.clone());
        assert!(second_flag.load(Ordering::SeqCst));
        drop(second_guard);
        assert!(
            !RUNNING
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .contains_key(&id)
        );
    }

    #[test]
    fn request_deserializes_from_camel_case_json() {
        let parsed: SideQuestionRequest = serde_json::from_value(serde_json::json!({
            "question": "Why did it retry?",
            "contextSummary": "User: check retries",
            "cwd": "/repo/app",
            "harness": "claude",
            "model": "haiku",
            "sessionId": "sess-1",
            "tabId": "tab-1",
            "requestId": "sq-123"
        }))
        .unwrap();
        assert_eq!(parsed.question, "Why did it retry?");
        assert_eq!(parsed.context_summary.as_deref(), Some("User: check retries"));
        assert_eq!(parsed.session_id.as_deref(), Some("sess-1"));
        assert_eq!(parsed.tab_id.as_deref(), Some("tab-1"));
        assert_eq!(parsed.request_id.as_deref(), Some("sq-123"));
    }
}
