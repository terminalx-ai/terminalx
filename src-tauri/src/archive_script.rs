//! Local archive hooks. The script comes from `configuration::archive_script`: the
//! Scripts page's saved value, or a repository file once it is trusted.
//! A failed run grants a short-lived, single-use receipt, bound to its checkout
//! and script. A force-delete flag is never consent to skip a failed hook.
use std::{collections::{HashMap, HashSet}, path::{Path, PathBuf}, sync::{Arc, Mutex, OnceLock, Weak}, time::{Duration, Instant}};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use crate::{pty::{PaneSpec, PtyExit, Terminals}, sink::EventSink, store::{configuration, index::SessionEntry}};

pub const FAILURE_PREFIX: &str = "ARCHIVE_SCRIPT_FAILED:";
// A bulk run can contain many long timeouts. Consent remains usable
// when that run finally presents all failures together.
const RECEIPT_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone, Copy)]
pub struct Runner<'a> {
    pub terminals: &'a Arc<Terminals>,
    pub sink: &'a Arc<dyn EventSink>,
    pub unattended: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub token: String,
    pub pane: String,
    pub code: Option<i32>,
    pub timed_out: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log: Option<String>,
    #[serde(default)]
    pub sessions_stopped: bool,
    /// The script's last line of output, for the failure dialog's detail line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The timeout the run had; absent from failures recorded before it was configurable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_minutes: Option<u64>,
}

impl Failure {
    pub fn message(&self) -> String {
        let minutes = self.timeout_minutes.unwrap_or(configuration::DEFAULT_ARCHIVE_TIMEOUT_MINUTES);
        format!("Archive script failed (exit {}). Remove anyway?{}", self.code.map_or("unknown".into(), |code| code.to_string()),
            if self.timed_out { format!(" The script timed out after {minutes} minute{}.", if minutes == 1 { "" } else { "s" }) } else { String::new() })
            + if self.sessions_stopped { " Its sessions are stopped." } else { "" }
    }
    pub fn from_error(error: &str) -> Option<Self> {
        serde_json::from_str(error.strip_prefix(FAILURE_PREFIX)?).ok()
    }
}

struct Receipt { path: PathBuf, project: PathBuf, identity: String, script: String, pane: String, terminals: Weak<Terminals>, at: Instant }
fn receipts() -> &'static Mutex<HashMap<String, Receipt>> {
    static RECEIPTS: OnceLock<Mutex<HashMap<String, Receipt>>> = OnceLock::new();
    RECEIPTS.get_or_init(Default::default)
}

fn reap_receipts(now: Instant) {
    receipts().lock().unwrap().retain(|_, receipt| {
        if now.saturating_duration_since(receipt.at) < RECEIPT_LIFETIME { return true }
        if let Some(terminals) = receipt.terminals.upgrade() { terminals.kill(&receipt.pane); }
        false
    });
}
fn remember(runner: Runner<'_>, project: PathBuf, path: PathBuf, identity: String, script: String, failure: &Failure) {
    static REAPER: OnceLock<()> = OnceLock::new();
    REAPER.get_or_init(|| { std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(60));
        reap_receipts(Instant::now());
    }); });
    let mut receipts = receipts().lock().unwrap();
    // Repeated manual attempts keep one log per checkout, not one per click.
    receipts.retain(|_, receipt| {
        if receipt.path != path { return true }
        if let Some(terminals) = receipt.terminals.upgrade() { terminals.kill(&receipt.pane); }
        false
    });
    receipts.insert(failure.token.clone(), Receipt { project, path, identity, script, pane: failure.pane.clone(), terminals: Arc::downgrade(runner.terminals), at: Instant::now() });
}

/// A persisted automatic attempt is specific to this checkout, head and script.
pub(crate) fn fingerprint(path: &Path, script: &str) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for field in [checkout_identity(path)?, crate::git::head_commit(path).context("The workspace has no HEAD")?, script.to_string()] {
        hash.update((field.len() as u64).to_le_bytes());
        hash.update(field.as_bytes());
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn canonical(path: &Path) -> PathBuf { crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf()) }
fn checkout_identity(path: &Path) -> Result<String> {
    let metadata = std::fs::metadata(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!("{}:{}", metadata.dev(), metadata.ino()))
    }
    #[cfg(not(unix))]
    Ok(format!("{:?}", metadata.created()?))
}

fn removing() -> &'static Mutex<HashSet<PathBuf>> {
    static REMOVING: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    REMOVING.get_or_init(Default::default)
}
pub struct RemovalLease(PathBuf);
impl RemovalLease {
    pub fn acquire(path: &Path) -> Result<Self> {
        let path = canonical(path);
        anyhow::ensure!(removing().lock().unwrap().insert(path.clone()), "This workspace is already being removed.");
        Ok(Self(path))
    }
}
impl Drop for RemovalLease {
    fn drop(&mut self) { removing().lock().unwrap().remove(&self.0); }
}

const RUNNER_REQUIRED: &str = "This repository has an archive script. Open the workspace dialog on the host that owns this worktree to remove it and run the script.";

/// Check before stopping sessions when the caller cannot run archive scripts.
pub(crate) fn require_no_script(project: &Path) -> Result<()> {
    anyhow::ensure!(configuration::archive_script(project)?.script.trim().is_empty(), RUNNER_REQUIRED);
    Ok(())
}

/// Called inside the removal fence, before the final Git/session checks.
pub fn before_removal(project: &Path, path: &Path, sessions: &[SessionEntry], confirmed: Option<&str>, retry: Option<&str>, runner: Option<Runner<'_>>, started: &dyn Fn()) -> Result<bool> {
    anyhow::ensure!(confirmed.is_none() || retry.is_none(), "Choose either retrying the archive script or removing anyway.");
    let archive = configuration::archive_script(project)?;
    let script = archive.script;
    // Where nobody has started the setup of another repository's code, there is
    // nothing to undo, and the script would run that code.
    let waits = path.exists() && (sessions.iter().any(crate::outside_code::held) || crate::git::setup_waits(path));
    if waits && !script.trim().is_empty() { log::info!("The archive script of a workspace whose setup never ran was left out."); }
    if script.trim().is_empty() || !path.exists() || waits {
        // A cleared hook no longer needs consent. Release its matching old log
        // immediately rather than retaining it until expiry.
        if let Some(token) = confirmed.or(retry) {
            let project = canonical(project);
            let path = canonical(path);
            let receipt = {
                let mut pending = receipts().lock().unwrap();
                if pending.get(token).is_some_and(|receipt| receipt.project == project && receipt.path == path) {
                    pending.remove(token)
                } else { None }
            };
            if let Some(receipt) = receipt {
                if let Some(terminals) = receipt.terminals.upgrade() { terminals.kill(&receipt.pane); }
            }
        }
        return Ok(false)
    }
    // Never run commands in an arbitrary path supplied to a forced removal.
    let project = canonical(project);
    let path = canonical(path);
    let identity = checkout_identity(&path)?;
    anyhow::ensure!(crate::workspaces::is_removable_worktree(&project, &path)?, "Not a removable worktree of this repository.");
    if let Some(token) = confirmed.or(retry) {
        let receipt = receipts().lock().unwrap().remove(token);
        if let Some(receipt) = &receipt {
            if let Some(terminals) = receipt.terminals.upgrade() { terminals.kill(&receipt.pane); }
        }
        anyhow::ensure!(receipt.is_some_and(|receipt| receipt.path == path && receipt.project == project && receipt.script == script && receipt.identity == identity && receipt.at.elapsed() < RECEIPT_LIFETIME),
            "The archive failure confirmation expired or the script changed. Run removal again.");
        if confirmed.is_some() { return Ok(true) }
    }
    let runner = runner.context(RUNNER_REQUIRED)?;
    if runner.unattended {
        anyhow::ensure!(crate::merged_cleanup::archive_attempt_matches(&project, &path, &script)?, "The workspace or script changed before its automatic archive run. Nothing was run.");
    }
    // A recorded unattended failure is shown for explicit consent, even after
    // a runtime restart. It never reruns merely because a dialog was opened.
    if !runner.unattended && retry.is_none() {
        if let Some(mut failure) = crate::merged_cleanup::recorded_archive_failure(&project, &path, &script)? {
            failure.token = uuid::Uuid::new_v4().to_string();
            failure.sessions_stopped |= !sessions.is_empty();
            remember(runner, project, path, identity, script, &failure);
            bail!("{FAILURE_PREFIX}{}", serde_json::to_string(&failure)?);
        }
    }
    let session = sessions.iter().find(|session| canonical(Path::new(&session.cwd)) == path);
    let env = environment(&project, &path, session);
    let failure = run(runner, &path, &script, &env, archive.timeout, started)?;
    if let Some(mut failure) = failure {
        failure.sessions_stopped = !sessions.is_empty();
        if !runner.unattended { remember(runner, project, path, identity, script, &failure); }
        bail!("{FAILURE_PREFIX}{}", serde_json::to_string(&failure)?);
    }
    Ok(true)
}

pub(crate) fn environment(project: &Path, path: &Path, session: Option<&SessionEntry>) -> Vec<(String, String)> {
    // The PTY applies Settings user/repository variables over the runtime
    // environment, then the login-shell PATH and these lifecycle variables.
    // Provider credentials and per-agent hook tokens belong only to the agent.
    let mut env = vec![
        ("TERMINALX_WORKSPACE_PATH".into(), path.to_string_lossy().into_owned()),
        ("TERMINALX_REPO_ROOT".into(), project.to_string_lossy().into_owned()),
        ("TERMINALX_BRANCH".into(), crate::git::current_branch(path).unwrap_or_default()),
    ];
    if let Some(session) = session { env.push(("TERMINALX_SESSION_ID".into(), session.id.clone())); }
    env
}

/// Shared lifecycle-script execution. The private file stays alive until the
/// process group has stopped; script text is never an argument to a login shell.
pub(crate) struct ScriptRun<'a> {
    privacy: crate::data_privacy::Ticket,
    _privacy_lease: crate::data_privacy::RemoteWrite,
    runner: Runner<'a>,
    id: String,
    _file: tempfile::NamedTempFile,
    listener: crate::sink::ListenerId,
    exits: std::sync::mpsc::Receiver<Option<i32>>,
}

pub(crate) struct ScriptResult {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub stopped: bool,
    pub log: String,
}

pub(crate) fn output_tail(terminals: &Terminals, id: &str) -> String {
    let bytes = terminals.read_output(id).unwrap_or_default();
    let tail = bytes.len().saturating_sub(32 * 1024);
    String::from_utf8_lossy(&bytes[tail..]).into_owned()
}

impl<'a> ScriptRun<'a> {
    /// Keep the caller's launch/admission lock only around this step, never
    /// around `wait`: agents must be able to start while setup is running.
    pub(crate) fn spawn(runner: Runner<'a>, id: &str, path: &Path, script: &str, env: &[(String, String)], started: &dyn Fn()) -> Result<Self> {
        let privacy = crate::github_process::ticket();
        let privacy_lease = privacy.enter()?;
        let mut file = tempfile::Builder::new().prefix("terminalx-script-").suffix(".sh").tempfile()?;
        use std::io::Write;
        file.write_all(script.as_bytes())?;
        file.flush()?;
        let (send, exits) = std::sync::mpsc::channel();
        let watched = id.to_string();
        let listener = runner.sink.listen("pty_exit", Box::new(move |raw| {
            if let Ok(exit) = serde_json::from_str::<PtyExit>(raw) {
                if exit.id == watched { let _ = send.send(exit.code); }
            }
        }));
        #[cfg(unix)]
        let sh = std::path::PathBuf::from("/bin/sh");
        #[cfg(windows)]
        let sh = crate::binpath::posix_sh().ok_or_else(|| anyhow::anyhow!(crate::binpath::POSIX_SH_MISSING))?;
        let run = Self { privacy, _privacy_lease: privacy_lease, runner, id: id.into(), _file: file, listener, exits };
        runner.terminals.spawn_program(runner.sink.clone(), id,
            PaneSpec { cwd: &path.to_string_lossy(), cols: 100, rows: 24, command: None, env },
            sh.as_os_str(), &[run._file.path().as_os_str()], started)?;
        Ok(run)
    }

    pub(crate) fn wait(self, timeout: Duration, cancelled: &std::sync::atomic::AtomicBool) -> Result<ScriptResult> {
        use std::sync::{atomic::Ordering, mpsc::RecvTimeoutError};
        let deadline = Instant::now() + timeout;
        let (code, timed_out, stopped) = loop {
            if !self.privacy.valid() || cancelled.load(Ordering::Acquire) { break (Some(130), false, true) }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() { break (Some(124), true, false) }
            match self.exits.recv_timeout(left.min(Duration::from_millis(100))) {
                Ok(code) => break (code, false, false),
                Err(RecvTimeoutError::Timeout) => {},
                Err(RecvTimeoutError::Disconnected) => break (None, false, false),
            }
        };
        // Successful scripts can leave descendants too. Preserve the bounded
        // PTY output while stopping the entire owned process group.
        anyhow::ensure!(self.runner.terminals.stop_keep_output(&self.id, Duration::from_secs(5)),
            "The script's processes could not be stopped.");
        Ok(ScriptResult { code, timed_out, stopped, log: output_tail(self.runner.terminals, &self.id) })
    }
}

impl Drop for ScriptRun<'_> {
    fn drop(&mut self) {
        self.runner.sink.unlisten(self.listener);
        // Includes spawn/wait errors and early returns; the file is removed
        // only after the last attempt to stop the process that reads it.
        self.runner.terminals.stop_keep_output(&self.id, Duration::from_secs(5));
    }
}

fn run(runner: Runner<'_>, path: &Path, script: &str, env: &[(String, String)], timeout: Duration, started: &dyn Fn()) -> Result<Option<Failure>> {
    let id = format!("archive:{}", uuid::Uuid::new_v4());
    struct PaneCleanup<'a> { terminals: &'a Terminals, id: &'a str, keep: bool }
    impl Drop for PaneCleanup<'_> { fn drop(&mut self) { if !self.keep { self.terminals.kill(self.id); } } }
    let mut pane = PaneCleanup { terminals: runner.terminals, id: &id, keep: false };
    let run = ScriptRun::spawn(runner, &id, path, script, env, started)?;
    if !runner.unattended { runner.sink.emit("archive_script_started", &serde_json::json!({"path": path, "pane": id})); }
    let result = run.wait(timeout, &std::sync::atomic::AtomicBool::new(false))?;
    if result.code == Some(0) { return Ok(None) }
    pane.keep = !runner.unattended;
    let detail = last_line(&result.log);
    Ok(Some(Failure { token: uuid::Uuid::new_v4().to_string(), pane: id.clone(), code: result.code, timed_out: result.timed_out,
        log: runner.unattended.then_some(result.log), sessions_stopped: false, detail, timeout_minutes: Some(timeout.as_secs().div_ceil(60)) }))
}

/// The last line a person would read in the terminal: escape sequences and
/// control characters removed, at most 200 characters.
pub(crate) fn last_line(log: &str) -> Option<String> {
    let mut plain = String::with_capacity(log.len());
    let mut chars = log.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.next() {
                // CSI ends at its final byte; OSC at BEL or ESC \.
                Some('[') => { for c in chars.by_ref() { if ('@'..='~').contains(&c) { break } } }
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' { break }
                        if c == '\u{1b}' { chars.next(); break }
                    }
                }
                _ => {}
            }
        } else if c == '\n' || c == '\r' { plain.push('\n'); }
        else if !c.is_control() || c == '\t' { plain.push(c); }
    }
    let line = plain.lines().map(str::trim).rfind(|line| !line.is_empty())?;
    Some(if line.chars().count() > 200 { format!("{}…", line.chars().take(199).collect::<String>()) } else { line.to_string() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> (Arc<Terminals>, Arc<dyn EventSink>) {
        (Arc::new(Terminals::new()), Arc::new(crate::sink::BroadcastSink::new(64)))
    }

    #[test]
    fn preserves_exit_codes_working_directory_environment_and_terminal_log() {
        let dir = tempfile::tempdir().unwrap();
        let path = canonical(dir.path());
        let (terminals, sink) = runtime();
        let runner = Runner { terminals: &terminals, sink: &sink, unattended: false };
        let env = vec![("PRO149_VALUE".into(), "spaces ' and $literal".into())];
        let failure = run(runner, &path, "printf '%s\\n' \"$(pwd -W 2>/dev/null || printf %s \"$PWD\")\" \"$PRO149_VALUE\"; exit 17", &env, Duration::from_secs(10), &|| {}).unwrap().unwrap();
        assert_eq!(failure.code, Some(17));
        assert!(!failure.timed_out);
        assert_eq!(failure.detail.as_deref(), Some("spaces ' and $literal"));
        assert_eq!(failure.timeout_minutes, Some(1));
        assert_eq!(failure.message(), "Archive script failed (exit 17). Remove anyway?");
        let output = String::from_utf8_lossy(&terminals.read_output(&failure.pane).unwrap()).into_owned();
        // Git for Windows' `pwd -W` prints the Windows path with forward slashes.
        let shown = if cfg!(windows) { path.to_string_lossy().replace('\\', "/") } else { path.to_string_lossy().into_owned() };
        assert!(output.contains(&shown), "{output}");
        assert!(output.contains("spaces ' and $literal"), "{output}");
        assert!(run(runner, &path, "exit 0", &[], Duration::from_secs(10), &|| {}).unwrap().is_none());
        terminals.kill_all();
    }

    #[test]
    fn scripts_use_a_file_with_literal_multiline_and_backslash_content() {
        let dir = tempfile::tempdir().unwrap();
        let (terminals, sink) = runtime();
        let runner = Runner { terminals: &terminals, sink: &sink, unattended: false };
        // Larger than Linux's per-argument limit: it must never enter argv.
        let script = format!("# {}\nprintf '%s\\n' 'a\\b'\nprintf '%s\\n' \"it's literal\"\nexit 7", "x".repeat(200_000));
        let failure = run(runner, dir.path(), &script, &[], Duration::from_secs(10), &|| {}).unwrap().unwrap();
        let log = output_tail(&terminals, &failure.pane);
        assert_eq!(failure.code, Some(7));
        assert!(log.contains("a\\b"), "{log}");
        assert!(log.contains("it's literal"), "{log}");
        terminals.kill_all();
    }

    #[test]
    fn timeout_stops_the_process_group_and_keeps_the_log() {
        for unattended in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let (terminals, sink) = runtime();
            let start = Instant::now();
            let failed = run(Runner { terminals: &terminals, sink: &sink, unattended }, dir.path(), "echo before-timeout; sleep 60 & wait", &[], Duration::from_secs(2), &|| {}).unwrap().unwrap();
            assert_eq!(failed.code, Some(124));
            assert!(failed.timed_out);
            assert_eq!(failed.detail.as_deref(), Some("before-timeout"));
            assert_eq!(failed.message(), "Archive script failed (exit 124). Remove anyway? The script timed out after 1 minute.");
            assert!(start.elapsed() < Duration::from_secs(12));
            if unattended {
                assert!(terminals.panes().is_empty());
                assert!(failed.log.unwrap().contains("before-timeout"));
            } else {
                assert!(terminals.stop_keep_output(&failed.pane, Duration::from_secs(1)));
                assert!(String::from_utf8_lossy(&terminals.read_output(&failed.pane).unwrap()).contains("before-timeout"));
            }
            terminals.kill_all();
        }
    }

    #[test]
    fn expired_manual_receipts_close_the_terminal_without_another_hook() {
        let dir = tempfile::tempdir().unwrap();
        let (terminals, sink) = runtime();
        let runner = Runner { terminals: &terminals, sink: &sink, unattended: false };
        let failure = run(runner, dir.path(), "exit 4", &[], Duration::from_secs(10), &|| {}).unwrap().unwrap();
        remember(runner, dir.path().into(), dir.path().into(), "identity".into(), "exit 4".into(), &failure);
        assert_eq!(terminals.panes().len(), 1);
        receipts().lock().unwrap().get_mut(&failure.token).unwrap().at = Instant::now() - RECEIPT_LIFETIME - Duration::from_secs(1);
        reap_receipts(Instant::now());
        assert!(terminals.panes().is_empty());
        assert!(!receipts().lock().unwrap().contains_key(&failure.token));
    }

    #[test]
    fn the_detail_line_is_the_last_readable_line() {
        assert_eq!(last_line("one\r\n\u{1b}[31mno such project\u{1b}[0m\r\n\r\n").as_deref(), Some("no such project"));
        assert_eq!(last_line("\u{1b}]0;title\u{7}done\u{8}"), Some("done".into()));
        assert_eq!(last_line(" \n\t\n"), None);
        assert_eq!(last_line(&"x".repeat(500)).unwrap().chars().count(), 200);
        let recorded = Failure { token: "t".into(), pane: "p".into(), code: Some(1), timed_out: true, log: None, sessions_stopped: true, detail: None, timeout_minutes: None };
        assert_eq!(recorded.message(), "Archive script failed (exit 1). Remove anyway? The script timed out after 5 minutes. Its sessions are stopped.");
        let older: Failure = serde_json::from_str(r#"{"token":"t","pane":"p","code":null,"timedOut":false}"#).unwrap();
        assert_eq!((older.detail, older.timeout_minutes), (None, None));
    }

    #[test]
    fn a_workspace_has_only_one_removal_at_a_time() {
        let dir = tempfile::tempdir().unwrap();
        let lease = RemovalLease::acquire(dir.path()).unwrap();
        assert!(RemovalLease::acquire(dir.path()).is_err());
        drop(lease);
        assert!(RemovalLease::acquire(dir.path()).is_ok());
    }

    #[test]
    fn before_removal_accepts_registered_worktree_and_refuses_main_forged_or_unregistered_paths() {
        use std::process::{Command, Stdio};

        fn git_quiet(cwd: &Path, args: &[&str]) {
            let status = Command::new("git")
                .args(args)
                .current_dir(cwd)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("spawn git");
            assert!(status.success(), "git {args:?}");
        }

        let _home = crate::store::temp_home();
        let tmp = tempfile::tempdir().unwrap();
        let root = canonical(tmp.path());

        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_quiet(&repo, &["init", "-q", "-b", "main"]);
        git_quiet(&repo, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"]);

        let wt = root.join("wt-valid");
        git_quiet(&repo, &["worktree", "add", "-q", "--no-checkout", "-b", "valid", wt.to_str().unwrap()]);

        let detached = root.join("wt-detached");
        git_quiet(&repo, &["worktree", "add", "-q", "--no-checkout", "--detach", detached.to_str().unwrap()]);

        let forged = root.join("forged");
        std::fs::create_dir_all(&forged).unwrap();
        std::fs::write(forged.join(".git"), std::fs::read_to_string(wt.join(".git")).unwrap()).unwrap();

        let mv_orig = root.join("wt-mv-orig");
        let mv_dest = root.join("wt-mv-dest");
        git_quiet(&repo, &["worktree", "add", "-q", "--no-checkout", "-b", "mv", mv_orig.to_str().unwrap()]);
        std::fs::rename(&mv_orig, &mv_dest).unwrap();

        let project = crate::store::projects::add(&repo.to_string_lossy()).unwrap();
        crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
            scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: "exit 0".into(), archive_timeout_minutes: None }),
            ..Default::default()
        }).unwrap();

        let (terminals, sink) = runtime();
        let runner = Some(Runner { terminals: &terminals, sink: &sink, unattended: false });

        for refused in [&repo, &forged, &mv_dest] {
            let err = format!("{:#}", before_removal(&repo, refused, &[], None, None, runner, &|| {}).unwrap_err());
            assert!(err.contains("Not a removable worktree"), "expected refusal for {}, got: {err}", refused.display());
        }

        // Registered worktrees (normal and detached) pass verification and execute the hook.
        assert!(before_removal(&repo, &wt, &[], None, None, runner, &|| {}).unwrap());
        assert!(before_removal(&repo, &detached, &[], None, None, runner, &|| {}).unwrap());
        terminals.kill_all();
    }
}
