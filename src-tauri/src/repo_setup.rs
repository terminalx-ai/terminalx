//! Pure-Rust repository setup and verification discovery (`Set up <repo>`).
//!
//! Inspects a project directory (or worktree) to discover GitHub readiness,
//! linked work sources, run/test/sign-in commands, and missing test keys from
//! `.env.example`. Synthesizes a minimal `## How to run and verify` section for
//! `AGENTS.md` (and optional `.terminalx/verify.json`), plus Markdown and
//! prompt builders for `terminalx setup status [--project <path>] [--md|--json]`.
//!
//! Compiles in both desktop and `--no-default-features` headless builds.

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::process::Command;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const AGENTS_MD_HEADING: &str = "## How to run and verify";
pub const VERIFY_JSON_REL_PATH: &str = ".terminalx/verify.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StepStatus {
    Done,
    Now,
    Later,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckTone {
    Done,
    Attention,
    Neutral,
    Working,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CheckKind {
    StartApp,
    RunTests,
    SignIn,
    Secret,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupCheck {
    pub id: String,
    pub kind: CheckKind,
    pub label: String,
    pub detail: String,
    pub status: String,
    pub tone: CheckTone,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_key: Option<String>,
    pub ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passed_count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubSetupState {
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    pub gh_installed: bool,
    pub gh_authenticated: bool,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkSourceState {
    pub connected: bool,
    pub sources: Vec<String>,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSetupStep {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub state: StepStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSetupReport {
    pub project_name: String,
    pub project_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    pub lead: String,
    pub github: GithubSetupState,
    pub work_source: WorkSourceState,
    pub checks: Vec<SetupCheck>,
    pub missing_secrets_count: usize,
    pub steps: Vec<RepoSetupStep>,
    pub agents_md_section: String,
    pub agents_md_diff: String,
    pub agents_md_exists: bool,
    pub verify_json: String,
    pub verify_json_diff: String,
    pub setup_prompt: String,
    pub status_command: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSetupApplyResult {
    pub written_paths: Vec<String>,
    pub report: RepoSetupReport,
}

/// Optional `.terminalx/verify.json` file stored in a repository.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub test_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_test_passed_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub optional_secrets: Vec<String>,
}

/// Environment overrides for deterministic inspection in unit tests.
#[derive(Debug, Clone, Default)]
pub struct ProbeOptions {
    pub check_gh_cli: bool,
    pub gh_installed_override: Option<bool>,
    pub gh_authenticated_override: Option<bool>,
    pub github_repo_override: Option<String>,
    pub linear_connected: Option<bool>,
    pub jira_connected: Option<bool>,
    pub extra_env_keys: BTreeSet<String>,
    pub read_process_env: bool,
}

impl ProbeOptions {
    pub fn live() -> Self {
        Self {
            check_gh_cli: true,
            read_process_env: true,
            ..Self::default()
        }
    }
}

/// Inspect a repository with live host settings and environment.
pub fn inspect(project: &Path) -> RepoSetupReport {
    inspect_with_options(project, &ProbeOptions::live())
}

/// Inspect a repository using explicit probe options (used directly by unit tests).
pub fn inspect_with_options(project: &Path, options: &ProbeOptions) -> RepoSetupReport {
    let project_name = detect_project_name(project);
    let project_path = project.display().to_string();
    let default_branch = detect_default_branch(project);

    let github = inspect_github(project, options);
    let work_source = inspect_work_sources(project, &github, options);
    let verify_config = read_verify_config(project);

    let mut discovered = discover_commands(project);
    if let Some(cmd) = verify_config.start_command.clone().filter(|s| !s.trim().is_empty()) {
        discovered.start_command = Some(cmd);
    }
    if let Some(cmd) = verify_config.test_command.clone().filter(|s| !s.trim().is_empty()) {
        discovered.test_command = Some(cmd);
    }
    if let Some(sign_in) = verify_config.sign_in.clone().filter(|s| !s.trim().is_empty()) {
        discovered.sign_in = Some(sign_in);
    }

    let configured_env_keys = collect_configured_env_keys(project, options);
    let missing_secrets = detect_missing_secrets(project, &verify_config, &configured_env_keys);
    let missing_secrets_count = missing_secrets.len();

    let mut checks = Vec::new();
    match &discovered.start_command {
        Some(cmd) => checks.push(SetupCheck {
            id: "start".into(),
            kind: CheckKind::StartApp,
            label: "Start the app".into(),
            detail: cmd.clone(),
            status: "Works".into(),
            tone: CheckTone::Done,
            note: None,
            env_key: None,
            ready: true,
            passed_count: None,
        }),
        None => checks.push(SetupCheck {
            id: "start".into(),
            kind: CheckKind::StartApp,
            label: "Start the app".into(),
            detail: "Not detected".into(),
            status: "Not configured".into(),
            tone: CheckTone::Neutral,
            note: Some("Add a start command to AGENTS.md".into()),
            env_key: None,
            ready: false,
            passed_count: None,
        }),
    }

    match &discovered.test_command {
        Some(cmd) => {
            let status = match verify_config.last_test_passed_count {
                Some(count) => format!("{count} passed"),
                None => "Works".into(),
            };
            checks.push(SetupCheck {
                id: "tests".into(),
                kind: CheckKind::RunTests,
                label: "Run the tests".into(),
                detail: cmd.clone(),
                status,
                tone: CheckTone::Done,
                note: None,
                env_key: None,
                ready: true,
                passed_count: verify_config.last_test_passed_count,
            });
        }
        None => checks.push(SetupCheck {
            id: "tests".into(),
            kind: CheckKind::RunTests,
            label: "Run the tests".into(),
            detail: "Not detected".into(),
            status: "Not configured".into(),
            tone: CheckTone::Neutral,
            note: Some("Add a test command to AGENTS.md".into()),
            env_key: None,
            ready: false,
            passed_count: None,
        }),
    }

    if let Some(sign_in) = &discovered.sign_in {
        checks.push(SetupCheck {
            id: "sign-in".into(),
            kind: CheckKind::SignIn,
            label: "Sign in".into(),
            detail: sign_in.clone(),
            status: "Works".into(),
            tone: CheckTone::Done,
            note: None,
            env_key: None,
            ready: true,
            passed_count: None,
        });
    }

    checks.extend(missing_secrets.iter().cloned());

    let lead = build_lead(&discovered, missing_secrets_count);

    let agents_md_section = build_agents_md_section(&discovered, &missing_secrets);
    let agents_md_path = project.join("AGENTS.md");
    let existing_agents_md = fs::read_to_string(&agents_md_path).ok();
    let agents_md_exists = existing_agents_md.is_some();
    let updated_agents_md = match existing_agents_md.as_deref() {
        Some(existing) => upsert_agents_md_section(existing, &agents_md_section),
        None => format!("# {project_name}\n\n{agents_md_section}"),
    };
    let agents_md_diff = build_unified_diff(
        "AGENTS.md",
        existing_agents_md.as_deref(),
        &updated_agents_md,
    );

    let synthesized_verify = VerifyConfig {
        start_command: discovered.start_command.clone(),
        test_command: discovered.test_command.clone(),
        sign_in: discovered.sign_in.clone(),
        last_test_passed_count: verify_config.last_test_passed_count,
        optional_secrets: missing_secrets
            .iter()
            .filter_map(|check| check.env_key.clone())
            .collect(),
    };
    let verify_json = format!(
        "{}\n",
        serde_json::to_string_pretty(&synthesized_verify).unwrap_or_else(|_| "{}".into())
    );
    let existing_verify_json = fs::read_to_string(project.join(VERIFY_JSON_REL_PATH)).ok();
    let verify_json_diff = build_unified_diff(
        VERIFY_JSON_REL_PATH,
        existing_verify_json.as_deref(),
        &verify_json,
    );

    let steps = build_steps(&github, &work_source, missing_secrets_count, &discovered);
    let status_command = build_status_command(&project_path);

    let mut report = RepoSetupReport {
        project_name,
        project_path,
        default_branch,
        lead,
        github,
        work_source,
        checks,
        missing_secrets_count,
        steps,
        agents_md_section,
        agents_md_diff,
        agents_md_exists,
        verify_json,
        verify_json_diff,
        setup_prompt: String::new(),
        status_command,
    };
    report.setup_prompt = copy_setup_prompt(&report);
    report
}

/// Render a live setup checklist in plain Markdown for external agents or CLI output.
pub fn format_markdown(report: &RepoSetupReport) -> String {
    let mut out = String::new();
    out.push_str(&format!("# Set up {}\n\n", report.project_name));
    out.push_str(&format!("{}\n\n", report.lead));

    out.push_str("## Steps\n\n");
    for (idx, step) in report.steps.iter().enumerate() {
        let mark = match step.state {
            StepStatus::Done => "x",
            StepStatus::Now | StepStatus::Later | StepStatus::Failed => " ",
        };
        if step.summary.is_empty() {
            out.push_str(&format!("- [{mark}] {}. {}\n", idx + 1, step.title));
        } else {
            out.push_str(&format!("- [{mark}] {}. {} — {}\n", idx + 1, step.title, step.summary));
        }
    }

    out.push_str("\n## Checks\n\n");
    for check in &report.checks {
        if check.kind == CheckKind::Secret {
            let key = check.env_key.as_deref().unwrap_or(&check.detail);
            match &check.note {
                Some(note) => out.push_str(&format!(
                    "- **{}** (`{}`): {} ({})\n",
                    check.label, key, check.status, note
                )),
                None => out.push_str(&format!(
                    "- **{}** (`{}`): {}\n",
                    check.label, key, check.status
                )),
            }
        } else if matches!(check.kind, CheckKind::StartApp | CheckKind::RunTests) && check.ready {
            out.push_str(&format!(
                "- **{}**: `{}` — {}\n",
                check.label, check.detail, check.status
            ));
        } else {
            out.push_str(&format!(
                "- **{}**: {} — {}\n",
                check.label, check.detail, check.status
            ));
        }
    }

    out.push_str("\n## Proposed AGENTS.md section\n\n```markdown\n");
    out.push_str(report.agents_md_section.trim_end());
    out.push_str("\n```\n");
    out
}

/// Build a copyable setup prompt so an agent can finish configuring and verifying the repo.
pub fn copy_setup_prompt(report: &RepoSetupReport) -> String {
    let mut lines = vec![
        format!(
            "Set up the repository `{}` at `{}` so agents can run and verify changes.",
            report.project_name, report.project_path
        ),
        String::new(),
        "Discovered checks:".into(),
    ];

    for check in &report.checks {
        if check.kind == CheckKind::Secret {
            let key = check.env_key.as_deref().unwrap_or(&check.detail);
            lines.push(format!("- {}: `{}` ({})", check.label, key, check.status));
        } else {
            lines.push(format!("- {}: `{}` ({})", check.label, check.detail, check.status));
        }
    }

    lines.push(String::new());
    lines.push("Tasks:".into());
    lines.push("1. Verify the start and test commands succeed in a clean checkout.".into());
    lines.push(
        "2. Add or update the `## How to run and verify` section in `AGENTS.md` with the confirmed commands."
            .into(),
    );
    if report.missing_secrets_count > 0 {
        let missing: Vec<&str> = report
            .checks
            .iter()
            .filter(|c| c.kind == CheckKind::Secret)
            .filter_map(|c| c.env_key.as_deref())
            .collect();
        lines.push(format!(
            "3. Note any optional test keys that are still unset ({}) without committing secret values.",
            missing.join(", ")
        ));
    }
    lines.push(format!(
        "You can re-check live status at any time with `{}`.",
        report.status_command
    ));
    lines.join("\n")
}

/// Save a missing test key into `<project>/.env.local` and return the refreshed setup report.
pub fn save_env_secret(project: &Path, key: &str, value: &str) -> Result<RepoSetupReport> {
    let key = key.trim();
    if key.contains('\0') || !is_valid_env_key(key) {
        bail!("Invalid environment variable name `{key}`. Use uppercase letters, digits, and underscores.");
    }
    if is_forbidden_env_key(key) {
        bail!("Refusing to write protected runtime variable `{key}` into .env.local.");
    }
    if value.contains('\0') {
        bail!("Test key values cannot contain null bytes.");
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        bail!("Enter a non-empty test key value for `{key}`.");
    }
    if trimmed.contains('\n') || trimmed.contains('\r') {
        bail!("Test key values must fit on a single line.");
    }

    let env_path = project.join(".env.local");
    refuse_symlink(&env_path)?;
    ensure_env_local_gitignored(project)?;
    let formatted_value = if trimmed.chars().any(|c| c.is_whitespace() || c == '#' || c == '"') {
        let escaped = trimmed.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        trimmed.to_string()
    };
    let assignment = format!("{key}={formatted_value}");

    let existing = fs::read_to_string(&env_path).unwrap_or_default();
    let mut replaced = false;
    let mut out_lines: Vec<String> = existing
        .lines()
        .map(|line| {
            if env_line_key(line).is_some_and(|existing_key| existing_key == key) {
                replaced = true;
                assignment.clone()
            } else {
                line.to_string()
            }
        })
        .collect();
    if !replaced {
        out_lines.push(assignment);
    }

    let mut content = out_lines.join("\n");
    content.push('\n');
    write_private_file(&env_path, content.as_bytes())
        .with_context(|| format!("Could not write {}", env_path.display()))?;

    Ok(inspect(project))
}

/// Write the synthesized `## How to run and verify` section into `AGENTS.md`
/// (and optionally `.terminalx/verify.json`) in `project`.
pub fn apply_setup_files(project: &Path, include_verify_json: bool) -> Result<RepoSetupApplyResult> {
    let report = inspect(project);
    let mut written_paths = Vec::new();

    let agents_md_path = project.join("AGENTS.md");
    refuse_symlink(&agents_md_path)?;
    let existing = fs::read_to_string(&agents_md_path).ok();
    let updated = match existing.as_deref() {
        Some(text) => upsert_agents_md_section(text, &report.agents_md_section),
        None => format!("# {}\n\n{}", report.project_name, report.agents_md_section),
    };
    fs::write(&agents_md_path, updated)
        .with_context(|| format!("Could not write {}", agents_md_path.display()))?;
    written_paths.push(agents_md_path.display().to_string());

    if include_verify_json {
        let verify_path = project.join(VERIFY_JSON_REL_PATH);
        if let Some(parent) = verify_path.parent() {
            refuse_symlink(parent)?;
            fs::create_dir_all(parent)
                .with_context(|| format!("Could not create {}", parent.display()))?;
            refuse_symlink(parent)?;
        }
        refuse_symlink(&verify_path)?;
        fs::write(&verify_path, &report.verify_json)
            .with_context(|| format!("Could not write {}", verify_path.display()))?;
        written_paths.push(verify_path.display().to_string());
    }

    Ok(RepoSetupApplyResult {
        written_paths,
        report: inspect(project),
    })
}

fn refuse_symlink(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            bail!("Refusing to write through symbolic link {}.", path.display());
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("Could not inspect {}", path.display())),
    }
}

fn ensure_env_local_gitignored(project: &Path) -> Result<()> {
    if !crate::git::is_repo(project) {
        return Ok(());
    }
    let output = Command::new("git")
        .arg("-C")
        .arg(project)
        .args(["check-ignore", "-q", ".env.local"])
        .output();
    match output {
        Ok(status) if status.status.success() => Ok(()),
        _ => bail!(
            "Refusing to write .env.local because it is not ignored by Git. Add `.env.local` to `.gitignore` first."
        ),
    }
}

fn is_forbidden_env_key(key: &str) -> bool {
    if key.starts_with("LD_") || key.starts_with("DYLD_") || key.starts_with("BASH_FUNC_") {
        return true;
    }
    matches!(
        key,
        "PATH"
            | "HOME"
            | "SHELL"
            | "IFS"
            | "ENV"
            | "BASH_ENV"
            | "ZDOTDIR"
            | "PROMPT_COMMAND"
            | "NODE_OPTIONS"
            | "NODE_PATH"
            | "PYTHONPATH"
            | "PYTHONSTARTUP"
            | "RUBYOPT"
            | "PERL5OPT"
            | "JAVA_TOOL_OPTIONS"
            | "_JAVA_OPTIONS"
            | "GIT_SSH_COMMAND"
            | "GIT_EXEC_PATH"
            | "GIT_TEMPLATE_DIR"
            | "GIT_CONFIG_PARAMETERS"
            | "GIT_ASKPASS"
            | "SSH_ASKPASS"
            | "CARGO_BUILD_RUSTC_WRAPPER"
            | "RUSTC_WRAPPER"
            | "HTTP_PROXY"
            | "HTTPS_PROXY"
            | "ALL_PROXY"
            | "NO_PROXY"
    )
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.write_all(bytes)?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::write(path, bytes)?;
        Ok(())
    }
}

fn is_valid_env_key(key: &str) -> bool {
    if key.is_empty() || key.len() > 128 {
        return false;
    }
    let mut chars = key.chars();
    let first_ok = chars
        .next()
        .is_some_and(|c| c.is_ascii_uppercase() || c == '_');
    first_ok && chars.all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

fn detect_project_name(project: &Path) -> String {
    if let Some(pkg) = read_package_json(project) {
        if let Some(name) = pkg.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
            return name.to_string();
        }
    }
    project
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("repository")
        .to_string()
}

fn detect_default_branch(project: &Path) -> Option<String> {
    if !crate::git::is_repo(project) {
        return None;
    }
    if let Ok(origin_head) = crate::git::run(project, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        let trimmed = origin_head.trim();
        let branch = trimmed.strip_prefix("origin/").unwrap_or(trimmed);
        if !branch.is_empty() {
            return Some(branch.to_string());
        }
    }
    crate::git::run(project, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s != "HEAD")
}

fn inspect_github(project: &Path, options: &ProbeOptions) -> GithubSetupState {
    let repo = options
        .github_repo_override
        .clone()
        .or_else(|| detect_github_repo(project));
    let gh_installed = options
        .gh_installed_override
        .unwrap_or_else(|| options.check_gh_cli && crate::github::gh_available());
    let gh_authenticated = options.gh_authenticated_override.unwrap_or_else(|| {
        if !options.check_gh_cli || !gh_installed {
            return false;
        }
        check_gh_authenticated()
    });

    let connected = repo.is_some() && (gh_authenticated || gh_installed);
    let summary = match (&repo, connected) {
        (Some(slug), true) => slug.clone(),
        (Some(slug), false) => format!("{slug} · Sign in with gh"),
        (None, _) => "No GitHub remote found".into(),
    };

    GithubSetupState {
        connected,
        repo,
        gh_installed,
        gh_authenticated,
        summary,
    }
}

fn detect_github_repo(project: &Path) -> Option<String> {
    if let Some(url) = crate::git::remote_url(project) {
        if let Some(slug) = crate::github::remote_repo(&url) {
            return Some(slug);
        }
    }
    // Fallback for lightweight or detached checkouts when git CLI is unavailable.
    let git_config = fs::read_to_string(project.join(".git/config")).ok()?;
    let mut in_origin = false;
    for line in git_config.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            in_origin = trimmed.eq_ignore_ascii_case("[remote \"origin\"]");
            continue;
        }
        if in_origin {
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim().eq_ignore_ascii_case("url") {
                    if let Some(slug) = crate::github::remote_repo(v.trim()) {
                        return Some(slug);
                    }
                }
            }
        }
    }
    None
}

fn check_gh_authenticated() -> bool {
    if std::env::var_os("GH_TOKEN").is_some_and(|v| !v.is_empty())
        || std::env::var_os("GITHUB_TOKEN").is_some_and(|v| !v.is_empty())
    {
        return true;
    }
    let Some(gh) = crate::binpath::resolve("gh") else {
        return false;
    };
    Command::new(gh)
        .args(["auth", "status"])
        .env("GH_PROMPT_DISABLED", "1")
        .env("NO_COLOR", "1")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn inspect_work_sources(
    project: &Path,
    github: &GithubSetupState,
    options: &ProbeOptions,
) -> WorkSourceState {
    let mut sources = Vec::new();
    let linear_on = options.linear_connected.unwrap_or_else(detect_linear_connected);
    if linear_on {
        sources.push("Linear".into());
    }
    let jira_on = options.jira_connected.unwrap_or(false);
    if jira_on {
        sources.push("Jira".into());
    }
    if github.repo.is_some() || project.join(".github/ISSUE_TEMPLATE").exists() {
        sources.push("GitHub Issues".into());
    }

    let connected = !sources.is_empty();
    let summary = if connected {
        sources.join(" · ")
    } else {
        "Not connected yet".into()
    };

    WorkSourceState {
        connected,
        sources,
        summary,
    }
}

fn detect_linear_connected() -> bool {
    let settings = crate::store::settings::load();
    settings
        .linear_viewer
        .as_deref()
        .is_some_and(|v| !v.trim().is_empty())
        || settings
            .linear_api_key
            .as_deref()
            .is_some_and(|v| !v.trim().is_empty())
}

fn read_verify_config(project: &Path) -> VerifyConfig {
    let path = project.join(VERIFY_JSON_REL_PATH);
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<VerifyConfig>(&raw).ok())
        .unwrap_or_default()
}

fn read_package_json(project: &Path) -> Option<Value> {
    let raw = fs::read_to_string(project.join("package.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

#[derive(Debug, Default)]
struct DiscoveredCommands {
    start_command: Option<String>,
    test_command: Option<String>,
    sign_in: Option<String>,
}

fn discover_commands(project: &Path) -> DiscoveredCommands {
    let mut discovered = DiscoveredCommands::default();

    // 1. Node / TypeScript (`package.json`)
    if let Some(pkg) = read_package_json(project) {
        let pm = detect_node_package_manager(project);
        if let Some(scripts) = pkg.get("scripts").and_then(Value::as_object) {
            for candidate in ["dev", "start", "serve", "tauri:dev"] {
                if scripts.get(candidate).and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                    discovered.start_command = Some(format_node_script(pm, candidate));
                    break;
                }
            }

            if let Some(test_script) = scripts.get("test").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                if test_script == "vitest" || test_script == "vitest run" || test_script.starts_with("vitest ") {
                    discovered.test_command = Some(if pm == "npm" {
                        "npx vitest run".into()
                    } else {
                        format!("{pm} vitest run")
                    });
                } else {
                    discovered.test_command = Some(format_node_script(pm, "test"));
                }
            } else if scripts.contains_key("test:unit") {
                discovered.test_command = Some(format_node_script(pm, "test:unit"));
            } else if has_node_dep(&pkg, "vitest") {
                discovered.test_command = Some(if pm == "npm" {
                    "npx vitest run".into()
                } else {
                    format!("{pm} vitest run")
                });
            }

            if scripts.contains_key("seed")
                || scripts.contains_key("db:seed")
                || scripts.contains_key("demo")
            {
                discovered.sign_in = Some("demo account".into());
            }
        }
    }

    // 2. Rust (`Cargo.toml`)
    if let Ok(cargo_toml) = fs::read_to_string(project.join("Cargo.toml")) {
        if discovered.start_command.is_none()
            && (project.join("src/main.rs").exists() || cargo_toml.contains("[[bin]]"))
        {
            discovered.start_command = Some("cargo run".into());
        }
        if discovered.test_command.is_none() {
            discovered.test_command = Some("cargo test".into());
        }
    }

    // 3. Go (`go.mod`)
    if project.join("go.mod").exists() {
        if discovered.start_command.is_none() && project.join("main.go").exists() {
            discovered.start_command = Some("go run .".into());
        }
        if discovered.test_command.is_none() {
            discovered.test_command = Some("go test ./...".into());
        }
    }

    // 4. Python (`pyproject.toml`, `pytest.ini`, `manage.py`)
    if discovered.start_command.is_none() && project.join("manage.py").exists() {
        discovered.start_command = Some("python3 manage.py runserver".into());
    }
    if discovered.test_command.is_none() {
        let has_pytest = project.join("pytest.ini").exists()
            || fs::read_to_string(project.join("pyproject.toml"))
                .map(|s| s.contains("pytest"))
                .unwrap_or(false);
        if has_pytest {
            discovered.test_command = Some("pytest".into());
        }
    }

    // 5. Makefile fallback
    if (discovered.start_command.is_none() || discovered.test_command.is_none())
        && project.join("Makefile").exists()
    {
        if let Ok(makefile) = fs::read_to_string(project.join("Makefile")) {
            if discovered.start_command.is_none() {
                if has_make_target(&makefile, "dev") {
                    discovered.start_command = Some("make dev".into());
                } else if has_make_target(&makefile, "run") {
                    discovered.start_command = Some("make run".into());
                }
            }
            if discovered.test_command.is_none() && has_make_target(&makefile, "test") {
                discovered.test_command = Some("make test".into());
            }
        }
    }

    // 6. Demo / seed sign-in hints
    if discovered.sign_in.is_none()
        && (project.join("prisma/seed.ts").exists()
            || project.join("prisma/seed.js").exists()
            || project.join("seed.sql").exists())
    {
        discovered.sign_in = Some("demo account".into());
    }

    discovered
}

fn detect_node_package_manager(project: &Path) -> &'static str {
    if project.join("pnpm-lock.yaml").exists() {
        "pnpm"
    } else if project.join("yarn.lock").exists() {
        "yarn"
    } else if project.join("bun.lock").exists() || project.join("bun.lockb").exists() {
        "bun"
    } else {
        "npm"
    }
}

fn format_node_script(pm: &str, script: &str) -> String {
    match pm {
        "npm" if matches!(script, "test" | "start") => format!("npm {script}"),
        "npm" | "bun" => format!("{pm} run {script}"),
        _ => format!("{pm} {script}"),
    }
}

fn has_node_dep(pkg: &Value, name: &str) -> bool {
    pkg.get("dependencies")
        .and_then(Value::as_object)
        .is_some_and(|deps| deps.contains_key(name))
        || pkg
            .get("devDependencies")
            .and_then(Value::as_object)
            .is_some_and(|deps| deps.contains_key(name))
}

fn has_make_target(makefile: &str, target: &str) -> bool {
    let prefix = format!("{target}:");
    makefile.lines().any(|line| {
        let trimmed = line.trim_start();
        trimmed.starts_with(&prefix) && !trimmed.starts_with('#')
    })
}

/// Collect only key names (never values) from local env files and process environment.
fn collect_configured_env_keys(project: &Path, options: &ProbeOptions) -> BTreeSet<String> {
    let mut keys = options.extra_env_keys.clone();
    if options.read_process_env {
        for (key, value) in std::env::vars_os() {
            if !value.is_empty() {
                if let Ok(name) = key.into_string() {
                    keys.insert(name);
                }
            }
        }
    }
    for filename in [".env", ".env.local", ".env.test", ".env.development.local"] {
        if let Ok(contents) = fs::read_to_string(project.join(filename)) {
            for (key, value) in parse_env_entries(&contents) {
                if !is_placeholder_or_empty(&value) {
                    keys.insert(key);
                }
            }
        }
    }
    keys
}

fn detect_missing_secrets(
    project: &Path,
    verify_config: &VerifyConfig,
    configured_keys: &BTreeSet<String>,
) -> Vec<SetupCheck> {
    let mut seen = BTreeSet::new();
    let mut checks = Vec::new();

    for filename in [".env.example", ".env.sample", ".env.template"] {
        let Ok(contents) = fs::read_to_string(project.join(filename)) else {
            continue;
        };
        for (key, template_value) in parse_env_entries(&contents) {
            if !seen.insert(key.clone()) {
                continue;
            }
            if !is_secret_env_key(&key) {
                continue;
            }
            if !is_placeholder_or_empty(&template_value) {
                continue;
            }
            if configured_keys.contains(&key) {
                continue;
            }
            checks.push(missing_secret_check(&key));
        }
    }

    for key in &verify_config.optional_secrets {
        let trimmed = key.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) || configured_keys.contains(trimmed) {
            continue;
        }
        checks.push(missing_secret_check(trimmed));
    }

    checks
}

fn missing_secret_check(key: &str) -> SetupCheck {
    SetupCheck {
        id: format!("secret:{key}"),
        kind: CheckKind::Secret,
        label: human_label_for_env_key(key),
        detail: key.to_string(),
        status: "Needs a test key".into(),
        tone: CheckTone::Attention,
        note: Some("You can add this later".into()),
        env_key: Some(key.to_string()),
        ready: false,
        passed_count: None,
    }
}

fn parse_env_entries(contents: &str) -> Vec<(String, String)> {
    let mut entries = Vec::new();
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
        let Some((raw_key, raw_val)) = line.split_once('=') else {
            continue;
        };
        let key = raw_key.trim();
        if !is_valid_env_key(key) {
            continue;
        }
        let value = strip_quotes(raw_val.trim()).to_string();
        entries.push((key.to_string(), value));
    }
    entries
}

fn env_line_key(raw_line: &str) -> Option<&str> {
    let line = raw_line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let line = line.strip_prefix("export ").map(str::trim).unwrap_or(line);
    let (key, _) = line.split_once('=')?;
    let key = key.trim();
    is_valid_env_key(key).then_some(key)
}

fn strip_quotes(value: &str) -> &str {
    if value.len() >= 2
        && ((value.starts_with('"') && value.ends_with('"'))
            || (value.starts_with('\'') && value.ends_with('\'')))
    {
        &value[1..value.len() - 1]
    } else {
        value
    }
}

fn is_secret_env_key(key: &str) -> bool {
    const SUFFIXES: &[&str] = &[
        "_KEY",
        "_SECRET",
        "_TOKEN",
        "_PASSWORD",
        "_PASS",
        "_DSN",
        "_PRIVATE_KEY",
        "_ACCESS_KEY",
        "_API_KEY",
        "_CLIENT_SECRET",
        "_WEBHOOK_SECRET",
    ];
    SUFFIXES.iter().any(|suffix| key.ends_with(suffix))
}

fn is_placeholder_or_empty(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.contains("your_")
        || lower.contains("your-")
        || lower.contains("changeme")
        || lower.contains("replace_me")
        || lower.contains("replace-me")
        || lower.contains("placeholder")
        || lower.contains("todo")
        || lower.contains("xxx")
        || (lower.starts_with('<') && lower.ends_with('>'))
}

fn human_label_for_env_key(key: &str) -> String {
    let prefix = key.split('_').next().unwrap_or(key);
    match prefix {
        "STRIPE" => "Stripe".into(),
        "OPENAI" => "OpenAI".into(),
        "ANTHROPIC" => "Anthropic".into(),
        "SENTRY" => "Sentry".into(),
        "RESEND" => "Resend".into(),
        "GITHUB" => "GitHub".into(),
        "LINEAR" => "Linear".into(),
        "SLACK" => "Slack".into(),
        "SUPABASE" => "Supabase".into(),
        "CLERK" => "Clerk".into(),
        "POSTHOG" => "PostHog".into(),
        "TWILIO" => "Twilio".into(),
        "SENDGRID" => "SendGrid".into(),
        "AWS" => "AWS".into(),
        "GOOGLE" => "Google".into(),
        "NEXTAUTH" => "NextAuth".into(),
        "AUTH" => "Auth".into(),
        "DATABASE" => "Database".into(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                None => "Secret".into(),
                Some(first) => {
                    let mut label = first.to_uppercase().to_string();
                    label.push_str(&chars.as_str().to_ascii_lowercase());
                    label
                }
            }
        }
    }
}

fn build_lead(discovered: &DiscoveredCommands, missing_secrets_count: usize) -> String {
    if discovered.start_command.is_none() && discovered.test_command.is_none() {
        return "TerminalX could not find run or test commands yet. Add them to AGENTS.md so agents can verify changes.".into();
    }
    match missing_secrets_count {
        0 => "Agents can run and test this project. Everything is ready for a first task.".into(),
        1 => "Agents can run and test this project. One check still needs a key.".into(),
        n => format!("Agents can run and test this project. {n} checks still need keys."),
    }
}

fn build_steps(
    github: &GithubSetupState,
    work_source: &WorkSourceState,
    missing_secrets_count: usize,
    discovered: &DiscoveredCommands,
) -> Vec<RepoSetupStep> {
    let verify_summary = match missing_secrets_count {
        0 if discovered.start_command.is_some() || discovered.test_command.is_some() => {
            "All checks ready".into()
        }
        0 => "Add run and test commands".into(),
        1 => "1 check needs a key".into(),
        n => format!("{n} checks need keys"),
    };

    let (github_state, work_state, verify_state, first_task_state) = if !github.connected {
        (StepStatus::Now, StepStatus::Later, StepStatus::Later, StepStatus::Later)
    } else if !work_source.connected {
        (StepStatus::Done, StepStatus::Now, StepStatus::Later, StepStatus::Later)
    } else {
        (StepStatus::Done, StepStatus::Done, StepStatus::Now, StepStatus::Later)
    };

    vec![
        RepoSetupStep {
            id: "github".into(),
            title: "Connect GitHub".into(),
            summary: github.summary.clone(),
            state: github_state,
        },
        RepoSetupStep {
            id: "work-source".into(),
            title: "Choose where work comes from".into(),
            summary: work_source.summary.clone(),
            state: work_state,
        },
        RepoSetupStep {
            id: "verify".into(),
            title: "Check that it runs".into(),
            summary: verify_summary,
            state: verify_state,
        },
        RepoSetupStep {
            id: "first-task".into(),
            title: "Start a first task".into(),
            summary: "Ready when you are".into(),
            state: first_task_state,
        },
    ]
}

fn build_agents_md_section(
    discovered: &DiscoveredCommands,
    missing_secrets: &[SetupCheck],
) -> String {
    let mut lines = vec![AGENTS_MD_HEADING.to_string(), String::new()];
    if let Some(start) = &discovered.start_command {
        lines.push(format!("- Start the app: `{start}`"));
    }
    if let Some(tests) = &discovered.test_command {
        lines.push(format!("- Run the tests: `{tests}`"));
    }
    if let Some(sign_in) = &discovered.sign_in {
        lines.push(format!("- Sign in: {sign_in}"));
    }
    if !missing_secrets.is_empty() {
        let keys: Vec<String> = missing_secrets
            .iter()
            .filter_map(|c| c.env_key.as_ref().map(|k| format!("`{k}`")))
            .collect();
        if !keys.is_empty() {
            lines.push(format!("- Optional test keys (in `.env.local`): {}", keys.join(", ")));
        }
    }
    if lines.len() == 2 {
        lines.push("- Add the commands to start the app and run the test suite here.".into());
    }
    lines.push(String::new());
    lines.join("\n")
}

/// Replace an existing `## How to run and verify` section or append it cleanly at the end.
pub fn upsert_agents_md_section(existing: &str, section: &str) -> String {
    let normalized_section = section.trim_end();
    let lines: Vec<&str> = existing.lines().collect();
    if let Some(start_idx) = lines
        .iter()
        .position(|line| line.trim().eq_ignore_ascii_case(AGENTS_MD_HEADING))
    {
        let mut end_idx = lines.len();
        for (idx, line) in lines.iter().enumerate().skip(start_idx + 1) {
            if line.starts_with("## ") || line.starts_with("# ") {
                end_idx = idx;
                break;
            }
        }
        let before = lines[..start_idx].join("\n");
        let after = lines[end_idx..].join("\n");
        let mut out = String::new();
        if !before.trim_end().is_empty() {
            out.push_str(before.trim_end());
            out.push_str("\n\n");
        }
        out.push_str(normalized_section);
        out.push('\n');
        if !after.trim().is_empty() {
            out.push('\n');
            out.push_str(after.trim_start_matches('\n'));
            if !out.ends_with('\n') {
                out.push('\n');
            }
        }
        return out;
    }

    let trimmed = existing.trim_end();
    if trimmed.is_empty() {
        format!("{normalized_section}\n")
    } else {
        format!("{trimmed}\n\n{normalized_section}\n")
    }
}

fn build_unified_diff(rel_path: &str, old: Option<&str>, new: &str) -> String {
    let old_text = old.unwrap_or("");
    if old.is_some() && old_text == new {
        return format!("No changes needed — {rel_path} already matches.\n");
    }

    let new_lines: Vec<&str> = new.lines().collect();
    if old.is_none() {
        let mut out = format!(
            "--- /dev/null\n+++ b/{rel_path}\n@@ -0,0 +1,{} @@\n",
            new_lines.len()
        );
        for line in new_lines {
            out.push('+');
            out.push_str(line);
            out.push('\n');
        }
        return out;
    }

    let old_lines: Vec<&str> = old_text.lines().collect();
    let mut prefix = 0;
    while prefix < old_lines.len() && prefix < new_lines.len() && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < old_lines.len().saturating_sub(prefix)
        && suffix < new_lines.len().saturating_sub(prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let ctx_before_start = prefix.saturating_sub(2);
    let old_change_end = old_lines.len() - suffix;
    let new_change_end = new_lines.len() - suffix;
    let ctx_after_end_old = (old_change_end + 2).min(old_lines.len());
    let ctx_after_end_new = (new_change_end + 2).min(new_lines.len());

    let old_count = ctx_after_end_old - ctx_before_start;
    let new_count = ctx_after_end_new - ctx_before_start;
    let mut out = format!(
        "--- a/{rel_path}\n+++ b/{rel_path}\n@@ -{},{} +{},{} @@\n",
        ctx_before_start + 1,
        old_count,
        ctx_before_start + 1,
        new_count
    );

    for line in &old_lines[ctx_before_start..prefix] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    for line in &old_lines[prefix..old_change_end] {
        out.push('-');
        out.push_str(line);
        out.push('\n');
    }
    for line in &new_lines[prefix..new_change_end] {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    for line in &old_lines[old_change_end..ctx_after_end_old] {
        out.push(' ');
        out.push_str(line);
        out.push('\n');
    }
    out
}

fn build_status_command(project_path: &str) -> String {
    if project_path.is_empty() {
        return "terminalx setup status --md".into();
    }
    let quoted = if project_path.chars().any(|c| c.is_whitespace() || c == '\'' || c == '"') {
        format!("'{}'", project_path.replace('\'', "'\\''"))
    } else {
        project_path.to_string()
    };
    format!("terminalx setup status --project {quoted} --md")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn test_options() -> ProbeOptions {
        ProbeOptions {
            check_gh_cli: false,
            gh_installed_override: Some(true),
            gh_authenticated_override: Some(true),
            github_repo_override: Some("acme/webapp".into()),
            linear_connected: Some(true),
            jira_connected: Some(false),
            extra_env_keys: BTreeSet::new(),
            read_process_env: false,
        }
    }

    #[test]
    fn probes_node_pnpm_repo_with_missing_env_secret_and_synthesizes_agents_md_diff() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::write(
            root.join("package.json"),
            r#"{
              "name": "webapp",
              "scripts": {
                "dev": "vite",
                "test": "vitest run",
                "seed": "tsx prisma/seed.ts"
              },
              "devDependencies": { "vitest": "^4.0.0" }
            }"#,
        )
        .unwrap();
        fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
        fs::write(
            root.join(".env.example"),
            "PORT=3000\nSTRIPE_SECRET_KEY=sk_test_your_key_here\nRESEND_API_KEY=\n",
        )
        .unwrap();
        fs::write(
            root.join(".env.local"),
            "RESEND_API_KEY=re_live_do_not_expose_this_value\n",
        )
        .unwrap();
        fs::write(root.join("AGENTS.md"), "# Webapp\n\nFollow the style guide.\n").unwrap();

        let report = inspect_with_options(root, &test_options());

        assert!(report.github.connected);
        assert_eq!(report.github.repo.as_deref(), Some("acme/webapp"));
        assert!(report.work_source.connected);
        assert!(report.work_source.sources.iter().any(|s| s == "Linear"));
        assert!(report.work_source.sources.iter().any(|s| s == "GitHub Issues"));

        let start = report.checks.iter().find(|c| c.kind == CheckKind::StartApp).expect("start check");
        assert_eq!(start.label, "Start the app");
        assert_eq!(start.detail, "pnpm dev");
        assert_eq!(start.status, "Works");
        assert_eq!(start.tone, CheckTone::Done);

        let tests = report.checks.iter().find(|c| c.kind == CheckKind::RunTests).expect("test check");
        assert_eq!(tests.label, "Run the tests");
        assert_eq!(tests.detail, "pnpm vitest run");
        assert_eq!(tests.status, "Works");

        let sign_in = report.checks.iter().find(|c| c.kind == CheckKind::SignIn).expect("sign in check");
        assert_eq!(sign_in.label, "Sign in");
        assert_eq!(sign_in.detail, "demo account");

        let secrets: Vec<&SetupCheck> = report.checks.iter().filter(|c| c.kind == CheckKind::Secret).collect();
        assert_eq!(secrets.len(), 1);
        assert_eq!(secrets[0].label, "Stripe");
        assert_eq!(secrets[0].env_key.as_deref(), Some("STRIPE_SECRET_KEY"));
        assert_eq!(secrets[0].status, "Needs a test key");
        assert_eq!(secrets[0].note.as_deref(), Some("You can add this later"));
        assert_eq!(secrets[0].tone, CheckTone::Attention);
        assert_eq!(report.missing_secrets_count, 1);

        let serialized = serde_json::to_string(&report).unwrap();
        assert!(!serialized.contains("re_live_do_not_expose_this_value"));

        assert_eq!(
            report.lead,
            "Agents can run and test this project. One check still needs a key."
        );
        assert_eq!(report.steps.len(), 4);
        assert_eq!(report.steps[0].state, StepStatus::Done);
        assert_eq!(report.steps[1].state, StepStatus::Done);
        assert_eq!(report.steps[2].state, StepStatus::Now);
        assert_eq!(report.steps[3].state, StepStatus::Later);

        assert!(report.agents_md_section.contains("## How to run and verify"));
        assert!(report.agents_md_section.contains("`pnpm dev`"));
        assert!(report.agents_md_section.contains("`pnpm vitest run`"));
        assert!(report.agents_md_diff.contains("+++ b/AGENTS.md"));
        assert!(report.agents_md_diff.contains("+## How to run and verify"));
        assert!(report.verify_json.contains("\"startCommand\": \"pnpm dev\""));
        assert!(report.verify_json_diff.contains("+++ b/.terminalx/verify.json"));
    }

    #[test]
    fn probes_rust_repo_and_reads_verify_json_passed_count() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::write(
            root.join("Cargo.toml"),
            "[package]\nname = \"engine\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        fs::create_dir_all(root.join(".terminalx")).unwrap();
        fs::write(
            root.join(".terminalx/verify.json"),
            r#"{"lastTestPassedCount": 148}"#,
        )
        .unwrap();

        let report = inspect_with_options(root, &test_options());

        let start = report.checks.iter().find(|c| c.kind == CheckKind::StartApp).expect("start check");
        assert_eq!(start.detail, "cargo run");
        let tests = report.checks.iter().find(|c| c.kind == CheckKind::RunTests).expect("test check");
        assert_eq!(tests.detail, "cargo test");
        assert_eq!(tests.status, "148 passed");
        assert_eq!(tests.passed_count, Some(148));
        assert_eq!(report.missing_secrets_count, 0);
        assert_eq!(
            report.lead,
            "Agents can run and test this project. Everything is ready for a first task."
        );
    }

    #[test]
    fn formats_markdown_status_and_setup_prompt_for_agents() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::write(
            root.join("package.json"),
            r#"{"name": "billing", "scripts": {"dev": "next dev", "test": "vitest run"}}"#,
        )
        .unwrap();
        fs::write(root.join("pnpm-lock.yaml"), "lockfileVersion: '9.0'\n").unwrap();
        fs::write(root.join(".env.example"), "STRIPE_SECRET_KEY=\n").unwrap();

        let report = inspect_with_options(root, &test_options());
        let md = format_markdown(&report);
        assert!(md.starts_with("# Set up "));
        assert!(md.contains("Connect GitHub"));
        assert!(md.contains("acme/webapp"));
        assert!(md.contains("`pnpm dev`"));
        assert!(md.contains("`pnpm vitest run`"));
        assert!(md.contains("STRIPE_SECRET_KEY"));
        assert!(md.contains("Needs a test key"));
        assert!(md.contains("## How to run and verify"));

        let prompt = copy_setup_prompt(&report);
        assert!(prompt.contains("AGENTS.md"));
        assert!(prompt.contains("pnpm dev"));
        assert!(prompt.contains("pnpm vitest run"));
        assert!(prompt.contains("STRIPE_SECRET_KEY"));
    }

    #[test]
    fn saves_env_secret_to_env_local_without_leaking_value_and_updates_status() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::write(
            root.join("package.json"),
            r#"{"name": "shop", "scripts": {"dev": "vite", "test": "vitest run"}}"#,
        )
        .unwrap();
        fs::write(root.join(".env.example"), "STRIPE_SECRET_KEY=\n").unwrap();

        assert!(save_env_secret(root, "bad-key!", "val").is_err());
        assert!(save_env_secret(root, "STRIPE_SECRET_KEY", "   ").is_err());

        save_env_secret(root, "STRIPE_SECRET_KEY", "sk_test_example_12345").unwrap();
        let env_local = fs::read_to_string(root.join(".env.local")).unwrap();
        assert!(env_local.contains("STRIPE_SECRET_KEY=sk_test_example_12345"));

        let refreshed = inspect_with_options(root, &test_options());
        assert_eq!(refreshed.missing_secrets_count, 0);
        let serialized = serde_json::to_string(&refreshed).unwrap();
        assert!(!serialized.contains("sk_test_example_12345"));
    }

    #[test]
    fn applies_agents_md_section_idempotently_and_replaces_existing_section() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        fs::write(
            root.join("package.json"),
            r#"{"name": "docs", "scripts": {"dev": "vite", "test": "vitest run"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("AGENTS.md"),
            "# Docs\n\n## How to run and verify\n\n- Old line\n\n## Rules\n\nKeep it plain.\n",
        )
        .unwrap();

        let applied = apply_setup_files(root, true).unwrap();
        assert!(applied.written_paths.iter().any(|p| p.ends_with("AGENTS.md")));
        assert!(applied.written_paths.iter().any(|p| p.ends_with(".terminalx/verify.json")));

        let contents = fs::read_to_string(root.join("AGENTS.md")).unwrap();
        assert!(contents.contains("## How to run and verify"));
        assert!(!contents.contains("- Old line"));
        assert!(contents.contains("## Rules\n\nKeep it plain."));
        assert!(root.join(".terminalx/verify.json").exists());
    }
}
