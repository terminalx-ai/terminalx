//! Which tabs work on a ticket an automation started here, or look for work
//! to open tickets for, in the worktree made for it: the ones whose folder
//! question is answered for them ([`crate::harness::claude::trust::ticket`]).

use anyhow::Result;
use chrono::{DateTime, Utc};

use super::{index, AutomationHost};
use crate::store::automations as automation_store;

/// Whether `tab` is the run's own, or its reviewer's or conflict resolver's,
/// and works in the worktree the run was given. Not a tab a person opened
/// beside them: whoever does sits in front of the question.
pub(crate) fn is_of_a_ticket_run(entry: &index::SessionEntry, tab: &index::TabEntry) -> bool {
    let Some(automation) = &entry.automation else { return false };
    // Started from the issue, not linked to one later.
    if (entry.issue.is_some() && entry.issue_work.link.is_some()) || !in_a_worktree(entry, tab) {
        return false;
    }
    let Some(run) = automation_store::list_runs(&automation.id).ok().and_then(|runs| runs.into_iter().find(|run| run.run_id == automation.run_id)) else { return false };
    // A session can be moved to another worktree, which may be a person's.
    // Or started by the clock to look for upkeep ([`super::upkeep`]). Any other
    // scheduled run asks as before, whatever its automation became since.
    (entry.issue.is_some() || run.for_upkeep)
        && run.worktree_name.is_some() && run.worktree_name == entry.worktree_name
        && (run.tab_id.as_deref() == Some(tab.id.as_str()) || crate::issue_pipeline::store::takes_part(&entry.id, &tab.id))
}

/// Never the project's own folder: the CLI takes an answer there for all its
/// worktrees too, and a person works there. A session whose worktree was
/// deleted goes on in that folder, and is still its automation's.
fn in_a_worktree(entry: &index::SessionEntry, tab: &index::TabEntry) -> bool {
    let cwd = tab.effective_cwd(&entry.cwd);
    if entry.worktree_removed || cwd != entry.cwd {
        return false;
    }
    match (crate::paths::canonicalize(cwd), crate::paths::canonicalize(&entry.project_path)) {
        (Ok(folder), Ok(project)) => !project.starts_with(&folder),
        _ => false,
    }
}

/// Take back what was answered for turns that are over, however they ended.
pub(super) fn settle(app: &impl AutomationHost, now: DateTime<Utc>) -> Result<()> {
    let sessions = app.sessions()?;
    crate::harness::claude::trust::ticket::take_back(now, |session, tab| sessions.turn_reads_folder_trust(session, tab, std::time::Instant::now()))
}

#[cfg(test)]
mod tests;
