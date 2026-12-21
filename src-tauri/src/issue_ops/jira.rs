//! Full Jira Cloud REST API v3 issue operations: details, comments,
//! workflow transitions, assignees, labels, priority, title/description edits,
//! issue creation, and picker metadata options.

use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};
use std::sync::Mutex;

use serde_json::{json, Value};

use super::{
    jira_error, CommentsPage, DescriptionEdit, IssueCapabilities, IssueComment, IssueCreate, IssueDetails,
    IssueOpError, IssueOpErrorKind, IssueOptions, IssueUser, LabelOption, OpResult, PriorityOption, Provider,
    StateChange, WorkflowState,
};
use crate::issues::jira::{
    self, adf_to_markdown, is_issue_key, is_project_key, markdown_to_adf, parse_jira_issue, parse_jira_user,
    status_category_to_workflow_type, JiraCredentials, DETAIL_FIELDS, ISSUE_PATH,
};

const COMMENTS_PAGE_SIZE: usize = 50;

type PriorityMapCache = HashMap<u64, Vec<(u8, String, String)>>;

static OPTIONS_CACHE: Mutex<Option<HashMap<(u64, String), IssueOptions>>> = Mutex::new(None);
static PRIORITY_MAP_CACHE: Mutex<Option<PriorityMapCache>> = Mutex::new(None);

fn creds_hash(creds: &JiraCredentials) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    creds.site.hash(&mut h);
    creds.email.hash(&mut h);
    creds.token.hash(&mut h);
    h.finish()
}

fn normalize_key(id: &str) -> OpResult<String> {
    let key = id.trim().to_ascii_uppercase();
    if !is_issue_key(&key) {
        return Err(IssueOpError::with_message(
            IssueOpErrorKind::Invalid,
            "Enter a Jira issue key such as ENG-42.",
        ));
    }
    Ok(key)
}

fn project_key_from_issue(key: &str) -> Option<String> {
    key.split_once('-').map(|(proj, _)| proj.to_string()).filter(|p| is_project_key(p))
}

fn validate_comment_id(comment_id: &str) -> OpResult<&str> {
    let cid = comment_id.trim();
    if cid.is_empty() || !cid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(IssueOpError::with_message(IssueOpErrorKind::Invalid, "Invalid Jira comment id."));
    }
    Ok(cid)
}

fn status_category_color(category: &str) -> &'static str {
    match category {
        "done" => "22c55e",
        "indeterminate" => "3b82f6",
        "new" => "94a3b8",
        _ => "94a3b8",
    }
}

fn priority_field_value(creds: &JiraCredentials, priority: u8) -> OpResult<Value> {
    let entries = fetch_jira_priorities(creds, false);
    if let Some((_, pid, _)) = entries.iter().find(|(v, _, _)| *v == priority) {
        return Ok(json!({ "id": pid }));
    }
    let name = match priority {
        1 => "Highest",
        2 => "High",
        3 => "Medium",
        4 => "Low",
        _ => {
            return Err(IssueOpError::with_message(
                IssueOpErrorKind::Invalid,
                "Jira issues require a priority level (1-4).",
            ))
        }
    };
    Ok(json!({ "name": name }))
}

/// Map Jira priority name to TerminalX's 0..=4 scale (1 = highest/urgent, 2 = high, 3 = medium, 4 = low).
pub fn jira_priority_to_u8(name: Option<&str>) -> Option<u8> {
    let lower = name?.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("highest") || lower.contains("urgent") || lower.contains("blocker") || lower.contains("critical") || lower == "p0" {
        Some(1)
    } else if lower.contains("high") || lower.contains("major") || lower == "p1" {
        Some(2)
    } else if lower.contains("medium") || lower.contains("normal") || lower == "p2" {
        Some(3)
    } else if lower.contains("low") || lower.contains("minor") || lower.contains("trivial") || lower == "p3" || lower == "p4" {
        Some(4)
    } else {
        Some(3)
    }
}

fn fetch_jira_priorities(creds: &JiraCredentials, refresh: bool) -> Vec<(u8, String, String)> {
    let key = creds_hash(creds);
    if !refresh {
        if let Ok(guard) = PRIORITY_MAP_CACHE.lock() {
            if let Some(cached) = guard.as_ref().and_then(|m| m.get(&key)) {
                return cached.clone();
            }
        }
    }
    let raw = jira::get(creds, "/rest/api/3/priority", &[]).ok();
    let entries: Vec<(u8, String, String)> = raw
        .as_ref()
        .and_then(Value::as_array)
        .map(|arr| {
            let mut seen_values: BTreeMap<u8, (String, String)> = BTreeMap::new();
            for (idx, item) in arr.iter().enumerate() {
                let Some(id) = item["id"].as_str().filter(|s| !s.is_empty()) else { continue };
                let Some(name) = item["name"].as_str().filter(|s| !s.is_empty()) else { continue };
                let value = jira_priority_to_u8(Some(name)).unwrap_or(((idx + 1).min(4)) as u8);
                seen_values.entry(value).or_insert_with(|| (id.to_string(), name.to_string()));
            }
            seen_values.into_iter().map(|(v, (id, name))| (v, id, name)).collect()
        })
        .unwrap_or_default();
    if !entries.is_empty() {
        if let Ok(mut guard) = PRIORITY_MAP_CACHE.lock() {
            guard.get_or_insert_with(HashMap::new).insert(key, entries.clone());
        }
    }
    entries
}

fn priority_options_for(creds: &JiraCredentials, refresh: bool) -> Vec<PriorityOption> {
    let entries = fetch_jira_priorities(creds, refresh);
    if entries.is_empty() {
        return vec![
            PriorityOption { value: 1, label: "Highest".into() },
            PriorityOption { value: 2, label: "High".into() },
            PriorityOption { value: 3, label: "Medium".into() },
            PriorityOption { value: 4, label: "Low".into() },
        ];
    }
    entries.into_iter().map(|(value, _id, label)| PriorityOption { value, label }).collect()
}

pub fn parse_details(bean: &Value, site: &str) -> Option<IssueDetails> {
    let mut issue = parse_jira_issue(bean, site)?;
    let fields = &bean["fields"];
    let description = adf_to_markdown(&fields["description"]);
    issue.body = Some(description.clone());
    let state_id = fields["status"]["id"].as_str().filter(|s| !s.is_empty()).map(String::from);
    let category = fields["status"]["statusCategory"]["key"].as_str().unwrap_or("");
    let state_color = (!category.is_empty()).then(|| status_category_color(category).to_string());
    let priority = jira_priority_to_u8(issue.priority_name.as_deref());
    let author = parse_jira_user(&fields["reporter"]).or_else(|| parse_jira_user(&fields["creator"]));
    let created_at = fields["created"].as_str().unwrap_or("").to_string();
    Some(IssueDetails {
        issue,
        description,
        state_id,
        state_color,
        close_reason: None,
        priority,
        author,
        created_at,
        repo: None,
        capabilities: IssueCapabilities::of(Provider::Jira),
    })
}

pub fn details(creds: &JiraCredentials, id: &str) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    let bean = jira::get(creds, &format!("{ISSUE_PATH}{key}"), &[("fields", DETAIL_FIELDS)]).map_err(|e| jira_error(&e))?;
    parse_details(&bean, &creds.site).ok_or_else(|| IssueOpError::new(IssueOpErrorKind::NotFound, Provider::Jira))
}

fn parse_comment(node: &Value, site: &str, key: &str, viewer_account_id: Option<&str>) -> Option<IssueComment> {
    let id = node["id"].as_str().filter(|s| !s.is_empty())?;
    let author = parse_jira_user(&node["author"]);
    let body = adf_to_markdown(&node["body"]);
    let created_at = node["created"].as_str().unwrap_or("").to_string();
    let updated = node["updated"].as_str().filter(|s| !s.is_empty()).map(String::from);
    let edited_at = updated.filter(|u| u != &created_at);
    let is_mine = viewer_account_id.is_some_and(|me| author.as_ref().is_some_and(|a| a.id == me));
    let url = Some(format!(
        "{}/browse/{key}?focusedCommentId={id}",
        site.trim_end_matches('/'),
    ));
    Some(IssueComment {
        id: id.into(),
        author,
        body,
        created_at,
        edited_at,
        url,
        viewer_can_edit: is_mine,
        viewer_can_delete: is_mine,
    })
}

pub fn comments(creds: &JiraCredentials, id: &str, cursor: Option<&str>) -> OpResult<CommentsPage> {
    let key = normalize_key(id)?;
    let start_at: usize = cursor.and_then(|c| c.parse().ok()).unwrap_or(0);
    let start_str = start_at.to_string();
    let max_str = COMMENTS_PAGE_SIZE.to_string();
    let reply = jira::get(
        creds,
        &format!("{ISSUE_PATH}{key}/comment"),
        &[("startAt", &start_str), ("maxResults", &max_str), ("orderBy", "created")],
    )
    .map_err(|e| jira_error(&e))?;
    let viewer_id = jira::jira_viewer(creds).ok().map(|v| v.account_id);
    let list: Vec<IssueComment> = reply["comments"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|node| parse_comment(node, &creds.site, &key, viewer_id.as_deref())).collect())
        .unwrap_or_default();
    let total = reply["total"].as_u64().unwrap_or(0) as usize;
    let next_start = start_at + list.len();
    let next_cursor = (!list.is_empty() && next_start < total).then(|| next_start.to_string());
    Ok(CommentsPage { comments: list, next_cursor })
}

pub fn comment_add(creds: &JiraCredentials, id: &str, body: &str) -> OpResult<IssueComment> {
    let key = normalize_key(id)?;
    if body.trim().is_empty() {
        return Err(IssueOpError::with_message(IssueOpErrorKind::Invalid, "Comment cannot be empty."));
    }
    let created = jira::post(creds, &format!("{ISSUE_PATH}{key}/comment"), json!({ "body": markdown_to_adf(body) }))
        .map_err(|e| jira_error(&e))?;
    let viewer_id = jira::jira_viewer(creds).ok().map(|v| v.account_id);
    parse_comment(&created, &creds.site, &key, viewer_id.as_deref())
        .ok_or_else(|| IssueOpError::new(IssueOpErrorKind::Other, Provider::Jira))
}

pub fn comment_edit(creds: &JiraCredentials, id: &str, comment_id: &str, body: &str) -> OpResult<IssueComment> {
    let key = normalize_key(id)?;
    let cid = validate_comment_id(comment_id)?;
    if body.trim().is_empty() {
        return Err(IssueOpError::with_message(IssueOpErrorKind::Invalid, "Comment cannot be empty."));
    }
    let updated = jira::put(creds, &format!("{ISSUE_PATH}{key}/comment/{cid}"), json!({ "body": markdown_to_adf(body) }))
        .map_err(|e| jira_error(&e))?;
    let viewer_id = jira::jira_viewer(creds).ok().map(|v| v.account_id);
    parse_comment(&updated, &creds.site, &key, viewer_id.as_deref())
        .ok_or_else(|| IssueOpError::new(IssueOpErrorKind::Other, Provider::Jira))
}

pub fn comment_delete(creds: &JiraCredentials, id: &str, comment_id: &str) -> OpResult<()> {
    let key = normalize_key(id)?;
    let cid = validate_comment_id(comment_id)?;
    jira::delete(creds, &format!("{ISSUE_PATH}{key}/comment/{cid}")).map_err(|e| jira_error(&e))?;
    Ok(())
}

fn states_from_transitions(creds: &JiraCredentials, key: &str) -> OpResult<Vec<WorkflowState>> {
    let mut states: Vec<WorkflowState> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let reply = jira::get(creds, &format!("{ISSUE_PATH}{key}/transitions"), &[]).map_err(|e| jira_error(&e))?;
    if let Some(arr) = reply["transitions"].as_array() {
        for (idx, tr) in arr.iter().enumerate() {
            let to = &tr["to"];
            let Some(to_id) = to["id"].as_str().filter(|s| !s.is_empty()) else { continue };
            let Some(name) = to["name"].as_str().filter(|s| !s.is_empty()) else { continue };
            if !seen.insert(to_id.to_string()) {
                continue;
            }
            let cat = to["statusCategory"]["key"].as_str().unwrap_or("");
            states.push(WorkflowState {
                id: to_id.into(),
                name: name.into(),
                state_type: status_category_to_workflow_type(cat).into(),
                color: status_category_color(cat).into(),
                position: idx as f64,
            });
        }
    }
    // Ensure the issue's current status is included so pickers show the active selection.
    if let Ok(cur) = jira::get(creds, &format!("{ISSUE_PATH}{key}"), &[("fields", "status")]) {
        let st = &cur["fields"]["status"];
        if let (Some(sid), Some(name)) = (st["id"].as_str().filter(|s| !s.is_empty()), st["name"].as_str().filter(|s| !s.is_empty())) {
            if seen.insert(sid.to_string()) {
                let cat = st["statusCategory"]["key"].as_str().unwrap_or("");
                states.insert(
                    0,
                    WorkflowState {
                        id: sid.into(),
                        name: name.into(),
                        state_type: status_category_to_workflow_type(cat).into(),
                        color: status_category_color(cat).into(),
                        position: -1.0,
                    },
                );
            }
        }
    }
    Ok(states)
}

fn states_from_project(creds: &JiraCredentials, project_key: &str) -> OpResult<Vec<WorkflowState>> {
    let mut states: Vec<WorkflowState> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    let reply = jira::get(creds, &format!("/rest/api/3/project/{project_key}/statuses"), &[]).map_err(|e| jira_error(&e))?;
    if let Some(types) = reply.as_array() {
        for issue_type in types {
            if let Some(arr) = issue_type["statuses"].as_array() {
                for st in arr {
                    let Some(sid) = st["id"].as_str().filter(|s| !s.is_empty()) else { continue };
                    let Some(name) = st["name"].as_str().filter(|s| !s.is_empty()) else { continue };
                    if !seen.insert(sid.to_string()) {
                        continue;
                    }
                    let cat = st["statusCategory"]["key"].as_str().unwrap_or("");
                    states.push(WorkflowState {
                        id: sid.into(),
                        name: name.into(),
                        state_type: status_category_to_workflow_type(cat).into(),
                        color: status_category_color(cat).into(),
                        position: states.len() as f64,
                    });
                }
            }
        }
    }
    Ok(states)
}

pub fn options(creds: &JiraCredentials, id: Option<&str>, team_id: Option<&str>, refresh: bool) -> OpResult<IssueOptions> {
    let issue_key = id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_ascii_uppercase);
    let project_key = team_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_uppercase)
        .filter(|s| is_project_key(s))
        .or_else(|| issue_key.as_deref().and_then(project_key_from_issue));

    let cache_scope = issue_key.clone().or_else(|| project_key.clone()).unwrap_or_else(|| "site".into());
    let cache_key = (creds_hash(creds), cache_scope);
    if !refresh {
        if let Ok(guard) = OPTIONS_CACHE.lock() {
            if let Some(cached) = guard.as_ref().and_then(|m| m.get(&cache_key)) {
                return Ok(cached.clone());
            }
        }
    }

    let states = if let Some(ref key) = issue_key {
        if is_issue_key(key) {
            states_from_transitions(creds, key)?
        } else {
            return Err(IssueOpError::with_message(IssueOpErrorKind::Invalid, "Invalid Jira issue key."));
        }
    } else if let Some(ref proj) = project_key {
        states_from_project(creds, proj)?
    } else {
        Vec::new()
    };

    let members_res = if let Some(ref key) = issue_key {
        Some(jira::get(creds, "/rest/api/3/user/assignable/search", &[("issueKey", key.as_str()), ("maxResults", "50")]))
    } else {
        project_key
            .as_ref()
            .map(|proj| jira::get(creds, "/rest/api/3/user/assignable/search", &[("project", proj.as_str()), ("maxResults", "50")]))
    };
    let members_ok = members_res.as_ref().is_none_or(Result::is_ok);
    let members: Vec<IssueUser> = members_res
        .and_then(Result::ok)
        .as_ref()
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(parse_jira_user).collect())
        .unwrap_or_default();

    let labels_res = jira::get(creds, "/rest/api/3/label", &[("maxResults", "100")]);
    let labels_ok = labels_res.is_ok();
    let labels: Vec<LabelOption> = labels_res
        .ok()
        .and_then(|val| {
            val["values"].as_array().map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|name| !name.is_empty())
                    .map(|name| LabelOption {
                        id: name.into(),
                        name: name.into(),
                        color: "6b7280".into(),
                        description: None,
                        group: None,
                        group_id: None,
                        is_group: false,
                    })
                    .collect()
            })
        })
        .unwrap_or_default();

    let priorities = priority_options_for(creds, refresh);

    let result = IssueOptions {
        provider: Provider::Jira,
        states,
        close_reasons: Vec::new(),
        members,
        labels,
        priorities,
        capabilities: IssueCapabilities::of(Provider::Jira),
    };
    // Only cache when auxiliary reads also succeeded, avoiding cache poisoning on transient failures.
    if members_ok && labels_ok {
        if let Ok(mut guard) = OPTIONS_CACHE.lock() {
            guard.get_or_insert_with(HashMap::new).insert(cache_key, result.clone());
        }
    }
    Ok(result)
}

pub fn set_state(creds: &JiraCredentials, id: &str, change: &StateChange) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    let transitions_reply = jira::get(creds, &format!("{ISSUE_PATH}{key}/transitions"), &[]).map_err(|e| jira_error(&e))?;
    let transitions = transitions_reply["transitions"].as_array().map(Vec::as_slice).unwrap_or_default();

    let chosen_id = match change {
        StateChange::WorkflowState { state_id } => {
            let wanted = state_id.trim();
            transitions
                .iter()
                .find(|tr| {
                    tr["to"]["id"].as_str() == Some(wanted)
                        || tr["id"].as_str() == Some(wanted)
                        || tr["to"]["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(wanted))
                })
                .and_then(|tr| tr["id"].as_str())
                .map(String::from)
        }
        StateChange::Close { .. } => transitions
            .iter()
            .find(|tr| tr["to"]["statusCategory"]["key"].as_str() == Some("done"))
            .and_then(|tr| tr["id"].as_str())
            .map(String::from),
        StateChange::Reopen => transitions
            .iter()
            .find(|tr| tr["to"]["statusCategory"]["key"].as_str().is_some_and(|k| k != "done"))
            .and_then(|tr| tr["id"].as_str())
            .map(String::from),
    };

    let Some(transition_id) = chosen_id else {
        return Err(IssueOpError::with_message(
            IssueOpErrorKind::Invalid,
            "No Jira workflow transition is available for that status.",
        ));
    };

    jira::post(creds, &format!("{ISSUE_PATH}{key}/transitions"), json!({ "transition": { "id": transition_id } }))
        .map_err(|e| jira_error(&e))?;
    // Clear cached options for this issue since legal transitions change after moving status.
    if let Ok(mut guard) = OPTIONS_CACHE.lock() {
        if let Some(map) = guard.as_mut() {
            map.remove(&(creds_hash(creds), key.clone()));
        }
    }
    details(creds, &key)
}

pub fn set_assignees(creds: &JiraCredentials, id: &str, assignees: &[String]) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    let account_id = assignees.first().map(|s| s.trim()).filter(|s| !s.is_empty());
    let body = match account_id {
        Some(aid) => json!({ "accountId": aid }),
        None => json!({ "accountId": Value::Null }),
    };
    jira::put(creds, &format!("{ISSUE_PATH}{key}/assignee"), body).map_err(|e| jira_error(&e))?;
    details(creds, &key)
}

pub fn set_labels(creds: &JiraCredentials, id: &str, labels: &[String]) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    let clean: Vec<String> = labels
        .iter()
        .map(|l| l.trim().replace(' ', "-"))
        .filter(|l| !l.is_empty())
        .collect();
    jira::put(creds, &format!("{ISSUE_PATH}{key}"), json!({ "fields": { "labels": clean } })).map_err(|e| jira_error(&e))?;
    details(creds, &key)
}

pub fn set_priority(creds: &JiraCredentials, id: &str, priority: u8) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    let field_val = priority_field_value(creds, priority)?;
    jira::put(creds, &format!("{ISSUE_PATH}{key}"), json!({ "fields": { "priority": field_val } })).map_err(|e| jira_error(&e))?;
    details(creds, &key)
}

pub fn set_title(creds: &JiraCredentials, id: &str, title: &str) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Err(IssueOpError::with_message(IssueOpErrorKind::Invalid, "Title cannot be empty."));
    }
    jira::put(creds, &format!("{ISSUE_PATH}{key}"), json!({ "fields": { "summary": trimmed } })).map_err(|e| jira_error(&e))?;
    details(creds, &key)
}

fn description_conflicts(current: &IssueDetails, edit: &DescriptionEdit) -> bool {
    let normal = |text: &str| text.replace("\r\n", "\n").trim_end().to_string();
    match (edit.expected_description.as_deref(), edit.expected_updated_at.as_deref()) {
        (Some(expected), _) => normal(&current.description) != normal(expected),
        (None, Some(expected)) if !expected.trim().is_empty() => super::linear::changed_since(&current.issue.updated_at, expected),
        (None, _) => false,
    }
}

pub fn set_description(creds: &JiraCredentials, id: &str, edit: &DescriptionEdit) -> OpResult<IssueDetails> {
    let key = normalize_key(id)?;
    if edit.expected_updated_at.is_some() || edit.expected_description.is_some() {
        let current = details(creds, &key)?;
        if description_conflicts(&current, edit) {
            return Err(IssueOpError::new(IssueOpErrorKind::Conflict, Provider::Jira));
        }
    }
    jira::put(
        creds,
        &format!("{ISSUE_PATH}{key}"),
        json!({ "fields": { "description": markdown_to_adf(&edit.description) } }),
    )
    .map_err(|e| jira_error(&e))?;
    details(creds, &key)
}

fn default_issue_type_id(creds: &JiraCredentials, project_key: &str) -> OpResult<Value> {
    let project = jira::get(creds, &format!("/rest/api/3/project/{project_key}"), &[]).map_err(|e| jira_error(&e))?;
    if let Some(types) = project["issueTypes"].as_array() {
        let non_subtask: Vec<&Value> = types
            .iter()
            .filter(|t| !t["subtask"].as_bool().unwrap_or(false))
            .collect();
        let preferred = non_subtask
            .iter()
            .find(|t| t["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case("Task")))
            .or_else(|| non_subtask.first());
        if let Some(chosen) = preferred {
            if let Some(id) = chosen["id"].as_str().filter(|s| !s.is_empty()) {
                return Ok(json!({ "id": id }));
            }
            if let Some(name) = chosen["name"].as_str().filter(|s| !s.is_empty()) {
                return Ok(json!({ "name": name }));
            }
        }
    }
    Ok(json!({ "name": "Task" }))
}

pub fn create(creds: &JiraCredentials, input: &IssueCreate) -> OpResult<IssueDetails> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err(IssueOpError::with_message(IssueOpErrorKind::Invalid, "Title cannot be empty."));
    }
    let project_key = input
        .team_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_uppercase)
        .ok_or_else(|| IssueOpError::with_message(IssueOpErrorKind::Invalid, "Choose a Jira project key."))?;
    if !is_project_key(&project_key) {
        return Err(IssueOpError::with_message(
            IssueOpErrorKind::Invalid,
            "Enter a valid Jira project key such as ENG.",
        ));
    }

    let issuetype = default_issue_type_id(creds, &project_key)?;
    let mut fields = serde_json::Map::new();
    fields.insert("project".into(), json!({ "key": project_key }));
    fields.insert("issuetype".into(), issuetype);
    fields.insert("summary".into(), json!(title));
    if !input.description.trim().is_empty() {
        fields.insert("description".into(), markdown_to_adf(&input.description));
    }
    if let Some(assignee) = input.assignees.first().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        fields.insert("assignee".into(), json!({ "accountId": assignee }));
    }
    let labels: Vec<String> = input
        .labels
        .iter()
        .map(|l| l.trim().replace(' ', "-"))
        .filter(|l| !l.is_empty())
        .collect();
    if !labels.is_empty() {
        fields.insert("labels".into(), json!(labels));
    }
    if let Some(priority) = input.priority.filter(|&p| (1..=4).contains(&p)) {
        fields.insert("priority".into(), priority_field_value(creds, priority)?);
    }

    let created = jira::post(creds, "/rest/api/3/issue", json!({ "fields": fields })).map_err(|e| jira_error(&e))?;
    let key = created["key"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| IssueOpError::new(IssueOpErrorKind::Other, Provider::Jira))?
        .to_string();

    if let Some(state_id) = input.state_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        // Best-effort transition if requested status differs from Jira's initial status.
        if let Ok(moved) = set_state(creds, &key, &StateChange::WorkflowState { state_id: state_id.to_string() }) {
            return Ok(moved);
        }
    }
    details(creds, &key)
}
