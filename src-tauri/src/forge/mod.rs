//! The forge a project's pull requests live on, for the side panel's pull
//! request lifecycle: list a branch's pull requests, read one, create one,
//! merge one and say whether the forge's command line is signed in. GitHub,
//! and GitLab's merge requests while Settings → Experimental → GitLab is on;
//! everything else in the panel (reviews, conversation, stacks, check logs,
//! auto-merge) is GitHub's and stays in `github`.
pub mod gitlab;

use std::path::Path;

use anyhow::{bail, Result};

use crate::github::{ConnectionStatus, PullRequest};
use crate::github_identity::{classify_remote_host, RemoteHost};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForgeKind {
    Github,
    Gitlab,
}

/// Where the project's remote is hosted, from its name alone (no network).
/// `None` for a project without a remote, a local path, another forge or a
/// host that cannot be told by name.
pub fn kind_for(project_path: &Path) -> Option<ForgeKind> {
    if let Some(kind) = kind_set_for(project_path) {
        return Some(kind);
    }
    kind_of_remote(crate::git::remote_url(project_path).as_deref()?)
}

/// The forge set for one project where its host's name does not tell (a
/// self-hosted GitLab on `code.example.com`): `git config terminalx.forge
/// gitlab` (or `github`) in its checkout. Anything else is not a setting.
pub(crate) fn kind_set_for(project_path: &Path) -> Option<ForgeKind> {
    let value = crate::git::run(project_path, &["config", "--local", "--get", "terminalx.forge"]).ok()?;
    match value.trim().to_ascii_lowercase().as_str() {
        "gitlab" => Some(ForgeKind::Gitlab),
        "github" => Some(ForgeKind::Github),
        _ => None,
    }
}

fn kind_of_remote(remote: &str) -> Option<ForgeKind> {
    match classify_remote_host(remote) {
        RemoteHost::Github => Some(ForgeKind::Github),
        RemoteHost::Gitlab => Some(ForgeKind::Gitlab),
        RemoteHost::Other | RemoteHost::Unknown => None,
    }
}

/// What a GitLab project is told of what only GitHub's pull requests have here.
pub const GITHUB_ONLY: &str = "This is not offered for GitLab merge requests here. Open the merge request on GitLab to do it.";

/// The side panel's pull request lifecycle on one forge, in GitHub's types.
pub trait Forge {
    fn kind(&self) -> ForgeKind;
    fn prs_for_branch(&self, cwd: &Path, branch: &str) -> Result<Vec<PullRequest>>;
    fn pr_details(&self, cwd: &Path, number: u64, url: Option<&str>) -> Result<PullRequest>;
    fn create_pr(&self, cwd: &Path, title: &str, body: &str, base: Option<&str>, draft: bool) -> Result<String>;
    fn merge(&self, cwd: &Path, number: u64, method: &str, url: Option<&str>, head_sha: Option<&str>) -> Result<()>;
    fn connection_status(&self, cwd: Option<&Path>) -> Result<ConnectionStatus>;
}

/// GitHub through `gh`, exactly as the panel used it before forges.
pub struct GithubForge;

impl Forge for GithubForge {
    fn kind(&self) -> ForgeKind {
        ForgeKind::Github
    }

    fn prs_for_branch(&self, cwd: &Path, branch: &str) -> Result<Vec<PullRequest>> {
        crate::github::panel_prs_for_branch(cwd, branch)
    }

    fn pr_details(&self, cwd: &Path, number: u64, url: Option<&str>) -> Result<PullRequest> {
        crate::github::panel_pr_details(cwd, number, url)
    }

    fn create_pr(&self, cwd: &Path, title: &str, body: &str, base: Option<&str>, draft: bool) -> Result<String> {
        crate::github::create_pr(cwd, title, body, base, draft)
    }

    fn merge(&self, cwd: &Path, number: u64, method: &str, url: Option<&str>, head_sha: Option<&str>) -> Result<()> {
        crate::github::merge_associated_pr_at(cwd, number, method, url, head_sha)
    }

    fn connection_status(&self, cwd: Option<&Path>) -> Result<ConnectionStatus> {
        Ok(crate::github::connection_status(cwd))
    }
}

/// The forge for the project at `cwd`: GitLab for a project on GitLab while
/// Settings → Experimental → GitLab is on, else GitHub, exactly as before
/// forges: with the switch off the remote is not even read.
pub fn for_project(cwd: Option<&Path>) -> Result<Box<dyn Forge>> {
    for_project_with(cwd, || crate::store::settings::load().experimental.gitlab)
}

/// `gitlab_on` says whether Settings → Experimental → GitLab is on; it is
/// asked first, before the project's remote.
fn for_project_with(cwd: Option<&Path>, gitlab_on: impl FnOnce() -> bool) -> Result<Box<dyn Forge>> {
    if !gitlab_on() {
        return Ok(Box::new(GithubForge));
    }
    match cwd.and_then(kind_for) {
        Some(ForgeKind::Gitlab) => Ok(Box::new(gitlab::GitlabForge)),
        Some(ForgeKind::Github) | None => Ok(Box::new(GithubForge)),
    }
}

/// Refuses, for a project whose merge requests are on GitLab, what only
/// GitHub's pull requests have here (marking one ready, auto-merge, deleting
/// the merged branch), before `gh` is asked about a project it does not know.
pub fn github_only(cwd: &Path) -> Result<()> {
    github_only_with(cwd, || crate::store::settings::load().experimental.gitlab)
}

fn github_only_with(cwd: &Path, gitlab_on: impl FnOnce() -> bool) -> Result<()> {
    match for_project_with(Some(cwd), gitlab_on) {
        Ok(forge) if forge.kind() == ForgeKind::Gitlab => bail!(GITHUB_ONLY),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::ProjectForge;

    fn repository(origin: Option<&str>) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        crate::git::run(dir.path(), &["init", "-q"]).unwrap();
        if let Some(origin) = origin {
            crate::git::run(dir.path(), &["remote", "add", "origin", origin]).unwrap();
        }
        dir
    }

    #[test]
    fn the_kind_comes_from_the_remote_host_by_name() {
        for remote in ["git@github.com:acme/app.git", "https://github.com/acme/app", "git@github-work:acme/app.git", "https://github.example.com/acme/app.git"] {
            assert_eq!(kind_of_remote(remote), Some(ForgeKind::Github), "{remote}");
        }
        for remote in ["git@gitlab.com:acme/app.git", "https://gitlab.example.com/acme/platform/app", "git@gitlab-work:acme/app.git", "https://github.gitlab.example.com/acme/app"] {
            assert_eq!(kind_of_remote(remote), Some(ForgeKind::Gitlab), "{remote}");
        }
        for remote in ["https://bitbucket.org/acme/app", "https://codeberg.org/acme/app", "/tmp/app.git", "file:///tmp/app.git", "https://code.example.com/acme/app", "git@work:acme/app.git"] {
            assert_eq!(kind_of_remote(remote), None, "{remote}");
        }
    }

    #[test]
    fn the_kind_of_a_checkout_reads_its_remote() {
        assert_eq!(kind_for(repository(Some("https://github.com/acme/app.git")).path()), Some(ForgeKind::Github));
        assert_eq!(kind_for(repository(Some("git@gitlab.com:acme/app.git")).path()), Some(ForgeKind::Gitlab));
        assert_eq!(kind_for(repository(Some("https://code.example.com/acme/app")).path()), None);
        assert_eq!(kind_for(repository(None).path()), None);
        assert_eq!(kind_for(&tempfile::tempdir().unwrap().path().join("missing")), None);
    }

    #[test]
    fn with_the_switch_off_every_project_uses_github_as_before_and_on_gitlab_uses_gitlab() {
        for origin in [Some("https://github.com/acme/app.git"), Some("https://code.example.com/acme/app"), Some("https://gitlab.com/acme/app.git"), None] {
            let dir = repository(origin);
            assert_eq!(for_project_with(Some(dir.path()), || false).unwrap().kind(), ForgeKind::Github, "{origin:?}");
        }
        for origin in [Some("https://github.com/acme/app.git"), Some("https://code.example.com/acme/app"), None] {
            let dir = repository(origin);
            assert_eq!(for_project_with(Some(dir.path()), || true).unwrap().kind(), ForgeKind::Github, "{origin:?}");
        }
        assert_eq!(for_project_with(None, || true).unwrap().kind(), ForgeKind::Github);
        assert_eq!(for_project(None).unwrap().kind(), ForgeKind::Github);
        let gitlab = repository(Some("https://gitlab.com/acme/app.git"));
        assert_eq!(for_project_with(Some(gitlab.path()), || true).unwrap().kind(), ForgeKind::Gitlab);
    }

    #[test]
    fn a_self_hosted_gitlab_its_name_does_not_tell_is_set_per_project() {
        let dir = repository(Some("https://code.example.com/acme/app"));
        crate::git::run(dir.path(), &["config", "terminalx.forge", "gitlab"]).unwrap();
        assert_eq!(kind_for(dir.path()), Some(ForgeKind::Gitlab));
        assert_eq!(for_project_with(Some(dir.path()), || true).unwrap().kind(), ForgeKind::Gitlab);
        // Off, it is GitHub's as before; the setting does not turn GitLab on.
        assert_eq!(for_project_with(Some(dir.path()), || false).unwrap().kind(), ForgeKind::Github);
        // It wins over the name both ways, and a value it does not know changes nothing.
        let named = repository(Some("https://gitlab.com/acme/app.git"));
        crate::git::run(named.path(), &["config", "terminalx.forge", "GitHub"]).unwrap();
        assert_eq!(kind_for(named.path()), Some(ForgeKind::Github));
        crate::git::run(named.path(), &["config", "terminalx.forge", "bitbucket"]).unwrap();
        assert_eq!(kind_for(named.path()), Some(ForgeKind::Gitlab));
    }

    #[test]
    fn what_only_github_has_is_refused_for_gitlab_merge_requests() {
        let gitlab = repository(Some("git@gitlab.com:acme/app.git"));
        assert_eq!(github_only_with(gitlab.path(), || true).unwrap_err().to_string(), GITHUB_ONLY);
        // Off, the project is as it was before GitLab: gh answers for itself.
        github_only_with(gitlab.path(), || false).unwrap();
        for origin in [Some("https://github.com/acme/app.git"), Some("https://code.example.com/acme/app"), None] {
            github_only_with(repository(origin).path(), || true).unwrap();
        }
    }

    /// The GitHub forge ends in the same `github` function with the same
    /// arguments: these merges are refused by it before any `gh` runs, with
    /// the same words either way.
    #[test]
    fn the_github_forge_merges_through_the_same_function() {
        let dir = repository(Some("https://github.com/acme/app.git"));
        let forge = for_project(Some(dir.path())).unwrap();
        for (number, url) in [(7, "not a url"), (7, "https://github.com/acme/app/pull/8")] {
            let through_forge = forge.merge(dir.path(), number, "squash", Some(url), Some("abc123")).unwrap_err();
            let direct = crate::github::merge_associated_pr_at(dir.path(), number, "squash", Some(url), Some("abc123")).unwrap_err();
            assert_eq!(format!("{through_forge:#}"), format!("{direct:#}"));
        }
    }

    #[test]
    fn the_panel_learns_of_gitlab_by_these_names() {
        assert_eq!(serde_json::to_value(ProjectForge::Gitlab).unwrap(), "gitlab");
        assert_eq!(serde_json::to_value(ProjectForge::GitlabUnavailable).unwrap(), "gitlabUnavailable");
        assert_eq!(serde_json::to_value(ProjectForge::GithubUnavailable).unwrap(), "githubUnavailable");
        assert_eq!(serde_json::to_value(ProjectForge::LocalOnly).unwrap(), "localOnly");
    }
}
