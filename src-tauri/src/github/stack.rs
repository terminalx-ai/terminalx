//! Stacked pull request detection and bottom-to-top stack merging (PRO-257).
//!
//! Detects PR stacks from `baseRefName -> headRefName` chains returned by `gh pr list`,
//! computes blocked/needs-rebase states, and merges stacks bottom-to-top using
//! head-pinned merges while retargeting each upper PR's base after its parent merges.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{merge_pr_at, parse_pr, preferred_remote_repo, run, PinnedMerge, PullRequest, FIELDS};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackItem {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// OPEN | MERGED | CLOSED
    pub state: String,
    pub is_draft: bool,
    pub base: String,
    pub head: String,
    pub head_sha: String,
    pub is_current: bool,
    /// Nearest unmerged PR below this PR in the stack.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_by: Option<u64>,
    /// True when a lower PR merged and this open PR needs a rebase onto its updated base.
    #[serde(default)]
    pub needs_rebase: bool,
    /// Base branch this PR was retargeted to after a lower PR merged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retargeted_to: Option<String>,
    /// 1-based position from bottom (closest to trunk) to top of the stack.
    pub position: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrStack {
    /// Root trunk branch at the bottom of the stack (e.g. `main`).
    pub root_base: String,
    /// Ordered bottom-to-top (index 0 merges first).
    pub items: Vec<StackItem>,
    /// Number of currently OPEN PRs in this stack.
    pub open_count: usize,
    pub current_number: u64,
    /// When the current PR is MERGED, the next OPEN PR above it in the stack.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_open_number: Option<u64>,
    /// `"github"` (PR base chain) or `"graphite"` (`gt state`).
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackMergeEntry {
    pub number: u64,
    pub head_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackMergeFailure {
    pub number: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStackResult {
    pub merged: Vec<u64>,
    pub retargeted: Vec<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<StackMergeFailure>,
}

/// Detect the PR stack containing `current_number` from repository pull requests.
/// Returns `None` when `current_number` is standalone (fewer than 2 PRs in its chain).
pub fn detect_stack(prs: &[PullRequest], current_number: u64) -> Option<PrStack> {
    let by_number: HashMap<u64, &PullRequest> = prs.iter().map(|pr| (pr.number, pr)).collect();
    let current = *by_number.get(&current_number)?;

    // Prefer OPEN PRs over MERGED/CLOSED when mapping head branch -> PR.
    let mut by_head: HashMap<&str, &PullRequest> = HashMap::new();
    for pr in prs {
        if pr.state == "CLOSED" {
            continue;
        }
        let replace = match by_head.get(pr.head.as_str()) {
            None => true,
            Some(existing) => {
                (pr.state == "OPEN" && existing.state != "OPEN")
                    || (pr.state == existing.state && pr.number > existing.number)
            }
        };
        if replace {
            by_head.insert(pr.head.as_str(), pr);
        }
    }

    // Walk down from `current` to the root PR of the chain (guarding against cycles).
    let mut root = current;
    let mut seen_down: HashSet<u64> = HashSet::from([current.number]);
    while let Some(&parent) = by_head.get(root.base.as_str()) {
        if parent.head == parent.base || !seen_down.insert(parent.number) {
            break;
        }
        root = parent;
    }

    // Build adjacency: base branch -> child PRs (open and merged, excluding closed).
    let mut children_by_base: HashMap<&str, Vec<&PullRequest>> = HashMap::new();
    for pr in prs {
        if pr.state == "CLOSED" || pr.head == pr.base {
            continue;
        }
        children_by_base.entry(pr.base.as_str()).or_default().push(pr);
    }
    for list in children_by_base.values_mut() {
        list.sort_by_key(|pr| pr.number);
    }

    // Walk up from `root` in bottom-to-top topological order (BFS/DFS order).
    let mut ordered: Vec<&PullRequest> = Vec::new();
    let mut visited: HashSet<u64> = HashSet::new();
    let mut queue = std::collections::VecDeque::from([root]);
    while let Some(pr) = queue.pop_front() {
        if !visited.insert(pr.number) {
            continue;
        }
        ordered.push(pr);
        if let Some(children) = children_by_base.get(pr.head.as_str()) {
            for &child in children {
                if !visited.contains(&child.number) {
                    queue.push_back(child);
                }
            }
        }
    }

    // If the current PR's lower PR already merged and GitHub auto-retargeted `current`
    // onto `root_base` (e.g. `main`), check if a merged PR still shares a stack with
    // open PRs built on top of `current` (already handled above via `children_by_base`).
    if ordered.len() < 2 {
        return None;
    }

    let root_base = root.base.clone();
    let mut items = Vec::with_capacity(ordered.len());
    let mut last_open: Option<u64> = None;
    let mut any_lower_merged = false;

    for (idx, pr) in ordered.iter().enumerate() {
        let is_open = pr.state == "OPEN";
        let parent_pr = by_head.get(pr.base.as_str()).copied();
        let parent_merged = parent_pr.is_some_and(|p| p.state == "MERGED");
        let blocked_by = if is_open { last_open } else { None };
        let needs_rebase = is_open && (parent_merged || any_lower_merged || pr.merge_state == "BEHIND");
        let retargeted_to = if is_open && any_lower_merged && pr.base == root_base {
            Some(root_base.clone())
        } else {
            None
        };
        if is_open {
            last_open = Some(pr.number);
        } else if pr.state == "MERGED" {
            any_lower_merged = true;
        }
        items.push(StackItem {
            number: pr.number,
            title: pr.title.clone(),
            url: pr.url.clone(),
            state: pr.state.clone(),
            is_draft: pr.is_draft,
            base: pr.base.clone(),
            head: pr.head.clone(),
            head_sha: pr.head_sha.clone(),
            is_current: pr.number == current_number,
            blocked_by,
            needs_rebase,
            retargeted_to,
            position: idx + 1,
        });
    }

    let open_count = items.iter().filter(|item| item.state == "OPEN").count();
    let current_pos = items.iter().position(|item| item.number == current_number);
    let next_open_number = current_pos.and_then(|pos| {
        items[pos + 1..].iter().find(|item| item.state == "OPEN").map(|item| item.number)
    });

    Some(PrStack {
        root_base,
        items,
        open_count,
        current_number,
        next_open_number,
        source: "github".into(),
    })
}

/// Read the repository's PRs through `gh pr list` and detect the stack for `current_number`.
pub fn read_stack(cwd: &Path, current_number: u64) -> Result<Option<PrStack>> {
    let _request = crate::github_process::scope();
    read_stack_with(cwd, current_number, run)
}

pub(crate) fn read_stack_with(
    cwd: &Path,
    current_number: u64,
    run_fn: impl FnOnce(&Path, &[&str]) -> Result<String>,
) -> Result<Option<PrStack>> {
    let repo_override = preferred_remote_repo(cwd);
    let mut args = vec!["pr", "list", "--state", "all", "--limit", "100", "--json", FIELDS];
    if let Some(ref repo) = repo_override {
        args.extend(["--repo", repo.as_str()]);
    }
    let out = run_fn(cwd, &args)?;
    let records: Vec<Value> = serde_json::from_str(&out)?;
    let prs: Vec<PullRequest> = records.iter().map(parse_pr).collect();
    Ok(detect_stack(&prs, current_number))
}

/// Retarget a pull request's base branch via `gh pr edit <number> --base <base>`.
pub fn retarget_pr(cwd: &Path, number: u64, base: &str) -> Result<()> {
    let _request = crate::github_process::scope();
    retarget_pr_with(cwd, number, base, run)
}

pub(crate) fn retarget_pr_with(
    cwd: &Path,
    number: u64,
    base: &str,
    run_fn: impl FnOnce(&Path, &[&str]) -> Result<String>,
) -> Result<()> {
    let n = number.to_string();
    let repo_override = preferred_remote_repo(cwd);
    let mut args = vec!["pr", "edit", &n, "--base", base];
    if let Some(ref repo) = repo_override {
        args.extend(["--repo", repo.as_str()]);
    }
    run_fn(cwd, &args).map(|_| ())
}

/// Merge a stack of PRs bottom-to-top using head-pinned `merge_pr_at`, retargeting
/// each next PR's base to `root_base` after the lower PR merges, and stopping at
/// the first failure (PRO-257).
pub fn merge_stack(
    cwd: &Path,
    entries: &[StackMergeEntry],
    root_base: &str,
    method: &str,
) -> Result<MergeStackResult> {
    let _request = crate::github_process::scope();
    if entries.is_empty() {
        bail!("No pull requests to merge in this stack.");
    }
    merge_stack_with(
        entries,
        root_base,
        |entry| merge_pr_at(cwd, entry.number, method, &entry.head_sha),
        |next_number, base| retarget_pr(cwd, next_number, base),
    )
}

pub(crate) fn merge_stack_with(
    entries: &[StackMergeEntry],
    root_base: &str,
    mut merge_one: impl FnMut(&StackMergeEntry) -> Result<PinnedMerge>,
    mut retarget_one: impl FnMut(u64, &str) -> Result<()>,
) -> Result<MergeStackResult> {
    let mut merged = Vec::new();
    let mut retargeted = Vec::new();

    for (idx, entry) in entries.iter().enumerate() {
        match merge_one(entry) {
            Ok(PinnedMerge::Merged | PinnedMerge::Accepted) => {
                merged.push(entry.number);
                if let Some(next) = entries.get(idx + 1) {
                    if let Err(err) = retarget_one(next.number, root_base) {
                        return Ok(MergeStackResult {
                            merged,
                            retargeted,
                            failed: Some(StackMergeFailure {
                                number: next.number,
                                reason: format!("Merged #{}, but retargeting #{} to {root_base} failed: {err:#}", entry.number, next.number),
                            }),
                        });
                    }
                    retargeted.push(next.number);
                }
            }
            Ok(PinnedMerge::HeadMoved { head }) => {
                return Ok(MergeStackResult {
                    merged,
                    retargeted,
                    failed: Some(StackMergeFailure {
                        number: entry.number,
                        reason: format!("PR #{} head moved to {}. Refresh the stack before merging.", entry.number, &head[..head.len().min(7)]),
                    }),
                });
            }
            Ok(PinnedMerge::Refused(reason)) => {
                return Ok(MergeStackResult {
                    merged,
                    retargeted,
                    failed: Some(StackMergeFailure { number: entry.number, reason }),
                });
            }
            Err(err) => {
                return Ok(MergeStackResult {
                    merged,
                    retargeted,
                    failed: Some(StackMergeFailure {
                        number: entry.number,
                        reason: format!("{err:#}"),
                    }),
                });
            }
        }
    }

    Ok(MergeStackResult { merged, retargeted, failed: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Recorded `gh pr list --state all --json ...` output for a 3-PR stack (#779 -> #784 -> #785).
    const RECORDED_THREE_PR_STACK: &str = r#"[
      {
        "number": 785,
        "title": "Add merge stack menu entry",
        "url": "https://github.com/acme/terminalx/pull/785",
        "state": "OPEN",
        "isDraft": false,
        "baseRefName": "raccoon/stack-panel",
        "headRefName": "raccoon/stack-merge",
        "headRefOid": "3333333333333333333333333333333333333333",
        "additions": 84,
        "deletions": 12,
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "reviewDecision": "APPROVED",
        "statusCheckRollup": [{"name": "test", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "body": "Part 3 of 3",
        "author": {"login": "alice"}
      },
      {
        "number": 779,
        "title": "Detect PR base chains in github.rs",
        "url": "https://github.com/acme/terminalx/pull/779",
        "state": "OPEN",
        "isDraft": false,
        "baseRefName": "main",
        "headRefName": "raccoon/stack-detect",
        "headRefOid": "1111111111111111111111111111111111111111",
        "additions": 120,
        "deletions": 4,
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "reviewDecision": "APPROVED",
        "statusCheckRollup": [{"name": "test", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "body": "Part 1 of 3",
        "author": {"login": "alice"}
      },
      {
        "number": 784,
        "title": "Render stack card in PR panel",
        "url": "https://github.com/acme/terminalx/pull/784",
        "state": "OPEN",
        "isDraft": false,
        "baseRefName": "raccoon/stack-detect",
        "headRefName": "raccoon/stack-panel",
        "headRefOid": "2222222222222222222222222222222222222222",
        "additions": 95,
        "deletions": 7,
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "reviewDecision": "APPROVED",
        "statusCheckRollup": [{"name": "test", "status": "COMPLETED", "conclusion": "SUCCESS"}],
        "body": "Part 2 of 3",
        "author": {"login": "alice"}
      },
      {
        "number": 790,
        "title": "Unrelated PR",
        "url": "https://github.com/acme/terminalx/pull/790",
        "state": "OPEN",
        "isDraft": false,
        "baseRefName": "main",
        "headRefName": "raccoon/unrelated",
        "headRefOid": "9999999999999999999999999999999999999999",
        "additions": 5,
        "deletions": 1,
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "reviewDecision": null,
        "statusCheckRollup": [],
        "body": "",
        "author": {"login": "bob"}
      }
    ]"#;

    #[test]
    fn three_pr_stack_orders_bottom_to_top_with_blocked_by_states() {
        let stack = read_stack_with(Path::new("/repo"), 784, |_, _| Ok(RECORDED_THREE_PR_STACK.into()))
            .unwrap()
            .expect("expected 3-PR stack");
        assert_eq!(stack.root_base, "main");
        assert_eq!(stack.open_count, 3);
        assert_eq!(stack.items.iter().map(|i| i.number).collect::<Vec<_>>(), vec![779, 784, 785]);
        assert_eq!(stack.items[0].blocked_by, None);
        assert!(!stack.items[0].is_current);
        assert_eq!(stack.items[1].blocked_by, Some(779));
        assert!(stack.items[1].is_current);
        assert_eq!(stack.items[2].blocked_by, Some(784));
        assert!(!stack.items[2].is_current);

        // Standalone PR returns None.
        let standalone = read_stack_with(Path::new("/repo"), 790, |_, _| Ok(RECORDED_THREE_PR_STACK.into())).unwrap();
        assert!(standalone.is_none());
    }

    #[test]
    fn merged_lower_pr_marks_upper_prs_as_needing_rebase_and_reports_next_open() {
        let mut records: Vec<Value> = serde_json::from_str(RECORDED_THREE_PR_STACK).unwrap();
        records[1]["state"] = Value::String("MERGED".into()); // #779 merged
        let prs: Vec<PullRequest> = records.iter().map(parse_pr).collect();

        let stack = detect_stack(&prs, 779).expect("stack remains visible after lower PR merges");
        assert_eq!(stack.open_count, 2);
        assert_eq!(stack.next_open_number, Some(784));
        assert_eq!(stack.items[1].number, 784);
        assert_eq!(stack.items[1].blocked_by, None);
        assert!(stack.items[1].needs_rebase);
        assert_eq!(stack.items[2].number, 785);
        assert_eq!(stack.items[2].blocked_by, Some(784));
        assert!(stack.items[2].needs_rebase);
    }

    #[test]
    fn merge_stack_merges_bottom_to_top_retargets_next_and_stops_on_first_failure() {
        let entries = vec![
            StackMergeEntry { number: 779, head_sha: "1111111".into() },
            StackMergeEntry { number: 784, head_sha: "2222222".into() },
            StackMergeEntry { number: 785, head_sha: "3333333".into() },
        ];
        let events: std::cell::RefCell<Vec<String>> = std::cell::RefCell::new(Vec::new());
        let all_ok = merge_stack_with(
            &entries,
            "main",
            |e| {
                events.borrow_mut().push(format!("merge:{}@{}", e.number, e.head_sha));
                Ok(PinnedMerge::Merged)
            },
            |n, base| {
                events.borrow_mut().push(format!("retarget:{n}->{base}"));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(all_ok.merged, vec![779, 784, 785]);
        assert_eq!(all_ok.retargeted, vec![784, 785]);
        assert!(all_ok.failed.is_none());
        assert_eq!(
            events.into_inner(),
            vec![
                "merge:779@1111111",
                "retarget:784->main",
                "merge:784@2222222",
                "retarget:785->main",
                "merge:785@3333333",
            ]
        );

        // Failure on #784 stops before #785 is attempted.
        let mut attempted = Vec::new();
        let stopped = merge_stack_with(
            &entries,
            "main",
            |e| {
                attempted.push(e.number);
                if e.number == 784 {
                    Ok(PinnedMerge::Refused("Required status checks have not passed".into()))
                } else {
                    Ok(PinnedMerge::Merged)
                }
            },
            |_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(attempted, vec![779, 784]);
        assert_eq!(stopped.merged, vec![779]);
        assert_eq!(stopped.retargeted, vec![784]);
        assert_eq!(
            stopped.failed,
            Some(StackMergeFailure {
                number: 784,
                reason: "Required status checks have not passed".into(),
            })
        );
    }
}
