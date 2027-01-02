//! `terminalx-serve`: the TerminalX backend without a window. A cloud
//! workspace boots this instead of the legacy Electron AppImage under Xvfb,
//! so the agents in the cloud run the same harnesses, hooks socket, control
//! socket, transcript store and git/worktree code as the desktop app.
//!
//! A cloud workspace runtime redeems its bootstrap token (or refreshes the
//! stored credential) before anything else starts; see `cloud_bootstrap`.
//! It then records its memory baseline (`memory_baseline`) and reports its
//! activity to the API so an unused workspace can be suspended
//! (`cloud_activity`), fetches the agent credentials its agents run with
//! (`cloud_grants`), and installs the GitHub credential helper and `gh` shim
//! (`cloud_github`). Once its agent tabs are served it also carries sessions
//! started from an issue on to a pull request and a review, with no desktop
//! attached (`issue_pipeline::runtime`, #433).
//!
//! Not here yet:
//! - TODO(PRO-13): register with the relay as a host (outbound only) and serve
//!   the portable RPC surface from `BroadcastSink::subscribe`.
//! - The `terminalx` agent CLI, which is still built into the desktop binary
//!   only; agents in a cloud workspace reach this runtime through its control
//!   socket.

#[cfg(unix)]
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use base64::Engine as _;
use serde_json::json;

use tokio::sync::broadcast::error::RecvError;

use crate::issue_pipeline::runtime::RuntimeObserver;
use crate::sink::{BroadcastSink, EventSink};

const USAGE: &str = "\
terminalx-serve — the headless TerminalX runtime

Usage: terminalx-serve [options]

Options:
  --project-root <dir>   Register <dir> as a project and run agents in it
  --data-dir <dir>       State directory (sessions, transcripts, sockets);
                         defaults to $TERMINALX_HOME, else ~/.terminalx/data,
                         never the desktop app's ~/.raccoon
  --runtime-kind <kind>  local (default) or cloud-workspace; cloud-workspace
                         requires --project-root
  --relay-link <file>    Register with the relay as a host and serve the
                         workspace RPC (terminals, files, Git, sessions),
                         with the relay session read from a JSON file; for
                         local development and the relay integration test
                         (cloud workspaces get it from the bootstrap).
                         A local runtime without --project-root serves every
                         project it knows (machine/1)
  --self-test            Start, run one shell in a PTY, then exit
  --idle-grace-seconds N Local runtime idle grace (1–3600; default 60)
  --log-file <file>      Keep the log in <file>, with its stdout and stderr,
                         moving it to <file>.1 when it reaches 8 MB
  --service              Started by the user service: wait while another
                         runtime serves the data directory
  --portal-listen <addr> Serve the authenticated HTTP setup & board portal on
                         <host:port> (or set $TERMINALX_SERVE_PORTAL_LISTEN);
                         loopback only unless --portal-allow-remote is passed
  --portal-allow-remote  Allow --portal-listen on a non-loopback address
  -V, --version          Print the version
  -h, --help             Print this help

A cloud-workspace runtime bootstraps from $TERMINALX_CLOUD_WORKSPACE_BOOTSTRAP_ORIGIN
and $TERMINALX_CLOUD_WORKSPACE_BOOTSTRAP_TOKEN_PATH when they are set. It exits
with 3 when the server rejects the token or credential for good. A runtime
older than the one that wrote its data directory exits with 78.

The agent CLIs' hooks call back into this binary as `terminalx-serve hook
<Event>` and `terminalx-serve statusline`; Git and the `gh` shim of a cloud
workspace as `terminalx-serve github-auth`.";

/// What the runtime is serving, reported by `status` on the control socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeKind {
    Local,
    CloudWorkspace,
}

impl RuntimeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::CloudWorkspace => "cloud-workspace",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Options {
    pub idle_grace_seconds: u64,
    pub project_root: Option<PathBuf>,
    pub data_dir: Option<PathBuf>,
    pub runtime_kind: RuntimeKind,
    pub self_test: bool,
    pub relay_link: Option<PathBuf>,
    pub log_file: Option<PathBuf>,
    /// The user service started it (`serve_cli::service`).
    pub service: bool,
    /// A handover record: this process was the runtime it replaces, and
    /// takes over what that one ran (#765).
    pub adopt: Option<PathBuf>,
    /// Optional authenticated HTTP portal bind address (`--portal-listen`).
    pub portal_listen: Option<std::net::SocketAddr>,
    /// Allow `--portal-listen` to bind a non-loopback address.
    pub portal_allow_remote: bool,
}

impl Options {
    /// A local runtime that serves every project of its machine through the
    /// relay (`machine/1`, PRO-340): a relay link and no project root.
    pub fn serves_machine(&self) -> bool {
        self.runtime_kind == RuntimeKind::Local && self.relay_link.is_some() && self.project_root.is_none()
    }

    /// A machine without the app: its version is neither the app's nor a
    /// cloud workspace's, so an older one can come to run on newer data.
    fn keeps_a_server(&self) -> bool {
        self.runtime_kind == RuntimeKind::Local && !self.self_test && std::env::var("TERMINALX_LOCAL_DESKTOP").as_deref() != Ok("1")
    }

    /// Whether this runtime carries its computer's own work (issue
    /// pipelines, automations, worktree retention): every local runtime but
    /// a development relay server for one root.
    fn runs_local_work(&self) -> bool {
        self.runtime_kind == RuntimeKind::Local && !self.self_test && (self.relay_link.is_none() || self.serves_machine())
    }

    /// Whether this runtime finds out after its start which cut-off turns go on by themselves.
    fn takes_up_cut_off_turns(&self, guest_mode: bool) -> bool {
        !guest_mode && !self.self_test && (self.runs_local_work() || self.runtime_kind == RuntimeKind::CloudWorkspace)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Serve(Options),
    Help,
    Version,
}

fn parse(args: &[String]) -> Result<Command> {
    let mut options =
        Options { idle_grace_seconds: crate::local_runtime::idle::DEFAULT_IDLE_REST.as_secs(), project_root: None, data_dir: None, runtime_kind: RuntimeKind::Local, self_test: false, relay_link: None, log_file: None, service: false, adopt: None, portal_listen: None, portal_allow_remote: false };
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => (flag, Some(value.to_string())),
            _ => (arg.as_str(), None),
        };
        let mut value = |name: &str| -> Result<String> {
            match inline.clone().or_else(|| args.next().cloned()) {
                Some(value) if !value.is_empty() => Ok(value),
                _ => bail!("{name} needs a value"),
            }
        };
        match flag {
            "-h" | "--help" => return Ok(Command::Help),
            "-V" | "--version" => return Ok(Command::Version),
            "--project-root" => options.project_root = Some(PathBuf::from(value(flag)?)),
            "--data-dir" => options.data_dir = Some(PathBuf::from(value(flag)?)),
            "--runtime-kind" => {
                options.runtime_kind = match value(flag)?.as_str() {
                    "local" => RuntimeKind::Local,
                    "cloud-workspace" => RuntimeKind::CloudWorkspace,
                    other => bail!("unknown runtime kind {other}; expected local or cloud-workspace"),
                }
            }
            "--relay-link" => options.relay_link = Some(PathBuf::from(value(flag)?)),
            "--log-file" => options.log_file = Some(PathBuf::from(value(flag)?)),
            "--adopt" => options.adopt = Some(PathBuf::from(value(flag)?)),
            "--self-test" if inline.is_none() => options.self_test = true,
            "--service" if inline.is_none() => options.service = true,
            "--portal-listen" => {
                let raw = value(flag)?;
                options.portal_listen = Some(raw.parse().with_context(|| format!("--portal-listen must be host:port, got {raw}"))?);
            }
            "--portal-allow-remote" if inline.is_none() => options.portal_allow_remote = true,
            "--idle-grace-seconds" => {
                options.idle_grace_seconds = value(flag)?.parse().context("idle grace must be seconds from 1 to 3600")?;
                if !(1..=3600).contains(&options.idle_grace_seconds) { bail!("idle grace must be seconds from 1 to 3600"); }
            }
            other => bail!("unknown argument {other}"),
        }
    }
    if options.runtime_kind == RuntimeKind::CloudWorkspace && options.project_root.is_none() {
        bail!("--runtime-kind cloud-workspace requires --project-root");
    }
    if options.adopt.is_some() && (options.runtime_kind != RuntimeKind::Local || options.self_test || options.relay_link.is_some()) {
        bail!("--adopt takes over a local runtime only");
    }
    if let Some(addr) = options.portal_listen {
        if !addr.ip().is_loopback() && !options.portal_allow_remote {
            bail!("refusing to bind the HTTP portal to non-loopback address {addr} without --portal-allow-remote");
        }
    }
    Ok(Command::Serve(options))
}

/// The binary's whole `main`. Returns the process exit code.
pub fn main() -> i32 {
    // What it starts (git, scripts) must not each flash a console window.
    #[cfg(windows)]
    crate::win::process::windowless_console();
    // Before anything reads stdin, a socket or the host key (#978 review).
    #[cfg(target_os = "linux")]
    crate::local_vm::guest::seal_key_holder();
    #[cfg(target_os = "linux")]
    if let Some(code) = crate::run_pty_supervisor() { return code; }
    if crate::startup::probe_cli() { return 0; }
    if let Some(code) = crate::mcp_server::run_mcp_cli() { return code; }
    if let Some(code) = crate::cloud_browser::run_stdio_cli() { return code; }
    #[cfg(unix)]
    if let Some(code) = crate::local_vm::attachment::run_stdio_cli() { return code; }
    #[cfg(unix)]
    if let Some(code) = crate::container_vm::run_stdio_cli() { return code; }
    #[cfg(unix)]
    if let Some(code) = crate::local_vm::desktop::run_cli() { return code; }
    // A hook process is short lived and answers before anything else starts.
    if crate::hooks::run_statusline_cli() || crate::hooks::run_hook_cli() {
        return 0;
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    #[cfg(unix)]
    if args.first().map(String::as_str) == Some("local-vm-rpc") {
        return crate::local_vm::guest::run_rpc_cli(&args[1..]);
    }
    // So is Git's credential helper and the `gh` shim (`cloud_github`).
    if args.first().map(String::as_str) == Some(crate::cloud_github::SUBCOMMAND) {
        return crate::cloud_github::run_cli(&args[1..]);
    }
    // Which handover records this binary reads, asked by the runtime it is
    // to replace (#765).
    #[cfg(unix)]
    if args.first().map(String::as_str) == Some(crate::local_runtime::handover::FORMATS_COMMAND) {
        println!("{}", crate::local_runtime::handover::probe_formats(&args));
        return 0;
    }
    // What a person runs on a headless server: service, pair, devices,
    // login, logout and update (PRO-353).
    if let Some(code) = crate::serve_cli::run(&args) {
        return code;
    }
    let options = match parse(&args) {
        Ok(Command::Serve(options)) => options,
        Ok(Command::Help) => {
            println!("{USAGE}\n\n{}", crate::serve_cli::USAGE);
            return 0;
        }
        Ok(Command::Version) => {
            println!("terminalx-serve {}", env!("CARGO_PKG_VERSION"));
            return 0;
        }
        Err(error) => {
            eprintln!("terminalx-serve: {error:#}\n\n{USAGE}");
            return 2;
        }
    };
    let mut logger = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"));
    #[cfg(unix)]
    if let Some(path) = &options.log_file {
        match crate::local_runtime::log_file::Log::install(path) {
            Ok(log) => { logger.target(env_logger::Target::Pipe(Box::new(log))); }
            Err(error) => eprintln!("terminalx-serve: cannot keep its log in {}: {error}", path.display()),
        }
    }
    logger.init();
    crate::local_runtime::fd_limit::raise_nofile_limit();
    let service = options.service;
    #[cfg(all(target_os = "macos", feature = "local-ui"))]
    let outcome = if options.runtime_kind == RuntimeKind::Local && !options.self_test
        && std::env::var("TERMINALX_LOCAL_DESKTOP").as_deref() == Ok("1")
        && !crate::local_vm::guest::Guest::installation_present().unwrap_or(true) {
        crate::local_runtime::platform::run(move || run(options))
    } else { run(options) };
    #[cfg(not(all(target_os = "macos", feature = "local-ui")))]
    let outcome = run(options);
    match outcome {
        Ok(()) => 0,
        Err(error) => {
            log::error!("terminalx-serve: {error:#}");
            if error.downcast_ref::<crate::cloud_bootstrap::Rejected>().is_some() {
                crate::cloud_bootstrap::REJECTED_EXIT_CODE
            } else if error.is::<crate::data_version::Newer>() {
                // launchd starts a service again after any failure, and has no
                // code that says otherwise: there it ends as one that is done.
                if cfg!(target_os = "macos") && service { 0 } else { crate::data_version::REFUSED_EXIT_CODE }
            } else {
                1
            }
        }
    }
}

/// Everything a running runtime owns; dropped in `shutdown`.
struct Runtime {
    _settings_watcher: crate::store::settings::file::Watcher,
    lifetime: Option<Arc<crate::local_runtime::Lifetime>>,
    sink: Arc<BroadcastSink>,
    host: Arc<crate::harness::host::Host>,
    terminals: Arc<crate::pty::Terminals>,
    manager: crate::session::SessionManager,
    /// The socket this runtime listens on and its agents dial: its own, never
    /// the data dir's published one, which another runtime may hold.
    socket: std::path::PathBuf,
    /// Control token minted for this runtime, reused by the authenticated portal when enabled.
    control_token: zeroize::Zeroizing<String>,
    /// Optional authenticated HTTP portal (`/setup`, `/api/setup/status`, `/board`).
    portal: Option<crate::serve_cli::portal::RunningPortal>,
    /// The hook and control sockets, as a handover passes them on (#765).
    #[allow(dead_code)]
    bridge: Arc<crate::hooks::Bridge>,
    project_root: Option<String>,
    /// Agent tabs of the project that were mid-turn when the previous
    /// runtime process ended (PRO-22), before they are reset to idle.
    interrupted: Vec<(String, String)>,
    /// What moves an issue's pipeline when a turn ends (#433); idle until
    /// the agent tabs are served.
    pipelines: Arc<RuntimeObserver>,
    #[cfg(unix)]
    guest: Option<Arc<crate::local_vm::guest::Guest>>,
    #[cfg(unix)]
    vm_supervisor: Option<crate::local_vm::supervisor::Supervisor>,
}

/// Become the program this service is started from, when that is another
/// version by now. Returns when it is not.
fn start_what_is_installed_now() -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let mut args = std::env::args_os();
        let program = args.next().map(PathBuf::from).filter(|program| program.is_absolute());
        let Some(program) = program else { return Ok(()) };
        let said = std::process::Command::new(&program).arg("--version").stdin(std::process::Stdio::null()).output();
        let own = format!("terminalx-serve {}", env!("CARGO_PKG_VERSION"));
        if said.is_ok_and(|said| said.status.success() && String::from_utf8_lossy(&said.stdout).trim() != own) {
            log::info!("{} is another version now; it takes this service's place", program.display());
            return Err(std::process::Command::new(&program).args(args).exec()).with_context(|| format!("start {}", program.display()));
        }
    }
    Ok(())
}

/// How many turns of the main loop (250 ms) lie between two looks for a
/// service that waits.
const MAKE_WAY_EVERY: u32 = 120;

/// Whether this runtime, which no service started, ends now so that the
/// installed service takes its place: one at least as new waits, no agent
/// works or asks, no terminal is open, and nothing else would be cut short.
fn makes_way(data: &std::path::Path, manager: &crate::session::SessionManager) -> bool {
    let Ok(own) = semver::Version::parse(env!("CARGO_PKG_VERSION")) else { return false };
    crate::data_version::may_take_over(data, &own)
        && !manager.has_active_ptys()
        && !manager.has_active_structured_agents()
        && !manager.has_background_work()
        && crate::issue_pipeline::engine::holding() == 0
        && nothing_would_be_cut()
        // What could not be saved yet is only here.
        && !crate::store::has_unsaved()
}

#[cfg(unix)]
fn nothing_would_be_cut() -> bool {
    crate::local_runtime::handover::unadoptable().is_empty() && crate::local_runtime::handover::at_work().is_empty()
}

#[cfg(not(unix))]
fn nothing_would_be_cut() -> bool {
    false
}

fn run(options: Options) -> Result<()> {
    // Every store path resolves from TERMINALX_HOME, so it is fixed before
    // anything reads it and before any thread starts.
    if let Some(dir) = &options.data_dir {
        std::fs::create_dir_all(dir).with_context(|| format!("create data dir {}", dir.display()))?;
        let dir = crate::paths::canonicalize(dir).with_context(|| format!("resolve data dir {}", dir.display()))?;
        std::env::set_var("TERMINALX_HOME", &dir);
    } else if crate::store::state_home_env().is_none() {
        // The default home belongs to the desktop app: its socket, control
        // token and tab statuses would all be taken over. The app always
        // names a home for the runtime it launches; anything else is a
        // headless install, whose home is ~/.terminalx/data (PRO-353).
        if std::env::var("TERMINALX_LOCAL_DESKTOP").as_deref() == Ok("1") {
            bail!("pass --data-dir (or set TERMINALX_HOME); terminalx-serve will not share the desktop app's ~/.raccoon");
        }
        let dir = crate::serve_cli::default_data_dir()?;
        crate::serve_cli::check_socket_room(&dir)?;
        // It holds the control token, the sockets and the host key's folder:
        // only this user may enter it.
        crate::machine_host::private_dir(&crate::serve_cli::install_root()?)?;
        crate::machine_host::private_dir(&dir)?;
        let dir = crate::paths::canonicalize(&dir).with_context(|| format!("resolve data dir {}", dir.display()))?;
        std::env::set_var("TERMINALX_HOME", &dir);
    }
    let data_dir = crate::store::root().context("open the state directory")?;
    let portal_listen = match options.portal_listen {
        Some(addr) => Some(addr),
        None => match std::env::var(crate::serve_cli::portal::PORTAL_LISTEN_ENV) {
            Ok(raw) if !raw.trim().is_empty() => {
                let addr: std::net::SocketAddr = raw
                    .trim()
                    .parse()
                    .with_context(|| format!("{} must be host:port, got {}", crate::serve_cli::portal::PORTAL_LISTEN_ENV, raw.trim()))?;
                Some(addr)
            }
            _ => None,
        },
    };
    #[cfg(unix)]
    let guest_mode = crate::local_vm::guest::Guest::installed_for_root(&data_dir)?;
    #[cfg(not(unix))]
    let guest_mode = false;
    if guest_mode && (options.runtime_kind != RuntimeKind::Local || options.relay_link.is_some() || options.project_root.is_some() || portal_listen.is_some()) {
        bail!("Pinned guest cannot expose cloud, relay or generic project routing");
    }
    // A pinned guest is replaced only by its host, never handed over in place.
    if guest_mode && options.adopt.is_some() {
        bail!("A pinned guest runtime is never handed over; it is replaced by its host");
    }
    crate::data_privacy::initialize();
    // A runtime taking over from the one this process was (#765) holds the
    // home already: its lock, its sockets and its terminals came with it.
    #[cfg(unix)]
    let mut adopted = match &options.adopt {
        Some(path) => Some(crate::local_runtime::handover::read(path).context("take over from the runtime this one replaces")?),
        None => None,
    };
    #[cfg(not(unix))]
    let mut adopted: Option<std::convert::Infallible> = None;
    let mut waited = false;
    let owner = match (&mut adopted, options.runtime_kind) {
        #[cfg(unix)]
        (Some(adopted), _) => Some(crate::local_runtime::Owner::adopt(adopted.owner()?)?),
        (_, RuntimeKind::Local) if options.service => {
            let (owner, had_to_wait) = crate::local_runtime::Owner::acquire_when_free(&data_dir)?;
            waited = had_to_wait;
            Some(owner)
        }
        (_, RuntimeKind::Local) => Some(crate::local_runtime::Owner::acquire(&data_dir)?),
        _ => None,
    };
    // Before anything opens a store: an older runtime ends here, and the
    // stores are copied for a newer one. After the wait above, since another
    // version may have run meanwhile.
    if options.keeps_a_server() && !guest_mode {
        if let Err(refused) = crate::data_version::open(&data_dir, &semver::Version::parse(env!("CARGO_PKG_VERSION"))?) {
            // While it waited an update may have put the right program where
            // the service starts it from: let that one take this place.
            drop(owner);
            if waited && refused.is::<crate::data_version::Newer>() {
                start_what_is_installed_now()?;
            }
            return Err(refused);
        }
    }
    let _owner = owner;
    // The identity comes first: nothing is served until the runtime knows
    // which workspace it is, and a rejected token stops here.
    let cloud = match options.runtime_kind {
        RuntimeKind::CloudWorkspace => bootstrap_cloud_workspace(&data_dir, options.self_test)?,
        RuntimeKind::Local => None,
    };
    let tokio = tokio::runtime::Builder::new_multi_thread().enable_all().build().context("start the async runtime")?;
    let _entered = tokio.enter();
    // Installed before any agent can start, so the first one already gets
    // the workspace's credentials once they arrive.
    if let (Some((cloud, origin)), false) = (&cloud, options.self_test) {
        start_agent_grants(cloud.clone(), origin);
        // Before anything reads `binpath::login_path`, which puts the `gh`
        // shim first.
        let workspace_id = cloud.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).workspace_id.clone();
        crate::cloud_github::install_at_boot(&data_dir.join(crate::cloud_bootstrap::STATE_DIR), origin, &workspace_id);
        // After the Git credential helper, which a fetch of a private ref
        // needs, and before any agent starts in a checkout.
        let environment_api = crate::cloud_bootstrap::HttpApi::new(origin);
        cloud.apply_environment(&environment_api);
        // A plan that arrives only on a later refresh (the first one after
        // the redeem failed, or the workspace was re-pinned) is applied then.
        let watched = cloud.clone();
        let spawned = std::thread::Builder::new().name("cloud-environment".into()).spawn(move || loop {
            std::thread::sleep(crate::cloud_bootstrap::REFRESH_INTERVAL);
            watched.apply_environment(&environment_api);
        });
        if let Err(error) = spawned {
            log::error!("start the environment checkout watcher: {error}");
        }
    }
    let mut runtime = start(&options, guest_mode, adopted, _owner.as_ref())?;
    if !options.self_test {
        // Warm login-shell PATH, CLI binary cache, and (when authenticated) a
        // primed Codex CLI executable in the background after cloud shims
        // and priority directories are installed.
        crate::binpath::warm_async();
        runtime.manager.structured_chat().prewarm_defaults_async();
    }
    if let (Some(addr), false) = (portal_listen, options.self_test) {
        let token = crate::serve_cli::portal::resolve_portal_token(&runtime.control_token)?;
        let config = crate::serve_cli::portal::PortalConfig {
            listen: addr,
            allow_remote: options.portal_allow_remote,
            token,
            data_dir: data_dir.clone(),
        };
        let swarms = runtime.manager.swarm_host().manager().clone();
        runtime.portal = Some(tokio.block_on(crate::serve_cli::portal::start(config, swarms))?);
    }
    if let (Some((cloud, origin)), false) = (&cloud, options.self_test) {
        report_activity(&runtime, cloud.clone(), origin);
        // An organization route that stops applying moves its tabs to the
        // next login between turns (PRO-310).
        let manager = runtime.manager.clone();
        crate::cloud_grants::on_organization_route_gone(move || manager.switch_organization_routes());
    }
    println!(
        "{}",
        json!({
            "type": "ready",
            "version": env!("CARGO_PKG_VERSION"),
            "runtimeKind": options.runtime_kind.as_str(),
            "projectRoot": runtime.project_root,
            "dataDir": data_dir,
            "socket": runtime.socket,
            "portalUrl": runtime.portal.as_ref().map(|portal| portal.url.as_str()),
            "cloudWorkspace": cloud.as_ref().map(|(cloud, _)| {
                let session = cloud.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                json!({
                    "workspaceId": session.workspace_id,
                    "relayHostId": session.relay_host_id,
                    "capabilities": crate::cloud_bootstrap::CAPABILITIES.split(',').collect::<Vec<_>>(),
                })
            }),
            "agentGrants": crate::cloud_grants::status_json(),
            "workspaceConfig": crate::cloud_config::status_json(),
        })
    );
    // The relay host: from the bootstrap in a cloud workspace, or from a
    // link file in development and tests.
    let mut link: Option<Arc<dyn crate::remote::host::RuntimeLink>> = match (&options.relay_link, &cloud) {
        (Some(path), _) => Some(Arc::new(crate::remote::host::FileLink::open(path).context("open the relay link")?)),
        (None, Some((cloud, origin))) => Some(Arc::new(crate::remote::bootstrap_link::BootstrapLink::new(cloud.clone(), origin))),
        (None, None) => None,
    };
    #[cfg(target_os = "linux")]
    if let (None, Some((cloud, origin)), false) = (&options.relay_link, &cloud, options.self_test) {
        crate::workspace_ssh_updater::start(cloud.clone(), origin);
    }
    // A local runtime hosts operating computers while the switch is on
    // (PRO-341): it opens nothing until then.
    if options.runtime_kind == RuntimeKind::Local && !options.self_test {
        let parts = crate::machine_host::Parts {
            sink: runtime.sink.clone(),
            terminals: runtime.terminals.clone(),
            sessions: runtime.manager.clone(),
            // With a relay link the agent tabs are the relay route's
            // (`start_cloud_agents`, below): one per state directory.
            agents: link.is_none().then(|| machine_agents(&runtime, &data_dir)),
        };
        let link_secret = link.as_ref().filter(|_| options.serves_machine()).map(|link| link.host_secret());
        let machine = crate::machine_host::MachineHost::start(&data_dir, parts, runtime.lifetime.clone(), options.serves_machine(), link_secret);
        // One key answers on every route of a machine.
        if let (Some(relay), true) = (link.take(), options.serves_machine()) {
            link = Some(crate::machine_host::KeyedLink::wrap(&machine, relay));
        }
    }
    // The self-test checks the local runtime only.
    let mut agents = None;
    // A root serves one workspace; none, on a local runtime, its machine.
    if let (Some(link), true, false) = (link, runtime.project_root.is_some() || options.serves_machine(), options.self_test) {
        let root = runtime.project_root.as_deref();
        agents = match start_cloud_agents(&runtime, root, &data_dir, cloud.as_ref(), options.relay_link.as_deref()) {
            Ok(agents) => {
                if options.runtime_kind == RuntimeKind::CloudWorkspace { runtime.manager.set_members(Arc::new(crate::cloud_agents::Members(Arc::downgrade(&agents)))); }
                Some(agents)
            }
            Err(error) => {
                log::error!("cloud agent tabs: {error:#}");
                None
            }
        };
        start_relay_host(&runtime, link, root, &data_dir, agents.clone());
    }
    // An archive asks for a final checkpoint before compute stops.
    if let (Some((cloud, origin)), false) = (&cloud, options.self_test) {
        crate::cloud_quiesce::spawn(cloud.clone(), origin, agents);
        // Hosted preview outbound tunnel (PRO-132): connects outbound to the
        // preview ingress using the runtime credential; opens zero inbound ports.
        let preview_cloud = cloud.clone();
        let preview_origin = origin.clone();
        tokio.spawn(async move {
            crate::preview_tunnel::spawn(preview_cloud, &preview_origin);
        });
    }
    let outcome = if options.self_test {
        self_test(&runtime, &tokio)
    } else {
        let loose = options.keeps_a_server() && !options.service && !guest_mode;
        let mut looked: u32 = 0;
        tokio.block_on(async {
            let signal = wait_for_shutdown_signal();
            tokio::pin!(signal);
            loop {
                tokio::select! {
                    _ = &mut signal => break,
                    _ = tokio::time::sleep(Duration::from_millis(250)) => {
                        #[cfg(all(target_os = "macos", feature = "local-ui"))]
                        if crate::local_runtime::platform::shutdown_requested() { break; }
                        if let Some(lifetime) = &runtime.lifetime {
                            crate::local_sharing::owner::reap(&runtime.manager);
                            runtime.manager.mobile.drain(&runtime.manager);
                            runtime.manager.history_downloads.reap();
                            lifetime.turned();
                        }
                        // A copy nobody installed makes way for the service
                        // that waits, once nothing would be cut short.
                        looked = looked.wrapping_add(1);
                        if loose && looked.is_multiple_of(MAKE_WAY_EVERY) && makes_way(&data_dir, &runtime.manager) {
                            log::info!("nothing goes on here and the installed service waits; it takes over");
                            break;
                        }
                        if runtime.lifetime.as_ref().is_some_and(|lifetime| lifetime.should_exit_checked(|| {
                            let snapshot = crate::local_runtime::idle::IdleRestSnapshot {
                                open_desktop_windows: lifetime.window.available(),
                                active_ptys: runtime.manager.has_active_ptys(),
                                // What could not be saved yet is only here.
                                active_structured_agents: runtime.manager.has_active_structured_agents() || crate::store::has_unsaved(),
                                // An enabled schedule/automation or held issue pipeline is a
                                // standing task, including between runs. Never abandon it.
                                active_schedules_or_automations: crate::issue_pipeline::engine::holding() != 0
                                    || crate::store::automations::list().map_or(true, |automations| automations.iter().any(|automation| automation.enabled)),
                                // An explicitly configured relay server, machine host, or live
                                // mobile link keeps the runtime alive.
                                active_relays_or_remote_links: options.relay_link.is_some()
                                    || crate::machine_host::installed().is_some_and(|host| host.keeps_runtime())
                                    || runtime.manager.mobile.has_active_links(),
                                active_background_work: runtime.manager.has_background_work()
                                    || local_vm_busy()
                                    || runtime.manager.idle_process_roots().is_none(),
                            };
                            !snapshot.is_idle()
                        }, || {
                            let Some(roots) = runtime.manager.idle_process_roots() else { return false };
                            match crate::local_runtime::idle::safe(&roots) {
                                Ok(true) => match crate::local_runtime::scrollback::save(&data_dir, &runtime.terminals) {
                                    Ok(()) => true,
                                    Err(error) => { log::warn!("retain idle terminal output: {error:#}"); false }
                                },
                                Ok(false) => false,
                                Err(error) => { log::warn!("classify idle runtime: {error:#}"); false }
                            }
                        })) { break; }
                    }
                }
            }
        });
        Ok(())
    };
    shutdown(&mut runtime, &data_dir);
    println!("{}", json!({ "type": "stopped", "ok": outcome.is_ok() }));
    outcome
}

/// Redeem or refresh, then keep the session fresh in the background. The
/// relay host registers with this session once the runtime is up.
fn bootstrap_cloud_workspace(data_dir: &std::path::Path, self_test: bool) -> Result<Option<(Arc<crate::cloud_bootstrap::Bootstrapped>, String)>> {
    use crate::cloud_bootstrap::{establish, Config, HttpApi, Policy};
    let Some(config) = Config::from_env(data_dir)? else {
        log::warn!("no cloud workspace bootstrap configured; serving without a cloud identity");
        return Ok(None);
    };
    let api = Arc::new(HttpApi::new(&config.origin));
    let cloud = Arc::new(establish(&config, api.as_ref(), &Policy::from_env())?);
    {
        let session = cloud.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        log::info!("cloud workspace {} bootstrapped as relay host {}", session.workspace_id, session.relay_host_id);
    }
    cloud.record_memory_baseline();
    if !self_test {
        cloud.clone().spawn_refresh_loop(api);
    }
    Ok(Some((cloud, config.origin)))
}

/// Enroll the grant key and keep the agents' cloud credentials fresh in the
/// background (`cloud_grants`).
fn start_agent_grants(cloud: Arc<crate::cloud_bootstrap::Bootstrapped>, origin: &str) {
    use crate::cloud_grants::{install, spawn_sync_loop, GrantStore, HttpGrantApi};
    let workspace_id = cloud.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).workspace_id.clone();
    let store = Arc::new(GrantStore::open(workspace_id));
    install(store.clone());
    let api = Arc::new(HttpGrantApi::new(origin, cloud.clone()));
    // The workspace's configuration rides on the same key and credential.
    let config = Arc::new(crate::cloud_config::ConfigStore::new(store.clone()));
    crate::cloud_config::install(config.clone());
    let rejected = cloud.clone();
    crate::cloud_config::spawn_sync_loop(config, api.clone(), move || rejected.is_rejected());
    spawn_sync_loop(store, api, move || cloud.is_rejected());
}

/// Tell the API about agent turns, terminal input and attached clients, so
/// it suspends the workspace only when nobody uses it (`cloud_activity`).
fn report_activity(runtime: &Runtime, cloud: Arc<crate::cloud_bootstrap::Bootstrapped>, origin: &str) {
    use crate::cloud_activity::{note, spawn_reporter, Counts, Kind};
    // A turn that starts or produces output publishes one of these. A
    // recovery marker is the runtime's own bookkeeping, not use.
    runtime.sink.listen("agent_work_started", Box::new(|_| note(Kind::AgentTurn)));
    runtime.sink.listen(
        "agent_event",
        Box::new(|payload| {
            #[derive(serde::Deserialize)]
            struct Event {
                payload: Tagged,
            }
            #[derive(serde::Deserialize)]
            struct Tagged {
                #[serde(rename = "type")]
                kind: String,
            }
            if serde_json::from_str::<Event>(payload).is_ok_and(|event| event.payload.kind != "recovery") {
                note(Kind::AgentTurn);
            }
        }),
    );
    let manager = runtime.manager.clone();
    let counts = move || {
        let (active_turns, pending_approvals) = manager.turn_counts();
        // An issue's pipeline pushing, opening a pull request or waiting for
        // its checks is work too, with no agent turn to show for it.
        Counts { active_turns: active_turns + crate::issue_pipeline::engine::holding(), pending_approvals }
    };
    // A bot's duty wakes a suspended workspace at its time (PRO-482).
    let waking = cloud.clone();
    let wake_api = crate::cloud_bootstrap::HttpApi::new(origin);
    crate::cloud_wake::spawn_reporter(move |report| {
        use crate::cloud_wake::Sent;
        if waking.is_rejected() {
            return Sent::Failed;
        }
        match waking.report_wake_at(&wake_api, report) {
            Ok(()) => Sent::Taken,
            Err(error) => {
                let described = crate::cloud_bootstrap::describe(&error);
                log::debug!("report the next bot wake: {described}");
                // An API from before terminalx-saas PRO-482 has no such
                // endpoint, and one that knows this workspace was made for a
                // ticket refuses.
                crate::cloud_wake::failure(&described)
            }
        }
    });
    let api = crate::cloud_bootstrap::HttpApi::new(origin);
    spawn_reporter(counts, move |report| {
        // The refresh loop notices a revoked credential; until it is
        // accepted again a report could only be refused.
        if cloud.is_rejected() {
            return false;
        }
        match cloud.report_activity(&api, report) {
            Ok(()) => true,
            Err(error) => {
                log::warn!("report activity: {}", crate::cloud_bootstrap::describe(&error));
                false
            }
        }
    });
}

/// Whether the Local VM supervisor has work a stop or idle exit must not cut off.
fn local_vm_busy() -> bool {
    #[cfg(unix)]
    { crate::local_vm::supervisor::has_work() }
    #[cfg(not(unix))]
    { false }
}

#[cfg(unix)]
type Inherited = Option<crate::local_runtime::handover::Adopted>;
#[cfg(not(unix))]
type Inherited = Option<std::convert::Infallible>;

/// Whether this runtime took over from the one it replaced (#765).
fn adopted_any(adopted: &Inherited) -> bool {
    adopted.is_some()
}

/// Register `--project-root` during boot. A corrupt `projects.json` is
/// quarantined (preserving exact bytes) rather than aborting server startup,
/// while `store::projects::list()` keeps returning `Err` on corrupt files.
fn register_boot_project_root(root: &std::path::Path) -> Result<String> {
    let root_str = root.to_string_lossy();
    match crate::store::projects::add(&root_str) {
        Ok(project) => Ok(project.path),
        Err(error) if error.chain().any(|cause| cause.is::<serde_json::Error>()) => {
            if let Ok(projects_path) = crate::store::projects::file_path() {
                let backup = crate::store::quarantine_corrupt_file(&projects_path, &format!("{error:#}"));
                log::warn!(
                    "corrupt projects.json during --project-root boot; quarantined={:?} root={} error={:#}",
                    backup,
                    root.display(),
                    error
                );
            } else {
                log::warn!(
                    "corrupt projects.json during --project-root boot; root={} error={:#}",
                    root.display(),
                    error
                );
            }
            match crate::store::projects::add(&root_str) {
                Ok(project) => Ok(project.path),
                Err(retry_error) => {
                    log::warn!(
                        "failed to register --project-root after quarantining projects.json; continuing boot root={} error={:#}",
                        root.display(),
                        retry_error
                    );
                    Ok(crate::store::projects::canonical_directory(&root_str)
                        .unwrap_or_else(|_| root_str.into_owned()))
                }
            }
        }
        Err(error) => Err(error).with_context(|| format!("register project {}", root.display())),
    }
}

/// The desktop's `setup`, less everything that needs a window. `adopted` is
/// what the runtime this process was handed over (#765): its terminals,
/// agent tabs and sockets are taken over before anything is served.
fn start(options: &Options, guest_mode: bool, adopted: Inherited, owner: Option<&crate::local_runtime::Owner>) -> Result<Runtime> {
    #[cfg(not(unix))]
    let _ = owner;
    #[cfg(unix)]
    let mut adopted = adopted;
    // What was handed over keeps its turn and its terminal.
    #[cfg(unix)]
    let (kept_tabs, kept_panes): (std::collections::HashSet<(String, String)>, std::collections::HashSet<String>) = adopted.as_ref().map(|adopted| (
        adopted.record.tabs.iter().map(|tab| (tab.session_id.clone(), tab.tab_id.clone())).collect(),
        adopted.record.panes.iter().map(|pane| pane.id.clone()).collect(),
    )).unwrap_or_default();
    #[cfg(not(unix))]
    let (kept_tabs, kept_panes) = { let _ = &adopted; (std::collections::HashSet::new(), std::collections::HashSet::new()) };
    // The sessions whose agents were handed over still running.
    #[cfg(unix)]
    let going_on: std::collections::HashSet<String> = adopted.as_ref().map(|adopted| adopted.record.tabs.iter()
        .filter(|tab| tab.cli.is_some() || tab.structured.is_some()).map(|tab| tab.session_id.clone()).collect()).unwrap_or_default();
    #[cfg(not(unix))]
    let going_on: std::collections::HashSet<String> = std::collections::HashSet::new();
    let handed_over = adopted_any(&adopted);
    // Before anything here reads what the chats were doing: an agent that outlived the last runtime still writes.
    #[cfg(unix)]
    crate::agents_left::begin(&crate::store::root()?);
    // Before anything here can begin a turn: what is open from before is not this runtime's.
    let started = crate::checkpoints::runtime_starts(kept_tabs.clone());
    let lifetime = (options.runtime_kind == RuntimeKind::Local && !guest_mode).then(|| {
        crate::local_runtime::Lifetime::starting(crate::local_runtime::idle::clamp_idle_rest(
            Duration::from_secs(options.idle_grace_seconds),
        ))
    });
    let project_root = match &options.project_root {
        Some(root) => Some(register_boot_project_root(root)?),
        None => None,
    };
    // Recovery is a new-owner operation, never an attachment operation. Do it
    // before either listener can accept a command that starts fresh work.
    let interrupted = if options.runtime_kind == RuntimeKind::Local {
        crate::store::index::stored()?.iter().flat_map(|session| {
            session.tabs.iter().filter(|tab| matches!(tab.status,
                crate::store::index::TabStatus::InProgress | crate::store::index::TabStatus::Waiting))
                .map(move |tab| (session.id.clone(), tab.id.clone()))
        }).filter(|tab| !kept_tabs.contains(tab)).collect()
    } else {
        project_root.as_deref().map(crate::cloud_agents::interrupted_tabs).unwrap_or_default()
    };
    if options.runs_local_work() && !guest_mode && !handed_over {
        if let Err(error) = crate::startup::forget_before_boot() { log::warn!("let go of the local checks a reboot ended: {error:#}"); }
    }
    // Read while the tabs still say what they were doing.
    let taken_up = match options.runs_local_work() && !guest_mode {
        true if handed_over => crate::automations::taken_up::after_handover(),
        true => crate::automations::taken_up::after_restart(),
        false => Vec::new(),
    };
    let mut left_waiting = crate::session::idle_orphaned_tabs_except(&kept_tabs, &kept_panes);
    // The runtime is the one writer of activity history (#767). Recover
    // local history before hooks can publish live activity.
    crate::store::activity::claim();
    let sink = Arc::new(BroadcastSink::new(1024));
    let settings_watcher = crate::store::settings::file::Watcher::start(sink.clone())?;
    let host = Arc::new(crate::harness::host::Host::new());
    let terminals = Arc::new(crate::pty::Terminals::new());
    if options.runtime_kind == RuntimeKind::Local && !adopted_any(&adopted) {
        crate::local_runtime::scrollback::restore(&crate::store::root()?, &terminals)?;
    }
    // The same socket and token its agents were given, when handed over.
    #[cfg(unix)]
    let control_endpoint = match &adopted {
        Some(adopted) => crate::hooks::ControlEndpoint::adopted(adopted.record.control.socket.clone(), adopted.record.control.token.clone()),
        None => crate::hooks::prepare_control()?,
    };
    #[cfg(not(unix))]
    let control_endpoint = crate::hooks::prepare_control()?;
    let pipelines = Arc::new(RuntimeObserver::default());
    if options.runtime_kind == RuntimeKind::Local {
        crate::local_runtime::permissions::enable();
    }
    let manager = crate::session::SessionManager::new(
        sink.clone(),
        pipelines.clone(),
        host.clone(),
        terminals.clone(),
        Arc::new(crate::harness::codex::models::Cache::default()),
        Arc::new(crate::status::StatusState::default()),
        control_endpoint.clone(),
    );
    // Load persisted swarms so turn completions wake/auto-park members across restarts.
    let _ = manager.swarm_host();
    if cfg!(target_os = "macos") && options.runtime_kind == RuntimeKind::Local && !options.self_test {
        if let Err(error) = crate::startup::start(manager.clone(), sink.clone(), handed_over) { log::error!("start local startup monitor: {error:#}"); }
    }
    manager.follow_pane_exits();
    // Automatic account switching (#981) and local auto-resume go on with the desktop window closed.
    if options.runtime_kind == RuntimeKind::Local && !options.self_test {
        manager.start_account_switching();
        manager.enable_local_auto_resume();
    }
    #[cfg(unix)]
    let guest = crate::local_vm::guest::Guest::installed(manager.clone(), sink.clone())?;
    // Terminals first, then the tabs whose CLIs run in them; the hooks those
    // CLIs fire are answered only once their tabs are there to hear them.
    #[cfg(unix)]
    let taken = match adopted.as_mut() {
        Some(adopted) => Some(take_over(adopted, &sink, &terminals, &manager)?),
        None => None,
    };
    // The window the runtime this one replaced knew, until a window registers here (PRO-468).
    #[cfg(unix)]
    if let (Some(adopted), Some(lifetime)) = (adopted.as_ref(), &lifetime) {
        lifetime.window.handed_over(adopted.record.window);
    }
    crate::workspace_setup::recover(&manager);
    // Dropped once it is known which turns go on by themselves; at once where none is looked at.
    let (turns_taken_up, taken_up_by) = std::sync::mpsc::channel::<()>();
    let mut turns_taken_up = options.takes_up_cut_off_turns(guest_mode).then_some(turns_taken_up);
    if !options.self_test {
        manager.swarm_host().settle_after_restart_soon(taken_up_by);
    }
    let hooked = manager.clone();
    // A cloud browser session never outlives its agent's CLI launch (PRO-209).
    let launches = manager.clone();
    crate::cloud_browser::set_liveness(move |session, tab, token| launches.cli_launch_alive(session, tab, token));
    let mut service = crate::control::ControlService::headless(
        sink.clone(),
        manager.clone(),
        control_endpoint.clone(),
        options.runtime_kind.as_str().into(),
    );
    #[cfg(unix)]
    { service = service.with_guest(guest.clone()); }
    if let Some(lifetime) = &lifetime {
        service = service.with_local_lifetime(lifetime.clone());
        lifetime.set_stream_socket(crate::local_runtime::stream::start(&control_endpoint, sink.clone(), terminals.clone(), lifetime.clone())?);
    }
    #[cfg(unix)]
    let vm_supervisor = if !options.self_test {
        lifetime.as_ref().map(|life| crate::local_vm::supervisor::Supervisor::start(life.clone())).transpose()?
    } else { None };
    #[cfg(unix)]
    if vm_supervisor.is_some() { service=service.with_vm_controller(); }
    let hook_lifetime = lifetime.clone();
    let served_endpoint = control_endpoint.clone();
    let control_token = zeroize::Zeroizing::new(control_endpoint.token.clone());
    let on_hook = move |frame| {
        let _request = match hook_lifetime.as_ref().map(|life| life.enter()).transpose() {
            Ok(request) => request,
            Err(_) => return crate::hooks::HookReply::refused("The runtime is stopping."),
        };
        hooked.on_hook(frame)
    };
    let on_control = move |request| service.handle(request);
    #[cfg(unix)]
    let (taken, served) = match taken {
        Some((sockets, waits, parked)) => ((waits, parked), crate::hooks::serve_adopted(control_endpoint, sockets, on_hook, on_control)),
        None => ((Vec::new(), HashMap::new()), crate::hooks::serve(control_endpoint, on_hook, on_control)),
    };
    #[cfg(not(unix))]
    let served = crate::hooks::serve(control_endpoint, on_hook, on_control);
    let (socket, bridge) = served.context("listen on the hook and control socket")?;
    log::info!("hook socket at {}", socket.display());
    if !options.self_test {
        // Before the first launch, which does not wait for it.
        crate::harness::claude::pty::ask_version();
    }
    // The decisions the handed-over hooks were waiting for are waited for here.
    #[cfg(unix)]
    {
        let (waits, mut parked) = taken;
        for wait in waits {
            match parked.remove(&wait.ask.request_id) {
                Some(stream) => manager.resume_decision(&bridge, wait, stream),
                None => log::warn!("no hook was waiting on handed-over card {} any more", wait.ask.request_id),
            }
        }
        if !parked.is_empty() {
            log::warn!("{} handed-over hook(s) waited on a card no tab holds; they are answered as refused", parked.len());
        }
    }
    if options.runtime_kind == RuntimeKind::CloudWorkspace && !options.self_test {
        manager.enable_cloud_auto_resume();
        let (manager, kept) = (manager.clone(), kept_tabs.clone());
        let turns_taken_up = turns_taken_up.take();
        let left_waiting = std::mem::take(&mut left_waiting);
        // Whose turns they were may only be judged once the workspace has said who may write.
        let spawned = std::thread::Builder::new().name("continue-cut-off-turns".into()).spawn(move || {
            let until = std::time::Instant::now() + crate::swarm_host::MEMBERS_KNOWN_WITHIN;
            while !manager.members_known() && std::time::Instant::now() < until { std::thread::sleep(Duration::from_millis(500)); }
            manager.continue_cut_off_turns(&kept, &Default::default());
            drop(turns_taken_up);
            manager.settle_left_waiting(&left_waiting);
        });
        if let Err(error) = spawned { log::error!("continue the turns that were cut off: {error}"); }
    }
    // A guest runtime runs only its guest work (PRO-114).
    if options.runs_local_work() && !guest_mode {
        manager.follow_terminals();
        let pipeline_host = Arc::new(crate::issue_pipeline::host::LocalHost::new(sink.clone(), manager.clone()));
        pipelines.attach(pipeline_host.clone());
        let automation_host = crate::automations::RuntimeHost { sink: sink.clone(), sessions: manager.clone() };
        pipelines.attach_local_automations(automation_host.clone());
        // Neither the run nor its pipeline is ended here: a ticket's work goes on.
        let automated: std::collections::HashSet<String> = taken_up.iter().map(|work| work.session_id.clone()).collect();
        let going_on = going_on.into_iter().chain(taken_up.iter().map(|work| work.session_id.clone())).collect();
        crate::automations::recover_open_runs_except(&automation_host, &going_on);
        crate::issue_pipeline::runtime::start_local(pipeline_host, handed_over, &taken_up.iter().map(|work| work.pipeline_id.clone()).collect());
        crate::automations::start_recovered_scheduler(automation_host, taken_up);
        if options.runtime_kind == RuntimeKind::Local && !options.self_test {
            // Their transcripts are read for it, which nothing here waits for.
            let (manager, kept) = (manager.clone(), kept_tabs.clone());
            let turns_taken_up = turns_taken_up.take();
            let left_waiting = std::mem::take(&mut left_waiting);
            let spawned = std::thread::Builder::new().name("continue-cut-off-turns".into()).spawn(move || {
                manager.continue_cut_off_turns(&kept, &automated);
                drop(turns_taken_up);
                manager.settle_left_waiting(&left_waiting);
                // Last, once it is known who goes on.
                manager.close_orphaned_turns(started, &kept, &automated);
            });
            if let Err(error) = spawned { log::error!("continue the turns that were cut off: {error}"); }
        }
        // Agents nobody is using are stopped, here where they run (#696).
        crate::idle_agents::start(manager.clone());
            std::thread::spawn(|| {
                if let Err(error) = crate::github::recover_workspace_prs() {
                    let detail = format!("{error:#}").to_lowercase();
                    let category = if detail.contains("auth") || detail.contains("login") || detail.contains("credential") {
                        "credentials"
                    } else if detail.contains("rate limit") {
                        "rate_limit"
                    } else {
                        "connection"
                    };
                    log::warn!("recover workspace PR history failed (category={category}; workspace details omitted)");
                    let message = if category == "credentials" {
                        "GitHub credentials need attention before pull-request data can be refreshed."
                    } else if category == "rate_limit" {
                        "GitHub rate limits prevented pull-request data from refreshing. We’ll retry on restart or workspace refresh."
                    } else {
                        "Some pull-request data couldn’t be refreshed because GitHub is unreachable. We’ll retry on restart or workspace refresh."
                    };
                    crate::store::activity::report_error(message.into());
                }
            });

    }
    // Where no cut-off turn is taken up.
    if !left_waiting.is_empty() {
        let manager = manager.clone();
        let spawned = std::thread::Builder::new().name("settle-left-waiting".into()).spawn(move || manager.settle_left_waiting(&left_waiting));
        if let Err(error) = spawned { log::error!("look at the chats that waited for a person: {error}"); }
    }
    if let Some(lifetime) = &lifetime {
        #[cfg(all(target_os = "macos", feature = "local-ui"))]
        crate::local_runtime::platform::install(&manager,lifetime,&(sink.clone() as Arc<dyn crate::sink::EventSink>));
        #[cfg(unix)]
        crate::store::environment::start(lifetime)?;
        #[cfg(unix)]
        crate::agent_keys::start(lifetime)?;
        lifetime.ready();
        // The installed service sees to its own version. Asked of its
        // definition and not of `--service`, which one that was set up by an
        // earlier version is not started with until this has written it anew.
        if options.keeps_a_server() && !guest_mode && crate::serve_cli::service::serves_data(&crate::store::root()?) {
            match crate::remote::machine_update::Environment::of_this_runtime(false) {
                Ok(environment) => crate::remote::machine_update::start_keeping_up(Arc::new(crate::remote::machine_update::MachineUpdates::new(environment, sink.clone()))),
                Err(error) => log::warn!("this server does not keep itself up to date: {error:#}"),
            }
        }
        if options.runs_local_work() {
            crate::local_runtime::workspaces::start_retention(manager.clone(), lifetime.clone());
        }
    }
    // From here on it can be handed over in its turn (#765).
    #[cfg(unix)]
    if let (Some(owner), true) = (owner, options.runtime_kind == RuntimeKind::Local && !guest_mode && options.relay_link.is_none() && !options.self_test) {
        crate::local_runtime::handover::install(crate::local_runtime::handover::Runtime {
            manager: manager.clone(), terminals: terminals.clone(), bridge: bridge.clone(), control: served_endpoint,
            home: crate::store::root()?, owner: owner.descriptor(),
        });
    }
    #[cfg(not(unix))]
    let _ = served_endpoint;
    // Ready: what was queued for the runtime this one replaced is answered.
    #[cfg(unix)]
    if adopted.is_some() {
        bridge.thaw();
    }
    Ok(Runtime { _settings_watcher: settings_watcher, lifetime, sink, host, terminals, manager, socket, control_token, portal: None, bridge, project_root, interrupted, pipelines,
        #[cfg(unix)] guest, #[cfg(unix)] vm_supervisor })
}

/// The hook sockets a handover brought, the cards its hooks wait on, and
/// those hooks' connections by card.
#[cfg(unix)]
type TakenOver = (crate::hooks::Adopted, Vec<crate::session::handover::Wait>, HashMap<String, std::os::unix::net::UnixStream>);

/// Take over the terminals and agent tabs the runtime this process was
/// handed over (#765). One that cannot be taken over is left running as it
/// is, and said so: nothing that was handed over is stopped here.
#[cfg(unix)]
fn take_over(adopted: &mut crate::local_runtime::handover::Adopted, sink: &Arc<BroadcastSink>, terminals: &Arc<crate::pty::Terminals>,
    manager: &crate::session::SessionManager) -> Result<TakenOver> {
    let record = &mut adopted.record;
    log::info!(
        "taking over {} terminal(s), {} agent tab(s), and {} structured agent(s) from runtime {}",
        record.panes.len(),
        record.tabs.len(),
        record.structured_agents.len(),
        record.from
    );
    // Before anything here starts a child of its own.
    let mut kept: std::collections::HashSet<u32> = record.panes.iter().filter_map(|pane| pane.pid).collect();
    kept.extend(record.structured_codex_servers.iter().map(|srv| srv.pipes.pid));
    kept.extend(
        record
            .structured_agents
            .iter()
            .filter_map(|agent| agent.pipes.as_ref())
            .map(|pipes| pipes.pid),
    );
    // Supervisors are this process's children too, and theirs to reap (#467).
    #[cfg(target_os = "linux")]
    kept.extend(record.panes.iter().filter_map(|pane| pane.supervisor.as_ref()).chain(record.supervised.iter().map(|launch| &launch.supervisor)).map(|supervisor| supervisor.state.supervisor()));
    crate::local_runtime::handover::reap_strays(&kept);
    let panes = std::mem::take(&mut record.panes);
    let retained = std::mem::take(&mut record.retained);
    let groups = std::mem::take(&mut record.groups);
    #[cfg(target_os = "linux")]
    let supervised = std::mem::take(&mut record.supervised);
    let tabs = std::mem::take(&mut record.tabs);
    let structured_codex_servers = std::mem::take(&mut record.structured_codex_servers);
    let structured_agents = std::mem::take(&mut record.structured_agents);
    let frames = std::mem::take(&mut record.frames);
    let decisions = std::mem::take(&mut record.decisions);
    // Before any tab taken over can record a change.
    crate::store::activity::carry_on(std::mem::take(&mut record.activity));
    let (own, published) = (record.control.own, record.control.published);
    let emit: Arc<dyn EventSink> = sink.clone();
    for pane in panes {
        let master = adopted.take(pane.fd)?;
        let id = pane.id.clone();
        #[cfg(target_os = "linux")]
        let supervised = match pane.supervisor { Some(supervisor) => Some((supervisor.state, adopted.take(supervisor.fd)?)), None => None };
        let frozen = crate::pty::FrozenPane {
            id: pane.id, master, pid: pane.pid, group: pane.group, explicit_command: pane.explicit_command, environment: pane.environment.unwrap_or_else(|| crate::store::environment::Stamp::unconfigured(&pane.cwd)), cwd: pane.cwd, created: pane.created,
            tty: pane.tty, cols: pane.cols, rows: pane.rows, scrollback: pane.scrollback, printed: pane.printed, screen: pane.screen,
            quiet: pane.quiet_ms.map(Duration::from_millis), title: pane.title, renamed: pane.renamed, docked: pane.docked,
            #[cfg(target_os = "linux")]
            supervised,
        };
        if let Err(error) = terminals.adopt(emit.clone(), frozen) {
            log::error!("take over the terminal {id}: {error:#}; its program runs on unwatched, or, under a supervisor whose channel is let go, is ended by it");
        }
    }
    terminals.adopt_rest(retained, groups);
    #[cfg(target_os = "linux")]
    for launch in supervised {
        let id = launch.id.clone();
        let socket = adopted.take(launch.supervisor.fd)?;
        if let Err(error) = terminals.adopt_supervised(&launch.id, launch.supervisor.state, socket) {
            log::error!("take over the supervised launch of {id}: {error:#}; its supervisor, its channel let go, ends what it runs");
        }
    }
    // Determine which structured agents can be fully adopted vs. drain_only
    // before restoring tabs so each adopted tab attaches cleanly to its live
    // structured session with zero event gap.
    let adoptable_codex_servers: std::collections::HashSet<u64> = structured_codex_servers
        .iter()
        .filter(|srv| {
            matches!(
                crate::structured_chat::handover::decode_codex_server_envelope(srv),
                crate::structured_chat::handover::DecodedCodexServer::V1(_)
            )
        })
        .map(|srv| srv.server_id)
        .collect();
    let mut adoptable_structured: std::collections::HashSet<String> = structured_agents
        .iter()
        .filter(|env| {
            crate::structured_chat::handover::is_envelope_adoptable(env, &adoptable_codex_servers)
        })
        .map(|env| {
            if !env.session_key.is_empty() {
                env.session_key.clone()
            } else {
                crate::structured_chat::tab_key(&env.session_id, &env.tab_id)
            }
        })
        .collect();
    // Tabs whose opaque structured metadata cannot be decoded (e.g. an unknown
    // future provider or task-call variant) degrade cleanly to `drain_only`.
    let mut force_drain_sessions: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    for tab in &tabs {
        if tab.structured.is_some() && tab.decode_structured().is_none() {
            let key = crate::structured_chat::tab_key(&tab.session_id, &tab.tab_id);
            adoptable_structured.remove(&key);
            force_drain_sessions.insert(key);
        }
    }
    let mut waits = Vec::new();
    for tab in tabs {
        let name = format!("{}/{}", tab.session_id, tab.tab_id);
        match manager.adopt_tab_with_structured(tab, &adoptable_structured) {
            Ok(waiting) => waits.extend(waiting),
            Err(error) => log::error!("take over the agent tab {name}: {error:#}; it starts afresh when next opened"),
        }
    }
    let mut adopted_sessions: std::collections::HashSet<String> = std::collections::HashSet::new();
    if !structured_codex_servers.is_empty() || !structured_agents.is_empty() {
        match manager.adopt_structured_handover_with_forced_drains(
            structured_codex_servers,
            structured_agents,
            &force_drain_sessions,
            |fd| adopted.take(fd),
        ) {
            Ok(report) => {
                if !report.adopted_sessions.is_empty()
                    || !report.drained_sessions.is_empty()
                    || !report.drained_servers.is_empty()
                {
                    log::info!(
                        "structured handover complete: {} adopted, {} drain_only session(s), {} drain_only server(s)",
                        report.adopted_sessions.len(),
                        report.drained_sessions.len(),
                        report.drained_servers.len()
                    );
                }
                adopted_sessions = report.adopted_sessions;
            }
            Err(error) => log::error!("take over structured agents: {error:#}"),
        }
    }
    // Reconcile all restored structured tabs against the set of sessions
    // actually adopted so any per-envelope adoption failure never leaves a
    // ghost open turn or orphaned permission card.
    let reconciled = manager.reconcile_adopted_structured_tabs(&adopted_sessions);
    if reconciled > 0 {
        log::warn!(
            "structured handover reconciled {reconciled} unadopted structured tab(s) back to idle"
        );
    }
    let sockets = crate::hooks::Adopted {
        own: adopted.take(own)?,
        published: match published { Some((listener, lock)) => Some((adopted.take(listener)?, adopted.take(lock)?)), None => None },
        held: frames.into_iter().map(|frame| Ok((std::os::unix::net::UnixStream::from(adopted.take(frame.fd)?), frame.line, frame.queued))).collect::<Result<_>>()?,
    };
    let parked = decisions.into_iter().map(|decision| Ok((decision.request_id, std::os::unix::net::UnixStream::from(adopted.take(decision.fd)?)))).collect::<Result<_>>()?;
    Ok((sockets, waits, parked))
}

/// Serve the workspace through the relay in the background, and report
/// each registration state as a JSON line on stdout.
/// Agent tabs, keys, the command mailbox and transcript checkpoints
/// (PRO-22). The mailbox API is the bootstrap's in a cloud workspace, or a
/// development link file's `mailbox` section.
fn start_cloud_agents(
    runtime: &Runtime,
    root: Option<&str>,
    data_dir: &std::path::Path,
    cloud: Option<&(Arc<crate::cloud_bootstrap::Bootstrapped>, String)>,
    relay_link: Option<&std::path::Path>,
) -> Result<Arc<crate::cloud_agents::CloudAgents>> {
    use crate::cloud_agents::{api::HttpMailboxApi, Identity, ManagerOps};
    let ops = Arc::new(ManagerOps { manager: runtime.manager.clone(), root: root.map(str::to_string) });
    let mut generation = 0;
    let api: Option<(Arc<HttpMailboxApi>, Identity)> = match (cloud, relay_link) {
        (Some((cloud, origin)), _) => {
            let session = cloud.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
            generation = crate::remote::host::token_identity(&session.relay_token).map(|id| id.runtime_generation).unwrap_or(0);
            let credential_source = cloud.clone();
            let credential: crate::cloud_agents::api::Credential = Arc::new(move || Some(credential_source.runtime_credential()));
            Some((
                Arc::new(HttpMailboxApi::new(origin, credential)),
                Identity { organization_id: session.organization_id, workspace_id: session.workspace_id },
            ))
        }
        (None, Some(path)) => dev_mailbox(path)?.map(|(origin, credential, identity)| {
            let credential = zeroize::Zeroizing::new(credential);
            let credential: crate::cloud_agents::api::Credential = Arc::new(move || Some(credential.clone()));
            (Arc::new(HttpMailboxApi::new(&origin, credential)), identity)
        }),
        (None, None) => None,
    };
    let http = api.as_ref().map(|(http, _)| http.clone());
    let api = api.map(|(http, identity)| (http as Arc<dyn crate::cloud_agents::api::MailboxApi>, identity));
    let agents = open_agents(ops, runtime.sink.clone(), &runtime.interrupted, data_dir, api, generation)?;
    // A machine's pipelines already run as its own (`runs_local_work`).
    let pipelines = root.is_some().then(|| start_issue_pipelines(runtime, &agents, http.clone().map(crate::cloud_agents::ticket::merge_server)));
    if let Some((cloud, _)) = cloud {
        watch_access(agents.clone(), cloud.clone());
        // A login brought or taken away changes what the tabs say (PRO-110).
        let weak = Arc::downgrade(&agents);
        crate::cloud_grants::on_sign_in_change(move || {
            if let Some(agents) = weak.upgrade() {
                agents.changed(None, false);
            }
        });
    }
    // Launch intents and scheduled runs are a cloud workspace's.
    if let (Some(http), Some(root), Some(pipelines)) = (http, root, pipelines) {
        start_launch(runtime, root, data_dir, http.clone(), &agents);
        start_scheduled_runs(runtime, root, data_dir, http, &agents, pipelines);
    }
    Ok(agents)
}

/// The agent tabs in `data_dir`, open and started: through `api`'s mailbox
/// when there is one, otherwise as live calls with receipts kept here.
fn open_agents(
    ops: Arc<crate::cloud_agents::ManagerOps>,
    sink: Arc<BroadcastSink>,
    interrupted: &[(String, String)],
    data_dir: &std::path::Path,
    api: Option<(Arc<dyn crate::cloud_agents::api::MailboxApi>, crate::cloud_agents::Identity)>,
    generation: u64,
) -> Result<Arc<crate::cloud_agents::CloudAgents>> {
    use crate::cloud_agents::CloudAgents;
    let agents = CloudAgents::open(&CloudAgents::state_dir(data_dir), ops, Some(sink), api, generation)?;
    agents.mark_interrupted_turns(interrupted);
    agents.start();
    Ok(agents)
}

/// What a machine's direct listener opens its agent tabs with when it builds
/// its own RPC (no relay link): every project of the machine, no mailbox.
/// They open when hosting is first on, maybe hours after this runtime
/// started, so they mark no turn interrupted: `Runtime::interrupted` is what
/// was mid-turn at startup, and those tabs may have run again since.
fn machine_agents(runtime: &Runtime, data_dir: &std::path::Path) -> crate::machine_host::OpenAgents {
    let (manager, sink, data_dir) = (runtime.manager.clone(), runtime.sink.clone(), data_dir.to_path_buf());
    Arc::new(move || {
        let ops = Arc::new(crate::cloud_agents::ManagerOps { manager: manager.clone(), root: None });
        open_agents(ops, sink.clone(), &[], &data_dir, None, 0)
    })
}

/// The stop this runtime was held still for has come and gone: with the
/// sign-ins of now, it takes work again.
pub(crate) fn on_wake(agents: &Arc<crate::cloud_agents::CloudAgents>, sign_ins: impl Fn() + Send + Sync + 'static) -> Arc<dyn Fn() + Send + Sync> {
    let agents = Arc::downgrade(agents);
    Arc::new(move || {
        sign_ins();
        if let Some(agents) = agents.upgrade() {
            agents.resume_work();
        }
    })
}

/// Carry a session started from an issue on to a pull request and a review
/// (#433) here in the workspace, with or without a desktop attached
/// (`issue_pipeline::runtime`). A session the pipeline opens is announced to
/// the agent tabs, so desktops list it like any other.
///
/// `server` is asked to merge what a ticket's pipeline has verified.
fn start_issue_pipelines(runtime: &Runtime, agents: &Arc<crate::cloud_agents::CloudAgents>, server: Option<crate::issue_pipeline::host::AskToMerge>) -> Arc<crate::issue_pipeline::host::LocalHost> {
    use crate::issue_pipeline::host::{LocalHost, TabAdded};
    let weak = Arc::downgrade(agents);
    let tab_added: TabAdded = Arc::new(move |tab_id| {
        if let Some(agents) = weak.upgrade() {
            agents.changed(Some(tab_id), true);
        }
    });
    let host = LocalHost::cloud_workspace(runtime.sink.clone(), runtime.manager.clone(), tab_added);
    let host = Arc::new(match server {
        Some(server) => host.with_merge_server(server),
        None => host,
    });
    runtime.pipelines.attach(host.clone());
    let stopping = Arc::downgrade(agents);
    let sleeper = crate::issue_pipeline::runtime::Sleeper {
        stopping: Arc::new(move || stopping.upgrade().is_some_and(|agents| agents.quiesced())),
        woke: on_wake(agents, crate::cloud_grants::woke),
    };
    crate::issue_pipeline::runtime::start(host.clone(), runtime.interrupted.clone(), sleeper);
    host
}

/// Consume the workspace's launch intent (PRO-21): its repositories, work
/// branch and first prompt, applied once (`cloud_agents::launch`).
fn start_launch(
    runtime: &Runtime,
    root: &str,
    data_dir: &std::path::Path,
    api: Arc<crate::cloud_agents::api::HttpMailboxApi>,
    agents: &Arc<crate::cloud_agents::CloudAgents>,
) {
    use crate::cloud_agents::launch::{GitCheckout, Launcher, ManagerStarter, Store};
    let launcher = Launcher {
        api,
        starter: Arc::new(ManagerStarter {
            manager: runtime.manager.clone(),
            sink: runtime.sink.clone(),
            root: root.to_string(),
            agents: Arc::downgrade(agents),
        }),
        checkout: Arc::new(GitCheckout::default()),
        store: Store::open(&crate::cloud_agents::CloudAgents::state_dir(data_dir)),
        incarnation: agents.receipts.incarnation().to_string(),
        root: std::path::PathBuf::from(root),
        cancel_poll: crate::cloud_agents::launch::CANCEL_POLL,
        clone_retry: crate::cloud_agents::launch::CLONE_RETRY.to_vec(),
    };
    let _ = std::thread::Builder::new().name("cloud-launch".into()).spawn(move || launcher.run());
}

/// Take the scheduled runs this workspace is woken for (PRO-37): one agent
/// turn each, reported, and ended at the schedule's limit
/// (`cloud_agents::scheduled`). One that carries a ticket goes on in its
/// pipeline, and is reported on until that ends (`cloud_agents::ticket`).
fn start_scheduled_runs(
    runtime: &Runtime,
    root: &str,
    data_dir: &std::path::Path,
    api: Arc<crate::cloud_agents::api::HttpMailboxApi>,
    agents: &Arc<crate::cloud_agents::CloudAgents>,
    host: Arc<crate::issue_pipeline::host::LocalHost>,
) {
    use crate::cloud_agents::scheduled::{ManagerAgent, Runner, Store, Timing};
    use crate::cloud_agents::ticket::{EnginePipelines, Keeper, KeeperTiming, TicketStore};
    let quiesced = Arc::downgrade(agents);
    let state = crate::cloud_agents::CloudAgents::state_dir(data_dir);
    let tickets = Arc::new(TicketStore::open(&state));
    let pipelines = Arc::new(EnginePipelines { host: host.clone(), manager: runtime.manager.clone() });
    let keeper = Keeper {
        api: api.clone(),
        pipelines: pipelines.clone(),
        store: tickets.clone(),
        approver: Arc::new(crate::cloud_activity::approver_attached),
        timing: KeeperTiming::default(),
    };
    let _ = std::thread::Builder::new().name("cloud-ticket".into()).spawn(move || keeper.run());
    let runner = Runner {
        api,
        agent: Arc::new(ManagerAgent::new(runtime.manager.clone(), runtime.sink.clone(), root.to_string(), Arc::downgrade(agents)).with_pipelines(host)),
        store: Store::open(&state),
        root: std::path::PathBuf::from(root),
        timing: Timing::default(),
        // No run is taken while the workspace's launch is still cloning its
        // repositories: the agent would start in a folder that is not there yet.
        paused: Arc::new(move || crate::cloud_activity::launches() > 0 || quiesced.upgrade().is_none_or(|agents| agents.quiesced())),
        hold: Arc::new(crate::cloud_agents::scheduled::working),
        approver: Arc::new(crate::cloud_activity::approver_attached),
        pipelines,
        tickets,
    };
    let _ = std::thread::Builder::new().name("cloud-scheduled-runs".into()).spawn(move || runner.run());
}

/// A development link file's mailbox: `(origin, runtime credential, identity)`.
fn dev_mailbox(path: &std::path::Path) -> Result<Option<(String, String, crate::cloud_agents::Identity)>> {
    let link: serde_json::Value = serde_json::from_slice(&std::fs::read(path).with_context(|| format!("read {}", path.display()))?)?;
    let Some(mailbox) = link.get("mailbox") else { return Ok(None) };
    let text = |name: &str| mailbox.get(name).and_then(serde_json::Value::as_str).map(str::to_string).with_context(|| format!("mailbox.{name} is required"));
    Ok(Some((
        text("origin")?,
        text("runtimeCredential")?,
        crate::cloud_agents::Identity { organization_id: text("organizationId")?, workspace_id: text("workspaceId")? },
    )))
}

/// Rotate the workspace content key when access narrows (contract §13): the
/// workspace becomes private, or an attachment is revoked.
fn watch_access(agents: Arc<crate::cloud_agents::CloudAgents>, cloud: Arc<crate::cloud_bootstrap::Bootstrapped>) {
    let snapshot = move || {
        let session = cloud.session.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let revoked: std::collections::BTreeSet<String> =
            session.revocations.iter().filter_map(|revocation| revocation.get("id").and_then(serde_json::Value::as_str).map(str::to_string)).collect();
        (session.access_mode, revoked)
    };
    let _ = std::thread::Builder::new().name("cloud-key-rotation".into()).spawn(move || {
        let (mut mode, mut revoked) = snapshot();
        loop {
            std::thread::sleep(Duration::from_secs(10));
            let (next_mode, next_revoked) = snapshot();
            let narrowed = mode == crate::cloud_bootstrap::AccessMode::Organization && next_mode == crate::cloud_bootstrap::AccessMode::Private;
            let newly_revoked = next_revoked.difference(&revoked).next().is_some();
            if narrowed || newly_revoked {
                match agents.rotate_key() {
                    Ok(key_id) => log::info!("rotated the workspace content key to {key_id} after access narrowed"),
                    Err(error) => log::error!("rotate the workspace content key: {error:#}"),
                }
            }
            mode = next_mode;
            revoked.extend(next_revoked);
        }
    });
}

fn start_relay_host(
    runtime: &Runtime,
    link: Arc<dyn crate::remote::host::RuntimeLink>,
    root: Option<&str>,
    data_dir: &std::path::Path,
    agents: Option<Arc<crate::cloud_agents::CloudAgents>>,
) {
    let sink = runtime.sink.clone();
    let terminals = runtime.terminals.clone();
    let manager = runtime.manager.clone();
    let serves_machine = root.is_none();
    let root = root.map(PathBuf::from);
    let devices = data_dir.join("run").join("remote-devices.json");
    tokio::spawn(async move {
        let served = match root {
            Some(root) => crate::remote::host::serve_workspace(link, root, sink, terminals, Some(manager), Some(devices), agents.clone()).await,
            None => {
                // The relay admits the machine's paired computers and passes
                // on its phones (PRO-341).
                let routes = crate::machine_host::installed().map(|machine| machine.clone() as Arc<dyn crate::remote::host::MachineRoutes>);
                crate::remote::host::serve_machine(link, sink, terminals, Some(manager), Some(devices), agents.clone(), routes).await
            }
        };
        let host = match served {
            Ok(host) => host,
            Err(error) => {
                log::error!("relay host: {error:#}");
                return;
            }
        };
        // The machine's direct listener serves this same RPC.
        // Paired computers get relay access through its registration (PRO-345).
        if let (true, Some(machine)) = (serves_machine, crate::machine_host::installed()) {
            machine.use_relay(&host);
            machine.use_rpc(host.rpc());
        }
        let mut status = host.status();
        loop {
            let current = status.borrow_and_update().clone();
            if let crate::remote::host::HostStatus::Registered { runtime_generation, .. } = &current {
                crate::cloud_activity::registered();
                // Lease after every registration (contract §11.4).
                if let Some(agents) = &agents {
                    agents.set_generation(*runtime_generation);
                    agents.poll.raise();
                }
            }
            println!("{}", json!({ "type": "relay", "status": current }));
            if status.changed().await.is_err() {
                return;
            }
        }
    });
}

fn shutdown(runtime: &mut Runtime, data_dir: &std::path::Path) {
    if let Some(portal) = &runtime.portal { portal.shutdown(); }
    if let Some(lifetime)=&runtime.lifetime { lifetime.begin_shutdown(); }
    #[cfg(unix)]
    if let Some(guest)=&runtime.guest {guest.shutdown();}
    runtime.manager.begin_shutdown();
    #[cfg(unix)]
    if let Some(supervisor)=&mut runtime.vm_supervisor {supervisor.shutdown();}
    let panes: Vec<_> = runtime.terminals.panes().into_iter().map(|pane| pane.id).collect();
    runtime.terminals.kill_all_and_wait(&panes, Duration::from_secs(5));
    runtime.terminals.flush_pending_snapshots();
    runtime.host.kill_all_and_wait(Duration::from_secs(5));
    // No agent is left that could need one, and nobody would take it back if
    // this runtime is never started again. A handover does not come here.
    if let Err(error) = crate::harness::claude::trust::ticket::take_back_all() {
        log::warn!("take back the folder answers of ticket runs: {error:#}");
    }
    // Hold the shared account session lock through the rest of shutdown so any
    // in-flight `AccountLink::fresh_session()` finishes saving `session.json`
    // and no new refresh begins before exit.
    let _account_lock = if crate::machine_account::session_path(data_dir).exists() {
        crate::machine_account::acquire_lock(data_dir, Duration::from_secs(5)).ok()
    } else {
        None
    };
    // After every agent has ended: the last time that what could not be saved is tried.
    if let Err(error) = crate::store::save_unsaved() {
        log::error!("what waited to be saved is lost: {error:#}");
    }
    if let Err(error) = crate::store::activity::shutdown() {
        log::error!("flush activity on exit: {error:#}");
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = term.recv() => {}
                }
            }
            Err(error) => {
                log::warn!("listen for SIGTERM: {error}");
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    // Best effort: these reach a runtime that runs in a console (a
    // `terminalx-serve` started from a terminal, or the service task). One the
    // desktop started detached has no console and hears none of them; it is
    // stopped over its control pipe (`runtime.stopAll`) or exits when idle.
    #[cfg(windows)]
    {
        use tokio::signal::windows::{ctrl_break, ctrl_close, ctrl_logoff, ctrl_shutdown};
        match (ctrl_break(), ctrl_close(), ctrl_logoff(), ctrl_shutdown()) {
            (Ok(mut brk), Ok(mut close), Ok(mut logoff), Ok(mut shutdown)) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = brk.recv() => {}
                    _ = close.recv() => {}
                    _ = logoff.recv() => {}
                    _ = shutdown.recv() => {}
                }
            }
            _ => {
                log::warn!("listen for console close, logoff and shutdown failed");
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    log::info!("shutting down");
}

const SELF_TEST_PANE: &str = "serve-self-test";
const SELF_TEST_TIMEOUT: Duration = Duration::from_secs(30);
const SELF_TEST_MARKER: &[u8] = b"terminalx-serve-42-ok";
const EXIT_DRAIN: Duration = Duration::from_secs(3);

/// Run the reader's login shell in a PTY, type one command into it and wait
/// for its answer and its exit: the same path an agent tab's CLI takes.
fn self_test(runtime: &Runtime, tokio: &tokio::runtime::Runtime) -> Result<()> {
    let mut events = runtime.sink.subscribe();
    let cwd = match &runtime.project_root {
        Some(root) => root.clone(),
        None => std::env::current_dir()?.to_string_lossy().into_owned(),
    };
    let sink: Arc<dyn EventSink> = runtime.sink.clone();
    let spec = crate::pty::PaneSpec { cwd: &cwd, cols: 80, rows: 24, command: None, env: &[] };
    runtime.terminals.spawn(sink, SELF_TEST_PANE, spec).context("spawn a shell PTY")?;
    // The marker only appears once `sh` has evaluated the arithmetic; the
    // echoed input line carries the unexpanded form. The line itself is
    // valid in fish and nushell as well as POSIX shells.
    runtime.terminals.write(SELF_TEST_PANE, b"sh -c 'echo terminalx-serve-$((6*7))-ok'; exit 0\n")?;
    let deadline = Instant::now() + SELF_TEST_TIMEOUT;
    let mut output = Vec::new();
    // The exit is reported by the waiter thread, the last output by the
    // reader thread as it drains the PTY: after the exit, the output still
    // gets a moment to arrive.
    let mut exited: Option<(Option<i64>, Instant)> = None;
    loop {
        let answered = contains(&output, SELF_TEST_MARKER)
            || runtime.terminals.read_output(SELF_TEST_PANE).is_some_and(|scrollback| contains(&scrollback, SELF_TEST_MARKER));
        match exited {
            Some((code, _)) if answered => {
                if code != Some(0) {
                    bail!("the shell answered but exited with {code:?}");
                }
                println!("{}", json!({ "type": "self-test", "pty": "ok", "shell": crate::pty::shell() }));
                return Ok(());
            }
            Some((code, at)) if at.elapsed() >= EXIT_DRAIN => {
                bail!("the shell exited with {code:?} without answering; output: {}", String::from_utf8_lossy(&output));
            }
            _ => {}
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            bail!("the shell did not answer and exit within {}s; output: {}", SELF_TEST_TIMEOUT.as_secs(), String::from_utf8_lossy(&output));
        }
        let wait = if exited.is_some() { remaining.min(Duration::from_millis(50)) } else { remaining };
        let event = match tokio.block_on(tokio::time::timeout(wait, events.recv())) {
            Ok(Ok(event)) => event,
            Ok(Err(RecvError::Lagged(skipped))) => {
                log::warn!("self-test skipped {skipped} events");
                continue;
            }
            Ok(Err(RecvError::Closed)) => bail!("the event stream closed"),
            Err(_elapsed) => continue,
        };
        let payload: serde_json::Value = serde_json::from_str(&event.payload)?;
        if payload["id"] != SELF_TEST_PANE {
            continue;
        }
        match &*event.event {
            "pty_data" => {
                let chunk = base64::engine::general_purpose::STANDARD.decode(payload["data"].as_str().unwrap_or_default())?;
                output.extend_from_slice(&chunk);
            }
            "pty_exit" => {
                let code = payload["code"].as_i64();
                log::info!("self-test shell exited with {code:?}");
                exited = Some((code, Instant::now()));
            }
            _ => {}
        }
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Used only by the desktop adapter's disposable IPC regression. Running
    // the same backend in a child avoids global store/env changes in Cargo.
    #[test]
    fn sharing_reply_owner_fixture() {
        let Some(root) = std::env::var_os("TERMINALX_TEST_SHARING_REPLY_OWNER") else { return };
        run(Options { idle_grace_seconds: 30, project_root: None,
            data_dir: Some(root.into()), runtime_kind: RuntimeKind::Local,
            self_test: false, relay_link: None, log_file: None, service: false, adopt: None,
            portal_listen: None, portal_allow_remote: false }).unwrap();
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn parses_the_cloud_workspace_invocation() {
        let parsed = parse(&args(&["--project-root", "/workspace", "--data-dir=/var/lib/terminalx", "--runtime-kind", "cloud-workspace"])).unwrap();
        assert_eq!(
            parsed,
            Command::Serve(Options {
                idle_grace_seconds: crate::local_runtime::IDLE_GRACE.as_secs(),
                project_root: Some("/workspace".into()),
                data_dir: Some("/var/lib/terminalx".into()),
                runtime_kind: RuntimeKind::CloudWorkspace,
                self_test: false,
                relay_link: None,
                log_file: None,
                service: false,
                adopt: None,
                portal_listen: None,
                portal_allow_remote: false,
            })
        );
    }

    #[test]
    fn defaults_to_a_local_runtime() {
        let Command::Serve(options) = parse(&[]).unwrap() else { panic!("expected serve") };
        assert_eq!(options.runtime_kind, RuntimeKind::Local);
        assert!(options.project_root.is_none() && options.data_dir.is_none() && !options.self_test);
    }

    #[test]
    fn a_local_relay_runtime_without_a_root_serves_its_machine() {
        let Command::Serve(machine) = parse(&args(&["--data-dir", "/home", "--relay-link", "/run/link.json"])).unwrap() else { panic!("expected serve") };
        assert!(machine.serves_machine() && machine.runs_local_work());
        let Command::Serve(workspace) = parse(&args(&["--data-dir", "/home", "--relay-link", "/run/link.json", "--project-root", "/w"])).unwrap() else { panic!("expected serve") };
        assert!(!workspace.serves_machine() && !workspace.runs_local_work(), "a development relay server for one root, as before");
        assert!(parse(&args(&["--runtime-kind", "cloud-workspace", "--relay-link", "/run/link.json"])).is_err(), "a cloud workspace still needs its root");
        let Command::Serve(plain) = parse(&args(&["--data-dir", "/home"])).unwrap() else { panic!("expected serve") };
        assert!(!plain.serves_machine() && plain.runs_local_work());
    }

    #[test]
    fn teams_are_settled_only_once_it_is_known_whose_turns_go_on() {
        let options = |list: &[&str]| match parse(&args(list)).unwrap() {
            Command::Serve(options) => options,
            _ => panic!("expected serve"),
        };
        let cloud = options(&["--runtime-kind", "cloud-workspace", "--project-root", "/w"]);
        assert!(cloud.takes_up_cut_off_turns(false), "it looks at them once its members are known");
        let local = options(&["--data-dir", "/home"]);
        assert!(local.takes_up_cut_off_turns(false));
        assert!(!local.takes_up_cut_off_turns(true), "a guest runtime looks at none");
        let one_root = options(&["--data-dir", "/home", "--relay-link", "/run/link.json", "--project-root", "/w"]);
        assert!(!one_root.takes_up_cut_off_turns(false));
    }

    #[test]
    fn rejects_bad_invocations() {
        assert!(parse(&args(&["--runtime-kind", "cloud-workspace"])).is_err());
        assert!(parse(&args(&["--runtime-kind", "mars"])).is_err());
        assert!(parse(&args(&["--project-root"])).is_err());
        assert!(parse(&args(&["--no-pairing"])).is_err());
        assert!(parse(&args(&["--log-file"])).is_err());
        assert_eq!(parse(&args(&["--help", "--bogus"])).unwrap(), Command::Help);
        assert!(parse(&args(&["--portal-listen", "0.0.0.0:6769"])).is_err());
        assert!(parse(&args(&["--portal-listen", "not-an-addr"])).is_err());
    }

    #[test]
    fn parses_portal_listen_options() {
        let Command::Serve(local) = parse(&args(&["--portal-listen", "127.0.0.1:0"])).unwrap() else { panic!("expected serve") };
        assert_eq!(local.portal_listen, Some("127.0.0.1:0".parse().unwrap()));
        assert!(!local.portal_allow_remote);
        let Command::Serve(remote) = parse(&args(&["--portal-listen", "0.0.0.0:6769", "--portal-allow-remote"])).unwrap() else { panic!("expected serve") };
        assert_eq!(remote.portal_listen, Some("0.0.0.0:6769".parse().unwrap()));
        assert!(remote.portal_allow_remote);
    }

    #[test]
    fn a_desktop_launch_names_the_runtime_log() {
        let Command::Serve(options) = parse(&args(&["--data-dir", "/home", "--log-file", "/logs/runtime.log"])).unwrap() else { panic!("expected serve") };
        assert_eq!(options.log_file, Some("/logs/runtime.log".into()));
    }

    #[test]
    fn boot_project_root_quarantines_corrupt_projects_json_without_breaking_list() {
        let _home = crate::store::temp_home();
        let root = crate::store::root().unwrap();
        let projects_path = crate::store::projects::file_path().unwrap();
        let corrupt_bytes = b"{invalid";
        std::fs::write(&projects_path, corrupt_bytes).unwrap();

        // Invariant: projects::list() must still return Err on corrupt projects.json
        // so sidebar_order() preserves saved order.
        assert!(crate::store::projects::list().is_err());

        let project_dir = tempfile::tempdir().unwrap();
        let registered = register_boot_project_root(project_dir.path()).unwrap();
        let expected = crate::store::projects::canonical_directory(&project_dir.path().to_string_lossy()).unwrap();
        assert_eq!(registered, expected);

        let backups: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("projects.json.corrupt.") && n.ends_with(".bak"))
            })
            .collect();
        assert_eq!(backups.len(), 1, "expected one quarantined projects.json backup");
        assert_eq!(std::fs::read(&backups[0]).unwrap(), corrupt_bytes);

        let (projects, _) = crate::store::projects::list().unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].path, expected);
    }
}
