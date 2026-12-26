//! One ticket, one worker, across computers and cloud machines.
//!
//! Inside this app a ticket is already taken once (`Claim`, `busy_issues`).
//! Before work on a GitHub issue starts, this asks the account service for the
//! ticket too, so that a cloud machine or another computer that watches the
//! same repository does not start it a second time. The claim is renewed
//! while the work is open and given back when it is over.
//!
//! It never makes an automation depend on the service for good:
//! - signed out, a repository nobody connected, a server without this: the
//!   ticket starts as it always did, and usually nothing is even asked;
//! - somebody else has it: it stays unseen and is asked about again later;
//! - somebody else was done with it after its last change: it counts as seen,
//!   and a later change may start it, as after a run of this computer's own;
//! - the service was asked too often: it waits, however long that lasts, since
//!   the service is there and somebody else may have the ticket;
//! - no answer: it waits for the next poll, and after [`PATIENCE`] of silence
//!   it starts anyway, with a note on the run.
//!
//! Linear and Jira tickets are not claimed: the service knows a ticket by its
//! GitHub repository, and they keep the rules they have. Neither is what wakes
//! a bot's duty (it answers a ticket, it does not take it up), nor a deleted
//! issue, on which there is no work to do twice.

mod client;
mod key;
mod ledger;

/// Whether this version can read `bytes` as `ticket-claims.json`.
pub(crate) fn readable(bytes: &[u8]) -> bool {
    ledger::readable(bytes)
}
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::sync::{mpsc, Mutex};
use std::time::Duration;

use chrono::{DateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use url::Url;

pub use client::Holder;
use client::{Answer, Client, Granted};
pub(crate) use client::Outcome;
#[cfg(feature = "desktop")]
pub(crate) use key::forget as forget_key;
pub(crate) use key::{Access, Keeper};
use ledger::{Entry, RunRef, Standing, View};

use super::{sources, Automation, AutomationHost, AutomationRun};
use crate::store::{automations as automation_store, index};

/// How long a ticket waits for a service that does not answer.
const PATIENCE: TimeDelta = TimeDelta::minutes(30);
/// How long the service keeps a claim nobody renews.
const LEASE: TimeDelta = TimeDelta::hours(48);
const RENEW_EVERY: TimeDelta = TimeDelta::hours(1);
/// A ticket somebody else has is asked about again after this, so many times,
/// and from then on after the longer one. Whoever had it may have given it back
/// a moment after we asked, and until we ask again we say that it is worked on.
const ASK_AGAIN: TimeDelta = TimeDelta::minutes(5);
const ASK_OFTEN: u32 = 12;
const ASK_AGAIN_LATER: TimeDelta = TimeDelta::minutes(15);
const FIRST_RETRY: TimeDelta = TimeDelta::minutes(1);
const LONGEST_RETRY: TimeDelta = TimeDelta::hours(1);
/// The schedule waits for this answer, so it is short.
const TIMEOUT: Duration = Duration::from_secs(10);
/// A person waits for this one.
#[cfg(feature = "desktop")]
const TIMEOUT_BY_HAND: Duration = Duration::from_secs(5);
/// A key is made within seconds of the first automation that needs one; a search waits this long for it at most.
const KEY_COMES_WITHIN: TimeDelta = TimeDelta::minutes(1);
/// How often what is held is looked at.
const LOOK_EVERY: Duration = Duration::from_secs(30);
/// The most taken tickets a notice names.
const NAMED: usize = 3;

const TAKEN: &str = "Another computer or cloud machine is working on this";
/// A trigger's status says this long that somebody else was done with a ticket.
const TELL_FINISHED_FOR: TimeDelta = TimeDelta::days(1);
const UNANSWERED: &str = "TerminalX could not ask whether another computer or cloud machine has this ticket, so it started without knowing.";
const SIGN_IN_RAN_OUT: &str = "The sign-in on this computer has run out, so this started without asking whether another computer or cloud machine has the ticket. Open TerminalX and sign in again.";

/// A ticket as the service knows one.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Ticket {
    /// `owner/name`, as GitHub spells it.
    pub repository: String,
    pub issue: u64,
}

impl Ticket {
    /// The GitHub issue a reference names. Read from its address, which says
    /// where it is: an issue of a GitHub Enterprise server, Linear or Jira is
    /// none the service could know, and is never asked about.
    pub(crate) fn of(issue: &index::IssueRef) -> Option<Self> {
        if issue.provider != "github" {
            return None;
        }
        let url = Url::parse(issue.url.trim()).ok()?;
        if url.scheme() != "https" || url.host_str() != Some("github.com") {
            return None;
        }
        let parts: Vec<&str> = url.path_segments()?.collect();
        let [owner, name, "issues", number] = parts[..] else { return None };
        let repository = format!("{owner}/{name}");
        let issue = number.parse().ok().filter(|number| *number > 0)?;
        crate::issues::is_github_repo(&repository).then_some(Self { repository, issue })
    }
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn parse(value: Option<&str>) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value?).ok().map(|at| at.with_timezone(&Utc))
}

#[cfg(test)]
thread_local! {
    /// The service the tests of this thread ask, and how long they wait for it.
    static SERVICE: std::cell::RefCell<Option<(String, Duration)>> = const { std::cell::RefCell::new(None) };
}

/// Have this thread's questions go to a test's own service.
#[cfg(test)]
pub(crate) fn asked_of(base: &str, timeout: Duration) {
    SERVICE.with(|used| *used.borrow_mut() = Some((base.into(), timeout)));
}

fn client(timeout: Duration) -> Client {
    // No test reaches the real service, whatever it left in its home.
    #[cfg(test)]
    let (base, timeout) = SERVICE.with(|service| service.borrow().clone()).unwrap_or_else(|| ("http://127.0.0.1:9".into(), timeout));
    #[cfg(not(test))]
    let base = crate::machine_account::api_base_url();
    Client::new(Url::parse(&base).expect("valid account service URL"), timeout)
}

/// Ask with what `access` has, once more when it finds another token.
fn ask<T>(access: &dyn Access, timeout: Duration, request: impl Fn(&Client, &str) -> Answer<T>) -> Answer<T> {
    let Some(token) = access.token() else { return Answer::SignedOut };
    let client = client(timeout);
    match request(&client, &token) {
        Answer::SignedOut => access.refused(&token).map_or(Answer::SignedOut, |next| request(&client, &next)),
        answer => answer,
    }
}

fn claim(access: &dyn Access, timeout: Duration, ticket: &Ticket, changed_at: Option<&str>, now: DateTime<Utc>) -> Answer<Granted> {
    // Without an id of its own this installation cannot hold anything.
    let Ok(installation) = ledger::installation() else { return Answer::NotShared { not_connected: false } };
    let answer = ask(access, timeout, |client, token| client.claim(token, &installation, ticket, changed_at));
    let connected = match answer {
        Answer::Yes(_) | Answer::Taken(_) | Answer::Finished { .. } => Some(true),
        Answer::NotShared { not_connected: true } => Some(false),
        // Nothing was said of the repository.
        Answer::NotShared { .. } | Answer::SignedOut | Answer::Busy { .. } | Answer::Silent { .. } => None,
    };
    if let Err(error) = connected.map_or(Ok(()), |connected| ledger::note_connected(&ticket.repository, connected, now)) {
        log::warn!("ticket claims: note whether a repository is connected: {error:#}");
    }
    answer
}

/// [`claim`] for an automation, which does not name a repository to the
/// service again and again that nobody connected. A person's start always asks.
fn claim_unattended(ticket: &Ticket, access: &dyn Access, changed_at: Option<&str>, now: DateTime<Utc>) -> Answer<Granted> {
    if ledger::not_connected(&ticket.repository, now) {
        return Answer::NotShared { not_connected: true };
    }
    claim(access, TIMEOUT, ticket, changed_at, now)
}

/// Whether an automation starts work on GitHub issues, and so has tickets to claim.
fn starts_from_github_issues() -> bool {
    automation_store::list().unwrap_or_default().iter().any(|automation| automation.enabled && claims_for(automation))
}

fn claims_for(automation: &Automation) -> bool {
    let event = automation.event_trigger.as_ref().is_some_and(|trigger| matches!(trigger.source, sources::AutomationEventSource::GithubIssue(_)));
    (automation.issue_trigger.is_some() || event) && !crate::bots::duties::is_duty(automation)
}

/// Whether an issue search that was just saved or switched on should let the
/// key come first. The key is there only while an automation needs it, so
/// right after the first one is switched on there is none yet, and a search
/// that starts what it finds at once would start all of it unclaimed. The next
/// tick looks again. Where nobody ever signed in no key comes, and nothing
/// waits; where somebody signed out since, it is the one minute at most.
/// An event trigger needs none of this: its first read starts nothing.
pub(super) fn key_is_coming(automation: &Automation, now: DateTime<Utc>) -> bool {
    let just_saved = parse(Some(&automation.modified)).is_some_and(|at| (now - at).abs() < KEY_COMES_WITHIN);
    just_saved && claims_for(automation) && !crate::data_privacy::enabled() && key::KeyFile.token().is_none() && somebody_signed_in()
}

/// Whether an account was ever signed in here: the window keeps who it was
/// beside its pairings, a self-hosted runtime has the session itself.
pub(super) fn somebody_signed_in() -> bool {
    let window = crate::phone::registry::load_account_mirror().ok().flatten().is_some_and(|mirror| !mirror.user_id.is_empty());
    window || crate::store::root().and_then(|root| crate::machine_account::load(&root)).is_ok_and(|session| session.is_some())
}

// ------------------------------------------------------------------ waiting

/// The tickets a trigger found and may not start yet, kept with what it has seen.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Waits {
    /// By the key the trigger knows the ticket by.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    taken: BTreeMap<String, Taken>,
    /// Those somebody else was done with. They wait for nothing: they are kept to say why they did not start.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    finished: BTreeMap<String, Finished>,
    /// The silence the service is in, as far as this trigger asked.
    #[serde(skip_serializing_if = "Option::is_none")]
    silence: Option<Silence>,
    /// Asked too often: nothing is asked before this.
    #[serde(skip_serializing_if = "Option::is_none")]
    busy_until: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Taken {
    /// `#12`
    identifier: String,
    holder: Holder,
    /// When the service last said so.
    told_at: String,
    ask_after: String,
    #[serde(default)]
    asked: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Finished {
    identifier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    released_at: Option<String>,
    told_at: String,
    /// Whether a later change of the ticket starts it here.
    on_change: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Silence {
    since: String,
    last: String,
}

impl Waits {
    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// The tickets that start nothing now, and are not asked about yet.
    pub(super) fn held(&self, now: DateTime<Utc>) -> impl Iterator<Item = &String> {
        self.taken.iter().filter(move |(_, taken)| parse(Some(&taken.ask_after)).is_some_and(|at| now < at)).map(|(key, _)| key)
    }

    /// Whether somebody else had this ticket when last asked. Such a one goes
    /// behind the others, so that asking again never takes their place.
    pub(super) fn was_taken(&self, key: &str) -> bool {
        self.taken.contains_key(key)
    }

    /// Forget the tickets the trigger no longer finds: closed, or changed so that they do not match.
    pub(super) fn keep(&mut self, found: impl Fn(&str) -> bool) {
        self.taken.retain(|key, _| found(key));
    }

    /// What the trigger's status says of them.
    pub(super) fn notice(&self, now: DateTime<Utc>) -> Option<String> {
        let mut lines: Vec<String> = self.taken.values().take(NAMED).map(|taken| format!("{}: {}", taken.identifier, taken.holder.words())).collect();
        if self.taken.len() > NAMED {
            lines.push(format!("{} more are being worked on elsewhere.", self.taken.len() - NAMED));
        }
        let finished: Vec<_> = self.finished.values().filter(|finished| parse(Some(&finished.told_at)).is_some_and(|at| now - at < TELL_FINISHED_FOR)).collect();
        lines.extend(finished.iter().take(NAMED).map(|finished| finished.words()));
        if finished.len() > NAMED {
            lines.push(format!("{} more were worked on elsewhere.", finished.len() - NAMED));
        }
        if let Some(until) = self.busy(now) {
            lines.push(format!("TerminalX asked about too many tickets at once. It asks about the rest at {}, and they wait until then.", sources::when(&stamp(until))));
        }
        // Past that time nothing waits for an answer any more.
        if let Some(starts) = self.silence.as_ref().and_then(|silence| parse(Some(&silence.since))).map(|since| since + PATIENCE).filter(|starts| now < *starts) {
            lines.push(format!(
                "TerminalX cannot ask whether another computer or cloud machine has the tickets it found. They start at {} if there is still no answer.",
                sources::when(&stamp(starts))
            ));
        }
        (!lines.is_empty()).then(|| lines.join(" "))
    }

    fn answered(&mut self, key: &str) {
        self.taken.remove(key);
        self.finished.remove(key);
        self.silence = None;
        self.busy_until = None;
    }

    /// Until when the service is not to be asked, if that is still to come.
    fn busy(&self, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        parse(self.busy_until.as_deref()).filter(|until| now < *until)
    }

    /// The service is there and asks for patience. That ends a silence, and is
    /// none itself: no ticket starts because of it.
    fn told_to_wait(&mut self, retry_after: Option<Duration>, now: DateTime<Utc>) {
        self.silence = None;
        self.busy_until = Some(stamp(now + retry_after.and_then(|wait| TimeDelta::from_std(wait).ok()).unwrap_or(ASK_AGAIN)));
    }

    fn told_finished(&mut self, key: &str, found: &Found, released_at: Option<String>, now: DateTime<Utc>) {
        self.answered(key);
        self.finished.retain(|_, finished| parse(Some(&finished.told_at)).is_some_and(|at| now - at < TELL_FINISHED_FOR));
        self.finished.insert(key.to_owned(), Finished { identifier: found.issue.identifier.clone(), released_at, told_at: stamp(now), on_change: found.on_change });
    }

    fn told_taken(&mut self, key: &str, identifier: &str, holder: Holder, now: DateTime<Utc>) {
        self.silence = None;
        self.busy_until = None;
        self.finished.remove(key);
        let asked = self.taken.get(key).map_or(0, |taken| taken.asked);
        self.taken.insert(
            key.to_owned(),
            Taken { identifier: identifier.to_owned(), holder, told_at: stamp(now), ask_after: stamp(now + again_after(asked)), asked: asked.saturating_add(1) },
        );
    }

    /// Note that nobody answered, and say whether `key` has waited long enough.
    /// A ticket last known to be somebody else's waits as long as a claim
    /// lasts without being renewed, since the silence says nothing new of it.
    fn unanswered(&mut self, key: &str, poll: &Asking, now: DateTime<Utc>) -> bool {
        let since = match &self.silence {
            // Only one silence while each poll met it: after a gap in the asking, it is a new one.
            Some(silence) if parse(Some(&silence.last)).is_some_and(|last| now - last <= PATIENCE + poll.interval) => parse(Some(&silence.since)).unwrap_or(now),
            _ => now,
        };
        self.silence = Some(Silence { since: stamp(since), last: stamp(now) });
        if let Some(taken) = self.taken.get_mut(key) {
            taken.ask_after = stamp(now + again_after(taken.asked));
            return parse(Some(&taken.told_at)).is_none_or(|told| now - told >= LEASE);
        }
        now - since >= PATIENCE
    }
}

fn again_after(asked: u32) -> TimeDelta {
    if asked < ASK_OFTEN { ASK_AGAIN } else { ASK_AGAIN_LATER }
}

impl Holder {
    /// What a person is told of a ticket somebody else has.
    pub(crate) fn words(&self) -> String {
        let who = self.label.as_ref().map(|label| format!(" ({label})")).unwrap_or_default();
        match &self.since {
            Some(since) => format!("{TAKEN}{who} since {}.", sources::when(since)),
            None => format!("{TAKEN}{who}."),
        }
    }
}

impl Finished {
    fn words(&self) -> String {
        let when = self.released_at.as_deref().map(|at| format!(" at {}", sources::when(at))).unwrap_or_default();
        let next = if self.on_change { "It starts here once the ticket changes, or when you start a session on it by hand." } else { "To have it worked on here, start a session on it by hand." };
        format!("{}: Another computer or cloud machine finished its work on this{when}. {next}", self.identifier)
    }
}

// ------------------------------------------------------------------ taking

/// A ticket a trigger found, and what it knows of it.
pub(super) struct Found<'a> {
    pub issue: &'a index::IssueRef,
    /// When it last changed, as GitHub wrote it.
    pub changed_at: &'a str,
    /// Whether the trigger starts it on a later change.
    pub on_change: bool,
}

/// What becomes of a ticket that was asked for.
#[derive(Debug)]
#[must_use]
pub(super) enum Taking {
    Start(Leave),
    /// Not now: it stays unseen. The [`Waits`] say why.
    Later,
    /// As it stands somebody else was done with it: it counts as seen.
    Finished,
}

/// One poll's asking. Once the service was silent, or asked for patience, it is
/// not asked again in the same poll: the next question would fare no better,
/// and could take as long as the first.
pub(super) struct Asking {
    stopped: Option<Stopped>,
    interval: TimeDelta,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stopped {
    Silent,
    Busy,
}

impl Asking {
    pub(super) fn begin(waits: &mut Waits, poll_interval_minutes: u32) -> Self {
        // Signed out since: what somebody else was said to have holds nothing up.
        if !waits.is_empty() && key::KeyFile.token().is_none() {
            *waits = Waits::default();
        }
        Self { stopped: None, interval: TimeDelta::minutes(i64::from(poll_interval_minutes)) }
    }
}

/// Leave to start a ticket's work, to be tied to the run that does it.
#[derive(Debug, Default)]
#[must_use]
pub(super) struct Leave {
    entry: Option<String>,
    note: Option<&'static str>,
}

impl Leave {
    /// Tie the claim to its run, as soon as the run's row exists.
    pub(super) fn tie(self, automation_id: &str, run: AutomationRun) -> AutomationRun {
        if let Some(entry) = &self.entry {
            let its = RunRef { automation_id: automation_id.to_owned(), run_id: run.run_id.clone() };
            if let Err(error) = ledger::edit(entry, |entry| entry.run = Some(its)) {
                log::warn!("ticket claims: tie a claim to its run: {error:#}");
            }
        }
        let Some(note) = self.note else { return run };
        automation_store::replace_run(automation_id, &run.run_id, |value| {
            value.ticket_note = Some(note.into());
            Ok(())
        })
        .unwrap_or(run)
    }
}

/// Ask for `issue`'s ticket just before its work starts, after every rule of
/// this computer's own has passed.
pub(super) fn take(waits: &mut Waits, asking: &mut Asking, key: &str, found: &Found, now: DateTime<Utc>) -> Taking {
    let Some(ticket) = Ticket::of(found.issue) else { return Taking::Start(Leave::default()) };
    // Only a time says when it changed; anything else is not sent.
    let changed_at = Some(found.changed_at).filter(|at| parse(Some(at)).is_some());
    if asking.stopped.is_none() && waits.busy(now).is_some() {
        asking.stopped = Some(Stopped::Busy);
    }
    let answer = match asking.stopped {
        Some(Stopped::Busy) => return Taking::Later,
        Some(Stopped::Silent) => Answer::Silent { retry_after: None },
        None => claim_unattended(&ticket, &key::KeyFile, changed_at, now),
    };
    let (claim_id, note) = match answer {
        Answer::Yes(granted) => {
            waits.answered(key);
            (Some(granted.id), None)
        }
        Answer::Taken(holder) => {
            waits.told_taken(key, &found.issue.identifier, holder, now);
            return Taking::Later;
        }
        Answer::Finished { released_at } => {
            waits.told_finished(key, found, released_at, now);
            return Taking::Finished;
        }
        Answer::NotShared { .. } => {
            waits.answered(key);
            return Taking::Start(Leave::default());
        }
        Answer::SignedOut => {
            waits.answered(key);
            // Somebody who signed out knows it. One whose sign-in ran out, with
            // the window closed perhaps, learns it from the run.
            return Taking::Start(Leave { entry: None, note: key::ran_out(now).then_some(SIGN_IN_RAN_OUT) });
        }
        Answer::Busy { retry_after } => {
            asking.stopped = Some(Stopped::Busy);
            waits.told_to_wait(retry_after, now);
            return Taking::Later;
        }
        Answer::Silent { .. } => {
            asking.stopped = Some(Stopped::Silent);
            if !waits.unanswered(key, asking, now) {
                return Taking::Later;
            }
            waits.taken.remove(key);
            // Kept without a claim, so that it is asked for once the service answers again.
            (None, Some(UNANSWERED))
        }
    };
    let entry = ledger::add(&ticket, claim_id, false, now).inspect_err(|error| log::warn!("ticket claims: keep a claim: {error:#}")).ok();
    Taking::Start(Leave { entry, note })
}

/// Take a ticket a person is about to start on from the issue list. Who has
/// it, if somebody else does: the person decides then, and nothing else ever
/// holds them up.
#[cfg(feature = "desktop")]
pub(crate) fn take_by_hand(access: &dyn Access, issue: &index::IssueRef, now: DateTime<Utc>) -> Option<Holder> {
    let ticket = Ticket::of(issue)?;
    match claim(access, TIMEOUT_BY_HAND, &ticket, None, now) {
        Answer::Yes(granted) => {
            if let Err(error) = ledger::add(&ticket, Some(granted.id), true, now) {
                log::warn!("ticket claims: keep a claim: {error:#}");
            }
            None
        }
        Answer::Taken(holder) => Some(holder),
        Answer::Finished { .. } | Answer::NotShared { .. } | Answer::SignedOut | Answer::Busy { .. } | Answer::Silent { .. } => None,
    }
}

// ------------------------------------------------------------------ holding

/// Note how a run's work came out, where its ticket is let go of here. The
/// service is told on the next look, and again until it answers.
pub(super) fn over(automation_id: &str, run_id: &str, outcome: Outcome) {
    if let Err(error) = ledger::over(automation_id, run_id, outcome) {
        log::warn!("ticket claims: note how a run ended: {error:#}");
    }
}

/// Whose work a look sees to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Whose {
    /// The runtime's: everything held.
    All,
    /// The window's: only what a person took, which the runtime may have no key for.
    #[cfg(feature = "desktop")]
    ByHand,
}

/// Renew what is still worked on, and give back what is over.
pub(crate) fn look_after(access: &dyn Access, whose: Whose, now: DateTime<Utc>, noted: &dyn Fn(&AutomationRun)) {
    let entries = ledger::entries();
    if entries.is_empty() {
        return;
    }
    // Signed out, only what needs no telling is settled: a claim that lapsed meanwhile.
    let signed_in = access.token().is_some();
    let mut view = View::default();
    let held: Vec<(Entry, Standing)> = entries.into_iter().map(|entry| (entry.clone(), view.standing(&entry, now))).collect();
    for (entry, standing) in &held {
        let theirs = match whose {
            Whose::All => true,
            #[cfg(feature = "desktop")]
            Whose::ByHand => entry.by_hand,
        };
        if !theirs {
            continue;
        }
        // Seen while it is there, also while the service is not to be asked.
        if !entry.begun && view.has_begun(entry, now) {
            if let Err(error) = ledger::edit(&entry.id, |entry| entry.begun = true) {
                log::warn!("ticket claims: note that work began: {error:#}");
            }
        }
        if parse(entry.retry_at.as_deref()).is_some_and(|at| now < at) {
            continue;
        }
        // The service gives one installation one claim on a ticket, whatever
        // it is for here: it goes back with the last work that needs it.
        let shared = held.iter().any(|(other, stands)| other.id != entry.id && other.claim_id.is_some() && other.claim_id == entry.claim_id && *stands == Standing::Open);
        let step = match standing {
            Standing::Open => keep(access, entry, now, noted),
            Standing::LetGo(_) if entry.claim_id.is_none() => continue,
            Standing::LetGo(outcome) => give_back(access, entry, *outcome, shared, now).map(|_| ledger::edit(&entry.id, |entry| {
                entry.claim_id = None;
                entry.failures = 0;
                entry.retry_at = None;
            })),
            Standing::Over(outcome) => give_back(access, entry, *outcome, shared, now).map(|_| ledger::remove(&entry.id)),
        };
        match step {
            Ok(saved) => {
                if let Err(error) = saved {
                    log::warn!("ticket claims: note what was done: {error:#}");
                }
            }
            Err(_) if !signed_in => {}
            Err(Later { after, silent }) => {
                let wait = (FIRST_RETRY * (1 << entry.failures.min(6))).min(LONGEST_RETRY).max(after);
                let _ = ledger::edit(&entry.id, |entry| {
                    entry.failures = entry.failures.saturating_add(1);
                    entry.retry_at = Some(stamp(now + wait));
                });
                if silent {
                    // The others would wait as long for the same silence.
                    return;
                }
            }
        }
    }
}

/// Not now: asked again after a while.
struct Later {
    after: TimeDelta,
    silent: bool,
}

impl Later {
    fn of<T>(answer: &Answer<T>) -> Self {
        match answer {
            Answer::Busy { retry_after } | Answer::Silent { retry_after } => Self { after: retry_after.and_then(|wait| TimeDelta::from_std(wait).ok()).unwrap_or_default(), silent: true },
            _ => Self { after: TimeDelta::zero(), silent: false },
        }
    }
}

/// Hold on to a ticket whose work is open: renew its claim, or ask for one
/// again where it has none (it lapsed, the service was silent at the start,
/// or work that was let go of was taken up again).
fn keep(access: &dyn Access, entry: &Entry, now: DateTime<Utc>, noted: &dyn Fn(&AutomationRun)) -> Result<anyhow::Result<()>, Later> {
    if let Some(claim_id) = &entry.claim_id {
        if parse(entry.renewed_at.as_deref()).is_some_and(|at| now - at < RENEW_EVERY) {
            return Ok(Ok(()));
        }
        match ask(access, TIMEOUT, |client, token| client.renew(token, claim_id)) {
            Answer::Yes(()) => return Ok(renewed(entry, claim_id.clone(), now)),
            // Gone there: asked for again below.
            Answer::NotShared { .. } | Answer::Taken(_) | Answer::Finished { .. } => {}
            answer @ (Answer::SignedOut | Answer::Busy { .. } | Answer::Silent { .. }) => return Err(Later::of(&answer)),
        }
    } else if entry.refused {
        return Ok(Ok(()));
    }
    let refused = |entry: &mut Entry| {
        entry.claim_id = None;
        entry.refused = true;
        entry.failures = 0;
        entry.retry_at = None;
    };
    match claim_unattended(&entry.ticket, access, None, now) {
        Answer::Yes(granted) => Ok(renewed(entry, granted.id, now)),
        // Two are at it. Neither is stopped from here: the run says so, and the person decides.
        Answer::Taken(holder) => {
            if let Some(run) = &entry.run {
                let note = automation_store::replace_run(&run.automation_id, &run.run_id, |run| {
                    run.ticket_note = Some(holder.words());
                    Ok(())
                });
                if let Ok(run) = note {
                    noted(&run);
                }
            }
            Ok(ledger::edit(&entry.id, refused))
        }
        Answer::NotShared { .. } | Answer::Finished { .. } => Ok(ledger::edit(&entry.id, refused)),
        answer @ (Answer::SignedOut | Answer::Busy { .. } | Answer::Silent { .. }) => Err(Later::of(&answer)),
    }
}

fn renewed(entry: &Entry, claim_id: String, now: DateTime<Utc>) -> anyhow::Result<()> {
    ledger::edit(&entry.id, |entry| {
        entry.claim_id = Some(claim_id);
        entry.renewed_at = Some(stamp(now));
        entry.failures = 0;
        entry.retry_at = None;
    })
}

/// Tell the service that the work ended. A claim it no longer knows is as
/// good as given back, and so is one whose lease has run out meanwhile.
fn give_back(access: &dyn Access, entry: &Entry, outcome: Outcome, shared: bool, now: DateTime<Utc>) -> Result<(), Later> {
    let Some(claim_id) = entry.claim_id.as_ref().filter(|_| !shared) else { return Ok(()) };
    if entry.lapses_at().is_none_or(|at| at <= now) {
        return Ok(());
    }
    match ask(access, TIMEOUT, |client, token| client.release(token, claim_id, outcome)) {
        Answer::Yes(()) | Answer::NotShared { .. } | Answer::Taken(_) | Answer::Finished { .. } => Ok(()),
        answer @ (Answer::SignedOut | Answer::Busy { .. } | Answer::Silent { .. }) => Err(Later::of(&answer)),
    }
}

/// Whether work that a restart cut off may go on.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub(super) enum Ours {
    Yes,
    /// Nobody can say yet, and somebody else may have the ticket by now.
    Later,
    /// Somebody else has it, in the words for a person.
    Lost(String),
}

/// Ask, before a run's agent goes on after a restart or a sleep, whether its
/// ticket is still this installation's. A claim that has not lapsed cannot be anybody
/// else's, so silence holds nothing up then. One that has lapsed waits for an
/// answer as a ticket does that is about to start: [`PATIENCE`] after
/// `asked_since`, and then it goes on with a note.
pub(super) fn still_ours(access: &dyn Access, automation_id: &str, run_id: &str, asked_since: DateTime<Utc>, now: DateTime<Utc>) -> Ours {
    let its = |entry: &Entry| entry.run.as_ref().is_some_and(|run| run.automation_id == automation_id && run.run_id == run_id);
    // Never claimed: signed out, not on GitHub, or nobody connected its repository.
    let Some(entry) = ledger::entries().into_iter().find(its) else { return Ours::Yes };
    let kept = |claim_id: String| {
        let saved = ledger::edit(&entry.id, |entry| entry.refused = false).and_then(|()| renewed(&entry, claim_id, now));
        if let Err(error) = saved {
            log::warn!("ticket claims: note a renewed claim: {error:#}");
        }
        Ours::Yes
    };
    let unknown = |silent: bool| {
        if entry.claim_id.is_some() && entry.lapses_at().is_some_and(|at| now < at) {
            return Ours::Yes;
        }
        if !silent || now - asked_since < PATIENCE {
            return Ours::Later;
        }
        let noted = automation_store::replace_run(automation_id, run_id, |run| {
            run.ticket_note = Some(UNANSWERED.into());
            Ok(())
        });
        if let Err(error) = noted {
            log::warn!("ticket claims: note that nobody answered: {error:#}");
        }
        Ours::Yes
    };
    // Who is not signed in claims nothing, as at a start. But the key may only
    // have run out while the computer was away, and then nobody was asked
    // whether somebody else took what was claimed.
    let signed_out = || if entry.claim_id.is_some() || entry.refused { unknown(true) } else { Ours::Yes };
    if let Some(claim_id) = &entry.claim_id {
        match ask(access, TIMEOUT, |client, token| client.renew(token, claim_id)) {
            Answer::Yes(()) => return kept(claim_id.clone()),
            // Gone there: asked for again below.
            Answer::NotShared { .. } | Answer::Taken(_) | Answer::Finished { .. } => {}
            Answer::SignedOut => return signed_out(),
            Answer::Busy { .. } => return unknown(false),
            Answer::Silent { .. } => return unknown(true),
        }
    }
    // Also where the service said no before: whoever had it then may be gone.
    let words = match claim_unattended(&entry.ticket, access, None, now) {
        Answer::Yes(granted) => return kept(granted.id),
        Answer::NotShared { .. } => return Ours::Yes,
        Answer::SignedOut => return signed_out(),
        Answer::Busy { .. } => return unknown(false),
        Answer::Silent { .. } => return unknown(true),
        Answer::Taken(holder) => holder.words(),
        Answer::Finished { .. } => "Another computer or cloud machine finished its work on this.".into(),
    };
    let lost = ledger::edit(&entry.id, |entry| {
        entry.claim_id = None;
        entry.refused = true;
    });
    if let Err(error) = lost {
        log::warn!("ticket claims: note a lost claim: {error:#}");
    }
    Ours::Lost(words)
}

/// Where work that a sleep cut off is handed to the thread of [`start`].
static CUT_OFF: Mutex<Option<mpsc::Sender<super::taken_up::TakenUp>>> = Mutex::new(None);

/// Whether somebody is there to be asked: [`ask_about`] would be heard.
pub(crate) fn asks() -> bool {
    CUT_OFF.lock().unwrap_or_else(|error| error.into_inner()).is_some()
}

/// Ask about `work` as about what a restart cut off, and go on with it or not.
pub(super) fn ask_about(work: super::taken_up::TakenUp) -> bool {
    CUT_OFF.lock().unwrap_or_else(|error| error.into_inner()).as_ref().is_some_and(|thread| thread.send(work).is_ok())
}

/// The runtime's own look, on a thread of its own: the schedule does not wait
/// for it. The work a restart or a sleep cut off is asked about first, with a
/// key that is as new as it can be, and again at each look until it is known.
pub(super) fn start(app: impl AutomationHost, taken_up: Vec<super::taken_up::TakenUp>) {
    let (thread, cut_off) = mpsc::channel();
    let spawned = std::thread::Builder::new().name("ticket-claims".into()).spawn(move || {
        let mut keeper = Keeper::default();
        // Each with when it was first asked about.
        let mut waiting: Vec<_> = taken_up.into_iter().map(|work| (work, Utc::now())).collect();
        loop {
            keep_own_key(&mut keeper, Utc::now());
            waiting.retain(|(work, since)| match still_ours(&key::KeyFile, &work.automation_id, &work.run_id, *since, Utc::now()) {
                Ours::Later => true,
                Ours::Yes => {
                    work.clone().go_on(app.clone());
                    false
                }
                Ours::Lost(who) => {
                    work.lost(&app, &who);
                    false
                }
            });
            look_after(&key::KeyFile, Whose::All, Utc::now(), &|run| super::emit_run(&app, run));
            match cut_off.recv_timeout(LOOK_EVERY) {
                Ok(work) => waiting.push((work, Utc::now())),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => std::thread::sleep(LOOK_EVERY),
            }
        }
    });
    match spawned {
        Ok(_) => *CUT_OFF.lock().unwrap_or_else(|error| error.into_inner()) = Some(thread),
        Err(error) => log::warn!("ticket claims: could not start looking after them: {error}"),
    }
}

/// A self-hosted runtime makes its key from the session `terminalx-serve login`
/// left here. On a desktop the window does: the runtime may hold a copy of
/// that session, but only the window may refresh it while it is open.
fn keep_own_key(keeper: &mut Keeper, now: DateTime<Utc>) {
    if std::env::var("TERMINALX_LOCAL_DESKTOP").as_deref() == Ok("1") {
        return;
    }
    let Ok(root) = crate::store::root() else { return };
    let user_id = crate::machine_account::load(&root).ok().flatten().map(|session| session.cloud.user_id);
    keeper.look(
        user_id.as_deref(),
        // The link's host secret is only for the relay, which this does not ask for.
        || crate::remote::account_link::AccountLink::new(root.clone(), [0; 32], None).fresh_session().ok().map(|session| session.access_token),
        now,
    );
}
