//! GitLab merge requests through the GitLab CLI's `glab api`, which calls
//! GitLab's REST API as the account glab is signed in to. Only the REST
//! responses are read, never the words glab prints for people, so a newer glab
//! cannot change what the panel understands. Every call is pinned to the host
//! and project of the checkout's remote.
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde_json::Value;

use super::{Forge, ForgeKind};
use crate::github::conversation::MergeMethods;
use crate::github::{ConnectionStatus, PrCheck, PullRequest};

/// What a reader is told when `glab` is missing.
pub const GLAB_MISSING: &str = "The GitLab CLI (glab) is not installed or not on PATH. Install the GitLab CLI (glab), then sign in with glab auth login.";
pub const GLAB_SIGN_IN: &str = "Sign in to GitLab with glab auth login.";

#[derive(Debug)]
struct GlabMissing;

impl std::fmt::Display for GlabMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(GLAB_MISSING)
    }
}

impl std::error::Error for GlabMissing {}

fn glab() -> Result<Command> {
    let path = crate::binpath::resolve("glab").ok_or_else(|| anyhow::Error::new(GlabMissing))?;
    let mut command = Command::new(path);
    command.env("PATH", crate::binpath::login_path());
    command.env("GLAB_NO_PROMPT", "1");
    command.env("NO_COLOR", "1");
    Ok(command)
}

/// How long one `glab` call may take, as long as one `gh` call.
const GLAB_TIMEOUT: Duration = crate::github_process::TIMEOUT;
/// The sign-in check is asked often (the project's forge, the panel), so it
/// gives up sooner.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(15);

/// glab ended without success. Only its own words are known of why: GitLab's
/// answer is not read from them.
#[derive(Debug)]
struct Refused(String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "GitLab refused the request: {}", self.0)
    }
}

impl std::error::Error for Refused {}

/// glab did not finish in time.
#[derive(Debug)]
struct NoAnswer(Duration);

impl std::fmt::Display for NoAnswer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "GitLab did not answer within {} seconds.", self.0.as_secs())
    }
}

impl std::error::Error for NoAnswer {}

/// glab's words on one line, trimmed and at most 300 characters long.
fn one_line(text: &str) -> String {
    let words = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match words.char_indices().nth(300) {
        Some((end, _)) => format!("{}…", words[..end].trim_end()),
        None => words,
    }
}

/// A failure of the shared process runner in GitLab's words: its time limit
/// says GitLab did not answer, not GitHub.
fn runner_error(error: anyhow::Error) -> anyhow::Error {
    match error.downcast_ref::<crate::github_process::TimedOut>() {
        Some(timed_out) => anyhow::Error::new(NoAnswer(timed_out.0)),
        None => error,
    }
}

fn run_within(cwd: &Path, args: &[&str], timeout: Duration) -> Result<String> {
    let mut command = glab()?;
    command.current_dir(cwd).args(args);
    let out = crate::github_process::output(command, timeout, None).map_err(runner_error)?;
    if !out.status.success() {
        // Redacted as gh's errors are.
        let said = [&out.stderr, &out.stdout].into_iter().map(|bytes| one_line(&crate::github_pat::redact(&String::from_utf8_lossy(bytes)))).find(|text| !text.is_empty());
        return Err(anyhow::Error::new(Refused(said.unwrap_or_else(|| format!("glab {} failed", args.first().copied().unwrap_or_default())))));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn run(cwd: &Path, args: &[&str]) -> Result<String> {
    run_within(cwd, args, GLAB_TIMEOUT)
}

/// A REST path's query value, encoded.
fn encoded(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

/// The checkout's project on GitLab, from the same remote [`super::kind_for`]
/// classifies: the host every `glab api` call is pinned to, and the project's
/// path there.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Checkout {
    host: String,
    project: String,
}

impl Checkout {
    fn of(cwd: &Path) -> Result<Checkout> {
        let remote = crate::git::remote_url(cwd).context("This checkout has no remote on GitLab.")?;
        Checkout::from_remote(&remote, crate::github::hostname_from_remote(&remote))
    }

    /// `host` is the remote's host as SSH or the URL names it.
    fn from_remote(remote: &str, host: Option<String>) -> Result<Checkout> {
        let host = host.filter(|host| !host.is_empty()).context("Could not tell which GitLab host this checkout's remote is on.")?.to_ascii_lowercase();
        let remote = remote.trim();
        let path = if remote.contains("://") {
            url::Url::parse(remote)?.path().to_string()
        } else {
            remote.split_once(':').map(|(_, path)| path.to_string()).context("Could not read the project from this checkout's remote.")?
        };
        let path = path.trim_matches('/');
        let path = path.strip_suffix(".git").unwrap_or(path);
        let segments: Vec<_> = path.split('/').collect();
        if segments.len() < 2 || !segments.iter().all(|segment| !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))) {
            bail!("Could not read the project from this checkout's remote.");
        }
        Ok(Checkout { host, project: path.to_string() })
    }

    /// The project's REST path: its path, URL-encoded, names it.
    fn api(&self) -> String {
        format!("projects/{}", self.project.split('/').collect::<Vec<_>>().join("%2F"))
    }
}

/// Every JSON value glab printed: one array, or several when it read page
/// after page. Arrays are flattened into their records.
fn records(out: &str) -> Result<Vec<Value>> {
    let mut all = Vec::new();
    for value in serde_json::Deserializer::from_str(out).into_iter::<Value>() {
        match value.context("GitLab returned something other than JSON")? {
            Value::Array(items) => all.extend(items),
            other => all.push(other),
        }
    }
    Ok(all)
}

/// One merge request record, refusing anything that is not one.
fn merge_request(out: &str) -> Result<Value> {
    let value: Value = serde_json::from_str(out.trim()).context("GitLab returned something other than JSON")?;
    if value["iid"].as_u64().is_none() {
        bail!("GitLab did not return a merge request.");
    }
    Ok(value)
}

/// GitLab's merge request in the panel's pull request shape. What only GitHub
/// has (reviews, required checks, the merge queue, sizes) stays empty.
pub(crate) fn parse_merge_request(v: &Value) -> PullRequest {
    let (mergeable, merge_state, merge_blocked_by) = mergeability(v["detailed_merge_status"].as_str());
    PullRequest {
        number: v["iid"].as_u64().unwrap_or(0),
        title: v["title"].as_str().unwrap_or("").into(),
        url: v["web_url"].as_str().unwrap_or("").into(),
        state: match v["state"].as_str() {
            Some("merged") => "MERGED",
            // `locked` reads as closed; what GitLab means by it is not in the
            // documentation this was written from, so it is left as it is.
            Some("closed" | "locked") => "CLOSED",
            _ => "OPEN",
        }
        .into(),
        is_draft: v["draft"].as_bool().unwrap_or(false),
        base: v["target_branch"].as_str().unwrap_or("").into(),
        head: v["source_branch"].as_str().unwrap_or("").into(),
        additions: 0,
        deletions: 0,
        mergeable: mergeable.into(),
        merge_state: merge_state.into(),
        merge_blocked_by,
        // No head commit (`null`) is empty, which the panel and a merge treat
        // as unknown.
        head_sha: v["sha"].as_str().unwrap_or("").into(),
        merge_queue_enabled: None,
        merge_queue_entry: None,
        auto_merge_enabled: v["merge_when_pipeline_succeeds"].as_bool().unwrap_or(false),
        required_checks: None,
        deployments: Vec::new(),
        details_error: None,
        review_decision: None,
        checks: v["head_pipeline"].is_object().then(|| pipeline_check(&v["head_pipeline"])).into_iter().collect(),
        body: v["description"].as_str().unwrap_or("").into(),
        author: v["author"]["username"].as_str().unwrap_or("").into(),
        head_repository: None,
        // GitLab's merge endpoint merges or squashes; a rebase is not offered here.
        merge_methods: Some(MergeMethods { default: None, merge: true, squash: true, rebase: false }),
    }
}

/// `detailed_merge_status` as the panel's mergeable and merge state, and,
/// when something blocks the merge, GitLab's own reason in words.
fn mergeability(status: Option<&str>) -> (&'static str, &'static str, Option<String>) {
    match status {
        Some("mergeable") => ("MERGEABLE", "CLEAN", None),
        Some("conflict") => ("CONFLICTING", "DIRTY", None),
        // Computed in the background: still being worked out.
        None | Some("checking" | "unchecked" | "preparing" | "approvals_syncing") => ("UNKNOWN", "UNKNOWN", None),
        Some(other) => ("UNKNOWN", "BLOCKED", Some(other.replace('_', " "))),
    }
}

/// The merge request's head pipeline as one check, in the states the panel's
/// checks use. A pipeline waiting on a manual job or a schedule is not running:
/// it reads as skipped, so the panel does not wait on it.
fn pipeline_check(pipeline: &Value) -> PrCheck {
    let state = match pipeline["status"].as_str() {
        Some("success") => "success",
        Some("failed" | "canceled") => "failure",
        Some("skipped" | "manual" | "scheduled") => "skipped",
        _ => "pending",
    };
    PrCheck {
        name: "Pipeline".into(),
        state: state.into(),
        url: pipeline["web_url"].as_str().map(String::from),
        actions: None,
        started_at: None,
        completed_at: None,
        summary: None,
        silent: None,
        announced_at: None,
    }
}

/// How many open merge requests of a branch are read one by one for their
/// pipeline and merge status, which only a single merge request's answer has.
const OPEN_READ_IN_FULL: usize = 3;

/// Every merge request from `branch` in this project, open first then newest,
/// as the GitHub panel lists a branch's pull requests in any state. One from a
/// fork (its source project is not its target) is left out, as GitHub's are:
/// its branch is not this checkout's.
fn prs_for_branch_with(cwd: &Path, checkout: &Checkout, branch: &str, mut run: impl FnMut(&Path, &[&str]) -> Result<String>) -> Result<Vec<PullRequest>> {
    let endpoint = format!("{}/merge_requests?source_branch={}&state=all", checkout.api(), encoded(branch));
    let out = run(cwd, &["api", &endpoint, "--hostname", &checkout.host, "--paginate"])?;
    let own = |record: &Value| record["source_branch"].as_str() == Some(branch)
        && record["source_project_id"].as_u64().is_some_and(|source| Some(source) == record["target_project_id"].as_u64());
    let mut prs: Vec<PullRequest> = records(&out)?.iter().filter(|record| own(record)).map(parse_merge_request).collect();
    prs.sort_by(|a, b| (b.state == "OPEN").cmp(&(a.state == "OPEN")).then(b.number.cmp(&a.number)));
    for pr in prs.iter_mut().filter(|pr| pr.state == "OPEN").take(OPEN_READ_IN_FULL) {
        let path = format!("{}/merge_requests/{}", checkout.api(), pr.number);
        match run(cwd, &["api", &path, "--hostname", &checkout.host]).and_then(|out| merge_request(&out)) {
            Ok(full) => *pr = parse_merge_request(&full),
            // Never a merge on partial evidence: the panel says the details are unavailable.
            Err(error) => pr.details_error = Some(format!("{error:#}")),
        }
    }
    Ok(prs)
}

/// The REST path of merge request `number` in the checkout's project. A merge
/// request named by its URL must be on the same host and in the same project.
fn merge_request_path(checkout: &Checkout, number: u64, url: Option<&str>) -> Result<String> {
    if let Some(url) = url {
        let identity = crate::pr_associations::gitlab_identity(url)?;
        if identity.rsplit('/').next().and_then(|n| n.parse::<u64>().ok()) != Some(number) {
            bail!("Merge request number does not match its URL");
        }
        let parsed = url::Url::parse(url)?;
        let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
        let host = parsed.port().map(|port| format!("{host}:{port}")).unwrap_or(host);
        let project = parsed.path().trim_matches('/').split("/-/merge_requests/").next().unwrap_or_default().to_string();
        if host != checkout.host || !project.eq_ignore_ascii_case(&checkout.project) {
            bail!("This merge request belongs to another project.");
        }
    }
    Ok(format!("{}/merge_requests/{number}", checkout.api()))
}

fn pr_details_with(cwd: &Path, checkout: &Checkout, number: u64, url: Option<&str>, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<PullRequest> {
    let path = merge_request_path(checkout, number, url)?;
    Ok(parse_merge_request(&merge_request(&run(cwd, &["api", &path, "--hostname", &checkout.host])?)?))
}

/// What a new merge request is made of.
struct NewMergeRequest<'a> {
    head: &'a str,
    base: &'a str,
    title: &'a str,
    body: &'a str,
    draft: bool,
}

fn create_with(cwd: &Path, checkout: &Checkout, new: NewMergeRequest<'_>, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<String> {
    if new.draft {
        bail!("Draft merge requests cannot be created from here yet. Create it without Draft.");
    }
    let endpoint = format!("{}/merge_requests", checkout.api());
    let (source, target, title, description) = (format!("source_branch={}", new.head), format!("target_branch={}", new.base), format!("title={}", new.title), format!("description={}", new.body));
    let out = run(cwd, &["api", &endpoint, "--hostname", &checkout.host, "-X", "POST", "-f", &source, "-f", &target, "-f", &title, "-f", &description])?;
    let created = merge_request(&out)?;
    let url = created["web_url"].as_str().filter(|url| url.starts_with("https://") || url.starts_with("http://")).context("GitLab did not return the merge request's address")?;
    Ok(url.to_string())
}

/// A refused merge says so, in glab's own words.
fn merge_error(error: anyhow::Error) -> anyhow::Error {
    match error.downcast_ref::<Refused>() {
        Some(Refused(said)) => anyhow!("GitLab did not merge it: {said}"),
        None => error,
    }
}

pub const MERGE_NEEDS_HEAD: &str = "TerminalX merges a GitLab merge request only at a known commit; refresh and try again.";

/// One merge: which merge request, how, and at which commit.
struct MergeRequestMerge<'a> {
    number: u64,
    method: &'a str,
    url: Option<&'a str>,
    head_sha: Option<&'a str>,
}

/// Merge now, only at the head commit the panel read, so a push after it was
/// read is never merged unseen. Without one nothing is merged.
fn merge_with(cwd: &Path, checkout: &Checkout, merge: MergeRequestMerge<'_>, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> Result<()> {
    let squash = match merge.method {
        "merge" => "squash=false",
        "squash" => "squash=true",
        "rebase" => bail!("GitLab merge requests merge or squash from here; rebase is not offered."),
        "queue" => bail!("GitLab merge trains are not offered here."),
        other => bail!("Unknown merge method {other}"),
    };
    let sha = merge.head_sha.map(str::trim).filter(|sha| !sha.is_empty()).context(MERGE_NEEDS_HEAD)?;
    let path = format!("{}/merge", merge_request_path(checkout, merge.number, merge.url)?);
    let sha = format!("sha={sha}");
    let out = run(cwd, &["api", &path, "--hostname", &checkout.host, "-X", "PUT", "-F", squash, "-f", &sha]).map_err(merge_error)?;
    merge_request(&out)?;
    Ok(())
}

/// Whether glab can read GitLab as someone: `glab api user` answering is
/// being signed in. A missing glab and a check that timed out are said apart.
/// It is pinned to the checkout's host; glab sends a token only to a host it
/// is configured for (`GITLAB_TOKEN` only to the host `GITLAB_HOST` or
/// `GITLAB_REPO` names, or to the hosts in its configuration). Settings, with
/// no checkout, asks glab's own default host.
fn connection_status_with(cwd: &Path, host: Option<&str>, run: impl FnOnce(&Path, &[&str]) -> Result<String>) -> ConnectionStatus {
    let status = |state, details: Option<String>, account: Option<String>| ConnectionStatus { state, details, hostname: host.unwrap_or_default().into(), account };
    let mut args = vec!["api", "user"];
    if let Some(host) = host {
        args.extend(["--hostname", host]);
    }
    match run(cwd, &args) {
        Ok(out) => {
            let user: Option<Value> = serde_json::from_str(out.trim()).ok();
            match user.filter(Value::is_object) {
                Some(user) => status("connected", None, user["username"].as_str().filter(|name| !name.is_empty()).map(String::from)),
                None => status("unavailable", Some("GitLab did not say who is signed in.".into()), None),
            }
        }
        Err(error) if error.downcast_ref::<GlabMissing>().is_some() => status("missing", Some(GLAB_MISSING.into()), None),
        Err(error) if error.downcast_ref::<NoAnswer>().is_some() => status("unavailable", Some(format!("{error:#}")), None),
        Err(error) => status("signed_out", Some(format!("{GLAB_SIGN_IN}\n{error:#}")), None),
    }
}

/// Whether glab is installed and signed in for the project at `cwd`.
pub fn signed_in(cwd: &Path) -> bool {
    let _request = crate::github_process::scope();
    let Ok(checkout) = Checkout::of(cwd) else { return false; };
    connection_status_with(cwd, Some(&checkout.host), |cwd, args| run_within(cwd, args, SIGN_IN_TIMEOUT)).state == "connected"
}

/// GitLab through `glab api`, enabled by Settings → Experimental → GitLab.
pub struct GitlabForge;

impl Forge for GitlabForge {
    fn kind(&self) -> ForgeKind {
        ForgeKind::Gitlab
    }

    fn prs_for_branch(&self, cwd: &Path, branch: &str) -> Result<Vec<PullRequest>> {
        let _request = crate::github_process::scope();
        prs_for_branch_with(cwd, &Checkout::of(cwd)?, branch, run)
    }

    fn pr_details(&self, cwd: &Path, number: u64, url: Option<&str>) -> Result<PullRequest> {
        let _request = crate::github_process::scope();
        pr_details_with(cwd, &Checkout::of(cwd)?, number, url, run)
    }

    fn create_pr(&self, cwd: &Path, title: &str, body: &str, base: Option<&str>, draft: bool) -> Result<String> {
        let _request = crate::github_process::scope();
        let checkout = Checkout::of(cwd)?;
        let head = crate::git::current_branch(cwd).context("Check out a branch to open a merge request from.")?;
        let base = base.map(String::from).or_else(|| crate::git::default_branch(cwd)).context("Choose the branch to merge into.")?;
        create_with(cwd, &checkout, NewMergeRequest { head: &head, base: &base, title, body, draft }, run)
    }

    fn merge(&self, cwd: &Path, number: u64, method: &str, url: Option<&str>, head_sha: Option<&str>) -> Result<()> {
        let _request = crate::github_process::scope();
        merge_with(cwd, &Checkout::of(cwd)?, MergeRequestMerge { number, method, url, head_sha }, run)
    }

    fn connection_status(&self, cwd: Option<&Path>) -> Result<ConnectionStatus> {
        let _request = crate::github_process::scope();
        let Some(cwd) = cwd else {
            return Ok(connection_status_with(&std::env::temp_dir(), None, |cwd, args| run_within(cwd, args, SIGN_IN_TIMEOUT)));
        };
        let checkout = Checkout::of(cwd)?;
        Ok(connection_status_with(cwd, Some(&checkout.host), |cwd, args| run_within(cwd, args, SIGN_IN_TIMEOUT)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const ONE: &str = include_str!("../fixtures/gitlab_merge_request.json");
    const LIST: &str = include_str!("../fixtures/gitlab_merge_requests.json");
    const USER: &str = include_str!("../fixtures/gitlab_user.json");
    const HOST: &str = "gitlab.example.com";

    fn one() -> Value {
        serde_json::from_str(ONE).unwrap()
    }

    fn checkout() -> Checkout {
        Checkout { host: HOST.into(), project: "acme/platform/web".into() }
    }

    fn cwd() -> &'static Path {
        Path::new("/repo")
    }

    /// A runner that records what glab was asked and answers `answer`.
    fn recorder(asked: &RefCell<Vec<Vec<String>>>, answer: Result<String, String>) -> impl FnOnce(&Path, &[&str]) -> Result<String> + '_ {
        move |_cwd, args| {
            asked.borrow_mut().push(args.iter().map(|arg| arg.to_string()).collect());
            answer.map_err(|text| anyhow!(text))
        }
    }

    /// A runner for a branch's list: the list first, then each merge request read in full.
    fn lister<'a>(asked: &'a RefCell<Vec<Vec<String>>>, list: String, full: impl Fn(&str) -> Result<String> + 'a) -> impl FnMut(&Path, &[&str]) -> Result<String> + 'a {
        move |_cwd, args| {
            asked.borrow_mut().push(args.iter().map(|arg| arg.to_string()).collect());
            if args[1].contains("?source_branch=") { Ok(list.clone()) } else { full(args[1]) }
        }
    }

    fn merge(number: u64, method: &'static str, url: Option<&'static str>, head_sha: Option<&'static str>) -> MergeRequestMerge<'static> {
        MergeRequestMerge { number, method, url, head_sha }
    }

    #[test]
    fn the_checkout_names_its_host_and_project_from_its_remote() {
        for (remote, host, project) in [
            ("git@gitlab.com:acme/app.git", "gitlab.com", "acme/app"),
            ("https://gitlab.example.com/acme/platform/web.git", "gitlab.example.com", "acme/platform/web"),
            ("ssh://git@gitlab.example.com:2222/acme/web", "gitlab.example.com", "acme/web"),
        ] {
            assert_eq!(Checkout::from_remote(remote, Some(host.to_uppercase())).unwrap(), Checkout { host: host.into(), project: project.into() }, "{remote}");
        }
        assert_eq!(checkout().api(), "projects/acme%2Fplatform%2Fweb");
        for (remote, host) in [("git@gitlab.com:acme/app.git", None), ("git@gitlab.com:app.git", Some("gitlab.com")), ("https://gitlab.com/acme/a%20b", Some("gitlab.com")), ("/srv/app.git", Some("gitlab.com"))] {
            assert!(Checkout::from_remote(remote, host.map(String::from)).is_err(), "{remote}");
        }
    }

    #[test]
    fn a_branch_lists_its_own_merge_requests_open_first_and_reads_the_open_ones_in_full() {
        let asked = RefCell::new(Vec::new());
        let prs = prs_for_branch_with(cwd(), &checkout(), "feature/passkeys", lister(&asked, LIST.into(), |_| Ok(ONE.into()))).unwrap();
        assert_eq!(asked.borrow()[0], ["api", "projects/acme%2Fplatform%2Fweb/merge_requests?source_branch=feature%2Fpasskeys&state=all", "--hostname", HOST, "--paginate"]);
        // The fork's (44) is left out, and only the open one is read again.
        assert_eq!(asked.borrow()[1..], [vec!["api", "projects/acme%2Fplatform%2Fweb/merge_requests/42", "--hostname", HOST]]);
        assert_eq!(prs.iter().map(|pr| (pr.number, pr.state.as_str())).collect::<Vec<_>>(), [(42, "OPEN"), (37, "MERGED"), (12, "CLOSED")]);
        // The list has no pipeline; the full read gives the open one its pipeline and merge status.
        assert_eq!(prs[0].checks.len(), 1);
        assert_eq!((prs[0].mergeable.as_str(), prs[0].merge_state.as_str()), ("MERGEABLE", "CLEAN"));
        assert!(prs[1].checks.is_empty() && prs[2].checks.is_empty());
        assert_eq!(prs[2].author, "lee");
    }

    #[test]
    fn an_open_merge_request_that_cannot_be_read_in_full_is_never_offered_to_merge() {
        let asked = RefCell::new(Vec::new());
        let prs = prs_for_branch_with(cwd(), &checkout(), "feature/passkeys", lister(&asked, LIST.into(), |_| Err(anyhow::Error::new(Refused("not found".into()))))).unwrap();
        assert_eq!(prs[0].details_error.as_deref(), Some("GitLab refused the request: not found"));
        assert!(prs[0].checks.is_empty());
        assert!(prs[1].details_error.is_none());
    }

    #[test]
    fn at_most_three_open_merge_requests_are_read_in_full() {
        let records: Vec<Value> = serde_json::from_str(LIST).unwrap();
        let open: Vec<Value> = (50..55).map(|iid| { let mut record = records[1].clone(); record["iid"] = iid.into(); record }).collect();
        let asked = RefCell::new(Vec::new());
        let prs = prs_for_branch_with(cwd(), &checkout(), "feature/passkeys", lister(&asked, serde_json::to_string(&open).unwrap(), |_| Ok(ONE.into()))).unwrap();
        assert_eq!(prs.len(), 5);
        assert_eq!(asked.borrow().len(), 1 + OPEN_READ_IN_FULL);
    }

    #[test]
    fn pages_glab_read_one_after_another_are_all_listed_and_other_branches_are_left_out() {
        let records: Vec<Value> = serde_json::from_str(LIST).unwrap();
        let mut other = records[0].clone();
        other["source_branch"] = "feature/passkeys-v2".into();
        other["iid"] = 50.into();
        let pages = format!("{}\n{}", serde_json::to_string(&records[..2]).unwrap(), serde_json::to_string(&[records[3].clone(), other]).unwrap());
        let asked = RefCell::new(Vec::new());
        let prs = prs_for_branch_with(cwd(), &checkout(), "feature/passkeys", lister(&asked, pages, |_| Ok(ONE.into()))).unwrap();
        assert_eq!(prs.iter().map(|pr| pr.number).collect::<Vec<_>>(), [42, 37, 12]);
        assert!(prs_for_branch_with(cwd(), &checkout(), "main", |_: &Path, _: &[&str]| Ok("[]".to_string())).unwrap().is_empty());
        assert!(prs_for_branch_with(cwd(), &checkout(), "main", |_: &Path, _: &[&str]| Ok("not json".to_string())).is_err());
        assert!(prs_for_branch_with(cwd(), &checkout(), "main", |_: &Path, _: &[&str]| Err(anyhow!("glab failed"))).is_err());
    }

    #[test]
    fn a_merge_request_maps_into_the_panels_pull_request() {
        let asked = RefCell::new(Vec::new());
        let pr = pr_details_with(cwd(), &checkout(), 42, None, recorder(&asked, Ok(ONE.into()))).unwrap();
        assert_eq!(asked.borrow()[0], ["api", "projects/acme%2Fplatform%2Fweb/merge_requests/42", "--hostname", HOST]);
        assert_eq!(pr.number, 42);
        assert_eq!(pr.title, "Sign in with a passkey");
        assert_eq!(pr.url, "https://gitlab.example.com/acme/platform/web/-/merge_requests/42");
        assert_eq!(pr.state, "OPEN");
        assert!(!pr.is_draft);
        assert_eq!((pr.base.as_str(), pr.head.as_str()), ("main", "feature/passkeys"));
        assert_eq!(pr.head_sha, "8b3f2c1d9e0a4b5c6d7e8f90a1b2c3d4e5f60718");
        assert_eq!(pr.body, "Adds passkeys to the sign-in page.");
        assert_eq!(pr.author, "kim");
        assert_eq!((pr.mergeable.as_str(), pr.merge_state.as_str(), pr.merge_blocked_by.as_deref()), ("MERGEABLE", "CLEAN", None));
        assert!(!pr.auto_merge_enabled);
        assert_eq!(pr.checks, [PrCheck { name: "Pipeline".into(), state: "pending".into(), url: Some("https://gitlab.example.com/acme/platform/web/-/pipelines/5521".into()), ..PrCheck::default() }]);
        // What only GitHub has stays empty.
        assert_eq!((pr.additions, pr.deletions, pr.review_decision.clone(), pr.required_checks.clone(), pr.merge_queue_enabled, pr.head_repository.clone()), (0, 0, None, None, None, None));
        assert!(pr.deployments.is_empty() && pr.details_error.is_none() && pr.merge_queue_entry.is_none());
        assert_eq!(pr.merge_methods, Some(MergeMethods { default: None, merge: true, squash: true, rebase: false }));
    }

    #[test]
    fn without_a_head_pipeline_there_are_no_checks_and_without_a_head_no_commit() {
        let mut value = one();
        value.as_object_mut().unwrap().remove("head_pipeline");
        assert!(parse_merge_request(&value).checks.is_empty());
        value["head_pipeline"] = Value::Null;
        value["sha"] = Value::Null;
        let pr = parse_merge_request(&value);
        assert!(pr.checks.is_empty());
        assert_eq!(pr.head_sha, "");
    }

    #[test]
    fn states_drafts_and_auto_merge_map_as_github_names_them() {
        for (state, expected) in [("opened", "OPEN"), ("merged", "MERGED"), ("closed", "CLOSED"), ("locked", "CLOSED")] {
            let mut value = one();
            value["state"] = state.into();
            assert_eq!(parse_merge_request(&value).state, expected, "{state}");
        }
        let mut value = one();
        value["draft"] = true.into();
        value["merge_when_pipeline_succeeds"] = true.into();
        let pr = parse_merge_request(&value);
        assert!(pr.is_draft && pr.auto_merge_enabled);
    }

    #[test]
    fn every_detailed_merge_status_says_whether_it_can_merge() {
        let read = |status: Option<&str>| {
            let mut value = one();
            match status {
                Some(status) => value["detailed_merge_status"] = status.into(),
                None => { value.as_object_mut().unwrap().remove("detailed_merge_status"); }
            }
            let pr = parse_merge_request(&value);
            (pr.mergeable, pr.merge_state, pr.merge_blocked_by)
        };
        assert_eq!(read(Some("mergeable")), ("MERGEABLE".into(), "CLEAN".into(), None));
        assert_eq!(read(Some("conflict")), ("CONFLICTING".into(), "DIRTY".into(), None));
        for status in [Some("checking"), Some("unchecked"), Some("preparing"), Some("approvals_syncing"), None] {
            assert_eq!(read(status), ("UNKNOWN".into(), "UNKNOWN".into(), None), "{status:?}");
        }
        for status in [
            "ci_must_pass", "ci_still_running", "discussions_not_resolved", "draft_status", "not_approved", "not_open", "need_rebase", "requested_changes",
            "merge_request_blocked", "merge_time", "commits_status", "jira_association_missing", "security_policy_pipeline_check", "security_policy_violations",
            "status_checks_must_pass", "locked_paths", "locked_lfs_files", "title_regex",
        ] {
            assert_eq!(read(Some(status)), ("UNKNOWN".into(), "BLOCKED".into(), Some(status.replace('_', " "))), "{status}");
        }
    }

    #[test]
    fn every_pipeline_status_is_a_check_state_and_a_manual_or_scheduled_one_is_not_waited_on() {
        for (status, expected) in [
            ("success", "success"), ("failed", "failure"), ("canceled", "failure"), ("skipped", "skipped"), ("manual", "skipped"), ("scheduled", "skipped"),
            ("created", "pending"), ("waiting_for_resource", "pending"), ("preparing", "pending"), ("waiting_for_callback", "pending"),
            ("pending", "pending"), ("running", "pending"), ("canceling", "pending"),
        ] {
            let mut value = one();
            value["head_pipeline"]["status"] = status.into();
            assert_eq!(parse_merge_request(&value).checks[0].state, expected, "{status}");
        }
    }

    #[test]
    fn a_merge_request_url_must_be_this_projects_on_this_host() {
        let asked = RefCell::new(Vec::new());
        pr_details_with(cwd(), &checkout(), 42, Some("https://GitLab.example.com/Acme/Platform/Web/-/merge_requests/42"), recorder(&asked, Ok(ONE.into()))).unwrap();
        assert_eq!(asked.borrow()[0], ["api", "projects/acme%2Fplatform%2Fweb/merge_requests/42", "--hostname", HOST]);
        for url in ["https://gitlab.other.example/acme/platform/web/-/merge_requests/42", "https://gitlab.example.com/acme/other/-/merge_requests/42", "https://gitlab.example.com:8443/acme/platform/web/-/merge_requests/42"] {
            let refused = pr_details_with(cwd(), &checkout(), 42, Some(url), |_, _| panic!("refused before glab runs")).unwrap_err();
            assert_eq!(refused.to_string(), "This merge request belongs to another project.", "{url}");
        }
        for (number, url) in [(41, "https://gitlab.example.com/acme/platform/web/-/merge_requests/42"), (42, "https://github.com/acme/web/pull/42"), (42, "not a url")] {
            assert!(pr_details_with(cwd(), &checkout(), number, Some(url), |_, _| panic!("refused before glab runs")).is_err(), "{url}");
        }
        assert!(pr_details_with(cwd(), &checkout(), 42, None, |_, _| Ok(r#"{"message":"Not found"}"#.into())).is_err());
    }

    #[test]
    fn creating_sends_the_branches_title_and_description_and_returns_its_address() {
        let asked = RefCell::new(Vec::new());
        let new = |draft| NewMergeRequest { head: "feature/passkeys", base: "main", title: "Sign in with a passkey", body: "Adds passkeys.\n\n- one", draft };
        let url = create_with(cwd(), &checkout(), new(false), recorder(&asked, Ok(ONE.into()))).unwrap();
        assert_eq!(url, "https://gitlab.example.com/acme/platform/web/-/merge_requests/42");
        assert_eq!(asked.borrow()[0], [
            "api", "projects/acme%2Fplatform%2Fweb/merge_requests", "--hostname", HOST, "-X", "POST",
            "-f", "source_branch=feature/passkeys", "-f", "target_branch=main", "-f", "title=Sign in with a passkey", "-f", "description=Adds passkeys.\n\n- one",
        ]);
        assert!(create_with(cwd(), &checkout(), new(true), |_, _| panic!("a draft is refused before glab runs")).unwrap_err().to_string().contains("Draft"));
        assert!(create_with(cwd(), &checkout(), new(false), |_, _| Ok(r#"{"iid":3}"#.into())).is_err());
        let refused = create_with(cwd(), &checkout(), new(false), |_, _| Err(anyhow::Error::new(Refused("branch not found".into())))).unwrap_err();
        assert_eq!(refused.to_string(), "GitLab refused the request: branch not found");
    }

    #[test]
    fn merging_happens_only_at_the_head_commit_the_panel_read() {
        let asked = RefCell::new(Vec::new());
        merge_with(cwd(), &checkout(), merge(42, "squash", None, Some(" 8b3f2c1 ")), recorder(&asked, Ok(ONE.into()))).unwrap();
        merge_with(cwd(), &checkout(), merge(42, "merge", Some("https://gitlab.example.com/acme/platform/web/-/merge_requests/42"), Some("8b3f2c1")), recorder(&asked, Ok(ONE.into()))).unwrap();
        assert_eq!(asked.borrow()[0], ["api", "projects/acme%2Fplatform%2Fweb/merge_requests/42/merge", "--hostname", HOST, "-X", "PUT", "-F", "squash=true", "-f", "sha=8b3f2c1"]);
        assert_eq!(asked.borrow()[1], ["api", "projects/acme%2Fplatform%2Fweb/merge_requests/42/merge", "--hostname", HOST, "-X", "PUT", "-F", "squash=false", "-f", "sha=8b3f2c1"]);
        for head in [None, Some(""), Some("  ")] {
            let refused = merge_with(cwd(), &checkout(), merge(42, "merge", None, head), |_, _| panic!("no merge without a known commit")).unwrap_err();
            assert_eq!(refused.to_string(), MERGE_NEEDS_HEAD, "{head:?}");
        }
        for method in ["rebase", "queue", "fast-forward"] {
            assert!(merge_with(cwd(), &checkout(), merge(42, method, None, Some("8b3f2c1")), |_, _| panic!("refused before glab runs")).is_err(), "{method}");
        }
        let elsewhere = merge_with(cwd(), &checkout(), merge(42, "merge", Some("https://gitlab.example.com/acme/other/-/merge_requests/42"), Some("8b3f2c1")), |_, _| panic!("refused before glab runs")).unwrap_err();
        assert_eq!(elsewhere.to_string(), "This merge request belongs to another project.");
    }

    #[test]
    fn a_refused_merge_is_said_in_glabs_own_words() {
        let refused = |error: anyhow::Error| merge_with(cwd(), &checkout(), merge(42, "merge", None, Some("8b3f2c1")), move |_, _| Err(error)).unwrap_err().to_string();
        assert_eq!(refused(anyhow::Error::new(Refused("the merge request cannot be merged".into()))), "GitLab did not merge it: the merge request cannot be merged");
        // A failure before GitLab answered keeps its own words.
        assert_eq!(refused(anyhow::Error::new(GlabMissing)), GLAB_MISSING);
        assert_eq!(refused(anyhow::Error::new(NoAnswer(Duration::from_secs(120)))), "GitLab did not answer within 120 seconds.");
    }

    #[test]
    fn other_refusals_and_timeouts_are_gitlabs() {
        assert_eq!(anyhow::Error::new(Refused("project not found".into())).to_string(), "GitLab refused the request: project not found");
        let late = runner_error(anyhow::Error::new(crate::github_process::TimedOut(Duration::from_secs(15))));
        assert_eq!(late.to_string(), "GitLab did not answer within 15 seconds.");
        assert!(late.downcast_ref::<NoAnswer>().is_some());
        assert_eq!(runner_error(anyhow!("could not start glab")).to_string(), "could not start glab");
        // GitHub's own words for the same limit stay as they were.
        assert_eq!(crate::github_process::TimedOut(Duration::from_secs(15)).to_string(), "GitHub did not answer within 15 seconds.");
    }

    #[test]
    fn glabs_words_are_one_trimmed_line_of_at_most_300_characters() {
        assert_eq!(one_line("  error:\n  project   not found \r\n"), "error: project not found");
        let said = one_line(&"é".repeat(400));
        assert_eq!(said.chars().count(), 301);
        assert!(said.ends_with('…'));
        assert_eq!(one_line(" \n "), "");
    }

    #[test]
    fn the_connection_is_pinned_to_the_checkouts_host_and_says_missing_signed_out_or_signed_in_as_whom() {
        let check = |answer: Result<String>| connection_status_with(cwd(), Some(HOST), move |_, args| {
            assert_eq!(args, ["api", "user", "--hostname", HOST]);
            answer
        });
        let signed_in = check(Ok(USER.into()));
        assert_eq!((signed_in.state, signed_in.account.as_deref(), signed_in.hostname.as_str(), signed_in.details), ("connected", Some("kim"), HOST, None));
        let missing = check(Err(anyhow::Error::new(GlabMissing)));
        assert_eq!((missing.state, missing.details.as_deref()), ("missing", Some(GLAB_MISSING)));
        let signed_out = check(Err(anyhow::Error::new(Refused("not signed in".into()))));
        assert_eq!(signed_out.state, "signed_out");
        assert!(signed_out.details.unwrap().starts_with("Sign in to GitLab with glab auth login."));
        let late = check(Err(anyhow::Error::new(NoAnswer(Duration::from_secs(15)))));
        assert_eq!((late.state, late.details.as_deref()), ("unavailable", Some("GitLab did not answer within 15 seconds.")));
        assert_eq!(check(Ok("not json".into())).state, "unavailable");
        // Settings, with no checkout, asks glab's default host.
        let settings = connection_status_with(cwd(), None, |_, args| {
            assert_eq!(args, ["api", "user"]);
            Ok(USER.into())
        });
        assert_eq!((settings.state, settings.hostname.as_str()), ("connected", ""));
    }

    #[test]
    fn this_forge_is_gitlab() {
        assert_eq!(GitlabForge.kind(), ForgeKind::Gitlab);
    }
}
