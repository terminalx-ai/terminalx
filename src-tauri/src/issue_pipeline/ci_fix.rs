//! Fixing failed checks by itself: the decisions, with nothing that reaches
//! GitHub or a session. What a failure calls for ([`assess`]), and whether it
//! is the one the last fix was meant to solve ([`fingerprint`]).

use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use crate::github::{PrCheck, PrSnapshot};

use super::gate::{self, check_bucket, CheckBucket};

/// How long each phase but the author's own work may last.
pub const WAIT_MINUTES: i64 = 60;
/// How often the logs of one failure are asked for before a person is.
pub const LOG_TRIES: u32 = 3;
/// The newest rounds kept.
const HISTORY: usize = 10;
/// The longest summary of a round, in characters.
const SUMMARY: usize = 120;

pub const SETTLING: &str = "settling";
pub const RERUN: &str = "rerun";
pub const READING: &str = "reading";
pub const AUTHOR_BUSY: &str = "authorBusy";
pub const FIXING: &str = "fixing";
pub const WAITING: &str = "waiting";

pub const PASSED: &str = "passed";
pub const FAILED: &str = "failed";
pub const NOT_PUSHED: &str = "notPushed";

/// A pull request's CI fixing. Its phases, stops and outcomes are plain
/// strings, so what a newer build writes is kept and is no error.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CiFix {
    /// Fixes asked for so far. The pull request's, not the run's: a new run takes it over.
    pub round: u32,
    pub max_rounds: u32,
    /// The reviewed commit whose checks failed, and those checks.
    pub commit: String,
    pub checks: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    /// When the phase began. No later look moves it, so every phase ends.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_since: Option<String>,
    /// Why no further fix starts by itself. Only a person, or checks that pass, end it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop: Option<Stop>,
    /// A person allowed one more fix, and it has not started yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub allowed: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub reruns: Vec<Rerun>,
    /// The failure the last fix was meant to solve ([`fingerprint`]).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    /// How often this failure's logs could not be read.
    #[serde(skip_serializing_if = "super::is_zero")]
    pub unread: u32,
    /// Test files that fixes deleted. A person merges such a change.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tests_removed: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<Round>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Stop {
    pub kind: String,
    /// A full sentence to show.
    pub text: String,
    pub at: String,
    /// The author's commit that was not pushed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// What a person can do about it, the main one first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<String>,
    /// What the checks themselves blame, where it is nothing in the code
    /// ([`external_cause`]). Such a stop ends once the checks have run again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
}

/// An Actions run asked to run its failed jobs again. `attempt` is the one
/// before: only a higher one says anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rerun {
    pub commit: String,
    pub run_id: u64,
    pub attempt: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Round {
    pub round: u32,
    /// The commit whose checks failed.
    pub commit: String,
    pub checks: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pushed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    /// The author's own words about it: one line, shown as untrusted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// A run's `ciFix`. All runs are in one file, which one record nobody can
/// read must not make unreadable: such a count is not known.
pub(super) fn record<'de, D: Deserializer<'de>>(d: D) -> Result<Option<CiFix>, D::Error> {
    Ok(match serde_json::Value::deserialize(d)? {
        serde_json::Value::Null => None,
        // A list would be read as the fields in their order.
        value => Some(Some(value).filter(serde_json::Value::is_object).and_then(|value| serde_json::from_value(value).ok()).unwrap_or_else(|| CiFix { stop: Some(Stop::new("unknownCount", UNKNOWN_COUNT.into(), String::new(), None)), ..Default::default() })),
    })
}

pub const UNKNOWN_COUNT: &str = "It is not known how many CI fixes this pull request has had, so no further one was started.";

impl Stop {
    pub fn new(kind: &str, text: String, at: String, commit: Option<String>) -> Self {
        let mut stop = Self { kind: kind.into(), text, at, commit, actions: Vec::new(), cause: None };
        stop.offer();
        stop
    }

    /// What a person can do about it. The screens show these and guess nothing.
    fn offer(&mut self) {
        let actions: &[&str] = match (self.kind.as_str(), &self.commit) {
            // What was read can be wrong about the cause: a person may say so.
            ("notCode", _) if self.cause.is_some() => &["allowCiFix"],
            ("notCode", _) => &[],
            ("protected", Some(_)) => &["approveCiFix"],
            ("blocked", _) | (_, None) => &["allowCiFix"],
            _ => &["pushCiFix", "allowCiFix"],
        };
        self.actions = actions.iter().map(|action| action.to_string()).collect();
    }

    /// The checks blame something outside the code.
    pub fn caused_by(&mut self, cause: &str) {
        self.cause = Some(cause.into());
        self.offer();
    }

    /// The author has left a commit that nobody pushed.
    pub fn name_commit(&mut self, commit: String) {
        self.commit = Some(commit);
        self.offer();
    }
}

impl CiFix {
    pub fn is(&self, phase: &str) -> bool {
        self.phase.as_deref() == Some(phase)
    }

    /// Begin a phase. One it is in already goes on, from when it began.
    pub fn enter(&mut self, phase: &str, at: String) {
        if !self.is(phase) {
            self.phase = Some(phase.into());
            self.phase_since = Some(at);
        }
    }

    pub fn leave(&mut self) {
        self.phase = None;
        self.phase_since = None;
    }

    /// The round asked for and not ended.
    pub fn open(&mut self) -> Option<&mut Round> {
        self.history.last_mut().filter(|round| round.outcome.is_none())
    }

    pub fn ended(&mut self, outcome: &str) {
        if let Some(round) = self.open() { round.outcome = Some(outcome.into()); }
    }

    /// Count one more fix, for the failure at `commit`.
    pub fn begin(&mut self) {
        self.ended(FAILED);
        self.round += 1;
        self.history.push(Round { round: self.round, commit: self.commit.clone(), checks: self.checks.clone(), ..Default::default() });
        let over = self.history.len().saturating_sub(HISTORY);
        self.history.drain(..over);
    }

    /// Whether `commit` is one a fix was pushed as.
    pub fn pushed(&self, commit: &str) -> Option<&Round> {
        self.history.iter().rev().find(|round| round.pushed.as_deref().is_some_and(|pushed| gate::same_commit(pushed, commit)))
    }

    /// What a new run on the same pull request takes over: the count and what
    /// came of it, and nothing that was still going on.
    pub fn inherited(&self, max_rounds: u32) -> Self {
        let mut history = self.history.clone();
        if let Some(round) = history.last_mut().filter(|round| round.outcome.is_none()) { round.outcome = Some(NOT_PUSHED.into()); }
        Self { round: self.round, max_rounds, history, tests_removed: self.tests_removed.clone(), ..Default::default() }
    }
}

/// The author's summary as one short line.
pub fn summary(text: Option<&str>) -> Option<String> {
    let line = text?.split_whitespace().collect::<Vec<_>>().join(" ");
    let line: String = line.chars().filter(|ch| !ch.is_control()).collect();
    if line.is_empty() { return None; }
    if line.chars().count() <= SUMMARY { return Some(line); }
    Some(format!("{}…", line.chars().take(SUMMARY - 1).collect::<String>().trim_end()))
}

/// Whether a path is a test's, by the names test runners look for.
pub fn is_test(path: &str) -> bool {
    let path = path.replace('\\', "/").to_ascii_lowercase();
    let (folders, name) = path.rsplit_once('/').unwrap_or(("", &path));
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    folders.split('/').any(|folder| matches!(folder, "test" | "tests" | "__tests__" | "spec" | "specs" | "e2e" | "__snapshots__"))
        || name.contains(".test.") || name.contains(".spec.")
        || stem.starts_with("test_") || ["_test", "_tests", "_spec"].iter().any(|end| stem.ends_with(end))
        || matches!(stem, "test" | "tests")
}

/// What the failed checks on a pull request's head call for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Assessment {
    /// No check that gates the merge has failed.
    Passing,
    /// Some failed and these have not finished: one fix is to cover all.
    Unfinished { failed: Vec<String>, pending: Vec<String> },
    /// They ended for a reason no change of the code can help: cancelled, out
    /// of date, or waiting for somebody's approval.
    NotCode { names: Vec<String> },
    Fix(Failures),
}

/// Failed checks by what they can tell the author.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Failures {
    /// GitHub Actions jobs, whose logs can be read and which can be run again.
    pub logged: Vec<PrCheck>,
    /// Checks from elsewhere that say something of themselves.
    pub described: Vec<PrCheck>,
    /// Checks that failed and say nothing: a name, and perhaps a link.
    pub silent: Vec<PrCheck>,
}

impl Failures {
    /// Every name, sorted, each once.
    pub fn names(&self) -> Vec<String> {
        let names: BTreeSet<&str> = self.logged.iter().chain(&self.described).chain(&self.silent).map(|check| check.name.as_str()).collect();
        names.into_iter().map(str::to_owned).collect()
    }

    /// The checks no log comes with, for the prompt to describe.
    pub fn without_log(&self) -> Vec<&PrCheck> {
        self.described.iter().chain(&self.silent).collect()
    }

    /// Whether there is anything to go by. A name alone leaves only a guess.
    pub fn explained(&self) -> bool {
        !self.logged.is_empty() || !self.described.is_empty()
    }
}

/// What GitHub, a runner or a registry writes when a job failed for a reason
/// no commit can change, by what is behind it. Whole phrases of theirs, in
/// lower case, and no single word: a project's own tests of its billing, its
/// rate limiting or its gateway print those words too.
const EXTERNAL: &[(&str, &[&str])] = &[
    ("GitHub billing or a spending limit", &[
        "recent account payments have failed",
        "spending limit needs to be increased",
        "account is locked due to a billing",
    ]),
    ("a runner or service outage", &[
        "runner has received a shutdown signal",
        "lost communication with the server",
        "no space left on device",
        "github actions is currently experiencing",
        "502 bad gateway",
        "503 service unavailable",
        "504 gateway timeout",
    ]),
    ("an API or registry rate limit", &[
        "api rate limit exceeded",
        "secondary rate limit",
        "toomanyrequests",
        "pull rate limit",
    ]),
];

/// What failed checks blame in `text` (their logs, their annotations, what
/// they say of themselves) when it is nothing in the code: billing, an outage
/// or a rate limit. A fix would use up a round and change nothing.
pub fn external_cause(text: &str) -> Option<&'static str> {
    let text = text.to_ascii_lowercase();
    EXTERNAL.iter().find(|(_, phrases)| phrases.iter().any(|phrase| text.contains(phrase))).map(|(cause, _)| *cause)
}

fn not_code(state: &str) -> bool {
    matches!(state, "cancelled" | "stale" | "action_required")
}

/// Read the checks that gate this commit, and no others: one the project
/// ignores is never sent to anybody. The gate reports a failure before it
/// looks at what still runs, so that is looked at here.
pub fn assess(pr: &PrSnapshot, ignored_checks: &[String]) -> Assessment {
    let (mut failed, mut pending) = gate::gating_checks(pr, ignored_checks);
    let bucketed = |bucket: CheckBucket| pr.validation.iter().flatten().filter(move |check| check_bucket(&check.state) == bucket).map(|check| check.name.clone());
    // A workflow that is still going may publish more checks; one that failed
    // without a failed check of its own is known by its name alone.
    pending.extend(bucketed(CheckBucket::Pending));
    let mut gating: Vec<PrCheck> = pr.checks.iter().filter(|check| failed.contains(&check.name) && check_bucket(&check.state) == CheckBucket::Fail).cloned().collect();
    if gating.is_empty() {
        for check in pr.validation.iter().flatten().filter(|check| check_bucket(&check.state) == CheckBucket::Fail) {
            failed.push(check.name.clone());
            gating.push(check.clone());
        }
    }
    let tidy = |names: &mut Vec<String>| { names.sort(); names.dedup(); };
    tidy(&mut failed);
    tidy(&mut pending);
    if failed.is_empty() { return Assessment::Passing; }
    if !pending.is_empty() { return Assessment::Unfinished { failed, pending }; }
    // One failing job of a matrix cancels the rest: those say nothing beside it.
    if gating.iter().all(|check| not_code(&check.state)) { return Assessment::NotCode { names: failed }; }
    let mut failures = Failures::default();
    for check in gating.into_iter().filter(|check| !not_code(&check.state)) {
        if check.actions.is_some() && check.url.is_some() { failures.logged.push(check); }
        else if check.summary.as_deref().is_some_and(|text| !text.trim().is_empty()) { failures.described.push(check); }
        else { failures.silent.push(check); }
    }
    Assessment::Fix(failures)
}

/// What differs between two runs of the same failure: colours, times, how
/// long it took, commits and other ids, and temporary folders.
static NOISE: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    [
        (r"\x1b\[[0-9;?]*[ -/]*[@-~]", ""),
        (r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?", "<time>"),
        (r"\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b", "<time>"),
        (r"(?i)\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b", "<id>"),
        (r#"(?:/private)?(?:/tmp|/var/folders|/var/tmp|/home/runner/work/_temp|[A-Za-z]:\\[^\s"']*?\\Temp)[/\\][^\s"':)]*"#, "<temp>"),
        (r"(?i)\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s|secs?|seconds?|m|mins?|minutes?)\b", "<took>"),
        (r"\b0x[0-9a-fA-F]+\b", "<id>"),
        // How far a runner was, `(12/340)`, and the thread, process, port and run it was in.
        (r"\(\s*\d+/\d+\)", "<count>"),
        (r"(thread '[^']*'|\bnode:|\bpid[:=]?) ?\(?\d+\)?", "$1 <id>"),
        (r"\b(127\.0\.0\.1|localhost|\[::1\]):\d+", "$1:<port>"),
        (r"/actions/runs/\d+(?:/job/\d+)?", "/actions/runs/<id>"),
        // A check run that is no Actions job: a new one with every run.
        (r"/runs/\d+\b", "/runs/<id>"),
    ]
    .into_iter()
    .map(|(pattern, with)| (Regex::new(pattern).expect("noise pattern"), with))
    .collect()
});

/// A commit: hex with both a digit and a letter, so that no word and no plain number is one.
static HEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[0-9a-f]{7,64}\b").expect("hex pattern"));

/// The lines of a log that say what went wrong.
static TELLING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)error|fail|panic|assert|exception|expected|not ok|fatal|undefined|unresolved|cannot |✗|✘|×").expect("telling pattern"));

/// With no telling line, a log is known by how it ends.
const LAST_LINES: usize = 40;

fn without_noise(line: &str) -> String {
    let line = NOISE.iter().fold(line.to_string(), |line, (pattern, with)| pattern.replace_all(&line, *with).into_owned());
    let line = HEX.replace_all(&line, |found: &regex::Captures<'_>| {
        let word = &found[0];
        if word.bytes().any(|byte| byte.is_ascii_digit()) && word.bytes().any(|byte| byte.is_ascii_alphabetic()) { "<id>".to_string() } else { word.to_string() }
    });
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A failure by its checks and by what `text` (their logs, or what they say
/// of themselves) tells about it, whatever the order the lines came in:
/// tests that run side by side end in any order.
pub fn fingerprint(names: &[String], text: &str) -> String {
    let lines: Vec<String> = text.lines().map(without_noise).filter(|line| !line.is_empty()).collect();
    let mut telling: BTreeSet<&str> = lines.iter().map(String::as_str).filter(|line| TELLING.is_match(line)).collect();
    if telling.is_empty() { telling = lines.iter().rev().take(LAST_LINES).map(String::as_str).collect(); }
    let mut digest = Sha256::new();
    // A count before each list and a zero after each item: no two different
    // failures can run together into the same bytes.
    let names: BTreeSet<&str> = names.iter().map(String::as_str).collect();
    for list in [names, telling] {
        digest.update(list.len().to_le_bytes());
        for item in list { digest.update(item.as_bytes()); digest.update([0]); }
    }
    digest.finalize().iter().take(16).map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::github::checks::ActionsCheck;
    use crate::issue_pipeline::gate::tests::{check, clean_pr};

    fn job(name: &str, state: &str) -> PrCheck {
        PrCheck { url: Some("https://github.com/acme/widgets/actions/runs/5/job/6".into()), actions: Some(ActionsCheck { run_id: 5, job_id: Some(6) }), ..check(name, state) }
    }

    fn outside(name: &str, state: &str, says: Option<&str>) -> PrCheck {
        PrCheck { summary: says.map(str::to_owned), ..check(name, state) }
    }

    fn with(checks: Vec<PrCheck>) -> PrSnapshot {
        PrSnapshot { checks, ..clean_pr() }
    }

    fn fix(assessment: Assessment) -> Failures {
        match assessment { Assessment::Fix(failures) => failures, other => panic!("{other:?}") }
    }

    #[test]
    fn a_deleted_test_is_known_by_its_path() {
        for path in ["tests/api.rs", "src/__tests__/a.ts", "src/a.test.tsx", "src/a.spec.js", "pkg/a_test.go", "test_a.py", "src/engine_tests.rs", "e2e\\login.ts", "src/tests.rs"] {
            assert!(is_test(path), "{path}");
        }
        for path in ["src/latest.rs", "src/contest.ts", "src/attestation/key.rs", "src/testing.rs", "README.md"] {
            assert!(!is_test(path), "{path}");
        }
    }

    #[test]
    fn a_rounds_summary_is_one_short_line() {
        assert_eq!(summary(Some("  Fixed the\n\n import. ")).as_deref(), Some("Fixed the import."));
        assert_eq!((summary(None), summary(Some(" \n"))), (None, None));
        let long = summary(Some(&"é".repeat(300))).unwrap();
        assert!(long.chars().count() == 120 && long.ends_with('…'));
    }

    #[test]
    fn nothing_is_fixed_until_every_gating_check_has_finished() {
        assert_eq!(assess(&with(vec![job("build", "success")]), &[]), Assessment::Passing);
        let running = with(vec![job("test", "failure"), job("e2e", "in_progress")]);
        assert_eq!(assess(&running, &[]), Assessment::Unfinished { failed: vec!["test".into()], pending: vec!["e2e".into()] });
        // Required and not reported yet.
        let missing = PrSnapshot { required_checks: Some(vec!["test".into(), "deploy".into()]), ..with(vec![job("test", "failure")]) };
        assert_eq!(assess(&missing, &[]), Assessment::Unfinished { failed: vec!["test".into()], pending: vec!["deploy".into()] });
        // Its workflow may publish more.
        let publishing = PrSnapshot { validation: Some(vec![check("CI", "in_progress")]), ..with(vec![job("test", "failure")]) };
        assert_eq!(assess(&publishing, &[]), Assessment::Unfinished { failed: vec!["test".into()], pending: vec!["CI".into()] });
        // Three that failed at different times are one failure.
        let all = with(vec![job("lint", "failure"), job("test", "timed_out"), job("e2e", "failure")]);
        assert_eq!(fix(assess(&all, &[])).names(), ["e2e", "lint", "test"]);
    }

    #[test]
    fn a_check_that_does_not_gate_the_merge_is_never_sent() {
        let ignored = ["flaky".to_string()];
        assert_eq!(assess(&with(vec![job("build", "success"), job("flaky-e2e", "failure")]), &ignored), Assessment::Passing);
        assert_eq!(fix(assess(&with(vec![job("test", "failure"), job("flaky-e2e", "failure")]), &ignored)).names(), ["test"]);
        let optional = PrSnapshot { required_checks: Some(vec!["test".into()]), ..with(vec![job("test", "failure"), job("coverage", "failure"), job("slow", "in_progress")]) };
        assert_eq!(fix(assess(&optional, &[])).names(), ["test"], "nor waited for");
    }

    #[test]
    fn what_no_change_of_the_code_helps_is_not_sent_unless_something_else_failed() {
        for state in ["cancelled", "stale", "action_required"] {
            assert_eq!(assess(&with(vec![job("build", "success"), job("deploy", state)]), &[]), Assessment::NotCode { names: vec!["deploy".into()] }, "{state}");
        }
        // A matrix stops the others when one fails.
        assert_eq!(fix(assess(&with(vec![job("test (18)", "failure"), job("test (20)", "cancelled")]), &[])).names(), ["test (18)"]);
    }

    #[test]
    fn failures_are_told_apart_by_what_they_can_say() {
        let failures = fix(assess(&with(vec![job("test", "failure"), outside("ci/jenkins", "error", Some("2 suites failed")), outside("scan", "failure", None), outside("blank", "failure", Some(" "))]), &[]));
        assert_eq!((failures.logged[0].name.as_str(), failures.described[0].name.as_str()), ("test", "ci/jenkins"));
        assert_eq!(failures.silent.iter().map(|check| check.name.as_str()).collect::<Vec<_>>(), ["scan", "blank"]);
        assert!(failures.explained());
        assert!(!fix(assess(&with(vec![outside("scan", "failure", None)]), &[])).explained());
        // A workflow that never got as far as a check.
        let broken = PrSnapshot { validation: Some(vec![check("CI", "startup_failure")]), ..with(vec![job("build", "success")]) };
        assert_eq!(fix(assess(&broken, &[])).silent[0].name, "CI");
    }

    #[test]
    fn billing_outages_and_rate_limits_are_no_failure_of_the_code() {
        for (said, cause) in [
            ("The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings", "GitHub billing or a spending limit"),
            ("The job was not started because your spending limit needs to be increased.", "GitHub billing or a spending limit"),
            ("The job was not started because your account is locked due to a billing issue.", "GitHub billing or a spending limit"),
            ("##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.", "a runner or service outage"),
            ("The self-hosted runner: runner-7 lost communication with the server. Verify the machine is running", "a runner or service outage"),
            ("System.IO.IOException: No space left on device : '/home/runner/runners/2.317.0/_diag/Worker.log'", "a runner or service outage"),
            ("GitHub Actions is currently experiencing degraded performance", "a runner or service outage"),
            ("error: RPC failed; HTTP 502 Bad Gateway", "a runner or service outage"),
            ("npm ERR! 503 Service Unavailable - GET https://registry.npmjs.org/left-pad", "a runner or service outage"),
            ("fatal: unable to access 'https://github.com/acme/widgets/': The requested URL returned error: 504 Gateway Timeout", "a runner or service outage"),
            ("HTTP 403: API rate limit exceeded for installation ID 4242.", "an API or registry rate limit"),
            ("You have exceeded a secondary rate limit. Please wait a few minutes before you try again.", "an API or registry rate limit"),
            ("toomanyrequests: You have reached your pull rate limit.", "an API or registry rate limit"),
            ("Error response from daemon: You have reached your pull rate limit. You may increase the limit by authenticating", "an API or registry rate limit"),
        ] {
            assert_eq!(external_cause(&format!("| Run tests\n| {said}\n| ##[error]Process completed with exit code 1.")), Some(cause), "{said}");
        }
        // Billing comes first: a job that never started says nothing else that counts.
        assert_eq!(external_cause("503 Service Unavailable\nrecent account payments have failed"), Some("GitHub billing or a spending limit"));
    }

    #[test]
    fn a_projects_own_billing_and_rate_limit_tests_fail_on_the_code() {
        for said in [
            "FAIL src/billing/invoice.test.ts > billing > charges the spending limit once",
            "test billing::locked_account_is_refused ... FAILED",
            "AssertionError: expected status 429 (rate limited) to be 200",
            "thread 'rate_limit::bucket_refills' panicked at src/rate_limit.rs:41:9",
            "✗ gateway returns 502 when the upstream is down (expected 502, got 500)",
            "error[E0432]: unresolved import `crate::payments::failed`",
            "expected \"Payment failed\" to be in the document",
            "FAIL runner/shutdown.test.ts > the runner stops on a signal",
            "Error: no space left in the ring buffer",
            "service unavailable: expected the retry to succeed",
            "TypeError: Cannot read properties of undefined (reading 'rateLimit')",
            "",
        ] {
            assert_eq!(external_cause(said), None, "{said}");
        }
    }

    #[test]
    fn only_a_stop_that_names_a_cause_outside_the_code_can_be_overridden() {
        let mut stop = Stop::new("notCode", "test did not fail on the code.".into(), String::new(), None);
        assert!(stop.actions.is_empty() && stop.cause.is_none());
        assert!(!serde_json::to_string(&stop).unwrap().contains("cause"));
        stop.caused_by("a runner or service outage");
        assert_eq!(stop.actions, ["allowCiFix"]);
        // The author's own commit is not what a person is asked about here.
        stop.name_commit("2222222".into());
        assert_eq!(stop.actions, ["allowCiFix"]);
        let kept: Stop = serde_json::from_str(&serde_json::to_string(&stop).unwrap()).unwrap();
        assert_eq!(kept, stop);
    }

    #[test]
    fn the_same_failure_is_known_again_through_its_noise() {
        let names = ["test".to_string()];
        let first = "test\tRun tests\t2026-12-22T10:00:01.1234567Z \u{1b}[31mFAIL\u{1b}[39m src/lib/format.test.ts (1.25 s)\n\
            test\tRun tests\t2026-12-22T10:00:01.2234567Z AssertionError: expected '7' to be '07'\n\
            test\tRun tests\t2026-12-22T10:00:01.3234567Z     at /tmp/run-8841/format.test.ts:12:5\n\
            test\tRun tests\t2026-12-22T10:00:02.0000000Z error: commit 5833f3b70b failed at 10:00:02\n";
        let again = "test\tRun tests\t2026-12-22T11:42:09.7654321Z error: commit 238097b48f failed at 11:42:10\n\
            test\tRun tests\t2026-12-22T11:42:09.0000001Z FAIL src/lib/format.test.ts (980 ms)\n\
            test\tRun tests\t2026-12-22T11:42:09.1000001Z AssertionError: expected '7' to be '07'\n\
            test\tRun tests\t2026-12-22T11:42:09.1000009Z     at /tmp/run-17/format.test.ts:12:5\n";
        assert_eq!(fingerprint(&names, first), fingerprint(&names, again));
        // Another failure in the same check, and the same words from another check.
        assert_ne!(fingerprint(&names, first), fingerprint(&names, &again.replace("'07'", "'007'")));
        assert_ne!(fingerprint(&names, first), fingerprint(&names, &again.replace(":12:5", ":98:5").replace("FAIL src/lib/format", "FAIL src/lib/parse")));
        assert_ne!(fingerprint(&names, first), fingerprint(&["e2e".to_string()], first));
        // Fewer of the same failures is progress, not the same one.
        assert_ne!(fingerprint(&names, first), fingerprint(&names, again.split_once('\n').unwrap().1));
        // With no line that says what went wrong, the end of the log counts.
        assert_ne!(fingerprint(&names, "building\nexit code 2"), fingerprint(&names, "building\nexit code 3"));
        assert_eq!(fingerprint(&names, "took 3s\nexit code 2"), fingerprint(&names, "took 41s\nexit code 2"));
        // As runners print it: how far they were, and the thread, port and run it was in.
        let runner = "FAIL [ 60.441s] (1436/1540) app server::resizes\n thread 'server::resizes' (86891) panicked at src/server.rs:271:94: refused 127.0.0.1:63189\nhttps://github.com/acme/errors/actions/runs/51/job/61\n";
        let later = "FAIL [ 59.020s] (1201/1540) app server::resizes\n thread 'server::resizes' (4410) panicked at src/server.rs:271:94: refused 127.0.0.1:50122\nhttps://github.com/acme/errors/actions/runs/52/job/98\n";
        assert_eq!(fingerprint(&names, runner), fingerprint(&names, later));
        assert_ne!(fingerprint(&names, runner), fingerprint(&names, &later.replace("271:94", "280:9")));
        // A check run's findings, under the page of the run that made them.
        let alert = "https://github.com/acme/errors/runs/801\n| src/db.rs:14 [failure] SQL injection: This query depends on a user-provided value.";
        assert_eq!(fingerprint(&names, alert), fingerprint(&names, &alert.replace("/runs/801", "/runs/977")));
        assert_ne!(fingerprint(&names, alert), fingerprint(&names, &alert.replace("db.rs:14", "db.rs:90")));
        // Words and plain numbers that look like hex stay: they can be what differs.
        assert_ne!(fingerprint(&names, "error: port 12345678 in use"), fingerprint(&names, "error: port 87654321 in use"));
        assert_ne!(fingerprint(&names, "error: defaced"), fingerprint(&names, "error: effaced"));
    }
}
