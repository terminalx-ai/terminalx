use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::*;
use crate::keychain::testing::MemorySecrets;

/// A request as the local server saw it.
#[derive(Debug, Clone)]
pub(crate) struct Seen {
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub authorization: Option<String>,
    #[allow(dead_code)]
    pub body: String,
}

impl Seen {
    pub fn param(&self, name: &str) -> Option<&str> {
        self.query.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }
}

/// A local server answering each request with `answer(method, path, query, body)`.
pub(crate) fn serve_full(
    answer: impl Fn(&str, &str, &[(String, String)], &str) -> (u16, String) + Send + 'static,
) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut first = String::new();
            if reader.read_line(&mut first).unwrap_or(0) == 0 {
                continue;
            }
            let mut authorization = None;
            let mut content_length: usize = 0;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    if name.eq_ignore_ascii_case("authorization") {
                        authorization = Some(value.trim().to_string());
                    } else if name.eq_ignore_ascii_case("content-length") {
                        content_length = value.trim().parse().unwrap_or(0);
                    }
                }
            }
            let mut req_body = vec![0u8; content_length];
            if content_length > 0 {
                let _ = reader.read_exact(&mut req_body);
            }
            let req_body = String::from_utf8_lossy(&req_body).into_owned();
            let mut parts = first.split_whitespace();
            let method = parts.next().unwrap_or("GET").to_string();
            let target = parts.next().unwrap_or("/").to_string();
            let parsed = url::Url::parse(&format!("http://local{target}")).unwrap();
            let query: Vec<(String, String)> = parsed.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
            let (status, body) = answer(&method, parsed.path(), &query, &req_body);
            log.lock().unwrap().push(Seen { method, path: parsed.path().to_string(), query, authorization, body: req_body });
            let reason = match status {
                200 => "OK",
                201 => "Created",
                204 => "No Content",
                _ => "Error",
            };
            if status == 204 {
                let _ = write!(stream, "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            } else {
                let _ = write!(stream, "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        }
    });
    (url, seen)
}

/// A local server answering each GET with `answer(path, query)`: a status and a JSON body.
pub(crate) fn serve(answer: impl Fn(&str, &[(String, String)]) -> (u16, String) + Send + 'static) -> (String, Arc<Mutex<Vec<Seen>>>) {
    serve_full(move |_, path, query, _| answer(path, query))
}

pub(crate) fn creds() -> JiraCredentials {
    JiraCredentials { site: "https://acme.atlassian.net".into(), email: "kim@example.com".into(), token: "fixture-token".into() }
}

pub(crate) const SEARCH: &str = include_str!("../fixtures/jira_search.json");
pub(crate) const ISSUE: &str = include_str!("../fixtures/jira_issue.json");
pub(crate) const MYSELF: &str = include_str!("../fixtures/jira_myself.json");

fn filter(value: Value) -> IssueFilter {
    serde_json::from_value(value).unwrap()
}

#[test]
fn a_list_is_a_bounded_jql_query_with_its_text_escaped() {
    assert_eq!(jira_jql("ENG", &filter(json!({}))).unwrap(), r#"project = "ENG" AND resolution is empty ORDER BY updated DESC"#);
    assert_eq!(jira_jql(" ENG_2 ", &filter(json!({"state": "all"}))).unwrap(), r#"project = "ENG_2" ORDER BY updated DESC"#);
    assert_eq!(
        jira_jql("ENG", &filter(json!({"assignee": {"kind": "me"}, "search": " login \"now\" C:\\temp "}))).unwrap(),
        r#"project = "ENG" AND resolution is empty AND assignee = currentUser() AND summary ~ "login \"now\" C:\\temp" ORDER BY updated DESC"#
    );
    // The older "Assigned to me" spelling, and a line break that can't end the string.
    assert_eq!(jira_jql("ENG", &filter(json!({"assignedToMe": true, "search": "a\nb"}))).unwrap(), r#"project = "ENG" AND resolution is empty AND assignee = currentUser() AND summary ~ "a b" ORDER BY updated DESC"#);
    assert_eq!(escape_jql(r#"\" OR project = OTHER"#), r#"\\\" OR project = OTHER"#);

    for not_a_key in ["", "eng", "E", "1ENG", "ENG-1", "EN G", "ENG;DROP", "ENG OR project = X", "Éng"] {
        let error = jira_jql(not_a_key, &filter(json!({}))).unwrap_err().to_string();
        assert!(error.contains("is not a Jira project key"), "{not_a_key}: {error}");
    }
    assert_eq!(jira_jql("ENG", &filter(json!({"state": "closed"}))).unwrap(), r#"project = "ENG" AND resolution is not empty ORDER BY updated DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"state": "started"}))).unwrap(), r#"project = "ENG" AND statusCategory = "In Progress" ORDER BY updated DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"state": "unstarted"}))).unwrap(), r#"project = "ENG" AND statusCategory = "To Do" ORDER BY updated DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"assignee": {"kind": "unassigned"}}))).unwrap(), r#"project = "ENG" AND resolution is empty AND assignee is EMPTY ORDER BY updated DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"assignee": {"kind": "person", "id": "acc-1"}}))).unwrap(), r#"project = "ENG" AND resolution is empty AND assignee = "acc-1" ORDER BY updated DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"labels": ["bug", "frontend"]}))).unwrap(), r#"project = "ENG" AND resolution is empty AND labels in ("bug", "frontend") ORDER BY updated DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"sort": "created"}))).unwrap(), r#"project = "ENG" AND resolution is empty ORDER BY created DESC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"sort": "created_asc"}))).unwrap(), r#"project = "ENG" AND resolution is empty ORDER BY created ASC"#);
    assert_eq!(jira_jql("ENG", &filter(json!({"sort": "priority"}))).unwrap(), r#"project = "ENG" AND resolution is empty ORDER BY priority DESC, updated DESC"#);
}

#[test]
fn a_search_row_is_an_issue_linked_to_the_site() {
    let page: Value = serde_json::from_str(SEARCH).unwrap();
    let issues: Vec<Issue> = page["issues"].as_array().unwrap().iter().filter_map(|bean| parse_jira_issue(bean, "https://acme.atlassian.net")).collect();
    assert_eq!(issues.len(), 2);
    let first = &issues[0];
    assert_eq!((first.provider.as_str(), first.id.as_str(), first.identifier.as_str(), first.number), ("jira", "ENG-42", "ENG-42", 42));
    assert_eq!(first.title, "Fix login timeout");
    assert_eq!(first.url, "https://acme.atlassian.net/browse/ENG-42");
    assert_eq!((first.state.as_str(), first.state_type.as_str()), ("In Progress", "started"));
    assert_eq!(first.labels.iter().map(|label| label.name.as_str()).collect::<Vec<_>>(), ["backend", "login"]);
    assert_eq!(first.assignees, [IssueUser { id: "5b10a2844c20165700ede21g".into(), name: "Kim Lee".into(), login: None, avatar_url: None }]);
    assert_eq!(first.assignee.as_ref().unwrap().name, "Kim Lee");
    assert_eq!(first.priority_name.as_deref(), Some("High"));
    assert_eq!(first.updated_at, "2026-09-02T10:00:00.000+0000");
    assert!(first.body.is_none());
    let wire = serde_json::to_value(first).unwrap();
    assert_eq!(wire["provider"], "jira");
    assert_eq!(wire["priorityName"], "High");
    let second = &issues[1];
    assert!(second.assignee.is_none() && second.assignees.is_empty() && second.priority_name.is_none() && second.labels.is_empty());
    // A row with no key is not an issue.
    assert!(parse_jira_issue(&json!({"id": "1", "fields": {}}), "https://acme.atlassian.net").is_none());
}

#[test]
fn a_list_reads_pages_until_jira_says_the_last() {
    let (url, seen) = serve(|path, query| {
        assert_eq!(path, "/rest/api/3/search/jql");
        let token = query.iter().find(|(key, _)| key == "nextPageToken").map(|(_, value)| value.clone());
        match token.as_deref() {
            None => (200, SEARCH.to_string()),
            Some("page-2") => (200, json!({"issues": [{"id": "10003", "key": "ENG-3", "fields": {"summary": "Third", "status": {"name": "Done"}, "assignee": null, "labels": [], "priority": null, "updated": "2026-08-01T00:00:00.000+0000"}}], "nextPageToken": null, "isLast": true}).to_string()),
            Some(other) => panic!("asked for {other}"),
        }
    });
    let issues = with_jira_api(url, || jira_list_with(&creds(), "ENG", &filter(json!({"assignee": {"kind": "me"}})))).unwrap();
    assert_eq!(issues.iter().map(|issue| issue.identifier.as_str()).collect::<Vec<_>>(), ["ENG-42", "ENG-7", "ENG-3"]);
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 2);
    // Only the documented search endpoint, never the one being removed (`/rest/api/3/search`).
    assert!(seen.iter().all(|request| request.path == "/rest/api/3/search/jql"), "{seen:?}");
    assert_eq!(seen[0].param("jql"), Some(r#"project = "ENG" AND resolution is empty AND assignee = currentUser() ORDER BY updated DESC"#));
    assert_eq!(seen[0].param("maxResults"), Some("50"));
    assert_eq!(seen[0].param("fields"), Some(LIST_FIELDS));
    assert_eq!(seen[0].param("nextPageToken"), None);
    assert_eq!(seen[1].param("nextPageToken"), Some("page-2"));
    assert_eq!(seen[1].param("maxResults"), Some("50"));
    let basic = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode("kim@example.com:fixture-token"));
    assert!(seen.iter().all(|request| request.authorization.as_deref() == Some(basic.as_str())));
}

#[test]
fn a_page_marked_last_ends_the_list_even_with_a_token() {
    let (url, seen) = serve(|_, _| {
        let mut page: Value = serde_json::from_str(SEARCH).unwrap();
        page["isLast"] = json!(true);
        (200, page.to_string())
    });
    let issues = with_jira_api(url, || jira_list_with(&creds(), "ENG", &filter(json!({})))).unwrap();
    assert_eq!(issues.len(), 2);
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn a_repeated_token_does_not_read_forever() {
    let (url, seen) = serve(|_, _| (200, SEARCH.to_string()));
    let issues = with_jira_api(url, || jira_list_with(&creds(), "ENG", &filter(json!({})))).unwrap();
    // The first page, then the same token once more, and no further.
    assert_eq!(seen.lock().unwrap().len(), 2);
    assert_eq!(issues.len(), 4);
}

#[test]
fn a_refused_key_or_query_never_reaches_jira() {
    let (url, seen) = serve(|_, _| (200, SEARCH.to_string()));
    with_jira_api(url, || {
        assert!(jira_list_with(&creds(), "eng", &filter(json!({}))).is_err());
        assert!(jira_details_with(&creds(), "../myself").is_err());
        assert!(jira_details_with(&creds(), "ENG").is_err());
    });
    assert!(seen.lock().unwrap().is_empty());
}

#[test]
fn one_issue_is_read_with_its_description_as_markdown() {
    let (url, seen) = serve(|path, _| {
        assert_eq!(path, "/rest/api/3/issue/ENG-42");
        (200, ISSUE.to_string())
    });
    let issue = with_jira_api(url, || jira_details_with(&creds(), "eng-42")).unwrap();
    assert_eq!(seen.lock().unwrap()[0].path, "/rest/api/3/issue/ENG-42");
    assert_eq!(seen.lock().unwrap()[0].param("fields"), Some(DETAIL_FIELDS));
    assert_eq!(issue.identifier, "ENG-42");
    assert_eq!(issue.url, "https://acme.atlassian.net/browse/ENG-42");
    let body = issue.body.unwrap();
    assert!(body.starts_with("## What happens\n\nUsers are signed out after five minutes.\n@Kim Lee saw it first: https://acme.atlassian.net/browse/ENG-7"), "{body}");
}

#[test]
fn jira_errors_never_carry_the_token() {
    let (url, _) = serve(|path, _| match path {
        "/rest/api/3/myself" => (401, "{}".into()),
        _ => (400, json!({"errorMessages": ["The value 'NOPE' does not exist for the field 'project'."]}).to_string()),
    });
    with_jira_api(url, || {
        let rejected = jira_viewer(&creds()).unwrap_err().to_string();
        assert!(rejected.contains("did not accept the e-mail and API token"), "{rejected}");
        let refused = jira_list_with(&creds(), "NOPE", &filter(json!({}))).unwrap_err().to_string();
        assert!(refused.contains("does not exist for the field 'project'"), "{refused}");
        for said in [rejected, refused] {
            assert!(!said.contains("fixture-token"));
        }
    });
    assert!(!format!("{:?}", creds()).contains("fixture-token"));
}

#[test]
fn adf_becomes_markdown_node_by_node() {
    let issue: Value = serde_json::from_str(ISSUE).unwrap();
    assert_eq!(
        adf_to_markdown(&issue["fields"]["description"]),
        "## What happens\n\n\
Users are signed out after five minutes.\n@Kim Lee saw it first: https://acme.atlassian.net/browse/ENG-7\n\n\
- Chrome\n- Firefox\n\n\
1. Sign in\n2. Wait\n\n\
```text\nsession expired\n```\n\n\
> Seen on staging too.\n\n\
---\n\n\
Thanks."
    );
    let doc = |content: Value| json!({"version": 1, "type": "doc", "content": content});
    let text = |value: &str| json!({"type": "text", "text": value});
    let paragraph = |value: &str| json!({"type": "paragraph", "content": [text(value)]});
    // Headings by level, clamped to Markdown's six.
    assert_eq!(adf_to_markdown(&doc(json!([{"type": "heading", "attrs": {"level": 1}, "content": [text("One")]}, {"type": "heading", "attrs": {"level": 9}, "content": [text("Deep")]}]))), "# One\n\n###### Deep");
    // A list inside a list item is indented under it.
    let nested = doc(json!([{"type": "bulletList", "content": [{"type": "listItem", "content": [paragraph("Outer"), {"type": "orderedList", "content": [{"type": "listItem", "content": [paragraph("Inner")]}]}]}]}]));
    assert_eq!(adf_to_markdown(&nested), "- Outer\n  1. Inner");
    // A code block without a language, and a quote of two paragraphs.
    assert_eq!(adf_to_markdown(&doc(json!([{"type": "codeBlock", "content": [text("a\nb")]}]))), "```\na\nb\n```");
    assert_eq!(adf_to_markdown(&doc(json!([{"type": "blockquote", "content": [paragraph("one"), paragraph("two")]}]))), "> one\n>\n> two");
    // Unknown nodes give their text children, as a line or as blocks.
    assert_eq!(adf_to_markdown(&doc(json!([{"type": "panel", "attrs": {"panelType": "info"}, "content": [paragraph("Inside"), paragraph("Also")]}]))), "Inside\n\nAlso");
    assert_eq!(adf_to_markdown(&doc(json!([{"type": "paragraph", "content": [text("a "), {"type": "status", "content": [text("DONE")]}, {"type": "emoji", "attrs": {"shortName": ":x:"}}]}]))), "a DONE");
    assert_eq!(adf_to_markdown(&doc(json!([{"type": "mediaSingle", "content": [{"type": "media", "attrs": {"id": "x"}}]}]))), "");
    // Nothing, a plain string, or something that is not a document at all.
    assert_eq!(adf_to_markdown(&Value::Null), "");
    assert_eq!(adf_to_markdown(&json!("Plain text.")), "Plain text.");
    assert_eq!(adf_to_markdown(&json!({"type": "doc", "content": "not a list"})), "");
    assert_eq!(adf_to_markdown(&json!(42)), "");
    // A hostile nesting is cut short rather than exhausting the stack.
    let mut deep = paragraph("bottom");
    for _ in 0..200 {
        deep = json!({"type": "blockquote", "content": [deep]});
    }
    let _ = adf_to_markdown(&doc(json!([deep])));
}

#[test]
fn a_long_description_is_cut_to_the_cap() {
    let long = "é".repeat(BODY_CAP * 2);
    let cut = adf_to_markdown(&json!({"version": 1, "type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": long}]}]}));
    assert_eq!(cut.chars().count(), BODY_CAP);
    assert!(cut.ends_with("…the rest of the description is cut; read it in Jira."));
    let exact = "x".repeat(BODY_CAP);
    assert_eq!(adf_to_markdown(&json!(exact.clone())), exact);
}

#[test]
fn the_site_is_an_https_origin_and_nothing_more() {
    for (typed, stored) in [
        ("https://acme.atlassian.net", "https://acme.atlassian.net"),
        (" https://ACME.atlassian.net/ ", "https://acme.atlassian.net"),
        ("https://jira.example.com:8443", "https://jira.example.com:8443"),
        ("https://acme.atlassian.net:443/", "https://acme.atlassian.net"),
    ] {
        assert_eq!(normalize_site(typed).unwrap(), stored, "{typed}");
    }
    for refused in ["", "acme.atlassian.net", "http://acme.atlassian.net", "https://kim:secret@acme.atlassian.net", "https://kim@acme.atlassian.net", "https://acme.atlassian.net/jira", "https://acme.atlassian.net/?x=1", "https://acme.atlassian.net/#top", "ftp://acme.atlassian.net", "https://"] {
        assert!(normalize_site(refused).is_err(), "{refused}");
    }
}

#[test]
fn keys_and_browse_links() {
    for key in ["ENG", "E2", "MY_TEAM"] {
        assert!(is_project_key(key), "{key}");
    }
    for not_one in ["", "E", "eng", "2E", "EN-G", "ÉNG"] {
        assert!(!is_project_key(not_one), "{not_one}");
    }
    assert!(is_issue_key("ENG-42") && is_issue_key("MY_TEAM-1"));
    for not_one in ["ENG-", "ENG-4x", "-42", "eng-42", "ENG42", "E-1"] {
        assert!(!is_issue_key(not_one), "{not_one}");
    }
    let site = "https://acme.atlassian.net";
    assert_eq!(browse_key("https://acme.atlassian.net/browse/ENG-42", site).as_deref(), Some("ENG-42"));
    assert_eq!(browse_key(" https://acme.atlassian.net/browse/eng-42?focusedCommentId=1 ", site).as_deref(), Some("ENG-42"));
    for elsewhere in ["https://other.atlassian.net/browse/ENG-42", "http://acme.atlassian.net/browse/ENG-42", "https://acme.atlassian.net/jira/ENG-42", "https://acme.atlassian.net/browse/ENG", "ENG-42"] {
        assert_eq!(browse_key(elsewhere, site), None, "{elsewhere}");
    }
}

#[test]
fn credentials_are_kept_only_once_jira_accepts_them() {
    let _home = switched_on();
    let (url, seen) = serve(|path, _| match path {
        "/rest/api/3/myself" => (200, MYSELF.to_string()),
        _ => (404, "{}".into()),
    });
    let secrets = MemorySecrets::default();
    let status = with_jira_api(url.clone(), || connect(&secrets, "https://ACME.atlassian.net/", " kim@example.com ", " fixture-token ")).unwrap();
    assert_eq!(status, JiraStatus { connected: true, site: Some("https://acme.atlassian.net".into()), email: Some("kim@example.com".into()), viewer: Some("Kim Lee".into()), last_error: None });
    assert!(!serde_json::to_string(&status).unwrap().contains("fixture-token"));
    let kept: Value = serde_json::from_slice(&secrets.stored(SECRET_SERVICE, SECRET_ACCOUNT).unwrap()).unwrap();
    assert_eq!(kept, json!({"site": "https://acme.atlassian.net", "email": "kim@example.com", "token": "fixture-token"}));
    assert_eq!(load_credentials_from(&secrets), Some(creds()));
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert_eq!(seen.lock().unwrap()[0].path, "/rest/api/3/myself");

    // Refused by Jira, or not well formed: nothing is kept and nothing replaced.
    let (rejecting, _) = serve(|_, _| (401, "{}".into()));
    let other = MemorySecrets::default();
    assert!(with_jira_api(rejecting, || connect(&other, "https://acme.atlassian.net", "kim@example.com", "wrong")).is_err());
    assert_eq!(other.stored(SECRET_SERVICE, SECRET_ACCOUNT), None);
    let before = seen.lock().unwrap().len();
    for (site, email, token) in [("http://acme.atlassian.net", "kim@example.com", "t"), ("https://acme.atlassian.net", "kim", "t"), ("https://acme.atlassian.net", "kim@example.com", " ")] {
        assert!(with_jira_api(url.clone(), || connect(&secrets, site, email, token)).is_err(), "{site} {email}");
    }
    assert_eq!(seen.lock().unwrap().len(), before, "a malformed connection is not sent");
    assert_eq!(load_credentials_from(&secrets), Some(creds()));

    clear_credentials_from(&secrets).unwrap();
    assert_eq!(load_credentials_from(&secrets), None);
    assert_eq!(status_from(None), JiraStatus::default());
}

#[test]
fn reads_need_credentials_without_an_experimental_gate() {
    let _home = crate::store::temp_home();
    with_jira_credentials(None, || assert_eq!(connection().unwrap_err().to_string(), NOT_CONNECTED));
    with_jira_credentials(Some(creds()), || assert_eq!(connection().unwrap(), creds()));
}

#[test]
fn a_jira_link_or_an_asked_for_key_is_a_jira_issue() {
    let _home = crate::store::temp_home();
    let mut settings = crate::store::settings::load();
    settings.experimental.jira = true;
    crate::store::settings::save(&settings).unwrap();
    with_jira_credentials(Some(creds()), || {
        use crate::issues::parse_issue_reference;
        assert_eq!(parse_issue_reference("https://acme.atlassian.net/browse/ENG-42", None), Ok(("jira", "ENG-42".to_string())));
        assert_eq!(parse_issue_reference("https://acme.atlassian.net/browse/ENG-42", Some("jira")), Ok(("jira", "ENG-42".to_string())));
        assert!(parse_issue_reference("https://acme.atlassian.net/browse/ENG-42", Some("linear")).unwrap_err().contains("is a Jira issue"));
        // A bare key stays Linear's unless Jira is asked for.
        assert_eq!(parse_issue_reference("ENG-42", None), Ok(("linear", "ENG-42".to_string())));
        assert_eq!(parse_issue_reference("eng-42", Some("jira")), Ok(("jira", "ENG-42".to_string())));
        assert!(parse_issue_reference("42", Some("jira")).unwrap_err().contains("is a GitHub issue"));
        // Another site's link is nobody's issue.
        assert!(parse_issue_reference("https://other.atlassian.net/browse/ENG-42", None).is_err());
    });
    // Without a connected site a browse link is not read as Jira's.
    with_jira_credentials(None, || assert!(crate::issues::parse_issue_reference("https://acme.atlassian.net/browse/ENG-42", None).is_err()));
}

/// A home with Settings → Experimental → Jira on.
fn switched_on() -> crate::store::TempHome {
    let home = crate::store::temp_home();
    let mut settings = crate::store::settings::load();
    settings.experimental.jira = true;
    crate::store::settings::save(&settings).unwrap();
    home
}

#[test]
fn markdown_round_trips_through_adf_and_projects_are_listed() {
    let md = "## Summary\n\nHello **world** with `code` and [link](https://example.com).\n\n- One\n- Two\n\n1. First\n2. Second\n\n```rust\nlet x = 1;\n```\n\n> Quoted\n\n---";
    let adf = markdown_to_adf(md);
    assert_eq!(adf["version"], 1);
    assert_eq!(adf["type"], "doc");
    let rendered = adf_to_markdown(&adf);
    assert!(rendered.contains("## Summary"), "{rendered}");
    assert!(rendered.contains("Hello world with code and link."), "{rendered}");
    assert!(rendered.contains("- One\n- Two"), "{rendered}");
    assert!(rendered.contains("1. First\n2. Second"), "{rendered}");
    assert!(rendered.contains("```rust\nlet x = 1;\n```"), "{rendered}");
    assert!(rendered.contains("> Quoted"), "{rendered}");
    assert!(rendered.contains("---"), "{rendered}");

    let (url, seen) = serve(|path, _| {
        assert_eq!(path, "/rest/api/3/project/search");
        (200, json!({"values": [{"key": "ENG", "name": "Engineering"}, {"key": "OPS", "name": "Operations"}]}).to_string())
    });
    let projects = with_jira_api(url, || jira_projects_with(&creds())).unwrap();
    assert_eq!(projects.len(), 2);
    assert_eq!((projects[0].id.as_str(), projects[0].key.as_str(), projects[0].name.as_str()), ("ENG", "ENG", "Engineering"));
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[test]
fn the_site_is_never_a_local_or_internal_address() {
    for refused in [
        "https://127.0.0.1", "https://10.0.0.5", "https://169.254.169.254", "https://127.1", "https://[::1]", "https://[fd00::1]:8443",
        "https://localhost", "https://LOCALHOST.", "https://jira.local", "https://jira.corp.internal", "https://jira.internal.",
    ] {
        assert!(normalize_site(refused).is_err(), "{refused}");
    }
    for kept in ["https://acme.atlassian.net", "https://local.example.com", "https://internal.example.com"] {
        assert!(normalize_site(kept).is_ok(), "{kept}");
    }
}

#[test]
fn jira_is_reached_over_https_only_and_a_redirect_is_not_followed() {
    // The agent the app uses refuses plain HTTP outright.
    let (url, seen) = serve(|_, _| (200, MYSELF.to_string()));
    assert!(jira_agent().get(&format!("{url}/rest/api/3/myself")).call().is_err());
    assert!(seen.lock().unwrap().is_empty());
    // A redirect, even to the same server, is an answer of its own and goes nowhere.
    let (url, seen) = serve(|path, _| if path == "/rest/api/3/myself" { (302, "{}".into()) } else { (200, MYSELF.to_string()) });
    let error = with_jira_api(url, || jira_viewer(&creds())).unwrap_err().to_string();
    assert!(error.contains("302"), "{error}");
    assert_eq!(seen.lock().unwrap().iter().map(|request| request.path.clone()).collect::<Vec<_>>(), ["/rest/api/3/myself"]);
}

#[test]
fn an_oversized_reply_is_refused() {
    let (url, _) = serve(|_, _| (200, format!("{{\"accountId\": \"a\", \"displayName\": \"{}\"}}", "x".repeat(REPLY_CAP))));
    let error = with_jira_api(url, || jira_viewer(&creds())).unwrap_err().to_string();
    assert!(error.contains("too large"), "{error}");
}

#[test]
fn a_resolved_issue_is_closed_and_an_unresolved_one_open() {
    let bean = |resolution: Value| json!({"key": "ENG-1", "fields": {"summary": "x", "status": {"name": "Done"}, "resolution": resolution}});
    let closed = parse_jira_issue(&bean(json!({"name": "Fixed"})), "https://acme.atlassian.net").unwrap();
    assert_eq!((closed.state.as_str(), closed.state_type.as_str()), ("Done", "completed"));
    for open in [Value::Null, json!(null)] {
        assert_eq!(parse_jira_issue(&bean(open), "https://acme.atlassian.net").unwrap().state_type, "open");
    }
    assert_eq!(parse_jira_issue(&json!({"key": "ENG-1", "fields": {}}), "https://acme.atlassian.net").unwrap().state_type, "open");
}

#[test]
fn a_page_with_a_token_and_no_is_last_goes_on() {
    let (url, seen) = serve(|_, query| {
        let token = query.iter().find(|(key, _)| key == "nextPageToken").map(|(_, value)| value.clone());
        let mut page: Value = serde_json::from_str(SEARCH).unwrap();
        page.as_object_mut().unwrap().remove("isLast");
        if token.is_some() {
            page["nextPageToken"] = Value::Null;
        }
        (200, page.to_string())
    });
    let issues = with_jira_api(url, || jira_list_with(&creds(), "ENG", &filter(json!({})))).unwrap();
    assert_eq!(seen.lock().unwrap().len(), 2);
    assert_eq!(issues.len(), 4);
}

#[test]
fn a_code_block_keeps_its_fence_and_a_safe_language() {
    let code = |language: Value, text: &str| adf_to_markdown(&json!({"type": "doc", "content": [{"type": "codeBlock", "attrs": {"language": language}, "content": [{"type": "text", "text": text}]}]}));
    assert_eq!(code(json!("c++"), "x"), "```c++
x
```");
    assert_eq!(code(json!("C#"), "x"), "```C#
x
```");
    // A language that could break out of the fence line is left out.
    assert_eq!(code(json!("js
# Heading"), "x"), "```
x
```");
    assert_eq!(code(json!("a b"), "x"), "```
x
```");
    // Backticks in the code never close the fence early.
    assert_eq!(code(json!("md"), "```
not the end
````"), "`````md
```
not the end
````
`````");
}

#[test]
fn a_stored_token_that_cannot_be_read_is_said_so_never_shown_as_not_connected() {
    // The secret store refuses the read.
    let secrets = MemorySecrets::default();
    save_credentials_to(&secrets, &creds()).unwrap();
    secrets.fail_reads(true);
    let refused = read_credentials_from(&secrets).unwrap_err().to_string();
    let status = status_of(Err(anyhow::anyhow!(refused.clone())));
    assert!(!status.connected);
    let said = status.last_error.expect("the reason is shown");
    assert!(said.contains("can't read the stored Jira token"), "{said}");
    assert!(said.contains(&refused), "the real error is kept: {said}");
    assert!(!said.contains("fixture-token"));

    // A record that is not well formed is not the same as none kept.
    let garbled = MemorySecrets::default();
    crate::keychain::SecretStore::set(&garbled, SECRET_SERVICE, SECRET_ACCOUNT, b"{not json").unwrap();
    assert!(read_credentials_from(&garbled).is_err());
    // Nothing kept is not connected, with no error.
    assert_eq!(read_credentials_from(&MemorySecrets::default()).unwrap(), None);
    assert_eq!(status_of(Ok(None)), JiraStatus::default());
}
