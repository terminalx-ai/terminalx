//! Pull requests through the `gh` CLI, which already holds auth and host
//! configuration. Absent `gh` is one readable line, not a broken panel.

pub mod api_commit;
pub mod conversation;
pub mod reviews;
pub mod stack;

use std::path::{Path, PathBuf};
use std::collections::{BTreeMap, BTreeSet};
use std::process::Command;

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod checks;

/// What a reader is told when `gh` is missing, with the GitHub CLI's own install
/// command for this system where its docs give one (Linux has a package per
/// distribution: its site).
#[cfg(target_os = "macos")]
pub const GH_MISSING: &str = "GitHub CLI (gh) is not installed or not on PATH. Install it with brew install gh.";
#[cfg(windows)]
pub const GH_MISSING: &str = "GitHub CLI (gh) is not installed or not on PATH. Install it with winget install --id GitHub.cli --source winget.";
#[cfg(not(any(target_os = "macos", windows)))]
pub const GH_MISSING: &str = "GitHub CLI (gh) is not installed or not on PATH. Install it from cli.github.com.";

fn gh() -> Result<Command> {
    let p = crate::binpath::resolve("gh").ok_or_else(|| anyhow!(GH_MISSING))?;
    let mut c = Command::new(p);
    c.env("PATH", crate::binpath::login_path());
    c.env("GH_PROMPT_DISABLED", "1");
    c.env("NO_COLOR", "1");
    crate::github_pat::apply_to_command(&mut c);
    Ok(c)
}

/// Whether the GitHub CLI can be run at all (installed and found on the login PATH).
pub fn gh_available() -> bool {
    crate::binpath::resolve("gh").is_some()
}

/// How long one `gh` call may take. Without a limit, a call that hangs on the
/// network would hold whatever is waiting on it for good: a panel, or the
/// issue pipeline's step and its poller.
const GH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

fn output_within(command: Command, timeout: std::time::Duration) -> Result<std::process::Output> {
    crate::github_process::output(command, timeout, None)
}

fn output_admitted(command: Command, timeout: std::time::Duration, ticket: crate::data_privacy::Ticket) -> Result<std::process::Output> {
    crate::github_process::output_admitted(command, timeout, None, ticket)
}

fn run(cwd: &Path, args: &[&str]) -> Result<String> {
    let mut command = gh()?;
    command.current_dir(cwd).args(args);
    let out = output_within(command, GH_TIMEOUT).map_err(|e| anyhow!("gh {}: {}", args.join(" "), crate::github_pat::redact(&format!("{e:#}"))))?;
    if !out.status.success() {
        let err = crate::github_pat::redact(String::from_utf8_lossy(&out.stderr).trim());
        bail!("{}", if err.is_empty() { format!("gh {} failed", args.join(" ")) } else { err });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrCheck {
    pub name: String,
    /// `success`, `failure`, `pending`, `cancelled`, `skipped`, ...
    pub state: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actions: Option<checks::ActionsCheck>,
    /// When the check started and finished, as GitHub gave them with the
    /// check itself (RFC 3339). Absent when GitHub did not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// The line GitHub carries with the check: a check run's output title,
    /// a commit status's description. Untrusted text, shown as such.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    /// The App, when this is a check suite it opened and put nothing in;
    /// never Actions. GitHub opens one for every App that may write checks,
    /// also for one that never does: it then stays `queued` for good.
    #[serde(skip)]
    pub silent: Option<String>,
    /// When GitHub opened that suite.
    #[serde(skip)]
    pub announced_at: Option<String>,
}

/// A time GitHub gave, unless it is its stand-in for none (`0001-01-01…`).
fn github_time(value: &Value) -> Option<String> {
    value.as_str().filter(|at| !at.is_empty() && !at.starts_with("0001-")).map(String::from)
}

/// A line of provider text, on one line and not too long a one.
fn check_summary(value: &Value) -> Option<String> {
    let words = value.as_str()?.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = words.chars().collect();
    match chars.len() {
        0 => None,
        n if n > 120 => Some(format!("{}…", chars[..120].iter().collect::<String>().trim_end())),
        _ => Some(words),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// OPEN | MERGED | CLOSED
    pub state: String,
    pub is_draft: bool,
    pub base: String,
    pub head: String,
    pub additions: u64,
    pub deletions: u64,
    /// MERGEABLE | CONFLICTING | UNKNOWN
    pub mergeable: String,
    #[serde(default)]
    pub merge_state: String,
    /// Why the forge says it cannot merge yet, in its own words, when it
    /// gives one: GitLab's detailed merge status. GitHub leaves it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_blocked_by: Option<String>,
    #[serde(default)]
    pub head_sha: String,
    #[serde(default)]
    pub merge_queue_enabled: Option<bool>,
    #[serde(default)]
    pub merge_queue_entry: Option<MergeQueueEntry>,
    #[serde(default)]
    pub auto_merge_enabled: bool,
    /// None means unread; an empty list means no checks are required.
    #[serde(default)]
    pub required_checks: Option<Vec<String>>,
    #[serde(default)]
    pub deployments: Vec<PrCheck>,
    #[serde(default)]
    pub details_error: Option<String>,
    pub review_decision: Option<String>,
    pub checks: Vec<PrCheck>,
    pub body: String,
    pub author: String,
    /// `owner/name` of the repository the head is on, when that is a fork. Read only where it was asked for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_repository: Option<String>,
    /// The repository's allowed merge methods and default (PRO-255).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_methods: Option<conversation::MergeMethods>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeQueueEntry {
    pub position: u64,
    pub state: String,
}

pub(crate) const FIELDS: &str = "number,title,url,state,isDraft,baseRefName,headRefName,headRefOid,additions,deletions,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,body,author";

pub(crate) fn parse_pr(v: &Value) -> PullRequest {
    let checks: Vec<PrCheck> = v["statusCheckRollup"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|c| {
                    let name = c["name"].as_str().or_else(|| c["context"].as_str()).unwrap_or("check").to_string();
                    let state = match c["status"].as_str() {
                        Some(status) if !status.eq_ignore_ascii_case("completed") => status,
                        _ => c["conclusion"].as_str().filter(|s| !s.is_empty()).or_else(|| c["state"].as_str()).unwrap_or("pending"),
                    }
                    .to_ascii_lowercase();
                    let url = c["detailsUrl"].as_str().or_else(|| c["targetUrl"].as_str()).map(String::from);
                    let actions = url.as_deref().and_then(|url| checks::map_check(v["url"].as_str()?, url));
                    // A commit status's time is when its latest state was posted, not when it ran.
                    let timed = c["__typename"] != "StatusContext";
                    let time = |key: &str| timed.then(|| github_time(&c[key])).flatten();
                    PrCheck { name, state, url, actions, started_at: time("startedAt"), completed_at: time("completedAt"), summary: None, silent: None, announced_at: None }
                })
                .collect()
        })
        .unwrap_or_default();
    PullRequest {
        number: v["number"].as_u64().unwrap_or(0),
        title: v["title"].as_str().unwrap_or("").into(),
        url: v["url"].as_str().unwrap_or("").into(),
        state: v["state"].as_str().unwrap_or("OPEN").into(),
        is_draft: v["isDraft"].as_bool().unwrap_or(false),
        base: v["baseRefName"].as_str().unwrap_or("").into(),
        head: v["headRefName"].as_str().unwrap_or("").into(),
        additions: v["additions"].as_u64().unwrap_or(0),
        deletions: v["deletions"].as_u64().unwrap_or(0),
        mergeable: v["mergeable"].as_str().unwrap_or("UNKNOWN").into(),
        merge_state: v["mergeStateStatus"].as_str().unwrap_or("UNKNOWN").into(),
        merge_blocked_by: None,
        head_sha: v["headRefOid"].as_str().unwrap_or_default().into(),
        merge_queue_enabled: None,
        merge_queue_entry: None,
        auto_merge_enabled: false,
        required_checks: None,
        deployments: v["statusCheckRollup"].as_array().into_iter().flatten().zip(&checks)
            .filter(|(value, check)| value["__typename"] == "StatusContext" && is_deployment(&check.name))
            .map(|(_, check)| check.clone()).collect(),
        details_error: None,
        review_decision: v["reviewDecision"].as_str().filter(|s| !s.is_empty()).map(String::from),
        checks,
        body: v["body"].as_str().unwrap_or("").into(),
        author: v["author"]["login"].as_str().unwrap_or("").into(),
        head_repository: v["isCrossRepository"]
            .as_bool()
            .unwrap_or(false)
            .then(|| Some(format!("{}/{}", v["headRepositoryOwner"]["login"].as_str()?, v["headRepository"]["name"].as_str()?)))
            .flatten(),
        merge_methods: None,
    }
}

/// Commit statuses have no deployment type. Recognize deployment contexts,
/// retaining them in the checks list too (and therefore in its summary).
fn is_deployment(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["deploy", "vercel", "netlify", "heroku", "cloudflare pages"].iter().any(|part| name.contains(part))
}

pub(crate) fn queue_query(url: &str) -> Result<(String, String)> {
    let identity = crate::pr_associations::identity(url)?;
    let parts: Vec<_> = identity.trim_start_matches("https://").split('/').collect();
    let [host, owner, repo, "pull", number] = parts.as_slice() else { bail!("Invalid pull request URL"); };
    let query = format!("query={{repository(owner:{},name:{}){{viewerDefaultMergeMethod mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed pullRequest(number:{number}){{state headRefOid mergeStateStatus isMergeQueueEnabled autoMergeRequest{{enabledAt}} mergeQueueEntry{{position state}}}}}}}}", serde_json::json!(owner), serde_json::json!(repo));
    Ok((host.to_string(), query))
}

pub(crate) fn parse_repo_merge_methods(out: &str) -> Option<conversation::MergeMethods> {
    let value: Value = serde_json::from_str(out).ok()?;
    let repo = &value["data"]["repository"];
    repo["squashMergeAllowed"].is_boolean().then(|| conversation::MergeMethods {
        default: repo["viewerDefaultMergeMethod"].as_str().map(str::to_string),
        merge: repo["mergeCommitAllowed"].as_bool().unwrap_or(true),
        squash: repo["squashMergeAllowed"].as_bool().unwrap_or(true),
        rebase: repo["rebaseMergeAllowed"].as_bool().unwrap_or(true),
    })
}

pub(crate) fn parse_queue_response(out: &str) -> Result<Value> {
    let value: Value = serde_json::from_str(out)?;
    if let Some(errors) = value.get("errors").and_then(Value::as_array).filter(|errors| !errors.is_empty()) {
        bail!("GitHub: {}", errors.iter().filter_map(|error| error["message"].as_str()).collect::<Vec<_>>().join("; "));
    }
    let pr = &value["data"]["repository"]["pullRequest"];
    if !pr.is_object() { bail!("GitHub did not return the pull request's merge queue state"); }
    Ok(pr.clone())
}

fn apply_queue_response(pr: &mut PullRequest, value: &Value) -> Result<()> {
    let state = value["state"].as_str().context("GitHub omitted pull request state")?;
    // Terminal states always discard queue information, even if a response
    // still contains the old entry. A null entry also clears it on removal.
    pr.state = state.into();
    pr.merge_queue_entry = None;
    pr.auto_merge_enabled = state == "OPEN" && value["autoMergeRequest"].is_object();
    pr.merge_queue_enabled = Some(value["isMergeQueueEnabled"].as_bool().context("GitHub omitted merge queue availability")?);
    if state != "OPEN" { return Ok(()); }
    if value["headRefOid"].as_str() != Some(pr.head_sha.as_str()) {
        bail!("The pull request changed while its checks were read. Refresh to try again.");
    }
    pr.merge_state = value["mergeStateStatus"].as_str().context("GitHub omitted merge state")?.into();
    if !value["mergeQueueEntry"].is_null() {
        pr.merge_queue_entry = Some(serde_json::from_value(value["mergeQueueEntry"].clone())?);
    }
    Ok(())
}

/// Panel-only details. Discovery used by cleanup and the pipeline remains a
/// lightweight read. Failed details never erase a PR or imply it can merge.
pub(crate) fn enrich_panel_pr(pr: &mut PullRequest, mut run: impl FnMut(&[&str]) -> Result<GhOutput>) {
    pr.details_error = None;
    pr.required_checks = None;
    pr.merge_queue_entry = None;
    pr.merge_queue_enabled = None;
    pr.auto_merge_enabled = false;
    if pr.state != "OPEN" { return; }
    let result = (|| -> Result<()> {
        let required = run(&["pr", "checks", &pr.url, "--required", "--json", "name"])?;
        let names = parse_required_checks(&required)?;
        let (host, query) = queue_query(&pr.url)?;
        let out = run(&["api", "graphql", "--hostname", &host, "-f", &query])?;
        if !out.success { bail!("{}", out.stderr); }
        apply_queue_response(pr, &parse_queue_response(&out.stdout)?)?;
        pr.merge_methods = parse_repo_merge_methods(&out.stdout);
        pr.required_checks = Some(names);
        Ok(())
    })();
    if let Err(error) = result { pr.details_error = Some(format!("{error:#}")); }
}

fn enrich_panel_pr_concurrent(pr: &mut PullRequest) {
    pr.details_error = None;
    pr.required_checks = None;
    pr.merge_queue_entry = None;
    pr.merge_queue_enabled = None;
    pr.auto_merge_enabled = false;
    if pr.state != "OPEN" { return; }
    let url = pr.url.clone();
    let ticket = crate::github_process::ticket();
    let result = (|| -> Result<()> {
        let (host, query) = queue_query(&url)?;
        let (required, queue_out) = std::thread::scope(|scope| {
            let req_ticket = ticket.clone();
            let q_ticket = ticket.clone();
            let req_handle = scope.spawn(move || {
                crate::github_process::with_ticket(req_ticket, || {
                    run_output(&outside_checkouts(), &["pr", "checks", &url, "--required", "--json", "name"])
                })
            });
            let q_handle = scope.spawn(move || {
                crate::github_process::with_ticket(q_ticket, || {
                    run_output(&outside_checkouts(), &["api", "graphql", "--hostname", &host, "-f", &query])
                })
            });
            (
                req_handle.join().unwrap_or_else(|_| Err(anyhow::anyhow!("required checks thread panicked"))),
                q_handle.join().unwrap_or_else(|_| Err(anyhow::anyhow!("queue query thread panicked"))),
            )
        });
        let names = parse_required_checks(&required?)?;
        let out = queue_out?;
        if !out.success { bail!("{}", out.stderr); }
        apply_queue_response(pr, &parse_queue_response(&out.stdout)?)?;
        pr.merge_methods = parse_repo_merge_methods(&out.stdout);
        pr.required_checks = Some(names);
        Ok(())
    })();
    if let Err(error) = result { pr.details_error = Some(format!("{error:#}")); }
}

pub fn panel_prs_for_branch(cwd: &Path, branch: &str) -> Result<Vec<PullRequest>> {
    let _request = crate::github_process::scope();
    let ticket = crate::github_process::ticket();
    let mut prs = prs_for_branch(cwd, branch)?;
    if prs.len() <= 1 {
        for pr in &mut prs { enrich_panel_pr_concurrent(pr); }
    } else {
        std::thread::scope(|scope| {
            for pr in &mut prs {
                if pr.state == "OPEN" {
                    let ticket = ticket.clone();
                    scope.spawn(move || crate::github_process::with_ticket(ticket, || enrich_panel_pr_concurrent(pr)));
                } else {
                    enrich_panel_pr_concurrent(pr);
                }
            }
        });
    }
    Ok(prs)
}

pub fn panel_pr_details(cwd: &Path, number: u64, url: Option<&str>) -> Result<PullRequest> {
    let _request = crate::github_process::scope();
    let mut pr = associated_pr_details(cwd, number, url)?;
    enrich_panel_pr_concurrent(&mut pr);
    Ok(pr)
}

/// `gh pr list` with the given flags (a `--json` among them), as its records.
pub fn list_prs(cwd: &Path, flags: &[&str]) -> Result<Vec<Value>> {
    let _request = crate::github_process::scope();
    let mut args = vec!["pr", "list"];
    args.extend_from_slice(flags);
    let out = run(cwd, &args)?;
    Ok(serde_json::from_str::<Value>(&out)?.as_array().cloned().unwrap_or_default())
}

/// `owner/repo` of a remote, for matching it to a pull request's head
/// repository: any GitHub spelling, and also an SSH host alias from
/// `~/.ssh/config` (`git@github-work:owner/repo.git`), which only names the
/// host differently. Only compared with heads `gh` itself returned.
pub(crate) fn remote_repo(url: &str) -> Option<String> {
    if let Some(repo) = crate::issues::github_repo_from_url(url) {
        return Some(repo);
    }
    let url = url.trim().trim_end_matches('/');
    // scp-like SSH: `user@alias:owner/repo`, with no scheme.
    let (_, path) = url.split_once('@').filter(|_| !url.contains("://"))?.1.split_once(':')?;
    let path = path.trim_end_matches(".git");
    let mut parts = path.split('/');
    let (owner, repo) = (parts.next()?, parts.next()?);
    (parts.next().is_none() && crate::issues::is_github_repo(&format!("{owner}/{repo}"))).then(|| format!("{owner}/{repo}"))
}

/// Every PR whose head is `branch`, open first then newest.
pub fn prs_for_branch(cwd: &Path, branch: &str) -> Result<Vec<PullRequest>> {
    let _request = crate::github_process::scope();
    prs_for_branch_with(cwd, branch, run)
}

fn preferred_remote_repo(cwd: &Path) -> Option<String> {
    if crate::git::preferred_remote(cwd) == "origin" {
        return None;
    }
    crate::git::remote_url(cwd).as_deref().and_then(remote_repo)
}

fn prs_for_branch_with(cwd: &Path, branch: &str, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<Vec<PullRequest>> {
    let fields = format!("{FIELDS},isCrossRepository,headRepository,headRepositoryOwner");
    let repo_override = preferred_remote_repo(cwd);
    let mut args = vec!["pr", "list", "--head", branch, "--state", "all", "--json", &fields, "--limit", "1000"];
    if let Some(ref repo) = repo_override {
        args.extend(["--repo", repo.as_str()]);
    }
    let out = run(cwd, &args)?;
    let v: Value = serde_json::from_str(&out)?;
    let ours = branch_head_repositories(cwd, branch);
    let mut prs: Vec<PullRequest> = v.as_array().map(|a| a.iter().filter(|pr| has_own_head(pr, &ours)).map(parse_pr).collect()).unwrap_or_default();
    prs.sort_by(|a, b| (b.state == "OPEN").cmp(&(a.state == "OPEN")).then(b.number.cmp(&a.number)));
    // Lookup is also used by workspace deletion checks, and runs while Stats
    // is closed. Only known workspaces/branches contribute installation totals.
    if !prs.is_empty() {
        let recorded = (|| -> Result<()> {
            if is_tracked_pr_branch(cwd, branch)? {
                for pr in &prs { crate::stats::record_pr(&pr.url)?; }
            }
            Ok(())
        })();
        if let Err(error) = recorded {
            log::warn!("record discovered PRs: {error:#}");
            crate::store::activity::report_error(format!("PRs were discovered, but their activity could not be saved: {error:#}"));
        }
    }
    Ok(prs)
}

/// Origin and the branch's push remote identify heads owned by this checkout.
fn branch_head_repositories(cwd: &Path, branch: &str) -> Vec<String> {
    [crate::git::remote_url(cwd), crate::git::push_remote_url(cwd, branch)]
        .into_iter()
        .flatten()
        .filter_map(|url| remote_repo(&url))
        .collect()
}

/// Match the PR's repository to one configured push destination. Return the
/// URL from that same observation so a remote edit cannot replace its identity.
pub(crate) fn head_push_destination(cwd: &Path, branch: &str, repository: &str) -> Result<(String, String)> {
    for remote in crate::git::push_remote(cwd, branch).into_iter().chain(std::iter::once("origin".into())) {
        if let Ok(url) = crate::git::configured_push_url(cwd, &remote) {
            if remote_repo(&url).is_some_and(|repo| repo.eq_ignore_ascii_case(repository)) {
                return Ok((remote, url));
            }
        }
    }
    bail!("The pull request head repository has no matching single push destination in this checkout. Configure its fork remote before resolving conflicts.");
}

/// A PR belongs to its base repository, which need not be this checkout's
/// origin. Keep a matching configured transport (including SSH aliases), or
/// fetch the canonical GitHub repository when no local remote names it.
pub(crate) fn base_fetch_destination(cwd: &Path, pr: &PrSnapshot) -> Result<String> {
    let (repository, number) = pr_url_parts(&pr.url).context("GitHub did not identify the pull request's base repository.")?;
    if number != pr.number { bail!("The pull request URL does not match its number."); }
    for remote in crate::git::run(cwd, &["remote"])?.lines() {
        let Ok(urls) = crate::git::run(cwd, &["config", "--get-all", &format!("remote.{remote}.url")]) else { continue };
        let urls: Vec<_> = urls.lines().filter(|url| !url.is_empty()).collect();
        if let [url] = urls.as_slice() {
            if remote_repo(url).is_some_and(|repo| repo.eq_ignore_ascii_case(&repository)) {
                return Ok((*url).into());
            }
        }
    }
    Ok(format!("https://github.com/{repository}.git"))
}

fn head_repository(pr: &Value) -> Option<String> {
    let owner = pr["headRepositoryOwner"]["login"].as_str().filter(|s| !s.is_empty())?;
    let name = pr["headRepository"]["name"].as_str().filter(|s| !s.is_empty())?;
    Some(format!("{owner}/{name}"))
}

fn has_own_head(pr: &Value, ours: &[String]) -> bool {
    // Another fork can reuse the same branch name, so a cross-repository PR
    // counts only when its head repository is one of this checkout's remotes.
    pr["isCrossRepository"].as_bool() != Some(true) || {
        head_repository(pr).is_some_and(|repo| ours.iter().any(|ours| ours.eq_ignore_ascii_case(&repo)))
    }
}

fn canonical_path(path: &Path) -> PathBuf {
    crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Targeted membership check for a single `(cwd, branch)` without spawning
/// `git worktree list` across every unrelated project on the machine.
fn is_tracked_pr_branch(cwd: &Path, branch: &str) -> Result<bool> {
    let target = canonical_path(cwd);
    for session in crate::store::index::stored()?.iter() {
        if session.branch.as_deref() == Some(branch) {
            let session_cwd = if Path::new(&session.cwd).exists() { &session.cwd } else { &session.project_path };
            if canonical_path(Path::new(session_cwd)) == target {
                return Ok(true);
            }
        }
        if let Some(removed) = &session.removed_workspace {
            if removed.branch.as_deref() == Some(branch) && canonical_path(Path::new(&session.project_path)) == target {
                return Ok(true);
            }
        }
    }
    let target_common = crate::git::common_dir(&target);
    for project in crate::store::projects::list()?.0 {
        let path = Path::new(&project.path);
        if !path.exists() { continue; }
        let project_canon = canonical_path(path);
        // Only inspect the repository that actually owns `cwd`.
        let same_repo = project_canon == target
            || target.starts_with(&project_canon)
            || target_common.as_ref().is_some_and(|c| crate::git::common_dir(&project_canon).as_ref() == Some(c));
        if !same_repo { continue; }
        if let Ok(worktrees) = crate::git::list_worktrees(path) {
            for (wt_path, wt_branch) in worktrees {
                if wt_branch.as_deref() == Some(branch) {
                    let wt_cwd = if Path::new(&wt_path).exists() { Path::new(&wt_path) } else { path };
                    if canonical_path(wt_cwd) == target {
                        return Ok(true);
                    }
                }
            }
        }
    }
    Ok(false)
}

fn tracked_pr_branches() -> Result<BTreeSet<(PathBuf, String)>> {
    let mut branches = BTreeSet::new();
    for session in crate::store::index::stored()?.iter() {
        if let Some(branch) = &session.branch {
            let cwd = if Path::new(&session.cwd).exists() { &session.cwd } else { &session.project_path };
            branches.insert((canonical_path(Path::new(cwd)), branch.clone()));
        }
        if let Some(removed) = &session.removed_workspace {
            if let Some(branch) = &removed.branch {
                branches.insert((canonical_path(Path::new(&session.project_path)), branch.clone()));
            }
        }
    }
    for project in crate::store::projects::list()?.0 {
        let path = Path::new(&project.path);
        if !path.exists() { continue; }
        if let Ok(worktrees) = crate::git::list_worktrees(path) {
            for (path, branch) in worktrees {
                if let Some(branch) = branch {
                    let cwd = if Path::new(&path).exists() { Path::new(&path) } else { Path::new(&project.path) };
                    branches.insert((canonical_path(cwd), branch));
                }
            }
        }
    }
    Ok(branches)
}

/// Group `(cwd, branch)` pairs by repository common-dir so batched GraphQL
/// `branch_prs()` queries each repo once instead of spawning `gh pr list` per branch.
fn group_branches_by_repo(tracked: BTreeSet<(PathBuf, String)>) -> Vec<(PathBuf, Vec<String>)> {
    let mut by_repo: std::collections::BTreeMap<PathBuf, (PathBuf, BTreeSet<String>)> = std::collections::BTreeMap::new();
    for (cwd, branch) in tracked {
        let key = crate::git::common_dir(&cwd).unwrap_or_else(|| cwd.clone());
        by_repo.entry(key).or_insert_with(|| (cwd, BTreeSet::new())).1.insert(branch);
    }
    by_repo.into_values().map(|(cwd, branches)| (cwd, branches.into_iter().collect())).collect()
}

/// Repeatable startup discovery, including retained archived/removed branches.
/// No account-wide PR search and no dependence on opening the PR/Stats panels.
pub fn recover_workspace_prs() -> Result<()> {
    let _request = crate::github_process::scope();
    let grouped = group_branches_by_repo(tracked_pr_branches()?);
    let mut errors = Vec::new();
    for (cwd, branches) in grouped {
        if branches.is_empty() { continue; }
        match branch_prs(&cwd, &branches) {
            Ok(found) => {
                for pr in found.values() {
                    if !pr.url.is_empty() {
                        if let Err(error) = crate::stats::record_pr(&pr.url) {
                            errors.push(format!("{} ({}): {error:#}", cwd.display(), pr.url));
                        }
                    }
                }
            }
            Err(error) => {
                errors.push(format!("{} ({} branches): {error:#}", cwd.display(), branches.len()));
            }
        }
    }
    if !errors.is_empty() { bail!("{}", errors.join("; ")); }
    Ok(())
}

/// Read/write a conversation by full PR identity using the local gh account.
pub fn pr_conversation(url: &str) -> Result<conversation::Conversation> {
    conversation::read_with(&conversation::Target::new(url)?, |args| run(&outside_checkouts(), args))
}

pub fn pr_conversation_action(url: &str, action: conversation::Action) -> Result<conversation::Update> {
    conversation::update_with(&conversation::Target::new(url)?, action, |args| run(&outside_checkouts(), args))
}

pub fn pr_reviewer_search(url: &str, query: &str) -> Result<Vec<String>> {
    conversation::search_with(&conversation::Target::new(url)?, query, |args| run(&outside_checkouts(), args))
}

/// One pull request by number, for command-palette task URLs.
pub fn pr_details(cwd: &Path, number: u64) -> Result<PullRequest> {
    let _request = crate::github_process::scope();
    pr_to_start_with(cwd, number, run).map(|(pr, _)| pr)
}

/// The pull request a session starts from, and whose code it is when that is
/// not this repository's.
pub(crate) fn starting_pr(cwd: &Path, number: u64) -> Result<(PullRequest, Option<String>)> {
    let _request = crate::github_process::scope();
    pr_to_start_with(cwd, number, run)
}

fn pr_to_start_with(cwd: &Path, number: u64, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<(PullRequest, Option<String>)> {
    let fields = format!("{FIELDS},isCrossRepository,headRepository,headRepositoryOwner");
    let value: Value = serde_json::from_str(&run(cwd, &["pr", "view", &number.to_string(), "--json", &fields])?)?;
    Ok((parse_pr(&value), outside_head(&value)))
}

/// Whose code a pull request holds. Only GitHub's own word that it comes from
/// this repository makes it this repository's: no answer does not.
fn outside_head(pr: &Value) -> Option<String> {
    (pr["isCrossRepository"].as_bool() != Some(false)).then(|| head_repository(pr).unwrap_or_else(|| crate::outside_code::SOMEBODY_ELSE.into()))
}

/// An associated PR is addressed by its full identity, not a number in the
/// currently selected repository. Use gh's host routing from the URL.
fn associated_target(number: u64, url: Option<&str>) -> Result<String> {
    let Some(url) = url else { return Ok(number.to_string()); };
    let identity = crate::pr_associations::identity(url)?;
    if identity.rsplit('/').next().and_then(|n| n.parse::<u64>().ok()) != Some(number) {
        bail!("Pull request number does not match its URL");
    }
    Ok(identity)
}

pub fn associated_pr_details(cwd: &Path, number: u64, url: Option<&str>) -> Result<PullRequest> {
    let _request = crate::github_process::scope();
    if url.is_none() { return pr_details(cwd, number); }
    let target = associated_target(number, url)?;
    let out = run(&outside_checkouts(), &["pr", "view", &target, "--json", FIELDS])?;
    Ok(parse_pr(&serde_json::from_str(&out)?))
}

/// A pull request's state alone (OPEN, MERGED or CLOSED), addressed by its
/// URL when it has one, else by its number in `cwd`'s repository.
pub fn pr_state(cwd: &Path, number: u64, url: Option<&str>) -> Result<String> {
    let _request = crate::github_process::scope();
    let (dir, target) = match url {
        Some(_) => (outside_checkouts(), associated_target(number, url)?),
        None => (cwd.to_path_buf(), number.to_string()),
    };
    let out = run(&dir, &["pr", "view", &target, "--json", "state"])?;
    let value: Value = serde_json::from_str(&out)?;
    value["state"].as_str().map(str::to_string).context("GitHub gave no state for the pull request")
}

#[cfg(all(test, unix))]
pub fn merge_associated_pr(cwd: &Path, number: u64, method: &str, url: Option<&str>) -> Result<()> {
    merge_associated_pr_at(cwd, number, method, url, None)
}

/// Head-pinned merge from the PR panel (PRO-255): when `head_sha` is given and
/// `method` is merge/squash/rebase, pins the merge via `--match-head-commit`.
pub fn merge_associated_pr_at(cwd: &Path, number: u64, method: &str, url: Option<&str>, head_sha: Option<&str>) -> Result<()> {
    let _request = crate::github_process::scope();
    let head = head_sha.map(str::trim).filter(|s| !s.is_empty());
    if let (Some(commit), true) = (head, matches!(method, "merge" | "squash" | "rebase")) {
        let outcome = if let Some(pr_url) = url {
            let (repo, num) = pr_url_parts(pr_url).context("Invalid pull request URL")?;
            if num != number { bail!("Pull request number does not match its URL"); }
            merge_pr_at_in(&repo, number, method, commit)?
        } else {
            merge_pr_at(cwd, number, method, commit)?
        };
        return match outcome {
            PinnedMerge::Merged | PinnedMerge::Accepted => Ok(()),
            PinnedMerge::HeadMoved { .. } => bail!("The pull request head changed. Refresh before merging."),
            PinnedMerge::Refused(reason) => bail!("{reason}"),
        };
    }
    if url.is_none() { return merge_pr(cwd, number, method); }
    let target = associated_target(number, url)?;
    merge_pr_target(&outside_checkouts(), &target, method)
}

/// Toggle GitHub auto-merge on a pull request (PRO-255).
pub fn set_auto_merge(cwd: &Path, number: u64, enable: bool, method: Option<&str>, url: Option<&str>) -> Result<()> {
    let _request = crate::github_process::scope();
    let (dir, target) = match url {
        Some(_) => (outside_checkouts(), associated_target(number, url)?),
        None => (cwd.to_path_buf(), number.to_string()),
    };
    set_auto_merge_with(&dir, &target, enable, method, run)
}

pub(crate) fn set_auto_merge_with(
    dir: &Path,
    target: &str,
    enable: bool,
    method: Option<&str>,
    run: impl FnOnce(&Path, &[&str]) -> Result<String>,
) -> Result<()> {
    if enable {
        let flag = merge_flag(method.unwrap_or("squash"));
        run(dir, &["pr", "merge", target, "--auto", flag]).map(|_| ())
    } else {
        run(dir, &["pr", "merge", target, "--disable-auto"]).map(|_| ())
    }
}

/// "Delete the branch after merge" in the panel's merge menu: the pull request's head branch on GitHub, only once it has
/// merged, only when it is in the same repository (a fork's branch is not ours), and only while it still points at the
/// head that merged. Already gone (GitHub deletes merged branches itself when the repository is set to) is done.
pub fn delete_merged_branch(cwd: &Path, number: u64, url: Option<&str>) -> Result<()> {
    let _request = crate::github_process::scope();
    let target = associated_target(number, url)?;
    let dir = if url.is_some() { outside_checkouts() } else { cwd.to_path_buf() };
    delete_merged_branch_with(&target, |args| run(&dir, args))
}

fn delete_merged_branch_with(target: &str, mut run: impl FnMut(&[&str]) -> Result<String>) -> Result<()> {
    let view: Value = serde_json::from_str(&run(&["pr", "view", target, "--json", "state,url,headRefName,headRefOid,isCrossRepository"])?)?;
    if view["state"] != "MERGED" { bail!("the pull request has not merged"); }
    if view["isCrossRepository"] != false { bail!("it is in another repository"); }
    let branch = view["headRefName"].as_str().filter(|b| !b.is_empty()).context("GitHub omitted the head branch")?;
    let head = view["headRefOid"].as_str().filter(|h| !h.is_empty()).context("GitHub omitted the head commit")?;
    if branch.starts_with('-') || !branch.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'/')) {
        bail!("its name cannot be deleted from here");
    }
    let identity = crate::pr_associations::identity(view["url"].as_str().context("GitHub omitted the pull request URL")?)?;
    let parts: Vec<_> = identity.trim_start_matches("https://").split('/').collect();
    let [host, owner, repo, "pull", _] = parts.as_slice() else { bail!("Invalid pull request URL"); };
    let reference = format!("repos/{owner}/{repo}/git/ref/heads/{branch}");
    let at = match run(&["api", "--hostname", host, &reference, "--jq", ".object.sha"]) {
        Ok(at) => at,
        // GitHub also answers Not Found when the account cannot see the repository (SSO not authorised, a token
        // without it): gone only when the repository itself can be read.
        Err(error) if format!("{error:#}").contains("Not Found") => {
            return match run(&["api", "--hostname", host, &format!("repos/{owner}/{repo}"), "--jq", ".full_name"]) {
                Ok(_) => Ok(()),
                Err(_) => bail!("this account cannot see the branch on GitHub"),
            };
        }
        Err(error) => return Err(error),
    };
    if at.trim() != head { bail!("it has moved since the merge"); }
    match run(&["api", "--hostname", host, "--method", "DELETE", &format!("repos/{owner}/{repo}/git/refs/heads/{branch}")]) {
        Err(error) if !format!("{error:#}").contains("Reference does not exist") => Err(error),
        _ => Ok(()),
    }
}

pub fn ready_associated_pr(cwd: &Path, number: u64, url: Option<&str>) -> Result<()> {
    let _request = crate::github_process::scope();
    if url.is_none() { return mark_ready(cwd, number); }
    let target = associated_target(number, url)?;
    run(&outside_checkouts(), &["pr", "ready", &target]).map(|_| ())
}

pub fn create_pr(cwd: &Path, title: &str, body: &str, base: Option<&str>, draft: bool) -> Result<String> {
    let _request = crate::github_process::scope();
    create_pr_with(cwd, title, body, base, draft, run)
}

/// The account used by API writes, which may differ from the checkout's SSH key.
pub fn authenticated_login(cwd: &Path, destination: &str) -> Result<String> {
    let _request = crate::github_process::scope();
    authenticated_login_with(cwd, destination, run)
}

fn authenticated_login_with(cwd: &Path, destination: &str, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<String> {
    let url = url::Url::parse(destination)?;
    let host = url.host_str().context("The GitHub destination has no host.")?;
    let host = url.port().map(|port| format!("{host}:{port}")).unwrap_or_else(|| host.to_string());
    let login = run(cwd, &["api", "--hostname", &host, "user", "--jq", ".login"])?;
    let login = login.trim();
    if login.is_empty() || !login.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        bail!("GitHub did not identify the signed-in account.");
    }
    Ok(login.to_string())
}

#[derive(Debug, Default)]
struct PrCreateRemoteContext {
    branch: Option<String>,
    push_remote: Option<String>,
    fetch_repo: Option<String>,
    push_repo: Option<String>,
    base_repo: Option<String>,
}

/// The default repository `gh` resolves for this checkout from `remote.<name>.gh-resolved`.
fn gh_resolved_base_repo(cwd: &Path) -> Option<String> {
    let out = crate::git::run(cwd, &["config", "--get-regexp", r"^remote\..*\.gh-resolved$"]).ok()?;
    for line in out.lines() {
        let Some((key, value)) = line.split_once(char::is_whitespace) else { continue };
        let Some(remote) = key.strip_prefix("remote.").and_then(|rest| rest.strip_suffix(".gh-resolved")) else { continue };
        let value = value.trim();
        if value == "base" {
            if let Some(repo) = crate::git::run(cwd, &["remote", "get-url", "--", remote]).ok().and_then(|u| remote_repo(&u)) {
                return Some(repo);
            }
        } else if value.contains('/') && crate::issues::is_github_repo(value) {
            return Some(value.to_string());
        }
    }
    None
}

/// The single effective push URL for `remote`, expanding `url.*.pushInsteadOf`
/// and `url.*.insteadOf` rewrites just as `git push` does. Returns `None` when
/// multiple push URLs are configured so we never guess among them.
fn resolved_single_push_url(cwd: &Path, remote: &str) -> Option<String> {
    let out = crate::git::run(cwd, &["remote", "get-url", "--push", "--all", "--", remote]).ok()?;
    let mut urls = out.lines().map(str::trim).filter(|url| !url.is_empty());
    let first = urls.next()?;
    if urls.next().is_some() {
        return None;
    }
    Some(first.to_string())
}

fn pr_create_remote_context(cwd: &Path, repo_override: Option<&str>) -> PrCreateRemoteContext {
    let branch = crate::git::current_branch(cwd);
    let push_remote = branch
        .as_deref()
        .and_then(|b| crate::git::push_remote(cwd, b))
        .or_else(|| branch.as_ref().map(|_| "origin".to_string()));
    let fetch_repo = push_remote
        .as_deref()
        .filter(|r| !r.starts_with('-'))
        .and_then(|r| crate::git::run(cwd, &["remote", "get-url", "--", r]).ok())
        .and_then(|u| remote_repo(&u));
    let push_repo = push_remote
        .as_deref()
        .filter(|r| !r.starts_with('-'))
        .and_then(|r| resolved_single_push_url(cwd, r))
        .and_then(|u| remote_repo(&u));
    let base_repo = repo_override
        .map(str::to_string)
        .or_else(|| gh_resolved_base_repo(cwd))
        .or_else(|| crate::git::remote_url(cwd).as_deref().and_then(remote_repo));
    PrCreateRemoteContext { branch, push_remote, fetch_repo, push_repo, base_repo }
}

/// When a remote's `pushurl` targets a different GitHub repository than its fetch
/// `url`, `gh pr create` without `--head` looks up the branch on the fetch repo
/// and fails. Pass `--head` for the actual push destination so `gh` matches where
/// `git push` sent the commits.
fn pr_create_head_override(ctx: &PrCreateRemoteContext) -> Option<String> {
    let branch = ctx.branch.as_deref()?;
    let fetch_repo = ctx.fetch_repo.as_deref()?;
    let push_repo = ctx.push_repo.as_deref()?;
    if fetch_repo.eq_ignore_ascii_case(push_repo) {
        return None;
    }
    if ctx.base_repo.as_deref().is_some_and(|base| base.eq_ignore_ascii_case(push_repo)) {
        return Some(branch.to_string());
    }
    let (owner, _) = push_repo.split_once('/')?;
    Some(format!("{owner}:{branch}"))
}

fn is_create_pr_ref_mismatch(message: &str) -> bool {
    let is_create_pr = message.contains("createPullRequest") || message.contains("pull request create failed");
    is_create_pr && [
        "Head sha can't be blank",
        "Base sha can't be blank",
        "Head repository can't be blank",
        "Head ref must be a branch",
        "not all refs are readable",
    ].iter().any(|needle| message.contains(needle))
}

/// Turn GitHub's raw GraphQL `createPullRequest` ref-mismatch errors into a plain
/// explanation naming the mismatched remotes and what to do next.
fn explain_create_pr_error(ctx: &PrCreateRemoteContext, error: anyhow::Error) -> anyhow::Error {
    let raw = format!("{error:#}");
    if !is_create_pr_ref_mismatch(&raw) {
        return error;
    }
    if let (Some(fetch_repo), Some(push_repo)) = (ctx.fetch_repo.as_deref(), ctx.push_repo.as_deref()) {
        if !fetch_repo.eq_ignore_ascii_case(push_repo) {
            let remote = ctx.push_remote.as_deref().unwrap_or("origin");
            let branch = ctx.branch.as_deref().map(|b| format!("branch \"{b}\"")).unwrap_or_else(|| "the pushed branch".to_string());
            return anyhow!(
                "Remote \"{remote}\" fetches from {fetch_repo} but pushes to {push_repo}, so GitHub could not match {branch} for the pull request. Align the remote's fetch and push URLs or run `gh repo set-default {push_repo}`, then try again (or stop Auto PR if you do not need a pull request)."
            );
        }
    }
    if let (Some(push_repo), Some(base_repo)) = (ctx.push_repo.as_deref(), ctx.base_repo.as_deref()) {
        if !push_repo.eq_ignore_ascii_case(base_repo) {
            let branch = ctx.branch.as_deref().map(|b| format!("Branch \"{b}\"")).unwrap_or_else(|| "This branch".to_string());
            return anyhow!(
                "{branch} was pushed to {push_repo}, but pull requests target {base_repo} and GitHub could not match the two repositories. Check your git remotes or run `gh repo set-default {push_repo}`, then try again (or stop Auto PR if you do not need a pull request)."
            );
        }
    }
    let branch = ctx.branch.as_deref().map(|b| format!(" \"{b}\"")).unwrap_or_default();
    anyhow!(
        "GitHub could not match the base and head branches for{branch} when opening the pull request. Check that the branch is pushed to the right remote and that `gh repo set-default` points to the repository you want, then try again (or stop Auto PR if you do not need a pull request)."
    )
}

fn create_pr_with(cwd: &Path, title: &str, body: &str, base: Option<&str>, draft: bool, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<String> {
    let repo_override = preferred_remote_repo(cwd);
    let context = pr_create_remote_context(cwd, repo_override.as_deref());
    let head_override = pr_create_head_override(&context);
    let mut args = vec!["pr", "create", "--title", title, "--body", body];
    if let Some(ref repo) = repo_override {
        args.extend(["--repo", repo.as_str()]);
    }
    if let Some(b) = base {
        args.extend(["--base", b]);
    }
    if let Some(ref head) = head_override {
        args.extend(["--head", head.as_str()]);
    }
    if draft {
        args.push("--draft");
    }
    let out = run(cwd, &args).map_err(|error| explain_create_pr_error(&context, error))?;
    let url = out.trim().lines().last().unwrap_or("").to_string();
    if let Err(error) = crate::stats::record_pr(&url) {
        log::warn!("record created PR: {error:#}");
        crate::store::activity::report_error(format!("The PR was created, but saving its activity failed: {error:#}"));
    }
    Ok(url)
}

/// The pull request as the issue pipeline's merge gate reads it. Validation
/// requests name `head_sha`, and a final head read invalidates that evidence
/// if the branch moved while it was collected.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrSnapshot {
    pub number: u64,
    pub url: String,
    pub title: String,
    pub body: String,
    /// OPEN | MERGED | CLOSED
    pub state: String,
    pub is_draft: bool,
    pub base: String,
    pub head: String,
    pub head_sha: String,
    /// GitHub's head repository, including fork ownership. Missing identity
    /// cannot authorize a conflict-resolution push.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_repository: Option<String>,
    /// MERGEABLE | CONFLICTING | UNKNOWN
    pub mergeable: String,
    /// CLEAN | UNSTABLE | BLOCKED | BEHIND | DIRTY | DRAFT | HAS_HOOKS | UNKNOWN
    pub merge_state: String,
    #[serde(default)]
    pub review_decision: Option<String>,
    pub checks: Vec<PrCheck>,
    /// Required checks reported by GitHub, by name. With none reported,
    /// every check counts. GitHub's merge state also gates unpublished
    /// requirements, which `gh pr checks --required` does not list.
    #[serde(default)]
    pub required_checks: Option<Vec<String>>,
    /// GitHub would not let this token read the commit's checks: a cloud
    /// workspace's token may lack the permission. `checks` is then empty and
    /// says nothing; no merge is concluded from it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub checks_unread: bool,
    /// None means workflow/suite evidence has not been read. An empty list is
    /// a successful read with no producers, not permission to assume no CI.
    #[serde(default)]
    pub validation: Option<Vec<PrCheck>>,
}

impl PrSnapshot {
    /// Forget the suites nothing was put in ([`PrCheck::silent`]). Only for a
    /// reader that does not merge on what is left: one may also belong to a CI
    /// that has not begun yet.
    pub fn leave_out_silent_suites(&mut self) {
        if let Some(validation) = self.validation.as_mut() {
            validation.retain(|check| check.silent.is_none());
        }
    }

    /// Only those of `apps`, which [`quiet_apps_in`] found.
    pub fn leave_out_silent_suites_of(&mut self, apps: &BTreeSet<String>) {
        if let Some(validation) = self.validation.as_mut() {
            validation.retain(|check| check.silent.as_ref().is_none_or(|app| !apps.contains(app)));
        }
    }
}

const SNAPSHOT_FIELDS: &str = "number,title,url,state,isDraft,baseRefName,headRefName,headRefOid,additions,deletions,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,body,author,headRepository,headRepositoryOwner";

pub(crate) fn parse_snapshot(v: &Value) -> PrSnapshot {
    let pr = parse_pr(v);
    PrSnapshot {
        number: pr.number,
        url: pr.url,
        title: pr.title,
        body: pr.body,
        state: pr.state,
        is_draft: pr.is_draft,
        base: pr.base,
        head: pr.head,
        head_sha: v["headRefOid"].as_str().unwrap_or("").into(),
        head_repository: head_repository(v),
        mergeable: pr.mergeable,
        merge_state: v["mergeStateStatus"].as_str().unwrap_or("UNKNOWN").into(),
        review_decision: pr.review_decision,
        checks: pr.checks,
        required_checks: None,
        checks_unread: false,
        validation: None,
    }
}

/// A bounded, batched GraphQL read for UI status. Full workflow/suite evidence
/// is deliberately collected only when a Merge action is about to run.
pub fn branch_snapshot(cwd: &Path, branch: &str) -> Result<Option<PrSnapshot>> {
    let _request = crate::github_process::scope();
    branch_snapshot_with(cwd, branch, false, run)
}

/// Explicit refreshes/actions preserve the PR tab's limited-checks permission
/// fallback. Automatic polling still makes only one query and backs off.
pub fn branch_snapshot_on_demand(cwd: &Path, branch: &str) -> Result<Option<PrSnapshot>> {
    let _request = crate::github_process::scope();
    branch_snapshot_with(cwd, branch, true, run)
}

fn branch_snapshot_with(cwd: &Path, branch: &str, allow_unread: bool, mut run: impl FnMut(&Path, &[&str]) -> Result<String>) -> Result<Option<PrSnapshot>> {
    let fields = format!("{SNAPSHOT_FIELDS},isCrossRepository,headRepository,headRepositoryOwner");
    let mut read = |fields: &str| run(cwd, &["pr", "list", "--head", branch, "--state", "all", "--limit", "100", "--json", fields]);
    let (out, checks_unread) = match read(&fields) {
        Ok(out) => (out, false),
        Err(error) if allow_unread && not_permitted(&format!("{error:#}")) => (read(&without_checks(&fields)).map_err(|_| error)?, true),
        Err(error) => return Err(error),
    };
    let records: Vec<Value> = serde_json::from_str(&out)?;
    let origin = crate::git::remote_url(cwd).as_deref().and_then(crate::issues::github_repo_from_url);
    let mut prs: Vec<_> = records.iter().filter(|pr| {
        pr["isCrossRepository"].as_bool() != Some(true) || origin.as_ref().is_some_and(|origin| {
            origin.eq_ignore_ascii_case(&format!("{}/{}", pr["headRepositoryOwner"]["login"].as_str().unwrap_or_default(), pr["headRepository"]["name"].as_str().unwrap_or_default()))
        })
    }).map(|record| {
        let mut pr = parse_snapshot(record);
        pr.checks_unread = checks_unread;
        pr
    }).collect();
    prs.sort_by(|a, b| (b.state == "OPEN").cmp(&(a.state == "OPEN")).then(b.number.cmp(&a.number)));
    // A full page cannot prove that an older open PR does not exist.
    if records.len() == 100 && prs.first().is_none_or(|pr| pr.state != "OPEN") {
        bail!("Pull request history is truncated; open the PR tab to inspect it.");
    }
    let pr = prs.into_iter().next();
    if pr.as_ref().is_some_and(|pr| pr.head_sha.is_empty()) { bail!("GitHub omitted the pull request head."); }
    Ok(pr)
}

/// What a `gh` call printed and how it ended, for the calls whose exit code
/// is part of the answer.
pub(crate) struct GhOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

fn run_output(cwd: &Path, args: &[&str]) -> Result<GhOutput> {
    let mut command = gh()?;
    command.current_dir(cwd).args(args);
    let out = output_within(command, GH_TIMEOUT).with_context(|| format!("gh {}", args.join(" ")))?;
    Ok(GhOutput {
        success: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: crate::github_pat::redact(String::from_utf8_lossy(&out.stderr).trim()),
    })
}

/// Which of the checks reported on this pull request's commit are required.
/// `gh pr checks --required` exits non-zero while one is pending or failing
/// and still prints the list. With none among them it says so in words, and in
/// different words when the commit has no checks of any kind. An empty list
/// says nothing of a required check that has not reported yet: whether the
/// branch requires any is [`base_requires_checks_in`]'s to say.
pub(crate) fn parse_required_checks(output: &GhOutput) -> Result<Vec<String>> {
    if let Ok(Value::Array(checks)) = serde_json::from_str::<Value>(output.stdout.trim()) {
        let names: BTreeSet<String> = checks.iter().map(|check| check["name"].as_str().filter(|name| !name.is_empty()).map(String::from).context("GitHub omitted a required check name")).collect::<Result<_>>()?;
        return Ok(names.into_iter().collect());
    }
    let said = |words: &str| output.stderr.contains(words) || output.stdout.contains(words);
    if said("no required checks reported") || said("no checks reported") {
        return Ok(Vec::new());
    }
    bail!("{}", if output.stderr.is_empty() { "gh pr checks --required failed".to_string() } else { output.stderr.clone() })
}

/// One pull request with its head commit, the checks on that commit, and
/// which of them are required.
/// Concurrent live PR snapshot: overlaps required-checks and the 4-way
/// validation read waves to avoid 11+ sequential `gh` round-trips while keeping
/// the exact same bracketing consistency guarantee as [`pr_snapshot_with`].
pub fn pr_snapshot(cwd: &Path, number: u64) -> Result<PrSnapshot> {
    let _request = crate::github_process::scope();
    pr_snapshot_concurrent(cwd, number, run, run_output)
}

fn pr_snapshot_concurrent(
    cwd: &Path,
    number: u64,
    run_fn: impl Fn(&Path, &[&str]) -> Result<String> + Sync,
    run_output_fn: impl Fn(&Path, &[&str]) -> Result<GhOutput> + Sync,
) -> Result<PrSnapshot> {
    let n = number.to_string();
    let (out, checks_unread) = match run_fn(cwd, &["pr", "view", &n, "--json", SNAPSHOT_FIELDS]) {
        Ok(out) => (out, false),
        Err(error) if not_permitted(&format!("{error:#}")) => (run_fn(cwd, &["pr", "view", &n, "--json", &without_checks(SNAPSHOT_FIELDS)]).map_err(|_| error)?, true),
        Err(error) => return Err(error),
    };
    let mut snapshot = parse_snapshot(&serde_json::from_str(&out)?);
    snapshot.checks_unread = checks_unread;
    if snapshot.head_sha.is_empty() {
        bail!("GitHub did not say which commit pull request #{number} is at.");
    }
    if snapshot.state == "OPEN" && !snapshot.checks_unread {
        let ticket = crate::github_process::ticket();
        let run_output_ref = &run_output_fn;
        let run_ref = &run_fn;
        let snapshot_ref = &snapshot;
        let n_ref = n.as_str();
        let (required_res, evidence_res) = std::thread::scope(|scope| {
            let req_ticket = ticket.clone();
            let ev_ticket = ticket.clone();
            let req = scope.spawn(move || {
                crate::github_process::with_ticket(req_ticket, || {
                    run_output_ref(cwd, &["pr", "checks", n_ref, "--required", "--json", "name"])
                })
            });
            let ev = scope.spawn(move || {
                crate::github_process::with_ticket(ev_ticket, || {
                    validation_concurrent(cwd, snapshot_ref, run_ref)
                })
            });
            (
                req.join().unwrap_or_else(|_| Err(anyhow::anyhow!("required checks thread panicked"))),
                ev.join().unwrap_or_else(|_| Err(anyhow::anyhow!("validation thread panicked"))),
            )
        });
        let required = required_res?;
        if not_permitted(&required.stderr) {
            snapshot.checks_unread = true;
            snapshot.checks.clear();
        } else {
            snapshot.required_checks = Some(parse_required_checks(&required)?);
        }
        if !snapshot.checks_unread {
            match evidence_res {
                Ok((validation, checks)) => {
                    snapshot.validation = Some(validation);
                    snapshot.checks = checks;
                }
                Err(error) if not_permitted(&format!("{error:#}")) => snapshot.checks_unread = true,
                Err(error) => return Err(error),
            }
            let current: Value = serde_json::from_str(&run_fn(cwd, &["pr", "view", &n, "--json", "headRefOid"])?)?;
            let head = current["headRefOid"].as_str().context("GitHub omitted the current head")?;
            if head != snapshot.head_sha {
                snapshot.head_sha = head.into();
                snapshot.validation = None;
            }
        }
    }
    Ok(snapshot)
}

fn read_paginated_validation(cwd: &Path, path: &str, key: &str, run_fn: &(impl Fn(&Path, &[&str]) -> Result<String> + Sync)) -> Result<Vec<Value>> {
    let pages: Vec<Value> = serde_json::from_str(&run_fn(cwd, &["api", path, "--paginate", "--slurp"])?)?;
    let total = pages.first().and_then(|page| page["total_count"].as_u64()).context("GitHub omitted validation count")?;
    let mut records = Vec::new();
    let mut ids = BTreeSet::new();
    for page in &pages {
        if page["total_count"].as_u64() != Some(total) {
            bail!("GitHub validation changed during pagination; retry the snapshot");
        }
        for record in page[key].as_array().context("GitHub omitted validation records")? {
            let id = record["id"].as_u64().context("GitHub omitted validation identity")?;
            if !ids.insert(id) { bail!("GitHub repeated validation records during pagination; retry the snapshot"); }
            records.push(record.clone());
        }
    }
    if records.len() as u64 != total {
        bail!("GitHub returned incomplete validation evidence ({}/{total})", records.len());
    }
    records.sort_by_key(|record| record["id"].as_u64());
    Ok(records)
}

type ValidationWave = (Vec<Value>, Vec<Value>, Vec<Value>, Vec<Value>);
type WorkflowJobBatch = (u64, u64, Option<u64>, Vec<Value>);

fn validation_concurrent(cwd: &Path, pr: &PrSnapshot, run_fn: &(impl Fn(&Path, &[&str]) -> Result<String> + Sync)) -> Result<(Vec<PrCheck>, Vec<PrCheck>)> {
    let (repo, _) = pr_url_parts(&pr.url).context("GitHub omitted the pull request repository")?;
    let workflow_path = format!("repos/{repo}/actions/runs?head_sha={}&per_page=100", pr.head_sha);
    let suite_path = format!("repos/{repo}/commits/{}/check-suites?per_page=100", pr.head_sha);
    let child_path = format!("repos/{repo}/commits/{}/check-runs?filter=latest&per_page=100", pr.head_sha);
    let status_path = format!("repos/{repo}/commits/{}/status?per_page=100", pr.head_sha);

    let ticket = crate::github_process::ticket();
    let read_wave = || -> Result<ValidationWave> {
        let wf_path = workflow_path.as_str();
        let su_path = suite_path.as_str();
        let ch_path = child_path.as_str();
        let st_path = status_path.as_str();
        let (wf, su, ch, st) = std::thread::scope(|scope| {
            let t1 = ticket.clone();
            let t2 = ticket.clone();
            let t3 = ticket.clone();
            let t4 = ticket.clone();
            let h1 = scope.spawn(move || crate::github_process::with_ticket(t1, || read_paginated_validation(cwd, wf_path, "workflow_runs", run_fn)));
            let h2 = scope.spawn(move || crate::github_process::with_ticket(t2, || read_paginated_validation(cwd, su_path, "check_suites", run_fn)));
            let h3 = scope.spawn(move || crate::github_process::with_ticket(t3, || read_paginated_validation(cwd, ch_path, "check_runs", run_fn)));
            let h4 = scope.spawn(move || crate::github_process::with_ticket(t4, || read_paginated_validation(cwd, st_path, "statuses", run_fn)));
            (
                h1.join().unwrap_or_else(|_| Err(anyhow::anyhow!("workflow validation thread panicked"))),
                h2.join().unwrap_or_else(|_| Err(anyhow::anyhow!("suite validation thread panicked"))),
                h3.join().unwrap_or_else(|_| Err(anyhow::anyhow!("check-runs validation thread panicked"))),
                h4.join().unwrap_or_else(|_| Err(anyhow::anyhow!("status validation thread panicked"))),
            )
        });
        Ok((wf?, su?, ch?, st?))
    };

    let (workflows, suite_records, children, statuses) = read_wave()?;
    for workflow in &workflows {
        workflow["run_attempt"].as_u64().filter(|attempt| *attempt > 0).context("GitHub omitted the workflow attempt")?;
    }
    let mut attempt_consistent = true;
    let mut unexplained_workflows = BTreeSet::new();
    let mut explained_suites = BTreeSet::new();
    let failed_workflows: Vec<&Value> = workflows.iter()
        .filter(|w| w["status"].as_str() == Some("completed") && validation_state(w).is_ok_and(failed_validation))
        .collect();
    let job_results: Vec<Result<WorkflowJobBatch>> = if failed_workflows.len() <= 1 {
        failed_workflows.iter().map(|workflow| {
            let id = workflow["id"].as_u64().context("GitHub omitted workflow identity")?;
            let attempt = workflow["run_attempt"].as_u64().context("GitHub omitted the workflow attempt")?;
            let jobs = read_paginated_validation(cwd, &format!("repos/{repo}/actions/runs/{id}/attempts/{attempt}/jobs?per_page=100"), "jobs", run_fn)?;
            Ok((id, attempt, workflow["check_suite_id"].as_u64(), jobs))
        }).collect()
    } else {
        std::thread::scope(|scope| {
            let handles: Vec<_> = failed_workflows.iter().map(|workflow| {
                let repo = repo.as_str();
                let t = ticket.clone();
                scope.spawn(move || {
                    crate::github_process::with_ticket(t, || {
                        let id = workflow["id"].as_u64().context("GitHub omitted workflow identity")?;
                        let attempt = workflow["run_attempt"].as_u64().context("GitHub omitted the workflow attempt")?;
                        let jobs = read_paginated_validation(cwd, &format!("repos/{repo}/actions/runs/{id}/attempts/{attempt}/jobs?per_page=100"), "jobs", run_fn)?;
                        Ok((id, attempt, workflow["check_suite_id"].as_u64(), jobs))
                    })
                })
            }).collect();
            handles.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(anyhow::anyhow!("workflow jobs thread panicked")))).collect()
        })
    };
    for result in job_results {
        let (id, attempt, check_suite_id, jobs) = result?;
        if !jobs.iter().any(|job| validation_state(job).is_ok_and(failed_validation)) {
            unexplained_workflows.insert(id);
        } else if let Some(suite) = check_suite_id {
            explained_suites.insert(suite);
        }
        for job in jobs {
            let check_id = job["check_run_url"].as_str().and_then(|url| url.rsplit('/').next()).and_then(|id| id.parse::<u64>().ok());
            let matching_child = children.iter().find(|child| check_id.is_some() && child["id"].as_u64() == check_id);
            if job["run_id"].as_u64() != Some(id) || job["head_sha"].as_str() != Some(&pr.head_sha)
                || job.get("run_attempt").is_some_and(|value| value.as_u64() != Some(attempt))
                || !matching_child.is_some_and(|child| child["check_suite"]["id"].as_u64() == check_suite_id
                    && child["name"] == job["name"] && child["status"] == job["status"] && child["conclusion"] == job["conclusion"]) {
                attempt_consistent = false;
            }
        }
    }

    let (workflows_after, suites_after, children_after, statuses_after) = read_wave()?;
    if !attempt_consistent || workflows != workflows_after || suite_records != suites_after || children != children_after || statuses != statuses_after {
        return Ok((vec![PrCheck { name: "validation changed during collection; waiting for a consistent attempt".into(), state: "pending".into(), url: None, actions: None, ..Default::default() }], Vec::new()));
    }
    assemble_validation_checks(pr, workflows, suite_records, children, statuses, &unexplained_workflows, &explained_suites)
}

fn assemble_validation_checks(
    pr: &PrSnapshot,
    workflows: Vec<Value>,
    suite_records: Vec<Value>,
    children: Vec<Value>,
    statuses: Vec<Value>,
    unexplained_workflows: &BTreeSet<u64>,
    explained_suites: &BTreeSet<u64>,
) -> Result<(Vec<PrCheck>, Vec<PrCheck>)> {
    let mut checks = Vec::new();
    for child in &children {
        if child["head_sha"].as_str() != Some(&pr.head_sha) { bail!("GitHub returned a check for a different commit"); }
        let url = child["details_url"].as_str().or_else(|| child["html_url"].as_str()).filter(|url| !url.is_empty()).map(String::from);
        checks.push(PrCheck {
            name: child["name"].as_str().context("GitHub omitted a check name")?.into(),
            state: validation_state(child)?.into(),
            actions: url.as_deref().and_then(|url| self::checks::map_check(&pr.url, url)),
            url,
            started_at: github_time(&child["started_at"]),
            completed_at: github_time(&child["completed_at"]),
            summary: check_summary(&child["output"]["title"]),
            silent: None,
            announced_at: None,
        });
    }
    for status in statuses {
        let state = status["state"].as_str().context("GitHub omitted a status state")?;
        checks.push(PrCheck {
            name: status["context"].as_str().context("GitHub omitted a status context")?.into(),
            state: state.into(),
            url: status["target_url"].as_str().filter(|url| !url.is_empty()).map(String::from),
            actions: None,
            started_at: None,
            completed_at: None,
            summary: check_summary(&status["description"]),
            silent: None,
            announced_at: None,
        });
    }
    let mut validation = Vec::new();
    let mut suites = BTreeSet::new();
    let mut workflow_suites = Vec::new();
    for (records, key) in [(workflows, "workflow_runs"), (suite_records, "check_suites")] {
        for item in records {
            if item["head_sha"].as_str() != Some(&pr.head_sha) { bail!("GitHub returned validation for a different commit"); }
            let id = item["id"].as_u64().context("GitHub omitted validation identity")?;
            let mut state = validation_state(&item)?;
            let mut silent = None;
            let suite = if key == "check_suites" { Some(id) } else { item["check_suite_id"].as_u64() };
            if key == "check_suites" {
                suites.insert(id);
                let expected = item["latest_check_runs_count"].as_u64().context("GitHub omitted the suite's check count")?;
                let observed = children.iter().filter(|child| child["check_suite"]["id"].as_u64() == Some(id)).count() as u64;
                silent = silent_suite(&item).filter(|_| observed == 0).map(String::from);
                if observed != expected { state = "pending"; }
            } else {
                workflow_suites.push(suite.context("GitHub omitted the workflow's check suite")?);
            }
            let explained = if key == "workflow_runs" { !unexplained_workflows.contains(&id) } else { explained_suites.contains(&id) };
            if failed_validation(state) && explained && suite.is_some_and(|suite| children.iter().any(|child| child["check_suite"]["id"].as_u64() == Some(suite) && validation_state(child).is_ok_and(failed_validation))) {
                state = "success";
            }
            let name = item["name"].as_str().or_else(|| item["app"]["slug"].as_str()).unwrap_or(key);
            validation.push(PrCheck { name: format!("{name} ({key} #{id})"), state: state.into(), url: None, actions: None, announced_at: silent.as_ref().and_then(|_| item["created_at"].as_str().map(String::from)), silent, ..Default::default() });
        }
    }
    for suite in workflow_suites.into_iter().chain(children.iter().map(|child| child["check_suite"]["id"].as_u64().unwrap_or(0))) {
        if !suites.contains(&suite) {
            validation.push(PrCheck { name: format!("check suite #{suite}"), state: "pending".into(), url: None, actions: None, ..Default::default() });
        }
    }
    Ok((validation, checks))
}

/// The fields of a snapshot without the checks: what a token that may not
/// read them can still be told.
fn without_checks(fields: &str) -> String {
    fields.split(',').filter(|field| *field != "statusCheckRollup").collect::<Vec<_>>().join(",")
}

/// GitHub's refusal of something this token's permissions do not cover. An
/// installation token (a cloud workspace's) is refused a commit's checks
/// unless its App was granted them.
pub(crate) fn not_permitted(message: &str) -> bool {
    message.contains("Resource not accessible by integration")
}

#[cfg_attr(not(test), allow(dead_code))]
fn pr_snapshot_with(
    cwd: &Path,
    number: u64,
    mut run: impl FnMut(&Path, &[&str]) -> Result<String>,
    run_output: impl FnOnce(&Path, &[&str]) -> Result<GhOutput>,
) -> Result<PrSnapshot> {
    let n = number.to_string();
    let (out, checks_unread) = match run(cwd, &["pr", "view", &n, "--json", SNAPSHOT_FIELDS]) {
        Ok(out) => (out, false),
        // Everything but the checks, which are then said to be unread.
        Err(error) if not_permitted(&format!("{error:#}")) => (run(cwd, &["pr", "view", &n, "--json", &without_checks(SNAPSHOT_FIELDS)]).map_err(|_| error)?, true),
        Err(error) => return Err(error),
    };
    let mut snapshot = parse_snapshot(&serde_json::from_str(&out)?);
    snapshot.checks_unread = checks_unread;
    if snapshot.head_sha.is_empty() {
        bail!("GitHub did not say which commit pull request #{number} is at.");
    }
    // Only an open pull request has checks left to wait for.
    if snapshot.state == "OPEN" && !snapshot.checks_unread {
        let required = run_output(cwd, &["pr", "checks", &n, "--required", "--json", "name"])?;
        if not_permitted(&required.stderr) {
            snapshot.checks_unread = true;
            snapshot.checks.clear();
        } else {
            snapshot.required_checks = Some(parse_required_checks(&required)?);
        }
    }
    if snapshot.state == "OPEN" && !snapshot.checks_unread {
        let evidence = validation_with(cwd, &snapshot, &mut run);
        match evidence {
            Ok((validation, checks)) => {
                snapshot.validation = Some(validation);
                snapshot.checks = checks;
            }
            Err(error) if not_permitted(&format!("{error:#}")) => snapshot.checks_unread = true,
            Err(error) => return Err(error),
        }
        // Every request above names the original SHA. Re-read the PR after
        // collecting evidence so a changed head cannot inherit that evidence.
        let current: Value = serde_json::from_str(&run(cwd, &["pr", "view", &n, "--json", "headRefOid"])?)?;
        let head = current["headRefOid"].as_str().context("GitHub omitted the current head")?;
        if head != snapshot.head_sha {
            snapshot.head_sha = head.into();
            snapshot.validation = None;
        }
    }
    Ok(snapshot)
}

/// Read all workflow runs and suites for this exact commit, including queued
/// runs whose jobs have not appeared and suites from non-Actions providers.
/// Pagination and total counts are checked: truncated evidence cannot pass.
#[cfg_attr(not(test), allow(dead_code))]
fn validation_with(cwd: &Path, pr: &PrSnapshot, run: &mut impl FnMut(&Path, &[&str]) -> Result<String>) -> Result<(Vec<PrCheck>, Vec<PrCheck>)> {
    let (repo, _) = pr_url_parts(&pr.url).context("GitHub omitted the pull request repository")?;
    let mut read = |path: &str, key: &str| -> Result<Vec<Value>> {
        let pages: Vec<Value> = serde_json::from_str(&run(cwd, &["api", path, "--paginate", "--slurp"])?)?;
        let total = pages.first().and_then(|page| page["total_count"].as_u64()).context("GitHub omitted validation count")?;
        let mut records = Vec::new();
        let mut ids = BTreeSet::new();
        for page in &pages {
            if page["total_count"].as_u64() != Some(total) {
                bail!("GitHub validation changed during pagination; retry the snapshot");
            }
            for record in page[key].as_array().context("GitHub omitted validation records")? {
                let id = record["id"].as_u64().context("GitHub omitted validation identity")?;
                if !ids.insert(id) { bail!("GitHub repeated validation records during pagination; retry the snapshot"); }
                records.push(record.clone());
            }
        }
        if records.len() as u64 != total {
            bail!("GitHub returned incomplete validation evidence ({}/{total})", records.len());
        }
        records.sort_by_key(|record| record["id"].as_u64());
        Ok(records)
    };
    let workflow_path = format!("repos/{repo}/actions/runs?head_sha={}&per_page=100", pr.head_sha);
    let suite_path = format!("repos/{repo}/commits/{}/check-suites?per_page=100", pr.head_sha);
    let child_path = format!("repos/{repo}/commits/{}/check-runs?filter=latest&per_page=100", pr.head_sha);
    let status_path = format!("repos/{repo}/commits/{}/status?per_page=100", pr.head_sha);
    // Bracket the child reads with producer reads. A rerun can finish between
    // requests with the same SHA, suite ID, count and aggregate conclusion.
    // Actions' attempt identity must therefore be present and unchanged too.
    let workflows = read(&workflow_path, "workflow_runs")?;
    for workflow in &workflows {
        workflow["run_attempt"].as_u64().filter(|attempt| *attempt > 0).context("GitHub omitted the workflow attempt")?;
    }
    let suite_records = read(&suite_path, "check_suites")?;
    let children = read(&child_path, "check_runs")?;
    let statuses = read(&status_path, "statuses")?;
    let mut attempt_consistent = true;
    let mut unexplained_workflows = BTreeSet::new();
    let mut explained_suites = BTreeSet::new();
    // Repeated latest-check reads can consistently lag behind a finished
    // rerun. Only jobs from the explicit Actions attempt may explain its
    // failed aggregate, and every such job must agree with its check run.
    for workflow in &workflows {
        if workflow["status"].as_str() != Some("completed") || !failed_validation(validation_state(workflow)?) { continue; }
        let id = workflow["id"].as_u64().context("GitHub omitted workflow identity")?;
        let attempt = workflow["run_attempt"].as_u64().context("GitHub omitted the workflow attempt")?;
        let jobs = read(&format!("repos/{repo}/actions/runs/{id}/attempts/{attempt}/jobs?per_page=100"), "jobs")?;
        if !jobs.iter().any(|job| validation_state(job).is_ok_and(failed_validation)) {
            unexplained_workflows.insert(id);
        } else if let Some(suite) = workflow["check_suite_id"].as_u64() {
            explained_suites.insert(suite);
        }
        for job in jobs {
            let check_id = job["check_run_url"].as_str().and_then(|url| url.rsplit('/').next()).and_then(|id| id.parse::<u64>().ok());
            let matching_child = children.iter().find(|child| check_id.is_some() && child["id"].as_u64() == check_id);
            if job["run_id"].as_u64() != Some(id) || job["head_sha"].as_str() != Some(&pr.head_sha)
                || job.get("run_attempt").is_some_and(|value| value.as_u64() != Some(attempt))
                || !matching_child.is_some_and(|child| child["check_suite"]["id"] == workflow["check_suite_id"]
                    && child["name"] == job["name"] && child["status"] == job["status"] && child["conclusion"] == job["conclusion"]) {
                attempt_consistent = false;
            }
        }
    }
    let workflows_after = read(&workflow_path, "workflow_runs")?;
    let suites_after = read(&suite_path, "check_suites")?;
    // Suites from other providers have no attempt number. Re-read the child
    // identities and results as well, so in-place changes cannot be used to
    // explain away a producer failure with an older optional job failure.
    let children_after = read(&child_path, "check_runs")?;
    let statuses_after = read(&status_path, "statuses")?;
    if !attempt_consistent || workflows != workflows_after || suite_records != suites_after || children != children_after || statuses != statuses_after {
        // A normal race is pending, not a successful validation or a terminal
        // error. The pipeline's next poll collects a fresh complete snapshot.
        return Ok((vec![PrCheck { name: "validation changed during collection; waiting for a consistent attempt".into(), state: "pending".into(), url: None, actions: None, ..Default::default() }], Vec::new()));
    }
    let mut checks = Vec::new();
    for child in &children {
        if child["head_sha"].as_str() != Some(&pr.head_sha) { bail!("GitHub returned a check for a different commit"); }
        // What the gate decides on is the name and state; the rest is what the
        // pipeline panel shows of them, from the same records (#881).
        let url = child["details_url"].as_str().or_else(|| child["html_url"].as_str()).filter(|url| !url.is_empty()).map(String::from);
        checks.push(PrCheck {
            name: child["name"].as_str().context("GitHub omitted a check name")?.into(),
            state: validation_state(child)?.into(),
            actions: url.as_deref().and_then(|url| self::checks::map_check(&pr.url, url)),
            url,
            started_at: github_time(&child["started_at"]),
            completed_at: github_time(&child["completed_at"]),
            summary: check_summary(&child["output"]["title"]),
            silent: None,
            announced_at: None,
        });
    }
    for status in statuses {
        let state = status["state"].as_str().context("GitHub omitted a status state")?;
        checks.push(PrCheck {
            name: status["context"].as_str().context("GitHub omitted a status context")?.into(),
            state: state.into(),
            url: status["target_url"].as_str().filter(|url| !url.is_empty()).map(String::from),
            actions: None,
            // The combined status holds only each context's latest status,
            // posted when it took that state: neither its start nor its end.
            started_at: None,
            completed_at: None,
            summary: check_summary(&status["description"]),
            silent: None,
            announced_at: None,
        });
    }
    let mut validation = Vec::new();
    let mut suites = BTreeSet::new();
    let mut workflow_suites = Vec::new();
    for (records, key) in [(workflows, "workflow_runs"), (suite_records, "check_suites")] {
        for item in records {
            if item["head_sha"].as_str() != Some(&pr.head_sha) { bail!("GitHub returned validation for a different commit"); }
            let id = item["id"].as_u64().context("GitHub omitted validation identity")?;
            let mut state = validation_state(&item)?;
            let mut silent = None;
            let suite = if key == "check_suites" { Some(id) } else { item["check_suite_id"].as_u64() };
            if key == "check_suites" {
                suites.insert(id);
                let expected = item["latest_check_runs_count"].as_u64().context("GitHub omitted the suite's check count")?;
                let observed = children.iter().filter(|child| child["check_suite"]["id"].as_u64() == Some(id)).count() as u64;
                silent = silent_suite(&item).filter(|_| observed == 0).map(String::from);
                if observed != expected { state = "pending"; }
            } else {
                workflow_suites.push(suite.context("GitHub omitted the workflow's check suite")?);
            }
            // Only verified jobs from the consistent Actions attempt may
            // explain an aggregate failure as an optional child failure.
            // Other providers have no verifiable attempt membership here;
            // their failed aggregates remain blocking, even if a child is ignored.
            let explained = if key == "workflow_runs" { !unexplained_workflows.contains(&id) } else { explained_suites.contains(&id) };
            if failed_validation(state) && explained && suite.is_some_and(|suite| children.iter().any(|child| child["check_suite"]["id"].as_u64() == Some(suite) && validation_state(child).is_ok_and(failed_validation))) {
                state = "success";
            }
            let name = item["name"].as_str().or_else(|| item["app"]["slug"].as_str()).unwrap_or(key);
            validation.push(PrCheck { name: format!("{name} ({key} #{id})"), state: state.into(), url: None, actions: None, announced_at: silent.as_ref().and_then(|_| item["created_at"].as_str().map(String::from)), silent, ..Default::default() });
        }
    }
    // Missing suites are incomplete evidence even when another producer has
    // already published successful checks.
    for suite in workflow_suites.into_iter().chain(children.iter().map(|child| child["check_suite"]["id"].as_u64().unwrap_or(0))) {
        if !suites.contains(&suite) {
            validation.push(PrCheck { name: format!("check suite #{suite}"), state: "pending".into(), url: None, actions: None, ..Default::default() });
        }
    }
    Ok((validation, checks))
}

/// The App of this check suite, if it is one [`PrCheck::silent`] speaks of.
/// Actions' own is not, since its runs are about to come, nor is one GitHub
/// does not name the App of.
fn silent_suite(suite: &Value) -> Option<&str> {
    let app = suite["app"]["slug"].as_str().filter(|slug| *slug != "github-actions")?;
    (suite["latest_check_runs_count"].as_u64() == Some(0)).then_some(app)
}

fn validation_state(item: &Value) -> Result<&str> {
    let status = item["status"].as_str().context("GitHub omitted validation status")?;
    // A rerun can retain its previous conclusion while queued.
    Ok(match status {
        "completed" => item["conclusion"].as_str().unwrap_or("pending"),
        "queued" | "in_progress" | "pending" | "requested" | "waiting" => status,
        _ => "pending",
    })
}

fn failed_validation(state: &str) -> bool {
    matches!(state, "failure" | "error" | "cancelled" | "timed_out" | "action_required" | "startup_failure" | "stale")
}

/// The open pull request whose head is `branch` in this checkout's origin or
/// push remote, including its own fork. Does not request checks, so a token
/// that may not read them is answered too.
pub fn open_pr_for_branch(cwd: &Path, branch: &str) -> Result<Option<u64>> {
    let _request = crate::github_process::scope();
    open_pr_for_branch_with(cwd, branch, run)
}

fn open_pr_for_branch_with(cwd: &Path, branch: &str, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<Option<u64>> {
    let out = run(cwd, &["pr", "list", "--head", branch, "--state", "open", "--json", "number,isCrossRepository,headRepository,headRepositoryOwner", "--limit", "100"])?;
    let listed: Value = serde_json::from_str(&out)?;
    let ours = branch_head_repositories(cwd, branch);
    Ok(listed.as_array().into_iter().flatten().filter(|pr| has_own_head(pr, &ours)).filter_map(|pr| pr["number"].as_u64()).max())
}

/// Leave a comment on a pull request; the comment's URL.
pub fn comment_pr(cwd: &Path, number: u64, body: &str) -> Result<String> {
    let _request = crate::github_process::scope();
    let out = run(cwd, &["pr", "comment", &number.to_string(), "--body", body])?;
    Ok(out.trim().lines().last().unwrap_or("").to_string())
}

pub fn edit_pr_body(cwd: &Path, number: u64, body: &str) -> Result<()> {
    let _request = crate::github_process::scope();
    run(cwd, &["pr", "edit", &number.to_string(), "--body", body]).map(|_| ())
}

fn merge_flag(method: &str) -> &'static str {
    match method {
        "squash" => "--squash",
        "rebase" => "--rebase",
        _ => "--merge",
    }
}

/// How a merge pinned to one commit ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PinnedMerge {
    Merged,
    /// GitHub took the request and has not merged yet: a merge queue.
    Accepted,
    /// The pull request's head is not the commit that was asked for.
    HeadMoved { head: String },
    /// GitHub's own words.
    Refused(String),
}

/// Merge a pull request only if its head is still `commit`. Never `--admin`
/// and never `--auto`: branch protection decides, and a merge GitHub would
/// make later is one made of a head nobody pinned.
pub fn merge_pr_at(cwd: &Path, number: u64, method: &str, commit: &str) -> Result<PinnedMerge> {
    let _request = crate::github_process::scope();
    merge_pr_at_with(cwd, number, method, commit, run_output, pr_snapshot)
}

fn merge_pr_at_with(
    cwd: &Path,
    number: u64,
    method: &str,
    commit: &str,
    run_output: impl FnOnce(&Path, &[&str]) -> Result<GhOutput>,
    snapshot: impl FnOnce(&Path, u64) -> Result<PrSnapshot>,
) -> Result<PinnedMerge> {
    let n = number.to_string();
    let merged = run_output(cwd, &["pr", "merge", &n, merge_flag(method), "--match-head-commit", commit])?;
    // `gh pr merge` can fail with the merge already through, and can succeed
    // with the pull request only queued: the pull request itself is asked.
    let now = snapshot(cwd, number);
    match (merged.success, now) {
        (_, Ok(pr)) if pr.state == "MERGED" => Ok(PinnedMerge::Merged),
        // GitHub took it; whether it is merged yet is read on the next look.
        (true, _) => Ok(PinnedMerge::Accepted),
        (false, Ok(pr)) if !pr.head_sha.eq_ignore_ascii_case(commit) => Ok(PinnedMerge::HeadMoved { head: pr.head_sha }),
        (false, _) => Ok(PinnedMerge::Refused(if merged.stderr.is_empty() { "GitHub refused the merge.".into() } else { merged.stderr })),
    }
}

// ---- a pull request named by its repository, with no checkout ---------------
//
// A cloud workspace's pull request is merged from the desktop, with the
// reader's own `gh` (#433). The desktop need not have a checkout of it, so
// these name the repository instead of running in one.

/// The repository (`owner/name`) and number of a pull request on github.com.
pub fn pr_url_parts(url: &str) -> Option<(String, u64)> {
    let rest = url.trim().strip_prefix("https://github.com/")?;
    let mut parts = rest.trim_end_matches('/').split('/');
    let (owner, name, pull, number) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let valid = |part: &str| !part.is_empty() && part.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'));
    if pull != "pull" || parts.next().is_some() || !valid(owner) || !valid(name) {
        return None;
    }
    Some((format!("{owner}/{name}"), number.parse().ok()?))
}

/// `args` with `--repo <repo>` after them.
fn in_repo<'a>(args: &[&'a str], repo: &'a str) -> Vec<&'a str> {
    let mut named = args.to_vec();
    named.extend(["--repo", repo]);
    named
}

/// Where a `gh` call that names its repository runs: anywhere but a checkout
/// of some other repository, whose `origin` it might otherwise read.
fn outside_checkouts() -> PathBuf {
    std::env::temp_dir()
}

/// [`pr_snapshot`] of a pull request in `repo` (`owner/name`).
pub fn pr_snapshot_in(repo: &str, number: u64) -> Result<PrSnapshot> {
    let _request = crate::github_process::scope();
    let cwd = outside_checkouts();
    pr_snapshot_concurrent(&cwd, number, |cwd, args| if args.first() == Some(&"api") { run(cwd, args) } else { run(cwd, &in_repo(args, repo)) }, |cwd, args| run_output(cwd, &in_repo(args, repo)))
}

/// Whether the protection of `branch` in `repo` (`owner/name`) requires any
/// check, reported yet or not. It needs no more than reading the repository.
/// A check required by a ruleset alone does not show here: GitHub calls such a
/// pull request blocked, and refuses its merge.
pub fn base_requires_checks_in(repo: &str, branch: &str) -> Result<bool> {
    let _request = crate::github_process::scope();
    base_requires_checks_with(&outside_checkouts(), repo, branch, run)
}

fn base_requires_checks_with(cwd: &Path, repo: &str, branch: &str, run_fn: impl Fn(&Path, &[&str]) -> Result<String>) -> Result<bool> {
    let named: String = url::form_urlencoded::byte_serialize(branch.as_bytes()).collect();
    let branch: Value = serde_json::from_str(&run_fn(cwd, &["api", &format!("repos/{repo}/branches/{named}")])?)?;
    if !branch["protected"].as_bool().context("GitHub did not say whether the branch is protected")? {
        return Ok(false);
    }
    let required = &branch["protection"]["required_status_checks"];
    let contexts = required["contexts"].as_array().context("GitHub did not say which checks the branch requires")?;
    Ok(!contexts.is_empty() || required["checks"].as_array().is_some_and(|checks| !checks.is_empty()))
}

/// How many commits of a branch, and how many pull requests merged into it,
/// say which Apps run checks there.
const COMMITS_ASKED: usize = 10;

/// On how many pull requests an App must have been silent for that to be its habit.
const SILENT_ON: usize = 3;

/// The Apps that open check suites here and put nothing in, by what they did
/// lately. Any other App is waited for.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuietApps {
    /// They check nothing: not waited for.
    pub never: BTreeSet<String>,
    /// They checked the branch, and none of the last pull requests into it:
    /// one that checks the branch alone, or one that begins on certain changes
    /// only. Waited for a little.
    pub on_branch_only: BTreeSet<String>,
}

/// The [`QuietApps`] of `repo` (`owner/name`) for a pull request into `branch`.
/// GitHub opens a suite on every commit for every App that may write checks,
/// so what one did before is all that tells it from a CI that has not begun.
/// What it did on the pull requests merged last is the better witness: a CI
/// may check pull requests alone, and another the branch alone. The branch
/// stands in where there are too few of them. An error rather than part of the
/// answer.
pub fn quiet_apps_in(repo: &str, branch: &str) -> Result<QuietApps> {
    let _request = crate::github_process::scope();
    quiet_apps_with(&outside_checkouts(), repo, branch, &run)
}

fn quiet_apps_with(cwd: &Path, repo: &str, branch: &str, run_fn: &(impl Fn(&Path, &[&str]) -> Result<String> + Sync)) -> Result<QuietApps> {
    let named: String = url::form_urlencoded::byte_serialize(branch.as_bytes()).collect();
    let newest: Vec<Value> = serde_json::from_str(&run_fn(cwd, &["api", &format!("repos/{repo}/commits?sha={named}&per_page={COMMITS_ASKED}")])?)?;
    let closed: Vec<Value> = serde_json::from_str(&run_fn(cwd, &["api", &format!("repos/{repo}/pulls?state=closed&base={named}&sort=updated&direction=desc&per_page=50")])?)?;
    let sha = |commit: &Value| commit["sha"].as_str().filter(|sha| sha.len() >= 40 && sha.bytes().all(|byte| byte.is_ascii_hexdigit())).map(String::from).context("GitHub omitted a commit's identity");
    let on_branch = newest.iter().map(sha).collect::<Result<BTreeSet<_>>>()?;
    let on_pulls = closed.iter().filter(|pull| pull["merged_at"].is_string()).take(COMMITS_ASKED).map(|pull| sha(&pull["head"])).collect::<Result<BTreeSet<_>>>()?;
    let commits: Vec<&String> = on_branch.union(&on_pulls).collect();
    let ticket = crate::github_process::ticket();
    let read: Vec<Result<Vec<Value>>> = std::thread::scope(|scope| {
        let reading: Vec<_> = commits
            .iter()
            .map(|commit| {
                let ticket = ticket.clone();
                let path = format!("repos/{repo}/commits/{commit}/check-suites?per_page=100");
                scope.spawn(move || crate::github_process::with_ticket(ticket, || read_paginated_validation(cwd, &path, "check_suites", run_fn)))
            })
            .collect();
        reading.into_iter().map(|one| one.join().unwrap_or_else(|_| Err(anyhow::anyhow!("check-suites thread panicked")))).collect()
    });
    // By App: on how many commits it is, however many suites it has on one, and whether it ran on any.
    let (mut branch_did, mut pulls_did) = (BTreeMap::<String, (usize, bool)>::new(), BTreeMap::<String, (usize, bool)>::new());
    for (commit, suites) in commits.into_iter().zip(read) {
        let mut here = BTreeMap::<String, bool>::new();
        for suite in suites? {
            let checks = suite["latest_check_runs_count"].as_u64().context("GitHub omitted the suite's check count")?;
            if let Some(app) = suite["app"]["slug"].as_str() { *here.entry(app.into()).or_default() |= checks > 0; }
        }
        for (app, ran) in here {
            for (did, _) in [(&mut branch_did, on_branch.contains(commit)), (&mut pulls_did, on_pulls.contains(commit))].into_iter().filter(|(_, asked)| *asked) {
                let known = did.entry(app.clone()).or_default();
                *known = (known.0 + 1, known.1 || ran);
            }
        }
    }
    let mut quiet = QuietApps::default();
    for app in branch_did.keys().chain(pulls_did.keys()) {
        let (pulls, ran_on_pulls) = pulls_did.get(app).copied().unwrap_or_default();
        let ran_on_branch = branch_did.get(app).map(|(_, ran)| *ran);
        match ran_on_branch {
            _ if ran_on_pulls => {}
            Some(true) if pulls >= SILENT_ON => { quiet.on_branch_only.insert(app.clone()); }
            Some(false) => { quiet.never.insert(app.clone()); }
            None if pulls >= SILENT_ON => { quiet.never.insert(app.clone()); }
            _ => {}
        }
    }
    Ok(quiet)
}

/// [`merge_pr_at`] of a pull request in `repo` (`owner/name`).
pub fn merge_pr_at_in(repo: &str, number: u64, method: &str, commit: &str) -> Result<PinnedMerge> {
    let _request = crate::github_process::scope();
    let cwd = outside_checkouts();
    merge_pr_at_with(&cwd, number, method, commit, |cwd, args| run_output(cwd, &in_repo(args, repo)), |_, number| pr_snapshot_in(repo, number))
}

pub fn merge_pr(cwd: &Path, number: u64, method: &str) -> Result<()> {
    let _request = crate::github_process::scope();
    merge_pr_target(cwd, &number.to_string(), method)
}

fn merge_pr_target(cwd: &Path, target: &str, method: &str) -> Result<()> {
    let flag = if method == "queue" {
        let out = run(cwd, &["pr", "view", target, "--json", "url"])?;
        let value: Value = serde_json::from_str(&out)?;
        let (host, query) = queue_query(value["url"].as_str().context("GitHub omitted PR URL")?)?;
        let queue = parse_queue_response(&run(cwd, &["api", "graphql", "--hostname", &host, "-f", &query])?)?;
        ensure_queue_enabled(&queue)?;
        "--auto"
    } else {
        match method {
            "merge" | "squash" | "rebase" => merge_flag(method),
            _ => bail!("Unknown merge method"),
        }
    };
    let result = run(cwd, &["pr", "merge", target, flag]);
    if result.is_err() {
        // `gh pr merge` can fail with the merge already through; ask again.
        let out = run(cwd, &["pr", "view", target, "--json", "state"])?;
        let v: Value = serde_json::from_str(&out)?;
        if v["state"].as_str() == Some("MERGED") {
            return Ok(());
        }
    }
    result.map(|_| ())
}

pub(crate) fn ensure_queue_enabled(queue: &Value) -> Result<()> {
    if queue["state"] != "OPEN" || queue["isMergeQueueEnabled"] != true {
        bail!("This open pull request's base must have a merge queue enabled. Refresh and try again.");
    }
    Ok(())
}

pub fn mark_ready(cwd: &Path, number: u64) -> Result<()> {
    let _request = crate::github_process::scope();
    run(cwd, &["pr", "ready", &number.to_string()]).map(|_| ())
}

pub fn available() -> bool {
    crate::binpath::resolve("gh").is_some()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProjectForge {
    Github,
    /// The forge check could not complete. Never a local-merge verdict.
    GithubUnavailable,
    /// A GitLab remote, with Settings → Experimental → GitLab on.
    Gitlab,
    /// A GitLab remote, with Settings → Experimental → GitLab on, whose merge
    /// requests cannot be read: glab is missing or not signed in.
    GitlabUnavailable,
    LocalOnly,
}

/// Recognized forges work without gh. For opaque aliases and custom domains,
/// ask gh using this checkout's host configuration.
pub fn project_forge(cwd: &Path) -> ProjectForge {
    let _request = crate::github_process::scope();
    let origin = crate::git::remote_url(cwd);
    let has_remote = if origin.is_some() { true } else {
        match crate::git::run(cwd, &["remote"]) {
            Ok(remotes) => !remotes.trim().is_empty(),
            Err(_) => return ProjectForge::GithubUnavailable,
        }
    };
    let gitlab = || match crate::store::settings::load().experimental.gitlab {
        false => GitlabLookup::Off,
        true if crate::forge::gitlab::signed_in(cwd) => GitlabLookup::SignedIn,
        true => GitlabLookup::Unavailable,
    };
    // A forge set for the project (`crate::forge::kind_for`) wins over its host's name.
    match crate::forge::kind_set_for(cwd) {
        Some(crate::forge::ForgeKind::Github) if has_remote => return ProjectForge::Github,
        Some(crate::forge::ForgeKind::Gitlab) if has_remote => return match gitlab() {
            GitlabLookup::SignedIn => ProjectForge::Gitlab,
            GitlabLookup::Unavailable => ProjectForge::GitlabUnavailable,
            GitlabLookup::Off => ProjectForge::LocalOnly,
        },
        _ => {}
    }
    detect_forge_with(origin.as_deref(), has_remote, gitlab, || {
        let Ok(mut command) = gh() else { return ForgeLookup::MissingCli; };
        command.current_dir(cwd).args(["repo", "view", "--json", "name"])
            .env_remove("GH_REPO").env("GH_NO_UPDATE_NOTIFIER", "1");
        forge_lookup(output_within(command, BOUNDED).map_err(std::io::Error::other))
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ForgeLookup {
    Github,
    NotGithub,
    MissingCli,
    LoggedOut,
    Unavailable,
}

fn forge_lookup(output: std::io::Result<std::process::Output>) -> ForgeLookup {
    match output {
        Ok(output) if output.status.success() => ForgeLookup::Github,
        // gh reserves exit 4 for authentication required. Do not depend on
        // its login instructions, which differ between CLI versions.
        Ok(output) if output.status.code() == Some(4) => ForgeLookup::LoggedOut,
        Ok(output) if String::from_utf8_lossy(&output.stderr).contains("none of the git remotes configured for this repository point to a known GitHub host") => ForgeLookup::NotGithub,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ForgeLookup::MissingCli,
        _ => ForgeLookup::Unavailable,
    }
}

/// What Settings → Experimental → GitLab and glab say of a GitLab remote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GitlabLookup {
    /// The switch is off.
    Off,
    /// The switch is on and glab is signed in.
    SignedIn,
    /// The switch is on, but glab is missing or not signed in.
    Unavailable,
}

/// As a project with Settings → Experimental → GitLab off sees it.
#[cfg(test)]
fn detect_forge(origin: Option<&str>, has_remote: bool, lookup: impl FnOnce() -> ForgeLookup) -> ProjectForge {
    detect_forge_with(origin, has_remote, || GitlabLookup::Off, lookup)
}

/// `gitlab` reads the switch, and glab only while it is on; it is asked only
/// for a GitLab remote.
fn detect_forge_with(origin: Option<&str>, has_remote: bool, gitlab: impl FnOnce() -> GitlabLookup, lookup: impl FnOnce() -> ForgeLookup) -> ProjectForge {
    use crate::github_identity::{classify_remote_host, RemoteHost};
    if !has_remote {
        return ProjectForge::LocalOnly;
    }
    match origin.map(classify_remote_host) {
        // Availability belongs to the PR UI's install/auth/network guidance.
        Some(RemoteHost::Github) => return ProjectForge::Github,
        Some(RemoteHost::Gitlab) => return match gitlab() {
            GitlabLookup::SignedIn => ProjectForge::Gitlab,
            GitlabLookup::Unavailable => ProjectForge::GitlabUnavailable,
            GitlabLookup::Off => ProjectForge::LocalOnly,
        },
        Some(RemoteHost::Other) => return ProjectForge::LocalOnly,
        Some(RemoteHost::Unknown) | None => {}
    }
    match lookup() {
        ForgeLookup::Github => ProjectForge::Github,
        // With no usable gh configuration, offer local workflows for unknown
        // hosts. A later sign-in can identify a custom-domain GitHub instance.
        ForgeLookup::NotGithub | ForgeLookup::MissingCli | ForgeLookup::LoggedOut => ProjectForge::LocalOnly,
        // Network or access failures with a configured CLI do not change forge.
        ForgeLookup::Unavailable => ProjectForge::GithubUnavailable,
    }
}


pub fn login_command(hostname: &str) -> Result<String> {
    validate_hostname(hostname)?;
    Ok(format!("gh auth login --web --hostname '{hostname}'"))
}

fn validate_hostname(hostname: &str) -> Result<()> {
    if hostname.is_empty() || hostname.starts_with('-') || hostname.len() > 253
        || !hostname.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':'))
        || url::Url::parse(&format!("https://{hostname}")).is_err() {
        bail!("Invalid GitHub hostname.");
    }
    Ok(())
}

fn default_hostname() -> String {
    std::env::var("GH_HOST").ok().filter(|host| !host.is_empty()).unwrap_or_else(|| "github.com".into())
}

pub(crate) fn hostname_from_remote(remote: &str) -> Option<String> {
    hostname_from_remote_with(remote, &mut |host| ssh_hostname(host, Command::new(crate::binpath::resolve("ssh")?)))
}

fn hostname_from_remote_with(remote: &str, translate_ssh: &mut impl FnMut(&str) -> Option<String>) -> Option<String> {
    let url = if remote.contains("://") { remote.to_string() }
        else { format!("ssh://{}", remote.replacen(':', "/", 1)) };
    let url = url::Url::parse(&url).ok()?;
    let host = url.host_str()?;
    if url.scheme() == "ssh" {
        let host = translate_ssh(host).unwrap_or_else(|| host.to_string());
        // gh's SSH translator applies this after expanding ~/.ssh/config aliases.
        return Some(if host.eq_ignore_ascii_case("ssh.github.com") { "github.com".into() } else { host.to_ascii_lowercase() });
    }
    Some(match url.port() { Some(port) => format!("{host}:{port}"), None => host.to_ascii_lowercase() })
}

/// Like gh, ask OpenSSH to expand Host/HostName (including Include and patterns).
/// -G prints configuration without opening a connection; keep even this local
/// subprocess bounded, and never let a remote hostname become an SSH option.
fn ssh_hostname(host: &str, mut command: Command) -> Option<String> {
    validate_hostname(host).ok()?;
    command.args(["-G", "--", host]);
    let output = output_within(command, std::time::Duration::from_secs(5)).ok()?;
    if !output.status.success() { return None; }
    String::from_utf8_lossy(&output.stdout).lines().find_map(|line| {
        let (key, value) = line.split_once(' ')?;
        (key == "hostname" && !value.trim().is_empty()).then(|| value.trim().to_string())
    })
}

fn github_config_dir() -> Option<PathBuf> {
    for (key, suffix) in [("GH_CONFIG_DIR", ""), ("XDG_CONFIG_HOME", "gh")] {
        if let Some(path) = std::env::var_os(key).filter(|value| !value.is_empty()) { return Some(PathBuf::from(path).join(suffix)); }
    }
    #[cfg(windows)]
    if let Some(path) = std::env::var_os("AppData").filter(|value| !value.is_empty()) { return Some(PathBuf::from(path).join("GitHub CLI")); }
    dirs::home_dir().map(|home| home.join(".config/gh"))
}

/// Read host names only, including accounts whose tokens live in the keychain.
/// Authentication values are ignored, never returned or used for a probe here.
fn configured_github_hosts(config_dir: &Path) -> BTreeSet<String> {
    type Hosts = std::collections::BTreeMap<String, serde::de::IgnoredAny>;
    #[derive(Deserialize, Default)]
    struct Config { #[serde(default)] hosts: Hosts }
    let hosts: Hosts = std::fs::read(config_dir.join("hosts.yml")).ok()
        .and_then(|bytes| serde_yaml::from_slice(&bytes).ok()).unwrap_or_default();
    // gh also accepts the older hosts section in config.yml when hosts.yml is empty.
    let hosts = if hosts.is_empty() {
        std::fs::read(config_dir.join("config.yml")).ok()
            .and_then(|bytes| serde_yaml::from_slice::<Config>(&bytes).ok()).unwrap_or_default().hosts
    } else { hosts };
    hosts.into_keys().map(|host| host.to_ascii_lowercase()).collect()
}

/// Mirror gh's local resolution before any authentication check: translate SSH,
/// filter to known GitHub hosts, then apply the default host and remote ordering.
fn repository_hostname(cwd: &Path) -> Option<String> {
    let hosts = github_config_dir().map(|path| configured_github_hosts(&path)).unwrap_or_default();
    repository_hostname_with(cwd, &hosts, |host| ssh_hostname(host, Command::new(crate::binpath::resolve("ssh")?)))
}

fn repository_hostname_with(cwd: &Path, configured_hosts: &BTreeSet<String>, mut translate_ssh: impl FnMut(&str) -> Option<String>) -> Option<String> {
    let names = crate::git::run(cwd, &["remote"]).ok()?;
    let mut names: Vec<_> = names.lines().collect();
    names.sort_by_key(|name| match name.to_ascii_lowercase().as_str() { "upstream" => 0, "github" => 1, "origin" => 2, _ => 3 });
    let mut remotes: Vec<_> = names.into_iter().filter_map(|name| {
        let url = crate::git::run(cwd, &["remote", "get-url", name]).ok()?;
        let host = hostname_from_remote_with(url.trim(), &mut translate_ssh)?;
        (host == "github.com" || configured_hosts.contains(&host)).then_some((name, host))
    }).collect();
    // gh prefers its sole configured host if this repository has a remote there.
    // connection_hostname handles GH_HOST and GH_REPO before calling this resolver.
    if let Some(host) = configured_hosts.iter().next().filter(|_| configured_hosts.len() == 1) {
        if remotes.iter().any(|(_, remote_host)| remote_host == host) { remotes.retain(|(_, remote_host)| remote_host == host); }
    }
    let resolved = crate::git::run(cwd, &["config", "--get-regexp", r"^remote\..*\.gh-resolved$"]).unwrap_or_default();
    let bases: BTreeSet<_> = resolved.lines().filter_map(|line| {
        let (key, value) = line.split_once(' ')?;
        (value == "base").then(|| key.strip_prefix("remote.")?.strip_suffix(".gh-resolved")).flatten()
    }).collect();
    // An explicit base on an unrelated host is excluded just like any other remote.
    remotes.iter().find(|(name, _)| bases.contains(name)).or_else(|| remotes.first()).map(|(_, host)| host.clone())
}

fn connection_hostname(cwd: Option<&Path>) -> String {
    if let Some(cwd) = cwd {
        if let Ok(repo) = std::env::var("GH_REPO") {
            if repo.contains("://") { if let Some(host) = hostname_from_remote(&repo) { return host; } }
            else if repo.split('/').count() == 3 { return repo.split('/').next().unwrap().to_string(); }
            else if repo.split('/').count() == 2 { return default_hostname(); }
        }
        if let Ok(host) = std::env::var("GH_HOST") { if !host.is_empty() { return host; } }
        if let Some(host) = repository_hostname(cwd) { return host; }
    }
    default_hostname()
}

pub fn validate_login_pane(id: &str) -> Result<()> {
    let suffix = id.strip_prefix("github-login-").context("invalid GitHub login pane")?;
    uuid::Uuid::parse_str(suffix).context("invalid GitHub login pane")?;
    Ok(())
}

/// Installation and authentication are separate: finding `gh` on PATH says
/// nothing about whether it can read pull requests for this person.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub state: &'static str,
    pub details: Option<String>,
    pub hostname: String,
    /// Who the forge's command line is signed in as, when it says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

pub fn connection_status(cwd: Option<&Path>) -> ConnectionStatus {
    let _request = crate::github_process::scope();
    connection_status_with(&connection_hostname(cwd), gh)
}

fn connection_status_with(hostname: &str, command: impl Fn() -> Result<Command>) -> ConnectionStatus {
    let status = |state, details: Option<String>| ConnectionStatus { state, details: details.map(|d| crate::github_pat::redact(&d)), hostname: hostname.into(), account: None };
    if let Err(error) = validate_hostname(hostname) { return status("unavailable", Some(error.to_string())); }
    let Ok(mut check) = command() else { return status("missing", None); };
    // Scope gh's account selection before any probe. In particular, an
    // Enterprise environment token must not be sent to an unknown remote host.
    check.args(["auth", "status", "--active", "--hostname", hostname]);
    let timeout = std::time::Duration::from_secs(15);
    match output_within(check, timeout) {
        Ok(output) if output.status.success() => return status("connected", None),
        Ok(output) => {
            let details = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            if details.contains("not logged into") {
                return status("signed_out", Some(details.trim().to_string()));
            }
            // auth status calls both rejected credentials and transport
            // failures an invalid token. Only probe an account it selected.
            if !details.contains("Active account: true") {
                return status("unavailable", Some(details.trim().to_string()));
            }
        }
        Err(error) => return status("unavailable", Some(error.to_string())),
    }
    let result = (|| -> Result<std::process::Output> {
        let mut probe = command()?;
        probe.args(["api", "--hostname", hostname, "--include", "--silent", "user"]);
        output_within(probe, timeout)
    })();
    match result {
        Ok(output) => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let state = api_connection_state(output.status.success(), &stdout);
            let details = (state != "connected").then(|| format!("{stdout}{}", String::from_utf8_lossy(&output.stderr)).trim().to_string());
            status(state, details)
        }
        Err(error) => status("unavailable", Some(error.to_string())),
    }
}

fn api_connection_state(success: bool, stdout: &str) -> &'static str {
    let code = stdout.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        words.next()?.starts_with("HTTP/").then(|| words.next()?.parse::<u16>().ok()).flatten()
    });
    match code {
        Some(200) if success => "connected",
        Some(401) => "signed_out",
        _ => "unavailable",
    }
}

#[cfg(test)]
mod connection_tests {
    use super::*;

    #[test]
    fn login_panes_cannot_address_an_agent_or_session_shell() {
        validate_login_pane("github-login-2d690d12-4cc3-46f4-a183-05c6aad7a3ce").unwrap();
        for id in ["tab:agent", "session:shell", "github-login-", "github-login-session:shell"] {
            assert!(validate_login_pane(id).is_err());
        }
        assert_eq!(login_command("github.example.test").unwrap(), "gh auth login --web --hostname 'github.example.test'");
        for host in ["", "--web", "github.com;touch /tmp/bad", "$(whoami)", "github.com\nwhoami", "https://github.com"] {
            assert!(login_command(host).is_err());
        }
    }

    #[test]
    fn signed_out_cli_is_a_connection_state_with_optional_details() {
        let Some(path) = crate::binpath::resolve("gh") else { return; };
        let config = tempfile::tempdir().unwrap();
        let status = connection_status_with("github.com", || {
            let mut command = Command::new(&path);
            command.env("GH_CONFIG_DIR", config.path()).env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN")
                .env_remove("GH_ENTERPRISE_TOKEN").env_remove("GITHUB_ENTERPRISE_TOKEN").env_remove("GH_HOST");
            Ok(command)
        });
        assert_eq!(status.state, "signed_out");
        assert!(status.details.unwrap().contains("not logged into"));
    }

    fn isolated_gh(config: &Path) -> Option<Command> {
        let mut command = Command::new(crate::binpath::resolve("gh")?);
        command.env("GH_CONFIG_DIR", config).env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1")
            .env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN").env_remove("GH_ENTERPRISE_TOKEN")
            .env_remove("GITHUB_ENTERPRISE_TOKEN").env_remove("GH_HOST").env_remove("GH_REPO");
        Some(command)
    }

    struct RejectingProxy {
        url: String,
        stopped: std::sync::Arc<std::sync::atomic::AtomicBool>,
        server: Option<std::thread::JoinHandle<()>>,
    }

    impl RejectingProxy {
        fn new() -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let stopped = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop = stopped.clone();
            let server = std::thread::spawn(move || {
                while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    if let Ok((connection, _)) = listener.accept() { drop(connection); }
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
            });
            Self { url, stopped, server: Some(server) }
        }

        fn command(&self, config: &Path) -> Command {
            let mut command = isolated_gh(config).unwrap();
            command.env("GH_TOKEN", "pro166-test-token-not-a-credential").env("HTTPS_PROXY", &self.url)
                .env("HTTP_PROXY", &self.url).env("ALL_PROXY", &self.url).env("NO_PROXY", "").env("no_proxy", "");
            command
        }
    }

    impl Drop for RejectingProxy {
        fn drop(&mut self) {
            self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
            self.server.take().unwrap().join().unwrap();
        }
    }

    #[test]
    fn refused_proxy_is_unavailable_not_signed_out() {
        if !available() { return; }
        let config = tempfile::tempdir().unwrap();
        let proxy = RejectingProxy::new();
        // An unrelated expired Enterprise account cannot determine this result.
        std::fs::write(config.path().join("hosts.yml"), "github.expired.test:\n  user: other\n  oauth_token: expired-test-token\n").unwrap();
        let status = connection_status_with("github.com", || Ok(proxy.command(config.path())));
        assert_eq!(status.state, "unavailable");
        let details = status.details.unwrap();
        assert!(details.contains("https://api.github.com/user"), "{details}");
        assert!(!details.contains("pro166-test-token-not-a-credential"));
    }

    #[test]
    fn credentials_for_another_host_do_not_count_as_connected() {
        if !available() { return; }
        let config = tempfile::tempdir().unwrap();
        std::fs::write(config.path().join("hosts.yml"), "github.other.test:\n  user: other\n  oauth_token: not-a-real-token\n").unwrap();
        let status = connection_status_with("github.missing.test", || {
            let mut command = isolated_gh(config.path()).unwrap();
            command.env("GH_ENTERPRISE_TOKEN", "test-not-a-credential").env("GH_HOST", "github.other.test");
            Ok(command)
        });
        assert_eq!(status.hostname, "github.missing.test");
        assert_eq!(status.state, "signed_out");
        assert!(status.details.unwrap().contains("github.missing.test"));
    }

    #[test]
    fn only_an_http_authentication_rejection_requests_login() {
        assert_eq!(api_connection_state(true, "HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n"), "connected");
        assert_eq!(api_connection_state(false, "HTTP/2.0 401 Unauthorized\r\n"), "signed_out");
        assert_eq!(api_connection_state(false, "HTTP/2.0 403 Forbidden\r\n"), "unavailable");
        assert_eq!(api_connection_state(false, "HTTP/2.0 502 Bad Gateway\r\n"), "unavailable");
        assert_eq!(api_connection_state(false, ""), "unavailable");
        assert_eq!(api_connection_state(false, "The token is invalid."), "unavailable");
    }

    #[test]
    fn repository_hostname_uses_remote_and_explicit_gh_base() {
        let dir = tempfile::tempdir().unwrap();
        let hosts = BTreeSet::from(["github.com".into(), "github.enterprise.test".into()]);
        let hostname = || repository_hostname_with(dir.path(), &hosts, |host| Some(host.into()));
        crate::git::run(dir.path(), &["init"]).unwrap();
        crate::git::run(dir.path(), &["remote", "add", "origin", "git@github.com:owner/repo.git"]).unwrap();
        assert_eq!(hostname().as_deref(), Some("github.com"));
        crate::git::run(dir.path(), &["remote", "add", "upstream", "https://github.enterprise.test/owner/repo.git"]).unwrap();
        assert_eq!(hostname().as_deref(), Some("github.enterprise.test"));
        crate::git::run(dir.path(), &["config", "remote.origin.gh-resolved", "base"]).unwrap();
        assert_eq!(hostname().as_deref(), Some("github.com"));
        assert_eq!(hostname_from_remote("ssh://git@github.enterprise.test:2222/owner/repo.git").as_deref(), Some("github.enterprise.test"));
        assert_eq!(hostname_from_remote("file:///tmp/repo.git"), None);
    }

    #[test]
    fn unrelated_remotes_are_filtered_before_preferences_and_explicit_base() {
        let dir = tempfile::tempdir().unwrap();
        crate::git::run(dir.path(), &["init"]).unwrap();
        crate::git::run(dir.path(), &["remote", "add", "origin", "https://github.com/owner/repo.git"]).unwrap();
        crate::git::run(dir.path(), &["remote", "add", "upstream", "https://gitlab.com/owner/repo.git"]).unwrap();
        crate::git::run(dir.path(), &["config", "remote.upstream.gh-resolved", "base"]).unwrap();
        // github.com remains a valid sign-in destination even with no accounts yet.
        assert_eq!(repository_hostname_with(dir.path(), &BTreeSet::new(), |_| None).as_deref(), Some("github.com"));
        // A sole configured host is preferred only if a remote actually uses it.
        let hosts = BTreeSet::from(["github.enterprise.test".into()]);
        assert_eq!(repository_hostname_with(dir.path(), &hosts, |_| None).as_deref(), Some("github.com"));
        crate::git::run(dir.path(), &["remote", "add", "enterprise", "https://github.enterprise.test/owner/repo.git"]).unwrap();
        assert_eq!(repository_hostname_with(dir.path(), &hosts, |_| None).as_deref(), Some("github.enterprise.test"));
        crate::git::run(dir.path(), &["remote", "remove", "origin"]).unwrap();
        assert_eq!(repository_hostname_with(dir.path(), &BTreeSet::new(), |_| None), None);
    }

    #[test]
    fn known_hosts_include_keychain_accounts_and_legacy_config_without_using_tokens() {
        let config = tempfile::tempdir().unwrap();
        std::fs::write(config.path().join("config.yml"), "hosts:\n  legacy.example.test:\n    user: person\n").unwrap();
        assert_eq!(configured_github_hosts(config.path()), BTreeSet::from(["legacy.example.test".into()]));
        std::fs::write(config.path().join("hosts.yml"), "GitHub.COM:\n  user: person\n  users:\n    person: {}\ngithub.enterprise.test:\n  user: other\n  oauth_token: test-not-a-credential\n").unwrap();
        assert_eq!(configured_github_hosts(config.path()), BTreeSet::from(["github.com".into(), "github.enterprise.test".into()]));
    }

    #[test]
    fn ssh_translation_is_only_for_ssh_and_falls_back_if_the_config_cannot_be_read() {
        assert_eq!(hostname_from_remote_with("ssh://git@ssh.github.com:443/owner/repo.git", &mut |_| None).as_deref(), Some("github.com"));
        assert_eq!(hostname_from_remote_with("git@personal:owner/repo.git", &mut |_| Some("ssh.github.com".into())).as_deref(), Some("github.com"));
        assert_eq!(hostname_from_remote_with("git@work:owner/repo.git", &mut |_| Some("github.enterprise.test".into())).as_deref(), Some("github.enterprise.test"));
        assert_eq!(hostname_from_remote_with("https://github.com/owner/repo.git", &mut |_| panic!("HTTPS does not use SSH aliases")).as_deref(), Some("github.com"));
        assert_eq!(hostname_from_remote_with("git@unknown:owner/repo.git", &mut |_| None).as_deref(), Some("unknown"));
        assert_eq!(ssh_hostname("-oProxyCommand=bad", Command::new("must-not-run")), None);
    }

    #[cfg(unix)]
    #[test]
    fn ssh_aliases_and_mixed_remotes_choose_the_same_host_as_installed_gh() {
        use std::os::unix::fs::PermissionsExt;
        let Some(ssh) = crate::binpath::resolve("ssh") else { return; };
        if !available() { return; }
        let dir = tempfile::tempdir().unwrap();
        let config = tempfile::tempdir().unwrap();
        let ssh_config = dir.path().join("ssh-config");
        let included = dir.path().join("included-config");
        std::fs::write(&ssh_config, format!("Include {}\n", included.display())).unwrap();
        std::fs::write(&included, "Host personal\n  HostName ssh.github.com\n  Port 443\nHost work-*\n  HostName github.enterprise.test\n").unwrap();
        // Both paths use the real OpenSSH parser with an isolated config. The
        // wrapper only supplies -F to gh's ssh invocation; no CLI output is faked.
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let quote = |path: &Path| format!("'{}'", path.display().to_string().replace('\'', "'\\''"));
        std::fs::write(bin.join("ssh"), format!("#!/bin/sh\nexec {} -F {} \"$@\"\n", quote(&ssh), quote(&ssh_config))).unwrap();
        std::fs::set_permissions(bin.join("ssh"), std::fs::Permissions::from_mode(0o700)).unwrap();
        crate::git::run(dir.path(), &["init"]).unwrap();
        crate::git::run(dir.path(), &["remote", "add", "origin", "https://github.com/owner/repo.git"]).unwrap();
        crate::git::run(dir.path(), &["remote", "add", "upstream", "https://gitlab.com/owner/repo.git"]).unwrap();
        let proxy = RejectingProxy::new();
        let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()))).unwrap();
        for (remote, expected) in [
            ("https://github.com/owner/repo.git", "github.com"),
            ("ssh://git@ssh.github.com:443/owner/repo.git", "github.com"),
            ("git@personal:owner/repo.git", "github.com"),
            ("ssh://git@personal:443/owner/repo.git", "github.com"),
            ("git@work-account:owner/repo.git", "github.enterprise.test"),
        ] {
            std::fs::write(config.path().join("hosts.yml"), format!("{expected}:\n  user: test\n")).unwrap();
            crate::git::run(dir.path(), &["remote", "set-url", "origin", remote]).unwrap();
            let host = repository_hostname_with(dir.path(), &configured_github_hosts(config.path()), |host| {
                let mut command = Command::new(&ssh);
                command.args(["-F"]).arg(&ssh_config);
                ssh_hostname(host, command)
            }).unwrap();
            assert_eq!(host, expected, "{remote}");
            let mut command = proxy.command(config.path());
            command.env("PATH", &path).current_dir(dir.path()).args(["repo", "view", "--json", "url"]);
            let output = crate::git::capture_within(command, std::time::Duration::from_secs(15)).unwrap();
            let error = String::from_utf8_lossy(&output.stderr);
            let endpoint = if expected == "github.com" { "https://api.github.com/graphql".to_string() } else { format!("https://{expected}/api/graphql") };
            assert!(!output.status.success());
            assert!(error.contains(&endpoint), "gh must choose the same host for {remote}: {error}");
        }
    }

    #[test]
    fn creation_from_a_linked_worktree_uses_the_shared_primary_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("primary checkout");
        let linked = dir.path().join("linked checkout");
        std::fs::create_dir(&main).unwrap();
        crate::git::run(&main, &["init"]).unwrap();
        crate::git::run(&main, &["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Initial"]).unwrap();
        crate::git::run(&main, &["worktree", "add", "-b", "feature", linked.to_str().unwrap()]).unwrap();
        assert!(linked.join(".git").is_file());
        create_repository_with(&linked, "owner/new-repo", true, |cwd, args| {
            assert_eq!(cwd, linked);
            assert_eq!(&args[..4], &["repo", "create", "owner/new-repo", "--private"]);
            assert_eq!(args[4], "--source");
            assert_eq!(canonical_path(Path::new(args[5])), canonical_path(&main));
            assert_eq!(args[6], "--remote=origin");
            assert!(!args.contains(&"--push"));
            if available() {
                let config = tempfile::tempdir().unwrap();
                let proxy = RejectingProxy::new();
                let mut command = proxy.command(config.path());
                command.current_dir(cwd).args(args);
                let output = crate::git::capture_within(command, std::time::Duration::from_secs(15)).unwrap();
                let error = String::from_utf8_lossy(&output.stderr);
                assert!(!output.status.success());
                assert!(!error.contains("not a git repository"), "{error}");
                assert!(error.contains("https://api.github.com/users/owner"), "gh must accept the source and reach its owner lookup: {error}");
            }
            // This is the shared config gh modifies, observed from the actual
            // linked checkout below; no GitHub repository is created in a test.
            crate::git::add_remote(Path::new(args[5]), "https://github.com/owner/new-repo.git")
        }).unwrap();
        assert_eq!(crate::git::remote_url(&linked).as_deref(), Some("https://github.com/owner/new-repo.git"));
    }

    #[test]
    fn invalid_repository_names_never_run_gh() {
        for name in ["", "--public", "a/b/c", "owner/", "../repo", "a;touch bad"] {
            assert!(create_repository(Path::new("/does-not-exist"), name, true).unwrap_err().to_string().contains("repository name"));
        }
    }
}

/// Create only on explicit submission, private by default in the UI. `gh`
/// adds origin; publishing commits remains the separate Push action.
pub fn create_repository(cwd: &Path, name: &str, private: bool) -> Result<()> {
    let _request = crate::github_process::scope();
    create_repository_with(cwd, name, private, |cwd, args| {
        let mut command = gh()?;
        let hostname = default_hostname();
        validate_hostname(&hostname)?;
        command.env("GH_HOST", hostname).current_dir(cwd).args(args);
        let output = output_within(command, GH_TIMEOUT)?;
        if !output.status.success() { bail!("{}", String::from_utf8_lossy(&output.stderr).trim()); }
        Ok(())
    })
}

fn create_repository_with(cwd: &Path, name: &str, private: bool, run: impl FnOnce(&Path, &[&str]) -> Result<()>) -> Result<()> {
    if name.is_empty() || name.starts_with('-') || name.split('/').count() > 2
        || name.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/')) {
        bail!("Enter a repository name, optionally preceded by its owner.");
    }
    if crate::git::has_remote(cwd)? {
        bail!("This repository already has a remote. Refresh before creating a repository.");
    }
    // gh 2.70 rejects a linked checkout's .git file. Git lists the primary
    // checkout (or bare repository) first; its config and remotes are shared
    // with this worktree. -z preserves paths containing spaces or newlines.
    let worktrees = crate::git::run(cwd, &["worktree", "list", "--porcelain", "-z"])?;
    let source = worktrees.split('\0').next().and_then(|line| line.strip_prefix("worktree ")).context("Git did not identify the repository's primary checkout")?;
    run(cwd, &["repo", "create", name, if private { "--private" } else { "--public" }, "--source", source, "--remote=origin"])?;
    Ok(())
}

// ---- for the removal of a workspace once its pull request has merged --------
//
// These run unattended and on a timer (`merged_cleanup.rs`), so each has a
// deadline, and the pull requests of every branch of a project are read in
// one request rather than one `gh pr list` per worktree.

/// How long one of these calls may take.
const BOUNDED: std::time::Duration = std::time::Duration::from_secs(30);

fn run_bounded(cwd: &Path, args: &[&str]) -> Result<String> {
    let mut command = gh()?;
    command.current_dir(cwd).args(args).env("GH_NO_UPDATE_NOTIFIER", "1");
    let out = output_within(command, BOUNDED)?;
    anyhow::ensure!(out.status.success(), "gh {}: {}", args.first().copied().unwrap_or_default(), String::from_utf8_lossy(&out.stderr).trim());
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The GitHub repository a checkout's pull requests are in, as `gh` resolves it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RepoRef {
    host: String,
    owner: String,
    name: String,
}

fn parse_repo_ref(out: &str) -> Result<RepoRef> {
    let value: Value = serde_json::from_str(out)?;
    let field = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(String::from);
    let host = value["url"].as_str().and_then(|url| url.split_once("://")).and_then(|(_, rest)| rest.split('/').next()).filter(|host| !host.is_empty());
    match (host, field(&value["owner"]["login"]), field(&value["name"])) {
        (Some(host), Some(owner), Some(name)) => Ok(RepoRef { host: host.to_string(), owner, name }),
        _ => bail!("gh did not say which repository this is"),
    }
}

/// Asked once per checkout and remote: which repository a directory belongs
/// to does not change while its `origin` does not.
fn repo_ref(cwd: &Path) -> Result<RepoRef> {
    type Known = std::sync::Mutex<std::collections::HashMap<(PathBuf, String), RepoRef>>;
    static KNOWN: std::sync::OnceLock<Known> = std::sync::OnceLock::new();
    let key = (canonical_path(cwd), crate::git::remote_url(cwd).unwrap_or_default());
    let known = KNOWN.get_or_init(Default::default);
    if let Some(found) = known.lock().unwrap().get(&key) {
        return Ok(found.clone());
    }
    let found = parse_repo_ref(&run_bounded(cwd, &["repo", "view", "--json", "owner,name,url"])?)?;
    known.lock().unwrap().insert(key, found.clone());
    Ok(found)
}

/// The pull request a branch is on, with the commit its head was at.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BranchPr {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// OPEN | MERGED | CLOSED
    pub state: String,
    /// The commit its head is at; for a merged one, the commit that was merged.
    pub head: String,
    pub base: String,
    pub draft: bool,
    pub mergeable: String,
    pub merge_state_status: String,
    pub checks: Option<String>,
    pub in_merge_queue: bool,
}

/// How many branches one request asks about.
const BRANCHES_PER_REQUEST: usize = 40;

/// One aliased `pullRequests` connection per branch. The names travel as
/// variables, never inside the query text.
fn branch_prs_query(count: usize) -> String {
    let variables: String = (0..count).map(|i| format!(",$b{i}:String!")).collect();
    let fields = "number title url state isDraft isCrossRepository headRefOid baseRefName";
    // Ask for the open PR separately: many closed attempts must not hide an
    // older, still-open PR. Two connections, still one request per project.
    let fields: String = (0..count).map(|i| format!(
        "b{i}:pullRequests(headRefName:$b{i},first:20,states:[OPEN],orderBy:{{field:CREATED_AT,direction:DESC}}){{nodes{{{fields}}}}} r{i}:pullRequests(headRefName:$b{i},first:20,states:[MERGED,CLOSED],orderBy:{{field:CREATED_AT,direction:DESC}}){{nodes{{{fields}}}}}"
    )).collect();
    format!("query($owner:String!,$name:String!{variables}){{repository(owner:$owner,name:$name){{{fields}}}}}")
}

/// The pull request that speaks for a branch: the open one if there is one,
/// else the newest, as [`prs_for_branch`] orders them. One from a fork is
/// another repository's branch of the same name, and is not this branch's.
fn pick_pr(nodes: &[Value]) -> Option<BranchPr> {
    let own = nodes.iter().filter(|pr| pr["isCrossRepository"].as_bool() != Some(true));
    let pr = own.max_by_key(|pr| (pr["state"].as_str() == Some("OPEN"), pr["number"].as_u64().unwrap_or(0)))?;
    parse_branch_pr(pr)
}

fn parse_branch_pr(pr: &Value) -> Option<BranchPr> {
    Some(BranchPr {
        number: pr["number"].as_u64().filter(|number| *number > 0)?,
        title: pr["title"].as_str().unwrap_or("").into(),
        url: pr["url"].as_str().unwrap_or("").into(),
        state: pr["state"].as_str()?.into(),
        head: pr["headRefOid"].as_str().filter(|head| !head.is_empty())?.into(),
        base: pr["baseRefName"].as_str().unwrap_or("").into(),
        draft: pr["isDraft"].as_bool().unwrap_or(false),
        mergeable: pr["mergeable"].as_str().unwrap_or("UNKNOWN").into(),
        merge_state_status: pr["mergeStateStatus"].as_str().unwrap_or("UNKNOWN").into(),
        checks: match pr["commits"]["nodes"].as_array().and_then(|nodes| nodes.last()).and_then(|node| node["commit"].get("statusCheckRollup")) {
            Some(Value::Null) => None,
            Some(rollup) => Some(rollup["state"].as_str().unwrap_or("UNKNOWN").into()),
            None => Some("UNKNOWN".into()),
        },
        in_merge_queue: pr["mergeQueueEntry"].is_object(),
    })
}

fn parse_branch_prs(out: &str, branches: &[String]) -> Result<std::collections::HashMap<String, BranchPr>> {
    let value: Value = serde_json::from_str(out)?;
    if value["errors"].as_array().is_some_and(|errors| !errors.is_empty()) { bail!("GitHub returned a partial PR response"); }
    let repository = &value["data"]["repository"];
    if !repository.is_object() {
        bail!("GitHub did not return the repository (no access, or it was renamed)");
    }
    let mut found = std::collections::HashMap::new();
    for (i, branch) in branches.iter().enumerate() {
        let nodes = repository[format!("b{i}")]["nodes"].as_array().with_context(|| format!("GitHub did not answer for the branch {branch}"))?;
        let recent = repository[format!("r{i}")]["nodes"].as_array().context("GitHub did not return recent pull requests")?;
        let nodes: Vec<_> = nodes.iter().chain(recent).cloned().collect();
        if let Some(pr) = pick_pr(&nodes) {
            found.insert(branch.clone(), pr);
        } else if nodes.iter().any(|pr| pr["isCrossRepository"].as_bool() != Some(true)) {
            bail!("GitHub returned an incomplete pull request");
        }
    }
    Ok(found)
}

/// The pull request of each of `branches` in the repository `cwd` belongs to.
/// A branch with none is left out. An error means nothing is known, which is
/// never the same as "no pull request".
pub fn branch_prs(cwd: &Path, branches: &[String]) -> Result<std::collections::HashMap<String, BranchPr>> {
    let _request = crate::github_process::scope();
    let mut found = std::collections::HashMap::new();
    if branches.is_empty() {
        return Ok(found);
    }
    #[cfg(test)]
    if let Some(stood_in) = stand_in::answer(cwd, branches) {
        return stood_in;
    }
    let repo = repo_ref(cwd)?;
    for chunk in branches.chunks(BRANCHES_PER_REQUEST) {
        let fields: Vec<String> = [format!("query={}", branch_prs_query(chunk.len())), format!("owner={}", repo.owner), format!("name={}", repo.name)]
            .into_iter()
            .chain(chunk.iter().enumerate().map(|(i, branch)| format!("b{i}={branch}")))
            .collect();
        // `-f` sends each value as a string: a branch named `true` or `7`
        // stays a name.
        let mut args = vec!["api", "graphql", "--hostname", repo.host.as_str()];
        args.extend(fields.iter().flat_map(|field| ["-f", field.as_str()]));
        found.extend(parse_branch_prs(&run_bounded(cwd, &args)?, chunk)?);
    }
    Ok(found)
}

/// What a branch's pull request says about the issues it works on (#441):
/// its state, and the issues it closes as GitHub links them, with its title
/// and body for the trackers GitHub does not link (a Linear `ENG-42`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BranchPrIssues {
    /// OPEN | MERGED | CLOSED
    pub state: String,
    pub title: String,
    pub body: String,
    /// `(owner/name, number)` of each issue it closes.
    pub closes: Vec<(String, u64)>,
}

fn branch_pr_issues_query(count: usize) -> String {
    let variables: String = (0..count).map(|i| format!(",$b{i}:String!")).collect();
    let fields: String = (0..count)
        .map(|i| format!("b{i}:pullRequests(headRefName:$b{i},first:5,orderBy:{{field:CREATED_AT,direction:DESC}}){{nodes{{number state isCrossRepository title body closingIssuesReferences(first:10){{nodes{{number repository{{nameWithOwner}}}}}}}}}}"))
        .collect();
    format!("query($owner:String!,$name:String!{variables}){{repository(owner:$owner,name:$name){{{fields}}}}}")
}

fn parse_branch_pr_issues(out: &str, branches: &[String]) -> Result<std::collections::HashMap<String, BranchPrIssues>> {
    let value: Value = serde_json::from_str(out)?;
    let repository = &value["data"]["repository"];
    if !repository.is_object() {
        bail!("GitHub did not return the repository (no access, or it was renamed)");
    }
    let mut found = std::collections::HashMap::new();
    for (i, branch) in branches.iter().enumerate() {
        let nodes = repository[format!("b{i}")]["nodes"].as_array().with_context(|| format!("GitHub did not answer for the branch {branch}"))?;
        // As `pick_pr`: the open one, else the newest; never a fork's.
        let own = nodes.iter().filter(|pr| pr["isCrossRepository"].as_bool() != Some(true));
        let Some(pr) = own.max_by_key(|pr| (pr["state"].as_str() == Some("OPEN"), pr["number"].as_u64().unwrap_or(0))) else { continue };
        let Some(state) = pr["state"].as_str() else { continue };
        let closes = pr["closingIssuesReferences"]["nodes"]
            .as_array()
            .map(|nodes| nodes.iter().filter_map(|issue| Some((issue["repository"]["nameWithOwner"].as_str()?.to_string(), issue["number"].as_u64()?))).collect())
            .unwrap_or_default();
        found.insert(branch.clone(), BranchPrIssues { state: state.into(), title: pr["title"].as_str().unwrap_or("").into(), body: pr["body"].as_str().unwrap_or("").into(), closes });
    }
    Ok(found)
}

/// [`branch_prs`], with the issues each pull request closes (#441).
pub fn branch_pr_issues(cwd: &Path, branches: &[String]) -> Result<std::collections::HashMap<String, BranchPrIssues>> {
    let _request = crate::github_process::scope();
    let mut found = std::collections::HashMap::new();
    if branches.is_empty() {
        return Ok(found);
    }
    let repo = repo_ref(cwd)?;
    for chunk in branches.chunks(BRANCHES_PER_REQUEST) {
        let fields: Vec<String> = [format!("query={}", branch_pr_issues_query(chunk.len())), format!("owner={}", repo.owner), format!("name={}", repo.name)]
            .into_iter()
            .chain(chunk.iter().enumerate().map(|(i, branch)| format!("b{i}={branch}")))
            .collect();
        let mut args = vec!["api", "graphql", "--hostname", repo.host.as_str()];
        args.extend(fields.iter().flat_map(|field| ["-f", field.as_str()]));
        found.extend(parse_branch_pr_issues(&run_bounded(cwd, &args)?, chunk)?);
    }
    Ok(found)
}

/// Lets a test answer for GitHub about the repository at one path, which a
/// repository made in a temporary directory has no GitHub to ask about.
#[cfg(test)]
pub(crate) mod stand_in {
    use super::*;
    use std::collections::HashMap;

    type Answers = std::sync::Mutex<HashMap<PathBuf, std::result::Result<HashMap<String, BranchPr>, String>>>;

    fn answers() -> &'static Answers {
        static ANSWERS: std::sync::OnceLock<Answers> = std::sync::OnceLock::new();
        ANSWERS.get_or_init(Default::default)
    }

    /// From now on `branch_prs` for the repository at `cwd` answers this.
    pub(crate) fn set(cwd: &Path, prs: std::result::Result<HashMap<String, BranchPr>, String>) {
        answers().lock().unwrap().insert(canonical_path(cwd), prs);
    }

    pub(super) fn answer(cwd: &Path, branches: &[String]) -> Option<Result<HashMap<String, BranchPr>>> {
        let known = answers().lock().unwrap().get(&canonical_path(cwd)).cloned()?;
        Some(known.map(|prs| prs.into_iter().filter(|(branch, _)| branches.contains(branch)).collect()).map_err(|error| anyhow!(error)))
    }
}

/// GitHub's own "Automatically delete head branches" for a repository.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeadBranchSetting {
    /// `owner/name`.
    pub repository: String,
    /// Whether GitHub deletes a pull request's branch itself once it merges.
    /// `None` when GitHub does not tell this reader.
    pub enabled: Option<bool>,
    /// The reader may change it.
    pub admin: bool,
}

fn parse_head_branch_setting(out: &str) -> Result<HeadBranchSetting> {
    let value: Value = serde_json::from_str(out)?;
    Ok(HeadBranchSetting {
        repository: value["full_name"].as_str().context("GitHub did not name the repository")?.to_string(),
        enabled: value["delete_branch_on_merge"].as_bool(),
        admin: value["permissions"]["admin"].as_bool().unwrap_or(false),
    })
}

pub fn head_branch_setting(cwd: &Path) -> Result<HeadBranchSetting> {
    let _request = crate::github_process::scope();
    let repo = repo_ref(cwd)?;
    parse_head_branch_setting(&run_bounded(cwd, &["api", "--hostname", &repo.host, &format!("repos/{}/{}", repo.owner, repo.name)])?)
}

/// Turn "Automatically delete head branches" on. GitHub refuses unless the
/// reader administers the repository.
pub fn enable_head_branch_deletion(cwd: &Path) -> Result<HeadBranchSetting> {
    let _request = crate::github_process::scope();
    let repo = repo_ref(cwd)?;
    let path = format!("repos/{}/{}", repo.owner, repo.name);
    parse_head_branch_setting(&run_bounded(cwd, &["api", "--hostname", &repo.host, "--method", "PATCH", &path, "-F", "delete_branch_on_merge=true"])?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "desktop")]
    #[test]
    fn branch_status_batches_readiness_into_one_query_without_validation_calls() {
        let mut calls = 0;
        let pr = branch_snapshot_with(Path::new("/missing-repo"), "feature", false, |_, args| {
            calls += 1;
            assert_eq!(&args[..8], &["pr", "list", "--head", "feature", "--state", "all", "--limit", "100"]);
            for field in ["mergeStateStatus", "reviewDecision", "statusCheckRollup", "headRefOid"] { assert!(args[9].contains(field)); }
            let mut record: Value = serde_json::from_str(include_str!("fixtures/branch_step_gh.json")).unwrap();
            record["isCrossRepository"] = serde_json::json!(false);
            Ok(serde_json::json!([record]).to_string())
        }).unwrap().unwrap();
        assert_eq!(calls, 1);
        assert!(!pr.head_sha.is_empty());
        assert!(pr.validation.is_none(), "polling must not collect workflow/job/suite evidence");
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn only_explicit_branch_reads_retry_without_inaccessible_checks() {
        for explicit in [false, true] {
            let mut calls = 0;
            let result = branch_snapshot_with(Path::new("/missing-repo"), "feature", explicit, |_, args| {
                calls += 1;
                if calls == 1 {
                    assert!(args[9].contains("statusCheckRollup"));
                    bail!("GraphQL: Resource not accessible by integration");
                }
                assert!(!args[9].contains("statusCheckRollup"));
                assert!(args[9].contains("headRefOid"));
                let mut record: Value = serde_json::from_str(include_str!("fixtures/branch_step_gh.json")).unwrap();
                record.as_object_mut().unwrap().remove("statusCheckRollup");
                record["isCrossRepository"] = serde_json::json!(false);
                Ok(serde_json::json!([record]).to_string())
            });
            if explicit {
                let pr = result.unwrap().unwrap();
                assert!(pr.checks_unread);
                assert!(pr.checks.is_empty());
                assert!(pr.validation.is_none());
                assert_eq!(calls, 2);
            } else {
                assert!(result.is_err());
                assert_eq!(calls, 1, "background permission failures must back off after one query");
            }
        }
    }

    #[test]
    fn publishing_account_is_read_from_the_destination_host() {
        for (destination, host) in [
            ("https://github.com/example/repo.git", "github.com"),
            ("https://github.company.example/example/repo/pull/7", "github.company.example"),
            ("https://github.company.example:8443/example/repo.git", "github.company.example:8443"),
        ] {
            let login = authenticated_login_with(Path::new("/repo"), destination, |cwd, args| {
                assert_eq!(cwd, Path::new("/repo"));
                assert_eq!(args, ["api", "--hostname", host, "user", "--jq", ".login"]);
                Ok("alice\n".into())
            }).unwrap();
            assert_eq!(login, "alice");
        }
        for invalid in ["", "owner/deploy-key", "alice\nother"] {
            assert!(authenticated_login_with(Path::new("/repo"), "https://github.com/example/repo", |_, _| Ok(invalid.into())).is_err());
        }
    }

    fn panel_fixture() -> Value {
        serde_json::from_str(include_str!("fixtures/github_pr_panel.json")).unwrap()
    }

    #[test]
    fn recorded_panel_json_preserves_merge_states_queue_states_and_check_requirements() {
        let fixture = panel_fixture();
        for case in fixture["cases"].as_array().unwrap() {
            let mut value = fixture["pr"].clone();
            value["mergeStateStatus"] = case["mergeState"].clone();
            let mut pr = parse_pr(&value);
            assert_eq!(pr.merge_state, case["mergeState"].as_str().unwrap());
            let mut queue = fixture["queue"].clone();
            let details = &mut queue["data"]["repository"]["pullRequest"];
            details["mergeStateStatus"] = case["mergeState"].clone();
            details["mergeQueueEntry"] = case["entry"].clone();
            details["isMergeQueueEnabled"] = Value::Bool(!case["entry"].is_null());
            let mut calls = 0;
            enrich_panel_pr(&mut pr, |args| {
                calls += 1;
                if args[0] == "pr" {
                    assert_eq!(args, ["pr", "checks", &pr_url(), "--required", "--json", "name"]);
                    // Failing checks still return useful JSON with nonzero exit.
                    Ok(GhOutput { success: false, stdout: fixture["required"].to_string(), stderr: String::new() })
                } else {
                    assert_eq!(&args[..5], ["api", "graphql", "--hostname", "github.com", "-f"]);
                    assert!(args[5].contains("pullRequest(number:7)"));
                    Ok(GhOutput { success: true, stdout: queue.to_string(), stderr: String::new() })
                }
            });
            assert_eq!(calls, 2);
            assert!(pr.details_error.is_none(), "{:?}", pr.details_error);
            assert_eq!(pr.required_checks, Some(vec!["build".into()]));
            assert_eq!(pr.checks.iter().map(|check| check.state.as_str()).collect::<Vec<_>>(), ["success", "failure", "in_progress", "skipped", "failure", "success"]);
            assert_eq!(pr.deployments.len(), 1);
            assert_eq!(pr.deployments[0].url.as_deref(), Some("https://preview.example.test"));
            assert_eq!(serde_json::to_value(pr.merge_queue_entry).unwrap(), case["entry"]);
        }
    }

    fn pr_url() -> String { "https://github.com/acme/widgets/pull/7".into() }

    #[test]
    fn queue_removal_and_terminal_states_clear_even_a_retained_entry() {
        let fixture = panel_fixture();
        let mut pr = parse_pr(&fixture["pr"]);
        let mut details = fixture["queue"]["data"]["repository"]["pullRequest"].clone();
        details["mergeQueueEntry"] = serde_json::json!({ "position": 3, "state": "AWAITING_CHECKS" });
        apply_queue_response(&mut pr, &details).unwrap();
        assert_eq!(pr.merge_queue_entry.as_ref().unwrap().position, 3);
        details["mergeQueueEntry"] = Value::Null;
        apply_queue_response(&mut pr, &details).unwrap();
        assert!(pr.merge_queue_entry.is_none());
        for state in ["MERGED", "CLOSED"] {
            details["state"] = state.into();
            details["mergeQueueEntry"] = serde_json::json!({ "position": 3, "state": "QUEUED" });
            details["autoMergeRequest"] = serde_json::json!({ "enabledAt": "2026-11-07T00:00:00Z" });
            apply_queue_response(&mut pr, &details).unwrap();
            assert_eq!(pr.state, state);
            assert!(pr.merge_queue_entry.is_none());
            assert!(!pr.auto_merge_enabled);
        }
    }

    #[test]
    fn unread_or_inconsistent_panel_details_do_not_claim_requirements_or_queue_membership() {
        let fixture = panel_fixture();
        for message in ["HTTP 403: no access", "error connecting to api.github.com", "GitHub did not answer within 120 seconds."] {
            let mut pr = parse_pr(&fixture["pr"]);
            enrich_panel_pr(&mut pr, |_| bail!("{message}"));
            assert_eq!(pr.details_error.as_deref(), Some(message));
            assert!(pr.required_checks.is_none());
            assert!(pr.merge_queue_enabled.is_none());
        }
        let mut pr = parse_pr(&fixture["pr"]);
        let mut details = fixture["queue"]["data"]["repository"]["pullRequest"].clone();
        details["headRefOid"] = "new-head".into();
        assert!(apply_queue_response(&mut pr, &details).is_err());
        assert!(parse_queue_response(r#"{"data":{"repository":null}}"#).is_err());
        assert!(parse_queue_response(r#"{"errors":[{"message":"no access"}]}"#).is_err());
    }

    #[test]
    fn queue_action_requires_an_open_pr_on_a_queue_base_and_keeps_host_identity() {
        assert!(ensure_queue_enabled(&serde_json::json!({ "state": "OPEN", "isMergeQueueEnabled": true })).is_ok());
        for value in [serde_json::json!({"state":"OPEN","isMergeQueueEnabled":false}), serde_json::json!({"state":"MERGED","isMergeQueueEnabled":true}), Value::Null] {
            assert!(ensure_queue_enabled(&value).is_err());
        }
        let (host, query) = queue_query("https://github.example.test/acme/widgets/pull/7").unwrap();
        assert_eq!(host, "github.example.test");
        assert!(query.contains("owner:\"acme\",name:\"widgets\""));
        assert!(queue_query("--repo=unrelated").is_err());
    }

    #[test]
    fn forge_detection_preserves_github_aliases_and_enterprise_without_waiting_for_the_network() {
        for remote in ["git@github.com:acme/app.git", "https://github.com/acme/app.git", "ssh://git@github.com:22/acme/app.git", "ssh://git@ssh.github.com:443/acme/app.git", "https://user@GITHUB.COM/acme/app.git", "git@github-work:acme/app.git", "ssh://git@github-work/acme/app.git", "https://github.example.com/acme/app.git", "git@github.example.com:acme/app.git"] {
            assert_eq!(detect_forge(Some(remote), true, || panic!("a known GitHub host needs no network check")), ProjectForge::Github);
        }
    }

    #[test]
    fn forge_detection_offers_local_merges_without_gh_or_auth_for_non_github_remotes() {
        assert_eq!(detect_forge(None, false, || panic!("no remote needs no gh check")), ProjectForge::LocalOnly);
        for remote in ["git@gitlab.com:acme/app.git", "https://gitlab.example.com/acme/app", "git@gitlab-work:acme/app.git", "https://bitbucket.org/acme/app", "ssh://git@bitbucket.example.com:7999/acme/app.git", "https://github.gitlab.example.com/acme/app", "https://mirror-of-github.gitlab.example/acme/app", "https://gitea.example.com/acme/app", "https://codeberg.org/acme/app", "git@git.sr.ht:~acme/app", "/tmp/app.git", "file:///tmp/app.git"] {
            assert_eq!(detect_forge(Some(remote), true, || panic!("known non-GitHub remotes must not depend on gh or login")), ProjectForge::LocalOnly, "{remote}");
        }
    }

    #[test]
    fn a_gitlab_remote_is_gitlab_only_while_its_switch_is_on_and_glab_is_signed_in() {
        for remote in ["git@gitlab.com:acme/app.git", "https://gitlab.example.com/acme/platform/app", "git@gitlab-work:acme/app.git", "https://github.gitlab.example.com/acme/app"] {
            assert_eq!(detect_forge_with(Some(remote), true, || GitlabLookup::SignedIn, || panic!("GitLab needs no gh check")), ProjectForge::Gitlab, "{remote}");
            assert_eq!(detect_forge_with(Some(remote), true, || GitlabLookup::Unavailable, || panic!("GitLab needs no gh check")), ProjectForge::GitlabUnavailable, "{remote}");
            assert_eq!(detect_forge_with(Some(remote), true, || GitlabLookup::Off, || panic!("GitLab needs no gh check")), ProjectForge::LocalOnly, "{remote}");
        }
        assert_eq!(detect_forge_with(Some("https://gitlab.com/acme/app"), false, || GitlabLookup::SignedIn, || panic!("no remote needs no gh check")), ProjectForge::LocalOnly);
        for (remote, expected) in [("git@github.com:acme/app.git", ProjectForge::Github), ("https://bitbucket.org/acme/app", ProjectForge::LocalOnly), ("/tmp/app.git", ProjectForge::LocalOnly)] {
            assert_eq!(detect_forge_with(Some(remote), true, || panic!("only a GitLab remote reads the switch"), || panic!("a known host needs no gh check")), expected, "{remote}");
        }
        assert_eq!(detect_forge_with(Some("https://code.example.com/acme/app"), true, || panic!("only a GitLab remote reads the switch"), || ForgeLookup::Github), ProjectForge::Github);
    }

    #[test]
    fn a_forge_set_for_the_project_wins_over_its_hosts_name_and_gh() {
        let dir = tempfile::tempdir().unwrap();
        crate::git::run(dir.path(), &["init", "-q"]).unwrap();
        crate::git::run(dir.path(), &["remote", "add", "origin", "https://code.example.com/acme/app"]).unwrap();
        crate::git::run(dir.path(), &["config", "terminalx.forge", "github"]).unwrap();
        assert_eq!(project_forge(dir.path()), ProjectForge::Github);
    }

    #[test]
    fn unknown_hosts_use_gh_and_fall_back_to_local_only_when_it_is_missing_or_logged_out() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(project_forge(&dir.path().join("missing-checkout")), ProjectForge::GithubUnavailable);
        for origin in [None, Some("git@work:acme/app.git"), Some("https://code.example.com/acme/app"), Some("https://github.com.evil.test/acme/app"), Some("https://notgithub.com/acme/app")] {
            for (lookup, expected) in [
                (ForgeLookup::Github, ProjectForge::Github),
                (ForgeLookup::NotGithub, ProjectForge::LocalOnly),
                (ForgeLookup::MissingCli, ProjectForge::LocalOnly),
                (ForgeLookup::LoggedOut, ProjectForge::LocalOnly),
                (ForgeLookup::Unavailable, ProjectForge::GithubUnavailable),
            ] {
                assert_eq!(detect_forge(origin, true, || lookup), expected, "{origin:?}, {lookup:?}");
            }
        }
    }

    #[test]
    #[cfg(unix)]
    fn forge_lookup_distinguishes_logout_and_missing_cli_from_network_or_access_failures() {
        use std::os::unix::process::ExitStatusExt;
        for (code, stderr, expected) in [
            (0, "", ForgeLookup::Github),
            (4, "To get started with GitHub CLI, please run: gh auth login", ForgeLookup::LoggedOut),
            (4, "", ForgeLookup::LoggedOut),
            (1, "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`", ForgeLookup::NotGithub),
            (1, "HTTP 401: Bad credentials", ForgeLookup::Unavailable),
            (1, "HTTP 404: Not Found", ForgeLookup::Unavailable),
            (1, "network unreachable", ForgeLookup::Unavailable),
        ] {
            let output = std::process::Output { status: std::process::ExitStatus::from_raw(code << 8), stdout: Vec::new(), stderr: stderr.as_bytes().to_vec() };
            assert_eq!(forge_lookup(Ok(output)), expected, "exit {code}: {stderr}");
        }
        for (error, expected) in [
            (std::io::ErrorKind::NotFound, ForgeLookup::MissingCli),
            (std::io::ErrorKind::TimedOut, ForgeLookup::Unavailable),
            (std::io::ErrorKind::PermissionDenied, ForgeLookup::Unavailable),
        ] {
            assert_eq!(forge_lookup(Err(std::io::Error::from(error))), expected);
        }
    }

    #[test]
    fn branch_discovery_keeps_same_branch_followups_but_not_an_unrelated_fork() {
        let _home = crate::store::temp_home();
        let cwd = crate::store::root().unwrap();
        crate::git::run(&cwd, &["init", "-q"]).unwrap();
        crate::git::run(&cwd, &["remote", "add", "origin", "https://github.com/acme/widgets.git"]).unwrap();
        let prs = prs_for_branch_with(&cwd, "feature", |_, args| {
            assert!(args.windows(2).any(|pair| pair == ["--head", "feature"]));
            assert!(args.windows(2).any(|pair| pair == ["--state", "all"]));
            Ok(serde_json::json!([
                {"number":1,"url":"https://github.com/acme/widgets/pull/1","headRefName":"feature","state":"MERGED","isCrossRepository":false},
                {"number":2,"url":"https://github.com/acme/widgets/pull/2","headRefName":"feature","state":"OPEN","isCrossRepository":false},
                {"number":3,"url":"https://github.com/acme/widgets/pull/3","headRefName":"feature","state":"OPEN","isCrossRepository":true,"headRepositoryOwner":{"login":"unrelated"},"headRepository":{"name":"widgets"}}
            ]).to_string())
        }).unwrap();
        assert_eq!(prs.iter().map(|pr| pr.number).collect::<Vec<_>>(), [2, 1]);
    }

    /// A branch pushed to the reader's own fork, with its pull request into
    /// origin opened from there: the Branch tab finds that PR rather than
    /// offering to open another. Another fork's PR on the same branch name
    /// is still not ours.
    #[test]
    fn branch_discovery_finds_the_pr_opened_from_the_fork_the_branch_is_pushed_to() {
        let _home = crate::store::temp_home();
        let cwd = crate::store::root().unwrap();
        crate::git::run(&cwd, &["init", "-q"]).unwrap();
        crate::git::run(&cwd, &["remote", "add", "origin", "https://github.com/acme/widgets.git"]).unwrap();
        // An SSH host alias, as people with two GitHub accounts write it.
        crate::git::run(&cwd, &["remote", "add", "fork", "git@github-work:me/widgets.git"]).unwrap();
        crate::git::run(&cwd, &["config", "branch.feature.remote", "fork"]).unwrap();
        let listed = serde_json::json!([
            {"number":9,"url":"https://github.com/acme/widgets/pull/9","headRefName":"feature","state":"OPEN","isCrossRepository":true,"headRepositoryOwner":{"login":"me"},"headRepository":{"name":"widgets"}},
            {"number":8,"url":"https://github.com/acme/widgets/pull/8","headRefName":"feature","state":"OPEN","isCrossRepository":true,"headRepositoryOwner":{"login":"someone"},"headRepository":{"name":"widgets"}}
        ]).to_string();
        let prs = prs_for_branch_with(&cwd, "feature", |_, _| Ok(listed.clone())).unwrap();
        assert_eq!(prs.iter().map(|pr| pr.number).collect::<Vec<_>>(), [9]);
        // Not pushed anywhere of its own: a fork's PR is nobody's but that fork's.
        let prs = prs_for_branch_with(&cwd, "other", |_, _| Ok(listed.clone())).unwrap();
        assert!(prs.is_empty());
        assert_eq!(remote_repo("git@github-work:me/widgets.git").as_deref(), Some("me/widgets"));
        assert_eq!(remote_repo("https://github.com/acme/widgets.git").as_deref(), Some("acme/widgets"));
        assert_eq!(remote_repo("https://gitlab.com/acme/widgets.git"), None);
        assert_eq!(remote_repo("git@host:a/b/c.git"), None);
    }

    #[test]
    fn deleting_the_merged_branch_checks_state_fork_and_head() {
        let view = |state: &str, cross: bool| serde_json::json!({"state":state,"url":"https://github.com/acme/one/pull/7","headRefName":"feature/x","headRefOid":"abc","isCrossRepository":cross}).to_string();
        let target = "https://github.com/acme/one/pull/7";
        let mut calls: Vec<Vec<String>> = Vec::new();
        delete_merged_branch_with(target, |args| {
            calls.push(args.iter().map(|a| a.to_string()).collect());
            Ok(match calls.len() { 1 => view("MERGED", false), 2 => "abc\n".into(), _ => String::new() })
        }).unwrap();
        assert_eq!(calls[1], ["api", "--hostname", "github.com", "repos/acme/one/git/ref/heads/feature/x", "--jq", ".object.sha"]);
        assert_eq!(calls[2], ["api", "--hostname", "github.com", "--method", "DELETE", "repos/acme/one/git/refs/heads/feature/x"]);
        assert!(delete_merged_branch_with(target, |_| Ok(view("OPEN", false))).is_err());
        assert!(delete_merged_branch_with(target, |_| Ok(view("MERGED", true))).is_err());
        let mut n = 0;
        let moved = delete_merged_branch_with(target, |args| { n += 1; assert!(!args.contains(&"DELETE")); Ok(if n == 1 { view("MERGED", false) } else { "def".into() }) });
        assert!(format!("{:#}", moved.unwrap_err()).contains("moved"));
        // Already gone: the ref is not there, and the repository can be read.
        let mut n = 0;
        delete_merged_branch_with(target, |args| { n += 1; match n { 1 => Ok(view("MERGED", false)), 2 => bail!("gh: Not Found (HTTP 404)"), _ => { assert_eq!(args[3], "repos/acme/one"); Ok("acme/one".into()) } } }).unwrap();
        // Not Found because the account cannot see the repository: not reported as deleted.
        let mut n = 0;
        let hidden = delete_merged_branch_with(target, |args| { n += 1; assert!(!args.contains(&"DELETE")); if n == 1 { Ok(view("MERGED", false)) } else { bail!("gh: Not Found (HTTP 404)") } });
        assert!(format!("{:#}", hidden.unwrap_err()).contains("cannot see"));
    }

    #[test]
    fn associated_targets_keep_repository_identity_and_reject_mismatched_numbers() {
        assert_eq!(associated_target(7, Some("https://github.com/Acme/one/pull/7/")).unwrap(), "https://github.com/acme/one/pull/7");
        assert_eq!(associated_target(7, Some("https://github.com/Acme/two/pull/7")).unwrap(), "https://github.com/acme/two/pull/7");
        assert!(associated_target(8, Some("https://github.com/acme/one/pull/7")).is_err());
        assert!(associated_target(7, Some("--repo=unrelated")).is_err());
    }

    #[test]
    fn branch_discovery_counts_cli_pr_once_and_retains_merge_close_history() {
        let _home = crate::store::temp_home();
        let cwd = crate::store::root().unwrap();
        let session = serde_json::from_value(serde_json::json!({
            "id":"s", "projectPath":cwd, "cwd":cwd, "branch":"feature", "title":"Work",
            "created":"2026-09-01T00:00:00Z", "modified":"2026-09-01T00:00:00Z"
        })).unwrap();
        crate::store::index::save(&[session]).unwrap();
        for state in ["OPEN", "OPEN", "MERGED", "CLOSED"] {
            let prs = prs_for_branch_with(&cwd, "feature", |_, args| {
                assert!(args.windows(2).any(|pair| pair == ["--state", "all"]));
                Ok(serde_json::json!([{"number":111,"url":"https://github.com/terminalx-ai/raccoon/pull/111","state":state}]).to_string())
            }).unwrap();
            assert_eq!(prs[0].state, state);
        }
        // App creation followed by discovery uses exactly the same registry.
        create_pr_with(&cwd, "Fix", "Details", None, true, |_, _| {
            Ok("https://GITHUB.COM/TerminalX-AI/Raccoon/pull/111/\n".into())
        }).unwrap();
        assert_eq!(crate::store::activity::summary().unwrap().prs_created, 1);
        prs_for_branch_with(&cwd, "untracked", |_, _| {
            Ok(r#"[{"number":112,"url":"https://github.com/terminalx-ai/raccoon/pull/112"}]"#.into())
        }).unwrap();
        assert_eq!(crate::store::activity::summary().unwrap().prs_created, 1);
        crate::store::index::save(&[]).unwrap();
        assert_eq!(crate::store::activity::summary().unwrap().prs_created, 1);
    }

    #[test]
    fn corrupt_accounting_does_not_hide_a_discovered_pr_or_replace_history() {
        let _home = crate::store::temp_home();
        let cwd = crate::store::root().unwrap();
        let session = serde_json::from_value(serde_json::json!({
            "id":"s", "projectPath":cwd, "cwd":cwd, "branch":"feature", "title":"Work",
            "created":"2026-09-01T00:00:00Z", "modified":"2026-09-01T00:00:00Z"
        })).unwrap();
        crate::store::index::save(&[session]).unwrap();
        std::fs::write(cwd.join("stats-activity.json"), "broken").unwrap();
        let prs = prs_for_branch_with(&cwd, "feature", |_, _| {
            Ok(r#"[{"number":111,"url":"https://github.com/o/r/pull/111"}]"#.into())
        }).unwrap();
        assert_eq!(prs.len(), 1);
        assert!(crate::store::activity::summary().is_err());
        assert_eq!(std::fs::read_to_string(cwd.join("stats-activity.json")).unwrap(), "broken");
    }

    #[test]
    fn create_pr_passes_head_from_pushurl_and_explains_remote_mismatches() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            let status = Command::new("git").args(args).current_dir(dir.path()).status().unwrap();
            assert!(status.success(), "git {args:?}");
        };
        git(&["init", "-b", "raccoon/split-push"]);
        git(&["remote", "add", "origin", "https://github.com/upstream-org/widgets.git"]);
        git(&["remote", "set-url", "--push", "origin", "git@github.com:fork-owner/widgets.git"]);
        git(&["remote", "add", "fork", "git@github.com:fork-owner/widgets.git"]);
        git(&["config", "remote.fork.gh-resolved", "base"]);

        // Even before upstream tracking is set (worktrees are created with --no-track),
        // push_remote_url and branch_head_repositories see origin's pushurl repository.
        assert_eq!(crate::git::push_remote_url(dir.path(), "raccoon/split-push").as_deref(), Some("git@github.com:fork-owner/widgets.git"));
        let heads = branch_head_repositories(dir.path(), "raccoon/split-push");
        assert!(heads.iter().any(|repo| repo == "fork-owner/widgets"), "{heads:?}");

        // When pushurl matches the gh-resolved base repository, --head names the branch directly.
        let mut seen = Vec::new();
        create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, args| {
            seen = args.iter().map(|s| (*s).to_string()).collect();
            Ok("https://github.com/fork-owner/widgets/pull/12\n".into())
        }).unwrap();
        assert!(seen.windows(2).any(|pair| pair == ["--head", "raccoon/split-push"]), "{seen:?}");

        // When base is a different repository than pushurl, --head qualifies it with the push owner.
        git(&["config", "--unset", "remote.fork.gh-resolved"]);
        let mut fork_args = Vec::new();
        create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, args| {
            fork_args = args.iter().map(|s| (*s).to_string()).collect();
            Ok("https://github.com/upstream-org/widgets/pull/13\n".into())
        }).unwrap();
        assert!(fork_args.windows(2).any(|pair| pair == ["--head", "fork-owner:raccoon/split-push"]), "{fork_args:?}");

        // A GraphQL createPullRequest ref-mismatch error becomes a plain explanation naming both repos.
        let err = create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, _| {
            Err(anyhow!("pull request create failed: GraphQL: Head sha can't be blank, not all refs are readable (createPullRequest)"))
        }).unwrap_err();
        let text = format!("{err:#}");
        assert!(text.contains("upstream-org/widgets") && text.contains("fork-owner/widgets") && text.contains("gh repo set-default fork-owner/widgets"), "{text}");
        assert!(!text.contains("GraphQL: Head sha"), "{text}");

        // Unrelated errors are preserved as-is.
        let auth_err = create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, _| {
            Err(anyhow!("HTTP 403: Resource not accessible by integration"))
        }).unwrap_err();
        assert!(format!("{auth_err:#}").contains("HTTP 403"));

        // Matching fetch and push URLs keep the default gh pr create invocation without --head.
        git(&["config", "--unset", "remote.origin.pushurl"]);
        let mut normal_args = Vec::new();
        create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, args| {
            normal_args = args.iter().map(|s| (*s).to_string()).collect();
            Ok("https://github.com/upstream-org/widgets/pull/14\n".into())
        }).unwrap();
        assert!(!normal_args.iter().any(|arg| arg == "--head"), "{normal_args:?}");

        // Git url.*.pushInsteadOf rewrites are also respected when resolving push_repo.
        git(&["config", "url.git@github.com:rewrite-owner/.pushInsteadOf", "https://github.com/upstream-org/"]);
        let mut rewrite_args = Vec::new();
        create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, args| {
            rewrite_args = args.iter().map(|s| (*s).to_string()).collect();
            Ok("https://github.com/upstream-org/widgets/pull/15\n".into())
        }).unwrap();
        assert!(rewrite_args.windows(2).any(|pair| pair == ["--head", "rewrite-owner:raccoon/split-push"]), "{rewrite_args:?}");
        let rewrite_err = create_pr_with(dir.path(), "Fix", "Details", Some("main"), false, |_, _| {
            Err(anyhow!("pull request create failed: GraphQL: not all refs are readable (createPullRequest)"))
        }).unwrap_err();
        assert!(format!("{rewrite_err:#}").contains("rewrite-owner/widgets"), "{rewrite_err:#}");
    }

    fn output(success: bool, stdout: &str, stderr: &str) -> GhOutput {
        GhOutput { success, stdout: stdout.into(), stderr: stderr.into() }
    }

    const OPEN_PR: &str = r#"{"number":7,"title":"T","url":"https://github.com/o/r/pull/7","state":"OPEN","isDraft":false,"baseRefName":"main","headRefName":"raccoon/x","headRefOid":"1111111111111111111111111111111111111111","mergeable":"MERGEABLE","mergeStateStatus":"UNSTABLE","reviewDecision":"","statusCheckRollup":[{"name":"build","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"test","status":"IN_PROGRESS","conclusion":""}],"body":"Closes #3","author":{"login":"me"}}"#;

    #[cfg(unix)]
    #[test]
    fn a_call_that_never_answers_is_ended_at_its_deadline() {
        let mut hung = Command::new("/bin/sh");
        hung.args(["-c", "sleep 30"]);
        let started = std::time::Instant::now();
        let error = output_within(hung, std::time::Duration::from_millis(200)).unwrap_err();
        assert!(error.to_string().contains("did not answer"), "{error}");
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        // One that answers is read whole, both streams, with its exit code.
        let mut answers = Command::new("/bin/sh");
        answers.args(["-c", "printf out; printf err >&2; exit 3"]);
        let out = output_within(answers, std::time::Duration::from_secs(5)).unwrap();
        assert_eq!((out.status.code(), out.stdout.as_slice(), out.stderr.as_slice()), (Some(3), b"out".as_slice(), b"err".as_slice()));
    }

    #[cfg(unix)]
    #[test]
    fn privacy_blocks_and_drains_app_github_processes() {
        for managed in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap());
            child.args(["--exact", "github::tests::privacy_process_child", "--nocapture"])
                .env("TERMINALX_TEST_GITHUB_PRIVACY", "1").env("TERMINALX_HOME", root.path());
            if managed { child.env("TERMINALX_TEST_MANAGED_PRIVACY", "1"); }
            let output = child.output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        }
    }

    #[test]
    fn privacy_process_child() {
        if std::env::var_os("TERMINALX_TEST_GITHUB_PRIVACY").is_none() { return; }
        use std::time::{Duration, Instant};
        let root = crate::store::root().unwrap();
        let preference = root.join("data-privacy.json");
        let marker = root.join("started");
        let command = || {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "printf '%s' $$ > \"$1.tmp\"; /bin/mv \"$1.tmp\" \"$1\"; exec sleep 30", "privacy"]).arg(&marker);
            command
        };
        crate::store::write_json(&preference, &serde_json::json!({"enabled":std::env::var_os("TERMINALX_TEST_MANAGED_PRIVACY").is_none()})).unwrap();
        crate::data_privacy::initialize();
        assert!(output_within(command(), Duration::from_secs(5)).is_err());
        assert!(!marker.exists(), "disabled GitHub requests never spawn");
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        assert!(runtime.block_on(star_request(command(), &[])).is_none());
        assert!(!marker.exists(), "star requests use the same admission");
        std::env::remove_var("TERMINALX_TEST_MANAGED_PRIVACY");
        crate::store::write_json(&preference, &serde_json::json!({"enabled":false})).unwrap();
        crate::data_privacy::refresh();
        let queued = crate::data_privacy::Ticket::default();
        let pending = std::thread::spawn({ let command = command(); move || output_within(command, Duration::from_secs(30)) });
        let until = Instant::now() + Duration::from_secs(5);
        while !marker.exists() { assert!(Instant::now() < until); std::thread::sleep(Duration::from_millis(5)); }
        let pid: i32 = std::fs::read_to_string(&marker).unwrap().parse().unwrap();
        #[cfg(not(unix))]
        let _ = pid;
        crate::store::write_json(&preference, &serde_json::json!({"enabled":true})).unwrap();
        let started = Instant::now();
        assert!(crate::data_privacy::refresh().enabled);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(pending.join().unwrap().is_err());
        #[cfg(unix)]
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1, "activation acknowledges after the exact process exits");
        crate::store::write_json(&preference, &serde_json::json!({"enabled":false})).unwrap();
        crate::data_privacy::refresh();
        std::fs::remove_file(&marker).unwrap();
        assert!(output_admitted(command(), Duration::from_secs(5), queued).is_err(), "queued calls cannot revive across activation/restoration");
        assert!(!marker.exists());
        let mut restored = Command::new("/bin/sh");
        restored.args(["-c", "printf restored"]);
        assert_eq!(output_within(restored, Duration::from_secs(5)).unwrap().stdout, b"restored");
    }

    #[test]
    fn required_checks_are_read_from_every_way_gh_reports_them() {
        // Captured from gh 2.100: nothing required exits 1 with only this line.
        let none = output(false, "", "no required checks reported on the 'raccoon/x' branch");
        assert!(parse_required_checks(&none).unwrap().is_empty());
        // And this one for a commit with no checks at all: a repository without CI, or one whose CI has not started.
        let no_checks = output(false, "", "no checks reported on the 'feature-demo' branch");
        assert!(parse_required_checks(&no_checks).unwrap().is_empty());
        // A pending or failing required check exits non-zero and still lists them.
        let pending = output(false, r#"[{"name":"test"},{"name":"build"},{"name":"test"}]"#, "");
        assert_eq!(parse_required_checks(&pending).unwrap(), ["build", "test"]);
        assert!(parse_required_checks(&output(true, "[]", "")).unwrap().is_empty());
        // Anything else is not an answer, and must not read as "nothing is required".
        assert!(parse_required_checks(&output(false, "", "HTTP 502: Bad Gateway")).is_err());
        assert!(parse_required_checks(&output(false, "", "")).is_err());
    }

    fn validation_key(path: &str) -> &str {
        if path.contains("/attempts/") { "jobs" } else if path.contains("actions/runs") { "workflow_runs" } else if path.contains("check-suites") { "check_suites" } else if path.contains("check-runs") { "check_runs" } else { "statuses" }
    }

    fn snapshot_validation(args: &[&str]) -> String {
        let key = validation_key(args[1]);
        if key == "check_runs" {
            return serde_json::json!([{"total_count":2,"check_runs":[
                {"id":1,"name":"build","head_sha":"1111111111111111111111111111111111111111","status":"completed","conclusion":"success"},
                {"id":2,"name":"test","head_sha":"1111111111111111111111111111111111111111","status":"in_progress"}
            ]}]).to_string();
        }
        serde_json::json!([{ "total_count": 0, key: [] }]).to_string()
    }

    #[test]
    fn validation_reads_queued_reruns_all_providers_and_every_page_on_the_exact_head() {
        let pr = parse_snapshot(&serde_json::from_str(OPEN_PR).unwrap());
        let evidence = validation_with(Path::new("/repo"), &pr, &mut |_, args| {
            assert!(args[1].contains(&pr.head_sha));
            assert_eq!(&args[2..], ["--paginate", "--slurp"]);
            let key = validation_key(args[1]);
            if matches!(key, "check_runs" | "statuses") { return Ok(serde_json::json!([{"total_count":0,key:[]}]).to_string()); }
            Ok(serde_json::json!([
                {"total_count":2, key:[{"id":1,"head_sha":pr.head_sha,"status":"completed","conclusion":"success","check_suite_id":1,"run_attempt":1,"latest_check_runs_count":0}]},
                {"total_count":2, key:[{"id":2,"head_sha":pr.head_sha,"status":"queued","conclusion":"success","check_suite_id":2,"run_attempt":1,"latest_check_runs_count":0}]}
            ]).to_string())
        }).unwrap();
        assert_eq!(evidence.0.iter().map(|c| c.state.as_str()).collect::<Vec<_>>(), ["success", "queued", "success", "queued"]);
        for response in [
            "[]", "{}", r#"[{"total_count":1,"check_runs":[]}]"#, r#"[{"total_count":0}]"#,
            r#"[{"total_count":2,"check_runs":[{"id":1},{"id":1}]}]"#,
        ] {
            assert!(validation_with(Path::new("/repo"), &pr, &mut |_, _| Ok(response.into())).is_err());
        }
    }

    #[test]
    fn checks_carry_their_times_link_and_line_from_the_records_already_read() {
        // The rollup the pull request is read with.
        let rollup = parse_pr(&serde_json::json!({"url":"https://github.com/o/r/pull/7","statusCheckRollup":[
            {"__typename":"CheckRun","name":"check","status":"IN_PROGRESS","conclusion":"","startedAt":"2026-11-11T10:00:00Z","completedAt":"0001-01-01T00:00:00Z","detailsUrl":"https://github.com/o/r/actions/runs/9/job/8"},
            {"__typename":"StatusContext","context":"deploy/preview","state":"SUCCESS","startedAt":"2026-11-11T10:01:00Z","targetUrl":"https://example.com/p"}
        ]}));
        assert_eq!((rollup.checks[0].started_at.as_deref(), rollup.checks[0].completed_at.as_deref()), (Some("2026-11-11T10:00:00Z"), None), "GitHub's year-one stand-in is no time");
        assert_eq!(rollup.checks[1].started_at, None, "a status's time is when its latest state was posted");
        // The merge gate's check runs and statuses: the same requests as before, more of each record kept.
        let pr = parse_snapshot(&serde_json::from_str(OPEN_PR).unwrap());
        let mut requests = 0;
        let (_, checks) = validation_with(Path::new("/repo"), &pr, &mut |_, args| {
            requests += 1;
            let key = validation_key(args[1]);
            Ok(match key {
                "check_runs" => serde_json::json!([{"total_count":2,"check_runs":[
                    {"id":1,"name":"check","head_sha":pr.head_sha,"status":"completed","conclusion":"failure","started_at":"2026-11-11T10:00:00Z","completed_at":"2026-11-11T10:41:00Z",
                     "details_url":"https://github.com/o/r/actions/runs/9/job/8","html_url":"https://github.com/o/r/runs/8","output":{"title":"cargo test\n  · exit 101"}},
                    {"id":2,"name":"lint","head_sha":pr.head_sha,"status":"queued","started_at":null,"completed_at":null,"html_url":"https://github.com/o/r/runs/2","output":{"title":null}}
                ]}]),
                "statuses" => serde_json::json!([{"total_count":1,"statuses":[
                    {"id":3,"context":"ci/legacy","state":"pending","created_at":"2026-11-11T10:02:00Z","updated_at":"2026-11-11T10:03:00Z","target_url":"https://ci.example.com/3","description":"Build started"}
                ]}]),
                _ => serde_json::json!([{ "total_count": 0, key: [] }]),
            }.to_string())
        }).unwrap();
        assert_eq!(requests, 8, "four records read twice, as before");
        let failed = &checks[0];
        assert_eq!((failed.state.as_str(), failed.url.as_deref()), ("failure", Some("https://github.com/o/r/actions/runs/9/job/8")));
        assert_eq!((failed.started_at.as_deref(), failed.completed_at.as_deref()), (Some("2026-11-11T10:00:00Z"), Some("2026-11-11T10:41:00Z")));
        assert_eq!(failed.summary.as_deref(), Some("cargo test · exit 101"), "on one line");
        assert_eq!(failed.actions.as_ref().map(|actions| actions.run_id), Some(9));
        let queued = &checks[1];
        assert_eq!((queued.state.as_str(), queued.url.as_deref(), queued.started_at.as_deref(), queued.summary.as_deref()), ("queued", Some("https://github.com/o/r/runs/2"), None, None));
        let status = &checks[2];
        assert_eq!((status.name.as_str(), status.url.as_deref(), status.started_at.as_deref(), status.completed_at.as_deref(), status.summary.as_deref()),
            ("ci/legacy", Some("https://ci.example.com/3"), None, None, Some("Build started")), "a status's times are when its latest state was posted, not when it ran");
    }

    #[test]
    fn snapshots_gate_delayed_jobs_reruns_partial_suites_and_optional_failures() {
        use crate::issue_pipeline::gate::{self, tests::merge_verdict, Facts, Gate};
        for (status, conclusion, child_states, expected_count, ignored, passes) in [
            ("queued", "", vec![], 0, false, false),
            ("in_progress", "", vec!["success"], 1, false, false),
            // A pending rerun retains the previous successful jobs/conclusion.
            ("queued", "success", vec!["success", "success"], 2, false, false),
            ("completed", "success", vec!["success"], 2, false, false),
            ("completed", "success", vec!["success", "success"], 2, false, true),
            ("completed", "failure", vec!["success", "failure"], 2, false, false),
            ("completed", "failure", vec!["success", "failure"], 2, true, true),
            // A failing producer without a failing child is not explained away.
            ("completed", "failure", vec!["success"], 1, true, false),
            ("something_new", "success", vec!["success"], 1, false, false),
        ] {
            let pr = pr_snapshot_with(Path::new("/repo"), 7, |_, args| {
                if args[0] != "api" { return Ok(OPEN_PR.into()); }
                let key = validation_key(args[1]);
                let records = match key {
                    "check_runs" => child_states.iter().enumerate().map(|(i, state)| serde_json::json!({
                        "id": i + 1, "name":if i == 0 { "build" } else { "optional" }, "head_sha":"1111111111111111111111111111111111111111",
                        "status":"completed", "conclusion":state, "check_suite":{"id":10}
                    })).collect::<Vec<_>>(),
                    "jobs" => child_states.iter().enumerate().map(|(i, state)| serde_json::json!({
                        "id":i+1,"run_id":10,"name":if i == 0 { "build" } else { "optional" },
                        "head_sha":"1111111111111111111111111111111111111111","status":"completed","conclusion":state,
                        "check_run_url":format!("https://api.github.com/repos/acme/widgets/check-runs/{}", i+1)
                    })).collect(),
                    "statuses" => vec![],
                    _ => vec![serde_json::json!({"id":10,"check_suite_id":10,"run_attempt":1,"name":"CI","head_sha":"1111111111111111111111111111111111111111",
                        "status":status,"conclusion":conclusion,"latest_check_runs_count":expected_count})],
                };
                Ok(serde_json::json!([{"total_count":records.len(),key:records}]).to_string())
            }, |_, _| Ok(output(true, "[]", ""))).unwrap();
            let verdict = merge_verdict(&pr.head_sha);
            let patterns = if ignored { vec!["optional".into()] } else { Vec::new() };
            let result = gate::decide(&Facts { auto_merge:true, require_person:false, cloud:false, verdict:Some(&verdict), pr:&pr,
                security_areas:&[], protected:&[], ignored_checks:&patterns, allow_no_ci:false, checks_vouched:false });
            assert_eq!(matches!(result, Gate::Merge { .. }), passes, "{status} {conclusion} {child_states:?}: {result:?}");
        }
    }

    #[test]
    fn a_suite_an_app_opened_and_put_nothing_in_is_waited_for_until_it_is_left_out() {
        use crate::issue_pipeline::gate::{self, tests::merge_verdict, Facts, Gate, Wait};
        let suite = |id: u64, app: Value, runs: u64| serde_json::json!({"id":id,"head_sha":"1111111111111111111111111111111111111111","app":app,
            "status":if runs == 0 { "queued" } else { "completed" },"conclusion":if runs == 0 { "" } else { "success" },"latest_check_runs_count":runs});
        let named = |slug: &str| serde_json::json!({"slug":slug});
        for (other, waits_still) in [
            (suite(11, named("code-insight"), 0), false),
            // Its runs are about to come.
            (suite(11, named("github-actions"), 0), true),
            // Whose it is was not said, or its run is not listed yet.
            (suite(11, Value::Null, 0), true),
            (suite(11, named("other-ci"), 1), true),
        ] {
            let answer = |args: &[&str]| -> Result<String> {
                if args[0] != "api" { return Ok(OPEN_PR.into()); }
                let key = validation_key(args[1]);
                let records = match key {
                    "check_suites" => vec![suite(10, named("github-actions"), 1), other.clone()],
                    "check_runs" => vec![serde_json::json!({"id":1,"name":"build","head_sha":"1111111111111111111111111111111111111111",
                        "status":"completed","conclusion":"success","check_suite":{"id":10}})],
                    _ => vec![],
                };
                Ok(serde_json::json!([{"total_count":records.len(),key:records}]).to_string())
            };
            let waits = |pr: &PrSnapshot| match gate::decide(&Facts { auto_merge:true, require_person:false, cloud:false, verdict:Some(&merge_verdict(&pr.head_sha)), pr,
                security_areas:&[], protected:&[], ignored_checks:&[], allow_no_ci:false, checks_vouched:false }) {
                Gate::Wait(Wait::Checks(names)) => names.iter().any(|name| name.ends_with("(check_suites #11)")),
                Gate::Merge { .. } => false,
                decision => panic!("{decision:?}"),
            };
            for mut pr in [
                pr_snapshot_with(Path::new("/repo"), 7, |_, args| answer(args), |_, _| Ok(output(true, "[]", ""))).unwrap(),
                pr_snapshot_concurrent(Path::new("/repo"), 7, |_, args| answer(args), |_, _| Ok(output(true, "[]", ""))).unwrap(),
            ] {
                assert!(waits(&pr), "{other}");
                pr.leave_out_silent_suites();
                assert_eq!(waits(&pr), waits_still, "{other}");
            }
        }
    }

    #[test]
    fn a_branch_requires_a_check_whether_or_not_it_has_reported_and_an_unreadable_answer_is_none() {
        let asked = std::sync::Mutex::new(Vec::new());
        let requires = |answer: Result<&str>| {
            asked.lock().unwrap().clear();
            base_requires_checks_with(Path::new("/repo"), "acme/widgets", "release/1.0+more", |_, args| {
                asked.lock().unwrap().push(args.join(" "));
                answer.as_ref().map(|text| text.to_string()).map_err(|error| anyhow::anyhow!("{error:#}"))
            })
        };
        let protected = |contexts: &str, checks: &str| format!(r#"{{"name":"main","protected":true,"protection":{{"enabled":true,"required_status_checks":{{"enforcement_level":"non_admins","contexts":{contexts},"checks":{checks}}}}}}}"#);
        assert!(requires(Ok(&protected(r#"["test"]"#, r#"[{"context":"test","app_id":15368}]"#))).unwrap());
        assert_eq!(*asked.lock().unwrap(), ["api repos/acme/widgets/branches/release%2F1.0%2Bmore"]);
        assert!(requires(Ok(&protected("[]", r#"[{"context":"test","app_id":null}]"#))).unwrap());
        assert!(!requires(Ok(&protected("[]", "[]"))).unwrap(), "protected, by reviews perhaps, and no check required");
        assert!(!requires(Ok(r#"{"name":"main","protected":false,"protection":{"enabled":false,"required_status_checks":{"enforcement_level":"off","contexts":[],"checks":[]}}}"#)).unwrap());
        for unread in ["{}", "[]", r#"{"protected":true}"#, r#"{"protected":true,"protection":{"enabled":true}}"#, r#"{"message":"Not Found"}"#, ""] {
            assert!(requires(Ok(unread)).is_err(), "{unread:?} is no answer");
        }
        assert!(requires(Err(anyhow::anyhow!("HTTP 403"))).is_err());
    }

    /// From `gh`'s own words, as a pipeline reads them.
    #[test]
    fn an_open_pull_request_with_none_of_its_checks_required_says_so() {
        for words in ["no required checks reported on the 'raccoon/x' branch", "no checks reported on the 'raccoon/x' branch"] {
            let read = pr_snapshot_with(Path::new("/repo"), 7, |_, args| Ok(if args[0] == "api" { snapshot_validation(args) } else { OPEN_PR.into() }), |_, _| Ok(output(false, "", words))).unwrap();
            assert_eq!((read.required_checks, read.checks_unread), (Some(Vec::new()), false), "{words}");
        }
    }

    #[test]
    fn what_an_app_did_lately_tells_whether_it_is_waited_for() {
        let commit = |digit: char| digit.to_string().repeat(40);
        // What each App ran: on the two newest commits of the branch, and on the heads of merged pull requests. `None`: it has no suite there.
        let quiet = |app: &str, branch: [Option<u64>; 2], pulls: &[Option<u64>]| {
            let heads: Vec<_> = pulls.iter().zip("cdef0123456789".chars()).map(|(ran, digit)| (commit(digit), *ran)).collect();
            quiet_apps_with(Path::new("/repo"), "acme/widgets", "main", &|_: &Path, args: &[&str]| {
                if args[1].contains("/commits?") { return Ok(serde_json::json!([{"sha":commit('a')},{"sha":commit('b')}]).to_string()); }
                if args[1].contains("/pulls?") { return Ok(serde_json::Value::from(heads.iter().map(|(sha, _)| serde_json::json!({"merged_at":"2026-12-01T00:00:00Z","head":{"sha":sha}})).collect::<Vec<_>>()).to_string()); }
                let ran = [(commit('a'), branch[0]), (commit('b'), branch[1])].iter().chain(&heads).find(|(sha, _)| args[1].contains(sha.as_str())).unwrap().1;
                // Two suites on one commit count once.
                let suites: Vec<_> = ran.into_iter().flat_map(|ran| [ran, 0]).enumerate().map(|(id, ran)| serde_json::json!({"id":id,"app":{"slug":app},"latest_check_runs_count":ran})).collect();
                Ok(serde_json::json!([{"total_count":suites.len(),"check_suites":suites}]).to_string())
            }).unwrap()
        };
        let never = QuietApps { never: BTreeSet::from(["app".to_string()]), ..Default::default() };
        let on_branch_only = QuietApps { on_branch_only: BTreeSet::from(["app".to_string()]), ..Default::default() };
        let waited_for = QuietApps::default();
        let (there, ran, not_there) = ([Some(0), Some(0)], [Some(1), Some(0)], [None, None]);
        assert_eq!(quiet("app", there, &[Some(0), Some(1), Some(0), Some(0)]), waited_for, "it checks pull requests alone");
        assert_eq!(quiet("app", ran, &[Some(1), Some(0), Some(0)]), waited_for);
        assert_eq!(quiet("app", there, &[Some(0); 3]), never);
        assert_eq!(quiet("app", not_there, &[Some(0); 3]), never);
        assert_eq!(quiet("app", ran, &[Some(0); 3]), on_branch_only, "it checks the branch alone");
        // Too few of them say anything: the branch does.
        assert_eq!(quiet("app", there, &[Some(0), Some(0), None, None]), never);
        assert_eq!(quiet("app", there, &[]), never);
        assert_eq!(quiet("app", ran, &[Some(0), Some(0), None, None]), waited_for);
        assert_eq!(quiet("app", not_there, &[Some(0), Some(0)]), waited_for, "new here");
    }

    #[test]
    fn what_the_apps_did_is_read_whole_or_not_at_all() {
        let commit = |digit: char| digit.to_string().repeat(40);
        let none = || Ok(r#"[{"total_count":0,"check_suites":[]}]"#.to_string());
        let asked = std::sync::Mutex::new(Vec::new());
        let read = |newest: Result<String>, pulls: Result<String>, on_pull: Result<String>| {
            asked.lock().unwrap().clear();
            let [newest, pulls, on_pull] = [newest, pulls, on_pull].map(|one| std::sync::Mutex::new(Some(one)));
            quiet_apps_with(Path::new("/repo"), "acme/widgets", "release/1.0 & more", &|_: &Path, args: &[&str]| {
                assert_eq!(args[0], "api");
                asked.lock().unwrap().push(args[1].to_string());
                let answer = if args[1].contains("/commits?") { &newest } else if args[1].contains("/pulls?") { &pulls } else if args[1].contains(&commit('b')) { &on_pull } else { return none() };
                let answer = answer.lock().unwrap().take();
                answer.expect("asked once")
            })
        };
        let newest = || Ok(serde_json::json!([{"sha":commit('a')}]).to_string());
        // One that was closed without a merge says nothing.
        let pulls = || Ok(serde_json::json!([{"merged_at":null,"head":{"sha":commit('c')}}, {"merged_at":"2026-12-01T00:00:00Z","head":{"sha":commit('b')}}]).to_string());
        assert_eq!(read(newest(), pulls(), none()).unwrap(), QuietApps::default());
        let paths = asked.lock().unwrap().clone();
        assert_eq!((paths.len(), paths[0].as_str(), paths[1].as_str()), (4, "repos/acme/widgets/commits?sha=release%2F1.0+%26+more&per_page=10", "repos/acme/widgets/pulls?state=closed&base=release%2F1.0+%26+more&sort=updated&direction=desc&per_page=50"));
        let down = || Err(anyhow::anyhow!("HTTP 502"));
        assert!(read(down(), pulls(), none()).is_err());
        assert!(read(newest(), down(), none()).is_err());
        assert!(read(newest(), pulls(), down()).unwrap_err().to_string().contains("502"));
        assert!(read(newest(), pulls(), Ok(r#"[{"total_count":1,"check_suites":[{"id":1,"app":{"slug":"code-insight"}}]}]"#.into())).is_err());
        assert!(read(newest(), Ok(r#"[{"merged_at":"2026-12-01T00:00:00Z","head":{}}]"#.into()), none()).is_err());
        assert!(read(Ok(r#"[{"sha":"../../user"}]"#.into()), pulls(), none()).is_err());
        assert_eq!(asked.lock().unwrap().len(), 2, "a name that is no commit is not asked for");
    }

    #[test]
    fn a_completed_rerun_cannot_use_an_old_optional_failure_to_mask_a_new_build_failure() {
        use crate::issue_pipeline::gate::{self, tests::merge_verdict, Facts, Gate, StopReason, Wait};
        // Both attempts have the same head, suite, child count and failed
        // aggregate. Only the attempt identity and/or child results change.
        for change in ["attempt", "children", "both", "lag_ids", "lag_results", "unverifiable_provider"] {
            for retry in [false, true] {
                let mut workflow_reads = 0;
                let mut child_reads = 0;
                let pr = pr_snapshot_with(Path::new("/repo"), 7, |_, args| {
                    if args[0] != "api" { return Ok(OPEN_PR.into()); }
                    let key = validation_key(args[1]);
                    let records = match key {
                        "workflow_runs" => {
                            workflow_reads += 1;
                            let attempt = if retry || change.starts_with("lag_") || (workflow_reads > 1 && change != "children") { 2 } else { 1 };
                            if change == "unverifiable_provider" { vec![] } else { vec![serde_json::json!({"id":10,"check_suite_id":10,"run_attempt":attempt,"name":"CI",
                                "head_sha":"1111111111111111111111111111111111111111","status":"completed","conclusion":"failure"})] }
                        }
                        "check_suites" => vec![serde_json::json!({"id":10,"latest_check_runs_count":2,
                            "head_sha":"1111111111111111111111111111111111111111","status":"completed","conclusion":"failure"})],
                        "check_runs" => {
                            child_reads += 1;
                            let build = if retry || (child_reads > 1 && matches!(change, "children" | "both")) { "failure" } else { "success" };
                            ["build", "optional"].iter().enumerate().map(|(i, name)| serde_json::json!({
                                "id":i+1,"name":name,"head_sha":"1111111111111111111111111111111111111111",
                                "check_suite":{"id":10},"status":"completed","conclusion":if i == 0 { build } else { "failure" }
                            })).collect()
                        }
                        "jobs" => ["build", "optional"].iter().enumerate().map(|(i, name)| serde_json::json!({
                            "id":i+1,"run_id":10,"name":name,"head_sha":"1111111111111111111111111111111111111111",
                            "status":"completed","conclusion":if i == 0 && !retry && !change.starts_with("lag_") { "success" } else { "failure" },
                            "check_run_url":format!("https://api.github.com/repos/acme/widgets/check-runs/{}", if change == "lag_ids" && !retry { i+101 } else { i+1 })
                        })).collect(),
                        _ => vec![],
                    };
                    Ok(serde_json::json!([{"total_count":records.len(),key:records}]).to_string())
                }, |_, _| Ok(output(true, "[]", ""))).unwrap();
                let verdict = merge_verdict(&pr.head_sha);
                let result = gate::decide(&Facts { auto_merge:true, require_person:false, cloud:false, verdict:Some(&verdict), pr:&pr,
                    security_areas:&[], protected:&[], ignored_checks:&["optional".into()], allow_no_ci:false, checks_vouched:false });
                if retry {
                    assert_eq!(result, Gate::NeedsYou(StopReason::ChecksFailed { names: vec!["build".into()] }), "{change}");
                } else if change == "unverifiable_provider" {
                    assert!(matches!(result, Gate::NeedsYou(StopReason::ChecksFailed { .. })), "{result:?}");
                } else {
                    assert!(matches!(result, Gate::Wait(Wait::Checks(_))), "{change}: {result:?}");
                }
            }
        }
    }

    #[test]
    fn workflow_api_errors_and_unknown_payloads_never_become_validation() {
        for message in ["Resource not accessible by integration", "HTTP 502: Bad Gateway"] {
            let result = pr_snapshot_with(Path::new("/repo"), 7, |_, args| {
                if args[0] == "api" && args[1].contains("actions/runs") { bail!("{message}"); }
                Ok(if args[0] == "api" { snapshot_validation(args) } else { OPEN_PR.into() })
            }, |_, _| Ok(output(true, "[]", "")));
            if not_permitted(message) {
                let pr = result.unwrap();
                assert!(pr.checks_unread);
                assert!(pr.validation.is_none());
            } else {
                assert!(result.is_err());
            }
        }
        assert_eq!(validation_state(&serde_json::json!({"status":"success","conclusion":"success"})).unwrap(), "pending");
        assert!(parse_required_checks(&output(true, r#"[{"name":null}]"#, "")).is_err());
    }

    #[test]
    fn a_head_moving_during_evidence_collection_does_not_inherit_validation() {
        let mut views = 0;
        let pr = pr_snapshot_with(Path::new("/repo"), 7, |_, args| {
            if args[0] == "api" { return Ok(snapshot_validation(args)); }
            views += 1;
            Ok(if views == 1 { OPEN_PR.into() } else { OPEN_PR.replace("1111111111111111111111111111111111111111", "2222222222222222222222222222222222222222") })
        }, |_, _| Ok(output(true, "[]", ""))).unwrap();
        assert_eq!(pr.head_sha, "2222222222222222222222222222222222222222");
        assert_eq!(pr.validation, None);
    }

    #[test]
    fn a_snapshot_binds_the_checks_to_the_head_commit_and_asks_what_is_required() {
        let cwd = Path::new("/repo");
        let snapshot = pr_snapshot_with(
            cwd,
            7,
            |_, args| {
                if args[0] == "api" { return Ok(snapshot_validation(args)); }
                if args[4] == "headRefOid" { return Ok(OPEN_PR.into()); }
                assert_eq!(&args[..3], ["pr", "view", "7"]);
                assert!(args[4].contains("headRefOid") && args[4].contains("mergeStateStatus") && args[4].contains("statusCheckRollup"));
                Ok(OPEN_PR.into())
            },
            |_, args| {
                assert_eq!(args, ["pr", "checks", "7", "--required", "--json", "name"]);
                Ok(output(false, r#"[{"name":"build"}]"#, ""))
            },
        )
        .unwrap();
        assert_eq!(snapshot.head_sha, "1111111111111111111111111111111111111111");
        assert_eq!(snapshot.merge_state, "UNSTABLE");
        assert_eq!(snapshot.checks.len(), 2);
        assert_eq!(snapshot.checks[1].state, "in_progress");
        assert_eq!(snapshot.required_checks, Some(vec!["build".to_string()]));
        assert_eq!((snapshot.base.as_str(), snapshot.head.as_str()), ("main", "raccoon/x"));

        // A merged pull request is not asked about checks nobody will wait for.
        let merged = pr_snapshot_with(cwd, 7, |_, _| Ok(OPEN_PR.replace("\"OPEN\"", "\"MERGED\"")), |_, _| panic!("no checks call for a merged pull request")).unwrap();
        assert_eq!(merged.state, "MERGED");
        // No head commit, no snapshot: nothing can be pinned to it.
        assert!(pr_snapshot_with(cwd, 7, |_, _| Ok(r#"{"number":7,"state":"OPEN"}"#.into()), |_, _| Ok(output(true, "[]", ""))).is_err());
    }

    #[test]
    fn a_token_that_may_not_read_the_checks_still_reads_the_pull_request_and_says_its_checks_are_unread() {
        let cwd = Path::new("/repo");
        let refused = "GraphQL: Resource not accessible by integration (repository.pullRequest.statusCheckRollup)";
        let mut asked = Vec::new();
        let snapshot = pr_snapshot_with(
            cwd,
            7,
            |_, args| {
                asked.push(args[4].to_string());
                if args[4].contains("statusCheckRollup") { bail!("{refused}") } else { Ok(OPEN_PR.into()) }
            },
            |_, _| panic!("checks that cannot be read are not asked about again"),
        )
        .unwrap();
        assert!(snapshot.checks_unread);
        assert!(!asked[1].contains("statusCheckRollup") && asked[1].contains("headRefOid") && asked[1].contains("mergeStateStatus"));
        assert!(asked.iter().all(|fields| fields.contains("headRepositoryOwner") && fields.contains("headRepository")));
        assert_eq!((snapshot.head_sha.as_str(), snapshot.mergeable.as_str(), snapshot.required_checks.clone()), ("1111111111111111111111111111111111111111", "MERGEABLE", None));
        // The required checks alone refused: the checks read are not taken for the whole story.
        let partly = pr_snapshot_with(cwd, 7, |_, _| Ok(OPEN_PR.into()), |_, _| Ok(output(false, "", refused))).unwrap();
        assert!(partly.checks_unread && partly.checks.is_empty());
        // Any other failure is a failure.
        assert!(pr_snapshot_with(cwd, 7, |_, _| bail!("HTTP 502: Bad Gateway"), |_, _| Ok(output(true, "[]", ""))).is_err());
        assert!(!pr_snapshot_with(cwd, 7, |_, args| Ok(if args[0] == "api" { snapshot_validation(args) } else { OPEN_PR.into() }), |_, _| Ok(output(true, "[]", ""))).unwrap().checks_unread);
    }

    #[test]
    fn the_open_pull_request_of_a_branch_is_this_repositorys_and_asks_for_no_checks() {
        let found = open_pr_for_branch_with(Path::new("/repo"), "raccoon/x", |_, args| {
            assert_eq!(args, ["pr", "list", "--head", "raccoon/x", "--state", "open", "--json", "number,isCrossRepository,headRepository,headRepositoryOwner", "--limit", "100"]);
            Ok(r#"[{"number":9,"isCrossRepository":true},{"number":7,"isCrossRepository":false}]"#.into())
        });
        assert_eq!(found.unwrap(), Some(7));
        assert_eq!(open_pr_for_branch_with(Path::new("/repo"), "b", |_, _| Ok("[]".into())).unwrap(), None);
    }

    #[test]
    fn open_pr_lookup_accepts_our_fork_but_not_unrelated_forks_with_the_same_branch() {
        let _home = crate::store::temp_home();
        let cwd = crate::store::root().unwrap();
        crate::git::run(&cwd, &["init", "-q"]).unwrap();
        crate::git::run(&cwd, &["remote", "add", "origin", "https://github.com/acme/widgets.git"]).unwrap();
        crate::git::run(&cwd, &["remote", "add", "fork", "git@github-work:me/widgets.git"]).unwrap();
        crate::git::run(&cwd, &["config", "branch.feature.remote", "fork"]).unwrap();
        let listed = serde_json::json!([
            {"number":9,"isCrossRepository":true,"headRepositoryOwner":{"login":"Me"},"headRepository":{"name":"Widgets"}},
            {"number":10,"isCrossRepository":true,"headRepositoryOwner":{"login":"someone"},"headRepository":{"name":"widgets"}},
            {"number":11,"isCrossRepository":true,"headRepositoryOwner":{"login":"me"},"headRepository":{"name":"other"}},
            {"number":12,"isCrossRepository":true}
        ]).to_string();
        assert_eq!(open_pr_for_branch_with(&cwd, "feature", |_, _| Ok(listed.clone())).unwrap(), Some(9));
        // An unrelated branch does not inherit the configured fork push remote.
        assert_eq!(open_pr_for_branch_with(&cwd, "other", |_, _| Ok(listed.clone())).unwrap(), None);
        // A checkout with the fork as origin works without a separate push remote.
        crate::git::run(&cwd, &["remote", "set-url", "origin", "https://github.com/me/widgets.git"]).unwrap();
        assert_eq!(open_pr_for_branch_with(&cwd, "other", |_, _| Ok(listed.clone())).unwrap(), Some(9));
    }

    #[test]
    fn a_pinned_merge_passes_the_commit_and_reads_the_result_from_the_pull_request() {
        let cwd = Path::new("/repo");
        let head = "1111111111111111111111111111111111111111";
        let next = "2222222222222222222222222222222222222222";
        let at = |state: &str, sha: &str| -> Result<PrSnapshot> {
            let mut snapshot = parse_snapshot(&serde_json::from_str(OPEN_PR).unwrap());
            snapshot.state = state.into();
            snapshot.head_sha = sha.into();
            Ok(snapshot)
        };
        let merged = merge_pr_at_with(
            cwd,
            7,
            "squash",
            head,
            |_, args| {
                assert_eq!(args, ["pr", "merge", "7", "--squash", "--match-head-commit", head]);
                assert!(!args.contains(&"--admin") && !args.contains(&"--auto"));
                Ok(output(true, "", ""))
            },
            |_, _| at("MERGED", head),
        )
        .unwrap();
        assert_eq!(merged, PinnedMerge::Merged);
        // The head moved between the decision and the merge: GitHub refuses, and it is said as that.
        let moved = merge_pr_at_with(cwd, 7, "merge", head, |_, _| Ok(output(false, "", "Head branch was modified. Review and try the merge again.")), |_, _| at("OPEN", next)).unwrap();
        assert_eq!(moved, PinnedMerge::HeadMoved { head: next.into() });
        // Branch protection refusing is GitHub's to explain.
        let refused = merge_pr_at_with(cwd, 7, "merge", head, |_, _| Ok(output(false, "", "Pull request is not mergeable: the base branch policy prohibits the merge.")), |_, _| at("OPEN", head)).unwrap();
        assert_eq!(refused, PinnedMerge::Refused("Pull request is not mergeable: the base branch policy prohibits the merge.".into()));
        // A failure report after the merge went through is still a merge.
        assert_eq!(merge_pr_at_with(cwd, 7, "merge", head, |_, _| Ok(output(false, "", "timeout")), |_, _| at("MERGED", head)).unwrap(), PinnedMerge::Merged);
        // A merge queue takes the request and merges later.
        assert_eq!(merge_pr_at_with(cwd, 7, "merge", head, |_, _| Ok(output(true, "", "")), |_, _| at("OPEN", head)).unwrap(), PinnedMerge::Accepted);
        // Taken, and not readable back: still taken, for the next look to settle.
        assert_eq!(merge_pr_at_with(cwd, 7, "merge", head, |_, _| Ok(output(true, "", "")), |_, _| bail!("HTTP 502")).unwrap(), PinnedMerge::Accepted);
    }

    #[test]
    fn a_pull_request_named_by_its_link_is_asked_for_in_its_own_repository() {
        assert_eq!(pr_url_parts("https://github.com/acme/widgets/pull/433"), Some(("acme/widgets".into(), 433)));
        assert_eq!(pr_url_parts("https://github.com/acme/my.repo_2/pull/7/\n"), Some(("acme/my.repo_2".into(), 7)));
        for not_one in ["https://github.com/acme/widgets/issues/433", "https://github.com/acme/widgets/pull/433/files", "https://gitlab.com/acme/widgets/pull/1", "https://github.com/acme/widgets/pull/x", "https://github.com/acme/wid gets/pull/1", ""] {
            assert_eq!(pr_url_parts(not_one), None, "{not_one:?}");
        }
        // The repository goes after the arguments, so every call names it.
        assert_eq!(in_repo(&["pr", "merge", "7", "--merge", "--match-head-commit", "abc1234"], "acme/widgets"), ["pr", "merge", "7", "--merge", "--match-head-commit", "abc1234", "--repo", "acme/widgets"]);
        assert_eq!(in_repo(&["pr", "checks", "7", "--required", "--json", "name"], "acme/widgets"), ["pr", "checks", "7", "--required", "--json", "name", "--repo", "acme/widgets"]);
    }

    #[test]
    fn the_pull_requests_of_many_branches_are_asked_for_in_one_request() {
        let query = branch_prs_query(2);
        assert!(query.starts_with("query($owner:String!,$name:String!,$b0:String!,$b1:String!){repository(owner:$owner,name:$name){b0:pullRequests(headRefName:$b0,"), "{query}");
        assert!(query.contains("b1:pullRequests(headRefName:$b1,") && query.contains("headRefOid") && query.ends_with("}}"), "{query}");

        let branches = ["raccoon/merged".to_string(), "raccoon/none".to_string(), "raccoon/reopened".to_string(), "raccoon/forked".to_string()];
        let pr = |number: u64, state: &str, fork: bool| serde_json::json!({ "number": number, "title": "T", "url": format!("https://github.com/o/r/pull/{number}"), "state": state, "isCrossRepository": fork, "headRefOid": format!("{number:040x}"), "baseRefName": "main" });
        let out = serde_json::json!({ "data": { "repository": {
            "b0": { "nodes": [pr(9, "MERGED", false), pr(4, "CLOSED", false)] },
            "b1": { "nodes": [] },
            // A newer open one speaks for the branch, whatever merged before it.
            "b2": { "nodes": [pr(12, "MERGED", false), pr(11, "OPEN", false)] },
            // A fork's branch of the same name is not this branch.
            "b3": { "nodes": [pr(20, "MERGED", true)] },
            "r0": { "nodes": [] }, "r1": { "nodes": [] }, "r2": { "nodes": [] }, "r3": { "nodes": [] },
        } } })
        .to_string();
        let found = parse_branch_prs(&out, &branches).unwrap();
        assert_eq!(found.len(), 2);
        let merged = &found["raccoon/merged"];
        assert_eq!((merged.number, merged.state.as_str(), merged.head.as_str(), merged.base.as_str()), (9, "MERGED", format!("{:040x}", 9).as_str(), "main"));
        assert_eq!((found["raccoon/reopened"].number, found["raccoon/reopened"].state.as_str()), (11, "OPEN"));

        // No repository, or no answer for a branch, is not "no pull request".
        assert!(parse_branch_prs(r#"{"data":{"repository":null}}"#, &branches).is_err());
        assert!(parse_branch_prs(r#"{"data":{"repository":{"b0":{"nodes":[]}}}}"#, &branches).is_err());
    }

    #[test]
    fn a_branch_pull_request_says_which_issues_it_closes() {
        let query = branch_pr_issues_query(1);
        assert!(query.contains("b0:pullRequests(headRefName:$b0,") && query.contains("closingIssuesReferences(first:10){nodes{number repository{nameWithOwner}}}"), "{query}");
        let branches = ["raccoon/441-work".to_string(), "raccoon/none".to_string()];
        let out = serde_json::json!({ "data": { "repository": {
            "b0": { "nodes": [
                { "number": 3, "state": "CLOSED", "isCrossRepository": false, "title": "Old", "body": "", "closingIssuesReferences": { "nodes": [] } },
                { "number": 5, "state": "OPEN", "isCrossRepository": false, "title": "Work status (ENG-42)", "body": "Fixes #441", "closingIssuesReferences": { "nodes": [{ "number": 441, "repository": { "nameWithOwner": "acme/widgets" } }] } },
            ] },
            "b1": { "nodes": [] },
        } } })
        .to_string();
        let found = parse_branch_pr_issues(&out, &branches).unwrap();
        assert_eq!(found.len(), 1);
        let pr = &found["raccoon/441-work"];
        assert_eq!((pr.state.as_str(), pr.title.as_str(), pr.closes.clone()), ("OPEN", "Work status (ENG-42)", vec![("acme/widgets".to_string(), 441)]));
        assert!(parse_branch_pr_issues(r#"{"data":{"repository":null}}"#, &branches).is_err());
    }

    #[test]
    fn the_repository_and_its_head_branch_setting_are_read_from_what_github_says() {
        let repo = parse_repo_ref(r#"{"name":"app","owner":{"id":"x","login":"acme"},"url":"https://github.example.com/acme/app"}"#).unwrap();
        assert_eq!(repo, RepoRef { host: "github.example.com".into(), owner: "acme".into(), name: "app".into() });
        assert!(parse_repo_ref(r#"{"name":"app","owner":{},"url":""}"#).is_err());

        let on = parse_head_branch_setting(r#"{"full_name":"acme/app","delete_branch_on_merge":true,"permissions":{"admin":true}}"#).unwrap();
        assert_eq!(on, HeadBranchSetting { repository: "acme/app".into(), enabled: Some(true), admin: true });
        // GitHub leaves the setting out for a reader who may not see it.
        let hidden = parse_head_branch_setting(r#"{"full_name":"acme/app","permissions":{"admin":false,"push":true}}"#).unwrap();
        assert_eq!((hidden.enabled, hidden.admin), (None, false));
    }

    #[test]
    fn parses_rollup_shapes() {
        let v: Value = serde_json::json!({
            "number": 7, "title": "T", "url": "u", "state": "OPEN", "isDraft": false,
            "baseRefName": "main", "headRefName": "raccoon/x", "additions": 3, "deletions": 1,
            "mergeable": "MERGEABLE", "reviewDecision": "",
            "statusCheckRollup": [
                {"__typename": "CheckRun", "name": "build", "status": "COMPLETED", "conclusion": "SUCCESS"},
                {"__typename": "CheckRun", "name": "lint", "status": "IN_PROGRESS", "conclusion": ""},
                {"__typename": "StatusContext", "context": "ci/cla", "state": "PENDING"}
            ],
            "body": "", "author": {"login": "me"}
        });
        let pr = parse_pr(&v);
        assert_eq!(pr.checks.len(), 3);
        assert_eq!(pr.checks[0].state, "success");
        assert_eq!(pr.checks[1].state, "in_progress");
        assert_eq!(pr.checks[2].name, "ci/cla");
        assert_eq!(pr.checks[2].state, "pending");
        assert!(pr.review_decision.is_none());
    }
}

/// Compiled from src/lib/repo.ts, also used by the system-browser fallback.
pub const REPO_URL: &str = env!("TERMINALX_REPO_URL");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StarStatus { Starred, NotStarred, Unknown }

fn star_query() -> String {
    let slug = REPO_URL.strip_prefix("https://github.com/").expect("GitHub homepage");
    let (owner, name) = slug.split_once('/').expect("owner/repository");
    format!("query={{repository(owner:{},name:{}){{viewerHasStarred}}}}", serde_json::json!(owner), serde_json::json!(name))
}

fn parse_star_status(success: bool, output: &[u8]) -> StarStatus {
    if !success { return StarStatus::Unknown; }
    let Ok(value) = serde_json::from_slice::<Value>(output) else { return StarStatus::Unknown; };
    if value.get("errors").is_some() { return StarStatus::Unknown; }
    match value["data"]["repository"]["viewerHasStarred"].as_bool() {
        Some(true) => StarStatus::Starred,
        Some(false) => StarStatus::NotStarred,
        None => StarStatus::Unknown,
    }
}

async fn star_request(mut command: Command, args: &[&str]) -> Option<std::process::Output> {
    let ticket = crate::github_process::ticket();
    command.args(args);
    tokio::task::spawn_blocking(move || output_admitted(command, std::time::Duration::from_secs(15), ticket)).await.ok()?.ok()
}

pub async fn star_status() -> StarStatus {
    let Ok(command) = gh() else { return StarStatus::Unknown; };
    star_status_with(command).await
}

async fn star_status_with(command: Command) -> StarStatus {
    let query = star_query();
    // Pin github.com even when the user's gh default host is an enterprise host.
    match star_request(command, &["api", "--hostname", "github.com", "graphql", "-f", &query]).await {
        Some(out) => parse_star_status(out.status.success(), &out.stdout),
        None => StarStatus::Unknown,
    }
}

pub async fn star_repository() -> bool {
    let Ok(command) = gh() else { return false; };
    star_repository_with(command).await
}

async fn star_repository_with(command: Command) -> bool {
    let endpoint = format!("user/starred/{}", REPO_URL.strip_prefix("https://github.com/").expect("GitHub homepage"));
    star_request(command, &["api", "--hostname", "github.com", "--method", "PUT", &endpoint]).await.is_some_and(|out| out.status.success())
}

#[cfg(test)]
mod star_tests {
    use super::*;

    #[test]
    fn star_lookup_keeps_explicit_false_separate_from_errors() {
        for (success, response, expected) in [
            (true, r#"{"data":{"repository":{"viewerHasStarred":true}}}"#, StarStatus::Starred),
            (true, r#"{"data":{"repository":{"viewerHasStarred":false}}}"#, StarStatus::NotStarred),
            (true, r#"{"data":{"repository":null}}"#, StarStatus::Unknown),
            (true, r#"{"errors":[{"message":"denied"}],"data":{"repository":{"viewerHasStarred":false}}}"#, StarStatus::Unknown),
            (false, r#"{"data":{"repository":{"viewerHasStarred":false}}}"#, StarStatus::Unknown),
            (true, "garbage", StarStatus::Unknown),
            (false, "HTTP 404", StarStatus::Unknown),
        ] { assert_eq!(parse_star_status(success, response.as_bytes()), expected); }
    }

    #[cfg(unix)]
    fn process(script: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script, "star-test"]);
        command
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn star_cli_boundary_pins_host_repository_and_method() {
        assert_eq!(REPO_URL, "https://github.com/terminalx-ai/terminalx");
        let command = process(r#"
            test "$1" = api && test "$2" = --hostname && test "$3" = github.com &&
            test "$4" = graphql && test "$5" = -f &&
            test "$6" = 'query={repository(owner:"terminalx-ai",name:"terminalx"){viewerHasStarred}}' || exit 1
            printf '%s' '{"data":{"repository":{"viewerHasStarred":false}}}'
        "#);
        assert_eq!(star_status_with(command).await, StarStatus::NotStarred);
        let command = process(r#"
            test "$1" = api && test "$2" = --hostname && test "$3" = github.com &&
            test "$4" = --method && test "$5" = PUT && test "$6" = user/starred/terminalx-ai/terminalx
        "#);
        assert!(star_repository_with(command).await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn missing_process_authentication_and_mutation_errors_are_recoverable() {
        assert_eq!(star_status_with(Command::new("/nonexistent/gh")).await, StarStatus::Unknown);
        assert_eq!(star_status_with(process("exit 4")).await, StarStatus::Unknown);
        assert!(!star_repository_with(process("exit 1")).await);
        assert!(!star_repository_with(Command::new("/nonexistent/gh")).await);
    }
}

#[path = "github_row_status.rs"]
pub(crate) mod rows;
/// Exact numbers include closed/merged PRs; text searches titles and author logins.
pub fn search_prs(cwd: &Path, query: &str) -> Result<Vec<PullRequest>> {
    let _request = crate::github_process::scope();
    search_prs_with(cwd, query, run)
}

/// `search_prs` with the `gh` runner given: a workspace runtime runs its own
/// (`remote::git`), so the composer's `#` list names the workspace's pull
/// requests (#1329).
pub(crate) fn search_prs_with(cwd: &Path, query: &str, mut run: impl FnMut(&Path, &[&str]) -> Result<String>) -> Result<Vec<PullRequest>> {
    // The fork a head is on, for the row that says where it comes from.
    let fields = format!("{FIELDS},isCrossRepository,headRepository,headRepositoryOwner");
    let fields = fields.as_str();
    let query = query.trim().trim_start_matches('#');
    if !query.is_empty() && query.bytes().all(|b| b.is_ascii_digit()) {
        let number = query.parse::<u64>()?;
        if number == 0 { return Ok(vec![]); }
        let out = match run(cwd, &["pr", "view", &number.to_string(), "--json", fields]) {
            Ok(out) => out,
            Err(error) if error.to_string().contains("Could not resolve to a PullRequest") || error.to_string().contains("no pull requests found") => return Ok(vec![]),
            Err(error) => return Err(error),
        };
        return Ok(vec![parse_pr(&serde_json::from_str(&out)?)]);
    }
    let search = format!("\"{}\" in:title", query.replace(['"', '\\'], " "));
    let mut args = vec!["pr", "list", "--state", "open", "--limit", "30", "--json", fields];
    if !query.is_empty() { args.extend(["--search", &search]); }
    let mut records: Vec<Value> = serde_json::from_str(&run(cwd, &args)?)?;
    let author = query.trim_start_matches('@');
    if !author.is_empty() && author.len() <= 39 && author.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        let authored: Vec<Value> = serde_json::from_str(&run(cwd, &["pr", "list", "--state", "open", "--limit", "30", "--json", fields, "--author", author])?)?;
        records.extend(authored);
    }
    let mut seen = BTreeSet::new();
    Ok(records.iter().map(parse_pr).filter(|pr| pr.number > 0 && seen.insert(pr.number)).take(60).collect())
}

/// The repository's open pull requests, for "Link pull request…" (PRO-294).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPrs {
    /// `owner/name`, as the dialog names it.
    pub repository: String,
    /// Every open pull request, including those past `prs`.
    pub total: u64,
    pub prs: Vec<OpenPr>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPr {
    #[serde(flatten)]
    pub pr: PullRequest,
    /// The head as GitHub writes it: `owner:branch` from a fork, else the branch.
    pub head_label: String,
}

/// The most rows the dialog lists; its search filters these as the reader types.
const OPEN_PR_LIMIT: usize = 100;

pub fn open_prs(cwd: &Path) -> Result<OpenPrs> {
    let _request = crate::github_process::scope();
    open_prs_with(cwd, run)
}

fn open_prs_with(cwd: &Path, mut run: impl FnMut(&Path, &[&str]) -> Result<String>) -> Result<OpenPrs> {
    let repo: Value = serde_json::from_str(&run(cwd, &["repo", "view", "--json", "nameWithOwner,url"])?)?;
    let repository = repo["nameWithOwner"].as_str().filter(|name| name.contains('/')).context("GitHub did not name this repository")?.to_string();
    let limit = OPEN_PR_LIMIT.to_string();
    let fields = format!("{FIELDS},isCrossRepository,headRepositoryOwner");
    let records: Vec<Value> = serde_json::from_str(&run(cwd, &["pr", "list", "--state", "open", "--limit", &limit, "--json", &fields])?)?;
    let prs: Vec<OpenPr> = records.iter().map(|record| {
        let pr = parse_pr(record);
        let owner = record["headRepositoryOwner"]["login"].as_str().filter(|_| record["isCrossRepository"].as_bool() == Some(true));
        OpenPr { head_label: owner.map_or_else(|| pr.head.clone(), |owner| format!("{owner}:{}", pr.head)), pr }
    }).filter(|row| row.pr.number > 0).collect();
    // Only a full page can be short of the real count.
    let total = if records.len() < OPEN_PR_LIMIT { prs.len() as u64 } else {
        let host = repo["url"].as_str().and_then(|url| url::Url::parse(url).ok()).and_then(|url| url.host_str().map(String::from)).unwrap_or_else(|| "github.com".into());
        let (owner, name) = repository.split_once('/').unwrap();
        let (owner, name) = (format!("owner={owner}"), format!("name={name}"));
        let out: Value = serde_json::from_str(&run(cwd, &["api", "graphql", "--hostname", &host, "-F", &owner, "-F", &name, "-f",
            "query=query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN){totalCount}}}"])?)?;
        out["data"]["repository"]["pullRequests"]["totalCount"].as_u64().unwrap_or(prs.len() as u64).max(prs.len() as u64)
    };
    Ok(OpenPrs { repository, total, prs })
}

/// gh resolves both same-repository and fork heads. No force, and no main checkout is touched.
/// Without `hooks`, no Git hook runs in it.
pub(crate) fn checkout_pr_hooks(cwd: &Path, number: u64, branch: &str, hooks: bool) -> Result<()> {
    let _request = crate::github_process::scope();
    checkout_pr_with(cwd, number, branch, |cwd, args| {
        let mut command = gh()?;
        let skip_hooks = !hooks || crate::git::is_only_git_lfs_hook(cwd, "post-checkout");
        crate::git::apply_no_lfs_smudge_env(&mut command, skip_hooks);
        command.current_dir(cwd).args(args);
        let output = crate::github_process::git_host_output(command, cwd, GH_TIMEOUT)?;
        if !output.status.success() { bail!("{}", String::from_utf8_lossy(&output.stderr).trim()); }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    })
}

fn checkout_pr_with(cwd: &Path, number: u64, branch: &str, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<()> {
    if number == 0 || branch.starts_with('-') || branch.is_empty() { bail!("Invalid pull request checkout"); }
    run(cwd, &["pr", "checkout", &number.to_string(), "--branch", branch])?;
    Ok(())
}

fn pr_markdown(value: &Value) -> String {
    let pr = parse_pr(value);
    let mut text = format!("# #{} {}\n\n{}\n\nState: {}{}\nAuthor: {}\nHead: {} → {}\n\n## Body\n\n{}\n\n## Diff stat\n\n{} files changed, +{} / -{}\n", pr.number, pr.title, pr.url, pr.state, if pr.is_draft { " (draft)" } else { "" }, pr.author, pr.head, pr.base, pr.body, value["changedFiles"].as_u64().unwrap_or(0), pr.additions, pr.deletions);
    if let Some(files) = value["files"].as_array() {
        for file in files {
            text.push_str(&format!("\n- {}: +{} / -{}", file["path"].as_str().unwrap_or(""), file["additions"].as_u64().unwrap_or(0), file["deletions"].as_u64().unwrap_or(0)));
        }
    }
    text.push('\n');
    text
}

/// Store outside the checkout so a first prompt can refer to it from its future worktree too.
pub fn attach_pr(cwd: &Path, number: u64) -> Result<String> {
    let _request = crate::github_process::scope();
    attach_pr_with(cwd, number, run)
}

/// The context file a `#` mention attaches: the pull request's title,
/// description and changed files, as Markdown. A workspace runtime reads it
/// with its own `gh` (#1329); this computer's is in [`attach_pr`].
pub(crate) fn pr_context_with(cwd: &Path, number: u64, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<String> {
    if number == 0 { bail!("Invalid pull request number"); }
    let fields = format!("{FIELDS},files,changedFiles");
    let value = serde_json::from_str(&run(cwd, &["pr", "view", &number.to_string(), "--json", &fields])?)?;
    Ok(pr_markdown(&value))
}

const PR_ATTACHMENT_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(7 * 24 * 60 * 60);

fn prune_aged_pr_attachments(dir: &Path, max_age: std::time::Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let now = std::time::SystemTime::now();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if !name.starts_with("pr-") || !name.ends_with(".md") { continue; }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() { continue; }
        let expired = meta.modified().ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > max_age);
        if expired && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn attach_pr_with(cwd: &Path, number: u64, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<String> {
    let text = pr_context_with(cwd, number, run)?;
    let dir = crate::store::root()?.join("pr-attachments");
    std::fs::create_dir_all(&dir)?;
    let _ = prune_aged_pr_attachments(&dir, PR_ATTACHMENT_MAX_AGE);
    let path = dir.join(format!("pr-{number}-{}.md", uuid::Uuid::now_v7()));
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)] {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&path)?.write_all(text.as_bytes())?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod start_from_tests {
    use super::*;

    fn open_record(number: u64, head: &str, fork: Option<&str>, draft: bool, checks: Value) -> Value {
        serde_json::json!({
            "number": number, "title": format!("PR {number}"), "url": format!("https://github.com/terminalx-ai/terminalx/pull/{number}"),
            "state": "OPEN", "isDraft": draft, "baseRefName": "main", "headRefName": head, "author": { "login": "aisha-k" },
            "statusCheckRollup": checks, "isCrossRepository": fork.is_some(),
            "headRepositoryOwner": { "login": fork.unwrap_or("terminalx-ai") },
        })
    }

    #[test]
    fn a_pull_request_is_the_projects_own_only_on_githubs_word() {
        let from = |more: Value| {
            let mut answer = serde_json::json!({ "number": 12, "title": "Fix", "url": "https://github.com/acme/app/pull/12" });
            answer.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            pr_to_start_with(Path::new("/repo"), 12, |_, args| {
                assert_eq!(args[..4], ["pr", "view", "12", "--json"]);
                assert!(args[4].ends_with(",isCrossRepository,headRepository,headRepositoryOwner"), "{args:?}");
                Ok(answer.to_string())
            }).unwrap().1
        };
        let head = serde_json::json!({ "headRepository": { "name": "app" }, "headRepositoryOwner": { "login": "sam" } });
        let with = |cross: Value| { let mut value = head.clone(); value["isCrossRepository"] = cross; value };
        assert_eq!(from(with(true.into())).as_deref(), Some("sam/app"));
        assert_eq!(from(with(false.into())), None);
        assert_eq!(from(head.clone()).as_deref(), Some("sam/app"), "no answer is not a yes");
        // Its fork was deleted.
        assert_eq!(from(serde_json::json!({ "isCrossRepository": true, "headRepository": null, "headRepositoryOwner": null })).as_deref(), Some(crate::outside_code::SOMEBODY_ELSE));
    }

    #[test]
    fn open_prs_lists_the_repository_with_fork_heads_and_check_states() {
        let mut calls = vec![];
        let listed = open_prs_with(Path::new("/repo"), |cwd, args| {
            assert_eq!(cwd, Path::new("/repo"));
            calls.push(args.join(" "));
            Ok(match args[0] {
                "repo" => r#"{"nameWithOwner":"terminalx-ai/terminalx","url":"https://github.com/terminalx-ai/terminalx"}"#.into(),
                "pr" => serde_json::to_string(&vec![
                    open_record(788, "raccoon/approval-cards-diff", None, false, serde_json::json!([{ "__typename": "CheckRun", "name": "check", "status": "COMPLETED", "conclusion": "SUCCESS" }])),
                    open_record(786, "teams-invite", Some("aisha-k"), false, serde_json::json!([{ "__typename": "CheckRun", "name": "check", "status": "IN_PROGRESS" }])),
                    open_record(783, "raccoon/session-overview", None, true, serde_json::json!([])),
                ]).unwrap(),
                other => panic!("unexpected gh {other}"),
            })
        }).unwrap();
        assert_eq!(calls, [
            "repo view --json nameWithOwner,url".to_string(),
            format!("pr list --state open --limit 100 --json {FIELDS},isCrossRepository,headRepositoryOwner"),
        ], "a short page needs no count query");
        assert_eq!(listed.repository, "terminalx-ai/terminalx");
        assert_eq!(listed.total, 3);
        assert_eq!(listed.prs.iter().map(|row| row.head_label.as_str()).collect::<Vec<_>>(), ["raccoon/approval-cards-diff", "aisha-k:teams-invite", "raccoon/session-overview"]);
        assert_eq!(listed.prs[0].pr.checks[0].state, "success");
        assert_eq!(listed.prs[1].pr.checks[0].state, "in_progress");
        assert!(listed.prs[2].pr.is_draft);
        assert_eq!(listed.prs[0].pr.author, "aisha-k");
        let json = serde_json::to_value(&listed).unwrap();
        assert_eq!(json["prs"][1]["headLabel"], "aisha-k:teams-invite");
        assert_eq!(json["prs"][1]["head"], "teams-invite", "the PR's own fields sit beside the label");
    }

    #[test]
    fn open_prs_counts_past_a_full_page_on_the_repository_host() {
        let page: Vec<Value> = (1..=OPEN_PR_LIMIT as u64).map(|n| open_record(n, "b", None, false, serde_json::json!([]))).collect();
        let listed = open_prs_with(Path::new("/repo"), |_, args| Ok(match args[0] {
            "repo" => r#"{"nameWithOwner":"acme/big","url":"https://ghe.acme.dev/acme/big"}"#.into(),
            "pr" => serde_json::to_string(&page).unwrap(),
            "api" => {
                assert_eq!(&args[..7], ["api", "graphql", "--hostname", "ghe.acme.dev", "-F", "owner=acme", "-F"]);
                assert_eq!(args[7], "name=big");
                assert!(args[9].contains("pullRequests(states:OPEN){totalCount}"), "{}", args[9]);
                r#"{"data":{"repository":{"pullRequests":{"totalCount":412}}}}"#.into()
            }
            other => panic!("unexpected gh {other}"),
        })).unwrap();
        assert_eq!(listed.total, 412);
        assert_eq!(listed.prs.len(), OPEN_PR_LIMIT);
    }

    #[test]
    fn open_prs_passes_on_a_failure_to_reach_github() {
        let error = open_prs_with(Path::new("/repo"), |_, _| bail!("error connecting to api.github.com")).unwrap_err();
        assert!(error.to_string().contains("error connecting to api.github.com"));
        let empty = open_prs_with(Path::new("/repo"), |_, args| Ok(if args[0] == "repo" { r#"{"nameWithOwner":"acme/quiet","url":"https://github.com/acme/quiet"}"#.into() } else { "[]".into() })).unwrap();
        assert_eq!((empty.total, empty.prs.len()), (0, 0));
    }
    // Recorded with gh pr view 12 --json <FIELDS>,files,changedFiles in terminalx-ai/terminalx.
    const PR: &str = include_str!("fixtures/github_pr_12.json");

    #[test]
    fn number_search_reads_the_exact_pr_even_when_it_is_not_open() {
        for query in ["12", "#12", " 12 "] {
            let found = search_prs_with(Path::new("/repo"), query, |cwd, args| {
                assert_eq!(cwd, Path::new("/repo"));
                assert_eq!(args, ["pr", "view", "12", "--json", &format!("{FIELDS},isCrossRepository,headRepository,headRepositoryOwner")]);
                Ok(PR.into())
            }).unwrap();
            assert_eq!(found.len(), 1);
            assert_eq!(found[0].head_repository, None, "a head on the repository itself names no fork");
            assert_eq!(found[0].number, 12);
            assert_eq!(found[0].state, "MERGED");
        }
        assert!(search_prs_with(Path::new("/repo"), "12", |_, _| bail!("HTTP 403")).is_err());
        assert!(search_prs_with(Path::new("/repo"), "12", |_, _| bail!("Could not resolve to a PullRequest with the number of 12")).unwrap().is_empty());
    }

    #[test]
    fn searches_titles_and_authors_and_deduplicates() {
        let mut calls = vec![];
        let found = search_prs_with(Path::new("/repo"), "alice", |_, args| {
            calls.push(args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
            Ok(format!("[{PR}]"))
        }).unwrap();
        assert_eq!(found.len(), 1);
        let fork = r#"[{"number":7,"title":"From a fork","isCrossRepository":true,"headRepositoryOwner":{"login":"alice"},"headRepository":{"name":"app"}}]"#;
        assert_eq!(search_prs_with(Path::new("/repo"), "", |_, _| Ok(fork.into())).unwrap()[0].head_repository.as_deref(), Some("alice/app"));
        assert_eq!(&calls[0][8..], ["--search", "\"alice\" in:title"]);
        assert_eq!(&calls[1][8..], ["--author", "alice"]);
        assert!(search_prs_with(Path::new("/repo"), "", |_, _| Ok("not json".into())).is_err());
    }

    #[test]
    fn attachment_contains_recorded_title_body_state_and_diff_stat() {
        let value: Value = serde_json::from_str(PR).unwrap();
        let text = pr_markdown(&value);
        for key in ["title", "body", "state", "url"] { assert!(text.contains(value[key].as_str().unwrap()), "missing {key}"); }
        assert!(text.contains("## Diff stat"));
        assert!(text.contains(&format!("+{} / -{}", value["additions"], value["deletions"])));
        assert!(text.contains(value["files"][0]["path"].as_str().unwrap()));
    }

    #[test]
    fn selected_prs_are_saved_as_distinct_private_markdown_files() {
        let _home = crate::store::temp_home();
        let save = || attach_pr_with(Path::new("/repo"), 12, |_, args| {
            assert_eq!(args, ["pr", "view", "12", "--json", &format!("{FIELDS},files,changedFiles")]);
            Ok(PR.into())
        }).unwrap();
        let first = save();
        let second = save();
        assert_ne!(first, second);
        assert!(Path::new(&first).is_absolute());
        assert!(first.ends_with(".md"));
        assert_eq!(std::fs::read_to_string(&first).unwrap(), pr_markdown(&serde_json::from_str(PR).unwrap()));
        assert_eq!(std::fs::read_to_string(&second).unwrap(), std::fs::read_to_string(&first).unwrap());
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(first).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn checkout_delegates_fork_resolution_to_gh_without_force() {
        checkout_pr_with(Path::new("/isolated/worktree"), 12, "raccoon/pr-12", |cwd, args| {
            assert_eq!(cwd, Path::new("/isolated/worktree"));
            assert_eq!(args, ["pr", "checkout", "12", "--branch", "raccoon/pr-12"]);
            Ok("Switched to a new branch 'raccoon/pr-12'\n".into())
        }).unwrap();
    }

    #[test]
    fn aged_pr_attachments_are_pruned_while_recent_and_unrelated_files_remain() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("pr-1-old.md");
        let fresh = dir.path().join("pr-2-fresh.md");
        let other = dir.path().join("notes.md");
        std::fs::write(&old, "old").unwrap();
        std::fs::write(&fresh, "fresh").unwrap();
        std::fs::write(&other, "other").unwrap();
        let ten_days_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(10 * 24 * 60 * 60);
        std::fs::File::options().write(true).open(&old).unwrap().set_modified(ten_days_ago).unwrap();
        std::fs::File::options().write(true).open(&other).unwrap().set_modified(ten_days_ago).unwrap();
        let removed = prune_aged_pr_attachments(dir.path(), PR_ATTACHMENT_MAX_AGE);
        assert_eq!(removed, 1);
        assert!(!old.exists());
        assert!(fresh.exists());
        assert!(other.exists());
    }

    #[test]
    fn group_branches_by_repo_batches_worktrees_of_the_same_repository() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let sh = |cwd: &Path, args: &[&str]| {
            assert!(std::process::Command::new("git").args(args).current_dir(cwd).output().unwrap().status.success());
        };
        sh(&repo, &["init", "-q", "-b", "main"]);
        sh(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);
        let wt = dir.path().join("wt-a");
        sh(&repo, &["worktree", "add", "-q", "-b", "feat-a", wt.to_str().unwrap()]);
        let tracked = BTreeSet::from([
            (canonical_path(&repo), "main".to_string()),
            (canonical_path(&wt), "feat-a".to_string()),
            (canonical_path(&repo), "feat-b".to_string()),
        ]);
        let grouped = group_branches_by_repo(tracked);
        assert_eq!(grouped.len(), 1, "worktrees sharing common git dir batch into one repo group");
        assert_eq!(grouped[0].1, vec!["feat-a", "feat-b", "main"]);
    }

    #[test]
    fn repo_merge_methods_parse_squash_only_and_default_from_graphql() {
        let graphql = r#"{
          "data": {
            "repository": {
              "viewerDefaultMergeMethod": "SQUASH",
              "mergeCommitAllowed": false,
              "squashMergeAllowed": true,
              "rebaseMergeAllowed": false,
              "pullRequest": {
                "state": "OPEN",
                "headRefOid": "a91c3e01234567890abcdef1234567890abcdef1",
                "mergeStateStatus": "CLEAN",
                "isMergeQueueEnabled": false,
                "autoMergeRequest": null,
                "mergeQueueEntry": null
              }
            }
          }
        }"#;
        let methods = parse_repo_merge_methods(graphql).unwrap();
        assert_eq!(
            methods,
            conversation::MergeMethods {
                default: Some("SQUASH".into()),
                merge: false,
                squash: true,
                rebase: false,
            }
        );
    }

    #[test]
    fn set_auto_merge_uses_expected_gh_flags() {
        set_auto_merge_with(Path::new("/repo"), "42", true, Some("squash"), |_, args| {
            assert_eq!(args, ["pr", "merge", "42", "--auto", "--squash"]);
            Ok(String::new())
        }).unwrap();
        set_auto_merge_with(Path::new("/repo"), "42", false, None, |_, args| {
            assert_eq!(args, ["pr", "merge", "42", "--disable-auto"]);
            Ok(String::new())
        }).unwrap();
    }
}
