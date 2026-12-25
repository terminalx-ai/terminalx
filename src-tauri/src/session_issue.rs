//! The issue a session works on, as a reader sets it: from the app, or on the
//! machine the session runs on. Only the session index is written, so the
//! headless runtime has this too; telling others who works on an issue is the
//! app's (`work_claims`).

use anyhow::{anyhow, bail, Result};

use crate::store::index::{self, IssueLinkSource, IssueRef, SessionEntry};

fn valid_issue(issue: &IssueRef) -> Result<()> {
    let web = issue.url.starts_with("https://") || issue.url.starts_with("http://");
    if !matches!(issue.provider.as_str(), "github" | "linear") || issue.id.trim().is_empty() || issue.identifier.trim().is_empty() || !web {
        bail!("That is not an issue to link to.");
    }
    Ok(())
}

/// "Link to issue…": the session works on `issue` from now on.
pub fn link_issue(session_id: &str, issue: IssueRef) -> Result<SessionEntry> {
    valid_issue(&issue)?;
    index::update(|sessions| {
        let session = sessions.iter_mut().find(|session| session.id == session_id).ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if session.is_quick() {
            bail!("A quick chat has no project, so it cannot work on an issue.");
        }
        session.issue_work.unlinked.retain(|url| *url != issue.url);
        session.issue = Some(issue);
        session.issue_work.link = Some(IssueLinkSource::Manual);
        Ok(session.clone())
    })
}

/// "Unlink": the session works on no issue, and this one is never linked
/// to it again automatically. Its claim goes with the next publish.
pub fn unlink_issue(session_id: &str) -> Result<SessionEntry> {
    index::update(|sessions| {
        let session = sessions.iter_mut().find(|session| session.id == session_id).ok_or_else(|| anyhow!("session {session_id} not found"))?;
        if let Some(issue) = session.issue.take() {
            if !session.issue_work.unlinked.contains(&issue.url) {
                session.issue_work.unlinked.push(issue.url);
            }
        }
        session.issue_work.link = None;
        Ok(session.clone())
    })
}
