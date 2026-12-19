//! Live output reading and termination for agent background tasks.
//!
//! Background commands started by agents (Claude Code `Bash(run_in_background)`,
//! Antigravity `run_command`, Codex shell tasks, etc.) write output to temp/log
//! files and run as child/group processes under the agent's leader PID. This
//! module safely resolves and tails those output files and terminates a single
//! background task's process subtree without touching the parent agent.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Result;
use serde::{Deserialize, Serialize};

/// Maximum bytes read on an initial open when a task log is already large.
const MAX_INITIAL_BYTES: u64 = 256 * 1024;
/// Maximum bytes read in a single incremental poll chunk.
const MAX_CHUNK_BYTES: usize = 256 * 1024;
/// Maximum trace bytes persisted inside a `background_task_cancelled` transcript event.
pub const MAX_CANCELLED_TRACE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundTaskOutput {
    pub content: String,
    pub offset: u64,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KillBackgroundTaskResult {
    pub killed: bool,
    pub pids: Vec<u32>,
    pub dismissed: bool,
}

#[derive(Debug, Clone, Default)]
pub struct KillBackgroundTaskRequest<'a> {
    pub session_id: &'a str,
    pub tab_id: Option<&'a str>,
    pub task_id: &'a str,
    pub label: Option<&'a str>,
    pub command: Option<&'a str>,
    pub cwd: Option<&'a str>,
    pub output_file: Option<&'a str>,
    pub output: Option<&'a str>,
    pub kind: Option<&'a str>,
}

/// Extract a background task output file path from provider tool result text
/// (e.g. Claude Code's `Output is being written to: /tmp/tasks/b3a8zex3u.output`).
pub fn extract_output_file(text: &str) -> Option<String> {
    if let Some(start) = text.find("<output-file>") {
        let rest = &text[start + "<output-file>".len()..];
        if let Some(end) = rest.find("</output-file>") {
            let candidate = clean_path_token(&rest[..end]);
            if !candidate.is_empty() {
                return Some(candidate);
            }
        }
    }

    const MARKERS: &[&str] = &[
        "Output is being written to:",
        "Task logs are available at:",
        "Output file:",
        "output file:",
        "output_file:",
        "Log file:",
        "log file:",
    ];
    for line in text.lines() {
        for marker in MARKERS {
            if let Some(idx) = line.find(marker) {
                let after = line[idx + marker.len()..].trim();
                let token = extract_leading_path(after);
                if !token.is_empty() {
                    return Some(token);
                }
            }
        }
    }
    None
}

fn extract_leading_path(after: &str) -> String {
    let trimmed = after.trim_start();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(quoted) = trimmed.strip_prefix('"').and_then(|s| s.split('"').next()) {
        return clean_path_token(quoted);
    }
    if let Some(quoted) = trimmed.strip_prefix('\'').and_then(|s| s.split('\'').next()) {
        return clean_path_token(quoted);
    }
    if let Some(quoted) = trimmed.strip_prefix('`').and_then(|s| s.split('`').next()) {
        return clean_path_token(quoted);
    }
    // Paths in tool output may end at whitespace or sentence-ending punctuation.
    let token = trimmed.split_whitespace().next().unwrap_or("");
    clean_path_token(token)
}

fn clean_path_token(raw: &str) -> String {
    let mut s = raw.trim().trim_matches(|c| matches!(c, '"' | '\'' | '`'));
    if let Some(rest) = s.strip_prefix("file://") {
        s = rest;
    }
    // Strip trailing sentence punctuation without stripping a trailing extension.
    while let Some(last) = s.chars().last() {
        if matches!(last, '.' | ',' | ';' | ')' | ']') {
            s = &s[..s.len() - last.len_utf8()];
        } else {
            break;
        }
    }
    let s = s.trim();
    if s.starts_with('/') || s.starts_with("~/") || (s.len() >= 3 && s.as_bytes()[1] == b':' && matches!(s.as_bytes()[2], b'\\' | b'/')) {
        s.to_string()
    } else {
        String::new()
    }
}

/// Allowed temp directories where agent background task output files may live.
fn allowed_temp_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let push_root = |roots: &mut Vec<PathBuf>, p: PathBuf| {
        if let Ok(canon) = std::fs::canonicalize(&p) {
            if !roots.contains(&canon) {
                roots.push(canon);
            }
        } else if !roots.contains(&p) {
            roots.push(p);
        }
    };
    push_root(&mut roots, std::env::temp_dir());
    #[cfg(unix)]
    {
        push_root(&mut roots, PathBuf::from("/tmp"));
        push_root(&mut roots, PathBuf::from("/private/tmp"));
    }
    roots
}

fn has_task_log_extension(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref(),
        Some("output" | "log")
    )
}

fn is_in_antigravity_tasks_dir(canon: &Path) -> bool {
    let Some(home) = dirs::home_dir() else { return false };
    let brain = home.join(".gemini").join("antigravity-cli").join("brain");
    let brain = std::fs::canonicalize(&brain).unwrap_or(brain);
    let Ok(rel) = canon.strip_prefix(&brain) else { return false };
    let parts: Vec<_> = rel.components().collect();
    // Expect strictly: <conv>/.system_generated/tasks/<file>.log
    parts.len() == 4
        && parts[1].as_os_str() == ".system_generated"
        && parts[2].as_os_str() == "tasks"
}

fn is_in_temp_tasks_dir(canon: &Path) -> bool {
    let parent_is_tasks = canon
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        == Some("tasks");
    if !parent_is_tasks {
        return false;
    }
    allowed_temp_roots().iter().any(|root| canon.starts_with(root))
}

/// Validate that `path` resolves to an existing regular `.output`/`.log` file
/// strictly inside a task-output directory (never credentials, configs, or DBs).
pub fn validate_output_path(path: &Path) -> Option<PathBuf> {
    let canon = std::fs::canonicalize(path).ok()?;
    if !canon.is_file() || !has_task_log_extension(&canon) {
        return None;
    }
    if is_in_temp_tasks_dir(&canon) || is_in_antigravity_tasks_dir(&canon) {
        Some(canon)
    } else {
        None
    }
}

fn safe_task_leaf(task_id: &str) -> Option<&str> {
    let trimmed = task_id.trim();
    if trimmed.is_empty() || trimmed.contains("..") || trimmed.contains('\0') {
        return None;
    }
    let leaf = trimmed.rsplit('/').next().unwrap_or(trimmed);
    if !leaf.is_empty() && leaf.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)) {
        Some(leaf)
    } else {
        None
    }
}

/// Best-effort discovery of a Claude/agent task output file when the caller only
/// has a `task_id` (e.g. `b3a8zex3u`).
pub fn discover_output_file(task_id: &str) -> Option<PathBuf> {
    let leaf = safe_task_leaf(task_id)?;

    // Antigravity CLI background task logs live at:
    // ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/tasks/<task-id>.log
    if let Some((conv, sub)) = task_id.trim().split_once('/') {
        let conv_safe = !conv.is_empty()
            && !conv.contains("..")
            && !conv.contains('/')
            && conv.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
        let sub_safe = !sub.is_empty()
            && !sub.contains("..")
            && !sub.contains('/')
            && sub.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b));
        if conv_safe && sub_safe {
            if let Some(home) = dirs::home_dir() {
                let candidate = home
                    .join(".gemini")
                    .join("antigravity-cli")
                    .join("brain")
                    .join(conv)
                    .join(".system_generated")
                    .join("tasks")
                    .join(format!("{sub}.log"));
                if let Some(valid) = validate_output_path(&candidate) {
                    return Some(valid);
                }
            }
        }
    }

    let filename = format!("{leaf}.output");
    let mut candidates = Vec::new();
    candidates.push(std::env::temp_dir().join("tasks").join(&filename));
    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/tmp/tasks").join(&filename));
        candidates.push(PathBuf::from("/private/tmp/tasks").join(&filename));
    }
    for candidate in candidates {
        if let Some(valid) = validate_output_path(&candidate) {
            return Some(valid);
        }
    }

    // Search shallow `/tmp/claude*/*/tasks/<id>.output` directories used by Claude Code.
    let mut temp_roots = vec![std::env::temp_dir()];
    #[cfg(unix)]
    {
        temp_roots.push(PathBuf::from("/tmp"));
        temp_roots.push(PathBuf::from("/private/tmp"));
    }
    let mut seen_roots = HashSet::new();
    for root in temp_roots {
        let root = std::fs::canonicalize(&root).unwrap_or(root);
        if !seen_roots.insert(root.clone()) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&root) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else { continue };
            if !name_str.starts_with("claude") {
                continue;
            }
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let direct = dir.join("tasks").join(&filename);
            if let Some(valid) = validate_output_path(&direct) {
                return Some(valid);
            }
            let Ok(sub_entries) = std::fs::read_dir(&dir) else { continue };
            for sub in sub_entries.flatten() {
                let candidate = sub.path().join("tasks").join(&filename);
                if let Some(valid) = validate_output_path(&candidate) {
                    return Some(valid);
                }
            }
        }
    }
    None
}

/// Resolve an output file from explicit/known candidates or task-id discovery.
pub fn resolve_output_file(known_paths: &[Option<&str>], task_id: &str) -> Option<PathBuf> {
    for raw in known_paths.iter().flatten() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = if let Some(rest) = trimmed.strip_prefix("~/") {
            dirs::home_dir().map(|h| h.join(rest)).unwrap_or_else(|| PathBuf::from(trimmed))
        } else {
            PathBuf::from(trimmed)
        };
        if let Some(valid) = validate_output_path(&path) {
            return Some(valid);
        }
    }
    discover_output_file(task_id)
}

/// Read incremental output from `path` starting at `offset`, tail-capping huge
/// files on the initial read, preserving UTF-8 boundaries across chunk splits,
/// and resetting cleanly if the file was truncated.
pub fn read_output_file(path: &Path, offset: u64) -> Result<(String, u64, bool)> {
    read_output_file_with_limits(path, offset, MAX_INITIAL_BYTES, MAX_CHUNK_BYTES)
}

/// Strip ANSI CSI, OSC, and single-character ESC sequences and normalize CRLF.
pub fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1B && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'[' => {
                    // CSI: ESC [ <params 0x30-0x3F>* <interm 0x20-0x2F>* <final 0x40-0x7E>
                    i += 2;
                    while i < bytes.len() && (0x20..=0x3F).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() && (0x40..=0x7E).contains(&bytes[i]) {
                        i += 1;
                    }
                    continue;
                }
                b']' => {
                    // OSC: ESC ] ... (BEL | ESC \)
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1B && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                b'@'..=b'_' => {
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            out.push('\n');
            i += 2;
            continue;
        }
        let ch = text[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Clean and tail-cap captured output so a persisted cancelled-task event stays bounded.
pub fn cap_trace_tail(text: &str, max_bytes: usize) -> Option<String> {
    let cleaned = strip_ansi(text);
    if cleaned.trim().is_empty() {
        return None;
    }
    if cleaned.len() <= max_bytes {
        return Some(cleaned);
    }
    let mut start = cleaned.len().saturating_sub(max_bytes);
    while start < cleaned.len() && !cleaned.is_char_boundary(start) {
        start += 1;
    }
    Some(cleaned[start..].to_string())
}

/// Read the latest bounded, ANSI-stripped trace tail from a background task's log file.
pub fn read_output_tail_clean(path: &Path, max_bytes: usize) -> Option<String> {
    let (raw, _, _) = read_output_file_with_limits(path, 0, max_bytes as u64, max_bytes).ok()?;
    cap_trace_tail(&raw, max_bytes)
}

fn read_output_file_with_limits(
    path: &Path,
    offset: u64,
    max_initial_bytes: u64,
    max_chunk_bytes: usize,
) -> Result<(String, u64, bool)> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let (start, truncated) = if offset == 0 && len > max_initial_bytes {
        (len - max_initial_bytes, true)
    } else if offset > len {
        // File was truncated or recreated; re-read from the start (or tail).
        if len > max_initial_bytes {
            (len - max_initial_bytes, true)
        } else {
            (0, true)
        }
    } else {
        (offset, false)
    };
    if start >= len {
        return Ok((String::new(), len, truncated));
    }
    file.seek(SeekFrom::Start(start))?;
    let to_read = ((len - start) as usize).min(max_chunk_bytes);
    let mut buf = vec![0u8; to_read];
    let mut read_total = 0usize;
    while read_total < to_read {
        match file.read(&mut buf[read_total..]) {
            Ok(0) => break,
            Ok(n) => read_total += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e.into()),
        }
    }
    buf.truncate(read_total);

    // If an initial tail seek landed mid-UTF-8 character, skip leading continuation bytes (at most 3).
    let mut slice_start = 0usize;
    if truncated && start > 0 {
        while slice_start < buf.len().min(3) && (buf[slice_start] & 0xC0) == 0x80 {
            slice_start += 1;
        }
    }

    // If capped before EOF, trim an incomplete trailing UTF-8 sequence so the next poll reads it intact.
    let mut slice_end = buf.len();
    if start + read_total as u64 <= len && read_total == max_chunk_bytes {
        let mut inspect = &buf[slice_start..slice_end];
        loop {
            match std::str::from_utf8(inspect) {
                Ok(_) => break,
                Err(err) => {
                    if err.error_len().is_none() {
                        // Incomplete multi-byte sequence at the very end of the chunk.
                        slice_end = slice_start + err.valid_up_to();
                        break;
                    }
                    // Invalid byte in the middle; advance past it and keep scanning to the end.
                    let advance = err.valid_up_to() + err.error_len().unwrap_or(1);
                    if advance >= inspect.len() {
                        break;
                    }
                    inspect = &inspect[advance..];
                }
            }
        }
    }

    let next_offset = start + slice_end as u64;
    Ok((
        String::from_utf8_lossy(&buf[slice_start..slice_end]).into_owned(),
        next_offset,
        truncated,
    ))
}

#[derive(Debug, Clone)]
struct ProcEntry {
    pid: u32,
    ppid: u32,
    pgid: u32,
    command: String,
}

#[cfg_attr(not(unix), allow(dead_code))]
fn parse_process_table_with_commands(table: &str) -> Vec<ProcEntry> {
    let mut out = Vec::new();
    for line in table.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let (Some(pid_s), Some(ppid_s), Some(pgid_s)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let (Ok(pid), Ok(ppid), Ok(pgid)) = (pid_s.parse::<u32>(), ppid_s.parse::<u32>(), pgid_s.parse::<u32>()) else {
            continue;
        };
        // Find the command tail after the 3 numeric columns.
        let rest = parts.collect::<Vec<_>>().join(" ");
        out.push(ProcEntry { pid, ppid, pgid, command: rest });
    }
    out
}

#[cfg_attr(not(unix), allow(dead_code))]
fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Check whether a process's command line matches a background task's command.
#[cfg_attr(not(unix), allow(dead_code))]
fn command_matches(proc_cmd: &str, task_cmd: &str) -> bool {
    let proc_norm = normalize_ws(proc_cmd);
    let task_norm = normalize_ws(task_cmd);
    if proc_norm.is_empty() || task_norm.is_empty() {
        return false;
    }
    if proc_norm.contains(&task_norm) {
        return true;
    }
    // Strip leading env assignments (`FOO=bar npm run start`) or `cd ... &&` prefixes.
    let tail = task_norm
        .rsplit("&&")
        .next()
        .unwrap_or(&task_norm)
        .trim();
    if tail.len() >= 4 && proc_norm.contains(tail) {
        return true;
    }
    // Strip leading `KEY=VAL ` assignments to match the actual command invocation.
    let without_env: Vec<&str> = tail
        .split_whitespace()
        .skip_while(|tok| tok.contains('=') && !tok.starts_with('-'))
        .collect();
    if without_env.len() >= 2 {
        let core = without_env.join(" ");
        if core.len() >= 4 && proc_norm.contains(&core) {
            return true;
        }
    }
    false
}

/// Pure process-table selector for unit testing and Unix task termination.
/// Never returns `self_pid`, PID 0/1, `leader`, or any ancestor of `leader`.
#[cfg_attr(not(unix), allow(dead_code))]
fn select_task_pids(
    entries: &[ProcEntry],
    self_pid: u32,
    leader: Option<u32>,
    command: Option<&str>,
    lsof_pids: &[u32],
) -> Vec<u32> {
    let mut parent_of: HashMap<u32, u32> = HashMap::new();
    let mut children_of: HashMap<u32, Vec<u32>> = HashMap::new();
    for entry in entries {
        parent_of.insert(entry.pid, entry.ppid);
        children_of.entry(entry.ppid).or_default().push(entry.pid);
    }

    // Build forbidden set: self, PID 0/1, leader, and all ancestors of leader/self.
    let mut forbidden: HashSet<u32> = HashSet::from([0, 1, self_pid]);
    for start in [Some(self_pid), leader].into_iter().flatten() {
        let mut cur = start;
        for _ in 0..256 {
            forbidden.insert(cur);
            match parent_of.get(&cur) {
                Some(&p) if p > 1 && p != cur => cur = p,
                _ => break,
            }
        }
    }

    let collect_subtree = |roots: &[u32]| -> Vec<u32> {
        let mut result = Vec::new();
        let mut seen = HashSet::new();
        let mut queue: VecDeque<u32> = VecDeque::new();
        for &pid in roots {
            if !forbidden.contains(&pid) && seen.insert(pid) {
                queue.push_back(pid);
            }
        }
        while let Some(pid) = queue.pop_front() {
            result.push(pid);
            if let Some(kids) = children_of.get(&pid) {
                for &kid in kids {
                    if !forbidden.contains(&kid) && seen.insert(kid) {
                        queue.push_back(kid);
                    }
                }
            }
        }
        result
    };

    // Scope all termination candidates strictly to the session agent's descendant subtree or PGID.
    let Some(leader_pid) = leader else {
        return Vec::new();
    };
    let mut leader_scope = HashSet::new();
    let mut scope_queue = VecDeque::from([leader_pid]);
    while let Some(pid) = scope_queue.pop_front() {
        if let Some(kids) = children_of.get(&pid) {
            for &kid in kids {
                if !forbidden.contains(&kid) && leader_scope.insert(kid) {
                    scope_queue.push_back(kid);
                }
            }
        }
    }
    for entry in entries {
        if entry.pgid == leader_pid && !forbidden.contains(&entry.pid) {
            leader_scope.insert(entry.pid);
        }
    }

    // Priority 1: exact PIDs within `leader_scope` holding the task's output file open (via lsof).
    let mut seeds: Vec<u32> = lsof_pids
        .iter()
        .copied()
        .filter(|pid| leader_scope.contains(pid))
        .collect();

    // Priority 2: processes within `leader_scope` whose command line matches the task's command.
    if let Some(cmd) = command.map(str::trim).filter(|c| !c.is_empty()) {
        for entry in entries {
            if leader_scope.contains(&entry.pid) && command_matches(&entry.command, cmd) {
                seeds.push(entry.pid);
            }
        }
    }

    collect_subtree(&seeds)
}

#[cfg(unix)]
fn lsof_pids_for_file(path: &Path) -> Vec<u32> {
    let program = if Path::new("/usr/sbin/lsof").exists() {
        "/usr/sbin/lsof"
    } else if Path::new("/usr/bin/lsof").exists() {
        "/usr/bin/lsof"
    } else {
        "lsof"
    };
    let mut cmd = std::process::Command::new(program);
    cmd.args(["-t", "--"]).arg(path).env("LC_ALL", "C");
    let Ok(output) = crate::git::capture_within(cmd, Duration::from_secs(2)) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| line.trim().parse::<u32>().ok())
        .collect()
}

#[cfg(unix)]
fn process_table_with_commands() -> Vec<ProcEntry> {
    let program = if Path::new("/bin/ps").exists() { "/bin/ps" } else { "ps" };
    let mut cmd = std::process::Command::new(program);
    cmd.args(["-A", "-o", "pid=,ppid=,pgid=,command="]).env("LC_ALL", "C");
    let Ok(output) = crate::git::capture_within(cmd, Duration::from_secs(3)) else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    parse_process_table_with_commands(&String::from_utf8_lossy(&output.stdout))
}

/// Find OS PIDs belonging to a specific background task.
pub fn find_task_pids(leader: Option<u32>, command: Option<&str>, output_file: Option<&Path>) -> Vec<u32> {
    #[cfg(unix)]
    {
        let lsof_pids = output_file.map(lsof_pids_for_file).unwrap_or_default();
        let entries = process_table_with_commands();
        select_task_pids(&entries, std::process::id(), leader, command, &lsof_pids)
    }
    #[cfg(not(unix))]
    {
        let _ = (leader, command, output_file);
        Vec::new()
    }
}

/// Terminate `pids` cleanly with SIGTERM, falling back to SIGKILL after a short grace period.
pub fn terminate_pids(pids: &[u32]) -> Vec<u32> {
    #[cfg(unix)]
    {
        if pids.is_empty() {
            return Vec::new();
        }
        let mut signaled = Vec::new();
        // Signal children before parents (reverse BFS order) so shells don't respawn.
        for &pid in pids.iter().rev() {
            if pid <= 1 || pid > i32::MAX as u32 {
                continue;
            }
            let rc = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
            if rc == 0 {
                signaled.push(pid);
            }
        }
        if signaled.is_empty() {
            return signaled;
        }
        let deadline = std::time::Instant::now() + Duration::from_millis(150);
        while std::time::Instant::now() < deadline {
            let any_alive = signaled
                .iter()
                .any(|&pid| unsafe { libc::kill(pid as libc::pid_t, 0) } == 0);
            if !any_alive {
                return signaled;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        for &pid in &signaled {
            if unsafe { libc::kill(pid as libc::pid_t, 0) } == 0 {
                unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
            }
        }
        signaled
    }
    #[cfg(not(unix))]
    {
        let _ = pids;
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_claude_and_tagged_output_paths() {
        assert_eq!(
            extract_output_file("Command running in background with ID: b3a8zex3u. Output is being written to: /tmp/tasks/b3a8zex3u.output"),
            Some("/tmp/tasks/b3a8zex3u.output".into()),
        );
        assert_eq!(
            extract_output_file("Output is being written to: /private/tmp/claude-501/repo/tasks/b123.output."),
            Some("/private/tmp/claude-501/repo/tasks/b123.output".into()),
        );
        assert_eq!(
            extract_output_file("<task-notification><output-file>/tmp/tasks/x.output</output-file></task-notification>"),
            Some("/tmp/tasks/x.output".into()),
        );
        assert_eq!(
            extract_output_file("Task logs are available at: file:///Users/dev/.gemini/antigravity-cli/brain/conv-1/.system_generated/tasks/task-305.log"),
            Some("/Users/dev/.gemini/antigravity-cli/brain/conv-1/.system_generated/tasks/task-305.log".into()),
        );
        assert_eq!(extract_output_file("plain stdout with no file"), None);
    }

    #[test]
    fn reads_output_file_incrementally_and_handles_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("task.output");
        std::fs::write(&path, "line 1\nline 2\n").unwrap();

        let (chunk1, off1, trunc1) = read_output_file(&path, 0).unwrap();
        assert_eq!(chunk1, "line 1\nline 2\n");
        assert_eq!(off1, 14);
        assert!(!trunc1);

        let (empty, off_same, trunc_same) = read_output_file(&path, off1).unwrap();
        assert_eq!(empty, "");
        assert_eq!(off_same, off1);
        assert!(!trunc_same);

        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"line 3\n").unwrap();
        drop(f);

        let (chunk2, off2, trunc2) = read_output_file(&path, off1).unwrap();
        assert_eq!(chunk2, "line 3\n");
        assert_eq!(off2, 21);
        assert!(!trunc2);

        // Truncated/recreated file resets cleanly.
        std::fs::write(&path, "fresh\n").unwrap();
        let (chunk3, off3, trunc3) = read_output_file(&path, off2).unwrap();
        assert_eq!(chunk3, "fresh\n");
        assert_eq!(off3, 6);
        assert!(trunc3);
    }

    #[test]
    fn select_task_pids_targets_only_matching_task_subtree_never_leader() {
        let table = "\
  100    1  100 /usr/bin/terminalx
  200  100  200 claude --output-format stream-json
  201  200  200 /bin/zsh -c npm run start
  202  201  200 node ./scripts/dev.js
  203  200  200 /bin/zsh -c cargo watch
  204  203  200 cargo watch
  300    1  300 /bin/zsh -c npm run start
";
        let entries = parse_process_table_with_commands(table);
        let pids = select_task_pids(&entries, 100, Some(200), Some("npm run start"), &[]);
        assert_eq!(pids, vec![201, 202]);
        assert!(!pids.contains(&100));
        assert!(!pids.contains(&200));
        assert!(!pids.contains(&203));
        assert!(!pids.contains(&300));

        // lsof match picks exact process + children inside leader's scope, ignoring leader & unrelated PIDs.
        let by_lsof = select_task_pids(&entries, 100, Some(200), None, &[200, 203, 300]);
        assert_eq!(by_lsof, vec![203, 204]);
        assert!(!by_lsof.contains(&300));

        // Without a known leader, never terminate arbitrary PIDs.
        assert!(select_task_pids(&entries, 100, None, Some("npm run start"), &[201]).is_empty());
    }

    #[test]
    fn validates_only_task_log_paths_not_arbitrary_files() {
        let dir = tempfile::tempdir().unwrap();
        let random_file = dir.path().join("credentials.json");
        std::fs::write(&random_file, "secret").unwrap();
        assert!(validate_output_path(&random_file).is_none());

        let tasks_dir = dir.path().join("tasks");
        std::fs::create_dir_all(&tasks_dir).unwrap();
        let valid_output = tasks_dir.join("b123.output");
        std::fs::write(&valid_output, "ok\n").unwrap();
        assert!(validate_output_path(&valid_output).is_some());

        let non_log = tasks_dir.join("notes.txt");
        std::fs::write(&non_log, "not a log").unwrap();
        assert!(validate_output_path(&non_log).is_none());
    }

    #[test]
    fn preserves_multibyte_utf8_across_chunk_boundaries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("utf8.output");
        // "ab🚀cd" => 2 + 4 + 2 = 8 bytes; chunk size 4 splits inside 🚀 (bytes 2..6).
        std::fs::write(&path, "ab🚀cd").unwrap();

        let (c1, off1, _) = read_output_file_with_limits(&path, 0, 100, 4).unwrap();
        assert_eq!(c1, "ab");
        assert_eq!(off1, 2);

        let (c2, off2, _) = read_output_file_with_limits(&path, off1, 100, 4).unwrap();
        assert_eq!(c2, "🚀");
        assert_eq!(off2, 6);

        let (c3, off3, _) = read_output_file_with_limits(&path, off2, 100, 4).unwrap();
        assert_eq!(c3, "cd");
        assert_eq!(off3, 8);
    }

    #[test]
    fn strips_ansi_and_caps_cancelled_trace_tail() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.output");
        std::fs::write(&path, "\x1B[32mready\x1B[0m on \x1B]0;title\x07http://localhost:5173\r\nline2\r\n").unwrap();
        assert_eq!(
            read_output_tail_clean(&path, 1024).as_deref(),
            Some("ready on http://localhost:5173\nline2\n")
        );
        assert_eq!(cap_trace_tail("   \x1B[31m\x1B[0m  ", 64), None);
        // Multibyte boundary safety when capping tail.
        let capped = cap_trace_tail("prefix🚀suffix", 8).unwrap();
        assert!(capped.ends_with("suffix"));
        assert!(capped.len() <= 8);
    }
}
