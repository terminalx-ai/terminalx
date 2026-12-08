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
}

impl CancelGuard {
    fn register(request_id: String, cancel: Arc<AtomicBool>) -> Self {
        RUNNING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(request_id.clone(), cancel);
        Self { request_id }
    }
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        RUNNING
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&self.request_id);
    }
}

/// Ordered candidate providers to try based on the requested harness.
pub fn provider_candidates(harness: Option<&str>) -> [SideQuestionProvider; 2] {
    match harness.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("codex") => [SideQuestionProvider::Codex, SideQuestionProvider::Claude],
        _ => [SideQuestionProvider::Claude, SideQuestionProvider::Codex],
    }
}

fn is_safe_model_token(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= MAX_MODEL_LEN
        && model.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':' | b'/'))
}

fn model_matches_provider(provider: SideQuestionProvider, model: &str) -> bool {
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
    if is_safe_model_token(raw) && model_matches_provider(provider, raw) {
        raw.to_string()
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
        if ch == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
                continue;
            }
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

fn resolve_provider_program(
    harness: Option<&str>,
) -> Result<(SideQuestionProvider, PathBuf), String> {
    for candidate in provider_candidates(harness) {
        if let Some(path) = crate::binpath::resolve(candidate.as_str()) {
            return Ok((candidate, path));
        }
    }
    Err("Could not start a side question. Check that Claude Code or Codex CLI is installed.".into())
}

fn account_env_for(
    provider: SideQuestionProvider,
    session_id: Option<&str>,
    tab_id: Option<&str>,
    cwd: Option<&str>,
) -> Vec<(String, Option<String>)> {
    let (Some(sid), Some(tid)) = (session_id, tab_id) else {
        return Vec::new();
    };
    let Ok(entry) = crate::store::index::get(sid) else {
        return Vec::new();
    };
    let Some(tab) = entry.tabs.iter().find(|t| t.id == tid) else {
        return Vec::new();
    };
    if tab.harness != provider.as_str() {
        return Vec::new();
    }
    let choice = crate::agent_keys::Choice {
        account: crate::session_ops::tab_account(tab),
        project: crate::session_ops::project_key(&entry),
    };
    let grant_cwd = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&entry.cwd);
    match crate::agent_keys::launch_grant_on(provider.as_str(), Path::new(grant_cwd), choice) {
        Ok(grant) if grant.route.is_none() => grant.env,
        _ => Vec::new(),
    }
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

fn execute_side_question(req: &SideQuestionRequest) -> Result<SideQuestionResponse, String> {
    validate_request(req)?;
    let (provider, program) = resolve_provider_program(req.harness.as_deref())?;
    let model = resolve_model(provider, req.model.as_deref());
    let env = account_env_for(
        provider,
        req.session_id.as_deref(),
        req.tab_id.as_deref(),
        req.cwd.as_deref(),
    );
    let request_id = req
        .request_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cancel = Arc::new(AtomicBool::new(false));
    let _guard = CancelGuard::register(request_id, cancel.clone());
    run_with_program(provider, &program, &model, env, req, TIMEOUT, &cancel)
}

#[tauri::command]
pub async fn ask_side_question(
    question: String,
    context_summary: Option<String>,
    cwd: Option<String>,
    harness: Option<String>,
    model: Option<String>,
    session_id: Option<String>,
    tab_id: Option<String>,
    request_id: Option<String>,
) -> Result<SideQuestionResponse, String> {
    let req = SideQuestionRequest {
        question,
        context_summary,
        cwd,
        harness,
        model,
        session_id,
        tab_id,
        request_id,
    };
    tauri::async_runtime::spawn_blocking(move || execute_side_question(&req))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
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
    fn provider_selection_prefers_requested_harness_with_fallback() {
        assert_eq!(
            provider_candidates(Some("codex")),
            [SideQuestionProvider::Codex, SideQuestionProvider::Claude]
        );
        assert_eq!(
            provider_candidates(Some("claude")),
            [SideQuestionProvider::Claude, SideQuestionProvider::Codex]
        );
        assert_eq!(
            provider_candidates(None),
            [SideQuestionProvider::Claude, SideQuestionProvider::Codex]
        );
        assert_eq!(
            provider_candidates(Some("opencode")),
            [SideQuestionProvider::Claude, SideQuestionProvider::Codex]
        );
    }

    #[test]
    fn model_resolution_validates_provider_and_sanitizes_input() {
        assert_eq!(resolve_model(SideQuestionProvider::Claude, None), "haiku");
        assert_eq!(
            resolve_model(SideQuestionProvider::Claude, Some("claude-sonnet-4-6")),
            "claude-sonnet-4-6"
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
}
