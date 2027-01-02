//! Session index operations shared by the Tauri commands, the control socket
//! and the headless runtime: creating a session (and its worktree) and telling
//! listeners when sessions or workspaces go away.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::sink::EventSink;
use crate::store::index::{self, AutomationRef, IssueRef, SessionEntry, SessionKind, TabEntry, TabStatus};
use crate::store::projects;
use crate::{git, names, store};
use crate::issue_pipeline::admission;

type Result<T> = std::result::Result<T, String>;

/// Serialize name selection with creation/rename so two app requests cannot
/// claim the same name between checking it and saving the session index.
static WORKSPACE_NAMING: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

#[derive(Debug, thiserror::Error)]
pub(crate) enum WorkspaceError {
    #[error("{0}")]
    InvalidArguments(String),
    #[error("{0}")]
    Operation(String),
}

impl From<String> for WorkspaceError {
    fn from(message: String) -> Self {
        Self::Operation(message)
    }
}

fn err<E: std::fmt::Display>(e: E) -> String {
    format!("{e:#}")
}

pub(crate) const WORKSPACES_CHANGED_EVENT: &str = "workspaces_changed";
pub(crate) const SESSION_DELETED_EVENT: &str = "session_deleted";
/// A request to show, hide or toggle the desktop app's floating chat window,
/// from the command line. The desktop app listens; nothing else does.
pub(crate) const FLOATING_REQUEST_EVENT: &str = "floating_window_request";

/// Tell the frontend a workspace is gone: its sessions were removed outright,
/// so each goes out as a deletion rather than an update.
pub(crate) fn notify_workspace_deleted(sink: &dyn EventSink, project_path: &str, removed: &[SessionEntry]) {
    notify_sessions_deleted(sink, removed);
    sink.emit(WORKSPACES_CHANGED_EVENT, project_path);
}

/// Sessions that a workspace still on disk stops hosting: settling a worktree
/// keeps the session alive at the project root, so these go out as updates.
pub(crate) fn notify_workspace_settled(sink: &dyn EventSink, project_path: &str, moved: &[SessionEntry]) {
    for session in moved {
        sink.emit("session_updated", session);
    }
    sink.emit(WORKSPACES_CHANGED_EVENT, project_path);
}

pub(crate) fn notify_sessions_deleted(sink: &dyn EventSink, removed: &[SessionEntry]) {
    for session in removed {
        crate::remote_dev_proxy::session_closed(&session.id);
        sink.emit(SESSION_DELETED_EVENT, &session.id);
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTab {
    pub harness: String,
    #[serde(default)]
    pub transport: index::AgentTransport,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewSession {
    #[serde(default)]
    pub section_id: Option<String>,
    pub project_path: String,
    #[serde(default)]
    pub title: Option<String>,
    pub use_worktree: bool,
    #[serde(default)]
    pub base_ref: Option<String>,
    /// A requested worktree name (an issue slug); sanitised and made unique.
    #[serde(default)]
    pub worktree_name: Option<String>,
    /// An existing branch to check out in the new worktree, instead of a new branch.
    #[serde(default)]
    pub checkout_branch: Option<String>,
    /// A PR head, fetched by gh (including forks) into an isolated worktree.
    #[serde(default)]
    pub checkout_pr: Option<u64>,
    /// Explicit acknowledgement that a requested worktree should be skipped.
    #[serde(default)]
    pub on_main: bool,
    #[serde(default)]
    pub issue: Option<IssueRef>,
    #[serde(default)]
    pub automation: Option<AutomationRef>,
    /// An existing workspace to run in instead of a new worktree.
    #[serde(default)]
    pub cwd: Option<String>,
    /// The first agent conversation. Omitted when a checkout is opened directly.
    #[serde(default)]
    pub tab: Option<NewTab>,
    /// The session that starts this one (PRO-270), recorded on the entry.
    #[serde(default)]
    pub parent: Option<index::ParentRef>,
    /// Started with Orchestrate (PRO-337): a run this session leads waits for
    /// a person's Approve even where the project asks for none.
    #[serde(default)]
    pub orchestrate: bool,
}

/// A session started by an orchestration run's worker, or for a run's piece, has the
/// worker's limits from its first moment (`orchestration::guard`): what a worker may not
/// do itself it may not do through a session it starts.
fn inherit_run_limits(entry: &mut SessionEntry) {
    if crate::orchestration::guard::limited(entry) {
        entry.mark_run_worker();
    }
    // So does one started by a session that works for a bot: it works for
    // the bot too, held to its access (PRO-468).
    crate::bots::chat::inherit(entry);
}

pub(crate) fn validate_session_target(req: &NewSession) -> Result<()> {
    if let Some(tab) = &req.tab { validate_transport(tab)?; }
    if let Some(number) = req.checkout_pr {
        if number == 0 || !req.use_worktree || req.on_main || req.cwd.is_some() || req.checkout_branch.is_some() || req.base_ref.is_some() || req.tab.is_none() {
            return Err("Starting from a pull request requires a new worktree and an agent.".into());
        }
    }
    let requested_worktree = req.worktree_name.as_deref().is_some_and(|name| !name.trim().is_empty());
    if !req.use_worktree && requested_worktree && !req.on_main {
        return Err("A requested worktree can only be skipped when onMain is explicitly true.".into());
    }
    Ok(())
}

/// The rules alone, for a request that carries the preference itself: a cloud
/// workspace's `session.create` / `session.addTab` from the desktop.
pub(crate) fn native_codex(tab: &mut NewTab, background: bool) {
    let mode = index::permission_mode_or_default(tab.permission_mode.as_deref());
    if tab.harness == "codex" && !background && crate::harness::codex::stdio::Stdio::validate_mode(&mode).is_ok() {
        tab.transport = index::AgentTransport::ExperimentalCodexStdio;
    }
}

/// Phase 1 structured-default transport selector (PRO-606): new user Chat tabs
/// (Claude, Codex, ACP) route through `AgentTransport::StructuredStdio` by
/// default unless `Settings → Experimental → Legacy PTY agent mode` is on.
pub(crate) fn select_default_chat_transport(tab: &mut NewTab, background: bool) {
    if crate::structured_chat::vendor_cloud::is_vendor_cloud_harness(&tab.harness) {
        tab.transport = index::AgentTransport::StructuredStdio;
        return;
    }
    let experimental = &crate::store::settings::load_arc().experimental;
    if !background
        && tab.transport == index::AgentTransport::Pty
        && crate::structured_chat::should_use_structured_default(&tab.harness, experimental)
    {
        tab.transport = index::AgentTransport::StructuredStdio;
        return;
    }
    if experimental.native_codex {
        native_codex(tab, background);
    }
}

/// [`select_default_chat_transport`] for a session's first tab.
pub(crate) fn select_default_chat_transport_session(req: &mut NewSession) {
    let background = req.issue.is_some() || req.automation.is_some();
    if let Some(tab) = &mut req.tab {
        select_default_chat_transport(tab, background);
    }
}

/// Route non-PTY offered agents (such as Antigravity and other ACP providers)
/// through `AgentTransport::StructuredStdio` on entry points that otherwise
/// keep PTY defaults for Claude/Codex (`mobile`, `control`, `bots`, transfer),
/// falling back to [`native_codex`] when Settings → Experimental → Native Codex
/// is enabled.
pub(crate) fn select_non_pty_structured_or_native_codex(tab: &mut NewTab, background: bool) {
    if crate::structured_chat::vendor_cloud::is_vendor_cloud_harness(&tab.harness) {
        tab.transport = index::AgentTransport::StructuredStdio;
        return;
    }
    let experimental = &crate::store::settings::load_arc().experimental;
    if tab.transport == index::AgentTransport::Pty
        && crate::session::pty_first(&tab.harness).is_none()
        && !crate::harness::custom::is_custom(&tab.harness)
        && crate::structured_chat::should_use_structured_default(&tab.harness, experimental)
    {
        tab.transport = index::AgentTransport::StructuredStdio;
        return;
    }
    if experimental.native_codex {
        native_codex(tab, background);
    }
}

/// [`select_non_pty_structured_or_native_codex`] for a session's first tab.
pub(crate) fn select_non_pty_structured_or_native_codex_session(req: &mut NewSession) {
    let background = req.issue.is_some() || req.automation.is_some();
    if let Some(tab) = &mut req.tab {
        select_non_pty_structured_or_native_codex(tab, background);
    }
}

/// Upgrade already-persisted legacy `antigravity` tabs (created before mobile,
/// CLI, or bot entry points selected `StructuredStdio`) when idle so they use
/// the dialect-aware structured ACP driver with steering, elicitation forms,
/// and `ask_question` recovery instead of legacy `Engine::Acp`.
pub(crate) fn should_upgrade_legacy_antigravity_tab(harness: &str) -> bool {
    harness == "antigravity"
        && crate::structured_chat::should_use_structured_default(
            harness,
            &crate::store::settings::load_arc().experimental,
        )
}

fn validate_transport(tab: &NewTab) -> Result<()> {
    if tab.transport == index::AgentTransport::ExperimentalCodexStdio {
        if tab.harness != "codex" { return Err("Experimental stdio is available only for new Codex sessions.".into()); }
        crate::harness::codex::stdio::Stdio::validate_mode(&index::permission_mode_or_default(tab.permission_mode.as_deref())).map_err(err)?;
    }
    Ok(())
}

pub(crate) fn available_worktree_name(project: &Path, requested: Option<&str>, excluding: Option<&str>) -> Result<String> {
    let mut taken = taken_worktree_names(project)?;
    if let Some(excluding) = excluding {
        taken.retain(|name| name != excluding);
    }
    match requested.filter(|name| !name.trim().is_empty()) {
        Some(requested) => names::requested(requested, &taken)
            .ok_or_else(|| "Workspace names must contain at least one letter or number.".into()),
        None => Ok(names::unclaimed(&taken)),
    }
}

fn taken_worktree_names(project: &Path) -> Result<Vec<String>> {
    let sessions = index::stored().map_err(err)?;
    let claimed: Vec<String> = sessions
        .iter()
        .filter(|session| Path::new(&session.project_path) == project && !session.worktree_removed)
        .filter_map(|session| session.worktree_name.clone())
        .collect();
    Ok(git::taken_worktree_names(project, &claimed))
}

/// Use the same slug rules as the workspace UI, but never silently suffix an
/// explicit name. Generated defaults continue to use `available_worktree_name`.
fn requested_worktree_name(project: &Path, requested: &str, excluding: Option<&str>) -> std::result::Result<String, WorkspaceError> {
    let name = names::requested(requested, &[]).ok_or_else(|| WorkspaceError::InvalidArguments(
        "Workspace names must contain at least one ASCII letter or number.".into(),
    ))?;
    if excluding != Some(name.as_str())
        && (taken_worktree_names(project)?.contains(&name) || git::worktree_path(project, &name).symlink_metadata().is_ok())
    {
        return Err(WorkspaceError::InvalidArguments(format!("Workspace name '{name}' is already taken; choose another name.")));
    }
    Ok(name)
}

pub(crate) fn new_tab_entry(t: &NewTab) -> TabEntry {
    TabEntry {
        marked_unread: false,
        id: uuid::Uuid::now_v7().to_string(),
        harness: t.harness.clone(),
        transport: t.transport,
        title: None,
        model: t.model.clone(),
        effort: t.effort.clone(), requested_model: None, requested_effort: None, requested_permission_mode: None, request_privacy: Default::default(),
        permission_mode: index::permission_mode_or_default(t.permission_mode.as_deref()),
        provider_session_id: None,
        status: TabStatus::Idle,
        created: index::now(),
        modified: index::now(),
        context_used: None,
        context_max: None,
        fork_from: None,
        continuation: None,
        usage: None,
        parked: false,
        follow: Default::default(),
        unknown: BTreeMap::new(),
    }
}

// ------------------------------------------------------- agent accounts (#980)

/// The account a tab was asked to start on (`docs/AGENT-ACCOUNTS.md`): kept
/// on the tab entry, so every start and restart of its agent uses it until
/// it is restarted on another. A tab without one starts on its project's
/// default, then its agent's, then This Mac's login, as before accounts.
/// Kept among the entry's unknown fields, which a build that knows nothing
/// of accounts carries along unchanged.
pub const TAB_ACCOUNT: &str = "account";
/// The account the tab's agent last started on, as its launch resolved it.
/// Written only once it is something other than This Mac's login, so with
/// one login nothing about a tab entry changes.
pub const TAB_LAUNCHED_ACCOUNT: &str = "launchedAccount";
/// In a desktop's reply only, never saved: the tab asked for an account and
/// the runtime it runs in is too old to know accounts, so it starts on This
/// Mac's login. The value says why (`olderRuntime`).
pub const TAB_ACCOUNT_FALLBACK: &str = "accountFallback";

/// A launch request with the account it asks for: `account` beside the
/// request's own fields, which an older runtime reads as the request alone.
#[derive(Clone, Deserialize, Serialize)]
pub struct OnAccount<T> {
    #[serde(flatten)]
    pub req: T,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// An account id a request may carry: one `agent_accounts` could have made.
/// Blank is none. Whether the agent lists it is the launch's to decide.
pub(crate) fn requested_account(account: Option<&str>) -> std::result::Result<Option<String>, String> {
    match account.map(str::trim).filter(|id| !id.is_empty()) {
        None => Ok(None),
        Some(id) if crate::agent_accounts::valid_id(id) => Ok(Some(id.to_string())),
        Some(_) => Err("That is not an agent account id.".into()),
    }
}

/// The account `tab` asks for, if it asks for one.
pub fn tab_account(tab: &TabEntry) -> Option<&str> {
    tab.unknown.get(TAB_ACCOUNT).and_then(|value| value.as_str()).filter(|id| crate::agent_accounts::valid_id(id))
}

/// The account `tab`'s agent runs on, or last ran on: what it asks for, what
/// its last launch resolved, or `None` when neither says (This Mac's login,
/// or whatever the defaults give it next).
pub fn tab_running_account(tab: &TabEntry) -> Option<&str> {
    tab.unknown.get(TAB_LAUNCHED_ACCOUNT).and_then(|value| value.as_str()).filter(|id| crate::agent_accounts::valid_id(id)).or_else(|| tab_account(tab))
}

pub(crate) fn set_tab_account(tab: &mut TabEntry, account: Option<&str>) {
    match account {
        Some(id) => { tab.unknown.insert(TAB_ACCOUNT.into(), serde_json::Value::String(id.into())); }
        None => { tab.unknown.remove(TAB_ACCOUNT); }
    }
}

/// Record that `tab`'s agent started on `account`. This Mac's login is left
/// unwritten on a tab that never ran on anything else.
pub(crate) fn set_launched_account(tab: &mut TabEntry, account: &str) -> bool {
    let current = tab.unknown.get(TAB_LAUNCHED_ACCOUNT).and_then(|value| value.as_str());
    if current == Some(account) || (current.is_none() && account == crate::agent_accounts::LOCAL) {
        return false;
    }
    tab.unknown.insert(TAB_LAUNCHED_ACCOUNT.into(), serde_json::Value::String(account.into()));
    true
}

/// The key a session's project default is stored under in
/// `agent-logins.json`: the project's path, which is what names a project
/// in this app. A quick chat has no project.
pub fn project_key(entry: &SessionEntry) -> Option<&str> {
    (!entry.is_quick() && !entry.project_path.is_empty()).then_some(entry.project_path.as_str())
}

/// What a new tab of `harness` in `session` starts on when it is not asked:
/// the account another tab of the same agent there asked for, so a session
/// stays on the account it was started on.
fn inherited_account<'s>(session: &'s SessionEntry, harness: &str) -> Option<&'s str> {
    session.tabs.iter().filter(|tab| tab.harness == harness).find_map(tab_account)
}

/// The variables a terminal tab of `entry` carries (#980), so `claude` or
/// `codex` typed there uses the session's account: `CLAUDE_CONFIG_DIR` and
/// `CODEX_HOME` of the added subscription accounts its agents run on, or
/// would start on now. Nothing for This Mac's login or a key: with one
/// login a terminal is what it always was. A key is never put in a shell.
pub fn session_account_env(entry: &SessionEntry) -> Vec<(String, String)> {
    let Ok(store) = crate::agent_keys::store() else { return Vec::new() };
    let mut env = Vec::new();
    for agent in crate::agent_keys::Agent::ALL {
        let Ok(accounts) = store.entry(agent) else { continue };
        let asked = entry.tabs.iter().filter(|tab| tab.harness == agent.id()).find_map(tab_running_account);
        let id = crate::agent_accounts::choose(&accounts, asked, project_key(entry));
        if !matches!(crate::agent_accounts::login_of(&accounts, &id), crate::agent_accounts::Login::Subscription { .. }) {
            continue;
        }
        // The same home the agent's own launch builds, so a hand-typed CLI
        // finds the shared settings and history there too.
        match crate::agent_keys::launch_grant_on(agent.id(), Path::new(&entry.cwd), crate::agent_keys::Choice { account: Some(&id), project: None }) {
            Ok(grant) => env.extend(grant.after_profile),
            Err(error) => log::warn!("a terminal of session {} starts without its {} account: {error:#}", entry.id, agent.label()),
        }
    }
    env
}

/// Create a session: an index entry around an existing checkout, or a new
/// worktree and its first tab. The index entry lands before anything else can
/// fail after it, so a session whose agent never starts is still visible and
/// deletable.
pub(crate) fn create_session_blocking(sink: &dyn EventSink, req: NewSession) -> Result<SessionEntry> {
    create_session_blocking_on(sink, req, None)
}

/// [`create_session_blocking`] for work that began from text written outside
/// the app: its tab says so from its first moment ([`crate::outside_work`]).
pub(crate) fn create_session_from_outside(sink: &dyn EventSink, req: NewSession, source: &crate::outside_work::Source) -> Result<SessionEntry> {
    let (entry, workspace_created) = create_session_workspace(req, None, None, |tab| crate::outside_work::mark(tab, source)).map_err(err)?;
    emit_created(sink, &entry, workspace_created);
    Ok(entry)
}

/// [`create_session_blocking`], its first tab on `account` (#980).
pub(crate) fn create_session_blocking_on(sink: &dyn EventSink, req: NewSession, account: Option<&str>) -> Result<SessionEntry> {
    let account = requested_account(account)?;
    let (entry, workspace_created) = create_session_workspace(req, None, account.as_deref(), |_| {}).map_err(err)?;
    emit_created(sink, &entry, workspace_created);
    Ok(entry)
}

#[cfg(test)]
pub(crate) fn create_session_entry(req: NewSession) -> Result<SessionEntry> {
    create_session_entry_with_name(req, None).map_err(err)
}

/// CLI creation keeps an explicit `--name` distinct from the automatically
/// uniquified worktree-name hints used by the issue view and automations.
pub(crate) fn create_named_session_blocking(sink: &dyn EventSink, req: NewSession, name: Option<&str>) -> std::result::Result<SessionEntry, WorkspaceError> {
    create_named_session_blocking_on(sink, req, name, None)
}

/// [`create_named_session_blocking`], its first tab on `account` (#980).
pub(crate) fn create_named_session_blocking_on(sink: &dyn EventSink, req: NewSession, name: Option<&str>, account: Option<&str>) -> std::result::Result<SessionEntry, WorkspaceError> {
    let account = requested_account(account).map_err(WorkspaceError::InvalidArguments)?;
    let (entry, workspace_created) = create_session_workspace(req, name, account.as_deref(), |_| {})?;
    emit_created(sink, &entry, workspace_created);
    Ok(entry)
}

fn emit_created(sink: &dyn EventSink, entry: &SessionEntry, workspace_created: bool) {
    sink.emit("session_created", entry);
    if workspace_created { sink.emit(crate::workspace_setup::CREATED_EVENT, entry); }
}

#[cfg(test)]
fn create_session_entry_with_name(req: NewSession, name: Option<&str>) -> std::result::Result<SessionEntry, WorkspaceError> {
    create_session_workspace(req, name, None, |_| {}).map(|(entry, _)| entry)
}

fn create_session_workspace(req: NewSession, name: Option<&str>, account: Option<&str>, mark: impl FnOnce(&mut TabEntry)) -> std::result::Result<(SessionEntry, bool), WorkspaceError> {
    let _request = crate::github_process::scope();
    let project_is_repo = crate::git::is_repo(Path::new(&req.project_path));
    if project_is_repo {
        crate::store::configuration::view(Some(&req.project_path)).and_then(|r| r.require_trust())
            .map_err(|e| WorkspaceError::InvalidArguments(e.to_string()))?;
    }
    let _naming = WORKSPACE_NAMING.lock();
    validate_session_target(&req)?;
    let project = projects::canonical_directory(&req.project_path).map_err(err)?;
    projects::refuse_mirror(&project).map_err(err)?;
    let project_path = Path::new(&project);
    if req.checkout_pr.is_some() && !project_is_repo {
        return Err(WorkspaceError::InvalidArguments("Pull requests require a Git project.".into()));
    }
    let (starting_pr, mut outside) = match req.checkout_pr {
        Some(number) => crate::github::starting_pr(project_path, number).map(|(pr, outside)| (Some(pr), outside)).map_err(err)?,
        None => (None, None),
    };
    let id = uuid::Uuid::now_v7().to_string();
    let now = index::now();
    let requested_title = req.title.clone().filter(|t| !t.trim().is_empty())
        .or_else(|| req.issue.as_ref().map(|issue| format!("{} {}", issue.identifier, issue.title)));
    let first_tab = req.tab.as_ref().map(new_tab_entry).map(|mut tab| {
        set_tab_account(&mut tab, account);
        mark(&mut tab);
        tab
    });
    let has_agent = first_tab.is_some();
    let explicit_name = name.map(|name| {
        if !has_agent || !req.use_worktree || req.on_main || req.cwd.is_some() || !project_is_repo {
            return Err(WorkspaceError::InvalidArguments("--name requires a new worktree in a Git project.".into()));
        }
        requested_worktree_name(project_path, name, None)
    }).transpose()?;

    let has_explicit_cwd = req.cwd.as_deref().is_some_and(|c| !c.is_empty());
    let will_create_worktree = !has_explicit_cwd && has_agent && req.use_worktree && project_is_repo;
    // Skip `git symbolic-ref HEAD` on the project root when we are about to
    // create a new worktree or adopt an explicit cwd (both set `entry.branch`).
    let initial_branch = if project_is_repo && !has_explicit_cwd && !will_create_worktree {
        git::current_branch(project_path)
    } else {
        None
    };

    let mut entry = SessionEntry {
        auto_pr: Default::default(),
        id: id.clone(),
        kind: SessionKind::Project,
        project_path: project.clone(),
        cwd: project.clone(),
        worktree_name: None,
        branch: initial_branch,
        base_ref: None,
        worktree_base: None,
        worktree_removed: false,
        removed_workspace: None,
        issue: req.issue.clone(),
        issue_work: Default::default(),
        automation: req.automation.clone(),
        title: String::new(),
        created: now.clone(),
        modified: now,
        archived: false,
        archive: Default::default(),
        pinned: false,
        manual_status: Default::default(), set_aside: None,
        active_tab: first_tab.as_ref().map(|tab| tab.id.clone()),
        link: None,
        parent: req.parent.clone(),
        tabs: first_tab.into_iter().collect(),
        unknown: BTreeMap::new(),
    };
    inherit_run_limits(&mut entry);
    if req.orchestrate {
        entry.mark_orchestrate_start();
    }

    let mut workspace_created = false;
    if let Some(cwd) = req.cwd.as_deref().filter(|c| !c.is_empty()) {
        let cwd = projects::canonical_directory(cwd).map_err(err)?;
        projects::refuse_mirror(&cwd).map_err(err)?;
        entry.cwd = cwd.clone();
        if !adopt_existing_workspace(&mut entry, project_path, &cwd)? {
            entry.branch = git::current_branch(Path::new(&cwd));
        }
    } else if will_create_worktree {
        let issue_name = req.issue.as_ref().map(|issue| format!("{} {}", issue.identifier, issue.title));
        // A title with no ASCII letters/numbers is still a valid title.
        let title_name = requested_title.as_deref().filter(|name| names::requested(name, &[]).is_some());
        let generated_name = req.worktree_name.as_deref().or(issue_name.as_deref()).or(title_name);
        let name = match explicit_name {
            Some(name) => name,
            None => available_worktree_name(project_path, generated_name, None)?,
        };
        let wt = if let Some(number) = req.checkout_pr {
            git::checkout_pr_worktree(project_path, &name, number, outside.as_deref()).map_err(err)?
        } else {
            let branch = req.checkout_branch.as_deref().filter(|branch| !branch.trim().is_empty());
            if let Some(from) = branch.or(req.base_ref.as_deref()) {
                outside = crate::outside_code::of_branch(project_path, from).map_err(err)?;
            }
            match branch {
                Some(branch) => git::checkout_worktree_from(project_path, &name, branch, outside.as_deref()).map_err(err)?,
                None => git::create_worktree_from(project_path, &name, req.base_ref.as_deref(), outside.as_deref()).map_err(err)?,
            }
        };
        if let Some(from) = &wt.outside { crate::outside_code::mark(&mut entry, from, true); }
        entry.bind_checkout_root(&wt.path);
        entry.cwd = wt.path;
        entry.worktree_name = Some(wt.name);
        entry.branch = Some(wt.branch);
        entry.base_ref = Some(wt.base_tree);
        entry.worktree_base = wt.worktree_base;
        workspace_created = true;
    }
    // Or in a folder that is on such a branch now: that is said of the folder, not kept with the session.
    if crate::outside_code::from(&entry).is_some() || project_is_repo && crate::outside_code::waits_in(Path::new(&entry.cwd)) {
        entry.tabs.iter_mut().for_each(crate::outside_code::ask_first);
    }

    entry.title = requested_title.unwrap_or_else(|| {
        if has_agent {
            "New session".into()
        } else {
            entry.branch.clone().unwrap_or_else(|| projects::project_name(&entry.cwd))
        }
    });

    index::local_sections::insert_session(&entry, req.section_id.as_deref()).map_err(err)?;
    if let Some(pr) = starting_pr {
        // Association failure must not report an already-created session as failed.
        if let Err(error) = crate::pr_associations::record_local(&entry.id, Path::new(&entry.cwd), &pr.url, entry.branch.as_deref().unwrap_or_default()) {
            log::warn!("Could not associate the starting pull request: {error:#}");
        }
    }
    // The checkout and index entry already exist. Setup bookkeeping must not
    // turn a successful creation into an error that invites a duplicate retry.
    if workspace_created {
        if let Err(error) = crate::workspace_setup::prepare(&entry) {
            log::warn!("Record workspace setup for {}: {error:#}", entry.id);
        }
    }
    Ok((entry, workspace_created))
}

/// Attach to an existing checkout only when Git says it belongs to this
/// project. Resolve the checkout root before comparing: a cwd may be a
/// subdirectory, and a worktree may live anywhere on disk.
fn adopt_existing_workspace(entry: &mut SessionEntry, project: &Path, cwd: &str) -> Result<bool> {
    let Ok(cwd) = crate::paths::canonicalize(cwd) else { return Ok(false) };
    if cwd == project {
        entry.cwd = cwd.to_string_lossy().into_owned();
        entry.branch = git::current_branch(&cwd);
        return Ok(true);
    }
    let Some(top) = git::run(&cwd, &["rev-parse", "--show-toplevel"]).ok()
        .and_then(|top| crate::paths::canonicalize(crate::git::path_line(&top)).ok()) else { return Ok(false) };
    if !git::is_worktree_of(project, &top) {
        return Ok(false);
    }
    entry.cwd = cwd.to_string_lossy().into_owned();
    entry.bind_checkout_root(&top.to_string_lossy());
    entry.branch = git::current_branch(&cwd);
    if top != project {
        entry.worktree_name = top.file_name().map(|name| name.to_string_lossy().into_owned());
        // Creation provenance cannot be inferred from today's HEAD. Reuse
        // it from a session already attached to this exact checkout, if any.
        if let Some(source) = sessions_within(index::load().map_err(err)?, &top).into_iter()
            .find(|session| !session.is_quick() && !session.worktree_removed && (session.base_ref.is_some() || session.worktree_base.is_some()))
        {
            entry.base_ref = source.base_ref;
            entry.worktree_base = source.worktree_base;
        }
        // Whose code it is goes with the checkout, whichever session opens it.
        let there = sessions_within(index::load().map_err(err)?, &top);
        let said = there.iter().find_map(|session| crate::outside_code::from(session).map(str::to_owned));
        let from = match (said, entry.branch.as_deref()) {
            (Some(from), _) => Some(from),
            (None, Some(branch)) => crate::outside_code::of_branch(project, branch).map_err(err)?,
            (None, None) => None,
        };
        if let Some(from) = from {
            let held = there.iter().any(crate::outside_code::held) || git::setup_waits(&top);
            crate::outside_code::mark(entry, &from, held);
        }
    }
    Ok(true)
}

/// A quick chat to create: a session with no project, and so no worktree,
/// branch or base.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewQuickChat {
    #[serde(default)]
    pub section_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    /// A folder to run in instead of the scratch directory. It is used as it
    /// is: it does not become a project.
    #[serde(default)]
    pub cwd: Option<String>,
    /// The first agent conversation. Omitted for a quick chat that starts as
    /// a terminal.
    #[serde(default)]
    pub tab: Option<NewTab>,
    /// The session that starts this one (PRO-270), recorded on the entry.
    #[serde(default)]
    pub parent: Option<index::ParentRef>,
}

pub(crate) const QUICK_CHAT_TITLE: &str = "Quick chat";

/// A folder a quick chat is asked to run in: it must exist, and must not be
/// a read-only mirror of a cloud workspace.
fn quick_chat_folder(path: &str) -> Result<String> {
    let folder = projects::canonical_directory(path).map_err(err)?;
    projects::refuse_mirror(&folder).map_err(err)?;
    Ok(folder)
}

/// Create a quick chat and tell listeners. Like any session, its index entry
/// is written before an agent is started in it.
#[cfg(any(unix, test))]
pub(crate) fn create_quick_chat_blocking(sink: &dyn EventSink, req: NewQuickChat) -> Result<SessionEntry> {
    create_quick_chat_blocking_on(sink, req, None)
}

/// Create a quick chat, its first tab on `account` (#980; none: the agent's
/// default), and tell listeners. Like any session, its index entry is
/// written before an agent is started in it.
pub(crate) fn create_quick_chat_blocking_on(sink: &dyn EventSink, req: NewQuickChat, account: Option<&str>) -> Result<SessionEntry> {
    let account = requested_account(account)?;
    let entry = create_quick_chat_entry_on(req, account.as_deref())?;
    sink.emit("session_created", &entry);
    Ok(entry)
}

#[cfg(test)]
pub(crate) fn create_quick_chat_entry(req: NewQuickChat) -> Result<SessionEntry> {
    create_quick_chat_entry_on(req, None)
}

/// Create a quick chat whose entry `mark` finishes before it is first saved
/// (a bot's chat, PRO-468, carries its bot from its first moment), and tell listeners.
pub(crate) fn create_quick_chat_marked(sink: &dyn EventSink, req: NewQuickChat, mark: impl FnOnce(&mut SessionEntry)) -> Result<SessionEntry> {
    let entry = create_quick_chat_entry_marked(req, None, mark)?;
    sink.emit("session_created", &entry);
    Ok(entry)
}

fn create_quick_chat_entry_on(req: NewQuickChat, account: Option<&str>) -> Result<SessionEntry> {
    create_quick_chat_entry_marked(req, account, |_| {})
}

fn create_quick_chat_entry_marked(req: NewQuickChat, account: Option<&str>, mark: impl FnOnce(&mut SessionEntry)) -> Result<SessionEntry> {
    if let Some(tab) = &req.tab { validate_transport(tab)?; }
    let id = uuid::Uuid::now_v7().to_string();
    let scratch = store::quick::create(&id).map_err(err)?;
    let created = (|| {
        let chosen = req.cwd.as_deref().filter(|cwd| !cwd.trim().is_empty()).map(quick_chat_folder).transpose()?;
        let first_tab = req.tab.as_ref().map(new_tab_entry).map(|mut tab| {
            set_tab_account(&mut tab, account);
            tab
        });
        let now = index::now();
        let entry = SessionEntry {
            auto_pr: Default::default(),
            id: id.clone(),
            kind: SessionKind::Quick,
            link: None,
            parent: req.parent.clone(),
            project_path: scratch.clone(),
            // The scratch directory is on no branch even when the TerminalX
            // home happens to sit inside a repository (dotfiles kept in git).
            branch: chosen.as_deref().and_then(|cwd| git::current_branch(Path::new(cwd))),
            cwd: chosen.unwrap_or_else(|| scratch.clone()),
            worktree_name: None,
            base_ref: None,
            worktree_base: None,
            worktree_removed: false,
            removed_workspace: None,
            issue: None,
            issue_work: Default::default(),
            automation: None,
            title: req.title.clone().filter(|title| !title.trim().is_empty()).unwrap_or_else(|| QUICK_CHAT_TITLE.into()),
            created: now.clone(),
            modified: now,
            archived: false,
            archive: Default::default(),
            pinned: false,
            manual_status: Default::default(), set_aside: None,
            active_tab: first_tab.as_ref().map(|tab| tab.id.clone()),
            tabs: first_tab.into_iter().collect(),
            unknown: BTreeMap::new(),
        };
        let mut entry = entry;
        inherit_run_limits(&mut entry);
        mark(&mut entry);
        index::local_sections::insert_session(&entry, req.section_id.as_deref()).map_err(err)?;
        Ok(entry)
    })();
    // No session came of it: its directory is not left behind.
    if created.is_err() {
        let _ = store::quick::remove(&id);
    }
    created
}

/// What a quick chat's scratch directory holds, for the confirmation shown
/// before it is deleted.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickChatScratch {
    pub path: String,
    /// Files in it, counted no further than [`SCRATCH_COUNT_LIMIT`].
    pub files: usize,
    /// The count stopped at the limit: there are at least this many.
    pub more: bool,
    /// The session runs there now, rather than in a folder it was pointed at.
    pub in_use: bool,
}

pub(crate) const SCRATCH_COUNT_LIMIT: usize = 1000;

pub(crate) fn quick_chat_scratch(session_id: &str) -> Result<QuickChatScratch> {
    let entry = index::get(session_id).map_err(err)?;
    let path = store::quick::dir(&entry.id).map_err(err)?;
    let files = store::quick::file_count(&entry.id, SCRATCH_COUNT_LIMIT);
    Ok(QuickChatScratch {
        path: path.to_string_lossy().into_owned(),
        files,
        more: files >= SCRATCH_COUNT_LIMIT,
        in_use: entry.is_quick() && store::quick::is_scratch(&entry.id, &entry.cwd),
    })
}

fn quick_chat(session_id: &str) -> Result<SessionEntry> {
    let entry = index::get(session_id).map_err(err)?;
    if !entry.is_quick() {
        return Err("This session belongs to a project. Only a quick chat can be pointed at another folder or moved into a project.".into());
    }
    Ok(entry)
}

/// The agents key what they keep on the directory a conversation runs in.
/// Before a session's tabs start again somewhere unrelated, put what can be
/// carried where the CLI will look, so the same conversation resumes. Claude
/// Code files a transcript under its directory's name; Codex finds a rollout
/// by id wherever it runs. A tab whose conversation cannot be carried still
/// has its history here, and can be continued with a handoff. Moving into a
/// project preserves the source transcript, even when the cwd changes.
fn carry_conversations(entry: &SessionEntry, to: &str, preserve_source: bool) {
    let Some(projects) = crate::agent_data::claude_projects_root() else { return };
    for tab in entry.tabs.iter().filter(|tab| tab.harness == "claude") {
        // A fork that has not started yet has no conversation of its own: its
        // CLI will reopen the parent's from the new directory, so a copy of
        // that goes along. The parent's own stays where the parent uses it.
        let (id, keep_source) = match (tab.provider_session_id.as_deref(), tab.fork_from.as_deref()) {
            (Some(own), _) => (own, preserve_source),
            (None, Some(parent)) => (parent, true),
            (None, None) => continue,
        };
        if let Err(error) = crate::harness::claude::transcript::rehome_in(&projects, &entry.cwd, to, id, keep_source) {
            log::warn!("carry the conversation of tab {} to its new directory: {error}", tab.id);
        }
    }
}

/// Run a quick chat in `cwd` from now on, or in its scratch directory again
/// when `cwd` is `None`. The folder is used as it is and is not registered as
/// a project. `stop` ends what the session's tabs run: they start again, in
/// the new directory, the next time they are opened.
#[cfg_attr(not(test), expect(dead_code, reason = "Preserve the infallible caller API; owner mutations use the fallible variant."))]
pub(crate) fn set_quick_chat_cwd(sink: &dyn EventSink, session_id: &str, cwd: Option<&str>, stop: &dyn Fn(&SessionEntry)) -> Result<SessionEntry> {
    set_quick_chat_cwd_fallible(sink, session_id, cwd, &|entry| { stop(entry); Ok(()) })
}

/// A stop error leaves the workspace and conversation records intact.
pub(crate) fn set_quick_chat_cwd_fallible(sink: &dyn EventSink, session_id: &str, cwd: Option<&str>, stop: &dyn Fn(&SessionEntry) -> Result<()>) -> Result<SessionEntry> {
    let entry = quick_chat(session_id)?;
    let target = match cwd.filter(|cwd| !cwd.trim().is_empty()) {
        Some(cwd) => quick_chat_folder(cwd)?,
        None => store::quick::create(&entry.id).map_err(err)?,
    };
    if target == entry.cwd {
        return Ok(entry);
    }
    let scratch = store::quick::is_scratch(&entry.id, &target);
    // Nothing starts in the old folder between the stop and the move.
    let _moving = admission::fence(admission::Kind::Refuse(admission::SESSION_MOVED), [admission::Scope::Session(entry.id.clone())]);
    stop(&entry)?;
    carry_conversations(&entry, &target, false);
    let branch = if scratch { None } else { git::current_branch(Path::new(&target)) };
    let updated = index::update_session(session_id, |session| {
        session.cwd = target.clone();
        session.set_checkout_root(None);
        session.branch = branch.clone();
        session.worktree_name = None;
        session.worktree_removed = false;
        session.removed_workspace = None;
        session.base_ref = None;
        session.worktree_base = None;
        for tab in &mut session.tabs {
            tab.status = TabStatus::Idle;
        }
        Ok(session.clone())
    })
    .map_err(err)?;
    sink.emit("session_updated", &updated);
    Ok(updated)
}

/// Turn a quick chat into an ordinary session of `project_path`, keeping its
/// tabs and their history. The project is added if the reader has not
/// attached it yet. An empty scratch directory goes; one that holds files is
/// kept until the session is deleted, since the conversation may refer to
/// them.
#[cfg_attr(not(test), expect(dead_code, reason = "Preserve the infallible caller API; owner mutations use the fallible variant."))]
pub(crate) fn move_quick_chat_to_project(sink: &dyn EventSink, session_id: &str, project_path: &str, stop: &dyn Fn(&SessionEntry)) -> Result<SessionEntry> {
    move_quick_chat_to_project_fallible(sink, session_id, project_path, &|entry| { stop(entry); Ok(()) })
}

/// A stop error leaves the workspace and conversation records intact.
pub(crate) fn move_quick_chat_to_project_fallible(sink: &dyn EventSink, session_id: &str, project_path: &str, stop: &dyn Fn(&SessionEntry) -> Result<()>) -> Result<SessionEntry> {
    let entry = quick_chat(session_id)?;
    let project = projects::add(project_path).map_err(err)?.path;
    projects::refuse_mirror(&project).map_err(err)?;
    let _moving = admission::fence(admission::Kind::Refuse(admission::SESSION_MOVED), [admission::Scope::Session(entry.id.clone())]);
    stop(&entry)?;
    let mut workspace = entry.clone();
    workspace.cwd = project.clone();
    workspace.branch = git::current_branch(Path::new(&project));
    workspace.worktree_name = None;
    workspace.set_checkout_root(None);
    workspace.base_ref = None;
    workspace.worktree_base = None;
    adopt_existing_workspace(&mut workspace, Path::new(&project), &entry.cwd)?;
    carry_conversations(&entry, &workspace.cwd, true);
    let updated = index::update_session(session_id, |session| {
        session.kind = SessionKind::Project;
        session.project_path = project.clone();
        session.cwd = workspace.cwd.clone();
        if let Some(root) = workspace.checkout_root() {
            session.bind_checkout_root(root);
        } else {
            session.set_checkout_root(None);
        }
        session.branch = workspace.branch.clone();
        session.worktree_name = workspace.worktree_name.clone();
        session.worktree_removed = false;
        session.removed_workspace = None;
        session.base_ref = workspace.base_ref.clone();
        session.worktree_base = workspace.worktree_base.clone();
        for tab in &mut session.tabs {
            tab.status = TabStatus::Idle;
        }
        Ok(session.clone())
    })
    .map_err(err)?;
    store::quick::remove_if_empty(&entry.id);
    sink.emit("session_updated", &updated);
    sink.emit(WORKSPACES_CHANGED_EVENT, &project);
    Ok(updated)
}

/// Whether the reader has a shell open in `session`: one of its terminals
/// (`live` names the session of each that is running), or the shell of a tab
/// that became a terminal when its agent exited (#437). That one runs in the
/// tab's own pane, which is not listed among the session's shells.
pub(crate) fn has_shell_in_use(session: &SessionEntry, live: &[&str], running: impl Fn(&str) -> bool) -> bool {
    live.contains(&session.id.as_str()) || session.tabs.iter().any(|tab| tab.is_terminal() && running(&tab.pane_id()))
}

/// Delete quick chats nobody has touched for `days` days, with their scratch
/// directories. A pinned or archived one is kept (the reader set it aside on
/// purpose) unless it was the idle sweep that archived it (#718), and so is
/// one `busy` says is running. `stop` ends what an idle
/// one still has open. Returns what was deleted.
#[cfg_attr(not(test), expect(dead_code, reason = "Preserve the infallible caller API; owner mutations use the fallible variant."))]
pub(crate) fn sweep_idle_quick_chats(sink: &dyn EventSink, days: u32, busy: &dyn Fn(&SessionEntry) -> bool, stop: &dyn Fn(&SessionEntry)) -> Result<Vec<SessionEntry>> {
    sweep_idle_quick_chats_fallible(sink, days, busy, &|entry| { stop(entry); Ok(()) })
}

/// A stop error leaves the workspace and conversation records intact.
pub(crate) fn sweep_idle_quick_chats_fallible(sink: &dyn EventSink, days: u32, busy: &dyn Fn(&SessionEntry) -> bool, stop: &dyn Fn(&SessionEntry) -> Result<()>) -> Result<Vec<SessionEntry>> {
    if days == 0 {
        return Ok(Vec::new());
    }
    let cutoff = chrono::Utc::now() - chrono::Duration::days(i64::from(days));
    let idle = |session: &SessionEntry| {
        let working = session.tabs.iter().any(|tab| matches!(tab.status, TabStatus::InProgress | TabStatus::Waiting));
        // A date that cannot be read is not a reason to delete.
        let last = chrono::DateTime::parse_from_rfc3339(&session.modified).ok();
        // Archived by the idle sweep (#718) is not set aside on purpose.
        let set_aside = session.archived && !session.archive.auto_archived;
        // A bot's chat (PRO-468) stands as long as its bot does: retention never takes it.
        let bot = crate::bots::chat::session_bot(session).is_some();
        // Put aside until later, it stays that long, and then as long as any other.
        let later = session.set_aside.as_ref().is_some_and(|aside| aside.lasts_past(cutoff));
        session.is_quick() && !session.pinned && !later && !bot && !set_aside && !working && last.is_some_and(|last| last < cutoff)
    };
    let candidates: Vec<SessionEntry> = index::load().map_err(err)?.into_iter().filter(|session| idle(session) && !busy(session)).collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    // Looked at again behind a fence: a prompt sent since the first look has
    // opened its turn by now, and keeps its chat; none can be sent after.
    let _deleting = admission::fence(admission::Kind::Refuse(admission::SESSION_DELETED), candidates.iter().map(|session| admission::Scope::Session(session.id.clone())));
    let chosen: std::collections::HashSet<&str> = candidates.iter().map(|session| session.id.as_str()).collect();
    let doomed: Vec<SessionEntry> = index::load().map_err(err)?.into_iter().filter(|session| chosen.contains(session.id.as_str()) && idle(session) && !busy(session)).collect();
    for session in &doomed {
        stop(session)?;
    }
    remove_session_entries(&doomed)?;
    notify_sessions_deleted(sink, &doomed);
    Ok(doomed)
}

/// Remove scratch directories that belong to no session and were last
/// touched more than `older_than` ago. Returns how many went. Nothing goes
/// when the index cannot be read: without it there is no telling whose they are.
pub(crate) fn remove_orphan_scratch(older_than: std::time::Duration) -> usize {
    let Ok(sessions) = index::stored() else { return 0 };
    // No sessions at all is also what a missing or unreadable-as-empty index
    // looks like. Every directory would then be an orphan; none is removed.
    if sessions.is_empty() {
        return 0;
    }
    let known: std::collections::HashSet<&str> = sessions.iter().map(|session| session.id.as_str()).collect();
    let old = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age >= older_than);
    store::quick::orphans(&known).into_iter().filter(|path| old(path)).filter(|path| std::fs::remove_dir_all(path).is_ok()).count()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRename {
    pub name: String,
    pub path: String,
    pub branch: String,
    pub sessions: Vec<SessionEntry>,
}

pub(crate) fn rename_workspace_entries(project_path: &str, path: &str, requested: &str) -> std::result::Result<WorkspaceRename, WorkspaceError> {
    let _naming = WORKSPACE_NAMING.lock();
    let project = projects::canonical(project_path).map_err(err)?;
    let target = crate::paths::canonicalize(path).map_err(err)?;
    let old_name = target
        .file_name()
        .and_then(|part| part.to_str())
        .ok_or_else(|| "Workspace has no usable name.".to_string())?
        .to_string();
    let name = requested_worktree_name(Path::new(&project), requested, Some(&old_name))?;
    let renamed = git::rename_worktree(Path::new(&project), &target, &name).map_err(err)?;
    let new_path = renamed.path.clone();
    let new_branch = renamed.branch.clone();
    let update = index::update(|sessions| {
        let mut affected = Vec::new();
        for session in sessions {
            // The old folder no longer exists after `git worktree move`, so
            // compare its canonical path lexically instead of canonicalising
            // the session cwd after the move.
            let matches = Path::new(&session.cwd) == target || session.cwd == path || session.checkout_root() == target.to_str();
            if matches {
                let relative = Path::new(&session.cwd).strip_prefix(&target).unwrap_or(Path::new(""));
                session.cwd = if relative.as_os_str().is_empty() { new_path.clone() } else { Path::new(&new_path).join(relative).to_string_lossy().into_owned() };
                session.set_checkout_root(Some(&new_path));
                session.worktree_name = Some(name.clone());
                session.branch = Some(new_branch.clone());
                session.modified = index::now();
                affected.push(session.clone());
            }
        }
        Ok(affected)
    });
    match update {
        Ok(sessions) => Ok(WorkspaceRename { name, path: renamed.path, branch: renamed.branch, sessions }),
        Err(save_error) => {
            let rollback = git::rename_worktree(Path::new(&project), Path::new(&renamed.path), &old_name);
            match rollback {
                Ok(_) => Err(WorkspaceError::Operation(err(save_error))),
                Err(rollback_error) => Err(WorkspaceError::Operation(format!(
                    "Workspace was renamed but its session metadata could not be saved ({save_error:#}); rollback also failed ({rollback_error:#})."
                ))),
            }
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchRename {
    pub branch: String,
    pub project: projects::Project,
    pub sessions: Vec<SessionEntry>,
}

/// Rename a branch in git, wherever it is checked out, without moving its
/// worktree: the sessions on it and its sidebar label follow it.
pub(crate) fn rename_branch_entries(project_path: &str, from: &str, to: &str) -> std::result::Result<BranchRename, WorkspaceError> {
    let _naming = WORKSPACE_NAMING.lock();
    let project = projects::canonical(project_path).map_err(err)?;
    let root = Path::new(&project);
    let to = to.trim();
    if from.is_empty() || to.is_empty() {
        return Err(WorkspaceError::InvalidArguments("A branch needs a name.".into()));
    }
    if git::run(root, &["check-ref-format", "--branch", to]).is_err() {
        return Err(WorkspaceError::InvalidArguments(format!("\"{to}\" is not a valid branch name.")));
    }
    if from == to {
        let project = projects::move_branch_label(project_path, from, to).map_err(err)?;
        return Ok(BranchRename { branch: to.to_string(), project, sessions: Vec::new() });
    }
    if git::branch_exists(root, to) {
        return Err(WorkspaceError::InvalidArguments(format!("A branch named {to} already exists.")));
    }
    git::run(root, &["branch", "-m", from, to]).map_err(err)?;
    let sessions = index::update(|sessions| {
        let mut affected = Vec::new();
        for session in sessions {
            let here = projects::canonical(&session.project_path).map(|path| path == project).unwrap_or(session.project_path == project);
            if here && session.branch.as_deref() == Some(from) {
                session.branch = Some(to.to_string());
                affected.push(session.clone());
            }
        }
        Ok(affected)
    })
    .map_err(err)?;
    let project = projects::move_branch_label(project_path, from, to).map_err(err)?;
    Ok(BranchRename { branch: to.to_string(), project, sessions })
}

pub(crate) fn sessions_in_workspace(path: &Path) -> Result<Vec<SessionEntry>> {
    let sessions = index::load().map_err(err)?;
    ensure_workspace_identity(&sessions, path)?;
    Ok(sessions_within(sessions, path))
}

/// What deleting a workspace would cost: the git state of its tree plus the
/// sessions (and transcripts) that would go with it. The one read behind the
/// desktop's `workspace_disposition` and the runtime's `workspace.disposition`.
///
/// `fetch` is for the dialog that is about to delete the workspace, which
/// asks for it. Everything else that reads the disposition (the pull request
/// panel and the chat do so every 30 seconds) does not fetch and gets no
/// clean-and-merged verdict at all; it still asks GitHub for the branch's
/// pull request. A folder that is not on disk gets a
/// verdict too ("cannot be checked"), so the dialog can ask about it rather
/// than wave it through.
pub(crate) fn workspace_disposition(project: &Path, path: &Path, fetch: bool) -> Result<crate::workspaces::WorkspaceDisposition> {
    let _request = crate::github_process::scope();
    let path = checkout_root(project, path);
    let path = path.as_path();
    require_resolved_pr_creation(path)?;
    let root = crate::paths::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    let resolved = crate::paths::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let run_landed = fetch && resolved != root;
    // Overlap the GitHub PR query in `workspaces::disposition` with the git
    // fetch and merge check in `landed::check` instead of waiting on them serially.
    let (mut disposition, landed, sessions) = if run_landed {
        let ticket = crate::github_process::ticket();
        let lane = crate::git_limiter::current_lane();
        std::thread::scope(|scope| {
            let landed_handle = scope.spawn(|| {
                crate::github_process::with_ticket(ticket, || {
                    crate::git_limiter::with_lane(lane, || crate::landed::check(project, path, crate::landed::Fetch::Fresh))
                })
            });
            let disposition = crate::workspaces::disposition(project, path);
            let sessions = sessions_in_workspace(path);
            let landed = landed_handle.join().expect("landed check panicked");
            (disposition, Some(landed), sessions)
        })
    } else {
        (crate::workspaces::disposition(project, path), None, sessions_in_workspace(path))
    };
    if let Some(landed) = landed.filter(|_| !disposition.is_main) {
        disposition.landed = Some(landed);
    }
    let sessions = sessions?;
    disposition.sessions = sessions.len();
    disposition.session_ids = sessions.iter().map(|session| session.id.clone()).collect();
    disposition.session_titles = sessions.into_iter().map(|session| session.title).collect();
    Ok(disposition)
}

/// The pull request a create left unverified in the checkout `path` belongs
/// to, which keeps it from being removed until `git.prReconcileCreation` or a
/// retried create settles it.
pub(crate) fn pending_pr_creation_for(project: &Path, path: &Path) -> Result<Option<String>> {
    let project = crate::paths::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    crate::remote::git::pending_pr_creation_in(&checkout_root(&project, path)).map_err(|error| error.message)
}

/// Saved checkout evidence for sessions recorded before it was kept (#1228).
/// A fork of a session whose worktree later disappears is verified against
/// its `checkoutIdentity`; a session saved before that existed has none, and
/// once the directory is gone nothing can establish it. So, once per run,
/// each such session whose checkout is still here, a linked worktree of its
/// project on its stored branch and at its recorded root when one is
/// recorded, has it captured now, as a new session's is when it is created.
/// Any doubt leaves the session as it was; a checkout already missing stays
/// unrecoverable.
pub fn backfill_checkout_identities() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    // Off the caller's thread: it runs Git for each such session, and nothing waits for it.
    ONCE.call_once(|| {
        std::thread::spawn(|| {
            if let Err(error) = backfill_checkout_identities_now() {
                log::warn!("record checkout identities of older sessions: {error:#}");
            }
        });
    });
}

pub(crate) fn backfill_checkout_identities_now() -> anyhow::Result<usize> {
    let sessions = index::stored()?;
    let found: Vec<(String, String, String, serde_json::Value)> = sessions.iter().filter_map(|session| {
        if session.worktree_removed || session.worktree_name.is_none() || session.unknown.contains_key("checkoutIdentity") {
            return None;
        }
        let branch = session.branch.as_deref().filter(|branch| !branch.is_empty())?;
        let cwd = crate::paths::canonicalize(&session.cwd).ok()?;
        let top = git::run(&cwd, &["rev-parse", "--show-toplevel"]).ok()?;
        let root = crate::paths::canonicalize(crate::git::path_line(&top)).ok()?;
        if let Some(recorded) = session.checkout_root() {
            if crate::paths::canonicalize(recorded).ok()? != root {
                return None;
            }
        }
        if git::current_branch(&root).as_deref() != Some(branch) {
            return None;
        }
        let identity = git::worktree_identity::WorktreeIdentity::capture(Path::new(&session.project_path), &root)?;
        Some((session.id.clone(), session.cwd.clone(), root.to_string_lossy().into_owned(), serde_json::to_value(identity).ok()?))
    }).collect();
    if found.is_empty() {
        return Ok(0);
    }
    index::update(|sessions| {
        let mut bound = 0;
        for (id, cwd, root, identity) in found {
            // Only a session still as it was read: one moved or bound meanwhile is left alone.
            let Some(session) = sessions.iter_mut().find(|session| session.id == id && session.cwd == cwd && !session.worktree_removed
                && session.worktree_name.is_some() && !session.unknown.contains_key("checkoutIdentity")) else { continue };
            session.set_checkout_root(Some(&root));
            session.unknown.insert("checkoutIdentity".into(), identity);
            bound += 1;
        }
        Ok(bound)
    })
}

fn require_resolved_pr_creation(path: &Path) -> Result<()> {
    if let Some(url) = crate::remote::git::pending_pr_creation_in(path).map_err(|error| error.message)? {
        return Err(format!("Verify the pull request at {url} before removing this workspace."));
    }
    Ok(())
}

/// The checkouts Git registers for each project, each read once for one pass
/// over many sessions. Listing them costs a Git run that reads every
/// worktree, and a pass over the index resolves every session (#1594).
#[derive(Default)]
struct Registered(std::collections::HashMap<PathBuf, std::result::Result<Vec<(PathBuf, PathBuf)>, String>>);

impl Registered {
    /// Each registered checkout of `project`, canonically and as Git spelled
    /// it, or why Git could not list them.
    fn listed(&mut self, project: &Path) -> std::result::Result<&[(PathBuf, PathBuf)], &str> {
        match self.0.entry(project.to_path_buf()).or_insert_with(|| {
            git::list_worktrees(project).map_err(|error| error.to_string()).map(|roots| roots.into_iter().map(|(root, _)| {
                let root = PathBuf::from(root);
                (crate::paths::canonicalize(&root).unwrap_or_else(|_| root.clone()), root)
            }).collect())
        }) {
            Ok(roots) => Ok(roots),
            Err(error) => Err(error),
        }
    }

    /// [`Self::listed`], with none when Git could not list them.
    fn of(&mut self, project: &Path) -> &[(PathBuf, PathBuf)] {
        self.listed(project).unwrap_or_default()
    }
}

fn checkout_root_path(project: &Path, path: &Path) -> PathBuf {
    checkout_root_path_in(project, path, &mut Registered::default())
}

// A missing descendant may have belonged to a pruned nested checkout. No
// surviving ancestor can prove otherwise, even if Git still registers it.
fn checkout_root_path_in(project: &Path, path: &Path, registered: &mut Registered) -> PathBuf {
    let mut ancestor = path;
    while !ancestor.exists() {
        let Some(parent) = ancestor.parent().filter(|parent| *parent != ancestor) else { break };
        ancestor = parent;
    }
    let normalized = crate::paths::canonicalize(ancestor).ok()
        .and_then(|base| path.strip_prefix(ancestor).ok().map(|tail| base.join(tail)))
        .unwrap_or_else(|| path.to_path_buf());
    let project_root = crate::paths::canonicalize(project).unwrap_or_else(|_| project.to_path_buf());
    let git_root = git::run(ancestor, &["rev-parse", "--show-toplevel"]).ok()
        .and_then(|top| crate::paths::canonicalize(crate::git::path_line(&top)).ok());
    let resolved = registered.of(project).iter().map(|(root, _)| root.clone())
        .chain(git_root)
        .filter(|root| normalized.starts_with(root) && (path.exists() || *root == normalized))
        .max_by_key(|root| root.components().count());
    // Git may have removed the worktree registration and .git file before a
    // failed deletion left the directory behind. Preserve that exact recorded
    // path for a retry; the ordinary direct-removal guard still checks it.
    if resolved.as_ref() == Some(&project_root) && normalized != project_root
        && index::stored().ok().is_some_and(|sessions| sessions.iter().any(|entry| entry.worktree_name.is_some() && !entry.worktree_removed
            && crate::paths::canonicalize(&entry.cwd).unwrap_or_else(|_| PathBuf::from(&entry.cwd)) == normalized)) {
        return normalized;
    }
    resolved.unwrap_or(normalized)
}

pub(crate) fn session_checkout_root(session: &SessionEntry) -> PathBuf {
    session_checkout_root_in(session, &mut Registered::default())
}

fn session_checkout_root_in(session: &SessionEntry, registered: &mut Registered) -> PathBuf {
    let cwd = Path::new(&session.cwd);
    let project = Path::new(&session.project_path);
    if !cwd.exists() && !session.worktree_removed {
        if let Some(root) = session.checkout_root().map(PathBuf::from).filter(|root| identity_path(cwd).starts_with(identity_path(root))) {
            return crate::paths::canonicalize(&root).unwrap_or(root);
        }
        // Older entries did not record the root. Their worktree name is the
        // checkout directory's name; use it only when it identifies one
        // registered ancestor and does not also name a missing descendant.
        if let Some(name) = session.worktree_name.as_deref() {
            let matches: Vec<PathBuf> = registered.of(project).iter()
                .map(|(_, root)| root.clone())
                .filter(|root| root.file_name().is_some_and(|part| part == name) && cwd.starts_with(root))
                .filter(|root| cwd.strip_prefix(root).is_ok_and(|tail| !tail.components().any(|part| part.as_os_str() == name)))
                .collect();
            if matches.len() == 1 {
                return crate::paths::canonicalize(&matches[0]).unwrap_or_else(|_| matches[0].clone());
            }
        }
    }
    checkout_root_path_in(project, cwd, registered)
}

fn checkout_root(project: &Path, path: &Path) -> PathBuf {
    if !path.exists() {
        let mut registered = Registered::default();
        let roots: std::collections::BTreeSet<_> = index::stored().ok().into_iter().flat_map(|sessions| {
            sessions.iter()
                .filter(|session| identity_path(Path::new(&session.cwd)) == identity_path(path))
                .map(|session| identity_path(&session_checkout_root_in(session, &mut registered)))
                .collect::<Vec<_>>()
        }).collect();
        if roots.len() == 1 { return roots.into_iter().next().unwrap(); }
    }
    checkout_root_path(project, path)
}

// Canonicalize the existing prefix of a missing path, then normalize its tail.
fn identity_path(path: &Path) -> PathBuf {
    let mut ancestor = path;
    while !ancestor.exists() {
        let Some(parent) = ancestor.parent().filter(|parent| *parent != ancestor) else { break };
        ancestor = parent;
    }
    let mut result = crate::paths::canonicalize(ancestor).unwrap_or_else(|_| ancestor.to_path_buf());
    if let Ok(tail) = path.strip_prefix(ancestor) {
        for component in tail.components() {
            match component {
                std::path::Component::ParentDir => { result.pop(); }
                std::path::Component::CurDir => {},
                other => result.push(other.as_os_str()),
            }
        }
    }
    result
}

/// Whether `path` is a folder with no `.git` in it or in any folder above it.
/// Read from disk because a failing `git rev-parse` has other causes too: a
/// repository Git refuses to read is still a repository.
fn in_no_repository(path: &Path) -> bool {
    path.is_dir() && path.ancestors().all(|folder| {
        std::fs::symlink_metadata(folder.join(".git")).is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    })
}

/// Refuse to act on an overlapping legacy cwd when its checkout can no
/// longer be verified. A missing path can hide a pruned nested checkout, so
/// neither a surviving ancestor nor a directory name proves its identity.
pub(crate) fn ensure_workspace_identity(sessions: &[SessionEntry], path: &Path) -> Result<()> {
    let target = identity_path(path);
    let mut registered = Registered::default();
    for session in sessions {
        let cwd = Path::new(&session.cwd);
        if session.worktree_removed {
            continue;
        }
        let normalized = identity_path(cwd);
        if !normalized.starts_with(&target) && !target.starts_with(&normalized) {
            continue;
        }
        // A session in a plain folder above the target (`~/code`, holding
        // the project) is in no checkout, and removing the target leaves its
        // folder where it is.
        if normalized != target && target.starts_with(&normalized) && session.checkout_root().is_none() && in_no_repository(&normalized) {
            continue;
        }
        if cwd.exists() {
            let top = git::run(cwd, &["rev-parse", "--show-toplevel"]).ok()
                .map(|top| identity_path(Path::new(crate::git::path_line(&top))));
            let recorded = session.checkout_root().map(|root| identity_path(Path::new(root))).filter(|root| normalized.starts_with(root));
            // A failed removal can leave the exact recorded checkout behind
            // after Git has removed its .git file. A retry of that exact path
            // remains possible when the project is still a readable repo.
            let project = Path::new(&session.project_path);
            let exact_retry = target == normalized && recorded.as_ref() == Some(&normalized)
                && top.as_ref().is_none_or(|top| *top == identity_path(project))
                && registered.listed(project).is_ok();
            // Git can walk through recreated directories to a surviving
            // parent after a nested worktree was pruned. A legacy descendant
            // cannot prove that parent was its checkout.
            if !exact_retry && top.as_ref().is_none_or(|top| recorded.as_ref().map_or(*top != normalized, |root| root != top)) {
                return Err(format!("Cannot establish the checkout for session ‘{}’ at {}. Nothing was removed.", session.title, cwd.display()));
            }
            continue;
        }
        let records = registered.listed(Path::new(&session.project_path))
            .map_err(|error| format!("Cannot verify the checkout for session ‘{}’: {error}. Nothing was removed.", session.title))?.to_vec();
        if session.checkout_root().is_some_and(|root| normalized.starts_with(identity_path(Path::new(root)))) {
            continue;
        }
        let root = session_checkout_root_in(session, &mut registered);
        // An ancestor record cannot rule out an unregistered nested checkout
        // anywhere in the missing suffix, even if its name matches.
        let known = identity_path(&root) == normalized && records.into_iter().any(|(_, record)| {
            identity_path(&record) == normalized
        });
        if !known {
            return Err(format!("Cannot establish the checkout for session ‘{}’ at {}. Nothing was removed.", session.title, cwd.display()));
        }
    }
    Ok(())
}

/// The sessions among `sessions` that run in the checkout at `path`.
pub(crate) fn sessions_within(sessions: Vec<SessionEntry>, path: &Path) -> Vec<SessionEntry> {
    let target = identity_path(path);
    let mut registered = Registered::default();
    sessions
        .into_iter()
        .filter(|session| {
            // A session's checkout holds its folder, so a folder outside
            // the target is in another checkout, as is one inside a
            // registered checkout nested deeper than the target. Neither
            // needs resolving: the index holds every session of every
            // project, and resolving costs Git runs.
            let cwd = identity_path(Path::new(&session.cwd));
            if !cwd.starts_with(&target) {
                return false;
            }
            if Path::new(&session.cwd).exists() {
                let depth = target.components().count();
                let deeper = registered.of(Path::new(&session.project_path)).iter()
                    .any(|(root, _)| root.components().count() > depth && cwd.starts_with(root));
                if deeper {
                    return false;
                }
            }
            identity_path(&session_checkout_root_in(session, &mut registered)) == target
        })
        .collect()
}

/// The other sessions that would be deleted along with `session_id` when
/// its worktree is removed: every session running in the same checkout,
/// matched the way the delete itself matches them. Empty when the session
/// has no worktree to remove.
pub(crate) fn sessions_sharing_worktree(session_id: &str) -> Result<Vec<SessionEntry>> {
    let entry = index::get(session_id).map_err(err)?;
    if !entry.worktree_removed {
        ensure_workspace_identity(&index::stored().map_err(err)?, Path::new(&entry.cwd))?;
    }
    if entry.worktree_name.is_none() || entry.worktree_removed {
        return Ok(Vec::new());
    }
    let root = session_checkout_root(&entry);
    Ok(sessions_in_workspace(&root)?.into_iter().filter(|session| session.id != entry.id).collect())
}

/// What becomes of the sessions in a workspace that is removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SessionsFate {
    /// Deleting the workspace: its sessions go with it.
    Delete,
    /// Settling: the work has landed, the conversations are kept and move to
    /// the project root.
    Keep,
}

/// What the person confirmed before a workspace is removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Confirmation {
    /// One confirmation: enough only for a workspace the check finds safe,
    /// with no ignored file in it that nothing else has.
    Single,
    /// The same from a dialog that may be older than this runtime. It listed
    /// the ignored files, but does not know that it has to say so.
    SingleShown,
    /// A second confirmation, given for exactly what was shown: the digest
    /// of the check the dialog displayed. If the workspace has changed since
    /// (more to lose, or less), the digest no longer matches and nothing is
    /// removed until the person has seen the new state.
    Shown(String),
    /// A second confirmation from a caller that showed nothing: the CLI's
    /// `--force`, or a remote client's `confirmedUnsafe`.
    Forced,
}

/// A request to remove a workspace, from any entry point.
pub(crate) struct WorkspaceRemoval<'a> {
    pub project_path: &'a str,
    pub path: &'a str,
    pub sessions: SessionsFate,
    pub delete_branch: bool,
    pub confirmation: Confirmation,
    /// The sessions the person was told are in the workspace. When given,
    /// the removal is refused if the workspace holds any other set: a
    /// session added since from another window, the CLI or a remote client
    /// must not be deleted unnamed.
    pub expected_sessions: Option<&'a [String]>,
    pub direct: git::DirectDelete,
    pub fetch: crate::landed::Fetch,
    /// A last look the caller wants taken once the sessions are stopped and
    /// the workspace has been checked again, immediately before the
    /// directory goes. An `Err` says why it stays, and nothing is removed.
    /// For a caller with rules of its own on top of clean-and-merged (the
    /// removal that follows a merged pull request).
    pub guard: Option<&'a dyn Fn() -> Result<()>>,
    pub archive: Option<crate::archive_script::Runner<'a>>,
    pub archive_failure: Option<&'a str>,
    pub archive_retry: Option<&'a str>,
    /// Called only after the archive process has actually started.
    pub archive_started: Option<&'a dyn Fn()>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct WorkspaceRemoved {
    /// The sessions that were in the workspace: deleted, or as they are now
    /// that they have moved to the project root.
    pub sessions: Vec<SessionEntry>,
    pub removal: git::WorktreeRemoval,
    /// Processes found still working in it once its sessions were stopped:
    /// leftover builds were stopped, anything else listed (`stray_processes`).
    pub strays: Vec<crate::stray_processes::Stray>,
    /// The folders it checked out when it was a sparse workspace.
    pub sparse_checkout: Option<Vec<String>>,
}

/// How an error from [`remove_workspace_fallible`] starts when the workspace was left
/// alone because it needs the second confirmation. Callers that can ask for
/// it look for this.
pub(crate) const NEEDS_CONFIRMATION: &str = "This workspace needs a second confirmation before it is removed";

/// How the error starts when the sessions in the workspace are not the ones
/// the person was shown.
pub(crate) const SESSIONS_CHANGED: &str = "The sessions in this workspace changed since it was shown";

fn permitted(landed: &crate::landed::Landed, confirmation: &Confirmation) -> bool {
    landed.loses_nothing()
        || match confirmation {
            Confirmation::Single => false,
            Confirmation::SingleShown => landed.safe,
            Confirmation::Shown(digest) => *digest == landed.digest,
            Confirmation::Forced => true,
        }
}

fn needs_confirmation(landed: &crate::landed::Landed, confirmation: &Confirmation, lead: &str) -> String {
    let losses: Vec<String> = landed.losses.iter().map(|line| format!("• {line}")).collect();
    let changed = if matches!(confirmation, Confirmation::Shown(_)) { " What would be lost is not what was confirmed; this is how it stands now." } else { "" };
    format!("{NEEDS_CONFIRMATION}.{changed} {lead}\n{}", losses.join("\n"))
}

/// The one way a workspace is removed: the workspace menu, settling, the
/// session delete that takes its workspace along, the CLI and remote clients
/// all end here, so they cannot disagree about the rules.
///
/// In order:
///
/// 1. The sessions in the workspace must be the ones the caller named.
/// 2. The clean-and-merged check is made, always, at the moment of removal.
///    A workspace that is not safe needs a second confirmation, and one
///    given in a dialog counts only for the state that dialog showed.
/// 3. `stop` ends what each session runs, and waits.
/// 4. The workspace is read again. Something an agent wrote between the
///    check and its stopping must not be deleted under the earlier verdict.
///    A caller's own `guard` is asked last.
/// 5. The directory is removed. On the safe path git is not forced, so it
///    refuses by itself if the tree is not clean after all.
///
/// A folder that is not on disk (removed by hand, or on a volume that is not
/// mounted) cannot be checked, so it needs the second confirmation too.
#[cfg(test)]
pub(crate) fn remove_workspace(sink: &dyn EventSink, request: &WorkspaceRemoval<'_>, stop: &dyn Fn(&SessionEntry)) -> Result<WorkspaceRemoved> {
    remove_workspace_fallible(sink, request, &|entry| { stop(entry); Ok(()) })
}

/// A stop error leaves the workspace and conversation records intact.
pub(crate) fn remove_workspace_fallible(sink: &dyn EventSink, request: &WorkspaceRemoval<'_>, stop: &dyn Fn(&SessionEntry) -> Result<()>) -> Result<WorkspaceRemoved> {
    let _github_request = crate::github_process::scope();
    let project = crate::paths::canonicalize(request.project_path).unwrap_or_else(|_| PathBuf::from(request.project_path));
    let target = checkout_root(&project, Path::new(request.path));
    if target == project {
        return Err("A project's own checkout cannot be removed.".into());
    }
    let _lease = crate::archive_script::RemovalLease::acquire(&target).map_err(err)?;
    require_resolved_pr_creation(&target)?;
    let affected = sessions_in_workspace(&target)?;
    if let Some(expected) = request.expected_sessions {
        let now: std::collections::BTreeSet<&str> = affected.iter().map(|session| session.id.as_str()).collect();
        let shown: std::collections::BTreeSet<&str> = expected.iter().map(String::as_str).collect();
        if now != shown {
            let titles: Vec<String> = affected.iter().map(|session| format!("• {}", session.title)).collect();
            let list = if titles.is_empty() { "• (none)".to_string() } else { titles.join("\n") };
            return Err(format!("{SESSIONS_CHANGED}. Nothing was removed. It now holds:\n{list}"));
        }
    }
    let mut before = crate::landed::check(&project, &target, request.fetch);
    if before.reused_recent_fetch && !permitted(&before, &request.confirmation) {
        // A recent fetch did not permit removal (for example, the PR merged
        // moments after the dialog fetched); fetch fresh before refusing.
        before = crate::landed::check(&project, &target, crate::landed::Fetch::Fresh);
    }
    if !permitted(&before, &request.confirmation) {
        return Err(needs_confirmation(&before, &request.confirmation, "Nothing was removed."));
    }
    if request.archive.is_none() && target.exists() {
        crate::archive_script::require_no_script(&project).map_err(err)?;
    }
    // From the stop to the end nothing starts in the workspace: a prompt to
    // one of its sessions is refused, and every other session's is admitted
    // as usual while the folder goes (#727). The fetch above was outside it.
    let _removing = admission::fence(admission::Kind::Refuse(admission::WORKSPACE_REMOVED), [admission::Scope::checkout(&target)]);
    for session in &affected {
        stop(session)?;
    }
    crate::archive_script::before_removal(&project, &target, &affected, request.archive_failure, request.archive_retry, request.archive, request.archive_started.unwrap_or(&|| {})).map_err(err)?;
    // Read again now that nothing is running in it. The default branch was
    // fetched a moment ago, so this does not go to the network again.
    let after = crate::landed::check_again(&project, &target, &before);
    if !permitted(&after, &request.confirmation) {
        return Err(needs_confirmation(&after, &request.confirmation, "It changed while its sessions were being stopped. Nothing was removed; its sessions are stopped."));
    }
    // The fetch can take many seconds, and stopping takes a few more: a
    // session started in the workspace meanwhile was not stopped and, when
    // sessions were named, was not named either.
    let now = sessions_in_workspace(&target)?;
    let ids = |sessions: &[SessionEntry]| sessions.iter().map(|session| session.id.clone()).collect::<std::collections::BTreeSet<_>>();
    if ids(&now) != ids(&affected) {
        let titles: Vec<String> = now.iter().map(|session| format!("• {}", session.title)).collect();
        return Err(format!("{SESSIONS_CHANGED}, while it was being checked. Nothing was removed; the sessions that were in it are stopped. It now holds:\n{}", titles.join("\n")));
    }
    if let Some(guard) = request.guard {
        guard()?;
    }
    require_resolved_pr_creation(&target)?;
    let on_disk = std::fs::symlink_metadata(&target).is_ok();
    // What the sessions' tools let go of would run on from a deleted directory.
    let strays = if on_disk { crate::stray_processes::stop_in(&target) } else { Vec::new() };
    if !strays.is_empty() {
        // Programs only: an argument can carry a token or a password.
        let listed: Vec<String> = strays.iter().map(|stray| format!("{} {} ({})", stray.pid, stray.program, if stray.stopped { "stopped" } else { "left running" })).collect();
        log::info!("removing workspace {}: processes still working in it: {}", target.display(), listed.join("; "));
    }
    let removed_workspace = on_disk.then(|| crate::workspace_restore::removal_record(&project, &target));
    let removal = if on_disk {
        let verified_head = if after.safe { after.head.as_deref() } else { None };
        let options = crate::workspaces::DeleteOptions { delete_branch: request.delete_branch, direct: request.direct, verified_head };
        crate::workspaces::delete(&project, &target, options).map_err(err)?
    } else {
        // Not there: only git's record of it is left to clear. Nothing is
        // removed by name, so a directory elsewhere that happens to share
        // the worktree's name is never touched.
        let _ = git::run(&project, &["worktree", "prune"]);
        git::WorktreeRemoval::default()
    };
    let sessions = match request.sessions {
        SessionsFate::Delete => {
            remove_session_entries(&affected)?;
            notify_workspace_deleted(sink, request.project_path, &affected);
            affected
        }
        SessionsFate::Keep => {
            let moved = mark_workspace_sessions_removed(&project, &affected, removed_workspace.as_ref())?;
            notify_workspace_settled(sink, request.project_path, &moved);
            moved
        }
    };
    let sparse_checkout = removed_workspace.and_then(|removed| removed.sparse_checkout);
    Ok(WorkspaceRemoved { sessions, removal, strays, sparse_checkout })
}

/// Record that the workspace these sessions ran in is gone: they keep their
/// conversations and work from the project root from now on.
pub(crate) fn mark_workspace_sessions_removed(project: &Path, affected: &[SessionEntry], removed: Option<&index::RemovedWorkspace>) -> Result<Vec<SessionEntry>> {
    for session in affected { crate::checkpoints::prune(session).map_err(err)?; }
    let affected_ids: std::collections::HashSet<_> = affected.iter().map(|session| session.id.clone()).collect();
    let branch = git::current_branch(project);
    index::update(|sessions| {
        let mut moved = Vec::new();
        for session in sessions {
            if affected_ids.contains(&session.id) {
                index::mark_workspace_removed(session, branch.clone());
                if let Some(removed) = removed { session.removed_workspace = Some(removed.clone()); }
                session.modified = index::now();
                moved.push(session.clone());
            }
        }
        Ok(moved)
    })
    .map_err(err)
}

/// Drop sessions from the index along with their transcript logs,
/// attachments and the agent CLIs' own data for them. Callers stop whatever
/// the tabs were running first.
pub(crate) fn remove_session_entries(doomed: &[SessionEntry]) -> Result<()> {
    if doomed.is_empty() {
        return Ok(());
    }
    // Preserve concurrent-turn uncertainty before the index stops exposing this
    // conversation to other tabs. Failed persistence must leave its evidence intact.
    for session in doomed { crate::checkpoints::prune(session).map_err(err)?; }
    let ids: std::collections::HashSet<&str> = doomed.iter().map(|s| s.id.as_str()).collect();
    let _delivery = crate::store::workstreams::lock_portfolio_delivery().map_err(err)?;
    index::update(|sessions| {
        sessions.retain(|s| !ids.contains(s.id.as_str()));
        Ok(())
    })
    .map_err(err)?;
    let sessions_dir = store::sessions_dir().ok();
    let attachments_dir = store::root().ok().map(|root| root.join("attachments"));
    for session in doomed {
        if let Some(dir) = &sessions_dir {
            let _ = std::fs::remove_dir_all(dir.join(&session.id));
        }
        if let Some(dir) = &attachments_dir {
            let _ = std::fs::remove_dir_all(dir.join(&session.id));
        }
        // Local artifacts published for this session go with it (PRO-245).
        if let Err(error) = crate::artifacts::remove_for_session(&session.id) {
            log::warn!("remove local artifacts of session {}: {error:#}", session.id);
        }
        // A quick chat's scratch directory is found by the session's id, so
        // one that was pointed elsewhere or moved into a project is covered.
        if let Err(error) = store::quick::remove(&session.id) {
            log::warn!("remove the scratch directory of session {}: {error:#}", session.id);
        }
        for tab in &session.tabs {
            crate::outside_work::remove_antigravity_isolated_dir(&session.id, &tab.id);
        }
    }
    // What the agent CLIs kept for these sessions goes with them. Without
    // the index there is no telling what another session still uses, so
    // nothing is removed then.
    match index::stored() {
        Ok(remaining) => {
            let freed = crate::agent_data::remove_for_deleted_sessions(doomed, &remaining);
            if freed > 0 {
                log::info!("removed {freed} bytes of agent data for {} deleted session(s)", doomed.len());
            }
        }
        Err(error) => log::warn!("agent data kept: the session index could not be read: {error:#}"),
    }
    Ok(())
}

/// Metadata changes to one session. `None` leaves a field as it is.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub manual_status: Option<index::ManualStatus>,
    /// What it names is changed; the rest of the choice stays.
    #[serde(default)]
    pub auto_pr: Option<crate::issue_pipeline::auto_pr::Choice>,
    /// Set aside, or with `None` inside brought back. Only from this computer's own windows.
    #[serde(skip)]
    pub set_aside: Option<Option<index::SetAside>>,
}

impl SessionPatch {
    pub fn is_empty(&self) -> bool {
        self.title.is_none() && self.pinned.is_none() && self.archived.is_none() && self.manual_status.is_none() && self.auto_pr.is_none() && self.set_aside.is_none()
    }
}

/// Name a conversation after what it is about, while it still goes by the
/// name it was given automatically: "New session", the first line of its
/// opening prompt, or a name generated from that prompt. Called after each
/// turn; the result is the same every time until the agent writes a title.
///
/// Which name wins (PRO-333): a name led by a ticket/PR reference found in a
/// long opening prompt (`PRO-123 …`, `#456 …`), else the agent's own title
/// (Claude Code writes one into its transcript), else the long prompt's first
/// imperative clause, trimmed ([`crate::session_names`]). A prompt of one
/// sentence with no agent title keeps its first line. A title the reader
/// chose is never replaced, nor one taken from the agent before. A session of
/// one tab shows that tab's title, so the tab takes the name too unless the
/// reader named it. `None` when nothing changes.
pub(crate) fn adopt_agent_title(session_id: &str) -> Result<Option<SessionEntry>> {
    let Some(session) = index::find(session_id).map_err(err)? else { return Ok(None) };
    if session.tabs.len() == 1 && session.tabs[0].follow.title_pinned {
        return Ok(None);
    }
    let transcript = session.tabs.iter()
        .filter(|tab| tab.harness == "claude")
        // Where the account the tab runs on wrote it (#980).
        .filter_map(|tab| crate::agent_data::locate_claude(tab, &session.cwd, tab.provider_session_id.as_deref()?))
        .find(|path| path.is_file());
    // The app's own log holds the prompt as it was typed, for every agent.
    let first = store::conversation_titles::first_title_request(&session)
        .or_else(|| transcript.as_deref().and_then(crate::harness::claude::transcript::first_prompt))
        .unwrap_or_default();
    if !automatic_session_title(&session, &first) {
        return Ok(None);
    }
    let agent_title = transcript.as_deref().and_then(crate::harness::claude::transcript::ai_title);
    let title = crate::session_names::chosen_name(&first, agent_title)
        .or_else(|| is_placeholder_title(&session).then(|| store::conversation_titles::request_title(&first)).flatten());
    let Some(title) = title else { return Ok(None) };
    let named = |s: &SessionEntry| s.title == title && (s.tabs.len() != 1 || s.tabs[0].follow.title_pinned || s.tabs[0].title.as_deref() == Some(title.as_str()));
    if named(&session) {
        return Ok(None);
    }
    index::update_session(session_id, |s| {
        // The reader may have renamed it since it was read.
        if !automatic_session_title(s, &first) || named(s) || (s.tabs.len() == 1 && s.tabs[0].follow.title_pinned) {
            return Ok(None);
        }
        s.title = title.clone();
        if let [tab] = s.tabs.as_mut_slice() {
            tab.title = Some(title.clone());
        }
        Ok(Some(s.clone()))
    })
    .map_err(err)
}

/// Give each tab the name made for it, as the phone is sent it
/// (`summaries::generated_tab_titles`): a lone tab its session's title, a
/// tab beside others the name of the conversation it holds. A tab the reader
/// named keeps its own; every other title is one the app made (the first
/// words of its request, or an earlier name), so it may be replaced. The
/// tab strip, the sidebar and the phone then all read the same title.
pub(crate) fn adopt_tab_titles(session_id: &str) -> Result<Option<SessionEntry>> {
    let Some(session) = index::find(session_id).map_err(err)? else { return Ok(None) };
    let titles = crate::summaries::generated_tab_titles(&session);
    // Each name is for the conversation its tab held when it was made.
    let made: Vec<(String, Option<String>, String)> = session
        .tabs
        .iter()
        .filter(|tab| !tab.follow.title_pinned)
        .filter_map(|tab| {
            let title = titles.get(&tab.id)?;
            (tab.title.as_deref() != Some(title.as_str())).then(|| (tab.id.clone(), tab.follow.conversation.clone(), title.clone()))
        })
        .collect();
    if made.is_empty() {
        return Ok(None);
    }
    index::update_session(session_id, |s| {
        let mut changed = false;
        for (tab_id, conversation, title) in &made {
            // The reader may have named it, or it moved to another conversation, since it was read.
            let Some(tab) = s.tab_mut(tab_id).filter(|tab| !tab.follow.title_pinned && tab.follow.conversation == *conversation) else { continue };
            if tab.title.as_deref() != Some(title.as_str()) {
                tab.title = Some(title.clone());
                changed = true;
            }
        }
        Ok(changed.then(|| s.clone()))
    })
    .map_err(err)
}

/// Where the entry records a title someone gave it: with Rename in a window, from a phone, or with the CLI. Not every
/// way pins the tab's name too, and a given name may read like one the app makes, so its words do not tell.
const GIVEN_TITLE_KEY: &str = "givenTitle";

/// Whether `session` goes by a title someone gave it, which nothing the app makes up replaces.
pub(crate) fn has_given_title(session: &SessionEntry) -> bool {
    session.unknown.get(GIVEN_TITLE_KEY).and_then(|value| value.as_str()) == Some(session.title.as_str())
}

/// Whether `session` still carries a placeholder title made before anything
/// was asked in it (`""`, `"New session"`, `"Quick chat"`, or a plain bot
/// chat's `"Chat with <bot>"`, PRO-585).
pub(crate) fn is_placeholder_title(session: &SessionEntry) -> bool {
    if has_given_title(session) {
        return false;
    }
    let title = session.title.trim();
    title.is_empty()
        || title == "New session"
        || title == QUICK_CHAT_TITLE
        || crate::names::is_worktree_name(title)
        || crate::bots::chat::is_default_chat_title(session)
}

/// Whether `session`'s title may be replaced by an adopted title from its
/// first request or agent. System-owned bot chat titles (home chat, channel
/// chats, duty runs) are never replaced (PRO-585).
pub(crate) fn automatic_session_title(session: &SessionEntry, first_prompt: &str) -> bool {
    if crate::bots::chat::has_fixed_title(session) || has_given_title(session) {
        return false;
    }
    // A title written for the session from its opening message is kept, even
    // when it happens to begin like the message (`session_title`).
    if session.unknown.get(crate::session_title::GENERATED_KEY).and_then(|v| v.as_str()) == Some(session.title.as_str()) {
        return false;
    }
    is_placeholder_title(session) || automatic_title(&session.title, first_prompt)
}

/// Whether `title` is one the app made up: the untitled default, the opening
/// prompt's first line (cut short, with or without an attribution envelope,
/// leading slash command, or stripped conversational/politeness leaders as in
/// desktop `initialSessionTitle`), or the name generated from that prompt.
fn automatic_title(title: &str, first_prompt: &str) -> bool {
    let title = title.trim();
    let title_lower = title.to_lowercase();
    let stripped = crate::store::conversation_titles::title_request(first_prompt);
    let prompt_body = crate::session_names::body(first_prompt);
    let desktop_60 = crate::session_names::initial_session_title(first_prompt, 60);
    let desktop_80 = crate::session_names::initial_session_title(first_prompt, 80);
    let matches_opening_line = |source: &str| {
        source
            .trim()
            .lines()
            .next()
            .is_some_and(|line| line.trim().to_lowercase().starts_with(&title_lower))
    };
    title.is_empty()
        || title == "New session"
        || title == QUICK_CHAT_TITLE
        || matches_opening_line(first_prompt)
        || matches_opening_line(prompt_body)
        || matches_opening_line(&stripped)
        || (!desktop_60.is_empty() && desktop_60.eq_ignore_ascii_case(title))
        || (!desktop_80.is_empty() && desktop_80.eq_ignore_ascii_case(title))
        || crate::store::conversation_titles::initial_title(first_prompt).is_some_and(|name| name == title)
        || crate::store::conversation_titles::request_title(first_prompt).is_some_and(|name| name == title)
        || crate::session_names::generated_name(first_prompt).is_some_and(|name| name == title)
}

/// Apply a [`SessionPatch`] and return the updated entry.
pub(crate) fn update_session_meta(session_id: &str, patch: &SessionPatch) -> Result<SessionEntry> {
    let _delivery = if patch.archived == Some(true) {
        Some(crate::store::workstreams::lock_portfolio_delivery().map_err(err)?)
    } else {
        None
    };
    // Read before the index is held: it asks Git.
    let switched_on = patch.auto_pr.is_some_and(|choice| choice.on == Some(true)).then(|| crate::outside_code::switched_on_for(session_id));
    index::update_session(session_id, |s| {
        if let Some(title) = &patch.title {
            let before = std::mem::replace(&mut s.title, title.clone());
            // An emptied one gives the choice back to the app.
            if title.trim().is_empty() {
                s.unknown.remove(GIVEN_TITLE_KEY);
            } else {
                s.unknown.insert(GIVEN_TITLE_KEY.into(), title.clone().into());
                // The lists show a one-tab session by its tab. A window renames that too; a phone and the CLI do not.
                if let [tab] = s.tabs.as_mut_slice() {
                    // One a person named goes along while both bear the same name: it was given to the chat.
                    if !tab.follow.title_pinned {
                        keep_generated_title(tab, title);
                        tab.title = Some(title.clone());
                    } else if tab.title.as_deref() == Some(before.as_str()) {
                        tab.title = Some(title.clone());
                    }
                }
            }
        }
        if let Some(pinned) = patch.pinned {
            s.pinned = pinned;
        }
        if let Some(status) = patch.manual_status {
            s.manual_status = Some(status);
        }
        if let Some(choice) = patch.auto_pr {
            s.auto_pr = s.auto_pr.with(choice);
            if let Some(from) = switched_on.clone() { crate::outside_code::keep_switched_on(s, from); }
        }
        if let Some(set_aside) = &patch.set_aside {
            s.set_aside = set_aside.clone();
        }
        // A person's archive, as every other way in or out marks it (#718).
        if let Some(archived) = patch.archived {
            crate::session_archive::mark(s, archived, crate::session_archive::By::Person, &index::now());
        }
        Ok(s.clone())
    })
    .map_err(err)
}

/// Add an agent tab to a session and make it the active one.
pub(crate) fn add_tab_entry(session_id: &str, tab: &NewTab) -> Result<TabEntry> {
    add_tab_entry_on(session_id, tab, None)
}

/// [`add_tab_entry`] on `account` (#980). Not asked, the tab starts on the
/// account another tab of its agent in the session asked for.
pub(crate) fn add_tab_entry_on(session_id: &str, tab: &NewTab, account: Option<&str>) -> Result<TabEntry> {
    insert_tab_entry(session_id, tab, account, new_tab_entry(tab), true)
}

/// [`add_tab_entry`] for a tab that goes on with `with`'s work, or looks at it.
pub(crate) fn add_tab_entry_beside(session_id: &str, tab: &NewTab, with: &TabEntry) -> Result<TabEntry> {
    let mut entry = new_tab_entry(tab);
    crate::outside_work::carry(with, &mut entry);
    insert_tab_entry(session_id, tab, None, entry, true)
}

/// The tab entry key that names the live Swarm Mode worker a tab was opened
/// for (`swarmWorker`, the worker's handle). The app reads a tab as a
/// worker's from this, never from its title, which the reader may give any
/// tab. Kept among the entry's unknown fields, so a build that knows nothing
/// of swarms carries it along unchanged.
pub const TAB_SWARM_WORKER: &str = "swarmWorker";

/// Add a live Swarm Mode worker's tab (`@name`) to a session. Unlike
/// [`add_tab_entry_on`], the session's active tab stays where it is: a worker
/// runs in the background, and the reader opens its tab from the Swarm panel
/// when they want to watch it. Only a session with no active tab to keep
/// makes the worker's its active one.
#[cfg(test)]
pub(crate) fn add_swarm_worker_tab_entry(session_id: &str, tab: &NewTab, worker_name: &str) -> Result<TabEntry> {
    add_swarm_worker_tab_entry_with_cwd(session_id, tab, worker_name, None)
}

pub(crate) fn add_swarm_worker_tab_entry_with_cwd(
    session_id: &str,
    tab: &NewTab,
    worker_name: &str,
    cwd: Option<&str>,
) -> Result<TabEntry> {
    let name = worker_name.trim().trim_start_matches('@');
    if name.is_empty() {
        return Err("A swarm worker's tab needs the worker's name.".into());
    }
    let resolved_cwd = match cwd.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let candidate = std::path::PathBuf::from(raw);
            let candidate = if candidate.is_relative() {
                let session = index::get(session_id)
                    .map_err(|e| format!("Session '{session_id}' not found: {e}"))?;
                std::path::Path::new(&session.cwd).join(candidate)
            } else {
                candidate
            };
            let canonical = crate::paths::canonicalize(&candidate)
                .map_err(|e| format!("Worker directory '{raw}' could not be resolved: {e}"))?;
            if !canonical.is_dir() {
                return Err(format!(
                    "Worker directory '{}' does not exist or is not a directory.",
                    canonical.display()
                ));
            }
            Some(canonical.to_string_lossy().into_owned())
        }
        None => None,
    };
    let mut t = new_tab_entry(tab);
    t.title = Some(format!("@{name}"));
    t.follow.title_pinned = true;
    t.unknown.insert(TAB_SWARM_WORKER.into(), serde_json::Value::String(name.to_string()));
    if let Some(dir) = resolved_cwd {
        t.set_cwd_override(Some(dir));
    }
    insert_tab_entry(session_id, tab, None, t, false)
}

/// Put `t`, made from `tab`, into the session. `focus` makes it the active
/// tab; without it the active tab moves only when there is none to keep.
fn insert_tab_entry(session_id: &str, tab: &NewTab, account: Option<&str>, mut t: TabEntry, focus: bool) -> Result<TabEntry> {
    validate_transport(tab)?;
    let account = requested_account(account)?;
    index::update_session(session_id, |s| {
        // A new tab of a session that works for a bot starts within its access (PRO-468).
        if let Some(limit) = crate::bots::chat::tab_limit(s, &t) {
            t.permission_mode = limit.clamp(&t.permission_mode);
        }
        let harness = t.harness.clone();
        set_tab_account(&mut t, account.as_deref().or_else(|| inherited_account(s, &harness)));
        let keeps_active = s.active_tab.as_deref().is_some_and(|active| s.tab(active).is_some());
        s.tabs.push(t.clone());
        if focus || !keeps_active {
            s.active_tab = Some(t.id.clone());
        }
        Ok(())
    })
    .map_err(err)?;
    Ok(t)
}

/// Close an agent tab: it leaves its session, and nothing of a conversation
/// is deleted. A tab that holds one (a log, or a conversation of the agent's
/// own) stays reopenable with [`reopen_tab_entry`]; only a tab with nothing
/// in it, or one pushed out by newer closed tabs, loses its log. The caller
/// stops what the tab was running first.
pub(crate) fn close_tab_entry(session_id: &str, tab_id: &str) -> Result<()> {
    let session = index::get(session_id).map_err(err)?;
    let has_log = store::log_path(session_id, tab_id).is_ok_and(|path| {
        std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 0) || store::unsaved::waiting(&path).is_some()
    });
    let keep = has_log || session.tab(tab_id).is_some_and(|tab| tab.provider_session_id.is_some());
    for (session_id, tab_id) in index::close_tab(session_id, tab_id, keep).map_err(err)? {
        if let Ok(path) = store::log_path(&session_id, &tab_id) {
            let _ = std::fs::remove_file(path);
        }
        crate::outside_work::remove_antigravity_isolated_dir(&session_id, &tab_id);
    }
    Ok(())
}

/// Bring a closed tab back into its session, with its conversation.
pub(crate) fn reopen_tab_entry(session_id: &str, tab_id: &str) -> Result<TabEntry> {
    index::reopen_tab(session_id, tab_id).map_err(err)
}

/// Keep the name `tab` goes by now, before `next` takes its place, for when the reader takes theirs away again. A
/// window renames the session and then its tab: the second finds `next` there already, and the first name stays kept.
fn keep_generated_title(tab: &mut TabEntry, next: &str) {
    if let Some(prev) = tab.title.as_deref().map(str::trim).filter(|prev| !prev.is_empty() && *prev != next.trim()) {
        let prev = prev.to_string();
        tab.unknown.insert("generatedTitle".into(), serde_json::Value::String(prev));
    }
}

/// Give an agent tab the reader's own title: its name from then on, whatever
/// runs in the tab and whichever conversation it moves on to (#437). `None`
/// or a blank one takes it away, and the tab goes by the first request of
/// the conversation it holds again.
pub(crate) fn rename_tab_entry(session_id: &str, tab_id: &str, title: Option<String>) -> Result<()> {
    let title = title.map(|title| title.trim().to_string()).filter(|title| !title.is_empty());
    let reset = title.is_none();
    let mut restored_generated: Option<String> = None;
    index::update_tab(session_id, tab_id, |tab| {
        if let Some(next) = title {
            if !tab.follow.title_pinned {
                keep_generated_title(tab, &next);
            }
            tab.follow.title_pinned = true;
            tab.title = Some(next);
        } else {
            tab.follow.title_pinned = false;
            restored_generated = tab
                .unknown
                .remove("generatedTitle")
                .and_then(|value| value.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string));
            tab.title = restored_generated.clone();
        }
        Ok(())
    })
    .map_err(err)?;
    if reset && restored_generated.is_none() {
        let _ = store::conversation_titles::name_tab(session_id, tab_id);
    }
    Ok(())
}

/// The session's own title, and whether that was given, from before its only tab was named: for when that name is
/// taken away again.
const TITLE_BEFORE_KEY: &str = "titleBeforeTab";

/// A person names a tab, in a window or on a phone. The only tab's name is the chat's: the session takes it too, as a
/// tab takes its session's in [`update_session_meta`], since some lists go by the one and some by the other. Beside
/// other tabs it is the tab's alone. Taken away again, the session goes by the title it had before.
pub(crate) fn name_tab_by_person(session_id: &str, tab_id: &str, title: Option<String>) -> Result<()> {
    let title = title.map(|title| title.trim().to_string()).filter(|title| !title.is_empty());
    let before = index::get(session_id).map_err(err)?.tab(tab_id).and_then(|tab| tab.title.clone());
    rename_tab_entry(session_id, tab_id, title.clone())?;
    index::update(|sessions| {
        let Some(session) = sessions.iter_mut().find(|session| session.id == session_id && session.tabs.len() == 1) else { return Ok(()) };
        if let Some(title) = title {
            if session.title != title {
                let own = std::mem::replace(&mut session.title, title.clone());
                let given = session.unknown.contains_key(GIVEN_TITLE_KEY);
                session.unknown.entry(TITLE_BEFORE_KEY.into()).or_insert(serde_json::json!({ "title": own, "given": given }));
            }
            session.unknown.insert(GIVEN_TITLE_KEY.into(), title.into());
        } else if let Some(own) = session.unknown.remove(TITLE_BEFORE_KEY) {
            // Named otherwise since: that name is not this one's to take away.
            if let Some(title) = own["title"].as_str().filter(|_| before.as_deref() == Some(session.title.as_str())) {
                session.title = title.to_string();
                if own["given"] == true {
                    session.unknown.insert(GIVEN_TITLE_KEY.into(), title.into());
                } else {
                    session.unknown.remove(GIVEN_TITLE_KEY);
                }
            }
        }
        Ok(())
    })
    .map_err(err)
}

/// Delete one session: its index entry, logs, attachments and the agents'
/// own data for it. Nothing else goes: not its workspace, and never another
/// session, whatever they share. A workspace is removed only through
/// [`remove_workspace_fallible`]. `stop` ends what the session's tabs are running.
pub(crate) fn delete_session_blocking(sink: &dyn EventSink, session_id: &str, stop: &dyn Fn(&SessionEntry)) -> Result<SessionEntry> {
    delete_session_blocking_fallible(sink, session_id, &|entry| { stop(entry); Ok(()) })
}

/// A stop error leaves the workspace and conversation records intact.
pub(crate) fn delete_session_blocking_fallible(sink: &dyn EventSink, session_id: &str, stop: &dyn Fn(&SessionEntry) -> Result<()>) -> Result<SessionEntry> {
    let entry = index::get(session_id).map_err(err)?;
    let _deleting = admission::fence(admission::Kind::Refuse(admission::SESSION_DELETED), [admission::Scope::Session(entry.id.clone())]);
    stop(&entry)?;
    remove_session_entries(std::slice::from_ref(&entry))?;
    notify_sessions_deleted(sink, std::slice::from_ref(&entry));
    Ok(entry)
}

/// The workspace a session would take along if asked to: a worktree (not the
/// project's own checkout) that still exists in the index for this session
/// and that no other session runs in. `None` when there is none, or when
/// other sessions use it.
pub(crate) fn sole_workspace_of(session_id: &str) -> Result<Option<String>> {
    let entry = index::get(session_id).map_err(err)?;
    if !entry.worktree_removed {
        ensure_workspace_identity(&index::stored().map_err(err)?, Path::new(&entry.cwd))?;
    }
    if entry.worktree_name.is_none() || entry.worktree_removed {
        return Ok(None);
    }
    let root = session_checkout_root(&entry);
    let project = crate::paths::canonicalize(&entry.project_path).unwrap_or_else(|_| PathBuf::from(&entry.project_path));
    if root == project {
        return Ok(None);
    }
    Ok(sessions_sharing_worktree(session_id)?.is_empty().then(|| root.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use crate::paths::Canonical;
    fn pull_request_sessions_require_an_isolated_target() {
        let valid = serde_json::json!({ "projectPath": "/repo", "useWorktree": true, "checkoutPr": 12, "tab": { "harness": "claude" } });
        assert!(super::validate_session_target(&serde_json::from_value(valid.clone()).unwrap()).is_ok());
        for (key, value) in [("checkoutPr", serde_json::json!(0)), ("useWorktree", serde_json::json!(false)), ("onMain", serde_json::json!(true)), ("cwd", serde_json::json!("/repo")), ("checkoutBranch", serde_json::json!("main")), ("baseRef", serde_json::json!("main")), ("tab", serde_json::Value::Null)] {
            let mut invalid = valid.clone();
            invalid[key] = value;
            assert!(super::validate_session_target(&serde_json::from_value(invalid).unwrap()).is_err(), "accepted conflicting {key}");
        }
    }

    use super::*;

    fn native_codex_is_for_codex_conversations_a_person_starts_in_a_mode_it_can_serve() {
        let tab = |harness: &str, mode: Option<&str>| NewTab { transport: Default::default(), harness: harness.into(), model: String::new(), effort: None, permission_mode: mode.map(Into::into) };
        let chosen = |mut tab: NewTab, background: bool| { native_codex(&mut tab, background); tab.transport };
        for mode in [None, Some("auto"), Some("plan"), Some("acceptEdits"), Some("bypassPermissions")] {
            assert_eq!(chosen(tab("codex", mode), false), index::AgentTransport::ExperimentalCodexStdio, "{mode:?}");
        }
        assert_eq!(chosen(tab("codex", Some("manual")), false), index::AgentTransport::Pty, "Ask every time stays on the terminal");
        assert_eq!(chosen(tab("codex", None), true), index::AgentTransport::Pty, "the Native Codex setting leaves background transport selection alone");
        assert_eq!(chosen(tab("claude", None), false), index::AgentTransport::Pty);

        let _home = store::temp_home();
        let mut off = tab("codex", None);
        select_non_pty_structured_or_native_codex(&mut off, false);
        assert_eq!(off.transport, index::AgentTransport::Pty, "off unless turned on");
        let mut settings = store::settings::load();
        settings.experimental.native_codex = true;
        store::settings::save(&settings).unwrap();
        let mut issue = NewSession { parent: None, section_id: None, project_path: "/p".into(), title: None, use_worktree: false, worktree_name: None, base_ref: None, checkout_branch: None, checkout_pr: None, on_main: true, issue: None, automation: None, cwd: None, tab: Some(tab("codex", None)), orchestrate: false };
        select_non_pty_structured_or_native_codex_session(&mut issue);
        assert_eq!(issue.tab.as_ref().unwrap().transport, index::AgentTransport::ExperimentalCodexStdio);
        issue.tab = Some(tab("codex", None));
        issue.issue = Some(IssueRef { provider: "github".into(), id: "1".into(), identifier: "#1".into(), title: "t".into(), url: "u".into() });
        select_non_pty_structured_or_native_codex_session(&mut issue);
        assert_eq!(issue.tab.unwrap().transport, index::AgentTransport::Pty);

        // Non-PTY offered agents (like Antigravity) always route to StructuredStdio
        // on mobile/CLI/transfer/bot paths while preserving PTY defaults for Claude/Codex.
        let mut agy = tab("antigravity", None);
        select_non_pty_structured_or_native_codex(&mut agy, false);
        assert_eq!(agy.transport, index::AgentTransport::StructuredStdio);
        assert!(should_upgrade_legacy_antigravity_tab("antigravity"));
        assert!(!should_upgrade_legacy_antigravity_tab("opencode"));
        let mut claude = tab("claude", None);
        select_non_pty_structured_or_native_codex(&mut claude, false);
        assert_eq!(claude.transport, index::AgentTransport::Pty);
        let mut codex = tab("codex", None);
        select_non_pty_structured_or_native_codex(&mut codex, false);
        assert_eq!(codex.transport, index::AgentTransport::ExperimentalCodexStdio);

        settings.experimental.experimental_legacy_pty_agent = true;
        store::settings::save(&settings).unwrap();
        let mut agy_legacy = tab("antigravity", None);
        select_non_pty_structured_or_native_codex(&mut agy_legacy, false);
        assert_eq!(agy_legacy.transport, index::AgentTransport::Pty);
        assert!(!should_upgrade_legacy_antigravity_tab("antigravity"));
    }

    /// A quick chat is kept while the reader has a shell open in it. The
    /// shell that takes an exited agent's place is in the tab's own pane,
    /// and counts as much as a terminal opened beside the tab (#437).
    fn a_shell_in_a_tab_that_became_a_terminal_is_a_shell_in_use() {
        let session: SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "quick", "projectPath": "/p", "cwd": "/p", "title": "t", "created": "x", "modified": "y",
            "tabs": [
                { "id": "agent", "harness": "claude", "created": "x" },
                { "id": "was-agent", "harness": "claude", "created": "x", "front": "terminal" },
            ],
        }))
        .unwrap();
        assert!(!has_shell_in_use(&session, &[], |_| false));
        assert!(has_shell_in_use(&session, &["quick"], |_| false));
        assert!(!has_shell_in_use(&session, &["another"], |_| false));
        // Only the pane of a tab that is a terminal is a shell: an agent's own pane is the agent.
        assert!(!has_shell_in_use(&session, &[], |pane| pane == "tab:agent"));
        assert!(has_shell_in_use(&session, &[], |pane| pane == "tab:was-agent"));
    }
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Arc;

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path();
        git::run(p, &["init", "-q", "-b", "main"]).unwrap();
        git::run(p, &["config", "user.email", "t@example.com"]).unwrap();
        git::run(p, &["config", "user.name", "T"]).unwrap();
        std::fs::write(p.join("a.txt"), "hello\n").unwrap();
        git::run(p, &["add", "."]).unwrap();
        git::run(p, &["commit", "-q", "-m", "init"]).unwrap();
        dir
    }

    fn worktree_session(project: &Path) -> SessionEntry {
        create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: None,
            use_worktree: true,
            base_ref: None,
            worktree_name: None,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            issue: None,
            automation: None,
            cwd: None,
            tab: Some(NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
            orchestrate: false,
        })
        .unwrap()
    }

    fn said(session_id: &str, tab_id: &str, text: &str) -> PathBuf {
        let path = store::log_path(session_id, tab_id).unwrap();
        store::append_line(&path, &serde_json::json!({"payload": {"type": "user_message", "text": text}}).to_string()).unwrap();
        path
    }

    fn two_tab_session() -> SessionEntry {
        let session: SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "s", "projectPath": "/p", "cwd": "/p", "title": "t", "created": "x", "modified": "x", "activeTab": "talked",
            "tabs": [{"id": "talked", "harness": "claude", "created": "x"}, {"id": "empty", "harness": "codex", "created": "x"}]
        }))
        .unwrap();
        index::update(|sessions| {
            sessions.push(session.clone());
            Ok(())
        })
        .unwrap();
        session
    }

    fn closing_a_tab_deletes_nothing_of_its_conversation_and_it_reopens_with_it() {
        let _home = crate::store::temp_home();
        two_tab_session();
        let log = said("s", "talked", "Please fix the login loop");

        close_tab_entry("s", "talked").unwrap();
        assert_eq!(index::get("s").unwrap().tabs.iter().map(|tab| tab.id.as_str()).collect::<Vec<_>>(), ["empty"]);
        assert!(log.exists(), "a close deletes nothing from disk");
        assert_eq!(index::tab_state().unwrap().closed.len(), 1);

        let back = reopen_tab_entry("s", "talked").unwrap();
        assert_eq!(back.id, "talked");
        assert_eq!(std::fs::read_to_string(&log).unwrap().lines().count(), 1, "the same log, as it was");
        assert_eq!(index::get("s").unwrap().active_tab.as_deref(), Some("talked"));

        // A tab nobody ever said anything in has nothing to bring back: it is simply gone.
        close_tab_entry("s", "empty").unwrap();
        assert!(index::tab_state().unwrap().closed.is_empty());
        assert!(reopen_tab_entry("s", "empty").is_err());
    }

    fn only_a_closed_tab_pushed_out_by_newer_ones_loses_its_log() {
        let _home = crate::store::temp_home();
        two_tab_session();
        let kept = index::CLOSED_TABS_KEPT;
        let mut logs = Vec::new();
        for n in 0..=kept {
            let id = format!("t{n}");
            index::update_session("s", |session| {
                let mut tab = session.tabs[0].clone();
                tab.id = id.clone();
                session.tabs.push(tab);
                Ok(())
            })
            .unwrap();
            logs.push(said("s", &id, "hello"));
            close_tab_entry("s", &id).unwrap();
        }
        assert!(!logs[0].exists(), "the oldest closed tab made room");
        assert!(logs[1..].iter().all(|log| log.exists()));
        assert_eq!(index::tab_state().unwrap().closed.len(), kept);
    }

    fn a_renamed_tab_keeps_the_readers_title_until_it_is_reset() {
        let _home = crate::store::temp_home();
        two_tab_session();
        said("s", "talked", "Please fix the login loop");
        let title = || index::get("s").unwrap().tab("talked").unwrap().title.clone();

        let pinned = || index::get("s").unwrap().tab("talked").unwrap().follow.title_pinned;
        rename_tab_entry("s", "talked", Some("  My review  ".into())).unwrap();
        assert_eq!(title().as_deref(), Some("My review"));
        // It is the reader's: the tab's name whatever comes to run in it (#437).
        assert!(pinned());
        // A later request never renames a tab the reader named.
        said("s", "talked", "Now rewrite everything");
        assert!(store::conversation_titles::name_tab("s", "talked").unwrap().is_none());
        assert_eq!(title().as_deref(), Some("My review"));

        // Reset: it goes by its first request again, and the naming is the app's once more.
        rename_tab_entry("s", "talked", None).unwrap();
        assert_eq!(title().as_deref(), Some("Fix the login loop"));
        assert!(!pinned());
        // A blank title is a reset too; a tab with nothing said has no title to fall back to.
        rename_tab_entry("s", "empty", Some("Scratch".into())).unwrap();
        rename_tab_entry("s", "empty", Some("   ".into())).unwrap();
        assert_eq!(index::get("s").unwrap().tab("empty").unwrap().title, None);
        assert!(rename_tab_entry("s", "no-such-tab", Some("x".into())).is_err());
    }

    fn failed_fetch_warning_survives_session_storage() {
        let _home = crate::store::temp_home();
        let project = repo();
        let missing = project.path().join("missing-remote");
        git::run(project.path(), &["remote", "add", "origin", missing.to_str().unwrap()]).unwrap();
        let session = worktree_session(project.path());
        let stored = index::get(&session.id).unwrap();
        let base = stored.worktree_base.unwrap();
        assert!(!base.fetched);
        assert!(base.warning.unwrap().contains("may be out of date"));
        assert_eq!(Some(base.commit), git::head_commit(Path::new(&session.cwd)));
    }

    fn named_request(project: &Path, title: Option<&str>) -> NewSession {
        serde_json::from_value(serde_json::json!({
            "projectPath": project, "title": title, "useWorktree": true,
            "tab": { "harness": "codex" },
        })).unwrap()
    }

    fn only_a_made_up_title_gives_way_to_the_agents() {
        assert!(super::automatic_title("New session", ""));
        assert!(super::automatic_title("We can work on PRD", "We can work on PRD here\nand more"));
        assert!(!super::automatic_title("Pricing notes", "We can work on PRD here"));
        let long = "Implement PRO-123: short names. Read the code first.";
        let generated = crate::session_names::generated_name(long).unwrap();
        assert!(super::automatic_title(&generated, long));
    }

    fn one_tab_session(title: &str, harness: &str) {
        let session: SessionEntry = serde_json::from_value(serde_json::json!({
            "id": "n", "projectPath": "/p", "cwd": "/p", "title": title, "created": "x", "modified": "x", "activeTab": "only",
            "tabs": [{"id": "only", "harness": harness, "created": "x"}]
        }))
        .unwrap();
        index::update(|sessions| {
            sessions.push(session);
            Ok(())
        })
        .unwrap();
    }

    fn names(session_id: &str) -> (String, Option<String>) {
        let session = index::get(session_id).unwrap();
        (session.title.clone(), session.tabs[0].title.clone())
    }

    /// The phone renamed the only tab, and the lists that go by the session's title kept the old name.
    #[test]
    fn a_chat_named_by_its_only_tab_goes_by_that_name_everywhere_until_it_is_taken_away() {
        let _home = crate::store::temp_home();
        one_tab_session("Sweep the yard", "codex");
        let both = |name: &str| (name.to_string(), Some(name.to_string()));
        name_tab_by_person("n", "only", Some("  The printer ".into())).unwrap();
        assert_eq!(names("n"), both("The printer"));
        name_tab_by_person("n", "only", Some("The scanner".into())).unwrap();
        assert_eq!(names("n"), both("The scanner"));
        name_tab_by_person("n", "only", None).unwrap();
        assert_eq!(names("n").0, "Sweep the yard", "its first name, not the one between");
        assert!(!index::get("n").unwrap().unknown.contains_key(GIVEN_TITLE_KEY), "nobody gave it that one");
    }

    /// Named by its tab, then by the command, which knows only the session: one name still.
    #[test]
    fn a_session_renamed_after_its_only_tab_takes_the_tab_along() {
        let _home = crate::store::temp_home();
        one_tab_session("Sweep the yard", "codex");
        name_tab_by_person("n", "only", Some("The printer".into())).unwrap();
        update_session_meta("n", &SessionPatch { title: Some("By command".into()), ..Default::default() }).unwrap();
        assert_eq!(names("n"), ("By command".into(), Some("By command".into())));
    }

    /// A name a person gave wins over the one made from the first words, whichever of the two they renamed.
    #[test]
    fn a_name_given_by_the_tab_or_the_session_is_not_replaced_after_a_turn() {
        for by_tab in [true, false] {
            let _home = crate::store::temp_home();
            one_tab_session("You are the owner's chief of staff for the company.", "codex");
            if by_tab {
                name_tab_by_person("n", "only", Some("Inbox".into())).unwrap();
            } else {
                update_session_meta("n", &SessionPatch { title: Some("Inbox".into()), ..Default::default() }).unwrap();
            }
            said("n", "only", LONG_PROMPT);
            store::conversation_titles::name_tab("n", "only").unwrap();
            adopt_agent_title("n").unwrap();
            adopt_tab_titles("n").unwrap();
            assert_eq!(names("n"), ("Inbox".into(), Some("Inbox".into())), "by its tab: {by_tab}");
        }
    }

    #[test]
    fn a_tab_named_beside_others_leaves_the_sessions_name_alone() {
        let _home = crate::store::temp_home();
        two_tab_session();
        let before = index::get("s").unwrap().title;
        name_tab_by_person("s", "talked", Some("My review".into())).unwrap();
        let session = index::get("s").unwrap();
        assert_eq!((&session.title, session.tab("talked").unwrap().title.as_deref()), (&before, Some("My review")));
    }

    const LONG_PROMPT: &str = "You are the owner's chief of staff for the company.\nPlease triage the support inbox every morning, then report.";

    fn a_session_from_a_long_prompt_gets_a_short_name_for_any_agent() {
        let _home = crate::store::temp_home();
        one_tab_session("You are the owner's chief of staff for the company.", "codex");
        said("n", "only", LONG_PROMPT);
        store::conversation_titles::name_tab("n", "only").unwrap();
        let named = adopt_agent_title("n").unwrap().expect("renamed");
        assert_eq!(named.title, "Triage the support inbox every morning");
        // The row of a one-tab session shows the tab's title: it says the same.
        assert_eq!(named.tabs[0].title.as_deref(), Some("Triage the support inbox every morning"));
        // Computed once: later turns change nothing.
        assert!(adopt_agent_title("n").unwrap().is_none());
        // A sidebar rename is the reader's and is never replaced.
        rename_tab_entry("n", "only", Some("Inbox".into())).unwrap();
        update_session_meta("n", &SessionPatch { title: Some("Inbox".into()), ..Default::default() }).unwrap();
        assert!(adopt_agent_title("n").unwrap().is_none());
        assert_eq!(index::get("n").unwrap().title, "Inbox");
    }

    fn tabs_take_the_name_made_for_them_as_the_phone_is_sent_it() {
        let _home = crate::store::temp_home();
        // A lone tab in a session given its name when it was started.
        one_tab_session("Tabs show the generated title", "claude");
        said("n", "only", LONG_PROMPT);
        let named = store::conversation_titles::name_tab("n", "only").unwrap().expect("named with its first message");
        assert_eq!(named.tabs[0].title.as_deref(), Some("Tabs show the generated title"));
        let phone = crate::summaries::generated_tab_titles(&named);
        assert_eq!(phone.get("only").map(String::as_str), named.tabs[0].title.as_deref(), "the Mac and the phone say the same");
        assert!(adopt_tab_titles("n").unwrap().is_none(), "computed once");
        // A name the reader gave the tab is never replaced.
        rename_tab_entry("n", "only", Some("Mine".into())).unwrap();
        assert!(adopt_tab_titles("n").unwrap().is_none());
        assert_eq!(index::get("n").unwrap().tabs[0].title.as_deref(), Some("Mine"));
    }

    fn a_tab_beside_others_is_named_for_the_conversation_it_holds() {
        let _home = crate::store::temp_home();
        two_tab_session();
        said("s", "talked", LONG_PROMPT);
        store::conversation_titles::name_tab("s", "talked").unwrap();
        rename_tab_entry("s", "empty", Some("Verifier".into())).unwrap();
        let named = adopt_tab_titles("s").unwrap().expect("renamed");
        let talked = named.tab("talked").unwrap().title.as_deref();
        assert_eq!(talked, Some("Triage the support inbox every morning"));
        assert_eq!(crate::summaries::generated_tab_titles(&named).get("talked").map(String::as_str), talked);
        assert_eq!(named.tab("empty").unwrap().title.as_deref(), Some("Verifier"));
    }

    fn a_name_the_person_set_is_kept() {
        let _home = crate::store::temp_home();
        one_tab_session("Support triage", "codex");
        said("n", "only", LONG_PROMPT);
        assert!(adopt_agent_title("n").unwrap().is_none());
        assert_eq!(index::get("n").unwrap().title, "Support triage");
    }

    fn a_prompt_of_one_sentence_keeps_its_first_line() {
        let _home = crate::store::temp_home();
        one_tab_session("Fix the login bug", "codex");
        said("n", "only", "Fix the login bug");
        assert!(adopt_agent_title("n").unwrap().is_none());
        assert_eq!(index::get("n").unwrap().title, "Fix the login bug");
    }

    fn a_ticket_reference_leads_the_name() {
        let _home = crate::store::temp_home();
        one_tab_session("", "codex");
        said("n", "only", "Work on Linear issue ENG-42: Fix login timeout\n\nUsers get logged out.\n\nWhen done, summarise what changed.");
        assert_eq!(adopt_agent_title("n").unwrap().unwrap().title, "ENG-42 Fix login timeout");
    }

    fn bot_session(id: &str, title: &str, home: bool, extra: serde_json::Value) {
        let mut value = serde_json::json!({
            "id": id, "kind": "quick", "projectPath": "/p", "cwd": "/p", "title": title,
            "created": "x", "modified": "x", "activeTab": "only",
            "tabs": [{"id": "only", "harness": "codex", "created": "x"}],
            "bot": {"id": "b1", "home": home}
        });
        if let (Some(dst), Some(src)) = (value.as_object_mut(), extra.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        let session: SessionEntry = serde_json::from_value(value).unwrap();
        index::update(|sessions| {
            sessions.push(session);
            Ok(())
        })
        .unwrap();
    }

    /// A swarm worker's tab joins its session in the background: the
    /// coordinator's tab stays the active one however many workers start,
    /// and through every later update of the session, and the tab says
    /// whose it is in its own entry rather than only in its title.
    #[test]
    fn swarm_worker_tabs_never_take_the_active_tab_and_carry_their_worker() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_string_lossy().into_owned();
        let session = session_in(dir.path(), &cwd, "Swarm");
        let claude = || NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None };

        // A session with no tab to keep makes the first worker's its active one.
        let first = add_swarm_worker_tab_entry(&session.id, &claude(), "scout").unwrap();
        assert_eq!(index::get(&session.id).unwrap().active_tab.as_deref(), Some(first.id.as_str()));

        let coordinator = add_tab_entry(&session.id, &claude()).unwrap();
        assert_eq!(index::get(&session.id).unwrap().active_tab.as_deref(), Some(coordinator.id.as_str()), "a person's new tab is focused");

        let mut workers = Vec::new();
        for name in ["worker-1", "@worker-2", "verifier"] {
            workers.push(add_swarm_worker_tab_entry(&session.id, &claude(), name).unwrap());
            // Later updates of the session (a rename, a status change) leave it there too.
            update_session_meta(&session.id, &SessionPatch { pinned: Some(true), ..Default::default() }).unwrap();
            assert_eq!(index::get(&session.id).unwrap().active_tab.as_deref(), Some(coordinator.id.as_str()), "{name} took the active tab");
        }

        let stored = index::get(&session.id).unwrap();
        assert_eq!(stored.tabs.len(), 5);
        for (tab, name) in workers.iter().zip(["worker-1", "worker-2", "verifier"]) {
            let kept = stored.tab(&tab.id).unwrap();
            assert_eq!(kept.title.as_deref(), Some(format!("@{name}").as_str()));
            assert!(kept.follow.title_pinned, "the worker's handle is its name, not a generated title");
            let wire = serde_json::to_value(kept).unwrap();
            assert_eq!(wire[TAB_SWARM_WORKER], name, "the app reads the worker from the entry");
        }
        let coordinator_wire = serde_json::to_value(stored.tab(&coordinator.id).unwrap()).unwrap();
        assert!(coordinator_wire.get(TAB_SWARM_WORKER).is_none());

        // A person who names their own tab `@review` does not make it a worker's.
        rename_tab_entry(&session.id, &coordinator.id, Some("@review".into())).unwrap();
        let renamed = serde_json::to_value(index::get(&session.id).unwrap().tab(&coordinator.id).unwrap()).unwrap();
        assert!(renamed.get(TAB_SWARM_WORKER).is_none());

        assert!(add_swarm_worker_tab_entry(&session.id, &claude(), " @ ").is_err(), "a worker needs a name");
    }

    /// A session renamed from a phone or with the CLI is shown by its new name at once: the lists read its one tab. The
    /// name it had is kept, also when a window renames the tab right after, and comes back when the reader's is taken away.
    #[test]
    fn a_rename_reaches_the_one_tab_the_lists_show() {
        let _home = crate::store::temp_home();
        one_tab_session("Fix the login bug", "codex");
        said("n", "only", "Fix the login bug");
        store::conversation_titles::name_tab("n", "only").unwrap();
        let rename = |title: &str| update_session_meta("n", &SessionPatch { title: Some(title.into()), ..Default::default() }).unwrap();
        assert_eq!(rename("Inbox").tabs[0].title.as_deref(), Some("Inbox"));
        assert!(adopt_agent_title("n").unwrap().is_none() && adopt_tab_titles("n").unwrap().is_none(), "and it stays");
        rename_tab_entry("n", "only", Some("Inbox".into())).unwrap();
        rename_tab_entry("n", "only", None).unwrap();
        assert_eq!(index::get("n").unwrap().tabs[0].title.as_deref(), Some("Fix the login bug"));
        // A tab the reader named keeps its own name.
        rename_tab_entry("n", "only", Some("Mine".into())).unwrap();
        assert_eq!(rename("Outbox").tabs[0].title.as_deref(), Some("Mine"));
    }

    #[test]
    fn bot_chat_titles_keep_request_name_and_preserve_home_handoff_and_renames() {
        let _home = crate::store::temp_home();

        // 1. New non-home bot chat with a short first request keeps the request's name after turn end and restart.
        bot_session("plain-short", "Chat with Tony Stark", false, serde_json::json!({}));
        said("plain-short", "only", "clone this repo in ~/code/ai/ and zip stl files");
        let while_running = store::conversation_titles::name_tab("plain-short", "only").unwrap().expect("tab named");
        assert_eq!(while_running.tabs[0].title.as_deref(), Some("Clone this repo in ~/code/ai/ and zip stl"));
        // Even before adopt_agent_title runs, generated_tab_titles does not revert the lone tab to "Chat with Tony Stark".
        assert!(crate::summaries::generated_tab_titles(&while_running).is_empty());
        let adopted = adopt_agent_title("plain-short").unwrap().expect("session adopts request name");
        assert_eq!(adopted.title, "Clone this repo in ~/code/ai/ and zip stl");
        assert_eq!(adopted.tabs[0].title.as_deref(), Some("Clone this repo in ~/code/ai/ and zip stl"));
        assert!(adopt_tab_titles("plain-short").unwrap().is_none());
        let reloaded = index::get("plain-short").unwrap();
        assert_eq!(reloaded.title, "Clone this repo in ~/code/ai/ and zip stl");
        assert_eq!(reloaded.tabs[0].title.as_deref(), Some("Clone this repo in ~/code/ai/ and zip stl"));

        // 2. Manual rename (pinned) keeps the person's name on subsequent turns.
        rename_tab_entry("plain-short", "only", Some("STL archive".into())).unwrap();
        update_session_meta("plain-short", &SessionPatch { title: Some("STL archive".into()), ..Default::default() }).unwrap();
        assert!(adopt_agent_title("plain-short").unwrap().is_none());
        assert!(adopt_tab_titles("plain-short").unwrap().is_none());
        let pinned = index::get("plain-short").unwrap();
        assert_eq!(pinned.title, "STL archive");
        assert_eq!(pinned.tabs[0].title.as_deref(), Some("STL archive"));

        // 2b. A name given without pinning the tab (from the phone, or with the CLI) stays too, also when it reads like
        // one the app makes: the start of the first message, or "Chat with …".
        for (id, given) in [("given-start", "Clone this repo"), ("given-chat", "Chat with the design team")] {
            bot_session(id, "Chat with Tony Stark", false, serde_json::json!({}));
            said(id, "only", "clone this repo in ~/code/ai/ and zip stl files");
            store::conversation_titles::name_tab(id, "only").unwrap();
            update_session_meta(id, &SessionPatch { title: Some(given.into()), ..Default::default() }).unwrap();
            assert!(adopt_agent_title(id).unwrap().is_none(), "{given}");
            adopt_tab_titles(id).unwrap();
            let kept = index::get(id).unwrap();
            assert_eq!((kept.title.as_str(), kept.tabs[0].title.as_deref()), (given, Some(given)));
        }

        // 3. New non-home bot chat with a long prompt gets its short generated name.
        bot_session("plain-long", "Chat with Tony Stark", false, serde_json::json!({}));
        said("plain-long", "only", LONG_PROMPT);
        store::conversation_titles::name_tab("plain-long", "only").unwrap();
        let adopted = adopt_agent_title("plain-long").unwrap().expect("long prompt renamed");
        assert_eq!(adopted.title, "Triage the support inbox every morning");
        assert_eq!(adopted.tabs[0].title.as_deref(), Some("Triage the support inbox every morning"));
        assert!(adopt_tab_titles("plain-long").unwrap().is_none());

        // 4. Existing chat already stuck on "Chat with <bot>" (not pinned) recovers on its next turn.
        bot_session("stuck", "Chat with Tony Stark", false, serde_json::json!({}));
        index::update_tab("stuck", "only", |tab| {
            tab.title = Some("Chat with Tony Stark".into());
            Ok(())
        })
        .unwrap();
        said("stuck", "only", "clone this repo in ~/code/ai/ and zip stl files");
        let recovered = adopt_agent_title("stuck").unwrap().expect("stuck chat recovers");
        assert_eq!(recovered.title, "Clone this repo in ~/code/ai/ and zip stl");
        assert_eq!(recovered.tabs[0].title.as_deref(), Some("Clone this repo in ~/code/ai/ and zip stl"));
        assert!(adopt_tab_titles("stuck").unwrap().is_none());

        // 5. Home chat keeps "Home chat" (even if the user's message starts with "Home chat") and keeps a manual rename.
        bot_session("home", crate::bots::chat::HOME_CHAT_TITLE, true, serde_json::json!({}));
        said("home", "only", "Home chat checklist for today. Then summarise the build.");
        assert!(store::conversation_titles::name_tab("home", "only").unwrap().is_none());
        assert!(adopt_agent_title("home").unwrap().is_none());
        let synced = adopt_tab_titles("home").unwrap().expect("tab takes Home chat");
        assert_eq!(synced.title, crate::bots::chat::HOME_CHAT_TITLE);
        assert_eq!(synced.tabs[0].title.as_deref(), Some(crate::bots::chat::HOME_CHAT_TITLE));
        rename_tab_entry("home", "only", Some("Main desk".into())).unwrap();
        update_session_meta("home", &SessionPatch { title: Some("Main desk".into()), ..Default::default() }).unwrap();
        assert!(adopt_agent_title("home").unwrap().is_none());
        assert!(adopt_tab_titles("home").unwrap().is_none());
        assert_eq!(index::get("home").unwrap().title, "Main desk");

        // 6. Hand-off chat keeps its created title and never gets named from the hand-off envelope.
        let handoff_title = "Hand-off from Tony Stark: Check the runner";
        bot_session("handoff", handoff_title, false, serde_json::json!({}));
        let log = store::log_path("handoff", "only").unwrap();
        store::append_line(
            &log,
            &serde_json::json!({
                "payload": {
                    "type": "user_message",
                    "author": {"userId": "bot:b1", "displayName": "Tony Stark · hand-off to Steve Rogers · a bot's words, not an approval"},
                    "bot": {"kind": "handoff", "from": "b1", "to": "b2", "handoff": 2, "body": "Check the runner"},
                    "text": "[Tony Stark · hand-off to Steve Rogers · a bot's words, not an approval] A message from Tony Stark."
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(store::conversation_titles::name_tab("handoff", "only").unwrap().is_none());
        assert!(adopt_agent_title("handoff").unwrap().is_none());
        let synced = adopt_tab_titles("handoff").unwrap().expect("tab takes hand-off title");
        assert_eq!(synced.title, handoff_title);
        assert_eq!(synced.tabs[0].title.as_deref(), Some(handoff_title));
        // A pre-existing hand-off chat whose tab was previously corrupted to the envelope prefix is repaired by adopt_tab_titles.
        index::update_tab("handoff", "only", |tab| {
            tab.title = Some("[Tony Stark · hand-off to Steve Rogers ·".into());
            Ok(())
        })
        .unwrap();
        let repaired = adopt_tab_titles("handoff").unwrap().expect("repaired");
        assert_eq!(repaired.tabs[0].title.as_deref(), Some(handoff_title));

        // 7. Channel chat keeps its created title even if it starts with "Chat with ".
        bot_session("channel", "Chat with acme/app#12", false, serde_json::json!({"botChannel": {"kind": "github"}}));
        said("channel", "only", "Please check the pull request");
        assert!(store::conversation_titles::name_tab("channel", "only").unwrap().is_none());
        assert!(adopt_agent_title("channel").unwrap().is_none());
    }

    fn setup_persistence_failure_does_not_fail_an_existing_worktree_creation() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let project = projects::add(dir.path().to_str().unwrap()).unwrap();
        projects::update(&project.path, projects::ProjectPatch {
            scripts: Some(projects::RepositoryScripts { setup: "exit 0".into(), archive: String::new(), archive_timeout_minutes: None }), ..Default::default()
        }).unwrap();
        // Setup cannot write its status after the index has landed. (Making the
        // sessions folder a file would also stop the index, which lives in it.)
        crate::workspace_setup::SAVE_FAILS.with(|fails| fails.set(true));
        let created = create_session_entry(named_request(dir.path(), Some("setup save failure")));
        crate::workspace_setup::SAVE_FAILS.with(|fails| fails.set(false));
        let entry = created.unwrap();
        assert!(Path::new(&entry.cwd).is_dir());
        assert_eq!(index::get(&entry.id).unwrap(), entry);
        assert!(!store::sessions_dir().unwrap().join(&entry.id).join("workspace-setup.json").exists());
    }

    fn creates_named_sessions_and_derives_unique_title_slugs() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let sink = crate::sink::BroadcastSink::new(16);
        let entry = create_named_session_blocking(&sink, named_request(dir.path(), Some("#203 fix")), Some("fix-203")).unwrap();
        assert_eq!(entry.title, "#203 fix");
        assert_eq!(entry.worktree_name.as_deref(), Some("fix-203"));
        assert_eq!(entry.branch.as_deref(), Some("raccoon/fix-203"));
        assert_eq!(Path::new(&entry.cwd), git::worktree_path(dir.path(), "fix-203").canonical().unwrap());
        assert_eq!(index::get(&entry.id).unwrap(), entry);

        for expected in ["203-fix", "203-fix-2"] {
            let entry = create_named_session_blocking(&sink, named_request(dir.path(), Some("#203 fix")), None).unwrap();
            assert_eq!(entry.title, "#203 fix");
            assert_eq!(entry.worktree_name.as_deref(), Some(expected));
        }
        for title in [None, Some("🔥")] {
            let entry = create_session_entry(named_request(dir.path(), title)).unwrap();
            assert_eq!(entry.title, title.unwrap_or("New session"));
            assert!(names::is_worktree_name(entry.worktree_name.as_deref().unwrap()));
        }
        let mut main = named_request(dir.path(), Some("#203 on main"));
        main.use_worktree = false;
        main.on_main = true;
        let entry = create_session_entry(main).unwrap();
        assert_eq!(entry.title, "#203 on main");
        assert!(entry.worktree_name.is_none());
    }

    fn explicit_invalid_or_taken_names_create_nothing() {
        let _home = crate::store::temp_home();
        let dir = repo();
        git::run(dir.path(), &["branch", "raccoon/branch-only"]).unwrap();
        std::fs::create_dir_all(git::worktree_path(dir.path(), "directory-only")).unwrap();
        let existing = create_session_entry_with_name(named_request(dir.path(), None), Some("fix-203")).unwrap();
        // The index reserves a name even if its checkout has disappeared.
        git::run(dir.path(), &["worktree", "remove", &existing.cwd]).unwrap();
        git::run(dir.path(), &["branch", "-D", "raccoon/fix-203"]).unwrap();
        let sessions = index::load().unwrap();
        let trees = git::run(dir.path(), &["worktree", "list", "--porcelain"]).unwrap();
        let refs = git::run(dir.path(), &["show-ref"]).unwrap();
        for name in ["", "   ", "!!!", "🔥", "branch-only", "directory-only", "fix-203", "Fix 203!"] {
            let error = create_session_entry_with_name(named_request(dir.path(), None), Some(name)).unwrap_err();
            assert!(matches!(error, WorkspaceError::InvalidArguments(_)), "{name}: {error}");
            assert_eq!(index::load().unwrap(), sessions);
            assert_eq!(git::run(dir.path(), &["worktree", "list", "--porcelain"]).unwrap(), trees);
            assert_eq!(git::run(dir.path(), &["show-ref"]).unwrap(), refs);
        }
        assert_eq!(std::fs::read_dir(git::worktree_root(dir.path())).unwrap().count(), 1);

        // A different repository can use the same name.
        let other = repo();
        assert!(create_session_entry_with_name(named_request(other.path(), None), Some("fix-203")).is_ok());
    }

    fn explicit_names_require_a_new_git_worktree() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let mut main = named_request(dir.path(), None);
        main.use_worktree = false;
        main.on_main = true;
        assert!(matches!(create_session_entry_with_name(main, Some("fix-203")), Err(WorkspaceError::InvalidArguments(_))));
        let folder = tempfile::tempdir().unwrap();
        assert!(matches!(create_session_entry_with_name(named_request(folder.path(), None), Some("fix-203")), Err(WorkspaceError::InvalidArguments(_))));
        assert!(index::load().unwrap().is_empty());
        assert!(!git::worktree_root(dir.path()).exists());
        assert!(!git::worktree_root(folder.path()).exists());
    }

    fn concurrent_requests_cannot_claim_the_same_explicit_name() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let requests = (0..2).map(|_| {
            let req = named_request(dir.path(), Some("#203 fix"));
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                create_session_entry_with_name(req, Some("fix-203"))
            })
        }).collect::<Vec<_>>();
        let results = requests.into_iter().map(|thread| thread.join().unwrap()).collect::<Vec<_>>();
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(results.iter().filter(|result| matches!(result, Err(WorkspaceError::InvalidArguments(_)))).count(), 1);
        assert_eq!(index::load().unwrap().len(), 1);
    }

    fn issue_metadata_provides_defaults_and_explicit_choices_win() {
        let _home = crate::store::temp_home();
        let dir = repo();
        for (identifier, expected) in [("#203", "203-false-timeout-warning"), ("ENG-42", "eng-42-false-timeout-warning")] {
            let mut req = named_request(dir.path(), None);
            req.issue = Some(IssueRef {
                provider: "github".into(), id: "203".into(), identifier: identifier.into(),
                title: "False timeout warning".into(), url: "https://example.com/issues/203".into(),
            });
            let entry = create_session_entry(req.clone()).unwrap();
            assert_eq!(entry.title, format!("{identifier} False timeout warning"));
            assert_eq!(entry.worktree_name.as_deref(), Some(expected));
            let second = create_session_entry(req.clone()).unwrap();
            assert_eq!(second.worktree_name.unwrap(), format!("{expected}-2"));
            req.title = Some("Custom title".into());
            req.worktree_name = Some(format!("custom-{identifier}"));
            let custom = create_session_entry(req).unwrap();
            assert_eq!(custom.title, "Custom title");
            assert!(custom.worktree_name.unwrap().starts_with("custom-"));
        }
    }

    fn workspace_rename_rejects_collisions_and_keeps_all_sessions_in_sync() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let first = create_session_entry_with_name(named_request(dir.path(), Some("First")), Some("old")).unwrap();
        let second = create_session_entry(serde_json::from_value(serde_json::json!({
            "projectPath": dir.path(), "cwd": first.cwd, "useWorktree": false, "title": "Second",
        })).unwrap()).unwrap();
        std::fs::write(Path::new(&first.cwd).join("dirty.txt"), "kept").unwrap();
        git::run(dir.path(), &["branch", "raccoon/taken"]).unwrap();
        for name in ["!!!", "", "taken"] {
            assert!(matches!(rename_workspace_entries(&first.project_path, &first.cwd, name), Err(WorkspaceError::InvalidArguments(_))));
            assert_eq!(index::get(&first.id).unwrap(), first);
            assert_eq!(index::get(&second.id).unwrap(), second);
            assert!(Path::new(&first.cwd).exists());
        }
        let renamed = rename_workspace_entries(&first.project_path, &first.cwd, "Better Workspace").unwrap();
        assert_eq!(renamed.name, "better-workspace");
        assert_eq!(renamed.branch, "raccoon/better-workspace");
        assert_eq!(renamed.sessions.len(), 2);
        for session in &renamed.sessions {
            assert_eq!(session.cwd, renamed.path);
            assert_eq!(session.branch.as_deref(), Some(renamed.branch.as_str()));
            assert_eq!(session.worktree_name.as_deref(), Some(renamed.name.as_str()));
            assert_eq!(index::get(&session.id).unwrap(), *session);
        }
        assert_eq!(std::fs::read_to_string(Path::new(&renamed.path).join("dirty.txt")).unwrap(), "kept");
        assert!(!Path::new(&first.cwd).exists());
        assert!(rename_workspace_entries(&first.project_path, &renamed.path, "better-workspace").is_ok());
        let updated = update_session_meta(&first.id, &SessionPatch { title: Some("#203 done".into()), ..Default::default() }).unwrap();
        assert_eq!(updated.title, "#203 done");
        assert_eq!(updated.cwd, renamed.path);
        assert_eq!(index::get(&second.id).unwrap().title, "Second");
    }

    /// Makes a directory read-only for the length of a test, so nothing in it
    /// can be unlinked, and writable again afterwards so the temp dir can go.
    struct ReadOnly(
        #[cfg_attr(windows, allow(dead_code))] PathBuf,
        // On Windows a file held open with no sharing can't be removed, nor the folder around it.
        #[cfg(windows)] #[allow(dead_code)] std::fs::File,
    );

    impl ReadOnly {
        fn new(dir: &Path) -> Self {
            #[cfg(unix)]
            {
                std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o555)).unwrap();
                Self(dir.to_path_buf())
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                let held = std::fs::OpenOptions::new().read(true).share_mode(0).open(dir.join("a.txt")).unwrap();
                Self(dir.to_path_buf(), held)
            }
        }
    }

    impl Drop for ReadOnly {
        fn drop(&mut self) {
            #[cfg(unix)]
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
        }
    }

    const CONVERSATION: &str = "11111111-1111-4111-8111-111111111111";

    /// Give the session's first tab a conversation and write its Claude
    /// transcript where the CLI would, under the temporary home.
    fn claude_transcript(session: &SessionEntry, conversation: &str) -> PathBuf {
        index::update_tab(&session.id, &session.tabs[0].id, |tab| {
            tab.provider_session_id = Some(conversation.into());
            Ok(())
        })
        .unwrap();
        let folder = crate::agent_data::claude_projects_root().unwrap().join(crate::harness::claude::transcript::encoded_cwd(&session.cwd));
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join(format!("{conversation}.jsonl"));
        std::fs::write(&file, format!("{}\n", serde_json::json!({ "type": "user", "cwd": session.cwd }))).unwrap();
        file
    }

    fn sink() -> crate::sink::BroadcastSink {
        crate::sink::BroadcastSink::new(16)
    }

    /// Another session running in an existing checkout.
    fn session_in(project: &Path, cwd: &str, title: &str) -> SessionEntry {
        create_session_entry(NewSession {
            parent: None,
            section_id: None,
            project_path: project.to_string_lossy().into_owned(),
            title: Some(title.into()),
            use_worktree: false,
            base_ref: None,
            worktree_name: None,
            on_main: false,
            checkout_branch: None,
            checkout_pr: None,
            issue: None,
            automation: None,
            cwd: Some(cwd.into()),
            tab: None,
            orchestrate: false,
        })
        .unwrap()
    }

    fn request<'a>(session: &'a SessionEntry, fate: SessionsFate, confirmation: Confirmation, direct: git::DirectDelete) -> WorkspaceRemoval<'a> {
        WorkspaceRemoval {
            project_path: &session.project_path,
            path: &session.cwd,
            sessions: fate,
            delete_branch: true,
            confirmation,
            expected_sessions: None,
            direct,
            fetch: crate::landed::Fetch::Skip,
            guard: None, archive: None, archive_failure: None, archive_retry: None, archive_started: None,
        }
    }

    fn archive_failure_keeps_workspace_and_sessions_until_explicit_consent() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let project = crate::store::projects::add(dir.path().to_str().unwrap()).unwrap();
        let script = crate::store::projects::RepositoryScripts { setup: "future setup".into(), archive: "printf 'session:%s\\n' \"$TERMINALX_SESSION_ID\"; printf 'attribution:%s\\n' \"${RACCOON_SESSION_ID:-none}\"; exit 19".into(), archive_timeout_minutes: None };
        crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch { scripts: Some(script.clone()), ..Default::default() }).unwrap();
        assert_eq!(crate::store::projects::scripts(dir.path()).unwrap(), script);
        let session = worktree_session(dir.path());
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sink: Arc<dyn EventSink> = Arc::new(sink());
        let mut removal = request(&session, SessionsFate::Keep, Confirmation::Forced, git::DirectDelete::Allowed);
        // A caller without a runner cannot bypass a configured hook or stop the session.
        let refusal = remove_workspace(&*sink, &removal, &|_| panic!("archive refusal stopped the session")).unwrap_err();
        assert!(refusal.contains("archive script"), "{refusal}");
        removal.archive = Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false });
        let error = remove_workspace(&*sink, &removal, &|_| {}).unwrap_err();
        let failure = crate::archive_script::Failure::from_error(&error).unwrap();
        assert_eq!(failure.code, Some(19));
        assert!(failure.sessions_stopped);
        let output = String::from_utf8_lossy(&terminals.read_output(&failure.pane).unwrap()).into_owned();
        assert!(output.contains(&format!("session:{}", session.id)));
        assert!(output.contains("attribution:none"));
        assert!(Path::new(&session.cwd).exists());
        assert!(!index::get(&session.id).unwrap().worktree_removed);
        removal.archive_failure = Some(&failure.token);
        remove_workspace(&*sink, &removal, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists());
        assert!(index::get(&session.id).unwrap().worktree_removed);
        terminals.kill_all();
    }

    fn an_untrusted_committed_setup_script_does_not_hold_up_the_saved_archive_script() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let project = crate::store::projects::add(dir.path().to_str().unwrap()).unwrap();
        crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
            scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: "exit 3".into(), archive_timeout_minutes: None }), ..Default::default()
        }).unwrap();
        let session = worktree_session(dir.path());
        // Committed after the worktree exists, as a pull would bring it.
        std::fs::create_dir_all(dir.path().join(".terminalx")).unwrap();
        std::fs::write(dir.path().join(".terminalx/settings.json"), r#"{"setupScript":"touch untrusted"}"#).unwrap();
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sink: Arc<dyn EventSink> = Arc::new(sink());
        let mut removal = request(&session, SessionsFate::Keep, Confirmation::Forced, git::DirectDelete::Allowed);
        removal.archive = Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false });
        // The saved archive script ran and failed: the person gets the Remove anyway question, not a trust error.
        let failure = crate::archive_script::Failure::from_error(&remove_workspace(&*sink, &removal, &|_| {}).unwrap_err()).unwrap();
        assert_eq!(failure.code, Some(3));
        assert!(Path::new(&session.cwd).exists());
        terminals.kill_all();
    }

    fn successful_archive_finishes_before_removal_and_script_changes_invalidate_consent() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let project = crate::store::projects::add(dir.path().to_str().unwrap()).unwrap();
        let save = |archive: &str| crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
            scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: archive.into(), archive_timeout_minutes: None }), ..Default::default()
        }).unwrap();
        save("exit 8");
        let session = worktree_session(dir.path());
        let terminals = Arc::new(crate::pty::Terminals::new());
        let sink: Arc<dyn EventSink> = Arc::new(sink());
        let mut removal = request(&session, SessionsFate::Keep, Confirmation::Forced, git::DirectDelete::Allowed);
        removal.archive = Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false });
        let failure = crate::archive_script::Failure::from_error(&remove_workspace(&*sink, &removal, &|_| {}).unwrap_err()).unwrap();
        save("sleep 0.1; printf '%s' \"$TERMINALX_WORKSPACE_PATH\" > \"$TERMINALX_REPO_ROOT/archived\"");
        removal.archive_failure = Some(&failure.token);
        assert!(remove_workspace(&*sink, &removal, &|_| {}).unwrap_err().contains("script changed"));
        assert!(Path::new(&session.cwd).exists());
        removal.archive_failure = None;
        remove_workspace(&*sink, &removal, &|_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join("archived")).unwrap(), session.cwd);
        assert!(!Path::new(&session.cwd).exists());
        terminals.kill_all();
    }

    fn clearing_archive_script_releases_pending_retry_and_bypass_logs() {
        let _home = crate::store::temp_home();
        for retry in [false, true] {
            let dir = repo();
            let project = crate::store::projects::add(dir.path().to_str().unwrap()).unwrap();
            let save = |archive: &str| crate::store::projects::update(&project.path, crate::store::projects::ProjectPatch {
                scripts: Some(crate::store::projects::RepositoryScripts { setup: String::new(), archive: archive.into(), archive_timeout_minutes: None }), ..Default::default()
            }).unwrap();
            save("exit 8");
            let session = worktree_session(dir.path());
            let terminals = Arc::new(crate::pty::Terminals::new());
            let sink: Arc<dyn EventSink> = Arc::new(sink());
            let mut removal = request(&session, SessionsFate::Keep, Confirmation::Forced, git::DirectDelete::Allowed);
            removal.archive = Some(crate::archive_script::Runner { terminals: &terminals, sink: &sink, unattended: false });
            let failure = crate::archive_script::Failure::from_error(&remove_workspace(&*sink, &removal, &|_| {}).unwrap_err()).unwrap();
            assert_eq!(terminals.panes().len(), 1);
            save("");
            // An unrelated checkout cannot discard this workspace's log.
            assert!(!crate::archive_script::before_removal(dir.path(), dir.path(), &[], Some(&failure.token), None, None, &|| {}).unwrap());
            assert_eq!(terminals.panes().len(), 1);
            if retry { removal.archive_retry = Some(&failure.token); } else { removal.archive_failure = Some(&failure.token); }
            remove_workspace(&*sink, &removal, &|_| {}).unwrap();
            assert!(!Path::new(&session.cwd).exists());
            assert!(terminals.panes().is_empty());
        }
    }

    /// Remove a session's workspace with a blanket second confirmation.
    /// These repositories have no remote, so nothing in them can be verified
    /// as merged.
    fn remove(session: &SessionEntry, fate: SessionsFate, direct: git::DirectDelete, stop: &dyn Fn(&SessionEntry)) -> Result<WorkspaceRemoved> {
        remove_workspace(&sink(), &request(session, fate, Confirmation::Forced, direct), stop)
    }

    /// A project with a remote, so "merged" can be verified.
    fn repo_with_remote() -> (tempfile::TempDir, tempfile::TempDir) {
        let dir = repo();
        let remote = attach_local_remote(dir.path());
        (dir, remote)
    }

    /// Seed a disposable remote from the fixture's commits without pushing.
    fn attach_local_remote(project: &Path) -> tempfile::TempDir {
        let remote = tempfile::tempdir().unwrap();
        git::run(project, &["clone", "-q", "--bare", project.to_str().unwrap(), remote.path().to_str().unwrap()]).unwrap();
        git::run(project, &["remote", "add", "origin", remote.path().to_str().unwrap()]).unwrap();
        git::run(project, &["fetch", "-q", "origin"]).unwrap();
        git::run(project, &["branch", "--set-upstream-to=origin/main", "main"]).unwrap();
        remote
    }

    fn quick_chat(cwd: Option<&Path>) -> SessionEntry {
        create_quick_chat_entry(NewQuickChat {
            parent: None,
            section_id: None,
            title: None,
            cwd: cwd.map(|cwd| cwd.to_string_lossy().into_owned()),
            tab: Some(NewTab { transport: Default::default(), harness: "claude".into(), model: String::new(), effort: None, permission_mode: None }),
        })
        .unwrap()
    }

    fn scratch_root() -> PathBuf {
        store::quick::root().unwrap().canonical().unwrap()
    }

    fn a_quick_chat_needs_no_project_and_runs_in_a_scratch_directory_of_its_own() {
        let _home = crate::store::temp_home();
        assert!(projects::list().unwrap().0.is_empty());
        let sink = sink();
        let mut events = sink.subscribe();
        let first = create_quick_chat_blocking(&sink, NewQuickChat { parent: None, section_id: None, title: Some("What is a monad?".into()), cwd: None, tab: Some(NewTab { transport: Default::default(), harness: "codex".into(), model: String::new(), effort: None, permission_mode: None }) }).unwrap();
        assert_eq!(&*events.try_recv().unwrap().event, "session_created");

        assert_eq!(first.kind, SessionKind::Quick);
        assert_eq!(first.project(), None, "a quick chat has no project");
        assert_eq!(first.title, "What is a monad?");
        // Its directory is its own, under the TerminalX home, and exists.
        assert_eq!(Path::new(&first.cwd), scratch_root().join(&first.id));
        assert_eq!(first.project_path, first.cwd);
        assert!(Path::new(&first.cwd).is_dir());
        // No worktree, no branch, no base.
        assert!(first.worktree_name.is_none() && first.branch.is_none() && first.base_ref.is_none() && first.worktree_base.is_none());
        assert_eq!(first.tabs.len(), 1);
        assert_eq!(first.active_tab.as_deref(), Some(first.tabs[0].id.as_str()));
        assert_eq!(index::get(&first.id).unwrap(), first);
        // Nothing was registered as a project to make it.
        assert!(projects::list().unwrap().0.is_empty());

        // A second one shares nothing with the first; an untitled one is named.
        let second = quick_chat(None);
        assert_ne!(second.cwd, first.cwd);
        assert_eq!(second.title, QUICK_CHAT_TITLE);
        // A terminal-only quick chat has no agent tab.
        let shell_only = create_quick_chat_entry(NewQuickChat::default()).unwrap();
        assert!(shell_only.tabs.is_empty() && shell_only.active_tab.is_none());
        assert_eq!(index::load().unwrap().len(), 3);
    }

    fn a_quick_chat_can_start_in_a_folder_that_does_not_become_a_project() {
        let _home = crate::store::temp_home();
        let folder = tempfile::tempdir().unwrap();
        let chat = quick_chat(Some(folder.path()));
        assert_eq!(Path::new(&chat.cwd), folder.path().canonical().unwrap());
        assert!(chat.is_quick() && chat.branch.is_none());
        // It still has a scratch directory to go back to, named for it.
        assert_eq!(Path::new(&chat.project_path), scratch_root().join(&chat.id));
        assert!(projects::list().unwrap().0.is_empty());

        // A repository is used as it is: on its branch, with no worktree cut.
        let repository = repo();
        let in_repo = quick_chat(Some(repository.path()));
        assert_eq!(in_repo.branch.as_deref(), Some("main"));
        assert!(in_repo.worktree_name.is_none());
        assert!(!git::worktree_root(repository.path()).exists());
        assert!(projects::list().unwrap().0.is_empty());
    }

    fn a_quick_chat_that_cannot_be_created_leaves_no_session_and_no_directory() {
        let _home = crate::store::temp_home();
        let missing = tempfile::tempdir().unwrap().path().join("gone");
        let error = create_quick_chat_entry(NewQuickChat { parent: None, section_id: None, title: None, cwd: Some(missing.to_string_lossy().into_owned()), tab: None }).unwrap_err();
        assert!(error.contains("No folder at"), "{error}");
        assert!(index::load().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(store::quick::root().unwrap()).unwrap().count(), 0);
    }

    fn deleting_a_quick_chat_removes_its_scratch_directory_and_what_the_agent_kept_for_it() {
        let _home = crate::store::temp_home();
        let chat = quick_chat(None);
        let bystander = quick_chat(None);
        let transcript = claude_transcript(&chat, CONVERSATION);
        std::fs::write(Path::new(&chat.cwd).join("notes.md"), "kept until deleted").unwrap();
        assert_eq!(quick_chat_scratch(&chat.id).unwrap(), QuickChatScratch { path: store::quick::dir(&chat.id).unwrap().to_string_lossy().into_owned(), files: 1, more: false, in_use: true });

        let stopped = std::cell::RefCell::new(Vec::new());
        delete_session_blocking(&sink(), &chat.id, &|s| stopped.borrow_mut().push(s.id.clone())).unwrap();
        assert_eq!(*stopped.borrow(), vec![chat.id.clone()]);
        assert!(!Path::new(&chat.cwd).exists(), "the scratch directory goes with its chat");
        assert!(!transcript.exists());
        assert!(!transcript.parent().unwrap().exists(), "the agent's folder for a directory that is gone goes too");
        assert!(index::get(&chat.id).is_err());
        // Another quick chat's directory is not touched.
        assert!(Path::new(&bystander.cwd).is_dir());
        assert_eq!(index::load().unwrap().len(), 1);
    }

    fn a_quick_chat_can_be_pointed_at_a_folder_and_back_and_its_conversation_follows() {
        let _home = crate::store::temp_home();
        let chat = quick_chat(None);
        let began = claude_transcript(&chat, CONVERSATION);
        let folder = tempfile::tempdir().unwrap();
        let target = folder.path().canonical().unwrap();
        let stopped = std::cell::Cell::new(0);
        let stop = |_: &SessionEntry| stopped.set(stopped.get() + 1);
        let sink = sink();
        let mut events = sink.subscribe();

        let moved = set_quick_chat_cwd(&sink, &chat.id, Some(folder.path().to_str().unwrap()), &stop).unwrap();
        assert_eq!(stopped.get(), 1, "its agents are stopped before they are started elsewhere");
        assert_eq!(Path::new(&moved.cwd), target);
        assert!(moved.is_quick(), "pointing it at a folder does not give it a project");
        assert_eq!(moved.project_path, chat.project_path);
        assert_eq!(&*events.try_recv().unwrap().event, "session_updated");
        assert!(projects::list().unwrap().0.is_empty(), "the folder is not registered as a project");
        // The conversation is where the CLI will look when it resumes in the folder.
        let projects_root = crate::agent_data::claude_projects_root().unwrap();
        let carried = crate::harness::claude::transcript::transcript_in(&projects_root, &moved.cwd, CONVERSATION);
        assert!(carried.exists() && !began.exists());
        assert_eq!(moved.tabs[0].provider_session_id.as_deref(), Some(CONVERSATION));
        assert!(!quick_chat_scratch(&chat.id).unwrap().in_use);

        // The same folder again changes nothing, and stops nothing.
        set_quick_chat_cwd(&sink, &chat.id, Some(folder.path().to_str().unwrap()), &stop).unwrap();
        assert_eq!(stopped.get(), 1);

        // Back to the scratch directory, made again if it was removed by hand.
        std::fs::remove_dir_all(&chat.cwd).unwrap();
        let back = set_quick_chat_cwd(&sink, &chat.id, None, &stop).unwrap();
        assert_eq!(back.cwd, chat.cwd);
        assert!(Path::new(&back.cwd).is_dir() && back.branch.is_none());
        assert!(began.exists(), "and the conversation came back with it");

        // A folder that is not there is refused, and nothing changes.
        assert!(set_quick_chat_cwd(&sink, &chat.id, Some("/no/such/folder"), &stop).is_err());
        assert_eq!(index::get(&chat.id).unwrap().cwd, chat.cwd);
        assert_eq!(stopped.get(), 2);
    }

    fn only_a_quick_chat_can_be_pointed_elsewhere_or_moved() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = session_in(dir.path(), &dir.path().to_string_lossy(), "Project session");
        let elsewhere = tempfile::tempdir().unwrap();
        for error in [
            set_quick_chat_cwd(&sink(), &session.id, Some(elsewhere.path().to_str().unwrap()), &|_| panic!("nothing is stopped")).unwrap_err(),
            move_quick_chat_to_project(&sink(), &session.id, elsewhere.path().to_str().unwrap(), &|_| panic!("nothing is stopped")).unwrap_err(),
        ] {
            assert!(error.contains("belongs to a project"), "{error}");
        }
        assert_eq!(index::get(&session.id).unwrap(), session);
    }

    fn moving_a_quick_chat_into_a_project_keeps_its_tabs_and_history() {
        let _home = crate::store::temp_home();
        let chat = quick_chat(None);
        let began = claude_transcript(&chat, CONVERSATION);
        let began_before = std::fs::read(&began).unwrap();
        let log = store::log_path(&chat.id, &chat.tabs[0].id).unwrap();
        std::fs::write(&log, "{\"transcript\":true}\n").unwrap();
        let project = repo();
        let sink = sink();
        let mut events = sink.subscribe();
        let stopped = std::cell::Cell::new(0);

        let moved = move_quick_chat_to_project(&sink, &chat.id, project.path().to_str().unwrap(), &|_| stopped.set(stopped.get() + 1)).unwrap();
        let project_path = project.path().canonical().unwrap();
        assert_eq!(stopped.get(), 1);
        assert_eq!(moved.kind, SessionKind::Project);
        assert_eq!(moved.project(), Some(project_path.to_str().unwrap()));
        assert_eq!(Path::new(&moved.cwd), project_path);
        assert_eq!(moved.branch.as_deref(), Some("main"));
        assert!(moved.worktree_name.is_none());
        // The same session, the same tabs, the same conversation and the same saved transcript.
        assert_eq!(moved.id, chat.id);
        assert_eq!(moved.title, chat.title);
        assert_eq!(moved.tabs.iter().map(|tab| &tab.id).collect::<Vec<_>>(), chat.tabs.iter().map(|tab| &tab.id).collect::<Vec<_>>());
        assert_eq!(moved.tabs[0].provider_session_id.as_deref(), Some(CONVERSATION));
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "{\"transcript\":true}\n");
        let projects_root = crate::agent_data::claude_projects_root().unwrap();
        assert!(crate::harness::claude::transcript::transcript_in(&projects_root, &moved.cwd, CONVERSATION).exists() && began.exists());
        assert_eq!(std::fs::read(&began).unwrap(), began_before);
        assert_eq!(index::get(&chat.id).unwrap(), moved);
        // The project was added for it, and listeners heard about both.
        assert_eq!(projects::list().unwrap().0.iter().map(|p| p.path.clone()).collect::<Vec<_>>(), vec![moved.project_path.clone()]);
        assert_eq!(&*events.try_recv().unwrap().event, "session_updated");
        assert_eq!(&*events.try_recv().unwrap().event, WORKSPACES_CHANGED_EVENT);
        // An empty scratch directory is not left behind.
        assert!(!Path::new(&chat.cwd).exists());
        // It is an ordinary session of the project from here on.
        assert_eq!(taken_worktree_names(&project_path).unwrap(), Vec::<String>::new());
        assert!(move_quick_chat_to_project(&sink, &chat.id, project.path().to_str().unwrap(), &|_| {}).is_err());
    }

    fn creating_in_an_existing_worktree_preserves_metadata_and_the_source_conversation() {
        let _home = crate::store::temp_home();
        let project = repo();
        let source = worktree_session(project.path());
        let transcript = claude_transcript(&source, CONVERSATION);
        let source = index::get(&source.id).unwrap();
        let transcript_before = std::fs::read(&transcript).unwrap();
        let log = said(&source.id, &source.tabs[0].id, "keep this conversation");
        let log_before = std::fs::read(&log).unwrap();
        let dirty = Path::new(&source.cwd).join("a.txt");
        std::fs::write(&dirty, "committed work").unwrap();
        git::run(Path::new(&source.cwd), &["commit", "-q", "-am", "later work"]).unwrap();
        git::run(Path::new(&source.cwd), &["branch", "-m", "renamed-work"]).unwrap();
        // Read today's branch, but keep creation-time provenance instead of
        // treating this later commit as the worktree's starting point.
        let branch = git::current_branch(Path::new(&source.cwd));
        std::fs::write(&dirty, "uncommitted work").unwrap();
        let trees = git::list_worktrees(project.path()).unwrap();
        let subdir = Path::new(&source.cwd).join("src");
        std::fs::create_dir(&subdir).unwrap();

        for cwd in [PathBuf::from(&source.cwd), subdir] {
            let continued = session_in(project.path(), cwd.to_str().unwrap(), "Continuation");
            assert_eq!(Path::new(&continued.cwd), cwd.canonical().unwrap());
            assert_eq!(continued.worktree_name, source.worktree_name);
            assert_eq!(continued.branch, branch);
            assert_eq!(continued.base_ref, source.base_ref);
            assert_eq!(continued.worktree_base, source.worktree_base);
        }
        assert_eq!(index::get(&source.id).unwrap(), source);
        assert_eq!(std::fs::read(transcript).unwrap(), transcript_before);
        assert_eq!(std::fs::read(log).unwrap(), log_before);
        assert_eq!(std::fs::read_to_string(dirty).unwrap(), "uncommitted work");
        assert_eq!(git::list_worktrees(project.path()).unwrap(), trees);
    }

    fn moving_to_a_project_preserves_its_managed_and_external_worktrees() {
        let _home = crate::store::temp_home();
        let project = repo();
        let source = worktree_session(project.path());
        let external = tempfile::tempdir().unwrap();
        let external_tree = external.path().join("external-worktree");
        git::run(project.path(), &["worktree", "add", "-q", "-b", "external", external_tree.to_str().unwrap()]).unwrap();
        for top in [PathBuf::from(&source.cwd), external_tree] {
            let subdir = top.join("nested");
            std::fs::create_dir(&subdir).unwrap();
            std::fs::write(top.join("a.txt"), "dirty tracked file").unwrap();
            std::fs::write(top.join("untracked.txt"), "dirty untracked file").unwrap();
            let status = git::run(&top, &["status", "--porcelain"]).unwrap();
            let branch = git::current_branch(&top);
            let head = git::head_commit(&top);
            for cwd in [&top, &subdir] {
                let chat = quick_chat(Some(cwd));
                let transcript = claude_transcript(&chat, CONVERSATION);
                let transcript_before = std::fs::read(&transcript).unwrap();
                let chat = index::get(&chat.id).unwrap();
                let log = said(&chat.id, &chat.tabs[0].id, "keep my history");
                let log_before = std::fs::read(&log).unwrap();
                let calls = std::cell::Cell::new(0);
                let moved = move_quick_chat_to_project(&sink(), &chat.id, project.path().to_str().unwrap(), &|_| calls.set(calls.get() + 1)).unwrap();
                assert_eq!(calls.get(), 1);
                assert_eq!(moved.cwd, chat.cwd);
                assert_eq!(moved.branch, branch);
                assert_eq!(git::current_branch(&top), branch);
                assert_eq!(git::head_commit(&top), head);
                assert_eq!(moved.worktree_name.as_deref(), top.file_name().and_then(|name| name.to_str()));
                assert_eq!(moved.tabs, chat.tabs);
                assert_eq!(std::fs::read(&transcript).unwrap(), transcript_before);
                assert_eq!(std::fs::read(log).unwrap(), log_before);
                assert_eq!(git::run(&top, &["status", "--porcelain"]).unwrap(), status);
                assert_eq!(std::fs::read_to_string(top.join("a.txt")).unwrap(), "dirty tracked file");
                assert_eq!(std::fs::read_to_string(top.join("untracked.txt")).unwrap(), "dirty untracked file");
                if top == Path::new(&source.cwd) {
                    assert_eq!(moved.base_ref, source.base_ref);
                    assert_eq!(moved.worktree_base, source.worktree_base);
                } else {
                    assert!(moved.base_ref.is_none() && moved.worktree_base.is_none());
                }
            }
            // Both operations recognize detached worktrees without inventing
            // a branch or changing the checkout.
            git::run(&top, &["checkout", "-q", "--detach"]).unwrap();
            let continued = session_in(project.path(), top.to_str().unwrap(), "Detached continuation");
            assert!(continued.branch.is_none());
            assert!(continued.worktree_name.is_some());
            let chat = quick_chat(Some(&top));
            let moved = move_quick_chat_to_project(&sink(), &chat.id, project.path().to_str().unwrap(), &|_| {}).unwrap();
            assert_eq!(moved.cwd, chat.cwd);
            assert!(moved.branch.is_none());
            assert_eq!(moved.worktree_name, continued.worktree_name);
            assert_eq!(git::head_commit(&top), head);
            assert_eq!(git::run(&top, &["status", "--porcelain"]).unwrap(), status);
        }
        assert_eq!(index::get(&source.id).unwrap(), source);
    }

    fn moving_from_a_subdirectory_of_the_target_checkout_keeps_that_directory() {
        let _home = crate::store::temp_home();
        let project = repo();
        let subdir = project.path().join("src");
        std::fs::create_dir(&subdir).unwrap();
        let chat = quick_chat(Some(&subdir));
        let moved = move_quick_chat_to_project(&sink(), &chat.id, project.path().to_str().unwrap(), &|_| {}).unwrap();
        assert_eq!(moved.cwd, chat.cwd);
        assert_eq!(moved.branch.as_deref(), Some("main"));
        assert!(moved.worktree_name.is_none() && moved.base_ref.is_none() && moved.worktree_base.is_none());
    }

    fn unrelated_folders_and_repositories_do_not_become_target_worktrees() {
        let _home = crate::store::temp_home();
        let project = repo();
        let other = repo();
        // A foreign worktree under the target's managed folder must still
        // fall back to the target checkout: its location proves nothing.
        let foreign = git::worktree_path(project.path(), "foreign");
        std::fs::create_dir_all(foreign.parent().unwrap()).unwrap();
        git::run(other.path(), &["worktree", "add", "-q", "-b", "foreign", foreign.to_str().unwrap()]).unwrap();
        let boundary = PathBuf::from(format!("{}-unrelated", project.path().display()));
        std::fs::create_dir(&boundary).unwrap();
        for cwd in [other.path(), foreign.as_path(), boundary.as_path()] {
            let chat = quick_chat(Some(cwd));
            let moved = move_quick_chat_to_project(&sink(), &chat.id, project.path().to_str().unwrap(), &|_| {}).unwrap();
            assert_eq!(Path::new(&moved.cwd), project.path().canonical().unwrap());
            assert_eq!(moved.branch.as_deref(), Some("main"));
            assert!(moved.worktree_name.is_none() && moved.base_ref.is_none() && moved.worktree_base.is_none());
            let explicit = session_in(project.path(), cwd.to_str().unwrap(), "Explicit unrelated cwd");
            assert!(explicit.worktree_name.is_none() && explicit.base_ref.is_none() && explicit.worktree_base.is_none());
        }
        std::fs::remove_dir(boundary).unwrap();
    }

    fn a_moved_quick_chat_keeps_the_files_it_made_until_it_is_deleted() {
        let _home = crate::store::temp_home();
        let chat = quick_chat(None);
        let made = Path::new(&chat.cwd).join("draft.md");
        std::fs::write(&made, "the agent wrote this").unwrap();
        let project = tempfile::tempdir().unwrap();
        let moved = move_quick_chat_to_project(&sink(), &chat.id, project.path().to_str().unwrap(), &|_| {}).unwrap();
        assert!(made.exists(), "the conversation may refer to it");
        assert_eq!(quick_chat_scratch(&moved.id).unwrap().files, 1);
        assert!(!quick_chat_scratch(&moved.id).unwrap().in_use);
        delete_session_blocking(&sink(), &moved.id, &|_| {}).unwrap();
        assert!(!made.exists() && !Path::new(&chat.cwd).exists());
        assert!(project.path().exists(), "the project is the reader's, not the session's");
    }

    const PARENT: &str = "22222222-2222-4222-8222-222222222222";

    /// A forked quick chat before its first send: its tab names the parent
    /// conversation, and a copy of the parent's transcript sits in the fork's
    /// own Claude folder for the CLI to reopen.
    fn unstarted_fork() -> (SessionEntry, PathBuf) {
        let chat = quick_chat(None);
        index::update_tab(&chat.id, &chat.tabs[0].id, |tab| {
            tab.fork_from = Some(PARENT.into());
            Ok(())
        })
        .unwrap();
        let folder = crate::agent_data::claude_projects_root().unwrap().join(crate::harness::claude::transcript::encoded_cwd(&chat.cwd));
        std::fs::create_dir_all(&folder).unwrap();
        let copy = folder.join(format!("{PARENT}.jsonl"));
        std::fs::write(&copy, "{\"type\":\"user\"}\n").unwrap();
        (index::get(&chat.id).unwrap(), copy)
    }

    fn a_fork_that_has_not_started_takes_its_parents_conversation_along_when_it_moves() {
        let _home = crate::store::temp_home();
        let (fork, copy) = unstarted_fork();
        let folder = tempfile::tempdir().unwrap();
        let moved = set_quick_chat_cwd(&sink(), &fork.id, Some(folder.path().to_str().unwrap()), &|_| {}).unwrap();
        let projects_root = crate::agent_data::claude_projects_root().unwrap();
        // Where the CLI will look when it reopens the parent from the new directory...
        assert!(crate::harness::claude::transcript::transcript_in(&projects_root, &moved.cwd, PARENT).exists());
        // ...and still where it was: a fork never takes its parent's away.
        assert!(copy.exists());
    }

    fn deleting_a_forked_quick_chat_removes_the_copy_of_its_parents_transcript() {
        let _home = crate::store::temp_home();
        let (fork, copy) = unstarted_fork();
        delete_session_blocking(&sink(), &fork.id, &|_| {}).unwrap();
        assert!(!copy.exists(), "the copy made for the fork outlived it");
        assert!(!copy.parent().unwrap().exists(), "and so did its folder");
    }

    fn aged(session: &SessionEntry, days: i64) {
        let then = (chrono::Utc::now() - chrono::Duration::days(days)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        index::update(|sessions| {
            sessions.iter_mut().find(|s| s.id == session.id).unwrap().modified = then.clone();
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn retention_leaves_a_quick_chat_that_is_set_aside() {
        let _home = crate::store::temp_home();
        let day = |days: i64| Some((chrono::Utc::now() + chrono::Duration::days(days)).to_rfc3339());
        let [plain, waits, later, long_back] = std::array::from_fn(|_| quick_chat(None));
        for session in [&plain, &waits, &later, &long_back] { aged(session, 90); }
        index::update(|sessions| {
            for (id, until) in [(&waits.id, None), (&later.id, day(1)), (&long_back.id, day(-40))] {
                sessions.iter_mut().find(|s| &s.id == id).unwrap().set_aside = Some(index::SetAside { until, at: index::now() });
            }
            Ok(())
        })
        .unwrap();
        let mut removed: Vec<String> = sweep_idle_quick_chats(&sink(), 30, &|_| false, &|_| {}).unwrap().into_iter().map(|s| s.id).collect();
        removed.sort();
        let mut expected = [plain.id, long_back.id];
        expected.sort();
        assert_eq!(removed, expected);
    }

    /// A bot's chats stand as long as their bot (PRO-468): retention takes
    /// none, archived by the idle sweep or not, however long it was quiet.
    fn retention_never_takes_a_bots_chat() {
        let _home = crate::store::temp_home();
        let home = quick_chat(None);
        let swept = quick_chat(None);
        let plain = quick_chat(None);
        for session in [&home, &swept, &plain] {
            aged(session, 45);
        }
        index::update(|sessions| {
            for session in sessions.iter_mut().filter(|session| session.id != plain.id) {
                crate::bots::chat::set_session_bot(session, &crate::bots::chat::BotRef { id: "b".into(), home: session.id == home.id, org: None });
            }
            let by_the_sweep = sessions.iter_mut().find(|s| s.id == swept.id).unwrap();
            by_the_sweep.archived = true;
            by_the_sweep.archive.auto_archived = true;
            Ok(())
        })
        .unwrap();
        let removed = sweep_idle_quick_chats(&sink(), 30, &|_| false, &|_| {}).unwrap();
        assert_eq!(removed.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), [plain.id.as_str()]);
        let kept: Vec<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
        assert!(kept.contains(&home.id) && kept.contains(&swept.id));
        assert!(Path::new(&home.cwd).exists());
    }

    fn idle_quick_chats_are_removed_after_the_retention_and_nothing_else_is() {
        let _home = crate::store::temp_home();
        let project = tempfile::tempdir().unwrap();
        let old = quick_chat(None);
        let recent = quick_chat(None);
        let pinned = quick_chat(None);
        let working = quick_chat(None);
        let in_use = quick_chat(None);
        let set_aside = quick_chat(None);
        let swept = quick_chat(None);
        let ordinary = session_in(project.path(), &project.path().to_string_lossy(), "Old project session");
        for session in [&old, &pinned, &working, &in_use, &set_aside, &swept, &ordinary] {
            aged(session, 45);
        }
        aged(&recent, 3);
        index::update(|sessions| {
            sessions.iter_mut().find(|s| s.id == pinned.id).unwrap().pinned = true;
            sessions.iter_mut().find(|s| s.id == working.id).unwrap().tabs[0].status = TabStatus::Waiting;
            // Archived by the reader, and by the idle sweep (#718).
            sessions.iter_mut().find(|s| s.id == set_aside.id).unwrap().archived = true;
            let by_the_sweep = sessions.iter_mut().find(|s| s.id == swept.id).unwrap();
            by_the_sweep.archived = true;
            by_the_sweep.archive.auto_archived = true;
            Ok(())
        })
        .unwrap();
        let busy = |session: &SessionEntry| session.id == in_use.id;
        let stopped = std::cell::RefCell::new(Vec::new());
        let stop = |session: &SessionEntry| stopped.borrow_mut().push(session.id.clone());
        let sink = sink();
        let mut events = sink.subscribe();

        // Kept for ever: nothing goes, however old.
        assert!(sweep_idle_quick_chats(&sink, 0, &busy, &stop).unwrap().is_empty());
        assert_eq!(index::load().unwrap().len(), 8);

        let removed = sweep_idle_quick_chats(&sink, 30, &busy, &stop).unwrap();
        let mut removed: Vec<&str> = removed.iter().map(|s| s.id.as_str()).collect();
        removed.sort();
        let mut gone = vec![old.id.as_str(), swept.id.as_str()];
        gone.sort();
        assert_eq!(removed, gone);
        let mut stopped = stopped.borrow().clone();
        stopped.sort();
        assert_eq!(stopped, gone);
        assert!(!Path::new(&old.cwd).exists());
        assert!(!Path::new(&swept.cwd).exists());
        assert_eq!(&*events.try_recv().unwrap().event, SESSION_DELETED_EVENT);
        let mut kept: Vec<String> = index::load().unwrap().into_iter().map(|s| s.id).collect();
        kept.sort();
        let mut expected = vec![recent.id.clone(), pinned.id.clone(), working.id.clone(), in_use.id.clone(), set_aside.id.clone(), ordinary.id.clone()];
        expected.sort();
        assert_eq!(kept, expected);
        for session in [&recent, &pinned, &working, &in_use, &set_aside] {
            assert!(Path::new(&session.cwd).is_dir());
        }
    }

    fn scratch_directories_no_session_uses_are_removed_once_they_are_old() {
        let _home = crate::store::temp_home();
        let chat = quick_chat(None);
        let lost = store::quick::create("left-by-a-crash").unwrap();
        // With no session at all there is no telling a lost index from an empty one.
        index::save(&[]).unwrap();
        assert_eq!(remove_orphan_scratch(std::time::Duration::ZERO), 0);
        index::save(std::slice::from_ref(&chat)).unwrap();
        // Just made: it may be a session whose index entry is a moment away.
        assert_eq!(remove_orphan_scratch(std::time::Duration::from_secs(3600)), 0);
        assert!(Path::new(&lost).is_dir());
        assert_eq!(remove_orphan_scratch(std::time::Duration::ZERO), 1);
        assert!(!Path::new(&lost).exists());
        assert!(Path::new(&chat.cwd).is_dir(), "a directory a session uses is never an orphan");
    }

    fn partial_stop_failure_keeps_every_workspace_session_and_all_history() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let first = worktree_session(dir.path());
        let second = session_in(dir.path(), &first.cwd, "Companion");
        let original = index::load().unwrap();
        let history = Path::new(&first.cwd).join("untracked-fixture.txt");
        std::fs::write(&history, "keep this work").unwrap();
        let calls = std::cell::Cell::new(0);
        let stop = |_: &SessionEntry| {
            calls.set(calls.get() + 1);
            if calls.get() == 2 { Err("fixture process still running".into()) } else { Ok(()) }
        };
        let error = remove_workspace_fallible(&sink(), &request(&first, SessionsFate::Delete, Confirmation::Forced, git::DirectDelete::Allowed), &stop).unwrap_err();
        assert!(error.contains("fixture process still running"));
        assert_eq!(calls.get(), 2);
        assert_eq!(serde_json::to_value(index::load().unwrap()).unwrap(), serde_json::to_value(&original).unwrap());
        assert!(index::get(&second.id).is_ok());
        assert_eq!(std::fs::read_to_string(history).unwrap(), "keep this work");
        assert!(Path::new(&first.cwd).join("a.txt").is_file());
        assert!(git::run(dir.path(), &["worktree", "list", "--porcelain"]).unwrap().contains(&first.cwd.replace('\\', "/")));
    }

    fn failed_quick_chat_stop_does_not_move_or_delete_its_history() {
        let _home = crate::store::temp_home();
        let chat = quick_chat(None);
        let destination = repo();
        let transcript = claude_transcript(&chat, CONVERSATION);
        let transcript_before = std::fs::read(&transcript).unwrap();
        let original = index::get(&chat.id).unwrap();
        let log = said(&chat.id, &chat.tabs[0].id, "retain this history");
        let log_before = std::fs::read(&log).unwrap();
        let marker = Path::new(&chat.cwd).join("retained.txt");
        std::fs::write(&marker, "retained").unwrap();
        let stop = |_: &SessionEntry| Err("fixture stop refused".to_string());
        assert!(set_quick_chat_cwd_fallible(&sink(), &chat.id, destination.path().to_str(), &stop).is_err());
        assert!(move_quick_chat_to_project_fallible(&sink(), &chat.id, destination.path().to_str().unwrap(), &stop).is_err());
        assert!(delete_session_blocking_fallible(&sink(), &chat.id, &stop).is_err());
        let kept = index::get(&chat.id).unwrap();
        assert_eq!(kept.cwd, chat.cwd);
        assert!(kept.is_quick());
        assert_eq!(kept, original);
        assert_eq!(std::fs::read(transcript).unwrap(), transcript_before);
        assert_eq!(std::fs::read(log).unwrap(), log_before);
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "retained");
    }

    /// The index holds every session of every project, and a panel asks
    /// for a workspace's sessions every 30 seconds: one Git listing per
    /// session kept a dozen running at all times (#1594).
    fn a_workspace_s_sessions_are_found_with_one_worktree_listing() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let root = dir.path().canonical().unwrap();
        let in_worktrees: Vec<_> = (0..4).map(|_| worktree_session(dir.path())).collect();
        let at_root: Vec<_> = (0..3).map(|n| session_in(dir.path(), root.to_str().unwrap(), &format!("Root {n}"))).collect();
        let companion = session_in(dir.path(), &in_worktrees[1].cwd, "Companion");
        let ids = |sessions: Vec<SessionEntry>| sessions.into_iter().map(|s| s.id).collect::<std::collections::BTreeSet<_>>();
        let listings = |find: &dyn Fn() -> Vec<SessionEntry>| {
            let before = git::shared::REQUESTS.with(|requests| requests.get());
            let found = find();
            (ids(found), git::shared::REQUESTS.with(|requests| requests.get()) - before)
        };

        let (found, listed) = listings(&|| sessions_within(index::load().unwrap(), &root));
        assert_eq!(found, ids(at_root.clone()));
        assert_eq!(listed, 1, "one listing for the whole index");
        let (found, listed) = listings(&|| sessions_within(index::load().unwrap(), Path::new(&in_worktrees[1].cwd)));
        assert_eq!(found, ids(vec![in_worktrees[1].clone(), companion.clone()]));
        assert_eq!(listed, 1);
        let (found, listed) = listings(&|| sessions_in_workspace(Path::new(&in_worktrees[1].cwd)).unwrap());
        assert_eq!(found, ids(vec![in_worktrees[1].clone(), companion]));
        assert!(listed <= 2, "{listed} listings");
    }

    fn deleting_a_session_never_deletes_another_session_or_its_workspace() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let companion = session_in(dir.path(), &session.cwd, "Companion");
        let stopped = std::cell::RefCell::new(Vec::new());

        let deleted = delete_session_blocking(&sink(), &session.id, &|s| stopped.borrow_mut().push(s.id.clone())).unwrap();
        assert_eq!(deleted.id, session.id);
        assert_eq!(*stopped.borrow(), vec![session.id.clone()], "only the deleted session is stopped");
        assert!(index::get(&session.id).is_err());
        assert!(index::get(&companion.id).is_ok(), "the session sharing its workspace is untouched");
        assert!(Path::new(&session.cwd).join("a.txt").exists(), "the workspace stays");

        // The last one out leaves the workspace too: it becomes an empty workspace.
        delete_session_blocking(&sink(), &companion.id, &|_| {}).unwrap();
        assert!(Path::new(&session.cwd).join("a.txt").exists());
        assert!(index::load().unwrap().is_empty());
    }

    fn a_session_takes_its_workspace_along_only_when_it_is_the_only_one_there() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        assert_eq!(sole_workspace_of(&session.id).unwrap().as_deref(), Some(session.cwd.as_str()));

        // Recorded through a path that is not the canonical one: still the same workspace.
        let companion = session_in(dir.path(), &format!("{}/.", session.cwd), "Companion");
        assert_eq!(sole_workspace_of(&session.id).unwrap(), None);
        assert_eq!(sessions_sharing_worktree(&session.id).unwrap().iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec![companion.id.as_str()]);

        // A session at the project root has no workspace of its own to take.
        let at_root = session_in(dir.path(), &dir.path().to_string_lossy(), "Root");
        assert_eq!(sole_workspace_of(&at_root.id).unwrap(), None);
    }

    fn subdirectory_workspace_identity_handles_missing_paths_and_nested_worktrees() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let mut session = worktree_session(dir.path());
        let root = PathBuf::from(&session.cwd);
        let sub = root.join("sub");
        std::fs::create_dir(&sub).unwrap();
        session.cwd = sub.to_string_lossy().into_owned();
        index::update_session(&session.id, |entry| { *entry = session.clone(); Ok(()) }).unwrap();
        let companion = session_in(dir.path(), root.to_str().unwrap(), "Root companion");
        assert_eq!(sessions_sharing_worktree(&session.id).unwrap()[0].id, companion.id);
        assert_eq!(sole_workspace_of(&session.id).unwrap(), None);
        assert_eq!(workspace_disposition(dir.path(), &sub, false).unwrap().sessions, 2);

        // A session retains its checkout identity when its cwd disappears.
        std::fs::remove_dir(&sub).unwrap();
        assert_eq!(sessions_sharing_worktree(&session.id).unwrap()[0].id, companion.id);
        assert_eq!(sessions_in_workspace(&root).unwrap().len(), 2);
        index::update_session(&session.id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        assert!(sessions_sharing_worktree(&session.id).is_err(), "a missing legacy descendant may be a nested checkout");
        index::update_session(&session.id, |entry| { entry.set_checkout_root(root.to_str()); Ok(()) }).unwrap();
        delete_session_blocking(&sink(), &companion.id, &|_| {}).unwrap();
        assert_eq!(sole_workspace_of(&session.id).unwrap().as_deref(), Some(root.to_str().unwrap()));
        std::fs::create_dir(&sub).unwrap();

        let nested = root.join("nested");
        git::run(dir.path(), &["worktree", "add", "-q", "-b", "nested-test", nested.to_str().unwrap()]).unwrap();
        let nested_sub = nested.join("sub");
        std::fs::create_dir(&nested_sub).unwrap();
        let nested_session = session_in(dir.path(), nested_sub.to_str().unwrap(), "Nested");
        let transcript = said(&nested_session.id, "nested-tab", "keep this conversation");
        assert!(sessions_sharing_worktree(&session.id).unwrap().is_empty());
        assert_eq!(sessions_in_workspace(&root).unwrap().len(), 1);
        std::fs::remove_dir_all(&nested).unwrap();
        assert!(sessions_sharing_worktree(&session.id).unwrap().is_empty());
        assert_eq!(sessions_in_workspace(&nested).unwrap()[0].id, nested_session.id);
        git::run(dir.path(), &["worktree", "prune"]).unwrap();
        assert_eq!(sessions_in_workspace(&root).unwrap().iter().map(|s| &s.id).collect::<Vec<_>>(), vec![&session.id]);
        index::update_session(&nested_session.id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        assert!(sessions_in_workspace(&root).unwrap_err().contains("Cannot establish the checkout"));
        assert!(workspace_disposition(dir.path(), &root, false).is_err());
        assert!(remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).is_err());
        assert!(root.exists());
        assert!(index::get(&nested_session.id).is_ok());
        // Once its identity is known, it is kept separate from the parent.
        index::update_session(&nested_session.id, |entry| { entry.set_checkout_root(nested.to_str()); Ok(()) }).unwrap();
        remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert!(!root.exists());
        assert!(index::get(&session.id).is_err());
        assert!(index::get(&nested_session.id).is_ok());
        assert!(transcript.exists());
    }

    fn pruned_legacy_shared_checkout_is_not_removed_without_identity() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let mut fork = worktree_session(dir.path());
        let root = PathBuf::from(&fork.cwd);
        let sub = root.join("src");
        std::fs::create_dir(&sub).unwrap();
        let companion = session_in(dir.path(), root.to_str().unwrap(), "Root companion");
        fork.cwd = sub.to_string_lossy().into_owned();
        fork.set_checkout_root(None);
        index::update_session(&fork.id, |entry| { *entry = fork.clone(); Ok(()) }).unwrap();
        index::update_session(&companion.id, |entry| { entry.set_checkout_root(None); entry.worktree_name = None; Ok(()) }).unwrap();
        let transcript = said(&fork.id, "legacy", "preserve me");
        assert!(workspace_disposition(dir.path(), &root, false).unwrap_err().contains("Cannot establish the checkout"));
        std::fs::remove_dir_all(&root).unwrap();
        git::run(dir.path(), &["worktree", "prune"]).unwrap();
        for path in [&root, &sub] {
            assert!(workspace_disposition(dir.path(), path, false).unwrap_err().contains("Cannot establish the checkout"));
            for fate in [SessionsFate::Delete, SessionsFate::Keep] {
                let mut removal = request(&fork, fate, Confirmation::Forced, git::DirectDelete::Allowed);
                removal.path = path.to_str().unwrap();
                assert!(remove_workspace(&sink(), &removal, &|_| panic!("must not stop sessions")).is_err());
            }
        }
        assert!(sessions_sharing_worktree(&fork.id).is_err());
        assert!(sole_workspace_of(&fork.id).is_err());
        assert!(sessions_sharing_worktree(&companion.id).is_err());
        assert!(sole_workspace_of(&companion.id).is_err());
        assert!(index::get(&fork.id).is_ok());
        assert!(index::get(&companion.id).is_ok());
        assert!(transcript.exists());

        // Once both records have a verified root, either spelling accounts
        // for both sessions even after Git has pruned the worktree.
        for id in [&fork.id, &companion.id] {
            index::update_session(id, |entry| { entry.set_checkout_root(root.to_str()); Ok(()) }).unwrap();
        }
        // A remembered path is insufficient if its repository cannot be read.
        index::update_session(&fork.id, |entry| { entry.project_path = dir.path().join("unavailable").to_string_lossy().into_owned(); Ok(()) }).unwrap();
        assert!(workspace_disposition(dir.path(), &root, false).unwrap_err().contains("Cannot verify the checkout"));
        index::update_session(&fork.id, |entry| { entry.project_path = dir.path().to_string_lossy().into_owned(); Ok(()) }).unwrap();
        for path in [&root, &sub] {
            let disposition = workspace_disposition(dir.path(), path, false).unwrap();
            assert_eq!(disposition.sessions, 2);
            assert!(disposition.session_ids.contains(&fork.id));
            assert!(disposition.session_ids.contains(&companion.id));
        }
        let removed = remove(&fork, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert_eq!(removed.sessions.len(), 2);
        assert!(index::get(&fork.id).is_err());
        assert!(index::get(&companion.id).is_err());
    }

    fn recreated_pruned_nested_checkout_does_not_belong_to_parent() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let parent = worktree_session(dir.path());
        let root = PathBuf::from(&parent.cwd);
        let nested = root.join("nested");
        git::run(dir.path(), &["worktree", "add", "-q", "-b", "recreated-nested", nested.to_str().unwrap()]).unwrap();
        let sub = nested.join("src");
        std::fs::create_dir(&sub).unwrap();
        let legacy = session_in(dir.path(), sub.to_str().unwrap(), "Legacy nested");
        let companion = session_in(dir.path(), nested.to_str().unwrap(), "Nested companion");
        for id in [&legacy.id, &companion.id] {
            index::update_session(id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        }
        let transcript = said(&legacy.id, "nested", "keep this conversation");
        std::fs::remove_dir_all(&nested).unwrap();
        git::run(dir.path(), &["worktree", "prune"]).unwrap();
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(crate::paths::canonicalize(git::run(&sub, &["rev-parse", "--show-toplevel"]).unwrap().trim()).unwrap(), crate::paths::canonicalize(&root).unwrap());
        for path in [&root, &nested, &sub] {
            assert!(workspace_disposition(dir.path(), path, false).unwrap_err().contains("Cannot establish the checkout"));
            for fate in [SessionsFate::Delete, SessionsFate::Keep] {
                let mut removal = request(&parent, fate, Confirmation::Forced, git::DirectDelete::Allowed);
                removal.path = path.to_str().unwrap();
                assert!(remove_workspace(&sink(), &removal, &|_| panic!("must not stop sessions")).is_err());
            }
        }
        assert!(sessions_sharing_worktree(&legacy.id).is_err());
        assert!(sole_workspace_of(&legacy.id).is_err());
        assert!(root.exists());
        assert!(index::get(&legacy.id).is_ok());
        assert!(index::get(&companion.id).is_ok());
        assert!(transcript.exists());
    }

    fn a_session_in_a_plain_folder_above_the_project_does_not_block_removal() {
        let _home = crate::store::temp_home();
        let folder = tempfile::tempdir().unwrap();
        let source = repo();
        let project = folder.path().join("project");
        git::run(source.path(), &["clone", "-q", source.path().to_str().unwrap(), project.to_str().unwrap()]).unwrap();
        let fork = worktree_session(&project);
        let root = PathBuf::from(&fork.cwd);
        let above = session_in(folder.path(), folder.path().to_str().unwrap(), "Above the project");
        index::update_session(&above.id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        let transcript = said(&above.id, "above", "keep this conversation");

        // A checkout it once had, or a repository Git cannot read, still
        // leaves its identity open.
        index::update_session(&above.id, |entry| { entry.set_checkout_root(folder.path().to_str()); Ok(()) }).unwrap();
        assert!(workspace_disposition(&project, &root, false).unwrap_err().contains("Cannot establish the checkout"));
        index::update_session(&above.id, |entry| { entry.set_checkout_root(None); Ok(()) }).unwrap();
        std::fs::write(folder.path().join(".git"), "gitdir: /missing").unwrap();
        assert!(workspace_disposition(&project, &root, false).unwrap_err().contains("Cannot establish the checkout"));
        std::fs::remove_file(folder.path().join(".git")).unwrap();

        assert_eq!(workspace_disposition(&project, &root, false).unwrap().session_ids, vec![fork.id.clone()]);
        let removed = remove(&fork, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert_eq!(removed.sessions.len(), 1);
        assert!(!root.exists());
        assert!(index::get(&above.id).is_ok());
        assert!(transcript.exists());
    }

    fn removing_a_session_with_a_missing_cwd_removes_its_checkout() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let mut session = worktree_session(dir.path());
        let root = PathBuf::from(&session.cwd);
        let sub = root.join("sub");
        std::fs::create_dir(&sub).unwrap();
        session.cwd = sub.to_string_lossy().into_owned();
        index::update_session(&session.id, |entry| { *entry = session.clone(); Ok(()) }).unwrap();
        std::fs::remove_dir(&sub).unwrap();
        assert_eq!(sole_workspace_of(&session.id).unwrap().as_deref(), root.to_str());
        let removed = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert_eq!(removed.sessions.len(), 1);
        assert!(!root.exists());
        assert!(index::get(&session.id).is_err());
    }

    fn deleting_a_workspace_deletes_every_session_in_it() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let companion = session_in(dir.path(), &session.cwd, "Companion");
        let bystander = session_in(dir.path(), &dir.path().to_string_lossy(), "Root");
        let stopped = std::cell::Cell::new(0);

        let removed = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| stopped.set(stopped.get() + 1)).unwrap();
        assert_eq!(stopped.get(), 2);
        let mut ids: Vec<&str> = removed.sessions.iter().map(|s| s.id.as_str()).collect();
        ids.sort();
        let mut expected = vec![session.id.as_str(), companion.id.as_str()];
        expected.sort();
        assert_eq!(ids, expected);
        assert!(!Path::new(&session.cwd).exists());
        assert_eq!(index::load().unwrap().iter().map(|s| s.id.clone()).collect::<Vec<_>>(), vec![bystander.id]);
    }

    fn settling_removes_the_workspace_and_keeps_its_sessions() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let transcript = claude_transcript(&session, CONVERSATION);

        let removed = remove(&session, SessionsFate::Keep, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists());
        assert_eq!(removed.sessions.len(), 1);
        let kept = index::get(&session.id).unwrap();
        assert!(kept.worktree_removed && kept.worktree_name.is_none());
        assert_eq!(kept.cwd, kept.project_path);
        assert_eq!(kept.removed_workspace.as_ref().map(|w| w.path.as_str()), Some(session.cwd.as_str()));
        assert!(transcript.exists(), "resume still reads the conversation");

        // Deleting the kept session later removes what the agent kept for it.
        delete_session_blocking(&sink(), &session.id, &|_| {}).unwrap();
        assert!(!transcript.exists());
    }

    fn keeping_workspaces_preserves_both_provider_resume_files_and_original_context() {
        for missing in [false, true] {
            let _home = crate::store::temp_home();
            let dir = repo();
            let session = worktree_session(dir.path());
            let claude = claude_transcript(&session, CONVERSATION);
            let codex_session = session_in(dir.path(), &session.cwd, "Codex companion");
            let codex_id = "22222222-2222-4222-8222-222222222222";
            let codex_tab = add_tab_entry(&codex_session.id, &NewTab { transport: Default::default(), harness: "codex".into(), model: String::new(), effort: None, permission_mode: None }).unwrap();
            index::update_tab(&codex_session.id, &codex_tab.id, |tab| {
                tab.provider_session_id = Some(codex_id.into());
                Ok(())
            })
            .unwrap();
            let home = crate::agent_data::codex_managed_root().unwrap();
            let rollout = home.join("sessions/2026/10/24").join(format!("rollout-{codex_id}.jsonl"));
            std::fs::create_dir_all(rollout.parent().unwrap()).unwrap();
            let content = include_str!("harness/codex/fixtures/rollout.jsonl");
            std::fs::write(&rollout, content).unwrap();
            let claude_before = std::fs::read(&claude).unwrap();
            if missing {
                std::fs::remove_dir_all(&session.cwd).unwrap();
            }
            remove(&session, SessionsFate::Keep, git::DirectDelete::Never, &|_| {}).unwrap();
            // Reload persisted entries and resolve exactly the files used by resume.
            let kept = index::get(&session.id).unwrap();
            let codex_kept = index::get(&codex_session.id).unwrap();
            assert_eq!(kept.cwd, kept.project_path);
            assert_eq!(kept.removed_workspace.as_ref().unwrap().path, session.cwd);
            assert_eq!(kept.removed_workspace.as_ref().unwrap().branch, session.branch);
            let found = crate::harness::claude::transcript::locate_in(&crate::agent_data::claude_projects_root().unwrap(), &kept.cwd, CONVERSATION);
            assert_eq!(std::fs::read(found).unwrap(), claude_before);
            assert_eq!(codex_kept.tabs[0].provider_session_id.as_deref(), Some(codex_id));
            assert_eq!(crate::harness::codex::home::find_rollout(&home, codex_id), Some(rollout.clone()));
            assert_eq!(std::fs::read_to_string(&rollout).unwrap(), content);
            delete_session_blocking(&sink(), &session.id, &|_| {}).unwrap();
            assert!(!claude.exists());
            assert!(rollout.exists());
            delete_session_blocking(&sink(), &codex_session.id, &|_| {}).unwrap();
            assert!(!rollout.exists());
            assert!(dir.path().join("a.txt").exists());
        }
    }

    fn an_unsafe_workspace_is_left_alone_without_the_second_confirmation() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        std::fs::write(Path::new(&session.cwd).join("unsaved.txt"), "x").unwrap();
        let stopped = std::cell::Cell::new(0);

        let error = remove_workspace(&sink(), &request(&session, SessionsFate::Delete, Confirmation::Single, git::DirectDelete::Never), &|_| stopped.set(stopped.get() + 1)).unwrap_err();
        assert!(error.starts_with(NEEDS_CONFIRMATION), "{error}");
        assert!(error.contains("1 uncommitted file"), "{error}");
        assert_eq!(stopped.get(), 0, "nothing is stopped for a removal that does not happen");
        assert!(Path::new(&session.cwd).join("unsaved.txt").exists());
        assert!(index::get(&session.id).is_ok());

        remove(&session, SessionsFate::Delete, git::DirectDelete::Never, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists());
        assert!(index::get(&session.id).is_err());
    }

    fn a_second_confirmation_counts_only_for_what_was_shown() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let cwd = Path::new(&session.cwd);
        std::fs::write(cwd.join("unsaved.txt"), "x").unwrap();
        // What the dialog showed, and the person confirmed.
        let shown = crate::landed::check(dir.path(), cwd, crate::landed::Fetch::Skip).digest;

        // More appears before the removal: the confirmation no longer covers it.
        std::fs::write(cwd.join("more.txt"), "y").unwrap();
        let error = remove_workspace(&sink(), &request(&session, SessionsFate::Delete, Confirmation::Shown(shown.clone()), git::DirectDelete::Allowed), &|_| {}).unwrap_err();
        assert!(error.starts_with(NEEDS_CONFIRMATION) && error.contains("not what was confirmed"), "{error}");
        assert!(error.contains("2 uncommitted files"), "the new state is what is shown: {error}");
        assert!(cwd.join("more.txt").exists());
        assert!(index::get(&session.id).is_ok());

        // Confirmed again for the state as it is now, it goes.
        let now = crate::landed::check(dir.path(), cwd, crate::landed::Fetch::Skip).digest;
        remove_workspace(&sink(), &request(&session, SessionsFate::Delete, Confirmation::Shown(now), git::DirectDelete::Allowed), &|_| {}).unwrap();
        assert!(!cwd.exists());
    }

    fn a_confirmation_with_ignored_files_holds_where_nothing_can_be_fetched() {
        let _home = crate::store::temp_home();
        for offline in [false, true] {
            let dir = repo();
            let session = worktree_session(dir.path());
            let cwd = Path::new(&session.cwd);
            std::fs::write(dir.path().join(".git/info/exclude"), "/.raccoon/\n.env.local\n").unwrap();
            std::fs::write(cwd.join(".env.local"), "KEY=1\n").unwrap();
            if offline {
                // A remote that is known here, and does not answer.
                git::run(dir.path(), &["remote", "add", "origin", dir.path().join("gone").to_str().unwrap()]).unwrap();
                git::run(dir.path(), &["update-ref", "refs/remotes/origin/main", "HEAD"]).unwrap();
            }
            let shown = crate::landed::check(dir.path(), cwd, crate::landed::Fetch::Fresh);
            assert!(shown.losses.iter().any(|line| line.contains(".env.local")), "{:?}", shown.losses);
            let mut removal = request(&session, SessionsFate::Delete, Confirmation::Shown(shown.digest), git::DirectDelete::Never);
            removal.fetch = crate::landed::Fetch::Fresh;

            // Another one since then was not shown.
            std::fs::write(cwd.join(".env.local.2"), "x").unwrap();
            std::fs::write(dir.path().join(".git/info/exclude"), "/.raccoon/\n.env.local*\n").unwrap();
            assert!(remove_workspace(&sink(), &removal, &|_| {}).unwrap_err().starts_with(NEEDS_CONFIRMATION));
            assert!(cwd.join(".env.local.2").exists());

            std::fs::remove_file(cwd.join(".env.local.2")).unwrap();
            remove_workspace(&sink(), &removal, &|_| {}).unwrap();
            assert!(!cwd.exists(), "offline: {offline}");
        }
    }

    fn work_written_while_the_sessions_are_being_stopped_is_not_deleted() {
        let _home = crate::store::temp_home();
        let (dir, _remote) = repo_with_remote();
        let session = worktree_session(dir.path());
        let cwd = PathBuf::from(&session.cwd);
        let mut request = request(&session, SessionsFate::Delete, Confirmation::Single, git::DirectDelete::Never);
        request.fetch = crate::landed::Fetch::Fresh;

        // The check finds it clean and merged; then, before it has stopped,
        // the agent writes a file.
        let late = cwd.join("written-while-stopping.txt");
        let error = remove_workspace(&sink(), &request, &|_| std::fs::write(&late, "the agent's last output").unwrap()).unwrap_err();
        assert!(error.starts_with(NEEDS_CONFIRMATION), "{error}");
        assert!(error.contains("changed while its sessions were being stopped"), "{error}");
        assert!(late.exists());
        assert!(index::get(&session.id).is_ok());
    }

    fn a_session_added_since_the_dialog_opened_is_not_deleted_unnamed() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        // The dialog named one session.
        let shown = vec![session.id.clone()];
        // Another is started in the workspace from a second window.
        let newcomer = session_in(dir.path(), &session.cwd, "Started meanwhile");
        let stopped = std::cell::Cell::new(0);
        let mut removal = request(&session, SessionsFate::Delete, Confirmation::Forced, git::DirectDelete::Allowed);
        removal.expected_sessions = Some(&shown);

        let error = remove_workspace(&sink(), &removal, &|_| stopped.set(stopped.get() + 1)).unwrap_err();
        assert!(error.starts_with(SESSIONS_CHANGED), "{error}");
        assert!(error.contains("Started meanwhile"), "the error names what is there now: {error}");
        assert_eq!(stopped.get(), 0);
        assert!(Path::new(&session.cwd).join("a.txt").exists());
        assert!(index::get(&session.id).is_ok() && index::get(&newcomer.id).is_ok());

        // One that left is a change too.
        delete_session_blocking(&sink(), &newcomer.id, &|_| {}).unwrap();
        delete_session_blocking(&sink(), &session.id, &|_| {}).unwrap();
        assert!(remove_workspace(&sink(), &removal, &|_| {}).unwrap_err().starts_with(SESSIONS_CHANGED));

        // Named as it is now (no sessions), it goes.
        let none: Vec<String> = Vec::new();
        removal.expected_sessions = Some(&none);
        remove_workspace(&sink(), &removal, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists());
    }

    fn a_session_started_while_the_workspace_was_being_checked_stops_the_removal() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let project = dir.path().to_path_buf();
        let cwd = session.cwd.clone();
        // It arrives after the first look at the sessions: here, while the
        // one that was there is being stopped.
        let started = std::cell::Cell::new(false);
        let stop = |_: &SessionEntry| {
            if !started.replace(true) {
                session_in(&project, &cwd, "Started during the check");
            }
        };
        let error = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &stop).unwrap_err();
        assert!(error.starts_with(SESSIONS_CHANGED) && error.contains("Started during the check"), "{error}");
        assert!(Path::new(&session.cwd).join("a.txt").exists());
        assert_eq!(index::load().unwrap().len(), 2, "neither session is deleted");
    }

    fn a_session_running_in_a_subdirectory_belongs_to_the_workspace() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let sub = Path::new(&session.cwd).join("docs");
        std::fs::create_dir_all(&sub).unwrap();
        let nested = session_in(dir.path(), &sub.to_string_lossy(), "In a subdirectory");
        let at_root = session_in(dir.path(), &dir.path().to_string_lossy(), "Root");

        let ids = |path: &Path| -> Vec<String> {
            let mut ids: Vec<String> = sessions_in_workspace(path).unwrap().into_iter().map(|s| s.id).collect();
            ids.sort();
            ids
        };
        let mut expected = vec![session.id.clone(), nested.id.clone()];
        expected.sort();
        assert_eq!(ids(Path::new(&session.cwd)), expected);
        // The project's own checkout contains the worktree folder, and does
        // not thereby own the sessions of the worktrees in it.
        assert_eq!(ids(dir.path()), vec![at_root.id.clone()]);

        let removed = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert_eq!(removed.sessions.len(), 2, "it is named, stopped and deleted with the workspace");
        assert!(index::get(&nested.id).is_err());
        assert!(index::get(&at_root.id).is_ok());
    }

    fn a_clean_merged_workspace_needs_no_second_confirmation_and_its_branch_goes() {
        let _home = crate::store::temp_home();
        let (dir, _remote) = repo_with_remote();
        let session = worktree_session(dir.path());
        let name = session.worktree_name.clone().unwrap();
        let mut request = request(&session, SessionsFate::Delete, Confirmation::Single, git::DirectDelete::Never);
        request.fetch = crate::landed::Fetch::Fresh;
        let removed = remove_workspace(&sink(), &request, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists());
        assert_eq!(removed.removal.kept_branch, None);
        assert!(!git::worktree_branch_names(dir.path()).contains(&name));
    }

    fn recent_fetch_removal_reuses_fresh_fetch_and_refetches_if_a_merge_just_landed() {
        let _home = crate::store::temp_home();
        let (dir, remote) = repo_with_remote();
        let session = worktree_session(dir.path());
        let cwd = Path::new(&session.cwd);
        std::fs::write(cwd.join("feature.txt"), "done\n").unwrap();
        git::run(cwd, &["add", "."]).unwrap();
        git::run(cwd, &["commit", "-q", "-m", "feature"]).unwrap();
        let branch = session.branch.clone().unwrap();
        git::run(cwd, &["push", "-q", "origin", &branch]).unwrap();

        // Opening the dialog fetches origin/main while the branch is not merged yet.
        let disp = workspace_disposition(dir.path(), cwd, true).unwrap();
        assert!(!disp.landed.as_ref().unwrap().safe);

        // The PR merges on the remote moments later.
        let other = tempfile::tempdir().unwrap();
        git::run(other.path(), &["clone", "-q", remote.path().to_str().unwrap(), "."]).unwrap();
        git::run(other.path(), &["config", "user.email", "t@example.com"]).unwrap();
        git::run(other.path(), &["config", "user.name", "T"]).unwrap();
        git::run(other.path(), &["merge", "-q", "--no-ff", "-m", "merge", &format!("origin/{branch}")]).unwrap();
        git::run(other.path(), &["push", "-q", "origin", "main"]).unwrap();

        // Removing with Fetch::Recent sees the recent fetch is not safe yet, falls back to Fetch::Fresh, and succeeds.
        let mut req = request(&session, SessionsFate::Delete, Confirmation::Single, git::DirectDelete::Never);
        req.fetch = crate::landed::Fetch::Recent(std::time::Duration::from_secs(30));
        remove_workspace(&sink(), &req, &|_| {}).unwrap();
        assert!(!cwd.exists());
    }

    fn an_unmerged_branch_is_kept_even_after_the_second_confirmation() {
        let _home = crate::store::temp_home();
        let (dir, _remote) = repo_with_remote();
        let session = worktree_session(dir.path());
        let cwd = Path::new(&session.cwd);
        std::fs::write(cwd.join("work.txt"), "unpushed, unmerged").unwrap();
        git::run(cwd, &["add", "."]).unwrap();
        git::run(cwd, &["commit", "-q", "-m", "only here"]).unwrap();
        let commit = git::run(cwd, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let branch = session.branch.clone().unwrap();
        let shown = crate::landed::check(dir.path(), cwd, crate::landed::Fetch::Fresh).digest;

        let mut request = request(&session, SessionsFate::Delete, Confirmation::Shown(shown), git::DirectDelete::Allowed);
        request.fetch = crate::landed::Fetch::Fresh;
        // "Also delete the branch" is on, as it would be if the person turned it on.
        request.delete_branch = true;
        let removed = remove_workspace(&sink(), &request, &|_| {}).unwrap();
        assert!(!cwd.exists());
        assert_eq!(removed.removal.kept_branch.as_deref(), Some(branch.as_str()), "what the confirmation promised");
        assert_eq!(git::run(dir.path(), &["rev-parse", &branch]).unwrap().trim(), commit);
    }

    fn a_workspace_with_an_initialised_submodule_can_be_removed_after_the_second_confirmation() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let lib = tempfile::tempdir().unwrap();
        git::run(lib.path(), &["init", "-q", "-b", "main"]).unwrap();
        git::run(lib.path(), &["-c", "user.name=L", "-c", "user.email=l@example.com", "commit", "-q", "--allow-empty", "-m", "lib"]).unwrap();
        git::run(dir.path(), &["-c", "protocol.file.allow=always", "submodule", "add", "-q", lib.path().to_str().unwrap(), "lib"]).unwrap();
        git::run(dir.path(), &["commit", "-q", "-m", "add lib"]).unwrap();
        let _remote = attach_local_remote(dir.path());
        let session = worktree_session(dir.path());
        let cwd = Path::new(&session.cwd);
        git::run(cwd, &["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]).unwrap();
        assert!(cwd.join("lib/.git").exists());

        // Clean and merged, but what is inside a submodule cannot be checked:
        // one confirmation is not enough, and the reason is said.
        let mut single = request(&session, SessionsFate::Delete, Confirmation::Single, git::DirectDelete::Never);
        single.fetch = crate::landed::Fetch::Fresh;
        let error = remove_workspace(&sink(), &single, &|_| {}).unwrap_err();
        assert!(error.starts_with(NEEDS_CONFIRMATION) && error.contains("submodule"), "{error}");
        assert!(cwd.exists());

        // Confirmed for what was shown, it goes. (Git itself refuses to
        // remove a worktree with a submodule unless forced, which is what the
        // confirmed path does.)
        let shown = crate::landed::check(dir.path(), cwd, crate::landed::Fetch::Fresh).digest;
        let mut confirmed = request(&session, SessionsFate::Delete, Confirmation::Shown(shown), git::DirectDelete::Never);
        confirmed.fetch = crate::landed::Fetch::Fresh;
        remove_workspace(&sink(), &confirmed, &|_| {}).unwrap();
        assert!(!cwd.exists());
        assert!(index::get(&session.id).is_err());
    }

    fn a_folder_that_is_not_on_disk_cannot_be_checked_and_needs_the_second_confirmation() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        // Gone from disk: removed by hand, or its volume is not mounted.
        std::fs::remove_dir_all(&session.cwd).unwrap();

        let error = remove_workspace(&sink(), &request(&session, SessionsFate::Delete, Confirmation::Single, git::DirectDelete::Never), &|_| {}).unwrap_err();
        assert!(error.starts_with(NEEDS_CONFIRMATION) && error.contains("not on disk"), "{error}");
        assert!(index::get(&session.id).is_ok(), "its session is not deleted on one confirmation");

        remove(&session, SessionsFate::Delete, git::DirectDelete::Never, &|_| {}).unwrap();
        assert!(index::get(&session.id).is_err());
    }

    fn the_projects_own_checkout_is_never_removed() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let at_root = session_in(dir.path(), &dir.path().to_string_lossy(), "Root");
        for fate in [SessionsFate::Delete, SessionsFate::Keep] {
            assert!(remove(&at_root, fate, git::DirectDelete::Allowed, &|_| {}).is_err());
        }
        assert!(dir.path().join("a.txt").exists());
        assert!(index::get(&at_root.id).is_ok());
    }

    fn deleting_a_workspace_removes_its_sessions_agent_data_and_settling_does_not() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let doomed = worktree_session(dir.path());
        let transcript = claude_transcript(&doomed, CONVERSATION);
        remove(&doomed, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert!(!Path::new(&doomed.cwd).exists());
        assert!(!transcript.parent().unwrap().exists());
    }

    fn a_failed_removal_leaves_the_sessions_and_their_agent_data_alone() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let companion = session_in(dir.path(), &session.cwd, "Companion");
        let transcript = claude_transcript(&session, CONVERSATION);
        let stopped = std::cell::Cell::new(0);

        let locked = ReadOnly::new(Path::new(&session.cwd));
        let error = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| stopped.set(stopped.get() + 1)).unwrap_err();
        assert!(error.contains(&session.cwd), "the message names the directory: {error}");
        assert_eq!(stopped.get(), 2, "every session in the workspace is stopped before the removal is tried");
        assert!(Path::new(&session.cwd).join("a.txt").exists());
        assert!(index::get(&session.id).is_ok() && index::get(&companion.id).is_ok(), "the sessions still point at the leftover workspace");
        assert!(transcript.exists());

        // Once whatever held the directory lets go, the same removal works.
        drop(locked);
        let removed = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert_eq!(removed.sessions.len(), 2);
        assert!(!Path::new(&session.cwd).exists());
        assert!(index::load().unwrap().is_empty());
    }

    fn a_workspace_made_under_an_older_worktree_folder_is_removed_by_its_own_path() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        // The worktree folder setting changes after the session was made.
        let settings = crate::store::settings::Settings { worktree_dir: ".elsewhere".into(), ..Default::default() };
        crate::store::settings::save(&settings).unwrap();
        // A directory of the same name under the new folder is not the session's.
        let look_alike = git::worktree_path(dir.path(), session.worktree_name.as_deref().unwrap());
        std::fs::create_dir_all(&look_alike).unwrap();
        std::fs::write(look_alike.join("not-the-sessions.txt"), "keep").unwrap();

        remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists(), "the session's real checkout is what goes");
        assert!(look_alike.join("not-the-sessions.txt").exists());
    }

    fn a_workspace_already_gone_takes_nothing_else_by_name() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        let name = session.worktree_name.clone().unwrap();
        git::run(dir.path(), &["worktree", "remove", "--force", &session.cwd]).unwrap();
        let settings = crate::store::settings::Settings { worktree_dir: ".elsewhere".into(), ..Default::default() };
        crate::store::settings::save(&settings).unwrap();
        let look_alike = git::worktree_path(dir.path(), &name);
        std::fs::create_dir_all(&look_alike).unwrap();
        std::fs::write(look_alike.join("not-the-sessions.txt"), "keep").unwrap();

        let removed = remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert_eq!(removed.sessions.len(), 1);
        assert!(index::get(&session.id).is_err());
        assert!(look_alike.join("not-the-sessions.txt").exists(), "the same-named directory is not the session's");
        assert!(git::worktree_branch_names(dir.path()).contains(&name), "nor is a branch removed by name");
    }

    fn a_caller_that_showed_nothing_never_deletes_a_broken_worktree_directly() {
        let _home = crate::store::temp_home();
        let dir = repo();
        let session = worktree_session(dir.path());
        std::fs::write(Path::new(&session.cwd).join("unsaved.txt"), "x").unwrap();
        std::fs::remove_file(Path::new(&session.cwd).join(".git")).unwrap();

        assert!(remove(&session, SessionsFate::Delete, git::DirectDelete::Never, &|_| {}).is_err());
        assert!(Path::new(&session.cwd).join("unsaved.txt").exists());
        assert!(index::get(&session.id).is_ok());

        // The desktop, after its confirmation, may.
        remove(&session, SessionsFate::Delete, git::DirectDelete::Allowed, &|_| {}).unwrap();
        assert!(!Path::new(&session.cwd).exists());
    }

    #[test]
    fn session_ops_batch_1() {
        pull_request_sessions_require_an_isolated_target();
        native_codex_is_for_codex_conversations_a_person_starts_in_a_mode_it_can_serve();
        a_shell_in_a_tab_that_became_a_terminal_is_a_shell_in_use();
        closing_a_tab_deletes_nothing_of_its_conversation_and_it_reopens_with_it();
        only_a_closed_tab_pushed_out_by_newer_ones_loses_its_log();
        a_renamed_tab_keeps_the_readers_title_until_it_is_reset();
        failed_fetch_warning_survives_session_storage();
        only_a_made_up_title_gives_way_to_the_agents();
        a_session_from_a_long_prompt_gets_a_short_name_for_any_agent();
        tabs_take_the_name_made_for_them_as_the_phone_is_sent_it();
    }

    #[test]
    fn session_ops_batch_2() {
        a_tab_beside_others_is_named_for_the_conversation_it_holds();
        a_name_the_person_set_is_kept();
        a_prompt_of_one_sentence_keeps_its_first_line();
        a_ticket_reference_leads_the_name();
        setup_persistence_failure_does_not_fail_an_existing_worktree_creation();
        creates_named_sessions_and_derives_unique_title_slugs();
        explicit_invalid_or_taken_names_create_nothing();
        explicit_names_require_a_new_git_worktree();
        concurrent_requests_cannot_claim_the_same_explicit_name();
        issue_metadata_provides_defaults_and_explicit_choices_win();
    }

    #[test]
    fn session_ops_batch_3() {
        workspace_rename_rejects_collisions_and_keeps_all_sessions_in_sync();
        archive_failure_keeps_workspace_and_sessions_until_explicit_consent();
        an_untrusted_committed_setup_script_does_not_hold_up_the_saved_archive_script();
        successful_archive_finishes_before_removal_and_script_changes_invalidate_consent();
        clearing_archive_script_releases_pending_retry_and_bypass_logs();
        a_quick_chat_needs_no_project_and_runs_in_a_scratch_directory_of_its_own();
        a_quick_chat_can_start_in_a_folder_that_does_not_become_a_project();
        a_quick_chat_that_cannot_be_created_leaves_no_session_and_no_directory();
        deleting_a_quick_chat_removes_its_scratch_directory_and_what_the_agent_kept_for_it();
        a_quick_chat_can_be_pointed_at_a_folder_and_back_and_its_conversation_follows();
    }

    #[test]
    fn session_ops_batch_4() {
        only_a_quick_chat_can_be_pointed_elsewhere_or_moved();
        moving_a_quick_chat_into_a_project_keeps_its_tabs_and_history();
        creating_in_an_existing_worktree_preserves_metadata_and_the_source_conversation();
        moving_to_a_project_preserves_its_managed_and_external_worktrees();
        moving_from_a_subdirectory_of_the_target_checkout_keeps_that_directory();
        unrelated_folders_and_repositories_do_not_become_target_worktrees();
        a_moved_quick_chat_keeps_the_files_it_made_until_it_is_deleted();
        a_fork_that_has_not_started_takes_its_parents_conversation_along_when_it_moves();
        deleting_a_forked_quick_chat_removes_the_copy_of_its_parents_transcript();
        retention_never_takes_a_bots_chat();
    }

    #[test]
    fn session_ops_batch_5() {
        idle_quick_chats_are_removed_after_the_retention_and_nothing_else_is();
        scratch_directories_no_session_uses_are_removed_once_they_are_old();
        partial_stop_failure_keeps_every_workspace_session_and_all_history();
        failed_quick_chat_stop_does_not_move_or_delete_its_history();
        a_workspace_s_sessions_are_found_with_one_worktree_listing();
        deleting_a_session_never_deletes_another_session_or_its_workspace();
        a_session_takes_its_workspace_along_only_when_it_is_the_only_one_there();
        subdirectory_workspace_identity_handles_missing_paths_and_nested_worktrees();
        pruned_legacy_shared_checkout_is_not_removed_without_identity();
        recreated_pruned_nested_checkout_does_not_belong_to_parent();
        a_session_in_a_plain_folder_above_the_project_does_not_block_removal();
    }

    #[test]
    fn session_ops_batch_6() {
        removing_a_session_with_a_missing_cwd_removes_its_checkout();
        deleting_a_workspace_deletes_every_session_in_it();
        settling_removes_the_workspace_and_keeps_its_sessions();
        keeping_workspaces_preserves_both_provider_resume_files_and_original_context();
        an_unsafe_workspace_is_left_alone_without_the_second_confirmation();
        a_second_confirmation_counts_only_for_what_was_shown();
        a_confirmation_with_ignored_files_holds_where_nothing_can_be_fetched();
        work_written_while_the_sessions_are_being_stopped_is_not_deleted();
        a_session_added_since_the_dialog_opened_is_not_deleted_unnamed();
        a_session_started_while_the_workspace_was_being_checked_stops_the_removal();
        a_session_running_in_a_subdirectory_belongs_to_the_workspace();
    }

    #[test]
    fn session_ops_batch_7() {
        a_clean_merged_workspace_needs_no_second_confirmation_and_its_branch_goes();
        recent_fetch_removal_reuses_fresh_fetch_and_refetches_if_a_merge_just_landed();
        an_unmerged_branch_is_kept_even_after_the_second_confirmation();
        a_workspace_with_an_initialised_submodule_can_be_removed_after_the_second_confirmation();
        a_folder_that_is_not_on_disk_cannot_be_checked_and_needs_the_second_confirmation();
        the_projects_own_checkout_is_never_removed();
        deleting_a_workspace_removes_its_sessions_agent_data_and_settling_does_not();
        a_failed_removal_leaves_the_sessions_and_their_agent_data_alone();
        a_workspace_made_under_an_older_worktree_folder_is_removed_by_its_own_path();
        a_workspace_already_gone_takes_nothing_else_by_name();
        a_caller_that_showed_nothing_never_deletes_a_broken_worktree_directly();
    }
}
