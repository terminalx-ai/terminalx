//! Attached projects: Git checkouts and ordinary folders the reader has opened.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ProjectKind {
    #[default]
    Git,
    Folder,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ProjectIcon {
    /// A shared Lucide icon id (e.g. `rocket`, `terminal`).
    Icon { id: String },
    /// An emoji string (e.g. `🚀`, `🦀`).
    Emoji { value: String },
    /// Explicit GitHub owner avatar (e.g. `procyonlabs`).
    Github { owner: String },
}

fn validate_project_icon(icon: &ProjectIcon) -> Result<ProjectIcon> {
    match icon {
        ProjectIcon::Icon { id } => {
            let trimmed = id.trim();
            anyhow::ensure!(
                !trimmed.is_empty()
                    && trimmed.len() <= 64
                    && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
                "Invalid project icon id."
            );
            Ok(ProjectIcon::Icon { id: trimmed.to_string() })
        }
        ProjectIcon::Emoji { value } => {
            let trimmed = value.trim();
            anyhow::ensure!(
                !trimmed.is_empty() && trimmed.len() <= 32 && !trimmed.chars().any(|c| c.is_control()),
                "Invalid project emoji."
            );
            Ok(ProjectIcon::Emoji { value: trimmed.to_string() })
        }
        ProjectIcon::Github { owner } => {
            let trimmed = owner.trim();
            anyhow::ensure!(
                !trimmed.is_empty()
                    && trimmed.len() <= 100
                    && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'),
                "Invalid GitHub owner."
            );
            Ok(ProjectIcon::Github { owner: trimmed.to_string() })
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub path: String,
    pub name: String,
    #[serde(default)]
    pub kind: ProjectKind,
    #[serde(default)]
    pub last_opened: Option<String>,
    /// Accent for the mascot and badges; a token name like `blue`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Pixel mascot id; the folder icon when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mascot: Option<String>,
    /// Absolute path of an image the reader chose instead of a mascot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logo: Option<String>,
    /// Chosen icon (Lucide icon, emoji, or GitHub owner avatar) from the icon picker (PRO-185).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<ProjectIcon>,
    #[serde(default)]
    pub pinned: bool,
    /// Left out of the sidebar; its sessions keep running.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
    #[serde(default)]
    pub archived: bool,
    /// How a session started from an issue is carried on to a pull request, a
    /// review and a merge. Absent is every default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issue_pipeline: Option<IssuePipelineSettings>,
    /// Legacy persisted preference, retained for compatibility only. Issue
    /// approval is deletion-only and never consults this field.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent_issue_updates: bool,
    /// What the reader calls a branch in the sidebar, by branch name. A
    /// branch with none goes by its own name.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub branch_labels: BTreeMap<String, String>,
    /// This computer's scripts; repository files are resolved by `configuration::setup_script` and `configuration::archive_script`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scripts: Option<RepositoryScripts>,
    /// Run-menu actions saved for this project, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<RepositoryActionEntry>,
    /// Preview URL templates with $PORT / $PORT_n, expanded against a session's ports, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preview_urls: Vec<PreviewUrlEntry>,
    /// Local repository choices; file-based layers are resolved separately.
    #[serde(default)]
    pub repository_settings: RepositorySettings,
    /// Fields a newer build wrote, kept as they are so saving here never drops them.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

/// The Scripts page's values saved on this computer. They are the user layer
/// of `configuration::setup_script` and `configuration::archive_script`, which the workspace hooks read: repository
/// files and managed policy can take precedence over them.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct RepositoryScripts {
    pub setup: String,
    pub archive: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_timeout_minutes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepositoryActionEntry {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub command: String,
    pub run_after_setup: bool,
    pub concurrent: bool,
    pub hidden: bool,
}

impl Default for RepositoryActionEntry {
    fn default() -> Self {
        Self { id: String::new(), name: String::new(), icon: "terminal".into(), command: String::new(), run_after_setup: false, concurrent: false, hidden: false }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreviewUrlEntry {
    pub id: String,
    pub name: String,
    pub url: String,
}

const MAX_REPOSITORY_ENTRIES: usize = 100;

fn normalized_name(name: &str) -> String {
    name.trim().to_lowercase()
}

fn validate_actions(actions: &[RepositoryActionEntry]) -> Result<()> {
    anyhow::ensure!(actions.len() <= MAX_REPOSITORY_ENTRIES, "At most {MAX_REPOSITORY_ENTRIES} actions.");
    let (mut names, mut ids) = (std::collections::HashSet::new(), std::collections::HashSet::new());
    for a in actions {
        anyhow::ensure!(!a.id.trim().is_empty() && ids.insert(a.id.as_str()), "Every action needs a unique id.");
        // Its run's tab is named by the id, and tab names have a length limit (PRO-363).
        anyhow::ensure!(a.id.len() <= crate::action_runner::MAX_ACTION_ID, "Action \"{}\" has an id longer than {} characters.", a.name, crate::action_runner::MAX_ACTION_ID);
        anyhow::ensure!(!a.name.trim().is_empty() && a.name.len() <= 200, "Every action needs a name of at most 200 characters.");
        anyhow::ensure!(names.insert(normalized_name(&a.name)), "Action names must be unique.");
        anyhow::ensure!(!a.command.trim().is_empty(), "Action \"{}\" needs a command.", a.name);
        anyhow::ensure!(a.command.len() <= 65_536, "An action command must be at most 64 KiB.");
        anyhow::ensure!(a.icon.len() <= 200, "Action icon is too long.");
    }
    Ok(())
}

fn validate_preview_urls(urls: &[PreviewUrlEntry]) -> Result<()> {
    anyhow::ensure!(urls.len() <= MAX_REPOSITORY_ENTRIES, "At most {MAX_REPOSITORY_ENTRIES} preview URLs.");
    let (mut names, mut ids) = (std::collections::HashSet::new(), std::collections::HashSet::new());
    for u in urls {
        anyhow::ensure!(!u.id.trim().is_empty() && ids.insert(u.id.as_str()), "Every preview URL needs a unique id.");
        anyhow::ensure!(!u.name.trim().is_empty() && u.name.len() <= 200, "Every preview URL needs a name of at most 200 characters.");
        anyhow::ensure!(names.insert(normalized_name(&u.name)), "Preview URL names must be unique.");
        anyhow::ensure!(!u.url.trim().is_empty() && u.url.len() <= 2_048, "Every preview URL needs a URL of at most 2048 characters.");
    }
    Ok(())
}

/// Only this store; the hooks use `configuration::setup_script` and `configuration::archive_script` for every layer.
pub fn scripts(path: &Path) -> Result<RepositoryScripts> {
    let canonical = |path: &Path| crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let target = canonical(path);
    Ok(load()?.projects.into_iter().find(|project| canonical(Path::new(&project.path)) == target)
        .and_then(|project| project.scripts).unwrap_or_default())
}

const MAX_PROMPT_BYTES: usize = 16 * 1024;

/// Per-repository agent prompts (PRO-181): general instructions passed at launch
/// plus action prompts read by Git actions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepositoryPrompts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub general: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create_pr: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fix_checks: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolve_conflicts: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch_names: Option<String>,
}

impl RepositoryPrompts {
    pub fn is_empty(&self) -> bool {
        self.general.is_none()
            && self.review.is_none()
            && self.create_pr.is_none()
            && self.fix_checks.is_none()
            && self.resolve_conflicts.is_none()
            && self.branch_names.is_none()
    }

    fn normalize_and_validate(&mut self) -> Result<()> {
        for (name, slot) in [
            ("General instructions", &mut self.general),
            ("Review", &mut self.review),
            ("Create pull request", &mut self.create_pr),
            ("Fix failing checks", &mut self.fix_checks),
            ("Resolve conflicts", &mut self.resolve_conflicts),
            ("Branch names", &mut self.branch_names),
        ] {
            *slot = match slot.as_deref() {
                Some(raw) if !raw.trim().is_empty() => {
                    anyhow::ensure!(!raw.contains('\0'), "{name} prompt cannot contain NUL bytes.");
                    anyhow::ensure!(raw.len() <= MAX_PROMPT_BYTES, "{name} prompt must be at most 16 KiB.");
                    Some(raw.trim().to_string())
                }
                _ => None,
            };
        }
        Ok(())
    }
}

fn validate_git_ref_setting(label: &str, value: Option<&str>, max_len: usize) -> Result<Option<String>> {
    let Some(trimmed) = value.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    anyhow::ensure!(trimmed.len() <= max_len, "{label} is too long.");
    anyhow::ensure!(!trimmed.starts_with('-'), "{label} cannot start with '-'.");
    anyhow::ensure!(
        !trimmed.chars().any(|c| c.is_control() || c.is_whitespace()),
        "{label} cannot contain whitespace or control characters."
    );
    Ok(Some(trimmed.to_string()))
}

/// Repository choices stored with the project, keyed by its canonical path.
/// Keep this layer separate from effective settings supplied by repository files.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepositorySettings {
    pub files_to_copy: Vec<String>,
    /// Per-project override for where new worktrees go (PRO-202). Absent follows global `worktreeDir`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_dir: Option<String>,
    /// Default base branch/ref for new workspaces in this repository (PRO-181).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_base_branch: Option<String>,
    /// Preferred Git remote for this repository (PRO-181). Absent uses `origin`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    /// Repository-level general and Git-action prompts (PRO-181).
    #[serde(default, skip_serializing_if = "RepositoryPrompts::is_empty")]
    pub prompts: RepositoryPrompts,
}

pub fn repository_settings(path: &Path) -> Result<RepositorySettings> {
    let canonical = canonical_directory(&path.to_string_lossy())?;
    Ok(load()?.projects.into_iter().find(|p| p.path == canonical)
        .map(|p| p.repository_settings).unwrap_or_default())
}

/// Per-repository prompts for `path` (falling back to default when unattached).
pub fn repository_prompts(path: &Path) -> RepositoryPrompts {
    repository_settings(path).map(|s| s.prompts).unwrap_or_default()
}

/// Per-repository General prompt to append at agent tab launch (PRO-181).
pub fn repository_general_prompt(path: &Path) -> Option<String> {
    repository_prompts(path)
        .general
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// The kinds of change a project marks as always needing a person to merge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProtectedCategories {
    /// Database migrations and schema files.
    pub migrations: bool,
    /// Production deploy and CI configuration.
    pub deploy: bool,
    /// Anything the reviewer's security pass flagged.
    pub security: bool,
    /// The project's own patterns, in `.gitignore` syntax.
    pub paths: Vec<String>,
}

impl Default for ProtectedCategories {
    fn default() -> Self {
        Self { migrations: true, deploy: true, security: true, paths: Vec::new() }
    }
}

/// A project's issue pipeline. The Rust side reads it when a turn ends and
/// when a merge is decided, with no window open, so it lives here and not in
/// the webview's preferences.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IssuePipelineSettings {
    /// Off leaves a session started from an issue as it always was: the agent
    /// writes code and nothing follows.
    pub enabled: bool,
    /// The project's own choice for what "Merge when green" starts at in a new
    /// session, for every session. `None` until one is made: then a session
    /// started from an issue starts with it on and any other with it off
    /// (`auto_merge_at_start`). Each pipeline has its own switch after that.
    /// Never written as `null`, which an older runtime could not read.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_merge: Option<bool>,
    /// The project is in Trial: its runs stop at Ready to merge and record
    /// what automatic merge would have done. `auto_merge` is then stored as
    /// `false`, so a build that does not know Trial never merges either. Set
    /// for a project that is new (`IssuePipelineSettings::for_new_project`) or
    /// by a person, and cleared only by [`leave_trial`].
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "trial_flag")]
    pub trial: Option<bool>,
    /// Which new sessions start in Trial: `issues`, `all` or `off`. Absent or
    /// unknown is `issues`. Kept apart from `auto_merge`, which Trial overwrites.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "text_or_none")]
    pub trial_sessions: Option<String>,
    /// What a failed check starts by itself. Absent is nothing, and a save
    /// without it keeps it: an older app leaves it out.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "fix_checks_or_none")]
    pub fix_checks: Option<FixChecks>,
    /// The same for "Resolve conflicts automatically" (`resolve_conflicts_at_start`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolve_conflicts: Option<bool>,
    #[serde(deserialize_with = "review_rounds")]
    pub max_resolutions: u32,
    /// A person presses merge whatever the switch says: for a repository that
    /// deploys from its default branch.
    pub require_person: bool,
    /// How many reviews a pull request gets before it is left to a person.
    #[serde(deserialize_with = "review_rounds")]
    pub max_rounds: u32,
    /// What becomes of findings too small to hold a merge: `mend`, `ticket`
    /// or `leave`. Absent or unknown is `mend` ([`SmallFindings`]).
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "text_or_none")]
    pub small_findings: Option<String>,
    /// `merge`, `squash` or `rebase`.
    #[serde(deserialize_with = "merge_method")]
    pub merge_method: String,
    pub protected: ProtectedCategories,
    /// Checks that never hold a merge, by a part of their name. Only for
    /// checks branch protection does not require.
    pub ignored_checks: Vec<String>,
    /// Explicit opt-in for repositories without CI. Never overrides reported
    /// checks, pending workflows/suites, required checks or unreadable evidence.
    pub allow_no_ci: bool,
    pub local_check_command: Option<String>,
    pub local_checks_only: bool,
    /// The model the reviewer runs on (PRO-278). Absent: the author's own,
    /// as it always was. A review reads a diff; it need not cost what
    /// writing the change did. Used when the author's agent offers it.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "blank_is_none")]
    pub reviewer_model: Option<String>,
    /// The reviewer's effort. Absent: the author's with the author's model,
    /// the model's own default with a reviewer model.
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "blank_is_none")]
    pub reviewer_effort: Option<String>,
    /// For bug issues: require reproducing the bug (failing test or verified
    /// repro) before editing production code.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reproduce_bugs_first: bool,
    /// For feature issues: pause for human plan approval before creating a
    /// branch or editing code.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub approve_feature_plans: bool,
    /// For question issues: answer directly without creating a branch or pull request.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub answer_questions_without_branch: bool,
}

/// A choice saved as an empty string is no choice.
fn blank_is_none<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(Option::<String>::deserialize(d)?.map(|text| text.trim().to_string()).filter(|text| !text.is_empty()))
}

/// Findings of low severity never hold a merge, so without this they would be
/// merged and forgotten.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SmallFindings {
    /// Sent to the author once before the merge. What is still open after
    /// that goes into a follow-up issue.
    Mend,
    /// Merged as they are, and put into a follow-up issue.
    Ticket,
    /// Only in the review on the pull request.
    Leave,
}

impl SmallFindings {
    pub fn name(self) -> &'static str {
        match self {
            Self::Mend => "mend",
            Self::Ticket => "ticket",
            Self::Leave => "leave",
        }
    }
}

/// Fixing failed checks without being asked. On unless the project turned it off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FixChecks {
    pub enabled: bool,
    /// Fixes per pull request before a person is asked.
    #[serde(deserialize_with = "fix_rounds")]
    pub max_rounds: u32,
    /// Run failed Actions jobs once more on the same commit before a fix.
    pub rerun_first: bool,
}

impl Default for FixChecks {
    fn default() -> Self {
        Self { enabled: true, max_rounds: 3, rerun_first: true }
    }
}

/// A hand-edited count is kept inside the range the setting offers.
fn fix_rounds<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<u32, D::Error> {
    let rounds = serde_json::Value::deserialize(d)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(rounds.filter(|value| (1..=5).contains(value)).unwrap_or(3))
}

/// One that cannot be read is off, and costs no other setting: nothing is
/// fixed and pushed by itself on a value nobody can tell the meaning of.
fn fix_checks_or_none<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<FixChecks>, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::Null => None,
        value => Some(Some(value).filter(serde_json::Value::is_object).and_then(|value| serde_json::from_value(value).ok()).unwrap_or(FixChecks { enabled: false, ..Default::default() })),
    })
}

/// Absent, `null` and `false` are not in Trial. Anything else is, so a value
/// that cannot be read never lets the project merge by itself.
fn trial_flag<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<bool>, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::Null | serde_json::Value::Bool(false) => None,
        _ => Some(true),
    })
}

fn text_or_none<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    Ok(serde_json::Value::deserialize(d)?.as_str().map(str::to_owned))
}

pub const DEFAULT_REVIEW_ROUNDS: u32 = 3;
pub const MAX_REVIEW_ROUNDS: u32 = 10;

/// A hand-edited round count is kept inside the range the setting offers.
fn review_rounds<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<u32, D::Error> {
    let rounds = serde_json::Value::deserialize(d)?.as_u64().and_then(|value| u32::try_from(value).ok());
    Ok(rounds.filter(|value| (1..=MAX_REVIEW_ROUNDS).contains(value)).unwrap_or(DEFAULT_REVIEW_ROUNDS))
}

fn merge_method<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    let method = Option::<String>::deserialize(d)?.unwrap_or_default();
    Ok(if matches!(method.as_str(), "merge" | "squash" | "rebase") { method } else { "merge".into() })
}

impl Default for IssuePipelineSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_merge: None,
            trial: None,
            trial_sessions: None,
            fix_checks: None,
            resolve_conflicts: None,
            max_resolutions: 3,
            require_person: false,
            max_rounds: DEFAULT_REVIEW_ROUNDS,
            small_findings: None,
            merge_method: "merge".into(),
            protected: ProtectedCategories::default(),
            ignored_checks: Vec::new(),
            allow_no_ci: false,
            local_check_command: None,
            local_checks_only: false,
            reviewer_model: None,
            reviewer_effort: None,
            reproduce_bugs_first: false,
            approve_feature_plans: false,
            answer_questions_without_branch: false,
        }
    }
}

impl IssuePipelineSettings {
    pub fn small_findings(&self) -> SmallFindings {
        match self.small_findings.as_deref() {
            Some("ticket") => SmallFindings::Ticket,
            Some("leave") => SmallFindings::Leave,
            _ => SmallFindings::Mend,
        }
    }

    /// What a project starts with when it is first added: Trial. Nothing else
    /// puts a project in it but a person, so reading, saving or updating
    /// never changes one that was there before.
    fn for_new_project() -> Self {
        Self { auto_merge: Some(false), trial: Some(true), ..Self::default() }
    }

    pub fn in_trial(&self) -> bool {
        self.trial == Some(true)
    }

    pub fn fix_checks(&self) -> FixChecks {
        self.fix_checks.clone().unwrap_or_default()
    }

    /// Whether a new session that nobody chose it for starts in Trial.
    pub fn trial_at_start(&self, from_issue: bool) -> bool {
        self.in_trial() && match self.trial_sessions.as_deref() {
            Some("all") => true,
            Some("off") => false,
            _ => from_issue,
        }
    }

    /// What is stored when `self` is saved over `current`. A project in Trial
    /// stays in it, whatever the save says: an older app leaves `trial` out.
    /// One that leaves automatic merge out has it stored as off, and hears so.
    fn saved_over(mut self, current: &Self) -> Result<Self> {
        if current.in_trial() {
            if self.auto_merge == Some(true) {
                return Err(crate::issue_pipeline::engine::Refused(crate::issue_pipeline::trial::PROJECT_HELD.into()).into());
            }
            if !self.in_trial() && self.trial_sessions.is_none() {
                self.trial_sessions = current.trial_sessions.clone();
            }
            self.trial = Some(true);
        }
        if self.in_trial() { self.auto_merge = Some(false); }
        if self.fix_checks.is_none() { self.fix_checks = current.fix_checks.clone(); }
        self.fix_checks = self.fix_checks.filter(|fix| *fix != FixChecks::default());
        if self.small_findings.is_none() { self.small_findings = current.small_findings.clone(); }
        self.small_findings = self.small_findings.filter(|choice| choice != SmallFindings::Mend.name());
        Ok(self)
    }

    /// What "Merge when green" starts at for a new session that nobody chose
    /// it for: the project's choice, else on for a session started from an
    /// issue (#700) and off for any other. Never on where a person does the
    /// merge, or in Trial. A cloud workspace, which never merges, is the caller's to rule out.
    pub fn auto_merge_at_start(&self, from_issue: bool) -> bool {
        !self.require_person && !self.in_trial() && self.auto_merge.unwrap_or(from_issue)
    }

    /// What "Resolve conflicts automatically" starts at, as `auto_merge_at_start`.
    pub fn resolve_conflicts_at_start(&self, from_issue: bool) -> bool {
        self.resolve_conflicts.unwrap_or(from_issue)
    }

    /// The model and effort a reviewer of this project runs on, for an
    /// author on `harness` running `model` at `effort`. The project's
    /// reviewer model when that agent offers it (`models` is what its CLI
    /// lists), else the author's. An effort the chosen model does not offer
    /// is not sent to it.
    pub fn reviewer_choice(&self, harness: &str, model: &str, effort: Option<&str>, models: &[crate::models::Model]) -> (String, Option<String>) {
        let listed = |id: &str| models.iter().find(|candidate| candidate.harness == harness && candidate.id == id);
        let offers = |id: &str, effort: &str| listed(id).is_some_and(|model| model.efforts.iter().any(|offered| offered == effort));
        match self.reviewer_model.as_deref().filter(|id| listed(id).is_some()) {
            // Its own effort when it offers it; otherwise the model's default, never the author's.
            Some(chosen) => (chosen.to_string(), self.reviewer_effort.clone().filter(|effort| offers(chosen, effort))),
            None => (model.to_string(), self.reviewer_effort.clone().filter(|effort| offers(model, effort)).or_else(|| effort.map(str::to_owned))),
        }
    }

    /// Before #700 every save wrote both switches, `false` unless turned on,
    /// so a stored `false` from then is no choice: read it as none made.
    fn forget_unchosen_switches(&mut self) {
        // Trial is newer than that, and stores its `false` on purpose.
        if self.auto_merge == Some(false) && !self.in_trial() { self.auto_merge = None; }
        if self.resolve_conflicts == Some(false) { self.resolve_conflicts = None; }
    }
}

/// A project as a screen is given it: `fixChecks` and `smallFindings` are
/// always there, whether or not anybody chose. A screen offers either only
/// then, since an app that cannot do it leaves it out. The store keeps a
/// choice alone.
pub fn shown(mut project: Project) -> Project {
    let settings = shown_settings(project.issue_pipeline.take().unwrap_or_default());
    project.issue_pipeline = Some(settings);
    project
}

/// [`shown`], for the settings alone.
pub fn shown_settings(mut settings: IssuePipelineSettings) -> IssuePipelineSettings {
    settings.fix_checks = Some(settings.fix_checks());
    settings.small_findings = Some(settings.small_findings().name().into());
    settings
}

/// The pipeline settings of the project at `path`: every default for a
/// project that set none. An error when the store cannot be read or the
/// project is no longer attached, so that the defaults are never taken for
/// the settings of a project that keeps the merge for a person.
pub fn issue_pipeline_settings(path: &str) -> Result<IssuePipelineSettings> {
    let project = load()?.projects.into_iter().find(|p| p.path == path).with_context(|| format!("The project at {path} is no longer attached."))?;
    Ok(project.issue_pipeline.unwrap_or_default())
}

/// Fields a reader can change from the project menu. `Some(None)` clears.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub color: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub mascot: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub logo: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option_icon")]
    pub icon: Option<Option<ProjectIcon>>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub hidden: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub issue_pipeline: Option<IssuePipelineSettings>,
    #[serde(default)]
    pub agent_issue_updates: Option<bool>,
    #[serde(default)]
    pub branch_label: Option<BranchLabel>,
    #[serde(default)]
    pub scripts: Option<RepositoryScripts>,
    #[serde(default)]
    pub repository_settings: Option<RepositorySettings>,
    /// Replaces the saved actions; an empty list clears them.
    #[serde(default)]
    pub actions: Option<Vec<RepositoryActionEntry>>,
    /// Replaces the saved preview URLs; an empty list clears them.
    #[serde(default)]
    pub preview_urls: Option<Vec<PreviewUrlEntry>>,
}

/// One branch's sidebar label; none, or a blank one, clears it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchLabel {
    pub branch: String,
    #[serde(default)]
    pub label: Option<String>,
}

fn double_option<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<Option<String>>, D::Error> {
    Ok(Some(Option::<String>::deserialize(d)?))
}

fn double_option_icon<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<Option<ProjectIcon>>, D::Error> {
    Ok(Some(Option::<ProjectIcon>::deserialize(d)?))
}

pub fn update(path: &str, mut patch: ProjectPatch) -> Result<Project> {
    if let Some(settings) = &mut patch.repository_settings {
        crate::worktree_files::validate_patterns(&settings.files_to_copy)?;
        settings.worktree_dir = match settings.worktree_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(raw) => Some(crate::worktree_dir::validate(raw, Some(Path::new(path)))?),
            None => None,
        };
        settings.default_base_branch = validate_git_ref_setting("Default base branch", settings.default_base_branch.as_deref(), 256)?;
        settings.remote = validate_git_ref_setting("Remote", settings.remote.as_deref(), 128)?;
        settings.prompts.normalize_and_validate()?;
    }
    if let Some(actions) = &patch.actions {
        validate_actions(actions)?;
    }
    if let Some(urls) = &patch.preview_urls {
        validate_preview_urls(urls)?;
    }
    let mut f = load()?;
    let p = f.projects.iter_mut().find(|p| p.path == path).with_context(|| format!("project {path} is not attached"))?;
    if let Some(settings) = &patch.repository_settings {
        let only_files_patch = settings.worktree_dir == p.repository_settings.worktree_dir
            && settings.default_base_branch == p.repository_settings.default_base_branch
            && settings.remote == p.repository_settings.remote
            && settings.prompts == p.repository_settings.prompts;
        if (settings.files_to_copy != p.repository_settings.files_to_copy || only_files_patch)
            && crate::worktree_files::has_include_file(Path::new(path))?
        {
            anyhow::bail!("Patterns come from this repository's .worktreeinclude");
        }
    }
    // Refused before anything is changed.
    let settings = patch.issue_pipeline.map(|v| v.saved_over(&p.issue_pipeline.clone().unwrap_or_default())).transpose()?;
    if let Some(n) = patch.name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()) {
        p.name = n;
    }
    if let Some(c) = patch.color {
        p.color = c;
    }
    if let Some(m) = patch.mascot {
        if m.is_some() {
            p.logo = None;
            p.icon = None;
        }
        p.mascot = m;
    }
    if let Some(l) = patch.logo {
        if l.is_some() {
            p.icon = None;
            p.mascot = None;
        }
        p.logo = l;
    }
    if let Some(icon) = patch.icon {
        let validated = icon.map(|value| validate_project_icon(&value)).transpose()?;
        if validated.is_some() {
            p.logo = None;
            p.mascot = None;
        }
        p.icon = validated;
    }
    if let Some(v) = patch.pinned {
        p.pinned = v;
    }
    if let Some(v) = patch.hidden {
        p.hidden = v;
    }
    if let Some(v) = patch.archived {
        p.archived = v;
    }
    if let Some(v) = settings {
        // Every default is stored as nothing, so a project nobody configured
        // follows the defaults of whichever build reads it.
        p.issue_pipeline = (v != IssuePipelineSettings::default()).then_some(v);
    }
    if let Some(v) = patch.repository_settings {
        p.repository_settings = v;
    }
    if let Some(v) = patch.agent_issue_updates {
        p.agent_issue_updates = v;
    }
    if let Some(BranchLabel { branch, label }) = patch.branch_label {
        match label.map(|label| label.trim().to_string()).filter(|label| !label.is_empty() && *label != branch) {
            Some(label) => p.branch_labels.insert(branch, label),
            None => p.branch_labels.remove(&branch),
        };
    }
    if let Some(scripts) = patch.scripts {
        anyhow::ensure!(scripts.setup.len() <= 65_536 && scripts.archive.len() <= 65_536, "Scripts must be at most 64 KiB each.");
        anyhow::ensure!(scripts.archive_timeout_minutes.is_none_or(|minutes| super::configuration::ARCHIVE_TIMEOUT_CHOICES.contains(&minutes)), "Choose an archive timeout Settings offers.");
        p.scripts = (scripts != RepositoryScripts::default()).then_some(scripts);
    }
    if let Some(actions) = patch.actions {
        p.actions = actions;
    }
    if let Some(urls) = patch.preview_urls {
        p.preview_urls = urls;
    }
    let out = p.clone();
    save(&f)?;
    Ok(out)
}

/// A person takes a project out of Trial. Automatic merge stays off: what it
/// was before Trial is not brought back, and the person chooses next. Runs
/// that are in Trial stay in it. No other save ends a project's Trial.
pub fn leave_trial(path: &str) -> Result<Project> {
    let mut f = load()?;
    let p = f.projects.iter_mut().find(|p| p.path == path).with_context(|| format!("project {path} is not attached"))?;
    if let Some(settings) = p.issue_pipeline.as_mut().filter(|settings| settings.in_trial()) {
        settings.trial = None;
        settings.auto_merge = Some(false);
    }
    let out = p.clone();
    save(&f)?;
    Ok(out)
}

/// Keep a cloud project's settings, as the desktop that owns them sent them,
/// in its workspace. They replace what is there: the workspace has no choice
/// of its own, and a run there never merges by itself, so none is in Trial.
pub fn mirror_issue_pipeline(path: &str, settings: IssuePipelineSettings) -> Result<()> {
    let mut f = load()?;
    let p = f.projects.iter_mut().find(|p| p.path == path).with_context(|| format!("project {path} is not attached"))?;
    p.issue_pipeline = (settings != IssuePipelineSettings::default()).then_some(settings);
    save(&f)
}

/// A branch renamed in git keeps its sidebar label under its new name.
pub fn move_branch_label(path: &str, from: &str, to: &str) -> Result<Project> {
    let mut f = load()?;
    let p = f.projects.iter_mut().find(|p| p.path == path).with_context(|| format!("project {path} is not attached"))?;
    if let Some(label) = p.branch_labels.remove(from) {
        if label != to {
            p.branch_labels.insert(to.to_string(), label);
        }
    }
    let out = p.clone();
    save(&f)?;
    Ok(out)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectsFile {
    #[serde(default)]
    projects: Vec<Project>,
    #[serde(default)]
    last_selected: Option<String>,
}

/// 1: an issue pipeline's switches are stored only once chosen (#700).
const PROJECTS_VERSION: u32 = 1;

pub(crate) fn file_path() -> Result<PathBuf> {
    Ok(super::root()?.join("projects.json"))
}

/// How far `projects.json` has been migrated, kept in a file of its own. A
/// build from before #700 rewrites `projects.json` whole on any save, dropping
/// fields it does not know and writing both switches as `false`, but never
/// touches this file: what such a build writes afterwards reads as Off, which
/// never merges by itself, and not as no choice.
fn migrations_path() -> Result<PathBuf> {
    Ok(super::root()?.join("projects-migrations.json"))
}

#[cfg(not(test))]
static PROJECTS_MIGRATED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(test)]
fn migrated_test_roots() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>> {
    static ROOTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::OnceLock::new();
    ROOTS.get_or_init(Default::default)
}

fn is_migration_done(marker_path: &Path) -> bool {
    #[cfg(not(test))]
    {
        let _ = marker_path;
        PROJECTS_MIGRATED.load(std::sync::atomic::Ordering::Acquire)
    }
    #[cfg(test)]
    {
        migrated_test_roots()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(marker_path)
    }
}

fn mark_migration_done(marker_path: &Path) {
    #[cfg(not(test))]
    {
        let _ = marker_path;
        PROJECTS_MIGRATED.store(true, std::sync::atomic::Ordering::Release);
    }
    #[cfg(test)]
    {
        migrated_test_roots()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(marker_path.to_path_buf());
    }
}

/// A marker that cannot be read counts as current: migrating again would
/// forget an Off chosen since.
fn migrated_version(path: &Path) -> u32 {
    match super::read_json::<serde_json::Value>(path) {
        Ok(None) => 0,
        Ok(Some(marker)) => marker["version"].as_u64().map_or(PROJECTS_VERSION, |version| u32::try_from(version).unwrap_or(u32::MAX)),
        Err(error) => {
            log::warn!("read {}: {error:#}", path.display());
            PROJECTS_VERSION
        }
    }
}

/// Whether this version can read `bytes` as the projects' file.
pub(crate) fn readable(bytes: &[u8]) -> bool {
    serde_json::from_slice::<ProjectsFile>(bytes).is_ok()
}

fn load() -> Result<ProjectsFile> {
    let f: ProjectsFile = super::read_json(&file_path()?)?.unwrap_or_default();
    let marker = migrations_path()?;
    if is_migration_done(&marker) {
        return Ok(f);
    }
    if migrated_version(&marker) >= PROJECTS_VERSION {
        mark_migration_done(&marker);
        return Ok(f);
    }
    Ok(migrate(f, &marker))
}

/// Forget the switches a build from before #700 saved as `false`, once, and
/// answer with the file as it then stands on disk. The marker is written
/// first: should the file then fail to be written, its `false`s stay and read
/// as Off. Should the marker fail, nothing is forgotten until it can be written.
fn migrate(f: ProjectsFile, marker: &Path) -> ProjectsFile {
    let mut migrated = f.clone();
    for project in &mut migrated.projects {
        if let Some(settings) = project.issue_pipeline.as_mut() {
            settings.forget_unchosen_switches();
        }
        // As `update` keeps it: every default is stored as nothing.
        if project.issue_pipeline.as_ref() == Some(&IssuePipelineSettings::default()) {
            project.issue_pipeline = None;
        }
    }
    if let Err(error) = super::write_json(marker, &serde_json::json!({ "version": PROJECTS_VERSION })) {
        log::warn!("mark projects.json migrated: {error:#}");
        return f;
    }
    mark_migration_done(marker);
    if migrated.projects == f.projects {
        return migrated;
    }
    match save(&migrated) {
        Ok(()) => migrated,
        Err(error) => {
            log::warn!("migrate projects.json: {error:#}");
            f
        }
    }
}

fn save(f: &ProjectsFile) -> Result<()> {
    super::write_json(&file_path()?, f)
}

/// Canonical form of a project path. `/x/proj` and `/x/proj/` must be one
/// project or the sidebar splits one repo into two groups.
pub fn canonical(path: &str) -> Result<String> {
    let p = Path::new(path);
    let c = crate::paths::canonicalize(p).with_context(|| format!("resolve {path}"))?;
    Ok(c.to_string_lossy().into_owned())
}

/// Why a folder cannot become a project. It travels inside the `anyhow::Error`,
/// so a caller that answers with a code (`terminalx projects add`) can tell the
/// cases apart by downcasting rather than by reading the message.
#[derive(Debug, thiserror::Error)]
pub enum Refusal {
    #[error("No folder at {0}")]
    Missing(String),
    #[error("Not a directory: {0}")]
    NotADirectory(String),
    #[error("This folder is a local mirror of a cloud workspace. A mirror is a read-only copy and cannot be opened as a project or used by an agent; work in the cloud workspace, or copy the files somewhere else first.")]
    Mirror,
    #[error("{0} is already a project")]
    AlreadyAdded(String),
}

/// Validate before persisting projects or choosing a process working directory.
pub fn canonical_directory(path: &str) -> Result<String> {
    let canonical = match crate::paths::canonicalize(path) {
        Ok(canonical) => canonical.to_string_lossy().into_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(Refusal::Missing(path.to_string()).into()),
        Err(error) => return Err(anyhow::Error::new(error).context(format!("resolve {path}"))),
    };
    if !Path::new(&canonical).is_dir() {
        return Err(Refusal::NotADirectory(path.to_string()).into());
    }
    Ok(canonical)
}

pub fn project_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

pub fn list() -> Result<(Vec<Project>, Option<String>)> {
    let f = load()?;
    Ok((f.projects, f.last_selected))
}

/// What a paired phone calls a project: stable for its path, without saying
/// the path, which never leaves this Mac.
pub fn public_id(path: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("terminalx-project:{path}").as_bytes());
    digest.iter().take(12).map(|byte| format!("{byte:02x}")).collect()
}

/// The project a paired phone named by its [`public_id`]. Archived projects
/// are not offered, so they cannot be named.
pub fn by_public_id(id: &str) -> Result<Project> {
    list()?.0.into_iter().find(|project| !project.archived && public_id(&project.path) == id)
        .with_context(|| crate::platform_profile::localize("That project is no longer on this Mac."))
}

/// A local mirror of a cloud workspace holds files a remote machine chose
/// (PRO-25). It is for reading: as a project or an agent's working directory
/// it would have agents and tools act on that content, here. `path` is
/// canonical.
pub fn refuse_mirror(path: &str) -> Result<()> {
    #[cfg(feature = "desktop")]
    if crate::cloud_mirror::holds(&super::root()?, Path::new(path)) {
        return Err(Refusal::Mirror.into());
    }
    let _ = path;
    Ok(())
}

/// What always keeps a merge for a person, kept for a project that an agent
/// or the CLI removed. Removing it and adding it again would otherwise wipe
/// what a person chose. In a file of its own: an older build rewrites
/// `projects.json` without what it does not know.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Holds {
    require_person: bool,
    protected: ProtectedCategories,
}

fn holds_path() -> Result<PathBuf> {
    Ok(super::root()?.join("removed-project-holds.json"))
}

fn kept_holds() -> Result<BTreeMap<String, Holds>> {
    Ok(super::read_json(&holds_path()?)?.unwrap_or_default())
}

/// Forget what was kept for `path`: it is back in the project, or a person removed it.
fn drop_kept_holds(path: &str) {
    let dropped = kept_holds().and_then(|mut kept| if kept.remove(path).is_some() { super::write_json(&holds_path()?, &kept) } else { Ok(()) });
    if let Err(error) = dropped { log::warn!("forget a removed project's holds: {error:#}"); }
}

/// A project's first entry: in Trial, with what a person had held for its
/// path when an agent or the CLI removed it.
fn new_project(path: &str, kind: ProjectKind, now: String) -> Project {
    let mut settings = IssuePipelineSettings::for_new_project();
    match kept_holds() {
        Ok(mut kept) => if let Some(Holds { require_person, protected }) = kept.remove(path) {
            settings.require_person = require_person;
            settings.protected = protected;
        },
        // It still starts in Trial, where nothing merges by itself.
        Err(error) => log::warn!("read the removed projects' holds: {error:#}"),
    }
    Project { kind, name: project_name(path), path: path.into(), last_opened: Some(now), color: None, mascot: None, logo: None, icon: None, pinned: false, hidden: false, archived: false, issue_pipeline: Some(settings), agent_issue_updates: false, branch_labels: BTreeMap::new(), scripts: None, actions: Vec::new(), preview_urls: Vec::new(), repository_settings: RepositorySettings::default(), extra: Default::default() }
}

pub fn add(path: &str) -> Result<Project> {
    let path = canonical_directory(path)?;
    refuse_mirror(&path)?;
    let kind = if crate::git::is_repo(Path::new(&path)) { ProjectKind::Git } else { ProjectKind::Folder };
    let mut f = load()?;
    let now = chrono::Utc::now().to_rfc3339();
    if let Some(existing) = f.projects.iter_mut().find(|p| p.path == path) {
        existing.last_opened = Some(now);
        existing.kind = kind;
        let out = existing.clone();
        f.last_selected = Some(path);
        save(&f)?;
        return Ok(out);
    }
    let p = new_project(&path, kind, now);
    f.projects.push(p.clone());
    f.last_selected = Some(path);
    save(&f)?;
    drop_kept_holds(&p.path);
    Ok(p)
}

/// Add a folder the reader named outside the app (`terminalx projects add`):
/// the checks and git detection of [`ensure`], but a folder that is already a
/// project is refused ([`Refusal::AlreadyAdded`]) rather than quietly accepted,
/// and the reader's selected project is left as it is.
pub fn add_new(path: &str) -> Result<Project> {
    let canonical = canonical_directory(path)?;
    refuse_mirror(&canonical)?;
    if load()?.projects.iter().any(|project| project.path == canonical) {
        return Err(Refusal::AlreadyAdded(canonical).into());
    }
    ensure(&canonical)
}

/// Register a folder as a project if it is not one yet, without making it the
/// selected project: for projects the app finds rather than ones the reader adds.
pub fn ensure(path: &str) -> Result<Project> {
    ensure_as(path, None)
}

/// Register a folder as a plain folder project, whatever git says about it:
/// for a folder inside a repository that does not really own it (a `git init`
/// run in Documents or the home folder by mistake).
pub fn ensure_folder(path: &str) -> Result<Project> {
    ensure_as(path, Some(ProjectKind::Folder))
}

fn ensure_as(path: &str, kind: Option<ProjectKind>) -> Result<Project> {
    let path = canonical_directory(path)?;
    refuse_mirror(&path)?;
    let mut f = load()?;
    if let Some(existing) = f.projects.iter().find(|p| p.path == path) {
        return Ok(existing.clone());
    }
    let kind = kind.unwrap_or(if crate::git::is_repo(Path::new(&path)) { ProjectKind::Git } else { ProjectKind::Folder });
    let p = new_project(&path, kind, chrono::Utc::now().to_rfc3339());
    f.projects.push(p.clone());
    save(&f)?;
    drop_kept_holds(&p.path);
    Ok(p)
}

/// Remove a project for a person, in the app: everything about it goes.
pub fn remove(path: &str) -> Result<()> {
    remove_entry(path)?;
    drop_kept_holds(path);
    Ok(())
}

/// Remove a project for the CLI or an agent. What a person held for
/// themselves is kept first, and comes back if the same path is added again.
pub fn remove_for_agent(path: &str) -> Result<()> {
    let settings = issue_pipeline_settings(path)?;
    if settings.require_person || settings.protected != ProtectedCategories::default() {
        let mut kept = kept_holds()?;
        kept.insert(path.into(), Holds { require_person: settings.require_person, protected: settings.protected });
        super::write_json(&holds_path()?, &kept)?;
    }
    remove_entry(path)
}

fn remove_entry(path: &str) -> Result<()> {
    let mut f = load()?;
    f.projects.retain(|p| p.path != path);
    if f.last_selected.as_deref() == Some(path) {
        f.last_selected = f.projects.first().map(|p| p.path.clone());
    }
    save(&f)
}

pub fn set_last_selected(path: &str) -> Result<()> {
    let mut f = load()?;
    f.last_selected = Some(path.to_string());
    save(&f)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directories_are_validated_and_git_projects_keep_their_kind() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file.txt");
        std::fs::write(&file, "hello").unwrap();
        assert!(add(file.to_str().unwrap()).unwrap_err().to_string().contains("Not a directory"));
        assert!(add(dir.path().join("missing").to_str().unwrap()).is_err());
        assert!(list().unwrap().0.is_empty());
        let folder = add(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(folder.kind, ProjectKind::Folder);
        assert!(!dir.path().join(".git").exists());
        assert_eq!(list().unwrap().0, vec![folder]);
        assert!(std::process::Command::new("git").args(["init", "-q"]).current_dir(dir.path()).status().unwrap().success());
        assert_eq!(add(dir.path().to_str().unwrap()).unwrap().kind, ProjectKind::Git);
        assert_eq!(list().unwrap().0.len(), 1);
        let legacy: Project = serde_json::from_str(r#"{"path":"/repo","name":"repo"}"#).unwrap();
        assert_eq!(legacy.kind, ProjectKind::Git);
    }

    #[cfg(unix)]
    #[test]
    fn actions_and_preview_urls_persist_in_order_beside_the_scripts() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        let action = |id: &str, name: &str| RepositoryActionEntry { id: id.into(), name: name.into(), command: "pnpm test".into(), concurrent: true, ..Default::default() };
        let actions = vec![action("b", "Tests"), RepositoryActionEntry { hidden: true, run_after_setup: true, ..action("a", "Dev") }];
        let urls = vec![PreviewUrlEntry { id: "1".into(), name: "App".into(), url: "http://localhost:$PORT".into() }, PreviewUrlEntry { id: "2".into(), name: "Docs".into(), url: "http://localhost:$PORT_2".into() }];
        update(&project.path, ProjectPatch { actions: Some(actions.clone()), preview_urls: Some(urls.clone()), ..Default::default() }).unwrap();
        let saved = list().unwrap().0.remove(0);
        assert_eq!((&saved.actions, &saved.preview_urls, &saved.scripts), (&actions, &urls, &None));
        let json = serde_json::to_value(&list().unwrap().0[0]).unwrap();
        assert_eq!(json["actions"][1]["runAfterSetup"], true);
        assert_eq!(json["previewUrls"][1]["url"], "http://localhost:$PORT_2");
        assert!(json.get("scripts").is_none());
        // The Scripts page's patch replaces only the hooks, and other patches leave the lists alone.
        let hooks = RepositoryScripts { setup: "echo hi".into(), archive: String::new(), archive_timeout_minutes: None };
        update(&project.path, ProjectPatch { scripts: Some(hooks.clone()), ..Default::default() }).unwrap();
        update(&project.path, ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap();
        let saved = list().unwrap().0.remove(0);
        assert_eq!((&saved.actions, &saved.preview_urls, &saved.scripts), (&actions, &urls, &Some(hooks.clone())));
        assert_eq!(scripts(dir.path()).unwrap(), hooks);
        // Invalid lists are refused and change nothing.
        for bad in [vec![action("x", " ")], vec![action("x", "Dev"), action("y", "dev ")], vec![action("x", "A"), action("x", "B")], vec![RepositoryActionEntry { id: "x".into(), name: "Dev".into(), ..Default::default() }]] {
            assert!(update(&project.path, ProjectPatch { actions: Some(bad), ..Default::default() }).is_err());
        }
        assert!(update(&project.path, ProjectPatch { preview_urls: Some(vec![PreviewUrlEntry { id: "z".into(), name: "App".into(), url: " ".into() }]), ..Default::default() }).is_err());
        assert_eq!(list().unwrap().0[0].actions, actions);
        // Emptying everything stores nothing.
        update(&project.path, ProjectPatch { actions: Some(vec![]), preview_urls: Some(vec![]), scripts: Some(RepositoryScripts::default()), ..Default::default() }).unwrap();
        let json = serde_json::to_value(&list().unwrap().0[0]).unwrap();
        assert!(json.get("scripts").is_none() && json.get("actions").is_none() && json.get("previewUrls").is_none());
    }

    #[test]
    fn fields_a_newer_build_wrote_survive_a_save_here() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        let path = crate::store::root().unwrap().join("projects.json");
        let mut file: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        file["projects"][0]["futureField"] = serde_json::json!(["kept"]);
        std::fs::write(&path, file.to_string()).unwrap();
        update(&project.path, ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap();
        let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["projects"][0]["futureField"], serde_json::json!(["kept"]));
        assert_eq!(saved["projects"][0]["pinned"], true);
    }

    #[test]
    fn a_hidden_patch_round_trips_through_the_store() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        assert!(!project.hidden);
        let path = crate::store::root().unwrap().join("projects.json");
        let saved = || -> serde_json::Value { serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap() };
        assert!(saved()["projects"][0].get("hidden").is_none(), "a shown project stores nothing");
        let patch: ProjectPatch = serde_json::from_value(serde_json::json!({"hidden": true})).unwrap();
        assert!(update(&project.path, patch).unwrap().hidden);
        assert_eq!(saved()["projects"][0]["hidden"], true);
        assert!(list().unwrap().0[0].hidden);
        assert_eq!(serde_json::to_value(&list().unwrap().0[0]).unwrap()["hidden"], true);
        // Another patch leaves it hidden; only an explicit false shows it again.
        assert!(update(&project.path, ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap().hidden);
        assert!(!update(&project.path, ProjectPatch { hidden: Some(false), ..Default::default() }).unwrap().hidden);
        assert!(saved()["projects"][0].get("hidden").is_none());
    }

    #[test]
    fn an_action_id_too_long_to_name_its_tab_is_refused_with_a_reason() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        let action = |id: String| RepositoryActionEntry { id, name: "Dev".into(), command: "pnpm dev".into(), ..Default::default() };
        let error = update(&project.path, ProjectPatch { actions: Some(vec![action("x".repeat(65))]), ..Default::default() }).unwrap_err().to_string();
        assert_eq!(error, "Action \"Dev\" has an id longer than 64 characters.");
        update(&project.path, ProjectPatch { actions: Some(vec![action("x".repeat(64))]), ..Default::default() }).unwrap();
    }

    #[test]
    fn projects_saved_before_actions_existed_still_read() {
        let project: Project = serde_json::from_str(r#"{"path":"/r","name":"r","scripts":{"setup":"a","archive":"b"}}"#).unwrap();
        assert_eq!(project.scripts, Some(RepositoryScripts { setup: "a".into(), archive: "b".into(), archive_timeout_minutes: None }));
        assert!(project.actions.is_empty() && project.preview_urls.is_empty());
    }

    #[test]
    fn known_fields_never_land_in_the_kept_extras() {
        let raw = r#"{"path":"/r","name":"r","scripts":{"setup":"a","archive":"b","archiveTimeoutMinutes":10},
            "actions":[{"id":"1","name":"Dev","command":"pnpm dev"}],"previewUrls":[{"id":"p","name":"App","url":"http://localhost:$PORT"}],
            "repositorySettings":{},"branchLabels":{"main":"Main"},"futureField":1}"#;
        let project: Project = serde_json::from_str(raw).unwrap();
        assert_eq!(project.extra.keys().collect::<Vec<_>>(), vec!["futureField"]);
        assert_eq!(project.scripts.as_ref().and_then(|s| s.archive_timeout_minutes), Some(10));
        assert_eq!(project.actions.len(), 1);
        assert_eq!(project.preview_urls.len(), 1);
        let again = serde_json::to_value(&project).unwrap();
        assert_eq!(again["scripts"]["archiveTimeoutMinutes"], 10);
        assert_eq!(again["futureField"], 1);
    }

    #[cfg(unix)]
    #[test]
    fn folder_aliases_do_not_duplicate_projects() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("folder");
        let alias = dir.path().join("alias");
        std::fs::create_dir(&folder).unwrap();
        std::os::unix::fs::symlink(&folder, &alias).unwrap();
        assert_eq!(add(folder.to_str().unwrap()).unwrap().path, add(alias.to_str().unwrap()).unwrap().path);
        assert_eq!(list().unwrap().0.len(), 1);
    }

    #[test]
    fn issue_pipeline_settings_default_to_no_merge_and_survive_a_damaged_file() {
        let defaults = IssuePipelineSettings::default();
        assert!(defaults.enabled && defaults.auto_merge.is_none() && defaults.resolve_conflicts.is_none() && !defaults.require_person);
        // Nothing chosen and nothing written: an older runtime reads it as off.
        assert!(!serde_json::to_string(&defaults).unwrap().contains("autoMerge"));
        assert!(!serde_json::to_string(&defaults).unwrap().contains("resolveConflicts"));
        assert_eq!((defaults.max_rounds, defaults.merge_method.as_str()), (3, "merge"));
        assert!(defaults.protected.migrations && defaults.protected.deploy && defaults.protected.security);
        // A project written before the pipeline existed.
        let older: Project = serde_json::from_str(r#"{"path":"/repo","name":"repo"}"#).unwrap();
        assert_eq!(older.issue_pipeline, None);
        assert!(!serde_json::to_string(&older).unwrap().contains("issuePipeline"));
        // A partial or hand-edited block: what is readable is kept, the rest is the default.
        let partial: IssuePipelineSettings = serde_json::from_str(r#"{"autoMerge":true,"maxRounds":0,"mergeMethod":"force","protected":{"deploy":false,"paths":["db/"]}}"#).unwrap();
        assert!(partial.auto_merge == Some(true) && partial.resolve_conflicts.is_none() && partial.enabled);
        assert!(!partial.allow_no_ci);
        assert!(serde_json::from_str::<IssuePipelineSettings>(r#"{"allowNoCi":true}"#).unwrap().allow_no_ci);
        assert_eq!((partial.max_rounds, partial.merge_method.as_str()), (3, "merge"));
        assert!(partial.protected.migrations && !partial.protected.deploy);
        assert_eq!(partial.protected.paths, ["db/"]);
        assert_eq!(serde_json::from_str::<IssuePipelineSettings>(r#"{"maxRounds":5,"mergeMethod":"squash"}"#).map(|s| (s.max_rounds, s.merge_method)).unwrap(), (5, "squash".into()));
        assert_eq!(serde_json::from_str::<IssuePipelineSettings>(r#"{"maxRounds":99}"#).unwrap().max_rounds, 3);
    }

    #[test]
    fn a_project_stores_its_issue_pipeline_and_drops_it_when_it_is_all_defaults() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        assert_eq!(issue_pipeline_settings(&project.path).unwrap(), IssuePipelineSettings::for_new_project());
        leave_trial(&project.path).unwrap();
        let chosen = IssuePipelineSettings { auto_merge: Some(true), require_person: true, ignored_checks: vec!["windows".into()], ..Default::default() };
        let updated = update(&project.path, ProjectPatch { issue_pipeline: Some(chosen.clone()), ..Default::default() }).unwrap();
        assert_eq!(updated.issue_pipeline, Some(chosen.clone()));
        assert_eq!(issue_pipeline_settings(&project.path).unwrap(), chosen);
        // Another patch leaves it alone.
        update(&project.path, ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap();
        assert_eq!(issue_pipeline_settings(&project.path).unwrap(), chosen);
        let reset = update(&project.path, ProjectPatch { issue_pipeline: Some(IssuePipelineSettings::default()), ..Default::default() }).unwrap();
        assert_eq!(reset.issue_pipeline, None);
        // Settings that cannot be read are an error, never the defaults: a
        // project that has a person merge must not be read as one that does not.
        assert!(issue_pipeline_settings("/not/attached").unwrap_err().to_string().contains("no longer attached"));
        std::fs::write(crate::store::root().unwrap().join("projects.json"), "{broken").unwrap();
        assert!(issue_pipeline_settings(&project.path).is_err());
    }

    #[test]
    fn a_session_from_an_issue_starts_with_both_switches_on_unless_the_project_chose_otherwise() {
        let unset = IssuePipelineSettings::default();
        assert!(unset.auto_merge_at_start(true) && unset.resolve_conflicts_at_start(true));
        // Any other session is as it was: off until the project turns a switch on.
        assert!(!unset.auto_merge_at_start(false) && !unset.resolve_conflicts_at_start(false));
        let off = IssuePipelineSettings { auto_merge: Some(false), resolve_conflicts: Some(false), ..Default::default() };
        assert!(!off.auto_merge_at_start(true) && !off.resolve_conflicts_at_start(true));
        let on = IssuePipelineSettings { auto_merge: Some(true), resolve_conflicts: Some(true), ..Default::default() };
        assert!(on.auto_merge_at_start(false) && on.resolve_conflicts_at_start(false));
        // A person does the merge: no session starts set to merge, whatever was chosen.
        let person = IssuePipelineSettings { require_person: true, ..on };
        assert!(!person.auto_merge_at_start(true) && !person.auto_merge_at_start(false));
        assert!(person.resolve_conflicts_at_start(true));
    }

    #[test]
    fn a_switch_saved_off_before_it_was_a_choice_reads_as_unchosen_once() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let (busy, idle, merging) = (dir.path().join("busy"), dir.path().join("idle"), dir.path().join("merging"));
        for path in [&busy, &idle, &merging] {
            std::fs::create_dir(path).unwrap();
        }
        let path = |dir: &std::path::Path| canonical(dir.to_str().unwrap()).unwrap();
        // As an older build saved them: every field, the switches `false` unless turned on.
        let legacy = |auto_merge: bool, max_rounds: u32| serde_json::json!({
            "enabled": true, "autoMerge": auto_merge, "resolveConflicts": false, "maxResolutions": 3, "requirePerson": false,
            "maxRounds": max_rounds, "mergeMethod": "merge", "protected": {"migrations": true, "deploy": true, "security": true, "paths": []},
            "ignoredChecks": [], "allowNoCi": false, "localCheckCommand": null, "localChecksOnly": false,
        });
        let file = serde_json::json!({"projects": [
            {"path": path(&busy), "name": "busy", "issuePipeline": legacy(false, 5)},
            {"path": path(&idle), "name": "idle", "issuePipeline": legacy(false, 3)},
            {"path": path(&merging), "name": "merging", "issuePipeline": legacy(true, 3)},
        ]});
        std::fs::write(file_path().unwrap(), serde_json::to_string(&file).unwrap()).unwrap();

        // What else was set stays; the off switches become no choice; one turned on stays on.
        let kept = issue_pipeline_settings(&path(&busy)).unwrap();
        assert_eq!((kept.auto_merge, kept.resolve_conflicts, kept.max_rounds), (None, None, 5));
        assert_eq!(list().unwrap().0.iter().find(|p| p.name == "idle").unwrap().issue_pipeline, None);
        assert_eq!(issue_pipeline_settings(&path(&merging)).unwrap().auto_merge, Some(true));
        // Done on disk at once, and marked done beside the file rather than in it.
        let on_disk = std::fs::read_to_string(file_path().unwrap()).unwrap();
        assert!(!on_disk.contains("\"autoMerge\": false") && !on_disk.contains("\"resolveConflicts\": false"), "{on_disk}");
        assert!(!on_disk.contains("version"));
        let marker: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(migrations_path().unwrap()).unwrap()).unwrap();
        assert_eq!(marker["version"], PROJECTS_VERSION);

        // A choice made since is kept.
        let off = IssuePipelineSettings { auto_merge: Some(false), resolve_conflicts: Some(false), ..kept };
        update(&path(&busy), ProjectPatch { issue_pipeline: Some(off.clone()), ..Default::default() }).unwrap();
        assert_eq!(issue_pipeline_settings(&path(&busy)).unwrap(), off);
        assert!(!issue_pipeline_settings(&path(&busy)).unwrap().auto_merge_at_start(true));

        // An older build saving afterwards (selecting a project is enough) writes
        // the file whole again, both switches `false` and no marker of its own:
        // that reads as Off, which never merges by itself, not as no choice.
        std::fs::write(file_path().unwrap(), serde_json::to_string(&file).unwrap()).unwrap();
        let rewritten = issue_pipeline_settings(&path(&busy)).unwrap();
        assert_eq!((rewritten.auto_merge, rewritten.resolve_conflicts), (Some(false), Some(false)));
        assert!(!rewritten.auto_merge_at_start(true) && !rewritten.resolve_conflicts_at_start(true));

        // A marker that cannot be read is no reason to migrate again.
        std::fs::write(migrations_path().unwrap(), "{broken").unwrap();
        assert_eq!(issue_pipeline_settings(&path(&idle)).unwrap().auto_merge, Some(false));
    }

    #[test]
    fn a_new_store_is_marked_migrated_and_never_forgets_a_choice() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        assert!(migrations_path().unwrap().exists());
        leave_trial(&project.path).unwrap();
        let off = IssuePipelineSettings { auto_merge: Some(false), ..Default::default() };
        update(&project.path, ProjectPatch { issue_pipeline: Some(off.clone()), ..Default::default() }).unwrap();
        assert_eq!(issue_pipeline_settings(&project.path).unwrap(), off);
    }

    #[test]
    fn a_branch_keeps_its_label_until_cleared_and_through_a_rename() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        let label = |branch: &str, label: Option<&str>| ProjectPatch { branch_label: Some(BranchLabel { branch: branch.into(), label: label.map(Into::into) }), ..Default::default() };
        let labelled = update(&project.path, label("dc/calm-ember", Some("  Pricing research "))).unwrap();
        assert_eq!(labelled.branch_labels.get("dc/calm-ember").map(String::as_str), Some("Pricing research"));
        // Another patch leaves it alone.
        assert_eq!(update(&project.path, ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap().branch_labels.len(), 1);
        let moved = move_branch_label(&project.path, "dc/calm-ember", "dc/pricing").unwrap();
        assert_eq!(moved.branch_labels.into_iter().collect::<Vec<_>>(), [("dc/pricing".to_string(), "Pricing research".to_string())]);
        // A blank label, or the branch's own name, is no label.
        assert!(update(&project.path, label("dc/pricing", Some(" "))).unwrap().branch_labels.is_empty());
        assert!(update(&project.path, label("dc/pricing", Some("dc/pricing"))).unwrap().branch_labels.is_empty());
        assert!(!serde_json::to_string(&project).unwrap().contains("branchLabels"));
    }

    #[test]
    fn legacy_agent_issue_preference_round_trips_for_compatibility() {
        let _home = crate::store::temp_home();
        let older: Project = serde_json::from_str(r#"{"path":"/repo","name":"repo"}"#).unwrap();
        assert!(!older.agent_issue_updates);
        assert!(!serde_json::to_string(&older).unwrap().contains("agentIssueUpdates"));
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        assert!(!project.agent_issue_updates);
        let allowed = update(&project.path, ProjectPatch { agent_issue_updates: Some(true), ..Default::default() }).unwrap();
        assert!(allowed.agent_issue_updates);
        assert!(serde_json::to_string(&allowed).unwrap().contains(r#""agentIssueUpdates":true"#));
        // Another patch leaves it alone.
        assert!(update(&project.path, ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap().agent_issue_updates);
        assert!(!update(&project.path, ProjectPatch { agent_issue_updates: Some(false), ..Default::default() }).unwrap().agent_issue_updates);
    }

    #[test]
    fn add_is_idempotent_on_canonical_path() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let with_slash = format!("{}/", dir.path().display());
        let a = add(dir.path().to_str().unwrap()).unwrap();
        let b = add(&with_slash).unwrap();
        assert_eq!(a.path, b.path);
        let (all, last) = list().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(last.as_deref(), Some(a.path.as_str()));
        remove(&a.path).unwrap();
        assert!(list().unwrap().0.is_empty());
    }

    #[test]
    fn migration_check_is_cached_after_first_load_and_scripts_resolves_target_once() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        let marker = migrations_path().unwrap();
        assert!(marker.exists());
        // Removing the marker after initial load does not trigger re-reading/re-creating it.
        std::fs::remove_file(&marker).unwrap();
        assert_eq!(list().unwrap().0.len(), 1);
        assert!(!marker.exists(), "load() should not re-read or re-run migrations once cached");

        let saved_scripts = RepositoryScripts {
            setup: "echo setup".into(),
            archive: "echo archive".into(),
            archive_timeout_minutes: Some(5),
        };
        update(
            &project.path,
            ProjectPatch {
                scripts: Some(saved_scripts.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(scripts(dir.path()).unwrap(), saved_scripts);
    }

    /// A repository's folder and the project it was added as.
    fn added() -> (tempfile::TempDir, Project) {
        let dir = tempfile::tempdir().unwrap();
        let project = add(dir.path().to_str().unwrap()).unwrap();
        (dir, project)
    }

    fn save_pipeline(path: &str, settings: serde_json::Value) -> Result<IssuePipelineSettings> {
        let patch: ProjectPatch = serde_json::from_value(serde_json::json!({ "issuePipeline": settings })).unwrap();
        update(path, patch).map(|project| project.issue_pipeline.unwrap_or_default())
    }

    #[test]
    fn a_new_project_starts_in_trial_and_one_that_was_there_is_never_switched() {
        let _home = crate::store::temp_home();
        // One from before Trial, with nothing chosen, and one that merges.
        let (old, merging) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let path = |dir: &tempfile::TempDir| canonical(dir.path().to_str().unwrap()).unwrap();
        let before = serde_json::json!({ "projects": [
            { "path": path(&old), "name": "old" },
            { "path": path(&merging), "name": "merging", "issuePipeline": { "autoMerge": true } },
        ]});
        std::fs::write(file_path().unwrap(), before.to_string()).unwrap();
        for dir in [&old, &merging] {
            for again in [add, ensure, ensure_folder] { again(dir.path().to_str().unwrap()).unwrap(); }
            update(&path(dir), ProjectPatch { pinned: Some(true), ..Default::default() }).unwrap();
            assert!(!issue_pipeline_settings(&path(dir)).unwrap().in_trial());
        }
        assert!(issue_pipeline_settings(&path(&old)).unwrap().auto_merge_at_start(true));
        assert_eq!(issue_pipeline_settings(&path(&merging)).unwrap().auto_merge, Some(true));
        assert_eq!(list().unwrap().0[0].issue_pipeline, None);
        assert!(!std::fs::read_to_string(file_path().unwrap()).unwrap().contains("trial"));
        // However a project is first added.
        for first in [add, add_new, ensure, ensure_folder] {
            let dir = tempfile::tempdir().unwrap();
            let settings = first(dir.path().to_str().unwrap()).unwrap().issue_pipeline.unwrap();
            assert_eq!((settings.trial, settings.auto_merge), (Some(true), Some(false)));
            assert!(!settings.auto_merge_at_start(true));
            // Removed and added again, it is new.
            leave_trial(&path(&dir)).unwrap();
            remove(&path(&dir)).unwrap();
            assert!(add(dir.path().to_str().unwrap()).unwrap().issue_pipeline.unwrap().in_trial());
        }
    }

    #[test]
    fn no_save_ends_a_projects_trial_or_turns_automatic_merge_on_in_it() {
        let _home = crate::store::temp_home();
        let (_dir, project) = added();
        save_pipeline(&project.path, serde_json::json!({ "trial": true, "autoMerge": false, "trialSessions": "all" })).unwrap();
        // What an older app sends: all it knows, and nothing of Trial.
        for older in [serde_json::json!({ "autoMerge": false, "maxRounds": 5 }), serde_json::json!({ "maxRounds": 5 }), serde_json::json!({ "trial": false, "maxRounds": 5 }), serde_json::json!({ "trial": null, "maxRounds": 5 })] {
            let saved = save_pipeline(&project.path, older.clone()).unwrap();
            assert_eq!((saved.trial, saved.auto_merge, saved.trial_sessions.as_deref(), saved.max_rounds), (Some(true), Some(false), Some("all"), 5), "{older}");
        }
        let before = list().unwrap().0;
        for on in [serde_json::json!({ "autoMerge": true }), serde_json::json!({ "autoMerge": true, "trial": true }), serde_json::json!({ "autoMerge": true, "trial": false })] {
            let error = update(&project.path, serde_json::from_value(serde_json::json!({ "name": "renamed", "issuePipeline": on })).unwrap()).unwrap_err();
            assert_eq!(error.to_string(), "This project is in Trial. Leave Trial first.");
        }
        assert_eq!(list().unwrap().0, before, "a refusal changes nothing");
        // "A person does the merge" can be set in Trial, and beats it.
        assert!(save_pipeline(&project.path, serde_json::json!({ "trial": true, "requirePerson": true })).unwrap().require_person);
        // Its own action ends it, with automatic merge off.
        let left = leave_trial(&project.path).unwrap().issue_pipeline.unwrap();
        assert_eq!((left.trial, left.auto_merge, left.require_person), (None, Some(false), true));
        assert_eq!(leave_trial(&project.path).unwrap().issue_pipeline.unwrap(), left, "leaving twice is leaving once");
        assert_eq!(save_pipeline(&project.path, serde_json::json!({ "autoMerge": true })).unwrap().auto_merge, Some(true));
        // Turned on from Auto: automatic merge is stored off with it, whatever the save says.
        let on = save_pipeline(&project.path, serde_json::json!({ "trial": true, "autoMerge": true })).unwrap();
        assert_eq!((on.trial, on.auto_merge), (Some(true), Some(false)));
    }

    #[test]
    fn a_build_that_does_not_know_trial_reads_the_project_as_off() {
        let _home = crate::store::temp_home();
        let (_dir, project) = added();
        let stored: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(file_path().unwrap()).unwrap()).unwrap();
        // What such a build keeps when it rewrites the file: every field it knows.
        let mut older = stored.clone();
        let settings = older["projects"][0]["issuePipeline"].as_object_mut().unwrap();
        assert_eq!(settings["autoMerge"], false);
        settings.remove("trial");
        settings.remove("trialSessions");
        std::fs::write(file_path().unwrap(), older.to_string()).unwrap();
        let read = issue_pipeline_settings(&project.path).unwrap();
        assert!(!read.in_trial() && !read.auto_merge_at_start(true), "Off, not Auto");
    }

    #[test]
    fn a_trial_nobody_can_read_holds_the_project_and_does_not_break_the_file() {
        for (value, trial) in [(serde_json::json!("yes"), true), (serde_json::json!(1), true), (serde_json::json!({}), true), (serde_json::json!(true), true), (serde_json::json!(false), false), (serde_json::Value::Null, false)] {
            let settings: IssuePipelineSettings = serde_json::from_value(serde_json::json!({ "trial": value, "autoMerge": true, "trialSessions": 7 })).unwrap();
            assert_eq!((settings.in_trial(), settings.auto_merge_at_start(true)), (trial, !trial), "{value}");
            assert_eq!(settings.trial_sessions, None);
        }
        let starts = |sessions: Option<&str>| {
            let settings = IssuePipelineSettings { trial_sessions: sessions.map(str::to_owned), ..IssuePipelineSettings::for_new_project() };
            (settings.trial_at_start(true), settings.trial_at_start(false))
        };
        assert_eq!([starts(None), starts(Some("issues")), starts(Some("later")), starts(Some("all")), starts(Some("off"))], [(true, false), (true, false), (true, false), (true, true), (false, false)]);
        assert!(!IssuePipelineSettings { trial_sessions: Some("all".into()), ..Default::default() }.trial_at_start(true), "only in Trial");
    }

    #[test]
    fn a_cloud_workspace_keeps_the_settings_its_desktop_sends_and_not_its_own_trial() {
        let _home = crate::store::temp_home();
        let (_dir, project) = added();
        let sent = IssuePipelineSettings { auto_merge: Some(true), require_person: true, max_rounds: 5, ..Default::default() };
        mirror_issue_pipeline(&project.path, sent.clone()).unwrap();
        assert_eq!(issue_pipeline_settings(&project.path).unwrap(), sent);
        mirror_issue_pipeline(&project.path, IssuePipelineSettings::default()).unwrap();
        assert_eq!(list().unwrap().0[0].issue_pipeline, None);
    }

    #[test]
    fn what_a_person_held_comes_back_when_an_agent_removes_and_adds_a_project() {
        let _home = crate::store::temp_home();
        let (dir, project) = added();
        let path = dir.path().to_str().unwrap();
        let held = serde_json::json!({ "trial": true, "requirePerson": true, "maxRounds": 7, "protected": { "paths": ["billing/"] } });
        for again in [add, add_new, ensure, ensure_folder] {
            save_pipeline(&project.path, held.clone()).unwrap();
            remove_for_agent(&project.path).unwrap();
            assert!(list().unwrap().0.is_empty());
            let back = again(path).unwrap().issue_pipeline.unwrap();
            assert!(back.in_trial() && back.require_person);
            assert_eq!((back.protected.paths, back.max_rounds), (vec!["billing/".to_string()], DEFAULT_REVIEW_ROUNDS), "only what holds a merge");
            assert!(kept_holds().unwrap().is_empty(), "given back once");
        }
        // Nothing was held: nothing is kept.
        save_pipeline(&project.path, serde_json::json!({ "trial": true })).unwrap();
        remove_for_agent(&project.path).unwrap();
        assert!(kept_holds().unwrap().is_empty());
        // A person removing it in the app clears it all.
        add(path).unwrap();
        save_pipeline(&project.path, held).unwrap();
        remove(&project.path).unwrap();
        assert!(!add(path).unwrap().issue_pipeline.unwrap().require_person);
        // What was kept and cannot be read stops no project from being added.
        std::fs::write(holds_path().unwrap(), "not JSON").unwrap();
        remove(&project.path).unwrap();
        assert!(add(path).unwrap().issue_pipeline.unwrap().in_trial());
    }

    #[test]
    fn small_findings_are_mended_until_chosen_otherwise_always_shown_and_stored_only_once_chosen() {
        let _home = crate::store::temp_home();
        let (_dir, project) = added();
        let stored = || std::fs::read_to_string(file_path().unwrap()).unwrap();
        let sent = serde_json::to_value(shown(project.clone())).unwrap();
        assert_eq!(sent["issuePipeline"]["smallFindings"], "mend");
        save_pipeline(&project.path, sent["issuePipeline"].clone()).unwrap();
        assert!(!stored().contains("smallFindings"));
        assert_eq!(save_pipeline(&project.path, serde_json::json!({ "trial": true, "smallFindings": "ticket" })).unwrap().small_findings(), SmallFindings::Ticket);
        // An older app's save leaves it out, and it stays.
        assert_eq!(save_pipeline(&project.path, serde_json::json!({ "trial": true, "maxRounds": 4 })).unwrap().small_findings(), SmallFindings::Ticket);
        assert_eq!(save_pipeline(&project.path, serde_json::json!({ "trial": true, "smallFindings": "mend" })).unwrap().small_findings(), SmallFindings::Mend);
        assert!(!stored().contains("smallFindings"));
        for odd in [serde_json::json!("later"), serde_json::json!(null), serde_json::json!(3)] {
            let settings: IssuePipelineSettings = serde_json::from_value(serde_json::json!({ "requirePerson": true, "smallFindings": odd })).unwrap();
            assert_eq!((settings.small_findings(), settings.require_person), (SmallFindings::Mend, true), "{odd}");
        }
    }

    #[test]
    fn fixing_checks_is_on_until_turned_off_always_shown_and_stored_only_once_chosen() {
        let _home = crate::store::temp_home();
        let (_dir, project) = added();
        let stored = || std::fs::read_to_string(file_path().unwrap()).unwrap();
        // A new project fixes failed checks by itself, with nothing stored about it.
        assert_eq!(project.issue_pipeline.as_ref().unwrap().fix_checks, None);
        assert_eq!(project.issue_pipeline.as_ref().unwrap().fix_checks(), FixChecks { enabled: true, max_rounds: 3, rerun_first: true });
        let sent = serde_json::to_value(shown(project.clone())).unwrap();
        assert_eq!(sent["issuePipeline"]["fixChecks"], serde_json::json!({ "enabled": true, "maxRounds": 3, "rerunFirst": true }));
        assert!(!stored().contains("fixChecks"));
        // So does one that stores no settings at all.
        assert!(shown(Project { issue_pipeline: None, ..project.clone() }).issue_pipeline.unwrap().fix_checks.is_some());
        // What was sent comes back with a save, and is still no choice.
        save_pipeline(&project.path, sent["issuePipeline"].clone()).unwrap();
        assert!(!stored().contains("fixChecks"));
        let on = save_pipeline(&project.path, serde_json::json!({ "trial": true, "fixChecks": { "enabled": true, "maxRounds": 5, "rerunFirst": false } })).unwrap();
        assert_eq!(on.fix_checks(), FixChecks { enabled: true, max_rounds: 5, rerun_first: false });
        // An older app's save leaves it out, and it stays.
        assert!(save_pipeline(&project.path, serde_json::json!({ "trial": true, "maxRounds": 4 })).unwrap().fix_checks().enabled);
        // Off is the project's own word: stored, kept by a save that leaves it out, and shown.
        let off = save_pipeline(&project.path, serde_json::json!({ "trial": true, "fixChecks": { "enabled": false } })).unwrap();
        assert!(!off.fix_checks().enabled && stored().contains("\"fixChecks\""));
        assert!(!save_pipeline(&project.path, serde_json::json!({ "trial": true, "maxRounds": 2 })).unwrap().fix_checks().enabled);
        assert_eq!(serde_json::to_value(shown_settings(off)).unwrap()["fixChecks"]["enabled"], false);
        // Back on with nothing else chosen is no choice again.
        let back = save_pipeline(&project.path, serde_json::json!({ "trial": true, "fixChecks": { "enabled": true, "maxRounds": 3, "rerunFirst": true } })).unwrap();
        assert!(back.fix_checks().enabled && !stored().contains("fixChecks"));
        // Damage costs itself: off, and the count inside its range. `null` is nothing chosen.
        for (odd, enabled, rounds) in [(serde_json::json!("yes"), false, 3), (serde_json::json!([true]), false, 3), (serde_json::json!({ "enabled": "yes" }), false, 3), (serde_json::json!(null), true, 3), (serde_json::json!({}), true, 3), (serde_json::json!({ "enabled": false, "maxRounds": 2 }), false, 2), (serde_json::json!({ "enabled": true, "maxRounds": 99 }), true, 3), (serde_json::json!({ "enabled": true, "maxRounds": 0 }), true, 3), (serde_json::json!({ "enabled": true, "maxRounds": 1 }), true, 1)] {
            let settings: IssuePipelineSettings = serde_json::from_value(serde_json::json!({ "requirePerson": true, "fixChecks": odd })).unwrap();
            assert_eq!((settings.fix_checks().enabled, settings.fix_checks().max_rounds, settings.require_person), (enabled, rounds, true), "{odd}");
        }
    }
}
