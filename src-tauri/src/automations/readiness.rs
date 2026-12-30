//! Whether this computer has what an automation needs before it is switched
//! on. On a server nobody looks at, a missing sign-in would otherwise be
//! found out by the first ticket, at night, in a run that failed.
//!
//! Only what is plainly missing holds an automation back. What cannot be told
//! now (GitHub does not answer) is said and holds nothing back. Nothing here
//! reads, shows or sends a credential.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use super::{sources::AutomationEventSource, AutomationInput};

/// How long the attempt to reach the repository may take.
const PUSH_WITHIN: Duration = Duration::from_secs(20);
/// A branch nobody has. It is never made: the push is only rehearsed.
const REHEARSED: &str = "HEAD:refs/heads/terminalx-readiness-check";

/// The agents that another computer may set to work on tickets here, so far.
const TICKET_AGENTS: [&str; 4] = ["claude", "codex", "gemini", "antigravity"];

/// What an automation asks of the computer it runs on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Need {
    pub project: PathBuf,
    pub harness: String,
    pub mode: String,
    /// It reads GitHub, or Autopilot carries its work to a pull request there.
    pub github: bool,
    /// Its work is code, for a branch on GitHub. One that only opens tickets needs no more than `gh`.
    pub pushes: bool,
    /// Autopilot carries its work on.
    pub autopilot: bool,
    /// A ticket starts it, on whatever tracker.
    pub tickets: bool,
    /// It works on text from outside with no person looking at that first.
    pub unasked: bool,
    /// Its run stops at the agent's question whether to trust the project's
    /// folder, where that was never answered. For a ticket's run and one that
    /// looks for upkeep it is answered (`ticket_folder`), and a session that
    /// is there already is past it.
    pub asks_trust: bool,
}

impl Need {
    pub fn of(input: &AutomationInput) -> Self {
        let source = input.event_trigger.as_ref().and_then(Option::as_ref).map(|trigger| &trigger.source);
        let event = matches!(source, Some(AutomationEventSource::GithubIssue(_) | AutomationEventSource::GithubPullRequest(_)));
        let tickets = input.issue_trigger.is_some() || matches!(source, Some(AutomationEventSource::GithubIssue(_) | AutomationEventSource::LinearIssue(_) | AutomationEventSource::JiraIssue(_)));
        let autopilot = input.pipeline.as_ref().is_some_and(|options| options.automates());
        let pushes = input.issue_trigger.is_some() || event || autopilot;
        let upkeep = matches!(input.tickets, Some(Some(_)));
        Self { project: input.project_path.clone().into(), harness: input.harness.clone(), mode: input.mode.clone(), github: pushes || upkeep, pushes, autopilot, tickets, unasked: input.issue_trigger.is_some() || upkeep, asks_trust: input.harness == "claude" && !tickets && !upkeep && input.workspace == super::AutomationWorkspace::NewWorktree }
    }

    /// Whether it would start an agent on outside text that cannot be held to
    /// its own tools, and that nobody approved: each of its runs would end at once.
    pub fn is_refused_its_agent(&self) -> bool {
        self.unasked && !crate::outside_work::AGENTS.contains(&self.harness.as_str())
    }

    /// The same for what another computer sets up here, which may start no
    /// other agent from a ticket even where a person approves each.
    pub fn is_refused_from_elsewhere(&self) -> bool {
        self.is_refused_its_agent() || self.starts_other_agents_from_tickets()
    }

    /// Whether tickets would start another agent than [`TICKET_AGENTS`].
    pub fn starts_other_agents_from_tickets(&self) -> bool {
        self.tickets && !TICKET_AGENTS.contains(&self.harness.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Standing {
    Ready,
    /// The automation is not switched on without it.
    Missing,
    /// It could not be told now.
    Unknown,
    /// It goes without, and this says what is lost.
    Advice,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    /// `gh`, `gitPush`, `gitIdentity`, `agent`, `ticketAgent`, `root`, `autoDisabled`, `account`, `trial`, `personMerges` or `trust`.
    pub id: &'static str,
    pub standing: Standing,
    /// For a person, one or two sentences.
    pub text: String,
    /// What to run on that computer to mend it, as typed.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub ready: bool,
    /// The project's repository on GitHub, `owner/name`, where it has one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// This runtime can open tickets for what a run finds. One from before
    /// that leaves it out, and would save such an automation without them.
    pub tickets: bool,
    pub items: Vec<Item>,
}

impl Report {
    /// What holds it back, as sentences.
    pub fn missing(&self) -> String {
        self.items.iter().filter(|item| item.standing == Standing::Missing).map(|item| item.text.as_str()).collect::<Vec<_>>().join(" ")
    }
}

/// How `gh` stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Gh { Connected, NotInstalled, SignedOut, Unknown }

/// Whether git may push to the project's repository.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Push { Allowed, Refused, NoRemote, Unknown }

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Agent { Ready, NotInstalled, SignedOut, Unknown }

/// What the project's own settings make of a run that could be merged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Merges { ByItself, InTrial, ByAPerson }

/// What was found, apart from what is said of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Facts {
    pub agent: Agent,
    /// TerminalX runs as root, and Claude Code refuses bypass mode for it.
    pub root: bool,
    /// Claude Code's settings disable Auto mode (`disableAutoMode: "disable"`).
    pub claude_auto_disabled: bool,
    pub merges: Merges,
    /// A person has said in the app that agents may work in this project.
    pub trusted: bool,
    /// Only looked for where GitHub is needed.
    pub github: Option<GithubFacts>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct GithubFacts {
    pub gh: Gh,
    pub push: Push,
    pub name: bool,
    pub email: bool,
    /// Signed in to TerminalX, so that a ticket can be claimed.
    pub account: bool,
}

/// Look, and say how it stands.
pub(crate) fn report(need: &Need) -> Report {
    let repository = crate::git::remote_url(&need.project).as_deref().and_then(crate::issues::github_repo_from_url);
    Report { repository, ..judge(need, &look(need)) }
}

/// The same for an automation that another computer sets up here, where
/// tickets start only [`TICKET_AGENTS`].
pub(crate) fn report_from_elsewhere(need: &Need) -> Report {
    let mut report = report(need);
    if need.starts_other_agents_from_tickets() && !report.items.iter().any(|item| item.id == "ticketAgent") {
        report.ready = false;
        report.items.push(Item { id: "ticketAgent", standing: Standing::Missing, text: "On another machine only Claude Code, Codex, Gemini and Antigravity can work on tickets by themselves so far.".into(), commands: Vec::new() });
    }
    report
}

pub(super) fn judge(need: &Need, facts: &Facts) -> Report {
    let item = |id, standing, text: &str, commands: &[&str]| Item { id, standing, text: text.into(), commands: commands.iter().map(|command| command.to_string()).collect() };
    let (ready, missing, unknown) = (Standing::Ready, Standing::Missing, Standing::Unknown);
    let agent = agent_name(&need.harness);
    let sign_in: &[&str] = match need.harness.as_str() { "claude" => &["claude"], "codex" => &["codex login --device-auth"], _ => &[] };
    let mut items = vec![match facts.agent {
        Agent::Ready => item("agent", ready, &format!("{agent} is installed and signed in."), &[]),
        Agent::NotInstalled => item("agent", missing, &format!("{agent} is not installed."), &[]),
        Agent::SignedOut => item("agent", missing, &format!("{agent} is not signed in."), sign_in),
        Agent::Unknown => item("agent", unknown, &format!("Whether {agent} is signed in could not be told."), &[]),
    }];
    if need.is_refused_its_agent() {
        items.push(item("ticketAgent", missing, "Only Claude Code, Codex, Gemini and Antigravity work on tickets by themselves: TerminalX can hold them to their own tools there. Choose one of them.", &[]));
    }
    let claude_mode = (need.harness == "claude").then(|| crate::harness::claude::normalize_mode(&need.mode));
    if facts.root && claude_mode == Some("bypassPermissions") {
        let copy = if facts.claude_auto_disabled {
            "TerminalX runs as root here, and Claude Code refuses Full access as root. Auto mode is also disabled in Claude Code's settings, so choose Ask every time, or run TerminalX as another user."
        } else {
            "TerminalX runs as root here, and Claude Code refuses to work as root without asking for permissions. Choose the Auto mode, or run TerminalX as another user."
        };
        items.push(item("root", missing, copy, &[]));
    } else if facts.claude_auto_disabled && claude_mode == Some("auto") {
        items.push(item(
            "autoDisabled",
            missing,
            "Auto mode is disabled in Claude Code's settings. Choose another permission mode, or enable Auto mode in Claude Code's settings.",
            &[],
        ));
    }
    // Not held back: the agent may have been told outside the app, where this cannot see it.
    if need.asks_trust && !facts.trusted {
        items.push(item("trust", Standing::Advice, &format!("Nobody has said here that {agent} may trust this project. If it asks, no one is there to answer and the run fails. Start a session in the project once, answer the question, then check again."), &[]));
    }
    // No fault, and it holds nothing back. Unsaid, a merge would be waited for that never comes.
    match facts.merges {
        Merges::InTrial if need.autopilot => items.push(item("trial", Standing::Advice, "This project is in Trial: Autopilot opens a pull request and has it reviewed, then stops at Ready to merge for you.", &[])),
        Merges::ByAPerson if need.autopilot => items.push(item("personMerges", Standing::Advice, "This project keeps its merges for a person: Autopilot stops at Ready to merge.", &[])),
        _ => {}
    }
    if let Some(github) = &facts.github {
        items.push(match github.gh {
            Gh::Connected => item("gh", ready, "The GitHub CLI is signed in.", &[]),
            Gh::NotInstalled => item("gh", missing, "The GitHub CLI (gh) is not installed. Install it from https://cli.github.com, then sign in.", &["gh auth login"]),
            Gh::SignedOut => item("gh", missing, "The GitHub CLI is not signed in. Automations use its sign-in, not a token saved in Settings.", &["gh auth login"]),
            Gh::Unknown => item("gh", unknown, "Whether the GitHub CLI is signed in could not be told: GitHub did not answer.", &["gh auth status"]),
        });
        if need.pushes {
            items.push(match github.push {
                Push::Allowed => item("gitPush", ready, "Git can push to this repository.", &[]),
                Push::Refused => item("gitPush", missing, "Git cannot push to this repository.", &["gh auth setup-git"]),
                Push::NoRemote => item("gitPush", missing, "This project has no remote repository to push to.", &[]),
                Push::Unknown => item("gitPush", unknown, "Whether git can push to this repository could not be told.", &[]),
            });
            let mut commands = Vec::new();
            if !github.name { commands.push("git config --global user.name \"Your Name\""); }
            if !github.email { commands.push("git config --global user.email \"you@example.com\""); }
            items.push(if commands.is_empty() { item("gitIdentity", ready, "Git has a name and an email address for commits.", &[]) }
                else { item("gitIdentity", missing, "Git has no name or email address for commits.", &commands) });
            items.push(if github.account { item("account", ready, "Signed in to TerminalX.", &[]) }
                else { item("account", Standing::Advice, "Not signed in to TerminalX, so another computer or cloud machine may start the same ticket.", &["terminalx-serve login"]) });
        }
    }
    Report { repository: None, tickets: true, ready: items.iter().all(|item| item.standing != Standing::Missing), items }
}

/// Settings that cannot be read are taken for a person's: nothing merges then either.
fn merges(project: &Path) -> Merges {
    match crate::store::projects::issue_pipeline_settings(&project.to_string_lossy()) {
        Ok(settings) if settings.in_trial() => Merges::InTrial,
        Ok(settings) if !settings.require_person => Merges::ByItself,
        _ => Merges::ByAPerson,
    }
}

fn agent_name(harness: &str) -> String {
    crate::harness::offered().into_iter().find(|agent| agent.id == harness).map_or_else(|| harness.to_string(), |agent| agent.name)
}

/// What a test says is there, by project. Everything is, where none said:
/// no test depends on what the computer it runs on has installed.
#[cfg(test)]
pub(crate) mod stand_in {
    use std::collections::BTreeMap;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use super::{Agent, Facts, Gh, GithubFacts, Need, Push};

    static SAID: Mutex<BTreeMap<PathBuf, bool>> = Mutex::new(BTreeMap::new());

    /// The GitHub CLI is not signed in for `project`.
    pub(crate) fn signed_out_of_github(project: &Path, out: bool) {
        SAID.lock().unwrap_or_else(|error| error.into_inner()).insert(project.to_path_buf(), out);
    }

    pub(super) fn facts(need: &Need) -> Facts {
        let out = SAID.lock().unwrap_or_else(|error| error.into_inner()).get(&need.project).copied().unwrap_or(false);
        let github = GithubFacts { gh: if out { Gh::SignedOut } else { Gh::Connected }, push: Push::Allowed, name: true, email: true, account: true };
        Facts { agent: Agent::Ready, root: false, claude_auto_disabled: false, merges: super::merges(&need.project), trusted: true, github: need.github.then_some(github) }
    }
}

#[cfg(test)]
fn look(need: &Need) -> Facts { stand_in::facts(need) }

#[cfg(not(test))]
fn look(need: &Need) -> Facts {
    // Each may wait on a process or the network. Side by side they take as long as the slowest.
    std::thread::scope(|scope| {
        let agent = scope.spawn(|| agent(&need.harness));
        let github = need.github.then(|| {
            let gh = scope.spawn(crate::github_process::queued(|| match crate::github::connection_status(Some(&need.project)).state {
                "connected" => Gh::Connected,
                "missing" => Gh::NotInstalled,
                "signed_out" => Gh::SignedOut,
                _ => Gh::Unknown,
            }));
            let push = scope.spawn(crate::github_process::queued(|| push(&need.project)));
            (gh, push)
        });
        let set = |key: &str| crate::git::run(&need.project, &["config", "--get", key]).is_ok_and(|value| !value.trim().is_empty());
        Facts {
            // A run's Claude Code starts in a terminal (`run_tab`).
            root: need.harness == "claude" && crate::harness::claude::root::refuses_bypass(&need.project, crate::harness::claude::root::Start::Terminal),
            claude_auto_disabled: need.harness == "claude" && crate::harness::claude::root::auto_mode_disabled(&need.project),
            merges: merges(&need.project),
            trusted: !need.asks_trust || crate::store::configuration::is_agent_trusted(&need.project),
            github: github.map(|(gh, push)| GithubFacts {
                gh: gh.join().unwrap_or(Gh::Unknown),
                push: push.join().unwrap_or(Push::Unknown),
                name: set("user.name"),
                email: set("user.email"),
                account: super::ticket_claims::somebody_signed_in(),
            }),
            agent: agent.join().unwrap_or(Agent::Unknown),
        }
    })
}

#[cfg(not(test))]
fn agent(harness: &str) -> Agent {
    use crate::harness::readiness::State;
    if !crate::harness::offered().iter().any(|agent| agent.id == harness && agent.available) { return Agent::NotInstalled; }
    match crate::harness::readiness::check(harness).state {
        State::Ready => Agent::Ready,
        State::Missing => Agent::NotInstalled,
        State::SignedOut => Agent::SignedOut,
        State::Unknown => Agent::Unknown,
    }
}

/// Rehearse a push. Reading a public repository needs no credential, so only
/// this says whether a pull request could be opened from here.
pub(super) fn push(project: &Path) -> Push {
    let Some(remote) = crate::git::remote_url(project).map(|_| crate::git::preferred_remote(project)) else { return Push::NoRemote };
    match crate::git::run_within(project, &["push", "--dry-run", "--no-verify", "--quiet", "--", &remote, REHEARSED], PUSH_WITHIN, &|| false) {
        Ok(()) => Push::Allowed,
        Err(crate::git::RunError::Failed(said)) if refused(&said) => Push::Refused,
        Err(_) => Push::Unknown,
    }
}

/// Whether git's words say that the credential is the trouble, and not the network.
pub(super) fn refused(said: &str) -> bool {
    let said = said.to_ascii_lowercase();
    ["could not read username", "could not read password", "terminal prompts disabled", "authentication failed", "permission denied", "invalid username or", "permission to ", "error: 403", "host key verification failed", "write access to repository not granted"].iter().any(|words| said.contains(words))
}

#[cfg(test)]
mod tests;
