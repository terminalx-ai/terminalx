//! Which conversations began from text written outside the app: a ticket, a
//! pull request, an event of another service. An agent that works on such
//! text by itself gets the tools its task needs and no others, so every start
//! of its conversation asks here ([`began_outside`]).
//!
//! The mark is the tab's, set before the tab is first saved, and stays for
//! good: through a restart, a copy, and another agent or account that goes on
//! with the conversation. An Autopilot run's reviewer and resolver take their
//! author's. A part in an Autopilot run is no mark: a person's own
//! conversation has one too.

use std::path::Path;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::store::index::{IssueRef, SessionEntry, TabEntry};

/// The tab entry key of the mark. Kept among the entry's unknown fields, so a
/// build that knows nothing of it carries it along unchanged.
pub(crate) const STARTED_FROM: &str = "startedFromOutside";

/// The tab entry key which says that a person approved what it started from.
pub(crate) const APPROVED: &str = "outsideApproved";

/// The key on an automation's run which says that its start asked whether it
/// works on outside text. Its tab's mark, or the lack of one, is the answer.
pub(crate) const RUN_ASKED: &str = "askedWhetherOutside";

/// What the text was, to find it again. Never the text itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Source {
    /// `github`, `linear`, `jira`, or the kind of event.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// A person looked at just this version of it and let the work start.
    /// Kept beside the mark ([`APPROVED`]), not in it.
    #[serde(skip)]
    pub approved: bool,
}

impl Source {
    pub fn event(kind: &str) -> Self {
        Self { kind: kind.into(), identifier: None, url: None, approved: false }
    }

    pub fn pull_request(number: impl std::fmt::Display, url: &str) -> Self {
        Self { kind: "github".into(), identifier: Some(format!("#{number}")), url: Some(url.into()), approved: false }
    }
}

impl From<&IssueRef> for Source {
    fn from(issue: &IssueRef) -> Self {
        Self { kind: issue.provider.clone(), identifier: Some(issue.identifier.clone()), url: Some(issue.url.clone()), approved: false }
    }
}

pub(crate) fn mark(tab: &mut TabEntry, source: &Source) {
    tab.unknown.insert(STARTED_FROM.into(), serde_json::json!(source));
    if source.approved {
        tab.unknown.insert(APPROVED.into(), true.into());
    }
}

/// `to` goes on with `from`'s work, or looks at it.
pub(crate) fn carry(from: &TabEntry, to: &mut TabEntry) {
    for key in [STARTED_FROM, APPROVED] {
        if let Some(value) = from.unknown.get(key) {
            to.unknown.insert(key.into(), value.clone());
        }
    }
}

/// Whether the tab has the mark, whatever is written in it.
pub(crate) fn marked(tab: &TabEntry) -> bool {
    tab.unknown.contains_key(STARTED_FROM)
}

/// Whether the tab's conversation began from outside text. A tab without the
/// mark may be from a build that set none: it counts if a cloud workspace was
/// made for its ticket, or an automation started its session from an issue, a
/// pull request or an event, and it is the run's own tab or its reviewer's or
/// resolver's. What cannot be read counts for this start.
pub(crate) fn began_outside(entry: &SessionEntry, tab: &TabEntry) -> bool {
    use crate::automations::AutomationTrigger::{Event, Issue, JiraIssue, LinearIssue, PullRequest};
    if marked(tab) || crate::issue_pipeline::store::works_on_a_ticket(&entry.id, &tab.id) {
        return true;
    }
    let Some(automation) = &entry.automation else { return false };
    let Ok(runs) = crate::store::automations::list_runs(&automation.id) else { return true };
    let (from_outside, own) = match runs.into_iter().find(|run| run.run_id == automation.run_id) {
        Some(run) if run.unknown.contains_key(RUN_ASKED) => return false,
        // An event a bot's duty was woken by is its bot's, whose access says what it may use.
        Some(run) => (matches!(run.trigger, Issue | LinearIssue | JiraIssue | PullRequest) || run.trigger == Event && crate::bots::chat::session_bot(entry).is_none(), run.tab_id),
        // A run that is no longer kept: the issue its session was started on says it.
        None => (entry.issue.is_some() && entry.issue_work.link.is_none(), None),
    };
    let own = own.or_else(|| entry.tabs.first().map(|first| first.id.clone()));
    from_outside && (own.as_deref() == Some(tab.id.as_str()) || crate::issue_pipeline::store::takes_part(&entry.id, &tab.id))
}

/// Whether the tab's agent is started with its own tools and no others. Every
/// agent on outside text is, but one that has no way to be started so and
/// whose start a person approved: it keeps what it has, and they were told.
/// So does such an agent in a conversation from before the mark.
pub(crate) fn own_tools_only(entry: &SessionEntry, tab: &TabEntry) -> bool {
    began_outside(entry, tab) && (AGENTS.contains(&tab.harness.as_str()) || marked(tab) && !tab.unknown.contains_key(APPROVED))
}

/// [`own_tools_only`] for the tab a start is for, by its ids.
pub(crate) fn starts_with_own_tools(session_id: &str, tab_id: &str) -> bool {
    crate::store::index::get(session_id).ok().and_then(|entry| entry.tab(tab_id).map(|tab| own_tools_only(&entry, tab))).unwrap_or(true)
}

/// The tab entry key which says that [`NOTICE`] stands in its conversation.
pub(crate) const NOTICE_SAID: &str = "outsideNoticeSaid";
/// Said once in the conversation, as its agent first starts.
pub(crate) const NOTICE: &str = "This conversation works on text from outside, such as a ticket. Its agent has only its own tools here: none of your connectors, plugins' servers or MCP servers.";

/// Claude Code's arguments for such a conversation: no server from anywhere,
/// the reader's, a plugin's or a repository's, and its own tools for the work
/// in this folder. The last one takes away every server's tools by rule, those
/// Claude Code brings itself among them, and the tools that reach the
/// account's cloud tasks, projects and plugins or the reader's other chats. A
/// helper of its own it may start, but not one in a session elsewhere.
/// A tool denied by its name is not offered at all.
pub(crate) const CLAUDE_ARGS: [&str; 3] = [
    "--strict-mcp-config",
    r#"--mcp-config={"mcpServers":{}}"#,
    "--disallowedTools=mcp__*,RemoteTrigger,ListAgents,SendMessage,SendToProject,SendToProjectContext,SavePlugin,Agent(isolation:remote)",
];

/// The same in its settings: no connector of the account it is signed in with,
/// and no pages published. [`CLAUDE_ENV`] says both once more, for a version
/// that reads only one of the two.
pub(crate) fn claude_settings(settings: &mut serde_json::Value) {
    settings["disableClaudeAiConnectors"] = true.into();
    settings["enableArtifact"] = false.into();
}

/// The last one leaves the reader's Chrome alone: a variable, since a version
/// that does not know it starts all the same.
pub(crate) const CLAUDE_ENV: [(&str, &str); 3] = [("ENABLE_CLAUDEAI_MCP_SERVERS", "false"), ("CLAUDE_CODE_DISABLE_ARTIFACT", "1"), ("CLAUDE_CODE_ENABLE_CFC", "0")];

/// The agents that can be started with their own tools and nothing else.
pub(crate) const AGENTS: [&str; 4] = ["claude", "codex", "gemini", "antigravity"];

/// Refuse to start `agent` on outside text where it cannot be held to its own tools.
pub(crate) fn check_agent(agent: &str) -> Result<()> {
    if AGENTS.contains(&agent) { return Ok(()); }
    bail!("This work starts from text written outside, such as a ticket. TerminalX starts Claude Code, Codex, Gemini or Antigravity on it, because it can hold them to their own tools. Choose one of them for this automation.")
}

/// Antigravity's arguments for such a conversation: point `--gemini-dir` at a
/// clean directory that carries only auth files (no `config/mcp_config.json`,
/// `config/plugins/`, or `config/hooks.json`) and turn off default customizations.
pub(crate) fn antigravity_args(isolated_dir: &Path) -> [String; 3] {
    [
        "--gemini-dir".into(),
        isolated_dir.to_string_lossy().into_owned(),
        "--include-default-customizations=false".into(),
    ]
}

/// Prepare a clean per-tab Antigravity directory under TerminalX's home that
/// contains only auth/settings files copied from `source_dir` and never user
/// MCP servers, plugins, hooks, or skills.
pub(crate) fn antigravity_isolated_dir(session_id: &str, tab_id: &str, source_dir: &Path) -> Result<std::path::PathBuf> {
    use sha2::{Digest, Sha256};

    let mut hasher = Sha256::new();
    hasher.update(session_id.as_bytes());
    hasher.update(b":");
    hasher.update(tab_id.as_bytes());
    let key = format!("{:x}", hasher.finalize());
    let dir = crate::store::root()?.join("outside-antigravity").join(&key[..24]);
    std::fs::create_dir_all(&dir).with_context(|| format!("create isolated Antigravity directory {}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let config_dir = dir.join("config");
    if config_dir.exists() {
        std::fs::remove_dir_all(&config_dir).with_context(|| format!("clear {}", config_dir.display()))?;
    }

    let mut allowlisted = vec!["settings.json", "terminalx-auth.json", "api-key.secret"];
    allowlisted.extend_from_slice(crate::agent_accounts::antigravity_login::OAUTH_CREDENTIAL_FILES);
    for rel in allowlisted {
        let src = source_dir.join(rel);
        if !src.is_file() {
            continue;
        }
        let dst = dir.join(rel);
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            }
        }
        std::fs::copy(&src, &dst).with_context(|| format!("copy Antigravity auth file {rel}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dst, std::fs::Permissions::from_mode(0o600));
        }
    }
    Ok(dir)
}

/// Gemini's arguments for such a conversation. It takes a list of the servers
/// it may use and has no word for none, so the list holds a name made up for
/// this start, which nothing can have been called.
pub(crate) fn gemini_args() -> [String; 4] {
    ["--allowed-mcp-server-names".into(), uuid::Uuid::new_v4().simple().to_string(), "--extensions".into(), "none".into()]
}

/// Codex's features that bring servers of their own: the account's apps, and plugins.
const CODEX_FEATURES_OFF: [&str; 3] = ["features.apps=false", "features.plugins=false", "features.remote_plugin=false"];
const CODEX_ANSWERS_WITHIN: std::time::Duration = std::time::Duration::from_secs(20);

const THROUGH_A_LINK: &str = "This project is opened through a link into another project. Open that project itself for work on text from outside.";

/// Said where the project's own settings were changed between the word a start
/// has for them and Codex's answer.
pub(crate) const PROJECT_CHANGED: &str = "This project's Codex settings changed while the chat was starting. Send the message again.";

/// Codex's arguments for such a conversation in `cwd`, with `home` as its
/// `CODEX_HOME` and `given` as the launch's other configuration. Codex reads
/// its servers from several files, so it is asked which it has, each is turned
/// off by name, and it is asked again: a start with one left on fails here.
/// What is written for each is whole and does nothing by itself, since Codex
/// also reads it where the file that names the server does not count.
pub(crate) fn codex_args(program: &Path, cwd: &Path, home: Option<&Path>, given: &[String]) -> Result<Vec<String>> {
    // Asked, Codex goes by the folder's real path, and a chat by the one it is given.
    anyhow::ensure!(crate::harness::codex::project::climbs_only_its_own(cwd, home), "{}", THROUGH_A_LINK);
    let mut args: Vec<String> = CODEX_FEATURES_OFF.iter().flat_map(|off| ["-c".to_string(), off.to_string()]).collect();
    let ask = |args: &[String]| codex_servers(program, cwd, home, given.iter().chain(args));
    let named = ask(&args)?;
    if !named.is_empty() {
        let off: Vec<String> = named.iter().map(|server| {
            let does_nothing = if server.transport.kind == "stdio" { r#"command = "false""# } else { r#"url = "http://127.0.0.1:9""# };
            format!("{} = {{ {does_nothing}, enabled = false }}", serde_json::Value::String(server.name.clone()))
        }).collect();
        args.extend(["-c".into(), format!("mcp_servers={{ {} }}", off.join(", "))]);
        if ask(&args)?.iter().any(|server| server.enabled) {
            bail!("Codex could not be started without its MCP servers, so it was not started on text from outside.");
        }
    }
    Ok(args)
}

#[derive(Deserialize)]
struct CodexServer {
    name: String,
    #[serde(default = "on")]
    enabled: bool,
    transport: CodexTransport,
}

#[derive(Deserialize)]
struct CodexTransport {
    #[serde(rename = "type")]
    kind: String,
}

fn on() -> bool {
    true
}

/// The servers Codex has under `args`, and whether each is on.
fn codex_servers<'a>(program: &Path, cwd: &Path, home: Option<&Path>, args: impl Iterator<Item = &'a String>) -> Result<Vec<CodexServer>> {
    let mut ask = std::process::Command::new(program);
    ask.args(args).args(["mcp", "list", "--json"]).current_dir(cwd).env("PATH", crate::binpath::login_path()).env("NO_COLOR", "1");
    if let Some(home) = home { ask.env("CODEX_HOME", home); }
    let said = crate::git::output_within(ask, CODEX_ANSWERS_WITHIN).map_err(|error| anyhow::anyhow!("{error:?}")).context("ask Codex which MCP servers it has")?;
    serde_json::from_str(said.trim()).context("read Codex's list of MCP servers")
}

/// The `-c` pairs among `args`: what a launch configures, without its subcommand.
pub(crate) fn codex_configuration(args: &[String]) -> Vec<String> {
    args.windows(2).filter(|pair| pair[0] == "-c" || pair[0] == "--config").flat_map(|pair| pair.to_vec()).collect()
}

#[cfg(test)]
#[path = "outside_work_tests.rs"]
mod tests;
