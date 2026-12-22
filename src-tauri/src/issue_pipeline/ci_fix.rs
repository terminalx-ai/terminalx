//! Fixing failed checks by itself: the decisions, with nothing that reaches
//! GitHub or a session. What a failure calls for ([`assess`]), and whether it
//! is the one the last fix was meant to solve ([`fingerprint`]).

use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;
use sha2::{Digest, Sha256};

use crate::github::{PrCheck, PrSnapshot};

use super::gate::{self, check_bucket, CheckBucket};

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
        // Words and plain numbers that look like hex stay: they can be what differs.
        assert_ne!(fingerprint(&names, "error: port 12345678 in use"), fingerprint(&names, "error: port 87654321 in use"));
        assert_ne!(fingerprint(&names, "error: defaced"), fingerprint(&names, "error: effaced"));
    }
}
