//! Post-first-message branch rename (PRO-255): asks a one-shot `claude -p` or
//! `codex exec` child to suggest a descriptive branch slug after the session's
//! first prompt, renaming only unpushed placeholder branches and posting a
//! transcript notice `"Branch renamed from <old> to <new>"`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::{bail, Result};

use crate::events::{AgentEvent, Payload};
use crate::sink::EventSink;
use crate::{git, names, store};

/// Track sessions that have already triggered a first-message branch rename
/// attempt during this app process so we never spend quota twice on one session.
static ATTEMPTED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenameSkipReason {
    DetachedOrEmpty,
    DefaultBranch,
    NotPlaceholder,
    AlreadyPushed,
    AlreadyExists,
}

/// Whether `branch` in `cwd` is eligible to be auto-renamed after the first message.
/// Guards strictly enforce:
/// - Never rename detached HEAD or the default branch
/// - Never rename a non-placeholder (user-chosen) branch
/// - Never rename a branch that has been pushed (upstream tracking config or any remote-tracking ref)
pub fn check_rename_eligibility(
    cwd: &Path,
    branch: &str,
    default_branch: Option<&str>,
    prefix: &str,
) -> std::result::Result<(), RenameSkipReason> {
    let branch = branch.trim();
    if branch.is_empty() {
        return Err(RenameSkipReason::DetachedOrEmpty);
    }
    if default_branch.is_some_and(|d| d == branch) {
        return Err(RenameSkipReason::DefaultBranch);
    }
    if !is_placeholder_branch(branch, prefix) {
        return Err(RenameSkipReason::NotPlaceholder);
    }
    if is_branch_pushed(cwd, branch) {
        return Err(RenameSkipReason::AlreadyPushed);
    }
    Ok(())
}

/// A branch is a placeholder only when its unprefixed suffix is a drawn
/// `adjective-color-animal` worktree name (optionally with a numeric suffix).
pub fn is_placeholder_branch(branch: &str, prefix: &str) -> bool {
    let mut candidates = Vec::new();
    if !prefix.is_empty() {
        if let Some(rest) = branch.strip_prefix(prefix) {
            candidates.push(rest);
        }
    } else {
        candidates.push(branch);
    }
    if prefix != "raccoon/" {
        if let Some(rest) = branch.strip_prefix("raccoon/") {
            candidates.push(rest);
        }
    }
    candidates.into_iter().any(names::is_worktree_name)
}

/// True if `branch` has any remote tracking configuration or any existing
/// `refs/remotes/*/<branch>` ref — a pushed branch is NEVER renamed.
pub fn is_branch_pushed(cwd: &Path, branch: &str) -> bool {
    for key in [
        format!("branch.{branch}.remote"),
        format!("branch.{branch}.merge"),
        format!("branch.{branch}.pushRemote"),
    ] {
        if git::run(cwd, &["config", "--get", &key])
            .ok()
            .is_some_and(|v| !v.trim().is_empty())
        {
            return true;
        }
    }
    if let Ok(refs) = git::run(cwd, &["for-each-ref", "--format=%(refname)", "refs/remotes"]) {
        let suffix = format!("/{branch}");
        for line in refs.lines() {
            let trimmed = line.trim();
            // refs/remotes/<remote>/<branch>
            if let Some(rest) = trimmed.strip_prefix("refs/remotes/") {
                if let Some((_, remote_branch)) = rest.split_once('/') {
                    if remote_branch == branch {
                        return true;
                    }
                }
            }
            if trimmed.ends_with(&suffix) && trimmed.matches('/').count() >= 3 {
                return true;
            }
        }
    }
    false
}

/// Sanitize a raw LLM output into a safe lowercase kebab-case branch slug (<= 40 chars).
pub fn sanitize_branch_slug(raw: &str) -> Option<String> {
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("```"))?;
    let trimmed = line.trim_matches(['`', '"', '\'', ' ']);
    // If the model echoed a prefix like `feat/foo` or `raccoon/foo`, take the last segment.
    let segment = trimmed.rsplit('/').next().unwrap_or(trimmed);
    let mut slug = String::new();
    let mut last_dash = true;
    for ch in segment.chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            slug.push(c);
            last_dash = false;
        } else if !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.len() < 3 || slug.starts_with('-') || slug.contains("..") {
        return None;
    }
    Some(slug)
}

/// Apply the effective branch prefix (`raccoon/`, `<github_login>/`, custom, or none).
pub fn prefixed_branch_name(prefix: &str, slug: &str) -> String {
    let prefix = prefix.trim();
    if prefix.is_empty() {
        slug.to_string()
    } else if prefix.ends_with('/') || prefix.ends_with('-') || prefix.ends_with('_') {
        format!("{prefix}{slug}")
    } else {
        format!("{prefix}/{slug}")
    }
}

/// Suggest a branch slug using a one-shot `claude -p` (haiku) or `codex exec` (gpt-5-mini) child.
pub fn suggest_branch_slug(agent: &str, prompt: &str, custom_instructions: Option<&str>) -> Result<String> {
    let cli = if agent == "codex" { "codex" } else { "claude" };
    let instruction_suffix = custom_instructions
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\nAdditional naming instructions: {s}"))
        .unwrap_or_default();
    let truncated_prompt: String = prompt.chars().take(1200).collect();
    let request = format!(
        "Write a short lowercase kebab-case git branch slug (2 to 5 words, letters/numbers/hyphens only, no prefix, no slashes, no quotes or markdown) describing this task.{instruction_suffix}\n\nTask:\n{truncated_prompt}"
    );
    let mut command = std::process::Command::new(
        crate::binpath::resolve(cli).unwrap_or_else(|| PathBuf::from(cli)),
    );
    command
        .env("PATH", crate::binpath::login_path())
        .current_dir(std::env::temp_dir());
    if cli == "claude" {
        command.args(["-p", "--model", "haiku", "--output-format", "text", "--safe-mode", "--tools", ""]);
    } else {
        command.args([
            "exec",
            "--model",
            "gpt-5-mini",
            "--sandbox",
            "read-only",
            "--skip-git-repo-check",
            "--ephemeral",
            "--ignore-user-config",
            "-",
        ]);
    }
    let output = git::output_feeding(command, request.into_bytes(), Duration::from_secs(30))
        .map_err(|e| anyhow::anyhow!("branch name suggestion failed: {e}"))?;
    sanitize_branch_slug(&output).ok_or_else(|| anyhow::anyhow!("agent returned an invalid branch slug"))
}

/// Rename a placeholder unpushed branch in `cwd` to `new_branch`, re-checking
/// all rename guards right before running `git branch -m`.
pub fn rename_branch_guarded(
    cwd: &Path,
    old_branch: &str,
    new_branch: &str,
    default_branch: Option<&str>,
    prefix: &str,
) -> std::result::Result<(), RenameSkipReason> {
    check_rename_eligibility(cwd, old_branch, default_branch, prefix)?;
    if old_branch == new_branch || git::branch_exists(cwd, new_branch) {
        return Err(RenameSkipReason::AlreadyExists);
    }
    // Verify HEAD is still on `old_branch` right before renaming.
    if git::current_branch(cwd).as_deref() != Some(old_branch) {
        return Err(RenameSkipReason::DetachedOrEmpty);
    }
    git::run(cwd, &["branch", "-m", "--", old_branch, new_branch])
        .map_err(|_| RenameSkipReason::AlreadyExists)?;
    Ok(())
}

/// Format the transcript notice shown after an automatic branch rename (design 02.13).
pub fn rename_notice(old_branch: &str, new_branch: &str) -> String {
    format!("Branch renamed from {old_branch} to {new_branch}")
}

/// Fire-and-forget post-first-message branch rename. Runs only when
/// `preferences.nameBranchesFromFirstMessage` is explicitly true (off by default).
pub fn maybe_rename_after_first_message(
    sink: Arc<dyn EventSink>,
    session_id: String,
    tab_id: String,
    harness: String,
    prompt: String,
) {
    let settings = store::settings::load();
    let enabled = settings
        .preferences
        .get("nameBranchesFromFirstMessage")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if !enabled {
        return;
    }
    let rename_session = settings
        .preferences
        .get("renameSessionWithBranch")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let custom_instructions = settings
        .preferences
        .get("actionPrompts")
        .and_then(|v| v.get("branchNames"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    if prompt.trim().is_empty() || prompt.trim().starts_with('/') {
        return;
    }
    if !ATTEMPTED.lock().unwrap().insert(session_id.clone()) {
        return;
    }

    std::thread::Builder::new()
        .name("branch-rename".into())
        .spawn(move || {
            if let Err(error) = run_rename(&sink, &session_id, &tab_id, &harness, &prompt, rename_session, custom_instructions.as_deref()) {
                log::debug!("auto branch rename skipped for {session_id}: {error:#}");
            }
        })
        .ok();
}

fn run_rename(
    sink: &Arc<dyn EventSink>,
    session_id: &str,
    tab_id: &str,
    harness: &str,
    prompt: &str,
    rename_session: bool,
    custom_instructions: Option<&str>,
) -> Result<()> {
    let session = store::index::get(session_id)?;
    if session.worktree_removed || session.is_quick() {
        bail!("session has no active worktree");
    }
    let cwd = Path::new(&session.cwd);
    let project_path = Path::new(&session.project_path);
    let work = git::work_status(cwd);
    let Some(old_branch) = work.branch.as_deref() else {
        bail!("detached HEAD");
    };
    let prefix = store::configuration::branch_prefix(project_path).unwrap_or_else(|_| "raccoon/".into());
    if let Err(reason) = check_rename_eligibility(cwd, old_branch, work.default_branch.as_deref(), &prefix) {
        bail!("not eligible: {reason:?}");
    }

    let repo_instructions = store::projects::repository_prompts(project_path).branch_names;
    let combined_instructions = [custom_instructions, repo_instructions.as_deref()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let slug = suggest_branch_slug(
        harness,
        prompt,
        (!combined_instructions.is_empty()).then_some(combined_instructions.as_str()),
    )?;

    // Pick a unique branch name if the suggested slug is already taken.
    let mut candidate = prefixed_branch_name(&prefix, &slug);
    if git::branch_exists(cwd, &candidate) {
        candidate = (2..100)
            .map(|n| prefixed_branch_name(&prefix, &format!("{slug}-{n}")))
            .find(|name| !git::branch_exists(cwd, name))
            .ok_or_else(|| anyhow::anyhow!("suggested branch already exists"))?;
    }

    if let Err(reason) = rename_branch_guarded(cwd, old_branch, &candidate, work.default_branch.as_deref(), &prefix) {
        bail!("guard blocked rename: {reason:?}");
    }

    let updated = store::index::update(|sessions| {
        let entry = sessions
            .iter_mut()
            .find(|s| s.id == session_id)
            .ok_or_else(|| anyhow::anyhow!("session not found"))?;
        entry.branch = Some(candidate.clone());
        if rename_session && !entry.tabs.iter().any(|t| t.follow.title_pinned) {
            entry.title = slug.replace('-', " ");
        }
        Ok(entry.clone())
    })?;
    sink.emit("session_updated", &updated);

    let notice = rename_notice(old_branch, &candidate);
    let log = store::log_path(session_id, tab_id)?;
    let next_seq = store::last_seq(&log).unwrap_or(0) + 1;
    let event = AgentEvent {
        id: uuid::Uuid::now_v7().to_string(),
        session_id: session_id.to_string(),
        tab_id: tab_id.to_string(),
        harness: harness.to_string(),
        seq: next_seq,
        ts: chrono::Utc::now().to_rfc3339(),
        message_ts: None,
        prompt_request_id: None,
        subagent: None,
        payload: Payload::Status { text: notice, handoff: None },
    };
    if let Ok(line) = serde_json::to_string(&event) {
        let _ = store::append_line(&log, &line);
    }
    sink.emit("agent_event", &event);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_repo() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("repo");
        std::fs::create_dir(&cwd).unwrap();
        git::run(&cwd, &["init", "--initial-branch=main"]).unwrap();
        git::run(&cwd, &["config", "user.name", "Test"]).unwrap();
        git::run(&cwd, &["config", "user.email", "test@example.com"]).unwrap();
        git::run(&cwd, &["config", "commit.gpgsign", "false"]).unwrap();
        std::fs::write(cwd.join("README.md"), "hello\n").unwrap();
        git::commit_all(&cwd, "Initial", None).unwrap();
        (dir, cwd)
    }

    #[test]
    fn guards_never_rename_pushed_default_or_custom_branches() {
        let (dir, cwd) = init_repo();
        let bare = dir.path().join("remote.git");
        git::run(dir.path(), &["init", "--bare", "--initial-branch=main", bare.to_str().unwrap()]).unwrap();
        git::run(&cwd, &["remote", "add", "origin", bare.to_str().unwrap()]).unwrap();

        // Default branch is never renamed.
        assert_eq!(
            check_rename_eligibility(&cwd, "main", Some("main"), "raccoon/"),
            Err(RenameSkipReason::DefaultBranch)
        );

        // User-chosen (non-placeholder) branch is never renamed.
        git::run(&cwd, &["checkout", "-b", "raccoon/fix-auth-flow"]).unwrap();
        assert_eq!(
            check_rename_eligibility(&cwd, "raccoon/fix-auth-flow", Some("main"), "raccoon/"),
            Err(RenameSkipReason::NotPlaceholder)
        );

        // Unpushed placeholder branch IS eligible and renames cleanly.
        git::run(&cwd, &["checkout", "-b", "raccoon/quiet-amber-fox"]).unwrap();
        assert_eq!(
            check_rename_eligibility(&cwd, "raccoon/quiet-amber-fox", Some("main"), "raccoon/"),
            Ok(())
        );
        rename_branch_guarded(&cwd, "raccoon/quiet-amber-fox", "raccoon/dedupe-permission-cards", Some("main"), "raccoon/").unwrap();
        assert_eq!(git::current_branch(&cwd).as_deref(), Some("raccoon/dedupe-permission-cards"));

        // Pushed placeholder branch is NEVER renamed (both with upstream config and with only remote ref).
        git::run(&cwd, &["checkout", "-b", "raccoon/brisk-azure-otter"]).unwrap();
        git::run(&cwd, &["push", "-u", "origin", "raccoon/brisk-azure-otter"]).unwrap();
        assert_eq!(
            check_rename_eligibility(&cwd, "raccoon/brisk-azure-otter", Some("main"), "raccoon/"),
            Err(RenameSkipReason::AlreadyPushed)
        );
        assert_eq!(
            rename_branch_guarded(&cwd, "raccoon/brisk-azure-otter", "raccoon/should-not-happen", Some("main"), "raccoon/"),
            Err(RenameSkipReason::AlreadyPushed)
        );
        assert_eq!(git::current_branch(&cwd).as_deref(), Some("raccoon/brisk-azure-otter"));

        // Even after unsetting upstream tracking, the remote-tracking ref still blocks renaming!
        git::run(&cwd, &["branch", "--unset-upstream"]).unwrap();
        assert_eq!(
            check_rename_eligibility(&cwd, "raccoon/brisk-azure-otter", Some("main"), "raccoon/"),
            Err(RenameSkipReason::AlreadyPushed)
        );
    }

    #[test]
    fn placeholder_detection_and_prefix_choices_work_for_all_prefix_modes() {
        assert!(is_placeholder_branch("raccoon/quiet-amber-fox", "raccoon/"));
        assert!(is_placeholder_branch("alice/quiet-amber-fox", "alice/"));
        assert!(is_placeholder_branch("tx/quiet-amber-fox", "tx/"));
        assert!(is_placeholder_branch("quiet-amber-fox", ""));
        assert!(!is_placeholder_branch("alice/fix-login", "alice/"));

        assert_eq!(prefixed_branch_name("raccoon/", "dedupe-cards"), "raccoon/dedupe-cards");
        assert_eq!(prefixed_branch_name("alice/", "dedupe-cards"), "alice/dedupe-cards");
        assert_eq!(prefixed_branch_name("tx", "dedupe-cards"), "tx/dedupe-cards");
        assert_eq!(prefixed_branch_name("", "dedupe-cards"), "dedupe-cards");
        assert_eq!(
            rename_notice("raccoon/quiet-otter", "raccoon/dedupe-permission-cards"),
            "Branch renamed from raccoon/quiet-otter to raccoon/dedupe-permission-cards"
        );
    }

    #[test]
    fn slug_sanitizer_handles_markdown_quotes_prefixes_and_length_cap() {
        assert_eq!(sanitize_branch_slug("```text\n`dedupe-permission-cards`\n```").as_deref(), Some("dedupe-permission-cards"));
        assert_eq!(sanitize_branch_slug("raccoon/Fix Login Redirect!").as_deref(), Some("fix-login-redirect"));
        assert_eq!(sanitize_branch_slug("a").as_deref(), None);
        let long = sanitize_branch_slug("this-is-a-very-long-branch-name-suggestion-that-exceeds-forty-characters").unwrap();
        assert!(long.len() <= 40);
    }
}
