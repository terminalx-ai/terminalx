//! The account service's ticket-claim routes. As in `work_claims::client`,
//! tokens stay native, answers are bounded, and no text of the server's is
//! shown as it came.
//!
//! What a request says is all that leaves this computer for a ticket: the
//! repository's name, the issue's number and when it last changed, and which
//! installation asks.

use std::io::Read;
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;

use super::Ticket;

const RESPONSE_LIMIT_BYTES: u64 = 64 * 1024;
const MAX_RETRY_AFTER_SECONDS: u64 = 60 * 60;
/// The longest name of an installation the service keeps.
const MAX_LABEL_CHARS: usize = 80;

/// What the service said, sorted by what it means for the ticket. The
/// difference that matters: a refusal is an answer, silence is not.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Answer<T> {
    Yes(T),
    /// Somebody else holds the ticket.
    Taken(Holder),
    /// Somebody else was done with the ticket after its last change.
    Finished { released_at: Option<String> },
    /// Nothing is shared here: no organization of the person's connected the
    /// repository (`not_connected`), they may not use it, or the server has no such route.
    NotShared { not_connected: bool },
    /// The token is not accepted.
    SignedOut,
    /// It is there, and was asked too often: not now. It says nothing of the ticket.
    Busy { retry_after: Option<Duration> },
    /// Nobody knows: unreachable, failing, or unreadable.
    Silent { retry_after: Option<Duration> },
}

/// Who holds a ticket this computer asked for, as far as the service says.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Holder {
    /// Since when, RFC 3339.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    /// Its name, which the service gives only within one organization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// A claim this installation holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Granted {
    pub id: String,
}

/// A key that opens the ticket-claim routes and nothing else.
#[derive(Clone, PartialEq, Eq)]
pub(super) struct TicketKey {
    pub key: String,
    pub expires_at: Option<DateTime<Utc>>,
}

/// How the work on a ticket ended, in the service's words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Outcome {
    Merged,
    /// Its pull request was closed without a merge.
    Closed,
    /// It ended well, and there was no pull request to wait for.
    Done,
    /// A person ended it.
    Stopped,
    Failed,
}

/// The installation that asks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Installation {
    pub id: String,
    pub label: String,
}

impl Installation {
    fn body(&self) -> Value {
        json!({ "id": self.id, "label": self.label.chars().take(MAX_LABEL_CHARS).collect::<String>() })
    }
}

pub(super) struct Client {
    base: Url,
    agent: ureq::Agent,
}

impl Client {
    pub fn new(base: Url, timeout: Duration) -> Self {
        Self { base, agent: crate::data_privacy::http_agent().timeout(timeout).redirects(0).build() }
    }

    /// `changed_at` is when the ticket last changed, as GitHub says: work that
    /// somebody else ended after that is not done a second time. Left out by a
    /// person, who may start whatever they like, and for work already under way.
    pub fn claim(&self, token: &str, installation: &Installation, ticket: &Ticket, changed_at: Option<&str>) -> Answer<Granted> {
        let mut body = json!({ "v": 1, "repository": ticket.repository, "issue": ticket.issue, "holder": installation.body() });
        if let Some(changed_at) = changed_at {
            body["changedAt"] = json!(changed_at);
        }
        self.send("POST", &["ticket-claims"], token, body).and_then(|answer| {
            // An id goes into the next request's path, so only one that is plainly an id is kept.
            let id = answer["claim"]["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 128 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')));
            id.map(|id| Granted { id: id.to_owned() })
        })
    }

    pub fn renew(&self, token: &str, claim_id: &str) -> Answer<()> {
        self.send("POST", &["ticket-claims", claim_id, "renew"], token, json!({ "v": 1 })).and_then(|_| Some(()))
    }

    pub fn release(&self, token: &str, claim_id: &str, outcome: Outcome) -> Answer<()> {
        self.send("POST", &["ticket-claims", claim_id, "release"], token, json!({ "v": 1, "outcome": outcome })).and_then(|_| Some(()))
    }

    /// Asked with the account's own session, which alone may make a key.
    pub fn make_key(&self, session: &str, installation: &Installation) -> Answer<TicketKey> {
        self.send("POST", &["ticket-claim-keys"], session, json!({ "v": 1, "holder": installation.body() })).and_then(|answer| {
            let key = answer["key"].as_str().filter(|key| !key.is_empty() && key.len() <= 512 && key.bytes().all(|byte| byte.is_ascii_graphic()))?;
            Some(TicketKey { key: key.to_owned(), expires_at: moment(&answer["expiresAt"]) })
        })
    }

    pub fn forget_key(&self, session: &str, holder_id: &str) -> Answer<()> {
        self.send("DELETE", &["ticket-claim-keys"], session, json!({ "v": 1, "holderId": holder_id })).and_then(|_| Some(()))
    }

    fn send(&self, method: &str, path: &[&str], token: &str, body: Value) -> Answer<Value> {
        let mut url = self.base.clone();
        match url.path_segments_mut() {
            Ok(mut segments) => {
                segments.pop_if_empty().extend(["v1", "desktop"]).extend(path);
            }
            Err(()) => return Answer::NotShared { not_connected: false },
        }
        let request = self.agent.request_url(method, &url).set("authorization", &format!("Bearer {token}"));
        match request.send_json(body) {
            Ok(response) if response.status() == 204 => Answer::Yes(Value::Null),
            // A redirect is not followed with a token: it is a sign-in page of
            // the network, not the service, and says nothing about the ticket.
            Ok(response) if response.status() >= 300 => Answer::Silent { retry_after: None },
            Ok(response) => bounded_json(response).map_or(Answer::Silent { retry_after: None }, Answer::Yes),
            Err(ureq::Error::Status(401, _)) => Answer::SignedOut,
            // A conflict whose words cannot be read still means that somebody has the ticket.
            Err(ureq::Error::Status(409, response)) => match bounded_json(response) {
                Some(body) if body["error"] == "ticket_finished" => Answer::Finished { released_at: moment(&body["releasedAt"]).map(super::stamp) },
                body => Answer::Taken(body.map(|body| holder(&body["holder"])).unwrap_or_default()),
            },
            Err(ureq::Error::Status(429, response)) => Answer::Busy { retry_after: retry_after(&response) },
            Err(ureq::Error::Status(status, response)) if status == 408 || status >= 500 => Answer::Silent { retry_after: retry_after(&response) },
            Err(ureq::Error::Status(status, response)) => {
                Answer::NotShared { not_connected: status == 404 && bounded_json(response).is_some_and(|body| body["error"] == "ticket_repository_unknown") }
            }
            Err(ureq::Error::Transport(_)) => Answer::Silent { retry_after: None },
        }
    }
}

impl<T> Answer<T> {
    /// Read a good answer; one that does not say what it must is silence.
    fn and_then<U>(self, read: impl FnOnce(T) -> Option<U>) -> Answer<U> {
        match self {
            Self::Yes(value) => read(value).map_or(Answer::Silent { retry_after: None }, Answer::Yes),
            Self::Taken(holder) => Answer::Taken(holder),
            Self::Finished { released_at } => Answer::Finished { released_at },
            Self::NotShared { not_connected } => Answer::NotShared { not_connected },
            Self::SignedOut => Answer::SignedOut,
            Self::Busy { retry_after } => Answer::Busy { retry_after },
            Self::Silent { retry_after } => Answer::Silent { retry_after },
        }
    }
}

fn bounded_json(response: ureq::Response) -> Option<Value> {
    let mut bytes = Vec::new();
    response.into_reader().take(RESPONSE_LIMIT_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > RESPONSE_LIMIT_BYTES {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn retry_after(response: &ureq::Response) -> Option<Duration> {
    let seconds = response.header("Retry-After")?.trim().parse::<u64>().ok()?;
    Some(Duration::from_secs(seconds.min(MAX_RETRY_AFTER_SECONDS)))
}

/// A time as the service writes one: epoch milliseconds, or RFC 3339.
fn moment(value: &Value) -> Option<DateTime<Utc>> {
    match value {
        Value::Number(ms) => DateTime::from_timestamp_millis(ms.as_i64()?),
        Value::String(text) => DateTime::parse_from_rfc3339(text).ok().map(|at| at.with_timezone(&Utc)),
        _ => None,
    }
}

fn holder(value: &Value) -> Holder {
    Holder {
        since: moment(&value["since"]).map(super::stamp),
        // Another person chose this name: no control characters, and short.
        label: value["label"].as_str().and_then(crate::machine_name::presentable_name),
    }
}
