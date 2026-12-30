//! Forking a tab's conversation (PRO-379): into a new tab beside it, or into
//! a new session on a worktree of its own with the turn's files where they
//! were kept. Shared by the desktop's commands and a runtime's
//! `session.fork` (#1326), so a cloud or machine session forks exactly as a
//! local one does. Nothing here announces the fork; each caller does.
use std::collections::BTreeMap;
use std::path::Path;

use serde::Deserialize;

use crate::store::index::{self, SessionEntry, TabEntry, TabStatus};
use crate::{git, names, store};

fn err<E: std::fmt::Display>(e: E) -> String {
    format!("{e:#}")
}

/// Where a fork from a turn goes (PRO-379).
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ForkInto {
    /// A new tab beside the source, in the same checkout.
    Tab,
    /// A new session, on a worktree of its own with the turn's files where it can.
    Session,
}

/// Error shown when the source checkout's HEAD is detached (PRO-236, screen 03.16).
pub(crate) const DETACHED_HEAD_ERROR: &str = "Can't fork: HEAD is detached. Check out a branch in this worktree, then try again.";

/// Notice shown in a forked tab when the parent agent conversation could not be
/// loaded and the agent has to start fresh.
pub(crate) const FORK_LOST_NOTICE: &str = "This fork could not load the original conversation; the agent starts fresh.";

/// Duplicate a Codex tab's latest rollout under a new UUID so a fork resumes full context.
fn duplicate_codex_latest_rollout(tab: &TabEntry) -> Option<(String, String)> {
    let parent = tab.provider_session_id.as_deref()?;
    let rollout = [
        crate::agent_data::codex_account_home_of(tab),
        crate::harness::codex::home::managed_root().ok(),
        crate::harness::codex::home::native_root_if_made(),
        crate::harness::codex::home::user_root(),
    ]
    .into_iter()
    .flatten()
    .find_map(|home| crate::harness::codex::home::find_rollout(&home, parent))?;
    let source = std::fs::read_to_string(&rollout).ok()?;
    let provider = uuid::Uuid::new_v4().to_string();
    let native = crate::harness::reset::duplicate("codex", &source, parent, &provider, None)
        .or_else(|_| crate::harness::reset::duplicate_for_reset("codex", &source, parent, &provider, None))
        .ok()?;
    Some((provider, native))
}

fn fork_lost_status_envelope(session_id: &str, tab_id: &str, harness: &str, next_seq: u64) -> serde_json::Value {
    serde_json::json!({
        "id": uuid::Uuid::now_v7().to_string(),
        "sessionId": session_id,
        "tabId": tab_id,
        "harness": harness,
        "seq": next_seq,
        "ts": index::now(),
        "payload": {
            "type": "status",
            "text": FORK_LOST_NOTICE,
        }
    })
}

/// End the turn a copied log leaves open. It runs on in the original; the
/// copy has no agent at work in it. Left open, the copy would say at every
/// opening that its connection was lost. The original's warning about that
/// turn goes with it; cards it left open are cancelled when the copy is read.
fn settle_copied_turn(values: &mut Vec<serde_json::Value>, session_id: &str, tab_id: &str, harness: &str) {
    use crate::events::{Payload, TurnStatus};
    let events: Vec<crate::events::AgentEvent> = values.iter().filter_map(|value| serde::Deserialize::deserialize(value).ok()).collect();
    if !crate::recovery::turn_left_open(&events) { return; }
    let last = values.iter().filter_map(|value| value["seq"].as_u64()).max().unwrap_or(0);
    let ended = [
        Payload::Recovery { kind: None },
        Payload::TurnCompleted { status: TurnStatus::Aborted, final_text: None, usage: None, duration_ms: None, head: None, auth_failed: false, detail: None },
    ];
    for (seq, payload) in (last + 1..).zip(ended) {
        values.push(serde_json::json!({
            "id": uuid::Uuid::now_v7().to_string(), "sessionId": session_id, "tabId": tab_id, "harness": harness,
            "seq": seq, "ts": index::now(), "payload": payload,
        }));
    }
}

/// Refuse to fork from a Git checkout whose HEAD is detached so the user gets a clear
/// recovery instruction rather than an unnamed commit fork.
pub(crate) fn ensure_not_detached_head(cwd: &Path) -> Result<(), String> {
    if !cwd.is_dir() || git::common_dir(cwd).is_none() {
        return Ok(());
    }
    if git::current_branch(cwd).is_none() && git::run(cwd, &["rev-parse", "--verify", "HEAD"]).is_ok() {
        return Err(DETACHED_HEAD_ERROR.into());
    }
    Ok(())
}

/// Record where a forked tab came from so the transcript can render its notice
/// (`Forked from "…", turn N`, PRO-236 screen 03.16).
fn record_fork_provenance(src: &SessionEntry, tab: &TabEntry, new_tab: &mut TabEntry, turn: Option<usize>) {
    let title = tab
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| {
            let session_title = src.title.trim();
            (!session_title.is_empty()).then_some(session_title)
        });
    if let Some(title) = title {
        new_tab.unknown.insert("forkedFromTitle".into(), serde_json::Value::String(title.to_string()));
    } else {
        new_tab.unknown.remove("forkedFromTitle");
    }
    new_tab.unknown.insert("forkedFromTabId".into(), serde_json::Value::String(tab.id.clone()));
    if let Some(turn) = turn {
        new_tab.unknown.insert("forkedFromTurn".into(), serde_json::json!(turn));
    } else {
        new_tab.unknown.remove("forkedFromTurn");
    }
}

/// A session fork is named after the conversation as the list showed it (a one-tab
/// session by its tab, any other by its own title), marked as a fork, so the two
/// rows can be told apart.
fn fork_title(src: &SessionEntry, tab: &TabEntry) -> String {
    let own = src.title.trim();
    let shown = if src.tabs.len() > 1 && !own.is_empty() {
        own
    } else {
        tab.title.as_deref().map(str::trim).filter(|title| !title.is_empty()).unwrap_or(own)
    };
    format!("{shown} (fork)")
}

/// A tab's new copy for a fork: idle, not yet run, on the account the source ran on.
pub(crate) fn forked_tab(tab: &TabEntry, now: &str) -> TabEntry {
    let mut new_tab = tab.clone();
    new_tab.id = uuid::Uuid::now_v7().to_string();
    new_tab.status = TabStatus::Idle;
    new_tab.created = now.to_owned();
    new_tab.modified = now.to_owned();
    // Claude can fork a conversation; Codex starts a new thread over the copied log.
    new_tab.fork_from = if tab.harness == "claude" { tab.provider_session_id.clone() } else { None };
    new_tab.provider_session_id = None;
    for key in ["resetLogId", "resetBackupId", "resetSeq", "resetTurn", "resetFilesRestored", "rewindContext", "forkedFromTitle", "forkedFromTurn", "forkedFromTabId", "forkInheritedUuids"] {
        new_tab.unknown.remove(key);
    }
    // On the agent account the source tab ran on (#980), asked for, so
    // the fork goes on as the conversation did; it has not run yet.
    let account = crate::session_ops::tab_running_account(tab).map(str::to_owned);
    crate::session_ops::set_tab_account(&mut new_tab, account.as_deref());
    new_tab.unknown.remove(crate::session_ops::TAB_LAUNCHED_ACCOUNT);
    new_tab
}

/// Write a forked tab's log: these events, re-stamped so the new tab owns them.
pub(crate) fn write_forked_log(session_id: &str, tab_id: &str, lines: impl Iterator<Item = serde_json::Value>) -> Result<(), String> {
    let mut out = String::new();
    for mut v in lines {
        v["sessionId"] = serde_json::Value::String(session_id.to_owned());
        v["tabId"] = serde_json::Value::String(tab_id.to_owned());
        out.push_str(&v.to_string());
        out.push('\n');
    }
    let path = store::log_path(session_id, tab_id).map_err(err)?;
    store::write_atomic(&path, out.as_bytes()).map_err(err)
}

/// The conversation up to `end_seq` under a new provider id (see
/// [`crate::session::fork_conversation`]), with the new tab pointed at it.
/// Read-only until [`ForkedConversation::write`].
pub(crate) struct ForkedConversation { harness: String, provider: String, native: String, events: Vec<crate::events::AgentEvent>, turn: usize }

impl ForkedConversation {
    fn prepare(src: &SessionEntry, tab: &TabEntry, new_tab: &mut TabEntry, end_seq: u64) -> Result<Self, String> {
        let provider = uuid::Uuid::new_v4().to_string();
        let (native, events) = crate::session::fork_conversation(src, tab, end_seq, &provider).map_err(err)?;
        let turn = events
            .iter()
            .filter(|event| event.subagent.is_none() && matches!(event.payload, crate::events::Payload::TurnCompleted { .. }))
            .count()
            .max(1);
        new_tab.provider_session_id = Some(provider.clone());
        new_tab.fork_from = None;
        new_tab.continuation = None;
        new_tab.context_used = None;
        new_tab.context_max = None;
        record_fork_provenance(src, tab, new_tab, Some(turn));
        Ok(Self { harness: tab.harness.clone(), provider, native, events, turn })
    }

    /// The agent's transcript where it looks from `cwd`, and the app log for the new tab.
    fn write(&self, cwd: &str, session_id: &str, tab_id: &str) -> Result<(), String> {
        crate::session::write_forked_conversation(&self.harness, cwd, &self.provider, &self.native).map_err(err)?;
        let lines = self.events.iter().map(|event| serde_json::to_value(event).map_err(err)).collect::<Result<Vec<_>, String>>()?;
        write_forked_log(session_id, tab_id, lines.into_iter())
    }
}

/// Fork a tab into a new tab in the same workspace from its latest state, even
/// mid-turn (PRO-236, Cmd+Opt+Enter). For Claude Code, the new tab launches with
/// `--resume <parent> --fork-session --session-id <new>` while the original tab
/// keeps running untouched.
pub(crate) fn fork_into_tab_latest_contents(session_id: &str, tab_id: &str) -> Result<(SessionEntry, String), String> {
    let src = index::get(session_id).map_err(err)?;
    if src.worktree_removed { return Err("This workspace was removed.".into()); }
    ensure_not_detached_head(Path::new(&src.cwd))?;
    let tab = src.tab(tab_id).cloned().ok_or("no such tab")?;
    let mut new_tab = forked_tab(&tab, &index::now());
    record_fork_provenance(&src, &tab, &mut new_tab, None);
    // For Codex, duplicate the latest rollout under a new UUID when present so the new tab resumes full context.
    let mut codex_fork_lost = false;
    if tab.harness == "codex" && tab.provider_session_id.is_some() {
        if let Some((provider, native)) = duplicate_codex_latest_rollout(&tab) {
            crate::session::write_forked_conversation("codex", &src.cwd, &provider, &native).map_err(err)?;
            new_tab.provider_session_id = Some(provider);
        } else {
            codex_fork_lost = true;
        }
    }
    let mut values: Vec<serde_json::Value> = store::log_path(&src.id, &tab.id)
        .ok()
        .and_then(|from| std::fs::read_to_string(&from).ok())
        .map(|text| text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect())
        .unwrap_or_default();
    settle_copied_turn(&mut values, session_id, &new_tab.id, &new_tab.harness);
    if codex_fork_lost {
        let next_seq = values.iter().filter_map(|v| v["seq"].as_u64()).max().unwrap_or(0) + 1;
        values.push(fork_lost_status_envelope(session_id, &new_tab.id, &new_tab.harness, next_seq));
    }
    if !values.is_empty() {
        write_forked_log(session_id, &new_tab.id, values.into_iter())?;
    }
    let session = index::update_session(session_id, |session| {
        let at = session.tabs.iter().position(|t| t.id == tab_id).map_or(session.tabs.len(), |i| i + 1);
        session.tabs.insert(at, new_tab.clone());
        session.active_tab = Some(new_tab.id.clone());
        Ok(session.clone())
    }).map_err(err)?;
    Ok((session, new_tab.id))
}

/// Fork a tab's conversation at the end of the turn `end_seq` into a new tab
/// beside it, in the same checkout (PRO-236, PRO-379). Persisted; announcing it is the
/// caller's: the desktop's window events, or a runtime's `session.sessions`.
pub(crate) fn fork_into_tab_contents(session_id: &str, tab_id: &str, end_seq: u64) -> Result<(SessionEntry, String), String> {
    let src = index::get(session_id).map_err(err)?;
    if src.worktree_removed { return Err("This workspace was removed.".into()); }
    ensure_not_detached_head(Path::new(&src.cwd))?;
    let tab = src.tab(tab_id).cloned().ok_or("no such tab")?;
    let mut new_tab = forked_tab(&tab, &index::now());
    let prepared = ForkedConversation::prepare(&src, &tab, &mut new_tab, end_seq)?;
    let _ = prepared.turn;
    prepared.write(&src.cwd, session_id, &new_tab.id)?;
    let session = index::update_session(session_id, |session| {
        let at = session.tabs.iter().position(|t| t.id == tab_id).map_or(session.tabs.len(), |i| i + 1);
        session.tabs.insert(at, new_tab.clone());
        session.active_tab = Some(new_tab.id.clone());
        Ok(session.clone())
    }).map_err(err)?;
    Ok((session, new_tab.id))
}

/// Resolve the existing prefix of a path while retaining its missing suffix.
pub(crate) fn resolve_missing_path(path: &Path) -> Result<std::path::PathBuf, String> {
    if path.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::CurDir)) {
        return Err("Cannot verify a source path containing relative components.".into());
    }
    for ancestor in path.ancestors() {
        match std::fs::symlink_metadata(ancestor) {
            Ok(_) => return Ok(crate::paths::canonicalize(ancestor).map_err(err)?.join(path.strip_prefix(ancestor).map_err(err)?)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(err(error)),
        }
    }
    Err("Missing path ancestor".into())
}

/// Allocate and restore the fork's checkout under the same rollback guard as its conversation.
pub(crate) fn fork_workspace(src: &SessionEntry, tab: &TabEntry, entry: &mut SessionEntry, at: Option<u64>, allocation: &mut crate::fork_allocation::ForkAllocation) -> Result<Option<String>, String> {
    let project_path = Path::new(&src.project_path);
    let project_repo = git::common_dir(project_path);
    let source_repo = git::common_dir(Path::new(&src.cwd));
    let main_git_turn = at.is_some() && !src.is_quick() && project_repo.is_some() && project_repo == source_repo;
    let mut relative_cwd = None;
    let mut recovered_checkout = None;
    if !src.worktree_removed && (src.worktree_name.is_some() || main_git_turn) {
        let source_cwd = Path::new(&src.cwd);
        let missing = match std::fs::symlink_metadata(source_cwd) {
            Ok(_) => false,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
            Err(error) => return Err(err(error)),
        };
        let recovery_branch = if missing {
            let unavailable = "The source working directory is unavailable and its checkout could not be verified.";
            let branch = src.branch.as_deref().filter(|branch| !branch.is_empty()).ok_or(unavailable)?;
            let common = project_repo.as_deref().ok_or(unavailable)?;
            let (root, relative) = if let Some(identity) = src.checkout_identity() {
                let root = Path::new(src.checkout_root().ok_or(unavailable)?);
                (root.to_path_buf(), identity.missing_cwd(common, root, source_cwd, branch).ok_or(unavailable)?)
            } else if src.unknown.contains_key("checkoutIdentity") {
                return Err(unavailable.into());
            } else {
                crate::checkpoints::legacy_fork_workspace(src, project_path, common, branch).ok_or(
                    "This older session has no saved evidence that verifies the missing checkout's original Git registration.",
                )?
            };
            relative_cwd = Some(relative);
            if git::run(project_path, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_err() {
                return Err("The source worktree branch is unavailable.".into());
            }
            recovered_checkout = Some(root);
            Some(branch)
        } else { None };
        if !missing {
            let source_cwd = crate::paths::canonicalize(source_cwd).map_err(err)?;
            ensure_not_detached_head(&source_cwd)?;
            if project_repo.is_none() || git::common_dir(&source_cwd) != project_repo {
                return Err("The source worktree belongs to a different repository.".into());
            }
            let source_root = git::run(&source_cwd, &["rev-parse", "--show-toplevel"]).map_err(err)?;
            let source_root = crate::paths::canonicalize(crate::git::path_line(&source_root)).map_err(err)?;
            relative_cwd = Some(source_cwd.strip_prefix(source_root).map_err(err)?.to_path_buf());
        }
        let taken = index::load().map(|s| index::claimed_worktree_names(&s)).unwrap_or_default();
        let taken = git::taken_worktree_names(project_path, &taken);
        let name = names::unclaimed(&taken);
        if let Some(source_root) = recovered_checkout.as_deref() {
            let destination = resolve_missing_path(&git::worktree_path(project_path, &name))?;
            if destination.starts_with(source_root) || source_root.starts_with(&destination) {
                return Err("The fork destination overlaps the source worktree.".into());
            }
        }
        // A main checkout may have switched branches since the session was created.
        let source_branch = if src.worktree_name.is_none() { git::current_branch(source_cwd) } else { None };
        let base = if let Some(branch) = recovery_branch {
            Some(format!("refs/heads/{branch}"))
        } else if src.worktree_name.is_none() {
            Some(match &source_branch {
                Some(branch) => branch.clone(),
                None => git::run(Path::new(&src.cwd), &["rev-parse", "HEAD"]).map_err(err)?.trim().to_owned(),
            })
        } else { src.branch.clone() };
        let outside = match crate::outside_code::from(src) {
            Some(from) => Some(from.to_owned()),
            None => base.as_deref().map(|base| crate::outside_code::of_branch(project_path, base)).transpose().map_err(err)?.flatten(),
        };
        let (mut wt, created_commit) = git::create_fork_worktree_from(project_path, &name, base.as_deref(), outside.as_deref()).map_err(err)?;
        if let Some(from) = &outside {
            crate::outside_code::mark(entry, from, true);
            // Autopilot was turned on in that session, not in this one.
            if entry.auto_pr.on == Some(true) { entry.auto_pr.on = None; }
        }
        if let Some(provenance) = &mut wt.worktree_base {
            if let Some(branch) = recovery_branch {
                provenance.from = Some(branch.into());
            } else if src.worktree_name.is_none() && source_branch.is_none() {
                provenance.from = None;
            }
        }
        entry.cwd = wt.path.clone();
        entry.bind_checkout_root(&wt.path);
        entry.worktree_name = Some(wt.name.clone());
        entry.branch = Some(wt.branch.clone());
        entry.base_ref = Some(wt.base_tree.clone());
        entry.worktree_base = wt.worktree_base.clone();
        allocation.worktree(project_path, wt, created_commit);
    }
    let mut note = if let Some(end_seq) = at {
        if entry.worktree_name.is_some() {
            let verified_checkout = recovered_checkout.as_deref().map(|root| (root, Path::new(&entry.cwd)));
            match crate::checkpoints::turn_end(&src.id, &tab.id, end_seq, verified_checkout) {
                Err(error) => Some(format!("The new worktree has the branch's latest files: {error:#}")),
                Ok((end, index)) => allocation.checkpoint(&end.tree, &index, || crate::checkpoints::check_out_turn(&entry.cwd, &end, &index))
                    .err().map(|error| format!("The turn's files could not be fully restored in the new worktree: {error:#}")),
            }
        } else {
            Some("The fork shares this checkout, so its files are as they are now.".into())
        }
    } else { None };
    if let Some(relative) = relative_cwd.filter(|path| !path.as_os_str().is_empty()) {
        let root = crate::paths::canonicalize(&entry.cwd).map_err(err)?;
        let target = root.join(&relative);
        match crate::paths::canonicalize(&target) {
            Ok(path) if path.starts_with(&root) && path.is_dir() => entry.cwd = path.to_string_lossy().into_owned(),
            _ => {
                let message = format!("The original working directory {} is unavailable in the new worktree; the fork starts at its root.", relative.display());
                note = Some(match note { Some(note) => format!("{note} {message}"), None => message });
            }
        }
    }
    Ok(note)
}

/// Create and persist a fork before announcing it to the app.
pub(crate) fn fork_session_contents(session_id: &str, tab_id: &str, at: Option<u64>) -> Result<(SessionEntry, Option<String>), String> {
    {
        let session_id = session_id.to_owned();
        let tab_id = tab_id.to_owned();
        let src = index::get(&session_id).map_err(err)?;
        let tab = src.tab(&tab_id).cloned().ok_or("no such tab")?;
        let id = uuid::Uuid::now_v7().to_string();
        let now = index::now();
        let mut new_tab = forked_tab(&tab, &now);
        // Read and checked before anything is made for the fork.
        let conversation = at.map(|end_seq| ForkedConversation::prepare(&src, &tab, &mut new_tab, end_seq)).transpose()?;
        if conversation.is_none() {
            record_fork_provenance(&src, &tab, &mut new_tab, None);
        }
        // A quick chat's fork is a quick chat with a scratch directory of its
        // own: sharing the parent's would have either one's deletion take the
        // other's files. What the parent had there is copied, since the
        // conversation refers to it.
        let mut allocation = crate::fork_allocation::ForkAllocation::default();
        let result = (|| -> Result<(SessionEntry, Option<String>), String> {
            let scratch = if src.is_quick() {
                let path = store::quick::dir(&id).map_err(err)?;
                allocation.directory(&path).map_err(err)?;
                Some(crate::paths::canonicalize(&path).map_err(err)?.to_string_lossy().into_owned())
            } else { None };
            let in_scratch = src.is_quick() && store::quick::is_scratch(&src.id, &src.cwd);
            let mut scratch_copy = None;
            if let (Some(scratch), true) = (&scratch, in_scratch) {
                scratch_copy = Some(copy_dir(Path::new(&src.cwd), Path::new(scratch)));
            }
            let mut entry = SessionEntry {
                auto_pr: crate::issue_pipeline::auto_pr::choice_of(&src),
                id: id.clone(),
                kind: src.kind,
                project_path: scratch.clone().unwrap_or_else(|| src.project_path.clone()),
                cwd: if in_scratch { scratch.clone().unwrap_or_else(|| src.cwd.clone()) } else { src.cwd.clone() },
                worktree_name: None,
                branch: src.branch.clone(),
                base_ref: None,
                worktree_base: None,
                worktree_removed: false,
                removed_workspace: None,
                issue: src.issue.clone(),
                issue_work: src.issue_work.clone(),
                automation: src.automation.clone(),
                title: fork_title(&src, &tab),
                created: now.clone(),
                modified: now,
                archived: false,
                archive: Default::default(),
                pinned: false,
                manual_status: Default::default(),
                tabs: vec![new_tab.clone()],
                active_tab: Some(new_tab.id.clone()),
                link: None,
                parent: None,
                unknown: BTreeMap::new(),
            };
            // The fork's one tab carries its name, as the list shows a one-tab session by its tab.
            entry.tabs[0].title = Some(entry.title.clone());
            // A fork of a bot's chat, or of what a bot started, still works for the bot (PRO-468).
            crate::bots::chat::keep_on_fork(&src, &mut entry);
            // One in the same folder; a worktree of its own is marked as it is made.
            if let Some(from) = crate::outside_code::from(&src) {
                crate::outside_code::mark(&mut entry, from, crate::outside_code::held(&src));
                if entry.auto_pr.on == Some(true) { entry.auto_pr.on = None; }
            }
            let mut note = fork_workspace(&src, &tab, &mut entry, at, &mut allocation)?;
            if at.is_some() && entry.worktree_name.is_none() {
                note = Some(non_worktree_fork_note(scratch_copy.as_ref()));
            }
            // When forking into a different directory (new worktree or quick-chat
            // scratch folder), copy the parent Claude transcript into the fork cwd's
            // project folder while keeping the source intact so `--resume <parent>`
            // finds it on both PTY and structured stdio launches.
            if conversation.is_none() && entry.cwd != src.cwd {
                if let (Some(parent), Some(projects)) = (
                    new_tab.fork_from.as_deref(),
                    crate::agent_data::claude_projects_root_of(&new_tab)
                        .or_else(crate::agent_data::claude_projects_root),
                ) {
                    allocation.rehome_claude(&projects, &src.cwd, &entry.cwd, parent).map_err(err)?;
                }
            }
            // For Codex latest-state workspace forks, duplicate the parent rollout
            // under a new UUID so the forked workspace resumes full context.
            let mut codex_fork_lost = false;
            if conversation.is_none() && tab.harness == "codex" && tab.provider_session_id.is_some() {
                if let Some((provider, native)) = duplicate_codex_latest_rollout(&tab) {
                    let native_dest = crate::session::fork_conversation_destination("codex", &entry.cwd, &provider).map_err(err)?;
                    allocation.write(&native_dest, native.as_bytes()).map_err(err)?;
                    entry.tabs[0].provider_session_id = Some(provider);
                } else {
                    codex_fork_lost = true;
                }
            }
            if let Some(conversation) = &conversation {
                let native = crate::session::fork_conversation_destination(&conversation.harness, &entry.cwd, &conversation.provider).map_err(err)?;
                let lines = conversation.events.iter().map(|event| serde_json::to_value(event).map_err(err)).collect::<Result<Vec<_>, String>>()?;
                let mut out = String::new();
                for mut value in lines {
                    value["sessionId"] = serde_json::Value::String(id.clone());
                    value["tabId"] = serde_json::Value::String(new_tab.id.clone());
                    out.push_str(&value.to_string());
                    out.push('\n');
                }
                let dir = store::sessions_dir().map_err(err)?.join(&id);
                allocation.conversation(&native, conversation.native.as_bytes(), &dir, &new_tab.id, out.as_bytes()).map_err(err)?;
            }
            // Copy the log, re-stamping envelopes so the new tab owns them.
            if let (None, Ok(dir)) = (&conversation, store::sessions_dir()) {
                let from = store::log_path(&src.id, &tab.id).map_err(err)?;
                let mut values: Vec<serde_json::Value> = std::fs::read_to_string(&from)
                    .ok()
                    .map(|text| text.lines().filter_map(|line| serde_json::from_str(line).ok()).collect())
                    .unwrap_or_default();
                settle_copied_turn(&mut values, &id, &new_tab.id, &new_tab.harness);
                if codex_fork_lost {
                    let next_seq = values.iter().filter_map(|v| v["seq"].as_u64()).max().unwrap_or(0) + 1;
                    values.push(fork_lost_status_envelope(&id, &new_tab.id, &new_tab.harness, next_seq));
                }
                if !values.is_empty() {
                    let to_dir = dir.join(&id);
                    allocation.directory(&to_dir).map_err(err)?;
                    let mut out = String::new();
                    for mut v in values {
                        v["sessionId"] = serde_json::Value::String(id.clone());
                        v["tabId"] = serde_json::Value::String(new_tab.id.clone());
                        out.push_str(&v.to_string());
                        out.push('\n');
                    }
                    allocation.write(&to_dir.join(format!("{}.jsonl", new_tab.id)), out.as_bytes()).map_err(err)?;
                }
            }
            if let Ok(root) = store::root() {
                let from = root.join("attachments").join(&src.id);
                if from.is_dir() {
                    let parent = root.join("attachments");
                    std::fs::create_dir_all(&parent).map_err(err)?;
                    let to = parent.join(&id);
                    allocation.directory(&to).map_err(err)?;
                    copy_dir(&from, &to).map_err(err)?;
                }
            }
            index::update(|sessions| {
                if sessions.iter().any(|session| session.id == id) { anyhow::bail!("Session id already exists"); }
                sessions.push(entry.clone());
                Ok(())
            })
            .map_err(err)?;
            Ok((entry, note))
        })();
        let (entry, note) = match result {
            Ok(result) => { allocation.commit(); result }
            Err(error) => return Err(allocation.rollback(error)),
        };
        // On another repository's code its setup waits, and has to be there for the person to start.
        if entry.worktree_name.is_some() && crate::outside_code::held(&entry) {
            if let Err(error) = crate::workspace_setup::prepare(&entry) { log::warn!("Record workspace setup for {}: {error:#}", entry.id); }
        }
        Ok((entry, note))
    }
}

/// Describe the actual non-worktree destination and its file-state limitation.
pub(crate) fn non_worktree_fork_note(scratch_copy: Option<&std::io::Result<()>>) -> String {
    match scratch_copy {
        Some(Ok(())) => "The fork has a separate scratch directory with a copy of the current files. Files were not restored to the selected turn.".into(),
        Some(Err(error)) => format!("The fork has a separate scratch directory, but copying the current files failed and may be incomplete: {error}. Files were not restored to this turn."),
        None => "The fork shares this checkout, so its files are as they are now.".into(),
    }
}

pub(crate) fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let dest = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &dest)?;
        } else {
            std::fs::copy(e.path(), dest)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod fork_notice_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn turn_forks_report_their_actual_scratch_or_shared_destination() {
        let _home = store::temp_home();
        let shared = store::root().unwrap().join("shared");
        std::fs::create_dir(&shared).unwrap();
        let scratch = store::quick::create("quick-scratch").unwrap();
        let provider = "32610000-0000-4000-8000-000000000001";
        let cases = [
            ("quick-scratch", "quick", scratch.as_str(), true),
            ("quick-shared", "quick", shared.to_str().unwrap(), false),
            ("project-shared", "project", shared.to_str().unwrap(), false),
        ];
        for (id, kind, cwd, copied) in cases {
            std::fs::write(Path::new(cwd).join("note.txt"), "current files").unwrap();
            let entry: SessionEntry = serde_json::from_value(json!({
                "id": id, "kind": kind, "projectPath": cwd, "cwd": cwd, "title": "Fork",
                "created": "now", "modified": "now",
                "tabs": [{"id":"fork-t", "harness":"claude", "providerSessionId":provider, "created":"now"}]
            })).unwrap();
            index::update(|sessions| { sessions.push(entry.clone()); Ok(()) }).unwrap();
            let native = crate::session::fork_conversation_destination("claude", cwd, provider).unwrap();
            std::fs::create_dir_all(native.parent().unwrap()).unwrap();
            std::fs::write(native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();
            let log = store::log_path(id, "fork-t").unwrap();
            for (seq, payload) in [
                (1, json!({"type":"turn_started"})),
                (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
                (3, json!({"type":"turn_completed","status":"ok"})),
            ] {
                store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":id,"tabId":"fork-t","harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
            }
            let (fork, note) = fork_session_contents(id, "fork-t", Some(3)).unwrap();
            let note = note.unwrap();
            if copied {
                assert_ne!(fork.cwd, cwd);
                assert_eq!(std::fs::read_to_string(Path::new(&fork.cwd).join("note.txt")).unwrap(), "current files");
                assert!(note.contains("separate scratch directory") && note.contains("copy of the current files"), "{note}");
                assert!(note.contains("not restored to the selected turn"), "{note}");
                std::fs::write(Path::new(&fork.cwd).join("note.txt"), "fork files").unwrap();
                assert_eq!(std::fs::read_to_string(Path::new(cwd).join("note.txt")).unwrap(), "current files");
            } else {
                assert_eq!(fork.cwd, cwd);
                assert!(note.contains("shares this checkout") && note.contains("files are as they are now"), "{note}");
            }
        }
    }

    #[test]
    fn a_session_fork_and_its_one_tab_are_named_as_a_fork_of_the_row_it_came_from() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("named");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = cwd.to_str().unwrap();
        let cases = [
            // A one-tab session shows its tab's title in the list, even one the reader chose.
            ("one-tab", "List the files", json!([{"id":"a", "harness":"claude", "title":"List the files", "created":"now"}]), "a", "List the files (fork)"),
            ("renamed-tab", "Session", json!([{"id":"a", "harness":"claude", "title":"My own name", "created":"now"}]), "a", "My own name (fork)"),
            ("untitled-tab", "Session", json!([{"id":"a", "harness":"claude", "created":"now"}]), "a", "Session (fork)"),
            // A session of several tabs shows its own title.
            ("two-tabs", "Big session", json!([{"id":"a", "harness":"claude", "title":"First", "created":"now"}, {"id":"b", "harness":"codex", "title":"Second", "created":"now"}]), "b", "Big session (fork)"),
        ];
        for (id, title, tabs, tab, expected) in cases {
            let entry: SessionEntry = serde_json::from_value(json!({
                "id": id, "kind": "project", "projectPath": cwd, "cwd": cwd, "title": title,
                "created": "now", "modified": "now", "tabs": tabs
            })).unwrap();
            index::update(|sessions| { sessions.push(entry.clone()); Ok(()) }).unwrap();
            let (fork, _) = fork_session_contents(id, tab, None).unwrap();
            assert_eq!(fork.title, expected, "{id}");
            assert_eq!(fork.tabs.len(), 1, "{id}");
            assert_eq!(fork.tabs[0].title.as_deref(), Some(expected), "{id}");
            let source = index::get(id).unwrap();
            assert_eq!(source.title, title, "{id}: the source keeps its name");
        }
    }

    #[test]
    fn failed_scratch_copy_reports_incomplete_current_files() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let failed = copy_dir(&source.path().join("missing"), destination.path());
        let note = non_worktree_fork_note(Some(&failed));
        assert!(note.contains("copying the current files failed") && note.contains("may be incomplete"));
        assert!(note.contains("not restored to this turn"));
    }

    #[test]
    fn claude_and_codex_turn_forks_truncate_and_record_provenance_while_source_keeps_running() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("checkout");
        std::fs::create_dir(&cwd).unwrap();
        let claude_provider = "32610000-0000-4000-8000-000000000001";
        let codex_provider = "01a1b5a6-efed-7c52-a67d-a4c5c6f0466d";
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "fork-pair", "kind": "project", "projectPath": cwd, "cwd": cwd, "title": "Fix duplicate permission cards",
            "created": "now", "modified": "now",
            "tabs": [
                {"id": "t-claude", "harness": "claude", "title": "Fix duplicate permission cards", "status": "in_progress", "providerSessionId": claude_provider, "created": "now"},
                {"id": "t-codex", "harness": "codex", "title": "Codex chat", "status": "in_progress", "providerSessionId": codex_provider, "created": "now"}
            ]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();

        let claude_native = crate::session::fork_conversation_destination("claude", cwd.to_str().unwrap(), claude_provider).unwrap();
        std::fs::create_dir_all(claude_native.parent().unwrap()).unwrap();
        std::fs::write(&claude_native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();

        let codex_native = crate::session::fork_conversation_destination("codex", cwd.to_str().unwrap(), codex_provider).unwrap();
        std::fs::create_dir_all(codex_native.parent().unwrap()).unwrap();
        std::fs::write(&codex_native, include_str!("harness/fixtures/codex-reset.jsonl")).unwrap();

        let claude_log = store::log_path("fork-pair", "t-claude").unwrap();
        for (seq, payload) in [
            (1, json!({"type":"turn_started"})),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
            (3, json!({"type":"turn_completed","status":"ok"})),
            (4, json!({"type":"user_message","text":"LATER_RESET_SECRET","images":[],"queued":false})),
            (5, json!({"type":"turn_completed","status":"ok"})),
        ] {
            store::append_line(&claude_log, &json!({"id":format!("c{seq}"),"sessionId":"fork-pair","tabId":"t-claude","harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let codex_log = store::log_path("fork-pair", "t-codex").unwrap();
        for (seq, payload) in [
            (1, json!({"type":"turn_started"})),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER","block":{"messageId":"msg_012842287db3b21e016aef03d890b887d28ca6c6bcf431f896","index":0}})),
            (3, json!({"type":"turn_completed","status":"ok"})),
            (4, json!({"type":"user_message","text":"LATER_RESET_SECRET","images":[],"queued":false})),
            (5, json!({"type":"turn_completed","status":"ok"})),
        ] {
            store::append_line(&codex_log, &json!({"id":format!("x{seq}"),"sessionId":"fork-pair","tabId":"t-codex","harness":"codex","seq":seq,"ts":"2026-11-07T10:56:25Z","payload":payload}).to_string()).unwrap();
        }

        // Per-turn fork for Claude keeps turn 1 only, records provenance, and leaves source running.
        let (session, claude_fork_id) = fork_into_tab_contents("fork-pair", "t-claude", 3).unwrap();
        let claude_fork = session.tab(&claude_fork_id).unwrap();
        assert_eq!(claude_fork.unknown.get("forkedFromTitle"), Some(&json!("Fix duplicate permission cards")));
        assert_eq!(claude_fork.unknown.get("forkedFromTurn"), Some(&json!(1)));
        assert_eq!(session.tab("t-claude").unwrap().status, TabStatus::InProgress);
        let fork_log = std::fs::read_to_string(store::log_path("fork-pair", &claude_fork_id).unwrap()).unwrap();
        assert!(fork_log.contains("FIRST_RESET_MARKER") && !fork_log.contains("LATER_RESET_SECRET"));

        // Per-turn fork for Codex keeps turn 1 only, records provenance, and leaves source running.
        let (session, codex_fork_id) = fork_into_tab_contents("fork-pair", "t-codex", 3).unwrap();
        let codex_fork = session.tab(&codex_fork_id).unwrap();
        assert_eq!(codex_fork.unknown.get("forkedFromTitle"), Some(&json!("Codex chat")));
        assert_eq!(codex_fork.unknown.get("forkedFromTurn"), Some(&json!(1)));
        assert_eq!(session.tab("t-codex").unwrap().status, TabStatus::InProgress);
        let codex_fork_log = std::fs::read_to_string(store::log_path("fork-pair", &codex_fork_id).unwrap()).unwrap();
        assert!(codex_fork_log.contains("FIRST_RESET_MARKER") && !codex_fork_log.contains("LATER_RESET_SECRET"));

        // Mid-turn latest fork for Claude sets fork_from to the parent provider id and keeps original running.
        let (session, latest_id) = fork_into_tab_latest_contents("fork-pair", "t-claude").unwrap();
        let latest = session.tab(&latest_id).unwrap();
        assert_eq!(latest.fork_from.as_deref(), Some(claude_provider));
        assert!(latest.provider_session_id.is_none());
        assert_eq!(latest.unknown.get("forkedFromTitle"), Some(&json!("Fix duplicate permission cards")));
        assert!(!latest.unknown.contains_key("forkedFromTurn"));
        assert_eq!(session.tab("t-claude").unwrap().status, TabStatus::InProgress);
    }

    #[test]
    fn a_copy_made_mid_turn_does_not_take_the_running_turn_with_it() {
        use crate::events::{AgentEvent, Payload, TurnStatus};
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("mid-turn");
        std::fs::create_dir(&cwd).unwrap();
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "mid", "kind": "project", "projectPath": cwd, "cwd": cwd, "title": "Mid turn", "created": "now", "modified": "now",
            "tabs": [{"id": "a", "harness": "claude", "status": "in_progress", "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let log = store::log_path("mid", "a").unwrap();
        for (seq, payload) in [
            (1, json!({"type":"user_message","text":"Look around","images":[],"queued":false})),
            (2, json!({"type":"tool_call_started","callId":"c1","name":"Bash","toolType":"shell","input":{"command":"ls"},"title":"ls"})),
            (3, json!({"type":"permission_requested","requestId":"r1","toolUseId":"c1","toolName":"Bash","input":{"command":"ls"},"options":[]})),
        ] {
            store::append_line(&log, &json!({"id":format!("m{seq}"),"sessionId":"mid","tabId":"a","harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }
        let before = std::fs::read_to_string(&log).unwrap();
        assert_eq!(store::read_lines::<AgentEvent>(&log).unwrap().len(), 3, "every line is an event the app reads");
        assert_eq!(crate::recovery::from_history(&store::read_lines::<AgentEvent>(&log).unwrap()), Some(crate::recovery::RecoveryKind::Disconnected), "the original's own turn is open");

        let (session, tab) = fork_into_tab_latest_contents("mid", "a").unwrap();
        let (other, _) = fork_session_contents("mid", "a", None).unwrap();
        for (session, tab) in [(session.id, tab), (other.id.clone(), other.tabs[0].id.clone())] {
            let events = store::read_lines::<AgentEvent>(&store::log_path(&session, &tab).unwrap()).unwrap();
            assert_eq!(crate::recovery::from_history(&events), None, "{events:?}");
            assert!(matches!(events.last().unwrap().payload, Payload::TurnCompleted { status: TurnStatus::Aborted, .. }), "{events:?}");
            assert!(events.windows(2).all(|pair| pair[0].seq < pair[1].seq), "{events:?}");
            assert!(events.iter().all(|event| event.session_id == session && event.tab_id == tab), "{events:?}");
        }
        assert_eq!(std::fs::read_to_string(&log).unwrap(), before, "the original goes on untouched");
    }

    #[test]
    fn fork_to_new_workspace_restores_turn_end_checkpoint_and_refuses_detached_head() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("repo");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = crate::paths::canonicalize(&cwd).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["config", "user.email", "test@example.com"], &["config", "user.name", "Test"]] {
            git::run(&cwd, args).unwrap();
        }
        std::fs::write(cwd.join("app.txt"), "initial\n").unwrap();
        git::run(&cwd, &["add", "."]).unwrap();
        git::run(&cwd, &["commit", "-qm", "Initial"]).unwrap();

        let provider = "32610000-0000-4000-8000-000000000001";
        let (s, t) = ("fork-wt-s", "fork-wt-t");
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": s, "kind": "project", "projectPath": cwd, "cwd": cwd, "title": "Workspace Fork",
            "created": "now", "modified": "now",
            "tabs": [{"id": t, "harness": "claude", "title": "Workspace Fork", "providerSessionId": provider, "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        let native = crate::session::fork_conversation_destination("claude", cwd.to_str().unwrap(), provider).unwrap();
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, include_str!("harness/fixtures/claude-reset.jsonl")).unwrap();

        let log = store::log_path(s, t).unwrap();
        for (seq, payload, write) in [
            (1, json!({"type":"turn_started"}), None),
            (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"}), Some("turn-1-content\n")),
            (3, json!({"type":"turn_completed","status":"ok"}), None),
            (4, json!({"type":"user_message","text":"LATER","images":[],"queued":false}), Some("turn-2-content\n")),
            (5, json!({"type":"turn_completed","status":"ok"}), None),
        ] {
            let mut event: crate::events::Payload = serde_json::from_value(payload.clone()).unwrap();
            crate::checkpoints::observe(s, t, seq, &mut event).unwrap();
            if let Some(content) = write { std::fs::write(cwd.join("app.txt"), content).unwrap(); }
            store::append_line(&log, &json!({"id":format!("e{seq}"),"sessionId":s,"tabId":t,"harness":"claude","seq":seq,"ts":"2026-11-07T10:56:21.941Z","payload":payload}).to_string()).unwrap();
        }

        // Forking turn 1 into a new workspace restores turn 1's files while keeping source at turn 2.
        let (forked, note) = fork_session_contents(s, t, Some(3)).unwrap();
        assert!(note.is_none(), "unexpected note: {note:?}");
        assert_ne!(forked.cwd, cwd.to_str().unwrap());
        assert_eq!(std::fs::read_to_string(Path::new(&forked.cwd).join("app.txt")).unwrap(), "turn-1-content\n");
        assert_eq!(std::fs::read_to_string(cwd.join("app.txt")).unwrap(), "turn-2-content\n");
        assert_eq!(forked.tabs[0].unknown.get("forkedFromTurn"), Some(&json!(1)));

        // Detaching HEAD causes fork to fail with a clear detached-HEAD error.
        let head = git::run(&cwd, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        git::run(&cwd, &["checkout", "-q", "--detach", &head]).unwrap();
        let err_latest = fork_into_tab_latest_contents(s, t).unwrap_err();
        assert!(err_latest.contains("HEAD is detached"), "{err_latest}");
        let err_turn = fork_into_tab_contents(s, t, 3).unwrap_err();
        assert!(err_turn.contains("HEAD is detached"), "{err_turn}");
        let err_ws = fork_session_contents(s, t, Some(3)).unwrap_err();
        assert!(err_ws.contains("HEAD is detached"), "{err_ws}");
    }

    #[test]
    fn a_structured_chat_forks_from_a_turn_although_its_log_has_no_transcript_times() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("structured");
        std::fs::create_dir(&cwd).unwrap();
        let cwd = cwd.to_str().unwrap();
        let claude_provider = "32610000-0000-4000-8000-000000000001";
        let codex_provider = "01a1b5a6-efed-7c52-a67d-a4c5c6f0466d";
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "structured", "kind": "project", "projectPath": cwd, "cwd": cwd, "title": "Structured",
            "created": "now", "modified": "now",
            "tabs": [
                {"id": "claude", "harness": "claude", "transport": "structuredStdio", "providerSessionId": claude_provider, "created": "now"},
                {"id": "codex", "harness": "codex", "transport": "structuredStdio", "providerSessionId": codex_provider, "created": "now"}
            ]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();
        for (tab, provider, fixture) in [
            ("claude", claude_provider, include_str!("harness/fixtures/claude-reset.jsonl")),
            ("codex", codex_provider, include_str!("harness/fixtures/codex-reset.jsonl")),
        ] {
            let native = crate::session::fork_conversation_destination(tab, cwd, provider).unwrap();
            std::fs::create_dir_all(native.parent().unwrap()).unwrap();
            std::fs::write(&native, fixture).unwrap();
            let log = store::log_path("structured", tab).unwrap();
            for (seq, payload) in [
                (1, json!({"type":"turn_started"})),
                (2, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
                (3, json!({"type":"turn_completed","status":"ok"})),
                (4, json!({"type":"user_message","text":"LATER_RESET_SECRET","images":[],"queued":false})),
                (5, json!({"type":"turn_started"})),
                // The same words as the first answer: only that no turn follows says which one is meant.
                (6, json!({"type":"assistant_text","text":"FIRST_RESET_MARKER"})),
                (7, json!({"type":"turn_completed","status":"ok"})),
            ] {
                // When the event arrived, not when the agent wrote its record.
                store::append_line(&log, &json!({"id":format!("{tab}{seq}"),"sessionId":"structured","tabId":tab,"harness":tab,"seq":seq,"ts":"2026-11-08T09:00:00Z","payload":payload}).to_string()).unwrap();
            }
            let transcript = |id: &str| if tab == "claude" {
                crate::session::fork_conversation_destination("claude", cwd, id).unwrap()
            } else {
                crate::harness::codex::home::find_rollout(&crate::harness::codex::home::managed_root().unwrap(), id).unwrap()
            };
            for (end_seq, turns) in [(3, 1), (7, 2)] {
                let (session, fork_id) = fork_into_tab_contents("structured", tab, end_seq).unwrap();
                let fork = session.tab(&fork_id).unwrap();
                assert_eq!(fork.transport, index::AgentTransport::StructuredStdio, "{tab} turn {turns}");
                assert_eq!(fork.unknown.get("forkedFromTurn"), Some(&json!(turns)), "{tab}");
                assert!(fork.fork_from.is_none(), "{tab}: it resumes its own copy");
                let copy = std::fs::read_to_string(transcript(fork.provider_session_id.as_deref().unwrap())).unwrap();
                assert!(copy.contains("FIRST_RESET_MARKER") && !copy.contains(provider), "{tab} turn {turns}");
                assert_eq!(copy.contains("LATER_RESET_SECRET"), turns == 2, "{tab} turn {turns}");
            }
        }
    }

    #[test]
    fn claude_worktree_fork_copies_parent_transcript_into_new_worktree_folder_and_keeps_source() {
        let _home = store::temp_home();
        let repo = store::root().unwrap().join("claude-wt-repo");
        std::fs::create_dir(&repo).unwrap();
        let repo = crate::paths::canonicalize(&repo).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["config", "user.email", "test@example.com"], &["config", "user.name", "Test"]] {
            git::run(&repo, args).unwrap();
        }
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        git::run(&repo, &["add", "."]).unwrap();
        git::run(&repo, &["commit", "-qm", "Initial"]).unwrap();

        let (wt, _) = git::create_fork_worktree(&repo, "source-wt", Some("main")).unwrap();
        let src_cwd = wt.path.clone();
        let provider = "32610000-0000-4000-8000-000000000011";
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "wt-claude-s", "kind": "project", "projectPath": repo, "cwd": src_cwd,
            "worktreeName": wt.name, "branch": wt.branch, "title": "WT Claude",
            "created": "now", "modified": "now",
            "tabs": [{"id": "wt-claude-t", "harness": "claude", "transport": "structuredStdio", "providerSessionId": provider, "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();

        let projects = crate::agent_data::claude_projects_root().unwrap();
        let src_transcript = crate::harness::claude::transcript::transcript_in(&projects, &src_cwd, provider);
        std::fs::create_dir_all(src_transcript.parent().unwrap()).unwrap();
        let fixture = include_str!("harness/fixtures/claude-reset.jsonl");
        std::fs::write(&src_transcript, fixture).unwrap();

        let (forked, _) = fork_session_contents("wt-claude-s", "wt-claude-t", None).unwrap();
        assert_ne!(forked.cwd, src_cwd);
        assert_eq!(forked.tabs[0].fork_from.as_deref(), Some(provider));
        assert!(forked.tabs[0].provider_session_id.is_none());

        // Issue 2: parent transcript must be copied into the new worktree's Claude folder, keeping source.
        let dst_transcript = crate::harness::claude::transcript::transcript_in(&projects, &forked.cwd, provider);
        assert!(dst_transcript.is_file(), "expected parent transcript copied to {}", dst_transcript.display());
        assert_eq!(std::fs::read_to_string(&dst_transcript).unwrap(), fixture);
        assert!(src_transcript.is_file(), "source parent transcript must be preserved");
    }

    #[test]
    fn codex_new_workspace_latest_fork_duplicates_parent_rollout_with_new_id() {
        let _home = store::temp_home();
        let repo = store::root().unwrap().join("codex-wt-repo");
        std::fs::create_dir(&repo).unwrap();
        let repo = crate::paths::canonicalize(&repo).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["config", "user.email", "test@example.com"], &["config", "user.name", "Test"]] {
            git::run(&repo, args).unwrap();
        }
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        git::run(&repo, &["add", "."]).unwrap();
        git::run(&repo, &["commit", "-qm", "Initial"]).unwrap();

        let (wt, _) = git::create_fork_worktree(&repo, "codex-src-wt", Some("main")).unwrap();
        let src_cwd = wt.path.clone();
        let codex_provider = "01a1b5a6-efed-7c52-a67d-a4c5c6f0466d";
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "wt-codex-s", "kind": "project", "projectPath": repo, "cwd": src_cwd,
            "worktreeName": wt.name, "branch": wt.branch, "title": "WT Codex",
            "created": "now", "modified": "now",
            "tabs": [{"id": "wt-codex-t", "harness": "codex", "transport": "structuredStdio", "providerSessionId": codex_provider, "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();

        let codex_native = crate::session::fork_conversation_destination("codex", &src_cwd, codex_provider).unwrap();
        std::fs::create_dir_all(codex_native.parent().unwrap()).unwrap();
        std::fs::write(&codex_native, include_str!("harness/fixtures/codex-reset.jsonl")).unwrap();

        let (forked, _) = fork_session_contents("wt-codex-s", "wt-codex-t", None).unwrap();
        assert_ne!(forked.cwd, src_cwd);
        let new_id = forked.tabs[0]
            .provider_session_id
            .as_deref()
            .expect("Codex new-workspace latest fork must duplicate rollout and set provider_session_id");
        assert_ne!(new_id, codex_provider);
        let managed = crate::harness::codex::home::managed_root().unwrap();
        let forked_rollout = crate::harness::codex::home::find_rollout(&managed, new_id)
            .expect("duplicated Codex rollout must exist on disk");
        let text = std::fs::read_to_string(&forked_rollout).unwrap();
        assert!(text.contains(new_id) && text.contains("FIRST_RESET_MARKER") && text.contains("LATER_RESET_SECRET"));
        assert!(!text.contains(codex_provider));
    }

    #[test]
    fn codex_latest_fork_with_missing_rollout_records_visible_fork_lost_notice() {
        let _home = store::temp_home();
        let cwd = store::root().unwrap().join("codex-missing");
        std::fs::create_dir(&cwd).unwrap();
        let entry: SessionEntry = serde_json::from_value(json!({
            "id": "codex-miss-s", "kind": "project", "projectPath": cwd, "cwd": cwd, "title": "Missing Rollout",
            "created": "now", "modified": "now",
            "tabs": [{"id": "codex-miss-t", "harness": "codex", "providerSessionId": "01a1b5a6-efed-7c52-a67d-a4c5c6f0466e", "created": "now"}]
        })).unwrap();
        index::save(std::slice::from_ref(&entry)).unwrap();

        let (forked, _) = fork_session_contents("codex-miss-s", "codex-miss-t", None).unwrap();
        let log = std::fs::read_to_string(store::log_path(&forked.id, &forked.tabs[0].id).unwrap()).unwrap();
        assert!(
            log.contains("This fork could not load the original conversation; the agent starts fresh."),
            "expected visible fork-lost notice in fork log, got: {log}"
        );
    }
}
