use super::*;
use serde_json::{json, Value};

const PR: &str = "https://github.com/terminalx-ai/terminalx/pull/809";
const RUN: &str = "https://github.com/terminalx-ai/terminalx/actions/runs/42294938164";
const HEAD_SHA: &str = "1111111111111111111111111111111111111111";
// Recorded with gh run view 42294938164 --repo terminalx-ai/terminalx
// --json jobs / --log-failed on 2026-11-07. The log fixture retains only a
// failure excerpt, excluding environment/setup output; job metadata is projected.
const RECORDED_LOG: &str = include_str!("fixtures/failed-output.txt");

fn rerun_metadata() -> (Value, Value) {
    (json!({ "databaseId": 42294938164_u64, "headSha": HEAD_SHA }),
        json!({ "url": PR, "state": "OPEN", "headRefOid": HEAD_SHA }))
}

#[test]
fn maps_recorded_actions_job_urls_without_confusing_run_and_job_ids() {
    let recorded: Value = serde_json::from_str(include_str!("fixtures/run-jobs.json")).unwrap();
    for job in recorded["jobs"].as_array().unwrap() {
        assert_eq!(map_check(PR, job["url"].as_str().unwrap()), Some(ActionsCheck {
            run_id: 42294938164, job_id: job["databaseId"].as_u64(),
        }));
    }
    assert_eq!(map_check(PR, RUN), Some(ActionsCheck { run_id: 42294938164, job_id: None }));
    assert_eq!(map_check(PR, &format!("{RUN}/attempts/2/job/90?check_suite_focus=true#step:1")), Some(ActionsCheck { run_id: 42294938164, job_id: Some(90) }));
    assert_eq!(map_check(PR, &format!("{RUN}/attempts/2")), Some(ActionsCheck { run_id: 42294938164, job_id: None }));
    assert_eq!(map_check("https://git.example.com/team/repo/pull/1", "https://git.example.com/team/repo/actions/runs/123/job/456").unwrap().run_id, 123);
}

#[test]
fn rejects_foreign_ci_malformed_urls_and_legacy_job_ids_as_runs() {
    for url in [
        "https://circleci.com/terminalx-ai/terminalx/actions/runs/123",
        "https://github.com/other/repo/actions/runs/123",
        "https://github.com.evil.test/terminalx-ai/terminalx/actions/runs/123",
        "http://github.com/terminalx-ai/terminalx/actions/runs/123",
        "https://user@github.com/terminalx-ai/terminalx/actions/runs/123",
        "https://github.com/terminalx-ai/terminalx/actions/runs/0",
        "https://github.com/terminalx-ai/terminalx/actions/runs/--help",
        "https://github.com/terminalx-ai/terminalx/actions/runs/123/job/0",
        "https://github.com/terminalx-ai/terminalx/actions/runs/123/unexpected",
        "https://github.com/terminalx-ai/terminalx/runs/456?check_suite_focus=true",
    ] {
        assert_eq!(map_check(PR, url), None, "{url}");
    }
    assert!(map_check("not a PR URL", RUN).is_none());
}

#[test]
fn commands_pin_repository_and_rerun_the_workflow_not_the_job() {
    let check_url = format!("{RUN}/job/128157610557");
    let check = map_check(PR, &check_url).unwrap();
    assert_eq!(log_args(&repository(PR).unwrap(), &check, true), ["run", "view", "42294938164", "--repo", "github.com/terminalx-ai/terminalx", "--log-failed", "--job", "128157610557"]);
    for failed in [true, false] {
        let (target, pr) = rerun_metadata();
        let mut calls = 0;
        rerun_with(Path::new("."), PR, &check_url, failed, |_, args| {
            calls += 1;
            match calls {
                1 => {
                    assert_eq!(args, ["run", "view", "42294938164", "--repo", "github.com/terminalx-ai/terminalx", "--json", "databaseId,headSha"]);
                    Ok(target.to_string())
                }
                2 => {
                    assert_eq!(args, ["pr", "view", "809", "--repo", "github.com/terminalx-ai/terminalx", "--json", "url,state,headRefOid"]);
                    Ok(pr.to_string())
                }
                3 => {
                    let mut expected = vec!["run", "rerun", "42294938164", "--repo", "github.com/terminalx-ai/terminalx"];
                    if failed { expected.push("--failed"); }
                    assert_eq!(args, expected);
                    Ok(String::new())
                }
                _ => panic!("unexpected GitHub command: {args:?}"),
            }
        }).unwrap();
        assert_eq!(calls, 3);
    }
    assert!(rerun_with(Path::new("."), PR, RUN, true, |_, _| bail!("not authorized")).unwrap_err().to_string().contains("not authorized"));
    assert!(rerun_with(Path::new("."), PR, "https://ci.example.com/build/1", true, |_, _| unreachable!()).is_err());
    assert_eq!(repository("https://git.example.com:8443/team/repo/pull/1").unwrap(), "git.example.com:8443/team/repo");
}

#[test]
fn log_download_checks_the_jobs_owning_run_before_reading_output() {
    let recorded: Value = serde_json::from_str(include_str!("fixtures/run-jobs.json")).unwrap();
    let job = recorded["jobs"].as_array().unwrap().last().unwrap();
    for run_id in [Some(42294938164_u64), Some(99), None] {
        let mut downloaded = false;
        let result = log_with(Path::new("."), PR, job["url"].as_str().unwrap(), true, |_, args| {
            assert_eq!(args, ["run", "view", "--job", "128157610557", "--repo", "github.com/terminalx-ai/terminalx", "--json", "databaseId"]);
            Ok(json!({ "databaseId": run_id }).to_string())
        }, |_, args| {
            downloaded = true;
            assert_eq!(args, ["run", "view", "42294938164", "--repo", "github.com/terminalx-ai/terminalx", "--log-failed", "--job", "128157610557"]);
            Ok(CheckLog { text: RECORDED_LOG.into(), truncated: false })
        });
        assert_eq!(result.is_ok(), run_id == Some(42294938164));
        assert_eq!(downloaded, result.is_ok());
    }
    assert!(log_with(Path::new("."), PR, job["url"].as_str().unwrap(), true,
        |_, _| bail!("Job lookup denied"), |_, _| panic!("must not download after a failed lookup")).is_err());
    assert_eq!(log_with(Path::new("."), PR, RUN, true,
        |_, _| panic!("a workflow URL has no job to resolve"),
        |_, _| Ok(CheckLog { text: RECORDED_LOG.into(), truncated: false })).unwrap().text, RECORDED_LOG);
}

#[test]
fn reruns_reject_other_commits_closed_prs_and_incomplete_evidence_without_writing() {
    for case in ["other run", "deploy on main", "head moved", "closed", "merged", "different PR", "missing run head", "missing PR head", "both heads empty"] {
        let (mut target, mut pr) = rerun_metadata();
        match case {
            "other run" => target["databaseId"] = json!(99),
            "deploy on main" => { target["headSha"] = json!("2222222222222222222222222222222222222222"); target["headBranch"] = json!("main"); }
            "head moved" => pr["headRefOid"] = json!("2222222222222222222222222222222222222222"),
            "closed" => pr["state"] = json!("CLOSED"),
            "merged" => pr["state"] = json!("MERGED"),
            "different PR" => pr["url"] = json!("https://github.com/terminalx-ai/terminalx/pull/810"),
            "missing run head" => target["headSha"] = Value::Null,
            "missing PR head" => pr["headRefOid"] = Value::Null,
            "both heads empty" => { target["headSha"] = json!(""); pr["headRefOid"] = json!(""); }
            _ => unreachable!(),
        }
        for failed in [true, false] {
            let mut reads = 0;
            let result = rerun_with(Path::new("."), PR, RUN, failed, |_, args| {
                reads += 1;
                match &args[..2] {
                    ["run", "view"] => Ok(target.to_string()),
                    ["pr", "view"] => Ok(pr.to_string()),
                    _ => panic!("{case}: must not re-run without matching head evidence: {args:?}"),
                }
            });
            assert!(result.is_err(), "{case}");
            assert!((1..=2).contains(&reads), "{case}");
        }
    }
}

#[test]
fn a_failed_pr_read_never_reaches_the_rerun_command() {
    let (target, _) = rerun_metadata();
    let mut reads = 0;
    let error = rerun_with(Path::new("."), PR, RUN, true, |_, args| {
        reads += 1;
        match &args[..2] {
            ["run", "view"] => Ok(target.to_string()),
            ["pr", "view"] => bail!("PR lookup denied"),
            _ => panic!("must not re-run after a failed lookup"),
        }
    }).unwrap_err();
    assert_eq!(reads, 2);
    assert!(error.to_string().contains("PR lookup denied"));
}

#[cfg(unix)]
#[test]
fn a_helper_retaining_log_pipes_cannot_hold_the_viewer_forever() {
    let mut command = std::process::Command::new("/bin/sh");
    command.args(["-c", "sleep 30 & exit 0"]);
    let start = std::time::Instant::now();
    assert!(log_output(command, std::time::Duration::from_millis(200)).unwrap_err().to_string().contains("Timed out"));
    assert!(start.elapsed() < std::time::Duration::from_secs(10));
}

#[test]
fn trims_recorded_output_to_a_hard_byte_limit_and_keeps_the_failure_tail() {
    assert_eq!(trim_log(RECORDED_LOG, LOG_LIMIT).text, RECORDED_LOG);
    assert!(!trim_log(RECORDED_LOG, LOG_LIMIT).truncated);
    let long = format!("{}{}", "setup\n".repeat(LOG_LIMIT), RECORDED_LOG);
    let trimmed = trim_log(&long, LOG_LIMIT);
    assert!(trimmed.truncated);
    assert!(trimmed.text.starts_with(TRIMMED));
    assert!(trimmed.text.ends_with(RECORDED_LOG));
    assert!(trimmed.text.len() <= LOG_LIMIT);
    let streamed = read_tail(long.as_bytes(), LOG_LIMIT).unwrap();
    assert!(streamed.truncated);
    assert_eq!(streamed.text, trimmed.text);
    for limit in 0..100 {
        let unicode = trim_log(&"é🙂失敗".repeat(100), limit);
        assert!(unicode.text.len() <= limit);
    }
    let invalid = read_tail(&[255u8; 100][..], 64).unwrap();
    assert!(invalid.text.len() <= 64);
    assert!(invalid.truncated);
}

#[test]
fn all_failed_runs_share_one_attachment_budget_and_each_run_is_loaded_once() {
    let mut pr = super::super::parse_pr(&json!({ "url": PR, "statusCheckRollup": [
        { "name": "test", "conclusion": "FAILURE", "detailsUrl": format!("{RUN}/job/1") },
        { "name": "lint", "conclusion": "FAILURE", "detailsUrl": format!("{RUN}/job/2") },
        { "name": "other", "conclusion": "FAILURE", "detailsUrl": "https://github.com/terminalx-ai/terminalx/actions/runs/22/job/3" },
        { "name": "external", "state": "FAILURE", "targetUrl": "https://ci.example.com/4" },
        { "name": "pass", "conclusion": "SUCCESS", "detailsUrl": "https://github.com/terminalx-ai/terminalx/actions/runs/33/job/4" }
    ] }));
    assert_eq!(pr.checks[0].actions, Some(ActionsCheck { run_id: 42294938164, job_id: Some(1) }));
    assert!(pr.checks[3].actions.is_none());
    let mut loaded = Vec::new();
    let log = collect_failed_logs(&pr, |check| {
        loaded.push(check.run_id);
        assert!(check.job_id.is_none());
        Ok(CheckLog { text: RECORDED_LOG.repeat(200), truncated: false })
    }).unwrap();
    assert_eq!(loaded, [22, 42294938164]);
    assert!(log.truncated);
    assert!(log.text.len() <= LOG_LIMIT);
    assert!(log.text.contains("Untrusted CI output follows"));
    for id in loaded { assert!(log.text.contains(&format!("=== Actions run {id} ==="))); }
    assert!(collect_failed_logs(&pr, |_| bail!("log expired")).is_err());
    let empty = collect_failed_logs(&pr, |_| Ok(CheckLog { text: String::new(), truncated: false })).unwrap();
    assert!(empty.text.contains("No failed step log output was returned"));
    assert!(empty.text.contains(RUN));
    pr.checks.clear();
    assert!(collect_failed_logs(&pr, |_| unreachable!()).is_err());
}

fn failed_check(name: &str, url: &str) -> crate::github::PrCheck {
    serde_json::from_value(json!({ "name": name, "state": "failure", "url": url })).unwrap()
}

#[test]
fn a_runs_try_is_read_from_that_run_alone() {
    let answer = |run: Value| attempts_with(PR, &[42294938164], |args| {
        assert_eq!(args, ["run", "view", "42294938164", "--repo", "github.com/terminalx-ai/terminalx", "--json", "databaseId,attempt,status"]);
        Ok(run.to_string())
    });
    let read = |attempt, finished| vec![RunAttempt { run_id: 42294938164, attempt, finished }];
    assert_eq!(answer(json!({ "databaseId": 42294938164_u64, "attempt": 2, "status": "completed" })).unwrap(), read(2, true));
    assert_eq!(answer(json!({ "databaseId": 42294938164_u64, "attempt": 1, "status": "in_progress" })).unwrap(), read(1, false));
    // What GitHub leaves out is an error, never a first try.
    for run in [json!({ "databaseId": 7, "attempt": 1, "status": "completed" }), json!({ "databaseId": 42294938164_u64, "status": "completed" }), json!({ "databaseId": 42294938164_u64, "attempt": 0 })] {
        assert!(answer(run.clone()).is_err(), "{run}");
    }
}

#[test]
fn logs_for_a_fix_are_of_the_named_checks_and_never_a_sentence_in_their_place() {
    let other = "https://github.com/terminalx-ai/terminalx/actions/runs/7/job/1";
    let checks = [failed_check("lint", &format!("{RUN}/job/1")), failed_check("test", &format!("{RUN}/job/2")), failed_check("docs", other)];
    let mut loaded = Vec::new();
    let text = logs_of_with(PR, &checks, |run| {
        loaded.push((run.run_id, run.job_id));
        Ok(CheckLog { text: if run.run_id == 7 { "docs broke".into() } else { RECORDED_LOG.into() }, truncated: false })
    }).unwrap();
    assert_eq!(loaded, [(7, None), (42294938164, None)], "each run once");
    assert!(text.contains("docs broke") && text.contains("=== Actions run 42294938164 ===") && text.len() <= LOG_LIMIT);

    let error = |checks: &[crate::github::PrCheck], log: Result<CheckLog>| {
        let mut log = Some(log);
        format!("{:#}", logs_of_with(PR, checks, |_| log.take().unwrap()).unwrap_err())
    };
    let empty = || Ok(CheckLog { text: " \n".into(), truncated: false });
    assert!(error(&checks[..2], empty()).contains("lint, test"), "says whose log is empty");
    assert!(error(&checks[..1], Err(anyhow::anyhow!("log expired"))).contains("log expired"));
    assert!(error(&[failed_check("jenkins", "https://ci.example.com/1")], empty()).contains("jenkins"));
    assert!(logs_of_with(PR, &[], |_| unreachable!()).is_err());
}
