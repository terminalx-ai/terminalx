//! Resource accounting for the processes Raccoon started.
//!
//! Sampling is deliberately explicit: this module owns no thread or timer.
//! The frontend invokes one sample when a focused window needs an honest badge
//! and every two seconds while the popover is open. On this development Mac,
//! twenty full `ps` snapshots took 1.21 seconds (about 60 ms each); paying that
//! only while the reader is looking was simpler and smaller than adding a
//! resident system-inspection dependency. `LC_ALL=C` is load-bearing because
//! the parser expects a decimal point in `%CPU`.

use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::process::Command;
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use serde::Serialize;

use crate::pty::{PaneInfo, Terminals};
use crate::store::{index, projects};

pub const CHANGED_EVENT: &str = "status_resources_changed";
#[cfg_attr(windows, allow(dead_code))]
const PS: &str = "/bin/ps";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceOverview {
    pub agent_count: usize,
    pub orphan_count: usize,
    pub rss_bytes: Option<u64>,
    pub pressure: Option<f32>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum KillRule {
    None,
    Idle,
    Confirm,
    /// A tab's agent that sits idle, started by the app: once confirmed it is
    /// stopped as its tab's own Stop would, and its conversation is kept for
    /// its next message to resume (#696).
    Stop,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProcSample {
    pub pane_id: String,
    pub tab_id: Option<String>,
    pub tab_title: String,
    pub session_id: Option<String>,
    pub session_title: Option<String>,
    pub project_path: Option<String>,
    pub project_name: Option<String>,
    pub cwd: String,
    pub kind: String,
    pub harness: Option<String>,
    pub orphaned: bool,
    pub pid: Option<u32>,
    pub cpu_percent: Option<f32>,
    pub rss_bytes: Option<u64>,
    pub child_count: Option<usize>,
    pub kill_rule: KillRule,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSample {
    pub main_pid: u32,
    pub main_cpu_percent: Option<f32>,
    pub main_rss_bytes: Option<u64>,
    pub webview_cpu_percent: Option<f32>,
    pub webview_rss_bytes: Option<u64>,
    pub webview_process_count: usize,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostSample {
    pub total_bytes: Option<u64>,
    pub available_bytes: Option<u64>,
    pub cores: usize,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceSnapshot {
    pub processes: Vec<ProcSample>,
    pub app: AppSample,
    pub host: HostSample,
    pub total_cpu_percent: Option<f32>,
    pub total_rss_bytes: Option<u64>,
    pub sampled_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KillResult {
    pub killed: bool,
    pub confirmation: Option<String>,
}

#[derive(Debug, Clone)]
struct Process {
    pid: u32,
    ppid: u32,
    cpu_percent: f32,
    rss_bytes: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Aggregate {
    cpu_percent: f32,
    rss_bytes: u64,
    child_count: usize,
    process_count: usize,
}

#[derive(Default)]
struct ProcessTable {
    by_pid: HashMap<u32, Process>,
    children: HashMap<u32, Vec<u32>>,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis().min(i64::MAX as u128) as i64
}

#[cfg_attr(windows, allow(dead_code))]
fn parse_ps(input: &str) -> ProcessTable {
    let mut by_pid = HashMap::new();
    for line in input.lines() {
        let mut fields = line.split_whitespace();
        let (Some(pid), Some(ppid), Some(cpu), Some(rss)) = (fields.next(), fields.next(), fields.next(), fields.next()) else { continue };
        let (Ok(pid), Ok(ppid), Ok(cpu_percent), Ok(rss_kib)) = (pid.parse(), ppid.parse(), cpu.parse(), rss.parse::<u64>()) else { continue };
        by_pid.insert(pid, Process { pid, ppid, cpu_percent, rss_bytes: rss_kib.saturating_mul(1024) });
    }
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for process in by_pid.values() {
        children.entry(process.ppid).or_default().push(process.pid);
    }
    ProcessTable { by_pid, children }
}

fn aggregate(root: u32, table: &ProcessTable, claimed: &mut HashSet<u32>) -> Option<Aggregate> {
    if !table.by_pid.contains_key(&root) {
        return None;
    }
    let mut out = Aggregate::default();
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if let Some(children) = table.children.get(&pid) {
            stack.extend(children.iter().copied());
        }
        let Some(process) = table.by_pid.get(&pid) else { continue };
        if !claimed.insert(pid) {
            continue;
        }
        out.cpu_percent += process.cpu_percent;
        out.rss_bytes = out.rss_bytes.saturating_add(process.rss_bytes);
        out.process_count += 1;
        if pid != root {
            out.child_count += 1;
        }
    }
    (out.process_count > 0).then_some(out)
}

fn attribute_roots(roots: &[(String, u32)], table: &ProcessTable, claimed: &mut HashSet<u32>) -> HashMap<String, Option<Aggregate>> {
    roots.iter().map(|(key, pid)| (key.clone(), aggregate(*pid, table, claimed))).collect()
}

/// Windows has no `ps`: the table is Toolhelp's, with each process's working
/// set, and its processor share since the last sample (none on the first),
/// as `ps` reports `%CPU` of one core.
#[cfg(windows)]
fn ps_table() -> Result<ProcessTable> {
    use std::time::Instant;
    type Sample = (Instant, HashMap<u32, (u64, u64)>);
    /// Each process's (start, processor time) at the last sample, and when.
    static LAST: Mutex<Option<Sample>> = Mutex::new(None);
    let entries = crate::win::process::processes().context("sample processes")?;
    let now = Instant::now();
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let elapsed = last.as_ref().map(|(at, _)| now.duration_since(*at).as_nanos() as f64 / 100.0).filter(|ticks| *ticks > 0.0);
    let mut seen = HashMap::new();
    let mut by_pid = HashMap::new();
    for entry in entries {
        if entry.pid == 0 {
            continue;
        }
        let (started, used, resident) = crate::win::process::usage(entry.pid).unwrap_or_default();
        let before = last.as_ref().and_then(|(_, times)| times.get(&entry.pid)).filter(|(start, _)| *start == started && started != 0);
        let cpu_percent = match (before, elapsed) {
            (Some((_, earlier)), Some(ticks)) => (used.saturating_sub(*earlier) as f64 / ticks * 100.0) as f32,
            _ => 0.0,
        };
        seen.insert(entry.pid, (started, used));
        by_pid.insert(entry.pid, Process { pid: entry.pid, ppid: entry.parent, cpu_percent, rss_bytes: resident });
    }
    *last = Some((now, seen));
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for process in by_pid.values() {
        children.entry(process.ppid).or_default().push(process.pid);
    }
    Ok(ProcessTable { by_pid, children })
}

#[cfg(unix)]
fn ps_table() -> Result<ProcessTable> {
    let output = Command::new(PS)
        .args(["-eo", "pid=,ppid=,pcpu=,rss="])
        .env("LC_ALL", "C")
        .output()
        .context("sample processes")?;
    if !output.status.success() {
        bail!("ps exited {}", output.status);
    }
    Ok(parse_ps(&String::from_utf8_lossy(&output.stdout)))
}

#[cfg(target_os = "macos")]
fn sysctl_u64(name: &str) -> Option<u64> {
    let output = Command::new("/usr/sbin/sysctl").args(["-n", name]).output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().parse().ok()).flatten()
}

#[cfg(target_os = "macos")]
fn host_total() -> Option<u64> {
    static TOTAL: OnceLock<Option<u64>> = OnceLock::new();
    *TOTAL.get_or_init(|| sysctl_u64("hw.memsize"))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_vm_available(input: &str) -> Option<u64> {
    let page_size = input.lines().next()?.split("page size of ").nth(1)?.split_whitespace().next()?.parse::<u64>().ok()?;
    let wanted = ["Pages free", "Pages inactive", "Pages speculative"];
    let pages = input.lines().filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        wanted.contains(&key.trim()).then(|| value.trim().trim_end_matches('.').parse::<u64>().ok()).flatten()
    }).sum::<u64>();
    Some(pages.saturating_mul(page_size))
}

/// This Mac's memory as `(total, available)` in bytes, as Activity Monitor
/// counts what is free (free, inactive and speculative pages), for a
/// machine's `lifecycle.resources` (PRO-350).
#[cfg(target_os = "macos")]
pub(crate) fn host_memory() -> Option<(u64, u64)> {
    let sample = host_sample();
    Some((sample.total_bytes?, sample.available_bytes?))
}

#[cfg(not(target_os = "macos"))]
fn host_sample() -> HostSample {
    let memory = crate::cloud_resources::machine_memory();
    HostSample {
        total_bytes: memory.map(|(total, _)| total),
        available_bytes: memory.map(|(_, available)| available),
        cores: std::thread::available_parallelism().map(usize::from).unwrap_or(1),
    }
}

#[cfg(target_os = "macos")]
fn host_sample() -> HostSample {
    let available_bytes = Command::new("/usr/bin/vm_stat")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| parse_vm_available(&String::from_utf8_lossy(&output.stdout)));
    HostSample {
        total_bytes: host_total(),
        available_bytes,
        cores: std::thread::available_parallelism().map(usize::from).unwrap_or(1),
    }
}

/// The project a session's processes are listed under. A quick chat has
/// none; its path is a scratch directory named for the session.
fn project_name_of(session: &index::SessionEntry, project_names: &HashMap<String, String>) -> String {
    if session.is_quick() {
        return "Quick chats".into();
    }
    project_names.get(&session.project_path).cloned().unwrap_or_else(|| projects::project_name(&session.project_path))
}

/// The tab a pane is the terminal of: its own pane, or the shell's it took
/// over when an agent was first started in it (#437).
fn tab_of<'a>(pane_id: &str, sessions: &'a [index::SessionEntry]) -> Option<(&'a index::SessionEntry, &'a index::TabEntry)> {
    sessions.iter().find_map(|session| session.tabs.iter().find(|tab| tab.pane_id() == pane_id).map(|tab| (session, tab)))
}

/// Whether a running pane holds an agent. A tab is what its terminal holds
/// now (#437), so its pane is an agent's while one runs there and a shell
/// while none does. A `tab:` pane with no tab left is an agent's that was
/// orphaned.
fn holds_agent(pane_id: &str, sessions: &[index::SessionEntry]) -> bool {
    match tab_of(pane_id, sessions) {
        Some((_, tab)) => !tab.is_terminal(),
        None => pane_id.starts_with("tab:"),
    }
}

fn bound_pane(pane: &PaneInfo, sessions: &[index::SessionEntry], project_names: &HashMap<String, String>, aggregate: Option<Aggregate>) -> ProcSample {
    if let Some((session, tab)) = tab_of(&pane.id, sessions) {
        let agent = !tab.is_terminal();
        return ProcSample {
            pane_id: pane.id.clone(),
            tab_id: Some(tab.id.clone()),
            tab_title: if agent {
                tab.title.clone().unwrap_or_else(|| crate::harness::display_name(&tab.harness).into())
            } else {
                tab.title.clone().filter(|_| tab.follow.title_pinned).or_else(|| tab.follow.terminal_title.clone()).unwrap_or_else(|| "Terminal".into())
            },
            session_id: Some(session.id.clone()),
            session_title: Some(session.title.clone()),
            project_path: Some(session.project_path.clone()),
            project_name: Some(project_name_of(session, project_names)),
            cwd: pane.cwd.clone(),
            kind: if agent { "agent" } else { "shell" }.into(),
            harness: agent.then(|| tab.harness.clone()),
            orphaned: false,
            pid: pane.pid,
            cpu_percent: aggregate.map(|sample| sample.cpu_percent),
            rss_bytes: aggregate.map(|sample| sample.rss_bytes),
            child_count: aggregate.map(|sample| sample.child_count),
            // The pane is its tab's: a shell, or an agent at work or started
            // by hand, is ended there. An idle agent the app started can be
            // stopped from here too, and resumes on its next message.
            kill_rule: if agent && !tab.by_hand() && matches!(tab.status, index::TabStatus::Idle | index::TabStatus::Completed) { KillRule::Stop } else { KillRule::None },
        };
    }
    if let Some(tab_id) = pane.id.strip_prefix("tab:") {
        return ProcSample {
            pane_id: pane.id.clone(),
            tab_id: Some(tab_id.to_string()),
            tab_title: "Orphaned agent".into(),
            session_id: None,
            session_title: None,
            project_path: None,
            project_name: None,
            cwd: pane.cwd.clone(),
            kind: "agent".into(),
            harness: None,
            orphaned: true,
            pid: pane.pid,
            cpu_percent: aggregate.map(|sample| sample.cpu_percent),
            rss_bytes: aggregate.map(|sample| sample.rss_bytes),
            child_count: aggregate.map(|sample| sample.child_count),
            kill_rule: KillRule::Confirm,
        };
    }

    // An agent's install or sign-in (PRO-152): no session's, and no orphan.
    if let Some(harness) = crate::harness::setup::pane_harness(&pane.id) {
        return ProcSample {
            pane_id: pane.id.clone(),
            tab_id: None,
            tab_title: format!("{} setup", crate::harness::display_name(harness)),
            session_id: None,
            session_title: None,
            project_path: None,
            project_name: None,
            cwd: pane.cwd.clone(),
            kind: "shell".into(),
            harness: Some(harness.to_string()),
            orphaned: false,
            pid: pane.pid,
            cpu_percent: aggregate.map(|sample| sample.cpu_percent),
            rss_bytes: aggregate.map(|sample| sample.rss_bytes),
            child_count: aggregate.map(|sample| sample.child_count),
            kill_rule: KillRule::Confirm,
        };
    }

    let session = sessions
        .iter()
        .find(|session| pane.id.starts_with(&format!("{}:", session.id)))
        .or_else(|| sessions.iter().find(|session| session.cwd == pane.cwd));
    let child_count = aggregate.map(|sample| sample.child_count);
    ProcSample {
        pane_id: pane.id.clone(),
        tab_id: None,
        tab_title: "Terminal shell".into(),
        session_id: session.map(|session| session.id.clone()),
        session_title: session.map(|session| session.title.clone()),
        project_path: session.map(|session| session.project_path.clone()),
        project_name: session.map(|session| project_name_of(session, project_names)),
        cwd: pane.cwd.clone(),
        kind: "shell".into(),
        harness: None,
        orphaned: session.is_none(),
        pid: pane.pid,
        cpu_percent: aggregate.map(|sample| sample.cpu_percent),
        rss_bytes: aggregate.map(|sample| sample.rss_bytes),
        child_count,
        kill_rule: if child_count == Some(0) { KillRule::Idle } else { KillRule::Confirm },
    }
}

fn pressure(host: &HostSample) -> Option<f32> {
    let (Some(total), Some(available)) = (host.total_bytes, host.available_bytes) else { return None };
    (total > 0).then(|| (1.0 - available.min(total) as f32 / total as f32).clamp(0.0, 1.0))
}

fn add_options(values: impl Iterator<Item = Option<f32>>) -> Option<f32> {
    let mut measured = false;
    let total = values.flatten().inspect(|_| measured = true).sum();
    measured.then_some(total)
}

fn add_bytes(values: impl Iterator<Item = Option<u64>>) -> Option<u64> {
    let mut measured = false;
    let total = values.flatten().inspect(|_| measured = true).fold(0_u64, u64::saturating_add);
    measured.then_some(total)
}

#[derive(Default)]
pub struct ResourceStore {
    last_rss: Mutex<Option<u64>>,
    last_pressure: Mutex<Option<f32>>,
}

impl ResourceStore {
    pub fn overview(&self, terminals: &Terminals) -> ResourceOverview {
        let panes = terminals.panes();
        let stored = index::stored().ok();
        let sessions = stored.as_deref().unwrap_or_default();
        ResourceOverview {
            agent_count: panes.iter().filter(|pane| pane.running && holds_agent(&pane.id, sessions)).count(),
            orphan_count: orphan_count(&panes, sessions),
            rss_bytes: *self.last_rss.lock().unwrap(),
            pressure: *self.last_pressure.lock().unwrap(),
        }
    }

    pub fn sample(&self, terminals: &Terminals) -> Result<ResourceSnapshot> {
        let mut panes: Vec<_> = terminals.panes().into_iter().filter(|pane| pane.running).collect();
        panes.sort_by(|a, b| a.id.cmp(&b.id));
        let mut table = ps_table()?;
        let app_pid = std::process::id();
        let dead_direct_children: Vec<_> = table
            .by_pid
            .values()
            .filter(|process| process.ppid == app_pid && !crate::harness::host::is_alive(process.pid))
            .map(|process| process.pid)
            .collect();
        for pid in dead_direct_children {
            table.by_pid.remove(&pid);
        }
        table.children.clear();
        for process in table.by_pid.values() {
            table.children.entry(process.ppid).or_default().push(process.pid);
        }

        let roots: Vec<_> = panes.iter().filter_map(|pane| pane.pid.map(|pid| (pane.id.clone(), pid))).collect();
        let mut claimed = HashSet::new();
        let attributed = attribute_roots(&roots, &table, &mut claimed);
        let stored = index::stored().ok();
        let sessions = stored.as_deref().unwrap_or_default();
        let project_names: HashMap<_, _> = projects::list()
            .map(|(projects, _)| projects.into_iter().map(|project| (project.path, project.name)).collect())
            .unwrap_or_default();
        let processes: Vec<_> = panes
            .iter()
            .map(|pane| bound_pane(pane, sessions, &project_names, attributed.get(&pane.id).copied().flatten()))
            .collect();

        let main = table.by_pid.get(&app_pid).filter(|_| claimed.insert(app_pid));
        let mut webview = Aggregate::default();
        if let Some(children) = table.children.get(&app_pid) {
            for child in children {
                if let Some(sample) = aggregate(*child, &table, &mut claimed) {
                    webview.cpu_percent += sample.cpu_percent;
                    webview.rss_bytes = webview.rss_bytes.saturating_add(sample.rss_bytes);
                    webview.process_count += sample.process_count;
                }
            }
        }
        let app = AppSample {
            main_pid: app_pid,
            main_cpu_percent: main.map(|process| process.cpu_percent),
            main_rss_bytes: main.map(|process| process.rss_bytes),
            webview_cpu_percent: (webview.process_count > 0).then_some(webview.cpu_percent),
            webview_rss_bytes: (webview.process_count > 0).then_some(webview.rss_bytes),
            webview_process_count: webview.process_count,
        };
        let host = host_sample();
        let total_cpu_percent = add_options(
            processes
                .iter()
                .map(|process| process.cpu_percent)
                .chain([app.main_cpu_percent, app.webview_cpu_percent]),
        );
        let total_rss_bytes = add_bytes(
            processes
                .iter()
                .map(|process| process.rss_bytes)
                .chain([app.main_rss_bytes, app.webview_rss_bytes]),
        );
        let snapshot = ResourceSnapshot { processes, app, host, total_cpu_percent, total_rss_bytes, sampled_at: now_ms() };
        *self.last_rss.lock().unwrap() = snapshot.total_rss_bytes;
        *self.last_pressure.lock().unwrap() = pressure(&snapshot.host);
        Ok(snapshot)
    }

    /// End one listed process. An idle tab agent ([`KillRule::Stop`]) is
    /// stopped by `stop_agent` (its session and tab), which looks again and
    /// leaves one that started working.
    pub fn kill(&self, terminals: &Terminals, pane_id: &str, confirmed: bool, stop_agent: &dyn Fn(&str, &str) -> Result<crate::session::AgentStop>) -> Result<KillResult> {
        let snapshot = self.sample(terminals)?;
        let process = snapshot.processes.iter().find(|process| process.pane_id == pane_id).context("that process is no longer running")?;
        if let Some(answer) = settle_kill(process, confirmed, stop_agent)? {
            return Ok(answer);
        }
        terminals.kill_and_wait_confirmed(pane_id, std::time::Duration::from_secs(3))?;
        Ok(KillResult { killed: true, confirmation: None })
    }
}

/// What a kill of `process` comes to short of ending its pane: a refusal, a
/// question to confirm, or an idle agent stopped by `stop_agent`. `None`
/// when the pane is to be ended.
fn settle_kill(process: &ProcSample, confirmed: bool, stop_agent: &dyn Fn(&str, &str) -> Result<crate::session::AgentStop>) -> Result<Option<KillResult>> {
    use crate::session::AgentStop;
    let subject = process.session_title.as_deref().unwrap_or(&process.tab_title);
    let asked = |question: String| Ok(Some(KillResult { killed: false, confirmation: Some(question) }));
    match process.kill_rule {
        KillRule::None if process.kind == "agent" => bail!("The agent in {subject} is working, or was started by hand in its terminal. Stop it from its tab."),
        KillRule::None => bail!("A terminal bound to a tab is closed with its tab."),
        KillRule::Stop if !confirmed => asked(format!("Stop the agent in {subject}? Its conversation is kept, and your next message starts it again. Anything it left running in the background stops with it.")),
        KillRule::Stop => {
            let (Some(session_id), Some(tab_id)) = (process.session_id.as_deref(), process.tab_id.as_deref()) else { bail!("{subject} no longer has its tab.") };
            match stop_agent(session_id, tab_id)? {
                AgentStop::Stopped | AgentStop::NotRunning => Ok(Some(KillResult { killed: true, confirmation: None })),
                AgentStop::Busy => bail!("The agent in {subject} started working, so it was left running."),
            }
        }
        KillRule::Confirm if !confirmed => asked(format!("Kill {subject}? Its running command, unfinished work, and terminal output will be lost.")),
        KillRule::Confirm | KillRule::Idle => Ok(None),
    }
}

fn orphan_count(panes: &[PaneInfo], sessions: &[index::SessionEntry]) -> usize {
    let tabs: HashSet<_> = sessions.iter().flat_map(|session| session.tabs.iter().map(|tab| tab.id.as_str())).collect();
    panes
        .iter()
        .filter(|pane| pane.running && pane.id.strip_prefix("tab:").is_some_and(|tab| !tabs.contains(tab)))
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resource_kill_refuses_unconfirmed_stop_and_keeps_other_panes() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let terminals = Terminals::new();
        let sink = std::sync::Arc::new(crate::sink::BroadcastSink::new(32));
        let spec = || crate::pty::PaneSpec { cwd: dir.path().to_str().unwrap(), cols: 80, rows: 24, command: Some("sleep 60"), env: &[] };
        terminals.spawn(sink.clone(), "resource-failed:shell", spec()).unwrap();
        terminals.spawn(sink, "resource-other:shell", spec()).unwrap();
        let other = terminals.pid("resource-other:shell").unwrap();
        let failure = terminals.inspection_failure_for_test("resource-failed:shell");
        failure.store(true, std::sync::atomic::Ordering::SeqCst);
        let result = ResourceStore::default().kill(&terminals, "resource-failed:shell", true, &|_, _| anyhow::bail!("no agent in this fixture"));
        failure.store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(result.as_ref().is_err_and(|error| error.to_string().contains("PTY process exit could not be confirmed")), "{result:?}");
        assert!(crate::harness::host::is_alive(other));
        terminals.kill_all_and_wait_confirmed(&["resource-failed:shell".into(), "resource-other:shell".into()], std::time::Duration::from_secs(5)).unwrap();
    }

    const FIXTURE: &str = include_str!("fixtures/ps_macos.txt");

    #[test]
    fn parses_lc_all_c_ps_fixture() {
        let table = parse_ps(FIXTURE);
        assert_eq!(table.by_pid[&410].ppid, 400);
        assert_eq!(table.by_pid[&410].cpu_percent, 12.5);
        assert_eq!(table.by_pid[&410].rss_bytes, 4096 * 1024);
    }

    #[test]
    fn overlapping_subtrees_claim_every_pid_once() {
        let table = parse_ps(FIXTURE);
        let mut claimed = HashSet::new();
        let samples = attribute_roots(&[("parent".into(), 400), ("child".into(), 410)], &table, &mut claimed);
        assert_eq!(samples["parent"].unwrap().process_count, 3);
        assert_eq!(samples["child"], None);
        assert_eq!(claimed, HashSet::from([400, 410, 411]));
    }

    #[test]
    fn vm_stat_available_memory_uses_page_size() {
        let fixture = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages inactive: 20.\nPages speculative: 3.\n";
        assert_eq!(parse_vm_available(fixture), Some(33 * 16_384));
    }

    #[test]
    fn the_computers_memory_is_measured_on_every_system() {
        let host = host_sample();
        let (total, available) = (host.total_bytes.expect("total"), host.available_bytes.expect("available"));
        assert!(available > 0 && available <= total, "{host:?}");
        assert!(host.cores >= 1);
    }

    #[test]
    fn process_sampling_has_no_background_loop() {
        let source = include_str!("resources.rs");
        let command = ["Command::new", "(PS)"].concat();
        let sleep = ["thread::", "sleep"].concat();
        let spawn = ["thread::", "spawn"].concat();
        assert_eq!(source.matches(&command).count(), 1);
        assert!(!source.contains(&sleep));
        assert!(!source.contains(&spawn));
    }

    /// A tab's agent is stopped here only while it sits idle (#696): one at
    /// work or waiting on an answer is the reader's to stop from its tab.
    #[test]
    fn only_an_idle_bound_agent_can_be_stopped() {
        let pane = PaneInfo { id: "tab:t1".into(), pid: Some(400), running: true, cwd: "/work".into() };
        let rule = |status: index::TabStatus| {
            let tab = index::TabEntry { marked_unread: false, transport: Default::default(),
                id: "t1".into(), harness: "claude".into(), title: None, model: String::new(), effort: None, requested_model: None, requested_effort: None, requested_permission_mode: None, request_privacy: Default::default(),
                permission_mode: "auto".into(), provider_session_id: None, status,
                created: String::new(), modified: String::new(), context_used: None, context_max: None,
                fork_from: None, continuation: None, parked: false, usage: None, unknown: Default::default(),
                follow: Default::default(),
            };
            let session = index::SessionEntry {
                auto_pr: Default::default(),
                id: "s1".into(), project_path: "/work".into(), cwd: "/work".into(), worktree_name: None,
                kind: crate::store::index::SessionKind::Project,
                branch: None, base_ref: None, worktree_base: None, worktree_removed: false, removed_workspace: None, issue: None, issue_work: Default::default(), automation: None,
                title: "Safe session".into(),
                created: String::new(), modified: String::new(), archived: false, archive: Default::default(), pinned: false, manual_status: Default::default(), set_aside: None, tabs: vec![tab],
                active_tab: Some("t1".into()), unknown: Default::default(),
                link: None,
                parent: None,
            };
            bound_pane(&pane, &[session], &HashMap::new(), Some(Aggregate::default())).kill_rule
        };
        assert_eq!(rule(index::TabStatus::Idle), KillRule::Stop);
        assert_eq!(rule(index::TabStatus::Completed), KillRule::Stop);
        assert_eq!(rule(index::TabStatus::InProgress), KillRule::None);
        assert_eq!(rule(index::TabStatus::Waiting), KillRule::None);
    }

    fn sampled(kill_rule: KillRule, kind: &str) -> ProcSample {
        ProcSample {
            pane_id: "tab:t1".into(), tab_id: Some("t1".into()), tab_title: "Claude Code".into(), session_id: Some("s1".into()), session_title: Some("Review #590".into()),
            project_path: None, project_name: None, cwd: "/work".into(), kind: kind.into(), harness: None, orphaned: false, pid: Some(400),
            cpu_percent: None, rss_bytes: None, child_count: None, kill_rule,
        }
    }

    /// An idle agent is asked about first, then stopped through its session
    /// (never by killing its pane), and one that started working is left.
    #[test]
    fn an_idle_agent_is_stopped_through_its_session_once_confirmed() {
        use crate::session::AgentStop;
        let asked = std::cell::RefCell::new(Vec::new());
        let stop = |answer: AgentStop| {
            let asked = &asked;
            move |session: &str, tab: &str| {
                asked.borrow_mut().push((session.to_string(), tab.to_string()));
                Ok(answer)
            }
        };
        let process = sampled(KillRule::Stop, "agent");

        let question = settle_kill(&process, false, &stop(AgentStop::Stopped)).unwrap().unwrap();
        assert!(!question.killed);
        assert!(question.confirmation.unwrap().starts_with("Stop the agent in Review #590? Its conversation is kept"));
        assert!(asked.borrow().is_empty(), "nothing is stopped before it is confirmed");

        let done = settle_kill(&process, true, &stop(AgentStop::Stopped)).unwrap().unwrap();
        assert!(done.killed);
        assert_eq!(asked.borrow().as_slice(), [("s1".to_string(), "t1".to_string())]);

        let busy = settle_kill(&process, true, &stop(AgentStop::Busy)).unwrap_err();
        assert!(busy.to_string().contains("started working"), "{busy}");

        // One at work, or started by hand, is not this popover's to stop.
        let working = settle_kill(&sampled(KillRule::None, "agent"), true, &stop(AgentStop::Stopped)).unwrap_err();
        assert!(working.to_string().contains("Stop it from its tab"), "{working}");
        assert_eq!(asked.borrow().len(), 2);
        // A shell's pane is still ended directly once confirmed.
        assert!(settle_kill(&sampled(KillRule::Confirm, "shell"), true, &stop(AgentStop::Stopped)).unwrap().is_none());
    }

    /// A tab is what its terminal holds now (#437): the pane of a tab whose
    /// agent exited is a shell, and a shell an agent was started in by hand
    /// is that agent's.
    #[test]
    fn a_pane_is_an_agents_or_a_shells_by_what_its_tab_holds() {
        let tab = |id: &str, follow: serde_json::Value| -> index::TabEntry {
            let mut entry = serde_json::json!({ "id": id, "harness": "codex", "created": "x" });
            entry.as_object_mut().unwrap().extend(follow.as_object().unwrap().clone());
            serde_json::from_value(entry).unwrap()
        };
        let session: index::SessionEntry = serde_json::from_value(serde_json::json!({ "id": "s1", "projectPath": "/work", "cwd": "/work", "title": "t", "created": "x", "modified": "y" })).unwrap();
        let session = index::SessionEntry {
            tabs: vec![
                tab("app", serde_json::json!({})),
                tab("exited", serde_json::json!({ "front": "terminal", "terminalTitle": "Terminal 2", "title": "An old conversation" })),
                tab("typed", serde_json::json!({ "front": "by_hand", "pane": "s1:shell" })),
            ],
            ..session
        };
        let sessions = [session];
        let sample = |pane: &str| bound_pane(&PaneInfo { id: pane.into(), pid: Some(400), running: true, cwd: "/work".into() }, &sessions, &HashMap::new(), Some(Aggregate::default()));
        let seen = |pane: &str| {
            let sample = sample(pane);
            (sample.kind, sample.tab_id, sample.tab_title, sample.harness, sample.kill_rule)
        };
        assert_eq!(seen("tab:app"), ("agent".into(), Some("app".into()), "Codex".into(), Some("codex".into()), KillRule::Stop));
        // Not called by the conversation it last held, and not an agent to count.
        assert_eq!(seen("tab:exited"), ("shell".into(), Some("exited".into()), "Terminal 2".into(), None, KillRule::None));
        assert_eq!(seen("s1:shell"), ("agent".into(), Some("typed".into()), "Codex".into(), Some("codex".into()), KillRule::None));
        // A shell nothing was started in is a shell of its own, as before.
        assert_eq!(seen("s1:other").0, "shell");
        assert_eq!(["tab:app", "tab:exited", "s1:shell", "s1:other", "tab:gone"].map(|pane| holds_agent(pane, &sessions)), [true, false, true, false, true]);
    }

    #[test]
    fn an_agent_pane_without_its_tab_requires_confirmation() {
        let pane = PaneInfo { id: "tab:gone".into(), pid: Some(400), running: true, cwd: "/work".into() };
        let process = bound_pane(&pane, &[], &HashMap::new(), Some(Aggregate::default()));
        assert!(process.orphaned);
        assert_eq!(process.kill_rule, KillRule::Confirm);
    }

    #[test]
    fn only_a_childless_shell_skips_confirmation() {
        let pane = PaneInfo { id: "shell:1".into(), pid: Some(400), running: true, cwd: "/work".into() };
        let idle = bound_pane(&pane, &[], &HashMap::new(), Some(Aggregate::default()));
        let busy = bound_pane(&pane, &[], &HashMap::new(), Some(Aggregate { child_count: 1, process_count: 2, ..Aggregate::default() }));
        assert_eq!(idle.kill_rule, KillRule::Idle);
        assert_eq!(busy.kill_rule, KillRule::Confirm);
    }
}
