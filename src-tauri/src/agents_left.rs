//! Agents that outlive their runtime. One over pipes that is at work when the
//! runtime is killed goes on with its turn, with nobody listening. Whoever
//! starts the chat again meanwhile would have two agents at work in one
//! conversation and one folder.
//!
//! So each runtime keeps a list on disk of the agents it started, and the next
//! one ends those that are left before it reads or sends anything. Never by a
//! number alone, which the system gives to another program: a process is the
//! one that was started only while it also began at the same moment, in the
//! same run of the computer. A list whose own runtime still lives is left
//! alone, and one that handed over to this process, which keeps its number, is
//! this one's. On Windows an agent's job ends it with the runtime.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

const FOLDER: &str = "agents-running";
/// How long an agent has to end by itself once it is asked to, and then to be gone once it is made to.
const ENDS_WITHIN: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Process {
    pid: u32,
    born: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct List {
    runtime: Process,
    agents: Vec<Process>,
}

static MINE: Mutex<Option<(PathBuf, List)>> = Mutex::new(None);
/// One could not be ended: nothing goes on by itself beside it.
static STAYS: AtomicBool = AtomicBool::new(false);

pub fn one_stays() -> bool { STAYS.load(Ordering::SeqCst) }

/// Before this runtime reads what the chats were doing, or starts anything: end the agents earlier ones left, and begin
/// this one's list.
pub fn begin(root: &Path) {
    let Some(me) = Process::of(std::process::id()) else { return };
    let folder = root.join(FOLDER);
    if let Err(error) = std::fs::create_dir_all(&folder) { log::warn!("keep a list of the running agents: {error:#}"); }
    let (agents, all_gone) = settle(&folder, &me);
    STAYS.store(!all_gone, Ordering::SeqCst);
    let list = List { runtime: me.clone(), agents };
    let path = folder.join(format!("{}.json", me.pid));
    save(&path, &list);
    *MINE.lock().unwrap_or_else(|e| e.into_inner()) = Some((path, list));
}

/// An agent was started as process `pid`. Called before it is sent anything.
pub fn started(pid: u32) {
    let mut mine = MINE.lock().unwrap_or_else(|e| e.into_inner());
    let (Some((path, list)), Some(agent)) = (mine.as_mut(), Process::of(pid)) else { return };
    list.agents.retain(Process::lives);
    list.agents.push(agent);
    save(path, list);
}

/// On disk for a runtime that dies, which needs no flush: an agent does not outlive the computer.
fn save(path: &Path, list: &List) {
    let saved = serde_json::to_vec(list).map_err(anyhow::Error::from).and_then(|bytes| crate::store::write_atomic_nosync(path, &bytes));
    if let Err(error) = saved { log::warn!("keep the list of the running agents: {error:#}"); }
}

/// The agents that are `me`'s already, and whether all that were left by runtimes that are gone have ended.
fn settle(folder: &Path, me: &Process) -> (Vec<Process>, bool) {
    let (mut mine, mut left, mut done) = (Vec::new(), Vec::new(), Vec::new());
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        let Some(list) = std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<List>(&bytes).ok()) else { continue };
        if list.runtime == *me {
            mine = list.agents.into_iter().filter(Process::lives).collect();
        } else if !list.runtime.lives() {
            left.extend(list.agents.into_iter().filter(Process::lives));
            done.push(path);
        }
    }
    if !left.is_empty() { log::info!("{} agent(s) outlived their runtime and are ended", left.len()); }
    let all_gone = end(left);
    if all_gone {
        for path in done { let _ = std::fs::remove_file(path); }
    }
    (mine, all_gone)
}

/// As `process_safety` ends an agent: first it alone is asked, since it may be writing a renewed sign-in, and what it
/// started ends with it. Whether all are gone.
fn end(left: Vec<Process>) -> bool {
    let mut left: Vec<(Process, bool)> = left.into_iter().map(|agent| { let leads = agent.leads_its_group(); (agent, leads) }).collect();
    for signal in [libc::SIGTERM, libc::SIGKILL] {
        for (agent, leads) in &left { agent.signal(signal, *leads && signal == libc::SIGKILL); }
        let until = Instant::now() + ENDS_WITHIN;
        loop {
            left.retain(|(agent, leads)| {
                let lives = agent.lives();
                // No new process gets the number of a group that still has members.
                if !lives && *leads { kill(-(agent.pid as i32), libc::SIGKILL); }
                lives
            });
            if left.is_empty() { return true; }
            if Instant::now() >= until { break; }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    for (agent, _) in &left { log::warn!("process {} outlived its runtime and could not be ended", agent.pid); }
    false
}

fn kill(pid: i32, signal: i32) {
    // SAFETY: sends a signal; a process or group that is gone is an error and nothing else.
    unsafe { libc::kill(pid, signal) };
}

impl Process {
    fn of(pid: u32) -> Option<Self> { Some(Self { pid, born: born(pid)? }) }

    /// Whether this very process still runs, and not another one under its number.
    fn lives(&self) -> bool { born(self.pid).is_some_and(|born| born == self.born) }

    fn leads_its_group(&self) -> bool {
        // SAFETY: asks for a number, and changes nothing.
        self.lives() && unsafe { libc::getpgid(self.pid as i32) } == self.pid as i32
    }

    fn signal(&self, signal: i32, group: bool) {
        if self.lives() { kill(if group { -(self.pid as i32) } else { self.pid as i32 }, signal); }
    }
}

/// When process `pid` began, in words that no other process under its number has. `None` for one that has ended, also
/// while nobody has taken note of that yet, and for another user's.
#[cfg(target_os = "macos")]
fn born(pid: u32) -> Option<String> {
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: a plain C struct, for which all zeroes is valid.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    // SAFETY: `info` is a buffer of `size` bytes, which is what this asks for.
    let read = unsafe { libc::proc_pidinfo(pid as i32, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    if read < size { return None; }
    // SAFETY: no preconditions.
    let ours = info.pbi_uid == unsafe { libc::geteuid() };
    (ours && info.pbi_status != libc::SZOMB).then(|| format!("{}.{:06}", info.pbi_start_tvsec, info.pbi_start_tvusec))
}

/// As on macOS. The moment is counted from the start of the computer here, so that start is named too.
#[cfg(not(target_os = "macos"))]
fn born(pid: u32) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let folder = PathBuf::from(format!("/proc/{pid}"));
    // SAFETY: no preconditions.
    if std::fs::metadata(&folder).ok()?.uid() != unsafe { libc::geteuid() } { return None; }
    let stat = std::fs::read_to_string(folder.join("stat")).ok()?;
    let mut fields = stat.rsplit_once(')')?.1.split_whitespace();
    if matches!(fields.next()?, "Z" | "X") { return None; }
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    Some(format!("{}:{}", boot.trim(), fields.nth(18)?))
}

#[cfg(test)]
mod tests {
    use std::io::BufRead;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command, Stdio};

    use super::*;

    /// A program in a group of its own, as an agent over pipes is, once it says that it is up.
    struct Agent(Child);

    impl Agent {
        fn running(script: &str) -> Self {
            let mut child = Command::new("/bin/sh").args(["-c", &format!("{script}\necho up\nwhile :; do sleep 0.1; done")])
                .stdin(Stdio::piped()).stdout(Stdio::piped()).process_group(0).spawn().unwrap();
            let mut said = String::new();
            std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut said).unwrap();
            assert_eq!(said, "up\n");
            Self(child)
        }

        fn process(&self) -> Process { Process::of(self.0.id()).expect("it runs") }
        fn runs(&mut self) -> bool { self.0.try_wait().unwrap().is_none() }
    }

    impl Drop for Agent {
        fn drop(&mut self) {
            if self.runs() { kill(-(self.0.id() as i32), libc::SIGKILL); }
            let _ = self.0.wait();
        }
    }

    fn me() -> Process { Process::of(std::process::id()).unwrap() }
    /// A runtime that was killed: no process has its number and its beginning.
    fn gone() -> Process { Process { pid: std::process::id(), born: "before".into() } }

    fn left_by(runtime: Process, agents: Vec<Process>) -> tempfile::TempDir {
        let folder = tempfile::tempdir().unwrap();
        save(&folder.path().join("list.json"), &List { runtime, agents });
        folder
    }

    #[test]
    fn an_agent_that_outlived_its_runtime_is_ended_before_anything_else() {
        // Its pipe is closed, which it does not mind: that is how it outlived the runtime.
        let mut agent = Agent::running("trap '' PIPE HUP");
        drop(agent.0.stdin.take());
        let folder = left_by(gone(), vec![agent.process()]);
        assert!(agent.runs());
        assert_eq!(settle(folder.path(), &me()), (Vec::new(), true));
        assert!(!agent.runs(), "gone when this returns");
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 0, "the list is done with");
    }

    #[test]
    fn one_that_does_not_end_when_it_is_asked_is_made_to_with_what_it_started() {
        let noted = tempfile::NamedTempFile::new().unwrap();
        let mut agent = Agent::running(&format!("trap '' TERM\nsleep 60 &\necho $! > '{}'", noted.path().display()));
        let command = Process::of(std::fs::read_to_string(noted.path()).unwrap().trim().parse().unwrap()).expect("its command runs");
        let folder = left_by(gone(), vec![agent.process()]);
        assert_eq!(settle(folder.path(), &me()), (Vec::new(), true));
        assert!(!agent.runs());
        let until = Instant::now() + Duration::from_secs(5);
        while command.lives() { assert!(Instant::now() < until, "what it started runs on"); std::thread::sleep(Duration::from_millis(20)); }
    }

    /// The system gave the number of an agent that is gone to another program.
    #[test]
    fn another_program_under_an_agents_number_is_left_alone() {
        let mut other = Agent::running("");
        let agent = Process { born: "1.000000".into(), ..other.process() };
        let folder = left_by(gone(), vec![agent]);
        assert_eq!(settle(folder.path(), &me()), (Vec::new(), true));
        assert!(other.runs());
    }

    #[test]
    fn one_that_ended_by_itself_is_waited_for_by_nobody() {
        let agent = Agent::running("");
        let was = agent.process();
        drop(agent);
        let began = Instant::now();
        assert_eq!(settle(left_by(gone(), vec![was]).path(), &me()), (Vec::new(), true));
        assert!(began.elapsed() < ENDS_WITHIN);
    }

    /// Another runtime on the same data still runs, and a runtime that handed over to a newer one is that one: it keeps
    /// its number and its beginning.
    #[test]
    fn the_agents_of_a_runtime_that_lives_are_its_own() {
        let (runtime, mut agent) = (Agent::running(""), Agent::running(""));
        let folder = left_by(runtime.process(), vec![agent.process()]);
        assert_eq!(settle(folder.path(), &me()), (Vec::new(), true));
        assert!(agent.runs());
        assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);
        let folder = left_by(me(), vec![agent.process()]);
        assert_eq!(settle(folder.path(), &me()), (vec![agent.process()], true));
        assert!(agent.runs());
    }

    #[test]
    fn a_list_that_cannot_be_read_ends_nobody() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("list.json"), "{\"runtime\":").unwrap();
        assert_eq!(settle(folder.path(), &me()), (Vec::new(), true));
    }
}
