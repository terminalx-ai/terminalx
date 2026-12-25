//! The key the background runtime claims tickets with.
//!
//! Automations run in the runtime, with the window closed too, and the
//! runtime has no account session of its own on most desktops: the window
//! keeps that in the Keychain. Rather than write the account's refresh token
//! to a file for this, the window asks the service for a key that opens only
//! the ticket-claim routes, and leaves that here. A self-hosted runtime has a
//! session of its own and makes its key from it.
//!
//! The key is kept only while it is of use: someone is signed in, data
//! privacy mode is off, and an enabled automation starts work from GitHub
//! issues. It is never logged.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::Result;
use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};

use super::client::{Answer, Client};

/// A key is replaced long before the 90 days it lasts.
const REPLACE_AFTER: TimeDelta = TimeDelta::days(30);
const FIRST_WAIT: TimeDelta = TimeDelta::minutes(1);
const LONGEST_WAIT: TimeDelta = TimeDelta::hours(1);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SavedKey {
    pub key: String,
    /// Whose it is: another person signing in gets another.
    pub user_id: String,
    pub holder_id: String,
    pub made_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
}

impl SavedKey {
    fn expired(&self, now: DateTime<Utc>) -> bool {
        super::parse(self.expires_at.as_deref()).is_some_and(|at| at <= now)
    }

    fn serves(&self, user_id: &str, holder_id: &str, now: DateTime<Utc>) -> bool {
        self.user_id == user_id && self.holder_id == holder_id && !self.expired(now) && super::parse(Some(&self.made_at)).is_some_and(|at| now - at < REPLACE_AFTER)
    }
}

fn path() -> Result<PathBuf> {
    Ok(crate::store::root()?.join("account").join("ticket-key.json"))
}

pub(super) fn load() -> Option<SavedKey> {
    // One that cannot be read is no key: the next look makes another.
    crate::store::read_json(&path().ok()?).ok().flatten()
}

/// 0600 in the account's 0700 folder, replaced in one rename.
fn save(key: &SavedKey) -> Result<()> {
    let path = path()?;
    crate::machine_host::private_dir(path.parent().expect("the key is in a folder"))?;
    super::ledger::locked(|| crate::store::write_json(&path, key))
}

/// Remove the key, or only the one the service refused: the window may have
/// put a new one there since.
fn remove(only: Option<&str>) -> Result<()> {
    let path = path()?;
    super::ledger::locked(|| {
        if only.is_some_and(|refused| load().is_some_and(|saved| saved.key != refused)) {
            return Ok(());
        }
        match std::fs::remove_file(&path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        }
    })
}

/// What a request is made with.
pub(crate) trait Access {
    /// `None`: nobody is signed in here as far as this process can tell.
    fn token(&self) -> Option<String>;
    /// The service refused `token`: another to try, if there is one.
    fn refused(&self, token: &str) -> Option<String>;
}

/// The runtime's way in.
pub(super) struct KeyFile;

impl Access for KeyFile {
    fn token(&self) -> Option<String> {
        if crate::data_privacy::enabled() {
            return None;
        }
        load().filter(|saved| !saved.expired(Utc::now())).map(|saved| saved.key)
    }

    /// Dropped, unless the window has put a new one there meanwhile: that is
    /// the one to go on with. Else whoever keeps the key makes another when it
    /// next looks, and until then the runtime goes on as one that is not
    /// signed in, and says so on what it starts.
    fn refused(&self, token: &str) -> Option<String> {
        if let Err(error) = remove(Some(token)) {
            log::warn!("ticket claims: drop a key the service refused: {error:#}");
        }
        let next = self.token().filter(|next| next != token);
        if let Err(error) = super::ledger::note_key_refused(next.is_none()) {
            log::warn!("ticket claims: note that the key was refused: {error:#}");
        }
        next
    }
}

/// The window's way in, for what it does itself: the account's session.
#[cfg(feature = "desktop")]
impl Access for crate::account::AccountManager {
    fn token(&self) -> Option<String> {
        if crate::data_privacy::enabled() {
            return None;
        }
        self.context().map(|context| context.access_token)
    }

    fn refused(&self, token: &str) -> Option<String> {
        let context = self.context()?;
        if context.access_token != token {
            return Some(context.access_token);
        }
        self.refresh_rejected(&context).map(|context| context.access_token)
    }
}

/// Whether the runtime has no key to ask with because the sign-in ran out:
/// the service refused the last one, or it is past its date. Not so for
/// somebody who signed out, or who turned on data privacy mode since.
pub(super) fn ran_out(now: DateTime<Utc>) -> bool {
    !crate::data_privacy::enabled() && (super::ledger::key_refused() || load().is_some_and(|saved| saved.expired(now)))
}

/// Makes, replaces and removes the key, for whoever has the account's session.
#[derive(Default)]
pub(crate) struct Keeper {
    wait_until: Option<DateTime<Utc>>,
    failures: u32,
}

impl Keeper {
    /// One look. `user_id` is who is signed in; `session` gives their access
    /// token and is asked only when there is something to send, since asking
    /// may refresh it.
    pub(crate) fn look(&mut self, user_id: Option<&str>, session: impl FnOnce() -> Option<String>, now: DateTime<Utc>) {
        let saved = load();
        let wanted = user_id.filter(|_| !crate::data_privacy::enabled() && super::starts_from_github_issues());
        let Some(user_id) = wanted else {
            *self = Self::default();
            // No key is wanted, so none is missed, also when the file went with the refusal.
            if let Err(error) = super::ledger::note_key_refused(false) {
                log::warn!("ticket claims: forget that a key was refused: {error:#}");
            }
            if saved.is_some() {
                let session = user_id.filter(|_| !crate::data_privacy::enabled()).and_then(|_| session());
                forget(session.as_deref(), super::TIMEOUT);
            }
            return;
        };
        let Ok(holder_id) = super::ledger::holder_id() else { return };
        if saved.is_some_and(|saved| saved.serves(user_id, &holder_id, now)) || self.wait_until.is_some_and(|until| now < until) {
            return;
        }
        let (Some(session), Ok(installation)) = (session(), super::ledger::installation()) else { return };
        match super::client(super::TIMEOUT).make_key(&session, &installation) {
            Answer::Yes(made) => {
                *self = Self::default();
                let saved = SavedKey {
                    key: made.key,
                    user_id: user_id.to_owned(),
                    holder_id: installation.id,
                    made_at: super::stamp(now),
                    expires_at: made.expires_at.map(super::stamp),
                };
                if let Err(error) = save(&saved).and_then(|()| super::ledger::forget_not_connected()).and_then(|()| super::ledger::note_key_refused(false)) {
                    log::warn!("ticket claims: keep the key: {error:#}");
                }
            }
            // A server without the route, or one that failed: asked again, less often each time.
            answer => {
                let asked = if let Answer::Busy { retry_after } | Answer::Silent { retry_after } = answer { retry_after.and_then(|wait| TimeDelta::from_std(wait).ok()) } else { None };
                let wait = (FIRST_WAIT * (1 << self.failures.min(6))).min(LONGEST_WAIT).max(asked.unwrap_or_default());
                self.failures = self.failures.saturating_add(1);
                self.wait_until = Some(now + wait);
            }
        }
    }
}

/// Let go of the key: here in any case, and at the service when there is a
/// session to say so with. The service ends it with the session anyway.
pub(crate) fn forget(session: Option<&str>, timeout: Duration) {
    // Signed out by a person, or no longer of use: nothing ran out.
    if let Err(error) = super::ledger::note_key_refused(false) {
        log::warn!("ticket claims: forget that a key was refused: {error:#}");
    }
    let Some(saved) = load() else { return };
    if let Err(error) = remove(None) {
        log::warn!("ticket claims: remove the key: {error:#}");
    }
    if let Some(session) = session {
        let client: Client = super::client(timeout);
        if !matches!(client.forget_key(session, &saved.holder_id), Answer::Yes(())) {
            log::info!("ticket claims: the service was not told that the key is gone; it ends with the session");
        }
    }
}
