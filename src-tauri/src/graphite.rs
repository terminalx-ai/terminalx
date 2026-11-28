//! Graphite stack integration through the `gt` CLI (PRO-259).
//!
//! Strictly gated behind `Settings → Experimental → Graphite stacks` (off by default).
//! When the setting is off, TerminalX never resolves or spawns `gt`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const GT_TIMEOUT: Duration = Duration::from_secs(60);

#[cfg(target_os = "macos")]
pub const GT_INSTALL_COMMAND: &str = "brew install withgraphite/tap/graphite";
#[cfg(not(target_os = "macos"))]
pub const GT_INSTALL_COMMAND: &str = "npm install -g @withgraphite/graphite-cli@stable";

pub fn gt_install_instructions() -> String {
    if cfg!(target_os = "macos") {
        "Install the Graphite CLI (gt) with `brew install withgraphite/tap/graphite` (or `npm install -g @withgraphite/graphite-cli@stable`), then run `gt auth`.".into()
    } else {
        "Install the Graphite CLI (gt) with `npm install -g @withgraphite/graphite-cli@stable`, then run `gt auth`.".into()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphiteBranch {
    pub name: String,
    pub parent: String,
    pub needs_restack: bool,
    pub is_current: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_number: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphiteStackInfo {
    pub root_base: String,
    pub current_branch: String,
    pub current_parent: String,
    /// Ordered bottom-to-top (closest to trunk first).
    pub branches: Vec<GraphiteBranch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum GraphiteState {
    Disabled,
    MissingCli {
        #[serde(rename = "installCommand")]
        install_command: String,
        instructions: String,
    },
    NotStacked,
    Ready {
        stack: GraphiteStackInfo,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphiteSyncResult {
    pub ok: bool,
    pub output: String,
}

#[derive(Debug, Clone)]
struct RawBranchEntry {
    trunk: bool,
    needs_restack: bool,
    parent: Option<String>,
    children: Vec<String>,
    pr_number: Option<u64>,
}

fn is_enabled() -> bool {
    crate::store::settings::load().experimental.graphite_stacks
}

/// Read the current workspace's Graphite stack via `gt state`.
/// Never resolves or runs `gt` when `experimental.graphite_stacks` is false.
pub fn state(cwd: &Path) -> Result<GraphiteState> {
    let enabled = is_enabled();
    if !enabled {
        return Ok(GraphiteState::Disabled);
    }
    let current_branch = crate::git::work_status(cwd).branch;
    let remote_url = crate::git::remote_url(cwd);
    state_with(
        cwd,
        enabled,
        || crate::binpath::resolve("gt"),
        run_gt,
        current_branch.as_deref(),
        remote_url.as_deref(),
    )
}

pub(crate) fn state_with(
    cwd: &Path,
    enabled: bool,
    resolve_gt: impl FnOnce() -> Option<PathBuf>,
    run_fn: impl FnOnce(&Path, &Path, &[&str]) -> Result<String>,
    current_branch: Option<&str>,
    remote_url: Option<&str>,
) -> Result<GraphiteState> {
    if !enabled {
        return Ok(GraphiteState::Disabled);
    }
    let Some(gt_bin) = resolve_gt() else {
        return Ok(GraphiteState::MissingCli {
            install_command: GT_INSTALL_COMMAND.to_string(),
            instructions: gt_install_instructions(),
        });
    };
    let Some(current) = current_branch.filter(|b| !b.trim().is_empty()) else {
        return Ok(GraphiteState::NotStacked);
    };
    let out = run_fn(&gt_bin, cwd, &["state"])?;
    match parse_gt_state(&out, current, remote_url)? {
        Some(stack) => Ok(GraphiteState::Ready { stack }),
        None => Ok(GraphiteState::NotStacked),
    }
}

/// Run `gt stack sync` in `cwd`.
/// Never resolves or runs `gt` when `experimental.graphite_stacks` is false.
pub fn sync(cwd: &Path) -> Result<GraphiteSyncResult> {
    let enabled = is_enabled();
    sync_with(cwd, enabled, || crate::binpath::resolve("gt"), run_gt)
}

pub(crate) fn sync_with(
    cwd: &Path,
    enabled: bool,
    resolve_gt: impl FnOnce() -> Option<PathBuf>,
    mut run_fn: impl FnMut(&Path, &Path, &[&str]) -> Result<String>,
) -> Result<GraphiteSyncResult> {
    if !enabled {
        bail!("Graphite stacks is off in Settings → Experimental.");
    }
    let Some(gt_bin) = resolve_gt() else {
        bail!("{}", gt_install_instructions());
    };
    match run_fn(&gt_bin, cwd, &["stack", "sync", "--no-interactive"]) {
        Ok(output) => Ok(GraphiteSyncResult { ok: true, output: output.trim().to_string() }),
        Err(first_err) => {
            let msg = format!("{first_err:#}");
            if msg.contains("Unknown argument") || msg.contains("unknown option") || msg.contains("--no-interactive") {
                let output = run_fn(&gt_bin, cwd, &["stack", "sync"])?;
                Ok(GraphiteSyncResult { ok: true, output: output.trim().to_string() })
            } else {
                Err(first_err)
            }
        }
    }
}

/// Parse `gt state` JSON into the bottom-to-top stack containing `current_branch`.
pub(crate) fn parse_gt_state(
    json: &str,
    current_branch: &str,
    remote_url: Option<&str>,
) -> Result<Option<GraphiteStackInfo>> {
    let root_value: Value = serde_json::from_str(json).context("parse gt state output")?;
    let Some(map) = root_value.as_object() else {
        bail!("gt state did not return a JSON object");
    };
    if map.is_empty() {
        return Ok(None);
    }

    let mut entries: HashMap<String, RawBranchEntry> = HashMap::with_capacity(map.len());
    for (name, val) in map {
        let Some(obj) = val.as_object() else { continue };
        let trunk = obj.get("trunk").and_then(Value::as_bool).unwrap_or(false);
        let needs_restack = obj
            .get("needs_restack")
            .or_else(|| obj.get("needsRestack"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let parent = obj
            .get("parents")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|item| item.get("ref").and_then(Value::as_str).or_else(|| item.as_str()))
            .or_else(|| obj.get("parent").and_then(Value::as_str))
            .map(str::to_string);
        let children = obj
            .get("children")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.get("ref").and_then(Value::as_str).or_else(|| item.as_str()))
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let pr_number = obj
            .get("pr_number")
            .or_else(|| obj.get("prNumber"))
            .or_else(|| obj.get("pr").and_then(|p| p.get("number")))
            .and_then(Value::as_u64);
        entries.insert(
            name.clone(),
            RawBranchEntry { trunk, needs_restack, parent, children, pr_number },
        );
    }

    let Some(current_entry) = entries.get(current_branch) else {
        return Ok(None);
    };
    if current_entry.trunk {
        return Ok(None);
    }

    // Walk down from current_branch to the lowest non-trunk branch in this stack.
    let mut lowest = current_branch.to_string();
    let mut seen_down = HashSet::from([lowest.clone()]);
    let mut root_base = current_entry.parent.clone().unwrap_or_else(|| "main".into());
    while let Some(parent_name) = entries.get(&lowest).and_then(|e| e.parent.clone()) {
        if let Some(parent_entry) = entries.get(&parent_name) {
            if parent_entry.trunk {
                root_base = parent_name;
                break;
            }
            if !seen_down.insert(parent_name.clone()) {
                break;
            }
            lowest = parent_name;
        } else {
            root_base = parent_name;
            break;
        }
    }

    // Build reverse adjacency from `parent` links as well as explicit `children` arrays.
    let mut children_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    for (name, entry) in &entries {
        if entry.trunk {
            continue;
        }
        if let Some(ref p) = entry.parent {
            let list = children_by_parent.entry(p.clone()).or_default();
            if !list.contains(name) {
                list.push(name.clone());
            }
        }
        for child in &entry.children {
            let list = children_by_parent.entry(name.clone()).or_default();
            if !list.contains(child) {
                list.push(child.clone());
            }
        }
    }
    for list in children_by_parent.values_mut() {
        list.sort();
    }

    // Walk up bottom-to-top from `lowest`.
    let mut ordered = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = VecDeque::from([lowest]);
    while let Some(name) = queue.pop_front() {
        if !visited.insert(name.clone()) {
            continue;
        }
        let Some(entry) = entries.get(&name) else { continue };
        if entry.trunk {
            continue;
        }
        ordered.push(GraphiteBranch {
            name: name.clone(),
            parent: entry.parent.clone().unwrap_or_else(|| root_base.clone()),
            needs_restack: entry.needs_restack,
            is_current: name == current_branch,
            pr_number: entry.pr_number,
        });
        if let Some(children) = children_by_parent.get(&name) {
            for child in children {
                if !visited.contains(child) {
                    queue.push_back(child.clone());
                }
            }
        }
    }

    if ordered.is_empty() {
        return Ok(None);
    }

    let current_parent = entries
        .get(current_branch)
        .and_then(|e| e.parent.clone())
        .unwrap_or_else(|| root_base.clone());
    let current_pr = entries.get(current_branch).and_then(|e| e.pr_number);
    let stack_url = remote_url.and_then(|url| graphite_stack_url(url, current_pr));

    Ok(Some(GraphiteStackInfo {
        root_base,
        current_branch: current_branch.to_string(),
        current_parent,
        branches: ordered,
        stack_url,
    }))
}

/// Build a Graphite web URL for a GitHub remote URL (`git@github.com:o/r.git` or `https://github.com/o/r`).
pub(crate) fn graphite_stack_url(remote_url: &str, pr_number: Option<u64>) -> Option<String> {
    let trimmed = remote_url.trim().trim_end_matches('/').trim_end_matches(".git");
    let path = trimmed
        .strip_prefix("https://github.com/")
        .or_else(|| trimmed.strip_prefix("http://github.com/"))
        .or_else(|| trimmed.strip_prefix("git@github.com:"))
        .or_else(|| trimmed.strip_prefix("ssh://git@github.com/"))?;
    let mut parts = path.split('/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    if owner.is_empty() || repo.is_empty() {
        return None;
    }
    match pr_number {
        Some(n) => Some(format!("https://app.graphite.dev/github/pr/{owner}/{repo}/{n}")),
        None => Some(format!("https://app.graphite.dev/github/pr/{owner}/{repo}")),
    }
}

fn run_gt(gt_bin: &Path, cwd: &Path, args: &[&str]) -> Result<String> {
    let mut child = Command::new(gt_bin)
        .args(args)
        .current_dir(cwd)
        .env("PATH", crate::binpath::login_path())
        .env("NO_COLOR", "1")
        .env("CI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("spawn gt {}", args.join(" ")))?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + GT_TIMEOUT;
    let status = loop {
        if let Some(status) = child.try_wait().context("wait for gt")? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("gt {} timed out after {}s", args.join(" "), GT_TIMEOUT.as_secs());
        }
        std::thread::sleep(Duration::from_millis(25));
    };

    let stdout = String::from_utf8_lossy(&out_thread.join().unwrap_or_default()).to_string();
    let stderr = String::from_utf8_lossy(&err_thread.join().unwrap_or_default()).to_string();
    if !status.success() {
        let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
        return Err(anyhow!(
            "gt {} failed: {}",
            args.join(" "),
            if detail.is_empty() { "non-zero exit status" } else { detail }
        ));
    }
    Ok(stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORDED_GT_STATE: &str = r#"{
        "main": {
            "trunk": true,
            "needs_restack": false,
            "parents": [],
            "children": [{ "ref": "feat/auth-1" }]
        },
        "feat/auth-1": {
            "trunk": false,
            "needs_restack": false,
            "parents": [{ "ref": "main" }],
            "children": [{ "ref": "feat/auth-2" }]
        },
        "feat/auth-2": {
            "trunk": false,
            "needs_restack": true,
            "parents": [{ "ref": "feat/auth-1" }],
            "children": [{ "ref": "feat/auth-3" }]
        },
        "feat/auth-3": {
            "trunk": false,
            "needs_restack": true,
            "parents": [{ "ref": "feat/auth-2" }],
            "children": []
        }
    }"#;

    #[test]
    fn disabled_setting_never_resolves_or_runs_gt() {
        let state = state_with(
            Path::new("/tmp"),
            false,
            || panic!("gt must never be resolved when Graphite stacks is off"),
            |_, _, _| panic!("gt must never be executed when Graphite stacks is off"),
            Some("feat/auth-2"),
            Some("git@github.com:acme/app.git"),
        )
        .unwrap();
        assert_eq!(state, GraphiteState::Disabled);

        let sync_err = sync_with(
            Path::new("/tmp"),
            false,
            || panic!("gt must never be resolved when Graphite stacks is off"),
            |_, _, _| panic!("gt must never be executed when Graphite stacks is off"),
        )
        .unwrap_err();
        assert!(sync_err.to_string().contains("Graphite stacks is off"));
    }

    #[test]
    fn missing_gt_returns_clear_install_instructions() {
        let state = state_with(
            Path::new("/tmp"),
            true,
            || None,
            |_, _, _| panic!("gt must not run when binary is missing"),
            Some("feat/auth-2"),
            None,
        )
        .unwrap();
        match state {
            GraphiteState::MissingCli { install_command, instructions } => {
                assert!(!install_command.is_empty());
                assert!(instructions.contains("gt"));
                assert!(instructions.contains("gt auth"));
            }
            other => panic!("expected MissingCli, got {other:?}"),
        }
    }

    #[test]
    fn parses_recorded_gt_state_in_bottom_to_top_order_with_restack_and_parent() {
        let state = state_with(
            Path::new("/tmp"),
            true,
            || Some(PathBuf::from("/usr/local/bin/gt")),
            |_, _, args| {
                assert_eq!(args, &["state"]);
                Ok(RECORDED_GT_STATE.to_string())
            },
            Some("feat/auth-2"),
            Some("git@github.com:acme/app.git"),
        )
        .unwrap();
        let GraphiteState::Ready { stack } = state else {
            panic!("expected Ready, got {state:?}");
        };
        assert_eq!(stack.root_base, "main");
        assert_eq!(stack.current_branch, "feat/auth-2");
        assert_eq!(stack.current_parent, "feat/auth-1");
        assert_eq!(stack.stack_url.as_deref(), Some("https://app.graphite.dev/github/pr/acme/app"));
        let names: Vec<&str> = stack.branches.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, vec!["feat/auth-1", "feat/auth-2", "feat/auth-3"]);
        assert!(!stack.branches[0].needs_restack);
        assert!(stack.branches[1].needs_restack && stack.branches[1].is_current);
        assert!(stack.branches[2].needs_restack);
    }

    #[test]
    fn sync_runs_gt_stack_sync_and_falls_back_if_flag_unsupported() {
        let mut calls: Vec<Vec<String>> = Vec::new();
        let res = sync_with(
            Path::new("/tmp"),
            true,
            || Some(PathBuf::from("/usr/local/bin/gt")),
            |_, _, args| {
                calls.push(args.iter().map(|s| s.to_string()).collect());
                if args.contains(&"--no-interactive") {
                    bail!("Unknown argument: --no-interactive");
                }
                Ok("Synced 3 branches".into())
            },
        )
        .unwrap();
        assert!(res.ok);
        assert_eq!(res.output, "Synced 3 branches");
        assert_eq!(
            calls,
            vec![
                vec!["stack", "sync", "--no-interactive"],
                vec!["stack", "sync"],
            ]
        );
    }

    #[test]
    fn graphite_stack_url_handles_https_and_ssh_remotes() {
        assert_eq!(
            graphite_stack_url("https://github.com/acme/app.git", Some(42)).as_deref(),
            Some("https://app.graphite.dev/github/pr/acme/app/42")
        );
        assert_eq!(
            graphite_stack_url("git@github.com:acme/app.git", None).as_deref(),
            Some("https://app.graphite.dev/github/pr/acme/app")
        );
    }
}
