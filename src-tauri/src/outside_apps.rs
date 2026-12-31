//! Apps on this computer that may use TerminalX: ChatGPT and Codex, Claude, Claude Code and Cursor (Settings → MCP
//! servers → Use TerminalX in another app).
//!
//! Such an app starts `terminalx mcp --full` by itself and speaks to it directly. Nothing listens on the network, no
//! address is needed and nobody signs in: connecting one is an entry named `terminalx` in the app's own list of
//! servers, and disconnecting it takes that entry out again.
//!
//! The entry is written only when a person presses Connect. Everything else in the file stays as it was, and an entry
//! of that name which this module did not write is somebody's own: it is reported, never replaced or removed.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::agent_configs::{self, FoundTarget, Homes, Managed};
use crate::mcp_server::{SERVER_NAME, TAB_ENV_VARS};

/// ChatGPT's desktop app and Codex read the same file, so they are one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutsideApp {
    Chatgpt,
    ClaudeDesktop,
    ClaudeCode,
    Cursor,
}

const ALL: [OutsideApp; 4] = [OutsideApp::Chatgpt, OutsideApp::ClaudeDesktop, OutsideApp::ClaudeCode, OutsideApp::Cursor];

/// What a connected app may do. Looking at projects, sessions, changes and terminals on this computer is always part
/// of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Access {
    /// Start sessions, send messages and change things.
    pub work: bool,
    pub machines: bool,
    pub cloud: bool,
}

impl Access {
    fn args(self) -> Vec<String> {
        let mut args = vec!["mcp", "--full"];
        if !self.work {
            args.push("--read-only");
        }
        if self.machines {
            args.push("--allow-machines");
        }
        if self.cloud {
            args.push("--allow-cloud");
        }
        args.into_iter().map(String::from).collect()
    }

    /// The access an entry of ours gives; `None` when the entry is not one of ours.
    fn of_args(args: &[String]) -> Option<Self> {
        let [first, second, rest @ ..] = args else { return None };
        if first != "mcp" || second != "--full" {
            return None;
        }
        let has = |flag: &str| rest.iter().any(|arg| arg == flag);
        Some(Self { work: !has("--read-only"), machines: has("--allow-machines"), cloud: has("--allow-cloud") })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Connection {
    None,
    Connected,
    /// It starts a TerminalX that is no longer there, or another copy of it, or lacks what this one writes. Connecting
    /// again puts that right.
    Outdated,
    /// The app has a server of this name that TerminalX did not add.
    TheirOwn,
    /// The app's file cannot be read, so it is left alone.
    Unreadable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutsideAppView {
    pub app: OutsideApp,
    /// The app, or its settings, are on this computer.
    pub installed: bool,
    /// Its file, as `~/…`.
    pub file: String,
    pub connection: Connection,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access: Option<Access>,
}

/// Where the apps keep their lists, and how they start TerminalX.
struct Places {
    homes: Homes,
    /// `~/Library/Application Support`, `%APPDATA%` or `~/.config`.
    config: PathBuf,
    applications: Vec<PathBuf>,
    program: PathBuf,
    /// A TerminalX that keeps its files elsewhere has to be told so again when another app starts it. It is told by an
    /// argument: ChatGPT starts the program without the variables its list names, and the program would then answer for
    /// the TerminalX in the usual folder, without a word about it.
    data_dir: Option<String>,
}

impl Places {
    fn current() -> Result<Self> {
        let homes = Homes::current()?;
        let applications = vec![PathBuf::from("/Applications"), homes.home.join("Applications")];
        // An AppImage runs from a folder that is gone when it closes; the file itself stays.
        let program = match std::env::var_os("APPIMAGE").filter(|_| cfg!(target_os = "linux")) {
            Some(image) => PathBuf::from(image),
            None => std::env::current_exe().context("locate this app")?,
        };
        let data_dir = match crate::store::state_home_env().filter(|home| !home.trim().is_empty()) {
            Some(home) => Some(std::path::absolute(home).context("locate this app's files")?.to_string_lossy().into_owned()),
            None => None,
        };
        Ok(Self { config: dirs::config_dir().context("no settings folder")?, homes, applications, program, data_dir })
    }

    fn file(&self, app: OutsideApp) -> PathBuf {
        match app {
            OutsideApp::Chatgpt => self.homes.codex_toml(),
            OutsideApp::ClaudeDesktop => self.config.join("Claude").join("claude_desktop_config.json"),
            OutsideApp::ClaudeCode => self.homes.claude_json.clone(),
            OutsideApp::Cursor => self.homes.home.join(".cursor").join("mcp.json"),
        }
    }

    fn installed(&self, app: OutsideApp) -> bool {
        let (bundles, folder): (&[&str], PathBuf) = match app {
            OutsideApp::Chatgpt => (&["ChatGPT.app", "Codex.app"], self.homes.codex_dir.clone()),
            OutsideApp::ClaudeDesktop => (&["Claude.app"], self.config.join("Claude")),
            OutsideApp::ClaudeCode => (&[], self.homes.claude_dir.clone()),
            OutsideApp::Cursor => (&["Cursor.app"], self.homes.home.join(".cursor")),
        };
        folder.is_dir() || self.file(app).is_file() || (cfg!(target_os = "macos") && self.applications.iter().any(|apps| bundles.iter().any(|bundle| apps.join(bundle).is_dir())))
    }

    /// The variables that tell a server which tab it was started in. Codex passes on only those an entry names, and a
    /// server that does not know of the tab would not refuse to work there, past the tab's own limits. Where this copy
    /// keeps its files is not among them: that the arguments say.
    fn told_of_the_tab(app: OutsideApp) -> Vec<String> {
        let names = TAB_ENV_VARS.iter().filter(|name| **name != "TERMINALX_HOME" && app == OutsideApp::Chatgpt);
        names.map(|name| name.to_string()).collect()
    }

    fn entry(&self, app: OutsideApp, access: Access) -> Managed {
        let mut args = access.args();
        if let Some(dir) = &self.data_dir {
            args.extend(["--data-dir".to_string(), dir.clone()]);
        }
        Managed::Command { command: self.program.to_string_lossy().into_owned(), args, env: BTreeMap::new(), passed: Self::told_of_the_tab(app) }
    }

    /// Whether an entry of ours starts this copy of TerminalX, on the files this copy uses.
    fn starts_this_one(&self, command: &str, args: &[String], env: &BTreeMap<String, String>) -> bool {
        let data_dir = args.iter().position(|arg| arg == "--data-dir").and_then(|at| args.get(at + 1));
        Path::new(command) == self.program && data_dir == self.data_dir.as_ref() && !env.contains_key("TERMINALX_HOME")
    }

    fn look(&self, app: OutsideApp) -> OutsideAppView {
        let file = self.file(app);
        let (connection, access) = match self.found(app) {
            Err(_) => (Connection::Unreadable, None),
            Ok(None) => (Connection::None, None),
            Ok(Some(FoundTarget::Url { .. })) => (Connection::TheirOwn, None),
            Ok(Some(FoundTarget::Command { command, args, env })) => match Access::of_args(&args) {
                None => (Connection::TheirOwn, None),
                Some(access) if self.starts_this_one(&command, &args, &env) && Self::told_of_the_tab(app).iter().all(|name| env.contains_key(name)) => (Connection::Connected, Some(access)),
                Some(access) => (Connection::Outdated, Some(access)),
            },
        };
        OutsideAppView { app, installed: self.installed(app), file: self.homes.pretty(&file), connection, access }
    }

    fn found(&self, app: OutsideApp) -> Result<Option<FoundTarget>> {
        agent_configs::server_named(&self.file(app), app == OutsideApp::Chatgpt, SERVER_NAME)
    }

    /// Whether the app's list may be changed: refused, in words for the person, where the entry is not ours.
    fn may_change(&self, app: OutsideApp) -> Result<()> {
        let view = self.look(app);
        match view.connection {
            Connection::TheirOwn => bail!("{} already has a server named “{SERVER_NAME}” that TerminalX did not add, so it was left as it is. Rename or remove it there, then try again.", view.file),
            Connection::Unreadable => Err(anyhow!("{} has a mistake in it, so it was left as it is. Correct the file, then try again.", view.file)),
            _ => Ok(()),
        }
    }

    fn connect(&self, app: OutsideApp, access: Access) -> Result<OutsideAppView> {
        self.may_change(app)?;
        agent_configs::sync_servers(&self.file(app), app == OutsideApp::Chatgpt, &[(SERVER_NAME.to_string(), self.entry(app, access))], &BTreeSet::new())
            .with_context(|| format!("{} could not be changed", self.homes.pretty(&self.file(app))))?;
        Ok(self.look(app))
    }

    fn disconnect(&self, app: OutsideApp) -> Result<OutsideAppView> {
        self.may_change(app)?;
        if self.found(app)?.is_some() {
            agent_configs::sync_servers(&self.file(app), app == OutsideApp::Chatgpt, &[], &BTreeSet::from([SERVER_NAME.to_string()]))
                .with_context(|| format!("{} could not be changed", self.homes.pretty(&self.file(app))))?;
        }
        Ok(self.look(app))
    }
}

async fn off_the_window<T: Send + 'static>(work: impl FnOnce(&Places) -> Result<T> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(move || work(&Places::current()?)).await.map_err(|error| format!("{error}"))?.map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn outside_apps_list() -> Result<Vec<OutsideAppView>, String> {
    off_the_window(|places| Ok(ALL.iter().map(|app| places.look(*app)).collect())).await
}

#[tauri::command]
pub async fn outside_apps_connect(app: OutsideApp, access: Access) -> Result<OutsideAppView, String> {
    off_the_window(move |places| places.connect(app, access)).await
}

#[tauri::command]
pub async fn outside_apps_disconnect(app: OutsideApp) -> Result<OutsideAppView, String> {
    off_the_window(move |places| places.disconnect(app)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const WORK: Access = Access { work: true, machines: false, cloud: false };

    fn places(home: &Path) -> Places {
        Places { homes: Homes::in_home(home), config: home.join("config"), applications: vec![home.join("Applications")], program: home.join("TerminalX.app/raccoon"), data_dir: None }
    }

    fn put(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn connecting_and_disconnecting_leaves_each_apps_file_as_it_was() {
        let home = tempfile::tempdir().unwrap();
        let places = places(home.path());
        let json = "{\n  \"globalShortcut\": \"\",\n  \"mcpServers\": {\n    \"mine\": {\n      \"command\": \"npx\",\n      \"args\": [\"thing\"]\n    }\n  }\n}\n";
        let toml = "# my own notes\nmodel = \"gpt\"\n\n[mcp_servers.mine]\ncommand = \"npx\" # keep\n";
        for app in ALL {
            let before = if app == OutsideApp::Chatgpt { toml } else { json };
            put(&places.file(app), before);
            assert_eq!(places.look(app).connection, Connection::None);

            let view = places.connect(app, WORK).unwrap();
            assert_eq!((view.connection, view.access), (Connection::Connected, Some(WORK)), "{app:?}");
            let text = fs::read_to_string(places.file(app)).unwrap();
            assert!(text.contains("raccoon") && text.contains("--full") && text.contains("mine"), "{text}");
            assert!(!text.contains("--read-only"));

            let view = places.connect(app, Access::default()).unwrap();
            assert_eq!(view.access, Some(Access::default()), "the access can be changed");

            assert_eq!(places.disconnect(app).unwrap().connection, Connection::None);
            let after = fs::read_to_string(places.file(app)).unwrap();
            assert!(after.contains("mine") && !after.contains("raccoon"));
            assert_eq!(after.contains("# my own notes"), before.contains("# my own notes"));
        }
    }

    #[test]
    fn an_app_with_no_file_yet_gets_one() {
        let home = tempfile::tempdir().unwrap();
        let places = places(home.path());
        for app in ALL {
            assert!(!places.look(app).installed, "{app:?}");
            assert_eq!(places.connect(app, WORK).unwrap().connection, Connection::Connected, "{app:?}");
            assert!(places.look(app).installed);
        }
    }

    #[test]
    fn a_server_of_that_name_which_is_not_ours_is_left_alone() {
        let home = tempfile::tempdir().unwrap();
        let places = places(home.path());
        let theirs = "{\"mcpServers\": {\"terminalx\": {\"command\": \"my-own-thing\", \"args\": [\"mcp\"]}}}";
        put(&places.file(OutsideApp::Cursor), theirs);
        assert_eq!(places.look(OutsideApp::Cursor).connection, Connection::TheirOwn);
        assert!(places.connect(OutsideApp::Cursor, WORK).unwrap_err().to_string().contains("did not add"));
        assert!(places.disconnect(OutsideApp::Cursor).is_err());
        assert_eq!(fs::read_to_string(places.file(OutsideApp::Cursor)).unwrap(), theirs);
    }

    #[test]
    fn a_file_with_a_mistake_in_it_is_not_written_over() {
        let home = tempfile::tempdir().unwrap();
        let places = places(home.path());
        for app in ALL {
            put(&places.file(app), "{ not finished");
            assert_eq!(places.look(app).connection, Connection::Unreadable, "{app:?}");
            assert!(places.connect(app, WORK).is_err());
            assert_eq!(fs::read_to_string(places.file(app)).unwrap(), "{ not finished");
        }
    }

    #[test]
    fn an_entry_that_starts_another_copy_of_terminalx_is_outdated_and_connecting_again_mends_it() {
        let home = tempfile::tempdir().unwrap();
        let mut places = places(home.path());
        places.connect(OutsideApp::ClaudeDesktop, WORK).unwrap();
        places.program = home.path().join("Moved/raccoon");
        assert_eq!(places.look(OutsideApp::ClaudeDesktop).connection, Connection::Outdated);
        assert_eq!(places.connect(OutsideApp::ClaudeDesktop, WORK).unwrap().connection, Connection::Connected);
        places.data_dir = Some("/somewhere".into());
        assert_eq!(places.look(OutsideApp::ClaudeDesktop).connection, Connection::Outdated, "it would open another TerminalX's files");
    }

    #[test]
    fn files_kept_elsewhere_are_named_in_the_arguments_because_chatgpt_drops_the_variables() {
        let home = tempfile::tempdir().unwrap();
        let mut places = places(home.path());
        places.data_dir = Some("/somewhere else".into());
        for app in ALL {
            let view = places.connect(app, WORK).unwrap();
            assert_eq!((view.connection, view.access), (Connection::Connected, Some(WORK)), "{app:?}");
            let Some(FoundTarget::Command { args, env, .. }) = places.found(app).unwrap() else { panic!("{app:?}") };
            assert_eq!(args, ["mcp", "--full", "--data-dir", "/somewhere else"], "{app:?}");
            assert!(!env.contains_key("TERMINALX_HOME"), "{app:?}");
        }
    }

    #[test]
    fn codex_is_told_to_pass_on_which_tab_it_runs_in_and_an_entry_without_that_is_outdated() {
        let home = tempfile::tempdir().unwrap();
        let places = places(home.path());
        let file = places.file(OutsideApp::Chatgpt);
        put(&file, &format!("[mcp_servers.terminalx]\ncommand = \"{}\"\nargs = [\"mcp\", \"--full\"]\n", places.program.display()));
        let view = places.look(OutsideApp::Chatgpt);
        assert_eq!((view.connection, view.access), (Connection::Outdated, Some(WORK)));

        assert_eq!(places.connect(OutsideApp::Chatgpt, WORK).unwrap().connection, Connection::Connected);
        let written: toml::Table = toml::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        let named: Vec<&str> = written["mcp_servers"]["terminalx"]["env_vars"].as_array().unwrap().iter().filter_map(toml::Value::as_str).collect();
        for name in ["RACCOON_SESSION_ID", "RACCOON_TAB_ID", crate::hooks::CONTROL_SOCKET_ENV, crate::hooks::CONTROL_TOKEN_ENV] {
            assert!(named.contains(&name), "{name} is not passed on: {named:?}");
        }
        assert!(!named.contains(&"TERMINALX_HOME"), "the entry itself says where the files are");
        assert!(written["mcp_servers"]["terminalx"].get("env").is_none());
    }

    #[test]
    fn what_an_app_may_do_is_read_back_from_its_entry() {
        for access in [Access::default(), WORK, Access { work: true, machines: true, cloud: true }, Access { work: false, machines: true, cloud: false }] {
            assert_eq!(Access::of_args(&access.args()), Some(access));
        }
        assert_eq!(Access::of_args(&["mcp".into()]), None);
    }
}
