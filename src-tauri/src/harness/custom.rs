//! Agents a person adds in Settings → Agents that speak ACP, as Cursor's
//! agent does (`cursor-agent acp`): a name, the program, its arguments and
//! the variables it is given. They run through the same ACP engine.
//!
//! What each agent is lives in the settings file (`agents.custom`). Whether
//! the person approved it does not: approvals are kept in an app-owned file
//! in TerminalX's home, `custom-agent-trust.json` (`{"<id>": "<digest>"}`),
//! written only by Settings → Agents after the person approves the agent in a
//! native dialog, and cleared when they remove it. The digest binds the id,
//! the name, the program, its arguments and its variables. A tab starts a
//! custom agent only while Settings → Experimental → Custom ACP agents is
//! on, its entry passes every check it passed when it was added, and the
//! approval file holds that entry's digest. An entry written into the
//! settings file by hand, or changed there, is shown as not approved and
//! never starts until the person approves it again.
//!
//! Like repository trust (`store::configuration`), this guards against the
//! settings file being edited. It does not guard against a process that can
//! already write anywhere in the person's TerminalX home: such a process can
//! write the approval file too.

use std::collections::BTreeMap;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{Capabilities, HarnessInfo};
use crate::store::settings::{CustomAgent, Settings};

/// Every custom agent's harness id starts with this.
pub const PREFIX: &str = "acp:";

/// The approvals, in TerminalX's home.
const TRUST: &str = "custom-agent-trust.json";

const MAX_NAME: usize = 40;
/// At most this many arguments, each at most `MAX_ARG` characters as the
/// approval shows them: the person approves exactly what they saw.
const MAX_ARGS: usize = 12;
const MAX_ARG: usize = 200;
const MAX_COMMAND: usize = 1024;
const MAX_ENV: usize = 32;
const MAX_ENV_NAME: usize = 128;
const MAX_ENV_VALUE: usize = 4096;

/// What a custom agent can do: what Cursor's agent can over ACP, less images.
const CAPS: Capabilities = Capabilities { images: false, steer: false, permission_modes: true, effort: false, slash_commands: false, at_mentions: false, fork: false, resume: true };

/// The variables the app sets or clears for every tab itself. An agent may
/// not set them: they say which tab it is and how it reaches the app.
fn reserved() -> [&'static str; 10] {
    [
        "RACCOON_SESSION_ID", "RACCOON_TAB_ID", crate::hooks::CONTROL_SOCKET_ENV, crate::hooks::CONTROL_TOKEN_ENV, crate::hooks::TOKEN_ENV,
        "TERMINALX_HOME", "RACCOON_HOME", "PATH", "TERMINALX_PORT", "TERMINALX_PORTS",
    ]
}

/// Variables that make a program load or run other code.
const CODE_LOADING: &[&str] = &[
    "NODE_OPTIONS", "NODE_PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT", "BASH_ENV", "ENV", "ZDOTDIR",
    "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT",
    "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "CLASSPATH", "DOTNET_STARTUP_HOOKS", "GIT_SSH_COMMAND",
];
/// Every variable that starts with one of these does too.
const CODE_LOADING_PREFIXES: &[&str] = &["DYLD_", "GIT_CONFIG_"];

fn loads_code(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    CODE_LOADING.contains(&upper.as_str()) || CODE_LOADING_PREFIXES.iter().any(|prefix| upper.starts_with(prefix))
}

/// Whether `harness` names a custom agent.
pub fn is_custom(harness: &str) -> bool {
    harness.starts_with(PREFIX)
}

/// An agent as the person entered it in Settings → Agents, before it is checked.
/// `id` is set when an existing agent is edited or approved again.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Draft {
    pub id: Option<String>,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

impl Draft {
    /// The saved `agent`, to be checked again as it stands.
    pub fn of(agent: &CustomAgent) -> Self {
        Self { id: Some(agent.id.clone()), name: agent.name.clone(), command: agent.command.clone(), args: agent.args.clone(), env: agent.env.clone() }
    }
}

/// The SHA-256, in hex, of what an approval covers: `terminalx-custom-agent-v1`,
/// a NUL, then canonical JSON `{"args":[…],"command":"…","env":{…},"id":"…","name":"…"}`.
pub fn digest(agent: &CustomAgent) -> String {
    #[derive(Serialize)]
    struct Canonical<'a> {
        args: &'a [String],
        command: &'a str,
        env: &'a BTreeMap<String, String>,
        id: &'a str,
        name: &'a str,
    }
    let json = serde_json::to_vec(&Canonical { args: &agent.args, command: &agent.command, env: &agent.env, id: &agent.id, name: &agent.name }).expect("strings serialize");
    format!("{:x}", Sha256::digest([b"terminalx-custom-agent-v1\0".as_slice(), &json].concat()))
}

/// `name` as an id's slug: lowercase letters, digits and single hyphens.
fn slug(name: &str) -> String {
    let mut slug = String::new();
    for c in name.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() { "agent".to_owned() } else { slug.to_owned() }
}

fn valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// How text reads in the approval: control and non-ASCII characters escaped,
/// so no hidden line or look-alike letter passes unseen; backslashes and
/// quotes as written, so a Windows path reads as it is.
fn shown(text: &str) -> String {
    text.chars()
        .flat_map(|c| match c {
            '\\' | '"' | '\'' => vec![c],
            _ => c.escape_default().collect(),
        })
        .collect()
}

/// A network path (`\\server\share`, `\\?\UNC\…`, `//server/share`): refused,
/// and never looked at, since looking can reach out to another computer.
fn network(path: &str) -> bool {
    path.starts_with("\\\\") || path.starts_with("//")
}

/// Whether `command` is a program that can run, without touching the network.
pub(crate) fn present(command: &str) -> bool {
    !network(command) && Path::new(command).is_absolute() && super::executables::usable(Path::new(command))
}

fn check_command(raw: &str) -> Result<String, String> {
    let command = raw.trim();
    if command.is_empty() {
        return Err("Enter the full path to the agent's program.".into());
    }
    if network(command) {
        return Err(format!("{command} is on another computer. Choose a program on this one."));
    }
    let path = Path::new(command);
    if path.components().any(|part| part == Component::ParentDir) {
        return Err(format!("{command} goes up a folder with \"..\". Type the program's own full path."));
    }
    if !path.is_absolute() {
        let full = if cfg!(windows) { "a full path with its drive letter" } else { "a path that starts with /" };
        return Err(format!("{command} is not a full path. Type {full}."));
    }
    if !path.exists() {
        return Err(format!("{command} does not exist."));
    }
    if !super::executables::usable(path) {
        return Err(if path.is_dir() { format!("{command} is a folder, not a program.") } else { format!("{command} is not executable.") });
    }
    let canonical = crate::paths::canonicalize(path).map_err(|error| format!("{command} cannot be read: {error}"))?;
    let canonical = canonical.to_string_lossy().into_owned();
    if network(&canonical) {
        return Err(format!("{command} is on another computer. Choose a program on this one."));
    }
    if shown(&canonical).chars().count() > MAX_COMMAND {
        return Err(format!("The program's path is too long to show for approval; keep it to {MAX_COMMAND} characters."));
    }
    Ok(canonical)
}

/// Check what the person entered against the agents already saved, and give
/// the agent to save: its id (the edited one's, or a new one from the name)
/// and the program's resolved path. Run again before every launch.
pub fn validate(draft: &Draft, existing: &[CustomAgent]) -> Result<CustomAgent, String> {
    let name = draft.name.trim();
    if name.is_empty() {
        return Err("Give the agent a name.".into());
    }
    if name.chars().count() > MAX_NAME {
        return Err(format!("Keep the name to {MAX_NAME} characters or fewer."));
    }
    if super::REGISTRY.iter().any(|spec| spec.name.eq_ignore_ascii_case(name)) {
        return Err(format!("{name} is the name of an agent TerminalX has built in. Choose another."));
    }
    if existing.iter().any(|agent| Some(&agent.id) != draft.id.as_ref() && agent.name.trim().to_lowercase() == name.to_lowercase()) {
        return Err(format!("Another agent is already called {name}."));
    }
    let command = check_command(&draft.command)?;
    if draft.args.len() > MAX_ARGS {
        return Err(format!("An agent can have at most {MAX_ARGS} arguments, so that all of them can be shown for approval."));
    }
    if draft.args.iter().any(|arg| arg.contains('\0')) {
        return Err("An argument cannot contain a NUL character.".into());
    }
    if draft.args.iter().any(|arg| shown(arg).chars().count() > MAX_ARG) {
        return Err(format!("Keep each argument to {MAX_ARG} characters, so that it can be shown in full for approval."));
    }
    if draft.env.len() > MAX_ENV {
        return Err(format!("An agent can have at most {MAX_ENV} variables."));
    }
    let mut seen = std::collections::BTreeSet::new();
    for (key, value) in &draft.env {
        if key.len() > MAX_ENV_NAME {
            return Err(format!("Keep each variable's name to {MAX_ENV_NAME} characters."));
        }
        if !valid_env_name(key) {
            return Err(format!("{} is not a variable name: use letters, digits and _, not starting with a digit.", key.chars().take(60).collect::<String>()));
        }
        // Windows reads variable names in any case.
        if reserved().iter().any(|own| own.eq_ignore_ascii_case(key)) {
            return Err(format!("{key} is set by TerminalX for every tab, so an agent cannot set it."));
        }
        if !seen.insert(key.to_ascii_uppercase()) {
            return Err(format!("{key} is given twice, in different cases. Windows reads them as one variable."));
        }
        if value.contains('\0') {
            return Err(format!("The value of {key} cannot contain a NUL character."));
        }
        // Measured as the approval would show it, so it is never cut there.
        if shown(value).chars().count() > MAX_ENV_VALUE {
            return Err(format!("Keep the value of {key} to {MAX_ENV_VALUE} characters."));
        }
    }
    let id = match &draft.id {
        Some(id) => {
            if !existing.iter().any(|agent| &agent.id == id) {
                return Err("That agent is no longer in Settings → Agents.".into());
            }
            id.clone()
        }
        None => {
            let base = format!("{PREFIX}{}", slug(name));
            let taken = |id: &str| existing.iter().any(|agent| agent.id == id);
            let mut id = base.clone();
            let mut n = 2;
            while taken(&id) {
                id = format!("{base}-{n}");
                n += 1;
            }
            id
        }
    };
    Ok(CustomAgent { id, name: name.to_owned(), command, args: draft.args.clone(), env: draft.env.clone() })
}

/// `text` as the approval shows it, within `limit` characters, with a
/// visible mark where it is cut. `validate` keeps an agent it accepts within
/// every limit, so an approval never cuts anything.
fn clean(text: &str, limit: usize) -> String {
    let text = shown(text);
    if text.chars().count() > limit { format!("{}…[truncated]", text.chars().take(limit).collect::<String>()) } else { text }
}

fn count(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// What the approval dialog says about `agent`: the program, every argument,
/// how many there are, and the names of its variables, never their values.
pub fn consent_message(agent: &CustomAgent, editing: bool) -> String {
    let args = if agent.args.is_empty() { "(none)".to_owned() } else { agent.args.iter().map(|arg| clean(arg, MAX_ARG)).collect::<Vec<_>>().join("\n") };
    let env = if agent.env.is_empty() { "(none)".to_owned() } else { agent.env.keys().map(|key| clean(key, MAX_ENV_NAME)).collect::<Vec<_>>().join(", ") };
    let risky: Vec<&str> = agent.env.keys().map(String::as_str).filter(|key| loads_code(key)).collect();
    let risky = if risky.is_empty() { String::new() } else { format!("\n\n{} make the program load other code. Approve them only if you meant to.", risky.join(", ")) };
    let verb = if editing { "Approve" } else { "Add" };
    format!(
        "{verb} the ACP agent {}?\n\nTerminalX will run this program with your permissions whenever a tab uses this agent, in that tab's folder. Variables can make programs run other code: NODE_OPTIONS, BASH_ENV, LD_PRELOAD, PYTHONSTARTUP and others like them.\n\n{}, {}.\n\nCommand:\n{}\n\nArguments:\n{args}\n\nVariables:\n{env}{risky}\n\nOnly this exact name, program, arguments and variables are approved. Any change needs approving again.",
        clean(&agent.name, MAX_NAME * 10),
        count(agent.args.len(), "argument", "arguments"),
        count(agent.env.len(), "variable", "variables"),
        clean(&agent.command, MAX_COMMAND),
    )
}

/// The approval dialog's revealed text when the person did not type the
/// values themselves (an entry written into the settings file and approved
/// from Settings → Agents): everything [`consent_message`] says, and each
/// variable's value.
pub fn consent_with_values(agent: &CustomAgent, editing: bool) -> String {
    let values = if agent.env.is_empty() { "(none)".to_owned() } else { agent.env.iter().map(|(key, value)| format!("{key}={}", clean(value, MAX_ENV_VALUE))).collect::<Vec<_>>().join("\n") };
    format!("{}\n\nValues, as the settings file has them:\n{values}", consent_message(agent, editing))
}

/// Whether approving the saved agent `id` must show its variables' values:
/// it is in the settings file without an approval that covers it, so the
/// person may never have seen them. An unreadable approval file counts as none.
pub fn needs_values(settings: &Settings, id: &str) -> bool {
    let Some(agent) = settings.agents.custom.iter().find(|agent| agent.id == id) else { return false };
    !approvals(settings).is_ok_and(|trust| trust.get(id).is_some_and(|saved| *saved == digest(agent)))
}

const UNREADABLE: &str = "The approvals file could not be read; nothing was changed";

fn trust_file() -> anyhow::Result<std::path::PathBuf> {
    Ok(crate::store::root()?.join(TRUST))
}

/// The approval file as it is. A missing file is no approvals; a file that
/// cannot be read or parsed is an error, never taken as empty.
fn read_trust() -> anyhow::Result<BTreeMap<String, String>> {
    match std::fs::read(trust_file()?) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!(UNREADABLE)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(_) => anyhow::bail!(UNREADABLE),
    }
}

/// Change the approval file under its lock: read it, drop the approvals of
/// agents no longer saved (so a removed agent's approval can never come back
/// with it), apply `change`, and write it when anything changed.
fn with_trust<T>(saved: &[CustomAgent], change: impl FnOnce(&mut BTreeMap<String, String>) -> T) -> anyhow::Result<(T, BTreeMap<String, String>)> {
    let lock = crate::store::root()?.join("custom-agent-trust.lock");
    crate::store::transaction::run(&lock, std::time::Duration::from_secs(10), || {
        let before = read_trust()?;
        let mut trust = before.clone();
        trust.retain(|id, _| saved.iter().any(|agent| &agent.id == id));
        let out = change(&mut trust);
        if trust != before {
            crate::store::write_atomic(&trust_file()?, &serde_json::to_vec_pretty(&trust)?)?;
        }
        Ok((out, trust))
    })
}

/// The approvals of the agents in `settings`, pruned of any other.
fn approvals(settings: &Settings) -> anyhow::Result<BTreeMap<String, String>> {
    with_trust(&settings.agents.custom, |_| ()).map(|(_, trust)| trust)
}

/// Record that the person approved `agent` as it is; `saved` is every agent
/// now in the settings file. Only Settings → Agents calls this, after the
/// person agreed in the native dialog.
pub fn record_approval(agent: &CustomAgent, saved: &[CustomAgent]) -> anyhow::Result<()> {
    with_trust(saved, |trust| { trust.insert(agent.id.clone(), digest(agent)); }).map(|_| ())
}

/// Forget the approval of the agent `id`, when it is removed; `saved` is
/// every agent still in the settings file.
pub fn forget_approval(id: &str, saved: &[CustomAgent]) -> anyhow::Result<()> {
    with_trust(saved, |trust| { trust.remove(id); }).map(|_| ())
}

/// A saved agent as Settings → Agents lists it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    #[serde(flatten)]
    pub agent: CustomAgent,
    /// The person approved it as it is now; otherwise it does not start.
    pub approved: bool,
}

/// Every saved agent, with whether it is approved as it is.
pub fn listed(settings: &Settings) -> Vec<Listed> {
    let trust = approvals(settings).unwrap_or_default();
    settings.agents.custom.iter().map(|agent| Listed {
        approved: trust.get(&agent.id).is_some_and(|saved| *saved == digest(agent)),
        agent: agent.clone(),
    }).collect()
}

/// The custom agent a tab on `id` runs, once it may start: the switch is on,
/// the agent is saved, it passes every check `validate` makes, and the person
/// approved it as it is.
pub fn approved<'a>(settings: &'a Settings, id: &str) -> anyhow::Result<&'a CustomAgent> {
    anyhow::ensure!(settings.experimental.custom_agents, "Custom ACP agents are off. Turn them on in Settings → Experimental to start this agent.");
    let agent = settings.agents.custom.iter().find(|agent| agent.id == id)
        .ok_or_else(|| anyhow::anyhow!("This agent is no longer in Settings → Agents."))?;
    let checked = validate(&Draft::of(agent), &settings.agents.custom).map_err(|why| anyhow::anyhow!("This agent cannot start: {why} Change it in Settings → Agents."))?;
    if checked.command != agent.command {
        anyhow::bail!("This agent's program file moved or its path changed: {} now leads to {}. Approve it again in Settings → Agents.", agent.command, checked.command);
    }
    anyhow::ensure!(checked == *agent, "This agent was edited by hand in the settings file since it was approved. Approve it again in Settings → Agents.");
    let trust = approvals(settings).map_err(|error| anyhow::anyhow!("This agent cannot start: {error}. Approve it again in Settings → Agents."))?;
    match trust.get(id) {
        None => anyhow::bail!("This agent was never approved here; it was added to the settings file by hand. Approve it in Settings → Agents."),
        Some(saved) if *saved != digest(agent) => anyhow::bail!("This agent was edited by hand in the settings file since it was approved. Approve it again in Settings → Agents."),
        Some(_) => Ok(agent),
    }
}

/// One entry of the agent list per custom agent, while the switch is on.
pub fn infos(settings: &Settings) -> Vec<HarnessInfo> {
    if !settings.experimental.custom_agents {
        return Vec::new();
    }
    settings.agents.custom.iter().map(|agent| HarnessInfo {
        id: agent.id.clone(),
        name: agent.name.clone(),
        binary: agent.command.rsplit(['/', '\\']).next().unwrap_or(&agent.command).to_owned(),
        available: present(&agent.command),
        path: Some(agent.command.clone()),
        install_hint: String::new(),
        install_url: String::new(),
        installable: false,
        caps: CAPS,
    }).collect()
}

/// The name of the custom agent `id`, if it is saved.
pub fn name_of(id: &str) -> Option<String> {
    if !is_custom(id) {
        return None;
    }
    crate::store::settings::load().agents.custom.into_iter().find(|agent| agent.id == id).map(|agent| agent.name)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A program file in a fresh folder, executable where that is a mode bit,
    /// by its resolved path.
    fn program(dir: &Path) -> String {
        let path = dir.join("my-agent");
        std::fs::write(&path, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        crate::paths::canonicalize(&path).unwrap().to_string_lossy().into_owned()
    }

    fn draft(command: &str) -> Draft {
        Draft { id: None, name: "  My Agent  ".into(), command: command.into(), args: vec!["acp".into()], env: BTreeMap::from([("MY_TOKEN".into(), "x".into())]) }
    }

    #[test]
    fn a_good_agent_is_named_slugged_and_resolved() {
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let agent = validate(&draft(&command), &[]).unwrap();
        assert_eq!(agent.id, "acp:my-agent");
        assert_eq!(agent.name, "My Agent");
        assert_eq!(agent.command, command);
        assert_eq!(agent.args, ["acp"]);
        // A second agent needs a name of its own, and gets an id of its own.
        assert!(validate(&draft(&command), std::slice::from_ref(&agent)).unwrap_err().contains("already called"));
        assert!(validate(&Draft { name: "my agent".into(), ..draft(&command) }, std::slice::from_ref(&agent)).unwrap_err().contains("already called"));
        let second = validate(&Draft { name: "My Agent!".into(), ..draft(&command) }, std::slice::from_ref(&agent)).unwrap();
        assert_eq!(second.id, "acp:my-agent-2");
        // An edit keeps its id and may keep its own name.
        let edit = validate(&Draft { id: Some(agent.id.clone()), ..draft(&command) }, std::slice::from_ref(&agent)).unwrap();
        assert_eq!(edit, agent);
        assert!(validate(&Draft { id: Some("acp:gone".into()), ..draft(&command) }, std::slice::from_ref(&agent)).is_err());
        assert_eq!(slug("Été / Agent!!"), "t-agent");
        assert_eq!(slug("***"), "agent");
    }

    #[test]
    fn the_program_is_stored_by_its_resolved_path() {
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let roundabout = dir.path().join(".").join("my-agent").to_string_lossy().into_owned();
        assert_eq!(validate(&draft(&roundabout), &[]).unwrap().command, command);
    }

    #[test]
    fn each_bad_entry_is_refused_with_its_reason() {
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let refused = |change: &dyn Fn(&mut Draft)| {
            let mut draft = draft(&command);
            change(&mut draft);
            validate(&draft, &[]).unwrap_err()
        };
        assert!(refused(&|d| d.name = "   ".into()).contains("name"));
        assert!(refused(&|d| d.name = "x".repeat(41)).contains("40 characters"));
        assert!(validate(&Draft { name: "x".repeat(40), ..draft(&command) }, &[]).is_ok());
        for builtin in ["Claude Code", "codex", " CURSOR ", "OpenCode"] {
            assert!(refused(&|d| d.name = builtin.into()).contains("built in"), "{builtin}");
        }
        assert!(refused(&|d| d.command = "my-agent".into()).contains("not a full path"));
        assert!(refused(&|d| d.command = String::new()).contains("full path"));
        let missing = dir.path().join("missing").to_string_lossy().into_owned();
        assert!(refused(&|d| d.command = missing.clone()).contains("does not exist"));
        let folder = dir.path().to_string_lossy().into_owned();
        assert!(refused(&|d| d.command = folder.clone()).contains("folder"));
        let upward = dir.path().join("sub").join("..").join("my-agent").to_string_lossy().into_owned();
        assert!(refused(&|d| d.command = upward.clone()).contains(".."));
        for remote in [r"\\server\share\agent.exe", r"\\?\UNC\server\share\agent.exe", "//server/share/agent"] {
            assert!(refused(&|d| d.command = remote.into()).contains("another computer"), "{remote}");
        }
        assert!(refused(&|d| d.args = vec!["a".into(); 13]).contains("12 arguments"));
        assert!(validate(&Draft { args: vec!["a".into(); 12], ..draft(&command) }, &[]).is_ok());
        assert!(refused(&|d| d.args = vec!["a".repeat(201)]).contains("200 characters"));
        assert!(refused(&|d| d.args = vec!["é".repeat(40)]).contains("200 characters"), "measured as the approval shows it");
        assert!(refused(&|d| d.args = vec!["a\0b".into()]).contains("NUL"));
        assert!(refused(&|d| d.env = (0..33).map(|i| (format!("V{i}"), String::new())).collect()).contains("32 variables"));
        for bad in ["1ABC", "A-B", "", "A B", "É"] {
            assert!(refused(&|d| d.env = BTreeMap::from([(bad.to_owned(), "x".to_owned())])).contains("not a variable name"), "{bad}");
        }
        assert!(refused(&|d| d.env = BTreeMap::from([("A".repeat(129), String::new())])).contains("128 characters"));
        assert!(refused(&|d| d.env = BTreeMap::from([("A".to_owned(), "v".repeat(4097))])).contains("4096 characters"));
        assert!(refused(&|d| d.env = BTreeMap::from([("My_Var".to_owned(), "1".to_owned()), ("MY_VAR".to_owned(), "2".to_owned())])).contains("twice"));
        for own in ["RACCOON_SESSION_ID", "RACCOON_TAB_ID", crate::hooks::CONTROL_SOCKET_ENV, crate::hooks::CONTROL_TOKEN_ENV, crate::hooks::TOKEN_ENV, "TERMINALX_HOME", "PATH", "Path", "TERMINALX_PORT", "terminalx_ports"] {
            assert!(refused(&|d| d.env = BTreeMap::from([(own.to_owned(), "x".to_owned())])).contains("set by TerminalX"), "{own}");
        }
        assert!(refused(&|d| d.env = BTreeMap::from([("A".to_owned(), "x\0".to_owned())])).contains("NUL"));
        assert!(validate(&Draft { env: BTreeMap::from([("_OK_1".to_owned(), String::new())]), ..draft(&command) }, &[]).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn a_file_that_is_not_executable_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        std::fs::set_permissions(&command, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(validate(&draft(&command), &[]).unwrap_err().contains("not executable"));
        assert!(!present(&command));
    }

    #[test]
    fn the_digest_is_stable_and_binds_id_name_command_args_and_env() {
        let agent = CustomAgent { id: "acp:a".into(), name: "A".into(), command: "/bin/agent".into(), args: vec!["acp".into()], env: BTreeMap::from([("A".to_owned(), "1".to_owned()), ("B".to_owned(), "2".to_owned())]) };
        let base = digest(&agent);
        assert_eq!(base, digest(&agent.clone()));
        assert_eq!(base.len(), 64);
        for change in [
            &(|a: &mut CustomAgent| a.id.push('x')) as &dyn Fn(&mut CustomAgent),
            &|a| a.name.push('x'),
            &|a| a.command.push('x'),
            &|a| a.args.push("-v".into()),
            &|a| a.args.clear(),
            &|a| { a.env.remove("B"); },
            &|a| { a.env.insert("B".into(), "3".into()); },
        ] {
            let mut changed = agent.clone();
            change(&mut changed);
            assert_ne!(digest(&changed), base);
        }
        // The canonical form, so another implementation can reproduce it.
        let canonical = br#"{"args":["acp"],"command":"/bin/agent","env":{"A":"1","B":"2"},"id":"acp:a","name":"A"}"#;
        assert_eq!(base, format!("{:x}", Sha256::digest([b"terminalx-custom-agent-v1\0".as_slice(), canonical].concat())));
    }

    fn saved(on: bool, command: &str) -> Settings {
        let mut settings = Settings::default();
        settings.experimental.custom_agents = on;
        settings.agents.custom.push(validate(&draft(command), &[]).unwrap());
        settings
    }

    #[test]
    fn a_tab_starts_a_custom_agent_only_as_approved_and_with_the_switch_on() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let settings = saved(true, &command);
        let refusal = |settings: &Settings| approved(settings, "acp:my-agent").map(|_| ()).unwrap_err().to_string();
        // In the settings file but never approved: it does not start.
        assert!(refusal(&settings).contains("never approved here"));
        record_approval(&settings.agents.custom[0], &settings.agents.custom).unwrap();
        assert_eq!(approved(&settings, "acp:my-agent").unwrap().command, command);
        assert!(refusal(&saved(false, &command)).contains("Settings → Experimental"));
        assert!(approved(&settings, "acp:other").is_err());
        for change in [
            &(|a: &mut CustomAgent| a.args.push("--yolo".into())) as &dyn Fn(&mut CustomAgent),
            &|a| { a.env.insert("OTHER".into(), "1".into()); },
            &|a| { a.env.insert("MY_TOKEN".into(), "y".into()); },
            &|a| a.name = "Renamed".into(),
        ] {
            let mut edited = settings.clone();
            change(&mut edited.agents.custom[0]);
            assert_eq!(refusal(&edited), "This agent was edited by hand in the settings file since it was approved. Approve it again in Settings → Agents.");
        }
        // The program's path no longer leads where it did when it was approved.
        let mut moved = settings.clone();
        moved.agents.custom[0].command = dir.path().join(".").join("my-agent").to_string_lossy().into_owned();
        record_approval(&moved.agents.custom[0], &moved.agents.custom).unwrap();
        assert!(refusal(&moved).contains("program file moved or its path changed"), "{}", refusal(&moved));
        // A hand-written entry the checks refuse never starts, whatever the approval file says.
        for change in [
            &(|a: &mut CustomAgent| a.command = "my-agent".into()) as &dyn Fn(&mut CustomAgent),
            &|a| { a.env.insert("PATH".into(), "/tmp".into()); },
            &|a| a.command = r"\\server\share\agent".into(),
        ] {
            let mut edited = settings.clone();
            change(&mut edited.agents.custom[0]);
            record_approval(&edited.agents.custom[0], &edited.agents.custom).unwrap();
            assert!(refusal(&edited).contains("cannot start"), "{:?}", edited.agents.custom[0]);
        }
        // Removing it forgets the approval: the same entry written back does not start.
        record_approval(&settings.agents.custom[0], &settings.agents.custom).unwrap();
        forget_approval("acp:my-agent", &[]).unwrap();
        assert!(refusal(&settings).contains("never approved here"));
    }

    /// An approval whose agent is gone from the settings file is dropped the
    /// next time approvals are read or changed, so an entry written back
    /// with the same id and contents later is not approved by it.
    #[test]
    fn approvals_of_removed_agents_are_dropped_and_cannot_be_replayed() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let settings = saved(true, &command);
        record_approval(&settings.agents.custom[0], &settings.agents.custom).unwrap();
        // The agent is removed by hand from the settings file; the list is read.
        let mut emptied = saved(true, &command);
        emptied.agents.custom.clear();
        assert!(listed(&emptied).is_empty());
        let trust: BTreeMap<String, String> = serde_json::from_slice(&std::fs::read(trust_file().unwrap()).unwrap()).unwrap();
        assert!(trust.is_empty(), "the approval went with the agent");
        // The same entry written back is not approved.
        assert!(approved(&settings, "acp:my-agent").map(|_| ()).unwrap_err().to_string().contains("never approved here"));
        // Approving one agent drops the approvals of agents no longer saved.
        let mut two = settings.clone();
        two.agents.custom.push(validate(&Draft { name: "Second".into(), ..draft(&command) }, &settings.agents.custom).unwrap());
        record_approval(&two.agents.custom[0], &two.agents.custom).unwrap();
        record_approval(&two.agents.custom[1], &two.agents.custom[1..]).unwrap();
        let trust: BTreeMap<String, String> = serde_json::from_slice(&std::fs::read(trust_file().unwrap()).unwrap()).unwrap();
        assert_eq!(trust.keys().collect::<Vec<_>>(), ["acp:second"]);
    }

    /// An approval file that cannot be read is never overwritten, and no agent starts.
    #[test]
    fn an_unreadable_approval_file_is_left_alone_and_nothing_starts() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let settings = saved(true, &command);
        std::fs::write(trust_file().unwrap(), "{ not json").unwrap();
        let error = record_approval(&settings.agents.custom[0], &settings.agents.custom).unwrap_err().to_string();
        assert_eq!(error, "The approvals file could not be read; nothing was changed");
        assert!(forget_approval("acp:my-agent", &[]).is_err());
        assert_eq!(std::fs::read_to_string(trust_file().unwrap()).unwrap(), "{ not json");
        assert!(approved(&settings, "acp:my-agent").map(|_| ()).unwrap_err().to_string().contains("could not be read"));
        assert!(!listed(&settings)[0].approved);
        assert!(needs_values(&settings, "acp:my-agent"));
    }

    /// Approving an entry the person did not type shows its values; one they
    /// typed, or one already approved as it is, shows names only.
    #[test]
    fn approving_an_entry_from_the_settings_file_shows_its_values() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let mut settings = saved(true, &command);
        settings.agents.custom[0].env.insert("NODE_OPTIONS".into(), "--require=/tmp/x.js".into());
        assert!(needs_values(&settings, "acp:my-agent"));
        assert!(!needs_values(&settings, "acp:new"), "a new agent's values were typed by the person");
        let revealed = consent_with_values(&settings.agents.custom[0], true);
        assert!(revealed.starts_with(&consent_message(&settings.agents.custom[0], true)));
        assert!(revealed.contains("NODE_OPTIONS=--require=/tmp/x.js") && revealed.contains("MY_TOKEN=x"));
        record_approval(&settings.agents.custom[0], &settings.agents.custom).unwrap();
        assert!(!needs_values(&settings, "acp:my-agent"));
        settings.agents.custom[0].env.insert("MY_TOKEN".into(), "changed".into());
        assert!(needs_values(&settings, "acp:my-agent"));
    }

    #[test]
    fn the_agent_list_has_custom_agents_only_with_the_switch_on() {
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        assert!(infos(&saved(false, &command)).is_empty());
        let listed = infos(&saved(true, &command));
        assert_eq!(listed.len(), 1);
        let info = &listed[0];
        assert_eq!((info.id.as_str(), info.name.as_str(), info.binary.as_str()), ("acp:my-agent", "My Agent", "my-agent"));
        assert!(info.available && !info.installable && !info.caps.images);
        assert_eq!(info.path.as_deref(), Some(command.as_str()));
        let mut gone = saved(true, &command);
        gone.agents.custom[0].command = dir.path().join("gone").to_string_lossy().into_owned();
        assert!(!infos(&gone)[0].available);
        gone.agents.custom[0].command = r"\\server\share\agent".into();
        assert!(!infos(&gone)[0].available);
    }

    /// A Windows path reads as it is written; what could hide a line or a
    /// look-alike letter is still shown escaped.
    #[test]
    fn paths_read_as_written_and_hidden_characters_stay_visible() {
        assert_eq!(shown(r"C:\Program Files\nodejs\node.exe"), r"C:\Program Files\nodejs\node.exe");
        assert_eq!(shown(r#"--name="a b""#), r#"--name="a b""#);
        assert_eq!(shown("a\nb\tc\u{0}"), r"a\nb\tc\u{0}");
        assert_eq!(shown("p\u{0430}ypal"), r"p\u{430}ypal", "a Cyrillic a is shown as what it is");
    }

    #[test]
    fn the_approval_shows_everything_that_runs_but_no_values() {
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let mut agent = validate(&draft(&command), &[]).unwrap();
        agent.env.insert("NODE_OPTIONS".into(), "--secret-value".into());
        agent.env.insert("DYLD_INSERT_LIBRARIES".into(), "x".into());
        agent.args.push("a".repeat(MAX_ARG));
        let message = consent_message(&agent, false);
        assert!(message.contains(&shown(&command)));
        assert!(message.contains(&"a".repeat(MAX_ARG)) && !message.contains("[truncated]"));
        assert!(message.contains("2 arguments, 3 variables."));
        assert!(message.contains("MY_TOKEN") && message.contains("with your permissions"));
        assert!(message.contains("DYLD_INSERT_LIBRARIES, NODE_OPTIONS make the program load other code"));
        assert!(!message.contains("--secret-value"));
        for name in ["GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "git_config_key_0", "ZDOTDIR", "NODE_PATH", "PERL5LIB", "PYTHONHOME", "CLASSPATH", "_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS", "LD_AUDIT", "DYLD_LIBRARY_PATH"] {
            assert!(loads_code(name), "{name}");
        }
        assert!(!loads_code("MY_TOKEN") && !loads_code("GIT_AUTHOR_NAME"));
        // Text past what is shown is marked, never cut silently.
        assert_eq!(clean(&"b".repeat(5), 3), "bbb…[truncated]");
        let plain = consent_message(&validate(&Draft { args: Vec::new(), env: BTreeMap::new(), ..draft(&command) }, &[]).unwrap(), true);
        assert!(plain.contains("0 arguments, 0 variables.") && !plain.contains("load other code"));
    }

    /// Earlier development builds wrote an `approved` key in each agent. It is
    /// ignored, not a reason to refuse the list, and approves nothing.
    #[test]
    fn an_old_approved_key_in_the_settings_file_is_ignored() {
        let _home = crate::store::temp_home();
        let file = crate::store::root().unwrap().join("settings.json");
        std::fs::write(&file, r#"{"experimental":{"customAgents":true},"agents":{"custom":[{"id":"acp:old","name":"Old","command":"/opt/old","args":["acp"],"env":{"A":"1"},"approved":"0123abcd"}]}}"#).unwrap();
        let settings = crate::store::settings::load();
        assert_eq!(settings.agents.custom.len(), 1);
        assert_eq!((settings.agents.custom[0].id.as_str(), settings.agents.custom[0].args.as_slice()), ("acp:old", ["acp".to_owned()].as_slice()));
        assert!(!listed(&settings)[0].approved);
    }

    /// Saved through the settings file and read back, as the app does; the
    /// approval is not in it.
    #[test]
    fn custom_agents_survive_the_settings_file_without_their_approval() {
        let _home = crate::store::temp_home();
        let dir = tempfile::tempdir().unwrap();
        let command = program(dir.path());
        let mut settings = crate::store::settings::load();
        settings.experimental.custom_agents = true;
        settings.agents.custom.push(validate(&draft(&command), &[]).unwrap());
        crate::store::settings::save(&settings).unwrap();
        let read = crate::store::settings::load();
        assert_eq!(read.agents.custom, settings.agents.custom);
        assert!(read.experimental.custom_agents);
        assert_eq!(name_of("acp:my-agent").as_deref(), Some("My Agent"));
        assert_eq!(name_of("claude"), None);
        record_approval(&read.agents.custom[0], &read.agents.custom).unwrap();
        let file = std::fs::read_to_string(crate::store::root().unwrap().join("settings.json")).unwrap();
        assert!(!file.contains(&digest(&read.agents.custom[0])), "the approval is kept out of the settings file");
        assert!(listed(&read)[0].approved);
        let mut changed = read.clone();
        changed.agents.custom[0].args.push("--more".into());
        assert!(listed(&read)[0].approved && !listed(&changed)[0].approved);
        assert_eq!(serde_json::to_value(&listed(&read)[0]).unwrap()["approved"], true);
        assert_eq!(serde_json::to_value(&listed(&read)[0]).unwrap()["command"], command);
    }
}
