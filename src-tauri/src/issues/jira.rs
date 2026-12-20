//! Jira Cloud integration: projects, JQL search, full issue details,
//! comments, transitions, creation, editing, and credential management.
//!
//! The person connects with their site (`https://<name>.atlassian.net`), the
//! e-mail of their Atlassian account and an API token, sent as Basic auth.
//! The three are kept together in the OS keychain beside the Linear key; the
//! token never leaves this module except in the `Authorization` header.

use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{AssigneeFilter, Issue, IssueAssignee, IssueFilter, IssueLabel, IssueTeam, IssueUser};

/// Where the credentials are kept: the Linear key's keychain service.
pub const SECRET_SERVICE: &str = "com.terminalx.next.integrations";
pub const SECRET_ACCOUNT: &str = "jira-credentials";

/// Kept for backwards-compatible error references where a write is refused.
#[allow(dead_code)]
pub const READ_ONLY: &str = "Jira issues are read-only in TerminalX.";
pub const SWITCHED_OFF: &str = "Jira is not connected. Add your site, e-mail and API token in Settings → Integrations.";
#[allow(dead_code)]
pub const TURN_ON_FIRST: &str = "Jira is not connected. Add your site, e-mail and API token in Settings → Integrations.";
pub const NOT_CONNECTED: &str = "Jira is not connected. Add your site, e-mail and API token in Settings → Integrations.";

/// The fields a list row needs, and full detail fields for one issue.
pub(crate) const LIST_FIELDS: &str = "summary,status,assignee,labels,priority,updated,resolution,project";
pub(crate) const DETAIL_FIELDS: &str = "summary,status,assignee,labels,priority,updated,created,resolution,description,reporter,project,issuetype";
/// The largest reply read from Jira; anything longer is refused rather than held.
pub const REPLY_CAP: usize = 4 * 1024 * 1024;
/// Jira's own default page size.
const PAGE_SIZE: usize = 50;
/// A list stops here, as the GitHub and Linear lists do.
const LIMIT: usize = super::LIMIT;
/// Pages read at most, whatever the replies say.
const MAX_PAGES: usize = 4;
/// The longest description handed on, in characters.
pub const BODY_CAP: usize = 20_000;
const BODY_CUT: &str = "\n\n…the rest of the description is cut; read it in Jira.";

/// A site, the account's e-mail and an API token.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct JiraCredentials {
    pub site: String,
    pub email: String,
    pub token: String,
}

impl std::fmt::Debug for JiraCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JiraCredentials").field("site", &self.site).field("email", &self.email).field("token", &"[REDACTED]").finish()
    }
}

/// Who the credentials belong to (`GET /rest/api/3/myself`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JiraViewer {
    pub account_id: String,
    pub display_name: String,
}

/// What Settings shows: never the token.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JiraStatus {
    pub connected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// The display name of the account the token belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub viewer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

// ------------------------------------------------------------------ the site

/// The site as it is stored: `https://host[:port]` and nothing else. Only
/// HTTPS, and no path, query, fragment or user name, so nothing but the
/// host can be steered by what the person typed.
pub fn normalize_site(input: &str) -> Result<String> {
    let input = input.trim();
    if input.is_empty() {
        bail!("Enter your Jira site, such as https://your-domain.atlassian.net.");
    }
    let url = url::Url::parse(input).map_err(|_| anyhow!("{input} is not a web address. Enter it as https://your-domain.atlassian.net."))?;
    if url.scheme() != "https" {
        bail!("The Jira site must start with https://.");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("The Jira site cannot carry a user name or password.");
    }
    match url.host() {
        None => bail!("The Jira site needs a host name, such as your-domain.atlassian.net."),
        Some(url::Host::Ipv4(_) | url::Host::Ipv6(_)) => bail!("The Jira site must be a host name, such as your-domain.atlassian.net, not an IP address."),
        Some(url::Host::Domain(host)) => {
            let host = host.trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty() {
                bail!("The Jira site needs a host name, such as your-domain.atlassian.net.");
            }
            if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") || host.ends_with(".internal") {
                bail!("The Jira site must be a public site, such as your-domain.atlassian.net, not a local or internal address.");
            }
        }
    }
    if !matches!(url.path(), "" | "/") || url.query().is_some() || url.fragment().is_some() {
        bail!("Enter only the site, such as https://your-domain.atlassian.net, without a path.");
    }
    Ok(url.origin().ascii_serialization())
}

/// `^[A-Z][A-Z0-9_]+$`: a Jira project key.
pub fn is_project_key(key: &str) -> bool {
    let mut chars = key.chars();
    chars.next().is_some_and(|first| first.is_ascii_uppercase()) && key.len() >= 2 && chars.all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
}

/// A project key, a hyphen and a number: `ENG-42`.
pub fn is_issue_key(key: &str) -> bool {
    key.rsplit_once('-').is_some_and(|(project, number)| is_project_key(project) && !number.is_empty() && number.chars().all(|ch| ch.is_ascii_digit()))
}

/// The issue key a browse link on `site` names: `https://<site>/browse/ENG-42`.
/// `None` for a link to anywhere else.
pub fn browse_key(reference: &str, site: &str) -> Option<String> {
    let url = url::Url::parse(reference.trim()).ok()?;
    if url.origin().ascii_serialization() != site {
        return None;
    }
    let mut segments = url.path_segments()?;
    let key = (segments.next()? == "browse").then(|| segments.next()).flatten()?.to_ascii_uppercase();
    is_issue_key(&key).then_some(key)
}

/// The HTTPS site a link is on, for a reader that can't know the connected
/// one (the command line); the app reads the link again against its own.
pub fn link_site(reference: &str) -> Option<String> {
    let url = url::Url::parse(reference.trim()).ok()?;
    (url.scheme() == "https").then(|| url.origin().ascii_serialization())
}

pub fn browse_url(site: &str, key: &str) -> String {
    format!("{}/browse/{key}", site.trim_end_matches('/'))
}

// ------------------------------------------------------------------ the credentials

#[cfg(test)]
pub(crate) fn load_credentials_from(secrets: &dyn crate::keychain::SecretStore) -> Option<JiraCredentials> {
    read_credentials_from(secrets).ok().flatten()
}

/// What is kept: none, or an error when the secret store refuses the read or
/// the record is not well formed, which is not the same as none kept.
pub(crate) fn read_credentials_from(secrets: &dyn crate::keychain::SecretStore) -> Result<Option<JiraCredentials>> {
    let Some(bytes) = secrets.get(SECRET_SERVICE, SECRET_ACCOUNT)? else { return Ok(None) };
    let creds = serde_json::from_slice::<JiraCredentials>(&bytes).context("the stored Jira credentials are not well formed")?;
    Ok(Some(creds).filter(|creds| !creds.site.is_empty() && !creds.email.is_empty() && !creds.token.is_empty()))
}

pub(crate) fn save_credentials_to(secrets: &dyn crate::keychain::SecretStore, creds: &JiraCredentials) -> Result<()> {
    let bytes = serde_json::to_vec(creds).context("encode the Jira credentials")?;
    secrets.set(SECRET_SERVICE, SECRET_ACCOUNT, &bytes)
}

pub(crate) fn clear_credentials_from(secrets: &dyn crate::keychain::SecretStore) -> Result<()> {
    secrets.delete(SECRET_SERVICE, SECRET_ACCOUNT)
}

/// The credentials kept in the keychain, whether or not the switch is on,
/// with why they could not be read.
fn read_stored_credentials() -> Result<Option<JiraCredentials>> {
    #[cfg(test)]
    if let Some(creds) = TEST_JIRA_CREDENTIALS.with(|slot| slot.borrow().clone()) {
        return Ok(creds);
    }
    read_credentials_from(&crate::keychain::Keychain)
}

/// The connected site, when Jira is on and connected.
pub fn connected_site() -> Option<String> {
    connection().ok().map(|creds| creds.site)
}

/// The credentials to talk to Jira with when connected.
pub fn connection() -> Result<JiraCredentials> {
    read_stored_credentials().map_err(|error| anyhow!(unreadable(&error)))?.ok_or_else(|| anyhow!(NOT_CONNECTED))
}

/// What a stored token that cannot be read is called, with the real error.
fn unreadable(error: &anyhow::Error) -> String {
    format!("TerminalX can't read the stored Jira token: {error:#}. Connect again to replace it.")
}

/// Check the credentials against Jira and keep them only when Jira answers.
pub(crate) fn connect(secrets: &dyn crate::keychain::SecretStore, site: &str, email: &str, token: &str) -> Result<JiraStatus> {
    let site = normalize_site(site)?;
    let email = email.trim();
    let token = token.trim();
    if email.is_empty() || !email.contains('@') {
        bail!("Enter the e-mail address of your Atlassian account.");
    }
    if token.is_empty() {
        bail!("Enter an API token.");
    }
    let creds = JiraCredentials { site, email: email.into(), token: token.into() };
    let viewer = jira_viewer(&creds)?;
    save_credentials_to(secrets, &creds)?;
    Ok(JiraStatus { connected: true, site: Some(creds.site), email: Some(creds.email), viewer: Some(viewer.display_name), last_error: None })
}

/// Settings' view of the connection.
pub(crate) fn status() -> Result<JiraStatus> {
    Ok(status_of(read_stored_credentials()))
}

/// [`status_from`], or not connected with why when the stored token cannot be read.
pub(crate) fn status_of(stored: Result<Option<JiraCredentials>>) -> JiraStatus {
    match stored {
        Ok(creds) => status_from(creds),
        Err(error) => JiraStatus { last_error: Some(unreadable(&error)), ..JiraStatus::default() },
    }
}

/// What is kept, and who it belongs to as Jira says now.
pub(crate) fn status_from(creds: Option<JiraCredentials>) -> JiraStatus {
    let Some(creds) = creds else { return JiraStatus::default() };
    let (viewer, last_error) = match jira_viewer(&creds) {
        Ok(viewer) => (Some(viewer.display_name), None),
        Err(error) => (None, Some(error.to_string())),
    };
    JiraStatus { connected: true, site: Some(creds.site), email: Some(creds.email), viewer, last_error }
}

// ------------------------------------------------------------------ requests

pub(crate) const ISSUE_PATH: &str = "/rest/api/3/issue/";
const BULKFETCH_PATH: &str = "/rest/api/3/issue/bulkfetch";
const SEARCH_PATH: &str = "/rest/api/3/search/jql";
const MYSELF_PATH: &str = "/rest/api/3/myself";
const PROJECT_SEARCH_PATH: &str = "/rest/api/3/project/search";

/// The base requests go to: the site, or a test's local server.
fn api_base(site: &str) -> String {
    #[cfg(test)]
    if let Some(endpoint) = TEST_JIRA_API.with(|slot| slot.borrow().clone()) {
        return endpoint;
    }
    site.trim_end_matches('/').to_string()
}

#[cfg(test)]
thread_local! {
    /// A scoped transport fixture; production always uses the person's site.
    static TEST_JIRA_API: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
    /// Credentials a test stands in for the keychain; `Some(None)` is none kept.
    static TEST_JIRA_CREDENTIALS: std::cell::RefCell<Option<Option<JiraCredentials>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn with_jira_api<T>(url: String, test: impl FnOnce() -> T) -> T {
    struct Reset(Option<String>);
    impl Drop for Reset {
        fn drop(&mut self) { TEST_JIRA_API.with(|slot| *slot.borrow_mut() = self.0.take()); }
    }
    let _reset = Reset(TEST_JIRA_API.with(|slot| slot.replace(Some(url))));
    test()
}

#[cfg(test)]
pub(crate) fn with_jira_credentials<T>(creds: Option<JiraCredentials>, test: impl FnOnce() -> T) -> T {
    struct Reset(Option<Option<JiraCredentials>>);
    impl Drop for Reset {
        fn drop(&mut self) { TEST_JIRA_CREDENTIALS.with(|slot| *slot.borrow_mut() = self.0.take()); }
    }
    let _reset = Reset(TEST_JIRA_CREDENTIALS.with(|slot| slot.replace(Some(creds))));
    test()
}

/// HTTPS only, and no redirect is followed: the credentials go to the site and nowhere else.
pub(crate) fn jira_agent() -> &'static ureq::Agent {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    AGENT.get_or_init(|| crate::data_privacy::http_agent().timeout(Duration::from_secs(20)).redirects(0).https_only(true).build())
}

/// The agent a request goes out on: a test's local server is plain HTTP.
fn request_agent() -> &'static ureq::Agent {
    #[cfg(test)]
    if TEST_JIRA_API.with(|slot| slot.borrow().is_some()) {
        static LOCAL: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
        return LOCAL.get_or_init(|| crate::data_privacy::http_agent().timeout(Duration::from_secs(20)).redirects(0).build());
    }
    jira_agent()
}

/// A reply's body as JSON, read up to [`REPLY_CAP`]. Returns `Value::Null` for
/// empty / `204 No Content` responses (which Jira returns on PUT/DELETE/transitions).
fn read_json(reply: ureq::Response) -> Result<Value> {
    use std::io::Read as _;
    if reply.status() == 204 {
        return Ok(Value::Null);
    }
    let mut body = Vec::new();
    reply.into_reader().take(REPLY_CAP as u64 + 1).read_to_end(&mut body).context("Could not read Jira's reply")?;
    if body.len() > REPLY_CAP {
        bail!("Jira's reply was too large to read.");
    }
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&body).context("Jira's reply was not JSON")
}

fn authorization(creds: &JiraCredentials) -> String {
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", creds.email, creds.token)))
}

fn handle_jira_response(result: std::result::Result<ureq::Response, ureq::Error>) -> Result<Value> {
    match result {
        // A redirect or any other answer that is not a success is not followed or read.
        Ok(reply) if !(200..300).contains(&reply.status()) => bail!("Jira answered {}.", reply.status()),
        Ok(reply) => read_json(reply),
        Err(ureq::Error::Status(401, _)) => bail!("Jira did not accept the e-mail and API token. Check them in Settings → Integrations."),
        Err(ureq::Error::Status(403, _)) => bail!("Your Jira account doesn't have permission for that."),
        Err(ureq::Error::Status(404, _)) => bail!("Jira couldn't find that, or your account can't see it."),
        Err(ureq::Error::Status(429, reply)) => {
            if let Some(secs) = reply.header("Retry-After").and_then(|v| v.trim().parse::<u64>().ok()) {
                bail!("Jira is limiting requests right now (429, retry-after: {secs}s).");
            }
            bail!("Jira is limiting requests right now (429). Wait a minute, then try again.");
        }
        Err(ureq::Error::Status(code, reply)) => {
            // Jira's own words for a refused query or field error.
            let body = read_json(reply).ok();
            let mut parts: Vec<String> = Vec::new();
            if let Some(msgs) = body.as_ref().and_then(|b| b["errorMessages"].as_array()) {
                parts.extend(msgs.iter().filter_map(Value::as_str).map(String::from));
            }
            if let Some(errs) = body.as_ref().and_then(|b| b["errors"].as_object()) {
                for (field, msg) in errs {
                    if let Some(text) = msg.as_str() {
                        parts.push(format!("{field}: {text}"));
                    }
                }
            }
            let said = parts.join(" ");
            if !said.trim().is_empty() {
                bail!("Jira answered {code}: {}", said.chars().take(240).collect::<String>());
            }
            bail!("Jira answered {code}.");
        }
        Err(error) => bail!("Could not reach Jira: {}", error.kind()),
    }
}

pub(crate) fn get(creds: &JiraCredentials, path: &str, query: &[(&str, &str)]) -> Result<Value> {
    let mut request = request_agent().get(&format!("{}{path}", api_base(&creds.site))).set("Authorization", &authorization(creds)).set("Accept", "application/json");
    for (name, value) in query {
        request = request.query(name, value);
    }
    handle_jira_response(request.call())
}

pub(crate) fn post(creds: &JiraCredentials, path: &str, body: Value) -> Result<Value> {
    let request = request_agent()
        .post(&format!("{}{path}", api_base(&creds.site)))
        .set("Authorization", &authorization(creds))
        .set("Accept", "application/json")
        .set("Content-Type", "application/json");
    handle_jira_response(request.send_json(body))
}

pub(crate) fn put(creds: &JiraCredentials, path: &str, body: Value) -> Result<Value> {
    let request = request_agent()
        .put(&format!("{}{path}", api_base(&creds.site)))
        .set("Authorization", &authorization(creds))
        .set("Accept", "application/json")
        .set("Content-Type", "application/json");
    handle_jira_response(request.send_json(body))
}

pub(crate) fn delete(creds: &JiraCredentials, path: &str) -> Result<Value> {
    let request = request_agent()
        .delete(&format!("{}{path}", api_base(&creds.site)))
        .set("Authorization", &authorization(creds))
        .set("Accept", "application/json");
    handle_jira_response(request.call())
}

// ------------------------------------------------------------------ reads

pub fn jira_viewer(creds: &JiraCredentials) -> Result<JiraViewer> {
    let me = get(creds, MYSELF_PATH, &[])?;
    let account_id = me["accountId"].as_str().filter(|id| !id.is_empty()).ok_or_else(|| anyhow!("Jira did not say who the token belongs to."))?;
    Ok(JiraViewer { account_id: account_id.into(), display_name: me["displayName"].as_str().unwrap_or(account_id).into() })
}

/// Projects accessible to the connected Jira account, formatted as `IssueTeam`
/// (with `id = key = project.key`) so Issues list and Create dialogs share one selector.
pub fn jira_projects() -> Result<Vec<IssueTeam>> {
    jira_projects_with(&connection()?)
}

pub fn jira_projects_with(creds: &JiraCredentials) -> Result<Vec<IssueTeam>> {
    let mut projects: Vec<IssueTeam> = Vec::new();
    let mut start_at: usize = 0;
    for _ in 0..4 {
        let start = start_at.to_string();
        let reply = get(creds, PROJECT_SEARCH_PATH, &[("maxResults", "50"), ("startAt", &start), ("orderBy", "name")])?;
        let values = reply["values"].as_array().or_else(|| reply.as_array()).map(Vec::as_slice).unwrap_or_default();
        let page_len = values.len();
        for p in values {
            let Some(key) = p["key"].as_str().filter(|k| !k.is_empty()) else { continue };
            let name = p["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(key);
            if !projects.iter().any(|existing| existing.key == key) {
                projects.push(IssueTeam { id: key.into(), key: key.into(), name: name.into() });
            }
        }
        let is_last = reply["isLast"].as_bool().unwrap_or(page_len < 50);
        if is_last || page_len == 0 {
            break;
        }
        start_at += page_len;
    }
    projects.sort_by(|a, b| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()));
    Ok(projects)
}

/// The JQL a list asks for, bounded by the project, supporting state, assignee,
/// labels, summary search, and sort order (parity with GitHub and Linear).
pub fn jira_jql(project_key: &str, filter: &IssueFilter) -> Result<String> {
    let key = project_key.trim();
    if !is_project_key(key) {
        bail!("{key:?} is not a Jira project key. A key is capital letters, digits and underscores, starting with a letter, such as ENG.");
    }
    let mut clauses = vec![format!("project = \"{key}\"")];
    match filter.state() {
        "open" => clauses.push("resolution is empty".into()),
        "closed" | "completed" => clauses.push("resolution is not empty".into()),
        "unstarted" | "backlog" | "triage" => clauses.push("statusCategory = \"To Do\"".into()),
        "started" => clauses.push("statusCategory = \"In Progress\"".into()),
        "canceled" => clauses.push("statusCategory = \"Done\"".into()),
        "all" => {}
        other => clauses.push(format!("status = \"{}\"", escape_jql(other))),
    }
    match filter.assignee() {
        Some(AssigneeFilter::Me) => clauses.push("assignee = currentUser()".into()),
        Some(AssigneeFilter::Unassigned) => clauses.push("assignee is EMPTY".into()),
        Some(AssigneeFilter::Person { id }) => clauses.push(format!("assignee = \"{}\"", escape_jql(&id))),
        None => {}
    }
    let labels: Vec<String> = filter
        .labels
        .iter()
        .map(|label| label.trim())
        .filter(|label| !label.is_empty())
        .map(|label| format!("\"{}\"", escape_jql(label)))
        .collect();
    if !labels.is_empty() {
        clauses.push(format!("labels in ({})", labels.join(", ")));
    }
    if let Some(text) = filter.search() {
        clauses.push(format!("summary ~ \"{}\"", escape_jql(text)));
    }
    let order_by = match filter.sort() {
        "updated" => "updated DESC",
        "created" => "created DESC",
        "created_asc" => "created ASC",
        "priority" => "priority DESC, updated DESC",
        other => bail!("Unknown sort {other}."),
    };
    Ok(format!("{} ORDER BY {order_by}", clauses.join(" AND ")))
}

/// Query options for Jira automation polling.
pub struct JiraPollQuery<'a> {
    pub project_key: &'a str,
    pub state: Option<&'a str>,
    pub labels: &'a [String],
    pub assignee: Option<&'a str>,
    pub text: Option<&'a str>,
    pub extra_jql: Option<&'a str>,
    pub since: Option<chrono::DateTime<chrono::Utc>>,
    pub now: chrono::DateTime<chrono::Utc>,
}

/// JQL for Jira automation polling: supports project key, state (`open`/`all`),
/// labels, assignee (`me`/`unassigned`/accountId), title text, optional extra JQL,
/// and a timezone-independent relative `updated >= "-Xm"` watermark so idle polls
/// return 0 issues regardless of the Jira user's profile timezone.
pub fn jira_poll_jql(query: &JiraPollQuery<'_>) -> Result<String> {
    let key = query.project_key.trim();
    if !is_project_key(key) {
        bail!("{key:?} is not a Jira project key. A key is capital letters, digits and underscores, starting with a letter, such as ENG.");
    }
    let mut clauses = vec![format!("project = \"{key}\"")];
    match query.state.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("open") {
        "open" => clauses.push("resolution is empty".into()),
        "all" => {}
        other => clauses.push(format!("status = \"{}\"", escape_jql(other))),
    }
    let clean_labels: Vec<String> = query
        .labels
        .iter()
        .map(|label| label.trim())
        .filter(|label| !label.is_empty())
        .map(|label| format!("\"{}\"", escape_jql(label)))
        .collect();
    if !clean_labels.is_empty() {
        clauses.push(format!("labels in ({})", clean_labels.join(", ")));
    }
    if let Some(who) = query.assignee.map(str::trim).filter(|s| !s.is_empty()) {
        match who {
            "me" => clauses.push("assignee = currentUser()".into()),
            "unassigned" => clauses.push("assignee is EMPTY".into()),
            account => clauses.push(format!("assignee = \"{}\"", escape_jql(account))),
        }
    }
    if let Some(text) = query.text.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push(format!("summary ~ \"{}\"", escape_jql(text)));
    }
    if let Some(extra) = query.extra_jql.map(str::trim).filter(|s| !s.is_empty()) {
        clauses.push(format!("({extra})"));
    }
    if let Some(since) = query.since {
        // Use relative `-Nm` syntax instead of naive datetimes (which Jira evaluates
        // in the user's profile timezone rather than UTC). Add 2 minutes for granularity.
        let mins = (query.now - since).num_minutes().max(0) + 2;
        clauses.push(format!("updated >= \"-{mins}m\""));
    }
    Ok(format!("{} ORDER BY updated DESC", clauses.join(" AND ")))
}

/// Check whether one Jira issue key still exists (`Ok(false)` on HTTP 404,
/// `Ok(true)` if present, `Err` on auth/rate-limit/network failures).
fn jira_issue_exists(creds: &JiraCredentials, key: &str) -> Result<bool> {
    let request = request_agent()
        .get(&format!("{}{ISSUE_PATH}{key}", api_base(&creds.site)))
        .set("Authorization", &authorization(creds))
        .set("Accept", "application/json")
        .query("fields", "updated");
    match request.call() {
        Ok(reply) if (200..300).contains(&reply.status()) => Ok(true),
        Err(ureq::Error::Status(404, _)) => Ok(false),
        other => handle_jira_response(other).map(|_| true),
    }
}

/// Batched existence check for Jira issue keys using `POST /rest/api/3/issue/bulkfetch`
/// (which tolerates deleted/missing keys without returning HTTP 400, unlike `key in (...)` JQL).
/// Falls back to per-key `GET /rest/api/3/issue/{key}?fields=updated` if `bulkfetch` is unavailable.
pub fn jira_existing_keys(creds: &JiraCredentials, keys: &[String]) -> Result<std::collections::BTreeSet<String>> {
    let mut existing = std::collections::BTreeSet::new();
    let valid: Vec<&str> = keys.iter().map(String::as_str).filter(|k| is_issue_key(k)).collect();
    for chunk in valid.chunks(50) {
        let body = serde_json::json!({
            "issueIdsOrKeys": chunk,
            "fields": ["updated"],
        });
        match post(creds, BULKFETCH_PATH, body) {
            Ok(page) => {
                if let Some(issues) = page["issues"].as_array() {
                    for item in issues {
                        if let Some(key) = item["key"].as_str().filter(|k| !k.is_empty()) {
                            existing.insert(key.to_string());
                        }
                    }
                }
            }
            Err(error) => {
                let text = format!("{error:#}");
                if text.contains("Jira couldn't find that") || text.contains("Jira answered 405") || text.contains("Jira answered 400") {
                    for key in chunk {
                        if jira_issue_exists(creds, key)? {
                            existing.insert((*key).to_string());
                        }
                    }
                } else {
                    return Err(error);
                }
            }
        }
    }
    Ok(existing)
}

/// Text inside a JQL string: backslashes and double quotes escaped, line
/// breaks and other control characters made spaces.
pub fn escape_jql(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            ch if ch.is_control() => out.push(' '),
            ch => out.push(ch),
        }
    }
    out
}

/// One search page after `next`; with the token of the next page while Jira
/// says this is not the last.
pub fn jira_search_page(creds: &JiraCredentials, jql: &str, max_results: usize, next: Option<&str>) -> Result<(Vec<Issue>, Option<String>)> {
    let max = max_results.to_string();
    let mut query = vec![("jql", jql), ("maxResults", max.as_str()), ("fields", LIST_FIELDS)];
    if let Some(token) = next {
        query.push(("nextPageToken", token));
    }
    let page = get(creds, SEARCH_PATH, &query)?;
    let issues = page["issues"].as_array().map(|all| all.iter().filter_map(|issue| parse_jira_issue(issue, &creds.site)).collect()).unwrap_or_default();
    // Without `isLast`, a next page's token is followed (still bounded by the caller).
    let last = page["isLast"].as_bool().unwrap_or(false);
    let next = (!last).then(|| page["nextPageToken"].as_str().filter(|token| !token.is_empty()).map(String::from)).flatten();
    Ok((issues, next))
}

/// A project's issues, as the Issues list shows them.
pub fn jira_list(project_key: &str, filter: &IssueFilter) -> Result<Vec<Issue>> {
    jira_list_with(&connection()?, project_key, filter)
}

pub fn jira_list_with(creds: &JiraCredentials, project_key: &str, filter: &IssueFilter) -> Result<Vec<Issue>> {
    let jql = jira_jql(project_key, filter)?;
    let mut issues = Vec::new();
    let mut next: Option<String> = None;
    for _ in 0..MAX_PAGES {
        let (page, after) = jira_search_page(creds, &jql, PAGE_SIZE.min(LIMIT - issues.len()), next.as_deref())?;
        issues.extend(page);
        // A repeated token would read the same page again.
        if after.is_none() || after == next || issues.len() >= LIMIT {
            break;
        }
        next = after;
    }
    issues.truncate(LIMIT);
    Ok(issues)
}

/// One issue with its description as Markdown.
pub fn jira_details_with(creds: &JiraCredentials, key: &str) -> Result<Issue> {
    let key = key.trim().to_ascii_uppercase();
    if !is_issue_key(&key) {
        bail!("{key:?} is not a Jira issue key, such as ENG-42.");
    }
    let found = get(creds, &format!("{ISSUE_PATH}{key}"), &[("fields", DETAIL_FIELDS)])?;
    let mut issue = parse_jira_issue(&found, &creds.site).ok_or_else(|| anyhow!("Jira did not return that issue."))?;
    issue.body = Some(adf_to_markdown(&found["fields"]["description"]));
    Ok(issue)
}

pub(crate) fn status_category_to_workflow_type(category: &str) -> &'static str {
    match category {
        "done" => "completed",
        "indeterminate" => "started",
        "new" => "unstarted",
        _ => "unstarted",
    }
}

pub(crate) fn parse_jira_user(person: &Value) -> Option<IssueUser> {
    let obj = person.as_object()?;
    let id = obj.get("accountId")?.as_str().filter(|s| !s.is_empty())?;
    let name = obj.get("displayName").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(id);
    let avatar_url = obj
        .get("avatarUrls")
        .and_then(|urls| urls.get("48x48").or_else(|| urls.get("32x32")).or_else(|| urls.get("24x24")))
        .and_then(Value::as_str)
        .map(String::from);
    Some(IssueUser { id: id.into(), name: name.into(), login: None, avatar_url })
}

/// An `IssueBean` as a row. Maps Jira's status category, labels, project, and assignee.
pub fn parse_jira_issue(bean: &Value, site: &str) -> Option<Issue> {
    let key = bean["key"].as_str().filter(|key| !key.is_empty())?;
    let fields = &bean["fields"];
    let labels = fields["labels"]
        .as_array()
        .map(|all| all.iter().filter_map(Value::as_str).map(|name| IssueLabel { id: Some(name.into()), name: name.into(), color: String::new() }).collect())
        .unwrap_or_default();
    let assignees: Vec<IssueUser> = parse_jira_user(&fields["assignee"]).into_iter().collect();
    let category_key = fields["status"]["statusCategory"]["key"].as_str().unwrap_or("");
    let workflow_state_type = (!category_key.is_empty()).then(|| status_category_to_workflow_type(category_key).to_string());
    let state_type = if !fields["resolution"].is_null() || category_key == "done" {
        "completed"
    } else if category_key == "indeterminate" {
        "started"
    } else {
        "open"
    };
    let team = fields["project"].as_object().and_then(|p| {
        let pkey = p.get("key").and_then(Value::as_str).filter(|s| !s.is_empty())?;
        let pname = p.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or(pkey);
        Some(IssueTeam { id: pkey.into(), key: pkey.into(), name: pname.into() })
    });
    Some(Issue {
        provider: "jira".into(),
        id: key.into(),
        node_id: None,
        identifier: key.into(),
        number: key.rsplit_once('-').and_then(|(_, number)| number.parse().ok()).unwrap_or(0),
        title: fields["summary"].as_str().unwrap_or("").into(),
        url: browse_url(site, key),
        state: fields["status"]["name"].as_str().unwrap_or("").into(),
        state_type: state_type.into(),
        workflow_state_type,
        labels,
        assignee: assignees.first().map(|first| IssueAssignee { name: first.name.clone(), avatar_url: first.avatar_url.clone() }),
        assignees,
        updated_at: fields["updated"].as_str().unwrap_or("").into(),
        body: None,
        team,
        priority_name: fields["priority"]["name"].as_str().filter(|name| !name.is_empty()).map(String::from),
    })
}

// ------------------------------------------------------------------ ADF

/// An Atlassian Document Format description as plain Markdown. A node this
/// does not know gives its text children; nothing makes it fail. The answer
/// is at most [`BODY_CAP`] characters.
pub fn adf_to_markdown(doc: &Value) -> String {
    let text = match doc {
        Value::String(plain) => plain.clone(),
        Value::Null => String::new(),
        node => blocks(node.get("content").unwrap_or(&Value::Null), 0),
    };
    cap(text.trim().to_string())
}

fn cap(text: String) -> String {
    if text.chars().count() <= BODY_CAP {
        return text;
    }
    let keep = BODY_CAP - BODY_CUT.chars().count();
    let mut cut: String = text.chars().take(keep).collect();
    cut.push_str(BODY_CUT);
    cut
}

/// Deeper than this is not drawn, so a hostile document can't exhaust the stack.
const MAX_DEPTH: usize = 48;

fn children(node: &Value) -> &[Value] {
    node.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default()
}

fn kind(node: &Value) -> &str {
    node.get("type").and_then(Value::as_str).unwrap_or("")
}

fn is_inline(node: &Value) -> bool {
    matches!(kind(node), "text" | "hardBreak" | "mention" | "inlineCard") || (node.get("text").is_some() && node.get("content").is_none())
}

/// Block nodes, a blank line between each.
fn blocks(content: &Value, depth: usize) -> String {
    let all = content.as_array().map(Vec::as_slice).unwrap_or_default();
    all.iter().map(|node| block(node, depth)).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n")
}

fn block(node: &Value, depth: usize) -> String {
    if depth > MAX_DEPTH {
        return String::new();
    }
    let attrs = &node["attrs"];
    match kind(node) {
        "paragraph" => inline(children(node)),
        "heading" => {
            let level = attrs["level"].as_u64().unwrap_or(1).clamp(1, 6) as usize;
            format!("{} {}", "#".repeat(level), inline(children(node)))
        }
        "bulletList" => list(node, depth, |_| "- ".into()),
        "orderedList" => list(node, depth, |at| format!("{}. ", at + 1)),
        "listItem" => item(node, depth),
        "codeBlock" => {
            // Only a plain language name: nothing that could end the fence line.
            let language = attrs["language"].as_str().filter(|name| name.len() <= 32 && name.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '#' | '.' | '-'))).unwrap_or("");
            let code: String = children(node).iter().filter_map(|child| child["text"].as_str()).collect();
            // Longer than any run of backticks in the code, so the code can't close it.
            let longest = code.split(|ch| ch != '`').map(str::len).max().unwrap_or(0);
            let fence = "`".repeat(longest.max(2) + 1);
            format!("{fence}{language}\n{code}\n{fence}")
        }
        "blockquote" => blocks(node.get("content").unwrap_or(&Value::Null), depth + 1).lines().map(|line| if line.is_empty() { ">".to_string() } else { format!("> {line}") }).collect::<Vec<_>>().join("\n"),
        "rule" => "---".into(),
        _ if is_inline(node) => inline(std::slice::from_ref(node)),
        // Unknown: its children, as blocks or as a line of text.
        _ => {
            let inner = children(node);
            if !inner.is_empty() && inner.iter().all(is_inline) {
                inline(inner)
            } else {
                blocks(node.get("content").unwrap_or(&Value::Null), depth + 1)
            }
        }
    }
}

fn list(node: &Value, depth: usize, marker: impl Fn(usize) -> String) -> String {
    children(node)
        .iter()
        .enumerate()
        .map(|(at, entry)| {
            let marker = marker(at);
            let pad = " ".repeat(marker.chars().count());
            let text = block(entry, depth + 1);
            text.lines().enumerate().map(|(line_at, line)| if line_at == 0 { format!("{marker}{line}") } else if line.is_empty() { String::new() } else { format!("{pad}{line}") }).collect::<Vec<_>>().join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// A list item's blocks, one line apart so the list stays tight.
fn item(node: &Value, depth: usize) -> String {
    children(node).iter().map(|child| block(child, depth + 1)).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n")
}

/// Inline nodes as one run of text. Marks are left out: the text reads the same without them.
fn inline(nodes: &[Value]) -> String {
    let mut out = String::new();
    for node in nodes {
        let attrs = &node["attrs"];
        match kind(node) {
            "text" => out.push_str(node["text"].as_str().unwrap_or("")),
            "hardBreak" => out.push('\n'),
            "mention" => out.push_str(attrs["text"].as_str().unwrap_or("")),
            "inlineCard" => out.push_str(attrs["url"].as_str().unwrap_or("")),
            _ => match node["text"].as_str() {
                Some(text) => out.push_str(text),
                None => out.push_str(&inline(children(node))),
            },
        }
    }
    out
}

/// Convert Markdown into a valid Jira Cloud Atlassian Document Format (ADF v1)
/// document for issue descriptions and comments.
pub fn markdown_to_adf(markdown: &str) -> Value {
    let normalized = markdown.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.lines().collect();
    let mut content: Vec<Value> = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim();
        if trimmed.is_empty() {
            i += 1;
            continue;
        }
        // Fenced code block
        if let Some(rest) = trimmed.strip_prefix("```") {
            let lang = rest.trim();
            i += 1;
            let mut code_lines = Vec::new();
            while i < lines.len() && !lines[i].trim().starts_with("```") {
                code_lines.push(lines[i]);
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            let code_text = code_lines.join("\n");
            let mut node = json!({
                "type": "codeBlock",
                "content": if code_text.is_empty() { json!([]) } else { json!([{ "type": "text", "text": code_text }]) },
            });
            if !lang.is_empty() {
                node["attrs"] = json!({ "language": lang });
            }
            content.push(node);
            continue;
        }
        // Horizontal rule
        if trimmed.len() >= 3 && (trimmed.chars().all(|c| c == '-') || trimmed.chars().all(|c| c == '*')) {
            content.push(json!({ "type": "rule" }));
            i += 1;
            continue;
        }
        // Heading (# .. ######)
        let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hashes) && trimmed.as_bytes().get(hashes) == Some(&b' ') {
            let text = trimmed[hashes + 1..].trim();
            content.push(json!({
                "type": "heading",
                "attrs": { "level": hashes },
                "content": parse_adf_inline(text),
            }));
            i += 1;
            continue;
        }
        // Blockquote
        if trimmed.starts_with("> ") || trimmed == ">" {
            let mut quote_lines = Vec::new();
            while i < lines.len() {
                let qt = lines[i].trim();
                if let Some(after) = qt.strip_prefix("> ") {
                    quote_lines.push(after);
                    i += 1;
                } else if qt == ">" {
                    quote_lines.push("");
                    i += 1;
                } else {
                    break;
                }
            }
            let inner = markdown_to_adf(&quote_lines.join("\n"));
            let quote_content = inner["content"]
                .as_array()
                .filter(|arr| !arr.is_empty())
                .cloned()
                .unwrap_or_else(|| vec![json!({ "type": "paragraph", "content": [] })]);
            content.push(json!({
                "type": "blockquote",
                "content": quote_content,
            }));
            continue;
        }
        // Bullet list
        if trimmed.starts_with("- ") || trimmed.starts_with("* ") {
            let mut items = Vec::new();
            while i < lines.len() {
                let lt = lines[i].trim();
                if let Some(text) = lt.strip_prefix("- ").or_else(|| lt.strip_prefix("* ")) {
                    items.push(json!({
                        "type": "listItem",
                        "content": [{ "type": "paragraph", "content": parse_adf_inline(text) }],
                    }));
                    i += 1;
                } else {
                    break;
                }
            }
            content.push(json!({ "type": "bulletList", "content": items }));
            continue;
        }
        // Ordered list
        if strip_ordered_marker(trimmed).is_some() {
            let mut items = Vec::new();
            while i < lines.len() {
                if let Some(text) = strip_ordered_marker(lines[i].trim()) {
                    items.push(json!({
                        "type": "listItem",
                        "content": [{ "type": "paragraph", "content": parse_adf_inline(text) }],
                    }));
                    i += 1;
                } else {
                    break;
                }
            }
            content.push(json!({ "type": "orderedList", "content": items }));
            continue;
        }
        // Paragraph (collect consecutive plain lines)
        let mut para_lines = Vec::new();
        while i < lines.len() {
            let cur = lines[i].trim();
            let heading_hashes = cur.bytes().take_while(|&b| b == b'#').count();
            if cur.is_empty()
                || cur.starts_with("```")
                || cur == "---"
                || cur == "***"
                || cur == "___"
                || cur.starts_with("> ")
                || cur == ">"
                || cur.starts_with("- ")
                || cur.starts_with("* ")
                || strip_ordered_marker(cur).is_some()
                || ((1..=6).contains(&heading_hashes) && cur.as_bytes().get(heading_hashes) == Some(&b' '))
            {
                break;
            }
            para_lines.push(lines[i]);
            i += 1;
        }
        let mut nodes = Vec::new();
        for (idx, pline) in para_lines.iter().enumerate() {
            if idx > 0 {
                nodes.push(json!({ "type": "hardBreak" }));
            }
            nodes.extend(parse_adf_inline(pline));
        }
        if !nodes.is_empty() {
            content.push(json!({ "type": "paragraph", "content": nodes }));
        }
    }

    json!({
        "version": 1,
        "type": "doc",
        "content": content,
    })
}

fn strip_ordered_marker(line: &str) -> Option<&str> {
    let digits = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    let rest = &line[digits..];
    rest.strip_prefix(". ").or_else(|| rest.strip_prefix(") "))
}

fn parse_adf_inline(text: &str) -> Vec<Value> {
    let mut nodes: Vec<Value> = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut buf = String::new();

    let flush = |buf: &mut String, nodes: &mut Vec<Value>| {
        if !buf.is_empty() {
            nodes.push(json!({ "type": "text", "text": std::mem::take(buf) }));
        }
    };

    while i < bytes.len() {
        // Inline code `...`
        if bytes[i] == b'`' {
            if let Some(end) = text[i + 1..].find('`') {
                let inner = &text[i + 1..i + 1 + end];
                if !inner.is_empty() {
                    flush(&mut buf, &mut nodes);
                    nodes.push(json!({ "type": "text", "text": inner, "marks": [{ "type": "code" }] }));
                    i += end + 2;
                    continue;
                }
            }
        }
        // Bold **...**
        if text[i..].starts_with("**") {
            if let Some(end) = text[i + 2..].find("**") {
                let inner = &text[i + 2..i + 2 + end];
                if !inner.is_empty() {
                    flush(&mut buf, &mut nodes);
                    nodes.push(json!({ "type": "text", "text": inner, "marks": [{ "type": "strong" }] }));
                    i += end + 4;
                    continue;
                }
            }
        }
        // Markdown link [label](https://...)
        if bytes[i] == b'[' {
            if let Some(close_bracket) = text[i + 1..].find("](") {
                let label = &text[i + 1..i + 1 + close_bracket];
                let after = &text[i + 1 + close_bracket + 2..];
                if let Some(close_paren) = after.find(')') {
                    let href = &after[..close_paren];
                    if !label.is_empty() && (href.starts_with("https://") || href.starts_with("http://")) {
                        flush(&mut buf, &mut nodes);
                        nodes.push(json!({
                            "type": "text",
                            "text": label,
                            "marks": [{ "type": "link", "attrs": { "href": href } }],
                        }));
                        i += 1 + close_bracket + 2 + close_paren + 1;
                        continue;
                    }
                }
            }
        }
        let ch = text[i..].chars().next().unwrap();
        buf.push(ch);
        i += ch.len_utf8();
    }
    flush(&mut buf, &mut nodes);
    nodes
}

#[cfg(test)]
#[path = "jira_tests.rs"]
pub(crate) mod tests;
