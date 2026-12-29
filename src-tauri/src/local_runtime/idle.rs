//! Conservative last check at the end of an idle grace, not a polling sampler.
//! A child or an unreadable process table is work we cannot safely discard.
//!
//! Also defines the deterministic zero-ghost idle rest gate ([`IdleRestSnapshot`],
//! [`IdleVeto`], [`IdleRestTracker`]) used by detached/headless runtimes to
//! verify that zero open desktop windows, zero active PTYs, zero active
//! structured agents, zero active schedules/automations, zero active
//! relays/mobile/remote links, and zero background/child processes remain
//! before exiting cleanly.
use std::collections::HashSet;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};

/// Default detached idle rest duration before clean zero-ghost exit (60s).
pub const DEFAULT_IDLE_REST: Duration = crate::local_runtime::IDLE_GRACE;
/// Minimum configurable detached idle rest duration (1s).
pub const MIN_IDLE_REST: Duration = Duration::from_secs(1);
/// Maximum configurable detached idle rest duration (1h).
pub const MAX_IDLE_REST: Duration = Duration::from_secs(3600);

/// Clamp a user- or CLI-configured idle rest duration into safe bounds.
pub fn clamp_idle_rest(requested: Duration) -> Duration {
    requested.clamp(MIN_IDLE_REST, MAX_IDLE_REST)
}

/// Specific runtime condition vetoing detached zero-ghost idle exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IdleVeto {
    /// One or more open desktop windows or live client attachments remain.
    OpenDesktopWindows,
    /// One or more active PTY terminals or orphaned terminal process groups remain.
    ActivePtys,
    /// One or more live/in-flight structured agents or draining handover children remain.
    ActiveStructuredAgents,
    /// One or more enabled schedules, automations, or issue pipelines remain.
    ActiveSchedulesOrAutomations,
    /// One or more relays, machine hosts, mobile links, or remote links remain.
    ActiveRelaysOrRemoteLinks,
    /// Local VM or other background runtime work remains.
    ActiveBackgroundWork,
    /// Settled agent root processes still have child processes, or the process
    /// table could not be verified safely.
    UnverifiedOrBusyChildProcesses,
}

/// Explicit snapshot of every runtime subsystem that can veto zero-ghost idle exit.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IdleRestSnapshot {
    pub open_desktop_windows: bool,
    pub active_ptys: bool,
    pub active_structured_agents: bool,
    pub active_schedules_or_automations: bool,
    pub active_relays_or_remote_links: bool,
    pub active_background_work: bool,
}

impl IdleRestSnapshot {
    /// Collect all active veto reasons preventing idle exit right now.
    pub fn vetoes(&self) -> Vec<IdleVeto> {
        let mut out = Vec::new();
        if self.open_desktop_windows {
            out.push(IdleVeto::OpenDesktopWindows);
        }
        if self.active_ptys {
            out.push(IdleVeto::ActivePtys);
        }
        if self.active_structured_agents {
            out.push(IdleVeto::ActiveStructuredAgents);
        }
        if self.active_schedules_or_automations {
            out.push(IdleVeto::ActiveSchedulesOrAutomations);
        }
        if self.active_relays_or_remote_links {
            out.push(IdleVeto::ActiveRelaysOrRemoteLinks);
        }
        if self.active_background_work {
            out.push(IdleVeto::ActiveBackgroundWork);
        }
        out
    }

    /// Returns `true` only when every single veto condition is clear.
    pub fn is_idle(&self) -> bool {
        !self.open_desktop_windows
            && !self.active_ptys
            && !self.active_structured_agents
            && !self.active_schedules_or_automations
            && !self.active_relays_or_remote_links
            && !self.active_background_work
    }
}

/// Decision produced by [`IdleRestTracker::evaluate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdleRestDecision {
    /// At least one veto is active; idle rest clock is reset/cleared.
    StayAlive(Vec<IdleVeto>),
    /// All runtime vetoes are clear; waiting for the configured rest period to elapse.
    Resting {
        elapsed: Duration,
        remaining: Duration,
    },
    /// All runtime vetoes remained clear for the full rest period and the final
    /// conservative process-table confirmation passed: safe to exit cleanly.
    ExitNow,
}

/// Deterministic zero-ghost idle rest tracker with configurable rest window.
pub struct IdleRestTracker {
    rest_after: Duration,
    idle_since: Option<Instant>,
}

impl IdleRestTracker {
    pub fn new(rest_after: Duration) -> Self {
        Self {
            rest_after,
            idle_since: None,
        }
    }

    pub fn rest_after(&self) -> Duration {
        self.rest_after
    }

    #[cfg(test)]
    pub fn idle_since(&self) -> Option<Instant> {
        self.idle_since
    }

    pub fn arm(&mut self, at: Instant) {
        self.idle_since = Some(at);
    }

    #[cfg(unix)]
    pub fn arm_if_unset(&mut self, at: Instant) {
        self.idle_since.get_or_insert(at);
    }

    pub fn reset(&mut self) {
        self.idle_since = None;
    }

    /// Evaluate whether the detached runtime should stay alive, continue
    /// resting, or enter clean zero-ghost exit at timestamp `now`.
    ///
    /// `confirm_roots` is invoked conservatively ONLY once `snapshot.is_idle()`
    /// has held continuously for `rest_after` (never polled on every tick).
    pub fn evaluate(
        &mut self,
        now: Instant,
        snapshot: &IdleRestSnapshot,
        confirm_roots: impl FnOnce() -> bool,
    ) -> IdleRestDecision {
        let vetoes = snapshot.vetoes();
        if !vetoes.is_empty() {
            self.idle_since = None;
            return IdleRestDecision::StayAlive(vetoes);
        }
        let since = *self.idle_since.get_or_insert(now);
        let elapsed = now.saturating_duration_since(since);
        if elapsed < self.rest_after {
            return IdleRestDecision::Resting {
                elapsed,
                remaining: self.rest_after.saturating_sub(elapsed),
            };
        }
        if !confirm_roots() {
            // Re-arm the rest clock from `now` so a child process observed at
            // the boundary defers exit cleanly without thrashing `/bin/ps`.
            self.idle_since = Some(now);
            return IdleRestDecision::StayAlive(vec![IdleVeto::UnverifiedOrBusyChildProcesses]);
        }
        IdleRestDecision::ExitNow
    }
}

fn childless(output: &str, roots: &[u32]) -> Result<bool> {
    let mut seen = HashSet::new();
    let mut parents = HashSet::new();
    for line in output.lines().filter(|line| !line.trim().is_empty()) {
        let mut fields = line.split_whitespace();
        let pid: u32 = fields.next().context("missing pid")?.parse()?;
        let parent: u32 = fields.next().context("missing parent")?.parse()?;
        let state = fields.next().context("missing process state")?;
        if fields.next().is_some() { anyhow::bail!("unexpected process table field"); }
        seen.insert(pid);
        // One that has ended and was not reaped runs nothing, so it is no child
        // to wait for. An `l` says that others of its threads go on.
        if !state.starts_with('Z') || state.contains('l') { parents.insert(parent); }
    }
    Ok(roots.iter().all(|pid| seen.contains(pid) && !parents.contains(pid)))
}

fn table() -> Result<String> {
    let output = std::process::Command::new("/bin/ps").args(["-eo", "pid=,ppid=,stat="]).env("LC_ALL", "C").output()?;
    if !output.status.success() { anyhow::bail!("cannot classify idle runtime processes"); }
    Ok(String::from_utf8(output.stdout)?)
}

pub(crate) fn safe(roots: &[u32]) -> Result<bool> {
    if roots.is_empty() { return Ok(true); }
    childless(&table()?, roots)
}

/// One row of the process table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Process {
    pub pid: u32,
    pub parent: u32,
    pub group: u32,
    /// The program's name: its command's first word, without a directory or
    /// a login shell's leading `-`.
    pub name: String,
    /// It has ended, but what started it has not taken note. It runs nothing
    /// and holds nothing.
    pub dead: bool,
}

/// The process table, for telling an agent's work from its helpers (#730).
pub(crate) fn processes() -> Result<Vec<Process>> {
    let output = std::process::Command::new("/bin/ps").args(["-eo", "pid=,ppid=,pgid=,stat=,comm="]).env("LC_ALL", "C").output()?;
    if !output.status.success() { anyhow::bail!("cannot read the process table"); }
    parse(std::str::from_utf8(&output.stdout)?)
}

/// `pid ppid pgid stat comm` lines, as [`processes`] reads them.
pub(crate) fn parse(table: &str) -> Result<Vec<Process>> {
    table.lines().filter(|line| !line.trim().is_empty()).map(|line| {
        let mut fields = line.split_whitespace();
        let mut number = || -> Result<u32> { Ok(fields.next().context("missing process field")?.parse()?) };
        let (pid, parent, group) = (number()?, number()?, number()?);
        // One whose first thread ended while others go on is shown as ended too,
        // with an `l` for its threads: that one still runs.
        let state = fields.next().context("missing process state")?;
        let dead = state.starts_with('Z') && !state.contains('l');
        let name = fields.next().map(|command| command.rsplit('/').next().unwrap_or(command).trim_start_matches('-').to_string()).unwrap_or_default();
        Ok(Process { pid, parent, group, name, dead })
    }).collect()
}

/// How an agent's tools run a command: in a shell the agent starts.
const SHELLS: &[&str] = &["sh", "bash", "zsh", "dash", "fish", "ksh", "mksh", "tcsh", "csh", "nu"];

pub(crate) fn is_shell(process: &Process) -> bool { SHELLS.contains(&process.name.as_str()) }

/// Whether the agent whose process is `root` has work running beyond its own
/// helpers (#730): a shell it started, which is how its tools run a command,
/// with everything below it; or a process in its group no longer below it, as
/// a server is that a command left running after its shell exited. Its other
/// children are its MCP and language servers, with theirs: they start again
/// with the agent when its conversation resumes, so stopping them cuts
/// nothing short. Some start only when first used, mid-conversation, so the
/// time a process started does not tell them apart. One that has ended is no
/// work, however long the agent leaves it in the table.
pub(crate) fn working(table: &[Process], root: u32) -> bool {
    let mut below = HashSet::new();
    let mut next = vec![root];
    while let Some(pid) = next.pop() {
        for child in table.iter().filter(|process| process.parent == pid && process.pid != pid) {
            if below.insert(child.pid) { next.push(child.pid); }
        }
    }
    let mut running = table.iter().filter(|process| !process.dead);
    running.clone().any(|process| process.parent == root && is_shell(process))
        || running.any(|process| process.group == root && process.pid != root && !below.contains(&process.pid))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unknown_roots_children_and_malformed_tables_are_not_idle() {
        assert!(childless("1 0 Ss\n20 1 S\n", &[20]).unwrap());
        assert!(!childless("1 0 Ss\n20 1 S\n21 20 S\n", &[20]).unwrap());
        assert!(!childless("1 0 Ss\n", &[20]).unwrap());
        assert!(childless("20 unknown S\n", &[20]).is_err());
        assert!(childless("20 1\n", &[20]).is_err());
        assert!(childless("20 1 S extra\n", &[20]).is_err());
        assert!(childless("1 0 Ss\n20 1 S\n21 20 Z+\n", &[20]).unwrap(), "a child that ended");
        assert!(!childless("1 0 Ss\n20 1 S\n21 20 Zl\n", &[20]).unwrap(), "one with threads still running");
    }

    /// A real agent that never reaps its command: what ended is not waited for.
    #[cfg(unix)]
    #[test]
    fn a_child_that_ended_unreaped_does_not_keep_the_runtime() {
        use std::io::BufRead;
        use std::process::{Command, Stdio};
        // dash leaves it unreaped while it waits for input.
        let shell = if std::path::Path::new("/bin/dash").exists() { "/bin/dash" } else { "/bin/sh" };
        let mut agent = Command::new(shell).args(["-c", "sleep 300 >/dev/null & echo $!; read -r line"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let mut line = String::new();
        std::io::BufReader::new(agent.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let child: libc::pid_t = line.trim().parse().unwrap();
        let running = safe(&[agent.id()]).unwrap();
        // SAFETY: the test's own process.
        unsafe { libc::kill(child, libc::SIGKILL) };
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut idle = false;
        while !idle && Instant::now() < deadline {
            idle = safe(&[agent.id()]).unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }
        drop(agent.stdin.take());
        agent.wait().unwrap();
        assert!(!running, "a command that runs is waited for");
        assert!(idle, "one that ended is not");
    }

    /// #730 review: an agent's MCP and language servers are its own; a shell
    /// it started, and a server left in its group, are work.
    #[test]
    fn an_agents_helpers_are_told_from_the_work_its_tools_started() {
        // As this Mac showed: Claude Code (200) with npm-launched and native MCP servers.
        let helpers = "1 1 1 S launchd\n100 1 100 S terminalx-serve\n200 100 200 S /Users/me/.local/bin/claude\n\
            201 200 200 S npm exec rea-agents@6.4.0 mcp\n202 201 200 S node\n203 202 200 S sh\n204 200 200 S cua\n205 200 200 S rust-analyzer\n";
        let table = parse(helpers).unwrap();
        assert_eq!(table[2], Process { pid: 200, parent: 100, group: 200, name: "claude".into(), dead: false });
        assert_eq!(table[3].name, "npm", "a process title's first word");
        assert!(!working(&table, 200), "helpers, a shell below one included, are not work");
        // A tool's command, in a shell the agent started, running past its turn.
        let tool = parse(&format!("{helpers}300 200 200 S /bin/zsh\n301 300 200 S node\n")).unwrap();
        assert!(working(&tool, 200));
        assert!(working(&parse(&format!("{helpers}300 200 200 S -bash\n")).unwrap(), 200), "a login shell");
        // A server whose shell exited: under launchd, still in the agent's group.
        assert!(working(&parse(&format!("{helpers}400 1 200 S node\n")).unwrap(), 200));
        assert!(!working(&parse(&format!("{helpers}400 1 400 S node\n")).unwrap(), 200), "one in a group of its own is not the agent's");
        assert!(parse("200 x 200 S claude\n").is_err());
        assert!(parse("200 100 200\n").is_err());
        // Commands that ended and were not reaped, as Linux and macOS show them.
        for ended in ["300 200 200 Z sh <defunct>\n", "300 200 200 Z+ <defunct>\n", "400 1 200 Z node <defunct>\n"] {
            assert!(!working(&parse(&format!("{helpers}{ended}")).unwrap(), 200), "{ended}");
            let outlived = format!("{helpers}{ended}401 1 200 S node\n");
            assert!(working(&parse(&outlived).unwrap(), 200), "what it started still runs: {ended}");
        }
        assert!(working(&parse(&format!("{helpers}300 200 200 Zl sh <defunct>\n")).unwrap(), 200), "its other threads go on");
    }

    #[test]
    fn idle_rest_clamp_enforces_safe_bounds() {
        assert_eq!(clamp_idle_rest(Duration::ZERO), MIN_IDLE_REST);
        assert_eq!(clamp_idle_rest(Duration::from_secs(20)), Duration::from_secs(20));
        assert_eq!(clamp_idle_rest(DEFAULT_IDLE_REST), Duration::from_secs(60));
        assert_eq!(clamp_idle_rest(Duration::from_secs(99_999)), MAX_IDLE_REST);
    }

    #[test]
    fn every_veto_condition_blocks_idle_rest_and_reports_specific_reason() {
        let cases: &[(IdleRestSnapshot, IdleVeto)] = &[
            (
                IdleRestSnapshot { open_desktop_windows: true, ..Default::default() },
                IdleVeto::OpenDesktopWindows,
            ),
            (
                IdleRestSnapshot { active_ptys: true, ..Default::default() },
                IdleVeto::ActivePtys,
            ),
            (
                IdleRestSnapshot { active_structured_agents: true, ..Default::default() },
                IdleVeto::ActiveStructuredAgents,
            ),
            (
                IdleRestSnapshot { active_schedules_or_automations: true, ..Default::default() },
                IdleVeto::ActiveSchedulesOrAutomations,
            ),
            (
                IdleRestSnapshot { active_relays_or_remote_links: true, ..Default::default() },
                IdleVeto::ActiveRelaysOrRemoteLinks,
            ),
            (
                IdleRestSnapshot { active_background_work: true, ..Default::default() },
                IdleVeto::ActiveBackgroundWork,
            ),
        ];

        let t0 = Instant::now();
        for (snapshot, expected_veto) in cases {
            assert!(!snapshot.is_idle());
            assert_eq!(snapshot.vetoes(), vec![*expected_veto]);

            let mut tracker = IdleRestTracker::new(Duration::from_secs(20));
            let decision = tracker.evaluate(t0, snapshot, || {
                panic!("confirm_roots must never be called while a veto is active")
            });
            assert_eq!(decision, IdleRestDecision::StayAlive(vec![*expected_veto]));
            assert_eq!(tracker.idle_since(), None);
        }
    }

    #[test]
    fn idle_rest_tracker_exits_cleanly_only_after_uninterrupted_rest_and_root_confirmation() {
        let mut tracker = IdleRestTracker::new(Duration::from_secs(25));
        let clean = IdleRestSnapshot::default();
        let t0 = Instant::now();

        // Starts resting at t0; confirm_roots is NOT called before rest_after.
        let d0 = tracker.evaluate(t0, &clean, || panic!("too early"));
        assert_eq!(
            d0,
            IdleRestDecision::Resting {
                elapsed: Duration::ZERO,
                remaining: Duration::from_secs(25),
            }
        );

        let d1 = tracker.evaluate(t0 + Duration::from_secs(10), &clean, || panic!("too early"));
        assert_eq!(
            d1,
            IdleRestDecision::Resting {
                elapsed: Duration::from_secs(10),
                remaining: Duration::from_secs(15),
            }
        );

        // Brief activity blip resets the rest clock completely.
        let busy = IdleRestSnapshot {
            active_structured_agents: true,
            active_relays_or_remote_links: true,
            ..Default::default()
        };
        assert_eq!(
            tracker.evaluate(t0 + Duration::from_secs(20), &busy, || panic!("busy")),
            IdleRestDecision::StayAlive(vec![
                IdleVeto::ActiveStructuredAgents,
                IdleVeto::ActiveRelaysOrRemoteLinks,
            ])
        );
        assert_eq!(tracker.idle_since(), None);

        // Back to idle at t = 21s.
        let t_idle = t0 + Duration::from_secs(21);
        assert_eq!(
            tracker.evaluate(t_idle, &clean, || panic!("just restarted")),
            IdleRestDecision::Resting {
                elapsed: Duration::ZERO,
                remaining: Duration::from_secs(25),
            }
        );

        // At t = 46s (25s elapsed), if confirm_roots detects a busy child process,
        // exit is vetoed and the rest window re-arms from t = 46s.
        let t_boundary = t_idle + Duration::from_secs(25);
        assert_eq!(
            tracker.evaluate(t_boundary, &clean, || false),
            IdleRestDecision::StayAlive(vec![IdleVeto::UnverifiedOrBusyChildProcesses])
        );
        assert_eq!(tracker.idle_since(), Some(t_boundary));

        // Still resting 10s after the failed root confirmation.
        assert_eq!(
            tracker.evaluate(t_boundary + Duration::from_secs(10), &clean, || panic!("re-armed")),
            IdleRestDecision::Resting {
                elapsed: Duration::from_secs(10),
                remaining: Duration::from_secs(15),
            }
        );

        // Once the re-armed rest period elapses and confirm_roots succeeds -> ExitNow!
        assert_eq!(
            tracker.evaluate(t_boundary + Duration::from_secs(25), &clean, || true),
            IdleRestDecision::ExitNow
        );
    }
}
