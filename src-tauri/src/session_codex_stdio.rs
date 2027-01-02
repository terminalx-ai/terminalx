//! Default-off experimental owner. One runtime gate orders protocol dispatch,
//! final writes, indexed thread identity and the existing compaction event log.
//! No PTY tail, second subscription, automatic reconnect, or prompt replay: a
//! tab whose connection ended resumes its thread only for the next explicit send.
use super::*;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use crate::harness::codex::owned_transport::{Observation, TurnOutcome};
use crate::harness::codex::stdio::{Action as StdioAction, Outbound, Stdio};
use crate::harness::host::TerminalReceipt;
use crate::store::index::AgentTransport;

pub(super) struct Delivery {
    line: Outbound,
    sender: Option<Authority>,
    privacy: Option<crate::data_privacy::Ticket>,
    collaboration: Option<CollaborationPermit>,
}

/// A partial frame has already retired its exact child. The queue worker
/// must not apply its generic tab failure handler to a successor connection.
#[derive(Debug)]
struct PartialFrameRetired;
impl std::fmt::Display for PartialFrameRetired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("partial Codex frame retired; input will not be replayed") }
}
impl std::error::Error for PartialFrameRetired {}

/// A command or continuation refused because Codex is still on a turn.
/// Ordinary follow-ups are queued instead (#866). The request is refused, not the turn: nothing is published
/// and the tab goes on as it was. The sender keeps its message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Busy;

impl std::fmt::Display for Busy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Codex is still working on this turn, so this message was not sent. Send it when the turn ends, or interrupt the turn first.")
    }
}

impl std::error::Error for Busy {}

/// A slash command native Codex has no request for (#1498): only `/compact`
/// maps to one. Refused as [`Busy`] is: nothing is published, the tab is not
/// failed, and the composer keeps the text and says why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsupportedCommand(pub String);

impl std::fmt::Display for UnsupportedCommand {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.0.as_str() {
            "/clear" | "/new" => write!(f, "Native Codex can't clear its conversation, so {} was not sent. Open a new Codex tab to start fresh.", self.0),
            command => write!(f, "Native Codex can't run {command}, so it was not sent. Only /compact works in native Codex."),
        }
    }
}

impl std::error::Error for UnsupportedCommand {}

/// The connection is over and its Codex is being ended: the next message
/// starts another. Nothing new failed, so no second warning is raised.
#[derive(Debug)]
pub(super) struct Ended;

impl std::fmt::Display for Ended {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Codex's connection ended and is being cleared away. Send this again in a moment.")
    }
}
impl std::error::Error for Ended {}

/// Refuse only the extra request; accepted queue entries and the turn survive.
#[derive(Debug)]
pub(super) struct QueueFull;

impl std::fmt::Display for QueueFull {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Codex's follow-up queue is full. Wait for a message to be delivered before sending again.")
    }
}
impl std::error::Error for QueueFull {}

/// Follow-ups use the shared visible queue. Their message sequence is the
/// queue id, and their writer authority survives until actual delivery.
#[derive(Default)]
pub(super) struct Followups {
    pub(super) authorities: HashMap<u64, Authority>,
    active: Option<(u64, bool)>, // message sequence, acknowledged by Codex
    last_assistant_text: Option<String>,
}

struct CodexTurnCompletion {
    session: String,
    tab: String,
    status: TurnStatus,
    final_text: Option<String>,
    detail: Option<String>,
    auth_failed: bool,
    generation: u64,
}

/// The tab whose Codex goes on in thread `id`, saved when it was not known yet. A thread it had already is only read:
/// on a full disk a chat that is saved must be able to start its agent.
fn tab_of_thread(session: &str, tab: &str, id: &str) -> Result<TabEntry> {
    let same = |tab: &TabEntry| -> Result<()> {
        anyhow::ensure!(selected(tab) && tab.provider_session_id.as_ref().is_none_or(|known| known == id), "Codex thread identity changed");
        Ok(())
    };
    let known = index::get(session)?.tab(tab).context("tab not found")?.clone();
    same(&known)?;
    if known.provider_session_id.is_some() { return Ok(known); }
    index::update_tab(session, tab, |tab| {
        same(tab)?;
        tab.provider_session_id = Some(id.to_owned());
        Ok(tab.clone())
    })
}

pub(super) fn selected(tab: &TabEntry) -> bool {
    tab.transport == AgentTransport::ExperimentalCodexStdio
}

/// The words a shell would make of `text`, for arguments `cloud_config` and
/// `cloud_grants` quote for a terminal launch: split on unquoted whitespace,
/// `'…'` taken literally, `"…"` with `\` escaping `"`, `\`, `$` and a
/// backquote, and `\` escaping any one character outside quotes.
pub(crate) fn shell_words(text: &str) -> Vec<String> {
    let (mut words, mut word, mut started) = (Vec::new(), String::new(), false);
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' => { started = true; word.extend(chars.by_ref().take_while(|&c| c != '\'')); }
            '"' => {
                started = true;
                while let Some(c) = chars.next() {
                    match c {
                        '"' => break,
                        '\\' => match chars.next() {
                            Some(next @ ('"' | '\\' | '$' | '`')) => word.push(next),
                            Some(next) => { word.push('\\'); word.push(next); }
                            None => word.push('\\'),
                        },
                        c => word.push(c),
                    }
                }
            }
            '\\' => { started = true; if let Some(next) = chars.next() { word.push(next); } }
            c if c.is_whitespace() => if started || !word.is_empty() { words.push(std::mem::take(&mut word)); started = false; },
            c => { started = true; word.push(c); }
        }
    }
    if started || !word.is_empty() { words.push(word); }
    words
}

/// What a native launch takes from a cloud workspace, as a terminal launch
/// does (`start_cli`): the creator's route, the workspace's configuration and
/// the Local VM's driver as `-c` overrides ahead of the subcommand; the
/// configured variables, then the grant's, so a credential always wins; and
/// the names the grant clears. Empty outside a workspace.
struct NativeLaunch {
    args: Vec<String>,
    env: Vec<(String, String)>,
    unset: Vec<String>,
    /// The model a route names, which the tab then runs on.
    model: Option<String>,
    /// What keeps the route from working, for the tab.
    notice: Option<String>,
}

/// The workspace's grant snapshot and configuration for a launch under `key`.
fn cloud_launch(key: &str, cwd: &str, choice: crate::agent_keys::Choice<'_>) -> Result<(crate::cloud_grants::LaunchGrant, crate::cloud_config::LaunchConfig)> {
    #[cfg(test)]
    if let Some(stand_in) = tests::cloud_stand_in() { return Ok(stand_in); }
    // On a Mac, the API key saved for Codex in Settings, if it uses one
    // (PRO-306), or the agent account the tab runs on (#980).
    Ok((crate::agent_keys::launch_grant_on("codex", Path::new(cwd), choice)?, crate::cloud_config::launch_config("codex", key)))
}

/// `computer` is the Local VM's arguments; `note` what else the agent is
/// told, here a sparse checkout's folders, joined with the workspace's prompts
/// into the one `developer_instructions` Codex keeps.
fn native_launch(grant: &crate::cloud_grants::LaunchGrant, config: &crate::cloud_config::LaunchConfig, computer: &crate::container_vm::VmLaunch, note: Option<&str>) -> NativeLaunch {
    let route = grant.route.as_ref();
    let mut args = route.map(|route| shell_words(&route.codex_args)).unwrap_or_default();
    args.extend(shell_words(&config.args));
    args.extend(shell_words(&computer.args));
    args.extend(crate::cloud_config::prompt_argv("codex", &[config.prompt.as_deref(), computer.note, note]));
    args.extend(["app-server".into(), "--listen".into(), "stdio://".into()]);
    let mut env = config.env.clone();
    let mut unset = Vec::new();
    for (name, value) in &grant.env {
        match value {
            Some(value) => {
                unset.retain(|u| u != name);
                env.retain(|(k, _)| k != name);
                env.push((name.clone(), value.clone()));
            }
            None => {
                env.retain(|(k, _)| k != name);
                if !unset.iter().any(|u| u == name) {
                    unset.push(name.clone());
                }
            }
        }
    }
    NativeLaunch { args, env, unset, model: route.and_then(|route| route.model.clone()), notice: route.and_then(|route| route.notice.clone()) }
}

/// Point `env`'s `CODEX_HOME` at the native home of the added Codex account
/// `grant` runs on (#980), in place of the terminal home the grant names. This
/// Mac's login, a saved key and a cloud workspace name no account home, and
/// `env` is left as it is.
fn native_account_home(env: &mut Vec<(String, String)>, grant: &crate::cloud_grants::LaunchGrant, cwd: &str) -> Result<()> {
    let names_home = grant.env.iter().any(|(name, value)| name == "CODEX_HOME" && value.is_some());
    let Some(id) = grant.account.as_deref().filter(|_| names_home && grant.codex_auth.is_none()) else { return Ok(()) };
    let home = codex::home::prepare_native_account(cwd, &crate::store::root()?, id).context("prepare the account's native Codex home")?;
    env.retain(|(key, _)| key != "CODEX_HOME");
    env.push(("CODEX_HOME".into(), home.to_string_lossy().into_owned()));
    Ok(())
}

/// Bring native thread `thread` into the home `env` runs Codex in (its
/// `CODEX_HOME`, else the reader's own), from This Mac's native home or the
/// native homes of added accounts, whose `sessions` are one (#980).
fn bring_native_thread(env: &[(String, String)], thread: &str) -> Result<()> {
    let target = env.iter().rev().find(|(key, _)| key == "CODEX_HOME").map(|(_, home)| PathBuf::from(home)).or_else(codex::home::user_root);
    let Some(target) = target else { return Ok(()) };
    let homes: Vec<PathBuf> = [codex::home::user_root(), codex::home::native_root_if_made()].into_iter().flatten().collect();
    codex::home::bring_rollout(&target, &homes, thread)
        .context("Codex's saved conversation could not be brought to this account. No prompt was sent.")?;
    Ok(())
}

/// Whether native Codex runs in a cloud workspace's home of its own: where
/// `cloud_grants` gives Codex launches the workspace's credential.
pub(super) fn in_workspace() -> bool {
    #[cfg(test)]
    if tests::cloud_stand_in().is_some() { return true; }
    crate::cloud_grants::installed().is_some()
}

/// What `codex --version` says, cached per `(binary_path, mtime, len, in_workspace)`
/// so both `codex_serves()` and `prepare_codex_stdio()` reuse the same probe
/// without re-spawning `codex --version` on every launch, while binary upgrades
/// invalidate the entry automatically.
///
/// Codex makes `$CODEX_HOME/tmp/arg0-*` at every start, this one too, so in a
/// cloud workspace it runs in the native home the tab will use and the VM
/// user's own `~/.codex` is left as it was (#705).
///
/// Only an answer is kept, so a Codex that was too slow is asked again. The
/// question ends early once `cancel` is set. With no `patience`, only what is
/// known already.
fn codex_version(program: &Path, patience: Option<Duration>, cancel: &AtomicBool) -> std::result::Result<String, NoVersion> {
    use std::collections::HashMap;
    use std::sync::LazyLock;
    use std::time::SystemTime;

    type CacheKey = (PathBuf, bool);
    type CacheVal = (Option<SystemTime>, u64, String);
    static VERSION_CACHE: LazyLock<Mutex<HashMap<CacheKey, CacheVal>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    let workspace = in_workspace();
    let stamp = std::fs::metadata(program)
        .ok()
        .map(|meta| (meta.modified().ok(), meta.len()));
    let key = (program.to_path_buf(), workspace);
    if let Some((mtime, len)) = stamp {
        let cache = VERSION_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached_mtime, cached_len, version)) = cache.get(&key) {
            if *cached_mtime == mtime && *cached_len == len {
                return Ok(version.clone());
            }
        }
    }

    let patience = patience.ok_or(NoVersion::Silent)?;
    let mut probe = crate::binpath::command_for(program);
    probe.arg("--version").env("PATH", crate::binpath::login_path());
    if workspace { probe.env("CODEX_HOME", codex::home::native_root().map_err(|_| NoVersion::Refused)?); }
    let answer = crate::git::output_within_until(probe, patience, cancel);
    SILENT.note(program, matches!(answer, Err(crate::git::RunError::TimedOut)));
    let version = answer.map_err(|error| match error {
        crate::git::RunError::TimedOut => NoVersion::Silent,
        _ => NoVersion::Refused,
    })?;
    if let Some((mtime, len)) = stamp {
        let mut cache = VERSION_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 32 {
            cache.clear();
        }
        cache.insert(key, (mtime, len, version.clone()));
    }
    Ok(version)
}

/// Why Codex told no version.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NoVersion {
    /// It did not answer in time. Says nothing about whether it can serve: a
    /// busy computer, or the system's check of a program just updated.
    Silent,
    /// It could not be run, or ended with an error.
    Refused,
}

/// Who left its version unsaid when it was asked ahead ([`SessionManager::admit`]).
static SILENT: codex::Silent = codex::Silent::new();

/// How long Codex has for its version while a message or start waits for the
/// engine to be chosen.
const CHOOSING: Duration = Duration::from_secs(5);
/// How long a message waits for the end of a Codex that has exited, before
/// what keeps it open is ended.
const ENDED_WITHIN: Duration = Duration::from_secs(2);
/// The same once every other tab waits too.
const ENDED_UNDER_ADMISSION: Duration = Duration::from_millis(100);
/// How long it has when it is started, on a thread that holds nothing up.
const STARTING: Duration = Duration::from_secs(20);

fn patience(limit: Duration) -> Duration {
    #[cfg(test)]
    if let Some(limit) = tests::patience(limit) { return limit; }
    limit
}

/// Whether the installed Codex can serve the app-server connection, or `None`
/// when it did not say in time.
/// Reuses `codex_version`'s `(path, mtime, len, workspace)` cache. Asked again
/// `ahead` of admission, and under it only what was not asked a moment ago.
fn codex_serves(ahead: bool) -> Option<bool> {
    let Some(program) = crate::binpath::resolve("codex") else { return Some(false) };
    let patience = (ahead || !SILENT.lately(&program)).then(|| patience(CHOOSING));
    match codex_version(&program, patience, &AtomicBool::new(false)) {
        Ok(version) => Some(codex::stdio::supported(&version)),
        Err(NoVersion::Refused) => Some(false),
        Err(NoVersion::Silent) => None,
    }
}

/// Codex was never started for a prompt, so nothing of it can have arrived.
#[derive(Debug)]
struct NotStarted(String);

impl std::fmt::Display for NotStarted {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(&self.0) }
}

impl std::error::Error for NotStarted {}

impl SessionManager {
    /// A recreated runtime has no writer or queue. Preserve pending text but
    /// retire its queued claim; a crash cannot tell us whether bytes arrived.
    pub(super) fn reconcile_codex_followups_from(&self, rt: &mut TabRuntime, events: &[AgentEvent]) -> Vec<AgentEvent> {
        self.reconcile_queued_followups_from(rt, events, true)
    }

    /// Native Codex is tried, not required (#644): a tab that has not started
    /// its thread runs on the terminal engine instead when this Codex is older
    /// than the app server's minimum, or missing. One that only did not answer
    /// in time stays: its start asks again, with more patience, and a move to
    /// the terminal is for good. Decided at its first launch,
    /// so an update since the tab was made is followed, and under admission,
    /// for which [`Self::admit`] asked Codex already. Says whether it moved.
    /// Not under `Mutex<TabRuntime>`, so other readers (`running_agents`,
    /// `delete_session`) never stall on it.
    pub(super) fn codex_stdio_falls_back_unlocked(&self, rt_arc: &Arc<Mutex<TabRuntime>>, tab: &TabEntry) -> Result<bool> {
        let (first_launch, session_id, tab_id) = {
            let rt = rt_arc.lock().unwrap();
            let first = selected(tab) && tab.provider_session_id.is_none() && tab.fork_from.is_none()
                && matches!(rt.engine, Engine::None) && rt.child.is_none();
            (first, rt.session_id.clone(), rt.tab_id.clone())
        };
        if !first_launch || codex_serves(false) != Some(false) { return Ok(false); }
        index::update_tab(&session_id, &tab_id, |tab| {
            if selected(tab) && tab.provider_session_id.is_none() { tab.transport = AgentTransport::Pty; }
            Ok(())
        })?;
        if let Ok(session) = index::get(&session_id) { self.sink.emit("session_updated", &session); }
        Ok(true)
    }

    /// Admission for a message or start that may launch this tab's agent.
    /// Every other tab's wait for it, so what Codex has to say of itself, to
    /// choose the engine or to start it in the terminal, is asked first: one
    /// that does not answer keeps only its own tab waiting. So does one that
    /// has just ended.
    pub(crate) fn admit(&self, session_id: &str, tab_id: &str) -> crate::issue_pipeline::admission::Admitted {
        self.ask_codex_ahead(session_id, tab_id);
        self.settle_ended_codex_ahead(session_id, tab_id);
        crate::issue_pipeline::admission::lock_for(session_id, tab_id)
    }

    /// [`Self::settle_ended_codex`], before admission is taken.
    pub(crate) fn settle_ended_codex_ahead(&self, session_id: &str, tab_id: &str) {
        let runtime = self.tabs.lock().unwrap().get(&key_of(session_id, tab_id)).cloned();
        if let Some(rt_arc) = runtime { self.settle_ended_codex(&rt_arc, true); }
    }

    /// Nothing is asked for an agent that runs, or whose thread is resumed on
    /// native Codex: that start asks by itself, and holds nothing up.
    pub(crate) fn ask_codex_ahead(&self, session_id: &str, tab_id: &str) {
        let Ok(entry) = index::get(session_id) else { return };
        let Some(tab) = entry.tab(tab_id).filter(|tab| tab.harness == "codex") else { return };
        let runtime = self.tabs.lock().unwrap().get(&key_of(session_id, tab_id)).cloned();
        if runtime.is_some_and(|rt| match &rt.lock().unwrap().engine {
            Engine::Cli(cli) => self.terminals.is_running(&cli.pane_id),
            Engine::CodexStdio(_) => true,
            _ => false,
        }) { return; }
        if selected(tab) && (tab.provider_session_id.is_some() || tab.fork_from.is_some() || codex_serves(true) != Some(false)) { return; }
        codex::pty::Launcher::ask_ahead();
    }

    pub(super) fn refuse_codex_stdio_operation(&self, session: &str, tab: &str) -> Result<()> {
        let entry = index::get(session)?;
        anyhow::ensure!(!entry.tab(tab).is_some_and(selected), "This operation is not supported for experimental Codex stdio. Create a new session with the desired settings; no PTY handoff or thread migration is performed.");
        Ok(())
    }
    /// The reader opened the terminal view of an experimental tab: Codex moves
    /// to its own terminal interface on the same thread, for good. The tab is
    /// fenced throughout, so no send starts another connection between the
    /// confirmed exit and the switch: a prompt sent to it meanwhile waits and
    /// then goes to the terminal, and every other tab is admitted while Codex
    /// exits (#727). The PTY engine copies the thread's rollout into its home
    /// and reads it from the end, so what the chat already shows is not drawn
    /// again.
    /// `false` means the current turn still owns the connection. The view
    /// waits and asks again, leaving progress, approvals and Interrupt usable.
    pub fn codex_stdio_to_terminal(&self, session_id: &str, tab_id: &str) -> Result<bool> {
        self.codex_stdio_to_terminal_reported(session_id, tab_id, None)
    }

    pub fn codex_stdio_to_terminal_reported(&self, session_id: &str, tab_id: &str, transition_id: Option<uuid::Uuid>) -> Result<bool> {
        use crate::issue_pipeline::admission::{fence, lock, Kind, Scope};
        use super::view_transition::{record, ErrorCategory, Stage, Surface};
        static SWITCHING: Mutex<()> = Mutex::new(());
        let _one = SWITCHING.lock().unwrap_or_else(|error| error.into_inner());
        let started = Instant::now();
        let transition_id = transition_id.unwrap_or_else(uuid::Uuid::now_v7);
        let sequence = std::cell::Cell::new(0);
        let report = |stage, error_category| {
            sequence.set(sequence.get() + 1);
            TerminalViewReport { transition_id, sequence: sequence.get(), elapsed_ms: started.elapsed().as_millis() as u64, stage, surface: Surface::Runtime, error_category }
        };
        let note = |stage, category| { let _ = self.note_terminal_view(session_id, tab_id, &report(stage, category)); };
        note(Stage::Requested, None);
        let mut category = ErrorCategory::Handoff;
        let result = (|| {
            self.accepting_work()?;
            let rt_arc = self.runtime(session_id, tab_id)?;
            let (running, resume, account_home, _switching) = {
                // Inspect before fencing, under the same admission as sends and
                // protocol writes. Fencing an active connection can reject its
                // next approval/interrupt/start frame and falsely fail its turn.
                let _admission = lock();
                let entry = index::get(session_id)?;
                let tab = entry.tab(tab_id).context("tab not found")?;
                let rt = rt_arc.lock().unwrap();
                let running = matches!(rt.engine, Engine::CodexStdio(_));
                if !selected(tab) && !running { return Ok(true); }
                if rt.turn_open {
                    category = ErrorCategory::ConnectionEnded;
                    anyhow::ensure!(matches!(&rt.engine, Engine::CodexStdio(engine) if !engine.failed() && !engine.exited),
                        "Codex's connection ended before the turn finished. Stop the session before opening its terminal; the conversation is saved.");
                    record(&rt, tab.transport, &report(Stage::WaitingForTurn, None));
                    return Ok(false);
                }
                // The managed home of the added account it runs on (#980).
                let account_home = crate::agent_data::codex_account_home_of(tab);
                (running, tab.provider_session_id.clone(), account_home, fence(Kind::Hold, [Scope::Tab(session_id.into(), tab_id.into())]))
            };
            #[cfg(test)]
            tests::handoff_fenced();
            // The general PTY launcher can restart a missing conversation.
            // A view switch must never take that fallback. Check before
            // stopping, then copy after exit so the final writes are included.
            category = ErrorCategory::ConversationUnavailable;
            let saved = if let Some(id) = resume {
                let managed = codex::home::managed_root()?;
                // On an added account Codex wrote it in that account's home,
                // whose `sessions` is the managed home's: nothing to copy.
                let shared = account_home.as_deref().is_some_and(|home| codex::home::find_rollout(home, &id).is_some_and(|path| path.is_file()));
                let source = if shared { managed.clone() } else {
                    [codex::home::native_root_if_made(), codex::home::user_root()]
                        .into_iter().flatten().find(|home| codex::home::find_rollout(home, &id).is_some_and(|path| path.is_file()))
                        .context("Codex's saved conversation is not available for Terminal view. Keep using Chat and try again once Codex has saved it.")?
                };
                Some((id, managed, source))
            } else { None };
            if running {
                category = ErrorCategory::OwnerCleanup;
                note(Stage::StoppingOwner, None);
                self.stop_codex_stdio(&rt_arc, false)?;
            }
            category = ErrorCategory::ConversationUnavailable;
            if let Some((id, managed, source)) = saved {
                if source != managed {
                    anyhow::ensure!(codex::home::copy_rollout(&managed, &source, &id)
                        .context("Codex's saved conversation could not be copied for Terminal view. Chat is still available; retry after resolving the file access problem.")?,
                        "Codex's saved conversation is no longer available for Terminal view. Chat is still available.");
                }
            }
            category = ErrorCategory::Persistence;
            index::update_tab(session_id, tab_id, |tab| { tab.transport = AgentTransport::Pty; Ok(()) })?;
            if let Ok(session) = index::get(session_id) { self.sink.emit("session_updated", &session); }
            Ok(true)
        })();
        match &result {
            Ok(true) => note(Stage::TransportChanged, None),
            Err(_) => note(Stage::Failed, Some(category)),
            Ok(false) => {},
        }
        result
    }

    /// A permission mode is an approval policy and a sandbox, which Codex
    /// takes when a thread starts or resumes: between turns, an experimental
    /// tab's connection is stopped so its next send resumes under the new one.
    pub(super) fn codex_stdio_mode_change(&self, session: &str, tab: &str, mode: &str, turn_open: bool) -> Result<bool> {
        if !index::get(session)?.tab(tab).is_some_and(selected) { return Ok(false); }
        Stdio::validate_mode(mode)?;
        anyhow::ensure!(!turn_open, "Experimental Codex changes permission mode between turns. Wait for this turn to finish or interrupt it, then change it.");
        Ok(true)
    }

    /// A Codex that ended by itself is settled before a message is sent: what
    /// it wrote last is read, and the message then starts another. Its end is
    /// asked for here, as it is noticed a little later. Never with the tab's
    /// lock held: its readers need it.
    ///
    /// `ahead` of admission there is time for that, and for ending what such a
    /// Codex left running, which keeps its output open. With admission held
    /// every other tab waits as well: only one that ended since is waited for,
    /// and shortly.
    pub(crate) fn settle_ended_codex(&self, rt_arc: &Arc<Mutex<TabRuntime>>, ahead: bool) {
        let began = Instant::now();
        let mut let_go = false;
        loop {
            {
                let mut rt = rt_arc.lock().unwrap();
                let (Engine::CodexStdio(engine), Some(child)) = (&rt.engine, &rt.child) else { return };
                if rt.stopping || rt.stdio_starting || !codex_ended(&rt) { return; }
                if child.terminal_receipt().is_some() && !crate::harness::host::group_or_process_alive(child.pid) { return; }
                let waited = began.elapsed();
                if !ahead && waited >= ENDED_UNDER_ADMISSION { return; }
                if let_go && (!retiring(&rt, &engine.launch) || waited >= ENDED_WITHIN + RESTART_WAIT) { return; }
                if !let_go && waited >= ENDED_WITHIN {
                    self.let_go_codex_stdio_later(&mut rt);
                    let_go = true;
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// `receipt`: a continuation's sender, told once Codex takes the prompt's
    /// turn, or why it never did. Nothing is replayed into a later turn.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn send_codex_stdio(&self, rt: &mut TabRuntime, rt_arc: &Arc<Mutex<TabRuntime>>, entry: &index::SessionEntry,
        prompt: PromptText, images: Vec<ImageRef>, wire_images: Vec<(String, String)>, receipt: Option<DeliveryReceipt>,
        require_live_portfolio_manager: bool) -> Result<SendOutcome> {
        let tab = entry.tab(&rt.tab_id).context("tab not found")?;
        // A phone's prompt names who it is from ahead of the request itself;
        // the request alone says whether it is a command.
        let request = typed_request(&prompt.agent);
        let manual = request.trim() == "/compact";
        if request.trim_start().starts_with('/') && !manual {
            let command = request.split_whitespace().next().unwrap_or_default();
            return Err(UnsupportedCommand(command.chars().take(40).collect()).into());
        }
        anyhow::ensure!(!manual || images.is_empty(), "Compaction does not accept images");
        anyhow::ensure!(!manual || receipt.is_none(), "A continuation cannot be a compaction");
        anyhow::ensure!(tab.harness == "codex", "Experimental stdio requires Codex");
        if rt.turn_open || !rt.pending.is_empty() {
            if manual || receipt.is_some() { return Err(Busy.into()); }
            if !matches!(&rt.engine, Engine::CodexStdio(engine) if !engine.failed() && !engine.exited && !engine.blocked) { return Err(Ended.into()); }
            if rt.queued.len() >= 32 { return Err(QueueFull.into()); }
            let tab_cwd = tab.effective_cwd(&entry.cwd).to_string();
            rt.suppress_unarchive = require_live_portfolio_manager;
            let event = self.publish_prompt(rt, Payload::UserMessage {
                author: prompt.author, bot: prompt.bot, text: prompt.display, images, files: prompt.files, baseline: None, queued: true, cwd: Some(tab_cwd),
            }, prompt.request_id);
            rt.suppress_unarchive = false;
            let privacy = crate::data_privacy::remote_ticket();
            if privacy.is_some() || prompt.mobile.is_some() || prompt.shared_connection.is_some() || prompt.collaboration.is_some() || require_live_portfolio_manager {
                rt.stdio_followups.authorities.insert(event.seq, Authority {
                    session: rt.session_id.clone(), tab: rt.tab_id.clone(), seq: Some(event.seq),
                    collaboration: prompt.collaboration, mobile: prompt.mobile, shared: prompt.shared_connection, privacy: privacy.clone(),
                    portfolio_manager: require_live_portfolio_manager,
                });
            }
            rt.queued.push(PendingMessage {
                message: QueuedMessage { id: event.seq.to_string(), text: prompt.agent, images: wire_images },
                privacy, seq: event.seq,
            });
            return Ok(SendOutcome { queued: true, events: vec![event], in_input: false });
        }
        Stdio::validate_mode(&tab.permission_mode)?;
        self.reclaim_ended_codex_stdio(rt);
        if matches!(&rt.engine, Engine::CodexStdio(engine) if engine.failed()) || codex_ended(rt) { return Err(Ended.into()); }
        if !matches!(rt.engine, Engine::CodexStdio(_)) {
            anyhow::ensure!(matches!(rt.engine, Engine::None) && rt.child.is_none(), "Another engine owns this tab");
            anyhow::ensure!(tab.fork_from.is_none(), "Experimental Codex cannot fork a thread. Create a new experimental session.");
            self.start_codex_stdio(rt, rt_arc, entry, tab)?;
        }
        let text = if manual { "/compact".to_owned() } else { prompt.agent };
        let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
        let actions = if engine.ready { engine.prompt(text, wire_images)? } else { engine.start(text, wire_images)? };
        // No user message or user turn for manual compaction (#524/#566).
        let events = if manual { Vec::new() } else {
            let tab_cwd = tab.effective_cwd(&entry.cwd);
            let baseline = rt.baseline_for(tab_cwd);
            rt.suppress_unarchive = require_live_portfolio_manager;
            let ev = self.publish_prompt(rt, Payload::UserMessage {
                author: prompt.author, bot: prompt.bot, text: prompt.display, images, files: prompt.files, baseline, queued: true, cwd: Some(tab_cwd.to_string()),
            }, prompt.request_id);
            rt.suppress_unarchive = false;
            vec![ev]
        };
        // Even a send just after completion is pending until Codex's RPC
        // response or turn/started acknowledges it. The send outcome below
        // describes immediate submission, not provider delivery.
        rt.stdio_followups.active = events.first().map(|event| (event.seq, false));
        // Every prompt replaces what the last one left: a desktop prompt is
        // held to nothing, a phone's, share's, or guarded Portfolio Manager's to its permits.
        let privacy = crate::data_privacy::remote_ticket();
        rt.stdio_authority = (privacy.is_some() || prompt.mobile.is_some() || prompt.shared_connection.is_some() || prompt.collaboration.is_some() || require_live_portfolio_manager).then(|| Authority {
            session: rt.session_id.clone(), tab: rt.tab_id.clone(),
            seq: events.first().map(|event| event.seq), collaboration: prompt.collaboration, mobile: prompt.mobile, shared: prompt.shared_connection, privacy,
            portfolio_manager: require_live_portfolio_manager,
        });
        // As for the PTY engine: the brief this tab was opened with, which
        // "Resend last prompt" prefers while Codex has not answered it. Only
        // the desktop's Continue in New Session sends one, with no permits.
        if let (Some(receipt), Some(event)) = (receipt, events.first()) {
            if let Err(error) = index::update_tab(&rt.session_id, &rt.tab_id, |t| { t.continuation = Some(event.seq); Ok(()) }) {
                log::warn!("record the continuation prompt of {}: {error:#}", rt.key());
            }
            rt.stdio_receipt = Some((event.seq, receipt));
        }
        rt.stdio_followups.last_assistant_text = None;
        rt.open_turn();
        rt.turn_started_at = Some(ActiveInstant::now());
        self.set_status(rt, TabStatus::InProgress);
        if let Err(error) = self.apply_codex_actions(rt, actions) {
            self.codex_stdio_failed(rt, &error, None);
            return Err(error);
        }
        Ok(SendOutcome { queued: false, events, in_input: false })
    }

    /// The same runtime lock orders sends and turn completion. Claim exactly
    /// one queue entry before writing it; subsequent sends queue behind it.
    pub(super) fn deliver_codex_followup(&self, rt: &mut TabRuntime) -> Result<()> {
        if rt.turn_open || !rt.pending.is_empty() || rt.stopping || rt.queued.is_empty() { return Ok(()); }
        if rt.recovery.is_some() {
            self.withdraw_codex_followups(rt);
            return Ok(());
        }
        // Codex is gone: the end of its output offers them again, unsent.
        if matches!(&rt.engine, Engine::CodexStdio(engine) if engine.exited) { return Ok(()); }
        self.accepting_work()?;
        let pending = rt.queued.remove(0);
        rt.asker.begin_queued(pending.seq);
        let seq = pending.seq;
        let q = pending.message;
        // The physical writer uses the queued sender's original authority.
        // A local follow-up must not inherit the completion callback's origin.
        let _origin = crate::data_privacy::delivery_scope(None)?;
        rt.stdio_followups.active = Some((seq, false));
        rt.stdio_authority = rt.stdio_followups.authorities.remove(&seq);
        let Engine::CodexStdio(engine) = &mut rt.engine else { bail!("Codex owner was replaced") };
        let actions = engine.prompt(q.text, q.images)?;
        rt.stdio_followups.last_assistant_text = None;
        rt.open_turn();
        rt.turn_started_at = Some(ActiveInstant::now());
        self.set_status(rt, TabStatus::InProgress);
        self.apply_codex_actions(rt, actions)
    }

    /// The first follow-up carried across a move off an organization route
    /// (PRO-310) starts Codex again, on the same thread, under the login
    /// there is now; the rest wait for its turn's end as before.
    fn deliver_carried_followup(&self, rt: &mut TabRuntime, rt_arc: &Arc<Mutex<TabRuntime>>) -> Result<()> {
        self.accepting_work()?;
        let entry = index::get(&rt.session_id)?;
        let tab = entry.tab(&rt.tab_id).context("tab not found")?.clone();
        Stdio::validate_mode(&tab.permission_mode)?;
        self.reclaim_ended_codex_stdio(rt);
        anyhow::ensure!(matches!(rt.engine, Engine::None) && rt.child.is_none(), "Another engine owns this tab");
        let _origin = crate::data_privacy::delivery_scope(None)?;
        self.start_codex_stdio(rt, rt_arc, &entry, &tab)?;
        // Claimed once the connection is starting: a failure before this
        // leaves it queued, for the caller to withdraw with the rest.
        let pending = rt.queued.remove(0);
        rt.asker.begin_queued(pending.seq);
        rt.stdio_followups.active = Some((pending.seq, false));
        rt.stdio_authority = rt.stdio_followups.authorities.remove(&pending.seq);
        #[cfg(test)]
        let refused = self.route_stand_in.lock().unwrap().as_ref().is_some_and(|stand_in| stand_in.fail_carried_start);
        #[cfg(not(test))]
        let refused = false;
        let Engine::CodexStdio(engine) = &mut rt.engine else { bail!("Codex owner was replaced") };
        let started = if refused { Err(anyhow!("the test refused the carried follow-up's start")) } else { engine.start(pending.message.text, pending.message.images) };
        let applied = started.and_then(|actions| {
            rt.stdio_followups.last_assistant_text = None;
            rt.open_turn();
            rt.turn_started_at = Some(ActiveInstant::now());
            self.set_status(rt, TabStatus::InProgress);
            self.apply_codex_actions(rt, actions)
        });
        if let Err(error) = applied {
            // The Codex just spawned has no turn to run: it is ended, not
            // left behind the tab.
            self.codex_stdio_failed(rt, &error, None);
            self.end_spawned_codex_later(rt, rt_arc);
            return Err(error);
        }
        Ok(())
    }

    /// End the Codex connection [`Self::deliver_carried_followup`] started
    /// and could not use, off this thread, which holds the tab.
    fn end_spawned_codex_later(&self, rt: &TabRuntime, rt_arc: &Arc<Mutex<TabRuntime>>) {
        let Engine::CodexStdio(engine) = &rt.engine else { return };
        let launch = engine.launch.clone();
        let (manager, rt_arc) = (self.clone(), rt_arc.clone());
        std::thread::spawn(move || {
            if !same_launch(&rt_arc.lock().unwrap(), &launch) { return; }
            if let Err(error) = manager.end_codex_stdio(&rt_arc, false, true) {
                log::warn!("end a Codex connection with no turn to run: {error:#}");
            }
        });
    }

    /// Codex's queued follow-ups moved to the held queue, each standing for
    /// its message (PRO-310). One that came with authority of its own (a
    /// phone's, a share's, a collaborator's) is withdrawn instead, never sent
    /// again under the host's.
    fn hold_codex_followups(&self, rt: &mut TabRuntime) {
        for pending in std::mem::take(&mut rt.queued) {
            let own = !rt.stdio_followups.authorities.contains_key(&pending.seq);
            let item = own.then(|| self.held_item_of_message(rt, pending.seq)).flatten();
            let held = item.is_some_and(|item| match self.hold_item(rt, item) {
                Ok(()) => true,
                Err(error) => { log::warn!("[{}] hold a queued Codex follow-up: {error:#}", rt.key()); false }
            });
            if !held {
                self.publish(rt, Payload::PromptWithdrawn { prompt_seq: pending.seq, unconfirmed: false }, None);
            }
        }
        rt.stdio_followups.authorities.clear();
    }

    /// Retain all text in the event log with a retry action. A request whose
    /// acknowledgement was lost is never automatically replayed.
    pub(super) fn withdraw_codex_followups(&self, rt: &mut TabRuntime) {
        if let Some((seq, false)) = rt.stdio_followups.active.take() {
            self.publish(rt, Payload::PromptWithdrawn { prompt_seq: seq, unconfirmed: true }, None);
        }
        for pending in std::mem::take(&mut rt.queued) {
            self.publish(rt, Payload::PromptWithdrawn { prompt_seq: pending.seq, unconfirmed: false }, None);
        }
        rt.stdio_followups.authorities.clear();
    }

    fn start_codex_stdio(&self, rt: &mut TabRuntime, rt_arc: &Arc<Mutex<TabRuntime>>, entry: &index::SessionEntry, tab: &TabEntry) -> Result<()> {
        self.accepting_work()?;
        // Held to the bot the session works for, as a terminal launch is (PRO-468).
        self.hold_to_bot(rt, entry)?;
        let mode = index::get(&rt.session_id)?.tab(&rt.tab_id).map(|held| held.permission_mode.clone()).unwrap_or_else(|| tab.permission_mode.clone());
        let tab_cwd = tab.effective_cwd(&entry.cwd).to_string();
        let engine = Stdio::new(tab_cwd.clone(), tab.model.clone(), tab.effort.clone(), mode, tab.provider_session_id.clone());
        let launch = engine.launch.clone();
        let (tx, rx) = std::sync::mpsc::sync_channel(32);
        rt.stdio_launch_permit = collaboration_v2::current();
        rt.engine = Engine::CodexStdio(engine);
        rt.stdio_starting = true;
        rt.stdio_writer = Some(tx);
        let manager = self.clone();
        let runtime = Arc::downgrade(rt_arc);
        let cwd = tab_cwd;
        let session = rt.session_id.clone();
        let tab = rt.tab_id.clone();
        let privacy = crate::data_privacy::remote_ticket();
        let startup_policy = collaboration_v2::current();
        // Reserve the exact launch while admitted; no discovery, version wait,
        // spawn, rollback or reader join runs under admission/runtime locks.
        let spawned = std::thread::Builder::new().name("codex-stdio-owner".into()).spawn(move || {
            let Some(rt_arc) = runtime.upgrade() else { return };
            let result = (|| {
                let _privacy = privacy.as_ref().map(|ticket| ticket.scope()).transpose()?;
                let prepare = || manager.prepare_codex_stdio(&rt_arc, &launch, &session, &tab, &cwd);
                match &startup_policy { Some(permit) => permit.with(prepare), None => prepare() }
            })();
            let startup_failure = {
                let mut rt = rt_arc.lock().unwrap();
                if !same_launch(&rt, &launch) { return; }
                rt.stdio_starting = false;
                if let Err(error) = result {
                    rt.stdio_writer = None;
                    let was_open = rt.turn_open;
                    let generation = rt.turn_generation;
                    let (session, tab) = (rt.session_id.clone(), rt.tab_id.clone());
                    manager.codex_stdio_failed(&mut rt, &error, None);
                    // Nothing runs, so nothing has to be stopped first: the
                    // next send chooses the engine again.
                    if error.is::<NotStarted>() { manager.reclaim_ended_codex_stdio(&mut rt); }
                    if was_open && !rt.turn_open {
                        rt.automation_completions_in_flight += 1;
                        Some(CodexTurnCompletion {
                            session,
                            tab,
                            status: TurnStatus::Error,
                            final_text: None,
                            detail: Some(format!("{error:#}")),
                            auth_failed: false,
                            generation,
                        })
                    } else {
                        return;
                    }
                } else {
                    None
                }
            };
            if let Some(done) = startup_failure {
                manager.notify_codex_turn_completed(&rt_arc, done);
                return;
            }
            drop(rt_arc);
            // Only this worker writes. It may wait for admission, but reader
            // settlement and the Host terminal receipt never wait for it.
            while let Ok(Delivery { line, sender, privacy, collaboration }) = rx.recv() {
                let prompt = line.delivers_prompt();
                if let Err(error) = manager.write_codex_frame(&runtime, &launch, line, sender, privacy, collaboration) {
                    if error.is::<PartialFrameRetired>() { return; }
                    if let Some(rt_arc) = runtime.upgrade() {
                        let notification = {
                            let mut rt = rt_arc.lock().unwrap();
                            // What Codex wrote before it exited says how the turn went.
                            let unread = !prompt && matches!(&rt.engine, Engine::CodexStdio(engine) if engine.unread());
                            if same_launch(&rt, &launch) && !rt.stopping && !unread {
                                let was_open = rt.turn_open;
                                let generation = rt.turn_generation;
                                let (session, tab) = (rt.session_id.clone(), rt.tab_id.clone());
                                manager.codex_stdio_failed(&mut rt, &error, None);
                                if was_open && !rt.turn_open {
                                    rt.automation_completions_in_flight += 1;
                                    Some(CodexTurnCompletion {
                                        session,
                                        tab,
                                        status: TurnStatus::Error,
                                        final_text: None,
                                        detail: Some(format!("{error:#}")),
                                        auth_failed: false,
                                        generation,
                                    })
                                } else {
                                    None
                                }
                            } else {
                                None
                            }
                        };
                        if let Some(done) = notification {
                            manager.notify_codex_turn_completed(&rt_arc, done);
                        }
                    }
                    return;
                }
            }
        });
        if let Err(error) = spawned {
            rt.stdio_starting = false; rt.stdio_writer = None; rt.engine = Engine::None;
            return Err(error.into());
        }
        Ok(())
    }

    fn prepare_codex_stdio(&self, rt_arc: &Arc<Mutex<TabRuntime>>, launch: &Arc<()>, session: &str, tab: &str, cwd: &str) -> Result<()> {
        let current = || {
            self.accepting_work()?;
            let rt = rt_arc.lock().unwrap();
            anyhow::ensure!(same_launch(&rt, launch) && !rt.stopping && matches!(&rt.engine, Engine::CodexStdio(e) if !e.exited && !e.blocked), "Codex startup cancelled; no input was sent");
            Ok::<_, anyhow::Error>(())
        };
        current()?;
        let program = crate::binpath::resolve("codex").context("Codex is not installed")?;
        current()?;
        #[cfg(test)]
        tests::before_version_probe();
        // Stop waits only a few seconds for a start to end, so it ends this.
        let (cancel, answered) = (AtomicBool::new(false), AtomicBool::new(false));
        let version = std::thread::scope(|scope| {
            let watch = scope.spawn(|| while !answered.load(Ordering::SeqCst) {
                if current().is_err() { cancel.store(true, Ordering::SeqCst); return; }
                std::thread::park_timeout(Duration::from_millis(50));
            });
            let version = codex_version(&program, Some(patience(STARTING)), &cancel);
            answered.store(true, Ordering::SeqCst);
            watch.thread().unpark();
            version
        });
        current()?;
        let version = version.map_err(|error| NotStarted(match error {
            NoVersion::Silent => "Codex did not answer when it was started, so your message was not sent. Send it again to try once more.",
            NoVersion::Refused => "Codex could not say its version, so your message was not sent. Run `codex --version` in a terminal to see why, then send it again.",
        }.into()))?;
        if !codex::stdio::supported(&version) {
            return Err(NotStarted(format!("This chat needs Codex {} or newer (found {}), so your message was not sent. Update Codex, then send it again.", codex::stdio::MIN_VERSION, version.trim())).into());
        }
        current()?;
        let environment = crate::store::environment::launch(cwd)?;
        let mut env: Vec<_> = environment.values.into_iter().collect();
        // Kept by the engine, so a `terminalx` call from this tab can be told
        // from one that only names it (`SessionManager::authenticates_cli`).
        let token = crate::hooks::mint_token();
        if let Engine::CodexStdio(engine) = &mut rt_arc.lock().unwrap().engine {
            if Arc::ptr_eq(&engine.launch, launch) {
                engine.hook_token = token.clone();
            }
        }
        let launch_token = token.clone();
        let scoped_token = self.mint_tab_control_token(session, tab, &token, None);
        env.extend([
            ("RACCOON_SESSION_ID".into(), session.to_owned()), ("RACCOON_TAB_ID".into(), tab.to_owned()),
            ("RACCOON_HOOK_TOKEN".into(), token),
            (crate::hooks::CONTROL_SOCKET_ENV.into(), self.control.socket.to_string_lossy().into_owned()),
            (crate::hooks::CONTROL_TOKEN_ENV.into(), scoped_token),
        ]);
        env.extend(crate::outside_code::starting(session, tab, Path::new(cwd)));
        // A cloud workspace's credential, route and configuration, from one
        // grant snapshot like a terminal launch's; read here, off every lock,
        // because the first grant sync may still be on its way.
        let key = key_of(session, tab);
        // The account the tab asked for, or its project's default (#980).
        let entry = index::get(session).ok();
        let asked = entry.as_ref().and_then(|entry| entry.tab(tab)).and_then(crate::session_ops::tab_account).map(str::to_owned);
        let project = entry.as_ref().and_then(crate::session_ops::project_key).map(str::to_owned);
        // Another account when automatic switching finds this one full (#981).
        let title = entry.as_ref().map(|entry| entry.title.clone()).unwrap_or_default();
        let (asked, moved) = self.launch_account(session, tab, "codex", project.as_deref(), &title, asked);
        if let Some(text) = moved {
            self.publish(&mut rt_arc.lock().unwrap(), Payload::Status { text, handoff: None }, None);
        }
        let (grant, config) = cloud_launch(&key, cwd, crate::agent_keys::Choice { account: asked.as_deref(), project: project.as_deref() })?;
        // A conversation on outside text gets no server (`outside_work`).
        let outside = crate::outside_work::starts_with_own_tools(session, tab);
        let config = if outside { crate::cloud_config::LaunchConfig { args: String::new(), ..config } } else { config };
        let sparse = crate::sparse_checkout::agent_note(Path::new(cwd));
        // Its desktop tools, as a terminal Codex tab's (`computer_targets.rs`),
        // and in a bot's chat the bot's rules, role and memory (`bots::chat`).
        let (computer, bot, chat) = {
            let entry = index::get(session)?;
            let retained = entry.tab(tab).context("This tab no longer exists")?;
            crate::bots::chat::look_before_launch(self.sink().as_ref(), &entry);
            let computer = if outside { Default::default() } else { crate::computer_targets::launch_args(session, retained)? };
            (computer, crate::bots::chat::launch_note(&entry, retained), entry)
        };
        let repo_prompt = project
            .as_deref()
            .and_then(|p| crate::store::projects::repository_general_prompt(Path::new(p)));
        let design = crate::design_context::agent_note(Path::new(cwd));
        let note = crate::bots::chat::join_notes(&[Some(STEP_GUIDANCE), swarm_tool_guidance_note().filter(|_| !outside), repo_prompt.as_deref(), sparse.as_deref(), design.as_deref(), bot.as_deref()]);
        let mut native = native_launch(&grant, &config, &computer, note.as_deref());
        // The cloud desktop's browser, only while the workspace offers it
        // (PRO-209): its server ahead of `app-server`, and the hook socket its
        // calls reach this tab through.
        // Without this binary's path the launch goes on without the tool.
        let browser = std::env::current_exe().map(|exe| crate::cloud_browser::codex_stdio_args(&exe.to_string_lossy(), &launch_token, session, tab)).unwrap_or_default();
        if !browser.is_empty() && !outside {
            with_server(&mut native.args, browser);
            env.push((crate::hooks::SOCKET_ENV.into(), self.control.socket.to_string_lossy().into_owned()));
        }
        if !outside && !crate::mcp_gateway::is_guest_env(env.iter().map(|(k, v)| (k.as_str(), v.as_str()))) {
            let gw_settings = &store::settings::load_arc().mcp_gateway;
            let gw_account = grant.account.as_deref().or(asked.as_deref());
            match crate::mcp_gateway::prepare_codex_for_launch(gw_settings, project.as_deref(), gw_account) {
                Ok(Some(inj)) => {
                    with_server(&mut native.args, inj.extra_args);
                    env.extend(inj.env);
                }
                Ok(None) => {}
                Err(err) => {
                    log::warn!("prepare MCP Gateway for experimental Codex stdio launch: {err:#}");
                }
            }
        }
        // In a workspace or lent-grant launch, Codex signs in with the isolated
        // credential in a hook-free native home of its own; on a Mac, the reader's home.
        let uses_isolated_lent_home = if let (Some(isolated_root), Some(Some(auth_file))) =
            (&grant.isolated_codex_home, &grant.codex_auth)
        {
            let native_home = isolated_root.join("native");
            let home = codex::home::prepare_native_isolated(
                &native_home,
                auth_file,
                cwd,
                &store::root()?,
            )
            .context("prepare the isolated lent native Codex home")?;
            env.push(("CODEX_HOME".into(), home.to_string_lossy().into_owned()));
            true
        } else {
            if grant.codex_auth.is_some() {
                let home = codex::home::prepare_native(cwd, grant.codex_auth.clone())
                    .context("prepare the native Codex home")?;
                env.push(("CODEX_HOME".into(), home.to_string_lossy().into_owned()));
            }
            false
        };
        env.extend(native.env);
        // Strip every variable explicitly requested for removal by `native.unset`
        // (e.g. OPENAI_API_KEY / CODEX_API_KEY from launch or workspace env) so
        // `host.spawn` (which applies `unset` before `env`) never restores them.
        env.retain(|(key, _)| !native.unset.iter().any(|u| u == key));
        // An added account's grant names its terminal home, whose hooks a
        // native tab cannot answer: native Codex runs in the account's
        // hook-free native home instead (#980). Skip for isolated lent grants.
        if !uses_isolated_lent_home {
            native_account_home(&mut env, &grant, cwd)?;
        }
        // A thread switched between This Mac's login and an added account is
        // in the other one's home: bring its newest copy here first (#980).
        if grant.codex_auth.is_none() {
            if let Some(thread) = entry.as_ref().and_then(|entry| entry.tab(tab)).and_then(|t| t.provider_session_id.clone()) {
                bring_native_thread(&env, &thread)?;
            }
        }
        env.retain(|(key, _)| !matches!(key.as_str(), "TERMINALX_PORT" | "TERMINALX_PORTS"));
        env.extend(index::workspace_ports::environment(cwd)?);
        native.unset.extend(["TERMINALX_PORT".into(), "TERMINALX_PORTS".into()]);
        current()?;
        {
            let mut rt = rt_arc.lock().unwrap();
            rt.lent_grant_id = grant.lent_grant_id.clone();
            if let Some(ref gid) = grant.lent_grant_id {
                let now_ms = crate::enterprise_secrets::current_unix_ms();
                for secret in crate::remote::auth_relay::lent_grant_redaction_secrets("codex", gid) {
                    self.secret_handles.register_redaction_secret_for_tab(
                        session,
                        tab,
                        "LENT_OAUTH_TOKEN",
                        secret,
                        60 * 60 * 1000,
                        now_ms,
                    );
                }
            }
            if let Some(text) = native.notice { self.publish(&mut rt, Payload::Status { text, handoff: None }, None); }
            if let (Some(model), Engine::CodexStdio(engine)) = (native.model, &mut rt.engine) { engine.route_model(model); }
        }
        crate::cloud_grants::record_launch(&key, &grant);
        super::AccountLaunch::of(CliKind::Codex, &grant).record(&key, "codex", session, tab, asked.is_some());
        if let Some(account) = grant.account.as_deref() {
            if let Err(error) = index::update_tab(session, tab, |t| {
                crate::session_ops::set_launched_account(t, account);
                Ok(())
            }) {
                log::warn!("record the account {session}/{tab} started on: {error:#}");
            }
        }
        // Last, so that what is said of the project's folder is as it is now.
        let home = env.iter().rev().find(|(name, _)| name == "CODEX_HOME").map(|(_, home)| PathBuf::from(home)).or_else(codex::home::user_root);
        let steps = codex::plan::arguments(Path::new(cwd), home.as_deref(), &native.args);
        with_server(&mut native.args, steps);
        let said = self.codex_project_word(rt_arc, &index::get(session)?, cwd, home.as_deref(), outside);
        with_server(&mut native.args, said);
        if outside {
            self.say_outside_notice(&mut rt_arc.lock().unwrap());
            let given = crate::outside_work::codex_configuration(&native.args);
            let held = crate::outside_work::codex_args(Path::new(&program), Path::new(cwd), home.as_deref(), &given)?;
            // Codex took a moment to answer: only while the project is as was said above.
            let as_said = codex::project::said(&native.args, Path::new(cwd)).is_none_or(|said| codex::project::still_says(Path::new(cwd), home.as_deref(), said));
            anyhow::ensure!(as_said, "{}", crate::outside_work::PROJECT_CHANGED);
            with_server(&mut native.args, held);
        }
        let sink = Arc::new(StdioSink { manager: self.clone(), rt: rt_arc.clone(), launch: launch.clone(), startup_stderr_bytes: Mutex::new(0), startup_stderr: Mutex::new(String::new()) });
        #[cfg(test)]
        tests::before_native_spawn();
        let policy = collaboration_v2::current();
        let _policy = policy.as_ref().map(|permit| permit.collaboration.enter_admission());
        if let Some(permit) = &policy { Self::check_collaboration_permit(permit, &rt_arc.lock().unwrap())?; }
        // With the secrets the person approved for this tab, as every other agent starts.
        let child = self.host.spawn_with_secret_scope(&key, SpawnSpec { program: &program, args: &native.args, cwd: Path::new(cwd), env: &env, unset: &native.unset }, session, Some(tab), sink);
        let Ok(child) = child else {
            return child.map(|_| ());
        };
        let cancelled = {
            let mut rt = rt_arc.lock().unwrap();
            // Revalidate lent-grant ownership & liveness under `rt` lock so revocation
            // racing during `self.host.spawn` never leaves a credential-bearing child running.
            let lent_revoked = grant.lent_grant_id.as_deref().is_some_and(|gid| {
                rt.lent_grant_id.as_deref() != Some(gid)
                    || !crate::remote::auth_relay::is_lent_grant_active("codex", gid)
            });
            if lent_revoked {
                rt.lent_grant_id = None;
            }
            // Stop retains the launch until startup has settled. Even a late
            // cancelled child must be installed as a cleanup witness, never
            // discarded on an error path or replaced by a key-based lookup.
            let cancelled = !same_launch(&rt, launch)
                || rt.stopping
                || lent_revoked
                || matches!(&rt.engine, Engine::CodexStdio(e) if e.exited || e.blocked);
            rt.environment = environment.stamp;
            rt.child_pid = Some(child.pid);
            self.note_child(&rt);
            rt.child = Some(child.clone());
            cancelled
        };
        crate::bots::chat::launched(self, &chat, tab, !cancelled);
        if cancelled {
            child.end();
            bail!("Codex startup cancelled; no input was sent");
        }
        Ok(())
    }

    /// A prompt refused at its write, as `cancel_shared_prompt` ends a PTY
    /// one: the turn it opened ends as stopped and the tab is idle again. A
    /// manual compaction opened no user turn, so it only closes.
    fn withdraw_codex_prompt(&self, rt: &mut TabRuntime, seq: Option<u64>) -> Result<()> {
        if rt.stdio_followups.active.take().is_some() {
            if let Some(seq) = seq { self.publish(rt, Payload::PromptWithdrawn { prompt_seq: seq, unconfirmed: false }, None); }
        }
        if seq.is_some() { self.end_open_turn(rt, TurnStatus::Aborted, None); } else { rt.turn_open = false; }
        self.set_status(rt, TabStatus::Idle);
        // Only this unsent request lost admission. The connection is still
        // usable, and each successor keeps its own original authority. Stop
        // and connection failure use withdraw_codex_followups instead.
        self.deliver_codex_followup(rt)
    }

    /// Codex began a turn of its own before the prompt was written. The prompt
    /// waits behind that turn, first in line and under its sender's authority,
    /// as one sent while Codex works does.
    fn codex_prompt_forestalled(&self, rt: &mut TabRuntime, frame: &Outbound, sender: Option<Authority>, privacy: Option<crate::data_privacy::Ticket>) -> Result<()> {
        let Engine::CodexStdio(engine) = &mut rt.engine else { bail!("Codex owner was replaced") };
        let prompt = engine.take_back(frame);
        match (prompt, rt.stdio_followups.active.take()) {
            (Some((text, images)), Some((seq, _))) => {
                if let Some(sender) = sender { rt.stdio_followups.authorities.insert(seq, sender); }
                rt.queued.insert(0, PendingMessage { message: QueuedMessage { id: seq.to_string(), text, images }, privacy, seq });
            }
            _ => { self.publish(rt, Payload::Status { text: "Codex began to work before it compacted the chat. Compact it once the turn is done.".into(), handoff: None }, None); }
        }
        // That turn may be over by now.
        self.deliver_codex_followup(rt)
    }

    /// `sender`: the phone's or share's authority a prompt frame carries,
    /// checked before its first byte. It is taken in the order every sender
    /// takes it (`send_mobile`, `type_prompt`, a phone's reconcile): sharing,
    /// the share's admission, the phone's permit, the share owner's
    /// attachment, and only then the tab's runtime, never under it.
    fn write_codex_frame(&self, runtime: &std::sync::Weak<Mutex<TabRuntime>>, launch: &Arc<()>, frame: Outbound, sender: Option<Authority>, control: Option<crate::data_privacy::Ticket>, collaboration: Option<CollaborationPermit>) -> Result<()> {
        let mut bytes = frame.line.as_bytes().to_vec();
        bytes.push(b'\n');
        let mut offset = 0;
        let deadline = Instant::now() + Duration::from_secs(5);
        #[cfg(test)]
        tests::before_approval(&frame);
        // Keep the remote barrier through every partial write of this frame.
        let privacy = control.as_ref().or_else(|| sender.as_ref().and_then(|sender| sender.privacy.as_ref().or_else(|| sender.shared.as_ref().map(|permit| &permit.privacy))
            .or_else(|| sender.mobile.as_ref().map(|permit| &permit.grant.privacy)))).map(|ticket| ticket.enter()).transpose();
        // Only immutable frame provenance may authorize a retry. The worker
        // never consults caller TLS (including a completion callback's origin).
        let collaboration = sender.as_ref().and_then(|sender| sender.collaboration.clone()).or(collaboration);
        let mut original_child = None;
        let mut answered = None;
        let result = (|| {
        while offset < bytes.len() {
            let mut capacity_wait = false;
            anyhow::ensure!(Instant::now() < deadline, "Codex input pipe timed out; delivery is uncertain and will not be replayed");
            {
                let _policy = collaboration.as_ref().map(|permit| permit.collaboration.enter_admission());
                let _admission = crate::issue_pipeline::admission::lock();
                // A partial mobile or Portfolio Manager frame still needs its original grant.
                // Collaboration is independently checked on every attempt.
                let sender = sender.as_ref().filter(|sender| offset == 0 || sender.mobile.is_some() || sender.portfolio_manager);
                let mut sharing = sender.is_some().then(|| self.sharing.lock().unwrap());
                let mut owner_attachment = None;
                let admitted = privacy.as_ref().map_err(|error| anyhow::anyhow!("{error}")).and_then(|_| match sender {
                    None => Ok(None),
                    Some(sender) => admit_codex_prompt(sender, sharing.as_deref_mut(), &mut owner_attachment)
                        .and_then(|()| sender.mobile.as_ref().map(|permit| permit.enter()).transpose()),
                });
                let owner = admitted.as_ref().ok().and(owner_attachment.as_ref()).map(|attachment| attachment.enter()).transpose();
                let rt_arc = runtime.upgrade().context("Codex runtime was removed")?;
                let mut rt = rt_arc.lock().unwrap();
                self.accepting_work()?;
                anyhow::ensure!(same_launch(&rt, launch) && !rt.stopping, "Codex launch was cancelled; input will not be replayed");
                anyhow::ensure!(matches!(&rt.engine, Engine::CodexStdio(e) if !e.exited && !e.blocked), "Codex connection is no longer writable");
                let policy = collaboration.as_ref().map(|permit| Self::check_collaboration_permit(permit, &rt)).transpose();
                let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
                if !engine.write_is_current(&frame) {
                    anyhow::ensure!(offset == 0, "Codex frame expired after a partial write; delivery is uncertain and will not be replayed");
                    if frame.delivers_prompt() { return self.codex_prompt_forestalled(&mut rt, &frame, sender.cloned(), control.clone()); }
                    anyhow::ensure!(frame.can_discard_unsent(), "Codex input expired before delivery; no input was replayed");
                    engine.retire_write(&frame, false);
                    return Ok(());
                }
                // Completion can retire an interrupt while it waits for this
                // writer. Discard it before a handoff's hold fence is checked:
                // it has no bytes to admit and must not fail a usable owner if
                // the handoff later refuses (for example, a missing rollout).
                crate::issue_pipeline::admission::check(&rt.session_id, &rt.tab_id)?;
                let Engine::CodexStdio(engine) = &mut rt.engine else { unreachable!() };
                if offset > 0 && policy.is_err() { bail!("Codex authority changed during a partial frame; connection must be retired"); }
                let admitted = admitted.and_then(|mobile| policy.map(|_| mobile));
                let (_mobile, _owner) = match (admitted, owner) {
                    (Ok(mobile), Ok(owner)) => (mobile, owner),
                    (Err(error), _) | (_, Err(error)) => {
                        if offset > 0 { return Err(error).context("Codex authority changed during a partial frame"); }
                        engine.withdraw(&frame);
                        log::warn!("[{}] withdrew a Codex frame before delivery: {error:#}", rt.key());
                        if frame.delivers_prompt() { self.withdraw_codex_prompt(&mut rt, sender.as_ref().and_then(|sender| sender.seq))?; }
                        return Ok(());
                    }
                };
                let entry = index::get(&rt.session_id)?;
                anyhow::ensure!(entry.tab(&rt.tab_id).is_some_and(selected), "Codex tab was closed or changed");
                // The launch is the instance a PTY prompt's pane stands for.
                let child = rt.child.as_ref().context("Codex child is missing")?;
                if let Some(original) = &original_child {
                    anyhow::ensure!(Arc::ptr_eq(original, child), "Codex child changed during a partial frame; input will not be replayed");
                }
                anyhow::ensure!(self.host.get(&rt.key()).is_some_and(|live| Arc::ptr_eq(&live, child)), "Codex child has been replaced or exited");
                let _pm_delivery_guard = if let Some(sender) = sender.filter(|sender| sender.portfolio_manager) {
                    let guard = crate::store::workstreams::lock_portfolio_delivery()?;
                    if let Err(error) = crate::store::workstreams::verify_live_portfolio_manager_tab_locked(&sender.session, &sender.tab) {
                        drop(guard);
                        if offset > 0 {
                            return Err(error).context("Portfolio Manager authority changed during a partial frame");
                        }
                        if let Engine::CodexStdio(engine) = &mut rt.engine {
                            engine.withdraw(&frame);
                        }
                        log::warn!("[{}] withdrew a Codex frame before delivery: {error:#}", rt.key());
                        if frame.delivers_prompt() {
                            self.withdraw_codex_prompt(&mut rt, sender.seq)?;
                        }
                        return Ok(());
                    }
                    Some(guard)
                } else {
                    None
                };
                let _grant_delivery_guard = if rt.lent_grant_id.is_some() {
                    Some(crate::store::workstreams::lock_in_proc_delivery())
                } else {
                    None
                };
                if let Some(ref gid) = rt.lent_grant_id {
                    if !crate::remote::auth_relay::is_lent_grant_active_fast(&rt.harness, gid) {
                        drop(_grant_delivery_guard);
                        drop(_pm_delivery_guard);
                        if offset > 0 {
                            bail!("Temporary lent credential expired or was revoked during a partial Codex frame");
                        }
                        if let Engine::CodexStdio(engine) = &mut rt.engine {
                            engine.withdraw(&frame);
                        }
                        if frame.delivers_prompt() {
                            self.withdraw_codex_prompt(&mut rt, sender.and_then(|s| s.seq))?;
                        }
                        return Ok(());
                    }
                }
                // A nonblocking syscall is the only physical write under the
                // authority locks. Reader/Stop can run between attempts, even
                // when the child never reads or produces a full stdout pipe.
                anyhow::ensure!(Instant::now() < deadline, "Codex input pipe timed out; delivery is uncertain and will not be replayed");
                #[cfg(test)]
                let written = tests::try_write_stdin(child, &bytes[offset..]);
                #[cfg(not(test))]
                let written = child.try_write_stdin(&bytes[offset..]);
                // Release delivery fences immediately after the nonblocking syscall,
                // before `permission_delivered()` / `index::update_tab()` or logging.
                drop(_grant_delivery_guard);
                drop(_pm_delivery_guard);
                match written {
                    Ok(0) => bail!("Codex input pipe closed; delivery is uncertain and will not be replayed"),
                    Ok(written) => {
                        original_child.get_or_insert_with(|| child.clone());
                        offset += written;
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        capacity_wait = true;
                        #[cfg(test)]
                        tests::observed_full_pipe();
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {},
                    Err(error) => return Err(error).context("Codex write failed; delivery is uncertain and will not be replayed"),
                }
                if offset > 0 && frame.delivers_prompt() {
                    if let Engine::CodexStdio(engine) = &mut rt.engine { engine.prompt_begun(); }
                }
                if offset == bytes.len() {
                    if let Engine::CodexStdio(engine) = &mut rt.engine { engine.retire_write(&frame, true); }
                    if let Some((request, allow)) = frame.approval() {
                        self.permission_delivered(&mut rt, request, allow);
                        answered = Some((rt.session_id.clone(), rt.tab_id.clone()));
                    }
                }
            }
            // All per-attempt admission/runtime locks are gone before waiting.
            #[cfg(test)]
            if offset > 0 && capacity_wait { tests::after_partial_write(); }
            let _ = capacity_wait;
            #[cfg(test)]
            if offset == 0 { tests::after_empty_write(); }
            if offset < bytes.len() { std::thread::sleep(Duration::from_millis(5)); }
        }
        if let Some((session, tab)) = answered { self.observer.answered(&session, &tab); }
        Ok(())
        })();
        if let Err(error) = &result {
            if offset > 0 {
                // A JSON prefix cannot be withdrawn or completed under new
                // authority. Poison only its original engine; never stop by
                // tab key, reconnect, replay, or settle a replacement's work.
                let notification = if let Some(rt_arc) = runtime.upgrade() {
                    let done = {
                        let mut rt = rt_arc.lock().unwrap();
                        if same_launch(&rt, launch) && !rt.stopping
                            && original_child.as_ref().is_some_and(|original| rt.child.as_ref().is_some_and(|child| Arc::ptr_eq(original, child))) {
                            let was_open = rt.turn_open;
                            let generation = rt.turn_generation;
                            let (session, tab) = (rt.session_id.clone(), rt.tab_id.clone());
                            // Unsent successors keep their own identity and text.
                            // Retiring this uncertain frame cannot settle them.
                            let queued = std::mem::take(&mut rt.queued);
                            let authorities = std::mem::take(&mut rt.stdio_followups.authorities);
                            // Its Codex is ended below, and the next message takes
                            // the engine down: letting it go would withdraw them.
                            let retiring = rt.stdio_retiring.clone();
                            self.codex_stdio_failed(&mut rt, error, None);
                            rt.stdio_retiring = retiring;
                            rt.queued = queued;
                            rt.stdio_followups.authorities = authorities;
                            if was_open && !rt.turn_open {
                                rt.automation_completions_in_flight += 1;
                                Some(CodexTurnCompletion {
                                    session,
                                    tab,
                                    status: TurnStatus::Error,
                                    final_text: None,
                                    detail: Some(format!("{error:#}")),
                                    auth_failed: false,
                                    generation,
                                })
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    };
                    done.map(|done| (rt_arc, done))
                } else {
                    None
                };
                if let Some(child) = original_child {
                    child.close_and_end();
                }
                if let Some((rt_arc, done)) = notification {
                    self.notify_codex_turn_completed(&rt_arc, done);
                }
            }
        }
        if offset > 0 { result.context(PartialFrameRetired) } else { result }
    }

    pub(super) fn apply_codex_actions(&self, rt: &mut TabRuntime, actions: Vec<StdioAction>) -> Result<()> {
        self.apply_codex_actions_with_approval(rt, actions, None)
    }

    pub(super) fn apply_codex_actions_with_approval(&self, rt: &mut TabRuntime, actions: Vec<StdioAction>,
        approval: Option<&crate::local_runtime::mobile::WritePermit>) -> Result<()> {
        self.apply_codex_actions_observing(rt, actions, approval).map(|_| ())
    }

    fn apply_codex_actions_observing(&self, rt: &mut TabRuntime, actions: Vec<StdioAction>,
        approval: Option<&crate::local_runtime::mobile::WritePermit>) -> Result<Option<CodexTurnCompletion>> {
        // Approval cancellation can apply nested actions while a completion
        // is still settling. Only the outer boundary may start the next turn.
        let boundary = actions.iter().any(|action| matches!(action,
            StdioAction::Emit(Payload::TurnCompleted { .. }) | StdioAction::CompactEnded));
        let mut completed: Option<CodexTurnCompletion> = None;
        for action in actions {
            match action {
                StdioAction::Write(line) => {
                    anyhow::ensure!(!rt.stopping && matches!(&rt.engine, Engine::CodexStdio(e) if !e.exited && !e.blocked), "Codex connection is no longer writable");
                    // The frame carries its sender, so the writer can check
                    // the sender's permits without holding this runtime.
                    let sender = if line.delivers_prompt() {
                        rt.stdio_authority.take()
                    } else if line.approval().is_some() {
                        approval.map(|permit| Authority {
                            session: rt.session_id.clone(), tab: rt.tab_id.clone(), seq: None,
                            privacy: None, collaboration: None, mobile: Some(permit.clone()), shared: None,
                            portfolio_manager: false,
                        })
                    } else {
                        None
                    };
                    // A prompt owns its original sender, even when a different
                    // caller's completion dispatches a queued local prompt.
                    let collaboration = if line.delivers_prompt() {
                        sender.as_ref().and_then(|sender| sender.collaboration.clone())
                    } else { collaboration_v2::current().or_else(|| rt.stdio_launch_permit.clone()) };
                    let delivery = Delivery { line, sender, privacy: crate::data_privacy::remote_ticket(), collaboration };
                    let prompts = delivery.line.delivers_prompt();
                    let refused = match rt.stdio_writer.as_ref() {
                        Some(writer) => match writer.try_send(delivery) {
                            Ok(()) => {
                                if let Engine::CodexStdio(engine) = &mut rt.engine { if prompts { engine.prompt_queued(); } }
                                None
                            }
                            Err(std::sync::mpsc::TrySendError::Full(delivery) | std::sync::mpsc::TrySendError::Disconnected(delivery)) => Some(delivery),
                        },
                        None => Some(delivery),
                    };
                    if let Some(delivery) = refused {
                        if let Engine::CodexStdio(engine) = &mut rt.engine { engine.withdraw(&delivery.line); }
                        bail!("Codex writer queue unavailable; input will not be replayed");
                    }
                }
                StdioAction::ThreadReady(id) => {
                    // Startup authority fences only startup. Every prompt and
                    // decision owns its own permit; later local work stays local.
                    rt.stdio_launch_permit = None;
                    let Engine::CodexStdio(engine) = &rt.engine else { bail!("Codex owner was replaced") };
                    let identity = compaction::Identity::Stdio { launch: engine.launch.clone(), epoch: rt.child.as_ref().context("Codex child missing")?.epoch };
                    // A resumed thread keeps the identity it was indexed under.
                    let tab = tab_of_thread(&rt.session_id, &rt.tab_id, &id)?;
                    let scope = CompactionScope { session_id: rt.session_id.clone(), tab_id: rt.tab_id.clone(), provider: "codex".into(), thread_id: id, conversation_id: tab.follow.conversation, subagent_id: None };
                    rt.stdio_compaction = Some(self.bind_compaction_locked(rt, scope, identity)?);
                }
                StdioAction::Lifecycle(observation) => {
                    let token = rt.stdio_compaction.clone().context("Codex lifecycle arrived before binding")?;
                    let generation = token.generation();
                    let evidence = match observation {
                        Observation::ItemStarted { turn_id, item_id } => CompactionObservation::ItemStarted { generation, turn_id, item_id },
                        Observation::ItemCompleted { turn_id, item_id } => CompactionObservation::ItemCompleted { generation, turn_id, item_id },
                        Observation::TurnError { turn_id, will_retry } => CompactionObservation::TurnError { generation, turn_id, will_retry },
                        Observation::TurnEnded { turn_id, outcome } => CompactionObservation::TurnEnded { generation, turn_id, outcome: match outcome { TurnOutcome::Completed => CompactionTurnEnd::Completed, TurnOutcome::Failed => CompactionTurnEnd::Failed, TurnOutcome::Interrupted => CompactionTurnEnd::Interrupted } },
                        _ => bail!("Invalid Codex lifecycle observation"),
                    };
                    let confirmed = matches!(evidence, CompactionObservation::ItemStarted { .. });
                    self.publish_compaction_locked(rt, &token, evidence, confirmed)?;
                }
                StdioAction::Emit(mut payload) => {
                    if let Payload::TurnStarted { prompt_seq, .. } = &mut payload {
                        // One Codex began by itself answers no message.
                        *prompt_seq = rt.stdio_followups.active.take_if(|(_, accepted)| *accepted).map(|(seq, _)| seq);
                        rt.stdio_followups.last_assistant_text = None;
                    }
                    if let Payload::AssistantText { ref text, .. } = payload {
                        if !text.trim().is_empty() {
                            rt.stdio_followups.last_assistant_text = Some(text.clone());
                        }
                    }
                    // A bot's session (PRO-478): native Codex runs no hooks, so its approval
                    // requests are where the bot's gate meets its calls. The card says why it
                    // asks; one the gate refuses is shown with the reason and denied at once.
                    let mut settled = None;
                    if let Payload::PermissionRequested { request_id, tool_name, input, cwd, reason, .. } = &mut payload {
                        let gate = crate::bots::builtins::approval_gate(rt.bot_builtin.as_ref(), rt.acting_bot.as_deref(), tool_name, input, cwd.as_deref());
                        // One nobody is there to answer, in a built-in's run, is answered here too.
                        let answer = crate::bots::builtins::settled(rt.bot_builtin.as_ref(), &gate, tool_name, input, cwd.as_deref());
                        match (answer, gate) {
                            (Some((true, _)), _) => settled = Some((request_id.clone(), "allow")),
                            (Some((false, why)), _) => {
                                log::info!("bot session {}/{}: {why}", rt.session_id, rt.tab_id);
                                *reason = Some(why);
                                settled = Some((request_id.clone(), "deny"));
                            }
                            (None, crate::bots::access::Gate::Ask(why)) => *reason = Some(why),
                            (None, _) => {}
                        }
                    }
                    let turn_end = matches!(payload, Payload::TurnCompleted { .. });
                    let turn_done = if rt.turn_open {
                        if let Payload::TurnCompleted { status, ref final_text, ref detail, auth_failed, .. } = payload {
                            let last_text = rt.stdio_followups.last_assistant_text.take();
                            let final_text = final_text.clone().filter(|s| !s.trim().is_empty()).or(last_text);
                            Some(CodexTurnCompletion {
                                session: rt.session_id.clone(),
                                tab: rt.tab_id.clone(),
                                status,
                                final_text,
                                detail: detail.clone(),
                                auth_failed: auth_failed || rt.signed_out_in_turn,
                                generation: rt.turn_generation,
                            })
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    self.apply(rt, payload, None);
                    if let Some(done) = turn_done {
                        completed = Some(done);
                    }
                    if let Some((request, answer)) = settled {
                        let Engine::CodexStdio(engine) = &mut rt.engine else { bail!("Codex owner was replaced") };
                        let actions = engine.answer(&request, answer)?;
                        self.apply_codex_actions_with_approval(rt, actions, None)?;
                    }
                    // A refused sign-in: the next turn starts Codex again on the
                    // login there is then. So does an organization route that went
                    // during the turn (PRO-310), and nothing queued behind the turn
                    // reaches this connection.
                    if turn_end && !rt.turn_open && rt.recovery == Some(RecoveryKind::SignedOut) {
                        self.retire_codex_stdio_later(rt);
                    } else if turn_end && !rt.turn_open && rt.route_switch_after_turn && self.route_switch_now(rt).is_some() {
                        self.retire_off_route(rt);
                    }
                }
                StdioAction::Accepted => {
                    if let Some((seq, acknowledged)) = rt.stdio_followups.active.as_mut() {
                        let seq = *seq;
                        if !std::mem::replace(acknowledged, true) {
                            self.publish(rt, Payload::PromptAbsorbed { prompt_seq: seq }, None);
                        }
                    }
                    if let Some((_, receipt)) = rt.stdio_receipt.take() { let _ = receipt.send(Ok(())); }
                }
                StdioAction::CompactEnded => {
                    rt.turn_open = false;
                    self.cancel_asks(rt);
                    self.set_status(rt, if rt.recovery.is_some() { TabStatus::Waiting } else { TabStatus::Idle });
                }
            }
        }
        if boundary && !rt.switching_route() { self.deliver_codex_followup(rt)?; }
        Ok(completed)
    }

    /// Notify automation observers after releasing the tab runtime lock so
    /// `with_automation_quiescent` can re-acquire it without deadlocking.
    fn notify_codex_turn_completed(&self, rt_arc: &Arc<Mutex<TabRuntime>>, done: CodexTurnCompletion) {
        let completion = AutomationCompletionGuard(rt_arc.clone());
        let CodexTurnCompletion { session, tab, status, final_text, detail, auth_failed, generation } = done;
        match status {
            TurnStatus::Ok if !auth_failed => {
                self.arm_pipeline_continuation(rt_arc, &session, &tab, generation);
                self.observer.automation_completed(&session, &tab, final_text, generation);
            }
            TurnStatus::Error => {
                rt_arc.lock().unwrap().asker.pipeline_continuation = None;
                let message = detail
                    .or(final_text)
                    .unwrap_or_else(|| "The automation turn failed.".to_string());
                self.observer.automation_failed(&session, &tab, &message);
            }
            TurnStatus::Aborted => {
                rt_arc.lock().unwrap().asker.pipeline_continuation = None;
                let message = match (detail, final_text) {
                    (Some(detail), _) => detail,
                    (None, Some(text)) => format!("The automation turn was interrupted. {text}"),
                    (None, None) => "The automation turn was interrupted.".to_string(),
                };
                self.observer.automation_failed(&session, &tab, &message);
            }
            TurnStatus::Ok => {
                rt_arc.lock().unwrap().asker.pipeline_continuation = None;
                let message = detail
                    .or(final_text)
                    .unwrap_or_else(|| RecoveryKind::SignedOut.message().to_string());
                self.observer.automation_failed(&session, &tab, &message);
            }
        }
        drop(completion);
    }

    /// `stderr`: what Codex wrote there before its thread was ready, which
    /// says why better than a closed pipe does.
    fn codex_stdio_failed(&self, rt: &mut TabRuntime, error: &anyhow::Error, stderr: Option<&str>) {
        // Before its thread is ready nothing has worked yet: what Codex said
        // is shown, and a refused sign-in is said as one (#667).
        let starting = matches!(&rt.engine, Engine::CodexStdio(engine) if !engine.ready);
        let said = format!("{error:#}");
        let exit = starting.then(|| recovery::EarlyExit::said(&match stderr {
            Some(stderr) if !stderr.trim().is_empty() => format!("{said}\n{stderr}"),
            _ => said.clone(),
        }));
        // A closed pipe and the write it broke both report one failure; only
        // the stderr read at the close can say more: a refused sign-in.
        if matches!(&rt.engine, Engine::CodexStdio(engine) if engine.failed()) && !exit.as_ref().is_some_and(|exit| exit.sign_in_refused) { return; }
        let unaccepted = matches!(&rt.engine, Engine::CodexStdio(engine) if engine.unaccepted());
        // Or it ended between the send and the write.
        let never_written = !starting && matches!(&rt.engine, Engine::CodexStdio(engine) if engine.never_written());
        let not_started = never_written || error.is::<NotStarted>();
        // Never sent, so it can be offered again without a doubt.
        if let Some((seq, _)) = rt.stdio_followups.active.take_if(|(_, accepted)| not_started && !*accepted) {
            self.publish(rt, Payload::PromptWithdrawn { prompt_seq: seq, unconfirmed: false }, None);
        }
        let manual = matches!(&rt.engine, Engine::CodexStdio(engine) if engine.is_manual_compact());
        let idle = !starting && !manual && !rt.turn_open && rt.pending.is_empty();
        self.withdraw_codex_followups(rt);
        rt.stdio_writer = None;
        rt.stdio_authority = None;
        if let Engine::CodexStdio(engine) = &mut rt.engine { engine.fail(); }
        self.codex_stdio_unfinished(rt);
        self.cancel_asks(rt);
        self.codex_stdio_loss(rt, CompactionLoss::Disconnected);
        // One that had started is ended by the app, so the next message starts
        // Codex again on the same thread, with no Stop in between.
        if !starting { self.let_go_codex_stdio_later(rt); }
        // Nothing was asked of it, so nothing was lost.
        if idle {
            log::info!("[{}] an idle Codex connection ended: {said}", rt.key());
            return;
        }
        if let Some((_, receipt)) = rt.stdio_receipt.take() {
            let _ = receipt.send(Err(format!("The new session opened, but Codex did not acknowledge its continuation prompt; delivery is unconfirmed: {}. The prepared prompt is retained.", said.trim_end_matches('.'))));
        }
        match exit {
            Some(exit) if exit.sign_in_refused && rt.turn_open => self.fail_open_turn(rt, &exit),
            Some(exit) if exit.sign_in_refused => {
                self.apply(rt, Payload::Error { message: RecoveryKind::SignedOut.message().into(), fatal: false, detail: exit.detail }, None);
                self.sign_in_refused(rt);
                self.needs_recovery(rt, RecoveryKind::SignedOut, crate::recovery_log::Source::SignIn);
            }
            exit if not_started && rt.turn_open => {
                let message = if never_written { format!("Codex's connection ended before your message was written to it, so it was not sent: {}.", said.trim_end_matches('.')) } else { said };
                self.apply(rt, Payload::Error { message, fatal: false, detail: exit.and_then(|exit| exit.detail) }, None);
                self.close_open_turn(rt, TurnStatus::Aborted, None);
                self.needs_recovery(rt, RecoveryKind::Unsent, crate::recovery_log::Source::Unsent);
            }
            // No acknowledgement arrived. Keep the prompt available, but
            // do not infer non-delivery from a lost response or replay it.
            exit if unaccepted && rt.turn_open => {
                let detail = exit.and_then(|exit| exit.detail).or_else(|| recovery::detail(&said));
                self.apply(rt, Payload::Error { message: format!("Codex did not acknowledge this prompt; delivery is unconfirmed: {}", said.trim_end_matches('.')), fatal: false, detail }, None);
                self.close_open_turn(rt, TurnStatus::Aborted, None);
                self.needs_recovery(rt, RecoveryKind::DeliveryUnconfirmed, crate::recovery_log::Source::Delivery);
            }
            // The turn ends as any does that lost its connection, and what
            // goes on by itself after one goes on after this one.
            exit if rt.turn_open && !manual => {
                let detail = exit.and_then(|exit| exit.detail).or_else(|| recovery::detail(&said));
                let duration_ms = rt.turn_started_at.map(|at| at.elapsed().as_millis() as u64);
                self.apply(rt, Payload::TurnCompleted { status: TurnStatus::Error, final_text: Some(RecoveryKind::Disconnected.message().into()), usage: None, duration_ms, head: None, auth_failed: false, detail }, None);
            }
            exit => {
                if manual { rt.turn_open = false; }
                let message = format!("Codex's connection was lost: {}. Your next message starts it again; nothing is sent twice.", said.trim_end_matches('.'));
                self.apply(rt, Payload::Error { message, fatal: false, detail: exit.and_then(|exit| exit.detail) }, None);
                if rt.recovery != Some(RecoveryKind::Disconnected) { self.needs_recovery(rt, RecoveryKind::Disconnected, crate::recovery_log::Source::Connection); }
            }
        }
    }

    /// What Codex streamed of a reply it never finished stays in the chat when
    /// the connection, not Codex, ends its turn. The reader already saw it
    /// arrive, so it is only recorded: it changes no status.
    fn codex_stdio_unfinished(&self, rt: &mut TabRuntime) {
        let Engine::CodexStdio(engine) = &mut rt.engine else { return };
        for payload in engine.unfinished() { self.publish(rt, payload, None); }
    }

    fn codex_stdio_loss(&self, rt: &mut TabRuntime, reason: CompactionLoss) {
        if let Engine::CodexStdio(engine) = &mut rt.engine {
            if engine.lifecycle_lost { return; }
            engine.lifecycle_lost = true;
        }
        if let Some(token) = rt.stdio_compaction.clone() {
            let observation = CompactionObservation::ContinuityLost { generation: token.generation(), reason };
            if let Err(error) = self.publish_compaction_locked(rt, &token, observation, false) { log::warn!("Codex compaction loss: {error:#}"); }
        }
    }

    /// End the tab's Codex for a stop. One that comes while the app lets go of
    /// a connection that is over ([`Self::retire_codex_stdio`]) waits for that
    /// instead of being refused: both end the same Codex. `false` where the app
    /// had ended it by then. A move off an organization route (PRO-310) goes on
    /// with what it carries, so a stop of one is refused as ever.
    pub(super) fn stop_codex_stdio(&self, rt_arc: &Arc<Mutex<TabRuntime>>, keep_unread: bool) -> Result<bool> {
        #[cfg(test)]
        tests::before_stop();
        let deadline = Instant::now() + RESTART_WAIT;
        loop {
            {
                let rt = rt_arc.lock().unwrap();
                let Engine::CodexStdio(engine) = &rt.engine else { return Ok(false) };
                let by_app = rt.stop_in_flight && retiring(&rt, &engine.launch) && rt.route_notice.is_none();
                // Under the lock it was looked at with: the app may begin at any moment.
                if !by_app || Instant::now() >= deadline { return self.end_codex_stdio_held(rt_arc, rt, keep_unread, false).map(|()| true); }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// A turn ended refused for its sign-in, and the tab still has the
    /// connection it ran on: that connection is let go between turns
    /// ([`Self::retire_codex_stdio`]), off this thread, which is the reader
    /// the exit is drained by. Until then the tab is busy to the cloud
    /// mailbox, so what was queued behind the turn waits for a new one.
    pub(super) fn retire_codex_stdio_later(&self, rt: &mut TabRuntime) {
        let Engine::CodexStdio(engine) = &rt.engine else { return };
        if engine.exited || engine.blocked || rt.stopping || retiring(rt, &engine.launch) { return; }
        self.let_go_codex_stdio_later(rt);
    }

    /// [`Self::retire_codex_stdio_later`] for a connection that takes no more
    /// prompts either.
    fn let_go_codex_stdio_later(&self, rt: &mut TabRuntime) {
        let Engine::CodexStdio(engine) = &rt.engine else { return };
        if rt.stopping || retiring(rt, &engine.launch) { return; }
        let launch = engine.launch.clone();
        rt.stdio_retiring = Some(launch.clone());
        let (manager, runtime) = (self.clone(), rt.me.clone());
        let spawned = std::thread::Builder::new().name("codex-stdio-retire".into()).spawn(move || {
            if let Some(rt_arc) = runtime.upgrade() { manager.retire_codex_stdio(&rt_arc, &launch); }
        });
        if let Err(error) = spawned {
            rt.stdio_retiring = None;
            log::warn!("[{}] keep a Codex connection that is over: {error}", rt.key());
        }
    }

    /// Codex's app server reads its credential when it starts and never
    /// again: after a turn refused for its sign-in, a sign-in given since
    /// (a new grant in a cloud workspace, a login on a Mac) would not reach
    /// it, and every later turn would be refused too (#644). So the
    /// connection is stopped between turns, as for a new permission mode,
    /// and the next message starts Codex again on the same thread with the
    /// credential there then. Nothing is replayed, and the tab keeps showing
    /// the refusal until that message. The tab is fenced meanwhile: a prompt
    /// sent to it waits and then starts the new connection. One that got in
    /// before the fence keeps this connection, and its turn's end decides
    /// again.
    fn retire_codex_stdio(&self, rt_arc: &Arc<Mutex<TabRuntime>>, launch: &Arc<()>) {
        use crate::issue_pipeline::admission::{fence, Kind, Scope};
        let (session, tab) = { let rt = rt_arc.lock().unwrap(); (rt.session_id.clone(), rt.tab_id.clone()) };
        let fenced = fence(Kind::Hold, [Scope::Tab(session.clone(), tab.clone())]);
        let forget = |rt: &mut TabRuntime| if retiring(rt, launch) { rt.stdio_retiring = None; };
        let between_turns = {
            let mut rt = rt_arc.lock().unwrap();
            let between_turns = retiring(&rt, launch) && same_launch(&rt, launch) && !rt.turn_open && rt.pending.is_empty() && !rt.stopping && !rt.stop_in_flight;
            if !between_turns { forget(&mut rt); }
            between_turns
        };
        if !between_turns {
            // A switch off an organization route (PRO-310) waits for the turn
            // that got in first, and moves at its end.
            let mut rt = rt_arc.lock().unwrap();
            if rt.route_notice.is_some() && rt.turn_open { rt.route_switch_after_turn = true; }
            self.route_switch_done(&mut rt, RouteAction::Retire, false);
            return;
        }
        // A move off an organization route (PRO-310) keeps what was queued
        // behind the last turn: it goes to the new connection, once, rather
        // than being withdrawn with this one.
        let carried = {
            let mut rt = rt_arc.lock().unwrap();
            if rt.route_notice.is_some() {
                (std::mem::take(&mut rt.queued), std::mem::take(&mut rt.stdio_followups.authorities))
            } else {
                Default::default()
            }
        };
        #[cfg(test)]
        tests::before_retire();
        let retired = self.end_codex_stdio(rt_arc, false, true);
        let status = {
            let mut rt = rt_arc.lock().unwrap();
            forget(&mut rt);
            let (queued, authorities) = carried;
            // Announced only once what was carried reached the new login.
            let mut moved = retired.is_ok();
            if !queued.is_empty() {
                rt.queued = queued;
                rt.stdio_followups.authorities = authorities;
                if retired.is_err() {
                    self.withdraw_codex_followups(&mut rt);
                } else if rt.route_sign_in {
                    // "Sign in to continue": Codex has no login to start on.
                    // What was queued waits, held, as it does for Claude Code.
                    self.hold_codex_followups(&mut rt);
                } else if let Err(error) = self.deliver_carried_followup(&mut rt, rt_arc) {
                    log::warn!("[{}] send what was queued to the new Codex connection: {error:#}", key_of(&session, &tab));
                    self.withdraw_codex_followups(&mut rt);
                    moved = false;
                }
            }
            // A refused sign-in's retire (no move off a route): the held
            // queue, which waited on a mark its end cleared, looks again. A
            // move decides that itself, keeping it held for a sign-in.
            let routed = rt.route_notice.is_some();
            self.route_switch_done(&mut rt, RouteAction::Retire, moved);
            if !routed { self.schedule_held(&rt); }
            rt.status
        };
        drop(fenced);
        match retired {
            // Its status is the same, but nothing runs behind it now: told
            // again, so what waited on the connection (a queued cloud
            // message) looks again.
            Ok(()) => self.sink.emit("tab_status", &TabStatusEvent { session_id: session, tab_id: tab, status }),
            Err(error) => log::warn!("[{}] let go of a Codex connection that is over: {error:#}", key_of(&session, &tab)),
        }
    }

    /// `retire`: the connection of a refused turn, let go with the tab left
    /// as it is, still showing the refusal.
    fn end_codex_stdio(&self, rt_arc: &Arc<Mutex<TabRuntime>>, keep_unread: bool, retire: bool) -> Result<()> {
        self.end_codex_stdio_held(rt_arc, rt_arc.lock().unwrap(), keep_unread, retire)
    }

    /// [`Self::end_codex_stdio`] of the tab held as `rt`, which is let go.
    fn end_codex_stdio_held(&self, rt_arc: &Arc<Mutex<TabRuntime>>, rt: std::sync::MutexGuard<'_, TabRuntime>, keep_unread: bool, retire: bool) -> Result<()> {
        let (launch, unconfirmed) = {
            let mut rt = rt;
            anyhow::ensure!(!rt.stop_in_flight, "Stop is already in progress");
            // Stopped before acknowledgement: delivery is uncertain, not
            // proof the prompt was never received. Decided now: the reader's
            // drain closes the turn before the exit below is confirmed.
            let turn_open = rt.turn_open;
            let Engine::CodexStdio(engine) = &mut rt.engine else { bail!("Codex owner changed") };
            let unconfirmed = turn_open && !engine.is_manual_compact() && engine.unaccepted();
            engine.exited = true;
            let launch = engine.launch.clone();
            rt.stop_in_flight = true; rt.stopping = true;
            rt.clear_route_mark();
            self.withdraw_codex_followups(&mut rt);
            rt.stdio_writer = None;
            self.codex_stdio_loss(&mut rt, CompactionLoss::Exited);
            (launch, unconfirmed)
        };
        let deadline = Instant::now() + RESTART_WAIT;
        let mut signalled = None;
        loop {
            let (starting, child) = {
                let rt = rt_arc.lock().unwrap();
                anyhow::ensure!(same_launch(&rt, &launch), "Codex cleanup owner changed; exit cannot be certified");
                (rt.stdio_starting, rt.child.clone())
            };
            if let Some(child) = &child {
                if signalled != Some(child.epoch) {
                    // Target the retained child, including on retry after Host
                    // removed its leader. A tab-name lookup is not a witness.
                    child.end();
                    signalled = Some(child.epoch);
                }
            }
            if !starting && child.as_ref().is_none_or(|child| child.terminal_receipt().is_some() && !crate::harness::host::group_or_process_alive(child.pid)) {
                break;
            }
            if Instant::now() >= deadline {
                rt_arc.lock().unwrap().stop_in_flight = false;
                bail!("Experimental Codex startup, readers or processes have not exited. Retry Stop; exact ownership and history were retained.");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut rt = rt_arc.lock().unwrap();
        self.cancel_asks(&mut rt);
        let manual = matches!(&rt.engine, Engine::CodexStdio(e) if e.is_manual_compact());
        if let Some((_, receipt)) = rt.stdio_receipt.take() {
            let _ = receipt.send(Err("The new session was stopped before Codex acknowledged its continuation prompt; delivery is unconfirmed. The prepared prompt is retained.".into()));
        }
        if manual { rt.turn_open = false; }
        else { self.close_open_turn(&mut rt, TurnStatus::Aborted, None); }
        rt.child = None; rt.child_pid = None; rt.stdio_compaction = None; rt.stdio_authority = None;
        self.note_child(&rt);
        crate::cloud_grants::forget_launch(&rt.key());
        rt.engine = Engine::None;
        rt.stop_in_flight = false; rt.stopping = false;
        if retiring(&rt, &launch) { rt.stdio_retiring = None; }
        if unconfirmed { self.needs_recovery(&mut rt, RecoveryKind::DeliveryUnconfirmed, crate::recovery_log::Source::Delivery); }
        else if !retire && !(keep_unread && rt.status == TabStatus::Completed) { self.set_stopped_status(&mut rt); }
        Ok(())
    }

    /// A connection that ended on its own (a failed start, a closed pipe)
    /// with nothing left running is let go here, so the next send, "Resend
    /// last prompt" among them, starts or resumes afresh without a Stop. A
    /// child still alive keeps its engine until Stop confirms its exit.
    fn reclaim_ended_codex_stdio(&self, rt: &mut TabRuntime) {
        let ended = matches!(&rt.engine, Engine::CodexStdio(e) if e.exited || e.blocked);
        let gone = rt.child.as_ref().is_none_or(|child| child.terminal_receipt().is_some() && !crate::harness::host::group_or_process_alive(child.pid));
        if !ended || !gone || rt.stdio_starting || rt.stopping { return; }
        rt.stdio_writer = None; rt.stdio_receipt = None; rt.stdio_authority = None; rt.stdio_compaction = None;
        rt.child = None; rt.child_pid = None;
        self.note_child(rt);
        rt.engine = Engine::None;
    }
}

/// What an experimental tab's history means when it is opened with no
/// connection: missing acknowledgement is uncertain delivery, including
/// legacy native logs that predate the explicit queued/withdrawn events.
pub(super) fn recovery_on_open(tab: &TabEntry, log: &Path, kind: RecoveryKind) -> RecoveryKind {
    if kind != RecoveryKind::Disconnected { return kind; }
    // A later pending follow-up must not hide an acknowledged turn that
    // crashed. Legacy native logs without acknowledgement still use the
    // unsent-prompt check below.
    if let Ok(mut tail) = crate::summaries::TailLines::open_unbounded(log) {
        while let Ok(Some(line)) = tail.next_line() {
            let relevant = line.contains("\"prompt_absorbed\"")
                || line.contains("\"turn_started\"")
                || line.contains("\"turn_completed\"")
                || line.contains("\"conversation\"")
                || line.contains("\"user_message\"")
                || line.contains("\"status\"");
            if !relevant {
                continue;
            }
            let Ok(event) = serde_json::from_str::<AgentEvent>(&line) else {
                continue;
            };
            if event.subagent.is_some() {
                continue;
            }
            match &event.payload {
                Payload::PromptAbsorbed { .. } | Payload::TurnStarted { .. } => return kind,
                Payload::TurnCompleted { .. } | Payload::Conversation { .. }
                | Payload::UserMessage { queued: false, .. } => break,
                Payload::Status { text, .. } if text == recovery::SESSION_CLOSED_MESSAGE => break,
                _ => {}
            }
        }
    }
    if unsent::said_in(log, tab.follow.conversation.as_deref()).since.is_empty() { kind } else { RecoveryKind::DeliveryUnconfirmed }
}

/// A phone's or a share's prompt, as `type_prompt` holds a PTY one: what the
/// sender may give is decided again when its frame is written, and a prompt
/// refused there is withdrawn with nothing of it sent.
#[derive(Clone)]
pub(super) struct Authority {
    session: String,
    tab: String,
    /// The user message it was published as; none for a manual compaction.
    seq: Option<u64>,
    privacy: Option<crate::data_privacy::Ticket>,
    collaboration: Option<CollaborationPermit>,
    mobile: Option<crate::local_runtime::mobile::WritePermit>,
    shared: Option<crate::local_sharing::WritePermit>,
    portfolio_manager: bool,
}

/// What `type_prompt` asks of a share and of a phone before it types, with
/// the sharing mutex held and the tab's runtime not: the share's own
/// admission and a mode it allows, and the phone's mode unchanged. The
/// guards are taken by the caller.
fn admit_codex_prompt(sender: &Authority, sharing: Option<&mut crate::local_sharing::Sharing>,
    owner: &mut Option<Arc<crate::local_runtime::Attachment>>) -> Result<()> {
    if let Some(connection) = &sender.shared {
        let share = sharing.and_then(|sharing| sharing.sessions.get_mut(&sender.session)).context("Sharing ended before prompt delivery.")?;
        share.admit_at_writer(connection, &sender.tab, chrono::Utc::now().timestamp_millis())?;
        *owner = share.owner.as_ref().map(|owner| owner.attachment.clone());
        let entry = index::get(&sender.session)?;
        let tab = entry.tab(&sender.tab).context("Tab closed before prompt delivery.")?;
        anyhow::ensure!(settings::allowed_while_shared(&tab.permission_mode), "The shared tab changed before prompt delivery.");
    }
    if let Some(permit) = &sender.mobile { permit.check_mode(&sender.session, &sender.tab)?; }
    Ok(())
}

/// What was typed, without the effective-user line a phone's prompt starts with.
fn typed_request(agent: &str) -> &str {
    agent.strip_prefix("[TerminalX Effective User v1] ").and_then(|attributed| attributed.split_once('\n')).map_or(agent, |(_, request)| request)
}

/// `startup_stderr` holds, in memory only, the same bounded startup stderr
/// the diagnostics keep: why a Codex that never got ready exited (#667).
struct StdioSink { manager: SessionManager, rt: Arc<Mutex<TabRuntime>>, launch: Arc<()>, startup_stderr_bytes: Mutex<usize>, startup_stderr: Mutex<String> }
impl StdioSink {
    fn current(&self, rt: &TabRuntime) -> bool { same_launch(rt, &self.launch) }
    fn startup_stderr(&self) -> String { self.startup_stderr.lock().unwrap().clone() }
}
impl Sink for StdioSink {
    fn stdout_line(&self, line: String) {
        #[cfg(test)]
        tests::before_line(&line);
        let notification = {
            let mut rt = self.rt.lock().unwrap();
            if !self.current(&rt) { return; }
            // Every frame from Codex is the agent heard from, as every line is
            // for the other headless engines (`on_line`). Without it the
            // watcher counted silence from the send, and a turn working for
            // over five minutes was called stalled at each of its looks (#815).
            rt.last_activity = Instant::now();
            let Engine::CodexStdio(engine) = &mut rt.engine else { return };
            let actions = engine.handle(&line);
            // The watcher judges this transport by events, not a PTY pane. Renew
            // its silence clock on current-launch output, even when a frame has
            // no visible chat action, and withdraw only a watcher-raised stall.
            rt.last_activity = Instant::now();
            self.manager.stall_disproved(&mut rt);
            let was_open = rt.turn_open;
            let generation = rt.turn_generation;
            let (session, tab) = (rt.session_id.clone(), rt.tab_id.clone());
            match actions.and_then(|actions| self.manager.apply_codex_actions_observing(&mut rt, actions, None)) {
                Ok(done) => {
                    if done.is_some() && !rt.turn_open {
                        rt.automation_completions_in_flight += 1;
                        done
                    } else {
                        None
                    }
                }
                Err(error) => {
                    self.manager.codex_stdio_failed(&mut rt, &error, None);
                    if was_open && !rt.turn_open {
                        rt.automation_completions_in_flight += 1;
                        Some(CodexTurnCompletion {
                            session,
                            tab,
                            status: TurnStatus::Error,
                            final_text: None,
                            detail: Some(format!("{error:#}")),
                            auth_failed: false,
                            generation,
                        })
                    } else {
                        None
                    }
                }
            }
        };
        if let Some(done) = notification {
            self.manager.notify_codex_turn_completed(&self.rt, done);
        }
    }
    fn stderr_line(&self, line: String) {
        let rt = self.rt.lock().unwrap();
        if !self.current(&rt) || !matches!(&rt.engine, Engine::CodexStdio(engine) if !engine.ready) { return; }
        // Retain at most 4 KiB of startup stderr per launch, in the tab's
        // existing private diagnostics only. Once the thread is ready, model
        // work has begun and stderr is not captured. It never drives status.
        let mut used = self.startup_stderr_bytes.lock().unwrap();
        let remaining = 4096usize.saturating_sub(*used);
        if remaining == 0 { return; }
        let mut end = line.len().min(remaining);
        while !line.is_char_boundary(end) { end -= 1; }
        *used += end.max(1);
        let mut kept = self.startup_stderr.lock().unwrap();
        kept.push_str(&line[..end]);
        kept.push('\n');
        recovery::diagnose_codex_stdio(&rt.diagnostics_path(), serde_json::json!({
            "stage": "startup_stderr", "text": &line[..end], "truncated": end < line.len(),
        }));
    }
    fn stdout_closed(&self, _end: crate::harness::host::ReaderEnd) {
        #[cfg(test)]
        tests::before_end();
        let notification = {
            let mut rt = self.rt.lock().unwrap();
            if !self.current(&rt) { return; }
            if let Engine::CodexStdio(engine) = &mut rt.engine { engine.read_out(); }
            rt.stdio_writer = None;
            self.manager.codex_stdio_loss(&mut rt, CompactionLoss::Disconnected);
            if !rt.stopping {
                let was_open = rt.turn_open;
                let starting = matches!(&rt.engine, Engine::CodexStdio(engine) if !engine.ready);
                let generation = rt.turn_generation;
                let (session, tab) = (rt.session_id.clone(), rt.tab_id.clone());
                let stderr = self.startup_stderr();
                let detail = if starting && !stderr.trim().is_empty() {
                    recovery::EarlyExit::said(&format!("Codex output connection closed\n{stderr}"))
                        .detail
                        .unwrap_or_else(|| "Codex output connection closed".to_string())
                } else {
                    "Codex output connection closed".to_string()
                };
                self.manager.codex_stdio_failed(&mut rt, &anyhow!("Codex output connection closed"), Some(&stderr));
                if was_open && !rt.turn_open {
                    rt.automation_completions_in_flight += 1;
                    Some(CodexTurnCompletion {
                        session,
                        tab,
                        status: TurnStatus::Error,
                        final_text: None,
                        detail: Some(detail),
                        auth_failed: false,
                        generation,
                    })
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(done) = notification {
            self.manager.notify_codex_turn_completed(&self.rt, done);
        }
    }
    fn exited(&self, pid: u32, code: Option<i32>) {
        #[cfg(test)]
        tests::before_end();
        let mut rt = self.rt.lock().unwrap();
        if !self.current(&rt) || rt.child_pid != Some(pid) { return; }
        recovery::diagnose_codex_stdio(&rt.diagnostics_path(), serde_json::json!({
            "stage": "exit", "code": code, "stop_requested": rt.stopping,
        }));
        let Engine::CodexStdio(engine) = &mut rt.engine else { return };
        engine.leave();
        let unread = engine.unread();
        rt.stdio_writer = None;
        // Told once its last lines are read, which may still say how it went.
        if !unread { self.manager.codex_stdio_loss(&mut rt, CompactionLoss::Exited); }
    }
    fn drained(&self, receipt: &TerminalReceipt) {
        let notification = {
            let mut rt = self.rt.lock().unwrap();
            if !self.current(&rt) || !rt.child.as_ref().is_some_and(|c| c.pid == receipt.pid && c.epoch == receipt.epoch) { return; }
            rt.stdio_writer = None;
            self.manager.codex_stdio_loss(&mut rt, CompactionLoss::Exited);
            rt.compaction.stdio_drained(&self.launch, receipt.epoch);
            let manual = matches!(&rt.engine, Engine::CodexStdio(e) if e.is_manual_compact());
            let starting = matches!(&rt.engine, Engine::CodexStdio(e) if !e.ready);
            let was_open = rt.turn_open;
            let stopping = rt.stopping;
            let generation = rt.turn_generation;
            let (session, tab) = (rt.session_id.clone(), rt.tab_id.clone());
            rt.stdio_compaction = None;
            self.manager.codex_stdio_unfinished(&mut rt);
            // Reader drain is not process-group extinction. Keep the engine and
            // exact child/PID even on spontaneous exit, until Stop confirms both.
            self.manager.cancel_asks(&mut rt);
            let mut failure_detail: Option<String> = None;
            if manual { rt.turn_open = false; }
            // Every line of its stderr is in by now: a Codex that exited before
            // its thread was ready fails the turn with why (#667).
            else if rt.turn_open && starting && !stopping {
                let exit = recovery::EarlyExit::said(&self.startup_stderr());
                failure_detail = exit.detail.clone().or_else(|| Some("Codex exited before its thread was ready.".to_string()));
                self.manager.fail_open_turn(&mut rt, &exit);
            } else if rt.turn_open {
                failure_detail = Some("Codex exited before the automation turn completed.".to_string());
                self.manager.close_open_turn(&mut rt, TurnStatus::Aborted, None);
            }
            // A refused turn's connection, let go, leaves the refusal shown.
            // An idle one that ended leaves its last turn as unread as it was.
            let status = if rt.recovery.is_some() && (!stopping || retiring(&rt, &self.launch)) { TabStatus::Waiting }
                else if rt.status == TabStatus::Completed && (!stopping || retiring(&rt, &self.launch)) { TabStatus::Completed }
                else { TabStatus::Idle };
            self.manager.set_status(&mut rt, status);
            if was_open && !rt.turn_open && !manual && !stopping {
                rt.automation_completions_in_flight += 1;
                Some(CodexTurnCompletion {
                    session,
                    tab,
                    status: TurnStatus::Error,
                    final_text: None,
                    detail: failure_detail,
                    auth_failed: false,
                    generation,
                })
            } else {
                None
            }
        };
        if let Some(done) = notification {
            self.manager.notify_codex_turn_completed(&self.rt, done);
        }
    }
}

/// Whether the tab's Codex has exited, noticed or not.
fn codex_ended(rt: &TabRuntime) -> bool {
    matches!(&rt.engine, Engine::CodexStdio(engine) if engine.exited || rt.child.as_ref().is_some_and(|child| crate::harness::host::has_ended(child.pid)))
}

fn same_launch(rt: &TabRuntime, launch: &Arc<()>) -> bool {
    matches!(&rt.engine, Engine::CodexStdio(engine) if Arc::ptr_eq(&engine.launch, launch))
}

/// Whether `launch` is the connection being let go after a refused turn.
fn retiring(rt: &TabRuntime, launch: &Arc<()>) -> bool {
    rt.stdio_retiring.as_ref().is_some_and(|retiring| Arc::ptr_eq(retiring, launch))
}

/// A server's `-c` arguments go ahead of `app-server`: Codex reads options
/// only there.
pub(super) fn with_server(args: &mut Vec<String>, server: Vec<String>) {
    let at = args.iter().position(|arg| arg == "app-server").unwrap_or(args.len());
    args.splice(at..at, server);
}

#[cfg(test)]
#[path = "session_codex_stdio_tests.rs"]
mod tests;

#[cfg(test)]
mod recovery_on_open_tail_tests {
    use super::*;
    use crate::events::{SubagentRef, ToolResult};

    fn reference_recovery_on_open(tab: &TabEntry, log: &Path, kind: RecoveryKind) -> RecoveryKind {
        if kind != RecoveryKind::Disconnected {
            return kind;
        }
        let events: Vec<AgentEvent> = store::read_lines(log).unwrap_or_default();
        for event in events.iter().rev().filter(|event| event.subagent.is_none()) {
            match &event.payload {
                Payload::PromptAbsorbed { .. } | Payload::TurnStarted { .. } => return kind,
                Payload::TurnCompleted { .. }
                | Payload::Conversation { .. }
                | Payload::UserMessage { queued: false, .. } => break,
                Payload::Status { text, .. } if text == recovery::SESSION_CLOSED_MESSAGE => break,
                _ => {}
            }
        }
        if unsent::said_in(log, tab.follow.conversation.as_deref()).since.is_empty() {
            kind
        } else {
            RecoveryKind::DeliveryUnconfirmed
        }
    }

    fn event_line(seq: u64, subagent: Option<SubagentRef>, payload: Payload) -> String {
        serde_json::to_string(&AgentEvent {
            id: format!("ev-{seq}"),
            session_id: "s1".into(),
            tab_id: "t1".into(),
            harness: "codex".into(),
            seq,
            ts: "2027-01-01T00:00:00Z".into(),
            message_ts: None,
            prompt_request_id: None,
            subagent,
            payload,
        })
        .unwrap()
    }

    fn dummy_tab() -> TabEntry {
        serde_json::from_value(serde_json::json!({
            "id": "t1",
            "harness": "codex",
            "created": "2027-01-01T00:00:00Z"
        }))
        .unwrap()
    }

    #[test]
    fn recovery_on_open_tail_scan_matches_forward_scan_across_edge_cases() {
        let dir = tempfile::tempdir().unwrap();
        let tab = dummy_tab();
        let sub = || Some(SubagentRef { id: "sub-1".into(), label: None });
        let user_msg = |text: &str, queued: bool| Payload::UserMessage {
            text: text.into(),
            author: None,
            bot: None,
            images: Vec::new(),
            files: Vec::new(),
            baseline: None,
            queued,
            cwd: None,
        };

        let cases: Vec<(&str, Vec<String>)> = vec![
            ("empty", vec![]),
            ("unacknowledged_prompt", vec![event_line(1, None, user_msg("hello", false))]),
            (
                "turn_started_with_trailing_queued_followup",
                vec![
                    event_line(1, None, user_msg("first", false)),
                    event_line(2, None, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: Some(1), started_by: None, initiating_prompt: None }),
                    event_line(3, None, user_msg("queued followup", true)),
                    event_line(4, None, Payload::Status { text: "unrelated status".into(), handoff: None }),
                ],
            ),
            (
                "prompt_absorbed_after_unacked_user_message",
                vec![
                    event_line(1, None, user_msg("first", false)),
                    event_line(2, None, Payload::PromptAbsorbed { prompt_seq: 1 }),
                ],
            ),
            (
                "subagent_turn_started_must_not_mask_unacked_main_prompt",
                vec![
                    event_line(1, None, user_msg("unacked", false)),
                    event_line(2, sub(), Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: None, started_by: None, initiating_prompt: None }),
                ],
            ),
            (
                "session_closed_status_stops_before_earlier_turn_started",
                vec![
                    event_line(1, None, user_msg("first", false)),
                    event_line(2, None, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: Some(1), started_by: None, initiating_prompt: None }),
                    event_line(3, None, Payload::Status { text: recovery::SESSION_CLOSED_MESSAGE.into(), handoff: None }),
                    event_line(4, None, user_msg("second", true)),
                ],
            ),
            (
                "turn_completed_with_malformed_and_truncated_lines",
                vec![
                    event_line(1, None, user_msg("first", false)),
                    event_line(2, None, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: Some(1), started_by: None, initiating_prompt: None }),
                    event_line(3, None, Payload::TurnCompleted { status: TurnStatus::Ok, final_text: Some("done".into()), usage: None, duration_ms: None, head: None, auth_failed: false, detail: None }),
                    "{bad json".into(),
                    event_line(4, None, user_msg("queued after complete", true)),
                    "{\"truncated\":".into(),
                ],
            ),
        ];

        for (name, lines) in cases {
            let log = dir.path().join(format!("{name}.jsonl"));
            std::fs::write(&log, lines.join("\r\n")).unwrap();
            for kind in [RecoveryKind::Disconnected, RecoveryKind::Failed] {
                assert_eq!(
                    recovery_on_open(&tab, &log, kind),
                    reference_recovery_on_open(&tab, &log, kind),
                    "case {name} ({kind:?})"
                );
            }
        }

        // Multi-MB log with terminal TurnStarted near EOF.
        let big = dir.path().join("big.jsonl");
        let mut content = String::new();
        let pad = "a".repeat(4096);
        for seq in 1..=600u64 {
            content.push_str(&event_line(
                seq,
                None,
                Payload::ToolCallCompleted {
                    call_id: format!("c-{seq}"),
                    result: ToolResult { text: pad.clone(), ..Default::default() },
                },
            ));
            content.push('\n');
        }
        content.push_str(&event_line(601, None, user_msg("latest", false)));
        content.push('\n');
        content.push_str(&event_line(602, None, Payload::TurnStarted { model: None, provider_session_id: None, prompt_seq: Some(601), started_by: None, initiating_prompt: None }));
        content.push('\n');
        std::fs::write(&big, content).unwrap();
        assert_eq!(
            recovery_on_open(&tab, &big, RecoveryKind::Disconnected),
            reference_recovery_on_open(&tab, &big, RecoveryKind::Disconnected),
        );
    }
}
