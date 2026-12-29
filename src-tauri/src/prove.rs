//! `terminalx prove`: whether a project's check notices broken rules.
//!
//! A green check says little until it has been seen red. This takes a list of
//! rules, each with one small edit that breaks it, and runs the check on a
//! fresh copy of the current commit: untouched, once with each edit, and
//! untouched again. A rule is held when the check fails with its edit.
//!
//! Whoever wrote the check does not get to say how that went. An agent that
//! prepares a project hands over the edits, and reads the answer here like
//! anybody else.

use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::automations::precheck::{execute_told, PrecheckOutcome, PrecheckTrial};

/// How long one run of the check, or the setup, may take.
pub const DEFAULT_MINUTES: u32 = 10;
pub const MAX_MINUTES: u32 = 60;
/// Each rule is a whole run of the check.
pub const MAX_BREAKS: usize = 40;
/// The end of a failed command's output that is shown.
const TAIL_LINES: usize = 12;
/// How much of an output is looked at, from its end.
const READ_BYTES: u64 = 512 * 1024;
/// How a shell says that what it ran was killed or told to end. Any other
/// signal is a crash, and that is an answer of the program's.
const KILLED: i32 = 137;
const TERMINATED: i32 = 143;
/// Between two versions of a file. Python takes a file of the same size and the
/// same whole second for the one it compiled, and would run the last edit's code.
const APART: Duration = Duration::from_secs(2);

/// One rule and the edit that breaks it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Break {
    /// What the rule says, in a sentence.
    pub rule: String,
    /// The file it is broken in, from the repository's root.
    pub file: String,
    /// Text that is in the file exactly once.
    pub find: String,
    pub replace: String,
}

#[derive(Debug, Clone)]
pub struct Request {
    pub check: String,
    /// Run once in the fresh copy before anything else: `npm ci`, say.
    pub setup: Option<String>,
    pub breaks: Vec<Break>,
    pub minutes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "outcome")]
pub enum Outcome {
    /// The check failed, as it should.
    Held,
    /// The check passed although the rule was broken.
    Missed,
    /// The edit could not be made, or proves nothing.
    NotTried { why: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tried {
    pub rule: String,
    pub file: String,
    #[serde(flatten)]
    pub outcome: Outcome,
    /// The first line the check printed that it did not print on the untouched
    /// copy: a rule may be noticed by the test for it, or because the edit
    /// broke the program altogether.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub said: Option<String>,
    pub seconds: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Proof {
    pub commit: String,
    pub check: String,
    pub rules: Vec<Tried>,
    /// Why the check proves nothing here, whatever it said about the rules.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invalid: Option<String>,
}

impl Proof {
    pub fn held(&self) -> usize {
        self.rules.iter().filter(|tried| tried.outcome == Outcome::Held).count()
    }

    /// Every rule was broken once, and the check noticed each time.
    pub fn complete(&self) -> bool {
        self.invalid.is_none() && !self.rules.is_empty() && self.held() == self.rules.len()
    }

    pub fn text(&self) -> String {
        let mut text = format!("Check:  {}\nCommit: {}, in a fresh copy\n\n", self.check, self.commit.chars().take(10).collect::<String>());
        for tried in &self.rules {
            let (word, why) = match &tried.outcome {
                Outcome::Held => ("noticed", tried.said.as_ref().map(|said| format!("\n            {said}")).unwrap_or_default()),
                Outcome::Missed => ("MISSED", "\n            The check passed although this rule was broken.".into()),
                Outcome::NotTried { why } => ("not tried", format!("\n            {why}")),
            };
            text.push_str(&format!("{word:<10}  {}  ({}, {} s){why}\n", tried.rule, tried.file, tried.seconds));
        }
        match &self.invalid {
            Some(why) => text.push_str(&format!("{}This proves nothing: {why}", if self.rules.is_empty() { "" } else { "\n" })),
            None => {
                let all = self.rules.len();
                text.push_str(&format!("\nThe check notices {} of {all} broken rule{}.", self.held(), if all == 1 { "" } else { "s" }));
            }
        }
        text
    }
}

pub fn read_breaks(text: &str) -> Result<Vec<Break>> {
    let breaks: Vec<Break> = serde_json::from_str(text).context("The rules must be a JSON list of {\"rule\", \"file\", \"find\", \"replace\"}")?;
    if breaks.is_empty() {
        bail!("The list of rules is empty.");
    }
    if breaks.len() > MAX_BREAKS {
        bail!("At most {MAX_BREAKS} rules at a time: each one is a whole run of the check.");
    }
    Ok(breaks)
}

/// The command line, the same for `terminalx prove` and, on a computer
/// without the app, `terminalx-serve prove`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    pub check: String,
    pub setup: Option<String>,
    /// The file with the rules.
    pub breaks: String,
    pub minutes: u32,
}

pub fn parse(args: &[String]) -> Result<Asked> {
    let (mut check, mut setup, mut breaks, mut minutes) = (None, None, None, None);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (name, given) = arg.split_once('=').map_or((arg.as_str(), None), |(name, value)| (name, Some(value.to_string())));
        let slot = match name {
            "--check" => &mut check,
            "--setup" => &mut setup,
            "--breaks" => &mut breaks,
            "--minutes" => &mut minutes,
            _ => bail!("prove does not know {arg}. It takes --check COMMAND, --breaks FILE, --setup COMMAND and --minutes N."),
        };
        let value = given.or_else(|| args.next().cloned()).with_context(|| format!("{name} needs a value."))?;
        if slot.replace(value).is_some() {
            bail!("{name} is given twice.");
        }
    }
    let said = |text: Option<String>| text.filter(|text| !text.trim().is_empty());
    let minutes = match minutes {
        None => DEFAULT_MINUTES,
        Some(text) => text.parse::<u32>().ok().filter(|minutes| (1..=MAX_MINUTES).contains(minutes)).with_context(|| format!("--minutes is 1 to {MAX_MINUTES}."))?,
    };
    Ok(Asked {
        check: said(check).context("Say which command checks the project: --check COMMAND.")?,
        breaks: said(breaks).context("Say which rules to break: --breaks FILE, a JSON list of {\"rule\", \"file\", \"find\", \"replace\"}.")?,
        setup: said(setup),
        minutes,
    })
}

/// The proof somebody asked for on a command line, in the folder they are in.
pub fn asked(asked: Asked, progress: impl FnMut(&str)) -> Result<Proof> {
    let under_way = UnderWay::watched();
    let text = std::fs::read_to_string(&asked.breaks).with_context(|| asked.breaks.clone())?;
    let request = Request { check: asked.check, setup: asked.setup, breaks: read_breaks(&text)?, minutes: asked.minutes };
    prove(&std::env::current_dir()?, &request, &under_way, progress)
}

/// 0: every broken rule was noticed. 1: one was missed or not tried, or the
/// check proves nothing. 2: it could not be run at all.
pub fn exit_code(proof: &Result<Proof>) -> i32 {
    match proof {
        Ok(proof) => i32::from(!proof.complete()),
        Err(_) => 2,
    }
}

/// `terminalx-serve prove`.
pub fn run(args: &[String]) -> i32 {
    let json = args.iter().any(|arg| arg == "--json");
    let rest: Vec<String> = args.iter().filter(|arg| *arg != "--json").cloned().collect();
    // Whoever read this may have gone (`| head`): that ends no proof halfway.
    let tell = |text: &str| { let _ = writeln!(std::io::stderr(), "{text}"); };
    let say = |text: &str| { let _ = writeln!(std::io::stdout(), "{text}"); };
    let proof = parse(&rest).and_then(|parsed| asked(parsed, tell));
    match &proof {
        Ok(proof) if json => say(&serde_json::json!({ "ok": true, "result": proof }).to_string()),
        Ok(proof) => say(&proof.text()),
        Err(error) if json => say(&serde_json::json!({ "ok": false, "error": { "message": format!("{error:#}") } }).to_string()),
        Err(error) => tell(&format!("{error:#}")),
    }
    exit_code(&proof)
}

fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git").arg("-C").arg(dir).args(args).stdin(Stdio::null()).output().context("git could not be started")?;
    if !output.status.success() {
        bail!("git {}: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim_end().to_string())
}

/// A checkout of the commit that nobody else uses, gone when this is dropped.
struct Copy {
    root: PathBuf,
    dir: tempfile::TempDir,
    /// When a file in it was last written, as the file says.
    stamp: std::cell::Cell<SystemTime>,
}

impl Copy {
    fn of(root: &Path, commit: &str) -> Result<Self> {
        let dir = tempfile::Builder::new().prefix("terminalx-prove-").tempdir()?;
        let copy = Self { root: root.to_path_buf(), dir, stamp: std::cell::Cell::new(SystemTime::now()) };
        git(root, &["worktree", "add", "--quiet", "--detach", "--force", &copy.path().to_string_lossy(), commit])?;
        copy.stamp.set(SystemTime::now());
        Ok(copy)
    }

    /// Write a file so that every build tool and cache sees a newer one.
    fn write(&self, path: &Path, text: &str) -> Result<()> {
        std::fs::write(path, text)?;
        let stamp = SystemTime::now().max(self.stamp.get() + APART);
        std::fs::File::options().write(true).open(path)?.set_modified(stamp)?;
        self.stamp.set(stamp);
        Ok(())
    }

    /// Run a command in it, with what it prints in a file, whose end is kept.
    fn run(&self, command: &str, limit: Duration, under_way: &UnderWay) -> Result<Ran> {
        if under_way.over.load(Ordering::SeqCst) { bail!("Told to end before the proof was complete."); }
        let output = self.dir.path().join("output");
        let _ = std::fs::remove_file(&output);
        let told = format!("{{ {command}\n}} >\"$TERMINALX_PROVE_OUTPUT\" 2>&1");
        let set = [("TERMINALX_PROVE_OUTPUT".to_string(), output.to_string_lossy().into_owned())];
        let trial = execute_told(&told, limit, &self.path(), &set, &[], |pid| under_way.began(pid));
        under_way.group.store(0, Ordering::SeqCst);
        if output.exists() || trial.result.timed_out { return Ok(Ran { lines: lines_of(&output), trial }); }
        // A security profile that lets nothing be written beside the copy: the
        // shell refused before it ran anything. The start of the output is there then.
        let trial = execute_told(command, limit, &self.path(), &[], &[], |pid| under_way.began(pid));
        under_way.group.store(0, Ordering::SeqCst);
        let printed = format!("{}\n{}", trial.result.stdout_tail, trial.result.stderr_tail);
        Ok(Ran { lines: lines(&printed), trial })
    }

    fn path(&self) -> PathBuf {
        self.dir.path().join("copy")
    }
}

impl Drop for Copy {
    fn drop(&mut self) {
        if let Err(error) = git(&self.root, &["worktree", "remove", "--force", "--force", &self.path().to_string_lossy()]) {
            log::warn!("prove: remove the copy: {error:#}");
        }
    }
}

/// One run of a command.
struct Ran {
    trial: PrecheckTrial,
    /// What it printed, empty lines left out.
    lines: Vec<String>,
}

impl Ran {
    fn passed(&self) -> bool {
        self.trial.outcome != PrecheckOutcome::Failed
    }

    fn tail(&self) -> String {
        self.lines[self.lines.len().saturating_sub(TAIL_LINES)..].iter().map(|line| format!("\n    {line}")).collect()
    }

    /// What it printed that `clean` did not, or its last words.
    fn news(&self, clean: &Ran) -> Option<String> {
        let known: std::collections::HashSet<&str> = clean.lines.iter().map(String::as_str).collect();
        self.lines.iter().find(|line| !known.contains(line.as_str())).or(self.lines.last()).cloned()
    }

    /// What a failure says about a broken rule. Only an exit of the check's
    /// own is an answer.
    fn outcome(&self, minutes: u32) -> Outcome {
        if self.trial.result.timed_out {
            Outcome::NotTried { why: format!("The check did not finish within {minutes} minutes.") }
        } else if self.passed() {
            Outcome::Missed
        } else if matches!(self.trial.result.exit_code, None | Some(KILLED | TERMINATED)) {
            Outcome::NotTried { why: "The check was killed before it had an answer.".into() }
        } else {
            Outcome::Held
        }
    }
}

fn lines_of(output: &Path) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};
    let read = || -> std::io::Result<Vec<u8>> {
        let mut file = std::fs::File::open(output)?;
        let length = file.metadata()?.len();
        file.seek(SeekFrom::Start(length.saturating_sub(READ_BYTES)))?;
        let mut bytes = Vec::new();
        file.take(READ_BYTES).read_to_end(&mut bytes)?;
        Ok(bytes)
    };
    lines(&read().map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).unwrap_or_default())
}

fn lines(text: &str) -> Vec<String> {
    text.lines().map(|line| line.trim_end().chars().filter(|ch| !ch.is_control() || *ch == '\t').take(300).collect::<String>()).filter(|line| !line.trim().is_empty()).collect()
}

/// A test, by its name, or by where in a Rust file the edit is.
fn breaks_a_test(change: &Break, text: &str) -> bool {
    let stem = Path::new(&change.file).file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    crate::issue_pipeline::ci_fix::is_test(&change.file)
        || ["Test", "Tests", "Spec", "TestCase"].iter().any(|ending| stem.ends_with(ending))
        || (change.file.ends_with(".rs") && text.find(change.find.as_str()).is_some_and(|at| in_rust_tests(&text[..at])))
}

/// Whether a Rust file, read up to here, is inside a `#[cfg(test)] mod … {`
/// that has not ended. Tests are the end of a file as a rule, not always.
fn in_rust_tests(before: &str) -> bool {
    static TESTS: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let tests = TESTS.get_or_init(|| regex::Regex::new(r"(?m)^#\[cfg\((?:all\()?test\b[^\n]*\)\]\s*(?:#\[[^\n]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{").expect("test module pattern"));
    // One at the left edge ends with a brace at the left edge.
    tests.find_iter(before).last().is_some_and(|module| !before[module.end()..].contains("\n}"))
}

/// The broken file's text, or why this edit proves nothing.
fn broken(copy: &Path, change: &Break) -> std::result::Result<(PathBuf, String, String), String> {
    let relative = Path::new(&change.file);
    if change.file.trim().is_empty() || relative.components().any(|part| !matches!(part, Component::Normal(_) | Component::CurDir)) {
        return Err("The file must be a path inside the repository.".into());
    }
    let path = copy.join(relative);
    let inside = path.canonicalize().ok().zip(copy.canonicalize().ok()).is_some_and(|(path, copy)| path.starts_with(copy));
    if !inside {
        return Err("There is no such file in the commit.".into());
    }
    let before = std::fs::read_to_string(&path).map_err(|_| "The file is not text.".to_string())?;
    // A check that fails because its own test was changed says nothing about the program.
    if breaks_a_test(change, &before) {
        return Err("This is a test. Break the program, not what checks it.".into());
    }
    if change.find.is_empty() || change.find == change.replace {
        return Err("The edit changes nothing.".into());
    }
    match before.matches(change.find.as_str()).count() {
        1 => Ok((path, before.replacen(change.find.as_str(), &change.replace, 1), before)),
        0 => Err("The text to find is not in the file.".into()),
        times => Err(format!("The text to find is in the file {times} times, and has to be there once.")),
    }
}

/// Run it all in a fresh copy of the commit `dir` is at. `progress` hears of
/// each step as it begins.
pub fn prove(dir: &Path, request: &Request, under_way: &UnderWay, mut progress: impl FnMut(&str)) -> Result<Proof> {
    let root = PathBuf::from(git(dir, &["rev-parse", "--show-toplevel"]).context("This folder is not in a Git repository")?);
    let commit = git(&root, &["rev-parse", "HEAD"]).context("There is no commit to prove anything about")?;
    // What is not committed is not in the copy, and would be missing from the proof without a word.
    if !git(&root, &["status", "--porcelain", "--untracked-files=no"])?.is_empty() {
        bail!("There are changes that are not committed. Commit them first: the proof is of a commit.");
    }
    let minutes = request.minutes.clamp(1, MAX_MINUTES);
    let limit = Duration::from_secs(u64::from(minutes) * 60);
    let copy = Copy::of(&root, &commit)?;
    under_way.copied(Some((copy.root.clone(), copy.path())));
    let folder = copy.path();
    let run = |command: &str| copy.run(command, limit, under_way);
    let mut proof = Proof { commit, check: request.check.clone(), rules: Vec::new(), invalid: None };

    if let Some(setup) = &request.setup {
        progress(&format!("Setting up the copy: {setup}"));
        let ran = run(setup)?;
        if !ran.passed() {
            proof.invalid = Some(format!("the setup `{setup}` failed in a fresh copy.{}", ran.tail()));
            return Ok(proof);
        }
    }
    progress("Running the check on the untouched copy");
    let clean = run(&request.check)?;
    if !clean.passed() {
        let hint = if clean.trial.result.timed_out { format!(" It did not finish within {minutes} minutes.") } else if request.setup.is_none() { " If it needs something installed first, give the command with --setup.".into() } else { String::new() };
        proof.invalid = Some(format!("the check fails in a fresh copy before anything is broken.{hint}{}", clean.tail()));
        return Ok(proof);
    }
    for (at, change) in request.breaks.iter().enumerate() {
        progress(&format!("Breaking rule {} of {}: {}", at + 1, request.breaks.len(), change.rule));
        let mut tried = Tried { rule: change.rule.clone(), file: change.file.clone(), outcome: Outcome::Held, said: None, seconds: 0 };
        match broken(&folder, change) {
            Err(why) => tried.outcome = Outcome::NotTried { why },
            Ok((path, after, before)) => {
                copy.write(&path, &after)?;
                let ran = run(&request.check)?;
                copy.write(&path, &before)?;
                tried.seconds = ran.trial.result.duration_ms / 1000;
                tried.outcome = ran.outcome(minutes);
                tried.said = ran.news(&clean);
            }
        }
        proof.rules.push(tried);
    }
    // A check that fails now failed for another reason than the edits.
    progress("Running the check on the untouched copy once more");
    let again = run(&request.check)?;
    if !again.passed() {
        proof.invalid = Some(format!("with every edit taken back the check does not pass any more, so it does not give the same answer twice.{}", again.tail()));
    }
    under_way.copied(None);
    Ok(proof)
}

/// What one proof has running and lying around. Ctrl-C, or an agent whose
/// command ran out of time: without this the check, which has a process group
/// of its own, would go on without its limit, and the copy stay in the
/// repository's list of worktrees.
#[derive(Default)]
pub struct UnderWay {
    /// The check's process group now, or 0.
    group: AtomicU32,
    /// Told to end: nothing more is started.
    over: AtomicBool,
    /// The repository, and the copy made of it.
    copy: Mutex<Option<(PathBuf, PathBuf)>>,
}

impl UnderWay {
    fn copied(&self, copy: Option<(PathBuf, PathBuf)>) {
        *self.copy.lock().unwrap_or_else(|error| error.into_inner()) = copy;
    }

    /// A command began. One that began while this was told to end is ended too.
    fn began(&self, group: u32) {
        self.group.store(group, Ordering::SeqCst);
        if self.over.load(Ordering::SeqCst) { self.kill(); }
    }

    fn kill(&self) {
        let group = self.group.swap(0, Ordering::SeqCst);
        #[cfg(unix)]
        if group > 1 {
            // SAFETY: the group is that of a child this process has not reaped yet.
            unsafe { libc::killpg(group as libc::pid_t, libc::SIGKILL) };
        }
        #[cfg(not(unix))]
        let _ = group;
    }

    /// End what runs and take the copy away.
    #[cfg(unix)]
    fn clean(&self) {
        self.over.store(true, Ordering::SeqCst);
        self.kill();
        let copy = self.copy.lock().unwrap_or_else(|error| error.into_inner()).take();
        if let Some((root, copy)) = copy {
            let _ = git(&root, &["worktree", "remove", "--force", "--force", &copy.to_string_lossy()]);
            if let Some(folder) = copy.parent() {
                let _ = std::fs::remove_dir_all(folder);
            }
        }
    }

    /// Clean up when this process is told to end. For one that does nothing
    /// but prove. By handlers and not by blocking the signals, since what is
    /// started inherits a blocked one, and a check that ends its own server
    /// could not. On Windows a check is tied to this process and ends with it.
    pub fn watched() -> Arc<Self> {
        let under_way = Arc::new(Self::default());
        #[cfg(unix)]
        if let Some(mut told) = signals::told() {
            let cleaned = under_way.clone();
            std::thread::spawn(move || {
                use std::io::Read;
                let mut signal = [0u8];
                if told.read_exact(&mut signal).is_ok() {
                    cleaned.clean();
                    std::process::exit(128 + i32::from(signal[0]));
                }
            });
        }
        under_way
    }
}

#[cfg(unix)]
mod signals {
    use std::os::fd::{FromRawFd, IntoRawFd};
    use std::sync::atomic::{AtomicI32, Ordering};

    static TELL: AtomicI32 = AtomicI32::new(-1);

    extern "C" fn tell(signal: libc::c_int) {
        let byte = signal as u8;
        // SAFETY: `write` may be called in a handler, and the byte outlives the call.
        unsafe { libc::write(TELL.load(Ordering::SeqCst), (&raw const byte).cast(), 1) };
    }

    /// Where the number of a signal that asks this process to end can be read.
    pub(super) fn told() -> Option<std::fs::File> {
        let mut ends = [0; 2];
        // SAFETY: `ends` has room for the two descriptors, and each is owned once from here.
        let (read, write) = unsafe {
            if libc::pipe(ends.as_mut_ptr()) != 0 { return None; }
            for end in ends { libc::fcntl(end, libc::F_SETFD, libc::FD_CLOEXEC); }
            (std::fs::File::from_raw_fd(ends[0]), std::fs::File::from_raw_fd(ends[1]))
        };
        TELL.store(write.into_raw_fd(), Ordering::SeqCst);
        for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
            // SAFETY: both structures are valid for the calls, and the handler only writes to a pipe.
            unsafe {
                let mut before: libc::sigaction = std::mem::zeroed();
                libc::sigaction(signal, std::ptr::null(), &mut before);
                // Told to outlive its terminal (`nohup`), it does.
                if before.sa_sigaction == libc::SIG_IGN { continue; }
                let mut action: libc::sigaction = std::mem::zeroed();
                action.sa_sigaction = tell as *const () as usize;
                action.sa_flags = libc::SA_RESTART;
                libc::sigemptyset(&mut action.sa_mask);
                libc::sigaction(signal, &action, std::ptr::null_mut());
            }
        }
        Some(read)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn prove(dir: &Path, request: &Request, progress: impl FnMut(&str)) -> Result<Proof> {
        super::prove(dir, request, &UnderWay::default(), progress)
    }

    const PROGRAM: &str = "#!/bin/sh\n[ \"$1\" -gt 23 ] && { echo 'no such hour' >&2; exit 1; }\n[ -n \"$2\" ] || set -- \"$1\" 0\nprintf '%02d:%02d\\n' \"$1\" \"$2\"\n";
    const TESTS: &str = "#!/bin/sh\nsh clock.sh 24 0 2>/dev/null && exit 1\n[ \"$(sh clock.sh 7 5)\" = 07:05 ] || { echo 7:5 is not 07:05; failed=1; }\necho all looked at\nexit ${failed:-0}\n";

    fn repository(tests: &str) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("tests")).unwrap();
        std::fs::write(dir.path().join("clock.sh"), PROGRAM).unwrap();
        std::fs::write(dir.path().join("tests/run.sh"), tests).unwrap();
        for args in [&["init", "-q"][..], &["add", "."], &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--no-verify", "-m", "Tell the time"]] {
            git(dir.path(), args).unwrap();
        }
        dir
    }

    fn breaks() -> Vec<Break> {
        read_breaks(r#"[
            {"rule": "An hour over 23 is refused", "file": "clock.sh", "find": "-gt 23", "replace": "-gt 99"},
            {"rule": "Minutes have two digits", "file": "clock.sh", "find": "%02d:%02d", "replace": "%02d:%d"},
            {"rule": "Minutes may be left out", "file": "clock.sh", "find": "set -- \"$1\" 0", "replace": "exit 1"}
        ]"#).unwrap()
    }

    fn request(breaks: Vec<Break>) -> Request {
        Request { check: "sh tests/run.sh".into(), setup: None, breaks, minutes: 1 }
    }

    fn copies(dir: &Path) -> usize {
        // Read while one is being made or removed, git may refuse: none, then, and the next look counts.
        git(dir, &["worktree", "list", "--porcelain"]).unwrap_or_default().matches("worktree ").count()
    }

    #[test]
    fn it_says_which_broken_rules_the_check_notices_and_leaves_nothing_behind() {
        let repo = repository(TESTS);
        let mut steps = Vec::new();
        let proof = prove(repo.path(), &request(breaks()), |step| steps.push(step.to_string())).unwrap();
        assert_eq!(proof.invalid, None);
        let outcomes: Vec<&Outcome> = proof.rules.iter().map(|tried| &tried.outcome).collect();
        assert_eq!(outcomes, [&Outcome::Held, &Outcome::Held, &Outcome::Missed], "no test leaves the minutes out");
        assert!(!proof.complete());
        assert!(proof.text().ends_with("The check notices 2 of 3 broken rules."), "{}", proof.text());
        assert!(proof.text().contains("MISSED      Minutes may be left out"));
        assert_eq!(steps.len(), 5);
        assert_eq!(proof.rules[1].said.as_deref(), Some("7:5 is not 07:05"), "a reader sees why the check failed");
        // The checkout it was asked from was not touched, and the copy is gone.
        assert_eq!(std::fs::read_to_string(repo.path().join("clock.sh")).unwrap(), PROGRAM);
        assert_eq!(copies(repo.path()), 1);

        let held = prove(repo.path(), &request(breaks()[..2].to_vec()), |_| {}).unwrap();
        assert!(held.complete());
    }

    #[test]
    fn a_check_that_fails_on_its_own_or_changes_its_mind_proves_nothing() {
        let repo = repository("exit 1\n");
        let proof = prove(repo.path(), &request(breaks()), |_| {}).unwrap();
        assert!(proof.invalid.as_deref().unwrap().starts_with("the check fails in a fresh copy before anything is broken. If it needs something installed first"));
        assert!(proof.rules.is_empty() && !proof.complete());
        assert_eq!(copies(repo.path()), 1);

        // Passes once, and never again.
        let repo = repository("[ -e ran ] && exit 1\ntouch ran\n");
        let proof = prove(repo.path(), &request(breaks()[..1].to_vec()), |_| {}).unwrap();
        assert_eq!(proof.rules[0].outcome, Outcome::Held);
        assert!(proof.invalid.as_deref().unwrap().contains("does not give the same answer twice") && !proof.complete());
        assert!(proof.text().contains("This proves nothing:"), "{}", proof.text());
    }

    #[test]
    fn the_setup_runs_first_and_only_in_the_copy() {
        let repo = repository("[ -e installed ] || exit 1\nsh clock.sh 24 0 2>/dev/null && exit 1\nexit 0\n");
        let mut asked = request(breaks()[..1].to_vec());
        asked.setup = Some("touch installed".into());
        assert!(prove(repo.path(), &asked, |_| {}).unwrap().complete());
        assert!(!repo.path().join("installed").exists());
        asked.setup = Some("echo no network >&2; exit 3".into());
        let failed = prove(repo.path(), &asked, |_| {}).unwrap().invalid.unwrap();
        assert!(failed.contains("failed in a fresh copy") && failed.contains("no network"), "{failed}");
    }

    #[test]
    fn edits_that_prove_nothing_are_named_and_not_counted() {
        let repo = repository(TESTS);
        let edit = |file: &str, find: &str, replace: &str| Break { rule: "r".into(), file: file.into(), find: find.into(), replace: replace.into() };
        let tried = prove(repo.path(), &request(vec![
            edit("tests/run.sh", "exit 1\n[", "exit 0\n["),
            edit("clock.sh", "\"$1\"", "\"$2\""),
            edit("clock.sh", "midnight", "noon"),
            edit("clock.sh", "-gt 23", "-gt 23"),
            edit("../clock.sh", "a", "b"),
            edit("/etc/hosts", "a", "b"),
            edit("gone.sh", "a", "b"),
        ]), |_| {}).unwrap();
        let why: Vec<String> = tried.rules.iter().map(|tried| match &tried.outcome { Outcome::NotTried { why } => why.clone(), other => panic!("{other:?}") }).collect();
        assert_eq!(why, [
            "This is a test. Break the program, not what checks it.",
            "The text to find is in the file 3 times, and has to be there once.",
            "The text to find is not in the file.",
            "The edit changes nothing.",
            "The file must be a path inside the repository.",
            "The file must be a path inside the repository.",
            "There is no such file in the commit.",
        ]);
        assert!(!tried.complete());
    }

    #[test]
    fn a_cache_that_goes_by_size_and_second_cannot_answer_with_the_last_edit() {
        // As Python does it: compiled again only when the size or the whole second differ.
        let repo = repository("stamp=$(ls -l clock.sh | awk '{print $5}')-$(date -r clock.sh +%s)\n[ \"$(cat stamp 2>/dev/null)\" = \"$stamp\" ] || { cp clock.sh cached.sh; echo $stamp > stamp; }\nsh cached.sh 24 0 2>/dev/null && exit 1\nexit 0\n");
        let edit = |find: &str, replace: &str| Break { rule: "r".into(), file: "clock.sh".into(), find: find.into(), replace: replace.into() };
        let proof = prove(repo.path(), &request(vec![edit("-gt 23", "-gt 99"), edit("%02d:%02d", "%02d:%2dd")]), |_| {}).unwrap();
        assert_eq!(proof.invalid, None);
        assert_eq!((&proof.rules[0].outcome, &proof.rules[1].outcome), (&Outcome::Held, &Outcome::Missed), "nothing tests the minutes here");
    }

    #[test]
    fn a_check_that_is_killed_has_not_answered_and_long_output_is_shown_at_its_end() {
        let repo = repository("grep -q 'gt 23' clock.sh || kill -9 $$\nexit 0\n");
        let proof = prove(repo.path(), &request(breaks()[..1].to_vec()), |_| {}).unwrap();
        assert_eq!(proof.rules[0].outcome, Outcome::NotTried { why: "The check was killed before it had an answer.".into() });

        let repo = repository("i=0; while [ $i -lt 4000 ]; do echo line $i of the log; i=$((i+1)); done; echo the reason; exit 1\n");
        let invalid = prove(repo.path(), &request(breaks()), |_| {}).unwrap().invalid.unwrap();
        assert!(invalid.ends_with("line 3999 of the log\n    the reason") && !invalid.contains("line 1 of"), "{invalid}");
    }

    #[test]
    fn an_interruption_ends_the_check_and_takes_the_copy_away() {
        let repo = repository("sleep 30\n");
        let path = repo.path().to_path_buf();
        let started = std::time::Instant::now();
        let under_way = Arc::new(UnderWay::default());
        let its_own = under_way.clone();
        let running = std::thread::spawn(move || super::prove(&path, &request(breaks()), &its_own, |_| {}));
        while copies(repo.path()) < 2 || started.elapsed() < Duration::from_millis(500) {
            std::thread::sleep(Duration::from_millis(20));
        }
        under_way.clean();
        assert_eq!(copies(repo.path()), 1);
        assert!(running.join().unwrap().is_ok_and(|proof| proof.invalid.is_some()));
        assert!(started.elapsed() < Duration::from_secs(20), "the check did not go on");
        // Nothing is started after it, whatever was still to come.
        let late = super::prove(repo.path(), &request(breaks()), &under_way, |_| {});
        assert!(late.unwrap_err().to_string().contains("Told to end"));
        assert_eq!(copies(repo.path()), 1);
    }

    #[test]
    fn a_check_may_end_what_it_started_itself() {
        // As a test that starts a server does. Blocked signals would let it live.
        let repo = repository("sleep 20 & server=$!; kill $server; wait $server; [ $? -eq 143 ] || exit 1\nsh clock.sh 24 0 2>/dev/null && exit 1\nexit 0\n");
        let _watched = UnderWay::watched();
        let started = std::time::Instant::now();
        assert!(prove(repo.path(), &request(breaks()[..1].to_vec()), |_| {}).unwrap().complete());
        assert!(started.elapsed() < Duration::from_secs(15));
    }

    #[test]
    fn tests_are_known_by_name_and_by_where_they_stand_in_a_rust_file() {
        let edit = |file: &str, find: &str| Break { rule: "r".into(), file: file.into(), find: find.into(), replace: String::new() };
        let source = "fn hour() {}\n#[cfg(test)]\nmod tests { fn holds() {} }\n";
        assert!(breaks_a_test(&edit("src/lib.rs", "holds"), source) && !breaks_a_test(&edit("src/lib.rs", "hour"), source));
        // An external test module at the top, or one that has ended, is not the rest of the file.
        let mixed = "#[cfg(test)]\nmod cases;\nfn hour() {}\n#[cfg(test)]\nmod tests {\n    fn holds() {}\n}\nfn minute() {}\n";
        assert!(!breaks_a_test(&edit("src/lib.rs", "hour"), mixed) && !breaks_a_test(&edit("src/lib.rs", "minute"), mixed));
        assert!(breaks_a_test(&edit("src/lib.rs", "holds"), mixed));
        assert!(breaks_a_test(&edit("App/ClockTests.swift", "x"), "x") && !breaks_a_test(&edit("App/Clock.swift", "x"), "x"));
        assert!(!breaks_a_test(&edit("src/latest.py", "x"), "x"));
    }

    #[test]
    fn only_a_commit_is_proved() {
        let repo = repository(TESTS);
        std::fs::write(repo.path().join("clock.sh"), "exit 0\n").unwrap();
        assert!(prove(repo.path(), &request(breaks()), |_| {}).unwrap_err().to_string().contains("not committed"));
        let empty = tempfile::tempdir().unwrap();
        assert!(prove(empty.path(), &request(breaks()), |_| {}).is_err());
    }

    #[test]
    fn the_command_line_says_what_is_missing() {
        let read = |args: &[&str]| parse(&args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>());
        assert_eq!(
            read(&["--check", "npm test", "--breaks=rules.json", "--setup", "npm ci", "--minutes", "5"]).unwrap(),
            Asked { check: "npm test".into(), setup: Some("npm ci".into()), breaks: "rules.json".into(), minutes: 5 }
        );
        assert_eq!(read(&["--breaks", "r", "--check", "a=b make"]).unwrap().check, "a=b make");
        for (wrong, why) in [
            (&[][..], "--check COMMAND"), (&["--check", "make"], "--breaks FILE"), (&["--check", " ", "--breaks", "r"], "--check COMMAND"), (&["--check"], "needs a value"),
            (&["--check", "a", "--check", "b", "--breaks", "r"], "twice"), (&["--check", "a", "--breaks", "r", "--minutes", "0"], "1 to 60"), (&["--check", "a", "--breaks", "r", "more"], "does not know more"),
        ] {
            assert!(read(wrong).unwrap_err().to_string().contains(why), "{wrong:?}");
        }
    }

    #[test]
    fn a_list_of_rules_is_read_strictly() {
        assert!(read_breaks("[]").is_err());
        assert!(read_breaks("{}").is_err());
        assert!(read_breaks(r#"[{"rule": "r", "file": "f", "find": "a"}]"#).is_err());
        assert!(read_breaks(r#"[{"rule": "r", "file": "f", "find": "a", "replace": "b", "caught": true}]"#).is_err(), "nobody says beforehand how it goes");
        let one = r#"{"rule": "r", "file": "f", "find": "a", "replace": "b"}"#;
        assert!(read_breaks(&format!("[{}]", vec![one; MAX_BREAKS + 1].join(","))).is_err());
    }
}
