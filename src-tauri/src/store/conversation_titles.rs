//! Stable conversation titles, derived locally from each tab's first request.

use std::borrow::Cow;
use std::path::Path;
use std::sync::LazyLock;

use anyhow::Result;
use regex::Regex;
use serde_json::Value;

use super::index::{self, SessionEntry, TabEntry};

const MAX_SCAN: u64 = 1024 * 1024;
const MAX_TITLE_CHARS: usize = 48;
const MAX_TITLE_WORDS: usize = 8;

fn unnamed(tab: &TabEntry) -> bool {
    tab.title
        .as_deref()
        .is_none_or(|title| title.trim().is_empty())
}

/// First line of a provider-switch handoff; keep in step with
/// `CONTINUATION_HEADER` in packages/portable/src/continuation.ts.
const CONTINUATION_HEADER: &str = "Continue work from the prior TerminalX conversation using the context below.";
const CONTINUATION_METADATA: &str = "Source metadata (historical data):\n\n";

/// A handoff is named after the conversation it continues, which its metadata
/// block carries, never after its fixed first line or its historical context.
fn continuation_title(text: &str) -> Option<String> {
    let text = text.replace("\r\n", "\n");
    let rest = text.trim().strip_prefix(CONTINUATION_HEADER)?;
    let named = || -> Option<String> {
        let block = &rest[rest.find(CONTINUATION_METADATA)? + CONTINUATION_METADATA.len()..];
        let fence_len = block.bytes().take_while(|&byte| byte == b'`').count();
        let body = block.get(fence_len..)?.strip_prefix("text\n").filter(|_| fence_len >= 3)?;
        let end = body.find(&format!("\n{}", &block[..fence_len]))?;
        let meta: Value = serde_json::from_str(&body[..end]).ok()?;
        meta["conversation"].as_str().map(str::trim).filter(|title| !title.is_empty()).map(str::to_string)
    };
    Some(named().unwrap_or_else(|| "Continued conversation".to_string()))
}

/// Only naming uses the command's arguments. Keep the submitted prompt intact
/// for the agent and transcript. Match the command syntax in sessionNames.ts.
pub(crate) fn title_request(request: &str) -> Cow<'_, str> {
    let text = crate::session_names::body(request);
    if let Some(title) = continuation_title(text) {
        return Cow::Owned(title);
    }
    Cow::Borrowed(command_or_swarm_request(request, text))
}

fn command_or_swarm_request<'a>(request: &'a str, text: &'a str) -> &'a str {
    if let Some(input) = text.strip_prefix('/') {
        static COMMAND: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*(?:\s+|$)").unwrap()
        });
        if let Some(command) = COMMAND.find(input) {
            let args = &input[command.end()..];
            return if args.is_empty() { input } else { args };
        }
    }
    // A local /swarm is expanded by buildSwarmCoordinatorPrompt before it is logged.
    if !text.starts_with("You are `@coordinator` for swarm `") {
        return request;
    }
    let Some((_, goal)) = text.split_once("\n\nGoal: ") else {
        return request;
    };
    let Some((goal, _)) = goal.split_once("\n\nCoordinator policy:") else {
        return request;
    };
    goal.split_once("\n\nLaunch configuration:").map_or(goal, |(goal, _)| goal).trim()
}

/// Provisional title for sessions created outside the desktop composer.
/// Uses [`request_title`] so attribution envelopes and conversational fillers
/// are stripped and titles break at whole words instead of slicing mid-word.
pub(crate) fn initial_title(prompt: &str) -> Option<String> {
    request_title(prompt).or_else(|| {
        title_request(prompt)
            .trim()
            .lines()
            .next()
            .map(|line| line.chars().take(60).collect())
    })
}

/// A short excerpt, not an extra model request. Keep the user's own task words.
pub(crate) fn request_title(request: &str) -> Option<String> {
    let named = title_request(request);
    let mut request = named.trim();
    if let Some(attributed) = request.strip_prefix("[TerminalX Effective User v1] ") {
        if let Some((envelope, text)) = attributed.split_once('\n') {
            if serde_json::from_str::<Value>(envelope)
                .ok()
                .is_some_and(|value| {
                    value["authority"] == "host"
                        && value["userId"].as_str().is_some_and(|id| !id.is_empty())
                })
            {
                request = text.trim();
            }
        }
    }
    let line = request.lines().find(|line| !line.trim().is_empty())?.trim();
    let line = line.trim_start_matches(['#', '*', '-', ' ']);
    static ISSUE_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^work on (?:GitHub|Linear) (?:issue|pull request) [^:]+:\s*").unwrap()
    });
    static REQUEST_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:hey|hi|hello|ok|okay|so|well|um|uh|actually|basically|please|can you|could you|would you|i think|i believe|i want you to|i need you to|i'd like you to|help me|we need to|we should|let's|lets|go ahead and|make sure to|make sure)(?:[,:;\s]+|$))+").unwrap()
    });
    let line = ISSUE_PREFIX.replace(line, "");
    let line = REQUEST_PREFIX.replace(&line, "");
    let mut title = String::new();
    for word in line.split_whitespace().take(MAX_TITLE_WORDS) {
        if !title.is_empty() && title.chars().count() + 1 + word.chars().count() > MAX_TITLE_CHARS {
            break;
        }
        if !title.is_empty() {
            title.push(' ');
        }
        title.push_str(word);
        if word.ends_with(['.', '?', '!']) {
            break;
        }
    }
    let title = title.trim_end_matches(['.', '?', '!', ':', ',', ';']);
    let mut chars = title.chars();
    let first = chars.next()?;
    let title = first.to_uppercase().chain(chars).collect::<String>();
    if title.chars().count() > MAX_TITLE_CHARS {
        Some(
            title
                .chars()
                .take(MAX_TITLE_CHARS - 1)
                .chain(['…'])
                .collect(),
        )
    } else {
        Some(title)
    }
}

fn is_bot_envelope(payload: &Value) -> bool {
    if payload.get("bot").is_some_and(|value| !value.is_null()) {
        return true;
    }
    payload["author"]["userId"]
        .as_str()
        .is_some_and(|id| id == "terminalx" || id.starts_with("bot:"))
}

fn skip_tab_naming(session: &SessionEntry) -> bool {
    session.tabs.len() == 1 && crate::bots::chat::keeps_own_title(session)
}

/// Read forwards: later requests and subagent prompts must never rename a tab.
///
/// A tab's log holds every conversation the tab has held (#437), each after
/// its own marker, and the name is the first request of the one it holds
/// now: `conversation` is that one's marker, absent for the conversation the
/// tab began with. That conversation may start anywhere in the log, so one
/// that is not the first is looked for through all of it.
fn read_title(path: &Path, conversation: Option<&str>) -> Option<String> {
    find_request(path, conversation, |payload| {
        if is_bot_envelope(payload) {
            return None;
        }
        payload["text"].as_str().and_then(request_title)
    })
}

/// The first request of a session's first tab, in full, for what reads it on
/// this machine (an issue it names links the session to it, #441). It is
/// never sent anywhere.
pub fn first_request(session: &SessionEntry) -> Option<String> {
    let tab = session.tabs.first()?;
    let root = super::root().ok()?;
    let path = super::log_path_for_tab(&root, &session.id, tab).ok()?;
    find_request(&path, tab.follow.conversation.as_deref(), |payload| {
        payload["text"].as_str().filter(|text| !text.trim().is_empty()).map(str::to_string)
    })
}

/// The first human request of a session's first tab, skipping bot/TerminalX
/// envelopes, for automatic session titling (PRO-585).
pub fn first_title_request(session: &SessionEntry) -> Option<String> {
    let tab = session.tabs.first()?;
    let root = super::root().ok()?;
    let path = super::log_path_for_tab(&root, &session.id, tab).ok()?;
    find_request(&path, tab.follow.conversation.as_deref(), |payload| {
        if is_bot_envelope(payload) {
            return None;
        }
        payload["text"].as_str().map(title_request).filter(|text| !text.trim().is_empty()).map(Cow::into_owned)
    })
}

/// The first top-level request of the conversation that `pick` accepts.
fn find_request<T>(path: &Path, conversation: Option<&str>, pick: impl Fn(&Value) -> Option<T>) -> Option<T> {
    let scan = if conversation.is_some() { u64::MAX } else { MAX_SCAN };
    let mut under: Option<String> = None;
    for line in super::log_lines(path, scan).ok()? {
        // Most of a long log is neither a request nor a marker.
        if conversation.is_some() && !line.contains(r#""type":"user_message""#) && !line.contains(r#""type":"conversation""#) {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if event.get("subagent").is_some_and(|value| !value.is_null()) {
            continue;
        }
        let payload = &event["payload"];
        if payload["type"] == "conversation" {
            under = payload["id"].as_str().map(String::from);
            continue;
        }
        if under.as_deref() != conversation {
            continue;
        }
        if payload["type"] == "user_message" {
            if let Some(found) = pick(payload) {
                return Some(found);
            }
        }
    }
    None
}

/// Backfill existing tabs when either app asks for the session list. Titles are
/// persisted once; future refreshes only inspect tabs that still lack a name.
#[cfg(test)]
pub fn backfill() -> Result<Vec<SessionEntry>> {
    backfill_matching(|_| true)
}

/// Backfill existing tabs for the sessions `wanted` picks, cloning and
/// projecting message activity only for those matching sessions.
pub fn backfill_matching(wanted: impl Fn(&SessionEntry) -> bool) -> Result<Vec<SessionEntry>> {
    let stored = index::stored()?;
    let titles = collect_missing_titles_matching(&stored, &wanted)?;
    if titles.is_empty() {
        return stored.pick(wanted);
    }
    apply_missing_titles(titles)?;
    // Updates read the raw index; reload matching sessions with message-activity sidecars.
    index::matching(wanted)
}

/// Schedule conversation-title backfilling on a background thread (single-flight)
/// so listing sessions does not block on scanning unnamed JSONL logs (P-17).
pub fn spawn_backfill_if_needed(sessions: &[SessionEntry]) {
    use std::sync::atomic::{AtomicBool, Ordering};
    let lacks_a_name = |session: &&SessionEntry| !skip_tab_naming(session) && session.tabs.iter().any(unnamed);
    if !sessions.iter().any(|session| lacks_a_name(&session)) {
        return;
    }
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if RUNNING.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    let snapshot: Vec<_> = sessions.iter().filter(lacks_a_name).cloned().collect();
    let spawned = std::thread::Builder::new()
        .name("conversation-titles-backfill".into())
        .spawn(move || {
            let _reset = scopeguard_reset(&RUNNING);
            match collect_missing_titles(&snapshot) {
                Ok(titles) if !titles.is_empty() => {
                    if let Err(error) = apply_missing_titles(titles) {
                        log::debug!("background conversation title backfill failed: {error:#}");
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    log::debug!("background conversation title scan failed: {error:#}");
                }
            }
        });
    if spawned.is_err() {
        RUNNING.store(false, Ordering::Release);
    }
}

fn scopeguard_reset(flag: &'static std::sync::atomic::AtomicBool) -> impl Drop {
    struct Reset(&'static std::sync::atomic::AtomicBool);
    impl Drop for Reset {
        fn drop(&mut self) {
            self.0.store(false, std::sync::atomic::Ordering::Release);
        }
    }
    Reset(flag)
}

fn collect_missing_titles(sessions: &[SessionEntry]) -> Result<Vec<(String, String, String)>> {
    collect_missing_titles_matching(sessions, |_| true)
}

fn collect_missing_titles_matching(
    sessions: &[SessionEntry],
    wanted: impl Fn(&SessionEntry) -> bool,
) -> Result<Vec<(String, String, String)>> {
    let root = super::root()?;
    let mut titles = Vec::new();
    for session in sessions {
        if !wanted(session) || skip_tab_naming(session) {
            continue;
        }
        for tab in session.tabs.iter().filter(|tab| unnamed(tab)) {
            let path = super::log_path_for_tab(&root, &session.id, tab)?;
            if let Some(title) = own_session_title(session, tab, &path).or_else(|| read_title(&path, tab.follow.conversation.as_deref())) {
                titles.push((session.id.clone(), tab.id.clone(), title));
            }
        }
    }
    Ok(titles)
}

fn apply_missing_titles(titles: Vec<(String, String, String)>) -> Result<()> {
    index::update(|sessions| {
        for (session_id, tab_id, title) in titles {
            if let Some(tab) = sessions
                .iter_mut()
                .find(|session| session.id == session_id)
                .and_then(|session| session.tab_mut(&tab_id))
            {
                if unnamed(tab) {
                    tab.title = Some(title);
                }
            }
        }
        // Naming is metadata; do not reorder worktrees by touching modified.
        Ok(())
    })
}

/// The list shows a one-tab session by its tab, so that tab takes the name its
/// session was made with rather than the first words said in it: a title given
/// with `sessions create --title`, or a session started from a handoff
/// ("Continue in New Session"), named for the conversation it forks. Only a
/// window put that name back after a turn (`session_ops::adopt_tab_titles`), so
/// a chat whose turn ended with none open kept its first words. A title the app
/// made from the message itself is no name of its own.
fn own_session_title(session: &SessionEntry, tab: &TabEntry, path: &Path) -> Option<String> {
    let own = session.title.trim();
    if session.tabs.len() != 1 || own.is_empty() || crate::session_ops::is_placeholder_title(session) {
        return None;
    }
    let first = find_request(path, tab.follow.conversation.as_deref(), |payload| {
        if is_bot_envelope(payload) {
            return None;
        }
        payload["text"].as_str().filter(|text| !text.trim().is_empty()).map(str::to_string)
    })?;
    let continued = continuation_title(crate::session_names::body(&first)).is_some();
    (continued || !crate::session_ops::automatic_session_title(session, &title_request(&first))).then(|| own.to_string())
}

/// Called after a top-level user message is persisted, including provider TUI
/// messages. Return the updated session so the desktop sidebar can update live.
pub fn name_tab(session_id: &str, tab_id: &str) -> Result<Option<SessionEntry>> {
    let session = index::get(session_id)?;
    if skip_tab_naming(&session) {
        return Ok(None);
    }
    let Some(tab) = session.tab(tab_id).filter(|tab| unnamed(tab)) else {
        return Ok(None);
    };
    let root = super::root()?;
    let path = super::log_path_for_tab(&root, session_id, tab)?;
    let Some(title) = own_session_title(&session, tab, &path).or_else(|| read_title(&path, tab.follow.conversation.as_deref())) else {
        return Ok(None);
    };
    index::try_session(session_id, |session| {
        if skip_tab_naming(session) {
            return Ok(None);
        }
        let Some(tab) = session.tab_mut(tab_id).filter(|tab| unnamed(tab)) else {
            return Ok(None);
        };
        tab.title = Some(title);
        Ok(Some(session.clone()))
    })
    .map(Option::flatten)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn seed() {
        let session: SessionEntry = serde_json::from_value(json!({
            "id":"session", "projectPath":"/project", "cwd":"/project", "title":"Worktree",
            "created":"before", "modified":"before", "tabs":[
                {"id":"claude", "harness":"claude", "created":"before", "modified":"before"},
                {"id":"codex", "harness":"codex", "created":"before", "modified":"before"}
            ]
        }))
        .unwrap();
        index::save(&[session]).unwrap();
    }

    fn prompt(tab_id: &str, text: &str) {
        let path = super::super::log_path("session", tab_id).unwrap();
        super::super::append_line(
            &path,
            &json!({"payload":{"type":"user_message","text":text}}).to_string(),
        )
        .unwrap();
    }

    #[test]
    fn command_titles_use_the_arguments_or_the_bare_name_and_leave_paths_alone() {
        for (prompt, expected) in [
            ("/review Fix the login redirect", "Fix the login redirect"),
            ("  /plugin:review-pr\nCheck the release\nInclude docs", "Check the release\nInclude docs"),
            ("/compact", "compact"),
            ("/tmp/file.rs needs changes", "/tmp/file.rs needs changes"),
            ("Discuss /review here", "Discuss /review here"),
            ("/", "/"),
        ] {
            assert_eq!(title_request(prompt), expected);
            assert_eq!(request_title(prompt), request_title(expected));
        }
    }

    #[test]
    fn a_provider_switch_handoff_is_named_after_the_conversation_it_continues() {
        let handoff = |meta: &str| {
            format!(
                "{CONTINUATION_HEADER}\n\nThe original provider session is read-only.\n\n{CONTINUATION_METADATA}````text\n{meta}\n````\n\nA complete transcript is unavailable:\n```text\nrelease checklist\n```"
            )
        };
        let named = handoff(r#"{"conversation": "Fix the \"login\" redirect", "originalProvider": "claude"}"#);
        assert_eq!(title_request(&named), "Fix the \"login\" redirect");
        assert_eq!(request_title(&named).as_deref(), Some("Fix the \"login\" redirect"));
        assert_eq!(initial_title(&named).as_deref(), Some("Fix the \"login\" redirect"));
        assert_eq!(title_request(&named.replace('\n', "\r\n")), "Fix the \"login\" redirect");
        // Unreadable metadata still never names the tab "Continue work from the prior TerminalX".
        assert_eq!(title_request(&handoff("{broken")), "Continued conversation");
        assert_eq!(title_request(&format!("Why does it say {CONTINUATION_HEADER}")), format!("Why does it say {CONTINUATION_HEADER}"));
    }

    #[test]
    fn a_session_continued_from_a_handoff_keeps_its_own_name_on_its_one_tab() {
        let _home = super::super::temp_home();
        let handoff = format!("{CONTINUATION_HEADER}\n\n{CONTINUATION_METADATA}```text\n{{\"conversation\": \"Fix the login redirect\"}}\n```");
        let one: SessionEntry = serde_json::from_value(json!({
            "id":"continued", "projectPath":"/project", "cwd":"/project", "title":"Fix the login redirect (fork)",
            "created":"before", "modified":"before", "tabs":[{"id":"t1", "harness":"antigravity", "created":"before", "modified":"before"}]
        })).unwrap();
        let switched: SessionEntry = serde_json::from_value(json!({
            "id":"switched", "projectPath":"/project", "cwd":"/project", "title":"Worktree",
            "created":"before", "modified":"before", "tabs":[
                {"id":"t1", "harness":"claude", "created":"before", "modified":"before"},
                {"id":"t2", "harness":"antigravity", "created":"before", "modified":"before"}
            ]
        })).unwrap();
        index::save(&[one, switched]).unwrap();
        for (session, tab) in [("continued", "t1"), ("switched", "t2")] {
            let path = super::super::log_path(session, tab).unwrap();
            super::super::append_line(&path, &json!({"payload":{"type":"user_message","text":handoff}}).to_string()).unwrap();
        }
        // The list shows a one-tab session by its tab: it keeps the session's name, not the source's.
        let continued = name_tab("continued", "t1").unwrap().unwrap();
        assert_eq!(continued.tab("t1").unwrap().title.as_deref(), Some("Fix the login redirect (fork)"));
        // A switch inside a session is a tab beside others: it is still named after the conversation.
        let switched = name_tab("switched", "t2").unwrap().unwrap();
        assert_eq!(switched.tab("t2").unwrap().title.as_deref(), Some("Fix the login redirect"));
    }

    /// A chat made with `--title` stood in the lists under the first word of its message until a window named it again
    /// after a turn, and for good when none was open.
    #[test]
    fn a_session_made_with_a_name_is_shown_by_it_from_its_first_message() {
        let _home = super::super::temp_home();
        let one = |id: &str, title: &str| -> SessionEntry {
            serde_json::from_value(json!({
                "id":id, "projectPath":"/project", "cwd":"/project", "title":title,
                "created":"before", "modified":"before", "tabs":[{"id":"t1", "harness":"codex", "created":"before", "modified":"before"}]
            })).unwrap()
        };
        index::save(&[one("given", "Release notes"), one("read later", "Weekly report"), one("automatic", "Write the notes"), one("placeholder", "New session")]).unwrap();
        let title = |id: &str| index::get(id).unwrap().tabs[0].title.clone();
        assert!(name_tab("given", "t1").unwrap().is_none(), "nothing has been asked in it yet");
        for id in ["given", "read later", "automatic", "placeholder"] {
            let path = super::super::log_path(id, "t1").unwrap();
            super::super::append_line(&path, &json!({"payload":{"type":"user_message","text":"Write the notes\nfor this week"}}).to_string()).unwrap();
        }
        name_tab("given", "t1").unwrap();
        assert_eq!(title("given").as_deref(), Some("Release notes"));
        // One nobody named as it was written to: when a list is next asked for.
        backfill().unwrap();
        assert_eq!(title("read later").as_deref(), Some("Weekly report"));
        // A title made from the message, and none at all: the tab goes by the message, as before.
        assert_eq!((title("automatic").as_deref(), title("placeholder").as_deref()), (Some("Write the notes"), Some("Write the notes")));
    }

    #[test]
    fn swarm_titles_use_the_goal_while_the_log_keeps_the_coordinator_prompt() {
        let _home = super::super::temp_home();
        seed();
        let goal = "fix non-test related CI build on main";
        let launch = format!(
            "You are `@coordinator` for swarm `swarm-123` (CI). [Open Swarm](terminalx://swarm/swarm-123)\n\nGoal: {goal}\n\nLaunch configuration:\n- Target worker count: 2\n\nCoordinator policy:\n1. Inspect the project."
        );
        prompt("claude", &launch);
        let mut session = index::get("session").unwrap();
        let first = first_title_request(&session).unwrap();
        assert_eq!(first, goal);
        assert_eq!(first_request(&session).as_deref(), Some(launch.as_str()));
        assert_eq!(request_title(&launch), request_title(goal));
        session.title = goal.into();
        assert!(crate::session_ops::automatic_session_title(&session, &first));
        session.title = "Custom title".into();
        assert!(!crate::session_ops::automatic_session_title(&session, &first));
        let ordinary = "Plan the work\n\nGoal: keep this text\n\nCoordinator policy: draft";
        assert_eq!(title_request(ordinary), ordinary);
    }

    #[test]
    fn uses_task_words_and_removes_request_boilerplate() {
        assert_eq!(
            request_title("Can you please fix login redirect? Then add tests."),
            Some("Fix login redirect".into())
        );
        assert_eq!(
            request_title(
                "Work on GitHub issue #132: Mobile conversation names\n\nDetailed issue body"
            ),
            Some("Mobile conversation names".into())
        );
        assert_eq!(
            request_title("# Refactor app.ts loading\nIgnore this line"),
            Some("Refactor app.ts loading".into())
        );
        assert_eq!(request_title(" \n "), None);
    }

    #[test]
    fn strips_only_valid_mobile_attribution_and_bounds_unicode_titles() {
        assert_eq!(request_title("[TerminalX Effective User v1] {\"authority\":\"host\",\"userId\":\"user\"}\nPlease fix sign in"), Some("Fix sign in".into()));
        assert!(
            request_title("[TerminalX Effective User v1] not-json\nFix sign in")
                .unwrap()
                .starts_with("[TerminalX")
        );
        let title = request_title(&"修".repeat(100)).unwrap();
        assert_eq!(title.chars().count(), MAX_TITLE_CHARS);
        assert!(title.ends_with('…'));
        assert!(
            request_title("one two three four five six seven eight nine ten")
                .unwrap()
                .split_whitespace()
                .count()
                <= MAX_TITLE_WORDS
        );
        assert_eq!(
            request_title("[TerminalX Effective User v1] {\"authority\":\"host\",\"userId\":\"user\"}\nI think our bots are not working properly and need full permissions")
                .as_deref(),
            Some("Our bots are not working properly and need")
        );
        assert_eq!(
            initial_title("[TerminalX Effective User v1] {\"authority\":\"host\",\"userId\":\"user\"}\nOkay, so please fix the mobile session title")
                .as_deref(),
            Some("Fix the mobile session title")
        );
    }

    #[test]
    fn attributed_provisional_titles_stay_eligible_for_ai_title_upgrades() {
        let _home = super::super::temp_home();
        seed();
        let attributed = "[TerminalX Effective User v1] {\"authority\":\"host\",\"userId\":\"user\"}\nI think our bots are not working properly and need full permissions";
        let mut session = index::get("session").unwrap();
        session.title = "I think our bots are not working properly and need full perm".into();
        assert!(crate::session_ops::automatic_session_title(&session, attributed));
        session.title = initial_title(attributed).unwrap();
        assert!(crate::session_ops::automatic_session_title(&session, attributed));

        // Desktop `initialSessionTitle` strips leaders, capitalizes, and truncates at 60/80 chars
        // with no 8-word cap; `automatic_session_title` must recognize those outputs too.
        let desktop_prompt = "[TerminalX Effective User v1] {\"authority\":\"host\",\"userId\":\"user\"}\nOkay, so I think our bots need full permissions across every workspace";
        session.title = "Our bots need full permissions across every workspace".into();
        assert!(crate::session_ops::automatic_session_title(&session, desktop_prompt));

        let long_desktop_prompt = "hey please refactor the session title and branch naming pipeline across desktop rust and mobile apps today";
        session.title = crate::session_names::initial_session_title(long_desktop_prompt, 80);
        assert!(session.title.len() > 48 && session.title.len() <= 80);
        assert!(crate::session_ops::automatic_session_title(&session, long_desktop_prompt));
    }

    #[test]
    fn each_tab_uses_its_first_request_and_stays_named_across_refreshes() {
        let _home = super::super::temp_home();
        seed();
        prompt("claude", "Please fix login redirect");
        prompt("codex", "Add billing export");
        let named = name_tab("session", "claude").unwrap().unwrap();
        assert_eq!(
            named.tab("claude").unwrap().title.as_deref(),
            Some("Fix login redirect")
        );
        prompt("claude", "Now rewrite everything");
        let sessions = backfill().unwrap();
        assert_eq!(
            sessions[0].tab("claude").unwrap().title.as_deref(),
            Some("Fix login redirect")
        );
        assert_eq!(
            sessions[0].tab("codex").unwrap().title.as_deref(),
            Some("Add billing export")
        );
        assert_eq!(sessions[0].modified, "before");
        assert_eq!(backfill().unwrap(), sessions);
        assert!(name_tab("session", "claude").unwrap().is_none());
    }

    /// A tab that moved on to another conversation (#437) is named for the
    /// first request of the one it holds, wherever in its log that starts.
    #[test]
    fn a_tab_is_named_for_the_conversation_it_holds_now() {
        let _home = super::super::temp_home();
        seed();
        prompt("claude", "Fix the login redirect");
        assert_eq!(name_tab("session", "claude").unwrap().unwrap().tab("claude").unwrap().title.as_deref(), Some("Fix the login redirect"));
        // Codex is started in its terminal: another conversation, in the same log.
        let path = super::super::log_path("session", "claude").unwrap();
        super::super::append_line(&path, &json!({"payload":{"type":"conversation","id":"c2","harness":"codex"}}).to_string()).unwrap();
        index::update_tab("session", "claude", |tab| {
            tab.title = None;
            tab.follow.conversation = Some("c2".into());
            Ok(())
        })
        .unwrap();
        assert!(name_tab("session", "claude").unwrap().is_none(), "nothing has been asked in it yet");
        prompt("claude", "Write the release notes");
        assert_eq!(name_tab("session", "claude").unwrap().unwrap().tab("claude").unwrap().title.as_deref(), Some("Write the release notes"));
        assert_eq!(read_title(&path, None).as_deref(), Some("Fix the login redirect"));
        // A name the tab already has is left alone, as ever.
        prompt("claude", "Something else entirely");
        assert!(name_tab("session", "claude").unwrap().is_none());
    }

    #[test]
    fn backfill_preserves_custom_names_and_ignores_subagent_chatter() {
        let _home = super::super::temp_home();
        seed();
        index::update_tab("session", "claude", |tab| {
            tab.title = Some("My review".into());
            Ok(())
        })
        .unwrap();
        prompt("claude", "Ignore my custom name");
        let path = super::super::log_path("session", "codex").unwrap();
        super::super::append_line(&path, &json!({"subagent":{"id":"child"},"payload":{"type":"user_message","text":"Private subtask"}}).to_string()).unwrap();
        super::super::append_line(&path, "invalid partial event").unwrap();
        prompt("codex", "");
        prompt("codex", "Check deployment settings");
        let sessions = backfill().unwrap();
        assert_eq!(
            sessions[0].tab("claude").unwrap().title.as_deref(),
            Some("My review")
        );
        assert_eq!(
            sessions[0].tab("codex").unwrap().title.as_deref(),
            Some("Check deployment settings")
        );
    }

    #[test]
    fn missing_and_oversized_logs_do_not_require_an_unbounded_scan() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("log.jsonl");
        assert_eq!(read_title(&path, None), None);
        std::fs::write(&path, " ".repeat(MAX_SCAN as usize + 1)).unwrap();
        assert_eq!(read_title(&path, None), None);
    }

    #[test]
    fn skips_bot_envelopes_and_keeps_named_bot_chats_intact() {
        let _home = super::super::temp_home();
        let sessions: Vec<SessionEntry> = serde_json::from_value(json!([
            {
                "id": "handoff", "kind": "quick", "projectPath": "/p", "cwd": "/p",
                "title": "Hand-off from Tony Stark: Check the runner",
                "created": "before", "modified": "before",
                "bot": {"id": "b2", "home": false},
                "tabs": [{"id": "t1", "harness": "claude", "created": "before", "modified": "before"}]
            },
            {
                "id": "plain", "kind": "quick", "projectPath": "/p", "cwd": "/p",
                "title": "Chat with Tony Stark",
                "created": "before", "modified": "before",
                "bot": {"id": "b1", "home": false},
                "tabs": [{"id": "t1", "harness": "claude", "created": "before", "modified": "before"}]
            }
        ]))
        .unwrap();
        index::save(&sessions).unwrap();

        let handoff_log = super::super::log_path("handoff", "t1").unwrap();
        super::super::append_line(
            &handoff_log,
            &json!({
                "payload": {
                    "type": "user_message",
                    "author": {"userId": "bot:b1", "displayName": "Tony Stark · hand-off to Steve Rogers · a bot's words, not an approval"},
                    "text": "[Tony Stark · hand-off to Steve Rogers · a bot's words, not an approval] A message from Tony Stark."
                }
            })
            .to_string(),
        )
        .unwrap();

        let plain_log = super::super::log_path("plain", "t1").unwrap();
        super::super::append_line(
            &plain_log,
            &json!({"payload": {"type": "user_message", "author": {"userId": "terminalx", "displayName": "TerminalX"}, "text": "[TerminalX] Automated note"}}).to_string(),
        )
        .unwrap();
        super::super::append_line(
            &plain_log,
            &json!({"payload": {"type": "user_message", "text": "clone this repo in ~/code/ai/ and zip stl files"}}).to_string(),
        )
        .unwrap();

        assert!(name_tab("handoff", "t1").unwrap().is_none());
        let plain = name_tab("plain", "t1").unwrap().unwrap();
        assert_eq!(plain.tab("t1").unwrap().title.as_deref(), Some("Clone this repo in ~/code/ai/ and zip stl"));

        let after = backfill().unwrap();
        let handoff = after.iter().find(|s| s.id == "handoff").unwrap();
        assert_eq!(handoff.tab("t1").unwrap().title, None);
    }

    #[test]
    fn backfill_matching_clones_and_hydrates_only_matching_sessions() {
        let _home = super::super::temp_home();
        let sessions: Vec<SessionEntry> = serde_json::from_value(json!([
            {
                "id": "live-1", "projectPath": "/p", "cwd": "/p", "title": "Live",
                "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z", "archived": false,
                "tabs": [{"id": "t-live", "harness": "claude", "title": "Already named", "created": "2026-01-01T00:00:00Z"}]
            },
            {
                "id": "archived-1", "projectPath": "/p", "cwd": "/p", "title": "Archived 1",
                "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z", "archived": true,
                "tabs": [{"id": "t-arch-1", "harness": "claude", "title": "Old 1", "created": "2026-01-01T00:00:00Z"}]
            },
            {
                "id": "archived-2", "projectPath": "/p", "cwd": "/p", "title": "Archived 2",
                "created": "2026-01-01T00:00:00Z", "modified": "2026-01-01T00:00:00Z", "archived": true,
                "tabs": [{"id": "t-arch-2", "harness": "claude", "title": "Old 2", "created": "2026-01-01T00:00:00Z"}]
            }
        ]))
        .unwrap();
        index::save(&sessions).unwrap();
        let event = serde_json::from_value(json!({
            "id": "ev", "harness": "claude", "seq": 1, "sessionId": "live-1", "tabId": "t-live",
            "ts": "2026-02-03T04:05:06.000Z", "messageTs": "2026-02-03T04:05:06.000Z",
            "payload": { "type": "assistant_text", "id": "m", "text": "Done." }
        }))
        .unwrap();
        super::super::message_activity::record(&event).unwrap();

        index::TEST_COPIES.with(|copies| copies.set(0));
        let live = backfill_matching(|session| !session.archived).unwrap();
        assert_eq!(index::TEST_COPIES.with(std::cell::Cell::get), 1, "archived sessions must not be cloned or hydrated");
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].id, "live-1");
        assert_eq!(live[0].unknown["lastMessageAt"], "2026-02-03T04:05:06.000Z");
    }
}
